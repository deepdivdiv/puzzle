import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, BUCKET } from './config.js';
import { buildEdges, piecePath, renderPiece } from './jigsaw.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (s) => document.querySelector(s);
const NICK_KEY = 'puzzle.nick';
const MAX_IMAGE_SIDE = 1600;
const HOLD_REFRESH_MS = 8000;
const DRAG_SEND_MS = 50;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];

// =====================================================================
// 공통
// =====================================================================
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

function errText(err) {
  const m = (err && (err.message || err.error_description || String(err))) || '알 수 없는 오류';
  if (m.includes('ROOM_NOT_FOUND')) return '그 초대코드의 방을 찾을 수 없어요.';
  if (/anonymous/i.test(m)) return 'Supabase에서 익명 로그인(Anonymous sign-ins)을 켜야 해요.';
  if (m.includes('NOT_OWNER')) return '방장만 할 수 있어요.';
  if (m.includes('NOT_MEMBER')) return '이 방의 참여자가 아니에요.';
  if (m.includes('TOO_FAST')) return '메시지를 너무 빨리 보내고 있어요. 잠시 후에 보내주세요.';
  if (m.includes('Failed to fetch')) return '인터넷 연결을 확인해 주세요.';
  return m;
}

let authPromise = null;
function ensureAuth() {
  if (!authPromise) {
    authPromise = (async () => {
      const { data: { session } } = await sb.auth.getSession();
      if (session) return session.user;
      const { data, error } = await sb.auth.signInAnonymously();
      if (error) throw error;
      return data.user;
    })().catch((e) => { authPromise = null; throw e; });
  }
  return authPromise;
}

function colorOf(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `hsl(${h % 360} 80% 62%)`;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const getNick = () => localStorage.getItem(NICK_KEY) || '';
const setNick = (n) => localStorage.setItem(NICK_KEY, n);
const round1 = (n) => Math.round(n * 10) / 10;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

function askNick() {
  return new Promise((resolve) => {
    const modal = $('#nick-modal');
    const input = $('#n-nick');
    input.value = getNick();
    modal.hidden = false;
    input.focus();
    const done = (v) => {
      modal.hidden = true;
      $('#nick-form').onsubmit = null;
      $('#n-cancel').onclick = null;
      resolve(v);
    };
    $('#nick-form').onsubmit = (e) => { e.preventDefault(); const v = input.value.trim(); if (v) done(v); };
    $('#n-cancel').onclick = () => done(null);
  });
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('퍼즐 이미지를 불러오지 못했어요.'));
    img.src = url;
  });
}

// =====================================================================
// 라우팅: #/ = 홈, #/r/코드 = 방
// =====================================================================
function route() {
  leaveRoom();
  const m = location.hash.match(/^#\/r\/([A-Za-z0-9]{4,10})$/);
  if (m) enterRoom(m[1].toUpperCase());
  else showHome();
}
window.addEventListener('hashchange', route);

// =====================================================================
// 홈
// =====================================================================
function showHome() {
  $('#room').hidden = true;
  $('#home').hidden = false;
  $('#c-nick').value = $('#j-nick').value = getNick();
}

$('#c-file').addEventListener('change', () => {
  const f = $('#c-file').files[0];
  if (!f) return;
  const pv = $('#c-preview');
  if (pv.src) URL.revokeObjectURL(pv.src);
  pv.src = URL.createObjectURL(f);
  pv.hidden = false;
  $('#c-drop-text').hidden = true;
});

$('#join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const raw = $('#j-code').value.trim();
  const m = raw.match(/([A-Za-z0-9]{4,10})\s*$/);
  const nick = $('#j-nick').value.trim();
  if (!m || !nick) return;
  setNick(nick);
  location.hash = '#/r/' + m[1].toUpperCase();
});

$('#create-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const file = $('#c-file').files[0];
  const nick = $('#c-nick').value.trim();
  const count = Number($('#c-count').value);
  if (!file || !nick) return;
  setNick(nick);
  const btn = $('#c-btn');
  const status = $('#c-status');
  btn.disabled = true;
  try {
    status.textContent = '로그인 중…';
    const user = await ensureAuth();
    status.textContent = '사진 줄이는 중…';
    const { blob, w, h } = await resizeImage(file, MAX_IMAGE_SIDE);
    if (Math.min(w, h) < 200) throw new Error('사진이 너무 작아요. 더 큰 사진을 골라주세요.');
    status.textContent = '사진 올리는 중…';
    const path = `${user.id}/${crypto.randomUUID()}.jpg`;
    const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: false });
    if (up.error) throw up.error;
    status.textContent = '방 만드는 중…';
    const { cols, rows } = gridFor(count, w, h);
    const { data: code, error } = await sb.rpc('create_room', {
      p_nickname: nick, p_image_path: path, p_img_w: w, p_img_h: h,
      p_cols: cols, p_rows: rows, p_seed: Math.floor(Math.random() * 2 ** 31),
      p_offsets: scatterOffsets(cols, rows, w, h),
    });
    if (error) throw error;
    status.textContent = '';
    location.hash = '#/r/' + code;
  } catch (err) {
    status.textContent = '';
    toast(errText(err), 4000);
  } finally {
    btn.disabled = false;
  }
});

async function resizeImage(file, maxSide) {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * k);
  const h = Math.round(bmp.height * k);
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').drawImage(bmp, 0, 0, w, h);
  bmp.close?.();
  const blob = await new Promise((res, rej) =>
    cv.toBlob((b) => (b ? res(b) : rej(new Error('사진 변환에 실패했어요.'))), 'image/jpeg', 0.88));
  return { blob, w, h };
}

function gridFor(n, w, h) {
  const cols = Math.max(2, Math.round(Math.sqrt((n * w) / h)));
  const rows = Math.max(2, Math.round(n / cols));
  return { cols, rows };
}

// 판(정답 영역) 바깥으로 조각을 흩뿌려요. 결과는 [ox, oy] 목록.
function scatterOffsets(cols, rows, W, H) {
  const pw = W / cols, ph = H / rows;
  const pad = Math.max(pw, ph) * 0.4;
  const L = -W * 0.6, R = W * 1.6, T = -H * 0.5, B = H * 1.5;
  const out = [];
  for (let i = 0; i < cols * rows; i++) {
    const c = i % cols, r = Math.floor(i / cols);
    let x, y, tries = 0;
    do {
      x = L + Math.random() * (R - L - pw);
      y = T + Math.random() * (B - T - ph);
      tries++;
    } while (tries < 60 && x + pw > -pad && x < W + pad && y + ph > -pad && y < H + pad);
    out.push([round1(x - c * pw), round1(y - r * ph)]);
  }
  return out;
}

// =====================================================================
// 방
// =====================================================================
let G = null; // 지금 들어가 있는 방의 상태

function leaveRoom() {
  if (!G) return;
  G.alive = false;
  G.ac.abort();
  if (G.drag) clearInterval(G.drag.refresh);
  if (G.ch) sb.removeChannel(G.ch);
  if (G.raf) cancelAnimationFrame(G.raf);
  G.ro?.disconnect();
  G = null;
  $('#r-done').hidden = true;
  $('#r-people').innerHTML = '';
  $('#chat').hidden = true;
  $('#chat-list').innerHTML = '';
  $('#chat-input').value = '';
  $('#r-chat-badge').hidden = true;
}

function setLoading(text) {
  $('#r-loading').hidden = !text;
  if (text) $('#r-loading-text').textContent = text;
}

async function enterRoom(code) {
  $('#home').hidden = true;
  $('#room').hidden = false;
  $('#r-code').textContent = code;
  $('#r-shuffle').hidden = $('#r-delete').hidden = true;
  setLoading('방에 들어가는 중…');
  const S = (G = {
    alive: true, code, ac: new AbortController(),
    cam: { x: 0, y: 0, s: 1 }, minS: 0.05, maxS: 10,
    pointers: new Map(), drag: null, pan: null, pinch: null,
    ghost: false, doneShown: false, scores: new Map(), online: [],
    msgIds: new Set(), lastMsgId: 0, unread: 0,
  });
  try {
    let nick = getNick();
    if (!nick) {
      setLoading('');
      nick = await askNick();
      if (!S.alive) return;
      if (!nick) { location.hash = ''; return; }
      setNick(nick);
      setLoading('방에 들어가는 중…');
    }
    S.nick = nick;
    const user = await ensureAuth();
    S.me = user.id;
    const { data: roomId, error: je } = await sb.rpc('join_room', { p_code: code, p_nickname: nick });
    if (je) throw je;
    if (!S.alive) return;

    const [r1, r2, r3, r4] = await Promise.all([
      sb.from('rooms').select('*').eq('id', roomId).single(),
      sb.from('pieces').select('idx,group_id,ox,oy,locked,held_by').eq('room_id', roomId).order('idx'),
      sb.from('members').select('user_id,nickname,score').eq('room_id', roomId),
      sb.from('messages').select('id,user_id,nickname,body,created_at')
        .eq('room_id', roomId).order('id', { ascending: false }).limit(50),
    ]);
    for (const r of [r1, r2, r3, r4]) if (r.error) throw r.error;
    if (!S.alive) return;
    const room = (S.room = r1.data);
    for (const m of r3.data) S.scores.set(m.user_id, m);

    setLoading('사진 불러오는 중…');
    const url = sb.storage.from(BUCKET).getPublicUrl(room.image_path).data.publicUrl;
    const img = (S.img = await loadImage(url));
    if (!S.alive) return;

    setLoading('조각 만드는 중…');
    await new Promise((r) => setTimeout(r, 0));
    buildPieces(S, r2.data);
    if (!S.alive) return;

    setupCanvas(S);
    setupRealtime(S);
    setupButtons(S);
    setupChat(S, r4.data.reverse());
    $('#r-shuffle').hidden = $('#r-delete').hidden = room.owner !== S.me;
    fitView(true);
    updateProgress();
    renderPeople();
    setLoading('');
  } catch (err) {
    if (!S.alive) return;
    toast(errText(err), 4000);
    location.hash = '';
  }
}

function buildPieces(S, rows) {
  const { room, img } = S;
  const W = room.img_w, H = room.img_h, cols = room.cols, rws = room.rows;
  S.W = W; S.H = H; S.cols = cols; S.rows = rws;
  S.pw = W / cols; S.ph = H / rws;
  S.pad = Math.ceil(Math.max(S.pw, S.ph) * 0.4);
  S.tol = Math.min(S.pw, S.ph) * 0.25;
  const E = buildEdges(cols, rws, room.seed);
  S.pieces = rows.map((row) => {
    const c = row.idx % cols, r = Math.floor(row.idx / cols);
    const path = piecePath(r, c, S.pw, S.ph, S.pad, E, cols, rws);
    return {
      idx: row.idx, c, r, path,
      gid: row.group_id, ox: row.ox, oy: row.oy, locked: row.locked, heldBy: row.held_by,
      canvas: renderPiece(img, path, r, c, S.pw, S.ph, S.pad, W, H),
    };
  });
  S.grid = (c, r) => (c < 0 || r < 0 || c >= cols || r >= rws ? null : S.pieces[r * cols + c]);
  S.z = S.pieces.map((p) => p.idx).sort((a, b) => S.pieces[b].locked - S.pieces[a].locked);
  S.hitCtx = document.createElement('canvas').getContext('2d');
}

// ---------- 화면 그리기 ----------
function markDirty() {
  if (G && !G.raf) G.raf = requestAnimationFrame(draw);
}

function draw() {
  const S = G;
  if (!S) return;
  S.raf = 0;
  const { ctx, cv, cam, dpr } = S;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  const k = cam.s * dpr;
  ctx.setTransform(k, 0, 0, k, -cam.x * k, -cam.y * k);

  // 정답 판
  ctx.fillStyle = 'rgba(255,255,255,0.05)';
  ctx.fillRect(0, 0, S.W, S.H);
  if (S.ghost) {
    ctx.globalAlpha = 0.22;
    ctx.drawImage(S.img, 0, 0, S.W, S.H);
    ctx.globalAlpha = 1;
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.25)';
  ctx.lineWidth = 2 / cam.s;
  ctx.strokeRect(0, 0, S.W, S.H);

  // 조각
  for (const i of S.z) {
    const p = S.pieces[i];
    ctx.drawImage(p.canvas, p.c * S.pw + p.ox - S.pad, p.r * S.ph + p.oy - S.pad);
  }

  // 다른 사람이 잡고 있는 조각 테두리
  ctx.lineWidth = 3 / cam.s;
  for (const p of S.pieces) {
    if (!p.heldBy || p.heldBy === S.me || p.locked) continue;
    ctx.save();
    ctx.translate(p.c * S.pw + p.ox - S.pad, p.r * S.ph + p.oy - S.pad);
    ctx.strokeStyle = colorOf(p.heldBy);
    ctx.stroke(p.path);
    ctx.restore();
  }
}

function setupCanvas(S) {
  const cv = (S.cv = $('#board'));
  S.ctx = cv.getContext('2d');
  const resize = () => {
    S.dpr = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = Math.round(cv.clientWidth * S.dpr);
    cv.height = Math.round(cv.clientHeight * S.dpr);
    markDirty();
  };
  resize();
  S.ro = new ResizeObserver(resize);
  S.ro.observe(cv);

  const sig = { signal: S.ac.signal };
  const pos = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

  cv.addEventListener('pointerdown', (e) => {
    cv.setPointerCapture(e.pointerId);
    const p = pos(e);
    S.pointers.set(e.pointerId, p);
    if (S.pointers.size === 1) {
      const w = toWorld(p.x, p.y);
      const piece = hit(w.x, w.y);
      if (piece && !piece.locked) startDrag(piece, w, e.pointerId);
      else S.pan = { id: e.pointerId, sx: p.x, sy: p.y, cx: S.cam.x, cy: S.cam.y };
    } else if (S.pointers.size === 2) {
      if (S.drag) endDrag();
      S.pan = null;
      const [a, b] = [...S.pointers.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      S.pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, s0: S.cam.s, w: toWorld(mid.x, mid.y) };
    }
  }, sig);

  cv.addEventListener('pointermove', (e) => {
    if (!S.pointers.has(e.pointerId)) return;
    const p = pos(e);
    S.pointers.set(e.pointerId, p);
    if (S.pinch && S.pointers.size >= 2) {
      const [a, b] = [...S.pointers.values()];
      const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const s = clamp(S.pinch.s0 * (Math.hypot(a.x - b.x, a.y - b.y) / S.pinch.d0), S.minS, S.maxS);
      S.cam.s = s;
      S.cam.x = S.pinch.w.x - mid.x / s;
      S.cam.y = S.pinch.w.y - mid.y / s;
      markDirty();
    } else if (S.drag && S.drag.pointerId === e.pointerId) {
      moveDrag(toWorld(p.x, p.y));
    } else if (S.pan && S.pan.id === e.pointerId) {
      S.cam.x = S.pan.cx - (p.x - S.pan.sx) / S.cam.s;
      S.cam.y = S.pan.cy - (p.y - S.pan.sy) / S.cam.s;
      markDirty();
    }
  }, sig);

  const up = (e) => {
    if (!S.pointers.has(e.pointerId)) return;
    S.pointers.delete(e.pointerId);
    if (S.drag && S.drag.pointerId === e.pointerId) endDrag();
    if (S.pan && S.pan.id === e.pointerId) S.pan = null;
    if (S.pinch && S.pointers.size < 2) {
      S.pinch = null;
      const rest = [...S.pointers.entries()][0];
      if (rest) S.pan = { id: rest[0], sx: rest[1].x, sy: rest[1].y, cx: S.cam.x, cy: S.cam.y };
    }
  };
  cv.addEventListener('pointerup', up, sig);
  cv.addEventListener('pointercancel', up, sig);
  cv.addEventListener('contextmenu', (e) => e.preventDefault(), sig);
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = pos(e);
    zoomAt(p.x, p.y, Math.exp(-e.deltaY * 0.0015));
  }, { passive: false, signal: S.ac.signal });
}

function toWorld(sx, sy) {
  return { x: G.cam.x + sx / G.cam.s, y: G.cam.y + sy / G.cam.s };
}

function zoomAt(sx, sy, f) {
  const w = toWorld(sx, sy);
  const s = clamp(G.cam.s * f, G.minS, G.maxS);
  G.cam.s = s;
  G.cam.x = w.x - sx / s;
  G.cam.y = w.y - sy / s;
  markDirty();
}

function fitView(first) {
  const S = G;
  let x0 = 0, y0 = 0, x1 = S.W, y1 = S.H;
  for (const p of S.pieces) {
    const x = p.c * S.pw + p.ox, y = p.r * S.ph + p.oy;
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x + S.pw); y1 = Math.max(y1, y + S.ph);
  }
  x0 -= S.pad; y0 -= S.pad; x1 += S.pad; y1 += S.pad;
  const vw = S.cv.clientWidth, vh = S.cv.clientHeight;
  const s = Math.min(vw / (x1 - x0), vh / (y1 - y0)) * 0.9;
  if (first) { S.minS = s * 0.4; S.maxS = Math.max(s * 8, 3); }
  S.cam.s = s;
  S.cam.x = x0 - (vw / s - (x1 - x0)) / 2;
  S.cam.y = y0 - (vh / s - (y1 - y0)) / 2;
  markDirty();
}

function hit(wx, wy) {
  const S = G;
  for (let k = S.z.length - 1; k >= 0; k--) {
    const p = S.pieces[S.z[k]];
    const lx = wx - (p.c * S.pw + p.ox - S.pad);
    const ly = wy - (p.r * S.ph + p.oy - S.pad);
    if (lx < 0 || ly < 0 || lx > p.canvas.width || ly > p.canvas.height) continue;
    if (S.hitCtx.isPointInPath(p.path, lx, ly)) return p;
  }
  return null;
}

function bringToFront(gid) {
  const S = G;
  const top = [], rest = [];
  for (const i of S.z) (S.pieces[i].gid === gid ? top : rest).push(i);
  S.z = rest.concat(top);
}

function sendToBack(idxs) {
  const S = G;
  const set = new Set(idxs);
  S.z = idxs.concat(S.z.filter((i) => !set.has(i)));
}

// ---------- 끌기 ----------
function startDrag(piece, w, pointerId) {
  const S = G;
  const gid = piece.gid;
  const group = S.pieces.filter((q) => q.gid === gid);
  bringToFront(gid);
  const d = { gid, group, pointerId, sx: w.x, sy: w.y, ox0: piece.ox, oy0: piece.oy, lastSend: 0 };
  const grabOnce = () => sb.rpc('grab_group', { p_room: S.room.id, p_gid: gid });
  d.grab = grabOnce()
    .then(({ data, error }) => { if (error) toast(errText(error)); return data === true; })
    .catch(() => false);
  d.grab.then((ok) => {
    if (ok || !S.alive) return;
    d.cancelled = true;
    clearInterval(d.refresh);
    for (const q of group) { q.ox = d.ox0; q.oy = d.oy0; }
    if (S.drag === d) S.drag = null;
    toast('다른 사람이 잡고 있는 조각이에요');
    markDirty();
  });
  d.refresh = setInterval(() => { grabOnce(); }, HOLD_REFRESH_MS);
  S.drag = d;
  markDirty();
}

function moveDrag(w) {
  const S = G;
  const d = S.drag;
  const nx = d.ox0 + (w.x - d.sx);
  const ny = d.oy0 + (w.y - d.sy);
  for (const q of d.group) { q.ox = nx; q.oy = ny; }
  const now = performance.now();
  if (now - d.lastSend > DRAG_SEND_MS) {
    d.lastSend = now;
    sendDrag(d.gid, nx, ny);
  }
  markDirty();
}

function sendDrag(gid, ox, oy) {
  G.ch?.send({ type: 'broadcast', event: 'drag', payload: { gid, ox: round1(ox), oy: round1(oy), uid: G.me } });
}

// 놓았을 때: 정답 자리나 이웃 조각에 가까우면 딱 붙여요.
function computeDrop(d) {
  const S = G;
  let ox = d.group[0].ox, oy = d.group[0].oy;
  if (Math.abs(ox) < S.tol && Math.abs(oy) < S.tol) {
    ox = 0; oy = 0;
  } else {
    outer: for (const p of d.group) {
      for (const [dc, dr] of DIRS) {
        const n = S.grid(p.c + dc, p.r + dr);
        if (!n || n.gid === d.gid) continue;
        if (Math.abs(n.ox - ox) < S.tol && Math.abs(n.oy - oy) < S.tol) { ox = n.ox; oy = n.oy; break outer; }
      }
    }
  }
  // 어느 그룹과 합칠지는 서버가 정해요.
  return { ox, oy };
}

async function endDrag() {
  const S = G;
  const d = S.drag;
  S.drag = null;
  clearInterval(d.refresh);
  if (d.cancelled) return;
  const res = computeDrop(d);
  for (const q of d.group) { q.ox = res.ox; q.oy = res.oy; }
  sendDrag(d.gid, res.ox, res.oy);
  markDirty();
  const ok = await d.grab;
  if (!ok || !S.alive) return;
  const { data, error } = await sb.rpc('drop_group', {
    p_room: S.room.id, p_gid: d.gid, p_ox: res.ox, p_oy: res.oy,
  });
  if (!S.alive) return;
  if (error) { toast(errText(error)); resync(); return; }
  applyRows(data.rows);
}

// ---------- 서버에서 온 조각 정보 반영 ----------
function applyRows(rows) {
  const S = G;
  if (!S || !rows) return;
  const newlyLocked = [];
  for (const row of rows) {
    const p = S.pieces[row.idx];
    if (!p) continue;
    const draggingThis = S.drag && S.drag.gid === p.gid;
    const wasLocked = p.locked;
    p.gid = row.group_id;
    p.locked = row.locked;
    p.heldBy = row.held_by;
    // 내가 잡고 있는 동안에는 내 화면 위치가 기준이에요.
    if (!draggingThis && row.held_by !== S.me) { p.ox = row.ox; p.oy = row.oy; }
    if (draggingThis && !S.drag.group.includes(p)) S.drag.group.push(p);
    if (!wasLocked && p.locked) newlyLocked.push(p.idx);
  }
  if (newlyLocked.length) sendToBack(newlyLocked);
  updateProgress();
  markDirty();
}

async function resync() {
  const S = G;
  if (!S) return;
  const [{ data, error }, { data: msgs }] = await Promise.all([
    sb.from('pieces').select('idx,group_id,ox,oy,locked,held_by').eq('room_id', S.room.id),
    sb.from('messages').select('id,user_id,nickname,body,created_at')
      .eq('room_id', S.room.id).gt('id', S.lastMsgId).order('id').limit(100),
  ]);
  if (error || G !== S) return;
  applyRows(data);
  for (const m of msgs || []) addMessage(m, true);
}

function updateProgress() {
  const S = G;
  const n = S.pieces.length;
  const groups = new Set(S.pieces.map((p) => p.gid)).size;
  const pct = n <= 1 ? 100 : Math.round(((n - groups) / (n - 1)) * 100);
  $('#r-bar').style.width = pct + '%';
  $('#r-pct').textContent = pct + '%';
  if (groups === 1 && !S.doneShown) {
    S.doneShown = true;
    showDone();
  }
}

async function showDone() {
  const S = G;
  const [{ data: room }, { data: mems }] = await Promise.all([
    sb.from('rooms').select('started_at,completed_at').eq('id', S.room.id).single(),
    sb.from('members').select('user_id,nickname,score').eq('room_id', S.room.id).order('score', { ascending: false }),
  ]);
  if (G !== S) return;
  if (room) {
    const ms = new Date(room.completed_at || Date.now()) - new Date(room.started_at);
    const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000);
    $('#r-done-time').textContent = `걸린 시간 ${m}분 ${s}초 · ${S.pieces.length}조각`;
  }
  $('#r-done-rank').innerHTML = (mems || [])
    .map((m) => `<li><span style="color:${colorOf(m.user_id)}">●</span> ${esc(m.nickname)} — ${m.score}번 맞춤</li>`)
    .join('');
  $('#r-done').hidden = false;
}

// ---------- 실시간 ----------
function setupRealtime(S) {
  const ch =(S.ch = sb.channel('room:' + S.room.id, {
    config: { broadcast: { self: false }, presence: { key: S.me } },
  }));
  ch.on('broadcast', { event: 'drag' }, ({ payload: m }) => {
    if (G !== S || (S.drag && S.drag.gid === m.gid)) return;
    let any = false;
    for (const p of S.pieces) {
      if (p.gid === m.gid && !p.locked) { p.ox = m.ox; p.oy = m.oy; p.heldBy = m.uid; any = true; }
    }
    if (any) {
      if (S.remoteTop !== m.gid) { S.remoteTop = m.gid; bringToFront(m.gid); }
      markDirty();
    }
  })
    .on('broadcast', { event: 'reset' }, () => {
      if (G !== S) return;
      S.doneShown = false;
      $('#r-done').hidden = true;
      toast('방장이 조각을 다시 섞었어요');
      resync().then(() => G === S && fitView());
    })
    .on('broadcast', { event: 'deleted' }, () => {
      if (G !== S) return;
      toast('방장이 방을 삭제했어요', 4000);
      location.hash = '';
    })
    .on('postgres_changes',
      { event: 'UPDATE', schema: 'public', table: 'pieces', filter: `room_id=eq.${S.room.id}` },
      ({ new: row }) => { if (G === S) applyRows([row]); })
    .on('postgres_changes',
      { event: '*', schema: 'public', table: 'members', filter: `room_id=eq.${S.room.id}` },
      ({ new: row }) => {
        if (G !== S || !row || !row.user_id) return;
        S.scores.set(row.user_id, row);
        renderPeople();
      })
    .on('postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'messages', filter: `room_id=eq.${S.room.id}` },
      ({ new: row }) => { if (G === S) addMessage(row, true); })
    .on('presence', { event: 'sync' }, () => {
      if (G !== S) return;
      const state = ch.presenceState();
      S.online = Object.entries(state).map(([uid, metas]) => ({ uid, nick: metas[0]?.nick || '?' }));
      renderPeople();
    })
    // DB 변경 알림은 연결 후 몇 초 뒤에 시작돼요. 시작되는 순간(재연결 포함)
    // 그 사이에 놓친 조각 이동·채팅을 한 번 다시 받아와요.
    .on('system', {}, (p) => {
      if (G === S && p?.extension === 'postgres_changes' && p?.status === 'ok') resync();
    })
    .subscribe(async (status) => {
      if (status !== 'SUBSCRIBED' || G !== S) return;
      await ch.track({ nick: S.nick });
    });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && G === S) resync();
  }, { signal: S.ac.signal });
}

function renderPeople() {
  const S = G;
  if (!S) return;
  const list = S.online.length ? S.online : [{ uid: S.me, nick: S.nick }];
  $('#r-people').innerHTML = list
    .map(({ uid, nick }) => {
      const score = S.scores.get(uid)?.score ?? 0;
      const me = uid === S.me ? ' (나)' : '';
      const crown = uid === S.room?.owner ? '👑 ' : '';
      return `<div class="chip person"><span class="dot" style="background:${colorOf(uid)}"></span>${crown}${esc(nick)}${me} <small>${score}</small></div>`;
    })
    .join('');
}

// ---------- 채팅 ----------
function setupChat(S, history) {
  const sig = { signal: S.ac.signal };
  const list = $('#chat-list');
  list.innerHTML = '<div class="chat-empty">아직 메시지가 없어요. 먼저 인사해 보세요 👋</div>';
  for (const m of history) addMessage(m, false);
  setChatOpen(S, window.innerWidth > 900);

  $('#r-chat').addEventListener('click', () => setChatOpen(S, $('#chat').hidden), sig);
  $('#chat-close').addEventListener('click', () => setChatOpen(S, false), sig);
  $('#chat-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = $('#chat-input');
    const body = input.value.trim();
    if (!body) return;
    input.value = '';
    const { error } = await sb.rpc('send_message', { p_room: S.room.id, p_body: body });
    if (error) {
      if (!input.value) input.value = body; // 실패하면 쓴 내용을 되돌려 놔요.
      toast(errText(error));
    }
  }, sig);
}

function setChatOpen(S, open) {
  $('#chat').hidden = !open;
  if (open) {
    S.unread = 0;
    $('#r-chat-badge').hidden = true;
    const list = $('#chat-list');
    list.scrollTop = list.scrollHeight;
    if (matchMedia('(pointer: fine)').matches) $('#chat-input').focus();
  }
}

function addMessage(m, live) {
  const S = G;
  if (!S || S.msgIds.has(m.id)) return;
  S.msgIds.add(m.id);
  S.lastMsgId = Math.max(S.lastMsgId, m.id);
  const list = $('#chat-list');
  list.querySelector('.chat-empty')?.remove();
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const t = new Date(m.created_at);
  const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
  const el = document.createElement('div');
  el.className = 'msg';
  el.innerHTML = `<b style="color:${colorOf(m.user_id)}">${esc(m.nickname)}</b>${esc(m.body)}<time>${hhmm}</time>`;
  list.appendChild(el);
  while (list.children.length > 200) list.firstChild.remove();
  const mine = m.user_id === S.me;
  if (atBottom || mine) list.scrollTop = list.scrollHeight;
  if (live && !mine && $('#chat').hidden) {
    S.unread++;
    const badge = $('#r-chat-badge');
    badge.textContent = S.unread > 99 ? '99+' : S.unread;
    badge.hidden = false;
    toast(`💬 ${m.nickname}: ${m.body.length > 40 ? m.body.slice(0, 40) + '…' : m.body}`);
  }
}

// ---------- 버튼 ----------
function setupButtons(S) {
  const sig = { signal: S.ac.signal };
  $('#r-exit').addEventListener('click', () => { location.hash = ''; }, sig);
  $('#r-fit').addEventListener('click', () => fitView(), sig);
  const ghostBtn = $('#r-ghost');
  ghostBtn.classList.remove('on');
  ghostBtn.addEventListener('click', () => {
    S.ghost = !S.ghost;
    ghostBtn.classList.toggle('on', S.ghost);
    markDirty();
  }, sig);
  $('#r-done-close').addEventListener('click', () => { $('#r-done').hidden = true; }, sig);

  $('#r-copy').addEventListener('click', async () => {
    const link = `${location.origin}${location.pathname}#/r/${S.code}`;
    if (navigator.share && matchMedia('(pointer: coarse)').matches) {
      navigator.share({ title: '같이 퍼즐 맞추기', text: `초대코드 ${S.code}`, url: link }).catch(() => {});
      return;
    }
    try {
      await navigator.clipboard.writeText(link);
      toast('초대 링크를 복사했어요');
    } catch {
      prompt('이 링크를 복사해서 보내주세요', link);
    }
  }, sig);

  $('#r-shuffle').addEventListener('click', async () => {
    if (!confirm('조각을 다시 섞을까요? 지금까지 맞춘 게 모두 초기화돼요.')) return;
    const { error } = await sb.rpc('reset_room', {
      p_room: S.room.id, p_offsets: scatterOffsets(S.cols, S.rows, S.W, S.H),
    });
    if (error) { toast(errText(error)); return; }
    S.ch.send({ type: 'broadcast', event: 'reset', payload: {} });
    S.doneShown = false;
    $('#r-done').hidden = true;
    await resync();
    fitView();
  }, sig);

  $('#r-delete').addEventListener('click', async () => {
    if (!confirm('방을 삭제할까요? 되돌릴 수 없어요.')) return;
    const { data: path, error } = await sb.rpc('delete_room', { p_room: S.room.id });
    if (error) { toast(errText(error)); return; }
    await S.ch.send({ type: 'broadcast', event: 'deleted', payload: {} });
    await sb.storage.from(BUCKET).remove([path]);
    toast('방을 삭제했어요');
    location.hash = '';
  }, sig);
}

route();
