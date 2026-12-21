import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import * as simpleIcons from "simple-icons";
import subsetFont from "subset-font";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(__dirname, "config.json");
const DATA_PATH = path.join(__dirname, "data", "github.json");
const CARDS_DIR = path.join(__dirname, "cards");
const README_PATH = path.join(ROOT, "README.md");

// ---------------------------------------------------------------------------
// Helpers: XML escaping, hashing, color math, wrapping
// ---------------------------------------------------------------------------
function esc(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function shortHash(text) {
  return crypto.createHash("sha1").update(text).digest("hex").slice(0, 7);
}

function seededRandom(seedStr) {
  let h = crypto.createHash("sha256").update(seedStr).digest().readUInt32LE(0);
  return () => {
    h ^= h << 13;
    h ^= h >>> 17;
    h ^= h << 5;
    return ((h >>> 0) % 10000) / 10000;
  };
}

function hexToRgb(hex) {
  const clean = hex.replace("#", "");
  const full = clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean;
  const n = parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return (
    "#" +
    [clamp(r), clamp(g), clamp(b)]
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

function lerpColor(hexA, hexB, t) {
  const [r1, g1, b1] = hexToRgb(hexA);
  const [r2, g2, b2] = hexToRgb(hexB);
  return rgbToHex(r1 + (r2 - r1) * t, g1 + (g2 - g1) * t, b1 + (b2 - b1) * t);
}

function buildSevenShades(squares) {
  // 7 shades from level 0 (empty background) through rich accent highlights.
  // squares has 5 stops: [0]=empty, [1], [2], [3], [4]
  return [
    squares[0],
    lerpColor(squares[0], squares[1], 0.6),
    squares[1],
    squares[2],
    lerpColor(squares[2], squares[3], 0.55),
    squares[3],
    squares[4],
  ];
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function fmtShortDate(iso) {
  const d = new Date(iso + "T00:00:00Z");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

function fmtMonthYear(iso) {
  const d = new Date(iso + "T00:00:00Z");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${months[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

function wrapText(text, maxChars, maxLines = 3) {
  const words = String(text || "").split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    if (!current) {
      current = word;
    } else if (current.length + 1 + word.length <= maxChars) {
      current += " " + word;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) break;
    }
  }
  const used = lines.join(" ").split(/\s+/).filter(Boolean).length;
  const remaining = words.slice(used).join(" ");
  if (remaining) {
    if (remaining.length > maxChars) {
      lines.push(remaining.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…");
    } else {
      lines.push(remaining);
    }
  }
  return lines.slice(0, maxLines);
}

function truncate(text, maxChars) {
  const s = String(text || "");
  if (s.length <= maxChars) return s;
  return s.slice(0, Math.max(0, maxChars - 1)).trimEnd() + "…";
}

function allocatePercentages(items, totalSquares = 100) {
  const sum = items.reduce((acc, it) => acc + it.size, 0);
  if (sum <= 0) return [];
  const raw = items.map((it) => ({
    ...it,
    exact: (it.size / sum) * totalSquares,
  }));
  const floored = raw.map((it) => ({
    ...it,
    pct: Math.floor(it.exact),
    rem: it.exact - Math.floor(it.exact),
  }));
  let left = totalSquares - floored.reduce((acc, it) => acc + it.pct, 0);
  const byRem = [...floored].sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < left; i++) {
    byRem[i % byRem.length].pct += 1;
  }
  return floored.filter((it) => it.pct > 0);
}

// ---------------------------------------------------------------------------
// Fonts: Load JetBrains Mono from @fontsource/jetbrains-mono & subset per card
// ---------------------------------------------------------------------------
const FONT_DIR = path.join(ROOT, "node_modules", "@fontsource", "jetbrains-mono", "files");
let fontCache = null;

async function loadFontBuffers() {
  if (fontCache) return fontCache;
  const files = await fs.readdir(FONT_DIR);
  const find = (weight) => {
    const match =
      files.find((f) => f === `jetbrains-mono-latin-${weight}-normal.woff2`) ||
      files.find((f) => f.includes(`latin-${weight}-normal`) && f.endsWith(".woff2"));
    if (!match) {
      throw new Error(`Could not find JetBrains Mono ${weight} woff2 in ${FONT_DIR}`);
    }
    return path.join(FONT_DIR, match);
  };
  const [regular, bold] = await Promise.all([
    fs.readFile(find(400)),
    fs.readFile(find(700)),
  ]);
  fontCache = { regular, bold };
  return fontCache;
}

const subsetMemo = new Map();

async function buildFontFaceCSS(regularText, boldText = "") {
  const { regular, bold } = await loadFontBuffers();
  const uniq = (str) =>
    [...new Set((str + " ").split(""))]
      .sort()
      .join("");

  const regChars = uniq(regularText);
  const boldChars = boldText ? uniq(boldText) : "";

  const getDataUri = async (buf, chars, weight) => {
    const key = `${weight}:${chars}`;
    if (subsetMemo.has(key)) return subsetMemo.get(key);
    const out = await subsetFont(buf, chars, { targetFormat: "woff2" });
    const uri = `data:font/woff2;base64,${Buffer.from(out).toString("base64")}`;
    subsetMemo.set(key, uri);
    return uri;
  };

  const parts = [];
  const regUri = await getDataUri(regular, regChars, 400);
  parts.push(
    `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 400; font-display: block; src: url('${regUri}') format('woff2'); }`
  );
  if (boldChars) {
    const boldUri = await getDataUri(bold, boldChars, 700);
    parts.push(
      `@font-face { font-family: 'JetBrains Mono'; font-style: normal; font-weight: 700; font-display: block; src: url('${boldUri}') format('woff2'); }`
    );
  }
  return parts.join("\n      ");
}

// ---------------------------------------------------------------------------
// Icons: simple-icons lookup + clean line-icon fallbacks
// ---------------------------------------------------------------------------
const iconLookup = new Map();
for (const value of Object.values(simpleIcons)) {
  if (value && typeof value === "object" && value.slug && value.path) {
    iconLookup.set(value.slug.toLowerCase(), value.path);
  }
}

const FALLBACK_LINE_ICONS = {
  powerbi: `<rect x="4" y="13" width="4" height="7" rx="0.8"/><rect x="10" y="9" width="4" height="11" rx="0.8"/><rect x="16" y="4" width="4" height="16" rx="0.8"/>`,
  linkedin: `<rect x="3" y="3" width="18" height="18" rx="3"/><line x1="8" y1="10.5" x2="8" y2="16.5"/><circle cx="8" cy="7.5" r="0.6" fill="currentColor"/><path d="M12 16.5v-3.5a2 2 0 0 1 4 0v3.5"/>`,
  instagram: `<rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.2" cy="6.8" r="0.9" fill="currentColor"/>`,
  email: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>`,
  gmail: `<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>`,
  sql: `<ellipse cx="12" cy="6" rx="7.5" ry="3"/><path d="M4.5 6v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3V6"/><path d="M4.5 12v6c0 1.66 3.36 3 7.5 3s7.5-1.34 7.5-3v-6"/>`,
  default: `<rect x="4" y="4" width="7" height="7" rx="1"/><rect x="13" y="4" width="7" height="7" rx="1"/><rect x="4" y="13" width="7" height="7" rx="1"/><rect x="13" y="13" width="7" height="7" rx="1"/>`,
};

function renderIcon(slug, x, y, size, color) {
  const key = String(slug || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const siPath = iconLookup.get(key);
  const scale = (size / 24).toFixed(4);
  if (siPath) {
    return `<g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale})"><path d="${siPath}" fill="${color}"/></g>`;
  }
  const fallback = FALLBACK_LINE_ICONS[key] || FALLBACK_LINE_ICONS.default;
  return `<g transform="translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale})" fill="none" stroke="${color}" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${fallback}</g>`;
}

// ---------------------------------------------------------------------------
// 5x7 Pixel Font (supports A-Z, a-z, 0-9, space, punctuation)
// ---------------------------------------------------------------------------
const PIXEL_FONT_5X7 = {
  a: ["00000", "00000", "01110", "00001", "01111", "10001", "01111"],
  b: ["10000", "10000", "11110", "10001", "10001", "10001", "11110"],
  c: ["00000", "00000", "01111", "10000", "10000", "10000", "01111"],
  d: ["00001", "00001", "01111", "10001", "10001", "10001", "01111"],
  e: ["00000", "00000", "01110", "10001", "11111", "10000", "01110"],
  f: ["00110", "01001", "01000", "11110", "01000", "01000", "01000"],
  g: ["00000", "01111", "10001", "10001", "01111", "00001", "01110"],
  h: ["10000", "10000", "11110", "10001", "10001", "10001", "10001"],
  i: ["00100", "00000", "01100", "00100", "00100", "00100", "01110"],
  j: ["00010", "00000", "00110", "00010", "00010", "10010", "01100"],
  k: ["10000", "10000", "10010", "10100", "11000", "10100", "10010"],
  l: ["01100", "00100", "00100", "00100", "00100", "00100", "01110"],
  m: ["00000", "00000", "11010", "10101", "10101", "10101", "10101"],
  n: ["00000", "00000", "11110", "10001", "10001", "10001", "10001"],
  o: ["00000", "00000", "01110", "10001", "10001", "10001", "01110"],
  p: ["00000", "11110", "10001", "10001", "11110", "10000", "10000"],
  q: ["00000", "01111", "10001", "10001", "01111", "00001", "00001"],
  r: ["00000", "00000", "10110", "11001", "10000", "10000", "10000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  t: ["01000", "01000", "11110", "01000", "01000", "01001", "00110"],
  u: ["00000", "00000", "10001", "10001", "10001", "10011", "01101"],
  v: ["00000", "00000", "10001", "10001", "10001", "01010", "00100"],
  w: ["00000", "00000", "10001", "10001", "10101", "10101", "01010"],
  x: ["00000", "00000", "10001", "01010", "00100", "01010", "10001"],
  y: ["00000", "10001", "10001", "01111", "00001", "10001", "01110"],
  z: ["00000", "00000", "11111", "00010", "00100", "01000", "11111"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
  D: ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "_": ["00000", "00000", "00000", "00000", "00000", "00000", "11111"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  " ": ["000", "000", "000", "000", "000", "000", "000"],
};

function rasterizePixelText(text) {
  const chars = [...text];
  const rows = Array.from({ length: 7 }, () => []);
  chars.forEach((ch, idx) => {
    const glyph = PIXEL_FONT_5X7[ch] || PIXEL_FONT_5X7[ch.toUpperCase()] || PIXEL_FONT_5X7[" "];
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < glyph[r].length; c++) {
        rows[r].push(glyph[r][c] === "1" ? 1 : 0);
      }
      if (idx < chars.length - 1) rows[r].push(0);
    }
  });
  return { rows, cols: rows[0].length, height: 7 };
}

// ---------------------------------------------------------------------------
// Photo -> 40x40 mosaic matrix (auto background detection + shade ramp)
// ---------------------------------------------------------------------------
async function readPhotoMosaic(photoPath, gridSize = 40) {
  const { data, info } = await sharp(photoPath)
    .resize(gridSize, gridSize, { fit: "cover", position: "center" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const lum = [];
  for (let i = 0; i < gridSize * gridSize; i++) {
    const r = data[i * info.channels];
    const g = data[i * info.channels + 1];
    const b = data[i * info.channels + 2];
    const a = data[i * info.channels + 3] / 255;
    lum.push(a < 0.15 ? -1 : 0.2126 * r + 0.7152 * g + 0.0722 * b);
  }

  // Estimate plain background luminance from the 4 corners and outer rim median.
  const rim = [];
  for (let y = 0; y < gridSize; y++) {
    for (let x = 0; x < gridSize; x++) {
      if (x === 0 || y === 0 || x === gridSize - 1 || y === gridSize - 1) {
        const v = lum[y * gridSize + x];
        if (v >= 0) rim.push(v);
      }
    }
  }
  rim.sort((a, b) => a - b);
  const bgLum = rim.length ? rim[Math.floor(rim.length / 2)] : 0;

  // Keep foreground contrast values.
  const fgValues = lum.filter((v) => v >= 0 && Math.abs(v - bgLum) > 20);
  const minFg = fgValues.length ? Math.min(...fgValues) : 0;
  const maxFg = fgValues.length ? Math.max(...fgValues) : 255;
  const span = Math.max(1, maxFg - minFg);

  // Store normalized intensity: 0 = empty background, 1..6 = shade levels.
  const matrix = [];
  for (let y = 0; y < gridSize; y++) {
    const row = [];
    for (let x = 0; x < gridSize; x++) {
      const v = lum[y * gridSize + x];
      if (v < 0 || Math.abs(v - bgLum) <= 20) {
        row.push(0);
      } else {
        // Normalize foreground distance so portraits & high-contrast logos read crisply.
        const norm = Math.max(0, Math.min(1, (v - minFg) / span));
        // Slight gamma lift makes thin badge strokes and facial midtones pop cleanly at 40x40.
        const lifted = Math.pow(norm, 0.72);
        const shade = bgLum < 128
          ? 1 + Math.round(lifted * 5) // brighter pixel on dark bg -> higher index
          : 1 + Math.round((1 - lifted) * 5); // darker pixel on light bg -> higher index
        row.push(Math.max(1, Math.min(6, shade)));
      }
    }
    matrix.push(row);
  }
  return matrix;
}

// ---------------------------------------------------------------------------
// Data loading (real fetched JSON or clearly-labeled sample data)
// ---------------------------------------------------------------------------
function buildSampleData(config) {
  const rand = seededRandom(`sample:${config.username}`);
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  // Build 53 weeks ending this Saturday (or today).
  const end = new Date(today);
  const start = new Date(end);
  start.setUTCDate(end.getUTCDate() - 364);
  // Align start back to Sunday.
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());

  const weeks = [];
  let cursor = new Date(start);
  let total = 0;
  let dayIdx = 0;
  while (cursor <= end) {
    const week = [];
    for (let dow = 0; dow < 7; dow++) {
      if (cursor > end) break;
      const inBurst1 = dayIdx >= 110 && dayIdx <= 128;
      const inBurst2 = dayIdx >= 352;
      let count = 0;
      const r = rand();
      if (inBurst1 || inBurst2) {
        count = 1 + Math.floor(r * 7);
      } else if (r > 0.52) {
        count = Math.floor((r - 0.5) * 14);
      }
      total += count;
      week.push({
        date: cursor.toISOString().slice(0, 10),
        weekday: dow,
        count,
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      dayIdx++;
    }
    weeks.push(week);
  }

  return {
    isSample: true,
    username: config.username,
    stats: {
      commits: 412,
      prs: 18,
      issues: 9,
      stars: 24,
      repos: 10,
      followers: 12,
    },
    contributions: {
      total,
      weeks,
      dayCount: dayIdx,
    },
    languages: [
      { name: "Python", size: 48400, color: "#3572A5" },
      { name: "Kotlin", size: 32900, color: "#A97BFF" },
      { name: "TypeScript", size: 21200, color: "#3178C6" },
      { name: "Jupyter", size: 8300, color: "#DA5B0B" },
      { name: "SQL", size: 4100, color: "#E38C00" },
    ],
  };
}

async function loadData(config) {
  try {
    const raw = await fs.readFile(DATA_PATH, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed?.stats && parsed?.contributions?.weeks) {
      return { ...parsed, isSample: false };
    }
  } catch {
    // Missing or unreadable file -> fall back to sample data.
  }
  return buildSampleData(config);
}

function computeStreaks(weeks) {
  const days = weeks.flat();
  if (!days.length) {
    return {
      total: 0,
      current: { count: 0, start: null, end: null },
      longest: { count: 0, start: null, end: null },
      longestDates: new Set(),
      rangeLabel: "",
    };
  }

  let longest = { count: 0, start: null, end: null, dates: [] };
  let run = [];
  for (const d of days) {
    if (d.count > 0) {
      run.push(d.date);
      if (run.length > longest.count) {
        longest = { count: run.length, start: run[0], end: run[run.length - 1], dates: [...run] };
      }
    } else {
      run = [];
    }
  }

  // Current streak: walk backwards from end; allow today with 0 if yesterday > 0.
  let idx = days.length - 1;
  if (days[idx].count === 0 && idx > 0 && days[idx - 1].count > 0) {
    idx -= 1;
  }
  const curDates = [];
  while (idx >= 0 && days[idx].count > 0) {
    curDates.unshift(days[idx].date);
    idx -= 1;
  }

  const total = days.reduce((a, d) => a + d.count, 0);
  return {
    total,
    current: {
      count: curDates.length,
      start: curDates[0] || null,
      end: curDates[curDates.length - 1] || null,
    },
    longest: {
      count: longest.count,
      start: longest.start,
      end: longest.end,
    },
    longestDates: new Set(longest.dates),
    longestOrder: longest.dates,
    rangeLabel: `${fmtMonthYear(days[0].date)} - ${fmtMonthYear(days[days.length - 1].date)}`,
  };
}

function contributionLevel(count, maxCount) {
  if (!count || count <= 0) return 0;
  if (maxCount <= 1) return 4;
  const ratio = count / maxCount;
  if (ratio <= 0.25) return 1;
  if (ratio <= 0.5) return 2;
  if (ratio <= 0.78) return 3;
  return 4;
}

// ---------------------------------------------------------------------------
// SVG Shell Wrapper
// ---------------------------------------------------------------------------
async function wrapSvg({
  width,
  height,
  title,
  desc,
  palette,
  css,
  defs = "",
  body,
  regularText = "",
  boldText = "",
  radius = 16,
}) {
  const fontCSS = await buildFontFaceCSS(regularText, boldText);
  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title)}">
  <title>${esc(title)}</title>
  <desc>${esc(desc)}</desc>
  <defs>
    <style>
      ${fontCSS}
      .mono { font-family: 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
      ${css}
      @media (prefers-reduced-motion: reduce) {
        *, *::before, *::after {
          animation: none !important;
          transition: none !important;
        }
      }
    </style>
    ${defs}
  </defs>
  <rect x="0.75" y="0.75" width="${width - 1.5}" height="${height - 1.5}" rx="${radius}" fill="${palette.card}" stroke="${palette.border}" stroke-width="1.5"/>
  ${body}
</svg>
`;
}

function sampleBadge(x, y, palette, isSample) {
  if (!isSample) return { svg: "", text: "" };
  const label = "SAMPLE DATA";
  const w = 96;
  const h = 22;
  return {
    text: label,
    svg: `<g transform="translate(${x}, ${y})">
      <rect width="${w}" height="${h}" rx="4" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1"/>
      <rect x="7" y="7" width="8" height="8" rx="1.5" fill="${palette.squares[3]}"/>
      <text x="20" y="14.5" class="mono" font-size="9.5" font-weight="700" fill="${palette.secondary}" letter-spacing="0.4">${label}</text>
    </g>`,
  };
}

// ---------------------------------------------------------------------------
// Card 1: Header (1280x420)
// ---------------------------------------------------------------------------
async function renderHeaderCard(config, palette, mode, mosaicMatrix) {
  const W = 1280;
  const H = 420;
  const shades = buildSevenShades(palette.squares);
  // Flip foreground shade mapping between light and dark mode so the photo always reads crisply.
  const shadeFor = (v) => {
    if (v === 0) return shades[0];
    // For both modes, shades[1..6] progress from subtle (close to empty) to
    // highest-contrast accent (deepest red in light mode, brightest coral in dark mode).
    return shades[Math.max(1, Math.min(6, v))];
  };

  // Left: 40x40 mosaic
  const gridN = mosaicMatrix.length;
  const mSize = 6.5;
  const mGap = 2.0;
  const mPitch = mSize + mGap;
  const mTotal = gridN * mPitch - mGap;
  const mx0 = 44;
  const my0 = (H - mTotal) / 2;

  const mosaicRects = [];
  for (let y = 0; y < gridN; y++) {
    for (let x = 0; x < gridN; x++) {
      const v = mosaicMatrix[y][x];
      const fill = shadeFor(v);
      const cx = (mx0 + x * mPitch).toFixed(1);
      const cy = (my0 + y * mPitch).toFixed(1);
      if (v === 0) {
        mosaicRects.push(
          `<rect x="${cx}" y="${cy}" width="${mSize}" height="${mSize}" rx="1.6" fill="${fill}" opacity="0.55"/>`
        );
      } else {
        const wave = Math.floor((x + y) / 10); // 0..7 stagger bands keeps CSS tiny
        mosaicRects.push(
          `<rect class="px-b${wave}" x="${cx}" y="${cy}" width="${mSize}" height="${mSize}" rx="1.6" fill="${fill}"/>`
        );
      }
    }
  }

  // Right: 5x7 pixel font name on a contribution-style square grid
  const bitmap = rasterizePixelText(config.name);
  const padCols = 2;
  const padRows = 2;
  const cols = bitmap.cols + padCols * 2;
  const rows = bitmap.height + padRows * 2;
  const areaX = 434;
  const areaW = 796;
  const maxPitchW = areaW / cols;
  const pitch = Math.min(18, Math.max(10, Math.floor(maxPitchW * 2) / 2));
  const gap = Math.max(2.5, Math.round(pitch * 0.22 * 2) / 2);
  const sq = pitch - gap;
  const gridW = cols * pitch - gap;
  const gridH = rows * pitch - gap;
  const gx0 = areaX;
  const gy0 = 96;

  const rand = seededRandom(`header:${config.name}:${mode}`);
  const bgCells = [];
  const litCells = [];
  const clipCells = [];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const rx = (gx0 + c * pitch).toFixed(1);
      const ry = (gy0 + r * pitch).toFixed(1);
      const rr = rand();
      const lvl = rr < 0.50 ? 0 : rr < 0.80 ? 1 : rr < 0.94 ? 2 : 3;
      const bgOp = lvl === 0 ? 0.65 : lvl === 1 ? 0.55 : lvl === 2 ? 0.38 : 0.25;
      bgCells.push(
        `<rect x="${rx}" y="${ry}" width="${sq.toFixed(1)}" height="${sq.toFixed(1)}" rx="2.5" fill="${palette.squares[lvl]}" opacity="${bgOp}"/>`
      );
      const tr = r - padRows;
      const tc = c - padCols;
      if (tr >= 0 && tr < bitmap.height && tc >= 0 && tc < bitmap.cols && bitmap.rows[tr][tc] === 1) {
        const band = Math.min(15, Math.floor((tc / Math.max(1, bitmap.cols)) * 16));
        litCells.push(
          `<rect class="nm nm-${band}" x="${rx}" y="${ry}" width="${sq.toFixed(1)}" height="${sq.toFixed(1)}" rx="2.5" fill="${palette.squares[4]}"/>`
        );
        clipCells.push(
          `<rect x="${rx}" y="${ry}" width="${sq.toFixed(1)}" height="${sq.toFixed(1)}" rx="2.5"/>`
        );
      }
    }
  }

  // Subtle decorative divider between portrait & text panel
  const dividerX = 408;

  // CSS animations (12s loop; finished state from 24% -> 88%, resting state = finished!)
  const bandCSS = Array.from({ length: 8 }, (_, i) => {
    const start = (i * 1.4).toFixed(2);
    const done = (start * 1 + 4.5).toFixed(2);
    return `
      .px-b${i} { opacity: 1; animation: hdr-pop-${i} 12s ease-in-out infinite; }
      @keyframes hdr-pop-${i} {
        0% { opacity: 0.12; }
        ${start}% { opacity: 0.12; }
        ${done}% { opacity: 1; }
        88% { opacity: 1; }
        96% { opacity: 0.12; }
        100% { opacity: 0.12; }
      }`;
  }).join("");

  const nmCSS = Array.from({ length: 16 }, (_, i) => {
    const s = (2 + i * 1.1).toFixed(2);
    const e = (Number(s) + 3.2).toFixed(2);
    return `
      .nm-${i} { opacity: 1; animation: nm-lit-${i} 12s ease-out infinite; }
      @keyframes nm-lit-${i} {
        0%, ${s}% { opacity: 0; }
        ${e}%, 88% { opacity: 1; }
        96%, 100% { opacity: 0; }
      }`;
  }).join("");

  const sweepColor = mode === "dark" ? "#FFFFFF" : "#FFF8F5";
  const sweepOpacity = mode === "dark" ? "0.55" : "0.72";
  const sweepW = Math.round(gridW * 0.24);
  const sweepId = `hdr-sweep-${mode}`;
  const clipId = `hdr-name-clip-${mode}`;

  const eyebrow = `$ whoami  //  @${config.username}`;
  const roleText = config.role;
  const locText = config.location;
  const roleY = gy0 + gridH + 54;
  const locY = roleY + 34;

  const css = `
    ${bandCSS}
    ${nmCSS}
    .sweep-bar { opacity: 0; animation: hdr-sweep 12s ease-in-out infinite; }
    @keyframes hdr-sweep {
      0%, 24% { transform: translateX(0); opacity: 0; }
      28% { opacity: 1; }
      52% { transform: translateX(${Math.round(gridW + sweepW + 120)}px); opacity: 1; }
      56%, 100% { transform: translateX(${Math.round(gridW + sweepW + 120)}px); opacity: 0; }
    }
    .hdr-meta { animation: hdr-fade 12s ease-out infinite; }
    @keyframes hdr-fade {
      0%, 10% { opacity: 0; transform: translateY(6px); }
      22%, 88% { opacity: 1; transform: translateY(0); }
      96%, 100% { opacity: 0; transform: translateY(0); }
    }
  `;

  const defs = `
    <clipPath id="${clipId}">
      ${clipCells.join("")}
    </clipPath>
    <linearGradient id="${sweepId}" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="${sweepColor}" stop-opacity="0"/>
      <stop offset="50%" stop-color="${sweepColor}" stop-opacity="${sweepOpacity}"/>
      <stop offset="100%" stop-color="${sweepColor}" stop-opacity="0"/>
    </linearGradient>
  `;

  const body = `
    <!-- Portrait frame backdrop -->
    <rect x="${mx0 - 10}" y="${my0 - 10}" width="${(mTotal + 20).toFixed(1)}" height="${(mTotal + 20).toFixed(1)}" rx="12" fill="none" stroke="${palette.border}" stroke-width="1.2"/>
    <g>${mosaicRects.join("")}</g>

    <!-- Subtle vertical rule -->
    <line x1="${dividerX}" y1="40" x2="${dividerX}" y2="${H - 40}" stroke="${palette.border}" stroke-width="1"/>

    <!-- Top command label -->
    <text x="${gx0}" y="66" class="mono" font-size="14" fill="${palette.secondary}">${esc(eyebrow)}</text>
    <rect x="${W - 60}" y="53" width="10" height="10" rx="2" fill="${palette.squares[4]}"/>
    <rect x="${W - 76}" y="53" width="10" height="10" rx="2" fill="${palette.squares[3]}"/>
    <rect x="${W - 92}" y="53" width="10" height="10" rx="2" fill="${palette.squares[2]}"/>

    <!-- Pixel name contribution grid -->
    <g>${bgCells.join("")}</g>
    <g>${litCells.join("")}</g>
    <g clip-path="url(#${clipId})">
      <rect class="sweep-bar" x="${gx0 - sweepW - 60}" y="${gy0 - 4}" width="${sweepW}" height="${(gridH + 8).toFixed(1)}" fill="url(#${sweepId})"/>
    </g>

    <!-- Role & Location -->
    <g class="hdr-meta">
      <text x="${gx0}" y="${roleY}" class="mono" font-size="24" font-weight="700" fill="${palette.text}">${esc(roleText)}</text>
      <g transform="translate(${gx0}, ${locY - 14})" fill="none" stroke="${palette.squares[4]}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M8 1.5C5.24 1.5 3 3.74 3 6.5c0 3.75 5 8.5 5 8.5s5-4.75 5-8.5c0-2.76-2.24-5-5-5z"/>
        <circle cx="8" cy="6.5" r="1.8"/>
      </g>
      <text x="${gx0 + 24}" y="${locY}" class="mono" font-size="15.5" fill="${palette.secondary}">${esc(locText)}</text>
    </g>
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${config.name} — ${config.role}`,
    desc: `Header card for ${config.name} (${config.username}), ${config.role} in ${config.location}.`,
    palette,
    css,
    defs,
    body,
    regularText: `${eyebrow}${locText}`,
    boldText: roleText,
  });
}

// ---------------------------------------------------------------------------
// Card 2: About (git log --graph panel, 1280 wide)
// ---------------------------------------------------------------------------
async function renderAboutCard(config, palette, mode) {
  const W = 1280;
  const entries = config.about || [];
  const rowH = 56;
  const topY = 88;
  const H = topY + entries.length * rowH + 34;
  const lineX = 58;
  const lineTop = topY + 12;
  const lineBottom = topY + (entries.length - 1) * rowH + 12;
  const lineLen = Math.max(0, lineBottom - lineTop);

  const regularChars = [];
  const boldChars = [];
  const cmd = "git log --graph --oneline --decorate";
  regularChars.push(cmd);
  boldChars.push("ABOUT", "(HEAD -> main)");

  const rowsSvg = entries.map((item, idx) => {
    const cy = topY + idx * rowH + 12;
    const hash = shortHash(`${item.message}|${item.date}|${config.username}`);
    const isHead = idx === 0;
    const badge = isHead ? "(HEAD -> main)" : "";
    const msg = item.message;
    const date = item.date;
    regularChars.push(hash, msg, date);
    if (isHead) boldChars.push(badge);

    // Highlight conventional commit prefix (e.g. "feat:")
    const prefixMatch = msg.match(/^([a-z]+:)\s*(.*)$/i);
    const msgX = isHead ? 320 : 184;
    const msgSvg = prefixMatch
      ? `<text x="${msgX}" y="${cy + 5}" class="mono" font-size="16"><tspan fill="${palette.squares[mode === "dark" ? 4 : 3]}" font-weight="700">${esc(prefixMatch[1])}</tspan><tspan dx="9" fill="${palette.text}">${esc(prefixMatch[2])}</tspan></text>`
      : `<text x="${msgX}" y="${cy + 5}" class="mono" font-size="16" fill="${palette.text}">${esc(msg)}</text>`;

    if (prefixMatch) boldChars.push(prefixMatch[1]);

    const nodeFill = isHead ? palette.squares[4] : palette.squares[Math.max(1, 3 - idx)];
    const headBadge = isHead
      ? `<rect x="184" y="${cy - 13}" width="122" height="24" rx="5" fill="${palette.squares[0]}" stroke="${palette.squares[3]}" stroke-width="1.2"/>
         <text x="245" y="${cy + 4}" class="mono" font-size="12" font-weight="700" fill="${palette.squares[mode === "dark" ? 4 : 3]}" text-anchor="middle">(HEAD -&gt; main)</text>`
      : "";

    return `
      <g class="commit-row commit-${idx}">
        <rect x="${lineX - 7}" y="${cy - 7}" width="14" height="14" rx="3" fill="${nodeFill}" stroke="${palette.card}" stroke-width="2"/>
        <text x="90" y="${cy + 5}" class="mono" font-size="15.5" fill="${palette.secondary}">${hash}</text>
        ${headBadge}
        ${msgSvg}
        <text x="${W - 44}" y="${cy + 5}" class="mono" font-size="14" fill="${palette.secondary}" text-anchor="end">${esc(date)}</text>
      </g>
    `;
  });

  const commitCSS = entries
    .map((_, idx) => {
      const s = (2 + idx * 4.2).toFixed(2);
      const e = (Number(s) + 4.0).toFixed(2);
      return `
        .commit-${idx} { opacity: 1; transform: translateX(0); animation: cm-in-${idx} 12s ease-out infinite; }
        @keyframes cm-in-${idx} {
          0%, ${s}% { opacity: 0; transform: translateX(-10px); }
          ${e}%, 88% { opacity: 1; transform: translateX(0); }
          96%, 100% { opacity: 0; transform: translateX(-6px); }
        }`;
    })
    .join("");

  const css = `
    .branch-line { stroke-dasharray: ${lineLen}; stroke-dashoffset: 0; animation: draw-line 12s ease-out infinite; }
    @keyframes draw-line {
      0%, 1% { stroke-dashoffset: ${lineLen}; }
      18%, 88% { stroke-dashoffset: 0; }
      96%, 100% { stroke-dashoffset: ${lineLen}; }
    }
    ${commitCSS}
  `;

  const body = `
    <!-- Top bar -->
    <rect x="44" y="34" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="66" y="45" class="mono" font-size="14" font-weight="700" fill="${palette.text}">ABOUT</text>
    <text x="128" y="45" class="mono" font-size="13.5" fill="${palette.secondary}">$ ${esc(cmd)}</text>
    <rect x="${W - 86}" y="35" width="10" height="10" rx="2" fill="${palette.squares[1]}"/>
    <rect x="${W - 70}" y="35" width="10" height="10" rx="2" fill="${palette.squares[2]}"/>
    <rect x="${W - 54}" y="35" width="10" height="10" rx="2" fill="${palette.squares[4]}"/>
    <line x1="40" y1="62" x2="${W - 40}" y2="62" stroke="${palette.border}" stroke-width="1"/>

    <!-- Vertical branch line -->
    <line class="branch-line" x1="${lineX}" y1="${lineTop}" x2="${lineX}" y2="${lineBottom}" stroke="${palette.squares[2]}" stroke-width="3" stroke-linecap="round"/>

    <!-- Commit rows -->
    ${rowsSvg.join("")}
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `About ${config.name} — git log`,
    desc: `Commit history describing what ${config.name} is building, learning, and shipping.`,
    palette,
    css,
    body,
    regularText: regularChars.join(""),
    boldText: boldChars.join(""),
  });
}

// ---------------------------------------------------------------------------
// Card 3: Stack (8 square tiles per row, 1280 wide)
// ---------------------------------------------------------------------------
async function renderStackCard(config, palette, mode) {
  const W = 1280;
  const items = (config.stack || []).slice(0, 16);
  const cols = 8;
  const rows = Math.ceil(items.length / cols);
  const padX = 40;
  const gap = 14;
  const tileW = (W - padX * 2 - gap * (cols - 1)) / cols;
  const tileH = 114;
  const startY = 82;
  const H = startY + rows * tileH + (rows - 1) * gap + 36;

  const regularChars = [`${items.length} tools`];
  const boldChars = ["STACK"];

  const tiles = items.map((tool, i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = padX + col * (tileW + gap);
    const y = startY + row * (tileH + gap);
    const cx = x + tileW / 2;
    const iconSize = 36;
    const iconColor = mode === "dark" ? palette.text : palette.text;
    const pipColor = palette.squares[1 + (i % 4)];
    const label = truncate(tool.name, 13);
    regularChars.push(label);

    return `
      <g class="tile tile-${i}" style="transform-origin: ${cx.toFixed(1)}px ${(y + tileH / 2).toFixed(1)}px;">
        <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${tileW.toFixed(1)}" height="${tileH}" rx="12" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1.2"/>
        <rect x="${(x + tileW - 16).toFixed(1)}" y="${(y + 10).toFixed(1)}" width="6" height="6" rx="1.2" fill="${pipColor}"/>
        ${renderIcon(tool.icon || tool.name, cx - iconSize / 2, y + 26, iconSize, iconColor)}
        <text x="${cx.toFixed(1)}" y="${(y + 88).toFixed(1)}" class="mono" font-size="12.5" fill="${palette.text}" text-anchor="middle">${esc(label)}</text>
      </g>
    `;
  });

  const tileCSS = items
    .map((_, i) => {
      const s = (1.5 + i * 1.15).toFixed(2);
      const mid = (Number(s) + 2.2).toFixed(2);
      const e = (Number(s) + 4.0).toFixed(2);
      return `
        .tile-${i} { opacity: 1; transform: scaleX(1); animation: tile-flip-${i} 12s ease-out infinite; }
        @keyframes tile-flip-${i} {
          0%, ${s}% { opacity: 0; transform: scaleX(0.05); }
          ${mid}% { opacity: 1; transform: scaleX(1.04); }
          ${e}%, 88% { opacity: 1; transform: scaleX(1); }
          96%, 100% { opacity: 0; transform: scaleX(0.2); }
        }`;
    })
    .join("");

  const body = `
    <rect x="44" y="34" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="66" y="45" class="mono" font-size="14" font-weight="700" fill="${palette.text}">STACK</text>
    <text x="${W - 44}" y="45" class="mono" font-size="13.5" fill="${palette.secondary}" text-anchor="end">${items.length} tools</text>
    <line x1="40" y1="62" x2="${W - 40}" y2="62" stroke="${palette.border}" stroke-width="1"/>
    ${tiles.join("")}
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${config.name} — Tech Stack`,
    desc: `Tools and technologies used by ${config.name}.`,
    palette,
    css: tileCSS,
    body,
    regularText: regularChars.join(""),
    boldText: boldChars.join(""),
  });
}

// ---------------------------------------------------------------------------
// Card 4: Stats (half width 630x360, log-scale stacked block towers)
// ---------------------------------------------------------------------------
async function renderStatsCard(config, data, palette, mode) {
  const W = 630;
  const H = 360;
  const metrics = [
    { label: "Commits", value: data.stats.commits },
    { label: "PRs", value: data.stats.prs },
    { label: "Issues", value: data.stats.issues },
    { label: "Stars", value: data.stats.stars },
    { label: "Repos", value: data.stats.repos },
  ];
  const maxVal = Math.max(10, ...metrics.map((m) => m.value));
  const maxBlocks = 10;
  const blockW = 58;
  const blockH = 14;
  const blockGap = 5;
  const colGap = 44;
  const totalW = metrics.length * blockW + (metrics.length - 1) * colGap;
  const startX = (W - totalW) / 2;
  const baseY = 294;

  const badge = sampleBadge(W - 134, 28, palette, data.isSample);
  const regularChars = [badge.text, `${fmtNum(data.stats.followers)} followers`];
  const boldChars = ["STATS"];

  const towers = [];
  const blockCSS = [];

  metrics.forEach((m, ci) => {
    const x = startX + ci * (blockW + colGap);
    const cx = x + blockW / 2;
    const count = m.value <= 0
      ? 0
      : Math.max(1, Math.min(maxBlocks, Math.round((Math.log10(m.value + 1) / Math.log10(maxVal + 1)) * maxBlocks)));

    regularChars.push(m.label);
    boldChars.push(fmtNum(m.value));

    // Empty tower ghost guide
    for (let b = 0; b < maxBlocks; b++) {
      const by = baseY - (b + 1) * (blockH + blockGap) + blockGap;
      towers.push(
        `<rect x="${x.toFixed(1)}" y="${by.toFixed(1)}" width="${blockW}" height="${blockH}" rx="3" fill="${palette.squares[0]}" opacity="0.45"/>`
      );
    }

    // Filled blocks dropping in
    for (let b = 0; b < count; b++) {
      const by = baseY - (b + 1) * (blockH + blockGap) + blockGap;
      const shadeIdx = count === 1 ? 3 : 1 + Math.min(3, Math.floor((b / Math.max(1, count - 1)) * 3.5));
      const delay = (1.5 + ci * 2.1 + b * 0.7).toFixed(2);
      const end = (Number(delay) + 2.8).toFixed(2);
      const cls = `blk-${ci}-${b}`;
      towers.push(
        `<rect class="${cls}" x="${x.toFixed(1)}" y="${by.toFixed(1)}" width="${blockW}" height="${blockH}" rx="3" fill="${palette.squares[shadeIdx]}"/>`
      );
      blockCSS.push(`
        .${cls} { opacity: 1; transform: translateY(0); animation: drop-${ci}-${b} 11.5s cubic-bezier(0.22, 1, 0.36, 1) infinite; }
        @keyframes drop-${ci}-${b} {
          0%, ${delay}% { opacity: 0; transform: translateY(-28px); }
          ${end}%, 88% { opacity: 1; transform: translateY(0); }
          96%, 100% { opacity: 0; transform: translateY(-8px); }
        }
      `);
    }

    const topY = baseY - count * (blockH + blockGap) - 8;
    const numDelay = (3.5 + ci * 2.1 + count * 0.7).toFixed(2);
    const numEnd = (Number(numDelay) + 3.0).toFixed(2);
    blockCSS.push(`
      .num-${ci} { opacity: 1; animation: num-pop-${ci} 11.5s ease-out infinite; }
      @keyframes num-pop-${ci} {
        0%, ${numDelay}% { opacity: 0; transform: translateY(6px); }
        ${numEnd}%, 88% { opacity: 1; transform: translateY(0); }
        96%, 100% { opacity: 0; transform: translateY(0); }
      }
    `);

    towers.push(
      `<text class="mono num-${ci}" x="${cx.toFixed(1)}" y="${topY.toFixed(1)}" font-size="17" font-weight="700" fill="${palette.text}" text-anchor="middle">${fmtNum(m.value)}</text>`
    );
    towers.push(
      `<text x="${cx.toFixed(1)}" y="${baseY + 26}" class="mono" font-size="13" fill="${palette.secondary}" text-anchor="middle">${esc(m.label)}</text>`
    );
  });

  const subtitle = `${fmtNum(data.stats.followers)} followers`;
  const noteText = "log scale";
  regularChars.push(noteText);

  const body = `
    <rect x="34" y="33" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="56" y="44" class="mono" font-size="14" font-weight="700" fill="${palette.text}">STATS</text>
    <text x="114" y="44" class="mono" font-size="12" fill="${palette.secondary}">${esc(subtitle)} · ${noteText}</text>
    ${badge.svg}
    <line x1="34" y1="62" x2="${W - 34}" y2="62" stroke="${palette.border}" stroke-width="1"/>
    ${towers.join("")}
    <line x1="${startX - 10}" y1="${baseY + 4}" x2="${startX + totalW + 10}" y2="${baseY + 4}" stroke="${palette.border}" stroke-width="1.2"/>
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${config.name} — GitHub Stats`,
    desc: `Commits, pull requests, issues, stars, and repositories for ${config.username} on a logarithmic block scale.`,
    palette,
    css: blockCSS.join(""),
    body,
    regularText: regularChars.join(""),
    boldText: boldChars.join(""),
  });
}

// ---------------------------------------------------------------------------
// Card 5: Languages (half width 630x360, 10x10 percentage waffle grid)
// ---------------------------------------------------------------------------
async function renderLanguagesCard(config, data, palette, mode) {
  const W = 630;
  const H = 360;
  const rawLangs = (data.languages || []).filter((l) => l.size > 0);
  const top = rawLangs.slice(0, 5);
  const otherSize = rawLangs.slice(5).reduce((a, l) => a + l.size, 0);
  if (otherSize > 0) top.push({ name: "Other", size: otherSize, color: palette.secondary });

  const allocated = allocatePercentages(top, 100);
  // Harmonious palette anchored in theme shades + warm complementary neutral for lower ranks.
  const swatchColors =
    mode === "dark"
      ? [palette.squares[4], palette.squares[3], palette.squares[2], "#D9A79C", "#7F6461", "#544042"]
      : [palette.squares[3], palette.squares[4], palette.squares[2], palette.squares[1], "#9A7D78", "#C8B1AC"];

  const gridCells = [];
  allocated.forEach((lang, idx) => {
    const fill = swatchColors[idx % swatchColors.length];
    lang.swatch = fill;
    for (let k = 0; k < lang.pct; k++) {
      gridCells.push({ fill, langIdx: idx });
    }
  });
  while (gridCells.length < 100) gridCells.push({ fill: palette.squares[0], langIdx: -1 });

  const sq = 20;
  const gap = 5;
  const gx0 = 38;
  const gy0 = 86;

  const rects = [];
  for (let i = 0; i < 100; i++) {
    const row = Math.floor(i / 10);
    const col = i % 10;
    const x = gx0 + col * (sq + gap);
    const y = gy0 + row * (sq + gap);
    const band = Math.min(19, Math.floor(i / 5)); // 20 animation groups keeps SVG lean
    rects.push(
      `<rect class="lg-sq lg-b${band}" x="${x}" y="${y}" width="${sq}" height="${sq}" rx="4" fill="${gridCells[i].fill}"/>`
    );
  }

  const bandCSS = Array.from({ length: 20 }, (_, i) => {
    const s = (1 + i * 0.9).toFixed(2);
    const e = (Number(s) + 2.4).toFixed(2);
    return `
      .lg-b${i} { opacity: 1; animation: lg-in-${i} 12s ease-out infinite; }
      @keyframes lg-in-${i} {
        0%, ${s}% { opacity: 0.14; }
        ${e}%, 88% { opacity: 1; }
        96%, 100% { opacity: 0.14; }
      }`;
  }).join("");

  const badge = sampleBadge(W - 134, 28, palette, data.isSample);
  const regularChars = [badge.text, "1 sq = 1%"];
  const boldChars = ["LANGUAGES"];

  const legendX = 324;
  const legendStartY = 104;
  const legendStep = 40;
  const legend = allocated.map((lang, idx) => {
    const y = legendStartY + idx * legendStep;
    const pctStr = `${lang.pct}%`;
    const name = truncate(lang.name, 14);
    regularChars.push(name);
    boldChars.push(pctStr);
    return `
      <g class="lg-leg lg-l${idx}">
        <rect x="${legendX}" y="${y - 11}" width="14" height="14" rx="3" fill="${lang.swatch}"/>
        <text x="${legendX + 24}" y="${y + 1}" class="mono" font-size="14.5" fill="${palette.text}">${esc(name)}</text>
        <text x="${W - 40}" y="${y + 1}" class="mono" font-size="14.5" font-weight="700" fill="${palette.text}" text-anchor="end">${pctStr}</text>
      </g>
    `;
  });

  const legCSS = allocated
    .map((_, i) => {
      const s = (3 + i * 2.4).toFixed(2);
      const e = (Number(s) + 3.2).toFixed(2);
      return `
        .lg-l${i} { opacity: 1; animation: leg-in-${i} 12s ease-out infinite; }
        @keyframes leg-in-${i} {
          0%, ${s}% { opacity: 0; transform: translateX(8px); }
          ${e}%, 88% { opacity: 1; transform: translateX(0); }
          96%, 100% { opacity: 0; transform: translateX(0); }
        }`;
    })
    .join("");

  const body = `
    <rect x="34" y="33" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="56" y="44" class="mono" font-size="14" font-weight="700" fill="${palette.text}">LANGUAGES</text>
    ${badge.svg}
    <line x1="34" y1="62" x2="${W - 34}" y2="62" stroke="${palette.border}" stroke-width="1"/>
    <g>${rects.join("")}</g>
    <text x="${gx0}" y="${gy0 + 10 * (sq + gap) + 12}" class="mono" font-size="11.5" fill="${palette.secondary}">1 sq = 1%</text>
    ${legend.join("")}
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${config.name} — Top Languages`,
    desc: `Language breakdown across ${config.username}'s public repositories as a 10x10 grid.`,
    palette,
    css: bandCSS + legCSS,
    body,
    regularText: regularChars.join(""),
    boldText: boldChars.join(""),
  });
}

// ---------------------------------------------------------------------------
// Card 6: Streak (full width 1280x328, year contribution graph + KPIs)
// ---------------------------------------------------------------------------
async function renderStreakCard(config, data, palette, mode) {
  const W = 1280;
  const H = 328;
  const weeks = data.contributions.weeks || [];
  const streak = computeStreaks(weeks);
  const allDays = weeks.flat();
  const maxCount = Math.max(1, ...allDays.map((d) => d.count));

  const gx0 = 76;
  const gy0 = 114;
  const sq = 13.5;
  const gap = 3.2;
  const pitch = sq + gap;
  const numWeeks = weeks.length;

  const badge = sampleBadge(W - 138, 28, palette, data.isSample);
  const regularChars = [
    badge.text,
    "Mon", "Wed", "Fri", "Less", "More",
    "TOTAL CONTRIBUTIONS", "CURRENT STREAK", "LONGEST STREAK",
    streak.rangeLabel,
  ];
  const boldChars = ["CONTRIBUTION STREAK", fmtNum(streak.total), `${streak.current.count} days`, `${streak.longest.count} days`];

  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthLabels = [];
  let lastMonth = -1;
  weeks.forEach((w, wi) => {
    if (!w.length) return;
    const d = new Date(w[0].date + "T00:00:00Z");
    const m = d.getUTCMonth();
    if (m !== lastMonth) {
      if (wi === 0 || wi >= 2) {
        const label = months[m];
        regularChars.push(label);
        monthLabels.push(
          `<text x="${(gx0 + wi * pitch).toFixed(1)}" y="${gy0 - 10}" class="mono" font-size="11.5" fill="${palette.secondary}">${label}</text>`
        );
      }
      lastMonth = m;
    }
  });

  const dayLabels = [
    { row: 1, text: "Mon" },
    { row: 3, text: "Wed" },
    { row: 5, text: "Fri" },
  ].map(
    (l) =>
      `<text x="${gx0 - 10}" y="${(gy0 + l.row * pitch + 10.5).toFixed(1)}" class="mono" font-size="11" fill="${palette.secondary}" text-anchor="end">${l.text}</text>`
  );

  // Build map from longest-streak date -> sequential index
  const longestIdx = new Map();
  (streak.longestOrder || []).forEach((date, i) => longestIdx.set(date, i));
  const longestCount = Math.max(1, (streak.longestOrder || []).length);

  const cells = [];
  const streakCSS = [];
  weeks.forEach((w, wi) => {
    const colBand = Math.min(13, Math.floor((wi / Math.max(1, numWeeks)) * 14));
    w.forEach((d) => {
      const rx = (gx0 + wi * pitch).toFixed(1);
      const ry = (gy0 + d.weekday * pitch).toFixed(1);
      const lvl = contributionLevel(d.count, maxCount);
      const isLongest = longestIdx.has(d.date);
      if (isLongest) {
        const li = longestIdx.get(d.date);
        const start = (18 + (li / longestCount) * 18).toFixed(2);
        const end = (Number(start) + 2.5).toFixed(2);
        const cls = `stk-${li}`;
        const litFill = mode === "dark" ? "#FF8A8D" : palette.squares[4];
        const ringColor = mode === "dark" ? "#FFFFFF" : "#5A0B0F";
        cells.push(
          `<rect class="stk-base ${cls}" x="${rx}" y="${ry}" width="${sq}" height="${sq}" rx="2.5" fill="${litFill}" stroke="${ringColor}" stroke-width="1.2"/>`
        );
        streakCSS.push(`
          .${cls} { opacity: 1; animation: stk-day-${li} 13s ease-out infinite; }
          @keyframes stk-day-${li} {
            0%, ${start}% { fill: ${palette.squares[lvl]}; stroke-opacity: 0; }
            ${end}%, 88% { fill: ${litFill}; stroke-opacity: 0.9; }
            96%, 100% { fill: ${palette.squares[lvl]}; stroke-opacity: 0; }
          }
        `);
      } else {
        cells.push(
          `<rect class="cy-b${colBand}" x="${rx}" y="${ry}" width="${sq}" height="${sq}" rx="2.5" fill="${palette.squares[lvl]}"/>`
        );
      }
    });
  });

  const colCSS = Array.from({ length: 14 }, (_, i) => {
    const s = (1 + i * 1.0).toFixed(2);
    const e = (Number(s) + 3.2).toFixed(2);
    return `
      .cy-b${i} { opacity: 1; animation: cy-in-${i} 13s ease-out infinite; }
      @keyframes cy-in-${i} {
        0%, ${s}% { opacity: 0.14; }
        ${e}%, 88% { opacity: 1; }
        96%, 100% { opacity: 0.14; }
      }`;
  }).join("");

  // Legend below graph
  const legY = gy0 + 7 * pitch + 20;
  const legendItems = [
    `<text x="${gx0}" y="${legY + 10}" class="mono" font-size="11" fill="${palette.secondary}">Less</text>`,
    ...palette.squares.map(
      (c, i) =>
        `<rect x="${gx0 + 36 + i * 15}" y="${legY}" width="11" height="11" rx="2" fill="${c}"/>`
    ),
    `<text x="${gx0 + 36 + 5 * 15 + 4}" y="${legY + 10}" class="mono" font-size="11" fill="${palette.secondary}">More</text>`,
    `<rect x="${gx0 + 170}" y="${legY}" width="11" height="11" rx="2" fill="${mode === "dark" ? "#FF8A8D" : palette.squares[4]}" stroke="${mode === "dark" ? "#FFFFFF" : "#5A0B0F"}" stroke-width="1.1"/>`,
    `<text x="${gx0 + 188}" y="${legY + 10}" class="mono" font-size="11" fill="${palette.secondary}">Longest streak</text>`,
  ];
  regularChars.push("Longest streak");

  // Right KPI panel
  const kpiX = 996;
  const kpiW = W - kpiX - 40;
  const curRange =
    streak.current.start && streak.current.end
      ? `${fmtShortDate(streak.current.start)} - ${fmtShortDate(streak.current.end)}`
      : "No active streak";
  const longRange =
    streak.longest.start && streak.longest.end
      ? `${fmtShortDate(streak.longest.start)} - ${fmtShortDate(streak.longest.end)}`
      : "No streak yet";
  regularChars.push(curRange, longRange);

  const kpis = [
    { label: "TOTAL CONTRIBUTIONS", val: fmtNum(streak.total), sub: streak.rangeLabel, accent: palette.squares[3] },
    { label: "CURRENT STREAK", val: `${streak.current.count} day${streak.current.count === 1 ? "" : "s"}`, sub: curRange, accent: palette.squares[2] },
    { label: "LONGEST STREAK", val: `${streak.longest.count} day${streak.longest.count === 1 ? "" : "s"}`, sub: longRange, accent: palette.squares[4] },
  ];

  const kpiSvg = kpis.map((k, i) => {
    const y = 84 + i * 74;
    return `
      <g class="kpi kpi-${i}">
        <rect x="${kpiX}" y="${y}" width="${kpiW}" height="62" rx="10" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1"/>
        <rect x="${kpiX}" y="${y}" width="5" height="62" rx="2.5" fill="${k.accent}"/>
        <text x="${kpiX + 18}" y="${y + 20}" class="mono" font-size="10.5" fill="${palette.secondary}" letter-spacing="0.4">${k.label}</text>
        <text x="${kpiX + 18}" y="${y + 42}" class="mono" font-size="19" font-weight="700" fill="${palette.text}">${esc(k.val)}</text>
        <text x="${kpiX + kpiW - 14}" y="${y + 42}" class="mono" font-size="11" fill="${palette.secondary}" text-anchor="end">${esc(k.sub)}</text>
      </g>
    `;
  });

  const kpiCSS = kpis
    .map((_, i) => {
      const s = (6 + i * 5).toFixed(2);
      const e = (Number(s) + 5).toFixed(2);
      return `
        .kpi-${i} { opacity: 1; animation: kpi-in-${i} 13s ease-out infinite; }
        @keyframes kpi-in-${i} {
          0%, ${s}% { opacity: 0; transform: translateX(10px); }
          ${e}%, 88% { opacity: 1; transform: translateX(0); }
          96%, 100% { opacity: 0; transform: translateX(0); }
        }`;
    })
    .join("");

  const body = `
    <rect x="44" y="33" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="66" y="44" class="mono" font-size="14" font-weight="700" fill="${palette.text}">CONTRIBUTION STREAK</text>
    ${badge.svg}
    <line x1="40" y1="62" x2="${W - 40}" y2="62" stroke="${palette.border}" stroke-width="1"/>
    ${monthLabels.join("")}
    ${dayLabels.join("")}
    <g>${cells.join("")}</g>
    ${legendItems.join("")}
    <line x1="${kpiX - 20}" y1="84" x2="${kpiX - 20}" y2="${H - 36}" stroke="${palette.border}" stroke-width="1"/>
    ${kpiSvg.join("")}
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${config.name} — Contribution Streak`,
    desc: `Full year contribution graph and streak stats for ${config.username}.`,
    palette,
    css: colCSS + streakCSS.join("") + kpiCSS,
    body,
    regularText: regularChars.join(""),
    boldText: boldChars.join(""),
  });
}

// ---------------------------------------------------------------------------
// Card 7: Projects heading + 4 half-width clickable project cards
// ---------------------------------------------------------------------------
async function renderProjectsHeading(config, palette) {
  const W = 1280;
  const H = 72;
  const count = (config.projects || []).length;
  const sub = `${count} featured repositories`;
  const squares = Array.from({ length: 5 }, (_, i) => {
    const shade = palette.squares[i];
    return `<rect class="ph-sq ph-${i}" x="${W - 44 - (4 - i) * 16 - 10}" y="31" width="10" height="10" rx="2" fill="${shade}"/>`;
  }).join("");

  const css = Array.from({ length: 5 }, (_, i) => `
    .ph-${i} { opacity: 1; animation: ph-in-${i} 11s ease-out infinite; }
    @keyframes ph-in-${i} {
      0%, ${(i * 2).toFixed(1)}% { opacity: 0.15; }
      ${(i * 2 + 4).toFixed(1)}%, 88% { opacity: 1; }
      96%, 100% { opacity: 0.15; }
    }`).join("");

  const body = `
    <rect x="44" y="30" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="66" y="41" class="mono" font-size="14" font-weight="700" fill="${palette.text}">PROJECTS</text>
    <text x="156" y="41" class="mono" font-size="13.5" fill="${palette.secondary}">${esc(sub)}</text>
    ${squares}
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: "Projects",
    desc: "Featured repositories section heading.",
    palette,
    css,
    body,
    regularText: sub,
    boldText: "PROJECTS",
    radius: 14,
  });
}

async function renderProjectCard(project, idx, palette, mode) {
  const W = 630;
  const H = 216;
  const titleFontSize = project.name.length > 32 ? 14.5 : project.name.length > 26 ? 16 : project.name.length > 20 ? 17.5 : 19;
  const title = truncate(project.name, 42);
  const descLines = wrapText(project.description, 56, 2);
  const tags = (project.tags || []).slice(0, 3);
  const lang = project.language || "Code";

  const langColor =
    mode === "dark" ? palette.squares[4] : palette.squares[3];

  let tagX = 34;
  const tagY = H - 52;
  // Measure tag widths approximately for JetBrains Mono 11.5px (~7px/char)
  const tagSvgs = [];
  const regularChars = [lang];
  const boldChars = [title];

  descLines.forEach((l) => regularChars.push(l));

  // Place tags on bottom right or after language indicator
  const langWidth = 18 + lang.length * 7.8 + 18;
  tagX = 34 + langWidth;
  for (const tag of tags) {
    const w = Math.max(52, Math.round(tag.length * 7.1 + 20));
    if (tagX + w > W - 30) break;
    regularChars.push(tag);
    tagSvgs.push(`
      <rect x="${tagX}" y="${tagY}" width="${w}" height="24" rx="5" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1"/>
      <text x="${tagX + w / 2}" y="${tagY + 15.5}" class="mono" font-size="11.5" fill="${palette.secondary}" text-anchor="middle">${esc(tag)}</text>
    `);
    tagX += w + 8;
  }

  const delay = (idx * 1.4).toFixed(2);
  const css = `
    .pj-bar { transform-origin: 34px 10px; animation: pj-fill 12s ease-out infinite; }
    @keyframes pj-fill {
      0%, ${delay}% { transform: scaleX(0); opacity: 0.2; }
      ${(Number(delay) + 12).toFixed(2)}%, 88% { transform: scaleX(1); opacity: 1; }
      96%, 100% { transform: scaleX(0); opacity: 0.2; }
    }
    .pj-body { animation: pj-fade 12s ease-out infinite; }
    @keyframes pj-fade {
      0%, ${delay}% { opacity: 0.15; transform: translateY(5px); }
      ${(Number(delay) + 10).toFixed(2)}%, 88% { opacity: 1; transform: translateY(0); }
      96%, 100% { opacity: 0.15; transform: translateY(0); }
    }
    .pj-pip { animation: pj-pop 12s ease-out infinite; }
    @keyframes pj-pop {
      0%, ${delay}% { opacity: 0.2; }
      ${(Number(delay) + 14).toFixed(2)}%, 88% { opacity: 1; }
      96%, 100% { opacity: 0.2; }
    }
  `;

  const body = `
    <!-- Top accent strip -->
    <rect class="pj-bar" x="34" y="0.75" width="${W - 68}" height="3" rx="1.5" fill="${palette.squares[3]}"/>

    <g class="pj-body">
      <!-- Square repo icon -->
      <g transform="translate(34, 34)" fill="none" stroke="${palette.squares[4]}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <rect x="1" y="2" width="16" height="16" rx="3"/>
        <line x1="6" y1="7" x2="12" y2="7"/>
        <line x1="6" y1="11" x2="10" y2="11"/>
      </g>
      <text x="64" y="49" class="mono" font-size="${titleFontSize}" font-weight="700" fill="${palette.text}">${esc(title)}</text>

      <!-- External arrow icon -->
      <g transform="translate(${W - 52}, 34)" fill="none" stroke="${palette.secondary}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <path d="M5 13L13 5"/>
        <path d="M6 5h7v7"/>
      </g>

      <!-- Description -->
      ${descLines
        .map(
          (line, li) =>
            `<text x="34" y="${88 + li * 25}" class="mono" font-size="14" fill="${palette.secondary}">${esc(line)}</text>`
        )
        .join("")}

      <line x1="34" y1="${tagY - 18}" x2="${W - 34}" y2="${tagY - 18}" stroke="${palette.border}" stroke-width="1"/>

      <!-- Language square + tags -->
      <rect class="pj-pip" x="34" y="${tagY + 6}" width="11" height="11" rx="2.5" fill="${langColor}"/>
      <text x="52" y="${tagY + 16}" class="mono" font-size="12.5" fill="${palette.text}">${esc(lang)}</text>
      ${tagSvgs.join("")}
    </g>
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${project.name} (${lang})`,
    desc: project.description,
    palette,
    css,
    body,
    regularText: regularChars.join(""),
    boldText: boldChars.join(""),
  });
}

// ---------------------------------------------------------------------------
// Card 8: Link button (300x88, 4 in a row at width 23%)
// ---------------------------------------------------------------------------
async function renderLinkCard(link, idx, palette, mode) {
  const W = 300;
  const H = 88;
  const label = link.label;
  const handle = truncate(link.handle || link.url, 22);

  const squares = Array.from({ length: 4 }, (_, i) => {
    const shade = palette.squares[i + 1];
    return `<rect class="lk-p${i}" x="${W - 22 - (3 - i) * 9}" y="18" width="6" height="6" rx="1.2" fill="${shade}"/>`;
  }).join("");

  const baseDelay = idx * 2.0;
  const css = `
    .lk-ico { animation: lk-pop 11s ease-out infinite; }
    @keyframes lk-pop {
      0%, ${baseDelay.toFixed(1)}% { opacity: 0.2; transform: scale(0.88); }
      ${(baseDelay + 6).toFixed(1)}%, 88% { opacity: 1; transform: scale(1); }
      96%, 100% { opacity: 0.2; transform: scale(0.92); }
    }
    ${Array.from({ length: 4 }, (_, i) => `
      .lk-p${i} { animation: lk-pip-${i} 11s ease-out infinite; }
      @keyframes lk-pip-${i} {
        0%, ${(baseDelay + i * 1.4).toFixed(1)}% { opacity: 0.15; }
        ${(baseDelay + i * 1.4 + 4).toFixed(1)}%, 88% { opacity: 1; }
        96%, 100% { opacity: 0.15; }
      }`).join("")}
  `;

  const body = `
    <g class="lk-ico" style="transform-origin: 42px 44px;">
      <rect x="18" y="20" width="48" height="48" rx="11" fill="${palette.squares[0]}" stroke="${palette.border}" stroke-width="1.2"/>
      ${renderIcon(link.icon || link.label, 30, 32, 24, mode === "dark" ? palette.squares[4] : palette.squares[3])}
    </g>
    ${squares}
    <text x="80" y="42" class="mono" font-size="16" font-weight="700" fill="${palette.text}">${esc(label)}</text>
    <text x="80" y="61" class="mono" font-size="11.5" fill="${palette.secondary}">${esc(handle)}</text>
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: `${label} — ${link.handle || link.url}`,
    desc: `Link button to ${label}.`,
    palette,
    css,
    body,
    regularText: handle,
    boldText: label,
    radius: 14,
  });
}

// ---------------------------------------------------------------------------
// Card 9: Footer (1280x88, git push origin main + square bar + Everything up-to-date)
// ---------------------------------------------------------------------------
async function renderFooterCard(config, palette, mode) {
  const W = 1280;
  const H = 88;
  const cmd = "$ git push origin main";
  const status = "Everything up-to-date";

  const barCount = 34;
  const sq = 13;
  const gap = 6;
  const barW = barCount * (sq + gap) - gap;
  const barX = Math.round((W - barW) / 2) + 12;
  const barY = 37;

  const barSquares = [];
  const barCSS = [];
  for (let i = 0; i < barCount; i++) {
    const x = barX + i * (sq + gap);
    const shadeIdx = 1 + Math.min(3, Math.floor((i / (barCount - 1)) * 3.5));
    const s = (2 + i * 0.65).toFixed(2);
    const e = (Number(s) + 1.8).toFixed(2);
    barSquares.push(
      `<rect x="${x}" y="${barY}" width="${sq}" height="${sq}" rx="2.5" fill="${palette.squares[0]}"/>` +
      `<rect class="ft-sq ft-${i}" x="${x}" y="${barY}" width="${sq}" height="${sq}" rx="2.5" fill="${palette.squares[shadeIdx]}"/>`
    );
    barCSS.push(`
      .ft-${i} { opacity: 1; animation: ft-fill-${i} 11s ease-out infinite; }
      @keyframes ft-fill-${i} {
        0%, ${s}% { opacity: 0; }
        ${e}%, 88% { opacity: 1; }
        96%, 100% { opacity: 0; }
      }
    `);
  }

  const css = `
    ${barCSS.join("")}
    .ft-status { opacity: 1; animation: ft-ok 11s ease-out infinite; }
    @keyframes ft-ok {
      0%, 22% { opacity: 0; transform: translateX(8px); }
      28%, 88% { opacity: 1; transform: translateX(0); }
      96%, 100% { opacity: 0; transform: translateX(0); }
    }
  `;

  const body = `
    <rect x="44" y="38" width="12" height="12" rx="2.5" fill="${palette.squares[4]}"/>
    <text x="66" y="49" class="mono" font-size="15.5" font-weight="700" fill="${palette.text}">${esc(cmd)}</text>
    <g>${barSquares.join("")}</g>
    <g class="ft-status">
      <rect x="${W - 266}" y="38" width="12" height="12" rx="2.5" fill="${palette.squares[mode === "dark" ? 4 : 3]}"/>
      <text x="${W - 246}" y="49" class="mono" font-size="15" font-weight="700" fill="${palette.secondary}">${esc(status)}</text>
    </g>
  `;

  return wrapSvg({
    width: W,
    height: H,
    title: "git push origin main — Everything up-to-date",
    desc: "Animated footer showing git push progress bar.",
    palette,
    css,
    body,
    regularText: "",
    boldText: `${cmd}${status}`,
    radius: 14,
  });
}

// ---------------------------------------------------------------------------
// README Generator
// ---------------------------------------------------------------------------
function pictureTag(name, alt, width) {
  return `<picture>
  <source media="(prefers-color-scheme: dark)" srcset="profile/cards/${name}-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="profile/cards/${name}-light.svg">
  <img alt="${esc(alt)}" src="profile/cards/${name}-light.svg" width="${width}">
</picture>`;
}

function linkedPictureTag(name, alt, width, href) {
  return `<a href="${esc(href)}">${pictureTag(name, alt, width)}</a>`;
}

function generateReadme(config) {
  const projects = (config.projects || []).slice(0, 4);
  const links = (config.links || []).slice(0, 4);

  const projectRows = [];
  for (let i = 0; i < projects.length; i += 2) {
    const pair = projects.slice(i, i + 2);
    const items = pair.map((p, off) =>
      linkedPictureTag(`project-${i + off + 1}`, `${p.name} — ${p.description}`, "49%", p.url)
    );
    projectRows.push(`<p align="center">\n${items.join("\n&nbsp;\n")}\n</p>`);
  }

  const linkRow = links
    .map((l, i) => linkedPictureTag(`link-${i + 1}`, `${l.label}: ${l.handle || l.url}`, "23%", l.url))
    .join("\n&nbsp;\n");

  return `<p align="center">
${pictureTag("header", `${config.name} — ${config.role}, ${config.location}`, "100%")}
</p>

<p align="center">
${pictureTag("about", `About ${config.name} — git log`, "100%")}
</p>

<p align="center">
${pictureTag("stack", `${config.name} tech stack`, "100%")}
</p>

<p align="center">
${pictureTag("stats", `${config.username} GitHub stats`, "49%")}
&nbsp;
${pictureTag("languages", `${config.username} top languages`, "49%")}
</p>

<p align="center">
${pictureTag("streak", `${config.username} contribution streak`, "100%")}
</p>

<p align="center">
${pictureTag("projects-heading", "Projects", "100%")}
</p>

${projectRows.join("\n\n")}

<p align="center">
${linkRow}
</p>

<p align="center">
${pictureTag("footer", "git push origin main — Everything up-to-date", "100%")}
</p>
`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const config = JSON.parse(await fs.readFile(CONFIG_PATH, "utf8"));
  const data = await loadData(config);
  const photoPath = path.resolve(ROOT, config.photo || "profile/avatar.jpg");
  const mosaic = await readPhotoMosaic(photoPath, 40);

  await fs.mkdir(CARDS_DIR, { recursive: true });

  const written = [];
  const writeCard = async (name, mode, svg) => {
    const file = path.join(CARDS_DIR, `${name}-${mode}.svg`);
    await fs.writeFile(file, svg, "utf8");
    written.push(`${name}-${mode}.svg`);
  };

  for (const mode of ["light", "dark"]) {
    const palette = config.theme[mode];
    await writeCard("header", mode, await renderHeaderCard(config, palette, mode, mosaic));
    await writeCard("about", mode, await renderAboutCard(config, palette, mode));
    await writeCard("stack", mode, await renderStackCard(config, palette, mode));
    await writeCard("stats", mode, await renderStatsCard(config, data, palette, mode));
    await writeCard("languages", mode, await renderLanguagesCard(config, data, palette, mode));
    await writeCard("streak", mode, await renderStreakCard(config, data, palette, mode));
    await writeCard("projects-heading", mode, await renderProjectsHeading(config, palette));

    for (let i = 0; i < Math.min(4, (config.projects || []).length); i++) {
      await writeCard(
        `project-${i + 1}`,
        mode,
        await renderProjectCard(config.projects[i], i, palette, mode)
      );
    }

    for (let i = 0; i < Math.min(4, (config.links || []).length); i++) {
      await writeCard(
        `link-${i + 1}`,
        mode,
        await renderLinkCard(config.links[i], i, palette, mode)
      );
    }

    await writeCard("footer", mode, await renderFooterCard(config, palette, mode));
  }

  await fs.writeFile(README_PATH, generateReadme(config), "utf8");

  console.log(
    `Rendered ${written.length} SVG cards (${data.isSample ? "SAMPLE DATA" : "LIVE GITHUB DATA"}) and updated README.md.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
