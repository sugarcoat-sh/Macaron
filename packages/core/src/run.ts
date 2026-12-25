import type { Device } from './device.ts';
import type { Devices } from './devices.ts';
import type { Emulators } from './emulators.ts';
import { MacaronError } from './errors.ts';
import { type BuildOptions, chooseArtifact, type Project } from './gradle.ts';
import type { AppLaunch, BuildResult, SavedBuild } from './models.ts';

export interface RunOptions extends Omit<BuildOptions, 'format'> {
  /** A device, or a reference to one. Without it, the only one connected is used, or an emulator started. */
  device?: Device | string;
  /** Start this emulator, or use it if it is running. */
  emulator?: string;
  /** Milliseconds to wait for an emulator to boot. */
  bootTimeout?: number;
  /** `off` uses software emulation for an emulator that has to be started. */
  acceleration?: 'auto' | 'off';
  /** Use the last build instead of building again. Changes to the sources since then are not in it. */
  last?: boolean;
}

export interface RunOutcome {
  device: Device;
  build: SavedBuild & Partial<BuildResult>;
  launch: AppLaunch;
}

/** Finds the device to run on. An emulator is started in the background, so that it boots during the build. */
async function target(
  dependencies: {
    devices: Devices;
    emulators: Emulators;
    defaultEmulator: () => Promise<string | undefined>;
  },
  options: RunOptions,
): Promise<Device> {
  const { devices, emulators } = dependencies;
  const { signal, onProgress, acceleration } = options;
  const start = (name: string) => emulators.start(name, { signal, onProgress, acceleration });
  if (options.emulator !== undefined) return start(options.emulator);
  if (typeof options.device === 'object') return options.device;
  try {
    return await devices.select(options.device, { signal });
  } catch (error) {
    if (!(error instanceof MacaronError) || error.code !== 'NO_DEVICES') throw error;
    const existing = await emulators.list({ signal });
    const name =
      (await dependencies.defaultEmulator()) ?? (existing.length === 1 ? existing[0]?.name : undefined);
    if (name !== undefined) return start(name);
    throw new MacaronError('NO_DEVICES', 'No device is connected.', {
      suggestion:
        existing.length === 0
          ? 'Connect a phone, or create an emulator with "macaron emulator create".'
          : `Connect a phone, or start an emulator with --emulator: ${existing.map((entry) => entry.name).join(', ')}.`,
      details: { emulators: existing.map((entry) => entry.name) },
    });
  }
}

/** Builds an app, installs it and launches it, starting an emulator first if there is no device. */
export async function runProject(
  project: Project,
  dependencies: {
    devices: Devices;
    emulators: Emulators;
    defaultEmulator: () => Promise<string | undefined>;
  },
  options: RunOptions = {},
): Promise<RunOutcome> {
  const { signal, onProgress } = options;
  // A wrong variant should be reported before anything is started.
  const last = options.last ? await project.lastBuild(options) : undefined;
  if (!last) await project.select(options, options);
  const device = await target(dependencies, options);
  const build = last ?? (await project.build({ ...options, format: 'apk' }));
  if (device.status !== 'ready') {
    await device.waitUntilReady({ signal, onProgress, timeout: options.bootTimeout });
  }
  const { abis } = await device.info({ signal });
  const artifact = chooseArtifact(build.artifacts, abis);
  if (!artifact) {
    throw new MacaronError('ARTIFACT_NOT_FOUND', `The build has no APK for ${device.name}.`, {
      suggestion: `It supports ${abis.join(', ')}. Add one of these to the ABI splits of the project.`,
      details: { abis, artifacts: build.artifacts },
    });
  }
  const { app } = await device.apps.install(artifact.path, { signal, onProgress, allowTest: true });
  const name = build.applicationId ?? app?.package;
  if (!name) {
    throw new MacaronError('APP_LAUNCH_FAILED', 'The application id of the build is not known.', {
      suggestion: 'Launch it with "macaron app launch".',
    });
  }
  onProgress?.({ operation: 'project.run', stage: 'launching', message: `Launching ${name}`, percent: null });
  return { device, build, launch: await device.apps.launch(name, { signal }) };
}
