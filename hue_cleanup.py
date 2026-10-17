#!/usr/bin/env python3
"""Clean up bridge resources: remove whitelist entries and/or effects."""

import json
import sys
from pathlib import Path
from qhue import Bridge, QhueException

CONFIG_FILE = Path(__file__).parent / "bridge_token.json"
BRIDGE_IP = json.loads(CONFIG_FILE.read_text()).get("ip", "192.168.1.251")


def load_token():
    return json.loads(CONFIG_FILE.read_text())["token"]


def main():
    token = load_token()
    b = Bridge(BRIDGE_IP, token)

    action = sys.argv[1] if len(sys.argv) > 1 else "dry-run"

    if action == "remove-whitelist":
        # Remove Google Home token
        dump = json.loads((Path(__file__).parent / "dumps" / "latest.json").read_text())
        whitelist = dump.get("whitelist", {})
        gh_tokens = [t for t, info in whitelist.items()
                     if "actions-on-google" in info.get("name", "")]

        if not gh_tokens:
            print("No Google Home token found in whitelist")
            return

        for t in gh_tokens:
            print(f"Removing whitelist entry: {t} ({whitelist[t].get('name')})")
            try:
                result = b.config.whitelist[t](http_method="delete")
                print(f"  Result: {result}")
            except QhueException as e:
                print(f"  Error: {e}")

    elif action == "show-effect":
        # Show details of a specific effect resourcelink
        rid = sys.argv[2]
        dump = json.loads((Path(__file__).parent / "dumps" / "latest.json").read_text())
        resourcelinks = dump.get("resourcelinks", {})
        scenes = dump.get("scenes", {})
        rules = dump.get("rules", {})
        sensors = dump.get("sensors", {})
        groups = dump.get("groups", {})

        rl = resourcelinks.get(rid)
        if not rl:
            print(f"Resourcelink {rid} not found")
            return

        print(f"Effect: {rl.get('name')} (resourcelink {rid})")
        links = rl.get("links", [])
        scene_ids = []
        rule_ids = []
        sensor_ids = []
        group_ids = []
        for link in links:
            if "/scenes/" in link:
                scene_ids.append(link.split("/scenes/")[-1])
            elif "/rules/" in link:
                rule_ids.append(link.split("/rules/")[-1])
            elif "/sensors/" in link:
                sensor_ids.append(link.split("/sensors/")[-1])
            elif "/groups/" in link:
                group_ids.append(link.split("/groups/")[-1])

        for gid in group_ids:
            g = groups.get(gid, {})
            print(f"  Group {gid}: {g.get('name')} ({g.get('type')})")

        print(f"  Sensors: {sensor_ids}")
        for sid in sensor_ids:
            s = sensors.get(sid, {})
            print(f"    Sensor {sid}: {s.get('name')} ({s.get('modelid')})")

        print(f"  Scenes: {len(scene_ids)}")
        for sid in scene_ids:
            s = scenes.get(sid, {})
            print(f"    Scene {sid}: {s.get('name')}")

        print(f"  Rules: {len(rule_ids)}")
        for rid_ in rule_ids:
            r = rules.get(rid_, {})
            print(f"    Rule {rid_}: {r.get('name')}")

    elif action == "delete-effect":
        # Delete an effect: resourcelink + its scenes + rules + unique sensors
        rid = sys.argv[2]
        dump = json.loads((Path(__file__).parent / "dumps" / "latest.json").read_text())
        resourcelinks = dump.get("resourcelinks", {})
        sensors = dump.get("sensors", {})

        rl = resourcelinks.get(rid)
        if not rl:
            print(f"Resourcelink {rid} not found")
            return

        links = rl.get("links", [])
        scene_ids = []
        rule_ids = []
        sensor_ids = []
        for link in links:
            if "/scenes/" in link:
                scene_ids.append(link.split("/scenes/")[-1])
            elif "/rules/" in link:
                rule_ids.append(link.split("/rules/")[-1])
            elif "/sensors/" in link:
                sensor_ids.append(link.split("/sensors/")[-1])

        # Find which sensors are shared with other resourcelinks
        all_other_sensor_refs = set()
        for other_rid, other_rl in resourcelinks.items():
            if other_rid == rid:
                continue
            for link in other_rl.get("links", []):
                if "/sensors/" in link:
                    all_other_sensor_refs.add(link.split("/sensors/")[-1])

        shared_sensors = [s for s in sensor_ids if s in all_other_sensor_refs]
        unique_sensors = [s for s in sensor_ids if s not in all_other_sensor_refs]

        print(f"Deleting effect: {rl.get('name')} (resourcelink {rid})")
        print(f"  Scenes to delete: {len(scene_ids)}")
        print(f"  Rules to delete: {len(rule_ids)}")
        print(f"  Sensors to delete: {len(unique_sensors)} (shared, keeping: {shared_sensors})")
        print()

        # Delete rules first
        for rule_id in rule_ids:
            try:
                result = b.rules[rule_id](http_method="delete")
                print(f"  Deleted rule {rule_id}: {result}")
            except QhueException as e:
                print(f"  Error deleting rule {rule_id}: {e}")

        # Delete scenes
        for scene_id in scene_ids:
            try:
                result = b.scenes[scene_id](http_method="delete")
                print(f"  Deleted scene {scene_id}: {result}")
            except QhueException as e:
                print(f"  Error deleting scene {scene_id}: {e}")

        # Delete unique sensors
        for sensor_id in unique_sensors:
            try:
                result = b.sensors[sensor_id](http_method="delete")
                print(f"  Deleted sensor {sensor_id}: {result}")
            except QhueException as e:
                print(f"  Error deleting sensor {sensor_id}: {e}")

        # Delete resourcelink last
        try:
            result = b.resourcelinks[rid](http_method="delete")
            print(f"  Deleted resourcelink {rid}: {result}")
        except QhueException as e:
            print(f"  Error deleting resourcelink {rid}: {e}")

        print()
        print(f"Freed: {len(rule_ids)} rules, {len(scene_ids)} scenes, {len(unique_sensors)} sensors")

    elif action == "dry-run":
        print("Dry run mode. Use 'remove-whitelist', 'show-effect <id>', or 'delete-effect <id>'")
        return

    else:
        print(f"Unknown action: {action}")
        print("Use 'remove-whitelist', 'show-effect <id>', or 'delete-effect <id>'")


if __name__ == "__main__":
    main()
