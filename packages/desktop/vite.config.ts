import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [vue()],
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  // The oldest web views: macOS 13.5, and WebView2 and WebKitGTK, which keep themselves up to date.
  build: { target: ['safari16.4', 'chrome120'], modulePreload: false },
});
