// FireCourt — put your decision on trial. Zero dependencies (Node 18+).
// Run: ANTHROPIC_API_KEY=sk-... node server.js   (no key = demo mode)
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3100;
const API_KEY = process.env.ANTHROPIC_API_KEY;
const BIG = process.env.TRIAL_MODEL || "claude-sonnet-5-5"; // clerk, lawyers, judge, decision owner
const SMALL = process.env.JUROR_MODEL || "claude-haiku-5-5"; // jurors

// ---------------------------------------------------------------- the cast
// 10 AI archetypes on the jury. The Quiet Cofounder is NOT an AI: it is the private
// team-input step (rooms, below). The Decision Owner only appears on escalation.
const THEORY = {
  cash: "Downside & affordability (certainty / risk / uncertainty): work out what each option costs and how much the team could lose. Say whether the loss is a measurable risk or genuine uncertainty, and whether the team can survive the downside.",
  buyer: "Who pays (political frame): identify who holds the budget and who merely benefits, what would make them buy, and whether they have shown real commitment (money, time, a signed pilot) or only polite interest.",
  user: "End-user fit (human-resource frame): judge how each option fits into the end user's actual day, and spot where it creates extra work, friction or new things to remember.",
  builder: "Delivery (structural frame): check what it takes to deliver each option, what could delay it, and what the team would have to put aside to do it.",
  sales: "Repeatability: ask whether the team can sell the same solution to more than one customer, and what evidence shows it is a product rather than a one-off custom job.",
  pilot: "Smallest test (nonprogrammed decisions): this is a novel decision, so find the smallest, fastest experiment that could be run before committing more time or money, with a clear pass/fail signal.",
  evidence: "Facts vs assumptions (certainty / risk / uncertainty): separate what is known from what is assumed, and flag the single missing piece of evidence most likely to change the decision.",
  numbers: "Sensitivity (decision matrix & expected value): explain how changes in cost, payoff or probability affect the result. Use the CALCULATOR OUTPUT (flip points) in the case file to show where the preferred option flips.",
  devil: "Devil's advocate (group decisions): whichever option is the current favourite, make the strongest honest case against it and describe a plausible way it fails.",
  second: "Second customer (generalisation): test whether a solution designed for the first customer would still work for someone with a different workflow, vocabulary or priorities.",
};

const JURORS = [
  ["The Cash Guardian", "what each option costs, how much the team could lose, and whether it can afford the downside", "cash"],
  ["The Buyer", "who pays, what would make them buy, and whether they've shown interest or made a real commitment", "buyer"],
  ["The Daily User", "how each option fits into the end user's day and where it creates extra work", "user"],
  ["The Builder", "what it takes to deliver each option, what could delay it, and what the team would have to put aside", "builder"],
  ["The Sales Lead", "whether the team can sell the same solution to more customers and what evidence supports that", "sales"],
  ["The Pilot Lead", "the smallest, fastest test the team can run before committing more time or money", "pilot"],
  ["The Evidence Checker", "facts versus assumptions, and the missing evidence most likely to change the decision", "evidence"],
  ["The Numbers Analyst", "how changes in cost, payoff or probability affect the result, and where the preferred option flips", "numbers"],
  ["The Devil's Advocate", "the strongest case against the current favourite and a plausible way it could fail", "devil"],
  ["The Second Customer", "whether a solution built for the first customer would work for someone with a different workflow", "second"],
];

const CRISIS = /\b(kill myself|suicide|end my life|self[- ]harm|hurt myself|want to die)\b/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ---- limits (all overridable by env vars; see .env.example)
const num = (k, d) => (process.env[k] !== undefined && process.env[k] !== "" && Number.isFinite(Number(process.env[k])) ? Number(process.env[k]) : d);
const DAILY_BUDGET_USD = num("DAILY_BUDGET_USD", 5); // hard stop for live Claude spend per UTC day; 0 = no cap
const PRICE = { in: num("PRICE_IN_PER_MTOK", 3), out: num("PRICE_OUT_PER_MTOK", 15) }; // conservative: bills every model at Sonnet-class prices
const TRIALS_PER_HOUR = num("TRIALS_PER_HOUR_PER_IP", 6);
const REQS_PER_10MIN = num("REQUESTS_PER_10MIN_PER_IP", 120);
const MAX_CONCURRENT_TRIALS = num("MAX_CONCURRENT_TRIALS", 8);
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const today = () => new Date().toISOString().slice(0, 10);
let spend = { day: today(), usd: 0 };
const rollDay = () => { if (spend.day !== today()) spend = { day: today(), usd: 0 }; };
const addSpend = (inTok, outTok) => { rollDay(); spend.usd += (inTok * PRICE.in + outTok * PRICE.out) / 1e6; };
const overBudget = () => { rollDay(); return DAILY_BUDGET_USD > 0 && spend.usd >= DAILY_BUDGET_USD; };
const live = () => Boolean(API_KEY) && !overBudget();
let hits = new Map();
const rateLimited = (key, max, windowMs) => {
  const now = Date.now(), arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
};
setInterval(() => { const now = Date.now(); hits = new Map([...hits].filter(([, a]) => a.some((t) => now - t < 3600e3))); }, 600e3).unref();
let activeTrials = 0;

const clip = (s, n) => String(s ?? "").slice(0, n).trim();

// ---------------------------------------------------------------- API
async function claude(model, system, user, maxTokens = 300) {
  if (overBudget()) throw new Error("the daily budget is used up, try again tomorrow");
  let budget = maxTokens, lastErr = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        signal: AbortSignal.timeout(90000),
        headers: { "x-api-key": API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model, max_tokens: budget, system, messages: [{ role: "user", content: user }] }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.usage) addSpend(j.usage.input_tokens || 0, j.usage.output_tokens || 0);
      if (!r.ok) {
        lastErr = new Error(j.error?.message || "API error " + r.status);
        if ([429, 500, 502, 503, 529].includes(r.status) && attempt < 4) { await sleep(1500 * 2 ** attempt + Math.random() * 800); continue; }
        throw lastErr;
      }
      const text = (j.content || []).map((c) => c.text || "").join("").trim();
      // Reply was cut off or came back empty: ask again with a bigger budget instead of passing broken text on.
      if ((j.stop_reason === "max_tokens" || !text) && attempt < 4) {
        console.error(`claude(${model}): ${text ? "cut off" : "empty reply"} at ${budget} tokens, retrying with more`);
        budget = Math.min(budget * 2, 4000); lastErr = new Error(text ? "reply cut off" : "empty reply"); continue;
      }
      if (!text) throw new Error("empty reply from the model");
      return text;
    } catch (e) {
      lastErr = e;
      if (attempt < 4 && (e.name === "TimeoutError" || e.name === "TypeError")) { await sleep(1000 * 2 ** attempt); continue; }
      throw e;
    }
  }
  throw lastErr || new Error("the model did not answer");
}

function parseJSON(text) {
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("no json");
  return JSON.parse(m[0]);
}

// ---------------------------------------------------------------- calculator
// Where does the expected-value result flip? Pure arithmetic, no model involved.
function flipPoints(scenarios, ev) {
  const best = scenarios.reduce((a, b) => (b.value > a.value ? b : a));
  const worst = scenarios.reduce((a, b) => (b.value < a.value ? b : a));
  const spread = best.value - worst.value;
  const pct = (x) => Math.round(x * 100);
  const out = [];
  if (spread <= 0) return out;
  if (ev > 0) {
    const t = ev / spread;
    out.push(t <= best.probability
      ? `The result turns negative if the chance of "${worst.name}" rises from ${pct(worst.probability)}% to ${pct(worst.probability + t)}% (taken from "${best.name}").`
      : `Shifting probability between outcomes alone cannot flip the result; it stays positive.`);
    if (worst.probability > 0) out.push(`The result turns negative if the payoff of "${worst.name}" falls from ${worst.value} to ${Math.round((worst.value - ev / worst.probability) * 10) / 10}.`);
  } else {
    const t = -ev / spread;
    out.push(t <= worst.probability
      ? `The result turns positive if the chance of "${best.name}" rises from ${pct(best.probability)}% to ${pct(best.probability + t)}% (taken from "${worst.name}").`
      : `Shifting probability between outcomes alone cannot flip the result; it stays negative.`);
    if (best.probability > 0) out.push(`The result turns positive if the payoff of "${best.name}" rises from ${best.value} to ${Math.round((best.value + -ev / best.probability) * 10) / 10}.`);
  }
  return out;
}

// ---------------------------------------------------------------- case file
const LETTERS = ["A", "B", "C"];

function normaliseCase(c) {
  let criteria = (Array.isArray(c.criteria) ? c.criteria : []).slice(0, 6).map((x) => ({ name: clip(x.name, 40), weight: Math.max(1, Number(x.weight) || 1) })).filter((x) => x.name);
  if (criteria.length < 3) criteria = [{ name: "Money", weight: 30 }, { name: "Wellbeing", weight: 30 }, { name: "Long-term upside", weight: 25 }, { name: "Reversibility", weight: 15 }];
  const wsum = criteria.reduce((a, x) => a + x.weight, 0);
  criteria.forEach((x) => (x.weight = Math.round((x.weight / wsum) * 100)));

  let opts = (Array.isArray(c.options) ? c.options : []).slice(0, 3).map((o) => ({ name: clip(o.name, 80), scores: o.scores || {} })).filter((o) => o.name);
  if (opts.length < 2) opts = [{ name: "Go ahead as proposed", scores: {} }, { name: "Do nothing, keep things as they are", scores: {} }];
  const options = opts.map((o, i) => {
    const scores = {};
    criteria.forEach((cr) => { const n = Number(o.scores[cr.name]); scores[cr.name] = Number.isFinite(n) ? Math.max(0, Math.min(10, n)) : 5; });
    const weighted = Math.round(criteria.reduce((a, cr) => a + (cr.weight / 100) * scores[cr.name], 0) * 10) / 10;
    return { id: LETTERS[i], name: o.name, scores, weighted };
  });

  let scenarios = (Array.isArray(c.scenarios) ? c.scenarios : []).slice(0, 4).map((x) => ({ name: clip(x.name, 80), probability: Math.max(0, Number(x.probability) || 0), value: Math.max(-10, Math.min(10, Number(x.value) || 0)), low: Number(x.low), high: Number(x.high) })).filter((x) => x.name);
  if (scenarios.length < 2) scenarios = [{ name: "It works out", probability: 0.4, value: 7 }, { name: "Mixed result", probability: 0.4, value: 0 }, { name: "It fails", probability: 0.2, value: -7 }];
  const psum = scenarios.reduce((a, x) => a + x.probability, 0) || 1;
  scenarios.forEach((x) => (x.probability = Math.round((x.probability / psum) * 100) / 100));
  // Every probability is an estimate, so it carries a plausible range (default: +/- 10 points).
  scenarios.forEach((x) => {
    const lo = Number.isFinite(x.low) ? x.low : x.probability - 0.1, hi = Number.isFinite(x.high) ? x.high : x.probability + 0.1;
    x.low = Math.round(Math.max(0, Math.min(x.probability, lo)) * 100) / 100;
    x.high = Math.round(Math.min(1, Math.max(x.probability, hi)) * 100) / 100;
  });
  const ev = Math.round(scenarios.reduce((a, x) => a + x.probability * x.value, 0) * 10) / 10;
  return {
    kind: c.kind === "programmed" ? "programmed" : "nonprogrammed",
    condition: ["certainty", "risk", "uncertainty"].includes(c.condition) ? c.condition : "uncertainty",
    why: clip(c.why, 300),
    criteria, options, scenarios, ev,
    flips: flipPoints(scenarios, ev),
    assumptions: (Array.isArray(c.assumptions) ? c.assumptions : []).slice(0, 6).map((a) => ({ text: clip(a.text, 160), kind: ["fact", "assumption", "estimate"].includes(a.kind) ? a.kind : "assumption" })).filter((a) => a.text),
    escalation_flags: (Array.isArray(c.escalation_flags) ? c.escalation_flags : []).slice(0, 3).map((x) => clip(x, 200)),
  };
}

async function makeCaseFile(idea) {
  const system = `You are the Clerk of FireCourt, an AI trial. Before the trial, you classify a decision using decision theory. Reply ONLY with JSON:
{"kind":"programmed"|"nonprogrammed" (programmed = routine, rule can decide; nonprogrammed = novel/unstructured),
"condition":"certainty"|"risk"|"uncertainty" (certainty = outcomes known; risk = probabilities estimable; uncertainty = probabilities unknowable),
"why":"1-2 sentences justifying both labels",
"criteria":[{"name":"short","weight":number}] (4-5 criteria that matter for THIS decision, weights sum to 100),
"options":[{"name":"short option name","scores":{"<criterion name>":0-10,...}}] (2 or 3 options. Option A is the PROPOSAL being tested. Include every option the user listed, in their order. If the user listed fewer than 2, add a realistic alternative such as 'do nothing' or 'a small pilot first'. Scores are your honest 0-10 rating of each option on each criterion),
"scenarios":[{"name":"short outcome","probability":0-1,"low":0-1,"high":0-1,"value":-10..10}] (3 scenarios describing what happens if the team goes with Option A; probabilities sum to 1, honest estimates; low and high are the plausible range for that probability, wider when you know less),
"assumptions":[{"text":"a key premise the case depends on","kind":"fact"|"assumption"|"estimate"}] (3-6 premises. 'fact' ONLY if the user stated it or it is established; 'assumption' if believed but unverified; 'estimate' for a number you guessed),
"escalation_flags":["sunk costs or prior commitments mentioned or likely, else empty list"]}`;
  // Never fake a case file: generic numbers would look real and be identical for everyone.
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { return normaliseCase(parseJSON(await claude(BIG, system, `DECISION: ${idea}`, 2000))); }
    catch (e) { lastErr = e; console.error("clerk attempt failed:", e.message); }
  }
  throw new Error("the Clerk could not build a case file for this (" + lastErr.message + "). Try rewording the decision");
}

const caseText = (c) =>
  `CASE FILE: ${c.kind} decision under ${c.condition}. ${c.why}\nCRITERIA: ${c.criteria.map((x) => `${x.name} (${x.weight}%)`).join(", ")}\nOPTIONS (Option A is the proposal): ${c.options.map((o) => `${o.id} = ${o.name} [clerk score ${o.weighted}/10]`).join("; ")}\nSCENARIOS for Option A: ${c.scenarios.map((s) => `${s.name} p=${s.probability} value=${s.value}`).join("; ")}; expected value ${c.ev}\nCALCULATOR OUTPUT (flip points): ${c.flips.join(" ") || "n/a"}\nKEY PREMISES: ${c.assumptions.map((a) => `[${a.kind}] ${a.text}`).join("; ") || "none listed"}\nESCALATION FLAGS: ${c.escalation_flags.join("; ") || "none"}`;

// ---------------------------------------------------------------- trial
const STYLE = "Max 80 words. Sharp, a bit witty, never cruel. Specific reasons and numbers from the case file, no vibes. Attack arguments, never the person.";

const STEPS = [
  ["prosecutor", "Opening statement: strongest case AGAINST Option A, pointing to the better alternative. Use the risk/uncertainty classification and the weakest criterion."],
  ["defense", "Opening statement: strongest case FOR Option A over the alternatives. Use the expected value and the strongest criterion."],
  ["prosecutor", "Rebuttal: attack the Defense's weakest point. Expose any overconfidence or escalation of commitment."],
  ["defense", "Rebuttal: attack the Prosecutor's weakest point. Offer a concrete way to cut the risk."],
  ["prosecutor", "Closing statement: one final blow."],
  ["defense", "Closing statement: one final blow."],
];

// Decide whether the decision escalates to the Decision Owner.
function shouldEscalate(counts, optionIds) {
  const evidence = counts.EVIDENCE;
  const ranked = optionIds.map((id) => counts[id]).sort((a, b) => b - a);
  const margin = ranked[0] - (ranked[1] ?? 0);
  if (evidence >= 4) return { escalate: true, reason: `${evidence} jurors said they need more evidence before choosing.` };
  if (margin <= 1) return { escalate: true, reason: margin === 0 ? "The jury is split with no leading option." : "The leading option is ahead by only one vote." };
  return { escalate: false, reason: "" };
}

async function decisionOwner(context) {
  const system = `You are the Decision Owner. You only appear when a decision has been escalated because the jury is split or short on evidence. You never pick the option yourself: you make sure the right person does, with what they need. Reply ONLY with JSON: {"owner":"the ROLE who should make the call and why that role (not a person's name)","unresolved":["the 2-3 things still unresolved"],"decide_by":"a concrete deadline or trigger, e.g. 'Friday, after the pilot data' ","next_step":"one concrete action to unblock the decision"}`;
  try { return parseJSON(await claude(BIG, system, clip(context, 6000), 600)); }
  catch { return { owner: "The person who carries the budget and the downside", unresolved: ["The Decision Owner could not be reached; review the jurors' 'what would change my mind' answers."], decide_by: "Before any further money or time is committed", next_step: "Collect the missing evidence the jurors named." }; }
}

async function liveTrial(idea, send, alive) {
  send({ type: "status", text: "The Clerk is preparing the case file…" });
  const cf = await makeCaseFile(idea);
  send({ type: "casefile", ...cf });

  let transcript = "";
  for (const [role, task] of STEPS) {
    if (!alive()) return;
    const system = `You are the ${role} in a trial of a decision with several options. The Prosecutor argues AGAINST Option A (the proposal) and for the better alternative; the Defense argues FOR Option A. Argue as hard as you can, whatever the user wants to hear. Do not be agreeable. ${STYLE}`;
    const text = await claude(BIG, system, `DECISION ON TRIAL: ${idea}\n\n${caseText(cf)}\n\nTRANSCRIPT SO FAR:\n${transcript || "(none)"}\n\nYOUR TASK: ${task}`, 700);
    transcript += `${role.toUpperCase()}: ${text}\n`;
    send({ type: "msg", role, text });
  }

  send({ type: "jury_start", total: JURORS.length });
  const ids = cf.options.map((o) => o.id);
  const nameOf = Object.fromEntries(cf.options.map((o) => [o.id, o.name]));
  const runJuror = async ([name, lens, th], i) => {
      const system = `You are "${name}" on a jury judging a decision with several options. Your lens: ${lens}.
Your theory, which you MUST apply: ${THEORY[th]}
The decision may be a team or business one, or a personal one. If it is personal, translate your role to the person's own situation ("the team" = the person and the people close to them).
You are alone and cannot see other jurors. Do not be a yes-man: judge on the merits, even if it disappoints the user. Be specific.
Reply ONLY with JSON: {"lean":"${ids.join('"|"')}"|"MORE_EVIDENCE","why":"max 25 words: the reason, from your lens","change":"max 25 words: the specific fact or event that would change my mind"}
If the inputs are genuinely insufficient to choose from your lens, answer MORE_EVIDENCE and use "why" to say exactly what is missing. Do NOT use MORE_EVIDENCE to dodge a call you can defend.`;
      const base = { type: "vote", i, name, theory: th };
      try {
        const v = parseJSON(await claude(SMALL, system, `DECISION: ${idea}\n\n${caseText(cf)}\n\nTRIAL:\n${transcript}`, 600));
        const lean = String(v.lean || "").toUpperCase();
        const ok = ids.includes(lean) ? lean : lean.includes("EVIDENCE") ? "EVIDENCE" : null;
        if (!ok) throw new Error("bad lean");
        const out = { ...base, lean: ok, leanName: ok === "EVIDENCE" ? "Needs more evidence" : nameOf[ok], why: clip(v.why, 220), change: clip(v.change, 220) };
        send(out);
        return out;
      } catch (e) {
        console.error(`juror ${name} failed:`, e.message);
        const out = { ...base, lean: "ABSTAIN", leanName: "Abstained", why: "This juror failed to deliver an opinion.", change: "" };
        send(out);
        return out;
      }
  };
  // Two waves of five: ten simultaneous calls trip the API's rate limits on smaller accounts.
  const wave1 = await Promise.all(JURORS.slice(0, 5).map((j, k) => runJuror(j, k)));
  const wave2 = await Promise.all(JURORS.slice(5).map((j, k) => runJuror(j, k + 5)));
  const votes = [...wave1, ...wave2];

  const counts = { EVIDENCE: 0, ABSTAIN: 0, ...Object.fromEntries(ids.map((id) => [id, 0])) };
  votes.forEach((v) => counts[v.lean]++);
  const top = Math.max(...ids.map((id) => counts[id]));
  const leaders = ids.filter((id) => counts[id] === top);
  const leader = top > 0 && leaders.length === 1 ? leaders[0] : null;
  const esc = shouldEscalate(counts, ids);

  send({ type: "status", text: "The Judge is writing the verdict…" });
  const jurySummary = votes.filter((v) => v.lean !== "ABSTAIN").map((v) => `${v.name} [${v.theory}] leans ${v.lean}. Why: ${v.why} Would change mind: ${v.change}`).join("\n");
  const system = `You are the Judge. Be honest, not agreeable. If the split is close, say so. If many jurors need more evidence, say the decision is not ready. Flag any argument that sounded good but had no real reasoning. Run a groupthink check on the jury and the trial. Set escalation guards: concrete pre-committed exit rules.
Reply ONLY with JSON: {"summary":"2-3 sentences","strongest_for_leader":"strongest case for the leading option (or for Option A if there is no leader)","strongest_against_leader":"...","risks":["..",".."],"improvements":["..",".."],"weak_argument":"...","groupthink_check":"1-2 sentences","escalation_guard":["exit rule 1","exit rule 2"],"missing_evidence":["the evidence most likely to change the decision, drawn from the jurors' answers"],"what_would_flip":["facts that would flip the leading option, drawn from the jurors' 'would change my mind' answers"]}`;
  let verdict;
  try {
    verdict = parseJSON(await claude(BIG, system, `DECISION: ${idea}\n\n${caseText(cf)}\n\nTRIAL:\n${transcript}\n\nJURY TALLY: ${ids.map((id) => `${id}=${counts[id]}`).join(", ")}, needs more evidence=${counts.EVIDENCE}, abstained=${counts.ABSTAIN}. Leader: ${leader || "none"}\n${jurySummary}`, 2000));
  } catch (e) {
    console.error("judge failed:", e.message);
    verdict = { summary: "The judge could not finish the written verdict, but the votes above still stand.", strongest_for_leader: "", strongest_against_leader: "", risks: [], improvements: [], weak_argument: "", groupthink_check: "", escalation_guard: [], missing_evidence: [], what_would_flip: [] };
  }
  send({ type: "verdict", counts, leader, options: cf.options.map((o) => ({ id: o.id, name: o.name, weighted: o.weighted })), ev: cf.ev, escalate: esc.escalate, escalate_reason: esc.reason, ...verdict });

  if (esc.escalate) {
    send({ type: "status", text: "Escalated. The Decision Owner is stepping in…" });
    const owner = await decisionOwner(`DECISION: ${idea}\n${caseText(cf)}\nTALLY: ${JSON.stringify(counts)}\nREASON FOR ESCALATION: ${esc.reason}\nJUDGE SUMMARY: ${verdict.summary}\nMISSING EVIDENCE: ${(verdict.missing_evidence || []).join("; ")}`);
    send({ type: "escalation", ...owner });
  }
}

const DEMO_OWNER = { owner: "Demo: whoever carries the budget and the downside, ideally with one outside reviewer.", unresolved: ["The real budget cap", "Whether a pilot customer exists", "Who owns the exit rule"], decide_by: "Friday, once the pilot numbers are in", next_step: "Book a 30-minute call with the budget owner and agree the cap." };

async function demoTrial(idea, send, alive) {
  const cf = normaliseCase({
    kind: "nonprogrammed", condition: "uncertainty",
    why: "Demo: a novel, one-off choice where the odds can't be measured, so confident predictions are suspect.",
    criteria: [{ name: "Money", weight: 30 }, { name: "Wellbeing", weight: 25 }, { name: "Long-term upside", weight: 30 }, { name: "Reversibility", weight: 15 }],
    options: [
      { name: "Go ahead as proposed", scores: { Money: 4, Wellbeing: 5, "Long-term upside": 8, Reversibility: 3 } },
      { name: "Run a small pilot first", scores: { Money: 7, Wellbeing: 7, "Long-term upside": 6, Reversibility: 9 } },
      { name: "Do nothing for now", scores: { Money: 8, Wellbeing: 6, "Long-term upside": 2, Reversibility: 10 } },
    ],
    scenarios: [{ name: "It works", probability: 0.35, low: 0.2, high: 0.5, value: 8 }, { name: "Mixed", probability: 0.4, low: 0.3, high: 0.5, value: 1 }, { name: "It fails", probability: 0.25, low: 0.1, high: 0.4, value: -7 }],
    assumptions: [
      { text: "The first customer has a real budget for this", kind: "assumption" },
      { text: "Building takes about six weeks", kind: "estimate" },
      { text: "The team has no other urgent project", kind: "assumption" },
      { text: "Money and time already spent on the idea", kind: "fact" },
    ],
    escalation_flags: ["Time and money already invested could push you to keep going."],
  });
  await sleep(600);
  send({ type: "casefile", ...cf });
  const lines = [
    ["prosecutor", "Option A is uncertainty dressed up as risk: nobody can honestly price it. A small pilot scores better on money and reversibility, the two criteria that punish a wrong guess."],
    ["defense", "Expected value for Option A is +1.4 even with a 25% chance of failure. A pilot only helps if it ever ends, and delay has its own price."],
    ["prosecutor", "\"Go ahead\" is how escalation of commitment starts. Each extra month makes backing out feel like admitting defeat."],
    ["defense", "Then pre-commit to the exit: a deadline, a spending cap and one honest friend who checks in."],
    ["prosecutor", "A rule written while excited is the first one broken. What actually enforces it?"],
    ["defense", "A written cap and a calendar date shared with someone else. Public commitments are harder to drop quietly."],
  ];
  for (const [role, text] of lines) { if (!alive()) return; await sleep(800); send({ type: "msg", role, text }); }
  send({ type: "jury_start", total: JURORS.length });
  const leans = ["A", "B", "B", "EVIDENCE", "A", "B", "EVIDENCE", "A", "B", "A"];
  const whys = {
    A: "Upside is highest here and the downside is capped if the exit rule holds.",
    B: "A pilot cuts the loss before real money is committed and gives actual data.",
    EVIDENCE: "I can't judge yet: there is no evidence anyone has committed money or time.",
  };
  const changes = {
    A: "A customer signing a paid commitment before we build.",
    B: "Proof that a pilot would cost almost as much as the full thing.",
    EVIDENCE: "One real customer commitment, or the actual budget number.",
  };
  const nameOf = Object.fromEntries(cf.options.map((o) => [o.id, o.name]));
  for (let i = 0; i < JURORS.length; i++) {
    if (!alive()) return;
    await sleep(250);
    const l = leans[i];
    send({ type: "vote", i, name: JURORS[i][0], theory: JURORS[i][2], lean: l, leanName: l === "EVIDENCE" ? "Needs more evidence" : nameOf[l], why: whys[l], change: changes[l] });
  }
  await sleep(700);
  const counts = { A: 4, B: 4, C: 0, EVIDENCE: 2, ABSTAIN: 0 };
  send({
    type: "verdict", counts, leader: null, options: cf.options.map((o) => ({ id: o.id, name: o.name, weighted: o.weighted })), ev: cf.ev,
    escalate: true, escalate_reason: "The jury is split with no leading option.",
    summary: "DEMO MODE (no API key set). Four jurors back going ahead, four back a pilot, and two say they lack the evidence. This decision is not ready.",
    strongest_for_leader: "Option A has the highest upside and a positive expected value.", strongest_against_leader: "Under uncertainty, confident forecasts and escalation of commitment trap people.",
    risks: ["No enforced exit rule", "Escalation of commitment"], improvements: ["Set a budget cap and deadline now", "Run the pilot as a gate before Option A"],
    weak_argument: "'A pilot only helps if it ends' was asserted, never shown.",
    groupthink_check: "Four against four with two abstaining on evidence, so there is real dissent and no illusion of consensus.",
    escalation_guard: ["Stop if the budget cap is hit", "Review on a fixed date with an outside person"],
    missing_evidence: ["Any real customer commitment (money or time)", "The actual budget number"],
    what_would_flip: ["A paid commitment before building would favour Option A", "A pilot costing nearly as much as the full build would favour Option A"],
  });
  await sleep(900);
  send({ type: "escalation", ...DEMO_OWNER });
}

// ---------------------------------------------------------------- evidence loop (Bayes' rule)
// posterior_i = prior_i * L_i / sum_j(prior_j * L_j), where L_i = P(fact | scenario i).
// "reliability" shrinks every likelihood toward 0.5 (a useless fact), so a rumour moves the odds less than a signed contract.
function bayesUpdate(rows, reliability) {
  const rel = Math.max(0, Math.min(1, Number(reliability)));
  const w = rows.map((r) => r.prior * (0.5 + (r.likelihood - 0.5) * rel));
  const s = w.reduce((a, b) => a + b, 0) || 1;
  return w.map((x) => x / s);
}

async function evidenceLikelihoods(idea, scenarios, fact) {
  let lik = null, reliability = 0.7, relevance = "medium", note = "";
  if (live()) {
    const system = `You help update probabilities with Bayes' rule. Given a decision, scenarios with prior probabilities, and ONE new fact, estimate for each scenario the likelihood: the probability of seeing this fact IF that scenario is the one that happens (between 0.02 and 0.98). If the fact is irrelevant, give the same number to every scenario. Also rate the reliability of the fact itself from 0 to 1 (a signed contract 0.95, a rumour 0.3).
Reply ONLY with JSON: {"likelihoods":[{"name":"scenario name exactly as given","p":0-1,"why":"max 15 words"}],"reliability":0-1,"relevance":"high"|"medium"|"low","note":"one sentence: what kind of evidence this is"}`;
    try {
      const j = parseJSON(await claude(BIG, system, `DECISION: ${idea}\nSCENARIOS: ${scenarios.map((s) => `${s.name} (prior ${s.prior})`).join("; ")}\nNEW FACT: ${fact}`, 600));
      lik = Array.isArray(j.likelihoods) ? j.likelihoods : null;
      reliability = Number.isFinite(Number(j.reliability)) ? Number(j.reliability) : reliability;
      relevance = ["high", "medium", "low"].includes(j.relevance) ? j.relevance : relevance;
      note = clip(j.note, 200);
    } catch {}
  } else {
    // Demo heuristic: crude keyword read of the fact. The live version asks Claude.
    const pos = /(signed|paid|committed|agreed|approved|confirmed|funded|won|yes)/i.test(fact), neg = /(refus|cancel|lost|delay|declin|rejected|can't|cannot|over budget|no\b)/i.test(fact);
    const order = [...scenarios].sort((a, b) => b.value - a.value).map((s) => s.name), n = Math.max(order.length - 1, 1);
    lik = scenarios.map((s) => { const r = order.indexOf(s.name); return { name: s.name, p: pos ? 0.85 - 0.7 * (r / n) : neg ? 0.15 + 0.7 * (r / n) : 0.5, why: pos || neg ? "Demo guess from the wording of the fact." : "Demo: no clear signal in the wording." }; });
    relevance = pos || neg ? "medium" : "low"; note = "Demo mode reads keywords only; live mode judges the evidence with Claude.";
  }
  const rows = scenarios.map((s, i) => {
    const m = (lik || []).find((x) => String(x.name) === s.name) || (lik || [])[i] || {};
    const p = Number(m.p);
    return { name: s.name, prior: s.prior, value: s.value, likelihood: Math.round(Math.max(0.02, Math.min(0.98, Number.isFinite(p) ? p : 0.5)) * 100) / 100, why: clip(m.why, 120) };
  });
  reliability = Math.round(Math.max(0, Math.min(1, reliability)) * 100) / 100;
  return { rows, reliability, relevance, note, posterior: bayesUpdate(rows, reliability).map((x) => Math.round(x * 1000) / 1000) };
}

// ---------------------------------------------------------------- fact-gap questions
async function makeQuestions(idea) {
  if (!live()) {
    return ["What is the single biggest thing you're afraid of if this goes wrong?", "What have you already put in (money, time, effort) that you'd lose?", "Who else is affected by this, and what do they think?"];
  }
  const system = `You are the Clerk of FireCourt, an AI trial. Before the trial starts, find the 3 most important FACTS MISSING from the description that would change how the decision should be judged (e.g. money runway, time already invested, who else is affected, reversibility, alternatives, deadlines, evidence of real customer commitment). Ask short, concrete questions that a person can answer in one line. Never ask for names, addresses or other personal identifiers. Reply ONLY with JSON: {"questions":["...","...","..."]}`;
  try {
    const q = parseJSON(await claude(BIG, system, `DECISION: ${idea}`, 400)).questions;
    const out = (Array.isArray(q) ? q : []).map((x) => clip(x, 200)).filter(Boolean).slice(0, 3);
    if (out.length) return out;
  } catch {}
  return ["What would make this decision a clear mistake in a year?", "What have you already invested that you'd lose?", "What alternatives have you considered?"];
}

function buildIdea(idea, options, answers, team) {
  let out = idea;
  const opts = clip(options, 400);
  if (opts) out += `\n\nOPTIONS THE USER NAMED (in order): ${opts}`;
  const facts = (Array.isArray(answers) ? answers : []).map((a) => ({ q: clip(a.q, 200), a: clip(a.a, 300) })).filter((a) => a.a);
  if (facts.length) out += `\n\nFACTS THE USER PROVIDED:\n${facts.map((f) => `- ${f.q} ${f.a}`).join("\n")}`;
  const t = (Array.isArray(team) ? team : []).slice(0, 12).map((x) => ({ name: clip(x.name, 30), lean: clip(x.lean, 120), concern: clip(x.concern, 300) })).filter((x) => x.concern || x.lean);
  if (t.length) out += `\n\nTEAMMATE INPUT (each submitted privately, then revealed together):\n${t.map((x) => `- ${x.name || "Teammate"}: leans toward "${x.lean || "unsaid"}". Concern: ${x.concern || "none given"}`).join("\n")}`;
  return out;
}

// ---------------------------------------------------------------- team rooms (the Quiet Cofounder step)
// Each real teammate submits a private concern. Nothing is shown until the host reveals everything at once.
const rooms = new Map();
const VOTE_ACTIONS = ["Go with the proposal", "Run the smallest test first", "Get the missing evidence", "Hand it to the Decision Owner", "Drop it or wait"];
const tally = (room) => ({ actions: VOTE_ACTIONS, counts: VOTE_ACTIONS.map((_, i) => room.votes.filter((v) => v.choice === i).length), voters: room.votes.map((v) => ({ name: v.name, choice: v.choice })) });
const newId = () => crypto.randomBytes(4).toString("hex");
setInterval(() => { const cut = Date.now() - 24 * 3600e3; for (const [k, r] of rooms) if (r.created < cut) rooms.delete(k); }, 3600e3).unref();

// ---------------------------------------------------------------- http
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".png": "image/png", ".webp": "image/webp", ".svg": "image/svg+xml", ".ico": "image/x-icon" };
const readBody = (req) => new Promise((resolve) => {
  let b = "";
  req.on("data", (c) => { b += c; if (b.length > 30000) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); } });
  req.on("error", () => resolve({}));
});
const json = (res, obj, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };

http
  .createServer(async (req, res) => {
    const url = req.url.split("?")[0];
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    if (url === "/healthz") return json(res, { ok: true, mode: API_KEY ? (overBudget() ? "budget-reached" : "live") : "demo", spendUsd: Math.round(spend.usd * 100) / 100 });
    const ip = (TRUST_PROXY && String(req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || req.socket.remoteAddress || "?";
    if (req.method === "POST") {
      if (rateLimited("any:" + ip, REQS_PER_10MIN, 600e3)) return json(res, { error: "Slow down a little and try again in a few minutes." }, 429);
      if (url === "/api/trial" && API_KEY && rateLimited("trial:" + ip, TRIALS_PER_HOUR, 3600e3)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "error", text: "That's a lot of trials from one place. Try again in an hour." })}\n\n`);
        return res.end();
      }
    }
    if (req.method === "POST" && url === "/api/questions") {
      const b = await readBody(req);
      const idea = clip(b.idea, 600);
      if (!idea) return json(res, { error: "Write the decision first." });
      if (CRISIS.test(idea + " " + clip(b.options, 400))) return json(res, { safety: true });
      return json(res, { questions: await makeQuestions(buildIdea(idea, b.options)) });
    }

    if (req.method === "POST" && url === "/api/escalate") {
      const b = await readBody(req);
      return json(res, live() ? await decisionOwner(b.context || "") : DEMO_OWNER);
    }

    if (req.method === "POST" && url === "/api/update") {
      const b = await readBody(req);
      const fact = clip(b.fact, 400);
      const sc = (Array.isArray(b.scenarios) ? b.scenarios : []).slice(0, 4).map((s) => ({ name: clip(s.name, 80), prior: Math.max(0, Math.min(1, Number(s.probability) || 0)), value: Math.max(-10, Math.min(10, Number(s.value) || 0)) })).filter((s) => s.name);
      if (!fact || sc.length < 2) return json(res, { error: "Add a fact to test." }, 400);
      if (CRISIS.test(fact)) return json(res, { safety: true });
      return json(res, await evidenceLikelihoods(clip(b.idea, 600), sc, fact));
    }

    if (req.method === "POST" && url === "/api/room") {
      const b = await readBody(req);
      const idea = clip(b.idea, 600);
      if (!idea) return json(res, { error: "Write the decision first." }, 400);
      if (CRISIS.test(idea)) return json(res, { safety: true });
      if (rooms.size > 500) return json(res, { error: "Too many open rooms right now." }, 429);
      const id = newId(), hostKey = crypto.randomBytes(12).toString("hex");
      rooms.set(id, { idea, options: clip(b.options, 400), hostKey, inputs: [], votes: [], revealed: false, created: Date.now() });
      return json(res, { id, hostKey });
    }
    const rm = url.match(/^\/api\/room\/([a-f0-9]{8})(\/(input|reveal|vote))?$/);
    if (rm) {
      const room = rooms.get(rm[1]);
      if (!room) return json(res, { error: "This room has expired or doesn't exist." }, 404);
      if (req.method === "GET" && !rm[2]) {
        // Contents are never served before the reveal: only a count.
        return json(res, { idea: room.idea, options: room.options, count: room.inputs.length, revealed: room.revealed, inputs: room.revealed ? room.inputs : undefined });
      }
      if (rm[3] === "vote") {
        if (req.method === "GET") return json(res, tally(room));
        if (req.method === "POST") {
          const b = await readBody(req);
          const choice = Number(b.choice), name = clip(b.name, 30) || "Teammate";
          if (!Number.isInteger(choice) || choice < 0 || choice >= VOTE_ACTIONS.length) return json(res, { error: "Pick one of the actions." }, 400);
          if (CRISIS.test(name)) return json(res, { safety: true });
          const i = room.votes.findIndex((v) => v.name.toLowerCase() === name.toLowerCase());
          if (i >= 0) room.votes[i].choice = choice;
          else if (room.votes.length >= 30) return json(res, { error: "This vote is full." }, 409);
          else room.votes.push({ name, choice });
          return json(res, tally(room));
        }
      }
      if (req.method === "POST" && rm[3] === "input") {
        if (room.revealed) return json(res, { error: "The host already revealed this room." }, 409);
        const b = await readBody(req);
        const item = { name: clip(b.name, 30) || "Teammate", lean: clip(b.lean, 120), concern: clip(b.concern, 300) };
        if (!item.concern && !item.lean) return json(res, { error: "Add your concern or your lean first." }, 400);
        if (CRISIS.test(item.name + " " + item.lean + " " + item.concern)) return json(res, { safety: true });
        const i = room.inputs.findIndex((x) => x.name.toLowerCase() === item.name.toLowerCase());
        if (i >= 0) room.inputs[i] = item;
        else if (room.inputs.length >= 12) return json(res, { error: "This room is full." }, 409);
        else room.inputs.push(item);
        return json(res, { ok: true });
      }
      if (req.method === "POST" && rm[3] === "reveal") {
        const b = await readBody(req);
        if (b.hostKey !== room.hostKey) return json(res, { error: "Only the host can reveal." }, 403);
        room.revealed = true;
        return json(res, { inputs: room.inputs });
      }
    }

    if (req.method === "POST" && url === "/api/trial") {
      const b = await readBody(req);
      const idea = clip(b.idea, 600);
      const full = buildIdea(idea, b.options, b.answers, b.team);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      let open = true;
      res.on("close", () => (open = false));
      if (activeTrials >= MAX_CONCURRENT_TRIALS) { res.write(`data: ${JSON.stringify({ type: "error", text: "The court is full right now. Try again in a minute." })}\n\n`); return res.end(); }
      activeTrials++;
      const send = (o) => { if (open) res.write(`data: ${JSON.stringify(o)}\n\n`); };
      const beat = setInterval(() => open && res.write(": keepalive\n\n"), 15000);
      if (!idea) send({ type: "error", text: "Write the decision first." });
      else if (CRISIS.test(full)) send({ type: "safety" });
      else {
        try { await (live() ? liveTrial : demoTrial)(full, send, () => open); send({ type: "done" }); }
        catch (e) { console.error("trial failed:", e.message); send({ type: "error", text: "The trial stopped: " + e.message }); }
      }
      clearInterval(beat); activeTrials--;
      return res.end();
    }

    const file = url === "/" ? "/index.html" : url;
    const p = path.join(__dirname, "public", path.normalize(file));
    if (!p.startsWith(path.join(__dirname, "public")) || !fs.existsSync(p) || !fs.statSync(p).isFile()) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "content-type": MIME[path.extname(p)] || "text/plain", "cache-control": p.includes(path.sep + "img" + path.sep) ? "public, max-age=86400" : "no-cache" });
    fs.createReadStream(p).pipe(res);
  })
  .listen(PORT, () => console.log(`FireCourt on http://localhost:${PORT} (${API_KEY ? `live, cap $${DAILY_BUDGET_USD}/day` : "DEMO mode, set ANTHROPIC_API_KEY for real trials"})`));

for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => { console.log("shutting down"); process.exit(0); });
process.on("unhandledRejection", (e) => console.error("unhandled:", e));
process.on("uncaughtException", (e) => console.error("uncaught:", e));
