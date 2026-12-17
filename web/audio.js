import { Pieces } from "./pieces.js";

export async function openTab() {
  // Chrome only shares audio when the user ticks "Also share tab audio".
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  if (!stream.getAudioTracks().length) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No audio came with that tab. Pick a Chrome tab and tick "Also share tab audio".');
  }
  return stream;
}

// Echo cancelling would take out the other side of the call when it plays through the speakers.
export const openMic = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true } });

// 16 kHz is what Whisper works in. Firefox cannot open a microphone at another rate than its own.
function connect(stream) {
  let ctx = new AudioContext({ sampleRate: 16000 });
  try {
    return { ctx, source: ctx.createMediaStreamSource(stream) };
  } catch {
    ctx.close();
    ctx = new AudioContext();
    return { ctx, source: ctx.createMediaStreamSource(stream) };
  }
}

// During a call this page is usually a background tab, where Chrome slows timers down to one a
// minute. The worklet is not slowed, so everything here runs off its messages.
export async function listen(stream, { onPiece, onLevel = () => {}, onEnd = () => {} }) {
  const { ctx, source } = connect(new MediaStream(stream.getAudioTracks()));
  await Promise.race([
    ctx.audioWorklet.addModule(new URL("recorder.js", import.meta.url)),
    new Promise((_, no) => setTimeout(no, 5000, new Error("The browser could not start recording. Reload the page and try again."))),
  ]);
  const recorder = new AudioWorkletNode(ctx, "recorder", { numberOfOutputs: 0 });
  const pieces = new Pieces({ onPiece });
  recorder.port.onmessage = (e) => running && onLevel(pieces.push(e.data), pieces.voiced);

  let running = true;
  function stop() {
    if (!running) return;
    running = false;
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    onEnd();
  }
  stream.getTracks().forEach((t) => t.addEventListener("ended", stop));
  source.connect(recorder);
  await ctx.resume();
  return { rate: ctx.sampleRate, stop, flush: () => pieces.send() };
}
