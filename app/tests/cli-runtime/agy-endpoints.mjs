// TEST ONLY (C-82, #1645): what the pinned Antigravity binary names of Google's plan path, read from its bytes: the Code Assist `v1internal`
// methods, the Code Assist hosts, the OAuth endpoints and scopes, and the OAuth client id (public; its secret is never read or printed).
// scripts/check_cli_runtime_antigravity.sh compares this with google-endpoints.json, which the emulation (app/tests/app/support/google-mock.ts)
// was built against: a new pinned version that names other endpoints fails the check until the emulation and the list follow it.
//
//   node agy-endpoints.mjs <binary>            prints the reading as JSON
//   node agy-endpoints.mjs <binary> <list>     prints only the differences from the list, and exits 1 when there are any
/* global process, console */
import { readFileSync } from 'node:fs';

const [binary, listFile] = process.argv.slice(2);
const bytes = readFileSync(binary).toString('latin1');
const all = (pattern) => [...new Set([...bytes.matchAll(pattern)].map((match) => match[1] ?? match[0]))].sort();
const reading = {
  v1internal: all(/v1internal:([a-zA-Z]+)/g),
  codeAssistHosts: all(/\b((?:[a-z]+-)*cloudcode-pa(?:\.sandbox)?\.googleapis\.com)/g),
  oauth: all(/(https:\/\/(?:accounts\.google\.com\/o\/oauth2\/[a-z/]+|oauth2\.googleapis\.com\/[a-z]+|www\.googleapis\.com\/oauth2\/v[0-9]\/[a-z]+))/g),
  scopes: all(/(https:\/\/www\.googleapis\.com\/auth\/[a-z.-]+)/g),
  clientIds: all(/([0-9]{6,}-[a-z0-9]{20,}\.apps\.googleusercontent\.com)/g),
  redirects: all(/(https:\/\/antigravity\.google\/oauth-callback)/g),
};
if (!listFile) { console.log(JSON.stringify(reading, null, 2)); process.exit(0); }
const list = JSON.parse(readFileSync(listFile, 'utf8')).binary;
let differences = 0;
for (const key of Object.keys(reading)) {
  const want = new Set(list[key] ?? []);
  const have = new Set(reading[key]);
  for (const value of have) if (!want.has(value)) { console.log(`+ ${key} ${value}`); differences += 1; }
  for (const value of want) if (!have.has(value)) { console.log(`- ${key} ${value}`); differences += 1; }
}
console.log(differences ? `DRIFT=${differences}` : 'DRIFT=0');
process.exit(differences ? 1 : 0);
