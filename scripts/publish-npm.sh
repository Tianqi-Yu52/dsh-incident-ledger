#!/usr/bin/env bash
# 发布到 npm 公共 registry。
# 认证：token 不放在命令行参数里（避免进 shell history / 进程列表），
#      由你自己写进侧车文件（默认 ~/.npmrc-npmjs，chmod 600）：
#        //registry.npmjs.org/:_authToken=npm_xxxxxxxx
# 用法：scripts/publish-npm.sh              # 正常发布
#       DRY=1 scripts/publish-npm.sh        # 只做认证自检 + 自测 + 打包预演，不发布
#       OTP=123456 scripts/publish-npm.sh   # 账号开了 2FA 时补一次性验证码
#       NPM_REGISTRY=... NPM_USERCONFIG=... scripts/publish-npm.sh
set -euo pipefail
cd "$(dirname "$0")/.."

NAME=$(node -p "require('./package.json').name")
VER=$(node -p "require('./package.json').version")
REG="${NPM_REGISTRY:-https://registry.npmjs.org}"
RC="${NPM_USERCONFIG:-$HOME/.npmrc-npmjs}"

echo "== 包 $NAME@$VER → $REG"

if [ ! -f "$RC" ]; then
  cat <<EOF >&2
缺少认证文件：$RC
请先创建（不要把 token 贴到命令行）：
  printf '//registry.npmjs.org/:_authToken=%s\n' 'npm_你的token' > "$RC"
  chmod 600 "$RC"
token 在 https://www.npmjs.com/settings/~/tokens → Generate New Token → Granular Access Token：
  Permissions 选 Read and write；
  Packages 选 All packages（包还没发布时选不到具体包名，发布后可再收紧）。
若账号开了 2FA（auth-and-writes），发布时补一次性验证码：OTP=123456 scripts/publish-npm.sh。
EOF
  exit 1
fi
chmod 600 "$RC" 2>/dev/null || true

if ! npm whoami --registry "$REG" --userconfig "$RC" >/dev/null 2>&1; then
  echo "认证失败：$RC 里的 token 无效或没有该包的写权限" >&2
  exit 1
fi
echo "== 认证通过（$(npm whoami --registry "$REG" --userconfig "$RC")）"

if git rev-parse -q --verify "refs/tags/v$VER" >/dev/null; then
  echo "== tag v$VER 已存在"
else
  echo "!! 提醒：还没有 git tag v$VER（发完记得 git tag + push）" >&2
fi

echo "== 自测"; npm run smoke

echo "== 打包预演（确认含 cordis.patch.yml / lib / cli）"
npm pack --dry-run --userconfig /dev/null 2>&1 | sed -n '/Tarball Contents/,/Tarball Details/p'

if [ "${DRY:-}" = "1" ]; then
  echo "== DRY=1：到此为止，未发布"
  exit 0
fi

# 注意：macOS 自带 bash 3.2 下 `set -u` + 空数组 "${arr[@]}" 会报 unbound variable，
# 这里用 if/else 两个分支，不用数组。
echo "== 发布"
if [ -n "${OTP:-}" ]; then
  npm publish --registry "$REG" --userconfig "$RC" --access public --tag latest --otp "$OTP"
else
  npm publish --registry "$REG" --userconfig "$RC" --access public --tag latest
fi

echo "== 线上校验"
sleep 2
curl -s --max-time 15 "$REG/$NAME/latest" | node -e '
  let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
    try{const j=JSON.parse(d);console.log("registry version =",j.version);}catch{console.log("registry 返回：",d.slice(0,200));}
  });'
echo "== 完成。用户升级：dsh plugin --profile <profile> add $NAME"
