const fs = require('fs-extra');
const path = require('path');

/**
 * Shared atomic JSON persistence + in-process mutex + Spoolman v0.27.1 tag helpers.
 *
 * server.js, spoolman-api.js, and printer-link.js all read/write spools.json.
 * Serializing mutations through one promise chain + atomic temp-file rename
 * prevents lost Moonraker /use ticks or truncated JSON under concurrent access.
 */

const locks = new Map();

function withFileLock(filePath, fn) {
  const key = path.resolve(filePath);
  const prev = locks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => current);
  locks.set(key, tail);

  return prev.then(async () => {
    try {
      return await fn();
    } finally {
      release();
      if (locks.get(key) === tail) locks.delete(key);
    }
  });
}

async function writeJsonAtomic(filePath, data, spaces = 2) {
  const dir = path.dirname(filePath);
  await fs.ensureDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  await fs.writeJson(tmpPath, data, { spaces });
  await fs.move(tmpPath, filePath, { overwrite: true });
}

async function readJsonSafe(filePath, fallback) {
  try {
    return await fs.readJson(filePath);
  } catch {
    return typeof fallback === 'function' ? fallback() : fallback;
  }
}

/**
 * Normalize an RFID/NFC hardware UID per Spoolman v0.27.1:
 * strip separators (:, -, _, whitespace), uppercase hex, 1..128 chars.
 * Returns null if invalid.
 */
function normalizeTagUid(raw) {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw).replace(/[:\-_\s]/g, '').toUpperCase();
  if (!cleaned || cleaned.length > 128 || !/^[0-9A-F]+$/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

/**
 * Map printer/firmware CARD_TYPE strings to Spoolman v0.27 tag format hints.
 */
function normalizeTagFormat(rawFormat) {
  if (!rawFormat) return null;
  const s = String(rawFormat).trim().toLowerCase();
  if (!s) return null;
  if (s.includes('openprinttag')) return 'openprinttag';
  if (s.includes('opentag3d')) return 'opentag3d';
  if (s.includes('tigertag')) return 'tigertag';
  if (s.includes('bambu')) return 'bambu';
  if (s.includes('qidi')) return 'qidi';
  if (s.includes('creality')) return 'creality';
  if (s.includes('prusa')) return 'prusa';
  if (s.includes('ntag') || s.includes('mifare') || s.includes('iso14443') || s.includes('snapmaker')) return 'ntag';
  return s.slice(0, 64);
}

/**
 * Ensure spool.tags[] and spool.cardUids[] are normalized and kept in sync.
 * Returns true if the spool object was modified.
 */
function syncSpoolTagFields(spool, defaultAddedIso) {
  let changed = false;
  const byUid = new Map();
  const fallbackAdded = defaultAddedIso || spool.dateAdded || new Date().toISOString();

  if (Array.isArray(spool.tags)) {
    for (const entry of spool.tags) {
      const uid = normalizeTagUid(typeof entry === 'string' ? entry : entry?.uid);
      if (!uid) {
        changed = true;
        continue;
      }
      if (!byUid.has(uid)) {
        byUid.set(uid, {
          uid,
          format: normalizeTagFormat(entry?.format),
          added: entry?.added || fallbackAdded,
        });
      }
    }
  } else {
    changed = true;
  }

  if (Array.isArray(spool.cardUids)) {
    for (const raw of spool.cardUids) {
      const uid = normalizeTagUid(raw);
      if (uid && !byUid.has(uid)) {
        byUid.set(uid, { uid, format: null, added: fallbackAdded });
        changed = true;
      }
    }
  }

  const nextTags = Array.from(byUid.values());
  const nextCardUids = nextTags.map((t) => t.uid);

  const prevTagsJson = JSON.stringify(spool.tags || []);
  const nextTagsJson = JSON.stringify(nextTags);
  if (!Array.isArray(spool.tags) || prevTagsJson !== nextTagsJson) {
    spool.tags = nextTags;
    changed = true;
  }

  const prevCardJson = JSON.stringify(spool.cardUids || []);
  const nextCardJson = JSON.stringify(nextCardUids);
  if (!Array.isArray(spool.cardUids) || prevCardJson !== nextCardJson) {
    spool.cardUids = nextCardUids;
    changed = true;
  }

  return changed;
}

/**
 * Find whichever spool currently owns `uid` (normalized).
 */
function findSpoolByTagUid(spools, rawUid) {
  const uid = normalizeTagUid(rawUid);
  if (!uid) return null;
  return spools.find((s) =>
    (Array.isArray(s.tags) && s.tags.some((t) => normalizeTagUid(t.uid) === uid)) ||
    (Array.isArray(s.cardUids) && s.cardUids.some((u) => normalizeTagUid(u) === uid))
  ) || null;
}

/**
 * Link `rawUid` exclusively to `targetSpool`, enforcing Spoolman v0.27's global
 * 1-to-1 invariant by removing the UID from any previous spool holder.
 * Returns `{ uid, tag, previousHolder, changed }`.
 */
function assignTagExclusive(spools, targetSpool, rawUid, rawFormat = null) {
  const uid = normalizeTagUid(rawUid);
  if (!uid) return { uid: null, tag: null, previousHolder: null, changed: false };
  const format = normalizeTagFormat(rawFormat);
  let previousHolder = null;
  let changed = false;

  for (const s of spools) {
    syncSpoolTagFields(s);
    if (s === targetSpool) continue;
    const before = s.tags.length;
    if (s.tags.some((t) => t.uid === uid)) {
      s.tags = s.tags.filter((t) => t.uid !== uid);
      s.cardUids = s.tags.map((t) => t.uid);
      if (s.tags.length !== before) {
        previousHolder = s;
        changed = true;
      }
    }
  }

  syncSpoolTagFields(targetSpool);
  const existing = targetSpool.tags.find((t) => t.uid === uid);
  if (existing) {
    if (format && existing.format !== format) {
      existing.format = format;
      changed = true;
    }
    return { uid, tag: existing, previousHolder, changed };
  }

  const tag = { uid, format, added: new Date().toISOString() };
  targetSpool.tags.push(tag);
  targetSpool.cardUids = targetSpool.tags.map((t) => t.uid);
  changed = true;
  return { uid, tag, previousHolder, changed };
}

function removeTagFromSpool(spool, rawUid) {
  const uid = normalizeTagUid(rawUid);
  if (!uid) return false;
  syncSpoolTagFields(spool);
  const before = spool.tags.length;
  spool.tags = spool.tags.filter((t) => t.uid !== uid);
  spool.cardUids = spool.tags.map((t) => t.uid);
  return spool.tags.length !== before;
}

function createSpoolsStore(dbFile) {
  return {
    dbFile,
    read: () => readJsonSafe(dbFile, []),
    withLock: (fn) => withFileLock(dbFile, async () => {
      const spools = await readJsonSafe(dbFile, []);
      let dirty = false;
      const save = async () => {
        await writeJsonAtomic(dbFile, spools);
        dirty = false;
      };
      const result = await fn(spools, {
        markDirty: () => { dirty = true; },
        save,
      });
      if (dirty) {
        await writeJsonAtomic(dbFile, spools);
      }
      return result;
    }),
  };
}

module.exports = {
  withFileLock,
  writeJsonAtomic,
  readJsonSafe,
  normalizeTagUid,
  normalizeTagFormat,
  syncSpoolTagFields,
  findSpoolByTagUid,
  assignTagExclusive,
  removeTagFromSpool,
  createSpoolsStore,
};
