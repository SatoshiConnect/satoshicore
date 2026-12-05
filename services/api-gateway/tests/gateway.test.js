// API Gateway tests: unit (validation) + integration (mock nsat-core node).
// Run: npm test (explicit test files; Node 24 no longer accepts a directory).
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createServer, validateEnvelope, validAccountId } = require('../server.js');

const VALID_ENVELOPE = Buffer.from('test-envelope-bytes').toString('base64');

// --- unit: envelope validation ----------------------------------------------
test('validateEnvelope accepts valid base64 envelope', () => {
  assert.equal(validateEnvelope(VALID_ENVELOPE), null);
});

test('validateEnvelope rejects non-base64, oversized, and non-string', () => {
  assert.ok(validateEnvelope('not base64!!'));
  assert.ok(validateEnvelope('A'.repeat(9000)));
  assert.ok(validateEnvelope(123));
  assert.ok(validateEnvelope(null));
});

// --- integration: mock core + gateway ---------------------------------------
function startMockCore({ network = 'NSAT Mainnet ; October 2026 ; bc3098829fffc717' } = {}) {
  const server = http.createServer((req, res) => {
    if (req.url === '/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ info: {
        ledger: { num: 42, version: 16, baseFee: 10, baseReserve: 100_000_000 },
        network,
        protocol_version: 29
      } }));
    } else if (req.url.startsWith('/account?acc=')) {
      const acc = decodeURIComponent(req.url.slice('/account?acc='.length));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ balance: 123, balance128: '123', seqnum: 7, id: acc, status: 'ok' }));
    } else if (req.url.startsWith('/tx?blob=')) {
      const blob = decodeURIComponent(req.url.slice('/tx?blob='.length));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'PENDING', hash: 'deadbeef', received_blob: blob }));
    } else {
      res.writeHead(404);
      res.end('{}');
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function request(port, path, { method = 'GET', body = null, origin } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path, method,
        headers: { ...(origin ? { Origin: origin } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('gateway: health, chain info proxy, signed tx relay, CORS, 404', async () => {
  const mockCore = await startMockCore();
  const corePort = mockCore.address().port;

  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${corePort}`;
  process.env.ALLOWED_ORIGINS = 'https://satoshicore.org';
  process.env.RATE_MAX_REQUESTS = '1000';
  process.env.NSAT_EXPECTED_NETWORK = 'NSAT Mainnet ; October 2026 ; bc3098829fffc717';
  process.env.NSAT_SPONSORSHIP_ENABLED = '1';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');

  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const gwPort = gateway.address().port;

  try {
    // health
    const health = await request(gwPort, '/health');
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).service, 'satoshicore-api-gateway');
    assert.equal(JSON.parse(health.body).custody, 'disabled');

    // chain info proxied from core
    const info = await request(gwPort, '/api/v1/chain/info', { origin: 'https://satoshicore.org' });
    assert.equal(info.status, 200);
    const infoBody = JSON.parse(info.body);
    assert.equal(infoBody.info.ledger.num, 42);
    assert.equal(info.headers['access-control-allow-origin'], 'https://satoshicore.org');

    const policy = await request(gwPort, '/api/v1/sponsorship/policy');
    assert.equal(policy.status, 200);
    const policyBody = JSON.parse(policy.body);
    assert.equal(policyBody.protocolVersion, 16); // Preserve existing ledger-protocol contract
    assert.equal(policyBody.requiredProtocol, 14);
    assert.equal(policyBody.available, true); // Existing protocol-14 sponsorship remains available
    assert.equal(policyBody.reservePerAccount, '0');
    assert.equal(policyBody.sponsorshipRequired, false);
    assert.deepEqual(policyBody.walletOpen, {
      protocolVersion: 16, // ledger protocol used by the self-open operation
      selfOpenProtocol: 16,
      zeroReserveProtocol: 15,
      reservePerAccount: '0',
      sponsorshipRequired: false,
      selfOpenAvailable: true
    });

    // CORS rejected for unknown origin
    const badOrigin = await request(gwPort, '/api/v1/chain/info', { origin: 'https://evil.example' });
    assert.equal(badOrigin.headers['access-control-allow-origin'], undefined);

    // The chat device id travels as its own signed header, so preflight must
    // allow it alongside the signature headers.
    const preflight = await request(gwPort, '/api/v1/chat/messages', {
      method: 'OPTIONS', origin: 'https://satoshicore.org',
    });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers['access-control-allow-headers'], /X-NSAT-Device/);

    // signed tx relay — envelope forwarded verbatim to core
    const tx = await request(gwPort, '/api/v1/tx', {
      method: 'POST',
      body: JSON.stringify({ envelope_xdr: VALID_ENVELOPE })
    });
    assert.equal(tx.status, 200);
    const txBody = JSON.parse(tx.body);
    assert.equal(txBody.status, 'PENDING');
    assert.equal(txBody.received_blob, VALID_ENVELOPE);

    // invalid envelope rejected before touching core
    const badTx = await request(gwPort, '/api/v1/tx', {
      method: 'POST',
      body: JSON.stringify({ envelope_xdr: '!!!' })
    });
    assert.equal(badTx.status, 400);

    // unknown route 404 (no wildcard proxy — admin core endpoints unreachable)
    const admin = await request(gwPort, '/bands');
    assert.equal(admin.status, 404);
    const random = await request(gwPort, '/http-command');
    assert.equal(random.status, 404);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// --- integration: busy-retry, oversize, rate limit ----------------------------

// core that returns N busy responses before serving /info normally
function startFlakyCore(busyCount) {
  let hits = 0;
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/info') {
        hits += 1;
        if (hits <= busyCount) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'busy' }));
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ info: { ledger: { num: 77 }, network: 'NSAT Mainnet ; October 2026' } }));
        }
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('busy responses retried with backoff, never surfaced as success', async () => {
  const mockCore = await startFlakyCore(2);
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  process.env.CORE_BUSY_DELAY_MS = '10';
  process.env.CORE_BUSY_RETRIES = '4';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const info = await request(gateway.address().port, '/api/v1/chain/info');
    assert.equal(info.status, 200);
    const body = JSON.parse(info.body);
    assert.equal(body.info.ledger.num, 77);
    assert.equal(body.status, undefined);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// core that is busy forever → gateway must answer 503, not a fake result
test('permanently busy core yields explicit 503', async () => {
  const mockCore = await startFlakyCore(999);
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  process.env.CORE_BUSY_DELAY_MS = '10';
  process.env.CORE_BUSY_RETRIES = '1';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const info = await request(gateway.address().port, '/api/v1/chain/info');
    assert.equal(info.status, 503);
    const body = JSON.parse(info.body);
    assert.equal(body.status, 'busy');
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// oversized request body is rejected with 413
test('oversized POST body rejected with 413', async () => {
  const mockCore = await startMockCore();
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  process.env.MAX_BODY_BYTES = '64';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const big = await request(gateway.address().port, '/api/v1/tx', {
      method: 'POST',
      body: JSON.stringify({ envelope_xdr: 'A'.repeat(200) })
    });
    assert.equal(big.status, 413);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// rate limiting triggers 429 after max requests
test('rate limit enforced per IP', async () => {
  const mockCore = await startMockCore();
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  process.env.RATE_MAX_REQUESTS = '5';
  process.env.RATE_WINDOW_MS = '60000';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const statuses = [];
    for (let i = 0; i < 7; i += 1) {
      const r = await request(gateway.address().port, '/api/v1/chain/info');
      statuses.push(r.status);
    }
    const firstFive = statuses.slice(0, 5);
    for (const s of firstFive) assert.ok(s !== 429, 'rate limit triggered before limit');
    assert.ok(statuses.includes(429), `expected 429 in ${statuses.join(',')}`);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// network status endpoint reports the CORE's on-chain identity (never env)
test('network status: identity comes from the running core, not env config', async () => {
  const mockCore = await startMockCore();
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  // Stale/misleading gateway env must be IGNORED — the chain's own reported
  // identity is the only source of truth.
  process.env.NSAT_NETWORK_NAME = 'SatoshiCore Testnet ; October 2026';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const r = await request(gateway.address().port, '/api/v1/network/status');
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.gateway, 'ok');
    assert.equal(body.core, 'ok');
    assert.equal(body.network, 'NSAT Mainnet ; October 2026 ; bc3098829fffc717');
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// malformed core (reachable but no identity string) → network MUST be null,
// so clients fail closed instead of guessing.
test('network status: core reachable but identity missing → network null', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ info: { ledger: { num: 42 } } })); // no `network`
    } else { res.writeHead(404); res.end('{}'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.NSAT_NETWORK_NAME = 'NSAT Mainnet ; October 2026'; // must NOT be used
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const r = await request(gateway.address().port, '/api/v1/network/status');
    assert.strictEqual(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.core, 'ok');
    assert.equal(body.network, null);
  } finally {
    gateway.close();
    server.close();
  }
});

// unreachable core → explicit degraded state, network null (fail closed)
test('network status: unreachable core → core unreachable + network null', async () => {
  // port 1: reserved port with no listener on this host — a stable dead target
  process.env.NSAT_CORE_HTTP_URL = 'http://127.0.0.1:1';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const r = await request(gateway.address().port, '/api/v1/network/status');
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.equal(body.core, 'unreachable');
    assert.equal(body.network, null);
  } finally {
    gateway.close();
  }
});

// account proxy: valid strkey passthrough + strict validation
test('account route validates G-strkey and proxies reads', async () => {
  assert.equal(validAccountId(
    'GBNVPJVAP2DF4J6OFBSAHNN6CMVYKY2BVEMME2KVWNW66522BQT5G6OW'), true);
  assert.equal(validAccountId('short'), false);
  assert.equal(validAccountId('MABC' + 'A'.repeat(52)), false);
  assert.equal(validAccountId('G' + '0'.repeat(55)), false); // invalid base32

  const mockCore = await startMockCore();
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  try {
    const acc = 'GBNVPJVAP2DF4J6OFBSAHNN6CMVYKY2BVEMME2KVWNW66522BQT5G6OW';
    const ok = await request(gateway.address().port, `/api/v1/account?acc=${acc}`);
    assert.equal(ok.status, 200);
    const body = JSON.parse(ok.body);
    assert.equal(body.balance128, '123');
    const bad = await request(gateway.address().port, '/api/v1/account?acc=not_a_strkey');
    assert.equal(bad.status, 400);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// every response — JSON and proxied bodies — carries the hardening header set
test('hardening headers present on every response (JSON, proxied, error)', async () => {
  const mockCore = await startMockCore();
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const expected = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'strict-transport-security': 'max-age=15552000; includeSubDomains',
    'cache-control': 'no-store'
  };
  try {
    const paths = ['/health', '/api/v1/chain/info', '/api/v1/network/status', '/definitely/not/a/route'];
    for (const p of paths) {
      const r = await request(gateway.address().port, p);
      for (const [h, v] of Object.entries(expected)) {
        assert.equal(r.headers[h], v, `${p} must set ${h}`);
      }
      assert.match(r.headers['content-security-policy'] || '', /default-src 'none'/);
    }
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// The live node serves /info, /peers, /quorum and /metrics from the loop that
// applies ledgers, so a read that lands inside a multi-second close stalls and
// then answers at once. `stallOnce` models exactly that: the first read of one
// path misses the window, the retry lands right after it.
function startStallingCore({ stallPath, stallMs, stallOnce = true }) {
  let stalled = 0;
  const doc = (path) => {
    if (path === '/info') return { info: { ledger: { num: 9, closeTime: 1000 }, network: 'NSAT Mainnet' } };
    if (path === '/peers') return { authenticated_peers: { inbound: [], outbound: [] } };
    if (path === '/quorum') return { node: 'GAMOJ', qset: { agree: ['GAMOJ'], validated: true, phase: 'EXTERNALIZE' } };
    if (path === '/metrics') return { metrics: { 'ledger.apply.success': { count: 1 } } };
    return null;
  };
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const path = req.url.split('?')[0];
      const body = doc(path);
      if (!body) {
        res.writeHead(404);
        res.end('{}');
        return;
      }
      const stall = path === stallPath && (stallOnce ? stalled === 0 : true);
      if (stall) {
        stalled += 1;
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body));
        }, stallMs);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function startGatewayAgainst(corePort, env) {
  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${corePort}`;
  process.env.RATE_MAX_REQUESTS = '1000';
  process.env.EXPLORER_CACHE_MS = '0';
  Object.assign(process.env, env);
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  return gateway;
}

test('wallet-open policy is additive and preserves legacy sponsorship semantics', async () => {
  const mockCore = await startMockCore();
  const corePort = mockCore.address().port;
  const expectedNetwork = 'NSAT Mainnet ; October 2026 ; bc3098829fffc717';
  const enabled = await startGatewayAgainst(corePort, {
    NSAT_EXPECTED_NETWORK: expectedNetwork,
    NSAT_SPONSORSHIP_ENABLED: '1'
  });
  try {
    const policy = await request(enabled.address().port, '/api/v1/sponsorship/policy');
    const body = JSON.parse(policy.body);
    assert.equal(body.enabled, true);
    assert.equal(body.requiredProtocol, 14);
    assert.equal(body.protocolVersion, 16);
    assert.equal(body.available, true);
    assert.equal(body.reservePerAccount, '0');
    assert.equal(body.walletOpen.selfOpenAvailable, true);
  } finally {
    enabled.close();
  }

  const sponsorshipDisabled = await startGatewayAgainst(corePort, {
    NSAT_EXPECTED_NETWORK: expectedNetwork,
    NSAT_SPONSORSHIP_ENABLED: '0'
  });
  try {
    const policy = await request(sponsorshipDisabled.address().port, '/api/v1/sponsorship/policy');
    const body = JSON.parse(policy.body);
    assert.equal(body.available, false);
    assert.equal(body.walletOpen.selfOpenAvailable, true);
  } finally {
    sponsorshipDisabled.close();
  }

  const wrongNetworkCore = await startMockCore({ network: 'SatoshiCore Testnet ; October 2026' });
  const wrongNetwork = await startGatewayAgainst(wrongNetworkCore.address().port, {
    NSAT_EXPECTED_NETWORK: expectedNetwork,
    NSAT_SPONSORSHIP_ENABLED: '1'
  });
  try {
    const wrong = await request(wrongNetwork.address().port, '/api/v1/sponsorship/policy');
    const wrongBody = JSON.parse(wrong.body);
    assert.equal(wrongBody.walletOpen.reservePerAccount, null);
    assert.equal(wrongBody.walletOpen.selfOpenAvailable, false);
  } finally {
    wrongNetwork.close();
    wrongNetworkCore.close();
    mockCore.close();
  }
});

test('explorer snapshot retries a read that stalled inside a ledger close', async () => {
  const mockCore = await startStallingCore({ stallPath: '/metrics', stallMs: 900, stallOnce: true });
  const gateway = await startGatewayAgainst(mockCore.address().port, {
    EXPLORER_ATTEMPT_MS: '400',
    EXPLORER_DEADLINE_MS: '4000',
    EXPLORER_RETRY_DELAY_MS: '20'
  });
  try {
    const snap = await request(gateway.address().port, '/api/v1/explorer/snapshot');
    assert.equal(snap.status, 200);
    const body = JSON.parse(snap.body);
    // The retry reached the node: no field is reported unavailable, and the
    // metrics really are the node's own numbers.
    assert.deepEqual(body.partial, []);
    assert.equal(body.metrics.applySuccess, 1);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

test('explorer snapshot still reports a field the node never answered', async () => {
  const mockCore = await startStallingCore({ stallPath: '/metrics', stallMs: 5000, stallOnce: false });
  const gateway = await startGatewayAgainst(mockCore.address().port, {
    EXPLORER_ATTEMPT_MS: '300',
    EXPLORER_DEADLINE_MS: '900',
    EXPLORER_RETRY_DELAY_MS: '20'
  });
  try {
    const snap = await request(gateway.address().port, '/api/v1/explorer/snapshot');
    assert.equal(snap.status, 200);
    const body = JSON.parse(snap.body);
    assert.deepEqual(body.partial, ['metrics']);
    assert.equal(body.metrics && body.metrics.applySuccess, null);
  } finally {
    gateway.close();
    mockCore.close();
  }
});

// History pagination + Founder Mint status.
//
// The cursor must reach the indexer unchanged: a gateway that dropped it would
// answer page 1 forever, which looks like "load older" silently failing.
test('history cursor and mint route are forwarded to the indexer', async () => {
  const mockCore = await startMockCore();
  const seen = [];
  const mockIndexer = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, items: [], next_cursor: null, mint: null }));
  });
  await new Promise((r) => mockIndexer.listen(0, '127.0.0.1', r));

  process.env.NSAT_CORE_HTTP_URL = `http://127.0.0.1:${mockCore.address().port}`;
  process.env.NSAT_INDEXER_URL = `http://127.0.0.1:${mockIndexer.address().port}`;
  process.env.RATE_MAX_REQUESTS = '1000';
  delete require.cache[require.resolve('../server.js')];
  const { createServer: freshCreate } = require('../server.js');
  const gateway = freshCreate();
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));

  try {
    const acc = 'GBNVPJVAP2DF4J6OFBSAHNN6CMVYKY2BVEMME2KVWNW66522BQT5G6OW';
    const cursor = `362477:0:${'ab'.repeat(32)}`;
    const page = await request(
      gateway.address().port,
      `/v1/accounts/${acc}/transactions?limit=25&before=${encodeURIComponent(cursor)}`
    );
    assert.equal(page.status, 200);
    assert.ok(
      seen.includes(`/v1/accounts/${acc}/transactions?limit=25&before=${cursor}`),
      `indexer saw ${seen.join(', ')}`
    );

    const bad = await request(gateway.address().port, `/v1/accounts/${acc}/transactions?before=not-a-cursor`);
    assert.equal(bad.status, 400);

    const mint = await request(gateway.address().port, '/v1/mint');
    assert.equal(mint.status, 200);
    assert.ok(seen.includes('/v1/mint'), `indexer saw ${seen.join(', ')}`);
  } finally {
    gateway.close();
    mockCore.close();
    mockIndexer.close();
  }
});
