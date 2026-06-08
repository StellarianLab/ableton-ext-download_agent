import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";

const execFileAsync = promisify(execFile);

// "ffmpeg" relies on PATH (works on any OS when installed). The rest are common
// fallback locations in case Live's process doesn't inherit the user's shell PATH.
const CANDIDATES = [
  "ffmpeg",
  "/opt/homebrew/bin/ffmpeg", // macOS Apple Silicon (Homebrew)
  "/usr/local/bin/ffmpeg",    // macOS Intel (Homebrew)
  "/usr/bin/ffmpeg",          // Linux
];

export async function findFfmpeg(): Promise<string | null> {
  for (const bin of CANDIDATES) {
    try {
      await execFileAsync(bin, ["-version"]);
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

export async function convertToWav(
  ffmpegBin: string,
  inputPath: string,
  outputDir: string,
): Promise<string> {
  const stem = path.basename(inputPath, path.extname(inputPath));
  const outputPath = path.join(outputDir, `${stem}.wav`);
  await execFileAsync(ffmpegBin, [
    "-i", inputPath,
    "-vn",               // drop video stream if present (e.g. MP4, WebM)
    "-c:a", "pcm_s16le",
    "-ar", "44100",
    "-y",                // overwrite if file already exists
    outputPath,
  ]);
  return outputPath;
}
