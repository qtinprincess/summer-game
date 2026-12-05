/**
 * 手機畫面煙霧測試：node tests/ui-smoke.js
 * 用 Playwright 開 Index.html，把 google.script.run 接到本機模擬後端，
 * 走一遍「老師發公告 → 家長簽回條、留言 → 老師看未簽名單、回覆」，截圖存到 test-output/。
 * 需要已安裝 playwright（npm i -D playwright 後 npx playwright install chromium）。
 */
const fs = require('fs');
const path = require('path');
const { chromium, devices } = require('playwright');
const { createGas } = require('./gas-mock');

const OUT = path.join(__dirname, '..', 'test-output');
const html = fs.readFileSync(path.join(__dirname, '..', 'Index.html'), 'utf8');

const BRIDGE = `
window.google = { script: { run: (function make(ok, fail) {
  return new Proxy({}, { get(_, name) {
    if (name === 'withSuccessHandler') return (f) => make(f, fail);
    if (name === 'withFailureHandler') return (f) => make(ok, f);
    return (...args) => window.__gas(name, JSON.stringify(args))
      .then((r) => ok && ok(JSON.parse(r)), (e) => fail && fail(e));
  } });
})() } };`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const env = createGas();
  const { teacher, codes } = env.setupClass(6);
  env.rows('設定').find((r) => r[0] === '班級名稱')[1] = '三年二班';

  const browser = await chromium.launch();
  const errors = [];
  async function openAs(name) {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], locale: 'zh-TW' });
    await ctx.exposeFunction('__gas', (fn, argsJson) => {
      const allowed = ['login', 'api', 'getPublicInfo'];
      if (!allowed.includes(fn)) throw new Error('not exposed: ' + fn);
      return JSON.stringify(env.g[fn](...JSON.parse(argsJson)));
    });
    await ctx.addInitScript(BRIDGE);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(name + ': ' + e.message));
    page.on('dialog', (d) => d.accept());
    await page.route('https://app.test/', (r) => r.fulfill({ contentType: 'text/html', body: html }));
    await page.goto('https://app.test/');
    return page;
  }
  const shot = (page, n) => page.screenshot({ path: path.join(OUT, n + '.png'), fullPage: true });
  const login = async (page, code) => {
    await page.fill('#code', code);
    await page.click('button[type=submit]');
    await page.waitForSelector('header.top');
  };

  // 老師發公告
  const tp = await openAs('teacher');
  await shot(tp, '01-login');
  await page_wrongLogin(tp);
  await login(tp, teacher);
  await tp.click('text=發布公告 >> nth=0');
  await tp.fill('input[type=text]', '12/20 校外教學通知');
  await tp.fill('textarea', '12/20（六）早上 8:00 在校門口集合。\n請攜帶水壺、帽子。');
  await tp.check('#need');
  await tp.fill('input[type=date]', '2026-12-15');
  await tp.click('button:has-text("發布公告") >> nth=1');
  await tp.waitForSelector('text=回條 0 / 6');

  // 家長 3 號：簽回條、留言
  const pp = await openAs('parent3');
  await login(pp, codes[3].toLowerCase());
  await shot(pp, '02-parent-announcements');
  await pp.fill('article textarea', '孩子會準時到');
  await pp.click('text=我已閱讀，簽回條');
  await pp.waitForSelector('text=已簽回條');
  await pp.click('text=和老師留言');
  await pp.fill('.composer textarea', '老師好，孩子這週咳嗽，麻煩多留意喝水，謝謝！');
  await pp.click('.composer button');
  await pp.waitForSelector('.bubble.me');
  await shot(pp, '03-parent-chat');
  if (env.mails.length !== 1) throw new Error('應寄出 1 封通知信，實際 ' + env.mails.length);

  // 老師看未簽名單與回覆
  await tp.click('button:has-text("↻ 重新整理")');
  await tp.waitForSelector('text=回條 1 / 6');
  await tp.click('text=回條 1 / 6');
  await tp.waitForSelector('text=未簽名單（5）');
  await shot(tp, '04-teacher-receipts');
  await tp.click('text=家長留言');
  await tp.waitForSelector('.badge');
  await shot(tp, '05-teacher-threads');
  await tp.click('text=3 號家長');
  await tp.fill('.composer textarea', '收到，會提醒孩子多喝水。');
  await tp.click('.composer button');
  await tp.waitForSelector('.bubble.me');
  await shot(tp, '06-teacher-reply');

  // 家長 5 號看不到 3 號的對話
  const p5 = await openAs('parent5');
  await login(p5, codes[5]);
  await p5.click('text=和老師留言');
  await p5.waitForSelector('text=還沒有留言');
  const leaked = await p5.locator('text=咳嗽').count();
  if (leaked) throw new Error('5 號家長看到了 3 號的留言！');

  await browser.close();
  if (errors.length) throw new Error('頁面錯誤：\n' + errors.join('\n'));
  console.log('UI 煙霧測試通過，截圖在 ' + OUT);

  async function page_wrongLogin(page) {
    await page.fill('#code', 'ABCD-EFGH');
    await page.click('button[type=submit]');
    await page.waitForSelector('text=通行碼不正確');
  }
})().catch((e) => { console.error(e); process.exit(1); });
