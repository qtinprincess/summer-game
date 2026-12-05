/**
 * 班級親師聯絡網 — 後端（Google Apps Script，綁定在試算表上）
 *
 * 隱私原則：
 *  - 只存「座號」，不存學生或家長姓名。
 *  - 通行碼只存 HMAC-SHA256 雜湊，明碼不落地（發放表用完即刪）。
 *  - 每個請求都在伺服器端用 session 重新驗證身分與座號，
 *    家長的座號一律取自 session，不採信前端傳來的座號。
 */

const SH = { SETTINGS: '設定', PARENTS: '家長', ANN: '公告', RECEIPTS: '回條', MSG: '留言' };

const HEADERS = {
  '家長': ['座號', '通行碼雜湊', '啟用', '最後登入'],
  '公告': ['公告ID', '發布時間', '標題', '內容', '需要回條', '回條截止', '狀態'],
  '回條': ['公告ID', '座號', '簽名時間', '備註'],
  '留言': ['留言ID', '時間', '座號', '發送者', '內容', '已讀'],
};

const SESSION_TTL = 6 * 60 * 60;          // CacheService 上限 6 小時
const LIMITS = { title: 60, content: 3000, message: 1000, note: 200 };
const MSG_PER_HOUR = 15;                  // 每位家長每小時留言上限（避免灌爆信箱與配額）
const THREAD_MAX = 200;                   // 對話最多回傳筆數

/* ───────────────────────── 網頁入口 ───────────────────────── */

function doGet() {
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle((getSetting_('班級名稱') || '班級') + ' 親師聯絡網')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, viewport-fit=cover');
}

/** 登入前可公開的資訊（只有班級名稱） */
function getPublicInfo() {
  return { className: getSetting_('班級名稱') || '本班' };
}

/** 以通行碼登入，成功回傳 token */
function login(code) {
  try {
    const norm = normalizeCode_(code);
    if (norm.length < 6 || norm.length > 40) return loginFail_();
    const h = hash_(norm);
    const props = PropertiesService.getScriptProperties();

    if (props.getProperty('TEACHER_HASH') === h) {
      return { ok: true, token: newSession_({ role: 'teacher', h }), role: 'teacher' };
    }
    const row = readTable_(SH.PARENTS).find(r => r['通行碼雜湊'] === h && isTrue_(r['啟用']));
    if (!row) return loginFail_();
    const seat = toSeat_(row['座號']);
    sheet_(SH.PARENTS).getRange(row._row, col_(SH.PARENTS, '最後登入')).setValue(new Date());
    return { ok: true, token: newSession_({ role: 'parent', seat, h }), role: 'parent' };
  } catch (e) {
    console.error(e);
    return { ok: false, error: '系統尚未設定完成，請聯絡老師。' };
  }
}

function loginFail_() {
  Utilities.sleep(1500); // 減緩暴力猜測
  return { ok: false, error: '通行碼不正確，請再確認一次。' };
}

/** 登入後的所有操作都走這裡：{ token, action, data } */
function api(req) {
  try {
    req = req || {};
    const s = auth_(req.token);
    if (req.action === 'logout') {
      CacheService.getScriptCache().remove('S_' + req.token);
      return { ok: true, data: null };
    }
    const table = s.role === 'teacher' ? TEACHER_ACTIONS : PARENT_ACTIONS;
    if (typeof req.action !== 'string' || !Object.prototype.hasOwnProperty.call(table, req.action)) {
      throw userErr_('不允許的操作');
    }
    return { ok: true, data: table[req.action](s, req.data || {}) };
  } catch (e) {
    if (e && e.userMsg) return { ok: false, error: e.userMsg, auth: !!e.auth };
    console.error(e);
    return { ok: false, error: '系統忙碌，請稍後再試。' };
  }
}

/* ───────────────────────── 家長功能 ───────────────────────── */

const PARENT_ACTIONS = {
  home(s) {
    const mine = readTable_(SH.RECEIPTS).filter(r => toSeat_(r['座號']) === s.seat);
    const signed = {};
    mine.forEach(r => { signed[String(r['公告ID'])] = r; });
    const announcements = activeAnns_().map(a => {
      const o = annOut_(a);
      if (o.needReceipt) {
        const r = signed[o.id];
        o.signed = !!r;
        o.signedAt = r ? fmt_(r['簽名時間']) : '';
        o.note = r ? String(r['備註']) : '';
      }
      return o;
    });
    const unread = readTable_(SH.MSG)
      .filter(m => toSeat_(m['座號']) === s.seat && m['發送者'] === '老師' && !isTrue_(m['已讀'])).length;
    return { role: 'parent', className: getSetting_('班級名稱') || '本班', seat: s.seat, announcements, unread };
  },

  sign(s, d) {
    const id = String(d.id || '');
    const note = cleanText_(d.note, LIMITS.note, true);
    return withLock_(() => {
      const ann = activeAnns_().find(a => String(a['公告ID']) === id);
      if (!ann) throw userErr_('找不到這則公告，可能已被刪除。');
      if (!isTrue_(ann['需要回條'])) throw userErr_('這則公告不需要回條。');
      const dup = readTable_(SH.RECEIPTS).some(r => String(r['公告ID']) === id && toSeat_(r['座號']) === s.seat);
      if (dup) throw userErr_('已經簽過了，不需要重複簽名。');
      const now = new Date();
      appendRow_(SH.RECEIPTS, { '公告ID': id, '座號': s.seat, '簽名時間': now, '備註': textCell_(note) });
      return { signedAt: fmt_(now) };
    });
  },

  thread(s) {
    return threadFor_(s.seat, '老師');
  },

  send(s, d) {
    const text = cleanText_(d.text, LIMITS.message, false);
    const cache = CacheService.getScriptCache();
    const key = 'R_' + s.seat;
    const n = Number(cache.get(key) || 0);
    if (n >= MSG_PER_HOUR) throw userErr_('留言太頻繁了，請稍後再試，或直接聯絡老師。');
    cache.put(key, String(n + 1), 3600);
    const msg = withLock_(() => addMessage_(s.seat, '家長', text));
    notifyTeacher_(s.seat, text);
    return msg;
  },
};

/* ───────────────────────── 老師功能 ───────────────────────── */

const TEACHER_ACTIONS = {
  home() {
    const seats = activeSeats_();
    const receipts = readTable_(SH.RECEIPTS);
    const announcements = activeAnns_().map(a => {
      const o = annOut_(a);
      if (o.needReceipt) {
        const set = {};
        receipts.forEach(r => { if (String(r['公告ID']) === o.id) set[toSeat_(r['座號'])] = 1; });
        o.signedCount = seats.filter(x => set[x]).length;
        o.total = seats.length;
      }
      return o;
    });

    const bySeat = {};
    seats.forEach(x => { bySeat[x] = { seat: x, unread: 0, lastTime: '', lastText: '', lastFrom: '', _t: 0 }; });
    readTable_(SH.MSG).forEach(m => {
      const e = bySeat[toSeat_(m['座號'])];
      if (!e) return;
      if (m['發送者'] === '家長' && !isTrue_(m['已讀'])) e.unread++;
      e.lastTime = fmt_(m['時間']);
      e.lastText = String(m['內容']).slice(0, 40);
      e.lastFrom = String(m['發送者']);
      e._t = m['時間'] instanceof Date ? m['時間'].getTime() : 0;
    });
    const threads = Object.keys(bySeat).map(k => bySeat[k])
      .sort((a, b) => (b.unread > 0) - (a.unread > 0) || b._t - a._t || a.seat - b.seat)
      .map(e => { delete e._t; return e; });

    return { role: 'teacher', className: getSetting_('班級名稱') || '本班', seats, announcements, threads };
  },

  createAnn(s, d) {
    const title = cleanText_(d.title, LIMITS.title, false);
    const content = cleanText_(d.content, LIMITS.content, false);
    const needReceipt = d.needReceipt === true;
    let deadline = '';
    if (needReceipt && d.deadline) {
      deadline = String(d.deadline);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline)) throw userErr_('回條截止日格式不正確。');
    }
    return withLock_(() => {
      const id = newId_('A');
      appendRow_(SH.ANN, {
        '公告ID': id, '發布時間': new Date(), '標題': textCell_(title), '內容': textCell_(content),
        '需要回條': needReceipt, '回條截止': deadline ? textCell_(deadline) : '', '狀態': '發布',
      });
      return { id };
    });
  },

  deleteAnn(s, d) {
    const id = String(d.id || '');
    return withLock_(() => {
      const a = readTable_(SH.ANN).find(r => String(r['公告ID']) === id);
      if (!a) throw userErr_('找不到這則公告。');
      sheet_(SH.ANN).getRange(a._row, col_(SH.ANN, '狀態')).setValue('刪除');
      return { id };
    });
  },

  receipts(s, d) {
    const id = String(d.id || '');
    const ann = activeAnns_().find(a => String(a['公告ID']) === id);
    if (!ann) throw userErr_('找不到這則公告。');
    const o = annOut_(ann);
    const seats = activeSeats_();
    const signedMap = {};
    readTable_(SH.RECEIPTS).forEach(r => {
      if (String(r['公告ID']) !== id) return;
      const t = r['簽名時間'];
      signedMap[toSeat_(r['座號'])] = {
        seat: toSeat_(r['座號']), time: fmt_(t), note: String(r['備註'] || ''),
        late: !!(o.deadline && t instanceof Date && fmtDate_(t) > o.deadline),
      };
    });
    const signed = Object.keys(signedMap).map(k => signedMap[k]).sort((a, b) => a.seat - b.seat);
    const unsigned = seats.filter(x => !signedMap[x]);
    return { ann: o, signed, unsigned, total: seats.length };
  },

  thread(s, d) {
    const seat = requireSeat_(d.seat);
    return threadFor_(seat, '家長');
  },

  reply(s, d) {
    const seat = requireSeat_(d.seat);
    const text = cleanText_(d.text, LIMITS.message, false);
    return withLock_(() => addMessage_(seat, '老師', text));
  },
};

/* ───────────────────────── 共用邏輯 ───────────────────────── */

function activeAnns_() {
  return readTable_(SH.ANN)
    .filter(a => a['公告ID'] && a['狀態'] !== '刪除')
    .sort((a, b) => time_(b['發布時間']) - time_(a['發布時間']));
}

function annOut_(a) {
  const dl = a['回條截止'];
  return {
    id: String(a['公告ID']),
    time: fmt_(a['發布時間']),
    title: String(a['標題']),
    content: String(a['內容']),
    needReceipt: isTrue_(a['需要回條']),
    deadline: dl instanceof Date ? fmtDate_(dl) : String(dl || ''),
  };
}

/** 讀取某座號的對話，並把「對方」傳來的訊息標成已讀 */
function threadFor_(seat, markFrom) {
  const rows = readTable_(SH.MSG).filter(m => toSeat_(m['座號']) === seat);
  const toMark = rows.filter(m => m['發送者'] === markFrom && !isTrue_(m['已讀']));
  if (toMark.length) {
    withLock_(() => {
      const sh = sheet_(SH.MSG);
      const c = col_(SH.MSG, '已讀');
      toMark.forEach(m => sh.getRange(m._row, c).setValue(true));
    });
  }
  return {
    seat,
    messages: rows.slice(-THREAD_MAX).map(m => ({
      id: String(m['留言ID']), time: fmt_(m['時間']), from: String(m['發送者']), text: String(m['內容']),
    })),
  };
}

function addMessage_(seat, from, text) {
  const id = newId_('M');
  const now = new Date();
  appendRow_(SH.MSG, { '留言ID': id, '時間': now, '座號': seat, '發送者': from, '內容': textCell_(text), '已讀': false });
  return { id, time: fmt_(now), from, text };
}

function notifyTeacher_(seat, text) {
  try {
    const to = getSetting_('通知Email') || Session.getEffectiveUser().getEmail();
    if (!to || MailApp.getRemainingDailyQuota() < 1) return;
    const cls = getSetting_('班級名稱') || '班級';
    const withBody = getSetting_('Email含留言內容') !== '否';
    let url = '';
    try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { /* 未部署時略過 */ }
    const preview = text.length > 300 ? text.slice(0, 300) + '…' : text;
    MailApp.sendEmail({
      to,
      subject: '[' + cls + ' 親師聯絡網] ' + seat + ' 號家長有新留言',
      body: seat + ' 號家長於 ' + fmt_(new Date()) + ' 留言。\n\n'
        + (withBody ? '──────\n' + preview + '\n──────\n\n' : '')
        + (url ? '請到聯絡網查看與回覆：' + url + '\n' : '')
        + '\n（此信由系統自動寄出）',
    });
  } catch (e) {
    console.error('寄送通知失敗', e); // 寄信失敗不影響留言本身
  }
}

function activeSeats_() {
  const seen = {};
  return readTable_(SH.PARENTS)
    .filter(r => isTrue_(r['啟用']) && r['通行碼雜湊'])
    .map(r => toSeat_(r['座號']))
    .filter(x => x && !seen[x] && (seen[x] = 1))
    .sort((a, b) => a - b);
}

function requireSeat_(v) {
  const seat = toSeat_(v);
  if (!seat || activeSeats_().indexOf(seat) < 0) throw userErr_('座號不存在。');
  return seat;
}

/* ───────────────────────── Session / 驗證 ───────────────────────── */

function newSession_(s) {
  const token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '').toLowerCase();
  CacheService.getScriptCache().put('S_' + token, JSON.stringify(s), SESSION_TTL);
  return token;
}

function auth_(token) {
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw authErr_();
  const cache = CacheService.getScriptCache();
  const raw = cache.get('S_' + token);
  if (!raw) throw authErr_();
  const s = JSON.parse(raw);
  // 通行碼被重設或停用後，舊的登入立即失效
  if (s.role === 'teacher') {
    if (PropertiesService.getScriptProperties().getProperty('TEACHER_HASH') !== s.h) throw authErr_();
  } else {
    const ok = readTable_(SH.PARENTS).some(r =>
      toSeat_(r['座號']) === s.seat && r['通行碼雜湊'] === s.h && isTrue_(r['啟用']));
    if (!ok) throw authErr_();
  }
  cache.put('S_' + token, raw, SESSION_TTL); // 有使用就延長
  return s;
}

function hash_(normCode) {
  const salt = PropertiesService.getScriptProperties().getProperty('SALT');
  if (!salt) throw new Error('尚未初始化（缺少 SALT）');
  const bytes = Utilities.computeHmacSha256Signature(normCode, salt, Utilities.Charset.UTF_8);
  return bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

function normalizeCode_(code) {
  return String(code == null ? '' : code).toUpperCase().replace(/[\s\-－_]/g, '');
}

/* ───────────────────────── 試算表工具 ───────────────────────── */

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('缺少工作表：' + name);
  return sh;
}

function col_(name, header) { return HEADERS[name].indexOf(header) + 1; }

function readTable_(name) {
  const values = sheet_(name).getDataRange().getValues();
  if (values.length < 2) return [];
  const head = values[0].map(String);
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    if (r.every(v => v === '' || v === null)) continue;
    const o = { _row: i + 1 };
    head.forEach((h, j) => { o[h] = r[j]; });
    out.push(o);
  }
  return out;
}

function appendRow_(name, obj) {
  sheet_(name).appendRow(HEADERS[name].map(h => (obj[h] === undefined ? '' : obj[h])));
}

/** 自由文字一律加 ' 前綴：保持純文字，並防止「=…」被當成公式執行 */
function textCell_(s) { return s === '' ? '' : "'" + s; }

function getSetting_(key) {
  const sh = ss_().getSheetByName(SH.SETTINGS);
  if (!sh) return '';
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]).trim() === key) return String(rows[i][1]).trim();
  }
  return '';
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw userErr_('目前使用人數較多，請稍後再試。');
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ───────────────────────── 小工具 ───────────────────────── */

function cleanText_(v, max, allowEmpty) {
  const s = String(v == null ? '' : v).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (!s && !allowEmpty) throw userErr_('內容不能空白。');
  if (s.length > max) throw userErr_('內容太長了（上限 ' + max + ' 字）。');
  return s;
}

function toSeat_(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 99 ? n : 0;
}

function isTrue_(v) { return v === true || v === 'TRUE' || v === 'true' || v === '是'; }

function time_(v) { return v instanceof Date ? v.getTime() : 0; }

function tz_() { return Session.getScriptTimeZone() || 'Asia/Taipei'; }

function fmt_(v) { return v instanceof Date ? Utilities.formatDate(v, tz_(), 'yyyy/MM/dd HH:mm') : String(v || ''); }

function fmtDate_(v) { return Utilities.formatDate(v, tz_(), 'yyyy-MM-dd'); }

function newId_(prefix) { return prefix + Date.now().toString(36) + Utilities.getUuid().slice(0, 4); }

function userErr_(msg) { const e = new Error(msg); e.userMsg = msg; return e; }

function authErr_() { const e = userErr_('登入已逾時，請重新輸入通行碼。'); e.auth = true; return e; }
