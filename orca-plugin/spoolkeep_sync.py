# /// script
# requires-python = ">=3.11"
# dependencies = []
#
# [tool.orcaslicer.plugin]
# name = "SpoolKeep Filament Sync"
# description = "Syncs filament presets from your SpoolKeep server directly into OrcaSlicer with instant hot-reload, live U1 printer lane sync, and 1-click colour auto-matching."
# author = "SpoolKeep"
# version = "1.1.0"
# ///

from __future__ import annotations

import json
import math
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
            "User-Agent": "SpoolKeep-OrcaSlicer-Plugin/1.1",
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


def _normalize_hex(raw: Any) -> str:
    s = str(raw or "").strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    elif len(s) == 8:
        s = s[:6]
    if len(s) != 6:
        return ""
    try:
        int(s, 16)
    except ValueError:
        return ""
    return "#" + s.upper()


def _hex_to_lab(hex_color: str) -> tuple[float, float, float] | None:
    norm = _normalize_hex(hex_color)
    if not norm:
        return None
    r = int(norm[1:3], 16) / 255.0
    g = int(norm[3:5], 16) / 255.0
    b = int(norm[5:7], 16) / 255.0

    def _lin(c: float) -> float:
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

    rl, gl, bl = _lin(r), _lin(g), _lin(b)
    # sRGB -> CIE XYZ (D65)
    x = (rl * 0.4124564 + gl * 0.3575761 + bl * 0.1804375) / 0.95047
    y = (rl * 0.2126729 + gl * 0.7151522 + bl * 0.0721750) / 1.00000
    z = (rl * 0.0193339 + gl * 0.1191920 + bl * 0.9503041) / 1.08883

    def _f(t: float) -> float:
        return t ** (1.0 / 3.0) if t > 0.008856 else (7.787 * t) + (16.0 / 116.0)

    fx, fy, fz = _f(x), _f(y), _f(z)
    return (116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz))


def _lab_distance(hex_a: str, hex_b: str) -> float | None:
    la = _hex_to_lab(hex_a)
    lb = _hex_to_lab(hex_b)
    if la is None or lb is None:
        return None
    return math.sqrt((la[0] - lb[0]) ** 2 + (la[1] - lb[1]) ** 2 + (la[2] - lb[2]) ** 2)


def _material_family(raw: Any) -> str:
    s = str(raw or "").strip().upper()
    if not s:
        return ""
    for fam in ("PETG", "PLA", "ABS", "ASA", "TPU", "TPE", "PVA", "HIPS", "NYLON", "PA", "PC", "PP", "PET"):
        if fam in s:
            return "PA" if fam == "NYLON" else fam
    return s.split()[0]


def _match_score(
    slot_hex: str,
    slot_mat: str,
    preset: dict[str, Any],
    *,
    prefer_in_stock: bool = False,
) -> float | None:
    dist = _lab_distance(slot_hex, preset.get("colorHex") or "")
    if dist is None:
        return None
    score = dist
    s_fam = _material_family(slot_mat)
    p_fam = _material_family(preset.get("material"))
    if s_fam and p_fam and s_fam != p_fam:
        score += 35.0
    if prefer_in_stock:
        stock = preset.get("stock")
        rem = preset.get("remainingGrams")
        if (stock is not None and float(stock) > 0) and (rem is None or float(rem) > 0):
            score -= 1.5
    return score


def _normalize_preset_for_local_bundle(preset: dict[str, Any]) -> dict[str, Any]:
    out = dict(preset)
    out.setdefault("type", "filament")
    out.setdefault("from", "User")
    out.setdefault("instantiation", "true")
    return out


def _resolve_printer_lanes(
    printer_data: dict[str, Any] | None,
    presets: list[dict[str, Any]],
) -> dict[str, Any]:
    if not isinstance(printer_data, dict):
        return {"configured": False, "reachable": False, "lanes": []}

    by_spool_id: dict[str, dict[str, Any]] = {}
    by_spoolman_id: dict[int, dict[str, Any]] = {}
    for p in presets:
        if p.get("spoolId"):
            by_spool_id[str(p["spoolId"])] = p
        sm_id = p.get("spoolmanId")
        if sm_id is not None:
            try:
                by_spoolman_id[int(sm_id)] = p
            except (TypeError, ValueError):
                pass

    resolved_lanes: list[dict[str, Any]] = []
    for raw_lane in printer_data.get("lanes") or []:
        if not isinstance(raw_lane, dict):
            continue
        channel = int(raw_lane.get("channel") if raw_lane.get("channel") is not None else 0)
        extruder = int(raw_lane.get("extruder") or (channel + 1))
        empty = bool(raw_lane.get("empty"))
        cur = raw_lane.get("currentSpool") if isinstance(raw_lane.get("currentSpool"), dict) else None
        lane_hex = _normalize_hex(raw_lane.get("colorHex") or (cur or {}).get("colourHex"))
        lane_mat = str(raw_lane.get("material") or (cur or {}).get("type") or "").strip()
        lane_vendor = str(raw_lane.get("vendor") or (cur or {}).get("brand") or "").strip()

        matched: dict[str, Any] | None = None
        match_source = ""
        if not empty:
            # 1. Exact link via currentSpool.id or currentSpoolId / spoolmanId
            if cur and cur.get("id") and str(cur["id"]) in by_spool_id:
                matched = by_spool_id[str(cur["id"])]
                match_source = "linked"
            else:
                for key in ("currentSpoolId",):
                    val = raw_lane.get(key)
                    if val:
                        try:
                            if int(val) in by_spoolman_id:
                                matched = by_spoolman_id[int(val)]
                                match_source = "linked"
                                break
                        except (TypeError, ValueError):
                            pass
            if matched is None and cur and cur.get("spoolmanId") is not None:
                try:
                    sm_id = int(cur["spoolmanId"])
                    if sm_id in by_spoolman_id:
                        matched = by_spoolman_id[sm_id]
                        match_source = "linked"
                except (TypeError, ValueError):
                    pass

            # 2. SpoolKeep's own suggested match (RFID card UID / brand + colour)
            if matched is None and raw_lane.get("suggestedSpoolId"):
                try:
                    sug_id = int(raw_lane["suggestedSpoolId"])
                    if sug_id in by_spoolman_id:
                        matched = by_spoolman_id[sug_id]
                        match_source = str(raw_lane.get("matchedBy") or "suggested")
                except (TypeError, ValueError):
                    pass

            # 3. Colour + material fallback among synced presets
            if matched is None and lane_hex:
                best_p = None
                best_score = 999.0
                for p in presets:
                    sc = _match_score(lane_hex, lane_mat, p, prefer_in_stock=True)
                    if sc is not None and sc < best_score:
                        best_score = sc
                        best_p = p
                if best_p is not None and best_score <= 22.0:
                    matched = best_p
                    match_source = "colour"

        resolved_lanes.append({
            "extruder": extruder,
            "lane": str(raw_lane.get("lane") or f"E{channel}"),
            "empty": empty,
            "colorHex": (matched or {}).get("colorHex") or lane_hex or "#555555",
            "printerColorHex": lane_hex,
            "material": (matched or {}).get("material") or lane_mat,
            "vendor": (matched or {}).get("vendor") or lane_vendor,
            "matchSource": match_source,
            "presetName": matched["name"] if matched else "",
            "bundlePresetName": matched["bundlePresetName"] if matched else "",
            "spoolId": matched.get("spoolId") if matched else None,
            "spoolmanId": matched.get("spoolmanId") if matched else None,
        })

    resolved_lanes.sort(key=lambda x: x["extruder"])
    return {
        "configured": bool(printer_data.get("configured")),
        "reachable": bool(printer_data.get("reachable")),
        "error": printer_data.get("error"),
        "lanes": resolved_lanes,
    }


def _fetch_printer_fallback(base_url: str) -> dict[str, Any] | None:
    try:
        data = _http_get_json(f"{base_url}/api/printer/lanes", timeout=5)
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return None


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
        color_hex = _normalize_hex(color_arr[0] if isinstance(color_arr, list) and color_arr else color_arr) or "#7F8C8D"
        type_arr = clean_preset.get("filament_type") or ["PLA"]
        mat_type = type_arr[0] if isinstance(type_arr, list) and type_arr else str(type_arr)
        vendor_arr = clean_preset.get("filament_vendor") or ["Generic"]
        vendor = vendor_arr[0] if isinstance(vendor_arr, list) and vendor_arr else str(vendor_arr)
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
        "version": "1.1.0",
        "description": f"Synced from {base_url}",
        "author": "SpoolKeep",
        "imported_time": imported_time,
        "updated_time": now_ts,
        "print_presets": [],
        "filament_presets": sorted(preset_names),
        "printer_presets": [],
    }
    metadata_path.write_text(json.dumps(metadata, indent=2) + "\n", encoding="utf-8")

    # Resolve live printer lanes (embedded in /api/orca/presets, or fallback to /api/printer/lanes)
    raw_printer = manifest.get("printer")
    if raw_printer is None:
        raw_printer = _fetch_printer_fallback(base_url)
    printer_info = _resolve_printer_lanes(raw_printer, summary_items)

    # Tag each summary item with loadedExtruder if currently loaded on the printer
    loaded_by_preset: dict[str, int] = {}
    for lane in printer_info.get("lanes") or []:
        if not lane.get("empty") and lane.get("bundlePresetName"):
            loaded_by_preset[lane["bundlePresetName"]] = int(lane["extruder"])
    for item in summary_items:
        item["loadedExtruder"] = loaded_by_preset.get(item["bundlePresetName"])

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
        "printer": printer_info,
    }


def _parse_config_list(val: Any) -> list[str]:
    if val is None:
        return []
    if isinstance(val, (list, tuple)):
        return [str(v).strip() for v in val]
    s = str(val).strip()
    if not s:
        return []
    if ";" in s:
        return [p.strip() for p in s.split(";")]
    return [s]


def _read_active_project_slots() -> list[dict[str, Any]]:
    try:
        pb = orca.host.preset_bundle()
    except Exception:
        return []

    names: list[str] = []
    try:
        raw_names = pb.current_filament_preset_names()
        if isinstance(raw_names, (list, tuple)):
            names = [str(n) for n in raw_names]
    except Exception:
        pass

    colours: list[str] = []
    default_colours: list[str] = []
    materials: list[str] = []
    for key, target in (
        ("filament_colour", colours),
        ("default_filament_colour", default_colours),
        ("filament_type", materials),
    ):
        try:
            target.extend(_parse_config_list(pb.full_config_value(key)))
        except Exception:
            pass

    preset_objs: list[Any] = []
    try:
        raw_objs = pb.current_filament_presets()
        if isinstance(raw_objs, (list, tuple)):
            preset_objs = list(raw_objs)
    except Exception:
        pass

    count = max(len(names), len(colours), len(preset_objs))
    slots: list[dict[str, Any]] = []
    for i in range(count):
        name = names[i] if i < len(names) else ""
        color_hex = _normalize_hex(colours[i]) if i < len(colours) else ""
        if not color_hex and i < len(default_colours):
            color_hex = _normalize_hex(default_colours[i])
        mat = materials[i] if i < len(materials) else ""
        if (not color_hex or not mat) and i < len(preset_objs) and preset_objs[i] is not None:
            pobj = preset_objs[i]
            for getter in ("value", "get"):
                fn = getattr(pobj, getter, None)
                if callable(fn):
                    if not color_hex:
                        try:
                            color_hex = _normalize_hex(fn("filament_colour") or fn("default_filament_colour"))
                        except Exception:
                            pass
                    if not mat:
                        try:
                            mat_val = fn("filament_type")
                            if isinstance(mat_val, (list, tuple)) and mat_val:
                                mat = str(mat_val[0])
                            elif mat_val:
                                mat = str(mat_val)
                        except Exception:
                            pass
                    break
        slots.append({
            "slot": i + 1,
            "presetName": name,
            "colorHex": color_hex,
            "material": mat,
        })
    return slots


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


def plan_colour_matches(
    slots: list[dict[str, Any]],
    presets: list[dict[str, Any]],
    printer_lanes: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Match each active project slot to a SpoolKeep preset by colour + material,
    preferring spools currently loaded on the printer first (1-to-1 optimal greedy)."""
    presets_by_bundle = {p["bundlePresetName"]: p for p in presets if p.get("bundlePresetName")}

    loaded_pool: list[dict[str, Any]] = []
    seen_loaded: set[str] = set()
    for lane in printer_lanes or []:
        if lane.get("empty"):
            continue
        bpn = lane.get("bundlePresetName") or ""
        if bpn and bpn in presets_by_bundle and bpn not in seen_loaded:
            seen_loaded.add(bpn)
            item = dict(presets_by_bundle[bpn])
            # Prefer the printer's reported lane colour if available for matching
            # against colours synced straight from the printer, while also checking
            # the SpoolKeep spool's stored colour.
            item["_laneColorHex"] = _normalize_hex(lane.get("printerColorHex")) or item.get("colorHex") or ""
            item["_extruder"] = int(lane.get("extruder") or 0)
            loaded_pool.append(item)

    def _loaded_score(slot: dict[str, Any], lp: dict[str, Any]) -> float | None:
        s1 = _match_score(slot["colorHex"], slot.get("material", ""), lp)
        s2 = None
        if lp.get("_laneColorHex") and lp["_laneColorHex"] != lp.get("colorHex"):
            alt = dict(lp)
            alt["colorHex"] = lp["_laneColorHex"]
            s2 = _match_score(slot["colorHex"], slot.get("material", ""), alt)
        if s1 is None:
            return s2
        if s2 is None:
            return s1
        return min(s1, s2)

    assignments: dict[int, dict[str, Any]] = {}

    # Pass 1: 1-to-1 best pairing against spools currently loaded on the printer
    pairs: list[tuple[float, int, int]] = []
    for si, slot in enumerate(slots):
        if not slot.get("colorHex"):
            continue
        for li, lp in enumerate(loaded_pool):
            sc = _loaded_score(slot, lp)
            if sc is not None and sc <= 25.0:
                pairs.append((sc, si, li))
    pairs.sort(key=lambda x: x[0])

    used_slots: set[int] = set()
    used_loaded: set[int] = set()
    for sc, si, li in pairs:
        if si in used_slots or li in used_loaded:
            continue
        used_slots.add(si)
        used_loaded.add(li)
        lp = loaded_pool[li]
        assignments[si] = {
            "slot": slots[si]["slot"],
            "preset": lp,
            "score": round(sc, 1),
            "source": f"printer E{lp['_extruder']}",
        }

    # Pass 2: duplicate-colour slots that closely match a loaded printer spool
    for si, slot in enumerate(slots):
        if si in assignments or not slot.get("colorHex"):
            continue
        best_lp = None
        best_sc = 999.0
        for lp in loaded_pool:
            sc = _loaded_score(slot, lp)
            if sc is not None and sc < best_sc:
                best_sc = sc
                best_lp = lp
        if best_lp is not None and best_sc <= 18.0:
            assignments[si] = {
                "slot": slot["slot"],
                "preset": best_lp,
                "score": round(best_sc, 1),
                "source": f"printer E{best_lp['_extruder']}",
            }

    # Pass 3: fallback to best match across the full SpoolKeep library
    for si, slot in enumerate(slots):
        if si in assignments or not slot.get("colorHex"):
            continue
        best_p = None
        best_sc = 999.0
        for p in presets:
            sc = _match_score(slot["colorHex"], slot.get("material", ""), p, prefer_in_stock=True)
            if sc is not None and sc < best_sc:
                best_sc = sc
                best_p = p
        if best_p is not None:
            assignments[si] = {
                "slot": slot["slot"],
                "preset": best_p,
                "score": round(best_sc, 1),
                "source": "library",
            }

    plan: list[dict[str, Any]] = []
    for si, slot in enumerate(slots):
        entry = assignments.get(si)
        plan.append({
            "slot": slot["slot"],
            "currentPreset": slot.get("presetName") or "",
            "slotColor": slot.get("colorHex") or "",
            "matched": entry is not None,
            "presetName": entry["preset"]["name"] if entry else "",
            "bundlePresetName": entry["preset"]["bundlePresetName"] if entry else "",
            "score": entry["score"] if entry else None,
            "source": entry["source"] if entry else "",
        })
    return plan


def apply_printer_spools_to_project(printer_info: dict[str, Any] | None) -> dict[str, Any]:
    if not printer_info or not printer_info.get("reachable"):
        err = (printer_info or {}).get("error") or "Printer is not reachable from SpoolKeep."
        return {"ok": False, "error": err}

    lanes = printer_info.get("lanes") or []
    active_slots = _read_active_project_slots()
    max_slots = len(active_slots) if active_slots else 0

    applied: list[str] = []
    skipped: list[str] = []
    failed: list[str] = []

    for lane in lanes:
        extruder = int(lane.get("extruder") or 0)
        if extruder <= 0:
            continue
        if lane.get("empty"):
            skipped.append(f"E{extruder} (empty)")
            continue
        preset_name = lane.get("presetName") or ""
        bundle_name = lane.get("bundlePresetName") or ""
        if not preset_name or not bundle_name:
            skipped.append(f"E{extruder} (no SpoolKeep match)")
            continue
        if max_slots and extruder > max_slots:
            skipped.append(f"E{extruder} (project has only {max_slots} slot(s))")
            continue
        res = _assign_preset_to_slot(extruder, preset_name, bundle_name)
        if res.get("ok"):
            applied.append(f"E{extruder}: {preset_name}")
        else:
            failed.append(f"E{extruder}: {res.get('error')}")

    if not applied and failed:
        return {"ok": False, "error": "; ".join(failed)}
    if not applied and not failed:
        return {"ok": False, "error": "No matched printer spools to apply" + (f" ({', '.join(skipped)})" if skipped else ".")}

    parts = [f"Applied {len(applied)} printer spool(s): " + ", ".join(applied)]
    if skipped:
        parts.append("Skipped: " + ", ".join(skipped))
    if failed:
        parts.append("Errors: " + "; ".join(failed))
    return {"ok": True, "applied": applied, "skipped": skipped, "failed": failed, "summary": " · ".join(parts)}


def auto_match_project_slots(
    presets: list[dict[str, Any]],
    printer_info: dict[str, Any] | None,
) -> dict[str, Any]:
    if not presets:
        return {"ok": False, "error": "No synced SpoolKeep presets loaded yet. Click Sync Now first."}

    slots = _read_active_project_slots()
    if not slots:
        return {"ok": False, "error": "Could not read active filament slots from the current project."}

    lanes = (printer_info or {}).get("lanes") or []
    plan = plan_colour_matches(slots, presets, lanes)

    applied: list[str] = []
    skipped: list[str] = []
    failed: list[str] = []

    for item in plan:
        slot_num = item["slot"]
        if not item["matched"]:
            skipped.append(f"Slot {slot_num} (no colour)")
            continue
        res = _assign_preset_to_slot(slot_num, item["presetName"], item["bundlePresetName"])
        if res.get("ok"):
            applied.append(f"E{slot_num}: {item['presetName']} ({item['source']})")
        else:
            failed.append(f"E{slot_num}: {res.get('error')}")

    if not applied and failed:
        return {"ok": False, "error": "; ".join(failed)}
    if not applied:
        return {"ok": False, "error": "Could not match any project slots by colour."}

    parts = [f"Auto-matched {len(applied)} slot(s): " + ", ".join(applied)]
    if skipped:
        parts.append("Skipped: " + ", ".join(skipped))
    if failed:
        parts.append("Errors: " + "; ".join(failed))
    return {"ok": True, "applied": applied, "skipped": skipped, "failed": failed, "summary": " · ".join(parts)}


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
    --err: #ff8a80; --ok: #7be0a5;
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
  .status { font-size: 12px; color: var(--muted); margin-bottom: 12px; line-height: 1.45; }
  .status.err { color: var(--err); }
  .status.ok { color: var(--ok); }
  .printer-box { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; margin-bottom: 14px; }
  .printer-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; margin-bottom: 10px; }
  .printer-title { font-weight: 700; font-size: 13px; display: flex; align-items: center; gap: 8px; }
  .printer-actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .lanes { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 8px; }
  .lane { background: var(--card2); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; display: flex; align-items: center; gap: 8px; min-width: 0; }
  .lane.empty { opacity: 0.55; }
  .lane-tag { font-size: 11px; font-weight: 700; padding: 2px 6px; border-radius: 5px; background: rgba(65,143,101,0.18); color: var(--ok); flex-shrink: 0; }
  .lane-name { font-weight: 600; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .lane-sub { font-size: 11px; color: var(--muted); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 10px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; display: flex; flex-direction: column; gap: 8px; }
  .card.loaded { border-color: var(--accent); }
  .card-head { display: flex; align-items: center; gap: 10px; }
  .swatch { width: 28px; height: 28px; border-radius: 7px; border: 1px solid rgba(255,255,255,0.2); flex-shrink: 0; }
  .swatch.sm { width: 20px; height: 20px; border-radius: 5px; }
  .name-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .name { font-weight: 700; font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .badge { font-size: 10px; font-weight: 700; padding: 1px 6px; border-radius: 999px; background: rgba(65,143,101,0.22); color: var(--ok); flex-shrink: 0; }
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

  <div class="printer-box">
    <div class="printer-head">
      <div class="printer-title">Loaded on Printer</div>
      <div class="printer-actions">
        <button id="applyPrinterBtn" class="primary" title="Replace Extruders 1-4 with the exact spools currently loaded on your U1">Apply Printer Spools (E1-E4)</button>
        <button id="autoMatchBtn" title="Match each filament slot in the open project to SpoolKeep by colour (preferring spools loaded on the printer)">Auto-Match Slots by Colour</button>
      </div>
    </div>
    <div id="lanes" class="lanes"><div style="color:var(--muted);font-size:12px;">Click Sync Now to read loaded printer spools.</div></div>
  </div>

  <div class="bar">
    <input id="searchInput" type="search" style="flex:1;min-width:220px;" placeholder="Filter synced spools by brand, name, or material..." />
  </div>

  <div id="status" class="status">Connecting to plugin...</div>
  <div id="grid" class="grid"></div>

<script>
  let allPresets = [];
  let printerInfo = null;

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function setStatus(msg, kind) {
    const el = document.getElementById('status');
    el.textContent = msg;
    el.className = kind === 'err' ? 'status err' : (kind === 'ok' ? 'status ok' : 'status');
  }

  function renderPrinter() {
    const wrap = document.getElementById('lanes');
    const applyBtn = document.getElementById('applyPrinterBtn');
    const autoBtn = document.getElementById('autoMatchBtn');
    autoBtn.disabled = !allPresets.length;

    if (!printerInfo || !printerInfo.configured) {
      applyBtn.disabled = true;
      wrap.innerHTML = '<div style="color:var(--muted);font-size:12px;">No printer configured in SpoolKeep (or server needs update to include printer lanes). Auto-Match by Colour still works with your library.</div>';
      return;
    }
    if (!printerInfo.reachable) {
      applyBtn.disabled = true;
      wrap.innerHTML = `<div style="color:var(--muted);font-size:12px;">Printer unreachable (${escHtml(printerInfo.error || 'offline')}). Auto-Match by Colour still works with your library.</div>`;
      return;
    }
    const lanes = printerInfo.lanes || [];
    const hasMatch = lanes.some(l => !l.empty && l.presetName);
    applyBtn.disabled = !hasMatch;
    if (!lanes.length) {
      wrap.innerHTML = '<div style="color:var(--muted);font-size:12px;">No lanes reported by printer.</div>';
      return;
    }
    wrap.innerHTML = '';
    for (const lane of lanes) {
      const el = document.createElement('div');
      el.className = 'lane' + (lane.empty ? ' empty' : '');
      const title = lane.empty ? 'Empty' : (lane.presetName || `${lane.vendor || 'Unknown'} ${lane.material || ''}`.trim() || 'Unmatched');
      const sub = lane.empty ? 'No spool' : (lane.presetName ? `${lane.material || ''} · ${lane.matchSource || 'matched'}` : 'Not matched to SpoolKeep');
      el.innerHTML = `
        <span class="lane-tag">E${lane.extruder}</span>
        <div class="swatch sm" style="background:${escHtml(lane.colorHex || '#555')}"></div>
        <div style="min-width:0;flex:1;">
          <div class="lane-name" title="${escHtml(title)}">${escHtml(title)}</div>
          <div class="lane-sub">${escHtml(sub)}</div>
        </div>`;
      wrap.appendChild(el);
    }
  }

  function render() {
    renderPrinter();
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
      card.className = 'card' + (p.loadedExtruder ? ' loaded' : '');
      const badge = p.loadedExtruder ? `<span class="badge">U1 · E${p.loadedExtruder}</span>` : '';
      card.innerHTML = `
        <div class="card-head">
          <div class="swatch" style="background:${escHtml(p.colorHex || '#7F8C8D')}"></div>
          <div style="min-width:0;flex:1;">
            <div class="name-row"><div class="name" title="${escHtml(p.name)}">${escHtml(p.name)}</div>${badge}</div>
            <div class="meta">${escHtml(p.material)} · ${escHtml(p.nozzleTemp)}°C / ${escHtml(p.bedTemp)}°C · ${escHtml(p.remainingGrams)}g (${escHtml(p.remainingPct)}%)</div>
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
    setStatus('Syncing filaments & printer lanes from SpoolKeep...');
    orca.postMessage({
      type: 'sync',
      serverUrl: document.getElementById('urlInput').value,
      includeArchived: document.getElementById('inclArch').checked
    });
  });

  document.getElementById('applyPrinterBtn').addEventListener('click', () => {
    setStatus('Applying loaded printer spools to E1-E4...');
    orca.postMessage({ type: 'apply_printer' });
  });

  document.getElementById('autoMatchBtn').addEventListener('click', () => {
    setStatus('Auto-matching project filament slots by colour...');
    orca.postMessage({ type: 'auto_match' });
  });

  orca.onMessage(msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'init') {
      document.getElementById('urlInput').value = msg.config.serverUrl || '';
      document.getElementById('autoSync').checked = !!msg.config.autoSyncOnLoad;
      document.getElementById('inclArch').checked = !!msg.config.includeArchived;
      if (msg.lastSync && msg.lastSync.presets) {
        allPresets = msg.lastSync.presets;
        printerInfo = msg.lastSync.printer || null;
        setStatus(`Synced ${msg.lastSync.count} presets at ${msg.lastSync.syncedAt}${msg.lastSync.reloaded ? ' (live reloaded)' : ''}.`);
        render();
      } else {
        setStatus('Ready. Click Sync Now to load presets from SpoolKeep.');
        renderPrinter();
      }
    } else if (msg.type === 'config_saved') {
      setStatus('Settings saved.', 'ok');
    } else if (msg.type === 'sync_result') {
      document.getElementById('syncBtn').disabled = false;
      if (!msg.ok) {
        setStatus('Sync failed: ' + (msg.error || 'Unknown error'), 'err');
        return;
      }
      allPresets = msg.presets || [];
      printerInfo = msg.printer || null;
      const extra = msg.reloaded
        ? 'hot-reloaded in OrcaSlicer'
        : ('saved to disk — reload note: ' + (msg.reloadError || 'restart to apply'));
      setStatus(`Synced ${msg.count} preset(s) (${msg.removed || 0} pruned) at ${msg.syncedAt} — ${extra}.`, 'ok');
      render();
    } else if (msg.type === 'assign_result') {
      if (msg.ok) setStatus(`Assigned "${msg.preset}" to Extruder ${msg.slot}.`, 'ok');
      else setStatus(`Could not assign slot ${msg.slot}: ${msg.error}`, 'err');
    } else if (msg.type === 'batch_result') {
      if (msg.ok) setStatus(msg.summary || 'Updated filament slots.', 'ok');
      else setStatus(msg.error || 'Could not update filament slots.', 'err');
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
            return

        if msg_type == "apply_printer":
            printer_info = (self._last_sync or {}).get("printer")
            res = apply_printer_spools_to_project(printer_info)
            self.post_message({"type": "batch_result", **res})
            return

        if msg_type == "auto_match":
            presets = (self._last_sync or {}).get("presets") or []
            printer_info = (self._last_sync or {}).get("printer")
            res = auto_match_project_slots(presets, printer_info)
            self.post_message({"type": "batch_result", **res})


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


class SpoolKeepApplyPrinterScript(ScriptPluginCapabilityBase):
    def get_name(self) -> str:
        return "Apply Printer Spools (E1-E4) from SpoolKeep"

    def get_default_config(self) -> dict[str, Any]:
        return dict(DEFAULT_CONFIG)

    def execute(self) -> orca.ExecutionResult:
        cfg = _load_cap_config(self)
        try:
            sync_res = sync_spoolkeep_presets(cfg["serverUrl"], bool(cfg.get("includeArchived", False)))
            res = apply_printer_spools_to_project(sync_res.get("printer"))
            if not res.get("ok"):
                return orca.ExecutionResult.failure(
                    orca.PluginResult.RecoverableError,
                    res.get("error") or "Could not apply printer spools.",
                )
            return orca.ExecutionResult.success(message=res.get("summary") or "Applied printer spools.")
        except Exception as exc:
            return orca.ExecutionResult.failure(
                orca.PluginResult.RecoverableError,
                f"Apply printer spools failed: {exc}",
            )


class SpoolKeepAutoMatchScript(ScriptPluginCapabilityBase):
    def get_name(self) -> str:
        return "Auto-Match Filaments by Colour from SpoolKeep"

    def get_default_config(self) -> dict[str, Any]:
        return dict(DEFAULT_CONFIG)

    def execute(self) -> orca.ExecutionResult:
        cfg = _load_cap_config(self)
        try:
            sync_res = sync_spoolkeep_presets(cfg["serverUrl"], bool(cfg.get("includeArchived", False)))
            res = auto_match_project_slots(sync_res.get("presets") or [], sync_res.get("printer"))
            if not res.get("ok"):
                return orca.ExecutionResult.failure(
                    orca.PluginResult.RecoverableError,
                    res.get("error") or "Could not auto-match filaments.",
                )
            return orca.ExecutionResult.success(message=res.get("summary") or "Auto-matched filaments.")
        except Exception as exc:
            return orca.ExecutionResult.failure(
                orca.PluginResult.RecoverableError,
                f"Auto-match filaments failed: {exc}",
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
        orca.register_capability(SpoolKeepApplyPrinterScript)
        orca.register_capability(SpoolKeepAutoMatchScript)
