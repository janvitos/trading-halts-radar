const YAHOO_CHART_BASE_URL = 'https://query1.finance.yahoo.com/v8/finance/chart';

export function toYahooSymbol(symbol) {
  return String(symbol || '').trim().toUpperCase().replaceAll('.', '-');
}

export function buildYahooChartUrl(symbol, haltTimes) {
  const times = haltTimes.map((value) => Date.parse(value)).filter(Number.isFinite);
  if (!times.length) throw new Error('A valid halt timestamp is required');

  const period1 = Math.floor((Math.min(...times) - 24 * 60 * 60_000) / 1_000);
  const period2 = Math.ceil((Math.max(...times) + 24 * 60 * 60_000) / 1_000);
  const query = new URLSearchParams({
    period1: String(period1),
    period2: String(period2),
    interval: '1m',
    includePrePost: 'true',
    events: 'div,splits'
  });
  return `${YAHOO_CHART_BASE_URL}/${encodeURIComponent(toYahooSymbol(symbol))}?${query}`;
}

export function selectPreHaltPrice(payload, haltAt) {
  const haltMs = Date.parse(haltAt);
  const result = payload?.chart?.result?.[0];
  const timestamps = result?.timestamp;
  const closes = result?.indicators?.quote?.[0]?.close;
  if (!Number.isFinite(haltMs) || !Array.isArray(timestamps) || !Array.isArray(closes)) return null;

  let selected = null;
  for (let index = 0; index < timestamps.length; index += 1) {
    const timestampMs = Number(timestamps[index]) * 1_000;
    const rawClose = closes[index];
    const value = Number(rawClose);
    if (!Number.isFinite(timestampMs) || timestampMs > haltMs || rawClose === null || rawClose === '' || !Number.isFinite(value)) continue;
    if (!selected || timestampMs >= selected.timestampMs) selected = { timestampMs, value };
  }
  if (!selected) return null;

  return {
    value: selected.value,
    currency: typeof result?.meta?.currency === 'string' ? result.meta.currency : null,
    asOf: new Date(selected.timestampMs).toISOString()
  };
}

export async function fetchYahooChart(symbol, haltTimes, { fetchImpl = fetch, timeoutMs = 7_500 } = {}) {
  const response = await fetchImpl(buildYahooChartUrl(symbol, haltTimes), {
    headers: { 'user-agent': 'trading-halts-dashboard/0.1' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) throw new Error(`Yahoo chart request failed: ${response.status} ${response.statusText}`);
  return response.json();
}
