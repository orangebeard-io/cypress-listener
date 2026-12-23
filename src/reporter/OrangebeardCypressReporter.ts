import { randomUUID, UUID } from 'crypto';
import * as path from 'node:path';

import Mocha from 'mocha';
import OrangebeardAsyncV3Client from '@orangebeard-io/javascript-client/dist/client/OrangebeardAsyncV3Client';
import type { Attachment } from '@orangebeard-io/javascript-client/dist/client/models/Attachment';

import { isFlushHook } from '../flushHook';
import { IPC_EVENTS } from '../ipcEvents';
import { startIPCServer } from '../ipcServer';
import { level, status, testEntity } from '../constants';
import {
  getBytes,
  getOrangebeardClientSettings,
  getStartTestRun,
  getTime,
  getTotalSpecs,
  isExplicitlyDisabled,
} from '../utils';
import { buildErrorLogs, formatAsMarkdownCodeBlock, formatAsMarkdownJson, normalizeIncomingLog } from './logging';
import { CommandStepTracker } from './commandStepTracker';
import { createLockFile, deleteLockFile, refreshLockFile } from './lockfile';
import { resolveSharedRun } from './sharedRun';
import { indexSpecSuite, normalizeSpecKey, resolveRootSuiteIdForSpec, type SpecSuiteIndex } from './specSuiteIndex';
import { indexTestName, resolveTestIdForNameKey, resolveTestIdForScreenshotPath, type TestNameIndex } from './testNameIndex';
import { getTestAttributesFromTags } from './tags';

const LISTENER_ID = '@orangebeard-io/cypress-listener';

type CypressReporterConfiguration = {
  reporterOptions?: Record<string, any>;
};

type ActiveItem = {
  parent?: UUID;
  tempId: UUID;
  name: string;
  cyId: string;
  fullName?: string | null;
  // a before all / after all hook, which is reported as a test item of its own
  isHook?: boolean;
};


// This reporter outputs test results to Orangebeard.
export default class OrangebeardCypressReporter extends Mocha.reporters.Base {
  private readonly options: Record<string, any>;

  // Reporter instance state (read mostly from statics)
  private readonly isParallel: boolean;
  private currentSpecKey: string | null = null;
  private readonly commandStepTracker: CommandStepTracker;

  constructor(runner: Mocha.Runner, configuration: CypressReporterConfiguration) {
    super(runner, configuration as any);

    this.options = configuration?.reporterOptions ?? {};

    this.commandStepTracker = new CommandStepTracker({
      isDisabled: () => OrangebeardCypressReporter.disabled,
      getTime,
      getTestRunUUID: () => OrangebeardCypressReporter.testRun!,
      getCurrentTestUUID: () => this.getCurrentTestTempId(),
      resolveTestIdForNameKey: (name: string) => resolveTestIdForNameKey(OrangebeardCypressReporter.testNameToUUID, name),
      startStep: (payload: any) => {
        OrangebeardCypressReporter.noteActivity();
        return OrangebeardCypressReporter.client!.startStep(payload as any) as UUID;
      },
      finishStep: (stepId: UUID, payload: any) => {
        OrangebeardCypressReporter.noteActivity();
        OrangebeardCypressReporter.client!.finishStep(stepId, payload as any);
      },
      logMessage: (testId, message, logLevel, stepId, logFormat, logTime) =>
        this.logMessage(testId, message, logLevel, stepId ?? null, logFormat ?? 'PLAIN_TEXT', logTime),
      formatAsMarkdownJson,
    });

    // parallel mode: join an existing run rather than creating/finishing it
    this.isParallel = Boolean(this.options.testRunUUID || this.options.parallelMode);

    // Explicit opt-out (reporterOptions.disabled or ORANGEBEARD_DISABLED). Checked before we touch
    // the Orangebeard client/config at all, so a disabled run does no autoConfig/network work.
    if (!OrangebeardCypressReporter.disabled && isExplicitlyDisabled(this.options)) {
      OrangebeardCypressReporter.disabled = true;
    }

    if (OrangebeardCypressReporter.disabled) {
      return;
    }

    // init singleton client/config once per process
    if (!OrangebeardCypressReporter.client) {
      OrangebeardCypressReporter.client =
        !Object.keys(this.options).length
          ? new OrangebeardAsyncV3Client(undefined, LISTENER_ID)
          : new OrangebeardAsyncV3Client(getOrangebeardClientSettings(configuration), LISTENER_ID);

      OrangebeardCypressReporter.configuration = configuration;
    }

    // Validate critical config once. If invalid, stop reporting entirely.
    if (!OrangebeardCypressReporter.disabled) {
      const resolvedTestset = this.resolveTestset();
      if (!resolvedTestset) {
        // eslint-disable-next-line no-console
        console.error(
          '[Orangebeard] Missing required configuration: testset. ' +
            'Set it via orangebeard.json (preferred), reporterOptions.testset, or ORANGEBEARD_TESTSET.',
        );
        OrangebeardCypressReporter.disabled = true;
      } else {
        OrangebeardCypressReporter.resolvedTestset = resolvedTestset;
      }
    }

    if (OrangebeardCypressReporter.disabled) {
      return;
    }

    // each reporter instance corresponds to a Cypress spec run
    OrangebeardCypressReporter.currentRun += 1;

    // Track the live IPC socket centrally: captured once when the plugin connects, and
    // cleared on disconnect so a stale/dead socket can't cause requestFlushAck() to write to
    // it and stall out its full timeout for no reason (node-ipc auto-reconnects - config.retry
    // - so this can recover mid-run; a later message just re-captures it). Named functions
    // (rather than inline closures removed via server.off(event, '*')) because 'socket.
    // disconnected' already has an unrelated listener registered once in ipcServer.ts's own
    // setup (outside this subscribe/unsubscribe cycle) for logging - off(event, '*') would
    // delete that one too on every spec transition.
    const onIpcConnect = (socket: any) => {
      OrangebeardCypressReporter.ipcSocket = socket;
    };
    const onIpcSocketDisconnected = (socket: any) => {
      if (OrangebeardCypressReporter.ipcSocket === socket) {
        OrangebeardCypressReporter.ipcSocket = null;
      }
    };

    // receive plugin events (logs, screenshots, etc.) from browser-side Cypress runtime
    startIPCServer(
      (server) => {
        OrangebeardCypressReporter.ipcServerRef = server;
        server.on('connect', onIpcConnect);
        server.on('socket.disconnected', onIpcSocketDisconnected);

        server.on(IPC_EVENTS.CONFIG, (cypressFullConfig: any) => {
          OrangebeardCypressReporter.cypressConfig = cypressFullConfig;
          OrangebeardCypressReporter.numberOfRuns();
        });

        server.on(IPC_EVENTS.LOG, (log: any) => {
          const testOfLog =
            typeof log?.testTitle === 'string'
              ? resolveTestIdForNameKey(OrangebeardCypressReporter.testNameToUUID, log.testTitle)
              : null;
          const testId = testOfLog ?? this.getCurrentTestTempId();
          if (!testId) return;

          const normalized = normalizeIncomingLog(log);
          this.logMessage(
            testId,
            normalized.message,
            normalized.level,
            testOfLog ? null : this.getCurrentStepTempId(),
            normalized.logFormat,
            getTime(log?.time),
          );
        });

        server.on(IPC_EVENTS.COMMAND_STEP, (evt: any) => {
          // Synchronous, but keep inflight contract consistent.
          this.track(Promise.resolve().then(() => this.commandStepTracker.handleEvent(evt)));
        });

        server.on(IPC_EVENTS.SCREENSHOT, (details: any) => {
          this.track(this.reportScreenshot(details));
        });

        server.on(IPC_EVENTS.SPEC_ARTIFACTS, (details: any) => {
          this.signalSpecArtifacts(details?.spec);
          this.track(this.reportSpecArtifacts(details));
        });

        // Answers requestFlushAck(): resolves the matching pending promise so finalizeRun()
        // knows every message the plugin sent before this ack has already been received and
        // dispatched. See requestFlushAck() for why this proves that.
        server.on(IPC_EVENTS.FLUSH_ACK, (payload: any) => {
          const id = payload?.id;
          const resolve = OrangebeardCypressReporter.pendingFlushAcks.get(id);
          if (resolve) {
            OrangebeardCypressReporter.pendingFlushAcks.delete(id);
            resolve();
          }
        });

        // Authoritative "all specs in this process are done" signal from the plugin's
        // after:run hook. Unlike the currentRun/totalNumberOfRuns heuristic below, this
        // is unaffected by `--spec` subsets, so it's what actually finishes the run when
        // that heuristic never matches.
        //
        // Deliberately NOT routed through track(): finalizeRun() itself awaits the
        // `inflight` set, so adding its own promise to that same set before it resolves
        // would make it wait on itself forever.
        server.on(IPC_EVENTS.RUN_END, () => {
          this.finalizeRun(true).catch((err) => {
            // eslint-disable-next-line no-console
            console.error('[Orangebeard] Failed to finish test run after Cypress run completed:', err);
          });
        });
      },
      (server) => {
        server.off('connect', onIpcConnect);
        server.off('socket.disconnected', onIpcSocketDisconnected);
        server.off(IPC_EVENTS.CONFIG, '*');
        server.off(IPC_EVENTS.LOG, '*');
        server.off(IPC_EVENTS.COMMAND_STEP, '*');
        server.off(IPC_EVENTS.SCREENSHOT, '*');
        server.off(IPC_EVENTS.SPEC_ARTIFACTS, '*');
        server.off(IPC_EVENTS.FLUSH_ACK, '*');
        server.off(IPC_EVENTS.RUN_END, '*');
      },
    );

    this.runner.on(Mocha.Runner.constants.EVENT_RUN_BEGIN, () => {
      if (OrangebeardCypressReporter.currentRun !== 1) return;

      if (this.isParallel) {
        const provided = this.options.testRunUUID as string | undefined;
        if (!provided) {
          throw new Error('parallelMode requires reporterOptions.testRunUUID');
        }
        this.joinExistingRun(provided as unknown as UUID);
      } else {
        this.startTestRun();
      }
    });

    this.runner.on(Mocha.Runner.constants.EVENT_SUITE_BEGIN, (suite: any) => {
      if (!suite.title && !suite.file) return;

      if (suite.file) {
        // Keep a simple spec identifier for backwards compatibility.
        OrangebeardCypressReporter.activeSpec = suite.file.replace(
          `cypress${path.sep}e2e${path.sep}`,
          '',
        );
      }

      const suiteName =
        suite.title ||
        suite.file
          .replace(`cypress${path.sep}e2e${path.sep}`, '')
          .replaceAll(path.sep, ' > ');

      // In parallel mode, disambiguate suites from multiple runners.
      const runnerId = this.getRunnerId();
      const normalizedSuiteName =
        this.isParallel && suite.isRoot && runnerId ? `[${runnerId}] ${suiteName}` : suiteName;

      OrangebeardCypressReporter.noteActivity();
      const newSuite = OrangebeardCypressReporter.client!.startSuite({
        testRunUUID: OrangebeardCypressReporter.testRun!,
        parentSuiteUUID: suite.isRoot ? null : this.getCurrentSuiteTempId(),
        suiteNames: [normalizedSuiteName],
      } as any);

      OrangebeardCypressReporter.activeSuites.push({
        tempId: newSuite[0],
        name: normalizedSuiteName,
        cyId: suite.id || '',
      });

      // Index the suite for this spec so `after:spec` can attach artifacts.
      // Do NOT rely on `suite.isRoot` (it is not stable across Cypress/Mocha versions).
      if (suite.file) {
        indexSpecSuite(OrangebeardCypressReporter.specSuites, newSuite[0], suite.file);
        this.currentSpecKey = normalizeSpecKey(suite.file);
        if (this.currentSpecKey) {
          this.ensureSpecArtifactsPromise(this.currentSpecKey);
        }

        // Also index the legacy computed activeSpec (often just the basename).
        if (OrangebeardCypressReporter.activeSpec) {
          indexSpecSuite(OrangebeardCypressReporter.specSuites, newSuite[0], OrangebeardCypressReporter.activeSpec);
        }
      }
    });

    this.runner.on(Mocha.Runner.constants.EVENT_SUITE_END, (suite: any) => {
      if (!suite.title && !suite.file) return;
      OrangebeardCypressReporter.previousSuite = OrangebeardCypressReporter.activeSuites.pop() || null;
    });

    this.registerTestEvents();

    this.runner.on(Mocha.Runner.constants.EVENT_RUN_END, async () => {
      // If we expect spec-level artifacts (video), wait for the plugin's after:spec event.
      const shouldReportVideo = this.options.reportVideo !== false;
      if (shouldReportVideo) {
        await this.waitForSpecArtifacts(15000);
      }

      // Best-effort: finish now if the (fragile) spec-count heuristic says this was the
      // last spec. If it's wrong (e.g. a `--spec` subset), the plugin's after:run RUN_END
      // signal calls finalizeRun(true) once the whole process is actually done.
      await this.finalizeRun();
    });
  }

  private registerTestEvents(): void {
    this.runner.on(Mocha.Runner.constants.EVENT_TEST_BEGIN, (test: any) => {
      this.handleTestBegin(test);
    });

    this.runner.on(Mocha.Runner.constants.EVENT_TEST_PASS, (test: any) => {
      this.finishTest(test);
    });

    this.runner.on(Mocha.Runner.constants.EVENT_TEST_FAIL, (test: any, err: any) => {
      this.track(
        (async () => {
          // If no current test exists, initialization (beforeAll) failed. Start item before sending log.
          if (OrangebeardCypressReporter.activeTests.length < 1) {
            // eslint-disable-next-line no-console
            console.warn('TEST_FAIL received before TEST_BEGIN. Force starting test..');
            this.startTest(test, testEntity.BEFORE);
          }

          const testId = this.getCurrentTestTempId();
          // An open step means a before each / after each hook is the thing that failed.
          const stepId = this.getCurrentStepTempId();
          if (testId) {
            for (const entry of buildErrorLogs(err)) {
              this.logMessage(testId, entry.message, entry.level, stepId, entry.logFormat);
            }
          }
          // Cypress does not emit EVENT_HOOK_END for a failing hook.
          this.finishStep({ status: 'failed' }, stepId);

          // Do not attach screenshots here.
          // Cypress emits `after:screenshot` for failure screenshots; we attach them there using the real file path.

          // A before all / after all item ends here. A test stays open until EVENT_TEST_END,
          // so its after each hooks can still be reported as steps of it.
          const current = OrangebeardCypressReporter.activeTests[OrangebeardCypressReporter.activeTests.length - 1];
          if (current?.isHook) {
            this.finishTest(test);
          }
        })(),
      );
    });

    // Cypress emits this after the after each hooks. Passed and skipped tests are finished by
    // then; this closes the failed ones.
    this.runner.on(Mocha.Runner.constants.EVENT_TEST_END, (test: any) => {
      const current = OrangebeardCypressReporter.activeTests[OrangebeardCypressReporter.activeTests.length - 1];
      if (current && current.cyId === test.id) {
        this.finishTest(test);
      }
    });

    this.runner.on(Mocha.Runner.constants.EVENT_TEST_PENDING, (test: any) => {
      this.reportPendingTest(test);
    });

    this.runner.on(Mocha.Runner.constants.EVENT_HOOK_BEGIN, (hook: any) => {
      if (isFlushHook(hook)) return;

      let isTest = true;
      let activeItemArray: ActiveItem[] = OrangebeardCypressReporter.activeTests;
      const hookType = hook.hookName?.startsWith('before') ? testEntity.BEFORE : testEntity.AFTER;

      if (hook.hookName?.startsWith('before each') || hook.hookName?.startsWith('after each')) {
        isTest = false; // report a step
        activeItemArray = OrangebeardCypressReporter.activeSteps;
      }

      if (activeItemArray.find((s) => s.cyId === hook.id) === undefined) {
        if (!isTest) {
          this.startStep(hook);
        } else if (this.startTest(hook, hookType)) {
          OrangebeardCypressReporter.activeTests[OrangebeardCypressReporter.activeTests.length - 1].isHook = true;
        }
      }
    });

    this.runner.on(Mocha.Runner.constants.EVENT_HOOK_END, (hook: any) => {
      if (isFlushHook(hook)) return;

      const isTest = !(hook.hookName?.startsWith('before each') || hook.hookName?.startsWith('after each'));

      if (isTest) {
        if (hook.status === 'failed') {
          const testId = this.getCurrentTestTempId();
          if (testId) {
            for (const entry of buildErrorLogs(hook.err)) {
              this.logMessage(testId, entry.message, entry.level, null, entry.logFormat);
            }
          }
        }
        // Not hook.state: Cypress copies the previous test's state onto the hook.
        this.finishTest({ state: hook.status });
      } else {
        if (hook.status === 'failed') {
          const stepId = this.getCurrentStepTempId();
          const testId = this.getCurrentTestTempId();
          if (testId) {
            for (const entry of buildErrorLogs(hook.err)) {
              this.logMessage(testId, entry.message, entry.level, stepId, entry.logFormat);
            }
          }
        }
        this.finishStep(hook, this.getCurrentStepTempId());
      }
    });
  }

  /**
   * Finishes (or, in parallel mode, flushes) the Orangebeard test run. Safe to call more
   * than once - only the first call that actually finishes the run has any effect.
   *
   * @param force Skip the currentRun/totalNumberOfRuns heuristic and finish unconditionally.
   *   Used when the plugin's after:run hook signals that this process is genuinely done,
   *   which is authoritative where the heuristic can be wrong (e.g. `cypress run --spec`
   *   subsets, where totalNumberOfRuns is computed from the full project's specPattern).
   */
  private async finalizeRun(force = false): Promise<void> {
    if (OrangebeardCypressReporter.disabled) return;

    // Cypress can start the next spec while this one is still waiting below, so remember which spec ended.
    const endedSpec = OrangebeardCypressReporter.currentRun;

    // A worker that replaced a stale shared run owns the new run, and finishes it like any other.
    const isSharedRun = this.isParallel && !(await OrangebeardCypressReporter.replacedSharedRun);

    // Only the call that will actually attempt to finish/flush needs proof that every
    // already-sent LOG/COMMAND_STEP/SCREENSHOT message has been received - paying the IPC
    // round-trip on every non-final spec's EVENT_RUN_END would add avoidable latency (and, if
    // the plugin's socket is ever stale, an avoidable stall) to every spec transition instead
    // of just the one that matters. Mirrors the parallel/force/heuristic checks below.
    const willFinishOrFlush =
      isSharedRun ||
      force ||
      endedSpec === OrangebeardCypressReporter.totalNumberOfRuns;

    if (willFinishOrFlush) {
      // Prove every LOG/COMMAND_STEP/SCREENSHOT message the plugin process has already sent
      // over IPC has actually been received (and its handler invoked) by now. Without this,
      // a message still crossing the socket at the moment Mocha fires EVENT_RUN_END (or the
      // plugin's after:run fires RUN_END) is invisible to awaitInflight() below - it hasn't
      // been registered anywhere yet - so finishTestRun() could go out before it's processed.
      await this.requestFlushAck();
    }

    // Always wait for async work (file IO, IPC callbacks, etc.) to complete *before*
    // we attempt to flush/finish the run.
    await this.awaitInflight();

    // Parallel runners never finish the run; they only flush. A coordinator finishes the
    // shared run once via `orangebeard-cy finish-run`.
    if (isSharedRun) {
      await this.flushClient();

      // Only remove the lockfile once we know for sure this process is done (the `force`
      // signal from after:run) - not after every spec, or a job with multiple specs would
      // let Cypress exit while later specs' flush is still in flight.
      if (force && OrangebeardCypressReporter.lockFileName) {
        deleteLockFile(OrangebeardCypressReporter.lockFileName);
        OrangebeardCypressReporter.lockFileName = null;
      }
      return;
    }

    // The number of specs is an estimate: when another spec started in the meantime, this was not the last one.
    const wasLastSpec =
      endedSpec === OrangebeardCypressReporter.totalNumberOfRuns &&
      endedSpec === OrangebeardCypressReporter.currentRun;
    if (!force && !wasLastSpec) return;

    if (OrangebeardCypressReporter.testRunFinished || !OrangebeardCypressReporter.testRun) return;
    OrangebeardCypressReporter.testRunFinished = true;

    await OrangebeardCypressReporter.client!.finishTestRun(OrangebeardCypressReporter.testRun, {
      endTime: getTime(),
    } as any);

    if (OrangebeardCypressReporter.lockFileName) {
      deleteLockFile(OrangebeardCypressReporter.lockFileName);
      OrangebeardCypressReporter.lockFileName = null;
    }
  }

  private startTestRun(): void {
    const testset = OrangebeardCypressReporter.resolvedTestset;
    if (!testset) {
      OrangebeardCypressReporter.disabled = true;
      // eslint-disable-next-line no-console
      console.error('[Orangebeard] Cannot start test run: testset is missing.');
      return;
    }

    OrangebeardCypressReporter.testRun = OrangebeardCypressReporter.client!.startTestRun(
      this.getTestRunToStart(testset),
    ) as UUID;

    OrangebeardCypressReporter.lockFileName = createLockFile(OrangebeardCypressReporter.testRun, {
      cleanupOldLockfiles: this.options.cleanupOldLockfiles,
    });
  }

  private getTestRunToStart(testset: string): ReturnType<typeof getStartTestRun> {
    return getStartTestRun({
      testset,
      description: OrangebeardCypressReporter.client?.config?.description ?? this.options.description,
      attributes: OrangebeardCypressReporter.client?.config?.attributes ?? this.options.attributes,
    });
  }

  private joinExistingRun(testRunUUID: UUID): void {
    const clientAny = OrangebeardCypressReporter.client! as any;
    // Prepared up front: tests start while the check is still busy, and a run must not start after them.
    const replacement = this.getTestRunToStart(OrangebeardCypressReporter.resolvedTestset!);
    const decision = resolveSharedRun(testRunUUID, {
      getState: (uuid) => clientAny.client.getTestRunState(uuid),
      startNewRun: () => {
        const attributes = [...(replacement.attributes ?? []), { key: 'replaces_run', value: testRunUUID }];
        return clientAny.client.startTestRun({ ...replacement, attributes });
      },
    });

    // Report to a temporary UUID, like for a run started here: the async client holds everything
    // back until its promise tells which run it became.
    const temporaryUUID = randomUUID();
    clientAny.promises[temporaryUUID] = decision.then(({ testRunUUID: actualUUID }) => {
      if (actualUUID) clientAny.uuidMap[temporaryUUID] = actualUUID;
      return actualUUID;
    });
    OrangebeardCypressReporter.replacedSharedRun = decision.then(({ startedHere }) => startedHere);

    // Deliberately no test-run/start(-related) call for the shared run: it was already started once
    // by the coordinator (`orangebeard-cy start-run`). Every parallel worker calling that
    // endpoint again for the same shared run corrupts/loses data server-side.

    OrangebeardCypressReporter.testRun = temporaryUUID;

    // Without a lockfile, the plugin's after:run hook has nothing to wait for, and Cypress
    // can force-exit before this worker's screenshot/video/log uploads actually finish.
    OrangebeardCypressReporter.lockFileName = createLockFile(temporaryUUID, {
      cleanupOldLockfiles: this.options.cleanupOldLockfiles,
    });
  }

  private static noteActivity(): void {
    if (OrangebeardCypressReporter.lockFileName) {
      refreshLockFile(OrangebeardCypressReporter.lockFileName);
    }
  }

  private static numberOfRuns(): void {
    if (OrangebeardCypressReporter.totalNumberOfRuns > 0) return;
    OrangebeardCypressReporter.totalNumberOfRuns = getTotalSpecs(OrangebeardCypressReporter.cypressConfig);
  }

  private getCurrentSuiteTempId(): UUID | null {
    return OrangebeardCypressReporter.activeSuites.length
      ? OrangebeardCypressReporter.activeSuites[OrangebeardCypressReporter.activeSuites.length - 1].tempId
      : null;
  }

  private getCurrentTestTempId(): UUID | null {
    return OrangebeardCypressReporter.activeTests.length
      ? OrangebeardCypressReporter.activeTests[OrangebeardCypressReporter.activeTests.length - 1].tempId
      : null;
  }

  private getCurrentStepTempId(): UUID | null {
    return OrangebeardCypressReporter.activeSteps.length
      ? OrangebeardCypressReporter.activeSteps[OrangebeardCypressReporter.activeSteps.length - 1].tempId
      : null;
  }


  private logMessage(
    testId: UUID | null,
    message: any,
    logLevel: string,
    stepId: UUID | null = null,
    logFormat: 'PLAIN_TEXT' | 'MARKDOWN' = 'PLAIN_TEXT',
    logTime = getTime(),
  ): UUID {
    if (OrangebeardCypressReporter.disabled) {
      return '' as unknown as UUID;
    }

    if (!testId) {
      // no active test context
      return '' as unknown as UUID;
    }

    const logItem = {
      testRunUUID: OrangebeardCypressReporter.testRun,
      testUUID: testId,
      stepUUID: stepId ?? undefined,
      logTime,
      message,
      logLevel,
      logFormat,
    };

    OrangebeardCypressReporter.noteActivity();
    return OrangebeardCypressReporter.client!.log(logItem as any) as UUID;
  }

  private logAttachment(
    testId: UUID | null,
    logId: UUID,
    attachment?: { name: string; contentType: string; content: Buffer },
    stepId: UUID | null = null,
  ): void {
    if (OrangebeardCypressReporter.disabled) return;
    if (!testId || !attachment) return;

    const payload: Attachment = {
      file: attachment,
      metaData: {
        testRunUUID: OrangebeardCypressReporter.testRun!,
        testUUID: testId,
        logUUID: logId,
        stepUUID: stepId ?? undefined,
        attachmentTime: getTime(),
      },
    };

    OrangebeardCypressReporter.noteActivity();
    OrangebeardCypressReporter.client!.sendAttachment(payload);
  }

  // Cypress (unlike vanilla Mocha) still fires EVENT_TEST_BEGIN for a statically-skipped test
  // (it.skip(...), a grep/tag plugin's skip, etc.), *after* EVENT_TEST_PENDING has already
  // reported it as SKIPPED via reportPendingTest(). Starting it again here would leave a
  // second, orphaned "started" test item that never gets finished (and drags the whole run's
  // status down to STOPPED).
  private handleTestBegin(test: any): void {
    if (test.pending) return;
    this.startTest(test, testEntity.TEST);
  }

  private startTest(test: any, type: string): UUID | undefined {
    const parent = this.getCurrentSuiteTempId();
    if (!parent) return undefined;

    const attributes = getTestAttributesFromTags(test);

    OrangebeardCypressReporter.noteActivity();
    const newTest = OrangebeardCypressReporter.client!.startTest({
      testRunUUID: OrangebeardCypressReporter.testRun!,
      suiteUUID: parent,
      testName: test.title,
      testType: type,
      startTime: getTime(),
      attributes: attributes.length > 0 ? attributes : undefined,
    } as any);

    // Log body (when available) as Markdown code block.
    if (typeof test.body === 'string' && test.body.trim()) {
      this.logMessage(newTest, formatAsMarkdownCodeBlock(test.body, 'js'), level.INFO, null, 'MARKDOWN');
    }

    const fullName = this.getTestFullName(test);

    OrangebeardCypressReporter.activeTests.push({
      parent,
      tempId: newTest,
      name: test.title,
      fullName,
      cyId: test.id || '',
    });

    // Keep a mapping so late screenshot events (after test end) can still be attributed correctly.
    // Keys are normalized to match Cypress screenshot filenames.
    indexTestName(OrangebeardCypressReporter.testNameToUUID, newTest, test.title);
    if (fullName) {
      indexTestName(OrangebeardCypressReporter.testNameToUUID, newTest, fullName);
    }

    return newTest;
  }

  private finishTest(test: any, skipped = false): void {
    if (!this.getCurrentTestTempId()) return;

    let unclosedChild: ActiveItem | undefined;
    while (
      (unclosedChild = OrangebeardCypressReporter.activeSteps.find(
        (o) => o.parent === this.getCurrentTestTempId(),
      ))
    ) {
      this.finishStep({ status: 'STOPPED' }, unclosedChild.tempId);
    }

    // If Cypress did not emit "log:changed" for some commands (or the test ended abruptly),
    // make sure we don't leak steps.
    this.commandStepTracker.cleanupDanglingSteps();

    OrangebeardCypressReporter.noteActivity();
    OrangebeardCypressReporter.client!.finishTest(this.getCurrentTestTempId()!, {
      testRunUUID: OrangebeardCypressReporter.testRun!,
      status: skipped ? status.SKIPPED : test.state === 'failed' ? status.FAILED : status.PASSED,
      endTime: getTime(),
    } as any);

    OrangebeardCypressReporter.activeTests.pop();
  }

  // Mocha never emits EVENT_TEST_BEGIN for a statically-skipped test (it.skip(...), a
  // grep/tag plugin's skip, etc.) - only EVENT_TEST_PENDING. Register it first so it's
  // actually reported to Orangebeard, then immediately close it out as SKIPPED.
  private reportPendingTest(test: any): void {
    if (OrangebeardCypressReporter.activeTests.find((t) => t.cyId === test.id) === undefined) {
      this.startTest(test, testEntity.TEST);
    }
    this.finishTest(test, true);
  }

  private startStep(step: any): UUID | undefined {
    const parentTest = this.getCurrentTestTempId();
    if (!parentTest) return undefined;

    OrangebeardCypressReporter.noteActivity();
    const newStep = OrangebeardCypressReporter.client!.startStep({
      testRunUUID: OrangebeardCypressReporter.testRun!,
      testUUID: parentTest,
      stepName: step.title,
      startTime: getTime(),
    } as any);

    if (typeof step.body === 'string' && step.body.trim()) {
      this.logMessage(parentTest, formatAsMarkdownCodeBlock(step.body, 'js'), level.INFO, newStep, 'MARKDOWN');
    }

    OrangebeardCypressReporter.activeSteps.push({
      parent: parentTest,
      tempId: newStep,
      name: step.title,
      cyId: step.id || '',
    });

    return newStep;
  }

  private finishStep(step: any, stepTempId: UUID | null): void {
    if (!stepTempId) return;

    OrangebeardCypressReporter.noteActivity();
    OrangebeardCypressReporter.client!.finishStep(stepTempId, {
      testRunUUID: OrangebeardCypressReporter.testRun!,
      status: step.status === 'failed' ? status.FAILED : status.PASSED,
      endTime: getTime(),
    } as any);

    this.removeStepsWithId(stepTempId);
  }

  private removeStepsWithId(id: UUID): void {
    for (let i = OrangebeardCypressReporter.activeSteps.length - 1; i >= 0; i -= 1) {
      if (OrangebeardCypressReporter.activeSteps[i].tempId === id) {
        OrangebeardCypressReporter.activeSteps.splice(i, 1);
      }
    }
  }

  private async reportScreenshot(details: any): Promise<void> {
    const screenshotPath = details?.screenshotInfo?.path as string | undefined;
    if (!screenshotPath) return;

    const resolvedTestId = resolveTestIdForScreenshotPath(OrangebeardCypressReporter.testNameToUUID, screenshotPath);
    const testId = resolvedTestId ?? this.getCurrentTestTempId();
    if (!testId) return;

    const content = await getBytes(screenshotPath);
    const attachment = {
      name: path.basename(screenshotPath),
      contentType: 'image/png',
      content,
    };

    const message = details?.logMessage ?? `Screenshot: ${attachment.name}`;
    const logId = this.logMessage(testId, message, level.INFO, this.getCurrentStepTempId());
    this.logAttachment(testId, logId, attachment, this.getCurrentStepTempId());
  }

  private async reportSpecArtifacts(details: any): Promise<void> {
    const results = details?.results;
    const spec = details?.spec;

    const videoPath = results?.video as string | undefined;

    // Always attach video to the spec's *root* suite.
    const rootSuiteId = resolveRootSuiteIdForSpec(OrangebeardCypressReporter.specSuites, spec);

    // Report video unless explicitly disabled.
    const shouldReportVideo = this.options.reportVideo !== false;

    if (shouldReportVideo && videoPath && rootSuiteId) {
      const videoAttachment = {
        name: path.basename(videoPath),
        contentType: 'video/mp4',
        content: await getBytes(videoPath),
      };

      const videoItemId = OrangebeardCypressReporter.client!.startTest({
        testRunUUID: OrangebeardCypressReporter.testRun!,
        suiteUUID: rootSuiteId,
        testName: 'Video recording',
        testType: testEntity.AFTER,
        startTime: getTime(),
      } as any);

      const logId = this.logMessage(videoItemId, 'Video recording', level.INFO);
      this.logAttachment(videoItemId, logId, videoAttachment);

      OrangebeardCypressReporter.client!.finishTest(videoItemId, {
        testRunUUID: OrangebeardCypressReporter.testRun!,
        status: status.PASSED,
        endTime: getTime(),
      } as any);
    }

    // Do not attach screenshots here.
    // Cypress already emits `after:screenshot` for each screenshot and we attach them there.
  }

  private track<T>(promise: Promise<T>): void {
    if (OrangebeardCypressReporter.disabled) return;

    OrangebeardCypressReporter.inflight.add(promise);
    promise.finally(() => {
      OrangebeardCypressReporter.inflight.delete(promise);
    });
  }

  // Round-trip barrier against the plugin process: asks it to ack, and waits for that ack.
  // Node-ipc preserves per-direction message order on a single connection, and the plugin
  // only sends FLUSH_ACK from inside its FLUSH handler - after every LOG/COMMAND_STEP/
  // SCREENSHOT emit it had already made (those happen synchronously inside Cypress's own
  // task/hook callbacks, so by the time *anything* later runs in that process, they're
  // already written to the socket). So receiving the matching FLUSH_ACK here proves this
  // process has already received - and dispatched the handler for - everything the plugin
  // sent before it. No-ops when no plugin has connected yet (e.g. unit tests, join-only
  // parallel workers that never registered IPC handlers).
  private async requestFlushAck(timeoutMs = 5000): Promise<void> {
    const server = OrangebeardCypressReporter.ipcServerRef;
    const socket = OrangebeardCypressReporter.ipcSocket;
    if (!server || !socket) return;

    const id = randomUUID();

    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        OrangebeardCypressReporter.pendingFlushAcks.delete(id);
        // eslint-disable-next-line no-console
        console.warn(
          '[Orangebeard] Timed out waiting for the plugin to acknowledge pending IPC messages; finishing anyway.',
        );
        resolve();
      }, timeoutMs);
      (timer as unknown as { unref?: () => void }).unref?.();

      OrangebeardCypressReporter.pendingFlushAcks.set(id, () => {
        clearTimeout(timer);
        resolve();
      });

      try {
        server.emit(socket, IPC_EVENTS.FLUSH, { id });
      } catch {
        clearTimeout(timer);
        OrangebeardCypressReporter.pendingFlushAcks.delete(id);
        resolve();
      }
    });
  }

  private async awaitInflight(): Promise<void> {
    if (OrangebeardCypressReporter.disabled) return;

    // Drain until stable: async handlers may schedule more async work.
    while (OrangebeardCypressReporter.inflight.size > 0) {
      // Snapshot the current inflight promises.
      const pending = Array.from(OrangebeardCypressReporter.inflight);
      await Promise.allSettled(pending);
    }
  }

  private async flushClient(): Promise<void> {
    if (OrangebeardCypressReporter.disabled) return;

    // Ensure no additional Orangebeard client calls will be enqueued.
    await this.awaitInflight();

    const clientAny = OrangebeardCypressReporter.client! as any;
    await Promise.all(Object.values(clientAny.promises ?? {}));
  }

  private resolveTestset(): string | null {
    // Precedence required:
    // 1) client autoconfig
    // 2) reporterOptions.testset
    // 3) env ORANGEBEARD_TESTSET
    const fromClient = OrangebeardCypressReporter.client?.config?.testset;
    if (typeof fromClient === 'string' && fromClient.trim().length > 0) return fromClient.trim();

    const fromOptions = this.options?.testset;
    if (typeof fromOptions === 'string' && fromOptions.trim().length > 0) return fromOptions.trim();

    const fromEnv = process.env.ORANGEBEARD_TESTSET;
    if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) return fromEnv.trim();

    return null;
  }


  private getTestFullName(test: any): string | null {
    // Prefer Cypress-specific titlePath() if present (matches screenshot naming convention)
    // Example screenshot: "Suite -- Subsuite -- Test title (failed)"
    if (typeof test?.titlePath === 'function') {
      const tp = test.titlePath();
      if (Array.isArray(tp) && tp.length > 0) {
        const joined = tp.filter(Boolean).join(' -- ');
        return joined.trim() ? joined : null;
      }
    }

    if (typeof test?.fullTitle === 'function') {
      const ft = test.fullTitle();
      return typeof ft === 'string' && ft.trim() ? ft.trim() : null;
    }

    return null;
  }


  private ensureSpecArtifactsPromise(specKey: string): Promise<void> {
    const key = normalizeSpecKey(specKey);
    if (!key) return Promise.resolve();

    const existing = OrangebeardCypressReporter.specArtifactsPromises.get(key);
    if (existing) return existing;

    let resolveFn: (() => void) | null = null;
    const p = new Promise<void>((resolve) => {
      resolveFn = resolve;
    });

    OrangebeardCypressReporter.specArtifactsPromises.set(key, p);
    OrangebeardCypressReporter.specArtifactsResolvers.set(key, resolveFn!);
    return p;
  }

  private signalSpecArtifacts(spec: any): void {
    const candidates: Array<string | undefined> = [
      spec?.relative,
      spec?.name,
      spec?.fileName,
      spec?.absolute,
      OrangebeardCypressReporter.activeSpec ?? undefined,
      this.currentSpecKey ?? undefined,
    ];

    for (const c of candidates) {
      const key = normalizeSpecKey(c);
      if (!key) continue;

      const resolveFn = OrangebeardCypressReporter.specArtifactsResolvers.get(key);
      if (resolveFn) {
        resolveFn();
        OrangebeardCypressReporter.specArtifactsResolvers.delete(key);
      }

      const base = normalizeSpecKey(path.basename(key));
      if (base) {
        const resolveBase = OrangebeardCypressReporter.specArtifactsResolvers.get(base);
        if (resolveBase) {
          resolveBase();
          OrangebeardCypressReporter.specArtifactsResolvers.delete(base);
        }
      }
    }
  }

  private async waitForSpecArtifacts(timeoutMs: number): Promise<void> {
    const key = this.currentSpecKey;
    if (!key) return;

    const p = this.ensureSpecArtifactsPromise(key);

    let timeout: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        p,
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }


  private getRunnerId(): string | undefined {
    return (
      this.options.runnerId ||
      process.env.OB_RUNNER_ID ||
      process.env.CI_NODE_INDEX ||
      process.env.CIRCLE_NODE_INDEX ||
      process.env.BUILDKITE_PARALLEL_JOB ||
      String(process.pid)
    );
  }

  // Shared process-wide state (Cypress can create reporter instances per spec)
  private static disabled = false;
  private static resolvedTestset: string | null = null;
  private static inflight: Set<Promise<unknown>> = new Set();
  private static currentRun = 0;
  private static totalNumberOfRuns = 0;

  private static testRun: UUID | null = null;
  private static testRunFinished = false;
  // Parallel mode: resolves to true when the shared run was stale and this process started its own
  private static replacedSharedRun: Promise<boolean> = Promise.resolve(false);
  private static client: OrangebeardAsyncV3Client | null = null;
  private static configuration: CypressReporterConfiguration | null = null;
  private static cypressConfig: any;

  private static activeSuites: ActiveItem[] = [];
  private static activeTests: ActiveItem[] = [];
  private static activeSteps: ActiveItem[] = [];

  private static lockFileName: string | null = null;
  private static activeSpec: string | null = null;
  private static previousSuite: ActiveItem | null = null;
  private static specSuites: SpecSuiteIndex = {};
  private static specArtifactsPromises: Map<string, Promise<void>> = new Map();
  private static specArtifactsResolvers: Map<string, () => void> = new Map();
  private static testNameToUUID: TestNameIndex = new Map();

  private static ipcServerRef: any = null;
  private static ipcSocket: any = null;
  private static pendingFlushAcks: Map<string, () => void> = new Map();
}
