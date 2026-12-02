# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。版本号写在 `package.json` 的 `version` 字段，发布时打同名 Git tag（`v0.3.0`）。

分类约定：**新增** / **变更** / **修复** / **安全** / **不兼容**。

## [0.3.1] - 2026-12-02

### 新增
- **发布到 npm**：包名 `dsh-incident-ledger`，`scripts/publish-npm.sh` 一键完成「认证自检 → 自测 → 打包预演 → publish → 线上校验」，token 走侧车文件（默认 `~/.npmrc-npmjs`）不进命令行。
- 安装/升级命令改为 npm 优先：`dsh plugin --profile web add dsh-incident-ledger`；GitHub 直连作为兜底。

### 变更
- **更新检查改为并行 5 源取最大值**（npm registry / GitHub API tags / jsDelivr 元数据 / jsDelivr 分支文件 / raw.githubusercontent）。原来的「串行取第一个成功」有两个死角：某源滞后会误报「已是最新」，某源慢会把检查拖到 8 秒以上。现在单源故障不影响结论，响应里还带 `sources[]` 逐源明细供排查。
- 升级横幅同时给出 npm 与 git 两条命令，并显示本次版本号来自哪个源。

### 修复
- `package.json` 的 `files` 改为显式白名单：此前 `lib/` 目录会把本地 `*.bak.*` 备份一起打进包里（346.8 kB → 214.8 kB），`cordis.patch.yml` 也确认随包分发。

## [0.3.0] — 2026-12-02

### 新增

- **版本号与更新检查**：界面顶部显示当前版本徽标，点击即检查更新；有新版本时横幅给出升级命令、更新日志与仓库链接。版本比较按语义化版本（预发布视为更低），只告知不自动改 profile。宿主新增 `/api/incident-ledger/version` 路由：多源降级（GitHub API tags → jsDelivr 元数据 API → jsDelivr 分支文件 → raw.githubusercontent），单源 8 秒超时，成功结果缓存 10 分钟、失败不缓存，离线时明确报出每个源的失败原因。
- **仓库自包含**：CLI 与技能随仓库分发——`cli/ledger.py`、`cli/envreg.py`（台账引擎）与 `skill/SKILL.md`（agent 技能），别人安装后不再依赖本机 `~/.dsh/skills` 的私有副本。宿主按 `INCIDENT_LEDGER_PY` → `cli/ledger.py` → `~/.dsh/skills/...` 顺序查找引擎。
- **数据 schema 版本自检**：事件流写入 `v` 字段，读取时若发现事件版本高于本引擎支持的 `SCHEMA_VERSION`，会明确提示升级而不是静默错读；`dump` 输出 `schema_version`。
- `ledger.py version` 子命令：打印引擎版本、数据 schema 版本与台账目录。
- `scripts/sync-cli.sh`：把仓库里的 `cli/` 与 `skill/` 同步到 `~/.dsh/skills/maas-incident-ledger/`（本机开发时保持一份事实源）。
- 仓库补 `LICENSE`（MIT）、`.gitignore`、`CHANGELOG.md`、`RELEASING.md`。

### 变更

- `package.json` 补齐 `repository`、`homepage`、`bugs`、`keywords`、`files`、`engines`、`scripts`，`license` 改为实际声明的 MIT。
- 版本号从 0.2.2 升至 0.3.0（新增用户可见功能）。

## [0.2.2] — 2026-11-26

### 新增

- 地区档案的明文凭据查看会写入审计事件（`env show --secrets`，含 `--json` / `--host` 两种用法）。

### 变更

- `/file-read` 改为分块读取：二进制嗅探只读前 8 KB，文本预览上限 2 MB，不再把整文件读进内存。
- `case.json` 快照按 mtime 复用，避免每次读案件都重放事件流。

### 修复

- `/fs` 与 `/file-read` 现在支持 `~/` 开头路径（此前因 `path.isAbsolute` 判定被拒）。
- `doc rm` 可以删除历史遗留的交付物路径，且折叠时会同步从 `deliverables` 移除。

## [0.2.1] — 2026-11-26

### 修复

- 修复点击「查看」按钮报「读取失败」：宿主响应已解包 `value`，客户端仍在判断 `r.ok`。

### 安全

- Markdown 内联链接只允许 `http:` / `https:` / `mailto:`，阻断 `javascript:` 注入。

## [0.2.0] — 2026-11-26

### 新增

- 一案多文档：文档区显示类型、标题、完整路径、大小、修改时间、缺失标记，支持「打开」「在 Finder 中显示」「移除」，可从 Finder 拖拽挂载。
- 台账内文件查看器：Markdown 渲染、图片预览、文本预览、二进制元信息（大小/时间）。
- `doc add|rm` 子命令；宿主新增 `/fs`（打开 / Finder 定位）与 `/file-read`（读取预览）路由。

## [0.1.0] — 2026-11-05

### 新增

- 首个可用版本：案件台账（开案查重、绑定、切走必须留检查点）。
- 「排查状态 × 处置状态」双轴跟踪，遗留项（动作）未完成时禁止结案。
- 证据 / 发现 / 结论 / 已排除假设 / 检查点记录，大输出自动脱敏落 `evidence/`。
- 单案报告自动生成 + 全局 `INDEX.md` 看板。
- 地区与服务器档案：主机角色、公网/私网 IP、账号、密码、端口用途，默认打码、明文需显式请求并留审计。
- 整页界面：看板/列表/详情、左右分栏可拖拽调宽、表格列宽可调、显式滚动条。
