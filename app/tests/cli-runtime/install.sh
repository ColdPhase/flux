#!/bin/sh
# TEST ONLY (#1125, #1645): `runtime-install` of scripts/check_cli_runtime.sh and scripts/check_cli_runtime_antigravity.sh. The check
# already installed the pinned Claude Code (signature-checked) and/or the pinned Antigravity (sha512-checked) into the tools volume with
# Flux's own installer (on a network with the internet; this stack has none). Here each installed binary is checked against the hash the
# installer verified, and its entry becomes the mock wrapper (wrap.c, under the CLI's name).
set -eu
pins=/opt/flux-runtime/apps/runtime/dist/install/pins.js
wrapped=0
tools=/opt/flux-tools/claude
version=$(node -e "import('$pins').then((m) => console.log(m.CLAUDE_CODE.version))")
binary="$tools/versions/$version/claude"
if [ -x "$binary" ]; then
  [ "$(sha256sum "$binary" | cut -d' ' -f1)" = "$(cat "$tools/versions/$version/.verified")" ] || { echo "Claude Code $version does not match its verified hash" >&2; exit 1; }
  # The static wrapper (wrap.c) starts `bin/claude-real`, the verified binary: one program file the CLI's sandbox domain may execute (#1437).
  ln -sfn "../versions/$version/claude" "$tools/bin/claude-real"
  cp /opt/flux-cli-mock/wrap "$tools/bin/.claude-wrapper"
  chmod 0755 "$tools/bin/.claude-wrapper"
  mv -f "$tools/bin/.claude-wrapper" "$tools/bin/claude"
  echo "{\"event\":\"installed\",\"client\":\"claude_code\",\"version\":\"$version\",\"warning\":\"TEST ONLY: real Claude Code wrapped for the vendor mock\"}"
  wrapped=1
fi
agy=/opt/flux-tools/antigravity
version=$(node -e "import('$pins').then((m) => console.log(m.ANTIGRAVITY.version))")
binary="$agy/versions/$version/antigravity"
if [ -x "$binary" ]; then
  # `.verified`: the tarball's pinned sha512, then the binary's own.
  [ "$(sha512sum "$binary" | cut -d' ' -f1)" = "$(sed -n 2p "$agy/versions/$version/.verified")" ] || { echo "Antigravity $version does not match its verified hash" >&2; exit 1; }
  ln -sfn "versions/$version/antigravity" "$agy/antigravity-real"
  cp /opt/flux-cli-mock/wrap "$agy/.antigravity-wrapper"
  chmod 0755 "$agy/.antigravity-wrapper"
  mv -f "$agy/.antigravity-wrapper" "$agy/antigravity"
  echo "{\"event\":\"installed\",\"client\":\"antigravity\",\"version\":\"$version\",\"warning\":\"TEST ONLY: real Antigravity wrapped for the Google emulation\"}"
  wrapped=1
fi
[ "$wrapped" = 1 ] || { echo "No pinned CLI is installed in the tools volume" >&2; exit 1; }
