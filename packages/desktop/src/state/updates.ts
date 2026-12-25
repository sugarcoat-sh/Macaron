/** Newer versions of this application. */
import { computed, reactive } from 'vue';
import { checkForUpdate, downloadUpdate, installUpdate, openPage } from '../native.ts';
import { call, connect, disconnect } from './backend.ts';
import { confirmPlan } from './dialogs.ts';
import { notify } from './notices.ts';
import { isString, stored } from './storage.ts';
import { tasks } from './tasks.ts';

const RELEASES = 'https://github.com/sugarcoat-sh/Macaron/releases';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export const updates = reactive({
  state: 'idle' as 'idle' | 'checking' | 'downloading' | 'ready' | 'installing',
  /** The newer version, if there is one. */
  version: '',
  /** Whether the application can replace itself. Otherwise the user downloads the new one. */
  installable: false,
  percent: null as number | null,
  checkedAt: 0,
});

/** The version that the user does not want to be reminded of. The settings still offer it. */
const dismissed = stored('dismissedUpdate', '', isString);
export const reminder = computed(
  () => updates.version !== '' && (updates.state !== 'idle' || dismissed.value !== updates.version),
);

export function dismissUpdate(): void {
  dismissed.value = updates.version;
}

export async function checkNow(): Promise<void> {
  if (updates.state !== 'idle') return;
  updates.state = 'checking';
  try {
    const found = await checkForUpdate();
    updates.version = found?.version ?? '';
    updates.installable = found?.installable ?? false;
    updates.checkedAt = Date.now();
  } finally {
    updates.state = 'idle';
  }
}

export const openRelease = (version = updates.version) =>
  openPage(version ? `${RELEASES}/tag/v${version}` : `${RELEASES}/latest`);

function failed(error: unknown): void {
  notify({
    kind: 'error',
    text: 'Could not update Macaron',
    detail: String(error instanceof Error ? error.message : error),
    action: { label: 'Download it', run: () => void openRelease() },
  });
}

/** Downloads the new version, puts it in place of this one and starts it. */
export async function update(): Promise<void> {
  if (!updates.installable) return openRelease();
  if (updates.state === 'idle') {
    updates.state = 'downloading';
    updates.percent = null;
    try {
      await downloadUpdate((percent) => {
        updates.percent = percent;
      });
    } catch (error) {
      updates.state = 'idle';
      return failed(error);
    }
    updates.state = 'ready';
  }
  if (updates.state !== 'ready') return;
  // Asked once it is there, as this may have been started during the download.
  const running = [...tasks.values()].map(({ title }) => `Cancels: ${title}`);
  const summary = `Restart to update to ${updates.version}?`;
  if (running.length > 0 && !(await confirmPlan({ summary, effects: running }, 'Restart'))) return;
  updates.state = 'installing';
  disconnect();
  try {
    await installUpdate();
  } catch (error) {
    updates.state = 'idle';
    failed(error);
    await connect();
  }
}

/** Looks once a day, for as long as the user does not mind. Says nothing if that does not work, as when offline. */
export function watchForUpdates(): () => void {
  let triedAt = 0;
  const look = async () => {
    if (Date.now() - triedAt < DAY_MS) return;
    try {
      const { values } = await call('config.inspect', {});
      const wanted = values.find(({ key }) => key === 'updates.check')?.value;
      triedAt = Date.now();
      if (wanted === undefined || !['false', '0'].includes(wanted)) await checkNow();
    } catch {}
  };
  void look();
  // More often than that, as the computer may sleep in between.
  const timer = setInterval(look, HOUR_MS);
  return () => clearInterval(timer);
}
