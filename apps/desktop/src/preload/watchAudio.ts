export async function connectWatchAudio(video: HTMLVideoElement, context: AudioContext) {
  const { destination } = context;
  if (destination.maxChannelCount > 2)
    destination.channelCount = Math.min(8, destination.maxChannelCount);
  await Promise.all([context.audioWorklet.addModule("./watch-pitch.mjs"), context.resume()]);
  if (context.state === "closed") throw new Error("Playback ended");
  const output = new AudioWorkletNode(context, "watch-pitch");
  const source = context.createMediaElementSource(video);
  const rate = () => output.port.postMessage(video.playbackRate);
  video.addEventListener("ratechange", rate);
  rate();
  source.connect(output);
  output.onprocessorerror = () => {
    source.disconnect(output);
    source.connect(destination);
  };
  return { source, output };
}
