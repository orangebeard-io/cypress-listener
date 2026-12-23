import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import ipc from 'node-ipc';

import registerOrangebeardPlugin from '../plugin';
import { getClientIpcChannelId } from '../ipcChannelId';

afterEach(() => {
  ipc.disconnect(getClientIpcChannelId());
  delete process.env.ORANGEBEARD_DISABLED;
});

function register(config: any): Record<string, any> {
  const handlers: Record<string, any> = {};
  registerOrangebeardPlugin((event: string, handler: any) => {
    handlers[event] = handler;
  }, config);
  return handlers;
}

const looksForReporter = () => getClientIpcChannelId() in ipc.of;

test('the plugin does not look for a reporter when reporting is disabled', () => {
  const handlers = register({ reporterOptions: { disabled: true } });
  assert.equal(looksForReporter(), false);
  assert.equal(handlers.task.orangebeard_log({ message: 'ignored' }), null);

  process.env.ORANGEBEARD_DISABLED = 'true';
  register({});
  assert.equal(looksForReporter(), false);
});

test('the plugin looks for a reporter when reporting is not disabled', () => {
  process.env.ORANGEBEARD_DISABLED = 'false';
  register({ reporterOptions: { disabled: false } });
  assert.equal(looksForReporter(), true);
});
