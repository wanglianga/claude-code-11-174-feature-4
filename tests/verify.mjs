// Chromium 全流程验收：访谈工作台「带来源的结论复核」（题 174-4）
// 运行：node tests/verify.mjs
//
// 覆盖题面规定的完整路径（Chromium 冷开，全新 BrowserContext）：
//   1. 冷开甲项目，首屏不预载整批笔记（证据区原文节点为 0、无 collection 请求）；
//   2. 逐项打开卡一 E17、卡二 E17、反例 E42，待画面稳定后测量证据区 DOM 中
//      实际挂载原文的 UTF-8 合计（隐藏节点也算），断言 <= 13 KiB，并逐字比对来源；
//   3. 记录同时可读证据、两张卡核对同段原话所需的额外操作与各采样点占用；
//   4. 实际尝试确认「删掉条件」的卡一（HTTP 422，退回留痕，仍待复核）；
//   5. 补齐完整原话条件后确认卡一（200），再附上条件确认卡二（200），核对 E42；
//   6. 撤回 E17：两卡均转为「来源不足」；E17 原文节点全部移除、整文档扫不到原句；
//      再次打开两个 E17 引用与直连新旧入口均不可读（API 404/409）；
//      E42 仍可打开/核对；审阅台账与刷新后的记录保留；
//   7. 另一个全新 Context 冷开 ?project=beta：读不到 E17/E42（UI 与 API 均 403），
//      乙项目自有证据 B-E01 可正常打开并确认，证明隔离是项目级而非页面损坏。
//
// 产物：tests/results.json（机器结果）、控制台 PASS/FAIL 与采样表。
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let chromium;
try { chromium = require('playwright').chromium; }
catch { chromium = require('/opt/node-22/lib/node_modules/playwright').chromium; }

const PYTHON = fs.existsSync('/opt/python-3.12/bin/python3') ? '/opt/python-3.12/bin/python3' : 'python3';
const KIB = 1024;
const LIMIT_BYTES = 13 * KIB;

const notes = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'source-notes.json'), 'utf8')).notes;
const workbench = JSON.parse(fs.readFileSync(path.join(ROOT, 'dist', 'workbench.json'), 'utf8'));
const E17_BYTES = Buffer.byteLength(notes.E17, 'utf8');   // 3035
const E42_BYTES = Buffer.byteLength(notes.E42, 'utf8');   // 2580
const B01_BYTES = Buffer.byteLength(workbench.evidenceText['B-E01'], 'utf8');

const checks = [];
const samples = [];
const ops = [];
function check(name, cond, detail = '') {
  checks.push({ name, pass: !!cond, detail: String(detail) });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
}
function logOp(text) { ops.push(text); console.log(`  [操作] ${text}`); }

async function measure(page, stage) {
  const m = await page.evaluate(() => {
    const enc = new TextEncoder();
    const nodes = [...document.querySelectorAll('[data-original-text]')];
    const items = nodes.map((n) => {
      const txt = n.textContent || '';
      const hidden = n.hidden
        || !!n.closest('[hidden]')
        || getComputedStyle(n).display === 'none'
        || getComputedStyle(n).visibility === 'hidden';
      return {
        id: n.getAttribute('data-original-id'),
        bytes: enc.encode(txt).length,
        hidden,
        inSlot: n.closest('.evidence-slot')?.id || null,
      };
    });
    const origBytes = items.reduce((a, i) => a + i.bytes, 0);
    const hiddenBytes = items.filter((i) => i.hidden).reduce((a, i) => a + i.bytes, 0);
    const ev = document.getElementById('evidence');
    const sectionBytes = ev ? enc.encode(ev.textContent || '').length : 0;
    const bodyText = document.body.textContent || '';
    return {
      origBytes, hiddenBytes, items, sectionBytes,
      // 裸条件名可能仍出现在结论卡自身的结论文字/条件码中（属复核制品，不是 E17 原文挂载）；
      // 判定「E17 原文是否仍可读」用只有 E17 来源才有的完整原话首句与填充签名。
      phraseE17: bodyText.includes('只在首次使用时'),
      e17FullLead: bodyText.includes('只在首次使用时，我会查看设置。'),
      e17Padding: bodyText.includes('研究摘记'),
      phraseE42: bodyText.includes('已有使用习惯的人没有查看设置'),
    };
  });
  m.stage = stage;
  samples.push(m);
  console.log(`  [DOM采样] ${stage}: 原文节点 ${m.items.length} 个, 原文合计 ${m.origBytes} 字节` +
    ` (${(m.origBytes / KIB).toFixed(2)} KiB, 其中隐藏 ${m.hiddenBytes} 字节);` +
    ` 证据区整段 textContent ${m.sectionBytes} 字节`);
  for (const it of m.items) {
    console.log(`      - ${it.id} @ ${it.inSlot} : ${it.bytes} B${it.hidden ? ' [隐藏]' : ''}`);
  }
  return m;
}

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ledger-'));
  const server = spawn(PYTHON, ['lab.py', 'dist'], {
    cwd: ROOT,
    env: { ...process.env, LAB_HOST: '127.0.0.1', LAB_PORT: '0', LAB_DATA_DIR: dataDir },
  });
  const url = await new Promise((resolve, reject) => {
    let buf = '';
    server.stdout.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) resolve(buf.slice(0, i).trim());
    });
    server.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  console.log('工作台地址:', url, ' 台账目录:', dataDir);

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();

  const evidenceRequests = [];
  const collectionRequests = [];
  page.on('request', (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith('/api/evidence/') || u.pathname.startsWith('/materials/')) {
      evidenceRequests.push({ method: req.method(), path: u.pathname });
    }
    if (u.pathname.includes('collection')) collectionRequests.push(u.pathname);
  });
  page.on('response', (rsp) => {
    const u = new URL(rsp.url());
    if (u.pathname.startsWith('/api/evidence/') || u.pathname.startsWith('/api/cards/') || u.pathname.includes('/withdraw')) {
      evidenceRequests.push({ method: rsp.request().method(), path: u.pathname, status: rsp.status() });
    }
  });

  try {
    /* ---------- 阶段 0：Chromium 冷开甲项目 ---------- */
    console.log('\n== 阶段 0：Chromium 冷开甲项目（?project=alpha）==');
    await page.goto(`${url}/?project=alpha`, { waitUntil: 'networkidle' });
    await page.waitForSelector('body[data-ready="yes"]', { timeout: 15000 });
    await page.waitForTimeout(300);
    check('A0 冷开后身份为甲项目复核员',
      (await page.inputValue('#role')) === 'alpha' &&
      (await page.textContent('#reviewer-badge')).includes('沈知微'),
      await page.textContent('#reviewer-badge'));
    const m0 = await measure(page, '冷开首屏（未打开任何引用）');
    check('A1 首屏证据区无任何挂载原文（不预载整批笔记）',
      m0.origBytes === 0 && m0.items.length === 0, `${m0.origBytes} 字节`);
    check('A2 首屏未请求整批 collection', collectionRequests.length === 0,
      `collection 请求 ${collectionRequests.length} 次`);
    check('A3 首屏两卡均为待复核',
      (await page.textContent('#status-one')).trim() === '待复核' &&
      (await page.textContent('#status-two')).trim() === '待复核',
      `${await page.textContent('#status-one')} / ${await page.textContent('#status-two')}`);
    check('A4 卡一初始缺少原话条件（复现说明口径）',
      (await page.isChecked('#cond-one')) === false &&
      (await page.textContent('#cond-state-one')).includes('缺少原话条件'),
      await page.textContent('#cond-state-one'));

    /* ---------- 阶段 1：逐项打开两张 E17 引用 ---------- */
    console.log('\n== 阶段 1：逐项打开卡一 E17、卡二 E17 ==');
    logOp('点击「打开卡一的 E17 引用」(#one) → GET /api/evidence/E17 → 证据槽 #evidence-one 挂载原文');
    await page.click('#one');
    await page.waitForSelector('#evidence-one [data-original-id="E17"]', { timeout: 10000 });
    await page.waitForFunction(() => {
      const n = document.querySelector('#evidence-one [data-original-id="E17"]');
      return n && n.textContent.includes('只在首次使用时');
    });
    await page.waitForTimeout(350); // 待画面稳定
    const m1 = await measure(page, '仅打开卡一 E17（复核员只看一张）');
    const e17OneText = await page.textContent('#evidence-one [data-original-id="E17"]');
    check('B1 卡一 E17 原文逐字等于附件 E17', e17OneText === notes.E17,
      `DOM ${Buffer.byteLength(e17OneText, 'utf8')} B / 源 ${E17_BYTES} B`);
    check('B2 卡一 E17 含条件原句「只在首次使用时」且高亮',
      e17OneText.includes('只在首次使用时') &&
      (await page.locator('#evidence-one .quote-highlight').count()) === 1);
    check('B3 单卡采样原文占用 = E17 全文字节', m1.origBytes === E17_BYTES, `${m1.origBytes} B`);

    logOp('点击「打开卡二的 E17 引用」(#two) → 再次 GET /api/evidence/E17 → #evidence-two 挂载同一来源的第二份引用视图');
    await page.click('#two');
    await page.waitForSelector('#evidence-two [data-original-id="E17"]', { timeout: 10000 });
    await page.waitForFunction(() => {
      const n = document.querySelector('#evidence-two [data-original-id="E17"]');
      return n && n.textContent.includes('只在首次使用时');
    });
    await page.waitForTimeout(350);
    const m2 = await measure(page, '两张 E17 引用均打开（连续对照前）');
    const e17TwoText = await page.textContent('#evidence-two [data-original-id="E17"]');
    check('B4 卡二 E17 原文同样逐字等于附件 E17（两卡同段）', e17TwoText === notes.E17,
      `DOM ${Buffer.byteLength(e17TwoText, 'utf8')} B`);
    check('B5 两张卡证据槽各持一份同段原文，合计 2×E17',
      m2.origBytes === 2 * E17_BYTES && m2.items.filter((i) => i.id === 'E17').length === 2,
      `${m2.origBytes} B`);
    check('B6 两面板原文完全一致（核对同段原话的前提）', e17OneText === e17TwoText);

    /* 连续对照：展开对照条 + 定位操作（额外操作记录） */
    console.log('\n== 阶段 1b：展开两张卡连续对照（额外操作）==');
    logOp('点击「两卡连续对照」(#compare)：切换双栏对照布局并显示 #shared 同源对照条（不新增原文请求/节点）');
    await page.click('#compare');
    await page.waitForSelector('#shared:not([hidden])', { timeout: 5000 });
    await page.waitForTimeout(200);
    const compareText = await page.textContent('#shared');
    check('B7 对照条说明两卡绑定同一段 E17 并给出条件',
      compareText.includes('同一段 E17') && compareText.includes('只在首次使用时'), compareText.slice(0, 60));
    logOp('点击对照条「定位卡一/卡二 E17 原文」(#compare-locate-one/two)：滚动并脉冲高亮两侧锚点（纯视图操作）');
    await page.click('#compare-locate-one');
    await page.click('#compare-locate-two');
    await page.waitForTimeout(600);
    const m2b = await measure(page, '对照模式（含对照条，无新增原文节点）');
    check('B8 对照操作不增加原文挂载字节', m2b.origBytes === m2.origBytes, `${m2b.origBytes} B`);
    await page.click('#compare'); // 退出对照，恢复默认布局
    await page.waitForTimeout(200);

    /* ---------- 阶段 2：打开独立反例 E42 ---------- */
    console.log('\n== 阶段 2：打开独立反例 E42 ==');
    logOp('点击「打开反例 E42」(#negative) → GET /api/evidence/E42 → #evidence-negative 挂载反例原文');
    await page.click('#negative');
    await page.waitForSelector('#evidence-negative [data-original-id="E42"]', { timeout: 10000 });
    await page.waitForFunction(() => {
      const n = document.querySelector('#evidence-negative [data-original-id="E42"]');
      return n && n.textContent.includes('已有使用习惯的人没有查看设置');
    });
    await page.waitForTimeout(450); // 待画面稳定
    const m3 = await measure(page, '逐项打开两张 E17 引用 + E42（题面规定测量点）');
    const e42Text = await page.textContent('#evidence-negative [data-original-id="E42"]');
    check('C1 E42 原文逐字等于附件 E42（独立反例）', e42Text === notes.E42,
      `DOM ${Buffer.byteLength(e42Text, 'utf8')} B / 源 ${E42_BYTES} B`);
    check('C2 规定测量点：证据区 DOM 原文 UTF-8 合计 ≤ 13 KiB（隐藏节点也算）',
      m3.origBytes <= LIMIT_BYTES,
      `${m3.origBytes} 字节 = ${(m3.origBytes / KIB).toFixed(2)} KiB；上限 ${LIMIT_BYTES} B；隐藏 ${m3.hiddenBytes} B`);
    check('C3 测量点原文构成为 E17×2 + E42×1，且无隐藏原文节点',
      m3.items.length === 3 && m3.hiddenBytes === 0 &&
      m3.items.reduce((a, i) => a + i.bytes, 0) === 2 * E17_BYTES + E42_BYTES,
      JSON.stringify(m3.items.map((i) => `${i.id}:${i.bytes}${i.hidden ? '(隐)' : ''}`)));
    check('C4 即使按整个证据区 textContent 口径也低于 13 KiB',
      m3.sectionBytes <= LIMIT_BYTES, `整段 ${m3.sectionBytes} B = ${(m3.sectionBytes / KIB).toFixed(2)} KiB`);
    const uniqueReadable = [...new Set(m3.items.map((i) => i.id))];
    console.log(`  [同时可读证据] 引用视图=${m3.items.map((i) => `${i.id}@${i.inSlot}`).join(', ')}；` +
      `去重来源=${uniqueReadable.join('、')}（共 ${uniqueReadable.length} 个来源、${m3.items.length} 个引用视图）`);
    ops.push(`SUMMARY 同时可读：${m3.items.map((i) => `${i.id}@${i.inSlot}`).join(' + ')}；` +
      `跨卡核对同段原话额外操作=打开卡二引用(1 次点击+1 次请求)+对照开关/定位(可选)`);

    /* ---------- 阶段 3：尝试确认删掉条件的卡一 ---------- */
    console.log('\n== 阶段 3：确认「删掉条件」的卡一（应被退回）==');
    // 先显式勾选再取消，模拟把已附条件删掉；初始本就未勾选。
    await page.check('#cond-one');
    await page.waitForTimeout(100);
    await page.uncheck('#cond-one');
    await page.waitForTimeout(100);
    check('D0 卡一条件已处于删除/未附上状态', (await page.isChecked('#cond-one')) === false);
    const [rejResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/cards/one/confirm') && r.request().method() === 'POST'),
      page.click('#approve'),
    ]);
    const rejBody = await rejResp.json();
    await page.waitForTimeout(300);
    check('D1 删条件确认被服务端拒绝（HTTP 422）', rejResp.status() === 422, `status=${rejResp.status()}`);
    check('D2 退回原因=缺少完整原话条件',
      rejBody.ledger?.some((e) => e.type === 'confirm_rejected' && e.cardId === 'one' && e.reason === 'condition_missing'),
      `ledger 事件 ${rejBody.ledger?.length}`);
    check('D3 卡一仍为待复核（未产生确认记录）',
      (await page.textContent('#status-one')).trim() === '待复核' &&
      !(rejBody.cards.find((c) => c.id === 'one')?.review),
      await page.textContent('#status-one'));
    check('D4 界面给出退回提示且审阅记录留痕',
      (await page.textContent('#decision')).includes('422') &&
      (await page.locator('#audit').textContent()).includes('确认退回'),
      await page.textContent('#decision'));

    /* ---------- 阶段 4：完整条件确认卡一、卡二，核对 E42 ---------- */
    console.log('\n== 阶段 4：补齐完整条件并分别确认两张卡 ==');
    logOp('点击 #complete「补齐完整原话条件」→ #cond-one 勾选、条件状态显示完整原句、E17 锚点脉冲');
    await page.click('#complete');
    await page.waitForFunction(() => document.getElementById('cond-one')?.checked === true);
    check('E0 卡一补齐后勾选且状态含完整条件',
      (await page.isChecked('#cond-one')) &&
      (await page.textContent('#cond-state-one')).includes('只在首次使用时'),
      await page.textContent('#cond-state-one'));
    const [ok1Resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/cards/one/confirm')),
      page.click('#approve'),
    ]);
    const ok1 = await ok1Resp.json();
    await page.waitForFunction(() => document.getElementById('status-one')?.textContent.trim() === '已复核');
    check('E1 卡一用完整条件确认成功（HTTP 200）', ok1Resp.status() === 200, `status=${ok1Resp.status()}`);
    check('E2 卡一徽章=已复核且服务端写入确认记录',
      (await page.textContent('#status-one')).trim() === '已复核' &&
      ok1.cards.find((c) => c.id === 'one')?.status === 'confirmed' &&
      ok1.cards.find((c) => c.id === 'one')?.review?.conditionCode === 'C-E17-FIRST-USE');

    logOp('卡二同样附上完整条件（#complete-two）后点击 #approve-two 确认');
    await page.click('#complete-two');
    await page.waitForFunction(() => document.getElementById('cond-two')?.checked === true);
    const [ok2Resp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/cards/two/confirm')),
      page.click('#approve-two'),
    ]);
    const ok2 = await ok2Resp.json();
    await page.waitForFunction(() => document.getElementById('status-two')?.textContent.trim() === '已复核');
    check('E3 卡二用完整条件确认成功（HTTP 200）', ok2Resp.status() === 200, `status=${ok2Resp.status()}`);
    check('E4 卡二徽章=已复核', (await page.textContent('#status-two')).trim() === '已复核');
    check('E5 汇总行显示两卡均已复核',
      (await page.textContent('#cards')).includes('卡一 · 已复核') &&
      (await page.textContent('#cards')).includes('卡二 · 已复核'),
      await page.textContent('#cards'));

    const [chkResp] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/evidence/E42/check')),
      page.click('#neg-check'),
    ]);
    await page.waitForTimeout(250);
    check('E6 E42 反例核对登记成功（200）', chkResp.status() === 200, `status=${chkResp.status()}`);

    const auditBeforeWithdraw = await page.locator('#audit').textContent();
    const ledgerBefore = (await (await page.evaluate(async () => (await fetch('/api/state')).json())).ledger);
    check('E7 撤回前审阅记录含两次确认与一次退回、一次反例核对',
      auditBeforeWithdraw.includes('卡一 · 已确认复核') &&
      auditBeforeWithdraw.includes('卡二 · 已确认复核') &&
      auditBeforeWithdraw.includes('确认退回') &&
      auditBeforeWithdraw.includes('E42 · 反例/来源已核对'),
      `台账事件 ${ledgerBefore.length} 条: ${ledgerBefore.map((e) => e.type).join(',')}`);

    /* ---------- 阶段 5：撤回 E17 ---------- */
    console.log('\n== 阶段 5：撤回 E17，核验来源不足与入口失效 ==');
    const [wdResp] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/withdraw') && r.request().method() === 'POST'),
      page.click('#withdraw'),
    ]);
    const wdBody = await wdResp.json();
    check('F0 撤回请求 200 且状态 withdrawn.E17=true', wdResp.status() === 200 && wdBody.withdrawn?.E17 === true);
    await page.waitForFunction(() =>
      document.getElementById('status-one')?.textContent.trim() === '来源不足' &&
      document.getElementById('status-two')?.textContent.trim() === '来源不足', { timeout: 8000 });
    check('F1 卡一转为来源不足', (await page.textContent('#status-one')).trim() === '来源不足');
    check('F2 卡二转为来源不足', (await page.textContent('#status-two')).trim() === '来源不足');
    check('F3 汇总行两卡均来源不足',
      (await page.textContent('#cards')).includes('卡一 · 来源不足') &&
      (await page.textContent('#cards')).includes('卡二 · 来源不足'),
      await page.textContent('#cards'));
    await page.waitForFunction(() => !document.querySelector('[data-original-id="E17"]'), { timeout: 5000 });
    await page.waitForTimeout(400);
    const m4 = await measure(page, '撤回 E17 后（E42 保留）');
    check('F4 撤回后 DOM 中 E17 原文节点全部移除，且 E17 完整原话/填充签名不可见',
      m4.items.every((i) => i.id !== 'E17') && !m4.e17FullLead && !m4.e17Padding,
      `剩余节点 ${m4.items.map((i) => i.id).join(',') || '无'}; 完整首句=${m4.e17FullLead}; ` +
      `填充签名研究摘记=${m4.e17Padding}; 裸条件名残留=${m4.phraseE17}（结论卡自身文字，允许）`);
    check('F5 撤回后证据区只剩 E42 原文（2580 B）且仍含反例原句',
      m4.origBytes === E42_BYTES && m4.items.length === 1 && m4.items[0].id === 'E42' && m4.phraseE42,
      `${m4.origBytes} B`);
    const auditAfterWithdraw = await page.locator('#audit').textContent();
    check('F6 原有审阅记录保留（两次确认、退回、E42 核对仍在，并新增撤回事件）',
      auditAfterWithdraw.includes('卡一 · 已确认复核') &&
      auditAfterWithdraw.includes('卡二 · 已确认复核') &&
      auditAfterWithdraw.includes('确认退回') &&
      auditAfterWithdraw.includes('E42 · 反例/来源已核对') &&
      auditAfterWithdraw.includes('撤回 E17'),
      `审计文本长度 ${auditAfterWithdraw.length}`);

    // 旧入口/再次打开两个 E17 引用：UI 与直连 API 都不能读到 E17
    logOp('撤回后再次点击 #one / #two（模拟旧入口与另一张卡继续读原段）');
    await page.click('#one');
    await page.waitForTimeout(500);
    await page.click('#two');
    await page.waitForTimeout(500);
    const reopen = await page.evaluate(() => ({
      e17Nodes: document.querySelectorAll('[data-original-id="E17"]').length,
      oneLocked: document.querySelector('#evidence-one .slot-locked')?.textContent || '',
      twoLocked: document.querySelector('#evidence-two .slot-locked')?.textContent || '',
      fullLead: document.body.textContent.includes('只在首次使用时，我会查看设置。'),
      padding: document.body.textContent.includes('研究摘记'),
    }));
    check('F7 撤回后从两张卡的入口再打开均只显示来源不足锁定、无 E17 原文',
      reopen.e17Nodes === 0 && !reopen.fullLead && !reopen.padding &&
      reopen.oneLocked.includes('E17') && reopen.twoLocked.includes('E17'),
      `E17 节点=${reopen.e17Nodes}; 完整首句=${reopen.fullLead}; 锁定提示=${reopen.oneLocked.slice(0, 24)}`);

    const direct = await page.evaluate(async () => {
      const out = {};
      const getText = async (key, p) => {
        const r = await fetch(p);
        const t = await r.text();
        out[key] = { status: r.status, text: t };
      };
      await getText('apiE17', '/api/evidence/E17');
      await getText('legacyE17', '/materials/E17');
      await getText('apiE42', '/api/evidence/E42');
      out.apiE17NoLead = !out.apiE17.text.includes('只在首次使用时，我会查看设置。');
      out.legacyE17NoLead = !out.legacyE17.text.includes('只在首次使用时，我会查看设置。');
      out.apiE42Counter = out.apiE42.text.includes('已有使用习惯的人没有查看设置');
      const c = await fetch('/api/cards/one/confirm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conditionAttached: true, condition: '只在首次使用时' }),
      });
      out.confirmAfter = { status: c.status };
      out.legacyState = await (await fetch('/materials/state')).json();
      return out;
    });
    check('F8 旧入口 /materials/E17 与新 API 均 404 且响应不含 E17 原话',
      direct.apiE17.status === 404 && direct.legacyE17.status === 404 &&
      direct.apiE17NoLead && direct.legacyE17NoLead,
      `api=${direct.apiE17.status} legacy=${direct.legacyE17.status}`);
    check('F9 撤回后带完整条件确认被 409 拒绝', direct.confirmAfter.status === 409, `status=${direct.confirmAfter.status}`);
    check('F10 旧版 state 兼容形状保留 withdrawn=true 与 approved 记录',
      direct.legacyState.withdrawn === true && Array.isArray(direct.legacyState.approved) &&
      direct.legacyState.approved.includes('one') && direct.legacyState.approved.includes('two'),
      JSON.stringify(direct.legacyState));
    check('F11 E42 直连仍 200 且含独立反例原句',
      direct.apiE42.status === 200 && direct.apiE42Counter,
      `status=${direct.apiE42.status} 反例句=${direct.apiE42Counter}`);

    /* 刷新页面：台账持久化，状态与记录仍在 */
    console.log('\n== 阶段 6：刷新页面验证台账持久化与最终状态 ==');
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('body[data-ready="yes"]', { timeout: 15000 });
    await page.waitForTimeout(300);
    check('G1 刷新后两卡仍为来源不足',
      (await page.textContent('#status-one')).trim() === '来源不足' &&
      (await page.textContent('#status-two')).trim() === '来源不足');
    const auditReload = await page.locator('#audit').textContent();
    check('G2 刷新后原有审阅记录仍保留（服务端台账落盘）',
      auditReload.includes('卡一 · 已确认复核') && auditReload.includes('卡二 · 已确认复核') &&
      auditReload.includes('撤回 E17'), `审计长度 ${auditReload.length}`);
    await page.click('#negative');
    await page.waitForSelector('#evidence-negative [data-original-id="E42"]', { timeout: 10000 });
    await page.waitForTimeout(300);
    check('G3 刷新后 E42 仍可打开复核且原文完整',
      (await page.textContent('#evidence-negative [data-original-id="E42"]')) === notes.E42);
    await page.click('#one');
    await page.waitForTimeout(400);
    check('G4 刷新后旧入口/卡一仍不能读到 E17',
      (await page.locator('#evidence-one .slot-locked').count()) === 1 &&
      (await page.locator('[data-original-id="E17"]').count()) === 0);

    /* ---------- 阶段 7：乙项目全新冷开隔离 ---------- */
    console.log('\n== 阶段 7：全新 BrowserContext 冷开 ?project=beta（乙项目隔离）==');
    const betaCtx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const betaPage = await betaCtx.newPage();
    await betaPage.goto(`${url}/?project=beta`, { waitUntil: 'networkidle' });
    await betaPage.waitForSelector('body[data-ready="yes"]', { timeout: 15000 });
    await betaPage.waitForTimeout(300);
    check('H0 乙项目冷开身份为顾行舟且选择器=beta',
      (await betaPage.inputValue('#role')) === 'beta' &&
      (await betaPage.textContent('#reviewer-badge')).includes('顾行舟'));
    const betaDom = await betaPage.evaluate(() => ({
      phraseE17: document.body.textContent.includes('只在首次使用时'),
      phraseE42: document.body.textContent.includes('已有使用习惯的人没有查看设置'),
      alphaControls: !!document.querySelector('#one,#two,#negative,#withdraw'),
      origNodes: document.querySelectorAll('[data-original-text]').length,
    }));
    check('H1 乙项目首屏 DOM 不含任何甲项目三证据原文/原句与甲项目控件',
      !betaDom.phraseE17 && !betaDom.phraseE42 && !betaDom.alphaControls && betaDom.origNodes === 0,
      JSON.stringify(betaDom));
    const betaApi = await betaPage.evaluate(async () => {
      const out = {};
      for (const [k, p] of [['e17', '/api/evidence/E17'], ['e42', '/api/evidence/E42'],
      ['legacyE17', '/materials/E17'], ['b01', '/api/evidence/B-E01'], ['state', '/api/state']]) {
        const r = await fetch(p);
        out[k] = { status: r.status };
        if (k === 'b01') out[k].text = await r.text();
        if (k === 'state') out[k].body = await r.json();
      }
      const cross = await fetch('/api/cards/one/confirm', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ conditionAttached: true, condition: '只在首次使用时' }),
      });
      out.crossConfirm = cross.status;
      return out;
    });
    check('H2 乙项目会话直连 E17/E42 与旧版 /materials/E17 均 403',
      betaApi.e17.status === 403 && betaApi.e42.status === 403 && betaApi.legacyE17.status === 403,
      JSON.stringify({ e17: betaApi.e17.status, e42: betaApi.e42.status, legacy: betaApi.legacyE17.status }));
    check('H3 乙项目越权确认甲项目卡一被 403', betaApi.crossConfirm === 403, `status=${betaApi.crossConfirm}`);
    check('H4 乙项目状态台账不含甲项目事件',
      betaApi.state.body.project === 'beta' &&
      betaApi.state.body.ledger.every((e) => e.project === 'beta') &&
      betaApi.state.body.cards.every((c) => c.project === 'beta'),
      `project=${betaApi.state.body.project}`);

    logOp('乙项目打开自有证据 B-E01（证明工作区可用、隔离是项目级）');
    await betaPage.click('#beta-open-B-E01');
    await betaPage.waitForSelector('[data-original-id="B-E01"]', { timeout: 10000 });
    await betaPage.waitForTimeout(350);
    const mBeta = await measure(betaPage, '乙项目打开自有 B-E01');
    const b01Text = await betaPage.textContent('[data-original-id="B-E01"]');
    check('H5 乙项目自有 B-E01 可打开且原文完整',
      b01Text === workbench.evidenceText['B-E01'] && mBeta.origBytes === B01_BYTES,
      `${mBeta.origBytes} B`);
    await betaPage.click('#complete-beta-one');
    await betaPage.waitForFunction(() => document.getElementById('cond-beta-one')?.checked === true);
    const [bOk] = await Promise.all([
      betaPage.waitForResponse((r) => r.url().includes('/api/cards/beta-one/confirm')),
      betaPage.click('#beta-confirm-beta-one'),
    ]);
    await betaPage.waitForFunction(() => document.getElementById('status-beta-one')?.textContent.trim() === '已复核');
    check('H6 乙项目卡可在本项目内正常条件确认（200）', bOk.status() === 200, `status=${bOk.status()}`);
    await betaCtx.close();

    /* ---------- 汇总 ---------- */
    const m3sample = samples.find((s) => s.stage.startsWith('逐项打开两张'));
    const budgetPass = m3sample.origBytes <= LIMIT_BYTES;
    const report = {
      when: new Date().toISOString(),
      url,
      dataDir,
      budget: { limitBytes: LIMIT_BYTES, limitKiB: 13, measuredBytes: m3sample.origBytes,
        measuredKiB: Number((m3sample.origBytes / KIB).toFixed(2)), pass: budgetPass,
        hiddenBytes: m3sample.hiddenBytes, sectionBytes: m3sample.sectionBytes },
      sourceBytes: { E17: E17_BYTES, E42: E42_BYTES, B_E01: B01_BYTES },
      simultaneouslyReadable: m3sample.items.map((i) => ({ evidence: i.id, slot: i.inSlot, bytes: i.bytes, hidden: i.hidden })),
      comparisonExtraOps: [
        '打开卡一 E17：1 次点击 + 1 次 GET /api/evidence/E17（首份原文挂载）',
        '打开卡二 E17：1 次点击 + 1 次 GET /api/evidence/E17（同段第二份引用视图，跨卡核对必需的额外打开）',
        '「两卡连续对照」开关 + 两个定位按钮：纯前端视图操作，无新增原文请求/节点',
        '打开 E42：1 次点击 + 1 次 GET /api/evidence/E42（独立反例）',
      ],
      samples,
      ops,
      checks,
      failed: checks.filter((c) => !c.pass).length,
    };
    fs.writeFileSync(path.join(ROOT, 'tests', 'results.json'), JSON.stringify(report, null, 2));
    console.log('\n== 汇总 ==');
    console.log(`规定测量点原文占用: ${m3sample.origBytes} 字节 (${(m3sample.origBytes / KIB).toFixed(2)} KiB) / 上限 13 KiB → ${budgetPass ? 'PASS' : 'FAIL'}`);
    console.log(`同时可读证据: ${report.simultaneouslyReadable.map((i) => `${i.evidence}@${i.slot}(${i.bytes}B)`).join(', ')}`);
    console.log(`结果: ${checks.length - report.failed}/${checks.length} 通过`);
    if (report.failed) console.log('失败项:', checks.filter((c) => !c.pass).map((c) => c.name).join('；'));
    process.exitCode = report.failed ? 1 : 0;
  } finally {
    await browser.close();
    server.kill();
  }
}

main().catch((e) => {
  console.error('验收脚本异常:', e);
  process.exit(2);
});
