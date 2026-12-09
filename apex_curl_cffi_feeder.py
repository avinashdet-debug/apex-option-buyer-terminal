#!/usr/bin/env python3
"""
APEX NSE Live Feeder & Cloud Relay (Pure curl_cffi — Zero Chrome Required)
==========================================================================
Runs completely headless with Chrome TLS/JA3/HTTP2 impersonation (curl_cffi):
  - No local Chrome window, no DevTools port, no "Allow remote debugging?" prompts.
  - Supports TWO zero-Chrome modes:
      1) Autonomous Push Mode (default): pushes 30s live snapshots directly to Apps
         Script Web App doPost(e), ideal on an always-on Cloud VM / VPS / Docker.
      2) Cloud HTTP Relay Mode (--server --port 8080): serves live JSON bundles at
         GET /bundle for Google Apps Script's own 1-minute cloud triggers.
  - Built-in IST Auto-Scheduler (09:08 arm -> 09:15:00 ON -> 15:30:30 EOD + OFF)
    with live /api/holiday-master (FO) & /api/marketStatus special-session support.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:
    from curl_cffi import requests as cf_requests
except ImportError:
    print("Missing 'curl_cffi'. Install with: pip install curl_cffi")
    sys.exit(1)

IST = timezone(timedelta(hours=5, minutes=30))
CONFIG_FILE = Path(__file__).with_name("bridge_config.json")
HOLIDAY_CACHE_FILE = Path(__file__).with_name("nse_holidays_cache.json")

FUT_INDEX_MAP = {
    "NIFTY": "nse50_fut",
    "BANKNIFTY": "nifty_bank_fut",
    "FINNIFTY": "finnifty_fut",
    "MIDCPNIFTY": "niftymidcap_fut",
    "NIFTYNXT50": "niftynxt50_fut",
}

LOT_MAP = {
    "NIFTY": 65,
    "BANKNIFTY": 30,
    "FINNIFTY": 65,
    "MIDCPNIFTY": 120,
    "NIFTYNXT50": 25,
}

KEEP_INDICES = {
    "NIFTY 50",
    "NIFTY BANK",
    "NIFTY FIN SERVICE",
    "NIFTY FINANCIAL SERVICES",
    "NIFTY MIDCAP SELECT",
    "NIFTY NEXT 50",
    "INDIA VIX",
}

MONTH_MAP = {
    "jan": 1, "feb": 2, "mar": 3, "apr": 4, "may": 5, "jun": 6,
    "jul": 7, "aug": 8, "sep": 9, "oct": 10, "nov": 11, "dec": 12,
}


def now_ist() -> datetime:
    return datetime.now(IST)


def parse_nse_holiday_date(s: str) -> date | None:
    try:
        return datetime.strptime(s.strip(), "%d-%b-%Y").date()
    except Exception:
        return None


def http_json(url: str, data: dict | None = None, timeout: float = 35.0, retries: int = 3) -> dict:
    body = json.dumps(data, ensure_ascii=True).encode("utf-8") if data is not None else None
    headers = {"Content-Type": "application/json; charset=utf-8"} if data is not None else {}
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


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _bsm_price(side: str, s: float, k: float, t: float, sigma: float) -> float:
    st = math.sqrt(t)
    d1 = (math.log(s / k) + 0.5 * sigma * sigma * t) / (sigma * st)
    d2 = d1 - sigma * st
    return s * _norm_cdf(d1) - k * _norm_cdf(d2) if side == "CE" else k * _norm_cdf(-d2) - s * _norm_cdf(-d1)


def _solve_atm_iv(side: str, px: float, s: float, k: float, t: float, fallback: float = 0.14) -> float:
    if px <= 0 or s <= 0 or k <= 0 or t <= 0:
        return fallback
    intrinsic = max(0.0, s - k) if side == "CE" else max(0.0, k - s)
    if px <= intrinsic + 0.3:
        return fallback
    lo, hi = 0.02, 2.0
    if px < _bsm_price(side, s, k, t, lo) or px > _bsm_price(side, s, k, t, hi):
        return fallback
    for _ in range(14):
        mid = 0.5 * (lo + hi)
        if _bsm_price(side, s, k, t, mid) < px:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


class NseCurlClient:
    """Headless Chrome-impersonating NSE session backed by curl_cffi."""

    def __init__(self, impersonate: str = "chrome", proxy_url: str = ""):
        self.impersonate = impersonate
        self.proxy_url = (proxy_url or "").strip()
        self.lock = threading.Lock()
        self.session = self._new_session()
        self.warmed_at = 0.0

    def _new_session(self):
        kwargs = {"impersonate": self.impersonate}
        if self.proxy_url:
            kwargs["proxies"] = {"http": self.proxy_url, "https": self.proxy_url}
        sess = cf_requests.Session(**kwargs)
        sess.headers.update({
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "en-IN,en-GB;q=0.9,en-US;q=0.8,en;q=0.7",
            "Referer": "https://www.nseindia.in/option-chain",
            "Origin": "https://www.nseindia.in",
        })
        return sess

    def warm(self, force: bool = False):
        if not force and self.warmed_at > 0 and (time.time() - self.warmed_at) < 900 and self.session.cookies:
            return
        candidates = [self.impersonate] + [p for p in ("chrome", "chrome131", "chrome124", "safari") if p != self.impersonate]
        last_status = 0
        for profile in candidates:
            try:
                if profile != self.impersonate:
                    self.impersonate = profile
                    self.reset()
                resp = self.session.get(
                    "https://www.nseindia.in/option-chain",
                    headers={"Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"},
                    timeout=20,
                )
                last_status = resp.status_code
                if resp.status_code == 200:
                    self.warmed_at = time.time()
                    return
            except Exception as err:
                last_status = str(err)
        raise RuntimeError(f"NSE warmup failed across profiles (last={last_status})")

    def reset(self):
        try:
            self.session.close()
        except Exception:
            pass
        self.session = self._new_session()
        self.warmed_at = 0.0

    def get_json(self, path_or_url: str, timeout: float = 15.0) -> dict:
        url = path_or_url if path_or_url.startswith("http") else f"https://www.nseindia.in{path_or_url}"
        with self.lock:
            self.warm()
            resp = self.session.get(url, timeout=timeout)
            if resp.status_code in (401, 403):
                self.reset()
                self.warm(force=True)
                resp = self.session.get(url, timeout=timeout)
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code} on {url}")
            return resp.json()

    def load_holidays(self, force_refresh: bool = False) -> dict[date, str]:
        today = now_ist().date()
        cached: dict[date, str] = {}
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
            data = self.get_json("/api/holiday-master?type=trading", timeout=15.0)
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
            print(f"[CALENDAR] Synced {len(cached)} official NSE FO holidays via curl_cffi.")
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

    def check_live_market_status(self) -> tuple[bool, str]:
        try:
            st = self.get_json("/api/marketStatus", timeout=12.0)
            states = (st or {}).get("marketState") or []
            cm = next((m for m in states if "capital" in str(m.get("market", "")).lower()), states[0] if states else None)
            if cm:
                mstat = str(cm.get("marketStatus", "")).strip()
                msg = str(cm.get("marketStatusMessage", mstat)).strip()
                return mstat.lower() == "open", msg
        except Exception:
            pass
        return False, "Unknown"

    def fetch_bundle(
        self,
        symbol: str = "NIFTY",
        asset_type: str = "Indices",
        expiry_mode: str = "AUTO_NEAREST",
        scan_symbols: list[str] | None = None,
    ) -> dict:
        sym = symbol.strip().upper() or "NIFTY"
        scan_list = [s.strip().upper() for s in (scan_symbols or ["NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY"]) if s.strip().upper() != sym][:3]

        contract_info = self.get_json(f"/api/option-chain-contract-info?symbol={urllib.parse.quote(sym)}")
        expiries = contract_info.get("expiryDates") or []
        expiry = expiries[0] if expiries else ""
        if expiry_mode and expiry_mode != "AUTO_NEAREST" and expiry_mode in expiries:
            expiry = expiry_mode
        if not expiry:
            raise RuntimeError(f"No expiryDates found for {sym}")

        oc_url = (
            f"/api/option-chain-v3?type={urllib.parse.quote(asset_type)}"
            f"&symbol={urllib.parse.quote(sym)}&expiry={urllib.parse.quote(expiry)}"
        )
        raw_oc = self.get_json(oc_url)

        try:
            raw_indices = self.get_json("/api/allIndices")
        except Exception:
            raw_indices = None

        try:
            market_status = self.get_json("/api/marketStatus")
        except Exception:
            market_status = None

        fut_idx = FUT_INDEX_MAP.get(sym, "")
        futures = None
        if fut_idx:
            try:
                futures = self.get_json(f"/api/liveEquity-derivatives?index={urllib.parse.quote(fut_idx)}")
            except Exception:
                futures = None

        spot = float((raw_oc.get("records") or {}).get("underlyingValue") or 0)
        f_rows = (raw_oc.get("filtered") or {}).get("data") or (raw_oc.get("records") or {}).get("data") or []
        trimmed_rows = f_rows
        if len(f_rows) > 50 and spot > 0:
            sorted_rows = sorted(f_rows, key=lambda r: float(r.get("strikePrice") or 0))
            best_i = min(range(len(sorted_rows)), key=lambda i: abs(float(sorted_rows[i].get("strikePrice") or 0) - spot))
            trimmed_rows = sorted_rows[max(0, best_i - 22) : min(len(sorted_rows), best_i + 23)]

        option_chain = {
            "records": {
                "timestamp": (raw_oc.get("records") or {}).get("timestamp"),
                "underlyingValue": spot,
                "expiryDates": (raw_oc.get("records") or {}).get("expiryDates") or [],
            },
            "filtered": {
                "CE": (raw_oc.get("filtered") or {}).get("CE"),
                "PE": (raw_oc.get("filtered") or {}).get("PE"),
                "data": trimmed_rows,
            },
        }

        all_indices = None
        if raw_indices:
            all_indices = {
                "advances": raw_indices.get("advances"),
                "declines": raw_indices.get("declines"),
                "unchanged": raw_indices.get("unchanged"),
                "data": [
                    r for r in (raw_indices.get("data") or [])
                    if str(r.get("index") or r.get("indexSymbol") or "").upper() in KEEP_INDICES
                ],
            }

        scan_summaries = []
        now_dt = now_ist()
        for scan_sym in scan_list:
            try:
                ci = self.get_json(f"/api/option-chain-contract-info?symbol={urllib.parse.quote(scan_sym)}")
                ex = (ci.get("expiryDates") or [None])[0]
                if not ex:
                    continue
                oc = self.get_json(f"/api/option-chain-v3?type=Indices&symbol={urllib.parse.quote(scan_sym)}&expiry={urllib.parse.quote(ex)}")
                ce_tot = ((oc.get("filtered") or {}).get("CE") or {}).get("totOI") or 0
                pe_tot = ((oc.get("filtered") or {}).get("PE") or {}).get("totOI") or 0
                pcr_oi = pe_tot / ce_tot if ce_tot > 0 else 0
                s_spot = float((oc.get("records") or {}).get("underlyingValue") or 0)
                lot_sz = LOT_MAP.get(scan_sym, 50)

                yrs = 1.0 / 365.0
                parts = str(ex).split("-")
                if len(parts) == 3:
                    m_num = MONTH_MAP.get(parts[1].lower(), 1)
                    exp_dt = datetime(int(parts[2]), m_num, int(parts[0]), 15, 30, 0, tzinfo=IST)
                    mins = max(5.0, (exp_dt - now_dt).total_seconds() / 60.0)
                    yrs = mins / (365.0 * 24.0 * 60.0)

                rows_s = (oc.get("filtered") or {}).get("data") or []
                atm_row = min(rows_s, key=lambda r: abs(float(r.get("strikePrice") or 0) - s_spot)) if (rows_s and s_spot > 0) else {}
                atm_k = float(atm_row.get("strikePrice") or s_spot or 0)
                atm_ce = atm_row.get("CE") or {}
                atm_pe = atm_row.get("PE") or {}
                c_lp, p_lp = float(atm_ce.get("lastPrice") or 0), float(atm_pe.get("lastPrice") or 0)
                s_eff = (atm_k + c_lp - p_lp) if (c_lp > 0 and p_lp > 0) else s_spot
                atm_iv = _solve_atm_iv("CE", c_lp, s_eff, atm_k, yrs, fallback=max(float(atm_ce.get("impliedVolatility") or 14) / 100.0, 0.10))

                ce_chg, pe_chg, net_gex = 0.0, 0.0, 0.0
                sqrt_t = math.sqrt(yrs)
                for row in rows_s:
                    k = float(row.get("strikePrice") or 0)
                    if not (s_eff > 0 and k > 0 and abs(k - s_eff) / s_eff <= 0.035):
                        continue
                    d1 = (math.log(s_eff / k) + 0.5 * atm_iv * atm_iv * yrs) / (atm_iv * sqrt_t)
                    gamma = math.exp(-0.5 * d1 * d1) / (math.sqrt(2.0 * math.pi) * s_eff * atm_iv * sqrt_t)
                    if row.get("CE"):
                        ce_chg += float(row["CE"].get("changeinOpenInterest") or 0)
                        net_gex += (float(row["CE"].get("openInterest") or 0) * lot_sz * gamma * s_eff * s_eff * 0.01) / 1e7
                    if row.get("PE"):
                        pe_chg += float(row["PE"].get("changeinOpenInterest") or 0)
                        net_gex -= (float(row["PE"].get("openInterest") or 0) * lot_sz * gamma * s_eff * s_eff * 0.01) / 1e7

                bias = "BULLISH (PE WRITERS)" if pe_chg > ce_chg * 1.15 else "BEARISH (CE WRITERS)" if ce_chg > pe_chg * 1.15 else "BALANCED"
                scan_summaries.append({"symbol": scan_sym, "pcrOi": pcr_oi, "netGex": net_gex, "verdict": bias})
            except Exception:
                pass

        return {
            "symbol": sym,
            "assetType": asset_type,
            "expiry": expiry,
            "contractInfo": contract_info,
            "optionChain": option_chain,
            "allIndices": all_indices,
            "marketStatus": market_status,
            "futures": futures,
            "scanSummaries": scan_summaries,
        }


def next_holiday_label(holidays: dict[date, str], today: date) -> str:
    future = sorted((d, desc) for d, desc in holidays.items() if d >= today)
    if not future:
        return "None listed"
    d, desc = future[0]
    return f"{d.strftime('%d-%b-%Y')} ({desc})"


def next_trading_open_dt(holidays: dict[date, str], from_dt: datetime) -> datetime:
    cand_date = from_dt.date()
    if (from_dt.hour, from_dt.minute) >= (15, 31) or cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    while cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    return datetime(cand_date.year, cand_date.month, cand_date.day, 9, 8, 0, tzinfo=IST)


def send_heartbeat(webapp_url: str, token: str, status_label: str, banner_title: str, message: str, next_holiday: str) -> bool:
    try:
        res = http_json(
            webapp_url,
            data={
                "token": token,
                "action": "status_heartbeat",
                "source": "CURL-CFFI-CLOUD",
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


def load_config(args) -> dict:
    cfg = {}
    if CONFIG_FILE.exists():
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
    if getattr(args, "url", None):
        cfg["webapp_url"] = args.url.strip()
    if getattr(args, "token", None):
        cfg["token"] = args.token.strip()
    if getattr(args, "interval", 0):
        cfg["interval"] = args.interval
    cfg["webapp_url"] = str(os.environ.get("APEX_WEBAPP_URL", cfg.get("webapp_url", ""))).lstrip("\ufeff").strip()
    cfg["token"] = str(os.environ.get("APEX_TOKEN", cfg.get("token", ""))).lstrip("\ufeff").strip()
    cfg.setdefault("interval", int(os.environ.get("APEX_INTERVAL", "30")))
    return cfg


def serve_relay(nse: NseCurlClient, token: str, host: str, port: int):
    """Lightweight HTTP Relay Server for Google Apps Script Cloud Triggers."""

    class RelayHandler(BaseHTTPRequestHandler):
        def _send_json(self, code: int, payload: dict):
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            if parsed.path in ("/", "/health"):
                self._send_json(200, {"ok": True, "engine": "curl_cffi", "tsIst": now_ist().strftime("%d-%b-%Y %H:%M:%S")})
                return
            if parsed.path == "/bundle":
                req_tok = (qs.get("token") or [""])[0]
                if token and req_tok != token:
                    self._send_json(403, {"ok": False, "error": "Invalid token"})
                    return
                try:
                    sym = (qs.get("symbol") or ["NIFTY"])[0]
                    asset_type = (qs.get("assetType") or ["Indices"])[0]
                    expiry_mode = (qs.get("expiryMode") or ["AUTO_NEAREST"])[0]
                    scan_raw = (qs.get("scan") or ["NIFTY,BANKNIFTY,FINNIFTY,MIDCPNIFTY"])[0]
                    scan_syms = [s.strip() for s in scan_raw.split(",") if s.strip()]
                    holidays = nse.load_holidays()
                    bundle = nse.fetch_bundle(sym, asset_type, expiry_mode, scan_syms)
                    bundle["ok"] = True
                    bundle["nextHoliday"] = next_holiday_label(holidays, now_ist().date())
                    bundle["scheduleText"] = "09:15-15:30 IST (Auto Holiday)"
                    self._send_json(200, bundle)
                except Exception as err:
                    self._send_json(502, {"ok": False, "error": str(err)})
                return
            self._send_json(404, {"ok": False, "error": "Not found"})

        def log_message(self, fmt, *args):
            print(f"[RELAY {now_ist().strftime('%H:%M:%S IST')}] " + (fmt % args))

    srv = ThreadingHTTPServer((host, port), RelayHandler)
    print(f"[curl_cffi Relay] Listening on http://{host}:{port}/bundle (Zero Chrome needed!)")
    srv.serve_forever()


def parse_until_ist(until_str: str) -> tuple[int, int] | None:
    if not until_str:
        return None
    parts = until_str.strip().split(":")
    if len(parts) < 2:
        return None
    return int(parts[0]), int(parts[1])


def run_push_loop(nse: NseCurlClient, cfg: dict, args):
    webapp_url = cfg["webapp_url"]
    token = cfg["token"]
    interval = max(10, int(cfg.get("interval", 30)))
    until_hm = parse_until_ist(getattr(args, "until_ist", "") or "")
    max_minutes = int(getattr(args, "max_minutes", 0) or 0)
    started_mono = time.monotonic()
    exit_when_closed = bool(getattr(args, "exit_when_closed", False))
    if not webapp_url or not token:
        raise RuntimeError("Missing webapp_url or token (set in bridge_config.json or APEX_WEBAPP_URL/APEX_TOKEN env vars).")

    holidays = nse.load_holidays()
    last_holiday_sync_day = now_ist().date()
    eod_final_sent_day: date | None = None
    last_heartbeat_state = ""

    while True:
        now = now_ist()
        today = now.date()
        if max_minutes > 0 and (time.monotonic() - started_mono) >= max_minutes * 60:
            print(f"[{now.strftime('%H:%M:%S')} IST] Reached --max-minutes {max_minutes}; exiting cleanly.")
            break
        if until_hm and (now.hour, now.minute) >= until_hm:
            print(f"[{now.strftime('%H:%M:%S')} IST] Reached --until-ist {until_hm[0]:02d}:{until_hm[1]:02d}; exiting cleanly.")
            break

        if today != last_holiday_sync_day and (now.hour, now.minute) >= (8, 50):
            holidays = nse.load_holidays(force_refresh=True)
            last_holiday_sync_day = today

        nex_hol = next_holiday_label(holidays, today)
        hhmmss = (now.hour, now.minute, now.second)
        is_weekend = today.weekday() >= 5
        holiday_desc = holidays.get(today)
        in_regular_hours = (9, 15, 0) <= hhmmss <= (15, 30, 30)
        in_preopen_arm = (9, 0, 0) <= hhmmss < (9, 15, 0)

        should_stream = args.force or args.once
        if not should_stream:
            if not is_weekend and not holiday_desc and in_regular_hours:
                should_stream = True
            elif (is_weekend or holiday_desc) and (9, 15, 0) <= hhmmss <= (20, 30, 0):
                is_open, mkt_msg = nse.check_live_market_status()
                if is_open:
                    print(f"[SCHEDULER] Special trading session detected ({mkt_msg}) — AUTO ON!")
                    should_stream = True

        if not should_stream:
            if not is_weekend and not holiday_desc and (15, 30, 31) <= hhmmss <= (15, 33, 0) and eod_final_sent_day != today:
                print(f"[{now.strftime('%H:%M:%S')} IST] Capturing final EOD closing snapshot before auto-OFF...")
                eod_final_sent_day = today
                should_stream = True
            else:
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

                if exit_when_closed and not in_preopen_arm:
                    print(f"[{now.strftime('%H:%M:%S')} IST] --exit-when-closed active outside trading window; stopping cleanly.")
                    break

                time.sleep(sleep_sec)
                continue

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

            bundle = nse.fetch_bundle(symbol, asset_type, expiry_mode, scan_symbols)
            bundle["token"] = token
            bundle["source"] = "CURL-CFFI-30s"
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
                print(f"[{now_str} IST] GAS error: {res}")
                if args.once:
                    sys.exit(1)
        except Exception as err:
            print(f"[{now_str} IST] Cycle warning: {err}")
            if args.once:
                sys.exit(1)

        if args.once:
            break

        elapsed = time.time() - cycle_start
        time.sleep(max(2.0, interval - elapsed))


def main():
    parser = argparse.ArgumentParser(description="APEX Headless curl_cffi -> Google Sheets 30s Feeder & Cloud Relay")
    parser.add_argument("--url", help="Apps Script Web App /exec URL")
    parser.add_argument("--token", help="Bridge Secret Token")
    parser.add_argument("--interval", type=int, default=0, help="Refresh interval seconds (default 30)")
    parser.add_argument("--once", action="store_true", help="Push one snapshot and exit")
    parser.add_argument("--force", action="store_true", help="Stream even outside NSE market hours / holidays")
    parser.add_argument("--server", action="store_true", help="Run as HTTP Cloud Relay server (/bundle) instead of push loop")
    parser.add_argument("--host", default="0.0.0.0", help="Relay HTTP bind host (default 0.0.0.0)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")), help="Relay HTTP port (default $PORT or 8080)")
    parser.add_argument("--proxy", default=os.environ.get("APEX_PROXY_URL", ""), help="Optional HTTP/SOCKS proxy URL")
    parser.add_argument("--until-ist", default="", help="Stop cleanly at IST HH:MM (for 2-part GitHub Actions coverage)")
    parser.add_argument("--max-minutes", type=int, default=0, help="Graceful runtime limit in minutes")
    parser.add_argument("--exit-when-closed", action="store_true", help="Send standby heartbeat and exit if market closed/holiday")
    parser.add_argument("--smoke-test", action="store_true", help="Verify NSE curl_cffi live fetch without posting to Google Sheets")
    args = parser.parse_args()

    cfg = load_config(args)
    mode_env = os.environ.get("FEEDER_MODE", "").lower().strip()
    nse = NseCurlClient(impersonate=os.environ.get("CURL_IMPERSONATE", "chrome"), proxy_url=args.proxy)
    nse.warm(force=True)
    print(f"[curl_cffi] Warmed NSE Akamai session cleanly ({nse.impersonate}, {len(nse.session.cookies)} cookies, zero browser).")

    if args.smoke_test:
        b = nse.fetch_bundle("NIFTY", "Indices", "AUTO_NEAREST", ["NIFTY", "BANKNIFTY", "FINNIFTY"])
        hols = nse.load_holidays(force_refresh=True)
        oc = b["optionChain"]
        print(
            f"[SMOKE-TEST OK] Symbol={b['symbol']} Expiry={b['expiry']} Spot={oc['records']['underlyingValue']} "
            f"Rows={len(oc['filtered']['data'])} Scans={len(b['scanSummaries'])} Holidays={len(hols)}"
        )
        return

    if args.server or mode_env == "server":
        serve_relay(nse, cfg.get("token", ""), args.host, args.port)
    else:
        try:
            run_push_loop(nse, cfg, args)
        except KeyboardInterrupt:
            print("\nStopped by user.")


if __name__ == "__main__":
    main()
