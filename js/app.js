import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, BUCKET } from './config.js';
import { buildEdges, piecePath, renderPiece, boardLinesPath } from './jigsaw.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY);
const $ = (s) => document.querySelector(s);
const NICK_KEY = 'puzzle.nick';
const MIN_PIECES = 12;
const MAX_PIECES = 2000;
const HOLD_REFRESH_MS = 8000;
const DRAG_SEND_MS = 50;
const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const BOARD_COLOR = '#3a4257';             // 퍼즐판 색 (작업대보다 밝게)
const BOARD_LINE = 'rgba(255,255,255,0.1)'; // 판 위 퍼즐 선 (투명도 10%)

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
  if (m.includes('NO_INTERIOR')) return '테두리를 빼면 맞출 조각이 없어요. 조각 수를 늘리거나 테두리 옵션을 꺼주세요.';
  if (m.includes('BAD_MUSIC')) return '유튜브 링크를 알아볼 수 없어요.';
  if (m.includes('BAD_SIZE')) return `조각 수는 ${MIN_PIECES}~${MAX_PIECES}개 사이로 정해주세요.`;
  if (/exceeded the maximum allowed size|Payload too large/i.test(m)) return '사진 용량이 너무 커요.';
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
const tick = () => new Promise((r) => setTimeout(r, 0));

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

// 버튼 여러 개 중 하나를 고르는 창. 취소하면 null.
function choose(title, text, buttons) {
  return new Promise((resolve) => {
    const modal = $('#choice-modal');
    $('#choice-title').textContent = title;
    $('#choice-text').textContent = text;
    const box = $('#choice-buttons');
    box.innerHTML = '';
    const done = (v) => { modal.hidden = true; modal.onclick = null; resolve(v); };
    for (const b of buttons) {
      const el = document.createElement('button');
      el.type = 'button';
      el.textContent = b.label;
      if (b.cls) el.className = b.cls;
      el.onclick = () => done(b.value);
      box.appendChild(el);
    }
    modal.onclick = (e) => { if (e.target === modal) done(null); };
    modal.hidden = false;
  });
}

// =====================================================================
// 효과음 — 파일 없이 브라우저에서 직접 만들어요.
// =====================================================================
const SOUND_KEY = 'puzzle.sound';
let soundOn = localStorage.getItem(SOUND_KEY) !== 'off';
let actx = null;

// 브라우저는 사용자가 화면을 누른 뒤에만 소리를 낼 수 있어서, 누를 때 준비해 둬요.
function unlockAudio() {
  if (!soundOn) return;
  try {
    actx ??= new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch { actx = null; }
}

// "딱" 끼워지는 소리: 짧은 마찰음 + 낮게 떨어지는 톡 소리
function playSnap(vol = 1, locked = false) {
  if (!soundOn || !actx || actx.state !== 'running') return;
  const t = actx.currentTime;
  const out = actx.createGain();
  out.gain.value = 0.55 * vol;
  out.connect(actx.destination);

  const len = Math.floor(actx.sampleRate * 0.025);
  const buf = actx.createBuffer(1, len, actx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len) ** 3;
  const noise = actx.createBufferSource();
  noise.buffer = buf;
  const bp = actx.createBiquadFilter();
  bp.type = 'bandpass'; bp.frequency.value = locked ? 3200 : 2400; bp.Q.value = 1.2;
  noise.connect(bp).connect(out);
  noise.start(t);

  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = 'sine';
  o.frequency.setValueAtTime(locked ? 700 : 520, t);
  o.frequency.exponentialRampToValueAtTime(locked ? 300 : 180, t + 0.09);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(0.9, t + 0.004);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.13);
  o.connect(g).connect(out);
  o.start(t);
  o.stop(t + 0.14);
}

// 완성 축하음: 도-미-솔-도
function playFanfare() {
  if (!soundOn || !actx || actx.state !== 'running') return;
  const t0 = actx.currentTime;
  [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
    const t = t0 + i * 0.12;
    const o = actx.createOscillator();
    const g = actx.createGain();
    o.type = 'triangle';
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + (i === 3 ? 0.7 : 0.25));
    o.connect(g).connect(actx.destination);
    o.start(t);
    o.stop(t + 0.75);
  });
}

// =====================================================================
// 유튜브 링크 → 영상/플레이리스트 ID
// =====================================================================
function parseYouTube(raw) {
  let u;
  try { u = new URL(raw.trim()); } catch { return null; }
  const host = u.hostname.replace(/^(www|m|music)\./, '');
  let video = null;
  let list = u.searchParams.get('list');
  if (host === 'youtu.be') {
    video = u.pathname.slice(1).split('/')[0];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    if (u.pathname === '/watch') video = u.searchParams.get('v');
    else {
      const m = u.pathname.match(/^\/(?:embed|shorts|live|v)\/([^/?#]+)/);
      if (m && m[1] !== 'videoseries') video = m[1];
    }
  } else {
    return null;
  }
  if (video && !/^[A-Za-z0-9_-]{11}$/.test(video)) video = null;
  if (list && !/^[A-Za-z0-9_-]{10,64}$/.test(list)) list = null;
  return video || list ? { video, list } : null;
}

function youtubeEmbedUrl({ video, list }) {
  const q = new URLSearchParams({ rel: '0', playsinline: '1' });
  if (list) q.set('list', list);
  return `https://www.youtube-nocookie.com/embed/${video || 'videoseries'}?${q}`;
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

// 조각은 2000개까지라서 1000개씩 나눠 받아요 (서버가 한 번에 1000줄까지만 줘요).
async function fetchPieces(roomId) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('pieces')
      .select('idx,group_id,ox,oy,locked,held_by')
      .eq('room_id', roomId).order('idx').range(from, from + 999);
    if (error) throw error;
    all.push(...data);
    if (data.length < 1000) return all;
  }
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
const home = { dims: null };

function showHome() {
  $('#room').hidden = true;
  $('#home').hidden = false;
  $('#c-nick').value = $('#j-nick').value = getNick();
}

// 조각 수와 사진 비율로 가로·세로 칸 수를 정해요 (조각이 정사각형에 가깝게).
function gridFor(n, w, h) {
  let cols = Math.max(2, Math.round(Math.sqrt((n * w) / h)));
  let rows = Math.max(2, Math.round(n / cols));
  while (cols * rows > MAX_PIECES) {
    if (cols / w > rows / h) cols--; else rows--;
  }
  return { cols, rows };
}

// 조각이 많을수록 사진을 크게 저장해요 (조각 하나가 너무 작아지지 않게).
const maxSideFor = (n) => clamp(Math.round(Math.sqrt(n) * 64), 1600, 2800);

function readCount() {
  const n = Math.round(Number($('#c-count').value));
  return Number.isFinite(n) ? n : 0;
}

function updateGridInfo() {
  const info = $('#c-grid');
  const n = readCount();
  if (n < MIN_PIECES || n > MAX_PIECES) {
    info.textContent = `조각 수는 ${MIN_PIECES}~${MAX_PIECES}개 사이로 입력해 주세요.`;
    return;
  }
  if (!home.dims) { info.textContent = '사진을 고르면 판 크기가 정해져요.'; return; }
  const { w, h } = home.dims;
  const k = Math.min(1, maxSideFor(n) / Math.max(w, h));
  const W = Math.round(w * k), H = Math.round(h * k);
  const { cols, rows } = gridFor(n, W, H);
  const border = $('#c-border').checked ? (cols >= 3 && rows >= 3 ? 2 * (cols + rows) - 4 : cols * rows) : 0;
  info.textContent = `판 ${W}×${H} · 가로 ${cols} × 세로 ${rows} = ${cols * rows}조각`
    + (border ? ` (테두리 ${border}개 미리 맞춤)` : '');
}

$('#c-file').addEventListener('change', async () => {
  const f = $('#c-file').files[0];
  if (!f) return;
  const pv = $('#c-preview');
  if (pv.src) URL.revokeObjectURL(pv.src);
  pv.src = URL.createObjectURL(f);
  pv.hidden = false;
  $('#c-drop-text').hidden = true;
  try {
    const bmp = await createImageBitmap(f);
    home.dims = { w: bmp.width, h: bmp.height };
    bmp.close?.();
  } catch {
    home.dims = null;
    toast('이 사진은 읽을 수 없어요. 다른 사진을 골라주세요.');
  }
  updateGridInfo();
});
$('#c-count').addEventListener('input', updateGridInfo);
$('#c-border').addEventListener('change', updateGridInfo);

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
  const count = readCount();
  const border = $('#c-border').checked;
  if (!file || !nick) return;
  if (count < MIN_PIECES || count > MAX_PIECES) { toast(errText('BAD_SIZE')); return; }
  setNick(nick);
  const btn = $('#c-btn');
  const status = $('#c-status');
  btn.disabled = true;
  try {
    status.textContent = '사진 줄이는 중…';
    const { blob, w, h } = await resizeImage(file, maxSideFor(count));
    if (Math.min(w, h) < 200) throw new Error('사진이 너무 작아요. 더 큰 사진을 골라주세요.');
    const { cols, rows } = gridFor(count, w, h);
    if (border && (cols < 3 || rows < 3)) throw new Error('NO_INTERIOR');
    status.textContent = '로그인 중…';
    const user = await ensureAuth();
    status.textContent = '사진 올리는 중…';
    const path = `${user.id}/${crypto.randomUUID()}.jpg`;
    const up = await sb.storage.from(BUCKET).upload(path, blob, { contentType: 'image/jpeg', upsert: false });
    if (up.error) throw up.error;
    status.textContent = '방 만드는 중…';
    const { data: code, error } = await sb.rpc('create_room', {
      p_nickname: nick, p_image_path: path, p_img_w: w, p_img_h: h,
      p_cols: cols, p_rows: rows, p_seed: Math.floor(Math.random() * 2 ** 31),
      p_offsets: scatterOffsets(cols, rows, w, h, border), p_border: border,
    });
    if (error) {
      await sb.storage.from(BUCKET).remove([path]); // 방을 못 만들었으면 사진도 지워요.
      throw error;
    }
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
    cv.toBlob((b) => (b ? res(b) : rej(new Error('사진 변환에 실패했어요.'))), 'image/jpeg', 0.86));
  return { blob, w, h };
}

const isBorder = (i, cols, rows) => {
  const c = i % cols, r = Math.floor(i / cols);
  return c === 0 || r === 0 || c === cols - 1 || r === rows - 1;
};

// 판 바깥으로 조각을 흩뿌려요. 결과는 [ox, oy] 목록 (테두리 고정이면 테두리는 0, 0).
function scatterOffsets(cols, rows, W, H, border) {
  const pw = W / cols, ph = H / rows;
  const pad = Math.max(pw, ph) * 0.4;
  const L = -W * 0.75, R = W * 1.75, T = -H * 0.6, B = H * 1.6;
  const out = [];
  for (let i = 0; i < cols * rows; i++) {
    if (border && isBorder(i, cols, rows)) { out.push([0, 0]); continue; }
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
  $('#ref').hidden = true;
  $('#r-ref').classList.remove('on');
  $('#music').hidden = true;
  $('#music').classList.remove('folded');
  $('#music-player').innerHTML = '';
  $('#music-url').value = '';
  $('#r-music').classList.remove('on');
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
    doneShown: false, scores: new Map(), online: [],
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

    const [r1, pieces, r3, r4] = await Promise.all([
      sb.from('rooms').select('*').eq('id', roomId).single(),
      fetchPieces(roomId),
      sb.from('members').select('user_id,nickname,score').eq('room_id', roomId),
      sb.from('messages').select('id,user_id,nickname,body,created_at')
        .eq('room_id', roomId).order('id', { ascending: false }).limit(50),
    ]);
    for (const r of [r1, r3, r4]) if (r.error) throw r.error;
    if (!S.alive) return;
    const room = (S.room = r1.data);
    for (const m of r3.data) S.scores.set(m.user_id, m);

    setLoading('사진 불러오는 중…');
    const url = sb.storage.from(BUCKET).getPublicUrl(room.image_path).data.publicUrl;
    S.img = await loadImage(url);
    if (!S.alive) return;

    await buildPieces(S, pieces);
    if (!S.alive) return;

    setupCanvas(S);
    setupRealtime(S);
    setupButtons(S);
    setupRef(S);
    setupChat(S, r4.data.reverse());
    setupMusic(S);
    $('#r-shuffle').hidden = $('#r-delete').hidden = room.owner !== S.me;
    fitView(true);
    updateProgress();
    renderPeople();
    S.ready = true;
    setLoading('');
  } catch (err) {
    if (!S.alive) return;
    toast(errText(err), 4000);
    location.hash = '';
  }
}

async function buildPieces(S, rows) {
  const { room, img } = S;
  const W = room.img_w, H = room.img_h, cols = room.cols, rws = room.rows;
  S.W = W; S.H = H; S.cols = cols; S.rows = rws;
  S.pw = W / cols; S.ph = H / rws;
  S.pad = Math.ceil(Math.max(S.pw, S.ph) * 0.4);
  S.tol = Math.min(S.pw, S.ph) * 0.25;
  const E = buildEdges(cols, rws, room.seed);
  S.pieces = new Array(rows.length);
  for (let k = 0; k < rows.length; k++) {
    const row = rows[k];
    const c = row.idx % cols, r = Math.floor(row.idx / cols);
    const path = piecePath(r, c, S.pw, S.ph, S.pad, E, cols, rws);
    S.pieces[row.idx] = {
      idx: row.idx, c, r, path,
      gid: row.group_id, ox: row.ox, oy: row.oy, locked: row.locked, heldBy: row.held_by,
      canvas: renderPiece(img, path, r, c, S.pw, S.ph, S.pad, W, H),
    };
    if (k % 150 === 149) { // 조각이 많으면 화면이 멈추지 않게 나눠서 만들어요.
      setLoading(`조각 만드는 중… ${k + 1} / ${rows.length}`);
      await tick();
      if (!S.alive) return;
    }
  }
  S.grid = (c, r) => (c < 0 || r < 0 || c >= cols || r >= rws ? null : S.pieces[r * cols + c]);
  S.z = S.pieces.map((p) => p.idx).sort((a, b) => S.pieces[b].locked - S.pieces[a].locked);
  S.hitCtx = document.createElement('canvas').getContext('2d');

  // 판 위의 퍼즐 선은 한 번만 그려 두고 계속 재사용해요.
  const k = Math.min(1, 4096 / Math.max(W, H));
  const lc = document.createElement('canvas');
  lc.width = Math.ceil(W * k); lc.height = Math.ceil(H * k);
  const g = lc.getContext('2d');
  g.scale(k, k);
  g.strokeStyle = BOARD_LINE;
  g.lineWidth = Math.max(1 / k, Math.min(S.pw, S.ph) * 0.025);
  g.stroke(boardLinesPath(cols, rws, S.pw, S.ph, E));
  S.linesCv = lc;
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

  // 퍼즐판 + 퍼즐 선 + 테두리
  ctx.fillStyle = BOARD_COLOR;
  ctx.fillRect(0, 0, S.W, S.H);
  ctx.drawImage(S.linesCv, 0, 0, S.W, S.H);
  ctx.strokeStyle = 'rgba(255,255,255,0.45)';
  ctx.lineWidth = 2 / cam.s;
  ctx.strokeRect(0, 0, S.W, S.H);

  // 조각 (화면 밖은 건너뛰기)
  const vx0 = cam.x - S.pad * 2, vy0 = cam.y - S.pad * 2;
  const vx1 = cam.x + cv.width / k + S.pad, vy1 = cam.y + cv.height / k + S.pad;
  for (const i of S.z) {
    const p = S.pieces[i];
    const x = p.c * S.pw + p.ox - S.pad, y = p.r * S.ph + p.oy - S.pad;
    if (x > vx1 || y > vy1 || x + p.canvas.width < vx0 || y + p.canvas.height < vy0) continue;
    ctx.drawImage(p.canvas, x, y);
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
    unlockAudio();
    cv.setPointerCapture(e.pointerId);
    const p = pos(e);
    S.pointers.set(e.pointerId, p);
    if (S.pointers.size === 1) {
      const w = toWorld(p.x, p.y);
      const piece = hit(w.x, w.y);
      if (piece && !piece.locked) startDrag(piece, w, e.pointerId);
      else S.pan = { id: e.pointerId, sx: p.x, sy: p.y, cx: S.cam.x, cy: S.cam.y };
    } else if (S.pointers.size === 2) {
      // 두 손가락 = 확대/축소 (모바일)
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
  // 마우스 휠 = 마우스 위치 기준 확대/축소
  cv.addEventListener('wheel', (e) => {
    e.preventDefault();
    const p = pos(e);
    const dy = e.deltaMode === 1 ? e.deltaY * 30 : e.deltaY;
    zoomAt(p.x, p.y, Math.exp(-dy * 0.0015));
  }, { passive: false, signal: S.ac.signal });
  // 모바일 사파리의 화면 자체 확대 막기 (퍼즐판만 확대되게)
  document.addEventListener('gesturestart', (e) => e.preventDefault(), sig);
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
    if (x < x0) x0 = x; if (y < y0) y0 = y;
    if (x + S.pw > x1) x1 = x + S.pw; if (y + S.ph > y1) y1 = y + S.ph;
  }
  x0 -= S.pad; y0 -= S.pad; x1 += S.pad; y1 += S.pad;
  const vw = S.cv.clientWidth, vh = S.cv.clientHeight;
  const s = Math.min(vw / (x1 - x0), vh / (y1 - y0)) * 0.9;
  if (first) {
    S.minS = s * 0.4;
    // 가장 크게 확대하면 조각 하나가 화면에서 약 300px
    S.maxS = Math.max(s * 4, 300 / Math.min(S.pw, S.ph));
  }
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
    send('drag', { gid: d.gid, ox: round1(nx), oy: round1(ny), uid: S.me });
  }
  markDirty();
}

function send(event, payload) {
  G?.ch?.send({ type: 'broadcast', event, payload });
}

// 놓았을 때: 정답 자리나 이웃 조각에 가까우면 딱 붙여요. (어느 그룹과 합칠지는 서버가 정해요)
function snapOffset(d) {
  const S = G;
  const ox = d.group[0].ox, oy = d.group[0].oy;
  if (Math.abs(ox) < S.tol && Math.abs(oy) < S.tol) return { ox: 0, oy: 0 };
  for (const p of d.group) {
    for (const [dc, dr] of DIRS) {
      const n = S.grid(p.c + dc, p.r + dr);
      if (!n || n.gid === d.gid) continue;
      if (Math.abs(n.ox - ox) < S.tol && Math.abs(n.oy - oy) < S.tol) return { ox: n.ox, oy: n.oy };
    }
  }
  return { ox, oy };
}

async function endDrag() {
  const S = G;
  const d = S.drag;
  S.drag = null;
  clearInterval(d.refresh);
  if (d.cancelled) return;
  const res = snapOffset(d);
  for (const q of d.group) { q.ox = res.ox; q.oy = res.oy; }
  send('drag', { gid: d.gid, ox: round1(res.ox), oy: round1(res.oy), uid: S.me });
  markDirty();
  const ok = await d.grab;
  if (!ok || !S.alive) return;
  const { data, error } = await sb.rpc('drop_group', {
    p_room: S.room.id, p_gid: d.gid, p_ox: res.ox, p_oy: res.oy,
  });
  if (!S.alive) return;
  if (error) { toast(errText(error)); resync(); return; }
  const msg = { ...data, uid: S.me };
  if (data.snapped) playSnap(1, data.locked);
  applyDrop(msg);
  send('drop', msg); // 다른 사람들에게 결과 1건만 보내요.
}

// 놓기 결과 반영: gid 그룹 + 합쳐진 그룹들을 같은 위치로
function applyDrop(m) {
  const S = G;
  if (!S || !m) return;
  if (S.drag && S.drag.gid === m.gid && m.uid !== S.me) return;
  const ids = new Set([m.gid, ...(m.merged || [])]);
  const newlyLocked = [];
  for (const p of S.pieces) {
    if (!ids.has(p.gid)) continue;
    if (!p.locked && m.locked) newlyLocked.push(p.idx);
    p.gid = m.gid; p.ox = m.ox; p.oy = m.oy; p.locked = m.locked; p.heldBy = null;
  }
  if (newlyLocked.length) sendToBack(newlyLocked);
  if (m.ok && m.uid && m.score != null) {
    const prev = S.scores.get(m.uid) || { user_id: m.uid, nickname: '' };
    S.scores.set(m.uid, { ...prev, score: m.score });
    renderPeople();
  }
  updateProgress();
  markDirty();
}

// DB에 저장된 상태로 맞추기 (재연결·처음 연결·화면 복귀 때)
function applyRows(rows) {
  const S = G;
  if (!S || !rows) return;
  const newlyLocked = [];
  for (const row of rows) {
    const p = S.pieces[row.idx];
    if (!p) continue;
    if (S.drag && S.drag.gid === p.gid) continue; // 내가 잡고 있는 조각은 내 화면이 기준
    if (!p.locked && row.locked) newlyLocked.push(p.idx);
    p.gid = row.group_id; p.locked = row.locked; p.heldBy = row.held_by;
    if (row.held_by !== S.me) { p.ox = row.ox; p.oy = row.oy; }
  }
  if (newlyLocked.length) sendToBack(newlyLocked);
  updateProgress();
  markDirty();
}

async function resync() {
  const S = G;
  if (!S) return;
  try {
    const [rows, { data: msgs }, { data: mems }] = await Promise.all([
      fetchPieces(S.room.id),
      sb.from('messages').select('id,user_id,nickname,body,created_at')
        .eq('room_id', S.room.id).gt('id', S.lastMsgId).order('id').limit(100),
      sb.from('members').select('user_id,nickname,score').eq('room_id', S.room.id),
    ]);
    if (G !== S) return;
    applyRows(rows);
    for (const m of msgs || []) addMessage(m, true);
    for (const m of mems || []) S.scores.set(m.user_id, m);
    renderPeople();
  } catch { /* 다음 기회에 다시 맞춰요 */ }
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
    // 방에 들어오는 순간 이미 완성된 방이면 축하음은 생략
    if (S.ready) setTimeout(playFanfare, 150);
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
    const h = Math.floor(ms / 3600000), m = Math.floor((ms % 3600000) / 60000), s = Math.floor((ms % 60000) / 1000);
    $('#r-done-time').textContent = `걸린 시간 ${h ? h + '시간 ' : ''}${m}분 ${s}초 · ${S.pieces.length}조각`;
  }
  $('#r-done-rank').innerHTML = (mems || [])
    .map((m) => `<li><span style="color:${colorOf(m.user_id)}">●</span> ${esc(m.nickname)} — ${m.score}번 맞춤</li>`)
    .join('');
  $('#r-done').hidden = false;
}

// ---------- 실시간 (브로드캐스트) ----------
function setupRealtime(S) {
  const ch = (S.ch = sb.channel('room:' + S.room.id, {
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
    .on('broadcast', { event: 'drop' }, ({ payload }) => {
      if (G !== S) return;
      if (payload.snapped) playSnap(0.35, payload.locked); // 다른 사람이 맞추면 작게
      applyDrop(payload);
    })
    .on('broadcast', { event: 'music' }, ({ payload }) => {
      if (G !== S) return;
      setMusic(S, payload);
      toast(payload.video || payload.list ? `🎵 ${payload.by}님이 음악을 바꿨어요` : '🎵 음악이 꺼졌어요');
    })
    .on('broadcast', { event: 'chat' }, ({ payload }) => { if (G === S) addMessage(payload, true); })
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
    .on('presence', { event: 'sync' }, () => {
      if (G !== S) return;
      const state = ch.presenceState();
      S.online = Object.entries(state).map(([uid, metas]) => ({ uid, nick: metas[0]?.nick || '?' }));
      renderPeople();
    })
    .subscribe(async (status) => {
      if (status !== 'SUBSCRIBED' || G !== S) return;
      await ch.track({ nick: S.nick });
      // 처음 불러온 뒤 ~ 연결 사이, 또는 끊겼던 동안 놓친 변경을 다시 받아와요.
      resync();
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
    const { data, error } = await sb.rpc('send_message', { p_room: S.room.id, p_body: body });
    if (G !== S) return;
    if (error) {
      if (!input.value) input.value = body; // 실패하면 쓴 내용을 되돌려 놔요.
      toast(errText(error));
      return;
    }
    if (data) {
      addMessage(data, false);
      send('chat', data);
    }
  }, sig);
}

function setChatOpen(S, open) {
  $('#chat').hidden = !open;
  $('#r-chat').classList.toggle('on', open);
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
  if (!S || !m || S.msgIds.has(m.id)) return;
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

// ---------- 유튜브 음악 ----------
// 링크(영상/플레이리스트)는 방 전체가 같이 쓰고, 재생·일시정지·볼륨은 각자 해요.
function setupMusic(S) {
  const sig = { signal: S.ac.signal };
  const box = $('#music');
  S.music = { video: S.room.music_video, list: S.room.music_list, by: S.room.music_by };
  setMusic(S, S.music);

  const open = () => { box.hidden = false; box.classList.remove('folded'); renderPlayer(S); };
  $('#r-music').addEventListener('click', () => {
    if (box.hidden) open();
    else box.classList.toggle('folded');
  }, sig);
  $('#music-fold').addEventListener('click', () => box.classList.toggle('folded'), sig);

  $('#music-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const raw = $('#music-url').value.trim();
    if (!raw) return;
    const m = parseYouTube(raw);
    if (!m) { toast('유튜브 영상이나 플레이리스트 링크를 넣어주세요.'); return; }
    await changeMusic(S, m);
  }, sig);
  $('#music-clear').addEventListener('click', () => {
    if (S.music.video || S.music.list) changeMusic(S, { video: null, list: null });
  }, sig);
}

async function changeMusic(S, m) {
  const { data, error } = await sb.rpc('set_music', { p_room: S.room.id, p_video: m.video, p_list: m.list });
  if (G !== S) return;
  if (error) { toast(errText(error)); return; }
  $('#music-url').value = '';
  setMusic(S, data);
  send('music', data);
  toast(data.video || data.list ? '🎵 모두에게 이 음악을 공유했어요' : '🎵 음악을 껐어요');
}

function setMusic(S, m) {
  const prev = S.music || {};
  S.music = { video: m.video || null, list: m.list || null, by: m.by || null };
  const has = !!(S.music.video || S.music.list);
  $('#r-music').classList.toggle('on', has);
  $('#music-title').textContent = has ? `🎵 ${S.music.by || ''}님이 고른 음악` : '🎵 음악';
  if (prev.video !== S.music.video || prev.list !== S.music.list || !$('#music-player').firstChild) renderPlayer(S);
}

// 창을 처음 열 때만 유튜브를 불러와요 (안 쓰는 사람은 데이터를 안 써요).
function renderPlayer(S) {
  const box = $('#music');
  const player = $('#music-player');
  if (box.hidden) { player.innerHTML = ''; return; }
  const has = S.music.video || S.music.list;
  if (!has) {
    player.innerHTML = '<div class="music-empty">아래에 유튜브 영상이나 플레이리스트 링크를 넣으면<br>방 사람들 모두에게 공유돼요.</div>';
    return;
  }
  const src = youtubeEmbedUrl(S.music);
  const cur = player.querySelector('iframe');
  if (cur && cur.dataset.src === src) return; // 같은 음악이면 재생을 끊지 않아요.
  const f = document.createElement('iframe');
  f.src = src;
  f.dataset.src = src;
  f.title = '유튜브 음악';
  f.allow = 'autoplay; encrypted-media; picture-in-picture';
  f.referrerPolicy = 'strict-origin-when-cross-origin';
  f.allowFullscreen = true;
  player.replaceChildren(f);
}

// ---------- 원본 그림 창 ----------
function setupRef(S) {
  const sig = { signal: S.ac.signal };
  const box = $('#ref');
  const btn = $('#r-ref');
  $('#ref-img').src = S.img.src;
  // 사진 비율에 맞춰 처음 높이를 정해요.
  const w = matchMedia('(max-width: 600px)').matches ? 160 : 240;
  box.style.height = Math.round(w * (S.H / S.W) + 30) + 'px';
  const toggle = (open) => { box.hidden = !open; btn.classList.toggle('on', open); };
  btn.addEventListener('click', () => toggle(box.hidden), sig);
  $('#ref-close').addEventListener('click', () => toggle(false), sig);

  // 위쪽 막대를 끌어서 옮기기
  const head = $('#ref-head');
  let drag = null;
  head.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    head.setPointerCapture(e.pointerId);
    drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, l: box.offsetLeft, t: box.offsetTop };
  }, sig);
  head.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const room = $('#room');
    box.style.left = clamp(drag.l + e.clientX - drag.sx, 0, room.clientWidth - 60) + 'px';
    box.style.top = clamp(drag.t + e.clientY - drag.sy, 0, room.clientHeight - 40) + 'px';
  }, sig);
  const end = () => { drag = null; };
  head.addEventListener('pointerup', end, sig);
  head.addEventListener('pointercancel', end, sig);
}

// ---------- 버튼 ----------
async function deleteRoom(S) {
  const { data: path, error } = await sb.rpc('delete_room', { p_room: S.room.id });
  if (error) { toast(errText(error)); return false; }
  send('deleted', {});
  await sb.storage.from(BUCKET).remove([path]);
  toast('방과 사진, 채팅 기록을 모두 삭제했어요');
  return true;
}

function setupButtons(S) {
  const sig = { signal: S.ac.signal };
  const isOwner = S.room.owner === S.me;

  $('#r-exit').addEventListener('click', async () => {
    if (!isOwner) { location.hash = ''; return; }
    const v = await choose('방에서 나가기',
      '방을 삭제하면 퍼즐, 사진, 채팅 기록이 모두 지워지고 다른 사람들도 나가게 돼요.', [
        { label: '방 삭제하고 나가기', value: 'delete', cls: 'danger' },
        { label: '그냥 나가기 (방은 유지)', value: 'leave', cls: 'primary' },
        { label: '취소', value: null },
      ]);
    if (v === 'leave') location.hash = '';
    if (v === 'delete' && G === S && (await deleteRoom(S))) location.hash = '';
  }, sig);

  $('#r-delete').addEventListener('click', async () => {
    const v = await choose('방 삭제', '퍼즐, 사진, 채팅 기록이 모두 지워져요. 되돌릴 수 없어요.', [
      { label: '삭제하기', value: true, cls: 'danger' },
      { label: '취소', value: null },
    ]);
    if (v && G === S && (await deleteRoom(S))) location.hash = '';
  }, sig);

  $('#r-shuffle').addEventListener('click', async () => {
    const v = await choose('다시 섞기', '지금까지 맞춘 게 모두 초기화돼요.', [
      { label: '다시 섞기', value: true, cls: 'primary' },
      { label: '취소', value: null },
    ]);
    if (!v || G !== S) return;
    const { error } = await sb.rpc('reset_room', {
      p_room: S.room.id, p_offsets: scatterOffsets(S.cols, S.rows, S.W, S.H, S.room.border),
    });
    if (error) { toast(errText(error)); return; }
    send('reset', {});
    S.doneShown = false;
    $('#r-done').hidden = true;
    await resync();
    fitView();
  }, sig);

  $('#r-fit').addEventListener('click', () => fitView(), sig);
  const soundBtn = $('#r-sound');
  const paintSound = () => { soundBtn.textContent = soundOn ? '🔊' : '🔇'; };
  paintSound();
  soundBtn.addEventListener('click', () => {
    soundOn = !soundOn;
    localStorage.setItem(SOUND_KEY, soundOn ? 'on' : 'off');
    paintSound();
    if (soundOn) { unlockAudio(); setTimeout(() => playSnap(0.8), 30); }
  }, sig);
  const zoomCenter = (f) => zoomAt(S.cv.clientWidth / 2, S.cv.clientHeight / 2, f);
  $('#z-in').addEventListener('click', () => zoomCenter(1.4), sig);
  $('#z-out').addEventListener('click', () => zoomCenter(1 / 1.4), sig);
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
}

route();
