/**
 * 系统设置 — 快捷键配置页签。
 *
 * - 统一管理全部 5 项全局快捷键（文件管理、Web 终端、AI 助手、全局快捷托盘、全局快搜）；
 * - 支持按键录制、冲突拦截、浏览器保留键提示、禁用清空、单项/全部恢复默认；
 * - 文件管理与 Web 终端支持选择默认打开方式（整页跳转 / 原地浮窗）；
 * - 所有更改通过 ui.shortcuts 写入后端 SQLite 并同步至多设备与多标签页。
 */
import { computed, defineComponent, onBeforeUnmount, onMounted, ref } from 'vue';
import AppIcon from '../AppIcon.js';
import { toast } from '../../store/toast.js';
import {
  SHORTCUT_DEFAULTS,
  formatShortcut,
  loadShortcuts,
  recordShortcutFromEvent,
  resetAllShortcuts,
  resetShortcut,
  setIgnoreAltInTerminal,
  setShortcutMode,
  setShortcutsPaused,
  shortcutsState,
  updateShortcut,
} from '../../store/shortcuts.js';

export default defineComponent({
  name: 'SettingsShortcutsTab',
  components: { AppIcon },
  setup() {
    const recordingId = ref('');
    const recordError = ref('');
    const items = computed(() => SHORTCUT_DEFAULTS.map((meta) => {
      const binding = shortcutsState.bindings[meta.id] || '';
      const isDefault = binding === meta.defaultKey && (!meta.supportsMode || shortcutsState.modes[meta.id] === meta.defaultMode);
      return {
        ...meta,
        binding,
        displayKey: binding ? formatShortcut(binding) : '未绑定',
        defaultDisplayKey: formatShortcut(meta.defaultKey),
        mode: meta.supportsMode ? (shortcutsState.modes[meta.id] || meta.defaultMode) : 'page',
        isDefault,
        hasAltReadlineHint: (meta.id === 'files' || meta.id === 'terminal') && /^Alt\+Key[FBD]$/.test(binding),
      };
    }));

    function stopRecording() {
      recordingId.value = '';
      recordError.value = '';
      setShortcutsPaused(false);
    }

    function startRecording(id) {
      if (recordingId.value === id) {
        stopRecording();
        return;
      }
      recordingId.value = id;
      recordError.value = '';
      setShortcutsPaused(true);
    }

    async function handleRecordKeydown(event) {
      if (!recordingId.value) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      event.stopImmediatePropagation?.();

      const targetId = recordingId.value;
      const parsed = recordShortcutFromEvent(event);
      if (parsed.pending) return;
      if (parsed.cancel) {
        stopRecording();
        return;
      }
      if (parsed.error) {
        recordError.value = parsed.error;
        return;
      }
      const nextBinding = parsed.clear ? '' : parsed.binding;
      const res = await updateShortcut(targetId, nextBinding);
      if (!res.ok) {
        recordError.value = res.message || '保存失败';
        toast.error(recordError.value);
        return;
      }
      stopRecording();
      toast.success(nextBinding ? `已更新快捷键：${formatShortcut(nextBinding)}` : '已禁用该快捷键');
    }

    async function clearOne(id) {
      stopRecording();
      const res = await updateShortcut(id, '');
      if (res.ok) toast.success('已禁用该快捷键');
      else toast.error(res.message || '操作失败');
    }

    async function resetOne(id) {
      stopRecording();
      const res = await resetShortcut(id);
      if (res.ok) toast.success('已恢复默认设置');
      else toast.error(res.message || '无法恢复默认');
    }

    async function resetAll() {
      stopRecording();
      const res = await resetAllShortcuts();
      if (res.ok) toast.success('已恢复全部默认快捷键');
      else toast.error(res.message || '恢复失败');
    }

    async function changeMode(id, mode) {
      const res = await setShortcutMode(id, mode);
      if (res.ok) toast.success(mode === 'overlay' ? '已切换为原地浮窗' : '已切换为整页打开');
      else toast.error(res.message || '保存失败');
    }

    async function toggleIgnoreAlt(event) {
      const checked = Boolean(event?.target?.checked);
      const res = await setIgnoreAltInTerminal(checked);
      if (!res.ok) toast.error(res.message || '保存失败');
    }

    onMounted(() => {
      loadShortcuts({ force: true });
      if (typeof window !== 'undefined') {
        window.addEventListener('keydown', handleRecordKeydown, true);
      }
    });

    onBeforeUnmount(() => {
      stopRecording();
      if (typeof window !== 'undefined') {
        window.removeEventListener('keydown', handleRecordKeydown, true);
      }
    });

    return {
      shortcutsState,
      items,
      recordingId,
      recordError,
      startRecording,
      stopRecording,
      clearOne,
      resetOne,
      resetAll,
      changeMode,
      toggleIgnoreAlt,
    };
  },
  template: `
    <section class="panel p-4 flex flex-col gap-3 min-w-0">
      <div class="flex flex-wrap items-start justify-between gap-2">
        <div class="min-w-0">
          <h2 class="text-base font-semibold">全局快捷键</h2>
          <p class="text-xs text-fg-muted mt-1">自定义常用页面与全局工具的快捷按键，配置自动保存至服务端并跨设备同步。</p>
        </div>
        <button
          type="button"
          class="btn btn-xs hit-target inline-flex items-center gap-1 shrink-0"
          :disabled="shortcutsState.saving"
          data-shortcuts-reset-all="true"
          @click="resetAll()"
        >
          <AppIcon name="refresh" :size="13" />
          <span>全部恢复默认</span>
        </button>
      </div>

      <p v-if="shortcutsState.error" class="text-xs text-warning" role="alert">
        同步异常：{{ shortcutsState.error }}（当前已先缓存在本机浏览器）
      </p>

      <div v-if="recordingId" class="rounded-lg border border-action/50 bg-action/10 px-3 py-2 text-xs text-fg-primary flex flex-wrap items-center justify-between gap-2" role="status" data-shortcut-recording-banner="true">
        <span>请按下新的组合键（如 <kbd class="font-mono px-1 rounded bg-surface-2 border border-line-subtle">Alt+Shift+F</kbd>），按 <kbd class="font-mono px-1 rounded bg-surface-2 border border-line-subtle">Esc</kbd> 取消，按 <kbd class="font-mono px-1 rounded bg-surface-2 border border-line-subtle">Backspace</kbd> 清空禁用。</span>
        <button type="button" class="btn btn-ghost btn-xs hit-target" @click="stopRecording()">取消</button>
      </div>
      <p v-if="recordError" class="text-xs text-danger" role="alert" data-shortcut-error="true">{{ recordError }}</p>

      <div class="flex flex-col divide-y divide-line-subtle/60 border border-line-subtle/70 rounded-lg max-h-[70vh] overflow-y-auto bg-surface-1/40" data-shortcuts-list="true">
        <div
          v-for="item in items"
          :key="item.id"
          class="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0"
          :data-shortcut-row="item.id"
        >
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="text-sm font-medium text-fg-primary">{{ item.label }}</span>
              <span class="text-xs text-fg-muted font-mono">默认 {{ item.defaultDisplayKey }}</span>
            </div>
            <p class="text-xs text-fg-muted mt-0.5">{{ item.description }}</p>
            <p v-if="item.hasAltReadlineHint" class="text-xs text-warning mt-1">
              提示：终端内聚焦时 {{ item.displayKey }} 可能与 Bash / Readline 词导航快捷键冲突，可在下方开启终端避让。
            </p>
          </div>

          <div class="flex flex-wrap items-center gap-1.5 max-w-full">
            <select
              v-if="item.supportsMode"
              :value="item.mode"
              :aria-label="item.label + '打开方式'"
              class="select text-xs py-1 pr-7"
              :data-shortcut-mode="item.id"
              @change="changeMode(item.id, $event.target.value)"
            >
              <option value="page">整页打开</option>
              <option value="overlay">原地浮窗</option>
            </select>

            <button
              type="button"
              class="btn btn-xs hit-target font-mono min-w-[6rem] justify-center"
              :class="recordingId === item.id ? 'btn-primary' : (item.binding ? '' : 'text-fg-muted')"
              :aria-pressed="recordingId === item.id ? 'true' : 'false'"
              :aria-label="'修改 ' + item.label + ' 快捷键'"
              :data-shortcut-record="item.id"
              @click="startRecording(item.id)"
            >
              {{ recordingId === item.id ? '等待按键…' : item.displayKey }}
            </button>

            <button
              type="button"
              class="btn btn-ghost btn-xs hit-target"
              :disabled="!item.binding || shortcutsState.saving"
              :title="'禁用 ' + item.label + ' 快捷键'"
              :aria-label="'禁用 ' + item.label + ' 快捷键'"
              :data-shortcut-clear="item.id"
              @click="clearOne(item.id)"
            >禁用</button>

            <button
              type="button"
              class="btn btn-ghost btn-xs hit-target"
              :disabled="item.isDefault || shortcutsState.saving"
              :title="'恢复 ' + item.label + ' 默认设置'"
              :aria-label="'恢复 ' + item.label + ' 默认设置'"
              :data-shortcut-reset="item.id"
              @click="resetOne(item.id)"
            >重置</button>
          </div>
        </div>
      </div>

      <label class="flex items-start gap-2 pt-2 border-t border-line-subtle/60 cursor-pointer text-xs text-fg-secondary">
        <input
          type="checkbox"
          class="mt-0.5"
          :checked="shortcutsState.ignoreAltInTerminal"
          data-shortcut-ignore-alt-terminal="true"
          @change="toggleIgnoreAlt($event)"
        />
        <span>在 Web 终端获得焦点时忽略 <kbd class="font-mono px-1 rounded bg-surface-2 border border-line-subtle">Alt+*</kbd> 全局快捷键（保留 Bash / Vim / Readline 组合键体验）</span>
      </label>

      <p class="text-xs text-fg-muted">
        说明：输入框、文本框与编辑区域内自动屏蔽全局快捷键；Mac 设备上 <kbd class="font-mono px-1 rounded bg-surface-2 border border-line-subtle">⌘</kbd> 对应 Windows / Linux 的 <kbd class="font-mono px-1 rounded bg-surface-2 border border-line-subtle">Ctrl</kbd>，按键按物理键位匹配，不受 Option 特殊字符影响。
      </p>
    </section>
  `,
});
