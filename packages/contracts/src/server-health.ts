import { Schema } from "effect";
import { UtcMillis } from "./schemas/common.ts";
import { ScanRunStats } from "./schemas/scanning.ts";

const activity = {
  viewer: Schema.String,
  device: Schema.String,
  platform: Schema.String,
  lastSeenAtMs: UtcMillis,
};

export const ServerHealth = Schema.Struct({
  asOfMs: UtcMillis,
  checkIntervalMs: Schema.Int,
  watcher: Schema.NullOr(Schema.String),
  folders: Schema.Array(
    Schema.Struct({
      library: Schema.String,
      path: Schema.String,
      enabled: Schema.Boolean,
      isAvailable: Schema.NullOr(Schema.Boolean),
      lastSeenAtMs: Schema.NullOr(UtcMillis),
      unavailableReason: Schema.NullOr(Schema.String),
      lastCheckAtMs: Schema.NullOr(UtcMillis),
      lastSuccessfulCheckAtMs: Schema.NullOr(UtcMillis),
    }),
  ),
  moreFolders: Schema.Boolean,
  scans: Schema.Array(
    Schema.Struct({
      library: Schema.String,
      id: Schema.String,
      incompleteFolders: Schema.NullOr(Schema.Int),
      origin: Schema.NullOr(Schema.String),
      mode: Schema.String,
      status: Schema.String,
      createdAtMs: UtcMillis,
      finishedAtMs: Schema.NullOr(UtcMillis),
      stats: Schema.NullOr(ScanRunStats),
    }),
  ),
  playback: Schema.Array(
    Schema.Struct({ ...activity, key: Schema.Int, title: Schema.String, state: Schema.String }),
  ),
  morePlayback: Schema.Boolean,
  devices: Schema.Array(Schema.Struct({ ...activity, id: Schema.String })),
});
export type ServerHealth = Schema.Schema.Type<typeof ServerHealth>;
