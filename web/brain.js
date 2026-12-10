// The context engine, ported from desktop/brain.py.
//
// Recent speech lives in a sliding window. Anything older than the window is
// squeezed into one bullet and kept as long-term memory. When that memory
// grows past `maxBullets` it gets squeezed again into five. The answer prompt
// is always: long-term memory + whatever is still inside the window.

export const NOTHING_YET = "NO_QUESTION";
export const NOTHING_FRESH = "Nothing fresh to go on yet. Waiting for someone to speak.";

export const PROMPTS = {
  // Any question counts, not only technical ones: GPT-OSS takes "technical questions only" literally and
  // stays quiet on everything else, even an obvious general-knowledge question.
  answer: `You help someone during a live call: a meeting, an interview, a class or a quiz. You get what was said recently, written down by speech recognition.
Find the most recent question or problem in it, whether it was put to them or asked out loud, and give a short answer they can say straight away.

Rules:
1. Exactly 2 bullet points, each starting with "-". The first gives the answer itself; the second adds the key reason, fact or next step.
2. No greeting, no lead-in, no repeating the question.
3. Any subject counts: technical, general knowledge, studies, business, or about the person. Be specific: name the fact, the number, the command or the setting.
4. Speech recognition gets words wrong. Read past them to the question that was most likely asked.
5. Never use placeholders like table_name.column1. If a name is unknown, answer in general terms.
6. Never make up facts about the meeting, the people or what was decided.
7. Only if there is no real question or problem in it (greetings, thanks, small talk such as lunch, weather or traffic), reply with exactly: "${NOTHING_YET}"`,
  compress: `You keep notes for a meeting. Pull the technical facts and decisions out of this piece of transcript and write them as one short bullet starting with "-". If it is only small talk, reply with the single word: nothing`,
  meta: `Compress these meeting notes into the 5 facts that matter most. Keep names, technologies and decisions. Write exactly 5 bullets starting with "-".`,
};

// The lines of an answer, whatever bullets the model used (-, •, *, dashes, 1.), or [] when it
// said there was no question or sent nothing back.
export function answerLines(text) {
  text = String(text || "").trim();
  if (!text || text.includes(NOTHING_YET)) return [];
  return text.split("\n").map((l) => l.replace(/^\s*(?:[-•*–—]|\d+[.)])\s*/, "").replace(/\*\*/g, "").trim()).filter(Boolean);
}

export class Brain {
  constructor({ llm, windowSeconds = 120, maxBullets = 10, now = () => Date.now() / 1000, onMemory = () => {} }) {
    this.llm = llm;
    this.windowSeconds = windowSeconds;
    this.maxBullets = maxBullets;
    this.now = now;
    this.onMemory = onMemory;
    this.recent = []; // [{ at, text }]
    this.memory = []; // bullets
    this.pending = Promise.resolve();
  }

  add(text) {
    text = text.trim();
    if (text) this.recent.push({ at: this.now(), text });
    if (this.recent.length > 100) this.recent.shift();
  }

  clear() {
    this.recent = [];
    this.memory = [];
    this.onMemory(this.memory);
  }

  // Move expired lines out of the window. The summarising call is not awaited
  // here, so asking for an answer never waits on it.
  prune() {
    const cutoff = this.now() - this.windowSeconds;
    const stale = [];
    while (this.recent.length && this.recent[0].at < cutoff) stale.push(this.recent.shift().text);
    if (stale.length) this.pending = this.pending.then(() => this.compress(stale.join("\n"))).catch(() => {});
    return stale.length;
  }

  async compress(block) {
    const fact = (await this.llm(PROMPTS.compress, block, { maxTokens: 60 })).trim();
    if (!fact || /^nothing\.?$/i.test(fact)) return;
    this.memory.push(fact.startsWith("-") ? fact : `- ${fact}`);
    if (this.memory.length >= this.maxBullets) {
      const packed = await this.llm(PROMPTS.meta, this.memory.join("\n"), { maxTokens: 180 });
      const bullets = packed.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("-"));
      if (bullets.length) this.memory = bullets;
    }
    this.onMemory(this.memory);
  }

  prompt() {
    return `--- EARLIER IN THE MEETING ---\n${this.memory.join("\n")}\n\n--- LAST ${this.windowSeconds} SECONDS ---\n${this.recent.map((r) => r.text).join("\n")}`;
  }

  async suggest() {
    this.prune();
    if (!this.recent.length) return NOTHING_FRESH;
    return (await this.llm(PROMPTS.answer, this.prompt(), { maxTokens: 170 })).trim();
  }
}
