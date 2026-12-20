# Unraid 部署挂载拓扑与存储介质实践指南

> 记录 LinuxWebTool (LWT) 在 Unraid 宿主机上部署时的挂载拓扑设计、存储介质边界（U 盘 / 内存 `rootfs` / 阵列盘）、`rshared` 传播白名单以及插件工作区隔离经验。

---

## 1. Unraid 路径与存储介质边界

在 Unraid 宿主机上，不同根路径对应完全不同的物理介质。部署容器与规划挂载前必须先分清三类路径：

| 宿主机路径 | 文件系统类型 | 物理介质 | 读写影响与持久化特性 | 适用用途 |
| :--- | :--- | :--- | :--- | :--- |
| `/boot` | `vfat` | **启动 U 盘** | 直接消耗 U 盘擦写寿命 | 仅限 Unraid 系统引导与自身配置，**严禁业务容器挂载写入** |
| `/`、`/lwt` | `rootfs` | **系统内存（RAM）** | **不产生 U 盘读写**；但直接写普通文件会消耗内存且**重启后清空** | 仅适合作为空目录挂载点（如 SMB / FUSE / rclone 共享挂载根），配合 `:rshared` 传播进容器 |
| `/mnt/disk1/domains/LWT`（或 `/mnt/cache/...`） | `xfs` / `btrfs` / `zfs` | **阵列硬盘 / 缓存池** | 持久化落盘，不碰 U 盘，重启保留 | 持久化工作区（`works/`）、Agent 配置（`.agents/`）等业务数据 |

### 常见误区澄清

- **Q：在 Unraid 上挂载 `/lwt:/lwt` 会导致 U 盘频繁读写吗？**
  **不会。** `/lwt` 位于 `rootfs`（内存）而非 `/boot`（U 盘），读写 `/lwt` 不会触碰启动 U 盘。
- **真正需要注意的风险**：`/lwt` 处于内存 `rootfs`（通常受宿主机内存容量限制，如 15G）。如果容器或插件向 `/lwt` 下**未挂载远端共享的本地子目录**写入大文件，会占满 `rootfs` 内存导致系统异常，且重启后数据全部丢失。因此 `/lwt` 仅用于挂载网络/外部存储，持久化工作区必须落到磁盘路径（如 `/mnt/disk1/domains/LWT`）。

---

## 2. 多环境统一挂载拓扑

为了同时兼顾 Unraid 宿主机的磁盘规划与容器内路径一致性，LWT 采用**“宿主机按环境映射、容器内统一 `/data/lwt`”**的挂载策略（定义于 [`scripts/deploy-remote.ps1`](../../scripts/deploy-remote.ps1)）：

| 环境角色 | 部署参数 | 宿主机挂载映射 | 容器内持久化工作区根 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **生产 Unraid (`prod60`)** | `-Mode Official` | `/lwt:/lwt:rshared`<br>`/mnt/disk1/domains/LWT:/data/lwt:rshared`<br>`/var/docker:/var/docker:rshared`<br>`/var/lib/incus:/var/lib/incus:rshared` | `/data/lwt/works` | 保留 `/lwt` 供 SMB/FUSE 挂载传播；持久化工作区落盘到阵列盘；不在宿主机创建 `/data/lwt` |
| **开发机 (`dev70`)** | `-Mode Dev` | `/data/lwt:/data/lwt:rshared`<br>`/var/docker:/var/docker`<br>`/var/lib/incus:/var/lib/incus` | `/data/lwt/works` | 常规 Linux 宿主机直接使用 `/data/lwt` |
| **开发用 Pro (`prodfordev70`)** | `-Mode Official -ProdForDev` | `/data/lwt:/data/lwt:rshared`<br>`/var/docker:/var/docker:rshared`<br>`/var/lib/incus:/var/lib/incus:rshared` | `/data/lwt/works` | 与 `dev70` 共享宿主机 `/data/lwt` |

- **可覆盖约定**：如其他 Unraid 宿主机希望落盘到缓存池（例如 `/mnt/cache/appdata/lwt`），在对应环境文件（如 `env/.env.prod.60`）中设置 `LWT_DATA_HOST_DIR`，并将该路径加入 `scripts/start-existing-containers.sh` 白名单即可，无需修改容器内任何应用或插件代码。

---

## 3. `rshared` 传播与宿主机重启自启注意事项

1. **共享挂载白名单同步**：
   - `scripts/start-existing-containers.sh` 的 `prepare_mounts()` 对所有 `rshared` 挂载源实施白名单校验（当前允许 `/data/lwt`、`/lwt`、`/mnt/disk1/domains/LWT`、`/var/docker`、`/var/lib/incus`）。
   - 新增或变更宿主机持久化路径时，必须同步更新白名单，否则部署阶段 `Initialize-ContainerMounts` 或宿主机重启自启容器会因 `Unexpected shared mount source` 失败。
2. **源路径不能是符号链接**：
   - `prepare_mounts()` 会校验 `readlink -f -- "$path" == "$path"`，确保对真实挂载点执行 `mount --bind` 与 `mount --make-rshared`。在 Unraid 上应使用真实磁盘路径（如 `/mnt/disk1/domains/LWT`），避免传入经由软链中转的路径。
3. **脚本换行符（LF）**：
   - `scripts/start-existing-containers.sh` 在 Windows 开发机修改后必须保持 LF 换行，防止在 Unraid Linux 上执行报错。
4. **阵列就绪时序**：
   - `/mnt/disk1/...` 属于 Unraid 阵列卷，仅在 **Array Started** 之后才挂载就绪。宿主机开机自启 LWT 容器（或调用 `start-existing-containers.sh`）应安排在阵列启动完成后，切勿在 `/boot/config/go` 早期阵列尚未挂载时拉起容器，否则 Docker 会在内存 `rootfs` 上自动创建一个同名的空 `/mnt/disk1/domains/LWT` 目录导致数据不可见。

---

## 4. 插件工作区与私有状态分离经验（DSH 案例）

在 Unraid / Linux 容器内运行带独立 Web 工作台的微服务插件（如 `plugins/dsh`）时，需明确区分三层目录语义，避免出现“进程 `cwd` 是 `/data/lwt/works`，但界面工作区跑到插件卷目录”的问题：

- **共享工作区根（`workspacesRoot` / `HOME` / `USERPROFILE` / 进程 `cwd`）**：统一指向容器内 `/data/lwt/works`（在 Unraid 上实际落盘到 `/mnt/disk1/domains/LWT/works`），让插件 UI 目录选择器、新建工作区与 headless 任务默认落盘到共享持久化目录。
- **插件私有状态目录（`DSH_HOME` / `XDG_CONFIG_HOME` / `XDG_DATA_HOME`）**：保持在插件独立数据卷内（`/app/data/plugins_data/volumes/<id>/home`），避免凭据、会话密钥、配置碎片污染共享工作区。
- **回退可观测与自愈**：当旧卷 `config.json` 曾因未挂载共享根而持久化了卷内回退路径（`/app/data/plugins_data/volumes/<id>/workspaces`）时，一旦 `/data/lwt/works` 就绪应自动恢复到共享工作区，同时保留用户显式指定的自定义目录；若发生回退则显式打印告警日志，避免静默掩盖挂载缺失。

---

## 5. 快速自检命令（只读）

部署或调整 Unraid 挂载后，可通过以下只读命令核验介质与挂载一致性：

```bash
# 1. 核验各路径对应的底层设备与文件系统（确认 /lwt 不在 /boot，/mnt/disk1/domains/LWT 在阵列盘）
df -Th / /lwt /boot /mnt/disk1/domains/LWT

# 2. 核验目标路径不是软链
readlink -f /mnt/disk1/domains/LWT

# 3. 核验生产容器实际挂载与传播属性
docker inspect -f '{{range .Mounts}}{{println .Type .Source .Destination .Propagation}}{{end}}' linuxwebtool

# 4. 核验容器内共享工作区可读写且与宿主机共享
docker exec linuxwebtool ls -ld /lwt /data/lwt /data/lwt/works /data/lwt/.agents
```
