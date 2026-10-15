#!/usr/bin/env python3
"""Hue Bridge configuration web app.

FastAPI backend that proxies to the Hue bridge v1/v2 API
and can call Home Assistant services for entertainment control.

Context: The bridge (BSB002 v2 round, IP 192.168.1.251) had its rule table
fill to ~186/200 after several apps created many scenes, rules, and animated
effects, causing Hue Essentials to fail. This backend provides a unified
API for the frontend (static/index.html) to manage all bridge resources.

Endpoints:
  GET  /                     — serves static/index.html (the frontend)
  GET  /api/state            — full bridge snapshot (all v1 resources + v2 entertainment)
  GET  /api/config           — bridge IP and HA config info (no secrets)
  ANY  /api/v1/{path}        — proxies to bridge CLIP v1 API (HTTP, token in URL)
  ANY  /api/v2/{path}        — proxies to bridge CLIP v2 API (HTTPS, hue-application-key)
  POST /api/ha/service/{d}/{s} — calls a Home Assistant service (for entertainment control)

Config: bridge_token.json in the repo root contains:
  ip, token (v1 API key), entertainment_token (v2 hue-application-key),
  clientkey (optional, for entertainment streaming),
  ha_url, ha_token (optional, for Home Assistant integration).
"""

import json
import urllib3
from pathlib import Path
from typing import Any

import requests
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)

CONFIG_FILE = Path(__file__).parent.parent / "bridge_token.json"
STATIC_DIR = Path(__file__).parent / "static"

app = FastAPI(title="hue-config-thing")


def load_config() -> dict:
    return json.loads(CONFIG_FILE.read_text())


def bridge_ip() -> str:
    return load_config()["ip"]


def v1_token() -> str:
    return load_config()["token"]


def v2_key() -> str:
    return load_config().get("entertainment_token", v1_token())


def client_key() -> str | None:
    return load_config().get("clientkey")


# ─────────────────────────────────────────────────────────────
# v1 API proxy: /api/v1/{path} -> http://bridge/api/{token}/{path}
# ─────────────────────────────────────────────────────────────
@app.api_route("/api/v1/{path:path}", methods=["GET", "PUT", "POST", "DELETE"])
async def v1_proxy(path: str, request: Request) -> Any:
    url = f"http://{bridge_ip()}/api/{v1_token()}/{path}"
    method = request.method
    body = None
    if method in ("PUT", "POST"):
        body = await request.body()

    try:
        r = requests.request(method, url, data=body, headers={"Content-Type": "application/json"}, timeout=10)
        return JSONResponse(r.json(), status_code=r.status_code)
    except requests.RequestException:
        raise HTTPException(502, "Bridge request failed")


# ─────────────────────────────────────────────────────────────
# v2 API proxy: /api/v2/{path} -> https://bridge/clip/v2/resource/{path}
# ─────────────────────────────────────────────────────────────
@app.api_route("/api/v2/{path:path}", methods=["GET", "PUT", "POST", "DELETE"])
async def v2_proxy(path: str, request: Request) -> Any:
    url = f"https://{bridge_ip()}/clip/v2/resource/{path}"
    headers = {"hue-application-key": v2_key(), "Content-Type": "application/json"}
    method = request.method
    body = None
    if method in ("PUT", "POST"):
        body = await request.body()

    try:
        r = requests.request(method, url, data=body, headers=headers, verify=False, timeout=10)
        return JSONResponse(r.json(), status_code=r.status_code)
    except requests.RequestException:
        raise HTTPException(502, "Bridge request failed")


# ─────────────────────────────────────────────────────────────
# Full bridge state (cached dump for initial load)
# ─────────────────────────────────────────────────────────────
@app.get("/api/state")
async def full_state() -> Any:
    """Fetch all v1 resources in one round-trip set."""
    token = v1_token()
    ip = bridge_ip()
    resources = ["lights", "groups", "scenes", "rules", "sensors", "resourcelinks", "schedules"]
    result: dict[str, Any] = {}

    # Config + whitelist
    try:
        r = requests.get(f"http://{ip}/api/{token}/config", timeout=10)
        r.raise_for_status()
        cfg = r.json()
        if not isinstance(cfg, dict) or "error" in cfg:
            raise HTTPException(502, "Bridge rejected the config request")
        result["config"] = cfg
        result["whitelist"] = cfg.get("whitelist", {})
    except (requests.RequestException, ValueError):
        raise HTTPException(502, "Could not load bridge config")

    for res in resources:
        try:
            r = requests.get(f"http://{ip}/api/{token}/{res}", timeout=10)
            r.raise_for_status()
            data = r.json()
            if not isinstance(data, dict) or "error" in data:
                raise HTTPException(502, f"Bridge rejected the {res} request")
            result[res] = data
        except (requests.RequestException, ValueError):
            raise HTTPException(502, f"Could not load bridge {res}")

    # Fetch scene lightstates (not included in list endpoint)
    scenes = result.get("scenes", {})
    for sid in list(scenes.keys())[:200]:  # fetch lightstates for all scenes (up to 200)
        try:
            r = requests.get(f"http://{ip}/api/{token}/scenes/{sid}", timeout=5)
            detail = r.json()
            if isinstance(detail, dict) and "lightstates" in detail:
                scenes[sid]["lightstates"] = detail["lightstates"]
        except requests.RequestException:
            pass

    # v2 entertainment configurations
    try:
        r = requests.get(
            f"https://{ip}/clip/v2/resource/entertainment_configuration",
            headers={"hue-application-key": v2_key()}, verify=False, timeout=10,
        )
        r.raise_for_status()
        data = r.json()
        if data.get("errors"):
            raise ValueError("Bridge rejected Entertainment request")
        result["entertainment_configurations"] = data["data"]
    except (requests.RequestException, ValueError, KeyError):
        result["entertainment_configurations"] = []
        result["entertainment_error"] = "Entertainment areas could not be loaded"

    return result


# ─────────────────────────────────────────────────────────────
# HA service proxy (optional, for entertainment sequencer)
# ─────────────────────────────────────────────────────────────
@app.post("/api/ha/service/{domain}/{service}")
async def ha_service(domain: str, service: str, request: Request) -> Any:
    """Call a Home Assistant service. Requires HA URL and token in config."""
    cfg = load_config()
    ha_url = cfg.get("ha_url")
    ha_token = cfg.get("ha_token")
    if not ha_url or not ha_token:
        raise HTTPException(400, "HA URL or token not configured")

    body = await request.json()
    url = f"{ha_url}/api/services/{domain}/{service}"
    try:
        r = requests.post(url, json=body, headers={"Authorization": f"Bearer {ha_token}"}, timeout=10)
        return JSONResponse(r.json() if r.headers.get("content-type", "").startswith("application/json") else {"status": "ok"}, status_code=r.status_code)
    except requests.RequestException as e:
        raise HTTPException(502, f"HA error: {e}")


# ─────────────────────────────────────────────────────────────
# Config endpoint (returns bridge info, no secrets)
# ─────────────────────────────────────────────────────────────
@app.get("/api/config")
async def config_info() -> Any:
    cfg = load_config()
    return {
        "bridge_ip": cfg.get("ip"),
        "ha_url": cfg.get("ha_url", ""),
        "ha_configured": bool(cfg.get("ha_url") and cfg.get("ha_token")),
    }


# ─────────────────────────────────────────────────────────────
# Serve frontend
# ─────────────────────────────────────────────────────────────
@app.get("/", response_class=HTMLResponse)
async def index() -> str:
    return (STATIC_DIR / "index.html").read_text()


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8088)
