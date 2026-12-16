# /// script
# requires-python = ">=3.11"
# dependencies = []
#
# [tool.orcaslicer.plugin]
# name = "SpoolKeep Filament Sync"
# description = "Syncs filament presets from your SpoolKeep server directly into OrcaSlicer with instant hot-reload and 1-click toolhead slot assignment."
# author = "SpoolKeep"
# version = "1.0.0"
# ///

from __future__ import annotations

import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import orca
from orca.pages import PagesPluginCapabilityBase
from orca.script import ScriptPluginCapabilityBase

DEFAULT_SERVER_URL = "https://filament.043684.xyz"
BUNDLE_ID = "spoolkeep"
DEFAULT_CONFIG = {
    "serverUrl": DEFAULT_SERVER_URL,
    "autoSyncOnLoad": True,
    "includeArchived": False,
}


def _orca_data_dir() -> Path:
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "OrcaSlicer"
        return Path.home() / "AppData" / "Roaming" / "OrcaSlicer"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "OrcaSlicer"
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        return Path(xdg) / "OrcaSlicer"
    return Path.home() / ".config" / "OrcaSlicer"


def _active_preset_folder(data_dir: Path) -> str:
    conf_path = data_dir / "OrcaSlicer.conf"
    try:
        if conf_path.is_file():
            raw = json.loads(conf_path.read_text(encoding="utf-8"))
            folder = str(raw.get("app", {}).get("preset_folder", "")).strip()
            if folder and "/" not in folder and "\\" not in folder and folder not in (".", ".."):
                return folder
    except Exception:
        pass
    return "default"


def _local_bundle_dir() -> Path:
    data_dir = _orca_data_dir()
    user_folder = _active_preset_folder(data_dir)
    return data_dir / "user" / user_folder / "_local" / BUNDLE_ID


def _http_get_json(url: str, timeout: int = 15) -> Any:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/json",
            "User-Agent": "SpoolKeep-OrcaSlicer-Plugin/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _clean_server_url(raw: str) -> str:
    url = str(raw or "").strip().rstrip("/")
    if not url:
        return DEFAULT_SERVER_URL
    if not url.startswith("http://") and not url.startswith("https://"):
        url = "https://" + url
    return url


def _normalize_preset_for_local_bundle(preset: dict[str, Any]) -> dict[str, Any]:
    out = dict(preset)
    # Local bundle presets are loaded via PresetCollection::load_presets; ensure
    # required fields are present and clean.
    out.setdefault("type", "filament")
    out.setdefault("from", "User")
    out.setdefault("instantiation", "true")
    return out


def sync_spoolkeep_presets(server_url: str, include_archived: bool = False) -> dict[str, Any]:
    base_url = _clean_server_url(server_url)
    query = "?includeArchived=1" if include_archived else ""
    manifest = _http_get_json(f"{base_url}/api/orca/presets{query}")
    presets = manifest.get("presets", [])

    spools_by_id: dict[str, dict[str, Any]] = {}
    try:
        spools = _http_get_json(f"{base_url}/api/spools")
        if isinstance(spools, list):
            for s in spools:
                if isinstance(s, dict) and s.get("id"):
                    spools_by_id[str(s["id"])] = s
    except Exception:
        pass

    bundle_dir = _local_bundle_dir()
    filament_dir = bundle_dir / "filament"
    filament_dir.mkdir(parents=True, exist_ok=True)

    written_files: set[str] = set()
    preset_names: list[str] = []
    summary_items: list[dict[str, Any]] = []

    for item in presets:
        filename = str(item.get("filename") or "").strip()
        preset_json = item.get("json")
        if not filename or not isinstance(preset_json, dict):
            continue
        safe_name = os.path.basename(filename)
        if not safe_name.endswith(".json"):
            safe_name += ".json"

        clean_preset = _normalize_preset_for_local_bundle(preset_json)
        target_path = filament_dir / safe_name
        target_path.write_text(json.dumps(clean_preset, indent=2) + "\n", encoding="utf-8")
        written_files.add(safe_name)

        preset_name = str(clean_preset.get("name") or safe_name[:-5])
        preset_names.append(preset_name)

        spool = spools_by_id.get(str(item.get("spoolId") or ""), {})
        net_w = float(spool.get("netWeight") or 1000)
        used_w = spool.get("usedWeight")
        used_pct = float(spool.get("usedPercentage") or 0)
        rem_g = max(0, round(net_w - float(used_w))) if used_w is not None else max(0, round(net_w * (1 - used_pct / 100.0)))
        rem_pct = max(0, min(100, round(100 - used_pct)))

        color_arr = clean_preset.get("default_filament_colour") or ["#7F8C8D"]
        color_hex = color_arr[0] if isinstance(color_arr, list) and color_arr else "#7F8C8D"
        type_arr = clean_preset.get("filament_type") or ["PLA"]
        mat_type = type_arr[0] if isinstance(type_arr, list) and type_arr else "PLA"
        vendor_arr = clean_preset.get("filament_vendor") or ["Generic"]
        vendor = vendor_arr[0] if isinstance(vendor_arr, list) and vendor_arr else "Generic"
        nozzle_arr = clean_preset.get("nozzle_temperature") or ["210"]
        bed_arr = clean_preset.get("textured_plate_temp") or ["60"]

        summary_items.append({
            "spoolId": item.get("spoolId"),
            "spoolmanId": item.get("spoolmanId"),
            "name": preset_name,
            "bundlePresetName": f"_local/{BUNDLE_ID}/{preset_name}",
            "vendor": vendor,
            "material": spool.get("type") or mat_type,
            "colorHex": color_hex,
            "nozzleTemp": nozzle_arr[0] if isinstance(nozzle_arr, list) and nozzle_arr else str(nozzle_arr),
            "bedTemp": bed_arr[0] if isinstance(bed_arr, list) and bed_arr else str(bed_arr),
            "remainingGrams": rem_g,
            "remainingPct": rem_pct,
            "stock": spool.get("stock", 1),
        })

    # Prune deleted/archived presets that no longer exist in SpoolKeep
    removed_count = 0
    for existing in filament_dir.glob("*.json"):
        if existing.name not in written_files:
            try:
                existing.unlink()
                removed_count += 1
            except Exception:
                pass

    now_ts = int(time.time())
    metadata_path = bundle_dir / "bundle_metadata.json"
    imported_time = now_ts
    try:
        if metadata_path.is_file():
            prev_meta = json.loads(metadata_path.read_text(encoding="utf-8"))
            imported_time = int(prev_meta.get("imported_time") or now_ts)
    except Exception:
        pass

    metadata = {
        "id": BUNDLE_ID,
        "name": "SpoolKeep",
        "version": "1.0.0",
        "description": f"Synced from {base_url}",
        "author": "SpoolKeep",
        "imported_time": imported_time,
        "updated_time": now_ts,
        "print_presets": [],
        "filament_presets": sorted(preset_names),
        "printer_presets": [],
    }
    metadata_path.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")

    # Hot-reload directly inside the running OrcaSlicer UI (no restart needed!)
    reloaded = False
    reload_error = None
    try:
        orca.host.preset.bundles.reload_local(BUNDLE_ID)
        reloaded = True
    except Exception as exc:
        reload_error = str(exc)

    return {
        "ok": True,
        "serverUrl": base_url,
        "count": len(summary_items),
        "removed": removed_count,
        "reloaded": reloaded,
        "reloadError": reload_error,
        "bundleDir": str(bundle_dir),
        "syncedAt": time.strftime("%H:%M:%S"),
        "presets": summary_items,
    }


def _assign_preset_to_slot(slot_number: int, preset_name: str, bundle_preset_name: str) -> dict[str, Any]:
    candidates = [bundle_preset_name, preset_name]
    last_err = None
    for candidate in candidates:
        try:
            tx = orca.host.preset.filament.begin_update(int(slot_number), candidate)
            res = tx.commit()
            return {"ok": True, "slot": int(slot_number), "preset": candidate, "result": repr(res)}
        except Exception as exc:
            last_err = str(exc)
    return {"ok": False, "slot": int(slot_number), "error": last_err or "Could not assign preset"}


def _load_cap_config(cap: Any) -> dict[str, Any]:
    cfg = dict(DEFAULT_CONFIG)
    try:
        raw = cap.get_config()
        if raw:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                cfg.update(parsed)
    except Exception:
        pass
    cfg["serverUrl"] = _clean_server_url(cfg.get("serverUrl", DEFAULT_SERVER_URL))
    return cfg


PAGE_HTML = r"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>SpoolKeep</title>
<style>
  :root {
    --bg: #121513; --card: #1b201c; --card2: #242a25; --border: #364038;
    --text: #e6ebe6; --muted: #98a299; --accent: #337150; --accent2: #418f65;
    --err: #ff8a80;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 13px; }
  .top { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 14px; padding-bottom: 12px; border-bottom: 1px solid var(--border); }
  .title { font-size: 18px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent2); display: inline-block; }
  .bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  input[type="text"], input[type="search"] { background: var(--card); border: 1px solid var(--border); color: var(--text); border-radius: 8px; padding: 7px 10px; font-size: 13px; outline: none; }
  input[type="text"]:focus, input[type="search"]:focus { border-color: var(--accent2); }
  button { border: 1px solid var(--border); background: var(--card2); color: var(--text); border-radius: 8px; padding: 7px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
  button:hover { border-color: var(--accent2); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.primary:hover { background: var(--accent2); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  label.chk { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: 12px; cursor: pointer; }
  .status { font-size: 12px; color: var(--muted); margin-bottom: 12px; }
  .status.err { color: var(--err); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
  .card-head { display: flex; align-items: center; gap: 10px; }
  .swatch { width: 28px; height: 28px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.2); flex-shrink: 0; }
  .name { font-weight: 700; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .meta { font-size: 11px; color: var(--muted); }
  .slots { display: flex; gap: 5px; align-items: center; }
  .slots span { font-size: 11px; color: var(--muted); margin-right: 2px; }
  .slot-btn { padding: 3px 8px; font-size: 11px; border-radius: 6px; }
</style>
</head>
<body>
  <div class="top">
    <div class="title"><span class="dot"></span> SpoolKeep Filament Sync</div>
    <div style="display:flex;gap:8px;align-items:center;">
      <button id="syncBtn" class="primary">Sync Now</button>
    </div>
  </div>

  <div class="bar">
    <input id="urlInput" type="text" style="flex:1;min-width:240px;font-family:monospace;" placeholder="https://filament.043684.xyz" />
    <button id="saveBtn">Save URL</button>
    <label class="chk"><input id="autoSync" type="checkbox" /> Auto-sync on startup</label>
    <label class="chk"><input id="inclArch" type="checkbox" /> Include archived</label>
  </div>

  <div class="bar">
    <input id="searchInput" type="search" style="flex:1;min-width:220px;" placeholder="Filter synced spools by brand, name, or material..." />
  </div>

  <div id="status" class="status">Connecting to plugin...</div>
  <div id="grid" class="grid"></div>

<script>
  let allPresets = [];

  function setStatus(msg, isErr) {
    const el = document.getElementById('status');
    el.textContent = msg;
    el.className = isErr ? 'status err' : 'status';
  }

  function render() {
    const q = (document.getElementById('searchInput').value || '').trim().toLowerCase();
    const list = q
      ? allPresets.filter(p => `${p.vendor} ${p.name} ${p.material}`.toLowerCase().includes(q))
      : allPresets;
    const grid = document.getElementById('grid');
    if (!list.length) {
      grid.innerHTML = '<div style="color:var(--muted);padding:12px 0;">No synced filaments to show. Click Sync Now.</div>';
      return;
    }
    grid.innerHTML = '';
    for (const p of list) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="card-head">
          <div class="swatch" style="background:${p.colorHex || '#7F8C8D'}"></div>
          <div style="min-width:0;flex:1;">
            <div class="name" title="${p.name}">${p.name}</div>
            <div class="meta">${p.material} · ${p.nozzleTemp}°C / ${p.bedTemp}°C · ${p.remainingGrams}g (${p.remainingPct}%)</div>
          </div>
        </div>
        <div class="slots">
          <span>Assign:</span>
          <button class="slot-btn" data-slot="1">E1</button>
          <button class="slot-btn" data-slot="2">E2</button>
          <button class="slot-btn" data-slot="3">E3</button>
          <button class="slot-btn" data-slot="4">E4</button>
        </div>`;
      card.querySelectorAll('.slot-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          orca.postMessage({
            type: 'assign',
            slot: Number(btn.dataset.slot),
            name: p.name,
            bundlePresetName: p.bundlePresetName
          });
        });
      });
      grid.appendChild(card);
    }
  }

  document.getElementById('searchInput').addEventListener('input', render);

  document.getElementById('saveBtn').addEventListener('click', () => {
    orca.postMessage({
      type: 'save_config',
      serverUrl: document.getElementById('urlInput').value,
      autoSyncOnLoad: document.getElementById('autoSync').checked,
      includeArchived: document.getElementById('inclArch').checked
    });
  });

  document.getElementById('syncBtn').addEventListener('click', () => {
    document.getElementById('syncBtn').disabled = true;
    setStatus('Syncing filaments from SpoolKeep...');
    orca.postMessage({
      type: 'sync',
      serverUrl: document.getElementById('urlInput').value,
      includeArchived: document.getElementById('inclArch').checked
    });
  });

  orca.onMessage(msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'init') {
      document.getElementById('urlInput').value = msg.config.serverUrl || '';
      document.getElementById('autoSync').checked = !!msg.config.autoSyncOnLoad;
      document.getElementById('inclArch').checked = !!msg.config.includeArchived;
      if (msg.lastSync && msg.lastSync.presets) {
        allPresets = msg.lastSync.presets;
        setStatus(`Synced ${msg.lastSync.count} presets at ${msg.lastSync.syncedAt}${msg.lastSync.reloaded ? ' (live reloaded)' : ''}.`);
        render();
      } else {
        setStatus('Ready. Click Sync Now to load presets from SpoolKeep.');
      }
    } else if (msg.type === 'config_saved') {
      setStatus('Settings saved.');
    } else if (msg.type === 'sync_result') {
      document.getElementById('syncBtn').disabled = false;
      if (!msg.ok) {
        setStatus('Sync failed: ' + (msg.error || 'Unknown error'), true);
        return;
      }
      allPresets = msg.presets || [];
      const extra = msg.reloaded
        ? 'hot-reloaded in OrcaSlicer'
        : ('saved to disk — reload note: ' + (msg.reloadError || 'restart to apply'));
      setStatus(`Synced ${msg.count} preset(s) (${msg.removed || 0} pruned) at ${msg.syncedAt} — ${extra}.`);
      render();
    } else if (msg.type === 'assign_result') {
      if (msg.ok) setStatus(`Assigned "${msg.preset}" to Extruder ${msg.slot}.`);
      else setStatus(`Could not assign slot ${msg.slot}: ${msg.error}`, true);
    }
  });

  orca.postMessage({ type: 'ready' });
</script>
</body>
</html>
"""


class SpoolKeepPage(PagesPluginCapabilityBase):
    def __init__(self) -> None:
        super().__init__()
        self._last_sync: dict[str, Any] | None = None

    def get_name(self) -> str:
        return "SpoolKeep"

    def get_default_config(self) -> dict[str, Any]:
        return dict(DEFAULT_CONFIG)

    def get_ui(self) -> str:
        return PAGE_HTML

    def on_load(self) -> None:
        cfg = _load_cap_config(self)
        if cfg.get("autoSyncOnLoad", True):
            t = threading.Thread(
                target=self._run_sync_background,
                args=(cfg["serverUrl"], bool(cfg.get("includeArchived", False))),
                daemon=True,
            )
            t.start()

    def _run_sync_background(self, server_url: str, include_archived: bool) -> None:
        try:
            res = sync_spoolkeep_presets(server_url, include_archived)
            self._last_sync = res
            self.post_message({"type": "sync_result", **res})
        except Exception as exc:
            self.post_message({"type": "sync_result", "ok": False, "error": str(exc)})

    def on_message(self, data: Any) -> None:
        if not isinstance(data, dict):
            return
        msg_type = data.get("type")

        if msg_type == "ready":
            cfg = _load_cap_config(self)
            self.post_message({
                "type": "init",
                "config": cfg,
                "lastSync": self._last_sync,
            })
            return

        if msg_type == "save_config":
            cfg = _load_cap_config(self)
            cfg["serverUrl"] = _clean_server_url(data.get("serverUrl", cfg["serverUrl"]))
            cfg["autoSyncOnLoad"] = bool(data.get("autoSyncOnLoad", True))
            cfg["includeArchived"] = bool(data.get("includeArchived", False))
            self.save_config(json.dumps(cfg))
            self.post_message({"type": "config_saved", "config": cfg})
            return

        if msg_type == "sync":
            cfg = _load_cap_config(self)
            url = _clean_server_url(data.get("serverUrl", cfg["serverUrl"]))
            incl = bool(data.get("includeArchived", cfg.get("includeArchived", False)))
            if url != cfg["serverUrl"] or incl != cfg.get("includeArchived"):
                cfg["serverUrl"] = url
                cfg["includeArchived"] = incl
                self.save_config(json.dumps(cfg))
            t = threading.Thread(target=self._run_sync_background, args=(url, incl), daemon=True)
            t.start()
            return

        if msg_type == "assign":
            slot = int(data.get("slot") or 1)
            name = str(data.get("name") or "")
            bundle_name = str(data.get("bundlePresetName") or f"_local/{BUNDLE_ID}/{name}")
            res = _assign_preset_to_slot(slot, name, bundle_name)
            self.post_message({"type": "assign_result", **res})


class SpoolKeepSyncScript(ScriptPluginCapabilityBase):
    def get_name(self) -> str:
        return "Sync Filaments from SpoolKeep"

    def get_default_config(self) -> dict[str, Any]:
        return dict(DEFAULT_CONFIG)

    def execute(self) -> orca.ExecutionResult:
        cfg = _load_cap_config(self)
        try:
            res = sync_spoolkeep_presets(cfg["serverUrl"], bool(cfg.get("includeArchived", False)))
            msg = f"Synced {res['count']} filament preset(s) from {res['serverUrl']}"
            if res.get("reloaded"):
                msg += " (hot-reloaded)."
            return orca.ExecutionResult.success(message=msg)
        except Exception as exc:
            return orca.ExecutionResult.failure(
                orca.PluginResult.RecoverableError,
                f"SpoolKeep sync failed: {exc}",
            )


@orca.plugin
class SpoolKeepPluginPackage(orca.base):
    def register_capabilities(self) -> None:
        data_dir = _orca_data_dir()
        user_dir = data_dir / "user"
        conf_path = data_dir / "OrcaSlicer.conf"
        orca.request_permissions(
            fs_read=[str(conf_path)],
            fs_readwrite=[str(user_dir) + "/*"],
            network=[DEFAULT_SERVER_URL],
            threading=True,
        )
        orca.register_capability(SpoolKeepPage)
        orca.register_capability(SpoolKeepSyncScript)
