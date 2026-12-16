// Spoolman v0.27.1 drop-in compatible API layer for SpoolKeep.
//
// Designed for Snapmaker U1 Extended Firmware (Paxx v2.1.2-paxx12-25+ native tags
// & legacy card_uids), Moonraker [spoolman], Fluidd/Mainsail, and Spoolman
// companion apps (SpoolLink, SpoolPainter, SpoolKid, smart scales, NFC readers).

const crypto = require('crypto');
const path = require('path');
const { WebSocketServer } = require('ws');
const {
  withFileLock,
  writeJsonAtomic,
  readJsonSafe,
  normalizeTagUid,
  normalizeTagFormat,
  syncSpoolTagFields,
  removeTagFromSpool,
} = require('./db-store');

const SPOOLMAN_COMPAT_VERSION = '0.27.1';
const FILAMENT_DIAMETER_MM = 1.75;
const FILAMENT_AREA_MM2 = Math.PI * Math.pow(FILAMENT_DIAMETER_MM / 2, 2);

const MATERIAL_DENSITIES = {
  PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21,
  PC: 1.20, PA: 1.15, NYLON: 1.15, PVA: 1.23, HIPS: 1.03,
  PCTG: 1.23, BVOH: 1.14, PEBA: 1.01, PP: 0.90,
};
const DEFAULT_DENSITY = 1.24;
const DEFAULT_NET_WEIGHT = 1000;
const VALID_FIELD_ENTITIES = new Set(['spool', 'filament', 'vendor']);

let deps = null; // { dbFile, spoolsStore, fieldsFile, dataDir, logMsg, isEnabled }
let wss = null;

// Ephemeral in-memory tag reader registry for POST /api/v1/tag/scan & GET /api/v1/tag/reader
const tagReaders = new Map(); // reader_id -> { reader_id, name, last_seen }
const READER_TTL_MS = 24 * 60 * 60 * 1000;

function apiEnabled() {
  return !deps || !deps.isEnabled || deps.isEnabled();
}

function closeWsClients() {
  if (!wss) return;
  wss.clients.forEach((ws) => ws.close(1001, 'Spoolman API disabled'));
}

function vendorsFile() { return path.join(deps.dataDir, 'spoolman_vendors.json'); }
function filamentsFile() { return path.join(deps.dataDir, 'spoolman_filaments.json'); }
function filamentTagsFile() { return path.join(deps.dataDir, 'spoolman_filament_tags.json'); }
function spoolmanSettingsFile() { return path.join(deps.dataDir, 'spoolman_settings.json'); }

function densityFor(type) {
  const key = String(type || '').toUpperCase();
  for (const mat of Object.keys(MATERIAL_DENSITIES)) {
    if (key.startsWith(mat)) return MATERIAL_DENSITIES[mat];
  }
  return DEFAULT_DENSITY;
}

function gramsToMm(grams, type) {
  const volumeMm3 = (grams / densityFor(type)) * 1000;
  return volumeMm3 / FILAMENT_AREA_MM2;
}

function mmToGrams(mm, type) {
  const volumeCm3 = (mm * FILAMENT_AREA_MM2) / 1000;
  return volumeCm3 * densityFor(type);
}

function netWeightOf(spool) {
  const w = parseFloat(spool.netWeight);
  return Number.isFinite(w) && w > 0 ? w : DEFAULT_NET_WEIGHT;
}

function usedWeightOf(spool) {
  const w = parseFloat(spool.usedWeight);
  if (Number.isFinite(w) && w >= 0) return w;
  const pct = parseFloat(spool.usedPercentage) || 0;
  return (pct / 100) * netWeightOf(spool);
}

function syncUsedPercentage(spool) {
  const net = netWeightOf(spool);
  const used = Math.max(0, usedWeightOf(spool));
  spool.usedWeight = used;
  spool.usedPercentage = Math.max(0, Math.min(100, Math.round((used / net) * 100)));
}

function encodeExtraString(value) {
  return JSON.stringify(String(value == null ? '' : value));
}

function decodeExtraString(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function toIsoOrNull(val) {
  if (!val) return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function tareWeightOf(spool) {
  // Spoolman v0.27.1 rule: explicit 0 must stay 0 (only null/undefined falls back).
  if (spool.spoolWeight !== null && spool.spoolWeight !== undefined && spool.spoolWeight !== '') {
    const n = Number(spool.spoolWeight);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  return null;
}

function nextSpoolmanId(spools) {
  let maxId = 0;
  for (const s of spools) {
    const id = parseInt(s.spoolmanId, 10);
    if (Number.isFinite(id) && id > maxId) maxId = id;
  }
  return maxId + 1;
}

// ------------------------------------------------------------ Vendor registry

async function readVendors() {
  return readJsonSafe(vendorsFile(), []);
}

async function ensureVendorsForSpools(spools) {
  return withFileLock(vendorsFile(), async () => {
    const vendors = await readJsonSafe(vendorsFile(), []);
    let changed = false;
    let maxId = vendors.reduce((m, v) => Math.max(m, parseInt(v.id, 10) || 0), 0);

    const byKey = new Map(vendors.map((v) => [String(v.name || '').trim().toLowerCase(), v]));
    const ensure = (rawName) => {
      const name = String(rawName || 'Generic').trim() || 'Generic';
      const key = name.toLowerCase();
      let v = byKey.get(key);
      if (!v) {
        maxId += 1;
        v = {
          id: maxId,
          registered: new Date().toISOString(),
          name,
          comment: null,
          empty_spool_weight: null,
          external_id: null,
          extra: {},
        };
        vendors.push(v);
        byKey.set(key, v);
        changed = true;
      }
      return v;
    };

    for (const s of spools) ensure(s.brand || 'Generic');
    if (changed) await writeJsonAtomic(vendorsFile(), vendors);
    return { vendors, byKey };
  });
}

// --------------------------------------------------- Filament tag & staged DB

async function readFilamentTagsMap() {
  return readJsonSafe(filamentTagsFile(), {});
}

async function readStagedFilaments() {
  return readJsonSafe(filamentsFile(), []);
}

/**
 * Check global 1-to-1 UID uniqueness across all spools AND filament tags.
 * Returns `{ spool_id, filament_id }` of the holder, or null if unclaimed.
 */
function findGlobalTagHolder(spools, filamentTagsMap, uid) {
  for (const s of spools) {
    syncSpoolTagFields(s);
    if (s.tags.some((t) => t.uid === uid)) {
      return { spool_id: s.spoolmanId, filament_id: null, spool: s };
    }
  }
  for (const [filIdStr, tags] of Object.entries(filamentTagsMap || {})) {
    if (Array.isArray(tags) && tags.some((t) => normalizeTagUid(t.uid) === uid)) {
      return { spool_id: null, filament_id: parseInt(filIdStr, 10), spool: null };
    }
  }
  return null;
}

// --------------------------------------------------------- Wire serialization

function toSpoolmanFilament(spool, { vendorMap = null, filamentTagsMap = null } = {}) {
  const id = spool.spoolmanId;
  const brandName = String(spool.brand || 'Generic').trim() || 'Generic';
  const vendor = vendorMap?.get(brandName.toLowerCase()) || {
    id: 1,
    registered: spool.dateAdded || new Date().toISOString(),
    name: brandName,
    comment: null,
    empty_spool_weight: null,
    external_id: null,
    extra: {},
  };

  const netWeight = netWeightOf(spool);
  const minT = parseFloat(spool.minTemp);
  const maxT = parseFloat(spool.maxTemp);
  const extruderTemp = Number.isFinite(minT) && Number.isFinite(maxT)
    ? Math.round((minT + maxT) / 2)
    : (Number.isFinite(maxT) ? maxT : null);

  const bedMin = parseFloat(spool.bedMinTemp);
  const bedMax = parseFloat(spool.bedMaxTemp);
  const bedTemp = Number.isFinite(bedMin) && Number.isFinite(bedMax)
    ? Math.round((bedMin + bedMax) / 2)
    : (Number.isFinite(bedMax) ? bedMax : null);

  const hexRaw = String(spool.colourHex || spool.colorHex || '').replace(/^#/, '').toUpperCase();
  const colorHex = /^[0-9A-F]{6}$/.test(hexRaw) ? hexRaw : null;
  const filTags = Array.isArray(filamentTagsMap?.[String(id)]) ? filamentTagsMap[String(id)] : [];

  return {
    id,
    registered: toIsoOrNull(spool.dateAdded) || new Date().toISOString(),
    name: spool.name || `${brandName} ${spool.type || 'PLA'}`,
    vendor,
    material: spool.type || 'PLA',
    price: spool.price !== undefined && spool.price !== null ? Number(spool.price) : null,
    density: densityFor(spool.type),
    diameter: FILAMENT_DIAMETER_MM,
    weight: netWeight,
    spool_weight: tareWeightOf(spool),
    article_number: null,
    comment: spool.notes || null,
    settings_extruder_temp: extruderTemp,
    settings_bed_temp: bedTemp,
    color_hex: colorHex,
    multi_color_hexes: null,
    multi_color_direction: null,
    external_id: spool.id || null,
    extra: {},
    tags: filTags,
  };
}

function toSpoolmanSpool(spool, ctx = {}) {
  syncSpoolTagFields(spool);
  const tags = Array.isArray(spool.tags) ? spool.tags : [];
  const id = spool.spoolmanId;
  const netWeight = netWeightOf(spool);
  const usedWeight = Math.round(usedWeightOf(spool) * 100) / 100;
  const remainingWeight = Math.round(Math.max(0, netWeight - usedWeight) * 100) / 100;
  const usedLength = Math.round(gramsToMm(usedWeight, spool.type) * 100) / 100;
  const remainingLength = Math.round(gramsToMm(remainingWeight, spool.type) * 100) / 100;

  const extra = { ...(spool.extra && typeof spool.extra === 'object' ? spool.extra : {}) };
  if (tags.length > 0) {
    extra.card_uids = encodeExtraString(tags.map((t) => t.uid).join(','));
  } else {
    delete extra.card_uids;
  }

  const firstUsed = spool.dateOpened
    ? toIsoOrNull(spool.dateOpened)
    : (spool.opened ? toIsoOrNull(spool.dateAdded) : null);

  return {
    id,
    registered: toIsoOrNull(spool.dateAdded) || new Date().toISOString(),
    first_used: firstUsed,
    last_used: toIsoOrNull(spool.lastUsed),
    filament: toSpoolmanFilament(spool, ctx),
    price: spool.price !== undefined && spool.price !== null ? Number(spool.price) : null,
    initial_weight: netWeight,
    spool_weight: tareWeightOf(spool),
    remaining_weight: remainingWeight,
    used_weight: usedWeight,
    remaining_length: remainingLength,
    used_length: usedLength,
    location: spool.location || null,
    lot_nr: spool.lotNr || null,
    comment: spool.notes || null,
    archived: Boolean(spool.archived),
    extra,
    tags: tags.map((t) => ({
      uid: t.uid,
      format: t.format || null,
      added: toIsoOrNull(t.added) || toIsoOrNull(spool.dateAdded) || new Date().toISOString(),
    })),
  };
}

// ------------------------------------------------------------ Startup migration

async function migrateSpoolsForSpoolman(dbFile, logMsg, spoolsStore = null) {
  const run = async (spools) => {
    let maxId = 0;
    for (const s of spools) {
      const id = parseInt(s.spoolmanId, 10);
      if (Number.isFinite(id) && id > maxId) maxId = id;
    }

    let changed = false;
    const seenUids = new Map(); // uid -> spoolmanId

    for (const s of spools) {
      if (!Number.isFinite(parseInt(s.spoolmanId, 10))) {
        maxId += 1;
        s.spoolmanId = maxId;
        changed = true;
      }
      if (s.netWeight === undefined || s.netWeight === null || !(parseFloat(s.netWeight) > 0)) {
        s.netWeight = DEFAULT_NET_WEIGHT;
        changed = true;
      }
      if (s.usedWeight === undefined || s.usedWeight === null || !Number.isFinite(parseFloat(s.usedWeight))) {
        const pct = parseFloat(s.usedPercentage) || 0;
        s.usedWeight = (pct / 100) * netWeightOf(s);
        changed = true;
      }
      if (s.archived === undefined) { s.archived = false; changed = true; }
      if (s.spoolWeight === undefined) { s.spoolWeight = null; changed = true; }
      if (s.lastUsed === undefined) { s.lastUsed = null; changed = true; }
      if (s.location === undefined) { s.location = null; changed = true; }
      if (s.lotNr === undefined) { s.lotNr = null; changed = true; }
      if (s.price === undefined) { s.price = null; changed = true; }
      if (!s.extra || typeof s.extra !== 'object') { s.extra = {}; changed = true; }

      if (syncSpoolTagFields(s)) changed = true;

      // Enforce global 1-to-1 UID uniqueness on startup migration (Spoolman v0.27.1 invariant)
      const deduped = [];
      for (const tag of s.tags) {
        if (seenUids.has(tag.uid)) {
          logMsg('WARNING', `Spoolman v0.27.1 migration: removed duplicate tag ${tag.uid} from spool #${s.spoolmanId} (already owned by #${seenUids.get(tag.uid)})`);
          changed = true;
          continue;
        }
        seenUids.set(tag.uid, s.spoolmanId);
        deduped.push(tag);
      }
      if (deduped.length !== s.tags.length) {
        s.tags = deduped;
        s.cardUids = deduped.map((t) => t.uid);
      }
    }

    if (changed) {
      logMsg('INFO', `Migrated ${spools.length} spool(s) for Spoolman v${SPOOLMAN_COMPAT_VERSION} compatibility.`);
    }
    return changed;
  };

  if (spoolsStore) {
    await spoolsStore.withLock(async (spools, { markDirty }) => {
      if (await run(spools)) markDirty();
    });
  } else {
    const spools = await readJsonSafe(dbFile, []);
    if (await run(spools)) await writeJsonAtomic(dbFile, spools);
  }
}

// ------------------------------------------------------------------ WebSocket

function parseWsSubscription(pathname) {
  const clean = (pathname || '').replace(/\/+$/, '');
  if (clean === '/api/v1') return { kind: 'all' };
  const mEntity = clean.match(/^\/api\/v1\/(spool|filament|vendor)\/(\d+)$/);
  if (mEntity) return { kind: 'entity', resource: mEntity[1], id: parseInt(mEntity[2], 10) };
  if (clean === '/api/v1/spool') return { kind: 'resource', resource: 'spool' };
  if (clean === '/api/v1/filament') return { kind: 'resource', resource: 'filament' };
  if (clean === '/api/v1/vendor') return { kind: 'resource', resource: 'vendor' };
  if (clean === '/api/v1/setting') return { kind: 'resource', resource: 'setting' };
  if (clean === '/api/v1/tag' || clean === '/api/v1/tag/scan') return { kind: 'tag_scan' };
  return null;
}

function broadcastResourceEvent(resource, type, payload, entityId = null) {
  if (!wss) return;
  const message = JSON.stringify({
    type,
    resource,
    date: new Date().toISOString(),
    payload,
  });
  wss.clients.forEach((client) => {
    if (client.readyState !== 1) return;
    const sub = client._spoolmanSub;
    if (!sub) return;
    const match =
      sub.kind === 'all' ||
      (sub.kind === 'resource' && sub.resource === resource) ||
      (sub.kind === 'entity' && sub.resource === resource && sub.id === entityId);
    if (match) client.send(message);
  });
}

function broadcastSpoolEvent(type, spool, ctx = {}) {
  if (!wss || !spool || !Number.isFinite(parseInt(spool.spoolmanId, 10))) return;
  const payload = toSpoolmanSpool(spool, ctx);
  broadcastResourceEvent('spool', type, payload, payload.id);
}

function broadcastTagScanEvent(scanPayload) {
  if (!wss) return;
  const message = JSON.stringify({
    type: 'scan',
    resource: 'tag',
    date: new Date().toISOString(),
    payload: scanPayload,
  });
  wss.clients.forEach((client) => {
    if (client.readyState !== 1) return;
    const sub = client._spoolmanSub;
    if (sub && (sub.kind === 'all' || sub.kind === 'tag_scan')) {
      client.send(message);
    }
  });
}

function attachSpoolmanWebSocket(server, logMsg) {
  const log = typeof logMsg === 'function' ? logMsg : (deps?.logMsg || (() => {}));
  wss = new WebSocketServer({ noServer: true });

  const heartbeat = setInterval(() => {
    wss.clients.forEach((ws) => {
      if (ws.isAlive === false) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);
  heartbeat.unref?.();
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws, req, sub) => {
    ws.isAlive = true;
    ws._spoolmanSub = sub;
    ws.on('pong', () => { ws.isAlive = true; });
    log('INFO', `Spoolman WS client connected (${req.url})`);
    ws.on('close', () => {
      log('INFO', `Spoolman WS client disconnected (${req.url})`);
    });
  });

  server.on('upgrade', (request, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(request.url, 'http://localhost').pathname;
    } catch {
      socket.destroy();
      return;
    }
    const sub = parseWsSubscription(pathname);
    if (sub) {
      if (!apiEnabled()) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request, sub);
      });
    } else {
      socket.destroy();
    }
  });
}

// ------------------------------------------------------------- Filtering/Sort

function getByDotPath(obj, pathStr) {
  return String(pathStr).split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

function applySort(items, sortParam) {
  if (!sortParam) return items;
  const specs = String(sortParam).split(',').map((part) => {
    const [field, dir = 'asc'] = part.trim().split(':');
    return { field, desc: dir.toLowerCase() === 'desc' };
  }).filter((s) => s.field);
  if (!specs.length) return items;

  return [...items].sort((a, b) => {
    for (const { field, desc } of specs) {
      const va = getByDotPath(a, field);
      const vb = getByDotPath(b, field);
      if (va == null && vb == null) continue;
      if (va == null) return desc ? 1 : -1;
      if (vb == null) return desc ? -1 : 1;
      let cmp = 0;
      if (typeof va === 'number' && typeof vb === 'number') {
        cmp = va - vb;
      } else {
        cmp = String(va).localeCompare(String(vb), undefined, { numeric: true, sensitivity: 'base' });
      }
      if (cmp !== 0) return desc ? -cmp : cmp;
    }
    return 0;
  });
}

function applyPagination(items, req, res) {
  res.setHeader('x-total-count', String(items.length));
  res.setHeader('Access-Control-Expose-Headers', 'x-total-count');
  const offset = parseInt(req.query.offset, 10);
  const limit = parseInt(req.query.limit, 10);
  let out = items;
  if (Number.isFinite(offset) && offset > 0) out = out.slice(offset);
  if (Number.isFinite(limit) && limit >= 0) out = out.slice(0, limit);
  return out;
}

function matchesFilterText(actual, query) {
  if (!query) return true;
  const q = String(query).trim().toLowerCase();
  if (!q) return true;
  if (q.startsWith('"') && q.endsWith('"') && q.length >= 2) {
    return String(actual || '').toLowerCase() === q.slice(1, -1);
  }
  return String(actual || '').toLowerCase().includes(q);
}

// ----------------------------------------------------------------- HTTP API

function registerSpoolmanApi(app, config) {
  deps = config;

  const findBySpoolmanId = (spools, rawId) => {
    const numId = parseInt(rawId, 10);
    if (!Number.isFinite(numId)) return -1;
    return spools.findIndex((s) => s.spoolmanId === numId);
  };

  // Gate all /api/v1/* endpoints on the Spoolman API enabled setting
  app.use('/api/v1', (req, res, next) => {
    if (!apiEnabled()) {
      return res.status(503).json({ message: 'Spoolman API is disabled in SpoolKeep settings.' });
    }
    next();
  });

  // ---- Info & Health ----
  app.get('/api/v1/info', (req, res) => {
    res.json({
      version: SPOOLMAN_COMPAT_VERSION,
      debug_mode: false,
      automatic_backups: false,
      data_dir: deps.dataDir,
      backups_dir: deps.dataDir,
      db_type: 'json',
      git_commit: 'spoolkeep',
      build_date: new Date().toISOString(),
    });
  });

  app.get('/api/v1/health', (req, res) => {
    res.json({ status: 'healthy' });
  });

  // ---- Settings (used by Fluidd/Mainsail on connect) ----
  const DEFAULT_SM_SETTINGS = {
    currency: { value: '"USD"', is_set: false, type: 'string' },
    round_prices: { value: 'false', is_set: false, type: 'boolean' },
    base_url: { value: '""', is_set: false, type: 'string' },
  };

  app.get(['/api/v1/setting', '/api/v1/setting/'], async (req, res) => {
    const stored = await readJsonSafe(spoolmanSettingsFile(), {});
    res.json({ ...DEFAULT_SM_SETTINGS, ...stored });
  });

  app.get('/api/v1/setting/:key', async (req, res) => {
    const stored = await readJsonSafe(spoolmanSettingsFile(), {});
    const all = { ...DEFAULT_SM_SETTINGS, ...stored };
    if (all[req.params.key]) return res.json(all[req.params.key]);
    res.json({ value: '""', is_set: false, type: 'string' });
  });

  app.post('/api/v1/setting/:key', async (req, res) => {
    const key = String(req.params.key || '').trim();
    if (!key) return res.status(400).json({ message: 'Invalid setting key' });
    const rawVal = typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? '');
    const entry = { value: rawVal, is_set: true, type: 'string' };
    await withFileLock(spoolmanSettingsFile(), async () => {
      const stored = await readJsonSafe(spoolmanSettingsFile(), {});
      stored[key] = entry;
      await writeJsonAtomic(spoolmanSettingsFile(), stored);
    });
    broadcastResourceEvent('setting', 'updated', { key, ...entry });
    res.json(entry);
  });

  // ---- Custom Fields ----
  app.get('/api/v1/field/:entityType', async (req, res) => {
    const { entityType } = req.params;
    if (!VALID_FIELD_ENTITIES.has(entityType)) {
      return res.status(400).json({ message: 'entity_type must be spool, filament, or vendor' });
    }
    const allFields = await readJsonSafe(deps.fieldsFile, {});
    res.json(Object.values(allFields[entityType] || {}));
  });

  app.post('/api/v1/field/:entityType/:key', async (req, res) => {
    const { entityType, key } = req.params;
    if (!VALID_FIELD_ENTITIES.has(entityType)) {
      return res.status(400).json({ message: 'entity_type must be spool, filament, or vendor' });
    }
    const body = req.body || {};
    const fieldDef = {
      name: body.name || key,
      order: typeof body.order === 'number' ? body.order : 0,
      unit: body.unit || null,
      field_type: body.field_type || 'text',
      default_value: body.default_value !== undefined ? body.default_value : null,
      choices: Array.isArray(body.choices) ? body.choices : null,
      multi_choice: body.multi_choice !== undefined ? Boolean(body.multi_choice) : null,
      key,
      entity_type: entityType,
    };
    const list = await withFileLock(deps.fieldsFile, async () => {
      const allFields = await readJsonSafe(deps.fieldsFile, {});
      if (!allFields[entityType]) allFields[entityType] = {};
      allFields[entityType][key] = fieldDef;
      await writeJsonAtomic(deps.fieldsFile, allFields);
      return Object.values(allFields[entityType]);
    });
    res.json(list);
  });

  app.delete('/api/v1/field/:entityType/:key', async (req, res) => {
    const { entityType, key } = req.params;
    if (!VALID_FIELD_ENTITIES.has(entityType)) {
      return res.status(400).json({ message: 'entity_type must be spool, filament, or vendor' });
    }
    const result = await withFileLock(deps.fieldsFile, async () => {
      const allFields = await readJsonSafe(deps.fieldsFile, {});
      if (!allFields[entityType] || !allFields[entityType][key]) return null;
      delete allFields[entityType][key];
      await writeJsonAtomic(deps.fieldsFile, allFields);
      return Object.values(allFields[entityType]);
    });
    if (!result) return res.status(404).json({ message: `Field ${key} not found.` });
    res.json(result);
  });

  // ---- Distinct helper lists ----
  app.get('/api/v1/location', async (req, res) => {
    const spools = await deps.spoolsStore.read();
    res.json([...new Set(spools.map((s) => s.location).filter(Boolean))].sort());
  });

  app.get('/api/v1/material', async (req, res) => {
    const spools = await deps.spoolsStore.read();
    res.json([...new Set(spools.map((s) => s.type).filter(Boolean))].sort());
  });

  app.get('/api/v1/lot_nr', async (req, res) => {
    const spools = await deps.spoolsStore.read();
    res.json([...new Set(spools.map((s) => s.lotNr).filter(Boolean))].sort());
  });

  // ---- Vendors CRUD ----
  app.get('/api/v1/vendor', async (req, res) => {
    const spools = await deps.spoolsStore.read();
    const { vendors } = await ensureVendorsForSpools(spools);
    let result = vendors;
    if (req.query.name) {
      result = result.filter((v) => matchesFilterText(v.name, req.query.name));
    }
    result = applySort(result, req.query.sort);
    res.json(applyPagination(result, req, res));
  });

  app.get('/api/v1/vendor/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const spools = await deps.spoolsStore.read();
    const { vendors } = await ensureVendorsForSpools(spools);
    const found = vendors.find((v) => v.id === id);
    if (!found) return res.status(404).json({ message: `No vendor with ID ${req.params.id} found.` });
    res.json(found);
  });

  app.post('/api/v1/vendor', async (req, res) => {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(422).json({ message: 'name is required' });
    const created = await withFileLock(vendorsFile(), async () => {
      const vendors = await readJsonSafe(vendorsFile(), []);
      const existing = vendors.find((v) => v.name.toLowerCase() === name.toLowerCase());
      if (existing) return existing;
      const maxId = vendors.reduce((m, v) => Math.max(m, parseInt(v.id, 10) || 0), 0);
      const vendor = {
        id: maxId + 1,
        registered: new Date().toISOString(),
        name,
        comment: req.body.comment ?? null,
        empty_spool_weight: req.body.empty_spool_weight !== undefined && req.body.empty_spool_weight !== null
          ? Number(req.body.empty_spool_weight)
          : null,
        external_id: req.body.external_id ?? null,
        extra: req.body.extra && typeof req.body.extra === 'object' ? req.body.extra : {},
      };
      vendors.push(vendor);
      await writeJsonAtomic(vendorsFile(), vendors);
      return vendor;
    });
    broadcastResourceEvent('vendor', 'added', created, created.id);
    res.status(200).json(created);
  });

  app.patch('/api/v1/vendor/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const updated = await withFileLock(vendorsFile(), async () => {
      const vendors = await readJsonSafe(vendorsFile(), []);
      const v = vendors.find((item) => item.id === id);
      if (!v) return null;
      if (req.body.name !== undefined) v.name = String(req.body.name).trim() || v.name;
      if (req.body.comment !== undefined) v.comment = req.body.comment;
      if (req.body.empty_spool_weight !== undefined) {
        v.empty_spool_weight = req.body.empty_spool_weight === null ? null : Number(req.body.empty_spool_weight);
      }
      if (req.body.external_id !== undefined) v.external_id = req.body.external_id;
      if (req.body.extra && typeof req.body.extra === 'object') {
        v.extra = { ...(v.extra || {}), ...req.body.extra };
      }
      await writeJsonAtomic(vendorsFile(), vendors);
      return v;
    });
    if (!updated) return res.status(404).json({ message: `No vendor with ID ${req.params.id} found.` });
    broadcastResourceEvent('vendor', 'updated', updated, updated.id);
    res.json(updated);
  });

  app.delete('/api/v1/vendor/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const removed = await withFileLock(vendorsFile(), async () => {
      const vendors = await readJsonSafe(vendorsFile(), []);
      const idx = vendors.findIndex((v) => v.id === id);
      if (idx === -1) return null;
      const [item] = vendors.splice(idx, 1);
      await writeJsonAtomic(vendorsFile(), vendors);
      return item;
    });
    if (!removed) return res.status(404).json({ message: `No vendor with ID ${req.params.id} found.` });
    broadcastResourceEvent('vendor', 'deleted', removed, removed.id);
    res.json({ message: 'Success!' });
  });

  // ---- Filaments CRUD + Native Filament Tags ----
  async function listAllFilaments(spools) {
    const { vendors, byKey: vendorMap } = await ensureVendorsForSpools(spools);
    const filamentTagsMap = await readFilamentTagsMap();
    const staged = await readStagedFilaments();
    const vendorById = new Map(vendors.map((v) => [v.id, v]));
    const fromSpools = spools.map((s) => toSpoolmanFilament(s, { vendorMap, filamentTagsMap }));
    const spoolIds = new Set(fromSpools.map((f) => f.id));
    const extraStaged = staged
      .filter((f) => !spoolIds.has(f.id))
      .map((f) => ({
        ...f,
        vendor: f.vendor_id ? (vendorById.get(f.vendor_id) || f.vendor || null) : (f.vendor || null),
        tags: Array.isArray(filamentTagsMap[String(f.id)]) ? filamentTagsMap[String(f.id)] : [],
      }));
    return { filaments: [...fromSpools, ...extraStaged], vendors, vendorMap, filamentTagsMap };
  }

  app.get('/api/v1/filament', async (req, res) => {
    const spools = await deps.spoolsStore.read();
    let { filaments } = await listAllFilaments(spools);

    if (req.query.tag !== undefined) {
      const uid = normalizeTagUid(req.query.tag);
      if (!uid) return res.status(400).json({ message: 'Invalid tag UID (must be hex)' });
      filaments = filaments.filter((f) => (f.tags || []).some((t) => normalizeTagUid(t.uid) === uid));
    }
    if (req.query['vendor.id']) {
      const vid = parseInt(req.query['vendor.id'], 10);
      filaments = filaments.filter((f) => f.vendor?.id === vid);
    }
    if (req.query['vendor.name']) {
      filaments = filaments.filter((f) => matchesFilterText(f.vendor?.name, req.query['vendor.name']));
    }
    if (req.query.material) {
      filaments = filaments.filter((f) => matchesFilterText(f.material, req.query.material));
    }
    if (req.query.name) {
      filaments = filaments.filter((f) => matchesFilterText(f.name, req.query.name));
    }

    filaments = applySort(filaments, req.query.sort);
    res.json(applyPagination(filaments, req, res));
  });

  app.get('/api/v1/filament/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const spools = await deps.spoolsStore.read();
    const { filaments } = await listAllFilaments(spools);
    const found = filaments.find((f) => f.id === id);
    if (!found) return res.status(404).json({ message: `No filament with ID ${req.params.id} found.` });
    res.json(found);
  });

  app.post('/api/v1/filament', async (req, res) => {
    const spools = await deps.spoolsStore.read();
    const { vendors } = await ensureVendorsForSpools(spools);
    const body = req.body || {};
    const vendor = body.vendor_id ? vendors.find((v) => v.id === parseInt(body.vendor_id, 10)) : null;

    const created = await withFileLock(filamentsFile(), async () => {
      const staged = await readJsonSafe(filamentsFile(), []);
      const maxId = Math.max(
        spools.reduce((m, s) => Math.max(m, parseInt(s.spoolmanId, 10) || 0), 0),
        staged.reduce((m, f) => Math.max(m, parseInt(f.id, 10) || 0), 0),
        10000
      );
      const id = maxId + 1;
      const fil = {
        id,
        registered: new Date().toISOString(),
        name: body.name || `${vendor?.name || 'Generic'} ${body.material || 'PLA'}`,
        vendor: vendor || null,
        vendor_id: vendor?.id || null,
        material: body.material || 'PLA',
        price: body.price !== undefined && body.price !== null ? Number(body.price) : null,
        density: Number.isFinite(Number(body.density)) ? Number(body.density) : densityFor(body.material),
        diameter: Number.isFinite(Number(body.diameter)) ? Number(body.diameter) : FILAMENT_DIAMETER_MM,
        weight: Number.isFinite(Number(body.weight)) ? Number(body.weight) : DEFAULT_NET_WEIGHT,
        spool_weight: body.spool_weight !== undefined && body.spool_weight !== null ? Number(body.spool_weight) : null,
        article_number: body.article_number ?? null,
        comment: body.comment ?? null,
        settings_extruder_temp: body.settings_extruder_temp !== undefined && body.settings_extruder_temp !== null ? Number(body.settings_extruder_temp) : null,
        settings_bed_temp: body.settings_bed_temp !== undefined && body.settings_bed_temp !== null ? Number(body.settings_bed_temp) : null,
        color_hex: body.color_hex ? String(body.color_hex).replace(/^#/, '').toUpperCase() : null,
        multi_color_hexes: body.multi_color_hexes ?? null,
        multi_color_direction: body.multi_color_direction ?? null,
        external_id: body.external_id ?? null,
        extra: body.extra && typeof body.extra === 'object' ? body.extra : {},
        tags: [],
      };
      staged.push(fil);
      await writeJsonAtomic(filamentsFile(), staged);
      return fil;
    });

    broadcastResourceEvent('filament', 'added', created, created.id);
    res.status(200).json(created);
  });

  app.patch('/api/v1/filament/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const body = req.body || {};

    // Update backing spool if this filament belongs to a SpoolKeep spool
    let updatedSpool = null;
    await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
      const idx = findBySpoolmanId(spools, id);
      if (idx === -1) return;
      const s = spools[idx];
      if (body.name !== undefined) s.name = String(body.name);
      if (body.material !== undefined) s.type = String(body.material);
      if (body.color_hex !== undefined) s.colourHex = `#${String(body.color_hex).replace(/^#/, '').toUpperCase()}`;
      if (body.weight !== undefined && Number(body.weight) > 0) {
        s.netWeight = Number(body.weight);
        syncUsedPercentage(s);
      }
      if (body.spool_weight !== undefined) {
        s.spoolWeight = body.spool_weight === null ? null : Number(body.spool_weight);
      }
      if (body.settings_extruder_temp !== undefined && Number.isFinite(Number(body.settings_extruder_temp))) {
        const t = Number(body.settings_extruder_temp);
        s.minTemp = t - 10;
        s.maxTemp = t + 10;
      }
      if (body.settings_bed_temp !== undefined && Number.isFinite(Number(body.settings_bed_temp))) {
        const b = Number(body.settings_bed_temp);
        s.bedMinTemp = b;
        s.bedMaxTemp = b;
      }
      if (body.comment !== undefined) s.notes = body.comment || '';
      if (body.price !== undefined) s.price = body.price === null ? null : Number(body.price);
      if (body.vendor_id !== undefined) {
        const vendors = await readVendors();
        const v = vendors.find((item) => item.id === parseInt(body.vendor_id, 10));
        if (v) s.brand = v.name;
      }
      markDirty();
      updatedSpool = s;
    });

    if (updatedSpool) {
      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();
      const fil = toSpoolmanFilament(updatedSpool, { vendorMap, filamentTagsMap });
      broadcastResourceEvent('filament', 'updated', fil, fil.id);
      broadcastSpoolEvent('updated', updatedSpool, { vendorMap, filamentTagsMap });
      return res.json(fil);
    }

    // Otherwise check staged filaments
    const updatedStaged = await withFileLock(filamentsFile(), async () => {
      const staged = await readJsonSafe(filamentsFile(), []);
      const f = staged.find((item) => item.id === id);
      if (!f) return null;
      Object.assign(f, body, { id: f.id });
      await writeJsonAtomic(filamentsFile(), staged);
      return f;
    });
    if (!updatedStaged) return res.status(404).json({ message: `No filament with ID ${req.params.id} found.` });
    broadcastResourceEvent('filament', 'updated', updatedStaged, updatedStaged.id);
    res.json(updatedStaged);
  });

  app.delete('/api/v1/filament/:id', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const removed = await withFileLock(filamentsFile(), async () => {
      const staged = await readJsonSafe(filamentsFile(), []);
      const idx = staged.findIndex((f) => f.id === id);
      if (idx === -1) return null;
      const [item] = staged.splice(idx, 1);
      await writeJsonAtomic(filamentsFile(), staged);
      return item;
    });
    if (!removed) return res.status(404).json({ message: `No standalone filament with ID ${req.params.id} found.` });
    await withFileLock(filamentTagsFile(), async () => {
      const map = await readJsonSafe(filamentTagsFile(), {});
      if (map[String(id)]) {
        delete map[String(id)];
        await writeJsonAtomic(filamentTagsFile(), map);
      }
    });
    broadcastResourceEvent('filament', 'deleted', removed, removed.id);
    res.json({ message: 'Success!' });
  });

  app.post('/api/v1/filament/:id/tag', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const uid = normalizeTagUid(req.body?.uid);
    if (!uid) return res.status(400).json({ message: 'Invalid tag UID (must be hex)' });
    const format = normalizeTagFormat(req.body?.format);

    const spools = await deps.spoolsStore.read();
    const { filaments } = await listAllFilaments(spools);
    const target = filaments.find((f) => f.id === id);
    if (!target) return res.status(404).json({ message: `No filament with ID ${req.params.id} found.` });

    const outcome = await withFileLock(filamentTagsFile(), async () => {
      const map = await readJsonSafe(filamentTagsFile(), {});
      const holder = findGlobalTagHolder(spools, map, uid);
      if (holder && (holder.spool_id !== null || holder.filament_id !== id)) {
        return { conflict: holder };
      }
      const list = Array.isArray(map[String(id)]) ? map[String(id)] : [];
      const existing = list.find((t) => normalizeTagUid(t.uid) === uid);
      if (existing) {
        if (format && existing.format !== format) {
          existing.format = format;
          await writeJsonAtomic(filamentTagsFile(), map);
        }
        return { status: 200, tag: existing };
      }
      const tag = { uid, format, added: new Date().toISOString() };
      list.push(tag);
      map[String(id)] = list;
      await writeJsonAtomic(filamentTagsFile(), map);
      return { status: 201, tag };
    });

    if (outcome.conflict) {
      return res.status(409).json({
        message: outcome.conflict.spool_id != null
          ? `Tag ${uid} is already linked to spool #${outcome.conflict.spool_id}.`
          : `Tag ${uid} is already linked to filament #${outcome.conflict.filament_id}.`,
        spool_id: outcome.conflict.spool_id,
        filament_id: outcome.conflict.filament_id,
      });
    }
    const refreshed = await listAllFilaments(spools);
    const updatedFil = refreshed.filaments.find((f) => f.id === id);
    if (updatedFil) broadcastResourceEvent('filament', 'updated', updatedFil, id);
    res.status(outcome.status).json(outcome.tag);
  });

  app.delete('/api/v1/filament/:id/tag/:uid', async (req, res) => {
    const id = parseInt(req.params.id, 10);
    const uid = normalizeTagUid(req.params.uid);
    if (!uid) return res.status(400).json({ message: 'Invalid tag UID' });

    const removed = await withFileLock(filamentTagsFile(), async () => {
      const map = await readJsonSafe(filamentTagsFile(), {});
      const list = Array.isArray(map[String(id)]) ? map[String(id)] : null;
      if (!list) return false;
      const next = list.filter((t) => normalizeTagUid(t.uid) !== uid);
      if (next.length === list.length) return false;
      if (next.length) map[String(id)] = next;
      else delete map[String(id)];
      await writeJsonAtomic(filamentTagsFile(), map);
      return true;
    });
    if (!removed) return res.status(404).json({ message: `Tag ${uid} not found on filament ${id}.` });

    const spools = await deps.spoolsStore.read();
    const refreshed = await listAllFilaments(spools);
    const updatedFil = refreshed.filaments.find((f) => f.id === id);
    if (updatedFil) broadcastResourceEvent('filament', 'updated', updatedFil, id);
    res.status(204).end();
  });

  // ---- Tag Scanner & Reader Registry (Spoolman v0.27.0+) ----
  app.post('/api/v1/tag/scan', async (req, res) => {
    const uid = normalizeTagUid(req.body?.uid);
    if (!uid) return res.status(400).json({ message: 'Invalid tag UID (must be hex)' });

    const readerId = String(req.body?.reader_id || req.ip || 'unknown').trim();
    const name = req.body?.name ? String(req.body.name).trim() : readerId;
    const now = new Date().toISOString();
    tagReaders.set(readerId, { reader_id: readerId, name, last_seen: now });

    const spools = await deps.spoolsStore.read();
    const filamentTagsMap = await readFilamentTagsMap();
    const holder = findGlobalTagHolder(spools, filamentTagsMap, uid);

    const payload = {
      uid,
      reader_id: readerId,
      name,
      matched_spool_id: holder?.spool_id ?? null,
      matched_filament_id: holder?.filament_id ?? null,
      decoded: null,
    };

    broadcastTagScanEvent(payload);
    res.json(payload);
  });

  app.get('/api/v1/tag/reader', (req, res) => {
    const cutoff = Date.now() - READER_TTL_MS;
    const active = [];
    for (const [id, info] of tagReaders.entries()) {
      if (new Date(info.last_seen).getTime() < cutoff) {
        tagReaders.delete(id);
      } else {
        active.push(info);
      }
    }
    res.json(active);
  });

  // ---- Spools CRUD + Native Spool Tags + Usage / Measure ----
  app.get('/api/v1/spool', async (req, res) => {
    try {
      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();

      const allowArchived = req.query.allow_archived === 'true' || req.query.allow_archived === '1';

      let tagFilter = null;
      if (req.query.tag !== undefined) {
        tagFilter = normalizeTagUid(req.query.tag);
        if (!tagFilter) {
          return res.status(400).json({ message: 'Invalid tag UID (must be hex)' });
        }
      }

      let result = spools.map((s) => toSpoolmanSpool(s, { vendorMap, filamentTagsMap }));

      if (!allowArchived) {
        result = result.filter((s) => !s.archived);
      }
      if (tagFilter) {
        result = result.filter((s) => (s.tags || []).some((t) => normalizeTagUid(t.uid) === tagFilter));
      }
      if (req.query['filament.id']) {
        const fid = parseInt(req.query['filament.id'], 10);
        result = result.filter((s) => s.filament?.id === fid);
      }
      if (req.query['filament.name']) {
        result = result.filter((s) => matchesFilterText(s.filament?.name, req.query['filament.name']));
      }
      if (req.query['filament.material']) {
        result = result.filter((s) => matchesFilterText(s.filament?.material, req.query['filament.material']));
      }
      if (req.query['filament.vendor.id']) {
        const vid = parseInt(req.query['filament.vendor.id'], 10);
        result = result.filter((s) => s.filament?.vendor?.id === vid);
      }
      if (req.query['filament.vendor.name']) {
        result = result.filter((s) => matchesFilterText(s.filament?.vendor?.name, req.query['filament.vendor.name']));
      }
      if (req.query.location) {
        result = result.filter((s) => matchesFilterText(s.location, req.query.location));
      }
      if (req.query.lot_nr) {
        result = result.filter((s) => matchesFilterText(s.lot_nr, req.query.lot_nr));
      }

      result = applySort(result, req.query.sort);
      res.json(applyPagination(result, req, res));
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to list spools', error);
      res.status(500).json({ message: 'Failed to list spools' });
    }
  });

  app.get('/api/v1/spool/:id', async (req, res) => {
    try {
      const spools = await deps.spoolsStore.read();
      const idx = findBySpoolmanId(spools, req.params.id);
      if (idx === -1) {
        return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      }
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();
      res.json(toSpoolmanSpool(spools[idx], { vendorMap, filamentTagsMap }));
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to read spool', error);
      res.status(500).json({ message: 'Failed to read spool' });
    }
  });

  // Create spool (used by Paxx /filament/ Create tab & companion apps)
  app.post('/api/v1/spool', async (req, res) => {
    try {
      const body = req.body || {};
      const filamentId = parseInt(body.filament_id, 10);
      if (!Number.isFinite(filamentId)) {
        return res.status(422).json({ message: 'filament_id is required' });
      }

      const staged = await readStagedFilaments();
      const vendors = await readVendors();
      const vendorById = new Map(vendors.map((v) => [v.id, v]));

      const created = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        // Resolve filament template from staged filaments OR an existing spool
        const stagedFil = staged.find((f) => f.id === filamentId);
        const existingSpool = spools.find((s) => s.spoolmanId === filamentId);
        if (!stagedFil && !existingSpool) return null;

        const template = stagedFil || {
          name: existingSpool.name,
          vendor: { name: existingSpool.brand },
          material: existingSpool.type,
          color_hex: (existingSpool.colourHex || '#7F8C8D').replace(/^#/, ''),
          weight: netWeightOf(existingSpool),
          spool_weight: tareWeightOf(existingSpool),
          settings_extruder_temp: Math.round(((existingSpool.minTemp || 200) + (existingSpool.maxTemp || 220)) / 2),
          settings_bed_temp: existingSpool.bedMaxTemp ?? 60,
        };

        const brand = template.vendor?.name || vendorById.get(template.vendor_id)?.name || 'Generic';
        const net = Number.isFinite(Number(body.initial_weight)) && Number(body.initial_weight) > 0
          ? Number(body.initial_weight)
          : (Number.isFinite(Number(template.weight)) && Number(template.weight) > 0 ? Number(template.weight) : DEFAULT_NET_WEIGHT);

        let used = 0;
        if (body.used_weight !== undefined && body.used_weight !== null && Number.isFinite(Number(body.used_weight))) {
          used = Math.max(0, Number(body.used_weight));
        } else if (body.remaining_weight !== undefined && body.remaining_weight !== null && Number.isFinite(Number(body.remaining_weight))) {
          used = Math.max(0, net - Number(body.remaining_weight));
        }

        const extTemp = Number.isFinite(Number(template.settings_extruder_temp)) ? Number(template.settings_extruder_temp) : 210;
        const bedTemp = Number.isFinite(Number(template.settings_bed_temp)) ? Number(template.settings_bed_temp) : 60;
        const hex = template.color_hex ? `#${String(template.color_hex).replace(/^#/, '').toUpperCase()}` : '#7F8C8D';

        const spoolWeight = body.spool_weight !== undefined
          ? (body.spool_weight === null ? null : Number(body.spool_weight))
          : (template.spool_weight !== undefined ? template.spool_weight : null);

        const newSpool = {
          id: `SK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
          spoolmanId: nextSpoolmanId(spools),
          name: template.name || `${brand} ${template.material || 'PLA'}`,
          brand,
          type: template.material || 'PLA',
          colourHex: hex,
          minTemp: Math.max(150, extTemp - 10),
          maxTemp: extTemp + 10,
          bedMinTemp: bedTemp,
          bedMaxTemp: bedTemp,
          netWeight: net,
          spoolWeight: spoolWeight !== null && Number.isFinite(spoolWeight) ? spoolWeight : null,
          usedWeight: used,
          usedPercentage: Math.max(0, Math.min(100, Math.round((used / net) * 100))),
          exportedToOrca: false,
          td: null,
          notes: body.comment ?? template.comment ?? '',
          stock: 1,
          rfidLinked: false,
          rfidId: null,
          opened: Boolean(body.first_used),
          dateOpened: body.first_used || null,
          lastUsed: body.last_used || null,
          location: body.location ?? null,
          lotNr: body.lot_nr ?? null,
          price: body.price !== undefined && body.price !== null ? Number(body.price) : (template.price ?? null),
          archived: Boolean(body.archived),
          extra: body.extra && typeof body.extra === 'object' ? { ...body.extra } : {},
          tags: [],
          cardUids: [],
          dateAdded: new Date().toISOString(),
        };

        if (body.extra?.card_uids !== undefined) {
          const decoded = decodeExtraString(body.extra.card_uids);
          for (const raw of decoded.split(',')) {
            const uid = normalizeTagUid(raw);
            if (uid) newSpool.tags.push({ uid, format: null, added: newSpool.dateAdded });
          }
          syncSpoolTagFields(newSpool);
        }

        spools.push(newSpool);
        markDirty();
        return newSpool;
      });

      if (!created) return res.status(404).json({ message: `Filament ${filamentId} not found.` });

      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();
      const wire = toSpoolmanSpool(created, { vendorMap, filamentTagsMap });
      broadcastResourceEvent('spool', 'added', wire, wire.id);
      res.status(200).json(wire);
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to create spool', error);
      res.status(500).json({ message: 'Failed to create spool' });
    }
  });

  app.patch('/api/v1/spool/:id', async (req, res) => {
    try {
      const body = req.body || {};
      const filamentTagsMap = await readFilamentTagsMap();

      const outcome = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        const idx = findBySpoolmanId(spools, req.params.id);
        if (idx === -1) return { notFound: true };
        const spool = spools[idx];
        syncSpoolTagFields(spool);

        // Merge extra fields (never wipe unrelated keys)
        if (body.extra && typeof body.extra === 'object') {
          if (!spool.extra || typeof spool.extra !== 'object') spool.extra = {};
          for (const [k, v] of Object.entries(body.extra)) {
            if (k === 'card_uids') {
              const decoded = decodeExtraString(v);
              const uids = decoded.split(',').map((u) => normalizeTagUid(u)).filter(Boolean);
              // Keep existing added/format metadata for retained tags, add new ones, enforce 1-to-1
              const existingByUid = new Map(spool.tags.map((t) => [t.uid, t]));
              const nextTags = [];
              for (const uid of new Set(uids)) {
                const holder = findGlobalTagHolder(spools, filamentTagsMap, uid);
                if (holder && holder.spool_id !== spool.spoolmanId) {
                  // In legacy card_uids patch mode, strip from old spool to maintain 1-to-1 invariant
                  if (holder.spool) {
                    removeTagFromSpool(holder.spool, uid);
                  }
                }
                nextTags.push(existingByUid.get(uid) || { uid, format: null, added: new Date().toISOString() });
              }
              spool.tags = nextTags;
              spool.cardUids = nextTags.map((t) => t.uid);
            } else if (v === null) {
              delete spool.extra[k];
            } else {
              spool.extra[k] = String(v);
            }
          }
        }

        if (body.initial_weight !== undefined && body.initial_weight !== null) {
          const w = parseFloat(body.initial_weight);
          if (Number.isFinite(w) && w > 0) spool.netWeight = w;
        }
        if (body.spool_weight !== undefined) {
          if (body.spool_weight === null) {
            spool.spoolWeight = null;
          } else {
            const tw = parseFloat(body.spool_weight);
            if (Number.isFinite(tw) && tw >= 0) spool.spoolWeight = tw;
          }
        }
        if (body.used_weight !== undefined && body.used_weight !== null) {
          const w = parseFloat(body.used_weight);
          if (Number.isFinite(w) && w >= 0) spool.usedWeight = w;
        } else if (body.remaining_weight !== undefined && body.remaining_weight !== null) {
          const rem = parseFloat(body.remaining_weight);
          if (Number.isFinite(rem)) {
            spool.usedWeight = Math.max(0, netWeightOf(spool) - rem);
          }
        }
        if (body.archived !== undefined) spool.archived = Boolean(body.archived);
        if (body.comment !== undefined) spool.notes = body.comment === null ? '' : String(body.comment);
        if (body.location !== undefined) spool.location = body.location === null ? null : String(body.location);
        if (body.lot_nr !== undefined) spool.lotNr = body.lot_nr === null ? null : String(body.lot_nr);
        if (body.price !== undefined) spool.price = body.price === null ? null : Number(body.price);
        if (body.first_used !== undefined) {
          spool.dateOpened = body.first_used || null;
          if (body.first_used) spool.opened = true;
        }
        if (body.last_used !== undefined) spool.lastUsed = body.last_used || null;

        syncUsedPercentage(spool);
        markDirty();
        return { spool };
      });

      if (outcome.notFound) {
        return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      }

      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const wire = toSpoolmanSpool(outcome.spool, { vendorMap, filamentTagsMap });
      broadcastResourceEvent('spool', 'updated', wire, wire.id);
      res.json(wire);
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to patch spool', error);
      res.status(500).json({ message: 'Failed to update spool' });
    }
  });

  app.delete('/api/v1/spool/:id', async (req, res) => {
    try {
      const removed = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        const idx = findBySpoolmanId(spools, req.params.id);
        if (idx === -1) return null;
        const [item] = spools.splice(idx, 1);
        markDirty();
        return item;
      });
      if (!removed) return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      broadcastSpoolEvent('deleted', removed);
      res.json({ message: 'Success!' });
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to delete spool', error);
      res.status(500).json({ message: 'Failed to delete spool' });
    }
  });

  // ---- Native Spool Tags (Spoolman v0.27.0+ / Paxx v2.1.2-paxx12-25) ----
  app.post('/api/v1/spool/:id/tag', async (req, res) => {
    try {
      const uid = normalizeTagUid(req.body?.uid);
      if (!uid) {
        return res.status(400).json({ message: 'Invalid tag UID (must be non-empty hex)' });
      }
      const format = normalizeTagFormat(req.body?.format);
      const filamentTagsMap = await readFilamentTagsMap();

      const outcome = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        const idx = findBySpoolmanId(spools, req.params.id);
        if (idx === -1) return { notFound: true };
        const spool = spools[idx];
        syncSpoolTagFields(spool);

        const holder = findGlobalTagHolder(spools, filamentTagsMap, uid);
        if (holder && holder.spool_id !== spool.spoolmanId) {
          return { conflict: holder };
        }

        const existing = spool.tags.find((t) => t.uid === uid);
        if (existing) {
          if (format && existing.format !== format) {
            existing.format = format;
            markDirty();
          }
          return { status: 200, tag: existing, spool };
        }

        const tag = { uid, format, added: new Date().toISOString() };
        spool.tags.push(tag);
        spool.cardUids = spool.tags.map((t) => t.uid);
        markDirty();
        return { status: 201, tag, spool };
      });

      if (outcome.notFound) {
        return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      }
      if (outcome.conflict) {
        return res.status(409).json({
          message: outcome.conflict.spool_id != null
            ? `Tag ${uid} is already linked to spool #${outcome.conflict.spool_id}.`
            : `Tag ${uid} is already linked to filament #${outcome.conflict.filament_id}.`,
          spool_id: outcome.conflict.spool_id,
          filament_id: outcome.conflict.filament_id,
        });
      }

      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      broadcastSpoolEvent('updated', outcome.spool, { vendorMap, filamentTagsMap });
      res.status(outcome.status).json(outcome.tag);
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to link spool tag', error);
      res.status(500).json({ message: 'Failed to link tag' });
    }
  });

  app.delete('/api/v1/spool/:id/tag/:uid', async (req, res) => {
    try {
      const uid = normalizeTagUid(req.params.uid);
      if (!uid) return res.status(400).json({ message: 'Invalid tag UID' });

      const outcome = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        const idx = findBySpoolmanId(spools, req.params.id);
        if (idx === -1) return { notFound: 'spool' };
        const spool = spools[idx];
        const removed = removeTagFromSpool(spool, uid);
        if (!removed) return { notFound: 'tag' };
        markDirty();
        return { spool };
      });

      if (outcome.notFound === 'spool') {
        return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      }
      if (outcome.notFound === 'tag') {
        return res.status(404).json({ message: `Tag ${uid} is not linked to spool ${req.params.id}.` });
      }

      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();
      broadcastSpoolEvent('updated', outcome.spool, { vendorMap, filamentTagsMap });
      res.status(204).end();
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to unlink spool tag', error);
      res.status(500).json({ message: 'Failed to unlink tag' });
    }
  });

  // ---- Filament usage tracking (Moonraker periodic delta) ----
  app.put('/api/v1/spool/:id/use', async (req, res) => {
    try {
      const hasWeight = req.body?.use_weight !== undefined && req.body?.use_weight !== null;
      const hasLength = req.body?.use_length !== undefined && req.body?.use_length !== null;
      if (hasWeight && hasLength) {
        return res.status(400).json({ message: 'Cannot specify both use_weight and use_length' });
      }
      if (!hasWeight && !hasLength) {
        return res.status(400).json({ message: 'Must specify either use_weight or use_length' });
      }

      let rawVal;
      if (hasWeight) {
        rawVal = parseFloat(req.body.use_weight);
        if (!Number.isFinite(rawVal)) return res.status(422).json({ message: 'use_weight must be a number' });
      } else {
        rawVal = parseFloat(req.body.use_length);
        if (!Number.isFinite(rawVal)) return res.status(422).json({ message: 'use_length must be a number' });
      }

      const outcome = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        const idx = findBySpoolmanId(spools, req.params.id);
        if (idx === -1) return { notFound: true };
        const spool = spools[idx];

        const grams = hasWeight ? rawVal : mmToGrams(rawVal, spool.type);
        spool.usedWeight = Math.max(0, usedWeightOf(spool) + grams);
        syncUsedPercentage(spool);

        const now = new Date().toISOString();
        spool.lastUsed = now;
        if (!spool.dateOpened) {
          spool.dateOpened = now.slice(0, 10);
          spool.opened = true;
        }
        markDirty();
        return { spool };
      });

      if (outcome.notFound) {
        return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      }

      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();
      const wire = toSpoolmanSpool(outcome.spool, { vendorMap, filamentTagsMap });
      broadcastResourceEvent('spool', 'updated', wire, wire.id);
      res.json(wire);
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to report spool usage', error);
      res.status(500).json({ message: 'Failed to report spool usage' });
    }
  });

  // ---- Gross scale measurement (Spoolman v0.27.1 tare=0 preservation) ----
  app.put('/api/v1/spool/:id/measure', async (req, res) => {
    try {
      const gross = parseFloat(req.body?.weight);
      if (!Number.isFinite(gross) || gross < 0) {
        return res.status(422).json({ message: 'weight must be a non-negative number' });
      }

      const outcome = await deps.spoolsStore.withLock(async (spools, { markDirty }) => {
        const idx = findBySpoolmanId(spools, req.params.id);
        if (idx === -1) return { notFound: true };
        const spool = spools[idx];

        // v0.27.1 fix: explicit spool_weight === 0 stays 0; only null falls back.
        const tare = tareWeightOf(spool);
        const effectiveTare = tare !== null ? tare : 0;
        const remaining = Math.max(0, gross - effectiveTare);
        spool.usedWeight = Math.max(0, netWeightOf(spool) - remaining);
        syncUsedPercentage(spool);

        const now = new Date().toISOString();
        spool.lastUsed = now;
        if (!spool.dateOpened) {
          spool.dateOpened = now.slice(0, 10);
          spool.opened = true;
        }
        markDirty();
        return { spool };
      });

      if (outcome.notFound) {
        return res.status(404).json({ message: `No spool with ID ${req.params.id} found.` });
      }

      const spools = await deps.spoolsStore.read();
      const { byKey: vendorMap } = await ensureVendorsForSpools(spools);
      const filamentTagsMap = await readFilamentTagsMap();
      const wire = toSpoolmanSpool(outcome.spool, { vendorMap, filamentTagsMap });
      broadcastResourceEvent('spool', 'updated', wire, wire.id);
      res.json(wire);
    } catch (error) {
      deps.logMsg('ERROR', 'Spoolman API: failed to measure spool', error);
      res.status(500).json({ message: 'Failed to measure spool' });
    }
  });
}

module.exports = {
  registerSpoolmanApi,
  attachSpoolmanWebSocket,
  broadcastSpoolEvent,
  broadcastResourceEvent,
  closeWsClients,
  migrateSpoolsForSpoolman,
  nextSpoolmanId,
  toSpoolmanSpool,
};
