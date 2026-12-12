import type { ServerHealth } from "@lumen/contracts";
import { Button, StatusState } from "@lumen/ui";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Folder, MonitorPlay, MonitorSmartphone, RefreshCw, ScanSearch } from "lucide-react";
import { AdminOnly, folderWarning } from "./AdminPages";
import { formatJobDate, formatRelative, jobStatusLabels, plural } from "./format";
import { useRuntime } from "./Runtime";
import { PageHeader, useWorkspace } from "./Workspace";
import "./server-health.css";

type FolderStatus = ServerHealth["folders"][number];
type Scan = ServerHealth["scans"][number];

const when = (ms: number, asOfMs: number) => (
  <time dateTime={new Date(ms).toISOString()} title={formatJobDate(ms)}>
    {formatRelative(ms, asOfMs)}
  </time>
);

const folderStatus = (folder: FolderStatus, health: ServerHealth) => {
  if (!folder.enabled) return "Disabled";
  if (folder.isAvailable === false) return "Unavailable";
  if (
    folder.isAvailable === null ||
    (folder.lastCheckAtMs === null && folder.lastSeenAtMs === null)
  )
    return "Not checked";
  const lastObservation = Math.max(folder.lastCheckAtMs ?? 0, folder.lastSeenAtMs ?? 0);
  if (health.asOfMs - lastObservation > 2 * health.checkIntervalMs) return "Check overdue";
  return "Available";
};

const scanResults = ({ stats, status }: Scan) => {
  if (stats === null)
    return status === "running" || status === "queued"
      ? "Waiting for results"
      : "No results recorded";
  return [
    plural(stats.discovered, "file"),
    stats.new && `${stats.new} new`,
    stats.changed && `${stats.changed} changed`,
    stats.moved && `${stats.moved} moved`,
    stats.missing && `${stats.missing} missing`,
    stats.unchanged && `${stats.unchanged} unchanged`,
  ]
    .filter(Boolean)
    .join(" · ");
};

const HealthSnapshot = ({ health }: { readonly health: ServerHealth }) => {
  const { folders, scans, devices, playback, asOfMs } = health;
  return (
    <div className="admin-stack">
      <section className="panel health-panel" aria-label="Library folders">
        <header>
          <Folder size={16} aria-hidden="true" />
          <h2>Library folders</h2>
          <Link to="/admin">Manage libraries</Link>
        </header>
        {health.watcher === "failed" || health.watcher === "cancelled" ? (
          <p className="folder-warning">
            The last scheduled check didn’t finish. Folder status may be out of date.
          </p>
        ) : null}
        {folders.length === 0 ? (
          <p>No folders configured.</p>
        ) : (
          folders.map((folder) => {
            const status = folderStatus(folder, health);
            return (
              <div key={folder.path} className="health-row health-folder">
                <div className="health-description">
                  <strong>
                    {folder.library}
                    <span className="status-pill" data-state={status}>
                      {status}
                    </span>
                  </strong>
                  <code title={folder.path}>
                    <bdi dir="ltr">{folder.path}</bdi>
                  </code>
                  {folder.enabled && folder.isAvailable === false ? (
                    <span className="folder-warning">
                      {folderWarning(folder.unavailableReason)}
                    </span>
                  ) : null}
                </div>
                <div className="health-time">
                  <span>Last successful scheduled check</span>
                  {folder.lastSuccessfulCheckAtMs === null
                    ? "None recorded"
                    : when(folder.lastSuccessfulCheckAtMs, asOfMs)}
                  {folder.enabled &&
                  folder.isAvailable &&
                  folder.lastCheckAtMs !== folder.lastSuccessfulCheckAtMs &&
                  (folder.lastSeenAtMs ?? 0) < (folder.lastCheckAtMs ?? 0) ? (
                    <span className="folder-warning">Last check incomplete</span>
                  ) : null}
                </div>
              </div>
            );
          })
        )}
        {health.moreFolders ? (
          <p>Showing the first {folders.length} folders. Open Libraries for all folders.</p>
        ) : null}
      </section>
      <div className="health-activity">
        <section className="panel health-panel" aria-label="Active playback">
          <header>
            <MonitorPlay size={16} aria-hidden="true" />
            <h2>Active playback</h2>
            <span className="status-pill">
              {playback.length}
              {health.morePlayback ? "+" : ""}
            </span>
          </header>
          {playback.length === 0 ? (
            <p>No active playback sessions.</p>
          ) : (
            playback.map((session) => (
              <div className="health-row" key={session.key}>
                <div className="health-description">
                  <strong>{session.title}</strong>
                  <span>
                    {session.viewer} · {session.device}
                  </span>
                </div>
                <span className="status-pill" data-state={session.state}>
                  {session.state}
                </span>
              </div>
            ))
          )}
        </section>
        <section className="panel health-panel" aria-label="Connected devices">
          <header>
            <MonitorSmartphone size={16} aria-hidden="true" />
            <h2>Connected devices</h2>
            <span className="status-pill">{devices.length}</span>
          </header>
          {devices.length === 0 ? (
            <p>No devices connected.</p>
          ) : (
            devices.map((device) => (
              <div className="health-row" key={device.id}>
                <div className="health-description">
                  <strong>{device.device}</strong>
                  <span>
                    {device.viewer} · {device.platform}
                  </span>
                </div>
                <span className="status-pill is-positive">Connected</span>
              </div>
            ))
          )}
        </section>
      </div>
      <section className="panel health-panel" aria-label="Recent scans">
        <header>
          <ScanSearch size={16} aria-hidden="true" />
          <h2>Recent scans</h2>
          <Link to="/admin/jobs">View job log</Link>
        </header>
        {scans.length === 0 ? (
          <p>No recent scan results.</p>
        ) : (
          scans.map((scan) => (
            <div className="health-row" key={scan.id}>
              <div className="health-description">
                <strong>
                  {scan.library}
                  <span>
                    {scan.origin === "scheduled"
                      ? "Scheduled check"
                      : scan.origin === "manual"
                        ? "Manual scan"
                        : "Scan · origin unknown"}{" "}
                    · {scan.mode}
                  </span>
                </strong>
                <span>{scanResults(scan)}</span>
                {scan.incompleteFolders ? (
                  <span className="folder-warning">
                    {plural(scan.incompleteFolders, "folder")} couldn’t be read in full. Existing
                    items were kept.
                  </span>
                ) : null}
              </div>
              <div className="health-time">
                <span
                  className="status-pill"
                  data-state={
                    scan.status === "succeeded" && scan.incompleteFolders ? "warning" : scan.status
                  }
                >
                  {scan.status === "succeeded" && scan.incompleteFolders
                    ? "With warnings"
                    : Object.hasOwn(jobStatusLabels, scan.status)
                      ? jobStatusLabels[scan.status as keyof typeof jobStatusLabels]
                      : scan.status}
                </span>
                {when(scan.finishedAtMs ?? scan.createdAtMs, asOfMs)}
              </div>
            </div>
          ))
        )}
      </section>
    </div>
  );
};

export const ServerHealthPage = () => (
  <AdminOnly>
    <Overview />
  </AdminOnly>
);

const Overview = () => {
  const runtime = useRuntime();
  const { scope, offline } = useWorkspace();
  const query = useQuery({
    queryKey: [...scope, "admin", "health"],
    queryFn: () => runtime.admin.serverHealth(),
    enabled: !offline,
    retry: false,
    refetchOnMount: "always",
    staleTime: 30_000,
    gcTime: 0,
    refetchOnWindowFocus: "always",
    refetchInterval: (query) => (query.state.data === null ? false : 15_000),
  });
  const health = query.data;
  const unavailable =
    offline || query.isPaused || query.isError || (health != null && query.isStale);
  return (
    <div className="page page-narrow server-health">
      <PageHeader
        title="Server health"
        subtitle={
          health == null ? undefined : (
            <>Updated {new Date(health.asOfMs).toLocaleTimeString()} · Refreshes every 15 seconds</>
          )
        }
        actions={
          offline || health === null ? undefined : (
            <Button
              onClick={() => void query.refetch({ cancelRefetch: false })}
              disabled={query.isFetching || query.isPaused}
            >
              <RefreshCw size={15} aria-hidden="true" />
              Refresh
            </Button>
          )
        }
      />
      {unavailable ? (
        <StatusState
          title={offline || query.isPaused ? "Server offline" : "Server health unavailable"}
          message="Check your connection and administrator access. Activity and folder status are unavailable until the next refresh."
        />
      ) : health === null ? (
        <StatusState
          title="Server update required"
          message="This server version doesn’t provide a health overview."
        />
      ) : health === undefined ? (
        <div className="panel-skeleton" aria-hidden="true" />
      ) : (
        <HealthSnapshot health={health} />
      )}
    </div>
  );
};
