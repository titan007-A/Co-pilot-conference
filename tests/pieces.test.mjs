import test from "node:test";
import assert from "node:assert/strict";
import { Pieces, SpeechQueue, join, wav } from "../web/pieces.js";

const RATE = 16000;
const block = (level) => Float32Array.from({ length: RATE / 10 }, (_, i) => level * Math.sin(i / 3));
function setup(options) {
  const out = [];
  const pieces = new Pieces({ ...options, onPiece: (s) => out.push(s.length / RATE) });
  const say = (seconds, level = 0.2) => { for (let i = 0; i < seconds * 10; i++) pieces.push(block(level)); };
  const hush = (seconds) => say(seconds, 0.0006);
  return { out, pieces, say, hush };
}

test("short sentences are collected, and sent at a pause once there is enough", () => {
  const { out, say, hush } = setup();
  for (let i = 0; i < 6; i++) { say(4); hush(1); }
  assert.equal(out.length, 1);
  assert.ok(out[0] >= 18 && out[0] < 28, `${out[0]} s`);
});

test("talking without a pause is cut at 28 s and nothing is lost", () => {
  const { out, pieces, say } = setup();
  say(60);
  pieces.send();
  assert.ok(out.every((s) => s <= 28.1), out.join());
  assert.ok(Math.abs(out.reduce((a, b) => a + b) - 60) < 0.3, out.join());
});

test("a question followed by silence is sent without waiting for more talk", () => {
  const { out, say, hush } = setup();
  say(3); hush(4);
  assert.equal(out.length, 0);
  hush(2);
  assert.equal(out.length, 1);
});

test("silence is never sent, and long gaps are left out", () => {
  const { out, pieces, say, hush } = setup({ quiet: 60 });
  hush(120);
  pieces.send();
  assert.equal(out.length, 0);
  say(3); hush(30); say(3);
  pieces.send();
  assert.ok(out[0] < 8, `${out[0]} s`);
});

test("asking for an answer sends what was said up to this moment", () => {
  const { out, pieces, say } = setup();
  say(2.5);
  pieces.send();
  assert.ok(Math.abs(out[0] - 2.5) < 0.3);
});

test("a quiet microphone in a quiet room is still heard, a loud fan is not", () => {
  const quiet = setup();
  quiet.hush(3); quiet.say(3, 0.012); quiet.pieces.send();
  assert.equal(quiet.out.length, 1);
  const fan = setup();
  fan.say(300, 0.012); fan.out.length = 0;
  fan.say(60, 0.012); fan.pieces.send();
  assert.equal(fan.out.length, 0);
});

test("pieces that pile up go out together, in order", async () => {
  const sent = [], text = [];
  const q = new SpeechQueue({ send: async (s) => { sent.push([...s]); await new Promise((r) => setTimeout(r, 5)); return sent.at(-1).join(); }, onText: (t) => text.push(t), onError: assert.fail });
  q.add(Float32Array.of(1)); q.add(Float32Array.of(2)); q.add(Float32Array.of(3));
  await q.settled();
  assert.deepEqual(sent, [[1], [2, 3]]);
  assert.deepEqual(text, ["1", "2,3"]);
});

test("while Groq says wait, the sound is kept and sent again", async () => {
  let tries = 0;
  const slept = [], text = [];
  const q = new SpeechQueue({
    send: async (s) => { if (++tries < 3) throw Object.assign(new Error("busy"), { wait: 12 }); return [...s].join(); },
    onText: (t) => text.push(t), onError: () => {}, sleep: async (ms) => { slept.push(ms); if (tries === 1) q.add(Float32Array.of(9)); },
  });
  q.add(Float32Array.of(1));
  await q.settled();
  assert.deepEqual(slept, [12000, 12000]);
  assert.deepEqual(text, ["1,9"]);
});

test("a refused key drops the piece and moves on; a stopped call writes nothing more", async () => {
  const errors = [], text = [];
  const q = new SpeechQueue({ send: async () => { throw new Error("rejected"); }, onText: (t) => text.push(t), onError: (e) => errors.push(e.message) });
  q.add(Float32Array.of(1));
  await q.settled();
  assert.deepEqual(errors, ["rejected"]);
  const late = new SpeechQueue({ send: async () => "late", onText: (t) => text.push(t), onError: assert.fail });
  late.add(Float32Array.of(1));
  late.close();
  await late.settled();
  assert.deepEqual(text, []);
});

test("the WAV file has the right header and samples", async () => {
  const view = new DataView(await wav(Float32Array.of(0, 1, -1, 2), 16000).arrayBuffer());
  assert.equal(view.byteLength, 52);
  assert.equal(view.getUint32(24, true), 16000);
  assert.deepEqual([0, 1, 2, 3].map((i) => view.getInt16(44 + i * 2, true)), [0, 32767, -32767, 32767]);
  assert.equal(join([Float32Array.of(1), Float32Array.of(2, 3)]).length, 3);
});
