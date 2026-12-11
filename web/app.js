// Shiftlead web console. Same renderer for live runs (SSE from the local server) and recorded replays.
const $ = (id) => document.getElementById(id);
const els = {
  chat: $("chat"), trace: $("trace"), approvals: $("approvals"), audit: $("audit"), status: $("status"),
  input: $("input"), send: $("send"), composer: $("composer"), scenario: $("scenario"), user: $("user"),
  scenarioDesc: $("scenario-desc"), asBadge: $("as-badge"), play: $("play"), restart: $("restart"), speed: $("speed"),
};

const state = {
  mode: "replay", meta: null, recordings: [], recording: null, sessionId: null, user: null,
  actions: new Map(), playing: false, playToken: 0,
  metrics: { steps: 0, tools: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 },
  cur: { bubble: null, think: null, typing: null }, toolRows: new Map(),
};

// ---------- small helpers ----------
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const fmt = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<b>$1</b>");
const now = () => new Date().toLocaleTimeString("es-ES", { hour: "2-digit", minute: "2-digit" });
const scroll = (el) => (el.scrollTop = el.scrollHeight);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; }
function shortArgs(input) {
  return Object.entries(input || {}).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("  ");
}
function pretty(content) {
  try { return JSON.stringify(JSON.parse(content), null, 2); } catch { return content; }
}

// ---------- rendering ----------
function resetView() {
  els.chat.innerHTML = ""; els.trace.innerHTML = ""; state.actions.clear(); state.toolRows.clear();
  state.cur = { bubble: null, think: null, typing: null };
  state.metrics = { steps: 0, tools: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };
  renderMetrics(); renderApprovals(); els.audit.innerHTML = '<li class="empty">No changes yet.</li>';
}

function typing(on) {
  if (on && !state.cur.typing) {
    state.cur.typing = el("div", "typing", "<i></i><i></i><i></i>");
    els.chat.append(state.cur.typing); scroll(els.chat);
    els.status.textContent = "typing…";
  } else if (!on && state.cur.typing) {
    state.cur.typing.remove(); state.cur.typing = null;
  }
}

function addTrace(cls, html) {
  const li = el("li", cls, html); els.trace.append(li); scroll(els.trace); return li;
}

function auditLine(text) {
  if (els.audit.querySelector(".empty")) els.audit.innerHTML = "";
  const li = el("li", "", `<b>${new Date().toLocaleTimeString("es-ES")}</b>${esc(text)}`);
  els.audit.prepend(li);
}

function renderMetrics() {
  const m = state.metrics;
  $("m-steps").textContent = m.steps;
  $("m-tools").textContent = m.tools;
  const totalIn = m.input + m.cacheRead + m.cacheWrite;
  $("m-cache").textContent = totalIn ? `${Math.round((m.cacheRead / totalIn) * 100)}%` : "–";
  $("m-tokens").textContent = (totalIn + m.output).toLocaleString("en-US");
  $("m-cost").textContent = `$${m.cost.toFixed(3)}`;
}

function approverLabel(a) {
  return a.approver === "ops" ? "operations director" : "requester";
}

function renderApprovals() {
  const list = [...state.actions.values()].reverse();
  if (!list.length) {
    els.approvals.innerHTML = '<p class="empty">Nothing waiting. Every change the agent proposes lands here first.</p>';
    return;
  }
  els.approvals.innerHTML = "";
  for (const a of list) {
    const box = el("div", "approval", `
      <div class="top2"><span class="id">${a.id} · ${a.kind.replace(/_/g, " ")}</span><span class="pill ${a.status}">${a.status}</span></div>
      <div style="margin-top:4px">${esc(a.summary)}</div>
      <ul>${a.diff.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>
      <div class="empty" style="margin-top:6px">Approver: ${approverLabel(a)}</div>`);
    els.approvals.append(box);
  }
}

function chatCard(a) {
  const card = el("div", "card");
  card.dataset.id = a.id;
  card.innerHTML = `
    <div class="k">Approval needed · ${a.id}</div>
    <div class="s">${esc(a.summary)}</div>
    <ul>${a.diff.map((d) => `<li>${esc(d)}</li>`).join("")}</ul>
    ${a.approver === "ops" ? '<div class="need">Over the limit: needs the operations director.</div>' : ""}
    <div class="btns"><button class="ok">Approve</button><button class="no">Reject</button></div>`;
  card.querySelector(".ok").onclick = () => decide(a, true);
  card.querySelector(".no").onclick = () => decide(a, false);
  if (state.mode === "replay") card.querySelectorAll("button").forEach((b) => (b.disabled = true));
  els.chat.append(card); scroll(els.chat);
}

function markCard(id, approve, who) {
  const card = els.chat.querySelector(`.card[data-id="${id}"]`);
  if (card) card.querySelector(".btns").outerHTML = `<div class="done ${approve ? "approved" : "rejected"}">${approve ? "✓ Approved" : "✕ Rejected"}${who ? ` by ${esc(who)}` : ""}</div>`;
  const a = state.actions.get(id);
  if (a) { a.status = approve ? "approved" : "rejected"; renderApprovals(); }
}

function handle(e) {
  switch (e.type) {
    case "user": {
      typing(false);
      const note = /DN-\d{4}/.exec(e.text);
      const photo = note ? `<img class="note" src="assets/delivery-notes/${note[0]}.png" alt="Delivery note ${note[0]}" />` : "";
      const b = el("div", "msg me", `${photo}${fmt(e.text)}<span class="time">${now()} ✓✓</span>`);
      els.chat.append(b); scroll(els.chat);
      addTrace("user", `<div class="row"><span>👤 ${esc(e.text)}</span></div>`);
      typing(true);
      break;
    }
    case "console_event": {
      els.chat.append(el("div", "msg system", `⚙ ${esc(e.text)}`)); scroll(els.chat);
      addTrace("act", `<div class="row"><span>⚙ console event</span></div><code>${esc(e.text)}</code>`);
      typing(true);
      break;
    }
    case "thinking": {
      if (!e.delta) break;
      if (!state.cur.think) state.cur.think = addTrace("think", "💭 ");
      state.cur.think.append(document.createTextNode(e.delta));
      scroll(els.trace);
      break;
    }
    case "text": {
      state.cur.think = null;
      typing(false);
      if (!state.cur.bubble) {
        state.cur.bubble = el("div", "msg bot", "");
        state.cur.bubble._raw = "";
        els.chat.append(state.cur.bubble);
      }
      state.cur.bubble._raw += e.delta;
      state.cur.bubble.innerHTML = fmt(state.cur.bubble._raw);
      scroll(els.chat);
      break;
    }
    case "tool_call": {
      finishBubble(true);
      state.cur.think = null;
      state.metrics.tools++; renderMetrics();
      const li = addTrace("tool", `<div class="row"><span><span class="name">${esc(e.name)}</span> <code>${esc(shortArgs(e.input))}</code></span><span class="ms">running…</span></div>`);
      state.toolRows.set(e.id, li);
      typing(true);
      break;
    }
    case "tool_result": {
      const li = state.toolRows.get(e.id);
      if (!li) break;
      if (e.isError) li.classList.add("err");
      li.querySelector(".ms").textContent = `${e.isError ? "refused · " : ""}${e.ms} ms`;
      const d = el("details", "", `<summary>${e.isError ? "error" : "result"}</summary><pre>${esc(pretty(e.content)).slice(0, 4000)}</pre>`);
      if (e.isError) d.open = true;
      li.append(d);
      break;
    }
    case "action": {
      state.actions.set(e.action.id, { ...e.action });
      renderApprovals();
      typing(false);
      chatCard(e.action);
      addTrace("act", `<div class="row"><span>🛡 queued <b>${e.action.id}</b> for approval</span></div><code>${esc(e.action.summary)}</code>`);
      auditLine(`action.proposed ${e.action.id} ${e.action.summary}`);
      typing(true);
      break;
    }
    case "usage": {
      const m = state.metrics;
      m.steps++; m.input += e.input; m.output += e.output; m.cacheRead += e.cacheRead; m.cacheWrite += e.cacheWrite; m.cost += e.costUsd;
      renderMetrics();
      addTrace("usage", `step ${e.step} · in ${e.input.toLocaleString()} · cache read ${e.cacheRead.toLocaleString()} · out ${e.output.toLocaleString()} · $${e.costUsd.toFixed(4)}`);
      break;
    }
    case "stop": {
      finishBubble(false);
      typing(false);
      els.status.textContent = "online";
      addTrace("final", `<div class="row"><span>■ turn ended</span><span class="ms">${esc(e.reason)}</span></div>`);
      break;
    }
    case "error": {
      typing(false);
      els.chat.append(el("div", "msg system", `⚠ ${esc(e.message)}`));
      addTrace("tool err", `<span class="name">error</span> ${esc(e.message)}`);
      els.status.textContent = "online";
      break;
    }
    case "state": {
      for (const a of e.actions || []) state.actions.set(a.id, a);
      renderApprovals();
      els.audit.innerHTML = (e.audit || []).slice().reverse().map((x) => `<li><b>${new Date(x.at).toLocaleTimeString("es-ES")}</b>${esc(x.event)} ${esc(x.detail)}</li>`).join("") || '<li class="empty">No changes yet.</li>';
      break;
    }
  }
}

function finishBubble(keepTyping) {
  if (state.cur.bubble) {
    state.cur.bubble.insertAdjacentHTML("beforeend", `<span class="time">${now()}</span>`);
    state.cur.bubble = null;
  }
  if (!keepTyping) typing(false);
}

// ---------- replay ----------
async function loadRecordings() {
  try {
    const idx = await (await fetch("recordings/index.json")).json();
    state.recordings = idx;
  } catch { state.recordings = []; }
  els.scenario.innerHTML = state.recordings.map((r, i) => `<option value="${i}">${esc(r.title)}</option>`).join("") || "<option>No recordings yet</option>";
}

async function playRecording() {
  const meta = state.recordings[Number(els.scenario.value)];
  if (!meta) return;
  const token = ++state.playToken;
  resetView();
  const rec = await (await fetch(`recordings/${meta.file}`)).json();
  state.recording = rec;
  els.scenarioDesc.textContent = rec.description || "";
  els.asBadge.innerHTML = `${esc(rec.user.name)}<br>${esc(rec.user.position)}${rec.user.locationId ? " · " + esc(rec.user.locationId) : ""}`;
  $("model-name").textContent = rec.model;
  state.playing = true; els.play.textContent = "❚❚";
  let last = 0;
  for (const entry of rec.events) {
    if (token !== state.playToken) return;
    while (!state.playing) { await sleep(120); if (token !== state.playToken) return; }
    const gap = Math.min(entry.t - last, entry.kind === "decision" ? 1800 : 900);
    last = entry.t;
    const speed = Number(els.speed.value);
    if (gap > 0) await sleep(gap / speed);
    if (entry.kind === "decision") {
      const decider = (rec.staff || []).find((s) => s.id === entry.deciderId);
      markCard(entry.actionId, entry.approve, decider?.name);
      auditLine(`action.${entry.approve ? "approved" : "rejected"} ${entry.actionId}`);
    } else handle(entry.event);
  }
  state.playing = false; els.play.textContent = "▶";
}

// ---------- live ----------
async function readSSE(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
      if (chunk.startsWith("data: ")) handle(JSON.parse(chunk.slice(6)));
    }
  }
}

async function startLiveSession() {
  resetView();
  const userId = els.user.value;
  state.user = state.meta.users.find((u) => u.id === userId);
  els.asBadge.innerHTML = `${esc(state.user.name)}<br>${esc(state.user.position)}${state.user.locationId ? " · " + esc(state.user.locationId) : ""}`;
  const r = await fetch("api/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ userId }) });
  state.sessionId = (await r.json()).sessionId;
  els.input.disabled = false; els.send.disabled = false; els.input.focus();
  els.scenarioDesc.textContent = suggestions(state.user);
}

function suggestions(u) {
  if (u.role === "manager") return `Try: "¿Qué me falta pedir hoy?", "Se nos rompieron 2 garrafas de aceite", "Read delivery note DN-1041".`;
  if (u.role === "accounting") return `Try: "Check DN-1043 against agreed prices", "Sales of the whole chain last week".`;
  return `Try: "How did each location do last week?", "Why did Triana's delivery drop on Saturday?".`;
}

async function sendLive(text) {
  els.input.value = "";
  els.input.disabled = true; els.send.disabled = true;
  try {
    const res = await fetch(`api/session/${state.sessionId}/message`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) });
    await readSSE(res);
  } finally {
    els.input.disabled = false; els.send.disabled = false; els.input.focus();
  }
}

async function decide(a, approve) {
  if (state.mode !== "live") return;
  const ops = state.meta.users.find((u) => u.role === "ops");
  const deciderId = a.approver === "ops" && state.user.role !== "ops" ? ops.id : state.user.id;
  const res = await fetch(`api/actions/${a.id}/decide`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ approve, deciderId, sessionId: state.sessionId }) });
  if (res.headers.get("content-type")?.includes("event-stream")) {
    markCard(a.id, approve, state.meta.users.find((u) => u.id === deciderId)?.name);
    await readSSE(res);
  } else {
    const body = await res.json();
    if (!body.ok) els.chat.append(el("div", "msg system", `⚠ ${esc(body.message)}`));
    handle({ type: "state", ...body });
  }
}

// ---------- wiring ----------
function setMode(mode) {
  state.mode = mode;
  state.playToken++;
  $("mode-replay").classList.toggle("on", mode === "replay");
  $("mode-live").classList.toggle("on", mode === "live");
  $("scenario-field").classList.toggle("hidden", mode !== "replay");
  $("player").classList.toggle("hidden", mode !== "replay");
  $("user-field").classList.toggle("hidden", mode !== "live");
  $("reset").classList.toggle("hidden", mode !== "live");
  els.input.disabled = mode !== "live"; els.send.disabled = mode !== "live";
  if (mode === "live") startLiveSession();
  else playRecording();
}

els.composer.onsubmit = (ev) => { ev.preventDefault(); const t = els.input.value.trim(); if (t && state.mode === "live") sendLive(t); };
els.scenario.onchange = () => playRecording();
els.restart.onclick = () => playRecording();
els.play.onclick = () => {
  if (!state.recording) return playRecording();
  state.playing = !state.playing; els.play.textContent = state.playing ? "❚❚" : "▶";
};
els.user.onchange = () => startLiveSession();
$("mode-replay").onclick = () => setMode("replay");
$("mode-live").onclick = () => {
  if (!state.meta) { alert("Live mode runs against the local server with your own Claude API key: npm install && npm start"); return; }
  setMode("live");
};
$("reset").onclick = async () => { await fetch("api/reset", { method: "POST" }); startLiveSession(); };

(async function init() {
  try {
    // The static build marks itself, so the public demo never asks for a server it does not have.
    if (!document.querySelector('meta[name="shiftlead-static"]')) {
      const r = await fetch("api/meta");
      if (r.ok) state.meta = await r.json();
    }
  } catch { /* static hosting: replay only */ }
  if (state.meta) {
    els.user.innerHTML = state.meta.users.map((u) => `<option value="${u.id}">${esc(u.name)} · ${esc(u.position)}${u.locationId ? " " + u.locationId : ""}</option>`).join("");
    els.user.value = state.meta.users.find((u) => u.role === "manager")?.id ?? state.meta.users[0].id;
    $("model-name").textContent = state.meta.model;
  } else {
    $("mode-live").title = "Run locally with your Claude API key";
  }
  await loadRecordings();
  if (state.recordings.length) setMode("replay");
  else if (state.meta) setMode("live");
})();
