import "./subtitles.css";
import JASSUB from "jassub";
import fallback from "jassub/dist/default.woff2?url";
import { type SubtitleCue as Cue, SUBTITLE_HISTORY_SECONDS } from "../shared/playback";

const tracks = new WeakMap<HTMLVideoElement, TextTrack>();
let subtitles: ReturnType<typeof createSubtitles> | undefined;

export function renderSubtitle(cue: Cue | null) {
  if (!cue) {
    subtitles?.destroy();
    subtitles = undefined;
    return;
  }
  const video = document.querySelector<HTMLVideoElement>("[data-lumen-video-surface] video");
  if (!video) return;
  try {
    subtitles ??= createSubtitles(video, cue);
    subtitles.add(cue);
  } catch (error) {
    console.error("Could not display subtitle", error);
  }
}

// MPV measures plain text against the full window at a reference height of 720.
function plainScript(video: HTMLVideoElement, lines: HTMLElement[]) {
  const width = video.clientHeight
    ? Math.round((720 * video.clientWidth) / video.clientHeight)
    : 1280;
  const text = lines
    .map((line) => line.textContent)
    .join("\n")
    .replaceAll("\\", "\\\u2060")
    .replaceAll("{", "\\{")
    .replaceAll("\n", "\\N");
  return `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: 720
ScaledBorderAndShadow: yes
[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,38,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1.65,0,2,19,19,34,1
[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,${text}
`;
}

function createSubtitles(video: HTMLVideoElement, first: Cue) {
  const { ass } = first;
  // A new <track> element clears its initial cues when Chromium finishes loading it.
  const track = tracks.get(video) ?? video.addTextTrack("subtitles");
  tracks.set(video, track);
  track.mode = "hidden";
  const layer = document.createElement("div");
  layer.className = "player-subtitles";
  const canvas = document.createElement("canvas");
  canvas.className = first.bitmap ? "player-bitmap" : ass ? "player-ass" : "player-text";
  video.after(layer, canvas);
  let script: JASSUB | undefined;
  let closed = false;
  let requested = 0;
  const queue: (string | Uint8Array[])[] = [];
  let processing = false;
  let repaint = false;
  let queuedBytes = 0;
  const failed = (error: unknown) => {
    if (closed) return;
    console.error("Could not display styled subtitles", error);
    queue.length = 0;
    processing = false;
    void script?.destroy().catch(() => {});
    script = undefined;
    canvas.remove();
    layer.hidden = false;
  };
  const paint = async (engine: JASSUB, lines: HTMLElement[], force = true) => {
    await engine.ready;
    if (closed || !video.videoWidth || !video.clientHeight) return;
    if (!ass) {
      // Preserve browser font fallback and inline markup outside the bundled font's coverage.
      const native = lines.some(
        (line) =>
          line.childElementCount || /[^\s\u0020-\u024f\u2000-\u206f]/u.test(line.textContent),
      );
      canvas.hidden = native || !lines.length;
      layer.hidden = !native;
      if (canvas.hidden) return;
      await engine.renderer.setTrack(plainScript(video, lines));
    }
    if (closed) return;
    await engine.manualRender(
      {
        mediaTime: ass ? video.currentTime : 0,
        width: ass ? video.videoWidth : video.clientWidth,
        height: ass ? video.videoHeight : video.clientHeight,
        expectedDisplayTime: performance.now(),
      },
      force,
    );
  };
  const frames = new WeakMap<TextTrackCue, Uint8Array>();
  let lastFrame: VTTCue | undefined;
  let displayed: TextTrackCue | undefined;
  const showBitmap = async (cue: TextTrackCue | undefined) => {
    if (displayed === cue) return;
    displayed = cue;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    const png = cue && frames.get(cue);
    if (!png) return;
    const image = await createImageBitmap(new Blob([new Uint8Array(png)], { type: "image/png" }));
    if (!closed && displayed === cue) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
    }
    image.close();
  };
  const render = (active?: TextTrackCueList | null) => {
    if (requested) cancelAnimationFrame(requested);
    requested = 0;
    if (closed) return;
    // Chromium can still report the old activeCues while seeking or adding a cue mid-line.
    const time = video.currentTime;
    const cues = active
      ? Array.from(active)
      : Array.from(track.cues ?? []).filter((cue) => cue.startTime <= time && time < cue.endTime);
    if (first.bitmap) {
      void showBitmap(cues.at(-1)).catch(() => {});
      return;
    }
    const lines = Array.from(cues, (cue) => {
      const line = document.createElement("div");
      line.dir = "auto";
      if (cue instanceof VTTCue) line.append(cue.getCueAsHTML());
      return line;
    });
    layer.replaceChildren(...lines);
    // A whole cue can pass between video frame callbacks. Let libass skip unchanged frames.
    if (script) void paint(script, lines, !ass || video.paused || video.seeking).catch(failed);
  };
  // Feed libass incrementally. A single sign can span hundreds of drawing packets.
  const flush = async (engine: JASSUB) => {
    processing = true;
    await engine.ready;
    while (!closed && queue.length) {
      queuedBytes = 0;
      const items = queue.splice(0);
      const batch: string[] = [];
      const flushText = async () => {
        if (!batch.length) return;
        const payload = `${batch.join("\n")}\n`;
        batch.length = 0;
        await engine.renderer.processData(payload);
      };
      for (const item of items) {
        if (typeof item === "string") {
          batch.push(item);
        } else {
          await flushText();
          if (closed) break;
          await engine.renderer.addFonts(item);
          repaint = true;
        }
      }
      if (!closed) await flushText();
    }
    processing = false;
    if (!closed && (video.paused || repaint)) {
      if (script && ass && !video.paused) void paint(script, []).catch(failed);
      else render();
    }
    repaint = false;
  };
  const refresh = () => {
    syncAssVisibility();
    render();
  };
  const observer = new ResizeObserver(refresh);
  try {
    if (!first.bitmap)
      script = new JASSUB({
        canvas,
        ...(ass
          ? {
              video,
              subContent: ass.header,
              timeOffset: ass.offset,
              maxRenderHeight: Math.min(2160, Math.max(1080, video.videoHeight || 1080)),
            }
          : { subContent: plainScript(video, []) }),
        fonts: [...(ass?.fonts ?? []), new URL(fallback, document.baseURI).href],
        queryFonts: ass ? "local" : false,
        libassMemoryLimit: 32,
        libassGlyphLimit: 1000,
      });
    layer.hidden = true;
    if (script && ass) {
      const engine = script;
      void engine.ready
        .then(() => engine.renderer.configurePrune(SUBTITLE_HISTORY_SECONDS * 1000))
        .catch(failed);
    }
    if (!ass && !first.bitmap) observer.observe(video);
  } catch (error) {
    failed(error);
  }
  let pruned = 0;
  let assSpans: { start: number; end: number }[] = [];
  const syncAssVisibility = () => {
    if (!ass || !script) return;
    if (video.paused || video.seeking) {
      canvas.hidden = false;
      return;
    }
    const time = video.currentTime;
    const active = assSpans.some((span) => span.start - 0.35 <= time && time <= span.end + 0.35);
    canvas.hidden = !active;
  };
  const prune = () => {
    syncAssVisibility();
    const until = video.currentTime - SUBTITLE_HISTORY_SECONDS;
    if (until <= pruned + 1) return;
    pruned = until;
    if (ass) assSpans = assSpans.filter((span) => span.end > until);
    for (const cue of Array.from(track.cues ?? [])) if (cue.endTime <= until) track.removeCue(cue);
  };
  video.addEventListener("timeupdate", prune);
  video.addEventListener("loadeddata", refresh);
  video.addEventListener("seeking", refresh);
  video.addEventListener("seeked", refresh);
  video.addEventListener("pause", refresh);
  video.addEventListener("play", syncAssVisibility);
  track.oncuechange = () => {
    syncAssVisibility();
    render(
      video.paused || video.seeking || video.currentTime === 0 || requested
        ? null
        : track.activeCues,
    );
  };
  return {
    add({ start, end, text, bitmap, fonts }: Cue) {
      const active = start <= video.currentTime && video.currentTime < end;
      if (script && ass) {
        assSpans.push({ start, end });
        if (active) canvas.hidden = false;
        repaint ||= active;
        queuedBytes += text.length * 2;
        if (queuedBytes > 32 * 1024 * 1024) failed(new Error("Subtitle renderer is overloaded"));
        else {
          if (fonts?.length) queue.push(fonts);
          queue.push(text);
          if (!processing) void flush(script).catch(failed);
        }
      }
      if (ass && /\{[^{}]*\\p[1-9]/u.test(text)) return;
      const plain = ass
        ? text
            .replace(/^(?:[^,]*,){9}/u, "")
            .replace(/\{[^{}]*\}/gu, "")
            .replace(/\\N/gu, "\n")
        : text;
      const cue = new VTTCue(start, end, plain);
      if (bitmap) {
        if (lastFrame) {
          if (lastFrame.startTime === start) track.removeCue(lastFrame);
          else lastFrame.endTime = start;
        }
        frames.set(cue, bitmap);
        lastFrame = cue;
      }
      track.addCue(cue);
      if (active && !processing && !requested) requested = requestAnimationFrame(refresh);
    },
    destroy() {
      closed = true;
      if (requested) cancelAnimationFrame(requested);
      video.removeEventListener("loadeddata", refresh);
      video.removeEventListener("seeking", refresh);
      video.removeEventListener("seeked", refresh);
      video.removeEventListener("pause", refresh);
      video.removeEventListener("play", syncAssVisibility);
      track.oncuechange = null;
      video.removeEventListener("timeupdate", prune);
      for (const cue of Array.from(track.cues ?? [])) track.removeCue(cue);
      observer.disconnect();
      void script?.destroy().catch(() => {});
      canvas.remove();
      layer.remove();
    },
  };
}
