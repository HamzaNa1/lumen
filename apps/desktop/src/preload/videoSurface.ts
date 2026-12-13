import { FrameClock } from "@lumen/client/frame-clock";
import type { MediaCommand, MediaReply, MediaSample, WatchStatus } from "@lumen/contracts";
import { ipcRenderer } from "electron";
import Hls from "hls.js";
import type { DesktopBridge } from "../shared/bridge";
import { attachFragments } from "./fragmentStream";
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

let stopFragments: (() => void) | null = null;
let generation = 0;
let lastPause = 0;
let cancelLoad: (() => void) | null = null;
let subtitleListener: Parameters<DesktopBridge["player"]["onSubtitle"]>[0] | undefined;
export const onSubtitle: DesktopBridge["player"]["onSubtitle"] = (listener) => {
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

const sample = (video: HTMLVideoElement): MediaSample => {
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
    playerWidth: video.clientWidth,
    playerHeight: video.clientHeight,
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
  stopFragments?.();
  stopFragments = null;
  if (!video) return;
  video.pause();
  video.removeAttribute("src");
  video.load();
  video.remove();
};

const send = (reply: MediaReply) => ipcRenderer.send("media:reply", reply);

ipcRenderer.on("media:command", (_event, revision: number, id: number, command: MediaCommand) => {
  if (command.kind === "supports") {
    const supported = command.fragmented
      ? MediaSource.isTypeSupported(command.type)
      : document.createElement("video").canPlayType(command.type) !== "";
    return send({ generation: revision, id, sample: null, supported });
  }
  const reply = (error?: MediaReply["error"], estimatedAvSyncSeconds?: number) => {
    const value = current && !error ? sample(current) : null;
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
      if (stopFragments && !contains(video.buffered, command.position)) return;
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
      stopFragments = attachFragments(video, command.url, command.fragmentType, fail, seekToStart);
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
        break;
      const frameId = video.requestVideoFrameCallback((_, frame) => {
        clearTimeout(deadline);
        if (current !== video) return;
        if (!playing()) return reply();
        const atDisplay =
          video.currentTime +
          ((frame.expectedDisplayTime - performance.now()) * video.playbackRate) / 1000;
        const offset = atDisplay - frame.mediaTime;
        reply(undefined, Number.isFinite(offset) ? offset : undefined);
      });
      const deadline = setTimeout(() => {
        video.cancelVideoFrameCallback(frameId);
        if (current === video) reply();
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
    case "seek":
      if (command.bufferedOnly && (!stopFragments || !contains(video.buffered, command.position)))
        return reply("unbuffered");
      video.currentTime = command.position;
      break;
  }
  reply();
});
