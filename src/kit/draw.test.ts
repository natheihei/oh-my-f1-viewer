import { afterEach, describe, expect, it, vi } from 'vitest';
import { dot, isTvCanvasMode, polyline, setFont, TV_DOT_BOOST, TV_STROKE_BOOST, type Ctx } from './draw';

function fakeCtx() {
  const calls: { arc: number[][] } = { arc: [] };
  const ctx = {
    font: '',
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
    setLineDash: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: (...args: number[]) => calls.arc.push(args),
  } as unknown as Ctx;
  return { ctx, calls };
}

function setDocumentTvMode(on: boolean) {
  (globalThis as { document?: unknown }).document = {
    documentElement: { dataset: { tvMode: on ? 'true' : 'false' } },
  };
}

describe('TV mode Canvas 2D typography and stroke boosts', () => {
  afterEach(() => {
    delete (globalThis as { document?: unknown }).document;
  });

  it('keeps normal font weight, stroke width, and dot radius when TV mode is off', () => {
    setDocumentTvMode(false);
    expect(isTvCanvasMode()).toBe(false);
    const { ctx, calls } = fakeCtx();
    setFont(ctx, 11, 400);
    expect(ctx.font.startsWith('400 11px')).toBe(true);
    polyline(ctx, [[0, 0], [10, 10]], { color: '#fff', width: 1.2 });
    expect(ctx.lineWidth).toBeCloseTo(1.2);
    dot(ctx, 5, 5, 4, '#fff');
    expect(calls.arc[0][2]).toBeCloseTo(4);
  });

  it('bumps minimum font weight to 500, boosts polyline strokes, and enlarges dots in TV mode', () => {
    setDocumentTvMode(true);
    expect(isTvCanvasMode()).toBe(true);
    const { ctx, calls } = fakeCtx();
    setFont(ctx, 11, 400);
    expect(ctx.font.startsWith('500 11px')).toBe(true);
    setFont(ctx, 11, 700);
    expect(ctx.font.startsWith('700 11px')).toBe(true);
    polyline(ctx, [[0, 0], [10, 10]], { color: '#fff', width: 1.2 });
    expect(ctx.lineWidth).toBeCloseTo(1.2 * TV_STROKE_BOOST);
    dot(ctx, 5, 5, 4, '#fff');
    expect(calls.arc[0][2]).toBeCloseTo(4 * TV_DOT_BOOST);
  });
});
