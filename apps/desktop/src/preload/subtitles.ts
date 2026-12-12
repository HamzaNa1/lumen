import type { MediaCommand } from "@lumen/contracts";
import ASS from "assjs";

type Cue = Extract<MediaCommand, { kind: "cue" }>;

export function createSubtitles(video: HTMLVideoElement, ass: Cue["ass"]) {
  const track = video.addTextTrack("subtitles");
  track.mode = "hidden";
  const layer = document.createElement("div");
  layer.className = ass ? "player-ass" : "player-subtitles";
  let script: ASS | undefined;
  video.after(layer);
  const render = () => {
    // At a paused stream's first frame Chromium won't activate cues until its clock advances.
    const cues =
      video.currentTime === 0
        ? Array.from(track.cues ?? []).filter((cue) => cue.startTime === 0)
        : (track.activeCues ?? []);
    if (ass) {
      if (!video.videoWidth) return;
      script?.destroy();
      script = undefined;
      // Use only the active events so a stream can start before later dialogue arrives.
      const events = Array.from(cues, (cue) => (cue instanceof VTTCue ? cue.text : "")).join("\n");
      layer.className = "player-ass";
      layer.replaceChildren();
      if (!cues.length) return;
      try {
        // ASS.js quotes font names inside CSS declarations. Keep quotes in dialogue only.
        const header = ass.header.replaceAll('"', "");
        const dialogue = events.replace(/\{[^{}]*\}/gu, (tag) => tag.replaceAll('"', ""));
        script = new ASS(header + dialogue, video, { container: layer });
        script.delay = -ass.offset;
      } catch {
        // Malformed styles must not take dialogue or playback down with them.
        script?.destroy();
        script = undefined;
        layer.className = "player-subtitles";
        layer.textContent = events
          .replace(/^(?:[^,\n]*,){9}/gmu, "")
          .replace(/\{[^{}]*\}/gu, "")
          .replace(/\\N/gu, "\n");
      }
      return;
    }
    layer.replaceChildren(
      ...Array.from(cues, (cue) => {
        const line = document.createElement("div");
        line.dir = "auto";
        if (cue instanceof VTTCue) line.append(cue.getCueAsHTML());
        return line;
      }),
    );
  };
  video.onloadeddata = render;
  video.onseeked = render;
  track.oncuechange = render;
  return {
    add({ start, end, text }: Cue) {
      track.addCue(new VTTCue(start, end, text));
      if (start === 0 && video.currentTime === 0 && video.readyState >= video.HAVE_CURRENT_DATA)
        render();
    },
    destroy() {
      video.onloadeddata = null;
      video.onseeked = null;
      track.oncuechange = null;
      script?.destroy();
      layer.remove();
    },
  };
}
