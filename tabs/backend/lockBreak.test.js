// The parts of the stale-lock break that only an exact interleaving reaches:
// the put-back after a rename that moved a live lock, release refusing to
// delete a successor's lock, and the re-check before the rename. Each test
// stubs one fs call to stage the interleaving, so it is deterministic.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const { withFileLockSync } = require('./secureJsonStore');

const tempDir = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zaplie-lock-break-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const plantStale = (lockPath, ageMs) => {
  fs.writeFileSync(lockPath, '');
  const old = new Date(Date.now() - ageMs);
  fs.utimesSync(lockPath, old, old);
};

// A different file at `lockPath`, as another process taking the path would
// leave it: unlinked and created again (ext4 may hand it the same inode
// number), with an mtime that differs from the file it replaces.
const replaceWithLiveLock = lockPath => {
  fs.unlinkSync(lockPath);
  fs.closeSync(fs.openSync(lockPath, 'wx', 0o600));
  const now = new Date();
  fs.utimesSync(lockPath, now, now);
  return fs.statSync(lockPath);
};

const sameFile = (a, b) => a.ino === b.ino && a.mtimeMs === b.mtimeMs;

test('secureJsonStore: a live lock moved by the break is put back, and the writer waits', t => {
  // Staged: the path is taken by another process between the break's re-check
  // and its rename, so the rename moves a live lock. The break must notice
  // (inode and mtime) and link it back before anyone can take the free path.
  const filePath = path.join(tempDir(t), 'zap-records.json');
  const lockPath = `${filePath}.lock`;
  plantStale(lockPath, 60_000);
  const realRename = fs.renameSync;
  let live = null;
  t.after(() => {
    fs.renameSync = realRename;
  });
  fs.renameSync = (from, to) => {
    if (!live && from === lockPath && String(to).includes('.stale.')) {
      live = replaceWithLiveLock(lockPath);
    }
    return realRename(from, to);
  };
  assert.throws(
    () =>
      withFileLockSync(
        filePath,
        () => assert.fail('ran while another process held the lock'),
        { timeoutMs: 200 },
      ),
    error => error.status === 503,
  );
  assert.ok(live, 'the rename was staged');
  assert.equal(
    sameFile(fs.statSync(lockPath), live),
    true,
    "the other process's lock is back at the path",
  );
  assert.deepEqual(
    fs.readdirSync(path.dirname(filePath)),
    ['zap-records.json.lock'],
    'nothing left in a graveyard',
  );
});

test('secureJsonStore: release never deletes a lock that is no longer the one it took', t => {
  // Staged: while this holder runs, its lock is broken as stale and another
  // process takes the path. Releasing by path would delete the successor's lock.
  const filePath = path.join(tempDir(t), 'zap-records.json');
  const lockPath = `${filePath}.lock`;
  let successor = null;
  withFileLockSync(filePath, () => {
    successor = replaceWithLiveLock(lockPath);
  });
  assert.equal(
    fs.existsSync(lockPath),
    true,
    "the successor's lock survived the release",
  );
  assert.equal(sameFile(fs.statSync(lockPath), successor), true);
});

test('secureJsonStore: release compares the inode too, not only the mtime', t => {
  // The file at the path when the holder releases carries the same mtime as
  // the lock it took but another inode: a successor's lock. (utimes cannot
  // copy a nanosecond mtime, so the successor's identity is staged by a stat
  // stub at release time.) Only the inode tells them apart.
  const filePath = path.join(tempDir(t), 'zap-records.json');
  const lockPath = `${filePath}.lock`;
  const realStat = fs.statSync;
  t.after(() => {
    fs.statSync = realStat;
  });
  withFileLockSync(filePath, () => {
    const held = realStat(lockPath);
    fs.statSync = (target, ...rest) =>
      target === lockPath
        ? { ...held, ino: held.ino + 1, mtimeMs: held.mtimeMs }
        : realStat(target, ...rest);
  });
  fs.statSync = realStat;
  assert.equal(
    fs.existsSync(lockPath),
    true,
    "the successor's lock survived the release",
  );
});
