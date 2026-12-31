// Read real exchange bundles as a JSON array from stdin. No spreadsheet access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const gas = vm.createContext({});
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8'), gas);
const items = JSON.parse(fs.readFileSync(0, 'utf8'));
const observations = items.map(b => {
  const {records,filtered} = b.optionChain;
  const day = gas.sessionDate_(records.timestamp);
  const spot = records.underlyingValue;
  const rows = filtered.data;
  const atm = rows.reduce((a,x) => Math.abs(x.strikePrice - spot) < Math.abs(a.strikePrice - spot) ? x : a);
  const strikes = {};
  for (const x of rows) {
    if (x.CE && x.PE) strikes[x.strikePrice] = {ce:{ltp:x.CE.lastPrice},pe:{ltp:x.PE.lastPrice}};
  }
  const atmStraddle = gas.premiumSum_(atm.CE.lastPrice,atm.PE.lastPrice);
  assert.ok(atmStraddle > 0);
  assert.equal(atmStraddle, Number((atm.CE.lastPrice + atm.PE.lastPrice).toFixed(2)));
  return {symbol:b.symbol, expiry:b.expiry, day, spot, atmStrike:atm.strikePrice, atmStraddle,
    tsMs:gas.parseNseTimestamp_(records.timestamp), nseTimestamp:records.timestamp, strikes};
}).sort((a,b)=>a.tsMs-b.tsMs);
assert.ok(observations.length >= 2, 'Supply at least two genuine observations');
let pairs = 0, rolls = 0;
for (const current of observations) {
  const sameSymbol = observations.filter(x=>x.symbol === current.symbol);
  const history = gas.exchangeHistory_(sameSymbol, current.expiry,current.day,current.tsMs);
  const prev = history.at(-1);
  const delta = gas.tickChange_(current, prev);
  if (!prev) {
    assert.equal(delta.seconds,null);
    assert.equal(delta.atm,null);
    continue;
  }
  assert.ok(prev.tsMs < current.tsMs && prev.day === current.day && prev.expiry === current.expiry);
  const independentTime = row => Date.parse(row.nseTimestamp.replaceAll('-', ' ') + ' GMT+0530');
  assert.equal(delta.seconds,(independentTime(current) - independentTime(prev))/1000);
  assert.equal(delta.atm, Number((current.atmStraddle - prev.atmStraddle).toFixed(2)));
  assert.equal(delta.spot, Number((current.spot - prev.spot).toFixed(2)));
  assert.equal(delta.rolled, prev.atmStrike !== current.atmStrike);
  const pair = prev.strikes[current.atmStrike];
  if (pair?.ce.ltp > 0 && pair?.pe.ltp > 0) {
    const old = pair.ce.ltp + pair.pe.ltp;
    const expected = Number((current.atmStraddle-old).toFixed(2));
    assert.equal(gas.sameStrikeChange_(current.atmStrike,current.atmStraddle,prev), expected);
    const pairs = Object.fromEntries(Object.entries(prev.strikes)
      .map(([strike, item]) => [strike, gas.premiumSum_(item.ce.ltp,item.pe.ltp)]));
    assert.equal(gas.sameStrikeChange_(current.atmStrike,current.atmStraddle,
      {atmStrike:prev.atmStrike, atmStraddle:prev.atmStraddle, pairs}), expected);
  } else {
    assert.equal(gas.sameStrikeChange_(current.atmStrike,current.atmStraddle,prev),null);
  }
  for (const [age,limit] of [[300000,90000],[900000,120000]]) {
    const ref = gas.findSnapshotAge_(history,current.tsMs,age,limit);
    const diff = row => Math.abs(independentTime(current)-independentTime(row)-age);
    const closest = history.slice().sort((a,b)=>diff(a)-diff(b))[0];
    assert.equal(ref?.tsMs,diff(closest)<=limit ? closest.tsMs : undefined);
  }
  pairs++;
  if (delta.rolled) rolls++;
}
assert.ok(pairs, 'No comparable exchange observations');
console.log(pairs,'real tick pairs verified including', rolls,'ATM strike changes');
