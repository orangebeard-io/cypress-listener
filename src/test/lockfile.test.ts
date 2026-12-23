import test, { beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  createLockFile,
  deleteLockFile,
  isBlockingLockfile,
  isStaleLockfile,
  refreshLockFile,
} from '../reporter/lockfile';

const RUN = '11111111-1111-1111-1111-111111111111' as const;
const originalCwd = process.cwd();
const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-lockfile-'));
  process.chdir(dir);
});

afterEach(() => {
  delete process.env.ORANGEBEARD_LOCKFILE_INACTIVITY_MINUTES;
  process.chdir(originalCwd);
  fs.rmSync(dir, { recursive: true, force: true });
});

function lockfile(name: string, owner: { pid: number; host?: string } | null, inactiveMinutes = 0): string {
  const filename = `orangebeard-${name}.lock`;
  fs.writeFileSync(filename, owner ? JSON.stringify({ host: os.hostname(), ...owner }) : '');
  const time = new Date(Date.now() - inactiveMinutes * 60_000);
  fs.utimesSync(filename, time, time);
  return filename;
}

test('a lockfile is stale when its process is gone', () => {
  assert.equal(isStaleLockfile(lockfile('alive', { pid: process.pid })), false);
  assert.equal(isStaleLockfile(lockfile('dead', { pid: deadPid })), true);
  // The process cannot be checked on another machine that shares the folder
  assert.equal(isStaleLockfile(lockfile('elsewhere', { pid: deadPid, host: 'other-host' })), false);
});

test('a lockfile is stale after two hours without activity by default', () => {
  assert.equal(isStaleLockfile(lockfile('recent', { pid: process.pid }, 119)), false);
  assert.equal(isStaleLockfile(lockfile('inactive', { pid: process.pid }, 122)), true);
  assert.equal(isStaleLockfile(lockfile('empty-recent', null, 119)), false);
  assert.equal(isStaleLockfile(lockfile('empty-inactive', null, 122)), true);
});

test('the inactivity limit is configurable, and an invalid value falls back to the default', () => {
  const filename = lockfile('inactive', { pid: process.pid }, 10);

  process.env.ORANGEBEARD_LOCKFILE_INACTIVITY_MINUTES = '5';
  assert.equal(isStaleLockfile(filename), true);

  for (const invalid of ['', '0', '-5', 'abc']) {
    process.env.ORANGEBEARD_LOCKFILE_INACTIVITY_MINUTES = invalid;
    assert.equal(isStaleLockfile(filename), false, `value: "${invalid}"`);
  }
});

test('createLockFile removes stale lockfiles only', () => {
  const active = lockfile('active', { pid: process.pid });
  const dead = lockfile('dead', { pid: deadPid });
  const inactive = lockfile('inactive', null, 500);

  const own = createLockFile(RUN);

  assert.deepEqual(fs.readdirSync('.').sort(), [active, own].sort());
  assert.equal(fs.existsSync(dead) || fs.existsSync(inactive), false);
});

test('createLockFile leaves all lockfiles alone when cleanupOldLockfiles is false', () => {
  const dead = lockfile('dead', { pid: deadPid });
  createLockFile(RUN, { cleanupOldLockfiles: false });
  assert.ok(fs.existsSync(dead));
});

test('refreshLockFile keeps a lockfile active, at most once a minute', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const own = createLockFile(RUN);
  const past = new Date(Date.now() - 500 * 60_000);
  fs.utimesSync(own, past, past);

  t.mock.timers.tick(30_000);
  refreshLockFile(own);
  assert.equal(isStaleLockfile(own), true);

  t.mock.timers.tick(31_000);
  refreshLockFile(own);
  assert.equal(isStaleLockfile(own), false);
});

test('a short inactivity limit never removes the lockfile of a worker that reported within it', (t) => {
  process.env.ORANGEBEARD_LOCKFILE_INACTIVITY_MINUTES = '1';
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const own = createLockFile(RUN);
  fs.utimesSync(own, new Date(start), new Date(start));

  t.mock.timers.tick(55_000);
  refreshLockFile(own);
  t.mock.timers.tick(20_000); // reported 20 seconds ago
  assert.equal(isStaleLockfile(own), false);

  // activity that came too soon after a refresh to be written
  refreshLockFile(own);
  t.mock.timers.tick(10_000);
  refreshLockFile(own);
  t.mock.timers.tick(59_000);
  assert.equal(isStaleLockfile(own), false);

  t.mock.timers.tick(60_000);
  assert.equal(isStaleLockfile(own), true);
});

test('a missing lockfile never causes an error', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const own = createLockFile(RUN);
  deleteLockFile(own);
  deleteLockFile(own);
  t.mock.timers.tick(61_000);
  refreshLockFile(own);
  assert.equal(fs.existsSync(own), false);
});

test('Cypress waits for the lockfile of its own reporter, and not for those of other workers', () => {
  const reporterPid = process.pid;
  assert.equal(isBlockingLockfile(lockfile('own', { pid: reporterPid }), reporterPid), true);
  assert.equal(isBlockingLockfile(lockfile('own-inactive', { pid: reporterPid }, 500), reporterPid), true);
  assert.equal(isBlockingLockfile(lockfile('other', { pid: process.ppid }), reporterPid), false);
  assert.equal(isBlockingLockfile(lockfile('empty', null), reporterPid), true);
  assert.equal(isBlockingLockfile(lockfile('empty-inactive', null, 500), reporterPid), false);
});
