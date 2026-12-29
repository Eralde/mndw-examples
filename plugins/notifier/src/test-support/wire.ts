import {readFileSync} from 'node:fs';

// The answers the Lua backend gives, recorded by test/backend (config.scenario.js and queue.host.js).
const GOLDEN_DIR = 'test/wire';

export type Body = Record<string, any>;

/** One recorded answer of the backend; a copy, so a test can change it. */
export function golden(name: string): Body {
  return JSON.parse(readFileSync(`${GOLDEN_DIR}/${name}.golden.json`, 'utf8')) as Body;
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
}
