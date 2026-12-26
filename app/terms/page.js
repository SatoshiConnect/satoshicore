import Link from 'next/link';
import PageHeader from '../../components/PageHeader';

// DRAFT status is deliberately part of the page: the disclosure text is
// engineering-complete but NOT approved by the owner or a Thai legal advisor
// (NSAT UNIVERSAL WALLET DIRECTIVE §11). Nothing here may be read as advice,
// an offer, or a certified legal notice.

export const metadata = {
  title: 'Terms — NSAT Wallet (draft)',
  description:
    'Draft terms for the Google-linked custodial NSAT web wallet. No investment offer or warranty. Awaiting legal review.'
};

const SECTIONS = [
  {
    title: 'What this software is',
    body: [
      'The Google-linked web wallet is custodial. SatoshiCore stores each signing key encrypted on its wallet service and can recover it for the Google account that owns it. The web wallet restores that key after Google sign-in and signs transactions in the browser after your review. Native and extension wallet builds may use separate device-only keys. The Google-linked web wallet is not equivalent to a self-custody wallet.'
    ]
  },
  {
    title: 'Not an offer or advice',
    body: [
      'Nothing here is a sale, presale, token offering, investment solicitation, guaranteed return, or financial, legal or tax advice. The wallet does not exchange or swap NSAT for any currency or process merchant payments. For the Google-linked web wallet, SatoshiCore holds an encrypted copy of the signing key and can recover it; the service operator therefore has the technical ability to access and control those wallet funds.'
    ]
  },
  {
    title: 'Your responsibility',
    body: [
      'Protect your Google account and sign-in sessions. Anyone who gains access to that account or to the wallet service may be able to recover and control the linked wallet. Existing device-only wallets require their seed/password to be migrated; Google cannot reconstruct a key that has never been backed up to the custody service.',
      'A signed transaction is final: the ledger records it whether or not the recipient was correct. Verify address and amount on the confirmation screen before signing.'
    ]
  },
  {
    title: 'Fees and network rules',
    body: [
      'Account opening, reserve and transaction fees follow the live Mainnet policy. When the network explicitly permits a zero-balance, zero-fee self-open, the wallet lets its owner review and sign that operation; otherwise it reports the live requirement and does not submit an activation transaction. The app does not impose a fixed 200,000,000 NSAT first deposit.'
    ]
  },
  {
    title: 'No warranty',
    body: [
      'Provided as-is. Bugs, outages, browser restrictions and chain conditions can prevent a transfer; when the wallet cannot read a ledger result it says so rather than showing the transfer as complete.',
      'To the extent permitted by law, the project is not liable for lost funds, lost access, or losses from use of this software.'
    ]
  },
  {
    title: 'Changes and governing law',
    body: [
      'These terms may change with the software; the version published here is current.',
      'Governing law, jurisdiction and consumer-rights wording must be completed by the owner with Thai counsel before this page is final.'
    ]
  }
];

export default function TermsPage() {
  return (
    <div className="stack">
      <PageHeader
        eyebrow="NSAT · legal"
        title="Terms of use"
        lead="Draft disclosure for the Google-linked custodial web wallet. Not yet reviewed by a lawyer."
        actions={
          <>
            <Link href="/privacy/" className="button secondary">Privacy</Link>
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
            <strong>Draft.</strong> The behaviour described is accurate, but this text has not
            been reviewed against Thai digital-asset, payment-services or consumer-protection
            law. Do not rely on it as a legal notice until counsel approves it.
          </p>
        </div>
      </section>

      {SECTIONS.map((s) => (
        <section className="panel" key={s.title}>
          <div className="panel-head">
            <h2 className="panel-title">{s.title}</h2>
          </div>
          <div className="panel-body">
            {s.body.map((p) => <p key={p.slice(0, 40)}>{p}</p>)}
          </div>
        </section>
      ))}

      <section className="panel">
        <div className="panel-head">
          <h2 className="panel-title">Where to check the facts</h2>
        </div>
        <div className="panel-body">
          <ul className="status-list">
            <li>
              Keys and signing: <Link href="/security/">security model</Link> ·{' '}
              <code>SECURITY.md</code>.
            </li>
            <li>
              What is stored and sent: <Link href="/privacy/">privacy</Link>.
            </li>
            <li>
              Live chain facts: <Link href="/status/">status</Link>.
            </li>
          </ul>
        </div>
      </section>
    </div>
  );
}
