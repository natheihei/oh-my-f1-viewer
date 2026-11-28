/**
 * The latest app release, for the download page. The site and the app are released apart (docs/RELEASE.md), so the
 * page is built with the release that was latest then, read from its update feeds (fetchFeeds). Its script asks
 * GitHub's API again in the browser (fetchLatest) and moves the links on to a newer one, if there is one and the API
 * answers. A release's files are named by version, so neither can link to a fixed name.
 */

const RELEASES = 'https://github.com/natheihei/oh-my-f1-viewer/releases';

/** GitHub's API for the release marked latest. It answers browsers too (it sends CORS headers), with no token. */
export const LATEST_API = 'https://api.github.com/repos/natheihei/oh-my-f1-viewer/releases/latest';

/** Each file the page offers, by how the release names it (see `artifactName` in electron-builder.yml). */
export const TARGETS = {
  mac: /-mac-arm64\.dmg$/,
  windows: /-win-x64\.exe$/,
  appimage: /-linux-x86_64\.AppImage$/,
  pacman: /-linux-x64\.pacman$/,
} as const;
export type Target = keyof typeof TARGETS;

export interface File {
  name: string;
  /** Bytes */
  size: number;
  url: string;
}

export interface Release {
  /** "OMFV 20261121.1" */
  name: string;
  /** When it was published, ISO 8601 */
  published: string;
  /** Its page on GitHub, with the notes */
  url: string;
  files: Partial<Record<Target, File>>;
  sums?: File;
}

interface GitHubAsset {
  name: string;
  size: number;
  browser_download_url: string;
}
interface GitHubRelease {
  name: string | null;
  tag_name: string;
  published_at: string;
  html_url: string;
  assets: GitHubAsset[];
}

const file = (a: GitHubAsset): File => ({ name: a.name, size: a.size, url: a.browser_download_url });

/** Picks the files the page offers out of a release's, by name. */
function pick(assets: GitHubAsset[]): Release['files'] {
  const files: Release['files'] = {};
  for (const [target, pattern] of Object.entries(TARGETS) as [Target, RegExp][]) {
    const found = assets.find((a) => pattern.test(a.name));
    if (found) files[target] = file(found);
  }
  return files;
}

/** Reads GitHub's API answer. Used in the browser, so it stays plain. */
export function readRelease(json: GitHubRelease): Release {
  const sums = json.assets.find((a) => a.name === 'SHA256SUMS');
  return {
    name: json.name || json.tag_name,
    published: json.published_at,
    url: json.html_url,
    files: pick(json.assets),
    sums: sums && file(sums),
  };
}

/** Whether a URL is one of our release's files. Anything else isn't one of our downloads. */
export const isReleaseFile = (url: string | null | undefined): url is string =>
  !!url?.startsWith(`${RELEASES}/download/`);

/** The update feeds every release carries (electron/updates.ts reads them), with each file's name and size. */
const FEEDS = ['latest-mac.yml', 'latest.yml', 'latest-linux.yml'];

/** The files in a feed, and when it was made. Feeds are electron-builder's YAML, flat enough to read line by line. */
function readFeed(yml: string): { files: { name: string; size: number }[]; date?: string } {
  const files: { name: string; size: number }[] = [];
  let date: string | undefined;
  for (const line of yml.split('\n')) {
    const url = /^\s*- url: (.+)$/.exec(line);
    if (url) files.push({ name: url[1].trim(), size: 0 });
    const size = /^\s+size: (\d+)/.exec(line);
    if (size && files.length) files[files.length - 1].size = Number(size[1]);
    const made = /^releaseDate: '?([^']+)'?$/.exec(line);
    if (made) date = made[1].trim();
  }
  return { files, date };
}

/**
 * The latest release, from its update feeds. They're files on the release, not GitHub's API, so its rate limit doesn't
 * apply, which is why the build reads these. A browser can't: github.com sends no CORS headers. The release's tag is in
 * where /releases/latest/download/ redirects to, and every feed is then read from that one release.
 */
async function loadFeeds(): Promise<Release> {
  const head = await fetch(`${RELEASES}/latest/download/${FEEDS[0]}`, { redirect: 'manual' });
  const tag = /\/releases\/download\/([^/]+)\//.exec(head.headers.get('location') ?? '')?.[1];
  if (!tag) throw new Error(`GitHub answered ${head.status}, with no release to go to`);
  const base = `${RELEASES}/download/${tag}`;
  const feeds = await Promise.all(
    FEEDS.map(async (name) => {
      const res = await fetch(`${base}/${name}`);
      if (!res.ok) throw new Error(`${name}: GitHub answered ${res.status}`);
      return readFeed(await res.text());
    }),
  );
  const assets = feeds.flatMap((f) => f.files.map((x) => ({ ...x, browser_download_url: `${base}/${x.name}` })));
  return {
    // The release action titles it "OMFV" and the tag without its "app-"
    name: `OMFV ${tag.replace(/^app-/, '')}`,
    published: feeds.map((f) => f.date).find(Boolean) ?? '',
    url: `${RELEASES}/tag/${tag}`,
    files: pick(assets),
    sums: { name: 'SHA256SUMS', size: 0, url: `${base}/SHA256SUMS` },
  };
}

/** Keeps the answer, and forgets a failure so the next call tries again. The dev server renders a page on every load. */
function once(load: () => Promise<Release>): () => Promise<Release> {
  let kept: Promise<Release> | undefined;
  return () =>
    (kept ??= load().catch((err) => {
      kept = undefined;
      throw err;
    }));
}

/** The latest release as the site builds. */
export const fetchFeeds = once(loadFeeds);

/** The latest release from GitHub's API, for the browser. It allows 60 requests an hour from one address, with no token. */
export const fetchLatest = once(async () => {
  const res = await fetch(LATEST_API, { headers: { accept: 'application/vnd.github+json' } });
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return readRelease(await res.json());
});

/** "146 MB" */
export const megabytes = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

/** "21 Nov 2026", in UTC like the release's name */
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
