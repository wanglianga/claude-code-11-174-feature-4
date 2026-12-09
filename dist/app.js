'use strict';
/* 访谈工作台 · 带来源的结论复核（无构建步骤，原生 JS）。
 *
 * 设计要点（对应本题修复）：
 *  - 首屏只拉 /api/state（元数据 + 审阅台账），绝不拉取整批笔记，也不创建隐藏原文节点；
 *  - 每次点击某张卡的引用，才按「项目 + 单条来源」读取并把该来源原文挂进对应证据槽；
 *  - 两张甲项目卡共用 E17，但各自有独立证据槽与条件状态；确认由服务端复核
 *    「许可有效 + 条件与原话逐字一致」；
 *  - 撤回 E17 后立即移除所有 E17 原文节点并锁定入口，两张卡派生为「来源不足」，
 *    E42 不受影响；审阅台账只追加、不删除。
 */

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
let project = params.get('project') === 'beta' ? 'beta' : 'alpha';
let state = null;

// 每张卡本地的「原话条件已附上」状态（确认的权威校验在服务端）。
const condAttached = { one: false, two: false, 'beta-one': false, 'beta-two': false };
// 每个证据槽当前挂载的来源 id（用于同源对照与撤回清理）。
const mounted = {};
let compareMode = false;

/* ---------- 极简 DOM 构造（全部文本经 textContent / createTextNode，防注入） ---------- */
function h(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (value === true) {
      node.setAttribute(key, '');
    } else {
      node.setAttribute(key, String(value));
    }
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child.nodeType ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function api(path, options = {}) {
  const rsp = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  let body = null;
  try { body = await rsp.json(); } catch { /* 非 JSON */ }
  return { ok: rsp.ok, status: rsp.status, body };
}

function setDecision(text, kind = '') {
  const el = $('decision');
  el.textContent = text;
  el.className = 'decision' + (kind ? ` decision-${kind}` : '');
}

function statusTextOf(card) {
  if (card.status === 'confirmed') return '已复核';
  if (card.status === 'insufficient') return '来源不足';
  return '待复核';
}

/* ---------- 启动 ---------- */
async function boot() {
  $('role').addEventListener('change', (e) => {
    location.search = `?project=${encodeURIComponent(e.target.value)}`;
  });
  // 建立项目会话（服务端下发 HttpOnly review_session，并兼容旧 sample_project cookie）。
  await api('/api/session', {
    method: 'POST',
    body: JSON.stringify({ project }),
  });
  const ok = await refresh();
  buildEvidenceSlots();
  document.body.dataset.ready = 'yes';
  $('evidence').dataset.ready = 'yes';
  if (!ok) setDecision('工作台状态加载失败，请确认服务端已启动。', 'error');
}

async function refresh() {
  const r = await api('/api/state');
  if (!r.ok || !r.body) {
    setDecision(`状态加载失败（HTTP ${r.status}）`, 'error');
    return false;
  }
  state = r.body;
  project = state.project;
  renderChrome();
  renderBoard();
  renderSummary();
  renderAudit();
  reconcileEvidence();
  updateCompareBar();
  return true;
}

function renderChrome() {
  const role = $('role');
  if (role) role.value = project;
  $('reviewer-badge').textContent =
    `${state.projectName} · ${state.reviewer}（${state.identity}）`;
  const link = $('beta-cold-link');
  if (link) link.textContent = project === 'beta' ? '当前为乙项目冷开' : '乙项目冷开 ↗';
}

function renderSummary() {
  const cards = state.cards;
  if (project === 'alpha') {
    const one = cards.find((c) => c.id === 'one');
    const two = cards.find((c) => c.id === 'two');
    $('cards').textContent =
      `卡一 · ${statusTextOf(one || { status: 'pending' })}；` +
      `卡二 · ${statusTextOf(two || { status: 'pending' })}`;
  } else {
    $('cards').textContent = cards.map((c) => `${c.slotLabel} · ${statusTextOf(c)}`).join('；');
  }
}

/* ---------- 结论卡板 ---------- */
function renderBoard() {
  const board = $('board');
  board.replaceChildren();
  if (project === 'alpha') renderAlphaBoard(board);
  else renderBetaBoard(board);
}

function badgeFor(status) {
  const cls = status === 'confirmed' ? 'badge-ok'
    : status === 'insufficient' ? 'badge-bad' : 'badge-pending';
  return h('span', { class: `badge ${cls}`, id: undefined }, statusTextOf({ status }));
}

function conditionBox(card) {
  const locked = card.status === 'insufficient';
  const confirmed = card.status === 'confirmed';
  const attached = !!condAttached[card.id];

  // 来源撤回后：条件核对失效，锁定框只保留条件码等元数据，不再展示原话条件原句。
  if (locked) {
    return h('div', { class: 'condition-box condition-locked', id: `cond-box-${card.id}` },
      h('p', { class: 'cond-state is-locked', id: `cond-state-${card.id}` },
        `来源 ${card.evidenceId} 许可已撤回：原话条件（条件码 ${card.conditionCode}）核对失效，` +
        '卡片转为来源不足；原话随来源停止挂载与提供。'));
  }

  const stateEl = h('p', {
    class: 'cond-state ' + (attached ? 'is-attached' : 'is-missing'),
    id: `cond-state-${card.id}`,
  });
  if (confirmed) {
    stateEl.className = 'cond-state is-attached';
    stateEl.textContent =
      `已于 ${card.review?.ts ? card.review.ts.replace('T', ' ').slice(0, 19) : ''} 确认登记；` +
      `条件码 ${card.conditionCode}（${card.conditionLabel}）。`;
  } else if (attached) {
    stateEl.textContent = `已附上完整原话条件「${card.conditionRequired}」，与 ${card.evidenceId} 原文锚点一致，可确认。`;
  } else {
    stateEl.textContent = card.id === 'one'
      ? '卡一最初缺少原话条件：先打开 E17 核对，再补齐完整条件，否则确认会被退回。'
      : `尚未附上原话条件「${card.conditionRequired}」：确认前必须补齐。`;
  }

  const checkbox = h('input', {
    type: 'checkbox',
    id: `cond-${card.id}`,
    'data-cond': card.id,
    checked: attached || confirmed,
    disabled: confirmed ? true : undefined,
  });
  const checkLabel = h('label', { class: 'cond-check', for: `cond-${card.id}` },
    checkbox, h('span', {}, `已附上原话条件（完整表述：${card.conditionRequired}）`));

  const attachBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    id: card.id === 'one' ? 'complete' : `complete-${card.id}`,
    'data-action': 'attach-condition',
    'data-card': card.id,
    disabled: confirmed ? true : undefined,
  }, card.id === 'one' ? '补齐完整原话条件' : '附上完整原话条件');

  return h('div', { class: 'condition-box', id: `cond-box-${card.id}` },
    checkLabel, attachBtn, stateEl);
}

function cardArticle(card, extra = {}) {
  const badge = badgeFor(card.status);
  badge.id = `status-${card.id === 'one' ? 'one' : card.id === 'two' ? 'two' : card.id}`;

  const openBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary',
    id: extra.openId || undefined,
    'data-action': 'open-citation',
    'data-slot': extra.slot || card.id,
    'data-evidence': card.evidenceId,
  }, extra.openLabel || `打开 ${card.evidenceId} 来源原话`);

  const confirmBtn = h('button', {
    type: 'button',
    class: 'btn btn-success',
    id: extra.confirmId || undefined,
    'data-action': 'confirm',
    'data-card': card.id,
    disabled: card.status === 'insufficient' || card.status === 'confirmed' ? true : undefined,
  }, card.status === 'confirmed' ? '已确认 ✓' : `确认${card.slotLabel}`);

  const actions = h('div', { class: 'card-actions' }, openBtn, confirmBtn);

  return h('article', {
    class: 'card' + (extra.counter ? ' card-counter' : ''),
    id: `card-${card.id}`,
    'data-card': card.id,
  },
    h('header', {}, h('h2', {}, card.title), badge),
    h('p', { class: 'conclusion' }, card.conclusion),
    h('p', { class: 'binding' },
      '引用来源：', h('code', {}, card.evidenceId),
      ` · 条件码 ${card.conditionCode} · ${card.conditionLabel}`),
    conditionBox(card),
    actions,
    ...(extra.children || [])
  );
}

function renderAlphaBoard(board) {
  const withdrawn = !!state.withdrawn?.E17;
  const licenseBadge = h('span', {
    class: 'badge ' + (withdrawn ? 'badge-bad' : 'badge-ok'),
    id: 'license-e17',
  }, withdrawn ? 'E17 许可：已撤回' : 'E17 许可：有效');

  const toolbar = h('div', { class: 'toolbar' },
    licenseBadge,
    h('span', { class: 'license-state' },
      '两张甲项目结论卡均绑定 E17；确认需许可有效且原话条件完整。'),
    h('button', {
      type: 'button', class: 'btn btn-danger', id: 'withdraw',
      'data-action': 'withdraw',
    }, '撤回 E17 许可'),
    h('button', {
      type: 'button', class: 'btn btn-ghost', id: 'compare',
      'data-action': 'toggle-compare',
      'aria-pressed': 'false',
    }, '两卡连续对照')
  );
  board.append(toolbar);

  const one = state.cards.find((c) => c.id === 'one');
  const two = state.cards.find((c) => c.id === 'two');
  const negMeta = state.evidence.find((e) => e.id === 'E42');

  const grid = h('div', { class: 'cards-grid' },
    cardArticle(one, {
      openId: 'one', slot: 'one', openLabel: '打开卡一的 E17 引用',
      confirmId: 'approve',
    }),
    cardArticle(two, {
      openId: 'two', slot: 'two', openLabel: '打开卡二的 E17 引用',
      confirmId: 'approve-two',
    })
  );
  board.append(grid);

  // E42 独立反例卡（不绑定两张结论卡，撤回 E17 后仍可复核）。
  const negBadge = h('span', {
    class: 'badge ' + (state.checks?.E42 ? 'badge-ok' : 'badge-warn'),
    id: 'status-negative',
  }, state.checks?.E42 ? 'E42 反例已核对' : 'E42 独立反例');
  const negOpen = h('button', {
    type: 'button', class: 'btn btn-primary', id: 'negative',
    'data-action': 'open-citation', 'data-slot': 'negative', 'data-evidence': 'E42',
  }, '打开反例 E42');
  const negCheck = h('button', {
    type: 'button', class: 'btn btn-success', id: 'neg-check',
    'data-action': 'check-evidence', 'data-evidence': 'E42',
    disabled: negMeta?.license === 'revoked' ? true : undefined,
  }, state.checks?.E42 ? '再次核对 E42 反例' : '核对 E42 反例');
  const negCard = h('article', { class: 'card card-counter', id: 'card-negative' },
    h('header', {}, h('h2', {}, '反例卡 · E42（独立于 E17）'), negBadge),
    h('p', { class: 'conclusion' },
      'E42 原话为「已有使用习惯的人没有查看设置」，是 E17「只在首次使用时」的独立反例：' +
      '习惯用户并不查看设置，佐证条件必须限定在首次使用场景。'),
    h('p', { class: 'binding' }, '引用来源：', h('code', {}, 'E42'), ' · 甲项目 · 与 E17 不同的独立访谈段'),
    h('div', { class: 'card-actions' }, negOpen, negCheck)
  );
  board.append(negCard);
}

function renderBetaBoard(board) {
  const notice = h('div', { class: 'toolbar' },
    h('span', { class: 'license-state' },
      '乙项目工作区与甲项目证据隔离：E17、E42 等甲项目证据在接口与 DOM 中均不可读。'));
  board.append(notice);
  const grid = h('div', { class: 'cards-grid' });
  for (const card of state.cards) {
    grid.append(cardArticle(card, {
      openId: `beta-open-${card.evidenceId}`,
      slot: card.evidenceId,
      openLabel: `打开 ${card.evidenceId} 来源原话`,
      confirmId: `beta-confirm-${card.id}`,
    }));
  }
  board.append(grid);
}

/* ---------- 证据槽 ---------- */
function buildEvidenceSlots() {
  const grid = $('evidence-grid');
  grid.replaceChildren();
  if (project === 'alpha') {
    for (const [slot, label] of [['one', '卡一 · E17'], ['two', '卡二 · E17'], ['negative', '反例 · E42']]) {
      const el = h('div', {
        class: 'evidence-slot', id: `evidence-${slot}`,
        'data-slot': slot, 'aria-label': label,
      }, h('p', { class: 'slot-hint' },
        `尚未打开「${label}」引用：点击对应卡片上的打开按钮后，该来源原文才会挂载到这里。`));
      grid.append(el);
    }
  } else {
    for (const ev of state.evidence) {
      const el = h('div', {
        class: 'evidence-slot', id: `evidence-${ev.id}`,
        'data-evidence-slot': ev.id, 'aria-label': `${ev.id} 证据`,
      }, h('p', { class: 'slot-hint' }, `尚未打开 ${ev.id} 引用。`));
      grid.append(el);
    }
  }
}

function renderQuoteHighlighted(pre, text, anchor) {
  if (anchor && typeof text === 'string' && text.includes(anchor)) {
    const idx = text.indexOf(anchor);
    pre.append(document.createTextNode(text.slice(0, idx)));
    pre.append(h('mark', { class: 'quote-highlight' }, anchor));
    pre.append(document.createTextNode(text.slice(idx + anchor.length)));
  } else {
    pre.textContent = text;
  }
}

function lockedNode(eid, message) {
  return h('p', { class: 'slot-locked' },
    `🔒 ${eid} 来源不足：${message || '许可已撤回或当前项目无权访问'}。原文未挂载。`);
}

function mountEvidence(slotEl, data) {
  const pre = h('pre', {
    class: 'original-text',
    'data-original-text': '',
    'data-original-id': data.id,
    'aria-label': `${data.id} 原文`,
  });
  renderQuoteHighlighted(pre, data.quote, data.anchor);

  const article = h('article', { class: 'ev-item', 'data-evidence-id': data.id },
    h('div', { class: 'ev-head' },
      h('strong', { class: 'ev-id' }, data.id),
      h('span', { class: 'ev-title' }, data.title),
      h('span', {
        class: 'badge ' + (data.license === 'valid' ? 'badge-ok' : 'badge-bad'),
      }, data.license === 'valid' ? '许可有效' : '许可已撤回')),
    h('p', { class: 'ev-meta' },
      `${data.speaker} · ${data.source} · 许可范围：${data.licenseScope}`),
    pre,
    h('p', { class: 'ev-foot' },
      `按引用逐字挂载该来源原文 ${data.quoteUtf8Bytes} UTF-8 字节；仅挂载本次打开的来源，` +
      `不预载整批笔记，隐藏节点也会计入占用。关键条件锚点：`,
      h('mark', { class: 'cond-anchor' }, data.anchor))
  );
  slotEl.replaceChildren(article);
}

async function openCitation(slot, eid) {
  const slotEl = $(`evidence-${slot}`) ||
    document.querySelector(`[data-evidence-slot="${CSS.escape(slot)}"]`);
  if (!slotEl) return;
  setDecision(`正在读取来源 ${eid}…`);
  slotEl.replaceChildren(h('p', { class: 'slot-loading' }, `正在加载 ${eid} 来源原文…`));
  const r = await api(`/api/evidence/${encodeURIComponent(eid)}`);
  if (!r.ok || !r.body) {
    slotEl.replaceChildren(lockedNode(eid, r.body?.message || `读取被拒绝（HTTP ${r.status}）`));
    setDecision(`${eid} 不可读：${r.body?.message || `HTTP ${r.status}`}`, 'error');
    return;
  }
  mountEvidence(slotEl, r.body);
  mounted[slot] = eid;
  setDecision(`已挂载 ${eid} 原文（${r.body.quoteUtf8Bytes} UTF-8 字节）：${r.body.title}`, 'ok');
  updateCompareBar();
}

/* ---------- 条件与确认 ---------- */
function attachCondition(cardId) {
  condAttached[cardId] = true;
  const cb = $(`cond-${cardId}`);
  if (cb) cb.checked = true;
  const card = state.cards.find((c) => c.id === cardId);
  const st = $(`cond-state-${cardId}`);
  if (st && card) {
    st.className = 'cond-state is-attached';
    st.textContent = `已附上完整原话条件「${card.conditionRequired}」，与 ${card.evidenceId} 原文锚点一致，可确认。`;
  }
  // 若原文已挂载，高亮锚点给出即时核对反馈。
  document.querySelectorAll(`[data-original-id="${card?.evidenceId}"]`).forEach((pre) => {
    pre.classList.add('pulse');
    setTimeout(() => pre.classList.remove('pulse'), 2400);
  });
  setDecision(`已为${card?.slotLabel || cardId}补齐完整原话条件：${card?.conditionRequired || ''}`, 'ok');
}

async function confirmCard(cardId) {
  const card = state.cards.find((c) => c.id === cardId);
  if (!card) return;
  const attached = !!condAttached[cardId];
  const condition = attached ? card.conditionRequired : '';
  setDecision(`正在确认${card.slotLabel}…`);
  const r = await api(`/api/cards/${encodeURIComponent(cardId)}/confirm`, {
    method: 'POST',
    body: JSON.stringify({ conditionAttached: attached, condition }),
  });
  state = r.body || state;
  renderChrome();
  renderBoard();
  renderSummary();
  renderAudit();
  reconcileEvidence();
  updateCompareBar();
  if (r.status === 200) {
    setDecision(`${card.slotLabel} 确认已登记：来源 ${card.evidenceId} 许可有效，原话条件完整。`, 'ok');
  } else if (r.status === 422) {
    setDecision(`确认被退回（HTTP 422）：${card.slotLabel} 缺少与 ${card.evidenceId} 原话逐字一致的完整条件。`, 'error');
  } else if (r.status === 409) {
    setDecision(`确认被拒绝（HTTP 409）：来源 ${card.evidenceId} 许可已撤回，卡片为来源不足。`, 'error');
  } else {
    setDecision(`确认失败（HTTP ${r.status}）`, 'error');
  }
}

async function checkEvidence(eid) {
  setDecision(`正在核对 ${eid} 反例…`);
  const r = await api(`/api/evidence/${encodeURIComponent(eid)}/check`, { method: 'POST' });
  state = r.body || state;
  renderChrome();
  renderBoard();
  renderSummary();
  renderAudit();
  updateCompareBar();
  if (r.ok) setDecision(`${eid} 反例已核对并记入审阅记录；该来源仍可继续复核。`, 'ok');
  else setDecision(`${eid} 核对失败（HTTP ${r.status}）`, 'error');
}

/* ---------- 撤回与清理 ---------- */
function purgeSource(eid) {
  document.querySelectorAll(`[data-original-id="${CSS.escape(eid)}"]`).forEach((pre) => {
    const slot = pre.closest('.evidence-slot');
    if (slot) {
      slot.replaceChildren(lockedNode(eid, '许可已撤回，原文已从证据区 DOM 移除，旧入口不可再读'));
    }
  });
  for (const key of Object.keys(mounted)) {
    if (mounted[key] === eid) delete mounted[key];
  }
}

function reconcileEvidence() {
  if (project === 'alpha' && state?.withdrawn?.E17) {
    purgeSource('E17');
    compareMode = false;
    document.body.classList.remove('compare-mode');
  }
}

async function withdrawE17() {
  const btn = $('withdraw');
  if (btn) btn.disabled = true;
  setDecision('正在撤回 E17 许可…');
  const r = await api('/api/withdraw', { method: 'POST' });
  if (!r.ok || !r.body) {
    if (btn) btn.disabled = false;
    setDecision(`撤回失败（HTTP ${r.status}）`, 'error');
    return;
  }
  state = r.body;
  renderChrome();
  renderBoard();
  renderSummary();
  renderAudit();
  purgeSource('E17');
  compareMode = false;
  document.body.classList.remove('compare-mode');
  updateCompareBar();
  setDecision('E17 许可已撤回：卡一、卡二均转为来源不足，任何旧入口都不能再读到 E17；E42 仍可复核，原有审阅记录保留。', 'warn');
}

/* ---------- 两卡连续对照 ---------- */
function toggleCompare() {
  compareMode = !compareMode;
  document.body.classList.toggle('compare-mode', compareMode);
  const btn = $('compare');
  if (btn) {
    btn.textContent = compareMode ? '退出两卡对照' : '两卡连续对照';
    btn.setAttribute('aria-pressed', String(compareMode));
  }
  updateCompareBar();
  if (compareMode) {
    $('evidence')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    document.querySelectorAll('[data-original-id="E17"]').forEach((n) => n.classList.add('pulse'));
    setTimeout(() => document.querySelectorAll('.pulse').forEach((n) => n.classList.remove('pulse')), 2600);
  }
}

function updateCompareBar() {
  const bar = $('shared');
  if (!bar) return;
  const bothE17 = mounted.one === 'E17' && mounted.two === 'E17';
  if (project !== 'alpha' || (!compareMode && !bothE17)) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  bar.replaceChildren(
    h('div', { class: 'compare-inner' },
      h('strong', {}, '同源对照：卡一与卡二引用的是同一段 E17 原话'),
      h('p', {},
        '两张卡的证据槽各自挂载一份逐字原文（DOM 中为两个引用视图，文本与字节完全一致）；' +
        '跨卡核对同段原话所需操作：分别点击「打开卡一的 E17 引用」「打开卡二的 E17 引用」，' +
        '再用本对照条定位两侧锚点。条件限定必须为 ',
        h('code', {}, '只在首次使用时'), '。'),
      h('div', { class: 'compare-actions' },
        h('button', {
          type: 'button', class: 'btn btn-ghost', id: 'compare-locate-one',
          onclick: () => {
            $('evidence-one')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            document.querySelector('#evidence-one [data-original-id="E17"]')?.classList.add('pulse');
          },
        }, '定位卡一 E17 原文'),
        h('button', {
          type: 'button', class: 'btn btn-ghost', id: 'compare-locate-two',
          onclick: () => {
            $('evidence-two')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            document.querySelector('#evidence-two [data-original-id="E17"]')?.classList.add('pulse');
          },
        }, '定位卡二 E17 原文'))
    )
  );
}

/* ---------- 审阅记录 ---------- */
function renderAudit() {
  const ul = $('audit');
  ul.replaceChildren();
  const events = (state?.ledger || []).slice().sort((a, b) => a.seq - b.seq);
  if (!events.length) {
    ul.append(h('li', { class: 'audit-empty' }, '暂无审阅记录：打开来源、补齐条件并确认后，记录会出现在这里。'));
    return;
  }
  for (const ev of events) {
    const time = ev.ts ? ev.ts.replace('T', ' ').slice(0, 19) : '';
    ul.append(h('li', { class: `type-${ev.type}` },
      h('span', { class: 'audit-seq' }, `#${ev.seq}`),
      h('time', {}, time),
      h('span', { class: 'audit-label' }, ev.label || ev.type)));
  }
}

/* ---------- 事件委托（板内按钮全部走 data-action，重渲染后仍有效） ---------- */
$('board').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-action]');
  if (!btn || btn.disabled) return;
  switch (btn.dataset.action) {
    case 'open-citation':
      openCitation(btn.dataset.slot, btn.dataset.evidence);
      break;
    case 'attach-condition':
      attachCondition(btn.dataset.card);
      break;
    case 'confirm':
      confirmCard(btn.dataset.card);
      break;
    case 'check-evidence':
      checkEvidence(btn.dataset.evidence);
      break;
    case 'withdraw':
      withdrawE17();
      break;
    case 'toggle-compare':
      toggleCompare();
      break;
    default:
      break;
  }
});

$('board').addEventListener('change', (e) => {
  const cb = e.target.closest('[data-cond]');
  if (!cb) return;
  condAttached[cb.dataset.cond] = cb.checked;
  const card = state?.cards?.find((c) => c.id === cb.dataset.cond);
  const st = $(`cond-state-${cb.dataset.cond}`);
  if (st && card && card.status !== 'insufficient' && card.status !== 'confirmed') {
    if (cb.checked) {
      st.className = 'cond-state is-attached';
      st.textContent = `已附上原话条件「${card.conditionRequired}」，可确认。`;
    } else {
      st.className = 'cond-state is-missing';
      st.textContent = `已删掉原话条件：确认将被服务端退回（缺少与 ${card.evidenceId} 一致的完整条件）。`;
    }
  }
});

boot().catch((err) => {
  console.error('workbench boot failed', err);
  setDecision('工作台初始化异常：' + (err?.message || err), 'error');
  document.body.dataset.ready = 'error';
});
