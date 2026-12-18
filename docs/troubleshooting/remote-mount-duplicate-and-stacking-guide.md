# 远程挂载点重复、内核叠挂与多容器 `rshared` 治理手册

> 本文档整理自一次真实生产/开发宿主机排查：LWT「磁盘挂载点」监控卡片出现重复 CIFS 路径、重挂后仍显示叠挂标识的根因定位、内核 `rshared` 传播机制分析、多容器共存边界与已落地的代码防护方案。

---

## 1. 问题现象

1. **初始现象**：系统监控页（`#/system`）「磁盘挂载点」中，多个远程挂载点（如 `/data/lwt/rd/<group>/<share>`）各自重复显示 2 条完全相同的记录。
2. **引入叠挂告警后**：去重并增加 `叠挂 ×N` 标识后，观察到两类典型现象：
   - 原本未挂载的路径，**仅执行一次挂载**，监控页立刻显示 **`叠挂 ×2`**；
   - 另一部分路径即使在容器内卸载重挂，依然显示 **`叠挂 ×3`**。

---

## 2. 根因拆解（基于 `/proc/*/mountinfo` 实证）

通过对比**容器内 `/proc/self/mountinfo`**、**宿主机 `/proc/1/mountinfo`** 以及宿主机 `findmnt -R /data/lwt`，定位出三层叠加根因：

### 根因 A：宿主机 `rshared` self-bind 导致的“正常双生 peer 副本”（误报源）

为了让 Docker `-v /data/lwt:/data/lwt:rshared` 生效，宿主机对 `/data/lwt` 执行了 self-bind（例如 `ID=1322`, `parent=27`），且与宿主机根分区（`ID=27`）处于同一个 `shared:1` peer group。

当容器内执行**单次** SMB 挂载时：
- **容器视图**（`/proc/self/mountinfo`）：仅 1 条记录，完全正常。
- **宿主机视图**（`/proc/1/mountinfo`）：同一超级块会同时传播到 `parent=1322` 与 `parent=27` 两个父节点，生成 **2 条记录**：
  ```text
  1514 1322 0:186 / /data/lwt/rd/share-a ro,relatime shared:538 - cifs //nas.example.local/share-a ...
  1513 27   0:186 / /data/lwt/rd/share-a ro,relatime shared:538 - cifs //nas.example.local/share-a ...
  ```
- **判定特征**：这两条记录**不是父子关系**（`1514` 与 `1513` 互不为 parent）、**父挂载不同**（`1322` vs `27`），且 **`Major:Minor`（`0:186`）、`Source`、`shared:538` 完全一致**——它们只是同一次挂载的 `rshared` 传播副本，**不属于叠挂异常**。

### 根因 B：`start-existing-containers.sh` 多余的 `mount --bind` 压盖开机已挂子路径（真叠挂元凶）

实证时序（按内核严格递增的 Mount ID 还原）：
1. **宿主机重启后**：Docker 开机自启先拉起 `linuxwebtool-prodfordev`。此时 `/data/lwt` 尚未做 self-bind，属于宿主机根分区（`ID=27`, `shared:1`）。容器自动挂载了 `share-b`（`ID=965`）与 `share-c`（`ID=1243`）。
2. **随后执行部署脚本**：`deploy-remote.ps1` 调用 `scripts/start-existing-containers.sh prepare /data/lwt`。旧脚本使用 `findmnt -n -M /data/lwt` 强制要求 `/data/lwt` 必须是独立挂载点，尽管根分区 `/` 本身已是 `shared`，仍执行了 `mount --bind /data/lwt /data/lwt`（生成 `ID=1322`）。
3. **压盖形成幽灵层**：由于用的是 `--bind`（非 `--rbind`），新生成的 `ID=1322` 直接盖住了 `/data/lwt`，把开机刚挂好的 `ID=965` / `ID=1243` 压在了下方；新版容器启动后看到 `1322` 为空，于是又挂了一遍同名共享，形成真实叠挂（且下层 `965`/`1243` 在容器内普通 `umount` 无法触及）。

> 注：如果同一宿主机上确实有多个 LWT 容器共享 `/data/lwt:rshared` 且**各自都配置了相同本地路径的自动挂载**，同样会触发真实叠挂（见第 3 节边界说明）。

### 根因 C：早期代码缺少挂载串行锁、全层卸载与异常可见性

1. 采集层 `DiskStatusCacheService` 曾直接返回 `/proc/1/mountinfo` 全部条目，未按规范化路径去重；
2. SMB / WebDAV / Rclone 服务在“探测状态 → 执行 `mount`”之间缺少每挂载点串行锁，并发触发可能产生同层叠挂；
3. 卸载仅执行一次 `umount`，遇到多层叠挂时卸掉顶层后残留层仍存在。

---

## 3. 多容器共存的风险与安全边界

### 3.1 两个容器同时管理**相同本地路径**的风险

| 风险类型 | 具体表现 | 影响程度 |
| :--- | :--- | :--- |
| **自动维护互相“打架”** | 容器 A 手动卸载或改为 `ro`，容器 B 的健康巡检探测到变更后立即按旧配置重新叠挂，导致“卸不掉”或权限被悄悄覆盖 | 高（最常见） |
| **读写权限与视图分裂** | 两层挂载选项不一致（如 `ro` vs `rw`、不同缓存策略）时，不同进程/容器命中不同层，出现权限或文件内容不一致 | 高 |
| **NAS 抖动故障放大** | 每层叠挂各自维护独立 CIFS 会话与缓存；NAS 闪断时两套守护进程并发探测/重挂，易触发 `Stale` 卡死 | 中 |
| **监控排障噪音** | 宿主机 `mountinfo` 长期残留真实叠挂，干扰异常定位 | 中 |

### 3.2 安全边界结论

- **不同本地路径 + 无父子嵌套 = 完全安全**：例如容器 A 挂 `/data/lwt/rd/share-a`，容器 B 挂 `/data/lwt/rd-dev/share-a`（或 `/lwt/share-a`），即使指向同一台 NAS 的同一个 SMB 共享，彼此也完全隔离，不会叠挂、不会冲突。
- **禁止父子目录嵌套**：例如容器 A 挂 `/data/lwt/rd/backup`，容器 B 挂 `/data/lwt/rd/backup/core`，否则卸载父路径时会因挂载点被占用报 `target is busy` 或相互遮蔽。
- **最佳实践（单主挂载原则）**：同一宿主机上共享 `/data/lwt:rshared` 的多个 LWT 容器，**仅保留一个主容器**开启 `/data/lwt/rd/*` 的自动挂载与自动维护；其余容器关闭或删除同名挂载项即可，通过 `:rshared` 天然透明访问，还能减少重复连接与内存缓存。

---

## 4. 已落地的系统防护与异常可见性设计

| 层级 | 核心改动文件 | 能力说明 |
| :--- | :--- | :--- |
| **部署准备脚本根治** | `scripts/start-existing-containers.sh` | 先用 `findmnt -nro PROPAGATION -T "$path"` 检查所在挂载点是否已为 `shared`；若是直接跳过，不再创建多余 self-bind；仅在非 `shared` 时使用 `mount --rbind` + `mount --make-rshared`，杜绝压盖已有子挂载与制造双生 peer 副本 |
| **MountInfo 解析** | `src/LinuxWebTool.Infrastructure/Features/Mount/Adapters/LinuxMountInfoParser.cs` | 解析 `MountId`、`ParentId`、`MajorMinor` 与 `shared:<id>`；提供 `MaxUnmountLayerAttempts = 5` 与 `IsLowerMountLayer` 判定 |
| **采集去重与精准计数** | `src/LinuxWebTool.Infrastructure/Features/SystemInfo/Platform/DiskStatusCacheService.cs` | 按规范化路径去重保留顶层生效记录；通过 `IsSharedPeerReplica` 折叠正常 `rshared` peer 副本，仅对**真实内核叠挂**累加 `MountStackCount` 并实时同步给挂载状态机 |
| **防叠挂与全层清理** | `SmbMountService.cs` / `WebDavMountService.cs` / `RcloneMountService.cs` | 每挂载点 `SemaphoreSlim` 串行化挂载与卸载；持锁幂等重查防并发叠挂；卸载支持 ≤5 次有界循环清理叠挂层（遇并发新挂则中止） |
| **契约透传** | `SystemStatusModels.cs` / `MountHealthModels.cs` / `MountStateMachineService.cs` | `DiskStatus` 与 `MountHealthSnapshot` 新增 `MountStackCount`（默认 `1`，向后兼容） |
| **前端异常可见性** | `SystemStatusView.js` / `SmbMountsView.js` | 当 `mountStackCount > 1` 时，在「磁盘挂载点」与「磁盘挂载管理」状态列同步展示琥珀色 **`叠挂 ×N`** 告警徽章及清理提示 |
| **回归单元测试** | `tests/LinuxWebTool.UnitTests/MountDuplicateAndStackTests.cs` | 覆盖去重、叠挂状态判定、层 ID 守卫、并发串行锁、层数统计及真实 `/proc/1/mountinfo` `rshared` 样本验证（6/6 通过） |

---

## 5. 现场诊断与清理速查命令

### 5.1 区分「正常 `rshared` 副本」与「真实叠挂」

```bash
# 1. 查看容器自身挂载视图（通常应为每路径 1 条）
docker exec <CONTAINER> grep -E "/data/lwt|cifs" /proc/self/mountinfo

# 2. 查看宿主机全局挂载视图（核对第 1 列 MountId、第 2 列 ParentId、第 3 列 Major:Minor 及 shared:<id>）
grep -E "/data/lwt|cifs" /proc/1/mountinfo

# 3. 树状查看 /data/lwt 挂载层次
findmnt -R /data/lwt -o TARGET,SOURCE,FSTYPE,PROPAGATION,ID,PARENT
```

判定速查：
- 两条同路径记录：**`Major:Minor` 相同 + `shared:<id>` 相同 + 互不为 ParentId** → 正常 `rshared` 传播副本（LWT 自动计为 `1` 层，不告警）。
- 两条同路径记录：**`ParentId == MountId`（父子叠挂）** 或 **`Major:Minor` 不同 / `shared:<id>` 不同** → **真实叠挂**（LWT 计为 `叠挂 ×N` 并显示琥珀色告警）。

### 5.2 检查是否存在多容器冲突

```bash
# 列出宿主机上所有挂载了 /data/lwt 的运行中容器
for c in $(docker ps -q); do
  name=$(docker inspect -f '{{.Name}}' "$c" | sed 's#^/##')
  docker inspect -f '{{range .Mounts}}{{.Source}} -> {{.Destination}} ({{.Propagation}}){{println}}{{end}}' "$c" \
    | grep -q '/data/lwt' && echo "$name"
done
```

若发现多个 LWT 容器共享 `/data/lwt`，在非主力容器的 LWT「磁盘挂载管理」页面关闭对应路径的「启动自挂 / 自动恢复」（或删除重复项），再对受影响路径执行一次卸载清理即可消除 `叠挂 ×N` 告警。
