/**
 * The call's background processing (#1708, C-86), loaded the first time a background other than None is chosen: the library and the files
 * it needs, all served by Flux. Nothing here is requested before then, and nothing from any other site, ever: the library's own defaults
 * (cdn.jsdelivr.net, storage.googleapis.com) are replaced by `assetPaths` (`camera.ts`).
 */
import model from '../../background/selfie_segmenter.tflite?url';
import sand from '../../background/background-sand.webp?no-inline';
import slate from '../../background/background-slate.webp?no-inline';

export { BackgroundProcessor, supportsBackgroundProcessors, type BackgroundProcessorWrapper } from '@livekit/track-processors';

/** MediaPipe's loader script and WebAssembly (the SIMD build), copied from the pinned package by `build/mediapipe-plugin.ts`. */
export const MEDIAPIPE_DIR: string = __FLUX_MEDIAPIPE_DIR__;
/** The segmentation model, committed with the web app (its provenance is in NOTICE). */
export const MODEL: string = model;
/** The two pictures made for Flux (`background/make_pictures.py`). */
export const PICTURES = { sand, slate } as const;
