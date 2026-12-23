import type { Device } from './device.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import { findOnPath } from './java.ts';
import type { ProcessRunner } from './process.ts';
import type { OperationOptions } from './progress.ts';
import type { AndroidSdk } from './sdk.ts';

const INSTALL: Partial<Record<NodeJS.Platform, string>> = {
  darwin: 'Install it with: brew install scrcpy',
  win32: 'Install it with: winget install --exact Genymobile.scrcpy',
};

export interface MirrorOptions extends OperationOptions {
  /** Further options for scrcpy, such as `--turn-screen-off`. */
  scrcpyArgs?: readonly string[];
}

/** scrcpy, which shows the screen of a device in a window. An optional tool that Macaron neither has nor installs. */
export class Scrcpy {
  readonly #host: Host;
  readonly #sdk: AndroidSdk;
  readonly #runner: ProcessRunner;

  constructor(host: Host, sdk: AndroidSdk, runner: ProcessRunner) {
    this.#host = host;
    this.#sdk = sdk;
    this.#runner = runner;
  }

  /** Returns once the window is closed. */
  async mirror(device: Device, { scrcpyArgs = [], signal, onProgress }: MirrorOptions = {}): Promise<void> {
    const scrcpy = await findOnPath(this.#host, 'scrcpy');
    if (!scrcpy) {
      throw new MacaronError('TOOL_NOT_FOUND', 'Mirroring needs scrcpy, which is not installed.', {
        suggestion:
          INSTALL[this.#host.platform] ??
          'Install it as described at https://github.com/Genymobile/scrcpy/blob/master/doc/linux.md',
        details: { tool: 'scrcpy' },
      });
    }
    await device.assertReady(signal);
    onProgress?.({
      operation: 'screen.mirror',
      stage: 'mirroring',
      message: `Showing ${device.name}`,
      percent: null,
    });
    const args = [`--serial=${device.id}`, `--window-title=${device.name}`, ...scrcpyArgs];
    // It would use an adb of its own otherwise. Two versions keep restarting the server of the other.
    const env = { ...(await this.#sdk.toolEnvironment()), ADB: await this.#sdk.tool('adb') };
    const result = await this.#runner.run(scrcpy, args, { signal, env });
    if (result.exitCode === 0) return;
    const output = `${result.stdout.toString('utf8')}\n${result.stderr}`;
    const reason =
      result.exitCode === 2 ? 'The device was disconnected.' : /^ERROR: (.*)$/m.exec(output)?.[1];
    throw new MacaronError('TOOL_FAILED', `scrcpy ended: ${reason ?? `exit code ${result.exitCode}`}`, {
      details: { tool: 'scrcpy', exitCode: result.exitCode, output: output.trim().slice(-4000) },
    });
  }
}
