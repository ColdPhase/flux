// TEST ONLY (C-82, #1645): the shape of a request or an answer on Google's plan path, for comparing the emulation (google-mock.ts) with a
// real sign-in (google-recorder.ts): every key path with its JSON type, arrays merged as `[]`. Never a value: no token, code, address,
// prompt or answer is in a shape. A key that looks like a credential or is longer than 64 characters becomes `<key>`.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const SECRET_KEY = /^(?:ya29\.|1\/\/|eyJ|GOCSPX)|@/;
const keyName = (key: string) => (key.length > 64 || SECRET_KEY.test(key) ? '<key>' : key);
const typeOf = (value: Json) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

function walk(value: Json, path: string, out: Set<string>) {
  out.add(`${path || '.'}:${typeOf(value)}`);
  if (Array.isArray(value)) for (const item of value) walk(item, `${path}[]`, out);
  else if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) walk(inner, `${path}.${keyName(key)}`, out);
}

/** The key paths and types of a JSON value, sorted. */
export function shapeOf(value: unknown): string[] {
  const out = new Set<string>();
  walk(value as Json, '', out);
  return [...out].sort();
}

/** The shape of a body as it was sent: JSON, a form (its field names), each `data:` event of a stream, or only its kind. */
export function bodyShape(raw: string, contentType: string): string[] {
  if (!raw) return [];
  if (/x-www-form-urlencoded/.test(contentType)) return [...new URLSearchParams(raw).keys()].map((key) => `form.${keyName(key)}`).sort();
  if (/event-stream/.test(contentType) || raw.startsWith('data:')) {
    const out = new Set<string>();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try { for (const path of shapeOf(JSON.parse(line.slice(5)))) out.add(`event${path === '.:object' ? ':object' : path}`); } catch { out.add('event:unparsed'); }
    }
    return [...out].sort();
  }
  try { return shapeOf(JSON.parse(raw)); } catch { return [`body:${contentType.split(';')[0] || 'unknown'}`]; }
}

/** One request and its answer, as shapes: what the comparison reads from the emulation and from a real sign-in. */
export interface GoogleShape {
  host: string; method: string; path: string; query: string[]; status: number; sent: string[]; returned: string[];
}

/** The query's parameter names only (the sign-in link and `?alt=sse`). */
export const queryKeys = (search: string) => [...new URLSearchParams(search).keys()].map(keyName).sort();
