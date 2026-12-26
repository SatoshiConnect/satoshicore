#!/usr/bin/env node
'use strict';

const path = require('node:path');
const { masterKeyFromEnv } = require('./custody');
const {
  createCustodyBackup,
  restoreCustodyBackup,
  decodeCustodyBackupKey,
} = require('./custody-backup');

function usage() {
  console.error('Usage: node custody-backup-cli.js backup <archive-path>');
  console.error('   or: node custody-backup-cli.js restore <archive-path> <new-data-directory>');
  console.error('Requires NSAT_CUSTODY_DATA_DIR, NSAT_CUSTODY_MASTER_KEY, and a separate NSAT_CUSTODY_BACKUP_KEY.');
}

async function main(args = process.argv.slice(2), env = process.env) {
  const [command, archivePath, targetDirectory] = args;
  if ((command === 'backup' && (args.length !== 2 || !archivePath))
    || (command === 'restore' && (args.length !== 3 || !archivePath || !targetDirectory))
    || !['backup', 'restore'].includes(command)) {
    usage();
    return 2;
  }

  let masterKey;
  let backupKey;
  try {
    masterKey = masterKeyFromEnv(env);
    backupKey = decodeCustodyBackupKey(env.NSAT_CUSTODY_BACKUP_KEY);
    if (masterKey.length !== backupKey.length || require('node:crypto').timingSafeEqual(masterKey, backupKey)) {
      throw new Error('custody_backup_keys_must_be_distinct');
    }

    if (command === 'backup') {
      const result = await createCustodyBackup({
        directory: env.NSAT_CUSTODY_DATA_DIR || '/var/lib/satoshicore/wallet-custody',
        archivePath: path.resolve(archivePath),
        masterKey,
        backupKey,
      });
      console.log(`Encrypted custody backup created: ${result.records} records, ${result.bytes} bytes.`);
      return 0;
    }

    const result = await restoreCustodyBackup({
      archivePath: path.resolve(archivePath),
      targetDirectory: path.resolve(targetDirectory),
      masterKey,
      backupKey,
    });
    console.log(`Custody archive verified and restored: ${result.records} encrypted records.`);
    return 0;
  } catch (error) {
    const safeCode = /^custody_[a-z0-9_]+$/.test(error?.message || '') ? error.message : 'custody_backup_failed';
    console.error(`Custody backup operation failed: ${safeCode}`);
    return 1;
  } finally {
    masterKey?.fill(0);
    backupKey?.fill(0);
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; });
}

module.exports = { main };
