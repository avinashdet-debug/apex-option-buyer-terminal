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
// Replay at the recorded exchange time, then compare against the actual clock.
const replay = gas.validateSnapshot_(b, input, new Date(tick));
assert.ok(replay.ok && !replay.skipped, replay.error || replay.skipped);
const current = gas.validateSnapshot_(b, input, new Date());
const market = gas.extractMarketStatus_(b.marketStatus, b.giftNifty, records.timestamp);
if (gas.isMarketOpenStatus_(market.marketStatus)) assert.ok(current.ok, current.error);
if (Date.now() - tick > 180000) assert.equal(current.error, 'Stale or future NSE tick');

const spot = Number(records.underlyingValue);
const atmIndex = gas.findClosestIndex_(filtered.data.map(r => r.strikePrice), spot);
const atm = filtered.data[atmIndex];
const forward = atm.strikePrice + Number(atm.CE.lastPrice) - Number(atm.PE.lastPrice);
const iv = Number(atm.CE.impliedVolatility) || Number(atm.PE.impliedVolatility);
const years = gas.computeTimeToExpiry_(b.expiry, records.timestamp).years;
assert.ok(years > 0 && forward > 0 && iv > 0 && b.lotSize > 0);
const ladder = filtered.data.map(row => {
  const leg = side => gas.analyzeLeg_(row[side], side, row.strikePrice, spot, forward, years, 0,
    b.lotSize, null, iv, null, b.greekLookup[row.strikePrice + '_' + side]);
  const ce = leg('CE'), pe = leg('PE');
  assert.ok(Number.isFinite(ce.gexCr) && Number.isFinite(pe.gexCr));
  assert.ok(ce.delta >= 0 && pe.delta <= 0);
  return {strike: row.strikePrice, gex: ce.gexCr + pe.gexCr};
});
const levels = ladder.slice(Math.max(0, atmIndex - 10), atmIndex + 11);
const chart = gas.buildGexLadderMatrix_(levels, {spot, atmStrike: atm.strikePrice});
assert.equal(chart.rows.length, 21);
assert.ok(chart.rows.every(row => row.length === 5));
console.log(b.symbol, records.timestamp, market.marketStatus, ladder.length, 'strikes verified.',
  'Current session:', current.error || current.skipped || 'accepted');
