# 发版流程

改代码 → 自测 → 改版本号 → 写更新日志 → 打 tag → 推送 → 验证收录。

## 1. 同步 CLI 与技能（本机开发时）

仓库内 `cli/` 与 `skill/` 是发放给用户的那份；本机 `~/.dsh/skills/maas-incident-ledger/` 是 agent 实际加载的那份。

```bash
cd ~/Desktop/Code/MaaS/dsh-incident-ledger
./scripts/sync-cli.sh --to-skills   # 仓库 → 技能目录（发版前必须做）
./scripts/sync-cli.sh --to-repo     # 技能目录 → 仓库（在技能目录里改了引擎时用）
```

单向复制，不做双向合并。改引擎一律先改 `cli/`，再同步到技能目录。

## 2. 版本号

只改 `package.json` 的 `version`，三处保持一致：

| 位置 | 谁在用 |
| --- | --- |
| `package.json` → `version` | 插件市场收录、界面「检查更新」、Git tag |
| `cli/ledger.py` → `ENGINE_VERSION` | `ledger.py version` 输出 |
| `CHANGELOG.md` 顶部小节 | 人看 |

语义：**修复** → patch（0.3.0 → 0.3.1）；**新增功能** → minor（0.3.1 → 0.4.0）；**改了台账存储格式** → major（1.0.0），并在 `cli/ledger.py` 里升 `SCHEMA_VERSION`、写好迁移说明。

## 3. 自测

```bash
cd ~/Desktop/Code/MaaS/dsh-incident-ledger
npm run check      # node --check lib/index.js lib/client.js
npm run smoke      # 客户端 + 宿主路由回归（需要 /tmp/il-dump.json 夹具，见 smoke.cjs 顶部注释）
```

`smoke.cjs` 会真跑宿主的 dump/exec/version 路由与客户端整页渲染，是全量回归。

同时手测一遍真实环境（改完必须重启 DSH 桌面端，客户端半边在启动时打包）：

1. 侧边栏「排查台账」能打开，列表/看板/详情正常。
2. 顶部版本号显示正确；「检查更新」在断网时给友好提示，联网时能判断新旧。
3. 案件「文档」区能打开文件、能在 Finder 中显示。
4. 地区档案能看主机、能显式查看明文密码（有审计记录）。

## 4. 提交与打 tag

```bash
cd ~/Desktop/Code/MaaS/dsh-incident-ledger
git add -A
git commit -m "Release v0.3.0: 版本号与更新检查 + 仓库自包含"
git tag -a v0.3.0 -m "v0.3.0：版本号与更新检查、仓库自包含 CLI/技能、schema 自检"
git push origin master
git push origin v0.3.0
```

提交前确认 `git status --short` 里没有 `*.bak.*`、`node_modules`、`.DS_Store`（`.gitignore` 已覆盖）。

## 5. 验证发布

```bash
# 1) 默认分支真的有插件代码（曾经漏提交过 lib/ 与 cordis.patch.yml）
git ls-tree -r --name-only origin/master

# 2) tag 与 package.json 版本一致
git tag --list 'v*' --sort=-v:refname | head -3
git show origin/master:package.json | grep '"version"'

# 3) 干净环境安装验证
dsh plugin --profile web add git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git
dsh plugin --profile web list | grep incident
```

## 6. 插件市场收录

GitHub 仓库需保持 `dsh-plugin` topic；各聚合市场（1024 Store、dsh 社区商店等）按该 topic 定期爬取，静态校验通过后收录，通常 6–24 小时。校验要点：

- 公开仓库，默认分支有 `package.json`；
- 声明非空 `dsh.bundle.patch`，且该文件确实在默认分支；
- 有 README 与 LICENSE。

因此**默认分支必须包含 `lib/`、`cordis.patch.yml`**，否则收录会失败、安装也会缺半边。

## 7. 用户升级方式

| 安装方式 | 升级方式 |
| --- | --- |
| 桌面端（插件市场） | 设置 → 插件市场 → 已安装 → 更新（需市场索引已刷新到新版本） |
| 桌面端（手动 link） | `git pull` 后重启 DSH 桌面端 |
| CLI profile（git 源） | `dsh plugin --profile <p> add git+https://github.com/Tianqi-Yu52/dsh-incident-ledger.git` 重跑一次即可覆盖升级 |

界面里的「检查更新」只做告知，不自动改你的 profile。
