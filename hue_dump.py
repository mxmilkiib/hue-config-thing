#!/usr/bin/env python3
"""Register with the Hue Bridge and dump its full configuration to JSON."""

import json
import sys
from datetime import datetime
from pathlib import Path

from qhue import Bridge, QhueException

CONFIG_FILE = Path(__file__).parent / "bridge_token.json"
DUMP_DIR = Path(__file__).parent / "dumps"

# CLIP API is served on port 80 (http). The IP comes from bridge_token.json
# when present; the fallback is used for initial registration.
BRIDGE_IP = (
    json.loads(CONFIG_FILE.read_text()).get("ip", "192.168.1.251")
    if CONFIG_FILE.exists()
    else "192.168.1.251"
)

# Resources to dump, in order
RESOURCES = [
    "config",
    "lights",
    "groups",
    "scenes",
    "schedules",
    "rules",
    "sensors",
    "resourcelinks",
    "whitelist",
]


def register():
    """Register a new app token with the bridge (requires button press)."""
    import requests

    print("Sending registration request (button should have been pressed)...")
    url = f"http://{BRIDGE_IP}/api"
    payload = {"devicetype": "hue-audit#script"}
    resp = requests.post(url, json=payload, verify=False, timeout=10)
    data = resp.json()

    if isinstance(data, list) and "success" in data[0]:
        token = data[0]["success"]["username"]
        CONFIG_FILE.write_text(json.dumps({"ip": BRIDGE_IP, "token": token}, indent=2))
        print(f"Registered. Token saved to {CONFIG_FILE}")
        return token
    else:
        print(f"Registration failed: {data}")
        sys.exit(1)


def load_token():
    if CONFIG_FILE.exists():
        return json.loads(CONFIG_FILE.read_text())["token"]
    return None


def main():
    import urllib3

    urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

    token = load_token()
    if not token:
        token = register()

    b = Bridge(BRIDGE_IP, token)

    # Verify token works
    try:
        test = b.config()
    except QhueException as e:
        print(f"Token invalid or bridge unreachable: {e}")
        sys.exit(1)

    # Dump everything
    DUMP_DIR.mkdir(exist_ok=True)
    timestamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    dump = {}
    for res in RESOURCES:
        try:
            if res == "whitelist":
                # whitelist is nested under config
                continue
            dump[res] = b.__getattr__(res)()
            print(f"  {res}: {len(dump[res]) if isinstance(dump[res], dict) else 'ok'}")
        except QhueException as e:
            print(f"  {res}: ERROR - {e}")
            dump[res] = {"error": str(e)}

    # Extract whitelist from config
    if "config" in dump and "whitelist" in dump["config"]:
        dump["whitelist"] = dump["config"]["whitelist"]
        print(f"  whitelist: {len(dump['whitelist'])}")

    dump_file = DUMP_DIR / f"bridge_dump_{timestamp}.json"
    dump_file.write_text(json.dumps(dump, indent=2, sort_keys=True))
    print(f"\nFull dump saved to {dump_file}")

    # Also save a latest symlink/copy
    latest = DUMP_DIR / "latest.json"
    latest.write_text(json.dumps(dump, indent=2, sort_keys=True))
    print(f"Latest copy saved to {latest}")


if __name__ == "__main__":
    main()
