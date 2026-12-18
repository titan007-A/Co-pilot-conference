// Thin wrappers around the Groq endpoints the app needs.
// The key stays in this browser (localStorage) and is sent only to api.groq.com.

const BASE = "https://api.groq.com/openai/v1";

// Groq retires models every few months (Llama 3.1 8B went on 16 Aug 2026), and then a request for that
// name fails. So keep lists in order of preference, move on when one is gone, and as a last resort ask
// Groq which models the key can use. https://console.groq.com/docs/deprecations
//
// The free limits are counted per model, so a model that says "too many requests" is left alone until
// its time is up and the next one takes over. Notes start at the small model: they must not use up the
// 100 requests a day that the answers need.
export const MODELS = {
  answer: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
  notes: ["openai/gpt-oss-20b"],
  speech: ["whisper-large-v3", "whisper-large-v3-turbo"],
};
const NOT_CHAT = /whisper|tts|orpheus|playai|guard|compound|distil/i;
const busyUntil = {};
const gone = new Set();

const retired = (status, error = {}) => status === 404 || /model_not_found|decommissioned|does not exist/i.test(`${error.code} ${error.message}`);

// "Please try again in 1h2m3.5s" -> seconds
export function waitFrom(message = "") {
  const [, time = ""] = message.match(/try again in ((?:[\d.]+(?:ms|h|m|s))+)/i) || [];
  const unit = { h: 3600, m: 60, s: 1, ms: 0.001 };
  return [...time.matchAll(/([\d.]+)(ms|h|m|s)/g)].reduce((sum, [, n, u]) => sum + n * unit[u], 0) || 20;
}

const inWords = (s) => (s < 90 ? `${Math.ceil(s)} seconds` : s < 5400 ? `${Math.round(s / 60)} minutes` : `${Math.round(s / 3600)} hours`);

function fail(status, error = {}) {
  if (status === 401) return new Error("Groq rejected the API key.");
  return new Error(error.message || `Groq answered ${status}.`);
}

function busy(seconds) {
  const e = new Error(`Groq's free limit is used up for now. It opens again in ${inWords(seconds)}.`);
  e.wait = seconds;
  return e;
}

// Runs `request(model)` on the first model that can take it.
async function firstFree(models, request, more = async () => []) {
  let list = models, asked = false;
  for (;;) {
    const left = list.filter((m) => !gone.has(m));
    for (const model of left) {
      if (busyUntil[model] > Date.now()) continue;
      const { status, json } = await request(model);
      if (status === 200) return json;
      if (retired(status, json.error)) gone.add(model);
      else if (status === 429) busyUntil[model] = Date.now() + waitFrom(json.error?.message) * 1000;
      else throw fail(status, json.error);
    }
    const waits = left.filter((m) => busyUntil[m] > Date.now()).map((m) => (busyUntil[m] - Date.now()) / 1000);
    if (waits.length) throw busy(Math.min(...waits));
    if (asked) throw new Error("Groq has no model this page can use right now. Try again later.");
    asked = true;
    list = await more();
  }
}

async function post(key, body) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function listed(key) {
  const res = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${key}` } }).catch(() => null);
  if (!res?.ok) return [];
  const { data = [] } = await res.json().catch(() => ({}));
  return data.filter((m) => m.active !== false && !NOT_CHAT.test(m.id)).map((m) => m.id);
}

// One model, one question. GPT-OSS thinks before it answers: keep that out of the reply.
// Its thinking counts against the token limit, so it gets extra room, and more if it still ran out.
async function once(key, model, messages, { maxTokens, effort }) {
  const body = { model, messages, temperature: 0.2, max_completion_tokens: maxTokens };
  const thinks = model.startsWith("openai/gpt-oss");
  const room = maxTokens + (effort === "low" ? 400 : 900);
  if (thinks) Object.assign(body, { reasoning_effort: effort, include_reasoning: false, max_completion_tokens: room });
  let r = await post(key, body);
  // A setting this model does not take (Groq changes them): ask again without the extras.
  if (thinks && r.status === 400 && /reasoning|not supported|unsupported|property/i.test(r.json.error?.message || "")) {
    r = await post(key, { model, messages, temperature: 0.2, max_completion_tokens: room });
  }
  const choice = r.json.choices?.[0];
  if (r.status === 200 && !choice?.message?.content && choice?.finish_reason === "length") {
    r = await post(key, { ...body, max_completion_tokens: 2500 });
  }
  return r;
}

export function chat(key) {
  return async (system, user, { maxTokens = 150, effort = "low", models = MODELS.notes } = {}) => {
    const messages = [{ role: "system", content: system }, { role: "user", content: user }];
    const json = await firstFree(models, (model) => once(key, model, messages, { maxTokens, effort }), () => listed(key));
    return (json.choices?.[0]?.message?.content || "").replace(/<think>[\s\S]*?<\/think>/, "");
  };
}

// true: Groq accepts the key. false: it does not. null: could not ask (offline, blocked).
export async function checkKey(key) {
  try {
    const res = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
    return res.status !== 401 && res.status !== 403;
  } catch { return null; }
}

// What Whisper writes when it is handed noise instead of words.
const INVENTED = /^(thank you|thanks for watching|thank you for watching|you|bye|okay|please subscribe|subtitles by .*)[.!]*$/i;

export function spoken({ text = "", segments }) {
  if (!segments) return text.trim();
  const kept = segments.filter((s) => {
    if (s.compression_ratio > 2.4) return false; // the same words over and over
    if (s.no_speech_prob > 0.6 && s.avg_logprob < -0.7) return false;
    return !(INVENTED.test(s.text.trim()) && (s.no_speech_prob > 0.3 || s.avg_logprob < -0.7));
  });
  return kept.map((s) => s.text.trim()).join(" ").trim();
}

export async function transcribe(key, blob, { hint, language } = {}) {
  const json = await firstFree(MODELS.speech, async (model) => {
    const form = new FormData();
    form.append("file", blob, "piece.wav");
    form.append("model", model);
    form.append("response_format", "verbose_json");
    form.append("temperature", "0");
    if (language) form.append("language", language);
    if (hint) form.append("prompt", hint);
    const res = await fetch(`${BASE}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  });
  return spoken(json);
}
