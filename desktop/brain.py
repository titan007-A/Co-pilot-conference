import collections
import os
import re
import time
import threading
from groq import Groq

# Groq retires models every few months (Llama 3.1 8B went on 16 Aug 2026), and a request for that
# name then fails. So keep a list in order of preference and move on when one is gone.
# https://console.groq.com/docs/deprecations
#
# The free plan allows 100 requests a day for each model. Notes stay on the small one, so they
# never use up what the answers need.
ANSWER_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"]
NOTES_MODELS = ["openai/gpt-oss-20b"]
NOT_CHAT = ("whisper", "tts", "orpheus", "playai", "guard", "compound", "distil")


def _retired(err):
    status = getattr(err, "status_code", None)
    text = str(err).lower()
    return status == 404 or any(w in text for w in ("model_not_found", "decommissioned", "does not exist"))


def _busy(err):
    return getattr(err, "status_code", None) == 429


# Same wording as web/brain.js.
ANSWER_PROMPT = """You help someone during a live call: a meeting, an interview, a class or a quiz. You get what was said, written down by speech recognition. Nobody is labelled.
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
9. Only if nothing under "JUST SAID" is a real question or problem (greetings, thanks, small talk such as lunch, weather or traffic), reply with exactly: "NO_QUESTION"
"""
NOTES_PROMPT = """You keep notes for a meeting. Pull the facts, names, numbers and decisions out of this piece of transcript and write them in English as at most 3 short bullets, each starting with "-". If it is only small talk, reply with the single word: nothing"""
SHORTEN_PROMPT = """Shorten these meeting notes to the 12 facts that matter most. Keep names, numbers, technologies and decisions. Write only bullets starting with "-"."""


def _bullets(text):
    return [line.strip() for line in text.split("\n") if line.strip().startswith("-")]


class CopilotBrain:
    def __init__(self, api_key=None, max_content_chunks=30, time_limit_seconds=120):
        # API and setup
        self.api_key = api_key or os.environ.get("GROQ_API_KEY")
        if not self.api_key:
            raise ValueError("Groq API key not found. Set the GROQ_API_KEY environment variable.")
        self.client = Groq(api_key=self.api_key)

        self.time_limit_seconds = time_limit_seconds
        self.context_buffer = collections.deque(maxlen=100)  # [time, text, number of the ask it was new for]
        self.asks = 0

        self.leaving = []  # out of the window, not in the notes yet
        self.long_term_summary = ""
        self.max_summary_bullets = 24
        self.summarizing = False
        self.memory_lock = threading.Lock()

    def add_context(self, text):
        """adding new transcriptions into the memory buffer"""
        if text.strip():
            self.context_buffer.append([time.time(), text.strip(), 0])
            self._prune_stale_context()
    
    def clear_context(self):
        """erases previous buffers (when switching meeting profiles)"""
        self.context_buffer.clear()
        with self.memory_lock:
            self.leaving = []
            self.long_term_summary = ""

    def _complete(self, models, system, user, max_tokens, temperature, effort="low"):
        """One question to Groq. Tries the models in order, then whatever Groq lists."""
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        queue, tried, asked_groq, busy = list(models), set(), False, None
        while True:
            model = next((m for m in queue if m not in tried), None)
            if model is None:
                if busy:
                    raise busy
                if asked_groq:
                    raise RuntimeError("Groq has no chat model this app can use right now.")
                asked_groq = True
                queue = [m.id for m in self.client.models.list().data
                         if getattr(m, "active", True) is not False and not any(w in m.id for w in NOT_CHAT)]
                continue
            tried.add(model)
            extra = {"max_completion_tokens": max_tokens}
            if model.startswith("openai/gpt-oss"):
                # GPT-OSS thinks before it answers. Keep that out of the reply; it counts against
                # the token limit, so give it room.
                room = 400 if effort == "low" else 900
                extra = {"max_completion_tokens": max_tokens + room, "reasoning_effort": effort, "include_reasoning": False}
            try:
                completion = self.client.chat.completions.create(
                    model=model, messages=messages, temperature=temperature, extra_body=extra)
            except Exception as err:
                if _busy(err):
                    busy = err
                    continue
                if _retired(err):
                    continue
                raise
            return (completion.choices[0].message.content or "").strip()

    def _summarize(self, count):
        """Background task: turns the lines that left the window into notes."""
        leaving = self.leaving
        try:
            reply = self._complete(NOTES_MODELS, NOTES_PROMPT, "\n".join(leaving[:count]), max_tokens=140, temperature=0.1)
            notes = _bullets(reply)
            with self.memory_lock:
                if self.leaving is not leaving:
                    return  # cleared meanwhile
                del leaving[:count]
                self.long_term_summary = "\n".join(_bullets(self.long_term_summary) + notes)
                everything = self.long_term_summary
            if len(_bullets(everything)) >= self.max_summary_bullets:
                packed = _bullets(self._complete(NOTES_MODELS, SHORTEN_PROMPT, everything, max_tokens=500, temperature=0.1))
                if packed:
                    with self.memory_lock:
                        self.long_term_summary = "\n".join(packed)
        except Exception as e:
            # The lines are still in self.leaving, so they stay in the prompt and are tried again later.
            print(f"[Memory Error] Could not write notes: {e}")
        finally:
            self.summarizing = False

    def _prune_stale_context(self):
        """Moves lines out of the window, and has them summarized about a minute of talk at a time."""
        cutoff = time.time() - self.time_limit_seconds
        with self.memory_lock:
            while self.context_buffer and self.context_buffer[0][0] < cutoff:
                self.leaving.append(self.context_buffer.popleft()[1])
            waiting, count = sum(len(t) for t in self.leaving), len(self.leaving)
        if waiting > 1200 and not self.summarizing:
            self.summarizing = True
            threading.Thread(target=self._summarize, args=(count,), daemon=True).start()

    def build_prompt(self):
        """Notes, then what led up to the question, then what was said since the last ask."""
        lines = list(self.context_buffer)
        if any(not line[2] for line in lines):
            self.asks += 1
        for line in lines:
            line[2] = line[2] or self.asks
        with self.memory_lock:
            before = self.leaving + [text for _, text, ask in lines if ask != self.asks]
            notes = self.long_term_summary
        just = "\n".join(text for _, text, ask in lines if ask == self.asks)
        language = "Answer in the language it was asked in."
        if re.search("[\u0900-\u097f]", just):
            language = 'Both bullets must be in Hinglish, Hindi in English letters, like: "Inner join sirf matching rows deta hai."'
        return (f"--- NOTES FROM EARLIER ---\n{notes}\n\n--- BEFORE THAT ---\n" + "\n".join(before)
                + f"\n\n--- JUST SAID ---\n{just}\n\n"
                'Answer the last question under "JUST SAID". If it asks what was decided, agreed or said before and that '
                f"is not written above, say only that you will check. {language}")

    def generate_suggestion(self, ui_callback):
        """Sends the notes and the recent conversation to the model and passes the answer to the UI."""
        self._prune_stale_context()
        if not self.context_buffer:
            ui_callback("Nothing fresh to go on yet. Waiting for someone to speak.")
            return
        ui_callback("Thinking...")
        try:
            ui_callback(self._complete(ANSWER_MODELS, ANSWER_PROMPT, self.build_prompt(), max_tokens=300, temperature=0.2, effort="medium"))
        except Exception as e:
            if _busy(e):
                ui_callback("Groq's free limit is used up for now. Try again in a little while.")
            else:
                ui_callback(f"[Error] Could not reach AI backend: {e}")
