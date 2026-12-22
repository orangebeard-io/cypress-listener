import * as path from 'node:path';
import { inspect } from 'node:util';
import type { UUID } from 'node:crypto';

import type OrangebeardAsyncV3Client from '@orangebeard-io/javascript-client/dist/client/OrangebeardAsyncV3Client';
import type { OrangebeardParameters } from '@orangebeard-io/javascript-client/dist/client/models/OrangebeardParameters';

type ReportingClient = Pick<
  OrangebeardAsyncV3Client,
  'startTestRun' | 'startSuite' | 'startTest' | 'finishTest' | 'log' | 'finishTestRun'
>;
type RunSettings = Pick<OrangebeardParameters, 'testset' | 'description' | 'attributes'>;

function toStatus(event: any): string {
  // A todo test may fail without failing the run
  if (event.data.skip !== undefined || event.data.todo !== undefined) return 'SKIPPED';
  return event.type === 'test:pass' ? 'PASSED' : 'FAILED';
}

/**
 * Reports the events of a `node --test` run to Orangebeard. Reporting problems are logged and
 * never affect the outcome of the tests. Without a client, the events are only consumed.
 */
export async function reportTestEvents(
  source: AsyncIterable<any>,
  client: ReportingClient | null,
  settings: RunSettings,
): Promise<void> {
  const suites = new Map<string, UUID>();
  let testRunUUID: UUID | undefined;

  const attempt = async (action: () => unknown) => {
    try {
      await action();
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('[Orangebeard] Reporting problem:', error);
    }
  };

  const reportTest = (event: any) => {
    const { name, file, details } = event.data;
    const suiteName = file ? path.basename(file).replace(/\.test\.[cm]?js$/, '') : 'unknown file';
    let suiteUUID = suites.get(suiteName);
    if (!suiteUUID) {
      [suiteUUID] = client!.startSuite({ testRunUUID: testRunUUID!, suiteNames: [suiteName] });
      suites.set(suiteName, suiteUUID);
    }

    const end = Date.now();
    const endTime = new Date(end).toISOString();
    const status = toStatus(event);
    const testUUID = client!.startTest({
      testRunUUID: testRunUUID!,
      suiteUUID,
      testName: name,
      testType: 'TEST' as any,
      startTime: new Date(end - Math.round(details?.duration_ms ?? 0)).toISOString(),
    });

    if (status === 'FAILED') {
      client!.log({
        testRunUUID: testRunUUID!,
        testUUID,
        logTime: endTime,
        message: inspect(details?.error?.cause ?? details?.error),
        logLevel: 'ERROR' as any,
        logFormat: 'PLAIN_TEXT' as any,
      });
    }

    client!.finishTest(testUUID, { testRunUUID: testRunUUID!, status: status as any, endTime });
  };

  if (client) {
    await attempt(() => {
      testRunUUID = client.startTestRun({
        testSetName: settings.testset!,
        description: settings.description,
        attributes: settings.attributes,
        startTime: new Date().toISOString(),
      });
    });
  }

  for await (const event of source) {
    const isResult = event.type === 'test:pass' || event.type === 'test:fail';
    if (testRunUUID && isResult && event.data.details?.type !== 'suite') {
      await attempt(() => reportTest(event));
    }
  }

  if (testRunUUID) {
    await attempt(() => client!.finishTestRun(testRunUUID!, { endTime: new Date().toISOString() }));
  }
}
