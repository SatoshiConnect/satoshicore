export const MAX_CHART_CSV_BYTES = 20 * 1024 * 1024;
export const MAX_CHART_CSV_ROWS = 50_000;

function splitCsvLine(text, delimiter) {
  const fields = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (char === delimiter && !quoted) {
      fields.push(field.trim());
      field = '';
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('CSV has an unfinished quoted field.');
  fields.push(field.trim());
  return fields;
}

function readRows(text) {
  const source = text.replace(/^\uFEFF/, '');
  const firstLine = source.split(/\r?\n/, 1)[0] || '';
  const commas = (firstLine.match(/,/g) || []).length;
  const semicolons = (firstLine.match(/;/g) || []).length;
  const delimiter = semicolons > commas ? ';' : ',';
  const rows = [];
  let row = '';
  let quoted = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === '"') {
      if (quoted && source[i + 1] === '"') {
        row += '""';
        i += 1;
      } else {
        quoted = !quoted;
        row += char;
      }
    } else if ((char === '\n' || char === '\r') && !quoted) {
      if (row.trim()) rows.push(splitCsvLine(row, delimiter));
      row = '';
      if (char === '\r' && source[i + 1] === '\n') i += 1;
      if (rows.length > MAX_CHART_CSV_ROWS + 1) {
        throw new Error(`CSV is limited to ${MAX_CHART_CSV_ROWS.toLocaleString()} data rows.`);
      }
    } else {
      row += char;
    }
  }
  if (quoted) throw new Error('CSV has an unfinished quoted field.');
  if (row.trim()) rows.push(splitCsvLine(row, delimiter));
  return rows;
}

function normalizeHeader(value) {
  return value.toLowerCase().replace(/[\s_-]+/g, '').replace(/[^a-z0-9]/g, '');
}

function parseTime(value) {
  const raw = value.trim();
  if (/^\d{10}$/.test(raw)) return Number(raw);
  if (/^\d{13}$/.test(raw)) return Math.floor(Number(raw) / 1000);
  if (/^\d+$/.test(raw)) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return Math.floor(Date.parse(`${raw}T00:00:00Z`) / 1000);
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : NaN;
}

function parseNumber(value) {
  const normalized = value.trim().replaceAll(',', '');
  if (!normalized) return NaN;
  const number = Number(normalized);
  return Number.isFinite(number) ? number : NaN;
}

const HEADER_ALIASES = {
  time: ['time', 'timestamp', 'date', 'datetime', 'opentime', 'unix'],
  open: ['open', 'o'],
  high: ['high', 'h'],
  low: ['low', 'l'],
  close: ['close', 'c', 'price'],
  volume: ['volume', 'vol', 'v']
};

export function parseOhlcCsv(text) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('Choose a CSV file with candle data.');
  if (new TextEncoder().encode(text).byteLength > MAX_CHART_CSV_BYTES) {
    throw new Error('CSV files must be 20 MB or smaller.');
  }
  const rows = readRows(text);
  if (rows.length < 2) throw new Error('CSV needs a header row and at least one candle.');

  const headers = rows[0].map(normalizeHeader);
  const columns = {};
  for (const [field, aliases] of Object.entries(HEADER_ALIASES)) {
    columns[field] = headers.findIndex((header) => aliases.includes(header));
  }
  const missing = ['time', 'open', 'high', 'low', 'close'].filter((field) => columns[field] < 0);
  if (missing.length) throw new Error(`CSV is missing required columns: ${missing.join(', ')}.`);
  if (rows.length - 1 > MAX_CHART_CSV_ROWS) {
    throw new Error(`CSV is limited to ${MAX_CHART_CSV_ROWS.toLocaleString()} data rows.`);
  }

  const byTime = new Map();
  let skipped = 0;
  for (const row of rows.slice(1)) {
    const time = parseTime(row[columns.time] || '');
    const open = parseNumber(row[columns.open] || '');
    const high = parseNumber(row[columns.high] || '');
    const low = parseNumber(row[columns.low] || '');
    const close = parseNumber(row[columns.close] || '');
    const volume = columns.volume < 0 ? 0 : parseNumber(row[columns.volume] || '');
    if (
      !Number.isSafeInteger(time) || time <= 0
      || ![open, high, low, close, volume].every(Number.isFinite)
      || open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0
      || high < Math.max(open, close, low) || low > Math.min(open, close, high)
    ) {
      skipped += 1;
      continue;
    }
    byTime.set(time, { time, open, high, low, close, volume });
  }
  const candles = [...byTime.values()].sort((a, b) => a.time - b.time);
  if (!candles.length) throw new Error('No valid candles found. Check timestamps and OHLC values.');
  return { candles, skipped, duplicateTimestamps: rows.length - 1 - skipped - candles.length };
}

export function resampleCandles(candles, seconds, calendarUnit = '') {
  if (!Array.isArray(candles) || !Number.isSafeInteger(seconds) || seconds < 60) return [];
  const buckets = new Map();
  for (const candle of candles) {
    let time = Math.floor(candle.time / seconds) * seconds;
    if (calendarUnit === 'week') {
      const date = new Date(candle.time * 1000);
      const daysFromMonday = (date.getUTCDay() + 6) % 7;
      time = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - daysFromMonday) / 1000;
    }
    const current = buckets.get(time);
    if (!current) {
      buckets.set(time, { ...candle, time });
    } else {
      current.high = Math.max(current.high, candle.high);
      current.low = Math.min(current.low, candle.low);
      current.close = candle.close;
      current.volume += candle.volume;
    }
  }
  return [...buckets.values()].sort((a, b) => a.time - b.time);
}

export function inferCandleInterval(candles) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const gaps = [];
  for (let i = 1; i < candles.length; i += 1) {
    const gap = candles[i].time - candles[i - 1].time;
    if (gap > 0 && gap <= 7 * 86400) gaps.push(gap);
  }
  if (!gaps.length) return null;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

export function movingAverage(candles, period, mode = 'sma') {
  if (!Array.isArray(candles) || !Number.isSafeInteger(period) || period < 2) return [];
  const output = [];
  let total = 0;
  let ema = null;
  const alpha = 2 / (period + 1);
  for (let i = 0; i < candles.length; i += 1) {
    const close = candles[i].close;
    total += close;
    if (mode === 'ema') {
      if (i === period - 1) ema = total / period;
      else if (i >= period) ema = close * alpha + ema * (1 - alpha);
      if (ema !== null) output.push({ time: candles[i].time, value: ema });
    } else {
      if (i >= period) total -= candles[i - period].close;
      if (i >= period - 1) output.push({ time: candles[i].time, value: total / period });
    }
  }
  return output;
}
