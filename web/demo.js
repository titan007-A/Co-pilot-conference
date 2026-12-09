// A scripted meeting, so the page can be tried without a key or a microphone.
// The lines and the answers below are written by hand. Everything else (the
// window, the pruning, the memory) is the real engine running on a short clock.

export const LINES = [
  "Okay, let's get started. Quick update on the reporting dashboard first.",
  "The weekly revenue page takes almost nine seconds to load since Monday's release.",
  "That release added the region filter, and it joins orders against the customers table.",
  "Orders is about forty million rows now, on Postgres 14.",
  ["So, question for you: where would you start looking, and is there a fix we can ship today?", "ask"],
  "Makes sense. Let's ship the index today and look at the view next sprint.",
  "Second topic. The mobile team wants the export endpoint to return CSV for up to a year of data.",
  "Right now it builds the whole file in memory and the pod gets killed at around 300 megabytes.",
  ["How should we change that endpoint so it stops falling over?", "ask"],
  "Great. Anything else? No? Then lunch. I heard the new place downstairs is good.",
  ["Yeah, their sandwiches are great.", "ask"],
];

const ANSWERS = [
  [/where would you start/i, "- Run EXPLAIN (ANALYZE, BUFFERS) on the revenue query with the region filter on. A sequential scan on orders after the new join is the likely cause.\n- For today, add a composite index on orders (customer_id, created_at) and check the planner picks it up. Longer term, pre-aggregate weekly revenue into a materialized view."],
  [/falling over/i, "- Stream it: read rows with a server-side cursor in batches and write CSV as they arrive, so memory stays flat whatever the date range.\n- For a full year, run it as a background job that writes to object storage and returns a signed link, with a per-user rate limit."],
];

const FACTS = [
  [/nine seconds/i, "- Weekly revenue page takes about 9 s to load since Monday's release."],
  [/region filter/i, "- That release added a region filter that joins orders with customers."],
  [/forty million/i, "- orders is ~40M rows, on Postgres 14."],
  [/ship the index/i, "- Decision: ship the index on orders today, materialized view next sprint."],
  [/export endpoint/i, "- Mobile team wants CSV export for up to a year of data."],
  [/300 megabytes/i, "- Export builds the file in memory; the pod is killed near 300 MB."],
];

export async function scriptedLlm(system, user) {
  await new Promise((r) => setTimeout(r, 450)); // about what the real call takes
  if (system.startsWith("You are a technical copilot")) {
    const fresh = user.split("SECONDS ---")[1] || "";
    const lastLine = fresh.trim().split("\n").pop() || "";
    for (const [re, text] of ANSWERS) if (re.test(lastLine)) return text;
    return "Monitoring context for technical queries...";
  }
  for (const [re, text] of FACTS) if (re.test(user)) return text;
  return "nothing";
}
