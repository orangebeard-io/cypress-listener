import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

const PROJECT = path.resolve(__dirname, '../../cypress-e2e');

type Item = { name: string; parent?: string; start: number; end?: number; status?: string; logs: string[] };

/** Accepts everything a listener reports, and remembers the tests, steps and logs. */
async function startOrangebeardMock() {
  const items = new Map<string, Item>();

  const server = createServer((request, response) => {
    let text = '';
    request.on('data', (chunk) => (text += chunk));
    request.on('end', () => {
      const route = request.url!.replace(/^.*\/v3\/[^/]+\//, '');
      const body = text && request.headers['content-type']?.includes('json') ? JSON.parse(text) : {};
      let answer: unknown = randomUUID();

      if (route === 'suite/start') {
        answer = body.suiteNames.map((name: string) => ({ suiteUUID: randomUUID(), localSuiteName: name, fullSuitePath: [name] }));
      } else if (route === 'test/start' || route === 'step/start') {
        items.set(answer as string, {
          name: body.testName ?? body.stepName,
          parent: body.testUUID,
          start: Date.parse(body.startTime),
          logs: [],
        });
      } else if (/^(test|step)\/finish\//.test(route)) {
        const item = items.get(route.split('/').pop()!);
        if (item) Object.assign(item, { status: body.status, end: Date.parse(body.endTime) });
      } else if (route.startsWith('log')) {
        for (const log of [body].flat()) items.get(log.stepUUID ?? log.testUUID)?.logs.push(log.message);
      } else if (route.startsWith('test-run/finish')) {
        answer = { testRunId: 1, status: 'ACCEPTED' };
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(answer));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    items,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

async function runCypress(extraArguments: string[] = []) {
  const orangebeard = await startOrangebeardMock();
  const env: NodeJS.ProcessEnv = {};
  // Not our own settings: this must never report to the real Orangebeard
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(ORANGEBEARD_|ELECTRON_RUN_AS_NODE|NODE_TEST_CONTEXT)/i.test(key)) env[key] = value;
  }
  Object.assign(env, {
    ORANGEBEARD_ENDPOINT: orangebeard.endpoint,
    ORANGEBEARD_PROJECT: 'mock',
    ORANGEBEARD_TOKEN: 'mock',
    ORANGEBEARD_TESTSET: 'browser-commands',
  });

  try {
    const cypress = path.join(path.dirname(require.resolve('cypress/package.json')), 'bin', 'cypress');
    const child = spawn(process.execPath, [cypress, 'run', '--project', PROJECT, ...extraArguments], { env, cwd: os.tmpdir() });
    let output = '';
    child.stdout.on('data', (data) => (output += data));
    child.stderr.on('data', (data) => (output += data));
    const failures = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });

    const all = [...orangebeard.items.entries()];
    const tests = all.filter(([, item]) => !item.parent);
    const describeSteps = (name: string) => {
      const id = tests.find(([, item]) => item.name === name)?.[0];
      return all.filter(([, item]) => item.parent === id).map(([, item]) => item);
    };
    return { failures, output, tests: tests.map(([, item]) => item), stepsOf: describeSteps };
  } finally {
    orangebeard.close();
  }
}

const summary = (items: Item[]) => items.map((item) => `${item.name} ${item.status}`);

test('real Cypress run reports commands as steps, without affecting the tests', { timeout: 120_000 }, async () => {
  const { failures, output, tests, stepsOf } = await runCypress();

  assert.equal(failures, 1, output);
  assert.deepEqual(summary(tests), [
    '"before all" hook PASSED',
    'wrap PASSED',
    'log PASSED',
    'query PASSED',
    'hidden PASSED',
    'fails FAILED',
    'last PASSED',
    '"after all" hook PASSED',
  ]);

  const hook = '"before each" hook PASSED';
  assert.deepEqual(summary(stepsOf('"before all" hook')), ['log PASSED']);
  assert.deepEqual(summary(stepsOf('wrap')), [hook, 'wrap PASSED', 'wrap PASSED', 'assert PASSED']);
  assert.deepEqual(summary(stepsOf('log')), [hook, 'wrap PASSED', 'log PASSED']);
  assert.deepEqual(summary(stepsOf('query')), [hook, 'wrap PASSED', 'document PASSED', 'its PASSED', 'assert PASSED']);
  assert.deepEqual(summary(stepsOf('hidden')), [hook, 'wrap PASSED']);
  assert.deepEqual(summary(stepsOf('fails')), [hook, 'wrap PASSED', 'wrap PASSED', 'assert FAILED']);
  assert.deepEqual(summary(stepsOf('last')), [hook, 'wrap PASSED', 'wrap PASSED']);
  assert.deepEqual(summary(stepsOf('"after all" hook')), ['wrap PASSED']);

  assert.ok(tests.find((item) => item.name === 'log')!.logs.some((message) => message.includes('hello {"a":1}')));

  // Sent together after the test, but with the times at which they really ran
  const failing = tests.find((item) => item.name === 'fails')!;
  for (const step of stepsOf('fails')) {
    assert.ok(step.start >= failing.start && step.end! >= step.start && step.end! <= failing.end!, JSON.stringify(step));
  }
  const [, , wrapped] = stepsOf('fails');
  assert.ok(wrapped.end! - wrapped.start >= 30, `the retried command took ${wrapped.end! - wrapped.start} ms`);
});

test('real Cypress run without command steps still reports cy.log', { timeout: 120_000 }, async () => {
  const { failures, output, tests, stepsOf } = await runCypress(['--expose', 'steps=false']);

  assert.equal(failures, 1, output);
  assert.deepEqual(summary(stepsOf('log')), ['"before each" hook PASSED']);
  assert.ok(tests.find((item) => item.name === 'log')!.logs.some((message) => message.includes('hello {"a":1}')));
});
