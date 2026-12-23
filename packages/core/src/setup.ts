import { join } from 'node:path';
import type { Config } from './config.ts';
import { MacaronError } from './errors.ts';
import { type Host, hostAbi } from './host.ts';
import { DEFAULT_JAVA, type Java, MINIMUM_JAVA } from './java.ts';
import type { SetupStep } from './models.ts';
import type { OperationOptions } from './progress.ts';
import { type AndroidSdk, COMMAND_LINE_TOOLS } from './sdk.ts';
import { chooseSystemImage } from './system-images.ts';

/** Android version that new environments are set up for. */
export const DEFAULT_API_LEVEL = 36;

export interface SetupOptions extends OperationOptions {
  /** Where to install the SDK if there is none. Defaults to where Android Studio puts it. */
  sdkPath?: string;
  /** Android API level to install the platform and system image for. */
  apiLevel?: number;
  /** Install the emulator and a system image. Defaults to true. */
  emulator?: boolean;
  /** Must be true, and only when the user has agreed to the Android SDK licences. */
  acceptLicenses?: boolean;
}

export interface SetupDependencies {
  host: Host;
  config: Config;
  java: Java;
  sdk: AndroidSdk;
}

/** Works out what a computer still needs for Android development. Changes nothing. */
export async function planSetup(
  { host, java, sdk }: SetupDependencies,
  options: SetupOptions = {},
): Promise<{ sdkPath: string; steps: SetupStep[] }> {
  const steps: SetupStep[] = [];
  const recent = (await java.list()).filter((entry) => (entry.major ?? 0) >= MINIMUM_JAVA);
  const current = recent.find((entry) => entry.selected) ?? recent[0];
  steps.push({
    id: 'java',
    title: current ? `Java ${current.version}` : `Java ${DEFAULT_JAVA} (Eclipse Temurin)`,
    status: current ? 'present' : 'missing',
    location: current?.home ?? java.directory,
  });

  const location = options.sdkPath
    ? { path: options.sdkPath }
    : await sdk.locate().catch((error: unknown) => {
        // A configured directory that is still empty is exactly what setup is for.
        if (error instanceof MacaronError && error.code === 'SDK_NOT_FOUND') return undefined;
        throw error;
      });
  const sdkPath = location?.path ?? (await sdk.defaultPath());
  const packages = await sdk.packagesIn(sdkPath);
  const installed = (pattern: RegExp) => packages.find((entry) => pattern.test(entry.path));
  const add = (id: SetupStep['id'], name: string, present: { path: string } | undefined) =>
    steps.push({
      id,
      title: present?.path ?? name,
      status: present ? 'present' : 'missing',
      location: join(sdkPath, ...(present?.path ?? name).split(';')),
    });

  const api = options.apiLevel ?? DEFAULT_API_LEVEL;
  add('command-line-tools', COMMAND_LINE_TOOLS, installed(/^cmdline-tools;/));
  add('package', 'platform-tools', installed(/^platform-tools$/));
  // Without a wish for a certain version, any that is installed will do.
  add(
    'package',
    `platforms;android-${api}`,
    installed(
      options.apiLevel === undefined ? /^platforms;/ : new RegExp(`^platforms;android-${api}(?:\\.\\d+)?$`),
    ),
  );
  add(
    'package',
    `build-tools;${api}.0.0`,
    installed(options.apiLevel === undefined ? /^build-tools;/ : new RegExp(`^build-tools;${api}\\.`)),
  );
  if (options.emulator !== false) {
    const abi = hostAbi(host);
    add('package', 'emulator', installed(/^emulator$/));
    add(
      'package',
      `system-images;android-${api};google_apis;${abi}`,
      chooseSystemImage(packages, abi, options.apiLevel),
    );
  }
  return { sdkPath, steps };
}

/**
 * Installs what is missing for Android development. What is there already is used and left alone, so running it
 * again after an interruption continues where it stopped.
 */
export async function setup(
  dependencies: SetupDependencies,
  options: SetupOptions = {},
): Promise<{ sdkPath: string; steps: SetupStep[] }> {
  const { config, java, sdk } = dependencies;
  const { signal, onProgress, acceptLicenses } = options;
  const plan = await planSetup(dependencies, options);
  const missing = plan.steps.filter((step) => step.status === 'missing');
  if (missing.some((step) => step.id !== 'java')) sdk.assertConsent(acceptLicenses);

  if (missing.some((step) => step.id === 'java')) await java.install(DEFAULT_JAVA, { signal, onProgress });
  if (missing.some((step) => step.id === 'command-line-tools')) {
    await sdk.installCommandLineTools(plan.sdkPath, { signal, onProgress, acceptLicenses });
  } else sdk.use(plan.sdkPath, 'setup');
  const packages = missing.filter((step) => step.id === 'package').map((step) => step.title);
  if (packages.length > 0) await sdk.install(packages, { signal, onProgress, acceptLicenses });

  // Remember an unusual place, or later commands would not find it.
  sdk.refresh();
  const found = await sdk.locate().catch(() => undefined);
  if (found?.path !== plan.sdkPath) {
    await config.set('sdk.path', plan.sdkPath);
    sdk.use(plan.sdkPath, config.userFile);
  }
  return {
    sdkPath: plan.sdkPath,
    steps: plan.steps.map((step) => (step.status === 'missing' ? { ...step, status: 'installed' } : step)),
  };
}
