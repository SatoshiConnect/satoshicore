# SatoshiCore Web Wallet API Gateway

Production backend service connecting browser clients to the `nsat-core`
node. **Separate deployment from the static website.** The legacy/local and
extension wallet paths remain non-custodial; the Google-linked web wallet has
an opt-in-by-deployment custody path described below, which stores encrypted
seeds and can recover them for the authenticated Google account.

## What it does

| Endpoint | Method | Purpose |
|---|---|---|
| `/health` | GET | Liveness probe (used by CI, Docker, and the website's status page) |
| `/api/v1/chain/info` | GET | Read-only proxy of nsat-core `/info` (ledger number, network) |
| `/api/v1/network/status` | GET | Gateway + core liveness, ledger number, network name (identity check) |
| `/api/v1/account?acc=<G-strkey>` | GET | Read-only account lookup — exact `balance128` decimal + seqnum; validated strkey |
| `/api/v1/tx` | POST | Relay of **already-signed** transaction envelopes (`{ "envelope_xdr": "<base64>" }`) to nsat-core |
| `/api/v1/custody/wallet` | GET / POST | Shared Google-authenticated web wallet recovery or first-account provisioning for Wallet and Chat. Firebase and Chat Google identities resolve to the same provider UID. Returns the account's seed over HTTPS; the gateway operator can decrypt its at-rest record. POST may import an existing seed without changing its address. |
| `/api/v1/explorer/snapshot` | GET | Read-only node snapshot for the dashboard: `/info` + `/peers` + `/quorum` + selected `/metrics`, plus the ledger closes this gateway saw (cached ~2.5 s, served with `stale: true` if the node blips) |

There is no wildcard proxying: only the listed routes exist. nsat-core
administrative endpoints are unreachable through the gateway by design.

## Configuration (environment variables only — no secrets)

| Variable | Default | Notes |
|---|---|---|
| `PORT` | `8787` | Listen port |
| `NSAT_CORE_HTTP_URL` | `http://127.0.0.1:11626` | nsat-core node HTTP endpoint; run the gateway on the same host/private network as the node |
| `ALLOWED_ORIGINS` | *(none)* | Comma-separated origin allowlist, including `https://wallet.satoshicore.org` for the Wallet browser client. Chat reaches this API server-to-server, so it does not need browser CORS access. Empty = no CORS (non-browser clients only) |
| `RATE_WINDOW_MS` / `RATE_MAX_REQUESTS` | `60000` / `120` | Per-IP limit for wallet/API routes (not chat) |
| `RATE_CHAT_READ_MAX` | `300` | Per-IP chat reads (mailbox, tombstones, receipts, presence, blocks) per `RATE_CHAT_READ_WINDOW_MS` |
| `RATE_CHAT_WRITE_MAX` | `120` | Per-IP chat sends/acks/typing per `RATE_CHAT_WRITE_WINDOW_MS`; never above the API budget |
| `RATE_CHAT_CONNECT_MAX` | `30` | Per-IP event-stream handshakes per `RATE_CHAT_CONNECT_WINDOW_MS` (bounds reconnect loops) |
| `MAX_BODY_BYTES` | `65536` | Request body cap |
| `CORE_TIMEOUT_MS` | `10000` | Upstream timeout |
| `CORE_BUSY_RETRIES` / `CORE_BUSY_DELAY_MS` | `4` / `150` | Bounded backoff for core `{status:"busy"}` ledger-close windows (busy is retried, never answered as a success/zero balance) |
| `NSAT_NETWORK_NAME` | `NSAT` | Network name reported by `/api/v1/network/status` |
| `NSAT_EXPECTED_NETWORK` | *(empty)* | Exact expected network identity required before free wallet self-open can be offered. Set to `NSAT Mainnet ; October 2026 ; bc3098829fffc717` only after verifying the node's network identity. |
| `NSAT_FREE_SELF_OPEN_ENABLED` | `0` | Explicit opt-in for user-signed, zero-fee/zero-balance wallet self-open. Keep disabled until Mainnet identity and live ledger protocol (16+) are verified. Separate from sponsorship (`enabled`/Core protocol 30). |
| `EXPLORER_DEADLINE_MS` / `EXPLORER_ATTEMPT_MS` / `EXPLORER_RETRY_DELAY_MS` | `8500` / `2500` / `120` | Explorer snapshot reads: the core serves `/info`, `/peers`, `/quorum`, `/metrics` from the loop that applies ledgers, so a read caught in a multi-second close stalls. Each read is retried until one overall deadline instead of failing on a single timeout; the deadline stays under the dashboard's 10 s request timeout |
| `GATEWAY_VERSION` | `24.0.0` | Reported by `/health` |
| `NSAT_CUSTODY_ENABLED` | `0` | Must be explicitly set to `1` to enable Google-linked web wallet custody |
| `NSAT_FIREBASE_PROJECT_ID` | *(empty)* | Firebase project whose signed Google ID tokens are accepted |
| `NSAT_CUSTODY_MASTER_KEY` | *(unset)* | Base64 encoding of one random 32-byte key; keep in a server secret manager, never in the website build or repository |
| `NSAT_CUSTODY_BRIDGE_SECRET` | *(unset)* | Base64 encoding of the same random 32-byte service key configured as `WALLET_CUSTODY_BRIDGE_SECRET` on Chat; required for shared Wallet/Chat custody |
| `NSAT_CUSTODY_DATA_DIR` | `/var/lib/satoshicore/wallet-custody` | Persistent directory for per-account AES-256-GCM ciphertext files; directory 0700, files 0600 |

Custody fails closed unless custody is enabled and the Firebase project,
master key, bridge key, and data directory are valid. Generate the
master key with a cryptographically secure random generator and preserve an
offline encrypted backup before accepting users. The current implementation
does not support online key rotation or remote deletion; do not enable it in
production until operators have an access-controlled backup, restore, incident
response and rotation procedure. Google sign-in authorizes recovery; it does
not make the wallet non-custodial. See `SECURITY.md`.

Free wallet self-open is separately fail-closed. The policy response reports
the Core protocol in its legacy top-level `protocolVersion` field and the
ledger protocol inside `walletOpen.protocolVersion`; consumers must not treat
these values as interchangeable. `walletOpen.selfOpenAvailable` remains false
unless the operator opts in, the exact configured Mainnet identity matches the
live node, and the ledger protocol supports zero-reserve self-open.

## API contract

`openapi.yaml` is the normative OpenAPI 3.0 contract for the `/api/v1` routes,
including the typed error bodies (`{error, upstream_status}`, busy `{error, status:"busy"}`).
`lib/nsatClient.js` (the web wallet SDK) is contract-tested against this exact
server in `tests/sdk-contract.test.mjs`, covering chain info, strict network
identity verification, exact `balance128` lookups, fee estimation and
signed-envelope relay — plus a read-only integration example in `examples/sdk-ping.mjs`.

## Run locally

```bash
cd services/api-gateway
npm test                                   # unit + integration (mock core node)
NSAT_CORE_HTTP_URL=http://127.0.0.1:11626 \
ALLOWED_ORIGINS=http://localhost:3000 \
npm start
```

## Run in Docker (production)

```bash
docker build -t satoshicore-api-gateway services/api-gateway
docker run -d --name nsat-gateway \
  -p 8787:8787 \
  -e NSAT_CORE_HTTP_URL=http://172.17.0.1:11626 \
  -e ALLOWED_ORIGINS=https://satoshicore.org,https://www.satoshicore.org \
  satoshicore-api-gateway
```

The container runs as a non-root user with a built-in healthcheck.

## Connecting the website

Set `NEXT_PUBLIC_API_GATEWAY_URL` at the website's build time (e.g.
`https://gateway.satoshicore.org`). The status page and wallet then probe the
gateway automatically and drop out of offline/experimental mode when it is
reachable. Until then they render the offline state.

## Security posture

- Zero npm runtime dependencies (supply-chain minimal).
- Transaction signing is client-side; envelopes arrive already signed.
- Origin allowlist, per-IP rate limiting, body-size caps, upstream timeouts.
- Structured JSON logs contain no key material or envelope contents.
