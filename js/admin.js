import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, BUCKET } from './config.js';

// 게임(익명 로그인)과 로그인 정보를 따로 저장해요.
// 같은 브라우저에서 관리자로 로그인해도 게임 쪽 방장 권한이 사라지지 않게.
const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { storageKey: 'puzzle-admin-auth', flowType: 'pkce', detectSessionInUrl: true },
});
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FREE_STORAGE = 1024 ** 3;     // 무료 요금제 파일 저장 1GB
const FREE_DB = 500 * 1024 ** 2;     // 무료 요금제 DB 500MB
const DAY = 86400000;

let rooms = [];
let orphans = [];

let toastTimer;
function toast(msg, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}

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
const confirmDelete = (title, text) =>
  choose(title, text, [{ label: '삭제하기', value: true, cls: 'danger' }, { label: '취소', value: null }]);

function show(view) {
  for (const v of ['loading', 'login', 'denied', 'main']) $('#v-' + v).hidden = v !== view;
}

const fmtBytes = (b) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(2) + ' GB'
  : b >= 1024 ** 2 ? (b / 1024 ** 2).toFixed(1) + ' MB' : Math.max(0, Math.round(b / 1024)) + ' KB');

function ago(ts) {
  const ms = Date.now() - new Date(ts);
  if (ms < 60000) return '방금';
  if (ms < 3600000) return Math.floor(ms / 60000) + '분 전';
  if (ms < DAY) return Math.floor(ms / 3600000) + '시간 전';
  return Math.floor(ms / DAY) + '일 전';
}
const ymd = (ts) => { const d = new Date(ts); return `${d.getFullYear()}.${d.getMonth() + 1}.${d.getDate()}`; };
const gameLink = (code) => new URL(`./#/r/${code}`, location.href).href;

// ---------- 로그인 ----------
async function boot() {
  show('loading');
  const { data: { session } } = await sb.auth.getSession();
  // GitHub 로그인 후 주소에 붙어 오는 ?code=... 지우기
  if (location.search) history.replaceState(null, '', location.pathname);
  if (!session) { show('login'); return; }
  const meta = session.user.user_metadata || {};
  $('#who-avatar').src = meta.avatar_url || '';
  $('#who-name').textContent = meta.user_name || meta.preferred_username || session.user.email || '';
  $('#who').hidden = false;
  const { data: ok, error } = await sb.rpc('is_admin');
  if (error || !ok) {
    $('#denied-text').textContent = error ? '확인 중 오류: ' + error.message
      : `GitHub 계정 "${$('#who-name').textContent}"은 관리자로 등록되어 있지 않아요.`;
    show('denied');
    return;
  }
  show('main');
  await loadAll();
}

$('#login').addEventListener('click', async () => {
  const redirectTo = location.origin + location.pathname;
  const { error } = await sb.auth.signInWithOAuth({ provider: 'github', options: { redirectTo } });
  if (error) toast(error.message.includes('provider is not enabled')
    ? 'Supabase에서 GitHub 로그인이 아직 켜져 있지 않아요.' : error.message, 5000);
});
const logout = async () => { await sb.auth.signOut(); $('#who').hidden = true; show('login'); };
$('#logout').addEventListener('click', logout);
$('#logout2').addEventListener('click', logout);

// ---------- 데이터 ----------
async function loadAll() {
  const [s, r, o] = await Promise.all([sb.rpc('admin_stats'), sb.rpc('admin_rooms'), sb.rpc('admin_orphan_images')]);
  const err = s.error || r.error || o.error;
  if (err) { toast('불러오기 실패: ' + err.message, 5000); return; }
  rooms = r.data;
  orphans = o.data;
  renderStats(s.data);
  renderRooms();
  renderCleanup();
}

function renderStats(s) {
  const meter = (used, total) => `<div class="meter"><i style="width:${Math.min(100, (used / total) * 100).toFixed(1)}%"></i></div>`;
  $('#stats').innerHTML = [
    ['방', s.rooms + '개'],
    ['조각', Number(s.pieces).toLocaleString() + '개'],
    ['채팅 기록', Number(s.messages).toLocaleString() + '개'],
    ['사진', `${s.images}장 · ${fmtBytes(s.bytes)}`, meter(s.bytes, FREE_STORAGE), '무료 1GB 중'],
    ['DB 용량', fmtBytes(s.db_bytes), meter(s.db_bytes, FREE_DB), '무료 500MB 중'],
  ].map(([k, v, m = '', note = '']) =>
    `<div class="stat"><small>${k}${note ? ` <span>(${note})</span>` : ''}</small><b>${v}</b>${m}</div>`).join('');
}

function renderRooms() {
  const idleDays = Number($('#idle-days').value);
  $('#room-count').textContent = `${rooms.length}개`;
  $('#check-all').checked = false;
  if (!rooms.length) {
    $('#rooms').innerHTML = '<tr><td colspan="10" class="empty">방이 없어요.</td></tr>';
    updateSelected();
    return;
  }
  $('#rooms').innerHTML = rooms.map((r) => {
    const idle = Date.now() - new Date(r.last_active_at) >= idleDays * DAY;
    const tags = (r.completed_at ? '<span class="tag done">완성</span>' : '')
      + (r.border ? '<span class="tag">테두리</span>' : '');
    return `<tr class="${idle ? 'idle' : ''}" data-id="${r.id}">
      <td><input type="checkbox" class="pick" value="${r.id}"></td>
      <td><a href="${esc(gameLink(r.code))}" target="_blank" rel="noopener">${esc(r.code)}</a>${tags}</td>
      <td>${esc(r.owner_nick || '-')}</td>
      <td>${r.members}명</td>
      <td>${r.pieces.toLocaleString()}</td>
      <td><span class="pbar"><i style="width:${r.progress}%"></i></span>${r.progress}%</td>
      <td>${r.messages}</td>
      <td>${ymd(r.created_at)}</td>
      <td title="${new Date(r.last_active_at).toLocaleString()}">${ago(r.last_active_at)}</td>
      <td><button class="danger del-one" data-id="${r.id}">삭제</button></td>
    </tr>`;
  }).join('');
  updateSelected();
}

function renderCleanup() {
  const days = Number($('#idle-days').value);
  const idle = rooms.filter((r) => Date.now() - new Date(r.last_active_at) >= days * DAY);
  const done = rooms.filter((r) => r.completed_at);
  $('#idle-count').textContent = idle.length + '개';
  $('#done-count').textContent = done.length + '개';
  const ob = orphans.reduce((a, o) => a + Number(o.bytes), 0);
  $('#orphan-count').textContent = `${orphans.length}개${orphans.length ? ` (${fmtBytes(ob)})` : ''}`;
  $('#clean-idle').disabled = !idle.length;
  $('#clean-done').disabled = !done.length;
  $('#clean-orphan').disabled = !orphans.length;
}

function selectedIds() {
  return [...document.querySelectorAll('.pick:checked')].map((el) => el.value);
}
function updateSelected() {
  const n = selectedIds().length;
  $('#del-selected').disabled = !n;
  $('#del-selected').textContent = n ? `선택 삭제 (${n})` : '선택 삭제';
}

// 방 삭제: DB(방·조각·참여자·채팅) → 사진 파일 → 접속 중인 사람들에게 알림
async function deleteRooms(ids) {
  if (!ids.length) return;
  const targets = rooms.filter((r) => ids.includes(r.id));
  const { data: paths, error } = await sb.rpc('admin_delete_rooms', { p_ids: ids });
  if (error) { toast('삭제 실패: ' + error.message, 5000); return; }
  if (paths?.length) {
    const rm = await sb.storage.from(BUCKET).remove(paths);
    if (rm.error) toast('사진 삭제 실패: ' + rm.error.message, 5000);
  }
  // 방에 들어와 있는 사람들은 홈으로 나가게 (실패해도 괜찮아요)
  await Promise.all(targets.map((r) => {
    const ch = sb.channel('room:' + r.id);
    return ch.httpSend('deleted', {}).catch(() => {}).finally(() => sb.removeChannel(ch));
  }));
  toast(`방 ${ids.length}개를 삭제했어요`);
  await loadAll();
}

// ---------- 버튼 ----------
$('#refresh').addEventListener('click', loadAll);
$('#idle-days').addEventListener('change', () => { renderRooms(); renderCleanup(); });
$('#check-all').addEventListener('change', (e) => {
  for (const el of document.querySelectorAll('.pick')) el.checked = e.target.checked;
  updateSelected();
});
$('#rooms').addEventListener('change', (e) => { if (e.target.matches('.pick')) updateSelected(); });
$('#rooms').addEventListener('click', async (e) => {
  const btn = e.target.closest('.del-one');
  if (!btn) return;
  const r = rooms.find((x) => x.id === btn.dataset.id);
  if (await confirmDelete(`방 ${r.code} 삭제`, '퍼즐, 사진, 채팅 기록이 모두 지워지고, 들어와 있는 사람들은 홈으로 나가져요.')) {
    await deleteRooms([r.id]);
  }
});
$('#del-selected').addEventListener('click', async () => {
  const ids = selectedIds();
  if (await confirmDelete(`방 ${ids.length}개 삭제`, '퍼즐, 사진, 채팅 기록이 모두 지워져요. 되돌릴 수 없어요.')) {
    await deleteRooms(ids);
  }
});
$('#clean-idle').addEventListener('click', async () => {
  const days = Number($('#idle-days').value);
  const ids = rooms.filter((r) => Date.now() - new Date(r.last_active_at) >= days * DAY).map((r) => r.id);
  if (await confirmDelete(`${days}일 이상 안 쓴 방 ${ids.length}개 정리`, '퍼즐, 사진, 채팅 기록이 모두 지워져요.')) {
    await deleteRooms(ids);
  }
});
$('#clean-done').addEventListener('click', async () => {
  const ids = rooms.filter((r) => r.completed_at).map((r) => r.id);
  if (await confirmDelete(`완성된 방 ${ids.length}개 정리`, '퍼즐, 사진, 채팅 기록이 모두 지워져요.')) {
    await deleteRooms(ids);
  }
});
$('#clean-orphan').addEventListener('click', async () => {
  if (!(await confirmDelete(`안 쓰는 사진 ${orphans.length}개 정리`, '어느 방에서도 쓰지 않는 사진 파일만 지워요.'))) return;
  const { data, error } = await sb.storage.from(BUCKET).remove(orphans.map((o) => o.name));
  if (error) toast('사진 삭제 실패: ' + error.message, 5000);
  else toast(`사진 ${data.length}개를 정리했어요`);
  await loadAll();
});

sb.auth.onAuthStateChange((event) => {
  if (event === 'SIGNED_OUT') { $('#who').hidden = true; show('login'); }
});
boot();
