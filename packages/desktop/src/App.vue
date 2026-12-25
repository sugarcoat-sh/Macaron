<script setup lang="ts">
import {
  AppWindow,
  FolderTree,
  Hammer,
  KeyRound,
  LayoutGrid,
  MonitorSmartphone,
  Package,
  ScrollText,
  Search,
  Settings,
  Smartphone,
  Waypoints,
} from '@lucide/vue';
import { type Component, computed, onMounted, onScopeDispose, ref } from 'vue';
import CommandPalette from './components/CommandPalette.vue';
import DevicePicker from './components/DevicePicker.vue';
import EmptyState from './components/EmptyState.vue';
import NoticeList from './components/NoticeList.vue';
import QuestionDialog from './components/QuestionDialog.vue';
import TaskList from './components/TaskList.vue';
import UpdateCard from './components/UpdateCard.vue';
import { onOpenSettings } from './native.ts';
import { backend, connect } from './state/backend.ts';
import { questions } from './state/dialogs.ts';
import { dragging, dropTarget, listenForDrops } from './state/drop.ts';
import { currentView, go, VIEWS, type ViewName } from './state/navigation.ts';
import { applyTheme } from './state/theme.ts';
import { updates, watchForUpdates } from './state/updates.ts';
import ApplicationsView from './views/ApplicationsView.vue';
import BuildsView from './views/BuildsView.vue';
import DevicesView from './views/DevicesView.vue';
import EmulatorsView from './views/EmulatorsView.vue';
import FilesView from './views/FilesView.vue';
import LogsView from './views/LogsView.vue';
import NetworkingView from './views/NetworkingView.vue';
import OverviewView from './views/OverviewView.vue';
import SdksView from './views/SdksView.vue';
import SettingsView from './views/SettingsView.vue';
import SigningView from './views/SigningView.vue';

const PAGES: Record<ViewName, { label: string; icon: Component; view: Component }> = {
  overview: { label: 'Overview', icon: LayoutGrid, view: OverviewView },
  devices: { label: 'Devices', icon: Smartphone, view: DevicesView },
  emulators: { label: 'Emulators', icon: MonitorSmartphone, view: EmulatorsView },
  applications: { label: 'Applications', icon: AppWindow, view: ApplicationsView },
  logs: { label: 'Logs', icon: ScrollText, view: LogsView },
  files: { label: 'Files', icon: FolderTree, view: FilesView },
  networking: { label: 'Networking', icon: Waypoints, view: NetworkingView },
  builds: { label: 'Builds', icon: Hammer, view: BuildsView },
  signing: { label: 'Signing', icon: KeyRound, view: SigningView },
  sdks: { label: 'SDKs', icon: Package, view: SdksView },
  settings: { label: 'Settings', icon: Settings, view: SettingsView },
};
const MAC = navigator.platform.startsWith('Mac');

const palette = ref(false);
const label = computed(() => (dragging.value ? dropTarget()?.label : undefined));

function onKey(event: KeyboardEvent): void {
  if (!(MAC ? event.metaKey : event.ctrlKey) || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === 'k') palette.value = !palette.value;
  else if (key === 'f' && !event.shiftKey)
    document.querySelector<HTMLInputElement>('main input[type=search]')?.focus();
  else if (/^[1-9]$/.test(key)) go(VIEWS[Number(key) - 1] ?? 'overview');
  else if (key === ',') go('settings');
  else return;
  event.preventDefault();
}

applyTheme();
const listeners: (() => void)[] = [];
onMounted(async () => {
  window.addEventListener('keydown', onKey);
  void connect().then(() => listeners.push(watchForUpdates()));
  listeners.push(await listenForDrops(), await onOpenSettings(() => go('settings')));
});
onScopeDispose(() => {
  window.removeEventListener('keydown', onKey);
  for (const stop of listeners) stop();
});
</script>

<template>
  <div class="app">
    <aside>
      <DevicePicker />
      <button type="button" class="search" @click="palette = true">
        <Search :size="14" /><span class="spread">Search or run</span><kbd>{{ MAC ? '⌘K' : 'Ctrl K' }}</kbd>
      </button>
      <nav aria-label="Main">
        <button
          v-for="name of VIEWS"
          :key="name"
          type="button"
          class="plain"
          :aria-current="currentView === name ? 'page' : undefined"
          @click="go(name)"
        >
          <component :is="PAGES[name].icon" :size="16" :stroke-width="1.8" />{{ PAGES[name].label }}
        </button>
      </nav>
      <TaskList />
      <UpdateCard />
    </aside>
    <main>
      <EmptyState v-if="updates.state === 'installing'" title="Installing the new version…" />
      <EmptyState v-else-if="backend.state === 'stopped'" title="Macaron stopped working">
        <div class="stack">
          <pre v-if="backend.problem">{{ backend.problem }}</pre>
          <div><button type="button" class="primary" @click="connect">Start it again</button></div>
        </div>
      </EmptyState>
      <!-- On macOS, the shell's environment is read first, which can take seconds. -->
      <EmptyState v-else-if="backend.state === 'connecting'" class="late" title="Starting…" />
      <component :is="PAGES[currentView].view" v-else :key="currentView" />
    </main>
    <CommandPalette v-if="palette" @close="palette = false" />
    <QuestionDialog v-if="questions[0]" :key="questions[0].key" :question="questions[0]" />
    <NoticeList />
    <div v-if="label" class="drop">{{ label }}</div>
  </div>
</template>

<style scoped>
.app {
  display: grid;
  grid-template-columns: 208px minmax(0, 1fr);
  height: 100%;
}

aside {
  display: flex;
  flex-direction: column;
  min-height: 0;
  border-right: 1px solid var(--border);
}

.search {
  margin: 0 10px 10px;
  padding: 3px 8px;
  border-color: var(--border);
  color: var(--muted);
  text-align: left;
}

kbd {
  font: inherit;
  font-size: 11px;
}

nav {
  flex: 1;
  min-height: 0;
  padding: 0 10px 10px;
  overflow-y: auto;
}

nav button {
  width: 100%;
  justify-content: flex-start;
  gap: 9px;
  min-height: 31px;
  padding: 3px 9px;
}

nav button[aria-current] {
  background: var(--selected);
  font-weight: 600;
}

main {
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--surface);
}

.late {
  animation: appear 0.2s 0.4s backwards;
}

@keyframes appear {
  from {
    opacity: 0;
  }
}

pre {
  max-width: 560px;
  max-height: 260px;
  overflow: auto;
  text-align: left;
  white-space: pre-wrap;
}

.drop {
  position: fixed;
  inset: 10px;
  z-index: 40;
  display: grid;
  place-items: center;
  border: 2px dashed var(--accent);
  border-radius: 14px;
  background: color-mix(in srgb, var(--surface) 88%, transparent);
  font-size: 17px;
  font-weight: 600;
  pointer-events: none;
}
</style>
