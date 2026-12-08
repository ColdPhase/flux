/**
 * The screen check (#1665): Flux's exact screen capture (`screenCapture`, livekit-client's `createLocalScreenTracks`) and its exact
 * sending settings (`SCREEN_MODES`) over a loopback RTCPeerConnection, in whatever browser opens this page. It reports what the browser
 * captured (`getSettings()`, a sound track, whether the frames are black), what the encoder actually sends after a while (`getStats()`),
 * and, when the capture fails, the error and the words Flux would show (`failure()`). Driven by scripts/screen_check.py and
 * .github/workflows/macos-screen-check.yml; never part of the app.
 *
 * `mirror` reproduces what the sharer's own preview does while a whole screen is shared: `none`, `still` (Flux's 96 px still, redrawn each
 * second) or `live` (the sent screen, live, over the whole window: the hall of mirrors Flux avoids).
 */
import { createLocalScreenTracks, type LocalTrack } from 'livekit-client';
import { captureScreen, failure, SCREEN_DENIED_BY_MAC, SCREEN_MODES, screenCapture, type ScreenMode } from '../src/live/media';

interface Options { mode: ScreenMode; mirror: 'none' | 'still' | 'live'; seconds: number }

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function frames(track: MediaStreamTrack) {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track]);
  await video.play().catch(() => undefined);
  for (let i = 0; i < 50 && !video.videoWidth; i += 1) await wait(100);
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 40;
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  const sample = () => {
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let lit = 0;
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      const luma = 0.2126 * data[i]! + 0.7152 * data[i + 1]! + 0.0722 * data[i + 2]!;
      sum += luma;
      if (luma > 16) lit += 1;
    }
    return { meanLuma: Math.round(sum / (data.length / 4)), litShare: Math.round((100 * lit) / (data.length / 4)) / 100 };
  };
  const first = sample();
  const size = { videoWidth: video.videoWidth, videoHeight: video.videoHeight };
  video.srcObject = null;
  return { ...size, ...first, black: first.litShare < 0.01 };
}

/** Sends the track as Flux sends it (one layer, the mode's bitrate, frame rate and degradation preference, VP8 as LiveKit's default). */
async function loopback(track: MediaStreamTrack, mode: ScreenMode, seconds: number) {
  const { publish } = SCREEN_MODES[mode];
  const sender = new RTCPeerConnection();
  const receiver = new RTCPeerConnection();
  // The sender's own candidates, as the browser wrote them: a host address hidden behind an mDNS name ends in ".local".
  const candidates: string[] = [];
  sender.onicecandidate = (event) => {
    if (!event.candidate) return;
    candidates.push(`${event.candidate.type ?? '?'} ${event.candidate.protocol ?? '?'} ${/\.local$/.test(event.candidate.address ?? '') ? 'mDNS name' : 'address'}`);
    void receiver.addIceCandidate(event.candidate);
  };
  receiver.onicecandidate = (event) => { if (event.candidate) void sender.addIceCandidate(event.candidate); };
  const transceiver = sender.addTransceiver(track, {
    direction: 'sendonly',
    sendEncodings: [{ maxBitrate: publish.screenShareEncoding!.maxBitrate, maxFramerate: publish.screenShareEncoding!.maxFramerate }],
  });
  const vp8 = RTCRtpSender.getCapabilities?.('video')?.codecs.filter((codec) => /vp8/i.test(codec.mimeType)) ?? [];
  if (vp8.length && 'setCodecPreferences' in transceiver) transceiver.setCodecPreferences(vp8);
  const parameters = transceiver.sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
  parameters.degradationPreference = publish.degradationPreference;
  await transceiver.sender.setParameters(parameters).catch(() => undefined);
  await sender.setLocalDescription(await sender.createOffer());
  await receiver.setRemoteDescription(sender.localDescription!);
  await receiver.setLocalDescription(await receiver.createAnswer());
  await sender.setRemoteDescription(receiver.localDescription!);
  let codec: string | null = null;
  const outbound = async () => {
    const stats = await sender.getStats();
    let found: Record<string, number | string> | null = null;
    stats.forEach((report) => { if (report.type === 'outbound-rtp' && report.kind === 'video') found = report as Record<string, number | string>; });
    const codecId = (found as Record<string, number | string> | null)?.codecId;
    if (codecId) codec = (stats.get(String(codecId)) as { mimeType?: string } | undefined)?.mimeType ?? codec;
    return found as Record<string, number | string> | null;
  };
  await wait(2000);
  // The driver measures the browser's CPU between these two marks.
  const start = await outbound();
  window.__phase = 'measure';
  await wait(seconds * 1000);
  const end = await outbound();
  window.__phase = 'measured';
  // Whether the two ends ever connected: an encoder starts only once its transport can carry what it encodes.
  const connection = { ice: sender.iceConnectionState, state: sender.connectionState, candidates, framesEncoded: (end?.framesEncoded as number | undefined) ?? null,
    track: { readyState: track.readyState, muted: track.muted } };
  sender.close();
  receiver.close();
  if (!end) return { sent: false, connection };
  const elapsed = ((end.timestamp as number) - ((start?.timestamp as number) ?? 0)) / 1000;
  const frames = (end.framesEncoded as number) - ((start?.framesEncoded as number) ?? 0);
  return {
    sent: true,
    codec,
    maxBitrate: publish.screenShareEncoding!.maxBitrate,
    maxFramerate: publish.screenShareEncoding!.maxFramerate,
    degradationPreference: publish.degradationPreference,
    frameWidth: end.frameWidth ?? null,
    frameHeight: end.frameHeight ?? null,
    framesPerSecond: end.framesPerSecond ?? null,
    encodedFps: elapsed > 0 ? Math.round((10 * frames) / elapsed) / 10 : null,
    kbps: elapsed > 0 ? Math.round((8 * ((end.bytesSent as number) - ((start?.bytesSent as number) ?? 0))) / elapsed / 1000) : null,
    qualityLimitationReason: end.qualityLimitationReason ?? null,
    qualityLimitationDurations: end.qualityLimitationDurations ?? null,
    encoderImplementation: end.encoderImplementation ?? null,
    connection,
    msPerFrame: frames > 0 ? Math.round((1000 * (((end.totalEncodeTime as number) ?? 0) - ((start?.totalEncodeTime as number) ?? 0))) / frames * 10) / 10 : null,
  };
}

function mirror(track: MediaStreamTrack, how: Options['mirror']): () => void {
  if (how === 'live') {
    const video = document.createElement('video');
    video.id = 'mirror';
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    document.body.append(video);
    void video.play().catch(() => undefined);
    return () => { video.srcObject = null; video.remove(); };
  }
  if (how === 'still') {
    // As LiveBar's SentPreview: an off-page video, drawn into a 96 px picture once a second.
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([track]);
    void video.play().catch(() => undefined);
    const canvas = document.createElement('canvas');
    canvas.id = 'still';
    document.body.append(canvas);
    const timer = window.setInterval(() => {
      if (!video.videoWidth) return;
      canvas.width = 192;
      canvas.height = Math.round((192 * video.videoHeight) / video.videoWidth);
      canvas.getContext('2d')!.drawImage(video, 0, 0, canvas.width, canvas.height);
    }, 1000);
    return () => { window.clearInterval(timer); video.srcObject = null; canvas.remove(); };
  }
  return () => undefined;
}

async function run(options: Options) {
  const asked = screenCapture(options.mode);
  const report: Record<string, unknown> = { mode: options.mode, mirror: options.mirror, userAgent: navigator.userAgent, platform: navigator.platform, asked };
  let tracks: LocalTrack[];
  const began = performance.now();
  try {
    // First the capture as asked, to record what the browser does with the sound; then, when that fails, Flux's own capture.
    try { tracks = await createLocalScreenTracks(asked); }
    catch (error) {
      report.askedFailed = { name: (error as Error).name, message: (error as Error).message };
      tracks = await captureScreen(options.mode);
    }
  } catch (error) {
    const name = error instanceof Error || error instanceof DOMException ? error.name : typeof error;
    const message = error instanceof Error || error instanceof DOMException ? error.message : String(error);
    const flux = failure('screen', error);
    return { ...report, ok: false, error: { name, message }, flux, fluxSaysMacWords: flux.note === SCREEN_DENIED_BY_MAC, ms: Math.round(performance.now() - began) };
  }
  const video = tracks.find((track) => track.kind === 'video')!;
  const audio = tracks.find((track) => track.kind === 'audio');
  const settings = video.mediaStreamTrack.getSettings() as MediaTrackSettings & { displaySurface?: string };
  Object.assign(report, {
    ok: true,
    ms: Math.round(performance.now() - began),
    settings: { width: settings.width, height: settings.height, frameRate: settings.frameRate, displaySurface: settings.displaySurface ?? null },
    contentHint: video.mediaStreamTrack.contentHint,
    audio: audio ? { present: true, label: audio.mediaStreamTrack.label, settings: audio.mediaStreamTrack.getSettings() } : { present: false },
    frames: await frames(video.mediaStreamTrack),
  });
  const stop = mirror(video.mediaStreamTrack, options.mirror);
  try {
    report.sent = await loopback(video.mediaStreamTrack, options.mode, options.seconds);
    // The picture again after the measured window: a first frame can be black while the capture starts; a later one should not be.
    report.framesLater = await frames(video.mediaStreamTrack);
  } finally {
    stop();
    for (const track of tracks) track.stop();
  }
  return report;
}

declare global { interface Window { __options?: Options; __result?: unknown; __phase?: string; screenCheck: typeof run } }
window.screenCheck = run;
const out = document.getElementById('out')!;
document.getElementById('start')!.addEventListener('click', () => {
  window.__result = undefined;
  window.__phase = 'capture';
  // A click is the user gesture getDisplayMedia needs; the driver sets the options first.
  void run(window.__options ?? { mode: 'text', mirror: 'none', seconds: 10 }).then(
    (result) => { window.__result = result; out.textContent = JSON.stringify(result, null, 2); },
    (error: unknown) => { window.__result = { ok: false, error: { name: 'HarnessError', message: String(error) } }; out.textContent = String(error); },
  );
});
