import { useMemo, useState, useCallback } from "react";
import { DialRoot, useDialKit } from "dialkit";
import "dialkit/styles.css";
import { Copy, Check, Shuffle } from "lucide-react";

// ============================================================================
// Seeded RNG
// ============================================================================
function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Thread generation
// Each thread covers a span of consecutive columns (warp) or rows (weft),
// has a color, and an optional dash pattern along its length.
// ============================================================================
function generateThreads({
  cols,
  rows,
  warpCount,
  weftCount,
  minWidth,
  maxWidth,
  palette,
  dashedProb,
  dashLen,
  gapLen,
  fullSpanProb,
  seed,
}) {
  const rand = mulberry32(seed);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const randInt = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

  function genSet(count, axisLen, otherLen) {
    const threads = [];
    for (let i = 0; i < count; i++) {
      const w = randInt(minWidth, maxWidth);
      const pos = randInt(0, Math.max(0, axisLen - w));
      const dashed = rand() < dashedProb;
      const fullSpan = rand() < fullSpanProb;
      const spanLen = fullSpan
        ? otherLen
        : randInt(Math.max(4, Math.floor(otherLen * 0.2)), otherLen);
      const spanStart = fullSpan ? 0 : randInt(0, otherLen - spanLen);
      threads.push({
        pos,
        width: w,
        color: pick(palette),
        dashed,
        dashLen,
        gapLen,
        spanStart,
        spanEnd: spanStart + spanLen,
        z: rand(),
      });
    }
    // Sort by z so later threads are "on top" for non-weave cover decisions.
    threads.sort((a, b) => a.z - b.z);
    return threads;
  }

  const warps = genSet(warpCount, cols, rows);
  const wefts = genSet(weftCount, rows, cols);
  return { warps, wefts };
}

// ============================================================================
// Weave rule: given an intersection cell at (x, y) decide whether warp or
// weft shows. true = warp on top.
// ============================================================================
function makeWeaveFn(type, shift) {
  switch (type) {
    case "plain":
      return (x, y) => ((x + y) & 1) === 0;
    case "twill":
      return (x, y) => (((x + y * Math.max(1, shift)) % 3) | 0) < 2 ? false : true;
    case "basket":
      return (x, y) => ((((x >> 1) + (y >> 1)) & 1) === 0);
    case "satin":
      return (x, y) => (((x * 2 + y) % 5) === 0) ? false : true;
    case "stripe":
      return (x, y) => (y & 1) === 0;
    default:
      return (x, y) => ((x + y) & 1) === 0;
  }
}

// ============================================================================
// Resolve the grid: for each cell compute its final color
// ============================================================================
function renderWeave({
  cols,
  rows,
  warps,
  wefts,
  weaveFn,
  background,
  weaveAtCrossings,
  wrapU = false,
}) {
  // Build per-cell warp / weft selection.
  // For each column, find topmost warp covering that cell at row y.
  // For each row, find topmost weft covering that cell at col x.
  // Iterate threads in order; later threads (higher z) overwrite earlier
  // when their dash says "on".

  const warpColor = new Array(cols * rows).fill(null);
  const weftColor = new Array(cols * rows).fill(null);

  const dashOn = (i, dashed, dashLen, gapLen) => {
    if (!dashed) return true;
    const period = dashLen + gapLen;
    return (i % period) < dashLen;
  };

  for (const t of warps) {
    for (let xi = t.pos; xi < t.pos + t.width; xi++) {
      const x = wrapU ? ((xi % cols) + cols) % cols : xi;
      if (!wrapU && (x < 0 || x >= cols)) continue;
      for (let y = t.spanStart; y < t.spanEnd; y++) {
        if (y < 0 || y >= rows) continue;
        if (!dashOn(y, t.dashed, t.dashLen, t.gapLen)) continue;
        warpColor[y * cols + x] = t.color;
      }
    }
  }
  for (const t of wefts) {
    for (let y = t.pos; y < t.pos + t.width; y++) {
      if (y < 0 || y >= rows) continue;
      for (let x = t.spanStart; x < t.spanEnd; x++) {
        if (x < 0 || x >= cols) continue;
        if (!dashOn(x, t.dashed, t.dashLen, t.gapLen)) continue;
        weftColor[y * cols + x] = t.color;
      }
    }
  }

  const cells = new Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      const wa = warpColor[i];
      const we = weftColor[i];
      let c;
      if (wa && we) {
        c = weaveAtCrossings ? (weaveFn(x, y) ? wa : we) : we;
      } else if (wa) {
        c = wa;
      } else if (we) {
        c = we;
      } else {
        c = background;
      }
      cells[i] = c;
    }
  }
  return cells;
}

// ============================================================================
// SVG builder. Groups rects by color for compact output.
// ============================================================================
function buildSvg({
  outCols,
  outRows,
  compCols,
  compRows,
  offsetX,
  offsetY,
  cellSize,
  cells,
  background,
  showGrid,
  gridColor,
  gridOpacity,
  gridWidth,
  transparent,
  rotation,
  rotationEdge,
}) {
  const w = outCols * cellSize;
  const h = outRows * cellSize;
  const buckets = new Map();
  const rot = ((rotation || 0) * Math.PI) / 180;
  const rotated = Math.abs(rot) > 1e-6;
  const cosT = Math.cos(rot);
  const sinT = Math.sin(rot);
  // Pivot around the visible output's center (in composition space).
  const cx = offsetX + outCols / 2;
  const cy = offsetY + outRows / 2;
  for (let y = 0; y < outRows; y++) {
    for (let x = 0; x < outCols; x++) {
      let lookupX = x + offsetX;
      let lookupY = y + offsetY;
      if (rotated) {
        const dx = lookupX + 0.5 - cx;
        const dy = lookupY + 0.5 - cy;
        const rx = dx * cosT - dy * sinT + cx;
        const ry = dx * sinT + dy * cosT + cy;
        lookupX = Math.floor(rx);
        lookupY = Math.floor(ry);
      }
      const oob =
        lookupX < 0 || lookupX >= compCols || lookupY < 0 || lookupY >= compRows;
      if (oob) {
        if (rotationEdge === "crop") continue;
        if (rotationEdge === "clamp") {
          lookupX = Math.max(0, Math.min(compCols - 1, lookupX));
          lookupY = Math.max(0, Math.min(compRows - 1, lookupY));
        } else {
          lookupX = ((lookupX % compCols) + compCols) % compCols;
          lookupY = ((lookupY % compRows) + compRows) % compRows;
        }
      }
      const c = cells[lookupY * compCols + lookupX];
      if (c === background) continue;
      let s = buckets.get(c);
      if (!s) {
        s = "";
        buckets.set(c, s);
      }
      buckets.set(
        c,
        s +
          `<rect x="${x * cellSize}" y="${y * cellSize}" width="${cellSize}" height="${cellSize}"/>`,
      );
    }
  }
  let layers = "";
  for (const [color, rects] of buckets) {
    layers += `<g fill="${color}">${rects}</g>`;
  }
  let grid = "";
  if (showGrid && gridWidth > 0) {
    let lines = "";
    for (let x = 0; x <= outCols; x++) {
      lines += `<line x1="${x * cellSize}" y1="0" x2="${x * cellSize}" y2="${h}"/>`;
    }
    for (let y = 0; y <= outRows; y++) {
      lines += `<line x1="0" y1="${y * cellSize}" x2="${w}" y2="${y * cellSize}"/>`;
    }
    grid = `<g stroke="${gridColor}" stroke-opacity="${gridOpacity}" stroke-width="${gridWidth}" shape-rendering="crispEdges">${lines}</g>`;
  }
  const bgRect = transparent
    ? ""
    : `<rect width="${w}" height="${h}" fill="${background}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" shape-rendering="crispEdges">${bgRect}${layers}${grid}</svg>`;
}

// ============================================================================
// Polar SVG builder. Maps each output cell (ox, oy) through (r, theta) into
// weave-space (u, v), then paints the cell with the looked-up weave color.
// weave space: cols = angular steps (theta), rows = radial steps (r).
// ============================================================================
function buildSvgPolar({
  weaveCols,
  weaveRows,
  cells,
  cellSize,
  innerRadius,
  rotation,
  background,
  transparent,
  showGrid,
  gridColor,
  gridOpacity,
  gridWidth,
}) {
  const outCells = 2 * weaveRows;
  const side = outCells * cellSize;
  const cx = side / 2;
  const cy = side / 2;
  const maxR = weaveRows * cellSize;
  const innerR = Math.min(maxR * 0.99, innerRadius * maxR);
  const rotRad = (rotation * Math.PI) / 180;

  const buckets = new Map();
  for (let oy = 0; oy < outCells; oy++) {
    for (let ox = 0; ox < outCells; ox++) {
      const px = (ox + 0.5) * cellSize;
      const py = (oy + 0.5) * cellSize;
      const dx = px - cx;
      const dy = py - cy;
      const r = Math.sqrt(dx * dx + dy * dy);
      if (r < innerR || r > maxR) continue;
      let theta = Math.atan2(dy, dx) + rotRad;
      const thetaNorm = ((theta / (2 * Math.PI)) % 1 + 1) % 1;
      const u = Math.min(weaveCols - 1, Math.floor(thetaNorm * weaveCols));
      const rNorm = (r - innerR) / (maxR - innerR);
      const v = Math.min(weaveRows - 1, Math.floor(rNorm * weaveRows));
      const c = cells[v * weaveCols + u];
      if (!c || c === background) continue;
      let buf = buckets.get(c) || "";
      buf += `<rect x="${ox * cellSize}" y="${oy * cellSize}" width="${cellSize}" height="${cellSize}"/>`;
      buckets.set(c, buf);
    }
  }

  let layers = "";
  for (const [color, rects] of buckets) {
    layers += `<g fill="${color}">${rects}</g>`;
  }

  let grid = "";
  if (showGrid && gridWidth > 0) {
    let lines = "";
    for (let x = 0; x <= outCells; x++) {
      lines += `<line x1="${x * cellSize}" y1="0" x2="${x * cellSize}" y2="${side}"/>`;
    }
    for (let y = 0; y <= outCells; y++) {
      lines += `<line x1="0" y1="${y * cellSize}" x2="${side}" y2="${y * cellSize}"/>`;
    }
    grid = `<g stroke="${gridColor}" stroke-opacity="${gridOpacity}" stroke-width="${gridWidth}" shape-rendering="crispEdges">${lines}</g>`;
  }

  const bgRect = transparent
    ? ""
    : `<rect width="${side}" height="${side}" fill="${background}"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges">${bgRect}${layers}${grid}</svg>`;
}

// ============================================================================
// DialKit config
// ============================================================================
const DIAL_CONFIG = {
  grid: {
    cols: [60, 10, 200, 1],
    rows: [60, 10, 200, 1],
    cellSize: [10, 2, 40, 1],
    rotation: [0, -180, 180, 1],
    overscan: [1, 1, 3, 0.05],
    rotationEdge: {
      type: "select",
      options: [
        { value: "wrap", label: "Wrap (tile)" },
        { value: "clamp", label: "Clamp (stretch)" },
        { value: "crop", label: "Crop (show empty)" },
      ],
      default: "wrap",
    },
  },
  background: {
    transparent: false,
    color: "#d8d6c8",
    showGrid: true,
    gridColor: "#2a2a2a",
    gridOpacity: [0.18, 0, 1, 0.01],
    gridWidth: [0.5, 0, 3, 0.1],
  },
  warp: {
    count: [10, 0, 60, 1],
    minWidth: [1, 1, 30, 1],
    maxWidth: [8, 1, 60, 1],
    fullSpanProb: [0.6, 0, 1, 0.01],
  },
  weft: {
    count: [10, 0, 60, 1],
    minWidth: [1, 1, 30, 1],
    maxWidth: [8, 1, 60, 1],
    fullSpanProb: [0.6, 0, 1, 0.01],
  },
  weave: {
    type: {
      type: "select",
      options: [
        { value: "plain", label: "Plain" },
        { value: "twill", label: "Twill" },
        { value: "basket", label: "Basket" },
        { value: "satin", label: "Satin" },
        { value: "stripe", label: "Stripe" },
      ],
      default: "plain",
    },
    shift: [1, 1, 6, 1],
    weaveAtCrossings: true,
  },
  polar: {
    enabled: false,
    innerRadius: [0.12, 0, 0.9, 0.01],
    rotation: [0, 0, 360, 1],
  },
  pattern: {
    dashedProb: [0.15, 0, 1, 0.01],
    dashLen: [3, 1, 30, 1],
    gapLen: [2, 1, 30, 1],
  },
  palette: {
    c1: "#e8c547",
    c2: "#e89aa3",
    c3: "#2f7d4e",
    c4: "#c0392b",
    c5: "#3a86ff",
    c6: "#1a1a1a",
    useC1: true,
    useC2: true,
    useC3: true,
    useC4: true,
    useC5: true,
    useC6: true,
  },
  seed: {
    value: [7, 0, 99999, 1],
  },
};

// ============================================================================
// App
// ============================================================================
export default function App() {
  const p = useDialKit("Weave", DIAL_CONFIG);
  const [copied, setCopied] = useState(false);

  const cols = Math.max(1, Math.round(p.grid.cols));
  const rows = Math.max(1, Math.round(p.grid.rows));
  const cellSize = Math.max(1, Math.round(p.grid.cellSize));
  const seed = Math.round(p.seed.value);
  const overscan = Math.max(1, p.grid.overscan);
  const compCols = Math.max(cols, Math.round(cols * overscan));
  const compRows = Math.max(rows, Math.round(rows * overscan));
  const offsetX = Math.floor((compCols - cols) / 2);
  const offsetY = Math.floor((compRows - rows) / 2);

  const palette = useMemo(() => {
    const all = [
      [p.palette.useC1, p.palette.c1],
      [p.palette.useC2, p.palette.c2],
      [p.palette.useC3, p.palette.c3],
      [p.palette.useC4, p.palette.c4],
      [p.palette.useC5, p.palette.c5],
      [p.palette.useC6, p.palette.c6],
    ];
    const selected = all.filter(([on]) => on).map(([, c]) => c);
    return selected.length ? selected : [p.palette.c1];
  }, [
    p.palette.useC1,
    p.palette.useC2,
    p.palette.useC3,
    p.palette.useC4,
    p.palette.useC5,
    p.palette.useC6,
    p.palette.c1,
    p.palette.c2,
    p.palette.c3,
    p.palette.c4,
    p.palette.c5,
    p.palette.c6,
  ]);

  const minWidth = Math.min(p.warp.minWidth, p.warp.maxWidth);
  const maxWidth = Math.max(p.warp.minWidth, p.warp.maxWidth);
  const minWidthW = Math.min(p.weft.minWidth, p.weft.maxWidth);
  const maxWidthW = Math.max(p.weft.minWidth, p.weft.maxWidth);

  const { warps, wefts } = useMemo(() => {
    const warps = generateThreads({
      cols: compCols,
      rows: compRows,
      warpCount: Math.round(p.warp.count * overscan),
      weftCount: 0,
      minWidth,
      maxWidth,
      palette,
      dashedProb: p.pattern.dashedProb,
      dashLen: Math.round(p.pattern.dashLen),
      gapLen: Math.round(p.pattern.gapLen),
      fullSpanProb: p.warp.fullSpanProb,
      seed,
    }).warps;
    const wefts = generateThreads({
      cols: compCols,
      rows: compRows,
      warpCount: 0,
      weftCount: Math.round(p.weft.count * overscan),
      minWidth: minWidthW,
      maxWidth: maxWidthW,
      palette,
      dashedProb: p.pattern.dashedProb,
      dashLen: Math.round(p.pattern.dashLen),
      gapLen: Math.round(p.pattern.gapLen),
      fullSpanProb: p.weft.fullSpanProb,
      seed: seed ^ 0x9e3779b9,
    }).wefts;
    return { warps, wefts };
  }, [
    compCols,
    compRows,
    overscan,
    p.warp.count,
    p.weft.count,
    minWidth,
    maxWidth,
    minWidthW,
    maxWidthW,
    palette,
    p.pattern.dashedProb,
    p.pattern.dashLen,
    p.pattern.gapLen,
    p.warp.fullSpanProb,
    p.weft.fullSpanProb,
    seed,
  ]);

  const weaveFn = useMemo(
    () => makeWeaveFn(p.weave.type, Math.round(p.weave.shift)),
    [p.weave.type, p.weave.shift],
  );

  const cells = useMemo(
    () =>
      renderWeave({
        cols: compCols,
        rows: compRows,
        warps,
        wefts,
        weaveFn,
        background: p.background.color,
        weaveAtCrossings: p.weave.weaveAtCrossings,
        wrapU: p.polar.enabled,
      }),
    [
      compCols,
      compRows,
      warps,
      wefts,
      weaveFn,
      p.background.color,
      p.weave.weaveAtCrossings,
      p.polar.enabled,
    ],
  );

  const svg = useMemo(
    () =>
      p.polar.enabled
        ? buildSvgPolar({
            weaveCols: compCols,
            weaveRows: compRows,
            cells,
            cellSize,
            innerRadius: p.polar.innerRadius,
            rotation: p.polar.rotation,
            background: p.background.color,
            transparent: p.background.transparent,
            showGrid: p.background.showGrid,
            gridColor: p.background.gridColor,
            gridOpacity: p.background.gridOpacity,
            gridWidth: p.background.gridWidth,
          })
        : buildSvg({
            outCols: cols,
            outRows: rows,
            compCols,
            compRows,
            offsetX,
            offsetY,
            cellSize,
            cells,
            background: p.background.color,
            transparent: p.background.transparent,
            showGrid: p.background.showGrid,
            gridColor: p.background.gridColor,
            gridOpacity: p.background.gridOpacity,
            gridWidth: p.background.gridWidth,
            rotation: p.grid.rotation,
            rotationEdge: p.grid.rotationEdge,
          }),
    [
      cols,
      rows,
      cellSize,
      cells,
      p.polar.enabled,
      p.polar.innerRadius,
      p.polar.rotation,
      p.background.color,
      p.background.transparent,
      p.background.showGrid,
      p.background.gridColor,
      p.background.gridOpacity,
      p.background.gridWidth,
      p.grid.rotation,
      p.grid.rotationEdge,
      compCols,
      compRows,
      offsetX,
      offsetY,
    ],
  );

  const copySvg = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(svg);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch (e) {
      console.error("Copy failed", e);
    }
  }, [svg]);

  const reseed = useCallback(() => {
    p.seed.value = Math.floor(Math.random() * 99999);
  }, [p.seed]);

  return (
    <div className="w-full h-full flex flex-col">
      <header className="flex items-center gap-3 px-4 py-3 border-b border-neutral-800">
        <h1 className="text-lg font-semibold tracking-tight">Arize Weave</h1>
        <button
          onClick={reseed}
          className="ml-2 inline-flex items-center gap-2 px-3 py-1.5 text-sm bg-neutral-800 hover:bg-neutral-700 rounded"
        >
          <Shuffle size={14} />
          Reseed
        </button>
        <button
          onClick={copySvg}
          className="inline-flex items-center gap-2 px-3 py-1.5 text-sm bg-neutral-800 hover:bg-neutral-700 rounded"
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
          {copied ? "Copied" : "Copy SVG"}
        </button>
        <span className="text-xs text-neutral-500">
          {cols} × {rows} · {cellSize}px · {warps.length}w / {wefts.length}f
        </span>
      </header>

      <main
        className="flex-1 relative overflow-auto flex items-center justify-center"
        style={{ background: "#0a0a0a" }}
      >
        <div className="p-8" dangerouslySetInnerHTML={{ __html: svg }} />
      </main>

      <DialRoot position="top-right" productionEnabled />
      <div
        className="fixed bottom-2 left-3 text-neutral-500 tracking-widest pointer-events-none select-none"
        style={{ fontSize: "10px" }}
      >
        A STUDIO JUD JOINT
      </div>
    </div>
  );
}
