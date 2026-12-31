#!/bin/sh
# Run from the SSH session, keeping stdin attached for both confirmations.
set -eu
repo=$(CDPATH='' cd "$(dirname "$0")/.." && pwd)
container=${ST_CONTAINER:-}
if [ -z "$container" ] && [ -z "${ST_ROOT:-}" ] && command -v docker >/dev/null 2>&1; then
    list=$(docker ps --format '{{.Names}} {{.Image}}' 2>/dev/null | awk 'tolower($0) ~ /silly[-_]?tavern/ {print $1}')
    if [ -n "$list" ]; then
        printf '检测到 Docker 酒馆：\n%s\n输入目标容器名，或按回车检测宿主机：' "$list"
        IFS= read -r container
        if [ -n "$container" ] && ! printf '%s\n' "$list" | grep -Fxq -- "$container"; then
            echo '容器名不在列表中，已取消。' >&2
            exit 1
        fi
    fi
fi
if [ -z "$container" ]; then
    command -v node >/dev/null 2>&1 || { echo '未找到 Node.js，请使用运行酒馆的账号执行。' >&2; exit 1; }
    exec node "$repo/server-plugin/setup.mjs"
fi
case "$container" in -*|*[!a-zA-Z0-9_.-]*) echo '容器名无效。' >&2; exit 1;; esac
id=$(docker inspect --format '{{.Id}}' "$container")
mounts=$(docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' "$id")
printf '目标容器：%s\n持久化挂载目录：\n%s\n' "$container" "$mounts"
if ! printf '%s\n' "$mounts" | grep -Eq '^/home/node/app(/plugins)?$'; then
    echo '注意：未检测到默认插件目录挂载。重建容器可能丢失安装，请确认已持久化。'
fi
owner=$(docker exec "$id" sh -c 'if [ "$(id -u)" = 0 ] && [ -d plugins ]; then stat -c "%u:%g" plugins; else printf "%s:%s" "$(id -u)" "$(id -g)"; fi')
stage=$(docker exec -u "$owner" "$id" mktemp -d /tmp/stws.XXXXXXXX)
printf '%s\n' "$stage" | grep -Eq '^/tmp/stws\.[[:alnum:]]{8}$' || exit 1
cleanup() { docker exec "$id" rm -rf -- "$stage" || true; }
trap cleanup EXIT
for name in core server-plugin manifest.json; do
    docker cp "$repo/$name" "$id:$stage/"
done
docker exec "$id" sh -c 'if [ "$(id -u)" = 0 ]; then chown -R "$1" "$2"; fi' sh "$owner" "$stage"
docker exec -it -u "$owner" -e ST_ROOT="${ST_ROOT:-}" -e ST_CONFIG="${ST_CONFIG:-}" "$id" node "$stage/server-plugin/setup.mjs" --container
cleanup
trap - EXIT
printf '现在重启容器 %s？会中断当前连接 [y/N] ' "$container"
IFS= read -r answer
case "$answer" in
    y|Y|yes|YES|是) docker restart "$id" ;;
    *) printf '已跳过重启。稍后可执行 docker restart %s\n' "$container" ;;
esac
