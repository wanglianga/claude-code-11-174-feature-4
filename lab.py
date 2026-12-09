#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""访谈工作台 · 带来源的结论复核 —— 样例环境服务端（仅 Python 标准库）。

入口与附件复现包保持一致：``python lab.py dist`` 会在 127.0.0.1 随机端口启动，
打印首行 URL；``LAB_HOST`` / ``LAB_PORT`` 可覆盖（Docker 内为 0.0.0.0:8000）。

与附件旧版 lab.py 的关键差异（本题修复）：
1. 证据按「项目 + 单条来源」授权读取，不再提供整批 notes 的 collection 导出，
   前端也不会在首屏把整批笔记挂进证据区（含隐藏节点）。
2. 两张甲项目结论卡（one/two）绑定同一段 E17；确认必须同时满足
   「E17 原许可有效（未撤回）」与「附上与原话一致的完整条件」，服务端逐卡校验。
3. 撤回 E17 后，E17 的单条读取与旧版兼容入口 /materials/E17 一律 404，
   两张卡派生为 source_insufficient；审阅台账（确认/退回/撤回/反例核对）持久保留。
4. 甲/乙项目严格隔离：乙项目会话读 E17/E42 等甲项目证据一律 403。
5. 审阅记录追加写入 data/ledger.json（LAB_DATA_DIR 可改），刷新/重启不丢。
"""

from http.cookies import SimpleCookie
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from secrets import token_urlsafe
from threading import Lock
from datetime import datetime, timezone
from urllib.parse import urlsplit
import json
import os
import sys


ROOT = Path(__file__).resolve().parent
WEB_ARG = sys.argv[1] if len(sys.argv) > 1 else 'dist'
WEB_ROOT = Path(WEB_ARG)
if not WEB_ROOT.is_absolute():
    WEB_ROOT = (Path.cwd() / WEB_ROOT).resolve()
DATA_DIR = Path(os.environ.get('LAB_DATA_DIR', str(ROOT / 'data')))
LEDGER_PATH = DATA_DIR / 'ledger.json'

CONFIG = json.loads((WEB_ROOT / 'workbench.json').read_text(encoding='utf-8'))
SOURCE_NOTES = json.loads((WEB_ROOT / 'source-notes.json').read_text(encoding='utf-8'))['notes']

PROJECTS = CONFIG['projects']
CARDS = CONFIG['cards']
CARDS_BY_ID = {c['id']: c for c in CARDS}
META = CONFIG['evidenceMeta']

# 可被接口读取的原文：甲项目取自附件同源 source-notes.json（逐字），乙项目取自配置。
EVIDENCE_TEXT = {}
for eid, meta in META.items():
    if eid in SOURCE_NOTES:
        EVIDENCE_TEXT[eid] = SOURCE_NOTES[eid]
    elif eid in CONFIG.get('evidenceText', {}):
        EVIDENCE_TEXT[eid] = CONFIG['evidenceText'][eid]
    else:
        EVIDENCE_TEXT[eid] = ''

# 旧版兼容槽位 -> 新卡片 id
LEGACY_SLOT = {'one': 'one', 'two': 'two'}


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


class Store:
    """线程安全的运行态 + 追加式审阅台账，落盘 JSON。"""

    def __init__(self):
        self.lock = Lock()
        self.sessions = {}          # token -> (project, reviewer)
        self.revoked = set()        # 已撤回许可的证据 id
        self.reviews = {}           # card_id -> 确认记录（含完整条件，仅服务端留存）
        self.checks = {}            # evidence_id -> 反例核对记录
        self.ledger = []            # 审阅事件（按 seq 递增）
        self.seq = 0
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        if LEDGER_PATH.exists():
            try:
                raw = json.loads(LEDGER_PATH.read_text(encoding='utf-8'))
                self.revoked = set(raw.get('revoked', []))
                self.reviews = raw.get('reviews', {})
                self.checks = raw.get('checks', {})
                self.ledger = raw.get('ledger', [])
                self.seq = int(raw.get('seq', len(self.ledger)))
            except (ValueError, KeyError, TypeError):
                # 台账损坏不阻塞启动，按空台账继续（下次变更会覆盖）。
                pass

    def _persist_locked(self):
        tmp = LEDGER_PATH.with_suffix('.json.tmp')
        payload = {
            'seq': self.seq,
            'revoked': sorted(self.revoked),
            'reviews': self.reviews,
            'checks': self.checks,
            'ledger': self.ledger,
        }
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(tmp, LEDGER_PATH)

    def add_event_locked(self, kind, project, **fields):
        self.seq += 1
        event = {
            'seq': self.seq,
            'ts': now_iso(),
            'type': kind,
            'project': project,
        }
        event.update(fields)
        self.ledger.append(event)
        self._persist_locked()
        return event


STORE = Store()


def card_status(card):
    if card['evidenceId'] in STORE.revoked:
        return 'insufficient'
    if card['id'] in STORE.reviews:
        return 'confirmed'
    return 'pending'


def public_review(card_id):
    rec = STORE.reviews.get(card_id)
    if not rec:
        return None
    card = CARDS_BY_ID[card_id]
    return {
        'cardId': card_id,
        'slotLabel': card['slotLabel'],
        'reviewer': rec.get('reviewer'),
        'ts': rec.get('ts'),
        'conditionCode': rec.get('conditionCode'),
        'conditionLabel': card.get('conditionLabel'),
        'licenseAtConfirm': rec.get('licenseAtConfirm', 'valid'),
    }


def state_payload(project, reviewer):
    cards = []
    for card in CARDS:
        if card['project'] != project:
            continue
        item = {k: card[k] for k in (
            'id', 'project', 'slotLabel', 'title', 'conclusion',
            'evidenceId', 'conditionCode', 'conditionRequired', 'conditionLabel',
            'initialConditionAttached')}
        item['status'] = card_status(card)
        item['review'] = public_review(card['id'])
        cards.append(item)

    evidence = []
    for eid, meta in META.items():
        if meta['project'] != project:
            continue
        text = EVIDENCE_TEXT.get(eid, '')
        evidence.append({
            'id': eid,
            'project': project,
            'kind': meta.get('kind', 'interview'),
            'title': meta['title'],
            'speaker': meta['speaker'],
            'source': meta['source'],
            'licenseScope': meta['licenseScope'],
            'anchor': meta['anchor'],
            'role': meta.get('role', 'primary'),
            'license': 'revoked' if eid in STORE.revoked else 'valid',
            'quoteUtf8Bytes': len(text.encode('utf-8')),
        })

    ledger = [e for e in STORE.ledger if e.get('project') == project]
    checks = {eid: STORE.checks[eid] for eid, m in META.items()
              if m['project'] == project and eid in STORE.checks}

    return {
        'project': project,
        'projectName': PROJECTS[project]['name'],
        'reviewer': reviewer,
        'identity': PROJECTS[project]['identity'],
        'cards': cards,
        'evidence': evidence,
        'ledger': ledger,
        'checks': checks,
        'withdrawn': {'E17': 'E17' in STORE.revoked},
        'limits': CONFIG.get('limits', {}),
    }


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args):
        super().__init__(*args, directory=str(WEB_ROOT))

    # ---- 基础工具 ---------------------------------------------------------
    def log_message(self, *args):
        pass

    def reply_json(self, status, payload, cookies=None):
        body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(body)))
        for cookie in cookies or []:
            self.send_header('Set-Cookie', cookie)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def read_json_body(self):
        length = int(self.headers.get('Content-Length', 0) or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode('utf-8'))
            return data if isinstance(data, dict) else {}
        except (ValueError, UnicodeDecodeError):
            return None

    def current_identity(self):
        """返回 (project, reviewer)；优先 HttpOnly 会话，兼容附件 sample_project cookie。"""
        cookie = SimpleCookie(self.headers.get('Cookie', ''))
        token = cookie.get('review_session')
        if token and token.value in STORE.sessions:
            return STORE.sessions[token.value]
        legacy = cookie.get('sample_project')
        if legacy and legacy.value in PROJECTS:
            proj = legacy.value
            return proj, PROJECTS[proj]['reviewer'] + '（旧版 cookie 身份）'
        return None

    def send_state(self, project, reviewer, status=200, cookies=None):
        self.reply_json(status, state_payload(project, reviewer), cookies=cookies)

    # ---- 路由 -------------------------------------------------------------
    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith('/api/'):
            self.route_api_get(path)
            return
        if path.startswith('/materials/'):
            self.route_legacy_get(path)
            return
        super().do_GET()

    def do_POST(self):
        path = urlsplit(self.path).path
        if path.startswith('/api/'):
            self.route_api_post(path)
            return
        if path.startswith('/materials/'):
            self.route_legacy_post(path)
            return
        self.reply_json(404, {'error': 'not_found'})

    def do_HEAD(self):
        path = urlsplit(self.path).path
        if path.startswith('/api/') or path.startswith('/materials/'):
            self.reply_json(405, {'error': 'method_not_allowed'})
            return
        super().do_HEAD()

    # ---- 新 API -----------------------------------------------------------
    def route_api_get(self, path):
        ident = self.current_identity()
        if ident is None:
            self.reply_json(401, {'error': 'no_session', 'message': '请先选择项目身份'})
            return
        project, reviewer = ident

        if path == '/api/state':
            self.send_state(project, reviewer)
            return

        if path.startswith('/api/evidence/'):
            eid = path.removeprefix('/api/evidence/').strip('/')
            self.get_evidence(eid, project)
            return

        self.reply_json(404, {'error': 'not_found'})

    def route_api_post(self, path):
        if path == '/api/session':
            body = self.read_json_body()
            if body is None:
                self.reply_json(400, {'error': 'bad_json'})
                return
            project = body.get('project', 'alpha')
            if project not in PROJECTS:
                self.reply_json(400, {'error': 'unknown_project'})
                return
            with STORE.lock:
                token = token_urlsafe(24)
                STORE.sessions[token] = (project, PROJECTS[project]['reviewer'])
            cookie = f'review_session={token}; Path=/; HttpOnly; SameSite=Lax'
            legacy_cookie = f'sample_project={project}; Path=/; SameSite=Lax'
            self.send_state(project, PROJECTS[project]['reviewer'],
                            cookies=[cookie, legacy_cookie])
            return

        ident = self.current_identity()
        if ident is None:
            self.reply_json(401, {'error': 'no_session'})
            return
        project, reviewer = ident

        if path == '/api/withdraw':
            self.do_withdraw(project, reviewer)
            return

        if path.startswith('/api/cards/') and path.endswith('/confirm'):
            card_id = path.removeprefix('/api/cards/').removesuffix('/confirm').strip('/')
            body = self.read_json_body()
            if body is None:
                self.reply_json(400, {'error': 'bad_json'})
                return
            self.do_confirm(card_id, body, project, reviewer)
            return

        if path.startswith('/api/evidence/') and path.endswith('/check'):
            eid = path.removeprefix('/api/evidence/').removesuffix('/check').strip('/')
            self.do_check(eid, project, reviewer)
            return

        self.reply_json(404, {'error': 'not_found'})

    def get_evidence(self, eid, project):
        meta = META.get(eid)
        if meta is None or meta['project'] != project:
            # 项目隔离：乙项目不得读甲项目 E17/E42，反之亦然；不存在的 id 同样 403。
            self.reply_json(403, {'error': 'project_forbidden',
                                  'message': f'当前项目无权读取证据 {eid}'})
            return
        with STORE.lock:
            revoked = eid in STORE.revoked
        if revoked:
            # 与附件旧服务一致：撤回后的 E17 单条读取返回 404，且不含原文。
            self.reply_json(404, {'error': 'source_unavailable',
                                  'evidenceId': eid,
                                  'reason': 'license_withdrawn',
                                  'message': f'证据 {eid} 的许可已撤回，原文不再提供'})
            return
        text = EVIDENCE_TEXT.get(eid, '')
        self.reply_json(200, {
            'id': eid,
            'project': project,
            'kind': meta.get('kind', 'interview'),
            'title': meta['title'],
            'speaker': meta['speaker'],
            'source': meta['source'],
            'license': 'valid',
            'licenseScope': meta['licenseScope'],
            'anchor': meta['anchor'],
            'quote': text,
            'quoteUtf8Bytes': len(text.encode('utf-8')),
        })

    def do_confirm(self, card_id, body, project, reviewer):
        card = CARDS_BY_ID.get(card_id)
        if card is None or card['project'] != project:
            self.reply_json(403, {'error': 'card_not_in_project',
                                  'message': '结论卡不属于当前项目'})
            return
        eid = card['evidenceId']
        with STORE.lock:
            if eid in STORE.revoked:
                STORE.add_event_locked(
                    'confirm_rejected', project, cardId=card_id, evidenceId=eid,
                    reason='source_revoked',
                    label=f"{card['slotLabel']} · 确认退回：来源 {eid} 许可已撤回，转为来源不足")
                self.send_state(project, reviewer, status=409)
                return

            attached = bool(body.get('conditionAttached'))
            if 'qualified' in body:  # 兼容旧版 {qualified: true}
                attached = attached or body.get('qualified') is True
            condition = body.get('condition')
            required = card['conditionRequired']
            source_text = EVIDENCE_TEXT.get(eid, '')
            condition_ok = (
                attached
                and isinstance(condition, str)
                and condition.strip() == required
                and required in source_text
            )
            if not condition_ok:
                STORE.add_event_locked(
                    'confirm_rejected', project, cardId=card_id, evidenceId=eid,
                    reason='condition_missing',
                    submittedCondition=condition if isinstance(condition, str) else None,
                    label=(f"{card['slotLabel']} · 确认退回：缺少与 {eid} 原话一致的"
                           f"完整条件（{card['conditionLabel']}），不能确认"))
                self.send_state(project, reviewer, status=422)
                return

            STORE.reviews[card_id] = {
                'cardId': card_id,
                'reviewer': reviewer,
                'ts': now_iso(),
                'conditionCode': card['conditionCode'],
                'conditionPhrase': required,
                'licenseAtConfirm': 'valid',
            }
            STORE.add_event_locked(
                'card_confirmed', project, cardId=card_id, evidenceId=eid,
                conditionCode=card['conditionCode'],
                label=(f"{card['slotLabel']} · 已确认复核：来源 {eid} 许可有效，"
                       f"原话条件（{card['conditionLabel']}）已附上并与原文一致"))
            self.send_state(project, reviewer, status=200)

    def do_withdraw(self, project, reviewer):
        # 本题撤回动作针对甲项目 E17（两张卡共用来源）。
        if project != 'alpha':
            self.reply_json(403, {'error': 'project_forbidden',
                                   'message': '仅甲项目复核员可撤回 E17 许可'})
            return
        with STORE.lock:
            already = 'E17' in STORE.revoked
            STORE.revoked.add('E17')
            if not already:
                STORE.add_event_locked(
                    'withdraw', project, evidenceId='E17',
                    label='撤回 E17 引用许可：卡一、卡二均转为来源不足，E17 原文停止提供；E42 不受影响')
            self.send_state(project, reviewer, status=200)

    def do_check(self, eid, project, reviewer):
        meta = META.get(eid)
        if meta is None or meta['project'] != project:
            self.reply_json(403, {'error': 'project_forbidden'})
            return
        with STORE.lock:
            if eid in STORE.revoked:
                self.reply_json(404, {'error': 'source_unavailable'})
                return
            STORE.checks[eid] = {'reviewer': reviewer, 'ts': now_iso()}
            STORE.add_event_locked(
                'counterexample_checked', project, evidenceId=eid,
                label=f'{eid} · 反例/来源已核对（许可有效，可继续复核）')
            self.send_state(project, reviewer, status=200)

    # ---- 附件旧版兼容入口（/materials/*，同样受项目与撤回约束） -------------
    def route_legacy_get(self, path):
        name = path.removeprefix('/materials/').strip('/')
        ident = self.current_identity()
        if ident is None:
            self.reply_json(403, {})
            return
        project, _ = ident
        # 附件旧服务只允许 alpha 会话访问 /materials。
        if project != 'alpha':
            self.reply_json(403, {})
            return
        with STORE.lock:
            if name == 'state':
                result = {
                    'withdrawn': 'E17' in STORE.revoked,
                    'approved': [cid for cid in ('one', 'two') if cid in STORE.reviews],
                }
            elif name == 'collection':
                # 新工作台不再提供整批笔记集合；避免任何客户端批量挂载原文。
                result = None
            elif name in ('E17', 'E42'):
                if name == 'E17' and 'E17' in STORE.revoked:
                    result = None
                else:
                    result = {name: EVIDENCE_TEXT.get(name, '')}
            else:
                result = None
        self.reply_json(404 if result is None else 200, result or {})

    def route_legacy_post(self, path):
        ident = self.current_identity()
        if ident is None:
            self.reply_json(403, {})
            return
        project, reviewer = ident
        if project != 'alpha':
            self.reply_json(403, {})
            return
        if path == '/materials/withdraw':
            self.do_withdraw(project, reviewer)
            return
        if path != '/materials/confirm':
            self.reply_json(404, {})
            return
        try:
            submission = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
            slot = submission['card']
        except (ValueError, KeyError, TypeError):
            self.reply_json(400, {})
            return
        card_id = LEGACY_SLOT.get(slot)
        if card_id is None:
            self.reply_json(422, {})
            return
        # 旧客户端只带 qualified；映射为“已附上该卡完整原话条件”，仍走统一校验。
        body = {
            'conditionAttached': submission.get('qualified') is True,
            'condition': CARDS_BY_ID[card_id]['conditionRequired']
            if submission.get('qualified') is True else '',
        }
        self.do_confirm(card_id, body, project, reviewer)


def main():
    host = os.environ.get('LAB_HOST', '127.0.0.1')
    port = int(os.environ.get('LAB_PORT', '0') or 0)
    server = ThreadingHTTPServer((host, port), Handler)
    actual_port = server.server_address[1]
    print(f'http://127.0.0.1:{actual_port}', flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()


if __name__ == '__main__':
    main()
