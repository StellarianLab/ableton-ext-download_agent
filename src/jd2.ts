import * as path from "node:path";

// JD2's "deprecated" RemoteAPI (Settings → Advanced → deprecatedapienabled = true).
// Runs on port 3128. Unlike the CNL2 ExternInterface (9666), this gives full
// control: crawl links, pick variants, start downloads, and read file paths.
const BASE = "http://127.0.0.1:3128";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// Audio file extensions, in preference order for picking a YouTube variant.
const AUDIO_PRIORITY = [".m4a", ".mp3", ".flac", ".aac", ".opus", ".ogg", ".wav", ".aiff"];
const AUDIO_EXTENSIONS = new Set(AUDIO_PRIORITY);
// Media we can hand to ffmpeg to extract audio if no audio-only variant exists.
const MEDIA_EXTENSIONS = new Set([...AUDIO_PRIORITY, ".mp4", ".mkv", ".webm", ".mov"]);

// POST a single-object parameter (queryLinks, queryPackages, addLinks).
async function rpcObject<T>(endpoint: string, param: object): Promise<T> {
  return rpc<T>(endpoint, JSON.stringify(param));
}

// POST positional parameters (moveToDownloadlist, removeLinks, forceDownload).
async function rpcParams<T>(endpoint: string, params: unknown[]): Promise<T> {
  return rpc<T>(endpoint, JSON.stringify({ params }));
}

// POST a no-argument method. Zero-arg methods reject a "{}" body with
// BAD_PARAMETERS — they require a completely empty body.
async function rpcVoid<T>(endpoint: string): Promise<T> {
  return rpc<T>(endpoint, "");
}

async function rpc<T>(endpoint: string, body: string): Promise<T> {
  const res = await fetch(`${BASE}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
  const text = await res.text();
  let json: { data?: T; type?: string };
  try {
    json = JSON.parse(text) as { data?: T; type?: string };
  } catch {
    throw new Error(`JD2 ${endpoint} → HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  // JD2 error responses carry a "type" field (e.g. BAD_PARAMETERS) AND a "data"
  // field holding the endpoint name — so presence of "data" alone is not success.
  if (json.type) {
    throw new Error(`JD2 ${endpoint} → ${json.type}`);
  }
  if (!res.ok || !("data" in json)) {
    throw new Error(`JD2 ${endpoint} → HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  return json.data as T;
}

// ── Types ───────────────────────────────────────────────────────────────────

interface LgLink {
  uuid: number;
  packageUUID: number;
  name: string;
  bytesTotal?: number;
  url?: string;
}

interface DlPackage {
  uuid: number;
  name: string;
  saveTo?: string;
  finished?: boolean;
  bytesLoaded?: number;
  bytesTotal?: number;
  status?: string;
}

interface DlLink {
  uuid: number;
  packageUUID: number;
  name: string;
  finished?: boolean;
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function launchJd2(): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);

  if (process.platform === "darwin") {
    await exec("open", ["-a", "JDownloader 2"]);
  } else if (process.platform === "win32") {
    const candidates = [
      "C:\\Program Files (x86)\\JDownloader 2.0\\JDownloader2.exe",
      "C:\\Program Files\\JDownloader 2.0\\JDownloader2.exe",
    ];
    for (const p of candidates) {
      try {
        await exec(p, []);
        return;
      } catch {
        // try next candidate
      }
    }
    throw new Error("Could not find JDownloader 2 executable. Launch it manually.");
  } else {
    // Linux fallback — JD2 installs itself as JDownloader2 in PATH on most distros
    await exec("sh", ["-c", "JDownloader2 &"]);
  }
}

export async function isRunning(): Promise<boolean> {
  try {
    const res = await fetch(`${BASE}/jdcheck.js`);
    if (!res.ok) return false;
    return (await res.text()).includes("jdownloader=true");
  } catch {
    return false;
  }
}

async function addLinks(url: string): Promise<void> {
  await rpcObject("/linkgrabberv2/addLinks", {
    links: url,
    packageName: `ableton-jdb-${Date.now()}`,
    autostart: false,
    overwritePackagizerRules: false,
  });
}

async function isCollecting(): Promise<boolean> {
  return rpcVoid<boolean>("/linkgrabberv2/isCollecting");
}

// Query ALL linkgrabber links (with their resolved URLs). We search across
// everything rather than a single package because JD2's clipboard monitoring
// often adds the link first, and the dupe manager then makes our own addLinks
// a no-op (no new package) — so we must find the link wherever it already is.
async function queryAllLgLinks(): Promise<LgLink[]> {
  return rpcObject<LgLink[]>("/linkgrabberv2/queryLinks", {
    bytesTotal: true,
    url: true,
  });
}

async function moveToDownloadlist(linkIds: number[], packageIds: number[]): Promise<void> {
  await rpcParams("/linkgrabberv2/moveToDownloadlist", [linkIds, packageIds]);
}

async function forceDownload(linkIds: number[], packageIds: number[]): Promise<void> {
  await rpcParams("/downloadcontroller/forceDownload", [linkIds, packageIds]);
}

async function queryDlPackages(): Promise<DlPackage[]> {
  return rpcObject<DlPackage[]>("/downloadsV2/queryPackages", {
    saveTo: true,
    finished: true,
    bytesLoaded: true,
    bytesTotal: true,
    status: true,
  });
}

async function queryDlLinks(packageUUIDs: number[]): Promise<DlLink[]> {
  return rpcObject<DlLink[]>("/downloadsV2/queryLinks", {
    packageUUIDs,
    finished: true,
  });
}

// Extract a YouTube video id from common URL forms (watch?v=, youtu.be/,
// shorts/, embed/, live/). Returns null for non-YouTube URLs.
function extractYouTubeId(url: string): string | null {
  const patterns = [
    /[?&]v=([A-Za-z0-9_-]{11})/,
    /youtu\.be\/([A-Za-z0-9_-]{11})/,
    /\/shorts\/([A-Za-z0-9_-]{11})/,
    /\/embed\/([A-Za-z0-9_-]{11})/,
    /\/live\/([A-Za-z0-9_-]{11})/,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m) return m[1]!;
  }
  return null;
}

// Pick the best audio link from a crawled package.
// Prefers audio-only variants (.m4a, .mp3, …); falls back to any media file
// (e.g. a direct .mp4) which ffmpeg can extract audio from. Skips thumbnails,
// descriptions, and subtitles (.jpg/.txt/.srt).
function pickAudioLink(links: LgLink[]): LgLink | undefined {
  const media = links.filter((l) =>
    MEDIA_EXTENSIONS.has(path.extname(l.name).toLowerCase()),
  );
  if (media.length === 0) return undefined;

  const audioOnly = media.filter((l) =>
    AUDIO_EXTENSIONS.has(path.extname(l.name).toLowerCase()),
  );
  const pool = audioOnly.length > 0 ? audioOnly : media;

  // Sort by extension preference, then by smallest size (avoid huge video).
  return pool.sort((a, b) => {
    const ra = AUDIO_PRIORITY.indexOf(path.extname(a.name).toLowerCase());
    const rb = AUDIO_PRIORITY.indexOf(path.extname(b.name).toLowerCase());
    const pa = ra === -1 ? 999 : ra;
    const pb = rb === -1 ? 999 : rb;
    if (pa !== pb) return pa - pb;
    return (a.bytesTotal ?? 0) - (b.bytesTotal ?? 0);
  })[0];
}

/**
 * Full flow: send URL to JD2, wait for crawl, select the audio variant,
 * download it, and return the absolute path to the finished file.
 */
export async function downloadAudio(
  url: string,
  signal: AbortSignal,
  onStatus: (msg: string, pct?: number) => Promise<void>,
): Promise<string> {
  // 1. Snapshot existing link uuids (fallback identifier for non-YouTube URLs
  //    that JD2's clipboard monitor didn't already add).
  const beforeLinkIds = new Set((await queryAllLgLinks()).map((l) => l.uuid));
  const ytId = extractYouTubeId(url);

  await onStatus("Sending link to JDownloader 2...", 4);
  signal.throwIfAborted();
  // Fire addLinks regardless. If clipboard monitoring already added this URL,
  // the dupe manager makes this a harmless no-op; we locate the link below by
  // matching its URL rather than relying on a brand-new package appearing.
  await addLinks(url);

  // 2. Wait for the crawl to finish, then locate our link(s).
  await onStatus("Analysing link (this can take a moment)...", 8);
  const crawlDeadline = Date.now() + 90_000;
  let candidates: LgLink[] = [];
  while (true) {
    if (Date.now() > crawlDeadline) {
      throw new Error(
        "Could not find the link in JDownloader after 90s.\n" +
        "Check that the URL is supported by JD2.",
      );
    }
    await sleep(1500);
    signal.throwIfAborted();

    const allLinks = await queryAllLgLinks();
    if (ytId) {
      // YouTube: match by video id embedded in the resolved url
      // (e.g. "youtubev2://<id>/..."). Works whether clipboard or we added it.
      candidates = allLinks.filter((l) => (l.url ?? "").includes(ytId));
    } else {
      // Other hosts: prefer links we just added (not in the before-snapshot);
      // fall back to any link whose url contains the input URL.
      candidates = allLinks.filter((l) => !beforeLinkIds.has(l.uuid));
      if (candidates.length === 0) {
        candidates = allLinks.filter((l) => (l.url ?? "").includes(url));
      }
    }

    // Stop once we have a usable media candidate and crawling has settled.
    if (candidates.length > 0 && pickAudioLink(candidates) && !(await isCollecting())) {
      break;
    }
  }

  // 3. Pick the audio variant.
  const audio = pickAudioLink(candidates);
  if (!audio) {
    throw new Error("No audio or media file found at that URL.");
  }
  const expectedName = audio.name;

  // 4. Snapshot download packages, then move + force-start our audio link.
  const beforeDlPkgs = new Set((await queryDlPackages()).map((p) => p.uuid));
  await onStatus(`Starting download: ${expectedName}`, 14);
  signal.throwIfAborted();
  await moveToDownloadlist([audio.uuid], [audio.packageUUID]);
  await sleep(800);
  try {
    // Force-start in case JD2's global downloads are paused. The link keeps the
    // same uuid when moved; its new download-package uuid we discover below.
    await forceDownload([audio.uuid], []);
  } catch {
    // Non-fatal: if forceDownload isn't accepted, normal autostart may handle it.
  }

  // 5. Find our new download package and poll until finished.
  const dlDeadline = Date.now() + 15 * 60_000;
  let savedFolder: string | undefined;
  while (true) {
    if (Date.now() > dlDeadline) {
      throw new Error("Download timed out after 15 minutes.");
    }
    await sleep(2000);
    signal.throwIfAborted();

    const dlPkgs = await queryDlPackages();
    const ourPkgs = dlPkgs.filter((p) => !beforeDlPkgs.has(p.uuid));
    // Match our link by name across the new packages.
    let pkg: DlPackage | undefined;
    for (const candidate of ourPkgs) {
      const dlLinks = await queryDlLinks([candidate.uuid]);
      if (dlLinks.some((l) => l.name === expectedName)) {
        pkg = candidate;
        break;
      }
    }
    if (!pkg) {
      await onStatus("Waiting for download to start...", 16);
      continue;
    }

    savedFolder = pkg.saveTo;
    if (pkg.bytesTotal && pkg.bytesTotal > 0) {
      const pct = Math.round((pkg.bytesLoaded ?? 0) / pkg.bytesTotal * 70) + 16;
      const mb = ((pkg.bytesLoaded ?? 0) / 1024 / 1024).toFixed(1);
      const total = (pkg.bytesTotal / 1024 / 1024).toFixed(1);
      await onStatus(`Downloading... ${mb} / ${total} MB`, pct);
    } else {
      await onStatus("Downloading...", undefined);
    }

    if (pkg.finished || pkg.status === "Finished") break;
  }

  if (!savedFolder) {
    throw new Error("Download finished but JD2 did not report a save location.");
  }
  return path.join(savedFolder, expectedName);
}
