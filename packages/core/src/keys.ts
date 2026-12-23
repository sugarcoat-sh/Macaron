import { X509Certificate } from 'node:crypto';
import { chmod, constants, copyFile, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { type Config, userConfigDirectory } from './config.ts';
import type { Credentials } from './credentials.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { Java } from './java.ts';
import { withLock } from './lock.ts';
import { type Certificate, type KeyPurpose, keyPurposeSchema, type SigningKey } from './models.ts';
import type { ProcessRunner } from './process.ts';
import { isFile, readTextIfExists, writeFileAtomic } from './util.ts';

/** The key every Android tool creates for debug builds. Its password is public. */
export const DEBUG_KEY = 'debug';
const DEBUG_ALIAS = 'androiddebugkey';
const DEBUG_PASSWORD = 'android';

const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ENGLISH = '-J-Duser.language=en';
/** Google Play requires certificates to be valid beyond October 2033, and recommends 25 years or more. */
const VALIDITY_DAYS = 10_950;

/** What is stored next to each keystore. Nothing in it is secret. */
const recordSchema = z.object({
  purpose: keyPurposeSchema.exclude(['debug']),
  keystore: z.string().regex(/^[^/\\]+$/),
  format: z.enum(['pkcs12', 'jks']),
  alias: z.string(),
  certificate: z.string(),
});

/** Passwords of a keystore and the key in it. Without `key`, both are the same. */
export interface KeyPasswords {
  keystore: string;
  key?: string;
}
const passwordsSchema = z.object({ keystore: z.string(), key: z.string().optional() });

export interface PasswordRequest {
  /** What the password is for, such as `the key "release"`. */
  what: string;
  /** Whether the key can have a password of its own, which PKCS12 does not know. */
  separateKey: boolean;
}

export interface PasswordOptions {
  signal?: AbortSignal;
  /** Used as they are, without looking anywhere else. */
  passwords?: KeyPasswords;
  /** Asks the user. Called only when the passwords are found neither in the environment nor in the credential store. */
  askPasswords?: (request: PasswordRequest) => Promise<KeyPasswords>;
}

/** The owner named in the certificate. It is public, and only for people: nobody verifies it. */
export interface KeyOwner {
  commonName: string;
  organization?: string;
  /** Two letters. */
  country?: string;
}

export interface CreateKeyOptions extends PasswordOptions {
  purpose: Exclude<KeyPurpose, 'debug'>;
  owner: KeyOwner;
  validityDays?: number;
}

export interface ImportKeyOptions extends PasswordOptions {
  purpose: Exclude<KeyPurpose, 'debug'>;
  /** Needed when the keystore holds several keys. */
  alias?: string;
}

/** A key together with what is needed to sign with it. */
export interface UnlockedKey {
  key: SigningKey;
  passwords: Required<KeyPasswords>;
}

interface KeystoreEntry {
  alias: string;
  privateKey: boolean;
  certificate: string;
}

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

/** Parses `keytool -list -rfc`. */
export function parseKeystore(output: string): { format: string; entries: KeystoreEntry[] } {
  const [head = '', ...parts] = output.split(/^Alias name: /m);
  return {
    format: /^Keystore type: (\S+)/m.exec(head)?.[1]?.toLowerCase() ?? 'unknown',
    entries: parts.flatMap((part) => {
      const alias = part.split(/\r?\n/)[0];
      const certificate = PEM.exec(part)?.[0];
      if (!alias || !certificate) return [];
      return [{ alias, certificate, privateKey: /^Entry type: PrivateKeyEntry/m.test(part) }];
    }),
  };
}

/** Reads the facts about a certificate that matter for signing apps. */
export function readCertificate(pem: string): Certificate {
  const certificate = new X509Certificate(pem);
  const { asymmetricKeyType = 'unknown', asymmetricKeyDetails: details } = certificate.publicKey;
  const oneLine = (name: string | undefined) => (name ?? '').split('\n').join(', ');
  return {
    subject: oneLine(certificate.subject),
    issuer: oneLine(certificate.issuer),
    serialNumber: certificate.serialNumber,
    algorithm:
      `${asymmetricKeyType.toUpperCase()} ${details?.modulusLength ?? details?.namedCurve ?? ''}`.trim(),
    validFrom: certificate.validFromDate.toISOString(),
    validUntil: certificate.validToDate.toISOString(),
    expired: certificate.validToDate.getTime() < Date.now(),
    sha1: certificate.fingerprint,
    sha256: certificate.fingerprint256,
  };
}

/** Writes a distinguished name, escaping what has a meaning in one. */
export function distinguishedName({ commonName, organization, country }: KeyOwner): string {
  const escaped = (value: string) => value.trim().replace(/[\\,+"<>;=#]/g, '\\$&');
  return [
    `CN=${escaped(commonName)}`,
    ...(organization ? [`O=${escaped(organization)}`] : []),
    ...(country ? [`C=${escaped(country)}`] : []),
  ].join(', ');
}

/** Says what is wrong with a password for a new keystore, if anything. Java accepts nothing else in PKCS12. */
export function passwordProblem(password: string): string | undefined {
  if (password.length < 6) return 'Use at least 6 characters.';
  if (!/^[\x20-\x7e]+$/.test(password))
    return 'Use only letters without accents, digits, spaces and symbols.';
  return undefined;
}

function wrongPassword(what: string): MacaronError {
  return new MacaronError('PASSWORD_WRONG', `The password of ${what} is wrong.`);
}

/** Signing keys. Each is a keystore in a directory of its own, together with a description that is not secret. */
export class Keys {
  readonly #host: Host;
  readonly #config: Config;
  readonly #java: Java;
  readonly #runner: ProcessRunner;
  readonly credentials: Credentials;

  constructor(host: Host, config: Config, java: Java, runner: ProcessRunner, credentials: Credentials) {
    this.#host = host;
    this.#config = config;
    this.#java = java;
    this.#runner = runner;
    this.credentials = credentials;
  }

  get directory(): string {
    return join(userConfigDirectory(this.#host), 'keys');
  }

  get debugKeystore(): string {
    const { env, home } = this.#host;
    return join(env.ANDROID_USER_HOME ?? join(home, '.android'), 'debug.keystore');
  }

  #record(name: string): string {
    return join(this.directory, `${name}.json`);
  }

  /** Runs keytool. Passwords go through variables that only this process sees. */
  async #keytool(args: readonly string[], passwords: KeyPasswords, signal?: AbortSignal) {
    const result = await this.#runner.run(
      await this.#java.tool('keytool'),
      [
        ENGLISH,
        ...args,
        '-storepass:env',
        'MACARON_CHILD_STOREPASS',
        '-keypass:env',
        'MACARON_CHILD_KEYPASS',
      ],
      {
        signal,
        env: {
          ...this.#host.env,
          MACARON_CHILD_STOREPASS: passwords.keystore,
          MACARON_CHILD_KEYPASS: passwords.key ?? passwords.keystore,
        },
      },
    );
    return { exitCode: result.exitCode, output: `${result.stdout.toString('utf8')}\n${result.stderr}` };
  }

  /** Lists the entries of a keystore, which also checks its password. */
  async #open(file: string, passwords: KeyPasswords, signal?: AbortSignal) {
    if (!(await isFile(file))) {
      throw new MacaronError('FILE_NOT_FOUND', `${file} does not exist.`, { details: { path: file } });
    }
    // keytool would wait for input, or read the certificates without checking anything.
    if (passwords.keystore === '') throw wrongPassword(basename(file));
    const { exitCode, output } = await this.#keytool(['-list', '-rfc', '-keystore', file], passwords, signal);
    if (exitCode !== 0) {
      if (/password (?:was|is) incorrect/i.test(output)) throw wrongPassword(basename(file));
      const reason = /keytool error: (?:[\w.]+(?:Exception|Error): )*(.*)/.exec(output)?.[1];
      throw new MacaronError('KEYSTORE_INVALID', `Could not read the keystore ${basename(file)}: ${reason}`, {
        suggestion: 'Java keystores (.jks, .keystore) and PKCS12 files (.p12, .pfx) are supported.',
        details: { path: file },
      });
    }
    const { format, entries } = parseKeystore(output);
    if (format !== 'jks' && format !== 'pkcs12') {
      throw new MacaronError('KEYSTORE_INVALID', `${basename(file)} is a ${format} keystore.`, {
        suggestion: 'Java keystores (.jks, .keystore) and PKCS12 files (.p12, .pfx) are supported.',
      });
    }
    return { format: format as SigningKey['format'], entries: entries.filter((entry) => entry.privateKey) };
  }

  /** Finds one key in a keystore and checks that it can be used with these passwords. */
  async #inspect(file: string, alias: string | undefined, passwords: KeyPasswords, signal?: AbortSignal) {
    const { format, entries } = await this.#open(file, passwords, signal);
    const aliases = entries.map((entry) => entry.alias);
    // Aliases are case-insensitive in both formats.
    const wanted = alias?.toLowerCase();
    const matches = wanted ? entries.filter((entry) => entry.alias.toLowerCase() === wanted) : entries;
    const [entry] = matches;
    if (!entry) {
      throw new MacaronError(
        'KEY_NOT_FOUND',
        aliases.length === 0
          ? `${basename(file)} holds no private key.`
          : `${basename(file)} has no key with the alias "${alias}".`,
        {
          suggestion: aliases.length === 0 ? undefined : `Available: ${aliases.join(', ')}.`,
          details: { path: file, aliases },
        },
      );
    }
    if (matches.length > 1) {
      throw new MacaronError('KEY_AMBIGUOUS', `${basename(file)} holds several keys.`, {
        suggestion: `Choose one with --alias: ${aliases.join(', ')}.`,
        details: { path: file, aliases },
      });
    }
    // Creating a certificate request uses the private key, which listing it does not.
    const request = ['-certreq', '-keystore', file, '-alias', entry.alias];
    const { exitCode, output } = await this.#keytool(request, passwords, signal);
    if (exitCode !== 0) {
      if (/Cannot recover key|Get Key failed|password/i.test(output)) {
        throw wrongPassword(`the key ${entry.alias} in ${basename(file)}`);
      }
      throw new MacaronError(
        'KEYSTORE_INVALID',
        `The key ${entry.alias} in ${basename(file)} cannot be used.`,
        {
          details: { path: file, output: output.trim() },
        },
      );
    }
    return { format, alias: entry.alias, certificate: entry.certificate };
  }

  async #debug(signal?: AbortSignal): Promise<SigningKey | undefined> {
    const file = this.debugKeystore;
    if (!(await isFile(file))) return undefined;
    const passwords = { keystore: DEBUG_PASSWORD };
    const { certificate, ...entry } = await this.#inspect(file, DEBUG_ALIAS, passwords, signal);
    return { name: DEBUG_KEY, purpose: 'debug', file, ...entry, certificate: readCertificate(certificate) };
  }

  async #read(name: string): Promise<SigningKey | undefined> {
    const text = KEY_NAME.test(name) ? await readTextIfExists(this.#record(name)) : undefined;
    if (text === undefined) return undefined;
    try {
      const { keystore, certificate, ...record } = recordSchema.parse(JSON.parse(text));
      return {
        name,
        ...record,
        file: join(this.directory, keystore),
        certificate: readCertificate(certificate),
      };
    } catch (error) {
      throw new MacaronError('CONFIG_INVALID', `${this.#record(name)} is damaged.`, {
        suggestion: 'The keystore next to it still holds the key. Import it under another name.',
        cause: error,
      });
    }
  }

  /** Every key, including the debug key if there is one. */
  async list(options: { signal?: AbortSignal } = {}): Promise<SigningKey[]> {
    const names = (await readdir(this.directory).catch(() => []))
      .filter((name) => name.endsWith('.json'))
      .map((name) => name.slice(0, -'.json'.length))
      .sort();
    const keys = await Promise.all(names.map((name) => this.#read(name)));
    // A debug keystore with a password of its own is not the debug key everyone knows.
    keys.push(await this.#debug(options.signal).catch(() => undefined));
    return keys.filter((key) => key !== undefined);
  }

  async get(name: string, options: { signal?: AbortSignal } = {}): Promise<SigningKey> {
    const key = name === DEBUG_KEY ? await this.#debug(options.signal) : await this.#read(name);
    if (key) return key;
    const names = (await this.list(options)).map((entry) => entry.name);
    // Never create one here: a new key cannot stand in for one that is missing.
    throw new MacaronError('KEY_NOT_FOUND', `There is no key named "${name}".`, {
      suggestion:
        name === DEBUG_KEY
          ? 'Create one with "macaron key create debug".'
          : names.length > 0
            ? `Available: ${names.join(', ')}.`
            : 'Import a keystore with "macaron key import", or create a key with "macaron key create".',
      details: { keys: names },
    });
  }

  async #assertFree(name: string): Promise<void> {
    if (!KEY_NAME.test(name) || name === DEBUG_KEY) {
      throw new MacaronError('INVALID_ARGUMENT', `"${name}" cannot be the name of a key.`, {
        suggestion: `Use letters, digits, dots, dashes and underscores. "${DEBUG_KEY}" is reserved.`,
      });
    }
    // On most Macs and on Windows, "Release" and "release" are the same file.
    const taken = (await readdir(this.directory).catch(() => [])).find((entry) =>
      [`${name}.json`, `${name}.p12`, `${name}.jks`].includes(
        entry.toLowerCase().replace(name.toLowerCase(), name),
      ),
    );
    if (taken === undefined) return;
    throw new MacaronError('KEY_EXISTS', `There is a key named "${name}" already.`, {
      suggestion: 'Choose another name. Macaron never overwrites a key.',
      details: { path: join(this.directory, taken) },
    });
  }

  /** Puts a new keystore in place once `fill` has written it, or leaves nothing behind. */
  async #add(
    name: string,
    purpose: CreateKeyOptions['purpose'],
    fill: (file: string) => Promise<{ format: SigningKey['format']; alias: string; certificate: string }>,
    signal?: AbortSignal,
  ): Promise<SigningKey> {
    await this.#assertFree(name);
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    return withLock(
      join(this.directory, '.lock'),
      async () => {
        await this.#assertFree(name);
        const staging = await mkdtemp(join(this.directory, '.new-'));
        try {
          const file = join(staging, 'keystore');
          const entry = await fill(file);
          await chmod(file, 0o600);
          const keystore = `${name}.${entry.format === 'jks' ? 'jks' : 'p12'}`;
          await rename(file, join(this.directory, keystore));
          const record = { purpose, keystore, ...entry };
          await writeFileAtomic(this.#record(name), `${JSON.stringify(record, null, 2)}\n`, 0o600);
        } finally {
          await rm(staging, { recursive: true, force: true });
        }
        return this.get(name);
      },
      { signal },
    );
  }

  /** Creates a key pair with a certificate signed by itself, as Android expects. Never replaces a key. */
  async create(name: string, options: CreateKeyOptions): Promise<SigningKey> {
    const { purpose, owner, signal, validityDays = VALIDITY_DAYS } = options;
    await this.#assertFree(name);
    const request = { what: `the new key "${name}"`, separateKey: false };
    const { passwords } = await this.#passwords(undefined, request, options);
    const problem = passwordProblem(passwords.keystore);
    if (problem) throw new MacaronError('INVALID_ARGUMENT', `This password cannot be used. ${problem}`);
    if (owner.commonName.trim() === '')
      throw new MacaronError('INVALID_ARGUMENT', 'The certificate needs a name.');
    return this.#add(
      name,
      purpose,
      async (file) => {
        // PKCS12 knows only one password.
        const same = { keystore: passwords.keystore };
        await this.#generate(file, name.toLowerCase(), owner, validityDays, 4096, same, signal);
        return this.#inspect(file, name, same, signal);
      },
      signal,
    );
  }

  async #generate(
    file: string,
    alias: string,
    owner: KeyOwner,
    days: number,
    bits: number,
    passwords: KeyPasswords,
    signal?: AbortSignal,
  ): Promise<void> {
    const { exitCode, output } = await this.#keytool(
      [
        '-genkeypair',
        ...['-keystore', file, '-storetype', 'PKCS12', '-alias', alias],
        ...['-keyalg', 'RSA', '-keysize', String(bits), '-validity', String(days)],
        ...['-dname', distinguishedName(owner)],
      ],
      passwords,
      signal,
    );
    if (exitCode === 0) return;
    throw new MacaronError('TOOL_FAILED', 'Could not create the key.', {
      details: { tool: 'keytool', exitCode, output: output.trim() },
    });
  }

  /** Creates the debug key that Android tools share, if there is none. */
  async createDebug(options: { signal?: AbortSignal } = {}): Promise<SigningKey> {
    const file = this.debugKeystore;
    if (await isFile(file)) {
      throw new MacaronError('KEY_EXISTS', `There is a debug key already, at ${file}.`, {
        details: { path: file },
      });
    }
    await mkdir(resolve(file, '..'), { recursive: true });
    const owner = { commonName: 'Android Debug', organization: 'Android', country: 'US' };
    const passwords = { keystore: DEBUG_PASSWORD };
    await this.#generate(file, DEBUG_ALIAS, owner, VALIDITY_DAYS, 2048, passwords, options.signal);
    return this.get(DEBUG_KEY, options);
  }

  /** Copies a keystore, unchanged, and remembers which key in it to use. */
  async import(keystore: string, name: string, options: ImportKeyOptions): Promise<SigningKey> {
    const source = resolve(this.#host.cwd, keystore);
    const { purpose, alias, signal } = options;
    await this.#assertFree(name);
    if (!(await isFile(source))) {
      throw new MacaronError('FILE_NOT_FOUND', `${source} does not exist.`, { details: { path: source } });
    }
    const request = { what: basename(source), separateKey: true };
    const { passwords } = await this.#passwords(undefined, request, options);
    const entry = await this.#inspect(source, alias, passwords, signal);
    return this.#add(
      name,
      purpose,
      async (file) => {
        await copyFile(source, file);
        return entry;
      },
      signal,
    );
  }

  async #target(output: string): Promise<string> {
    const target = resolve(this.#host.cwd, output);
    if (!(await isFile(target))) return target;
    throw new MacaronError('FILE_EXISTS', `${target} exists already.`, { details: { path: target } });
  }

  /** Writes the certificate of a key as a PEM file. It is public: Google Play asks for it to register an upload key. */
  async exportCertificate(name: string, output: string): Promise<string> {
    const key = await this.get(name);
    const target = await this.#target(output);
    let pem: string;
    if (key.purpose === 'debug') {
      pem = (await this.#inspect(key.file, key.alias, { keystore: DEBUG_PASSWORD })).certificate;
    } else {
      pem = recordSchema.parse(JSON.parse((await readTextIfExists(this.#record(name))) ?? '')).certificate;
    }
    await writeFileAtomic(target, `${pem}\n`);
    return target;
  }

  /** Copies the keystore, with the private key in it, still protected by its password. */
  async backup(name: string, output: string): Promise<string> {
    const key = await this.get(name);
    const target = await this.#target(output);
    await mkdir(resolve(target, '..'), { recursive: true });
    await copyFile(key.file, target, constants.COPYFILE_EXCL);
    await chmod(target, 0o600);
    return target;
  }

  /** Deletes a key for good, along with its stored password. */
  async delete(name: string, options: { signal?: AbortSignal } = {}): Promise<SigningKey> {
    const key = await this.get(name, options);
    if (key.purpose === 'debug') {
      throw new MacaronError('INVALID_ARGUMENT', 'The debug key belongs to all Android tools.', {
        suggestion: `If you want a new one, delete ${key.file}.`,
      });
    }
    await this.credentials.delete(key.file, options).catch((error: unknown) => {
      if (!(error instanceof MacaronError) || error.code !== 'CREDENTIAL_STORE_UNAVAILABLE') throw error;
    });
    // In this order, an interruption leaves a keystore that can be imported again.
    await rm(this.#record(name));
    await rm(key.file, { force: true });
    return key;
  }

  /** Whether the passwords of a key are in the credential store, or undefined if there is no store. */
  async remembered(key: SigningKey, options: { signal?: AbortSignal } = {}): Promise<boolean | undefined> {
    try {
      return (await this.credentials.get(key.file, options)) !== undefined;
    } catch (error) {
      if (error instanceof MacaronError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE') return undefined;
      throw error;
    }
  }

  /** Checks the passwords of a key and puts them in the credential store of the operating system. */
  async remember(name: string, options: PasswordOptions = {}): Promise<SigningKey> {
    const { key, passwords } = await this.unlock(name, options);
    // Escaped, because not every store takes more than plain characters.
    const secret = JSON.stringify(passwords).replace(
      /[^\x20-\x7e]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    await this.credentials.set(key.file, `Macaron: Android signing key ${name}`, secret, options);
    return key;
  }

  async forget(name: string, options: { signal?: AbortSignal } = {}): Promise<boolean> {
    return this.credentials.delete((await this.get(name, options)).file, options);
  }

  /** Finds the passwords of a keystore: those given, then the environment, the credential store, and the user. */
  async #passwords(
    file: string | undefined,
    request: PasswordRequest,
    options: PasswordOptions,
  ): Promise<{ passwords: KeyPasswords; source: string | undefined }> {
    if (options.passwords) return { passwords: options.passwords, source: undefined };
    const { MACARON_KEYSTORE_PASSWORD, MACARON_KEY_PASSWORD } = this.#host.env;
    if (MACARON_KEYSTORE_PASSWORD) {
      return {
        passwords: { keystore: MACARON_KEYSTORE_PASSWORD, key: MACARON_KEY_PASSWORD || undefined },
        source: 'MACARON_KEYSTORE_PASSWORD',
      };
    }
    let unavailable: MacaronError | undefined;
    try {
      const stored = file === undefined ? undefined : await this.credentials.get(file, options);
      if (stored !== undefined) {
        return {
          passwords: passwordsSchema.parse(JSON.parse(stored)),
          source: `the ${this.credentials.storeName}`,
        };
      }
    } catch (error) {
      if (!(error instanceof MacaronError) || error.code !== 'CREDENTIAL_STORE_UNAVAILABLE') throw error;
      unavailable = error;
    }
    if (options.askPasswords) return { passwords: await options.askPasswords(request), source: undefined };
    throw new MacaronError('PASSWORD_REQUIRED', `The password of ${request.what} is needed.`, {
      suggestion:
        'Set MACARON_KEYSTORE_PASSWORD, and MACARON_KEY_PASSWORD if the key has its own.' +
        (unavailable
          ? ` ${unavailable.message}`
          : file
            ? ' Or store it once with "macaron key remember".'
            : ''),
    });
  }

  async #unlock(
    file: string,
    alias: string | undefined,
    request: PasswordRequest,
    options: PasswordOptions,
  ): Promise<{ passwords: Required<KeyPasswords>; entry: Awaited<ReturnType<Keys['inspectFile']>> }> {
    const { passwords, source } = await this.#passwords(file, request, options);
    try {
      const entry = await this.inspectFile(file, alias, passwords, options.signal);
      return { entry, passwords: { keystore: passwords.keystore, key: passwords.key ?? passwords.keystore } };
    } catch (error) {
      if (!(error instanceof MacaronError) || error.code !== 'PASSWORD_WRONG') throw error;
      throw new MacaronError('PASSWORD_WRONG', error.message, {
        suggestion: source && `It came from ${source}.`,
      });
    }
  }

  /** Describes one key of any keystore, checking the passwords. */
  async inspectFile(
    file: string,
    alias: string | undefined,
    passwords: KeyPasswords,
    signal?: AbortSignal,
  ): Promise<Omit<SigningKey, 'name' | 'purpose' | 'file'>> {
    const { certificate, ...entry } = await this.#inspect(file, alias, passwords, signal);
    return { ...entry, certificate: readCertificate(certificate) };
  }

  /** A managed key with its passwords, checked. */
  async unlock(name: string, options: PasswordOptions = {}): Promise<UnlockedKey> {
    const key = await this.get(name, options);
    if (key.purpose === 'debug') return { key, passwords: { keystore: DEBUG_PASSWORD, key: DEBUG_PASSWORD } };
    const { passwords } = await this.#unlock(
      key.file,
      key.alias,
      { what: `the key "${name}"`, separateKey: key.format === 'jks' },
      options,
    );
    return { key, passwords };
  }

  /** A key in a keystore that Macaron does not manage, such as one that exists only during a CI run. */
  async unlockFile(keystore: string, alias?: string, options: PasswordOptions = {}): Promise<UnlockedKey> {
    const file = resolve(this.#host.cwd, keystore);
    const { passwords, entry } = await this.#unlock(
      file,
      alias,
      { what: basename(file), separateKey: true },
      options,
    );
    return { key: { name: basename(file), purpose: 'app-signing', file, ...entry }, passwords };
  }

  /** Name of the key to sign with when none is given. */
  async defaultName(): Promise<string | undefined> {
    return (await this.#config.get('signing.key'))?.value;
  }
}
