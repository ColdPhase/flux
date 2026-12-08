import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  agentDefinition, antigravityAllowed, classifyNotice, insideScratch, judgeToolCall, readAntigravityUsage, reduceAntigravityModels, usageVerdict,
} from '../../apps/runtime/src/supervisor/antigravity.js';
import { permissionOption } from '../../apps/runtime/src/supervisor/acp.js';
import { googleSignInReader } from '../../apps/runtime/src/supervisor/device.js';

// C-82 (#1645): the supervisor's pure rules for Antigravity. The real `agy` against the Google emulation is
// scripts/check_cli_runtime_antigravity.sh; these pin what that check cannot reach case by case.

const SCRATCH = '/scratch/0b6f1c2e-4a51-4b8e-9d0a-3f8f2b1d7c10';
const rule = (tools = ['flux_get_conversation', 'flux_create_task'], own = true, web = true) => ({ tools, allowed: antigravityAllowed(own, web), scratch: own ? SCRATCH : null });

describe('the agent definition of a run', () => {
  test('lists only its own tools and the search it may have, and takes the Flux server of session/new', () => {
    const both = agentDefinition(true, true);
    assert.match(both, /^---\nname: flux\n/);
    assert.match(both, /inheritMcp: true/);
    assert.match(both, /tools:\n {2}- run_command\n {2}- read_file\n {2}- write_file\n {2}- edit_file\n {2}- search_web\n---/);
    assert.match(agentDefinition(false, false), /\ntools: \[\]\n/, 'none of its own tools: an empty list, never no list (which is its whole default set)');
    assert.doesNotMatch(agentDefinition(false, true), /run_command|read_file/);
  });
});

describe('a tool call against the run\'s rule', () => {
  test('a Flux tool through call_mcp_tool is Flux\'s only when the run has it, on the flux server', () => {
    const call = (server: string, tool: string) => ({ name: 'call_mcp_tool', rawInput: { ServerName: server, ToolName: tool, Arguments: {} } });
    assert.deepEqual(judgeToolCall(call('flux', 'flux_create_task'), rule()), { kind: 'flux', tool: 'flux_create_task' });
    assert.deepEqual(judgeToolCall(call('flux', 'flux_delete_project'), rule()), { kind: 'local' }, 'a Flux tool outside the run\'s list');
    assert.deepEqual(judgeToolCall(call('github', 'flux_create_task'), rule()), { kind: 'local' }, 'another MCP server');
    assert.deepEqual(judgeToolCall(call('flux', 'rm -rf'), rule()), { kind: 'local' });
  });

  test('any tool of the 60 agy advertises beyond the run\'s is refused', () => {
    for (const name of ['browser_navigate', 'run_workflow', 'send_message', 'schedule', 'swarm', 'read_url_content', 'generate_image', 'list_dir', '']) {
      assert.deepEqual(judgeToolCall({ name, rawInput: {} }, rule()), { kind: 'local' }, name);
    }
    assert.deepEqual(judgeToolCall({ name: 'run_command', rawInput: { CommandLine: 'ls' } }, rule(undefined, false)), { kind: 'local' }, 'no sandbox: no shell');
    assert.deepEqual(judgeToolCall({ name: 'search_web', rawInput: { query: 'lux' } }, rule(undefined, true, false)), { kind: 'local' }, 'web off: no search');
  });

  test('its file tools stay in the run\'s scratch: the stored login, /data and .. are refused', () => {
    const read = (Path: string) => judgeToolCall({ name: 'read_file', rawInput: { Path } }, rule());
    assert.deepEqual(read(`${SCRATCH}/notes.md`), { kind: 'own' });
    // agy takes absolute paths only; a relative one, its home's `~`, a variable or an address could lead to the login (its binary expands `~`).
    for (const path of ['/data/b/antigravity/.gemini/antigravity-cli/antigravity-oauth-token', '~/.gemini/antigravity-cli/antigravity-oauth-token',
      '$HOME/.gemini/antigravity-cli/antigravity-oauth-token', 'file:///data/b/antigravity/.gemini/antigravity-cli/antigravity-oauth-token', 'notes.md',
      `${SCRATCH}/../other/notes.md`, '../notes.md', `${SCRATCH}-other/notes.md`, SCRATCH, '/etc/passwd', '']) {
      assert.deepEqual(read(path), { kind: 'local' }, path);
    }
    // Every argument that names a file counts, whatever its case: a second one cannot carry the login past the first.
    assert.deepEqual(judgeToolCall({ name: 'read_file', rawInput: { Path: `${SCRATCH}/a.md`, path: '/data/b/antigravity/.gemini/antigravity-cli/antigravity-oauth-token' } }, rule()),
      { kind: 'local' });
    assert.deepEqual(judgeToolCall({ name: 'read_file', rawInput: { path: `${SCRATCH}/a.md` } }, rule()), { kind: 'own' });
    assert.deepEqual(judgeToolCall({ name: 'read_file', rawInput: { Path: 7 } }, rule()), { kind: 'local' }, 'a path that is not text');
    assert.deepEqual(judgeToolCall({ name: 'edit_file', rawInput: { Path: `${SCRATCH}/a.md`, Target: '/data/x', Replacement: '~/y' } }, rule()), { kind: 'own' },
      'what an edit replaces is text, not a path');
    assert.deepEqual(judgeToolCall({ name: 'write_file', locations: [{ path: `${SCRATCH}/a.md` }, { path: '/data/b/x' }], rawInput: { Path: `${SCRATCH}/a.md` } }, rule()),
      { kind: 'local' }, 'every path it names must be inside');
    assert.equal(insideScratch(SCRATCH, `${SCRATCH}/a/b.md`), true);
    assert.equal(insideScratch(SCRATCH, SCRATCH), false, 'the scratch itself is not a file in it');
  });

  test('its resource readers only on Flux, Google\'s search with its query', () => {
    assert.deepEqual(judgeToolCall({ name: 'list_resources', rawInput: { ServerName: 'flux' } }, rule()), { kind: 'own' });
    assert.deepEqual(judgeToolCall({ name: 'read_resource', rawInput: { ServerName: 'other', Uri: 'x' } }, rule()), { kind: 'local' });
    const search = judgeToolCall({ name: 'search_web', rawInput: { query: 'camera below 5 lux' } }, rule());
    assert.equal(search.kind, 'search');
  });
});

describe('what agy says when a turn fails', () => {
  test('its notices become the run\'s honest ends', () => {
    assert.equal(classifyNotice('⚠ You have exhausted your quota on this model.'), 'plan_limit');
    assert.equal(classifyNotice('⚠ You have exhausted your capacity on this model. Your quota will reset after 2h0m0s.'), 'plan_limit');
    assert.equal(classifyNotice('⚠ Please sign in again: invalid_grant'), 'sign_in_again');
    assert.equal(classifyNotice('⚠ failed to construct executor: model not found'), 'model_unavailable');
    assert.equal(classifyNotice('⚠ failed to construct executor: something else'), 'crashed');
    assert.equal(classifyNotice('⚠ Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'), 'crashed',
      'Google unreachable is not a sign-in to redo');
  });

  test('`agy usage` says signed in, signed out, refused, or that Google could not be reached', () => {
    assert.equal(usageVerdict(0, '{"status":"SUCCESS","command":{"data":{"groups":[]}}}', ''), 'signed_in');
    assert.equal(usageVerdict(1, '', 'not logged in'), 'signed_out');
    assert.equal(usageVerdict(1, '', 'Error: Eligibility check failed: This account is not eligible for Antigravity.'), 'not_eligible');
    assert.equal(usageVerdict(1, '', 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.'), 'signed_out');
    // Observed with the Code Assist host dropping the connection: the eligibility check fails, but on the network, not on the account.
    assert.equal(usageVerdict(1, '', 'Error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'), 'unreachable');
    for (const words of ['dial tcp 10.0.0.1:443: connect: connection refused', 'Post "https://daily-cloudcode-pa.googleapis.com/…": EOF',
      'lookup oauth2.googleapis.com: no such host', 'context deadline exceeded']) {
      assert.equal(usageVerdict(1, '', words), 'unreachable', words);
    }
    assert.equal(usageVerdict(0, 'not json', ''), 'signed_out');
  });

  test('the plan\'s remaining usage is its most-used bucket, with its reset', () => {
    const usage = readAntigravityUsage(JSON.stringify({ status: 'SUCCESS', command: { data: { groups: [
      { buckets: [{ remaining_fraction: 0.8, reset_time: '2026-12-08T14:00:00Z' }, { remaining_fraction: 0.35, reset_time: '2026-12-09T00:00:00Z' }] },
      { buckets: [{ remaining_fraction: 7 }, { remaining_fraction: 'half' }] },
    ] } } }));
    assert.deepEqual(usage, { leftPercent: 35, window: null, resetsAt: '2026-12-09T00:00:00.000Z' });
    assert.equal(readAntigravityUsage('{}'), null);
    assert.equal(readAntigravityUsage('nope'), null);
  });
});

describe('Google\'s sign-in link in agy\'s own words', () => {
  const LINK = 'https://accounts.google.com/o/oauth2/auth?access_type=offline&client_id=1-x.apps.googleusercontent.com&code_challenge=abc&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&response_type=code&scope=openid&state=s';

  test('is read once, across chunks and colours, and nothing else is', () => {
    const reader = googleSignInReader();
    assert.deepEqual(reader.feed('Open this link in a browser to log in with Google:\r\n\r\n   \u001b[4m'), []);
    assert.deepEqual(reader.feed(`${LINK.slice(0, 50)}`), []);
    assert.deepEqual(reader.feed(`${LINK.slice(50)}\u001b[0m\r\n\r\nEnter the authorization code: `), [{ t: 'signin', e: 'url', url: LINK }]);
    assert.deepEqual(reader.feed(`log in with Google:\n${LINK}\n`), [], 'once');
  });

  test('another host or a link without its words is not Google\'s sign-in', () => {
    assert.deepEqual(googleSignInReader().feed('log in with Google:\n\nhttps://accounts.google.evil.test/o/oauth2/auth?x=1\n'), []);
    assert.deepEqual(googleSignInReader().feed(`Visit ${LINK}\n`), []);
  });
});

describe('a permission request', () => {
  test('is answered once, never with a standing rule the CLI would follow without asking', () => {
    const options = [{ optionId: 'a', kind: 'allow_always' }, { optionId: 'b', kind: 'allow_once' }, { optionId: 'c', kind: 'reject_always' }, { optionId: 'd', kind: 'reject_once' }];
    assert.equal(permissionOption(options, 'allow'), 'b');
    assert.equal(permissionOption(options, 'reject'), 'd');
    assert.equal(permissionOption([{ optionId: 'a', kind: 'allow_always' }], 'allow'), 'a', 'the only one of its kind');
    assert.equal(permissionOption([{ optionId: 'a', kind: 'allow_once' }], 'reject'), null, 'none of its kind: cancelled');
  });
});

describe('the models of a Google account', () => {
  test('come from session/new, each once, the account\'s default marked', () => {
    const models = reduceAntigravityModels({ models: { currentModelId: 'gemini-b', availableModels: [{ modelId: 'gemini-a', name: 'Gemini A' },
      { modelId: 'gemini-b', name: 'Gemini B' }, { modelId: 'gemini-a', name: 'again' }, { modelId: 'bad id with spaces', name: 'x' }] } });
    assert.deepEqual(models.map((model) => [model.id, model.name, model.default]), [['gemini-a', 'Gemini A', false], ['gemini-b', 'Gemini B', true]]);
    assert.deepEqual(reduceAntigravityModels(null), []);
  });
});
