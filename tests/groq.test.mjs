import test from "node:test";
import assert from "node:assert/strict";

// A stand-in for api.groq.com. Each test gets a fresh copy of groq.js, so the remembered model starts empty.
let n = 0;
async function setup(answer) {
  const sent = [];
  globalThis.fetch = async (url, opts = {}) => {
    const body = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : null;
    sent.push({ url: String(url), body });
    const [status, json] = answer(String(url), body, sent.length);
    return new Response(JSON.stringify(json), { status });
  };
  const groq = await import(`../web/groq.js?fresh=${++n}`);
  return { groq, sent };
}
const reply = (content, finish = "stop") => [200, { choices: [{ message: { content }, finish_reason: finish }] }];
const gone = (model) => [404, { error: { code: "model_not_found", message: `The model \`${model}\` does not exist or you do not have access to it.` } }];

test("asks GPT-OSS 20B first, with short thinking kept out of the reply", async () => {
  const { groq, sent } = await setup(() => reply("- one\n- two"));
  assert.equal(await groq.chat("k")("sys", "user", { maxTokens: 150 }), "- one\n- two");
  const b = sent[0].body;
  assert.equal(b.model, "openai/gpt-oss-20b");
  assert.equal(b.reasoning_effort, "low");
  assert.equal(b.include_reasoning, false);
  assert.equal(b.reasoning_format, undefined);
  assert.equal(b.max_completion_tokens, 550);
});

test("moves to the next model when one is retired, and remembers it", async () => {
  const { groq, sent } = await setup((url, body) => body?.model === "openai/gpt-oss-20b" ? gone(body.model) : reply("- ok\n- ok"));
  const llm = groq.chat("k");
  await llm("s", "u");
  await llm("s", "u");
  assert.deepEqual(sent.map((s) => s.body.model), ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "openai/gpt-oss-120b"]);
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
  assert.equal(sent[1].body.max_completion_tokens, 2000);
});

test("a wrong key and the rate limit give plain messages", async () => {
  let { groq } = await setup(() => [401, { error: { message: "Invalid API Key" } }]);
  await assert.rejects(groq.chat("k")("s", "u"), /rejected the API key/);
  ({ groq } = await setup(() => [429, { error: { message: "slow down" } }]));
  await assert.rejects(groq.chat("k")("s", "u"), /rate limit/);
});

test("checkKey says yes, no, or could not ask", async () => {
  let { groq } = await setup(() => [200, { data: [] }]);
  assert.equal(await groq.checkKey("gsk_good"), true);
  ({ groq } = await setup(() => [401, { error: {} }]));
  assert.equal(await groq.checkKey("gsk_bad"), false);
  globalThis.fetch = async () => { throw new TypeError("offline"); };
  assert.equal(await groq.checkKey("gsk_x"), null);
});
