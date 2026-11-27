/**
 * Pure TypeScript ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1..10)
 * rendered directly as a crisp inline SVG with zero external dependencies or network requests.
 */

interface VersionSpec {
  version: number;
  size: number;
  /** Alignment pattern center coordinates (empty for V1). */
  alignment: readonly number[];
  /** Error correction codewords per block. */
  ecPerBlock: number;
  /** [blockCount, dataCodewordsPerBlock] groups for EC Level M. */
  groups: ReadonlyArray<readonly [number, number]>;
}

/** ISO/IEC 18004 Table 9 parameters for Error Correction Level M, Versions 1..10 (up to 213 UTF-8 bytes). */
const VERSIONS: readonly VersionSpec[] = [
  { version: 1, size: 21, alignment: [], ecPerBlock: 10, groups: [[1, 16]] },
  { version: 2, size: 25, alignment: [6, 18], ecPerBlock: 16, groups: [[1, 28]] },
  { version: 3, size: 29, alignment: [6, 22], ecPerBlock: 26, groups: [[1, 44]] },
  { version: 4, size: 33, alignment: [6, 26], ecPerBlock: 18, groups: [[2, 32]] },
  { version: 5, size: 37, alignment: [6, 30], ecPerBlock: 24, groups: [[2, 43]] },
  { version: 6, size: 41, alignment: [6, 34], ecPerBlock: 16, groups: [[4, 27]] },
  { version: 7, size: 45, alignment: [6, 22, 38], ecPerBlock: 18, groups: [[4, 31]] },
  { version: 8, size: 49, alignment: [6, 24, 42], ecPerBlock: 22, groups: [[2, 38], [2, 39]] },
  { version: 9, size: 53, alignment: [6, 26, 46], ecPerBlock: 22, groups: [[3, 36], [2, 37]] },
  { version: 10, size: 57, alignment: [6, 28, 50], ecPerBlock: 26, groups: [[4, 43], [1, 44]] },
];

// ---------------------------------------------------------------------------
// GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
// ---------------------------------------------------------------------------

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

/** Reed-Solomon generator polynomial of degree `ecLen`: prod_{i=0}^{ecLen-1} (x - alpha^i). */
function rsGenerator(ecLen: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < ecLen; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

/** Computes `ecLen` Reed-Solomon error-correction bytes for `data`. */
export function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGenerator(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecLen - 1; j++) rem[j] = rem[j + 1];
    rem[ecLen - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return rem;
}

// ---------------------------------------------------------------------------
// Data codeword encoding & interleaving
// ---------------------------------------------------------------------------

function totalDataCodewords(spec: VersionSpec): number {
  let sum = 0;
  for (const [count, dc] of spec.groups) sum += count * dc;
  return sum;
}

function chooseVersion(byteLen: number): VersionSpec {
  for (const spec of VERSIONS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const totalBits = totalDataCodewords(spec) * 8;
    // 4-bit mode indicator (0100 = Byte) + character count + payload
    if (4 + countBits + byteLen * 8 <= totalBits) return spec;
  }
  throw new Error(`QR payload too long (${byteLen} bytes; max supported is 213 bytes).`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const capacity = totalDataCodewords(spec);
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };

  // Byte mode indicator: 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) pushBits(b, 8);

  const capacityBits = capacity * 8;
  // Terminator: up to 4 zero bits
  const terminator = Math.min(4, capacityBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);

  const out = new Uint8Array(capacity);
  let byteIdx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    out[byteIdx++] = v;
  }

  // Alternating pad bytes 0xEC, 0x11
  let padToggle = 0;
  while (byteIdx < capacity) {
    out[byteIdx++] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return out;
}

function interleaveBlocks(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [count, dc] of spec.groups) {
    for (let b = 0; b < count; b++) {
      const slice = data.subarray(offset, offset + dc);
      offset += dc;
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
      if (dc > maxDataLen) maxDataLen = dc;
    }
  }

  const totalLen = data.length + ecBlocks.length * spec.ecPerBlock;
  const result = new Uint8Array(totalLen);
  let idx = 0;

  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result[idx++] = block[i];
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) result[idx++] = ec[i];
  }
  return result;
}

// ---------------------------------------------------------------------------
// Matrix construction, masking, format & version information
// ---------------------------------------------------------------------------

/** 15-bit format info for EC Level M (00) + mask (0..7), BCH(15,5) XOR 0x5412. */
export function formatInfoBits(mask: number): number {
  const data = (0b00 << 3) | (mask & 0b111);
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

/** 18-bit version info for Versions >= 7, Golay(18,6) with generator 0x1f25. */
export function versionInfoBits(version: number): number {
  let rem = version << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (version << 12) | rem;
}

function maskBit(mask: number, r: number, c: number): boolean {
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

function placeFunctionPatterns(spec: VersionSpec): { modules: Uint8Array; isFunc: Uint8Array } {
  const { size, alignment, version } = spec;
  const modules = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);

  const set = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    const i = r * size + c;
    modules[i] = dark ? 1 : 0;
    isFunc[i] = 1;
  };

  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        set(r, c, inOuter && (isBorder || isCenter));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  // Alignment patterns (skip corners that overlap finders)
  for (const ar of alignment) {
    for (const ac of alignment) {
      if ((ar === 6 && ac === 6) || (ar === 6 && ac === size - 7) || (ar === size - 7 && ac === 6)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          set(ar + dr, ac + dc, dist !== 1);
        }
      }
    }
  }

  // Reserve format info strips + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      set(8, i, false);
      set(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    set(8, i, false);
    set(i, 8, false);
  }
  set(size - 8, 8, true); // Dark module

  // Version info blocks for V7+
  if (version >= 7) {
    const bits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }

  return { modules, isFunc };
}

function writeFormatInfo(modules: Uint8Array, size: number, mask: number): void {
  const bits = formatInfoBits(mask);
  const bit = (i: number) => ((bits >>> i) & 1);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i++) modules[i * size + 8] = bit(i);
  modules[7 * size + 8] = bit(6);
  modules[8 * size + 8] = bit(7);
  modules[8 * size + 7] = bit(8);
  for (let i = 9; i < 15; i++) modules[8 * size + (14 - i)] = bit(i);

  // Copy 2: top-right & bottom-left
  for (let i = 0; i < 8; i++) modules[8 * size + (size - 1 - i)] = bit(i);
  for (let i = 8; i < 15; i++) modules[(size - 15 + i) * size + 8] = bit(i);
  modules[(size - 8) * size + 8] = 1; // Dark module
}

function placeDataBits(base: Uint8Array, isFunc: Uint8Array, size: number, codewords: Uint8Array): Uint8Array {
  const modules = new Uint8Array(base);
  const totalBits = codewords.length * 8;
  let bitIdx = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const pos = r * size + c;
        if (isFunc[pos]) continue;
        let dark = 0;
        if (bitIdx < totalBits) {
          dark = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        modules[pos] = dark;
      }
    }
    upward = !upward;
  }
  return modules;
}

function applyMask(unmasked: Uint8Array, isFunc: Uint8Array, size: number, mask: number): Uint8Array {
  const out = new Uint8Array(unmasked);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const pos = r * size + c;
      if (!isFunc[pos] && maskBit(mask, r, c)) out[pos] ^= 1;
    }
  }
  writeFormatInfo(out, size, mask);
  return out;
}

/** ISO/IEC 18004 Section 7.8.3.1 mask penalty score (lower is better). */
function penaltyScore(modules: Uint8Array, size: number): number {
  let score = 0;

  // Rule 1: adjacent modules in row/col with same color (5+ in a row)
  for (let r = 0; r < size; r++) {
    let runColor = modules[r * size];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      const v = modules[r * size + c];
      if (v === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      const v = modules[r * size + c];
      if (v === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = v;
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r * size + c];
      if (v === modules[r * size + c + 1] && v === modules[(r + 1) * size + c] && v === modules[(r + 1) * size + c + 1]) {
        score += 3;
      }
    }
  }

  // Rule 3: finder-like 1:1:3:1:1 patterns with 4 light modules on either side
  const isFinderLike = (get: (k: number) => number, start: number): boolean => {
    // 10111010000 or 00001011101
    const a =
      get(start) === 1 &&
      get(start + 1) === 0 &&
      get(start + 2) === 1 &&
      get(start + 3) === 1 &&
      get(start + 4) === 1 &&
      get(start + 5) === 0 &&
      get(start + 6) === 1 &&
      get(start + 7) === 0 &&
      get(start + 8) === 0 &&
      get(start + 9) === 0 &&
      get(start + 10) === 0;
    if (a) return true;
    return (
      get(start) === 0 &&
      get(start + 1) === 0 &&
      get(start + 2) === 0 &&
      get(start + 3) === 0 &&
      get(start + 4) === 1 &&
      get(start + 5) === 0 &&
      get(start + 6) === 1 &&
      get(start + 7) === 1 &&
      get(start + 8) === 1 &&
      get(start + 9) === 0 &&
      get(start + 10) === 1
    );
  };
  for (let r = 0; r < size; r++) {
    const row = (k: number) => modules[r * size + k];
    for (let c = 0; c <= size - 11; c++) if (isFinderLike(row, c)) score += 40;
  }
  for (let c = 0; c < size; c++) {
    const col = (k: number) => modules[k * size + c];
    for (let r = 0; r <= size - 11; r++) if (isFinderLike(col, r)) score += 40;
  }

  // Rule 4: balance of dark modules
  let dark = 0;
  for (let i = 0; i < modules.length; i++) dark += modules[i];
  const pct = (dark * 100) / modules.length;
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;

  return score;
}

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  /** Row-major array of 0 (light) / 1 (dark) of length `size * size`. */
  modules: Uint8Array;
}

/** Encodes UTF-8 `text` into a QR Code matrix (Byte mode, EC Level M). */
export function encodeQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = chooseVersion(bytes.length);
  const data = encodeDataCodewords(bytes, spec);
  const codewords = interleaveBlocks(data, spec);
  const { modules: base, isFunc } = placeFunctionPatterns(spec);
  const unmasked = placeDataBits(base, isFunc, spec.size, codewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestModules = unmasked;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = applyMask(unmasked, isFunc, spec.size, mask);
    const score = penaltyScore(candidate, spec.size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestModules = candidate;
    }
  }
  return { version: spec.version, size: spec.size, mask: bestMask, modules: bestModules };
}

/** Renders `text` as a self-contained, crisp inline SVG QR code with a 4-module quiet zone. */
export function qrSvg(text: string, options: { quietZone?: number } = {}): string {
  const quiet = options.quietZone ?? 4;
  const { size, modules } = encodeQr(text);
  const total = size + quiet * 2;
  const parts: string[] = [];

  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!modules[r * size + c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && modules[r * size + c]) c++;
      const run = c - start;
      parts.push(`M${start + quiet},${r + quiet}h${run}v1h-${run}z`);
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR code">`,
    `<rect width="${total}" height="${total}" fill="#ffffff"/>`,
    `<path d="${parts.join('')}" fill="#000000"/>`,
    `</svg>`,
  ].join('');
}
