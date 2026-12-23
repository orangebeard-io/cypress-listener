import { FLUSH_HOOK_NAME } from '../flushHook';

/** Sent to the plugin's `orangebeard_report` task. Times are in milliseconds since the epoch. */
export type OrangebeardReportItem =
  | { type: 'log'; testTitle?: string; level: 'debug' | 'info' | 'warn' | 'error'; message: string; time: number }
  | {
      type: 'step';
      testTitle?: string;
      commandId: string;
      commandName?: string;
      message?: unknown;
      state?: 'passed' | 'failed' | 'skipped' | string;
      startedAt?: number;
      // Missing when the command had not ended yet
      endedAt?: number;
    };

export type RegisterOrangebeardCommandsOptions = {
  captureCypressCommandSteps?: boolean;
};

/** The test, or the before all / after all hook, that is running now. Written like the reporter does. */
function getCurrentTestTitle(): string | undefined {
  const { Cypress, cy } = globalThis as any;
  try {
    const runnable = cy.state('runnable');
    const isAllHook = runnable?.type === 'hook' && /^(before|after) all/.test(runnable.hookName ?? '');
    return (isAllHook ? runnable.titlePath() : Cypress.currentTest.titlePath).join(' -- ');
  } catch {
    return undefined;
  }
}

function toSerializable(message: unknown): unknown {
  if (typeof message !== 'object' || message === null) return message;
  try {
    return JSON.parse(JSON.stringify(message));
  } catch {
    return String(message);
  }
}

function toMillis(timestamp: unknown): number | undefined {
  return typeof timestamp === 'number' ? Math.floor(timestamp) : undefined;
}

function toStep(log: any, testTitle: string | undefined): OrangebeardReportItem | null {
  const name = log.get('name');
  const message = log.get('message');

  // Hidden: a command that was called with `{ log: false }`
  if (log.get('hidden')) return null;
  if (name === 'task' && String(message ?? '').includes('orangebeard_')) return null;

  return {
    type: 'step',
    testTitle,
    commandId: log.get('id'),
    commandName: name,
    message: toSerializable(message),
    state: log.get('state'),
    startedAt: toMillis(log.get('createdAtTimestamp')),
    endedAt: log.get('ended') ? toMillis(log.get('updatedAtTimestamp')) ?? Date.now() : undefined,
  };
}

/**
 * Report `cy.log(...)` messages and, by default, Cypress commands (as steps) to Orangebeard.
 *
 * Usage (in your Cypress support file):
 *   import { registerOrangebeardCommands } from '@orangebeard-io/cypress-listener/commands'
 *   registerOrangebeardCommands()
 *
 * Cypress fails a test in which a command is called while another one is running. So everything is
 * kept here, and sent by a single command in a hook after each test.
 */
export function registerOrangebeardCommands(options: RegisterOrangebeardCommandsOptions = {}): void {
  const { Cypress, afterEach, after } = globalThis as any;
  if (!Cypress?.Commands?.overwrite) {
    // Not running inside Cypress browser context.
    return;
  }

  let pending: Array<() => OrangebeardReportItem | null> = [];

  if (options.captureCypressCommandSteps ?? true) {
    Cypress.on('log:added', (_attributes: unknown, log: any) => {
      if (typeof log?.get !== 'function') return;
      const testTitle = getCurrentTestTitle();
      // Read when sending: by then it is known how the command ended
      pending.push(() => toStep(log, testTitle));
    });
  }

  Cypress.Commands.overwrite('log', (originalFn: (...args: any[]) => any, ...args: any[]) => {
    const message = args
      .map((arg) => (typeof arg === 'object' ? toText(arg) : String(arg ?? '')))
      .join(' ');
    const item: OrangebeardReportItem = {
      type: 'log',
      testTitle: getCurrentTestTitle(),
      level: 'info',
      message,
      time: Date.now(),
    };
    pending.push(() => item);

    return originalFn(...args);
  });

  const flush = () => {
    const items = pending.map((read) => read()).filter((item) => item !== null);
    pending = [];
    if (items.length > 0) (globalThis as any).cy.task('orangebeard_report', items, { log: false });
  };
  afterEach(FLUSH_HOOK_NAME, flush);
  // For the after all hooks
  after(FLUSH_HOOK_NAME, flush);
}

function toText(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
