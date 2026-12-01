export type LightRead = { vis: number; red: number; green: number; off: number };

export type FrameRead = {
  counter?: { first: number; later: number; none: number } | null;
  gantry?: LightRead | null;
  pit?: LightRead | null;
};

export type Frame = {
  time: number;
  clock: string;
  note: string;
  picked: boolean;
  crop: 'corner' | 'whole' | 'zoom';
  /** For a zoomed picture: the square of the frame it shows (0..1), from Jev's light box. */
  box?: { left: number; top: number; right: number; bottom: number };
  sent: string;
  full: string;
  read: FrameRead;
};

export type Step = {
  n: number;
  kind: 'scan' | 'lights' | 'check';
  result: string;
  tokens: number;
  ms: number;
  frames: Frame[];
};

export type Race = {
  id: string;
  title: string;
  type: string;
  dateUtc: string | null;
  startName: string;
  startS: number;
  startClock: string;
  frame: number;
  fps: number;
  confidence: { before: number; after: number };
  model: string;
  requests: number;
  inputTokens: number;
  usd: number;
  tookMs: number;
  steps: Step[];
};
