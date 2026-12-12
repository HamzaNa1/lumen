import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { DecodeRequest } from "../src/decoder/worker";
import { verifyMacosLibraries } from "./lib/macos-libraries";
import { nativeFiles } from "./lib/native-files";

interface NativeManifest {
  readonly version: 1;
  readonly platform: NodeJS.Platform;
  readonly ffmpegVersion: string;
  readonly files: Readonly<Record<string, string>>;
}

const manifestName = "player-manifest.json";
const platform = process.platform;
const binary = platform === "win32" ? "lumen-player.exe" : "lumen-player";
const candidates = [
  join(process.cwd(), "apps", "desktop", "resources", "native", "player", binary),
  join(process.cwd(), "resources", "native", "player", binary),
];
const found = candidates.find(existsSync);
if (found === undefined) {
  throw new Error(`Packaged player binary is missing: ${candidates.join(", ")}`);
}
if (platform !== "win32") accessSync(found, constants.X_OK);

const root = dirname(found);
if (platform === "darwin") verifyMacosLibraries(root);
const executable = (tool: string) => join(root, platform === "win32" ? `${tool}.exe` : tool);
const version = (tool: string) =>
  execFileSync(executable(tool), ["-version"], {
    encoding: "utf8",
  }).split(" ")[2];
const ffmpegVersion = version("ffmpeg");
if (!ffmpegVersion || ffmpegVersion !== version("ffprobe"))
  throw new Error("FFmpeg tools are missing or mismatched");
const manifestPath = join(root, manifestName);
const relativePath = (path: string): string => relative(root, path).split(sep).join("/");
const digest = (path: string): string =>
  createHash("sha256").update(readFileSync(path)).digest("hex");
const currentFiles = (): Record<string, string> =>
  Object.fromEntries(
    [...nativeFiles(root)]
      .filter((path) => basename(path) !== manifestName)
      .sort((left, right) => relativePath(left).localeCompare(relativePath(right)))
      .map((path) => [relativePath(path), digest(path)]),
  );

if (process.argv.includes("--write-manifest")) {
  const clip = Bun.file(join(import.meta.dirname, "../../../tests/fixtures/playback-ac3.mkv"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(clip),
  });
  const input: DecodeRequest = {
    directory: root,
    url: new URL("/file", server.url).href,
    position: 0,
    audio: 1,
    subtitle: null,
    stereo: true,
    force: true,
  };
  const worker = Bun.spawn([found], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
  });
  try {
    worker.stdin.write(`${JSON.stringify(input)}\n`);
    await worker.stdin.flush();
    const ready = await worker.stderr.getReader().read();
    if (ready.done) throw new Error("Packaged player could not probe the test clip");
    worker.stdin.write("play\n");
    await worker.stdin.flush();
    const media = await new Response(worker.stdout).arrayBuffer();
    if ((await worker.exited) !== 0) throw new Error("Packaged player conversion failed");
    execFileSync(
      executable("ffmpeg"),
      ["-v", "error", "-xerror", "-i", "pipe:0", "-map", "0:v", "-map", "0:a", "-f", "null", "-"],
      { input: Buffer.from(media) },
    );
  } finally {
    worker.stdin.end();
    server.stop(true);
  }
  const manifest: NativeManifest = { version: 1, platform, ffmpegVersion, files: currentFiles() };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(manifestPath);
} else {
  if (!existsSync(manifestPath)) throw new Error(`Native manifest is missing: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as NativeManifest;
  if (manifest.version !== 1 || manifest.platform !== platform) {
    throw new Error(`Native manifest does not match ${platform}`);
  }
  const actual = currentFiles();
  if (JSON.stringify(actual) !== JSON.stringify(manifest.files)) {
    throw new Error("Packaged player files do not match the native manifest");
  }
  console.log(`${found} (${manifest.ffmpegVersion})`);
}
