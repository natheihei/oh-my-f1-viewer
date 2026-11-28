/**
 * The cards on /download. Linux has no file of its own here: its card goes to the release page, where the AppImage and
 * the pacman package are, for Linux users to pick from.
 */
import type { Target } from './release';

export type Os = 'mac' | 'windows' | 'linux';

export interface Download {
  /** The file the button downloads. Without one, the button opens the release page */
  target?: Target;
  os: Os;
  label: string;
  title: string;
  button: string;
}

export const DOWNLOADS: Download[] = [
  {
    target: 'mac',
    os: 'mac',
    label: 'MACOS · APPLE SILICON',
    title: 'macOS',
    button: 'Download .dmg',
  },
  {
    target: 'windows',
    os: 'windows',
    label: 'WINDOWS · X64',
    title: 'Windows',
    button: 'Download .exe',
  },
  {
    os: 'linux',
    label: 'LINUX · X64',
    title: 'Linux',
    button: 'Open the release page',
  },
];
