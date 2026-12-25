'use strict';

/**
 * Pure zero-dependency ISO/IEC 18004 Byte-mode QR Code SVG generator.
 * Supports Versions 1–6 (up to 134 UTF-8 bytes at Error Correction Level L).
 */

// [version]: [totalDataCodewords, ecCodewordsPerBlock, numBlocks, alignmentCoords]
const QR_SPEC = {
  1: [19,  7, 1, []],
  2: [34, 10, 1, [6, 18]],
  3: [55, 15, 1, [6, 22]],
  4: [80, 20, 1, [6, 26]],
  5: [108, 26, 1, [6, 30]],
  6: [136, 18, 2, [6, 34]]
};

// Format info bits for EC Level L (01) + masks 0..7 (already BCH encoded & XOR 0x5412)
const FORMAT_INFO_L = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976
];

// GF(256) with primitive polynomial 0x11d
const EXP = new Uint8Array(512);
const LOG = new Uint8Array(256);
(function initGf() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();

function gfMul(a, b) {
  return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
}

function rsGenerator(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const msg = new Uint8Array(data.length + ecLen);
  msg.set(data, 0);
  for (let i = 0; i < data.length; i++) {
    const coef = msg[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        msg[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return msg.slice(data.length);
}

function buildCodewords(bytes, version) {
  const [dataCap, ecPerBlock, numBlocks] = QR_SPEC[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  // Byte mode indicator (0100) + 8-bit length (versions 1–9)
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (let i = 0; i < bytes.length; i++) pushBits(bytes[i], 8);
  // Terminator
  const maxBits = dataCap * 8;
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    data.push(b);
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (data.length < dataCap) data.push(pads[pi++ & 1]);

  // Split into blocks & interleave
  const blockSize = Math.floor(dataCap / numBlocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < numBlocks; b++) {
    const slice = Uint8Array.from(data.slice(b * blockSize, (b + 1) * blockSize));
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, ecPerBlock));
  }
  const out = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < numBlocks; b++) out.push(dataBlocks[b][i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (let b = 0; b < numBlocks; b++) out.push(ecBlocks[b][i]);
  }
  return out;
}

function encodeQrMatrix(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  let version = 1;
  while (version <= 6 && bytes.length + 2 > QR_SPEC[version][0]) version++;
  if (version > 6) {
    // Truncate gracefully for oversized payloads so QR stays readable
    return encodeQrMatrix(bytes.slice(0, 130).toString('utf8'));
  }

  const size = 17 + version * 4;
  const grid = Array.from({ length: size }, () => new Int8Array(size).fill(-1));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  const setFixed = (r, c, v) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      grid[r][c] = v ? 1 : 0;
      reserved[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const placeFinder = (row, col) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = row + dr, c = col + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inOuter && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(r, c, dark ? 1 : 0);
      }
    }
  };
  placeFinder(0, 0);
  placeFinder(0, size - 7);
  placeFinder(size - 7, 0);

  // Alignment patterns
  const align = QR_SPEC[version][3];
  for (const ar of align) {
    for (const ac of align) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFixed(ar + dr, ac + dc, dark ? 1 : 0);
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0 ? 1 : 0);
    setFixed(i, 6, i % 2 === 0 ? 1 : 0);
  }

  // Dark module
  setFixed(4 * version + 9, 8, 1);

  // Reserve format info areas
  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) setFixed(8, i, 0);
    if (!reserved[i][8]) setFixed(i, 8, 0);
  }
  for (let i = 0; i < 8; i++) {
    if (!reserved[8][size - 1 - i]) setFixed(8, size - 1 - i, 0);
    if (!reserved[size - 1 - i][8]) setFixed(size - 1 - i, 8, 0);
  }

  // Place data bits in zig-zag columns
  const codewords = buildCodewords(bytes, version);
  const dataBits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b--) dataBits.push((cw >> b) & 1);
  }
  let bitIdx = 0;
  let upward = true;
  for (let c = size - 1; c > 0; c -= 2) {
    if (c === 6) c--;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const cc = c - dx;
        if (!reserved[r][cc]) {
          grid[r][cc] = bitIdx < dataBits.length ? dataBits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Apply Mask 0 ((r + c) % 2 === 0) and write format info — deterministic, clean & fast
  const maskBit = (m, r, c) => {
    switch (m) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      default: return (r + c) % 2 === 0;
    }
  };
  const writeFormat = (mat, mask) => {
    const bits = FORMAT_INFO_L[mask];
    const bit = (i) => (bits >> i) & 1;
    // Top-left copy
    for (let i = 0; i <= 5; i++) mat[8][i] = bit(14 - i);
    mat[8][7] = bit(8);
    mat[8][8] = bit(7);
    mat[7][8] = bit(6);
    for (let i = 9; i < 15; i++) mat[14 - i][8] = bit(14 - i);
    // Split copy (bottom-left vertical, top-right horizontal)
    for (let i = 0; i < 7; i++) mat[size - 1 - i][8] = bit(14 - i);
    for (let i = 0; i < 8; i++) mat[8][size - 8 + i] = bit(7 - i);
  };

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestGrid = null;
  for (let m = 0; m < 4; m++) {
    const cand = grid.map((row) => Int8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!reserved[r][c] && maskBit(m, r, c)) cand[r][c] ^= 1;
      }
    }
    writeFormat(cand, m);
    // Penalty: runs + balance
    let pen = 0;
    let darkCount = 0;
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 0; c < size; c++) {
        darkCount += cand[r][c];
        if (c > 0) {
          if (cand[r][c] === cand[r][c - 1]) run++;
          else { if (run >= 5) pen += 3 + (run - 5); run = 1; }
        }
      }
      if (run >= 5) pen += 3 + (run - 5);
    }
    const pct = (darkCount / (size * size)) * 100;
    pen += Math.floor(Math.abs(pct - 50) / 5) * 10;
    if (pen < bestPenalty) { bestPenalty = pen; bestMask = m; bestGrid = cand; }
  }
  return { size, matrix: bestGrid, version, mask: bestMask };
}

function qrSvg(text, pxSize) {
  const { size, matrix } = encodeQrMatrix(text);
  const quiet = 4;
  const full = size + quiet * 2;
  const dim = Number(pxSize) || 120;
  let paths = '';
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (matrix[r][c]) {
        paths += 'M' + (c + quiet) + ',' + (r + quiet) + 'h1v1h-1z';
      }
    }
  }
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + full + ' ' + full + '" width="' + dim + '" height="' + dim + '" shape-rendering="crispEdges" role="img" aria-label="QR Code">' +
    '<rect width="' + full + '" height="' + full + '" fill="#ffffff"/>' +
    '<path d="' + paths + '" fill="#141516"/>' +
    '</svg>'
  );
}

module.exports = { encodeQrMatrix, qrSvg };
