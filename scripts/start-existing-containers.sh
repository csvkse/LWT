#!/bin/sh
set -eu

prepare_mounts() {
    for path do
        case "$path" in
            /*) ;;
            *) echo "Shared mount source must be an absolute path: $path" >&2; return 1 ;;
        esac
        case "$path" in
            /|*..*|*[[:space:]]*) echo "Unexpected shared mount source: $path" >&2; return 1 ;;
        esac

        mkdir -p -- "$path" || return 1
        if [ "$(readlink -f -- "$path")" != "$path" ]; then
            echo "Shared mount source resolves to a different path: $path" >&2
            return 1
        fi
        # 若目标路径所在挂载点本身已为 shared（如宿主机根分区 / 默认 shared:1），
        # 无需再做 self-bind，避免把开机已挂载的子路径压在下方或制造 rshared 双生 peer 副本。
        propagation=$(findmnt -nro PROPAGATION -T "$path") || return 1
        case "$propagation" in
            shared|shared,*) continue ;;
        esac

        if ! findmnt -n -M "$path" >/dev/null; then
            # 使用 --rbind 保留已有子挂载，避免 --bind 遮蔽下层挂载点
            mount --rbind "$path" "$path" || return 1
        fi
        mount --make-rshared "$path" || return 1
        propagation=$(findmnt -nro PROPAGATION -T "$path") || return 1
        case "$propagation" in
            shared|shared,*) ;;
            *) echo "Mount propagation for $path is $propagation; expected shared" >&2; return 1 ;;
        esac
    done
}

start_container() {
    name=$1
    state=$(docker inspect --type container -f '{{.State.Status}}' -- "$name") || return 1
    case "$state" in
        running|restarting) return 0 ;;
    esac
    sources=$(docker inspect --type container -f '{{range .Mounts}}{{if eq .Type "bind"}}{{if or (eq .Propagation "shared") (eq .Propagation "rshared")}}{{println .Source}}{{end}}{{end}}{{end}}' -- "$name") || return 1
    # Docker emits one absolute source per line. Reject anything outside the managed paths.
    while IFS= read -r source; do
        [ -z "$source" ] || prepare_mounts "$source" || return 1
    done <<EOF
$sources
EOF
    docker start -- "$name"
}

case "${1:-}" in
    prepare)
        shift
        prepare_mounts "$@"
        ;;
    start)
        shift
        if [ "$#" -eq 0 ]; then
            set -- linuxwebtool linuxwebtool-dev
        fi
        result=0
        for container do
            start_container "$container" || result=1
        done
        exit "$result"
        ;;
    *)
        echo "Usage: $0 start [container ...]" >&2
        exit 2
        ;;
esac
