# Self-hosted live media: restrictive-network relay slice (#63)

The live backend in #61 uses LiveKit `v1.13.7` (image digest in
[`compose.live.yaml`](../../docker/compose.live.yaml)); the isolated browser proof
uses `livekit-client` `2.17.2` from a lockfile. Both versions must be reviewed
together before an upgrade. This page describes the TURN/TLS addition. It does
not certify call quality or real device support.

## Founder direction 2026-10-30: a simulated public host

**Founder direction (Hubert, PelikanFix16), 2026-10-30.** The requirement of [#63](https://github.com/ColdPhase/flux/issues/63)
for "a public host with DNS, trusted TLS, NAT and TURN on 443" may be met by a faithful simulation that the agents
build and verify themselves, instead of rented infrastructure. Faithful means: a separate "internet" network, NAT
routers in front of the client networks, a DNS server for the Flux and TURN names, TLS from one CA the clients trust,
Flux behind the documented reverse proxy on 443, TURN/TLS on 443 and TURN/UDP on 3478 at the advertised public
media address, and clients that can reach only the public side. Real browsers must connect through it. The
simulation does not prove a public ACME certificate, real Internet paths, carrier NAT or physical devices; results
say so. See [Simulated public host](#simulated-public-host-63-2026-10-30).

## Compose deployment

A source checkout's `./flux` layers `docker/compose.live.yaml` itself when `FLUX_CALLS=on` and writes the base live
variables from the origin (#1471, [operator guide](../operations/calls.md)). By hand, layer `docker/compose.source.yaml`, `docker/compose.live.yaml`, then
`docker/compose.live.turn.yaml`. A release ships `docker/compose.live.yaml`, which its `./flux` layers the same way
(#1471 decision 5); it does not ship the TURN/TLS overlay. Set all base live variables plus:

| Variable | Operator value |
| --- | --- |
| `FLUX_LIVEKIT_TURN_DOMAIN` | Public DNS name dedicated to the TURN service; certificate SAN must match. |
| `FLUX_LIVEKIT_TURN_CERT_DIR` | Absolute host directory with trusted-CA `fullchain.pem` and `privkey.pem`, readable by the LiveKit container. Keep the private key outside the repo. |
| `FLUX_LIVEKIT_TURN_TLS_BIND` | Public IP dedicated to TCP/443 TURN/TLS; defaults to `0.0.0.0`, which conflicts with an HTTPS ingress on the same IP. |
| `FLUX_LIVEKIT_TURN_TLS_HOST_PORT` | Keep `443` for a direct public deployment. The isolated Docker test uses a separate host port while browsers reach container TCP/443. |
| `FLUX_LIVEKIT_MEDIA_CIDR` | The address (as `/32`) or network of the SFU's media interface, when its host or container has more than one interface. Applies to `compose.live.yaml` too. Default `0.0.0.0/0` keeps every IPv4 interface. Without it, LiveKit maps every interface to `node_ip` and may answer from the wrong one; the [simulated public host](#simulated-public-host-63-2026-10-30) showed TURN relays then never connect. |

The API reaches LiveKit at `http://livekit:7880` on the internal
`livekit-signal` network. Browsers signal through Flux's public `/media` gate,
which rechecks the cookie session, admission and current access (#128); the
SFU's TCP/7880 is neither published nor reachable from the media network.
Terminate Flux HTTPS/WSS at the operator's reverse proxy. TURN/TLS
terminates in LiveKit itself on TCP/443; an HTTP reverse proxy cannot carry
it. Use a separate public IP or a layer-4 TCP load balancer. The LiveKit `node_ip`
must be the publicly reachable media address; with NAT, forward the following
ports to this host and test candidates from outside its LAN:

| Inbound | Purpose |
| --- | --- |
| TCP/443 on TURN address | Embedded TURN/TLS, trusted cert and dedicated DNS. |
| UDP/3478 | Embedded TURN/UDP and STUN. |
| UDP/7882 | SFU ICE UDP mux. |
| TCP/7881 | SFU ICE TCP fallback. |
| TCP/7880 internal only | SFU signaling/room service, reachable only by the Flux API. |

Keep the API key/secret in the operator's secret store or protected environment
file; rotate them together in API and SFU. Do not put them in public browser
configuration. This profile starts no recorder, egress, ingress, transcription,
or agent listener. The room has a 16-participant configured ceiling, which is
not a measured capacity. The existing service health probe checks signaling
readiness only; it does not prove media reachability. The overlay exposes
`/metrics` on SFU TCP/6789 bound to its internal signaling interface and loopback;
it is not published. An operator can inspect it with `docker compose exec -T
livekit wget -q -O - http://127.0.0.1:6789/metrics` using the same Compose layers,
or attach a private monitor to the signaling network. Media clients cannot scrape
it. Monitor the host's CPU/memory/network egress
and LiveKit logs, and test a real external client
after firewall, certificate or NAT changes. Upgrade by pinning a new digest in
one reviewed PR, testing against a preserved database and staging endpoint,
then rolling back to the previous digest/config if the call fails. A restart
interrupts current media; Flux's room-generation recovery is tested by
`scripts/check_live_sfu.sh` but quality/recovery time is still unmeasured.

Kubernetes (k3s, Helm) is not supported yet: Docker Compose is the only supported install (founder decision,
2026-10-31). The earlier k3s chart values and their render check were removed.

What each hop encrypts, which parties can read media, and the DTLS evidence
are recorded in [live-media-encryption.md](live-media-encryption.md). Media is
encrypted in transit and decrypted in the SFU; it is not end-to-end
encrypted.

## Local restrictive-network proof

Run `./scripts/check_live_turn.sh`. It builds the app and pinned Chromium SDK
in Docker, starts an isolated Compose project and database, creates a disposable
test certificate, and places the **client** container behind an egress rule
rejecting UDP to the SFU and direct TCP/7881. Two authorized browser clients
join the same Flux session, one publishes a generated Web Audio tone, and the
other subscribes.
Browser contexts carry each person's own Flux cookie and use the same public
origin forwarder and session-bound signaling gate as the current SFU tests.
The test obtains metrics inside the SFU container and retains them as artifacts;
it never opens the internal signaling network to browsers. The existing real-SFU
revocation and sign-out cases also run under the restrictive relay profile.
The assertion reads the selected WebRTC candidate pair on both clients and
requires relay over TLS with received bytes. It also requires completed DTLS
with an SRTP profile and the signaled certificate on every transport that
carried RTP. A negative control with a tampered fingerprint must fail DTLS
(see [live-media-encryption.md](live-media-encryption.md#automated-evidence)). The temporary certificate is
accepted only by this test browser; it does not prove a real public CA or NAT.
The script removes its volumes, images and certificate on exit. It is a local
heavy check, not a per-push GitHub Action.

The suite also starts a **separate Xvfb display** and headed Chromium to call
the actual browser `getDisplayMedia()` from a clicked button on a localhost
page. Browser flags select that virtual display and supply fake camera and
microphone devices; the test publishes all three tracks through the Flux room
and checks received screen/camera video and microphone RTP over TURN/TLS.
It never connects to the operator's Wayland/X11 desktop, webcam or microphone.
This is an isolated browser API and transport check, not a physical-device,
human picker, system-audio or #62 UI result. A failed capture is a failed test;
do not replace it with `canvas.captureStream()` or count the existing synthetic
screen test as its substitute. [MDN](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getDisplayMedia)
documents the secure-context, user-activation and per-invocation picker rules;
the isolated test uses localhost and a real click to meet the first two.
The 2026-09-30 current-main run passed this case; source settings and receiver
frames remain distinct from physical-device and measured receiver-fps evidence.
See the [pinned five-case report and original artifacts](https://github.com/ColdPhase/flux/blob/b17ae9e357441e9a383eb275d1034e69ec50c98a/docs/development/evidence/live-turn/2026-09-30/README.md).

Set `FLUX_LIVE_TURN_ARTIFACT_DIR` to retain browser screenshots and the SFU
resource trace at a chosen path (otherwise the script prints a new `/tmp` path).
`livekit-container-stats.jsonl` records timestamped Docker container CPU,
reported memory usage and cumulative receive/transmit network traffic roughly every two
seconds; `livekit-phases.jsonl` marks `four_connected`, `four_media_active` and
`four_media_verified`. The test summarizes samples inside the media-active
interval and fails if fewer than two were captured or the SFU transmitted no
bytes. It reports mean/peak CPU percentage, peak memory and network byte deltas;
the raw samples remain the measurement record. These are local-container
measurements, not public-link capacity or a four-person service limit. Keep
raw trace files with the tested commit when reporting performance results.

The test overlay alone allows TURN to relay to the SFU's own Docker media
address (`allow_restricted_peer_cidrs` with that one `/32`), because the SFU's
test ICE address is private. It is not a range: Docker takes bridge networks
from `172.16.0.0/12` and then from `192.168.0.0/16` once the first pool is used
up (a host running several Compose projects), and a fixed `172.16.0.0/12` made
every relay check fail there (`turns:` ICE error 701, no pair ever succeeded,
2026-10-31). LiveKit denies restricted TURN peers by default. Production keeps that denial with the public
`node_ip`; an operator using a private SFU peer must design a narrow allowed
CIDR and document that network boundary, rather than copy the test exception.

**Observed 2026-09-28, local Docker run:** `./scripts/check_live_turn.sh` exited
0 (1/1 browser test). The disposable CA verified TURN/TLS 1.3 SNI and hostname;
SFU metrics returned HTTP 200. Both authorized clients' selected ICE pairs
were `candidateType=relay`, `protocol=udp`, `relayProtocol=tls`, `succeeded`.
The publisher's pair sent/received 1945/1216 bytes, the receiver's
1310/1655 bytes; the receiver subscribed and its audio `inbound-rtp` reported
at least three received packets. Client firewall counters recorded 12 rejected
UDP packets and three rejected direct TCP/7881 packets. Those are local bridge
measurements, not external-network or hardware quality results.

The initial two-person proof does not cover four people, real microphones/screens/cameras,
14–16px receiver text, real weak-link loss/jitter, or Android/iOS devices.
The later four-person synthetic-screen proof below extends only the local
media and text evidence. The remaining conditions are tracked in
[#63](https://github.com/ColdPhase/flux/issues/63).

## Receiver quality measurement slice

[`receiver-quality.ts`](../../app/apps/web/src/live/receiver-quality.ts) reads
receiver `getStats()` samples: selected ICE round-trip time; inbound audio/video
packets, interval bitrate and loss; audio jitter; and decoded video fps and
dimensions. A counter reset, absent report or short interval without fresh
packets is unknown, never fabricated as zero loss or good throughput. An
expected receiver with no new packets over a sampled interval of at least 1.5
seconds (the diagnostics panel samples every two seconds, and its interval timer
can fire a few milliseconds early) is poor even if its cumulative packet count
and ICE round-trip time look healthy. The
module returns specific warning reasons for
the live interface in [#62](https://github.com/ColdPhase/flux/issues/62) to
present on demand. #62's integrated LivePanel already displays diagnostics and
The call view provides selected-screen Fit/1:1/zoom. The #63 calibration slice now
uses the same receiver interval reader/classifier in those diagnostic rows;
missing samples and counter resets remain unknown. Intentional quiet/hidden
track pauses do not warn as failed expected media flow.

These **provisional diagnostic thresholds** are test gates, not release quality
promises. Peer calibration against receiver recordings and real links is still
required before the final #63 acceptance run:

| Receiver metric | Warning | Poor |
| --- | ---: | ---: |
| Selected ICE round-trip time | >300 ms | >600 ms |
| Audio jitter | >30 ms | >80 ms |
| Interval audio/video packet loss | >3% | >10% |
| Decoded video frame rate, when receiving video | <10 fps | <5 fps |
| Expected receiver track with no fresh packets | — | ≥2 seconds |

The restrictive Docker test adds a fixed 450 ms outbound delay with `tc netem`
**after** both receivers connect. It checks that real received audio and video
remain visible in `getStats()` and that the measured RTT crosses the
warning threshold. A constant delay is reproducible but does not emulate
random loss, jitter, weak radio, device switching or screen readability.
Those need separate profiles and real receivers.

**Observed 2026-09-28, isolated Docker rerun:**
`./scripts/check_live_turn.sh` exited 0 (1/1). Before impairment, receiver
audio was 97.8 kbps, 2 ms jitter and 0% interval loss; decoded video was
640×360 at 16 fps and 73.1 kbps. With a fixed 450 ms client outbound delay,
selected ICE RTT measured 450 ms, audio continued at 88.7 kbps, and decoded
video continued at 320×180, 10 fps and 40.7 kbps. The classifier returned
`warning` with “Network round trip 450 ms”. Both browsers still selected
TURN/TLS relay candidate pairs; the client firewall rejected 60 UDP packets
and three direct TCP/7881 packets. These values are one local synthetic-media
observation, not code-text readability or network/device acceptance.

The same two-client test also applies a second `tc netem` profile after the
fixed-delay phase has cleared: 350 ms mean delay with 80 ms variation and
15% configured random outbound packet loss. The installed `iproute2` cannot
seed the random sequence. Reproduction therefore fixes the parameters and
checks the observed kernel drop counter, receiver warning/degradation and
recovery, not an exact count, percentage or bitrate. TURN/TLS uses TCP on the
client hop: TCP retransmission can turn a dropped network packet into delay
without incrementing receiver RTP `packetsLost`. The test removes the qdisc,
then requires fresh audio RTP, fresh decoded video frames and selected ICE RTT
below the warning threshold. This is a bounded local recovery observation;
it does not measure real Wi-Fi loss, microphone intelligibility or external
NAT behavior.

**Observed 2026-09-28, final local Docker rerun:**
`./scripts/check_live_turn.sh` exited 0 (2/2 E2E and full Compose cleanup).
The first fixed-delay phase warned at 450 ms selected ICE RTT. A clean sample
between profiles returned to 0 ms RTT and decoded nine video frames in one
second. Under the 350±80 ms/15% random-loss profile, `tc -s qdisc` recorded
19 dropped outbound packets. The receiver measured 304 ms selected ICE RTT,
37 ms audio jitter and 7.2 decoded video frames/s, yielding `warning` with
specific RTT, jitter and video reasons. RTP interval loss remained 0%; this
does not contradict the network drop counter because the client used TURN/TLS
over TCP. After removing the profile, within about 2.0 seconds the receiver
measured 0 ms RTT, fresh audio packets and 16 newly decoded video frames in a
one-second sample. The selected pair remained a TLS relay candidate. These
are one local generated-media observation, not quality targets or a promise
of recovery timing on other links/devices.

## Four-person, two-screen local evidence

**Observed 2026-09-28, isolated Docker rerun:**
`./scripts/check_live_turn.sh` exited 0 (2/2 E2E, full Compose cleanup).
Four authorized Chromium clients joined the same LiveKit room under the
restrictive firewall. Two participants published separate 960×540, 10 fps
canvas screen tracks containing 12 lines each of code and release checklist
text in 16 px monospace; one also published generated audio. Both observers
decoded both screens at 960×540 and displayed them at 960×540 (1:1), with
fresh packets for both video tracks and audio over a two-second interval.
All four clients selected `relay` candidates with `relayProtocol=tls`.
OpenSSL verified the test TURN certificate hostname/SNI. The two full-page
receiver screenshots are retained at
[viewer 3](https://github.com/ColdPhase/flux/blob/b17ae9e357441e9a383eb275d1034e69ec50c98a/docs/development/evidence/live-turn/receiver-3.png) and
[viewer 4](https://github.com/ColdPhase/flux/blob/b17ae9e357441e9a383eb275d1034e69ec50c98a/docs/development/evidence/live-turn/receiver-4.png).

At the measured observer samples, both videos decoded at 10 fps with 0%
interval packet loss; received audio was about 98.8 kbps with 0 ms reported
jitter and 0% interval loss. The screenshot text is visually readable at
original pixels, but the publishers use `canvas.captureStream()` marked as
`screen_share`, not browser `getDisplayMedia()`. This is desktop Chromium on a
local Docker bridge. It is not evidence that #62's final screen-selection/zoom UI,
real device capture, tablets, or external restricted networks
meet #63's acceptance criteria. The existing integrated diagnostic surface is now wired to the shared
receiver measurement/classifier by #63; release quality calibration remains open.

## High-resolution calibration

Select `FLUX_LIVE_TURN_PROFILE=code-1440p ./scripts/check_live_turn.sh` for the
bounded [1440p code calibration protocol](live-code-calibration.md). The default
`legacy` profile preserves the earlier cases. Both profiles also run the current
revocation and sign-out regressions and receiver/diagnostic units. See that
protocol for source kinds, production publish settings, raw frame audit and
remaining acceptance limits.
The [dated high-resolution checkpoint](https://github.com/ColdPhase/flux/blob/b17ae9e357441e9a383eb275d1034e69ec50c98a/docs/development/evidence/live-turn/2026-09-30-code/README.md)
contains actual two/four-peer decoded dimensions and frame intervals, original
pixels and resource windows, with production/harness pins and retained failures.
Raw receiver reports now supply the existing audio/video diagnostic rows;
the locked SDK audio projection's missing packet fields are not synthesized.

## Platform rows and direct-path DTLS (#63 AC-3, AC-4; 2026-10-10)

Scope: emulated browser rows and a direct-path DTLS assertion in Docker. No
physical device, public host, real network or receiver-quality
calibration is covered here; those remain open in #63.

### Direct-path DTLS

`app/tests/app/e2e/live-sfu-direct-dtls.e2e.ts` runs in `check_live_sfu.sh`
(listed in the `live-sfu-test` command of `docker/compose.live.test.yaml`). Two
authorized Chromium clients reach the pinned SFU on its own ICE candidates with
no UDP restriction. The positive case waits for real RTP (owner outbound RTP
bytes and member inbound RTP packets), then requires every selected pair to be
a non-relay candidate with no `relayProtocol`, and every transport that carried
RTP to complete DTLS with the signalled fingerprint (`dtlsSrtpViolations`). The
negative control tampers with the signalled fingerprint on the same path; DTLS
fails and no RTP is received. Candidate-pair byte counts are not used as media
evidence: they include non-RTP DTLS traffic (a first attempt failed on exactly
that and was corrected).

Observed 2026-10-10, `./scripts/check_live_sfu.sh` with
`FLUX_LIVE_TEST_PORT=19235` and the ICE ports `19236`–`19238`:

```
✔ direct path: both clients complete DTLS-SRTP with the signalled certificate on a non-relay pair (3336.701293ms)
✔ negative control, direct path: a tampered SFU fingerprint fails DTLS and carries no media (16112.746674ms)
✔ Flux revocation retires the real SFU room, rejects original and refreshed grants, and rejoins a remaining member (2586.189335ms)
✔ sign-out ends the signed-out session media, refuses its grants at the gate and leaves others connected (13203.638423ms)
✔ reconciliation retires a participant connected with a pre-#128 grant and keeps an admitted one (24019.098677ms)
✔ real SFU restart rotates a lost room; old original and refreshed tokens remain unusable (8111.323545ms)
```

Not covered: Firefox or WebKit DTLS, TURN-credential residual risk, and any
run on the real host.

### Emulated platform rows

`app/tests/ui/test_live_platforms.py` is LIVE-only. Run it with
`FLUX_LIVE_UI_PATTERN=test_live_platforms.py ./scripts/check_live_ui.sh` and
the `FLUX_LIVE_UI_*` ports (UI, mailpit, ICE TCP, ICE UDP and TURN UDP; all five must be set, distinct). Each row joins a session that a
desktop Chromium participant starts. Engines come from the pinned Playwright
image `mcr.microsoft.com/playwright/python:v1.65.0-noble`, which ships Chromium,
Firefox and WebKit.

Capability sources, checked 2026-10-10:

- [MDN browser-compat-data, `api/MediaDevices.json`](https://github.com/mdn/browser-compat-data/blob/main/api/MediaDevices.json)
  (the file carries no date): `getDisplayMedia` is unsupported in `chrome_android`,
  `firefox_android` and `safari_ios`, and supported in `chrome`, `firefox` and `safari`.
- Observed in the engines (probe in the same image, before any emulation):
  `navigator.mediaDevices.getDisplayMedia` is a function in Chromium 151.0.7922.34,
  Firefox 153.0 and WebKit 26.5 even under device emulation. Playwright's Linux builds
  do not reproduce the mobile limit, so each mobile row removes the function explicitly.
  The result is a documented capability state, not a device.

Result of the final run on the committed test file (`Ran 4 tests in 60.520s`, `OK`, 2026-10-10):

| Row | Engine (version) | Device profile | Before → after emulation | Received host screen (decoded width) | Camera denial | Microphone track level |
| --- | --- | --- | --- | --- | --- | --- |
| Android Chrome | Chromium 151.0.7922.34 | Pixel 7 descriptor (mobile, touch) | function → undefined | 2560 | verified: instrumented call; strip reads "blocked by the browser" | instrumented, live |
| Android Firefox | Firefox 153.0 | Pixel 7 viewport and user agent; no touch (`maxTouchPoints` 0, `coarsePointer` false); no `is_mobile` | function → undefined | 2560 | verified (same) | instrumented, live |
| iPhone Safari | WebKit 26.5 | iPhone 13 | function → undefined | 2560 | verified: the prototype hook counts the call | instrumented, live |
| iPad Safari | WebKit 26.5 | iPad (gen 7), tablet layout | function → undefined | 2560 | verified (same) | instrumented, live |

Every row also checks: no screen-share control in the strip; the session panel
says "This browser cannot share its screen"; microphone publishes; the desktop
host's shared screen decodes; "Back to work" and the camera control are reached
by a pointer click (Playwright's hit-target check, no fallback); a viewport
rotation keeps the session with no horizontal overflow; a dispatched
`visibilitychange` keeps the session; the row leaves. The rotation and visibility
steps are a viewport change and a dispatched event, not an operating-system
rotation or suspension.

Capture counts are observed before they are used. `INSTRUMENT` (instance hook,
`test_live_sessions.py`) and `PROTOTYPE_INSTRUMENT` (on `MediaDevices.prototype`,
which WebKit's capture calls reach) write the same counters. Each row asserts that
its denied camera request was counted (`0 → 1`) and that at least two captures
were counted before the rotation step, so the "no new capture" equality compares
real counters.

Negative controls on this test file (2026-10-10):

- (a) Prototype hook removed. Android Chrome and Android Firefox pass; both WebKit
  rows fail at `0 not greater than 0 : the camera request reached the instrumented
  getUserMedia` (`Ran 4 tests in 75.545s`, `FAILED (failures=2)`).
- (b) A real `getUserMedia({ audio: true })` injected between the before and after
  readings. All four rows fail at `3 != 2 : rotation and visibility return request
  no capture` (`Ran 4 tests in 79.988s`, `FAILED (failures=4)`).
- Earlier, on the pre-merge head `cec9cf43` and not rerun on the merged head:
  `canPublishScreen()` forced to return `true` (temporary edit to
  `app/apps/web/src/live/capture.ts`, reverted with git) gave `Ran 4 tests in
  130.891s`, `FAILED (failures=4)`.

Firefox join. The Join → Live wait passed in each of six runs here, including one
with Firefox first on a fresh stack (`Ran 4 tests in 70.839s`, `OK`). A reviewer's
run on another host reported the same wait failing. That host's log is not
available here, so the failure is not reproduced in this harness and is not
classified. The row now writes `joinDiagnostics` (region text, sockets and their
states, console and page errors) into `live-platform-rows.json` when the wait
fails, so a recurrence can be classified. Firefox is verified in this harness
only.

Findings from the review, status on the merged head:

1. **Stage "Back to work" by pointer.** Reachable in all four rows at 412, 390 and
   810 px after main's stacking change to `live.css` (see the next section). The
   test now requires the pointer click; the earlier Escape fallback is removed.
2. **Tablet camera control.** Reachable by pointer on the iPad row after the same
   change. The DOM-click fallback is removed.
3. **WebKit camera denial.** Verified through `PROTOTYPE_INSTRUMENT`. Negative
   control (a) shows the instance hook alone records nothing in WebKit.
4. **WebKit microphone track.** Verified through `PROTOTYPE_INSTRUMENT`
   (`liveMicrophoneTracksInstrumented` 1 and live in both WebKit rows).

Not covered by these rows: physical devices (optional under
[#266](https://github.com/ColdPhase/flux/issues/266) item 10); real lock, background
or suspension; headphone and Bluetooth changes (`devicechange` is not dispatched);
offline and rejoin (Playwright's `set_offline` does not cut WebRTC UDP, so no media
cut is claimed); service-worker update; the desktop Fedora/Wayland, Windows and
macOS rows; real screen publication in Firefox or WebKit; system audio; the
reviewer's Firefox join failure (above). Playwright's Firefox does not emulate
`is_mobile` or touch, so the Firefox row is viewport and user agent only.

## Device change, update reload and rejoin on the platform rows (#63 AC-3; 2026-10-30)

`test_live_platforms.py` now covers three more steps in each of the four emulated rows
(Android Chrome, Android Firefox, iPhone Safari, iPad Safari), after the rotation and
visibility checks:

- **Headphones or a Bluetooth headset.** The test dispatches `devicechange` on
  `navigator.mediaDevices`. The session stays Live, the microphone stays on, and no capture
  is requested. No device actually changes, so this shows only that the event alone does
  not end the session, mute or reacquire. A real device switch is **device** only.
- **A Flux update.** Applying an update reloads the page once (`UpdatePrompt` → Reload,
  `pwa/register.ts`), so the test reloads. The reloaded page requests no capture (0 camera
  or microphone calls) and shows no microphone on. **Join** returns the person to the open
  session. A control on the same reloaded page shows its counters work: turning the
  microphone on counts a capture.
- **Rejoin.** Join after the reload reaches Live again with the host still sharing.

Observed 2026-10-30 at this branch, with Playwright 1.62 engines (Chromium 151.0.7922.34,
Firefox 153.0, WebKit 26.5). The command was
`FLUX_LIVE_UI_PATTERN=test_live_platforms.py ./scripts/check_live_ui.sh` with
`FLUX_LIVE_UI_*` ports 34120–34124, and the result was `Ran 4 tests in 81.435s`, `OK`.

Still not covered on these rows:

- network loss and recovery of the media path (Playwright's offline mode does not cut
  WebRTC; the SFU restart is covered by `live-sfu-restart.e2e.ts`);
- the Windows, macOS and Fedora/Wayland desktop rows in Firefox and WebKit;
- real screen publication outside Chromium;
- system audio;
- the public host.

## Simulated public host (#63, 2026-10-30)

Under the [founder direction of 2026-10-30](#founder-direction-2026-10-30-a-simulated-public-host),
`./scripts/check_public_sim.sh` builds a public self-hosted install in Docker and drives the real Flux web app
through it from browsers that can reach only the public side. Files: [`docker/public-sim/`](../../docker/public-sim/)
(Compose overlay, routers, DNS, Caddyfile, client image and the driver) and the script. It is a heavy local check
(about 10 minutes, one at a time: its subnets are fixed), not a PR Action.

### Topology

| Piece | Simulated as | Faithful to |
| --- | --- | --- |
| The Internet | Docker network `203.0.113.0/24` (TEST-NET-3), `internal`: no route to the host or the real Internet | A public network between people and the server |
| DNS | dnsmasq at `203.0.113.53`, the only resolver of every client and of the driver: `flux.sim.test` → `203.0.113.10`, `turn.sim.test` → `203.0.113.20`, nothing else | The operator's A records |
| TLS | One local CA signs `flux.sim.test` and `turn.sim.test`. Clients install only the CA certificate: Chromium's NSS database, the system store (WebKit pages, Node) and, since 2026-10-31, each Firefox profile's certificate database (`firefox-ca`). WebKit's TURN/TLS cannot be given it ([platform rows](#platform-rows-over-the-simulation-ac-3)) | A publicly trusted certificate (**not** ACME: no issuance is tested) |
| Flux origin | Caddy 2.11.7 at `203.0.113.10:443`, the [documented whole-origin proxy](../operations/reverse-proxy.md#public-hostname-and-streaming), `FLUX_PUBLIC_ORIGIN=https://flux.sim.test`, `FLUX_TRUSTED_PROXIES` set to the proxy's one address | The operator's reverse proxy |
| Media | The operator layers unchanged: `compose.source.yaml`, `compose.live.yaml`, `compose.live.turn.yaml`. LiveKit holds `203.0.113.20` itself (`node_ip`), with TURN/TLS on TCP/443, TURN/UDP on 3478 and ICE on 7881/7882; no host ports are published | A media host with its own public address, as the TURN overlay requires. A Docker port-forwarded SFU is **not** simulated |
| Restrictive client network | `10.213.1.0/24` behind router A: NAT (masquerade); only TCP/443 and DNS to the resolver leave | A strict office or hotel network |
| Open client network | `10.213.2.0/24` behind router B: NAT, everything leaves | A home router |
| People | One Playwright 1.62 server per client network (Chromium 151.0.7922.34, Firefox 153.0, WebKit 26.5), reachable by the driver only through its router's forwarded TCP/3000 | A person's computer |

The script first checks the public side: both names resolve, `curl` reaches `/api/v1/health` through Caddy with the
CA, `openssl` verifies TURN/TLS 1.3 for `turn.sim.test`, client A cannot open TCP/7881 and resolves no internal
name, and client B cannot reach the proxy's internal network. The API logged requests from `203.0.113.101` and
`203.0.113.102`, the routers' public addresses, so the trusted-proxy setting resolves the real client address.

### What the browsers do

Ada (behind router A) opens a wiki page, chooses **Together** and turns her microphone and camera on; Jonas (behind
router B) chooses **Join** and turns his microphone on. The driver reads `getStats()` from every peer connection the
page creates. Then, per run: a 15-second cut of every path through router A, `tc netem` delay 40 ± 20 ms with 5 %
loss both ways at each router for 20 s, a restart of the SFU container, a restart of the API container, and the
one receiver on a slow lossy link (400 kbit/s, 60 ms, 3 % loss), and the access checks. A person's actions are the app's buttons only; after a reconnect that left a device off, the driver
presses the microphone button again, as the app asks.

### Observed 2026-10-30

`./scripts/check_public_sim.sh` exited 0 at `4ca85493e` (seven runs; load average 15 before, 23 after) and again at
`2d57e7dba` with the weak-receiver phase added (seven runs, 6 min 17 s; load average 1 before, 17 after). The figures
below are from the first; the second agreed within 1.1 s on every timing (join 2.9 to 4.0 s, drop recovery 1.0 to
1.5 s, Live 1.8 to 3.1 s, SFU restart Live in 20.2 s). Linux x86_64 host shared with other agents' Docker work. Ada is always behind the restrictive router A, Jonas behind the open router B.

| Case | Ada (A) / Jonas (B) | Result |
| --- | --- | --- |
| Join through the restrictive network | Chromium / Chromium | Audio both ways 2.9 to 3.0 s after **Together**. Ada's selected pair: local `relay`, `relayProtocol=tls`, from `turns:turn.sim.test:443?transport=tcp`, to the SFU's `host` 203.0.113.20:7882 |
| Join through the open network | same | Jonas's pair: local `prflx` 203.0.113.102 (his router's public address), direct UDP to 203.0.113.20:7882, no relay |
| Network drop, 15 s | same | Ada's bar said "Reconnecting…" during the cut. Media flowed again **1.8 s** after the path came back and both bars said Live after 3.1 s, with no action |
| 5 % loss, 40 ± 20 ms, over TURN/TLS | same | 0 RTP packets lost (TCP retransmits on the TLS hop; the counter even moved back by 6), audio jitter up to 15 ms, selected-pair RTT 293 ms; audio continued |
| 5 % loss, 40 ± 20 ms, direct UDP | same | Audio 35 of 945 packets lost (3.7 %), video 24 of 473, 374 frames decoded in 20 s, jitter 11 ms, RTT 102 ms; audio and video continued |
| One weak receiver | Chromium / Chromium, separate run of `connect,weak` at this branch, exit 0 | Jonas's link at 400 kbit/s, 60 ms, 3 % loss both ways while Ada sends camera and microphone. Jonas received audio at 72 kbit/s with 1.7 % loss (74.8 kbit/s, 0 % before) and Ada's camera at 10 fps instead of 20, 3.7 % loss, still 320×180 (the size the app asks for with the camera stage closed); his bar stayed Live. Ada kept sending at 224 kbit/s (222 before). She heard Jonas with 3.3 % loss, his own impaired uplink. Six seconds after the link was restored, Jonas received 154 kbit/s of video with no loss |
| SFU restart | same | No media flowed by itself. Both bars said Live again after **20.2 s** (the app rejoined a new room) with microphone and camera off, as designed: "Reconnected. Your microphone, camera and screen stay off until you turn them on." Audio flowed 0.5 s after the microphone was turned on again |
| API restart | same | Media never stopped (the SFU path does not pass through the API); both bars said "Reconnecting…" and were Live again 2.0 s after the API was healthy |
| Outsider | every run with access | Lee, a workspace member without access to the project: the project's live sessions and the join both answered `404 PROJECT_NOT_FOUND` |
| Access removed during the call | Chromium, WebKit or Firefox as Jonas | Ada set Jonas's grant to `denied`: his peer connections closed **0.09 to 1.21 s** later; his join and list answered 404 |
| Issued-token replay | same | Jonas's join token, captured from the app's own join, at the public gate after removal: `/media/rtc/validate` 401, the WebSocket refused |
| AI and processors | same | The session's participants were the two people only; the stack has no egress, ingress or agent service (checked from `docker compose config --services`) |
| WebKit 26.5 on the open network | Chromium / WebKit | Joined in 4.5 s, direct UDP (`srflx` 203.0.113.102); after the 15 s drop, media in 2.0 s and Live in 3.1 s |
| Firefox 153.0 on the open network | Chromium / Firefox | Joined in 3.1 s, direct UDP (`prflx`; Firefox redacts the address); after the drop, media in 1.3 s and Live in 2.6 s |
| WebKit behind router A with TURN/UDP allowed | WebKit / Chromium | Relayed: local `relay` from `turn:203.0.113.20:3478` (WebKit reports no `relayProtocol`); joined in 3.6 s; after the drop, media in 2.3 s and Live in 3.3 s |
| Firefox behind router A with TURN/UDP allowed | Firefox / Chromium | Relayed: local `relay`, `relayProtocol=udp`; joined in 4.7 s; after the drop, media in 1.5 s and Live in 2.3 s |
| WebKit or Firefox behind router A, TURN/TLS only | development run `engines1` | **Not passed, not counted.** Firefox reported ICE error 701 for `turns:turn.sim.test:443` 16 ms after it began; WebKit gathered no relay candidate. Router A counted one TCP connection from each to 203.0.113.20:443. Neither browser can be made to trust the simulation's CA here: Playwright's Firefox ignored `policies.json` (next to its binary and in `/etc/firefox/policies`) and the enterprise-roots preferences, and loaded pages only with certificate errors ignored; WebKit trusts the system store for pages, but its TURN client evidently does not use it. **Inference, not verified:** with a publicly trusted certificate both would relay over TLS as Chromium does. *Superseded 2026-10-31:* Firefox relays over TLS with the CA in its profile; WebKit's TURN/TLS checks only libwebrtc's compiled-in roots ([platform rows](#platform-rows-over-the-simulation-ac-3)) |

Not measured on 30 October, added on 31 October in [the next section](#measured-profiles-platforms-and-operations-on-the-simulated-public-host-63-2026-10-31):
refreshed tokens, CPU, memory and egress of the SFU, four people, screens, and quality at the receiver.

### Two defects the simulation found, both fixed in this change

1. **The operator media profile could not relay on a multi-homed SFU.** LiveKit maps every local interface to
   `node_ip` and keeps one socket per address; it answered TURN-relayed checks from its signaling interface
   (`192.168.x`), so the TURN server dropped them ("No Permission or Channel exists for 192.168.112.2:7882") and
   every relayed join failed. The Compose test overlay had worked around it with `rtc.ips.includes`; the operator
   layers had not. `compose.live.yaml` and `compose.live.turn.yaml` now take `FLUX_LIVEKIT_MEDIA_CIDR` (default
   `0.0.0.0/0`, the old behaviour); the simulation sets `203.0.113.20/32`. Whether a Docker port-forwarded SFU
   needs more than this is not simulated; host networking or a dedicated media address is the documented topology.
2. **WebKit refused LiveKit's TURN URLs.** Playwright's WebKit 26.5 throws "SyntaxError: Invalid TURN URL query
   string" for any TURN URL with `?transport=`, which LiveKit always sends, so a WebKit person could not join any
   deployment with TURN. The app now drops `?transport=udp` from `turn:` and `?transport=tcp` from `turns:` URLs,
   the transports [RFC 7065 §3](https://www.rfc-editor.org/rfc/rfc7065#section-3) gives them by default, before
   they reach `RTCPeerConnection` (`app/apps/web/src/live/ice-servers.ts`). Whether shipping Safari has the same
   check was not verified (no Apple device); the change is correct either way.

## Measured profiles, platforms and operations on the simulated public host (#63, 2026-10-31)

Same simulation, extended in [`docker/public-sim/`](../../docker/public-sim/) (`profiles.py`, `resources.py`,
`screen-source.sh`, `firefox-ca.sh`) and `scripts/check_public_sim.sh`. Two more client computers (C behind router A,
D behind router B) carry the third and fourth person. Every client has synthetic media made at start: a
1920×1080, 30 fps camera file (`testsrc2`, motion over the whole frame), 40 s of continuous synthetic speech
(espeak-ng, 48 kHz), a PulseAudio microphone playing the same speech (reset to full level before every run, because
Chromium's automatic gain control changes that source's volume and the change outlives the browser), and an X display (1920×1080) that
`screen-source` fills with a moving pattern. A presenter's browser runs headed on that display with its window
off-screen and shares it through the app's own **Share a window, tab or screen** button: real `getDisplayMedia`,
not Chromium's fake display (Xvfb runs without RandR, because Chromium's X11 capturer otherwise refuses the
"Entire screen" source).

### Measured profiles and calibrated thresholds (AC-2)

Phase `profiles`, with two people (Ada behind router A over TURN/TLS, Jonas behind router B, direct UDP) and then
four (Mia also behind A and sharing a second screen, Tom behind B and only receiving). Every window is 15 s of
`getStats()` deltas at every receiver and sender; each inbound video track is mapped to the element showing it
(its accessible name says whose screen or camera). Latency is an **estimate**: half the selected pair's RTT plus the
jitter-buffer delay per emitted sample; it is not glass-to-glass. Windows: speech and camera; motion (Ada shares
`testsrc2` at 1920×1080, 60 fps); with four people, two simultaneous shares (Tom watches Ada's, Jonas Mia's);
1:1 on the receiver's stage; with four people, Tom alone at 400 kbit/s, 60 ms, 3 % loss both ways (router B, his
address only), then 8 s after the link returns; last, 5 % loss with 40 ± 20 ms both ways at router A (the weak
window runs first so that the loss window's after-effects on the TCP relay do not confound it).

**Calibration.** Record-only runs with `FLUX_SIM_CALIBRATE=1` on 2026-10-31 (the first three, then `cal2` to
`cal8`), at the branch, on a Linux host shared with other agents' Docker work (load average 7 to 15). Each threshold
below was set beyond the worst observation behind it. (Until the review of #797, Tom's speech on the weak link was
gated at ≥ 10 kbit/s, inside the observations; it is now a 5 kbit/s liveness check plus a recovery gate, see the
weak-receiver row.) The gates are for this
simulation, not promises for other networks or devices, and several have large headroom over what was measured
(Smooth motion latency 300 ms against ≤ 2 ms, speech jitter 30 ms against ≤ 1 ms, large camera 20 fps against 30,
camera capture 15 fps against 30, speech latency 500 ms against 18 to 152 ms typical): they catch a collapse, not a
slow degradation. They are enforced by default (`profiles.THRESHOLDS`) and have been unchanged since `c240a4282`. An
independent review of them was done on 2026-10-31 ([#63 comment](https://github.com/ColdPhase/flux/issues/63#issuecomment-6546818488));
its two P2 findings are corrected in this document, by the reviewer, so the corrected wording has not been reviewed
again. Freeze these values for the release-candidate pass, which should run on a quiet host.

**Enforced runs (2026-10-31).** `./scripts/check_public_sim.sh` with the default runs at `67083f94d` (17 runs): 15
passed, including the two-person profiles (46 checks, no failure); the four-person profiles failed on gates that the
following commit changed (capture fps 20 under load; speech behind the lossy router; others' frame rate in a weak
window that followed the loss window), and the Firefox screen run measured before the receiver had decoded a frame.
At `5c2163113` the four-person profiles (156 checks), the two-person profiles (44 checks) and
the Firefox screen run passed (`FLUX_SIM_RUNS` with those three runs, exit 0).

| Profile | Observed in calibration (2 / 4 people) | Threshold (fails the check when not met) |
| --- | --- | --- |
| Speech, clean, every receiver and track | 55 to 95 kbit/s; 0 % loss; concealed 0 % (two) and up to 2.05 % (four, with two shares); jitter ≤ 1 ms; latency estimate 18 to 152 ms | ≥ 20 kbit/s, ≤ 1 % loss, ≤ 3 % concealed, ≤ 30 ms jitter, ≤ 500 ms (250 ms until a later calibration run measured 410 ms in a clean window), speech energy present |
| Camera (Jonas, 1920×1080 30 fps source) | The app captures 1280×720 at 30 fps. The camera stage shows tiles (284 px wide at 1440×900), so automatic quality sends the 320×180 layer: 17.6 to 20 fps, up to 1.92 s frozen per 15 s with four people | Receiver ≥ 180 rows, ≥ 12 fps, ≤ 3 s frozen, ≤ 1 % loss; capture ≥ 1080 rows (720 before cameras captured 1080p) at ≥ 15 fps (sender `media-source`; the first enforced four-person run measured 20 fps there, Chromium lowering capture under load) |
| Motion screen (1920×1080, 60 fps source) | Received 1920×1080 at 8.9 to 10.6 fps (Chromium sender, target bitrate 3.5 Mbit/s, no quality limitation reported), 12.1 fps for the second share; up to 2.8 s frozen with four people; latency estimate ≤ 79 ms. A Firefox sender reached 15 fps (the app's cap) | ≥ 1080 rows, ≥ 7 fps, ≤ 4 s frozen, ≤ 1 % loss, ≤ 400 ms |
| 1:1 | The stage shows the received 1920 px at 1920 display pixels | shown width = received width |
| 5 % loss, 40 ± 20 ms, at the presenters' router | TURN/TLS turns loss into delay: no RTP loss at receivers on the clean network, speech concealed 0 to 5.7 %, latency estimate 0.4 to 1.7 s; the screen keeps 1920×1080 but falls to 1.0 to 2.6 fps with 3 to 12 s frozen. Behind the lossy router itself, Mia's received speech was 2.8 to 3 % concealed in one run and **51 to 58 %** in the next | Receivers outside router A: speech ≤ 15 % concealed (12 % until a later calibration run measured 12.5 %) and ≥ 16 kbit/s; screen ≥ 1080 rows and ≥ 0.5 fps. What people behind the lossy router receive is recorded, not gated |
| One weak receiver of four | Tom: best speech track 11.5 to 48 kbit/s with up to 29 % concealed (30 October and the enforced run); in the record-only runs `cal4` to `cal8` his speech was 8 to 18 kbit/s with 68 to 86 % concealed (the record does not say whether 8 was his best track, which is what the gate reads); Ada's screen about 0.5 fps (it is one 1080p layer, maintain-resolution, so the SFU cannot thin it for him). With the weak window first (enforced run): Ada sent at 134 % of her clean frame rate, the others received 100 to 103 % of theirs with no concealment. In calibration, where the weak window followed the loss window, the others received 57 to 59 %. 8 s after the link returned Tom received the screen at 14.8 to 15 fps | Ada's sending ≥ 80 % of clean; others ≥ 50 % of clean fps and ≤ 3 % concealed. **In the weak window:** Tom's best speech track ≥ 5 kbit/s, a liveness check only (audio bytes arrive; **not** intelligibility). Observed with Sharp text at the shipped 3.5 Mbit/s: 9.9 to 22.3 kbit/s over ten runs (`full1`, `four2`, `four3`, `cal4`/`5`/`7`/`8`, `full4`); the rejected 8 Mbit/s Sharp text gave 1.0 to 3.6, so the gate still catches a starving design; 5 Mbit/s (9.1) would pass it, so it does not arbitrate 3.5 against 5 Mbit/s. **8 s after the link returns** (recovery, Tom alone): every Tom speech track ≥ 20 kbit/s and ≤ 5 % concealed (observed in 11 of 11 runs: best track 79 to 96 kbit/s, every track ≥ 30.9 and ≥ 45.9 after `cal2`, concealed 0 % except 0.69 and 2.78 % in `cal5`), and Tom ≥ 5 fps of the screen |
| Smooth motion (later, 2026-10-31) | 1280×720 at 59.5 to 59.7 fps of a 1920×1080, 60 fps capture; ≤ 2 ms latency estimate ([details](#smooth-motion-ac-2-motion-profile)) | ≥ 720 rows, ≥ 45 fps, ≤ 2 s frozen, ≤ 1 % loss, ≤ 300 ms |
| Camera shown large (later, 2026-10-31) | 1920×1080 at 29.7 to 30.1 fps ([details](#a-larger-camera-ac-2-camera-profile)) | ≥ 1080 rows, ≥ 20 fps, ≤ 2 s frozen, ≤ 1 % loss |

What the thresholds do **not** claim, from the same data:

- **Motion at 60 fps is not met.** The app captures screens at up to 15 fps (`media.ts`, chosen for code
  readability), and in this environment Chromium's software capture and encoding delivered 9 to 12 fps. Reaching
  the #59 starting target needs a product decision (a motion mode or content-dependent frame rate), not a test change.
  *Later the same day:* [Smooth motion](#smooth-motion-ac-2-motion-profile) delivers 60 fps (at 1280×720).
- **Camera at 1080p is not delivered.** The app captures 1280×720, and the current stage shows cameras as tiles, so
  receivers ask for the smallest layer. #59's "up to 1080p30, smaller for thumbnails" holds only in its second half.
  *Later the same day:* cameras capture 1080p30 and [a camera shown large](#a-larger-camera-ac-2-camera-profile)
  arrives at 1920×1080 and 30 fps.
- **Loss on the TCP relay is a slideshow, and can silence the people behind it.** A person whose own network loses
  5 % over TURN/TLS heard up to 58 % of the others' speech concealed in one run. Over TURN/TLS, 5 % loss gives a screen at 1 to 3 fps and audio up to
  1.7 s late; after the loss ends the jitter-buffer delay stayed high for the rest of the run (0.2 to 1.2 s on
  tracks relayed from router A). Direct UDP under the same profile (30 October) kept frames flowing.
- **One weak receiver loses the screen, and most of the speech.** Screens are a single 1080p layer, so a 400 kbit/s
  receiver gets about 0.5 fps of it. His speech was 68 to 86 % concealed in the record-only runs with Sharp text and 84
  to 98 % with Smooth motion; the earlier "up to 29 %" did not recur. No threshold gates his concealment (every
  value that would sit outside the observations would be meaningless), so "the weak receiver still hears" is **not
  claimed**; only that audio keeps arriving.
- One weak receiver does not slow the others: with the weak window first, everyone else kept their clean frame rate
  and speech. The 40 % drop seen in calibration came with the weak window right after the loss window on Ada's
  and Mia's TCP relay (Mia's own sending fell from 12 to 7 fps on an untouched network); the order now keeps them apart.
- Tom's best speech track in the weak window ranged 9.9 to 22.3 kbit/s over ten runs (the "8 to 18" above is per
  track; his best track was never below 12.8 before `full4`'s 9.9). A 10 kbit/s gate inside that spread failed about
  one run in ten, so after the review of #797 it is a 5 kbit/s liveness check, and whether he hears again is gated
  on the window after the link returns.
  First run with the new gates (`weak1`, at `eaf0ff7c1`, four people): 241 checks, no failure. In the weak window Tom's
  best track was **5.5 kbit/s**, below the earlier 9.9 to 22.3 and only 0.5 above the liveness gate, so that gate is
  still close to the observations; after the link returned his three tracks were 46.2 to 92.7 kbit/s with 0.34 to
  0.60 % concealed and the screen at 14.6 fps. The two-person profiles in the same invocation failed one clean-window gate unrelated to
  this change (Ada's speech 6.0 % concealed against 3 %, with Jonas's camera capture at 11 fps: a loaded moment);
  re-run (`weak2`): passed, 67 checks.
*Superseded later on 2026-10-31 by the [1440p code/text profile](#1440p-codetext-profile-63-ac-2-2026-10-31), which gates it:*
- **Code and text at 14 to 16 px, 2560×1440, 15 to 30 fps, scrolling (AC-2's first target) has no gate and is not
  claimed.** The simulation gates Sharp text only on `testsrc2` at 1920×1080 (≥ 1080 rows, ≥ 7 fps; 8.9 to 10.6 fps
  observed). On a full-frame scrolling pattern Sharp text (capture capped at 15 fps, 3.5 Mbit/s) arrived at
  1920×1080 and 2.6 to 4.3 fps (`cal5`, recorded in `profiles.py`, not gated). That pattern is a stress case, not
  terminal scrolling, so it neither confirms nor refutes 15 fps for real text. The 2560×1440 evidence is
  [the 2026-09-30 calibration](live-code-calibration.md) (commit `b17ae9e`), which predates Smooth motion, the 10
  Mbit/s cap and the camera changes and states that no readability threshold was set. What would close it: a
  1440p text profile in `check_public_sim.sh` (14 to 16 px monospace text scrolling at a known rate, shared through
  the app's button over TURN/TLS, two and four people), receiver frame rate and decoded-pixel samples, and criteria
  (fps, image error) set by a second reviewer who has inspected the original pixels before the enforced run.

Resources (`resources.jsonl`, `docker stats` every ~4 s; `resources-summary.json` per window). In the four-person
two-share window the SFU used 7.8 % CPU on average (9.7 to 11.3 % peak, one core = 100 %), 80 to 83 MB memory, and
sent 9.1 to 9.4 Mbit/s to the four people while receiving 4.3 to 4.6 Mbit/s (two runs); two people with one share: 4.5 %, 64 MB, 2.5 Mbit/s out.
The API, which carries every person's signalling WebSocket through the `/media` gate, used 7 to 11 % CPU and
300 MB. These are local container figures, not a capacity.

### Platform rows over the simulation (AC-3)

| Row | Run | Result (2026-10-31) |
| --- | --- | --- |
| **Firefox 153.0 behind router A, TURN/TLS only** | `firefox:chromium:connect,drop,access` | **Relayed over TLS** (`relayProtocol=tls` from `turns:turn.sim.test:443`); drop recovery (two runs): media 1.5 to 1.8 s, Live 2.3 s; access removal closed its connections in 0.07 to 0.09 s. The CA is now in Firefox's trust store: `firefox-ca` imports it into the fresh profile's certificate database with `certutil` (as Settings → Certificates → Import does) before Firefox starts. Firefox pages no longer ignore certificate errors |
| **WebKit 26.5 behind router A, TURN/TLS only** | `webkit:chromium:turn-tls-probe` | **Unattainable in software here.** WebKit sends a TLS ClientHello to turn.sim.test:443 (captured on router A), the SFU answers, WebKit aborts, and LiveKit logs `TLS handshake failed: remote error: tls: unknown certificate authority`. The same with the CA in the system store (which WebKit pages trust) and with the media address added to the certificate (`FLUX_SIM_TURN_IP_SAN=1`). Playwright's Linux WebKit runs WebRTC through libwebrtc with BoringSSL linked in, and its library carries a compiled-in root list (GlobalSign, DigiCert, Baltimore, COMODO, Go Daddy, Starfield, USERTrust names; no ISRG/Let's Encrypt), matching [libwebrtc's `rtc_base/ssl_roots.h`](https://webrtc.googlesource.com/src/+/main/rtc_base/ssl_roots.h) (checked 2026-10-31). **Inference:** its TURN/TLS trusts only that list, so no locally installed root can be tested; whether it accepts a publicly issued certificate depends on that list (a Let's Encrypt chain would likely fail). Safari on Apple platforms uses a different stack and is not covered. WebKit relays over TURN/UDP (below) |
| WebKit 26.5 behind router A with TURN/UDP | `webkit@turn-udp:chromium:connect,drop` | Relayed; drop: media 1.0 s, Live 3.1 to 3.6 s |
| **WebKit 26.5 behind router A with ICE/TCP** (UDP blocked, no TLS) | `webkit@ice-tcp:chromium:connect,drop` | See [WebKit rows, 2026-10-31 (later)](#webkit-rows-2026-10-31-later) |
| **Screen publication in Firefox** | `firefox:chromium:connect,screen` | Ada shared her real X screen through the app's button; Jonas received 1920×1080 at 15.0 fps, 2.4 Mbit/s (Firefox's own "You are sharing your entire screen" bar is visible in the received frame) |
| **Screen publication in WebKit** (superseded 2026-10-31, below) | `webkit@turn-udp:chromium:connect,screen` | First observed as unattainable: headless WebKit rejects `getDisplayMedia` (`NotAllowedError`), and under Xvfb the call never settled. The later finding: headed, WebKit was waiting for its own prompt, not for a desktop portal. See [WebKit rows, 2026-10-31 (later)](#webkit-rows-2026-10-31-later) |
| **Media-path loss on phone rows** | `chromium+pixel7:chromium:connect,drop` (Android Chrome emulation, TURN/TLS), `webkit+iphone13@turn-udp:chromium:connect,drop` (iPhone emulation, TURN/UDP) | 15 s cut of every path through router A: media back by itself in 1.0 to 1.8 s (Pixel 7) and 1.0 to 2.0 s (iPhone 13); the phone strip shows Live again (its status word is for assistive technology only on a phone) |
| iPad (WebKit) on the open network | `chromium:webkit+ipad:connect,access` | Joined in 3.1 s; access removal closed its connections in 0.14 to 0.15 s; issued and refreshed tokens refused |

### Operations and access (AC-1, AC-4)

- **SFU update and rollback** (`sfu-update`): with a call in progress the SFU was recreated on the candidate
  `livekit/livekit-server:v1.13.11` (digest `25cd902d…`), then rolled back to the pinned v1.13.7 digest, as the
  [Compose deployment](#compose-deployment) section describes. Each step (two runs): Live again after 20.0 to 20.2 s (the app
  rejoins a new room), microphones off as designed, audio 0.5 s after the person turned it on. The Flux API image
  is updated and rolled back by [docs/operations/upgrade.md](../operations/upgrade.md) and its own check; here an
  API restart left media flowing (1.0 s) and both bars Live in 3.3 s.
- **Refreshed-token replay**: the driver keeps every JWT the SFU sends over the signalling WebSocket (LiveKit's
  refresh). In every `access` run (Chromium, Firefox, WebKit, iPad) a refreshed token for the same room with a later
  expiry was captured; after access was removed both the issued and the refreshed token were refused at the public
  gate (`/media/rtc/validate` 401, WebSocket refused).
- **A call with workspace AI off** (`ai-off`): Ada turned AI off for the workspace (`PUT …/ai-policy`, state
  `blocked`, version 2) before the call. The call joined over TURN/TLS, audio flowed both ways, recovered from the
  drop, and the session's participants were the two people only.

## Smooth motion, a larger camera and WebKit (#63, 2026-10-31, later)

Founder decision of 2026-10-31: finish the rest of #63 before the release. Product details are agent decisions
within Prostota, recorded in [live collaboration §7](../product/live-collaboration.md#7-quality-that-can-be-checked).

### Smooth motion (AC-2 motion profile)

While sharing, the sharing line under the strip ("You are sharing your screen…") offers **Sharp text · Smooth
motion** (a radio group; arrow keys move it; the choice is remembered for the next share on that browser; since C-79,
2026-12-08, it is in ⋯ under "Share a window or screen"). Sharp text
is unchanged: up to 2560×1440, 15 fps, 3.5 Mbit/s, one layer that keeps its resolution. Smooth motion captures up to
1920×1080 at 60 fps with `contentHint: motion` and sends **one layer** at up to **10 Mbit/s** that keeps its frame
rate (`maintain-framerate`). Switching publishes the same capture again (no new picker, the receiver's stage keeps the
screen in place; the UI test checks that no second `getDisplayMedia` call happens).

How the settings were chosen, all in `check_public_sim.sh` with the presenter behind router A (TURN/TLS), Chromium
151, its real X screen showing a scrolling SMPTE pattern drawn at a true 60 fps (`screen-source gst:…`; the earlier
ffplay source drew about 30 fps on Xvfb, so no capture could exceed that):

| Smooth motion variant (calibration run) | Captured at the sender | Received (fitted stage, 1440×900) |
| --- | --- | --- |
| Three simulcast layers 640×360 at 15, 1280×720 at 30, 1920×1080 at 60; 6 Mbit/s (`cal5`) | 1920×1080 at 59 to 60 fps | 720p layer at 22 fps; at 1:1 the 1080p layer at **10.4 to 12.2 fps** |
| Two layers 640×360 at 15, 1920×1080 at 60 (`cal6`) | 1920×1080 at 59 to 60 fps | 1080p at **12.5 to 12.7 fps** |
| One layer, 6 Mbit/s (`cal7`) | 1920×1080 at 60 fps | **1280×720 at 59.6 to 59.7 fps**, sender limited by `bandwidth` at the 6 Mbit/s cap |
| One layer, 10 Mbit/s (`cal8`, `full1`; shipped) | 1920×1080 at 59 to 60 fps | **1280×720 at 59.4 to 59.7 fps**, 9.9 Mbit/s, latency estimate ≤ 2 ms, no freeze (two and four people) |
| Sharp text on the same scrolling content (`cal5`) | 1920×1080 at 15 fps | 1920×1080 at 2.6 to 4.3 fps |

A loopback probe outside the app (same image and source, no SFU) encoded one VP8 1080p layer at 59.4 fps; with
three simulcast layers the source itself fell to 15 fps. **Inference:** Chromium's software VP8 encoder handles
simulcast layers far more slowly than one layer, so simulcast would cost Smooth motion its purpose on machines
without a hardware encoder. **Not met:** 1920×1080 *and* 60 fps together at the receiver for a frame that moves
everywhere; at 10 Mbit/s the encoder keeps 60 fps and lowers the resolution to 1280×720 (its own choice under
`maintain-framerate`). The loopback probe reached 1920×1080 at 59 fps at 6 Mbit/s without an SFU, so the size the
encoder picks depends on its rate control in the call, not only on the cap; a real desktop with a hardware encoder
was not available. The thresholds gate what was measured: ≥ 720 rows and ≥ 45 fps.

Cost: one 1080p60 layer has no smaller layer for a weak receiver. With four people and Smooth motion, Tom on
400 kbit/s received 1.6 to 8.5 kbit/s of speech, 84 to 98 % concealed (`cal7`, `cal8`, `full1`); with Sharp text the same
window gave him 8 to 18 kbit/s, 68 to 86 % concealed (`cal4` to `cal8`; the 30 October figure "up to 29 %" did not
recur). The other three people were untouched in both modes (no concealment, clean frame rates). LiveKit's
`congestion_control.allow_pause: true` was tried (`cal8`) and did not change this, so it was not kept. Sharp text
stays the default; Smooth motion is the presenter's explicit choice for a demo.

### A larger camera (AC-2 camera profile)

Cameras capture up to 1920×1080 at 30 fps with LiveKit's default simulcast (320×180, 640×360, 1920×1080) and
`balanced` degradation. In the call view (C-87, #1707) a camera is a tile of Grid or Speaker, and Pin (for the one who
pins, nothing is sent) makes one person the big tile; during a screen share the people stay a side column (screens are
primary, #59). Automatic quality asks for the layer the element shows, so the 1080p layer is sent only while someone
shows a camera big (dynacast).

Measured (`camera-large` window, seven calibration runs `cal2` to `cal8` and the enforced run `full1`, two and four people): Ada received Jonas's
camera at **1920×1080, 29.7 to 30.1 fps**, 2.9 to 3.0 Mbit/s, no freeze, no loss; as a tile the same camera arrives
at 320×180 and 20 fps. Thresholds: ≥ 1080 rows, ≥ 20 fps, ≤ 2 s frozen.

**Enforced run.** `./scripts/check_public_sim.sh` with the default runs and thresholds at `c240a4282` (`full1`,
17 runs, 2026-10-31): 16 passed, including the two-person profiles (67 checks) and the four-person profiles (234
checks) with no failure, Firefox and WebKit screen publication and every Chromium, Firefox, WebKit and phone row.
The one failure was `webkit@ice-tcp:chromium:connect,drop`, fixed below; the default runs it with the drop again.
**After the fix** (`full2`, the 17 default runs plus seven more `webkit@ice-tcp` drop runs, at `cf9c98749`): 23 of
24 passed, every WebKit ICE/TCP drop among them. The four-person profiles failed on a loaded host (load average 10;
clean speech already 1.5 % concealed and 150 ms late, one sender's speech silent for a window, Jonas's camera still
on its 180p layer 6 s after being shown large). Re-run at the same commit (`four2`, two four-person profile runs):
both passed, 234 checks each, no failure.
Run directories (`cal2` … `cal8`, `full1`, `wk1`) are local artifacts of `FLUX_SIM_ARTIFACT_DIR`, not committed.
The UI journey (`./scripts/check_live_ui.sh`, `test_live_sessions.py` test_01) now also switches a shared screen to
Smooth motion and back by click and arrow key (no second `getDisplayMedia`, the receiver keeps decoding) and shows a
camera large and back; it passed. Its test_02 fails at the Quiet step (the More popover stays open after Escape, so
two "Microphone off" buttons match); the same failure was recorded on the branch's base before this change.

### WebKit rows (2026-10-31, later)

| Row | Run | Result |
| --- | --- | --- |
| **WebKit 26.5 behind router A, UDP blocked, ICE/TCP allowed** (no TURN, no TLS) | `webkit@ice-tcp:chromium:connect,drop` (router A also lets TCP/7881 to the media host out) | Joins over local `prflx` **tcp** to the SFU's 203.0.113.20:**7881**. **Fixed defect:** before the fix, WebKit recovered from the 15 s drop in only three of five runs (`cal2`, `full1`, `wk1`); in the others it stayed "Reconnecting…" for the 120 s the driver waited. Cause (diagnosed in `wk3` from the page's peer connections and the SFU log): the resume failed, and because the ICE/TCP connection had been short, LiveKit's TCP fallback (`rtc.allow_tcp_fallback`, default on; [`transportmanager.go`](https://github.com/livekit/livekit/blob/v1.13.7/pkg/rtc/transportmanager.go), read 2026-10-31) set `ICT_TLS` for the participant's next sessions. Every full reconnect then got `iceTransportPolicy: relay` with only `turns:` servers, which WebKit on Linux cannot use, so ICE never started (no candidate reached the SFU; the client gave up every 15 s). Fix: `allow_tcp_fallback: false` in the Compose live layers, so a reconnect gathers every path again; a browser that needs TURN/TLS still finds it through ICE. After the fix: **8 of 8** drop recoveries, media back by itself in 1.5 to 2.6 s (`full2`). Chromium and Firefox drops, the SFU restart, update and rollback and the API restart passed in the same run |
| **WebKit over TURN/TLS** | — | Still **unattainable in software here**: libwebrtc's compiled-in TURN/TLS roots ([`rtc_base/ssl_roots.h`](https://webrtc.googlesource.com/src/+/main/rtc_base/ssl_roots.h), checked 2026-10-31) cannot include a local CA. LiveKit's own TURN offers only `turns:` over TCP (TLS) and `turn:` over UDP, so plain TURN over TCP is not a path a Flux deployment offers. Safari on Apple platforms uses its own TLS stack and was not tested |
| **Screen publication in WebKit** | `webkit@turn-udp:chromium:connect,screen` | **Met, simulated (mock source).** Headed on the client's X display, WebKit 26.5 shows its own info bar "UserMedia request — Allow access to display device?" with No and Yes; `allow-display` presses Yes as the person would (xdotool). WebKit then shares Playwright's mock screen source ("Mock screen device 1", 1920×1080, `displaySurface: monitor`), not the X display, so the path through the app's button, WebKit's encoder, the SFU and a Chromium receiver is real but the picture is synthetic. Jonas received **1920×1080 at 9.5 fps**, 587 kbit/s (`cal4`, Sharp text). The desktop portal was not involved: a probe with a stub `org.freedesktop.portal.ScreenCast` service on D-Bus and PipeWire saw no ScreenCast call. The earlier "never settles" was this unanswered prompt |

## 1440p code/text profile (#63 AC-2, 2026-10-31)

Founder decision of 2026-10-31: close the code/text row before the release. Phase `text` of
`check_public_sim.sh` ([`textprofile.py`](../../docker/public-sim/textprofile.py),
[`textcorpus.py`](../../docker/public-sim/textcorpus.py)).

**Profile.** Ada's computer (behind router A, TURN/TLS) runs its X display at 2560×1440 and shows an `xterm` over
all of it: known code text (two statements per line, 131 to 193 characters, every line numbered), Liberation Mono
10.5 pt at 96 dpi, **14 px**, light on dark. She shares it through the app's button in **Sharp text** (checked in the
UI). Each receiver opens her screen and presses **1:1**. With four people Mia shares a second, moving 1920×1080 screen
at the same time and Jonas and Tom both watch Ada's text.

- *Static:* one screen of text. At each receiver the decoded `<video>` frame is drawn to a canvas at its natural size
  5, 10 and 20 s after the share started, and compared with a grab of Ada's display: **SSIM** (8×8 blocks, luma) over
  the text area, and **OCR** (tesseract 5, `--psm 6`, the crop of 40 lines inverted and doubled) of both, each read
  line matched to its known source line by its number and scored with a character similarity ratio. A line with a
  ratio ≥ 0.95 is a "good line".
- *Scrolling:* the terminal prints 20 lines a second (a fast log or `tail -f`). `getStats()` over 15 s gives the
  received size, frame rate, freezes and loss; five decoded frames per receiver are OCR-scored, with five source
  grabs as the reference.

**Sharp text encoding: unchanged (3.5 Mbit/s, `contentHint: detail`).** At it scrolling text arrives at 2560×1440
and 14.7 to 14.9 fps, at the bitrate cap, with sampled frames that read a little below the source (OCR medians 0.935
to 0.96, worst frame 0.74; `txt2`). Raising it to 8 Mbit/s with `contentHint: text` was measured (`txt3`, `txt4`,
`full3`): scrolling used 6.7 to 7.2 Mbit/s, typical frames read like the source (0.98) and every text gate passed,
but the one weak receiver of four (400 kbit/s) then got 1 to 3.6 kbit/s of speech instead of the gated 10 (the
screen it cannot carry is a single layer the SFU keeps sending). 5 Mbit/s still gave him 9.1 kbit/s, and LiveKit's
`congestion_control` with `allow_pause` and `use_send_side_bwe` paused his video but did not bring his speech back
(5.5 to 6 kbit/s, 86 to 93 % concealed; `bwe1`). Since 15 fps is reached at 3.5 Mbit/s, the encoding stays as it
was and the faster one is a recorded option, not shipped. Static text needs about 1 Mbit/s either way.

**Calibration** (`FLUX_SIM_CALIBRATE=1`, record only; host load average 8 to 15). The thresholds below were set from
the 8 Mbit/s runs (`txt3` run 2 and `txt4`: five runs, two and four people, eight receiver measurements), the
final sampling (static at 5, 10 and 20 s); the 3.5 Mbit/s runs (`txt2`, three runs) are in the last column. The
encoding then returned to 3.5 Mbit/s; the thresholds were not changed for it:

| Measure | Observed at 8 Mbit/s (thresholds set from these) | Source reference | Observed at 3.5 Mbit/s (`txt2`) |
| --- | --- | --- | --- |
| Scrolling: received size and frame rate | 2560×1440, **14.5 to 15.2 fps** (capture 15 fps), freezes ≤ 0.3 s, no loss, latency estimate 55 to 102 ms | — | 2560×1440, 14.7 to 14.9 fps, freezes ≤ 0.84 s, no loss |
| Scrolling: OCR per sampled frame | mean ratio 0.79 to 0.98; median of a receiver's three samples 0.936 to 0.981; good lines 0 to 41 (one soft frame read 0; medians 37 to 41) | 0.979 to 0.985, 38 to 41 good lines | 0.74 to 0.98; medians 0.935 to 0.959; good-line medians 38 to 39 |
| Static at 20 s | SSIM 0.974 to 0.984; OCR 0.983 to 0.984, 39 to 40 good lines | 0.983, 40 good lines | not sampled at 20 s (one early frame: SSIM 0.92 to 0.96) |
| Static at 10 s (recorded) | SSIM 0.912 to 0.962; OCR 0.92 to 0.98 | | |
| Static at 5 s (recorded) | SSIM 0.867 to 0.957; OCR 0.62 to 0.97 (the first frames after the share are soft) | | |

**Thresholds, set before the enforced run, with the reason for each** (`textprofile.THRESHOLDS`):

| Gate | Value | Why |
| --- | --- | --- |
| Decoded width, static and scrolling | 2560 | 1:1 text needs every source pixel; Sharp text keeps its resolution, so a smaller frame is a regression |
| Scrolling frame rate | ≥ 13.5 fps | AC-2 asks 15 to 30 fps; the app captures at 15. Observed 14.5 to 15.2; 13.5 leaves 1 fps for a 15 s window's counting and a loaded host, and still fails a real drop (the 3.5 Mbit/s cap never fell below 14.7, so the frame rate alone did not catch blur; OCR does) |
| Scrolling freezes, loss | ≤ 2 s per 15 s, ≤ 1 % | As the other profiles; observed ≤ 0.3 s, 0 % |
| Scrolling OCR, median of five frames | ≥ the sources' worst ratio − 0.07 | Readability while scrolling: the typical frame must read almost like the source. Observed medians 0.936 to 0.981 against a source worst of 0.979, so the gate (about 0.91) sits 0.027 below the lowest observation. It does not separate the old 3.5 Mbit/s encoding (medians 0.935 to 0.96 in `txt2`): what 8 Mbit/s improved is the typical frame (0.98 instead of 0.94 to 0.96) and the worst one (0.79 instead of 0.74), not a pass/fail line |
| Scrolling OCR, worst frame | ≥ 0.70 | One soft frame among fifteen a second is tolerable, an unreadable stream is not. Observed worst 0.79 |
| Scrolling good lines, median | ≥ 0.8 × the sources' fewest | Observed medians ≥ 37 of 38 to 41 |
| Static at 20 s: SSIM over the text | ≥ 0.95 | Observed 0.974 to 0.984; 0.95 is where 2× zoomed glyphs still look like the source in the inspected frames, and the 10 s frames below it were visibly soft |
| Static at 20 s: OCR | ≥ source − 0.02, good lines ≥ 0.95 × source | Observed equal to the source (0.983, 39 to 40 of 40) |

Time to a clear frame is recorded, not gated: 5 s after sharing, static text can be unreadable (OCR 0.62), at 10 s
it mostly reads (0.92 to 0.98), at 20 s it equals the source. The thresholds were written after inspecting the
decoded and source PNGs (kept with each run's artifacts); they are gates for this simulation, not promises for other
networks or devices. A separate reviewer checks them.

**Enforced run** (`full4`, at `54ccea89d`, 2026-10-31: the default runs, which now include
`chromium:chromium:connect,text` and `chromium:chromium:connect,four,text`): both text runs passed (11 and 22 checks,
no failure). Scrolling: 2560×1440 at 14.9 fps at all three receivers, no loss, freezes ≤ 0.29 s, 3.45 to 3.49 Mbit/s;
OCR medians 0.932 to 0.960 against sources of 0.968 to 0.985, worst frames 0.741 and 0.770. Static at 20 s: SSIM
0.975 to 0.982, OCR 0.983, 40 of 40 lines (5 s: 0.62 to 0.93; 10 s: 0.92 to 0.98). 18 of 19 runs passed; the
four-person profiles failed one gate unrelated to text, "weak: Tom still receives speech kbps" at 9.9 against 10
(the liveness check that the review marked narrow; Sharp text is unchanged from main). Re-run at the same commit
(`four3`, two four-person profile runs): both passed, 234 checks each.

## #63 acceptance table (2026-10-31)

Status of each part of [#63](https://github.com/ColdPhase/flux/issues/63)'s criteria. "Simulated" means met on
`check_public_sim.sh` under the founder direction above, not on a rented host. "Unattainable in software here"
names an engine limit observed in Docker with its source. Founder decision of 2026-10-31: finish the rest of #63
before the release; rows that software cannot reach here are closed as unattainable with dated sources. Updated
later on 2026-10-31 (smooth motion, larger camera, WebKit, k3s dropped).

| Criterion | Part | Status | Evidence, or what remains (unblock) |
| --- | --- | --- | --- |
| AC-1 | DNS, TLS, public address, NAT, TURN on 443 and 3478, UDP-blocked fallback | **Met, simulated** | [Simulated public host](#simulated-public-host-63-2026-10-30). Not covered: ACME issuance, a Docker port-forwarded SFU, carrier-grade NAT |
| AC-1 | Explicit ports, firewall and proxy behaviour, secret handling | **Met** | [Compose deployment](#compose-deployment); the simulation uses only those ports; keys stay in the environment |
| AC-1 | k3s topology | **Dropped (founder decision, 2026-10-31)** | Kubernetes (k3s, Helm) is not supported yet; Docker Compose is the only supported install. The chart values, render check and k3s evidence were removed |
| AC-1 | Pinned versions, health, metrics, room limit | **Met** | Digest-pinned LiveKit 1.13.7 and `livekit-client` 2.17.2; health probe; `/metrics` inside; 16-participant configured ceiling (a setting, not a measured capacity) |
| AC-1 | Restart, update, rollback | **Met, simulated** | SFU restart and SFU update to v1.13.11 then rollback to the pinned digest during a call: Live again in 20.0 to 20.2 s each, devices off; API restart: media unbroken, Live in 3.3 s. [Operations](#operations-and-access-ac-1-ac-4) |
| AC-1 | CPU, memory, egress | **Met, simulated** | Per measured window in `resources-summary.json`: SFU 7.8 % CPU, 83 MB, 9.1 Mbit/s egress with four people and two shares. Local containers, not a capacity |
| AC-1 | Recording, egress and external inference off | **Met, simulated** | No egress, ingress or agent service in the stack; only the people in the session |
| AC-2 | Reproducible profiles with measured results | **Met, simulated** | [Measured profiles](#measured-profiles-and-calibrated-thresholds-ac-2): speech, camera, motion, two shares, 1:1, loss and jitter, one weak receiver |
| AC-2 | Code/text 14-16 px at 2560×1440, 15-30 fps, scrolling | **Met, simulated** | [1440p code/text profile](#1440p-codetext-profile-63-ac-2-2026-10-31): 14 px Liberation Mono on a real 2560×1440 X screen shared as Sharp text over TURN/TLS, two and four people, 1:1. Enforced run `full4`: scrolling received at 2560×1440 and 14.9 fps, OCR median 0.93 to 0.96 against a source of 0.97 to 0.99; static text at 20 s SSIM 0.975 to 0.982 and OCR equal to the source. Thresholds set and reasoned before that run, from calibration. Recorded, not gated: the first 5 to 10 s of a share are soft (time to a clear frame) |
| AC-2 | Motion 1080p60, camera 1080p30, continuous speech | **Met, simulated, with a recorded limit** | Speech met. **Camera:** shown large, 1920×1080 at 29.7 to 30.1 fps received ([larger camera](#a-larger-camera-ac-2-camera-profile)). **Motion:** Smooth motion captures 1920×1080 at 60 fps and delivers **59.5 to 59.7 fps at 1280×720** at its 10 Mbit/s cap for a frame that moves everywhere ([smooth motion](#smooth-motion-ac-2-motion-profile)); 1080p *and* 60 fps together at the receiver was not reached with Chromium's software encoder in Docker (target is "up to") |
| AC-2 | Two then four participants, two screens | **Met, simulated** | Two, then four people with two simultaneous real screen shares, enforced thresholds |
| AC-2 | Weak receiver, loss, jitter, UDP-blocked TURN | **Measured, simulated; quality limits recorded** | Gates pass. Recorded limits: a TCP relay under loss gives a 1 to 3 fps screen and late audio; a 400 kbit/s receiver of a one-layer screen loses the screen and most of its speech (Sharp text 68 to 86 % concealed, Smooth motion 84 to 98 %), while the other people are untouched. Simulcast screen layers were measured and rejected (they cut Smooth motion to 10 to 13 fps); LiveKit's `allow_pause` did not help |
| AC-2 | Calibrated pass/fail thresholds, peer-recorded | **Calibrated and enforced; independently reviewed 2026-10-31** | Recalibrated on 2026-10-31 (calibration runs `cal2` to `cal8` and the enforced default run below) and enforced (`profiles.THRESHOLDS`). The [review](https://github.com/ColdPhase/flux/issues/63#issuecomment-6546818488) found no P1 and two P2s (the code/text row above; the weak-receiver speech gate, which is a liveness check, not shown outside every observation, and not a claim of intelligibility). Both are corrected in this document by the reviewer; the corrected wording is not reviewed again. The thresholds cover the simulation's profiles, not code/text at 1440p |
| AC-3 | Chromium, Firefox, WebKit desktop rows | **Met, simulated; WebKit TURN/TLS unattainable in software here** | Chromium and Firefox over TURN/TLS. WebKit relays over TURN/UDP and connects over ICE/TCP with UDP blocked ([WebKit rows](#webkit-rows-2026-10-31-later)); its ICE/TCP drop recovery is fixed (8 of 8 after `allow_tcp_fallback: false`). **WebKit over TURN/TLS: unattainable in software here** (libwebrtc's compiled-in roots, [`ssl_roots.h`](https://webrtc.googlesource.com/src/+/main/rtc_base/ssl_roots.h), checked 2026-10-31; `unknown certificate authority`). Engines run on Linux; Windows, macOS and Fedora/Wayland are engine rows, not those systems |
| AC-3 | Emulated Android, iPhone, iPad rows: viewports, touch, fake media, visibility, rotation, device change, update, rejoin | **Met (emulated)** | [Platform rows](#emulated-platform-rows) and [device change, update and rejoin](#device-change-update-reload-and-rejoin-on-the-platform-rows-63-ac-3-2026-10-30); physical devices optional (#266) |
| AC-3 | Network loss and recovery of the media path | **Met, simulated** | Desktop engines (30 October) and now phone rows: Pixel 7 over TURN/TLS and iPhone 13 over TURN/UDP back in 1.0 to 2.0 s after a 15 s cut |
| AC-3 | Denied or revoked permissions, no silent reactivation | **Met** | Camera denial on the platform rows; after an SFU restart or update the app rejoined with devices off |
| AC-3 | Screen publication outside Chromium, system or tab audio | **Met, simulated** | Firefox: real X screen, 1920×1080 at 15 fps received. **WebKit:** through its own permission prompt (answered Yes), Playwright's mock screen source, 1920×1080 at 9.5 fps received ([WebKit rows](#webkit-rows-2026-10-31-later)). System or tab audio is not offered: the app requests none (`audio: false`), a recorded product scope, not a gap |
| AC-4 | Outsider non-discovery, active access removal, issued-token replay | **Met, simulated** | 404 for a workspace member without the project; removal closes the connections in 0.07 to 0.15 s on all three engines; issued token refused at the public gate |
| AC-4 | Refreshed-token reconnect | **Met, simulated** | SFU-refreshed token (same room, later expiry) captured from the signalling socket and refused after removal, in Chromium, Firefox and WebKit |
| AC-4 | Encryption boundary, key distribution, downgrade | **Met** | [live-media-encryption.md](live-media-encryption.md): DTLS-SRTP to the SFU, not end-to-end |
| AC-4 | AI receives no media by default; human calls with AI off | **Met, simulated** | No agent or processor in the room or stack; a call with workspace AI blocked joined, carried audio and recovered |
| AC-4 | One release-candidate commit with the real journey and independent reviews | **Open** | Unblock: an independent review of this change and the release-candidate pass |

Left on #63: the release-candidate pass (AC-4's last row, part of the release's integrated acceptance on #249) and
a separate reviewer's check of the 1440p text thresholds. Everything else is met, simulated, dropped by founder
decision (k3s) or recorded as unattainable in software here with a dated source (WebKit TURN/TLS; 1080p and 60 fps
together at the receiver with a software encoder).

## Pointer reachability and camera state on phone and tablet (#63; 2026-10-10)

Two stacking faults put conversation content over live controls on phone and tablet widths:

- The screen stage (`.lv-stage`) was at z-index 5, under the open thread sheet (`.thread--sheet`, `--z-panel`). "Back to work" could not be clicked on a 390 px phone (a thread message on top) or an iPad (`div.thread__head` on top). In the four-person test at desktop width, a wiki frame's Download button covered it.
- The strip (`.lv-bar`, z-index 2) formed its own stacking context, so the session popover inside it stayed below the thread sheet. On an iPad the camera control was under `div.thread__in`.

The fix in [live.css](../../app/apps/web/src/live/live.css) uses the existing layer tokens: the stage is `--z-scrim` (30) and the strip `--z-overlay` (40). The popover now paints above the thread sheet and the stage, and still below portalled overlays, which share the layer but come later in the DOM. Strip tooltips (`data-tip`) are inside that stacking context, so they now paint above the stage too; this follows from the stacking rules and was not tested separately. The [final design](../design/final/README.md) does not define z-token semantics.

[`test_live_reachability.py`](../../app/tests/ui/test_live_reachability.py) runs with `FLUX_LIVE_UI_PATTERN=test_live_reachability.py ./scripts/check_live_ui.sh`. Each control gets `elementFromPoint` at its centre and then a real click or tap. On unmodified main three cases fail with the covering elements above. With the fix all four pass, including the phone sheet painting above the strip. On unmodified main the same suite's `test_live_sessions` `test_02` and `test_03` fail on this interception; with the fix both pass.

**WebKit camera state (iPad, gen 7 emulation).** After a tap the strip reads "Camera on", while the instance-level `getUserMedia` hook in the test instrumentation records 0 calls. A probe on `MediaDevices.prototype.getUserMedia` records 1. The host's `video.lv-cam__video` decodes kai's camera at 1280×720. So a capture request reached the browser, and "on" is backed by a published track that the host decodes; this is not a product defect. The WebKit call reaches the prototype without going through the instance's own-property hook. The mechanism is not established. The instrumented track list (`window.__live.tracks`) therefore cannot see WebKit captures. The platform rows in the section above observe WebKit camera and microphone calls through `PROTOTYPE_INSTRUMENT` in `test_live_platforms.py`; this section's reachability suite still uses the instance hook only.

**Known and unrelated:** `test_live_sessions` `test_01_two_people_blocker_join_show_screen_result_leave` fails at line 365, waiting for the Map sketch link "Why are night frames black". It fails the same way on unmodified main and with the fix. It was not investigated here.

**Unverified here:** physical devices, real networks and NAT, Firefox rows, WebKit microphone capture, system audio, and Windows, macOS and Wayland desktop rows.

## What a camera background costs the device (#1708, 2026-12-09)

Decision [C-86](../product/decisions.md): Blur and two pictures are made on the device by `@livekit/track-processors` 0.9.0 (MediaPipe
selfie segmentation, WebGL drawing); since [C-92](../product/decisions.md) ([#1742](https://github.com/ColdPhase/flux/issues/1742)) by Flux's
own processor in a worker, measured in [the section below](#off-the-main-thread-1742-c-92-2026-12-10). The cost is measured by `app/tests/ui/call_background_cost.py` (Chromium) and
`call_background_cost_webkit.py` (WebKit at an iPhone 13 viewport). They are not part of the default suites; run them with
`.worktrees/_coord/test.sh <pushed-SHA> live chromium call_background_cost call_background_cost_webkit`.

**Method.** One person joins a call with the camera on, and another, on a computer, receives it and looks at the camera on the stage, so
the sender really encodes its largest layer. For each CPU slowdown (Chromium `Emulation.setCPUThrottlingRate` 1x, 4x, 6x), each capture
size (640x360 and 1280x720, applied to the camera's own track before the processor starts) and each choice (None, Blur, Sand), the harness
chooses it through the Camera choice, waits for the first processed frame and 3 seconds, then watches 10 seconds and records the frames a
second the sender encodes (`outbound-rtp` `framesEncoded`, the largest layer), the milliseconds a processed frame takes (Flux's own
diagnostics row "Background: ...", median and p95 of the last 60 frames), the main-thread long tasks (`PerformanceObserver` `longtask`,
over 50 ms), the renderer processes' CPU time as a share of one core (`SystemInfo.getProcessInfo`), and the WebGL renderer string.

**Budget** (the issue): Blur at 4x and 640x360 sends at least 15 frames a second, with p95 at most 50 ms a frame and no main-thread long
task. **It is missed.** Two Chromium runs on this host (fake camera at 20 frames a second; no GPU, so WebGL and the model run in
SwiftShader software; other agents' suites were running on the same host, which is why the two runs differ):

| Chromium, Blur, 4x, 640x360 | frames a second sent | frame median / p95 | long tasks in 10 s (longest) | renderer CPU |
| --- | --- | --- | --- | --- |
| run of f86fbec74 | 13.5 | 63 / 76 ms | 139 (118 ms) | 0.88 core |
| run of e2ffaa7c5 | 15.0 | 66 / 90 ms | 154 (95 ms) | 0.88 core |

The whole table of the second run (frames a second sent; frame median/p95 in ms; long tasks; renderer CPU as a share of one core), and
in brackets the first run's frames a second and p95:

| Slowdown | Capture | None | Blur | Sand |
| --- | --- | --- | --- | --- |
| 1x | 640x360 | 20.0 fps; 0 long tasks; 0.05 | 20.0 fps (17.7); 46/50 ms (72/138); 16 long tasks; 0.17 | 20.0 fps (15.7); 45/48 ms (57/67); 9 long tasks; 0.15 |
| 1x | 1280x720 | 20.0 fps; 0; 0.06 | 16.6 fps (10.3); 68/72 ms (91/109); 171; 0.36 | 16.4 fps (11.8); 69/76 ms (90/107); 168; 0.37 |
| 4x | 640x360 | 20.1 fps; 0; 0.84 | **15.0 fps (13.5); 66/90 ms (63/76); 154; 0.88** | 19.3 fps (18.0); 56/62 ms (62/74); 121; 0.90 |
| 4x | 1280x720 | 20.0 fps; 0; 0.82 | 9.0 fps (4.9); 145/165 ms (215/264); 94; 1.02 | 7.8 fps (6.9); 152/176 ms (188/220); 83; 1.03 |
| 6x | 640x360 | 20.0 fps; 0; 0.92 | 17.7 fps (11.0); 65/74 ms (92/115); 174; 0.99 | 15.7 fps (14.4); 94/121 ms (74/91); 158; 0.97 |
| 6x | 1280x720 | 20.0 fps; 0; 0.93 | 5.9 fps (5.7); 221/242 ms (223/264); 64; 1.10 | 6.1 fps (5.4); 217/234 ms (249/301); 66; 1.10 |

What the numbers say, and what they do not:

* A background is done on the page's main thread (the library's frame loop; its WebGL work and the model call are there). At 4x it
  misses the frame-time budget by 40 to 80 percent and produces long tasks every frame, at both capture sizes; at 1x and 640x360 it is
  inside the budget in the quiet run and not in the busy one. The renderer is near one full core at 4x and above whatever is chosen
  (the throttle itself), so the CPU column compares choices only at the same slowdown.
* The processed size matters more than the picture: 1280x720 costs about 2.5 times 640x360 at the same slowdown; Sand costs about what
  Blur costs. Flux today captures the camera at 1920x1080 (`CAMERA_CAPTURE`), so a background is made from a larger picture than any
  row measured here; the 1080p row was not measured.
* None costs nothing (no processor, no long tasks). Leaving the background at None is the default.
* Not measured: a real GPU (this host has none; SwiftShader makes the WebGL work slower than on a phone or laptop GPU, so the figures are
  likely pessimistic for the drawing and unknown for the model), a real phone CPU (CPU throttling is a multiplier on this host, not a
  phone), battery and heat.
* The device is already told: when the processed frames take too long, the Camera choice says "This device is too slow for a
  background: your video may stutter." (`slow` in `CameraSnapshot`, measured by the same frame times).

**Proposed fix (not implemented; the budget is not closed).** In order of effort: (1) segment every second frame and reuse the mask for
the next (a `VideoTransformer` subclass of the library's `BackgroundTransformer`; the model is the larger share of a frame), which halves
the model's cost at the price of a mask one frame old; (2) capture the processed camera at 640x360 while a background is on (the table's cost is
mostly the source's size; it is a quality trade-off that needs the founder's eye on a real camera, so it is not done here); (3) move the
processor into a dedicated worker with its own `OffscreenCanvas` and `MediaStreamTrackProcessor` (Chromium has them in a worker), which
removes the long tasks from the page entirely and is the only fix that meets "no main-thread long task". The third is a new piece of
work; it should become its own issue, with these two runs as its baseline and a real-GPU run as the first step. (It became #1742 and is
done: [Off the main thread](#off-the-main-thread-1742-c-92-2026-12-10) below.)

**WebKit (Playwright's WebKit at an iPhone 13 viewport, 2026-12-09, `4b234f09` and later).** The engine's mock camera is captured at
2560x1440 and sent at 1920x1080 and 10 frames a second with no background. Choosing Blur does not start the processor here: the page's
console says "failed to play processor element, retrying" (the library's canvas fallback plays a hidden video element; WebKit has no
`MediaStreamTrackProcessor`), and the Camera choice answers with its one sentence, "This browser can’t change the background.", while the
camera goes on as it is. That is the designed answer and it is verified; whether a real iPhone's Safari starts the processor, and
what it costs there, is **not verified** (Playwright's Linux WebKit is not iOS Safari; physical devices are optional under #266).

## Weak networks (#1700, C-88, 2026-12-08)

Founder direction (Hubert, 2026-12-08): better sound, delay and speed on a weak internet connection. The measure is
`app/tests/ui/test_live_network.py` (live-only: `scripts/ci_test.sh <ref> live chromium test_live_network`; the release suite
includes it, `docs/agents/evaluation.md`). It is the first call test where one participant has a network of its own. Decision
[C-88](../product/decisions.md); the contract is [live collaboration §7](../product/live-collaboration.md#7-quality-that-can-be-checked).

**Method.** Three real Chromium participants in one call, the media server pinned as everywhere else. Ada speaks and, later, shares a
screen, Nia watches (the strong viewer), Jonas (speaks, has a camera, watches: the weak participant) runs in his own container `net-weak`
([`docker/compose.live.net.test.yaml`](../../docker/compose.live.net.test.yaml), [`net_peer.py`](../../app/tests/ui/net_peer.py)).
A browser's own network emulation does not shape WebRTC media, so his links are shaped with `tc netem` in his container: on the
egress of each link (his uplink) and, through an IFB device, on the ingress (his downlink), netem adds the delay, the jitter and the
random loss and then a token bucket gives the link its rate and a queue of its own of 150 ms (what a router's buffer holds before it
drops; a deeper one is bufferbloat and shows up as delay no codec hides). Ada and Nia are on a clean link and measure what reaches
them. The driver reaches him by a network of its own that is neither impaired nor switched, so a drop of everything and a change of IP
address leave the test in control. Sound is `net_media.speech_wav` (a speech-like signal that never goes silent: a pulse train with
gliding pitch through changing formants, 20 s looped; Chromium's own fake microphone beeps and is silent between, which a concealment
measure cannot use) and the screen is a canvas of scrolling monospace text at 1920×1080 and 15 fps (`net_media.SCREEN_JS`; a headless
browser has no screen to capture; the share goes through the same publish path with the same constraints): every row moves in every
frame, the worst case for a text share. Every half second each participant's `getStats()` is read: concealed samples over total samples
received, packets lost, jitter, the jitter buffer's delay per emitted sample, the selected pair's round-trip time (the estimated
one-way delay is RTT/2 plus the jitter buffer's delay), frames decoded (fps, and the longest stretch with no new frame), sizes, and per
layer what Ada and Jonas send; and what each page shows of the weak-connection state. Each profile is measured after 25 s for the sender,
the media server and the viewers to adapt and then until the weak participant's screen flows again, at most 60 s after the link changed
(a viewer on a big tile starts on the full layer and the media server moves him down only some seconds after his link got worse; the
seconds it took are recorded as `settledAfterS`). `FLUX_NET_CALIBRATE=1` records and enforces nothing; `FLUX_NET_ONLY=a,b` runs only those profiles.

| Profile | Each direction (RTT is split in two; loss and jitter apply each way) |
| --- | --- |
| clean | no impairment; voices and Jonas's camera. `clean-screen`: the same with a screen shared (the strong viewer's reference) |
| a | 1 Mbit/s, RTT 150 ms, 2 % loss; voices and a camera, as the issue has it. `a-screen`: the same link with a screen shared |
| b | 500 kbit/s, RTT 300 ms, 5 % loss, 30 ms jitter (uniform; packets reorder); a screen shared |
| c | 3G-like: 1.6 Mbit/s down and 750 kbit/s up, RTT 300 ms, 1 % loss, 20 ms jitter; a screen shared |
| d | everything lost for 5 s, then the link returns |
| e | the participant's IP address changes under the call (his sockets to the app are reset, as a browser's are) |

The synthetic content is local evidence: no physical device, no real radio network, no real screen, no WebKit. The host was shared with
other agents' suites during every run (load average in the result lines); numbers move with it, and the thresholds are what must hold.

**What changed, and why** (each change was kept only where the measurement moved):

1. **A screen shared as Sharp text is sent in three layers** (`media.ts`, `SCREEN_MODES.text`): the capture at up to 3.5 Mbit/s,
   960×540 at 600 kbit/s and 15 fps, 320×180 at 150 kbit/s and up to 10 fps. Before, one layer of 3.4 Mbit/s filled a weak link: the
   media server had nothing smaller to send (`allow_pause` is off, and pausing would not give a picture anyway), so the weak viewer's
   screen was frozen for the whole minute and its queue took the sound with it. Trials of the base layer on profile b (scrolling text,
   several runs each, the host's load moved the result): 640×360 at 200 kbit/s gave 2.2 to 3.0 fps; 480×270 at 250 kbit/s 2.2 to 4.1 fps
   and up to 23 % of its packets lost (each frame was many packets, and each lost one waited a round trip); 320×180 at 150 kbit/s
   4.6 to 6.5 fps; the same size at 200 kbit/s 3.1 fps and at 100 kbit/s 1.5 fps (the encoder dropped frames); 256×144 at 150 kbit/s
   5.8 fps with a 6 s stretch without a frame. 320×180 at 150 kbit/s stayed.
   **The middle layer is shorter than any big tile.** The media server serves a viewer the lowest layer that is at least as tall as the
   picture his tile asks for (LiveKit's `GetQualityForDimension`), and the client asks for the tile's size in CSS pixels. The first
   head's middle layer, 1280×720, was therefore what a viewer on a good link got for a big tile (916×700 here, any tile up to 720 rows):
   0.9 Mbit/s instead of the capture's 3.5, softer on a retina screen, in 1:1 and zoomed (review of the first head, #1739). At 960×540 a
   tile taller than 540 rows is served the capture, as before the layers existed; a smaller tile, or a viewer the media server cannot
   serve more, gets the middle or the lowest. The sender encodes every layer below the highest one anybody watches (dynacast stops only
   the layers above it), so the top layer shares the sender's processor with the two smaller; at a host load of 6 to 11 it still held
   14.9 fps. **1:1 and the zoom steps are of the screen as it is shared** (the publication's size, `VideoRef.width`), not of the picture
   that arrives: that is a smaller layer while the link is weak, and 1:1 of it would have asked the media server for no more. **And a
   shared screen is asked for by device pixels** (`askByDevicePixels`): LiveKit asks for CSS pixels (a device ratio up to 2 counts as 1), so
   on a display of two device pixels to one, 1:1 is 960×540 CSS pixels for a 1920×1080 screen and the middle layer's 540 rows would be all
   that was asked for. The retina check of the test (`CDP` device ratio 2 on the strong viewer, press 1:1) sees 540 rows without it and
   1080 with it. Cameras stay by CSS pixels: twice the size on every retina display would double the rate of every camera there.
2. **The lowest layer is sent whole, and a viewer whose own link is weak asks for it** (`media.ts`, `flattenLowestScreenLayer`,
   `screenPatience`). On profile b the first head's weak viewer got 2 to 6.3 fps, in two modes: the media server, finding his link small
   (5 % loss makes the estimate small), dropped the temporal layers of the lowest layer (the browser makes three by default, L1T3): the
   viewer decoded a quarter of the frames sent (1.7 and 1.8 fps of 7.3 sent) or half (4.6 of 7.6); and it tried the larger layers again
   and again on a link that could not carry them (17 key frames in 60 s on every layer, because a browser answers a picture request for
   one layer with a key frame of all of them, which cost the strong viewer 4 fps; 70 % of the packets the weak viewer received were
   retransmissions). Now the lowest layer is one temporal layer (L1T1: nothing to drop; `setParameters` on its encoding) and, while your
   own link is weak, `setVideoQuality(LOW)` on the screens you watch (the media server does not try the larger ones). When the link is
   good again the size is the tile's. Measured: 1.7 to 4.6 fps with 2 s stretches before; 6.3, 5.8 and 6.3 fps with at most 0.5 s after.
   While your own connection is weak the screens you watch also **wait 0.8 s for a lost packet** (`RemoteTrack.setPlayoutDelay`, the
   receiver's `playoutDelayHint`): on profile b the viewer lost 4 to 5 % of the packets and the retransmissions arrived after the frame's
   turn. A viewer on a good link is not changed.
3. **The microphone is sent as speech** (LiveKit's 24 kbit/s preset, not the music preset's 48): the sound's share of a weak uplink halves.
   The redundant copy and silence suppression were already on.
4. **The camera is held while your link is weak** (`pauseUpstream`), so the voice has the link. Nothing measured needed more of the
   uplink in these profiles (the camera is 20 to 70 kbit/s); it is the founder's design (the notice says "video paused") and it keeps the
   camera from competing with the voice on a link that cannot carry both.
5. **One measure of a weak link: Flux's own** (`link-quality.ts`, C-88 as amended 2026-12-10). The notice, the signal bars, the held
   camera and the patient, smallest screens all follow it; LiveKit's connection rating is not used. Every 2 s the browser reads the
   packet counters of its own streams (the microphone and camera it sends, with the packets the media server says it lost from its
   receiver report; up to four voices it hears, with the packets received and lost) and the round trip, and judges them over the last
   20 s: **weak** from 4 % lost in either direction or a median round trip of 600 ms, **good again** below 3 % and 450 ms (so a link on
   the edge does not flap), and nothing to judge by (fewer than 400 packets in the window, no stream that moved) says nothing. Profile a
   (2 % each way, 150 ms) is good, profile b (5 %, 300 ms plus its queue; measured 4.4 to 5.1 % and 306 to 347 ms) is weak, and profile c
   (1 %, 294 to 316 ms) is good. A link that a shared screen fills (a, a screen shared: 2.6 % and 150 to 169 ms) is on the edge of the
   first thresholds' 3.5 %: on Actions the first version (weak from 3.5 %, good again below 2 %) turned it weak for half of the minute and,
   with its exit below the link's own 2.6 %, kept it there; the thresholds above are 1.4 points above that loss and 1 point below
   profile b's. A stream that sends nothing keeps the last round trip it measured, so only a stream that moved counts: a held camera's last
   one, from the weak time, held itself weak for as long as the test waited (found by the recovery check, 45 s). The calls' tokens let a
   client publish nothing, so the others learn of it through the server: `POST /api/v1/live-sessions/:id/link` (a yes or a no, repeated
   every 15 s while weak) and the media adapter sets the participant attribute `link` on the caller's own participants, as it does
   `following` (C-87); nothing is stored. LiveKit's own rating was measured and not used: at plain profile b it often rated the connection
   good or excellent, so the first head's test had to raise the loss to 10 % and 25 % to get the notice.
6. **Not changed, by measurement:** recovery (profiles d and e: the client's reconnection was already within 3 s and 5 s) and the ICE
   and TURN settings (TURN over TLS is measured by `check_public_sim.sh`; not repeated here). The jitter buffer cannot be set from
   a page: it only follows the link (see the a-screen row).

**Results** (before → first head of #1738 → this head; Chromium, three participants). **Before** is a calibration run of the full
profiles on the code of the branch's base with the same test files, so only the app code differs (2026-12-09). **First head** is the
head the review of 2026-12-10 measured. **This head** is the range of seven enforced runs of `test_live_network` on the pushed head
(`c0e0e8d69`, the last head with code; the docs-only commit after it changes none: four on the local host, load average 1.2 to 5.6, and three on GitHub Actions runners, `FLUX_TEST_WHERE=ci`); six passed
and one missed the b screen gate (below). The result lines and logs are in the PR. Concealed samples are the share of the received
audio samples that the receiver made up; the delay is RTT/2 plus the jitter buffer's delay per emitted sample.

| Profile | Weak participant hears: concealed samples | Estimated one-way delay (ms) | Ada hears him: concealed samples |
| --- | --- | --- | --- |
| a: 1 Mbit/s, 150 ms RTT, 2 % loss (voices, camera) | 0.1 % → 0 % → 0 to 0.14 % | 115 → 116 → 115 to 126 | 0 % → 0.1 % → 0 to 0.13 % |
| a, a screen shared (recorded, not gated) | 0.6 % → 0.1 % → 0 to 0.61 % | 295 → 285 → 202 to 295 | 0 % → 0 % → 0 to 0.12 % |
| b: 500 kbit/s, 300 ms RTT, 5 % loss, 30 ms jitter, a screen shared | 15 % → 0.2 % → 0.13 to 0.32 % | 379 → 436 → 322 to 426 | 0.1 % → 0.2 % → 0.08 to 0.3 % |
| c: 3G-like, a screen shared | 6.1 % → 0 % → 0 to 0.14 % | 440 → 332 → 279 to 342 | 0 % → 0 % → 0 |

| Profile | Weak viewer: frames per second | Longest stretch without a frame (s) | Layer he gets (rows) | Strong viewer: frames per second | Layer he gets (rows) |
| --- | --- | --- | --- | --- | --- |
| clean, a screen shared (a viewer on a good link) | 15 → 14.7 → 14.7 to 15 | 0 → 0 → 0 | 1080 → 720 → 1080 | 15 → 14.7 → 14.9 to 15 | **1080 → 720 → 1080** |
| a, a screen shared (recorded, not gated) | 0 → 3.5 → 4.9 to 6.1 | 29.5 → 2 → 1.5 to 11 | 1080 → 720 → 180 to 540 | 14.7 → 14.5 → 13.5 to 14.5 | 1080 → 720 → 1080 |
| b | 0 → 6.3 → 5.8 to 6.2 | 59.5 → 1 → 0 to 0.5 in six runs, **3.5 in one** | 1080 → 180 → 180 | 14.6 → 14.7 → 14.7 to 15 | 1080 → 720 → 1080 |
| c (recorded, not gated) | 0 → 7.5 → 5.7 to 6.2 | 29.5 → 0.5 → 0 to 2.5 | 1080 → 180 → 180 to 540 | 14.5 → 14.7 → 14.6 to 15 | 1080 → 720 → 1080 |

The strong viewer of the first head was served the 720-row middle layer at 0.9 Mbit/s on a clean link; on this head he is served the
capture again (1080 rows at 14.9 to 15 fps in every run, the clean call's rate), and a viewer on a display of two device pixels to one
gets the 1080 rows at 1:1 as well (the retina check; it reads 540 rows without `askByDevicePixels`, tried on a build without it).

Before, a weak viewer's screen did not move at all in a, b and c: the one layer of 3.4 Mbit/s did not fit the link and the viewer had
no frame for 30 to 60 s. The sound was already good in a without a screen (the first calibration runs, before the harness settled, read
4 to 8 % concealed in a and b with a screen going; the settled harness reads 0.1 %), and it is b and the profiles with a screen where
the change shows. The a-screen row moves between runs (the weak viewer 0.9 to 6.1 fps and the strong viewer 7.3 to 14.5 fps over eleven runs of the
branch's heads; the weak viewer's longest stretch without a frame up to 11 s on one Actions runner on this head, 1.5 to 4.5 s in the
other six): a 1 Mbit/s link shared by the voices and the layer the media server serves is the edge of what these layers can serve, and it
is not a gate. Recovery (not changed): after the 5 s drop (d) the sound was back at the weak
participant and at Ada within the half second the test samples at (0 s before, 0 s after); after the IP change (e) the weak
participant heard again after 2 s → 1.5 s (0.5 to 2 s on this head) and Ada after 2 s → 2 s (2 to 3.5 s), and the strip said Live again
after 2.5 s (2.5 to 3 s; the bar said "Reconnecting" 0.5 s after the switch), with no action.

**The weak-connection notice** (profile b, enforced runs): with no help (the first head's test raised the loss to 10 % and 25 % until
LiveKit's rating said poor), the line "Your connection is weak — video paused" appeared on Jonas's page, his face in the strip and the
name chip of his tile showed the signal bars on Ada's and Nia's pages, and no tile said "Video paused"; the signal was also in the weak
person's tile name chip on every page that shows tiles. It was on for 82 to 95 % of the minute's samples (the first seconds fill the
measure's window). After the link recovered all of it was gone after 3 to 7 s (the test allows 45 s; the window is about 20 s). Profiles a and c, which are not weak by the measure, showed no line and no signal at all (the test gates it); a with a screen is
on the edge, as said in item 5, and is recorded.
**Found by this test, fixed:** the first version of the measure kept a held camera's last round trip (520 ms, from the weak time) as the
link's, so the notice and the held camera kept each other going for as long as the test waited (45 s); only a stream that moved in the
interval counts now.

**The b screen gate and its variance.** Weak viewer at least 5 fps and no stretch over 2 s without a frame, in b. The first head passed
in some runs and failed in others (2.9 and 3.0 fps with a 2.5 s stretch in the reviewer's two runs, 6.3 in mine), and the counters of the
failing runs say why (`frames` in the b line: frames received, decoded, dropped, key frames, retransmissions, packets, picture requests):
the media server forwarded a quarter or half of the frames the lowest layer carried (1.7 and 1.8 fps of 7.3 sent; 4.6 of 7.6), because
it thinned the layer's temporal layers when the loss made the viewer's link look small, and in one run it kept trying the larger layers
(17 key frames on every layer in 60 s, 70 % of the viewer's packets retransmissions, 1.2 fps). It was not the playout delay, and not a
lack of key frames (0 to 4 in the runs that held 6 fps). The lowest layer is now whole (L1T1) and the weak viewer asks for it (item 2):
on the pushed head the weak viewer's b screen held 5.8 to 6.2 fps in all seven enforced runs, and the longest stretch without a frame was
0 to 0.5 s in six of them. **In the seventh (a local run at a host load of 1.3) it was 3.5 s and the gate missed**, at 6.0 fps: the
counters of that run show one picture request, one key frame decoded, and 23 frames dropped when it came, and the retransmissions were
45 % of the packets (the 30 ms of jitter reorders packets on a 20 ms spacing, and every gap is asked for again); the runs that passed
had no picture request. That is the stall described under Sources and inference below, and it is the variance that is left: **the gate
passed in 6 of 7 enforced runs of the final design, so it does not yet pass reliably** (a frame that is not retransmitted breaks the chain
of the lowest layer's frames until a key frame arrives, about three seconds on a 350 ms link). The gate has been enforced at 5 fps and
2 s throughout; it was not lowered. A viewer on a good link keeps 14.9 to 15 fps
on the whole capture, the clean call's rate (the gate asks 80 % of it), and the clean call itself is gated: 1080 rows at 12 fps or more at
the strong viewer.

**The media server's picture-request handling (#1759, 2026-12-10).** Founder direction (Hubert, 2026-12-10): fix the b stall on the
server side; #1700 stays open until it is measured. **Read** (the source of the pinned `livekit-server` v1.13.11, tag `v1.13.11`:
`pkg/sfu/downtrack.go`, `receiver_base.go`, `buffer/buffer_base.go`, `sequencer.go`; inference from code, not from the binary): a
viewer's picture request (PLI) is forwarded to the sharer only if the last one on that layer is older than `rtc.pli_throttle` (low 500 ms,
mid 1 s, high 1 s); one inside it is dropped, but the viewer's downtrack stops answering his NACKs from then until a key frame goes
out (`FlagStopRTXOnPLI`, set whether or not the request was forwarded), so a dropped request leaves him neither a retransmission nor a
key frame until his browser asks again. Each packet is retransmitted at most three times (`maxAck`); both are constants, there is
no setting for them. **Hypothesis and the one change:** `rtc.pli_throttle.low_quality: 250ms` (the lowest layer only, the one a weak
viewer is served; the middle and top layers keep 1 s) in `docker/compose.live.yaml` and in the test stack's own copy of the LiveKit
configuration (`compose.live.test.yaml`). **Measured:** ten repetitions of profile b in one run with the media server's debug log
(`FLUX_NET_ONLY=b FLUX_NET_REPEAT_B=10`, the default 500 ms): no stall (5.7 to 6.1 fps, at most 0.5 s without a frame), no picture
request from the browser, three forwarded to the sharer in the whole run; the stall did not recur, so it is rarer than one in seven.
**Seven enforced runs of `test_live_network` on the head with the change** (`7661c48e6`; five local, load 1.4 to 6.6, and two on GitHub
Actions): all passed. b: the weak viewer 5.8 to 6.5 fps and at most 0.5 s without a frame (no picture request in any), the strong
viewer 14.9 to 15 fps at 1080 rows; the other profiles' gates (a, c, clean, d, e) held in all seven, so a viewer on a good link and the
sharer paid nothing measurable. Two more Actions runs could not build (the pinned `postgresql-18-pgvector=0.8.7-1.pgdg13+1` is no longer in the apt
repository: `E: Version ... was not found`, in the base image, not in this change).
**What this does not show.** The failing run's counters (one picture request, one key frame, 23 frames dropped, 3.5 s) fit a receiver
that waits about three seconds for a frame that never completes before it asks (libwebrtc's frame wait; an inference, nothing was
measured inside the browser) and then gets the key frame in about half a second, which a 250 ms throttle cannot shorten by more than
0.25 s: the request that was sent was not dropped (a key frame arrived). The change is a bounded precaution for the case where a
request is dropped, not a demonstrated cause. At a failure rate of one in seven, seven passes happen by chance one time in three, and
at the lower rate seen since, more often: **the 7 in a row meet the founder's gate (#1759) but do not prove the stall gone**; the gate keeps running with every
later run of this module, local and Actions. If it recurs, the repair that exists is not in the server's settings (there is none for the
sequencer's retries or the NACK pause): a periodic key frame of the lowest layer from the sharer, or a second temporal layer there, both in
the client and both costing the sharer, decided with the founder.
**Also (#1759):** the call panel's line for a person (`LivePanel.tsx`) now says "weak connection" from `person.weak` (Flux's own measure, the
one rule of C-88), not from LiveKit's rating; a full reconnect publishes the screen again and the lowest layer is made whole again
(`RoomEvent.LocalTrackPublished`), where it had gone back to three temporal layers.

**Open, recorded.** The estimated delay with a screen shared on a 1 Mbit/s link (a, a screen shared: 256 to 290 ms in three runs) is above the 250 ms
that the issue asks for in a: a frame of the middle layer reaches that link as one burst, which the jitter buffer follows, and the
test gates the delay on the profile without the screen (115 to 126 ms). On this head it was 202 to 295 ms in seven runs. Capping the
middle layer at 600 kbit/s lowered it (a-screen 291 ms then) at the cost of the strong viewer's frame rate on scrolling text (9.2 fps).
That is a founder trade-off, not decided here (#1739). **Also open:** the b screen stall above (one run in seven before, none in the seven runs of #1759, not proven gone), and a with a screen
shared, where the weak viewer's screen is served the middle or the lowest layer by the media server and moved at 4.9 to 6.1 fps with
stretches up to 11 s in one Actions run; it is recorded, not gated.

Commands: `scripts/ci_test.sh <ref> live chromium test_live_network` (on demand on GitHub Actions) or, locally,
`FLUX_LIVE_UI_PATTERN=test_live_network ./scripts/check_live_ui.sh`; `FLUX_NET_CALIBRATE=1` records without enforcing (the "before"
numbers), `FLUX_NET_ONLY=a,b` limits the profiles. Not measured here: a physical phone, a real radio network, WebKit (the profiles
drive Chromium only), TURN over TLS (`check_public_sim.sh` measures it), real screen content.

### Off the main thread (#1742, C-92, 2026-12-10)

Since [C-92](../product/decisions.md) a background is made by Flux's own processor in a dedicated worker; the page's main thread does no
work per frame. The harness gained, for this change: the **1920x1080** capture row (Flux's `CAMERA_CAPTURE`), **long animation frames**
(`long-animation-frame`, > 50 ms) and **INP** (a key press a second during each window, Event Timing, p75 and the longest; a press under
16 ms leaves no entry and counts as 0), and an opt-in **real GPU**: `FLUX_LIVE_UI_GPU=1` adds `docker/compose.live.gpu.test.yaml`, which
passes the host's `/dev/dri` to the browser container, and the browsers start with `--use-angle=gl-egl --ignore-gpu-blocklist`
(this host: the Ryzen 9 7900X's integrated Radeon, "ANGLE (AMD … radeonsi raphael_mendocino …, OpenGL ES 3.2)"; Mesa in the Playwright image).
Run it locally (`FLUX_LIVE_UI_GPU=1 FLUX_TEST_WHERE=local .worktrees/_coord/test.sh <sha> live chromium call_background_cost`); Actions runners have no GPU.

**CDP's slowdown does not reach a worker.** A fixed loop takes about 50 ms at 1x on both threads; at 4x it takes 200 ms on the main thread
and still about 50 ms in a worker, at 6x about 300 ms and 50 ms (every run below). So the harness slows the background's worker itself: a shim
loaded before the worker's script busy-waits as each processed frame is made, (slowdown - 1) times what that frame took since it was read.
The wait runs before the processed frame is read back from the GPU (`new VideoFrame` waits for the drawing), so it stretches the worker's
own work and not the GPU's, as CDP does to the main thread; the first three frames of a worker (the model's first run and its GPU
programs) are not slowed. The receiving browser showed the camera small, so the sender encoded its smallest simulcast layer in every row, before and after;
the frames a second are the processed track's rate either way (the fake camera gives 20).

Blur, each row "frames a second sent; frame median/p95 ms; main-thread long tasks in 10 s; INP p75/longest ms". Before: `a56208158`
(the library on the main thread); after: `c0f972e67` (the worker). The picture (Sand) costs what Blur costs in every run; the whole
tables, None and Sand included, are in the PR.

**Real GPU:**

| Slowdown | Capture | Before | After |
| --- | --- | --- | --- |
| 1x | 640x360 | 20.0; 2/2; 0; 0/16 | 20.1; 1/1; 0; 0/16 |
| 1x | 1280x720 | 20.1; 2/3; 0; 0/16 | 20.1; 1/1; 0; 0/16 |
| 1x | 1920x1080 | 19.9; 3/3; 0; 0/16 | 20.1; 1/2; 0; 0/16 |
| 4x | 640x360 | **20.0; 7/8; 0; 16/16** | **20.0; 3/4; 0; 0/16** |
| 4x | 1280x720 | 20.0; 8/11; 0; 0/16 | 20.0; 4/5; 0; 16/16 |
| 4x | 1920x1080 | 19.9; 10/16; 0; 16/24 | 20.0; 8/9; 0; 16/16 |
| 6x | 640x360 | 20.1; 10/14; 0; 16/16 | 19.9; 7/9; 0; 16/24 |
| 6x | 1280x720 | 20.0; 11/16; 0; 16/24 | 20.1; 8/10; 0; 16/16 |
| 6x | 1920x1080 | 20.0; 15/26; 0; 24/24 | 20.0; 12/13; 0; 0/24 |

**Software GL (SwiftShader):**

| Slowdown | Capture | Before | After |
| --- | --- | --- | --- |
| 1x | 640x360 | 19.8; 46/58; 20; 40/64 | 20.0; 45/51; 0; 0/16 |
| 1x | 1280x720 | 13.9; 75/91; 149; 56/88 | 16.5; 62/69; 0; 0/16 |
| 1x | 1920x1080 | 11.3; 101/118; 124; 56/104 | 10.2; 102/126; 0; 0/16 |
| 4x | 640x360 | **17.5; 61/75; 172; 32/72** | **17.0; 63/82; 0; 16/16** |
| 4x | 1280x720 | 9.5; 139/152; 104; 96/128 | 9.5; 115/136; 0; 16/24 |
| 4x | 1920x1080 | 5.1; 248/270; 62; 176/208 | 4.9; 200/269; 0; 16/16 |
| 6x | 640x360 | 14.7; 81/96; 158; 64/80 | 13.7; 73/94; 0; 16/24 |
| 6x | 1280x720 | 5.7; 232/281; 67; 152/176 | 6.7; 157/219; 0; 16/24 |
| 6x | 1920x1080 | 3.4; 371/400; 44; 208/272 | 3.7; 275/308; 0; 0/16 |

What the numbers say:

* **On a real GPU the budget is met before and after, at every capture size including 1080p**: at 4x Blur sends 20 frames a second with a
  p95 of 8 to 16 ms before and 4 to 9 ms after, with no long task and no long animation frame. The software-GL figures of #1708 were the
  pessimistic case, as that issue said.
* **In software GL the worker removes the long tasks and keeps the page responsive, but the frame time does not fall.** Before, Blur made
  20 to 172 long tasks in 10 s and an INP of up to 208 ms at 4x and 1080p; after, none and at most 24 ms, at every row. The frames a second
  and the frame time stay where they were (17.0 against 17.5 frames a second and p95 82 against 75 ms at 4x and 640x360): in SwiftShader
  the drawing and the model run in Chromium's GPU process on the CPU, which neither CDP's slowdown nor the move to a worker touches. So at
  4x and 640x360 without a GPU the budget's frames a second and its "no long task" are met, and its p95 of 50 ms is not; at 720p and 1080p
  without a GPU a background is not usable, before or after (the Camera choice then says the device is too slow).
* The "before" frame times are the library's own `processingTimeMs`, which counts the segmentation twice (`segmentationTimeMs` plus a
  `filterTimeMs` that already contains it); the "after" ones are the worker's, from the frame read to the processed frame made.
* **Capture stays 1080p.** The budget is met at 1920x1080 on the real GPU, so this change keeps `CAMERA_CAPTURE` as it is; capturing at
  720p while a background is on stays the founder's open question on #1742.
* Not measured: a phone's real CPU and GPU, battery and heat; Safari and Firefox (C-92: they say "This browser can't change the
  background."; Playwright's WebKit has no `MediaStreamTrackProcessor`, on the page or in a worker, and no WebGL 2 on a worker's
  `OffscreenCanvas`, probed 2026-12-10).

## Sources and inference

Checked 2026-09-28: [LiveKit deployment](https://docs.livekit.io/transport/self-hosting/deployment/)
documents an embedded TURN server, trusted TLS certificate, dedicated TURN
domain and direct TCP/443 without a load balancer. [Ports/firewall](https://docs.livekit.io/transport/self-hosting/ports-firewall/)
lists ICE/TCP, ICE/UDP mux, TURN/UDP and TURN/TLS separately. The split-address
Compose layout above is Flux's operator design derived from those requirements;
the local test result is separate implementation evidence.
[LiveKit's configuration sample](https://github.com/livekit/livekit/blob/master/config-sample.yaml)
documents default denial of private TURN peers and `allow_restricted_peer_cidrs`.

Checked 2026-12-08 for the weak-network work (#1700): `livekit-client` 2.26.2 (the package source in the build: publish defaults
`audioPreset`, `screenShareSimulcastLayers`, `LocalVideoTrack.pauseUpstream`, `ConnectionQuality`, the reconnect policy) and the
pinned `livekit-server` v1.13.11 binary (strings only; its YAML keys include `rtc.congestion_control.allow_pause` and
`send_side_bwe_pacer`, whose error message names `pass-through`, `no-queue` and `leaky-bucket`; which one is the default was not
determined). **Observed:** the numbers above (own runs, synthetic content, one shared host); the media server rated profile b poor
only now and then. **Inference:** the sound's delay on a 1 Mbit/s link grows with the size of a video frame sent in one burst, because
the jitter buffer followed it (a-screen against a). The media server's rating (observed: it rated profile b good or excellent for most
of a minute) follows what the server receives from the participant, which is why the notice no longer uses it (C-88, 2026-12-10): Flux
reads loss and round trip from the browser's own statistics, over a window of about 20 s. **Inference** from the stall in the gate
paragraph above: a lost packet of the lowest screen layer that is not retransmitted breaks the chain of frames (one temporal layer), the
receiver waits about three seconds (the retransmission requests it sends one round trip apart, or its wait for a frame; I did not
separate the two) and then asks for a key frame; the counters of the one failing run (a picture request, one key frame, 23 frames dropped
after it) fit that, nothing was measured inside the media server.
