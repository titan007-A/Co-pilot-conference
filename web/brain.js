// The context engine, ported from desktop/brain.py.
//
// Recent speech lives in a sliding window. Anything older than the window is
// squeezed into one bullet and kept as long-term memory. When that memory
// grows past `maxBullets` it gets squeezed again into five. The answer prompt
// is always: long-term memory + whatever is still inside the window.

export const NOTHING_YET = "Monitoring context for technical queries...";

export const PROMPTS = {
  answer: `You are a technical copilot helping an engineer during a live call.
Read the recent conversation. If they were asked a technical question or handed a problem, give a short answer they can say out loud straight away.

Rules:
1. Exactly 2 bullet points, each starting with "-".
2. No greeting, no lead-in.
3. Be specific: name the command, the setting or the check, not "look at the database".
4. Never use placeholders like table_name.column1. If a name is unknown, describe the fix in general terms.
5. If the conversation is small talk or has no technical question in it, reply with exactly: "${NOTHING_YET}"`,
  compress: `You keep notes for a meeting. Pull the technical facts and decisions out of this piece of transcript and write them as one short bullet starting with "-". If it is only small talk, reply with the single word: nothing`,
  meta: `Compress these meeting notes into the 5 facts that matter most. Keep names, technologies and decisions. Write exactly 5 bullets starting with "-".`,
};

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
    if (!this.recent.length) return "Nothing fresh to go on yet. Waiting for someone to speak.";
    return (await this.llm(PROMPTS.answer, this.prompt(), { maxTokens: 170 })).trim();
  }
}
