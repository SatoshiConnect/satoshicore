import WalletPanel from '../../components/WalletPanel';
import './wallet.css';

export const metadata = {
  title: 'NSAT Wallet — SatoshiCore',
  description:
    'The SatoshiCore Google-linked web wallet. Its encrypted recovery key follows your Google account across devices; review every transaction before confirming.',
};

export default function WalletPage() {
  return <WalletPanel />;
}
