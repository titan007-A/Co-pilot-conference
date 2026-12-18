import { Brain, NOTHING_YET, NOTHING_FRESH, answerLines } from "./brain.js";
import { MODELS, chat, transcribe, checkKey } from "./groq.js";
import { openTab, openMic, listen } from "./audio.js";
import { SpeechQueue, wav } from "./pieces.js";
import { LINES, scriptedLlm } from "./demo.js";

const $ = (id) => document.getElementById(id);

// Handed to Whisper as a hint, so it spells the jargon of the meeting right. It follows a sentence better than a list.
const PROFILES = {
  Engineering: "A call about an API, latency, Postgres, Redis, SQL, Docker, Kubernetes, PyTorch, caching, queues and deploys.",
  Student: "A talk about B.Tech, Computer Science, the semester, an assignment, an internship, the viva and the project report.",
  Business: "A meeting about KPIs, Q3, ROI, the sprint, deliverables, action items, the roadmap and stakeholders.",
};

const LANGUAGES = { "Any language": "", English: "en", "Hindi / Hinglish": "hi" };

let brain, stopListening, catchUp, asking = false, started = 0, demoRun = 0, ticks = 0;
const live = () => document.body.classList.contains("running");

// ---------- small view helpers ----------
function toast(text) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), 5000);
}

function setState(text, on) {
  $("state").textContent = text;
  $("dot").classList.toggle("live", !!on);
}

function clock() {
  const s = Math.floor((Date.now() - started) / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function heard(text, cls = "") {
  const list = $("heard");
  list.querySelector(".empty")?.remove();
  const li = document.createElement("li");
  li.className = cls;
  if (cls === "note") li.textContent = text;
  else {
    li.dataset.at = brain.now();
    li.innerHTML = `<time>${clock()}</time><span></span>`;
    li.lastChild.textContent = text;
  }
  list.append(li);
  list.scrollTop = list.scrollHeight;
}

function showAnswer(text, ms) {
  const box = $("answer");
  box.className = "say";
  box.textContent = "";
  const lines = answerLines(text);
  if (!lines.length || !ms || text === NOTHING_FRESH) {
    // No answer to show: the model found no question, sent nothing, or this is a message (error, waiting).
    box.classList.add("quiet");
    box.textContent = !String(text || "").trim() ? "The AI sent back an empty answer. Press Ask again."
      : text.includes(NOTHING_YET) ? "No question in the last stretch of conversation. Still listening." : text;
  } else {
    for (const line of lines) {
      const p = document.createElement("p");
      p.textContent = line;
      box.append(p);
    }
  }
  $("took").textContent = ms ? `${(ms / 1000).toFixed(1)} s` : "";
  const card = box.closest(".answer");
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 900);
}

function showMemory(notes) {
  const list = $("memory");
  list.textContent = "";
  for (const n of notes) {
    const li = document.createElement("li");
    li.textContent = n.replace(/^-\s*/, "");
    list.append(li);
  }
}

// Grey out lines that have left the window, and keep the counters honest.
setInterval(() => {
  if (!brain) return;
  if (live() && (brain.windowSeconds < 60 || ++ticks % 15 === 0)) brain.prune();
  const cutoff = brain.now() - brain.windowSeconds;
  for (const li of $("heard").children) if (li.dataset.at && +li.dataset.at < cutoff) li.classList.add("old");
  $("counts").textContent = `${brain.recent.length} lines in window · ${brain.memory.length} notes`;
}, 1000);

// ---------- the session ----------
function begin(label, options) {
  brain = new Brain({ ...options, onMemory: showMemory });
  started = Date.now();
  $("heard").innerHTML = "";
  showMemory([]);
  $("answer").className = "say empty";
  $("answer").textContent = "Your answer shows up here.";
  $("took").textContent = "";
  document.body.classList.add("running");
  $("ask").disabled = false;
  $("stop").hidden = false;
  setState(label, true);
}

function end() {
  demoRun++;
  stopListening?.();
  stopListening = catchUp = null;
  $("pending").textContent = "";
  document.body.classList.remove("running");
  $("ask").disabled = true;
  $("stop").hidden = true;
  $("level").style.width = 0;
  setState("idle", false);
}

async function ask() {
  if (!brain || asking || $("ask").disabled) return;
  asking = true;
  const t0 = performance.now();
  $("answer").className = "say quiet";
  try {
    if (catchUp) {
      $("answer").textContent = "Writing down the last few seconds…";
      await catchUp();
    }
    $("answer").textContent = "Thinking…";
    showAnswer(await brain.suggest(), performance.now() - t0);
  } catch (e) {
    showAnswer(e.message);
  }
  asking = false;
}

async function playDemo() {
  end();
  const run = demoRun;
  begin("sample meeting", { llm: scriptedLlm, windowSeconds: 20, noteChars: 0 }); // a 20-second window, so the memory fills while you watch
  heard("Sample meeting: scripted lines and hand-written answers. The window is 20 s here instead of 120 s.", "note");
  for (const line of LINES) {
    const [text, wantsAnswer] = Array.isArray(line) ? line : [line];
    await new Promise((r) => setTimeout(r, 2600 + text.length * 22));
    if (run !== demoRun) return;
    brain.add(text);
    heard(text);
    if (wantsAnswer) {
      await new Promise((r) => setTimeout(r, 900));
      if (run !== demoRun) return;
      heard("Ctrl + Space", "note");
      await ask();
    }
  }
  if (run === demoRun) setState("sample finished", false);
}

async function goLive(open, label) {
  const key = localStorage.getItem("groq_key");
  if (!key) return openKey(() => goLive(open, label));
  let stream;
  try {
    stream = await open();
  } catch (e) {
    return toast(e.name === "NotAllowedError" ? "Permission was not given." : e.message);
  }
  end();
  begin(label, { llm: chat(key), answerWith: { models: MODELS.answer, effort: "medium" } });
  let ears, lastProblem = "";
  const queue = new SpeechQueue({
    most: 16000 * 600,
    send: (samples) => transcribe(key, wav(samples, ears.rate), { hint: PROFILES[$("profile").value], language: LANGUAGES[$("spoken").value] }),
    onText: (text) => { brain.add(text); heard(text); lastProblem = ""; },
    onError: (e) => {
      // A failed connection is worth another try. A refused key is not.
      if (e instanceof TypeError) e = Object.assign(e, { wait: 3, message: "Groq cannot be reached. Trying again." });
      const text = e.wait > 3 ? `${e.message} What is said meanwhile is kept and written down then.` : e.message;
      if (text.replace(/\d+/g, "") !== lastProblem) heard(text, "note");
      lastProblem = text.replace(/\d+/g, "");
    },
  });
  const mine = demoRun;
  try {
    ears = await listen(stream, {
      onPiece: (samples) => queue.add(samples),
      onLevel: (rms, voiced) => {
        $("level").style.width = `${Math.min(100, rms * 600)}%`;
        $("pending").textContent = voiced >= 1 ? `${Math.round(voiced)} s heard. Written down at the next pause, or when you press Ask.` : "";
      },
      onEnd: () => mine === demoRun && live() && end(),
    });
  } catch (e) {
    stream.getTracks().forEach((t) => t.stop());
    end();
    return toast(e.message);
  }
  stopListening = () => { queue.close(); ears.stop(); };
  catchUp = () => {
    ears.flush();
    return Promise.race([queue.settled(), new Promise((r) => setTimeout(r, 8000))]);
  };
}

// ---------- key dialog ----------
let afterKey = null;
function keyError(text) { $("keyErr").textContent = text; $("keyErr").hidden = !text; }
function openKey(then = null) {
  afterKey = then;
  $("keyBox").returnValue = "";          // so closing with Esc never counts as the last Save
  $("key").value = localStorage.getItem("groq_key") || "";
  keyError("");
  $("keyBox").showModal();
}
// Save asks Groq first, so a wrong or half-copied key is caught here and not in the middle of a call.
$("keyBox").querySelector("form").addEventListener("submit", async (e) => {
  if (e.submitter?.value !== "save") return;
  e.preventDefault();
  const key = $("key").value.trim();
  if (!key) return keyError("Paste your key first.");
  $("save").disabled = true; $("save").textContent = "Checking…";
  const ok = await checkKey(key);
  $("save").disabled = false; $("save").textContent = "Save";
  if (ok === false) return keyError(key.startsWith("gsk_") ? "Groq did not accept this key. Copy it again from the keys page." : "Groq did not accept this. A Groq key starts with gsk_.");
  $("keyBox").close("save");
  if (ok === null) toast("Saved. Groq could not be reached to check the key.");
});
$("keyBox").addEventListener("close", () => {
  const how = $("keyBox").returnValue;
  if (how === "forget") localStorage.removeItem("groq_key");
  if (how === "save" && $("key").value.trim()) {
    localStorage.setItem("groq_key", $("key").value.trim());
    afterKey?.();
  }
  afterKey = null;
});

// ---------- wiring ----------
for (const name of Object.keys(PROFILES)) $("profile").add(new Option(name));
for (const name of Object.keys(LANGUAGES)) $("spoken").add(new Option(name));
$("spoken").value = localStorage.getItem("spoken") || "Any language";
$("spoken").addEventListener("change", () => localStorage.setItem("spoken", $("spoken").value));
$("profile").addEventListener("change", () => {
  if (!brain || !live()) return;
  brain.clear();
  heard(`Vocabulary switched to ${$("profile").value}. Memory cleared.`, "note");
});
$("demo").addEventListener("click", playDemo);
$("tab").addEventListener("click", () => goLive(openTab, "listening to tab"));
$("mic").addEventListener("click", () => goLive(openMic, "listening to mic"));
$("ask").addEventListener("click", ask);
$("stop").addEventListener("click", end);
$("keyBtn").addEventListener("click", () => openKey());
addEventListener("keydown", (e) => {
  if (e.ctrlKey && e.code === "Space") { e.preventDefault(); ask(); }
});
if (!navigator.mediaDevices?.getDisplayMedia) $("tab").disabled = true;
