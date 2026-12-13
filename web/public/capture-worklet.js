// Batches input into 1920-frame int16 stereo interleaved chunks and posts them to the main thread.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.F = 1920;
    this.buf = new Int16Array(this.F * 2);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0];
    if (!ch || ch.length === 0) return true;
    const l = ch[0];
    const r = ch[1] || ch[0];
    for (let i = 0; i < l.length; i++) {
      const a = Math.max(-1, Math.min(1, l[i]));
      const b = Math.max(-1, Math.min(1, r[i]));
      this.buf[this.n * 2] = a * 32767;
      this.buf[this.n * 2 + 1] = b * 32767;
      if (++this.n === this.F) {
        this.port.postMessage(this.buf.buffer, [this.buf.buffer]);
        this.buf = new Int16Array(this.F * 2);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor("capture", Capture);
