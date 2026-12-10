import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LINK_TICK_MS, LINK_WINDOW_MS, LinkMeter, readLinkReport } from '../../apps/web/src/live/link-quality.js';

// C-88 (#1700): Flux's own measure of a weak link, one rule: loss and round trip over a short window. Profile a of the weak-network tests (2 %
// loss each way, 150 ms) is a good link; profile b (5 %, 300 ms plus its queue) is weak.

const report = (records: Record<string, unknown>[]) => {
  const byId = new Map(records.map((record) => [String(record.id), record]));
  return { forEach: (callback: (value: never) => void) => records.forEach((record) => callback(record as never)), get: (id: string) => byId.get(id) as never };
};

/**
 * A meter with a clock and cumulative counters of its own. `step(ticks, loss, rttMs)` feeds `ticks` readings of `perTick` packets each way
 * with the given share lost, one every LINK_TICK_MS, and returns what the meter said at the end.
 */
function feed(perTick = 100) {
  const meter = new LinkMeter();
  const counters = { at: 0, sent: 0, lostUp: 0, received: 0, lostDown: 0 };
  const step = (ticks: number, loss: { up: number; down: number }, rttMs: number | null, packets = perTick) => {
    let weak = false;
    for (let index = 0; index < ticks; index += 1) {
      counters.at += LINK_TICK_MS;
      counters.sent += packets; counters.lostUp += Math.round(packets * loss.up);
      counters.received += packets; counters.lostDown += Math.round(packets * loss.down);
      weak = meter.add(counters.at, { readings: [
        { key: 'mic', direction: 'up', packets: counters.sent, lost: counters.lostUp, rttMs },
        { key: 'voice', direction: 'down', packets: counters.received, lost: counters.lostDown, rttMs }] });
    }
    return weak;
  };
  return { meter, step, counters };
}

test('a sender report gives the packets sent, the packets the media server says it lost, and the round trip', () => {
  const read = readLinkReport(report([
    { id: 'out', type: 'outbound-rtp', kind: 'audio', packetsSent: 1000, remoteId: 'in' },
    { id: 'in', type: 'remote-inbound-rtp', packetsLost: 50, roundTripTime: 0.34 },
  ]), 'up', 'track');
  assert.deepEqual(read, [{ key: 'track:out', direction: 'up', packets: 1000, lost: 50, rttMs: 340 }]);
  // Without the server's report back there is nothing to say about loss.
  assert.deepEqual(readLinkReport(report([{ id: 'out', type: 'outbound-rtp', packetsSent: 10 }]), 'up', 'track'), []);
  assert.deepEqual(readLinkReport(undefined, 'down', 'track'), []);
});

test('a receiver report gives the packets received and lost, and the selected pair\'s round trip', () => {
  const read = readLinkReport(report([
    { id: 'rtp', type: 'inbound-rtp', kind: 'audio', packetsReceived: 400, packetsLost: 20 },
    { id: 'transport', type: 'transport', selectedCandidatePairId: 'pair' },
    { id: 'other', type: 'candidate-pair', currentRoundTripTime: 9 },
    { id: 'pair', type: 'candidate-pair', currentRoundTripTime: 0.15 },
  ]), 'down', 'voice');
  assert.deepEqual(read, [{ key: 'voice:rtp', direction: 'down', packets: 400, lost: 20, rttMs: 150 }]);
});

test('profile b (5 % each way, 340 ms) turns weak within a window; profile a (2 %, 150 ms) never does', () => {
  const b = feed();
  assert.equal(b.step(2, { up: 0.05, down: 0.05 }, 340), false, 'two intervals are fewer packets than a window needs');
  assert.equal(b.step(3, { up: 0.05, down: 0.05 }, 340), true);
  const a = feed();
  for (let round = 0; round < 60; round += 1) assert.equal(a.step(1, { up: 0.02, down: 0.02 }, 150), false);
  // Either direction is enough.
  assert.equal(feed().step(6, { up: 0.06, down: 0 }, null), true);
  assert.equal(feed().step(6, { up: 0, down: 0.06 }, null), true);
});

test('a link on the edge does not flap: weak from 4 %, good again only below 3 %', () => {
  const weak = feed();
  assert.equal(weak.step(8, { up: 0.05, down: 0.05 }, 340), true);
  // Between the two limits it stays as it was: weak stays weak ...
  assert.equal(weak.step(12, { up: 0.03, down: 0.03 }, 340), true);
  // ... and good stays good.
  assert.equal(feed().step(12, { up: 0.03, down: 0.03 }, 340), false);
  // A clean link brings it back once the window holds nothing lossy.
  assert.equal(weak.step(12, { up: 0, down: 0 }, 150), false);
});

test('a long round trip is weak without loss, and good again well below it', () => {
  const link = feed();
  assert.equal(link.step(8, { up: 0, down: 0 }, 700), true);
  assert.equal(link.step(8, { up: 0, down: 0 }, 500), true, 'between 450 and 600 ms it stays as it was');
  assert.equal(link.step(12, { up: 0, down: 0 }, 200), false);
});

test('a quiet link says nothing about loss, a restarted stream makes no negative interval, and a silent window is not weak', () => {
  assert.equal(feed(3).step(20, { up: 0.5, down: 0.5 }, null), false, 'too few packets in the window to judge by');
  const link = feed();
  assert.equal(link.step(8, { up: 0.06, down: 0.06 }, 340), true);
  // The counters start again from zero (a new stream): no interval is made of it.
  link.counters.at += LINK_TICK_MS;
  link.meter.add(link.counters.at, { readings: [{ key: 'mic', direction: 'up', packets: 5, lost: 0, rttMs: null }] });
  // Nothing at all for longer than the window: nothing says it is weak.
  assert.equal(link.meter.add(link.counters.at + LINK_WINDOW_MS + 2 * LINK_TICK_MS, { readings: [] }), false);
});

test('a stream that sends nothing keeps its last round trip and says nothing: a held camera does not keep the link weak', () => {
  const link = feed();
  assert.equal(link.step(8, { up: 0.05, down: 0.05 }, 700), true);
  // The camera was held when the link turned weak: its sender report goes on saying 700 ms, and its packet count does not move.
  const stale = (mic: number) => ({ readings: [
    { key: 'cam', direction: 'up' as const, packets: 400, lost: 20, rttMs: 700 },
    { key: 'mic', direction: 'up' as const, packets: mic, lost: 0, rttMs: 20 }] });
  let weak = true;
  let mic = link.counters.sent;
  for (let tick = 1; tick <= 10; tick += 1) { mic += 100; weak = link.meter.add(link.counters.at + tick * LINK_TICK_MS, stale(mic)); }
  assert.equal(weak, false);
});
