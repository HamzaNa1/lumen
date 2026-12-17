// The UI thread can fall behind and reuse ScriptProcessorNode buffers. Record on the
// rendering thread so every block includes the actual transition between speeds.
class AudioCapture extends AudioWorkletProcessor {
  offset = 0;

  constructor({ processorOptions }) {
    super();
    this.samples = [
      new Float32Array(processorOptions.frames),
      new Float32Array(processorOptions.frames),
    ];
  }

  process(inputs, [output]) {
    for (let i = 0; i < inputs.length; i++)
      this.samples[i].set(inputs[i][0] ?? output[0], this.offset);
    this.offset += output[0].length;
    if (this.offset === this.samples[0].length) {
      this.port.postMessage(this.samples);
      this.offset = 0;
    }
    return true;
  }
}
registerProcessor("audio-capture", AudioCapture);
