/**
 * 班級親師聯絡網 — 老師在試算表裡使用的管理功能（選單「親師聯絡網」）
 */

const CODE_SHEET = '通行碼發放（發完請刪除）';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 32 字，去掉易混淆的 I O 0 1
const CODE_LEN = 8;

function onOpen() {
  SpreadsheetApp.getUi().createMenu('親師聯絡網')
    .addItem('★ 一鍵設定（第一次使用）', '一鍵設定')
    .addSeparator()
    .addItem('① 初始化工作表', '初始化工作表')
    .addItem('② 設定老師通行碼', '設定老師通行碼')
    .addItem('③ 產生全班家長通行碼', '產生全班家長通行碼')
    .addSeparator()
    .addItem('重設單一座號通行碼', '重設單一座號通行碼')
    .addItem('停用單一座號', '停用單一座號')
    .addItem('刪除通行碼發放表', '刪除通行碼發放表')
    .addSeparator()
    .addItem('檢查設定', '檢查設定')
    .addToUi();
}

function 初始化工作表() {
  initSheets_();
  SpreadsheetApp.getUi().alert('初始化完成。\n\n請先到「設定」工作表填好班級名稱，再設定老師通行碼。');
}

/** 第一次使用：依序完成初始化、班級名稱、老師通行碼、家長通行碼 */
function 一鍵設定() {
  const ui = SpreadsheetApp.getUi();
  initSheets_();

  const name = ui.prompt('一鍵設定 1/3：班級名稱', '例如：三年二班（會顯示在網頁標題）', ui.ButtonSet.OK_CANCEL);
  if (name.getSelectedButton() !== ui.Button.OK) return;
  if (name.getResponseText().trim()) setSetting_('班級名稱', name.getResponseText().trim().slice(0, 30));

  if (!PropertiesService.getScriptProperties().getProperty('TEACHER_HASH') || ui.alert('一鍵設定 2/3', '已經設定過老師通行碼，要更換嗎？', ui.ButtonSet.YES_NO) === ui.Button.YES) {
    if (!promptTeacherCode_('一鍵設定 2/3：老師通行碼')) return;
  }

  const r = ui.prompt('一鍵設定 3/3：全班座號數', '全班共有幾個座號？（例如 28）\n已有通行碼的座號會略過。', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const n = Number(r.getResponseText().trim());
  if (!Number.isInteger(n) || n < 1 || n > 99) { ui.alert('請輸入 1～99 的整數，再執行一次「一鍵設定」。'); return; }
  const issued = issueCodes_(n);
  if (issued.length) writeCodeSheet_(issued);

  ui.alert('設定完成 🎉',
    '最後一步：部署成網頁\n\n'
    + '1. 回到 Apps Script 編輯器，右上角「部署」→「新增部署作業」\n'
    + '2. 齒輪選「網頁應用程式」\n'
    + '3. 執行身分：我；誰可以存取：所有人 →「部署」\n'
    + '4. 複製結尾是 /exec 的網址，就是聯絡網網址\n\n'
    + (issued.length ? '家長通行碼在「' + CODE_SHEET + '」工作表，發完請用選單刪除。' : ''),
    ui.ButtonSet.OK);
}

function setSetting_(key, value) {
  const sh = sheet_(SH.SETTINGS);
  const rows = sh.getDataRange().getValues();
  for (let i = 1; i < rows.length; i++) {
    if (String(rows[i][0]).trim() === key) { sh.getRange(i + 1, 2).setValue("'" + value); return; }
  }
  sh.appendRow([key, "'" + value, '']);
}

function initSheets_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  if (!props.getProperty('SALT')) {
    props.setProperty('SALT', Utilities.getUuid() + Utilities.getUuid());
  }

  let st = ss.getSheetByName(SH.SETTINGS);
  if (!st) {
    st = ss.insertSheet(SH.SETTINGS);
    st.getRange(1, 1, 4, 3).setValues([
      ['項目', '值', '說明'],
      ['班級名稱', '○年○班', '顯示在網頁標題'],
      ['通知Email', Session.getEffectiveUser().getEmail(), '家長留言時寄通知到這裡（空白＝試算表擁有者）'],
      ['Email含留言內容', '是', '填「否」則通知信只說有新留言，不附內容'],
    ]);
    st.setFrozenRows(1);
    st.getRange('A1:C1').setFontWeight('bold');
    st.setColumnWidth(2, 260);
    st.setColumnWidth(3, 360);
  }

  Object.keys(HEADERS).forEach(name => {
    let sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, HEADERS[name].length).setValues([HEADERS[name]]).setFontWeight('bold');
      sh.setFrozenRows(1);
    }
  });

  const def = ss.getSheetByName('工作表1') || ss.getSheetByName('Sheet1');
  if (def && def.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(def);
}

function 設定老師通行碼() {
  promptTeacherCode_('設定老師通行碼');
}

function promptTeacherCode_(title) {
  const ui = SpreadsheetApp.getUi();
  for (;;) {
    const r = ui.prompt(title, '請輸入至少 10 個字元（英數字；不分大小寫，空白與 - 會被忽略）。\n請自己記好，系統只存雜湊，查不回明碼。', ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) return false;
    const norm = normalizeCode_(r.getResponseText());
    if (norm.length < 10) { ui.alert('太短了，至少需要 10 個字元，請重新輸入。'); continue; }
    const h = hash_(norm);
    if (readTable_(SH.PARENTS).some(p => p['通行碼雜湊'] === h)) { ui.alert('這組和家長的通行碼重複了，請換一組。'); continue; }
    PropertiesService.getScriptProperties().setProperty('TEACHER_HASH', h);
    ui.alert('老師通行碼已設定。舊的老師登入已全部失效。');
    return true;
  }
}

function 產生全班家長通行碼() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('產生全班家長通行碼', '全班共有幾個座號？（例如 28）\n已經有通行碼的座號會略過，不會被覆蓋。', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const n = Number(r.getResponseText().trim());
  if (!Number.isInteger(n) || n < 1 || n > 99) { ui.alert('請輸入 1～99 的整數。'); return; }

  const issued = issueCodes_(n);

  if (!issued.length) { ui.alert('所有座號都已經有通行碼了。要換碼請用「重設單一座號通行碼」。'); return; }
  writeCodeSheet_(issued);
  ui.alert('已產生 ' + issued.length + ' 組通行碼，列在「' + CODE_SHEET + '」。\n\n'
    + '列印或抄寫發給家長後，請務必用選單「刪除通行碼發放表」把明碼刪掉。');
}

function 重設單一座號通行碼() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('重設通行碼', '要重設哪個座號？（舊通行碼與已登入的裝置會立即失效）', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const seat = toSeat_(r.getResponseText().trim());
  if (!seat) { ui.alert('座號不正確。'); return; }
  const code = withLock_(() => {
    const rows = readTable_(SH.PARENTS);
    const hashes = {};
    rows.forEach(p => { if (p['通行碼雜湊']) hashes[p['通行碼雜湊']] = 1; });
    const { code, h } = uniqueCode_(hashes);
    const existing = rows.find(p => toSeat_(p['座號']) === seat);
    if (existing) sheet_(SH.PARENTS).getRange(existing._row, 1, 1, 3).setValues([[seat, h, true]]);
    else appendRow_(SH.PARENTS, { '座號': seat, '通行碼雜湊': h, '啟用': true, '最後登入': '' });
    return code;
  });
  ui.alert(seat + ' 號的新通行碼：\n\n' + prettyCode_(code) + '\n\n（此視窗關閉後就查不到了，請先記下）');
}

function 停用單一座號() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('停用座號', '要停用哪個座號？（例如轉出；之後可用「重設通行碼」重新啟用）', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const seat = toSeat_(r.getResponseText().trim());
  const row = readTable_(SH.PARENTS).find(p => toSeat_(p['座號']) === seat);
  if (!row) { ui.alert('找不到這個座號。'); return; }
  sheet_(SH.PARENTS).getRange(row._row, col_(SH.PARENTS, '啟用')).setValue(false);
  ui.alert(seat + ' 號已停用，該家長將無法登入，未簽名單也不再列入。');
}

function 刪除通行碼發放表() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(CODE_SHEET);
  if (sh) ss.deleteSheet(sh);
  SpreadsheetApp.getUi().alert(sh ? '已刪除通行碼發放表。' : '目前沒有通行碼發放表。');
}

/** 唯讀檢查，不會改動資料 */
function 檢查設定() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const props = PropertiesService.getScriptProperties();
  const lines = [];
  const ok = (cond, msg) => lines.push((cond ? '✅ ' : '❌ ') + msg);
  ok(!!props.getProperty('SALT'), '已初始化（SALT）');
  [SH.SETTINGS].concat(Object.keys(HEADERS)).forEach(n => ok(!!ss.getSheetByName(n), '工作表「' + n + '」'));
  ok(!!props.getProperty('TEACHER_HASH'), '已設定老師通行碼');
  let seats = [];
  try { seats = activeSeats_(); } catch (e) { /* 工作表缺少時略過 */ }
  ok(seats.length > 0, '啟用中的家長座號：' + seats.length + ' 個');
  ok(!!getSetting_('通知Email'), '通知 Email：' + (getSetting_('通知Email') || '（未填，將寄給擁有者）'));
  lines.push('ℹ️ 今日剩餘寄信額度：' + MailApp.getRemainingDailyQuota());
  ok(!ss.getSheetByName(CODE_SHEET), '通行碼發放表已刪除');
  let url = '';
  try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { /* 尚未部署 */ }
  ok(!!url, '網頁已部署' + (url ? '：' + url : '（尚未部署）'));
  SpreadsheetApp.getUi().alert('檢查結果', lines.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}

/* ───────── 內部工具 ───────── */

function issueCodes_(n) {
  return withLock_(() => {
    const sh = sheet_(SH.PARENTS);
    const rows = readTable_(SH.PARENTS);
    const hashes = {};
    rows.forEach(p => { if (p['通行碼雜湊']) hashes[p['通行碼雜湊']] = 1; });
    const out = [];
    for (let seat = 1; seat <= n; seat++) {
      const existing = rows.find(p => toSeat_(p['座號']) === seat);
      if (existing && existing['通行碼雜湊']) continue;
      const { code, h } = uniqueCode_(hashes);
      if (existing) {
        sh.getRange(existing._row, 1, 1, 3).setValues([[seat, h, true]]);
      } else {
        appendRow_(SH.PARENTS, { '座號': seat, '通行碼雜湊': h, '啟用': true, '最後登入': '' });
      }
      out.push([seat, prettyCode_(code)]);
    }
    return out;
  });
}


function randomCode_() {
  // UUID v4 由安全亂數產生；256 可被 32 整除，取餘數不會偏差
  const hex = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  let code = '';
  for (let i = 0; code.length < CODE_LEN; i += 2) {
    if (hex[i] === undefined) break;
    // 跳過 UUID 的版本/變體位所在的位元組（固定值，不夠隨機）
    const pos = (i / 2) % 16;
    if (pos === 6 || pos === 8) continue;
    code += CODE_ALPHABET[parseInt(hex.substr(i, 2), 16) % 32];
  }
  return code;
}

function uniqueCode_(hashes) {
  for (let i = 0; i < 20; i++) {
    const code = randomCode_();
    const h = hash_(code);
    if (!hashes[h] && h !== PropertiesService.getScriptProperties().getProperty('TEACHER_HASH')) {
      hashes[h] = 1;
      return { code, h };
    }
  }
  throw new Error('無法產生不重複的通行碼');
}

function prettyCode_(code) { return code.slice(0, 4) + '-' + code.slice(4); }

function writeCodeSheet_(rows) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(CODE_SHEET);
  if (!sh) sh = ss.insertSheet(CODE_SHEET);
  sh.clear();
  let url = '';
  try { url = ScriptApp.getService().getUrl() || ''; } catch (e) { /* 尚未部署 */ }
  sh.getRange(1, 1, 1, 3).setValues([['座號', '通行碼', '網址：' + (url || '（部署後再填）')]]).setFontWeight('bold');
  sh.getRange(2, 1, rows.length, 2).setValues(rows);
  sh.getRange(2, 2, rows.length, 1).setFontFamily('Courier New').setFontSize(14);
  sh.setTabColor('#d93025');
}
