import type { WebContents } from "electron";

// Chromium replays its media log when enabled. Read it only on demand and match the
// element, since the log can include other players and earlier loads.
export async function videoDecoder(contents: WebContents) {
  const client = contents.debugger;
  if (client.isAttached() || contents.isDevToolsOpened()) return null;
  client.attach();
  let attached = true;
  const onDetach = () => {
    attached = false;
  };
  client.once("detach", onDetach);
  const detach = () => {
    if (attached && !contents.isDestroyed() && client.isAttached()) client.detach();
  };
  const deadline = setTimeout(detach, 1000);
  let playerId: string | undefined;
  let name: string | undefined;
  let platform: boolean | null = null;
  let nodeId: number;
  const receive = (
    _event: Electron.Event,
    method: string,
    data: {
      player?: { domNodeId: number; playerId: string };
      playerId?: string;
      properties?: { name: string; value: string }[];
    },
  ) => {
    if (method === "Media.playerCreated" && data.player?.domNodeId === nodeId)
      playerId = data.player.playerId;
    if (method !== "Media.playerPropertiesChanged" || !playerId || playerId !== data.playerId)
      return;
    for (const property of data.properties ?? []) {
      if (property.name === "kVideoDecoderName") name = property.value;
      if (property.name === "kIsPlatformVideoDecoder")
        platform = property.value === "true" ? true : property.value === "false" ? false : null;
    }
  };
  try {
    const { root } = await client.sendCommand("DOM.getDocument", { depth: 0 });
    const video = await client.sendCommand("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: "[data-lumen-video-surface] video",
    });
    if (!video.nodeId) return null;
    const { node } = await client.sendCommand("DOM.describeNode", { nodeId: video.nodeId });
    nodeId = node.backendNodeId;
    client.on("message", receive);
    await client.sendCommand("Media.enable");
    return name ? { name, platform } : null;
  } finally {
    client.off("message", receive);
    clearTimeout(deadline);
    client.off("detach", onDetach);
    detach();
  }
}
