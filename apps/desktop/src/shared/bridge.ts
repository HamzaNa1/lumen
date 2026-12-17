import type {
  AccountsRuntime,
  AdminRuntime,
  AppUpdatesRuntime,
  CatalogRuntime,
  ClientVersions,
  DownloadsRuntime,
  ServerRoutesRuntime,
  TrackSettingsRuntime,
  WatchRuntime,
} from "@lumen/client/runtime";
import type { PlayerApi } from "@lumen/player/bridge";

/** The API the preload exposes to the desktop renderer. */
export interface DesktopBridge extends PlayerApi {
  readonly versions: () => Promise<ClientVersions>;
  readonly watch: WatchRuntime;
  readonly trackSettings: TrackSettingsRuntime;
  readonly accounts: Pick<
    AccountsRuntime,
    "list" | "discoverServer" | "connect" | "activate" | "cancelActivate" | "remove" | "onChange"
  >;
  readonly routes: ServerRoutesRuntime;
  readonly library: Omit<CatalogRuntime, "libraries"> & {
    readonly list: CatalogRuntime["libraries"];
  };
  readonly admin: AdminRuntime;
  readonly downloads: DownloadsRuntime;
  readonly updates: AppUpdatesRuntime;
}

declare global {
  interface Window {
    readonly lumen: DesktopBridge;
  }
}
