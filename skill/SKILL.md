---
name: maas-incident-ledger
description: >-
  多地区生产排查台账（P0）：把每个生产问题记成有编号的案件（HK-20261105-01），
  跟踪"排查状态 + 处置状态 + 遗留项"，记录证据/结论/已排除假设，自动生成单案报告与总览看板。
  任何生产排查（港区/美区/上海/北京/云袭）开始前、换话题时、问"之前查过哪些/还有哪些没解决/
  某问题进展"时加载；与 maas-log-investigation（怎么查）配合使用（本技能管"查过什么、还剩什么"）。
---

# 排查台账（maas-incident-ledger）

**优先用插件工具 `incident_ledger`**（DSH 插件 dsh-incident-ledger 已装时可见）：`incident_ledger({args:["list"]})` 等价于 `L list`，**自动按本会话绑定案件**（不同会话互不干扰），长文本用 `stdin` 参数 + args 里加 `--stdin`。插件还会在每轮开头把本会话的绑定案件与其他未结案件注入上下文；用户可在 DSH 左侧导航栏「排查台账」整页查看/勾选/改状态/阅读报告与文档。
没有该工具时退回 CLI：`python3 ~/.dsh/skills/maas-incident-ledger/ledger.py <cmd>`（下文简写 `L`，纯标准库，任意 python3）
数据：`~/.dsh/storages/incident-ledger/`
- `cases/<ID>/events.jsonl` 唯一事实源（append-only）；`case.json` 快照；`report.md` 自动报告（勿手改）；`evidence/` 大输出
- `reports/INDEX.md` 全局看板；`ledger.sqlite` 索引（`L rebuild` 可重建）
- 设计文档：`/Users/yutianqi/Desktop/Code/MaaS/docs/dsh-incident-ledger-design.md`（P1 插件沿用同一份数据，不迁移）

编号：`<地区>-<开案日期YYYYMMDD>-<当日该地区序号>`；地区 `HK/US/SH/BJ/YX/MULTI`。

## 0. 铁律（agent 必须遵守）

1. **会话开场**先跑 `L current --prompt`，把输出当作"当前在查什么、还剩什么"。用户问"之前查过哪些/还有哪些没解决"→ `L list`（未结）/ `L list --all` / `L list --stale`。
2. **开始排查一个生产问题前**，必须已绑定案件：
   - 新问题 → `L open ...`（会自动查重；退出码 3 = 疑似历史案件，把候选给用户看，确认后再 `--force` 新开或沿用旧案）
   - 继续旧问题 → `L switch <ID> --checkpoint "..."`
3. **换话题检测**：用户消息里出现与当前案件无关的新 task_id / account_id / 地区 / 报错串 → 先问一句"这是新问题吗？"，再 open/switch。**不要在旧案件里混记新问题。**
4. **切走前留检查点**（CLI 强制）：`--checkpoint "已确认X；下一步Y"`，保证以后能捡起来。
5. **边查边记**，不要等最后：每个关键证据 `L log evidence`（必须 `--source`），排除一个方向 `L log rejected --reason`，形成判断 `L log conclusion --root-cause`。
6. 修复建议/遗留事项一律 `L action add`，不要只写在回复正文里。**遗留项未结清不能关闭案件**（CLI 强制）。
7. 状态推进要与事实一致：只给建议 = `fix_planned`；用户说已改 = `fix_applied`；有复核证据 = `verified`；全部遗留项完成才 `closed`。止血未除根 = `mitigated`。
8. 一案一会话是**推荐**不是强制：建议用户新问题开新会话；用户坚持在同一会话也行，靠 switch+checkpoint 不丢。
9. 回复用户时带上案件号（如"已记入 HK-20261105-01 E03"），每轮结束前若有新进展先写入台账。
10. 证据入库自动脱敏（sshpass -p / PGPASSWORD / redis -a / URL 密码 / ak_ / sk- / Bearer），但仍**不要**主动把密码写进 text。
11. **参数里不要出现裸英文双引号**：工具参数是 JSON，文本里的 `"` 必须转义成 `\"`，否则整个调用在进入插件前就被 JSON 解析器拒绝（报 `Expected ',' or ']' after array element`），台账**什么都没写**。证据里要贴 JSON 片段（Redis 键、curl body、SQL）时：
    - 改成中文引号 `「」` 或单引号 `'{"-MK":101}'` → `'-MK':101`
    - 或把原始输出走 `--stdin`（工具 `stdin` 字段）/ `--file <路径>`，正文只留一句摘要
    - 命中一次这种报错不要反复重试同一串文本，改写引号后重发即可

## 1. 命令速查

```bash
L=~/.dsh/skills/maas-incident-ledger/ledger.py

# 开案（默认绑定为当前；--signature 写报错原文用于查重；可多次）
python3 $L open --region HK --title "账号X claude-opus-5 返回 400" \
  --symptom "..." --severity S2 --category routing \
  --account 1547686017232932864 --model claude-opus-5 --task <taskId> \
  --signature "Product details is null" --tags 熔断

# 记录（不带 --id 则写当前绑定案件）
python3 $L log evidence "102 个卡死键 openUntil 已过期仍 OPEN" --source "redis 192.168.8.190 vr:capacity:breaker:v1:*"
some_cmd | python3 $L log evidence "nginx 10:22 分钟聚合" --source "nginx-01 /var/log/nginx/access_custom.log" --stdin
python3 $L log evidence "全量输出" --source "backend-06 java-apps2 maas.log" --file /tmp/out.txt   # 落 evidence/
python3 $L log hypothesis "怀疑连接池耗尽"
python3 $L log rejected "鉴权失败" --reason "同 key 其他请求 200；Hikari 超时 30000ms 先于 401"
python3 $L log finding "attempt_chain=[] 说明执行阶段被剔除"
python3 $L log conclusion "TL;DR ..." --root-cause "CapacityCircuitBreaker.getState() 不查 openUntil"
python3 $L log note "..."

# 状态（两条轴）
python3 $L status --investigation root_caused --resolution fix_planned
#   investigation: new | investigating | root_caused | inconclusive
#   resolution:    unresolved | fix_planned | fix_applied | verified | closed | mitigated | wont_fix | duplicate(--dup-of ID)

# 遗留项
python3 $L action add --title "8 台 admin 改 dc=24–31" --owner 运维
python3 $L action set --aid A2 --status done        # todo|doing|blocked|done|dropped，可 --blocked-by/--note/--owner

# 其他字段/时间线/交付物
python3 $L update --event "18:12 用户重启 backend-05/java-apps2" --at "2026-09-26 18:12"
python3 $L update --deliverable "~/Desktop/maas-2.0-prd/Deliverables/xxx.md" --model glm-5.3 --signature "..."
python3 $L link --to HK-20261025-01 --rel recurrence  # related|recurrence|duplicate_of|caused_by

# 文档（案件可挂多份，带类别/标题；界面里可打开 / Finder 定位）
python3 $L doc add <ID> --path "~/Desktop/maas-2.0-prd/Deliverables/xxx.md" --title 对外报告 --kind report
python3 $L doc add <ID> --path ~/Downloads/洪峰截图.png --kind screenshot
python3 $L doc rm <ID> --path <文件>                  # 只移除台账记录，不删文件
# kind: report|evidence|screenshot|sql|doc|other；旧 update --deliverable 仍可用（归一化为 legacy 文档）

# 切换 / 查看
python3 $L switch HK-20261103-02 --checkpoint "已确认 remarks；下一步查 model_pricing 缺价"
python3 $L switch --no-checkpoint                   # 解绑
python3 $L current --prompt                         # 会话开场注入块（≤300 token）
python3 $L list [--region HK] [--all] [--stale] [--keyword 熔断] [--resolution mitigated] [--json]
python3 $L show [ID] [--full|--json]
python3 $L report [ID|--all]                        # 每次写入都已自动重建，一般不用手动
python3 $L export-ui --out /Users/yutianqi/Desktop/Code/MaaS/sketches/incident-ledger/data.js  # 刷新界面样稿数据
```

## 2. 典型流程

**新问题**：`current --prompt` → `open`（查重命中则与用户确认）→ 加载 `maas-log-investigation` 查 → 边查边 `log` → `conclusion` + `status root_caused/fix_planned` → `action add` 修复项 → 回复里给案件号与报告路径（`cases/<ID>/report.md`）。

**用户中途插入新问题**：`switch --checkpoint "<当前进度+下一步>"` 或 `open`（会要求先给旧案留检查点）→ 处理新问题 → 回来时 `switch <旧ID>`，按检查点继续。

**"还有哪些没解决"**：`L list` + `L list --stale`，按地区汇总，重点讲 mitigated 和停滞案件的未完成遗留项。

**用户说"X 已经改好了"**：找到对应 action → `action set --status done`；需要复核时先查证据再 `status --resolution verified`；遗留项全清后 `closed`。

**交付正式报告**：台账 `report.md` 是内部底稿；对外版仍按 `maas-log-investigation` §5 写到 `~/Desktop/maas-2.0-prd/Deliverables/`（脱敏），然后 `doc add <ID> --path <文件> --kind report`（或旧 `update --deliverable`）挂到案件上；界面里每份文档带「打开 / Finder」按钮。

## 3. 回填 / 导入

`L import items.json` —— 数组，每项字段：`file, opened_date, region, title, severity, category, investigation, resolution, symptom, root_cause, signature[], subjects{account_id[],task_id[],model[]}, tags[], conclusion, hypotheses_rejected[{text,reason}], evidence[{source,summary}], actions[{title,status,owner}], timeline[{at,text}]`。按 `file` 去重（重复导入会跳过）；`resolution` 为终态但仍有未完成遗留项时自动降为 `fix_applied`。

## 4. 界面与限制

- 界面：DSH 桌面端左侧导航栏「排查台账」整页（插件 `/Users/yutianqi/Desktop/Code/MaaS/dsh-incident-ledger`）；用户在界面上的勾选/改状态/检查点/挂文档/改地区档案以 actor=user 写入同一份事件流；支持台账内直接「查看」Markdown 报告/文本/图片、系统应用「打开」与「Finder」定位。
- 绑定按会话：插件工具/界面自动带会话 id（`LEDGER_SESSION`）；直接用 CLI 时是全局 `current.json` 绑定，多会话并行请显式 `--id` 或 `--session <会话id>`。
- 换话题检测仍靠 agent 遵守铁律 3（插件每轮注入当前绑定案件作提醒）。

## 地区档案（env）

- **存储**：`~/.dsh/storages/incident-ledger/registry.json`（chmod 600，含明文密码，唯一事实源）；变更审计 `registry.events.jsonl`（密码记为 `***`，`--secrets` 查看也会留痕）。
- **每台机器字段**：`id`、`name`、`roles`（部署用途：backend/admin/nginx/pg-primary/pg-replica/pgbouncer/redis/jump…）、`public_ip`、`private_ip`、`user`、`password`、`ssh_port`、`sudo`、`via`（经哪台跳板）、`paths`、`note`；`ports`（选填）：`port`/`proto`/`service`(端口用途)/`user`/`password`/`note`；`verified_at`。
- **铁律**：
  1. 排查开始先 `env prompt <地区>`（绑定案件后每轮会自动注入，不含密码），需要密码时 `env show <地区> [--host X] --secrets`；
  2. 档案是机器信息唯一来源，AGENTS.md/记忆里的旧表仅作历史参考，二者冲突以档案为准；
  3. 实测发现不符（IP 变了、端口不对、密码被拒）立刻 `env host set` / `env port set` 更新，并 `env verify <地区> --host X`；连接失败且档案超过 30 天未核实，先怀疑档案过期；
  4. 登记过的密码出现在证据/日志里会被自动打码为 `***`。
- **命令速查**：

```
env list
env show HK [--host backend-05] [--secrets] [--json]
env prompt HK
env region add|set|rm CODE --name 名称 --description ... --access "怎么连" --notes ... --check "自检命令"
env host add HK --name MaaS-Online-backend-12 --role backend --public-ip x --private-ip y --user root --password-stdin
env host set HK backend-05 --private-ip ... --note ...   # 主机可用 id/名称/IP 指定
env host rm HK backend-12
env port set HK backend-05 8081 --service "maas-admin 单实例" [--user u --password-stdin]
env port rm HK backend-05 8081
env verify HK [--host backend-05] [--note "ssh ok"]
env import file.json [--replace]   /   env export --out x.json [--secrets]
env history
```

- **新增地区**：`env region add GZ --name 广州` 后即可 `open --region GZ`（地区列表自动合并档案）。

## 版本与升级

- **引擎位置**：插件自带 `cli/ledger.py`（宿主优先用它），本机 `~/.dsh/skills/maas-incident-ledger/ledger.py` 是同步副本。宿主查找顺序：`INCIDENT_LEDGER_PY` → 插件 `cli/` → 技能目录。
- **查版本**：`python3 ledger.py version` → 引擎版本、数据 schema 版本（台账实测值）、台账目录、案件数、已登记地区。
- **数据 schema**：事件流每条带 `v`；若台账实测 schema 高于引擎支持的 `SCHEMA_VERSION`，stderr 会警告「数据比代码新，请升级插件」，此时不要继续写数据（会丢字段）。
- **升级**：`dsh plugin --profile <profile> add git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git` 重跑即覆盖；桌面端走插件市场「已安装 → 更新」。界面顶部版本徽标点一下就是检查更新（只告知，不改 profile）。
- **升级后**：先 `ledger.py version` 确认引擎版本，再跑一次 `dump | head -c 200` 或打开台账界面确认数据完整；老案件不会因升级丢失（事件流 append-only）。
