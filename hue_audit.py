#!/usr/bin/env python3
"""Analyze the bridge dump and produce a human-readable audit report."""

import json
from pathlib import Path
from collections import Counter, defaultdict

DUMP = Path(__file__).parent / "dumps" / "latest.json"
REPORT = Path(__file__).parent / "audit_report.md"


def main():
    data = json.loads(DUMP.read_text())

    config = data.get("config", {})
    whitelist = data.get("whitelist", {})
    lights = data.get("lights", {})
    groups = data.get("groups", {})
    scenes = data.get("scenes", {})
    rules = data.get("rules", {})
    sensors = data.get("sensors", {})
    resourcelinks = data.get("resourcelinks", {})

    lines = []
    lines.append("# Hue Bridge Audit Report")
    lines.append("")
    lines.append(f"Bridge: {config.get('name')} | Model: {config.get('modelid')} | "
                 f"API: {config.get('apiversion')} | Firmware: {config.get('swversion')}")
    lines.append("")

    # Whitelist
    lines.append("## Whitelist (registered apps)")
    lines.append("")
    lines.append("| Token (first 12 chars) | Name | Created | Last used |")
    lines.append("|---|---|---|---|")
    for token, info in whitelist.items():
        name = info.get("name", "?")
        created = info.get("create date", "?")
        last = info.get("last use date", "?")
        lines.append(f"| {token[:12]}... | {name} | {created} | {last} |")
    lines.append("")

    # Groups
    lines.append("## Groups (rooms/zones/lightgroups)")
    lines.append("")
    lines.append("| ID | Name | Type | Lights |")
    lines.append("|---|---|---|---|")
    for gid, g in groups.items():
        gtype = g.get("type", "?")
        gname = g.get("name", "?")
        glights = ", ".join(g.get("lights", [])) or "(none)"
        lines.append(f"| {gid} | {gname} | {gtype} | {glights} |")
    lines.append("")

    # Scenes analysis
    lines.append("## Scenes")
    lines.append("")
    scene_types = Counter(s.get("type", "?") for s in scenes.values())
    lines.append(f"Total: {len(scenes)} | Types: {dict(scene_types)}")
    lines.append("")

    # Scenes referenced by resourcelinks (hidden/Labs scenes)
    resourcelink_scene_refs = set()
    for rl in resourcelinks.values():
        links = rl.get("links", [])
        for link in links:
            if "/scenes/" in link:
                sid = link.split("/scenes/")[-1]
                resourcelink_scene_refs.add(sid)

    # Scenes by app/owner
    scene_owners = defaultdict(list)
    for sid, s in scenes.items():
        owner = "unknown"
        if "appdata" in s and s["appdata"]:
            appdata = s["appdata"]
            owner = appdata.get("app", "appdata(unknown)")
        elif sid in resourcelink_scene_refs:
            owner = "resourcelink/hidden"
        elif s.get("type") == "Groupscene":
            owner = "groupscene"
        else:
            owner = "lightscene"
        scene_owners[owner].append(sid)

    lines.append("### Scenes by owner/type")
    lines.append("")
    for owner, sids in sorted(scene_owners.items()):
        lines.append(f"- **{owner}**: {len(sids)} scenes")
    lines.append("")

    # Scenes with appdata
    lines.append("### Scenes with appdata (third-party app scenes)")
    lines.append("")
    lines.append("| ID | Name | App | Version |")
    lines.append("|---|---|---|---|")
    for sid, s in scenes.items():
        appdata = s.get("appdata")
        if appdata:
            app = appdata.get("app", "?")
            ver = appdata.get("version", "?")
            name = s.get("name", "?")
            lines.append(f"| {sid} | {name} | {app} | {ver} |")
    lines.append("")

    # Scenes referencing non-existent groups/lights
    lines.append("### Scenes referencing missing groups or lights")
    lines.append("")
    orphan_scenes = []
    for sid, s in scenes.items():
        issues = []
        if s.get("type") == "Groupscene":
            gid = s.get("group", "")
            if gid and gid not in groups:
                issues.append(f"group {gid} missing")
        for lid in s.get("lights", []):
            if lid not in lights:
                issues.append(f"light {lid} missing")
        if issues:
            orphan_scenes.append((sid, s.get("name", "?"), "; ".join(issues)))
    if orphan_scenes:
        lines.append("| Scene ID | Name | Issue |")
        lines.append("|---|---|---|")
        for sid, name, issue in orphan_scenes:
            lines.append(f"| {sid} | {name} | {issue} |")
    else:
        lines.append("(none)")
    lines.append("")

    # Resourcelinks
    lines.append("## Resourcelinks")
    lines.append("")
    lines.append("| ID | Name | Type | Class | Links |")
    lines.append("|---|---|---|---|---|")
    for rid, rl in resourcelinks.items():
        name = rl.get("name", "?")
        rtype = rl.get("type", "?")
        rclass = rl.get("classid", "?")
        links = ", ".join(rl.get("links", []))
        lines.append(f"| {rid} | {name} | {rtype} | {rclass} | {links} |")
    lines.append("")

    # Rules analysis
    lines.append("## Rules")
    lines.append("")
    lines.append(f"Total: {len(rules)}")
    lines.append("")

    # Rules by owner
    rule_owners = Counter()
    for r in rules.values():
        owner = r.get("owner", "?")
        rule_owners[owner] += 1
    lines.append("### Rules by owner token")
    lines.append("")
    for owner, count in rule_owners.most_common():
        wl_name = whitelist.get(owner, {}).get("name", "(not in whitelist)")
        lines.append(f"- {owner[:16]}... ({wl_name}): {count} rules")
    lines.append("")

    # Rules referencing missing scenes/sensors/groups
    lines.append("### Rules referencing missing resources")
    lines.append("")
    orphan_rules = []
    for rid, r in rules.items():
        issues = []
        # Check body actions for scene/group/sensor references
        body = r.get("body", {})
        if "scene" in body:
            sid = body["scene"]
            if sid not in scenes:
                issues.append(f"scene {sid} missing")
        if "group" in body:
            gid = str(body["group"])
            if gid not in groups:
                issues.append(f"group {gid} missing")
        # Check conditions for sensor references
        for cond in r.get("conditions", []):
            addr = cond.get("address", "")
            if "/sensors/" in addr:
                sid = addr.split("/sensors/")[1].split("/")[0]
                if sid not in sensors:
                    issues.append(f"sensor {sid} missing")
        if issues:
            orphan_rules.append((rid, r.get("name", "?"), "; ".join(issues)))
    if orphan_rules:
        lines.append("| Rule ID | Name | Issue |")
        lines.append("|---|---|---|")
        for rid, name, issue in orphan_rules:
            lines.append(f"| {rid} | {name} | {issue} |")
    else:
        lines.append("(none)")
    lines.append("")

    # Sensors
    lines.append("## Sensors")
    lines.append("")
    sensor_types = Counter(s.get("type", "?") for s in sensors.values())
    lines.append(f"Total: {len(sensors)} | Types: {dict(sensor_types)}")
    lines.append("")

    # Sensors by app/owner
    lines.append("### CLIP sensors (virtual, created by apps/formulas)")
    lines.append("")
    lines.append("| ID | Name | Type | Model | Manufacturer |")
    lines.append("|---|---|---|---|---|")
    for sid, s in sensors.items():
        if s.get("type", "").startswith("CLIP"):
            name = s.get("name", "?")
            stype = s.get("type", "?")
            model = s.get("modelid", "?")
            mfr = s.get("manufacturername", "?")
            lines.append(f"| {sid} | {name} | {stype} | {model} | {mfr} |")
    lines.append("")

    REPORT.write_text("\n".join(lines))
    print(f"Report saved to {REPORT}")
    print(f"Length: {len(lines)} lines")


if __name__ == "__main__":
    main()
