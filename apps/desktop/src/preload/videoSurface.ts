import type { MediaCommand, MediaReply, MediaSample } from "@lumen/contracts";
import { ipcRenderer } from "electron";
import Hls from "hls.js";
import { attachFragments } from "./fragmentStream";

let current: HTMLVideoElement | null = null;
let hls: Hls | null = null;
let stopFragments: (() => void) | null = null;
let generation = 0;
let lastPause = 0;
let cancelLoad: (() => void) | null = null;
let subtitles: ReturnType<typeof createSubtitles> | null = null;

function createSubtitles(video: HTMLVideoElement) {
  const track = video.addTextTrack("subtitles");
  track.mode = "hidden";
  const layer = document.createElement("div");
  layer.className = "player-subtitles";
  video.after(layer);
  const render = () => {
    // At a paused stream's first frame Chromium won't activate cues until its clock advances.
    const cues =
      video.currentTime === 0
        ? Array.from(track.cues ?? []).filter((cue) => cue.startTime === 0)
        : (track.activeCues ?? []);
    layer.replaceChildren(
      ...Array.from(cues, (cue) => {
        const line = document.createElement("div");
        line.dir = "auto";
        if (cue instanceof VTTCue) line.append(cue.getCueAsHTML());
        return line;
      }),
    );
  };
  video.onseeked = render;
  track.oncuechange = render;
  return { track, layer, render };
}

function contains(ranges: TimeRanges, position: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= position && position < ranges.end(i)) return true;
  }
  return false;
}

const sample = (video: HTMLVideoElement): MediaSample => {
  const quality = video.getVideoPlaybackQuality();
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
    dropped: quality.droppedVideoFrames,
    corrupted: quality.corruptedVideoFrames,
  };
};

export const releaseVideoSurface = () => {
  cancelLoad?.();
  cancelLoad = null;
  const video = current;
  current = null;
  if (subtitles) {
    subtitles.track.oncuechange = null;
    subtitles.layer.remove();
    subtitles = null;
  }
  hls?.destroy();
  hls = null;
  stopFragments?.();
  stopFragments = null;
  if (!video) return;
  video.onseeked = null;
  video.pause();
  video.removeAttribute("src");
  video.load();
  video.remove();
};

const send = (reply: MediaReply) => ipcRenderer.send("media:reply", reply);

ipcRenderer.on("media:command", (_event, revision: number, id: number, command: MediaCommand) => {
  const reply = (error?: MediaReply["error"]) =>
    send({
      generation: revision,
      id,
      sample: current && !error ? sample(current) : null,
      ...(error ? { error } : {}),
    });
  if (command.kind === "load") {
    releaseVideoSurface();
    generation = revision;
    const element = document.querySelector("[data-lumen-video-surface]");
    if (!element) return reply("unloaded");
    const video = document.createElement("video");
    current = video;
    video.style.cssText =
      "width:100%;height:100%;display:block;object-fit:contain;pointer-events:none";
    video.playsInline = true;
    video.preload = "auto";
    video.volume = command.volume / 100;
    video.muted = command.muted;
    video.defaultPlaybackRate = command.speed;
    video.preservesPitch = true;
    element.replaceChildren(video);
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
    video.onloadedmetadata = () => {
      if (!command.adaptive && command.position > 0) video.currentTime = command.position;
    };
    video.oncanplay = () => {
      if (current !== video || !loading || video.seeking) return;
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
      stopFragments = attachFragments(video, command.url, command.fragmentType, fail);
    } else video.src = command.url;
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
    case "cue":
      subtitles ??= createSubtitles(video);
      subtitles.track.addCue(new VTTCue(command.start, command.end, command.text));
      if (command.start === 0 && video.currentTime === 0) subtitles.render();
      return;
  }
  reply();
});
