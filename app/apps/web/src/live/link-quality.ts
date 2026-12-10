/**
 * Flux's own measure of whether a person's link is weak (C-88, #1700): packet loss and round-trip time over a short window, read from the
 * WebRTC statistics of the person's own browser. One rule for everything the call does about a weak link: the notice, the signal bars the
 * others see, the camera held back, the screens read with patience. It does not use the media server's connection rating, which flaps and
 * often rated 500 kbit/s with 5 % loss good.
 *
 * No React and no media objects: the numbers go in, a yes or no comes out, so the thresholds are tested without a browser.
 */

/** How often the link is read. */
export const LINK_TICK_MS = 2_000;
/** The window the loss and round trip are judged over: long enough for a thousand packets (a lucky second is not a good link). */
export const LINK_WINDOW_MS = 20_000;
/**
 * A link turns weak at this loss in either direction: profile a (2 % each way) and a link saturated by a shared screen (2.6 %) stay good,
 * profile b (5 %, measured 4.4 to 5.1 %) turns weak ...
 */
export const LINK_WEAK_LOSS = 0.04;
/** ... and is good again below this one, so a link on the edge does not flap. */
export const LINK_GOOD_LOSS = 0.03;
/**
 * A round trip this long is weak whatever the loss (a satellite link; a queue of 150 ms each way on a 150 ms link is 450 and is not); good
 * again below the second one.
 */
export const LINK_WEAK_RTT_MS = 600;
export const LINK_GOOD_RTT_MS = 450;
/** Fewer packets than this in the window say nothing about loss (a quiet microphone sends few; a few hundred are 2 % within a point). */
export const LINK_MIN_PACKETS = 400;

/**
 * One stream's cumulative packet counters. `key` lasts as long as the stream does. `packets` is sent (up) or received (down). `rttMs` is the
 * round trip the browser last measured for it: a stream that sends nothing (a camera held back, a microphone muted) keeps the last one it had,
 * so only a stream that moved in a tick says anything about the link in that tick.
 */
export interface LinkReading { key: string; direction: 'up' | 'down'; packets: number; lost: number; rttMs: number | null }
/** What one tick read: every stream's counters. */
export interface LinkSnapshot { readings: LinkReading[] }

interface StatsRecord { id?: string; type?: string; kind?: string; mediaType?: string; packetsSent?: number; packetsReceived?: number; packetsLost?: number;
  roundTripTime?: number; currentRoundTripTime?: number; remoteId?: string; selectedCandidatePairId?: string; selected?: boolean }
interface StatsLike { forEach(callback: (value: StatsRecord) => void): void; get(id: string): StatsRecord | undefined }

const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const seconds = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : null);

/**
 * Reads one track's statistics report: what a sender sent and what the media server says it lost (its receiver report), or what a receiver
 * got and lost. The round trip is the sender's own (from the same receiver report) or the selected candidate pair's.
 */
export function readLinkReport(report: StatsLike | undefined, direction: 'up' | 'down', key: string): LinkReading[] {
  const readings: LinkReading[] = [];
  if (!report) return readings;
  const pairs: StatsRecord[] = [];
  const transports: StatsRecord[] = [];
  const inbound: { record: StatsRecord; packets: number; lost: number }[] = [];
  report.forEach((record) => {
    if (record.type === 'candidate-pair') pairs.push(record);
    if (record.type === 'transport') transports.push(record);
    if (direction === 'up' && record.type === 'outbound-rtp') {
      const remote = record.remoteId ? report.get(record.remoteId) : undefined;
      const sent = count(record.packetsSent);
      const lost = count(remote?.packetsLost);
      if (sent !== null && lost !== null) readings.push({ key: `${key}:${record.id ?? ''}`, direction, packets: sent, lost, rttMs: seconds(remote?.roundTripTime) });
    }
    if (direction === 'down' && record.type === 'inbound-rtp') {
      const received = count(record.packetsReceived);
      const lost = count(record.packetsLost);
      if (received !== null && lost !== null) inbound.push({ record, packets: received, lost });
    }
  });
  if (direction === 'down') {
    const chosen = new Set(transports.map((transport) => transport.selectedCandidatePairId).filter((id): id is string => !!id));
    let rttMs: number | null = null;
    for (const pair of pairs) {
      if (!(pair.selected || (pair.id && chosen.has(pair.id)))) continue;
      const trip = seconds(pair.currentRoundTripTime);
      if (trip !== null) rttMs = Math.max(rttMs ?? 0, trip);
    }
    for (const { record, packets, lost } of inbound) readings.push({ key: `${key}:${record.id ?? ''}`, direction, packets, lost, rttMs });
  }
  return readings;
}

interface Tick { at: number; up: { packets: number; lost: number }; down: { packets: number; lost: number }; rttMs: number | null }

/** Takes a snapshot every tick and says whether the link is weak now. */
export class LinkMeter {
  private previous = new Map<string, { packets: number; lost: number }>();
  private ticks: Tick[] = [];
  private weak = false;
  private knownAt = 0;

  /** Starts again (a reconnection: the streams are new). */
  reset(): void {
    this.previous.clear();
    this.ticks = [];
    this.weak = false;
    this.knownAt = 0;
  }

  /** Adds what one tick read, at time `at` (ms); returns whether the link is weak now. */
  add(at: number, snapshot: LinkSnapshot): boolean {
    const tick: Tick = { at, up: { packets: 0, lost: 0 }, down: { packets: 0, lost: 0 }, rttMs: null };
    const next = new Map<string, { packets: number; lost: number }>();
    for (const reading of snapshot.readings) {
      next.set(reading.key, { packets: reading.packets, lost: reading.lost });
      const before = this.previous.get(reading.key);
      // A stream seen for the first time, or one that started again, has no interval yet.
      if (!before || reading.packets < before.packets) continue;
      tick[reading.direction].packets += reading.packets - before.packets;
      tick[reading.direction].lost += Math.max(0, reading.lost - before.lost);
      // Only a stream that moved says anything of the link now.
      if (reading.packets > before.packets && reading.rttMs !== null) tick.rttMs = Math.max(tick.rttMs ?? 0, reading.rttMs);
    }
    this.previous = next;
    this.ticks.push(tick);
    this.ticks = this.ticks.filter((kept) => at - kept.at <= LINK_WINDOW_MS);
    return this.judge(at);
  }

  private judge(at: number): boolean {
    const loss = (direction: 'up' | 'down'): number | null => {
      let packets = 0;
      let lost = 0;
      for (const tick of this.ticks) { packets += tick[direction].packets; lost += tick[direction].lost; }
      // Lost packets were never received: the share is of the packets that were due.
      const due = direction === 'down' ? packets + lost : packets;
      return due >= LINK_MIN_PACKETS ? lost / due : null;
    };
    const trips = this.ticks.map((tick) => tick.rttMs).filter((trip): trip is number => trip !== null).sort((a, b) => a - b);
    const rtt = trips.length ? trips[Math.floor(trips.length / 2)]! : null;
    const worst = Math.max(loss('up') ?? -1, loss('down') ?? -1);
    const known = worst >= 0 || rtt !== null;
    if (known) this.knownAt = at;
    // Nothing to judge by for a whole window (a dropped link carries nothing): not weak, because nothing says it is.
    else if (at - this.knownAt > LINK_WINDOW_MS) this.weak = false;
    if (!known) return this.weak;
    if (this.weak) this.weak = !(worst < LINK_GOOD_LOSS && (rtt ?? 0) < LINK_GOOD_RTT_MS);
    else this.weak = worst >= LINK_WEAK_LOSS || (rtt ?? 0) >= LINK_WEAK_RTT_MS;
    return this.weak;
  }
}
