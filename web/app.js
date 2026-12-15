// Board, inbox, cost, office and timeline. Plain DOM; no framework.
import { Office, pickRooms } from './office.js';

const $ = (id) => document.getElementById(id);
const UI_HEADERS = { 'x-crewroom-ui': '1' };
let data = { sessions: [], hooks: { installed: false, command: '' } };
let selected = null; // { sessionId, workerId }
let costRange = '30d';
const announced = new Set();

const office = new Office($('office-canvas'), (w) => select(w.sessionId, w.workerId));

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
  $('board-summary').textContent = `${sessions.length} of ${data.sessions.length} sessions from the last day`;
  if (!sessions.length) {
    $('board-groups').replaceChildren(el('p', { class: 'muted' }, onlyActive ? 'No active sessions. Clear "Active only" to see the rest of the day.' : 'No sessions yet. Start Claude Code in any project.'));
    return;
  }
  $('board-groups').replaceChildren(
    ...[...groups].map(([project, list]) =>
      el('div', {},
        el('h3', {}, short(project), el('span', { class: 'muted' }, `  ${project}`)),
        el('table', {},
          el('thead', {}, el('tr', {}, ...['Status', 'Session', 'Branch', 'Model', 'Agents', 'Tokens', 'API-equivalent spend', 'Last activity'].map((h, i) => el('th', { class: i === 5 || i === 6 ? 'num' : undefined, scope: 'col' }, h)))),
          el('tbody', {}, ...list.map(boardRow)),
        ),
      ),
    ),
  );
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
    el('td', {}, el('div', {}, label(s), toolBadge(s)), s.needs ? el('div', { class: 'warn' }, `${needsLabel(s.needs)}: ${s.needs.text ?? ''}`) : null,
      s.tests ? el('div', { class: s.tests.failed ? 'bad' : 'muted' }, `Tests: ${s.tests.passed} passed, ${s.tests.failed} failed`) : null),
    el('td', {}, s.branch ?? ''),
    el('td', {}, (s.model ?? '').replace(/^claude-/, '')),
    el('td', {}, s.agents.length ? `${working} working of ${s.agents.length}` : 'none'),
    el('td', { class: 'num' }, fmtTokens(s.tokens)),
    el('td', { class: 'num' }, s.costUsd != null ? fmtUsd(s.costUsd) : el('span', { class: 'muted' }, 'not reported yet')),
    el('td', {}, el('time', { datetime: s.lastTs }, fmtAgo(s.lastTs))),
  );
}

// ---------- inbox ----------
function renderInbox() {
  const items = data.sessions.filter((s) => s.needs).sort((a, b) => a.needs.ts.localeCompare(b.needs.ts));
  $('inbox-count').textContent = items.length ? `(${items.length})` : '';
  document.title = items.length ? `(${items.length}) crewroom` : 'crewroom';
  $('hooks-notice').replaceChildren(
    data.hooks.installed ? '' : el('div', { class: 'notice' },
      el('div', {}, 'Permission prompts only show here once crewroom\'s hooks are installed. Questions Claude asks still appear without them. Add them one of two ways:'),
      el('div', {}, 'In Claude Code (recommended): ', el('code', {}, '/plugin marketplace add akshatchitkara/crewroom'), ' then ', el('code', {}, '/plugin install crewroom-hooks@crewroom')),
      el('div', {}, 'Or in a terminal: ', el('code', {}, 'npx crewroom hooks install'))),
  );
  if (!items.length) {
    $('inbox-list').replaceChildren(el('p', { class: 'muted' }, 'Nothing needs you right now.'));
    return;
  }
  $('inbox-list').replaceChildren(...items.map((s) => {
    const resume = resumeCommand(s);
    return el('div', { class: 'inbox-item' },
      el('div', {}, el('strong', { class: 'warn' }, needsLabel(s.needs)), ` · ${label(s)} `, toolBadge(s), el('span', { class: 'muted' }, ` · ${fmtAgo(s.needs.ts)}`)),
      s.needs.text ? el('div', {}, s.needs.text) : null,
      el('div', { class: 'muted' }, s.project ?? ''),
      el('div', { class: 'actions' },
        el('button', { type: 'button', 'data-command': resume, onclick: (e) => copy(resume, e.currentTarget) }, 'Copy resume command'),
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

async function copy(text, button) {
  try {
    await navigator.clipboard.writeText(text);
    button.textContent = 'Copied';
  } catch {
    button.textContent = text; // clipboard blocked: show it so it can be copied by hand
  }
  setTimeout(() => (button.textContent = 'Copy resume command'), 2500);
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
  $('cost-body').replaceChildren(
    el('div', { class: 'total' }, fmtUsd(r.totalUsd), r.estimated ? el('span', { class: 'badge' }, 'includes estimates') : null),
    r.unpricedModels.length ? el('p', { class: 'muted' }, `No price known for: ${r.unpricedModels.join(', ')}. Their tokens are not counted.`) : null,
    table('By project', r.byProject),
    table('By model', r.byModel),
    table('By agent role', r.byAgent, true),
    el('p', { class: 'muted' }, 'Spend per agent is an estimate from tokens. Project and model totals match what Claude Code reports for sessions where it has reported cost.'),
  );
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
    r.workers.push({ key: `${s.id}:lead`, sessionId: s.id, workerId: 'lead', isLead: true, role: 'lead', tool: toolOf(s)?.label, status: s.leadStatus ?? s.status, lastTool: s.lead?.lastTool, tests: s.tests, title: label(s) });
    for (const a of s.agents) {
      if (a.status === 'ended') continue;
      r.workers.push({ key: `${s.id}:${a.id}`, sessionId: s.id, workerId: a.id, isLead: false, role: a.type ?? 'sub-agent', status: a.status, lastTool: a.lastTool, title: label(s) });
    }
  }
  return [...rooms.values()];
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
    }, w.isLead ? `Lead · ${w.title}${w.tool && data.adapters.length > 1 ? ` (${w.tool})` : ''}` : w.role), ' ', el('span', { class: `pill ${w.status}` }, statusText[w.status] ?? w.status));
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
$('tl-filter').addEventListener('change', () => selected && loadTimeline());

function select(sessionId, workerId) {
  selected = { sessionId, workerId };
  render();
  loadTimeline();
}

async function loadTimeline() {
  const { sessionId, workerId } = selected;
  const s = data.sessions.find((x) => x.id === sessionId);
  const w = workerId === 'lead' ? null : s?.agents.find((a) => a.id === workerId);
  $('tl-who').textContent = s ? `${w ? w.type ?? 'sub-agent' : 'Lead'} · ${label(s)}` : '';
  const events = await (await fetch(`/api/timeline?session=${encodeURIComponent(sessionId)}&agent=${encodeURIComponent(workerId)}`)).json();
  const f = $('tl-filter').value;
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
    } else if (e.kind === 'agent.stop') what = 'Finished';
    else if (e.kind === 'agent.start') what = 'Started';
    else if (e.kind === 'session.end') what = 'Session ended';
    else what = e.kind;
    return el('li', {}, el('time', { datetime: e.ts }, new Date(e.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })), el('span', { class: cls }, what));
  }));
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
