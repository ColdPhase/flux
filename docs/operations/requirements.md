# Requirements

Flux runs as one Docker Compose project on one Linux host. Everything it needs, PostgreSQL included,
runs in containers, so the host needs only Docker and a few standard tools.

## Host

| | Recommended for a small team | Notes |
| --- | --- | --- |
| **Operating system** | Linux with Docker Engine | macOS and Windows with Docker Desktop run Flux for trials and development; a server should be Linux. Flux AI does not run on Docker Desktop for Mac: its kernel has no Yama (see the two rows for Flux AI below). |
| **CPU architecture** | `x86_64` (`amd64`) | Release images are published for `linux/amd64` only; `linux/arm64` is planned for v0.3 ([#833](https://github.com/ColdPhase/flux/issues/833)). Source builds were measured on Linux `x86_64` and macOS `arm64` ([time to first run](../development/time-to-first-run.md)). |
| **CPU** | 2 cores | An idle instance uses well under one core. A release is pulled, not built. The agent runtime may use all cores but one (`FLUX_RUNTIME_CPUS`). |
| **Memory** | 4 GB | The default container limits of the base stack add up to 2.9 GB, PostgreSQL included (see below). |
| **Disk** | 10 GB free, SSD | About 0.25 GB for the Flux image, 0.5 GB for PostgreSQL, the build cache when you build from source, then your data and backups. **Videos** (MP4, WebM and MOV that play inside Flux, [#1352](https://github.com/ColdPhase/flux/issues/1352)) are stored as they were sent, never converted, and a video may be as large as [`FLUX_VIDEO_MAX_MIB`](configuration.md#flux_video_max_mib) (200 MiB by default); any other file as large as [`FLUX_FILE_MAX_MIB`](configuration.md#flux_file_max_mib) (25 MiB by default; a picture stays at 5 MiB). A team that shares screen recordings should plan the `files` volume in tens of gigabytes, not megabytes, and size `FLUX_VIDEO_MAX_MIB` to the disk it has; a deleted message or space frees its videos. A video or a file over 5 MiB is read from disk in ranges as people open it, so memory does not grow with its size. |
| **Kernel, for Flux AI** | Linux 6.7 or later, with Landlock ABI 4 active | Flux AI needs the [agent runtime](agent-runtime.md): every agent runs in it (RT-1), and its shell and file tools need Landlock ABI 4 to forbid TCP, which came with Linux 6.7. A new enough kernel must also run Landlock, not only have it built in: `landlock` has to be in `/sys/kernel/security/lsm`. Proxmox VE (and any kernel whose `CONFIG_LSM` leaves it out) needs a boot parameter first: [Landlock must be active](agent-runtime.md#landlock-must-be-active). The launcher checks the Docker engine's kernel, not the machine you type on. On an older kernel the runtime does not start and Flux AI is off: "Flux AI needs a newer Linux (kernel 6.7 or later, e.g. Ubuntu 24.04 or Debian 13)." (founder decision 2026-11-13, #1441). |
| **`ptrace_scope`, for Flux AI** | `kernel.yama.ptrace_scope` of 1 or higher | The runtime refuses to start without it, so Flux AI is off. Fedora's default is 0. `./flux up` finds it and prints the fix: `sudo sysctl -w kernel.yama.ptrace_scope=1`, and to keep it after a restart add `kernel.yama.ptrace_scope = 1` to `/etc/sysctl.d/90-flux.conf`. |
| **Swap** | off, or encrypted | Only matters for [encrypted spaces](encrypted-spaces.md#swap-and-memory). |

Memory in more detail. Compose limits each service, and memory and swap to the same value
([`FLUX_API_MEMORY`, `FLUX_WORKER_MEMORY`, `FLUX_KEYRING_MEMORY`, `FLUX_DB_MEMORY`](configuration.md#memory-limits), and `FLUX_LIVEKIT_MEMORY` with calls on):

| Service | Limit | Observed |
| --- | --- | --- |
| `api` | 1.5 GB | 274 MiB idle; peak 431 MB in the encryption checks |
| `worker` | 1 GB | 84 MiB idle; peak 111 MB; while it reads a file for search ([C-63](../product/decisions.md)) a child process of at most 320 MiB runs beside it, for at most 20 seconds, one file at a time. With `FLUX_FILE_OCR=on` an OCR child of at most 384 MiB reads one picture at a time (C-70; a 12-megapixel photo measured 270 MiB), and the video converter (C-96) runs ffmpeg in a child of at most 320 MiB, so `./flux` always gives the worker at least 1 GiB, raising a smaller `FLUX_WORKER_MEMORY` |
| `keyring` | 128 MB | 18 MiB idle; peak 42 MB |
| `db` | 768 MB | 69 MiB idle |
| `livekit` (only with [calls](calls.md#resources)) | 512 MB, 1 CPU (`FLUX_LIVEKIT_MEMORY`, `FLUX_LIVEKIT_CPUS`) | 75 to 86 MB and 3 to 9 % of one core in a synthetic 16-person call, 4 of them publishing video (2026-11-20) |

Idle figures: `docker stats` on a fresh source install on 2026-10-31 (Docker Engine 29.4.2, Linux
`x86_64`). Peaks: cgroup `memory.peak` on 2026-10-23 during the encryption check
`scripts/check_encryption.sh` and the affected API suites of `check_application.sh` (the full suite
was not measured).
They are not a capacity measurement for many people; watch `docker stats` on your instance and raise
a limit if a container is killed for memory.

The [agent runtime](agent-runtime.md), which Flux AI needs, adds a manager, an egress proxy and about 1 GB for
each agent while it runs; an idle person costs nothing. About 2 agents run at once on 4 GB. Optional [live media](../development/live-media.md) adds a
LiveKit server whose CPU and bandwidth grow with each call; its memory and CPU are limited (512 MB and one CPU by default, [calls](calls.md#resources)); the
base stack's 2.9 GB above does not include it.

## Local embeddings (optional)

Off by default. Search ranks by BM25 alone ([F-042](../product/decisions.md#f-042--agents-find-what-they-need-with-bm25-search-in-postgresql)),
which needs nothing beyond the table above. An operator with a larger server can turn on a local embedding container
(`docker/compose.embeddings.yaml`, `FLUX_EMBEDDINGS=on`): the worker then stores a vector for each searchable
row, and search fuses the nearest vectors with BM25, which found more of the questions asked in plain words, across languages and by
paraphrase (recall@10 0.683 against BM25's 0.467, measured through Flux's own search on the bench of [#1242](../product/research/2026-11-ai-context-retrieval.md#measured-in-flux-itself-1294-2026-11-13);
the research's own run gave 0.75 against 0.60).

| | Needs | Notes |
| --- | --- | --- |
| **Memory** | **about 3 to 4 GiB**, on top of the base stack | text-embeddings-inference with bge-m3 (568 M parameters). Measured: 3.15 GiB idle and 3.9 GiB at its peak on 2 cores ([#1242](../product/research/2026-11-ai-context-retrieval.md#with-a-large-embedding-model-bge-m3)); 2.2 GiB idle and 2.8 GiB at its peak embedding 10,000 messages on a 24-thread host with the overlay's two tokenization workers. Text-embeddings-inference 1.10.0 (2026-12-08, #1702), the overlay's command on 2 CPUs and the same load for both versions (batches of 16 texts of up to 4,000 characters, two at a time, and queries): 2.26 GiB idle and 2.44 GiB at its peak, against 2.20 and 2.36 GiB for 1.9.4 (3.56 and 3.50 GiB with the page cache of the model). The Compose limit is 6 GiB (`FLUX_EMBEDDINGS_MEMORY`): 4 GiB killed it while it warmed up. With the base stack's 2.9 GB it wants a server of 8 GB or more. |
| **CPU** | 2 cores; the container may use 1 (`FLUX_EMBEDDINGS_CPUS`) | Embedding is CPU-bound and its rate depends on the length of the text. Measured on 2 cores without a CPU limit: about 10 short messages a second (#1242), but **0.35 messages a second of about 700 characters** (the audit of #1270, 2026-11-13), so 10,000 such messages take about 8 hours; with the default limit of one CPU expect roughly half that (not measured). Until a row has its vector, search finds it by BM25. Each new message is then embedded within a few seconds. A query costs about 80 ms more. The limit keeps a backfill from taking both cores of a 2-core server (unbounded it held 150–175 % for hours, and searches waited 1.5 s for their query's vector); raise it on a larger server. |
| **Disk** | 2.3 GB for the model, about 26 MiB of PostgreSQL per 10,000 rows | The model is downloaded on the first start into the `embeddings` volume. Vectors (half precision, 2 KiB each, no index) grow with the rows. Each search reads the vectors of every row the person may see, about 1 ms per 1,000 of them, so at 100,000 rows give `FLUX_DB_MEMORY` room for them (about 260 MiB) to stay in memory. |
| **Network** | outbound HTTPS to `huggingface.co` on the first start | Nothing leaves the server afterwards: every text is embedded in the container. |

Encrypted spaces are never embedded (a space or a conversation with AI off is, because the embedder runs on your own server and is an index like BM25, not an AI company), and nothing is embedded through a person's own AI connection. Turning
it off again deletes every vector.

## Software

| | Version | Notes |
| --- | --- | --- |
| **Docker Engine** | **25 or newer**, with the Compose v2 plugin (`docker compose`, 2.20.2 or newer) | Observed working: Engine 28.0.4 with Compose 2.38.2 (GitHub-hosted runner, 2026-10-10), Engine 29.1.2 with Compose 2.40.3 (Docker Desktop, macOS), Engine 29.4.2 with Compose 5.1.2 (Fedora 42). The health checks use `start_interval`, which Engine 25 introduced. **Engine 24 and older refuse to start Flux**: `docker compose up` stops with `can't set healthcheck.start_interval as feature require Docker Engine v25 or later` before it creates anything (observed on Engine 24.0.9 with Compose 2.29.1, 2026-11-05), and `./flux` refuses with one line before that. Update Docker Engine ([install](https://docs.docker.com/engine/install/)); Docker Desktop ships a current engine. |
| **`curl` or `wget`, `tar`, `sha256sum` or `shasum`** | | To download and check a release ([installation](install.md)); `./flux upgrade` uses them too. |
| **POSIX `sh`** | | Runs the `./flux` launcher. |
| **Git** | any | Only for Flux developers' source checkout. |
| **PostgreSQL, Node.js** | not on the host | They run inside the containers. Do not install them for Flux. |

## Network

| Direction | What | When |
| --- | --- | --- |
| Inbound TCP 443 (and 80 for ACME) | The [built-in HTTPS](reverse-proxy.md#built-in-https) proxy, or your own | Always, for anyone not on the server itself |
| Inbound UDP 3478, UDP 7882, TCP 7881 | LiveKit media and TURN/UDP | Only with [calls](calls.md) (`FLUX_CALLS=on`) |
| Inbound TCP 443 on a second address | TURN/TLS | Only with `compose.live.turn.yaml`, which the launcher does not set up ([the limit](calls.md#the-limit-no-turn-over-tls)) |
| Outbound TCP 587 or 465 | Your mail server | When [email](configuration.md#email) is set |
| Outbound HTTPS | Web Push services of browser vendors | When [push](mobile-and-push.md#3-allow-outbound-https-to-the-push-services) is on |
| Outbound HTTPS | AI providers people connect, public web pages and search for agents (`FLUX_WEB_READS`, on by default), MCP client metadata documents, GitHub | When those features are used |
| Outbound HTTPS | `huggingface.co` | Only the first start of the optional [local embeddings](#local-embeddings-optional) container (the model, 2.3 GB) |
| Outbound HTTPS | Container registries, npm (source build) | Install and upgrade |
| Outbound HTTPS | `raw.githubusercontent.com` (LiteLLM's model price file) | Once a day (04:17 UTC) and when the worker starts with a list over a day old: the [model price list](../product/model-providers.md). Nothing but the request is sent; a failure keeps the last list, and no setting turns the fetch off |
| Outbound HTTP and HTTPS | Certificate authorities (Let's Encrypt, ZeroSSL) | With the [built-in HTTPS](reverse-proxy.md#built-in-https) and a public name: getting and renewing the certificate (ACME needs port 80 and 443 to reach the server) |
| Outbound HTTPS | `github.com` and its release-download hosts, Sigstore's trust root (cosign's default `tuf-repo-cdn.sigstore.dev`) | Only `./flux upgrade`: the release and the check of its signature ([upgrade](upgrade.md)) |

The API listens only on the host's loopback address; nothing else is published. A domain name with
a DNS record pointing at the host is needed for HTTPS, installed phone apps and agents on other
computers.

## Browsers

Use a current browser. The browser checks run the web app in Chromium and in WebKit (Safari's
engine), on computer, tablet and phone sizes; Firefox is not part of the automated checks. On phones
and tablets Flux installs as an app from Safari (iOS and iPadOS 16.4 or later) or Chrome. Installation
and push need HTTPS: see [phones, tablets and push](mobile-and-push.md).
