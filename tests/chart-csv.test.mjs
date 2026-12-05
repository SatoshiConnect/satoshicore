import test from 'node:test';
import assert from 'node:assert/strict';
import { inferCandleInterval, movingAverage, parseOhlcCsv, resampleCandles } from '../lib/chartCsv.mjs';

test('imports, sorts and de-duplicates valid OHLC rows', () => {
  const csv = [
    'timestamp,open,high,low,close,volume',
    '2026-01-02,10,13,9,12,5',
    '2026-01-01,8,11,7,10,4',
    '2026-01-02,12,14,11,13,6',
    '2026-01-03,10,9,8,8,2'
  ].join('\n');
  const result = parseOhlcCsv(csv);
  assert.equal(result.candles.length, 2);
  assert.equal(result.duplicateTimestamps, 1);
  assert.equal(result.skipped, 1);
  assert.equal(result.candles[0].close, 10);
  assert.equal(result.candles[1].close, 13);
});

test('supports quoted headers, semicolon separators and millisecond timestamps', () => {
  const result = parseOhlcCsv('"Date Time";Open;High;Low;Close\n1767225600000;1;2;0.5;1.5');
  assert.equal(result.candles[0].time, 1767225600);
  assert.equal(result.candles[0].volume, 0);
});

test('rejects missing columns, malformed quotes and files without valid candles', () => {
  assert.throws(() => parseOhlcCsv('date,open,close\n2026-01-01,1,2'), /missing required columns/i);
  assert.throws(() => parseOhlcCsv('time,open,high,low,close\n"unfinished,1,2,0.5,1'), /unfinished quoted/i);
  assert.throws(() => parseOhlcCsv('time,open,high,low,close\nnot-a-time,1,2,0.5,1'), /no valid candles/i);
});

test('resamples OHLCV with first open, high, low, last close and summed volume', () => {
  const candles = [
    { time: 600, open: 1, high: 3, low: 1, close: 2, volume: 5 },
    { time: 900, open: 2, high: 4, low: 1.5, close: 3, volume: 7 }
  ];
  assert.deepEqual(resampleCandles(candles, 3600), [
    { time: 0, open: 1, high: 4, low: 1, close: 3, volume: 12 }
  ]);
});

test('weekly bars begin on Monday in UTC', () => {
  const candles = [
    { time: Date.parse('2026-01-05T12:00:00Z') / 1000, open: 1, high: 2, low: 1, close: 2, volume: 3 },
    { time: Date.parse('2026-01-11T12:00:00Z') / 1000, open: 2, high: 3, low: 1.5, close: 2.5, volume: 4 }
  ];
  const [weekly] = resampleCandles(candles, 604800, 'week');
  assert.equal(weekly.time, Date.parse('2026-01-05T00:00:00Z') / 1000);
  assert.equal(weekly.open, 1);
  assert.equal(weekly.close, 2.5);
  assert.equal(weekly.volume, 7);
});

test('calculates simple and exponential moving averages after the warm-up period', () => {
  const candles = [1, 2, 3, 4].map((close, i) => ({ time: i + 1, close }));
  assert.deepEqual(movingAverage(candles, 3, 'sma'), [
    { time: 3, value: 2 }, { time: 4, value: 3 }
  ]);
  assert.deepEqual(movingAverage(candles, 3, 'ema'), [
    { time: 3, value: 2 }, { time: 4, value: 3 }
  ]);
});

test('infers the source cadence so the interface can prevent invented finer intervals', () => {
  assert.equal(inferCandleInterval([{ time: 0 }, { time: 3600 }, { time: 7200 }, { time: 25200 }]), 3600);
  assert.equal(inferCandleInterval([{ time: 1 }]), null);
});
