import type { FrameStep } from "@lumen/contracts";
import { useCallback, useLayoutEffect, useRef } from "react";
import {
  createWheelVolumeStepper,
  stepVolume,
  toggleMute,
  VOLUME_STEP,
  type VolumeTarget,
} from "./playerVolume";

/** How far the arrow keys seek, on the timeline as anywhere else. */
export const SEEK_STEP_SECONDS = 10;

const textInputSelector =
  'input:not([type="range"]), select, textarea, [contenteditable], [role="combobox"]';
const controlInputSelector =
  'input[type="range"], [role="slider"], [role="menu"], [role="listbox"]';
const wheelScrollableSelector =
  'input:not([type="range"]), select, textarea, [contenteditable], [role="dialog"], [role="menu"], [role="listbox"], [data-popup-open], .media-player-settings-panel, .media-player-info, .show-drawer, .show-drawer-scrim, .popover-popup, .select-popup, .dialog-popup';

interface PlayerShortcutsOptions {
  readonly enabled: boolean;
  readonly paused: boolean;
  readonly position: number;
  readonly getPosition?: (() => number) | undefined;
  readonly duration: number | null;
  readonly volume: number;
  readonly muted: boolean;
  readonly onEscape: (() => void) | undefined;
  /** Toggles fullscreen. Undefined where fullscreen is unavailable. */
  readonly onFullscreen: (() => void) | undefined;
  readonly onToggleInfo: () => void;
  readonly onCycleAudio: () => void;
  readonly onSubtitle: (action: "off" | "next" | "previous") => void;
  readonly onPause: () => void;
  readonly onSeek: (positionSeconds: number) => void;
  /** Undefined where the player cannot step between frames. */
  readonly onFrameStep: ((step: FrameStep) => void) | undefined;
  readonly onVolume: (volume: number, muted: boolean) => void;
}

export const usePlayerShortcuts = ({
  enabled,
  paused,
  position,
  getPosition,
  duration,
  volume,
  muted,
  onEscape,
  onFullscreen,
  onToggleInfo,
  onCycleAudio,
  onSubtitle,
  onPause,
  onSeek,
  onFrameStep,
  onVolume,
}: PlayerShortcutsOptions): ((seconds: number) => void) => {
  // Tracks rapid consecutive arrow/wheel steps before the player state re-renders.
  const syncedVolume = useRef<VolumeTarget>({ volume, muted });
  const latestVolume = useRef<VolumeTarget>({ volume, muted });
  if (syncedVolume.current.volume !== volume || syncedVolume.current.muted !== muted) {
    syncedVolume.current = { volume, muted };
    latestVolume.current = { volume, muted };
  }

  const applyVolume = useCallback(
    (next: VolumeTarget): void => {
      latestVolume.current = next;
      onVolume(next.volume, next.muted);
    },
    [onVolume],
  );

  const positionRef = useRef(position);
  positionRef.current = position;
  const getPositionRef = useRef(getPosition);
  getPositionRef.current = getPosition;

  const seekBy = useCallback(
    (seconds: number): void => {
      if (!enabled || duration === null) return;
      const current = getPositionRef.current ? getPositionRef.current() : positionRef.current;
      onSeek(Math.max(0, Math.min(duration, current + seconds)));
    },
    [duration, enabled, onSeek],
  );

  // The next shortcut must see the selection already displayed in this frame.
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        (event.shiftKey && !["J", "#", "I"].includes(event.key)) ||
        document.querySelector("[data-popup-open]") ||
        (event.target instanceof Element && event.target.closest(textInputSelector) !== null)
      )
        return;

      if (enabled && ["i", "I", "j", "J", "#", "v"].includes(event.key)) {
        event.preventDefault();
        if (event.repeat) return;
        if (event.key === "i" || event.key === "I") onToggleInfo();
        else if (event.key === "#") onCycleAudio();
        else onSubtitle(event.key === "v" ? "off" : event.key === "J" ? "previous" : "next");
        return;
      }

      if (enabled && (event.key === "9" || event.key === "0")) {
        event.preventDefault();
        applyVolume(
          stepVolume(latestVolume.current.volume, event.key === "0" ? VOLUME_STEP : -VOLUME_STEP),
        );
        return;
      }

      if (event.key.toLowerCase() === "m" && enabled) {
        event.preventDefault();
        if (!event.repeat)
          applyVolume(toggleMute(latestVolume.current.volume, latestVolume.current.muted));
        return;
      }

      // As on YouTube, comma and period step between frames only while paused.
      if ((event.key === "," || event.key === ".") && enabled && paused && onFrameStep) {
        event.preventDefault();
        onFrameStep(event.key === "." ? 1 : -1);
        return;
      }

      if (event.key === "Escape" && onEscape) {
        event.preventDefault();
        if (!event.repeat) onEscape();
        return;
      }

      if (event.target instanceof Element && event.target.closest(controlInputSelector) !== null)
        return;

      if (event.key === " " && enabled) {
        if (
          event.target instanceof Element &&
          event.target.closest('a, button, [role="button"]') !== null
        )
          return;
        event.preventDefault();
        if (!event.repeat) onPause();
      } else if (event.key === "ArrowLeft" && enabled && duration !== null) {
        event.preventDefault();
        seekBy(-SEEK_STEP_SECONDS);
      } else if (event.key === "ArrowRight" && enabled && duration !== null) {
        event.preventDefault();
        seekBy(SEEK_STEP_SECONDS);
      } else if ((event.key === "ArrowUp" || event.key === "ArrowDown") && enabled) {
        if (
          event.target instanceof Element &&
          event.target.closest('.show-drawer, [role="dialog"]') !== null
        )
          return;
        event.preventDefault();
        applyVolume(
          stepVolume(
            latestVolume.current.volume,
            event.key === "ArrowUp" ? VOLUME_STEP : -VOLUME_STEP,
          ),
        );
      } else if (event.key.toLowerCase() === "f" && onFullscreen !== undefined) {
        event.preventDefault();
        if (!event.repeat) onFullscreen();
      }
    };

    const stepWheel = createWheelVolumeStepper();
    const onWheel = (event: WheelEvent): void => {
      if (
        !enabled ||
        event.defaultPrevented ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        (event.target instanceof Element && event.target.closest(wheelScrollableSelector) !== null)
      )
        return;
      if (event.deltaY === 0 || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      event.preventDefault();
      const direction = stepWheel(event);
      if (direction !== 0)
        applyVolume(stepVolume(latestVolume.current.volume, direction * VOLUME_STEP));
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("wheel", onWheel);
    };
  }, [
    applyVolume,
    duration,
    enabled,
    onEscape,
    onFrameStep,
    onFullscreen,
    onPause,
    onToggleInfo,
    onCycleAudio,
    onSubtitle,
    paused,
    seekBy,
  ]);

  return seekBy;
};
