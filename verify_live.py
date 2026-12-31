"""Read-only integration check. Requires Node.js, curl_cffi and a configured bridge."""

import json
import re
import subprocess
import urllib.request
from pathlib import Path

from apex_bridge import http_json, read_sheet_config
from apex_curl_cffi_feeder import NseCurlClient, load_config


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
    print(f"{revision}: dashboard, three chart sources, distinct ticks and paper counts verified.", flush=True)


def main():
    settings = load_config(None)
    url, token = settings["webapp_url"], settings["token"]
    if not token or not url.startswith("https://script.google.com/macros/s/"):
        raise SystemExit("Configure the Apps Script URL and bridge token first.")
    # Older deployments interpret every authenticated POST as a market update.
    with urllib.request.urlopen(url, timeout=15) as response:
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
