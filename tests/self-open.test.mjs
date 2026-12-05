import test from 'node:test';
import assert from 'node:assert/strict';
import nacl from 'tweetnacl';
import { sha256, payloadSignatureInput, encodeG } from '../lib/nsatCodec.js';
import { buildSelfOpenTx, selfOpenGate, SELF_OPEN_PROTOCOL_VERSION } from '../lib/nsatSelfOpen.js';

const NETWORK = 'NSAT Mainnet ; October 2026 ; bc3098829fffc717';
const seed32 = new Uint8Array(32).fill(7);
const keyPair = nacl.sign.keyPair.fromSeed(seed32);

class Reader {
  constructor(bytes) { this.bytes = bytes; this.offset = 0; }
  u32() {
    const value = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 4).getUint32(0);
    this.offset += 4;
    return value;
  }
  u64() {
    const value = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.offset, 8).getBigUint64(0);
    this.offset += 8;
    return value;
  }
  take(length) {
    const value = this.bytes.slice(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }
}

test('free self-open fails closed unless exact Mainnet protocol 16+ is reported', () => {
  assert.equal(SELF_OPEN_PROTOCOL_VERSION, 16);
  assert.equal(selfOpenGate({ network: NETWORK, expectedNetwork: NETWORK, protocolVersion: 16 }).available, true);
  assert.equal(selfOpenGate({ network: NETWORK, expectedNetwork: NETWORK, protocolVersion: 15 }).available, false);
  assert.equal(selfOpenGate({ network: 'devnet', expectedNetwork: NETWORK, protocolVersion: 99 }).available, false);
  assert.equal(selfOpenGate({ network: NETWORK, expectedNetwork: NETWORK, protocolVersion: null }).available, false);
});

test('signed free self-open is exactly one zero-fee, zero-balance operation', async () => {
  const result = await buildSelfOpenTx({ seed32, netPassphrase: NETWORK });
  assert.equal(result.pubkeyG, encodeG(keyPair.publicKey));
  const envelope = new Uint8Array(Buffer.from(result.envelopeBase64, 'base64'));
  const reader = new Reader(envelope);
  assert.equal(reader.u32(), 2, 'TX envelope');
  assert.equal(reader.u32(), 0, 'ed25519 transaction source');
  assert.deepEqual(reader.take(32), keyPair.publicKey);
  assert.equal(reader.u32(), 0, 'zero fee');
  assert.equal(reader.u64(), 0n, 'initial sequence');
  assert.equal(reader.u32(), 0, 'no preconditions');
  assert.equal(reader.u32(), 0, 'no memo');
  assert.equal(reader.u32(), 1, 'exactly one operation');
  assert.equal(reader.u32(), 1, 'operation source present');
  assert.equal(reader.u32(), 0, 'ed25519 operation source');
  assert.deepEqual(reader.take(32), keyPair.publicKey);
  assert.equal(reader.u32(), 0, 'CREATE_ACCOUNT operation');
  assert.equal(reader.u32(), 0, 'ed25519 destination');
  assert.deepEqual(reader.take(32), keyPair.publicKey);
  assert.deepEqual(reader.take(16), new Uint8Array(16), 'zero starting balance');
  assert.equal(reader.u32(), 0, 'no transaction extension');
  assert.equal(reader.u32(), 1, 'one signature');
  assert.deepEqual(reader.take(4), keyPair.publicKey.subarray(28));
  assert.equal(reader.u32(), 64);
  const signature = reader.take(64);
  assert.equal(reader.offset, envelope.length, 'no trailing data');

  const transactionLength = envelope.length - 4 - 4 - 4 - 4 - 64;
  const transaction = envelope.slice(4, 4 + transactionLength);
  const networkId = await sha256(new TextEncoder().encode(NETWORK));
  const digest = await sha256(payloadSignatureInput(networkId, transaction));
  assert.equal(nacl.sign.detached.verify(digest, signature, keyPair.publicKey), true);
  assert.equal(result.txHashHex, Array.from(await sha256(transaction), (b) => b.toString(16).padStart(2, '0')).join(''));
});
