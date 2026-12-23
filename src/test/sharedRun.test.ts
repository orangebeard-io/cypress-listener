import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveSharedRun } from '../reporter/sharedRun';

const RUN = '11111111-1111-1111-1111-111111111111' as const;
const NEW_RUN = '22222222-2222-2222-2222-222222222222' as const;

function resolveWith(...states: any[]) {
  let started = 0;
  const decision = resolveSharedRun(RUN, {
    getState: async () => {
      const state = states.shift();
      if (state instanceof Error) throw state;
      return state;
    },
    startNewRun: async () => {
      started += 1;
      return NEW_RUN;
    },
    unknownRetryDelayMs: 1,
  });
  return decision.then((result) => ({ result, started, statesLeft: states.length }));
}

const joined = { testRunUUID: RUN, startedHere: false };
const replaced = { testRunUUID: NEW_RUN, startedHere: true };

for (const [name, states, expected] of [
  ['joins a running run', ['RUNNING'], joined],
  ['joins when there is no usable answer', [null], joined],
  ['replaces a finished run', ['FINISHED'], replaced],
  ['replaces a processed run', ['PROCESSED'], replaced],
  ['joins a run that is only known at the second check', ['UNKNOWN', 'RUNNING'], joined],
  ['replaces a run that stays unknown', ['UNKNOWN', 'UNKNOWN'], replaced],
  ['joins when the second check gives no usable answer', ['UNKNOWN', null], joined],
  ['joins when the check fails', [new Error('failed')], joined],
  ['joins when the second check fails', ['UNKNOWN', new Error('failed')], joined],
] as Array<[string, any[], any]>) {
  test(`resolveSharedRun ${name}`, async () => {
    const { result, started, statesLeft } = await resolveWith(...states);
    assert.deepEqual(result, expected);
    assert.equal(started, expected.startedHere ? 1 : 0);
    assert.equal(statesLeft, 0);
  });
}
