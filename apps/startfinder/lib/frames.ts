/**
 * Frames of the replay, taken from the window: the video is seeked to a frame and the picture is captured from the
 * page. That works for protected streams too, which can't be decoded outside the player. The window shows the
 * video at its own size, so a capture is the whole frame at full resolution: it is kept as it is, and what is sent
 * to Jev is cut from it and made smaller. Main process only.
 */
import type { BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { PlaybackInfo } from '@omfv/contracts/f1tv';

/** A region of the picture, as fractions of its width and height from the top left. */
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Frame {
  /** The video second the frame starts at. */
  time: number;
  /** Its number, counting frames from the start of the video. */
  index: number;
  jpeg: Buffer;
  width: number;
  height: number;
  /** Where the JPEG was written. */
  file: string;
  /** Where the whole frame it was cut from was written, at the size it was captured. */
  full: string;
}

/** What of a frame is kept: a region of the picture, or all of it, at a width in pixels. */
export interface View {
  box: Box | null;
  width: number;
  /** What its files are called. */
  name: string;
}

export const FULL_WIDTH = 1120;
/** The whole picture, as the start lights are read in. */
export const WHOLE: View = { box: null, width: FULL_WIDTH, name: 'whole' };

/**
 * The top left corner, where the lap counter is: a square a fifth of the picture wide, at the smallest size Jev
 * takes a picture in, 280 pixels a side. It reads the counter better there than in any whole picture.
 */
export const CORNER: View = { box: { left: 0, top: 0, right: 0.2, bottom: (0.2 * 16) / 9 }, width: 280, name: 'corner' };
/**
 * The top left quarter of the width and of the height, larger: for reading the digits of the session clock, which
 * the small corner gets wrong (17:55 as 11:55, 11:55 as 15:55).
 */
export const CLOCK_VIEW: View = { box: { left: 0, top: 0, right: 0.25, bottom: 0.25 }, width: 560, name: 'clock' };

/** `12:34.56`, or `1:02:03.45` from an hour on: how a video time is written for people and the model alike. */
export function clock(seconds: number, decimals = 2): string {
  const s = Math.max(0, seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = (s % 60).toFixed(decimals).padStart(decimals ? decimals + 3 : 2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

export class FrameSource {
  duration = 0;
  fps = 50;
  /** The stream's picture, in pixels. */
  sourceWidth = 0;
  sourceHeight = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** The frames whose whole picture is already written. */
  private readonly fulls = new Map<number, string>();
  private count = 0;

  constructor(
    private readonly win: BrowserWindow,
    private readonly dir: string,
  ) {
    fs.mkdirSync(dir, { recursive: true });
  }

  private js<T>(code: string): Promise<T> {
    return this.win.webContents.executeJavaScript(code, true) as Promise<T>;
  }

  async load(playback: PlaybackInfo): Promise<void> {
    const info = await this.js<{ duration: number; fps: number; width: number; height: number }>(`window.sf.load(${JSON.stringify(playback)})`);
    this.duration = info.duration;
    if (info.fps > 0) this.fps = Math.round(info.fps * 1000) / 1000;
    this.sourceWidth = info.width;
    this.sourceHeight = info.height;
  }

  get frameSec(): number {
    return 1 / this.fps;
  }

  get lastIndex(): number {
    return Math.max(0, Math.floor((this.duration - 0.5) * this.fps));
  }

  /** The number of the frame nearest `seconds`, kept inside the video. */
  indexAt(seconds: number): number {
    return Math.min(this.lastIndex, Math.max(0, Math.round(seconds * this.fps)));
  }

  timeOf(index: number): number {
    return Math.round((index / this.fps) * 1000) / 1000;
  }

  /** The frame with this number, whole or a region of it. One at a time: there's a single video to seek. */
  capture(index: number, view: View = WHOLE): Promise<Frame> {
    const job = this.queue.catch(() => null).then(() => this.take(index, view));
    this.queue = job;
    return job;
  }

  private async take(wanted: number, view: View): Promise<Frame> {
    const index = Math.min(this.lastIndex, Math.max(0, Math.round(wanted)));
    // The middle of the frame, so rounding can't land on its neighbour.
    const shown = await this.js<{ time: number; exact: boolean }>(`window.sf.seek(${(index + 0.5) / this.fps})`);
    if (shown.exact && Math.abs(shown.time - index / this.fps) > 0.75 / this.fps) {
      console.warn(`[frames] asked for frame ${index} (${this.timeOf(index)}s), the player shows ${shown.time}s`);
    }
    const rect = await this.js<{ x: number; y: number; width: number; height: number }>('window.sf.viewRect()');
    const captured = await this.win.webContents.capturePage(rect);
    if (captured.isEmpty()) throw new Error('The window gave no picture.');
    const all = captured.getSize();
    const time = this.timeOf(index).toFixed(2);
    // The whole frame, once, as captured: what every picture of this frame was cut from.
    let full = this.fulls.get(index);
    if (!full) {
      full = path.join(this.dir, `${time}_full_${all.width}x${all.height}.jpg`);
      fs.writeFileSync(full, captured.toJPEG(92));
      this.fulls.set(index, full);
    }
    let image = captured;
    if (view.box) {
      const x = Math.round(view.box.left * all.width);
      const y = Math.round(view.box.top * all.height);
      image = image.crop({ x, y, width: Math.round(view.box.right * all.width) - x, height: Math.round(view.box.bottom * all.height) - y });
    }
    if (image.getSize().width !== view.width) image = image.resize({ width: view.width, quality: 'best' });
    const size = image.getSize();
    const jpeg = image.toJPEG(88);
    this.count += 1;
    const file = path.join(this.dir, `${time}_${view.name}_${String(this.count).padStart(4, '0')}.jpg`);
    fs.writeFileSync(file, jpeg);
    return { time: this.timeOf(index), index, jpeg, width: size.width, height: size.height, file, full };
  }
}
