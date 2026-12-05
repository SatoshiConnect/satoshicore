import Link from 'next/link';
import PageHeader from '../../components/PageHeader';
import { NSAT } from '../../lib/nsatToken';

export const metadata = {
  title: 'Security model — NSAT Wallet',
  description:
    'How the Google-linked custodial NSAT web wallet protects and recovers keys, signs locally after review, and the limits of a browser wallet.'
};

const CONTROLS = [
  {
    title: 'Google-linked web wallet is custodial',
    body: 'The gateway stores an AES-256-GCM encrypted seed bound to your verified Google provider identity. After Google sign-in, it returns the key to this browser over HTTPS. The SatoshiCore operator controls the encryption key and can recover the wallet. Do not treat this as non-custodial.'
  },
  {
    title: 'Signed locally, after review',
    body: 'Ed25519 signing happens in the browser; the gateway only relays an already-signed envelope. Nothing signs until you confirm recipient, amount, fee and total debit.'
  },
  {
    title: 'Exact network identity or no signature',
    body: `A signature is refused unless the network reports the byte-exact Mainnet identity "${NSAT.network}". Near matches are rejected, so a test network cannot pose as Mainnet.`
  },
  {
    title: 'Integer arithmetic only',
    body: 'Balances, amounts, fees and reserves are exact integers (BigInt), and the preflight refuses an amount the chain would reject.'
  },
  {
    title: 'Confirmed means a ledger result',
    body: 'A transfer is confirmed only when the index returns that exact transaction hash with its ledger result — not from a sequence or balance change.'
  },
  {
    title: 'Local wallets remain separate',
    body: 'Existing device-only and extension wallets remain encrypted locally until you explicitly migrate them. Never assume that an un-migrated local key follows Google sign-in.'
  },
  {
    title: 'Locking and idle timeout',
    body: 'Locking drops the signing key from this page’s memory. The idle timeout locks automatically. When Google remains signed in, the custodial wallet can be recovered again; signing requires the key to be present in the active browser session.'
  },
  {
    title: 'Optional device unlock',
    body: 'For a device-only wallet on supported devices, WebAuthn can ask the platform authenticator (Face ID, fingerprint, Windows Hello, security key, or device PIN) to unlock a separate AES-GCM encrypted copy stored only in this browser. The site receives no face/fingerprint data and sends no key to a server. This depends on this device and browser; deleting the authenticator or browser data can remove this local convenience, so keep that wallet’s original recovery key or encrypted backup.'
  },
  {
    title: 'No caching of chain state',
    body: 'The service worker caches only the static shell — never API paths, so a stale balance or verdict cannot be served.'
  }
];

const LIMITS = [
  {
    title: 'A browser is not a hardware wallet',
    body: 'Extensions, OS malware or a compromised page can capture input. For large balances use a device you trust and keep the encrypted keystore backed up offline.'
  },
  {
    title: 'Google account security is wallet security',
    body: 'A person who controls the signed-in Google account or compromises the SatoshiCore web wallet can recover the custodial key. Sign out on shared devices and review each recipient, amount and fee before confirming a transaction.'
  },
  {
    title: 'Shielded transfers are desktop-only',
    body: 'Private transfers need the native prover, which does not run in a browser.'
  },
  {
    title: 'Google sign-in restores the web wallet',
    body: 'The Google-linked custody route allows the gateway to recover the account key after Firebase verifies its Google ID token. Signing out locks and clears the browser session; it does not delete the encrypted server record. The app does not request Gmail mailbox access.'
  },
  {
    title: 'Website connections are not enabled',
    body: 'No dApp provider or connect-wallet prompt ships yet; a web page cannot request a signature or spend NSAT.'
  },
  {
    title: 'Not independently audited',
    body: 'Internal review and test evidence, not an external security audit.'
  }
];

export default function SecurityPage() {
  return (
    <div className="stack">
      <PageHeader
        eyebrow="NSAT · security"
        title="Security model"
        lead="What protects your key, and what a browser wallet cannot protect."
        actions={
          <>
            <Link href="/wallet/" className="button">Open the wallet</Link>
            <Link href="/docs/" className="button secondary">Documentation</Link>
          </>
        }
      />

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Controls in the shipped build</h2>
          <span className="panel-meta">client-side signing</span>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            {CONTROLS.map((row) => (
              <li key={row.title}>
                <strong>{row.title}.</strong> {row.body}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Limits you should know</h2>
          <span className="panel-meta">stated, not hidden</span>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            {LIMITS.map((row) => (
              <li key={row.title}>
                <strong>{row.title}.</strong> {row.body}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">How to verify a download</h2>
        </div>
        <div className="panel-body">
          <p>
            Each build ships with its size and SHA-256 on the{' '}
            <Link href="/download/">download page</Link>. Check it before loading:
          </p>
          <pre className="mono doc-block">{`shasum -a 256 nsat-wallet-v24.0.0-production.zip`}</pre>
          <p>A mismatch means the file is not the one this project produced.</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Reporting a problem</h2>
        </div>
        <div className="panel-body">
          <p>
            Report privately, never in a public issue, and never include a seed, password or
            keystore file. Rules: <code>SECURITY.md</code>.
          </p>
        </div>
      </section>
    </div>
  );
}
