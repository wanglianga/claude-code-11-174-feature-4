# 访谈工作台 · 带来源的结论复核（题 174-4 交付）

复核员在同一页核对两张研究结论卡——它们绑定同一段甲项目访谈 **E17**（原话含「只在首次使用时」），
另有独立反例 **E42**（「已有使用习惯的人没有查看设置」）。本仓库交付**带来源的结论复核工作台**：
每条结论卡按项目与单条来源授权读取原文、确认时强制「原许可有效 + 附上与原话逐字一致的条件」、
撤回 E17 后两张卡转为「来源不足」且所有入口都读不到 E17，E42 仍可复核，审阅记录全程保留；
乙项目与甲项目证据严格隔离。全部人物、项目、访谈内容均为本地虚构数据。

> 项目类型：**全栈**（Python 标准库服务端 + 原生 JS 前端页面，无构建步骤）。
> 按任务约束，全栈项目不强制 Swagger UI；本交付仍提供机器可读的 `dist/openapi.json`（OpenAPI 3.0.3）
> 与无外部依赖的接口说明页 `/docs.html`。

## 一、相对附件旧版修复了什么

附件复现包（原样留存于 `tests/original/`，对照脚本 `tests/repro-orig.mjs`）的旧页面有两个缺陷，
已用 Chromium 实测复现（数字见 [`实测记录.md`](./实测记录.md)）：

1. **首开卡一就把整批笔记挂进证据区 DOM（含隐藏节点）**：旧版首屏 `read('collection')` 后，
   把 10 条笔记（E17/E42/E61–E68）各建一个隐藏 `<pre>` 挂进 `#stash`，合计 **46 303 B（45.2 KiB）**；
   逐项打开两张 E17 引用与 E42 后，`#evidence` 内原文合计 **54 955 B（53.7 KiB）**，远超本题 13 KiB 口径。
   新工作台**首屏只拉状态/台账元数据**，不请求整批集合、不创建任何隐藏原文节点；
   每次点击引用才按「项目 + 单条来源」读取并挂载该来源原文。规定测量点（两张 E17 引用 + E42 全部打开、
   画面稳定）证据区 `[data-original-text]` 原文 UTF-8 合计 **8 650 B（8.45 KiB）≤ 13 KiB**
   （E17 全文 3 035 B × 两张卡各一份引用视图 + E42 全文 2 580 B；隐藏节点口径实测为 0 B）；
   即便按整个证据区 `textContent`（含来源元数据与对照条）计也仅 **10 418 B（10.17 KiB）**。
2. **撤回引用后仍能从另一张卡/隐藏节点读到原段**：旧版撤回只刷新卡片状态，不清空已挂载的
   `#evidence-one`/`#evidence-two` 与隐藏 `#stash`，撤回后再点卡二虽提示「当前无权查看 E17」，
   槽位里的原段仍在 DOM。新工作台撤回成功后**立即移除全部 E17 原文节点并把两个 E17 证据槽
   替换为来源不足锁定提示**；服务端对 `/api/evidence/E17` 与旧版兼容入口 `/materials/E17`
   一律返回 **404 且响应不含原文**，确认接口返回 **409**；刷新页面后状态与台账依旧。

配套的复核规则与留痕：

- 两张甲项目卡（`one` 卡一、`two` 卡二）都绑定 E17，**都**要求勾选/补齐完整原话条件
  `只在首次使用时`（服务端校验提交条件与卡片要求逐字相等、且该句确实出现在 E17 原文中）。
  卡一初始缺条件：先实际尝试确认「删掉条件」的卡一 → **HTTP 422 退回**并写入
  `confirm_rejected` 记录；点「补齐完整原话条件」后再确认 → **200**；卡二同样附条件后确认 → **200**。
- 「撤回 E17 许可」后：卡一、卡二徽章与汇总行均变为 **来源不足**；E17 的 UI 入口、新旧 API
  都不可读；**E42 面板与「核对 E42 反例」仍正常（200）**。
- 审阅台账（确认 / 退回 / 撤回 / 反例核对）**只追加**，落盘 `data/ledger.json`
  （可用 `LAB_DATA_DIR` 改目录）；撤回与刷新都不删除历史记录，页面「审阅记录」时间线持续可见。
- 项目隔离：乙项目冷开 `?project=beta` 是全新会话，读 E17/E42、旧版 `/materials/E17`
  与越权确认甲项目卡均 **403**，首屏 DOM 不含甲项目任何原句/控件；乙项目自有证据
  B-E01/B-E02 可正常打开与确认。

## 二、目录结构

```
lab.py                     样例服务端（Python 3 标准库）：会话/项目隔离/许可/条件校验/确认/撤回/台账/静态托管
dist/                      前端发布版（无构建步骤，直接编辑刷新）
  index.html               页面骨架
  styles.css               样式
  app.js                   工作台逻辑（按需单源挂载、条件门控、对照、撤回净化、台账渲染）
  workbench.json           项目/结论卡/来源元数据/乙项目证据/13 KiB 口径配置
  source-notes.json        甲项目 E17/E42/E61–E68 原文，逐字取自附件 dist/lab.json 的 notes
  openapi.json             OpenAPI 3.0.3 接口规范
  docs.html                无外部依赖的接口说明页（/docs.html）
tests/
  verify.mjs               本题 Chromium 全流程验收（53 项断言，生成 tests/results.json）
  repro-orig.mjs           对照脚本：运行附件原始版复现旧缺陷并测量旧 DOM 占用
  verify-output.txt        最近一次 verify.mjs 完整实际输出（53/53 通过）
  repro-output.txt         最近一次 repro-orig.mjs 完整实际输出
  results.json             验收机器结果（含各采样点字节数与操作记录，运行时生成）
  original/                附件原始复现包原样留存（lab.py + dist/，对照基线）
Dockerfile / docker-compose.yml / .dockerignore   一键容器启动
实测记录.md                 Chromium 实测过程与真实数据
```

## 三、本地启动

运行时使用容器内已预装的 Python 3.12（仅标准库，无需 `pip install`）：

```bash
# 在仓库根目录（含 lab.py 与 dist/）
/opt/python-3.12/bin/python3 lab.py dist
# 打印 http://127.0.0.1:<随机端口>，用 Chromium 打开该地址
```

固定端口 / 监听地址（与 Docker 一致）：

```bash
LAB_HOST=127.0.0.1 LAB_PORT=8000 /opt/python-3.12/bin/python3 lab.py dist
# → http://127.0.0.1:8000
```

环境变量：`LAB_HOST`（默认 `127.0.0.1`）、`LAB_PORT`（默认 `0` 随机端口）、
`LAB_DATA_DIR`（默认 `<仓库>/data`，审阅台账 `ledger.json` 落盘位置）。

## 四、Docker 一键启动（交付物）

```bash
docker compose up --build      # → http://localhost:8000
# 或：docker build -t interview-review-workbench . && docker run -p 8000:8000 interview-review-workbench
```

镜像基于 `python:3.12-slim`，只 `COPY lab.py` 与 `dist/`，启动命令与本地一致
（`python lab.py dist`，`LAB_HOST=0.0.0.0 LAB_PORT=8000`），内置 `HEALTHCHECK`，
compose 将 `./data` 挂载到 `/app/data` 持久化审阅台账。

> 本评测容器内**没有 Docker CLI / daemon**，因此未实际构建镜像；已用 Dockerfile 完全相同的
> 命令与环境变量（`LAB_HOST=0.0.0.0 LAB_PORT=8000 LAB_DATA_DIR=... python lab.py dist`）
> 本地直跑冒烟：`0.0.0.0:8000` 监听正常、首页/`app.js`/`docs.html`/`openapi.json` 均 200、
> 会话与「422→200→撤回 200→E17 404 / E42 200」全流程符合预期，健康检查命令返回 200。

## 五、测试账号 / 研究身份（界面项目选择器即账号）

研究身份采用本地虚构角色，无需密码；打开页面时按 `?project=` 或右上角「研究项目」选择器建立
服务端会话（HttpOnly `review_session` cookie，兼容附件旧版 `sample_project` cookie）。

| 入口 | 项目 | 复核员（虚构） | 可读证据 | 可执行操作 |
| --- | --- | --- | --- | --- |
| `/?project=alpha` 或选择器「甲项目」（默认） | 甲项目 | 沈知微 | **E17**（卡一/卡二共用）、**E42**（独立反例） | 打开引用、附条件、确认两张卡、核对 E42、撤回 E17 |
| `/?project=beta` 或选择器「乙项目」/右上「乙项目冷开 ↗」 | 乙项目 | 顾行舟 | 仅 B-E01、B-E02（乙项目自有） | 打开本项目证据、附条件确认乙卡；**不能读 E17/E42**（API 与 DOM 双重隔离） |

## 六、验证方式（本题，均为已实际执行）

依赖 Node 22 + Playwright（Chromium）。本环境 Playwright 1.65.1 为全局安装
（`/opt/node-22/lib/node_modules/playwright`，Chromium 159.0.8154.6 已在
`~/.cache/ms-playwright/chromium-1255`），脚本会自动回退到该全局路径；如在干净机器上：

```bash
npm i playwright@1.65.1 && npx playwright install chromium
```

```bash
# 1) 本题验收：Chromium 冷开全流程，53 项断言（含 13 KiB DOM 口径实测）
/opt/node-22/bin/node tests/verify.mjs
#    完整输出 → tests/verify-output.txt；机器结果 → tests/results.json

# 2) 对照复现：附件原始版的整批挂载与撤回泄漏缺陷
/opt/node-22/bin/node tests/repro-orig.mjs
#    完整输出 → tests/repro-output.txt
```

`verify.mjs` 每次用**全新临时 `LAB_DATA_DIR`** 启动独立服务、用全新 BrowserContext 冷开，
完整执行题面脚本：冷开甲项目 → 逐项打开两张 E17 引用与 E42（逐字比对附件原文、测量 DOM
UTF-8 字节含隐藏节点）→ 勾选再取消以模拟删掉条件并确认（断言 422/留痕/仍待复核）→
`#complete` 补完整条件确认卡一（200）→ 卡二附条件确认（200）→ 核对 E42 → 撤回 E17 →
两卡来源不足、E17 节点与完整原话签名从 DOM 消失、重开入口与新旧 API 均不可读（404/409）、
E42 仍可读、台账在撤回与刷新后保留 → 另起全新 Context 冷开乙项目验证 403 隔离与乙项目自有流程。

最近一次实际运行结果：**`53/53` 通过，退出码 0**；规定测量点 **8 650 B（8.45 KiB）≤ 13 KiB**。
逐项数据、采样表与对照复现数字见 [`实测记录.md`](./实测记录.md) 与 `tests/*-output.txt`。

## 七、本地开发

- 前端为 `dist/` 下的静态发布版（原生 JS + CSS，无打包步骤）：改 `dist/app.js`/`styles.css`
  后刷新浏览器即可；接口契约见 `dist/openapi.json` 与 `/docs.html`。
- 服务端 `lab.py` 仅用标准库；场景数据在 `dist/workbench.json`，甲项目原文语料在
  `dist/source-notes.json`（与附件 `fixture.zip` 内 `dist/lab.json` 的 `notes` 逐字一致）。
- 改完后重跑 `node tests/verify.mjs` 作为回归验收；脚本会自启服务、自管临时台账与浏览器。
- 不使用数据库/Redis；审阅台账为 JSON 文件，符合本题隔离样例规模。
