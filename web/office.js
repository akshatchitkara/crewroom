// Pixel office. Spike art: characters are drawn from tiny pixel maps in code.
// Phase 2 swaps these for a CC0 sprite pack; the mapping from state to picture stays.
const W = 320;
const H = 180;
const SCALE = 3;

// 12x14 seated character. h hair, s skin, k eyes/shoes, c shirt, p trousers.
const BODY = [
  '....hhhh....',
  '...hhhhhh...',
  '...hsssshh..',
  '...sksskss..',
  '...ssssss...',
  '....ssss....',
  '..cccccccc..',
  '.cccccccccc.',
];
const ARMS = {
  down: ['.cccccccccc.', '.sccccccccs.', '.s.cccccc.s.', '...cccccc...', '...pppppp...', '...pp..pp...'],
  typeA: ['.cccccccccc.', '.cccccccccc.', 'ss.cccccc...', '...cccccc.ss', '...pppppp...', '...pp..pp...'],
  typeB: ['.cccccccccc.', '.cccccccccc.', '...cccccc.ss', 'ss.cccccc...', '...pppppp...', '...pp..pp...'],
};
// Raised hand: replace the right side of the top rows.
const HAND_UP = ['..........ss', '..........sc', '..........cc'];

const SHIRTS = ['#4aa3ff', '#ff7a59', '#3ccf8e', '#c084fc', '#ffd166', '#f472b6', '#22d3ee', '#a3e635'];
const HAIR = ['#2b1d14', '#5a3b22', '#d9a441', '#1f2937', '#7c2d12', '#e5e7eb'];
const SKIN = ['#f1c7a3', '#d9a07a', '#a86b46', '#7a4a2c'];

const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

const SCREEN = {
  edit: '#4aa3ff',
  read: '#ffd166',
  term: '#0f1a12',
  agent: '#c084fc',
  idle: '#2a2f3a',
};
function screenKind(tool) {
  if (!tool) return 'idle';
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool.name)) return 'edit';
  if (/^(Read|Grep|Glob|WebFetch|WebSearch|LS)$/.test(tool.name)) return 'read';
  if (tool.name === 'Bash') return 'term';
  if (/^(Agent|Task|SendMessage)$/.test(tool.name)) return 'agent';
  return 'edit';
}

export class Office {
  constructor(canvas, onPick) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.px = document.createElement('canvas');
    this.px.width = W;
    this.px.height = H;
    this.p = this.px.getContext('2d');
    this.room = null;
    this.hits = [];
    this.paused = false;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.onPick = onPick;
    canvas.addEventListener('click', (e) => this.click(e));
    canvas.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && this.room) {
        e.preventDefault();
        onPick({ sessionId: this.room.id, workerId: 'lead' });
      }
    });
    const loop = (t) => {
      if (!this.paused) this.draw(this.reduced ? 0 : t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  setRoom(room) {
    this.room = room;
    if (this.paused || this.reduced) this.draw(0);
  }

  togglePause() {
    this.paused = !this.paused;
    return this.paused;
  }

  click(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    const y = ((e.clientY - r.top) / r.height) * H;
    const hit = this.hits.find((h) => x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h);
    if (hit) this.onPick(hit);
  }

  draw(t) {
    const p = this.p;
    p.imageSmoothingEnabled = false;
    this.drawRoom(p);
    this.hits = [];
    const labels = [];
    const room = this.room;
    if (room) {
      const workers = [{ ...room.lead, status: room.leadStatus ?? room.status, type: 'lead', isLead: true }, ...room.agents.filter((a) => a.status !== 'ended').slice(0, 10)];
      workers.forEach((w, i) => {
        const [dx, dy] = deskPos(i);
        this.drawWorker(p, w, dx, dy, t, room);
        this.hits.push({ x: dx, y: dy - 16, w: 30, h: 30, sessionId: room.id, workerId: w.isLead ? 'lead' : w.id });
        labels.push({ x: dx + 14, y: dy + 17, text: w.isLead ? 'lead' : roleLabel(w.type), status: w.status });
      });
      const here = room.agents.filter((a) => a.status !== 'ended').length;
      if (here > 10) labels.push({ x: 300, y: 172, text: `+${here - 10} more`, status: 'idle' });
    }

    const c = this.ctx;
    c.imageSmoothingEnabled = false;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.drawImage(this.px, 0, 0, W * SCALE, H * SCALE);
    c.font = '600 13px system-ui, sans-serif';
    c.textAlign = 'center';
    for (const l of labels) {
      c.fillStyle = l.status === 'waiting' ? '#ffb020' : l.status === 'ended' ? '#6b7280' : '#e6e8ec';
      c.fillText(l.text, l.x * SCALE, l.y * SCALE);
    }
    c.textAlign = 'left';
    c.fillStyle = '#e6e8ec';
    c.font = '600 14px system-ui, sans-serif';
    if (room) c.fillText(`${room.title || room.project || ''}${room.branch ? '  ·  ' + room.branch : ''}`.slice(0, 80), 10, 22);
    else c.fillText('No sessions yet. Start Claude Code in any project.', 10, 22);
  }

  drawRoom(p) {
    // Wall, skirting, floor tiles, window, door.
    p.fillStyle = '#2b3240';
    p.fillRect(0, 0, W, 44);
    p.fillStyle = '#1e2430';
    p.fillRect(0, 42, W, 3);
    for (let y = 45; y < H; y += 12) for (let x = 0; x < W; x += 12) {
      p.fillStyle = ((x + y) / 12) % 2 ? '#3a3226' : '#40372a';
      p.fillRect(x, y, 12, 12);
    }
    p.fillStyle = '#9cc9ff';
    p.fillRect(20, 12, 34, 20);
    p.fillStyle = '#2b3240';
    p.fillRect(36, 12, 2, 20);
    p.fillRect(20, 21, 34, 2);
    p.fillStyle = '#5b4632';
    p.fillRect(284, 14, 22, 31);
    p.fillStyle = '#d1b07a';
    p.fillRect(301, 30, 2, 2);
    // Plant.
    p.fillStyle = '#7a4a2c';
    p.fillRect(262, 34, 8, 9);
    p.fillStyle = '#3ccf8e';
    p.fillRect(260, 26, 12, 9);
  }

  drawWorker(p, w, dx, dy, t, room) {
    const ended = w.status === 'ended';
    const id = w.isLead ? room.id : w.id;
    // Character (hidden when gone home).
    if (!ended) {
      const pal = {
        h: HAIR[hash(id) % HAIR.length],
        s: SKIN[hash(id + 's') % SKIN.length],
        k: '#14161b',
        c: w.isLead ? '#e6e8ec' : SHIRTS[hash(w.type ?? id) % SHIRTS.length],
        p: '#374151',
      };
      const working = w.status === 'working';
      const waiting = w.status === 'waiting';
      const bob = !working && !waiting && t ? Math.floor(t / 800) % 2 : 0;
      const arms = working ? (Math.floor(t / 180) % 2 ? ARMS.typeA : ARMS.typeB) : ARMS.down;
      const rows = [...BODY, ...arms];
      if (waiting) HAND_UP.forEach((r, i) => (rows[i] = rows[i].slice(0, 9) + r.slice(9)));
      sprite(p, rows, pal, dx + 8, dy - 13 + bob);
      if (waiting && (!t || Math.floor(t / 400) % 2)) bubble(p, dx + 20, dy - 27);
    }
    // Desk and monitor (drawn over the character's legs).
    p.fillStyle = ended ? '#4b3f30' : '#7a5a3a';
    p.fillRect(dx, dy, 30, 9);
    p.fillStyle = '#5b4632';
    p.fillRect(dx + 1, dy + 9, 3, 4);
    p.fillRect(dx + 26, dy + 9, 3, 4);
    p.fillStyle = '#14161b';
    p.fillRect(dx + 1, dy - 8, 10, 8);
    const kind = w.status === 'working' ? screenKind(w.lastTool) : 'idle';
    p.fillStyle = SCREEN[kind];
    p.fillRect(dx + 2, dy - 7, 8, 5);
    if (kind === 'term') {
      const tests = room.tests && w.isLead ? room.tests : null;
      p.fillStyle = tests ? (tests.failed ? '#ff5d5d' : '#3ccf8e') : '#3ccf8e';
      const lines = t ? 1 + (Math.floor(t / 300) % 3) : 3;
      for (let i = 0; i < lines; i++) p.fillRect(dx + 3, dy - 6 + i * 2, 3 + ((i * 3) % 4), 1);
    } else if (kind === 'edit' || kind === 'read') {
      p.fillStyle = kind === 'edit' ? '#dbeafe' : '#7c5c12';
      p.fillRect(dx + 3, dy - 6, 5, 1);
      p.fillRect(dx + 3, dy - 4, 4, 1);
    }
    p.fillStyle = '#14161b';
    p.fillRect(dx + 5, dy - 1, 2, 1);
    // Coffee when idle.
    if (w.status === 'idle') {
      p.fillStyle = '#e6e8ec';
      p.fillRect(dx + 22, dy - 3, 3, 3);
      if (t && Math.floor(t / 600) % 2) {
        p.fillStyle = '#9aa3b2';
        p.fillRect(dx + 23, dy - 6, 1, 2);
      }
    }
  }
}

// "backend-design:component-architect" -> "component-archit…" so labels never overlap.
function roleLabel(type) {
  const t = (type ?? 'agent').split(':').pop();
  return t.length > 16 ? `${t.slice(0, 15)}…` : t;
}

function deskPos(i) {
  if (i === 0) return [145, 70];
  const j = i - 1;
  const perRow = 5;
  return [22 + (j % perRow) * 58, 112 + Math.floor(j / perRow) * 44];
}

function sprite(p, rows, pal, x, y) {
  rows.forEach((row, ry) => {
    for (let rx = 0; rx < row.length; rx++) {
      const col = pal[row[rx]];
      if (!col) continue;
      p.fillStyle = col;
      p.fillRect(x + rx, y + ry, 1, 1);
    }
  });
}

function bubble(p, x, y) {
  p.fillStyle = '#ffffff';
  p.fillRect(x, y, 8, 9);
  p.fillRect(x + 2, y + 9, 2, 2);
  p.fillStyle = '#ffb020';
  p.fillRect(x + 3, y + 1, 2, 5);
  p.fillRect(x + 3, y + 7, 2, 1);
}
