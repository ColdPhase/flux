import assert from 'node:assert/strict';
import test from 'node:test';
import { failure, screenCapture, SCREEN_DENIED_BY_MAC, SCREEN_DENIED_BY_SYSTEM } from '../../apps/web/src/live/media.js';
import { say } from '../../apps/web/src/i18n/say.js';
import { inEnglish } from './support/say-words.js';

/** Runs `check` as if the browser said it runs on `platform`. */
function on(platform: string, check: () => void) {
  const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true, writable: true });
  try { check(); } finally {
    if (before) Object.defineProperty(globalThis, 'navigator', before); else Reflect.deleteProperty(globalThis, 'navigator');
  }
}

// #1665 B1: Chrome on macOS rejects a screen capture the system refuses (Screen & System Audio Recording) with NotAllowedError
// "Permission denied by system"; the strip then says where to allow it. A cancelled picker ("Permission denied") stays calm.
test('a screen the system refuses says how to allow it, by the error’s own words', () => {
  on('MacIntel', () => {
    assert.deepEqual(failure('screen', new DOMException('Permission denied by system', 'NotAllowedError')), { state: 'denied', note: SCREEN_DENIED_BY_MAC });
    assert.match(inEnglish(SCREEN_DENIED_BY_MAC), /System Settings › Privacy & Security › Screen & System Audio Recording/);
    assert.match(inEnglish(SCREEN_DENIED_BY_MAC), /quit and reopen/);
    // The person closed the picker: nothing is shared, and nothing points at the system.
    assert.deepEqual(failure('screen', new DOMException('Permission denied', 'NotAllowedError')),
      { state: 'off', note: say('live.note.screenCancelled') });
    assert.equal(inEnglish(say('live.note.screenCancelled')), 'Screen sharing was cancelled or blocked by the browser. Nothing is shared.');
    // A microphone or camera keeps the browser's words.
    assert.equal(failure('mic', new DOMException('Permission denied by system', 'NotAllowedError')).state, 'denied');
    assert.match(inEnglish(failure('camera', new DOMException('Permission denied', 'NotAllowedError')).note!), /The browser blocked the camera/);
  });
  on('Linux x86_64', () => {
    assert.deepEqual(failure('screen', new DOMException('Permission denied by system', 'NotAllowedError')), { state: 'denied', note: SCREEN_DENIED_BY_SYSTEM });
  });
});

// #1665 B3: the screen's sound is asked for with every share, without a microphone's voice processing.
test('a share asks for the screen’s sound, the system’s too where the browser can give it', () => {
  for (const mode of ['text', 'motion'] as const) {
    const options = screenCapture(mode);
    assert.deepEqual(options.audio, { echoCancellation: false, noiseSuppression: false, autoGainControl: false, restrictOwnAudio: true });
    assert.equal(options.systemAudio, 'include');
    assert.equal(options.selfBrowserSurface, 'exclude');
    assert.equal(options.surfaceSwitching, 'include');
  }
  assert.deepEqual(screenCapture('text').resolution, { width: 2560, height: 1440, frameRate: 15 });
  assert.deepEqual(screenCapture('motion').resolution, { width: 1920, height: 1080, frameRate: 60 });
});
