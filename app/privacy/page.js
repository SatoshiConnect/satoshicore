import Link from 'next/link';
import PageHeader from '../../components/PageHeader';

export const metadata = {
  title: 'Privacy — NSAT Wallet (draft)',
  description:
    'Draft privacy disclosure: the Google-linked web wallet stores an encrypted signing key for cross-device recovery; chain reads and signed-envelope relay are described here.'
};

const STORED = [
  {
    what: 'Google-linked encrypted wallet key',
    where: 'SatoshiCore wallet service · only for the Google-linked web wallet',
    detail:
      'The signing seed is encrypted at rest with AES-256-GCM under an operator-managed server key and bound to your verified Google provider identity. After Google sign-in, the gateway returns it to this web wallet over HTTPS so the browser can unlock and sign locally. SatoshiCore operators can decrypt and recover this key; this is custodial. Native and extension wallets may keep device-only keys.'
  },
  {
    what: 'Wallet name and public address',
    where: 'browser and custody service',
    detail: 'The public address is linked to your Google account for wallet recovery and shown before opening. A public address is not a secret.'
  },
  {
    what: 'Local transaction history',
    where: 'same store, per wallet',
    detail: 'Recipient, amount, fee, hash and the ledger result once read. Not a full chain history, and never sent anywhere.'
  },
  {
    what: 'Google website sign-in session (required for the custodial web wallet)',
    where: 'Firebase Authentication, browser session or this browser only',
    detail: 'By default, the session ends when the browser session closes. If you check Remember this device, Firebase keeps the website sign-in on this browser until you sign out or clear site data. The signed-in Google account authorizes recovery of its one linked wallet. Do not enable it on a shared device.'
  },
  {
    what: 'Theme and session preferences',
    where: 'localStorage / in memory · optional account copy',
    detail: 'Theme persists on this device. If you turn on theme sync with Google sign-in, only your light or dark choice is stored with your website account in Firebase; turning sync off deletes it. Wallet signing state clears when the page closes.'
  },
  {
    what: 'Linked wallet address (optional)',
    where: 'Firebase · only if you link one',
    detail: 'This optional address link is for watch-only addresses other than the Google-linked custodial web wallet. A watch-only address is public and confers no spending power. The custodial wallet address and encrypted key are stored separately by the gateway.'
  },
  {
    what: 'Google Drive backup (optional)',
    where: 'your own Google Drive, app-private folder · only if you press Backup to Drive',
    detail: 'This existing optional backup is for local device-only keystores. Its seed is encrypted with the wallet password. It is separate from the Google-linked web wallet custody record, which SatoshiCore can decrypt. Signing in alone does not write this Drive file.'
  },
  {
    what: 'Device-unlock copy (optional)',
    where: 'this browser only',
    detail: 'For a device-only wallet, if you enable supported WebAuthn device unlock, a second AES-GCM encrypted copy of the seed is stored locally. It can be opened only with the enrolled device authenticator (which may use face, fingerprint, security key or device PIN). The site gets no biometric image/template and the PRF-derived unlock key is not stored or sent. Removing browser data or the authenticator may remove this local unlock option; keep the original device-wallet recovery key or encrypted backup.'
  }
];

const TRANSMITTED = [
  {
    what: 'GET chain info, network status, explorer snapshot',
    why: 'Ledger height, network identity and base fee. No wallet data included.'
  },
  {
    what: 'GET account?acc=<public address>',
    why: 'Balance and sequence number. The gateway never receives password, seed or keys.'
  },
  {
    what: 'POST tx (already-signed envelope)',
    why: 'Relays a transaction you approved. The gateway custody service can recover the Google-linked web wallet key but does not alter or re-sign this envelope.'
  },
  {
    what: 'GET / POST custody wallet (Google-linked web wallet)',
    why: 'The gateway verifies the Firebase Google ID token, provisions or recovers the one wallet bound to that Google provider identity, and returns it to the browser over HTTPS. The seed is encrypted at rest, but SatoshiCore operators can recover it.'
  },
  {
    what: 'GET transactions / confirmations by hash',
    why: 'Indexed history and the ledger verdict for one transaction.'
  },
  {
    what: 'Google sign-in (only when you choose it)',
    why: 'Google and Firebase Authentication receive the identity data needed to authenticate your website session. The app does not request Gmail mailbox access. After Google authentication, the wallet gateway verifies the ID token and returns the seed for the account’s Google-linked custodial web wallet over HTTPS.'
  },
  {
    what: 'Watch-only wallet address link (only when you link one)',
    why: 'Stores an additional public G… address under your own signed-in account so a device without its key can show its balance and receive screen. This optional watch-only link is separate from the Google-linked custodial wallet. Only the address is written: no balance, history, wallet name, seed or password, and unlinking deletes the entry.'
  },
  {
    what: 'Device unlock (only if you turn it on)',
    why: 'WebAuthn asks your platform authenticator to verify you. No face or fingerprint image/template is available to or sent by this site. A separate locally encrypted copy stays in this browser; no PRF output or wallet key is uploaded.'
  },
  {
    what: 'Theme sync (only when you turn it on)',
    why: 'Writes one document containing your light or dark theme choice, readable only by your own signed-in account. The site database rejects any other field, so wallet name, address, balance, history, seed and password cannot be stored there.'
  }
];

export default function PrivacyPage() {
  return (
    <div className="stack">
      <PageHeader
        eyebrow="NSAT · legal"
        title="Privacy"
        lead="What stays on your device, what the Google-linked web wallet stores for recovery, and what reaches the network."
        actions={
          <>
            <Link href="/terms/" className="button secondary">Terms</Link>
            <Link href="/security/" className="button secondary">Security model</Link>
          </>
        }
      />

      <section className="panel" style={{ borderColor: 'var(--warn, #f0b90b)' }}>
        <div className="panel-head">
          <h2 className="panel-title">Status of this document</h2>
          <span className="panel-meta">draft · pending legal review</span>
        </div>
        <div className="panel-body">
          <p>
            <strong>Draft.</strong> These statements describe the code as it runs today. The
            data-controller identity, retention periods and PDPA wording must be completed by
            the owner with counsel before this is a final notice.
          </p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Sign-in and privacy</h2>
          <span className="panel-meta">account sign-in required · no analytics</span>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            <li>A website account sign-in is required to open the Google-linked web wallet. The verified Google account authorizes the gateway to return that account’s signing key to the browser. Signing out locks and clears the active browser session; the encrypted server recovery record remains.</li>
            <li>Theme sync is off by default and separate from sign-in: nothing is uploaded unless you turn it on, and it covers the light or dark theme only.</li>
            <li>No analytics, advertising or fingerprinting. Firebase Auth code is bundled locally. The website session is browser-session-only by default, or persists on this browser only if you opt into Remember this device.</li>
            <li>The site does not set its own cookies. Google/Firebase may use their own authentication cookies during sign-in.</li>
            <li>The wallet seed is not sent to Google/Firebase, logged or stored in plaintext. The SatoshiCore custody gateway stores an encrypted copy and returns the seed to the authenticated web wallet over HTTPS.</li>
            <li>Google/Firebase receive account identity data when you sign in; SatoshiCore does not request Gmail mailbox access. Remember this device stores the Google sign-in session in this browser and therefore also enables wallet recovery until you sign out.</li>
          </ul>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Wallet data locations</h2>
          <span className="panel-meta">local device and account storage</span>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            {STORED.map((row) => (
              <li key={row.what}>
                <strong>{row.what}</strong> — {row.where}. {row.detail}
              </li>
            ))}
          </ul>
          <p>Clearing site data removes local history and session state. It does not delete the encrypted Google-linked custody record held by the gateway.</p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Sent to SatoshiCore and the network</h2>
          <span className="panel-meta">wallet recovery and signed relay</span>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            {TRANSMITTED.map((row) => (
              <li key={row.what}>
                <span className="mono">{row.what}</span> — {row.why}
              </li>
            ))}
          </ul>
          <p>
            Chain requests reach the gateway and read-only indexer behind this domain, which
            record standard access data (IP, time, path, user agent). Custody recovery also
            reaches the gateway and returns the signing seed to this browser over HTTPS. If you choose Google
            sign-in, the Google identity provider and Firebase Authentication also process
            sign-in and session data under their own privacy terms. SatoshiCore does not
            request Gmail mailbox access or send wallet contents to those providers. The log
            retention period is still to be specified in the reviewed notice.
          </p>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Your controls</h2>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            <li>Lock at any time; the signing key is dropped from memory.</li>
            <li>Keep your Google account secure; it controls access to the web wallet’s recovery key.</li>
            <li>Use a separate wallet per purpose.</li>
            <li>
              Chain data is public: a transfer to or from your address is visible on the
              ledger. Only the desktop wallet can shield a transfer.
            </li>
          </ul>
        </div>
      </section>
    </div>
  );
}
