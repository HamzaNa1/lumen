/** A frame a video element presented, as `requestVideoFrameCallback` reports it. */
export interface PresentedFrame {
  readonly mediaTime: number;
  readonly presentedFrames: number;
}

const STANDARD_RATES = [24000 / 1001, 24, 25, 30000 / 1001, 30, 48, 50, 60000 / 1001, 60];
// Well inside the 0.1% between 23.976 and 24, so a rate this close can only be the one it is near.
const RATE_TOLERANCE = 0.0004;
// Enough frames in a row to measure the rate that closely through millisecond-rounded times.
const RATE_SNAP_FRAMES = 240;

/**
 * Where frames fall on the media timeline, which files do not say. It is measured from frames
 * shown in a row during playback. The frame shown after a seek is left out: Firefox reports the
 * time sought to for it, not the time of the frame.
 */
export class FrameClock {
  private last: PresentedFrame | null = null;
  /** Frames shown in a row at an even pace, from `start` to `last`. */
  private run: { readonly start: PresentedFrame; readonly gap: number } | null = null;
  /** How long a frame lasts, over the longest even run seen. */
  private measured: { readonly seconds: number; readonly frames: number } | null = null;
  /** Where a frame starts. */
  private anchor: number | null = null;

  present(frame: PresentedFrame): void {
    const { last, run } = this;
    this.last = frame;
    const gap = last === null ? 0 : frame.mediaTime - last.mediaTime;
    if (last === null || frame.presentedFrames !== last.presentedFrames + 1 || gap <= 0) {
      this.run = null;
      return;
    }
    // A longer gap spans a frame the browser dropped, or a seek.
    if (run === null || Math.abs(gap - run.gap) > run.gap * 0.25) {
      this.run = { start: last, gap };
      return;
    }
    const frames = frame.presentedFrames - run.start.presentedFrames;
    if (this.measured === null || frames >= this.measured.frames)
      this.measured = { seconds: (frame.mediaTime - run.start.mediaTime) / frames, frames };
    this.anchor = frame.mediaTime;
  }

  /** The middle of the frame `step` frames from the one showing at `time`, once measured. */
  step(time: number, step: number): number | null {
    const seconds = this.frameSeconds();
    if (seconds === null || this.anchor === null) return null;
    // An element shows the frame whose span holds its time, so aim at the middle of a span.
    const shown = Math.floor((time - this.anchor) / seconds + 0.001);
    return this.anchor + (shown + step + 0.5) * seconds;
  }

  get frameRate(): number | null {
    if (!this.measured || this.measured.frames < 6) return null;
    const seconds = this.frameSeconds();
    return seconds === null ? null : 1 / seconds;
  }

  reset(): void {
    this.last = null;
    this.run = null;
    this.measured = null;
    this.anchor = null;
  }

  private frameSeconds(): number | null {
    const { measured } = this;
    if (measured === null) return null;
    if (measured.frames < RATE_SNAP_FRAMES) return measured.seconds;
    const rate = 1 / measured.seconds;
    const standard = STANDARD_RATES.find(
      (known) => Math.abs(known - rate) / known < RATE_TOLERANCE,
    );
    return standard === undefined ? measured.seconds : 1 / standard;
  }
}
