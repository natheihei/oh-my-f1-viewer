import { describe, expect, it } from 'vitest';
import { encodeQr, formatInfoBits, qrSvg, rsRemainder, versionInfoBits } from './qr';

describe('QR code generator', () => {
  it('computes valid Reed-Solomon remainders (zero syndrome on codeword)', () => {
    const data = new Uint8Array([0x10, 0x20, 0x0c, 0x56, 0x61, 0x80, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11, 0xec, 0x11]);
    const ec = rsRemainder(data, 10);
    expect(ec).toHaveLength(10);
    // Feeding [data || ec] back through rsRemainder must produce all zeros.
    const full = new Uint8Array(data.length + ec.length);
    full.set(data, 0);
    full.set(ec, data.length);
    expect([...rsRemainder(full, 10)]).toEqual(new Array(10).fill(0));
  });

  it('produces standard ISO format info bits for EC Level M', () => {
    // ISO/IEC 18004 Annex C Table C.1: EC Level M (00), masks 0..7
    const expected = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0];
    for (let mask = 0; mask < 8; mask++) {
      expect(formatInfoBits(mask)).toBe(expected[mask]);
    }
  });

  it('produces standard ISO version info bits for V7..V10', () => {
    // ISO/IEC 18004 Annex D Table D.1
    expect(versionInfoBits(7)).toBe(0x07c94);
    expect(versionInfoBits(8)).toBe(0x085bc);
    expect(versionInfoBits(9)).toBe(0x09a99);
    expect(versionInfoBits(10)).toBe(0x0a4d3);
  });

  it('places 7x7 finder patterns, timing strips, and dark module accurately', () => {
    const url = 'http://192.168.1.42:18780/?token=' + 'a'.repeat(64);
    const matrix = encodeQr(url);
    expect(matrix.version).toBeGreaterThanOrEqual(6);
    expect(matrix.size).toBe(17 + 4 * matrix.version);
    expect(matrix.modules).toHaveLength(matrix.size * matrix.size);

    const at = (r: number, c: number) => matrix.modules[r * matrix.size + c];

    // Check 7x7 finder pattern centers (3x3 dark) and borders in top-left, top-right, bottom-left
    const corners = [
      [0, 0],
      [0, matrix.size - 7],
      [matrix.size - 7, 0],
    ] as const;
    for (const [top, left] of corners) {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          const isBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const isCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          expect(at(top + dr, left + dc)).toBe(isBorder || isCenter ? 1 : 0);
        }
      }
    }

    // Timing patterns alternate starting with dark at index 8
    for (let i = 8; i < matrix.size - 8; i++) {
      expect(at(6, i)).toBe(i % 2 === 0 ? 1 : 0);
      expect(at(i, 6)).toBe(i % 2 === 0 ? 1 : 0);
    }

    // Dark module at (size - 8, 8)
    expect(at(matrix.size - 8, 8)).toBe(1);
  });

  it('renders a clean self-contained inline SVG with quiet zone and no external references', () => {
    const url = 'http://192.168.1.42:18780/?token=' + '0123456789abcdef'.repeat(4);
    const svg = qrSvg(url);
    const matrix = encodeQr(url);
    const total = matrix.size + 8;

    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg.endsWith('</svg>')).toBe(true);
    expect(svg).toContain(`viewBox="0 0 ${total} ${total}"`);
    expect(svg).toContain(`<rect width="${total}" height="${total}" fill="#ffffff"/>`);
    expect(svg).toContain('<path d="M');
    expect(svg).not.toContain('<image');
    expect(svg).not.toContain('href=');
    // Deterministic output
    expect(qrSvg(url)).toBe(svg);
  });

  it('supports short (V1) and long (V10) payloads and rejects oversized input', () => {
    expect(encodeQr('hello').version).toBe(1);
    expect(encodeQr('x'.repeat(200)).version).toBe(10);
    expect(() => encodeQr('x'.repeat(300))).toThrow(/too long/i);
  });
});
