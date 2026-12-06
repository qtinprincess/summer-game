/**
 * 產生「單檔版」：把 Code.gs + Setup.gs + Index.html 合成一個 .gs，
 * 老師只要在 Apps Script 貼上這一個檔案就能用。
 *
 *   node tools/build-single.js
 *
 * 輸出到專案根目錄 builds/current/（依專案規則：建置前先清空，只保留最新版；不進 Git）。
 */
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..');
const OUT_DIR = path.join(SRC, '..', 'builds', 'current');
const OUT_FILE = path.join(OUT_DIR, '親師聯絡網-單檔版.gs');

function build() {
  const read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
  const html = read('Index.html');
  let code = read('Code.gs');
  const from = "HtmlService.createHtmlOutputFromFile('Index')";
  if (!code.includes(from)) throw new Error('Code.gs 找不到 ' + from);
  code = code.replace(from, 'HtmlService.createHtmlOutput(INDEX_HTML)');

  const commit = (() => {
    try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: SRC }).toString().trim(); }
    catch (e) { return 'unknown'; }
  })();

  return [
    '/**',
    ' * 班級親師聯絡網 — 單檔版（由 tools/build-single.js 自動產生，請勿手動修改）',
    ' * 來源版本：' + commit,
    ' *',
    ' * 使用方式：',
    ' *  1. 試算表「擴充功能」→「Apps Script」，把這整份內容貼上取代預設程式碼，按儲存。',
    ' *  2. 回試算表重新整理 → 上方選單「親師聯絡網」→「★ 一鍵設定（第一次使用）」。',
    ' *  3. Apps Script「部署」→「新增部署作業」→ 網頁應用程式；執行身分：我；存取：所有人。',
    ' */',
    '',
    '// ═══════════ 網頁畫面（原 Index.html）═══════════',
    'const INDEX_HTML = ' + JSON.stringify(html) + ';',
    '',
    '// ═══════════ 後端（原 Code.gs）═══════════',
    code,
    '',
    '// ═══════════ 管理選單（原 Setup.gs）═══════════',
    read('Setup.gs'),
  ].join('\n');
}

if (require.main === module) {
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT_FILE, build());
  console.log('已產生 ' + OUT_FILE);
}

module.exports = { build };
