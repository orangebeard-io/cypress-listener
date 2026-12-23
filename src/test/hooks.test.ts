import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import OrangebeardCypressReporter from '../reporter/OrangebeardCypressReporter';

// The event sequences below were recorded from a real `cypress run` (15.5.0). Cypress differs from
// plain Mocha: `pass` and `test end` arrive after the afterEach hooks, but `fail` arrives before them.

function setup() {
  const R: any = OrangebeardCypressReporter;
  const report: string[] = [];
  const names = new Map<string, string>();
  let n = 0;

  const register = (prefix: string, name: string) => {
    const id = `${prefix}${++n}`;
    names.set(id, name);
    return id;
  };

  R.disabled = false;
  R.testRun = 'run-uuid';
  R.testNameToUUID = new Map();
  R.inflight = new Set();
  R.activeSuites = [{ tempId: 'suite-uuid', name: 'My Suite', cyId: 's1' }];
  R.activeTests = [];
  R.activeSteps = [];
  R.client = {
    startTest: (p: any) => {
      report.push(`start ${p.testType} ${p.testName}`);
      return register('t', p.testName);
    },
    finishTest: (id: string, p: any) => report.push(`finish ${names.get(id)} ${p.status}`),
    startStep: (p: any) => {
      report.push(`step ${p.stepName} in ${names.get(p.testUUID)}`);
      return register('s', p.stepName);
    },
    finishStep: (id: string, p: any) => report.push(`finish ${names.get(id)} ${p.status}`),
    log: (p: any) => {
      const line = `log ${p.logLevel} on ${names.get(p.stepUUID ?? p.testUUID)}`;
      // one error yields several log entries (message, stack); record it once
      if (report[report.length - 1] !== line) report.push(line);
      return 'log-uuid';
    },
  };

  const reporter: any = Object.create((OrangebeardCypressReporter as any).prototype);
  reporter.options = {};
  reporter.runner = new EventEmitter();
  reporter.commandStepTracker = { cleanupDanglingSteps: () => {} };
  reporter.registerTestEvents();

  return { runner: reporter.runner as EventEmitter, report };
}

const aTest = (state?: string) => ({ type: 'test', title: 'my test', id: 'r3', state });
const aHook = (hookName: string) => ({ type: 'hook', title: `"${hookName}" hook`, hookName });
const hookFailure = (hookName: string) => ({ type: 'test', title: `"${hookName}" hook for "my test"`, state: 'failed' });
const err = new Error('boom');

const BEFORE_EACH = '"before each" hook';
const AFTER_EACH = '"after each" hook';

function runHook(runner: EventEmitter, hookName: string) {
  runner.emit('hook', aHook(hookName));
  runner.emit('hook end', aHook(hookName));
}

test('afterEach of a failed test is reported as a step of that test', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runner.emit('fail', aTest('failed'), err);
  runHook(runner, 'after each');
  runner.emit('test end', aTest('failed'));

  assert.deepEqual(report, [
    'start TEST my test',
    'log ERROR on my test',
    `step ${AFTER_EACH} in my test`,
    `finish ${AFTER_EACH} PASSED`,
    'finish my test FAILED',
  ]);
});

test('failing afterEach after a failed test is a failed step, not a separate BEFORE item', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runner.emit('fail', aTest('failed'), err);
  runner.emit('hook', aHook('after each'));
  runner.emit('fail', hookFailure('after each'), err);
  runner.emit('test end', aTest('failed'));

  assert.deepEqual(report, [
    'start TEST my test',
    'log ERROR on my test',
    `step ${AFTER_EACH} in my test`,
    `log ERROR on ${AFTER_EACH}`,
    `finish ${AFTER_EACH} FAILED`,
    'finish my test FAILED',
  ]);
});

test('failing afterEach after a passing test body fails the step and the test', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runner.emit('hook', aHook('after each'));
  runner.emit('fail', hookFailure('after each'), err);
  runner.emit('test end', aTest('failed'));

  assert.deepEqual(report, [
    'start TEST my test',
    `step ${AFTER_EACH} in my test`,
    `log ERROR on ${AFTER_EACH}`,
    `finish ${AFTER_EACH} FAILED`,
    'finish my test FAILED',
  ]);
});

test('failing beforeEach is a failed step, and the afterEach that follows is still reported', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runner.emit('hook', aHook('before each'));
  runner.emit('fail', hookFailure('before each'), err);
  runHook(runner, 'after each');
  runner.emit('test end', aTest('failed'));

  assert.deepEqual(report, [
    'start TEST my test',
    `step ${BEFORE_EACH} in my test`,
    `log ERROR on ${BEFORE_EACH}`,
    `finish ${BEFORE_EACH} FAILED`,
    `step ${AFTER_EACH} in my test`,
    `finish ${AFTER_EACH} PASSED`,
    'finish my test FAILED',
  ]);
});

test('after all hook running while a failed test is still open does not disturb that test', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runner.emit('fail', aTest('failed'), err);
  runHook(runner, 'after all');
  runner.emit('test end', aTest('failed'));

  assert.deepEqual(report, [
    'start TEST my test',
    'log ERROR on my test',
    'start AFTER "after all" hook',
    'finish "after all" hook PASSED',
    'finish my test FAILED',
  ]);
});

test('failing after all hook closes both the hook item and the last test', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runner.emit('hook', aHook('after all'));
  runner.emit('fail', hookFailure('after all'), err);
  runner.emit('test end', aTest('failed'));

  assert.deepEqual(report, [
    'start TEST my test',
    'start AFTER "after all" hook',
    'log ERROR on "after all" hook',
    'finish "after all" hook FAILED',
    'finish my test FAILED',
  ]);
});

test('passing test with hooks is finished exactly once', () => {
  const { runner, report } = setup();

  runner.emit('test', aTest());
  runHook(runner, 'before each');
  runHook(runner, 'after each');
  runner.emit('pass', aTest('passed'));
  runner.emit('test end', aTest('passed'));

  assert.deepEqual(report, [
    'start TEST my test',
    `step ${BEFORE_EACH} in my test`,
    `finish ${BEFORE_EACH} PASSED`,
    `step ${AFTER_EACH} in my test`,
    `finish ${AFTER_EACH} PASSED`,
    'finish my test PASSED',
  ]);
});

test('passing all-hook is PASSED even when Cypress copies a failed test state onto it', () => {
  for (const hookName of ['before all', 'after all']) {
    const { runner, report } = setup();
    const hook = { ...aHook(hookName), state: 'failed' };

    runner.emit('hook', hook);
    runner.emit('hook end', hook);

    assert.equal(report[report.length - 1], `finish "${hookName}" hook PASSED`);
  }
});

test('the hooks in which the browser commands send their data are not reported', () => {
  const { runner, report } = setup();
  const each = '"after each" hook: send to Orangebeard';
  const all = '"after all" hook: send to Orangebeard';

  runner.emit('test', aTest());
  for (const title of [each, all]) {
    runner.emit('hook', { type: 'hook', title, hookName: title.includes('each') ? 'after each' : 'after all' });
    runner.emit('hook end', { type: 'hook', title, hookName: title.includes('each') ? 'after each' : 'after all' });
  }
  runner.emit('pass', aTest('passed'));

  assert.deepEqual(report, ['start TEST my test', 'finish my test PASSED']);
});
