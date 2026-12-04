import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeG, ed25519Verify, ed25519Keypair } from '../lib/nsatCodec.js';
import { confirmMessengerWalletLink, readMessengerWalletLink } from '../lib/messengerWalletLink.js';

const TOKEN = 'A'.repeat(43);
const seed32 = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const address = encodeG(ed25519Keypair(seed32).pub32);
const expires = 1_800_000_300;
const message = `SatoshiCore Messenger wallet link v1\nOrigin: https://chat.satoshicore.org\nAccount: @member-42\nChallenge: ${TOKEN}\nIssued: 1800000000\nExpires: ${expires}`;
const hash = `#${new URLSearchParams({ token: TOKEN, message })}`;

test('reads a matching, unexpired Chat wallet-link challenge from the URL fragment', () => {
  assert.deepEqual(readMessengerWalletLink(hash, { now: 1_800_000_000_000 }), {
    token: TOKEN, message, account: '@member-42', expiresAt: expires * 1000,
  });
});

test('rejects malformed, mismatched, and expired challenges before signing', () => {
  assert.throws(() => readMessengerWalletLink('#token=bad&message=wrong'), /Invalid Chat wallet-link request/);
  assert.throws(() => readMessengerWalletLink(`#${new URLSearchParams({ token: TOKEN, message: message.replace(TOKEN, 'B'.repeat(43)) })}`, { now: 1_800_000_000_000 }), /does not match/);
  assert.throws(() => readMessengerWalletLink(hash, { now: (expires + 1) * 1000 }), /expired/);
});

test('confirms only a signature from the matching unlocked wallet and sends no cookies', async () => {
  let request;
  const result = await confirmMessengerWalletLink({
    challenge: readMessengerWalletLink(hash, { now: 1_800_000_000_000 }),
    address,
    seed32,
    endpoint: 'https://chat.satoshicore.org/api/wallet/link/confirm/',
    fetchImpl: async (url, options) => {
      request = { url, options, payload: JSON.parse(options.body) };
      const signature = Uint8Array.from(atob(request.payload.signature.replace(/-/g, '+').replace(/_/g, '/') + '=='), (char) => char.charCodeAt(0));
      assert.equal(ed25519Verify(signature, new TextEncoder().encode(message), ed25519Keypair(seed32).pub32), true);
      return { ok: true, json: async () => ({ connected: true, address }) };
    },
  });
  assert.deepEqual(result, { address });
  assert.equal(request.url, 'https://chat.satoshicore.org/api/wallet/link/confirm/');
  assert.equal(request.options.credentials, 'omit');
  assert.equal(request.options.referrerPolicy, 'no-referrer');
  assert.equal(request.payload.token, TOKEN);
});

test('refuses an address that does not belong to the unlocked seed', async () => {
  await assert.rejects(confirmMessengerWalletLink({
    challenge: readMessengerWalletLink(hash, { now: 1_800_000_000_000 }),
    address: `G${'A'.repeat(55)}`,
    seed32,
    fetchImpl: async () => { throw new Error('must not send'); },
  }), /does not match/);
});
