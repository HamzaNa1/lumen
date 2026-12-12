import type { AccountSummary, LibrarySummary } from "@lumen/contracts";
import { AccountMenu } from "@lumen/ui";
import { Link } from "@tanstack/react-router";
import {
  Activity,
  ArrowDownToLine,
  Film,
  FolderCog,
  Gauge,
  House,
  type LucideIcon,
  Music,
  Search,
  Tv,
  Users,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { AppUpdateButton } from "./AppUpdates";
import { DeviceOnly } from "./Downloads";
import { LumenLogo } from "./LumenLogo";
import { useRuntime } from "./Runtime";
import { SettingsDialog } from "./SettingsDialog";
import { WatchGroups } from "./WatchGroups";
import { useLibraries } from "./Workspace";

export const libraryIcon = (kind: LibrarySummary["kind"]): LucideIcon =>
  kind === "shows" ? Tv : kind === "music" ? Music : Film;

const NavLabel = ({
  icon: Icon,
  children,
  trailing,
}: {
  readonly icon: LucideIcon;
  readonly children: ReactNode;
  readonly trailing?: ReactNode;
}): React.ReactElement => (
  <>
    <Icon aria-hidden="true" size={16} strokeWidth={1.85} />
    <span className="nav-item-label">{children}</span>
    {trailing}
  </>
);

export const Sidebar = ({
  account,
  accounts,
  scope,
  offline,
  onActivate,
  onRemove,
  onAddServer,
}: {
  /** The server cannot be reached: only what is on this device is offered. */
  readonly offline: boolean;
  readonly account: AccountSummary;
  readonly accounts: ReadonlyArray<AccountSummary>;
  readonly scope: readonly unknown[];
  readonly onActivate: (id: string) => void;
  readonly onRemove: (id: string) => void;
  readonly onAddServer: () => void;
}): React.ReactElement => {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const runtime = useRuntime();
  const libraries = useLibraries(scope);
  return (
    <>
      <div className="sidebar-brand">
        <LumenLogo />
        {runtime.appUpdates === null ? null : <AppUpdateButton updates={runtime.appUpdates} />}
      </div>
      <nav className="nav" aria-label="Primary">
        <div className="nav-group">
          {offline ? null : (
            <>
              <Link className="nav-item" to="/" activeOptions={{ exact: true }}>
                <NavLabel icon={House}>Home</NavLabel>
              </Link>
              <Link className="nav-item" to="/search">
                <NavLabel icon={Search} trailing={<kbd className="nav-shortcut">⌘K</kbd>}>
                  Search
                </NavLabel>
              </Link>
            </>
          )}
          {runtime.downloads === null ? null : (
            <DeviceOnly>
              <Link className="nav-item" to="/downloads">
                <NavLabel icon={ArrowDownToLine}>Downloads</NavLabel>
              </Link>
            </DeviceOnly>
          )}
        </div>
        {offline ? null : (
          <div className="nav-group">
            <span className="nav-heading">Libraries</span>
            {libraries.data?.map((library) => (
              <Link
                className="nav-item"
                key={library.id}
                to="/library/$libraryId"
                params={{ libraryId: library.id }}
              >
                <NavLabel icon={libraryIcon(library.kind)}>{library.name}</NavLabel>
              </Link>
            ))}
            {libraries.data?.length === 0 ? (
              <span className="nav-empty">No libraries yet</span>
            ) : null}
          </div>
        )}
        {account.role === "admin" && !offline ? (
          <div className="nav-group">
            <span className="nav-heading">Administration</span>
            <Link className="nav-item" to="/admin/health">
              <NavLabel icon={Gauge}>Server health</NavLabel>
            </Link>
            <Link className="nav-item" to="/admin" activeOptions={{ exact: true }}>
              <NavLabel icon={FolderCog}>Libraries</NavLabel>
            </Link>
            <Link className="nav-item" to="/admin/users">
              <NavLabel icon={Users}>Users</NavLabel>
            </Link>
            <Link className="nav-item" to="/admin/jobs">
              <NavLabel icon={Activity}>Job log</NavLabel>
            </Link>
          </div>
        ) : null}
      </nav>
      <div className="sidebar-footer">
        <WatchGroups placement="sidebar" />
        <AccountMenu
          accounts={accounts}
          active={account}
          onActivate={onActivate}
          onRemove={onRemove}
          onAddServer={onAddServer}
          onOpenSettings={() => setSettingsOpen(true)}
          canSwitchServers={runtime.capabilities.serverSwitching}
        />
      </div>
      <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} />
    </>
  );
};
