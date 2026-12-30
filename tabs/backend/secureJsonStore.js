// The mode argument of fs.writeFileSync only applies when the call creates the
// file, and these stores rewrite files that already exist. Writing to a fresh
// temporary file and renaming it over the target applies the mode for real and
// makes the replacement atomic, so a crash mid-write cannot truncate the store.
const fs = require('fs');
const path = require('path');
const { breakStaleLock, isLockLost, tryTakeLock } = require('./lockDirectory');

// Directories whose chmod has already been refused by the filesystem. Azure
// Files (CIFS) — where ZAPLIE_DATA_DIR points in production on Linux App
// Service — answers chmod with EPERM, so retrying it on every write would burn
// a failing syscall per store write and repeat the same warning for ever.
const chmodRefused = new Set();

// Errnos that mean "this filesystem will not express that mode": the mount
// cannot honour it, or will not let us. Which one a mount picks is not
// contractual — CIFS, NFS, overlayfs and FUSE drivers differ — so the whole
// family is treated as a permissions limitation to warn about and carry on
// past. Anything else (ENOENT, EIO, ENOTDIR, ELOOP…) says the directory itself
// is wrong, which is a real fault and must not be written into.
const UNSUPPORTED_MODE_CODES = new Set([
  'EPERM',
  'EACCES',
  'EINVAL',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
]);

const ensureSecureDir = (dir) => {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // mkdirSync applies the mode only when it creates the directory, so an
  // existing store would keep whatever permissions it was given. Windows has no
  // POSIX mode to correct, so the check there would fire on every write.
  if (process.platform === 'win32' || chmodRefused.has(dir)) {
    return;
  }
  if ((fs.statSync(dir).mode & 0o777) === 0o700) {
    return;
  }
  try {
    fs.chmodSync(dir, 0o700);
  } catch (error) {
    if (!UNSUPPORTED_MODE_CODES.has(error.code)) {
      throw error;
    }
    // Tightening permissions is best effort: a mount that cannot express them
    // must not take every store write down with it.
    chmodRefused.add(dir);
    console.warn(
      `Could not restrict permissions on ${dir} (${error.code || error.message}). ` +
        'Continuing with the permissions the filesystem provides — secure the ' +
        'mount itself if it cannot honour chmod (Azure Files does not).',
    );
  }
};

// `commitPath`: where a lock holder writes before the rename (lockDirectory.js).
// Inside withFileLockSync it is that lock's. A holder whose lock was broken gets
// a 503 and changes nothing.
const writeJsonSecure = (filePath, data, commitPath = heldLocks.get(`${filePath}.lock`)) => {
  const tempPath = commitPath ?? `${filePath}.${process.pid}.tmp`;
  ensureSecureDir(path.dirname(filePath));
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    if (fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    if (commitPath && isLockLost(error)) {
      throw new StoreLockError(`the lock on ${path.basename(filePath)} was lost before the write`);
    }
    throw error;
  }
};

// --- Cross-process lock ---------------------------------------------------
// Inside one process every read-modify-write of a store is synchronous, so
// nothing interleaves. Two processes on one ZAPLIE_DATA_DIR (the old and new
// process of a restart or deploy) can, and the later rename silently drops
// the earlier writer's change. A lock (lockDirectory.js) serialises them.
const LOCK_RETRY_MS = 20;
const LOCK_TIMEOUT_MS = 2_000;
const STALE_LOCK_MS = 30_000;

class StoreLockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreLockError';
    this.status = 503;
  }
}

const sleepSync = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

// Lock paths this process holds right now: a writer that calls another writer
// of the same file runs inside the lock it already has instead of waiting on
// itself. Safe because everything under the lock is synchronous. The value is
// the path the holder writes through.
const heldLocks = new Map();

/**
 * One attempt at `lockPath`, breaking a stale lock on the way. `lock` is null
 * when another holder has it; `mayBeFree` then says whether to try again at once.
 */
const attemptLock = (lockPath, staleMs) => {
  try {
    const lock = tryTakeLock(lockPath);
    return { lock, mayBeFree: !lock && breakStaleLock(lockPath, staleMs) };
  } catch (error) {
    throw new StoreLockError(`${path.basename(lockPath)} could not be taken (${error.code || error.message})`);
  }
};

/**
 * Runs `fn` (synchronous) holding `${filePath}.lock`. Waits up to 2 s for
 * another holder, then throws a 503; a lock older than 30 s is crash-left and
 * broken. Reads need no lock: writeJsonSecure's rename is atomic.
 */
const withFileLockSync = (filePath, fn, { timeoutMs = LOCK_TIMEOUT_MS, staleMs = STALE_LOCK_MS } = {}) => {
  const lockPath = `${filePath}.lock`;
  if (heldLocks.has(lockPath)) return fn();
  ensureSecureDir(path.dirname(filePath));
  const startedAt = Date.now();
  for (;;) {
    const { lock, mayBeFree } = attemptLock(lockPath, staleMs);
    if (lock) {
      heldLocks.set(lockPath, lock.commitPath);
      try {
        return fn();
      } finally {
        heldLocks.delete(lockPath);
        try {
          lock.release();
        } catch (error) {
          // The change is written; a lock left behind is broken as stale by
          // the next writer, so this must not turn a done write into an error.
          console.warn(`Could not release ${path.basename(lockPath)}:`, error.code || error.message);
        }
      }
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new StoreLockError(`${path.basename(filePath)} is busy in another process; try again`);
    }
    if (!mayBeFree) sleepSync(LOCK_RETRY_MS);
  }
};

/**
 * A reservation that does not wait: returns a release function, or null when
 * another holder has `lockPath` and it is not yet `staleMs` old.
 */
const tryReserveSync = (lockPath, { staleMs }) => {
  ensureSecureDir(path.dirname(lockPath));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const { lock, mayBeFree } = attemptLock(lockPath, staleMs);
    if (lock) return lock.release;
    if (!mayBeFree) return null;
  }
  return null;
};

// Tests need a fresh "have we already warned about this directory" slate.
const resetChmodWarningsForTests = () => {
  chmodRefused.clear();
};

module.exports = {
  StoreLockError,
  ensureSecureDir,
  resetChmodWarningsForTests,
  tryReserveSync,
  withFileLockSync,
  writeJsonSecure,
};
