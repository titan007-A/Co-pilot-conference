// The context engine, ported from desktop/brain.py.
//
// Recent speech lives in a sliding window. Anything older is squeezed into short
// notes and kept as long-term memory. When there are more than `maxBullets` notes
// they get squeezed again. The answer prompt is always: notes + whatever is still
// inside the window.

export const NOTHING_YET = "NO_QUESTION";
export const NOTHING_FRESH = "Nothing fresh to go on yet. Waiting for someone to speak.";

export const PROMPTS = {
  // Any question counts, not only technical ones: GPT-OSS takes "technical questions only" literally and
  // stays quiet on everything else, even an obvious general-knowledge question.
  answer: `You help someone during a live call: a meeting, an interview, a class or a quiz. You get what was said, written down by speech recognition. Nobody is labelled.
Answer the last question or problem under "JUST SAID", correctly and in words they can say straight away. The parts above it are there to show what it refers to; questions in them were answered already.

Rules:
1. Exactly 2 bullet points, each starting with "-". The first gives the answer itself; the second adds the key reason, fact or next step. Cover every part of that one question.
2. No greeting, no lead-in, no repeating the question.
3. Any subject counts: technical, general knowledge, studies, business, or about the person. Be specific: name the fact, the number, the command or the setting.
4. Speech recognition gets words wrong. Read past them to the question that was most likely asked.
5. Use what was said in the call when the question is about it. Otherwise answer from what you know.
6. A question about this call, the team or a past decision can only be answered from what is written above. If it is not there, never guess. Example, when no vendor was named: "Which vendor did we pick?"
- Let me check that and come back to you today.
- It should be in the notes of the last meeting.
7. You write as the person on the call, never as an AI. You know nothing about their life or work, so leave square brackets for it. Example: "Tell me about a project you are proud of."
- I built [project], which [what it does and for whom].
- The hardest part was [problem]; I solved it by [what you did], and the result was [number].
8. Never use placeholders like table_name.column1. For a sum, write the calculation before the result: "90 seats x 250 rupees = 22,500 rupees".
9. Only if nothing under "JUST SAID" is a real question or problem (greetings, thanks, small talk such as lunch, weather or traffic), reply with exactly: "${NOTHING_YET}"`,
  compress: `You keep notes for a meeting. Pull the facts, names, numbers and decisions out of this piece of transcript and write them in English as at most 3 short bullets, each starting with "-". If it is only small talk, reply with the single word: nothing`,
  meta: `Shorten these meeting notes to the 12 facts that matter most. Keep names, numbers, technologies and decisions. Write only bullets starting with "-".`,
};

// The lines of an answer, whatever bullets the model used (-, •, *, dashes, 1.), or [] when it
// said there was no question or sent nothing back.
export function answerLines(text) {
  text = String(text || "").trim();
  if (!text || text.includes(NOTHING_YET)) return [];
  return text.split("\n").map((l) => l.replace(/^\s*(?:[-•*–—]|\d+[.)])\s*/, "").replace(/\*\*/g, "").trim()).filter(Boolean);
}

const bulletsIn = (text) => text.split("\n").map((l) => l.trim()).filter((l) => /^[-•*]/.test(l)).map((l) => l.replace(/^[-•*]\s*/, "- "));

export class Brain {
  constructor({ llm, windowSeconds = 120, maxBullets = 24, noteChars = 1200, answerWith = {}, now = () => Date.now() / 1000, onMemory = () => {} }) {
    Object.assign(this, { llm, windowSeconds, maxBullets, noteChars, answerWith, now, onMemory });
    this.recent = []; // [{ at, text }]
    this.leaving = []; // out of the window, not in the notes yet
    this.memory = []; // bullets
    this.asks = 0;
    this.pending = Promise.resolve();
  }

  add(text) {
    text = text.trim();
    if (text) this.recent.push({ at: this.now(), text });
    this.prune();
  }

  clear() {
    this.recent = [];
    this.leaving = [];
    this.memory = [];
    this.onMemory(this.memory);
  }

  // Move expired lines out of the window. They are summarised about a minute of talk at a time,
  // which keeps the number of requests down. The call is not awaited here, so asking for an
  // answer never waits on it.
  prune() {
    const cutoff = this.now() - this.windowSeconds;
    let stale = 0;
    while (this.recent.length && this.recent[0].at < cutoff) {
      this.leaving.push(this.recent.shift().text);
      stale++;
    }
    while (this.leaving.join("\n").length > 8000) this.leaving.shift();
    if (!this.packing && this.leaving.join("\n").length > this.noteChars) {
      this.packing = true;
      this.pending = this.compress().catch(() => {}).finally(() => (this.packing = false));
    }
    return stale;
  }

  async compress() {
    const { leaving } = this, count = leaving.length;
    const reply = (await this.llm(PROMPTS.compress, leaving.join("\n"), { maxTokens: 140 })).trim();
    if (this.leaving !== leaving) return; // cleared meanwhile
    leaving.splice(0, count);
    if (!reply || /^\W*nothing\W*$/i.test(reply)) return;
    const notes = bulletsIn(reply);
    this.memory.push(...(notes.length ? notes : [`- ${reply}`]));
    this.onMemory(this.memory);
    if (this.memory.length < this.maxBullets) return;
    const packed = bulletsIn(await this.llm(PROMPTS.meta, this.memory.join("\n"), { maxTokens: 500 }));
    if (packed.length) this.memory = packed;
    this.onMemory(this.memory);
  }

  // Lines are stamped with the ask they were new for. Asking again with nothing said in between
  // goes back to the same lines.
  prompt() {
    if (this.recent.some((r) => !r.ask)) this.asks++;
    for (const r of this.recent) r.ask ||= this.asks;
    const isNew = (r) => r.ask === this.asks;
    const before = [...this.leaving, ...this.recent.filter((r) => !isNew(r)).map((r) => r.text)];
    const just = this.recent.filter(isNew).map((r) => r.text).join("\n");
    const language = /[\u0900-\u097F]/.test(just) ? "Both bullets must be in Hinglish, Hindi in English letters, like: \"Inner join sirf matching rows deta hai.\"" : "Answer in the language it was asked in.";
    return `--- NOTES FROM EARLIER ---\n${this.memory.join("\n")}\n\n--- BEFORE THAT ---\n${before.join("\n")}\n\n--- JUST SAID ---\n${just}\n\nAnswer the last question under "JUST SAID". If it asks what was decided, agreed or said before and that is not written above, say only that you will check. ${language}`;
  }

  async suggest() {
    this.prune();
    if (!this.recent.length) return NOTHING_FRESH;
    return (await this.llm(PROMPTS.answer, this.prompt(), { maxTokens: 300, ...this.answerWith })).trim();
  }
}
