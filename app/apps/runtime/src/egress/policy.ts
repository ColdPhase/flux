import { isIP } from 'node:net';
import { RUNTIME_CLIENTS, type RuntimeClient } from '@flux/runtime-protocol';

// `runtime-egress` policy (F-022 "Network"). A slot reaches the internet only through CONNECT to the
// hosts its CLI documents, on port 443, and Flux only through the exact `/mcp` route. These parsers
// see bytes a compromised slot controls, so they are small, strict and fuzz-tested.

/**
 * Claude Code's documented hosts (research 2026-10-05 §2.1). Codex's, recorded from its pinned source
 * (openai/codex rust-v0.160.1, c3e23d4, read 2026-10-16; T6 #281): `auth.openai.com` for sign-in, device
 * codes and token refresh (codex-rs `login/src/server.rs`, `login/src/auth/manager.rs`,
 * `login/src/device_code_auth.rs`); `chatgpt.com` for the ChatGPT backend, its model traffic and the rate
 * limits (`core/src/config/mod.rs` chatgpt_base_url, `model-provider-info/src/lib.rs`); `api.openai.com`
 * for an API-key sign-in (`model-provider-info/src/lib.rs`). Not allowed: telemetry (`ab.chatgpt.com`,
 * off by `analytics.enabled=false`), feedback uploads (Sentry; only on the TUI's /feedback), update checks
 * (GitHub, npm; TUI only and off by `check_for_update_on_startup=false`) and plugin sync (GitHub; plugins off).
 */
export const VENDOR_HOSTS: Record<RuntimeClient, readonly string[]> = {
  claude_code: ['api.anthropic.com', 'claude.ai', 'claude.com', 'platform.claude.com'],
  codex: ['auth.openai.com', 'chatgpt.com', 'api.openai.com'],
  // Antigravity 1.5.26 on a Google sign-in (C-82, #1645; docs/product/research/antigravity-2026-12.md §2a): the token exchange and refresh at
  // `oauth2.googleapis.com`, the account's e-mail at `www.googleapis.com` (`/oauth2/v2/userinfo`), the plan's model and quota service
  // (Code Assist `v1internal`) at `daily-cloudcode-pa.googleapis.com`, observed against Flux's emulation built from the binary on 2026-12-08,
  // and its production name `cloudcode-pa.googleapis.com` in the same binary (inference: one of the two serves a real account). Not allowed:
  // telemetry (`play.googleapis.com/log`; blocked, the run completes, observed) and the self-updater (`*.run.app`; its directory is read-only).
  antigravity: ['oauth2.googleapis.com', 'www.googleapis.com', 'daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'],
};
/**
 * Only the one-shot `runtime-install` reaches the installers' download hosts, on its own network: Claude Code's release bucket, and the
 * Google Cloud Storage host of Antigravity's pinned tarballs (each checked against Flux's pinned sha512, install/pins.ts).
 */
export const INSTALL_HOSTS: readonly string[] = ['downloads.claude.ai', 'storage.googleapis.com'];

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const TARGET = new RegExp(`^(${LABEL}(?:\\.${LABEL})+):443$`);

/** `host:443` with a lower-case DNS name of at least two labels; no IP literal, user info or other port. */
export function parseConnectTarget(target: unknown): { host: string; port: 443 } | null {
  if (typeof target !== 'string' || target.length > 260) return null;
  const match = TARGET.exec(target);
  if (!match) return null;
  const host = match[1]!;
  if (host.length > 253 || isIP(host) || /^[0-9.]+$/.test(host)) return null;
  return { host, port: 443 };
}

export function allowedHosts(clients: readonly RuntimeClient[], options: { includeSignOut?: boolean } = {}): Set<string> {
  // TLS hides the request path: cleanup needs the recorded vendor hosts even after the
  // operator switches clients off. The supervisor still refuses login/status/run then.
  return new Set((options.includeSignOut ? RUNTIME_CLIENTS : clients).flatMap((client) => VENDOR_HOSTS[client]));
}

/** The one Flux route a slot may use: exactly `/mcp`, with the methods of MCP's HTTP transport. */
export function isMcpRequest(method: unknown, url: unknown): boolean {
  return (method === 'POST' || method === 'GET' || method === 'DELETE') && url === '/mcp';
}

function ipv4Parts(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const numbers = parts.map((part) => (/^(0|[1-9][0-9]{0,2})$/.test(part) ? Number(part) : NaN));
  return numbers.every((n) => n >= 0 && n <= 255) ? numbers : null;
}

function publicIpv4([a, b, c]: number[]): boolean {
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;            // this net, private, loopback, multicast, reserved
  if (a === 100 && b! >= 64 && b! <= 127) return false;                      // CGNAT
  if (a === 169 && b === 254) return false;                                 // link-local, cloud metadata
  if (a === 172 && b! >= 16 && b! <= 31) return false;                       // private
  if (a === 192 && b === 168) return false;                                 // private
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;           // IETF, TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false;                      // 6to4 relay
  if (a === 198 && (b === 18 || b === 19)) return false;                    // benchmarking
  if (a === 198 && b === 51 && c === 100) return false;                     // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false;                      // TEST-NET-3
  return true;
}

/** Whether a resolved address is on the public internet (not the LAN, loopback, metadata or reserved). */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const parts = ipv4Parts(address);
    return parts !== null && publicIpv4(parts);
  }
  if (family !== 6) return false;
  const lower = address.toLowerCase();
  const mapped = /^::ffff:([0-9.]+)$/.exec(lower);
  if (mapped) return isPublicAddress(mapped[1]!);
  if (lower === '::' || lower === '::1') return false;
  const first = parseInt(lower.split(':')[0] || '0', 16);
  if ((first & 0xfe00) === 0xfc00) return false;                            // unique local
  if ((first & 0xffc0) === 0xfe80) return false;                            // link-local
  if ((first & 0xff00) === 0xff00) return false;                            // multicast
  if (lower.startsWith('64:ff9b:') || lower.startsWith('2001:db8:') || lower.startsWith('2002:') || lower.startsWith('::')) return false;
  return (first & 0xe000) === 0x2000;                                        // global unicast only
}
