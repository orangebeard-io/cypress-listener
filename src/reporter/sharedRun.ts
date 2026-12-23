import type { UUID } from 'crypto';

// Same as the client's TestRunState, which older 2.x clients do not have.
export type TestRunState = 'RUNNING' | 'FINISHED' | 'PROCESSED' | 'UNKNOWN';

export type SharedRunDecision = {
  /** The run to report to; null when a new run was needed but could not be started. */
  testRunUUID: UUID | null;
  /** True when this process started the run itself, and therefore has to finish it. */
  startedHere: boolean;
};

type SharedRunDependencies = {
  /** null when there is no usable answer, e.g. with an older client or Orangebeard installation */
  getState: (testRunUUID: UUID) => Promise<TestRunState | null>;
  startNewRun: () => Promise<UUID | null>;
  /** A run that was started a moment ago may not be known yet, so UNKNOWN is checked again. */
  unknownRetryDelayMs?: number;
};

/**
 * Decides whether a run that was started elsewhere can still be reported to. A UUID can be left
 * over from an earlier pipeline; its run is finished by then, so results would be lost.
 */
export async function resolveSharedRun(
  testRunUUID: UUID,
  { getState, startNewRun, unknownRetryDelayMs = 2000 }: SharedRunDependencies,
): Promise<SharedRunDecision> {
  const check = () => getState(testRunUUID).catch(() => null);

  let state = await check();
  if (state === 'UNKNOWN') {
    await new Promise((resolve) => setTimeout(resolve, unknownRetryDelayMs));
    state = await check();
  }

  if (state === null) {
    // eslint-disable-next-line no-console
    console.warn(
      `[Orangebeard] Could not check whether test run ${testRunUUID} is still open. Reporting to it anyway.`,
    );
  }
  if (state === null || state === 'RUNNING') {
    return { testRunUUID, startedHere: false };
  }

  // eslint-disable-next-line no-console
  console.warn(
    `[Orangebeard] Test run ${testRunUUID} is ${state === 'UNKNOWN' ? 'not known by Orangebeard' : 'already finished'}. ` +
      'Reporting to a new test run instead. Is testRunUUID (ORANGEBEARD_TEST_RUN_UUID) left over from an earlier pipeline?',
  );
  return { testRunUUID: await startNewRun(), startedHere: true };
}
