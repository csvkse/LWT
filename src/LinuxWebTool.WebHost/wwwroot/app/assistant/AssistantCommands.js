// 斜杠指令解析与常用 Prompt 预设（零 Vue 依赖，Composer 与 Session 共用）。
export const SLASH_COMMANDS = Object.freeze([
  { name: 'compact', usage: '/compact [指令]', insert: '/compact ', description: '压缩当前上下文，可附带摘要侧重点' },
  { name: 'clear', usage: '/clear', insert: '/clear', description: '清空当前对话并新建会话' },
  { name: 'mode', usage: '/mode read_only|read_write|auto_approve', insert: '/mode ', description: '切换会话权限模式' },
  { name: 'export', usage: '/export [md|json]', insert: '/export ', description: '导出当前会话（默认 Markdown）' },
  { name: 'help', usage: '/help', insert: '/help', description: '查看可用斜杠指令' },
]);

export const ASSISTANT_PRESETS = Object.freeze([
  { id: 'route', label: '查看当前页面', prompt: '帮我查看当前页面路由和主要可操作元素，简要说明我能做什么。' },
  { id: 'system', label: '系统状态巡检', prompt: '检查当前系统负载、内存和磁盘使用情况，汇总异常项。' },
  { id: 'plugins', label: '插件中心检查', prompt: '列出当前已安装插件及其运行状态，指出异常插件。' },
  { id: 'network', label: '网络与转发诊断', prompt: '检查端口转发和网络配置状态，汇总可能的问题。' },
]);

export function parseSlashCommand(raw) {
  const text = String(raw ?? '').trim();
  if (!text.startsWith('/')) return null;
  const match = text.match(/^\/([a-zA-Z_-]+)(?:\s+([\s\S]*))?$/);
  if (!match) return { isCommand: true, name: '', args: text.slice(1).trim(), known: false, usage: '', raw: text };
  const name = match[1].toLowerCase();
  const spec = SLASH_COMMANDS.find((item) => item.name === name);
  return {
    isCommand: true,
    name,
    args: String(match[2] || '').trim(),
    known: Boolean(spec),
    usage: spec?.usage || '',
    raw: text,
  };
}

export function slashHelpText() {
  return ['可用斜杠指令：', ...SLASH_COMMANDS.map((item) => `${item.usage} — ${item.description}`)].join('\n');
}

export async function executeSlashCommand(parsed, actions = {}) {
  if (!parsed || !parsed.isCommand) return false;
  if (!parsed.known) {
    actions.onError?.(`未知命令 /${parsed.name || parsed.args || ''}，输入 /help 查看可用命令`);
    return true;
  }
  if (parsed.name === 'help') actions.onHelp?.();
  else if (parsed.name === 'clear') await actions.onClear?.();
  else if (parsed.name === 'compact') await actions.onCompact?.(parsed.args);
  else if (parsed.name === 'mode') await actions.onMode?.(parsed.args);
  else if (parsed.name === 'export') await actions.onExport?.(parsed.args);
  return true;
}
