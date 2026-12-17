// Cuts the sound into pieces for Whisper, at pauses and without the silence.
//
// Groq's free plan takes 10 speech requests a minute and 100 a day, and counts
// every request as at least 10 seconds. So pieces are long, and a short one is
// only sent when someone asks for an answer or the talking stops.

const BLOCK = 0.1; // seconds, as sent by recorder.js

export class Pieces {
  constructor({ min = 18, max = 28, pause = 0.6, quiet = 5, onPiece }) {
    Object.assign(this, { min, max, pause, quiet, onPiece });
    this.floor = 0.002;
    this.lead = [];
    this.reset();
  }

  reset(blocks = []) {
    this.blocks = blocks;
    this.voiced = blocks.filter((b) => b.speech).length * BLOCK;
    this.silence = 0;
  }

  get seconds() { return this.blocks.length * BLOCK; }

  push(samples) {
    let sum = 0;
    for (const s of samples) sum += s * s;
    const rms = Math.sqrt(sum / samples.length);
    // The room's own noise: drops at once, climbs slowly.
    this.floor = rms < this.floor ? Math.max(rms, 0.0005) : Math.min(this.floor * 1.01, 0.01);
    const block = { samples, rms, speech: rms > Math.max(0.004, this.floor * 3) };

    if (block.speech) {
      if (this.silence > this.pause || !this.blocks.length) this.blocks.push(...this.lead);
      this.lead = [];
      this.silence = 0;
      this.voiced += BLOCK;
      this.blocks.push(block);
    } else {
      this.silence += BLOCK;
      if (this.blocks.length && this.silence <= this.pause) this.blocks.push(block);
      else this.lead = [...this.lead.slice(-2), block];
    }

    if (this.silence > this.pause && (this.seconds >= this.min || this.silence >= this.quiet)) this.send();
    else if (this.seconds >= this.max) this.split();
    return rms;
  }

  // Nobody paused for breath: cut at the quietest moment of the last few seconds.
  split() {
    const from = this.blocks.length - Math.round(5 / BLOCK);
    let at = from;
    for (let i = from; i < this.blocks.length; i++) if (this.blocks[i].rms < this.blocks[at].rms) at = i;
    const rest = this.blocks.splice(at);
    this.send();
    this.reset(rest);
  }

  send() {
    const { blocks, voiced } = this;
    this.reset();
    if (voiced >= 0.3) this.onPiece(join(blocks.map((b) => b.samples)));
  }
}

export function join(parts) {
  const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

export function wav(samples, rate) {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (at, s) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + samples.length * 2, true); text(8, "WAVEfmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, "data"); view.setUint32(40, samples.length * 2, true);
  samples.forEach((s, i) => view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, s)) * 32767, true));
  return new Blob([view], { type: "audio/wav" });
}

// Sends pieces one request at a time, so lines land in the order they were spoken.
// Pieces that pile up meanwhile go out together, and nothing is lost while Groq says wait.
export class SpeechQueue {
  constructor({ send, onText, onError, most = Infinity, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
    Object.assign(this, { send, onText, onError, most, sleep });
    this.waiting = [];
    this.working = null;
    this.closed = false;
  }

  add(samples) {
    this.waiting.push(samples);
    this.working ??= this.work().finally(() => (this.working = null));
  }

  async work() {
    while (this.waiting.length && !this.closed) {
      const all = join(this.waiting.splice(0));
      try {
        const text = await this.send(all);
        if (text && !this.closed) this.onText(text);
      } catch (e) {
        if (this.closed) return;
        this.onError(e);
        if (!e.wait) continue;
        this.waiting.unshift(all.length > this.most ? all.slice(-this.most) : all);
        await this.sleep(e.wait * 1000);
      }
    }
  }

  // Done when everything said so far is written down.
  settled() { return this.working || Promise.resolve(); }
  close() { this.closed = true; this.waiting = []; }
}
