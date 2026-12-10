/** The messages between the page and the camera background's worker (#1742, `background.ts` and `background-worker.ts`). */

/** What goes behind the person: a blur radius in pixels of the frame, or the URL of a picture served by Flux. */
export type WorkerScene = { blur: number } | { picture: string };

export type ToWorker =
  | { type: 'start'; id: number; readable: ReadableStream<VideoFrame>; writable: WritableStream<VideoFrame>; scene: WorkerScene; assets: { mediapipe: string; model: string } }
  | { type: 'scene'; id: number; scene: WorkerScene }
  | { type: 'stop'; id: number }
  | { type: 'close'; id: number };

export type FromWorker =
  | { type: 'done'; id: number }
  | { type: 'failed'; id: number; message: string }
  /** A processed frame left the worker; `ms` is what making it took, from the camera's frame to the processed one (segmentation and drawing). */
  | { type: 'frame'; ms: number }
  /** A frame could not be made (it was dropped); said once, for the page's console. */
  | { type: 'warn'; message: string };
