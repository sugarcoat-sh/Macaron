import { basename, resolve } from 'node:path';
import {
  type Certificate,
  DEBUG_KEY,
  type KeyPasswords,
  type KeyPurpose,
  MacaronError,
  type PasswordRequest,
  passwordProblem,
  type SigningKey,
  signatureReportSchema,
  signingKeySchema,
} from '@sugarcoat.sh/macaron-core';
import { z } from 'zod';
import { type CommandContext, defineCommand } from '../define.ts';
import type { Terminal } from '../terminal.ts';

const JAVA_ERRORS = ['JAVA_NOT_FOUND', 'TOOL_NOT_FOUND'] as const;
const PASSWORD_ERRORS = ['PASSWORD_REQUIRED', 'PASSWORD_WRONG'] as const;
const ARTIFACT_ERRORS = ['SDK_NOT_FOUND', 'FILE_NOT_FOUND', 'UNSUPPORTED_ARTIFACT'] as const;
const PASSWORD_HELP =
  'The password is asked for. Scripts provide it in MACARON_KEYSTORE_PASSWORD, and that of the key in ' +
  'MACARON_KEY_PASSWORD if it differs.';

const PURPOSES: Record<KeyPurpose, string> = {
  'app-signing': 'app signing',
  upload: 'upload to Google Play',
  debug: 'debugging',
};

const nameField = z.string().min(1).describe('Name of the key.').meta({ placeholder: 'name' });
const purposeField = z
  .enum(['app-signing', 'upload'])
  .optional()
  .describe('app-signing if users install what it signs, upload if Google Play signs your app itself.');
const rememberField = z
  .boolean()
  .default(false)
  .describe('Keep the password in the credential store of the operating system.');
const artifactField = z.string().min(1).describe('An .apk or .aab file.').meta({ placeholder: 'file' });

const day = (timestamp: string) => timestamp.slice(0, 10);

async function pickKey(
  { prompts, macaron, signal }: CommandContext,
  message: string,
  include: (key: SigningKey) => boolean = () => true,
): Promise<string | undefined> {
  const keys = (await macaron.keys.list({ signal })).filter(include);
  if (keys.length === 0) return undefined;
  return prompts?.select(
    message,
    keys.map((key) => ({ value: key.name, label: key.name, hint: PURPOSES[key.purpose] })),
  );
}

const askPurpose = async ({ prompts }: CommandContext) =>
  prompts?.select('What will it sign?', [
    {
      value: 'upload' as const,
      label: 'Uploads to Google Play',
      hint: 'Google signs what users get. A lost key can be replaced',
    },
    {
      value: 'app-signing' as const,
      label: 'What users install',
      hint: 'other stores and downloads. A lost key cannot be replaced',
    },
  ]);

/** Asks for the passwords of an existing key. Asks only once, even if used again. */
function askPasswords({ prompts, terminal }: CommandContext) {
  if (!prompts) return undefined;
  let answer: Promise<KeyPasswords> | undefined;
  return ({ what, separateKey }: PasswordRequest) => {
    terminal.endProgress();
    answer ??= (async () => {
      const keystore = await prompts.secret(`Password of ${what}`);
      if (!separateKey) return { keystore };
      const key = await prompts.secret('Password of the key in it (leave empty if it is the same)');
      return { keystore, key: key || undefined };
    })();
    return answer;
  };
}

/** Asks for a new password twice, as a typing mistake would make the key useless. */
function askNewPassword({ prompts }: CommandContext) {
  if (!prompts) return undefined;
  return async (): Promise<KeyPasswords> => {
    const keystore = await prompts.secret('New password for the key', passwordProblem);
    await prompts.secret('Repeat the password', (value) =>
      value === keystore ? undefined : 'The passwords differ.',
    );
    return { keystore };
  };
}

/** Stores the password if that was asked for, or offers to. Returns whether it is stored. */
async function offerToRemember(
  context: CommandContext,
  key: SigningKey,
  wanted: boolean,
  ask: ((request: PasswordRequest) => Promise<KeyPasswords>) | undefined,
): Promise<boolean> {
  const { macaron, prompts, signal } = context;
  const { keys } = macaron;
  if (!wanted) {
    if (!prompts || (await keys.remembered(key, { signal })) === undefined) return false;
    if (!(await prompts.confirm(`Keep the password in the ${keys.credentials.storeName}?`, true)))
      return false;
  }
  await keys.remember(key.name, { signal, askPasswords: ask });
  return true;
}

/** Remembers what was answered, so that a password just chosen is not asked for again. */
function once(ask: ((request: PasswordRequest) => Promise<KeyPasswords>) | undefined) {
  if (!ask) return undefined;
  let answer: Promise<KeyPasswords> | undefined;
  return (request: PasswordRequest) => {
    answer ??= ask(request);
    return answer;
  };
}

function certificateFields(terminal: Terminal, certificate: Certificate): [string, string][] {
  const until = day(certificate.validUntil);
  return [
    ['owner', certificate.subject],
    ['algorithm', certificate.algorithm],
    [
      'valid',
      `${day(certificate.validFrom)} to ${certificate.expired ? terminal.style('red', `${until}, expired`) : until}`,
    ],
    ['SHA-1', certificate.sha1],
    ['SHA-256', certificate.sha256],
  ];
}

/** Google Play turns away certificates that end before this day. */
const PLAY_MINIMUM = '2033-10-23';

function playNote(terminal: Terminal, key: SigningKey): void {
  if (key.purpose === 'debug' || day(key.certificate.validUntil) >= PLAY_MINIMUM) return;
  terminal.note(
    'Google Play does not accept this certificate: it has to be valid until after 22 October 2033.',
  );
}

function backupNote(terminal: Terminal, key: SigningKey): void {
  terminal.note(
    key.purpose === 'upload'
      ? `Back it up with "macaron key backup ${key.name} <file>".`
      : `Back it up now with "macaron key backup ${key.name} <file>", and keep its password. Without them, nobody can update the apps it signs.`,
  );
}

export const keyList = defineCommand({
  path: ['key', 'list'],
  summary: 'List signing keys.',
  input: z.object({}),
  output: z.object({ keys: z.array(signingKeySchema) }),
  errors: ['CONFIG_INVALID'],
  examples: [{ command: 'macaron key list', description: 'Show your keys, and the debug key' }],
  run: async ({ macaron, signal }) => ({ keys: await macaron.keys.list({ signal }) }),
  render: ({ terminal }, { keys }) => {
    if (keys.length === 0) {
      terminal.line('There are no keys.');
      terminal.note(
        'Import a keystore with "macaron key import", or create a key with "macaron key create".',
      );
      return;
    }
    terminal.table(
      ['NAME', 'FOR', 'VALID UNTIL', 'SHA-256'],
      keys.map(({ name, purpose, certificate }) => [
        name,
        PURPOSES[purpose],
        certificate.expired
          ? terminal.style('red', `${day(certificate.validUntil)}, expired`)
          : day(certificate.validUntil),
        `${certificate.sha256.slice(0, 23)}...`,
      ]),
    );
  },
});

export const keyInfo = defineCommand({
  path: ['key', 'info'],
  summary: 'Show the certificate and fingerprints of a key.',
  description:
    'Services such as Google Play, Firebase and Google Sign-In ask for the fingerprints. They are public.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({
    key: signingKeySchema,
    passwordStored: z
      .boolean()
      .nullable()
      .describe('Whether the credential store has the password. Null if there is no store.'),
  }),
  errors: ['KEY_NOT_FOUND', 'CONFIG_INVALID', ...JAVA_ERRORS],
  examples: [
    { command: 'macaron key info release', description: 'Show the fingerprints of a key' },
    { command: 'macaron key info debug', description: 'Show those of debug builds' },
  ],
  prompt: { name: async (context) => pickKey(context, 'Which key?') },
  run: async ({ macaron, signal }, { name }) => {
    const key = await macaron.keys.get(name, { signal });
    const stored = key.purpose === 'debug' ? true : await macaron.keys.remembered(key, { signal });
    return { key, passwordStored: stored ?? null };
  },
  render: ({ terminal, macaron }, { key, passwordStored }) => {
    terminal.fields([
      ['name', key.name],
      ['for', PURPOSES[key.purpose]],
      ...certificateFields(terminal, key.certificate),
      ['keystore', `${key.file} (${key.format}, alias ${key.alias})`],
      [
        'password',
        key.purpose === 'debug'
          ? 'public'
          : passwordStored
            ? `in the ${macaron.keys.credentials.storeName}`
            : 'not stored',
      ],
    ]);
    playNote(terminal, key);
  },
});

export const keyCreate = defineCommand({
  path: ['key', 'create'],
  summary: 'Create a signing key.',
  description:
    'Makes a 4096-bit RSA key in a PKCS12 keystore, with a certificate that names its owner. ' +
    `${PASSWORD_HELP} "macaron key create debug" makes the debug key that all Android tools share, and needs neither.`,
  input: z.object({
    name: nameField,
    purpose: purposeField,
    owner: z
      .string()
      .optional()
      .describe('Name in the certificate, of a person or company. Everyone can read it.')
      .meta({ placeholder: 'name' }),
    organization: z
      .string()
      .optional()
      .describe('Organisation in the certificate.')
      .meta({ placeholder: 'name' }),
    country: z
      .string()
      .regex(/^[A-Za-z]{2}$/, 'Use two letters, such as NL')
      .optional()
      .describe('Two-letter country code in the certificate.')
      .meta({ placeholder: 'code' }),
    years: z.number().int().min(1).max(100).default(30).describe('How long the certificate is valid.'),
    remember: rememberField,
  }),
  positionals: ['name'],
  output: z.object({ key: signingKeySchema, passwordStored: z.boolean() }),
  errors: ['KEY_EXISTS', ...PASSWORD_ERRORS, 'CREDENTIAL_STORE_UNAVAILABLE', ...JAVA_ERRORS],
  examples: [
    { command: 'macaron key create', description: 'Create a key step by step' },
    {
      command: 'macaron key create release --purpose app-signing --owner "Ada Lovelace"',
      description: 'Create a key, asking only for its password',
    },
    { command: 'macaron key create debug', description: 'Create the shared debug key' },
  ],
  prompt: {
    name: async ({ prompts }) => prompts?.text('Name of the key', { placeholder: 'release' }),
    purpose: async (context, { name }) => (name === DEBUG_KEY ? undefined : askPurpose(context)),
    owner: async ({ prompts }, { name }) =>
      name === DEBUG_KEY ? undefined : prompts?.text('Your name or company, for the certificate'),
  },
  plan: async ({ macaron }, { name }) => ({
    summary: `Create the key ${name}.`,
    effects: [
      name === DEBUG_KEY
        ? `Writes ${macaron.keys.debugKeystore}`
        : `Writes a keystore to ${macaron.keys.directory}`,
    ],
  }),
  run: async (context, { name, purpose, owner, organization, country, years, remember }) => {
    const { macaron, signal } = context;
    if (name === DEBUG_KEY) return { key: await macaron.keys.createDebug({ signal }), passwordStored: true };
    if (purpose === undefined || owner === undefined) {
      throw new MacaronError('MISSING_ARGUMENT', `Missing ${purpose ? '--owner' : '--purpose'}.`, {
        suggestion: 'Example: macaron key create release --purpose app-signing --owner "Ada Lovelace"',
      });
    }
    const ask = once(askNewPassword(context));
    const key = await macaron.keys.create(name, {
      purpose,
      owner: { commonName: owner, organization, country: country?.toUpperCase() },
      validityDays: years * 365,
      signal,
      askPasswords: ask,
    });
    return { key, passwordStored: await offerToRemember(context, key, remember, ask) };
  },
  render: ({ terminal }, { key }) => {
    terminal.success(`Created ${key.name}`);
    terminal.fields(certificateFields(terminal, key.certificate));
    playNote(terminal, key);
    if (key.purpose !== 'debug') backupNote(terminal, key);
  },
});

export const keyImport = defineCommand({
  path: ['key', 'import'],
  summary: 'Import a signing key from a keystore.',
  description: `Copies a Java keystore (.jks, .keystore) or PKCS12 file (.p12, .pfx) as it is. The original stays. ${PASSWORD_HELP}`,
  input: z.object({
    keystore: z.string().min(1).describe('The keystore.').meta({ placeholder: 'file' }),
    name: nameField,
    alias: z
      .string()
      .optional()
      .describe('Alias of the key in the keystore. Needed when there are several.')
      .meta({ placeholder: 'alias' }),
    purpose: purposeField,
    remember: rememberField,
  }),
  positionals: ['keystore'],
  output: z.object({ key: signingKeySchema, passwordStored: z.boolean() }),
  errors: [
    'FILE_NOT_FOUND',
    'KEYSTORE_INVALID',
    'KEY_NOT_FOUND',
    'KEY_AMBIGUOUS',
    'KEY_EXISTS',
    ...PASSWORD_ERRORS,
    'CREDENTIAL_STORE_UNAVAILABLE',
    ...JAVA_ERRORS,
  ],
  examples: [
    {
      command: 'macaron key import my-release-key.jks --name release --purpose app-signing',
      description: 'Import the key you sign releases with',
    },
  ],
  prompt: {
    keystore: async ({ prompts }) => prompts?.text('Path of the keystore'),
    name: async ({ prompts }) => prompts?.text('Name for the key', { placeholder: 'release' }),
    purpose: askPurpose,
  },
  plan: async ({ macaron }, { keystore, name }) => ({
    summary: `Import ${resolve(keystore)} as ${name}.`,
    effects: [`Copies it to ${macaron.keys.directory}`],
  }),
  run: async (context, { keystore, name, alias, purpose, remember }) => {
    const { macaron, signal, prompts } = context;
    if (purpose === undefined) {
      throw new MacaronError('MISSING_ARGUMENT', 'Missing --purpose.', {
        suggestion:
          'Use app-signing if users install what it signs, or upload if Google Play signs your app.',
      });
    }
    const ask = askPasswords(context);
    const options = { purpose, signal, askPasswords: ask };
    const key = await macaron.keys
      .import(keystore, name, { ...options, alias })
      .catch(async (error: unknown) => {
        if (!(error instanceof MacaronError) || error.code !== 'KEY_AMBIGUOUS' || !prompts) throw error;
        const aliases = z.array(z.string()).parse(error.details?.aliases);
        const chosen = await prompts.select(
          'Which key?',
          aliases.map((value) => ({ value, label: value })),
        );
        return macaron.keys.import(keystore, name, { ...options, alias: chosen });
      });
    return { key, passwordStored: await offerToRemember(context, key, remember, ask) };
  },
  render: ({ terminal }, { key }) => {
    terminal.success(`Imported ${key.name}`);
    terminal.fields(certificateFields(terminal, key.certificate));
    playNote(terminal, key);
  },
});

const outputField = z
  .string()
  .min(1)
  .describe('File to write. It must not exist yet.')
  .meta({ placeholder: 'file' });

export const keyExport = defineCommand({
  path: ['key', 'export'],
  summary: 'Write the public certificate of a key to a file.',
  description:
    'Google Play asks for this PEM file when you register or replace an upload key. The private key stays where it is. ' +
    'To copy that as well, use "macaron key backup".',
  input: z.object({ name: nameField, output: outputField }),
  positionals: ['name', 'output'],
  output: z.object({ file: z.string() }),
  errors: ['KEY_NOT_FOUND', 'FILE_EXISTS', ...JAVA_ERRORS],
  examples: [
    {
      command: 'macaron key export upload upload_certificate.pem',
      description: 'Get the file Google Play asks for',
    },
  ],
  prompt: {
    name: async (context) => pickKey(context, 'Which key?'),
    output: async ({ prompts }, { name }) => prompts?.text('File to write', { placeholder: `${name}.pem` }),
  },
  plan: async (_, { name, output }) => ({
    summary: `Write the certificate of ${name} to ${resolve(output)}.`,
    effects: [],
  }),
  run: async ({ macaron }, { name, output }) => ({
    file: await macaron.keys.exportCertificate(name, output),
  }),
  render: ({ terminal }, { file }) => terminal.success(`Wrote ${file}`),
});

export const keyBackup = defineCommand({
  path: ['key', 'backup'],
  summary: 'Copy the keystore of a key, private key included.',
  description:
    'The copy is protected by the password of the keystore, and is of no use without it. Keep both somewhere safe, but not together. ' +
    '"macaron key import" restores it.',
  input: z.object({ name: nameField, output: outputField }),
  positionals: ['name', 'output'],
  output: z.object({ file: z.string() }),
  errors: ['KEY_NOT_FOUND', 'FILE_EXISTS'],
  examples: [
    { command: 'macaron key backup release /media/usb/release.p12', description: 'Copy a key to a drive' },
  ],
  prompt: {
    name: async (context) => pickKey(context, 'Which key?', (key) => key.purpose !== 'debug'),
    output: async ({ prompts }, { name }) => prompts?.text('File to write', { placeholder: `${name}.p12` }),
  },
  plan: async (_, { name, output }) => ({
    summary: `Copy the keystore of ${name} to ${resolve(output)}.`,
    effects: ['The copy contains the private key, protected by its password'],
  }),
  run: async ({ macaron }, { name, output }) => ({ file: await macaron.keys.backup(name, output) }),
  render: ({ terminal }, { file }) => {
    terminal.success(`Wrote ${file}`);
    terminal.note('It contains the private key. Its password is not in it, so keep that as well.');
  },
});

export const keyRemember = defineCommand({
  path: ['key', 'remember'],
  summary: 'Keep the password of a key in the credential store.',
  description:
    'Uses the macOS Keychain, the Windows Credential Manager, or the keyring on Linux. Without one, nothing is stored. ' +
    PASSWORD_HELP,
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ key: signingKeySchema }),
  errors: ['KEY_NOT_FOUND', ...PASSWORD_ERRORS, 'CREDENTIAL_STORE_UNAVAILABLE', ...JAVA_ERRORS],
  examples: [{ command: 'macaron key remember release', description: 'Sign without typing the password' }],
  prompt: { name: async (context) => pickKey(context, 'Which key?', (key) => key.purpose !== 'debug') },
  plan: async ({ macaron }, { name }) => ({
    summary: `Store the password of ${name} in the ${macaron.keys.credentials.storeName}.`,
    effects: [],
  }),
  run: async (context, { name }) => ({
    key: await context.macaron.keys.remember(name, {
      signal: context.signal,
      askPasswords: askPasswords(context),
    }),
  }),
  render: ({ terminal, macaron }, { key }) =>
    terminal.success(`Stored the password of ${key.name} in the ${macaron.keys.credentials.storeName}`),
});

export const keyForget = defineCommand({
  path: ['key', 'forget'],
  summary: 'Remove the password of a key from the credential store.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ removed: z.boolean().describe('False if it was not stored.') }),
  errors: ['KEY_NOT_FOUND', 'CREDENTIAL_STORE_UNAVAILABLE'],
  examples: [
    { command: 'macaron key forget release', description: 'Ask for the password again from now on' },
  ],
  prompt: { name: async (context) => pickKey(context, 'Which key?', (key) => key.purpose !== 'debug') },
  plan: async ({ macaron }, { name }) => ({
    summary: `Remove the password of ${name} from the ${macaron.keys.credentials.storeName}.`,
    effects: ['The key itself stays'],
  }),
  run: async ({ macaron, signal }, { name }) => ({ removed: await macaron.keys.forget(name, { signal }) }),
  render: ({ terminal }, { removed }) =>
    terminal.success(removed ? 'Removed the password' : 'The password was not stored'),
});

export const keyDelete = defineCommand({
  path: ['key', 'delete'],
  summary: 'Delete a signing key for good.',
  input: z.object({ name: nameField }),
  positionals: ['name'],
  output: z.object({ key: signingKeySchema }),
  destructive: true,
  errors: ['KEY_NOT_FOUND', 'CONFIRMATION_REQUIRED'],
  examples: [{ command: 'macaron key delete old-key', description: 'Delete a key, after confirming' }],
  prompt: { name: async (context) => pickKey(context, 'Which key?', (key) => key.purpose !== 'debug') },
  plan: async ({ macaron, signal }, { name }) => {
    const key = await macaron.keys.get(name, { signal });
    return {
      summary: `Delete the key ${name}.`,
      effects: [
        `Deletes ${key.file} and its stored password`,
        key.purpose === 'upload'
          ? 'Without a backup, uploading to Google Play needs a new key, which Google has to approve'
          : 'Without a backup, apps signed with it can never be updated again',
      ],
    };
  },
  run: async ({ macaron, signal }, { name }) => ({ key: await macaron.keys.delete(name, { signal }) }),
  render: ({ terminal }, { key }) => terminal.success(`Deleted ${key.name}`),
});

const askArtifact = ({ prompts }: CommandContext) =>
  prompts?.text('Path of the APK or App Bundle', { placeholder: 'app-release-unsigned.apk' }) ??
  Promise.resolve(undefined);

export const sign = defineCommand({
  path: ['sign'],
  summary: 'Sign an APK or App Bundle.',
  description:
    'Writes a signed copy and verifies it. APKs are aligned first, for 16 KB memory pages too. The original stays as it is. ' +
    PASSWORD_HELP,
  input: z.object({
    file: artifactField,
    key: z
      .string()
      .optional()
      .describe('Name of the key. "debug" is the one for testing. Default: signing.key in the configuration.')
      .meta({ placeholder: 'name' }),
    keystore: z
      .string()
      .optional()
      .describe('Use a key in this keystore without importing it.')
      .meta({ placeholder: 'file' }),
    alias: z
      .string()
      .optional()
      .describe('Alias of the key in --keystore. Needed when there are several.')
      .meta({ placeholder: 'alias' }),
    output: z
      .string()
      .optional()
      .describe('File to write. Default: next to the original, ending in -signed.')
      .meta({ placeholder: 'file' }),
    overwrite: z.boolean().default(false).describe('Replace the output file if it exists.'),
    replaceSignature: z
      .boolean()
      .default(false)
      .describe('Sign a file that is signed already, dropping its signature.'),
  }),
  positionals: ['file'],
  output: z.object({ source: z.string(), key: signingKeySchema, signature: signatureReportSchema }),
  errors: [
    ...ARTIFACT_ERRORS,
    'FILE_EXISTS',
    'ALREADY_SIGNED',
    'KEY_NOT_FOUND',
    'KEY_AMBIGUOUS',
    'KEY_EXPIRED',
    'KEYSTORE_INVALID',
    ...PASSWORD_ERRORS,
    'SIGNING_FAILED',
    ...JAVA_ERRORS,
  ],
  examples: [
    { command: 'macaron sign app-release-unsigned.apk --key release', description: 'Sign an APK' },
    { command: 'macaron sign app-release.aab --key upload', description: 'Sign a bundle for Google Play' },
    {
      command: 'macaron sign app.apk --keystore ci.jks --alias release --output app-signed.apk',
      description: 'Sign in CI, with the password in MACARON_KEYSTORE_PASSWORD',
    },
  ],
  suggest: {
    key: async ({ macaron, signal }) =>
      (await macaron.keys.list({ signal })).map((key) => ({ value: key.name, hint: PURPOSES[key.purpose] })),
  },
  prompt: {
    file: askArtifact,
    key: async (context, { keystore }) =>
      keystore === undefined && (await context.macaron.keys.defaultName()) === undefined
        ? pickKey(context, 'Sign with which key?')
        : undefined,
  },
  plan: async ({ macaron }, { file, key, keystore, output, replaceSignature }) => {
    const name = keystore ? basename(keystore) : (key ?? (await macaron.keys.defaultName()));
    return {
      summary: `Sign ${basename(file)}${name ? ` with ${name}` : ''}.`,
      effects: [
        `Writes ${macaron.signing.outputFor(file, output)}`,
        ...(replaceSignature ? ['Drops the signature it has now, if any'] : []),
      ],
    };
  },
  run: async (context, { file, key, keystore, alias, ...options }) => {
    if (keystore === undefined ? alias !== undefined : key !== undefined) {
      throw new MacaronError(
        'INVALID_ARGUMENT',
        keystore === undefined
          ? '--alias belongs to --keystore. Keys that Macaron manages have a name, for --key.'
          : 'Pass either --key or --keystore.',
      );
    }
    return context.macaron.signing.sign(file, {
      ...options,
      key: keystore === undefined ? key : { keystore, alias },
      signal: context.signal,
      onProgress: context.onProgress,
      askPasswords: askPasswords(context),
    });
  },
  render: ({ terminal }, { key, signature }) => {
    terminal.success(`Signed with ${key.name}: ${signature.file}`);
    if (key.purpose === 'debug') terminal.note('The debug key is for testing. Stores do not accept it.');
    if (key.purpose === 'upload' && signature.format === 'apk') {
      terminal.note(
        'This is an upload key. Users cannot update from an app that Google Play signed to this file.',
      );
    }
  },
});

export const signInfo = defineCommand({
  path: ['sign', 'info'],
  summary: 'Show how an APK or App Bundle is signed.',
  input: z.object({ file: artifactField }),
  positionals: ['file'],
  output: z.object({ signature: signatureReportSchema }),
  errors: [...ARTIFACT_ERRORS, ...JAVA_ERRORS],
  examples: [{ command: 'macaron sign info app-release.apk', description: 'See who signed an app, and how' }],
  prompt: { file: askArtifact },
  run: async ({ macaron, signal }, { file }) => ({ signature: await macaron.signing.info(file, { signal }) }),
  render: ({ terminal }, { signature }) => {
    const { signed, valid, schemes, key, aligned, certificates, problems } = signature;
    terminal.fields([
      [
        'signature',
        valid ? terminal.style('green', 'valid') : terminal.style('red', signed ? 'broken' : 'none'),
      ],
      ['schemes', schemes.join(', ')],
      ['key', key],
      ['aligned', aligned === null ? undefined : aligned ? 'yes, for 16 KB pages too' : 'no'],
    ]);
    for (const certificate of certificates) terminal.fields(certificateFields(terminal, certificate));
    if (signed) for (const problem of problems) terminal.line(problem);
  },
});

export const signVerify = defineCommand({
  path: ['sign', 'verify'],
  summary: 'Check the signature of an APK or App Bundle.',
  description: 'Fails unless the file is signed, and unchanged since. For scripts, and before publishing.',
  input: z.object({ file: artifactField }),
  positionals: ['file'],
  output: z.object({ signature: signatureReportSchema }),
  errors: [...ARTIFACT_ERRORS, 'SIGNATURE_INVALID', ...JAVA_ERRORS],
  examples: [
    { command: 'macaron sign verify app-release.apk', description: 'Fail if the signature is broken' },
  ],
  prompt: { file: askArtifact },
  run: async ({ macaron, signal }, { file }) => ({
    signature: await macaron.signing.verify(file, { signal }),
  }),
  render: ({ terminal }, { signature }) => {
    const [certificate] = signature.certificates;
    terminal.success(`Signed by ${signature.key ?? certificate?.subject} (${signature.schemes.join(', ')})`);
  },
});
