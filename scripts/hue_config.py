"""Shared config: bridge connection details from bridge_token.json in the repo root."""

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG_FILE = ROOT / "bridge_token.json"
DUMP_DIR = ROOT / "dumps"
DEFAULT_IP = "192.168.1.251"


def load_config() -> dict:
    return json.loads(CONFIG_FILE.read_text()) if CONFIG_FILE.exists() else {}


def bridge_ip() -> str:
    return load_config().get("ip", DEFAULT_IP)


def load_token() -> str | None:
    return load_config().get("token")
