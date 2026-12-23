import { realpath, statfs } from 'node:fs/promises';
import type { Config } from './config.ts';
import type { Devices } from './devices.ts';
import type { Emulators } from './emulators.ts';
import { MacaronError } from './errors.ts';
import { type Host, hostAbi } from './host.ts';
import { findOnPath, type Java, MINIMUM_JAVA } from './java.ts';
import type { DoctorCheck, DoctorReport } from './models.ts';
import type { AndroidSdk } from './sdk.ts';
import { isDirectory } from './util.ts';

type Outcome = Omit<DoctorCheck, 'id' | 'title' | 'suggestion'> & { suggestion?: string };

const pass = (message: string): Outcome => ({ status: 'pass', message });
const skip = (message: string): Outcome => ({ status: 'skip', message });
const warn = (message: string, suggestion?: string): Outcome => ({ status: 'warn', message, suggestion });
const fail = (message: string, suggestion?: string): Outcome => ({ status: 'fail', message, suggestion });

/** A system image with a booted emulator takes about this much. */
const LOW_DISK_BYTES = 10 * 1024 ** 3;

export interface DoctorContext {
  host: Host;
  config: Config;
  sdk: AndroidSdk;
  java: Java;
  devices: Devices;
  emulators: Emulators;
}

/** `fail` is kept for problems that stop Macaron from working. Everything else that needs attention is `warn`. */
export async function diagnose(
  context: DoctorContext,
  options: { signal?: AbortSignal } = {},
): Promise<DoctorReport> {
  const { host, config, sdk, java, devices, emulators } = context;
  const { signal } = options;
  const checks: [id: string, title: string, run: () => Promise<Outcome>][] = [
    [
      'sdk',
      'Android SDK',
      async () => {
        const path = await sdk.path();
        return pass(`${path} (${(await sdk.locate())?.source})`);
      },
    ],
    [
      'environment',
      'Environment variables',
      async () => {
        const { ANDROID_HOME, ANDROID_SDK_ROOT, JAVA_HOME } = host.env;
        const used = (await sdk.locate())?.path;
        for (const [name, value] of Object.entries({ ANDROID_HOME, ANDROID_SDK_ROOT })) {
          if (value && !(await isDirectory(value))) {
            return warn(`${name} points to ${value}, which does not exist.`, `Correct or unset ${name}.`);
          }
        }
        if (ANDROID_HOME && ANDROID_SDK_ROOT && ANDROID_HOME !== ANDROID_SDK_ROOT) {
          return warn(
            'ANDROID_HOME and ANDROID_SDK_ROOT differ.',
            'Unset ANDROID_SDK_ROOT, which is deprecated.',
          );
        }
        if (JAVA_HOME && !(await java.inspect(JAVA_HOME))) {
          return warn(`JAVA_HOME points to ${JAVA_HOME}, which has no Java.`, 'Correct or unset JAVA_HOME.');
        }
        if (!ANDROID_HOME && used) {
          return warn(
            'ANDROID_HOME is not set. Macaron does not need it, but Gradle does.',
            `Set ANDROID_HOME=${used}`,
          );
        }
        return pass('Consistent');
      },
    ],
    [
      'adb',
      'ADB',
      async () => {
        const path = await sdk.tool('adb');
        const result = await sdk.run('adb', ['version'], { signal, timeout: 15_000 });
        const version = /^Version (\S+)/m.exec(result.stdout.toString('utf8'))?.[1];
        if (!version)
          return fail(`${path} does not run.`, 'Reinstall it: macaron sdk install platform-tools');
        const other = await findOnPath(host, 'adb');
        if (other && (await realpath(other)) !== (await realpath(path))) {
          return warn(
            `${version}, but PATH has a different ADB at ${other}. Mixing versions restarts the ADB server and drops connections.`,
            `Put ${path} first on PATH, or remove the other copy.`,
          );
        }
        return pass(`${version} (${path})`);
      },
    ],
    [
      'java',
      'Java',
      async () => {
        const current = await java.current().catch(() => undefined);
        if (!current) {
          return warn(
            'Not found. Creating emulators and building apps need it.',
            'Install one: macaron java install',
          );
        }
        const description = `${current.version ?? 'unknown version'} (${current.home})`;
        if ((current.major ?? 0) < MINIMUM_JAVA) {
          return warn(`${description} is too old.`, 'Install one: macaron java install');
        }
        return pass(description);
      },
    ],
    [
      'command-line-tools',
      'SDK command-line tools',
      async () => {
        await sdk.path();
        const path = await sdk.findTool('avdmanager');
        return path
          ? pass(path)
          : warn(
              'Not installed. Installing packages and creating emulators need them.',
              'Install them: macaron setup',
            );
      },
    ],
    [
      'emulator',
      'Emulator',
      async () => {
        await sdk.path();
        const path = await sdk.findTool('emulator');
        return path ? pass(path) : warn('Not installed.', 'Install it: macaron sdk install emulator');
      },
    ],
    [
      'acceleration',
      'Emulator hardware acceleration',
      async () => {
        if (!(await sdk.findTool('emulator'))) return skip('The emulator is not installed.');
        const result = await sdk.run('emulator', ['-accel-check'], { signal, timeout: 30_000 });
        // The answer is framed as: "accel:", a status number, the message, "accel".
        const output = result.stdout.toString('utf8');
        const message = /accel:\s*\d+\s*([\s\S]*?)\s*accel\s*$/m.exec(output)?.[1]?.trim() ?? output.trim();
        return result.exitCode === 0
          ? pass(message || 'Available')
          : warn(
              message || 'Not available.',
              'Enable virtualisation: https://developer.android.com/studio/run/emulator-acceleration',
            );
      },
    ],
    [
      'emulators',
      'Virtual devices',
      async () => {
        await sdk.path();
        const list = await emulators.list({ signal });
        const broken = list.filter((emulator) => !emulator.systemImageInstalled);
        const [first] = broken;
        if (first) {
          return warn(
            `The system image is missing for ${broken.map((emulator) => emulator.name).join(', ')}.`,
            first.systemImage ? `Install it: macaron sdk install "${first.systemImage}"` : undefined,
          );
        }
        if (list.length > 0) return pass(list.map((emulator) => emulator.name).join(', '));
        const images = await emulators.systemImages();
        return images.length > 0
          ? warn('None created yet.', 'Create one: macaron emulator create')
          : warn(
              `None created yet, and no ${hostAbi(host)} system image is installed.`,
              `Install one: macaron sdk install "system-images;android-36;google_apis;${hostAbi(host)}"`,
            );
      },
    ],
    [
      'devices',
      'Connected devices',
      async () => {
        if (!(await sdk.findTool('adb'))) return skip('ADB is not installed.');
        const list = (await devices.list({ signal })).map((device) => device.summary);
        const problem = list.find((device) =>
          ['unauthorized', 'no-permissions', 'offline'].includes(device.status),
        );
        if (problem?.status === 'unauthorized') {
          return warn(
            `${problem.id} has not authorised this computer.`,
            'Accept the USB debugging prompt on the device.',
          );
        }
        if (problem?.status === 'no-permissions') {
          return warn(
            `This user may not access ${problem.id} over USB.`,
            'Add udev rules: https://developer.android.com/studio/run/device#setting-up',
          );
        }
        if (problem)
          return warn(`${problem.id} is offline.`, 'Reconnect it, or wait if it is still starting.');
        return pass(
          list.length === 0 ? 'None' : list.map((device) => `${device.name} (${device.status})`).join(', '),
        );
      },
    ],
    [
      'disk',
      'Disk space',
      async () => {
        const stats = await statfs((await sdk.locate())?.path ?? host.home);
        const free = stats.bavail * stats.bsize;
        const text = `${(free / 1024 ** 3).toFixed(1)} GB free`;
        return free < LOW_DISK_BYTES
          ? warn(`${text}. System images and emulators need several GB each.`, 'Free some space.')
          : pass(text);
      },
    ],
    [
      'configuration',
      'Configuration',
      async () => {
        const { ignoredKeys } = await config.inspect();
        return ignoredKeys.length > 0
          ? warn(`Unknown keys are ignored: ${ignoredKeys.join(', ')}.`)
          : pass('Valid');
      },
    ],
  ];
  const results = await Promise.all(
    checks.map(async ([id, title, run]): Promise<DoctorCheck> => {
      try {
        const { status, message, suggestion } = await run();
        return { id, title, status, message, suggestion: suggestion ?? null };
      } catch (error) {
        if (signal?.aborted) throw error;
        const known = MacaronError.from(error);
        // One missing SDK should read as one problem, not as five.
        if (known.code === 'SDK_NOT_FOUND' && id !== 'sdk') {
          return { id, title, status: 'skip', message: 'Needs an Android SDK.', suggestion: null };
        }
        return { id, title, status: 'fail', message: known.message, suggestion: known.suggestion ?? null };
      }
    }),
  );
  return { healthy: results.every((check) => check.status !== 'fail'), checks: results };
}
