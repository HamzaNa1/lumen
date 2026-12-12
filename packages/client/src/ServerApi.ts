import {
  AdjacentEpisodes,
  type ArtworkRef,
  BROWSER_CSRF_HEADER,
  BrowserSession,
  type CatalogItem,
  CatalogItemDetails,
  type CatalogItemPage,
  CatalogSearchResult,
  type ContinueWatchingVisibility,
  DirectoryListing,
  type DownloadRevision,
  DownloadSyncResponse,
  type DownloadSyncResult,
  DownloadTicket,
  EpisodeOrderOptions,
  type EpisodeOrderSelection,
  EpisodePlacement,
  HomeContent,
  type HomeResult,
  JobLogEntry,
  type LibraryAccess,
  type LibraryBrowse,
  LibraryRoot,
  type LibrarySummary,
  ManagedUser,
  MediaChapter,
  MetadataMatchOptions,
  type MetadataMatchSelection,
  normalizeOrigin,
  PlayableMedia,
  PlayableStream,
  type PlayerSession,
  type PlayerState,
  PreloadTicket,
  type ScanRun,
  ServerAdvertisedRoutes,
  type ServerDiscovery,
  ServerHealth,
  ServerInfo,
  ServerVerifyResponse,
  type StartPlaybackBody,
  type TrackChoiceInput,
  TrackMemory,
  TrackPreferences,
  type TrackPreferencesPatch,
  TranscodingSettings,
  User,
  UserRole,
} from "@lumen/contracts";
import { Schema } from "effect";
import {
  AuthenticationRequiredError,
  assertCompatibleApi,
  parseRetryAfterSeconds,
  RequestCancelledError,
  ServerHttpError,
  ServerUnreachableError,
} from "./errors.ts";

export type ServerIdentity = ServerInfo;

const accessDenied = (cause: unknown) =>
  cause instanceof AuthenticationRequiredError ||
  (cause instanceof ServerHttpError && (cause.status === 401 || cause.status === 403));

/** A token session, as returned to clients that store and present the token themselves. */
export interface AccountSession {
  readonly userId: string;
  readonly role: UserRole;
  readonly sessionId: string;
  readonly accessToken: string;
  readonly accessExpiresAtMs: number;
}

/**
 * How a request relates to the session: "none" sends no credentials, "credentials" attaches them,
 * and "session" also reports a rejected session to the owner of this client.
 */
type RequestAuth = "none" | "credentials" | "session";

export type { UserRole };
export type LibraryKind = LibrarySummary["kind"];
export type ScanMode = ScanRun["mode"];

/** How a platform proves who it is: a bearer token on desktop, the session cookie in a browser. */
export interface ApiCredentials {
  /** Adds credentials to an outgoing request. Throws when there is no session to send. */
  readonly authorize: (request: { readonly method: string; readonly headers: Headers }) => void;
  /** How the transport treats cookies. Left to the transport's default when omitted. */
  readonly cookies?: "include" | "omit" | "same-origin";
}

export const bearerCredentials = (accessToken: () => string | null): ApiCredentials => ({
  authorize: ({ headers }) => {
    const token = accessToken();
    if (token === null) throw new AuthenticationRequiredError();
    headers.set("authorization", `Bearer ${token}`);
  },
});

/** Same-origin cookie session. State-changing requests carry the header the server checks for CSRF. */
export const cookieCredentials = (): ApiCredentials => ({
  authorize: ({ method, headers }) => {
    if (method !== "GET" && method !== "HEAD") headers.set(BROWSER_CSRF_HEADER, "1");
  },
  cookies: "same-origin",
});

/** The transport: `fetch`, or a stand-in for it. */
export type FetchLike = (input: URL, init: RequestInit) => Promise<Response>;

export interface ServerApiOptions {
  readonly origin: string;
  readonly credentials: ApiCredentials;
  readonly fetchImpl?: FetchLike;
  /** Called when the server rejects this client's session. */
  readonly onUnauthorized?: () => void;
  /** Called when the current route is unreachable; returns the replacement origin if failover succeeded. */
  readonly onUnreachable?: (failedOrigin: string) => Promise<string | null>;
}

/** What the sign-in forms collect, wherever they are shown. */
export interface CredentialsInput {
  readonly username: string;
  readonly displayName?: string | undefined;
  readonly password: string;
}

/** How this client identifies itself to the server when it signs in. */
export interface DeviceDescription {
  readonly deviceId: string;
  readonly deviceName: string;
  readonly platform: "web" | "desktop";
}

export interface CreateUserInput {
  readonly username: string;
  readonly displayName: string;
  readonly password: string;
  readonly role?: UserRole | undefined;
  readonly libraryAccess?: LibraryAccess | undefined;
  readonly canDownload?: boolean | undefined;
}

export interface UpdateUserInput {
  readonly displayName?: string | undefined;
  readonly password?: string | undefined;
  readonly role?: UserRole | undefined;
  readonly libraryAccess?: LibraryAccess | undefined;
  readonly isActive?: boolean | undefined;
  readonly canDownload?: boolean | undefined;
}

export interface CreateLibraryInput {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly kind: LibraryKind;
  /** The library's first folder on the server. */
  readonly root?: { readonly id: string; readonly path: string } | undefined;
}

export interface UpdateLibraryInput {
  readonly name?: string | undefined;
  readonly slug?: string | undefined;
  readonly kind?: LibraryKind | undefined;
  readonly isEnabled?: boolean | undefined;
}

export interface AddLibraryRootInput {
  readonly id: string;
  readonly libraryId: string;
  readonly path: string;
  readonly priority: number;
}

export interface ReplaceLibraryRootInput extends AddLibraryRootInput {
  readonly replacesRootId: string;
}

export interface MetadataSettings {
  readonly tmdbConfigured: boolean;
}

export interface ArtworkImage {
  readonly mimeType: "image/jpeg" | "image/png" | "image/webp";
  readonly bytes: Uint8Array;
}

const sessionSchema = Schema.Struct({
  userId: Schema.String,
  role: Schema.optional(UserRole),
  sessionId: Schema.String,
  accessToken: Schema.String,
  accessExpiresAtMs: Schema.Number,
});

const libraryEntrySchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  slug: Schema.String,
  kind: Schema.Literals(["movies", "shows", "music"]),
  isEnabled: Schema.Boolean,
  createdAtMs: Schema.Number,
  updatedAtMs: Schema.Number,
});
const librarySchema = Schema.Array(libraryEntrySchema);

const scanRunSchema = Schema.Struct({
  id: Schema.String,
  libraryId: Schema.String,
  mode: Schema.Literals(["full", "incremental", "refresh"]),
  status: Schema.Literals(["queued", "running", "succeeded", "failed", "cancelled"]),
  startedAtMs: Schema.NullOr(Schema.Number),
  finishedAtMs: Schema.NullOr(Schema.Number),
  errorCode: Schema.NullOr(Schema.String),
  errorMessage: Schema.NullOr(Schema.String),
  createdAtMs: Schema.Number,
});

// When no catalog items match, search can return music entities that have no item page.
const isMusicSearchPage = Schema.is(
  Schema.Struct({ items: Schema.NonEmptyArray(CatalogSearchResult) }),
);

const itemPageSchema = Schema.Struct({
  genres: Schema.optional(Schema.Array(Schema.String)),
  items: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      libraryId: Schema.String,
      title: Schema.String,
      kind: Schema.String,
      durationMs: Schema.NullOr(Schema.Number),
      year: Schema.NullOr(Schema.Number),
      communityRating: Schema.optional(Schema.NullOr(Schema.Number)),
      artworkId: Schema.NullOr(Schema.String),
      artworkRevision: Schema.optional(Schema.NullOr(Schema.String)),
      completed: Schema.optional(Schema.Boolean),
      resumePositionSeconds: Schema.NullOr(Schema.Number),
      parentId: Schema.optional(Schema.NullOr(Schema.String)),
      indexNumber: Schema.optional(Schema.NullOr(Schema.Number)),
      indexNumberEnd: Schema.optional(Schema.NullOr(Schema.Number)),
      placement: Schema.optional(EpisodePlacement),
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
});

const playerSessionSchema = Schema.Struct({
  sessionId: Schema.String,
  itemId: Schema.String,
  titleId: Schema.optional(Schema.NullOr(Schema.String)),
  sourceId: Schema.String,
  title: Schema.String,
  streamUrl: Schema.String,
  durationSeconds: Schema.NullOr(Schema.Number),
  streams: Schema.Array(PlayableStream),
  grantExpiresInSeconds: Schema.Number,
  grantToken: Schema.String,
  trackMemory: Schema.optional(TrackMemory),
  media: Schema.optional(PlayableMedia),
  adaptive: Schema.optional(Schema.Boolean),
  chapters: Schema.optional(Schema.Array(MediaChapter)),
});

const serverNameSchema = Schema.Struct({ displayName: Schema.String.check(Schema.isMinLength(1)) });
const metadataSettingsSchema = Schema.Struct({ tmdbConfigured: Schema.Boolean });
const runSchema = Schema.Struct({ runId: Schema.String });

const ARTWORK_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
const MAX_ARTWORK_BYTES = 20_000_000;
const JSON_HEADERS = { "content-type": "application/json" };

export { normalizeOrigin };

export const decode = <S extends Schema.Decoder<unknown, never>>(
  schema: S,
  value: unknown,
): S["Type"] => Schema.decodeUnknownSync(schema)(value);

const decodeSession = (value: unknown): AccountSession => {
  const session = decode(sessionSchema, value);
  return { ...session, role: session.role ?? "user" };
};

const readJson = async (response: Response): Promise<unknown> => {
  if (!response.ok) {
    const retryAfterSeconds = parseRetryAfterSeconds(
      response.headers.get("retry-after"),
      Date.now(),
    );
    let message = `Server request failed (${response.status})`;
    try {
      const body = (await response.json()) as { message?: unknown };
      if (typeof body.message === "string") message = body.message;
    } catch {}
    throw new ServerHttpError(message, response.status, retryAfterSeconds);
  }
  return response.json() as Promise<unknown>;
};

// An explicit denial replaces cached titles, including when it crosses desktop IPC.
const nullOnAccessDenied = (cause: unknown): null => {
  if (accessDenied(cause)) return null;
  throw cause;
};

const jsonBody = (method: string, value: unknown): RequestInit => ({
  method,
  headers: JSON_HEADERS,
  body: JSON.stringify(value),
});

export const parseIdentity = (value: unknown): ServerIdentity => {
  const identity = decode(ServerInfo, value);
  assertCompatibleApi(identity.apiVersion);
  return identity;
};

/**
 * The server's HTTP API, independent of platform. Credentials and transport are injected, so the
 * same endpoint definitions serve the desktop's bearer tokens and the browser's cookie session.
 *
 * Requests are never retried here: callers decide which reads are safe to repeat, and a mutation
 * that failed in transit may already have taken effect.
 */
export class ServerApi {
  private origin: string;
  private readonly fetchImpl: FetchLike;
  private readonly credentials: ApiCredentials;
  private readonly onUnauthorized: (() => void) | undefined;
  private readonly onUnreachable: ((failedOrigin: string) => Promise<string | null>) | undefined;
  private serverIdentity: ServerIdentity | null = null;
  private scope = new AbortController();

  constructor(options: ServerApiOptions) {
    this.origin = normalizeOrigin(options.origin);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.credentials = options.credentials;
    this.onUnauthorized = options.onUnauthorized;
    this.onUnreachable = options.onUnreachable;
  }

  get serverOrigin(): string {
    return this.origin;
  }

  setServerOrigin(origin: string): void {
    this.origin = normalizeOrigin(origin);
  }

  get supportsTranscoding(): boolean {
    return this.serverIdentity?.capabilities?.transcoding === true;
  }

  get supportsTextSubtitles(): boolean {
    return this.serverIdentity?.capabilities?.textSubtitles === true;
  }

  get supportsAdaptive(): boolean {
    return this.serverIdentity?.capabilities?.adaptiveStreaming === true;
  }

  get supportsWatchGroups(): boolean {
    return this.serverIdentity?.capabilities?.watchGroups === true;
  }

  get supportsTrackMemory(): boolean {
    return this.serverIdentity?.capabilities?.trackMemory === true;
  }

  get supportsQualityMemory(): boolean {
    return this.serverIdentity?.capabilities?.qualityMemory === true;
  }

  get supportsAdjacentEpisodes(): boolean {
    return this.serverIdentity?.capabilities?.adjacentEpisodes === true;
  }

  get supportsContinueWatchingVisibility(): boolean {
    return this.serverIdentity?.capabilities?.continueWatchingVisibility === true;
  }

  get supportsDownloads(): boolean {
    return this.serverIdentity?.capabilities?.downloads === true;
  }

  get supportsPreload(): boolean {
    return this.serverIdentity?.capabilities?.preload === true;
  }

  get supportsLibraryFolders(): boolean {
    return this.serverIdentity?.capabilities?.libraryFolders === true;
  }

  get supportsArtworkWidths(): boolean {
    return this.serverIdentity?.capabilities?.artworkWidths === true;
  }

  get supportsServerRoutes(): boolean {
    return this.serverIdentity?.capabilities?.serverRoutes === true;
  }

  /** The server this client talks to, once it has said who it is. */
  get serverId(): string | null {
    return this.serverIdentity?.serverId ?? null;
  }

  /**
   * Ends the current session's request scope: outstanding requests are aborted, and a response
   * that still arrives is rejected instead of reaching the next session's caches.
   */
  cancelPending(): void {
    const previous = this.scope;
    this.scope = new AbortController();
    previous.abort(new RequestCancelledError());
  }

  private async send(
    path: string,
    init: RequestInit,
    auth: RequestAuth,
    allowFailover = true,
  ): Promise<unknown> {
    const scope = this.scope;
    const headers = new Headers(init.headers);
    const method = (init.method ?? "GET").toUpperCase();
    if (auth !== "none") this.credentials.authorize({ method, headers });
    const signal =
      init.signal == null ? scope.signal : AbortSignal.any([scope.signal, init.signal]);
    const checkAborted = (fallback?: unknown): void => {
      if (scope.signal.aborted) throw new RequestCancelledError();
      if (init.signal?.aborted === true)
        throw init.signal.reason instanceof Error
          ? init.signal.reason
          : (fallback ?? new RequestCancelledError());
    };
    const attemptedOrigin = this.origin;
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, attemptedOrigin), {
        ...init,
        headers,
        redirect: "manual",
        signal,
        ...(this.credentials.cookies === undefined
          ? {}
          : { credentials: this.credentials.cookies }),
      });
    } catch (cause) {
      checkAborted(cause);
      if (allowFailover && auth === "session" && this.onUnreachable !== undefined) {
        if (method === "GET" || method === "HEAD") {
          const nextOrigin = await this.onUnreachable(attemptedOrigin).catch(() => null);
          checkAborted();
          if (nextOrigin !== null && nextOrigin !== attemptedOrigin) {
            this.origin = normalizeOrigin(nextOrigin);
            return this.send(path, init, auth, false);
          }
        } else {
          // Do not replay a mutation that may have reached the server; still fail over for the next call.
          void this.onUnreachable(attemptedOrigin).catch(() => undefined);
        }
      }
      throw new ServerUnreachableError({ cause });
    }
    checkAborted();
    try {
      const value = await readJson(response);
      checkAborted();
      return value;
    } catch (cause) {
      checkAborted(cause);
      if (auth === "session" && cause instanceof ServerHttpError && cause.status === 401)
        this.onUnauthorized?.();
      throw cause;
    }
  }

  /** An authenticated request. The response is validated when a schema is given. */
  async request<T>(
    path: string,
    init: RequestInit = {},
    schema?: Schema.Decoder<unknown, never>,
  ): Promise<T> {
    const value = await this.send(path, init, "session");
    return schema === undefined ? (value as T) : (decode(schema, value) as T);
  }

  // Discovery

  async identity(signal?: AbortSignal): Promise<ServerIdentity> {
    this.serverIdentity = parseIdentity(
      await this.send(
        "/api/v1/server",
        signal === undefined ? { cache: "no-store" } : { cache: "no-store", signal },
        "none",
      ),
    );
    return this.serverIdentity;
  }

  /** Local-network routes the server reports for itself; empty on older servers. */
  async advertisedRoutes(signal?: AbortSignal): Promise<ServerAdvertisedRoutes> {
    if (!this.supportsServerRoutes) return { routes: [] };
    return this.request(
      "/api/v1/server/routes",
      signal === undefined ? { cache: "no-store" } : { cache: "no-store", signal },
      ServerAdvertisedRoutes,
    );
  }

  /** Asks the server to prove it holds `sessionId` without presenting the bearer secret. */
  async verifyRoute(sessionId: string, challenge: string, signal?: AbortSignal): Promise<string> {
    const value = await this.send(
      "/api/v1/server/verify",
      {
        ...jsonBody("POST", { sessionId, challenge }),
        cache: "no-store",
        ...(signal === undefined ? {} : { signal }),
      },
      "none",
    );
    return decode(ServerVerifyResponse, value).proof;
  }

  async setupRequired(fallback = false): Promise<boolean> {
    try {
      const value = await this.send("/api/v1/auth/setup", { cache: "no-store" }, "none");
      return decode(Schema.Struct({ setupRequired: Schema.Boolean }), value).setupRequired;
    } catch (cause) {
      if (cause instanceof ServerHttpError && cause.status === 404) return fallback;
      throw cause;
    }
  }

  async discover(): Promise<ServerDiscovery> {
    const identity = await this.identity();
    return {
      origin: this.serverOrigin,
      identity,
      setupRequired: await this.setupRequired(identity.setupRequired ?? false),
    };
  }

  // Token sessions: the caller stores the returned token and presents it as a bearer credential.

  async tokenRegister(input: CredentialsInput, device: DeviceDescription): Promise<AccountSession> {
    return decodeSession(
      await this.send(
        "/api/v1/auth/register",
        jsonBody("POST", {
          username: input.username,
          displayName: input.displayName ?? input.username,
          password: input.password,
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          platform: device.platform,
          platformDeviceId: device.deviceId,
        }),
        "none",
      ),
    );
  }

  async tokenLogin(input: CredentialsInput, device: DeviceDescription): Promise<AccountSession> {
    return decodeSession(
      await this.send(
        "/api/v1/auth/login",
        jsonBody("POST", {
          username: input.username,
          password: input.password,
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          platform: device.platform,
          platformDeviceId: device.deviceId,
        }),
        "none",
      ),
    );
  }

  async migrateLegacyToken(refreshToken: string, signal?: AbortSignal): Promise<AccountSession> {
    return decodeSession(
      await this.send(
        "/api/v1/auth/migrate-session",
        {
          ...jsonBody("POST", { refreshToken }),
          ...(signal === undefined ? {} : { signal }),
        },
        "none",
      ),
    );
  }

  // Browser sessions: the server keeps the token in an HttpOnly cookie and answers with the account.

  async browserRegister(
    input: CredentialsInput,
    device: DeviceDescription,
  ): Promise<BrowserSession> {
    return this.signIn(
      "/api/v1/auth/browser/register",
      jsonBody("POST", {
        username: input.username,
        displayName: input.displayName ?? input.username,
        password: input.password,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
      }),
    );
  }

  async browserLogin(input: CredentialsInput, device: DeviceDescription): Promise<BrowserSession> {
    return this.signIn(
      "/api/v1/auth/browser/login",
      jsonBody("POST", {
        username: input.username,
        password: input.password,
        deviceId: device.deviceId,
        deviceName: device.deviceName,
      }),
    );
  }

  private async signIn(path: string, init: RequestInit): Promise<BrowserSession> {
    return decode(BrowserSession, await this.send(path, init, "credentials"));
  }

  /** The signed-in browser session, or null when there is none to restore. */
  async browserSession(): Promise<BrowserSession | null> {
    try {
      const value = await this.send("/api/v1/auth/browser/session", { cache: "no-store" }, "none");
      return decode(BrowserSession, value);
    } catch (cause) {
      if (cause instanceof ServerHttpError && cause.status === 401) return null;
      throw cause;
    }
  }

  async browserLogout(): Promise<void> {
    await this.request("/api/v1/auth/browser/logout", jsonBody("POST", {}));
  }

  async me(signal?: AbortSignal): Promise<User> {
    return this.request("/api/v1/auth/me", signal === undefined ? {} : { signal }, User);
  }

  // Catalog

  private get supportsBrowsing(): boolean {
    return this.serverIdentity?.capabilities?.libraryBrowsing === true;
  }

  async libraries(): Promise<ReadonlyArray<LibrarySummary>> {
    const libraries = await this.request<ReadonlyArray<LibrarySummary>>(
      "/api/v1/libraries",
      {},
      librarySchema,
    );
    return libraries.map((library) => ({ ...library, supportsBrowsing: this.supportsBrowsing }));
  }

  async items(
    libraryId: string,
    cursor: string | null = null,
    browse?: LibraryBrowse,
  ): Promise<CatalogItemPage | null> {
    const query = new URLSearchParams({ libraryId, limit: "50" });
    if (browse && this.supportsBrowsing) {
      for (const [key, value] of Object.entries(browse)) query.set(key, value);
    }
    if (cursor !== null) query.set("cursor", cursor);
    return this.request<CatalogItemPage>(
      `/api/v1/items?${query.toString()}`,
      {},
      itemPageSchema,
    ).catch(nullOnAccessDenied);
  }

  async home(): Promise<HomeResult> {
    try {
      const content = await this.request<HomeContent>("/api/v1/home", {}, HomeContent);
      return { ...content, canHideContinueWatching: this.supportsContinueWatchingVisibility };
    } catch (cause) {
      if (accessDenied(cause)) return null;
      throw cause;
    }
  }

  /** False means the viewer no longer has access, including across desktop IPC. */
  async setContinueWatchingVisibility(input: ContinueWatchingVisibility): Promise<boolean> {
    if (!this.supportsContinueWatchingVisibility)
      throw new Error("This server cannot hide titles from Continue watching");
    try {
      await this.request("/api/v1/home/continue-watching", jsonBody("PUT", input));
      return true;
    } catch (cause) {
      if (accessDenied(cause)) return false;
      throw cause;
    }
  }

  async itemDetails(itemId: string): Promise<CatalogItemDetails> {
    return this.request(`/api/v1/items/${encodeURIComponent(itemId)}`, {}, CatalogItemDetails);
  }

  async itemChildren(itemId: string, cursor: string | null = null): Promise<CatalogItemPage> {
    const query = new URLSearchParams({ limit: "100" });
    if (cursor !== null) query.set("cursor", cursor);
    return this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/children?${query}`,
      {},
      itemPageSchema,
    );
  }

  async nextUp(itemId: string): Promise<CatalogItem | null> {
    const response = await this.request<{ item: CatalogItem | null }>(
      `/api/v1/items/${encodeURIComponent(itemId)}/next-up`,
    );
    return response.item;
  }

  /** A server that cannot say which episodes surround one is treated as having none. */
  async adjacentEpisodes(itemId: string): Promise<AdjacentEpisodes> {
    if (!this.supportsAdjacentEpisodes) return { previous: null, next: null };
    return this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/adjacent-episodes`,
      {},
      AdjacentEpisodes,
    );
  }

  async setWatched(itemId: string, completed: boolean): Promise<void> {
    await this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/watch-state`,
      jsonBody("PUT", { positionSeconds: 0, completed }),
    );
  }

  /** Progress seen while offline; the server keeps whichever of it and its own state is newer. */
  async saveOfflineProgress(
    itemId: string,
    progress: {
      readonly positionSeconds: number;
      readonly completed: boolean;
      readonly observedAtMs: number;
    },
  ): Promise<void> {
    await this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/watch-state`,
      jsonBody("PUT", progress),
    );
  }

  // Downloads

  async createDownload(itemId: string): Promise<DownloadTicket> {
    return this.request("/api/v1/downloads", jsonBody("POST", { itemId }), DownloadTicket);
  }

  async syncDownloads(
    downloads: ReadonlyArray<{ readonly downloadId: string; readonly revision: string }>,
  ): Promise<ReadonlyArray<DownloadSyncResult>> {
    const response: DownloadSyncResponse = await this.request(
      "/api/v1/downloads/sync",
      jsonBody("POST", { downloads }),
      DownloadSyncResponse,
    );
    return response.downloads;
  }

  async deleteDownload(downloadId: string): Promise<void> {
    await this.request(`/api/v1/downloads/${encodeURIComponent(downloadId)}`, {
      method: "DELETE",
    });
  }

  async search(
    query: string,
    libraryId: string | null = null,
    cursor: string | null = null,
  ): Promise<CatalogItemPage> {
    const params = new URLSearchParams({ q: query, limit: "50" });
    if (libraryId !== null) params.set("libraryId", libraryId);
    if (cursor !== null) params.set("cursor", cursor);
    const page = await this.request(`/api/v1/search?${params.toString()}`);
    return isMusicSearchPage(page) ? { items: [], nextCursor: null } : decode(itemPageSchema, page);
  }

  async episodeOrder(itemId: string): Promise<EpisodeOrderOptions> {
    return this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/episode-order`,
      {},
      EpisodeOrderOptions,
    );
  }

  async setEpisodeOrder(
    itemId: string,
    selection: EpisodeOrderSelection,
  ): Promise<{ readonly runId: string }> {
    return this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/episode-order`,
      jsonBody("PUT", selection),
      runSchema,
    );
  }

  async matchOptions(itemId: string, query: string | null): Promise<MetadataMatchOptions> {
    const params = query === null ? "" : `?${new URLSearchParams({ query }).toString()}`;
    return this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/match${params}`,
      {},
      MetadataMatchOptions,
    );
  }

  async setMatch(
    itemId: string,
    selection: MetadataMatchSelection,
  ): Promise<{ readonly runId: string }> {
    return this.request(
      `/api/v1/items/${encodeURIComponent(itemId)}/match`,
      jsonBody("PUT", selection),
      runSchema,
    );
  }

  /**
   * Where an image is served. Naming its revision asks for exactly those bytes, which the server
   * lets a cache keep without asking again; without one the image is revalidated on every use.
   * A width is passed on only to a server that scales artwork, so an older server's full image is
   * never kept under a URL that a newer one would answer smaller.
   */
  artworkPath(artwork: ArtworkRef, width?: number): string {
    const path = `/api/v1/artwork/${encodeURIComponent(artwork.id)}`;
    const query = new URLSearchParams();
    if (artwork.revision !== null) query.set("revision", artwork.revision);
    if (width !== undefined && this.supportsArtworkWidths) query.set("width", String(width));
    return query.size === 0 ? path : `${path}?${query.toString()}`;
  }

  /**
   * The server's answer for an image, for platforms that cannot load artwork straight from the
   * server; null when it is not an image. A platform with an HTTP cache of its own passes that
   * cache's fetch as the transport.
   */
  async artworkResponse(
    artwork: ArtworkRef,
    options: { readonly width?: number; readonly transport?: FetchLike } = {},
    allowFailover = true,
  ): Promise<{ readonly mimeType: ArtworkImage["mimeType"]; readonly response: Response } | null> {
    const scope = this.scope;
    const headers = new Headers();
    this.credentials.authorize({ method: "GET", headers });
    const attemptedOrigin = this.origin;
    let response: Response;
    try {
      response = await (options.transport ?? this.fetchImpl)(
        new URL(this.artworkPath(artwork, options.width), attemptedOrigin),
        {
          headers,
          redirect: "manual",
          signal: scope.signal,
          ...(this.credentials.cookies === undefined
            ? {}
            : { credentials: this.credentials.cookies }),
        },
      );
    } catch (cause) {
      if (scope.signal.aborted) throw new RequestCancelledError();
      if (allowFailover && this.onUnreachable !== undefined) {
        const nextOrigin = await this.onUnreachable(attemptedOrigin).catch(() => null);
        if (scope.signal.aborted) throw new RequestCancelledError();
        if (nextOrigin !== null && nextOrigin !== attemptedOrigin) {
          this.origin = normalizeOrigin(nextOrigin);
          return this.artworkResponse(artwork, options, false);
        }
      }
      throw cause;
    }
    if (scope.signal.aborted) {
      await response.body?.cancel();
      throw new RequestCancelledError();
    }
    const mimeType = ARTWORK_MIME_TYPES.find(
      (candidate) => candidate === response.headers.get("content-type")?.split(";")[0],
    );
    if (!response.ok || mimeType === undefined) {
      await response.body?.cancel();
      return null;
    }
    return { mimeType, response };
  }

  /** The image itself, read into memory. */
  async artworkImage(
    artwork: ArtworkRef,
    options: { readonly width?: number; readonly transport?: FetchLike } = {},
  ): Promise<ArtworkImage | null> {
    const scope = this.scope;
    const answer = await this.artworkResponse(artwork, options);
    if (answer === null) return null;
    const bytes = new Uint8Array(await answer.response.arrayBuffer());
    if (scope.signal.aborted) throw new RequestCancelledError();
    return bytes.length > MAX_ARTWORK_BYTES ? null : { mimeType: answer.mimeType, bytes };
  }

  // Administration

  async serverHealth(): Promise<ServerHealth | null> {
    if (this.serverIdentity?.capabilities?.serverHealth !== true) return null;
    return this.request(
      "/api/v1/admin/health",
      { cache: "no-store", signal: AbortSignal.timeout(10_000) },
      ServerHealth,
    );
  }

  async adminLibraries(): Promise<ReadonlyArray<LibrarySummary>> {
    return this.request("/api/v1/admin/libraries", {}, librarySchema);
  }

  /** Renames the server for everyone who connects to it. */
  async renameServer(displayName: string): Promise<string> {
    const renamed = await this.request<{ readonly displayName: string }>(
      "/api/v1/admin/server",
      jsonBody("PUT", { displayName }),
      serverNameSchema,
    );
    if (this.serverIdentity !== null)
      this.serverIdentity = { ...this.serverIdentity, displayName: renamed.displayName };
    return renamed.displayName;
  }

  async transcodingSettings(): Promise<TranscodingSettings> {
    return this.request("/api/v1/admin/transcoding-settings", {}, TranscodingSettings);
  }
  async updateTranscodingSettings(settings: TranscodingSettings): Promise<TranscodingSettings> {
    return this.request(
      "/api/v1/admin/transcoding-settings",
      jsonBody("PUT", settings),
      TranscodingSettings,
    );
  }
  async metadataSettings(): Promise<MetadataSettings> {
    return this.request("/api/v1/admin/metadata-settings", {}, metadataSettingsSchema);
  }

  async updateMetadataSettings(tmdbApiKey: string | null): Promise<MetadataSettings> {
    return this.request(
      "/api/v1/admin/metadata-settings",
      jsonBody("PUT", { tmdbApiKey }),
      metadataSettingsSchema,
    );
  }

  async users(): Promise<ReadonlyArray<ManagedUser>> {
    return this.request("/api/v1/users", {}, Schema.Array(ManagedUser));
  }

  async createUser(input: CreateUserInput): Promise<ManagedUser> {
    return this.request("/api/v1/users", jsonBody("POST", input), ManagedUser);
  }

  async updateUser(userId: string, input: UpdateUserInput): Promise<ManagedUser> {
    return this.request(
      `/api/v1/users/${encodeURIComponent(userId)}`,
      jsonBody("PATCH", input),
      ManagedUser,
    );
  }

  /** Null when the server cannot list its folders, so the folder is typed instead. */
  async directory(path: string | null): Promise<DirectoryListing | null> {
    if (!this.supportsLibraryFolders) return null;
    const query = path === null ? "" : `?${new URLSearchParams({ path })}`;
    return this.request(`/api/v1/admin/directories${query}`, {}, DirectoryListing);
  }

  async createLibrary(input: CreateLibraryInput): Promise<LibrarySummary> {
    const { root, ...library } = input;
    if (root === undefined || this.supportsLibraryFolders)
      return this.request("/api/v1/libraries", jsonBody("POST", input), libraryEntrySchema);
    // Older servers add the folder separately; a library they reject the folder for is removed.
    const created = await this.request<LibrarySummary>(
      "/api/v1/libraries",
      jsonBody("POST", library),
      libraryEntrySchema,
    );
    try {
      await this.addLibraryRoot({ id: root.id, libraryId: input.id, path: root.path, priority: 0 });
    } catch (error) {
      await this.deleteLibrary(input.id).catch(() => undefined);
      throw error;
    }
    return created;
  }

  async updateLibrary(libraryId: string, input: UpdateLibraryInput): Promise<LibrarySummary> {
    return this.request(
      `/api/v1/libraries/${encodeURIComponent(libraryId)}`,
      jsonBody("PATCH", input),
      libraryEntrySchema,
    );
  }

  async deleteLibrary(libraryId: string): Promise<void> {
    await this.request(`/api/v1/libraries/${encodeURIComponent(libraryId)}`, { method: "DELETE" });
  }

  async libraryRoots(libraryId: string): Promise<ReadonlyArray<LibraryRoot>> {
    return this.request(
      `/api/v1/libraries/${encodeURIComponent(libraryId)}/roots`,
      {},
      Schema.Array(LibraryRoot),
    );
  }

  async addLibraryRoot(input: AddLibraryRootInput): Promise<unknown> {
    return this.request(
      `/api/v1/libraries/${encodeURIComponent(input.libraryId)}/roots`,
      jsonBody("POST", input),
    );
  }

  async replaceLibraryRoot(input: ReplaceLibraryRootInput): Promise<unknown> {
    if (this.supportsLibraryFolders) return this.addLibraryRoot(input);
    const { replacesRootId, ...root } = input;
    const added = await this.addLibraryRoot(root);
    await this.deleteLibraryRoot(replacesRootId);
    return added;
  }

  async deleteLibraryRoot(rootId: string): Promise<void> {
    await this.request(`/api/v1/roots/${encodeURIComponent(rootId)}`, { method: "DELETE" });
  }

  async startScan(libraryId: string, mode: ScanMode): Promise<{ readonly runId: string }> {
    return this.request("/api/v1/scans", jsonBody("POST", { libraryId, mode }), runSchema);
  }

  async scanStatus(runId: string): Promise<ScanRun> {
    return this.request(`/api/v1/scans/${encodeURIComponent(runId)}`, {}, scanRunSchema);
  }

  async jobLog(limit = 100): Promise<ReadonlyArray<JobLogEntry>> {
    const query = new URLSearchParams({ limit: String(limit) });
    return this.request(`/api/v1/admin/jobs?${query}`, {}, Schema.Array(JobLogEntry));
  }

  async trackPreferences(): Promise<TrackPreferences | null> {
    if (!this.supportsTrackMemory) return null;
    return this.request("/api/v1/me/track-preferences", {}, TrackPreferences);
  }
  async updateTrackPreferences(input: TrackPreferencesPatch): Promise<TrackPreferences> {
    if (!this.supportsTrackMemory)
      throw new Error("This server does not support saved audio and subtitle settings.");
    return this.request("/api/v1/me/track-preferences", jsonBody("PATCH", input), TrackPreferences);
  }
  async saveTrackChoice(sessionId: string, input: TrackChoiceInput): Promise<TrackMemory | null> {
    if (!this.supportsTrackMemory || (input.kind === "quality" && !this.supportsQualityMemory))
      return null;
    return this.request(
      `/api/v1/playback/sessions/${encodeURIComponent(sessionId)}/track-choice`,
      jsonBody("PUT", input),
      TrackMemory,
    );
  }

  // Playback sessions

  async startPlayback(
    itemId: string,
    download: DownloadRevision | null = null,
  ): Promise<PlayerSession> {
    return this.request(
      "/api/v1/playback/sessions",
      jsonBody("POST", {
        trackId: itemId,
        ...(this.serverIdentity?.capabilities?.mediaAvailability === true ? { download } : {}),
      } satisfies StartPlaybackBody),
      playerSessionSchema,
    );
  }

  /**
   * Extends a session's grant to the episode after the one it plays. Null when there is none, or
   * when the server cannot, so the client simply goes without.
   */
  async preloadNext(sessionId: string, itemId: string): Promise<PreloadTicket | null> {
    if (!this.supportsPreload) return null;
    const next = (await this.adjacentEpisodes(itemId)).next;
    if (next === null) return null;
    return this.request(
      `/api/v1/playback/sessions/${encodeURIComponent(sessionId)}/preload`,
      jsonBody("POST", { itemId: next.id }),
      PreloadTicket,
    );
  }

  async heartbeat(sessionId: string, state: PlayerState): Promise<void> {
    await this.request(
      `/api/v1/playback/sessions/${encodeURIComponent(sessionId)}/heartbeat`,
      jsonBody("POST", {
        state: state.ended ? "ended" : state.paused ? "paused" : "playing",
        activeTrackId: state.itemId,
        errorCode: null,
      }),
    );
  }

  async progress(
    sessionId: string,
    state: PlayerState,
    sequence: number,
    init: Pick<RequestInit, "keepalive" | "signal"> = {},
  ): Promise<void> {
    await this.request(`/api/v1/playback/sessions/${encodeURIComponent(sessionId)}/progress`, {
      ...jsonBody("POST", {
        trackId: state.itemId,
        positionMs: Math.round(state.positionSeconds * 1000),
        durationMs:
          state.durationSeconds === null ? null : Math.round(state.durationSeconds * 1000),
        sequence,
      }),
      ...init,
    });
  }

  async stopPlayback(sessionId: string, init: Pick<RequestInit, "keepalive"> = {}): Promise<void> {
    await this.request(`/api/v1/playback/sessions/${encodeURIComponent(sessionId)}`, {
      method: "DELETE",
      ...init,
    });
  }
}
