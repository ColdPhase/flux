/*
 * TEST ONLY (#1125, #1437; scripts/check_cli_runtime.sh): the wrapper that points the REAL pinned CLIs at the local vendor mock
 * (app/tests/app/support/cli-vendor-mock.ts), as codex.sh and claude.sh did. It is a static program, not a script, so the CLI's
 * sandbox domain (native/sandbox.c `cli`) holds what production holds and nothing more: this one file, the real CLI's own file
 * and that file's loader. No /bin/sh and no directory is executable there. Its name says which CLI it starts:
 *
 *   codex   the real Codex at /opt/flux-cli-mock/codex: the model and ChatGPT backend by `-c` (`openai_base_url`, `chatgpt_base_url`,
 *           after the `exec` subcommand when there is one), sign-in by `--experimental_issuer` with `--device-auth`, token refresh and
 *           revocation by Codex's own override variables.
 *   claude  the real Claude Code at /opt/flux-tools/claude/bin/claude-real (a link the install step makes to the verified binary):
 *           its model host the mock, and the API key the check wrote into the person's CLI home, if any.
 *   antigravity  the real Antigravity at /opt/flux-tools/antigravity/antigravity-real (C-82, #1645; a link to the verified binary):
 *           Google's hosts are the `googlemock` service under their own names (Docker aliases), reached directly (NO_PROXY), and the
 *           per-run test CA that signed its certificate is the only one trusted (SSL_CERT_FILE). Everything else (telemetry) still goes
 *           through runtime-egress, which has no way out.
 *
 * The supervisor's argv and environment reach the CLI unchanged otherwise.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MOCK "http://providermock:8095"

static void add_no_proxy_host(const char *name, const char *host) {
  const char *now = getenv(name);
  char value[4096];
  snprintf(value, sizeof(value), "%s%s%s", now && *now ? now : "", now && *now ? "," : "", host);
  setenv(name, value, 1);
}

static void add_no_proxy(const char *name) { add_no_proxy_host(name, "providermock"); }

static int codex(int argc, char **argv) {
  static const char *real = "/opt/flux-cli-mock/codex";
  setenv("CODEX_REFRESH_TOKEN_URL_OVERRIDE", MOCK "/cli/auth/oauth/token", 1);
  setenv("CODEX_REVOKE_TOKEN_URL_OVERRIDE", MOCK "/cli/auth/oauth/revoke", 1);
  int device = 0;
  for (int i = 1; i < argc; i += 1) if (strcmp(argv[i], "--device-auth") == 0) device = 1;
  char **next = calloc((size_t)argc + 8, sizeof(char *));
  if (!next) return 1;
  int n = 0, from = 1;
  next[n++] = (char *)real;
  if (argc > 1 && strcmp(argv[1], "exec") == 0) { next[n++] = "exec"; from = 2; }
  next[n++] = "-c";
  next[n++] = "openai_base_url=\"" MOCK "/cli/openai/v1\"";
  next[n++] = "-c";
  next[n++] = "chatgpt_base_url=\"" MOCK "/cli/chatgpt/backend-api/\"";
  for (int i = from; i < argc; i += 1) next[n++] = argv[i];
  if (device) { next[n++] = "--experimental_issuer"; next[n++] = MOCK "/cli/auth"; }
  next[n] = NULL;
  execv(real, next);
  fprintf(stderr, "wrap: cannot start %s: %s\n", real, strerror(errno));
  return 126;
}

static int antigravity(char **argv) {
  static const char *real = "/opt/flux-tools/antigravity/antigravity-real";
  static const char *hosts[] = { "oauth2.googleapis.com", "www.googleapis.com", "daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com" };
  for (size_t i = 0; i < sizeof(hosts) / sizeof(*hosts); i += 1) { add_no_proxy_host("NO_PROXY", hosts[i]); add_no_proxy_host("no_proxy", hosts[i]); }
  setenv("SSL_CERT_FILE", "/opt/flux-cli-mock-google/ca.pem", 1);
  argv[0] = (char *)real;
  execv(real, argv);
  fprintf(stderr, "wrap: cannot start %s: %s\n", real, strerror(errno));
  return 126;
}

static int claude(int argc, char **argv) {
  static const char *real = "/opt/flux-tools/claude/bin/claude-real";
  (void)argc;
  const char *home = getenv("CLAUDE_CONFIG_DIR");
  char path[4096];
  snprintf(path, sizeof(path), "%s/flux-mock-api-key", home ? home : "/nonexistent");
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd >= 0) {
    char key[1024];
    ssize_t got = read(fd, key, sizeof(key) - 1);
    close(fd);
    if (got > 0) {
      while (got > 0 && (key[got - 1] == '\n' || key[got - 1] == '\r')) got -= 1;
      key[got] = 0;
      setenv("ANTHROPIC_API_KEY", key, 1);
    }
  }
  setenv("ANTHROPIC_BASE_URL", MOCK "/cli/anthropic", 1);
  argv[0] = (char *)real;
  execv(real, argv);
  fprintf(stderr, "wrap: cannot start %s: %s\n", real, strerror(errno));
  return 126;
}

int main(int argc, char **argv) {
  add_no_proxy("NO_PROXY");
  add_no_proxy("no_proxy");
  const char *name = strrchr(argv[0], '/');
  name = name ? name + 1 : argv[0];
  if (strcmp(name, "codex") == 0) return codex(argc, argv);
  if (strcmp(name, "claude") == 0) return claude(argc, argv);
  if (strcmp(name, "antigravity") == 0) return antigravity(argv);
  fprintf(stderr, "wrap: called as %s, not codex, claude or antigravity\n", name);
  return 2;
}
