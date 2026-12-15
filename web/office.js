// Pixel office: one room per active project, one desk per agent.
// Art: Kenney's CC0 Roguelike Characters and Roguelike Indoor packs (web/sprites).
// If the sheets fail to load, a code-drawn fallback is used so the view still works.

const ROOM_W = 208;
const ROOM_H = 174;
const GAP = 8;
const CELL = 52; // desk cell width
const PER_ROW = 4;
const HEADER = 14;
const WALL = 28;
const MAX_ROOMS = 6;
const WALK_MS = 1800;

const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

const SCREEN = { edit: '#4aa3ff', read: '#ffd166', term: '#0f1a12', agent: '#c084fc', idle: '#2a2f3a' };
function screenKind(tool) {
  if (!tool) return 'idle';
  if (/^(Edit|Write|MultiEdit|NotebookEdit)$/.test(tool.name)) return 'edit';
  if (/^(Read|Grep|Glob|WebFetch|WebSearch|LS)$/.test(tool.name)) return 'read';
  if (tool.name === 'Bash') return 'term';
  if (/^(Agent|Task|SendMessage)$/.test(tool.name)) return 'agent';
  return 'edit';
}

// "backend-design:component-architect" -> "component-arc…" so labels never overlap.
export function roleLabel(role) {
  const t = (role ?? 'agent').split(':').pop();
  return t.length > 13 ? `${t.slice(0, 12)}…` : t;
}

// Rooms that get drawn: the busiest first, at most MAX_ROOMS, then a "+N more" tile.
export function pickRooms(rooms) {
  const score = (r) => r.workers.reduce((n, w) => n + (w.status === 'waiting' ? 3 : w.status === 'working' ? 2 : 1), 0);
  const sorted = [...rooms].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name));
  return { shown: sorted.slice(0, MAX_ROOMS), hidden: sorted.slice(MAX_ROOMS) };
}

// Desk slots inside a room: leads on the first row, sub-agents on the two rows below.
function slots(workers) {
  const leads = workers.filter((w) => w.isLead).slice(0, PER_ROW);
  const agents = workers.filter((w) => !leads.includes(w));
  const placed = [];
  const row = (list, r) => list.forEach((w, c) => {
    const x0 = (ROOM_W - list.length * CELL) / 2;
    placed.push({ w, x: Math.round(x0 + c * CELL + 10), y: HEADER + WALL + 14 + r * 40 });
  });
  row(leads, 0);
  const fit = agents.slice(0, PER_ROW * 2);
  row(fit.slice(0, PER_ROW), 1);
  row(fit.slice(PER_ROW), 2);
  return { placed, extra: agents.length - fit.length };
}

export class Office {
  constructor(canvas, onPick) {
    this.canvas = canvas;
    canvas.office = this; // lets tests find a character's position
    this.ctx = canvas.getContext('2d');
    this.px = document.createElement('canvas');
    this.p = this.px.getContext('2d');
    this.rooms = [];
    this.hidden = [];
    this.hits = [];
    this.focus = null;
    this.paused = false;
    this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.onPick = onPick;
    this.prev = new Map(); // worker key -> last drawn place, for the walk to the door
    this.leaving = [];
    this.art = null;
    this.loadArt();
    canvas.addEventListener('click', (e) => this.click(e));
    new ResizeObserver(() => this.layout()).observe(canvas.parentElement);
    const loop = (t) => {
      if (!this.paused && !this.reduced && !canvas.closest('[hidden]')) this.draw(t);
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  async loadArt() {
    try {
      const map = await (await fetch('/sprites/sprites.json')).json();
      const load = (src) => new Promise((ok, fail) => {
        const img = new Image();
        img.onload = () => ok(img);
        img.onerror = fail;
        img.src = `/sprites/${src}`;
      });
      const [people, indoor] = await Promise.all([load(map.sheets.people), load(map.sheets.indoor)]);
      this.art = { map, people, indoor };
    } catch {
      this.art = null; // fallback drawing
    }
    this.canvas.dataset.art = this.art ? 'sprites' : 'fallback';
    this.draw(0);
  }

  setRooms(rooms) {
    const { shown, hidden } = pickRooms(rooms);
    const now = performance.now();
    const keep = new Set(shown.flatMap((r) => r.workers.map((w) => w.key)));
    if (!this.reduced && !this.paused) {
      for (const [key, was] of this.prev) {
        // A worker who left a room that is still on screen walks to that room's door.
        if (!keep.has(key) && shown.some((r) => r.name === was.room)) this.leaving.push({ ...was, key, t0: now });
      }
    }
    this.rooms = shown;
    this.hidden = hidden;
    this.layout();
  }

  setFocus(key) {
    this.focus = key;
    this.draw(0);
  }

  togglePause() {
    this.paused = !this.paused;
    return this.paused;
  }

  layout() {
    const n = this.rooms.length + (this.hidden.length ? 1 : 0);
    const cssW = this.canvas.parentElement.clientWidth || 800;
    this.cols = Math.max(1, Math.min(n || 1, 3, Math.floor(cssW / 380) || 1));
    this.rows = Math.max(1, Math.ceil((n || 1) / this.cols));
    const W = this.cols * ROOM_W + (this.cols - 1) * GAP;
    const H = this.rows * ROOM_H + (this.rows - 1) * GAP;
    this.scale = Math.max(2, Math.round((cssW * (devicePixelRatio || 1)) / W));
    if (this.px.width !== W || this.px.height !== H) {
      this.px.width = W;
      this.px.height = H;
    }
    if (this.canvas.width !== W * this.scale || this.canvas.height !== H * this.scale) {
      this.canvas.width = W * this.scale;
      this.canvas.height = H * this.scale;
    }
    this.W = W;
    this.H = H;
    this.draw(0);
  }

  click(e) {
    const r = this.canvas.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * this.W;
    const y = ((e.clientY - r.top) / r.height) * this.H;
    const hit = this.hits.find((h) => x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h);
    if (hit) this.onPick(hit.worker);
  }

  roomOrigin(i) {
    return [(i % this.cols) * (ROOM_W + GAP), Math.floor(i / this.cols) * (ROOM_H + GAP)];
  }

  draw(t) {
    if (!this.W) return;
    const p = this.p;
    p.imageSmoothingEnabled = false;
    p.clearRect(0, 0, this.W, this.H);
    this.hits = [];
    const texts = [];
    const placesNow = new Map();

    this.rooms.forEach((room, i) => {
      const [ox, oy] = this.roomOrigin(i);
      this.drawRoomShell(p, ox, oy, room);
      texts.push({ x: ox + 4, y: oy + 10, text: room.name, align: 'left', size: 7, color: '#e6e8ec', max: 140 });
      if (room.spendUsd != null) texts.push({ x: ox + ROOM_W - 4, y: oy + 10, text: `${fmtUsd(room.spendUsd)} spent`, align: 'right', size: 6, color: '#a3acba' });
      const { placed, extra } = slots(room.workers);
      for (const { w, x, y } of placed) {
        this.drawDesk(p, ox + x, oy + y, w, t);
        this.hits.push({ x: ox + x, y: oy + y - 15, w: 32, h: 31, worker: w });
        placesNow.set(w.key, { room: room.name, x: ox + x, y: oy + y, look: w, door: [ox + ROOM_W - 26, oy + HEADER + WALL - 16] });
        texts.push({ x: ox + x + 16, y: oy + y + 22, text: w.isLead ? 'lead' : roleLabel(w.role), align: 'center', size: 6,
          color: w.status === 'waiting' ? '#ffb020' : w.status === 'working' ? '#9cd0ff' : '#c3c9d4', max: CELL - 2 });
        if (this.focus === w.key) {
          p.strokeStyle = '#5fb0ff';
          p.lineWidth = 1;
          p.strokeRect(ox + x - 2.5, oy + y - 17.5, 37, 43);
        }
      }
      if (extra > 0) texts.push({ x: ox + ROOM_W - 4, y: oy + ROOM_H - 3, text: `+${extra} more at the back`, align: 'right', size: 6, color: '#a3acba' });
    });

    if (this.hidden.length) {
      const [ox, oy] = this.roomOrigin(this.rooms.length);
      p.fillStyle = '#1a1d24';
      p.fillRect(ox, oy, ROOM_W, ROOM_H);
      p.strokeStyle = '#2c313b';
      p.strokeRect(ox + 0.5, oy + 0.5, ROOM_W - 1, ROOM_H - 1);
      texts.push({ x: ox + ROOM_W / 2, y: oy + 60, text: `+${this.hidden.length} more project${this.hidden.length > 1 ? 's' : ''}`, align: 'center', size: 9, color: '#e6e8ec' });
      this.hidden.slice(0, 5).forEach((r, k) => texts.push({ x: ox + ROOM_W / 2, y: oy + 78 + k * 10, text: r.name, align: 'center', size: 6, color: '#a3acba', max: ROOM_W - 16 }));
    }

    // Workers who just finished walk to the door and leave.
    const now = performance.now();
    this.leaving = this.leaving.filter((l) => now - l.t0 < WALK_MS);
    for (const l of this.leaving) {
      const k = (now - l.t0) / WALK_MS;
      const x = l.x + 10 + (l.door[0] - l.x - 10) * k;
      const y = l.y - 11 + (l.door[1] - l.y + 11) * k;
      this.drawPerson(p, Math.round(x), Math.round(y - (Math.floor(now / 150) % 2)), l.look);
    }
    this.prev = placesNow;

    if (!this.rooms.length) texts.push({ x: this.W / 2, y: this.H / 2, text: 'No active projects. Start Claude Code in any project.', align: 'center', size: 7, color: '#a3acba' });

    const c = this.ctx;
    const s = this.scale;
    c.imageSmoothingEnabled = false;
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, this.canvas.width, this.canvas.height);
    c.drawImage(this.px, 0, 0, this.W * s, this.H * s);
    for (const l of texts) {
      c.font = `600 ${l.size * s}px system-ui, sans-serif`;
      c.textAlign = l.align;
      c.fillStyle = l.color;
      c.fillText(fit(c, l.text, l.max ? l.max * s : Infinity), l.x * s, l.y * s);
    }
  }

  tile(p, sheet, [col, row], x, y) {
    const { tile, margin } = this.art.map;
    p.drawImage(this.art[sheet], col * (tile + margin), row * (tile + margin), tile, tile, x, y, tile, tile);
  }

  drawRoomShell(p, ox, oy, room) {
    // Name band, wall, skirting, wooden floor, window, door.
    p.fillStyle = '#0f1115';
    p.fillRect(ox, oy, ROOM_W, HEADER);
    p.fillStyle = '#2b3240';
    p.fillRect(ox, oy + HEADER, ROOM_W, WALL);
    p.fillStyle = '#1e2430';
    p.fillRect(ox, oy + HEADER + WALL - 2, ROOM_W, 2);
    for (let y = oy + HEADER + WALL, r = 0; y < oy + ROOM_H; y += 8, r++) {
      const shift = r % 2 ? 0 : 16;
      for (let x = ox - shift; x < ox + ROOM_W; x += 32) {
        const x0 = Math.max(x, ox);
        p.fillStyle = (x0 + r) % 3 ? '#433628' : '#403426';
        p.fillRect(x0, y, Math.min(x + 31, ox + ROOM_W) - x0, 7);
      }
      p.fillStyle = '#3b3024';
      p.fillRect(ox, y + 7, ROOM_W, 1);
    }
    p.fillStyle = '#9cc9ff';
    p.fillRect(ox + 86, oy + HEADER + 6, 30, 14);
    p.fillStyle = '#2b3240';
    p.fillRect(ox + 100, oy + HEADER + 6, 2, 14);
    p.fillStyle = '#5b4632';
    p.fillRect(ox + ROOM_W - 26, oy + HEADER + 4, 16, WALL - 6);
    p.fillStyle = '#d1b07a';
    p.fillRect(ox + ROOM_W - 13, oy + HEADER + 15, 2, 2);
    if (this.art) {
      const ind = this.art.map.indoor;
      const h = hash(room.name);
      this.tile(p, 'indoor', ind.paintings[h % ind.paintings.length], ox + 40, oy + HEADER + 4);
      this.tile(p, 'indoor', ind.plants[h % ind.plants.length], ox + 6, oy + HEADER + WALL - 14);
    } else {
      p.fillStyle = '#7a4a2c';
      p.fillRect(ox + 8, oy + HEADER + WALL - 9, 8, 7);
      p.fillStyle = '#3ccf8e';
      p.fillRect(ox + 6, oy + HEADER + WALL - 17, 12, 9);
    }
  }

  // Same role, same look; each session's lead wears the white shirt.
  drawPerson(p, x, y, w) {
    const seed = w.isLead ? w.sessionId : w.role ?? 'agent';
    const h = hash(seed);
    if (this.art) {
      const pe = this.art.map.people;
      this.tile(p, 'people', pe.skin[h % pe.skin.length], x, y);
      this.tile(p, 'people', w.isLead ? pe.leadShirt : pe.shirts[h % pe.shirts.length], x, y);
      this.tile(p, 'people', pe.hair[hash(seed + 'h') % pe.hair.length], x, y);
      return;
    }
    p.fillStyle = ['#2b1d14', '#5a3b22', '#d9a441', '#1f2937'][h % 4];
    p.fillRect(x + 4, y + 1, 8, 3);
    p.fillStyle = ['#f1c7a3', '#d9a07a', '#a86b46'][h % 3];
    p.fillRect(x + 4, y + 3, 8, 5);
    p.fillStyle = w.isLead ? '#e6e8ec' : ['#4aa3ff', '#ff7a59', '#3ccf8e', '#c084fc', '#ffd166'][h % 5];
    p.fillRect(x + 2, y + 8, 12, 7);
  }

  drawDesk(p, x, y, w, t) {
    const working = w.status === 'working';
    const waiting = w.status === 'waiting';
    const idle = !working && !waiting;
    // Chair, person (typing bob when working, leaning back when idle), desk, monitor.
    if (this.art) this.tile(p, 'indoor', this.art.map.indoor.chair, x + 10, y - 13);
    const bob = working && t ? Math.floor(t / 160) % 2 : 0;
    this.drawPerson(p, x + 10, y - 11 - bob - (idle ? 2 : 0), w);
    if (this.art) {
      this.tile(p, 'indoor', this.art.map.indoor.deskLeft, x, y);
      this.tile(p, 'indoor', this.art.map.indoor.deskRight, x + 16, y);
    } else {
      p.fillStyle = '#7a5a3a';
      p.fillRect(x, y, 32, 12);
      p.fillStyle = '#5b4632';
      p.fillRect(x + 1, y + 12, 3, 4);
      p.fillRect(x + 28, y + 12, 3, 4);
    }
    p.fillStyle = '#14161b';
    p.fillRect(x + 2, y - 6, 10, 8);
    const kind = working ? screenKind(w.lastTool) : 'idle';
    p.fillStyle = SCREEN[kind];
    p.fillRect(x + 3, y - 5, 8, 5);
    if (kind === 'term') {
      p.fillStyle = w.tests?.failed ? '#ff5d5d' : '#3ccf8e';
      const lines = t ? 1 + (Math.floor(t / 300) % 3) : 3;
      for (let i = 0; i < lines; i++) p.fillRect(x + 4, y - 4 + i * 2, 3 + ((i * 3) % 4), 1);
    } else if (kind === 'edit' || kind === 'read') {
      p.fillStyle = kind === 'edit' ? '#dbeafe' : '#7c5c12';
      p.fillRect(x + 4, y - 4, 5, 1);
      p.fillRect(x + 4, y - 2, 4, 1);
    }
    p.fillStyle = '#14161b';
    p.fillRect(x + 6, y + 2, 2, 1);
    if (idle) {
      p.fillStyle = '#e6e8ec';
      p.fillRect(x + 26, y + 1, 3, 3);
      if (t && Math.floor(t / 600) % 2) {
        p.fillStyle = '#9aa3b2';
        p.fillRect(x + 27, y - 2, 1, 2);
      }
    }
    if (waiting) bubble(p, x + 26, y - 13 - (t ? Math.floor(t / 400) % 2 : 0), w.cacheSoon);
  }
}

const fmtUsd = (n) => (n >= 100 ? `$${n.toFixed(0)}` : `$${n.toFixed(2)}`);

function fit(c, text, max) {
  if (c.measureText(text).width <= max) return text;
  let s = text;
  while (s.length > 1 && c.measureText(`${s}…`).width > max) s = s.slice(0, -1);
  return `${s}…`;
}

// White with an amber "!"; amber with a dark "!" when the cache goes cold in under a minute.
function bubble(p, x, y, urgent) {
  p.fillStyle = urgent ? '#ffb020' : '#ffffff';
  p.fillRect(x, y, 8, 9);
  p.fillRect(x + 2, y + 9, 2, 2);
  p.fillStyle = urgent ? '#14161b' : '#ffb020';
  p.fillRect(x + 3, y + 1, 2, 5);
  p.fillRect(x + 3, y + 7, 2, 1);
}
