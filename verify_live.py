"""Read-only integration check. Requires Node.js, curl_cffi and a configured bridge."""

import json
import subprocess
import urllib.request
from pathlib import Path

from apex_bridge import http_json, read_sheet_config
from apex_curl_cffi_feeder import NseCurlClient, load_config


def main():
    settings = load_config(None)
    url, token = settings["webapp_url"], settings["token"]
    if not token or not url.startswith("https://script.google.com/macros/s/"):
        raise SystemExit("Configure the Apps Script URL and bridge token first.")
    # Older deployments interpret every authenticated POST as a market update.
    with urllib.request.urlopen(url, timeout=15) as response:
        if json.load(response).get("bridgeVersion") != 2:
            raise SystemExit("Deploy the current Apps Script before using the POST bridge.")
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
