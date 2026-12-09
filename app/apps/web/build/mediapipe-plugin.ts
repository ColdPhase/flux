import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Plugin } from 'vite';

/**
 * Serves MediaPipe's WebAssembly with the app (C-86, #1708): the call's background blur is made on the device by
 * `@livekit/track-processors`, which by default fetches MediaPipe's loader and WebAssembly from cdn.jsdelivr.net and its model from
 * storage.googleapis.com. Flux fetches nothing from any other host, so the two files the SIMD build needs are copied from the pinned
 * `@mediapipe/tasks-vision` package into `assets/mediapipe-<version>/`, which is immutable (the version is the cache key). MediaPipe asks
 * for them by their own names from one directory (`FilesetResolver.forVisionTasks(directory)`), so they cannot carry a content hash.
 * The no-SIMD build is not served: a browser without WebAssembly SIMD is told it cannot change the background (`browserCanProcess` in `camera.ts`).
 * The model and the pictures are ordinary hashed assets imported by `background.ts`.
 *
 * The app learns the directory from `__FLUX_MEDIAPIPE_DIR__`, defined here, so the version is written once: in the lockfile.
 * The development server answers the same URLs from node_modules.
 */
const FILES = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm'] as const;
const TYPES: Record<string, string> = { '.js': 'text/javascript', '.wasm': 'application/wasm' };

export function fluxMediapipe(): Plugin {
  // MediaPipe is the track processors' own dependency (pinned to one version by it and the lockfile), so it is found from there. The package's
  // `exports` allow only its entry, so the wasm folder is found from that.
  const entry = createRequire(createRequire(import.meta.url).resolve('@livekit/track-processors')).resolve('@mediapipe/tasks-vision');
  const folder = join(dirname(entry), 'wasm');
  const version = (JSON.parse(readFileSync(join(dirname(entry), 'package.json'), 'utf8')) as { version: string }).version;
  const directory = `assets/mediapipe-${version}`;
  return {
    name: 'flux-mediapipe',
    config: () => ({ define: { __FLUX_MEDIAPIPE_DIR__: JSON.stringify(`/${directory}`) } }),
    configureServer(server) {
      server.middlewares.use((request, response, next) => {
        const name = request.url?.startsWith(`/${directory}/`) ? request.url.slice(directory.length + 2).split('?')[0]! : null;
        if (!name || !(FILES as readonly string[]).includes(name)) { next(); return; }
        response.setHeader('Content-Type', TYPES[name.slice(name.lastIndexOf('.'))]!);
        response.end(readFileSync(join(folder, name)));
      });
    },
    generateBundle() {
      for (const name of FILES) this.emitFile({ type: 'asset', fileName: `${directory}/${name}`, source: readFileSync(join(folder, name)) });
    },
  };
}
