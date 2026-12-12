import { join } from "node:path";
import { app } from "electron";
import { type DecodeRequest, prepareSource, ffmpegVersion as version } from "./FFmpeg";
import { MediaDecodeFailure, MediaLoadCancelled } from "./MediaElement";

const nativeDirectory = () =>
  app.isPackaged ? join(process.resourcesPath, "resources", "native") : null;

export const ffmpegVersion = () => version(nativeDirectory());

export async function decodeSource(input: Omit<DecodeRequest, "directory">, signal: AbortSignal) {
  try {
    return await prepareSource({ ...input, directory: nativeDirectory() }, signal);
  } catch {
    if (signal.aborted) throw new MediaLoadCancelled("Playback request was cancelled");
    throw new MediaDecodeFailure("FFmpeg could not open this file");
  }
}
