'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  BarSeries,
  CandlestickSeries,
  createChart,
  HistogramSeries,
  LineSeries,
  LineStyle
} from 'lightweight-charts';
import PageHeader from './PageHeader';
import {
  inferCandleInterval,
  movingAverage,
  parseOhlcCsv,
  resampleCandles
} from '../lib/chartCsv.mjs';
import {
  deleteChartDataset,
  loadChartDataset,
  saveChartDataset
} from '../lib/chartStore';

const MARKETS = ['BTC/USDT', 'ETH/USDT', 'NSAT/USDT'];
const EMPTY_LEVELS = [];
const TIMEFRAMES = [
  { id: 'source', label: 'Source interval', seconds: null },
  { id: '15m', label: '15 minutes', seconds: 900 },
  { id: '1h', label: '1 hour', seconds: 3600 },
  { id: '4h', label: '4 hours', seconds: 14400 },
  { id: '1d', label: '1 day', seconds: 86400 },
  { id: '1w', label: '1 week', seconds: 604800, calendarUnit: 'week' }
];
const CHART_TYPES = [
  { id: 'candles', label: 'Candles' },
  { id: 'line', label: 'Line' },
  { id: 'area', label: 'Area' },
  { id: 'bars', label: 'OHLC bars' }
];

function formatPrice(value) {
  if (!Number.isFinite(value)) return '—';
  return value.toLocaleString(undefined, { maximumFractionDigits: 8 });
}

function localPriceLevels(symbol) {
  try {
    const saved = JSON.parse(localStorage.getItem(`sc-chart-levels:${symbol}`) || '[]');
    return Array.isArray(saved)
      ? saved.filter((item) => Number.isFinite(item.price) && typeof item.label === 'string').slice(0, 20)
      : [];
  } catch {
    return [];
  }
}

function exportTemplate() {
  const blob = new Blob(['timestamp,open,high,low,close,volume\n'], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'satoshicore-chart-template.csv';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function readCsvFile(file) {
  if (typeof file.text === 'function') return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read this CSV file.'));
    reader.readAsText(file);
  });
}

function chartTheme() {
  const style = getComputedStyle(document.documentElement);
  return {
    background: style.getPropertyValue('--bg').trim() || '#0a0c11',
    text: style.getPropertyValue('--muted').trim() || '#8b94a7',
    grid: style.getPropertyValue('--border').trim() || 'rgba(255,255,255,.08)'
  };
}

function useChartCandles(dataset, timeframe) {
  return useMemo(() => {
    if (!dataset?.candles?.length) return [];
    if (!timeframe.seconds) return dataset.candles;
    const sourceGap = inferCandleInterval(dataset.candles);
    if (sourceGap && timeframe.seconds < sourceGap) return dataset.candles;
    return resampleCandles(dataset.candles, timeframe.seconds, timeframe.calendarUnit);
  }, [dataset, timeframe]);
}

export default function ChartsPanel() {
  const [symbol, setSymbol] = useState('BTC/USDT');
  const [timeframeId, setTimeframeId] = useState('source');
  const [chartType, setChartType] = useState('candles');
  const [dataset, setDataset] = useState(null);
  const [loadingDataset, setLoadingDataset] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [smaOn, setSmaOn] = useState(false);
  const [emaOn, setEmaOn] = useState(false);
  const [levelDraft, setLevelDraft] = useState('');
  const [levelLabel, setLevelLabel] = useState('');
  const [levelsBySymbol, setLevelsBySymbol] = useState({});
  const chartHost = useRef(null);
  const chartState = useRef(null);
  const fileInput = useRef(null);
  const timeframe = TIMEFRAMES.find((item) => item.id === timeframeId) || TIMEFRAMES[3];
  const candles = useChartCandles(dataset, timeframe);
  const levels = levelsBySymbol[symbol] || EMPTY_LEVELS;
  const sourceInterval = inferCandleInterval(dataset?.candles || []);
  const sma = useMemo(() => movingAverage(candles, 20, 'sma'), [candles]);
  const ema = useMemo(() => movingAverage(candles, 50, 'ema'), [candles]);

  useEffect(() => {
    let cancelled = false;
    setLoadingDataset(true);
    setDataset(null);
    setError('');
    loadChartDataset(symbol)
      .then((saved) => {
        if (!cancelled) setDataset(saved || null);
      })
      .catch((reason) => {
        if (!cancelled) setError(reason?.message || 'Could not open locally saved chart data.');
      })
      .finally(() => {
        if (!cancelled) setLoadingDataset(false);
      });
    return () => { cancelled = true; };
  }, [symbol]);

  useEffect(() => {
    try {
      const initial = Object.fromEntries(MARKETS.map((market) => [market, localPriceLevels(market)]));
      setLevelsBySymbol(initial);
    } catch {
      setLevelsBySymbol({});
    }
  }, []);

  useEffect(() => {
    if (!chartHost.current) return undefined;
    const theme = chartTheme();
    const chart = createChart(chartHost.current, {
      width: chartHost.current.clientWidth,
      height: 440,
      layout: {
        background: { type: 'solid', color: theme.background },
        textColor: theme.text,
        attributionLogo: true
      },
      grid: {
        vertLines: { color: theme.grid },
        horzLines: { color: theme.grid }
      },
      rightPriceScale: { borderColor: theme.grid, minimumWidth: 70 },
      timeScale: { borderColor: theme.grid, timeVisible: true, secondsVisible: false },
      crosshair: { vertLine: { labelBackgroundColor: '#4c6fff' }, horzLine: { labelBackgroundColor: '#4c6fff' }, mode: 0 },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true }
    });
    const volumePane = chart.addPane();
    volumePane.setStretchFactor(0.25);
    let mainSeries;
    if (chartType === 'candles') {
      mainSeries = chart.addSeries(CandlestickSeries, {
        upColor: '#1b9a6c', downColor: '#e05d5d', borderVisible: false,
        wickUpColor: '#1b9a6c', wickDownColor: '#e05d5d'
      });
    } else if (chartType === 'bars') {
      mainSeries = chart.addSeries(BarSeries, { upColor: '#1b9a6c', downColor: '#e05d5d' });
    } else if (chartType === 'area') {
      mainSeries = chart.addSeries(AreaSeries, {
        lineColor: '#4c6fff', topColor: 'rgba(76,111,255,.30)', bottomColor: 'rgba(76,111,255,.02)',
        lineWidth: 2
      });
    } else {
      mainSeries = chart.addSeries(LineSeries, { color: '#4c6fff', lineWidth: 2, crosshairMarkerRadius: 4 });
    }
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'right',
      lastValueVisible: false,
      priceLineVisible: false,
      title: 'Volume'
    }, 1);
    chartState.current = { chart, mainSeries, volumeSeries, overlays: [], priceLines: [] };

    let resizeObserver;
    const resize = () => {
      if (chartHost.current?.clientWidth) chart.applyOptions({ width: chartHost.current.clientWidth });
    };
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(resize);
      resizeObserver.observe(chartHost.current);
    } else {
      window.addEventListener('resize', resize);
    }

    const themeObserver = new MutationObserver(() => {
      const next = chartTheme();
      chart.applyOptions({
        layout: { background: { type: 'solid', color: next.background }, textColor: next.text },
        grid: { vertLines: { color: next.grid }, horzLines: { color: next.grid } },
        rightPriceScale: { borderColor: next.grid },
        timeScale: { borderColor: next.grid }
      });
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

    return () => {
      resizeObserver?.disconnect();
      window.removeEventListener('resize', resize);
      themeObserver.disconnect();
      chart.remove();
      chartState.current = null;
    };
  }, [chartType]);

  useEffect(() => {
    const current = chartState.current;
    if (!current) return;
    const { chart, mainSeries, volumeSeries } = current;
    const points = chartType === 'line' || chartType === 'area'
      ? candles.map(({ time, close }) => ({ time, value: close }))
      : candles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close }));
    mainSeries.setData(points);
    volumeSeries.setData(candles.map((item) => ({
      time: item.time,
      value: item.volume,
      color: item.close >= item.open ? 'rgba(27,154,108,.45)' : 'rgba(224,93,93,.42)'
    })));

    current.overlays.forEach((series) => chart.removeSeries(series));
    current.overlays = [];
    current.priceLines.forEach((line) => mainSeries.removePriceLine(line));
    current.priceLines = [];
    if (smaOn && sma.length) {
      const series = chart.addSeries(LineSeries, { color: '#f6c85f', lineWidth: 2, lastValueVisible: false, priceLineVisible: false, title: 'SMA 20' });
      series.setData(sma);
      current.overlays.push(series);
    }
    if (emaOn && ema.length) {
      const series = chart.addSeries(LineSeries, { color: '#a78bfa', lineWidth: 2, lastValueVisible: false, priceLineVisible: false, title: 'EMA 50' });
      series.setData(ema);
      current.overlays.push(series);
    }
    levels.forEach((level) => {
      current.priceLines.push(mainSeries.createPriceLine({
        price: level.price,
        color: '#9aa4b2',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        title: level.label || 'Level'
      }));
    });
    chart.timeScale().fitContent();
  }, [candles, chartType, ema, emaOn, levels, sma, smaOn]);

  const handleFile = useCallback(async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const parsed = parseOhlcCsv(await readCsvFile(file));
      const saved = {
        symbol,
        candles: parsed.candles,
        fileName: file.name,
        loadedAt: new Date().toISOString(),
        skipped: parsed.skipped,
        duplicateTimestamps: parsed.duplicateTimestamps
      };
      await saveChartDataset(saved);
      setDataset(saved);
      const notes = [];
      if (parsed.skipped) notes.push(`${parsed.skipped} invalid row${parsed.skipped === 1 ? '' : 's'} skipped`);
      if (parsed.duplicateTimestamps) notes.push(`${parsed.duplicateTimestamps} duplicate timestamp${parsed.duplicateTimestamps === 1 ? '' : 's'} replaced`);
      setNotice(`Imported ${parsed.candles.length.toLocaleString()} candles for ${symbol}${notes.length ? `; ${notes.join('; ')}` : ''}.`);
    } catch (reason) {
      setError(reason?.message || 'Could not import this CSV file.');
    } finally {
      setBusy(false);
    }
  }, [symbol]);

  const removeDataset = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      await deleteChartDataset(symbol);
      setDataset(null);
      setNotice(`Saved chart data for ${symbol} was removed from this device.`);
    } catch (reason) {
      setError(reason?.message || 'Could not remove the saved chart data.');
    } finally {
      setBusy(false);
    }
  }, [symbol]);

  const addPriceLevel = useCallback((event) => {
    event.preventDefault();
    const price = Number(levelDraft);
    if (!Number.isFinite(price) || price <= 0) {
      setError('Enter a price above zero for the chart level.');
      return;
    }
    const next = [...levels, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, price, label: levelLabel.trim().slice(0, 32) }].slice(-20);
    setLevelsBySymbol((current) => ({ ...current, [symbol]: next }));
    try { localStorage.setItem(`sc-chart-levels:${symbol}`, JSON.stringify(next)); } catch { /* chart still works for this session */ }
    setLevelDraft('');
    setLevelLabel('');
    setError('');
  }, [levelDraft, levelLabel, levels, symbol]);

  const removePriceLevel = useCallback((id) => {
    const next = levels.filter((item) => item.id !== id);
    setLevelsBySymbol((current) => ({ ...current, [symbol]: next }));
    try { localStorage.setItem(`sc-chart-levels:${symbol}`, JSON.stringify(next)); } catch { /* chart still works for this session */ }
  }, [levels, symbol]);

  const latest = candles.at(-1);
  const previous = candles.at(-2);
  const change = latest && previous ? ((latest.close - previous.close) / previous.close) * 100 : null;

  return (
    <div className="charts-page">
      <PageHeader
        eyebrow="ANALYSIS WORKSPACE"
        title="Charts"
        lead="Analyze your own market data with interactive candles, indicators and price levels."
      />

      <section className="card charts-workspace" aria-label="Chart workspace">
        <div className="charts-toolbar">
          <label className="charts-control">
            <span>Market</span>
            <select value={symbol} onChange={(event) => setSymbol(event.target.value)} disabled={busy}>
              {MARKETS.map((market) => <option key={market} value={market}>{market}</option>)}
            </select>
          </label>
          <label className="charts-control">
            <span>Interval</span>
            <select value={timeframeId} onChange={(event) => setTimeframeId(event.target.value)}>
              {TIMEFRAMES.map((item) => (
                <option key={item.id} value={item.id} disabled={Boolean(item.seconds && sourceInterval && item.seconds < sourceInterval)}>
                  {item.label}{item.seconds && sourceInterval && item.seconds < sourceInterval ? ' · finer than CSV data' : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="charts-control">
            <span>Style</span>
            <select value={chartType} onChange={(event) => setChartType(event.target.value)}>
              {CHART_TYPES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          <button type="button" className="button charts-import" onClick={() => fileInput.current?.click()} disabled={busy}>
            {busy ? 'Working…' : 'Import CSV'}
          </button>
          <input
            ref={fileInput}
            className="charts-file-input"
            type="file"
            accept=".csv,text/csv"
            onChange={handleFile}
            aria-label={`Import CSV candles for ${symbol}`}
          />
        </div>

        <div className="charts-toolbar charts-toolbar-secondary">
          <div className="charts-indicators" aria-label="Chart indicators">
            <label><input type="checkbox" checked={smaOn} onChange={(event) => setSmaOn(event.target.checked)} /> SMA 20</label>
            <label><input type="checkbox" checked={emaOn} onChange={(event) => setEmaOn(event.target.checked)} /> EMA 50</label>
          </div>
          <div className="charts-source-actions">
            <button type="button" className="button button-ghost" onClick={exportTemplate}>CSV template</button>
            {dataset ? <button type="button" className="button button-ghost" onClick={removeDataset} disabled={busy}>Remove local data</button> : null}
          </div>
        </div>

        {error ? <p className="charts-message is-error" role="alert">{error}</p> : null}
        {notice ? <p className="charts-message is-success" role="status">{notice}</p> : null}

        <div className="charts-market-summary">
          <div>
            <strong>{symbol}</strong>
            <span>{dataset ? `${dataset.candles.length.toLocaleString()} source candles · ${dataset.fileName}` : 'No CSV data loaded'}</span>
          </div>
          <div className="charts-last-price">
            <strong>{latest ? formatPrice(latest.close) : '—'}</strong>
            <span className={change == null ? '' : change >= 0 ? 'is-up' : 'is-down'}>
              {change == null ? 'Close · USDT' : `${change >= 0 ? '+' : ''}${change.toFixed(2)}%`}
            </span>
          </div>
        </div>

        <div className="charts-plot-shell">
          <div ref={chartHost} className="charts-plot" aria-label={`${symbol} ${timeframe.label} chart`} />
          {!candles.length ? (
            <div className="charts-empty" role="status">
              <strong>{loadingDataset ? 'Opening saved chart data…' : 'Import a CSV file to open this chart'}</strong>
              <span>Use timestamp, open, high, low, close and optional volume columns. Data stays in this browser.</span>
              {!loadingDataset ? <button type="button" className="button" onClick={() => fileInput.current?.click()} disabled={busy}>Choose CSV file</button> : null}
            </div>
          ) : null}
        </div>

        <p className="charts-source-note">
          {dataset
            ? `Source: ${dataset.fileName}. Imported ${new Date(dataset.loadedAt).toLocaleString()}. This is not a live price feed.`
            : 'No market feed is connected. Import historical OHLC data from a CSV file to begin.'}
          {' '}Saved chart data is stored locally in this browser and is not uploaded.
        </p>
      </section>

      <section className="card charts-levels" aria-labelledby="chart-level-heading">
        <div className="charts-section-heading">
          <div>
            <h2 id="chart-level-heading">Price levels</h2>
            <p>Add and save up to 20 horizontal support or resistance levels for this market.</p>
          </div>
        </div>
        <form className="charts-level-form" onSubmit={addPriceLevel}>
          <label className="charts-control"><span>Price</span><input inputMode="decimal" type="number" min="0" step="any" value={levelDraft} onChange={(event) => setLevelDraft(event.target.value)} required /></label>
          <label className="charts-control"><span>Label (optional)</span><input type="text" maxLength="32" value={levelLabel} onChange={(event) => setLevelLabel(event.target.value)} placeholder="Support, resistance…" /></label>
          <button className="button" type="submit">Add level</button>
        </form>
        {levels.length ? (
          <ul className="charts-level-list">
            {levels.map((level) => (
              <li key={level.id}>
                <span><strong>{formatPrice(level.price)}</strong>{level.label ? ` · ${level.label}` : ''}</span>
                <button type="button" className="button button-ghost" onClick={() => removePriceLevel(level.id)} aria-label={`Remove price level ${formatPrice(level.price)}`}>Remove</button>
              </li>
            ))}
          </ul>
        ) : <p className="charts-empty-levels">No saved levels for {symbol}.</p>}
      </section>

      <section className="card charts-data-help" aria-labelledby="csv-help-heading">
        <h2 id="csv-help-heading">CSV format</h2>
        <p>Each row represents one candle. Timestamps may be ISO dates, Unix seconds or Unix milliseconds. Rows are sorted by time; duplicate timestamps keep the last valid row.</p>
        <code>timestamp,open,high,low,close,volume</code>
        {dataset?.skipped ? <p>{dataset.skipped} invalid source row{dataset.skipped === 1 ? '' : 's'} were skipped on import.</p> : null}
      </section>

      {candles.length ? (
        <details className="card charts-table-details">
          <summary>Accessible candle data · most recent 20 rows</summary>
          <div className="charts-table-scroll">
            <table>
              <thead><tr><th>Time (UTC)</th><th>Open</th><th>High</th><th>Low</th><th>Close</th><th>Volume</th></tr></thead>
              <tbody>{candles.slice(-20).reverse().map((item) => (
                <tr key={item.time}>
                  <td>{new Date(item.time * 1000).toISOString()}</td><td>{formatPrice(item.open)}</td><td>{formatPrice(item.high)}</td><td>{formatPrice(item.low)}</td><td>{formatPrice(item.close)}</td><td>{formatPrice(item.volume)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </details>
      ) : null}

      <p className="charts-attribution">
        Interactive charting by <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer">TradingView Lightweight Charts™</a>.
        {' '}SatoshiCore chart data and analysis workspace.
      </p>
    </div>
  );
}
