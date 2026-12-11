"""The /ship settings for the Python scripts: the same merged JSON as `node ship-config.cjs`, so there is one
source of truth (SHIP_CONFIG, else ~/.ship/config.json, else the built-in defaults of ship-config.cjs)."""
from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path

HERE = Path(__file__).resolve().parent
_cache: dict[str, dict] = {}


def load_config() -> dict:
    key = os.environ.get("SHIP_CONFIG", "")
    if key not in _cache:
        res = subprocess.run(
            ["node", str(HERE / "ship-config.cjs")], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30
        )
        if res.returncode != 0:
            raise SystemExit(f"ERROR: {res.stderr.strip()[:300] or 'ship-config.cjs failed'}")
        _cache[key] = json.loads(res.stdout)
    return _cache[key]
