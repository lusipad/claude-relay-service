#!/usr/bin/env bash
# Native deployment for a single Linux host. No sudo, no container runtime.
set -euo pipefail
umask 077
cd "$(dirname "${BASH_SOURCE[0]}")/.."
case "${1:-}" in
  '') launch=yes ;;
  --no-start) launch=no ;;
  *) echo '用法: bash scripts/install-linux.sh [--no-start]' >&2; exit 2 ;;
esac
for tool in node npm tar gzip; do
  if ! command -v "$tool" >/dev/null; then
    echo "缺少 $tool，请先安装 Node.js、npm、tar 和 gzip，启动 Redis 后重试。" >&2
    exit 1
  fi
done
node -e 'if (Number(process.versions.node.split(".")[0]) < 18) { console.error("需要 Node.js 18 以上，建议使用 24。"); process.exit(1) }'
if [[ -f claude-relay-service.pid ]]; then
  pid=$(cat claude-relay-service.pid)
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
    echo "PID $pid 仍在运行，请先核实服务状态。已跳过安装，未改动依赖。" >&2
    exit 1
  fi
fi
if [[ -e data/init.json && ! -s .env ]]; then
  echo '发现旧部署且缺少 .env，请先恢复旧密钥和 Redis 配置。' >&2
  exit 1
fi
if [[ ! -f config/config.js ]]; then
  cp config/config.example.js config/config.js
fi
echo '正在安装后端生产依赖…'
npm ci --omit=dev --ignore-scripts --no-fund --no-audit --loglevel=error --maxsockets=4
node scripts/linux-check.js preflight
if [[ ! -f web/admin-spa/dist/index.html || -f web/admin-spa/dist/.relay-bundle ]]; then
  echo '正在释放预构建的管理端…'
  stage=$(mktemp -d web/admin-spa/.native-XXXXXXXX)
  trap 'rm -rf -- "$stage"' EXIT
  tar xzf resources/admin-spa.tar.gz -C "$stage"
  test -s "$stage/dist/index.html"
  mkdir -p web/admin-spa/dist
  cp -R "$stage/dist/assets" web/admin-spa/dist/
  cp "$stage/dist/index.html" web/admin-spa/dist/
  touch web/admin-spa/dist/.relay-bundle
else
  echo '保留本地已构建的管理端。'
fi
mkdir -p data logs temp
if [[ ! -f data/init.json ]]; then
  node scripts/setup.js >/dev/null
fi
chmod 600 .env data/init.json
echo '管理员首次登录信息保存在 data/init.json。请妥善保管 .env 和该文件。'
if [[ "$launch" == no ]]; then
  echo '安装完成。执行 node src/app.js 可在前台运行。'
  exit 0
fi
node scripts/linux-check.js port
node scripts/manage.js start -d
node scripts/linux-check.js health
