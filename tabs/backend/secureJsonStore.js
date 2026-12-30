// The mode argument of fs.writeFileSync only applies when the call creates the
// file, and these stores rewrite files that already exist. Writing to a fresh
// temporary file and renaming it over the target applies the mode for real and
// makes the replacement atomic, so a crash mid-write cannot truncate the store.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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

// `flag: 'wx'` refuses a temporary file that already exists instead of
// overwriting it (zapIdempotencyStore.js fences a broken lock holder with it).
const writeJsonSecure = (
  filePath,
  data,
  { tempPath = `${filePath}.${process.pid}.tmp`, flag = 'w' } = {},
) => {
  ensureSecureDir(path.dirname(filePath));
  try {
    fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), { mode: 0o600, flag });
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    // EEXIST: 'wx' refused a file that is not ours to remove.
    if (error.code !== 'EEXIST' && fs.existsSync(tempPath)) {
      fs.unlinkSync(tempPath);
    }
    throw error;
  }
};

// --- Cross-process lock ---------------------------------------------------
// Inside one process every read-modify-write of a store is synchronous, so
// nothing interleaves. Two processes on one ZAPLIE_DATA_DIR (the old and new
// process of a restart or deploy) can, and the later rename silently drops
// the earlier writer's change. A lock file taken with O_EXCL serialises them.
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
// itself. Safe because everything under the lock is synchronous.
const heldLocks = new Set();

/**
 * Takes `lockPath` if it is free: returns a release function, or null when
 * another holder has it. Release removes the lock only if it is still the one
 * taken (same inode and mtime), so a holder whose lock was broken as stale
 * cannot delete its successor's.
 */
const tryTakeLockSync = (lockPath) => {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw new StoreLockError(`${path.basename(lockPath)} could not be taken (${error.code || error.message})`);
  }
  let held;
  try {
    held = fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return () => {
    let current;
    try {
      current = fs.statSync(lockPath);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (current.ino !== held.ino || current.mtimeMs !== held.mtimeMs) return;
    try {
      fs.unlinkSync(lockPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  };
};

/**
 * Moves a stale lock out of the way. One breaker at a time, under an O_EXCL
 * `${lockPath}.breaking` marker: without it, a second waiter could break the
 * same stale lock, take the path and be writing while the first one's rename
 * moves that live lock away, and a third could take the path in the gap before
 * the put-back (two holders, lost records). A marker left by a crashed breaker
 * is dropped once it is 30 s old. Under the marker the lock is re-checked by
 * inode AND mtime, because ext4 reuses a freed inode number at once: a live
 * lock created since the stat has the stale one's number but a fresh mtime.
 * Returns false when another breaker holds the marker (the caller waits).
 */
const breakStaleLockSync = (lockPath, observed) => {
  const marker = `${lockPath}.breaking`;
  let fd;
  try {
    fd = fs.openSync(marker, 'wx', 0o600);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw new StoreLockError(`${path.basename(lockPath)} could not be broken (${error.code || error.message})`);
    }
    try {
      if (Date.now() - fs.statSync(marker).mtimeMs > STALE_LOCK_MS) fs.unlinkSync(marker);
    } catch (_error) {
      // Gone already: the other breaker finished.
    }
    return false;
  }
  fs.closeSync(fd);
  try {
    breakStaleLockUnderMarkerSync(lockPath, observed);
  } finally {
    try {
      fs.unlinkSync(marker);
    } catch (_error) {
      // Dropped as stale by a waiter; nothing to undo.
    }
  }
  return true;
};

const sameFile = (a, b) => a.ino === b.ino && a.mtimeMs === b.mtimeMs;

const breakStaleLockUnderMarkerSync = (lockPath, observed) => {
  const graveyard = `${lockPath}.stale.${process.pid}.${crypto.randomUUID()}`;
  let current;
  try {
    current = fs.statSync(lockPath);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new StoreLockError(`${path.basename(lockPath)} could not be inspected`);
  }
  if (!sameFile(current, observed)) return;
  try {
    fs.renameSync(lockPath, graveyard);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw new StoreLockError(`${path.basename(lockPath)} could not be broken`);
  }
  let moved;
  try {
    moved = fs.statSync(graveyard);
  } catch (_error) {
    return;
  }
  if (!sameFile(moved, observed)) {
    try {
      fs.linkSync(graveyard, lockPath);
    } catch (_error) {
      // A newer holder owns the path: the moved file is its live lock. Leave
      // it; its release checks the inode, so the stranded file blocks nobody.
      return;
    }
  }
  try {
    fs.unlinkSync(graveyard);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new StoreLockError(`${path.basename(lockPath)} could not be broken`);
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
    const release = tryTakeLockSync(lockPath);
    if (release) {
      heldLocks.add(lockPath);
      try {
        return fn();
      } finally {
        heldLocks.delete(lockPath);
        try {
          release();
        } catch (error) {
          // The change is written; a lock left behind is broken as stale by
          // the next writer, so this must not turn a done write into an error.
          console.warn(`Could not release ${path.basename(lockPath)}:`, error.code || error.message);
        }
      }
    }
    let lock;
    try {
      lock = fs.statSync(lockPath);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new StoreLockError(`${path.basename(lockPath)} could not be inspected`);
    }
    if (Date.now() - lock.mtimeMs > staleMs) {
      if (breakStaleLockSync(lockPath, lock)) continue;
    }
    if (Date.now() - startedAt >= timeoutMs) {
      throw new StoreLockError(`${path.basename(filePath)} is busy in another process; try again`);
    }
    sleepSync(LOCK_RETRY_MS);
  }
};

/**
 * A reservation that does not wait: returns a release function, or null when
 * another holder has `lockPath` and it is not yet `staleMs` old.
 */
const tryReserveSync = (lockPath, { staleMs }) => {
  ensureSecureDir(path.dirname(lockPath));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const release = tryTakeLockSync(lockPath);
    if (release) return release;
    let lock;
    try {
      lock = fs.statSync(lockPath);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw new StoreLockError(`${path.basename(lockPath)} could not be inspected`);
    }
    if (Date.now() - lock.mtimeMs <= staleMs) return null;
    // Another process is breaking it: that one takes the reservation.
    if (!breakStaleLockSync(lockPath, lock)) return null;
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
