'use strict';

// Google-account-bound custody for the web wallet. Private seeds are encrypted
// at rest with an operator-managed 256-bit key and are returned only to the
// Firebase user whose signed ID token was verified. This changes the wallet's
// trust model: the gateway can recover the key. Never enable without the
// custody disclosures and a protected NSAT_CUSTODY_MASTER_KEY.
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const STRKEY_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const SEED_VERSION = 144;
const ACCOUNT_VERSION = 48;
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const CERTS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
let certificateCache = { keys: null, expiresAt: 0 };

function crc16xmodem(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function base32Encode(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += STRKEY_ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += STRKEY_ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

function base32Decode(value) {
  let buffer = 0;
  let bits = 0;
  const out = [];
  for (const char of value) {
    const digit = STRKEY_ALPHABET.indexOf(char);
    if (digit < 0) throw new Error('invalid_strkey');
    buffer = (buffer << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      out.push((buffer >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function encodeStrkey(version, payload) {
  if (!Buffer.isBuffer(payload) || payload.length !== 32) throw new Error('invalid_seed');
  const body = Buffer.concat([Buffer.from([version]), payload]);
  const checksum = crc16xmodem(body);
  return base32Encode(Buffer.concat([body, Buffer.from([checksum & 255, checksum >>> 8])]));
}

function decodeStrkey(value, expectedVersion) {
  const raw = base32Decode(String(value || '').trim().toUpperCase());
  if (raw.length !== 35 || raw[0] !== expectedVersion) throw new Error('invalid_seed');
  const body = raw.subarray(0, 33);
  const expected = crc16xmodem(body);
  if (raw[33] !== (expected & 255) || raw[34] !== (expected >>> 8)) throw new Error('invalid_seed');
  return Buffer.from(raw.subarray(1, 33));
}

function publicKeyForSeed(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new Error('invalid_seed');
  const privateKey = crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicDer = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  if (publicDer.length !== ED25519_SPKI_PREFIX.length + 32
    || !publicDer.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error('invalid_seed');
  }
  return Buffer.from(publicDer.subarray(ED25519_SPKI_PREFIX.length));
}

function addressForSeed(seed) {
  return encodeStrkey(ACCOUNT_VERSION, publicKeyForSeed(seed));
}

function masterKeyFromEnv(env = process.env) {
  const encoded = String(env.NSAT_CUSTODY_MASTER_KEY || '');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('custody_unavailable');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('custody_unavailable');
  return key;
}

async function loadFirebaseKeys(fetchImpl = globalThis.fetch, now = Date.now()) {
  if (certificateCache.keys && certificateCache.expiresAt > now) return certificateCache.keys;
  const response = await fetchImpl(CERTS_URL, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('identity_provider_unavailable');
  const payload = await response.json();
  if (!Array.isArray(payload.keys)) throw new Error('identity_provider_unavailable');
  const cacheControl = response.headers?.get?.('cache-control') || '';
  const maxAge = Number(cacheControl.match(/max-age=(\d+)/i)?.[1] || 300);
  certificateCache = { keys: payload.keys, expiresAt: now + Math.max(60, Math.min(maxAge, 3600)) * 1000 };
  return certificateCache.keys;
}

async function verifyFirebaseIdToken(token, { projectId, fetchImpl = globalThis.fetch, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  if (!projectId || typeof token !== 'string' || token.length > 8192) throw new Error('unauthorized');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('unauthorized');
  let header;
  let claims;
  let signature;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    signature = Buffer.from(parts[2], 'base64url');
  } catch { throw new Error('unauthorized'); }
  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !/^[\w-]{1,128}$/.test(header.kid)) throw new Error('unauthorized');
  const key = (await loadFirebaseKeys(fetchImpl)).find((candidate) => candidate.kid === header.kid && candidate.kty === 'RSA');
  if (!key) throw new Error('unauthorized');
  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  let valid = false;
  try { valid = crypto.verify('RSA-SHA256', signed, crypto.createPublicKey({ key, format: 'jwk' }), signature); }
  catch { throw new Error('unauthorized'); }
  if (!valid || claims.iss !== `https://securetoken.google.com/${projectId}`
    || claims.aud !== projectId || !Number.isInteger(claims.exp) || claims.exp <= nowSeconds
    || !Number.isInteger(claims.iat) || claims.iat > nowSeconds + 60
    || !Number.isInteger(claims.auth_time) || claims.auth_time > nowSeconds + 60
    || typeof claims.sub !== 'string' || claims.sub.length < 1 || claims.sub.length > 128
    || claims.firebase?.sign_in_provider !== 'google.com'
    || !Array.isArray(claims.firebase?.identities?.['google.com'])
    || typeof claims.firebase.identities['google.com'][0] !== 'string'
    || !/^[A-Za-z0-9_-]{1,255}$/.test(claims.firebase.identities['google.com'][0])) {
    throw new Error('unauthorized');
  }
  // Google provider UIDs are stable across Firebase and the Chat account
  // service. Firebase's local UID is retained only to migrate records made
  // before custody was keyed by the Google identity.
  return { uid: claims.firebase.identities['google.com'][0], firebaseUid: claims.sub };
}

function bridgeKeyFromEnv(env = process.env) {
  const encoded = String(env.NSAT_CUSTODY_BRIDGE_SECRET || '');
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) throw new Error('custody_bridge_unavailable');
  const key = Buffer.from(encoded, 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('custody_bridge_unavailable');
  return key;
}

function verifyChatBridgeToken(token, { secret = bridgeKeyFromEnv(), nowSeconds = Math.floor(Date.now() / 1000), method, body } = {}) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32 || typeof token !== 'string' || token.length > 4096) throw new Error('unauthorized');
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('unauthorized');
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch { throw new Error('unauthorized'); }
  if (header.alg !== 'HS256' || header.typ !== 'JWT') throw new Error('unauthorized');
  const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  const actual = Buffer.from(parts[2], 'base64url');
  const requestBody = Buffer.isBuffer(body) ? body : Buffer.alloc(0);
  const requestHash = crypto.createHash('sha256').update(requestBody).digest('base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)
    || claims.iss !== 'https://chat.satoshicore.org'
    || claims.aud !== 'https://wallet.satoshicore.org/api/v1/custody/wallet'
    || typeof claims.sub !== 'string' || !/^[A-Za-z0-9_-]{1,255}$/.test(claims.sub)
    || !Number.isInteger(claims.iat) || claims.iat > nowSeconds + 15 || nowSeconds - claims.iat > 90
    || !Number.isInteger(claims.exp) || claims.exp <= nowSeconds || claims.exp > claims.iat + 90
    || typeof claims.jti !== 'string' || !/^[A-Za-z0-9_-]{20,100}$/.test(claims.jti)
    || claims.method !== method || !['GET', 'POST'].includes(claims.method)
    || claims.body_sha256 !== requestHash) {
    throw new Error('unauthorized');
  }
  return { uid: claims.sub, bridge: true, jti: claims.jti, exp: claims.exp };
}

function createCustodyVault({ directory, masterKey, randomBytes = crypto.randomBytes, now = Date.now } = {}) {
  if (!directory || !Buffer.isBuffer(masterKey) || masterKey.length !== 32) throw new Error('custody_unavailable');
  const dir = path.resolve(directory);

  function filename(uid) {
    if (typeof uid !== 'string' || uid.length < 1 || uid.length > 128) throw new Error('invalid_account');
    const digest = crypto.createHmac('sha256', masterKey).update(uid).digest('hex');
    return path.join(dir, `${digest}.json`);
  }

  function encrypt(uid, address, seed) {
    const iv = randomBytes(12);
    const aad = Buffer.from(`satoshicore-wallet-custody-v1\0${uid}\0${address}`);
    const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()]);
    return { v: 1, address, iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'), tag: cipher.getAuthTag().toString('base64'), createdAt: now() };
  }

  function decrypt(uid, record) {
    if (!record || record.v !== 1 || !/^G[A-Z2-7]{55}$/.test(record.address || '')) throw new Error('custody_corrupt');
    const iv = Buffer.from(record.iv || '', 'base64');
    const ciphertext = Buffer.from(record.ciphertext || '', 'base64');
    const tag = Buffer.from(record.tag || '', 'base64');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length !== 32) throw new Error('custody_corrupt');
    const aad = Buffer.from(`satoshicore-wallet-custody-v1\0${uid}\0${record.address}`);
    const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const seed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (addressForSeed(seed) !== record.address) {
      seed.fill(0);
      throw new Error('custody_corrupt');
    }
    return seed;
  }

  async function ensureDirectory() {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await fs.lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('custody_unavailable');
    await fs.chmod(dir, 0o700);
    await syncDirectory(dir);
    await syncDirectory(path.dirname(dir));
  }

  async function syncDirectory(directory) {
    const handle = await fs.open(directory, 'r');
    try { await handle.sync(); }
    finally { await handle.close(); }
  }

  async function remove(uid) {
    try { await fs.unlink(filename(uid)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  async function read(uid) {
    try {
      const raw = await fs.readFile(filename(uid), 'utf8');
      const record = JSON.parse(raw);
      const seed = decrypt(uid, record);
      return { address: record.address, seed };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error instanceof SyntaxError) throw new Error('custody_corrupt');
      throw error;
    }
  }

  async function putIfAbsent(uid, seed) {
    const address = addressForSeed(seed);
    await ensureDirectory();
    const destination = filename(uid);
    const temporary = path.join(dir, `.${path.basename(destination)}.${crypto.randomUUID()}.tmp`);
    const record = encrypt(uid, address, seed);
    try {
      const handle = await fs.open(temporary, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify(record));
        await handle.sync();
      } finally { await handle.close(); }
      await fs.link(temporary, destination);
      await fs.chmod(destination, 0o600);
      // Do not return the signing key until both encrypted file contents and
      // the directory entry are durable across a host or power failure.
      await syncDirectory(dir);
      const storedSeed = Buffer.from(seed);
      return { address, seed: storedSeed, created: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await read(uid);
      return { ...existing, created: false };
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }

  return Object.freeze({
    // Validate and secure the persistence path before the HTTP listener opens.
    // This prevents a mis-mounted or unwritable volume from looking healthy
    // until a user attempts first-time wallet provisioning.
    async initialize() { await ensureDirectory(); },
    async get(uid) { return read(uid); },
    async create(uid) {
      const existing = await read(uid);
      if (existing) return { ...existing, created: false };
      const seed = randomBytes(32);
      try { return await putIfAbsent(uid, seed); }
      finally { seed.fill(0); }
    },
    async importSeed(uid, encodedSeed, expectedAddress) {
      const seed = decodeStrkey(encodedSeed, SEED_VERSION);
      try {
        const actualAddress = addressForSeed(seed);
        if (expectedAddress && actualAddress !== expectedAddress) throw new Error('wallet_address_mismatch');
        const existing = await read(uid);
        if (existing) {
          if (existing.address !== actualAddress) {
            existing.seed.fill(0);
            throw new Error('wallet_already_exists');
          }
          return { ...existing, created: false };
        }
        return await putIfAbsent(uid, seed);
      } finally { seed.fill(0); }
    },
    async remove(uid) { await remove(uid); },
    encodeSeed(seed) { return encodeStrkey(SEED_VERSION, seed); },
  });
}

function createCustodyController({ vault, projectId, verify = verifyFirebaseIdToken, verifyBridge = verifyChatBridgeToken, now = Date.now } = {}) {
  if (!vault || !projectId) throw new Error('custody_unavailable');
  const buckets = new Map();
  const consumedBridgeTokens = new Map();
  return async function handleCustody({ method, authorization, body }) {
    const match = /^Bearer ([A-Za-z0-9._~-]{20,8192})$/.exec(String(authorization || ''));
    if (!match) return { status: 401, body: { error: 'Google sign-in required.' } };
    let identity;
    try { identity = await verify(match[1], { projectId }); }
    catch {
      try { identity = await verifyBridge(match[1], { nowSeconds: Math.floor(now() / 1000), method, body }); }
      catch { return { status: 401, body: { error: 'Google sign-in expired. Sign in again.' } }; }
    }
    if (!identity?.uid) return { status: 401, body: { error: 'Google sign-in expired. Sign in again.' } };
    if (identity.bridge) {
      const nowSeconds = Math.floor(now() / 1000);
      for (const [jti, expires] of consumedBridgeTokens) if (expires <= nowSeconds) consumedBridgeTokens.delete(jti);
      if (consumedBridgeTokens.has(identity.jti)) return { status: 401, body: { error: 'Google sign-in expired. Sign in again.' } };
      consumedBridgeTokens.set(identity.jti, identity.exp);
      if (consumedBridgeTokens.size > 50_000) return { status: 503, body: { error: 'Wallet recovery is temporarily unavailable.' } };
    }

    async function getCanonicalWallet() {
      const currentWallet = await vault.get(identity.uid);
      if (!identity.firebaseUid || identity.firebaseUid === identity.uid) return currentWallet;
      if (currentWallet) {
        const legacyWallet = await vault.get(identity.firebaseUid);
        if (legacyWallet) {
          try {
            if (legacyWallet.address === currentWallet.address) await vault.remove(identity.firebaseUid);
          } finally { legacyWallet.seed.fill(0); }
        }
        return currentWallet;
      }
      const legacyWallet = await vault.get(identity.firebaseUid);
      if (!legacyWallet) return null;
      try {
        const migrated = await vault.importSeed(identity.uid, vault.encodeSeed(legacyWallet.seed), legacyWallet.address);
        // Remove the Firebase-UID record only after the canonical record is
        // durably written. On a deletion failure the next login safely retries.
      await vault.remove(identity.firebaseUid);
        return migrated;
      } finally { legacyWallet.seed.fill(0); }
    }
    const current = now();
    let bucket = buckets.get(identity.uid);
    if (!bucket || current >= bucket.resetAt) bucket = { count: 0, resetAt: current + 60_000 };
    bucket.count += 1;
    buckets.set(identity.uid, bucket);
    if (buckets.size > 10_000) {
      for (const [uid, entry] of buckets) if (entry.resetAt <= current) buckets.delete(uid);
    }
    if (bucket.count > 12) return { status: 429, body: { error: 'Too many wallet requests. Try again shortly.' } };

    if (method === 'GET') {
      try {
        const result = await getCanonicalWallet();
        if (!result) return { status: 404, body: { error: 'wallet_not_found' } };
        const response = { address: result.address, seed: vault.encodeSeed(result.seed) };
        result.seed.fill(0);
        return { status: 200, body: response };
      } catch { return { status: 503, body: { error: 'Wallet recovery is temporarily unavailable.' } }; }
    }
    if (method !== 'POST') return { status: 405, body: { error: 'Method not allowed.' } };

    let input = {};
    try { input = body ? JSON.parse(body.toString('utf8')) : {}; }
    catch { return { status: 400, body: { error: 'Invalid request.' } }; }
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['seed', 'address'].includes(key))
      || (input.seed !== undefined && (typeof input.seed !== 'string' || input.seed.length > 64))) {
      return { status: 400, body: { error: 'Invalid wallet request.' } };
    }
    try {
      const existing = await getCanonicalWallet();
      let result;
      if (existing && input.seed) {
        try { result = await vault.importSeed(identity.uid, input.seed, input.address); }
        finally { existing.seed.fill(0); }
      } else {
        result = existing || (input.seed
          ? await vault.importSeed(identity.uid, input.seed, input.address)
          : await vault.create(identity.uid));
      }
      const response = { address: result.address, seed: vault.encodeSeed(result.seed), created: result.created };
      result.seed.fill(0);
      return { status: result.created ? 201 : 200, body: response };
    } catch (error) {
      if (error.message === 'wallet_address_mismatch') return { status: 400, body: { error: 'The wallet address does not match its signing key.' } };
      if (error.message === 'wallet_already_exists') return { status: 409, body: { error: 'This Google account already has a different wallet. No wallet was changed.' } };
      return { status: 503, body: { error: 'Wallet setup is temporarily unavailable.' } };
    }
  };
}

module.exports = {
  createCustodyVault, createCustodyController, verifyFirebaseIdToken, verifyChatBridgeToken,
  masterKeyFromEnv, bridgeKeyFromEnv,
  addressForSeed, encodeStrkey, decodeStrkey, resetCertificateCache() { certificateCache = { keys: null, expiresAt: 0 }; },
};
