// The web app's build gives these names (Vite's `?url` and `?no-inline` imports, and `build/mediapipe-plugin.ts`'s constant). The checks
// that load a web module through the server's project (`tsc -p tsconfig.json`) do not have Vite's client types, so they are said here.
declare module '*?url' {
  const url: string;
  export default url;
}
declare module '*?no-inline' {
  const url: string;
  export default url;
}
declare const __FLUX_MEDIAPIPE_DIR__: string;
