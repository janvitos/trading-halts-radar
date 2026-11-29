import express from 'express';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { XMLParser } from 'fast-xml-parser';
import { DateTime } from 'luxon';
import { fetchYahooChart, selectPreHaltPrice, toYahooSymbol } from './preHaltPrice.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const dataDir = path.join(rootDir, 'data');
const storePath = path.join(dataDir, 'store.json');

const PORT = Number(process.env.THR_PORT || 8787);
const RSS_URL = process.env.HALT_RSS_URL || 'https://www.nasdaqtrader.com/rss.aspx?feed=tradehalts';
const POLL_INTERVAL_MS = Number(process.env.POLL_INTERVAL_MS || 60_000);
const ET_ZONE = 'America/New_York';
const VOLATILITY_CODES = new Set(['LUDP', 'LUDS', 'M', 'T5', 'T7']);
const PRE_HALT_PRICE_LOOKUP_ENABLED = !['0', 'false', 'no'].includes(clean(process.env.PRE_HALT_PRICE_LOOKUP_ENABLED).toLowerCase());
const PRE_HALT_PRICE_MAX_ATTEMPTS = 3;
const PRE_HALT_PRICE_CONCURRENCY = 3;

const defaultSettings = {
  alertAllVolatility: false,
  alertOnHalt: true,
  alertOnResumption: true,
  browserNotifications: true,
  soundAlerts: false,
  resumptionLeadTimesSec: [60, 30, 10],
  predictionWindowsMin: [5, 10, 20]
};

const parser = new XMLParser({
  ignoreAttributes: false,
  removeNSPrefix: true,
  trimValues: true
});

let store = {
  halts: {},
  feed: {
    status: 'starting',
    lastPollAt: null,
    lastSuccessAt: null,
    lastError: null,
    nextPollAt: null,
    itemCount: 0,
    source: RSS_URL
  }
};

let saveTimer = null;
const clients = new Set();
const priceLookupsInFlight = new Set();

function clean(value) {
  return String(value ?? '').trim();
}

function normalizeSymbol(symbol) {
  return clean(symbol).toUpperCase().replace('/', '.');
}

function normalizePreHaltPrice(value, legacyUnavailable = false) {
  const attempts = Number.isInteger(value?.attempts) && value.attempts >= 0 ? value.attempts : 0;
  const available = value?.status === 'available' && Number.isFinite(value?.value);
  const unavailable = value?.status === 'unavailable'
    || (!available && attempts >= PRE_HALT_PRICE_MAX_ATTEMPTS)
    || (!available && legacyUnavailable && attempts === 0 && !value?.lastAttemptAt);
  return {
    status: available ? 'available' : unavailable ? 'unavailable' : 'pending',
    value: available ? value.value : null,
    currency: available && typeof value.currency === 'string' ? value.currency : null,
    asOf: available && typeof value.asOf === 'string' ? value.asOf : null,
    source: 'yahoo_chart',
    attempts,
    lastAttemptAt: typeof value?.lastAttemptAt === 'string' ? value.lastAttemptAt : null
  };
}

function publicPreHaltPrice(value) {
  const price = normalizePreHaltPrice(value);
  return !PRE_HALT_PRICE_LOOKUP_ENABLED && price.status === 'pending' ? { ...price, status: 'unavailable' } : price;
}

function parseEt(dateText, timeText) {
  const date = clean(dateText);
  const time = clean(timeText);
  if (!date || !time) return null;

  const formats = time.includes('.') ? ['MM/dd/yyyy HH:mm:ss.SSS', 'M/d/yyyy HH:mm:ss.SSS'] : ['MM/dd/yyyy HH:mm:ss', 'M/d/yyyy HH:mm:ss'];
  for (const fmt of formats) {
    const parsed = DateTime.fromFormat(`${date} ${time}`, fmt, { zone: ET_ZONE });
    if (parsed.isValid) return parsed.toUTC().toISO();
  }
  return null;
}

function haltId(record) {
  return [record.symbol, record.haltDate, record.haltTime].join('|');
}

function reasonLabel(code) {
  const labels = {
    LUDP: 'Volatility Trading Pause',
    LUDS: 'Volatility Pause - Straddle',
    M: 'Volatility Trading Pause',
    T5: 'Single Stock Trading Pause',
    T7: 'Quotation-Only Period',
    T1: 'News Pending',
    T2: 'News Released',
    T3: 'News and Resumption Times',
    H10: 'SEC Trading Suspension'
  };
  return labels[code] || 'Trading Halt';
}

function normalizeItem(item) {
  const symbol = normalizeSymbol(item.IssueSymbol || item.title);
  const haltDate = clean(item.HaltDate);
  const haltTime = clean(item.HaltTime);
  const reasonCode = clean(item.ReasonCode).toUpperCase();
  const resumptionDate = clean(item.ResumptionDate);
  const resumptionQuoteTime = clean(item.ResumptionQuoteTime);
  const resumptionTradeTime = clean(item.ResumptionTradeTime);

  if (!symbol || !haltDate || !haltTime) return null;

  const record = {
    id: '',
    symbol,
    issueName: clean(item.IssueName),
    market: clean(item.Market || item.Mkt),
    reasonCode,
    reasonLabel: reasonLabel(reasonCode),
    haltDate,
    haltTime,
    haltAt: parseEt(haltDate, haltTime),
    resumptionDate,
    resumptionQuoteTime,
    resumptionTradeTime,
    quoteResumeAt: parseEt(resumptionDate, resumptionQuoteTime),
    tradeResumeAt: parseEt(resumptionDate, resumptionTradeTime),
    pauseThresholdPrice: clean(item.PauseThresholdPrice),
    isVolatility: VOLATILITY_CODES.has(reasonCode)
  };
  record.id = haltId(record);
  return record;
}

function predictionFor(record, nowMs = Date.now()) {
  if (!record.isVolatility || !record.haltAt || record.tradeResumeAt || record.endedAt) {
    return { targetAt: null, stageMin: null, status: record.tradeResumeAt ? 'official' : 'none' };
  }

  const haltMs = Date.parse(record.haltAt);
  const windows = [...defaultSettings.predictionWindowsMin].sort((a, b) => a - b);
  for (const minutes of windows) {
    const targetMs = haltMs + minutes * 60_000;
    if (nowMs < targetMs) {
      return {
        targetAt: new Date(targetMs).toISOString(),
        stageMin: minutes,
        status: minutes === windows[0] ? 'predicted' : 'extended'
      };
    }
  }

  return { targetAt: null, stageMin: null, status: 'awaiting_official' };
}

function statusFor(record, nowMs = Date.now()) {
  if (record.tradeResumeAt && nowMs >= Date.parse(record.tradeResumeAt)) return 'resumed';
  if (record.tradeResumeAt) return 'official_resume_scheduled';
  if (record.endedAt) return 'ended';
  const prediction = predictionFor(record, nowMs);
  if (prediction.status === 'awaiting_official') return 'awaiting_official';
  if (prediction.status === 'extended') return 'prediction_extended';
  return 'halted';
}

// Mirrors isExpiredVolatilityHalt in src/main.tsx: the client never shows volatility
// halts from a previous ET day (or today's after 16:00 ET), so don't send them.
function isExpiredVolatilityHalt(record, now) {
  if (!record.isVolatility || !record.haltAt) return false;
  const halt = DateTime.fromISO(record.haltAt, { zone: ET_ZONE });
  if (!halt.isValid) return false;
  const haltDay = halt.toISODate();
  const today = now.toISODate();
  return today > haltDay || (today === haltDay && now.hour >= 16);
}

function publicState() {
  const nowMs = Date.now();
  const nowEt = DateTime.fromMillis(nowMs, { zone: ET_ZONE });
  const halts = Object.values(store.halts)
    .filter((record) => !isExpiredVolatilityHalt(record, nowEt))
    .map((record) => ({
      ...record,
      preHaltPrice: publicPreHaltPrice(record.preHaltPrice),
      prediction: predictionFor(record, nowMs),
      status: statusFor(record, nowMs),
      watched: false
    }))
    .sort((a, b) => Date.parse(b.haltAt || 0) - Date.parse(a.haltAt || 0));

  return {
    halts,
    watchedSymbols: {},
    settings: defaultSettings,
    feed: store.feed,
    volatilityCodes: [...VOLATILITY_CODES]
  };
}

async function loadStore() {
  try {
    const raw = await fs.readFile(storePath, 'utf8');
    const parsed = JSON.parse(raw);
    store = {
      ...store,
      halts: normalizeStoredHalts(parsed.halts),
      feed: { ...store.feed, ...(parsed.feed || {}), status: 'starting', source: RSS_URL }
    };
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Unable to load store:', error.message);
  }
}

function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await fs.mkdir(dataDir, { recursive: true });
      await fs.writeFile(storePath, JSON.stringify(store, null, 2));
    } catch (error) {
      console.error('Unable to save store:', error);
    }
  }, 150);
}

function mergeHaltData(existing, record, seenAt) {
  const merged = { ...existing, ...record, id: haltId(record), firstSeenAt: existing.firstSeenAt || seenAt, lastSeenAt: seenAt };
  for (const field of ['resumptionDate', 'resumptionQuoteTime', 'resumptionTradeTime', 'quoteResumeAt', 'tradeResumeAt']) {
    merged[field] = record[field] || existing[field];
  }
  return merged;
}

function clearEndedState(record) {
  if (!record.endedAt) return record;
  const { endedAt, endedReason, ...activeRecord } = record;
  return activeRecord;
}

function isUnresolvedHalt(record) {
  return record.haltAt && !record.tradeResumeAt && !record.endedAt;
}

// Ends unresolved halts that have left the feed (Nasdaq keeps ongoing halts listed,
// even for years). Volatility halts also end when a later one for the symbol appears.
function reconcileEndedHalts(records, seenAt) {
  let changed = false;
  const currentIds = new Set(records.map((record) => record.id));
  const latestVolatilityBySymbol = new Map();

  for (const record of records) {
    if (!record.isVolatility || !record.haltAt) continue;
    const haltMs = Date.parse(record.haltAt);
    if (!Number.isFinite(haltMs)) continue;
    latestVolatilityBySymbol.set(record.symbol, Math.max(latestVolatilityBySymbol.get(record.symbol) || 0, haltMs));
  }

  for (const [id, record] of Object.entries(store.halts)) {
    const haltMs = Date.parse(record.haltAt);
    const latestSymbolHaltMs = latestVolatilityBySymbol.get(record.symbol) || 0;
    const superseded = record.isVolatility && Number.isFinite(haltMs) && latestSymbolHaltMs > haltMs;

    if (record.endedAt) {
      if (currentIds.has(id) && !record.tradeResumeAt && !superseded) {
        store.halts[id] = clearEndedState(record);
        changed = true;
      }
      continue;
    }

    if (!isUnresolvedHalt(record)) continue;
    const endedReason = superseded ? 'superseded' : currentIds.has(id) ? '' : 'missing_from_feed';
    if (!endedReason) continue;

    store.halts[id] = { ...record, endedAt: seenAt, endedReason, lastSeenAt: seenAt };
    changed = true;
  }

  return changed;
}

function normalizeStoredHalts(halts) {
  const normalized = {};
  const seenAt = new Date().toISOString();

  for (const record of Object.values(halts || {})) {
    const id = haltId(record);
    const normalizedRecord = { ...record, id, preHaltPrice: normalizePreHaltPrice(record.preHaltPrice, true) };
    const existing = normalized[id];
    normalized[id] = existing ? mergeHaltData(existing, normalizedRecord, existing.lastSeenAt || seenAt) : normalizedRecord;
  }

  return normalized;
}

// Called every second so time-derived status/prediction changes reach the page
// promptly; only actually sends when the state differs from the last send.
let lastPayload = '';
function broadcast() {
  const payload = `data: ${JSON.stringify(publicState())}\n\n`;
  if (payload === lastPayload) return;
  lastPayload = payload;
  for (const response of clients) response.write(payload);
}

function mergeRecords(records) {
  let changed = false;
  const seenAt = new Date().toISOString();

  for (const record of records) {
    const existing = store.halts[record.id];
    if (!existing) {
      store.halts[record.id] = { ...record, preHaltPrice: normalizePreHaltPrice(), firstSeenAt: seenAt, lastSeenAt: seenAt };
      changed = true;
      continue;
    }

    const mergedData = mergeHaltData(existing, record, seenAt);
    if (mergedData.preHaltPrice?.status === 'unavailable' && mergedData.preHaltPrice.attempts === 0) {
      mergedData.preHaltPrice = normalizePreHaltPrice();
    }
    const merged = record.tradeResumeAt ? clearEndedState(mergedData) : mergedData;
    if (JSON.stringify(existing) !== JSON.stringify(merged)) {
      store.halts[record.id] = merged;
      changed = true;
    } else {
      existing.lastSeenAt = seenAt;
    }
  }

  // An empty feed is almost certainly a Nasdaq-side glitch; don't end every halt over it.
  if (records.length === 0) return changed;
  return reconcileEndedHalts(records, seenAt) || changed;
}

async function enrichPreHaltPrices(records) {
  if (!PRE_HALT_PRICE_LOOKUP_ENABLED) return;

  const grouped = new Map();
  for (const record of records) {
    const stored = store.halts[record.id];
    if (!stored?.haltAt) continue;
    const price = normalizePreHaltPrice(stored.preHaltPrice);
    if (price.status !== 'pending' || price.attempts >= PRE_HALT_PRICE_MAX_ATTEMPTS) continue;

    const yahooSymbol = toYahooSymbol(stored.symbol);
    if (!yahooSymbol) continue;
    const key = `${yahooSymbol}|${stored.haltDate}`;
    if (!grouped.has(key)) grouped.set(key, { key, symbol: stored.symbol, records: [] });
    grouped.get(key).records.push(stored);
  }

  const groups = [...grouped.values()].filter((group) => !priceLookupsInFlight.has(group.key));
  for (const group of groups) priceLookupsInFlight.add(group.key);
  let nextGroup = 0;

  async function processGroup(group) {
    const attemptedAt = new Date().toISOString();
    for (const record of group.records) {
      const price = normalizePreHaltPrice(record.preHaltPrice);
      record.preHaltPrice = { ...price, attempts: price.attempts + 1, lastAttemptAt: attemptedAt };
    }

    try {
      const payload = await fetchYahooChart(group.symbol, group.records.map((record) => record.haltAt));
      for (const record of group.records) {
        const selected = selectPreHaltPrice(payload, record.haltAt);
        const price = normalizePreHaltPrice(record.preHaltPrice);
        record.preHaltPrice = selected ? {
          ...price,
          status: 'available',
          value: selected.value,
          currency: selected.currency,
          asOf: selected.asOf
        } : normalizePreHaltPrice(price);
      }
    } catch (error) {
      console.warn(`Pre-halt price lookup failed for ${group.symbol}:`, error.message);
      for (const record of group.records) record.preHaltPrice = normalizePreHaltPrice(record.preHaltPrice);
    } finally {
      priceLookupsInFlight.delete(group.key);
      scheduleSave();
      broadcast();
    }
  }

  async function worker() {
    while (nextGroup < groups.length) {
      const group = groups[nextGroup];
      nextGroup += 1;
      await processGroup(group);
    }
  }

  await Promise.all(Array.from({ length: Math.min(PRE_HALT_PRICE_CONCURRENCY, groups.length) }, worker));
}

async function pollFeed() {
  const pollStartedAt = new Date();
  store.feed = {
    ...store.feed,
    status: 'polling',
    lastPollAt: pollStartedAt.toISOString(),
    nextPollAt: new Date(pollStartedAt.getTime() + POLL_INTERVAL_MS).toISOString()
  };

  try {
    const response = await fetch(RSS_URL, {
      headers: { 'user-agent': 'trading-halts-dashboard/0.1' }
    });
    if (!response.ok) throw new Error(`RSS request failed: ${response.status} ${response.statusText}`);

    const xml = await response.text();
    const parsed = parser.parse(xml);
    const channel = parsed?.rss?.channel || {};
    const rawItems = channel.item ? (Array.isArray(channel.item) ? channel.item : [channel.item]) : [];
    const records = rawItems.map(normalizeItem).filter(Boolean);
    const changed = mergeRecords(records);

    store.feed = {
      ...store.feed,
      status: 'ok',
      lastSuccessAt: new Date().toISOString(),
      lastError: null,
      itemCount: records.length,
      pubDate: clean(channel.pubDate)
    };

    scheduleSave();
    if (changed) broadcast();
    void enrichPreHaltPrices(records).catch((error) => console.warn('Pre-halt price enrichment failed:', error.message));
  } catch (error) {
    store.feed = {
      ...store.feed,
      status: 'error',
      lastError: error.message,
      nextPollAt: new Date(Date.now() + POLL_INTERVAL_MS).toISOString()
    };
    console.error('Feed poll failed:', error.message);
    scheduleSave();
    broadcast();
  }
}

await loadStore();

const app = express();
app.use(express.json());

app.get('/api/state', (_req, res) => res.json(publicState()));

app.post('/api/poll-now', async (_req, res) => {
  await pollFeed();
  res.json(publicState());
});

app.get('/events', (req, res) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write(`data: ${JSON.stringify(publicState())}\n\n`);
  clients.add(res);
  req.on('close', () => clients.delete(res));
});

const distDir = path.join(rootDir, 'dist');
if (process.env.NODE_ENV === 'production') {
  app.use(express.static(distDir));
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api') || req.path === '/events') return next();
    res.sendFile(path.join(distDir, 'index.html'));
  });
}

app.listen(PORT, () => {
  console.log(`Trading halts server listening on http://localhost:${PORT}`);
});

pollFeed();
setInterval(pollFeed, POLL_INTERVAL_MS);
setInterval(broadcast, 1_000);
