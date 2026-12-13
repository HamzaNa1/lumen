import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { JsonFileStore } from "../../apps/desktop/src/main/storage/JsonFileStore";
import {
  openVideoSettings,
  supportsSuperResolution,
} from "../../packages/player/src/main/SuperResolution";
import { onlyBasicRenderDriver } from "../../packages/player/src/main/VideoAcceleration";
import { superResolutionTarget } from "../../packages/player/src/preload/superResolution";

test("Windows skips hardware conversion only when every adapter is the Basic Render Driver", () => {
  const basic = { vendorId: 0x1414, deviceId: 0x8c, active: true };
  expect(onlyBasicRenderDriver({ gpuDevice: [basic, { ...basic, active: false }] })).toBe(true);
  expect(onlyBasicRenderDriver({ gpuDevice: [basic, { vendorId: 0x8086, deviceId: 1 }] })).toBe(
    false,
  );
  expect(onlyBasicRenderDriver({ gpuDevice: [] })).toBe(false);
  expect(onlyBasicRenderDriver(null)).toBe(false);
});

test("RTX Video Super Resolution requires an active RTX adapter and a usable Windows video overlay", () => {
  const rtx = {
    active: true,
    vendorId: 0x10de,
    deviceString: "NVIDIA GeForce RTX 4070",
    driverVersion: "32.0.15.7602",
  };
  const overlayInfo = { directComposition: true, supportsOverlays: true };
  const auxAttributes = {
    glRenderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)",
    overlayInfo,
  };
  const info = { gpuDevice: [rtx], auxAttributes };
  expect(supportsSuperResolution("win32", info)).toBe(true);
  expect(
    supportsSuperResolution("win32", {
      ...info,
      gpuDevice: [{ ...rtx, driverVersion: "31.0.15.3118" }],
    }),
  ).toBe(true);
  expect(
    supportsSuperResolution("win32", { ...info, gpuDevice: [{ ...rtx, deviceString: "" }] }),
  ).toBe(true);
  for (const platform of ["darwin", "linux"])
    expect(supportsSuperResolution(platform, info)).toBe(false);
  for (const input of [
    null,
    {},
    { gpuDevice: [rtx] },
    {
      ...info,
      gpuDevice: [
        { ...rtx, active: false },
        { active: true, vendorId: 0x8086 },
      ],
    },
    { ...info, gpuDevice: [{ ...rtx, driverVersion: "31.0.15.2802" }] },
    {
      gpuDevice: [
        { ...rtx, deviceString: "NVIDIA Quadro RTX 4000", driverVersion: "31.0.15.3179" },
      ],
      auxAttributes: { ...auxAttributes, glRenderer: "ANGLE (NVIDIA, Quadro RTX 4000 Direct3D11)" },
    },
    { ...info, auxAttributes: { ...auxAttributes, glRenderer: "SwiftShader" } },
    {
      ...info,
      auxAttributes: {
        ...auxAttributes,
        overlayInfo: { ...overlayInfo, directComposition: false },
      },
    },
    {
      ...info,
      auxAttributes: { ...auxAttributes, overlayInfo: { ...overlayInfo, supportsOverlays: false } },
    },
    {
      gpuDevice: [{ ...rtx, deviceString: "NVIDIA GTX 1080" }],
      auxAttributes: { ...auxAttributes, glRenderer: "ANGLE (NVIDIA, GTX 1080 Direct3D11)" },
    },
  ])
    expect(supportsSuperResolution("win32", input), JSON.stringify(input)).toBe(false);
});

test("RTX Video Super Resolution follows the fitted SDR picture in physical pixels", () => {
  const fullHD = { width: 1920, height: 1080 };
  const uhd = { width: 3840, height: 2160 };
  expect(superResolutionTarget(fullHD, uhd, false)).toEqual(uhd);
  expect(superResolutionTarget({ width: 1920, height: 800 }, uhd, false)).toEqual({
    width: 3840,
    height: 1600,
  });
  expect(superResolutionTarget(fullHD, { width: 2112, height: 1188 }, false)).toEqual({
    width: 2112,
    height: 1188,
  });
  expect(superResolutionTarget({ width: 960, height: 540 }, uhd, false)).toEqual(uhd);
  expect(superResolutionTarget({ width: 640, height: 360 }, uhd, false)).toBeNull();
  expect(superResolutionTarget({ width: 0, height: 0 }, uhd, false)).toBeNull();
  expect(superResolutionTarget(fullHD, fullHD, false)).toBeNull();
  expect(superResolutionTarget(fullHD, { width: 2111, height: 1188 }, false)).toBeNull();
  expect(superResolutionTarget(fullHD, uhd, true)).toBeNull();
});

test("RTX Video Super Resolution preserves the installation preference across upgrades and restarts", async () => {
  const path = test.info().outputPath("video-settings.json");
  expect((await openVideoSettings(path, JsonFileStore.open)).current.superResolution).toBe(false);
  await writeFile(path, JSON.stringify({ superResolution: true }));
  const settings = await openVideoSettings(path, JsonFileStore.open);
  expect(settings.current.superResolution).toBe(true);
  settings.set({ superResolution: false });
  expect(await settings.saved()).toBe(true);
  expect((await openVideoSettings(path, JsonFileStore.open)).current.superResolution).toBe(false);
});
