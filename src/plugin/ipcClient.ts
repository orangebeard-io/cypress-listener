import ipc from 'node-ipc';

import { IPC_EVENTS } from '../ipcEvents';
import { getClientIpcChannelId } from '../ipcChannelId';
import { createOutbox, type SendFn } from './outbox';

// The reporter only starts its IPC server when the first spec starts, long after Cypress loaded
// this plugin. Retry quickly, so the connection is there before the first test reports anything:
// the reporter attributes logs and steps to the test that is active when they arrive.
const CONNECT_RETRY_MS = 100;

/**
 * Connects to the reporter's IPC server.
 *
 * @returns a function that sends a message to the reporter. Messages sent while there is no
 *   connection are kept, and delivered in order once there is one.
 */
export function connectIPCClient(config: any): SendFn {
  const channelId = getClientIpcChannelId();
  const outbox = createOutbox((event, payload) => (ipc as any).of[channelId].emit(event, payload));

  (ipc as any).config.id = channelId;
  (ipc as any).config.retry = CONNECT_RETRY_MS;
  (ipc as any).config.silent = true;

  (ipc as any).connectTo(channelId, () => {
    const channel = (ipc as any).of[channelId];

    channel.on('connect', () => {
      (ipc as any).log('Orangebeard connected');
      channel.emit(IPC_EVENTS.CONFIG, config);
      outbox.open();
    });

    // Registered again in the same process: node-ipc reuses the connection, without a new 'connect'
    if (channel.socket?.readyState === 'open') outbox.open();

    channel.on('disconnect', () => {
      outbox.close();
      (ipc as any).log('Orangebeard disconnected');
    });

    // Answered synchronously: by the time this handler runs, every LOG/COMMAND_STEP/
    // SCREENSHOT message this process has already emitted has already been written to the
    // same outgoing socket (JS is single-threaded, and those emits happen synchronously
    // inside Cypress's own task/hook callbacks). Since node-ipc preserves per-direction
    // message order on one connection, the reporter receiving this ack proves it has already
    // received (and dispatched the handler for) everything sent before it.
    channel.on(IPC_EVENTS.FLUSH, (payload: any) => {
      channel.emit(IPC_EVENTS.FLUSH_ACK, { id: payload?.id });
    });
  });

  return outbox.emit;
}
