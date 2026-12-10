import { say, type Say } from '../i18n/say.js';
import { assessReceiverQuality, readReceiverSample, type RtcStatsRecord } from './receiver-quality.js';

/** A number and the words of its unit (`live.diag.fps`: "{value} fps"), said where it is drawn: `value` is written in the language in use to `digits` places; null is not measured. */
export interface Measure { key: string; value: number | null; digits: number }
/** One piece of a diagnostics row: a name or figure as it is, words as a key and its arguments, or a measurement. */
export type Part = string | Say | Measure;

export function measurement(value: number | undefined | null, key: string, digits = 0): Measure {
  return { key, value: value === undefined || value === null || !Number.isFinite(value) || value < 0 ? null : value, digits };
}

/** A part in words: `translate` says a key (the language in use, or English in a node test), `number` writes a figure to its places ("–" when it is not measured). */
export function spoken(part: Part, translate: (what: Say) => string, number: (value: number, digits: number) => string): string {
  if (typeof part === 'string') return part;
  if ('digits' in part) return translate(say(part.key, { value: part.value === null ? '–' : number(part.value, part.digits) }));
  return translate(part);
}

/** Per-track, on-demand history. Missing reports invalidate the next interval;
 * replacement tracks, resets and unavailable counters never become zero rates. */
export class TrackDiagnostics {
  private previous = new Map<string, { at: number; record?: RtcStatsRecord }>();
  private sent = new Map<string, { at: number; bytes?: number }>();
  private epoch = 0;
  get version(): number { return this.epoch; }

  clear(): void { this.epoch++; this.previous.clear(); this.sent.clear(); }
  forget(sid: string): void { this.epoch++; this.previous.delete(`in:${sid}`); this.sent.delete(`out:${sid}`); }
  retain(keys: Set<string>): void {
    for (const key of this.previous.keys()) if (!keys.has(key)) this.previous.delete(key);
    for (const key of this.sent.keys()) if (!keys.has(key)) this.sent.delete(key);
  }

  sender(key: string, bytes: number | undefined, at: number): number | undefined {
    const before = this.sent.get(key);
    this.sent.set(key, { at, bytes });
    if (!before || bytes === undefined || before.bytes === undefined ||
      !Number.isFinite(bytes) || !Number.isFinite(before.bytes) || bytes < 0 || before.bytes < 0 || bytes < before.bytes || at <= before.at) return;
    return (bytes - before.bytes) * 8 / (at - before.at);
  }

  receiver(key: string, kind: 'audio' | 'video', stats: Partial<RtcStatsRecord> | undefined,
    at: number, expected: boolean, codec?: string, concealmentEvents?: number) {
    const before = this.previous.get(key);
    const record: RtcStatsRecord | undefined = stats ? { ...stats, id: stats.id ?? key, type: 'inbound-rtp', kind } : undefined;
    this.previous.set(key, { at, record });
    const intervalMs = before ? Math.max(0, at - before.at) : 0;
    const sample = readReceiverSample(record ? [record] : [], before?.record ? [before.record] : [], intervalMs);
    const track = sample.tracks[0];
    // Stats absent is unmeasured; only observed, unchanged packet counters can
    // establish a stalled receiver. Paused/muted tracks are not expected flow.
    const quality = assessReceiverQuality(sample, record && expected ? [kind] : []);
    const dimensions = track?.width && track.height ? `${track.width}×${track.height}` : '– ×–';
    const values: Part[] = kind === 'video'
      ? [dimensions, measurement(track?.fps, 'live.diag.fps', 1), measurement(track?.bitrateKbps, 'live.diag.kbit'),
        measurement(track?.lossPercent, 'live.diag.lost', 1), codec ?? ''].filter(Boolean)
      : [measurement(track?.bitrateKbps, 'live.diag.kbit'), measurement(track?.jitterMs, 'live.diag.jitter'),
        measurement(track?.lossPercent, 'live.diag.lost', 1), measurement(concealmentEvents, 'live.diag.gaps')];
    // The receiver's own reasons (`receiver-quality.ts`) stay English until that file is converted.
    const warning: Part | null = !expected ? null : quality.warnings.join(' · ') ||
      (quality.status === 'unknown' ? say('live.diag.unavailable') : null);
    return { values, warning, sample, quality };
  }
}

/** Read the actual RTCRtpReceiver report. The locked SDK's audio summary omits
 * packet counters. Choose only this track's inbound stream; ambiguity is unknown. */
export function receiverReport(report: RTCStatsReport | undefined, kind: 'audio' | 'video', trackId: string) {
  if (!report) return;
  const inbound = [...report.values()].filter((s) => s.type === 'inbound-rtp' &&
    (s.kind === kind || s.mediaType === kind));
  const matching = inbound.filter((s) => s.trackIdentifier === trackId);
  const stats = matching.length === 1 ? matching[0] : inbound.length === 1 &&
    (!inbound[0]!.trackIdentifier || inbound[0]!.trackIdentifier === trackId) ? inbound[0] : undefined;
  if (!stats) return;
  const record: RtcStatsRecord = { id: stats.id, type: 'inbound-rtp', kind,
    bytesReceived: stats.bytesReceived, packetsReceived: stats.packetsReceived, packetsLost: stats.packetsLost,
    framesDecoded: stats.framesDecoded, frameWidth: stats.frameWidth, frameHeight: stats.frameHeight,
    jitter: stats.jitter };
  return { record, codec: report.get(stats.codecId)?.mimeType?.replace('video/', ''),
    concealmentEvents: stats.concealmentEvents };
}
