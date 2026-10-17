#!/usr/bin/env python3
"""Register an Entertainment API client key with the Hue bridge.

This requires pressing the bridge button first.
The clientkey is needed for DTLS streaming on port 2100.
"""

import json
import requests
from pathlib import Path

CONFIG_FILE = Path(__file__).parent / "bridge_token.json"
BRIDGE_IP = json.loads(CONFIG_FILE.read_text()).get("ip", "192.168.1.251")


def main():
    import urllib3
    urllib3.disable_warnings()

    existing = json.loads(CONFIG_FILE.read_text())
    token = existing["token"]

    # The v2 API requires a separate registration that includes a clientkey.
    # We need to create a new application key with generateclientkey=true.
    # This requires the bridge button to be pressed.

    print("Sending registration request (button should have been pressed)...")
    url = f"https://{BRIDGE_IP}/api"
    payload = {
        "devicetype": "hue-entertainment#ha-sequencer",
        "generateclientkey": True,
    }
    resp = requests.post(url, json=payload, verify=False, timeout=10)
    data = resp.json()

    if isinstance(data, list) and "success" in data[0]:
        success = data[0]["success"]
        new_token = success["username"]
        client_key = success.get("clientkey")
        print(f"New token: {new_token}")
        print(f"Client key: {client_key}")

        # Save both
        existing["entertainment_token"] = new_token
        existing["clientkey"] = client_key
        CONFIG_FILE.write_text(json.dumps(existing, indent=2))
        print(f"Saved to {CONFIG_FILE}")
        print()
        print("Use these in the HA Hue Entertainment Sequencer integration:")
        print(f"  Application key (token): {new_token}")
        print(f"  Client key: {client_key}")
    else:
        print(f"Registration failed: {data}")
        print("Make sure you pressed the bridge button within the last 30 seconds.")


if __name__ == "__main__":
    main()
