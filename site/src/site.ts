/** The repo on GitHub, where "Star on GitHub" goes. */
export const REPO_HREF = 'https://github.com/natheihei/oh-my-f1-viewer';

/** OMFV on X, for new features and tips. The app's `/help` links it too, from shared/release.ts: change both. */
export const X_HREF = 'https://x.com/OhMyF1Viewer';

/** The Discord server's invite. Until it's set, the page shows no Discord link. The app's `/help` links it too, from shared/release.ts: change both. */
export const DISCORD_HREF: string = 'https://discord.gg/HUE7n4rXwk';

/** Every release on GitHub, with its notes, for following along there. */
export const RELEASES_HREF = `${REPO_HREF}/releases`;

/** Where "Download" goes: the page with a link to each file in the latest release. */
export const DOWNLOAD_HREF = '/download';

/** Where a download button goes: it starts the download there, and asks you to stay in touch. */
export const STARTED_HREF = '/download/started';

/** sessionStorage key: the file a download button was clicked for, handed from /download to /download/started. */
export const STARTED_FILE_KEY = 'omfv-download-file';

/** What the release builds for. See docs/RELEASE.md. */
export const PLATFORMS = 'macOS (Apple silicon), Windows and Linux';
