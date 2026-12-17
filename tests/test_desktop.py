"""python -m unittest tests/test_desktop.py   (needs numpy, not Whisper, Groq or a sound card)"""
import sys
import threading
import time
import types
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "desktop"))

RATE = 48000
SPEECH = 0.2 * np.sin(np.arange(RATE // 10) / 9)


class FakeSpeaker:
    """Plays `script`, a list of (seconds, loud), as fast as it is asked to."""
    id = name = "fake"

    def __init__(self, script):
        self.blocks = [loud for seconds, loud in script for _ in range(round(seconds * 10))]

    def recorder(self, samplerate):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def record(self, numframes):
        if not self.blocks:
            time.sleep(0.01)
        loud = self.blocks.pop(0) if self.blocks else False
        return np.stack([SPEECH if loud else np.zeros(numframes)] * 2, axis=1).astype(np.float32)


class FakeWhisper:
    def __init__(self, *_, **__):
        pass

    def transcribe(self, audio, **_):
        time.sleep(0.05)
        return [types.SimpleNamespace(text=f" {len(audio) / 16000:.1f}", compression_ratio=1, no_speech_prob=0, avg_logprob=0)], None


def listen(script):
    speaker = FakeSpeaker(script)
    sound = types.ModuleType("soundcard")
    sound.default_speaker = lambda: speaker
    sound.get_microphone = lambda *_, **__: speaker
    whisper = types.ModuleType("faster_whisper")
    whisper.WhisperModel = FakeWhisper
    with mock.patch.dict(sys.modules, soundcard=sound, faster_whisper=whisper):
        sys.modules.pop("transcriber", None)
        import transcriber
    engine, heard = transcriber.Audio_engine(), []
    for target, args in ((engine.start_listening, ()), (engine.transcribe, (heard.append,))):
        threading.Thread(target=target, args=args, daemon=True).start()
    while not engine.is_running or speaker.blocks:
        time.sleep(0.01)
    return engine, heard


class Error(Exception):
    def __init__(self, status, text=""):
        super().__init__(text)
        self.status_code = status


class FakeGroq:
    def __init__(self, answer):
        self.calls = []

        def create(model, messages, temperature, extra_body):
            self.calls.append((model, messages[0]["content"], messages[1]["content"]))
            text = answer(model, messages[0]["content"])
            return types.SimpleNamespace(choices=[types.SimpleNamespace(message=types.SimpleNamespace(content=text))])

        self.chat = types.SimpleNamespace(completions=types.SimpleNamespace(create=create))


def brain_with(answer, **options):
    with mock.patch.dict(sys.modules, groq=types.SimpleNamespace(Groq=lambda api_key: FakeGroq(answer))):
        sys.modules.pop("brain", None)
        import brain
    return brain, brain.CopilotBrain(api_key="k", **options)


class Listening(unittest.TestCase):
    def test_a_question_asked_just_now_is_written_down_first(self):
        engine, heard = listen([(1, False), (2, True)])
        engine.catch_up()
        self.assertEqual(len(heard), 1)
        self.assertGreaterEqual(float(heard[0]), 2)

    def test_sentences_are_cut_at_pauses_and_silence_is_left_out(self):
        engine, heard = listen([(1, False), (5, True), (1, False), (6, True), (20, False)])
        engine.catch_up()
        self.assertEqual(len(heard), 2)
        self.assertLess(sum(map(float, heard)), 13.5)


class Answering(unittest.TestCase):
    def ask(self, brain):
        shown = []
        brain.generate_suggestion(shown.append)
        return shown[-1]

    def test_only_what_came_since_the_last_answer_counts_as_new(self):
        _, b = brain_with(lambda *_: "- a\n- b")
        b.add_context("what is an index?")
        self.ask(b)
        b.add_context("and what is a view?")
        for _ in range(2):
            self.ask(b)
            self.assertIn("BEFORE THAT ---\nwhat is an index?\n\n--- JUST SAID ---\nand what is a view?\n", b.client.calls[-1][2])

    def test_a_busy_model_hands_over_to_the_next(self):
        def answer(model, _):
            if model.endswith("120b"):
                raise Error(429)
            return "- ok\n- ok"
        _, b = brain_with(answer)
        b.add_context("why?")
        self.assertEqual(self.ask(b), "- ok\n- ok")

    def test_when_all_are_busy_it_says_so(self):
        def answer(*_):
            raise Error(429)
        _, b = brain_with(answer)
        b.add_context("why?")
        self.assertIn("free limit", self.ask(b))

    def test_old_lines_become_notes_and_stay_in_the_prompt_until_then(self):
        fail = [True]

        def answer(_, system):
            if system.startswith("You keep notes") and fail[0]:
                raise Error(500)
            return "- uses Postgres 14"
        _, b = brain_with(answer, time_limit_seconds=0.05)
        b.add_context("x" * 1300)
        time.sleep(0.1)
        b.add_context("so?")
        time.sleep(0.1)
        self.assertIn("x" * 1300, b.build_prompt())
        fail[0] = False
        b.add_context("and?")
        time.sleep(0.2)
        self.assertEqual(b.long_term_summary, "- uses Postgres 14")
        self.assertNotIn("x" * 1300, b.build_prompt())

    def test_both_versions_give_the_model_the_same_rules(self):
        brain, _ = brain_with(lambda *_: "")
        web = (ROOT / "web" / "brain.js").read_text(encoding="utf-8").replace("${NOTHING_YET}", "NO_QUESTION")
        for prompt in (brain.ANSWER_PROMPT, brain.NOTES_PROMPT, brain.SHORTEN_PROMPT):
            self.assertIn(prompt.strip(), web)


if __name__ == "__main__":
    unittest.main()
