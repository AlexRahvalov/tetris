// Pure zero-dependency ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level L, Versions 1..6)

const VERSION_SPECS_L = [
  null,
  { version: 1, size: 21, totalCodewords: 26, ecPerBlock: 7, blocks: 1, align: [] },
  { version: 2, size: 25, totalCodewords: 44, ecPerBlock: 10, blocks: 1, align: [6, 18] },
  { version: 3, size: 29, totalCodewords: 70, ecPerBlock: 15, blocks: 1, align: [6, 22] },
  { version: 4, size: 33, totalCodewords: 100, ecPerBlock: 20, blocks: 1, align: [6, 26] },
  { version: 5, size: 37, totalCodewords: 134, ecPerBlock: 26, blocks: 1, align: [6, 30] },
  { version: 6, size: 41, totalCodewords: 172, ecPerBlock: 18, blocks: 2, align: [6, 34] }
];

// GF(256) log/exp tables with primitive polynomial 0x11d
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGenerator(degree) {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly; // length = degree + 1, leading coeff = 1
}

function computeRsRemainder(dataBytes, ecDegree) {
  const gen = buildRsGenerator(ecDegree);
  const rem = new Uint8Array(ecDegree);
  for (let i = 0; i < dataBytes.length; i++) {
    const factor = dataBytes[i] ^ rem[0];
    for (let j = 0; j < ecDegree - 1; j++) {
      rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
    }
    rem[ecDegree - 1] = gfMul(gen[ecDegree], factor);
  }
  return rem;
}

export function computeFormatBits(eccLevelBits, maskIndex) {
  const data = ((eccLevelBits & 0x03) << 3) | (maskIndex & 0x07);
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) {
      rem ^= 0x537 << (bit - 10);
    }
  }
  return (((data << 10) | rem) ^ 0x5412) & 0x7fff;
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function scoreMaskPenalty(grid) {
  const n = grid.length;
  let penalty = 0;

  // Rule 1: 5+ consecutive same-color modules in rows/cols
  for (let r = 0; r < n; r++) {
    let runColor = grid[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < n; c++) {
    let runColor = grid[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light balance
  let dark = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) dark++;
    }
  }
  const pct = (dark * 100) / (n * n);
  penalty += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return penalty;
}

function writeFormatModules(grid, reserved, formatBits) {
  const n = grid.length;
  const bit = (i) => (formatBits >> i) & 1;

  // Top-left horizontal (row 8)
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8];
  const tlColBits = [14, 13, 12, 11, 10, 9, 8, 7];
  for (let i = 0; i < tlCols.length; i++) {
    grid[8][tlCols[i]] = bit(tlColBits[i]);
    if (reserved) reserved[8][tlCols[i]] = true;
  }

  // Top-left vertical (col 8)
  const tlRows = [7, 5, 4, 3, 2, 1, 0];
  const tlRowBits = [6, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < tlRows.length; i++) {
    grid[tlRows[i]][8] = bit(tlRowBits[i]);
    if (reserved) reserved[tlRows[i]][8] = true;
  }

  // Bottom-left vertical (col 8, rows n-1 .. n-7)
  for (let i = 0; i < 7; i++) {
    grid[n - 1 - i][8] = bit(14 - i);
    if (reserved) reserved[n - 1 - i][8] = true;
  }

  // Top-right horizontal (row 8, cols n-8 .. n-1)
  for (let i = 0; i < 8; i++) {
    grid[8][n - 8 + i] = bit(7 - i);
    if (reserved) reserved[8][n - 8 + i] = true;
  }
}

export function encodeQrMatrix(text) {
  const payload = new TextEncoder().encode(String(text || ''));
  let spec = null;
  for (let v = 1; v < VERSION_SPECS_L.length; v++) {
    const candidate = VERSION_SPECS_L[v];
    const dataCodewords = candidate.totalCodewords - candidate.ecPerBlock * candidate.blocks;
    // Byte mode header: 4-bit mode (0100) + 8-bit length = 12 bits -> max dataCodewords - 2 bytes
    if (payload.length <= dataCodewords - 2) {
      spec = candidate;
      break;
    }
  }
  if (!spec) {
    throw new Error('QR payload exceeds supported length (134 bytes)');
  }

  const dataCodewordsCount = spec.totalCodewords - spec.ecPerBlock * spec.blocks;
  const bits = [];
  const pushBits = (val, count) => {
    for (let i = count - 1; i >= 0; i--) {
      bits.push((val >> i) & 1);
    }
  };

  // Byte mode indicator (0100) + 8-bit character count
  pushBits(0b0100, 4);
  pushBits(payload.length, 8);
  for (let i = 0; i < payload.length; i++) {
    pushBits(payload[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const maxDataBits = dataCodewordsCount * 8;
  const termLen = Math.min(4, maxDataBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const dataBytes = new Uint8Array(dataCodewordsCount);
  let byteIdx = 0;
  for (let b = 0; b < bits.length; b += 8) {
    let val = 0;
    for (let k = 0; k < 8; k++) val = (val << 1) | bits[b + k];
    dataBytes[byteIdx++] = val;
  }
  const padPatterns = [0xec, 0x11];
  let padIdx = 0;
  while (byteIdx < dataCodewordsCount) {
    dataBytes[byteIdx++] = padPatterns[padIdx % 2];
    padIdx++;
  }

  // Split into RS blocks & interleave
  const blockSize = Math.floor(dataCodewordsCount / spec.blocks);
  const dataBlocks = [];
  const ecBlocks = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = dataBytes.subarray(b * blockSize, (b + 1) * blockSize);
    dataBlocks.push(slice);
    ecBlocks.push(computeRsRemainder(slice, spec.ecPerBlock));
  }

  const finalCodewords = [];
  for (let i = 0; i < blockSize; i++) {
    for (let b = 0; b < spec.blocks; b++) {
      finalCodewords.push(dataBlocks[b][i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (let b = 0; b < spec.blocks; b++) {
      finalCodewords.push(ecBlocks[b][i]);
    }
  }

  const streamBits = [];
  for (const cw of finalCodewords) {
    for (let i = 7; i >= 0; i--) streamBits.push((cw >> i) & 1);
  }
  const remainderZeroBits = spec.version >= 2 ? 7 : 0;
  for (let i = 0; i < remainderZeroBits; i++) streamBits.push(0);

  // Build base function-pattern grid
  const n = spec.size;
  const baseGrid = Array.from({ length: n }, () => Array(n).fill(0));
  const reserved = Array.from({ length: n }, () => Array(n).fill(false));

  const placeFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        baseGrid[r][c] = inOuter && (onBorder || inCore) ? 1 : 0;
        reserved[r][c] = true;
      }
    }
  };

  placeFinder(0, 0);
  placeFinder(0, n - 7);
  placeFinder(n - 7, 0);

  // Alignment patterns
  if (spec.align.length > 0) {
    for (const ar of spec.align) {
      for (const ac of spec.align) {
        if (reserved[ar][ac]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            baseGrid[ar + dr][ac + dc] = dist === 2 || dist === 0 ? 1 : 0;
            reserved[ar + dr][ac + dc] = true;
          }
        }
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    const dark = i % 2 === 0 ? 1 : 0;
    if (!reserved[6][i]) {
      baseGrid[6][i] = dark;
      reserved[6][i] = true;
    }
    if (!reserved[i][6]) {
      baseGrid[i][6] = dark;
      reserved[i][6] = true;
    }
  }

  // Dark module & reserve format info slots
  baseGrid[n - 8][8] = 1;
  reserved[n - 8][8] = true;
  writeFormatModules(baseGrid, reserved, 0);

  // Zig-zag bit placement
  let bitCursor = 0;
  let upward = true;
  for (let rightCol = n - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5; // skip vertical timing column
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (!reserved[r][c]) {
          baseGrid[r][c] = bitCursor < streamBits.length ? streamBits[bitCursor++] : 0;
        }
      }
    }
    upward = !upward;
  }

  // Choose lowest-penalty mask among 0..7 (ECC Level L => 0b01)
  let bestGrid = null;
  let bestPenalty = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseGrid.map((row) => [...row]);
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!reserved[r][c] && maskCondition(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    writeFormatModules(candidate, null, computeFormatBits(0b01, mask));
    const pen = scoreMaskPenalty(candidate);
    if (pen < bestPenalty) {
      bestPenalty = pen;
      bestGrid = candidate;
    }
  }

  return bestGrid;
}

export function renderQrSvg(text, { margin = 2 } = {}) {
  const matrix = encodeQrMatrix(text);
  const n = matrix.length;
  const total = n + margin * 2;
  const paths = [];

  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!matrix[r][c]) {
        c++;
        continue;
      }
      let run = 1;
      while (c + run < n && matrix[r][c + run]) {
        run++;
      }
      paths.push(`M${c + margin} ${r + margin}h${run}v1h-${run}z`);
      c += run;
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR-код для входа через Telegram"><rect width="${total}" height="${total}" fill="#fffef9"/><path d="${paths.join('')}" fill="#171610"/></svg>`;
}
