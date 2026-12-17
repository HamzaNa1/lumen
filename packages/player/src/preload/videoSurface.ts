import { FrameClock } from "@lumen/client/frame-clock";
import type { MediaCommand, MediaReply, MediaSample, WatchStatus } from "@lumen/contracts";
import { ipcRenderer } from "electron";
import Hls from "hls.js";
import type { PlayerBridge } from "../shared/bridge";
import { attachFragments, type FragmentController } from "./fragmentStream";
import { manageSuperResolution } from "./superResolution";
import { connectWatchAudio } from "./watchAudio";

let current: HTMLVideoElement | null = null;
let watchAudio: AudioContext | null = null;
let watching = false;

async function enableWatchAudio(video: HTMLVideoElement) {
  if (watchAudio) return;
  try {
    const context = new AudioContext();
    watchAudio = context;
    const { output } = await connectWatchAudio(video, context);
    output.connect(context.destination);
  } catch {
    // A missing audio device or unavailable worklet must leave native playback usable.
    if (video === current) {
      void watchAudio?.close();
      watchAudio = null;
    }
  }
}

ipcRenderer.on("watch:state", (_event, status: WatchStatus) => {
  const active = !!status.group?.playback;
  if (active && !watching && current) void enableWatchAudio(current);
  watching = active;
});

let hls: Hls | null = null;
let upscale: boolean | null = null;
let superResolution: ReturnType<typeof manageSuperResolution> | null = null;
let hdr = false;

ipcRenderer.on("player:allow-super-resolution", (_event, enabled: boolean) => {
  upscale = enabled;
  if (superResolution) superResolution.setEnabled(enabled);
  else if (current) superResolution = manageSuperResolution(current, hdr, enabled);
});

let fragments: FragmentController | null = null;
let generation = 0;
let lastPause = 0;
let cancelLoad: (() => void) | null = null;
let failActive: ((error: "network" | "decode") => void) | null = null;
let subtitleListener: Parameters<PlayerBridge["onSubtitle"]>[0] | undefined;
export const onSubtitle: PlayerBridge["onSubtitle"] = (listener) => {
  subtitleListener = listener;
  return () => {
    if (subtitleListener === listener) subtitleListener = undefined;
  };
};

function contains(ranges: TimeRanges, position: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= position && position < ranges.end(i)) return true;
  }
  return false;
}

const clock = new FrameClock();

function measureFrames(video: HTMLVideoElement) {
  const present: VideoFrameRequestCallback = (_, frame) => {
    if (current !== video) return;
    if (!video.seeking) clock.present(frame);
    if (clock.frameRate === null) video.requestVideoFrameCallback(present);
  };
  video.requestVideoFrameCallback(present);
}

let baseline: { time: number; frames: number } | null = null;
let outputFrameRate: number | null = null;

const resetRate = () => {
  baseline = null;
  outputFrameRate = null;
};

const sample = (video: HTMLVideoElement, includeLayout = false): MediaSample => {
  const quality = video.getVideoPlaybackQuality();
  if (video.paused || video.seeking || !video.videoWidth) resetRate();
  else {
    const time = performance.now();
    const frames = quality.totalVideoFrames - quality.droppedVideoFrames;
    if (!baseline) baseline = { time, frames };
    else if (time - baseline.time >= 1000) {
      outputFrameRate = (1000 * (frames - baseline.frames)) / (time - baseline.time);
      baseline = { time, frames };
    }
  }
  return {
    position: video.currentTime,
    duration: Number.isFinite(video.duration) ? video.duration : null,
    paused: video.paused,
    ended: video.ended,
    seeking: video.seeking,
    starved: video.readyState < video.HAVE_FUTURE_DATA && !video.ended && !video.seeking,
    readyState: video.readyState,
    networkState: video.networkState,
    speed: video.playbackRate,
    ranges: Array.from({ length: video.buffered.length }, (_, i) => ({
      startSeconds: video.buffered.start(i),
      endSeconds: video.buffered.end(i),
    })),
    width: video.videoWidth,
    height: video.videoHeight,
    playerWidth: includeLayout ? video.clientWidth : 0,
    playerHeight: includeLayout ? video.clientHeight : 0,
    superResolutionTarget: superResolution?.target ?? null,
    dropped: quality.droppedVideoFrames,
    corrupted: quality.corruptedVideoFrames,
    outputFrameRate,
    frameRate: clock.frameRate,
  };
};

export const releaseVideoSurface = () => {
  cancelLoad?.();
  cancelLoad = null;
  const video = current;
  current = null;
  superResolution?.close();
  superResolution = null;
  void watchAudio?.close();
  watchAudio = null;
  clock.reset();
  resetRate();
  subtitleListener?.(null);
  hls?.destroy();
  hls = null;
  fragments?.stop();
  fragments = null;
  failActive = null;
  if (!video) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
  video.remove();
};

const send = (reply: MediaReply) => ipcRenderer.send("media:reply", reply);

// Chromium starts its AudioService lazily on the first media load (~170 ms on macOS).
// Pre-loading a 50 ms silent MP4 in a detached muted element warms it during idle startup.
const WARMUP_AUDIO_BASE64 =
  "AAAAHGZ0eXBpc29tAAACAGlzb21pc28ybXA0MQAAAx5tb292AAAAbG12aGQAAAAAAAAAAAAAAAAAALuAAAAJYAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAACSXRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAJYAAAAAAAAAAAAAAAAQEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAACRlZHRzAAAAHGVsc3QAAAAAAAAAAQAACWAAAAQAAAEAAAAAAcFtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAANYFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAAFsbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAEwc3RibAAAAH5zdHNkAAAAAAAAAAEAAABubXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAA2ZXNkcwAAAAADgICAJQABAASAgIAXQBUAAAAAAfQAAAARFQWAgIAFEZBW5QAGgICAAQIAAAAUYnRydAAAAAAAAfQAAAARFQAAACBzdHRzAAAAAAAAAAIAAAADAAAEAAAAAAEAAAFgAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAEAAAAAQAAACRzdHN6AAAAAAAAAAAAAAAEAAAAFQAAAAYAAAAGAAAABgAAABRzdGNvAAAAAAAAAAEAAANKAAAAGnNncGQBAAAAcm9sbAAAAAIAAAAB//8AAAAcc2JncAAAAAByb2xsAAAAAQAAAAQAAAABAAAAYXVkdGEAAABZbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAbWRpcmFwcGwAAAAAAAAAAAAAAAAsaWxzdAAAACSpdG9vAAAAHGRhdGEAAAABAAAAAExhdmY2My4xLjEwMgAAAAhmcmVlAAAAL21kYXTcAExhdmM2My4xLjEwMgBCIAjBGDghEARgjBwhEARgjBwhEARgjBw=";

function warmAudioService() {
  const audio = document.createElement("audio");
  audio.muted = true;
  audio.preload = "auto";
  const url = URL.createObjectURL(
    new Blob([Buffer.from(WARMUP_AUDIO_BASE64, "base64")], { type: "audio/mp4" }),
  );
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    URL.revokeObjectURL(url);
  };
  const timer = setTimeout(finish, 2000);
  audio.addEventListener("loadeddata", finish, { once: true });
  audio.addEventListener("error", finish, { once: true });
  audio.src = url;
  audio.load();
}

if (document.readyState === "loading")
  window.addEventListener("DOMContentLoaded", warmAudioService, { once: true });
else setTimeout(warmAudioService, 0);

ipcRenderer.on("media:command", (_event, revision: number, id: number, command: MediaCommand) => {
  if (command.kind === "supports") {
    const supported = command.fragmented
      ? MediaSource.isTypeSupported(command.type)
      : document.createElement("video").canPlayType(command.type) !== "";
    return send({ generation: revision, id, sample: null, supported });
  }
  const reply = (
    error?: MediaReply["error"],
    estimatedAvSyncSeconds?: number,
    includeLayout = false,
  ) => {
    const value = current && !error ? sample(current, includeLayout) : null;
    if (value && estimatedAvSyncSeconds !== undefined)
      value.estimatedAvSyncSeconds = estimatedAvSyncSeconds;
    send({ generation: revision, id, sample: value, ...(error ? { error } : {}) });
  };
  if (command.kind === "load") {
    releaseVideoSurface();
    generation = revision;
    const element = document.querySelector("[data-lumen-video-surface]");
    if (!element) return reply("unloaded");
    const video = document.createElement("video");
    current = video;
    if (command.measureFrames) measureFrames(video);
    video.style.cssText =
      "width:100%;height:100%;display:block;object-fit:contain;pointer-events:none";
    video.playsInline = true;
    video.preload = "auto";
    video.volume = command.volume / 100;
    video.muted = command.muted;
    video.defaultPlaybackRate = command.speed;
    // Chromium drops samples switching between native time stretching and passthrough at 1x.
    video.crossOrigin = "anonymous";
    video.preservesPitch = false;
    element.replaceChildren(video);
    hdr = command.hdr;
    if (upscale !== null) superResolution = manageSuperResolution(video, hdr, upscale);
    if (watching || command.speed !== 1) void enableWatchAudio(video);
    let loading = true;
    cancelLoad = () => {
      if (loading) reply("cancelled");
      loading = false;
    };
    const fail = (error: "network" | "decode") => {
      if (current !== video) return;
      if (failActive) {
        const activeFail = failActive;
        failActive = null;
        activeFail(error);
        return;
      }
      if (loading) reply(error);
      else send({ generation: revision, id: 0, sample: null, error });
      loading = false;
    };
    video.onerror = () =>
      fail(video.error?.code === MediaError.MEDIA_ERR_NETWORK ? "network" : "decode");
    let pendingStart = !command.adaptive && command.position > 0;
    const seekToStart = () => {
      if (!pendingStart || !loading || !video.readyState) return;
      // The first MP4 fragment may contain only preroll. Chromium can clamp an
      // early seek to zero before the fragment containing the target has arrived.
      if (fragments && !contains(video.buffered, command.position)) return;
      pendingStart = false;
      video.currentTime = command.position;
    };
    video.onloadedmetadata = seekToStart;
    video.oncanplay = () => {
      if (current !== video || !loading || pendingStart || video.seeking) return;
      // Chromium can discard an unsupported video track and still play the audio.
      if (command.expectVideo && !video.videoWidth) return fail("decode");
      loading = false;
      reply();
    };
    if (command.adaptive) {
      hls = new Hls({
        enableWorker: false,
        startPosition: command.position,
        maxBufferLength: 4,
        maxMaxBufferLength: 8,
        backBufferLength: 8,
      });
      hls.on(Hls.Events.ERROR, (_, data) => {
        if (data.fatal) fail(data.type === Hls.ErrorTypes.NETWORK_ERROR ? "network" : "decode");
      });
      hls.attachMedia(video);
      hls.loadSource(command.url);
    } else if (command.fragmentType && MediaSource.isTypeSupported(command.fragmentType)) {
      fragments = attachFragments(video, command.url, command.fragmentType, fail, seekToStart);
    } else video.src = command.url;
    return;
  }
  if (command.kind === "cue" || command.kind === "clearSubtitles") {
    if (revision === generation && current)
      subtitleListener?.(command.kind === "cue" ? command : null);
    return;
  }
  if (revision !== generation) return reply("cancelled");
  if (command.kind === "stop") {
    releaseVideoSurface();
    return;
  }
  const video = current;
  if (!video?.isConnected || video.networkState === video.NETWORK_EMPTY) return reply("unloaded");
  switch (command.kind) {
    case "sample":
      if (command.keepKeyframe !== undefined) fragments?.trim(command.keepKeyframe);
      break;
    case "info": {
      // The media clock follows audio. Compare it to one presented frame only while
      // decoding audio; this cannot measure speaker or display latency.
      const playing = () =>
        current === video &&
        !video.paused &&
        !video.seeking &&
        video.readyState >= video.HAVE_FUTURE_DATA;
      if (
        !playing() ||
        !video.videoWidth ||
        !(Reflect.get(video, "webkitAudioDecodedByteCount") > 0)
      )
        return reply(undefined, undefined, true);
      const frameId = video.requestVideoFrameCallback((_, frame) => {
        clearTimeout(deadline);
        if (current !== video) return;
        if (!playing()) return reply(undefined, undefined, true);
        const atDisplay =
          video.currentTime +
          ((frame.expectedDisplayTime - performance.now()) * video.playbackRate) / 1000;
        const offset = atDisplay - frame.mediaTime;
        reply(undefined, Number.isFinite(offset) ? offset : undefined, true);
      });
      const deadline = setTimeout(() => {
        video.cancelVideoFrameCallback(frameId);
        if (current === video) reply(undefined, undefined, true);
      }, 150);
      return;
    }
    case "pause":
      if (id < lastPause) break;
      lastPause = id;
      if (command.paused) video.pause();
      else
        void video.play().catch((error: Error) => {
          if (current === video && error.name !== "AbortError")
            send({ generation: revision, id: 0, sample: null, error: "decode" });
        });
      break;
    case "audio": {
      const tracks = (video as HTMLVideoElement & { audioTracks?: ArrayLike<{ enabled: boolean }> })
        .audioTracks;
      const selected = tracks?.[command.index];
      if (!tracks || tracks.length !== command.count || !selected) return reply("unbuffered");
      selected.enabled = true;
      for (const track of Array.from(tracks)) if (track !== selected) track.enabled = false;
      break;
    }
    case "volume":
      video.volume = command.volume / 100;
      video.muted = command.muted;
      break;
    case "speed":
      video.playbackRate = command.speed;
      break;
    case "detach":
      cancelLoad?.();
      fragments?.detach();
      lastPause = id;
      video.pause();
      subtitleListener?.(null);
      break;
    case "reattach": {
      if (!fragments || video.error) return reply("unbuffered");
      cancelLoad?.();
      let active = true;
      let pendingSeek = true;
      const cleanup = () => {
        active = false;
        if (cancelLoad === cancel) cancelLoad = null;
        if (failActive === onFail) failActive = null;
        video.removeEventListener("seeked", checkReady);
        video.removeEventListener("canplay", checkReady);
        video.removeEventListener("loadeddata", checkReady);
      };
      const cancel = () => {
        if (!active) return;
        cleanup();
        reply("cancelled");
      };
      const onFail = (error: "network" | "decode") => {
        if (!active) return;
        cleanup();
        reply(error);
      };
      const checkReady = () => {
        if (!active || current !== video || pendingSeek || video.seeking) return;
        if (video.readyState < video.HAVE_CURRENT_DATA) return;
        cleanup();
        reply();
      };
      const onBuffered = () => {
        if (!active || current !== video) return;
        if (pendingSeek) {
          if (!contains(video.buffered, command.position)) return;
          pendingSeek = false;
          video.currentTime = command.position;
        }
        checkReady();
      };
      cancelLoad = cancel;
      failActive = onFail;
      video.addEventListener("seeked", checkReady);
      video.addEventListener("canplay", checkReady);
      video.addEventListener("loadeddata", checkReady);
      fragments.reattach(command.url, onBuffered);
      return;
    }
    case "seek":
      if (command.bufferedOnly && (!fragments || !contains(video.buffered, command.position)))
        return reply("unbuffered");
      video.currentTime = command.position;
      break;
  }
  reply();
});
