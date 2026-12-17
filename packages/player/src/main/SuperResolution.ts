import { Option, Schema } from "effect";
import type { OpenSettings } from "./Settings";

const GpuInfo = Schema.Struct({
  gpuDevice: Schema.Array(
    Schema.Struct({
      active: Schema.Boolean,
      vendorId: Schema.Number,
      deviceString: Schema.optional(Schema.String),
      driverVersion: Schema.optional(Schema.String),
    }),
  ),
  auxAttributes: Schema.Struct({
    glRenderer: Schema.String,
    overlayInfo: Schema.Struct({
      directComposition: Schema.Boolean,
      supportsOverlays: Schema.Boolean,
    }),
  }),
});
const decodeGpuInfo = Schema.decodeUnknownOption(GpuInfo);

export const supportsSuperResolution = (platform: string, gpuInfo: unknown): boolean => {
  if (platform !== "win32") return false;
  const info = Option.getOrNull(decodeGpuInfo(gpuInfo));
  const active = info?.gpuDevice.find((device) => device.active);
  if (!info || active?.vendorId !== 0x10de) return false;
  const { glRenderer, overlayInfo } = info.auxAttributes;
  if (
    !overlayInfo.directComposition ||
    !overlayInfo.supportsOverlays ||
    !/Direct3D11/i.test(glRenderer)
  )
    return false;
  const name = `${active.deviceString ?? ""} ${glRenderer}`;
  if (!/\bRTX\b/i.test(name)) return false;
  // Windows reports NVIDIA 576.02 as 32.0.15.7602. Turing support arrived with 545.84.
  const driver = /^\d+\.\d+\.\d*(\d)\.(\d{4})$/.exec(active.driverVersion ?? "");
  const minimum = /GeForce RTX [34]0\d\d/i.test(name) ? 53118 : 54584;
  return driver !== null && Number(`${driver[1]}${driver[2]}`) >= minimum;
};

export const openVideoSettings = (path: string, openSettings: OpenSettings) =>
  openSettings({
    path,
    schema: Schema.Struct({ superResolution: Schema.Boolean }),
    defaults: () => ({ superResolution: false }),
    name: "video settings",
  });
