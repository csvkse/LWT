namespace LinuxWebTool.Infrastructure.Features.RemoteHost.Metrics;

/// <summary>
/// 远程主机只读指标采集脚本（POSIX/Android/Termux 兼容，无任何用户输入拼接）。
/// 设计目标：减少外部进程 fork，用 shell 内建 read/printf 读取 /proc，磁盘仅采集 $HOME，
/// 温度/hwmon 限制条目数，缺失或不可读分段输出 @@WARN:&lt;section&gt;:&lt;reason&gt;@@ 而非静默吞错。
/// </summary>
public static class RemoteHostMetricsScript
{
    public const string LinuxReadOnly = """
echo "@@SECTION:cpu@@"
if [ -r /proc/stat ]; then
  read -r cpu u n s i w irq sirq st rest < /proc/stat 2>/dev/null
  t1=$((u + n + s + i + w + irq + sirq + st))
  i1=$((i + w))
  sleep 0.2 2>/dev/null || sleep 1 2>/dev/null || true
  read -r cpu u n s i w irq sirq st rest < /proc/stat 2>/dev/null
  t2=$((u + n + s + i + w + irq + sirq + st))
  i2=$((i + w))
  printf 'first %s %s\n' "$t1" "$i1"
  printf 'second %s %s\n' "$t2" "$i2"
else
  echo "@@WARN:cpu:unreadable@@"
fi
cores=1
if [ -r /proc/cpuinfo ]; then
  c=0
  while IFS= read -r line; do
    case "$line" in processor*) c=$((c + 1));; esac
  done < /proc/cpuinfo
  [ "$c" -gt 0 ] && cores=$c
else
  cc=$(getconf _NPROCESSORS_ONLN 2>/dev/null || nproc 2>/dev/null || echo 1)
  [ -n "$cc" ] && cores=$cc
fi
printf 'cores:%s\n' "$cores"
echo "@@SECTION:meminfo@@"
if [ -r /proc/meminfo ]; then
  found=0
  while IFS= read -r line; do
    case "$line" in
      MemTotal:*|MemAvailable:*|MemFree:*|Buffers:*|Cached:*)
        printf '%s\n' "$line"
        case "$line" in MemTotal:*) found=1;; esac
        ;;
    esac
  done < /proc/meminfo
  [ "$found" = 1 ] || echo "@@WARN:meminfo:unreadable@@"
else
  echo "@@WARN:meminfo:unreadable@@"
fi
echo "@@SECTION:loadavg@@"
if [ -r /proc/loadavg ]; then
  IFS= read -r l < /proc/loadavg && printf '%s\n' "$l" || echo "@@WARN:loadavg:unreadable@@"
else
  echo "@@WARN:loadavg:unreadable@@"
fi
echo "@@SECTION:uptime@@"
if [ -r /proc/uptime ]; then
  IFS= read -r l < /proc/uptime && printf '%s\n' "$l" || echo "@@WARN:uptime:unreadable@@"
else
  echo "@@WARN:uptime:unreadable@@"
fi
echo "@@SECTION:disk@@"
H="${HOME:-/}"
if command -v df >/dev/null 2>&1; then
  if command -v timeout >/dev/null 2>&1; then
    D=$(timeout 2 df -Pk "$H" 2>/dev/null); RC=$?
  else
    D=$(df -Pk "$H" 2>/dev/null); RC=$?
  fi
  if [ "$RC" -eq 0 ] && [ -n "$D" ]; then
    printf '%s\n' "$D"
  elif [ "$RC" -eq 124 ]; then
    echo "@@WARN:disk:timeout@@"
  else
    echo "@@WARN:disk:unavailable@@"
  fi
else
  echo "@@WARN:disk:tool_missing@@"
fi
echo "@@SECTION:net@@"
if [ -r /proc/net/dev ]; then
  any=0
  while IFS= read -r line; do
    printf '%s\n' "$line"
    any=1
  done < /proc/net/dev
  [ "$any" = 1 ] || echo "@@WARN:net:unreadable@@"
else
  echo "@@WARN:net:unreadable@@"
fi
echo "@@SECTION:temp@@"
tcount=0
if [ -d /sys/class/thermal ]; then
  for z in /sys/class/thermal/thermal_zone*; do
    [ -r "$z/type" ] && [ -r "$z/temp" ] || continue
    tcount=$((tcount + 1))
    [ "$tcount" -le 8 ] || break
    IFS= read -r zt < "$z/type" 2>/dev/null || zt=thermal
    IFS= read -r zv < "$z/temp" 2>/dev/null || continue
    printf '%s|%s\n' "$zt" "$zv"
  done
  [ "$tcount" -gt 0 ] || echo "@@WARN:temp:unreadable@@"
fi
echo "@@SECTION:hwmon@@"
hcount=0
if [ -d /sys/class/hwmon ]; then
  for h in /sys/class/hwmon/hwmon*; do
    [ -d "$h" ] || continue
    hcount=$((hcount + 1))
    [ "$hcount" -le 8 ] || break
    if [ -r "$h/name" ]; then
      IFS= read -r n < "$h/name" 2>/dev/null || n=hwmon
    else
      n=hwmon
    fi
    for f in "$h"/temp*_input; do
      [ -r "$f" ] || continue
      IFS= read -r v < "$f" 2>/dev/null || continue
      b=${f##*/}
      printf 'temp|%s|%s|%s\n' "$n" "${b%_input}" "$v"
    done
    for f in "$h"/fan*_input; do
      [ -r "$f" ] || continue
      IFS= read -r v < "$f" 2>/dev/null || continue
      b=${f##*/}
      printf 'fan|%s|%s|%s\n' "$n" "${b%_input}" "$v"
    done
  done
fi
echo "@@SECTION:os@@"
hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown
OS=""
if [ -r /etc/os-release ]; then
  while IFS='=' read -r k v; do
    if [ "$k" = "PRETTY_NAME" ]; then
      OS=$v
      break
    fi
  done < /etc/os-release
fi
if [ -z "$OS" ]; then
  OS=$(uname -sr 2>/dev/null || echo Linux)
fi
OS=${OS#\"}
OS=${OS%\"}
OS=${OS#\'}
OS=${OS%\'}
printf '%s\n' "$OS"
echo "@@SECTION:gpu@@"
if command -v nvidia-smi >/dev/null 2>&1; then
  nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits 2>/dev/null || true
fi
echo "@@SECTION:end@@"
""";
}
