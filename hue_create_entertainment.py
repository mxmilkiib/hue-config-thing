#!/usr/bin/env python3
"""Create Entertainment Areas on the Hue bridge via the v2 API."""

import json
import requests
from pathlib import Path

CONFIG = json.loads((Path(__file__).parent / "bridge_token.json").read_text())
BRIDGE_IP = CONFIG.get("ip", "192.168.1.251")
TOKEN = CONFIG["token"]

BASE = f"https://{BRIDGE_IP}/clip/v2/resource"
HEADERS = {"hue-application-key": TOKEN}
VERIFY = False


def get_entertainment_services():
    """Map device RID -> entertainment service RID."""
    r = requests.get(f"{BASE}/entertainment", headers=HEADERS, verify=VERIFY)
    return {s["owner"]["rid"]: s["id"] for s in r.json()["data"]}


def get_lights():
    """Map v1 light ID -> (light RID, device RID, name)."""
    r = requests.get(f"{BASE}/light", headers=HEADERS, verify=VERIFY)
    result = {}
    for l in r.json()["data"]:
        v1_id = l["id_v1"].replace("/lights/", "")
        result[v1_id] = {
            "light_rid": l["id"],
            "device_rid": l["owner"]["rid"],
            "name": l["metadata"]["name"],
        }
    return result


def create_entertainment_area(name, light_v1_ids, lights, ent_services):
    """Create an entertainment configuration using entertainment service RIDs."""
    service_locations = []
    n = len(light_v1_ids)
    for i, lid in enumerate(light_v1_ids):
        light = lights[lid]
        device_rid = light["device_rid"]
        ent_rid = ent_services[device_rid]
        # Spread lights: x=-1..1 (left-right), y=-1..1 (back-front), z=0..1 (floor-ceiling)
        x = round(-1.0 + (2.0 * i / max(n - 1, 1)), 2)
        y = 0.0
        z = 0.5
        service_locations.append({
            "service": {"rid": ent_rid, "rtype": "entertainment"},
            "positions": [{"x": x, "y": y, "z": z}],
        })

    payload = {
        "metadata": {"name": name},
        "configuration_type": "music",
        "locations": {"service_locations": service_locations},
        "stream_proxy_mode": "auto",
    }

    r = requests.post(f"{BASE}/entertainment_configuration",
                      headers=HEADERS, json=payload, verify=VERIFY)
    print(f"Create '{name}': {r.status_code}")
    resp = r.json()
    if resp.get("errors"):
        print(f"  Errors: {json.dumps(resp['errors'], indent=2)}")
    if resp.get("data"):
        for d in resp["data"]:
            print(f"  ID: {d.get('id', d.get('rid', 'unknown'))}")
    return resp


def main():
    import urllib3
    urllib3.disable_warnings()

    lights = get_lights()
    ent_services = get_entertainment_services()

    # Loving room: lights 18, 9, 2, 12, 6, 17, 7, 5
    loving_room_lights = ["18", "9", "2", "12", "6", "17", "7", "5"]
    print(f"\n=== Creating Entertainment Area: Loving room ({len(loving_room_lights)} lights) ===")
    create_entertainment_area("Loving room", loving_room_lights, lights, ent_services)

    # Bedroom: lights 19, 3, 8, 16, 15, 14, 11, 1, 13
    bedroom_lights = ["19", "3", "8", "16", "15", "14", "11", "1", "13"]
    print(f"\n=== Creating Entertainment Area: Bedroom ({len(bedroom_lights)} lights) ===")
    create_entertainment_area("Bedroom", bedroom_lights, lights, ent_services)

    # Verify
    print("\n=== Entertainment configurations ===")
    r = requests.get(f"{BASE}/entertainment_configuration", headers=HEADERS, verify=VERIFY)
    for ec in r.json().get("data", []):
        print(f"  {ec['id']}: {ec['metadata']['name']} ({len(ec.get('channels', []))} channels, status={ec.get('status')})")


if __name__ == "__main__":
    main()
