#!/bin/sh
set -eu

prepare_mounts() {
    for path do
        case "$path" in
            /data/lwt|/lwt|/mnt/disk1/domains/LWT|/var/docker|/var/lib/incus) ;;
            *) echo "Unexpected shared mount source: $path" >&2; return 1 ;;
        esac

        mkdir -p -- "$path" || return 1
        if [ "$(readlink -f -- "$path")" != "$path" ]; then
            echo "Shared mount source resolves to a different path: $path" >&2
            return 1
        fi
        if ! findmnt -n -M "$path" >/dev/null; then
            mount --bind "$path" "$path" || return 1
        fi
        propagation=$(findmnt -nro PROPAGATION -M "$path") || return 1
        case "$propagation" in
            shared|shared,*) ;;
            *) mount --make-rshared "$path" || return 1 ;;
        esac
        propagation=$(findmnt -nro PROPAGATION -M "$path") || return 1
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
