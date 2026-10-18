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
  GET,PUT /api/localstate    — persists UI state (orderings, sequences, button configs)

Config: bridge_token.json in the repo root contains:
  ip, token (v1 API key), entertainment_token (v2 hue-application-key),
  clientkey (optional, for entertainment streaming),
  ha_url, ha_token (optional, for Home Assistant integration).
"""

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import httpx
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles

CONFIG_FILE = Path(__file__).parent.parent / "bridge_token.json"
LOCALSTATE_FILE = Path(__file__).parent.parent / "hue_state.json"
STATIC_DIR = Path(__file__).parent / "static"

# Shared async client; verify=False because the bridge uses a self-signed cert.
_client: httpx.AsyncClient | None = None


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global _client
    _client = httpx.AsyncClient(verify=False, timeout=10.0)
    yield
    await _client.aclose()
    _client = None


app = FastAPI(title="Hue Config", lifespan=lifespan)

# bridge_token.json is re-read only when its mtime changes.
_config_cache: tuple[float, dict] | None = None


def load_config() -> dict:
    global _config_cache
    mtime = CONFIG_FILE.stat().st_mtime
    if _config_cache is None or _config_cache[0] != mtime:
        _config_cache = (mtime, json.loads(CONFIG_FILE.read_text()))
    return _config_cache[1]


def bridge_ip() -> str:
    return load_config()["ip"]


def v1_token() -> str:
    return load_config()["token"]


def v2_key() -> str:
    return load_config().get("entertainment_token", v1_token())


def http_client() -> httpx.AsyncClient:
    return _client


def json_or_502(r: httpx.Response) -> JSONResponse:
    """Serialize a bridge response; bridge occasionally returns non-JSON."""
    try:
        return JSONResponse(r.json(), status_code=r.status_code)
    except ValueError:
        return JSONResponse({"detail": "Non-JSON response from bridge"}, status_code=502)


# ─────────────────────────────────────────────────────────────
# v1 API proxy: /api/v1/{path} -> http://bridge/api/{token}/{path}
# ─────────────────────────────────────────────────────────────
@app.api_route("/api/v1/{path:path}", methods=["GET", "PUT", "POST", "DELETE"])
async def v1_proxy(path: str, request: Request) -> Any:
    url = f"http://{bridge_ip()}/api/{v1_token()}/{path}"
    body = await request.body() if request.method in ("PUT", "POST") else None
    client = http_client()
    try:
        r = await client.request(request.method, url, content=body, headers={"Content-Type": "application/json"})
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Bridge error: {e}")
    return json_or_502(r)


# ─────────────────────────────────────────────────────────────
# v2 API proxy: /api/v2/{path} -> https://bridge/clip/v2/resource/{path}
# ─────────────────────────────────────────────────────────────
@app.api_route("/api/v2/{path:path}", methods=["GET", "PUT", "POST", "DELETE"])
async def v2_proxy(path: str, request: Request) -> Any:
    url = f"https://{bridge_ip()}/clip/v2/resource/{path}"
    headers = {"hue-application-key": v2_key(), "Content-Type": "application/json"}
    body = await request.body() if request.method in ("PUT", "POST") else None
    client = http_client()
    try:
        r = await client.request(request.method, url, content=body, headers=headers)
    except httpx.HTTPError as e:
        raise HTTPException(502, f"Bridge error: {e}")
    return json_or_502(r)


# ─────────────────────────────────────────────────────────────
# Full bridge state
# ─────────────────────────────────────────────────────────────
async def fetch_scene_lightstates(scenes: dict) -> dict[str, dict]:
    """Fetch per-scene lightstates concurrently (capped — the bridge is a
    small embedded device; unbounded concurrency drops requests)."""
    token = v1_token()
    ip = bridge_ip()
    client = http_client()
    semaphore = asyncio.Semaphore(8)

    async def scene_detail(sid: str) -> tuple[str, dict]:
        try:
            async with semaphore:
                r = await client.get(f"http://{ip}/api/{token}/scenes/{sid}")
            detail = r.json()
        except (httpx.HTTPError, ValueError):
            return sid, {}
        return sid, detail if isinstance(detail, dict) else {}

    details = await asyncio.gather(*(scene_detail(sid) for sid in list(scenes.keys())[:200]))
    return {sid: d["lightstates"] for sid, d in details if "lightstates" in d}


@app.get("/api/state")
async def full_state(scene_details: bool = True) -> Any:
    """Fetch all v1 resources, plus per-scene lightstates and v2 entertainment.

    GET /api/{token} returns every resource type in one round-trip but omits
    scene lightstates, so those are fetched concurrently per-scene.
    Pass ?scene_details=0 to skip them — the frontend then calls
    /api/scene_lightstates separately for progressive loading.
    """
    token = v1_token()
    ip = bridge_ip()
    client = http_client()

    try:
        r = await client.get(f"http://{ip}/api/{token}")
        data = r.json()
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(502, f"Bridge error: {e}")

    resources = ["lights", "groups", "scenes", "rules", "sensors", "resourcelinks", "schedules"]
    result: dict[str, Any] = {res: data.get(res, {}) for res in resources}
    cfg = data.get("config", {})
    result["config"] = cfg
    result["whitelist"] = cfg.get("whitelist", {})

    scenes = result.get("scenes", {})
    if scene_details:
        for sid, lightstates in (await fetch_scene_lightstates(scenes)).items():
            scenes[sid]["lightstates"] = lightstates

    # v2 entertainment configurations
    try:
        r = await client.get(
            f"https://{ip}/clip/v2/resource/entertainment_configuration",
            headers={"hue-application-key": v2_key()},
        )
        result["entertainment_configurations"] = r.json().get("data", [])
    except (httpx.HTTPError, ValueError) as e:
        result["entertainment_configurations"] = []
        result["entertainment_error"] = str(e)

    return result


@app.get("/api/scene_lightstates")
async def scene_lightstates() -> Any:
    """Return {scene_id: lightstates} for all scenes (progressive loading)."""
    token = v1_token()
    ip = bridge_ip()
    client = http_client()
    try:
        r = await client.get(f"http://{ip}/api/{token}/scenes")
        scenes = r.json()
    except (httpx.HTTPError, ValueError) as e:
        raise HTTPException(502, f"Bridge error: {e}")
    return await fetch_scene_lightstates(scenes)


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
    client = http_client()
    try:
        r = await client.post(url, json=body, headers={"Authorization": f"Bearer {ha_token}"})
    except httpx.HTTPError as e:
        raise HTTPException(502, f"HA error: {e}")
    if r.headers.get("content-type", "").startswith("application/json"):
        return JSONResponse(r.json(), status_code=r.status_code)
    return JSONResponse({"status": "ok"}, status_code=r.status_code)


# ─────────────────────────────────────────────────────────────
# Bridge v2 eventstream proxy (SSE)
# ─────────────────────────────────────────────────────────────
@app.get("/api/events")
async def event_stream(request: Request):
    """Stream the bridge's CLIP v2 eventstream to the frontend as SSE.

    The bridge serves text/event-stream at /eventstream/clip/v2. We forward
    only `data:` payload lines; the client applies light/group updates to
    its local state without polling.
    """
    ip = bridge_ip()
    headers = {"hue-application-key": v2_key(), "Accept": "text/event-stream"}

    async def gen():
        client = httpx.AsyncClient(verify=False, timeout=None)
        try:
            async with client.stream("GET", f"https://{ip}/eventstream/clip/v2", headers=headers) as r:
                async for line in r.aiter_lines():
                    if await request.is_disconnected():
                        break
                    if line.startswith("data:"):
                        yield f"{line}\n\n"
        finally:
            await client.aclose()

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


# ─────────────────────────────────────────────────────────────
# Local UI state (ordering, sequences, button configs)
# ─────────────────────────────────────────────────────────────
@app.get("/api/localstate")
async def get_localstate() -> Any:
    """Return the persisted UI state dict ({localStorage key: raw string})."""
    try:
        return json.loads(LOCALSTATE_FILE.read_text())
    except (ValueError, OSError):
        return {}


@app.put("/api/localstate")
async def put_localstate(request: Request) -> Any:
    """Persist the UI state dict. Written atomically via tmp+rename so a
    crash mid-write can't truncate the file."""
    data = await request.json()
    if not isinstance(data, dict):
        raise HTTPException(400, "Expected a JSON object")
    tmp = LOCALSTATE_FILE.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data))
    tmp.replace(LOCALSTATE_FILE)
    return {"ok": True}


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
    # Stamp asset links with file mtimes so browsers don't serve stale
    # cached copies after the frontend files change on disk.
    html = (STATIC_DIR / "index.html").read_text()
    css_v = int((STATIC_DIR / "style.css").stat().st_mtime)
    js_v = int((STATIC_DIR / "app.js").stat().st_mtime)
    return html.replace("/static/style.css", f"/static/style.css?v={css_v}") \
               .replace("/static/app.js", f"/static/app.js?v={js_v}")


app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")


if __name__ == "__main__":
    uvicorn.run(app, host="127.0.0.1", port=8088)
