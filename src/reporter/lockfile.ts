import { UUID } from 'crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';

const DEFAULT_INACTIVITY_MINUTES = 120;
const REFRESH_INTERVAL_MS = 60_000;

export type LockfileOptions = {
  cleanupOldLockfiles?: boolean;
};

type LockfileOwner = { pid: number; host: string };

let lastRefresh = 0;

export function listLockfiles(): string[] {
  try {
    return fs.readdirSync(process.cwd()).filter((f) => /^orangebeard-.*\.lock$/i.test(f));
  } catch {
    return [];
  }
}

function inactivityLimitMs(): number {
  const minutes = Number(process.env.ORANGEBEARD_LOCKFILE_INACTIVITY_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_INACTIVITY_MINUTES) * 60_000;
}

/** Lockfiles of older listener versions are empty, so their owner is not known. */
function readOwner(filename: string): LockfileOwner | null {
  try {
    const owner = JSON.parse(fs.readFileSync(filename, 'utf8'));
    return Number.isInteger(owner?.pid) && owner.pid > 0 && typeof owner.host === 'string' ? owner : null;
  } catch {
    return null;
  }
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0); // signal 0 only checks whether the process exists
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Stale: its process is gone, or it did not report anything for too long. */
export function isStaleLockfile(filename: string): boolean {
  const owner = readOwner(filename);
  if (owner && owner.host === os.hostname() && !isRunning(owner.pid)) return true;

  try {
    return Date.now() - fs.statSync(filename).mtimeMs > inactivityLimitMs();
  } catch {
    return true; // removed in the meantime
  }
}

/**
 * Whether the Cypress process with the given reporter still has to wait for this lockfile. Its own
 * reporter's always counts, however long the final uploads take; another worker's never does.
 */
export function isBlockingLockfile(filename: string, reporterPid: number): boolean {
  const owner = readOwner(filename);
  if (owner) return owner.pid === reporterPid && owner.host === os.hostname();
  return !isStaleLockfile(filename);
}

function cleanupOldLockfiles(): void {
  for (const f of listLockfiles().filter(isStaleLockfile)) {
    try {
      fs.unlinkSync(f);
    } catch {
      // ignore
    }
  }
}

export function createLockFile(tempId: UUID, options: LockfileOptions = {}): string {
  if (options.cleanupOldLockfiles !== false) {
    cleanupOldLockfiles();
  }

  const existing = listLockfiles();
  if (existing.length > 0) {
    // eslint-disable-next-line no-console
    console.warn(`Previous lock file(s) present :${existing}. Is another test run still in progress?`);
  }

  // The pid keeps workers that share a run and a folder from removing each other's lockfile.
  const filename = `orangebeard-${tempId}-${process.pid}.lock`;
  const owner: LockfileOwner = { pid: process.pid, host: os.hostname() };
  fs.writeFileSync(filename, JSON.stringify(owner));
  lastRefresh = Date.now();
  return filename;
}

/** Marks the lockfile as active. Cheap enough to call for every reported item. */
export function refreshLockFile(filename: string): void {
  const now = Date.now();
  if (now - lastRefresh < REFRESH_INTERVAL_MS) return;
  lastRefresh = now;

  try {
    fs.utimesSync(filename, new Date(now), new Date(now));
  } catch {
    // ignore: a missing lockfile must not affect reporting
  }
}

export function deleteLockFile(filename: string): void {
  fs.rmSync(filename, { force: true });
}
