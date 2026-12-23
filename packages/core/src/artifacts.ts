import { resolve } from 'node:path';
import { parseBadging } from './apps.ts';
import type { Bundletool } from './bundletool.ts';
import { MacaronError } from './errors.ts';
import type { Host } from './host.ts';
import type { OperationOptions } from './progress.ts';
import type { AndroidSdk } from './sdk.ts';
import { isFile } from './util.ts';

export interface ArtifactIdentity {
  package: string;
  versionCode: number | null;
  versionName: string | null;
  format: 'apk' | 'aab';
}

/** Tells which app an APK or App Bundle is. */
export class Artifacts {
  readonly #host: Host;
  readonly #sdk: AndroidSdk;
  readonly #bundletool: Bundletool;

  constructor(host: Host, sdk: AndroidSdk, bundletool: Bundletool) {
    this.#host = host;
    this.#sdk = sdk;
    this.#bundletool = bundletool;
  }

  async read(path: string, options: OperationOptions = {}): Promise<ArtifactIdentity> {
    const file = resolve(this.#host.cwd, path);
    if (!(await isFile(file)))
      throw new MacaronError('FILE_NOT_FOUND', `${file} does not exist.`, { details: { path: file } });
    if (/\.aab$/i.test(file)) return { ...(await this.#bundletool.identify(file, options)), format: 'aab' };
    const info = /\.apk$/i.test(file)
      ? parseBadging(
          (
            await this.#sdk.run('aapt2', ['dump', 'badging', file], { signal: options.signal })
          ).stdout.toString('utf8'),
        )
      : undefined;
    if (info) return { ...info, format: 'apk' };
    throw new MacaronError('UNSUPPORTED_ARTIFACT', `${file} is not an APK or App Bundle.`, {
      details: { path: file },
    });
  }
}
