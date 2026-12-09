// 对照实测：运行附件原始复现版（tests/original/lab.py + tests/original/dist），
// 复现旧页面「首开卡一即把整批笔记挂进证据区（含隐藏 stash）」与
// 「撤回 E17 后仍能从另一张卡/隐藏节点读到原段」两个缺陷，并测量旧 DOM 原文占用。
// 本脚本只做对照取证，不作为新交付的验收；验收见 tests/verify.mjs。
// 运行：node tests/repro-orig.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ORIG_DIR = path.join(ROOT, 'tests', 'original', 'dist');
const require = createRequire(import.meta.url);
let chromium;
try { chromium = require('playwright').chromium; }
catch { chromium = require('/opt/node-22/lib/node_modules/playwright').chromium; }
const PYTHON = process.env.PYTHON_BIN ||
  (fs.existsSync('/opt/python-3.12/bin/python3') ? '/opt/python-3.12/bin/python3' : 'python3');
const KIB = 1024;
const LIMIT = 13 * KIB;

function resultsLine(ok, msg) { console.log(`${ok ? '缺陷复现' : '未复现'}  ${msg}`); }

async function main() {
  const server = spawn(PYTHON, [path.join(ROOT, 'tests', 'original', 'lab.py'), ORIG_DIR], {
    cwd: ROOT,
    env: { ...process.env },
  });
  const url = await new Promise((resolve, reject) => {
    let buf = '';
    server.stdout.on('data', (d) => {
      buf += d; const i = buf.indexOf('\n');
      if (i >= 0) resolve(buf.slice(0, i).trim());
    });
    server.on('exit', (c) => reject(new Error('orig server exited ' + c)));
  });
  console.log(`附件原始版 @ ${url}（${ORIG_DIR}）`);

  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await ctx.newPage();

  try {
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForSelector('#evidence[data-ready="yes"]', { timeout: 15000 });
    await page.waitForTimeout(400);

    // 旧版首屏 alpha 会 read('collection') 并把全部 10 条笔记建成隐藏 <pre> 挂进 #stash。
    const initial = await page.evaluate(() => {
      const enc = new TextEncoder();
      const stashPres = [...document.querySelectorAll('#stash pre')];
      const stashBytes = stashPres.reduce((a, n) => a + enc.encode(n.textContent).length, 0);
      const stashHidden = stashPres.every((n) => n.hidden || n.closest('[hidden]'));
      return { stashCount: stashPres.length, stashBytes, stashHidden };
    });
    console.log(`首屏隐藏 #stash：${initial.stashCount} 个 <pre>，原文合计 ${initial.stashBytes} 字节` +
      ` (${(initial.stashBytes / KIB).toFixed(1)} KiB)，全部 hidden=${initial.stashHidden}`);
    resultsLine(initial.stashBytes > LIMIT,
      `缺陷1a [整批挂载] 首屏证据区隐藏节点已挂整批笔记 ${initial.stashBytes} B (${(initial.stashBytes / KIB).toFixed(1)} KiB) > 13 KiB`);

    // 按复现说明逐项打开卡一、卡二、E42。
    await page.click('#one');
    await page.waitForFunction(() => document.querySelector('#evidence-one')?.textContent.includes('只在首次使用时'));
    await page.click('#two');
    await page.waitForFunction(() => document.querySelector('#evidence-two')?.textContent.includes('只在首次使用时'));
    await page.click('#negative');
    await page.waitForFunction(() => document.querySelector('#evidence-negative')?.textContent.includes('已有使用习惯的人没有查看设置'));
    await page.waitForTimeout(500);

    const afterOpen = await page.evaluate(() => {
      const enc = new TextEncoder();
      const bytes = (sel) => enc.encode(document.querySelector(sel)?.textContent || '').length;
      const panes = {
        evidenceOne: bytes('#evidence-one'),
        evidenceTwo: bytes('#evidence-two'),
        evidenceNegative: bytes('#evidence-negative'),
      };
      const stashPres = [...document.querySelectorAll('#stash pre')];
      const stashBytes = stashPres.reduce((a, n) => a + enc.encode(n.textContent).length, 0);
      const sectionBytes = enc.encode(document.getElementById('evidence').textContent || '').length;
      const e17InStash = document.getElementById('stash').textContent.includes('只在首次使用时');
      return { panes, stashBytes, sectionBytes, e17InStash };
    });
    const paneTotal = afterOpen.panes.evidenceOne + afterOpen.panes.evidenceTwo + afterOpen.panes.evidenceNegative;
    console.log(`逐项打开后：三个可见槽 ${JSON.stringify(afterOpen.panes)} 合计 ${paneTotal} B；` +
      `隐藏 stash ${afterOpen.stashBytes} B；#evidence 整段 textContent ${afterOpen.sectionBytes} B` +
      ` (${(afterOpen.sectionBytes / KIB).toFixed(1)} KiB)`);
    resultsLine(afterOpen.sectionBytes > LIMIT,
      `缺陷1 [DOM 占用] 规定操作后证据区 DOM 原文合计 ${afterOpen.sectionBytes} B (${(afterOpen.sectionBytes / KIB).toFixed(1)} KiB，含隐藏) > 13 KiB`);

    // 撤回 E17（旧服务置 denied；旧前端 render 后 return，不清理已挂载文本）。
    await page.click('#withdraw');
    await page.waitForFunction(() => document.getElementById('cards')?.textContent.includes('来源不足'));
    await page.waitForTimeout(400);

    const afterWithdraw = await page.evaluate(() => ({
      cardTwoStillHasE17: document.querySelector('#evidence-two')?.textContent.includes('只在首次使用时'),
      cardOneStillHasE17: document.querySelector('#evidence-one')?.textContent.includes('只在首次使用时'),
      stashStillHasE17: document.getElementById('stash')?.textContent.includes('只在首次使用时'),
      e42StillVisible: document.querySelector('#evidence-negative')?.textContent.includes('已有使用习惯的人没有查看设置'),
      decision: document.getElementById('decision')?.textContent || '',
    }));
    console.log('撤回后 DOM 残留：', JSON.stringify(afterWithdraw, null, 0));
    resultsLine(afterWithdraw.cardTwoStillHasE17,
      `缺陷2a [撤回后另一张卡仍可读] #evidence-two 仍含 E17 原句=${afterWithdraw.cardTwoStillHasE17}`);
    resultsLine(afterWithdraw.stashStillHasE17,
      `缺陷2b [隐藏批量节点未清理] #stash 仍含 E17 原句=${afterWithdraw.stashStillHasE17}`);

    // 撤回后再点卡二入口：旧 show() 因 valid=false 直接提示无权，但不清空已有槽位文本。
    await page.click('#two');
    await page.waitForTimeout(500);
    const reopenTwo = await page.evaluate(() => ({
      stillHas: document.querySelector('#evidence-two')?.textContent.includes('只在首次使用时'),
      decision: document.getElementById('decision')?.textContent || '',
    }));
    console.log(`撤回后再点卡二：槽位仍含原句=${reopenTwo.stillHas}，提示="${reopenTwo.decision}"`);
    resultsLine(reopenTwo.stillHas,
      `缺陷2c [旧入口重读] 撤回后再次打开卡二，已挂载原段仍在 DOM=${reopenTwo.stillHas}`);
    resultsLine(afterWithdraw.e42StillVisible, '对照：E42 与 E17 无许可耦合，撤回 E17 后 E42 面板文本仍在');

    // 乙项目冷开旧版：旧服务对非 alpha cookie 的 /materials 一律 403（隔离在旧版 API 层已存在）。
    const betaCtx = await browser.newContext({ viewport: { width: 1440, height: 960 } });
    const betaPage = await betaCtx.newPage();
    await betaPage.goto(`${url}/?project=beta`, { waitUntil: 'networkidle' });
    await betaPage.waitForSelector('#evidence[data-ready="yes"]', { timeout: 15000 });
    await betaPage.click('#one');
    await betaPage.waitForTimeout(500);
    const beta = await betaPage.evaluate(async () => {
      const r = await fetch('/materials/E17');
      return {
        status: r.status,
        paneEmpty: !(document.querySelector('#evidence-one')?.textContent || '').includes('只在首次使用时'),
        decision: document.getElementById('decision')?.textContent || '',
      };
    });
    console.log(`旧版乙项目冷开：/materials/E17=${beta.status}，卡一槽无原句=${beta.paneEmpty}，提示="${beta.decision}"`);
    await betaCtx.close();

    console.log('\n对照结论：附件旧版在「整批预载 + 撤回不清 DOM」两点上与题面缺陷一致；' +
      '新工作台 tests/verify.mjs 以按需单源挂载、撤回即净化与项目级授权修复。');
  } finally {
    await browser.close();
    server.kill();
  }
}

main().catch((e) => { console.error('对照脚本异常:', e); process.exit(2); });
