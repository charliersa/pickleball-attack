// 進擊的匹克團 場次後台（admin.html）
// 團主用 Google 登入後，改 Firebase pkclub/config/sessions 裡的場次；報名頁（index.js）有這份設定就用它，沒有才讀試算表。
// 只有 Firebase 規則裡填了 UID 的帳號能存檔（見「後台設定說明.md」）；這裡不放場租等成本，也不讀報名者資料。
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithRedirect, onAuthStateChanged, signOut,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import {
  getDatabase, ref, update, onValue, serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js';
import { loadConfig, DAYS, KINDS, COURT_NOS } from './sheet.js?v=29';

// Firebase 後台 → 專案設定 → 一般 → 你的應用程式「進擊的匹克團後台」→ firebaseConfig（這些值本來就會出現在網頁裡，不是密碼；權限靠安全規則鎖）
const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDkonyRGBbB6DAovYbg8xgLE-PdWYOr2iI',
  authDomain: 'pickleball-ad66b.firebaseapp.com',
  projectId: 'pickleball-ad66b',
  appId: '1:788646986889:web:f824eefed48e1af3773258',
  databaseURL: 'https://pickleball-ad66b-default-rtdb.asia-southeast1.firebasedatabase.app',
};
const DEFAULT_TIME = '19:00 - 21:00'; // 跟報名頁 index.js 的 DEFAULT_TIME 一致
const BASE = 'pkclub/config';

const $ = (id) => document.getElementById(id);
const setStatus = (t) => { $('status').textContent = t; };
const todayISO = () => {
  const d = new Date(Date.now() + 8 * 3600e3); // 台灣時間
  return d.toISOString().slice(0, 10);
};
const weekdayOf = (iso) => '日一二三四五六'[new Date(`${iso}T00:00:00`).getDay()];

let db = null;
let sessions = {}; // { iso: { day, title, price, time, place, courts } }
let filter = 'future';
const openCards = new Map(); // iso → 還沒存檔的編輯卡，資料更新重畫時保留，不會把你正在打的字洗掉

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k in n) n[k] = v;
    else n.setAttribute(k, v);
  }
  n.append(...children.filter((c) => c !== null && c !== undefined));
  return n;
}

function errText(err) {
  const msg = String(err?.code || err?.message || err);
  if (/PERMISSION_DENIED|permission/i.test(msg)) return '存檔被拒：Firebase 安全規則還沒放你的 UID，或你登入的不是團主帳號（說明第 3 步）';
  if (/popup-blocked|popup-closed/i.test(msg)) return '登入視窗被關掉或被擋住了，請再按一次登入';
  if (/unauthorized-domain/i.test(msg)) return '這個網址還沒加進 Firebase 允許的網域（說明第 1 步）';
  return msg;
}

// ---------- 檢查與整理一場的資料 ----------
function cleanSession(s) {
  const title = String(s.title || '').trim();
  const time = String(s.time || '').trim();
  const place = String(s.place || '').trim();
  const price = Number(s.price);
  if (!DAYS[s.day]) throw new Error('時段要是週五或週日');
  if (!title || title.length > 40) throw new Error('活動名稱要填，最多 40 個字');
  if (time.length > 30) throw new Error('時段時間最多 30 個字');
  if (place.length > 40) throw new Error('地點最多 40 個字');
  if (!Number.isFinite(price) || price < 0 || price > 10000) throw new Error('每人收費要是 0～10000 的數字');
  const courts = {};
  for (const no of COURT_NOS) {
    const c = s.courts?.[no];
    if (!c) continue;
    const level = String(c.level || '').trim();
    if (!KINDS[c.kind]) throw new Error(`${no} 號場的場地類型不對`);
    if (!level || level.length > 12) throw new Error(`${no} 號場程度要填，最多 12 個字`);
    courts[no] = { kind: c.kind, level };
  }
  if (!Object.keys(courts).length) throw new Error('至少要有一面場');
  return { day: s.day, title, price, courts, ...(time ? { time } : {}), ...(place ? { place } : {}) };
}

async function saveMany(changes, doneText) {
  await update(ref(db, BASE), { ...changes, updatedAt: serverTimestamp() });
  setStatus(doneText);
}

// ---------- 一場的編輯卡 ----------
function sessionCard(iso, s) {
  const field = (label, input) => el('div', {}, el('label', {}, label), input);
  const title = el('input', { maxLength: 40, value: s.title || '' });
  const time = el('input', { maxLength: 30, value: s.time || '', placeholder: DEFAULT_TIME });
  const place = el('input', { maxLength: 40, value: s.place || '', placeholder: '留空＝鹿角 5、6號場' });
  const price = el('input', { inputMode: 'numeric', value: s.price ?? '' });
  const courtInputs = {};
  const courtBoxes = COURT_NOS.map((no) => {
    const c = s.courts?.[no] || { kind: '交流', level: '' };
    const kind = el('select', {}, ...Object.keys(KINDS).map((k) => el('option', { value: k, selected: k === c.kind }, `${KINDS[k].icon} ${k}`)));
    const level = el('input', { maxLength: 12, value: c.level || '', placeholder: '例如 2.5+' });
    courtInputs[no] = { kind, level };
    return el('div', { class: 'court' }, el('div', { class: 'small' }, `${no} 號場`),
      el('div', { class: 'grid' }, field('場地類型', kind), field('程度', level)));
  });

  const card = el('div', { class: 'card' });
  const saveBtn = el('button', {}, '儲存');
  const delBtn = el('button', { class: 'danger' }, '刪除這場');
  const markDirty = () => { card.classList.add('dirty'); openCards.set(iso, card); };
  card.addEventListener('input', markDirty);
  card.addEventListener('change', markDirty);

  saveBtn.addEventListener('click', async () => {
    try {
      const data = cleanSession({
        day: s.day, title: title.value, time: time.value, place: place.value, price: price.value,
        courts: Object.fromEntries(COURT_NOS.map((no) => [no, { kind: courtInputs[no].kind.value, level: courtInputs[no].level.value }])),
      });
      saveBtn.disabled = true;
      await saveMany({ [`sessions/${iso}`]: data }, `已存檔：${iso}（${weekdayOf(iso)}）`);
      openCards.delete(iso);
      card.classList.remove('dirty');
    } catch (err) {
      setStatus(errText(err));
    } finally {
      saveBtn.disabled = false;
    }
  });

  delBtn.addEventListener('click', async () => {
    const last = Object.keys(sessions).length === 1;
    const ask = last
      ? `刪除 ${iso} 後後台就沒有場次了，報名頁會改回讀試算表。確定刪除嗎？`
      : `確定刪除 ${iso}（${weekdayOf(iso)}）這場嗎？已經開好的團不受影響。`;
    if (!confirm(ask)) return;
    try {
      await saveMany({ [`sessions/${iso}`]: null }, `已刪除：${iso}`);
      openCards.delete(iso);
      render();
    } catch (err) {
      setStatus(errText(err));
    }
  });

  card.append(
    el('div', { class: 'row', style: 'justify-content:space-between' },
      el('div', {}, el('span', { class: 'date' }, `${iso.slice(5).replace('-', '/')}（${weekdayOf(iso)}）`),
        el('span', { class: 'tag' }, DAYS[s.day]?.label || s.day)),
      el('div', { class: 'row' }, saveBtn, delBtn)),
    el('div', { class: 'grid' }, field('活動名稱', title), field('時段時間', time), field('每人收費（元）', price), field('地點', place)),
    ...courtBoxes,
  );
  return card;
}

function render() {
  const today = todayISO();
  const list = Object.entries(sessions)
    .filter(([iso, s]) => (filter === 'all') || (filter === 'future' && iso >= today) || s.day === filter)
    .sort(([a], [b]) => a.localeCompare(b));
  $('emptyBox').hidden = Object.keys(sessions).length > 0;
  $('rows').replaceChildren(...(list.length
    ? list.map(([iso, s]) => openCards.get(iso) || sessionCard(iso, s))
    : [el('div', { class: 'muted', style: 'margin:12px 0' }, Object.keys(sessions).length ? '這個篩選沒有場次。' : '')]));
}

// ---------- 從試算表匯入 ----------
async function importFromSheet() {
  const btn = $('importBtn');
  btn.disabled = true;
  setStatus('讀取試算表中…');
  try {
    const cfg = await loadConfig();
    if (cfg.source !== 'sheet') throw new Error('試算表暫時讀不到，請稍後再試（沒有匯入任何資料）');
    const changes = {};
    for (const s of cfg.sessions) {
      changes[`sessions/${s.iso}`] = cleanSession({
        day: s.day, title: s.title, price: s.price, time: DEFAULT_TIME,
        courts: Object.fromEntries(s.courts.map((c) => [c.no, { kind: c.kind, level: c.level }])),
      });
    }
    if (!confirm(`要把試算表的 ${cfg.sessions.length} 場匯入後台嗎？匯入後報名頁就改讀後台。`)) { setStatus(''); return; }
    await saveMany(changes, `已匯入 ${cfg.sessions.length} 場，報名頁重新打開就會讀後台的設定`);
  } catch (err) {
    setStatus(errText(err));
  } finally {
    btn.disabled = false;
  }
}

// ---------- 一次改多場 ----------
async function bulkApply() {
  const day = $('bDay').value;
  const time = $('bTime').value.trim();
  const priceRaw = $('bPrice').value.trim();
  const levels = { 5: $('bLevel5').value.trim(), 6: $('bLevel6').value.trim() };
  const price = priceRaw === '' ? null : Number(priceRaw);
  if (price !== null && (!Number.isFinite(price) || price < 0 || price > 10000)) { setStatus('每人收費要是 0～10000 的數字'); return; }
  if (time.length > 30 || Object.values(levels).some((v) => v.length > 12)) { setStatus('時段時間最多 30 字，程度最多 12 字'); return; }
  const today = todayISO();
  const targets = Object.entries(sessions).filter(([iso, s]) => s.day === day && iso >= today);
  const changes = {};
  for (const [iso, s] of targets) {
    if (time) changes[`sessions/${iso}/time`] = time;
    if (price !== null) changes[`sessions/${iso}/price`] = price;
    for (const no of COURT_NOS) {
      if (levels[no] && s.courts?.[no]) changes[`sessions/${iso}/courts/${no}/level`] = levels[no];
    }
  }
  if (!Object.keys(changes).length) { setStatus(targets.length ? '請至少填一個要改的欄位' : `今天以後沒有${DAYS[day].label}的場次`); return; }
  if (!confirm(`要套用到今天以後的 ${targets.length} 場${DAYS[day].label}嗎？`)) return;
  try {
    $('bulkBtn').disabled = true;
    await saveMany(changes, `已套用到 ${targets.length} 場${DAYS[day].label}`);
  } catch (err) {
    setStatus(errText(err));
  } finally {
    $('bulkBtn').disabled = false;
  }
}

// ---------- 新增一場 ----------
async function addSession() {
  const iso = $('nDate').value;
  const day = $('nDay').value;
  if (!iso) { setStatus('請先選日期'); return; }
  if (sessions[iso]) { setStatus(`${iso} 已經有一場了，直接在下面改就好`); return; }
  const same = Object.entries(sessions).filter(([, s]) => s.day === day).sort(([a], [b]) => a.localeCompare(b));
  const base = same.length ? same[same.length - 1][1] : {
    title: `${DAYS[day].label}分級包場`, price: 180, time: DEFAULT_TIME,
    courts: { 5: { kind: '交流', level: '2.5+' }, 6: { kind: '挑戰', level: '3.0+' } },
  };
  try {
    await saveMany({ [`sessions/${iso}`]: cleanSession({ ...base, day }) }, `已新增 ${iso}（${weekdayOf(iso)}），可以在下面修改`);
    filter = 'all';
    document.querySelectorAll('#filterSeg button').forEach((b) => b.classList.toggle('on', b.dataset.f === filter));
  } catch (err) {
    setStatus(errText(err));
  }
}

// ---------- 開始 ----------
function main() {
  if (!FIREBASE_CONFIG.apiKey || !FIREBASE_CONFIG.appId) {
    $('setupHint').hidden = false;
    return;
  }
  const app = initializeApp(FIREBASE_CONFIG);
  const auth = getAuth(app);
  db = getDatabase(app);
  const provider = new GoogleAuthProvider();

  $('loginBtn').addEventListener('click', async () => {
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      if (/popup-blocked/.test(String(err?.code))) await signInWithRedirect(auth, provider);
      else setStatus(errText(err));
    }
  });
  $('logoutBtn').addEventListener('click', () => signOut(auth));
  $('copyUidBtn').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('uidText').textContent); setStatus('已複製 UID'); } catch { setStatus('請手動選取 UID 複製'); }
  });
  $('importBtn').addEventListener('click', importFromSheet);
  $('bulkBtn').addEventListener('click', bulkApply);
  $('addBtn').addEventListener('click', addSession);
  $('nDate').addEventListener('change', () => {
    const wd = weekdayOf($('nDate').value);
    if (wd === '五') $('nDay').value = 'fri';
    if (wd === '日') $('nDay').value = 'sun';
  });
  document.querySelectorAll('#filterSeg button').forEach((b) => b.addEventListener('click', () => {
    filter = b.dataset.f;
    document.querySelectorAll('#filterSeg button').forEach((x) => x.classList.toggle('on', x === b));
    render();
  }));

  let unsub = null;
  onAuthStateChanged(auth, (user) => {
    $('loginBox').hidden = !!user;
    $('userBox').hidden = !user;
    $('editor').hidden = !user;
    if (unsub) { unsub(); unsub = null; }
    if (!user) { setStatus(''); return; }
    $('userName').textContent = user.displayName || user.email || '團主';
    $('uidText').textContent = user.uid;
    // 場次設定即時同步：別的裝置改了，這裡也會更新（正在編輯的卡片會重畫，記得先按儲存）
    unsub = onValue(ref(db, `${BASE}/sessions`), (snap) => {
      sessions = snap.val() || {};
      render();
    }, (err) => setStatus(errText(err)));
  });
}

main();
