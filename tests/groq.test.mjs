import test from "node:test";
import assert from "node:assert/strict";

// A stand-in for api.groq.com. Each test gets a fresh copy of groq.js, so the remembered model starts empty.
let n = 0;
async function setup(answer) {
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    sent.push({ url: String(url), body, form: opts.body instanceof FormData ? opts.body : null });
    const [status, json] = answer(String(url), body, sent.length);
    return new Response(JSON.stringify(json), { status });
  };
  const groq = await import(`../web/groq.js?fresh=${++n}`);
  return { groq, sent };
}
const reply = (content, finish = "stop") => [200, { choices: [{ message: { content }, finish_reason: finish }] }];
const busy = (wait) => [429, { error: { code: "rate_limit_exceeded", message: `Rate limit reached for model on requests per minute (RPM): Limit 10, Used 10, Requested 1. Please try again in ${wait}.` } }];
const gone = (model) => [404, { error: { code: "model_not_found", message: `The model \`${model}\` does not exist or you do not have access to it.` } }];

test("notes go to GPT-OSS 20B, with short thinking kept out of the reply", async () => {
  const { groq, sent } = await setup(() => reply("- one\n- two"));
  assert.equal(await groq.chat("k")("sys", "user", { maxTokens: 150 }), "- one\n- two");
  const b = sent[0].body;
  assert.equal(b.model, "openai/gpt-oss-20b");
  assert.equal(b.reasoning_effort, "low");
  assert.equal(b.include_reasoning, false);
  assert.equal(b.reasoning_format, undefined);
  assert.equal(b.max_completion_tokens, 550);
});

test("answers go to the big model first, and it may think longer", async () => {
  const { groq, sent } = await setup(() => reply("- one\n- two"));
  await groq.chat("k")("sys", "user", { maxTokens: 300, effort: "medium", models: groq.MODELS.answer });
  assert.equal(sent[0].body.model, "openai/gpt-oss-120b");
  assert.equal(sent[0].body.reasoning_effort, "medium");
});

test("moves to the next model when one is retired, and does not ask the old one again", async () => {
  const { groq, sent } = await setup((url, body) => body?.model === "openai/gpt-oss-120b" ? gone(body.model) : reply("- ok\n- ok"));
  const ask = () => groq.chat("k")("s", "u", { models: groq.MODELS.answer });
  await ask();
  await ask();
  assert.deepEqual(sent.map((s) => s.body.model), ["openai/gpt-oss-120b", "openai/gpt-oss-20b", "openai/gpt-oss-20b"]);
});

test("a model over its limit is left alone for as long as Groq says, and the next one answers", async () => {
  const { groq, sent } = await setup((url, body) => body.model === "openai/gpt-oss-120b" ? busy("14m24s") : reply("- ok\n- ok"));
  const ask = () => groq.chat("k")("s", "u", { models: groq.MODELS.answer });
  assert.equal(await ask(), "- ok\n- ok");
  await ask();
  assert.equal(sent.filter((s) => s.body.model === "openai/gpt-oss-120b").length, 1);
});

test("when every model is over its limit, the error says how long", async () => {
  const { groq } = await setup((url, body) => busy(body.model === "openai/gpt-oss-120b" ? "14m24s" : "7.5s"));
  await assert.rejects(groq.chat("k")("s", "u", { models: groq.MODELS.answer }), (e) => {
    assert.match(e.message, /free limit is used up.*8 seconds/);
    return e.wait > 7 && e.wait <= 7.5;
  });
});

test("reads Groq's way of writing a wait", async () => {
  const { groq } = await setup(() => reply(""));
  assert.equal(groq.waitFrom("Please try again in 1h2m3.5s."), 3723.5);
  assert.equal(groq.waitFrom("Please try again in 450ms."), 0.45);
  assert.equal(groq.waitFrom("slow down"), 20);
});

test("speech: the second Whisper takes over when the first is over its limit", async () => {
  const { groq, sent } = await setup((url, body, i) => i === 1 ? busy("30s") : [200, { text: " Hello there. " }]);
  assert.equal(await groq.transcribe("k", new Blob(["x"]), { hint: "API", language: "hi" }), "Hello there.");
  assert.deepEqual(sent.map((s) => s.form.get("model")), ["whisper-large-v3", "whisper-large-v3-turbo"]);
  assert.equal(sent[1].form.get("language"), "hi");
});

test("speech: invented lines and loops are dropped, real ones stay", async () => {
  const { groq } = await setup(() => reply(""));
  const part = (text, no_speech_prob, avg_logprob = -0.2, compression_ratio = 1.2) => ({ text, no_speech_prob, avg_logprob, compression_ratio });
  assert.equal(groq.spoken({ segments: [part(" What is REST?", 0.01), part(" Thank you.", 0.7), part(" so so so so so", 0.1, -0.2, 9)] }), "What is REST?");
  assert.equal(groq.spoken({ segments: [part(" Thank you.", 0.01)] }), "Thank you.");
  assert.equal(groq.spoken({ text: " plain " }), "plain");
});

test("when every listed model is gone, it asks Groq which ones exist and skips non-chat models", async () => {
  const { groq, sent } = await setup((url, body) => {
    if (url.endsWith("/models")) return [200, { data: [{ id: "whisper-large-v3-turbo" }, { id: "new/chat-model" }] }];
    return body.model === "new/chat-model" ? reply("- fine\n- fine") : gone(body.model);
  });
  assert.equal(await groq.chat("k")("s", "u"), "- fine\n- fine");
  assert.equal(sent.at(-1).body.model, "new/chat-model");
});

test("a setting the model no longer takes is dropped and the question asked again", async () => {
  const { groq, sent } = await setup((url, body) => body.reasoning_effort ? [400, { error: { message: "reasoning_effort is not supported with this model" } }] : reply("- a\n- b"));
  assert.equal(await groq.chat("k")("s", "u"), "- a\n- b");
  assert.equal(sent.length, 2);
});

test("if thinking used up the room, it asks once more with more room", async () => {
  const { groq, sent } = await setup((url, body, i) => i === 1 ? reply("", "length") : reply("- x\n- y"));
  assert.equal(await groq.chat("k")("s", "u"), "- x\n- y");
  assert.equal(sent[1].body.max_completion_tokens, 2500);
});

test("a wrong key gives a plain message", async () => {
  const { groq } = await setup(() => [401, { error: { message: "Invalid API Key" } }]);
  await assert.rejects(groq.chat("k")("s", "u"), /rejected the API key/);
});

test("checkKey says yes, no, or could not ask", async () => {
  let { groq } = await setup(() => [200, { data: [] }]);
  assert.equal(await groq.checkKey("gsk_good"), true);
  ({ groq } = await setup(() => [401, { error: {} }]));
  assert.equal(await groq.checkKey("gsk_bad"), false);
  globalThis.fetch = async () => { throw new TypeError("offline"); };
  assert.equal(await groq.checkKey("gsk_x"), null);
});
