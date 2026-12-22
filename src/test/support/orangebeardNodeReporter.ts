import OrangebeardAsyncV3Client from '@orangebeard-io/javascript-client/dist/client/OrangebeardAsyncV3Client';

import { getOrangebeardClientSettings } from '../../utils';
import { reportTestEvents } from './nodeTestReport';

/**
 * `node --test` reporter that reports this project's own unit tests to Orangebeard.
 * Does nothing unless endpoint, token, project and testset are all configured.
 */
async function* orangebeardNodeReporter(source: AsyncIterable<any>): AsyncGenerator<string> {
  const settings = getOrangebeardClientSettings();
  const configured = settings.endpoint && settings.token && settings.project && settings.testset;
  const client = configured ? new OrangebeardAsyncV3Client(settings, 'cypress-listener-unit-tests') : null;

  await reportTestEvents(source, client, settings);
}

// node loads a CommonJS reporter from module.exports
export = orangebeardNodeReporter;
