import ChartsPanel from '../../components/ChartsPanel';
import './charts.css';

export const metadata = {
  title: 'Charts — SatoshiCore',
  description: 'Chart NSAT, BTC and ETH market data from your own CSV files.'
};

export default function ChartsPage() {
  return <ChartsPanel />;
}
