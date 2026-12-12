/* Sworn — deposition review workspace. Vanilla JS, no build step. */
"use strict";

if ("scrollRestoration" in history) history.scrollRestoration = "manual";

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function hlQuote(text, quote) {
  if (!quote) return esc(text);
  const idx = text.toLowerCase().indexOf(quote.toLowerCase().slice(0, 24));
  if (idx === -1) return esc(text);
  return esc(text.slice(0, idx)) + '<span class="hl">' +
    esc(text.slice(idx, idx + quote.length)) + "</span>" +
    esc(text.slice(idx + quote.length));
}

/* ------------------------------ dates ------------------------------ */
const MONTHS_JS = {};
["january", "february", "march", "april", "may", "june", "july",
 "august", "september", "october", "november", "december"]
  .forEach((m, i) => { MONTHS_JS[m] = i + 1; MONTHS_JS[m.slice(0, 3)] = i + 1; });
MONTHS_JS.sept = 9;

function isoDate(y, m, d) {
  const dt = new Date(y, m - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== m - 1 || dt.getDate() !== d) return "";
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function detectDateJS(text, name) {
  const sources = [String(text || "").slice(0, 1500), String(name || "")];
  const monthPat = /\b(january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})\b/i;
  const ymd = /\b(\d{4})-(\d{2})-(\d{2})\b/;
  const ymdSpaced = /\b(20\d{2})[\s_-]+(\d{1,2})[\s_-]+(\d{1,2})\b/;
  const slash = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/;
  for (const src of sources) {
    let m = src.match(monthPat);
    if (m) {
      const key = m[1].toLowerCase();
      const mo = MONTHS_JS[key.slice(0, 4)] || MONTHS_JS[key.slice(0, 3)];
      const iso = mo && isoDate(+m[3], mo, +m[2]);
      if (iso) return iso;
    }
    m = src.match(ymd);
    if (m) { const iso = isoDate(+m[1], +m[2], +m[3]); if (iso) return iso; }
    m = src.match(ymdSpaced);
    if (m) { const iso = isoDate(+m[1], +m[2], +m[3]); if (iso) return iso; }
    m = src.match(slash);
    if (m) { const a = +m[1], b = +m[2], y = +m[3];
      const iso = a <= 12 ? isoDate(y, a, b) : isoDate(y, b, a); if (iso) return iso; }
  }
  return "";
}

function dateParts(iso) {
  if (!iso) return null;
  const [y, m, d] = iso.split("-").map(Number);
  return { y, m, d, dt: new Date(y, m - 1, d) };
}

function fmtDate(iso) {
  const p = dateParts(iso);
  if (!p || isNaN(p.dt.getTime())) return iso || "";
  return p.dt.toLocaleDateString(undefined,
    { month: "short", day: "numeric", year: "numeric" });
}

const MONTH_UPPER = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN",
                     "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

function monthYear(iso) {
  const p = dateParts(iso);
  if (!p || isNaN(p.dt.getTime())) return "—";
  return `${MONTH_UPPER[p.m - 1]} ${p.y}`;
}

function stripDate(iso) {
  const p = dateParts(iso);
  if (!p || isNaN(p.dt.getTime())) return "UNDATED";
  return `${p.d} ${MONTH_UPPER[p.m - 1]} ${p.y}`;
}

function displayName(name) {
  const s = String(name || "").replace(/[_\-]+/g, " ").replace(/\s+/g, " ").trim();
  const cleaned = s.replace(/\s*—\s*\d+ sessions$/i, "");
  return cleaned ? cleaned[0].toUpperCase() + cleaned.slice(1) : cleaned;
}

/* ------------------------------ state ------------------------------ */
const state = {
  files: [],            // [{name, text, date}]
  jobId: null,
  session: null,        // {id, title, created_at, transcripts, result, reviews}
  tab: "actionable",
  threshold: 0,
  selectedKey: null,
  panesOpen: false,
  syncScroll: true,
  topics: new Map(),    // "transcript|seq" -> {word, tint}
};

const TYPE_LABEL = { direct: "Direct", inferential: "Inferential",
                     false_positive: "False positive", matching: "Filtered out" };
const TYPE_CLASS = { direct: "direct", inferential: "inferential",
                     false_positive: "falsepos", matching: "matching" };

const findingKey = (f) =>
  `${f.session_a.transcript}|${f.session_a.seq}|${f.session_b.transcript}|${f.session_b.seq}|${f.type}`;

/* ------------------------- topic tint index ------------------------- */
const STOP = new Set(("the a an and or but if of to in on at for with by from as is was were be " +
  "been being are am do does did have has had i you he she it we they me him her us them my your " +
  "his its our their this that these those there here what which who whom whose when where why how " +
  "not no nor so than then too very can could will would shall should may might must about into " +
  "over under again further once all any both each few more most other some such only own same " +
  "sir ma am madam mr mrs ms question answer think know mean well just like said say says going " +
  "went got get really quite right yes yeah okay ok um uh hey thing things something going").split(" "));

function words(text) {
  return String(text || "").toLowerCase().match(/[a-z][a-z'-]{2,}/g) || [];
}

function fpHash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

function buildTopicIndex(transcripts) {
  const df = new Map();
  for (const tr of transcripts || []) {
    for (const turn of tr.turns || []) {
      if (turn.role !== "answer") continue;
      const seen = new Set();
      for (const w of words(turn.text)) {
        if (STOP.has(w) || w.length < 4 || seen.has(w)) continue;
        seen.add(w);
        df.set(w, (df.get(w) || 0) + 1);
      }
    }
  }
  const topics = new Map();
  for (const tr of transcripts || []) {
    for (const turn of tr.turns || []) {
      if (turn.role !== "answer") continue;
      let best = null, bestDf = 0;
      for (const w of new Set(words(turn.text))) {
        if (STOP.has(w) || w.length < 4) continue;
        const n = df.get(w) || 0;
        if (n < 2) continue;
        if (n > bestDf || (n === bestDf && best && w.length > best.length)) {
          best = w; bestDf = n;
        }
      }
      if (best) topics.set(`${tr.name}|${turn.seq}`,
        { word: best, tint: (fpHash(best) % 8) + 1 });
    }
  }
  return topics;
}

/* ------------------------------ toast ------------------------------ */
let toastTimer = null;
function toast(msg, ms = 3200) {
  const el = $("#toast");
  el.textContent = msg;
  el.hidden = false;
  el.style.animation = "none";
  void el.offsetWidth;
  el.style.animation = "";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

/* ------------------------------ views ------------------------------ */
function show(view) {
  const map = { upload: "#viewUpload", progress: "#viewProgress", results: "#viewResults" };
  for (const [key, sel] of Object.entries(map)) {
    const el = $(sel);
    const on = key === view;
    el.classList.toggle("hidden", !on);
    if (on) {
      el.classList.remove("is-entering");
      void el.offsetWidth;
      el.classList.add("is-entering");
      setTimeout(() => el.classList.remove("is-entering"), 340);
    }
  }
  const inResults = view === "results";
  requestAnimationFrame(() => window.scrollTo(0, 0));
  $("#matterBlock").classList.toggle("hidden", !inResults);
  $("#btnNew").classList.toggle("hidden", view === "upload");
  $("#btnExport").classList.toggle("hidden", !inResults);
  $$(".nav-link").forEach((a) => {
    const nav = a.dataset.nav;
    const current = (nav === "review" && view !== "results") ||
                    (nav === "library" && false);
    a.classList.toggle("is-current", current);
  });
}

function updateHeader() {
  const s = state.session;
  if (!s) return;
  $("#matterTitle").textContent = s.title || "Untitled matter";
  const n = (s.transcripts || []).length;
  $("#matterMeta").textContent = `— ${n} session${n === 1 ? "" : "s"}`;
}

/* ------------------------------ health ------------------------------ */
async function checkHealth() {
  const badge = $("#backendBadge");
  try {
    const r = await fetch("/api/health");
    const j = await r.json();
    $("#backendText").textContent = j.ok ? j.backend : "No model backend";
    badge.classList.toggle("err", !j.ok);
    badge.title = j.ok ? "Model backend used for classification" :
      "Run `claude` login or set ANTHROPIC_API_KEY";
  } catch {
    $("#backendText").textContent = "Server unreachable";
    badge.classList.add("err");
  }
}

/* ------------------------------ upload ------------------------------ */
const dz = $("#dropzone"), fileInput = $("#fileInput");
dz.addEventListener("click", () => fileInput.click());
dz.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") { e.preventDefault(); fileInput.click(); }
});
["dragenter", "dragover"].forEach((ev) =>
  dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); }));
["dragleave", "drop"].forEach((ev) =>
  dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); }));
dz.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
fileInput.addEventListener("change", () => { addFiles(fileInput.files); fileInput.value = ""; });

async function addFiles(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  for (const f of files) {
    if (!/\.(txt|text)$/i.test(f.name)) { toast(`${f.name} — only .txt transcripts are accepted`); continue; }
    const text = await f.text();
    if (!text.trim()) { toast(`${f.name} is empty`); continue; }
    state.files = state.files.filter((x) => x.name !== f.name);
    state.files.push({ name: f.name, text, date: detectDateJS(text, f.name) });
  }
  renderFileList();
}

function renderFileList() {
  const ol = $("#fileList");
  ol.innerHTML = state.files.map((f, i) => `
    <li>
      <span class="fi-num">${String(i + 1).padStart(2, "0")}</span>
      <span class="fi-name" title="${esc(f.name)}">${esc(f.name)}</span>
      <span class="fi-size">${(new Blob([f.text]).size / 1024).toFixed(0)} KB</span>
      <label class="fi-date-wrap" title="Deposition date — detected, editable">
        <span>Date</span>
        <input type="date" class="fi-date" data-i="${i}" value="${esc(f.date || "")}">
      </label>
      <button class="fi-remove" data-i="${i}" aria-label="Remove ${esc(f.name)}">×</button>
    </li>`).join("");
  $$(".fi-date", ol).forEach((inp) => inp.addEventListener("change", () => {
    state.files[+inp.dataset.i].date = inp.value || "";
  }));
  $$(".fi-remove", ol).forEach((b) => b.addEventListener("click", () => {
    state.files.splice(+b.dataset.i, 1); renderFileList();
  }));
  $("#btnAnalyze").disabled = state.files.length < 2;
  $("#uploadError").hidden = true;
}

$("#btnSample").addEventListener("click", async () => {
  const btn = $("#btnSample");
  btn.disabled = true;
  try {
    const r = await fetch("/api/sample-files");
    const j = await r.json();
    state.files = j.files.map((f) => ({ name: f.name, text: f.text,
      date: detectDateJS(f.text, f.name) }));
    $("#matterInput").value = "Dana Whitfield";
    renderFileList();
    toast("Sample matter loaded — two sessions, Dana Whitfield");
    document.getElementById("intake")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch { toast("The sample matter could not be loaded"); }
  btn.disabled = false;
});

$("#btnAnalyze").addEventListener("click", async () => {
  if (state.files.length < 2) return;
  const btn = $("#btnAnalyze");
  btn.disabled = true; btn.textContent = "Filing…";
  try {
    const r = await fetch("/api/analyze", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: $("#matterInput").value.trim() || null,
        files: state.files.map((f) => ({ name: f.name, text: f.text,
          date: f.date || null })),
      }),
    });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      throw new Error(j.detail || `Server returned ${r.status}`);
    }
    const { job_id } = await r.json();
    const target = `#job=${job_id}`;
    if (location.hash === target) route();
    else location.hash = target;
  } catch (e) {
    $("#uploadError").textContent = e.message;
    $("#uploadError").hidden = false;
    toast("Could not file the review: " + e.message, 6000);
  } finally {
    btn.disabled = false; btn.textContent = "Analyze contradictions";
  }
});

/* ------------------------------ progress ------------------------------ */
let activeJob = null;

async function pollJob(jobId) {
  if (activeJob === jobId) return;
  activeJob = jobId;
  show("progress");
  state.jobId = jobId;
  renderStages([], "");
  const t0 = Date.now();
  const timer = setInterval(() => {
    $("#progressElapsed").textContent = `${Math.round((Date.now() - t0) / 1000)}s elapsed`;
  }, 1000);

  while (true) {
    let job;
    try {
      const r = await fetch(`/api/job/${jobId}`);
      if (!r.ok) throw new Error(`Review ${jobId} not found`);
      job = await r.json();
    } catch (e) {
      clearInterval(timer);
      activeJob = null;
      toast("Contact with the review was lost: " + e.message);
      location.hash = "";
      return;
    }
    renderStages(job.stages, job.status);
    if (job.status === "done") {
      clearInterval(timer);
      activeJob = null;
      location.hash = `#session=${jobId}`;
      return;
    }
    if (job.status === "error") {
      clearInterval(timer);
      activeJob = null;
      toast("The review failed — " + job.error, 8000);
      location.hash = "";
      return;
    }
    await new Promise((res) => setTimeout(res, 900));
  }
}

function renderStages(stages, status) {
  $("#stageList").innerHTML = stages.map((s) => `
    <li class="${s.status}">
      <span class="stage-label">${esc(s.label)}</span>
      <span class="stage-detail">${esc(s.detail || "")}</span>
    </li>`).join("");
  $("#progressTitle").textContent =
    status === "done" ? "The record has been read." :
    status === "error" ? "The review could not finish." : "Reading the record…";
}

/* ------------------------------ routing ------------------------------ */
async function route() {
  const h = location.hash;
  let m;
  if ((m = h.match(/^#session=([a-z0-9]+)$/))) { await loadSession(m[1]); return; }
  if ((m = h.match(/^#job=([a-z0-9]+)$/))) { await pollJob(m[1]); return; }
  show("upload");
}

window.addEventListener("hashchange", route);

async function loadSession(id) {
  try {
    const r = await fetch(`/api/sessions/${id}`);
    if (!r.ok) throw new Error("Session not found");
    const session = await r.json();
    state.session = session;
    state.tab = "actionable";
    state.threshold = 0;
    state.selectedKey = null;
    state.topics = buildTopicIndex(session.transcripts || []);
    $("#confRange").value = "0";
    $("#confVal").textContent = "0.00";
    renderResults();
    updateHeader();
    show("results");
    document.title = `${session.title || "Review"} — Sworn`;
  } catch (e) {
    toast("That review could not be opened: " + e.message);
    location.hash = "";
  }
}

/* ------------------------------ results ------------------------------ */
function renderResults() {
  renderStrip();
  renderTabs();
  renderBanner();
  renderCards();
  renderPanes();
  renderStatus();
}

function renderStrip() {
  const t = state.session.transcripts || [];
  $("#sessionStrip").innerHTML = t.map((tr, i) => {
    const answers = (tr.turns || []).filter((x) => x.role === "answer").length;
    const letter = String.fromCharCode(65 + i);
    const meta = tr.mode === "narrative"
      ? `${answers} statements · narrative`
      : `${answers} answers · line-cited`;
    return `<div class="session-card" title="${esc(tr.name)}">
      <span class="sc-badge">${letter}</span>
      <span class="sc-date">${stripDate(tr.date)}</span>
      <div class="sc-title">Session ${String(i + 1).padStart(2, "0")}</div>
      <div class="sc-meta">${meta}</div>
    </div>`;
  }).join("");
}

function renderTabs() {
  const s = state.session;
  const findings = s.result.findings || [];
  const dismissed = s.result.dismissed || [];
  const filtered = s.result.filtered || [];
  const reviews = s.reviews || {};
  const actionable = findings.filter((f) => reviews[findingKey(f)] !== "dismiss").length;
  const tabs = [
    ["actionable", "Actionable", actionable],
    ["direct", "Direct", findings.filter((f) => f.type === "direct").length],
    ["inferential", "Inferential", findings.filter((f) => f.type === "inferential").length],
    ["false_positive", "False positive", dismissed.length],
    ["matching", "Filtered out", filtered.length],
  ];
  $("#filterTabs").innerHTML = tabs.map(([key, label, n]) =>
    `<button class="tab ${state.tab === key ? "active" : ""}" data-tab="${key}"
      role="tab" aria-selected="${state.tab === key}">${label}
      <span class="n">${n}</span></button>`).join("");
  $$(".tab").forEach((b) => b.addEventListener("click", () => {
    state.tab = b.dataset.tab;
    renderTabs(); renderCards();
  }));
}

function renderBanner() {
  const st = (state.session.result.stats || {});
  const findings = (state.session.result.findings || []).length;
  const dismissed = (state.session.result.dismissed || []).length;
  const filtered = (state.session.result.filtered || []).length;
  const candidates = st.candidates ?? (findings + dismissed + filtered);
  $("#pipelineBanner").innerHTML =
    `<b>How this was read:</b> ${st.assertions ?? "—"} assertions indexed · ` +
    `${candidates} candidate pairs examined · ` +
    `${findings + dismissed + filtered} classified: ${findings} conflict` +
    `${findings === 1 ? "" : "s"}, ${dismissed} false positive` +
    `${dismissed === 1 ? "" : "s"}, ${filtered} filtered as matching` +
    (st.llm_calls ? ` · ${st.llm_calls} model passes in ${st.elapsed_s}s` : "");
}

function visibleFindings() {
  const s = state.session;
  const findings = s.result.findings || [];
  const dismissed = s.result.dismissed || [];
  const filtered = s.result.filtered || [];
  const reviews = s.reviews || {};
  let list;
  switch (state.tab) {
    case "false_positive": list = dismissed; break;
    case "matching": list = filtered; break;
    case "direct": list = findings.filter((f) => f.type === "direct"); break;
    case "inferential": list = findings.filter((f) => f.type === "inferential"); break;
    default:
      list = findings.filter((f) => reviews[findingKey(f)] !== "dismiss");
  }
  return list.filter((f) => f.score >= state.threshold);
}

function rankOf(f) {
  const s = state.session;
  if (f.type === "false_positive") {
    const i = (s.result.dismissed || []).indexOf(f);
    return `F${i + 1}`;
  }
  if (f.type === "matching") {
    const i = (s.result.filtered || []).indexOf(f);
    return `X${i + 1}`;
  }
  const i = (s.result.findings || []).indexOf(f);
  return `R${i + 1}`;
}

function ringSVG(score) {
  return `<svg viewBox="0 0 36 36" width="36" height="36" aria-hidden="true">
    <circle cx="18" cy="18" r="15.5" class="ring-bg"/>
    <circle cx="18" cy="18" r="15.5" class="ring-fg" pathLength="100"
      stroke-dasharray="${Math.max(3, Math.min(97, score))} 100"
      transform="rotate(-90 18 18)"/>
    <text x="18" y="18.5" text-anchor="middle" dominant-baseline="central"
      class="ring-text">${score}</text>
  </svg>`;
}

function quoteRow(session, quote) {
  const dt = monthYear(session.date);
  return `<div class="quote-row">
    <span class="qr-date">${dt}</span>
    <span class="qr-bar"></span>
    <span class="qr-text">“${hlQuote(session.answer, quote)}”</span>
    <span class="qr-line" title="line ${session.line_start} of the source transcript">L${session.line_start}</span>
  </div>`;
}

function cardHTML(f, engine) {
  const key = findingKey(f);
  const review = (state.session.reviews || {})[key];
  const cls = TYPE_CLASS[f.type];
  const selected = state.selectedKey === key ? "selected" : "";
  const stateCls = review === "confirm" ? "confirmed" : review === "dismiss" ? "you-dismissed" : "";
  const reviewChip = review === "confirm"
    ? `<span class="chip confirmed">Confirmed</span>`
    : review === "dismiss"
      ? `<span class="chip reviewed">Set aside by you</span>` : "";
  const actions = engine
    ? `<span class="muted" style="font-size:11.5px">${f.type === "matching"
        ? "Filtered out — statements match; no conflict"
        : "False positive — imprecision, not actionable"}</span>
       <span class="spacer"></span>
       <button class="link" data-act="why">Why?</button>`
    : `<button class="btn tiny ${review === "confirm" ? "confirmed" : ""}" data-act="confirm">
         ${review === "confirm" ? "Confirmed ✓" : "Confirm"}</button>
       <button class="btn tiny ghost" data-act="dismiss">
         ${review === "dismiss" ? "Undo" : "Set aside"}</button>
       <span class="spacer"></span>
       <button class="link" data-act="show">Show in transcripts</button>
       <button class="link" data-act="why">Why?</button>`;
  return `<article class="card ${cls} ${selected} ${stateCls}" data-key="${esc(key)}" tabindex="0">
    <div class="card-head">
      <span class="chip ${cls}">${TYPE_LABEL[f.type]}</span>
      <span class="chip ghost">${rankOf(f)}</span>
      ${reviewChip}
      <span class="spacer"></span>
      <span class="ring" title="Confidence in this classification — rule engine, 0–97">${ringSVG(f.score)}</span>
    </div>
    <h3 class="card-title">${esc(f.conflict_point || "Conflicting statements")}</h3>
    <div class="quote-rows">
      ${quoteRow(f.session_a, f.quote_a)}
      ${quoteRow(f.session_b, f.quote_b)}
    </div>
    <div class="card-actions">${actions}</div>
    <div class="card-why hidden">
      <p class="why-note">${esc(f.explanation || "—")}</p>
      <details>
        <summary class="link" style="cursor:pointer">Confidence breakdown — every point</summary>
        <table class="breakdown">
          <thead><tr><th>Feature</th><th>Pts</th><th>Evidence measured in the text</th></tr></thead>
          <tbody>${(f.breakdown || []).map((b) => `
            <tr><td class="b-label">${esc(b.label)}</td>
            <td class="b-points ${b.points >= 0 ? "pos" : "neg"}">${b.points >= 0 ? "+" : ""}${b.points}</td>
            <td>${esc(b.evidence)}</td></tr>`).join("")}
          </tbody>
          <tfoot><tr><td>Sum, clamped 4–97</td>
            <td class="b-points">${(f.breakdown || []).reduce((a, b) => a + b.points, 0)}</td>
            <td>→ score <strong>${f.score}</strong>. Rule engine only — never the model.</td></tr></tfoot>
        </table>
      </details>
    </div>
  </article>`;
}

function renderCards() {
  const list = visibleFindings();
  const engineTab = state.tab === "false_positive" || state.tab === "matching";
  $("#findingList").innerHTML = list.map((f) => cardHTML(f, engineTab)).join("");
  const empty = $("#emptyResults");
  empty.classList.toggle("hidden", list.length > 0);
  if (!list.length) {
    empty.textContent = state.threshold > 0
      ? `Nothing at confidence ${(state.threshold / 100).toFixed(2)} or above. Bring the threshold down to see more.`
      : state.tab === "actionable"
        ? "No actionable contradictions. The witness's account held together across sessions."
        : "Nothing in this category.";
  }
  bindCards();
}

function bindCards() {
  $$("#findingList .card").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest("details") || e.target.closest("summary")) return;
      const act = e.target.closest("[data-act]");
      const f = findingByKey(card.dataset.key);
      if (!f) return;
      if (act) {
        e.stopPropagation();
        if (act.dataset.act === "confirm")
          review(f, (state.session.reviews || {})[findingKey(f)] === "confirm" ? null : "confirm");
        else if (act.dataset.act === "dismiss")
          review(f, (state.session.reviews || {})[findingKey(f)] === "dismiss" ? null : "dismiss");
        else if (act.dataset.act === "why")
          card.querySelector(".card-why").classList.toggle("hidden");
        else if (act.dataset.act === "show")
          jumpToTranscripts(f);
        return;
      }
      selectFinding(card.dataset.key, "card");
    });
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter") selectFinding(card.dataset.key, "card");
    });
  });
}

function findingByKey(key) {
  const all = [...(state.session.result.findings || []),
               ...(state.session.result.dismissed || []),
               ...(state.session.result.filtered || [])];
  return all.find((f) => findingKey(f) === key);
}

async function review(f, decision) {
  const key = findingKey(f);
  try {
    const r = await fetch(`/api/sessions/${state.session.id}/review`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key, decision }),
    });
    if (!r.ok) throw new Error(`Server returned ${r.status}`);
    const j = await r.json();
    state.session.reviews = j.reviews || {};
    renderTabs(); renderCards(); renderStatus();
    toast(decision === "confirm" ? "Finding confirmed" :
          decision === "dismiss" ? "Finding set aside" : "Review cleared");
  } catch (e) {
    toast("The review could not be saved: " + e.message);
  }
}

function selectFinding(key, origin) {
  state.selectedKey = key;
  $$("#findingList .card").forEach((c) =>
    c.classList.toggle("selected", c.dataset.key === key));
  renderPanes();
  if (origin !== "card") {
    const card = $(`#findingList .card[data-key="${CSS.escape(key)}"]`);
    card?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    card?.classList.add("flash");
    setTimeout(() => card?.classList.remove("flash"), 1100);
  }
}

function jumpToTranscripts(f) {
  selectFinding(findingKey(f), "card");
  const first = f.session_a;
  const ti = (state.session.transcripts || [])
    .findIndex((t) => t.name === first.transcript);
  const row = document.getElementById(`row-${ti}-${first.seq}`);
  if (window.matchMedia("(max-width: 1080px)").matches) openPanes(true);
  row?.scrollIntoView({ behavior: "smooth", block: "center" });
  row?.classList.add("flash");
  setTimeout(() => row?.classList.remove("flash"), 1100);
}

/* ------------------------------ panes ------------------------------ */
function highlightMap() {
  const map = {};
  const s = state.session;
  const all = [...(s.result.findings || []), ...(s.result.dismissed || []),
               ...(s.result.filtered || [])];
  for (const f of all) {
    const key = findingKey(f);
    if (key === state.selectedKey) continue;
    for (const side of ["session_a", "session_b"]) {
      const sess = f[side];
      map[`${sess.transcript}|${sess.seq}`] = { type: f.type, key, selected: false };
    }
  }
  const sel = all.find((f) => findingKey(f) === state.selectedKey);
  if (sel) {
    for (const side of ["session_a", "session_b"]) {
      const sess = sel[side];
      map[`${sess.transcript}|${sess.seq}`] = { type: sel.type, key: state.selectedKey, selected: true };
    }
  }
  return map;
}

function renderPanes() {
  const t = state.session.transcripts || [];
  const hl = highlightMap();
  $("#panes").innerHTML = t.map((tr, ti) => {
    const rows = (tr.turns || []).map((turn) => {
      if (turn.role !== "question" && turn.role !== "answer") return "";
      const hit = hl[`${tr.name}|${turn.seq}`];
      const cls = hit ? `hl-${hit.type}${hit.selected ? " selected" : ""}` : "";
      const topic = turn.role === "answer" ? state.topics.get(`${tr.name}|${turn.seq}`) : null;
      const tintAttr = topic ? ` data-tint="${topic.tint}" style="--tint-rgb: var(--t${topic.tint})"
        title="Subject: ${esc(topic.word)}"` : "";
      const link = hit
        ? `<button class="t-link" data-key="${esc(hit.key)}">${hit.selected ? "selected" : "finding"}</button>`
        : "";
      return `<div class="trow role-${turn.role} ${cls}" id="row-${ti}-${turn.seq}"
        data-key="${hit ? esc(hit.key) : ""}"${tintAttr}>
        <span class="t-line">${turn.line_start}</span>
        <span class="t-spk">${turn.role === "question" ? "Q" : "A"}</span>
        <span class="t-text">${esc(turn.text)}${link}</span>
      </div>`;
    }).join("");
    return `<div class="pane">
      <div class="pane-header">
        <span class="ph-title">Session ${String(ti + 1).padStart(2, "0")}</span>
        <span class="muted">${tr.date ? fmtDate(tr.date) : "undated"}</span>
      </div>
      <div class="pane-body">${rows}</div>
    </div>`;
  }).join("");

  $$("#panes .trow[data-key]").forEach((row) => {
    if (!row.dataset.key) return;
    row.addEventListener("click", (e) => {
      if (e.target.closest(".t-link")) return;
      selectFinding(row.dataset.key, "pane");
    });
  });
  $$("#panes .t-link").forEach((b) => b.addEventListener("click", (e) => {
    e.stopPropagation();
    selectFinding(b.dataset.key, "pane");
  }));
  bindSync();
}

function openPanes(open) {
  state.panesOpen = open;
  $(".col-panes").classList.toggle("open", open);
  $("#btnPanesToggle").textContent = open ? "Hide transcripts" : "Show transcripts";
}

$("#btnPanesToggle").addEventListener("click", () => openPanes(!state.panesOpen));
$("#btnOpenPanes").addEventListener("click", () => openPanes(true));
$("#btnClosePanes").addEventListener("click", () => openPanes(false));

/* --------------------------- synchronized panes --------------------------- */
let syncing = false;
function bindSync() {
  const bodies = $$("#panes .pane-body");
  for (const body of bodies) {
    body.addEventListener("scroll", () => {
      if (!state.syncScroll || syncing) return;
      syncing = true;
      const max = body.scrollHeight - body.clientHeight;
      const ratio = max > 0 ? body.scrollTop / max : 0;
      for (const other of bodies) {
        if (other === body) continue;
        const omax = other.scrollHeight - other.clientHeight;
        other.scrollTop = omax * ratio;
      }
      requestAnimationFrame(() => { syncing = false; });
    }, { passive: true });
  }
}

$("#btnSync").addEventListener("click", (e) => {
  state.syncScroll = !state.syncScroll;
  e.currentTarget.setAttribute("aria-pressed", String(state.syncScroll));
  e.currentTarget.classList.toggle("is-on", state.syncScroll);
  toast(state.syncScroll ? "Panes synchronized" : "Panes move independently", 1800);
});

/* ------------------------------ status bar ------------------------------ */
function renderStatus() {
  const s = state.session;
  const st = s.result.stats || {};
  const findings = s.result.findings || [];
  const dismissed = s.result.dismissed || [];
  const filtered = s.result.filtered || [];
  const reviews = s.reviews || {};
  const cited = new Set();
  for (const f of [...findings, ...dismissed, ...filtered]) {
    cited.add(`${f.session_a.transcript}|${f.session_a.seq}`);
    cited.add(`${f.session_b.transcript}|${f.session_b.seq}`);
  }
  const statements = st.statements || 0;
  const uncontested = Math.max(0, statements - cited.size);
  $("#statusLeft").textContent =
    `${statements} Q/A · ${st.assertions ?? 0} assertions · ${uncontested} uncontested · ` +
    `${findings.length + dismissed.length} findings · ${filtered.length} filtered`;

  const actionable = findings.filter((f) => reviews[findingKey(f)] !== "dismiss");
  const pending = actionable.filter((f) => !reviews[findingKey(f)]).length;
  const confirmed = actionable.filter((f) => reviews[findingKey(f)] === "confirm").length;
  $("#statusReview").textContent = pending
    ? `${pending} pending${confirmed ? ` · ${confirmed} confirmed` : ""}`
    : confirmed ? `all verified · ${confirmed} confirmed` : "no findings reviewed";
}

/* --------------------------- sessions drawer --------------------------- */
async function openSessions() {
  $("#sessionsOverlay").classList.remove("hidden");
  try {
    const r = await fetch("/api/sessions");
    const j = await r.json();
    renderSessions(j.sessions || []);
  } catch {
    renderSessions([]);
    toast("Stored reviews could not be loaded");
  }
}

function renderSessions(sessions) {
  $("#sessionsEmpty").classList.toggle("hidden", sessions.length > 0);
  $("#sessionsList").innerHTML = sessions.map((s) => {
    const dates = (s.dates || []).filter(Boolean).map(fmtDate).join(" · ") || "undated";
    return `<div class="session-row">
      <button class="sr-main" data-open="${esc(s.id)}">
        <span class="sr-title">${esc(s.title || "Untitled matter")}</span>
        <span class="sr-meta">${dates} · ${s.sessions} session${s.sessions === 1 ? "" : "s"} · ${s.findings} findings${s.dismissed ? ` + ${s.dismissed} false positive${s.dismissed === 1 ? "" : "s"}` : ""}${s.filtered ? ` + ${s.filtered} filtered` : ""}${s.confirmed ? ` · ${s.confirmed} confirmed` : ""}</span>
      </button>
      <button class="icon-btn sr-delete" data-del="${esc(s.id)}" title="Delete review">×</button>
    </div>`;
  }).join("");
  $$(".sr-main").forEach((b) => b.addEventListener("click", () => {
    closeSessions();
    location.hash = `#session=${b.dataset.open}`;
  }));
  $$(".sr-delete").forEach((b) => b.addEventListener("click", async () => {
    const row = b.closest(".session-row");
    const title = row.querySelector(".sr-title").textContent;
    if (!confirm(`Delete "${title}"? This cannot be undone.`)) return;
    try {
      const r = await fetch(`/api/sessions/${b.dataset.del}`, { method: "DELETE" });
      if (!r.ok) throw new Error(`Server returned ${r.status}`);
      if (state.session && state.session.id === b.dataset.del) location.hash = "";
      await shadowRefreshSessions();
      toast("Review deleted");
    } catch (e) { toast("Could not delete: " + e.message); }
  }));
}

async function shadowRefreshSessions() {
  try {
    const r = await fetch("/api/sessions");
    const j = await r.json();
    renderSessions(j.sessions || []);
  } catch { /* keep current list */ }
}

function closeSessions() { $("#sessionsOverlay").classList.add("hidden"); }

$("#btnSessions").addEventListener("click", openSessions);
$("#matterBtn").addEventListener("click", openSessions);
$("#btnCloseSessions").addEventListener("click", closeSessions);
$("#sessionsOverlay").addEventListener("click", (e) => {
  if (e.target === $("#sessionsOverlay")) closeSessions();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#sessionsOverlay").classList.contains("hidden")) closeSessions();
});

/* ------------------------------ navigation ------------------------------ */
$$(".nav-link").forEach((a) => a.addEventListener("click", (e) => {
  e.preventDefault();
  const nav = a.dataset.nav;
  if (nav === "library") return openSessions();
  if (nav === "method") {
    if (state.session) {
      location.hash = "";
      setTimeout(() => document.getElementById("method")?.scrollIntoView({ behavior: "smooth" }), 60);
    } else {
      document.getElementById("method")?.scrollIntoView({ behavior: "smooth" });
    }
    return;
  }
  location.hash = "";
}));
$(".brand").addEventListener("click", (e) => { e.preventDefault(); location.hash = ""; });

/* ------------------------------ toolbar ------------------------------ */
$("#confRange").addEventListener("input", (e) => {
  state.threshold = +e.target.value;
  $("#confVal").textContent = (state.threshold / 100).toFixed(2);
  renderCards();
});

$("#btnNew").addEventListener("click", () => {
  state.files = [];
  state.session = null;
  state.panesOpen = false;
  state.topics = new Map();
  $("#matterInput").value = "";
  renderFileList();
  openPanes(false);
  location.hash = "";
  document.title = "Sworn — Deposition Review";
});

$("#btnAudit").addEventListener("click", exportAudit);
$("#btnExport").addEventListener("click", exportAudit);

function exportAudit() {
  const s = state.session;
  if (!s) return;
  const payload = {
    session: { id: s.id, title: s.title, created_at: s.created_at },
    transcripts: s.transcripts,
    result: s.result,
    reviews: s.reviews,
    exported_at: new Date().toISOString(),
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `sworn-${s.id}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  toast("Audit file downloaded");
}

/* --------------------------- settings drawer --------------------------- */
const BACKEND_META = [
  { id: "auto", title: "Auto", hint: "Prefer the Claude Code CLI, then a reachable OpenCode server, then an OpenCode or Anthropic key." },
  { id: "claude", title: "Claude Code CLI", hint: "Uses the `claude` login already on this machine. No key needed." },
  { id: "anthropic", title: "Anthropic API", hint: "A direct API key, billed to your Anthropic account." },
  { id: "opencode", title: "OpenCode server", hint: "A local `opencode serve` instance, or any reachable server URL." },
  { id: "opencode_api", title: "OpenCode API", hint: "A Zen or Go API key, billed to your OpenCode account. No local server." },
];

let cfg = null;
let draftBackend = "claude";
const keyDraft = { anthropic: "", opencode: "", opencode_api: "" };
const apiDraft = { provider: "" };
const clearing = { anthropic: false, opencode: false, opencode_api: false };

function backendTitle(id) {
  const meta = BACKEND_META.find((b) => b.id === id);
  return meta ? meta.title : id;
}

function targetBackend() {
  if (draftBackend !== "auto") return draftBackend;
  const eff = (cfg && cfg.effective && cfg.effective.backend) || "claude";
  return eff === "none" ? "claude" : eff;
}

function backendFlag(id) {
  const av = (cfg && cfg.effective && cfg.effective.available) || {};
  if (id === "auto") return ["", "at run time"];
  if (id === "claude") return av.claude ? ["ok", "cli found"] : ["bad", "not on path"];
  if (id === "anthropic") {
    if (cfg.settings.anthropic.has_api_key) return ["ok", "key saved"];
    if (cfg.env.anthropic_key) return ["ok", "env key"];
    return ["bad", "no key"];
  }
  if (id === "opencode_api") {
    const st = cfg.settings.opencode_api || {};
    if (st.has_api_key) return ["ok", "key saved"];
    if (cfg.env.opencode_api_key) return ["ok", "env key"];
    return ["bad", "no key"];
  }
  const st = (cfg && cfg.effective && cfg.effective.opencode_state) || "";
  if (st === "unauthorized") return ["bad", "unauthorized"];
  if (st === "ok" || av.opencode) return ["ok", "signed in"];
  return ["bad", "not answering"];
}

function defaultModel(backend, tier) {
  if (backend === "claude") return "CLI default";
  if (backend === "anthropic") {
    return tier === "fast" ? "claude-haiku-4-5" : "claude-sonnet-4-5";
  }
  if (backend === "opencode_api") {
    const st0 = (cfg && cfg.settings && cfg.settings.opencode_api) || {};
    return (apiDraft.provider || st0.provider || "zen") === "go"
      ? "deepseek-v4.1-flash" : "big-pickle";
  }
  return "opencode/claude-haiku-5-5";
}

function captureKeys() {
  const a = $("#anthropicKey");
  if (a) keyDraft.anthropic = a.value;
  const o = $("#opencodeKey");
  if (o) keyDraft.opencode = o.value;
  const p = $("#opencodeApiKey");
  if (p) keyDraft.opencode_api = p.value;
}

function credHtml(target) {
  const st = cfg.settings;
  if (target === "claude") {
    return `<p class="settings-hint">Sworn runs the local <span class="mono">claude -p</span> command with your existing login. Install it once with <span class="mono">npm i -g @anthropic-ai/claude-code</span> and sign in with <span class="mono">claude</span>.</p>`;
  }
  if (target === "anthropic") {
    const saved = st.anthropic.has_api_key;
    const note = clearing.anthropic
      ? `<p class="settings-hint">The saved key is removed on save unless you enter a replacement key.</p>` : "";
    return `<label class="field">
        <span class="field-label">API key${saved ? `<em class="saved-tag">${esc(st.anthropic.api_key_hint)}</em>` : ""}</span>
        <input id="anthropicKey" type="password" autocomplete="off" spellcheck="false"
               placeholder="${saved ? "Saved — leave blank to keep" : "sk-ant-…"}"
               value="${esc(keyDraft.anthropic)}">
      </label>
      ${saved ? `<div class="key-row"><button type="button" id="clearAnthKey" class="link">Remove saved key</button></div>` : ""}
      ${note}
      ${cfg.env.anthropic_key && !saved ? `<p class="settings-hint">An <span class="mono">ANTHROPIC_API_KEY</span> from the environment is in use. A saved key takes precedence.</p>` : ""}
      <details class="cred-details"><summary>Advanced — API base URL</summary>
        <label class="field"><span class="field-label">Base URL<em>optional</em></span>
          <input id="anthropicBase" placeholder="https://api.anthropic.com" autocomplete="off" spellcheck="false"
                 value="${esc(st.anthropic.base_url || "")}"></label>
      </details>`;
  }
  if (target === "opencode") {
    const st0 = st.opencode;
    const savedKey = st0.has_api_key;
    const savedPw = st0.has_password;
    return `<label class="field">
        <span class="field-label">Server URL</span>
        <input id="opencodeUrl" placeholder="http://127.0.0.1:4096" autocomplete="off" spellcheck="false"
               value="${esc(st0.server_url || "")}">
      </label>
      <label class="field">
        <span class="field-label">API key${savedKey ? `<em class="saved-tag">${esc(st0.api_key_hint)}</em>` : ""}</span>
        <input id="opencodeKey" type="password" autocomplete="off" spellcheck="false"
               placeholder="${savedKey ? "Saved — leave blank to keep" : "Bearer token, if your server requires one"}"
               value="${esc(keyDraft.opencode)}">
      </label>
      ${savedKey ? `<div class="key-row"><button type="button" id="clearOcKey" class="link">Remove saved key</button></div>` : ""}
      ${clearing.opencode ? `<p class="settings-hint">The saved key is removed on save unless you enter a replacement key.</p>` : ""}
      <details class="cred-details"><summary>Advanced — basic auth</summary>
        <div class="cred-row">
          <label class="field"><span class="field-label">Username</span>
            <input id="opencodeUser" autocomplete="off" value="${esc(st0.username || "")}"></label>
          <label class="field"><span class="field-label">Password${savedPw ? `<em class="saved-tag">saved</em>` : ""}</span>
            <input id="opencodePw" type="password" autocomplete="new-password"
                   placeholder="${savedPw ? "Leave blank to keep" : "only if required"}"></label>
        </div>
      </details>
      <div class="key-row">
        <button type="button" id="ocLogin" class="btn btn-quiet">Log in</button>
        <span id="ocLoginResult" class="settings-hint" role="status" aria-live="polite"></span>
      </div>
      <p class="settings-hint">Start the server with <span class="mono">opencode serve</span> and sign in once with <span class="mono">opencode auth login</span>. The pipeline reuses that login; the credentials above are only needed if your server enforces auth.</p>`;
  }
  if (target === "opencode_api") {
    const st0 = st.opencode_api || {};
    const saved = st0.has_api_key;
    const provider = apiDraft.provider || st0.provider || "zen";
    return `<div class="cred-row">
        <label class="field"><span class="field-label">Provider</span>
          <select id="opencodeApiProvider">
            <option value="zen"${provider === "zen" ? " selected" : ""}>Zen</option>
            <option value="go"${provider === "go" ? " selected" : ""}>Go</option>
          </select></label>
      </div>
      <label class="field">
        <span class="field-label">API key${saved ? `<em class="saved-tag">${esc(st0.api_key_hint)}</em>` : ""}</span>
        <input id="opencodeApiKey" type="password" autocomplete="off" spellcheck="false"
               placeholder="${saved ? "Saved — leave blank to keep" : "paste your OpenCode Zen or Go key"}"
               value="${esc(keyDraft.opencode_api)}">
      </label>
      ${saved ? `<div class="key-row"><button type="button" id="clearOcApiKey" class="link">Remove saved key</button></div>` : ""}
      ${clearing.opencode_api ? `<p class="settings-hint">The saved key is removed on save unless you enter a replacement key.</p>` : ""}
      <div class="key-row">
        <button type="button" id="ocApiLogin" class="btn btn-quiet">Verify key</button>
        <span id="ocApiLoginResult" class="settings-hint" role="status" aria-live="polite"></span>
      </div>
      <p class="settings-hint">Calls <span class="mono">${provider === "go" ? "opencode.ai/zen/go/v1" : "opencode.ai/zen/v1"}</span> directly with a key from the OpenCode console. An <span class="mono">OPENCODE_API_KEY</span> from the environment also works.</p>`;
  }
  return "";
}

function renderSettings() {
  if (!cfg || !cfg.settings) return;
  const target = targetBackend();
  $("#backendOptions").innerHTML = BACKEND_META.map((b) => {
    const [cls, flag] = backendFlag(b.id);
    const on = draftBackend === b.id;
    return `<label class="opt${on ? " is-on" : ""}" data-backend="${b.id}">
      <input type="radio" name="backend" value="${b.id}"${on ? " checked" : ""}>
      <span class="opt-body">
        <span class="opt-title">${b.title}</span>
        <span class="opt-hint">${b.hint}</span>
      </span>
      <span class="opt-flag ${cls}">${flag}</span>
    </label>`;
  }).join("");

  $$("#backendOptions .opt").forEach((el) => el.addEventListener("click", () => {
    captureKeys();
    draftBackend = el.dataset.backend;
    clearing.anthropic = clearing.opencode = false;
    renderSettings();
  }));

  $("#credFields").innerHTML = credHtml(target);

  const clearA = $("#clearAnthKey");
  if (clearA) clearA.addEventListener("click", () => {
    clearing.anthropic = true;
    keyDraft.anthropic = "";
    renderSettings();
  });
  const clearO = $("#clearOcKey");
  if (clearO) clearO.addEventListener("click", () => {
    clearing.opencode = true;
    keyDraft.opencode = "";
    renderSettings();
  });

  const apiProv = $("#opencodeApiProvider");
  if (apiProv) apiProv.addEventListener("change", () => {
    captureKeys();
    apiDraft.provider = apiProv.value;
    renderSettings();
  });
  const clearApi = $("#clearOcApiKey");
  if (clearApi) clearApi.addEventListener("click", () => {
    clearing.opencode_api = true;
    keyDraft.opencode_api = "";
    renderSettings();
  });

  const ocLogin = $("#ocLogin");
  if (ocLogin) ocLogin.addEventListener("click", async () => {
    const payload = {};
    const url = (($("#opencodeUrl") || {}).value || "").trim();
    if (url) payload.server_url = url;
    const key = (($("#opencodeKey") || {}).value || "").trim();
    if (key) payload.api_key = key;
    const user = (($("#opencodeUser") || {}).value || "").trim();
    if (user) payload.username = user;
    const pw = ($("#opencodePw") || {}).value || "";
    if (pw) payload.password = pw;
    payload.backend = "opencode";
    ocLogin.disabled = true;
    ocLogin.textContent = "Signing in…";
    try {
      const r = await fetch("/api/opencode/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || `Server returned ${r.status}`);
      if (j.ok) {
        cfg = j;
        keyDraft.opencode = "";
        clearing.opencode = false;
        renderSettings();
        checkHealth();
        showTest(true, `OpenCode login ok · ${j.detail}${j.models ? ` · ${j.models} models` : ""}`);
        toast("Signed in to OpenCode");
      } else {
        ocLogin.disabled = false;
        ocLogin.textContent = "Log in";
        const out = $("#ocLoginResult");
        if (out) out.textContent = j.detail || "Login failed";
        showTest(false, `OpenCode login failed · ${j.detail}`);
      }
    } catch (e) {
      ocLogin.disabled = false;
      ocLogin.textContent = "Log in";
      const out = $("#ocLoginResult");
      if (out) out.textContent = e.message;
      showTest(false, `OpenCode login failed · ${e.message}`);
    }
  });

  const ocApiLogin = $("#ocApiLogin");
  if (ocApiLogin) ocApiLogin.addEventListener("click", async () => {
    const payload = { backend: "opencode_api",
      provider: ($("#opencodeApiProvider") || {}).value || "zen" };
    const key = (($("#opencodeApiKey") || {}).value || "").trim();
    if (key) payload.api_key = key;
    ocApiLogin.disabled = true;
    ocApiLogin.textContent = "Verifying…";
    try {
      const r = await fetch("/api/opencode/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.detail || `Server returned ${r.status}`);
      if (j.ok) {
        cfg = j;
        keyDraft.opencode_api = "";
        clearing.opencode_api = false;
        renderSettings();
        checkHealth();
        showTest(true, `OpenCode API key ok · ${j.detail}${j.models ? ` · ${j.models} models` : ""}`);
        toast("OpenCode API key verified");
      } else {
        ocApiLogin.disabled = false;
        ocApiLogin.textContent = "Verify key";
        const out = $("#ocApiLoginResult");
        if (out) out.textContent = j.detail || "Key rejected";
        showTest(false, `OpenCode API key failed · ${j.detail}`);
      }
    } catch (e) {
      ocApiLogin.disabled = false;
      ocApiLogin.textContent = "Verify key";
      const out = $("#ocApiLoginResult");
      if (out) out.textContent = e.message;
      showTest(false, `OpenCode API key failed · ${e.message}`);
    }
  });

  const st = cfg.settings[target] || {};
  $("#modelTarget").textContent = backendTitle(target);
  $("#modelPrimary").value = st.primary_model || "";
  $("#modelFast").value = st.fast_model || "";
  $("#modelPrimary").placeholder = defaultModel(target, "primary");
  $("#modelFast").placeholder = defaultModel(target, "fast");
  loadModels(target);
}

let modelReq = 0;

async function loadModels(backend) {
  const seq = ++modelReq;
  try {
    const r = await fetch(`/api/models?backend=${encodeURIComponent(backend)}`);
    const j = await r.json();
    if (seq !== modelReq) return;
    $("#modelList").innerHTML = (j.models || [])
      .map((m) => `<option value="${esc(m.id)}">${esc(m.label || m.id)}</option>`).join("");
    $("#modelNote").textContent = j.note
      || `${(j.models || []).length} models offered — any model id can be typed.`;
  } catch {
    if (seq !== modelReq) return;
    $("#modelNote").textContent = "Model list unavailable; type a model id.";
  }
}

function showTest(ok, text) {
  const el = $("#testResult");
  el.className = "test-result" + (ok === true ? " ok" : ok === false ? " bad" : "");
  el.textContent = text;
}

async function runTest() {
  showTest(null, "Testing the selected model…");
  try {
    const r = await fetch("/api/settings/test", { method: "POST" });
    const j = await r.json();
    showTest(!!j.ok, j.ok
      ? `Connected · ${j.backend} · ${j.ms} ms`
      : `Failed · ${j.detail}`);
  } catch (e) {
    showTest(false, `Failed · ${e.message}`);
  }
}

function collectSettings() {
  const target = targetBackend();
  const payload = { backend: draftBackend };
  const models = {
    primary_model: $("#modelPrimary").value.trim(),
    fast_model: $("#modelFast").value.trim(),
  };
  if (target === "claude") payload.claude = models;
  if (target === "anthropic") {
    const anth = { ...models, base_url: ($("#anthropicBase") || {}).value?.trim() || "" };
    const key = $("#anthropicKey");
    const typed = key ? key.value.trim() : "";
    if (typed) anth.api_key = typed;
    else if (clearing.anthropic) anth.api_key = "";
    payload.anthropic = anth;
  }
  if (target === "opencode") {
    const oc = { ...models,
      server_url: ($("#opencodeUrl") || {}).value?.trim() || "" };
    const key = $("#opencodeKey");
    const typed = key ? key.value.trim() : "";
    if (typed) oc.api_key = typed;
    else if (clearing.opencode) oc.api_key = "";
    const user = $("#opencodeUser");
    if (user) oc.username = user.value.trim();
    const pw = $("#opencodePw");
    if (pw && pw.value) oc.password = pw.value;
    payload.opencode = oc;
  }
  if (target === "opencode_api") {
    const oc = { ...models,
      provider: ($("#opencodeApiProvider") || {}).value || "zen" };
    const key = $("#opencodeApiKey");
    const typed = key ? key.value.trim() : "";
    if (typed) oc.api_key = typed;
    else if (clearing.opencode_api) oc.api_key = "";
    payload.opencode_api = oc;
  }
  return payload;
}

async function saveSettings(thenTest) {
  const payload = collectSettings();
  const save = $("#btnSaveSettings");
  const test = $("#btnTest");
  save.disabled = test.disabled = true;
  try {
    const r = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.detail || `Server returned ${r.status}`);
    cfg = j;
    keyDraft.anthropic = keyDraft.opencode = keyDraft.opencode_api = "";
    clearing.anthropic = clearing.opencode = clearing.opencode_api = false;
    renderSettings();
    checkHealth();
    toast("Model settings saved");
    if (thenTest) await runTest();
    else showTest(true, `Saved · ${j.effective.label}`);
  } catch (e) {
    showTest(false, `Not saved · ${e.message}`);
  } finally {
    save.disabled = test.disabled = false;
  }
}

async function loadSettings() {
  const previous = cfg;
  $("#credFields").innerHTML = `<p class="settings-hint">Reading settings…</p>`;
  try {
    const r = await fetch("/api/settings");
    if (!r.ok) throw new Error(`Server returned ${r.status}`);
    const next = await r.json();
    cfg = next;
    draftBackend = cfg.settings.backend || "claude";
    keyDraft.anthropic = keyDraft.opencode = keyDraft.opencode_api = "";
    clearing.anthropic = clearing.opencode = clearing.opencode_api = false;
    renderSettings();
  } catch (e) {
    cfg = previous;
    if (cfg && cfg.settings) renderSettings();
    else {
      $("#backendOptions").innerHTML = "";
      $("#credFields").innerHTML = `<p class="settings-hint">Settings could not be loaded. Close this panel and try again.</p>`;
    }
    showTest(false, `Could not read settings: ${e.message}`);
  }
}

async function openSettings() {
  $("#settingsOverlay").classList.remove("hidden");
  showTest(null, "");
  await loadSettings();
}

function closeSettings() {
  $("#settingsOverlay").classList.add("hidden");
}

$("#backendBadge").addEventListener("click", openSettings);
$("#btnCloseSettings").addEventListener("click", closeSettings);
$("#settingsOverlay").addEventListener("click", (e) => {
  if (e.target === $("#settingsOverlay")) closeSettings();
});
$("#settingsForm").addEventListener("submit", (e) => {
  e.preventDefault();
  saveSettings(false);
});
$("#btnTest").addEventListener("click", () => saveSettings(true));
$("#btnModels").addEventListener("click", () => loadModels(targetBackend()));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#settingsOverlay").classList.contains("hidden")) {
    closeSettings();
  }
});

/* ------------------------------ boot ------------------------------ */
$("#btnSync").classList.add("is-on");
checkHealth();
route();
