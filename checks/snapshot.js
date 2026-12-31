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
const market = gas.extractMarketStatus_(b.marketStatus, b.giftNifty, records.timestamp);
if (gas.isMarketOpenStatus_(market.marketStatus)) assert.ok(current.ok, current.error);
if (Date.now() - tick > 180000) assert.equal(current.error, 'Stale or future NSE tick');

const spot = Number(records.underlyingValue);
const atmIndex = gas.findClosestIndex_(filtered.data.map(r => r.strikePrice), spot);
const atm = filtered.data[atmIndex];
const premium = gas.premiumSum_(atm.CE.lastPrice, atm.PE.lastPrice);
assert.equal(premium, Number((Number(atm.CE.lastPrice) + Number(atm.PE.lastPrice)).toFixed(2)));
assert.ok(premium > 0);
if (b.sourceQuote) {
  const q = original;
  assert.deepEqual([q.symbol, q.expiry, q.timestamp, q.spot, q.strike, q.call, q.put, q.total],
    [b.symbol, b.expiry, records.timestamp, spot, atm.strikePrice, atm.CE.lastPrice, atm.PE.lastPrice, premium]);
  assert.equal(q.ageMs, q.receivedMs - tick);
  assert.ok(q.ageMs >= 0);
  console.log('Raw NSE and processed chain agree on', q.timestamp, q.strike, q.call, q.put, q.total,
    'age at fetch', q.ageMs, 'ms');
}
const forward = atm.strikePrice + Number(atm.CE.lastPrice) - Number(atm.PE.lastPrice);
const years = gas.computeTimeToExpiry_(b.expiry, records.timestamp).years;
const iv = gas.atmVolatilities_(atm.CE, atm.PE, forward, atm.strikePrice, years, 0);
const lot = gas.resolveLotSize_(b.symbol, input.lotSizeOverride, b.lotSize);
assert.ok(years > 0 && forward > 0 && iv.ce > 0 && iv.pe > 0 && lot > 0);
assert.equal(gas.extractFutures_(b.futures, spot, lot).lotSize, lot);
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
