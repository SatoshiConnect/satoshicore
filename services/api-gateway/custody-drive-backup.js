#!/usr/bin/env node
'use strict';

// Upload only the separately encrypted custody archive to the operator's
// Google Drive rclone remote. Vault keys stay in this process and are never
// passed to rclone. The uploaded bytes are downloaded to a private temp file
// and compared before the operation is reported as successful.
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const nodeFs = require('node:fs');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { masterKeyFromEnv } = require('./custody');
const { createCustodyBackup, decodeCustodyBackupKey } = require('./custody-backup');

const DRIVE_REMOTE_PREFIX = 'satoshicore-drive:';
const MAX_RCLONE_OUTPUT = 1024 * 1024;

function safeRemoteBase(value) {
  const remote = String(value || '');
  if (!remote.startsWith(DRIVE_REMOTE_PREFIX)) return false;
  const relativePath = remote.slice(DRIVE_REMOTE_PREFIX.length);
  if (!relativePath || relativePath.startsWith('/') || relativePath.includes('\\')
    || /[\u0000-\u001f\u007f]/.test(relativePath)
    || relativePath.split('/').some((part) => part === '.' || part === '..')) return false;
  return true;
}

function rcloneEnvironment(env) {
  const result = {
    PATH: env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    HOME: env.HOME || os.homedir(),
  };
  for (const key of ['RCLONE_CONFIG', 'RCLONE_CONFIG_PASS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY']) {
    if (env[key]) result[key] = env[key];
  }
  return result;
}

function runRclone(args, env, run = spawnSync) {
  const result = run('rclone', args, {
    env,
    encoding: 'utf8',
    stdio: 'ignore',
    timeout: 15 * 60 * 1000,
    maxBuffer: MAX_RCLONE_OUTPUT,
  });
  if (result?.error?.code === 'ENOENT') throw new Error('custody_backup_rclone_missing');
  if (result?.error || result?.status !== 0) throw new Error('custody_backup_google_drive_transfer_failed');
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const input = nodeFs.createReadStream(filePath);
    input.on('data', (chunk) => hash.update(chunk));
    input.on('error', reject);
    input.on('end', () => resolve(hash.digest()));
  });
}

async function backupToGoogleDrive({
  directory,
  remoteBase,
  masterKey,
  backupKey,
  env = process.env,
  tempRoot = os.tmpdir(),
  now = new Date(),
  uuid = crypto.randomUUID(),
  run = spawnSync,
}) {
  if (!safeRemoteBase(remoteBase)) throw new Error('custody_backup_google_drive_path_invalid');
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32
    || !Buffer.isBuffer(backupKey) || backupKey.length !== 32) {
    throw new Error('custody_backup_unavailable');
  }

  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const filename = `wallet-custody-${stamp}-${uuid}.backup`;
  const remotePath = `${remoteBase.replace(/\/$/, '')}/${filename}`;
  const workspace = await fs.mkdtemp(path.join(tempRoot, 'satoshicore-custody-drive-'));
  try {
    await fs.chmod(workspace, 0o700);
    const archivePath = path.join(workspace, filename);
    const verifiedPath = path.join(workspace, 'download-verification.backup');
    const uploadEnv = rcloneEnvironment(env);
    const created = await createCustodyBackup({ directory, archivePath, masterKey, backupKey });
    runRclone(['copyto', '--immutable', archivePath, remotePath], uploadEnv, run);
    runRclone(['copyto', remotePath, verifiedPath], uploadEnv, run);

    const verifiedInfo = await fs.lstat(verifiedPath);
    if (!verifiedInfo.isFile() || verifiedInfo.isSymbolicLink() || verifiedInfo.nlink !== 1
      || verifiedInfo.size !== created.bytes) {
      throw new Error('custody_backup_google_drive_verification_failed');
    }
    await fs.chmod(verifiedPath, 0o600);
    const [localHash, downloadedHash] = await Promise.all([
      sha256File(archivePath),
      sha256File(verifiedPath),
    ]);
    try {
      if (!crypto.timingSafeEqual(localHash, downloadedHash)) {
        throw new Error('custody_backup_google_drive_verification_failed');
      }
      return { bytes: created.bytes, sha256: localHash.toString('hex'), remotePath };
    } finally {
      localHash.fill(0);
      downloadedHash.fill(0);
    }
  } finally {
    await fs.rm(workspace, { recursive: true, force: true });
  }
}

async function main(env = process.env) {
  let masterKey;
  let backupKey;
  try {
    const remoteBase = env.NSAT_CUSTODY_DRIVE_PATH;
    if (!safeRemoteBase(remoteBase)) throw new Error('custody_backup_google_drive_path_invalid');
    masterKey = masterKeyFromEnv(env);
    backupKey = decodeCustodyBackupKey(env.NSAT_CUSTODY_BACKUP_KEY);
    if (masterKey.length !== backupKey.length || crypto.timingSafeEqual(masterKey, backupKey)) {
      throw new Error('custody_backup_keys_must_be_distinct');
    }
    const result = await backupToGoogleDrive({
      directory: env.NSAT_CUSTODY_DATA_DIR || '/var/lib/satoshicore/wallet-custody',
      remoteBase,
      masterKey,
      backupKey,
      env,
    });
    console.log(`Encrypted custody backup uploaded and verified (${result.bytes} bytes).`);
    return 0;
  } catch (error) {
    const safeCode = /^custody_[a-z0-9_]+$/.test(error?.message || '') ? error.message : 'custody_backup_failed';
    console.error(`Google Drive custody backup failed: ${safeCode}`);
    return 1;
  } finally {
    masterKey?.fill(0);
    backupKey?.fill(0);
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { backupToGoogleDrive, safeRemoteBase };
