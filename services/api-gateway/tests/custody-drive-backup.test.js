'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createCustodyVault } = require('../custody');
const { backupToGoogleDrive, safeRemoteBase } = require('../custody-drive-backup');

async function fixture(t) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'satoshicore-custody-drive-test-'));
  await fsp.chmod(root, 0o700);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const masterKey = crypto.randomBytes(32);
  const backupKey = crypto.randomBytes(32);
  const source = path.join(root, 'vault');
  const vault = createCustodyVault({ directory: source, masterKey });
  await vault.initialize();
  const wallet = await vault.create('google-subject-test');
  wallet.seed.fill(0);
  return { root, masterKey, backupKey, source };
}

function fakeRclone({ corruptDownload = false, expectedEnv } = {}) {
  const drive = new Map();
  const calls = [];
  const run = (file, args, options) => {
    calls.push({ file, args, env: options.env });
    assert.equal(file, 'rclone');
    assert.equal(options.env.NSAT_CUSTODY_MASTER_KEY, undefined);
    assert.equal(options.env.NSAT_CUSTODY_BACKUP_KEY, undefined);
    assert.equal(options.env.FIREBASE_PRIVATE_KEY, undefined);
    assert.equal(options.env.RCLONE_CONFIG_PASS, 'config-password-test');
    assert.equal(options.env.RCLONE_CONFIG, expectedEnv.configPath);
    if (args[0] !== 'copyto') return { status: 1 };
    if (args[1] === '--immutable') {
      const content = fs.readFileSync(args[2]);
      drive.set(args[3], content);
      return { status: 0 };
    }
    const content = Buffer.from(drive.get(args[1]));
    if (corruptDownload) content[content.length - 1] ^= 1;
    fs.writeFileSync(args[2], content, { mode: 0o600, flag: 'wx' });
    content.fill(0);
    return { status: 0 };
  };
  return { run, drive, calls };
}

test('Drive backup uploads only encrypted bytes and verifies a byte-for-byte download', async (t) => {
  const state = await fixture(t);
  const tempRoot = path.join(state.root, 'temp');
  await fsp.mkdir(tempRoot, { mode: 0o700 });
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: state.root,
    RCLONE_CONFIG: path.join(state.root, 'rclone.conf'),
    RCLONE_CONFIG_PASS: 'config-password-test',
    NSAT_CUSTODY_MASTER_KEY: state.masterKey.toString('base64'),
    NSAT_CUSTODY_BACKUP_KEY: state.backupKey.toString('base64'),
    FIREBASE_PRIVATE_KEY: 'must-not-reach-rclone',
  };
  const remoteBase = 'satoshicore-drive:wallet-custody';
  const fake = fakeRclone({ expectedEnv: { configPath: env.RCLONE_CONFIG } });
  const result = await backupToGoogleDrive({
    directory: state.source,
    remoteBase,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
    env,
    tempRoot,
    now: new Date('2026-12-05T03:00:00.000Z'),
    uuid: '12345678-1234-4234-8234-123456789abc',
    run: fake.run,
  });

  assert.match(result.remotePath, /^satoshicore-drive:wallet-custody\/wallet-custody-20261205T030000Z-/);
  assert.equal(result.bytes, fake.drive.get(result.remotePath).length);
  assert.equal(fake.calls.length, 2);
  assert.equal(fake.calls[0].args[1], '--immutable');
  assert.deepEqual(await fsp.readdir(tempRoot), []);
  assert.equal(safeRemoteBase('satoshicore-drive:wallet-custody'), true);
  assert.equal(safeRemoteBase('other-drive:wallet-custody'), false);
  assert.equal(safeRemoteBase('satoshicore-drive:../public'), false);
  assert.equal(safeRemoteBase('satoshicore-drive:/root'), false);
});

test('Drive backup is not reported successful when downloaded ciphertext differs', async (t) => {
  const state = await fixture(t);
  const tempRoot = path.join(state.root, 'temp');
  await fsp.mkdir(tempRoot, { mode: 0o700 });
  const env = {
    PATH: '/usr/bin:/bin',
    HOME: state.root,
    RCLONE_CONFIG: path.join(state.root, 'rclone.conf'),
    RCLONE_CONFIG_PASS: 'config-password-test',
  };
  const fake = fakeRclone({ corruptDownload: true, expectedEnv: { configPath: env.RCLONE_CONFIG } });

  await assert.rejects(backupToGoogleDrive({
    directory: state.source,
    remoteBase: 'satoshicore-drive:wallet-custody',
    masterKey: state.masterKey,
    backupKey: state.backupKey,
    env,
    tempRoot,
    run: fake.run,
  }), /custody_backup_google_drive_verification_failed/);
  assert.deepEqual(await fsp.readdir(tempRoot), []);
});

test('Drive backup refuses an unavailable rclone or an unapproved remote', async (t) => {
  const state = await fixture(t);
  const tempRoot = path.join(state.root, 'temp');
  await fsp.mkdir(tempRoot, { mode: 0o700 });
  const base = {
    directory: state.source,
    masterKey: state.masterKey,
    backupKey: state.backupKey,
    env: { PATH: '/usr/bin:/bin', HOME: state.root },
    tempRoot,
  };
  await assert.rejects(backupToGoogleDrive({
    ...base,
    remoteBase: 'any-drive:wallet-custody',
    run: () => { throw new Error('must not run'); },
  }), /custody_backup_google_drive_path_invalid/);
  await assert.rejects(backupToGoogleDrive({
    ...base,
    remoteBase: 'satoshicore-drive:wallet-custody',
    run: () => ({ status: null, error: Object.assign(new Error('not found'), { code: 'ENOENT' }) }),
  }), /custody_backup_rclone_missing/);
  assert.deepEqual(await fsp.readdir(tempRoot), []);
});
