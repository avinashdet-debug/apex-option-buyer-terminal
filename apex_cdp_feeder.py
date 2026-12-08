#!/usr/bin/env python3
"""
APEX Chrome Debugging -> Google Apps Script 30s Live Feeder
===========================================================
- Connects to running Chrome via Chrome DevTools Protocol (DevToolsActivePort / --port).
- Executes live NSE v3 API fetches inside your authenticated nseindia.in Chrome tab.
- Automatically turns ON and OFF precisely using:
    1. IST Market Clock (09:08 pre-open arm -> 09:15:00 ON -> 15:30:30 EOD + auto-OFF)
    2. Official NSE Trading Holiday Master (/api/holiday-master?type=trading -> FO segment)
    3. Live NSE /api/marketStatus verification (detects special sessions & unexpected halts)
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone, date
from pathlib import Path

try:
    import websocket  # websocket-client
except ImportError:
    print("Missing 'websocket-client'. Install with: pip install websocket-client")
    sys.exit(1)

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

    def call(self, method: str, params: dict | None = None, session_id: str | None = None) -> dict:
        self.msg_id += 1
        req_id = self.msg_id
        payload = {"id": req_id, "method": method, "params": params or {}}
        if session_id:
            payload["sessionId"] = session_id
        self.ws.send(json.dumps(payload))

        deadline = time.time() + 25.0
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
        except Exception:
            pass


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
    except Exception:
        pass

    raise FileNotFoundError(
        f"Chrome DevToolsActivePort not found at {DEFAULT_DEVTOOLS_FILE} and port 9222 unreachable.\n"
        "Open chrome://inspect/#remote-debugging in Chrome and enable Remote Debugging."
    )


def now_ist() -> datetime:
    return datetime.now(IST)


def parse_nse_holiday_date(s: str) -> date | None:
    try:
        return datetime.strptime(s.strip(), "%d-%b-%Y").date()
    except Exception:
        return None


def load_holidays(cdp: CdpClient, force_refresh: bool = False) -> dict[date, str]:
    today = now_ist().date()
    cached = {}
    if HOLIDAY_CACHE_FILE.exists() and not force_refresh:
        try:
            raw = json.loads(HOLIDAY_CACHE_FILE.read_text(encoding="utf-8"))
            if raw.get("fetched_date") == today.isoformat():
                for d_iso, desc in raw.get("fo_holidays", {}).items():
                    cached[date.fromisoformat(d_iso)] = desc
                return cached
        except Exception:
            pass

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
        HOLIDAY_CACHE_FILE.write_text(
            json.dumps({"fetched_date": today.isoformat(), "fo_holidays": out_map}, indent=2),
            encoding="utf-8",
        )
        print(f"[CALENDAR] Synced {len(cached)} official NSE FO holidays from /api/holiday-master.")
    except Exception as err:
        print(f"[CALENDAR] Holiday fetch warning: {err}")
        if HOLIDAY_CACHE_FILE.exists():
            try:
                raw = json.loads(HOLIDAY_CACHE_FILE.read_text(encoding="utf-8"))
                for d_iso, desc in raw.get("fo_holidays", {}).items():
                    cached[date.fromisoformat(d_iso)] = desc
            except Exception:
                pass
    return cached


def next_holiday_label(holidays: dict[date, str], today: date) -> str:
    future = sorted((d, desc) for d, desc in holidays.items() if d >= today)
    if not future:
        return "None listed"
    d, desc = future[0]
    return f"{d.strftime('%d-%b-%Y')} ({desc})"


def next_trading_open_dt(holidays: dict[date, str], from_dt: datetime) -> datetime:
    cand_date = from_dt.date()
    # If already past 09:15 today, start searching from tomorrow
    if (from_dt.hour, from_dt.minute) >= (15, 31) or cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    while cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    return datetime(cand_date.year, cand_date.month, cand_date.day, 9, 8, 0, tzinfo=IST)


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
            return mstat.lower() == "open", msg
    except Exception:
        pass
    return False, "Unknown"


def build_nse_fetch_js(symbol: str, asset_type: str, expiry_mode: str, scan_symbols: list[str]) -> str:
    fut_idx = FUT_INDEX_MAP.get(symbol, "")
    cfg_json = json.dumps({
        "symbol": symbol,
        "assetType": asset_type,
        "expiryMode": expiry_mode,
        "futIdx": fut_idx,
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

  const tasks = [
    fetchJson(ocUrl),
    fetchJson('/api/allIndices').catch(() => null),
    fetchJson('/api/marketStatus').catch(() => null),
    cfg.futIdx ? fetchJson('/api/liveEquity-derivatives?index=' + encodeURIComponent(cfg.futIdx)).catch(() => null) : Promise.resolve(null),
  ];

  const [rawOc, rawIndices, marketStatus, futures] = await Promise.all(tasks);

  const spot = Number((rawOc && rawOc.records && rawOc.records.underlyingValue) || 0);
  const fRows = (rawOc && rawOc.filtered && rawOc.filtered.data) || (rawOc && rawOc.records && rawOc.records.data) || [];
  let trimmedRows = fRows;
  if (fRows.length > 50 && spot > 0) {{
    const sorted = fRows.slice().sort((a, b) => Number(a.strikePrice) - Number(b.strikePrice));
    let bestI = 0, bestD = Infinity;
    sorted.forEach((r, idx) => {{
      const d = Math.abs(Number(r.strikePrice) - spot);
      if (d < bestD) {{ bestD = d; bestI = idx; }}
    }});
    trimmedRows = sorted.slice(Math.max(0, bestI - 22), Math.min(sorted.length, bestI + 23));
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
      data: trimmedRows,
    }},
  }};

  const keepIdx = new Set(['NIFTY 50', 'NIFTY BANK', 'NIFTY FIN SERVICE', 'NIFTY FINANCIAL SERVICES', 'NIFTY MIDCAP SELECT', 'NIFTY NEXT 50', 'INDIA VIX']);
  const allIndices = rawIndices ? {{
    advances: rawIndices.advances,
    declines: rawIndices.declines,
    unchanged: rawIndices.unchanged,
    data: (rawIndices.data || []).filter((r) => keepIdx.has(String(r.index || r.indexSymbol || '').toUpperCase())),
  }} : null;

  const scanSummaries = [];
  const lotMap = {{ NIFTY: 65, BANKNIFTY: 30, FINNIFTY: 65, MIDCPNIFTY: 120, NIFTYNXT50: 25 }};
  for (const sym of cfg.scanSymbols) {{
    try {{
      const ci = await fetchJson('/api/option-chain-contract-info?symbol=' + encodeURIComponent(sym));
      const ex = (ci.expiryDates || [])[0];
      if (!ex) continue;
      const oc = await fetchJson('/api/option-chain-v3?type=Indices&symbol=' + encodeURIComponent(sym) + '&expiry=' + encodeURIComponent(ex));
      const ceTot = (oc.filtered && oc.filtered.CE && oc.filtered.CE.totOI) || 0;
      const peTot = (oc.filtered && oc.filtered.PE && oc.filtered.PE.totOI) || 0;
      const pcrOi = ceTot > 0 ? peTot / ceTot : 0;
      const sSpot = Number((oc.records && oc.records.underlyingValue) || 0);
      const lotSz = lotMap[sym] || 50;
      const expParts = String(ex).split('-');
      const months = {{ jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 }};
      let yrs = 1 / 365;
      if (expParts.length === 3) {{
        const expUtc = Date.UTC(parseInt(expParts[2], 10), months[expParts[1].toLowerCase()] || 0, parseInt(expParts[0], 10), 15, 30, 0) - 5.5 * 3600000;
        yrs = Math.max(5, (expUtc - Date.now()) / 60000) / (365 * 24 * 60);
      }}
      let ceChg = 0, peChg = 0, netGex = 0;
      ((oc.filtered && oc.filtered.data) || []).forEach((r) => {{
        const k = Number(r.strikePrice || 0);
        const calcG = (leg) => {{
          const iv = Number((leg && leg.impliedVolatility) || 14) / 100;
          if (!sSpot || !k || iv <= 0.005) return 0;
          const st = Math.sqrt(yrs);
          const d1 = (Math.log(sSpot / k) + 0.5 * iv * iv * yrs) / (iv * st);
          return Math.exp(-0.5 * d1 * d1) / (Math.sqrt(2 * Math.PI) * sSpot * iv * st);
        }};
        if (r.CE) {{
          ceChg += Number(r.CE.changeinOpenInterest || 0);
          netGex += (Number(r.CE.openInterest || 0) * lotSz * calcG(r.CE) * sSpot * sSpot * 0.01) / 1e7;
        }}
        if (r.PE) {{
          peChg += Number(r.PE.changeinOpenInterest || 0);
          netGex -= (Number(r.PE.openInterest || 0) * lotSz * calcG(r.PE) * sSpot * sSpot * 0.01) / 1e7;
        }}
      }});
      const bias = peChg > ceChg * 1.15 ? 'BULLISH (PE WRITERS)' : ceChg > peChg * 1.15 ? 'BEARISH (CE WRITERS)' : 'BALANCED';
      scanSummaries.push({{ symbol: sym, pcrOi: pcrOi, netGex: netGex, verdict: bias }});
    }} catch (e) {{}}
  }}

  return {{
    symbol: cfg.symbol,
    assetType: cfg.assetType,
    expiry: expiry,
    contractInfo: contractInfo,
    optionChain: optionChain,
    allIndices: allIndices,
    marketStatus: marketStatus,
    futures: futures,
    scanSummaries: scanSummaries,
  }};
}})()
"""


def http_json(url: str, data: dict | None = None, timeout: float = 35.0, retries: int = 3) -> dict:
    body = json.dumps(data).encode("utf-8") if data is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    last_err: Exception | None = None
    for attempt in range(retries):
        req = urllib.request.Request(url, data=body, headers=headers, method="POST" if data is not None else "GET")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as err:
            last_err = err
            if attempt + 1 < retries:
                time.sleep(2.0 * (attempt + 1))
    assert last_err is not None
    raise last_err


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
                "scheduleText": "09:15-15:30 IST (Auto Holiday)",
            },
            timeout=20,
        )
        return bool(res.get("ok", True))
    except Exception as err:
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


def connect_cdp(port_override: int | None) -> CdpClient:
    while True:
        try:
            ws_url = discover_chrome_ws(port_override)
            print(f"[CDP] Connecting to Chrome: {ws_url}")
            cdp = CdpClient(ws_url)
            cdp.attach_nse_page()
            print("[CDP] Attached to https://www.nseindia.in/option-chain tab!")
            return cdp
        except Exception as conn_err:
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

    cdp = connect_cdp(args.port or None)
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
            in_regular_hours = (9, 15, 0) <= hhmmss <= (15, 30, 30)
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

            if not should_stream:
                # Handle EOD final close snapshot once right after 15:30:30 IST
                if not is_weekend and not holiday_desc and (15, 30, 31) <= hhmmss <= (15, 33, 0) and eod_final_sent_day != today:
                    print(f"[{now.strftime('%H:%M:%S')} IST] Capturing final EOD closing snapshot before auto-OFF...")
                    eod_final_sent_day = today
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
                        state_key = f"CLOSED:{today}:{(hhmmss >= (15, 30, 31))}"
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
            cycle_start = time.time()
            now_str = now.strftime("%H:%M:%S")
            try:
                sep = "&" if "?" in webapp_url else "?"
                sheet_cfg = http_json(f"{webapp_url}{sep}action=config&token={urllib.parse.quote(token)}", timeout=15)
                symbol = sheet_cfg.get("symbol", "NIFTY")
                asset_type = sheet_cfg.get("assetType", "Indices")
                expiry_mode = sheet_cfg.get("expiryMode", "AUTO_NEAREST")
                scan_symbols = sheet_cfg.get("scanSymbols", ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"])
                if not args.interval and sheet_cfg.get("intervalSec"):
                    interval = max(10, int(sheet_cfg["intervalSec"]))

                js = build_nse_fetch_js(symbol, asset_type, expiry_mode, scan_symbols)
                try:
                    bundle = cdp.eval_async(js)
                except Exception as cdp_err:
                    err_txt = str(cdp_err)
                    if "Browser JS exception" in err_txt:
                        raise RuntimeError(f"NSE page JS/API error (CDP kept alive): {err_txt}") from cdp_err
                    if "Execution context was destroyed" in err_txt or "Cannot find context" in err_txt:
                        cdp.session_id = None
                        cdp.attach_nse_page()
                        bundle = cdp.eval_async(js)
                    else:
                        raise CdpTransportError(err_txt) from cdp_err

                bundle["token"] = token
                bundle["source"] = "CHROME-CDP-30s"
                bundle["nextHoliday"] = nex_hol
                bundle["scheduleText"] = "09:15-15:30 IST (Auto Holiday)"

                res = http_json(webapp_url, data=bundle, timeout=40)
                if res.get("ok"):
                    print(
                        f"[{now_str} IST] Cycle #{res.get('cycle')} | {res.get('symbol')} {res.get('expiry')} "
                        f"| Spot={res.get('spot')} | CE={res.get('ceScore')} PE={res.get('peScore')} "
                        f"| {res.get('verdict')} | GAS {res.get('latencyMs')}ms"
                    )
                else:
                    print(f"[{now_str} IST] GAS error (CDP kept alive): {res}")

            except CdpTransportError as cdp_conn_err:
                print(f"[{now_str} IST] CDP transport dropped ({cdp_conn_err}); reconnecting...")
                try:
                    cdp.close()
                except Exception:
                    pass
                cdp = connect_cdp(args.port or None)
            except Exception as err:
                print(f"[{now_str} IST] Cycle warning (CDP kept alive): {err}")

            if args.once:
                break

            elapsed = time.time() - cycle_start
            time.sleep(max(2.0, interval - elapsed))
    except KeyboardInterrupt:
        print("\nStopped by user.")
    finally:
        cdp.close()


if __name__ == "__main__":
    main()
