"""A weak participant's own computer for the network profiles (#1700). Runs in its own container (docker/compose.live.net.test.yaml).

The container has its own network, so what is done to it reaches that participant and nobody else:

* a Playwright server (TCP 3000) that the test driver connects its browser to, with the same fake devices a local one has;
* the loopback forwarder the browser opens the app through (the same origin the other participants use, carried to the API from
  here, so the participant's sign-in and signalling go over this container's own link), which can reset its connections;
* a control server (TCP 3100) the driver calls: ``POST /impair`` {up, down} (or {off: true}) shapes this container's links with
  ``tc netem``; ``POST /switch`` changes its IP address, as moving from Wi-Fi to a mobile network does.

Impairment is netem (delay, jitter, loss) followed by a token bucket (the rate, with a queue of its own) on the egress of every ``eth*``
device (what this participant sends: its uplink) and, through an IFB device, on the ingress (what it receives: its downlink). The driver reaches this container by a network of its own (``net-weak-ctl``), which is
neither impaired nor switched, so the test can always reach the browser it drives, also during a 100 % loss or a change of address;
its ports (TCP 3000 and 3100) are exempt on the others as well.
"""

from __future__ import annotations

import http.server
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.parse

from net_media import speech_wav

CONTROL_PORT = 3100
PLAYWRIGHT_PORT = 3000
EXEMPT = (PLAYWRIGHT_PORT, CONTROL_PORT)
LOCK = threading.Lock()


def run(*args: str, check: bool = True) -> str:
    done = subprocess.run(args, capture_output=True, text=True)
    if check and done.returncode != 0:
        raise RuntimeError(f"{' '.join(args)} -> {done.returncode}: {done.stderr.strip()}")
    return done.stdout


def control_device() -> str | None:
    """The link the driver reaches this container by: the compose network where this container is `net-weak-ctl`. Never impaired, never switched."""
    address = None
    for _ in range(20):  # the container's own name on its networks takes a moment to resolve
        try:
            address = socket.gethostbyname("net-weak-ctl")
            break
        except OSError:
            time.sleep(0.5)
    if not address:
        raise RuntimeError("net-weak-ctl does not resolve: the control network is missing")
    for device in os.listdir("/sys/class/net"):
        if address in run("ip", "-4", "-o", "addr", "show", "dev", device, check=False):
            return device
    return None


CONTROL_DEVICE = control_device()


def interfaces() -> list[str]:
    return sorted(name for name in os.listdir("/sys/class/net") if name.startswith("eth") and name != CONTROL_DEVICE)


def clear() -> None:
    for index, device in enumerate(interfaces()):
        run("tc", "qdisc", "del", "dev", device, "root", check=False)
        run("tc", "qdisc", "del", "dev", device, "ingress", check=False)
        run("ip", "link", "del", f"ifb{index}", check=False)


def shape(device: str, parent: str, handle: str, link: dict) -> None:
    """One direction of a link on `device`: netem's delay, jitter and loss first, then, when it has a rate, the link's own queue of `queue` ms
    (a token bucket that drops what does not fit), so a burst of video waits behind the link like it does on a real one."""
    run("tc", "qdisc", "add", "dev", device, *parent.split(), "handle", handle, "netem", *link["netem"].split(), "limit", "2000")
    if link.get("rate"):
        burst = max(4000, int(link["rate"] * 125 / 100))  # at least a few packets, and 10 ms of the rate
        run("tc", "qdisc", "add", "dev", device, "parent", f"{handle}1", "handle", f"{int(handle[:-1]) + 1}:", "tbf",
            "rate", f"{link['rate']}kbit", "burst", str(burst), "latency", f"{link.get('queue', 250)}ms")


def apply(up: dict | None, down: dict | None) -> None:
    """`up` and `down` are {netem: "delay 75ms 15ms loss 2%", rate: kbit/s, queue: ms}; None leaves that direction alone."""
    clear()
    for index, device in enumerate(interfaces()):
        if up:
            run("tc", "qdisc", "add", "dev", device, "root", "handle", "1:", "prio", "bands", "3", "priomap", *["1"] * 16)
            shape(device, "parent 1:3", "30:", up)
            for port in EXEMPT:
                run("tc", "filter", "add", "dev", device, "parent", "1:", "protocol", "ip", "prio", "1", "u32", "match", "ip", "sport", str(port), "0xffff", "flowid", "1:2")
            run("tc", "filter", "add", "dev", device, "parent", "1:", "protocol", "ip", "prio", "2", "u32", "match", "u32", "0", "0", "flowid", "1:3")
        if down:
            ifb = f"ifb{index}"
            run("ip", "link", "add", ifb, "type", "ifb")
            run("ip", "link", "set", ifb, "up")
            shape(ifb, "root", "40:", down)
            run("tc", "qdisc", "add", "dev", device, "handle", "ffff:", "ingress")
            for port in EXEMPT:
                run("tc", "filter", "add", "dev", device, "parent", "ffff:", "protocol", "ip", "prio", "1", "u32", "match", "ip", "dport", str(port), "0xffff", "action", "pass")
            run("tc", "filter", "add", "dev", device, "parent", "ffff:", "protocol", "ip", "prio", "2", "u32", "match", "u32", "0", "0", "action", "mirred", "egress", "redirect", "dev", ifb)


def addresses() -> dict[str, str]:
    found: dict[str, str] = {}
    for device in interfaces():
        match = re.search(r"inet (\d+\.\d+\.\d+\.\d+/\d+)", run("ip", "-4", "-o", "addr", "show", "dev", device))
        if match:
            found[device] = match.group(1)
    return found


def switch() -> dict[str, str]:
    """A new IP address on every link, with the same routes: what a phone gets when it moves to another network. Connections made from
    the old address cannot go on, so the forwarder drops them too (a browser's own sockets end the same way: ERR_NETWORK_CHANGED)."""
    routes = run("ip", "-4", "route", "show", "default").strip().splitlines()
    old = addresses()
    new: dict[str, str] = {}
    for device, cidr in old.items():
        address, prefix = cidr.split("/")
        parts = address.split(".")
        parts[3] = str(200 + (int(parts[3]) % 50))
        new[device] = ".".join(parts) + "/" + prefix
        run("ip", "-4", "addr", "flush", "dev", device)
        run("ip", "addr", "add", new[device], "dev", device)
    for route in routes:
        run("ip", "route", "replace", *route.split(), check=False)
    FORWARDER.reset()
    return new


class Forwarder:
    """Loopback port -> upstream, over this container's own network; `reset` closes every connection (a network change)."""

    def __init__(self, port: int, upstream: str) -> None:
        host, _, upstream_port = upstream.partition(":")
        self.upstream = (host, int(upstream_port or 80))
        self.pairs: set[tuple[socket.socket, socket.socket]] = set()
        self.lock = threading.Lock()
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", port))
        server.listen(128)
        threading.Thread(target=self.accept, args=(server,), daemon=True).start()

    def accept(self, server: socket.socket) -> None:
        while True:
            client, _ = server.accept()
            threading.Thread(target=self.handle, args=(client,), daemon=True).start()

    def handle(self, client: socket.socket) -> None:
        try:
            remote = socket.create_connection(self.upstream, timeout=10)
        except OSError:
            client.close()
            return
        for end in (client, remote):
            end.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        remote.settimeout(None)
        pair = (client, remote)
        with self.lock:
            self.pairs.add(pair)
        threading.Thread(target=self.pipe, args=(client, remote, pair), daemon=True).start()
        self.pipe(remote, client, pair)

    def pipe(self, source: socket.socket, target: socket.socket, pair: tuple[socket.socket, socket.socket]) -> None:
        try:
            while data := source.recv(65536):
                target.sendall(data)
        except OSError:
            pass
        finally:
            for end in pair:
                try:
                    end.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                end.close()
            with self.lock:
                self.pairs.discard(pair)

    def reset(self) -> None:
        with self.lock:
            pairs = list(self.pairs)
        for client, remote in pairs:
            for end in (client, remote):
                try:
                    end.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass


FORWARDER: Forwarder


class Control(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args) -> None:  # quiet
        pass

    def reply(self, status: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        self.reply(200, {"ok": True})

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)) or b"{}")
        path = urllib.parse.urlparse(self.path).path
        try:
            with LOCK:
                if path == "/impair":
                    if body.get("off"):
                        clear()
                    else:
                        apply(body.get("up"), body.get("down"))
                    self.reply(200, {"ok": True})
                elif path == "/switch":
                    self.reply(200, {"ok": True, "addresses": switch()})
                else:
                    self.reply(404, {"ok": False})
        except Exception as error:  # reported to the driver, which fails the test with it
            self.reply(500, {"ok": False, "error": str(error)})


def main() -> None:
    global FORWARDER
    print(f"control link {CONTROL_DEVICE}, shaped links {interfaces()}", flush=True)
    origin = urllib.parse.urlparse(os.environ["FLUX_UI_ORIGIN"])
    FORWARDER = Forwarder(origin.port or 80, os.environ["FLUX_UI_UPSTREAM"])
    speech_wav("/tmp/speech.wav")
    server = http.server.ThreadingHTTPServer(("0.0.0.0", CONTROL_PORT), Control)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    print("net peer ready", flush=True)
    sys.exit(subprocess.call([sys.executable, "-m", "playwright", "run-server", "--port", str(PLAYWRIGHT_PORT), "--host", "0.0.0.0", "--unsafe"]))


if __name__ == "__main__":
    main()
