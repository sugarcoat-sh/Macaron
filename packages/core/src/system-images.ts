import type { SdkPackage } from './models.ts';
import { toNumber } from './util.ts';

const IMAGE_PREFERENCE = ['google_apis', 'default', 'google_apis_playstore'];

/** Best image for this host: matching CPU first, then newest Android, then the most useful variant. */
export function chooseSystemImage(
  packages: readonly SdkPackage[],
  abi: string,
  apiLevel?: number,
): SdkPackage | undefined {
  const rank = (tag: string | undefined) => {
    const index = IMAGE_PREFERENCE.indexOf(tag ?? '');
    return index === -1 ? IMAGE_PREFERENCE.length : index;
  };
  return packages
    .map((entry) => ({ entry, parts: entry.path.split(';') }))
    .filter(({ parts }) => parts[0] === 'system-images' && parts[3] === abi)
    .map(({ entry, parts }) => ({
      entry,
      api: toNumber(/^android-(\d+)/.exec(parts[1] ?? '')?.[1]),
      tag: parts[2],
    }))
    .filter(({ api }) => api !== null && (apiLevel === undefined || api === apiLevel))
    .sort((a, b) => (b.api ?? 0) - (a.api ?? 0) || rank(a.tag) - rank(b.tag))[0]?.entry;
}
