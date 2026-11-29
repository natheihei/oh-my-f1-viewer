/**
 * A canvas that fills its tile at the screen's pixel ratio, and redraws only when its model or size changes.
 * A chart that can't shrink past a point says how large it draws for a given tile, and the canvas runs past
 * the tile by that much, where the host marks the cut.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isTvCanvasMode, TV_CANVAS_SCALE, type Ctx } from './draw';

export interface Box {
  width: number;
  height: number;
  /**
   * Too small for axes and labels, as in the suggestion strip: the chart draws only its marks there,
   * so the same view reads as a thumbnail.
   */
  compact: boolean;
}

/** Below either of these, in CSS pixels, a chart is compact. */
export const COMPACT_BELOW = { width: 300, height: 150 };

/**
 * For the small tiles that are mostly rows of text: they still read full down to 90 pixels high, so
 * they're compact only when narrow, as in the suggestion strip, or very short.
 */
export const compactSmall = ({ width, height }: Pick<Box, 'width' | 'height'>): boolean => width < COMPACT_BELOW.width || height < 90;

export type Draw<M> = (ctx: Ctx, model: M, box: Box) => void;

/**
 * The size `model` draws at in a tile of `box`: the tile itself while it fits, and more once the chart
 * has stopped shrinking. Never less than the tile.
 */
export type Extent<M> = (model: M, box: Box) => { width: number; height: number };

/** Where the pointer is over the chart, in the CSS pixels it draws in, or null once it leaves. */
export type Pointer = { x: number; y: number } | null;

interface Size {
  width: number;
  height: number;
  ratio: number;
}

/** Fonts load after the first paint: text drawn before then would stay in the fallback face. */
function useFontsReady(): boolean {
  const [ready, setReady] = useState(() => typeof document === 'undefined' || document.fonts?.status === 'loaded');
  useEffect(() => {
    if (ready) return;
    let live = true;
    void document.fonts.ready.then(() => live && setReady(true));
    return () => {
      live = false;
    };
  }, [ready]);
  return ready;
}

/** Tracks `[data-tv-mode="true"]` on the document so grid charts rescale immediately when TV Mode toggles. */
function useTvCanvasMode(): boolean {
  const [tv, setTv] = useState(isTvCanvasMode);
  useEffect(() => {
    if (typeof document === 'undefined' || !document.documentElement) return;
    const sync = () => setTv(isTvCanvasMode());
    sync();
    if (typeof MutationObserver === 'undefined') return;
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-tv-mode'] });
    return () => observer.disconnect();
  }, []);
  return tv;
}

/**
 * Draws `model` with `draw`, a function that doesn't change. Keep the model's reference until its data changes.
 * `extent`, also a function that doesn't change, lets the canvas be larger than the tile. `onPointer` hears
 * where the pointer is: a chart that names what's under it keeps the point in its model, and draws from it.
 * `onClick` hears a click, at the point it was made.
 */
export function ChartCanvas<M>({
  model,
  draw,
  extent,
  onPointer,
  onClick,
}: {
  model: M;
  draw: Draw<M>;
  extent?: Extent<M>;
  onPointer?: (point: Pointer) => void;
  onClick?: (point: { x: number; y: number }) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState<{ width: number; height: number } | null>(null);
  const [size, setSize] = useState<Size | null>(null);
  const fonts = useFontsReady();
  const tvMode = useTvCanvasMode();
  const inPreview = Boolean(box.current?.closest('.strip-view, .tv-draft-stage'));
  // Previews in the suggestion strip or hidden draft stage keep 1x scale; grid tiles take TV scale.
  const scale = tvMode && !inPreview ? TV_CANVAS_SCALE : 1;

  useLayoutEffect(() => {
    const frame = box.current;
    if (!frame) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.round(entry.contentRect.width);
      const height = Math.round(entry.contentRect.height);
      const ratio = window.devicePixelRatio || 1;
      setSize((s) => (s && s.width === width && s.height === height && s.ratio === ratio ? s : { width, height, ratio }));
    });
    observer.observe(frame);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx || !size || size.width === 0 || size.height === 0) return;
    const logicalWidth = size.width / scale;
    const logicalHeight = size.height / scale;
    const compact = size.width < COMPACT_BELOW.width || size.height < COMPACT_BELOW.height;
    const tile = { width: logicalWidth, height: logicalHeight, compact };
    const wanted = extent?.(model, tile);
    const width = Math.max(logicalWidth, Math.ceil(wanted?.width ?? 0));
    const height = Math.max(logicalHeight, Math.ceil(wanted?.height ?? 0));
    const cssWidth = Math.round(width * scale);
    const cssHeight = Math.round(height * scale);
    canvas.width = Math.round(cssWidth * size.ratio);
    canvas.height = Math.round(cssHeight * size.ratio);
    ctx.setTransform(size.ratio * scale, 0, 0, size.ratio * scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    setDrawn((d) => (d && d.width === cssWidth && d.height === cssHeight ? d : { width: cssWidth, height: cssHeight }));
    draw(ctx, model, { width, height, compact });
  }, [model, draw, extent, size, fonts, scale]);

  // The box is the tile, and the canvas is laid out at the size it draws: past the box when the chart asks.
  return (
    <div ref={box} className="chart-box">
      <canvas
        ref={ref}
        className="chart-canvas"
        data-tv-scale={scale}
        style={drawn ? { width: drawn.width, height: drawn.height } : undefined}
        onPointerMove={
          onPointer &&
          ((e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onPointer({ x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale });
          })
        }
        onPointerLeave={onPointer && (() => onPointer(null))}
        onClick={
          onClick &&
          ((e) => {
            const r = e.currentTarget.getBoundingClientRect();
            onClick({ x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale });
          })
        }
      />
    </div>
  );
}
