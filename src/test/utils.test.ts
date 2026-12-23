import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { getStartTestRun, getTotalSpecs, isExplicitlyDisabled } from '../utils';

test('getStartTestRun uses provided testset string', () => {
  const run = getStartTestRun({
    testset: 'My Test Set',
    description: 'desc',
    attributes: [{ value: 'tag' }],
  });

  assert.equal(run.testSetName, 'My Test Set');
  assert.equal(run.description, 'desc');
  assert.deepEqual(run.attributes, [{ value: 'tag' }]);
  assert.equal(typeof run.startTime, 'string');
  assert.ok(run.startTime.length > 0);
});

test('getTotalSpecs counts matching specPattern files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-cypress-listener-'));
  const e2eDir = path.join(root, 'cypress', 'e2e');
  fs.mkdirSync(e2eDir, { recursive: true });

  fs.writeFileSync(path.join(e2eDir, 'a.cy.js'), '');
  fs.writeFileSync(path.join(e2eDir, 'b.cy.js'), '');

  const specPattern = path.join(e2eDir, '**', '*.cy.js').replace(/\\/g, '/');

  const count = getTotalSpecs({
    specPattern,
    excludeSpecPattern: [],
    supportFile: path.join(root, 'cypress', 'support', 'e2e.js').replace(/\\/g, '/'),
    fixturesFolder: false,
  });

  assert.equal(count, 2);
});

test('getTotalSpecs leaves out the support file, and works without one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-cypress-listener-')).replace(/\\/g, '/');
  for (const file of ['a.cy.js', 'b.cy.js', 'support.cy.js']) {
    fs.writeFileSync(path.join(root, file), '');
  }

  const count = (supportFile: unknown) =>
    getTotalSpecs({ specPattern: `${root}/*.cy.js`, excludeSpecPattern: [], supportFile, fixturesFolder: false });

  try {
    assert.equal(count(`${root}/support.cy.js`), 2);
    assert.equal(count(false), 3); // Cypress' setting for "no support file"
    assert.equal(count(undefined), 3);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('isExplicitlyDisabled respects reporterOptions.disabled and ORANGEBEARD_DISABLED env var', () => {
  delete process.env.ORANGEBEARD_DISABLED;
  assert.equal(isExplicitlyDisabled({}), false);
  assert.equal(isExplicitlyDisabled(undefined), false);

  assert.equal(isExplicitlyDisabled({ disabled: true }), true);

  assert.equal(isExplicitlyDisabled({ disabled: false }), false);

  process.env.ORANGEBEARD_DISABLED = 'true';
  assert.equal(isExplicitlyDisabled({ disabled: false }), true);

  process.env.ORANGEBEARD_DISABLED = '0';
  assert.equal(isExplicitlyDisabled({ disabled: false }), false);

  delete process.env.ORANGEBEARD_DISABLED;
});
