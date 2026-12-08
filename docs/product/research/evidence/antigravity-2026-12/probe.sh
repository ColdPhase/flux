#!/bin/sh
# Antigravity CLI probe (2026-12-08, #1645). Downloads agy 1.5.26 (linux x64 musl, the runtime image's libc), checks it against
# the sha512 in manifests/, and runs it offline against mock_gemini.py, locked down like Flux's runtime: read-only root, tmpfs
# home and /tmp, no capabilities, no-new-privileges, 1 CPU, 1 GiB, an internal network whose only peer is the mock. The
# Gemini API-key mode (`modelProvider: gemini`) stands in for a plan, which needs a Google sign-in. Outputs go to $OUT.
# Usage: probe.sh --mock, then probe.sh <name> <setup shell> <agy args...>. The runs in runs.txt were, with
#   G='printf "%s" "{\"modelProvider\":\"gemini\"}" > ~/.gemini/antigravity-cli/settings.json; export GEMINI_API_KEY=probe-key GOOGLE_GEMINI_BASE_URL=http://mock:8080'
#   A='mkdir -p /work/.agents/agents && cp /out/agent-flux.md /work/.agents/agents/flux.md'
#   M='printf "%s" "{\"mcpServers\":{\"flux\":{\"serverUrl\":\"http://mock:8090/mcp\",\"headers\":{\"Authorization\":\"Bearer run-token\"},\"tools\":{\"flux_echo\":{\"eager\":true}}}}}" > ~/.gemini/config/mcp_config.json'
#   probe.sh p2-default "$G; <M with Bearer \${FLUX_MCP_TOKEN} and no tools map>" -p "Call the flux_echo tool with the text hello." --output-format stream-json --dangerously-skip-permissions --print-timeout 40s
#   probe.sh p4-agent "$G; $M; $A" <the same> --agent flux        (p3: agent-flux.md with excludeDefaultComponents: true)
#   probe.sh p6-shell "$G; $A; <a logging bash first on PATH>" -p "RUNCMD please" --agent flux ...   (command line in $OUT/cmd.txt)
#   probe.sh p8-acp "$G; $A; cd /work; timeout 60 node /out/acp-client.mjs" --version
set -eu
D=$(cd "$(dirname "$0")" && pwd)
OUT=${OUT:-${XDG_CACHE_HOME:-$HOME/.cache}/flux-agy-probe/out}
BIN=${BIN:-${XDG_CACHE_HOME:-$HOME/.cache}/flux-agy-probe/agy}
mkdir -p "$OUT" "$BIN"
if [ ! -x "$BIN/antigravity" ]; then
  url=$(sed -n 's/.*"url": "\(.*\)".*/\1/p' "$D/manifests/linux_amd64_musl.json")
  sum=$(sed -n 's/.*"sha512": "\(.*\)".*/\1/p' "$D/manifests/linux_amd64_musl.json")
  curl -fsS -o "$BIN/cli.tar.gz" "$url"
  echo "$sum  $BIN/cli.tar.gz" | sha512sum -c -
  tar -xzf "$BIN/cli.tar.gz" -C "$BIN"
fi
if [ "${1:-}" = --mock ]; then
  docker network create --internal agv-probe >/dev/null 2>&1 || true
  docker rm -f agv-mock >/dev/null 2>&1 || true
  docker run -d --name agv-mock --network agv-probe --network-alias mock -v "$OUT":/out:z \
    -v "$D/mock_gemini.py":/mock.py:ro,z python:3.12-alpine python3 -u /mock.py /out >/dev/null
  exit 0
fi
name=$1; setup=$2; shift 2
cp "$D/agent-flux.md" "$D/acp-client.mjs" "$OUT/"
docker run --rm --network agv-probe --read-only \
  --tmpfs /home/p:size=512m,exec,uid=1000,gid=1000 --tmpfs /tmp:size=256m,uid=1000,gid=1000 \
  --tmpfs /work:size=64m,uid=1000,gid=1000 -w /work --cap-drop ALL --security-opt no-new-privileges \
  --cpus 1 --memory 1g --pids-limit 512 -u 1000:1000 -e HOME=/home/p \
  -v "$BIN":/opt/agy:ro,Z -v "$OUT":/out:z node:24-alpine sh -c "
    mkdir -p ~/.gemini/antigravity-cli ~/.gemini/config
    $setup
    /usr/bin/time -v -o /out/$name.time timeout 60 /opt/agy/antigravity \"\$@\" < /dev/null > /out/$name.stdout 2> /out/$name.stderr
    echo exit \$? > /out/$name.exit
    cat ~/.gemini/antigravity-cli/log/*.log > /out/$name.clilog 2>/dev/null || true
  " sh "$@"
echo "== $name: $(cat "$OUT/$name.exit")"
