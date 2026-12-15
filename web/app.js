// Board, inbox, cost, office and timeline. Plain DOM; no framework.
import { Office, pickRooms } from './office.js';

const $ = (id) => document.getElementById(id);
const UI_HEADERS = { 'x-crewroom-ui': '1' };
let data = { sessions: [], hooks: { installed: false, command: '' } };
let selected = null; // { sessionId, workerId }
let costRange = '30d';
const announced = new Set();

const office = new Office($('office-canvas'), (w) => select(w.sessionId, w.workerId));

// ---------- phase 5: the launch key ----------
// The key comes in the link's fragment (never sent to the server or logged), is kept for this tab only,
// and then taken out of the address bar.
const keyMatch = location.hash.match(/key=([0-9a-f]{48})/);
if (keyMatch) {
  sessionStorage.setItem('crewroom-key', keyMatch[1]);
  history.replaceState(null, '', location.pathname + location.search);
}
const launchKey = () => sessionStorage.getItem('crewroom-key');
async function runApi(path, body = {}) {
  const key = launchKey();
  if (!key) return { ok: false, error: 'This tab has no launch key. Open crewroom with: npx crewroom open' };
  try {
    const res = await fetch(path, { method: 'POST', headers: { ...UI_HEADERS, 'x-crewroom-key': key, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const out = await res.json().catch(() => ({}));
    if (res.status === 403) return { ok: false, error: "Refused. This tab's launch key is old: open crewroom again with npx crewroom open." };
    return res.ok ? { ok: true, data: out } : { ok: false, error: out.error ?? `Failed (${res.status})` };
  } catch {
    return { ok: false, error: 'crewroom is not answering.' };
  }
}
const runs = () => data.runs ?? { enabled: false, list: [], pending: [] };
const runFor = (sessionId) => runs().list.find((r) => r.session === sessionId);
const isRunning = (r) => !!r && (r.status === 'running' || r.status === 'stopping');
const runStatusText = { running: 'Working', stopping: 'Stopping…', done: 'Finished', failed: 'Failed', stopped: 'Stopped' };
function stopButton(r, text = 'Stop') {
  return el('button', { type: 'button', class: 'danger', disabled: r.status === 'stopping', 'aria-label': `${text}: agent in ${short(r.folder)}`, onclick: async (e) => {
    e.stopPropagation();
    const res = await runApi(`/api/runs/${r.id}/stop`);
    $('announce').textContent = res.ok ? `Stopping the agent in ${short(r.folder)}.` : res.error;
    refresh();
  } }, text);
}

// ---------- helpers ----------
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids) if (k !== null && k !== undefined && k !== '') e.append(k);
  return e;
}
const short = (p) => (p ? p.split(/[\\/]/).filter(Boolean).slice(-2).join('/') : 'unknown project');
const label = (s) => s.title || short(s.project);
const statusText = { working: 'Working', waiting: 'Needs you', idle: 'Idle', ended: 'Ended' };
const fmtUsd = (n) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);
const fmtTokens = (t) => {
  const n = t.in + t.out + t.cacheRead + t.cacheWrite;
  return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
};
const fmtAgo = (ts) => {
  const s = Math.max(0, (Date.now() - Date.parse(ts)) / 1000);
  return s < 60 ? `${Math.round(s)}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
};
const isActive = (s) => s.status === 'working' || s.status === 'waiting' || Date.now() - Date.parse(s.lastTs) < 3_600_000;
const toolOf = (s) => data.adapters?.find((a) => a.runtime === s.runtime);
const toolBadge = (s) => {
  const a = toolOf(s);
  if (!a || (data.adapters.length === 1 && !a.experimental)) return null; // only Claude Code: no label needed
  return el('span', { class: 'badge', title: a.experimental ? `${a.label} support is experimental` : a.label }, a.experimental ? `${a.label} · experimental` : a.label);
};
const resumeCommand = (s) => (toolOf(s)?.resume ?? 'claude --resume {id}').replace('{id}', s.id);
// replaceChildren would print null as text, so optional children are dropped first.
const present = (...kids) => kids.filter((k) => k !== null && k !== undefined && k !== '');
const fmtK = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
const shortFile = (f) => (f ?? '').split(/[\\/]/).slice(-2).join('/');
const shq = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
const muted = new Set(JSON.parse(localStorage.getItem('crewroom-muted') ?? '[]'));
const workerName = (sessionId, agentId) => {
  const s = data.sessions.find((x) => x.id === sessionId);
  if (!s) return 'another session';
  const a = agentId ? s.agents.find((x) => x.id === agentId) : null;
  return `${a ? a.type ?? 'sub-agent' : 'lead'} of ${label(s)}`;
};
// Phase 4: the warm-cache clock for a waiting session (Claude Code only).
function cacheLine(s) {
  const c = s.signals?.cache;
  if (!c) return null;
  const left = Date.parse(c.ts) + c.ttlMs - Date.now();
  if (left > 60_000) return { text: `Cache warm for about ${Math.ceil(left / 60_000)} more min` };
  if (left > 0) return { soon: true, text: 'Cache goes cold in under a minute' };
  return { cold: true, text: `Cache has gone cold: answering now re-reads about ${fmtK(c.tokens)} tokens${c.rereadUsd != null ? ` (≈${fmtUsd(c.rereadUsd)})` : ''}` };
}
function signalBadges(s) {
  const g = s.signals;
  if (!g) return [];
  const b = (text, title) => el('span', { class: 'badge warn', title }, text);
  const out = [];
  if (g.cacheMissesHour >= 3) out.push(b(`cache cold ×${g.cacheMissesHour}`, `${g.cacheMissesHour} cache rebuilds in the last hour${g.cacheMissUsdHour ? `, about ${fmtUsd(g.cacheMissUsdHour)}` : ''}`));
  if (g.looping.length && !muted.has(s.id)) out.push(b('looping', g.looping.map((l) => l.text).join('; ')));
  if (g.conflicts.length) out.push(b(`2 agents editing ${shortFile(g.conflicts[0].file)}`, g.conflicts.map((c) => `${shortFile(c.file)} with the ${workerName(c.withSession, c.withAgent)}`).join('; ')));
  if (g.idleUsdHour != null) out.push(b(`spending while you're away: ${fmtUsd(g.idleUsdHour)}/h`, 'Requests with no prompt from you'));
  if (g.compactions >= 3) out.push(b(`compacted ${g.compactions}×`, 'A fresh session may be cheaper'));
  return out;
}
const needsLabel = (n) => (n.type === 'question' ? 'Question' : n.type === 'idle' ? 'Waiting for you' : 'Permission');

// ---------- tabs ----------
const tabs = [...document.querySelectorAll('[role=tab]')];
function showTab(tab) {
  for (const t of tabs) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    $(t.getAttribute('aria-controls')).hidden = !on;
  }
  if (tab.id === 'tab-cost') loadCost();
  if (tab.id === 'tab-setup') loadSetup();
}
for (const t of tabs) {
  t.addEventListener('click', () => showTab(t));
  t.addEventListener('keydown', (e) => {
    const i = tabs.indexOf(t);
    const next = e.key === 'ArrowRight' ? tabs[(i + 1) % tabs.length] : e.key === 'ArrowLeft' ? tabs[(i - 1 + tabs.length) % tabs.length] : null;
    if (next) {
      e.preventDefault();
      next.focus();
      showTab(next);
    }
  });
}

// ---------- board ----------
function renderBoard() {
  const onlyActive = $('active-only').checked;
  const sessions = data.sessions.filter((s) => !onlyActive || isActive(s));
  const groups = new Map();
  for (const s of sessions) {
    const k = s.project ?? 'unknown project';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(s);
  }
  const reading = data.loading?.running ? `Reading the last day of sessions… ${data.loading.done} of ${data.loading.total || '?'} files. ` : '';
  $('board-summary').textContent = `${reading}${sessions.length} of ${data.sessions.length} sessions from the last day`;
  if (!sessions.length) {
    $('board-groups').replaceChildren(el('p', { class: 'muted' }, reading ? 'Sessions appear here as they are read.' : onlyActive ? 'No active sessions. Clear "Active only" to see the rest of the day.' : 'No sessions yet. Start Claude Code in any project.'));
    return;
  }
  $('board-groups').replaceChildren(
    ...[...groups].map(([project, list]) =>
      el('div', {},
        el('h3', {}, short(project), el('span', { class: 'muted' }, `  ${project}`)),
        el('table', {},
          el('thead', {}, el('tr', {}, ...['Status', 'Session', 'Branch', 'Model', 'Agents', 'Tokens', 'Context', 'API-equivalent spend', 'Last activity'].map((h, i) => el('th', { class: i >= 5 && i <= 7 ? 'num' : undefined, scope: 'col' }, h)))),
          el('tbody', {}, ...list.map(boardRow)),
        ),
      ),
    ),
  );
}

// Agents started from crewroom, with Stop, above the sessions.
function renderRuns() {
  const r = runs();
  $('start-open').hidden = !r.enabled;
  $('stop-all').hidden = !r.list.some(isRunning);
  const modeText = { settings: 'your settings', plan: 'plan only', acceptEdits: 'accept edits' };
  $('runs-list').replaceChildren(...(r.list.length ? [el('h3', {}, 'Started from crewroom'), ...r.list.slice().reverse().map((x) =>
    el('div', { class: 'run-item' },
      el('div', {}, el('span', { class: `pill ${isRunning(x) ? 'working' : x.status === 'failed' ? 'waiting' : 'idle'}` }, runStatusText[x.status] ?? x.status), ' ', short(x.folder),
        el('span', { class: 'muted' }, ` · ${modeText[x.mode] ?? x.mode} · ${x.model === 'default' ? 'default model' : x.model} · started ${fmtAgo(x.started)}${x.costUsd != null ? ` · ≈${fmtUsd(x.costUsd)}` : ''}`)),
      x.error ? el('div', { class: 'bad' }, x.error) : null,
      el('div', { class: 'actions' }, isRunning(x) ? stopButton(x) : null, el('button', { type: 'button', onclick: () => select(x.session, 'lead') }, 'Show timeline'))))] : []));
}

function boardRow(s) {
  const working = s.agents.filter((a) => a.status === 'working').length;
  const open = () => select(s.id, 'lead');
  return el('tr', {
      tabindex: '0',
      class: selected?.sessionId === s.id ? 'selected' : undefined,
      'aria-label': `${label(s)}: ${statusText[s.status]}. Open timeline.`,
      onclick: open,
      onkeydown: (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), open()),
    },
    el('td', {}, el('span', { class: `pill ${s.status}` }, statusText[s.status])),
    el('td', {}, el('div', {}, label(s), toolBadge(s), runFor(s.id) ? el('span', { class: 'badge' }, 'started from crewroom') : null), s.needs ? el('div', { class: 'warn' }, `${needsLabel(s.needs)}: ${s.needs.text ?? ''}`) : null,
      s.tests ? el('div', { class: s.tests.failed ? 'bad' : 'muted' }, `Tests: ${s.tests.passed} passed, ${s.tests.failed} failed`) : null,
      signalBadges(s).length ? el('div', { class: 'signals' }, ...signalBadges(s)) : null),
    el('td', {}, s.branch ?? ''),
    el('td', {}, (s.model ?? '').replace(/^claude-/, '')),
    el('td', {}, s.agents.length ? `${working} working of ${s.agents.length}` : 'none'),
    el('td', { class: 'num' }, fmtTokens(s.tokens)),
    el('td', { class: 'num', title: s.signals?.context ? `${s.signals.context.tokens.toLocaleString()} tokens in the last request` : undefined }, s.signals?.context ? (s.signals.context.pct != null ? `${s.signals.context.pct}%` : fmtK(s.signals.context.tokens)) : ''),
    el('td', { class: 'num' }, s.costUsd != null ? fmtUsd(s.costUsd) : el('span', { class: 'muted' }, 'not reported yet')),
    el('td', {}, el('time', { datetime: s.lastTs }, fmtAgo(s.lastTs))),
  );
}

// ---------- inbox ----------
function pendingItem(p) {
  const answer = (behavior) => async (e) => {
    for (const b of e.currentTarget.parentElement.querySelectorAll('button')) b.disabled = true;
    const res = await runApi(`/api/permissions/${p.id}`, { behavior });
    $('announce').textContent = res.ok ? (behavior === 'allow' ? 'Allowed once.' : 'Denied.') : res.error;
    refresh();
  };
  return el('div', { class: 'inbox-item' },
    el('div', {}, el('strong', { class: 'warn' }, 'Permission'), ` · ${short(p.folder)} `, el('span', { class: 'badge' }, 'started from crewroom'), el('span', { class: 'muted' }, ` · ${fmtAgo(p.since)}`)),
    el('div', {}, `${p.tool}${p.detail ? `: ${p.detail}` : ''}`),
    el('div', { class: 'muted' }, 'No answer in 10 minutes means no.'),
    el('div', { class: 'actions' },
      el('button', { type: 'button', onclick: answer('allow') }, 'Allow once'),
      el('button', { type: 'button', class: 'danger', onclick: answer('deny') }, 'Deny'),
      el('button', { type: 'button', onclick: () => select(p.session, 'lead') }, 'Show timeline')));
}

function renderInbox() {
  const pending = runs().pending ?? [];
  const waitingRun = new Set(pending.map((p) => p.session));
  // A run's prompt is answered from its own item, not with a resume command.
  const items = data.sessions.filter((s) => s.needs && !waitingRun.has(s.id)).sort((a, b) => a.needs.ts.localeCompare(b.needs.ts));
  const count = items.length + pending.length;
  $('inbox-count').textContent = count ? `(${count})` : '';
  document.title = count ? `(${count}) crewroom` : 'crewroom';
  for (const p of pending) {
    if (!announced.has(p.id)) {
      announced.add(p.id);
      $('announce').textContent = `An agent started from crewroom asks to use ${p.tool}${p.detail ? `: ${p.detail}` : ''}`;
    }
  }
  $('hooks-notice').replaceChildren(
    data.hooks.installed ? '' : el('div', { class: 'notice' },
      el('div', {}, 'Permission prompts only show here once crewroom\'s hooks are installed. Questions Claude asks still appear without them. Add them one of two ways:'),
      el('div', {}, 'In Claude Code (recommended): ', el('code', {}, '/plugin marketplace add akshatchitkara/crewroom'), ' then ', el('code', {}, '/plugin install crewroom-hooks@crewroom')),
      el('div', {}, 'Or in a terminal: ', el('code', {}, 'npx crewroom hooks install'))),
  );
  renderWorth();
  if (!items.length && !pending.length) {
    $('inbox-list').replaceChildren(el('p', { class: 'muted' }, 'Nothing needs you right now.'));
    return;
  }
  $('inbox-list').replaceChildren(...pending.map(pendingItem), ...items.map((s) => {
    const resume = resumeCommand(s);
    return el('div', { class: 'inbox-item' },
      el('div', {}, el('strong', { class: 'warn' }, needsLabel(s.needs)), ` · ${label(s)} `, toolBadge(s), el('span', { class: 'muted' }, ` · ${fmtAgo(s.needs.ts)}`)),
      s.needs.text ? el('div', {}, s.needs.text) : null,
      cacheLine(s) ? el('div', { class: cacheLine(s).cold || cacheLine(s).soon ? 'warn' : 'muted' }, cacheLine(s).text) : null,
      el('div', { class: 'muted' }, s.project ?? ''),
      s.needs.type === 'permission' ? el('div', { class: 'muted' }, 'Answer this in the window where it is running.') : null,
      el('div', { class: 'actions' },
        el('button', { type: 'button', 'data-command': resume, onclick: (e) => copy(resume, e.currentTarget) }, 'Copy resume command'),
        continueButton(s),
        s.project ? el('a', { href: `vscode://file${encodeURI(s.project.startsWith('/') ? s.project : '/' + s.project)}` }, 'Open folder in VS Code') : null,
        el('button', { type: 'button', onclick: () => select(s.id, 'lead') }, 'Show timeline'),
      ),
    );
  }));
  for (const s of items) {
    const key = `${s.id}:${s.needs.ts}`;
    if (!announced.has(key)) {
      announced.add(key);
      $('announce').textContent = `${label(s)} needs you: ${s.needs.text ?? needsLabel(s.needs)}`;
    }
  }
}

// ---------- worth a look (phase 4) ----------
let suggestions = { at: 0, list: [] };
async function loadSuggestions() {
  if (Date.now() - suggestions.at < 30_000) return;
  suggestions.at = Date.now();
  try {
    suggestions.list = (await (await fetch('/api/insights?range=7d')).json()).suggestions ?? [];
    renderWorth();
  } catch {
    // keep the last list
  }
}

function renderWorth() {
  loadSuggestions();
  const items = [];
  const actions = (s) => el('div', { class: 'actions' },
    el('button', { type: 'button', 'data-command': resumeCommand(s), onclick: (e) => copy(resumeCommand(s), e.currentTarget) }, 'Copy resume command'),
    el('button', { type: 'button', onclick: () => select(s.id, 'lead') }, 'Show timeline'));
  const seenPairs = new Set();
  for (const s of data.sessions) {
    const g = s.signals;
    if (!g) continue;
    if (g.looping.length && !muted.has(s.id)) {
      const a = actions(s);
      a.append(el('button', { type: 'button', onclick: () => { muted.add(s.id); localStorage.setItem('crewroom-muted', JSON.stringify([...muted])); render(); } }, 'Mute for this session'));
      items.push(el('div', { class: 'inbox-item' }, el('div', {}, el('strong', { class: 'warn' }, 'May be stuck'), ` · ${label(s)} `, toolBadge(s)),
        ...g.looping.map((l) => el('div', {}, `${l.role}: ${l.text}`)), a));
    }
    for (const c of g.conflicts) {
      const key = `${[s.id, c.withSession].sort().join('|')}|${c.file}`; // one item per pair, whichever side reports it
      if (seenPairs.has(key)) continue;
      seenPairs.add(key);
      items.push(el('div', { class: 'inbox-item' }, el('div', {}, el('strong', { class: 'warn' }, 'Edit conflict'), ` · ${label(s)}`),
        el('div', {}, `Two agents are editing ${c.file} in the same folder: this session and the ${workerName(c.withSession, c.withAgent)}.`), actions(s)));
    }
    if (g.idleUsdHour != null) {
      items.push(el('div', { class: 'inbox-item' }, el('div', {}, el('strong', { class: 'warn' }, "Spending while you're away"), ` · ${label(s)}`),
        el('div', {}, `About ${fmtUsd(g.idleUsdHour)} in the last hour with no prompt from you.`),
        el('div', { class: 'muted' }, 'Usual reasons: /loop or scheduled tasks, background-command check-ins, idle compaction (setting idleCompaction), or messages from other sessions.'), actions(s)));
    }
  }
  for (const sg of suggestions.list) {
    const code = el('code', {});
    const btn = el('button', { type: 'button' }, 'Copy command');
    const pick = el('select', { 'aria-label': `Where to allow ${sg.head}` }, ...[['local', 'This project, just me (.claude/settings.local.json)'], ['project', 'This project, everyone (.claude/settings.json)'], ['user', 'All my projects (user settings)']].map(([v, t]) => el('option', { value: v }, t)));
    const update = () => {
      const cmd = `${sg.project && pick.value !== 'user' ? `cd ${shq(sg.project)} && ` : ''}npx crewroom allow add ${shq(sg.rule)} --scope ${pick.value}`;
      code.textContent = cmd;
      btn.dataset.command = cmd;
    };
    pick.addEventListener('change', update);
    btn.addEventListener('click', (e) => copy(btn.dataset.command, e.currentTarget, 'Copy command'));
    update();
    items.push(el('div', { class: 'inbox-item' }, el('div', {}, el('strong', {}, 'Suggested allow rule'), ` · ${sg.head}`),
      el('div', {}, `Asked for permission ${sg.count} times in 7 days, in ${sg.sessions} sessions${sg.project ? ` (mostly ${short(sg.project)})` : ''}. Allowing `, el('code', {}, sg.rule), ' stops these prompts.'),
      el('div', { class: 'actions' }, el('label', {}, 'Where ', pick), btn), el('div', {}, code),
      el('div', { class: 'muted' }, 'The command shows the change, asks first and keeps a backup. Undo with "allow remove".')));
  }
  $('worth-list').replaceChildren(...(items.length ? [el('h2', {}, 'Worth a look'), ...items] : []));
}

async function copy(text, button, reset = 'Copy resume command') {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    button.textContent = text; // clipboard blocked: show it so it can be copied by hand
  }
  setTimeout(() => (button.textContent = reset), 2500);
}

// ---------- cost ----------
for (const b of document.querySelectorAll('[data-range]')) {
  b.addEventListener('click', () => {
    costRange = b.dataset.range;
    for (const x of document.querySelectorAll('[data-range]')) x.setAttribute('aria-pressed', String(x === b));
    loadCost();
  });
}

async function loadCost() {
  $('cost-body').replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
  const r = await (await fetch(`/api/cost?range=${costRange}`)).json();
  const table = (title, rows, note) => el('div', {},
    el('h3', {}, title),
    rows.length ? el('table', {},
      el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, 'Name'), el('th', { scope: 'col', class: 'num' }, 'Spend'))),
      el('tbody', {}, ...rows.slice(0, 15).map((x) => el('tr', {}, el('td', {}, title === 'By project' ? short(x.key) : x.key, x.estimated || note ? el('span', { class: 'badge' }, 'estimate') : null), el('td', { class: 'num' }, fmtUsd(x.usd)))))
    ) : el('p', { class: 'muted' }, 'No spend in this period.'));
  $('cost-body').replaceChildren(...present(
    el('div', { class: 'total' }, fmtUsd(r.totalUsd), r.estimated ? el('span', { class: 'badge' }, 'includes estimates') : null),
    r.unpricedModels.length ? el('p', { class: 'muted' }, `No price known for: ${r.unpricedModels.join(', ')}. Their tokens are not counted.`) : null,
    table('By project', r.byProject),
    table('By model', r.byModel),
    table('By agent role', r.byAgent, true),
    el('p', { class: 'muted' }, 'Spend per agent is an estimate from tokens. Project and model totals match what Claude Code reports for sessions where it has reported cost.'),
    el('div', { id: 'cost-insights' }, el('p', { class: 'muted' }, 'Loading cache, start-up and hook figures…')),
  ));
  const i = await (await fetch(`/api/insights?range=${costRange}`)).json();
  const tbl = (heads, rows) => el('table', {}, el('thead', {}, el('tr', {}, ...heads.map(([h, num]) => el('th', { scope: 'col', class: num ? 'num' : undefined }, h)))), el('tbody', {}, ...rows));
  const td = (x, num, cls) => el('td', { class: [num ? 'num' : '', cls ?? ''].join(' ').trim() || undefined }, x);
  const causes = Object.entries(i.cache.causes).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${CAUSES[k] ?? k} ${v}`).join(', ');
  $('cost-insights').replaceChildren(...present(
    el('h3', {}, 'Cache'),
    i.cache.rows.length ? el('div', {},
      el('p', {}, `${i.cache.misses} cache rebuilds, about ${fmtUsd(i.cache.usd)} more than warm reads would have cost.${causes ? ` Likely causes: ${causes}.` : ''}`),
      tbl([['Session'], ['Agent'], ['Requests', 1], ['Cache hit rate', 1], ['Rebuilds', 1], ['Extra spend', 1], ['Likely cause']],
        i.cache.rows.map((r) => el('tr', {}, td(r.name), td(r.worker), td(r.requests, 1), td(`${Math.round(r.hitRate * 100)}%`, 1), td(r.misses, 1, r.misses >= 3 ? 'warn' : ''), td(fmtUsd(r.usd), 1), td(r.topCause ? CAUSES[r.topCause] : ''))) ),
      el('p', { class: 'muted' }, 'Rebuilds cost 1.25× (5-minute cache) or 2× (1-hour cache) the input price; warm reads cost a tenth or less. To avoid them: don\'t switch model mid-task, compact before a break, and if you often step away for more than 5 minutes, the 1-hour cache (promptCacheTtl, subagentPromptCacheTtl) may be cheaper. Causes are likely, not certain.'),
    ) : el('p', { class: 'muted' }, 'No requests in this period.'),
    el('h3', {}, 'Start-up context'),
    i.baseline.length ? el('div', {},
      tbl([['Project'], ['Sessions', 1], ['First request now', 1], ['Before', 1], ['Change', 1]],
        i.baseline.slice(0, 15).map((b) => el('tr', {}, td(short(b.project)), td(b.sessions, 1), td(fmtK(b.tokens), 1), td(b.before ? fmtK(b.before) : '', 1), td(b.before ? `${b.jumpPct > 0 ? '+' : ''}${b.jumpPct}%` : '', 1, b.flagged ? 'warn' : '')))),
      ...i.baseline.filter((b) => b.flagged).slice(0, 3).map((b) => el('p', { class: 'warn' }, `${short(b.project)}: start-up context grew from ${fmtK(b.before)} to ${fmtK(b.tokens)} tokens around ${new Date(b.since).toLocaleDateString()}. It is paid on every request of every session and sub-agent.`)),
      el('p', { class: 'muted' }, 'Tokens on the first request of each session (system prompt, tools, CLAUDE.md, memory, MCP servers), latest 3 sessions against the 14 days before, over 90 days. To trim it, move CLAUDE.md sections into skills or path rules; Anthropic suggests keeping CLAUDE.md under 200 lines.'),
    ) : el('p', { class: 'muted' }, 'No sessions in the last 90 days.'),
    el('h3', {}, 'Sub-agent models'),
    i.roles.length ? el('div', {},
      tbl([['Role'], ['Model'], ['Tokens', 1], ['Spend', 1], ['Only looked', 1], ['Same tokens on Sonnet 5.5', 1]],
        i.roles.slice(0, 15).map((r) => el('tr', {}, td(r.role), td((r.model ?? '').replace(/^claude-/, '')), td(fmtK(r.tokens), 1), td(r.usd != null ? fmtUsd(r.usd) : 'no price', 1), td(`${Math.round(r.lookShare * 100)}%`, 1, r.suggest ? 'warn' : ''), td(r.cheaperUsd != null ? fmtUsd(r.cheaperUsd) : '', 1)))),
      ...i.roles.filter((r) => r.suggest).slice(0, 3).map(roleSuggestion),
      el('p', { class: 'muted' }, '"Only looked" is the share of tool calls that read, searched or fetched. A role that mostly looks may do as well on a cheaper model; the Sonnet figure is an estimate from the same tokens, and quality may differ.'),
    ) : el('p', { class: 'muted' }, 'No sub-agents in this period.'),
    el('h3', {}, 'Hook health'),
    i.hooks.length ? el('div', {},
      tbl([['Hook'], ['Runs', 1], ['Median', 1], ['Slowest (p95)', 1], ['Blocks', 1], ['Retried after a block', 1]],
        i.hooks.slice(0, 20).map((h) => el('tr', {}, td(h.name), td(h.runs, 1), td(`${h.medianMs} ms`, 1), td(`${h.p95Ms} ms`, 1, h.slow ? 'warn' : ''), td(`${h.blocks} (${Math.round(h.blockRate * 100)}%)`, 1, h.blocksOften ? 'warn' : ''), td(h.retries, 1)))),
      i.hooks.some((h) => h.slow || h.blocksOften) ? el('p', { class: 'warn' }, 'Hooks marked in amber are slow (over 1 second) or block often. A clearer block message, or a rule in CLAUDE.md, may save turns.') : null,
    ) : el('p', { class: 'muted' }, 'No hook runs in this period.'),
  ));
}
function roleSuggestion(r) {
  const text = `${r.role}: ${Math.round(r.lookShare * 100)}% of its tool calls only looked, and it ran on ${(r.model ?? '').replace(/^claude-/, '')} for ${fmtUsd(r.usd)}. On Sonnet 5.5 the same tokens would cost about ${fmtUsd(r.cheaperUsd)}.`;
  if (!r.agentFile) return el('p', { class: 'warn' }, text, el('span', { class: 'muted' }, ' This role has no agent file crewroom can change (a built-in or plugin agent).'));
  const cmd = `${r.agentFile.scope === 'project' ? `cd ${shq(r.agentFile.project)} && ` : ''}npx crewroom agent model ${r.role} sonnet --scope ${r.agentFile.scope}`;
  const btn = el('button', { type: 'button', 'data-command': cmd }, 'Copy command');
  btn.addEventListener('click', (e) => copy(cmd, e.currentTarget, 'Copy command'));
  return el('div', { class: 'notice' }, el('div', {}, text), el('div', { class: 'actions' }, btn, ' ', el('code', {}, cmd)),
    el('div', { class: 'muted' }, 'The command changes only the model: line of the agent file, after showing the change and asking. It keeps a backup.'));
}
const CAUSES = { idle: 'idle too long', model: 'model switched', compaction: 'after a compaction', unknown: 'unknown' };

// ---------- setup (phase 6) ----------
let setupProject = null;
async function loadSetup(refresh = false) {
  const pick = $('setup-project');
  if (!pick.options.length || refresh) {
    const { projects } = await (await fetch('/api/setup')).json();
    const want = setupProject ?? (selected && data.sessions.find((s) => s.id === selected.sessionId)?.project) ?? projects[0] ?? null;
    pick.replaceChildren(...projects.map((p) => el('option', { value: p, selected: p === want }, short(p))));
    setupProject = projects.includes(want) ? want : projects[0] ?? null;
  }
  if (!setupProject) return $('setup-body').replaceChildren(el('p', { class: 'muted' }, 'No projects yet: crewroom shows a project once it has seen a session in it.'));
  $('setup-body').replaceChildren(el('p', { class: 'muted', role: 'status' }, 'Reading your setup… The first time takes a few seconds, while Claude Code lists each plugin.'));
  const res = await fetch(`/api/setup?project=${encodeURIComponent(setupProject)}${refresh ? '&refresh=1' : ''}`);
  if (!res.ok) return $('setup-body').replaceChildren(el('p', { class: 'warn' }, "Couldn't read the setup for this project."));
  renderSetup(await res.json());
}
$('setup-project').addEventListener('change', (e) => {
  setupProject = e.target.value;
  loadSetup();
});
$('setup-refresh').addEventListener('click', () => loadSetup(true));

const usedText = (u) => (u ? `${u.sessions} session${u.sessions === 1 ? '' : 's'}, last ${u.last.slice(0, 10)}` : 'not used in 30 days');
const tokText = (n) => (n == null ? 'not known' : `~${n.toLocaleString()} tokens`);
function copyRow(cmd) {
  const btn = el('button', { type: 'button', 'data-command': cmd }, 'Copy command');
  btn.addEventListener('click', (e) => copy(cmd, e.currentTarget, 'Copy command'));
  return el('div', { class: 'actions' }, btn, ' ', el('code', {}, cmd));
}
function setupTable(caption, heads, rows) {
  return el('table', {}, el('caption', { class: 'sr-only' }, caption),
    el('thead', {}, el('tr', {}, ...heads.map(([h, num]) => el('th', { scope: 'col', class: num ? 'num' : undefined }, h)))),
    el('tbody', {}, ...rows));
}
function renderSetup(r) {
  const td = (x, num) => el('td', { class: num ? 'num' : undefined }, x);
  const unused = r.unused.slice(0, 10);
  const helper = (h) => {
    const te = h.te;
    const compare = h.compare ? (h.compare.enough
      ? el('p', {}, `Estimated cost per session in this project: ${fmtUsd(h.compare.before.medianUsd)} in the 14 days before you installed it (${h.compare.before.sessions} sessions), ${fmtUsd(h.compare.after.medianUsd)} after (${h.compare.after.sessions} sessions). `,
        el('span', { class: 'muted' }, 'Estimate at API prices. Other changes in your work also move this number; it does not prove the plugin caused the change.'))
      : el('p', { class: 'muted' }, `Before and after: not enough sessions yet (${h.compare.before.sessions} before, ${h.compare.after.sessions} after; 5 on each side are needed).`)) : null;
    return el('div', { class: 'run-item' },
      el('h4', {}, h.label, h.on ? null : el('span', { class: 'badge' }, 'off')),
      h.note ? el('p', { class: 'muted' }, h.note) : null,
      te ? el('p', {}, `Micro-skills: ${te.microskills}. Tool pruning: ${te.toolprune}. Loop guard: ${te.loopguard}. It has seen ${te.sessionsSeen} sessions here, learned ${te.facts} facts, proposed ${te.proposal.length} tools to leave out and applied ${te.applied.length}.`,
        te.overheadPct != null ? ` Its own overhead: ${te.overheadPct}%.` : '') : null,
      ...(te?.warnings ?? []).map((w) => el('p', { class: 'warn' }, w)),
      ...(h.pointers ?? []).map((p) => el('p', { class: 'small' }, p)),
      h.command ? el('div', {}, el('p', { class: 'small' }, 'Ask Claude Code to review this project. Run this in Claude Code, and paste the evidence below with it:'), copyRow(h.command)) : null,
      compare);
  };
  const helpers = r.helpers.map(helper);
  const evidence = r.helpers.some((h) => h.command) ? (() => {
    const btn = el('button', { type: 'button' }, 'Copy evidence');
    btn.addEventListener('click', (e) => copy(r.evidence, e.currentTarget, 'Copy evidence'));
    return el('details', {}, el('summary', {}, 'Evidence to paste'), el('pre', { class: 'small' }, r.evidence), btn);
  })() : null;
  $('setup-body').replaceChildren(...present(
    r.claudeNote ? el('p', { class: 'warn' }, r.claudeNote) : null,
    el('h3', {}, 'Every session'),
    el('p', {}, el('strong', {}, `About ${r.total.tokens.toLocaleString()} tokens`), ' are added to every session in this project before you type anything.',
      r.total.unknownPlugins.length ? ` Not known for: ${r.total.unknownPlugins.join(', ')}.` : ''),
    r.total.top.length ? el('p', { class: 'small' }, `Biggest: ${r.total.top.map((t) => `${t.name} (${t.kind}, ~${t.tokens.toLocaleString()})`).join(', ')}.`) : null,
    r.mcp.length ? el('p', { class: 'muted' }, 'MCP servers add their tool lists too; that is not counted here. Run /context in Claude Code to see it.') : null,
    el('h3', {}, 'Not used in 30 days'),
    unused.length ? el('ul', { class: 'plain' }, ...unused.map((u) => el('li', { class: 'run-item' },
      el('div', {}, el('strong', {}, u.name), ` (${u.kind}): ${tokText(u.tokens)} every session.`),
      u.command ? copyRow(u.command) : null,
      el('div', { class: 'muted' }, u.note)))) : el('p', { class: 'muted' }, 'Everything installed was used in the last 30 days.'),
    r.unused.length > unused.length ? el('p', { class: 'muted' }, `${r.unused.length - unused.length} more, with less cost: see npx crewroom setup.`) : null,
    helpers.length ? el('h3', {}, 'Helpers') : null,
    ...helpers,
    evidence,
    el('h3', {}, 'Plugins'),
    r.plugins.length ? setupTable('Plugins', [['Name'], ['On'], ['Every session', 1], ['Used']],
      r.plugins.map((p) => el('tr', {}, td(p.name), td(p.on ? 'on' : 'off'), td(p.on ? tokText(p.alwaysOn) : '', 1), td(p.on ? (p.hooks && !p.used ? 'works through hooks' : usedText(p.used)) : '')))) : el('p', { class: 'muted' }, 'No plugins listed.'),
    el('h3', {}, 'Agents'),
    r.agents.length ? setupTable('Agents', [['Name'], ['Where'], ['Model'], ['Tools'], ['Can act on its own'], ['Used'], ['Checks']],
      r.agents.map((a) => el('tr', {}, td(a.name), td(a.scope), td(a.model ?? 'inherit'), td(a.tools ? a.tools.join(', ') : 'all tools (no tools line)'),
        td(present(['acceptEdits', 'auto', 'bypassPermissions'].includes(a.permissionMode) ? `skips prompts (${a.permissionMode})` : '', a.hooks || a.mcpServers ? 'runs commands' : '', a.memory ? 'can write files (memory)' : '').join('; ') || 'no'),
        td(usedText(a.used)), td(a.checks.length ? el('ul', { class: 'plain' }, ...a.checks.map((c) => el('li', { class: 'warn' }, c))) : 'none')))) : el('p', { class: 'muted' }, 'This project has no agent files, and there are none in your user folder.'),
    ...r.pluginAgentChecks.map((a) => el('p', { class: 'warn' }, `${a.name}: ${a.checks.join(' ')}`)),
    r.builtinAgents.length ? el('p', { class: 'small' }, `Built-in or plugin agents seen here: ${r.builtinAgents.map((b) => b.name).join(', ')}.`) : null,
    r.skills.length ? el('h3', {}, 'Your skills') : null,
    r.skills.length ? setupTable('Your skills', [['Name'], ['Where'], ['Every session (estimate)', 1], ['Used']],
      r.skills.map((s) => el('tr', {}, td(s.name), td(s.scope), td(`~${s.tokens}`, 1), td(usedText(s.used))))) : null,
    r.mcp.length ? el('h3', {}, 'MCP servers') : null,
    r.mcp.length ? setupTable('MCP servers', [['Name'], ['Where'], ['Used']],
      r.mcp.map((m) => el('tr', {}, td(m.name), td(m.scope === 'plugin' ? `plugin ${m.plugin}` : m.scope), td(usedText(m.used))))) : null,
    el('p', { class: 'muted' }, `Counted: ${r.counted} Token figures for plugins come from claude plugin details; for your own skills and agents they are estimates from their descriptions.`),
  ));
}

// ---------- office ----------
// One room per project with an active session; desks for each lead and working sub-agent.
function officeRooms() {
  const rooms = new Map();
  for (const s of data.sessions) {
    if (s.status === 'ended' || !isActive(s)) continue;
    const name = short(s.project);
    if (!rooms.has(name)) rooms.set(name, { name, project: s.project, spendUsd: null, workers: [] });
    const r = rooms.get(name);
    if (s.costUsd != null) r.spendUsd = (r.spendUsd ?? 0) + s.costUsd;
    r.workers.push({ key: `${s.id}:lead`, sessionId: s.id, workerId: 'lead', isLead: true, role: 'lead', tool: toolOf(s)?.label, status: s.leadStatus ?? s.status, lastTool: s.lead?.lastTool, tests: s.tests, title: label(s), cacheSoon: !!(s.needs && cacheLine(s)?.soon), notes: officeNotes(s, null) });
    for (const a of s.agents) {
      if (a.status === 'ended') continue;
      r.workers.push({ key: `${s.id}:${a.id}`, sessionId: s.id, workerId: a.id, isLead: false, role: a.type ?? 'sub-agent', status: a.status, lastTool: a.lastTool, title: label(s), notes: officeNotes(s, a.id) });
    }
  }
  return [...rooms.values()];
}

function officeNotes(s, agentId) {
  const g = s.signals;
  if (!g) return [];
  const notes = [];
  if (!muted.has(s.id) && g.looping.some((l) => l.agent === agentId)) notes.push('looping');
  if (g.conflicts.some(() => agentId === null)) notes.push(`editing ${shortFile(g.conflicts[0].file)} with another agent`);
  if (agentId === null && s.needs && cacheLine(s)?.soon) notes.push('cache goes cold in under a minute');
  return notes;
}

function renderOffice() {
  const rooms = officeRooms();
  office.setRooms(rooms);
  const { shown, hidden } = pickRooms(rooms);
  const item = (w) => el('li', {},
    el('button', {
      type: 'button', class: 'linklike', 'data-key': w.key,
      onclick: () => select(w.sessionId, w.workerId),
      onfocus: () => office.setFocus(w.key), onblur: () => office.setFocus(null),
    }, w.isLead ? `Lead · ${w.title}${w.tool && data.adapters.length > 1 ? ` (${w.tool})` : ''}` : w.role), ' ', el('span', { class: `pill ${w.status}` }, statusText[w.status] ?? w.status),
    ...(w.notes ?? []).map((n) => el('span', { class: 'badge warn' }, n)),
    ...(w.isLead && runFor(w.sessionId) ? present(el('span', { class: 'badge' }, 'started from crewroom'), isRunning(runFor(w.sessionId)) ? stopButton(runFor(w.sessionId)) : null) : []));
  $('office-list').replaceChildren(
    ...(rooms.length ? [] : [el('p', { class: 'muted' }, 'No active projects.')]),
    ...shown.map((r) => el('div', { class: 'room' },
      el('h3', {}, r.name, r.spendUsd != null ? el('span', { class: 'muted' }, `  ${fmtUsd(r.spendUsd)} spent`) : null),
      el('ul', {}, ...r.workers.map(item)))),
    ...(hidden.length ? [el('p', { class: 'muted' }, `Not drawn: ${hidden.map((r) => r.name).join(', ')}.`)] : []),
  );
}
$('pause').addEventListener('click', (e) => {
  const paused = office.togglePause();
  e.currentTarget.setAttribute('aria-pressed', String(paused));
  e.currentTarget.textContent = paused ? 'Resume animation' : 'Pause animation';
});

// ---------- timeline ----------
$('tl-filter').addEventListener('change', () => {
  tlFile = null;
  if (selected) loadTimeline();
});
let tlFile = null; // when set, the Timeline shows only tool calls on this file, from every agent of the session

function select(sessionId, workerId) {
  if (selected?.sessionId !== sessionId) tlFile = null;
  selected = { sessionId, workerId };
  render();
  loadTimeline();
}

async function loadTimeline() {
  const { sessionId, workerId } = selected;
  const s = data.sessions.find((x) => x.id === sessionId);
  const w = workerId === 'lead' ? null : s?.agents.find((a) => a.id === workerId);
  $('tl-who').textContent = s ? `${w ? w.type ?? 'sub-agent' : 'Lead'} · ${label(s)}` : runFor(sessionId) ? `Agent in ${short(runFor(sessionId).folder)}` : '';
  renderRunPanel(sessionId);
  const f = $('tl-filter').value;
  renderOverlap(sessionId, workerId);
  if (f === 'outcomes') return renderOutcomes(sessionId);
  if (f === 'hot') return renderHot(s);
  const events = await (await fetch(`/api/timeline?session=${encodeURIComponent(sessionId)}${tlFile ? '' : `&agent=${encodeURIComponent(workerId)}`}`)).json();
  if (tlFile) {
    const shownFile = events.filter((e) => e.kind === 'tool.start' && (e.tool?.files ?? []).includes(tlFile));
    $('timeline').replaceChildren(
      el('li', {}, el('span', {}, ''), el('span', {}, `Calls on ${tlFile} by every agent of this session (${shownFile.length}) `, el('button', { type: 'button', onclick: () => { tlFile = null; loadTimeline(); } }, 'Show everything'))),
      ...shownFile.map((e) => el('li', {}, el('time', { datetime: e.ts }, clock(e.ts)), el('span', {}, `${e.agent ? e.agent.type ?? 'sub-agent' : 'lead'}: ${e.tool.name}`))),
    );
    return;
  }
  const shown = events.filter((e) =>
    f === 'all' ? e.kind !== 'title' && e.kind !== 'cost' && (e.kind !== 'hook' || e.hook?.blocked)
    : f === 'tool' ? e.kind === 'tool.start'
    : f === 'prompt' ? e.kind === 'prompt'
    : f === 'tests' ? !!e.tests
    : e.kind === 'hook');
  if (!shown.length) {
    $('timeline').replaceChildren(el('li', { class: 'muted' }, el('span', {}, ''), el('span', {}, 'Nothing to show.')));
    return;
  }
  $('timeline').replaceChildren(...shown.map((e) => {
    let what;
    let cls;
    if (e.kind === 'tool.start') what = `${e.tool.name}${e.tool.summary ? ': ' + e.tool.summary : ''}`;
    else if (e.kind === 'tool.end') {
      what = `${e.tool.name} ${e.tool.ok === false ? 'failed' : 'done'}${e.tests ? ` · tests ${e.tests.passed} passed, ${e.tests.failed} failed` : ''}`;
      cls = e.tool.ok === false || e.tests?.failed ? 'bad' : undefined;
    } else if (e.kind === 'prompt') {
      what = `You: ${e.text}`;
      cls = 'prompt';
    } else if (e.kind === 'needs_input') {
      what = `Needs you: ${e.needs?.text ?? e.needs?.type}`;
      cls = 'warn';
    } else if (e.kind === 'hook') {
      what = `Hook ${e.hook?.name ?? e.hook?.event}${e.hook?.blocked ? ' blocked a step' : ''}${e.hook?.ms != null ? ` (${e.hook.ms} ms)` : ''}`;
      cls = e.hook?.blocked ? 'warn' : 'muted';
    } else if (e.kind === 'cache.miss') {
      what = e.text;
      cls = 'warn';
    } else if (e.kind === 'compact') {
      what = `${e.compact?.trigger === 'manual' ? 'Compacted' : 'Auto-compacted'}: ${fmtK(e.compact?.pre ?? 0)} → ${fmtK(e.compact?.post ?? 0)} tokens`;
      cls = 'muted';
    } else if (e.kind === 'agent.stop') what = 'Finished';
    else if (e.kind === 'agent.start') what = 'Started';
    else if (e.kind === 'session.end') what = 'Session ended';
    else what = e.kind;
    return el('li', {}, el('time', { datetime: e.ts }, new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })), el('span', { class: cls }, what));
  }));
}

// The run's header in the Timeline: status, spend, limits, Stop, and the follow-up box once its turn is over.
// Part B: continue a Claude Code session started elsewhere. In place only once it has ended; otherwise a copy.
function continueButton(s) {
  if (!runs().enabled || s.runtime !== 'claude-code' || runFor(s.id) || !s.project) return null;
  const ended = s.status === 'ended';
  return el('button', { type: 'button', onclick: () => openStart(s) }, ended ? 'Continue in crewroom' : 'Continue as a copy');
}

function renderRunPanel(sessionId) {
  const r = runFor(sessionId);
  if (!r) {
    // The original of a copy: say where the copy is (its new ID arrives after it starts).
    const copyOf = runs().list.filter((x) => x.continued?.copy && x.continued.from === sessionId).at(-1);
    if (copyOf) {
      return $('tl-run').replaceChildren(el('div', { class: 'run-item' },
        el('div', {}, el('span', { class: `pill ${isRunning(copyOf) ? 'working' : 'idle'}` }, runStatusText[copyOf.status] ?? copyOf.status), ' Copy continued in crewroom'),
        el('div', { class: 'muted' }, 'This original is never written to.'),
        el('div', { class: 'actions' }, el('button', { type: 'button', onclick: () => select(copyOf.session, 'lead') }, 'Show the copy'))));
    }
    const s = data.sessions.find((x) => x.id === sessionId);
    const b = s && continueButton(s);
    return $('tl-run').replaceChildren(...(b ? [el('div', { class: 'actions' }, b,
      el('span', { class: 'muted small' }, s.status === 'ended' ? 'Resumes this session here.' : 'It may still be open elsewhere, so crewroom works on a copy and never writes to the original.'))] : []));
  }
  const lim = runs().limits;
  const parts = [el('div', {}, el('span', { class: `pill ${isRunning(r) ? 'working' : 'idle'}` }, runStatusText[r.status] ?? r.status), r.continued ? (r.continued.copy ? ' Copy continued in crewroom' : ' Continued in crewroom') : ' Started from crewroom',
    el('span', { class: 'muted' }, `${r.costUsd != null ? ` · ≈${fmtUsd(r.costUsd)} so far` : ''}${lim ? ` · limits per turn: $${lim.maxBudgetUsd}, ${lim.maxTurns} steps` : ''}`))];
  if (r.denied) parts.push(el('div', { class: 'muted' }, `${r.denied} permission request(s) denied.`));
  if (r.error) parts.push(el('div', { class: 'bad' }, r.error));
  if (isRunning(r)) parts.push(el('div', { class: 'actions' }, stopButton(r)));
  else if (r.canFollowUp && runs().enabled) {
    const box = el('textarea', { rows: '3', maxlength: '20000', 'aria-label': 'Follow-up for this agent' });
    const err = el('p', { class: 'bad', role: 'alert' });
    const send = el('button', { type: 'button', onclick: async () => {
      if (!box.value.trim()) return (err.textContent = 'Write a follow-up.');
      send.disabled = true;
      const res = await runApi(`/api/runs/${r.id}/followup`, { prompt: box.value });
      send.disabled = false;
      if (!res.ok) return (err.textContent = res.error);
      box.value = '';
      refresh();
    } }, 'Send follow-up');
    parts.push(el('label', {}, 'Send a follow-up ', box), el('div', { class: 'actions' }, send), err);
  }
  $('tl-run').replaceChildren(el('div', { class: 'run-item' }, ...parts));
}

const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

// Phase 4 part B: sub-agents of this session that read the same things.
async function renderOverlap(sessionId, workerId) {
  if (workerId !== 'lead') return $('tl-extra').replaceChildren();
  const pairs = await (await fetch(`/api/overlap?session=${encodeURIComponent(sessionId)}`)).json();
  if (selected?.sessionId !== sessionId) return;
  $('tl-extra').replaceChildren(...pairs.slice(0, 3).map((p) => el('p', { class: 'warn' },
    `${p.a} and ${p.b} read or searched the same ${p.shared} things${p.examples.length ? ` (e.g. ${p.examples.slice(0, 3).map(shortFile).join(', ')})` : ''}. `,
    el('span', { class: 'muted' }, "Each sub-agent misses the parent's cache, so this is paid in full; one explorer, or passing findings on, would avoid it."))));
}

async function renderOutcomes(sessionId) {
  const rows = await (await fetch(`/api/prompts?session=${encodeURIComponent(sessionId)}`)).json();
  if (!rows.length) return $('timeline').replaceChildren(el('li', { class: 'muted' }, el('span', {}, ''), el('span', {}, 'No prompts in this session.')));
  $('timeline').replaceChildren(...rows.map((r) => el('li', {}, el('time', { datetime: r.ts }, clock(r.ts)), el('span', {},
    el('div', { class: 'prompt' }, `You: ${r.text}`),
    el('div', { class: 'muted' }, [
      `${r.turns} ${r.turns === 1 ? 'request' : 'requests'}`, `${fmtK(r.tokens)} tokens`, r.usd != null ? `about ${fmtUsd(r.usd)}` : null,
      `${r.files} ${r.files === 1 ? 'file' : 'files'} edited`, r.tests ? `tests ${r.tests.passed} passed, ${r.tests.failed} failed` : null,
    ].filter(Boolean).join(' · ')),
    r.corrected ? el('div', { class: 'warn' }, 'You followed up within 2 minutes') : null))));
}

async function renderHot(s) {
  if (!s?.project) return $('timeline').replaceChildren(el('li', { class: 'muted' }, el('span', {}, ''), el('span', {}, 'This session has no project folder.')));
  const hot = await (await fetch(`/api/hot?project=${encodeURIComponent(s.project)}`)).json();
  const items = [
    ...hot.files.map((x) => el('li', {}, el('span', { class: 'num' }, `${x.reads}×`), el('span', {},
      el('button', { type: 'button', class: 'linklike', onclick: () => { tlFile = x.file; $('tl-filter').value = 'all'; loadTimeline(); } }, x.file),
      el('span', { class: 'muted' }, ` read in ${x.sessions} ${x.sessions === 1 ? 'session' : 'sessions'} by ${x.agents} ${x.agents === 1 ? 'agent' : 'agents'}`)))),
    ...hot.searches.map((x) => el('li', {}, el('span', { class: 'num' }, `${x.runs}×`), el('span', {}, `${x.tool}: ${x.pattern}`, el('span', { class: 'muted' }, ` in ${x.sessions} ${x.sessions === 1 ? 'session' : 'sessions'}`)))),
  ];
  $('timeline').replaceChildren(
    el('li', {}, el('span', {}, ''), el('span', { class: 'muted' }, `Read or searched 5 times or more in ${short(s.project)} over 7 days. A read right after an edit of the same file is not counted. A one-line pointer in CLAUDE.md, a path rule or a skill can save the rediscovery. Counts only: crewroom does not store how big each read was.`)),
    ...(items.length ? items : [el('li', { class: 'muted' }, el('span', {}, ''), el('span', {}, 'Nothing read that often this week.'))]),
  );
}

// ---------- import ----------
$('import').addEventListener('click', async () => {
  await fetch('/api/import', { method: 'POST', headers: UI_HEADERS });
  pollImport();
});
async function pollImport() {
  const s = await (await fetch('/api/import')).json();
  $('import').disabled = s.running;
  $('import-status').textContent = s.running ? `Importing ${s.done} of ${s.total} files…` : s.error ? `Import failed: ${s.error}` : s.finishedAt ? 'History imported.' : '';
  if (s.running) setTimeout(pollImport, 1000);
}

// ---------- data ----------
function render() {
  renderRuns();
  renderBoard();
  renderInbox();
  renderOffice();
}

async function refresh() {
  data = await (await fetch('/api/state')).json();
  $('watching').textContent = data.adapters?.length > 1 || data.adapters?.some((a) => a.experimental) ? `Watching: ${data.adapters.map((a) => a.label + (a.experimental ? ' (experimental)' : '')).join(', ')}` : '';
  render();
}

let pending = null;
const es = new EventSource('/api/events');
es.onopen = () => ($('conn').textContent = 'live');
es.onerror = () => ($('conn').textContent = 'reconnecting…');
es.onmessage = () => {
  pending ??= setTimeout(() => {
    pending = null;
    refresh();
    if (selected) loadTimeline();
  }, 250);
};
$('active-only').addEventListener('change', renderBoard);
refresh();
pollImport();
setInterval(refresh, 10_000); // keeps "x ago" and working/idle fresh

// ---------- phase 5: start form, stop all, actions ----------
let continueTarget = null;
$('start-open').addEventListener('click', () => openStart(null));
async function openStart(target) {
  continueTarget = target;
  $('start-error').textContent = '';
  $('start-h').textContent = target ? `${target.status === 'ended' ? 'Continue' : 'Continue as a copy'}: ${label(target)}` : 'Start a Claude Code agent';
  $('start-go').textContent = target ? 'Continue' : 'Start';
  $('start-folder').closest('label').hidden = !!target;
  $('start-folder').closest('label').nextElementSibling.hidden = !!target;
  $('start-folder').required = !target;
  const r = await (await fetch('/api/runs')).json();
  const folders = r.folders ?? [];
  $('start-folder').replaceChildren(...folders.map((f) => el('option', { value: f }, `${short(f)}  (${f})`)));
  $('start-limits').textContent = r.limits ? `Limits: $${r.limits.maxBudgetUsd} and ${r.limits.maxTurns} steps per turn, ${r.limits.maxConcurrent} agents at once, $${r.limits.dailyUsd} a day. Estimates at API prices; on a subscription this is not your bill. Agents use your own login.` : '';
  $('start-mode-note').textContent = 'crewroom never uses bypass or auto mode. If your settings default to one of them, Manual is used instead.';
  if (!folders.length && !target) $('start-error').textContent = 'No project folders yet: use Claude Code in a folder first.';
  $('start-dlg').showModal();
  $('start-prompt').focus();
}
$('start-cancel').addEventListener('click', () => $('start-dlg').close());
$('start-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const prompt = $('start-prompt').value;
  if (!prompt.trim()) return ($('start-error').textContent = 'Write a prompt.');
  $('start-go').disabled = true;
  const choice = { prompt, mode: document.querySelector('input[name=start-mode]:checked').value, model: $('start-model').value };
  const res = continueTarget ? await runApi('/api/runs/continue', { session: continueTarget.id, ...choice }) : await runApi('/api/runs', { folder: $('start-folder').value, ...choice });
  $('start-go').disabled = false;
  if (!res.ok) return ($('start-error').textContent = res.error);
  $('start-prompt').value = '';
  $('start-dlg').close();
  $('announce').textContent = continueTarget ? `Continuing in ${short(res.data.folder)}.` : `Started an agent in ${short(res.data.folder)}.`;
  await refresh();
  select(res.data.session, 'lead');
});
$('stop-all').addEventListener('click', async () => {
  const res = await runApi('/api/runs/stop-all');
  $('announce').textContent = res.ok ? `Stopping ${res.data.stopped} agent(s).` : res.error;
  refresh();
});
$('actions-open').addEventListener('click', async () => {
  const r = runs();
  $('runs-note').textContent = r.enabled ? `Starting agents is on (Claude Code ${r.version ?? ''}). Turn it off with: npx crewroom runs off` : r.reason ?? '';
  const rows = await (await fetch('/api/actions?days=30')).json();
  $('actions-body').replaceChildren(rows.length
    ? el('table', {}, el('thead', {}, el('tr', {}, ...['When', 'Action', 'Result', 'Where'].map((h) => el('th', { scope: 'col' }, h)))),
      el('tbody', {}, ...rows.map((a) => el('tr', {}, el('td', {}, el('time', { datetime: a.ts }, fmtAgo(a.ts))), el('td', {}, a.action),
        el('td', {}, [a.result, a.tool && `${a.tool}${a.detail ? `: ${a.detail}` : ''}`, a.costUsd != null && `≈${fmtUsd(a.costUsd)}`].filter(Boolean).join(' · ')),
        el('td', {}, a.folder ? short(a.folder) : '')))))
    : el('p', { class: 'muted' }, 'crewroom took no actions in the last 30 days.'));
  $('actions-dlg').showModal();
});
$('actions-close').addEventListener('click', () => $('actions-dlg').close());
