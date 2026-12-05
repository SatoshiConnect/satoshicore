// Build the only fee-free transaction Core V_16 accepts for a new wallet:
// the key opens itself with one zero-balance CREATE_ACCOUNT operation.
// Callers must verify exact Mainnet identity and the live protocol policy
// before signing or submitting this envelope.
import {
  ENVELOPE_TYPE_TX, buildTxV1, buildEnvelopeV1, ed25519Keypair, ed25519Sign,
  bytesToBase64, sha256, bytesToHex, payloadSignatureInput, opCreateAccount,
  encodeG,
} from './nsatCodec.js';

export const SELF_OPEN_PROTOCOL_VERSION = 16;

export function selfOpenGate({ protocolVersion, network, expectedNetwork }) {
  if (network !== expectedNetwork || !expectedNetwork) {
    return { available: false, reason: 'Free wallet opening is available only on the verified Mainnet.' };
  }
  const version = Number(protocolVersion);
  if (!Number.isSafeInteger(version) || version < SELF_OPEN_PROTOCOL_VERSION) {
    return {
      available: false,
      reason: `Free wallet opening requires Core protocol ${SELF_OPEN_PROTOCOL_VERSION} or later.`,
    };
  }
  return { available: true, reason: null };
}

// Returns a signed envelope and its transaction hash. The seed remains in
// caller memory and is never returned or sent to the API gateway.
export async function buildSelfOpenTx({ seed32, netPassphrase }) {
  if (!(seed32 instanceof Uint8Array) || seed32.length !== 32) {
    throw new Error('A 32-byte wallet key is required.');
  }
  if (typeof netPassphrase !== 'string' || !netPassphrase.trim()) {
    throw new Error('The verified network identity is required.');
  }
  const kp = await ed25519Keypair(seed32);
  try {
    const op = opCreateAccount(kp.pub32, kp.pub32, 0n);
    const tx = buildTxV1(kp.pub32, 0, 0, [op]);
    const netId = await sha256(new TextEncoder().encode(netPassphrase));
    const sig64 = ed25519Sign(seed32, await sha256(payloadSignatureInput(netId, tx)));
    const envelope = buildEnvelopeV1(kp.pub32, 0, 0, [op], [{ pub32: kp.pub32, sig64 }]);
    return {
      envelopeBase64: bytesToBase64(envelope),
      txHashHex: bytesToHex(await sha256(tx)),
      pubkeyG: encodeG(kp.pub32),
    };
  } finally {
    kp.secretKey?.fill(0);
  }
}

export { ENVELOPE_TYPE_TX };
