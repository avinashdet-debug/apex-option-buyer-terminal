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
  - Built-in IST Auto-Scheduler (08:40 arm -> 09:15:00 ON -> 15:45:30 EOD + OFF)
    with live /api/holiday-master (FO) & /api/marketStatus special-session support.
"""

from __future__ import annotations

import argparse
import csv
import hmac
import io
import json
import logging
import math
import os
import re
import sys
import tempfile
import threading
import time
import urllib.parse
import zipfile
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from apex_bridge import http_json, push_snapshot, read_sheet_config

try:
    from curl_cffi import requests as cf_requests
except ImportError:
    print("Missing 'curl_cffi'. Install with: pip install curl_cffi")
    sys.exit(1)

# Recover from transport and upstream format failures. Programming errors should surface.
FEED_ERRORS = (OSError, RuntimeError, ValueError, TypeError, LookupError, AttributeError,
               ArithmeticError, csv.Error, zipfile.BadZipFile)
logger = logging.getLogger(__name__)
IST = timezone(timedelta(hours=5, minutes=30))
CONFIG_FILE = Path(__file__).with_name("bridge_config.json")
HOLIDAY_CACHE_FILE = Path(__file__).with_name("nse_holidays_cache.json")
SMART_MONEY_CACHE_FILE = Path(tempfile.gettempdir()) / "apex_smart_money_cache.json"
MKTLOTS_CACHE_FILE = Path(tempfile.gettempdir()) / "apex_mktlots_cache.json"
DAILY_META_CACHE_FILE = Path(tempfile.gettempdir()) / "apex_daily_meta_cache.json"

FUT_INDEX_MAP = {
    "NIFTY": "nse50_fut",
    "BANKNIFTY": "nifty_bank_fut",
    "FINNIFTY": "finnifty_fut",
    "MIDCPNIFTY": "niftymidcap_fut",
    "NIFTYNXT50": "niftynxt50_fut",
}

INDEX_NAME_MAP = {
    "NIFTY": "NIFTY 50",
    "BANKNIFTY": "NIFTY BANK",
    "FINNIFTY": "NIFTY FIN SERVICE",
    "MIDCPNIFTY": "NIFTY MIDCAP SELECT",
    "NIFTYNXT50": "NIFTY NEXT 50",
}

LOT_MAP = {
    "NIFTY": 65,
    "BANKNIFTY": 30,
    "FINNIFTY": 60,
    "MIDCPNIFTY": 120,
    "NIFTYNXT50": 25,
    "NIFTYFPI": 1100,
}

ARCHIVE_HOSTS = (
    "https://nsearchives.nseindia.in",
    "https://nsearchives.nseindia.com",
)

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


def exchange_datetime(value: str | None) -> datetime | None:
    if not isinstance(value, str):
        return None
    for fmt in ("%d-%b-%Y %H:%M:%S", "%d-%b-%Y %H:%M"):
        try:
            return datetime.strptime(value.strip(), fmt).replace(tzinfo=IST)
        except ValueError:
            continue
    return None


def capture_nse_quote(chain: dict, symbol: str, expiry: str, received_ms: int) -> dict:
    """Measure the original chain before calculating any strategy fields."""
    records = chain["records"]
    tick = datetime.strptime(records["timestamp"], "%d-%b-%Y %H:%M:%S").replace(tzinfo=IST)
    tick_ms = int(tick.timestamp()) * 1000
    spot = Decimal(str(records["underlyingValue"]))
    rows = (chain.get("filtered") or {}).get("data") or records.get("data") or []
    if not rows or spot <= 0:
        raise ValueError("NSE returned no spot or strikes")

    def distance(row):
        strike = Decimal(str(row["strikePrice"]))
        return abs(strike - spot), strike

    atm = min(rows, key=distance)
    expiry_num = datetime.strptime(expiry, "%d-%b-%Y").replace(tzinfo=IST).strftime("%d-%m-%Y")
    for side in ("CE", "PE"):
        leg = atm.get(side) or {}
        if (leg.get("underlying") != symbol or leg.get("expiryDate") not in (expiry, expiry_num)
                or leg.get("strikePrice") != atm["strikePrice"]):
            raise ValueError("Unmatched NSE ATM contract")
    call = Decimal(str(atm["CE"]["lastPrice"]))
    put = Decimal(str(atm["PE"]["lastPrice"]))
    if min(call, put) <= 0:
        raise ValueError("Missing NSE ATM premium")
    return {
        "symbol": symbol, "expiry": expiry, "timestamp": records["timestamp"],
        "receivedMs": received_ms, "ageMs": received_ms - tick_ms,
        "spot": float(spot), "strike": atm["strikePrice"], "call": float(call),
        "put": float(put), "total": float(call + put),
    }


def parse_nse_holiday_date(s: str) -> date | None:
    try:
        return datetime.strptime(s.strip(), "%d-%b-%Y").replace(tzinfo=IST).date()
    except ValueError:
        return None


def _num(val, default: float = 0.0) -> float:
    try:
        if val is None or val == "":
            return default
        return float(val)
    except (TypeError, ValueError):
        return default


def _strike_key(k) -> str:
    kv = _num(k, 0.0)
    return str(int(kv)) if kv.is_integer() else f"{kv:.2f}".rstrip("0").rstrip(".")


def _normalize_iv_pct(raw_val) -> float:
    """Convert NSE decimal IV-VWAP/TWAP (e.g. 0.1361) to percentage points (13.61)."""
    v = _num(raw_val, 0.0)
    if v <= 0:
        return 0.0
    return v * 100.0 if v < 2.5 else v


def _extract_option_greeks(raw_greeks: dict | None, target_strikes: set[str]) -> tuple[dict, dict]:
    """Extract exchange IV-VWAP & 2nd-order Greeks for the selected option expiry."""
    by_key: dict[str, dict] = {}
    rows = (raw_greeks or {}).get("data") or []
    spot = _num((raw_greeks or {}).get("underlyingValue"), 0.0)
    atm_diffs: list[float] = []
    atm_ce_iv, atm_ce_vwap, atm_pe_iv, atm_pe_vwap = 0.0, 0.0, 0.0, 0.0
    atm_ce_twap, atm_pe_twap = 0.0, 0.0
    atm_best_ce_dist, atm_best_pe_dist = float("inf"), float("inf")
    net_vanna, net_charm = 0.0, 0.0
    volga_vals: list[float] = []
    zomma_vals: list[float] = []

    for row in rows:
        k_val = _num(row.get("strikePrice"), 0.0)
        k_str = _strike_key(k_val)
        if target_strikes and k_str not in target_strikes:
            continue
        near_atm = spot > 0 and abs(k_val - spot) / spot <= 0.02

        for side in ("CE", "PE"):
            leg = row.get(side)
            if not isinstance(leg, dict):
                continue
            iv = _num(leg.get("ogdIv"), 0.0)
            iv_vwap = _normalize_iv_pct(leg.get("ogdIvVwap"))
            twap_iv = _normalize_iv_pct(leg.get("ogdTwapIv"))
            vanna = leg.get("ogdVanna")
            charm = leg.get("ogdCharm")
            zomma = leg.get("ogdZomma")
            volga = leg.get("ogdVolga")
            tgr = leg.get("ogdTgr")

            entry: dict[str, float] = {}
            if iv > 0:
                entry["iv"] = round(iv, 2)
            if iv_vwap > 0:
                entry["ivVwap"] = round(iv_vwap, 2)
            if twap_iv > 0:
                entry["twapIv"] = round(twap_iv, 2)
            if vanna is not None:
                entry["vanna"] = round(_num(vanna), 6)
            if charm is not None:
                entry["charm"] = round(_num(charm), 6)
            if zomma is not None:
                entry["zomma"] = round(_num(zomma), 6)
            if volga is not None:
                entry["volga"] = round(_num(volga), 6)
            if tgr is not None:
                entry["tgr"] = round(_num(tgr), 1)
            if entry:
                by_key[f"{k_str}_{side}"] = entry

            if near_atm:
                if vanna is not None:
                    net_vanna += _num(vanna) * (1.0 if side == "CE" else -1.0)
                if charm is not None:
                    net_charm += _num(charm) * (1.0 if side == "CE" else -1.0)
                if volga is not None:
                    volga_vals.append(_num(volga))
                if zomma is not None:
                    zomma_vals.append(_num(zomma))
                if iv > 0 and iv_vwap > 0:
                    atm_diffs.append(iv - iv_vwap)
                dist = abs(k_val - spot) if spot > 0 else 999999.0
                if side == "CE" and iv > 0 and dist < atm_best_ce_dist:
                    atm_best_ce_dist = dist
                    atm_ce_iv, atm_ce_vwap, atm_ce_twap = iv, iv_vwap, twap_iv
                elif side == "PE" and iv > 0 and dist < atm_best_pe_dist:
                    atm_best_pe_dist = dist
                    atm_pe_iv, atm_pe_vwap, atm_pe_twap = iv, iv_vwap, twap_iv

    avg_spread = (sum(atm_diffs) / len(atm_diffs)) if atm_diffs else 0.0
    summary = {
        "ts": str((raw_greeks or {}).get("timestamp") or ""),
        "atmCeIv": round(atm_ce_iv, 2),
        "atmCeIvVwap": round(atm_ce_vwap, 2),
        "atmPeIv": round(atm_pe_iv, 2),
        "atmPeIvVwap": round(atm_pe_vwap, 2),
        "atmCeTwapIv": round(atm_ce_twap, 2),
        "atmPeTwapIv": round(atm_pe_twap, 2),
        "ivVsVwap": round(avg_spread, 3),
        "netVanna": round(net_vanna, 5),
        "netCharm": round(net_charm, 5),
        "avgVolga": round(sum(volga_vals) / len(volga_vals), 5) if volga_vals else 0.0,
        "avgZomma": round(sum(zomma_vals) / len(zomma_vals), 5) if zomma_vals else 0.0,
    }
    return by_key, summary


def _extract_constituents(raw_mw: dict | None, index_label: str) -> dict | None:
    """Summarize constituent advances/declines and FFMC-weighted thrust."""
    payload = (raw_mw or {}).get("data")
    if not isinstance(payload, dict):
        return None
    items = payload.get("data") or []
    adu = payload.get("aduCount") or {}
    stocks = [
        r for r in items
        if isinstance(r, dict)
        and r.get("priority") != 1
        and str(r.get("symbol") or "").upper() != index_label.upper()
        and (r.get("series") is not None or r.get("ffmc"))
    ]
    if not stocks and not adu:
        return None

    sum_ffmc = 0.0
    sum_ffmc_chg = 0.0
    up_ffmc = 0.0
    calc_adv, calc_dec, calc_unch = 0, 0, 0
    drivers: list[tuple[float, dict]] = []

    for s in stocks:
        pchg = _num(s.get("pChange"), 0.0)
        ffmc = _num(s.get("ffmc"), 0.0)
        if pchg > 0:
            calc_adv += 1
        elif pchg < 0:
            calc_dec += 1
        else:
            calc_unch += 1
        if ffmc <= 0:
            continue
        w = ffmc
        sum_ffmc += w
        sum_ffmc_chg += w * pchg
        if pchg > 0:
            up_ffmc += w
        drivers.append((
            w * abs(pchg),
            {"sym": str(s.get("symbol") or ""), "pChg": round(pchg, 2), "w": w},
        ))

    drivers.sort(key=lambda x: x[0], reverse=True)
    top_drivers = [
        {
            "sym": d["sym"],
            "pChg": d["pChg"],
            "wtPct": round(100.0 * d["w"] / sum_ffmc, 1) if sum_ffmc > 0 else 0.0,
        }
        for _, d in drivers[:5]
    ]

    adv = int(adu.get("advances") if adu.get("advances") is not None else calc_adv)
    dec = int(adu.get("declines") if adu.get("declines") is not None else calc_dec)
    unch = int(adu.get("unchange") if adu.get("unchange") is not None else calc_unch)
    return {
        "index": index_label,
        "timestamp": str(payload.get("timestamp") or ""),
        "advances": adv,
        "declines": dec,
        "unchanged": unch,
        "ffmcUpPct": round(100.0 * up_ffmc / sum_ffmc, 1) if sum_ffmc > 0 else None,
        "ffmcWeightedChgPct": round(sum_ffmc_chg / sum_ffmc, 3) if sum_ffmc > 0 else 0.0,
        "topDrivers": top_drivers,
    }


def entry_index_range(chart: dict | None, quote: dict) -> dict | None:
    """Last index second known by chain receipt. Only a veto, never a scoring input."""
    if not chart or chart.get("identifier") != "NIFTY 50":
        return None
    end = quote["receivedMs"] + 19_800_000
    start = end - quote["ageMs"]
    last = None
    prices = []
    for p in reversed(chart.get("grapthData") or []):
        if not isinstance(p, (list, tuple)) or len(p) < 2 or (len(p) > 2 and p[2] != "NM"):
            continue
        stamp = int(p[0])
        if stamp < start or (last is not None and stamp < last):
            break
        if stamp <= end and p[1] and float(p[1]) > 0:
            last = stamp
            prices.append(float(p[1]))
    if not prices:
        return None
    return {"timestamp": datetime.fromtimestamp(last / 1000, timezone.utc).strftime("%d-%b-%Y %H:%M:%S"),
            "low": min(prices), "high": max(prices), "count": len(prices)}


def _extract_chart_metrics(raw_chart: dict | None, asof: datetime) -> dict | None:
    """NSE chart epochs encode the IST wall clock as UTC. Match the chain's session."""
    wall = asof.astimezone(IST).replace(tzinfo=timezone.utc)
    cutoff = int(wall.timestamp()) * 1000
    first_ts = int(wall.replace(hour=9, minute=15, second=0, microsecond=0).timestamp()) * 1000
    nm_pts = [
        (int(p[0]), float(p[1]))
        for p in (raw_chart or {}).get("grapthData") or []
        if isinstance(p, (list, tuple)) and len(p) >= 2 and p[1] and (len(p) < 3 or p[2] == "NM")
        and first_ts <= int(p[0]) <= cutoff
    ]
    if len(nm_pts) < 2 or cutoff - nm_pts[-1][0] > 180_000:
        return None
    # A single exchange second can contain many index prints. Retain its
    # observed range, never an average or a substituted option-chain spot.
    prices_at_tick = [price for ts, price in nm_pts if ts == cutoff and price > 0]
    sess_open = nm_pts[0][1] if nm_pts[0][0] - first_ts <= 60_000 else None
    last_ts, curr_px = nm_pts[-1]
    prices = [p[1] for p in nm_pts]
    sess_high = max(prices)
    sess_low = min(prices)

    orb_cutoff = first_ts + 900_000
    orb_prices = [p[1] for p in nm_pts if p[0] < orb_cutoff]
    orb_ready = sess_open is not None and last_ts >= orb_cutoff and bool(orb_prices)
    orb_high = max(orb_prices) if orb_prices else sess_high
    orb_low = min(orb_prices) if orb_prices else sess_low

    def _px_at_offset(ms_back: int) -> float | None:
        target = last_ts - ms_back
        best_px = nm_pts[0][1]
        best_diff = float("inf")
        for ts, px in nm_pts:
            diff = abs(ts - target)
            if diff < best_diff:
                best_diff = diff
                best_px = px
            elif ts > target:
                break
        return best_px if best_diff <= (5_000 if ms_back == 60_000 else 30_000) and target >= first_ts else None

    ref1, ref5, ref15 = _px_at_offset(60_000), _px_at_offset(300_000), _px_at_offset(900_000)

    def _window_er(ms_back: int) -> tuple[float, float, int]:
        cutoff = last_ts - ms_back
        bars: list[float] = []
        last_bar_ts = -1
        for ts, px in nm_pts:
            if ts < cutoff:
                continue
            if last_bar_ts < 0 or (ts - last_bar_ts) >= 30_000:
                bars.append(px)
                last_bar_ts = ts
        if not bars or bars[-1] != curr_px:
            bars.append(curr_px)
        if len(bars) < 2:
            return 1.0, 0.0, len(bars)
        path_len = sum(abs(bars[i] - bars[i - 1]) for i in range(1, len(bars)))
        net_move = abs(bars[-1] - bars[0])
        er = (net_move / path_len) if path_len > 0 else 1.0
        return er, path_len, len(bars)

    er15, path15, cnt15 = _window_er(900_000)
    er5, path5, _ = _window_er(300_000)
    spot_scale = (curr_px / 25000.0) if curr_px > 0 else 1.0
    min_chop_path = 28.0 * spot_scale
    return {
        "timestamp": datetime.fromtimestamp(last_ts / 1000, timezone.utc).strftime("%d-%b-%Y %H:%M:%S"),
        "index": raw_chart.get("identifier"),
        "tickRange": [min(prices_at_tick), max(prices_at_tick)] if prices_at_tick else None,
        "tickCount": len(prices_at_tick),
        "sessionOpen": round(sess_open, 2) if sess_open is not None else None,
        "sessionHigh": round(sess_high, 2),
        "sessionLow": round(sess_low, 2),
        "orbReady": orb_ready,
        "orb15High": round(orb_high, 2),
        "orb15Low": round(orb_low, 2),
        "dSpot1m": round(curr_px - ref1, 2) if ref1 is not None else None,
        "dSpot5m": round(curr_px - ref5, 2) if ref5 is not None else None,
        "dSpot15m": round(curr_px - ref15, 2) if ref15 is not None else None,
        "er15m": round(er15, 4),
        "path15m": round(path15, 2),
        "pts15m": cnt15,
        "er5m": round(er5, 4),
        "path5m": round(path5, 2),
        "isChoppy": cnt15 >= 6 and path15 >= min_chop_path and er15 < 0.28,
    }


def _extract_oi_spurts(
    raw_contracts: dict | None,
    raw_underlyings: dict | None,
    symbol: str,
    active_expiry: str = "",
) -> dict | None:
    """Summarize 4 OI-spurt quadrants (RR/SR/RS/SS) filtered to the active expiry."""
    groups = (raw_contracts or {}).get("data") or []
    sym_strikes: dict[str, dict] = {}
    quad_counts = {"RR": 0, "SR": 0, "RS": 0, "SS": 0}
    ce_bull_cnt, pe_bull_cnt = 0, 0
    highlights: list[str] = []
    exp_filter = active_expiry.strip().lower()

    for grp in groups:
        if not isinstance(grp, dict):
            continue
        for items in grp.values():
            if not isinstance(items, list):
                continue
            for item in items:
                if not isinstance(item, dict):
                    continue
                qtype = str(item.get("type") or "").upper()
                opt_raw = str(item.get("optionType") or "").strip().lower()
                if opt_raw.startswith("c"):
                    side = "CE"
                elif opt_raw.startswith("p"):
                    side = "PE"
                else:
                    continue
                if str(item.get("symbol") or "").upper() == symbol.upper():
                    item_exp = str(item.get("expiryDate") or "").strip().lower()
                    if exp_filter and item_exp != exp_filter:
                        continue
                    if qtype not in quad_counts:
                        continue
                    quad_counts[qtype] += 1
                    key = f"{_strike_key(item.get('strikePrice'))}_{side}"
                    sym_strikes[key] = {
                        "type": qtype,
                        "chgOi": int(_num(item.get("changeInOI"))),
                        "pChgOi": round(_num(item.get("pChangeInOI")), 1),
                        "pChg": round(_num(item.get("pChange")), 1),
                    }
                    if len(highlights) < 6:
                        highlights.append(f"{side}{_strike_key(item.get('strikePrice'))}:{qtype}")
                    if side == "CE" and qtype in ("RR", "SR") or side == "PE" and qtype in ("RS", "SS"):
                        ce_bull_cnt += 1
                    elif side == "PE" and qtype in ("RR", "SR") or side == "CE" and qtype in ("RS", "SS"):
                        pe_bull_cnt += 1

    und_info = None
    for u in (raw_underlyings or {}).get("data") or []:
        if isinstance(u, dict) and str(u.get("symbol") or "").upper() == symbol.upper():
            und_info = {
                "timestamp": (raw_underlyings or {}).get("timestamp"),
                "latestOI": int(_num(u.get("latestOI"))),
                "prevOI": int(_num(u.get("prevOI"))),
                "changeInOI": int(_num(u.get("changeInOI"))),
                "avgInOI": round(_num(u.get("avgInOI")), 2),
                "volume": int(_num(u.get("volume"))),
                "futValue": round(_num(u.get("futValue")), 1),
                "optValue": round(_num(u.get("optValue")), 1),
            }
            break

    if not sym_strikes and not und_info and sum(quad_counts.values()) == 0:
        return None
    return {
        "ts": str((raw_contracts or {}).get("timestamp") or ""),
        "quadCounts": quad_counts,
        "ceFlowCount": ce_bull_cnt,
        "peFlowCount": pe_bull_cnt,
        "highlights": highlights,
        "strikeTags": sym_strikes,
        "underlying": und_info,
    }


def _extract_gift_nifty(raw_gift: dict | None) -> dict | None:
    d = (raw_gift or {}).get("data")
    if not isinstance(d, dict):
        return None
    gn = d.get("giftNifty") or {}
    usd = d.get("usdInr") or {}
    if not gn and not usd:
        return None
    return {
        "lastprice": _num(gn.get("lastprice"), 0.0),
        "daychange": _num(gn.get("daychange"), 0.0),
        "perchange": _num(gn.get("perchange"), 0.0),
        "timestmp": str(gn.get("timestmp") or ""),
        "usdInr": str(usd.get("ltp") or ""),
    }


_INST_CLIENT_RE = re.compile(
    r"\b(FUND|MUTUAL|MF|FPI|FII|PENSION|RETIREMENT|INSURANCE|SOVEREIGN|AUTHORITY|"
    r"BLACKROCK|VANGUARD|FIDELITY|GOLDMAN|MORGAN|JPMORGAN|CITI|NOMURA|UBS|HSBC|BNP|"
    r"CLSA|MACQUARIE|BARCLAYS|DEUTSCHE|SOCIETE|GIC|TEMASEK|ADIA|NORGES|CPPIB|"
    r"SBI|HDFC|ICICI|NIPPON|KOTAK|AXIS|MIRAE|DSP|MOTILAL|EDELWEISS|INVESCO|FRANKLIN|"
    r"PGIM|ABERDEEN|CAPITAL|ASSET|ADVISORS|PARTNERS|TRUST|SICAV|LP|LLC|PLC)\b",
    re.IGNORECASE,
)


def _extract_preopen_fo(raw_po: dict | None) -> dict | None:
    """Summarize 09:09 IST F&O pre-open equilibrium breadth, orderbook buy/sell ratio & top gappers."""
    if not isinstance(raw_po, dict):
        return None
    items = raw_po.get("data") or []
    adv = int(_num(raw_po.get("advances"), 0))
    dec = int(_num(raw_po.get("declines"), 0))
    unch = int(_num(raw_po.get("unchanged"), 0))
    if not items and adv + dec + unch == 0:
        return None
    buy_qty, sell_qty = 0.0, 0.0
    movers: list[tuple[float, str, float]] = []
    for it in items:
        if not isinstance(it, dict):
            continue
        md = it.get("metadata") or {}
        po = ((it.get("detail") or {}).get("preOpenMarket")) or {}
        buy_qty += _num(po.get("totalBuyQuantity"), 0.0)
        sell_qty += _num(po.get("totalSellQuantity"), 0.0)
        sym = str(md.get("symbol") or "").upper()
        pchg = _num(md.get("pChange"), 0.0)
        if sym and abs(pchg) > 0:
            movers.append((abs(pchg), sym, pchg))
    movers.sort(reverse=True)
    tot_cnt = adv + dec
    return {
        "timestamp": str(raw_po.get("timestamp") or ""),
        "advances": adv,
        "declines": dec,
        "unchanged": unch,
        "advPct": round((adv / tot_cnt) * 100.0, 1) if tot_cnt > 0 else 50.0,
        "buySellRatio": round(buy_qty / sell_qty, 2) if sell_qty > 0 else 1.0,
        "totalValCr": round(_num(raw_po.get("totalTradedValue"), 0.0) / 1e7, 1),
        "topGappers": [f"{sym} {pchg:+.1f}%" for _, sym, pchg in movers[:3]],
    }


def _extract_turnover_summary(raw_ts: dict | None) -> dict:
    """Extract D-1 relative volume/premium turnover and derivatives HFT order-to-trade ratios."""
    out = {"idxOptPremRelPct": 0.0, "foRelVolPct": 0.0, "eqRelValPct": 0.0}
    data = (raw_ts or {}).get("data") or {}
    if not isinstance(data, dict):
        return out
    for it in data.get("equities") or []:
        if isinstance(it, dict) and str(it.get("instrument") or "").lower() == "equity":
            cur = _num(it.get("notionalTurnover"), 0.0)
            prv = _num(it.get("prevNotionalTurnover"), 0.0)
            if prv > 0:
                out["eqRelValPct"] = round(((cur - prv) / prv) * 100.0, 1)
            break
    fo_vol, fo_prev_vol = 0.0, 0.0
    for it in data.get("equityDerivatives") or []:
        if not isinstance(it, dict):
            continue
        inst = str(it.get("instrument") or "").lower()
        if inst == "index options":
            cur_p = _num(it.get("premiumTurnover"), 0.0)
            prv_p = _num(it.get("prevPremiumTurnover"), 0.0)
            if prv_p > 0:
                out["idxOptPremRelPct"] = round(((cur_p - prv_p) / prv_p) * 100.0, 1)
        if inst in ("index futures", "stock futures", "index options", "stock options"):
            fo_vol += _num(it.get("volume"), 0.0)
            fo_prev_vol += _num(it.get("prevVolume"), 0.0)
    if fo_prev_vol > 0:
        out["foRelVolPct"] = round(((fo_vol - fo_prev_vol) / fo_prev_vol) * 100.0, 1)
    return out


def _parse_fovolt_csv(csv_text: str) -> dict[str, float]:
    """Parse NSE FOVOLT CSV -> {SYMBOL: annualized RV%}."""
    out: dict[str, float] = {}
    lines = [ln for ln in csv_text.splitlines() if ln.strip()]
    if len(lines) < 2:
        return out
    reader = csv.reader(io.StringIO("\n".join(lines[1:])))
    for row in reader:
        if len(row) < 16:
            continue
        sym = row[1].strip().upper()
        if not re.fullmatch(r"[A-Z0-9&-]+", sym):
            continue
        rv_dec = _num(row[15], 0.0)  # Applicable Annualised Volatility (N)
        if rv_dec > 0:
            out[sym] = round(rv_dec * 100.0 if rv_dec < 5.0 else rv_dec, 2)
    return out


def _parse_combineoi_csv(csv_text: str) -> dict[str, float]:
    """Parse NSE combineoi CSV -> {SYMBOL: MWPL%}."""
    out: dict[str, float] = {}
    lines = [ln for ln in csv_text.splitlines() if ln.strip()]
    if len(lines) < 2:
        return out
    reader = csv.reader(io.StringIO("\n".join(lines)))
    headers = [h.strip().lower() for h in next(reader, [])]
    sym_i = next((i for i, h in enumerate(headers) if "nse symbol" in h), -1)
    mwpl_i = next((i for i, h in enumerate(headers) if h == "mwpl"), -1)
    fe_oi_i = next((i for i, h in enumerate(headers) if "future equivalent" in h), -1)
    if sym_i < 0 or mwpl_i < 0 or fe_oi_i < 0:
        return out
    for row in reader:
        if len(row) <= max(sym_i, mwpl_i, fe_oi_i):
            continue
        sym = row[sym_i].strip().upper()
        mwpl = _num(row[mwpl_i], 0.0)
        fe_oi = _num(row[fe_oi_i], 0.0)
        if sym and mwpl > 0 and fe_oi >= 0:
            out[sym] = round((fe_oi / mwpl) * 100.0, 1)
    return out


def _extract_live_inst_flow(
    raw_ld: dict | None,
    raw_mau: dict | None,
    raw_calls: dict | None,
    raw_puts: dict | None,
    raw_turn: dict | None,
    symbol: str,
    raw_turn_summary: dict | None = None,
) -> dict | None:
    """Summarize live intraday institutional footprints: Fund/FPI Block/Bulk net, active F&O turnover, calls vs puts value & ticket size."""
    block_buy_cr, block_sell_cr = 0.0, 0.0
    inst_buy_cr, inst_sell_cr = 0.0, 0.0
    block_cnt, bulk_cnt = 0, 0
    top_block, top_inst_block = "", ""
    top_block_val, top_inst_val = 0.0, 0.0

    for item in (raw_ld or {}).get("BLOCK_DEALS_DATA") or []:
        if not isinstance(item, dict):
            continue
        qty = _num(item.get("qty"), 0.0)
        watp = _num(item.get("watp"), 0.0)
        val_cr = (qty * watp) / 1e7
        if val_cr <= 0:
            continue
        block_cnt += 1
        bs = str(item.get("buySell") or "").upper()
        is_inst = bool(_INST_CLIENT_RE.search(str(item.get("clientName") or "")))
        if "BUY" in bs:
            block_buy_cr += val_cr
            if is_inst:
                inst_buy_cr += val_cr
        elif "SELL" in bs:
            block_sell_cr += val_cr
            if is_inst:
                inst_sell_cr += val_cr
        tag = f"{str(item.get('symbol') or '').upper()} {bs or 'DEAL'} {val_cr:.1f}Cr"
        if is_inst and val_cr > top_inst_val:
            top_inst_val = val_cr
            top_inst_block = tag
        if val_cr > top_block_val:
            top_block_val = val_cr
            top_block = tag

    for item in (raw_ld or {}).get("BULK_DEALS_DATA") or []:
        if not isinstance(item, dict):
            continue
        qty = _num(item.get("qty"), 0.0)
        watp = _num(item.get("watp"), 0.0)
        if qty <= 0:
            continue
        bulk_cnt += 1
        val_cr = (qty * watp) / 1e7
        if val_cr > 0 and _INST_CLIENT_RE.search(str(item.get("clientName") or "")):
            bs = str(item.get("buySell") or "").upper()
            if "BUY" in bs:
                inst_buy_cr += val_cr
            elif "SELL" in bs:
                inst_sell_cr += val_cr

    block_gross_cr = round(max(block_buy_cr, block_sell_cr), 1)
    inst_net_cr = round(inst_buy_cr - inst_sell_cr, 1)
    if inst_net_cr == 0.0:
        inst_net_cr = 0.0

    sym_up = symbol.strip().upper()
    sym_fut_cr, sym_opt_cr = 0.0, 0.0
    top_underlyings: list[str] = []
    for u in (raw_mau or {}).get("data") or []:
        if not isinstance(u, dict):
            continue
        usym = str(u.get("symbol") or "").upper()
        f_cr = _num(u.get("futTurnover"), 0.0) / 1e7
        # Use preTurnover (actual option premium turnover); optTurnover is notional strike value!
        o_cr = _num(u.get("preTurnover"), 0.0) / 1e7
        t_cr = _num(u.get("totTurnover"), 0.0) / 1e7
        if usym == sym_up:
            sym_fut_cr, sym_opt_cr = round(f_cr, 1), round(o_cr, 1)
        if usym and len(top_underlyings) < 4:
            top_underlyings.append(f"{usym}:{round(t_cr)}Cr")

    def _sum_opt_contracts(raw_snap: dict | None) -> tuple[float, int, str]:
        tot_cr = 0.0
        tot_lots = 0
        top_str = ""
        top_v = 0.0
        rows: list = []
        if isinstance(raw_snap, dict):
            for bucket in ("OPTIDX", "OPTSTK", "volume", "value"):
                sub = raw_snap.get(bucket)
                if isinstance(sub, dict) and isinstance(sub.get("data"), list):
                    rows = sub["data"]
                    break
            if not rows and isinstance(raw_snap.get("data"), list):
                rows = raw_snap["data"]
        for r in rows:
            if not isinstance(r, dict):
                continue
            rsym = str(r.get("underlying") or r.get("symbol") or "").upper()
            if sym_up and rsym != sym_up:
                continue
            v_cr = _num(r.get("totalTurnover") or r.get("value") or r.get("turnover"), 0.0) / 1e7
            tot_cr += v_cr
            tot_lots += int(_num(r.get("numberOfContractsTraded"), 0))
            if v_cr > top_v:
                top_v = v_cr
                k = _strike_key(r.get("strikePrice"))
                if k:
                    top_str = f"{k} ({v_cr:.0f}Cr)"
        return round(tot_cr, 1), tot_lots, top_str

    calls_cr, calls_lots, top_ce = _sum_opt_contracts(raw_calls)
    puts_cr, puts_lots, top_pe = _sum_opt_contracts(raw_puts)

    eq_avg_trade, fo_avg_trade = 0, 0
    eq_otr, fo_otr = 0.0, 0.0
    for seg in ((raw_turn or {}).get("data") or {}).get("data") or []:
        if not isinstance(seg, dict):
            continue
        nm = str(seg.get("segment") or "").lower()
        trds = _num(seg.get("totalTrade"), 0.0)
        ords = _num(seg.get("noOfOrders"), 0.0)
        if nm == "equity":
            eq_avg_trade = int(_num(seg.get("averageTrade"), 0))
            if trds > 0 and ords > 0:
                eq_otr = round(ords / trds, 1)
        elif "derivatives" in nm:
            fo_avg_trade = int(_num(seg.get("averageTrade"), 0))
            if trds > 0 and ords > 0:
                fo_otr = round(ords / trds, 1)

    rel = _extract_turnover_summary(raw_turn_summary)
    if not block_cnt and not top_underlyings and not calls_cr and not puts_cr and not eq_avg_trade:
        return None
    return {
        "asOnDate": str((raw_ld or {}).get("as_on_date") or ""),
        "blockCount": block_cnt,
        "bulkCount": bulk_cnt,
        "blockBuyCr": round(block_buy_cr, 1),
        "blockSellCr": round(block_sell_cr, 1),
        "blockGrossCr": block_gross_cr,
        "instBuyCr": round(inst_buy_cr, 1),
        "instSellCr": round(inst_sell_cr, 1),
        "blockNetCr": inst_net_cr,
        "topBlock": top_inst_block or top_block,
        "symFutCr": sym_fut_cr,
        "symOptCr": sym_opt_cr,
        "topUnderlyings": top_underlyings,
        "callsValCr": calls_cr,
        "putsValCr": puts_cr,
        "callsContracts": calls_lots,
        "putsContracts": puts_lots,
        "callsPutValRatio": round(calls_cr / puts_cr, 2) if puts_cr > 0 else 1.0,
        "topActiveCe": top_ce,
        "topActivePe": top_pe,
        "eqAvgTrade": eq_avg_trade,
        "foAvgTrade": fo_avg_trade,
        "eqOrdersToTrade": eq_otr,
        "foOrdersToTrade": fo_otr,
        "idxOptPremRelPct": rel["idxOptPremRelPct"],
        "foRelVolPct": rel["foRelVolPct"],
        "eqRelValPct": rel["eqRelValPct"],
    }


def _parse_participant_oi_csv(csv_text: str) -> dict | None:
    lines = [ln for ln in csv_text.splitlines() if ln.strip()]
    if len(lines) < 3:
        return None
    title_line = lines[0].strip().strip('"')
    reader = csv.reader(io.StringIO("\n".join(lines[1:])))
    rows = list(reader)
    if len(rows) < 2:
        return None
    headers = [h.strip() for h in rows[0]]
    col = {h: idx for idx, h in enumerate(headers)}
    need = ("Client Type", "Future Index Long", "Future Index Short", "Option Index Call Long", "Option Index Put Long", "Option Index Call Short", "Option Index Put Short")
    if not all(k in col for k in need):
        return None

    parts: dict[str, dict] = {}
    for row in rows[1:]:
        if not row:
            continue
        ct = row[col["Client Type"]].strip()
        if ct not in ("Client", "DII", "FII", "Pro"):
            continue
        fl = int(_num(row[col["Future Index Long"]]))
        fs = int(_num(row[col["Future Index Short"]]))
        cl = int(_num(row[col["Option Index Call Long"]]))
        cs = int(_num(row[col["Option Index Call Short"]]))
        pl = int(_num(row[col["Option Index Put Long"]]))
        ps = int(_num(row[col["Option Index Put Short"]]))
        fsl = int(_num(row[col["Future Stock Long"]])) if "Future Stock Long" in col else 0
        fss = int(_num(row[col["Future Stock Short"]])) if "Future Stock Short" in col else 0
        parts[ct] = {
            "futIdxNet": fl - fs,
            "callNet": cl - cs,
            "putNet": pl - ps,
            "futStkNet": fsl - fss,
        }
    if not parts:
        return None

    fii_fut = parts.get("FII", {}).get("futIdxNet", 0)
    fii_call = parts.get("FII", {}).get("callNet", 0)
    fii_put = parts.get("FII", {}).get("putNet", 0)
    pro_fut = parts.get("Pro", {}).get("futIdxNet", 0)
    inst_bias_score = fii_fut + 0.5 * pro_fut + 0.35 * (fii_call - fii_put)
    smart_bias = "BULLISH" if inst_bias_score > 15000 else "BEARISH" if inst_bias_score < -15000 else "HEDGED/NEUTRAL"
    clean_as_of = title_line.split(" as on ")[-1] if " as on " in title_line else title_line
    clean_as_of = clean_as_of.replace('"', "").strip(", \t")
    return {
        "asOf": clean_as_of,
        "participants": parts,
        "smartBias": smart_bias,
    }


def _parse_secban_csv(csv_text: str) -> list[str]:
    bans: list[str] = []
    seen: set[str] = set()
    for ln in csv_text.splitlines()[1:]:
        parts = [p.strip() for p in ln.split(",") if p.strip()]
        if len(parts) >= 2 and parts[0].isdigit():
            sym = parts[1].upper()
            if re.fullmatch(r"[A-Z0-9&\-]+", sym) and sym not in seen:
                seen.add(sym)
                bans.append(sym)
    return bans


def _parse_mktlots_csv(csv_text: str) -> dict[str, dict[str, int]]:
    rows = list(csv.reader(io.StringIO(csv_text)))
    if len(rows) < 2:
        return {}
    headers = [c.strip().upper() for c in rows[0]]
    sym_idx = headers.index("SYMBOL") if "SYMBOL" in headers else 1
    out: dict[str, dict[str, int]] = {}
    for row in rows[1:]:
        if len(row) <= sym_idx:
            continue
        sym = row[sym_idx].strip().upper()
        if not sym or sym in ("SYMBOL", "UNDERLYING"):
            continue
        entry: dict[str, int] = {}
        for col_i in range(sym_idx + 1, len(row)):
            if col_i >= len(headers):
                break
            col_name = headers[col_i]
            val_s = row[col_i].strip()
            if val_s.isdigit() and int(val_s) > 0:
                lot_v = int(val_s)
                entry[col_name] = lot_v
                if "__DEFAULT__" not in entry:
                    entry["__DEFAULT__"] = lot_v
        if entry:
            out[sym] = entry
    return out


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


def _norm_cdf(x: float) -> float:
    return 0.5 * (1.0 + math.erf(x / math.sqrt(2.0)))


def _bsm_price(side: str, s: float, k: float, t: float, sigma: float) -> float:
    st = math.sqrt(t)
    d1 = (math.log(s / k) + 0.5 * sigma * sigma * t) / (sigma * st)
    d2 = d1 - sigma * st
    return s * _norm_cdf(d1) - k * _norm_cdf(d2) if side == "CE" else k * _norm_cdf(-d2) - s * _norm_cdf(-d1)


def _solve_atm_iv(side: str, px: float, s: float, k: float, t: float, fallback: float) -> float:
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


def _is_nse_market_open_payload(st: dict | None, today_ist: date | None = None) -> tuple[bool, str]:
    states = (st or {}).get("marketState") or []
    cm = next((m for m in states if "capital" in str(m.get("market", "")).lower()), None)
    if not cm:
        return False, "Unknown"
    mstat = str(cm.get("marketStatus", "")).strip()
    msg = str(cm.get("marketStatusMessage", mstat)).strip()
    msg_l = msg.lower()
    if mstat.lower() != "open" or "close" in msg_l or "halt" in msg_l:
        return False, msg
    tdate = str(cm.get("tradeDate", "")).strip()
    m_dt = re.search(r"(\d{2}-[A-Za-z]{3}-\d{4})", tdate)
    if today_ist is not None and (not m_dt or m_dt.group(1).lower() != today_ist.strftime("%d-%b-%Y").lower()):
        return False, f"Stale tradeDate {m_dt.group(1)} ({msg})"
    return True, msg


class NseCurlClient:
    """Headless Chrome-impersonating NSE session backed by curl_cffi."""

    def __init__(self, impersonate: str = "chrome", proxy_url: str = ""):
        self.impersonate = impersonate
        self.proxy_url = (proxy_url or "").strip()
        self.lock = threading.Lock()
        self._cache_lock = threading.Lock()
        self.session = self._new_session()
        self.warmed_at = 0.0
        self._smart_money_cache: dict | None = None
        self._smart_money_at = 0.0
        self._smart_money_ttl = 1200.0
        self._chart_cache: dict[str, tuple[float, dict]] = {}
        self._asof_cache: dict[tuple, list] = {}
        self._inst_flow_cache: dict[str, tuple[float, dict]] = {}
        self._mktlots_cache: dict[str, dict[str, int]] = {}
        self._mktlots_at = 0.0
        self._mktlots_ttl = 21600.0
        self._daily_meta_cache: dict | None = None
        self._daily_meta_at = 0.0
        self._daily_meta_ttl = 3600.0
        self._preopen_cache: tuple[str, dict] | None = None
        self._preopen_fail_at = 0.0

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

    def warm(self, force: bool = False, max_rounds: int = 2):
        if not force and self.warmed_at > 0 and (time.time() - self.warmed_at) < 900 and self.session.cookies:
            return
        candidates = [self.impersonate] + [p for p in ("chrome", "chrome131", "chrome124", "safari") if p != self.impersonate]
        warm_urls = ("https://www.nseindia.in/option-chain", "https://www.nseindia.in/")
        nav_headers = {
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
            "Upgrade-Insecure-Requests": "1",
            "Sec-Fetch-Dest": "document",
            "Sec-Fetch-Mode": "navigate",
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-User": "?1",
        }
        last_status = 0
        for round_idx in range(max(1, max_rounds)):
            for profile in candidates:
                if profile != self.impersonate:
                    self.impersonate = profile
                    self.reset()
                for warm_url in warm_urls:
                    try:
                        resp = self.session.get(warm_url, headers=nav_headers, timeout=20)
                        last_status = resp.status_code
                        if resp.status_code == 200 and self.session.cookies:
                            self.warmed_at = time.time()
                            return
                    except (OSError, ValueError, RuntimeError) as err:
                        last_status = type(err).__name__
            if round_idx + 1 < max_rounds:
                backoff = 1.5 + round_idx * 1.5
                print(f"[curl_cffi] Warmup round {round_idx + 1}/{max_rounds} blocked (last={last_status}); retrying in {backoff:.1f}s...")
                time.sleep(backoff)
                self.reset()
        raise RuntimeError(f"NSE warmup failed across profiles (last={last_status})")

    def reset(self):
        try:
            self.session.close()
        except (OSError, ValueError, RuntimeError) as err:
            logger.debug("Optional data unavailable (%s)", type(err).__name__)
        self.session = self._new_session()
        self.warmed_at = 0.0

    def get_text(self, path_or_url: str, timeout: float = 15.0, referer: str = "") -> str:
        url = path_or_url if path_or_url.startswith("http") else f"https://www.nseindia.in{path_or_url}"
        hdrs = {"Referer": referer} if referer else {}
        with self.lock:
            self.warm()
            resp = self.session.get(url, headers=hdrs, timeout=timeout)
            if resp.status_code in (401, 403) and url.startswith("https://www.nseindia.in"):
                self.reset()
                self.warm(force=True)
                resp = self.session.get(url, headers=hdrs, timeout=timeout)
            if resp.status_code != 200:
                raise RuntimeError(f"HTTP {resp.status_code} on {url}")
            return resp.text

    def get_json(self, path_or_url: str, timeout: float = 15.0, referer: str = "") -> dict:
        return json.loads(self.get_text(path_or_url, timeout=timeout, referer=referer))

    def _fetch_archive_text(self, rel_path: str, timeout: float = 12.0) -> str:
        last_err: Exception | None = None
        for host in ARCHIVE_HOSTS:
            try:
                return self.get_text(host + rel_path, timeout=timeout)
            except (OSError, ValueError, RuntimeError) as err:
                last_err = err
        assert last_err is not None
        raise last_err

    def load_smart_money(self, symbol: str = "NIFTY", force_refresh: bool = False) -> dict:
        now = now_ist()
        today = now.date()
        if not force_refresh:
            with self._cache_lock:
                if (self._smart_money_cache and self._smart_money_cache.get("day") == today.isoformat()
                        and 0 <= time.time() - self._smart_money_at < self._smart_money_ttl):
                    cached = dict(self._smart_money_cache)
                    cached["inBan"] = symbol.upper() in (cached.get("banList") or [])
                    return cached

                if SMART_MONEY_CACHE_FILE.exists():
                    try:
                        disk = json.loads(SMART_MONEY_CACHE_FILE.read_text(encoding="utf-8"))
                        if (disk.get("v") == 4 and disk.get("day") == today.isoformat()
                                and 0 <= time.time() - _num(disk.get("fetchedAtEpoch"), 0.0) < 1200):
                            self._smart_money_cache = disk
                            self._smart_money_at = float(disk["fetchedAtEpoch"])
                            self._smart_money_ttl = 1200.0
                            out = dict(disk)
                            out["inBan"] = symbol.upper() in (out.get("banList") or [])
                            return out
                    except (OSError, ValueError, TypeError, AttributeError) as err:
                        logger.debug("Cache unavailable (%s)", type(err).__name__)

        out: dict = {
            "v": 4, "day": today.isoformat(),
            "fetchedAtEpoch": time.time(),
            "fiiCashNet": 0.0,
            "diiCashNet": 0.0,
            "cashDate": "",
            "participant": None,
            "participantVol": None,
            "banList": [],
            "inBan": False,
        }
        cash_ok = False
        part_ok = False
        ban_ok = False

        for cash_ep in ("/api/fiidiiTradeReact", "/api/fiidiiTradeNse"):
            if cash_ok:
                break
            try:
                fd = self.get_json(cash_ep, timeout=12.0, referer="https://www.nseindia.in/reports/fii-dii")
                if isinstance(fd, list):
                    for item in fd:
                        cat = str(item.get("category") or "").upper()
                        net_v = _num(item.get("netValue"), 0.0)
                        if "FII" in cat or "FPI" in cat:
                            out["fiiCashNet"] = round(net_v, 2)
                            out["cashDate"] = str(item.get("date") or out["cashDate"])
                            cash_ok = True
                        elif "DII" in cat:
                            out["diiCashNet"] = round(net_v, 2)
                            out["cashDate"] = str(item.get("date") or out["cashDate"])
                            cash_ok = True
            except FEED_ERRORS as err:
                logger.debug("Optional data unavailable (%s)", type(err).__name__)

        for back_days in range(6):
            d_cand = today - timedelta(days=back_days)
            if d_cand.weekday() >= 5:
                continue
            ds = d_cand.strftime("%d%m%Y")
            try:
                csv_txt = self._fetch_archive_text(f"/content/nsccl/fao_participant_oi_{ds}.csv", timeout=12.0)
                parsed_p = _parse_participant_oi_csv(csv_txt)
                if parsed_p:
                    out["participant"] = parsed_p
                    part_ok = True
                    try:
                        vol_txt = self._fetch_archive_text(f"/content/nsccl/fao_participant_vol_{ds}.csv", timeout=10.0)
                        parsed_v = _parse_participant_oi_csv(vol_txt)
                        if parsed_v:
                            out["participantVol"] = parsed_v
                    except FEED_ERRORS as err:
                        logger.debug("Optional data unavailable (%s)", type(err).__name__)
                    break
            except FEED_ERRORS as err:
                logger.debug("Archive unavailable (%s)", type(err).__name__)

        # Never carry a previous or future ban list into the active trading day.
        ban_offsets = (0,)
        for off in ban_offsets:
            d_cand = today + timedelta(days=off)
            if d_cand.weekday() >= 5:
                continue
            ds = d_cand.strftime("%d%m%Y")
            try:
                ban_txt = self._fetch_archive_text(f"/archives/fo/sec_ban/fo_secban_{ds}.csv", timeout=10.0)
                bans = _parse_secban_csv(ban_txt)
                out["banList"] = bans
                out["banDate"] = d_cand.isoformat()
                ban_ok = True
                break
            except FEED_ERRORS as err:
                logger.debug("Archive unavailable (%s)", type(err).__name__)

        had_any = cash_ok or part_ok or ban_ok
        with self._cache_lock:
            self._smart_money_cache = dict(out)
            self._smart_money_at = time.time()
            # Avoid caching completely empty transient failures for 20 minutes
            self._smart_money_ttl = 1200.0 if had_any else 60.0
            if had_any:
                try:
                    _atomic_write_text(SMART_MONEY_CACHE_FILE, json.dumps(out))
                except (OSError, ValueError, TypeError, AttributeError) as err:
                    logger.debug("Cache unavailable (%s)", type(err).__name__)
        out["inBan"] = symbol.upper() in (out.get("banList") or [])
        return out

    def load_daily_meta(self, force_refresh: bool = False) -> dict:
        """Fetch official FOVOLT (RV%) & combineoi (MWPL%) dynamically via /api/daily-reports?key=FO."""
        if not force_refresh:
            with self._cache_lock:
                if self._daily_meta_cache is not None and (time.time() - self._daily_meta_at) < self._daily_meta_ttl:
                    return self._daily_meta_cache
                if DAILY_META_CACHE_FILE.exists():
                    try:
                        disk = json.loads(DAILY_META_CACHE_FILE.read_text(encoding="utf-8"))
                        if (disk.get("rvMap") or disk.get("mwplMap")) and (time.time() - _num(disk.get("fetchedAtEpoch"), 0.0)) < 14400:
                            self._daily_meta_cache = disk
                            self._daily_meta_at = time.time()
                            self._daily_meta_ttl = 3600.0
                            return disk
                    except (OSError, ValueError, TypeError, AttributeError) as err:
                        logger.debug("Cache unavailable (%s)", type(err).__name__)

        items = []
        out: dict = {"fetchedAtEpoch": time.time(), "asOf": "", "mwplAsOf": "", "rvMap": {}, "mwplMap": {}, "nearBan": []}
        try:
            dr = self.get_json("/api/daily-reports?key=FO", timeout=10.0, referer="https://www.nseindia.in/all-reports-derivatives")
            # Today's partial list often has SPAN but no closing volatility or MWPL file.
            items = [r for section in ("CurrentDay", "PreviousDay") for r in (dr or {}).get(section, [])
                     if isinstance(r, dict) and r.get("filePath") and r.get("fileActlName")
                     and str(r["filePath"]).startswith(tuple(h + "/" for h in ARCHIVE_HOSTS))]
            fv = next((x for x in items if isinstance(x, dict) and x.get("fileKey") == "FO-VOLATILITY"), None)
            if fv and fv.get("filePath") and fv.get("fileActlName"):
                fv_url = f"{str(fv['filePath']).rstrip('/')}/{fv['fileActlName']}"
                r = self.session.get(fv_url, headers={"Referer": "https://www.nseindia.in/all-reports-derivatives"}, timeout=12.0)
                if r.status_code == 200:
                    out["rvMap"] = _parse_fovolt_csv(r.text)
                    out["asOf"] = str(fv.get("tradingDate") or "")
        except FEED_ERRORS as err:
            logger.debug("Volatility unavailable (%s)", type(err).__name__)
        try:
            cb = next((x for x in items if isinstance(x, dict) and x.get("fileKey") == "FO-COMBINE-OI-EXCHANGE"), None)
            if cb and cb.get("filePath") and cb.get("fileActlName"):
                cb_url = f"{str(cb['filePath']).rstrip('/')}/{cb['fileActlName']}"
                r = self.session.get(cb_url, headers={"Referer": "https://www.nseindia.in/all-reports-derivatives"}, timeout=12.0)
                if r.status_code == 200:
                    with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
                        csv_nm = next((n for n in zf.namelist() if n.lower().endswith(".csv")), None)
                        if csv_nm:
                            mp = _parse_combineoi_csv(zf.read(csv_nm).decode("utf-8", errors="replace"))
                            out["mwplMap"] = mp
                            out["mwplAsOf"] = str(cb.get("tradingDate") or "")
                            out["nearBan"] = [f"{s}:{p:.0f}%" for s, p in sorted(mp.items(), key=lambda kv: kv[1], reverse=True) if 80.0 <= p < 95.0][:6]
        except FEED_ERRORS as err:
            print(f"[WARN] daily-reports meta skipped: {err}")

        had_any = bool(out["rvMap"] or out["mwplMap"])
        with self._cache_lock:
            self._daily_meta_cache = out
            self._daily_meta_at = time.time()
            self._daily_meta_ttl = 14400.0 if had_any else 180.0
            if had_any:
                try:
                    _atomic_write_text(DAILY_META_CACHE_FILE, json.dumps(out))
                except (OSError, ValueError, TypeError, AttributeError) as err:
                    logger.debug("Cache unavailable (%s)", type(err).__name__)
        return out

    def load_preopen_fo(self) -> dict | None:
        """Fetch 09:09 IST F&O pre-open equilibrium breadth once per IST day."""
        today_s = now_ist().strftime("%Y-%m-%d")
        with self._cache_lock:
            if self._preopen_cache and self._preopen_cache[0] == today_s:
                return dict(self._preopen_cache[1])
            if (time.time() - self._preopen_fail_at) < 120.0:
                return None
        try:
            raw_po = self.get_json(
                "/api/market-data-pre-open?key=FO",
                timeout=8.0,
                referer="https://www.nseindia.in/market-data/pre-open-market-cm-and-emerge-market",
            )
            parsed = _extract_preopen_fo(raw_po)
            if parsed:
                with self._cache_lock:
                    self._preopen_cache = (today_s, parsed)
                return dict(parsed)
        except FEED_ERRORS as err:
            logger.debug("Optional data unavailable (%s)", type(err).__name__)
        with self._cache_lock:
            self._preopen_fail_at = time.time()
        return None

    def load_mktlots(self, force_refresh: bool = False) -> dict[str, dict[str, int]]:
        if not force_refresh:
            with self._cache_lock:
                if self._mktlots_at > 0 and (time.time() - self._mktlots_at) < self._mktlots_ttl:
                    return self._mktlots_cache
                if MKTLOTS_CACHE_FILE.exists():
                    try:
                        disk = json.loads(MKTLOTS_CACHE_FILE.read_text(encoding="utf-8"))
                        lots = disk.get("lots") or {}
                        if lots and (time.time() - _num(disk.get("fetchedAtEpoch"), 0.0)) < 21600:
                            self._mktlots_cache = lots
                            self._mktlots_at = time.time()
                            self._mktlots_ttl = 21600.0
                            return self._mktlots_cache
                    except (OSError, ValueError, TypeError, AttributeError) as err:
                        logger.debug("Cache unavailable (%s)", type(err).__name__)
        try:
            txt = self._fetch_archive_text("/content/fo/fo_mktlots.csv", timeout=12.0)
            lots = _parse_mktlots_csv(txt)
            if lots:
                with self._cache_lock:
                    self._mktlots_cache = lots
                    self._mktlots_at = time.time()
                    self._mktlots_ttl = 21600.0
                    try:
                        _atomic_write_text(MKTLOTS_CACHE_FILE, json.dumps({"fetchedAtEpoch": time.time(), "lots": lots}))
                    except (OSError, ValueError, TypeError, AttributeError) as err:
                        logger.debug("Cache unavailable (%s)", type(err).__name__)
                return lots
        except FEED_ERRORS as err:
            print(f"[WARN] fo_mktlots skipped (120s backoff): {err}")
        with self._cache_lock:
            self._mktlots_at = time.time()
            self._mktlots_ttl = 120.0
        return self._mktlots_cache

    def lookup_lot_size(self, symbol: str, expiry: str = "") -> int:
        sym = symbol.strip().upper()
        lots_map = self.load_mktlots()
        sym_lots = lots_map.get(sym)
        if sym_lots:
            parts = str(expiry or "").strip().split("-")
            if len(parts) == 3:
                mon_key = f"{parts[1][:3].upper()}-{parts[2][-2:]}"
                if mon_key in sym_lots:
                    return sym_lots[mon_key]
            if "__DEFAULT__" in sym_lots:
                return sym_lots["__DEFAULT__"]
        return LOT_MAP.get(sym, 0)

    def read_cached_holidays(self) -> dict[date, str]:
        cached: dict[date, str] = {}
        with self._cache_lock:
            if HOLIDAY_CACHE_FILE.exists():
                try:
                    raw = json.loads(HOLIDAY_CACHE_FILE.read_text(encoding="utf-8"))
                    for d_iso, desc in raw.get("fo_holidays", {}).items():
                        cached[date.fromisoformat(d_iso)] = desc
                except (OSError, ValueError, TypeError, AttributeError) as err:
                    logger.debug("Cache unavailable (%s)", type(err).__name__)
        return cached

    def load_holidays(self, force_refresh: bool = False) -> dict[date, str]:
        today = now_ist().date()
        cached: dict[date, str] = {}
        with self._cache_lock:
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
            data = self.get_json("/api/holiday-master?type=trading", timeout=15.0)
            fo_list = (data or {}).get("FO") or (data or {}).get("CM") or []
            out_map: dict[str, str] = {}
            for item in fo_list:
                dt = parse_nse_holiday_date(str(item.get("tradingDate", "")))
                if dt:
                    out_map[dt.isoformat()] = str(item.get("description", "Trading Holiday"))
                    cached[dt] = out_map[dt.isoformat()]
            if not out_map:
                raise ValueError("Empty holiday calendar")
            with self._cache_lock:
                _atomic_write_text(
                    HOLIDAY_CACHE_FILE,
                    json.dumps({"fetched_date": today.isoformat(), "fo_holidays": out_map}, indent=2),
                )
            print(f"[CALENDAR] Synced {len(cached)} official NSE FO holidays via curl_cffi.")
        except FEED_ERRORS as err:
            print(f"[CALENDAR] Holiday fetch warning: {err}")
            with self._cache_lock:
                if HOLIDAY_CACHE_FILE.exists():
                    try:
                        raw = json.loads(HOLIDAY_CACHE_FILE.read_text(encoding="utf-8"))
                        for d_iso, desc in raw.get("fo_holidays", {}).items():
                            cached[date.fromisoformat(d_iso)] = desc
                    except (OSError, ValueError, TypeError, AttributeError) as err:
                        logger.debug("Cache unavailable (%s)", type(err).__name__)
        return cached

    def check_live_market_status(self) -> tuple[bool, str]:
        try:
            st = self.get_json("/api/marketStatus", timeout=12.0)
            return _is_nse_market_open_payload(st, now_ist().date())
        except FEED_ERRORS as err:
            logger.debug("Optional data unavailable (%s)", type(err).__name__)
        return False, "Unknown"

    def _asof(self, key: tuple, item: dict | None, asof: datetime, field: str = "timestamp") -> dict | None:
        """Use only genuine observations no later than the chain, from this session."""
        stamp = exchange_datetime((item or {}).get(field))
        with self._cache_lock:
            samples = self._asof_cache.setdefault(key, [])
            if stamp and stamp.date() == asof.date():
                samples[:] = [(t, v) for t, v in samples if t != stamp]
                samples.append((stamp, item))
            samples[:] = sorted(((t, v) for t, v in samples if t.date() == asof.date()
                                 and abs((asof - t).total_seconds()) <= 180), key=lambda x: x[0])[-24:]
            # Do not treat minute-only timestamps as known at second zero.
            return next((v for t, v in reversed(samples)
                         if t + timedelta(seconds=59 if v[field].count(":") == 1 else 0) <= asof), None)

    @staticmethod
    def _validated_chain(raw_oc: dict, sym: str, expiry: str, received_ms: int) -> tuple:
        source_quote = capture_nse_quote(raw_oc, sym, expiry, received_ms)
        if source_quote["ageMs"] < 0:
            raise ValueError("Future exchange time")
        spot = float((raw_oc.get("records") or {}).get("underlyingValue") or 0)
        f_rows = (raw_oc.get("filtered") or {}).get("data") or (raw_oc.get("records") or {}).get("data") or []
        if not f_rows or not (raw_oc.get("records") or {}).get("timestamp"):
            raise RuntimeError(f"Incomplete NSE option chain for {sym}")
        asof = exchange_datetime(source_quote["timestamp"])
        if not asof:
            raise ValueError("Unknown option-chain timestamp")
        # Keep the full expiry for max pain, walls, signed changes in OI and GEX.
        # Only the visible ladder and detailed history are cropped by Apps Script.
        target_strikes = {_strike_key(r["strikePrice"]) for r in f_rows}
        if len(target_strikes) != len(f_rows):
            raise ValueError("Duplicate NSE strikes")
        numeric_expiry = datetime.strptime(expiry, "%d-%b-%Y").replace(tzinfo=IST).strftime("%d-%m-%Y")
        for side in ("CE", "PE"):
            for row in f_rows:
                leg = row.get(side) or {}
                if not leg:
                    if not row.get("CE") and not row.get("PE"):
                        raise ValueError("Empty strike")
                    continue
                if (leg.get("underlying") != sym or leg.get("expiryDate") not in (expiry, numeric_expiry)
                        or leg.get("strikePrice") != row["strikePrice"]):
                    raise ValueError("Wrong contract in NSE chain")
                if not all(isinstance(leg.get(k), (float, int)) and math.isfinite(leg[k])
                           for k in ("openInterest", "changeinOpenInterest", "totalTradedVolume")):
                    raise ValueError("Missing NSE totals")
                value = leg.get("underlyingValue")
                if value is not None and float(value) != spot:
                    raise ValueError("Inconsistent spot within the NSE chain")
                if leg.get("optionType") not in (None, side):
                    raise ValueError("Inconsistent option side within the NSE chain")
            totals = (raw_oc.get("filtered") or {}).get(side) or {}
            for key, field in (("totOI", "openInterest"), ("totVol", "totalTradedVolume")):
                if totals.get(key) is None or sum(int((r.get(side) or {}).get(field) or 0) for r in f_rows) != int(totals[key]):
                    raise ValueError(f"NSE {side} {key} does not match the full chain")

        return raw_oc, source_quote, asof, f_rows, target_strikes

    def _fresh_chain(self, path: str, sym: str, expiry: str) -> tuple:
        """One optional second publication check. No price merging or re-dating."""
        result = None
        host_used = None
        clocks = {}
        for host in ("www.nseindia.in", "www.nseindia.com"):
            if result and result[1]["ageMs"] < 25_000:
                break
            try:
                raw = self.get_json(f"https://{host}{path}&_={time.time_ns() // 1_000_000}",
                                    timeout=2.0 if result else 6.0, referer=f"https://{host}/option-chain")
                received_ms = time.time_ns() // 1_000_000
                candidate = self._validated_chain(raw, sym, expiry, received_ms)
                clocks[host] = candidate[1]["timestamp"]
                if result is None or candidate[2] > result[2]:
                    result = candidate
                    host_used = host
            except FEED_ERRORS as exc:
                clocks[host] = None
                logger.warning("Option chain unavailable from %s (%s)", host, type(exc).__name__)
        if result is None:
            raise RuntimeError("No valid NSE expiry snapshot")
        return result, {"selected": host_used, "publications": clocks}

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
        idx_name = INDEX_NAME_MAP.get(sym) if asset_type.strip().lower().startswith("ind") else None
        constituents = None
        if idx_name:
            try:
                raw_mw = self.get_json(
                    f"/api/NextApi/apiClient/marketWatchApi?functionName=getIndicesData&symbol={urllib.parse.quote(idx_name)}",
                    timeout=8.0,
                    referer="https://www.nseindia.in/market-data/live-equity-market",
                )
                constituents = _extract_constituents(raw_mw, idx_name)
            except FEED_ERRORS as err:
                print(f"[WARN] marketWatchApi skipped: {err}")

        preopen_fo = self.load_preopen_fo()
        daily_meta = self.load_daily_meta()
        rv_pct = (daily_meta.get("rvMap") or {}).get(sym)
        mwpl_pct = (daily_meta.get("mwplMap") or {}).get(sym)
        mwpl_info = {
            "asOf": str(daily_meta.get("mwplAsOf") or ""),
            "symbolPct": mwpl_pct,
            "nearBan": (daily_meta.get("nearBan") or [])[:5],
        } if (mwpl_pct is not None or daily_meta.get("nearBan")) else None

        raw_sp_c = raw_sp_u = None
        try:
            raw_sp_c = self.get_json(
                "/api/live-analysis-oi-spurts-contracts?type=option",
                timeout=8.0,
                referer="https://www.nseindia.in/market-data/oi-spurts",
            )
        except FEED_ERRORS as err:
            logger.debug("Contract OI spurts unavailable (%s)", type(err).__name__)
        try:
            raw_sp_u = self.get_json(
                "/api/live-analysis-oi-spurts-underlyings",
                timeout=8.0,
                referer="https://www.nseindia.in/market-data/oi-spurts",
            )
        except FEED_ERRORS as err:
            print(f"[WARN] oi-spurts skipped: {err}")

        gift_nifty = None
        try:
            raw_gn = self.get_json(
                "/api/NextApi/apiClient?functionName=getGiftNifty",
                timeout=8.0,
                referer="https://www.nseindia.in/",
            )
            gift_nifty = _extract_gift_nifty(raw_gn)
        except FEED_ERRORS as err:
            print(f"[WARN] getGiftNifty skipped: {err}")

        smart_money = None
        try:
            smart_money = self.load_smart_money(sym)
        except FEED_ERRORS as err:
            print(f"[WARN] smartMoney skipped: {err}")

        live_inst_flow = None
        try:
            with self._cache_lock:
                cached_inst = self._inst_flow_cache.get(sym)
                if cached_inst and (time.time() - cached_inst[0]) < 60.0:
                    live_inst_flow = dict(cached_inst[1])
            if live_inst_flow is None:
                raw_ld = raw_mau = raw_calls = raw_puts = raw_turn = raw_turn_sum = None
                try:
                    raw_ld = self.get_json("/api/snapshot-capital-market-largedeal", timeout=6.0, referer="https://www.nseindia.in/market-data/large-deals")
                except FEED_ERRORS as err:
                    logger.debug("Optional data unavailable (%s)", type(err).__name__)
                try:
                    raw_mau = self.get_json("/api/live-analysis-most-active-underlying", timeout=6.0, referer="https://www.nseindia.in/market-data/most-active-underlying")
                except FEED_ERRORS as err:
                    logger.debug("Optional data unavailable (%s)", type(err).__name__)
                try:
                    is_eq_opt = asset_type.strip().lower().startswith("equit")
                    ce_q = "calls-stocks-vol" if is_eq_opt else "calls-index-vol"
                    pe_q = "puts-stocks-vol" if is_eq_opt else "puts-index-vol"
                    raw_calls = self.get_json(f"/api/snapshot-derivatives-equity?index={ce_q}", timeout=6.0, referer="https://www.nseindia.in/market-data/most-active-contracts")
                    raw_puts = self.get_json(f"/api/snapshot-derivatives-equity?index={pe_q}", timeout=6.0, referer="https://www.nseindia.in/market-data/most-active-contracts")
                except FEED_ERRORS as err:
                    logger.debug("Optional data unavailable (%s)", type(err).__name__)
                try:
                    raw_turn = self.get_json("/api/NextApi/apiClient?functionName=getMarketTurnover", timeout=6.0, referer="https://www.nseindia.in/")
                except FEED_ERRORS as err:
                    logger.debug("Optional data unavailable (%s)", type(err).__name__)
                try:
                    raw_turn_sum = self.get_json("/api/NextApi/apiClient?functionName=getMarketTurnoverSummary", timeout=6.0, referer="https://www.nseindia.in/")
                except FEED_ERRORS as err:
                    logger.debug("Optional data unavailable (%s)", type(err).__name__)
                inst_parsed = _extract_live_inst_flow(raw_ld, raw_mau, raw_calls, raw_puts, raw_turn, sym, raw_turn_sum)
                if inst_parsed:
                    with self._cache_lock:
                        self._inst_flow_cache[sym] = (time.time(), inst_parsed)
                    live_inst_flow = dict(inst_parsed)
        except FEED_ERRORS as err:
            print(f"[WARN] liveInstFlow skipped: {err}")

        scan_summaries = []
        for scan_sym in scan_list:
            try:
                ci = self.get_json(f"/api/option-chain-contract-info?symbol={urllib.parse.quote(scan_sym)}")
                ex = (ci.get("expiryDates") or [None])[0]
                if not ex:
                    continue
                oc = self.get_json(f"/api/option-chain-v3?type=Indices&symbol={urllib.parse.quote(scan_sym)}&expiry={urllib.parse.quote(ex)}")
                ce_tot = ((oc.get("filtered") or {}).get("CE") or {}).get("totOI") or 0
                pe_tot = ((oc.get("filtered") or {}).get("PE") or {}).get("totOI") or 0
                s_spot = float((oc.get("records") or {}).get("underlyingValue") or 0)
                lot_sz = self.lookup_lot_size(scan_sym, ex)
                if not (ce_tot > 0 and pe_tot > 0 and s_spot > 0 and lot_sz > 0):
                    continue
                pcr_oi = pe_tot / ce_tot

                scan_ts = oc["records"]["timestamp"]
                now_dt = exchange_datetime(scan_ts)
                if not now_dt:
                    continue
                parts = str(ex).split("-")
                if len(parts) != 3 or parts[1].lower() not in MONTH_MAP:
                    continue
                m_num = MONTH_MAP[parts[1].lower()]
                exp_dt = datetime(int(parts[2]), m_num, int(parts[0]), 15, 30, 0, tzinfo=IST)
                if now_dt > exp_dt:
                    continue
                mins = max(5.0, (exp_dt - now_dt).total_seconds() / 60.0)
                yrs = mins / (365.0 * 24.0 * 60.0)

                rows_s = (oc.get("filtered") or {}).get("data") or []
                atm_row = min(rows_s, key=lambda r: abs(float(r.get("strikePrice") or 0) - s_spot)) if (rows_s and s_spot > 0) else {}
                atm_k = float(atm_row.get("strikePrice") or s_spot or 0)
                atm_ce = atm_row.get("CE") or {}
                atm_pe = atm_row.get("PE") or {}
                c_lp, p_lp = float(atm_ce.get("lastPrice") or 0), float(atm_pe.get("lastPrice") or 0)
                if not (c_lp > 0 and p_lp > 0 and atm_k > 0):
                    continue
                s_eff = atm_k + c_lp - p_lp
                quoted_iv = float(atm_ce.get("impliedVolatility") or atm_pe.get("impliedVolatility") or 0) / 100.0
                atm_iv = _solve_atm_iv("CE", c_lp, s_eff, atm_k, yrs, fallback=quoted_iv)
                if not (s_eff > 0 and math.isfinite(atm_iv) and atm_iv > 0):
                    continue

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

                bias = "BALANCED"
                if pe_chg > max(0, ce_chg * 1.15):
                    bias = "PE OI BUILD"
                elif ce_chg > max(0, pe_chg * 1.15):
                    bias = "CE OI BUILD"
                scan_summaries.append({"symbol": scan_sym, "timestamp": scan_ts, "expiry": ex, "pcrOi": pcr_oi, "netGex": net_gex, "verdict": bias})
            except FEED_ERRORS as err:
                logger.debug("Optional data unavailable (%s)", type(err).__name__)

        # Slow optional reports and cross-index scans must not age the quote
        # waiting to be submitted. Fetch the primary market inputs together,
        # with the timestamped chain last. Do no further network I/O before return.
        lot_size = self.lookup_lot_size(sym, expiry)
        # Deep NSE v14 Endpoints (each fault-isolated with crisp timeouts so 30s loop stays fast)
        raw_greeks = None
        try:
            raw_greeks = self.get_json(
                f"/api/NextApi/apiClient/OptionGreekApi?functionName=getOptionGreekTableData"
                f"&symbol={urllib.parse.quote(sym)}&params=expiryDate={urllib.parse.quote(expiry)}",
                timeout=10.0,
                referer="https://www.nseindia.in/market-data/option-greek",
            )
        except FEED_ERRORS as err:
            print(f"[WARN] OptionGreekApi skipped: {err}")

        try:
            raw_indices = self.get_json("/api/allIndices")
        except FEED_ERRORS:
            raw_indices = None

        try:
            market_status = self.get_json("/api/marketStatus")
        except FEED_ERRORS:
            market_status = None

        fut_idx = FUT_INDEX_MAP.get(sym, "")
        futures = None
        if fut_idx:
            try:
                futures = self.get_json(f"/api/liveEquity-derivatives?index={urllib.parse.quote(fut_idx)}")
            except FEED_ERRORS:
                futures = None

        # Keep the original points until the primary snapshot fixes the upper time bound.
        chart_idx = INDEX_NAME_MAP.get(sym) if asset_type.lower().startswith("ind") else None
        charts = {}
        for name in ("INDIA VIX", chart_idx):
            if not name:
                continue
            with self._cache_lock:
                cached = self._chart_cache.get(name)
            if cached and time.monotonic() - cached[0] < (20 if name == "NIFTY 50" else 60):
                charts[name] = cached[1]
                continue
            try:
                chart_url = "/api/chart-databyindex-dynamic?index=" + urllib.parse.quote(name)
                # A cached chart can end before the chain timestamp. Preserve the
                # existing poll cadence and only date observations by NSE prints.
                if name == "NIFTY 50":
                    chart_url += f"&_={time.time_ns() // 1_000_000}"
                raw = self.get_json(chart_url, timeout=12.0, referer="https://www.nseindia.in/")
                if raw.get("grapthData") and raw.get("identifier") == name:
                    charts[name] = raw
                    with self._cache_lock:
                        self._chart_cache[name] = (time.monotonic(), raw)
            except FEED_ERRORS as err:
                logger.debug("Chart unavailable for %s (%s)", name, type(err).__name__)

        # Keep all measurements, premiums and totals from the same response.
        primary, choice = self._fresh_chain(oc_url, sym, expiry)
        raw_oc, source_quote, asof, f_rows, target_strikes = primary
        spot = source_quote["spot"]
        chart_metrics = _extract_chart_metrics(charts.get(chart_idx), asof)
        vix_metrics = _extract_chart_metrics(charts.get("INDIA VIX"), asof)
        constituents = self._asof(("breadth", idx_name), constituents, asof)
        # The two NSE reports are updated on separate clocks.
        raw_sp_c = self._asof(("spurt-contracts",), raw_sp_c, asof)
        raw_sp_u = self._asof(("spurt-underlyings",), raw_sp_u, asof)
        try:
            oi_spurts = _extract_oi_spurts(raw_sp_c, raw_sp_u, sym, expiry) if raw_sp_c else None
        except FEED_ERRORS as err:
            logger.debug("OI spurt reports unavailable (%s)", type(err).__name__)
            oi_spurts = None
        gift_nifty = self._asof(("gift",), gift_nifty, asof, "timestmp")
        raw_indices = self._asof(("indices",), raw_indices, asof)
        raw_greeks = self._asof(("greeks", sym, expiry), raw_greeks, asof)
        if raw_greeks:
            expiry_num = datetime.strptime(expiry, "%d-%b-%Y").replace(tzinfo=IST).strftime("%d-%m-%Y")
            raw_greeks = dict(raw_greeks, data=[
                r for r in raw_greeks.get("data", []) if all(
                    not r.get(side) or (r[side].get("underlying") == sym
                    and r[side].get("expiryDate") in (expiry, expiry_num)
                    and r[side].get("strikePrice") == r.get("strikePrice")
                    and r[side].get("optionType") in (side, None)) for side in ("CE", "PE"))
            ])
        if exchange_datetime((preopen_fo or {}).get("timestamp")):
            if exchange_datetime(preopen_fo["timestamp"]).date() != asof.date():
                preopen_fo = None
        else:
            preopen_fo = None
        if futures:
            eligible = [r for r in futures.get("data", []) if r.get("underlying") == sym
                        and r.get("instrumentType") == "FUTIDX"
                        and (parse_nse_holiday_date(r.get("expiryDate") or "") or date.min) >= asof.date()]
            futures = dict(futures, data=eligible) if eligible else None
        futures = self._asof(("futures", sym), futures, asof)
        scans = {s["symbol"]: s for s in scan_summaries}
        scan_summaries = [it for name in scan_list
                          if (it := self._asof(("scan", name), scans.get(name), asof)) is not None]
        try:
            greek_lookup, greek_summary = _extract_option_greeks(raw_greeks, target_strikes)
        except FEED_ERRORS as err:
            logger.debug("Could not parse option Greeks (%s)", type(err).__name__)
            greek_lookup, greek_summary = {}, {}

        option_chain = {
            "records": {
                "timestamp": (raw_oc.get("records") or {}).get("timestamp"),
                "underlyingValue": spot,
                "expiryDates": (raw_oc.get("records") or {}).get("expiryDates") or [],
            },
            "filtered": {
                "CE": (raw_oc.get("filtered") or {}).get("CE"),
                "PE": (raw_oc.get("filtered") or {}).get("PE"),
                "data": f_rows,
            },
        }

        all_indices = None
        if raw_indices:
            all_indices = {
                "timestamp": raw_indices.get("timestamp"),
                "advances": raw_indices.get("advances"),
                "declines": raw_indices.get("declines"),
                "unchanged": raw_indices.get("unchanged"),
                "data": [
                    r for r in (raw_indices.get("data") or [])
                    if str(r.get("index") or r.get("indexSymbol") or "").upper() in KEEP_INDICES
                ],
            }

        return {
            "symbol": sym,
            "assetType": asset_type,
            "expiry": expiry,
            "lotSize": lot_size,
            "contractInfo": contract_info,
            "optionChain": option_chain,
            "sourceQuote": source_quote,
            "chainSource": choice,
            "entryIndex": entry_index_range(charts.get(chart_idx), source_quote) if sym == "NIFTY" else None,
            "fullChain": True,
            "allIndices": all_indices,
            "marketStatus": market_status,
            "futures": futures,
            "scanSummaries": scan_summaries,
            "greekLookup": greek_lookup,
            "greekSummary": greek_summary if greek_lookup and greek_summary.get("ts") else None,
            "constituents": constituents,
            "chartMetrics": chart_metrics,
            "vixMetrics": vix_metrics,
            "preOpenFo": preopen_fo,
            "rvPct": rv_pct,
            "rvAsOf": daily_meta.get("asOf") if rv_pct is not None else None,
            "mwpl": mwpl_info,
            "oiSpurts": oi_spurts,
            "giftNifty": gift_nifty,
            "smartMoney": smart_money,
            "liveInstFlow": live_inst_flow,
        }


def next_holiday_label(holidays: dict[date, str], today: date) -> str:
    future = sorted((d, desc) for d, desc in holidays.items() if d >= today)
    if not future:
        return "None listed"
    d, desc = future[0]
    return f"{d.strftime('%d-%b-%Y')} ({desc})"


def next_trading_open_dt(holidays: dict[date, str], from_dt: datetime) -> datetime:
    cand_date = from_dt.date()
    if (from_dt.hour, from_dt.minute, from_dt.second) >= (15, 45, 31) or cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    while cand_date.weekday() >= 5 or cand_date in holidays:
        cand_date = cand_date + timedelta(days=1)
    return datetime(cand_date.year, cand_date.month, cand_date.day, 9, 15, 0, tzinfo=IST)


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
                "scheduleText": "09:15-15:45 IST (expiring index 15:30)",
            },
            timeout=20,
        )
        return res.get("heartbeat") is True
    except FEED_ERRORS as err:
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
    if not token:
        raise RuntimeError("Refusing to start --server relay without APEX_TOKEN / --token configured.")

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
                req_tok = (self.headers.get("X-Apex-Token") or "").strip() or (qs.get("token") or [""])[0]
                if not hmac.compare_digest(req_tok.encode("utf-8"), token.encode("utf-8")):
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
                    bundle["foHolidays"] = {d.isoformat(): desc for d, desc in holidays.items()}
                    bundle["nextHoliday"] = next_holiday_label(holidays, now_ist().date())
                    bundle["scheduleText"] = "09:15-15:45 IST (expiring index 15:30)"
                    self._send_json(200, bundle)
                except FEED_ERRORS as err:
                    print(f"[RELAY] Bundle failed ({type(err).__name__})")
                    self._send_json(502, {"ok": False, "error": "Upstream data unavailable"})
                return
            self._send_json(404, {"ok": False, "error": "Not found"})

        def log_message(self, fmt, *args):
            safe_msg = re.sub(r"([?&]token=)[^&\s]*", r"\1***", fmt % args)
            print(f"[RELAY {now_ist().strftime('%H:%M:%S IST')}] " + safe_msg)

    srv = ThreadingHTTPServer((host, port), RelayHandler)
    print(f"[curl_cffi Relay] Listening on http://{host}:{port}/bundle (Zero Chrome needed, auth required!)")
    srv.serve_forever()


def parse_until_ist(until_str: str, ref_dt: datetime | None = None) -> tuple[int, int] | None:
    if not until_str:
        return None
    cleaned = until_str.strip().lower()
    if cleaned == "auto":
        ref = ref_dt or now_ist()
        return (12, 25) if (ref.hour, ref.minute) < (12, 5) else (15, 48)
    parts = cleaned.split(":")
    if len(parts) < 2:
        return None
    return int(parts[0]), int(parts[1])


def _is_strictly_outside_nse_window(now: datetime, holidays: dict[date, str]) -> bool:
    """True when no regular session, pre-open arm, EOD capture, or special-session check applies."""
    today = now.date()
    hhmmss = (now.hour, now.minute, now.second)
    is_weekend = today.weekday() >= 5
    is_holiday = today in holidays
    if not is_weekend and not is_holiday:
        return hhmmss < (8, 40, 0) or hhmmss > (15, 48, 0)
    return hhmmss < (9, 15, 0) or hhmmss > (20, 30, 0)


def run_push_loop(nse: NseCurlClient, cfg: dict, args):
    webapp_url = cfg["webapp_url"]
    token = cfg["token"]
    interval = max(10, int(cfg.get("interval", 30)))
    until_hm = parse_until_ist(getattr(args, "until_ist", "") or "", now_ist())
    max_minutes = int(getattr(args, "max_minutes", 0) or 0)
    started_mono = time.monotonic()
    exit_when_closed = bool(getattr(args, "exit_when_closed", False))
    if not webapp_url or not token:
        raise RuntimeError("Missing webapp_url or token (set in bridge_config.json or APEX_WEBAPP_URL/APEX_TOKEN env vars).")

    cached_hols = nse.read_cached_holidays()
    skip_initial_net = (
        exit_when_closed
        and not args.force
        and not args.once
        and _is_strictly_outside_nse_window(now_ist(), cached_hols)
    )
    holidays = cached_hols if skip_initial_net else nse.load_holidays()
    last_holiday_sync_day = now_ist().date()
    eod_final_sent_day: date | None = None
    last_heartbeat_state = ""
    attempted = confirmed = 0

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
        in_regular_hours = (9, 15, 0) <= hhmmss <= (15, 45, 30)
        in_preopen_arm = not is_weekend and not holiday_desc and (8, 40, 0) <= hhmmss < (9, 15, 0)

        should_stream = args.force or args.once
        if not should_stream:
            if not is_weekend and not holiday_desc and in_regular_hours:
                should_stream = True
            elif (is_weekend or holiday_desc) and (9, 15, 0) <= hhmmss <= (20, 30, 0):
                is_open, mkt_msg = nse.check_live_market_status()
                if is_open:
                    print(f"[SCHEDULER] Special trading session detected ({mkt_msg}) — AUTO ON!")
                    should_stream = True

        eod_attempt = False
        if not should_stream:
            if not is_weekend and not holiday_desc and (15, 45, 31) <= hhmmss <= (15, 48, 0) and eod_final_sent_day != today:
                print(f"[{now.strftime('%H:%M:%S')} IST] Capturing final EOD closing snapshot before auto-OFF...")
                eod_attempt = True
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

                if exit_when_closed and not in_preopen_arm:
                    print(f"[{now.strftime('%H:%M:%S')} IST] --exit-when-closed active outside trading window; stopping cleanly.")
                    break

                time.sleep(sleep_sec)
                continue

        last_heartbeat_state = ""
        attempted += 1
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

            bundle = nse.fetch_bundle(symbol, asset_type, expiry_mode, scan_symbols)
            bundle["token"] = token
            bundle["source"] = "CFFI-LIVE"
            bundle["foHolidays"] = {d.isoformat(): desc for d, desc in holidays.items()}
            bundle["nextHoliday"] = nex_hol
            bundle["scheduleText"] = "09:15-15:45 IST (expiring index 15:30)"

            if not push_snapshot(webapp_url, bundle, now_str):
                raise RuntimeError("Snapshot was not applied")
            if eod_attempt:
                eod_final_sent_day = today
            confirmed += 1
        except FEED_ERRORS as err:
            print(f"[{now_str} IST] Cycle warning: {err}")
            if args.once:
                sys.exit(1)

        if args.once:
            break

        elapsed = time.monotonic() - cycle_start
        time.sleep(max(2.0, interval - elapsed))

    if attempted:
        print(f"[BRIDGE] Confirmed {confirmed}/{attempted} snapshot requests.")
        if not confirmed:
            raise RuntimeError("No snapshots confirmed during this run")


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
    parser.add_argument("--until-ist", default="", help="Stop cleanly at IST HH:MM or 'auto' (12:25 midday handoff / 15:48 EOD)")
    parser.add_argument("--max-minutes", type=int, default=0, help="Graceful runtime limit in minutes")
    parser.add_argument("--exit-when-closed", action="store_true", help="Send standby heartbeat and exit if market closed/holiday")
    parser.add_argument("--smoke-test", action="store_true", help="Verify NSE curl_cffi live fetch without posting to Google Sheets")
    args = parser.parse_args()

    cfg = load_config(args)
    mode_env = os.environ.get("FEEDER_MODE", "").lower().strip()
    nse = NseCurlClient(impersonate=os.environ.get("CURL_IMPERSONATE", "chrome"), proxy_url=args.proxy)
    must_warm_now = bool(args.smoke_test or args.server or mode_env == "server" or args.force or args.once)
    skip_warm_closed = (
        not must_warm_now
        and bool(args.exit_when_closed)
        and _is_strictly_outside_nse_window(now_ist(), nse.read_cached_holidays())
    )
    if skip_warm_closed:
        print(f"[{now_ist().strftime('%H:%M:%S')} IST] Outside NSE session window (--exit-when-closed); skipping NSE warmup to avoid off-hours 403.")
    else:
        try:
            nse.warm(force=True)
            print(f"[curl_cffi] Warmed NSE Akamai session cleanly ({nse.impersonate}, {len(nse.session.cookies)} cookies, zero browser).")
        except FEED_ERRORS as err:
            if must_warm_now:
                raise
            print(f"[curl_cffi] Initial warmup deferred (will retry inside loop): {err}")

    if args.smoke_test:
        b = nse.fetch_bundle("NIFTY", "Indices", "AUTO_NEAREST", ["NIFTY", "BANKNIFTY", "FINNIFTY"])
        hols = nse.load_holidays(force_refresh=True)
        oc = b["optionChain"]
        cm = b.get("chartMetrics") or {}
        cs = b.get("constituents") or {}
        gs = b.get("greekSummary") or {}
        sm = b.get("smartMoney") or {}
        sp = b.get("oiSpurts") or {}
        li = b.get("liveInstFlow") or {}
        vm = b.get("vixMetrics") or {}
        po = b.get("preOpenFo") or {}
        mw = b.get("mwpl") or {}
        print(
            f"[SMOKE-TEST OK] Symbol={b['symbol']} Expiry={b['expiry']} Spot={oc['records']['underlyingValue']} "
            f"Rows={len(oc['filtered']['data'])} Scans={len(b['scanSummaries'])} Holidays={len(hols)} "
            f"| Greeks={len(b.get('greekLookup') or {})} (IV-VWAP={gs.get('ivVsVwap')}, Volga={gs.get('avgVolga')}) "
            f"| Const={cs.get('advances')}/{cs.get('declines')} FFMC-Up={cs.get('ffmcUpPct')}% "
            f"| ChartER15={cm.get('er15m')} ORB={cm.get('orb15Low')}-{cm.get('orb15High')} VIX5m={vm.get('dSpot5m')} "
            f"| PreOpen={po.get('advances')}/{po.get('declines')}(BS={po.get('buySellRatio')}) RV={b.get('rvPct')}% NearBan={len(mw.get('nearBan') or [])} "
            f"| Spurts={len(sp.get('strikeTags') or {})} FII-Cash={sm.get('fiiCashNet')} InstBlk={li.get('blockNetCr')}Cr SymOpt={li.get('symOptCr')}Cr O/T={li.get('foOrdersToTrade')}x RelOpt={li.get('idxOptPremRelPct')}%"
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
