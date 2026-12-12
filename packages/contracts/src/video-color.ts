export const hdrTransfer = (transfer: string | null | undefined) => {
  if (transfer === "smpte2084" || transfer === "pq") return "pq";
  if (transfer === "arib-std-b67" || transfer === "hlg") return "hlg";
  return null;
};

// Keep the HDR signal at source precision until tone mapping. Present the resulting
// display-referred BT.709 values as sRGB, matching the desktop's SDR surface.
export const hdrToSdr = (scaleOptions: string) => {
  const map =
    scaleOptions.includes("out_transfer") && scaleOptions.includes("perceptual")
      ? "scale=iw:ih:out_color_matrix=bt709:out_range=tv:out_primaries=bt709:out_transfer=bt709:intent=perceptual"
      : "zscale=transfer=linear:npl=203,format=gbrpf32le,zscale=primaries=bt709,tonemap=reinhard:param=0.5:desat=2,zscale=transfer=bt470m:matrix=bt709:range=limited";
  return `${map},format=yuv420p,setparams=range=tv:color_primaries=bt709:colorspace=bt709:color_trc=iec61966-2-1`;
};
