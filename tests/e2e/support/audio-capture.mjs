// The UI thread can fall behind and reuse ScriptProcessorNode buffers. Record on the
// rendering thread so every block includes the actual transition between speeds.
class AudioCapture extends AudioWorkletProcessor {
  offset = 0;

  constructor({ processorOptions }) {
    super();
    this.samples = new Float32Array(processorOptions.frames);
  }

  process([input], [output]) {
    const channel = input[0] ?? output[0];
    this.samples.set(channel, this.offset);
    this.offset += channel.length;
    if (this.offset === this.samples.length) {
      this.port.postMessage(this.samples);
      this.offset = 0;
    }
    return true;
  }
}
registerProcessor("audio-capture", AudioCapture);
