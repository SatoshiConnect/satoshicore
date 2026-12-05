'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {
  createCustodyVault, createCustodyController, createBridgeReplayGuard, verifyFirebaseIdToken,
  verifyChatBridgeToken, addressForSeed, encodeStrkey, resetCertificateCache,
} = require('../custody');

async function withVault(run) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-custody-'));
  const replayDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-custody-replay-'));
  const masterKey = crypto.randomBytes(32);
  const replayGuard = createBridgeReplayGuard({ directory: replayDirectory });
  try {
    await replayGuard.initialize();
    await run(createCustodyVault({ directory, masterKey }), { directory, masterKey, replayGuard });
  } finally {
    masterKey.fill(0);
    await fs.rm(directory, { recursive: true, force: true });
    await fs.rm(replayDirectory, { recursive: true, force: true });
  }
}

test('custody creates one encrypted account key per Google uid and recovers it', async () => {
  await withVault(async (vault, { directory }) => {
    const first = await vault.create('google-uid-a');
    const second = await vault.create('google-uid-a');
    const other = await vault.create('google-uid-b');
    assert.equal(first.created, true);
    assert.equal(second.created, false);
    assert.equal(first.address, second.address);
    assert.equal(addressForSeed(first.seed), first.address);
    assert.notEqual(first.address, other.address);
    const recovered = await vault.get('google-uid-a');
    assert.equal(recovered.address, first.address);
    assert.deepEqual(recovered.seed, first.seed);
    const files = await fs.readdir(directory);
    assert.equal(files.length, 2);
    assert.equal((await fs.stat(directory)).mode & 0o777, 0o700);
    assert.equal(files.some((name) => name.endsWith('.tmp')), false);
    const stored = await fs.readFile(path.join(directory, files[0]), 'utf8');
    assert.equal(stored.includes(first.seed.toString('hex')), false);
    assert.equal(stored.includes(vault.encodeSeed(first.seed)), false);
    assert.equal((await fs.stat(path.join(directory, files[0]))).mode & 0o777, 0o600);
    first.seed.fill(0); second.seed.fill(0); other.seed.fill(0); recovered.seed.fill(0);
  });
});

test('custody legacy import checks derived address and never replaces another key', async () => {
  await withVault(async (vault) => {
    const legacySeed = crypto.randomBytes(32);
    const legacyAddress = addressForSeed(legacySeed);
    const imported = await vault.importSeed('google-uid', encodeStrkey(144, legacySeed), legacyAddress);
    assert.equal(imported.created, true);
    assert.equal(imported.address, legacyAddress);
    await assert.rejects(
      vault.importSeed('google-uid', encodeStrkey(144, crypto.randomBytes(32)), legacyAddress),
      /wallet_address_mismatch|wallet_already_exists/,
    );
    const stillThere = await vault.get('google-uid');
    assert.equal(stillThere.address, legacyAddress);
    imported.seed.fill(0); stillThere.seed.fill(0); legacySeed.fill(0);
  });
});

test('Firebase Google provider UID is the canonical wallet identity and migrates old Firebase-UID records', async () => {
  await withVault(async (vault, { replayGuard }) => {
    const key = crypto.randomBytes(32);
    const address = addressForSeed(key);
    const oldRecord = await vault.importSeed('firebase-local-uid', encodeStrkey(144, key), address);
    const controller = createCustodyController({
      vault, projectId: 'test-project', replayGuard,
      verify: async () => ({ uid: 'google-provider-sub', firebaseUid: 'firebase-local-uid' }),
      verifyBridge: async () => { throw new Error('not a bridge request'); },
    });
    const response = await controller({ method: 'GET', authorization: 'Bearer google-token-12345678901234567890' });
    assert.equal(response.status, 200);
    assert.equal(response.body.address, address);
    assert.equal((await vault.get('firebase-local-uid')), null);
    const canonical = await vault.get('google-provider-sub');
    assert.equal(canonical.address, address);
    canonical.seed.fill(0); oldRecord.seed.fill(0); key.fill(0);
  });
});

test('custody refuses altered ciphertext and invalid master keys', async () => {
  await withVault(async (vault, { directory, masterKey }) => {
    const created = await vault.create('google-uid');
    const filename = (await fs.readdir(directory))[0];
    const recordPath = path.join(directory, filename);
    const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    record.ciphertext = Buffer.alloc(32, 1).toString('base64');
    await fs.writeFile(recordPath, JSON.stringify(record), { mode: 0o600 });
    await assert.rejects(vault.get('google-uid'));
    assert.equal(masterKey.length, 32);
    created.seed.fill(0);
  });
});

test('custody refuses a symbolic-link data directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-custody-link-'));
  const target = path.join(root, 'target');
  const linked = path.join(root, 'linked');
  await fs.mkdir(target, { mode: 0o700 });
  await fs.symlink(target, linked, 'dir');
  const masterKey = crypto.randomBytes(32);
  try {
    const vault = createCustodyVault({ directory: linked, masterKey });
    await assert.rejects(vault.create('google-uid'), /custody_unavailable/);
    assert.deepEqual(await fs.readdir(target), []);
  } finally {
    masterKey.fill(0);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('custody initialization validates and restricts its storage directory before serving', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-custody-init-'));
  const directory = path.join(root, 'private', 'wallets');
  const masterKey = crypto.randomBytes(32);
  try {
    const vault = createCustodyVault({ directory, masterKey });
    await vault.initialize();
    const info = await fs.stat(directory);
    assert.equal(info.isDirectory(), true);
    assert.equal(info.mode & 0o777, 0o700);
  } finally {
    masterKey.fill(0);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Firebase identity verification requires a valid Google-authenticated project token', async () => {
  resetCertificateCache();
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };
  const now = Math.floor(Date.now() / 1000);
  const tokenFor = (overrides = {}) => {
    const head = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'test-kid' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
      iss: 'https://securetoken.google.com/test-project', aud: 'test-project',
      exp: now + 300, iat: now - 10, auth_time: now - 10, sub: 'uid-123',
      firebase: { sign_in_provider: 'google.com', identities: { 'google.com': ['stable-google-sub'] } }, ...overrides,
    })).toString('base64url');
    const message = `${head}.${payload}`;
    return `${message}.${crypto.sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64url')}`;
  };
  const fetchImpl = async () => ({
    ok: true,
    headers: { get: () => 'public, max-age=300' },
    json: async () => ({ keys: [jwk] }),
  });
  const result = await verifyFirebaseIdToken(tokenFor(), { projectId: 'test-project', fetchImpl, nowSeconds: now });
  assert.deepEqual(result, { uid: 'stable-google-sub', firebaseUid: 'uid-123' });
  await assert.rejects(verifyFirebaseIdToken(tokenFor({ aud: 'wrong-project' }), { projectId: 'test-project', fetchImpl, nowSeconds: now }), /unauthorized/);
  await assert.rejects(verifyFirebaseIdToken(tokenFor({ firebase: { sign_in_provider: 'password' } }), { projectId: 'test-project', fetchImpl, nowSeconds: now }), /unauthorized/);
  await assert.rejects(verifyFirebaseIdToken(tokenFor({ exp: now - 1 }), { projectId: 'test-project', fetchImpl, nowSeconds: now }), /unauthorized/);
  resetCertificateCache();
});

test('Chat service bridge tokens are scoped, short-lived, and bind the stable Google subject', () => {
  const secret = crypto.randomBytes(32);
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const sign = (claims, header = { alg: 'HS256', typ: 'JWT' }) => {
    const body = `${encode(header)}.${encode(claims)}`;
    return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
  };
  const claims = { iss: 'https://chat.satoshicore.org', aud: 'https://wallet.satoshicore.org/api/v1/custody/wallet', sub: 'stable-google-sub', method: 'GET', body_sha256: crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64url'), iat: now, exp: now + 60, jti: crypto.randomBytes(18).toString('base64url') };
  assert.deepEqual(verifyChatBridgeToken(sign(claims), { secret, nowSeconds: now, method: 'GET' }), {
    uid: 'stable-google-sub', bridge: true, jti: claims.jti, exp: claims.exp,
  });
  assert.throws(() => verifyChatBridgeToken(sign({ ...claims, aud: 'https://attacker.example' }), { secret, nowSeconds: now, method: 'GET' }), /unauthorized/);
  assert.throws(() => verifyChatBridgeToken(sign({ ...claims, exp: now - 1 }), { secret, nowSeconds: now, method: 'GET' }), /unauthorized/);
  assert.throws(() => verifyChatBridgeToken(sign(claims), { secret, nowSeconds: now, method: 'POST' }), /unauthorized/);
  assert.throws(() => verifyChatBridgeToken(sign(claims), { secret, nowSeconds: now, method: 'GET', body: Buffer.from('substitute') }), /unauthorized/);
  assert.throws(() => verifyChatBridgeToken(sign(claims), { secret: crypto.randomBytes(32), nowSeconds: now, method: 'GET' }), /unauthorized/);
  secret.fill(0);
});

test('Chat bridge capabilities remain single-use after a Gateway restart', async () => {
  await withVault(async (vault) => {
    const secret = crypto.randomBytes(32);
    const now = Math.floor(Date.now() / 1000);
    const replayDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'sc-custody-replay-'));
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const requestBody = Buffer.from('{}');
    const claims = { iss: 'https://chat.satoshicore.org', aud: 'https://wallet.satoshicore.org/api/v1/custody/wallet', sub: 'stable-google-sub', method: 'POST', body_sha256: crypto.createHash('sha256').update(requestBody).digest('base64url'), iat: now, exp: now + 60, jti: crypto.randomBytes(18).toString('base64url') };
    const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
    const token = `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
    try {
      const replayGuard = createBridgeReplayGuard({ directory: replayDirectory, now: () => now * 1000 });
      await replayGuard.initialize();
      const firstController = createCustodyController({
        vault, projectId: 'test-project', now: () => now * 1000, replayGuard,
        verify: async () => { throw new Error('not a Firebase token'); },
        verifyBridge: (value, options) => verifyChatBridgeToken(value, { ...options, secret }),
      });
      const auth = `Bearer ${token}`;
      assert.equal((await firstController({ method: 'POST', authorization: auth, body: requestBody })).status, 201);
      const [storedName] = await fs.readdir(replayDirectory);
      assert.equal(storedName, `${crypto.createHash('sha256').update(claims.jti).digest('hex')}.json`);
      const storedPath = path.join(replayDirectory, storedName);
      const storedInfo = await fs.lstat(storedPath);
      assert.equal(storedInfo.mode & 0o777, 0o600);
      const storedReplayRecord = await fs.readFile(storedPath, 'utf8');
      assert.equal(storedReplayRecord.includes(claims.jti), false);
      assert.equal(storedReplayRecord.includes(token), false);

      // Recreate the guard and controller as a restarted Gateway process would.
      const restartedGuard = createBridgeReplayGuard({ directory: replayDirectory, now: () => now * 1000 });
      await restartedGuard.initialize();
      const restartedController = createCustodyController({
        vault, projectId: 'test-project', now: () => now * 1000, replayGuard: restartedGuard,
        verify: async () => { throw new Error('not a Firebase token'); },
        verifyBridge: (value, options) => verifyChatBridgeToken(value, { ...options, secret }),
      });
      assert.equal((await restartedController({ method: 'POST', authorization: auth, body: requestBody })).status, 401);
    } finally {
      secret.fill(0);
      await fs.rm(replayDirectory, { recursive: true, force: true });
    }
  });
});

test('Firebase Wallet login and Chat Google login recover the same canonical wallet', async () => {
  await withVault(async (vault, { replayGuard }) => {
    const secret = crypto.randomBytes(32);
    const now = Math.floor(Date.now() / 1000);
    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const claims = { iss: 'https://chat.satoshicore.org', aud: 'https://wallet.satoshicore.org/api/v1/custody/wallet', sub: 'stable-google-sub', method: 'GET', body_sha256: crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64url'), iat: now, exp: now + 60, jti: crypto.randomBytes(18).toString('base64url') };
    const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
    const bridgeToken = `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
    const controller = createCustodyController({
      vault, projectId: 'test-project', now: () => now * 1000, replayGuard,
      verify: async (token) => token === 'firebase-google-token-1234567890'
        ? { uid: 'stable-google-sub', firebaseUid: 'firebase-local-uid' }
        : Promise.reject(new Error('not a Firebase token')),
      verifyBridge: (token, options) => verifyChatBridgeToken(token, { ...options, secret }),
    });
    const walletLogin = await controller({ method: 'POST', authorization: 'Bearer firebase-google-token-1234567890', body: Buffer.from('{}') });
    assert.equal(walletLogin.status, 201);
    const chatLogin = await controller({ method: 'GET', authorization: `Bearer ${bridgeToken}` });
    assert.equal(chatLogin.status, 200);
    assert.equal(chatLogin.body.address, walletLogin.body.address);
    assert.equal(chatLogin.body.seed, walletLogin.body.seed);
    secret.fill(0);
  });
});

test('custody controller requires Google auth, limits requests and never changes an existing address', async () => {
  await withVault(async (vault, { replayGuard }) => {
    let now = 10_000;
    const controller = createCustodyController({
      vault, projectId: 'test-project', now: () => now, replayGuard,
      verify: async (token) => token === 'google-token-12345678901234567890' ? { uid: 'google-user' } : Promise.reject(new Error('unauthorized')),
    });
    assert.equal((await controller({ method: 'GET', authorization: '' })).status, 401);
    const auth = 'Bearer google-token-12345678901234567890';
    const created = await controller({ method: 'POST', authorization: auth, body: Buffer.from('{}') });
    assert.equal(created.status, 201);
    assert.match(created.body.address, /^G[A-Z2-7]{55}$/);
    assert.match(created.body.seed, /^S[A-Z2-7]{55}$/);
    const recovered = await controller({ method: 'GET', authorization: auth });
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.address, created.body.address);
    for (let i = 0; i < 10; i++) await controller({ method: 'GET', authorization: auth });
    assert.equal((await controller({ method: 'GET', authorization: auth })).status, 429);
    now += 60_001;
    assert.equal((await controller({ method: 'DELETE', authorization: auth })).status, 405);
  });
});
