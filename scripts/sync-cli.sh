#!/usr/bin/env bash
# 在「仓库 cli/ 与 skill/」和「本机 ~/.dsh/skills/maas-incident-ledger/」之间单向同步。
#   仓库是事实源：改引擎先改 cli/，再 --to-skills 让 agent 用上。
#   --to-repo 仅用于你直接在技能目录里动了手、需要回灌仓库的场景。
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILLS="${DSH_SKILLS_DIR:-$HOME/.dsh/skills}/maas-incident-ledger"

usage() {
  echo "用法: $(basename "$0") --to-skills | --to-repo [--dry-run]" >&2
  echo "  仓库: $REPO" >&2
  echo "  技能: $SKILLS" >&2
  exit 2
}

DIR=""
DRY=""
for arg in "$@"; do
  case "$arg" in
    --to-skills) DIR="repo2skills" ;;
    --to-repo)   DIR="skills2repo" ;;
    --dry-run)   DRY="1" ;;
    -h|--help)   usage ;;
    *) echo "未知参数: $arg" >&2; usage ;;
  esac
done
[ -n "$DIR" ] || usage

run() {
  if [ -n "$DRY" ]; then echo "  [dry-run] $*"; else "$@"; fi
}

if [ "$DIR" = "repo2skills" ]; then
  [ -f "$REPO/cli/ledger.py" ] || { echo "缺少 $REPO/cli/ledger.py" >&2; exit 1; }
  echo "仓库 → 技能：$SKILLS"
  run mkdir -p "$SKILLS"
  run cp -p "$REPO/cli/ledger.py" "$REPO/cli/envreg.py" "$SKILLS/"
  run cp -p "$REPO/skill/SKILL.md" "$SKILLS/SKILL.md"
  run chmod +x "$SKILLS/ledger.py"
else
  [ -f "$SKILLS/ledger.py" ] || { echo "缺少 $SKILLS/ledger.py" >&2; exit 1; }
  echo "技能 → 仓库：$REPO/cli"
  run mkdir -p "$REPO/cli" "$REPO/skill"
  run cp -p "$SKILLS/ledger.py" "$SKILLS/envreg.py" "$REPO/cli/"
  run cp -p "$SKILLS/SKILL.md" "$REPO/skill/SKILL.md"
fi

echo "完成。校验："
diff -q "$REPO/cli/ledger.py" "$SKILLS/ledger.py" && echo "  ledger.py 一致"
diff -q "$REPO/cli/envreg.py" "$SKILLS/envreg.py" && echo "  envreg.py 一致"
diff -q "$REPO/skill/SKILL.md" "$SKILLS/SKILL.md" && echo "  SKILL.md 一致"
