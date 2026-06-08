import * as os from "node:os";
import * as path from "node:path";
import {
  initialize,
  AudioTrack,
  ClipSlot,
  type ActivationContext,
  type Handle,
} from "@ableton-extensions/sdk";

import { findFfmpeg, convertToWav } from "./ffmpeg.js";
import { isRunning, launchJd2, downloadAudio } from "./jd2.js";
import dialogHtml from "./dialog.html";
import launchDialogHtml from "./jd2-launch-dialog.html";

const ABLETON_SUPPORTED = new Set([".m4a", ".mp3", ".wav", ".aiff", ".flac"]);

interface ArrangementSelection {
  selected_lanes: Handle[];
  time_selection_start: number;
  time_selection_end: number;
}

export function activate(activation: ActivationContext) {
  const context = initialize(activation, "1.0.0");

  // Session view — fires for all clip slots; MIDI track case handled at runtime
  void context.ui.registerContextMenuAction(
    "ClipSlot",
    "Download audio from URL...",
    "jdb.download.session",
  );

  // Arrangement view — SDK only fires this on audio tracks
  void context.ui.registerContextMenuAction(
    "AudioTrack.ArrangementSelection",
    "Download audio from URL...",
    "jdb.download.arrangement",
  );

  context.commands.registerCommand("jdb.download.session", (arg: unknown) => {
    const clipSlot = context.getObjectFromHandle(arg as Handle, ClipSlot);
    const audioTrack = findAudioTrackForSlot(context, clipSlot);
    if (!audioTrack) {
      void showError(context, "This action is only available on audio tracks.");
      return;
    }
    void downloadToSession(context, clipSlot);
  });

  context.commands.registerCommand("jdb.download.arrangement", (arg: unknown) => {
    const sel = arg as ArrangementSelection;
    const firstLane = sel.selected_lanes[0];
    if (!firstLane) return;
    const audioTrack = context.getObjectFromHandle(firstLane, AudioTrack);
    void downloadToArrangement(
      context,
      audioTrack,
      sel.time_selection_start,
      sel.time_selection_end,
    );
  });
}

type Context = ReturnType<typeof initialize>;

function findAudioTrackForSlot(context: Context, clipSlot: ClipSlot): AudioTrack | null {
  for (const track of context.application.song.tracks) {
    if (!(track instanceof AudioTrack)) continue;
    for (const slot of track.clipSlots) {
      if (slot === clipSlot) return track;
    }
  }
  return null;
}

async function downloadToSession(context: Context, clipSlot: ClipSlot) {
  const filePath = await downloadCore(context);
  if (!filePath) return;
  try {
    const imported = await context.resources.importIntoProject(filePath);
    await clipSlot.createAudioClip({ filePath: imported, isWarped: false });
  } catch (e) {
    console.error("[jdb] Failed to create audio clip:", e);
  }
}

async function downloadToArrangement(
  context: Context,
  audioTrack: AudioTrack,
  startTime: number,
  _endTime: number,
) {
  const filePath = await downloadCore(context);
  if (!filePath) return;
  try {
    const imported = await context.resources.importIntoProject(filePath);
    // Duration omitted — SDK caps to the file's natural length
    await audioTrack.createAudioClip({ filePath: imported, startTime, isWarped: false });
  } catch (e) {
    console.error("[jdb] Failed to create arrangement clip:", e);
  }
}

// Returns the local path to the downloaded (and optionally converted) audio file,
// or undefined if the user cancelled or an error was shown.
async function downloadCore(context: Context): Promise<string | undefined> {
  // ── 1. Get URL from user ───────────────────────────────────────────────────
  let url: string;
  try {
    const raw = await context.ui.showModalDialog(
      `data:text/html,${encodeURIComponent(dialogHtml)}`,
      500,
      170,
    );
    const { url: input } = JSON.parse(raw) as { url: string | null };
    if (!input) return undefined;
    url = input;
  } catch (e) {
    console.error("[jdb] Dialog error:", e);
    return undefined;
  }

  // ── 2. Ensure JD2 is running ───────────────────────────────────────────────
  if (!(await isRunning())) {
    try {
      const raw = await context.ui.showModalDialog(
        `data:text/html,${encodeURIComponent(launchDialogHtml)}`,
        460,
        140,
      );
      const { action } = JSON.parse(raw) as { action: "launch" | "cancel" };
      if (action !== "launch") return undefined;
    } catch {
      return undefined;
    }

    // User clicked Launch — open JD2, then poll until it responds
    try {
      await launchJd2();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await showError(context, `Could not launch JDownloader 2:\n${msg}`);
      return undefined;
    }

    let jd2Ready = false;
    try {
      await context.ui.withinProgressDialog(
        "Waiting for JDownloader 2 to start...",
        { progress: 0 },
        async (update, signal) => {
          const deadline = Date.now() + 30_000;
          let pct = 0;
          while (!jd2Ready) {
            if (Date.now() > deadline) {
              throw new Error(
                "JDownloader 2 did not respond within 30 seconds.\n" +
                "Make sure it has started and the deprecated API is enabled.",
              );
            }
            await new Promise<void>((r) => setTimeout(r, 2000));
            signal.throwIfAborted();
            pct = Math.min(pct + 10, 90);
            await update("Waiting for JDownloader 2 to start...", pct);
            if (await isRunning()) {
              jd2Ready = true;
            }
          }
        },
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await showError(context, msg);
      return undefined;
    }

    if (!jd2Ready) return undefined;
  }

  // ── 3. Download → convert ─────────────────────────────────────────────────
  let filePath: string | undefined;
  try {
    const result = await context.ui.withinProgressDialog(
      "Connecting to JDownloader 2...",
      { progress: 0 },
      async (update, signal) => {
        const rawPath = await downloadAudio(url, signal, update);

        const ext = path.extname(rawPath).toLowerCase();
        const tempDir = context.environment.tempDirectory ?? os.tmpdir();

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
    const msg = e instanceof Error ? e.message : String(e);
    await showError(context, msg);
    return undefined;
  }

  return filePath;
}

async function showError(context: Context, msg: string) {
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
}
