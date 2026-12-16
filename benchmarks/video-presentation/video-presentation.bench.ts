import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { connectDesktop, expect, test } from "../../tests/e2e/support/desktop";

// Plays generated or external clips in the real desktop app and measures what the viewer pays:
// time to first frame, frames dropped/presented, client CPU and memory (RSS + macOS footprint,
// sustained, peak, and growth) broken down by process role, separated from server CPU/memory.
// LUMEN_VIDEO_BENCH_MEDIA keeps generated clips between runs.
// LUMEN_VIDEO_BENCH_FILES runs comma-separated local media files instead of synthetic clips.
const rounds = Number(process.env.LUMEN_VIDEO_BENCH_ROUNDS ?? 3);
const seconds = Number(process.env.LUMEN_VIDEO_BENCH_SECONDS ?? 20);
const output = process.env.LUMEN_VIDEO_BENCH_OUTPUT ?? "";
const seekAt = Number(process.env.LUMEN_VIDEO_BENCH_SEEK ?? 0);
const preferredAudio = process.env.LUMEN_VIDEO_BENCH_AUDIO ?? "";
const preferredSubtitle = process.env.LUMEN_VIDEO_BENCH_SUBTITLE ?? "";
const externalFiles = (process.env.LUMEN_VIDEO_BENCH_FILES ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);

const syntheticClips = [
  { title: "Bench 1080p60", size: "1920x1080", rate: 60, bitrate: "12M" },
  { title: "Bench 2160p30", size: "3840x2160", rate: 30, bitrate: "25M" },
  { title: "Bench 2160p60", size: "3840x2160", rate: 60, bitrate: "40M" },
] as const;

// LUMEN_VIDEO_BENCH_CLIPS limits the run to clips whose titles contain one of its comma-separated parts.
const clipFilter = (process.env.LUMEN_VIDEO_BENCH_CLIPS ?? "")
  .split(",")
  .map((part) => part.trim())
  .filter((part) => part.length > 0);

interface BenchItem {
  readonly title: string;
  readonly fileName: string;
  readonly sourcePath?: string;
  readonly synthetic?: (typeof syntheticClips)[number];
}

const items: BenchItem[] = (
  externalFiles.length > 0
    ? externalFiles.map((filePath) => {
        const ext = extname(filePath) || ".mkv";
        const title = basename(filePath, ext);
        return { title, fileName: `${title}${ext}`, sourcePath: filePath };
      })
    : syntheticClips.map((clip) => ({
        title: clip.title,
        fileName: `${clip.title}.mkv`,
        synthetic: clip,
      }))
).filter((item) => clipFilter.length === 0 || clipFilter.some((part) => item.title.includes(part)));

const counters = ["droppedVideoFrames", "corruptedVideoFrames"] as const;

const median = (values: number[]) => {
  if (values.length === 0) return 0;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
};

const mean = (values: number[]) =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

const round1 = (value: number) => Math.round(value * 10) / 10;

const cpuSeconds = (time: string): number => {
  const trimmed = time.trim();
  const daySplit = trimmed.split("-");
  const days = daySplit.length === 2 ? Number(daySplit[0]) : 0;
  const hms = (daySplit.length === 2 ? daySplit[1] : daySplit[0]) ?? "0";
  return (
    days * 86400 +
    hms
      .split(":")
      .map(Number)
      .reduce((total, part) => total * 60 + (Number.isFinite(part) ? part : 0), 0)
  );
};

const parseTopMemMiB = (raw: string): number => {
  const match = /^(\d+(?:\.\d+)?)([BKMGT]?)/i.exec(raw.trim());
  if (!match) return 0;
  const value = Number(match[1]);
  const unit = (match[2] ?? "B").toUpperCase();
  if (unit === "G") return value * 1024;
  if (unit === "M") return value;
  if (unit === "K") return value / 1024;
  if (unit === "T") return value * 1024 * 1024;
  return value / (1024 * 1024);
};

const classifyRole = (args: string): string => {
  const trimmed = args.trim();
  if (/(^|\/)ffmpeg(\s|$)/.test(trimmed)) return "ffmpeg";
  if (/(^|\/)ffprobe(\s|$)/.test(trimmed)) return "ffprobe";
  if (/Lumen Video Helper/.test(trimmed)) return "video-helper";
  if (/--type=gpu-process/.test(trimmed)) return "electron-gpu";
  if (/--type=renderer/.test(trimmed)) return "electron-renderer";
  if (/--utility-sub-type=audio/.test(trimmed)) return "electron-audio";
  if (/--utility-sub-type=network/.test(trimmed)) return "electron-network";
  if (/--type=utility/.test(trimmed)) return "electron-utility";
  if (/Electron\.app\/Contents\/MacOS\/Electron|(^|\/)electron(\s|$)/i.test(trimmed))
    return "electron-main";
  return trimmed.split(/\s+/)[0]?.split("/").at(-1) ?? "other";
};

interface ProcessSnapshot {
  readonly pids: number[];
  readonly cpuByPid: Map<number, { readonly cpu: number; readonly role: string }>;
  readonly rssByRole: Record<string, number>;
  readonly totalRssMiB: number;
}

/** CPU seconds and RSS for a process and everything it spawned, grouped by role. */
const treeSnapshot = (root: number): ProcessSnapshot => {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time=,rss=,args="], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  })
    .trim()
    .split("\n")
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(\d+)\s+(.*)$/) ?? [])
    .filter((match) => match.length >= 6)
    .map(([, pid, ppid, time, rss, args]) => ({
      pid: Number(pid),
      ppid: Number(ppid),
      cpu: cpuSeconds(time ?? "0"),
      rssMiB: Number(rss ?? "0") / 1024,
      role: classifyRole(args ?? ""),
    }));
  const tree = new Set([root]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const row of rows)
      if (tree.has(row.ppid) && !tree.has(row.pid)) {
        tree.add(row.pid);
        grew = true;
      }
  }
  const cpuByPid = new Map<number, { cpu: number; role: string }>();
  const rssByRole: Record<string, number> = {};
  let totalRssMiB = 0;
  for (const row of rows) {
    if (!tree.has(row.pid)) continue;
    cpuByPid.set(row.pid, { cpu: row.cpu, role: row.role });
    rssByRole[row.role] = (rssByRole[row.role] ?? 0) + row.rssMiB;
    totalRssMiB += row.rssMiB;
  }
  return { pids: [...tree], cpuByPid, rssByRole, totalRssMiB };
};

const footprintMiB = (pids: readonly number[]): number | null => {
  if (process.platform !== "darwin" || pids.length === 0) return null;
  try {
    const raw = execFileSync("top", ["-l", "1", "-s", "0", "-stats", "pid,mem"], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    const wanted = new Set(pids);
    let total = 0;
    for (const line of raw.split("\n")) {
      const match = /^(\d+)\s+(\S+)/.exec(line.trim());
      if (!match) continue;
      if (wanted.has(Number(match[1]))) total += parseTopMemMiB(match[2] ?? "0");
    }
    return total;
  } catch {
    return null;
  }
};

const serverPidFor = (origin: string): number | null => {
  try {
    const port = new URL(origin).port;
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
    }).trim();
    const pid = Number(out.split("\n")[0]);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
};

test("video presentation", async ({ server, admin, desktop }) => {
  test.setTimeout(1_800_000);
  const media = process.env.LUMEN_VIDEO_BENCH_MEDIA ?? join(server.root, "bench-media");
  await mkdir(media, { recursive: true });
  for (const item of items) {
    if (!item.synthetic) continue;
    const file = join(media, item.fileName);
    if (existsSync(file)) continue;
    execFileSync("ffmpeg", [
      ...["-v", "error", "-y"],
      ...["-f", "lavfi", "-i", `testsrc2=size=${item.synthetic.size}:rate=${item.synthetic.rate}`],
      ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"],
      ...["-t", String(seconds + 20), "-c:v", "libx264", "-preset", "veryfast"],
      ...["-b:v", item.synthetic.bitrate, "-g", String(item.synthetic.rate * 2)],
      ...["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", file],
    ]);
  }
  const library = await server.library(admin.accessToken, "movies", []);
  for (const item of items)
    await copyFile(
      item.sourcePath ?? join(media, item.fileName),
      join(library.path, item.fileName),
    );
  await server.scan(admin.accessToken, library.id);
  const { page, app } = desktop;
  await connectDesktop(page, server);
  const electronPid = await app.evaluate(() => process.pid);
  const serverPid = serverPidFor(server.origin);
  const readCounters = () =>
    page.locator("video").evaluate((video: HTMLVideoElement) => {
      const { droppedVideoFrames, corruptedVideoFrames, totalVideoFrames } =
        video.getVideoPlaybackQuality();
      return {
        droppedVideoFrames,
        corruptedVideoFrames,
        presented: totalVideoFrames - droppedVideoFrames,
      };
    });
  const samples: Record<string, number | string>[] = [];
  for (let round = 1; round <= rounds; round += 1)
    for (const item of items) {
      await page.getByRole("link", { name: "movies", exact: true }).click();
      await page
        .getByRole("button", { name: `Play ${item.title}`, exact: true })
        .first()
        .click();
      await expect
        .poll(() => page.evaluate(() => window.lumen.player.state()), { timeout: 60_000 })
        .toMatchObject({ paused: false });
      const started = await page.evaluate(() => window.lumen.player.state());
      if (started && preferredAudio) {
        const match = started.streams.find(
          (stream) => stream.kind === "audio" && stream.language === preferredAudio,
        );
        if (match && started.selectedAudioStreamId !== match.id)
          await page.evaluate(({ sid, id }) => window.lumen.player.selectAudio(sid, id), {
            sid: started.sessionId,
            id: match.id,
          });
      }
      if (started && preferredSubtitle) {
        if (preferredSubtitle === "off") {
          await page.evaluate(
            (sid) => window.lumen.player.selectSubtitle(sid, null),
            started.sessionId,
          );
        } else {
          const match = started.streams.find(
            (stream) =>
              stream.kind === "subtitle" &&
              (stream.language === preferredSubtitle ||
                stream.title?.toLowerCase().includes(preferredSubtitle.toLowerCase())),
          );
          if (match && started.selectedSubtitleStreamId !== match.id)
            await page.evaluate(({ sid, id }) => window.lumen.player.selectSubtitle(sid, id), {
              sid: started.sessionId,
              id: match.id,
            });
        }
      }
      // Playing again resumes where the last round stopped; measure every round from `seekAt`.
      await page.evaluate(async (target) => {
        const state = await window.lumen.player.state();
        if (state) await window.lumen.player.seek(state.sessionId, target);
      }, seekAt);
      if (seekAt === 0) {
        await expect
          .poll(() =>
            page.evaluate(async () => (await window.lumen.player.state())?.positionSeconds ?? 99),
          )
          .toBeLessThan(1);
      }
      await expect
        .poll(() =>
          page.evaluate(async () => (await window.lumen.player.state())?.positionSeconds ?? 0),
        )
        .toBeGreaterThan(seekAt + 1);
      const timeline = await page.evaluate(() => window.lumen.player.timeline());
      const at = (kind: string) =>
        timeline.findLast((event) => event.kind === kind)?.atMs ?? Number.NaN;
      const beforeCounters = await readCounters();
      const windowStart = performance.now();
      let prevAt = windowStart;
      let prevClient = treeSnapshot(electronPid);
      let prevServer = serverPid === null ? null : treeSnapshot(serverPid);
      const cpuSeries: number[] = [];
      const serverCpuSeries: number[] = [];
      const rssSeries: number[] = [];
      const serverRssSeries: number[] = [];
      const footprintSeries: number[] = [];
      const roleCpuSamples: Record<string, number[]> = {};
      const intervalMs = 1000;
      const steps = Math.max(1, Math.round((seconds * 1000) / intervalMs));
      for (let step = 0; step < steps; step += 1) {
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
        const now = performance.now();
        const dt = (now - prevAt) / 1000;
        const curClient = treeSnapshot(electronPid);
        const curServer = serverPid === null ? null : treeSnapshot(serverPid);
        const roleDelta: Record<string, number> = {};
        let clientCpuDelta = 0;
        for (const [pid, info] of curClient.cpuByPid) {
          const previous = prevClient.cpuByPid.get(pid);
          const delta = previous ? Math.max(0, info.cpu - previous.cpu) : info.cpu;
          roleDelta[info.role] = (roleDelta[info.role] ?? 0) + (delta / dt) * 100;
          clientCpuDelta += delta;
        }
        cpuSeries.push((clientCpuDelta / dt) * 100);
        rssSeries.push(curClient.totalRssMiB);
        for (const [role, value] of Object.entries(roleDelta)) {
          roleCpuSamples[role] ??= [];
          roleCpuSamples[role].push(value);
        }
        const fp = footprintMiB(curClient.pids);
        if (fp !== null) footprintSeries.push(fp);
        if (curServer && prevServer) {
          let serverDelta = 0;
          for (const [pid, info] of curServer.cpuByPid) {
            const previous = prevServer.cpuByPid.get(pid);
            serverDelta += previous ? Math.max(0, info.cpu - previous.cpu) : info.cpu;
          }
          serverCpuSeries.push((serverDelta / dt) * 100);
          serverRssSeries.push(curServer.totalRssMiB);
        }
        prevAt = now;
        prevClient = curClient;
        prevServer = curServer;
      }
      const afterCounters = await readCounters();
      const elapsed = (prevAt - windowStart) / 1000;
      samples.push({
        clip: item.title,
        round,
        firstFrameMs: round1(at("playback_ready") - at("playback_start")),
        cpuPercent: round1(mean(cpuSeries)),
        cpuPeakPercent: round1(Math.max(...cpuSeries)),
        ...Object.fromEntries(
          Object.entries(roleCpuSamples).map(([role, values]) => [
            `cpu ${role}`,
            round1(mean(values)),
          ]),
        ),
        rssMedianMiB: round1(median(rssSeries)),
        rssPeakMiB: round1(Math.max(...rssSeries)),
        rssDeltaMiB: round1((rssSeries.at(-1) ?? 0) - (rssSeries[0] ?? 0)),
        ...(footprintSeries.length > 0
          ? {
              footprintMedianMiB: round1(median(footprintSeries)),
              footprintPeakMiB: round1(Math.max(...footprintSeries)),
              footprintDeltaMiB: round1((footprintSeries.at(-1) ?? 0) - (footprintSeries[0] ?? 0)),
            }
          : {}),
        ...(serverCpuSeries.length > 0
          ? {
              serverCpuPercent: round1(mean(serverCpuSeries)),
              serverRssMedianMiB: round1(median(serverRssSeries)),
            }
          : {}),
        presentedFps: round1((afterCounters.presented - beforeCounters.presented) / elapsed),
        ...Object.fromEntries(
          counters.map((name) => [name, (afterCounters[name] ?? 0) - (beforeCounters[name] ?? 0)]),
        ),
      });
      await page.evaluate(() => window.lumen.player.stop());
      await expect.poll(() => page.evaluate(() => window.lumen.player.state())).toBeNull();
      await page.evaluate(() => history.back());
    }
  const summary = Object.fromEntries(
    items.map((item) => {
      const own = samples.filter((sample) => sample.clip === item.title);
      const keys = Object.keys(own[0] ?? {}).filter((key) => key !== "clip" && key !== "round");
      return [
        item.title,
        Object.fromEntries(
          keys.map((key) => [key, round1(median(own.map((sample) => Number(sample[key]))))]),
        ),
      ];
    }),
  );
  console.log(`median over ${rounds} rounds of ${seconds}s:`, summary);
  if (output !== "")
    await writeFile(
      output,
      JSON.stringify({ platform: process.platform, seconds, rounds, summary, samples }, null, 2),
    );
});
