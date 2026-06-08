import * as os from "node:os";
import * as path from "node:path";
import {
  initialize,
  ClipSlot,
  type ActivationContext,
  type Handle,
} from "@ableton-extensions/sdk";

import { findFfmpeg, convertToWav } from "./ffmpeg.js";
import { isRunning, downloadAudio } from "./jd2.js";
import dialogHtml from "./dialog.html";

const ABLETON_SUPPORTED = new Set([".m4a", ".mp3", ".wav", ".aiff", ".flac"]);

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");

  void context.ui.registerContextMenuAction(
    "ClipSlot",
    "Download audio from URL...",
    "jdb.download",
  );

  context.commands.registerCommand(
    "jdb.download",
    (arg: unknown) => void download(context, arg as Handle),
  );
}

async function download(
  context: ReturnType<typeof initialize>,
  handle: Handle,
) {
  const clipSlot = context.getObjectFromHandle(handle, ClipSlot);

  // ── 1. Get URL from user ───────────────────────────────────────────────────
  let url: string;
  try {
    const raw = await context.ui.showModalDialog(
      `data:text/html,${encodeURIComponent(dialogHtml)}`,
      500,
      170,
    );
    const { url: input } = JSON.parse(raw) as { url: string | null };
    if (!input) return;
    url = input;
  } catch (e) {
    console.error("[jdb] Dialog error:", e);
    return;
  }

  // ── 2. Download → convert → import ────────────────────────────────────────
  let filePath: string | undefined;
  try {
    const result = await context.ui.withinProgressDialog(
      "Connecting to JDownloader 2...",
      { progress: 0 },
      async (update, signal) => {
        if (!(await isRunning())) {
          throw new Error(
            "JDownloader 2's API is not reachable on port 3128.\n" +
            "Make sure JD2 is open and the API is enabled:\n" +
            "JD2 → Settings → Advanced Settings → search 'deprecated' →\n" +
            "set deprecatedapienabled = true, then restart JD2.",
          );
        }

        // Hand the URL to JD2, wait for crawl + download, get the audio file path.
        const rawPath = await downloadAudio(url, signal, update);

        const ext = path.extname(rawPath).toLowerCase();
        const tempDir = context.environment.tempDirectory ?? os.tmpdir();

        // Try ffmpeg → WAV
        await update("Looking for ffmpeg...", 86);
        signal.throwIfAborted();
        const ffmpegBin = await findFfmpeg();

        if (ffmpegBin) {
          await update("Converting to WAV...", 89);
          signal.throwIfAborted();
          const wavPath = await convertToWav(ffmpegBin, rawPath, tempDir);
          await update("Importing into Ableton...", 96);
          return wavPath;
        }

        // No ffmpeg — use original if Ableton can read it directly
        if (!ABLETON_SUPPORTED.has(ext)) {
          throw new Error(
            `ffmpeg is required to convert ${ext} files.\n` +
            "Install it with: brew install ffmpeg",
          );
        }

        console.warn(
          `[jdb] ffmpeg not found — importing ${ext} directly. ` +
          "For WAV output: brew install ffmpeg",
        );
        await update("Importing into Ableton...", 96);
        return rawPath;
      },
    );

    filePath = result as string | undefined;
  } catch (e) {
    console.error("[jdb] Download failed:", e);
    // Show the error to the user since there's no other way to surface it
    const msg = e instanceof Error ? e.message : String(e);
    const errorHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8">
<style>
  html { background: hsl(0,0%,21%); color: hsl(0,0%,71%); font-family: sans-serif;
         font-size: 12px; height: 100%; }
  body { height: 100%; display: flex; align-items: center; justify-content: center;
         padding: 1.5em; margin: 0; }
  .wrap { display: flex; flex-direction: column; gap: 1em; width: 100%; }
  pre { white-space: pre-wrap; background: hsl(0,0%,12%); padding: 0.75em;
        border: 1px solid hsl(0,0%,7%); line-height: 1.4; }
  button { background: hsl(0,0%,16%); color: hsl(0,0%,71%); border: 1px solid hsl(0,0%,7%);
           height: 22px; padding: 0 1em; border-radius: 1em; cursor: pointer;
           font: inherit; align-self: flex-end; }
</style></head><body>
<div class="wrap">
  <pre>${msg.replace(/</g, "&lt;")}</pre>
  <button onclick="(window.webkit?.messageHandlers?.live??window.chrome?.webview)?.postMessage({method:'close_and_send',params:['']})">Close</button>
</div></body></html>`;
    try {
      await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(errorHtml)}`,
        500,
        220,
      );
    } catch {
      // ignore
    }
    return;
  }

  if (!filePath) return;

  // ── 3. Copy into project & place as audio clip ─────────────────────────────
  try {
    const imported = await context.resources.importIntoProject(filePath);
    await clipSlot.createAudioClip({ filePath: imported, isWarped: false });
  } catch (e) {
    console.error("[jdb] Failed to create audio clip:", e);
  }
}
