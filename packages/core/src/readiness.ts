import { type Adb, statusFromState } from './adb.ts';
import { MacaronError } from './errors.ts';
import type { OperationOptions } from './progress.ts';
import { sleep } from './util.ts';

const POLL_MS = 1000;

export const DEFAULT_BOOT_TIMEOUT_MS = 5 * 60_000;

const TRANSIENT = new Set([
  'DEVICE_NOT_FOUND',
  'DEVICE_OFFLINE',
  'TOOL_FAILED',
  'OPERATION_TIMEOUT',
  'ADB_SERVER_FAILED',
]);

/** Runs a probe, reading "not reachable just now" as an empty answer. Real errors still surface. */
async function probe(run: () => Promise<string>, signal?: AbortSignal): Promise<string> {
  try {
    return (await run()).trim();
  } catch (error) {
    if (!signal?.aborted && error instanceof MacaronError && TRANSIENT.has(error.code)) return '';
    throw error;
  }
}

export type BootStage = 'connecting' | 'booting' | 'starting-services' | 'ready';

const STAGE_MESSAGE: Record<BootStage, string> = {
  connecting: 'Waiting for the device to appear in ADB',
  booting: 'Waiting for Android to boot',
  'starting-services': 'Waiting for Android services',
  ready: 'Ready',
};

/** Checks how far a device has come. `ready` means that apps can be installed and launched. */
export async function bootStage(adb: Adb, serial: string, signal?: AbortSignal): Promise<BootStage> {
  const device = (await adb.devices(signal)).find((entry) => entry.serial === serial);
  if (device?.state !== 'device') {
    if (device && statusFromState(device.state) === 'no-permissions') {
      throw new MacaronError('PERMISSION_DENIED', `This user is not allowed to access ${serial} over USB.`);
    }
    return 'connecting';
  }
  const timeout = 15_000;
  const booted = await probe(
    () => adb.shell(serial, 'getprop sys.boot_completed', { signal, timeout }),
    signal,
  );
  if (booted !== '1') return 'booting';
  // The boot property can be set moments before the package manager answers.
  const services = await probe(() => adb.shell(serial, 'pm path android', { signal, timeout }), signal);
  return services.startsWith('package:') ? 'ready' : 'starting-services';
}

export interface WaitForBootOptions extends OperationOptions {
  operation: string;
  timeout?: number;
  /** Called between polls. Throw to stop waiting, for example because the emulator has exited. */
  check?: () => Promise<void> | void;
  onTimeout: (stage: BootStage, timeout: number) => MacaronError;
}

/** Polls until the device is ready, reporting each stage once. */
export async function waitForBoot(adb: Adb, serial: string, options: WaitForBootOptions): Promise<void> {
  const { signal, timeout = DEFAULT_BOOT_TIMEOUT_MS, onProgress, operation } = options;
  const deadline = performance.now() + timeout;
  let reported: BootStage | undefined;
  for (;;) {
    await options.check?.();
    const stage = await bootStage(adb, serial, signal);
    if (stage !== reported) {
      reported = stage;
      onProgress?.({ operation, stage, message: STAGE_MESSAGE[stage], percent: null });
    }
    if (stage === 'ready') return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw options.onTimeout(stage, timeout);
    await sleep(Math.min(POLL_MS, remaining), signal);
  }
}
