#!/bin/sh
# -----------------------------------------------------------------------------
# system-cleaner host read-only inspection helper
# Purpose: Inspect host disk space that an isolated container cannot see.
# Strictly read-only: NEVER modifies, prunes, or deletes anything.
# -----------------------------------------------------------------------------
set -eu

echo "=== [1/4] Local Filesystems & Inodes ==="
df -hT -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null || df -h
echo "--- Inodes ---"
df -ih -x tmpfs -x devtmpfs -x squashfs -x overlay 2>/dev/null || df -ih

echo ""
echo "=== [2/4] Top Directories (same filesystem) ==="
du -h --max-depth=1 -x / 2>/dev/null | sort -hr | head -n 15
echo "--- /var ---"
du -h --max-depth=1 -x /var 2>/dev/null | sort -hr | head -n 15
if [ -d /var/lib/docker ]; then
    echo "--- /var/lib/docker ---"
    du -h --max-depth=1 -x /var/lib/docker 2>/dev/null | sort -hr | head -n 15
fi

echo ""
echo "=== [3/4] Docker Disk Usage ==="
if command -v docker >/dev/null 2>&1; then
    docker system df -v 2>/dev/null || docker system df 2>/dev/null || echo "(docker daemon unreachable)"
else
    echo "(docker CLI not installed)"
fi

echo ""
echo "=== [4/4] Systemd Journal Usage ==="
if command -v journalctl >/dev/null 2>&1; then
    journalctl --disk-usage 2>/dev/null || true
else
    echo "(journalctl not available)"
fi
