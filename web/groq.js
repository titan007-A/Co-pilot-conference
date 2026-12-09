// Thin wrappers around the two Groq endpoints the app needs.
// The key stays in this browser (localStorage) and is sent only to api.groq.com.

const BASE = "https://api.groq.com/openai/v1";

async function fail(res) {
  let detail = "";
  try { detail = (await res.json()).error?.message || ""; } catch {}
  if (res.status === 401) return new Error("Groq rejected the API key.");
  if (res.status === 429) return new Error("Groq rate limit reached. Give it a few seconds.");
  return new Error(detail || `Groq answered ${res.status}.`);
}

export function chat(key, model = "llama-3.1-8b-instant") {
  return async (system, user, { maxTokens = 150 } = {}) => {
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model, temperature: 0.2, max_tokens: maxTokens,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
      }),
    });
    if (!res.ok) throw await fail(res);
    return (await res.json()).choices[0].message.content;
  };
}

export async function transcribe(key, blob, hint) {
  const form = new FormData();
  form.append("file", blob, "chunk.webm");
  form.append("model", "whisper-large-v3-turbo");
  form.append("language", "en");
  form.append("response_format", "json");
  if (hint) form.append("prompt", hint);
  const res = await fetch(`${BASE}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${key}` }, body: form });
  if (!res.ok) throw await fail(res);
  return ((await res.json()).text || "").trim();
}
