import test from 'node:test';
import assert from 'node:assert/strict';

import { registerOrangebeardCommands } from '../commands';

type Hooks = Record<'afterEach' | 'after', { title: string; run: () => void }>;

/** A minimal stand-in for the Cypress browser globals. */
function setup(options?: { captureCypressCommandSteps?: boolean }) {
  const listeners: Record<string, (...args: any[]) => void> = {};
  const overwritten: Record<string, (...args: any[]) => any> = {};
  const sent: any[][] = [];
  const tasks: Array<{ name: string; options: any }> = [];
  const hooks = {} as Hooks;
  const g = globalThis as any;

  g.Cypress = {
    currentTest: { titlePath: ['my suite', 'my test'] },
    on: (event: string, fn: any) => (listeners[event] = fn),
    Commands: { overwrite: (name: string, fn: any) => (overwritten[name] = fn) },
  };
  g.cy = {
    runnable: { type: 'test' } as any,
    state: (key: string) => (key === 'runnable' ? g.cy.runnable : undefined),
    task: (name: string, items: any[], taskOptions: any) => {
      tasks.push({ name, options: taskOptions });
      sent.push(items);
    },
  };
  g.afterEach = (title: string, run: () => void) => (hooks.afterEach = { title, run });
  g.after = (title: string, run: () => void) => (hooks.after = { title, run });

  registerOrangebeardCommands(options);

  const command = (attributes: Record<string, unknown>) => {
    const attrs = { id: 'log-1', name: 'wrap', message: '1', state: 'pending', ...attributes } as Record<string, any>;
    listeners['log:added']?.({ ...attrs }, { get: (key: string) => attrs[key] });
    return attrs;
  };
  return { cy: g.cy, hooks, overwritten, sent, tasks, command };
}

test('no Cypress command is called while another one is running', () => {
  const { command, overwritten, tasks } = setup();

  command({});
  const result = overwritten.log((message: string) => `original ${message}`, 'hello');

  assert.equal(result, 'original hello');
  assert.deepEqual(tasks, []);
});

test('the commands and logs of a test are sent in order, once, after the test', () => {
  const { command, hooks, overwritten, sent, tasks } = setup();

  const attrs = command({ createdAtTimestamp: 1000.7 });
  overwritten.log(() => undefined, 'hello', { a: 1 });
  // Cypress announces changes with a delay, so the state is read when sending
  Object.assign(attrs, { state: 'passed', ended: true, updatedAtTimestamp: 1002.2 });
  hooks.afterEach.run();
  hooks.after.run();

  assert.deepEqual(tasks, [{ name: 'orangebeard_report', options: { log: false } }]);
  assert.equal(sent[0].length, 2);
  assert.deepEqual(sent[0][0], {
    type: 'step',
    testTitle: 'my suite -- my test',
    commandId: 'log-1',
    commandName: 'wrap',
    message: '1',
    state: 'passed',
    startedAt: 1000,
    endedAt: 1002,
  });
  assert.equal(sent[0][1].type, 'log');
  assert.equal(sent[0][1].testTitle, 'my suite -- my test');
  assert.match(sent[0][1].message, /hello \{"a":1\}/);
  assert.equal(typeof sent[0][1].time, 'number');
});

test('a command that is still busy has no end time', () => {
  const { command, hooks, sent } = setup();

  command({});
  hooks.afterEach.run();

  assert.equal(sent[0][0].endedAt, undefined);
});

test('commands of before all and after all hooks belong to that hook', () => {
  const { command, cy, hooks, sent } = setup();

  cy.runnable = { type: 'hook', hookName: 'before all', titlePath: () => ['my suite', '"before all" hook'] };
  command({ id: 'a' });
  cy.runnable = { type: 'hook', hookName: 'before each', titlePath: () => ['my suite', '"before each" hook'] };
  command({ id: 'b' });
  hooks.afterEach.run();

  assert.deepEqual(
    sent[0].map((item) => item.testTitle),
    ['my suite -- "before all" hook', 'my suite -- my test'],
  );
});

test('hidden commands and our own tasks are not reported', () => {
  const { command, hooks, tasks } = setup();

  command({ hidden: true });
  command({ name: 'task', message: 'orangebeard_log, Object{2}' });
  hooks.afterEach.run();

  assert.deepEqual(tasks, []);
});

test('a message that is not text can always be sent to the task', () => {
  const { command, hooks, sent } = setup();
  const circular: any = {};
  circular.self = circular;

  command({ message: circular });
  command({ message: { a: 1 } });
  hooks.afterEach.run();

  assert.doesNotThrow(() => JSON.stringify(sent[0]));
  assert.deepEqual(sent[0][1].message, { a: 1 });
});

test('without command steps, cy.log is still reported', () => {
  const { command, hooks, overwritten, sent } = setup({ captureCypressCommandSteps: false });

  command({});
  overwritten.log(() => undefined, 'hello');
  hooks.afterEach.run();

  assert.deepEqual(sent[0].map((item) => item.type), ['log']);
});
