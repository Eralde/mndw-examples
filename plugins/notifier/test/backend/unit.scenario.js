// The pure parts of the backend (rules, queue, channels, messages), checked inside the real Lua host by
// unit/main.lua. The test only reads the verdict, so a failure names the check that broke.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {call} from './lib.js';

test('the rules, the queue limits, the reading of answers and the message texts hold', async () => {
  const answer = await call('GET', '/run');

  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.failures, []);
  assert.ok(answer.body.passed > 250, `only ${answer.body.passed} checks ran`);
});
