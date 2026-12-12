import { useNavigate } from "@tanstack/react-router";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { PlayerView } from "./PlayerView";
import { useRuntime } from "./Runtime";
import { useWorkspace } from "./Workspace";

export const PlayerPage = (): React.ReactElement => {
  const {
    watchPlayback,
    playingItem,
    player,
    playerDisplay,
    onPlayerAction,
    beginPlayback,
    reportPlaybackError,
  } = useWorkspace();
  const runtime = useRuntime();
  const navigate = useNavigate();
  const surfaceRef = useRef<HTMLDivElement>(null);
  const [surfaceReady, setSurfaceReady] = useState(false);
  const hasPlayback = watchPlayback !== null || playingItem !== null || player !== null;
  useEffect(() => {
    if (!hasPlayback) void navigate({ to: "/", replace: true });
  }, [hasPlayback, navigate]);

  useEffect(
    () => () => {
      void runtime.playback.fullscreen(false).catch(() => undefined);
    },
    [runtime],
  );

  useLayoutEffect(() => {
    if (!hasPlayback) return;
    const element = surfaceRef.current;
    if (element === null) return;
    let disposed = false;
    const surface = runtime.playback.mountSurface(element, reportPlaybackError);
    void surface.ready
      .then(() => {
        if (!disposed) setSurfaceReady(true);
      })
      .catch(reportPlaybackError);
    return () => {
      disposed = true;
      setSurfaceReady(false);
      surface.release();
    };
  }, [hasPlayback, reportPlaybackError, runtime]);

  // The surface outlives what plays on it, so moving between episodes keeps the video in place.
  useEffect(() => {
    if (surfaceReady && playingItem !== null) void beginPlayback(playingItem);
  }, [beginPlayback, playingItem, surfaceReady]);

  if (!hasPlayback) {
    return <div className="watch-page" />;
  }

  return (
    <div className="watch-page has-inline-controls">
      <div className="watch-surface" ref={surfaceRef} />
      <PlayerView display={playerDisplay} onAction={onPlayerAction} />
    </div>
  );
};
