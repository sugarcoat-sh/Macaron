import { z } from 'zod';

/**
 * Data models shared by the API and every interface. Each is a Zod schema, so the same definition gives us
 * static types, runtime validation and the JSON Schemas published by `macaron schema`.
 *
 * Fields are always present: a value that could not be determined is `null`, never missing.
 */

export const deviceStatusSchema = z
  .enum([
    'ready',
    'booting',
    'offline',
    'unauthorized',
    'no-permissions',
    'recovery',
    'disconnected',
    'unknown',
  ])
  .describe(
    'ready: booted and usable. booting: visible to ADB but Android has not finished starting. ' +
      'unauthorized: waiting for the debugging prompt to be accepted on the device.',
  );
export type DeviceStatus = z.infer<typeof deviceStatusSchema>;

export const deviceSchema = z.object({
  id: z.string().describe('ADB serial. Pass this to --device.'),
  serial: z
    .string()
    .nullable()
    .describe('Serial number of the hardware, which stays the same over USB and Wi-Fi. Null for emulators.'),
  name: z.string().describe('Alias, virtual device name or model, whichever is most specific.'),
  alias: z.string().nullable(),
  kind: z.enum(['physical', 'emulator']),
  connection: z.enum(['usb', 'wifi', 'emulator']),
  status: deviceStatusSchema,
  avd: z.string().nullable().describe('Virtual device name, for emulators.'),
  manufacturer: z.string().nullable(),
  model: z.string().nullable(),
  androidVersion: z.string().nullable(),
  apiLevel: z.number().int().nullable(),
  abi: z.string().nullable(),
});
export type DeviceSummary = z.infer<typeof deviceSchema>;

export const deviceInfoSchema = deviceSchema.extend({
  abis: z.array(z.string()),
  buildFingerprint: z.string().nullable(),
  battery: z.object({ level: z.number(), charging: z.boolean() }).nullable(),
  storage: z.object({ totalBytes: z.number(), availableBytes: z.number() }).nullable(),
  screen: z.object({ width: z.number(), height: z.number(), density: z.number().nullable() }).nullable(),
});
export type DeviceInfo = z.infer<typeof deviceInfoSchema>;

export const deviceEventSchema = z.object({
  type: z.enum(['connected', 'changed', 'disconnected']),
  device: deviceSchema,
});
export type DeviceEvent = z.infer<typeof deviceEventSchema>;

export const emulatorSchema = z.object({
  name: z.string(),
  displayName: z.string(),
  running: z.boolean(),
  deviceId: z.string().nullable().describe('ADB serial while running.'),
  apiLevel: z.number().int().nullable(),
  abi: z.string().nullable(),
  services: z.enum(['none', 'google-apis', 'google-play', 'other']),
  profile: z.string().nullable(),
  systemImage: z.string().nullable().describe('SDK package path of the system image.'),
  systemImageInstalled: z.boolean(),
  ramMb: z.number().nullable(),
  cpuCores: z.number().nullable(),
  storageMb: z.number().nullable(),
  screen: z.object({ width: z.number(), height: z.number(), density: z.number().nullable() }).nullable(),
  path: z.string(),
});
export type EmulatorSummary = z.infer<typeof emulatorSchema>;

export const snapshotSchema = z.object({
  name: z.string(),
  createdAt: z.string().describe('ISO 8601, UTC.'),
  bytes: z.number().describe('Space taken up by its files, without disk contents.'),
});
export type Snapshot = z.infer<typeof snapshotSchema>;

export const deviceProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  manufacturer: z.string(),
  tag: z.string().nullable().describe('Form factor such as android-tv. Null for phones and tablets.'),
});
export type DeviceProfile = z.infer<typeof deviceProfileSchema>;

export const sdkPackageSchema = z.object({
  path: z.string().describe('Package path as used by sdkmanager, such as platforms;android-36.'),
  version: z.string().nullable(),
  description: z.string().nullable(),
  location: z.string(),
});
export type SdkPackage = z.infer<typeof sdkPackageSchema>;

export const availablePackageSchema = z.object({
  path: z.string().describe('Package path as used by sdkmanager, such as platforms;android-36.'),
  version: z.string(),
  description: z.string(),
  installed: z.string().nullable().describe('Installed version, or null.'),
});
export type AvailablePackage = z.infer<typeof availablePackageSchema>;

export const packageUpdateSchema = z.object({
  path: z.string(),
  from: z.string().nullable(),
  to: z.string(),
});
export type PackageUpdate = z.infer<typeof packageUpdateSchema>;

export const sdkInfoSchema = z.object({
  path: z.string(),
  source: z.string().describe('How this installation was found.'),
  tools: z.record(z.string(), z.string().nullable()).describe('Resolved executable paths.'),
});
export type SdkInfo = z.infer<typeof sdkInfoSchema>;

export const javaInstallationSchema = z.object({
  home: z.string(),
  version: z.string().nullable(),
  major: z.number().int().nullable(),
  vendor: z.string().nullable(),
  source: z.string().describe('How this installation was found.'),
  selected: z.boolean(),
});
export type JavaInstallation = z.infer<typeof javaInstallationSchema>;

export const appSchema = z.object({
  package: z.string(),
  versionCode: z.number().nullable(),
  uid: z.number().nullable(),
  system: z.boolean(),
});
export type AppSummary = z.infer<typeof appSchema>;

export const appPermissionSchema = z.object({
  name: z.string(),
  granted: z.boolean(),
  runtime: z.boolean().describe('Runtime permissions can be changed with app grant and app revoke.'),
});
export type AppPermission = z.infer<typeof appPermissionSchema>;

export const appInfoSchema = appSchema.extend({
  versionName: z.string().nullable(),
  minSdk: z.number().nullable(),
  targetSdk: z.number().nullable(),
  debuggable: z.boolean(),
  installedAt: z.string().nullable().describe('Device local time.'),
  updatedAt: z.string().nullable().describe('Device local time.'),
  installer: z.string().nullable(),
  launchActivity: z.string().nullable(),
  apkPaths: z.array(z.string()),
  processes: z.array(z.object({ pid: z.number(), name: z.string() })),
  permissions: z.array(appPermissionSchema),
});
export type AppInfo = z.infer<typeof appInfoSchema>;

export const apkInfoSchema = z.object({
  package: z.string(),
  label: z.string().nullable(),
  versionName: z.string().nullable(),
  versionCode: z.number().nullable(),
  minSdk: z.number().nullable(),
  targetSdk: z.number().nullable(),
  launchActivity: z.string().nullable(),
});
export type ApkInfo = z.infer<typeof apkInfoSchema>;

export const appLaunchSchema = z.object({
  package: z.string(),
  activity: z.string(),
  pid: z.number().nullable(),
  launchState: z.string().nullable().describe('COLD, WARM or HOT, when Android reports it.'),
  totalTimeMs: z.number().nullable(),
});
export type AppLaunch = z.infer<typeof appLaunchSchema>;

export const fileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['file', 'directory', 'symlink', 'other']),
  size: z.number().describe('Bytes.'),
  modifiedAt: z.string().describe('ISO 8601, UTC.'),
  mode: z.string().describe('Octal permissions, such as 660.'),
  owner: z.string(),
  group: z.string(),
  target: z.string().nullable().describe('Where a symlink points.'),
});
export type FileEntry = z.infer<typeof fileEntrySchema>;

export const fileTransferSchema = z.object({
  source: z.string(),
  target: z.string().describe('Full path that was written.'),
  files: z.number().int(),
  bytes: z.number(),
});
export type FileTransfer = z.infer<typeof fileTransferSchema>;

export const portRuleSchema = z.object({
  direction: z
    .enum(['forward', 'reverse'])
    .describe('forward: this computer listens. reverse: the device listens.'),
  computer: z.string().describe('Endpoint on this computer, such as tcp:3000.'),
  device: z.string().describe('Endpoint on the device, such as tcp:3000.'),
});
export type PortRule = z.infer<typeof portRuleSchema>;

export const LOG_LEVELS = ['verbose', 'debug', 'info', 'warning', 'error', 'fatal'] as const;
export const logLevelSchema = z.enum(LOG_LEVELS);
export type LogLevel = z.infer<typeof logLevelSchema>;

export const logEntrySchema = z.object({
  timestamp: z.string().describe('ISO 8601, UTC.'),
  level: logLevelSchema,
  tag: z.string(),
  pid: z.number(),
  tid: z.number(),
  uid: z.string().nullable(),
  message: z.string(),
});
export type LogEntry = z.infer<typeof logEntrySchema>;

export const screenshotSchema = z.object({
  path: z.string(),
  width: z.number(),
  height: z.number(),
  bytes: z.number(),
});
export type Screenshot = z.infer<typeof screenshotSchema>;

export const recordingSchema = z.object({
  path: z.string(),
  durationMs: z.number(),
  bytes: z.number(),
});
export type Recording = z.infer<typeof recordingSchema>;

export const UI_STATES = [
  'clickable',
  'long-clickable',
  'scrollable',
  'checkable',
  'checked',
  'focused',
  'selected',
  'disabled',
  'password',
] as const;

export const uiElementSchema = z.object({
  depth: z.number().describe('How deeply it is nested in the other elements listed.'),
  type: z.string().describe('Class without its package, such as EditText.'),
  text: z.string().nullable(),
  description: z.string().nullable().describe('What screen readers say, such as the name of an icon.'),
  id: z.string().nullable().describe('Resource id or test tag, such as com.example.app:id/login.'),
  states: z.array(z.enum(UI_STATES)),
  center: z.object({ x: z.number(), y: z.number() }).describe('Where to tap it, in pixels.'),
  bounds: z.object({ left: z.number(), top: z.number(), width: z.number(), height: z.number() }),
});
export type UiElement = z.infer<typeof uiElementSchema>;

export const uiSnapshotSchema = z.object({
  app: z.string().nullable().describe('Package name of the app the window belongs to.'),
  elements: z.array(uiElementSchema),
});
export type UiSnapshot = z.infer<typeof uiSnapshotSchema>;

export const doctorCheckSchema = z.object({
  id: z.string(),
  title: z.string(),
  status: z.enum(['pass', 'warn', 'fail', 'skip']),
  message: z.string(),
  suggestion: z.string().nullable(),
});
export type DoctorCheck = z.infer<typeof doctorCheckSchema>;

export const doctorReportSchema = z.object({
  healthy: z.boolean().describe('False when any check has status fail.'),
  checks: z.array(doctorCheckSchema),
});
export type DoctorReport = z.infer<typeof doctorReportSchema>;

export const projectKindSchema = z.enum(['native', 'capacitor', 'cordova', 'react-native', 'flutter']);
export type ProjectKind = z.infer<typeof projectKindSchema>;

export const projectLocationSchema = z.object({
  kind: projectKindSchema,
  root: z.string().describe('Directory of the whole project.'),
  gradleRoot: z.string().describe('Directory of its Android project, where Gradle runs.'),
});
export type ProjectLocation = z.infer<typeof projectLocationSchema>;

export const projectVariantSchema = z.object({
  name: z.string().describe('Such as freeDebug.'),
  buildType: z.string().nullable(),
  flavors: z.array(z.string()),
  applicationId: z.string().nullable(),
});
export type ProjectVariant = z.infer<typeof projectVariantSchema>;

export const projectModuleSchema = z.object({
  path: z.string().describe('Gradle path, such as :app.'),
  type: z.enum(['application', 'library', 'dynamic-feature', 'test']),
  directory: z.string(),
  buildDirectory: z.string(),
  pluginVersion: z.string().nullable().describe('Version of the Android Gradle Plugin.'),
  variants: z.array(projectVariantSchema),
});
export type ProjectModule = z.infer<typeof projectModuleSchema>;

export const projectInfoSchema = projectLocationSchema.extend({
  gradleVersion: z.string().nullable(),
  modules: z.array(projectModuleSchema),
});
export type ProjectInfo = z.infer<typeof projectInfoSchema>;

export const buildFormatSchema = z.enum(['apk', 'aab']);
export type BuildFormat = z.infer<typeof buildFormatSchema>;

export const artifactSchema = z.object({
  path: z.string(),
  format: buildFormatSchema,
  abi: z.string().nullable().describe('Set when there is one APK per CPU architecture.'),
  versionName: z.string().nullable(),
  versionCode: z.number().nullable(),
  bytes: z.number(),
});
export type Artifact = z.infer<typeof artifactSchema>;

export const buildResultSchema = z.object({
  module: z.string(),
  variant: z.string(),
  format: buildFormatSchema,
  applicationId: z.string().nullable(),
  artifacts: z.array(artifactSchema),
  builtAt: z.string().describe('ISO 8601.'),
  durationMs: z.number(),
  logFile: z.string().describe('Complete output of Gradle.'),
});
export type BuildResult = z.infer<typeof buildResultSchema>;

/** An earlier build whose files are still there. Its log may not be. */
export const savedBuildSchema = buildResultSchema.omit({ logFile: true });
export type SavedBuild = z.infer<typeof savedBuildSchema>;

/** An error in a source file. Part of the details of BUILD_FAILED. */
export interface BuildProblem {
  file: string;
  line: number;
  column: number | null;
  message: string;
}

/** A failed test. Part of the details of TESTS_FAILED. */
export interface TestFailure {
  className: string;
  name: string;
  message: string;
  trace: string;
}

export const testResultSchema = z.object({
  module: z.string(),
  variant: z.string(),
  device: z.string().nullable().describe('Null for unit tests, which run on this computer.'),
  total: z.number(),
  passed: z.number(),
  failed: z.number(),
  skipped: z.number(),
  durationMs: z.number(),
  logFile: z.string(),
});
export type TestResult = z.infer<typeof testResultSchema>;

export const setupStepSchema = z.object({
  id: z.enum(['java', 'command-line-tools', 'package']),
  title: z.string(),
  status: z.enum(['present', 'missing', 'installed']),
  location: z.string(),
});
export type SetupStep = z.infer<typeof setupStepSchema>;

export const progressEventSchema = z.object({
  operation: z.string(),
  stage: z.string(),
  message: z.string(),
  percent: z.number().nullable(),
});
export type ProgressEvent = z.infer<typeof progressEventSchema>;

/** `app-signing` identifies an app to Android. `upload` only proves to Google Play who uploads it. */
export const keyPurposeSchema = z.enum(['app-signing', 'upload', 'debug']);
export type KeyPurpose = z.infer<typeof keyPurposeSchema>;

export const certificateSchema = z.object({
  subject: z.string(),
  issuer: z.string(),
  serialNumber: z.string(),
  algorithm: z.string().describe('Such as "RSA 4096" or "EC prime256v1".'),
  validFrom: z.string(),
  validUntil: z.string(),
  expired: z.boolean(),
  sha1: z.string().describe('Fingerprint, as Google Play and Firebase show it.'),
  sha256: z.string(),
});
export type Certificate = z.infer<typeof certificateSchema>;

export const signingKeySchema = z.object({
  name: z.string(),
  purpose: keyPurposeSchema,
  file: z.string().describe('The keystore, which holds the private key.'),
  format: z.enum(['pkcs12', 'jks']),
  alias: z.string().describe('Name of the key within the keystore.'),
  certificate: certificateSchema,
});
export type SigningKey = z.infer<typeof signingKeySchema>;

export const signatureReportSchema = z.object({
  file: z.string(),
  format: z.enum(['apk', 'aab']),
  signed: z.boolean(),
  valid: z.boolean().describe('Signed, and unchanged since.'),
  schemes: z
    .array(z.string())
    .describe('Signature schemes in use: v1 is JAR signing, v2 and later are APK only.'),
  certificates: z.array(certificateSchema),
  key: z.string().nullable().describe('Name of the key it was signed with, if Macaron manages it.'),
  aligned: z.boolean().nullable().describe('Whether an APK is aligned, for 16 KB memory pages too.'),
  problems: z.array(z.string()),
});
export type SignatureReport = z.infer<typeof signatureReportSchema>;

export const playReleaseSchema = z.object({
  name: z.string().nullable(),
  versionCodes: z.array(z.number()),
  status: z.enum(['draft', 'rolling-out', 'halted', 'completed']),
  rollout: z.number().describe('Percentage of users who can get it.'),
  notes: z.record(z.string(), z.string()).describe('What is new, by language.'),
});
export type PlayRelease = z.infer<typeof playReleaseSchema>;

export const playTrackSchema = z.object({
  track: z
    .string()
    .describe('internal, alpha (closed testing), beta (open testing), production, or another.'),
  releases: z.array(playReleaseSchema),
});
export type PlayTrack = z.infer<typeof playTrackSchema>;

export const publishResultSchema = z.object({
  package: z.string(),
  track: z.string(),
  release: playReleaseSchema,
  published: z.boolean().describe('False if Google only checked it.'),
});
export type PublishResult = z.infer<typeof publishResultSchema>;

export const installationSchema = z.object({
  kind: z
    .enum(['standalone', 'npm', 'homebrew', 'application', 'source'])
    .describe('What installed it. The application is the desktop one, which has a macaron of its own.'),
  file: z.string().describe('The program that runs.'),
});
export type Installation = z.infer<typeof installationSchema>;
