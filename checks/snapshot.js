// Run through python verify_live.py. No sheet writes, orders or generated market data.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const gas = vm.createContext({});
vm.runInContext(source('Code.gs'), gas);
new vm.Script(source('Sidebar.html').split('<script>')[1].split('</script>')[0]);

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const b = input.bundle;
const { records, filtered } = b.optionChain;
const tick = gas.parseNseTimestamp_(records.timestamp);
assert.ok(tick && records.underlyingValue > 0 && filtered.data.length);
// Replay at the recorded receipt time, then compare against the actual clock.
const received = new Date(b.sourceQuote?.receivedMs ?? tick);
const original = b.sourceQuote;
const replay = gas.validateSnapshot_(b, input, received);
assert.ok(replay.ok && !replay.skipped, replay.error || replay.skipped);
const recorded = {symbol: b.symbol, expiry: b.expiry, nseTimestamp: records.timestamp};
const duplicate = gas.validateSnapshot_(b, input, received, recorded);
assert.equal(duplicate.skipped, 'Duplicate NSE tick');
const current = gas.validateSnapshot_(b, input, new Date());
const futures = gas.asOfInput_(b.futures, records.timestamp);
const market = gas.extractMarketStatus_(b.marketStatus, b.giftNifty, records.timestamp, futures);
if (market.giftTime) {
  assert.ok(gas.asOfInput_({timestamp:market.giftTime}, records.timestamp));
}
if (b.oiSpurts?.underlying?.timestamp) {
  assert.ok(gas.asOfInput_(b.oiSpurts.underlying, records.timestamp));
}
const stats = b.verifiedTotals;
assert.equal(stats.strikes, new Set(filtered.data.map(r => Number(r.strikePrice))).size);
for (const side of ['CE','PE']) {
  const prefix = side.toLowerCase();
  assert.equal(stats[prefix], Number(filtered[side].totOI));
  assert.equal(stats[prefix + 'Vol'], Number(filtered[side].totVol));
  const changes = filtered.data.reduce((total, r) => total + (r[side] ? Number(r[side].changeinOpenInterest) : 0), 0);
  assert.equal(stats[prefix + 'Change'], changes);
}
const clocks = {};
for (const key of ['futures','allIndices','constituents','chartMetrics','vixMetrics','greekSummary','oiSpurts','scanSummaries']) {
  for (const item of (key === 'scanSummaries' ? b[key] : [b[key]])) {
    const field = ['greekSummary','oiSpurts'].includes(key) ? 'ts' : 'timestamp';
    if (!item || !Object.keys(item).length) continue;
    if (key === 'greekSummary' && !item.ts) {
      assert.equal(gas.asOfInput_(item, records.timestamp, field), null);
      assert.equal(Object.keys(b.greekLookup).length, 0);
      continue;
    }
    assert.ok(gas.asOfInput_(item, records.timestamp, field), key + ' out of bounds');
    const ts = item[field];
    const minute = ts.split(':').length === 2;
    const gap = (tick - Date.parse(ts.replace(/-/g, ' ') + (minute ? ':00' : '') + ' GMT+0530')) / 1000;
    assert.ok(gap >= (minute ? 59 : 0) && gap <= 180);
    clocks[item.symbol || key] = gap;
  }
}
console.log('Full expiry PE minus CE OI change', stats.peChange - stats.ceChange, 'input lags (s)', JSON.stringify(clocks));
if (gas.isMarketOpenStatus_(market.marketStatus) && Date.now() - tick <= 180000) assert.ok(current.ok, current.error);
if (Date.now() - tick > 180000) assert.equal(current.error, 'Stale or future NSE tick');

const spot = Number(records.underlyingValue);
const atmIndex = gas.findClosestIndex_(filtered.data.map(r => r.strikePrice), spot);
const atm = filtered.data[atmIndex];
if (b.symbol === 'NIFTY') {
  const strikes = filtered.data.map(r => Number(r.strikePrice));
  const result = gas.confirmNiftyAtm_(b.chartMetrics, records.timestamp, strikes, atmIndex);
  const chart = b.chartMetrics;
  const range = chart?.tickRange;
  const unique = value => strikes.every(k => k === atm.strikePrice || Math.abs(value-k) > Math.abs(value-atm.strikePrice));
  const exact = !!(chart && chart.index === 'NIFTY 50' && chart.timestamp === records.timestamp &&
    chart.tickCount && range && range.every(unique));
  assert.equal(result.confirmed, exact);
  console.log(result.reason);
}
const premium = gas.premiumSum_(atm.CE.lastPrice, atm.PE.lastPrice);
assert.equal(premium, Number((Number(atm.CE.lastPrice) + Number(atm.PE.lastPrice)).toFixed(2)));
assert.ok(premium > 0);
if (b.sourceQuote) {
  const q = original;
  assert.deepEqual([q.symbol, q.expiry, q.timestamp, q.spot, q.strike, q.call, q.put, q.total],
    [b.symbol, b.expiry, records.timestamp, spot, atm.strikePrice, atm.CE.lastPrice, atm.PE.lastPrice, premium]);
  assert.equal(q.ageMs, q.receivedMs - tick);
  assert.ok(q.ageMs >= 0);
  assert.equal(Boolean(gas.entryAgeReason_(tick, q.receivedMs)), q.ageMs > 30000);
  if (b.chainSource) {
    const {selected, publications} = b.chainSource;
    assert.equal(publications[selected], q.timestamp);
    const times = Object.values(publications).filter(Boolean).map(gas.parseNseTimestamp_);
    assert.equal(Math.max(...times), tick);
  }
  if (b.symbol === 'NIFTY') {
    const chart = b.chartMetrics;
    const latest = b.entryIndex;
    const latestMs = latest && gas.parseNseTimestamp_(latest.timestamp);
    if (latest) assert.ok(tick <= latestMs && latestMs <= q.receivedMs && latest.count > 0);
    const strikes = filtered.data.map(r => Number(r.strikePrice));
    const indexCheck = gas.confirmNiftyAtm_(chart, records.timestamp, strikes, atmIndex);
    const state = {symbol:b.symbol, expiry:b.expiry, tickMs:tick, receivedMs:q.receivedMs,
      indexCheck, chartMetrics:chart, entryIndex:latest};
    for (const side of ['CE','PE']) {
      const leg = atm[side];
      const candidate = {side, strike:atm.strikePrice, ask:leg.sellPrice1, bid:leg.buyPrice1,
        volume:leg.totalTradedVolume};
      const result = gas.entryConfirmation_(state, candidate, null, q.receivedMs);
      assert.ok(result.reason, 'A single tick must never authorize an entry');
      const sign = side === 'CE' ? 1 : -1;
      const supports = q.ageMs <= 30000 && indexCheck.confirmed && latest &&
        q.receivedMs - latestMs <= 10000 && sign * chart.dSpot1m > 0 && sign * chart.dSpot5m > 0 &&
        (side === 'CE' ? latest.high >= indexCheck.low : latest.low <= indexCheck.high);
      const liquid = candidate.ask >= candidate.bid && candidate.bid > 0 && candidate.volume > 0;
      assert.equal(Boolean(result.next), Boolean(supports && liquid), side + ' confirmation status');
    }
  }
  console.log('Raw NSE and processed chain agree on', q.timestamp, q.strike, q.call, q.put, q.total,
    'age at fetch', q.ageMs, 'ms');
}
const forward = atm.strikePrice + Number(atm.CE.lastPrice) - Number(atm.PE.lastPrice);
const years = gas.computeTimeToExpiry_(b.expiry, records.timestamp).years;
const iv = gas.atmVolatilities_(atm.CE, atm.PE, forward, atm.strikePrice, years, 0);
const lot = gas.resolveLotSize_(b.symbol, input.lotSizeOverride, b.lotSize);
assert.ok(years > 0 && forward > 0 && iv.ce > 0 && iv.pe > 0 && lot > 0);
const near = gas.extractFutures_(futures, spot, lot, b.symbol, records.timestamp);
assert.equal(near.lotSize, lot);
if (futures) {
  assert.ok(near.ltp > 0);
  assert.equal(near.ltp, Number([...futures.data].sort((a,b) => Date.parse(a.expiryDate) - Date.parse(b.expiryDate))[0].lastPrice));
  if (futures.marketStatus?.marketOpenOrClose === 'Open') assert.equal(market.marketStatus, 'OPEN');
}
let unavailable = 0;
const ladder = filtered.data.map(row => {
  const leg = side => {
    const raw = row[side];
    const result = gas.analyzeLeg_(raw, side, row.strikePrice, spot, forward, years, 0,
      lot, null, iv[side.toLowerCase()], null, b.greekLookup[row.strikePrice + '_' + side]);
    const bid = Number(raw?.buyPrice1), ask = Number(raw?.sellPrice1);
    if (bid > 0 && ask >= bid) {
      assert.ok(Math.abs(result.spreadPct - 200 * (ask - bid) / (ask + bid)) < 1e-9);
    } else {
      assert.equal(result.spreadPct, null);
      unavailable++;
    }
    return result;
  };
  const ce = leg('CE'), pe = leg('PE');
  assert.ok(Number.isFinite(ce.gexCr) && Number.isFinite(pe.gexCr));
  assert.ok(ce.delta >= 0 && pe.delta <= 0);
  for (const [leg,raw] of [[ce,row.CE],[pe,row.PE]]) {
    if (!raw) continue;
    if (raw.underlyingValue != null) assert.equal(Number(raw.underlyingValue), spot);
    if (raw.optionType) assert.equal(raw.optionType, raw === row.CE ? 'CE' : 'PE');
    assert.equal(leg.chgOi, Number(raw.changeinOpenInterest));
    assert.equal(leg.oi, Number(raw.openInterest));
    assert.equal(leg.vol, Number(raw.totalTradedVolume));
  }
  return {strike: row.strikePrice, gex: ce.gexCr + pe.gexCr};
});
const levels = ladder.slice(Math.max(0, atmIndex - 10), atmIndex + 11);
const chart = gas.buildGexLadderMatrix_(levels, {spot, atmStrike: atm.strikePrice});
assert.equal(chart.rows.length, 21);
assert.ok(chart.rows.every(row => row.length === 5));
// Reconcile every signed chart bucket against the corresponding exchange strike.
for (const [i, level] of levels.slice().reverse().entries()) {
  const [label, negative, positive, atMoney] = chart.rows[i];
  const value = Number(level.gex.toFixed(2));
  assert.ok(label.includes(String(level.strike)));
  assert.equal(atMoney, level.strike === atm.strikePrice ? value : '');
  assert.equal(negative, level.strike !== atm.strikePrice && value < 0 ? value : '');
  assert.equal(positive, level.strike !== atm.strikePrice && value > 0 ? value : '');
}
const day = new Date(tick + 19800000).toISOString().slice(0, 10);
assert.equal(gas.sessionDate_(records.timestamp), day);
const sm = gas.extractSmartMoney_(b.smartMoney);
const flows = gas.sessionFlows_(sm, records.timestamp);
const blocks = gas.classifyBlocks_(b.liveInstFlow, records.timestamp);
assert.equal(flows.part, day === gas.sessionDate_(sm.partDate));
assert.equal(flows.options, flows.part ? sm.fiiCallNet - sm.fiiPutNet : 0);
assert.equal(flows.cashNet, day === gas.sessionDate_(sm.cashDate) ? sm.fiiCashNet + sm.diiCashNet : 0);
assert.equal(flows.futuresVolume, day === gas.sessionDate_(sm.volAsOf) ? sm.fiiFutIdxVolNet : 0);
if (blocks.day !== day || !(b.liveInstFlow?.blockCount > 0)) assert.equal(blocks.eligible, false);
console.log('Reports eligible for scoring:', {participants:flows.part, cash:flows.cash,
  volume:flows.volume, blocks:blocks.eligible});
console.log(b.symbol, records.timestamp, market.marketStatus, ladder.length, 'strikes verified.',
  unavailable, 'unavailable spreads.', b.scanSummaries.length, 'related indices.',
  'Current session:', current.error || current.skipped || 'accepted');
