# Set by BuildKit for the platform being built; selects the pinned Codex download (agent runtime).
ARG TARGETARCH
# The one tag of the pinned Codex (#1133): its binaries, its code-mode host and its model catalog are all fetched by it, each checked against
# its own sha256, so a bump of this tag cannot keep an old catalog: the catalog's digest then fails until it is updated with the others.
ARG CODEX_TAG=rust-v0.160.1
# The one IANA time-zone release (#1338) that Node (every image below) and PostgreSQL (docker/database/Dockerfile, which carries the same
# line, a test keeps the two equal) both use, so quiet hours, "last active" and a schedule's next run read the same clock in the application and
# in the database. Cuba keeps -04 until 2027-11-07 in 2026f; Node 24's own ICU still has 2026e.
ARG TZDATA_VERSION=2026f
# Every Node stage uses one base, pinned by digest alone: node:24.22.3-alpine3.24 (Alpine 3.24.4, the Node security release of 2026-11-11), the node:24-alpine index read
# 2026-11-20 (#1179). Dependabot cannot follow a pin without a tag; bump it by hand in every `FROM node@sha256:` line here and in
# live-editing-calibration.Dockerfile (docs/agents/ci-and-releases.md#security-scanning). Time-zone data: see the `tz-icu` stage below.
# Node's time-zone data (#1338). Node answers every `Intl` question (quiet hours, the day of "last active", a schedule's zone) from the IANA release
# compiled into its ICU, which is older than PostgreSQL's (Debian's tzdata). ICU reads the four files of a release (zoneinfo64, metaZones,
# timezoneTypes, windowsZones: ICU's own, built by its project from the IANA release) from `ICU_TIMEZONE_FILES_DIR` before its own data, so
# the pinned files below take its place, nothing patched: unicode-org/icu-data at the commit that added that release, each checked by its sha256
# (little-endian, as both amd64 and arm64 are). `process.versions.tz` then names the release. The build fails (the RUN below) when ICU does not
# read them, and when Node's own data has caught up (its release is not older than this one): then delete this stage, the lines that
# copy it and this ARG (tests/test_tzdata_versions.py then expects none of them), so the files never hold Node back. Bumping: a new IANA release is a new `TZDATA_VERSION` here and in docker/database/Dockerfile,
# the four files of its directory in icu-data (https://github.com/unicode-org/icu-data/tree/main/tzdata/icunew) with their hashes, and the
# database's base image (its tzdata is held at the base's version).
# Re-checked 2026-12-09: node:24-alpine is 24.23.0 (2026-11-30) and `node:26-alpine` 26.14.0, both 2026e; 2026f is on Node's `main`
# (nodejs/node#67704, 2026-11-24), not in a release of 24 or 26.
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS tz-icu
ARG TZDATA_VERSION
RUN mkdir -p /usr/local/share/icu-tzdata
ADD --chmod=0644 --checksum=sha256:d9382726ee8a499514310e63a9e97f1dbdd7fc2db328e1a785dde05f2afbb7e6 https://raw.githubusercontent.com/unicode-org/icu-data/6eac2f4d349d9f4a0825103bb41845d8e5ab7add/tzdata/icunew/${TZDATA_VERSION}/44/le/zoneinfo64.res /usr/local/share/icu-tzdata/zoneinfo64.res
ADD --chmod=0644 --checksum=sha256:cc9d283bb2797813a17c00d80c2a86d27bc80da5e1cd24da846e8b4af6dbd860 https://raw.githubusercontent.com/unicode-org/icu-data/6eac2f4d349d9f4a0825103bb41845d8e5ab7add/tzdata/icunew/${TZDATA_VERSION}/44/le/metaZones.res /usr/local/share/icu-tzdata/metaZones.res
ADD --chmod=0644 --checksum=sha256:5e77ce5afb7374a36cbe3be197d0a6deaa919e6f672c2a372f7a9d91b7f8534f https://raw.githubusercontent.com/unicode-org/icu-data/6eac2f4d349d9f4a0825103bb41845d8e5ab7add/tzdata/icunew/${TZDATA_VERSION}/44/le/timezoneTypes.res /usr/local/share/icu-tzdata/timezoneTypes.res
ADD --chmod=0644 --checksum=sha256:377691d021bbdd7012806d8188412d13e587a76b64ecc7b79fec4dc36a419deb https://raw.githubusercontent.com/unicode-org/icu-data/6eac2f4d349d9f4a0825103bb41845d8e5ab7add/tzdata/icunew/${TZDATA_VERSION}/44/le/windowsZones.res /usr/local/share/icu-tzdata/windowsZones.res
ENV ICU_TIMEZONE_FILES_DIR=/usr/local/share/icu-tzdata
# As the user every container runs as: files it cannot read would leave ICU on its own data without a word.
USER node
RUN own="$(env -u ICU_TIMEZONE_FILES_DIR node -p process.versions.tz)"; \
  test "$(node -p process.versions.tz)" = "$TZDATA_VERSION" \
    || { echo "ICU does not read the time-zone files of $TZDATA_VERSION (it reports $(node -p process.versions.tz))" >&2; exit 1; }; \
  node -e 'if (!(process.argv[1] < process.argv[2])) { console.error("Node already has time-zone data " + process.argv[1] + ", not older than " + process.argv[2] + ": delete this tz-icu stage, every COPY --from=tz-icu and ENV ICU_TIMEZONE_FILES_DIR line and ARG TZDATA_VERSION from docker/Dockerfile (docs/development/containers.md, Time-zone data), so the files never hold Node back; if the release of Node is newer than " + process.argv[2] + ", move docker/database/Dockerfile to it too (#1338)"); process.exit(1); }' "$own" "$TZDATA_VERSION"

# Flux's own native code, each built from its one C file in /native, never beneath a directory of the build context: on a host with
# SELinux (Fedora, RHEL), `COPY . .` carries the checkout's labels into the image (a checkout in a home directory: user_home_t), a file
# made in such a directory takes that label, and a container may read and map it but not mprotect it: musl's loader then cannot make the
# addon's relocations read-only ("RELRO protection failed") and the addon does not load. BuildKit's cache ignores labels, so one build from
# such a checkout also hands that label to every later build of the same code, from any checkout.
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS native
RUN apk add --no-cache gcc musl-dev
COPY apps/runtime/native/protect.c /native/protect.c
RUN cc -std=c11 -Wall -Wextra -Werror -fPIC -shared -I/usr/local/include/node /native/protect.c -o /native/protect.node
# Flux's per-run sandbox for the CLIs' own tools (#1437, RT-5): Landlock, rlimits and a clean environment, no capability needed.
COPY apps/runtime/native/sandbox.c /native/sandbox.c
# Static (#1437): the CLI's domain may execute only its own program and this one, so this one needs no loader.
RUN cc -std=c11 -O2 -Wall -Wextra -Werror -static /native/sandbox.c -o /native/flux-sandbox
# The kernel half of the sandbox that reads the text of files for search (C-63, #1382): the worker's child process loads it first, and a
# worker without it reads no file. The build stage puts it in the workspace (the tests load it there) and the application image copies it.
# Its seccomp and Landlock definitions come from the kernel's headers.
RUN apk add --no-cache linux-headers
COPY apps/worker/native/sandbox.c /native/worker/sandbox.c
RUN cc -std=gnu11 -Wall -Wextra -Werror -fPIC -shared -I/usr/local/include/node /native/worker/sandbox.c -o /native/worker/sandbox.node
# The video converter's runner (C-96, #1761), from the same file: static and single-threaded, so the memory bound it sets before it becomes ffmpeg
# catches no other thread (a Node launcher's V8 threads aborted under it), and Landlock lets the run execute only ffmpeg and its loader.
RUN cc -std=gnu11 -O2 -Wall -Wextra -Werror -static -DFLUX_VIDEO_RUN /native/worker/sandbox.c -o /native/worker/video-run

# The OCR language packs in the image (C-84, #1586): Tesseract's "fast" models of tesseract-ocr/tessdata_fast (Apache-2.0) at one commit, for
# the ten languages most companies write in. Each is fetched by its one address and checked against its sha256: the manifest in
# packages/core/src/languages/catalogue.ts, which a test keeps equal to these lines. They are compressed (15 MB of 32 MB). Any other language's
# pack is downloaded by the worker into the files volume when the owner adds that language, or added offline (`./flux ocr-language add`).
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS ocr-packs
ADD --checksum=sha256:c4476cdbc0e33d898d32345122b7be1cbf85ace15f920f06c7714756e1ef79b2 https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/pol.traineddata /ocr-languages/pol.traineddata
ADD --checksum=sha256:7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2 https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/eng.traineddata /ocr-languages/eng.traineddata
ADD --checksum=sha256:19d219bbb6672c869d20a9636c6816a81eb9a71796cb93ebe0cb1530e2cdb22d https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/deu.traineddata /ocr-languages/deu.traineddata
ADD --checksum=sha256:ced037562e8c80c13122dece28dd477d399af80911a28791a66a63ac1e3445ca https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/fra.traineddata /ocr-languages/fra.traineddata
ADD --checksum=sha256:6f2e04d02774a18f01bed44b1111f2cd7f3ba7ac9dc4373cd3f898a40ea6b464 https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/spa.traineddata /ocr-languages/spa.traineddata
ADD --checksum=sha256:b8f89e1e785118dac4d51ae042c029a64edb5c3ee42ef73027a6d412748d8827 https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/ita.traineddata /ocr-languages/ita.traineddata
ADD --checksum=sha256:c4932b937207a9514b7514d518b931a99938c02a28a5a5a553f8599ed58b7deb https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/por.traineddata /ocr-languages/por.traineddata
ADD --checksum=sha256:ced0e5e046a84c908a6aa7accbef9a232c4a5d9a8276691b81c6ee64d02963f6 https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/nld.traineddata /ocr-languages/nld.traineddata
ADD --checksum=sha256:d59e53e2bded32f4445f124b4b00240fcac7e8044c003ab822ccb94f0b3db59b https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/ukr.traineddata /ocr-languages/ukr.traineddata
ADD --checksum=sha256:e16e5e036cce1d9ec2b00063cf8b54472625b9e14d893a169e2b0dedeb4df225 https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/87416418657359cb625c412a48b6e1d6d41c29bd/rus.traineddata /ocr-languages/rus.traineddata
RUN gzip -9 /ocr-languages/*.traineddata && chmod 0755 /ocr-languages && chmod 0644 /ocr-languages/*.gz

# pi (#1441, RT-1): the engine of every API-key agent in the runtime. MIT (earendil-works/pi); its dependencies are MIT, Apache-2.0, BSD,
# ISC, BlueOak-1.0.0, 0BSD and Unlicense (checked 2026-11-13). Pinned by apps/runtime/pi/package-lock.json, whose sha512 integrity of every
# package `npm ci` checks; no install script runs, and nothing is ever installed at run time (pi's own updates and packages are off).
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS pi
WORKDIR /opt/flux-runtime/pi
COPY apps/runtime/pi/package.json apps/runtime/pi/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
  && npm cache clean --force \
  && find node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
  && test "$(node -p "require('./node_modules/@earendil-works/pi-coding-agent/package.json').version")" = 1.5.2

# The toolchain shared by the build and the production dependencies: pnpm, the compiler node-pty needs, and the
# lockfile with its patches. Each stage below downloads its own locked dependencies in a layer that source edits
# do not invalidate.
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS toolchain
WORKDIR /app
# The build, the development container and the tests run on the time-zone data the image ships (#1338, `tz-icu`).
COPY --from=tz-icu /usr/local/share/icu-tzdata /usr/local/share/icu-tzdata
ENV ICU_TIMEZONE_FILES_DIR=/usr/local/share/icu-tzdata
RUN corepack enable && corepack install -g pnpm@12.6.0
# node-pty (the agent runtime's sign-in console, F-022 T4 #279) has no Linux prebuild, so it compiles
# here against this Node's own headers. Only these stages have the compiler; later images copy the addon.
RUN apk add --no-cache python3 make g++ linux-headers
ENV npm_config_nodedir=/usr/local
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
# The pinned OAuth provider patch is part of the locked dependency graph (#152).
COPY patches ./patches

FROM toolchain AS build
# No production-only filter: the build/type/lint/test stages need the full locked workspace toolchain.
RUN pnpm fetch
COPY . .
RUN pnpm install --offline --frozen-lockfile
# The file reader's sandbox, built in `native` (never here, beneath the build context: see there). COPY keeps its label.
COPY --from=native /native/worker/sandbox.node apps/worker/native/sandbox.node
COPY --from=native /native/worker/video-run apps/worker/native/video-run
# OCR's language packs (C-84), where the worker reads them: built in `ocr-packs`, not from the checkout.
COPY --from=ocr-packs /ocr-languages apps/worker/ocr-languages
RUN pnpm build

# The type check and the lint run here, not in `build` (#1471): `test` is built on this stage, so the application check
# (scripts/check_application.sh, every service of its Compose project is built) and the pull request's Application validation
# (--target test) still run both, and the image an operator builds with ./flux up does not wait for them. BuildKit skips a
# stage no target needs.
FROM build AS verify
RUN pnpm typecheck && pnpm lint

FROM verify AS test
# The worker's video converter (C-96, #1761): the same pinned ffmpeg as the application image, for the conversion tests and their generated samples.
RUN apk add --no-cache ffmpeg=8.1.4-r0
# The pinned pi (#1441), where the runtime has it: the runtime tests run the real pi against fake model providers.
COPY --from=pi /opt/flux-runtime/pi /opt/flux-runtime/pi
# Fixtures share the private files volume with the runtime API. Use its identity so
# a fixture's 0700 object shard remains writable by the API, independent of UUID order.
USER node
# Dependencies are already baked in. Running the installed binary also avoids a
# user-specific package-manager bootstrap mutating the root-owned build workspace.
CMD ["sh", "-c", "exec node_modules/.bin/tsx --test --test-concurrency=1 tests/app/*.test.ts"]

# The application image's dependencies: installed from the lockfile into an empty tree, production only, and without the
# browser app (@flux/web) and the SDK, which the server never loads (the browser code is already bundled in apps/web/dist).
# Not derived from `build`: its virtual store would keep every build, lint and test package (about 195 MB, #862).
FROM toolchain AS production-store
# Only the production packages of the lockfile. `pnpm fetch` also lays out a virtual store under /app/node_modules
# for everything it fetched, so only the content-addressed store and the metadata cache are taken from this stage.
RUN pnpm fetch --prod

FROM toolchain AS production-dependencies
COPY --from=production-store /root/.local/share/pnpm /root/.local/share/pnpm
COPY --from=production-store /root/.cache/pnpm /root/.cache/pnpm
COPY . .
RUN pnpm install --prod --offline --frozen-lockfile --filter '!@flux/web' --filter '!@flux/sdk' --filter '!@flux/example-external-agent'
# The slot image needs node-pty's JavaScript, its licence and the addon built above, not its 60 MB of
# Windows and macOS prebuilds and sources: the link becomes a directory with exactly those files, and
# the store copy is dropped, so the application image does not carry it either. The directory is made in /node-pty and moved
# into place whole: a file made beneath apps/ would take the build context's SELinux label, and the addon would not load (see `native`).
RUN set -eu; d=apps/runtime/node_modules/node-pty; t=$(readlink -f "$d"); n=/node-pty; mkdir -p "$n/build/Release"; \
  cp "$t/package.json" "$t/LICENSE" "$n/"; cp -R "$t/lib" "$n/"; cp "$t/build/Release/pty.node" "$n/build/Release/"; \
  find "$n/lib" \( -name '*.test.js' -o -name '*.map' \) -delete; rm -rf "$t"; rm "$d"; mv "$n" "$d"; \
  node -e "require('/app/$d')"
# Nothing the server loads: better-auth's optional peers (drizzle-kit and its esbuild for its CLI, React's DOM renderer for
# its email templates; Flux uses neither), type declarations, source maps and Markdown. Licence files stay.
RUN set -eu; cd node_modules; \
  rm -rf .pnpm/drizzle-kit@* .pnpm/esbuild@* .pnpm/@esbuild+* .pnpm/@esbuild-kit+* .pnpm/esbuild-register@* .pnpm/react-dom@* .pnpm/react@* .pnpm/@types+*; \
  find /app/node_modules /app/apps/*/node_modules /app/packages/*/node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \
    -o \( -iname '*.md' ! -iname '*LICEN[CS]E*' ! -iname 'NOTICE*' \) \) -delete
# The worker reads PDFs with the legacy build of pdfjs-dist alone (C-63): not its browser viewer, its generic build, its minified copies or its types.
RUN set -eu; cd /app/node_modules; for d in .pnpm/pdfjs-dist@*/node_modules/pdfjs-dist; do \
    rm -rf "$d/web" "$d/build" "$d/types" "$d/image_decoders" "$d/legacy/web"; \
    find "$d/legacy/build" -type f \( -name '*.min.mjs' -o -name 'pdf.sandbox*' -o -name 'pdf.renderer*' \) -delete; done; \
  cd /app/apps/worker && node --input-type=module -e "await import('pdfjs-dist/legacy/build/pdf.mjs'); await import('pdfjs-dist/legacy/build/pdf.worker.mjs')"
# OCR (C-70) loads one build of Tesseract (SIMD, LSTM: tesseract-core-simd-lstm.js and .wasm): the other builds and their base64 copies are
# not shipped. Its language packs come from `ocr-packs` (C-84).
RUN set -eu; cd /app/node_modules/.pnpm; for d in tesseract.js-core@*/node_modules/tesseract.js-core; do \
    find "$d" -maxdepth 1 -type f -name 'tesseract-core*' ! -name 'tesseract-core-simd-lstm.js' ! -name 'tesseract-core-simd-lstm.wasm' -delete; done; \
  test -f /app/apps/worker/node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm

# Browser checks only (issue #41): the built workspace on the official Playwright image,
# whose bundled Chromium matches the pinned playwright 1.65.0 package. Never deployed.
FROM mcr.microsoft.com/playwright:v1.65.0-noble@sha256:9beb546099e11f52d62e505537914870e01a67e0e6b00ae41da4775324e73dbe AS e2e
WORKDIR /app
COPY --from=build /app /app
CMD ["node_modules/.bin/tsx", "--test", "tests/app/e2e/pwa.e2e.ts"]

# The Node both images run on: the pinned image without what only a build uses. npm, corepack and yarn (24 MB, and their
# bundled dependencies, which an image scan reports for code that never runs: npm's tar, undici, ip-address and
# brace-expansion, #1179) and Node's C headers go. A RUN rm over the base would leave the files in its layer; `scratch`
# and one COPY make the removal real. Alpine's security updates of the base's own packages (busybox, OpenSSL, ...) are taken
# here, as the database image takes Debian's (the image scan allows no fixable HIGH/CRITICAL finding, #1702): the Node image of a
# pinned digest is rebuilt only for a Node release, and Alpine's fixes land between them.
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-slim-files
RUN apk upgrade --no-cache \
  && rm -rf /usr/local/lib/node_modules /usr/local/include/node /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
  /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
FROM scratch AS node-slim
COPY --from=node-slim-files / /
# Every Node process of the application image and of the agent runtime's slots answers time-zone questions with the same release as the database (#1338, `tz-icu`).
COPY --from=tz-icu /usr/local/share/icu-tzdata /usr/local/share/icu-tzdata
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin ICU_TIMEZONE_FILES_DIR=/usr/local/share/icu-tzdata
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node"]

# --- The agent runtime slot image (F-022 AIM-3, T3 #278): the supervisor (Node built-ins, and node-pty
# for the sign-in console's terminal, T4 #279) on the application image's Node, and nothing of the application. Claude Code is never in an image: the
# `runtime-install` service puts the pinned, signature-checked release into the tools volume.
FROM node-slim AS agent-runtime-base
WORKDIR /opt/flux-runtime
ENV NODE_ENV=production
COPY --from=build /app/packages/runtime-protocol/package.json ./packages/runtime-protocol/package.json
COPY --from=build /app/packages/runtime-protocol/dist ./packages/runtime-protocol/dist
COPY --from=build /app/apps/runtime/package.json ./apps/runtime/package.json
COPY --from=build /app/apps/runtime/dist ./apps/runtime/dist
COPY --from=native /native/protect.node ./apps/runtime/native/protect.node
COPY --from=native /native/flux-sandbox ./sandbox/flux-sandbox
COPY --from=pi /opt/flux-runtime/pi ./pi
COPY --from=build /app/apps/runtime/keys ./apps/runtime/keys
COPY --from=production-dependencies /app/apps/runtime/node_modules ./apps/runtime/node_modules
# The toolbox of every harness's own tools (#1437, founder decision 2026-11-13): fixed in the image and pinned to exact Alpine 3.24 package
# versions (apk checks each against the signed index), so an agent never installs anything at run time (its sandbox has no network for
# that). Python 3 with pandas, openpyxl, python-docx and matplotlib; Node (the image's own); pandoc, with typst as its PDF engine (no
# browser: `pandoc page.html -o page.pdf --pdf-engine=typst`); jq; ripgrep; libvips's `vips` for pictures. A real bash too: Claude Code
# refuses another shell and Codex looks for bash first. python-docx is not packaged by Alpine: pip installs exactly that wheel, by its
# SHA-256, with no dependencies (lxml and typing_extensions come from apk), and pip goes again. A version Alpine drops makes the build
# fail: bump the pins together (docs/operations/agent-runtime.md "The toolbox"). Operators who need more build their own image FROM this one.
RUN apk add --no-cache bash=5.3.9-r1 python3=3.14.11-r0 py3-numpy=2.4.6-r0 py3-pandas=3.0.3-r0 py3-openpyxl=3.1.5-r1 \
    py3-matplotlib=3.10.6-r2 py3-lxml=6.1.1-r0 py3-typing-extensions=4.15.0-r1 pandoc-cli=3.10-r0 typst=0.14.2-r0 jq=1.8.2-r0 \
    ripgrep=15.1.0-r0 vips-tools=8.18.2-r0 \
  && apk add --no-cache --virtual .flux-pip py3-pip=26.1.2-r1 \
  && printf 'python-docx==1.2.0 --hash=sha256:3fd478f3250fbbbfd3b94fe1e985955737c145627498896a8a6bf81f4baf66c7\n' > /tmp/python-docx.txt \
  && pip install --no-cache-dir --no-deps --only-binary=:all: --require-hashes --break-system-packages -r /tmp/python-docx.txt \
  && apk del .flux-pip && rm -f /tmp/python-docx.txt \
  && python3 -c 'import pandas, openpyxl, docx, matplotlib' && pandoc --version >/dev/null && typst --version >/dev/null \
  # `sandbox/bin/bash` is Flux's sandbox under that name: the shell the CLIs are given, which confines itself to the run's scratch first.
  && mkdir -p /data /scratch /opt/flux-tools /opt/flux-runtime/codex/bin /opt/flux-runtime/sandbox/bin \
  && ln -s ../flux-sandbox /opt/flux-runtime/sandbox/bin/bash \
  && chown node:node /opt/flux-tools && chmod 0711 /data /scratch
USER node
CMD ["node", "--disable-sigusr1", "apps/runtime/dist/supervisor/main.js"]

# TEST ONLY: fake `claude` and `codex` (apps/runtime/src/fakes) instead of the vendors' CLIs. The fake
# Claude Code reaches the tools volume through runtime-install, like the real one. Never deployed.
FROM agent-runtime-base AS agent-runtime-test
USER root
RUN mkdir -p /opt/flux-fakes \
  && printf '#!/usr/local/bin/node\nimport("/opt/flux-runtime/apps/runtime/dist/fakes/fake-claude.js");\n' > /opt/flux-fakes/claude \
  && printf '#!/usr/local/bin/node\nimport("/opt/flux-runtime/apps/runtime/dist/fakes/fake-codex.js");\n' > /opt/flux-runtime/codex/bin/codex \
  && chmod 0755 /opt/flux-fakes/claude /opt/flux-runtime/codex/bin/codex \
  && /usr/local/bin/node /opt/flux-runtime/apps/runtime/dist/fakes/fake-catalog.js /opt/flux-runtime/codex/models.json
USER node

# The pinned official Codex CLI (Apache-2.0), checked against the SHA-256 digests GitHub lists for the
# rust-v0.160.1 release assets (retrieved 2026-10-05). Codex stays off until T6 records its hosts.
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS codex-amd64
ARG CODEX_TAG
ADD --checksum=sha256:9226581be592d18f7e7f740a352fdb63aa61e45e39f7eb9b09d3888c84bba33f https://github.com/openai/codex/releases/download/${CODEX_TAG}/codex-x86_64-unknown-linux-musl.tar.gz /codex.tar.gz
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS codex-arm64
ARG CODEX_TAG
ADD --checksum=sha256:f54dc5852042445bf41da3aa31156f3cb02f52c5a1a04074de73dc5598f7e1f7 https://github.com/openai/codex/releases/download/${CODEX_TAG}/codex-aarch64-unknown-linux-musl.tar.gz /codex.tar.gz
FROM codex-${TARGETARCH} AS codex
RUN mkdir /tmp/codex && tar -xzf /codex.tar.gz -C /tmp/codex && set -- /tmp/codex/* && [ "$#" -eq 1 ] && install -m 0755 "$1" /codex

# TEST ONLY, opt-in (#152 AC-4, scripts/check_mcp_clients.sh): the browser-check image with the pinned REAL
# Codex (from the `codex` stage above) so both vendors' CLIs can register and use Flux's MCP server. Claude
# Code is never in an image: the check downloads the pinned, signature-checked release at run time with the
# same installer the runtime uses (gpg is only here for that; musl because the release is the musl build). No vendor account or sign-in is involved.
# Codex 0.160.1 runs MCP tool calls through a separate code-mode host binary (a release asset of the same tag).
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS codex-host-amd64
ARG CODEX_TAG
ADD --checksum=sha256:8a69207d97545ac753b6585974e1e67a4c51ae5deacf06517db512bb25e0e3c2 https://github.com/openai/codex/releases/download/${CODEX_TAG}/codex-code-mode-host-x86_64-unknown-linux-musl.tar.gz /host.tar.gz
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS codex-host-arm64
ARG CODEX_TAG
ADD --checksum=sha256:e5e027e6689efda2e3570aa600179f0ebb18632803350e152ed6c9b97dcf9741 https://github.com/openai/codex/releases/download/${CODEX_TAG}/codex-code-mode-host-aarch64-unknown-linux-musl.tar.gz /host.tar.gz
FROM codex-host-${TARGETARCH} AS codex-host
RUN mkdir /tmp/host && tar -xzf /host.tar.gz -C /tmp/host && set -- /tmp/host/* && [ "$#" -eq 1 ] && install -m 0755 "$1" /codex-code-mode-host

FROM e2e AS mcp-clients
RUN apt-get update && apt-get install -y --no-install-recommends gnupg musl && rm -rf /var/lib/apt/lists/*
COPY --from=codex /codex /usr/local/bin/codex
COPY --from=codex-host /codex-code-mode-host /usr/local/bin/codex-code-mode-host
ENV PATH="/opt/flux-tools/claude/bin:$PATH"

# The pinned Codex's own model catalog (codex-rs/models-manager/models.json at rust-v0.160.1, the file built into that binary; sha256
# checked 2026-11-09), rewritten with the tool settings Flux reviewed (apps/runtime/src/supervisor/templates.ts CODEX_MODEL_REVIEW, #1127):
# every Codex run passes it as `model_catalog_json`, so Flux's MCP tools reach the model as plain tools, without code mode or sub-agents.
FROM build AS codex-catalog
ARG CODEX_TAG
ADD --checksum=sha256:fd219bd9f061278275f528939f82f54d2eb97df4b25c23b022adbe48813d920b https://raw.githubusercontent.com/openai/codex/${CODEX_TAG}/codex-rs/models-manager/models.json /codex-vendor-models.json
RUN node apps/runtime/dist/install/codex-catalog.js /codex-vendor-models.json /codex-models.json

FROM agent-runtime-base AS agent-runtime
COPY --from=codex /codex /opt/flux-runtime/codex/bin/codex
COPY --from=codex-catalog /codex-models.json /opt/flux-runtime/codex/models.json

# TEST ONLY (#1125, scripts/check_cli_runtime.sh, check_cli_runtime_antigravity.sh): the runtime image above with its REAL pinned Codex behind
# a wrapper that points its vendor hosts at the local mock, plus the Claude Code and Antigravity wrappers and the install step that puts them in the tools volume
# (app/tests/cli-runtime). The supervisor, its templates and the binaries are the ones above. Never deployed.
# The wrapper is a static program, not a script (#1437): the CLI's sandbox domain then holds what production holds, the wrapper file and the
# real CLI's own file with its loader, and no /bin/sh or directory.
FROM node@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS cli-mock-wrapper-build
RUN apk add --no-cache gcc musl-dev
COPY tests/cli-runtime/wrap.c /native/wrap.c
RUN cc -std=c11 -O2 -Wall -Wextra -Werror -static /native/wrap.c -o /native/wrap
FROM agent-runtime AS agent-runtime-cli-mock
USER root
COPY tests/cli-runtime/ /opt/flux-cli-mock/
COPY --from=cli-mock-wrapper-build /native/wrap /opt/flux-cli-mock/wrap
RUN mv /opt/flux-runtime/codex/bin/codex /opt/flux-cli-mock/codex \
  && install -m 0755 /opt/flux-cli-mock/wrap /opt/flux-runtime/codex/bin/codex \
  && chmod 0755 /opt/flux-cli-mock/wrap /opt/flux-cli-mock/install.sh
# The one real program each wrapper starts, allowed only in that CLI's own domain (one file each). Never set in a release image.
# Antigravity's (C-82, #1645) is in the tools volume only when scripts/check_cli_runtime_antigravity.sh installed it.
ENV FLUX_RUNTIME_TEST_EXEC=codex=/opt/flux-cli-mock/codex,claude_code=/opt/flux-tools/claude/bin/claude-real,antigravity=/opt/flux-tools/antigravity/antigravity-real
USER node

# The one-shot installer needs gpg to check Anthropic's signed release manifest; slots do not.
FROM agent-runtime AS agent-runtime-install
USER root
RUN apk add --no-cache gnupg
USER node
CMD ["node", "apps/runtime/dist/install/main.js"]

# The published agent-runtime image (#358, ghcr.io/coldphase/flux-agent-runtime): the slot supervisor with
# the pinned official Codex, and gpg so the SAME digest also runs the one-shot `runtime-install`
# (docker/compose.runtime.yaml gives that service its own command). Claude Code is never in it. The source
# Compose keeps building the separate, gpg-free `agent-runtime` slot image above.
FROM agent-runtime AS agent-runtime-release
USER root
RUN apk add --no-cache gnupg
USER node
CMD ["node", "--disable-sigusr1", "apps/runtime/dist/supervisor/main.js"]

# The application image (on node-slim above). It stays the LAST stage: builds without --target (Compose's migrate, the
# release workflow) produce it.
FROM node-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# The worker converts a sent video into one copy every supported browser plays (C-96, #1761): ffmpeg from Alpine 3.24, pinned to its exact version
# (apk checks it against the signed index), run only inside the worker's kernel sandbox (apps/worker/src/video). A version Alpine drops makes the build
# fail: bump it with the test stage's pin and the toolbox's pins together (docs/operations/agent-runtime.md "The toolbox").
RUN apk add --no-cache ffmpeg=8.1.4-r0
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=production-dependencies /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=production-dependencies /app/apps/worker/node_modules ./apps/worker/node_modules
COPY --from=production-dependencies /app/packages/core/node_modules ./packages/core/node_modules
COPY --from=production-dependencies /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=production-dependencies /app/packages/agent-runtime/node_modules ./packages/agent-runtime/node_modules
COPY --from=production-dependencies /app/apps/runtime/node_modules ./apps/runtime/node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/worker/package.json ./apps/worker/package.json
COPY --from=build /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/packages/core/package.json ./packages/core/package.json
COPY --from=build /app/packages/db/package.json ./packages/db/package.json
COPY --from=build /app/packages/agent-runtime/package.json ./packages/agent-runtime/package.json
COPY --from=build /app/packages/runtime-protocol/package.json ./packages/runtime-protocol/package.json
COPY --from=build /app/apps/runtime/package.json ./apps/runtime/package.json
# The keyring of encrypted workspaces (F-030): Node built-ins only, its own command on this image.
COPY --from=build /app/apps/keyring/package.json ./apps/keyring/package.json
COPY --from=build /app/apps/keyring/dist ./apps/keyring/dist
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/worker/dist ./apps/worker/dist
COPY --from=build /app/apps/worker/native/sandbox.node ./apps/worker/native/sandbox.node
COPY --from=build /app/apps/worker/native/video-run ./apps/worker/native/video-run
COPY --from=ocr-packs /ocr-languages ./apps/worker/ocr-languages
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/packages/core/dist ./packages/core/dist
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/packages/agent-runtime/dist ./packages/agent-runtime/dist
# runtime-manager and runtime-egress (F-022 AIM-3) run on this image; the slots use agent-runtime below.
COPY --from=build /app/packages/runtime-protocol/dist ./packages/runtime-protocol/dist
COPY --from=build /app/apps/runtime/dist ./apps/runtime/dist
COPY --from=build /app/packages/db/migrations ./packages/db/migrations
COPY --from=build /app/tooling/dist ./tooling/dist
RUN mkdir -p /data/files && chown -R node:node /data
USER node
EXPOSE 8080
CMD ["node", "apps/server/dist/index.js"]
