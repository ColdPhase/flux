import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Say } from '../../apps/web/src/i18n/say.js';
import { test } from 'node:test';
import {
  BACKGROUNDS, CAMERA_KEY, DEFAULT_CAMERA, SLOW_FRAME_MS, backgroundWord, median, missingCameraNote, normalizeCamera, readCamera, simdSupported, slowPercentile, tooSlow, writeCamera,
  type CameraStorage,
} from '../../apps/web/src/live/camera-prefs.js';

// The notes are messages (key and arguments); their English is the catalogue's.
const english = JSON.parse(readFileSync('apps/web/src/locales/en/call.json', 'utf8')) as Record<string, string>;
const words = (what: Say) => english[what.key]!.replace(/\{(\w+)\}/g, (_match, name: string) => String(what.values?.[name]));
import { OFF, START_KEY, normalizeStart, readStart, startsOn, writeStart, type StartStorage } from '../../apps/web/src/live/start-state.js';

function store(initial?: string): (CameraStorage & StartStorage) & { value: string | null; key: string | null } {
  const box = { value: initial ?? null, key: null as string | null };
  return Object.assign(box, {
    getItem: () => box.value,
    setItem: (key: string, value: string) => { box.key = key; box.value = value; },
  });
}

test('a new browser has the default camera and no background', () => {
  assert.deepEqual(readCamera(store()), DEFAULT_CAMERA);
  assert.deepEqual(readCamera(null), DEFAULT_CAMERA);
  assert.deepEqual(DEFAULT_CAMERA, { id: null, label: null, background: 'none' });
});

test('the camera choice is the device and the background, remembered in its own key', () => {
  const box = store();
  assert.ok(writeCamera(box, { id: 'cam-2', label: 'USB camera', background: 'sand' }));
  assert.equal(box.key, CAMERA_KEY);
  assert.equal(CAMERA_KEY, 'flux.live.camera');
  assert.deepEqual(readCamera(box), { id: 'cam-2', label: 'USB camera', background: 'sand' });
});

test('a damaged store, a wrong shape and an unknown background fall back one field at a time', () => {
  assert.deepEqual(readCamera(store('{nope')), DEFAULT_CAMERA);
  assert.deepEqual(normalizeCamera({ id: 7, label: '', background: 'sepia' }), DEFAULT_CAMERA);
  assert.deepEqual(normalizeCamera({ id: 'x', background: 'blur' }), { id: 'x', label: null, background: 'blur' });
  assert.deepEqual(normalizeCamera('blur'), DEFAULT_CAMERA);
  assert.equal(normalizeCamera({ id: 'x'.repeat(400) }).id, null, 'a device id that long is not one');
  const blocked: CameraStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); } };
  assert.deepEqual(readCamera(blocked), DEFAULT_CAMERA);
  assert.equal(writeCamera(blocked, DEFAULT_CAMERA), false);
});

test('the four backgrounds are None, Blur and two pictures, in the order they are drawn', () => {
  assert.deepEqual(BACKGROUNDS.map((item) => item.id), ['none', 'blur', 'sand', 'slate']);
  assert.deepEqual(BACKGROUNDS.map((item) => backgroundWord(item.id)), ['None', 'Blur', 'Sand', 'Slate']);
});

test('a camera that went missing is named once, calmly', () => {
  assert.equal(words(missingCameraNote('USB camera')), '“USB camera” was disconnected. Flux uses the default camera.');
  assert.equal(words(missingCameraNote(null)), 'That camera was disconnected. Flux uses the default camera.');
});

test('a device is too slow for a background when its 95th percentile frame takes more than 66 ms', () => {
  const frames = (fast: number, slow: number, slowCount: number) => [...Array<number>(60 - slowCount).fill(fast), ...Array<number>(slowCount).fill(slow)];
  assert.equal(SLOW_FRAME_MS, 66);
  assert.equal(tooSlow(frames(20, 20, 0)), false);
  assert.equal(tooSlow(frames(20, 90, 3)), false, 'three slow frames in sixty are the slowest 5 %: still fifteen a second for the rest');
  assert.equal(tooSlow(frames(20, 90, 4)), true);
  assert.equal(tooSlow(frames(70, 70, 60)), true);
  assert.equal(tooSlow(frames(66, 66, 60)), false, 'exactly 66 ms is the limit, not over it');
  assert.equal(slowPercentile(frames(20, 90, 4)), 90);
});

test('the rule says nothing before it has seen enough frames, and reads only the last sixty', () => {
  assert.equal(tooSlow([]), false);
  assert.equal(tooSlow(Array<number>(29).fill(500)), false);
  assert.equal(slowPercentile(Array<number>(29).fill(500)), null);
  assert.equal(tooSlow(Array<number>(30).fill(500)), true);
  const recovered = [...Array<number>(100).fill(500), ...Array<number>(60).fill(20)];
  assert.equal(tooSlow(recovered), false, 'a device that caught up is not slow any more');
  assert.equal(median([10, 30, 20]), 20);
  assert.equal(median([]), null);
});

test('the SIMD question is answered by WebAssembly itself', () => {
  assert.equal(typeof simdSupported(), 'boolean');
  assert.equal(simdSupported(), true, 'the probe module is valid wherever node has WebAssembly SIMD');
});

test('the preview starts both devices off the first time, and for anything damaged', () => {
  assert.deepEqual(readStart(store()), OFF);
  assert.deepEqual(readStart(store('[1,2]')), OFF);
  assert.deepEqual(readStart(store('{{')), OFF);
  assert.deepEqual(normalizeStart({ mic: 'yes', camera: 1 }), OFF);
  assert.deepEqual(readStart(null), OFF);
});

test('what was last turned on is remembered under flux.live.start, local to this browser', () => {
  const box = store();
  assert.ok(writeStart(box, { mic: true, camera: false }));
  assert.equal(box.key, START_KEY);
  assert.equal(START_KEY, 'flux.live.start');
  assert.deepEqual(readStart(box), { mic: true, camera: false });
  const blocked: StartStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('full'); } };
  assert.deepEqual(readStart(blocked), OFF);
  assert.equal(writeStart(blocked, { mic: true, camera: true }), false);
});

test('a device starts on only when it was last on and the browser already allows it', () => {
  const on = { mic: true, camera: true };
  assert.deepEqual(startsOn(on, on), on);
  assert.deepEqual(startsOn(on, OFF), OFF, 'not granted yet: nothing is asked, so nothing starts');
  assert.deepEqual(startsOn(on, { mic: true, camera: false }), { mic: true, camera: false });
  assert.deepEqual(startsOn({ mic: false, camera: true }, on), { mic: false, camera: true }, 'allowed but last off: stays off');
  assert.deepEqual(startsOn(OFF, on), OFF);
});
