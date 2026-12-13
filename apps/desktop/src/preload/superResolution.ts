import type { Dimensions } from "@lumen/contracts";

// Chromium scales its swap chain to the actual picture. It cannot cap the processor
// at an intermediate size, so leave a larger stretch to the compositor.
export function superResolutionTarget(video: Dimensions, surface: Dimensions, hdr: boolean) {
  if (hdr || video.width <= 0 || video.height <= 0) return null;
  const scale = Math.min(surface.width / video.width, surface.height / video.height);
  if (!(scale >= 1.1 && scale <= 4)) return null;
  return { width: Math.round(video.width * scale), height: Math.round(video.height * scale) };
}

export function manageSuperResolution(video: HTMLVideoElement, hdr: boolean, enabled: boolean) {
  let target: Dimensions | null = null;
  const update = () => {
    target = enabled
      ? superResolutionTarget(
          { width: video.videoWidth, height: video.videoHeight },
          {
            width: video.clientWidth * devicePixelRatio,
            height: video.clientHeight * devicePixelRatio,
          },
          hdr,
        )
      : null;
    // Chromium's DCLayerOverlayProcessor rejects non-SrcOver blends. Screen over
    // the black watch surface preserves the picture but keeps it out of the
    // DirectComposition video processor, where Chromium requests NVIDIA VSR.
    video.style.mixBlendMode = target ? "" : "screen";
  };
  const observer = new ResizeObserver(update);
  observer.observe(video, { box: "device-pixel-content-box" });
  video.addEventListener("resize", update);
  update();
  return {
    get target() {
      return target;
    },
    setEnabled(value: boolean) {
      enabled = value;
      update();
    },
    close() {
      observer.disconnect();
      video.removeEventListener("resize", update);
    },
  };
}
