import { watchEffect } from 'vue';
import { stored } from './storage.ts';

export const THEMES = ['system', 'light', 'dark'] as const;
export type Theme = (typeof THEMES)[number];

export const theme = stored<Theme>('theme', 'system', (value): value is Theme =>
  THEMES.includes(value as Theme),
);

export function applyTheme(): void {
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const apply = () => {
    const name = theme.value === 'system' ? (dark.matches ? 'dark' : 'light') : theme.value;
    document.documentElement.dataset.theme = name;
  };
  dark.addEventListener('change', apply);
  watchEffect(apply);
}
