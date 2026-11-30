// 顶部导航逻辑分组（5 大核心入口）
export const NAV_GROUPS = [
  {
    key: 'overview',
    label: '概览',
    path: '/',
    isDirect: true,
  },
  {
    key: 'ops',
    label: '运维控制',
    children: [
      { path: '/remote-hosts', label: '远程主机', desc: '多协议远端服务器管理、终端与文件' },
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
    children: [
      { path: '/gateway', label: '家庭网关', desc: 'YARP 反代与网站/端口转发' },
      { path: '/frp', label: 'FRP 穿透', desc: 'ProxyByCF 隧道 / 多线路 / 302代拉' },
      { path: '/easytier', label: 'EasyTier 组网', desc: '去中心化 P2P 虚拟局域网 / 节点与路由' },
    ],
  },
  {
    key: 'security',
    label: '安全与审计',
    children: [
      { path: '/keys', label: 'API 密钥', desc: 'REST & MCP 细粒度权限凭据' },
      { path: '/history', label: '执行历史', desc: '指令运行记录与历史输出' },
      { path: '/logs', label: '系统日志', desc: '审计日志与系统服务日志' },
    ],
  },
];
