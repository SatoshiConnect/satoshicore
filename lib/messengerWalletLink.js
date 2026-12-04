import { ed25519Pub, ed25519Sign, encodeG } from './nsatCodec.js';

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const ADDRESS_RE = /^G[A-Z2-7]{55}$/;
const MESSAGE_PREFIX = 'SatoshiCore Messenger wallet link v1\nOrigin: https://chat.satoshicore.org\n';
const encoder = new TextEncoder();

export function readMessengerWalletLink(hash, { now = Date.now() } = {}) {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  const token = params.get('token') || '';
  const message = params.get('message') || '';
  if (!TOKEN_RE.test(token) || !message.startsWith(MESSAGE_PREFIX)) {
    throw new Error('Invalid Chat wallet-link request. Start again from SatoshiCore Chat.');
  }
  if (!message.split('\n').includes(`Challenge: ${token}`)) {
    throw new Error('This wallet-link request does not match its signed challenge.');
  }
  const expires = Number(message.match(/^Expires: (\d+)$/m)?.[1] || 0);
  if (!Number.isSafeInteger(expires) || expires * 1000 <= now) {
    throw new Error('This wallet-link request has expired. Start again from SatoshiCore Chat.');
  }
  const account = message.match(/^Account: (.{1,64})$/m)?.[1] || '';
  if (!account) throw new Error('This wallet-link request has no account identity.');
  return { token, message, account, expiresAt: expires * 1000 };
}

function base64Url(bytes) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function confirmMessengerWalletLink({ challenge, address, seed32, fetchImpl = fetch, endpoint = 'https://chat.satoshicore.org/api/wallet/link/confirm/' }) {
  if (!challenge?.token || !challenge?.message || !ADDRESS_RE.test(String(address || ''))
    || !(seed32 instanceof Uint8Array) || seed32.length !== 32) {
    throw new Error('Unlock a valid wallet before confirming this link.');
  }
  if (!Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now()) {
    throw new Error('This wallet-link request has expired. Start again from SatoshiCore Chat.');
  }
  const derivedAddress = encodeG(ed25519Pub(seed32));
  if (derivedAddress !== address) throw new Error('The unlocked wallet does not match its displayed address.');

  const signature = base64Url(ed25519Sign(seed32, encoder.encode(challenge.message)));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: challenge.token, address, signature }),
    });
  } catch (error) {
    if (controller.signal.aborted) throw new Error('The Chat link check timed out. Check your connection and try again.');
    throw new Error('Could not reach SatoshiCore Chat. Check your connection and try again.');
  } finally {
    clearTimeout(timeout);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.connected !== true || payload.address !== address) {
    throw new Error(payload.detail || payload.code || 'SatoshiCore Chat could not verify this wallet link. Start a new request and try again.');
  }
  return { address };
}
