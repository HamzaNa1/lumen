import { execFile, spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { app } from "electron";
import type { DecodeRequest, DecoderMessage, SourceInfo } from "../../decoder/worker";
import { MediaDecodeFailure, MediaLoadCancelled } from "./MediaElement";

const nativeDirectory = () => join(process.resourcesPath, "resources", "native");

export function decodeSource(
  input: Omit<DecodeRequest, "directory">,
  signal: AbortSignal,
  onCue: (cue: Exclude<DecoderMessage, SourceInfo>) => void,
  onFailure: (failure: Error) => void,
) {
  const directory = app.isPackaged ? nativeDirectory() : null;
  const child = directory
    ? spawn(
        join(directory, process.platform === "win32" ? "lumen-player.exe" : "lumen-player"),
        [],
        { windowsHide: true },
      )
    : spawn("bun", [join(import.meta.dirname, "../../src/decoder/worker.ts")], {
        windowsHide: true,
      });
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify({ ...input, directory })}\n`);
  const info = new Promise<SourceInfo>((resolve, reject) => {
    let ready = false;
    const stop = () => {
      child.stdin.end();
      child.stdout.destroy();
      reject(new MediaLoadCancelled("Playback request was cancelled"));
    };
    const timer = setTimeout(() => {
      reject(new Error("Timed out reading the media header"));
      stop();
    }, 15000);
    signal.addEventListener("abort", stop, { once: true });
    createInterface({ input: child.stderr }).on("line", (line) => {
      if (signal.aborted) return;
      let message: DecoderMessage;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.kind === "source") {
        clearTimeout(timer);
        ready = true;
        resolve(message);
      } else if (message.kind === "cue") onCue(message);
    });
    child.on("error", () => reject(new Error("Could not start the built-in player")));
    child.on("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return;
      const error = new MediaDecodeFailure("FFmpeg could not decode this file");
      if (!ready) reject(error);
      else if (code !== 0) onFailure(error);
    });
  });
  return {
    info,
    open: () => {
      child.stdin.write("play\n");
      return child.stdout;
    },
  };
}

export function ffmpegVersion(): Promise<string> {
  const name = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  return new Promise((resolve) => {
    execFile(
      app.isPackaged ? join(nativeDirectory(), name) : name,
      ["-version"],
      { windowsHide: true, timeout: 3000 },
      (_error, stdout) => {
        resolve(/ffmpeg version (\S+)/.exec(stdout)?.[1] ?? "Unavailable");
      },
    );
  });
}
