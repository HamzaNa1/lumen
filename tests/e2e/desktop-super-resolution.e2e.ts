import { expect, test } from "@playwright/test";
import {
  superResolutionFilter,
  supportsSuperResolution,
} from "../../apps/desktop/src/main/player/SuperResolution";

const gpu = (
  devices: ReadonlyArray<{ active: boolean; vendorId: number; deviceString?: string }>,
  glRenderer?: string,
) => ({ gpuDevice: devices, auxAttributes: glRenderer === undefined ? {} : { glRenderer } });

test("only an active NVIDIA RTX GPU on Windows offers RTX Video Super Resolution", () => {
  const rtx = { active: true, vendorId: 0x10de, deviceString: "NVIDIA GeForce RTX 4070" };
  const cases = [
    { platform: "win32", info: gpu([rtx]), supported: true },
    {
      platform: "win32",
      info: gpu(
        [{ active: true, vendorId: 0x10de }],
        "ANGLE (NVIDIA, NVIDIA RTX A4000 (0x000024B0) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      ),
      supported: true,
    },
    {
      platform: "win32",
      info: gpu([{ active: true, vendorId: 0x10de, deviceString: "NVIDIA GeForce GTX 1080" }]),
      supported: false,
    },
    // A laptop drawing on its integrated GPU cannot reach the RTX card's video processor.
    {
      platform: "win32",
      info: gpu([
        { ...rtx, active: false },
        { active: true, vendorId: 0x8086, deviceString: "Intel(R) UHD Graphics" },
      ]),
      supported: false,
    },
    {
      platform: "win32",
      info: gpu([{ active: true, vendorId: 0x1002, deviceString: "AMD Radeon RX 7900 XTX" }]),
      supported: false,
    },
    { platform: "darwin", info: gpu([rtx]), supported: false },
    { platform: "linux", info: gpu([rtx]), supported: false },
    { platform: "win32", info: {}, supported: false },
    { platform: "win32", info: null, supported: false },
  ];
  for (const { platform, info, supported } of cases)
    expect(supportsSuperResolution(platform, info), JSON.stringify({ platform, info })).toBe(
      supported,
    );
});

test("RTX Video Super Resolution upscales SDR video to fill the display and no further", () => {
  const uhd = { width: 3840, height: 2160 };
  const video = (dw: number, dh: number, gamma = "bt.1886") => ({ w: dw, h: dh, dw, dh, gamma });
  const cases = [
    { params: video(1920, 1080), display: uhd, scale: 2, size: uhd },
    { params: video(1280, 720), display: { width: 2560, height: 1440 }, scale: 2, size: null },
    // A scope picture fills the display's width, not its height.
    { params: video(1920, 800), display: uhd, scale: 2, size: { width: 3840, height: 1600 } },
    { params: video(1280, 720), display: { width: 1920, height: 1080 }, scale: 1.5, size: null },
    { params: video(640, 360), display: uhd, scale: 4, size: { width: 2560, height: 1440 } },
    { params: video(3840, 2160), display: uhd, scale: null, size: null },
    { params: video(1920, 1080), display: { width: 1920, height: 1080 }, scale: null, size: null },
    { params: video(1920, 1040), display: { width: 1920, height: 1080 }, scale: null, size: null },
    { params: video(1920, 1080, "pq"), display: uhd, scale: null, size: null },
    { params: video(1920, 1080, "hlg"), display: uhd, scale: null, size: null },
    { params: null, display: uhd, scale: null, size: null },
  ];
  for (const { params, display, scale, size } of cases) {
    const result = superResolutionFilter(params, display);
    const label = JSON.stringify({ params, display });
    expect(result.filter, label).toBe(
      scale === null ? "" : `@lumen-super-resolution:d3d11vpp=scale=${scale}:scaling-mode=nvidia`,
    );
    if (scale === null) expect(result.size, label).toBeNull();
    else if (size === null) expect(result.size, label).toEqual(display);
    else expect(result.size, label).toEqual(size);
  }
});
