'use strict';

// Offline backup/restore for the encrypted custody vault. The archive is
// encrypted with a separate operator-held 256-bit backup key; the vault master
// key remains in its separate secret manager and is required to verify restore.
// It never exports a plaintext wallet seed.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const BACKUP_AAD = Buffer.from('satoshicore-wallet-custody-backup-v1');
const MAX_RECORDS = 100_000;
const MAX_BACKUP_BYTES = 128 * 1024 * 1024;
const FILENAME_RE = /^[a-f0-9]{64}\.json$/;
const ADDRESS_RE = /^G[A-Z2-7]{55}$/;

function decodeKey(value, errorCode) {
  const encoded = String(value || '');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error(errorCode);
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error(errorCode);
  return key;
}

function encodeBase64(bytes) {
  if (!Buffer.isBuffer(bytes)) throw new Error('custody_backup_corrupt');
  return bytes.toString('base64');
}

function decodeBase64(value, expectedLength) {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('custody_backup_corrupt');
  }
  const bytes = Buffer.from(value, 'base64');
  if (bytes.toString('base64') !== value || (expectedLength !== undefined && bytes.length !== expectedLength)) {
    throw new Error('custody_backup_corrupt');
  }
  return bytes;
}

function canonicalJson(value) {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function manifestFor(masterKey, records) {
  const hmac = crypto.createHmac('sha256', masterKey);
  hmac.update('satoshicore-wallet-custody-manifest-v1\0');
  for (const record of records) {
    const name = Buffer.from(record.name, 'utf8');
    const content = decodeBase64(record.content);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(content.length);
    hmac.update(name).update(Buffer.from([0])).update(length).update(content);
    content.fill(0);
  }
  return hmac.digest();
}

function validateRecord(name, raw) {
  if (!FILENAME_RE.test(name) || !Buffer.isBuffer(raw) || raw.length > 4096) throw new Error('custody_backup_corrupt');
  let record;
  try { record = JSON.parse(raw.toString('utf8')); }
  catch { throw new Error('custody_backup_corrupt'); }
  if (!record || Object.keys(record).sort().join(',') !== 'address,ciphertext,createdAt,iv,tag,v'
    || record.v !== 1 || !ADDRESS_RE.test(record.address || '')) throw new Error('custody_backup_corrupt');
  decodeBase64(record.iv, 12);
  decodeBase64(record.ciphertext, 32);
  decodeBase64(record.tag, 16);
  if (!Number.isSafeInteger(record.createdAt) || record.createdAt < 0) throw new Error('custody_backup_corrupt');
}

function isWithin(parent, target) {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

async function readVaultDirectory(directory) {
  const absolute = path.resolve(directory);
  const dirInfo = await fs.lstat(absolute);
  if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink() || (dirInfo.mode & 0o077) !== 0) {
    throw new Error('custody_backup_storage_unsafe');
  }
  const names = (await fs.readdir(absolute)).sort();
  if (names.length > MAX_RECORDS || names.some((name) => !FILENAME_RE.test(name))) {
    throw new Error('custody_backup_storage_unsafe');
  }
  const records = [];
  for (const name of names) {
    const filePath = path.join(absolute, name);
    const info = await fs.lstat(filePath);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (info.mode & 0o077) !== 0) {
      throw new Error('custody_backup_storage_unsafe');
    }
    const raw = await fs.readFile(filePath);
    validateRecord(name, raw);
    records.push({ name, content: encodeBase64(raw) });
    raw.fill(0);
  }
  return records;
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function createCustodyBackup({ directory, archivePath, masterKey, backupKey, randomBytes = crypto.randomBytes }) {
  if (!directory || !archivePath || !Buffer.isBuffer(masterKey) || masterKey.length !== 32
    || !Buffer.isBuffer(backupKey) || backupKey.length !== 32) throw new Error('custody_backup_unavailable');
  if (crypto.timingSafeEqual(masterKey, backupKey)) throw new Error('custody_backup_keys_must_be_distinct');
  const absoluteDirectory = path.resolve(directory);
  const absoluteArchive = path.resolve(archivePath);
  if (isWithin(absoluteDirectory, absoluteArchive)) throw new Error('custody_backup_path_invalid');

  const records = await readVaultDirectory(absoluteDirectory);
  const manifest = manifestFor(masterKey, records);
  const payload = canonicalJson({
    v: 1,
    createdAt: Date.now(),
    records,
    manifest: manifest.toString('base64'),
  });
  if (payload.length > MAX_BACKUP_BYTES) {
    payload.fill(0);
    manifest.fill(0);
    throw new Error('custody_backup_too_large');
  }
  const iv = randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKey, iv);
  cipher.setAAD(BACKUP_AAD);
  const ciphertext = Buffer.concat([cipher.update(payload), cipher.final()]);
  const archive = canonicalJson({ v: 1, iv: encodeBase64(iv), ciphertext: encodeBase64(ciphertext), tag: encodeBase64(cipher.getAuthTag()) });
  payload.fill(0);
  manifest.fill(0);
  ciphertext.fill(0);
  iv.fill(0);

  const temporaryPath = path.join(path.dirname(absoluteArchive), `.${path.basename(absoluteArchive)}.${crypto.randomUUID()}.tmp`);
  let handle;
  let temporaryCreated = false;
  try {
    handle = await fs.open(temporaryPath, 'wx', 0o600);
    temporaryCreated = true;
    await handle.writeFile(archive);
    await handle.sync();
    await handle.chmod(0o600);
    await handle.close();
    handle = null;
    // Link only after the complete encrypted archive is durable. This also
    // refuses to overwrite an existing backup atomically.
    await fs.link(temporaryPath, absoluteArchive);
    await syncDirectory(path.dirname(absoluteArchive));
    await fs.unlink(temporaryPath);
    temporaryCreated = false;
    await syncDirectory(path.dirname(absoluteArchive));
    return { records: records.length, bytes: archive.length };
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (temporaryCreated) await fs.unlink(temporaryPath).catch(() => {});
    throw error;
  } finally { archive.fill(0); }
}

function decryptBackup(archive, backupKey) {
  if (!Buffer.isBuffer(archive) || archive.length > MAX_BACKUP_BYTES) throw new Error('custody_backup_corrupt');
  let envelope;
  try { envelope = JSON.parse(archive.toString('utf8')); }
  catch { throw new Error('custody_backup_corrupt'); }
  if (!envelope || envelope.v !== 1) throw new Error('custody_backup_corrupt');
  const iv = decodeBase64(envelope.iv, 12);
  const ciphertext = decodeBase64(envelope.ciphertext);
  const tag = decodeBase64(envelope.tag, 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', backupKey, iv);
  decipher.setAAD(BACKUP_AAD);
  decipher.setAuthTag(tag);
  try { return Buffer.concat([decipher.update(ciphertext), decipher.final()]); }
  catch { throw new Error('custody_backup_authentication_failed'); }
  finally { iv.fill(0); ciphertext.fill(0); tag.fill(0); }
}

function parseBackupPayload(payload, masterKey) {
  let parsed;
  try { parsed = JSON.parse(payload.toString('utf8')); }
  catch { throw new Error('custody_backup_corrupt'); }
  if (!parsed || parsed.v !== 1 || !Number.isSafeInteger(parsed.createdAt) || parsed.createdAt < 0
    || !Array.isArray(parsed.records) || parsed.records.length > MAX_RECORDS) throw new Error('custody_backup_corrupt');
  const expectedManifest = decodeBase64(parsed.manifest, 32);
  const records = parsed.records;
  let previous = '';
  try {
    for (const record of records) {
      if (!record || typeof record.name !== 'string' || record.name <= previous) throw new Error('custody_backup_corrupt');
      const raw = decodeBase64(record.content);
      validateRecord(record.name, raw);
      raw.fill(0);
      previous = record.name;
    }
    const actualManifest = manifestFor(masterKey, records);
    const matches = crypto.timingSafeEqual(actualManifest, expectedManifest);
    actualManifest.fill(0);
    if (!matches) throw new Error('custody_backup_corrupt');
    return { records };
  } catch (error) {
    expectedManifest.fill(0);
    throw error;
  } finally { expectedManifest.fill(0); }
}

async function restoreCustodyBackup({ archivePath, targetDirectory, masterKey, backupKey }) {
  if (!archivePath || !targetDirectory || !Buffer.isBuffer(masterKey) || masterKey.length !== 32
    || !Buffer.isBuffer(backupKey) || backupKey.length !== 32) {
    throw new Error('custody_backup_unavailable');
  }
  if (crypto.timingSafeEqual(masterKey, backupKey)) throw new Error('custody_backup_keys_must_be_distinct');
  const absoluteArchive = path.resolve(archivePath);
  const absoluteTarget = path.resolve(targetDirectory);
  if (isWithin(absoluteTarget, absoluteArchive) || isWithin(absoluteArchive, absoluteTarget)) {
    throw new Error('custody_backup_path_invalid');
  }
  const archiveInfo = await fs.lstat(absoluteArchive);
  if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink() || (archiveInfo.mode & 0o077) !== 0) {
    throw new Error('custody_backup_file_unsafe');
  }
  const archive = await fs.readFile(absoluteArchive);
  const payload = decryptBackup(archive, backupKey);
  archive.fill(0);
  let parsed;
  try { parsed = parseBackupPayload(payload, masterKey); }
  finally { payload.fill(0); }

  const parent = path.dirname(absoluteTarget);
  const parentInfo = await fs.lstat(parent);
  if (!parentInfo.isDirectory() || parentInfo.isSymbolicLink()) {
    throw new Error('custody_backup_path_invalid');
  }
  let directoryCreated = false;
  try {
    await fs.mkdir(absoluteTarget, { mode: 0o700 });
    directoryCreated = true;
    await fs.chmod(absoluteTarget, 0o700);
    for (const record of parsed.records) {
      const raw = decodeBase64(record.content);
      const filePath = path.join(absoluteTarget, record.name);
      const handle = await fs.open(filePath, 'wx', 0o600);
      try { await handle.writeFile(raw); await handle.sync(); }
      finally { await handle.close(); raw.fill(0); }
      await fs.chmod(filePath, 0o600);
    }
    await syncDirectory(absoluteTarget);
    await syncDirectory(parent);
    return { records: parsed.records.length };
  } catch (error) {
    if (directoryCreated) await fs.rm(absoluteTarget, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

module.exports = {
  createCustodyBackup,
  restoreCustodyBackup,
  decodeCustodyBackupKey: (value) => decodeKey(value, 'custody_backup_key_invalid'),
};
