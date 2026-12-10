import collections
import os
import time
import threading
from groq import Groq

# Groq retires models every few months (Llama 3.1 8B went on 16 Aug 2026), and a request for that
# name then fails. So keep a list in order of preference and move on when one is gone.
# https://console.groq.com/docs/deprecations
MODELS = ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]
NOT_CHAT = ("whisper", "tts", "orpheus", "playai", "guard", "compound", "distil")


def _retired(err):
    status = getattr(err, "status_code", None)
    text = str(err).lower()
    return status == 404 or any(w in text for w in ("model_not_found", "decommissioned", "does not exist"))

class CopilotBrain:
    def __init__(self, api_key=None, max_content_chunks=30, time_limit_seconds=120):
        # API and setup
        self.api_key = api_key or os.environ.get("GROQ_API_KEY")
        if not self.api_key:
            raise ValueError("Groq API key not found. Set the GROQ_API_KEY environment variable.")
        self.client = Groq(api_key=self.api_key)
        self.working_model = None
        
        self.time_limit_seconds = time_limit_seconds
        self.context_buffer = collections.deque(maxlen=100) # Fixed: maxlen
        
        # Meta summary
        self.long_term_summary = ""
        self.summary_bullet_count = 0
        self.max_summary_bullets = 10
        self.memory_lock = threading.Lock() # Fixed: Capital L for Lock()
        
        # Any question counts, not only technical ones: GPT-OSS takes "technical questions only"
        # literally and stays quiet on everything else. Same wording as web/brain.js.
        self.system_prompt = """You help someone during a live call: a meeting, an interview, a class or a quiz. You get what was said recently, written down by speech recognition.
Find the most recent question or problem in it, whether it was put to them or asked out loud, and give a short answer they can say straight away.

Rules:
1. Exactly 2 bullet points, each starting with "-". The first gives the answer itself; the second adds the key reason, fact or next step.
2. No greeting, no lead-in, no repeating the question.
3. Any subject counts: technical, general knowledge, studies, business, or about the person. Be specific: name the fact, the number, the command or the setting.
4. Speech recognition gets words wrong. Read past them to the question that was most likely asked.
5. Never use placeholders like table_name.column1. If a name is unknown, answer in general terms.
6. Never make up facts about the meeting, the people or what was decided.
7. Only if there is no real question or problem in it (greetings, thanks, small talk such as lunch, weather or traffic), reply with exactly: "NO_QUESTION"
"""
        
    def add_context(self, text):
        """adding new transcriptions into the memory buffer"""
        if text.strip():
            # Store as a timestamped tuple for the sliding window
            self.context_buffer.append((time.time(), text.strip())) # Fixed: append
    
    def clear_context(self):
        """erases previous buffers (when switching meeting profiles)"""
        self.context_buffer.clear()
        with self.memory_lock:
            self.long_term_summary = ""
            self.summary_bullet_count = 0

    def _complete(self, system, user, max_tokens, temperature):
        """One question to Groq. Tries the model that worked last, then the list, then whatever Groq lists."""
        messages = [{"role": "system", "content": system}, {"role": "user", "content": user}]
        queue = [m for m in [self.working_model, *MODELS] if m]
        tried, asked_groq = set(), False
        while True:
            model = next((m for m in queue if m not in tried), None)
            if model is None:
                if asked_groq:
                    raise RuntimeError("Groq has no chat model this app can use right now.")
                asked_groq = True
                queue = [m.id for m in self.client.models.list().data
                         if getattr(m, "active", True) is not False and not any(w in m.id for w in NOT_CHAT)]
                continue
            tried.add(model)
            extra = {"max_completion_tokens": max_tokens}
            if model.startswith("openai/gpt-oss"):
                # GPT-OSS thinks before it answers. Keep that short and out of the reply; it counts
                # against the token limit, so give it room.
                extra = {"max_completion_tokens": max_tokens + 400, "reasoning_effort": "low", "include_reasoning": False}
            try:
                completion = self.client.chat.completions.create(
                    model=model, messages=messages, temperature=temperature, extra_body=extra)
            except Exception as err:
                if _retired(err):
                    continue
                raise
            self.working_model = model
            return (completion.choices[0].message.content or "").strip()

    def _trigger_meta_summary(self):
        """compacting long term summary into its absolute skeletal form"""
        print("[Memory Alert] Triggering meta summarization of long term summary")
        with self.memory_lock:
            bloated_memory = self.long_term_summary
            
        try:
            condensed_memory = self._complete(
                "You are a database architect. Compress these historical meeting notes into the 5 most critical technical/architectural facts. Retain specific names, technologies, and decisions. Discard outdated or minor details. Format as exactly 5 bullet points using the '-' character.",
                bloated_memory, max_tokens=150, temperature=0.1)
            
            # Safely overwrite the old bloated memory with the new hyper-dense memory
            with self.memory_lock:
                self.long_term_summary = condensed_memory
                # Recalculate the active bullet count
                self.summary_bullet_count = len([line for line in self.long_term_summary.split('\n') if line.strip().startswith('-')])
            
            print("[Memory Alert] Meta-Summarization complete. Context optimized.")

        except Exception as e:
            print(f"[Memory Error] Meta-Summarization failed: {e}")
    
    def _compress_stale_data(self, stale_text_block):
        """Background task: Compresses expired text into a single bullet point."""
        try:
            compressed_fact = self._complete(
                "You are a meeting archivist. Extract the core technical facts, decisions, or architectural details from the provided transcript block. Compress it into a single, concise bullet point starting with '-'. If it's just casual chatter, return nothing.",
                stale_text_block, max_tokens=50, temperature=0.1)
            
            if compressed_fact and "nothing" not in compressed_fact.lower():
                with self.memory_lock:
                    # Append the new bullet point
                    if self.long_term_summary:
                        self.long_term_summary += f"\n{compressed_fact}"
                    else:
                        self.long_term_summary = compressed_fact
                    
                    self.summary_bullet_count += 1
                
                print(f"[Memory Updated]: {compressed_fact}")

                # If we hit the bloat limit, trigger compression sequentially
                if self.summary_bullet_count >= self.max_summary_bullets:
                    self._trigger_meta_summary()

        except Exception as e:
            print(f"[Memory Error] Could not compress data: {e}")

    def _prune_stale_context(self):
        """Sweeps the buffer, removing data older than the time limit and triggering compression."""
        current_time = time.time()
        stale_chunks = []
        
        while self.context_buffer and (current_time - self.context_buffer[0][0]) > self.time_limit_seconds:
            expired_tuple = self.context_buffer.popleft()
            stale_chunks.append(expired_tuple[1])

        if stale_chunks:
            expired_text_block = "\n".join(stale_chunks)
            # Send to background thread so hotkey stays fast
            compression_thread = threading.Thread(
                target=self._compress_stale_data, 
                args=(expired_text_block,), 
                daemon=True
            )
            compression_thread.start()

    def generate_suggestion(self, ui_callback):
        """Combines the long-term summary and fresh context, sends to LLM, and passes result to UI."""
        self._prune_stale_context()

        if len(self.context_buffer) == 0:
            ui_callback("Context buffer is currently empty or data is too old. Waiting for fresh audio...")
            return

        ui_callback("Analyzing historical and immediate context...") 

        # Safely read the long-term memory
        with self.memory_lock:
            current_long_term_memory = self.long_term_summary

        fresh_text_only = [item[1] for item in self.context_buffer]
        fresh_conversation = "\n".join(fresh_text_only)

        # The final prompt must look like
        final_prompt = f"--- MEETING SUMMARY (Older Context) ---\n{current_long_term_memory}\n\n"
        final_prompt += f"--- RECENT CONVERSATION (Last 2 Minutes) ---\n{fresh_conversation}"

        try:
            suggestion = self._complete(
                self.system_prompt,
                final_prompt, max_tokens=150, temperature=0.2)
            ui_callback(suggestion)

        except Exception as e:
            ui_callback(f"[Error] Could not reach AI backend: {e}")