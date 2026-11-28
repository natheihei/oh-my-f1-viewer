/**
 * What each download is and how to install it, for the cards on /download and the next step on /download/started.
 */
import type { Target } from './release';

export type Os = 'mac' | 'windows' | 'linux';

export interface Download {
  target: Target;
  os: Os;
  label: string;
  title: string;
  button: string;
  body: string;
  command?: { before: string; fallback: string };
  updates: string;
}

export const DOWNLOADS: Download[] = [
  {
    target: 'mac',
    os: 'mac',
    label: 'MACOS · APPLE SILICON',
    title: 'macOS',
    button: 'Download .dmg',
    body: 'Drag it to Applications. It’s signed, and Apple has checked it for malware, so it opens like any other app. For M1 and later.',
    updates: 'Updates itself',
  },
  {
    target: 'windows',
    os: 'windows',
    label: 'WINDOWS · X64',
    title: 'Windows',
    button: 'Download .exe',
    body: 'Run it. It installs for you alone, with no admin prompt, and adds OMFV to the Start menu. It isn’t signed yet, so Windows warns the first time: More info, then Run anyway.',
    updates: 'Updates itself',
  },
  {
    target: 'appimage',
    os: 'linux',
    label: 'LINUX · X64',
    title: 'AppImage',
    button: 'Download .AppImage',
    body: 'Make it executable and run it. It needs FUSE 2: fuse2 on Arch, libfuse2 on Ubuntu.',
    command: { before: 'chmod +x ', fallback: 'omfv-….AppImage' },
    updates: 'Updates itself',
  },
  {
    target: 'pacman',
    os: 'linux',
    label: 'ARCH, OMARCHY · X64',
    title: 'pacman',
    button: 'Download .pacman',
    body: 'Installs to /opt, with OMFV in the app launcher.',
    command: { before: 'sudo pacman -U ', fallback: 'omfv-….pacman' },
    updates: 'Doesn’t update itself yet: install the next one the same way',
  },
];
