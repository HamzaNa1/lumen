import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test as base, expect } from "@playwright/test";

import { collectBrowserErrors } from "./browser-errors";
import { openDatabase } from "./database";

export const repository = resolve(import.meta.dirname, "../../..");
export const password = "correct horse battery staple";
export const serverVersion: string = JSON.parse(
  readFileSync(join(repository, "apps/server/package.json"), "utf8"),
).version;
export interface Account {
  accessToken: string;
  sessionId: string;
  userId: string;
  deviceId: string;
}
export interface Item {
  id: string;
  title: string;
  kind: string;
  parentId: string | null;
  indexNumber: number | null;
  indexNumberEnd: number | null;
}
export interface Playback {
  sessionId: string;
  grantToken: string;
  streamUrl: string;
  trackId: string;
  adaptive?: boolean;
  streams: { id: string; kind: string; codec: string }[];
  chapters?: { title: string; startSeconds: number; endSeconds: number }[];
}

export class Server {
  origin = "";
  discoveryPort: number | null = null;
  readonly log: string[] = [];
  private child: ChildProcess | undefined;
  private environment: NodeJS.ProcessEnv = {};
  constructor(
    readonly root: string,
    readonly mediaFormat = "mp4",
  ) {}
  get databasePath() {
    return join(this.root, "server.sqlite");
  }
  async start(overrides: NodeJS.ProcessEnv = {}) {
    this.environment = overrides;
    const environment = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("LUMEN_")),
    );
    const child = spawn("bun", [join(repository, "tests/e2e/support/server-entry.ts")], {
      cwd: repository,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: {
        ...environment,
        LUMEN_DATABASE_PATH: this.databasePath,
        LUMEN_DATA_DIR: this.root,
        LUMEN_HOST: "127.0.0.1",
        LUMEN_WEB_APP: "required",
        LUMEN_LOG_FORMAT: "json",
        LUMEN_MAX_REQUESTS_PER_MINUTE: "100000",
        LUMEN_LOGIN_ATTEMPTS_PER_MINUTE: "1000",
        ...overrides,
      },
    });
    this.child = child;
    child.stdout?.on("data", (chunk: Buffer) => this.log.push(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => this.log.push(chunk.toString()));
    const abort = new AbortController();
    const timeout = AbortSignal.timeout(30_000);
    timeout.addEventListener("abort", () => abort.abort(timeout.reason), {
      once: true,
      signal: abort.signal,
    });
    try {
      const ready = await Promise.race([
        once(child, "message", { signal: abort.signal }).then(([message]) => {
          if (typeof message?.origin !== "string")
            throw new Error("Server did not report an origin");
          return {
            origin: message.origin as string,
            discoveryPort:
              typeof message?.discoveryPort === "number" ? message.discoveryPort : null,
          };
        }),
        once(child, "exit", { signal: abort.signal }).then(([code]) => {
          throw new Error(`Server exited (${code}): ${this.log.join("")}`);
        }),
      ]);
      this.origin = ready.origin;
      this.discoveryPort = ready.discoveryPort;
      expect((await this.request("/health/ready")).status).toBe(200);
    } finally {
      abort.abort();
    }
    // The scheduler queues a library check as it starts. A library added before that check runs
    // can be picked up by it, and a scan the scenario then asks for is refused as already running.
    await expect
      .poll(() => this.libraryCheckSettled(), { timeout: 30_000, intervals: [10] })
      .toBe(true);
  }
  private libraryCheckSettled() {
    const database = openDatabase(this.databasePath, { readOnly: true });
    try {
      const { checks, active } = database
        .prepare(
          `select count(*) as checks,
             coalesce(sum(state in ('pending', 'running')), 0) as active
           from jobs where kind = 'library-watcher'`,
        )
        .get() as { checks: number; active: number };
      return checks > 0 && active === 0;
    } finally {
      database.close();
    }
  }
  async stop() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    // Closing IPC invokes the entrypoint's graceful shutdown on Windows as well as POSIX.
    child.disconnect();
    const deadline = AbortSignal.timeout(15_000);
    const kill = () => child.kill("SIGKILL");
    deadline.addEventListener("abort", kill, { once: true });
    try {
      const [code, signal] = await exited;
      expect({ code, signal }, this.log.join("")).toEqual({ code: 0, signal: null });
    } finally {
      deadline.removeEventListener("abort", kill);
    }
    this.child = undefined;
  }
  async restart() {
    await this.stop();
    await this.start(this.environment);
  }
  async advanceTime(advanceMs: number) {
    const child = this.child;
    if (!child?.connected) throw new Error("Server is not connected");
    const id = crypto.randomUUID();
    const acknowledged = once(child, "message", { signal: AbortSignal.timeout(5000) });
    child.send({ id, advanceMs });
    expect((await acknowledged)[0]).toEqual({ id });
  }
  request(path: string, init: RequestInit = {}) {
    return fetch(new URL(path, this.origin), {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
  }
  async api<T = unknown>(
    path: string,
    {
      token,
      body,
      method = body === undefined ? "GET" : "POST",
      status = method === "POST" ? 201 : 200,
    }: {
      token?: string;
      body?: unknown;
      method?: string;
      status?: number;
    } = {},
  ): Promise<T> {
    const response = await this.request(`/api/v1${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    expect(response.status, `${method} ${path}: ${text}`).toBe(status);
    return (text ? JSON.parse(text) : null) as T;
  }
  register(username = "admin") {
    return this.api<Account>("/auth/register", {
      body: {
        username,
        displayName: username,
        password,
        deviceId: crypto.randomUUID(),
        deviceName: "E2E",
        platform: "desktop",
        platformDeviceId: null,
      },
    });
  }
  login(username = "admin") {
    return this.api<Account>("/auth/login", {
      status: 200,
      body: {
        username,
        password,
        deviceId: crypto.randomUUID(),
        deviceName: "E2E",
        platform: "desktop",
        platformDeviceId: null,
      },
    });
  }
  async library(
    token: string,
    kind: "movies" | "shows" | "music",
    files: readonly string[],
    fixtures: Readonly<Record<string, string>> = {},
  ) {
    const id = crypto.randomUUID();
    const path = join(this.root, id);
    await mkdir(path);
    for (const name of files) await this.media(path, name);
    for (const [name, fixture] of Object.entries(fixtures))
      await this.copyFixture(path, name, fixture);
    await this.api("/libraries", { token, body: { id, name: kind, slug: id, kind } });
    const rootId = crypto.randomUUID();
    await this.api(`/libraries/${id}/roots`, {
      token,
      body: { id: rootId, libraryId: id, path, priority: 0 },
    });
    await this.scan(token, id);
    return { id, path, rootId };
  }
  async media(root: string, name: string) {
    return this.copyFixture(
      root,
      this.mediaFormat === "webm" ? name.replace(/\.(mp4|mkv)$/i, ".webm") : name,
      `playback.${this.mediaFormat}`,
    );
  }
  private async copyFixture(root: string, name: string, fixture: string) {
    const destination = join(root, name);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(repository, "tests/fixtures", fixture), destination);
    return destination;
  }
  async scan(token: string, libraryId: string, mode = "incremental") {
    const run = await this.api<{ runId: string }>("/scans", {
      token,
      status: 202,
      body: { libraryId, mode },
    });
    await expect
      .poll(
        async () => (await this.api<{ status: string }>(`/scans/${run.runId}`, { token })).status,
        { timeout: 30_000, intervals: [25] },
      )
      .toBe("succeeded");
    return this.api<Record<string, unknown>>(`/scans/${run.runId}`, { token });
  }
  async items(token: string, libraryId: string) {
    return (await this.api<{ items: Item[] }>(`/items?libraryId=${libraryId}&limit=100`, { token }))
      .items;
  }
  play(token: string, itemId: string) {
    return this.api<Playback>("/playback/sessions", { token, body: { trackId: itemId } });
  }
}

export const test = base.extend<{
  server: Server;
  admin: Account;
  serverEnvironment: NodeJS.ProcessEnv;
  startServer: boolean;
}>({
  serverEnvironment: [{}, { option: true }],
  startServer: [true, { option: true }],
  launchOptions: async ({ browserName, launchOptions }, use) => {
    if (browserName !== "firefox" || process.platform !== "darwin") return use(launchOptions);
    // macOS Firefox needs an accessible Application Support directory even with a temporary profile.
    const home = await mkdtemp(join(tmpdir(), "lumen-firefox-"));
    try {
      // macOS adds a deny-delete ACL when it creates these directories itself.
      for (const path of ["Library/Application Support", "Documents", "Downloads"])
        await mkdir(join(home, path), { recursive: true });
      await use({
        ...launchOptions,
        env: { ...process.env, ...launchOptions.env, CFFIXED_USER_HOME: home },
      });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
  context: async ({ context }, use) => {
    const errors = await collectBrowserErrors(context);
    try {
      await use(context);
    } finally {
      expect(errors, "Uncaught browser errors").toEqual([]);
    }
  },
  server: async ({ playwright: _playwright, serverEnvironment, startServer }, use, testInfo) => {
    const server = new Server(
      await mkdtemp(join(tmpdir(), "lumen-e2e-")),
      ["firefox", "webkit"].includes(testInfo.project.name) ? "webm" : "mp4",
    );
    try {
      if (startServer) await server.start(serverEnvironment);
      await use(server);
    } finally {
      await server.stop();
      const path = testInfo.outputPath("server.log");
      await writeFile(path, server.log.join(""));
      await testInfo.attach("server log", { path, contentType: "text/plain" });
      await rm(server.root, { recursive: true, force: true });
    }
  },
  admin: async ({ server }, use) => {
    await use(await server.register());
  },
});
export { expect } from "@playwright/test";
