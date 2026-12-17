import test from "node:test";
import assert from "node:assert/strict";
import { Brain, PROMPTS, NOTHING_YET } from "../web/brain.js";
import { LINES, scriptedLlm } from "../web/demo.js";

function setup(replies = {}, options = {}) {
  let t = 1000;
  const calls = [];
  const llm = async (system, user) => {
    calls.push({ system, user });
    if (system === PROMPTS.compress) return replies.compress ?? "- fact";
    if (system === PROMPTS.meta) return replies.meta ?? "- a\n- b\n- c\n- d\n- e";
    return replies.answer ?? "- one\n- two";
  };
  const brain = new Brain({ llm, windowSeconds: 120, maxBullets: 3, noteChars: 0, now: () => t, ...options });
  return { brain, calls, tick: (s) => (t += s) };
}

test("with nothing said, no model call is made", async () => {
  const { brain, calls } = setup();
  assert.match(await brain.suggest(), /Nothing fresh/);
  assert.equal(calls.length, 0);
});

test("lines inside the window go to the model as they were said", async () => {
  const { brain, calls } = setup();
  brain.add("the query is slow");
  brain.add("  why?  ");
  await brain.suggest();
  assert.match(calls[0].user, /JUST SAID ---\nthe query is slow\nwhy\?\n\n/);
});

test("old lines leave the window and come back as one bullet of memory", async () => {
  const { brain, calls, tick } = setup({ compress: "- uses Postgres 14" });
  brain.add("we are on postgres fourteen");
  tick(121);
  brain.add("so what now?");
  await brain.suggest();
  await brain.pending;
  assert.deepEqual(brain.memory, ["- uses Postgres 14"]);
  assert.deepEqual(brain.recent.map((r) => r.text), ["so what now?"]);
  brain.add("next");
  await brain.suggest();
  assert.match(calls.at(-1).user, /NOTES FROM EARLIER ---\n- uses Postgres 14/);
});

test("small talk is not remembered", async () => {
  const { brain, tick } = setup({ compress: "nothing" });
  brain.add("nice weather");
  tick(200);
  brain.prune();
  await brain.pending;
  assert.deepEqual(brain.memory, []);
});

test("memory is packed down to five bullets once it reaches the limit", async () => {
  const { brain, tick } = setup();
  for (let i = 0; i < 3; i++) {
    brain.add(`fact ${i}`);
    await brain.pending;
    tick(121);
    brain.prune();
    await brain.pending;
  }
  assert.equal(brain.memory.length, 5);
});

test("a failed summary does not break the next answer", async () => {
  let t = 0, first = true;
  const llm = async (system) => {
    if (system === PROMPTS.compress && first) { first = false; throw new Error("network"); }
    return "- ok\n- ok";
  };
  const brain = new Brain({ llm, noteChars: 0, now: () => t });
  brain.add("old"); t = 500; brain.add("new");
  await brain.pending;
  assert.deepEqual(brain.memory, []);
  assert.match(brain.prompt(), /BEFORE THAT ---\nold\n\n--- JUST SAID ---\nnew\n/, "what could not be summarised is still in the prompt");
  assert.equal(await brain.suggest(), "- ok\n- ok");
});

test("old lines are summarised a minute of talk at a time, and stay in the prompt until then", async () => {
  const { brain, calls, tick } = setup({ compress: "- a\n- b" }, { noteChars: 100 });
  brain.add("we are on postgres fourteen");
  tick(121);
  brain.add("so what now?");
  await brain.pending;
  assert.equal(calls.length, 0);
  assert.match(brain.prompt(), /postgres fourteen\n\n--- JUST SAID ---\nso what now\?\n/);
  brain.add("x".repeat(100));
  tick(121);
  brain.add("next");
  await brain.pending;
  assert.equal(calls.length, 1);
  assert.deepEqual(brain.memory, ["- a", "- b"]);
  assert.doesNotMatch(brain.prompt(), /postgres/);
});

test("after an answer, only what came since counts as new; asking again repeats the same part", async () => {
  const { brain, calls } = setup();
  const parts = () => calls.at(-1).user.match(/BEFORE THAT ---\n(.*?)\n\n--- JUST SAID ---\n(.*?)\n\n/s).slice(1);
  brain.add("what is an index?");
  await brain.suggest();
  assert.deepEqual(parts(), ["", "what is an index?"]);
  brain.add("okay."); brain.add("and what is a view?");
  await brain.suggest();
  assert.deepEqual(parts(), ["what is an index?", "okay.\nand what is a view?"]);
  await brain.suggest();
  assert.deepEqual(parts(), ["what is an index?", "okay.\nand what is a view?"]);
});

test("a question in Hindi asks for an answer in Hinglish", async () => {
  const { brain, calls } = setup();
  brain.add("SQL में join क्या होता है?");
  await brain.suggest();
  assert.match(calls[0].user, /Hinglish/);
  brain.add("And what is a view?");
  await brain.suggest();
  assert.doesNotMatch(calls[1].user, /Hinglish/);
});

test("clearing while a summary is on its way does not bring old notes back", async () => {
  let done;
  const brain = new Brain({ llm: () => new Promise((r) => (done = r)), noteChars: 0, windowSeconds: 0, now: () => performance.now() });
  brain.add("secret project");
  await new Promise((r) => setTimeout(r, 2));
  brain.prune();
  brain.clear();
  done("- secret project");
  await brain.pending;
  assert.deepEqual(brain.memory, []);
});

test("the answer goes to the model with its own settings", async () => {
  let got;
  const brain = new Brain({ llm: async (s, u, options) => { got = options; return "- a\n- b"; }, answerWith: { effort: "medium" } });
  brain.add("why?");
  await brain.suggest();
  assert.equal(got.effort, "medium");
});

test("the scripted meeting answers its two questions and stays quiet on lunch", async () => {
  let t = 0;
  const brain = new Brain({ llm: scriptedLlm, windowSeconds: 20, noteChars: 0, now: () => t });
  const answers = [];
  for (const line of LINES) {
    const [text, ask] = Array.isArray(line) ? line : [line];
    t += 4;
    brain.add(text);
    if (ask) answers.push(await brain.suggest());
    await brain.pending;
  }
  assert.match(answers[0], /EXPLAIN/);
  assert.match(answers[1], /cursor/);
  assert.equal(answers[2], NOTHING_YET);
  assert.ok(brain.memory.length >= 2);
});

test("answerLines reads any bullet style and treats 'no question' and empty as nothing", async () => {
  const { answerLines } = await import("../web/brain.js");
  assert.deepEqual(answerLines("- one\n- two"), ["one", "two"]);
  assert.deepEqual(answerLines("• one\n• two"), ["one", "two"]);
  assert.deepEqual(answerLines("1. **one**\n2) two"), ["one", "two"]);
  assert.deepEqual(answerLines("– one\n— two"), ["one", "two"]);
  assert.deepEqual(answerLines("The hand: 27 bones."), ["The hand: 27 bones."]);
  assert.deepEqual(answerLines(NOTHING_YET), []);
  assert.deepEqual(answerLines(`- ${NOTHING_YET}\n- nothing was asked`), []);
  assert.deepEqual(answerLines(""), []);
});

test("the answer prompt takes any subject, not only technical questions", () => {
  assert.match(PROMPTS.answer, /Any subject counts/);
  assert.doesNotMatch(PROMPTS.answer, /technical question in it/);
});
