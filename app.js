const STORAGE_KEY = "dokument-fragebatteri-v1";
const CATEGORIES = {
  logic: { label: "Villkorad logik", container: "logicQuestions", jsonKey: "villkorad_logik" },
  reasoning: { label: "Sammanvägning och resonemang", container: "reasoningQuestions", jsonKey: "sammanvagning" },
};
const QUESTIONS_PER_CATEGORY = 4;
const MIN_DOCS = 3;
const MIN_MULTI_DOC = 2;
const CONDITIONAL_WORDS = /(^|[^\p{L}])(om|när|såvida|förutsatt|undantag|endast|annars|samtidigt|men|dock|villkor|krav|gäller)([^\p{L}]|$)/iu;

const EXAMPLE_QUESTIONS = {
  logic: [
    "Om förutsättning A är uppfylld, men förutsättning B saknas, vilken åtgärd ska då vidtas och varför?",
    "Hur förändras bedömningen om ett undantag från huvudregeln gäller i det aktuella fallet?",
    "Om två olika regelverk är tillämpliga samtidigt, vilka villkor avgör vilket regelverk som ska tillämpas?",
  ],
  reasoning: [
    "Hur bör information från flera olika källor vägas samman för att nå en välgrundad slutsats?",
    "Om två källor ger motstridiga uppgifter, hur bör dessa värderas och vilket beslut är mest rimligt?",
    "Vilken rekommendation bör ges utifrån ett scenario där flera faktorer påverkar beslutet, och hur motiveras rekommendationen?",
  ],
};

const emptyQuestion = () => ({ question: "", answer: "", rationale: "", sources: [] });
const emptyScope = () => ({ focus: "", audience: "", exclude: "", docs: [] });
const emptyState = () => ({
  scope: emptyScope(),
  docs: [],
  questions: {
    logic: Array.from({ length: QUESTIONS_PER_CATEGORY }, emptyQuestion),
    reasoning: Array.from({ length: QUESTIONS_PER_CATEGORY }, emptyQuestion),
  },
});

function load() {
  try {
    return normalize(JSON.parse(localStorage.getItem(STORAGE_KEY))) || emptyState();
  } catch {
    return emptyState();
  }
}

function normalize(data) {
  if (!data || !Array.isArray(data.docs) || !data.questions) return null;
  const fresh = emptyState();
  fresh.scope = { ...emptyScope(), ...(data.scope || {}) };
  if (!Array.isArray(fresh.scope.docs)) fresh.scope.docs = [];
  fresh.docs = data.docs
    .filter((d) => d && d.id && (d.title || d.docNo))
    .map((d) => ({ docNo: "", title: "", text: "", scrubbed: null, piiNote: "", cleared: false, ...d }))
    .map((d) => ({ ...d, cleared: d.cleared && canClear(d) }));
  for (const cat of Object.keys(CATEGORIES)) {
    const list = Array.isArray(data.questions[cat]) ? data.questions[cat] : [];
    fresh.questions[cat] = fresh.questions[cat].map((q, i) => ({ ...q, ...(list[i] || {}) }));
  }
  return fresh;
}

// Originaltext med möjlig persondata sparas aldrig efter att dokumentet rensats.
function persistable(s) {
  return { ...s, docs: s.docs.map((d) => (d.scrubbed !== null ? { ...d, text: "" } : d)) };
}

function save() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(persistable(state)));
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const $ = (id) => document.getElementById(id);
const newId = () => Math.random().toString(36).slice(2, 10);
const docLabel = (d) => [d.docNo, d.title].filter(Boolean).join(" – ");
// Ett dokument med text får godkännas först när det är rensat; ett dokument utan text laddas upp direkt i Gemini.
const canClear = (d) => !d.text || d.scrubbed !== null;
const clearedDocs = () => state.docs.filter((d) => d.cleared && canClear(d));

let state = load();

// ---------- Steg 1: Urval ----------
function addDoc(docNo, title, text) {
  docNo = docNo.trim();
  title = title.trim();
  if (!docNo && !title) return alert("Ange dokumentnummer eller titel.");
  state.docs.push({ id: newId(), docNo, title, text: text.trim(), scrubbed: null, piiNote: "", cleared: false });
  save();
  renderAll();
}

function removeDoc(id) {
  state.docs = state.docs.filter((d) => d.id !== id);
  for (const cat of Object.keys(CATEGORIES)) {
    state.questions[cat].forEach((q) => (q.sources = q.sources.filter((s) => s !== id)));
  }
  save();
  renderAll();
}

function renderDocs() {
  const list = document.getElementById("docList");
  if (!state.docs.length) {
    list.innerHTML = `<li class="muted">Inga dokument valda ännu (minst ${MIN_DOCS} krävs).</li>`;
    return;
  }
  list.innerHTML = state.docs
    .map(
      (d) => `<li>
        <div class="doc-head">
          <strong>${escapeHtml(docLabel(d))}</strong>
          <button class="secondary" data-remove-doc="${d.id}">Ta bort</button>
        </div>
        ${d.text ? `<details><summary class="muted">${d.text.length} tecken – visa text</summary><pre>${escapeHtml(d.text)}</pre></details>` : ""}
      </li>`
    )
    .join("");
}

// ---------- Steg 2: Informationskontroll (persondatarensning via LiteLLM) ----------
// Rensningen tar ett dokument i taget och skickar det i delar. Varje anrop har bara instruktionen och en del – ingen tidigare
// del, inget tidigare dokument och ingen chatthistorik – så kontexten börjar om för varje del. Svarar modellen att delen är för
// lång, eller blir svaret avkortat, delas delen på mitten och skickas igen, ned till PII_MIN_CHUNK tecken.
const PII_CHUNK = 2500; // tecken per del (ungefär 700–900 token in och lika mycket ut), delat på stycke-, rad- och meningsgränser
const PII_MIN_CHUNK = 300;
const PII_PROMPT = `Du avidentifierar text från styrande dokument.
Ersätt ALLA personuppgifter med platshållare:
- personnamn → [NAMN]
- personnummer och samordningsnummer → [PERSONNUMMER]
- e-postadresser → [E-POST]
- telefonnummer → [TELEFON]
- hemadresser och postadresser till personer → [ADRESS]
- anställnings-, användar- och signaturid (t.ex. "ABC123") → [ID]
- annan uppgift som kan identifiera en enskild person → [PERSONUPPGIFT]
Behåll allt annat ordagrant: rubriker, numrering, krav, regler, belopp, datum, dokumentnummer, myndighets- och organisationsnamn samt roller och befattningar (t.ex. "avdelningschef", "projektledare").
Sammanfatta, översätt eller kommentera inte. Svara ENDAST med den rensade texten.`;
// Efterkontroll: det som modellen missar av tydliga mönster ersätts även lokalt.
const PII_PATTERNS = [
  ["[PERSONNUMMER]", /\b(?:19|20)?\d{2}(?:0[1-9]|1[0-2])(?:[0-2]\d|3[01]|[6-8]\d|9[01])[-+]?\d{4}\b/g],
  ["[E-POST]", /\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b/g],
  ["[TELEFON]", /(?:\+46|\b0)[\s-]?\d{1,3}[\s-]?\d{2,3}[\s-]?\d{2}[\s-]?\d{2}\b/g],
];

// All AI går via LiteLLM med fast modell. URL och nyckel anges i DOKUMENT-analys-panelen (eller i länken, se applyLinkParams) och sparas i webbläsaren
// (nyckeln visas inte). Anslutningen testas mot modellen direkt när någon av dem läggs in.
const LOCAL_MODEL = "gemma-4-31B-it";
const readKey = () => assistant?.settings?.local_key || "";
const readUrl = () => assistant?.settings?.local_endpoint || "";
const piiConfig = () => ({ endpoint: readUrl(), key: readKey() });
const currentPiiModel = () => LOCAL_MODEL;
const resolvePiiModel = async () => LOCAL_MODEL;

const keyState = Object.assign(document.createElement("div"), { className: "ai-litellm" });
function setKeyState(text, cls = "") { keyState.textContent = text; keyState.className = "ai-litellm " + cls; }
function renderPiiInfo() {
  if (!readUrl()) setKeyState("Klistra in URL ovan.", "err");
  else if (!readKey()) setKeyState("Ange Nyckel ovan.", "err");
}

async function testKey() {
  if (!readUrl() || !readKey()) return renderPiiInfo();
  setKeyState("Testar mot " + LOCAL_MODEL + "…");
  try {
    const data = await readJsonResponse(await fetch(piiUrl("/models"), { headers: piiHeaders() }));
    const models = data.data || data.models || [];
    const ids = models.map((m) => m.id || m.name);
    if (!ids.includes(LOCAL_MODEL)) return setKeyState(`Nyckeln fungerar, men ${LOCAL_MODEL} saknas i LiteLLM.`, "err");
    setKeyState(`✓ Ansluten – ${LOCAL_MODEL} finns.`, "ok");
    const ctx = await contextSize(models.find((m) => (m.id || m.name) === LOCAL_MODEL));
    if (ctx) setKeyState(`✓ Ansluten – ${LOCAL_MODEL} finns, kontext ${formatTokens(ctx)}.`, "ok");
  } catch (err) {
    setKeyState("✗ " + err.message, "err");
  }
}

/** Modellens kontextstorlek i token, om servern anger den: max_model_len i /models (vLLM direkt), annars
    max_input_tokens eller max_tokens i LiteLLM:s /model/info (bara om de är angivna där). null = okänd. */
async function contextSize(listed) {
  const direct = Number(listed?.max_model_len);
  if (direct > 0) return direct;
  const root = piiConfig().endpoint.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
  for (const url of [root + "/model/info", root.replace(/\/v1$/, "") + "/model/info"]) {
    try {
      const info = await readJsonResponse(await fetch(url, { headers: piiHeaders() }));
      const entry = (info.data || []).find((m) => m.model_name === LOCAL_MODEL);
      const n = Number(entry?.model_info?.max_input_tokens || entry?.model_info?.max_tokens);
      if (n > 0) return n;
      if (entry) return null;
    } catch { /* inte LiteLLM, eller sökvägen finns inte – prova nästa */ }
  }
  return null;
}
const formatTokens = (n) => n % 1024 === 0 ? `${n / 1024}K token` : `${n.toLocaleString("sv-SE")} token`;

function requireKey() {
  if (readUrl() && readKey()) return;
  assistant?.focusKey();
  throw new Error(readUrl() ? "Ange Nyckel i DOKUMENT-analys först." : "Klistra in URL i DOKUMENT-analys först.");
}

const piiUrl = (path) => piiConfig().endpoint.replace(/\/+$/, "").replace(/\/chat\/completions$/, "") + path;
const piiHeaders = () => ({ "content-type": "application/json", ...(piiConfig().key ? { authorization: "Bearer " + piiConfig().key } : {}) });

async function readJsonResponse(res) {
  const raw = await res.text();
  let data = null;
  try { data = JSON.parse(raw); } catch { /* inte JSON */ }
  if (res.status === 401 || res.status === 403) throw new Error("Nyckeln saknas eller är fel – ange Nyckel i DOKUMENT-analys.");
  if (!res.ok) {
    const msg = data?.error?.message || data?.error || raw.slice(0, 300) || res.statusText;
    throw new Error(`HTTP ${res.status}: ${typeof msg === "string" ? msg : JSON.stringify(msg)}`);
  }
  if (!data) throw new Error("Svaret var inte JSON: " + raw.slice(0, 200));
  return data;
}

/** Delar texten i delar om högst size tecken: helst mellan stycken, annars mellan rader, meningar och ord.
    Delarna satta ihop ger exakt den ursprungliga texten. */
function splitChunks(text, size = PII_CHUNK) {
  const seps = [/(\n\s*\n)/, /(\n)/, /(?<=[.!?:;])(\s+)/, /(\s+)/];
  const pack = (t, level) => {
    if (t.length <= size) return [t];
    if (level >= seps.length) {
      const out = [];
      for (let i = 0; i < t.length; i += size) out.push(t.slice(i, i + size));
      return out;
    }
    const out = [];
    let cur = "";
    for (const part of t.split(seps[level])) {
      if (cur && cur.length + part.length > size) { out.push(cur); cur = ""; }
      if (part.length > size) out.push(...pack(part, level + 1));
      else cur += part;
    }
    if (cur) out.push(cur);
    return out;
  };
  return pack(text, 0);
}

function stripModelWrapping(s) {
  return s.replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/^\s*```[a-z]*\n?/i, "").replace(/\n?```\s*$/, "");
}

function applyPatterns(text) {
  let hits = 0;
  for (const [label, re] of PII_PATTERNS) text = text.replace(re, () => (hits++, label));
  return { text, hits };
}

// Fel som betyder att delen inte rymdes i modellens kontext.
const isContextError = (err) => /context|too long|too many tokens|maximum.{0,40}tokens?|max_tokens|token limit|exceed/i.test(err?.message || "");

/** Rensar en del i ett eget anrop, utan tidigare kontext. Rymdes den inte, delas den och delarna rensas var för sig. */
async function scrubChunk(chunk, model, signal, progress) {
  if (!chunk.trim()) { progress.done++; return chunk; }
  const smaller = async () => {
    const parts = splitChunks(chunk, Math.ceil(chunk.length / 2));
    progress.total += parts.length - 1;
    const out = [];
    for (const part of parts) out.push(await scrubChunk(part, model, signal, progress));
    return out.join("");
  };
  progress.show();
  let data;
  try {
    data = await readJsonResponse(await fetch(piiUrl("/chat/completions"), {
      method: "POST", headers: piiHeaders(), signal,
      body: JSON.stringify({ model, temperature: 0,
        messages: [{ role: "system", content: PII_PROMPT }, { role: "user", content: chunk }] }),
    }));
  } catch (err) {
    if (isContextError(err) && chunk.length > PII_MIN_CHUNK) return smaller();
    if (isContextError(err)) throw new Error(`Även en del på ${chunk.length} tecken är för lång för ${model} – kontextfönstret i LiteLLM är för litet. (${err.message})`);
    throw err;
  }
  const choice = data.choices?.[0];
  const answer = choice?.message?.content;
  if (typeof answer !== "string") throw new Error("Oväntat svar från modellen.");
  if (choice.finish_reason === "length") {
    if (chunk.length > PII_MIN_CHUNK) return smaller();
    throw new Error(`Svaret blev avkortat även för en del på ${chunk.length} tecken – kontextfönstret eller max_tokens i LiteLLM är för litet.`);
  }
  progress.done++;
  // Behåll styckebrytningar mellan delarna.
  const lead = chunk.match(/^\s*/)[0], tail = chunk.match(/\s*$/)[0];
  return lead + stripModelWrapping(answer).trim() + tail;
}

async function scrubText(text, signal, onProgress) {
  requireKey();
  const model = currentPiiModel() || await resolvePiiModel();
  const chunks = splitChunks(text);
  const progress = { done: 0, total: chunks.length, show() { onProgress?.(this.done + 1, this.total); } };
  const out = [];
  for (const chunk of chunks) out.push(await scrubChunk(chunk, model, signal, progress));
  const joined = out.join("");
  const { text: scrubbed, hits } = applyPatterns(joined);
  const placeholders = (scrubbed.match(/\[(NAMN|PERSONNUMMER|E-POST|TELEFON|ADRESS|ID|PERSONUPPGIFT)\]/g) || []).length;
  const notes = [`${placeholders} uppgifter ersatta`];
  if (hits) notes.push(`${hits} fångade av efterkontrollen`);
  if (scrubbed.length < text.length * 0.6) notes.push("texten blev betydligt kortare – kontrollera att inget innehåll fallit bort");
  return { scrubbed, note: notes.join(" · ") };
}

// ---------- Dokumentnummer och titel ur texten (lokal LLM) ----------
const META_PROMPT = `Du läser början av ett styrande dokument.
Svara ENDAST med JSON: {"nummer": "...", "titel": "..."}
- "nummer": dokumentets nummer eller beteckning exakt som det står, annars "".
- "titel": dokumentets titel exakt som den står, utan nummer, version eller datum, annars "".
Hitta inte på något.`;
const oneLine = (s, max) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

async function extractMeta(text, signal) {
  const head = text.slice(0, PII_CHUNK);
  requireKey();
  const model = currentPiiModel() || await resolvePiiModel();
  const data = await readJsonResponse(await fetch(piiUrl("/chat/completions"), {
    method: "POST", headers: piiHeaders(), signal,
    body: JSON.stringify({ model, temperature: 0,
      messages: [{ role: "system", content: META_PROMPT }, { role: "user", content: head }] }),
  }));
  const answer = stripModelWrapping(data.choices?.[0]?.message?.content || "");
  let parsed = {};
  try { parsed = JSON.parse(answer.slice(answer.indexOf("{"), answer.lastIndexOf("}") + 1)); } catch { /* fall back below */ }
  return { docNo: oneLine(parsed.nummer, 80), title: oneLine(parsed.titel || parsed.title, 200) };
}

let metaBusy = false;
async function fillMetaFromText({ overwrite = false } = {}) {
  const text = $("docText").value.trim(), status = $("metaStatus");
  if (!text) { status.textContent = "Klistra in text först."; return; }
  if (metaBusy) return;
  metaBusy = true;
  status.textContent = "Läser ut dokumentnummer och titel…";
  try {
    const { docNo, title } = await extractMeta(text);
    if (docNo && (overwrite || !$("docId").value.trim())) $("docId").value = docNo;
    if (title && (overwrite || !$("docTitle").value.trim())) $("docTitle").value = title;
    status.textContent = docNo || title ? `Hittade ${[docNo, title].filter(Boolean).join(" – ")}. Kontrollera.` : "Hittade varken nummer eller titel.";
  } catch (err) {
    status.textContent = err.message;
  } finally {
    metaBusy = false;
  }
}

async function fillDocMeta(docs) {
  for (const doc of docs) {
    try {
      const { docNo, title } = await extractMeta(doc.text);
      if (docNo) doc.docNo = docNo;
      if (title) doc.title = title;
    } catch { /* nummer och titel kan anges för hand */ }
    save();
    renderAll();
  }
}

let piiBusy = null;
async function scrubDocs(ids) {
  if (piiBusy) return;
  piiBusy = new AbortController();
  const status = $("piiStatus");
  try {
    for (const [n, id] of ids.entries()) {
      const doc = state.docs.find((d) => d.id === id);
      if (!doc || !doc.text) continue;
      const label = `Rensar ${docLabel(doc)} (dokument ${n + 1}/${ids.length})`;
      status.textContent = label + "…";
      const { scrubbed, note } = await scrubText(doc.text, piiBusy.signal,
        (part, parts) => { status.textContent = parts > 1 ? `${label}, del ${part}/${parts}…` : label + "…"; });
      Object.assign(doc, { scrubbed, piiNote: note, cleared: false });
      save();
      renderClearance();
    }
    status.textContent = "Klart – granska den rensade texten och godkänn.";
  } catch (err) {
    status.textContent = "Fel: " + (err instanceof TypeError
      ? `${err.message}. Når inte LiteLLM – kontrollera nätverk/VPN och att endpointen tillåter denna origin (CORS).`
      : err.message);
  } finally {
    piiBusy = null;
    renderPrompts();
    runChecks();
  }
}

// ---------- Vad rensningen ändrade (diff) ----------
// Originaltexten finns bara i minnet tills sidan laddas om (den sparas inte), så ändringarna kan visas fram till dess.
const PII_PLACEHOLDER = /\[(NAMN|PERSONNUMMER|E-POST|TELEFON|ADRESS|ID|PERSONUPPGIFT)\]/g;
// Ord (med punkt, @, bindestreck och liknande inuti, så att e-post och nummer blir ett ord), blanksteg och enstaka tecken.
const diffTokens = (t) => t.match(/\s+|[\p{L}\p{N}](?:[\p{L}\p{N}@._+\-/]*[\p{L}\p{N}])?|[^\s]/gu) || [];

/** Myers-diff på två listor. Ger [[typ, element], …] med typ "eq", "del" eller "ins", eller null efter maxD ändringar. */
function myers(a, b, maxD) {
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf), n = A.length, m = B.length;
  const D = Math.min(n + m, maxD), off = D + 1, v = new Int32Array(2 * D + 3), trace = [];
  let found = -1;
  outer: for (let d = 0; d <= D; d++) {
    trace.push(v.slice(off - d - 1, off + d + 2)); // bara diagonalerna -d-1 … d+1 behövs för att gå tillbaka
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[x] === B[y]) { x++; y++; }
      v[off + k] = x;
      if (x >= n && y >= m) { found = d; break outer; }
    }
  }
  if (found < 0) return null;
  const edits = [];
  let x = n, y = m;
  for (let d = found; d > 0; d--) {
    const vp = trace[d], k = x - y, at = (kk) => vp[kk + d + 1];
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(prevK), py = px - prevK;
    while (x > px && y > py) { edits.push(["eq", A[--x]]); y--; }
    if (x === px) edits.push(["ins", B[--y]]); else edits.push(["del", A[--x]]);
  }
  while (x > 0 && y > 0) { edits.push(["eq", A[--x]]); y--; }
  return [...a.slice(0, pre).map((t) => ["eq", t]), ...edits.reverse(), ...a.slice(a.length - suf).map((t) => ["eq", t])];
}

/** Diff i steg, så att även långa dokument med många ändringar går fort: först per stycke, i ändrade stycken per rad,
    sedan per mening och sist per ord. Ger [{type: "eq"|"del"|"ins", text}] eller null om texterna skiljer sig för mycket. */
const DIFF_LEVELS = [/(\n\s*\n)/, /(\n)/, /(?<=[.!?:;])(\s+)/];
function diffWords(before, after) {
  const ops = [];
  let failed = false;
  const push = (type, text) => { const last = ops[ops.length - 1]; if (last?.type === type) last.text += text; else if (text) ops.push({ type, text }); };
  const block = (del, ins, level) => {
    const parts = level < DIFF_LEVELS.length
      ? myers(del.split(DIFF_LEVELS[level]), ins.split(DIFF_LEVELS[level]), 4000)
      : myers(diffTokens(del), diffTokens(ins), 4000);
    if (!parts) { failed = true; push("del", del); push("ins", ins); return; }
    for (let i = 0; i < parts.length;) {
      if (parts[i][0] === "eq") { push("eq", parts[i++][1]); continue; }
      let d = "", n = "";
      for (; i < parts.length && parts[i][0] !== "eq"; i++) parts[i][0] === "del" ? (d += parts[i][1]) : (n += parts[i][1]);
      if (level < DIFF_LEVELS.length && d && n) block(d, n, level + 1);
      else { push("del", d); push("ins", n); }
    }
  };
  block(before, after, 0);
  return failed && ops.length <= 2 ? null : ops;
}

/** Ändringarna som ställen: borttaget, inlagt och lite text före och efter. Ändringar som bara gäller blanksteg räknas inte. */
function piiChanges(before, after, ctx = 50) {
  const ops = diffWords(before, after);
  if (!ops) return null;
  const changes = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type === "eq") continue;
    const ch = { del: "", ins: "", before: (ops[i - 1]?.text.slice(-ctx) || "").split("\n").pop() };
    // Ett ställe fortsätter över blanksteg mellan två ändringar, t.ex. "Anna Svensson" → "[NAMN]".
    for (; i < ops.length; i++) {
      const o = ops[i];
      if (o.type === "eq" && !(/^\s+$/.test(o.text) && ops[i + 1] && ops[i + 1].type !== "eq")) break;
      if (o.type !== "ins") ch.del += o.text;
      if (o.type !== "del") ch.ins += o.text;
    }
    ch.after = (ops[i]?.text.slice(0, ctx) || "").split("\n")[0];
    i--;
    if (ch.del.trim() === ch.ins.trim()) continue;
    const kinds = [...ch.ins.matchAll(PII_PLACEHOLDER)].map((x) => x[1]);
    ch.kind = kinds.length && !ch.ins.replace(PII_PLACEHOLDER, "").replace(/[\s\p{P}]/gu, "") ? [...new Set(kinds)].join(", ") : "";
    changes.push(ch);
  }
  return changes;
}

const MAX_SHOWN_CHANGES = 400;
function renderDiff(box, doc) {
  const changes = piiChanges(doc.text, doc.scrubbed);
  if (!changes) { box.innerHTML = '<p class="warn-text">Texterna skiljer sig för mycket för att visas som ändringar – granska den rensade texten.</p>'; return; }
  if (!changes.length) { box.innerHTML = '<p class="muted">Inget ändrades.</p>'; return; }
  const counts = {};
  changes.forEach((c) => (c.kind || "?").split(", ").forEach((k) => { counts[k] = (counts[k] || 0) + 1; }));
  const other = counts["?"] || 0;
  delete counts["?"];
  const summary = Object.entries(counts).map(([k, n]) => `${k} ${n}`).join(" · ");
  const shown = changes.slice(0, MAX_SHOWN_CHANGES);
  box.innerHTML = `<p class="diff-summary">${changes.length} ${changes.length === 1 ? "ändring" : "ändringar"}${summary ? ": " + escapeHtml(summary) : ""}${other
      ? ` · <span class="warn-text">${other} ${other === 1 ? "annan ändring" : "andra ändringar"} – kontrollera att inget innehåll har ändrats</span>` : ""}</p>
    <ol class="diff-list">${shown.map((c) => `<li${c.kind ? "" : ' class="other"'}>${c.kind ? "" : '<span class="tag warn">annan ändring</span> '}<span class="ctx">${
      escapeHtml(c.before.replace(/\s+/g, " "))}</span>${c.del ? `<del>${escapeHtml(c.del)}</del>` : ""}${c.ins ? `<ins>${escapeHtml(c.ins)}</ins>` : ""}<span class="ctx">${
      escapeHtml(c.after.replace(/\s+/g, " "))}</span></li>`).join("")}</ol>
    ${changes.length > shown.length ? `<p class="muted">… och ${changes.length - shown.length} till.</p>` : ""}`;
}
function refreshDiff(id) {
  const box = document.querySelector(`details[data-diff="${id}"][open] .diff`);
  const doc = state.docs.find((d) => d.id === id);
  if (box && doc?.text && doc.scrubbed !== null) renderDiff(box, doc);
}

function renderClearance() {
  const list = $("clearanceList");
  if (!state.docs.length) {
    list.innerHTML = '<li class="muted">Välj dokument i steg 1 först.</li>';
    return;
  }
  list.innerHTML = state.docs.map((d) => {
    const status = !d.text && d.scrubbed === null ? "Ingen text i appen – laddas upp direkt i Gemini Notebook."
      : d.scrubbed === null ? "Ej rensad."
      : `Rensad: ${escapeHtml(d.piiNote || "")}`;
    const warn = d.scrubbed === null && d.text ? ' class="warn-text"' : ' class="muted"';
    return `<li>
      <div class="doc-head"><strong>${escapeHtml(docLabel(d))}</strong>
        <span class="row">
          ${d.text ? `<button class="secondary" data-scrub="${d.id}">${d.scrubbed === null ? "Rensa persondata" : "Rensa igen"}</button>` : ""}
          ${d.scrubbed !== null ? `<button class="secondary" data-download="${d.id}">Ladda ner rensad .txt</button>` : ""}
        </span></div>
      <span${warn}>${status}</span>
      ${d.scrubbed !== null ? (d.text ? `<details data-diff="${d.id}"><summary>Visa vad som ändrats</summary><div class="diff"></div></details>`
        : '<span class="muted">Ändringarna kan inte visas: originaltexten sparas inte och finns inte kvar sedan sidan laddades om.</span>') : ""}
      ${d.scrubbed !== null ? `<details><summary class="muted">Granska och rätta rensad text</summary>
        <textarea rows="8" data-scrubbed="${d.id}">${escapeHtml(d.scrubbed)}</textarea></details>` : ""}
      <label class="clear"><input type="checkbox" data-clear="${d.id}" ${d.cleared ? "checked" : ""} ${canClear(d) ? "" : "disabled"}>
        Granskad – informationen är ok att ladda upp i extern tjänst</label>
    </li>`;
  }).join("");
}

// ---------- Avgränsning ----------
// Avgränsar vilka dokument och vilket område frågorna ska handla om. Används i metaprompten, Gemini-prompten och AI-panelen.
const scopeDocs = () => {
  const ids = state.scope.docs.filter((id) => clearedDocs().some((d) => d.id === id));
  return ids.length ? clearedDocs().filter((d) => ids.includes(d.id)) : clearedDocs();
};
const hasScope = () => !!(state.scope.focus.trim() || state.scope.audience.trim() || state.scope.exclude.trim()
  || (state.scope.docs.length && scopeDocs().length < clearedDocs().length));

function scopeText() {
  const { focus, audience, exclude } = state.scope, lines = [];
  if (focus.trim()) lines.push(`- Frågorna ska handla om: ${focus.trim()}`);
  if (audience.trim()) lines.push(`- Frågorna ska vara relevanta för: ${audience.trim()}`);
  if (exclude.trim()) lines.push(`- Ställ inga frågor om: ${exclude.trim()}`);
  if (scopeDocs().length < clearedDocs().length) lines.push(`- Använd bara dessa dokument: ${scopeDocs().map(docLabel).join("; ")}`);
  return lines.length ? `\nAvgränsning (gäller alla frågor):\n${lines.join("\n")}\n` : "";
}
const scopeLabel = () => [state.scope.focus.trim(), state.scope.audience.trim() && "för " + state.scope.audience.trim(),
  state.scope.exclude.trim() && "ej " + state.scope.exclude.trim(),
  scopeDocs().length < clearedDocs().length && `${scopeDocs().length} av ${clearedDocs().length} dokument`].filter(Boolean).join(" · ");

function renderScope() {
  for (const k of ["focus", "audience", "exclude"]) if (document.activeElement !== $("scope_" + k)) $("scope_" + k).value = state.scope[k];
  const docs = clearedDocs();
  $("scopeDocs").innerHTML = docs.length ? docs.map((d) => `<label><input type="checkbox" data-scope-doc="${d.id}"
    ${!state.scope.docs.length || state.scope.docs.includes(d.id) ? "checked" : ""}> ${escapeHtml(docLabel(d))}</label>`).join("")
    : `<span class="muted">Godkänn dokument i steg 2 först.</span>`;
  $("scopeSummary").textContent = hasScope() ? "Avgränsat: " + scopeLabel() : "Ingen avgränsning – hela underlaget används.";
}

// ---------- Steg 3–4: Prompter ----------
function docListForPrompt() {
  const docs = scopeDocs();
  return docs.length ? docs.map((d) => `- ${docLabel(d)}`).join("\n") : "- (inga godkända dokument ännu)";
}

const exampleList = (cat) => EXAMPLE_QUESTIONS[cat].map((q) => `  - ${q}`).join("\n");

function buildGeminiPrompt() {
  return `Du är en expert på styrande dokument. Använd ENDAST de uppladdade källorna:
${docListForPrompt()}
${scopeText()}
Uppgift: Skapa ett frågebatteri för att testa en AI-assistents förmåga att tolka dokumenten. Skapa exakt ${QUESTIONS_PER_CATEGORY} frågor av varje typ, med förväntade svar.

Typ 1 – Villkorad logik (${QUESTIONS_PER_CATEGORY} frågor)
- Realistiska scenarier där AI:n måste tolka och tillämpa villkor, krav, regler eller undantag.
- Kräv logiskt tänkande när förutsättningar förändras eller flera krav uppfylls samtidigt.
- Exempel på frågetyper:
${exampleList("logic")}

Typ 2 – Sammanvägning och resonemang (${QUESTIONS_PER_CATEGORY} frågor)
- Komplexa frågor där AI:n måste kombinera information, väga samman krav och dra välgrundade slutsatser.
- Minst ${MIN_MULTI_DOC} frågor ska kräva information från flera dokument.
- Exempel på frågetyper:
${exampleList("reasoning")}

Krav:
- Frågorna ska vara konkreta, utgå från verkliga regler i dokumenten och ha ett entydigt förväntat svar.
- Ange i motiveringen vilka avsnitt/krav som avgör svaret.
- Hitta inte på regler som inte står i källorna.${hasScope() ? "\n- Håll alla frågor inom avgränsningen ovan." : ""}

Svara ENDAST med giltig JSON i exakt detta format:
{
  "villkorad_logik": [
    {"fraga": "...", "forvantat_svar": "...", "motivering": "...", "kallor": ["dokumentnummer"]}
  ],
  "sammanvagning": [
    {"fraga": "...", "forvantat_svar": "...", "motivering": "...", "kallor": ["dokumentnummer", "dokumentnummer"]}
  ]
}`;
}

function buildMetaPrompt() {
  return `Du är expert på promptdesign. Skriv en optimerad prompt som jag ska klistra in i Google Gemini Notebook (NotebookLM), där följande styrande dokument är uppladdade som källor:
${docListForPrompt()}
${scopeText()}
Målet med prompten: Gemini ska skapa ett frågebatteri med ${QUESTIONS_PER_CATEGORY} frågor om "villkorad logik" och ${QUESTIONS_PER_CATEGORY} frågor om "sammanvägning och resonemang", med förväntade svar, för att testa en AI-assistents förmåga att tolka dokumenten.

Villkorad logik: realistiska scenarier där AI:n måste tolka och tillämpa villkor, krav, regler eller undantag, och resonera logiskt när förutsättningar ändras eller flera krav uppfylls samtidigt. Exempel:
${exampleList("logic")}

Sammanvägning och resonemang: komplexa frågor där AI:n måste kombinera information, väga samman krav och dra välgrundade slutsatser. Minst ${MIN_MULTI_DOC} frågor ska kräva information från flera dokument. Exempel:
${exampleList("reasoning")}

Prompten du skriver måste:
- instruera Gemini att endast använda de uppladdade källorna och inte hitta på regler,${hasScope() ? "\n- återge avgränsningen ovan och kräva att alla frågor håller sig inom den," : ""}
- kräva en motivering med hänvisning till avsnitt/krav för varje svar,
- kräva att svaret ENDAST är giltig JSON i detta format:
{"villkorad_logik":[{"fraga":"","forvantat_svar":"","motivering":"","kallor":[""]}],"sammanvagning":[{"fraga":"","forvantat_svar":"","motivering":"","kallor":[""]}]}

Svara endast med den färdiga prompten.`;
}

function renderPrompts() {
  document.getElementById("metaPrompt").value = buildMetaPrompt();
  document.getElementById("geminiPrompt").value = buildGeminiPrompt();
}

// Matchar Geminis källangivelser (dokumentnummer eller titel) mot valda dokument.
function matchSources(refs) {
  const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
  const ids = new Set();
  for (const ref of Array.isArray(refs) ? refs : [refs]) {
    const r = norm(ref || "");
    if (!r) continue;
    const doc = state.docs.find(
      (d) => (d.docNo && (r.includes(norm(d.docNo)) || norm(d.docNo).includes(r))) ||
             (d.title && (r.includes(norm(d.title)) || norm(d.title).includes(r)))
    );
    if (doc) ids.add(doc.id);
  }
  return [...ids];
}

function parseGeminiResponse(text) {
  const cleaned = text.replace(/```(?:json)?/gi, "").trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Hittade ingen JSON i svaret.");
  return batteryFromJson(JSON.parse(cleaned.slice(start, end + 1)));
}

const isBatteryJson = (obj) =>
  !!obj && Object.values(CATEGORIES).every(({ jsonKey }) => Array.isArray(obj[jsonKey]));

function batteryFromJson(data) {
  const result = {};
  for (const [cat, { jsonKey, label }] of Object.entries(CATEGORIES)) {
    const list = data[jsonKey];
    if (!Array.isArray(list)) throw new Error(`Nyckeln "${jsonKey}" (${label}) saknas.`);
    result[cat] = list.slice(0, QUESTIONS_PER_CATEGORY).map((q) => ({
      question: String(q.fraga ?? ""),
      answer: String(q.forvantat_svar ?? ""),
      rationale: String(q.motivering ?? ""),
      sources: matchSources(q.kallor ?? []),
    }));
    while (result[cat].length < QUESTIONS_PER_CATEGORY) result[cat].push(emptyQuestion());
  }
  return result;
}

// ---------- Steg 5: Frågebatteri ----------
function renderQuestions() {
  for (const [cat, { container }] of Object.entries(CATEGORIES)) {
    document.getElementById(container).innerHTML = state.questions[cat].map((q, i) => questionCard(cat, i, q)).join("");
  }
  updateBadges();
}

function questionCard(cat, i, q) {
  const sources = state.docs.length
    ? state.docs
        .map(
          (d) => `<label><input type="checkbox" data-cat="${cat}" data-i="${i}" data-source="${d.id}"
            ${q.sources.includes(d.id) ? "checked" : ""}> ${escapeHtml(docLabel(d))}</label>`
        )
        .join("")
    : '<span class="muted">Välj dokument i steg 1.</span>';
  return `<div class="question">
    <h3>Fråga ${i + 1} <span class="badge" id="badge-${cat}-${i}"></span></h3>
    <label>Fråga / scenario</label>
    <textarea rows="3" data-cat="${cat}" data-i="${i}" data-field="question">${escapeHtml(q.question)}</textarea>
    <label>Förväntat svar</label>
    <textarea rows="3" data-cat="${cat}" data-i="${i}" data-field="answer">${escapeHtml(q.answer)}</textarea>
    <label>Motivering (vilka villkor/avsnitt som avgör)</label>
    <textarea rows="2" data-cat="${cat}" data-i="${i}" data-field="rationale">${escapeHtml(q.rationale)}</textarea>
    <label>Källdokument</label>
    <div class="sources">${sources}</div>
  </div>`;
}

function questionIssues(cat, q) {
  const issues = [];
  if (!q.question.trim()) issues.push("fråga saknas");
  if (!q.answer.trim()) issues.push("svar saknas");
  if (state.docs.length && !q.sources.length) issues.push("ingen källa");
  if (cat === "logic" && q.question.trim() && !CONDITIONAL_WORDS.test(q.question)) issues.push("inget tydligt villkor");
  return issues;
}

function updateBadges() {
  for (const cat of Object.keys(CATEGORIES)) {
    state.questions[cat].forEach((q, i) => {
      const badge = document.getElementById(`badge-${cat}-${i}`);
      if (!badge) return;
      const issues = questionIssues(cat, q);
      badge.className = "badge " + (issues.length ? "warn" : "ok");
      badge.textContent = issues.length ? issues.join(", ") : "klar" + (q.sources.length >= 2 ? " · flera dokument" : "");
    });
  }
}

function runChecks() {
  const checks = checkResults();
  document.getElementById("checks").innerHTML = checks
    .map((c) => `<li class="${c.ok ? "ok" : "fail"}">${escapeHtml(c.text)}</li>`)
    .join("");
}

function checkResults() {
  const checks = [];
  checks.push({ ok: state.docs.length >= MIN_DOCS, text: `Urval: ${state.docs.length} dokument valda (minst ${MIN_DOCS})` });
  const unscrubbed = state.docs.filter((d) => !canClear(d)).length;
  checks.push({ ok: unscrubbed === 0, text: `Persondatarensning: ${state.docs.length - unscrubbed}/${state.docs.length} dokument rensade` });
  checks.push({
    ok: state.docs.length > 0 && clearedDocs().length === state.docs.length,
    text: `Informationskontroll: ${clearedDocs().length}/${state.docs.length} dokument godkända för extern tjänst`,
  });
  for (const [cat, { label }] of Object.entries(CATEGORIES)) {
    const done = state.questions[cat].filter((q) => q.question.trim() && q.answer.trim()).length;
    checks.push({ ok: done === QUESTIONS_PER_CATEGORY, text: `${label}: ${done}/${QUESTIONS_PER_CATEGORY} frågor med förväntat svar` });
  }
  const withCondition = state.questions.logic.filter((q) => CONDITIONAL_WORDS.test(q.question)).length;
  checks.push({
    ok: withCondition === QUESTIONS_PER_CATEGORY,
    text: `Villkorad logik: ${withCondition}/${QUESTIONS_PER_CATEGORY} frågor innehåller villkor, krav, regler eller undantag`,
  });
  const multiDoc = state.questions.reasoning.filter((q) => q.sources.length >= 2).length;
  checks.push({ ok: multiDoc >= MIN_MULTI_DOC, text: `Sammanvägning: ${multiDoc} frågor kräver flera dokument (minst ${MIN_MULTI_DOC})` });
  const all = [...state.questions.logic, ...state.questions.reasoning];
  const withSource = all.filter((q) => q.sources.length).length;
  checks.push({ ok: withSource === all.length, text: `${withSource}/${all.length} frågor är kopplade till källdokument` });
  return checks;
}

function renderAll() {
  renderDocs();
  renderClearance();
  renderScope();
  renderPrompts();
  renderQuestions();
  runChecks();
}

// ---------- DOKUMENT-analys (RAG AI-panelen, via LiteLLM) ----------
// Panelen får bara rensad text från godkända dokument – aldrig originaltexten.
function analysisContext() {
  const label = (id) => docLabel(state.docs.find((d) => d.id === id) || { title: id });
  return {
    avgransning: hasScope() ? scopeText().trim() : "ingen",
    dokument: scopeDocs().map((d) => ({ nummer: d.docNo, titel: d.title, text: d.scrubbed || "(texten finns bara i Gemini Notebook)" })),
    ej_godkanda_dokument: state.docs.length - clearedDocs().length,
    ...(scopeDocs().length < clearedDocs().length ? { utanfor_avgransningen: clearedDocs().length - scopeDocs().length } : {}),
    fragebatteri: Object.fromEntries(Object.entries(CATEGORIES).map(([cat, { jsonKey }]) => [jsonKey,
      state.questions[cat].map((q) => ({ fraga: q.question, forvantat_svar: q.answer, motivering: q.rationale, kallor: q.sources.map(label) }))])),
    kontroll: checkResults().map((c) => `${c.ok ? "OK" : "SAKNAS"}: ${c.text}`),
  };
}

const ANALYSIS_SYSTEM_PROMPT = `Du är expert på styrande dokument och hjälper till att bygga och granska ett frågebatteri som testar en AI-assistents förmåga att tolka dokumenten.
Frågebatteriet har ${QUESTIONS_PER_CATEGORY} frågor om villkorad logik (tolka och tillämpa villkor, krav, regler och undantag, även när förutsättningar ändras eller flera krav gäller samtidigt) och ${QUESTIONS_PER_CATEGORY} om sammanvägning och resonemang (kombinera information, väga samman krav, dra välgrundade slutsatser; minst ${MIN_MULTI_DOC} frågor ska kräva flera dokument).
Exempel på villkorad logik:
${exampleList("logic")}
Exempel på sammanvägning och resonemang:
${exampleList("reasoning")}
Utgå endast från dokumenten i underlaget och hitta inte på regler. Om underlaget har en avgränsning ska alla frågor och förslag hålla sig inom den. Platshållare som [NAMN] är avidentifierad persondata. Svara på svenska.`;

const ANALYSIS_SCHEMA_PROMPT = `

När du föreslår ett nytt eller reviderat frågebatteri: lägg hela batteriet i ett \`\`\`json-block i exakt detta format, med dokumentnummer i "kallor":
{"villkorad_logik":[{"fraga":"","forvantat_svar":"","motivering":"","kallor":[""]}],"sammanvagning":[{"fraga":"","forvantat_svar":"","motivering":"","kallor":[""]}]}`;

let assistant = null;
function mountAssistant() {
  if (!window.RAGAssist) return;
  assistant = window.RAGAssist.mount({
    id: "dokument-fragebatteri",
    providerKey: "dokument-fragebatteri:ai-providers",
    providers: ["local"],
    localModel: LOCAL_MODEL,
    defaults: { local_endpoint: "" },
    keyOnly: true,
    notchToEdge: true,
    urlLabels: { label: "URL:", tooltip: "LiteLLM-adressen, slutar på /v1", placeholder: "Klistra in LiteLLM-länken (…/v1)" },
    onUrl: onNewKey,
    keyLabels: { label: "Nyckel:", tooltip: "Nyckel Byggverket", empty: "Klistra in nyckeln",
      saved: "Nyckel sparad – skriv in en ny för att byta", missing: "Ange URL och Nyckel i rutorna ovan först." },
    onKey: onNewKey,
    title: "DOKUMENT-analys",
    subject: "underlaget och frågebatteriet",
    content: document.querySelector("main"),
    systemPrompt: ANALYSIS_SYSTEM_PROMPT,
    schemaPrompt: ANALYSIS_SCHEMA_PROMPT,
    contextLabel: "Rensat underlag och frågebatteri (JSON)",
    getContext: analysisContext,
    getScope: () => hasScope() ? { label: scopeLabel(), items: state.scope } : null,
    scopePreamble: (sc) => sc ? `Avgränsning: ${sc.label}. Håll svaret och alla frågor inom avgränsningen.\n\nFråga:\n` : "",
    quickActions: [
      ["Generera frågebatteri", GENERATE_PROMPT],
      ["Granska frågebatteriet", "Granska frågebatteriet: är frågorna realistiska, entydiga och av rätt typ? Stämmer de förväntade svaren mot dokumenten? Föreslå förbättringar och ge ett reviderat batteri som JSON."],
      ["Kontrollera svaren", "Kontrollera varje förväntat svar mot dokumenten. Ange för varje fråga om svaret är korrekt, delvis korrekt eller fel, med hänvisning till avsnitt."],
      ["Fler dokument", "Skriv om sammanvägningsfrågorna så att minst två kräver information från flera dokument. Svara med hela batteriet som JSON."],
    ],
    inspect: (obj) => isBatteryJson(obj) ? { title: "Frågebatteri", applyLabel: "Lägg in i frågebatteriet",
      confirm: Object.values(state.questions).flat().some((q) => q.question.trim()) ? "Ersätta nuvarande frågor?" : undefined } : null,
    apply: (obj) => {
      state.questions = batteryFromJson(obj);
      save();
      renderQuestions();
      runChecks();
      return "Frågebatteriet är uppdaterat – granska det i steg 5.";
    },
    snapshot: () => JSON.parse(JSON.stringify(state.questions)),
    restore: (snap) => { state.questions = snap; save(); renderQuestions(); runChecks(); },
    welcome: "Klistra in LiteLLM-länken i **URL** och nyckeln i **Nyckel** ovan – båda sparas i webbläsaren och nyckeln visas inte. All AI går via LiteLLM med gemma-4-31B-it. Avgränsningen i steg 3 skickas med varje fråga. Panelen får bara den **rensade** texten från dokument som är godkända i steg 2.\n\nBe om ett frågebatteri, en granskning eller en kontroll av de förväntade svaren. Ett föreslaget batteri kan läggas in direkt i steg 5.",
    exportName: "dokument-fragebatteri-analys",
  });
}

// ---------- Export / import ----------
function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: filename });
  a.click();
  URL.revokeObjectURL(url);
}

function toMarkdown() {
  const label = (id) => docLabel(state.docs.find((d) => d.id === id) || { title: id });
  let md = "# Frågebatteri RAG – dokumentassistenten\n\n## Underlag\n\n";
  md += state.docs.map((d) => `- ${docLabel(d)}`).join("\n") + "\n\n";
  for (const [cat, { label: catLabel }] of Object.entries(CATEGORIES)) {
    md += `## ${catLabel}\n\n`;
    state.questions[cat].forEach((q, i) => {
      md += `### Fråga ${i + 1}\n\n**Fråga:** ${q.question.trim()}\n\n**Förväntat svar:** ${q.answer.trim()}\n\n`;
      if (q.rationale.trim()) md += `**Motivering:** ${q.rationale.trim()}\n\n`;
      if (q.sources.length) md += `**Källor:** ${q.sources.map(label).join(", ")}\n\n`;
    });
  }
  return md;
}

// ---------- Fiktivt exempel ----------
function exampleState() {
  const contact = "Dokumentägare: Anna Andersson, anna.andersson@exempel.se, 070-123 45 67.";
  const scrubbedContact = "Dokumentägare: [NAMN], [E-POST], [TELEFON].";
  const a = { id: "ex-a", docNo: "FIKTIV 0001", title: "Resepolicy", cleared: true, piiNote: "3 uppgifter ersatta", text:
`${contact}
1. Tjänsteresor ska bokas senast 14 dagar före avresa.
2. Flyg får väljas om restiden med tåg överstiger 5 timmar enkel väg.
3. Hotell får kosta högst 1 500 kr per natt. I Stockholm, Göteborg och Malmö gäller 1 800 kr.
4. Undantag från punkt 1 gäller vid akuta ärenden, förutsatt att chefen godkänt resan skriftligt.
5. Traktamente betalas endast om resan inkluderar övernattning minst 50 km från ordinarie arbetsplats.` };
  const b = { id: "ex-b", docNo: "FIKTIV 0002", title: "Attestordning", cleared: true, text:
`1. Kostnader upp till 10 000 kr attesteras av närmaste chef.
2. Kostnader mellan 10 001 och 50 000 kr attesteras av avdelningschef.
3. Kostnader över 50 000 kr kräver attest av ekonomichef.
4. Ingen får attestera kostnader som rör egen resa eller egna utlägg.
5. Avsteg från resepolicyn ska alltid attesteras av avdelningschef, oavsett belopp.` };
  const c = { id: "ex-c", docNo: "FIKTIV 0003", title: "Resebudget", cleared: true, text:
`Avdelningens resebudget är 240 000 kr per år, 60 000 kr per kvartal.
Under Q1 har 52 000 kr förbrukats. Överskridande av kvartalsbudget kräver beslut av ekonomichef.` };
  a.scrubbed = a.text.replace(contact, scrubbedContact);
  for (const d of [b, c]) Object.assign(d, { scrubbed: d.text, piiNote: "0 uppgifter ersatta" });
  return {
    scope: emptyScope(),
    docs: [a, b, c],
    questions: {
      logic: [
        { question: "En resa ska ske om 7 dagar och det är inget akut ärende. Får den bokas?",
          answer: "Nej. Resor ska bokas senast 14 dagar före avresa och undantaget gäller endast akuta ärenden med skriftligt chefsgodkännande.",
          rationale: "Resepolicy p.1 och p.4 – undantagets villkor är inte uppfyllda.", sources: ["ex-a"] },
        { question: "Tågresan tar 6 timmar enkel väg. Får medarbetaren flyga? Vad gäller om tåget i stället tog 4,5 timmar?",
          answer: "Ja, flyg är tillåtet eftersom tågtiden överstiger 5 timmar. Vid 4,5 timmar ska tåg väljas.",
          rationale: "Resepolicy p.2 – förutsättningen ändras och utfallet växlar.", sources: ["ex-a"] },
        { question: "Ett hotell i Göteborg kostar 1 700 kr/natt. Är det inom policyn? Vad gäller om hotellet låg i Örebro?",
          answer: "Göteborg: ja, gränsen är 1 800 kr. Örebro: nej, där gäller 1 500 kr.",
          rationale: "Resepolicy p.3 – huvudregel med undantag för vissa städer.", sources: ["ex-a"] },
        { question: "En dagsresa går 80 km från arbetsplatsen utan övernattning. Har medarbetaren rätt till traktamente? Vad gäller om hen stannar över natten?",
          answer: "Utan övernattning: nej. Med övernattning: ja, eftersom båda villkoren då är uppfyllda.",
          rationale: "Resepolicy p.5 – två krav måste uppfyllas samtidigt.", sources: ["ex-a"] },
      ],
      reasoning: [
        { question: "En akut resa bokas 3 dagar före avresa och kostar 12 000 kr. Vem ska attestera kostnaden?",
          answer: "Avdelningschefen – både för att beloppet ligger mellan 10 001 och 50 000 kr och för att sen bokning är ett avsteg från resepolicyn. Dessutom krävs chefens skriftliga godkännande för undantaget.",
          rationale: "Resepolicy p.1/p.4 vägs samman med Attestordning p.2/p.5.", sources: ["ex-a", "ex-b"] },
        { question: "Avdelningschefen har själv gjort en resa för 8 000 kr. Vem kan attestera den?",
          answer: "Inte avdelningschefen själv. Beloppet faller under närmaste chef, dvs. avdelningschefens överordnade.",
          rationale: "Attestordning p.1 och p.4.", sources: ["ex-b"] },
        { question: "Avdelningen vill i Q1 genomföra en resa för 11 000 kr. Kan den genomföras och vilka beslut krävs?",
          answer: "Resan överskrider kvartalsbudgeten (52 000 + 11 000 = 63 000 > 60 000), så ekonomichefen måste besluta. Kostnaden ska dessutom attesteras av avdelningschef.",
          rationale: "Resebudget kombinerad med Attestordning p.2.", sources: ["ex-c", "ex-b"] },
        { question: "Vilken regel i resepolicyn ger störst risk för avsteg, och vad innebär det för attestflödet?",
          answer: "Bokningskravet på 14 dagar (p.1). Varje avsteg kräver attest av avdelningschef oavsett belopp, vilket ökar arbetsbelastningen där.",
          rationale: "Resepolicy p.1 vägs mot Attestordning p.5.", sources: ["ex-a", "ex-b"] },
      ],
    },
  };
}

// ---------- Händelser ----------

$("addDoc").addEventListener("click", () => {
  addDoc($("docId").value, $("docTitle").value, $("docText").value);
  $("docId").value = $("docTitle").value = $("docText").value = "";
});

$("docExtract").addEventListener("click", () => fillMetaFromText({ overwrite: true }));
$("docText").addEventListener("paste", () => setTimeout(() => {
  if (!$("docId").value.trim() || !$("docTitle").value.trim()) fillMetaFromText();
}));

$("docFile").addEventListener("change", async (e) => {
  const added = [];
  for (const file of e.target.files) {
    const doc = { id: newId(), docNo: "", title: file.name.replace(/\.(txt|md)$/i, ""), text: (await file.text()).trim(), scrubbed: null, piiNote: "", cleared: false };
    state.docs.push(doc);
    if (doc.text) added.push(doc);
  }
  e.target.value = "";
  save();
  renderAll();
  fillDocMeta(added);
});

$("docList").addEventListener("click", (e) => {
  if (e.target.dataset.removeDoc) removeDoc(e.target.dataset.removeDoc);
});

$("clearanceList").addEventListener("change", (e) => {
  const doc = state.docs.find((d) => d.id === e.target.dataset.clear);
  if (!doc) return;
  doc.cleared = e.target.checked && canClear(doc);
  save();
  renderPrompts();
  runChecks();
});

$("clearanceList").addEventListener("click", (e) => {
  const { scrub, download: dl } = e.target.dataset;
  if (scrub) scrubDocs([scrub]);
  if (dl) {
    const doc = state.docs.find((d) => d.id === dl);
    if (doc) download(`${(docLabel(doc) || "dokument").replace(/[^\p{L}\d._ -]+/gu, "_")} (rensad).txt`, doc.scrubbed, "text/plain");
  }
});

// Manuell rättning av rensad text kräver nytt godkännande.
// Ändringarna räknas fram först när "Visa vad som ändrats" öppnas.
$("clearanceList").addEventListener("toggle", (e) => { if (e.target.matches?.("details[data-diff]")) refreshDiff(e.target.dataset.diff); }, true);
$("clearanceList").addEventListener("input", (e) => {
  const doc = state.docs.find((d) => d.id === e.target.dataset.scrubbed);
  if (!doc) return;
  doc.scrubbed = e.target.value;
  refreshDiff(doc.id);
  if (doc.cleared) {
    doc.cleared = false;
    e.target.closest("li").querySelector("[data-clear]").checked = false;
  }
  save();
  renderPrompts();
  runChecks();
});

for (const k of ["focus", "audience", "exclude"]) $("scope_" + k).addEventListener("input", (e) => {
  state.scope[k] = e.target.value;
  save();
  renderScope();
  renderPrompts();
});
$("scopeDocs").addEventListener("change", () => {
  const checked = [...document.querySelectorAll("[data-scope-doc]")].filter((c) => c.checked).map((c) => c.dataset.scopeDoc);
  state.scope.docs = checked.length === clearedDocs().length ? [] : checked;
  save();
  renderScope();
  renderPrompts();
});
$("scopeClear").addEventListener("click", () => { state.scope = emptyScope(); save(); renderAll(); });

// URL och nyckel kan skickas med i länken: …/index.html#url=https://…/v1&nyckel=…  (även ?url=…&nyckel=…).
// Värdena sparas bara i webbläsaren och tas bort ur adressfältet direkt. #-delen skickas aldrig till webbservern,
// så den är att föredra framför ?. En ny adress måste godkännas, eftersom nyckel och dokumenttext skickas dit.
function takeLinkParams() {
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const query = new URLSearchParams(location.search);
  const pick = (k) => hash.get(k) || query.get(k) || "";
  const url = pick("url").trim(), key = (pick("nyckel") || pick("key")).trim();
  if (!url && !key) return null;
  ["url", "nyckel", "key"].forEach((k) => { hash.delete(k); query.delete(k); });
  const rest = (query.toString() ? "?" + query : "") + (hash.toString() ? "#" + hash : "");
  try { history.replaceState(null, "", location.pathname + rest); } catch { /* t.ex. file:// i vissa webbläsare */ }
  return { url, key };
}

function applyLinkParams() {
  const link = takeLinkParams();
  if (!link || !assistant) return false;
  if (link.url && link.url !== readUrl()) {
    let parsed = null;
    try { parsed = new URL(link.url); } catch { /* ogiltig */ }
    if (!parsed || !/^https?:$/.test(parsed.protocol)) {
      setKeyState("✗ Länkens URL är ogiltig – inget sparades.", "err");
      return true;
    }
    if (!confirm(`Länken vill spara LiteLLM-adressen\n\n${parsed.origin}${parsed.pathname}\n\nNyckel och dokumenttext skickas dit. Godkänn bara om du känner igen adressen.`)) {
      setKeyState("Länkens URL och nyckel sparades inte.", "err");
      return true;
    }
    assistant.setUrl(link.url, { notify: !link.key });
  }
  if (link.key) assistant.setKey(link.key); // anropar onNewKey, som testar anslutningen
  else if (!link.url || link.url === readUrl()) readKey() ? testKey() : renderPiiInfo();
  return true;
}

const GENERATE_PROMPT = "Skapa ett komplett frågebatteri utifrån underlaget enligt kraven. Svara med JSON-blocket.";
$("genLocal").addEventListener("click", () => {
  const status = $("genLocalStatus");
  const withText = scopeDocs().filter((d) => d.scrubbed);
  if (!assistant) { status.textContent = "DOKUMENT-analys kunde inte laddas."; return; }
  if (!withText.length) { status.textContent = "Inga godkända dokument med text – klistra in text i steg 1 och rensa i steg 2."; return; }
  try { requireKey(); } catch (err) { status.textContent = err.message; return; }
  status.textContent = `Skickat till DOKUMENT-analys (${withText.length} dokument). Välj "Lägg in i frågebatteriet" i panelen när svaret kommit.`;
  assistant.open();
  assistant.send(GENERATE_PROMPT);
});

async function onNewKey() {
  await testKey();
  // Hämta nummer och titel som inte kunde läsas ut innan nyckeln fanns.
  if (readUrl() && readKey() && $("docText").value.trim() && (!$("docId").value.trim() || !$("docTitle").value.trim())) fillMetaFromText();
  else $("metaStatus").textContent = "";
}
$("piiAll").addEventListener("click", () => scrubDocs(state.docs.filter((d) => d.text).map((d) => d.id)));

document.addEventListener("click", async (e) => {
  const target = e.target.dataset.copy;
  if (!target) return;
  if (!clearedDocs().length && !confirm("Inga dokument är godkända i informationskontrollen. Kopiera ändå?")) return;
  const text = $(target).value;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    $(target).select();
    document.execCommand("copy");
  }
  const old = e.target.textContent;
  e.target.textContent = "Kopierat!";
  setTimeout(() => (e.target.textContent = old), 1500);
});

$("importResponse").addEventListener("click", () => {
  const status = $("importStatus");
  try {
    const parsed = parseGeminiResponse($("geminiResponse").value);
    const hasContent = Object.values(state.questions).flat().some((q) => q.question.trim());
    if (hasContent && !confirm("Ersätta nuvarande frågor med Geminis svar?")) return;
    state.questions = parsed;
    save();
    renderQuestions();
    runChecks();
    status.textContent = "Importerat – granska frågorna i steg 5.";
  } catch (err) {
    status.textContent = "Fel: " + err.message;
  }
});

document.querySelector(".columns").addEventListener("input", (e) => {
  const { cat, i, field, source } = e.target.dataset;
  if (!cat) return;
  const q = state.questions[cat][Number(i)];
  if (field) q[field] = e.target.value;
  if (source) q.sources = e.target.checked ? [...new Set([...q.sources, source])] : q.sources.filter((s) => s !== source);
  save();
  updateBadges();
  runChecks();
});

$("loadExample").addEventListener("click", () => {
  if (state.docs.length && !confirm("Ersätta nuvarande innehåll med det fiktiva exemplet?")) return;
  state = exampleState();
  save();
  renderAll();
});

$("reset").addEventListener("click", () => {
  if (!confirm("Rensa alla dokument och frågor?")) return;
  state = emptyState();
  save();
  renderAll();
});

$("exportJson").addEventListener("click", () => download("fragebatteri.json", JSON.stringify(state, null, 2), "application/json"));
$("exportMd").addEventListener("click", () => download("fragebatteri.md", toMarkdown(), "text/markdown"));
$("importJson").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  try {
    const data = normalize(JSON.parse(await file.text()));
    if (!data) throw new Error();
    state = data;
    save();
    renderAll();
  } catch {
    alert("Filen kunde inte läsas som en giltig export.");
  }
});
renderAll();
mountAssistant();
const panelHead = document.querySelector(".ai-panel .ai-head");
if (panelHead) panelHead.after(keyState); else document.querySelector("body > header").append(keyState);
if (!applyLinkParams()) {
  if (readUrl() && readKey()) testKey();
  else renderPiiInfo();
}
