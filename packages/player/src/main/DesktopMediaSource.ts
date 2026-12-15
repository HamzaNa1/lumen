import {
  type FetchLike,
  ignoreFailure,
  originalKbps,
  type PlaybackDiagnostics,
  qualityState,
  rememberedQuality,
  resolveQualityChoice,
  setTranscodingParameters,
  startingRendition,
  type ThroughputEstimator,
} from "@lumen/client";
import {
  type AdaptiveRendition,
  type AudioOutput,
  adaptiveRenditionsFor,
  hdrTransfer,
  type PlaybackDelivery,
  type PlaybackProcessing,
  type PlayerQuality,
  type PlayerSession,
  resolveTrackSelection,
  type TrackKind,
} from "@lumen/contracts";
import { AdaptiveStream } from "./AdaptiveStream";
import { decodeSource } from "./Decoder";
import { fragmentType, type RemuxContext, type SourceInfo } from "./FFmpeg";
import type { MatroskaFile } from "./Matroska";
import { planMatroskaRemux } from "./MatroskaRemuxer";
import {
  MediaDecodeFailure,
  type MediaElement,
  MediaLoadCancelled,
  MediaOutsideBuffer,
} from "./MediaElement";
import { startupRanges } from "./MediaPreload";
import { type MediaFile, type MediaSpec, type MediaStore, mediaSpecOf } from "./media";
import type { PlaybackBridge } from "./PlaybackBridge";
import type { PlaybackClient } from "./PlaybackClient";
import type { SubtitleReader } from "./SubtitleReader";

export interface HeldMedia {
  readonly file: MediaFile;
  readonly release: () => void;
}

/**
 * Opens the file a session plays directly, with the session's grant to fill it, and starts
 * fetching what the player reads before its first frame, before the player asks for any of it.
 */
export const openHeldMedia = async (options: {
  readonly store: MediaStore;
  readonly client: PlaybackClient;
  readonly session: PlayerSession;
  readonly diagnostics: PlaybackDiagnostics;
  readonly startAtSeconds: number;
  /** Bytes of this file fetched before it played, held in memory, if any. */
  readonly takePreload?: (spec: MediaSpec) => ReadonlyMap<number, Buffer> | null;
}): Promise<HeldMedia | null> => {
  const { store, client, session, diagnostics } = options;
  const spec = mediaSpecOf(client.serverId, session.sourceId, session.media);
  if (spec === null) return null;
  const { file, release } = await store.acquire(spec);
  const preloaded = options.takePreload?.(spec) ?? null;
  if (preloaded !== null)
    diagnostics.record("preload_adopted", { bytes: await file.adoptMemory(preloaded) });
  if (session.durationSeconds !== null && session.durationSeconds > 0)
    file.bitrate = spec.sizeBytes / session.durationSeconds;
  const removeSource = client.offline
    ? () => undefined
    : file.addSource({
        origin: client.serverOrigin,
        path: session.streamUrl,
        token: session.grantToken,
        kind: "playback",
      });
  file.warm(startupRanges(spec.sizeBytes, session.durationSeconds, options.startAtSeconds), {
    exactHead: options.startAtSeconds > 0,
  });
  return {
    file,
    release: () => {
      removeSource();
      release();
    },
  };
};

/** What the player plays: the file itself, a single conversion, or converted pieces from this quality. */
type Delivery = "original" | "converted" | AdaptiveRendition;

/** Owns the current HTTP stream and translates the converted segment's clock to source time. */
export class DesktopMediaSource {
  transcoded = false;
  /** Set while converted pieces play. */
  adaptive: AdaptiveStream | null = null;
  /** "auto", "original", or a rendition id. */
  qualityChoice: string;
  offset = 0;
  loading = false;
  interrupted = false;
  paused = true;
  audioId: string | null;
  subtitleId: string | null;
  subtitles: SubtitleReader | null = null;
  info: SourceInfo | null = null;
  inputVideo: SourceInfo["inputVideo"] = null;
  measuredFrameRate: number | null = null;
  private forceDecode = false;
  private accelerate = true;
  private outputCapability: string | null = null;
  private matroska: MatroskaFile | null = null;
  private remuxer: RemuxContext | null = null;
  private remuxerAudioId: string | null = null;
  private remuxerAudioOutput: AudioOutput | null = null;
  get streaming() {
    return this.transcoded || this.info?.local === true;
  }
  audioOutput: AudioOutput;
  volume: number;
  muted: boolean;
  speed = 1;
  private capability: string | null = null;
  private revision = 0;
  private loadAbort: AbortController | null = null;
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private detachThroughput = () => {};
  private readonly held: Promise<HeldMedia | null>;

  constructor(
    private readonly options: {
      element: MediaElement;
      audioOutput: AudioOutput;
      volume: number;
      muted: boolean;
      bridge: PlaybackBridge;
      client: PlaybackClient;
      session: PlayerSession;
      connectionId: string;
      diagnostics: PlaybackDiagnostics;
      active: () => boolean;
      /** The file as this device holds it; without it every stream is proxied as it arrives. */
      held?: Promise<HeldMedia | null>;
      /** Measures the connection across playbacks from the same server. */
      estimator: ThroughputEstimator;
      /** Reaches the server as the media store does, through Chromium and its pinned certificates. */
      fetchImpl?: FetchLike;
    },
  ) {
    this.audioOutput = options.audioOutput;
    this.volume = options.volume;
    this.muted = options.muted;
    this.held = options.held ?? Promise.resolve(null);
    void this.held.then((held) => {
      if (this.closed || held === null) return;
      this.heldFile = held.file;
      // The original's fetches measure the link while it plays, at the file's average bitrate.
      const onThroughput = (bytes: number, milliseconds: number) => {
        const kbps = this.originalKbps;
        if (kbps !== null && this.playsOriginal)
          options.estimator.sample(bytes, milliseconds, (bytes * 8) / 1000 / kbps);
      };
      held.file.on("throughput", onThroughput);
      this.detachThroughput = () => held.file.off("throughput", onThroughput);
    }, ignoreFailure);
    const selected = resolveTrackSelection(
      options.session.streams,
      options.session.sourceId,
      options.session.trackMemory,
    );
    this.audioId = selected.audio?.id ?? null;
    this.subtitleId = selected.subtitle?.id ?? null;
    this.qualityChoice = rememberedQuality(options.session.trackMemory);
  }

  get ready() {
    return this.capability !== null && !this.loading && !this.interrupted;
  }

  get streams() {
    return this.transcoded || this.adaptive !== null
      ? this.options.session.streams.filter((stream) => stream.kind === "audio")
      : this.options.session.streams;
  }

  /** The qualities the server converts this file into; none where it cannot, or need not. */
  get renditions(): ReadonlyArray<AdaptiveRendition> {
    const { client, session } = this.options;
    // Bytes kept on this device play as they are: there is nothing to adapt to.
    if (
      client.supportsAdaptive !== true ||
      session.adaptive === false ||
      client.offline === true ||
      !session.media?.video ||
      this.conversionFailed
    )
      return [];
    if (this.heldFile?.complete === true) return [];
    return adaptiveRenditionsFor(session.media.video.size?.height ?? null);
  }

  get originalKbps(): number | null {
    return originalKbps(
      this.options.session.media?.sizeBytes,
      this.options.session.durationSeconds,
    );
  }

  /** Whether the original file can play at all; false once the player failed to decode it. */
  private originalPlays = true;
  /** Set once converted pieces failed to start, as when the server has conversion turned off. */
  private conversionFailed = false;

  quality(): PlayerQuality | undefined {
    const video = this.options.session.media?.video;
    // A file the player cannot decode plays as one conversion, which has no qualities to offer.
    if (video == null || !this.originalPlays) return undefined;
    return qualityState({
      choice: this.qualityChoice,
      playing: this.adaptive?.playingRendition.id ?? "original",
      original: {
        height: video.size?.height ?? null,
        kbps: this.originalKbps,
      },
      renditions: this.renditions,
      measuredKbps: this.options.estimator.kbps,
    });
  }

  async start(position: number): Promise<void> {
    await this.held.catch(() => null);
    this.qualityChoice = resolveQualityChoice(
      this.qualityChoice,
      this.renditions,
      this.originalPlays,
    );
    const delivery = this.startingDelivery();
    try {
      await this.load(delivery, position).catch((cause: unknown) => {
        if (typeof delivery !== "object" || cause instanceof MediaLoadCancelled) throw cause;
        // Conversion can be off on a server that offers it; the original still plays.
        this.conversionFailed = true;
        this.qualityChoice = "original";
        return this.load("original", position);
      });
    } catch (cause) {
      if (!(cause instanceof MediaDecodeFailure)) throw cause;
      await this.recover(position);
    }
  }

  /** Where Auto starts, or the viewer's own choice. */
  private startingDelivery(): Delivery {
    const renditions = this.renditions;
    if (renditions.length === 0 || this.qualityChoice === "original") return "original";
    const chosen = renditions.find((rendition) => rendition.id === this.qualityChoice);
    if (chosen !== undefined) return chosen;
    return startingRendition(renditions, this.options.estimator.kbps) ?? "original";
  }

  /** The original failed to decode: the server converts it as one stream from `position`. */
  convert(position: number): Promise<void> {
    if (this.options.client.offline)
      return Promise.reject(new Error("This file cannot be decoded offline"));
    if (!this.options.client.supportsTranscoding)
      return Promise.reject(
        new Error(
          "This server does not support transcoding. Update the server to play this media.",
        ),
      );
    this.originalPlays = false;
    return this.load("converted", position);
  }

  /**
   * Swaps between the original and converted pieces at a position: a brief reload. When
   * converted pieces fail to start, the original plays on and they are no longer offered.
   */
  switchTo(delivery: "original" | AdaptiveRendition, position: number): Promise<void> {
    return this.load(delivery, position).catch((cause: unknown) => {
      if (delivery === "original" || cause instanceof MediaLoadCancelled || !this.originalPlays)
        throw cause;
      this.conversionFailed = true;
      this.qualityChoice = "original";
      return this.load("original", position);
    });
  }

  get playsOriginal(): boolean {
    return this.adaptive === null && !this.transcoded;
  }

  /** What a single conversion turns the file into, whatever the player could not decode in it. */
  private get conversion() {
    return {
      video: this.options.session.media?.video === null ? ("none" as const) : ("h264" as const),
      audio: "aac" as const,
    };
  }

  /** What the player is given now. */
  get delivery(): PlaybackDelivery {
    if (this.adaptive !== null)
      return { kind: "adaptive", rendition: this.adaptive.playingRendition.id };
    if (this.transcoded) return { kind: "converted", ...this.conversion };
    return {
      kind: "original",
      fromDevice: this.options.client.offline === true || this.heldFile?.complete === true,
    };
  }

  get processing(): PlaybackProcessing | undefined {
    if (this.playsOriginal) return this.info?.processing;
    return {
      method: this.adaptive ? "server-adaptive" : "server-conversion",
      video: this.adaptive ? "h264" : this.conversion.video,
      audio: this.options.session.streams.some((stream) => stream.kind === "audio")
        ? this.conversion.audio
        : "none",
    };
  }

  get localAcceleration() {
    if (this.info?.processing.video !== "h264") return undefined;
    return this.info.acceleration ?? { decoder: null, encoder: null };
  }

  get originalUsable(): boolean {
    return this.originalPlays;
  }

  /** "auto", "original", or a rendition id. */
  async selectQuality(choice: string, position: number): Promise<void> {
    const renditions = this.renditions;
    const rendition = renditions.find((candidate) => candidate.id === choice);
    if (
      (choice !== "auto" && rendition === undefined && choice !== "original") ||
      (choice === "auto" && renditions.length === 0)
    )
      throw new Error("Quality is unavailable");
    if (choice === "original" && !this.originalPlays)
      throw new Error("This file needs converting to play here");
    const previous = this.qualityChoice;
    this.qualityChoice = choice;
    // Auto adapts among converted pieces only, so choosing it leaves the original.
    const target =
      choice === "auto" ? startingRendition(renditions, this.options.estimator.kbps) : rendition;
    if (choice === "original" && this.adaptive) {
      const fallback = this.adaptive.loadingRendition;
      try {
        await this.load("original", position);
      } catch (cause) {
        if (cause instanceof MediaLoadCancelled) throw cause;
        this.qualityChoice = previous;
        await this.load(fallback, position);
        throw cause;
      }
    } else if (target !== undefined && this.adaptive === null)
      await this.switchTo(target, position);
    else this.adaptive?.choose(choice);
  }

  async recover(position: number): Promise<void> {
    if (
      this.playsOriginal &&
      (this.info?.acceleration || (this.info?.canForceDecode && !this.forceDecode))
    ) {
      if (this.info.acceleration) this.accelerate = false;
      else this.forceDecode = true;
      try {
        await this.load("original", position);
        return;
      } catch (cause) {
        if (!(cause instanceof MediaDecodeFailure)) throw cause;
      }
    }
    await this.convert(position);
  }

  reload(position: number) {
    if (
      this.playsOriginal &&
      !this.forceDecode &&
      this.ready &&
      this.remuxer !== null &&
      this.outputCapability !== null &&
      this.remuxerAudioId === this.audioId &&
      this.remuxerAudioOutput === this.audioOutput
    ) {
      return this.reattach(position);
    }
    return this.load(
      this.adaptive?.loadingRendition ?? (this.transcoded ? "converted" : "original"),
      position,
    );
  }

  async select(kind: TrackKind, streamId: string | null, position: number): Promise<void> {
    const selected = this.streams.find((stream) => stream.id === streamId && stream.kind === kind);
    if (streamId !== null && !selected) throw new Error("Stream is unavailable");
    if (this.ready && (kind === "audio" ? this.audioId : this.subtitleId) === streamId) return;
    if (kind === "subtitle") {
      this.subtitleId = streamId;
      if (this.ready) this.selectSubtitle(position);
      return;
    }
    if (selected && this.ready && this.playsOriginal) {
      const previous = this.audioId;
      this.audioId = streamId;
      try {
        await this.applySelection(position, selected.ordinal);
      } catch (cause) {
        if (cause instanceof MediaLoadCancelled || !this.playsOriginal) throw cause;
        this.audioId = previous;
        await this.applySelection(position);
        throw cause;
      }
      return;
    }
    this.audioId = streamId;
    await this.applySelection(position);
  }

  private async applySelection(position: number, audioOrdinal?: number) {
    const tracks = this.info?.audioOrdinals ?? [];
    const index = audioOrdinal === undefined ? -1 : tracks.indexOf(audioOrdinal);
    try {
      if (tracks.length > 1 && index >= 0) {
        try {
          await this.options.element.request({ kind: "audio", index, count: tracks.length });
          return;
        } catch (cause) {
          if (!(cause instanceof MediaOutsideBuffer)) throw cause;
        }
      }
      await this.reload(position);
    } catch (cause) {
      if (!(cause instanceof MediaLoadCancelled)) throw cause;
      await this.waitForReplacement();
    }
  }

  private async waitForReplacement(): Promise<void> {
    for (;;) {
      const pending = this.tail;
      try {
        await pending;
      } catch (cause) {
        if (pending === this.tail || !(cause instanceof MediaLoadCancelled)) throw cause;
      }
      if (this.closed || !this.options.active())
        throw new MediaLoadCancelled("Playback request was cancelled");
      if (pending === this.tail) return;
    }
  }

  private selectSubtitle(position: number) {
    const track = this.streams.find((stream) => stream.id === this.subtitleId);
    this.subtitles?.select(track?.ordinal, position, this.offset, this.options.element);
  }

  private releaseSource() {
    this.loadAbort?.abort();
    this.loadAbort = null;
    this.subtitles?.close();
    this.subtitles = null;
    this.remuxer = null;
    this.remuxerAudioId = null;
    this.remuxerAudioOutput = null;
    this.options.element.stop();
    this.adaptive?.close();
    this.adaptive = null;
    if (this.capability) this.options.bridge.revoke(this.capability);
    if (this.outputCapability) this.options.bridge.revoke(this.outputCapability);
    this.capability = null;
    this.outputCapability = null;
  }

  suspend(): void {
    this.interrupted = true;
    this.releaseSource();
  }

  close(): void {
    this.closed = true;
    this.revision += 1;
    this.releaseSource();
    this.matroska = null;

    this.detachThroughput();
    this.heldFile = null;
    // A file that failed to open was reported by the load that awaited it.
    void this.held.then((held) => held?.release(), ignoreFailure);
  }

  /** The file as this device holds it, once it is open. */
  heldFile: MediaFile | null = null;

  private reattach(position: number): Promise<void> {
    if (this.closed || !this.options.active())
      return Promise.reject(new MediaLoadCancelled("Playback request was cancelled"));
    const remuxer = this.remuxer;
    if (remuxer === null) return this.load("original", position);
    const revision = ++this.revision;
    this.loading = true;
    this.loadAbort?.abort();
    this.loadAbort = null;
    if (this.outputCapability) {
      this.options.bridge.revoke(this.outputCapability);
      this.outputCapability = null;
    }

    let loadFailure: Error | null = null;
    let fallback = false;
    let detach = () => {};
    const assertCurrent = () => {
      if (this.closed || revision !== this.revision || !this.options.active())
        throw new MediaLoadCancelled("Playback request was cancelled");
      if (loadFailure !== null) throw loadFailure;
    };
    const task = this.tail
      .catch(() => {})
      .then(async () => {
        assertCurrent();
        const abort = new AbortController();
        this.loadAbort = abort;
        const { element, bridge } = this.options;
        let transferError: Error | null = null;
        const heldFile = this.heldFile;
        const onHeldFailure = (cause: Error) => {
          transferError = cause;
        };
        heldFile?.on("failure", onHeldFailure);
        detach = () => heldFile?.off("failure", onHeldFailure);

        const plan = await planMatroskaRemux({
          ...remuxer,
          position,
          signal: abort.signal,
        }).catch((cause) => {
          throw transferError ?? cause;
        });
        assertCurrent();
        if (plan === null) {
          fallback = true;
          return;
        }
        const output = bridge.register({
          open: () => {
            const stream = plan.open();
            stream.once("error", () => {
              if (abort.signal.aborted) return;
              const error = new MediaDecodeFailure("FFmpeg could not decode this file");
              if (this.loading) loadFailure = error;
              else element.onFailure?.(error);
            });
            return stream;
          },
          active: () => !abort.signal.aborted && this.options.active(),
        });
        this.outputCapability = output.capability;
        // Reattaching reuses the element but changes the origin of its clock.
        this.subtitles?.close();
        element.cue(null);
        this.offset = plan.start;
        const sample = await element
          .request({
            kind: "reattach",
            url: output.url,
            position: position - this.offset,
          })
          .catch((cause) => {
            if (cause instanceof MediaOutsideBuffer) {
              fallback = true;
              return null;
            }
            throw transferError ?? loadFailure ?? cause;
          });
        assertCurrent();
        if (fallback || sample === null) return;
        if (sample.paused !== this.paused) {
          let appliedPause: boolean;
          do {
            appliedPause = this.paused;
            await element.request({ kind: "pause", paused: appliedPause });
            assertCurrent();
          } while (appliedPause !== this.paused);
        }
        this.selectSubtitle(position);
        this.options.diagnostics.record("media_delivery", {
          transcoded: false,
          ...this.processing,
          inputPixelFormat: this.inputVideo?.pixelFormat ?? null,
          inputPrimaries: this.inputVideo?.colourPrimaries ?? null,
          inputTransfer: this.inputVideo?.colourTransfer ?? null,
          outputPixelFormat: this.info?.outputVideo?.pixelFormat ?? null,
          outputPrimaries: this.info?.outputVideo?.colourPrimaries ?? null,
          outputTransfer: this.info?.outputVideo?.colourTransfer ?? null,
          localDecoder: null,
          localEncoder: null,
          adaptive: null,
          startSeconds: position,
        });
      })
      .catch((cause) => {
        if (this.revision !== revision || this.closed)
          throw new MediaLoadCancelled("Playback request was cancelled");
        this.releaseSource();
        throw cause;
      })
      .finally(() => {
        detach();
        if (this.revision === revision) this.loading = false;
      });
    this.tail = task;
    return task.then(() => {
      if (fallback && revision === this.revision && !this.closed)
        return this.load("original", position);
    });
  }

  private load(delivery: Delivery, position: number): Promise<void> {
    if (this.closed || !this.options.active())
      return Promise.reject(new MediaLoadCancelled("Playback request was cancelled"));
    const converted = delivery === "converted";
    const adaptiveRendition = typeof delivery === "object" ? delivery : null;
    const revision = ++this.revision;
    this.transcoded = converted;
    this.interrupted = false;
    this.loading = true;
    this.releaseSource();

    let loadFailure: Error | null = null;
    let detach = () => {};
    const assertCurrent = () => {
      if (this.closed || revision !== this.revision || !this.options.active())
        throw new MediaLoadCancelled("Playback request was cancelled");
      if (loadFailure !== null) throw loadFailure;
    };
    const task = this.tail
      .catch(() => {})
      .then(async () => {
        assertCurrent();
        const abort = new AbortController();
        this.loadAbort = abort;
        const { element, bridge, client, session } = this.options;
        const url = new URL(session.streamUrl, client.serverOrigin);

        const audios = session.streams
          .filter((stream) => stream.kind === "audio")
          .sort((a, b) => a.ordinal - b.ordinal);
        const audioIndex = Math.max(
          0,
          audios.findIndex((stream) => stream.id === this.audioId),
        );
        let adaptive: AdaptiveStream | null = null;
        if (adaptiveRendition !== null) {
          adaptive = new AdaptiveStream({
            serverOrigin: client.serverOrigin,
            basePath: `${url.pathname}/adaptive/${audioIndex}`,
            bearer: session.grantToken,
            ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
            renditions: this.renditions,
            start: adaptiveRendition,
            choice: this.qualityChoice,
            startSeconds: position,
            estimator: this.options.estimator,
            diagnostics: this.options.diagnostics,
          });
          this.adaptive = adaptive;
          try {
            await adaptive.open();
          } catch (cause) {
            adaptive.close();
            throw cause;
          }
          if (this.closed || revision !== this.revision) adaptive.close();
          assertCurrent();
        }
        if (converted) {
          setTranscodingParameters(
            url,
            { format: "mp4", ...this.conversion, audioIndex },
            position,
          );
        }
        let transferError: Error | null = null;
        const held = converted || adaptive !== null ? null : await this.held;
        assertCurrent();
        if (held === null && client.offline)
          throw new Error("This item needs the server, which cannot be reached");
        const onHeldFailure = (cause: Error) => {
          transferError = cause;
        };
        held?.file.on("failure", onHeldFailure);
        const detachHeld = () => held?.file.off("failure", onHeldFailure);
        detach = detachHeld;
        const registered =
          adaptive !== null
            ? bridge.register({
                adaptive,
                active: () => !this.closed && this.options.active(),
              })
            : held === null
              ? bridge.register({
                  onStatus: (status) => {
                    if (status >= 400)
                      transferError = new Error(
                        converted
                          ? `Server transcoding is unavailable (HTTP ${status}). Check server settings and capacity.`
                          : `Media request failed (HTTP ${status})`,
                      );
                  },
                  connectionId: this.options.connectionId,
                  serverOrigin: client.serverOrigin,
                  streamPath: url.pathname + url.search,
                  bearer: session.grantToken,
                  active: () => !this.closed && this.options.active(),
                  sessionId: session.sessionId,
                  diagnostics: this.options.diagnostics,
                })
              : bridge.register({
                  file: held.file,
                  active: () => !this.closed && this.options.active(),
                  sessionId: session.sessionId,
                  diagnostics: this.options.diagnostics,
                });
        this.capability = registered.capability;
        let source = registered.url;
        this.info = null;
        if (this.playsOriginal) {
          const decoder = await decodeSource(
            {
              url: source,
              display: element.display,
              supports: (type, fragmented) => element.supports(type, fragmented),
              videoCodec: session.media?.video?.codec ?? null,
              container: session.media?.container ?? null,
              file: held?.file ?? null,
              matroska: this.matroska,
              position,
              audio: audios[audioIndex]?.ordinal ?? null,
              stereo: this.audioOutput === "stereo",
              force: this.forceDecode,
              accelerate: this.accelerate,
            },
            abort.signal,
          ).catch((cause) => {
            throw transferError ?? cause;
          });
          assertCurrent();
          this.matroska = decoder.matroska;
          this.remuxer = decoder.remuxer;
          this.remuxerAudioId = decoder.remuxer ? this.audioId : null;
          this.remuxerAudioOutput = decoder.remuxer ? this.audioOutput : null;
          this.subtitles = decoder.subtitles;
          this.info = decoder.info;
          this.inputVideo = decoder.info.inputVideo;
          const open = decoder.open;
          if (open) {
            const output = bridge.register({
              open: () => {
                const stream = open();
                stream.once("error", () => {
                  if (abort.signal.aborted) return;
                  const error = new MediaDecodeFailure("FFmpeg could not decode this file");
                  if (this.loading) loadFailure = error;
                  else element.onFailure?.(error);
                });
                return stream;
              },
              active: () => !abort.signal.aborted && this.options.active(),
            });
            this.outputCapability = output.capability;
            source = output.url;
          }
        }
        this.offset = this.streaming ? (this.info?.start ?? position) : 0;
        await element
          .request({
            kind: "load",
            url: source,
            position: position - this.offset,
            adaptive: adaptive !== null,
            expectVideo: this.info?.hasVideo ?? false,
            hdr: hdrTransfer(this.inputVideo?.colourTransfer) !== null,
            measureFrames: this.info?.frameRate == null && this.measuredFrameRate === null,
            fragmentType: converted
              ? fragmentType(this.conversion.video !== "none", audios.length > 0)
              : (this.info?.outputType ?? null),
            volume: this.volume,
            muted: this.muted,
            speed: this.speed,
          })
          .catch((cause) => {
            throw transferError ?? loadFailure ?? cause;
          });
        assertCurrent();
        let appliedPause: boolean;
        do {
          appliedPause = this.paused;
          await element.request({ kind: "pause", paused: appliedPause });
          assertCurrent();
        } while (appliedPause !== this.paused);
        this.selectSubtitle(position);
        this.options.diagnostics.record("media_delivery", {
          transcoded: converted,
          ...this.processing,
          inputPixelFormat: this.inputVideo?.pixelFormat ?? null,
          inputPrimaries: this.inputVideo?.colourPrimaries ?? null,
          inputTransfer: this.inputVideo?.colourTransfer ?? null,
          outputPixelFormat: this.info?.outputVideo?.pixelFormat ?? null,
          outputPrimaries: this.info?.outputVideo?.colourPrimaries ?? null,
          outputTransfer: this.info?.outputVideo?.colourTransfer ?? null,
          localDecoder: this.localAcceleration?.decoder ?? null,
          localEncoder: this.localAcceleration?.encoder ?? null,
          adaptive: adaptiveRendition?.id ?? null,
          startSeconds: position,
        });
      })
      .catch((cause) => {
        if (this.revision !== revision || this.closed)
          throw new MediaLoadCancelled("Playback request was cancelled");
        this.releaseSource();
        throw cause;
      })
      .finally(() => {
        detach();
        if (this.revision === revision) this.loading = false;
      });
    this.tail = task;
    return task.catch((cause) => {
      if (
        cause instanceof MediaDecodeFailure &&
        revision === this.revision &&
        delivery === "original" &&
        this.info?.acceleration &&
        this.accelerate
      ) {
        this.accelerate = false;
        return this.load(delivery, position);
      }
      throw cause;
    });
  }
}
