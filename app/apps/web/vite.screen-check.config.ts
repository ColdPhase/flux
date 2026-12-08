import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

// The screen check (#1665, screen-check/main.ts): a page of its own, never part of the app or its build script. Built only by the
// on-demand macOS workflow (.github/workflows/macos-screen-check.yml) and scripts/check_screen_capture.sh, into dist/screen-check/.
export default defineConfig({
  root: fileURLToPath(new URL('./screen-check', import.meta.url)),
  base: './',
  publicDir: false,
  build: {
    outDir: fileURLToPath(new URL('./dist/screen-check', import.meta.url)),
    emptyOutDir: true,
    modulePreload: false,
  },
});
