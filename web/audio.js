// Records a stream in short, self-contained pieces. MediaRecorder only writes
// a valid file header at the start, so instead of slicing one long recording
// the recorder is stopped and started again for every piece.

export async function openTab() {
  // Chrome only shares audio when the user ticks "Also share tab audio".
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  if (!stream.getAudioTracks().length) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('No audio came with that tab. Pick a Chrome tab and tick "Also share tab audio".');
  }
  return stream;
}

export const openMic = () => navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });

export function listen(stream, { seconds = 5, onChunk, onLevel = () => {}, onEnd = () => {} }) {
  const audio = new MediaStream(stream.getAudioTracks());
  const ctx = new AudioContext();
  const meter = ctx.createAnalyser();
  meter.fftSize = 1024;
  ctx.createMediaStreamSource(audio).connect(meter);
  const samples = new Float32Array(meter.fftSize);

  let running = true, loudest = 0, recorder, timer;

  const level = setInterval(() => {
    meter.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const s of samples) sum += s * s;
    const rms = Math.sqrt(sum / samples.length);
    loudest = Math.max(loudest, rms);
    onLevel(rms);
  }, 100);

  function next() {
    if (!running) return;
    loudest = 0;
    const parts = [];
    recorder = new MediaRecorder(audio, { mimeType: "audio/webm;codecs=opus" });
    recorder.ondataavailable = (e) => e.data.size && parts.push(e.data);
    recorder.onstop = () => {
      // Whisper invents sentences when it is handed silence, so quiet pieces are dropped here.
      if (loudest > 0.012 && parts.length) onChunk(new Blob(parts, { type: "audio/webm" }));
      next();
    };
    recorder.start();
    timer = setTimeout(() => recorder.state === "recording" && recorder.stop(), seconds * 1000);
  }

  function stop() {
    if (!running) return;
    running = false;
    clearInterval(level);
    clearTimeout(timer);
    if (recorder?.state === "recording") recorder.stop();
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    onEnd();
  }

  stream.getTracks().forEach((t) => t.addEventListener("ended", stop));
  next();
  return stop;
}
