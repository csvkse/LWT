// 顶部导航逻辑分组（桌面端 5 大核心入口，顺序与既有行为保持一致）
export const NAV_GROUPS = [
  {
    key: 'overview',
    label: '概览',
    icon: 'home',
    path: '/',
    isDirect: true,
  },
  {
    key: 'ops',
    label: '运维控制',
    icon: 'ops',
    collectionPath: '/ops',
    children: [
      { path: '/remote-hosts', label: '远程主机', desc: '多协议远端服务器管理、终端与文件' },
      { path: '/nodes', label: '远程节点', desc: '纳管 LWT 节点、全局切换与局域网自动扫描' },
      { path: '/terminal', label: 'Web 终端', desc: '网页交互式 PTY 终端会话' },
      { path: '/commands', label: '指令管理', desc: 'Linux 常用脚本库与执行' },
      { path: '/workflows', label: '工作流编排', desc: '串并行流水线与多活动编排' },
      { path: '/schedules', label: '定时任务', desc: 'Quartz Cron 周期调度' },
      { path: '/services', label: '服务运维', desc: 'Systemd、Docker 容器与 Linux 系统服务' },
      { path: '/plugins', label: '插件中心', desc: '轻量脚本扩展与常驻微服务守护进程' },
      { path: '/system', label: '系统监控', desc: 'CPU / 内存 / 磁盘 / 进程' },
    ],
  },
  {
    key: 'storage',
    label: '存储与媒体',
    icon: 'folder',
    collectionPath: '/storage',
    children: [
      { path: '/files', label: '文件管理', desc: '在线浏览、编辑与上传下载' },
      { path: '/mounts', label: '挂载管理', desc: 'SMB / WebDAV / Rclone 挂载' },
      { path: '/backup-sync', label: '备份与同步', desc: '文件夹直接镜像与增量多版本快照' },
      { path: '/transcode', label: '媒体转码', desc: 'FFmpeg 硬件加速队列转码' },
    ],
  },
  {
    key: 'network',
    label: '网络与穿透',
    icon: 'network',
    collectionPath: '/network',
    children: [
      { path: '/gateway', label: '家庭网关', desc: 'YARP 反代与网站/端口转发' },
      { path: '/frp', label: 'FRP 穿透', desc: 'ProxyByCF 隧道 / 多线路 / 302代拉' },
      { path: '/easytier', label: 'EasyTier 组网', desc: '去中心化 P2P 虚拟局域网 / 节点与路由' },
    ],
  },
  {
    key: 'security',
    label: '安全与设置',
    icon: 'key',
    collectionPath: '/security',
    children: [
      { path: '/settings', label: '系统设置', desc: '本机被纳管令牌、在线更新、账号安全与外观' },
      { path: '/keys', label: 'API 密钥', desc: 'REST & MCP 细粒度权限凭据' },
      { path: '/history', label: '执行历史', desc: '指令运行记录与历史输出' },
      { path: '/logs', label: '系统日志', desc: '审计日志与系统服务日志' },
    ],
  },
];

/**
 * 移动端底部导航（4 个一级目的地，Hick 定律：21 项导航降为 4 项）。
 *
 * direct 型条目直达对应视图；matches 列出该目的地收纳的二级路径，
 * 保证在子页面时底部 Tab 仍保持激活。collection 型条目进入分组集合页。
 */
export const PRIMARY_TABS = [
  { key: 'overview', label: '概览', icon: 'home', path: '/', kind: 'direct' },
  {
    key: 'apps',
    label: '应用',
    icon: 'puzzle',
    path: '/plugins',
    kind: 'direct',
    matches: ['/plugins', '/workflows', '/schedules', '/transcode'],
  },
  {
    key: 'terminal',
    label: '终端',
    icon: 'terminal',
    path: '/terminal',
    kind: 'direct',
    matches: ['/terminal', '/files', '/commands', '/remote-hosts'],
  },
  {
    key: 'system',
    label: '系统',
    icon: 'sliders',
    path: '/system',
    kind: 'direct',
    matches: [
      '/system', '/services', '/gateway', '/frp', '/easytier', '/nodes', '/keys', '/history', '/logs',
      '/mounts', '/backup-sync', '/ops', '/network', '/storage', '/security', '/settings',
    ],
  },
];

/** 按 key 查找导航分组。 */
export function findGroup(key) {
  return NAV_GROUPS.find((group) => group.key === key) || null;
}

/** 判断路径是否属于某个分组（含集合页路径本身）。 */
export function groupContainsPath(group, path) {
  if (!group) return false;
  if (group.isDirect) return group.path === path;
  if (group.collectionPath && group.collectionPath === path) return true;
  return Array.isArray(group.children) ? group.children.some((child) => child.path === path) : false;
}

/** 按路径查找所属的桌面端分组。 */
export function findParentGroup(path) {
  return NAV_GROUPS.find((group) => groupContainsPath(group, path)) || null;
}

/** 判断移动端 tab 是否为当前激活项。 */
export function isTabActive(tab, path) {
  if (!tab) return false;
  if (tab.kind === 'direct') {
    if (path === tab.path) return true;
    return Array.isArray(tab.matches) ? tab.matches.includes(path) : false;
  }
  if (path === tab.path) return true;
  return groupContainsPath(findGroup(tab.groupKey), path);
}
