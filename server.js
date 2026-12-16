const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const fs = require('fs-extra');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const multer = require('multer');
const AdmZip = require('adm-zip');
const { createSpoolsStore, writeJsonAtomic, withFileLock } = require('./db-store');
const spoolmanApi = require('./spoolman-api');
const printerLink = require('./printer-link');
const orcaPresets = require('./orca-presets');
const profileDb = require('./profile-db');

const app = express();
const PORT = process.env.PORT || 5050;
const DB_FILE = path.join(__dirname, 'data', 'spools.json');
const SETTINGS_FILE = path.join(__dirname, 'data', 'settings.json');
const LOG_FILE = path.join(__dirname, 'data', 'spoolkeep.log');
const PRINT_FILES_FILE = path.join(__dirname, 'data', 'print_files.json');
const SPOOLMAN_FIELDS_FILE = path.join(__dirname, 'data', 'spoolman_fields.json');
const UPLOADS_DIR = path.join(__dirname, 'data', 'uploads');
const spoolsStore = createSpoolsStore(DB_FILE);

// Multer configuration for file uploads
const storage = multer.diskStorage({
  destination: async (_req, _file, cb) => {
    await fs.ensureDir(UPLOADS_DIR);
    cb(null, UPLOADS_DIR);
  },
  filename: (_req, file, cb) => {
    const uniqueSuffix = crypto.randomBytes(8).toString('hex');
    const ext = path.extname(file.originalname).toLowerCase();
    cb(null, `${Date.now()}-${uniqueSuffix}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 500 * 1024 * 1024 } }); // 500MB file size limit

// ---------------------------------------------------------------------------
// Colour maths (server mirror of frontend/src/utils/colorUtils.js).
//
// Matching runs in OKLab, a perceptually uniform space, so equal numeric
// distances read as equal colour differences to the eye — plain sRGB Euclidean
// over-weights green and mis-ranks dark colours, which was causing the matcher
// to miss obvious spools. Kept in sync with the frontend copy by hand; the two
// runtimes (CommonJS backend, ESM frontend) don't share a module.
// ---------------------------------------------------------------------------
// L is down-weighted because pure OKLab over-weights lightness at the dark end,
// which stops black matching near-black. See frontend colorUtils.js for the full
// rationale — the two copies must stay in sync.
const LIGHTNESS_WEIGHT = 0.65;
const OKLAB_MATCH_TOLERANCE = 0.18; // accept an auto-match below this ΔE

// Coerce anything hex-shaped into canonical `#rrggbb`, or null. Handles missing
// '#', `#rgb` shorthand, and 8-digit `#rrggbbaa` (alpha dropped).
function normalizeHex(input) {
  if (typeof input !== 'string') return null;
  let h = input.trim().toLowerCase();
  if (!h) return null;
  if (h[0] !== '#') h = '#' + h;
  if (/^#[0-9a-f]{8}$/.test(h)) h = h.slice(0, 7);
  if (/^#[0-9a-f]{3}$/.test(h)) h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
}

function hexToOklab(hex) {
  const h = normalizeHex(hex);
  if (!h) return null;
  const comp = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
  const r = comp(parseInt(h.slice(1, 3), 16) / 255);
  const g = comp(parseInt(h.slice(3, 5), 16) / 255);
  const b = comp(parseInt(h.slice(5, 7), 16) / 255);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

// Perceptual distance (OKLab ΔE); Infinity if either colour is unparseable so a
// bad value never wins a "closest" contest.
function colourDistance(hex1, hex2) {
  const a = hexToOklab(hex1);
  const b = hexToOklab(hex2);
  if (!a || !b) return Infinity;
  return Math.sqrt((LIGHTNESS_WEIGHT * (a.L - b.L)) ** 2 + (a.a - b.a) ** 2 + (a.b - b.b) ** 2);
}

// Log to both console and file with simple size-based rotation (5 MB cap)
const MAX_LOG_BYTES = 5 * 1024 * 1024;
let logWriteCount = 0;

function logMsg(level, message, error = null) {
  const timestamp = new Date().toISOString();
  const errorSuffix = error ? ` | Error: ${error.stack || error.message || error}` : '';
  const logLine = `[${timestamp}] [${level}] ${message}${errorSuffix}\n`;
  console.log(logLine.trim());

  logWriteCount += 1;
  const checkRotate = (logWriteCount % 100 === 0)
    ? fs.stat(LOG_FILE).then(st => {
        if (st.size > MAX_LOG_BYTES) {
          return fs.move(LOG_FILE, `${LOG_FILE}.1`, { overwrite: true });
        }
      }).catch(() => {})
    : Promise.resolve();

  checkRotate
    .then(() => fs.appendFile(LOG_FILE, logLine))
    .catch(err => {
      console.error('Logging to file failed:', err.message);
    });
}

// Restrict cross-origin access on internal UI/printer-control routes while
// keeping Spoolman (/api/v1/*) and HueForge (/hueforge/*) open for external clients.
const ALLOWED_CORS_ORIGINS = new Set(
  String(process.env.CORS_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  if (req.path.startsWith('/api/v1') || req.path.startsWith('/hueforge')) {
    return cors()(req, res, next);
  }
  return cors({
    origin(origin, cb) {
      if (!origin) return cb(null, true); // same-origin / non-browser clients
      const host = req.headers.host;
      if (host && (origin === `http://${host}` || origin === `https://${host}`)) {
        return cb(null, true);
      }
      if (ALLOWED_CORS_ORIGINS.has(origin)) return cb(null, true);
      return cb(null, false);
    }
  })(req, res, next);
});
app.use(express.json({ limit: '10mb' }));

// Request logger middleware (skip high-frequency polling noise)
const QUIET_LOG_PREFIXES = ['/api/printer/screen/snapshot', '/api/printer/lanes', '/api/v1/health'];
app.use((req, res, next) => {
  if (QUIET_LOG_PREFIXES.some(p => req.path.startsWith(p))) {
    return next();
  }
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    logMsg('INFO', `${req.method} ${req.originalUrl} - Status: ${res.statusCode} (${duration}ms)`);
  });
  next();
});

// Ensure Database File Exists
async function initDb() {
  await fs.ensureDir(path.dirname(DB_FILE));
  await fs.ensureDir(UPLOADS_DIR);
  
  if (!(await fs.pathExists(DB_FILE))) {
    await writeJsonAtomic(DB_FILE, []);
  } else {
    try {
      await spoolsStore.withLock(async (spools, { markDirty }) => {
        let migrated = false;
        spools.forEach(spool => {
          if (spool.colorHex !== undefined && spool.colourHex === undefined) {
            spool.colourHex = spool.colorHex;
            delete spool.colorHex;
            migrated = true;
          }
        });
        if (migrated) {
          markDirty();
          logMsg('INFO', 'Database migrated to use Canadian spelling (colourHex)');
        }
      });
      await spoolmanApi.migrateSpoolsForSpoolman(DB_FILE, logMsg, spoolsStore);
    } catch (err) {
      logMsg('ERROR', 'Failed to migrate spools database', err);
    }
  }

  if (!(await fs.pathExists(SPOOLMAN_FIELDS_FILE))) {
    await writeJsonAtomic(SPOOLMAN_FIELDS_FILE, { spool: {}, filament: {}, vendor: {} });
  }

  if (!(await fs.pathExists(PRINT_FILES_FILE))) {
    await writeJsonAtomic(PRINT_FILES_FILE, []);
  }

  if (!(await fs.pathExists(SETTINGS_FILE))) {
    await writeJsonAtomic(SETTINGS_FILE, { geminiApiKey: '' });
  }

  // Cache the Spoolman API toggle (default enabled) and printer URL
  try {
    const settings = await fs.readJson(SETTINGS_FILE);
    spoolmanEnabled = settings.spoolmanEnabled !== false;
    printerUrl = settings.printerUrl || '';
  } catch {
    spoolmanEnabled = true;
    printerUrl = '';
  }
}

// Whether the Spoolman-compatible API (/api/v1/*) is enabled; kept in sync
// with the spoolmanEnabled setting so the toggle takes effect without restart.
let spoolmanEnabled = true;
// Base URL of the connected printer's Moonraker (for automatic spool linking).
let printerUrl = '';

// Encryption/Decryption Helpers for secure settings storage
function encryptKey(text) {
  if (!text) return '';
  try {
    const algorithm = 'aes-256-gcm';
    // ENCRYPTION_KEY should be set in .env for any internet-accessible deployment.
    // The fallback is intentional for zero-config LAN use; it provides no security
    // against an attacker who already has filesystem access.
    const secret = process.env.ENCRYPTION_KEY || 'spoolkeep-default-secret-salt-key-32chars';
    const key = crypto.createHash('sha256').update(secret).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(algorithm, key, iv);
    
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    
    return `enc:${iv.toString('hex')}:${authTag}:${encrypted}`;
  } catch (error) {
    logMsg('ERROR', 'Symmetric encryption failed', error);
    return text;
  }
}

function decryptKey(cipherText) {
  if (!cipherText) return '';
  if (!cipherText.startsWith('enc:')) {
    return cipherText; // older plaintext version
  }
  try {
    const parts = cipherText.split(':');
    if (parts.length !== 4) return cipherText;
    
    const iv = Buffer.from(parts[1], 'hex');
    const authTag = Buffer.from(parts[2], 'hex');
    const encrypted = parts[3];
    
    const algorithm = 'aes-256-gcm';
    // ENCRYPTION_KEY should be set in .env for any internet-accessible deployment.
    // The fallback is intentional for zero-config LAN use; it provides no security
    // against an attacker who already has filesystem access.
    const secret = process.env.ENCRYPTION_KEY || 'spoolkeep-default-secret-salt-key-32chars';
    const key = crypto.createHash('sha256').update(secret).digest();
    
    const decipher = crypto.createDecipheriv(algorithm, key, iv);
    decipher.setAuthTag(authTag);
    
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (error) {
    logMsg('ERROR', 'Symmetric decryption failed. Check ENCRYPTION_KEY.', error);
    return '';
  }
}

// Generate Alphanumeric Spool ID
function generateId() {
  return `sp_${crypto.randomBytes(4).toString('hex')}`;
}

function extractFilamentDetails(html, url) {
  const $ = cheerio.load(html);

  let name = '';
  let brand = '';
  let type = '';
  let colourHex = '#7f8c8d';
  let minTemp = 200;
  let maxTemp = 220;
  let bedMinTemp = 50;
  let bedMaxTemp = 60;

  const pageText = $('body').text().replace(/\s+/g, ' ');
  const pageTitle = $('title').text().trim();

  const isAmazon = url.includes('amazon.');
  const is3dFilamentProfiles = url.includes('3dfilamentprofiles.com');

  if (isAmazon) {
    name = $('#productTitle').text().trim() || pageTitle;
    const brandText = $('#bylineInfo').text().trim() || '';
    const brandMatch = brandText.match(/(?:Visit the\s+)?([^ ]+)(?:\s+Store)?/i);
    brand = brandMatch ? brandMatch[1] : '';
  } else if (is3dFilamentProfiles) {
    name = pageTitle.replace('| 3D Filament Profiles', '').trim();
    brand = $('dt:contains("Brand"), th:contains("Brand")').next().text().trim() || '';
    if (!brand) {
      const match = pageText.match(/Brand:\s*([^\n|]+)/i);
      if (match) brand = match[1].trim();
    }
  } else {
    name = $('h1').first().text().trim() || pageTitle;
    try {
      const urlObj = new URL(url);
      const hostParts = urlObj.hostname.replace('www.', '').split('.');
      brand = hostParts[0].charAt(0).toUpperCase() + hostParts[0].slice(1);
    } catch (e) {
      brand = '';
    }
  }

  if (!brand && name) {
    const commonBrands = ['eSun', 'Polymaker', 'Prusament', 'Hatchbox', 'Overture', 'Sunlu', 'Amolen', 'Creality', 'Elegoo', 'GeeeTech', 'Flashforge', ' Inland', 'Prusa', ' Bambu Lab', 'FormFutura', 'Fillamentum', 'Proto-Pasta'];
    for (const b of commonBrands) {
      if (name.toLowerCase().includes(b.toLowerCase())) { brand = b; break; }
    }
  }

  const types = ['PLA\\+', 'PLA Pro', 'PLA-CF', 'PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'Nylon', 'PA', 'PC', 'PVA', 'PET', 'HIPS'];
  for (const t of types) {
    const regex = new RegExp(`\\b${t}\\b`, 'i');
    if (name.match(regex) || pageText.match(regex)) {
      type = t.replace('\\', '');
      break;
    }
  }
  if (!type) type = 'PLA';

  const nozzleRegexes = [
    /(?:print|printing|nozzle|hotend|extruder|extrusion)\s*(?:temp|temperature)?\s*(?:range)?\s*[:\-\s]*\s*(\d{3})\s*(?:-|to|~)\s*(\d{3})/i,
    /(\d{3})\s*-\s*(\d{3})\s*°?[CC]\b/i,
    /(\d{3})\s*(?:to|~)\s*(\d{3})\s*(?:degrees)?\s*°?[CC]\b/i
  ];
  let tempMatch = null;
  for (const regex of nozzleRegexes) {
    const match = pageText.match(regex);
    if (match) {
      const t1 = parseInt(match[1]);
      const t2 = parseInt(match[2]);
      // Sanity-check: valid 3D printing nozzle range is 150–320°C
      if (t1 >= 150 && t1 <= 320 && t2 >= 150 && t2 <= 320) { tempMatch = [t1, t2]; break; }
    }
  }
  if (tempMatch) {
    minTemp = Math.min(tempMatch[0], tempMatch[1]);
    maxTemp = Math.max(tempMatch[0], tempMatch[1]);
  } else {
    if (type.includes('PETG')) { minTemp = 220; maxTemp = 250; }
    else if (type.includes('ABS') || type.includes('ASA')) { minTemp = 230; maxTemp = 260; }
    else if (type.includes('TPU')) { minTemp = 200; maxTemp = 230; }
    else if (type.includes('Nylon') || type.includes('PA')) { minTemp = 240; maxTemp = 270; }
    else if (type.includes('PC')) { minTemp = 250; maxTemp = 285; }
    else { minTemp = 190; maxTemp = 220; }
  }

  const bedRegexes = [
    /(?:bed|platform|heated bed|table)\s*(?:temp|temperature)?\s*(?:range)?\s*[:\-\s]*\s*(\d{2,3})\s*(?:-|to|~)\s*(\d{2,3})/i,
    /(?:bed|heated\s+bed|platform)\s*(?:temp|temperature)?\s*[:\s]*(\d{2,3})/i
  ];
  let bedMatch = null;
  for (const regex of bedRegexes) {
    const match = pageText.match(regex);
    if (match) {
      const t1 = parseInt(match[1]);
      const t2 = match[2] ? parseInt(match[2]) : t1;
      // Sanity-check: valid bed range is 0–120°C
      if (t1 >= 0 && t1 <= 120 && t2 >= 0 && t2 <= 120) { bedMatch = [t1, t2]; break; }
    }
  }
  if (bedMatch) {
    bedMinTemp = Math.min(bedMatch[0], bedMatch[1]);
    bedMaxTemp = Math.max(bedMatch[0], bedMatch[1]);
  } else {
    if (type.includes('PETG')) { bedMinTemp = 70; bedMaxTemp = 80; }
    else if (type.includes('ABS') || type.includes('ASA')) { bedMinTemp = 90; bedMaxTemp = 110; }
    else if (type.includes('TPU')) { bedMinTemp = 30; bedMaxTemp = 60; }
    else if (type.includes('Nylon') || type.includes('PA')) { bedMinTemp = 70; bedMaxTemp = 90; }
    else if (type.includes('PC')) { bedMinTemp = 90; bedMaxTemp = 110; }
    else { bedMinTemp = 50; bedMaxTemp = 60; }
  }

  const colourMap = {
    'black': '#1e272e', 'white': '#f5f6fa', 'grey': '#718093', 'gray': '#718093',
    'silver': '#dcdde1', 'gold': '#f5cd79', 'bronze': '#cd7f32', 'copper': '#b87333',
    'red': '#e84118', 'blue': '#0097e6', 'green': '#44bd32', 'yellow': '#e1b12c',
    'orange': '#e67e22', 'purple': '#9b59b6', 'pink': '#fd79a8', 'brown': '#8d6e63',
    'clear': '#dff9fb', 'transparent': '#dff9fb', 'natural': '#f5f6fa', 'neon green': '#2ecc71',
    'neon yellow': '#f1c40f', 'teal': '#00a8ff', 'cyan': '#9c88ff', 'magenta': '#e056fd',
    'olive': '#55efc4'
  };

  let colourName = '';
  const nameLower = name.toLowerCase();
  for (const [cName, cHex] of Object.entries(colourMap)) {
    if (nameLower.includes(cName)) {
      colourHex = cHex;
      const wordMatch = name.match(new RegExp(`(?:(\\b\\w+\\b)\\s+)?\\b${cName}\\b`, 'i'));
      if (wordMatch) {
        const adjective = wordMatch[1];
        const commonDescriptors = ['silk', 'matte', 'ultra', 'glossy', 'magic', 'galaxy', 'rainbow', 'glow', 'wood', 'marble', 'twinkling', 'glitter', 'sparkle', 'translucent', 'semi-translucent', 'transparent', 'clear', 'natural', 'super'];
        if (adjective && commonDescriptors.includes(adjective.toLowerCase())) {
          colourName = `${adjective.charAt(0).toUpperCase() + adjective.slice(1).toLowerCase()} ${cName.charAt(0).toUpperCase() + cName.slice(1)}`;
        } else {
          colourName = cName.charAt(0).toUpperCase() + cName.slice(1);
        }
      } else {
        colourName = cName.charAt(0).toUpperCase() + cName.slice(1);
      }
      break;
    }
  }
  if (!colourName) colourName = 'Generic';
  const cleanName = `${colourName} ${type}`;

  let td = null;
  const tdMatch = pageText.match(/(?:transmission\s*distance|td)\s*[:\-\s]*\s*(\d+(?:\.\d+)?)/i);
  if (tdMatch) {
    const val = parseFloat(tdMatch[1]);
    if (val >= 0 && val <= 50) td = val;
  }

  return { name: cleanName, brand: brand.trim() || 'Generic', type, colourHex, minTemp, maxTemp, bedMinTemp, bedMaxTemp, td, notes: '' };
}

// REST APIs

// 1. Spools CRUD
function parseFiniteInt(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

function parseFiniteFloat(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

app.get('/api/spools', async (_req, res) => {
  try {
    const spools = await spoolsStore.read();
    res.json(spools);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read spools database' });
  }
});

app.post('/api/spools', async (req, res) => {
  try {
    const outcome = await spoolsStore.withLock(async (spools, { markDirty }) => {
      const requestedId = req.body.id ? String(req.body.id).trim() : null;
      if (requestedId && spools.some(s => s.id === requestedId)) {
        return { duplicate: true };
      }

      const netWeight = parseFiniteFloat(req.body.netWeight, 1000);
      const safeNet = netWeight > 0 ? netWeight : 1000;
      const usedPercentage = Math.max(0, Math.min(100, parseFiniteInt(req.body.usedPercentage, 0)));
      const rawUsedWeight = parseFiniteFloat(req.body.usedWeight, null);
      const usedWeight = rawUsedWeight !== null && rawUsedWeight >= 0
        ? rawUsedWeight
        : (usedPercentage / 100) * safeNet;
      const rawTare = parseFiniteFloat(req.body.spoolWeight, null);
      const rawStock = parseFiniteInt(req.body.stock, 1);

      const newSpool = {
        id: requestedId || generateId(),
        name: req.body.name || 'Unnamed Spool',
        brand: req.body.brand || 'Generic',
        type: req.body.type || 'PLA',
        colourHex: req.body.colourHex || req.body.colorHex || '#7f8c8d',
        minTemp: parseFiniteInt(req.body.minTemp, 200),
        maxTemp: parseFiniteInt(req.body.maxTemp, 220),
        bedMinTemp: parseFiniteInt(req.body.bedMinTemp, 50),
        bedMaxTemp: parseFiniteInt(req.body.bedMaxTemp, 60),
        usedPercentage: Math.max(0, Math.min(100, Math.round((usedWeight / safeNet) * 100))),
        rfidLinked: Boolean(req.body.rfidLinked),
        rfidId: req.body.rfidId || null,
        exportedToOrca: Boolean(req.body.exportedToOrca),
        profileDbPath: req.body.profileDbPath || null,
        td: parseFiniteFloat(req.body.td, null),
        notes: req.body.notes || '',
        stock: Math.max(0, rawStock),
        opened: Boolean(req.body.opened),
        dateOpened: req.body.dateOpened || null,
        lastUsed: null,
        dateAdded: req.body.dateAdded || new Date().toISOString(),
        spoolmanId: spoolmanApi.nextSpoolmanId(spools),
        tags: [],
        cardUids: [],
        extra: {},
        archived: Boolean(req.body.archived),
        location: req.body.location || null,
        lotNr: req.body.lotNr || null,
        price: parseFiniteFloat(req.body.price, null),
        netWeight: safeNet,
        spoolWeight: rawTare !== null && rawTare >= 0 ? rawTare : null,
        usedWeight,
      };
      spools.push(newSpool);
      markDirty();
      return { newSpool };
    });

    if (outcome.duplicate) {
      return res.status(409).json({ error: `A spool with ID '${req.body.id}' already exists.` });
    }
    spoolmanApi.broadcastSpoolEvent('added', outcome.newSpool);
    res.status(201).json(outcome.newSpool);
  } catch (error) {
    res.status(500).json({ error: 'Failed to save spool' });
  }
});

app.put('/api/spools/:id', async (req, res) => {
  try {
    const outcome = await spoolsStore.withLock(async (spools, { markDirty }) => {
      const index = spools.findIndex(s => s.id === req.params.id);
      if (index === -1) return { notFound: true };

      const prev = spools[index];
      const nextNet = parseFiniteFloat(req.body.netWeight, prev.netWeight > 0 ? prev.netWeight : 1000);
      const safeNet = nextNet > 0 ? nextNet : 1000;
      const nextStock = req.body.stock !== undefined
        ? Math.max(0, parseFiniteInt(req.body.stock, prev.stock !== undefined ? prev.stock : 1))
        : (prev.stock !== undefined ? prev.stock : 1);

      let nextSpoolWeight = prev.spoolWeight ?? null;
      if (req.body.spoolWeight !== undefined) {
        if (req.body.spoolWeight === null || req.body.spoolWeight === '') {
          nextSpoolWeight = null;
        } else {
          const parsedTare = parseFiniteFloat(req.body.spoolWeight, null);
          if (parsedTare !== null && parsedTare >= 0) nextSpoolWeight = parsedTare;
        }
      }

      // Preserve gram-level Moonraker usedWeight unless the caller explicitly sent
      // usedWeight or actually changed usedPercentage from its stored value.
      let nextUsedWeight = parseFiniteFloat(prev.usedWeight, ((prev.usedPercentage || 0) / 100) * safeNet);
      let nextUsedPercentage = prev.usedPercentage ?? 0;

      if (req.body.usedWeight !== undefined && req.body.usedWeight !== null && req.body.usedWeight !== '') {
        const uw = parseFiniteFloat(req.body.usedWeight, nextUsedWeight);
        nextUsedWeight = Math.max(0, uw);
        nextUsedPercentage = Math.max(0, Math.min(100, Math.round((nextUsedWeight / safeNet) * 100)));
      } else if (req.body.usedPercentage !== undefined) {
        const up = Math.max(0, Math.min(100, parseFiniteInt(req.body.usedPercentage, nextUsedPercentage)));
        if (up !== prev.usedPercentage) {
          nextUsedPercentage = up;
          nextUsedWeight = (up / 100) * safeNet;
        }
      } else if (req.body.netWeight !== undefined && safeNet !== prev.netWeight) {
        nextUsedPercentage = Math.max(0, Math.min(100, Math.round((nextUsedWeight / safeNet) * 100)));
      }

      spools[index] = {
        ...prev,
        name: req.body.name || prev.name,
        brand: req.body.brand || prev.brand,
        type: req.body.type || prev.type,
        colourHex: req.body.colourHex !== undefined ? req.body.colourHex : (req.body.colorHex !== undefined ? req.body.colorHex : (prev.colourHex || prev.colorHex)),
        minTemp: req.body.minTemp !== undefined ? parseFiniteInt(req.body.minTemp, prev.minTemp) : prev.minTemp,
        maxTemp: req.body.maxTemp !== undefined ? parseFiniteInt(req.body.maxTemp, prev.maxTemp) : prev.maxTemp,
        bedMinTemp: req.body.bedMinTemp !== undefined ? parseFiniteInt(req.body.bedMinTemp, prev.bedMinTemp) : prev.bedMinTemp,
        bedMaxTemp: req.body.bedMaxTemp !== undefined ? parseFiniteInt(req.body.bedMaxTemp, prev.bedMaxTemp) : prev.bedMaxTemp,
        usedPercentage: nextUsedPercentage,
        usedWeight: nextUsedWeight,
        netWeight: safeNet,
        spoolWeight: nextSpoolWeight,
        archived: req.body.archived !== undefined ? Boolean(req.body.archived) : Boolean(prev.archived),
        profileDbPath: req.body.profileDbPath !== undefined ? (req.body.profileDbPath || null) : (prev.profileDbPath || null),
        rfidLinked: req.body.rfidLinked !== undefined ? Boolean(req.body.rfidLinked) : prev.rfidLinked,
        rfidId: req.body.rfidId !== undefined ? req.body.rfidId : prev.rfidId,
        exportedToOrca: req.body.exportedToOrca !== undefined ? Boolean(req.body.exportedToOrca) : prev.exportedToOrca,
        td: req.body.td !== undefined ? parseFiniteFloat(req.body.td, null) : prev.td,
        notes: req.body.notes !== undefined ? req.body.notes : prev.notes,
        stock: nextStock,
        opened: req.body.opened !== undefined ? Boolean(req.body.opened) : Boolean(prev.opened),
        dateOpened: req.body.dateOpened !== undefined ? req.body.dateOpened : (prev.dateOpened || null),
        dateAdded: req.body.dateAdded !== undefined ? req.body.dateAdded : (prev.dateAdded || new Date().toISOString()),
      };

      markDirty();
      return { updated: spools[index] };
    });

    if (outcome.notFound) {
      return res.status(404).json({ error: 'Spool not found' });
    }
    spoolmanApi.broadcastSpoolEvent('updated', outcome.updated);
    res.json(outcome.updated);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update spool' });
  }
});

app.delete('/api/spools/:id', async (req, res) => {
  try {
    const deletedSpool = await spoolsStore.withLock(async (spools, { markDirty }) => {
      const idx = spools.findIndex(s => s.id === req.params.id);
      if (idx === -1) return null;
      const [removed] = spools.splice(idx, 1);
      markDirty();
      return removed;
    });
    if (!deletedSpool) {
      return res.status(404).json({ error: 'Spool not found' });
    }
    spoolmanApi.broadcastSpoolEvent('deleted', deletedSpool);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete spool' });
  }
});

app.post('/api/spools/bulk-delete', async (req, res) => {
  try {
    const { ids } = req.body;
    if (!Array.isArray(ids)) {
      return res.status(400).json({ error: 'IDs must be an array' });
    }
    const deletedSpools = await spoolsStore.withLock(async (spools, { markDirty }) => {
      const removed = [];
      for (let i = spools.length - 1; i >= 0; i -= 1) {
        if (ids.includes(spools[i].id)) {
          removed.push(spools[i]);
          spools.splice(i, 1);
        }
      }
      if (removed.length) markDirty();
      return removed;
    });
    deletedSpools.forEach(s => spoolmanApi.broadcastSpoolEvent('deleted', s));
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to bulk delete spools' });
  }
});

// Spoolman v0.27.1 compatible API (/api/v1/*)
spoolmanApi.registerSpoolmanApi(app, {
  dbFile: DB_FILE,
  spoolsStore,
  fieldsFile: SPOOLMAN_FIELDS_FILE,
  dataDir: path.join(__dirname, 'data'),
  logMsg,
  isEnabled: () => spoolmanEnabled
});

// Automatic spool linking & printer control via Moonraker
printerLink.registerPrinterLinkApi(app, {
  dbFile: DB_FILE,
  spoolsStore,
  logMsg,
  axios,
  getPrinterUrl: () => printerUrl,
  onSpoolUpdated: (spool) => spoolmanApi.broadcastSpoolEvent('updated', spool)
});

// 2. Web Scraper (with SSRF guard)
function isPrivateOrLocalIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  return lower === '::1' || lower === '::' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80') || lower.startsWith('::ffff:127.') || lower.startsWith('::ffff:10.') || lower.startsWith('::ffff:192.168.');
}

async function assertPublicHttpUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl));
  } catch {
    throw new Error('Invalid URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are supported');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Private or local addresses cannot be scraped');
  }
  if (net.isIP(host)) {
    if (isPrivateOrLocalIp(host)) throw new Error('Private IP addresses cannot be scraped');
    return parsed.toString();
  }
  const records = await dns.lookup(host, { all: true });
  if (!records.length || records.some(r => isPrivateOrLocalIp(r.address))) {
    throw new Error('Target host resolves to a private IP address');
  }
  return parsed.toString();
}

app.post('/api/scrape', async (req, res) => {
  const { url } = req.body;
  if (!url) {
    return res.status(400).json({ error: 'URL is required' });
  }

  let safeUrl;
  try {
    safeUrl = await assertPublicHttpUrl(url);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    const response = await axios.get(safeUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5'
      },
      timeout: 10000,
      maxContentLength: 5 * 1024 * 1024,
      maxRedirects: 3,
    });

    const details = extractFilamentDetails(response.data, safeUrl);
    res.json(details);
  } catch (error) {
    logMsg('ERROR', 'Scrape error', error);
    res.status(500).json({ 
      error: 'Failed to scrape website. The target site might be protected or offline.', 
      details: error.message 
    });
  }
});

async function getFilamentTypesInUse(settings) {
  const spools = await spoolsStore.read();
  const inUse = new Set(spools.map(s => orcaPresets.resolveType(s.type)));
  for (const type of Object.keys(settings.filamentBaselineOverrides || {})) {
    inUse.add(type);
  }
  return [...inUse].sort();
}

// 2.5 Settings, Web Search, and Photo OCR APIs
app.get('/api/settings', async (req, res) => {
  try {
    const settings = await fs.readJson(SETTINGS_FILE);
    const envKey = process.env.GEMINI_API_KEY;
    const decryptedKey = decryptKey(settings.geminiApiKey);
    const hasGeminiKey = !!(envKey || decryptedKey);
    const isEnvOverridden = !!envKey;
    
    let maskedKey = '';
    if (envKey) {
      maskedKey = envKey.length > 8 
        ? envKey.substring(0, 6) + '...' + envKey.slice(-4) 
        : 'Configured via Environment';
    } else if (decryptedKey) {
      maskedKey = decryptedKey.length > 8 
        ? decryptedKey.substring(0, 6) + '...' + decryptedKey.slice(-4) 
        : '...';
    }

    const payload = {
      geminiApiKey: maskedKey,
      hasGeminiKey,
      isEnvOverridden,
      defaultSpoolSort: settings.defaultSpoolSort || 'colour',
      defaultFilesSort: settings.defaultFilesSort || 'dateAddedNewest',
      td1sEnabled: settings.td1sEnabled || false,
      spoolmanEnabled: settings.spoolmanEnabled !== false,
      printerUrl: settings.printerUrl || '',
      profileDbEnabled: settings.profileDbEnabled === true,
      filamentTypesInUse: await getFilamentTypesInUse(settings),
      filamentBaselines: orcaPresets.loadBaselines().types,
      filamentBaselineOverrides: settings.filamentBaselineOverrides || {},
      presetGlobals: { ...orcaPresets.PRESET_GLOBALS, ...(settings.presetGlobals || {}) },
      curatedFields: orcaPresets.CURATED_FIELDS,
    };
    if (req.query.includeSize === '1' || req.query.includeSize === 'true') {
      payload.dataFolderSize = await getDataDirSize(path.join(__dirname, 'data'));
    }
    res.json(payload);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read settings' });
  }
});

app.post('/api/settings', async (req, res) => {
  try {
    const envKey = process.env.GEMINI_API_KEY;
    const isEnvOverridden = !!envKey;

    const settings = await withFileLock(SETTINGS_FILE, async () => {
      const current = await fs.readJson(SETTINGS_FILE).catch(() => ({}));
      if (!isEnvOverridden) {
        const newKey = req.body.geminiApiKey;
        if (newKey !== undefined) {
          if (newKey === '') {
            current.geminiApiKey = '';
          } else if (!newKey.includes('...')) {
            current.geminiApiKey = encryptKey(newKey);
          }
        }
      }
      if (req.body.defaultSpoolSort !== undefined) current.defaultSpoolSort = req.body.defaultSpoolSort;
      if (req.body.defaultFilesSort !== undefined) current.defaultFilesSort = req.body.defaultFilesSort;
      if (req.body.td1sEnabled !== undefined) current.td1sEnabled = !!req.body.td1sEnabled;
      if (req.body.filamentBaselineOverrides !== undefined) current.filamentBaselineOverrides = req.body.filamentBaselineOverrides || {};
      if (req.body.presetGlobals !== undefined) current.presetGlobals = req.body.presetGlobals || {};
      if (req.body.profileDbEnabled !== undefined) current.profileDbEnabled = !!req.body.profileDbEnabled;
      if (req.body.spoolmanEnabled !== undefined) current.spoolmanEnabled = !!req.body.spoolmanEnabled;
      if (req.body.printerUrl !== undefined) current.printerUrl = String(req.body.printerUrl || '').trim();

      await writeJsonAtomic(SETTINGS_FILE, current);
      return current;
    });

    if (req.body.spoolmanEnabled !== undefined) {
      const wasEnabled = spoolmanEnabled;
      spoolmanEnabled = settings.spoolmanEnabled;
      if (wasEnabled && !spoolmanEnabled) {
        spoolmanApi.closeWsClients();
        logMsg('INFO', 'Spoolman API disabled via settings');
      } else if (!wasEnabled && spoolmanEnabled) {
        logMsg('INFO', 'Spoolman API enabled via settings');
      }
    }
    if (req.body.printerUrl !== undefined) {
      printerUrl = settings.printerUrl;
    }

    const decryptedKey = decryptKey(settings.geminiApiKey);
    const activeKey = envKey || decryptedKey;
    const maskedKey = activeKey 
      ? (activeKey.length > 8 
          ? activeKey.substring(0, 6) + '...' + activeKey.slice(-4) 
          : '...') 
      : '';

    res.json({
      success: true,
      geminiApiKey: maskedKey,
      hasGeminiKey: !!activeKey,
      isEnvOverridden,
      defaultSpoolSort: settings.defaultSpoolSort || 'colour',
      defaultFilesSort: settings.defaultFilesSort || 'dateAddedNewest',
      td1sEnabled: settings.td1sEnabled || false,
      spoolmanEnabled: settings.spoolmanEnabled !== false,
      printerUrl: settings.printerUrl || ''
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to save settings' });
  }
});

app.get('/api/search', async (req, res) => {
  const query = req.query.q;
  if (!query) {
    return res.status(400).json({ error: 'Search query is required' });
  }

  try {
    const response = await axios.get('https://search.yahoo.com/search', {
      params: { p: query },
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
      }
    });
    const $ = cheerio.load(response.data);
    const results = [];

    $('h3').each((_, el) => {
      const h3 = $(el);
      const h3Class = h3.attr('class') || '';
      if (!h3Class.includes('title')) return;

      const a = h3.closest('a');
      if (a.length === 0) return;

      const title = h3.text().trim();
      const rawUrl = a.attr('href');
      let targetUrl = rawUrl;

      if (rawUrl && rawUrl.includes('/RU=')) {
        try {
          const ruPart = rawUrl.split('/RU=')[1];
          const cleanPart = ruPart.split('/RK=')[0];
          targetUrl = decodeURIComponent(cleanPart);
        } catch (e) {
          // Keep raw targetUrl
        }
      }

      const container = a.parent();
      const snippet = container.find('.compText, .compText p, .compText span').text().trim() ||
                      container.nextAll('.compText, .compText p, .compText span').first().text().trim() ||
                      container.closest('li').find('.compText').text().trim();

      if (title && targetUrl && !targetUrl.includes('yahoo.com') && !targetUrl.includes('search.yahoo.com') && !results.some(r => r.url === targetUrl)) {
        results.push({ title, url: targetUrl, snippet });
      }
    });

    res.json(results.slice(0, 10));
  } catch (error) {
    logMsg('ERROR', 'Search proxy error', error);
    res.status(500).json({ error: 'Search failed', details: error.message });
  }
});

app.post('/api/ocr', async (req, res) => {
  const { image } = req.body;
  if (!image) {
    return res.status(400).json({ error: 'Image data is required' });
  }

  try {
    const settings = await fs.readJson(SETTINGS_FILE);
    const apiKey = process.env.GEMINI_API_KEY || decryptKey(settings.geminiApiKey);
    if (!apiKey) {
      return res.status(400).json({ error: 'Gemini API Key is not set.', needsApiKey: true });
    }



    let base64Data = image;
    let mimeType = 'image/jpeg';
    if (image.startsWith('data:')) {
      const parts = image.split(';base64,');
      base64Data = parts[1];
      mimeType = parts[0].split('data:')[1].split(';')[0];
    }

    const prompt = `Identify the filament manufacturer/brand, filament material type (e.g. PLA, PETG, ABS, TPU), color name, transmission distance / TD value (a decimal number, often labeled as TD or Transmission Distance), and optimal print/bed temperature ranges if visible. Return the details in JSON format like this:
{
  "searchQuery": "brand name color type",
  "brand": "brand name",
  "type": "PLA",
  "color": "color name",
  "minTemp": 190,
  "maxTemp": 220,
  "bedMinTemp": 50,
  "bedMaxTemp": 60,
  "td": 4.5
}
If certain fields are not visible or can't be inferred, set them to null. Return ONLY the raw JSON object, no markdown codeblocks, no explanations.`;

    const geminiUrl = `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash-lite:generateContent?key=${apiKey}`;
    const payload = {
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: mimeType,
                data: base64Data
              }
            }
          ]
        }
      ]
    };

    const geminiRes = await axios.post(geminiUrl, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 25000
    });

    const candidateText = geminiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!candidateText) {
      throw new Error('Gemini API returned an empty response.');
    }

    let result;
    try {
      result = JSON.parse(candidateText.trim());
    } catch (err) {
      const jsonMatch = candidateText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        result = JSON.parse(jsonMatch[0].trim());
      } else {
        throw new Error('Failed to parse Gemini response as JSON.');
      }
    }

    res.json(result);
  } catch (error) {
    logMsg('ERROR', 'OCR error. Response data: ' + JSON.stringify(error.response?.data), error);
    const errorDetails = error.response?.data?.error?.message || error.message;
    res.status(500).json({ error: 'OCR analysis failed', details: errorDetails });
  }
});

// 3. Open Filament Database Proxy API
app.get('/api/openfilament/brands', async (_req, res) => {
  try {
    const response = await axios.get('https://openfilamentcollective.github.io/open-filament-database/api/v1/brands/index.json');
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: 'Failed to fetch Open Filament DB brands', details: error.message });
  }
});

let ofdbCache = null;

async function getOfdbData() {
  if (ofdbCache) return ofdbCache;
  try {
    const response = await axios.get('https://api.openfilamentdatabase.org/json/all.json');
    ofdbCache = response.data;
    logMsg('INFO', `Open Filament Database cached successfully. Brands: ${ofdbCache.brands.length}, Filaments: ${ofdbCache.filaments.length}, Variants: ${ofdbCache.variants.length}`);
    return ofdbCache;
  } catch (error) {
    logMsg('ERROR', 'Failed to cache Open Filament DB data', error);
    throw error;
  }
}

app.get('/api/openfilament/search', async (req, res) => {
  const query = req.query.q;
  if (!query) {
    return res.status(400).json({ error: 'Search query is required' });
  }

  try {
    const db = await getOfdbData();
    const qLower = query.toLowerCase();
    
    // Create maps for fast O(1) lookups
    const brandsMap = new Map(db.brands.map(b => [b.id, b]));
    const filamentsMap = new Map(db.filaments.map(f => [f.id, f]));

    const matches = [];
    for (const v of db.variants) {
      const filament = filamentsMap.get(v.filament_id);
      if (!filament) continue;
      
      const brand = brandsMap.get(filament.brand_id);
      if (!brand) continue;

      const fullName = `${brand.name} ${filament.name} (${v.name})`;
      if (fullName.toLowerCase().includes(qLower)) {
        matches.push({
          name: fullName,
          colorName: v.name,
          brand: brand.name,
          type: filament.material,
          colourHex: v.color_hex ? (v.color_hex.startsWith('#') ? v.color_hex : `#${v.color_hex}`) : '#337150',
          minTemp: filament.min_print_temperature || 200,
          maxTemp: filament.max_print_temperature || 220,
          bedMinTemp: filament.min_bed_temperature || 50,
          bedMaxTemp: filament.max_bed_temperature || 60
        });

        if (matches.length >= 50) break; // Cap at 50 results
      }
    }

    res.json(matches);
  } catch (error) {
    res.status(500).json({ error: 'Global search failed', details: error.message });
  }
});

const OFDB_SLUG_RE = /^[a-zA-Z0-9._-]+$/;

app.get('/api/openfilament/brand/:slug', async (req, res) => {
  if (!OFDB_SLUG_RE.test(req.params.slug)) return res.status(400).json({ error: 'Invalid brand slug' });
  try {
    const response = await axios.get(`https://openfilamentcollective.github.io/open-filament-database/api/v1/brands/${encodeURIComponent(req.params.slug)}/index.json`);
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: `Failed to fetch brand ${req.params.slug} details`, details: error.message });
  }
});

app.get('/api/openfilament/brand/:slug/material/:materialSlug', async (req, res) => {
  if (!OFDB_SLUG_RE.test(req.params.slug) || !OFDB_SLUG_RE.test(req.params.materialSlug)) {
    return res.status(400).json({ error: 'Invalid slug' });
  }
  try {
    const response = await axios.get(`https://openfilamentcollective.github.io/open-filament-database/api/v1/brands/${encodeURIComponent(req.params.slug)}/materials/${encodeURIComponent(req.params.materialSlug)}/index.json`);
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: `Failed to fetch material ${req.params.materialSlug} details`, details: error.message });
  }
});

app.get('/api/openfilament/brand/:slug/material/:materialSlug/filament/:filamentSlug', async (req, res) => {
  if (!OFDB_SLUG_RE.test(req.params.slug) || !OFDB_SLUG_RE.test(req.params.materialSlug) || !OFDB_SLUG_RE.test(req.params.filamentSlug)) {
    return res.status(400).json({ error: 'Invalid slug' });
  }
  try {
    const response = await axios.get(`https://openfilamentcollective.github.io/open-filament-database/api/v1/brands/${encodeURIComponent(req.params.slug)}/materials/${encodeURIComponent(req.params.materialSlug)}/filaments/${encodeURIComponent(req.params.filamentSlug)}/index.json`);
    res.json(response.data);
  } catch (error) {
    res.status(500).json({ error: `Failed to fetch filament ${req.params.filamentSlug} details`, details: error.message });
  }
});


async function getDataDirSize(dir) {
  let total = 0;
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        total += await getDataDirSize(full);
      } else {
        try { total += (await fs.stat(full)).size; } catch {}
      }
    }
  } catch {}
  return total;
}

async function apply3MFColourPatch(zip, cv, spoolsDb) {
  const modelEntry = zip.getEntry('3D/3dmodel.model');
  if (modelEntry) {
    const $ = cheerio.load(modelEntry.getData().toString('utf8'), { xmlMode: true });
    // 3dmodel.model metadata wants bare 6-digit hex (no '#'); normalize first so
    // shorthand/alpha values from the picker or RFID tags don't leak through.
    const colourValues = cv.filaments.map(f => (normalizeHex(f.colorHex) || '#7f8c8d').slice(1)).join(';');
    const typeValues   = cv.filaments.map(f => f.type).join(';');
    let colourFound = false, typeFound = false;
    $('metadata').each((_, elem) => {
      const n = $(elem).attr('name')?.toLowerCase();
      if (n === 'filament_colour') { $(elem).text(colourValues); colourFound = true; }
      if (n === 'filament_type')   { $(elem).text(typeValues);   typeFound  = true; }
    });
    if (!colourFound) $('model').append($('<metadata>').attr('name', 'filament_colour').text(colourValues));
    if (!typeFound)   $('model').append($('<metadata>').attr('name', 'filament_type').text(typeValues));
    zip.updateFile('3D/3dmodel.model', Buffer.from($.xml()));
  }

  const psEntry = zip.getEntry('Metadata/project_settings.config');
  if (psEntry) {
    try {
      const config = JSON.parse(psEntry.getData().toString('utf8'));

      // Strip machine/gcode/temperature keys — these belong to the user's slicer profile,
      // not the model. Leaving them in causes OrcaSlicer to apply the wrong printer or
      // fail to resolve preset IDs from a different installation.
      const STRIP_KEYS = [
        'machine_start_gcode', 'machine_end_gcode', 'before_layer_change_gcode',
        'after_layer_change_gcode', 'layer_change_gcode', 'time_lapse_gcode',
        'change_filament_gcode', 'default_print_bed_model', 'default_print_bed_object',
        'printer_settings_id', 'print_settings_id', 'printer_model', 'printer_variant',
        'nozzle_diameter', 'printable_area', 'bed_shape', 'extruder_type', 'extruder_count',
        'single_extruder_multi_material', 'nozzle_temperature', 'nozzle_temperature_initial_layer',
        'hot_plate_temp', 'hot_plate_temp_initial_layer', 'bed_temperature',
        'bed_temperature_initial_layer', 'default_filament_profile', 'default_print_profile',
      ];
      for (const key of STRIP_KEYS) delete config[key];

      const filamentColours = [], filamentTypes = [], filamentSettingsIds = [], filamentVendors = [];

      for (const fil of cv.filaments) {
        const spool = fil.matchedSpoolId ? spoolsDb.find(s => s.id === fil.matchedSpoolId) : null;
        const hex   = normalizeHex(fil.colorHex) || '#7f8c8d';
        const type  = spool?.type  || fil.type  || 'PLA';
        const brand = spool?.brand || fil.brand || 'Generic';
        const spoolName  = spool?.name || fil.name || `Generic ${type}`;
        const presetName = fil.isGeneric ? `Generic ${type}` : `${brand} ${spoolName}`;

        const baseType = type.toUpperCase().replace(/\+/g, '');
        let inheritsParent = 'Generic PLA';
        if (baseType.includes('PETG'))                              inheritsParent = 'Generic PETG';
        else if (baseType.includes('ABS'))                          inheritsParent = 'Generic ABS';
        else if (baseType.includes('ASA'))                          inheritsParent = 'Generic ASA';
        else if (baseType.includes('TPU'))                          inheritsParent = 'Generic TPU';
        else if (baseType.includes('NYLON') || baseType.includes('PA')) inheritsParent = 'Generic PA';
        else if (baseType.includes('PC'))                           inheritsParent = 'Generic PC';

        filamentColours.push(hex);
        filamentTypes.push(type);
        filamentSettingsIds.push(presetName);
        filamentVendors.push(brand);

        const filamentPreset = {
          name: presetName,
          from: 'User',
          inherits: inheritsParent,
          is_custom_defined_filament: '1',
          filament_settings_id: [presetName],
          filament_colour: [hex],
          default_filament_colour: [hex],
          filament_type: [type],
          filament_vendor: [brand],
        };
        const presetPath = `Metadata/filament_${fil.slot}.config`;
        const presetBuf  = Buffer.from(JSON.stringify(filamentPreset, null, 2));
        zip.getEntry(presetPath) ? zip.updateFile(presetPath, presetBuf) : zip.addFile(presetPath, presetBuf, '', 0);
      }

      config.filament_colour      = filamentColours;
      config.filament_type        = filamentTypes;
      config.filament_settings_id = filamentSettingsIds;
      config.filament_vendor      = filamentVendors;
      zip.updateFile('Metadata/project_settings.config', Buffer.from(JSON.stringify(config, null, 2)));
    } catch (err) {
      logMsg('WARNING', 'Could not patch project_settings.config — skipping', err);
    }
  }
  return zip;
}

// Split a slicer's aligned list (colours, types, names) into trimmed parts.
// Different slicers use different separators: OrcaSlicer/Bambu use ';',
// PrusaSlicer uses ','. Prefer ';' when present, otherwise fall back to ','.
function splitAligned(s) {
  if (s == null) return [];
  const str = String(s);
  const parts = str.includes(';') ? str.split(';')
    : (str.split(',').length > 1 ? str.split(',') : [str]);
  return parts.map(x => x.trim());
}

// First present key from a list of aliases (case-insensitive spelling variants).
function firstDefined(obj, keys) {
  for (const k of keys) if (obj[k] != null) return obj[k];
  return undefined;
}

async function extractFilamentsFrom3MF(filePath) {
  const filaments = [];
  try {
    const zip = new AdmZip(filePath);
    const entries = zip.getEntries();

    const modelEntry = entries.find(e => e.entryName === '3D/3dmodel.model');
    if (modelEntry) {
      const $ = cheerio.load(modelEntry.getData().toString('utf8'), { xmlMode: true });
      // Accept both British/American spellings and the extruder_* aliases some
      // slicers emit — otherwise a valid multi-colour file reads as empty.
      const meta = {};
      $('metadata').each((_, elem) => {
        const n = ($(elem).attr('name') || '').toLowerCase();
        meta[n] = $(elem).text() || $(elem).attr('value') || '';
      });
      const colorsText = firstDefined(meta, ['filament_colour', 'filament_color', 'extruder_colour', 'extruder_color']) || '';
      const typesText  = firstDefined(meta, ['filament_type']) || '';
      if (colorsText) {
        const colors = splitAligned(colorsText);
        const types  = splitAligned(typesText);
        for (let i = 0; i < colors.length; i++) {
          filaments.push({ colorHex: normalizeHex(colors[i]) || '#7f8c8d', type: types[i] || 'PLA' });
        }
      }
      if (filaments.length === 0) {
        $('color, m\\:color').each((i, elem) => {
          const hex = normalizeHex($(elem).attr('color'));
          if (hex) filaments.push({ colorHex: hex, type: 'PLA', role: $(elem).attr('name') || `Color ${i + 1}` });
        });
      }
      if (filaments.length === 0) {
        $('base, m\\:base').each((i, elem) => {
          const hex = normalizeHex($(elem).attr('displaycolor') || $(elem).attr('color'));
          if (hex) filaments.push({ colorHex: hex, type: 'PLA', role: $(elem).attr('name') || `Material ${i + 1}` });
        });
      }
    }

    if (filaments.length === 0) {
      const psEntry = entries.find(e => e.entryName === 'Metadata/project_settings.config');
      if (psEntry) {
        try {
          const config = JSON.parse(psEntry.getData().toString('utf8'));
          const colors = config.filament_colour || config.filament_color;
          const types  = config.filament_type;
          const names  = config.filament_settings_id || config.filament_preset_name;
          if (Array.isArray(colors)) {
            for (let i = 0; i < colors.length; i++) {
              if (colors[i]) filaments.push({ colorHex: normalizeHex(colors[i]) || '#7f8c8d', type: (types && types[i]) || 'PLA', role: (names && names[i]) || '' });
            }
          }
        } catch (err) {
          logMsg('WARNING', 'Failed to parse project_settings.config', err);
        }
      }
    }

    if (filaments.length === 0) {
      for (const entry of entries) {
        const n = entry.entryName.toLowerCase();
        if (n.endsWith('.config') || n.endsWith('.ini') || n.endsWith('.gcode')) {
          const text = entry.getData().toString('utf8');
          const cm = text.match(/(?:filament|extruder)_colou?r\s*=\s*([^\r\n]+)/i);
          const tm = text.match(/filament_type\s*=\s*([^\r\n]+)/i);
          if (cm) {
            const colors = splitAligned(cm[1]);
            const types  = tm ? splitAligned(tm[1]) : [];
            for (let i = 0; i < colors.length; i++) {
              filaments.push({ colorHex: normalizeHex(colors[i]) || '#7f8c8d', type: types[i] || 'PLA' });
            }
            break;
          }
        }
      }
    }

    // NOTE: deliberately NOT de-duplicating. Each entry is one physical palette
    // slot; the model geometry paints faces by slot INDEX. Two slots can share a
    // colour (e.g. same black loaded twice) yet be distinct assignable slots, and
    // collapsing them would shift every later index and mis-map the geometry.

  } catch (err) {
    logMsg('WARNING', 'Error extracting filaments from 3MF ZIP', err);
  }
  return filaments;
}

async function matchFilamentToInventory(colorHex, type) {
  try {
    const spools = await fs.readJson(DB_FILE);
    if (!spools?.length) return null;

    if (!normalizeHex(colorHex)) return null;

    let bestSpool = null;
    let minDistance = Infinity;
    const targetType = (type || 'PLA').toUpperCase().replace(/\+/g, '');

    for (const spool of spools) {
      if ((spool.type || 'PLA').toUpperCase().replace(/\+/g, '') !== targetType) continue;
      const distance = colourDistance(colorHex, spool.colourHex || spool.colorHex);
      if (distance < minDistance) { minDistance = distance; bestSpool = spool; }
    }

    if (bestSpool && minDistance < OKLAB_MATCH_TOLERANCE) {
      return { id: bestSpool.id, name: bestSpool.name, brand: bestSpool.brand, type: bestSpool.type, colourHex: bestSpool.colourHex };
    }
  } catch (error) {
    logMsg('ERROR', 'Error matching filament to inventory', error);
  }
  return null;
}

// Helper to guess a generic color name from hex code
function getGenericColorName(hex) {
  const colourMap = {
    'black': '#1e272e', 'white': '#f5f6fa', 'grey': '#718093', 'gray': '#718093',
    'silver': '#dcdde1', 'gold': '#f5cd79', 'bronze': '#cd7f32', 'copper': '#b87333',
    'red': '#e84118', 'blue': '#0097e6', 'green': '#44bd32', 'yellow': '#e1b12c',
    'orange': '#e67e22', 'purple': '#9b59b6', 'pink': '#fd79a8', 'brown': '#8d6e63',
    'clear': '#dff9fb', 'teal': '#00a8ff', 'cyan': '#9c88ff', 'magenta': '#e056fd',
    'olive': '#55efc4'
  };

  if (!normalizeHex(hex)) return 'Generic';

  let closestName = 'Generic';
  let minDistance = Infinity;

  for (const [name, targetHex] of Object.entries(colourMap)) {
    const distance = colourDistance(hex, targetHex);
    if (distance < minDistance) {
      minDistance = distance;
      closestName = name.charAt(0).toUpperCase() + name.slice(1);
    }
  }

  return closestName;
}

// Get all print files
app.get('/api/print-files', async (_req, res) => {
  try {
    const files = await fs.readJson(PRINT_FILES_FILE);
    res.json(files);
  } catch (error) {
    res.status(500).json({ error: 'Failed to read print files database' });
  }
});

// Upload new model — accepts stlFile and/or threeMfFile
app.post('/api/print-files', upload.fields([
  { name: 'stlFile', maxCount: 1 },
  { name: 'threeMfFile', maxCount: 1 }
]), async (req, res) => {
  try {
    const stlFileObj = req.files?.['stlFile']?.[0] || null;
    const threeMfFileObj = req.files?.['threeMfFile']?.[0] || null;

    if (!stlFileObj && !threeMfFileObj) {
      return res.status(400).json({ error: 'At least one file (STL or 3MF) must be uploaded.' });
    }
    if (stlFileObj && path.extname(stlFileObj.originalname).toLowerCase() !== '.stl') {
      await fs.remove(stlFileObj.path);
      return res.status(400).json({ error: 'STL file must have .stl extension.' });
    }
    if (threeMfFileObj && path.extname(threeMfFileObj.originalname).toLowerCase() !== '.3mf') {
      if (stlFileObj) await fs.remove(stlFileObj.path);
      await fs.remove(threeMfFileObj.path);
      return res.status(400).json({ error: '3MF file must have .3mf extension.' });
    }

    const { name, description, sourceUrl, thumbnail } = req.body;
    const finalModelId = `pm_${crypto.randomBytes(6).toString('hex')}`;

    let stlFileData = null;
    if (stlFileObj) {
      stlFileData = {
        fileName: stlFileObj.originalname,
        filePath: path.relative(__dirname, stlFileObj.path).replace(/\\/g, '/'),
        fileSize: stlFileObj.size,
        uploadedAt: new Date().toISOString()
      };
    }

    let threeMfFileData = null;
    let extractedThumbnails = [];

    if (threeMfFileObj) {
      const parsedFilaments = await extractFilamentsFrom3MF(threeMfFileObj.path);
      const baseSlots = parsedFilaments.map((fil, i) => ({
        slot: i + 1,
        colorHex: fil.colorHex,
        type: fil.type || 'PLA',
        role: fil.role || ''
      }));

      threeMfFileData = {
        fileName: threeMfFileObj.originalname,
        filePath: path.relative(__dirname, threeMfFileObj.path).replace(/\\/g, '/'),
        fileSize: threeMfFileObj.size,
        uploadedAt: new Date().toISOString(),
        baseSlots
      };

      try {
        const zip = new AdmZip(threeMfFileObj.path);
        const entries = zip.getEntries();
        const thumbEntries = entries.filter(entry => {
          const eName = entry.entryName.toLowerCase();
          if (!eName.startsWith('metadata/')) return false;
          if (!eName.endsWith('.png') && !eName.endsWith('.jpg') && !eName.endsWith('.jpeg')) return false;
          return /^metadata\/plate_\d+\.(png|jpg|jpeg)$/.test(eName) ||
                 /^metadata\/thumbnail\.(png|jpg|jpeg)$/.test(eName);
        });
        thumbEntries.sort((a, b) => {
          const na = a.entryName.toLowerCase();
          const nb = b.entryName.toLowerCase();
          if (na.includes('thumbnail')) return -1;
          if (nb.includes('thumbnail')) return 1;
          return na.localeCompare(nb);
        });
        for (let idx = 0; idx < thumbEntries.length; idx++) {
          const entry = thumbEntries[idx];
          const buf = entry.getData();
          const ext = path.extname(entry.entryName);
          const thumbPath = `data/uploads/${finalModelId}_thumb_${idx}${ext}`;
          await fs.outputFile(path.join(__dirname, thumbPath), buf);
          extractedThumbnails.push(thumbPath);
        }
      } catch (err) {
        logMsg('WARNING', 'Failed to extract 3MF thumbnails', err);
      }
    }

    let coverThumbnailPath = extractedThumbnails[0] || null;
    if (!coverThumbnailPath && thumbnail && thumbnail.startsWith('data:image/jpeg;base64,')) {
      const base64Data = thumbnail.replace(/^data:image\/jpeg;base64,/, '');
      coverThumbnailPath = `data/uploads/${finalModelId}_thumb_0.jpg`;
      await fs.outputFile(path.join(__dirname, coverThumbnailPath), base64Data, 'base64');
      extractedThumbnails = [coverThumbnailPath];
    }

    const colourVersions = [];
    const baseSlots = threeMfFileData?.baseSlots || [];
    if (baseSlots.length > 0) {
      const cvFilaments = [];
      for (const slot of baseSlots) {
        const match = await matchFilamentToInventory(slot.colorHex, slot.type);
        if (match) {
          cvFilaments.push({
            slot: slot.slot,
            colorHex: match.colourHex,
            matchedSpoolId: match.id,
            brand: match.brand,
            type: match.type,
            name: match.name,
            isGeneric: false,
            role: slot.role
          });
        } else {
          const colorName = getGenericColorName(slot.colorHex);
          cvFilaments.push({
            slot: slot.slot,
            colorHex: slot.colorHex,
            matchedSpoolId: null,
            brand: 'Generic',
            type: slot.type,
            name: `Generic ${colorName} ${slot.type}`,
            isGeneric: true,
            role: slot.role
          });
        }
      }
      colourVersions.push({
        id: `cv_${crypto.randomBytes(6).toString('hex')}`,
        versionNumber: 1,
        name: 'Colour Version 1',
        date: new Date().toISOString().split('T')[0],
        createdAt: new Date().toISOString(),
        filaments: cvFilaments
      });
    }

    const modelName = name ||
      (stlFileData ? stlFileData.fileName.replace(/\.stl$/i, '') :
       threeMfFileData.fileName.replace(/\.3mf$/i, ''));

    const newModel = {
      id: finalModelId,
      name: modelName,
      description: description || '',
      sourceUrl: sourceUrl || '',
      dateAdded: new Date().toISOString(),
      thumbnail: coverThumbnailPath || null,
      thumbnails: extractedThumbnails,
      stlFile: stlFileData,
      threeMfFile: threeMfFileData,
      colourVersions
    };

    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    filesDb.push(newModel);
    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.status(201).json(newModel);
  } catch (error) {
    logMsg('ERROR', 'Error uploading print file', error);
    res.status(500).json({ error: 'Failed to process and save print file upload' });
  }
});

// Download raw STL
app.get('/api/print-files/download/:id/stl', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model?.stlFile) return res.status(404).json({ error: 'STL file not found' });
    const absPath = path.join(__dirname, model.stlFile.filePath);
    if (!(await fs.pathExists(absPath))) return res.status(404).json({ error: 'STL file not found on disk' });
    res.download(absPath, model.stlFile.fileName);
  } catch (error) {
    res.status(500).json({ error: 'Failed to download STL file' });
  }
});


// Download raw 3MF
app.get('/api/print-files/download/:id/3mf', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model?.threeMfFile) return res.status(404).json({ error: '3MF file not found' });
    const absPath = path.join(__dirname, model.threeMfFile.filePath);
    if (!(await fs.pathExists(absPath))) return res.status(404).json({ error: '3MF file not found on disk' });
    res.download(absPath, model.threeMfFile.fileName);
  } catch (error) {
    res.status(500).json({ error: 'Failed to download 3MF file' });
  }
});

// Download colour-patched 3MF
app.get('/api/print-files/download/:id/3mf/:cvId', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model?.threeMfFile) return res.status(404).json({ error: '3MF file not found' });
    const cv = (model.colourVersions || []).find(c => c.id === req.params.cvId);
    if (!cv) return res.status(404).json({ error: 'Colour version not found' });

    const absPath = path.join(__dirname, model.threeMfFile.filePath);
    if (!(await fs.pathExists(absPath))) return res.status(404).json({ error: '3MF file not found on disk' });

    const spoolsDb = await fs.readJson(DB_FILE);
    const zip = await apply3MFColourPatch(new AdmZip(absPath), cv, spoolsDb);
    const patchedBuffer = zip.toBuffer();
    const safeModelName = model.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${safeModelName}_cv${cv.versionNumber}.3mf"`,
      'Content-Length': patchedBuffer.length
    });
    res.send(patchedBuffer);
  } catch (error) {
    logMsg('ERROR', 'Error patching 3MF', error);
    res.status(500).json({ error: 'Failed to generate patched 3MF' });
  }
});

// Attach a 3MF to an existing print file (Feature 1)
app.post('/api/print-files/:id/attach-3mf', upload.single('threeMfFile'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded.' });
    if (path.extname(req.file.originalname).toLowerCase() !== '.3mf') {
      await fs.remove(req.file.path);
      return res.status(400).json({ error: 'File must have .3mf extension.' });
    }

    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const index = filesDb.findIndex(m => m.id === req.params.id);
    if (index === -1) {
      await fs.remove(req.file.path);
      return res.status(404).json({ error: 'Model not found.' });
    }
    const model = filesDb[index];

    if (model.threeMfFile?.filePath) {
      await fs.remove(path.join(__dirname, model.threeMfFile.filePath)).catch(() => {});
    }

    const parsedFilaments = await extractFilamentsFrom3MF(req.file.path);
    const baseSlots = parsedFilaments.map((fil, i) => ({
      slot: i + 1, colorHex: fil.colorHex, type: fil.type || 'PLA', role: fil.role || ''
    }));

    if (!model.thumbnails?.length) {
      try {
        const zip = new AdmZip(req.file.path);
        const thumbEntries = zip.getEntries().filter(e => {
          const n = e.entryName.toLowerCase();
          return n.startsWith('metadata/') &&
            (n.endsWith('.png') || n.endsWith('.jpg') || n.endsWith('.jpeg')) &&
            (/^metadata\/plate_\d+\.(png|jpg|jpeg)$/.test(n) || /^metadata\/thumbnail\.(png|jpg|jpeg)$/.test(n));
        }).sort((a, b) => {
          const na = a.entryName.toLowerCase(), nb = b.entryName.toLowerCase();
          if (na.includes('thumbnail')) return -1;
          if (nb.includes('thumbnail')) return 1;
          return na.localeCompare(nb);
        });
        const extracted = [];
        for (let i = 0; i < thumbEntries.length; i++) {
          const ext = path.extname(thumbEntries[i].entryName);
          const thumbPath = `data/uploads/${model.id}_thumb_${i}${ext}`;
          await fs.outputFile(path.join(__dirname, thumbPath), thumbEntries[i].getData());
          extracted.push(thumbPath);
        }
        if (extracted.length) filesDb[index].thumbnails = extracted;
      } catch (thumbErr) {
        logMsg('WARNING', 'Could not extract thumbnails from attached 3MF', thumbErr);
      }
    }

    filesDb[index].threeMfFile = {
      fileName: req.file.originalname,
      filePath: path.relative(__dirname, req.file.path).replace(/\\/g, '/'),
      fileSize: req.file.size,
      uploadedAt: new Date().toISOString(),
      baseSlots
    };
    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json(filesDb[index]);
  } catch (error) {
    if (req.file) await fs.remove(req.file.path).catch(() => {});
    logMsg('ERROR', 'Error attaching 3MF', error);
    res.status(500).json({ error: 'Failed to attach 3MF file.' });
  }
});

// Baseline + globals as configured in Settings > Filament Profile Defaults.
// Both OrcaSlicer export paths build their presets from these.
async function getPresetOptions() {
  const settings = await fs.readJson(SETTINGS_FILE).catch(() => ({}));
  return {
    overrides: settings.filamentBaselineOverrides || {},
    globals: settings.presetGlobals || {},
  };
}

app.get('/api/print-files/:id/colour-versions/:cvId/orca-export', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Model not found.' });
    const cv = (model.colourVersions || []).find(c => c.id === req.params.cvId);
    if (!cv) return res.status(404).json({ error: 'Colour version not found.' });
    if (!cv.filaments?.length) return res.status(400).json({ error: 'Colour version has no filament assignments.' });

    const spools = await spoolsStore.read();
    const spoolById = new Map(spools.map(s => [s.id, s]));
    const presetOptions = await getPresetOptions();
    const zip = new AdmZip();
    const slotLines = [];

    for (const fil of cv.filaments) {
      const matched = fil.matchedSpoolId ? spoolById.get(fil.matchedSpoolId) : null;
      let dbSettings;
      let dbMeta;
      if (matched?.profileDbPath) {
        try {
          const prof = await profileDb.fetchProfile(matched.profileDbPath);
          dbSettings = prof.settings;
          dbMeta = { variant: prof.variant, printerVendor: prof.printerVendor };
        } catch (err) {
          logMsg('WARNING', `Could not apply profile DB match for spool ${matched.id}`, err);
        }
      }
      const presetName = orcaPresets.sanitizePresetName(`SK ${fil.brand} ${fil.name}`.slice(0, 64));
      const preset = orcaPresets.buildFilamentPreset({
        id: matched?.id || `cv_${cv.id}_s${fil.slot}`,
        brand: matched?.brand || fil.brand,
        name: matched?.name || fil.name,
        type: matched?.type || fil.type,
        colourHex: normalizeHex(fil.colorHex || matched?.colourHex) || '#ffffff',
        minTemp: matched?.minTemp ?? fil.minTemp,
        maxTemp: matched?.maxTemp ?? fil.maxTemp,
        bedMaxTemp: matched?.bedMaxTemp ?? fil.bedMaxTemp,
      }, { ...presetOptions, dbSettings, dbMeta });
      preset.name = presetName;
      preset.filament_settings_id = [presetName];
      const baseName = orcaPresets.sanitizePresetName(presetName);
      zip.addFile(`filament/${baseName}.json`, Buffer.from(JSON.stringify(preset, null, 2)));
      zip.addFile(`filament/${baseName}.info`, Buffer.from(orcaPresets.buildPresetInfo(preset)));
      slotLines.push(`  Slot ${fil.slot}: ${fil.brand} ${fil.name} (${fil.type}) — ${fil.colorHex}`);
    }

    const readme = [
      'SpoolKeep Snapmaker Orca / OrcaSlicer Colour Export',
      `Model: ${model.name}`,
      `Colour Version: ${cv.name || `v${cv.versionNumber}`}`,
      '',
      'Import via File -> Import -> Import Configs... (select this .zip), or copy filament/*.json + *.info to:',
      '  Windows : %AppData%\\Snapmaker_Orca\\user\\default\\filament\\  (or user\\<account_id>\\filament\\)',
      '  macOS   : ~/Library/Application Support/Snapmaker_Orca/user/default/filament/',
      '  Linux   : ~/.config/Snapmaker_Orca/user/default/filament/',
      'Then restart Snapmaker Orca and assign each preset to its slot.',
      '',
      'Slot assignments:',
      ...slotLines,
    ].join('\n');
    zip.addFile('README.txt', Buffer.from(readme));

    if (model.stlFile?.filePath) {
      const stlPath = path.join(__dirname, model.stlFile.filePath);
      if (await fs.pathExists(stlPath)) {
        zip.addLocalFile(stlPath, '', model.stlFile.fileName || path.basename(stlPath));
      }
    }

    const safe = model.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safe}_cv${cv.versionNumber}_orca.zip"`);
    res.send(zip.toBuffer());
  } catch (error) {
    logMsg('ERROR', 'Error generating OrcaSlicer export', error);
    res.status(500).json({ error: 'Failed to generate OrcaSlicer export.' });
  }
});

// Serve the OrcaSlicer 2.5+ CPython plugin pre-configured with this server's URL.
app.get('/api/orca/plugin/spoolkeep_sync.py', async (req, res) => {
  try {
    const pluginPath = path.join(__dirname, 'orca-plugin', 'spoolkeep_sync.py');
    let source = await fs.readFile(pluginPath, 'utf8');
    const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
    const host = req.headers['x-forwarded-host'] || req.get('host');
    if (host) {
      const origin = `${proto}://${host}`;
      source = source.replace(
        /^DEFAULT_SERVER_URL = ".*"$/m,
        `DEFAULT_SERVER_URL = ${JSON.stringify(origin)}`
      );
    }
    res.setHeader('Content-Type', 'text/x-python; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="spoolkeep_sync.py"');
    res.send(source);
  } catch (error) {
    logMsg('ERROR', 'Failed to serve OrcaSlicer plugin', error);
    res.status(500).json({ error: 'Failed to serve OrcaSlicer plugin.' });
  }
});

// Build all Snapmaker Orca / OrcaSlicer presets as a JSON manifest for direct sync tools/plugins.
app.get('/api/orca/presets', async (req, res) => {
  try {
    const spools = await spoolsStore.read();
    const active = req.query.includeArchived === '1'
      ? spools
      : spools.filter(s => !s.archived);
    const presetOptions = await getPresetOptions();
    const presets = [];

    for (const spool of active) {
      let dbSettings;
      let dbMeta;
      if (spool.profileDbPath) {
        try {
          const prof = await profileDb.fetchProfile(spool.profileDbPath);
          dbSettings = prof.settings;
          dbMeta = { variant: prof.variant, printerVendor: prof.printerVendor };
        } catch { /* ignore stale DB path */ }
      }
      const preset = orcaPresets.buildFilamentPreset(spool, { ...presetOptions, dbSettings, dbMeta });
      const baseName = orcaPresets.sanitizePresetName(preset.name);
      const jsonText = JSON.stringify(preset, null, 2);
      const sha256 = crypto.createHash('sha256').update(jsonText).digest('hex');
      presets.push({
        spoolId: spool.id,
        spoolmanId: spool.spoolmanId,
        name: preset.name,
        filename: `${baseName}.json`,
        infoFilename: `${baseName}.info`,
        settingId: preset.setting_id,
        filamentId: preset.filament_id,
        sha256,
        json: preset,
        info: orcaPresets.buildPresetInfo(preset),
      });
    }

    const printer = req.query.includePrinter === '0'
      ? null
      : await printerLink.getPrinterLanesSnapshot(spools, { timeoutMs: 2500 });

    res.json({
      manifestVersion: 1,
      generatedAt: new Date().toISOString(),
      count: presets.length,
      presets,
      printer,
    });
  } catch (error) {
    logMsg('ERROR', 'Error building Orca presets manifest', error);
    res.status(500).json({ error: 'Failed to build presets manifest.' });
  }
});

// Bulk Snapmaker Orca / OrcaSlicer preset export for spools.
app.post('/api/spools/orca-export', async (req, res) => {
  try {
    const ids = Array.isArray(req.body.spoolIds) ? req.body.spoolIds : [];
    if (!ids.length) return res.status(400).json({ error: 'No spools selected.' });

    const spools = await spoolsStore.read();
    const selected = spools.filter(s => ids.includes(s.id));
    if (!selected.length) return res.status(404).json({ error: 'No matching spools found.' });

    const presetOptions = await getPresetOptions();
    const dbPaths = req.body.dbPaths || {};
    const zip = new AdmZip();

    for (const spool of selected) {
      let dbSettings;
      let dbMeta;
      const profilePath = dbPaths[spool.id] || spool.profileDbPath;
      if (profilePath) {
        try {
          const prof = await profileDb.fetchProfile(profilePath);
          dbSettings = prof.settings;
          dbMeta = { variant: prof.variant, printerVendor: prof.printerVendor };
        } catch (err) {
          logMsg('WARNING', `Could not apply profile DB match for spool ${spool.id}`, err);
        }
      }
      const preset = orcaPresets.buildFilamentPreset(spool, { ...presetOptions, dbSettings, dbMeta });
      const baseName = orcaPresets.sanitizePresetName(preset.name);
      zip.addFile(`filament/${baseName}.json`, Buffer.from(JSON.stringify(preset, null, 2)));
      zip.addFile(`filament/${baseName}.info`, Buffer.from(orcaPresets.buildPresetInfo(preset)));
    }

    zip.addFile('README.txt', Buffer.from([
      'SpoolKeep Snapmaker Orca / OrcaSlicer Filament Export',
      '',
      'Option 1: File -> Import -> Import Configs... and select this .zip.',
      'Option 2: Copy filament/*.json and filament/*.info into:',
      '  Windows : %AppData%\\Snapmaker_Orca\\user\\default\\filament\\  (or user\\<account_id>\\filament\\)',
      '  macOS   : ~/Library/Application Support/Snapmaker_Orca/user/default/filament/',
      '  Linux   : ~/.config/Snapmaker_Orca/user/default/filament/',
      'Restart Snapmaker Orca to load the profiles.',
    ].join('\n')));

    await spoolsStore.withLock(async (latestSpools, { markDirty }) => {
      let touched = false;
      for (const spool of latestSpools) {
        if (ids.includes(spool.id) && !spool.exportedToOrca) {
          spool.exportedToOrca = true;
          touched = true;
        }
      }
      if (touched) markDirty();
    });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="SpoolKeep_OrcaSlicer_Profiles.zip"');
    res.send(zip.toBuffer());
  } catch (error) {
    logMsg('ERROR', 'Error generating OrcaSlicer spool export', error);
    res.status(500).json({ error: 'Failed to generate OrcaSlicer profiles.' });
  }
});

// 2.7 SimplyPrint profile database
async function profileDbEnabled() {
  const settings = await fs.readJson(SETTINGS_FILE).catch(() => ({}));
  return settings.profileDbEnabled === true;
}

app.get('/api/profile-db/status', async (_req, res) => {
  try {
    const enabled = await profileDbEnabled();
    res.json({ enabled, ...(await profileDb.status()) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to read profile DB status' });
  }
});

// Not gated on the enable toggle: this only ever runs when the user clicks
// "Sync now", so requiring the setting to be saved first just forces a
// save-and-reopen round trip. The toggle still gates automatic lookups.
app.post('/api/profile-db/refresh', async (_req, res) => {
  try {
    const index = await profileDb.refreshIndex();
    logMsg('INFO', `Profile DB index refreshed: ${index.entries.length} filaments from ${index.fileCount} presets`);
    res.json({ enabled: await profileDbEnabled(), ...(await profileDb.status()) });
  } catch (error) {
    logMsg('ERROR', 'Failed to refresh profile DB index', error);
    res.status(502).json({ error: 'Could not reach the profile database.' });
  }
});

// Match a spool against the DB and diff the result against what we would export.
app.get('/api/profile-db/match', async (req, res) => {
  try {
    if (!(await profileDbEnabled())) return res.json({ enabled: false, match: null });

    const { brand, name, type } = req.query;
    const result = await profileDb.match({ brand, name, type });
    if (!result.match) {
      return res.json({ enabled: true, match: null, alternates: result.alternates });
    }

    const profile = await profileDb.fetchProfile(result.match.path);
    const presetOptions = await getPresetOptions();
    const differences = orcaPresets.diffAgainstDb(
      { brand, name, type, ...req.query },
      profile.settings,
      { ...presetOptions, dbMeta: { variant: profile.variant, printerVendor: profile.printerVendor } }
    );

    res.json({
      enabled: true,
      match: result.match,
      alternates: result.alternates,
      settings: profile.settings,
      differences,
    });
  } catch (error) {
    logMsg('ERROR', 'Profile DB match failed', error);
    res.status(502).json({ error: 'Could not query the profile database.' });
  }
});

// Serve cover thumbnail
app.get('/api/print-files/thumbnail/:modelId/plate/:index', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.modelId);
    const idx = parseInt(req.params.index);
    if (!model?.thumbnails || isNaN(idx) || !model.thumbnails[idx]) {
      return res.status(404).json({ error: 'Thumbnail not found' });
    }
    const absPath = path.join(__dirname, model.thumbnails[idx]);
    if (!(await fs.pathExists(absPath))) return res.status(404).json({ error: 'Thumbnail not found on disk' });
    res.sendFile(absPath);
  } catch (error) {
    res.status(500).json({ error: 'Failed to serve plate thumbnail' });
  }
});

app.get('/api/print-files/thumbnail/:modelId', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.modelId);
    if (!model?.thumbnail) return res.status(404).json({ error: 'Thumbnail not found' });
    const absPath = path.join(__dirname, model.thumbnail);
    if (!(await fs.pathExists(absPath))) return res.status(404).json({ error: 'Thumbnail not found on disk' });
    res.sendFile(absPath);
  } catch (error) {
    res.status(500).json({ error: 'Failed to serve thumbnail' });
  }
});

// Edit model metadata
app.put('/api/print-files/:id', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const index = filesDb.findIndex(m => m.id === req.params.id);
    if (index === -1) return res.status(404).json({ error: 'Model not found' });
    if (req.body.name !== undefined) filesDb[index].name = req.body.name;
    if (req.body.description !== undefined) filesDb[index].description = req.body.description;
    if (req.body.sourceUrl !== undefined) filesDb[index].sourceUrl = req.body.sourceUrl;
    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json(filesDb[index]);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update print file' });
  }
});

// Delete model + all files on disk
app.delete('/api/print-files/:id', async (req, res) => {
  try {
    let filesDb = await fs.readJson(PRINT_FILES_FILE);
    const modelIndex = filesDb.findIndex(m => m.id === req.params.id);
    if (modelIndex === -1) return res.status(404).json({ error: 'Model not found' });

    const model = filesDb[modelIndex];

    if (model.stlFile) {
      await fs.remove(path.join(__dirname, model.stlFile.filePath))
        .catch(err => logMsg('WARNING', `Could not delete STL ${model.stlFile.filePath}`, err));
    }
    if (model.threeMfFile) {
      await fs.remove(path.join(__dirname, model.threeMfFile.filePath))
        .catch(err => logMsg('WARNING', `Could not delete 3MF ${model.threeMfFile.filePath}`, err));
    }
    for (const tp of (model.thumbnails || [])) {
      await fs.remove(path.join(__dirname, tp))
        .catch(err => logMsg('WARNING', `Could not delete thumbnail ${tp}`, err));
    }

    filesDb = filesDb.filter(m => m.id !== req.params.id);
    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json({ success: true });
  } catch (error) {
    logMsg('ERROR', 'Error deleting print file model', error);
    res.status(500).json({ error: 'Failed to delete print file' });
  }
});

// Gemini color recommendations → writes to latest colour version (creates one if none)
app.post('/api/print-files/:id/recommend-colors', async (req, res) => {
  try {
    const settings = await fs.readJson(SETTINGS_FILE);
    const apiKey = process.env.GEMINI_API_KEY || decryptKey(settings.geminiApiKey);
    if (!apiKey) {
      return res.status(400).json({ error: 'Gemini API Key is not set. Go to Settings and configure it.', needsApiKey: true });
    }

    let filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Model not found' });

    const currentSpools = await fs.readJson(DB_FILE);

    const prompt = `You are a 3D printing assistant. The user uploaded an STL model named "${model.name}" (${model.description || 'No description provided'}).
Since STL files do not have built-in color information, you need to recommend up to 4 individual colors/filaments from their inventory that would look great when printing this model.

Here is their current filament inventory:
${JSON.stringify(currentSpools.map(s => ({ id: s.id, name: s.name, brand: s.brand, type: s.type, colourHex: s.colourHex })))}

Recommend a cohesive color scheme. For example, if it's a dinosaur, recommend greens/browns. If it's a desk organizer, recommend neat office colors (grey, black, blue). If it's a cartoon character, match the character's typical colors.
If their inventory is empty or none of their spools match the model's theme, you can recommend generic colors (set "spoolId" to null, "brand" to "Generic", and provide the standard name/hex).

Return a JSON object with a single key "recommendations" containing an array of up to 4 objects. Each object must have:
- spoolId: string (the matched spool ID from inventory, or null if it's a generic recommendation)
- name: string (spool name or generic name, e.g. "Generic Orange PLA")
- brand: string (spool brand or "Generic")
- type: string (spool type, e.g. "PLA")
- colorHex: string (the hex color code)
- role: string (what this color should be used for, e.g. "Main Body", "Base", "Accent", "Highlights")

Return ONLY the raw JSON. Do not wrap in markdown code blocks.`;

    const geminiUrl = `https://generativelanguage.googleapis.com/v1/models/gemini-2.5-flash-lite:generateContent?key=${apiKey}`;
    const payload = { contents: [{ parts: [{ text: prompt }] }] };

    if (model.thumbnail) {
      const absThumbPath = path.join(__dirname, model.thumbnail);
      if (await fs.pathExists(absThumbPath)) {
        const ext = path.extname(absThumbPath).toLowerCase();
        const mimeType = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        const base64Image = (await fs.readFile(absThumbPath)).toString('base64');
        payload.contents[0].parts.push({ inlineData: { mimeType, data: base64Image } });
      }
    }

    const geminiRes = await axios.post(geminiUrl, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 25000
    });

    const candidateText = geminiRes.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!candidateText) throw new Error('Gemini API returned an empty response.');

    let parsedResult;
    try {
      parsedResult = JSON.parse(candidateText.trim());
    } catch {
      const jsonMatch = candidateText.match(/\{[\s\S]*\}/);
      if (jsonMatch) parsedResult = JSON.parse(jsonMatch[0].trim());
      else throw new Error('Failed to parse Gemini response as JSON.');
    }

    if (!parsedResult.recommendations || !Array.isArray(parsedResult.recommendations)) {
      throw new Error('Invalid JSON format returned from Gemini.');
    }

    const validSpoolIds = new Set(currentSpools.map(s => s.id));
    const recommendedFilaments = parsedResult.recommendations.map((rec, index) => {
      const validId = rec.spoolId && validSpoolIds.has(rec.spoolId) ? rec.spoolId : null;
      return {
        slot: index + 1,
        colorHex: rec.colorHex || '#7f8c8d',
        matchedSpoolId: validId,
        brand: rec.brand || 'Generic',
        type: rec.type || 'PLA',
        name: rec.name || 'Generic Filament',
        isGeneric: !validId,
        role: rec.role || ''
      };
    });

    if (!model.colourVersions || model.colourVersions.length === 0) {
      model.colourVersions = [{
        id: `cv_${crypto.randomBytes(6).toString('hex')}`,
        versionNumber: 1,
        name: 'Colour Version 1',
        date: new Date().toISOString().split('T')[0],
        createdAt: new Date().toISOString(),
        filaments: recommendedFilaments
      }];
    } else {
      model.colourVersions[model.colourVersions.length - 1].filaments = recommendedFilaments;
    }

    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json(model);
  } catch (error) {
    logMsg('ERROR', 'Gemini recommendation error', error);
    const errorDetails = error.response?.data?.error?.message || error.message;
    res.status(500).json({ error: 'Gemini recommendation failed', details: errorDetails });
  }
});

// Add colour version
app.post('/api/print-files/:id/colour-versions', async (req, res) => {
  try {
    const { name, date, filaments } = req.body;
    let filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Model not found' });

    if (!model.colourVersions) model.colourVersions = [];
    const versionNumber = model.colourVersions.length + 1;

    model.colourVersions.push({
      id: `cv_${crypto.randomBytes(6).toString('hex')}`,
      versionNumber,
      name: name || `Colour Version ${versionNumber}`,
      date: date || new Date().toISOString().split('T')[0],
      createdAt: new Date().toISOString(),
      filaments: filaments || []
    });

    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.status(201).json(model);
  } catch (error) {
    res.status(500).json({ error: 'Failed to add colour version' });
  }
});

// Update colour version (rename, re-date, update filaments)
app.put('/api/print-files/:id/colour-versions/:cvId', async (req, res) => {
  try {
    let filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Model not found' });

    const cv = (model.colourVersions || []).find(c => c.id === req.params.cvId);
    if (!cv) return res.status(404).json({ error: 'Colour version not found' });

    if (req.body.name !== undefined) cv.name = req.body.name;
    if (req.body.date !== undefined) cv.date = req.body.date;
    if (req.body.filaments !== undefined) cv.filaments = req.body.filaments;

    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json(model);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update colour version' });
  }
});

// Delete colour version
app.delete('/api/print-files/:id/colour-versions/:cvId', async (req, res) => {
  try {
    let filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Model not found' });

    model.colourVersions = (model.colourVersions || []).filter(c => c.id !== req.params.cvId);
    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json(model);
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete colour version' });
  }
});

// Re-check inventory match for a colour version
app.post('/api/print-files/:id/colour-versions/:cvId/match-spools', async (req, res) => {
  try {
    let filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Model not found' });

    const cv = (model.colourVersions || []).find(c => c.id === req.params.cvId);
    if (!cv) return res.status(404).json({ error: 'Colour version not found' });

    for (const fil of cv.filaments) {
      const match = await matchFilamentToInventory(fil.colorHex, fil.type);
      if (match) {
        fil.matchedSpoolId = match.id;
        fil.brand = match.brand;
        fil.name = match.name;
        fil.isGeneric = false;
      } else {
        fil.matchedSpoolId = null;
        fil.isGeneric = true;
      }
    }

    await fs.writeJson(PRINT_FILES_FILE, filesDb);
    res.json(model);
  } catch (error) {
    res.status(500).json({ error: 'Failed to re-match filaments' });
  }
});

// Disable browser caching for service worker to prevent stale code issues
// Mark a print file as printed right now
app.put('/api/print-files/:id/last-printed', async (req, res) => {
  try {
    const filesDb = await fs.readJson(PRINT_FILES_FILE);
    const model = filesDb.find(m => m.id === req.params.id);
    if (!model) return res.status(404).json({ error: 'Print file not found' });
    if (req.body && 'date' in req.body) {
      model.lastPrinted = req.body.date ? new Date(req.body.date).toISOString() : null;
    } else {
      model.lastPrinted = new Date().toISOString();
    }
    await fs.writeJson(PRINT_FILES_FILE, filesDb, { spaces: 2 });
    res.json(model);
  } catch (error) {
    res.status(500).json({ error: 'Failed to update last printed date' });
  }
});

// HueForge Filament Library Export
// -------------------------------------------------------------------------
// HueForge (https://thehueforge.com) consumes filament libraries as a JSON
// document ({ "Filaments": [...] }) and can subscribe to a remote "community
// source" by manifest URL (Filaments -> Manage Community Sources). We expose
// both: a static library.json for one-shot import, and a manifest.json that
// points HueForge at that same library for live, auto-refreshing sync.

// Derive a stable, HueForge-formatted UUID ({8-4-4-4-12}) from a spool id so
// the same spool always maps to the same filament entry across refreshes.
function spoolToHueForgeUuid(id) {
  const h = crypto.createHash('md5').update(String(id)).digest('hex');
  return `{${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}}`;
}

function spoolToHueForge(spool) {
  const type  = spool.type || 'PLA';
  const brand = spool.brand || 'Generic';
  const raw   = spool.colourHex || spool.colorHex || '#7f8c8d';
  const hex   = raw.startsWith('#') ? raw : `#${raw}`;
  const hasTd = spool.td !== undefined && spool.td !== null && spool.td !== '';
  return {
    // HueForge's "Brand" is the vendor + material line (e.g. "Polymaker PLA").
    Brand: `${brand} ${type}`.trim(),
    Color: hex,
    Name: spool.name || `${type}`,
    Owned: spool.stock !== undefined ? spool.stock > 0 : true,
    // Transmissivity is HueForge's term for TD (Transmission Distance). Default
    // to 10.0 (HueForge's own default) when the spool has no measured value.
    Transmissivity: hasTd ? Number(spool.td) : 10.0,
    Type: type,
    uuid: spoolToHueForgeUuid(spool.id),
  };
}

// Build the library document as a stable string. The manifest's SHA256 must
// match the served bytes exactly, so both endpoints serialize the same way
// (2-space indent, LF newlines — matching generate_manifest.py's hashing).
async function buildHueForgeLibraryString() {
  const spools = await fs.readJson(DB_FILE);
  const library = { Filaments: spools.map(spoolToHueForge) };
  return JSON.stringify(library, null, 2);
}

app.get('/hueforge/library.json', async (req, res) => {
  try {
    const body = await buildHueForgeLibraryString();
    res.type('application/json');
    if (req.query.download !== undefined) {
      res.setHeader('Content-Disposition', 'attachment; filename="spoolkeep-hueforge.json"');
    }
    res.send(body);
  } catch (error) {
    logMsg('ERROR', 'Failed to build HueForge library', error);
    res.status(500).json({ error: 'Failed to build HueForge library' });
  }
});

app.get('/hueforge/manifest.json', async (req, res) => {
  try {
    const body = await buildHueForgeLibraryString();
    const sha256 = crypto.createHash('sha256').update(body, 'utf8').digest('hex');
    const count = JSON.parse(body).Filaments.length;
    const base = `${req.protocol}://${req.get('host')}`;
    const manifest = {
      source_name: 'SpoolKeep',
      libraries: [
        {
          name: 'spoolkeep',
          filename: 'library.json',
          category: 'community',
          url: `${base}/hueforge/library.json`,
          sha256,
          filament_count: count,
        },
      ],
    };
    res.type('application/json').send(JSON.stringify(manifest, null, 2));
  } catch (error) {
    logMsg('ERROR', 'Failed to build HueForge manifest', error);
    res.status(500).json({ error: 'Failed to build HueForge manifest' });
  }
});

app.use((req, res, next) => {
  if (req.path === '/sw.js') {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
  }
  next();
});

// Serve static files from the React frontend app in production
const distPath = path.join(__dirname, 'frontend', 'dist');
if (fs.existsSync(distPath)) {
  app.use(express.static(distPath));
  app.get('*', (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// Start Server
initDb().then(() => {
  logMsg('INFO', 'Database initialized successfully');
  const server = app.listen(PORT, () => {
    logMsg('INFO', `SpoolKeep Backend running on port ${PORT}`);
  });
  // Spoolman event websocket (ws://host:port/api/v1/spool) — required by
  // Moonraker's [spoolman] component for usage tracking.
  spoolmanApi.attachSpoolmanWebSocket(server);
  // Watch for RFID cards the printer has loaded that no spool claims. The
  // Printer page already reports these when it is open; this catches them
  // when it is not. UNBOUND_CARD_WATCH_SECONDS=0 turns it off.
  const watchSeconds = process.env.UNBOUND_CARD_WATCH_SECONDS === undefined
    ? 60
    : parseInt(process.env.UNBOUND_CARD_WATCH_SECONDS, 10);
  if (Number.isFinite(watchSeconds) && watchSeconds > 0) {
    printerLink.startUnboundCardWatch({ intervalMs: watchSeconds * 1000 });
  }
}).catch(err => {
  logMsg('ERROR', 'Database initialization error', err);
});
