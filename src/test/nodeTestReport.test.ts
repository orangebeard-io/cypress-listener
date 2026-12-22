import test from 'node:test';
import assert from 'node:assert/strict';

import { reportTestEvents } from './support/nodeTestReport';

const file = '/repo/dist/test/utils.test.js';

async function* events(...items: any[]) {
  yield* items;
}

function fakeClient(calls: any[]) {
  let n = 0;
  const record =
    (name: string) =>
    (...args: any[]) => {
      calls.push([name, ...args]);
      n += 1;
      return name === 'startSuite' ? [`${name}-${n}`] : `${name}-${n}`;
    };

  return {
    startTestRun: record('startTestRun'),
    startSuite: record('startSuite'),
    startTest: record('startTest'),
    finishTest: record('finishTest'),
    log: record('log'),
    finishTestRun: async (...args: any[]) => {
      calls.push(['finishTestRun', ...args]);
    },
  } as any;
}

const settings = { testset: 'my set', description: 'desc', attributes: [{ key: 'pipeline', value: 'release' }] };
const of = (calls: any[], name: string) => calls.filter(([n]) => n === name);

test('reportTestEvents reports one suite per file and maps the test statuses', async () => {
  const calls: any[] = [];
  await reportTestEvents(
    events(
      { type: 'test:pass', data: { name: 'ok', file, details: { duration_ms: 50 } } },
      { type: 'test:pass', data: { name: 'skipped', file, skip: true, details: { duration_ms: 0 } } },
      { type: 'test:fail', data: { name: 'todo', file, todo: 'later', details: { duration_ms: 0 } } },
      { type: 'test:fail', data: { name: 'bad', file, details: { duration_ms: 1, error: { cause: new Error('boom') } } } },
      { type: 'test:pass', data: { name: 'a describe', file, details: { duration_ms: 1, type: 'suite' } } },
    ),
    fakeClient(calls),
    settings,
  );

  const [, run] = of(calls, 'startTestRun')[0];
  assert.equal(run.testSetName, 'my set');
  assert.equal(run.description, 'desc');
  assert.deepEqual(run.attributes, settings.attributes);
  assert.deepEqual(of(calls, 'startSuite').map(([, s]) => s.suiteNames), [['utils']]);
  assert.deepEqual(of(calls, 'startTest').map(([, t]) => t.testName), ['ok', 'skipped', 'todo', 'bad']);
  assert.deepEqual(of(calls, 'finishTest').map(([, , t]) => t.status), ['PASSED', 'SKIPPED', 'SKIPPED', 'FAILED']);

  const elapsed = Date.parse(of(calls, 'finishTest')[0][2].endTime) - Date.parse(of(calls, 'startTest')[0][1].startTime);
  assert.equal(elapsed, 50);

  assert.equal(of(calls, 'log').length, 1);
  assert.match(of(calls, 'log')[0][1].message, /boom/);
  assert.equal(calls[calls.length - 1][0], 'finishTestRun');
});

test('reportTestEvents consumes all events when Orangebeard is not configured', async () => {
  let consumed = 0;
  async function* source() {
    for (let i = 0; i < 3; i += 1) {
      consumed += 1;
      yield { type: 'test:pass', data: { name: `t${i}`, file, details: { duration_ms: 1 } } };
    }
  }

  await reportTestEvents(source(), null, settings);
  assert.equal(consumed, 3);
});

test('reportTestEvents never lets a reporting problem fail the test run', async () => {
  const client = fakeClient([]);
  client.startTest = () => {
    throw new Error('reporting is broken');
  };
  await reportTestEvents(
    events({ type: 'test:pass', data: { name: 'ok', file, details: { duration_ms: 1 } } }),
    client,
    settings,
  );
});
