"""Read-only integration check. Requires Node.js, curl_cffi and a configured bridge."""

import json
import re
import subprocess
import time
import urllib.request
from datetime import datetime
from decimal import Decimal
from pathlib import Path

from apex_bridge import http_json, read_sheet_config
from apex_curl_cffi_feeder import NseCurlClient, load_config


def exchange_time(clock):
    return datetime.strptime(clock + "+0530", "%H:%M:%S%z")


def check_entry_audit(quote, exchange_ms):
    """Check the selected publication and any paper entry against its recorded receipts."""
    audit = quote["inputAudit"]
    raw = quote["sourceQuote"]
    if quote.get("source") == "CFFI-LIVE":
        source = audit.get("chainSource") or {}
        clocks = source.get("publications") or {}
        selected = source.get("selected")
        if clocks.get(selected) != raw["timestamp"] or any(
                int(datetime.strptime(ts + "+0530", "%d-%b-%Y %H:%M:%S%z").timestamp()) * 1000 > exchange_ms
                for ts in clocks.values() if ts):
            raise SystemExit("The selected NSE publication is missing or older than another valid response.")
        print(f"Selected {selected} from {clocks}", flush=True)
    entry = audit.get("entry") or {}
    if entry.get("limitMs") != 30000 or not isinstance(entry.get("entered"), bool):
        raise SystemExit("Missing paper entry guard.")
    print(f'Paper entry check: {entry.get("reason")}', flush=True)
    if not entry["entered"]:
        return
    decision = entry["decisionMs"]
    if not (quote["syncMs"] <= decision and 0 <= decision - exchange_ms == entry["ageMs"] <= 30000
            and 0 <= entry["priorAgeMs"] <= 30000 and 0 < exchange_ms - entry["priorTickMs"] <= 75000
            and entry["bid"] > entry["priorAsk"] > 0 and entry["volumeDelta"] > 0):
        raise SystemExit("Paper entry failed freshness or premium follow-through checks.")
    side = entry["side"]
    sign = 1 if side == "CE" else -1
    if side not in ("CE", "PE") or sign * entry["dSpot5m"] <= 0:
        raise SystemExit("Paper entry lacks five-minute directional support.")
    if raw["symbol"] == "NIFTY":
        latest, index = entry["latestIndex"], audit["indexCheck"]
        stamp = datetime.strptime(latest["timestamp"] + "+0530", "%d-%b-%Y %H:%M:%S%z")
        index_ms = int(stamp.timestamp()) * 1000
        movement = (index["low"] > entry["priorHigh"] and latest["high"] >= index["low"] if side == "CE"
                    else index["high"] < entry["priorLow"] and latest["low"] <= index["high"])
        if not (index["confirmed"] and exchange_ms <= index_ms <= raw["receivedMs"]
                and 0 <= decision - index_ms <= 10000 and sign * entry["dSpot1m"] > 0 and movement):
            raise SystemExit("NIFTY direction or latest index clock disagrees with the entry.")


def check_source_quote(quote, row):
    """Never compare two different HTTP requests as if they were one NSE publication."""
    raw = quote.get("sourceQuote")
    if not raw:
        if quote.get("source") == "CFFI-LIVE":
            raise SystemExit("Live feeder quote missing its original exchange observation.")
        print("No original NSE observation for this feed. Only checking the sheet.", flush=True)
        return
    expected = {
        "symbol": row["symbol"], "expiry": quote["expiry"], "timestamp": quote["nse"],
        "spot": row["spot"], "strike": row["strike"], "call": quote["call"],
        "put": quote["put"], "total": row["atm"],
    }
    if any(raw.get(k) != value for k, value in expected.items()):
        raise SystemExit("Original NSE response differs from the saved quote or tape.")
    tick = datetime.strptime(raw["timestamp"] + "+0530", "%d-%b-%Y %H:%M:%S%z")
    audit = quote.get("inputAudit") or {}
    stats = audit.get("totals", {})
    keys = ("strikes", "ce", "pe", "ceChange", "peChange", "ceVol", "peVol")
    if not all(isinstance(stats.get(k), int) for k in keys) or stats["strikes"] <= 0:
        raise SystemExit("Missing verified expiry totals.")
    if (row.get("callOi"), row.get("putOi"), row.get("netChange")) != (
            stats["ce"], stats["pe"], stats["peChange"] - stats["ceChange"]):
        raise SystemExit("Recorded open interest disagrees with the verified expiry.")
    lags = {}
    times = dict(audit["times"])
    if row["symbol"] == "NIFTY":
        index = audit.get("indexCheck") or {}
        if not isinstance(index.get("confirmed"), bool):
            raise SystemExit("Missing NIFTY ATM confirmation status.")
        if index["confirmed"] and (times.get("chart") != raw["timestamp"] or not index.get("count")
                                   or not 0 < index["low"] <= index["high"]):
            raise SystemExit("NIFTY ATM confirmation lacks same-second chart evidence.")
        print(index.get("reason"), flush=True)
    times.update({scan["symbol"]: scan["timestamp"] for scan in audit.get("scans", [])})
    for key, stamp in times.items():
        if not stamp:
            lags[key] = None
            continue
        minute = stamp.count(":") == 1
        dt = datetime.strptime(stamp + (":00" if minute else "") + "+0530", "%d-%b-%Y %H:%M:%S%z")
        lag = int((tick - dt).total_seconds())
        if dt.date() != tick.date() or not (59 if minute else 0) <= lag <= 180:
            raise SystemExit(f"Out-of-bounds {key} clock.")
        lags[key] = lag
    print(f'{stats["strikes"]} strikes. Net OI change {stats["peChange"] - stats["ceChange"]}. '
          f'Input lags in seconds {lags}', flush=True)
    exchange_ms = int(tick.timestamp()) * 1000
    age = raw["receivedMs"] - exchange_ms
    sync = quote["syncMs"] - exchange_ms
    if age < 0 or age != raw["ageMs"] or sync < age or sync // 1000 != row["age"]:
        raise SystemExit("Exchange, feeder receipt and Apps Script sync clocks disagree.")
    check_entry_audit(quote, exchange_ms)
    print(f"Same NSE observation verified. Age at fetch {age / 1000:.3f}s, "
          f"fetch to sync {(sync - age) / 1000:.3f}s, age at sync {sync / 1000:.3f}s.", flush=True)


def check_display(alignment, revision):
    """Reconcile the actual terminal cells, recorded tick and Apps Script state."""
    row = alignment["tail"][-1]
    quote = alignment["quote"]
    if quote.get("revision") != revision or row["cycle"] != quote.get("cycle"):
        raise SystemExit("The recorded tick and current Apps Script state are out of sync.")
    if row["time"] != quote["nse"].split()[-1] or row["strike"] != quote["strike"]:
        raise SystemExit("The exchange timestamp or ATM strike differs from the tape.")
    check_source_quote(quote, row)
    premium = Decimal(str(quote["call"])) + Decimal(str(quote["put"]))
    if premium != Decimal(str(quote["atm"])) or premium != Decimal(str(row["atm"])):
        raise SystemExit("ATM call + put differs from the recorded price.")
    if row["gap"] != (quote["gap"] or "") or row["atmDelta"] != ("" if quote["delta"] is None else quote["delta"]):
        raise SystemExit("Quote and tape changes disagree.")
    synced = exchange_time(quote["sync"])
    exchange = exchange_time(row["time"])
    if not (0 <= (synced - exchange).total_seconds() == quote["age"] == row["age"]):
        raise SystemExit("Sync age differs from the NSE and sync times.")
    if alignment["sync"] != f'#{row["cycle"]} · {row["age"]}s':
        raise SystemExit("The displayed cycle or sync age disagrees with the tape.")
    for key in ("spot", "atm"):
        expected = f'{row[key]:.2f}'
        if row[key + "Delta"] != "":
            expected += f' ({row[key + "Delta"]:+.2f})'
        if alignment[key] != expected:
            raise SystemExit(f"Displayed {key} value or change disagrees with the tape.")
    print(f'{quote["nse"]} IST, ATM {row["strike"]}: {quote["call"]} + {quote["put"]} = {premium}, '
          f'age at sync {row["age"]}s. Terminal values verified.', flush=True)


def check_workbook(url, token, revision):
    """Only call the authenticated diagnostics supported by the installed release."""
    layout = http_json(url, {"action": "layoutStatus", "token": token}, timeout=75)
    if layout.get("revision") != revision or not layout.get("installed"):
        raise SystemExit("PERFORMANCE is missing or the deployed revision changed.")
    info, report = layout["info"], layout["performance"]
    if not (0 <= layout["timeline"] == info["distinct"] <= info["raw"]):
        raise SystemExit("Distinct tick count differs from the terminal chart source.")
    if not (0 <= report["wins"] <= report["trades"] and report["drawdown"] <= 0):
        raise SystemExit("Invalid paper report totals.")
    if layout["labels"][:2] != [f"Sessions\n{report['days']}", f"Trades\n{report['trades']}"]:
        raise SystemExit("Rendered performance metrics disagree with the journal and archive.")
    for prefix, source in (("OI & Change-in-OI", "BUYER_RADAR!A30:E51"),
                           ("⚡ Dealer Net Gamma", "BUYER_RADAR!H30:K51"),
                           ("Buyer Conviction Timeline", "PERFORMANCE!K2:M2402")):
        charts = [c for c in layout["charts"] if (c.get("title") or "").startswith(prefix)]
        if len(charts) != 1 or charts[0]["ranges"] != [source]:
            raise SystemExit(f"Check number of charts and source range for {prefix}.")
    alignment = layout.get("alignment") or {}
    tail = alignment.get("tail", [])
    if info["raw"] and not tail:
        raise SystemExit("Await the first accepted tick on this deployment.")
    if info.get("mismatches"):
        raise SystemExit("Recorded ATM changes or exchange intervals disagree with the tape.")
    if tail:
        check_display(alignment, revision)
    if len(tail) == 2:
        old, new = tail
        if new["gap"] != "":
            gap = (exchange_time(new["time"]) - exchange_time(old["time"])).total_seconds()
            if new["gap"] != gap or gap <= 0:
                raise SystemExit("Exchange interval differs from the two tape timestamps.")
            for key in ("spot", "atm"):
                diff = Decimal(str(new[key])) - Decimal(str(old[key]))
                if diff != Decimal(str(new[key + "Delta"])):
                    raise SystemExit(f"Tape change for {key} differs from its consecutive prices.")
            print(f"Verified exchange gap {gap:g}s and observed spot and ATM changes.", flush=True)
    print(f"{revision}: dashboard, three chart sources, distinct ticks and paper counts verified.", flush=True)


def main():
    settings = load_config(None)
    url, token = settings["webapp_url"], settings["token"]
    if not token or not url.startswith("https://script.google.com/macros/s/"):
        raise SystemExit("Configure the Apps Script URL and bridge token first.")
    # Older deployments interpret every authenticated POST as a market update.
    # A cached response can advertise the preceding version after an in-place deployment.
    with urllib.request.urlopen(f"{url}?check={time.time_ns()}", timeout=20) as response:
        health = json.load(response)
        if health.get("bridgeVersion") != 2:
            raise SystemExit("Deploy the current Apps Script before using the POST bridge.")
    source = Path(__file__).with_name("Code.gs").read_text(encoding="utf-8")
    match = re.search(r"^const BUILD_ID = '([^']+)';", source, re.MULTILINE)
    if not match or health.get("revision") != match[1]:
        raise SystemExit("The live web app and local Apps Script revisions differ.")
    check_workbook(url, token, match[1])
    cfg = read_sheet_config(url, token)
    state = http_json(url, {"action": "state", "token": token})
    if "token" in state["config"]:
        raise SystemExit("Bridge returned a credential in the state response.")
    print(f"Bridge v2: {cfg['symbol']}, last cycle {state.get('cycle')}, {state.get('statusLabel')}", flush=True)
    client = NseCurlClient()
    bundle = client.fetch_bundle(cfg["symbol"], cfg["assetType"], cfg["expiryMode"], cfg["scanSymbols"])
    # Only market data and instrument selection go into Node. No journal or secrets.
    payload = {"bundle": bundle, "symbol": cfg["symbol"], "expiryMode": cfg["expiryMode"],
               "lotSizeOverride": cfg.get("lotSizeOverride")}
    subprocess.run(
        ["node", str(Path(__file__).with_name("checks") / "snapshot.js")],
        input=json.dumps(payload, allow_nan=False).encode(),
        check=True,
    )


if __name__ == "__main__":
    main()
