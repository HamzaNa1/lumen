import { Schema } from "effect";
import { app } from "electron";
import { JsonFileStore } from "../storage/JsonFileStore";
import { supportsSuperResolution } from "./SuperResolution";

const VideoSettings = Schema.Struct({ superResolution: Schema.Boolean });
type VideoSettings = Schema.Schema.Type<typeof VideoSettings>;

const defaultVideoSettings = (): VideoSettings => ({ superResolution: false });

/** How this installation draws video, and whether its GPU can upscale with RTX Video Super Resolution. */
export class VideoSettingsStore {
  private supported = false;
  private readonly detection: Promise<boolean>;

  private constructor(
    private readonly store: JsonFileStore<VideoSettings>,
    detect: () => Promise<boolean>,
  ) {
    this.detection = detect().then(
      (supported) => (this.supported = supported),
      () => false,
    );
  }

  static async open(path: string): Promise<VideoSettingsStore> {
    const store = await JsonFileStore.open({
      path,
      schema: VideoSettings,
      defaults: defaultVideoSettings,
      name: "video settings",
    });
    // Complete info names the GPU; on Windows it can take a moment, so it is asked once at launch.
    return new VideoSettingsStore(store, async () =>
      process.platform === "win32"
        ? supportsSuperResolution(process.platform, await app.getGPUInfo("complete"))
        : false,
    );
  }

  /** Settings that last only as long as the store, on a device that cannot upscale. */
  static inMemory(): VideoSettingsStore {
    return new VideoSettingsStore(
      JsonFileStore.inMemory(defaultVideoSettings()),
      async () => false,
    );
  }

  /** Whether playback upscales now; false until the GPU is known. */
  get upscales(): boolean {
    return this.supported && this.store.current.superResolution;
  }

  /** The viewer's choice, or null where this device cannot upscale. */
  async superResolution(): Promise<boolean | null> {
    return (await this.detection) ? this.store.current.superResolution : null;
  }

  async setSuperResolution(enabled: boolean): Promise<boolean> {
    if (!(await this.detection)) throw new Error("This device cannot upscale video");
    this.store.set({ ...this.store.current, superResolution: enabled });
    return enabled;
  }
}
