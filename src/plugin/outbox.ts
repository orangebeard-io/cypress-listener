export type SendFn = (event: string, payload: unknown) => void;

export type Outbox = {
  /** Sends right away when open, otherwise keeps the message until the next `open()`. */
  emit: SendFn;
  /** Marks the connection as usable and sends everything kept so far, in order. */
  open: () => void;
  close: () => void;
};

/**
 * node-ipc writes to its socket even when that is not connected, which silently loses the
 * message. This keeps messages until there is a connection.
 *
 * @param maxQueued Bound for when no reporter ever connects (e.g. `cypress open`); beyond it the
 *   oldest messages are dropped.
 */
export function createOutbox(send: SendFn, maxQueued = 10_000): Outbox {
  const queued: Array<[string, unknown]> = [];
  let isOpen = false;

  return {
    emit(event, payload) {
      if (isOpen) {
        send(event, payload);
        return;
      }
      queued.push([event, payload]);
      if (queued.length > maxQueued) queued.shift();
    },
    open() {
      isOpen = true;
      for (const [event, payload] of queued.splice(0)) send(event, payload);
    },
    close() {
      isOpen = false;
    },
  };
}
