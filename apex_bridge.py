"""Apps Script bridge shared by the headless and Chrome feeders."""

import json
import time
import urllib.request


def http_json(url: str, data: dict, timeout: float = 35.0, retries: int = 3) -> dict:
    """Keep credentials in the POST body and never log a response body or redirect URL."""
    body = json.dumps(data, allow_nan=False).encode("utf-8")
    headers = {"Content-Type": "application/json; charset=utf-8"}
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=timeout) as response:
                result = json.load(response)
            if not isinstance(result, dict) or result.get("ok") is not True:
                error = result.get("error") if isinstance(result, dict) else None
                if error in ("Unauthorized: invalid token", "Lock busy, skipped tick",
                             "Stale or future NSE tick", "Incomplete option chain, expiry or NSE timestamp",
                             "NSE timestamp or ATM quote mismatch", "Incomplete NSE expiry totals or inconsistent strikes",
                             "Missing contract lot size. Check NSE lot data or set Lot Size Override."):
                    raise RuntimeError(error)
                raise RuntimeError("Apps Script rejected the request or returned an invalid response")
            return result
        except (OSError, ValueError) as exc:
            if attempt + 1 == retries:
                raise RuntimeError(f"Bridge request failed ({type(exc).__name__})") from None
            time.sleep(2.0 * (attempt + 1))
    raise ValueError("Expected at least one bridge request attempt")


def read_sheet_config(webapp_url: str, token: str) -> dict:
    cfg = http_json(webapp_url, {"action": "config", "token": token}, timeout=15)
    if not all(isinstance(cfg.get(k), str) and cfg[k].strip() for k in ("symbol", "assetType", "expiryMode")):
        raise RuntimeError("Incomplete Apps Script configuration")
    return cfg


def push_snapshot(webapp_url: str, bundle: dict, now_str: str) -> bool:
    result = http_json(webapp_url, bundle, timeout=40)
    if result.get("skipped"):
        print(f"[{now_str} IST] Skipped snapshot: {result['skipped']}")
        # A retry after a lost response may already have committed this exact tick.
        return result["skipped"] == "Duplicate NSE tick"
    if not result.get("cycle"):
        raise RuntimeError("Bridge did not confirm a snapshot cycle")
    print(
        f"[{now_str} IST] Cycle #{result['cycle']} | {result.get('symbol')} {result.get('expiry')} "
        f"| Spot={result.get('spot')} | CE={result.get('ceScore')} PE={result.get('peScore')} "
        f"| {result.get('verdict')} | GAS {result.get('latencyMs')}ms"
    )
    return True
