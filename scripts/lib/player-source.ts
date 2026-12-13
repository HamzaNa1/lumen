import { existsSync } from "node:fs";
import { join } from "node:path";

// Compatibility tests and benchmarks can load a desktop that predates the player workspace.
export const playbackBridgeSource = (root: string) =>
  join(
    root,
    existsSync(join(root, "packages/player/package.json"))
      ? "packages/player/src/main/PlaybackBridge.ts"
      : "apps/desktop/src/main/player/PlaybackBridge.ts",
  );
