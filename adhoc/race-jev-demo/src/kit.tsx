import React from 'react';
import { Easing, interpolate } from 'remotion';
import { C, MONO } from './theme';

export const ease = Easing.bezier(0.2, 0, 0, 1);

/** 0→1 over [a, b], eased and clamped. */
export const prog = (t: number, a: number, b: number) =>
  interpolate(t, [a, b], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp', easing: ease });

export type Rect = { x: number; y: number; w: number; h: number };
export const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
export const lerpRect = (a: Rect, b: Rect, p: number): Rect => ({
  x: lerp(a.x, b.x, p),
  y: lerp(a.y, b.y, p),
  w: lerp(a.w, b.w, p),
  h: lerp(a.h, b.h, p),
});

export const pct = (v: number) => (v >= 0.995 ? '1.00' : v.toFixed(2));

/** OMFV's helmet: a prompt (`>` and a block cursor) in the visor. From icons/omfv-logo.svg. */
export const Helmet: React.FC<{ size: number }> = ({ size }) => (
  <svg width={size} height={size} viewBox="25 25 142 142">
    <path
      fill="#161616"
      stroke={C.ink}
      strokeWidth={7}
      strokeLinejoin="round"
      d="M96 33.5C136 33.5 158.5 61 158.5 98L158.5 122C158.5 144 145 156.5 124 156.5L68 156.5C47 156.5 33.5 144 33.5 122L33.5 98C33.5 61 56 33.5 96 33.5Z"
    />
    <rect fill={C.ink} x={48} y={78} width={96} height={44} rx={18} />
    <path fill={C.accent} d="M68 88L78.08 88L90.08 100L78.08 112L68 112L80 100Z" />
    <rect fill="#0d0d0d" x={103} y={88} width={13} height={24} />
    <rect fill={C.ink} x={80} y={137} width={32} height={6} />
  </svg>
);

export const Abs: React.FC<React.PropsWithChildren<{ style?: React.CSSProperties }>> = ({ children, style }) => (
  <div style={{ position: 'absolute', fontFamily: MONO, ...style }}>{children}</div>
);

/** A labelled horizontal probability bar, as the app's chrome draws one: square, hairline track, one row tall. */
export const BarRow: React.FC<{
  label: string;
  value: number;
  color: string;
  grow: number;
  width: number;
  size?: number;
  labelW?: number;
  strong?: boolean;
}> = ({ label, value, color, grow, width, size = 15, labelW, strong }) => {
  const lw = labelW ?? size * 3.4;
  const vw = size * 3;
  const barW = width - lw - vw;
  const bh = Math.round(size * 0.75);
  return (
    <div style={{ display: 'flex', alignItems: 'center', height: size * 1.75, width, fontSize: size, fontFamily: MONO }}>
      <div style={{ width: lw, whiteSpace: 'nowrap' }}>
        {/* A choice Jev picked (0.5 or more) is boxed. Every label keeps the same padding, pulled back to line up with
            the heading, so none shifts when the box comes and goes. */}
        <span
          style={{
            marginLeft: -6,
            padding: '0 6px',
            ...(value >= 0.5 ? { background: C.ink, color: C.black } : { color: strong ? C.ink : C.dim }),
          }}
        >
          {label}
        </span>
      </div>
      <div style={{ position: 'relative', width: barW, height: bh, background: C.quiet, boxShadow: `inset 0 0 0 1px ${C.line}` }}>
        <div style={{ position: 'absolute', left: 0, top: 0, bottom: 0, width: barW * value * grow, background: color }} />
      </div>
      <div
        style={{
          width: vw,
          textAlign: 'right',
          color: value >= 0.5 ? C.ink : C.mute,
          fontVariantNumeric: 'tabular-nums',
          opacity: grow > 0.6 ? 1 : 0,
        }}
      >
        {pct(value)}
      </div>
    </div>
  );
};

/** The sign-off in the bottom-left corner. */
export const Brand: React.FC<{ opacity?: number }> = ({ opacity = 1 }) => (
  <Abs style={{ left: 40, bottom: 36, display: 'flex', alignItems: 'center', gap: 14, fontSize: 22, color: C.dim, opacity }}>
    <Helmet size={40} />
    <span style={{ color: C.ink }}>@OhMyF1Viewer</span>
  </Abs>
);
