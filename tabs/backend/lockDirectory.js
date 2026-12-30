// A cross-process lock whose holder can no longer write once it is broken.
//
// The lock is a directory with one directory in it, named after its holder:
//
//   <store>.lock/<holder id>/
//
// The holder writes the new store inside its own directory and renames it over
// the store from there. Breaking the lock renames the holder's directory away,
// in one step. A holder that was only slow then finds its path gone (ENOENT),
// whatever it was doing, and never creates it again.
//
// Ids are random, so breaking and releasing can only touch the holder they
// name. An empty lock has no holder: rmdir frees it, and fails if somebody is
// in it by then. Nothing here depends on inode numbers, or on a rename failing
// because its target exists: network shares and local disks differ in both.
//
// A process can die between any two steps: the lock is then held until it is
// stale, or empty and free.
const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');

const COMMIT_FILE = 'store.json';
// How long an empty lock is left to the process that is about to move in. Too
// short only costs that process another try.
const EMPTY_LOCK_MS = 1_000;

// Somebody else has the path, or has a file in it open (Windows and SMB). The
// caller waits and tries again.
const BUSY_CODES = new Set(['EACCES', 'EBUSY', 'EEXIST', 'EISDIR', 'ENOTDIR', 'ENOTEMPTY', 'EPERM']);
// The same two codes with no lock at the path: the directory cannot be written.
// Windows also gives them for a moment while a lock is being removed, so it
// takes a few in a row to believe it.
const DENIED_CODES = new Set(['EACCES', 'EPERM']);
const MAX_DENIED = 5;

/** True when `lockPath` is gone. It stays when somebody is in it. */
const removeIfEmpty = (lockPath) => {
  try {
    fs.rmdirSync(lockPath);
    return true;
  } catch (error) {
    return error.code === 'ENOENT';
  }
};

/**
 * Takes `lockPath` if it is free, else returns null. The holder writes through
 * `commitPath`: creating or renaming it fails once the lock is broken.
 */
const tryTakeLock = (lockPath) => {
  const id = randomUUID();
  const holder = path.join(lockPath, id);
  const release = () => {
    fs.rmSync(holder, { recursive: true, force: true });
    removeIfEmpty(lockPath);
  };
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  try {
    fs.mkdirSync(lockPath, { mode: 0o700 });
  } catch (error) {
    const denied = DENIED_CODES.has(error.code) && !fs.existsSync(lockPath);
    if (BUSY_CODES.has(error.code) && !denied) return null;
    throw error;
  }
  try {
    fs.mkdirSync(holder, { mode: 0o700 });
    // A process that stalls between the two can move into a lock that is by
    // then somebody else's. Each moves in before it looks, so at most one of
    // them finds itself alone, and only that one holds the lock.
    const ids = fs.readdirSync(lockPath);
    if (ids.length === 1 && ids[0] === id) {
      return { commitPath: path.join(holder, COMMIT_FILE), release };
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !BUSY_CODES.has(error.code)) {
      release();
      throw error;
    }
  }
  release();
  return null;
};

/**
 * Breaks the lock if its holder took it more than `staleMs` ago. True when the
 * path may be free now, false when the caller must wait.
 */
const breakStaleLock = (lockPath, staleMs) => {
  const olderThan = (stat, ms) => Date.now() - stat.mtimeMs > ms;
  try {
    const lock = fs.lstatSync(lockPath);
    if (!lock.isDirectory()) {
      // A lock file from an earlier version of this code. It has no holder id.
      // unlink cannot remove a directory, so never a lock taken meanwhile.
      if (!olderThan(lock, staleMs)) return false;
      fs.unlinkSync(lockPath);
      return true;
    }
    const ids = fs.readdirSync(lockPath);
    if (ids.length === 0 && !olderThan(lock, EMPTY_LOCK_MS)) return false;
    for (const id of ids) {
      const holder = path.join(lockPath, id);
      if (!olderThan(fs.lstatSync(holder), staleMs)) return false;
      const broken = `${lockPath}.stale.${id}`;
      fs.renameSync(holder, broken);
      try {
        fs.rmSync(broken, { recursive: true, force: true });
      } catch (_error) {
        // The holder still has a file open in it. It is out of the way.
      }
    }
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (BUSY_CODES.has(error.code)) return false;
    throw error;
  }
  return removeIfEmpty(lockPath);
};

/**
 * One caller's attempts at `lockPath`. Each call takes the lock if it is free,
 * or breaks a stale one and tries once more. Without a lock the caller must wait
 * before the next call, or give up; `denied` says that nobody has the lock but
 * it cannot be made. The error is thrown once that happens five times in a row.
 */
const createLockAttempt = (lockPath, staleMs) => {
  let deniedInARow = 0;
  return () => {
    try {
      let lock = tryTakeLock(lockPath);
      if (!lock && breakStaleLock(lockPath, staleMs)) lock = tryTakeLock(lockPath);
      deniedInARow = 0;
      return { lock, denied: false };
    } catch (error) {
      deniedInARow += 1;
      if (!DENIED_CODES.has(error.code) || deniedInARow >= MAX_DENIED) throw error;
      return { lock: null, denied: true };
    }
  };
};

/** True for the error a holder gets when it writes after its lock was broken. */
const isLockLost = (error) => error.code === 'ENOENT' || error.code === 'ENOTDIR';

module.exports = { breakStaleLock, createLockAttempt, isLockLost, tryTakeLock };
