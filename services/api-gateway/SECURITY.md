# API Gateway security model

## Scope and trust boundary

The gateway serves public chain reads and relays already-signed transactions.
Those paths do not receive private keys. A Google-linked **web wallet custody**
route is available only when explicitly enabled by server configuration. It is
the single custody authority for the Wallet website and Chat, keyed by Google's
stable provider UID. Native and browser-extension wallets keep device-only
keystore behavior.

The web custody route verifies Firebase ID-token signature, issuer, audience,
expiry, auth time and Google sign-in provider. It binds one wallet to the
verified Google provider UID (`firebase.identities["google.com"][0]`), so
Firebase's local UID and Chat's Google `sub` resolve to the same wallet. Chat
requests are separately authorized by a one-use, 60-second HS256 service token
with fixed issuer and audience, bound to the HTTP method and exact request-body
hash. Consumed token IDs are hashed into a restricted persistent replay
directory so a Gateway restart does not make a still-valid token reusable. The
shared bridge secret and replay directory are required before custody starts.
At rest, each 32-byte Ed25519 seed is encrypted with
AES-256-GCM; the UID is an HMAC-derived filename, records are written with mode
0600 beneath a 0700 directory, and authenticated additional data binds the
record to its UID and public address. Responses are `Cache-Control: no-store`.
The seed is returned only over the authenticated HTTPS API so the existing web
wallet can sign locally after Google sign-in. Request bodies and key material
are never logged.

## Custody implications

This is custodial: an operator controlling the process and master key can
recover every web wallet seed and could spend those accounts. Anyone who
compromises a Google account/session or the web page can also access the wallet
through its recovery path. Users must be told this before Google sign-in. The
wallet must continue to show a transaction review before signing/submitting.

`NSAT_CUSTODY_ENABLED` defaults off. Enabling shared custody requires a random
32-byte `NSAT_CUSTODY_MASTER_KEY`, `NSAT_CUSTODY_BRIDGE_SECRET`,
`NSAT_FIREBASE_PROJECT_ID`, a persistent wallet data directory, and a separate
persistent replay directory. Configure the same bridge secret on the Chat
backend. Keep both secrets in their respective server secret managers, never
in a website build, and restrict filesystem and process access. Back up
encrypted records and the master key separately.
Losing the master key loses every custodied wallet. Rotation, deletion,
administrative audit, and a multi-party signing control are not implemented;
production enablement must wait for an operator runbook covering these gaps.

## Verification limits

`tests/custody.test.js` covers token checks, per-account key stability,
at-rest encryption, import-address validation, request throttling, and refusal
to overwrite an existing account key. These tests do not verify production
TLS, secret-manager permissions, filesystem backups, Google account revocation,
Mainnet transaction signing, or the live deployment. No production custody
service may be reported ready on this evidence alone.
