import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { Java } from './java.ts';
import { type Keys, type PasswordOptions, readCertificate, type UnlockedKey } from './keys.ts';
import type { SignatureReport, SigningKey } from './models.ts';
import type { ProcessRunner, RunOptions, RunResult } from './process.ts';
import type { OperationOptions } from './progress.ts';
import type { AndroidSdk } from './sdk.ts';
import { isFile } from './util.ts';
import { copyZipWithout } from './zip.ts';

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
/** The files that make up a JAR signature. */
const JAR_SIGNATURE = /^META-INF\/(?:MANIFEST\.MF|SIG-[^/]*|[^/]+\.(?:SF|RSA|DSA|EC))$/i;
const ENGLISH = '-J-Duser.language=en';

type Parsed = Pick<SignatureReport, 'signed' | 'valid' | 'schemes' | 'problems'> & { certificates: string[] };

/** Parses `apksigner verify --verbose --print-certs-pem`. */
export function parseApkSignature(output: string, exitCode: number): Parsed {
  const problems = [...output.matchAll(/^ERROR: (.*)$/gm)].map((match) => match[1] ?? '');
  const schemes = [...output.matchAll(/^Verified using (v[\d.]+) scheme .*: true$/gm)].map(
    (match) => match[1] ?? '',
  );
  const valid = exitCode === 0 && /^Verifies$/m.test(output);
  // An APK without any signature is reported as one whose oldest kind of signature is missing.
  const unsigned =
    !valid && problems.every((problem) => /Missing META-INF\/MANIFEST\.MF|No JAR signatures/.test(problem));
  return {
    signed: !unsigned,
    valid,
    schemes: valid ? schemes : [],
    problems: valid ? [] : unsigned ? ['It is not signed.'] : problems,
    certificates: valid ? [...new Set(output.match(PEM) ?? [])] : [],
  };
}

/**
 * Parses `jarsigner -verify`, whose exit code is 0 for files without a signature, and for ones to which something
 * was added after signing.
 */
export function parseJarSignature(output: string, exitCode: number): Omit<Parsed, 'certificates'> {
  if (/^(?:jar is unsigned|no manifest)\./m.test(output))
    return { signed: false, valid: false, schemes: [], problems: ['It is not signed.'] };
  const problems: string[] = [];
  if (exitCode !== 0 || !/^jar verified\./m.test(output)) {
    const reason = /^jarsigner: (?:[\w.]+(?:Exception|Error): )?(.*)$/m.exec(output)?.[1];
    problems.push(reason ?? 'The signature does not match the contents.');
  }
  if (/contains unsigned entries/.test(output)) problems.push('Files were added after it was signed.');
  if (/treated as unsigned/.test(output))
    problems.push('It is signed with an algorithm that is no longer trusted.');
  const valid = problems.length === 0;
  return { signed: true, valid, schemes: valid ? ['v1'] : [], problems };
}

export interface SignOptions extends OperationOptions, PasswordOptions {
  /** Name of a key, or a keystore that Macaron does not manage. Defaults to `signing.key` in the configuration. */
  key?: string | { keystore: string; alias?: string };
  /** Where to write the signed file. Defaults to a name ending in `-signed` next to the original. */
  output?: string;
  /** Allow writing over an existing file, which may be the original. */
  overwrite?: boolean;
  /** Allow signing a file that is signed already, which removes its signatures. */
  replaceSignature?: boolean;
}

export interface SignResult {
  source: string;
  key: SigningKey;
  signature: SignatureReport;
}

/** Signs and verifies APKs and App Bundles. */
export class Signing {
  readonly #host: Host;
  readonly #java: Java;
  readonly #sdk: AndroidSdk;
  readonly #runner: ProcessRunner;
  readonly #keys: Keys;

  constructor(host: Host, java: Java, sdk: AndroidSdk, runner: ProcessRunner, keys: Keys) {
    this.#host = host;
    this.#java = java;
    this.#sdk = sdk;
    this.#runner = runner;
    this.#keys = keys;
  }

  #artifact(input: string): { file: string; format: SignatureReport['format'] } {
    const file = resolve(this.#host.cwd, input);
    const extension = extname(file).toLowerCase();
    if (extension === '.apk' || extension === '.aab')
      return { file, format: extension === '.apk' ? 'apk' : 'aab' };
    throw new MacaronError('UNSUPPORTED_ARTIFACT', `${basename(file)} is neither an .apk nor an .aab file.`, {
      details: { path: file },
    });
  }

  async #existing(input: string) {
    const artifact = this.#artifact(input);
    if (await isFile(artifact.file)) return artifact;
    throw new MacaronError('FILE_NOT_FOUND', `${artifact.file} does not exist.`, {
      details: { path: artifact.file },
    });
  }

  /** Started through Java directly, as the script around it needs a Java on PATH, and a shell on Windows. */
  async #apksigner(args: readonly string[], options: RunOptions): Promise<RunResult> {
    const script = await this.#sdk.tool('apksigner');
    const jar = join(dirname(script), 'lib', 'apksigner.jar');
    return this.#runner.run(await this.#java.tool('java'), ['-jar', jar, ...args], options);
  }

  /** `-P 16` aligns native libraries for devices with 16 KB memory pages, which is also right for others. */
  async #zipalign(args: readonly string[], options: RunOptions): Promise<RunResult> {
    const result = await this.#runner.run(await this.#sdk.tool('zipalign'), ['-P', '16', ...args], options);
    if (/invalid option|^Usage:/m.test(result.stderr)) {
      throw new MacaronError(
        'TOOL_FAILED',
        'The installed build tools are too old to align for 16 KB pages.',
        {
          suggestion: 'Install newer ones with: macaron sdk install "build-tools;36.0.0"',
        },
      );
    }
    return result;
  }

  async #read(
    file: string,
    format: SignatureReport['format'],
    signal?: AbortSignal,
  ): Promise<Parsed & { aligned: boolean | null }> {
    if (format === 'apk') {
      const result = await this.#apksigner(['verify', '--verbose', '--print-certs-pem', file], { signal });
      const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
      const broken = /ApkFormatException: (.*)/.exec(output)?.[1];
      if (broken || !/^(?:Verifies|DOES NOT VERIFY)$/m.test(output)) {
        throw new MacaronError(
          'UNSUPPORTED_ARTIFACT',
          `Could not read ${basename(file)}: ${broken ?? output.trim()}`,
          {
            details: { path: file },
          },
        );
      }
      const aligned = await this.#zipalign(['-c', '4', file], { signal });
      return { ...parseApkSignature(output, result.exitCode), aligned: aligned.exitCode === 0 };
    }
    const verified = await this.#runner.run(await this.#java.tool('jarsigner'), [ENGLISH, '-verify', file], {
      signal,
    });
    const output = `${verified.stdout.toString('utf8')}\n${verified.stderr}`;
    if (/ZipException|zip END header not found|unable to open/i.test(output)) {
      throw new MacaronError('UNSUPPORTED_ARTIFACT', `${basename(file)} is not an App Bundle.`, {
        details: { path: file },
      });
    }
    const parsed = parseJarSignature(output, verified.exitCode);
    if (!parsed.valid) return { ...parsed, certificates: [], aligned: null };
    const printed = await this.#runner.run(
      await this.#java.tool('keytool'),
      [ENGLISH, '-printcert', '-rfc', '-jarfile', file],
      { signal },
    );
    // Only the first certificate of each signer is its own. The rest vouch for it.
    const certificates = printed.stdout
      .toString('utf8')
      .split(/^Signer #\d+:/m)
      .flatMap((part) => part.match(PEM)?.[0] ?? []);
    return { ...parsed, certificates, aligned: null };
  }

  /** Describes the signature of an APK or App Bundle. Having none, or a broken one, is not an error here. */
  async info(input: string, options: { signal?: AbortSignal } = {}): Promise<SignatureReport> {
    const { file, format } = await this.#existing(input);
    const { certificates: pems, ...parsed } = await this.#read(file, format, options.signal);
    const certificates = pems.map(readCertificate);
    const fingerprints = certificates.map((certificate) => certificate.sha256);
    const keys = fingerprints.length > 0 ? await this.#keys.list(options) : [];
    const key = keys.find((entry) => fingerprints.includes(entry.certificate.sha256));
    return { file, format, ...parsed, certificates, key: key?.name ?? null };
  }

  /** Like `info`, but throws SIGNATURE_INVALID unless the file is signed and unchanged since. */
  async verify(input: string, options: { signal?: AbortSignal } = {}): Promise<SignatureReport> {
    const report = await this.info(input, options);
    if (report.valid) return report;
    throw new MacaronError(
      'SIGNATURE_INVALID',
      `${basename(report.file)} has no valid signature.\n${report.problems.slice(0, 5).join('\n')}`,
      {
        suggestion: report.signed
          ? 'It was changed after it was signed. Build it again.'
          : `Sign it with: macaron sign ${basename(report.file)}`,
        details: { ...report },
      },
    );
  }

  /** Where `sign` writes to when it is not told. */
  outputFor(input: string, output?: string): string {
    const { file } = this.#artifact(input);
    if (output !== undefined) return resolve(this.#host.cwd, output);
    const extension = extname(file);
    const name = basename(file, extension).replace(/-unsigned$/, '');
    return join(dirname(file), `${name}-signed${extension}`);
  }

  async #unlock(options: SignOptions): Promise<UnlockedKey> {
    const { key } = options;
    if (typeof key === 'object') return this.#keys.unlockFile(key.keystore, key.alias, options);
    const name = key ?? (await this.#keys.defaultName());
    if (name !== undefined) return this.#keys.unlock(name, options);
    const names = (await this.#keys.list(options)).map((entry) => entry.name);
    throw new MacaronError('MISSING_ARGUMENT', 'Which key to sign with is not set.', {
      suggestion:
        names.length > 0
          ? `Choose one with --key: ${names.join(', ')}. Or set signing.key in the configuration.`
          : 'Import a keystore with "macaron key import", or create a key with "macaron key create".',
      details: { keys: names },
    });
  }

  /** Signs a copy of an APK or App Bundle, and verifies the result before it takes its final name. */
  async sign(input: string, options: SignOptions = {}): Promise<SignResult> {
    const { signal, onProgress } = options;
    const { file, format } = await this.#existing(input);
    const target = this.outputFor(file, options.output);
    if (extname(target).toLowerCase() !== extname(file).toLowerCase()) {
      throw new MacaronError('INVALID_ARGUMENT', `The output has to be an .${format} file as well.`);
    }
    if (!options.overwrite && (await isFile(target))) {
      throw new MacaronError('FILE_EXISTS', `${target} exists already.`, {
        suggestion: 'Pass --overwrite to replace it, or --output to write somewhere else.',
        details: { path: target },
      });
    }
    const report = (stage: string, message: string) =>
      onProgress?.({ operation: 'sign', stage, message, percent: null });
    report('checking', `Checking ${basename(file)}`);
    const before = await this.#read(file, format, signal);
    if (before.signed && !options.replaceSignature) {
      throw new MacaronError('ALREADY_SIGNED', `${basename(file)} is signed already.`, {
        suggestion:
          'See by whom with "macaron sign info". Pass --replace-signature to sign it with another key.',
        details: { certificates: before.certificates.map(readCertificate), problems: before.problems },
      });
    }
    const { key, passwords } = await this.#unlock(options);
    if (key.certificate.expired) {
      throw new MacaronError(
        'KEY_EXPIRED',
        `The certificate of ${key.name} expired on ${key.certificate.validUntil.slice(0, 10)}.`,
        {
          suggestion:
            'Android still updates apps signed with it, but Google Play and new signatures need a valid one.',
        },
      );
    }
    report('signing', `Signing ${basename(file)} with ${key.name}`);
    await mkdir(dirname(target), { recursive: true });
    const work = await mkdtemp(join(dirname(target), '.macaron-'));
    try {
      const signed = join(work, `signed.${format}`);
      if (format === 'apk') await this.#signApk(file, signed, work, key, passwords, signal);
      else {
        // jarsigner would add a second signature rather than replace the first.
        const unsigned = join(work, 'unsigned.aab');
        if (before.signed)
          await copyZipWithout(file, unsigned, (name) => JAR_SIGNATURE.test(name), { signal });
        await this.#signBundle(before.signed ? unsigned : file, signed, key, passwords, signal);
      }
      report('verifying', 'Verifying the signature');
      const { certificates, ...result } = await this.#read(signed, format, signal);
      const found = certificates.map(readCertificate);
      const ours = found.length === 1 && found[0]?.sha256 === key.certificate.sha256;
      if (!result.valid || !ours || result.aligned === false) {
        throw new MacaronError('SIGNING_FAILED', 'The signed file did not pass verification.', {
          details: { problems: result.problems, aligned: result.aligned },
        });
      }
      await rename(signed, target);
      const managed = typeof options.key !== 'object';
      const signature = {
        file: target,
        format,
        ...result,
        certificates: found,
        key: managed ? key.name : null,
      };
      return { source: file, key, signature };
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  #failed(tool: string, result: RunResult): MacaronError {
    const output = `${result.stdout.toString('utf8')}\n${result.stderr}`.trim();
    return new MacaronError('SIGNING_FAILED', `${tool} could not sign the file.`, {
      details: { tool, exitCode: result.exitCode, output: output.slice(-4000) },
    });
  }

  async #signApk(
    file: string,
    target: string,
    work: string,
    key: SigningKey,
    passwords: UnlockedKey['passwords'],
    signal?: AbortSignal,
  ): Promise<void> {
    // Has to come first: aligning an APK afterwards would break its signature.
    const aligned = join(work, 'aligned.apk');
    const alignment = await this.#zipalign(['4', file, aligned], { signal });
    if (alignment.exitCode !== 0) throw this.#failed('zipalign', alignment);
    const result = await this.#apksigner(
      [
        'sign',
        ...['--ks', key.file, '--ks-key-alias', key.alias, '--ks-pass', 'stdin', '--key-pass', 'stdin'],
        // Only of use to `adb install --incremental`, and a second file to keep track of.
        ...['--v4-signing-enabled', 'false', '--out', target, aligned],
      ],
      { signal, input: `${passwords.keystore}\n${passwords.key}\n` },
    );
    if (result.exitCode !== 0) throw this.#failed('apksigner', result);
  }

  async #signBundle(
    file: string,
    target: string,
    key: SigningKey,
    passwords: UnlockedKey['passwords'],
    signal?: AbortSignal,
  ): Promise<void> {
    const algorithm = key.certificate.algorithm.startsWith('EC') ? 'ECDSA' : 'RSA';
    const result = await this.#runner.run(
      await this.#java.tool('jarsigner'),
      [
        ENGLISH,
        ...['-keystore', key.file, '-storepass:env', 'MACARON_CHILD_STOREPASS'],
        ...['-keypass:env', 'MACARON_CHILD_KEYPASS'],
        ...['-digestalg', 'SHA-256', '-sigalg', `SHA256with${algorithm}`],
        ...['-signedjar', target, file, key.alias],
      ],
      {
        signal,
        env: {
          ...this.#host.env,
          MACARON_CHILD_STOREPASS: passwords.keystore,
          MACARON_CHILD_KEYPASS: passwords.key,
        },
      },
    );
    if (result.exitCode !== 0) throw this.#failed('jarsigner', result);
  }
}
