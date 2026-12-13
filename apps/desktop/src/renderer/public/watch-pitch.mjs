// Chromium's continuous resampler changes pitch by the playback rate. Read back at
// its reciprocal, keeping the small varying delay within 10–22 ms by overlapping
// similar waveforms. All channels use the same positions, including through 1x.
class WatchPitch extends AudioWorkletProcessor {
  history = [];
  write = 0;
  delay = Math.round(sampleRate * 0.016);
  overlap = Math.round(sampleRate * 0.006);
  fade = 0;
  jump = 0;
  delta = 0;
  mask = 2 ** Math.ceil(Math.log2(sampleRate * 0.04)) - 1;
  changes = new Float32Array(this.mask + 1);

  constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      this.delta = 1 - 1 / data;
    };
  }

  realign(direction) {
    const start = this.write - Math.round(this.delay);
    let best = Infinity;
    // Compare 6 ms of audio at a reduced sample rate to bound the work on the audio thread.
    const stride = Math.max(1, Math.round(sampleRate / 6000));
    for (let i = Math.round(sampleRate * 0.008); i <= sampleRate * 0.012; i++) {
      const jump = direction * i;
      let error = 0;
      for (const buffer of this.history) {
        for (let j = start; j < start + this.overlap; j += stride) {
          error += (buffer[j & this.mask] - buffer[(j + jump) & this.mask]) ** 2;
        }
      }
      if (error < best) {
        this.jump = jump;
        best = error;
      }
    }
    this.fade = this.overlap;
  }

  read(buffer, i, fraction) {
    const a = buffer[i & this.mask];
    return a + (buffer[(i + 1) & this.mask] - a) * fraction;
  }

  process([input], [output]) {
    if (!input.length) return true;
    if (input.length !== this.history.length)
      this.history = input.map(() => new Float32Array(this.mask + 1));
    for (let i = 0; i < input[0].length; i++) {
      if (!this.fade) {
        if (this.delay > sampleRate * 0.022) this.realign(1);
        else if (this.delay < sampleRate * 0.01) this.realign(-1);
      }
      const position = this.write - this.delay;
      const base = Math.floor(position);
      const fraction = position - base;
      const index = this.write & this.mask;
      for (let c = 0; c < input.length; c++) {
        const buffer = this.history[c];
        buffer[index] = input[c][i];
        let value = this.read(buffer, base, fraction);
        if (this.fade) {
          const next = this.read(buffer, base + this.jump, fraction);
          value += (next - value) * (1 - this.fade / this.overlap);
        }
        output[c][i] = value;
      }
      if (this.fade && --this.fade === 0) this.delay -= this.jump;
      // Apply a rate change when the corresponding samples reach the read head.
      this.changes[index] = this.delta;
      const delta = this.changes[base & this.mask];
      this.delay += delta || (Math.round(this.delay) - this.delay) / 128;
      this.write++;
    }
    return true;
  }
}
registerProcessor("watch-pitch", WatchPitch);
