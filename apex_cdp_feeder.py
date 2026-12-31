#!/usr/bin/env python3
"""
APEX Chrome Debugging -> Google Apps Script 30s Live Feeder
===========================================================
- Connects to running Chrome via Chrome DevTools Protocol (DevToolsActivePort / --port).
- Executes live NSE v3 API fetches inside your authenticated nseindia.in Chrome tab.
- Automatically turns ON and OFF precisely using:
    1. IST Market Clock (09:08 pre-open arm -> 09:15:00 ON -> 15:45:30 EOD + auto-OFF)
    2. Official NSE Trading Holiday Master (/api/holiday-master?type=trading -> FO segment)
    3. Live NSE /api/marketStatus verification (detects special sessions & unexpected halts)
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import sys
import tempfile
import time
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from apex_bridge import http_json, push_snapshot, read_sheet_config

try:
    import websocket  # websocket-client
except ImportError:
    print("Missing 'websocket-client'. Install with: pip install websocket-client")
    sys.exit(1)

CDP_ERRORS = (OSError, RuntimeError, ValueError, TypeError, LookupError, AttributeError,
              websocket.WebSocketException)
logger = logging.getLogger(__name__)
IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_DEVTOOLS_FILE = Path(os.environ.get("LOCALAPPDATA", "")) / "Google" / "Chrome" / "User Data" / "DevToolsActivePort"
CONFIG_FILE = Path(__file__).with_name("bridge_config.json")
HOLIDAY_CACHE_FILE = Path(__file__).with_name("nse_holidays_cache.json")

FUT_INDEX_MAP = {
    "NIFTY": "nse50_fut",
    "BANKNIFTY": "nifty_bank_fut",
    "FINNIFTY": "finnifty_fut",
    "MIDCPNIFTY": "niftymidcap_fut",
    "NIFTYNXT50": "niftynxt50_fut",
}


class CdpClient:
    """Synchronous CDP WebSocket client using Target.attachToTarget(flatten=True)."""

    def __init__(self, ws_url: str, timeout: float = 60.0):
        print("[CDP] Handshaking with Chrome... (If Chrome prompts 'Allow remote debugging?', click Allow)")
        self.ws = websocket.create_connection(ws_url, timeout=timeout, suppress_origin=True)
        self.msg_id = 0
        self.session_id = None

    def call(self, method: str, params: dict | None = None, session_id: str | None = None, timeout: float = 45.0) -> dict:
        self.msg_id += 1
        req_id = self.msg_id
        payload = {"id": req_id, "method": method, "params": params or {}}
        if session_id:
            payload["sessionId"] = session_id
        self.ws.send(json.dumps(payload))

        deadline = time.time() + max(5.0, float(timeout))
        while time.time() < deadline:
            raw = self.ws.recv()
            msg = json.loads(raw)
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP error in {method}: {msg['error']}")
                return msg.get("result", {})
        raise TimeoutError(f"CDP timeout waiting for {method}")

    def attach_nse_page(self) -> str:
        targets = self.call("Target.getTargets").get("targetInfos", [])
        chosen = None
        for t in targets:
            if t.get("type") == "page" and "nseindia.in/option-chain" in t.get("url", ""):
                chosen = t["targetId"]
                break
        if not chosen:
            for t in targets:
                if t.get("type") == "page" and "nseindia.in" in t.get("url", ""):
                    chosen = t["targetId"]
                    break
        if not chosen:
            created = self.call("Target.createTarget", {"url": "https://www.nseindia.in/option-chain"})
            chosen = created["targetId"]
            time.sleep(4.5)

        res = self.call("Target.attachToTarget", {"targetId": chosen, "flatten": True})
        self.session_id = res["sessionId"]
        self.call("Runtime.enable", {}, session_id=self.session_id)
        return self.session_id

    def eval_async(self, js_expr: str):
        if not self.session_id:
            self.attach_nse_page()
        res = self.call(
            "Runtime.evaluate",
            {
                "expression": js_expr,
                "awaitPromise": True,
                "returnByValue": True,
            },
            session_id=self.session_id,
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"Browser JS exception: {res['exceptionDetails']}")
        return res.get("result", {}).get("value")

    def close(self):
        try:
            self.ws.close()
        except (OSError, websocket.WebSocketException) as err:
            logger.debug("Chrome feed unavailable (%s)", type(err).__name__)


def discover_chrome_ws(port_override: int | None = None) -> str:
    if port_override:
        with urllib.request.urlopen(f"http://127.0.0.1:{port_override}/json/version", timeout=5) as r:
            info = json.loads(r.read().decode("utf-8"))
            return info["webSocketDebuggerUrl"]

    if DEFAULT_DEVTOOLS_FILE.exists():
        lines = [ln.strip() for ln in DEFAULT_DEVTOOLS_FILE.read_text(encoding="utf-8").splitlines() if ln.strip()]
        if len(lines) >= 2:
            port, path = lines[0], lines[1]
            return f"ws://127.0.0.1:{port}{path}"

    try:
        with urllib.request.urlopen("http://127.0.0.1:9222/json/version", timeout=3) as r:
            info = json.loads(r.read().decode("utf-8"))
            return info["webSocketDebuggerUrl"]
    except (OSError, ValueError, KeyError) as err:
        logger.debug("Chrome feed unavailable (%s)", type(err).__name__)

    raise FileNotFoundError(
        f"Chrome DevToolsActivePort not found at {DEFAULT_DEVTOOLS_FILE} and port 9222 unreachable.\n"
        "Open chrome://inspect/#remote-debugging in Chrome and enable Remote Debugging."
    )


def now_ist() -> datetime:
    return datetime.now(IST)


def parse_nse_holiday_date(s: str) -> date | None:
    try:
        return datetime.strptime(s.strip(), "%d-%b-%Y").replace(tzinfo=IST).date()
    except ValueError:
        return None


def _atomic_write_text(path: Path, content: str):
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.name + ".", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def load_holidays(cdp: CdpClient, force_refresh: bool = False) -> dict[date, str]:
    today = now_ist().date()
    cached = {}
    if HOLIDAY_CACHE_FILE.exists() and not force_refresh:
        try:
            raw = json.loads(HOLIDAY_CACHE_FILE.read_text(encoding="utf-8"))
            if raw.get("fetched_date") == today.isoformat() and raw.get("fo_holidays"):
                for d_iso, desc in raw.get("fo_holidays", {}).items():
                    cached[date.fromisoformat(d_iso)] = desc
                return cached
        except (OSError, ValueError, TypeError, AttributeError) as err:
            logger.debug("Cache unavailable (%s)", type(err).__name__)

    try:
        js = """
        (async () => {
          const r = await fetch('/api/holiday-master?type=trading', { credentials: 'include' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return await r.json();
        })()
        """
        data = cdp.eval_async(js)
        fo_list = (data or {}).get("FO") or (data or {}).get("CM") or []
        out_map: dict[str, str] = {}
        for item in fo_list:
            dt = parse_nse_holiday_date(str(item.get("tradingDate", "")))
            if dt:
                out_map[dt.isoformat()] = str(item.get("description", "Trading Holiday"))
                cached[dt] = out_map[dt.isoformat()]
        if not out_map:
            raise ValueError("Empty holiday calendar")
        _atomic_write_text(
            HOLIDAY_CACHE_FILE,
            json.dumps({"fetched_date": today.isoformat(), "fo_holidays": out_map}, indent=2),
        )
        print(f"[CALENDAR] Synced {len(cached)} official NSE FO holidays from /api/holiday-master.")
    except CDP_ERRORS as err:
        print(f"[CALENDAR] Holiday fetch warning: {err}")
        if HOLIDAY_CACHE_FILE.exists():
            try:
                raw = json.loads(HOLIDAY_CACHE_FILE.read_text(encoding="utf-8"))
                for d_iso, desc in raw.get("fo_holidays", {}).items():
                    cached[date.fromisoformat(d_iso)] = desc
            except (OSError, ValueError, TypeError, AttributeError) as err:
                logger.debug("Cache unavailable (%s)", type(err).__name__)
    return cached


def next_holiday_label(holidays: dict[date, str], today: date) -> str:
    future = sorted((d, desc) for d, desc in holidays.items() if d >= today)
    if not future:
        return "None listed"
    d, desc = future[0]
    return f"{d.strftime('%d-%b-%Y')} ({desc})"


def next_trading_open_dt(holidays: dict[date, str], from_dt: datetime) -> datetime:
    cand_date = from_dt.date()
    # If already past 15:45:30 today, start searching from tomorrow
    if (from_dt.hour, from_dt.minute, from_dt.second) >= (15, 45, 31) or cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    while cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    return datetime(cand_date.year, cand_date.month, cand_date.day, 9, 15, 0, tzinfo=IST)


def check_live_market_status(cdp: CdpClient) -> tuple[bool, str]:
    try:
        js = """
        (async () => {
          const r = await fetch('/api/marketStatus', { credentials: 'include' });
          if (!r.ok) return null;
          return await r.json();
        })()
        """
        st = cdp.eval_async(js)
        states = (st or {}).get("marketState") or []
        cm = next((m for m in states if "capital" in str(m.get("market", "")).lower()), states[0] if states else None)
        if cm:
            mstat = str(cm.get("marketStatus", "")).strip()
            msg = str(cm.get("marketStatusMessage", mstat)).strip()
            msg_l = msg.lower()
            if mstat.lower() != "open" or "close" in msg_l or "halt" in msg_l:
                return False, msg
            tdate = str(cm.get("tradeDate", "")).strip()
            m_dt = re.search(r"(\d{2}-[A-Za-z]{3}-\d{4})", tdate)
            if m_dt and m_dt.group(1).lower() != now_ist().strftime("%d-%b-%Y").lower():
                return False, f"Stale tradeDate {m_dt.group(1)} ({msg})"
            return True, msg
    except CDP_ERRORS as err:
        logger.debug("Chrome feed unavailable (%s)", type(err).__name__)
    return False, "Unknown"


def build_nse_fetch_js(symbol: str, asset_type: str, expiry_mode: str, scan_symbols: list[str]) -> str:
    fut_idx = FUT_INDEX_MAP.get(symbol, "")
    idx_name_map = {
        "NIFTY": "NIFTY 50",
        "BANKNIFTY": "NIFTY BANK",
        "FINNIFTY": "NIFTY FIN SERVICE",
        "MIDCPNIFTY": "NIFTY MIDCAP SELECT",
        "NIFTYNXT50": "NIFTY NEXT 50",
    }
    cfg_json = json.dumps({
        "symbol": symbol,
        "assetType": asset_type,
        "expiryMode": expiry_mode,
        "futIdx": fut_idx,
        "idxName": idx_name_map.get(symbol, "") if asset_type.strip().lower().startswith("ind") else "",
        "scanSymbols": [s for s in scan_symbols if s != symbol][:3],
    })
    return f"""
(async () => {{
  const cfg = {cfg_json};
  const fetchJson = async (url) => {{
    const r = await fetch(url, {{ credentials: 'include', headers: {{ 'Accept': 'application/json, text/plain, */*' }} }});
    if (!r.ok) throw new Error('HTTP ' + r.status + ' on ' + url);
    return await r.json();
  }};

  const contractInfo = await fetchJson('/api/option-chain-contract-info?symbol=' + encodeURIComponent(cfg.symbol));
  const expiries = contractInfo.expiryDates || [];
  let expiry = expiries[0] || '';
  if (cfg.expiryMode && cfg.expiryMode !== 'AUTO_NEAREST' && expiries.includes(cfg.expiryMode)) {{
    expiry = cfg.expiryMode;
  }}
  if (!expiry) throw new Error('No expiryDates found for ' + cfg.symbol);

  const ocUrl = '/api/option-chain-v3?type=' + encodeURIComponent(cfg.assetType) +
                '&symbol=' + encodeURIComponent(cfg.symbol) +
                '&expiry=' + encodeURIComponent(expiry);

  window.__apexChartCache = window.__apexChartCache || {{}};
  window.__apexInstCache = window.__apexInstCache || null;
  const isChartEligible = !!cfg.idxName;
  const cachedChart = isChartEligible ? window.__apexChartCache[cfg.idxName] : null;
  const cachedVix = window.__apexChartCache['INDIA VIX'];
  const needChart = isChartEligible && (!cachedChart || (Date.now() - cachedChart.at) > (cfg.symbol === 'NIFTY' ? 20000 : 60000));
  const needVix = !cachedVix || (Date.now() - cachedVix.at) > 90000;
  const needPreOpen = !window.__apexPreOpenFo || (window.__apexPreOpenFo.day !== new Date().toISOString().slice(0, 10) && (Date.now() - (window.__apexPreOpenFo.failAt || 0)) > 120000);
  const needInst = !window.__apexInstCache || (Date.now() - window.__apexInstCache.at) > 60000;

  const isEqOpt = cfg.assetType.toLowerCase().startsWith('equit');
  const ceQ = isEqOpt ? 'calls-stocks-vol' : 'calls-index-vol';
  const peQ = isEqOpt ? 'puts-stocks-vol' : 'puts-index-vol';

  const tasks = [
    fetchJson(ocUrl),
    fetchJson('/api/allIndices').catch(() => null),
    fetchJson('/api/marketStatus').catch(() => null),
    cfg.futIdx ? fetchJson('/api/liveEquity-derivatives?index=' + encodeURIComponent(cfg.futIdx)).catch(() => null) : Promise.resolve(null),
    fetchJson('/api/NextApi/apiClient/OptionGreekApi?functionName=getOptionGreekTableData&symbol=' + encodeURIComponent(cfg.symbol) + '&params=expiryDate=' + encodeURIComponent(expiry)).catch(() => null),
    cfg.idxName ? fetchJson('/api/NextApi/apiClient/marketWatchApi?functionName=getIndicesData&symbol=' + encodeURIComponent(cfg.idxName)).catch(() => null) : Promise.resolve(null),
    needChart ? fetchJson('/api/chart-databyindex-dynamic?index=' + encodeURIComponent(cfg.idxName) +
      (cfg.symbol === 'NIFTY' ? '&_=' + Date.now() : '')).catch(() => null) : Promise.resolve(null),
    needVix ? fetchJson('/api/chart-databyindex-dynamic?index=INDIA%20VIX').catch(() => null) : Promise.resolve(null),
    needPreOpen ? fetchJson('/api/market-data-pre-open?key=FO').catch(() => null) : Promise.resolve(null),
    fetchJson('/api/live-analysis-oi-spurts-contracts?type=option').catch(() => null),
    fetchJson('/api/live-analysis-oi-spurts-underlyings').catch(() => null),
    fetchJson('/api/NextApi/apiClient?functionName=getGiftNifty').catch(() => null),
    fetchJson('/api/fiidiiTradeReact').catch(() => null),
    needInst ? fetchJson('/api/snapshot-capital-market-largedeal').catch(() => null) : Promise.resolve(null),
    needInst ? fetchJson('/api/live-analysis-most-active-underlying').catch(() => null) : Promise.resolve(null),
    needInst ? fetchJson('/api/NextApi/apiClient?functionName=getMarketTurnover').catch(() => null) : Promise.resolve(null),
    needInst ? fetchJson('/api/NextApi/apiClient?functionName=getMarketTurnoverSummary').catch(() => null) : Promise.resolve(null),
    needInst ? fetchJson('/api/snapshot-derivatives-equity?index=' + ceQ).catch(() => null) : Promise.resolve(null),
    needInst ? fetchJson('/api/snapshot-derivatives-equity?index=' + peQ).catch(() => null) : Promise.resolve(null),
  ];

  const [rawOc, rawIndices, marketStatus, futures, rawGreeks, rawMw, rawChart, rawVixChart, rawPreOpen, rawSpC, rawSpU, rawGift, rawFiiDii, rawLd, rawMau, rawTurn, rawTurnSum, rawCallsVol, rawPutsVol] = await Promise.all(tasks);

  const spot = Number((rawOc && rawOc.records && rawOc.records.underlyingValue) || 0);
  const filteredRows = rawOc && rawOc.filtered && rawOc.filtered.data;
  const fRows = filteredRows && filteredRows.length ? filteredRows : (rawOc && rawOc.records && rawOc.records.data) || [];
  if (!fRows.length || !rawOc.records || !rawOc.records.timestamp) throw new Error('Incomplete NSE option chain');
  const targetStrikes = new Set(fRows.map((r) => String(Number(r.strikePrice))));

  // OptionGreekApi trimmed extraction
  const greekLookup = {{}};
  let greekSummary = null;
  if (rawGreeks && Array.isArray(rawGreeks.data)) {{
    const gSpot = Number(rawGreeks.underlyingValue || spot || 0);
    const diffs = [];
    const volgas = [], zommas = [];
    let atmCeIv = 0, atmCeIvVwap = 0, atmCeTwapIv = 0, atmPeIv = 0, atmPeIvVwap = 0, atmPeTwapIv = 0, dCe = Infinity, dPe = Infinity, netVanna = 0, netCharm = 0;
    const normIv = (v) => {{ const n = Number(v) || 0; return n > 0 && n < 2.5 ? n * 100 : n; }};
    const expNumeric = expiry.replace(/-[a-z]{{3}}-/i, '-' + String(new Date(expiry + ' 00:00:00 GMT').getUTCMonth()+1).padStart(2,'0') + '-');
    rawGreeks.data.forEach((row) => {{
      const k = Number(row.strikePrice);
      const kStr = String(k);
      if (!targetStrikes.has(kStr)) return;
      const nearAtm = gSpot > 0 && Math.abs(k - gSpot) / gSpot <= 0.02;
      ['CE', 'PE'].forEach((side) => {{
        const leg = row[side];
        if (!leg || leg.underlying !== cfg.symbol || Number(leg.strikePrice) !== k ||
            ![expiry,expNumeric].includes(leg.expiryDate) || (leg.optionType && leg.optionType !== side)) return;
        const iv = Number(leg.ogdIv) || 0;
        const ivVwap = normIv(leg.ogdIvVwap);
        const twapIv = normIv(leg.ogdTwapIv);
        const entry = {{}};
        if (iv > 0) entry.iv = Number(iv.toFixed(2));
        if (ivVwap > 0) entry.ivVwap = Number(ivVwap.toFixed(2));
        if (twapIv > 0) entry.twapIv = Number(twapIv.toFixed(2));
        if (leg.ogdVanna != null) entry.vanna = Number(Number(leg.ogdVanna).toFixed(6));
        if (leg.ogdCharm != null) entry.charm = Number(Number(leg.ogdCharm).toFixed(6));
        if (leg.ogdVolga != null) entry.volga = Number(Number(leg.ogdVolga).toFixed(6));
        if (leg.ogdZomma != null) entry.zomma = Number(Number(leg.ogdZomma).toFixed(6));
        if (leg.ogdTgr != null) entry.tgr = Number(Number(leg.ogdTgr).toFixed(2));
        if (Object.keys(entry).length) greekLookup[kStr + '_' + side] = entry;
        if (nearAtm) {{
          const sgn = side === 'CE' ? 1 : -1;
          if (leg.ogdVanna != null) netVanna += Number(leg.ogdVanna) * sgn;
          if (leg.ogdCharm != null) netCharm += Number(leg.ogdCharm) * sgn;
          if (leg.ogdVolga != null) volgas.push(Number(leg.ogdVolga));
          if (leg.ogdZomma != null) zommas.push(Number(leg.ogdZomma));
          if (iv > 0 && ivVwap > 0) diffs.push(iv - ivVwap);
          const dist = gSpot > 0 ? Math.abs(k - gSpot) : 999999;
          if (side === 'CE' && iv > 0 && dist < dCe) {{ dCe = dist; atmCeIv = iv; atmCeIvVwap = ivVwap; atmCeTwapIv = twapIv; }}
          if (side === 'PE' && iv > 0 && dist < dPe) {{ dPe = dist; atmPeIv = iv; atmPeIvVwap = ivVwap; atmPeTwapIv = twapIv; }}
        }}
      }});
    }});
    greekSummary = {{
      ts: rawGreeks.timestamp || '',
      atmCeIv: Number(atmCeIv.toFixed(2)),
      atmCeIvVwap: Number(atmCeIvVwap.toFixed(2)),
      atmPeIv: Number(atmPeIv.toFixed(2)),
      atmPeIvVwap: Number(atmPeIvVwap.toFixed(2)),
      atmCeTwapIv: Number(atmCeTwapIv.toFixed(2)),
      atmPeTwapIv: Number(atmPeTwapIv.toFixed(2)),
      ivVsVwap: diffs.length ? Number((diffs.reduce((a, b) => a + b, 0) / diffs.length).toFixed(3)) : 0,
      netVanna: Number(netVanna.toFixed(5)),
      netCharm: Number(netCharm.toFixed(5)),
      avgVolga: volgas.length ? Number((volgas.reduce((a, b) => a + b, 0) / volgas.length).toFixed(5)) : 0,
      avgZomma: zommas.length ? Number((zommas.reduce((a, b) => a + b, 0) / zommas.length).toFixed(5)) : 0,
    }};
  }}

  // Constituents + FFMC thrust
  let constituents = null;
  if (rawMw && rawMw.data && Array.isArray(rawMw.data.data)) {{
    const p = rawMw.data;
    const adu = p.aduCount || {{}};
    const stocks = p.data.filter((r) => r && r.priority !== 1 && String(r.symbol || '').toUpperCase() !== cfg.idxName.toUpperCase() && (r.series != null || r.ffmc));
    if (stocks.length || adu.advances != null) {{
      let sumW = 0, sumWChg = 0, upW = 0, cA = 0, cD = 0, cU = 0;
      const drivers = [];
      stocks.forEach((s) => {{
        const pc = Number(s.pChange) || 0;
        const w = Number(s.ffmc);
        if (pc > 0) cA++; else if (pc < 0) cD++; else cU++;
        if (!(w > 0)) return;
        sumW += w; sumWChg += w * pc; if (pc > 0) upW += w;
        drivers.push({{ impact: w * Math.abs(pc), sym: String(s.symbol || ''), pChg: Number(pc.toFixed(2)), w }});
      }});
      drivers.sort((a, b) => b.impact - a.impact);
      constituents = {{
        index: cfg.idxName,
        timestamp: p.timestamp || '',
        advances: Number(adu.advances != null ? adu.advances : cA),
        declines: Number(adu.declines != null ? adu.declines : cD),
        unchanged: Number(adu.unchange != null ? adu.unchange : cU),
        ffmcUpPct: sumW > 0 ? Number((100 * upW / sumW).toFixed(1)) : null,
        ffmcWeightedChgPct: sumW > 0 ? Number((sumWChg / sumW).toFixed(3)) : 0,
        topDrivers: drivers.slice(0, 5).map((d) => ({{ sym: d.sym, pChg: d.pChg, wtPct: sumW > 0 ? Number((100 * d.w / sumW).toFixed(1)) : 0 }})),
      }};
    }}
  }}

  // 1s Chart ORB & Chop Metrics helper (reused for spot index and INDIA VIX)
  const quoteWall = Date.parse(rawOc.records.timestamp.replace(/-/g, ' ') + ' GMT');
  const openWall = Math.floor(quoteWall / 86400000) * 86400000 + 33300000;
  let entryIndex = null;
  if (cfg.symbol === 'NIFTY' && rawChart?.identifier === 'NIFTY 50') {{
    const end = Date.now() + 19800000;
    const live = (rawChart.grapthData || []).filter(pt => pt[0] >= quoteWall && pt[0] <= end &&
      (pt.length < 3 || pt[2] === 'NM') && Number(pt[1]) > 0);
    if (live.length) {{
      const ts = live[live.length-1][0], mark = new Date(ts);
      const values = live.filter(pt => pt[0] === ts).map(pt => Number(pt[1]));
      entryIndex = {{timestamp:mark.toUTCString().slice(5,16).replace(/ /g,'-') + ' ' + mark.toISOString().slice(11,19),
        low:Math.min(...values), high:Math.max(...values), count:values.length}};
    }}
  }}
  const extractChartMetrics = (rawCh) => {{
    if (!rawCh || !Array.isArray(rawCh.grapthData)) return null;
    const nm = rawCh.grapthData.filter((pt) => Array.isArray(pt) && pt.length >= 2 && pt[1] && pt[0] >= openWall && pt[0] <= quoteWall && (pt.length < 3 || pt[2] === 'NM')).map((pt) => [Number(pt[0]), Number(pt[1])]);
    if (nm.length < 2 || quoteWall - nm[nm.length - 1][0] > 180000) return null;
    const firstTs = nm[0][0], lastTs = nm[nm.length - 1][0], currPx = nm[nm.length - 1][1];
    const orbPts = nm.filter((x) => x[0] < openWall + 900000).map((x) => x[1]);
    const pxAt = (msBack) => {{
      const tgt = lastTs - msBack; let bPx = nm[0][1], bDf = Infinity;
      for (let i = 0; i < nm.length; i++) {{
        const d = Math.abs(nm[i][0] - tgt);
        if (d < bDf) {{ bDf = d; bPx = nm[i][1]; }} else if (nm[i][0] > tgt) break;
      }}
      return bDf <= (msBack === 60000 ? 5000 : 30000) && tgt >= openWall ? bPx : null;
    }};
    const winEr = (msBack) => {{
      const cut = lastTs - msBack; const bars = []; let lt = -1;
      for (let i = 0; i < nm.length; i++) {{
        if (nm[i][0] < cut) continue;
        if (lt < 0 || nm[i][0] - lt >= 30000) {{ bars.push(nm[i][1]); lt = nm[i][0]; }}
      }}
      if (!bars.length || bars[bars.length - 1] !== currPx) bars.push(currPx);
      if (bars.length < 2) return [1, 0, bars.length];
      let pLen = 0; for (let i = 1; i < bars.length; i++) pLen += Math.abs(bars[i] - bars[i - 1]);
      const net = Math.abs(bars[bars.length - 1] - bars[0]);
      return [pLen > 0 ? net / pLen : 1, pLen, bars.length];
    }};
    const [er15, path15, cnt15] = winEr(900000);
    const mark = new Date(lastTs), ref1 = pxAt(60000), ref5 = pxAt(300000), ref15 = pxAt(900000);
    const tickPrices = nm.filter(([t,x]) => t === quoteWall && x > 0).map(([,x]) => x);
    const minChopPath = 28 * (currPx > 0 ? currPx / 25000 : 1);
    return {{
      timestamp: mark.toUTCString().slice(5,16).replace(/ /g,'-') + ' ' + mark.toISOString().slice(11,19),
      index: rawCh.identifier,
      tickRange: tickPrices.length ? [Math.min(...tickPrices),Math.max(...tickPrices)] : null,
      tickCount: tickPrices.length,
      sessionOpen: firstTs - openWall <= 60000 ? nm[0][1] : null,
      orbReady: firstTs - openWall <= 60000 && lastTs - openWall >= 900000 && orbPts.length > 0,
      orb15High: orbPts.length ? Math.max(...orbPts) : currPx,
      orb15Low: orbPts.length ? Math.min(...orbPts) : currPx,
      dSpot1m: ref1 == null ? null : Number((currPx - ref1).toFixed(2)),
      dSpot5m: ref5 == null ? null : Number((currPx - ref5).toFixed(2)),
      dSpot15m: ref15 == null ? null : Number((currPx - ref15).toFixed(2)),
      er15m: Number(er15.toFixed(4)),
      path15m: Number(path15.toFixed(2)),
      pts15m: cnt15,
      isChoppy: cnt15 >= 6 && path15 >= minChopPath && er15 < 0.28,
    }};
  }};
  let chartMetrics = (isChartEligible && cachedChart) ? cachedChart.data : null;
  if (isChartEligible && rawChart && rawChart.identifier === cfg.idxName) {{
    const cm = extractChartMetrics(rawChart);
    if (cm) {{ chartMetrics = cm; window.__apexChartCache[cfg.idxName] = {{ at: Date.now(), data: cm }}; }}
  }}
  let vixMetrics = cachedVix ? cachedVix.data : null;
  if (rawVixChart && rawVixChart.identifier === 'INDIA VIX') {{
    const vm = extractChartMetrics(rawVixChart);
    if (vm) {{ vixMetrics = vm; window.__apexChartCache['INDIA VIX'] = {{ at: Date.now(), data: vm }}; }}
  }}
  let preOpenFo = (window.__apexPreOpenFo && window.__apexPreOpenFo.data) ? window.__apexPreOpenFo.data : null;
  if (rawPreOpen && (Array.isArray(rawPreOpen.data) || rawPreOpen.advances != null)) {{
    const adv = Number(rawPreOpen.advances) || 0, dec = Number(rawPreOpen.declines) || 0, unch = Number(rawPreOpen.unchanged) || 0;
    if ((rawPreOpen.data || []).length || adv + dec + unch > 0) {{
      let bq = 0, sq = 0; const movers = [];
      (rawPreOpen.data || []).forEach((it) => {{
        const md = (it && it.metadata) || {{}}, po = (it && it.detail && it.detail.preOpenMarket) || {{}};
        bq += Number(po.totalBuyQuantity) || 0; sq += Number(po.totalSellQuantity) || 0;
        const sym = String(md.symbol || '').toUpperCase(), pc = Number(md.pChange) || 0;
        if (sym && Math.abs(pc) > 0) movers.push([Math.abs(pc), sym, pc]);
      }});
      movers.sort((a, b) => b[0] - a[0]);
      preOpenFo = {{
        timestamp: String(rawPreOpen.timestamp || ''),
        advances: adv, declines: dec, unchanged: unch,
        advPct: (adv + dec) > 0 ? Number((100 * adv / (adv + dec)).toFixed(1)) : 50,
        buySellRatio: sq > 0 ? Number((bq / sq).toFixed(2)) : 1,
        totalValCr: Number(((Number(rawPreOpen.totalTradedValue) || 0) / 1e7).toFixed(1)),
        topGappers: movers.slice(0, 3).map((m) => m[1] + ' ' + (m[2] >= 0 ? '+' : '') + m[2].toFixed(1) + '%'),
      }};
      window.__apexPreOpenFo = {{ day: new Date().toISOString().slice(0, 10), data: preOpenFo, failAt: 0 }};
    }}
  }} else if (needPreOpen) {{
    window.__apexPreOpenFo = {{ day: '', data: preOpenFo, failAt: Date.now() }};
  }}

  // OI Spurts filtered by active expiry (+ underlying aggregate)
  let oiSpurts = null;
  let undInfo = null;
  if (rawSpU && Array.isArray(rawSpU.data)) {{
    const u = rawSpU.data.find((x) => x && String(x.symbol || '').toUpperCase() === cfg.symbol);
    if (u) {{
      undInfo = {{
        timestamp: rawSpU.timestamp,
        latestOI: Number(u.latestOI) || 0,
        prevOI: Number(u.prevOI) || 0,
        changeInOI: Number(u.changeInOI) || 0,
        avgInOI: Number(u.avgInOI) || 0,
        volume: Number(u.volume) || 0,
        futValue: Number(u.futValue) || 0,
        optValue: Number(u.optValue) || 0,
      }};
    }}
  }}
  if (rawSpC && Array.isArray(rawSpC.data)) {{
    const strikeTags = {{}}, quadCounts = {{ RR: 0, SR: 0, RS: 0, SS: 0 }}, highlights = [];
    let ceFlowCount = 0, peFlowCount = 0;
    const expLow = expiry.toLowerCase();
    rawSpC.data.forEach((grp) => {{
      if (!grp || typeof grp !== 'object') return;
      Object.values(grp).forEach((arr) => {{
        if (!Array.isArray(arr)) return;
        arr.forEach((it) => {{
          const qt = String(it.type || '').toUpperCase();
          const ot = String(it.optionType || '').trim().toLowerCase();
          const side = ot.startsWith('c') ? 'CE' : ot.startsWith('p') ? 'PE' : '';
          if (!side || String(it.symbol || '').toUpperCase() !== cfg.symbol) return;
          const itExp = String(it.expiryDate || '').trim().toLowerCase();
          if (itExp !== expLow || !Object.hasOwn(quadCounts, qt)) return;
          quadCounts[qt]++;
          const kStr = String(Number(it.strikePrice));
          strikeTags[kStr + '_' + side] = {{ type: qt, chgOi: Number(it.changeInOI) || 0 }};
          if (highlights.length < 6) highlights.push(side + kStr + ':' + qt);
          if ((side === 'CE' && (qt === 'RR' || qt === 'SR')) || (side === 'PE' && (qt === 'RS' || qt === 'SS'))) ceFlowCount++;
          else if ((side === 'PE' && (qt === 'RR' || qt === 'SR')) || (side === 'CE' && (qt === 'RS' || qt === 'SS'))) peFlowCount++;
        }});
      }});
    }});
    oiSpurts = {{ ts: rawSpC.timestamp || '', quadCounts, ceFlowCount, peFlowCount, highlights, strikeTags, underlying: undInfo }};
  }} else if (undInfo) {{
    oiSpurts = {{ ts: '', quadCounts: {{ RR: 0, SR: 0, RS: 0, SS: 0 }}, ceFlowCount: 0, peFlowCount: 0, highlights: [], strikeTags: {{}}, underlying: undInfo }};
  }}

  const giftNifty = (rawGift && rawGift.data && rawGift.data.giftNifty) ? {{
    lastprice: Number(rawGift.data.giftNifty.lastprice) || 0,
    daychange: Number(rawGift.data.giftNifty.daychange) || 0,
    perchange: Number(rawGift.data.giftNifty.perchange) || 0,
  }} : null;

  let smartMoney = null;
  if (Array.isArray(rawFiiDii)) {{
    let fiiCashNet = 0, diiCashNet = 0, cashDate = '';
    rawFiiDii.forEach((it) => {{
      const cat = String(it.category || '').toUpperCase();
      if (cat.includes('FII') || cat.includes('FPI')) {{ fiiCashNet = Number(it.netValue) || 0; cashDate = it.date || cashDate; }}
      else if (cat.includes('DII')) {{ diiCashNet = Number(it.netValue) || 0; cashDate = it.date || cashDate; }}
    }});
    smartMoney = {{ fiiCashNet, diiCashNet, cashDate, banList: [], inBan: false }};
  }}

  let liveInstFlow = window.__apexInstCache ? window.__apexInstCache.data : null;
  if (needInst && (rawLd || rawMau || rawTurn || rawCallsVol || rawPutsVol)) {{
    const instRe = /\b(FUND|MUTUAL|MF|FPI|FII|PENSION|RETIREMENT|INSURANCE|SOVEREIGN|AUTHORITY|BLACKROCK|VANGUARD|FIDELITY|GOLDMAN|MORGAN|JPMORGAN|CITI|NOMURA|UBS|HSBC|BNP|CLSA|MACQUARIE|BARCLAYS|DEUTSCHE|SOCIETE|GIC|TEMASEK|ADIA|NORGES|CPPIB|SBI|HDFC|ICICI|NIPPON|KOTAK|AXIS|MIRAE|DSP|MOTILAL|EDELWEISS|INVESCO|FRANKLIN|PGIM|ABERDEEN|CAPITAL|ASSET|ADVISORS|PARTNERS|TRUST|SICAV|LP|LLC|PLC)\b/i;
    let blkBuy = 0, blkSell = 0, instBuy = 0, instSell = 0, blkCnt = 0, bulkCnt = 0, topBlk = '', topBlkVal = 0, topInst = '', topInstVal = 0;
    ((rawLd && rawLd.BLOCK_DEALS_DATA) || []).forEach((it) => {{
      const vCr = ((Number(it.qty) || 0) * (Number(it.watp) || 0)) / 1e7;
      if (vCr <= 0) return;
      blkCnt++;
      const bs = String(it.buySell || '').toUpperCase();
      const isInst = instRe.test(String(it.clientName || ''));
      if (bs.includes('BUY')) {{ blkBuy += vCr; if (isInst) instBuy += vCr; }}
      else if (bs.includes('SELL')) {{ blkSell += vCr; if (isInst) instSell += vCr; }}
      const tag = String(it.symbol || '').toUpperCase() + ' ' + (bs || 'DEAL') + ' ' + vCr.toFixed(1) + 'Cr';
      if (isInst && vCr > topInstVal) {{ topInstVal = vCr; topInst = tag; }}
      if (vCr > topBlkVal) {{ topBlkVal = vCr; topBlk = tag; }}
    }});
    ((rawLd && rawLd.BULK_DEALS_DATA) || []).forEach((it) => {{
      const vCr = ((Number(it.qty) || 0) * (Number(it.watp) || 0)) / 1e7;
      if ((Number(it.qty) || 0) <= 0) return;
      bulkCnt++;
      if (vCr > 0 && instRe.test(String(it.clientName || ''))) {{
        const bs = String(it.buySell || '').toUpperCase();
        if (bs.includes('BUY')) instBuy += vCr; else if (bs.includes('SELL')) instSell += vCr;
      }}
    }});
    let symFutCr = 0, symOptCr = 0;
    const topUnderlyings = ((rawMau && rawMau.data) || []).map((u) => {{
      const us = String(u.symbol || '').toUpperCase();
      if (us === cfg.symbol) {{
        symFutCr = Number(((Number(u.futTurnover) || 0) / 1e7).toFixed(1));
        symOptCr = Number(((Number(u.preTurnover) || 0) / 1e7).toFixed(1));
      }}
      return us + ':' + Math.round((Number(u.totTurnover) || 0) / 1e7) + 'Cr';
    }}).slice(0, 4);
    const sumOptVol = (rawSnap) => {{
      let rows = [];
      if (rawSnap && typeof rawSnap === 'object') {{
        for (const bk of ['OPTIDX', 'OPTSTK', 'volume', 'value']) {{
          if (rawSnap[bk] && Array.isArray(rawSnap[bk].data)) {{ rows = rawSnap[bk].data; break; }}
        }}
        if (!rows.length && Array.isArray(rawSnap.data)) rows = rawSnap.data;
      }}
      let totCr = 0, totLots = 0, topStr = '', topV = 0;
      rows.forEach((r) => {{
        if (!r || String(r.underlying || r.symbol || '').toUpperCase() !== cfg.symbol) return;
        const vCr = (Number(r.totalTurnover || r.value || r.turnover) || 0) / 1e7;
        totCr += vCr;
        totLots += Number(r.numberOfContractsTraded) || 0;
        if (vCr > topV && r.strikePrice != null) {{ topV = vCr; topStr = Number(r.strikePrice) + ' (' + Math.round(vCr) + 'Cr)'; }}
      }});
      return [Number(totCr.toFixed(1)), totLots, topStr];
    }};
    const [callsCr, callsLots, topActiveCe] = sumOptVol(rawCallsVol);
    const [putsCr, putsLots, topActivePe] = sumOptVol(rawPutsVol);
    let eqAvg = 0, foAvg = 0, eqOtr = 0, foOtr = 0;
    (((rawTurn && rawTurn.data && rawTurn.data.data) || [])).forEach((seg) => {{
      const nm = String(seg.segment || '').toLowerCase();
      const trds = Number(seg.totalTrade) || 0, ords = Number(seg.noOfOrders) || 0;
      if (nm === 'equity') {{ eqAvg = Math.round(Number(seg.averageTrade) || 0); if (trds > 0 && ords > 0) eqOtr = Number((ords / trds).toFixed(1)); }}
      else if (nm.includes('derivatives')) {{ foAvg = Math.round(Number(seg.averageTrade) || 0); if (trds > 0 && ords > 0) foOtr = Number((ords / trds).toFixed(1)); }}
    }});
    let idxOptPremRelPct = 0, foRelVolPct = 0, eqRelValPct = 0;
    if (rawTurnSum && rawTurnSum.data) {{
      const eqIt = (rawTurnSum.data.equities || []).find((x) => String(x.instrument || '').toLowerCase() === 'equity');
      if (eqIt && Number(eqIt.prevNotionalTurnover) > 0) eqRelValPct = Number((((Number(eqIt.notionalTurnover) - Number(eqIt.prevNotionalTurnover)) / Number(eqIt.prevNotionalTurnover)) * 100).toFixed(1));
      let fv = 0, fpv = 0;
      (rawTurnSum.data.equityDerivatives || []).forEach((x) => {{
        const inst = String(x.instrument || '').toLowerCase();
        if (inst === 'index options' && Number(x.prevPremiumTurnover) > 0) idxOptPremRelPct = Number((((Number(x.premiumTurnover) - Number(x.prevPremiumTurnover)) / Number(x.prevPremiumTurnover)) * 100).toFixed(1));
        if (['index futures', 'stock futures', 'index options', 'stock options'].includes(inst)) {{ fv += Number(x.volume) || 0; fpv += Number(x.prevVolume) || 0; }}
      }});
      if (fpv > 0) foRelVolPct = Number((((fv - fpv) / fpv) * 100).toFixed(1));
    }}
    liveInstFlow = {{
      asOnDate: (rawLd && rawLd.as_on_date) || '',
      blockCount: blkCnt,
      bulkCount: bulkCnt,
      blockBuyCr: Number(blkBuy.toFixed(1)),
      blockSellCr: Number(blkSell.toFixed(1)),
      blockGrossCr: Number(Math.max(blkBuy, blkSell).toFixed(1)),
      instBuyCr: Number(instBuy.toFixed(1)),
      instSellCr: Number(instSell.toFixed(1)),
      blockNetCr: Number((instBuy - instSell).toFixed(1)),
      topBlock: topInst || topBlk,
      symFutCr,
      symOptCr,
      topUnderlyings,
      callsValCr: callsCr,
      putsValCr: putsCr,
      callsContracts: callsLots,
      putsContracts: putsLots,
      callsPutValRatio: putsCr > 0 ? Number((callsCr / putsCr).toFixed(2)) : 1.0,
      topActiveCe,
      topActivePe,
      eqAvgTrade: eqAvg,
      foAvgTrade: foAvg,
      eqOrdersToTrade: eqOtr,
      foOrdersToTrade: foOtr,
      idxOptPremRelPct,
      foRelVolPct,
      eqRelValPct,
    }};
    window.__apexInstCache = {{ at: Date.now(), data: liveInstFlow }};
  }}

  const optionChain = {{
    records: {{
      timestamp: rawOc && rawOc.records && rawOc.records.timestamp,
      underlyingValue: spot,
      expiryDates: (rawOc && rawOc.records && rawOc.records.expiryDates) || [],
    }},
    filtered: {{
      CE: rawOc && rawOc.filtered && rawOc.filtered.CE,
      PE: rawOc && rawOc.filtered && rawOc.filtered.PE,
      data: fRows,
    }},
  }};

  const keepIdx = new Set(['NIFTY 50', 'NIFTY BANK', 'NIFTY FIN SERVICE', 'NIFTY FINANCIAL SERVICES', 'NIFTY MIDCAP SELECT', 'NIFTY NEXT 50', 'INDIA VIX']);
  const allIndices = rawIndices ? {{
    timestamp: rawIndices.timestamp,
    advances: rawIndices.advances,
    declines: rawIndices.declines,
    unchanged: rawIndices.unchanged,
    data: (rawIndices.data || []).filter((r) => keepIdx.has(String(r.index || r.indexSymbol || '').toUpperCase())),
  }} : null;

  const erf = (x) => {{
    const sgn = x >= 0 ? 1 : -1;
    const ax = Math.abs(x), t = 1 / (1 + 0.3275911 * ax);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
    return sgn * y;
  }};
  const ncdf = (x) => 0.5 * (1 + erf(x / Math.SQRT2));
  const bsmPx = (side, s, k, t, sig) => {{
    const st = Math.sqrt(t), d1 = (Math.log(s / k) + 0.5 * sig * sig * t) / (sig * st), d2 = d1 - sig * st;
    return side === 'CE' ? s * ncdf(d1) - k * ncdf(d2) : k * ncdf(-d2) - s * ncdf(-d1);
  }};
  const solveAtmIv = (side, px, s, k, t, fb) => {{
    if (px <= 0 || s <= 0 || k <= 0 || t <= 0) return fb;
    const intr = side === 'CE' ? Math.max(0, s - k) : Math.max(0, k - s);
    if (px <= intr + 0.3) return fb;
    let lo = 0.02, hi = 2.0;
    if (px < bsmPx(side, s, k, t, lo) || px > bsmPx(side, s, k, t, hi)) return fb;
    for (let i = 0; i < 14; i++) {{
      const mid = 0.5 * (lo + hi);
      if (bsmPx(side, s, k, t, mid) < px) lo = mid; else hi = mid;
    }}
    return 0.5 * (lo + hi);
  }};

  const scanSummaries = [];
  const lotMap = {{ NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 60, MIDCPNIFTY: 120, NIFTYNXT50: 25, NIFTYFPI: 1100 }};
  for (const sym of cfg.scanSymbols) {{
    try {{
      const ci = await fetchJson('/api/option-chain-contract-info?symbol=' + encodeURIComponent(sym));
      const ex = (ci.expiryDates || [])[0];
      if (!ex) continue;
      const oc = await fetchJson('/api/option-chain-v3?type=Indices&symbol=' + encodeURIComponent(sym) + '&expiry=' + encodeURIComponent(ex));
      const ceTot = (oc.filtered && oc.filtered.CE && oc.filtered.CE.totOI) || 0;
      const peTot = (oc.filtered && oc.filtered.PE && oc.filtered.PE.totOI) || 0;
      const sSpot = Number((oc.records && oc.records.underlyingValue) || 0);
      const lotSz = lotMap[sym];
      if (!(ceTot > 0 && peTot > 0 && sSpot > 0 && lotSz > 0)) continue;
      const pcrOi = peTot / ceTot;
      const expParts = String(ex).split('-');
      const months = {{ jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 }};
      if (expParts.length !== 3 || months[expParts[1].toLowerCase()] == null) continue;
      const expUtc = Date.UTC(Number(expParts[2]), months[expParts[1].toLowerCase()], Number(expParts[0]), 15, 30, 0) - 5.5 * 3600000;
      const scanTime = Date.parse(oc.records.timestamp.replace(/-/g, ' ') + ' GMT+0530');
      if (!Number.isFinite(scanTime) || scanTime > expUtc) continue;
      const yrs = Math.max(5, (expUtc - scanTime) / 60000) / (365 * 24 * 60);
      const rowsS = (oc.filtered && oc.filtered.data) || [];
      let atmRow = {{}}, bestKDiff = Infinity;
      rowsS.forEach((r) => {{ const d = Math.abs(Number(r.strikePrice || 0) - sSpot); if (d < bestKDiff) {{ bestKDiff = d; atmRow = r; }} }});
      const atmK = Number(atmRow.strikePrice || sSpot || 0);
      const cLp = Number((atmRow.CE && atmRow.CE.lastPrice) || 0), pLp = Number((atmRow.PE && atmRow.PE.lastPrice) || 0);
      if (!(cLp > 0 && pLp > 0 && atmK > 0)) continue;
      const sEff = atmK + cLp - pLp;
      const quotedIv = Number(atmRow.CE.impliedVolatility || atmRow.PE.impliedVolatility || 0) / 100;
      const atmIv = solveAtmIv('CE', cLp, sEff, atmK, yrs, quotedIv);
      if (!(sEff > 0 && Number.isFinite(atmIv) && atmIv > 0)) continue;

      let ceChg = 0, peChg = 0, netGex = 0;
      const st = Math.sqrt(yrs);
      rowsS.forEach((r) => {{
        const k = Number(r.strikePrice || 0);
        if (!(sEff > 0 && k > 0 && Math.abs(k - sEff) / sEff <= 0.035)) return;
        const d1 = (Math.log(sEff / k) + 0.5 * atmIv * atmIv * yrs) / (atmIv * st);
        const gamma = Math.exp(-0.5 * d1 * d1) / (Math.sqrt(2 * Math.PI) * sEff * atmIv * st);
        if (r.CE) {{
          ceChg += Number(r.CE.changeinOpenInterest || 0);
          netGex += (Number(r.CE.openInterest || 0) * lotSz * gamma * sEff * sEff * 0.01) / 1e7;
        }}
        if (r.PE) {{
          peChg += Number(r.PE.changeinOpenInterest || 0);
          netGex -= (Number(r.PE.openInterest || 0) * lotSz * gamma * sEff * sEff * 0.01) / 1e7;
        }}
      }});
      const bias = peChg > ceChg * 1.15 ? 'BULLISH (PE WRITERS)' : ceChg > peChg * 1.15 ? 'BEARISH (CE WRITERS)' : 'BALANCED';
      scanSummaries.push({{ symbol: sym, timestamp: oc.records.timestamp, expiry: ex, pcrOi: pcrOi, netGex: netGex, verdict: bias }});
    }} catch (e) {{}}
  }}

  return {{
    symbol: cfg.symbol,
    assetType: cfg.assetType,
    expiry: expiry,
    contractInfo: contractInfo,
    optionChain: optionChain,
    fullChain: true,
    allIndices: allIndices,
    marketStatus: marketStatus,
    futures: futures,
    scanSummaries: scanSummaries,
    greekLookup: greekLookup,
    greekSummary: greekSummary,
    constituents: constituents,
    chartMetrics: chartMetrics,
    entryIndex: entryIndex,
    vixMetrics: vixMetrics,
    preOpenFo: preOpenFo,
    oiSpurts: oiSpurts,
    giftNifty: giftNifty,
    smartMoney: smartMoney,
    liveInstFlow: liveInstFlow,
  }};
}})()
"""


def send_heartbeat(webapp_url: str, token: str, status_label: str, banner_title: str, message: str, next_holiday: str) -> bool:
    try:
        res = http_json(
            webapp_url,
            data={
                "token": token,
                "action": "status_heartbeat",
                "source": "AUTO-SCHEDULER",
                "statusLabel": status_label,
                "bannerTitle": banner_title,
                "message": message,
                "nextHoliday": next_holiday,
                "scheduleText": "09:15-15:45 IST (expiring index 15:30)",
            },
            timeout=20,
        )
        return res.get("heartbeat") is True
    except CDP_ERRORS as err:
        print(f"[SCHEDULER] Heartbeat warning: {err}")
        return False


def load_or_prompt_config(args) -> dict:
    cfg = {}
    if CONFIG_FILE.exists():
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    if args.url:
        cfg["webapp_url"] = args.url.strip()
    if args.token:
        cfg["token"] = args.token.strip()
    if args.interval:
        cfg["interval"] = args.interval

    if not cfg.get("webapp_url"):
        cfg["webapp_url"] = input("Enter Google Apps Script Web App URL (/exec): ").strip()
    if not cfg.get("token"):
        cfg["token"] = input("Enter Bridge Secret Token (from CONFIG!B15): ").strip()
    cfg.setdefault("interval", 30)
    CONFIG_FILE.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    return cfg


class CdpTransportError(Exception):
    """Raised only when the Chrome DevTools WebSocket/session itself drops."""


def connect_cdp(port_override: int | None, *, once: bool = False) -> CdpClient:
    while True:
        try:
            ws_url = discover_chrome_ws(port_override)
            print("[CDP] Connecting to Chrome...")
            cdp = CdpClient(ws_url)
            cdp.attach_nse_page()
            print("[CDP] Attached to https://www.nseindia.in/option-chain tab!")
            return cdp
        except CDP_ERRORS as conn_err:
            if once:
                raise SystemExit("Could not connect to Chrome for single push") from None
            print(f"[CDP] Waiting for Chrome remote debugging ({conn_err}); retrying in 5s...")
            time.sleep(5)


def main():
    parser = argparse.ArgumentParser(description="APEX Chrome Debugging -> Google Sheets 30s Live Feeder")
    parser.add_argument("--url", help="Apps Script Web App /exec URL")
    parser.add_argument("--token", help="Bridge Secret Token")
    parser.add_argument("--interval", type=int, default=0, help="Refresh interval seconds (default 30)")
    parser.add_argument("--port", type=int, default=0, help="Optional Chrome --remote-debugging-port")
    parser.add_argument("--once", action="store_true", help="Run one cycle and exit")
    parser.add_argument("--force", action="store_true", help="Run even outside NSE market hours / holidays")
    args = parser.parse_args()

    cfg = load_or_prompt_config(args)
    webapp_url = cfg["webapp_url"]
    token = cfg["token"]
    interval = max(10, int(cfg.get("interval", 30)))

    cdp = connect_cdp(args.port or None, once=args.once)
    holidays = load_holidays(cdp)
    last_holiday_sync_day = now_ist().date()
    eod_final_sent_day: date | None = None
    last_heartbeat_state = ""

    try:
        while True:
            now = now_ist()
            today = now.date()
            if today != last_holiday_sync_day and (now.hour, now.minute) >= (8, 50):
                holidays = load_holidays(cdp, force_refresh=True)
                last_holiday_sync_day = today

            nex_hol = next_holiday_label(holidays, today)
            hhmmss = (now.hour, now.minute, now.second)
            is_weekend = today.weekday() >= 5
            holiday_desc = holidays.get(today)
            in_regular_hours = (9, 15, 0) <= hhmmss <= (15, 45, 30)
            in_preopen_arm = (9, 8, 0) <= hhmmss < (9, 15, 0)

            should_stream = args.force or args.once
            if not should_stream:
                if not is_weekend and not holiday_desc and in_regular_hours:
                    should_stream = True
                elif (is_weekend or holiday_desc) and (9, 15, 0) <= hhmmss <= (20, 30, 0):
                    # Special Muhurat / Weekend trading day auto-detection via live NSE /api/marketStatus
                    is_open, mkt_msg = check_live_market_status(cdp)
                    if is_open:
                        print(f"[SCHEDULER] Special trading session detected ({mkt_msg}) — AUTO ON!")
                        should_stream = True

            eod_attempt = False
            if not should_stream:
                # Handle EOD final close snapshot once right after 15:45:30 IST
                if not is_weekend and not holiday_desc and (15, 45, 31) <= hhmmss <= (15, 48, 0) and eod_final_sent_day != today:
                    print(f"[{now.strftime('%H:%M:%S')} IST] Capturing final EOD closing snapshot before auto-OFF...")
                    eod_attempt = True
                    should_stream = True
                else:
                    # Auto-OFF standby mode
                    if holiday_desc:
                        state_key = f"HOL:{today}"
                        status_lbl = "HOLIDAY OFF"
                        banner = f"🏖️ NSE FO HOLIDAY: {holiday_desc}"
                    elif is_weekend:
                        state_key = f"WKND:{today}"
                        status_lbl = "WEEKEND OFF"
                        banner = "🌙 WEEKEND — AUTO STANDBY"
                    elif in_preopen_arm:
                        state_key = f"PRE:{today}"
                        status_lbl = "PRE-OPEN ARM"
                        banner = "⏱️ PRE-OPEN — ARMED FOR 09:15:00 IST"
                    else:
                        state_key = f"CLOSED:{today}:{(hhmmss >= (15, 45, 31))}"
                        status_lbl = "SLEEPING (OFF)"
                        banner = "🌙 MARKET CLOSED — AUTO-OFF"

                    next_open = next_trading_open_dt(holidays, now)
                    if in_preopen_arm:
                        open_target = datetime(today.year, today.month, today.day, 9, 15, 0, tzinfo=IST)
                        msg = f"Market opens at 09:15:00 IST today. Next NSE Holiday: {nex_hol}"
                        sleep_sec = min(15.0, max(1.0, (open_target - now).total_seconds()))
                    else:
                        msg = f"Auto-resumes {next_open.strftime('%d-%b-%Y %H:%M IST')}. Next NSE Holiday: {nex_hol}"
                        sleep_sec = min(60.0, max(5.0, (next_open - now).total_seconds()))

                    if last_heartbeat_state != state_key:
                        print(f"[{now.strftime('%H:%M:%S')} IST] [AUTO-OFF] {banner} | {msg}")
                        if send_heartbeat(webapp_url, token, status_lbl, banner, msg, nex_hol):
                            last_heartbeat_state = state_key

                    time.sleep(sleep_sec)
                    continue

            # ACTIVE 30-SECOND STREAMING CYCLE
            last_heartbeat_state = ""
            cycle_start = time.monotonic()
            now_str = now.strftime("%H:%M:%S")
            try:
                sheet_cfg = read_sheet_config(webapp_url, token)
                symbol = sheet_cfg["symbol"]
                asset_type = sheet_cfg["assetType"]
                expiry_mode = sheet_cfg["expiryMode"]
                scan_symbols = sheet_cfg.get("scanSymbols", ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"])
                if not args.interval and sheet_cfg.get("intervalSec"):
                    interval = max(10, int(sheet_cfg["intervalSec"]))

                js = build_nse_fetch_js(symbol, asset_type, expiry_mode, scan_symbols)
                try:
                    bundle = cdp.eval_async(js)
                except CDP_ERRORS as cdp_err:
                    err_txt = str(cdp_err)
                    if "Browser JS exception" in err_txt:
                        raise RuntimeError(f"NSE page JS/API error (CDP kept alive): {err_txt}") from cdp_err
                    if "Execution context was destroyed" in err_txt or "Cannot find context" in err_txt:
                        cdp.session_id = None
                        cdp.attach_nse_page()
                        bundle = cdp.eval_async(js)
                    else:
                        raise CdpTransportError(err_txt) from cdp_err

                if not isinstance(bundle, dict):
                    raise TypeError("CDP JS evaluation returned empty/null bundle")

                bundle["token"] = token
                bundle["source"] = "CHROME-CDP-30s"
                bundle["foHolidays"] = {d.isoformat(): desc for d, desc in holidays.items()}
                bundle["nextHoliday"] = nex_hol
                bundle["scheduleText"] = "09:15-15:45 IST (expiring index 15:30)"

                if not push_snapshot(webapp_url, bundle, now_str):
                    raise RuntimeError("Snapshot was not applied")
                if eod_attempt:
                    eod_final_sent_day = today
            except CdpTransportError as cdp_conn_err:
                if args.once:
                    raise SystemExit("CDP transport dropped before snapshot confirmation") from None
                print(f"[{now_str} IST] CDP transport dropped ({cdp_conn_err}); reconnecting...")
                try:
                    cdp.close()
                except CDP_ERRORS as err:
                    logger.debug("Chrome feed unavailable (%s)", type(err).__name__)
                cdp = connect_cdp(args.port or None)
            except CDP_ERRORS as err:
                print(f"[{now_str} IST] Cycle warning (CDP kept alive): {err}")
                if args.once:
                    raise SystemExit(1) from None

            if args.once:
                break

            elapsed = time.monotonic() - cycle_start
            time.sleep(max(2.0, interval - elapsed))
    except KeyboardInterrupt:
        print("\nStopped by user.")
    finally:
        cdp.close()


if __name__ == "__main__":
    main()
