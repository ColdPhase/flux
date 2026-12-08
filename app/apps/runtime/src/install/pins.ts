import { fileURLToPath } from 'node:url';

// The CLI versions this Flux release runs (F-022 "Operator duties": each release pins the versions its
// flag contract check passed; nothing updates itself). Codex is pinned in docker/Dockerfile, where the
// runtime image downloads it with a checksum.
//
// Claude Code 2.1.285 was the `stable` channel on 2026-10-05 (https://downloads.claude.ai/claude-code-releases/stable)
// and is after 2.1.248, which `--restricted` needs. The fingerprint is the one Anthropic's setup page
// publishes under "Binary integrity and code signing" (retrieved 2026-10-05); the key file beside this
// code was fetched from https://downloads.claude.ai/keys/claude-code.asc the same day and has it.
// The flag contract check against these pins is opt-in and has not run yet (unverified).
export const CLAUDE_CODE = {
  version: '2.1.285',
  releases: 'https://downloads.claude.ai/claude-code-releases',
  signingKeyFingerprint: '31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE',
  signingKeyFile: fileURLToPath(new URL('../../keys/claude-code-release.asc', import.meta.url)),
} as const;

// Antigravity 1.5.26 (C-82, #1645) was the version Google's installer (https://antigravity.google/cli/install.sh) offered on 2026-12-08.
// Google publishes no signature, only a sha512 in each platform's manifest (`<updater>/manifest/linux_<arch>_musl.json`); Flux pins those
// two values here (copies of the manifests: docs/product/research/evidence/antigravity-2026-12/manifests/), so a changed file is refused
// whatever the manifest says then. Each tarball holds one file, the static `antigravity` binary.
export const ANTIGRAVITY = {
  version: '1.5.26',
  builds: {
    x64: {
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.26-5842117080252416/linux-x64-musl/cli_linux_x64_musl.tar.gz',
      sha512: '5a4431a730ec72f8bd6e049bc921ca34d310eb6c785f0796c64c08e210cd529c9c6fedee9386653e2dc1820e819341988473114ccc4b597f2159907d00435cb6',
    },
    arm64: {
      url: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.26-5842117080252416/linux-arm-musl/cli_linux_arm64_musl.tar.gz',
      sha512: '8e4fed4ceacc980cdaeafbaa94783073e5a6ce6e7e82dde276c03b35f5c7c7b853b19b88d9ec733c216c0f55968377fbb5becbb10a8f6bbad1d5c48e77e373a1',
    },
  },
  /** The largest download accepted: the x64 tarball is 101.2 MB, the arm64 one 94.9 MB (both downloaded and hashed on 2026-12-08). */
  maxDownloadBytes: 160 * 1024 * 1024,
  /** The largest unpacked binary accepted: 287 MB on x64, 272 MB on arm64. */
  maxBinaryBytes: 400 * 1024 * 1024,
} as const;
