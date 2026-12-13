import { join } from "node:path";
import { app } from "electron";
import { type DecodeRequest, prepareSource, ffmpegVersion as version } from "./FFmpeg";
import { MediaDecodeFailure, MediaLoadCancelled } from "./MediaElement";
import { onlyBasicRenderDriver } from "./VideoAcceleration";

const softwareOnly =
  process.platform === "win32" &&
  app
    .whenReady()
    .then(() => app.getGPUInfo("basic"))
    .then(onlyBasicRenderDriver, () => false);

const nativeDirectory = () =>
  app.isPackaged ? join(process.resourcesPath, "resources", "native") : null;

export const ffmpegVersion = () => version(nativeDirectory());

export async function decodeSource(input: Omit<DecodeRequest, "directory">, signal: AbortSignal) {
  try {
    return await prepareSource(
      {
        ...input,
        directory: nativeDirectory(),
        accelerate: !!input.accelerate && !(await softwareOnly),
      },
      signal,
    );
  } catch {
    if (signal.aborted) throw new MediaLoadCancelled("Playback request was cancelled");
    throw new MediaDecodeFailure("FFmpeg could not open this file");
  }
}
