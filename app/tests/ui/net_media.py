"""Synthetic media of the weak-network profiles (#1700): continuous speech-like sound and a scrolling-text screen.

Used by ``test_live_network.py`` (the driver) and ``net_peer.py`` (a participant's own container), so every participant plays the same
signal. No real speech, no real screen content: synthetic only.

``speech_wav`` writes about 20 s of mono 48 kHz sound that behaves like voiced speech for a codec: a pulse train with a gliding pitch
(110 to 190 Hz) through three formant resonators that change every syllable (about 190 ms), a syllable envelope, noisy fricatives, and
short breaths of low noise between phrases (120 ms, never digital silence, so Opus DTX does not engage in the middle of a phrase). The
microphone is this file looped (``--use-file-for-fake-audio-capture``). Chromium's own fake microphone beeps once a second and is
silence between, which a concealment measure cannot use.

``SCREEN_JS`` replaces ``getDisplayMedia`` with a canvas stream: dense monospace "code" scrolling smoothly at the sharer's frame rate,
the worst case for a text share (every pixel row moves) and a picture a decoder cannot mistake for frozen. A headless Chromium has no
screen to capture; this gives the same publish path (capture constraints, content hint, simulcast layers) a real one does.
"""

from __future__ import annotations

import math
import random
import struct
import wave

RATE = 48000


def speech_wav(path: str, seconds: float = 20.0, seed: int = 7) -> str:
    rng = random.Random(seed)
    total = int(RATE * seconds)
    out = [0] * total
    # Formant centres (Hz) of a few vowels, and their widths.
    vowels = [(700, 1200, 2600), (500, 1700, 2500), (300, 2300, 3000), (450, 900, 2500), (320, 800, 2500)]
    state = [[0.0, 0.0], [0.0, 0.0], [0.0, 0.0]]
    index = 0
    phrase_end = 0
    syllable = 0
    while index < total:
        # A phrase of 4 to 9 syllables, then a breath.
        count = rng.randint(4, 9)
        for _ in range(count):
            length = int(RATE * rng.uniform(0.15, 0.24))
            formants = vowels[rng.randrange(len(vowels))]
            f0a, f0b = rng.uniform(110, 160), rng.uniform(120, 190)
            fricative = rng.random() < 0.25
            coeffs = []
            for centre, width in zip(formants, (90, 110, 160)):
                r = math.exp(-math.pi * width / RATE)
                coeffs.append((2 * r * math.cos(2 * math.pi * centre / RATE), -r * r, 1 - r))
            phase = 0.0
            for n in range(length):
                if index >= total:
                    break
                t = n / length
                f0 = f0a + (f0b - f0a) * t
                phase += f0 / RATE
                pulse = 0.0
                if phase >= 1.0:
                    phase -= 1.0
                    pulse = 1.0
                source = pulse * 6.0 if not fricative else rng.uniform(-1, 1) * 0.7
                value = 0.0
                for (a1, a2, gain), memory in zip(coeffs, state):
                    y = gain * source + a1 * memory[0] + a2 * memory[1]
                    memory[1], memory[0] = memory[0], y
                    value += y
                envelope = math.sin(math.pi * t) ** 0.6
                out[index] = int(max(-30000, min(30000, value * envelope * 12000)))
                index += 1
            syllable += 1
        # A breath: low noise, not silence.
        for _ in range(int(RATE * 0.12)):
            if index >= total:
                break
            out[index] = int(rng.uniform(-1, 1) * 60)
            index += 1
        phrase_end = index
    del phrase_end, syllable
    with wave.open(path, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(RATE)
        handle.writeframes(b"".join(struct.pack("<h", sample) for sample in out))
    return path


# A canvas stream as the shared screen. `window.__screen` = { width, height, fps } before the share starts.
SCREEN_JS = """
(() => {
  const md = navigator.mediaDevices;
  if (!md) return;
  md.getDisplayMedia = async () => {
    const { width = 1920, height = 1080, fps = 15 } = window.__screen || {};
    const page = document.createElement('canvas');
    page.width = width; page.height = height * 2;
    const p = page.getContext('2d');
    p.fillStyle = '#fbfbfa'; p.fillRect(0, 0, page.width, page.height);
    p.font = '22px "Liberation Mono", monospace'; p.textBaseline = 'top';
    let seed = 1;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const words = ['const', 'return', 'await', 'frame', 'sensor', 'lamp', 'reading', 'interval', 'wave', 'night', 'filter', 'buffer', 'level', 'ring'];
    for (let row = 0; row < Math.floor(page.height / 28); row += 1) {
      let line = '  '.repeat(Math.floor(rand() * 4));
      while (line.length < 90) line += words[Math.floor(rand() * words.length)] + (rand() < 0.3 ? '(' + Math.floor(rand() * 900) + ');' : ' ');
      p.fillStyle = rand() < 0.15 ? '#9a3b1c' : '#24292e';
      p.fillText(line, 24, row * 28 + 4);
    }
    const screen = document.createElement('canvas');
    screen.width = width; screen.height = height;
    const s = screen.getContext('2d');
    let offset = 0;
    const draw = () => { offset = (offset + 3) % height; s.drawImage(page, 0, offset, width, height, 0, 0, width, height); };
    draw();
    const stream = screen.captureStream(fps);
    const timer = setInterval(draw, 1000 / fps);
    const [track] = stream.getVideoTracks();
    track.addEventListener('ended', () => clearInterval(timer));
    const stop = track.stop.bind(track);
    track.stop = () => { clearInterval(timer); stop(); };
    return stream;
  };
})();
"""

# Every RTCPeerConnection of the page, and one call that reduces every connection's statistics to what the profiles measure.
STATS_JS = """
(() => {
  const Native = window.RTCPeerConnection;
  if (!Native || window.__pcs) return;
  const pcs = [];
  Object.defineProperty(window, '__pcs', { value: pcs });
  window.RTCPeerConnection = class extends Native {
    constructor(...args) { super(...args); pcs.push(this); }
  };
  window.__netStats = async () => {
    const out = { at: Date.now(), rtt: null, available: null, bytesSent: 0, bytesReceived: 0, inbound: [], outbound: [], states: [] };
    for (const pc of pcs) {
      if (pc.connectionState === 'closed') continue;
      out.states.push(pc.connectionState + '/' + pc.iceConnectionState);
      const stats = await pc.getStats();
      const selected = new Set();
      stats.forEach((r) => { if (r.type === 'transport' && r.selectedCandidatePairId) selected.add(r.selectedCandidatePairId); });
      stats.forEach((r) => {
        if (r.type === 'candidate-pair' && (selected.has(r.id) || r.selected) && r.state === 'succeeded') {
          if (typeof r.currentRoundTripTime === 'number') out.rtt = r.currentRoundTripTime;
          if (typeof r.availableOutgoingBitrate === 'number') out.available = r.availableOutgoingBitrate;
          out.bytesSent += r.bytesSent || 0; out.bytesReceived += r.bytesReceived || 0;
        }
        if (r.type === 'inbound-rtp') out.inbound.push({
          id: r.ssrc, kind: r.kind, packets: r.packetsReceived || 0, lost: r.packetsLost || 0, bytes: r.bytesReceived || 0,
          jitter: r.jitter || 0, jbDelay: r.jitterBufferDelay || 0, jbCount: r.jitterBufferEmittedCount || 0,
          concealed: r.concealedSamples || 0, silent: r.silentConcealedSamples || 0, samples: r.totalSamplesReceived || 0,
          frames: r.framesDecoded || 0, width: r.frameWidth || 0, height: r.frameHeight || 0, freezeCount: r.freezeCount || 0,
          freezeS: r.totalFreezesDuration || 0, pauseCount: r.pauseCount || 0, pauseS: r.totalPausesDuration || 0,
          fps: r.framesPerSecond || 0, nack: r.nackCount || 0, pli: r.pliCount || 0,
          recv: r.framesReceived || 0, dropped: r.framesDropped || 0, key: r.keyFramesDecoded || 0, rtx: r.retransmittedPacketsReceived || 0,
          padding: r.paddingBytesReceived || 0, discarded: r.packetsDiscarded || 0 });
        if (r.type === 'outbound-rtp') out.outbound.push({
          id: r.ssrc, kind: r.kind, rid: r.rid || '', bytes: r.bytesSent || 0, packets: r.packetsSent || 0, frames: r.framesEncoded || 0,
          width: r.frameWidth || 0, height: r.frameHeight || 0, limit: r.qualityLimitationReason || 'none',
          target: r.targetBitrate || 0, fps: r.framesPerSecond || 0, active: r.active !== false, content: r.contentType || '', scalability: r.scalabilityMode || '', keyframes: r.keyFramesEncoded || 0 });
      });
    }
    return out;
  };
})();
"""
