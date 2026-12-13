// Jitter buffer keyed by the server's start_sample.
// Chunks land in a ring at their timeline position. Playback starts once `target` samples are buffered
// ahead of the play head. On underrun it plays silence and re-buffers; if it gets far ahead it skips forward.
const SIZE = 48000 * 16;

class Player extends AudioWorkletProcessor {
  constructor() {
    super();
    this.l = new Float32Array(SIZE);
    this.r = new Float32Array(SIZE);
    this.head = -1; // timeline sample being played, -1 = not started
    this.written = 0; // highest timeline sample written + 1
    this.target = 0.25 * 48000;
    this.playing = false;
    this.underruns = 0;
    this.tick = 0;
    this.port.onmessage = (e) => {
      const m = e.data;
      if (m.type === "chunk") {
        const pcm = new Int16Array(m.pcm);
        const n = pcm.length >> 1;
        for (let i = 0; i < n; i++) {
          const j = (m.start + i) % SIZE;
          this.l[j] = pcm[i * 2] / 32768;
          this.r[j] = pcm[i * 2 + 1] / 32768;
        }
        if (this.head < 0) this.head = m.start;
        this.written = Math.max(this.written, m.start + n);
      } else if (m.type === "target") {
        this.target = m.samples;
      } else if (m.type === "reset") {
        this.head = -1;
        this.written = 0;
        this.playing = false;
        this.underruns = 0;
        this.l.fill(0);
        this.r.fill(0);
      }
    };
  }
  process(_in, outputs) {
    const out = outputs[0];
    const L = out[0];
    const R = out[1] || out[0];
    const n = L.length;
    const fill = this.head < 0 ? 0 : this.written - this.head;
    if (!this.playing && this.head >= 0 && fill >= this.target) this.playing = true;
    if (this.playing && fill > this.target + 7200) this.head = this.written - this.target; // more than 150 ms over target, skip ahead to cut lag
    if (this.playing) {
      if (this.written - this.head < n) {
        this.playing = false;
        this.underruns++;
      } else {
        for (let i = 0; i < n; i++) {
          const j = (this.head + i) % SIZE;
          L[i] = this.l[j];
          R[i] = this.r[j];
          this.l[j] = 0;
          this.r[j] = 0;
        }
        this.head += n;
      }
    }
    if (++this.tick % 8 === 0) {
      this.port.postMessage({ head: this.playing ? this.head : -1, fill: Math.max(0, this.written - Math.max(this.head, 0)), underruns: this.underruns, time: currentTime });
    }
    return true;
  }
}
registerProcessor("player", Player);
