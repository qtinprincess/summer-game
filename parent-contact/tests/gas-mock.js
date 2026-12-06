/**
 * 在 Node 裡模擬 Google Apps Script 的服務，載入 Code.gs + Setup.gs 執行。
 * 只實作本專案用到的 API；行為盡量貼近真實試算表（例如 ' 前綴、= 開頭會變公式）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

function makeSheet(name) {
  const rows = [];
  const store = (v) => {
    if (typeof v === 'string' && v.startsWith("'")) return v.slice(1);   // ' 前綴＝純文字
    if (typeof v === 'string' && v.startsWith('=')) return '#FORMULA:' + v; // 標記成被當公式
    return v;
  };
  const width = () => Math.max(1, ...rows.map((r) => r.length));
  const range = (r, c, nr = 1, nc = 1) => {
    const api = {
      setValue(v) { for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) set(r + i, c + j, v); return api; },
      setValues(vals) { vals.forEach((row, i) => row.forEach((v, j) => set(r + i, c + j, v))); return api; },
      setFontWeight() { return api; }, setFontFamily() { return api; }, setFontSize() { return api; },
    };
    return api;
  };
  function set(r, c, v) {
    while (rows.length < r) rows.push([]);
    const row = rows[r - 1];
    while (row.length < c) row.push('');
    row[c - 1] = store(v);
  }
  return {
    name, rows,
    getName: () => name,
    getDataRange: () => ({ getValues: () => (rows.length ? rows.map((r) => { const w = width(); const o = r.slice(); while (o.length < w) o.push(''); return o; }) : [['']]) }),
    getLastRow: () => rows.length,
    appendRow(arr) { rows.push(arr.map(store)); },
    getRange(a, b, c, d) {
      if (typeof a === 'string') return range(1, 1, 1, 3);
      return range(a, b, c, d);
    },
    setFrozenRows() {}, setColumnWidth() {}, setTabColor() {},
    clear() { rows.length = 0; },
  };
}

function createGas(opts = {}) {
  const sheets = new Map();
  const props = new Map();
  const cache = new Map();
  const mails = [];
  const alerts = [];
  const promptQueue = [];
  let clock = opts.now || null; // 可以固定時間做測試

  const ss = {
    getSheetByName: (n) => sheets.get(n) || null,
    insertSheet: (n) => { const s = makeSheet(n); sheets.set(n, s); return s; },
    deleteSheet: (s) => sheets.delete(s.name),
    getSheets: () => [...sheets.values()],
  };

  const ui = {
    Button: { OK: 'OK', CANCEL: 'CANCEL', YES: 'YES', NO: 'NO' },
    ButtonSet: { OK: 'OK', OK_CANCEL: 'OK_CANCEL', YES_NO: 'YES_NO' },
    prompt() {
      const text = promptQueue.shift();
      return { getSelectedButton: () => (text == null ? 'CANCEL' : 'OK'), getResponseText: () => String(text) };
    },
    alert(...a) {
      alerts.push(a.join(' | '));
      if (a[a.length - 1] === 'YES_NO') return promptQueue.shift() === 'YES' ? 'YES' : 'NO';
      return 'OK';
    },
    createMenu() { const m = { addItem: () => m, addSeparator: () => m, addToUi: () => m }; return m; },
  };

  const RealDate = Date;
  class FakeDate extends RealDate {
    constructor(...a) { if (a.length === 0 && clock) super(clock); else super(...a); }
    static now() { return clock ? new RealDate(clock).getTime() : RealDate.now(); }
  }

  const fmtParts = (d) => {
    const p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).forEach((x) => { p[x.type] = x.value; });
    return p;
  };

  const ctx = {
    console,
    Date: FakeDate,
    SpreadsheetApp: { getActiveSpreadsheet: () => ss, getUi: () => ui },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: (k) => (props.has(k) ? props.get(k) : null),
      setProperty: (k, v) => props.set(k, String(v)),
    }) },
    CacheService: { getScriptCache: () => ({
      get: (k) => (cache.has(k) ? cache.get(k) : null),
      put: (k, v) => cache.set(k, String(v)),
      remove: (k) => cache.delete(k),
    }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, waitLock: () => {}, releaseLock: () => {} }) },
    Utilities: {
      Charset: { UTF_8: 'UTF_8' },
      getUuid: () => crypto.randomUUID(),
      sleep: () => {},
      computeHmacSha256Signature: (value, key) =>
        [...crypto.createHmac('sha256', key).update(value, 'utf8').digest()].map((b) => (b > 127 ? b - 256 : b)),
      formatDate: (d, tz, f) => {
        const p = fmtParts(d);
        return f.replace('yyyy', p.year).replace('MM', p.month).replace('dd', p.day).replace('HH', p.hour).replace('mm', p.minute);
      },
    },
    Session: { getScriptTimeZone: () => 'Asia/Taipei', getEffectiveUser: () => ({ getEmail: () => 'owner@example.com' }) },
    MailApp: { sendEmail: (m) => mails.push(m), getRemainingDailyQuota: () => 100 },
    ScriptApp: { getService: () => ({ getUrl: () => 'https://script.google.com/macros/s/TEST/exec' }) },
    HtmlService: {
      createHtmlOutputFromFile: (f) => { const o = { file: f, setTitle: (t) => { o.title = t; return o; }, addMetaTag: () => o }; return o; },
      createHtmlOutput: (html) => { const o = { html, setTitle: (t) => { o.title = t; return o; }, addMetaTag: () => o }; return o; },
    },
  };
  vm.createContext(ctx);
  const dir = path.join(__dirname, '..');
  const src = opts.source || ['Code.gs', 'Setup.gs'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n;\n');
  vm.runInContext(src, ctx, { filename: 'gas-bundle.js' });

  return {
    g: ctx, sheets, props, cache, mails, alerts,
    answer: (...t) => promptQueue.push(...t),
    setNow: (d) => { clock = d; },
    rows: (name) => sheets.get(name).rows,
    /** 跑選單流程：初始化、老師通行碼、產生 n 個家長通行碼；回傳 { teacher, codes: {座號: 通行碼} } */
    setupClass(n, teacherCode = 'TEACHER-PASS-2026') {
      ctx['初始化工作表']();
      promptQueue.push(teacherCode);
      ctx['設定老師通行碼']();
      promptQueue.push(String(n));
      ctx['產生全班家長通行碼']();
      const codes = {};
      sheets.get('通行碼發放（發完請刪除）').rows.slice(1).forEach(([seat, code]) => { codes[seat] = code; });
      return { teacher: teacherCode, codes };
    },
  };
}

module.exports = { createGas };
