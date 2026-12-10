# Meeting Copilot

A small assistant that sits next to a call. It listens to what is being said, keeps a rolling memory of the meeting, and when I get asked something I can't answer on the spot, one hotkey gives me two lines I can say out loud.

**Try it in the browser:** https://meeting-copilot-snowy.vercel.app  
Click *Play the sample meeting*. No sign-up, no key, no microphone needed for that.

![The web version halfway through the sample meeting](docs/screenshot.png)

## Why I built it

Everyone gets stuck on a hard question in a meeting now and then, and the good answer usually shows up ten minutes too late. I wanted something that had been listening the whole time and could hand over a starting point in a second or two, without alt-tabbing to type the question into a chat window.

## How it works

```
audio (speakers or a tab)  ->  5 s chunks  ->  Whisper  ->  text
                                                             |
                           last 2 minutes, word for word  <--+
                                      |
               older lines -> one-line notes -> packed to 5 when there are 10
                                      |
        hotkey  ->  notes + last 2 minutes  ->  GPT-OSS 20B  ->  two bullets
```

The interesting part is the memory. Sending the whole transcript on every hotkey press gets slow and expensive after twenty minutes, and sending only the last few lines loses things like "we are on Postgres 14" that were said at the start. So:

- the last 120 seconds stay as they were spoken,
- anything older is summarised into a single bullet in the background, so the hotkey never waits for it,
- when ten bullets pile up they are compressed again into five.

The prompt that produces the answer always has the same two parts: the notes, then the last two minutes. If nothing in there looks like a question, the model is told to stay quiet instead of making something up.

## Two versions

| | `desktop/` | `web/` |
|---|---|---|
| Runs as | Python app, small always-on-top window | Static page, nothing to install |
| Hears | Whatever the speakers play (loopback, so Zoom/Meet/Teams all work) | A browser tab you share, or the microphone |
| Speech to text | `faster-whisper` on your own GPU, falls back to CPU | Whisper through Groq |
| Answers | GPT-OSS 20B through Groq | GPT-OSS 20B through Groq |
| Hotkey | `Ctrl+Alt+Space`, works from any window | `Ctrl+Space`, while the page is focused |

I wrote the desktop one first. The web one came later so people could try it without cloning anything; its memory logic (`web/brain.js`) is a straight port of `desktop/brain.py`.

## Run the desktop app

Written and used on Windows with an NVIDIA card; I have not tried it on macOS. It needs a [Groq API key](https://console.groq.com/keys) (the free tier is enough).

Groq retires models every few months; Llama 3.1 8B, which this used first, was shut down on 16 Aug 2026. Both versions now keep a short list of models, skip one that is gone, and as a last resort ask Groq which chat models the key can use.

```bash
git clone https://github.com/titan007-A/Co-pilot-conference.git
cd Co-pilot-conference/desktop
pip install -r requirements.txt
echo GROQ_API_KEY=gsk_your_key > .env
python main.py
```

Pick a vocabulary, press **Start Engine Pipeline**, join your call. Press `Ctrl+Alt+Space` when you need help. When you close the window, the transcript and the final notes are saved to a `meeting_trackings_*.txt` file next to the script.

The global hotkey uses the `keyboard` package, which needs administrator rights on some Windows setups and root on Linux.

## Run the web version locally

```bash
cd web
python -m http.server 8000     # any static server works
```

There is no build step and no backend. The Groq key you paste is kept in the browser's local storage and sent only to `api.groq.com`. The key window has a **Get a free key** button that opens Groq's keys page, and Save checks the key with Groq before keeping it.

```bash
npm test                        # memory logic and the Groq model fallback, plain node:test
```

## Things I know are not great yet

- Whisper works on fixed 5-second pieces, so a sentence that crosses a boundary can come out split in two. Proper voice-activity chunking would fix it.
- Nobody is labelled. The transcript does not know who is speaking, so the model has to guess which question was meant for me.
- English only for now.
- The browser version can only hear a tab that is shared with "Also share tab audio" ticked, and that option exists in Chrome and Edge, not Firefox or Safari.
- The sample meeting on the site is scripted: the lines and the two answers are written by hand so it works without a key. The window, pruning and notes you see during it are the real code running on a shortened 20-second window.

## A note on using it

Tell the people on the call if you are transcribing them; in many places you have to. And it is a prompt for your own thinking, not a replacement for knowing the thing.

Built by [Siddhant Shukla](https://github.com/titan007-A).
