import { IPC_EVENTS } from '../ipcEvents';
import { connectIPCClient } from './ipcClient';
import { createAfterRunHandler } from './afterRun';
import { isExplicitlyDisabled } from '../utils';
import type { OrangebeardReportItem } from '../commands';
import type { OrangebeardPluginCallbacks } from './types';

/**
 * Cypress plugin entrypoint for use in `setupNodeEvents(on, config)`.
 *
 * Note: we intentionally type `on`/`config` as `any` to keep this package free of a hard
 * dependency on Cypress types.
 */
function registerOrangebeardPlugin(
  on: any,
  config: any,
  callbacks?: OrangebeardPluginCallbacks,
): void {
  // A disabled reporter never starts its IPC server, so there is nothing to connect to or keep messages for
  const emit = isExplicitlyDisabled(config?.reporterOptions) ? () => undefined : connectIPCClient(config);

  on('task', {
    // Everything the browser commands collected during a test
    orangebeard_report(items: OrangebeardReportItem[]) {
      for (const item of items) {
        if (item.type === 'log') {
          emit(IPC_EVENTS.LOG, item);
          continue;
        }

        const { commandId, commandName, message, state, testTitle, startedAt, endedAt } = item;
        emit(IPC_EVENTS.COMMAND_STEP, { event: 'start', commandId, commandName, message, testTitle, time: startedAt });
        if (endedAt !== undefined) {
          emit(IPC_EVENTS.COMMAND_STEP, { event: 'finish', commandId, state, time: endedAt });
        }
      }
      return null;
    },

    orangebeard_log(log: any) {
      emit(IPC_EVENTS.LOG, log);
      return null;
    },

    orangebeard_step(step: any) {
      emit(IPC_EVENTS.COMMAND_STEP, step);
      return null;
    },
  });

  on('after:screenshot', (screenshotInfo: any) => {
    let logMessage: string | undefined;

    if (callbacks?.screenshotLogFn && typeof callbacks.screenshotLogFn === 'function') {
      logMessage = callbacks.screenshotLogFn(screenshotInfo);
    }

    emit(IPC_EVENTS.SCREENSHOT, {
      logMessage,
      screenshotInfo,
    });

    return null;
  });

  // Cypress >= 10
  on('after:spec', (spec: any, results: any) => {
    emit(IPC_EVENTS.SPEC_ARTIFACTS, {
      spec,
      results,
    });

    return null;
  });

  // Keep Cypress running until the listener has finished sending its async events.
  // Without this, Cypress may exit before reporter-side file IO + Orangebeard client flush completes.
  on(
    'after:run',
    createAfterRunHandler(
      () => emit(IPC_EVENTS.RUN_END, {}),
      callbacks,
    ),
  );
}

// Preserve CommonJS export style for existing Cypress configs
export = registerOrangebeardPlugin;
