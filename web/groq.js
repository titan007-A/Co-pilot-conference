// Thin wrappers around the Groq endpoints the app needs.
// The key stays in this browser (localStorage) and is sent only to api.groq.com.

const BASE = "https://api.groq.com/openai/v1";

// Groq retires models every few months (Llama 3.1 8B went on 16 Aug 2026), and then a request for that
// name fails. So keep a list in order of preference, move on when one is gone, remember the one that
// worked, and as a last resort ask Groq which models the key can use. https://console.groq.com/docs/deprecations
const MODELS = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const NOT_CHAT = /whisper|tts|orpheus|playai|guard|compound|distil/i;
let working = null;

const retired = (status, error = {}) => status === 404 || /model_not_found|decommissioned|does not exist/i.test(`${error.code} ${error.message}`);

function fail(status, error = {}) {
  if (status === 401) return new Error("Groq rejected the API key.");
  if (status === 429) return new Error("Groq rate limit reached. Give it a few seconds.");
  return new Error(error.message || `Groq answered ${status}.`);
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

// One model, one question. GPT-OSS thinks before it answers: keep that short and out of the reply.
// Its thinking counts against the token limit, so it gets extra room, and more if it still ran out.
async function once(key, model, messages, maxTokens) {
  const body = { model, messages, temperature: 0.2, max_completion_tokens: maxTokens };
  const thinks = model.startsWith("openai/gpt-oss");
  if (thinks) Object.assign(body, { reasoning_effort: "low", include_reasoning: false, max_completion_tokens: maxTokens + 400 });
  let r = await post(key, body);
  // A setting this model does not take (Groq changes them): ask again without the extras.
  if (thinks && r.status === 400 && /reasoning|not supported|unsupported|property/i.test(r.json.error?.message || "")) {
    r = await post(key, { model, messages, temperature: 0.2, max_completion_tokens: maxTokens + 400 });
  }
  const choice = r.json.choices?.[0];
  if (r.status === 200 && !choice?.message?.content && choice?.finish_reason === "length") {
    r = await post(key, { ...body, max_completion_tokens: 2000 });
  }
  return r;
}

export function chat(key) {
  return async (system, user, { maxTokens = 150 } = {}) => {
    const messages = [{ role: "system", content: system }, { role: "user", content: user }];
    const tried = new Set();
    let queue = [working, ...MODELS].filter(Boolean), askedGroq = false;
    for (;;) {
      const model = queue.find((m) => !tried.has(m));
      if (!model) {
        if (askedGroq) throw new Error("Groq has no chat model this page can use right now. Try again later.");
        askedGroq = true; queue = await listed(key); continue;
      }
      tried.add(model);
      const { status, json } = await once(key, model, messages, maxTokens);
      if (retired(status, json.error)) continue;
      if (status !== 200) throw fail(status, json.error);
      working = model;
      return json.choices?.[0]?.message?.content || "";
    }
  };
}

// true: Groq accepts the key. false: it does not. null: could not ask (offline, blocked).
export async function checkKey(key) {
  try {
    const res = await fetch(`${BASE}/models`, { headers: { Authorization: `Bearer ${key}` } });
    return res.status !== 401 && res.status !== 403;
  } catch { return null; }
}

export async function transcribe(key, blob, hint) {
  const form = new FormData();
  form.append("file", blob, "chunk.webm");
  form.append("model", "whisper-large-v3-turbo");
  form.append("language", "en");
  form.append("response_format", "json");
  if (hint) form.append("prompt", hint);
  const res = await fetch(`${BASE}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  if (!res.ok) { const { error } = await res.json().catch(() => ({})); throw fail(res.status, error); }
  return ((await res.json()).text || "").trim();
}
