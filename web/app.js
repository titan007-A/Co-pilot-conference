import { Brain, NOTHING_YET, NOTHING_FRESH, answerLines } from "./brain.js";
import { chat, transcribe, checkKey } from "./groq.js";
import { openTab, openMic, listen } from "./audio.js";
import { LINES, scriptedLlm } from "./demo.js";

const $ = (id) => document.getElementById(id);

// Words handed to Whisper as a hint, so it spells the jargon of the meeting right.
const PROFILES = {
  Engineering: "API, latency, Postgres, Kubernetes, PyTorch, YOLO, SQL, Docker, cache, queue, deploy.",
  Student: "B.Tech, Computer Science, semester, assignment, internship, professor, viva, project report.",
  Business: "KPIs, Q3, ROI, sprint, deliverables, action items, roadmap, stakeholders.",
};

let brain, stopListening, started = 0, demoRun = 0, ticks = 0;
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
  // Live, expired lines are batched (one summary call per 15 s at most) to stay inside Groq's free limits.
  if (live() && (brain.windowSeconds < 60 || ++ticks % 15 === 0)) {
    brain.prune();
  }
  const cutoff = brain.now() - brain.windowSeconds;
  for (const li of $("heard").children) if (li.dataset.at && +li.dataset.at < cutoff) li.classList.add("old");
  $("counts").textContent = `${brain.recent.length} lines in window · ${brain.memory.length} notes`;
}, 1000);

// ---------- the session ----------
function begin(label, llm, windowSeconds) {
  brain = new Brain({ llm, windowSeconds, onMemory: showMemory });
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
  stopListening = null;
  document.body.classList.remove("running");
  $("ask").disabled = true;
  $("stop").hidden = true;
  $("level").style.width = 0;
  setState("idle", false);
}

async function ask() {
  if (!brain || $("ask").disabled) return;
  const t0 = performance.now();
  $("answer").className = "say quiet";
  $("answer").textContent = "Thinking…";
  try {
    showAnswer(await brain.suggest(), performance.now() - t0);
  } catch (e) {
    showAnswer(e.message);
  }
}

async function playDemo() {
  end();
  const run = demoRun;
  begin("sample meeting", scriptedLlm, 20); // a 20-second window, so the memory fills while you watch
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
  begin(label, chat(key), 120);
  let queue = Promise.resolve();
  stopListening = listen(stream, {
    onLevel: (rms) => ($("level").style.width = `${Math.min(100, rms * 600)}%`),
    onEnd: () => live() && end(),
    // One request at a time, so lines land in the order they were spoken.
    onChunk: (blob) => (queue = queue.then(async () => {
      try {
        const text = await transcribe(key, blob, PROFILES[$("profile").value]);
        if (text && live()) { brain.add(text); heard(text); }
      } catch (e) { toast(e.message); }
    })),
  });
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
