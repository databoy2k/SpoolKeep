// ---------------------------------------------------------------------------
// Colour maths for matching, naming, and blending filament colours.
//
// Matching runs in the OKLab perceptual space rather than raw sRGB. Straight
// RGB Euclidean distance over-weights green and treats near-black colours as
// far apart, which is why "obvious" spool matches were being missed. OKLab is
// perceptually uniform, so equal numeric distances look like equal colour
// differences to the eye — the whole point of an auto-matcher.
// ---------------------------------------------------------------------------

// Named reference swatches. Used to give an unmatched colour a human name by
// finding the perceptually nearest entry (not an exact hash lookup, so any
// arbitrary hex resolves to something sensible).
const NAMED_COLOURS = {
  '#1e272e': 'Black', '#f5f6fa': 'White', '#718093': 'Grey',
  '#dcdde1': 'Silver', '#f5cd79': 'Gold', '#cd7f32': 'Bronze', '#b87333': 'Copper',
  '#e84118': 'Red', '#0097e6': 'Blue', '#44bd32': 'Green', '#e1b12c': 'Yellow',
  '#e67e22': 'Orange', '#9b59b6': 'Purple', '#fd79a8': 'Pink', '#8d6e63': 'Brown',
  '#dff9fb': 'Clear', '#2ecc71': 'Neon Green',
  '#f1c40f': 'Neon Yellow', '#00a8ff': 'Teal', '#9c88ff': 'Cyan', '#e056fd': 'Magenta',
  '#55efc4': 'Olive'
};

// Pure OKLab Euclidean over-weights the L (lightness) axis at the dark end, so
// pure black and a near-black spool read as "far apart" and black stops
// matching black. Down-weighting L compresses that without flattening the
// chroma discrimination that makes the match useful.
const LIGHTNESS_WEIGHT = 0.65;

// Perceptual thresholds (weighted OKLab ΔE). A just-noticeable difference sits
// near 0.02; two clearly different colours are ~0.2+. Tuned so near-black spools
// still match black while distinct hues (e.g. purple vs blue) are rejected.
export const OKLAB_MATCH_TOLERANCE = 0.18;   // accept an auto-match below this
export const OKLAB_MISMATCH_WARN = 0.12;     // flag a chosen spool above this

// Coerce anything vaguely hex-shaped into a canonical `#rrggbb` (lowercase),
// or return null if it can't be salvaged. Handles: missing '#', `#rgb`
// shorthand, and 8-digit `#rrggbbaa` (alpha is dropped — slicers and RFID tags
// both emit it and it has no meaning for a solid filament swatch).
export const normalizeHex = (input) => {
  if (typeof input !== 'string') return null;
  let h = input.trim().toLowerCase();
  if (!h) return null;
  if (h[0] !== '#') h = '#' + h;
  if (/^#[0-9a-f]{8}$/.test(h)) h = h.slice(0, 7);            // strip alpha
  if (/^#[0-9a-f]{3}$/.test(h)) {                            // expand shorthand
    h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
  }
  return /^#[0-9a-f]{6}$/.test(h) ? h : null;
};

// Parse to 0..255 channels, or null when the input isn't a usable colour.
export const hexToRgb = (hex) => {
  const h = normalizeHex(hex);
  if (!h) return null;
  return {
    r: parseInt(h.slice(1, 3), 16),
    g: parseInt(h.slice(3, 5), 16),
    b: parseInt(h.slice(5, 7), 16),
  };
};

// sRGB companding (0..1 domain).
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const linearToSrgb = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055);

// Linear sRGB → OKLab. Matrices from Björn Ottosson's OKLab definition.
const linearRgbToOklab = (r, g, b) => {
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(l), m_ = Math.cbrt(m), s_ = Math.cbrt(s);
  return {
    L: 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    a: 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    b: 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_,
  };
};

const hexToOklab = (hex) => {
  const rgb = hexToRgb(hex);
  if (!rgb) return null;
  return linearRgbToOklab(
    srgbToLinear(rgb.r / 255),
    srgbToLinear(rgb.g / 255),
    srgbToLinear(rgb.b / 255),
  );
};

// Perceptual distance (OKLab ΔE) between two colours. Returns Infinity if
// either side is unparseable, so a bad value never wins a "closest" contest.
export const colourDistance = (hex1, hex2) => {
  const a = hexToOklab(hex1);
  const b = hexToOklab(hex2);
  if (!a || !b) return Infinity;
  return Math.sqrt(
    (LIGHTNESS_WEIGHT * (a.L - b.L)) ** 2 + (a.a - b.a) ** 2 + (a.b - b.b) ** 2,
  );
};

// Gamma-correct weighted blend of N colours. Mixing must happen in linear
// light — averaging sRGB bytes directly darkens and muddies the result. Used
// for previewing multi-filament / gradient recipes. Weights default to an even
// split and are normalized; unparseable colours are skipped.
export const blendHex = (hexes, weights) => {
  const parsed = (hexes || []).map(hexToRgb);
  const valid = parsed.filter(Boolean);
  if (!valid.length) return '#888888';
  const w = (weights && weights.length === parsed.length)
    ? weights
    : parsed.map(() => 1);
  let total = 0, lr = 0, lg = 0, lb = 0;
  parsed.forEach((rgb, i) => {
    if (!rgb) return;
    const wt = w[i] || 0;
    total += wt;
    lr += srgbToLinear(rgb.r / 255) * wt;
    lg += srgbToLinear(rgb.g / 255) * wt;
    lb += srgbToLinear(rgb.b / 255) * wt;
  });
  if (total <= 0) return '#888888';
  const enc = (v) => Math.round(Math.max(0, Math.min(1, linearToSrgb(v / total))) * 255)
    .toString(16).padStart(2, '0');
  return `#${enc(lr)}${enc(lg)}${enc(lb)}`;
};

// Sample `count` colours along a palette, blending each pair in linear light.
// A bare CSS linear-gradient interpolates its midpoints in sRGB, which darkens
// and greys the transition; feeding these pre-blended stops back into a gradient
// reproduces the true pigment blend between filaments (the HueForge premise).
// Returns [] for no input, or the single colour for a one-filament palette.
export const blendSamples = (hexes, count = 12) => {
  const clean = (hexes || []).map(normalizeHex).filter(Boolean);
  if (clean.length <= 1) return clean;
  const segments = clean.length - 1;
  const out = [];
  for (let i = 0; i < count; i++) {
    const pos = (i / (count - 1)) * segments;        // 0 .. segments
    const seg = Math.min(Math.floor(pos), segments - 1);
    const t = pos - seg;                             // 0 .. 1 within the segment
    out.push(blendHex([clean[seg], clean[seg + 1]], [1 - t, t]));
  }
  return out;
};

// Human-readable name for an arbitrary colour: perceptually nearest reference
// swatch. Falls back to 'Generic' only when the input can't be parsed at all.
export const getColorNameFromHex = (hex) => {
  const target = normalizeHex(hex);
  if (!target) return 'Generic';
  let best = 'Generic';
  let min = Infinity;
  for (const [swatch, name] of Object.entries(NAMED_COLOURS)) {
    const d = colourDistance(target, swatch);
    if (d < min) { min = d; best = name; }
  }
  return best;
};

// Color conversion helpers (HEX <-> HSL) for custom color picker
export const hexToHsl = (hex) => {
  const rgb = hexToRgb(hex);
  if (!rgb) return { h: 148, s: 38, l: 32 }; // default to #337150 HSL
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) {
      h = (g - b) / d + (g < b ? 6 : 0);
    } else if (max === g) {
      h = (b - r) / d + 2;
    } else if (max === b) {
      h = (r - g) / d + 4;
    }
    h /= 6;
  }

  return {
    h: Math.round(h * 360),
    s: Math.round(s * 100),
    l: Math.round(l * 100)
  };
};

export const hslToHex = (h, s, l) => {
  s /= 100;
  l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs((h / 60) % 2 - 1));
  const m = l - c / 2;
  let r, g, b;

  if (h < 60) {
    r = c; g = x; b = 0;
  } else if (h < 120) {
    r = x; g = c; b = 0;
  } else if (h < 180) {
    r = 0; g = c; b = x;
  } else if (h < 240) {
    r = 0; g = x; b = c;
  } else if (h < 300) {
    r = x; g = 0; b = c;
  } else {
    r = c; g = 0; b = x;
  }

  const rHex = Math.round((r + m) * 255).toString(16).padStart(2, '0');
  const gHex = Math.round((g + m) * 255).toString(16).padStart(2, '0');
  const bHex = Math.round((b + m) * 255).toString(16).padStart(2, '0');

  return `#${rHex}${gHex}${bHex}`.toLowerCase();
};

export const getColourFamily = (hex) => {
  const { h, s, l } = hexToHsl(hex);
  if (l < 12) return 'Black';
  if (l > 85 && s < 20) return 'White';
  if (s < 18) return 'Grey';
  if (h >= 15 && h < 50 && l >= 15 && l < 60 && (l < 30 || s < 60)) return 'Brown';
  if (l < 15) return 'Dark';
  if (h < 15 || h >= 345) return 'Red';
  if (h < 50) return 'Orange';
  if (h < 70) return 'Yellow';
  if (h < 160) return 'Green';
  if (h < 250) return 'Blue';
  return 'Violet';
};
