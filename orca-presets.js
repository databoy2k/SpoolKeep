// Shared Snapmaker Orca / OrcaSlicer filament-preset construction.
//
// A preset is built in three layers, each overriding the one before it:
//   1. Baseline   - per-material Snapmaker U1 defaults from profile-baselines.json,
//                   optionally overridden in Settings > Profile Defaults.
//   2. DB overlay - U1-safe settings from a SimplyPrint profile match (optional).
//   3. Spool      - identity, canonical material type, colour, and temperatures.

const crypto = require('crypto');
const fs = require('fs-extra');
const path = require('path');

const BASELINE_FILE = path.join(__dirname, 'profile-baselines.json');

const TYPE_ALIASES = {
  'PLA+': 'PLA',
  PLAPLUS: 'PLA',
  'PLA SNAPSPEED': 'PLA High Speed',
  PLASNAPSPEED: 'PLA High Speed',
  NYLON: 'PA',
  PET: 'PETG',
  'PETG-CF': 'PETG-CF',
  PETGCF: 'PETG-CF',
  'PETG-GF': 'PETG-GF',
  PETGGF: 'PETG-GF',
  'PA-CF': 'PA-CF',
  PACF: 'PA-CF',
  'PLA-CF': 'PLA-CF',
  PLACF: 'PLA-CF',
  'TPU 95A': 'TPU 95A HF',
  TPU95A: 'TPU 95A HF',
  'TPU 90A': 'TPU 90A',
  TPU90A: 'TPU 90A',
  TPU98A: 'TPU',
  'PEBA 90A': 'PEBA',
  OTHER: 'PLA',
};

const FALLBACK_TYPE = 'PLA';

// Canonical filament_type values recognized by Snapmaker Orca U1 compatibility
// matrices and Klipper toolchange macros.
const CANONICAL_FILAMENT_TYPE = {
  PLA: 'PLA',
  'PLA+': 'PLA',
  'PLA Matte': 'PLA',
  'PLA Silk': 'PLA',
  'PLA High Speed': 'PLA',
  'Support For PLA': 'PLA',
  'PLA-CF': 'PLA-CF',
  PETG: 'PETG',
  'PETG HF': 'PETG',
  'PETG-CF': 'PETG-CF',
  'PETG-GF': 'PETG-GF',
  ABS: 'ABS',
  ASA: 'ASA',
  TPU: 'TPU',
  'TPU 90A': 'TPU',
  'TPU 95A HF': 'TPU',
  PA: 'PA',
  'PA-CF': 'PA-CF',
  PC: 'PC',
  PCTG: 'PCTG',
  PVA: 'PVA',
  BVOH: 'BVOH',
  PEBA: 'PEBA',
  HIPS: 'HIPS',
  EVA: 'EVA',
  PE: 'PE',
  'PE-CF': 'PE-CF',
  PHA: 'PHA',
  PP: 'PP',
  'PP-CF': 'PP-CF',
  'PP-GF': 'PP-GF',
  'PPA-CF': 'PPA-CF',
  'PPA-GF': 'PPA-GF',
  SBS: 'SBS',
};

// Keys that must stay scalar strings/arrays as-is (never wrapped in single-element arrays).
const SCALAR_KEYS = new Set([
  'name', 'type', 'from', 'inherits', 'instantiation', 'is_custom_defined',
  'version', 'setting_id', 'filament_id', 'renamed_from', 'description',
  'compatible_printers', 'compatible_printers_condition',
  'compatible_prints', 'compatible_prints_condition',
]);

// Keys the spool record owns. Never sourced from a baseline or a DB match.
const SPOOL_OWNED_KEYS = [
  'name', 'from', 'inherits', 'version', 'is_custom_defined', 'type',
  'instantiation', 'filament_settings_id', 'filament_id', 'setting_id',
  'filament_vendor', 'default_filament_colour', 'filament_type',
  'renamed_from', 'filament_notes', 'description',
  'nozzle_temperature', 'nozzle_temperature_initial_layer',
  'nozzle_temperature_range_low', 'nozzle_temperature_range_high',
  'hot_plate_temp', 'hot_plate_temp_initial_layer',
  'textured_plate_temp', 'textured_plate_temp_initial_layer',
  'graphic_effect_plate_temp', 'graphic_effect_plate_temp_initial_layer',
  'compatible_printers', 'compatible_printers_condition',
  'compatible_prints', 'compatible_prints_condition',
  'filament_extruder_variant',
];
const SPOOL_OWNED = new Set(SPOOL_OWNED_KEYS);

// Hardware/printer-specific keys that must NEVER be copied from third-party
// SimplyPrint profiles (Bambu/Prusa/Creality G-code, AMS cutters, Bowden retractions, etc.)
// into Snapmaker U1 presets.
const DB_OVERLAY_DENYLIST = new Set([
  'filament_start_gcode',
  'filament_end_gcode',
  'filament_change_extrusion_role_gcode',
  'description',
  'bed_type',
  'filament_long_retractions_when_cut',
  'filament_retraction_distances_when_cut',
  'filament_multitool_ramming',
  'filament_multitool_ramming_flow',
  'filament_multitool_ramming_volume',
  'filament_retract_length_toolchange',
  'filament_adhesiveness_category',
  'filament_flow_support',
  'filament_is_high_temperature',
  'filament_prime_volume',
  'filament_prime_volume_nc',
  'filament_retract_length_nc',
  'filament_cooling_final_speed',
  'filament_cooling_initial_speed',
  'filament_cooling_moves',
  'filament_loading_speed',
  'filament_loading_speed_start',
  'filament_unloading_speed',
  'filament_unloading_speed_start',
  'filament_ramming_parameters',
  'filament_toolchange_delay',
  'filament_minimal_purge_on_wipe_tower',
]);

// Extra keys blocked when a DB match is from a non-System / non-Snapmaker printer vendor.
const NON_SYSTEM_DB_DENYLIST = new Set([
  'pressure_advance',
  'enable_pressure_advance',
  'filament_retraction_length',
  'filament_retraction_speed',
  'filament_deretraction_speed',
  'filament_retraction_minimum_travel',
  'filament_z_hop',
  'filament_wipe',
]);

// The subset surfaced as form fields in Settings. Everything else in a baseline
// stays editable through the raw-JSON pane.
const CURATED_FIELDS = [
  { key: 'filament_density', label: 'Density', group: 'Material', kind: 'number', unit: 'g/cm³' },
  { key: 'filament_diameter', label: 'Diameter', group: 'Material', kind: 'number', unit: 'mm' },
  { key: 'filament_cost', label: 'Cost', group: 'Material', kind: 'number', unit: '/kg' },
  { key: 'filament_shrink', label: 'Shrinkage', group: 'Material', kind: 'text' },
  { key: 'temperature_vitrification', label: 'Softening temp', group: 'Material', kind: 'number', unit: '°C' },
  { key: 'filament_soluble', label: 'Soluble', group: 'Material', kind: 'bool' },
  { key: 'required_nozzle_HRC', label: 'Required nozzle HRC', group: 'Material', kind: 'number' },

  { key: 'filament_flow_ratio', label: 'Flow ratio', group: 'Flow', kind: 'number' },
  { key: 'filament_max_volumetric_speed', label: 'Max volumetric speed', group: 'Flow', kind: 'number', unit: 'mm³/s' },
  { key: 'enable_pressure_advance', label: 'Enable pressure advance', group: 'Flow', kind: 'bool' },
  { key: 'pressure_advance', label: 'Pressure advance', group: 'Flow', kind: 'number' },

  { key: 'filament_retraction_length', label: 'Retraction length', group: 'Retraction', kind: 'number', unit: 'mm' },
  { key: 'filament_retraction_speed', label: 'Retraction speed', group: 'Retraction', kind: 'number', unit: 'mm/s' },
  { key: 'filament_deretraction_speed', label: 'Deretraction speed', group: 'Retraction', kind: 'number', unit: 'mm/s' },
  { key: 'filament_retraction_minimum_travel', label: 'Min travel', group: 'Retraction', kind: 'number', unit: 'mm' },
  { key: 'filament_z_hop', label: 'Z hop', group: 'Retraction', kind: 'number', unit: 'mm' },
  { key: 'filament_wipe', label: 'Wipe', group: 'Retraction', kind: 'bool' },

  { key: 'filament_multitool_ramming', label: 'Multitool ramming', group: 'Toolchanger (U1)', kind: 'bool' },
  { key: 'filament_multitool_ramming_flow', label: 'Ramming flow', group: 'Toolchanger (U1)', kind: 'number', unit: 'mm³/s' },
  { key: 'filament_multitool_ramming_volume', label: 'Ramming volume', group: 'Toolchanger (U1)', kind: 'number', unit: 'mm³' },
  { key: 'filament_retract_length_toolchange', label: 'Toolchange retraction', group: 'Toolchanger (U1)', kind: 'number', unit: 'mm' },

  { key: 'fan_min_speed', label: 'Min fan speed', group: 'Cooling', kind: 'number', unit: '%' },
  { key: 'fan_max_speed', label: 'Max fan speed', group: 'Cooling', kind: 'number', unit: '%' },
  { key: 'fan_cooling_layer_time', label: 'Full fan below layer time', group: 'Cooling', kind: 'number', unit: 's' },
  { key: 'overhang_fan_speed', label: 'Overhang fan speed', group: 'Cooling', kind: 'number', unit: '%' },
  { key: 'overhang_fan_threshold', label: 'Overhang threshold', group: 'Cooling', kind: 'text' },
  { key: 'close_fan_the_first_x_layers', label: 'Fan off for first N layers', group: 'Cooling', kind: 'number' },
  { key: 'full_fan_speed_layer', label: 'Full fan at layer', group: 'Cooling', kind: 'number' },
  { key: 'slow_down_layer_time', label: 'Slow down below layer time', group: 'Cooling', kind: 'number', unit: 's' },
  { key: 'slow_down_min_speed', label: 'Slow down min speed', group: 'Cooling', kind: 'number', unit: 'mm/s' },
];

const PRESET_GLOBALS = {
  presetVersion: '0.0.0.0',
  from: 'User',
  isCustomDefined: '0',
  vendorFallback: 'Generic',
  compatiblePrinters: ['Snapmaker U1 (0.4 nozzle)'],
};

let baselineCache = null;

function loadBaselines() {
  if (!baselineCache) {
    baselineCache = fs.readJsonSync(BASELINE_FILE);
  }
  return baselineCache;
}

function resolveType(rawType) {
  const baselines = loadBaselines().types;
  const raw = String(rawType || FALLBACK_TYPE).trim();
  if (baselines[raw]) return raw;

  const upper = raw.toUpperCase();
  if (TYPE_ALIASES[upper] && baselines[TYPE_ALIASES[upper]]) return TYPE_ALIASES[upper];

  const hit = Object.keys(baselines).find(k => k.toUpperCase() === upper);
  if (hit) return hit;

  const head = upper.replace(/[\s+]/g, '');
  if (TYPE_ALIASES[head] && baselines[TYPE_ALIASES[head]]) return TYPE_ALIASES[head];
  const token = upper.split(/[\s-]/)[0];
  const tokenHit = Object.keys(baselines).find(k => k.toUpperCase() === token);
  if (tokenHit) return tokenHit;

  return FALLBACK_TYPE;
}

function baselineFor(type, overrides = {}) {
  const entry = loadBaselines().types[type] || loadBaselines().types[FALLBACK_TYPE];
  const override = overrides[type] || {};
  return {
    inherits: override.inherits !== undefined ? override.inherits : (entry.inherits || ''),
    source: entry.source,
    canonicalType: entry.canonicalType || CANONICAL_FILAMENT_TYPE[type] || 'PLA',
    defaultTemps: entry.defaultTemps || { min: 190, max: 220, bed: 60, graphicPlate: true },
    settings: { ...entry.settings, ...(override.settings || {}) },
  };
}

function orcaValue(key, value) {
  if (SCALAR_KEYS.has(key)) return value;
  if (key === 'filament_flow_support' && Array.isArray(value)) return value.map(String);
  if (Array.isArray(value)) return [String(value[0])];
  return [String(value)];
}

function parseOptionalNumber(raw, fallback) {
  if (raw === '' || raw === null || raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeColourHex(raw) {
  let hex = String(raw || '').trim().replace(/^#/, '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  if (hex.length === 8) hex = hex.slice(0, 6);
  if (!/^[0-9a-fA-F]{6}$/.test(hex)) return '#FFFFFF';
  return `#${hex.toUpperCase()}`;
}

function deterministicSettingId(spool, displayName) {
  const seed = spool.id || spool.spoolmanId || displayName;
  const hash = crypto.createHash('sha1').update(`spoolkeep:setting:${seed}`).digest('hex').slice(0, 14).toUpperCase();
  return `PFUS${hash}`;
}

function deterministicFilamentId(spool, displayName) {
  const seed = spool.id || spool.spoolmanId || displayName;
  const hash = crypto.createHash('sha1').update(`spoolkeep:filament:${seed}`).digest('hex').slice(0, 8).toUpperCase();
  return `SKF${hash}`;
}

function filterDbSettings(dbSettings, dbMeta = {}) {
  const out = {};
  const isSafeSource = dbMeta.variant === 'System' || dbMeta.printerVendor === 'Snapmaker';
  for (const [rawKey, value] of Object.entries(dbSettings || {})) {
    const key = rawKey === 'chamber_temperatures' ? 'chamber_temperature' : rawKey;
    if (SPOOL_OWNED.has(key) || DB_OVERLAY_DENYLIST.has(key)) continue;
    if (!isSafeSource && NON_SYSTEM_DB_DENYLIST.has(key)) continue;
    if (value === 'nil' || (Array.isArray(value) && value[0] === 'nil')) continue;
    out[key] = orcaValue(key, value);
  }
  return out;
}

/**
 * Build a complete Snapmaker Orca / OrcaSlicer filament preset.
 */
function buildFilamentPreset(spool, opts = {}) {
  const overrides = opts.overrides || {};
  const globals = { ...PRESET_GLOBALS, ...(opts.globals || {}) };
  const type = resolveType(spool.type);
  const base = baselineFor(type, overrides);

  const preset = {};
  for (const [rawKey, value] of Object.entries(base.settings)) {
    const key = rawKey === 'chamber_temperatures' ? 'chamber_temperature' : rawKey;
    if (!SPOOL_OWNED.has(key)) preset[key] = orcaValue(key, value);
  }

  // Layer 2: U1-safe settings from a SimplyPrint DB match.
  const filteredDb = filterDbSettings(opts.dbSettings, opts.dbMeta);
  Object.assign(preset, filteredDb);

  // Layer 3: the spool record.
  const brand = String(spool.brand || globals.vendorFallback).trim();
  const displayName = `${brand} ${spool.name || ''}`.trim() || 'SpoolKeep Filament';
  const defaults = base.defaultTemps || { min: 190, max: 220, bed: 60, graphicPlate: true };
  const minTemp = parseOptionalNumber(spool.minTemp, defaults.min);
  const maxTemp = parseOptionalNumber(spool.maxTemp, defaults.max);
  const avgTemp = Math.round((minTemp + maxTemp) / 2);
  const bedTemp = parseOptionalNumber(spool.bedMaxTemp, defaults.bed);
  const graphicTemp = defaults.graphicPlate ? bedTemp : 0;
  const colour = normalizeColourHex(spool.colourHex || spool.colorHex);
  const compatiblePrinters = Array.isArray(globals.compatiblePrinters)
    ? globals.compatiblePrinters
    : PRESET_GLOBALS.compatiblePrinters;

  Object.assign(preset, {
    type: 'filament',
    name: displayName,
    from: globals.from || 'User',
    inherits: base.inherits,
    instantiation: 'true',
    is_custom_defined: globals.isCustomDefined || '0',
    version: globals.presetVersion || '0.0.0.0',
    setting_id: deterministicSettingId(spool, displayName),
    filament_id: deterministicFilamentId(spool, displayName),
    compatible_printers: compatiblePrinters,
    compatible_printers_condition: '',
    compatible_prints: [],
    compatible_prints_condition: '',
    filament_settings_id: [displayName],
    filament_vendor: [brand],
    filament_type: [base.canonicalType],
    default_filament_colour: [colour],
    nozzle_temperature_range_low: [String(minTemp)],
    nozzle_temperature_range_high: [String(maxTemp)],
    nozzle_temperature: [String(avgTemp)],
    nozzle_temperature_initial_layer: [String(avgTemp)],
    hot_plate_temp: [String(bedTemp)],
    hot_plate_temp_initial_layer: [String(bedTemp)],
    textured_plate_temp: [String(bedTemp)],
    textured_plate_temp_initial_layer: [String(bedTemp)],
    graphic_effect_plate_temp: [String(graphicTemp)],
    graphic_effect_plate_temp_initial_layer: [String(graphicTemp)],
  });

  return preset;
}

function sanitizePresetName(name) {
  return String(name || 'SpoolKeep Filament').replace(/[/\\:*?"<>|]/g, '_').trim();
}

function presetFileName(spoolOrPreset) {
  if (spoolOrPreset && typeof spoolOrPreset.name === 'string' && !spoolOrPreset.brand) {
    return `${sanitizePresetName(spoolOrPreset.name)}.json`;
  }
  const brand = String(spoolOrPreset?.brand || PRESET_GLOBALS.vendorFallback).trim();
  const displayName = `${brand} ${spoolOrPreset?.name || ''}`.trim();
  return `${sanitizePresetName(displayName)}.json`;
}

/**
 * Build a Snapmaker Orca / OrcaSlicer .info sidecar file for a user filament preset.
 */
function buildPresetInfo(preset, { userId = '', syncInfo = 'create', updatedTime = Math.floor(Date.now() / 1000) } = {}) {
  return [
    `sync_info = ${syncInfo}`,
    `user_id = ${userId}`,
    `setting_id = ${preset.setting_id || ''}`,
    `base_id = GFSL991`,
    `updated_time = ${updatedTime}`,
    '',
  ].join('\n');
}

function diffAgainstDb(spool, dbSettings, opts = {}) {
  const ours = buildFilamentPreset(spool, { ...opts, dbSettings: undefined });
  const filtered = filterDbSettings(dbSettings, opts.dbMeta);
  const differences = [];
  for (const [key, dbVal] of Object.entries(filtered)) {
    const theirs = JSON.stringify(dbVal);
    const mine = JSON.stringify(ours[key] ?? null);
    if (theirs !== mine) {
      differences.push({ key, db: dbVal, current: ours[key] ?? null });
    }
  }
  return differences;
}

module.exports = {
  BASELINE_FILE,
  CURATED_FIELDS,
  PRESET_GLOBALS,
  SPOOL_OWNED_KEYS,
  loadBaselines,
  resolveType,
  baselineFor,
  buildFilamentPreset,
  buildPresetInfo,
  presetFileName,
  sanitizePresetName,
  diffAgainstDb,
};
