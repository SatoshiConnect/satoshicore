'use client';

import { useEffect, useState } from 'react';

const BASE_PATH = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/$/, '');

export default function MessengerWalletBridgePage() {
  const [failed, setFailed] = useState(false);
  const [walletUrl, setWalletUrl] = useState(`${BASE_PATH}/wallet/`);

  useEffect(() => {
    try {
      const target = `${BASE_PATH}/wallet/${window.location.search}${window.location.hash}`;
      setWalletUrl(target);
      window.location.replace(target);
    } catch {
      setFailed(true);
    }
  }, []);

  return (
    <main style={{ maxWidth: 560, margin: '12vh auto', padding: 24, color: '#eef2f7', fontFamily: 'system-ui, sans-serif' }}>
      <h1>Continue to your NSAT Wallet</h1>
      <p>{failed ? 'The wallet could not open automatically.' : 'Opening the wallet securely. The one-time request stays in this browser.'}</p>
      <a href={walletUrl}>
        Continue to wallet
      </a>
    </main>
  );
}
