import type { MediaCommand } from "@lumen/contracts";
import JASSUB from "jassub";
import fallback from "jassub/dist/default.woff2?url";

type Cue = Extract<MediaCommand, { kind: "cue" }>;
let subtitles: ReturnType<typeof createSubtitles> | undefined;

export function renderSubtitle(cue: Cue | null) {
  if (!cue) {
    subtitles?.destroy();
    subtitles = undefined;
    return;
  }
  const video = document.querySelector<HTMLVideoElement>("[data-lumen-video-surface] video");
  if (!video) return;
  subtitles ??= createSubtitles(video, cue.ass);
  subtitles.add(cue);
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

function createSubtitles(video: HTMLVideoElement, ass: Cue["ass"]) {
  const track = video.addTextTrack("subtitles");
  track.mode = "hidden";
  const layer = document.createElement("div");
  layer.className = "player-subtitles";
  const canvas = document.createElement("canvas");
  canvas.className = ass ? "player-ass" : "player-text";
  video.after(layer, canvas);
  let script: JASSUB | undefined;
  let closed = false;
  const queue: string[] = [];
  let processing = false;
  let queuedBytes = 0;
  const failed = (error: unknown) => {
    if (closed) return;
    console.error("Could not display styled subtitles", error);
    queue.length = 0;
    void script?.destroy().catch(() => {});
    script = undefined;
    canvas.remove();
    layer.hidden = false;
  };
  const paint = async (engine: JASSUB, lines: HTMLElement[]) => {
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
      true,
    );
  };
  const render = () => {
    // At a paused stream's first frame Chromium won't activate cues until its clock advances.
    const cues =
      video.currentTime === 0
        ? Array.from(track.cues ?? []).filter((cue) => cue.startTime === 0)
        : (track.activeCues ?? []);
    const lines = Array.from(cues, (cue) => {
      const line = document.createElement("div");
      line.dir = "auto";
      if (cue instanceof VTTCue) line.append(cue.getCueAsHTML());
      return line;
    });
    layer.replaceChildren(...lines);
    if (script) void paint(script, lines).catch(failed);
  };
  // Feed libass incrementally. A single sign can span hundreds of drawing packets.
  const flush = async (engine: JASSUB) => {
    processing = true;
    await engine.ready;
    while (!closed && queue.length) {
      queuedBytes = 0;
      await engine.renderer.processData(`${queue.splice(0).join("\n")}\n`);
    }
    processing = false;
    if (!closed && video.paused) render();
  };
  const observer = new ResizeObserver(render);
  try {
    script = new JASSUB({
      canvas,
      ...(ass
        ? { video, subContent: ass.header, timeOffset: ass.offset }
        : { subContent: plainScript(video, []) }),
      fonts: [...(ass?.fonts ?? []), new URL(fallback, document.baseURI).href],
      queryFonts: ass ? "local" : false,
    });
    layer.hidden = true;
    if (!ass) observer.observe(video);
  } catch (error) {
    failed(error);
  }
  video.onloadeddata = render;
  video.onseeked = render;
  track.oncuechange = render;
  return {
    add({ start, end, text }: Cue) {
      if (script && ass) {
        queuedBytes += text.length * 2;
        if (queuedBytes > 32 * 1024 * 1024) failed(new Error("Subtitle renderer is overloaded"));
        else {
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
      track.addCue(new VTTCue(start, end, plain));
      if (start === 0 && video.currentTime === 0 && video.readyState >= video.HAVE_CURRENT_DATA)
        render();
    },
    destroy() {
      closed = true;
      video.onloadeddata = null;
      video.onseeked = null;
      track.oncuechange = null;
      observer.disconnect();
      void script?.destroy().catch(() => {});
      canvas.remove();
      layer.remove();
    },
  };
}
