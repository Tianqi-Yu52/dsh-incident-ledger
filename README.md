# dsh-incident-ledger

多地区生产问题排查台账的 DSH 插件。把每个生产问题记成一个有编号的案件（如 `HK-20261105-01`），跟踪「排查状态 × 处置状态 × 遗留项」，自动生成单案报告与全局看板，并提供侧边栏整页界面。

**当前版本：0.3.0** · [更新日志](CHANGELOG.md) · [发版流程](RELEASING.md)

## 它解决什么问题

排查生产问题时，往往是「上一个还没结论，下一个又来了」。聊到第三个问题，你已经记不清：之前查过哪些、哪些根因已经定位、哪些修复动作还没做。本插件把这些变成结构化的持久数据：

- 一个案子一条记录，有状态、有证据、有结论、有遗留动作；
- 换话题前必须先留「检查点」再切走，不会丢线索；
- 遗留动作没做完，不允许结案；
- 单案 `report.md` 与全局 `INDEX.md` 自动重写，随时可看。

## 安装

```bash
# 方式一（推荐）：npm
dsh plugin --profile web add dsh-incident-ledger

# 方式二：直连 GitHub（npm 不可用时）
dsh plugin --profile web add git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git
```

桌面端（DSH Desktop）：设置 → 插件市场 → 搜索 `dsh-incident-ledger` 安装（市场索引刷新后可见）；桌面 profile 由 Electron 独占管理，CLI `dsh plugin` 会被拒绝，只能用界面或按下文「开发」一节的本地 link 方式手动挂载。

安装后重启 DSH（客户端半边在启动时打包）。侧边栏出现「排查台账」。

同时建议把随仓库分发的技能装进本机，让 agent 知道何时使用台账（见「技能」一节）。

## 升级

界面顶部版本徽标 → 点击检查更新，有新版本时横幅会给出升级命令。

```bash
# npm 装的
dsh plugin --profile web add dsh-incident-ledger          # 重装即升级到 latest
# GitHub 装的
dsh plugin --profile web add git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git
```

升级**不需要迁移数据**：台账是纯文件事件流（`~/.dsh/storages/incident-ledger/`），版本号只影响代码。事件里带 schema 版本，若台账数据的格式比当前代码新，引擎会明确警告「请升级插件」而不是静默错读。

桌面端：设置 → 插件市场 → 已安装 → 更新。

## 组成

| 部分 | 文件 | 作用 |
| --- | --- | --- |
| 宿主（Node） | `lib/index.js` | agent 工具 `incident_ledger`；绑定案件时注入上下文；HTTP 路由 `/api/incident-ledger/{dump,exec,env-secret,fs,file-read,report,version,open-url}` |
| 客户端（Web） | `lib/client.js` | 侧边栏「排查台账」整页：看板/列表/详情、地区档案、文档与证据查看器、版本与更新检查 |
| 台账引擎（Python） | `cli/ledger.py`、`cli/envreg.py` | 事件溯源的存储层 + 全部 CLI 子命令（纯标准库，无依赖） |
| 技能 | `skill/SKILL.md` | 告诉 agent 什么时候开案、记录、切换、结案 |

宿主按 `INCIDENT_LEDGER_PY` 环境变量 → 插件自带 `cli/ledger.py` → `~/.dsh/skills/maas-incident-ledger/ledger.py` 的顺序找引擎，所以本插件**自带引擎**，不依赖预先存在技能目录。

## 环境要求

- DSH `>= 0.2.0-rc.2`
- Python 3.9+（用系统 `/usr/bin/python3`；可用 `INCIDENT_LEDGER_PYTHON` 覆盖）
- macOS / Linux（「在 Finder 中显示」用 `open -R`，Linux 走 `xdg-open`）

## 功能

**案件**

- 开案即查重：同一地区出现相似标题/症状时返回退出码 3，先确认是否同一问题。
- 双轴状态：排查（`new` → `investigating` → `root_caused` / `inconclusive`）、处置（`unresolved` → `fix_planned` → `fix_applied` → `verified` → `closed` / `mitigated` / `wont_fix` / `duplicate`）。
- 遗留动作（Actions）：必须全部完成或明确放弃才能结案。
- 记录种类：证据（带来源）、发现、结论（含根因）、假设、已排除假设（含原因）、备注、检查点；大段日志自动脱敏后落 `evidence/`。
- 绑定会话：每个会话记着自己的案子；切走前必须留检查点。
- 报告：单案 `report.md` + 全局 `reports/INDEX.md`，随变更自动重写。

**文档与证据**

- 一案可挂多份文档（报告、截图、SQL、导出文件…），显示类型、大小、修改时间与缺失标记。
- 三种打开方式：在 DSH 内查看（Markdown 渲染 / 图片预览 / 文本预览 / 二进制元信息）、用系统默认应用打开、在 Finder 中显示。

**地区档案**

- 按地区登记主机：角色（后端/nginx/PG/Redis/跳板机…）、公网与私网 IP、账号、密码、SSH 端口、是否需要 sudo、备注。
- 端口级信息：端口号、协议、用途、独立凭据（例如 Redis 数据端口有密码、哨兵没有）。
- 默认全部打码；查看明文需显式操作，并写入审计事件。密码可用 `--password-stdin` 走管道，避免进入 argv / `ps`。
- 核实时间：超 30 天未核实的地区会被标记，提醒重新确认拓扑。

**版本与更新**

- 界面顶部显示当前版本徽标，点击即检查更新。
- 检查**并行**问 5 个源并取其中最高的版本号：npm registry → GitHub API 标签 → jsDelivr 元数据 → jsDelivr 分支文件 → raw.githubusercontent（单源 8 秒超时）。各源都可能滞后（npm 靠人工 publish、jsDelivr 分支缓存约 12h、raw 在国内直连不可达、GitHub API 未认证限流 60/h），取最大值才不会误报「已是最新」。
- 版本按语义化版本比较（预发布视为更低），有新版本时给出升级命令与仓库/更新日志链接；离线会明确报出每个源的失败原因，不影响台账使用。
- 只做告知，不会自动修改你的 profile。

## 使用

界面里：左侧导航「排查台账」→ 上方切换「案件 / 地区档案」；案件列表可选看板或列表，右侧详情页可推进状态、勾选遗留项、挂文档、留检查点。

命令行或让 agent 用工具：

```bash
L="python3 cli/ledger.py"                    # 或 ~/.dsh/skills/maas-incident-ledger/ledger.py

$L version                                   # 引擎版本 / 数据 schema / 台账目录
$L open --region HK --title "某接口 502" --symptom "..." --severity S1 --category upstream
$L log evidence "nginx 502 集中在 backend-06" --source "awk 聚合 access_custom.log"
$L log conclusion "上游连接池耗尽" --root-cause "http client max-connections=400"
$L action add --title "调大上游连接池"
$L status --investigation root_caused --resolution fix_planned
$L list --stale                              # 停滞 ≥7 天的案件
$L current --prompt                          # 本会话绑定 + 下一步检查点
```

数据默认存 `~/.dsh/storages/incident-ledger`（可用 `LEDGER_HOME` 覆盖），格式是 append-only 事件流，永远不会因为插件升级而丢历史。

## 技能

把技能装进本机，agent 才会在你问「之前查过哪些」「这问题进展如何」时主动查台账：

```bash
mkdir -p ~/.dsh/skills/maas-incident-ledger
cp skill/SKILL.md cli/ledger.py cli/envreg.py ~/.dsh/skills/maas-incident-ledger/
chmod +x ~/.dsh/skills/maas-incident-ledger/ledger.py
```

## 开发

```bash
git clone https://github.com/Tianqi-Yu52/dsh-incident-ledger.git
cd dsh-incident-ledger

npm run check        # node --check 两个半边
npm run smoke        # 夹具 + 客户端渲染回归 + 宿主路由回归（全量）

./scripts/sync-cli.sh --to-skills    # 仓库 cli/ + skill/ → 本机技能目录
```

本地挂载到桌面端 profile（CLI 无法改 desktop profile，需手改）：

```bash
ln -s "$PWD" ~/.dsh/profiles/desktop/node_modules/dsh-incident-ledger
# 并在 ~/.dsh/profiles/desktop/package.json 的 dependencies 里加：
#   "dsh-incident-ledger": "link:/绝对路径/dsh-incident-ledger"
# 以及 dsh.profile.bundles 里追加 "dsh-incident-ledger"
```

改完代码必须重启 DSH 桌面端（客户端半边在启动时打包，没有热更新）。发版步骤见 [RELEASING.md](RELEASING.md)。

## 目录结构

```
lib/index.js        宿主：工具 + 注入 + 路由
lib/client.js       客户端：整页界面
cli/ledger.py       台账引擎（CLI，唯一事实源）
cli/envreg.py       地区档案引擎
skill/SKILL.md      agent 技能
scripts/sync-cli.sh 仓库 ↔ 本机技能目录同步
smoke.cjs           客户端回归
smoke-host.cjs      宿主回归
```

## 许可证

[MIT](LICENSE)
