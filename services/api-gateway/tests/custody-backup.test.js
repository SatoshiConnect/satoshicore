'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createCustodyVault } = require('../custody');
const {
  createCustodyBackup,
  restoreCustodyBackup,
  decodeCustodyBackupKey,
} = require('../custody-backup');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'satoshicore-custody-backup-'));
  await fs.chmod(root, 0o700);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const masterKey = crypto.randomBytes(32);
  const backupKey = crypto.randomBytes(32);
  const source = path.join(root, 'source');
  const archive = path.join(root, 'custody.backup');
  const vault = createCustodyVault({ directory: source, masterKey });
  await vault.initialize();
  const first = await vault.create('google-subject-1');
  const second = await vault.create('google-subject-2');
  first.seed.fill(0);
  second.seed.fill(0);
  return { root, masterKey, backupKey, source, archive, vault };
}

test('encrypted custody backup restores the same wallets into a new isolated directory', async (t) => {
  const state = await fixture(t);
  const made = await createCustodyBackup({
    directory: state.source,
    archivePath: state.archive,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  });
  assert.equal(made.records, 2);
  assert.equal((await fs.stat(state.archive)).mode & 0o777, 0o600);

  const target = path.join(state.root, 'restore-drill', 'vault');
  await fs.mkdir(path.dirname(target), { mode: 0o700 });
  const restored = await restoreCustodyBackup({
    archivePath: state.archive,
    targetDirectory: target,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  });
  assert.equal(restored.records, 2);
  assert.equal((await fs.stat(target)).mode & 0o777, 0o700);

  const copy = createCustodyVault({ directory: target, masterKey: state.masterKey });
  const originalWallet = await state.vault.get('google-subject-1');
  const restoredWallet = await copy.get('google-subject-1');
  assert.equal(restoredWallet.address, originalWallet.address);
  assert.deepEqual(restoredWallet.seed, originalWallet.seed);
  originalWallet.seed.fill(0);
  restoredWallet.seed.fill(0);
});

test('restore rejects a wrong backup key or master key without creating a target', async (t) => {
  const state = await fixture(t);
  await createCustodyBackup({
    directory: state.source,
    archivePath: state.archive,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  });
  const wrongBackupKey = crypto.randomBytes(32);
  const wrongMasterKey = crypto.randomBytes(32);
  const backupTarget = path.join(state.root, 'restore-wrong-backup');
  const masterTarget = path.join(state.root, 'restore-wrong-master');
  await assert.rejects(restoreCustodyBackup({
    archivePath: state.archive,
    targetDirectory: backupTarget,
    masterKey: state.masterKey,
    backupKey: wrongBackupKey,
  }), /custody_backup_authentication_failed/);
  await assert.rejects(restoreCustodyBackup({
    archivePath: state.archive,
    targetDirectory: masterTarget,
    masterKey: wrongMasterKey,
    backupKey: state.backupKey,
  }), /custody_backup_corrupt/);
  await assert.rejects(fs.lstat(backupTarget), { code: 'ENOENT' });
  await assert.rejects(fs.lstat(masterTarget), { code: 'ENOENT' });
  wrongBackupKey.fill(0);
  wrongMasterKey.fill(0);
});

test('backup refuses unsafe storage, overlapping paths, identical keys, and overwrite', async (t) => {
  const state = await fixture(t);
  await createCustodyBackup({
    directory: state.source,
    archivePath: state.archive,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  });
  const before = await fs.readFile(state.archive);
  await assert.rejects(createCustodyBackup({
    directory: state.source,
    archivePath: state.archive,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  }), { code: 'EEXIST' });
  assert.deepEqual(await fs.readFile(state.archive), before);
  await assert.rejects(createCustodyBackup({
    directory: state.source,
    archivePath: path.join(state.source, 'nested.backup'),
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  }), /custody_backup_path_invalid/);
  await assert.rejects(createCustodyBackup({
    directory: state.source,
    archivePath: path.join(state.root, 'same-key.backup'),
    masterKey: state.masterKey,
    backupKey: state.masterKey,
  }), /custody_backup_keys_must_be_distinct/);

  const unsafeDirectory = path.join(state.root, 'unsafe');
  await fs.mkdir(unsafeDirectory, { mode: 0o700 });
  await fs.chmod(unsafeDirectory, 0o750);
  await assert.rejects(createCustodyBackup({
    directory: unsafeDirectory,
    archivePath: path.join(state.root, 'unsafe.backup'),
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  }), /custody_backup_storage_unsafe/);
});

test('restore rejects a tampered archive and does not leave a partial directory', async (t) => {
  const state = await fixture(t);
  await createCustodyBackup({
    directory: state.source,
    archivePath: state.archive,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  });
  const envelope = JSON.parse(await fs.readFile(state.archive, 'utf8'));
  const tag = Buffer.from(envelope.tag, 'base64');
  tag[0] ^= 1;
  envelope.tag = tag.toString('base64');
  tag.fill(0);
  const tampered = path.join(state.root, 'tampered.backup');
  await fs.writeFile(tampered, JSON.stringify(envelope), { mode: 0o600 });
  await fs.chmod(tampered, 0o600);
  const target = path.join(state.root, 'restore-tampered');
  await assert.rejects(restoreCustodyBackup({
    archivePath: tampered,
    targetDirectory: target,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
  }), /custody_backup_authentication_failed/);
  await assert.rejects(fs.lstat(target), { code: 'ENOENT' });
});

test('backup key parser accepts only canonical distinct-sized key material', () => {
  const key = crypto.randomBytes(32);
  assert.deepEqual(decodeCustodyBackupKey(key.toString('base64')), key);
  assert.throws(() => decodeCustodyBackupKey('not-a-key'), /custody_backup_key_invalid/);
  key.fill(0);
});
