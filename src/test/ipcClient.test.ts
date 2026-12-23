import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import ipc, { IPCModule } from 'node-ipc';

import registerOrangebeardPlugin from '../plugin';
import { getClientIpcChannelId } from '../ipcChannelId';
import { IPC_EVENTS } from '../ipcEvents';
import { createOutbox } from '../plugin/outbox';

// The plugin uses the node-ipc singleton; a second instance plays the reporter.
const reporterIpc = new IPCModule();

after(() => {
  ipc.disconnect(getClientIpcChannelId());
  if (reporterIpc.server) reporterIpc.server.stop();
});

test('regression: a screenshot taken before the reporter server is reachable is still delivered', async () => {
  const handlers: Record<string, (...args: any[]) => any> = {};
  registerOrangebeardPlugin((event: string, handler: any) => {
    handlers[event] = handler;
  }, { some: 'config' });

  // Cypress loads the plugin well before the reporter starts its server with the first spec.
  handlers['after:screenshot']({ path: 'first (failed).png' });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const received: Array<[string, any]> = [];
  reporterIpc.config.id = getClientIpcChannelId();
  reporterIpc.config.silent = true;

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`missing messages, received only: ${JSON.stringify(received)}`)),
      4000,
    );
    reporterIpc.serve(() => {
      reporterIpc.server.on(IPC_EVENTS.CONFIG, (config: any) => {
        received.push([IPC_EVENTS.CONFIG, config.some]);
        handlers['after:screenshot']({ path: 'second (failed).png' });
      });
      reporterIpc.server.on(IPC_EVENTS.SCREENSHOT, (details: any) => {
        received.push([IPC_EVENTS.SCREENSHOT, details.screenshotInfo.path]);
        if (details.screenshotInfo.path.startsWith('second')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    reporterIpc.server.start();
  });

  assert.deepEqual(received, [
    [IPC_EVENTS.CONFIG, 'config'],
    [IPC_EVENTS.SCREENSHOT, 'first (failed).png'],
    [IPC_EVENTS.SCREENSHOT, 'second (failed).png'],
  ]);
});

test('a plugin that is registered again uses the connection that is already open', async () => {
  registerOrangebeardPlugin(() => undefined, { some: 'config' });
  if (!reporterIpc.server) {
    reporterIpc.config.id = getClientIpcChannelId();
    reporterIpc.config.silent = true;
    await new Promise<void>((resolve) => {
      reporterIpc.serve(resolve);
      reporterIpc.server.start();
    });
  }
  const isConnected = () => (ipc as any).of[getClientIpcChannelId()].socket?.readyState === 'open';
  for (let i = 0; i < 100 && !isConnected(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(isConnected(), 'the first registration did not connect');

  const handlers: Record<string, (...args: any[]) => any> = {};
  registerOrangebeardPlugin((event: string, handler: any) => {
    handlers[event] = handler;
  }, { some: 'config' });

  const received = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the message was not delivered')), 1000);
    reporterIpc.server.on(IPC_EVENTS.LOG, (log: any) => {
      clearTimeout(timer);
      resolve(log.message);
    });
  });
  (handlers.task as any).orangebeard_log({ message: 'after registering again' });

  assert.equal(await received, 'after registering again');
});

test('outbox keeps messages while disconnected and sends them in order, once, on open', () => {
  const sent: any[] = [];
  const outbox = createOutbox((event, payload) => sent.push([event, payload]));

  outbox.emit('log', 1);
  outbox.emit('log', 2);
  assert.deepEqual(sent, []);

  outbox.open();
  outbox.emit('log', 3);
  assert.deepEqual(sent, [['log', 1], ['log', 2], ['log', 3]]);

  // connection lost, then restored
  outbox.close();
  outbox.emit('log', 4);
  assert.equal(sent.length, 3);
  outbox.open();
  assert.deepEqual(sent.slice(3), [['log', 4]]);
});

test('outbox drops the oldest messages once full, so it cannot grow forever without a reporter', () => {
  const sent: any[] = [];
  const outbox = createOutbox((_event, payload) => sent.push(payload), 2);

  [1, 2, 3].forEach((n) => outbox.emit('log', n));
  outbox.open();

  assert.deepEqual(sent, [2, 3]);
});
