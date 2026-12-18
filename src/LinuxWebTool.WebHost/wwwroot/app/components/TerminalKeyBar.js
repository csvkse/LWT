import { defineComponent, ref, computed, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { KEY_ROWS, resolveKeySequence, isModifierItem } from '../utils/terminalKeys.js';
import AppIcon from './AppIcon.js';

/**
 * 移动端终端软键栏：纯展示组件。
 * - 不持有终端实例，不读存储，不直接发送网络消息；
 * - 修饰键状态由宿主视图持有，经 props 传入，交互经事件回传。
 */
export default defineComponent({
  name: 'TerminalKeyBar',
  components: { AppIcon },
  props: {
    modifiers: {
      type: Object,
      default: () => ({ ctrl: false, alt: false, shift: false }),
    },
    // 宿主注入：按键瞬间返回终端是否处于应用光标键模式（DECCKM），必须实时读取
    applicationCursorKeysGetter: { type: Function, default: null },
    disabled: { type: Boolean, default: false },
  },
  emits: ['key', 'toggle-modifier', 'paste'],
  setup(props, { emit }) {
    const showPaste = ref(false);
    const expanded = ref(false);
    const pasteDraft = ref('');
    const rootEl = ref(null);
    let sizeObserver = null;

    const primaryRow = KEY_ROWS[0] || [];
    const detailRows = KEY_ROWS.slice(1);

    const modifierState = computed(() => props.modifiers || {});

    function isActive(item) {
      if (!isModifierItem(item)) return false;
      return Boolean(modifierState.value[item.modifier]);
    }

    function readApplicationCursorKeys() {
      try {
        return Boolean(props.applicationCursorKeysGetter && props.applicationCursorKeysGetter());
      } catch {
        return false;
      }
    }

    function press(item) {
      if (props.disabled || !item) return;
      if (isModifierItem(item)) {
        emit('toggle-modifier', item.modifier);
        return;
      }
      const sequence = resolveKeySequence(item, {
        applicationCursorKeys: readApplicationCursorKeys(),
        ctrl: Boolean(modifierState.value.ctrl),
        alt: Boolean(modifierState.value.alt),
        shift: Boolean(modifierState.value.shift),
      });
      if (sequence) emit('key', sequence);
    }

    // ==================== 长按连发 ====================
    // 仅对方向键与 Del 生效：修饰键长按会不停地切换状态，文本键长按意义不大。
    const REPEAT_DELAY = 400;
    const REPEAT_INTERVAL = 60;
    const REPEATABLE = new Set(['left', 'up', 'down', 'right', 'del']);
    let repeatTimer = null;
    let repeatInterval = null;

    function stopRepeat() {
      if (repeatTimer) { clearTimeout(repeatTimer); repeatTimer = null; }
      if (repeatInterval) { clearInterval(repeatInterval); repeatInterval = null; }
    }

    function onKeyDown(item, event) {
      if (props.disabled || !item) return;
      // 阻止长按选中文字并保持终端焦点；按钮本身不接管焦点
      if (event && event.cancelable) event.preventDefault();
      if (isModifierItem(item)) { press(item); return; }
      press(item);
      if (!REPEATABLE.has(item.id)) return;
      stopRepeat();
      repeatTimer = setTimeout(() => {
        repeatInterval = setInterval(() => press(item), REPEAT_INTERVAL);
      }, REPEAT_DELAY);
    }

    function onKeyUp() {
      stopRepeat();
    }

    onBeforeUnmount(stopRepeat);

    function toggleExpanded() {
      expanded.value = !expanded.value;
      if (!expanded.value) {
        showPaste.value = false;
        pasteDraft.value = '';
      }
      nextTick(publishHeight);
    }

    function togglePaste() {
      showPaste.value = !showPaste.value;
      if (!showPaste.value) pasteDraft.value = '';
      nextTick(publishHeight);
    }

    function commitPaste() {
      const text = pasteDraft.value;
      if (!text) { togglePaste(); return; }
      emit('paste', text);
      pasteDraft.value = '';
      showPaste.value = false;
    }

    // 把键栏实际占用高度写入 CSS 变量，宿主用 .terminal-keybar-space 预留底部空间，
    // 避免终端末行被固定键栏覆盖；字号或行数变化时自动跟随。
    function publishHeight() {
      const el = rootEl.value;
      if (!el || typeof document === 'undefined') return;
      const height = el.offsetHeight;
      if (height > 0) document.documentElement.style.setProperty('--kb-bar-height', `${height}px`);
    }

    onMounted(() => {
      publishHeight();
      if (typeof ResizeObserver === 'function' && rootEl.value) {
        sizeObserver = new ResizeObserver(publishHeight);
        sizeObserver.observe(rootEl.value);
      }
    });

    onBeforeUnmount(() => {
      if (sizeObserver) { sizeObserver.disconnect(); sizeObserver = null; }
      if (typeof document !== 'undefined') document.documentElement.style.removeProperty('--kb-bar-height');
    });

    return {
      rootEl,
      primaryRow,
      detailRows,
      expanded,
      showPaste,
      pasteDraft,
      isActive,
      press,
      onKeyDown,
      onKeyUp,
      toggleExpanded,
      togglePaste,
      commitPaste,
    };
  },
  template: `
    <div ref="rootEl" class="terminal-keybar" :data-expanded="expanded ? 'true' : 'false'">
      <div v-if="showPaste" class="terminal-keybar-paste">
        <textarea
          v-model="pasteDraft"
          class="input terminal-keybar-textarea"
          rows="2"
          placeholder="长按此处，使用系统菜单粘贴，然后点“插入”"
          aria-label="粘贴内容"
        ></textarea>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" class="btn btn-xs btn-primary" @mousedown.prevent @click="commitPaste()">插入</button>
          <button type="button" class="btn btn-xs" @click="togglePaste()">取消</button>
        </div>
      </div>

      <div class="terminal-keybar-rows">
        <!-- 默认单行：10 个高频常用键 + 右侧固定详情开关（375px 零裁切） -->
        <div class="flex items-center gap-1" data-testid="keybar-primary-row">
          <div class="terminal-keybar-row flex-1 min-w-0">
            <button
              v-for="item in primaryRow"
              :key="item.id"
              type="button"
              class="terminal-key"
              :class="{ 'terminal-key-active': isActive(item), 'terminal-key-modifier': item.kind === 'modifier' }"
              :disabled="disabled"
              :aria-pressed="isActive(item) ? 'true' : 'false'"
              :title="item.title || item.label"
              :aria-label="item.title || item.label"
              :data-key="item.id"
              @pointerdown.prevent="onKeyDown(item, $event)"
              @pointerup="onKeyUp()"
              @pointercancel="onKeyUp()"
              @pointerleave="onKeyUp()"
              @keydown.enter.prevent="onKeyDown(item, $event)"
              @keyup.enter="onKeyUp()"
              @keydown.space.prevent="onKeyDown(item, $event)"
              @keyup.space="onKeyUp()"
            >{{ item.label }}</button>
          </div>
          <button
            type="button"
            data-testid="keybar-toggle-detail"
            class="terminal-key terminal-key-modifier !flex-none !min-w-0 w-7 shrink-0 whitespace-nowrap"
            :class="{ 'terminal-key-active': expanded }"
            :aria-expanded="expanded ? 'true' : 'false'"
            :title="expanded ? '收起扩展键位' : '展开更多键位与粘贴'"
            :aria-label="expanded ? '收起扩展键位' : '展开更多键位与粘贴'"
            @mousedown.prevent
            @click="toggleExpanded()"
          ><AppIcon :name="expanded ? 'chevron-down' : 'more'" :size="14" /></button>
        </div>

        <!-- 详情展开区：6 列自适应网格，10 个扩展键 + 2 列宽「粘贴」完整排满、零横向裁切 -->
        <div v-if="expanded" class="max-h-[40vh] overflow-y-auto pt-0.5">
          <div
            v-for="(row, rowIndex) in detailRows"
            :key="'kd-' + rowIndex"
            class="grid grid-cols-6 gap-1"
            data-testid="keybar-detail-row"
          >
            <button
              v-for="item in row"
              :key="item.id"
              type="button"
              class="terminal-key !min-w-0 w-full"
              :class="{ 'terminal-key-active': isActive(item), 'terminal-key-modifier': item.kind === 'modifier' }"
              :disabled="disabled"
              :aria-pressed="isActive(item) ? 'true' : 'false'"
              :title="item.title || item.label"
              :aria-label="item.title || item.label"
              :data-key="item.id"
              @pointerdown.prevent="onKeyDown(item, $event)"
              @pointerup="onKeyUp()"
              @pointercancel="onKeyUp()"
              @pointerleave="onKeyUp()"
              @keydown.enter.prevent="onKeyDown(item, $event)"
              @keyup.enter="onKeyUp()"
              @keydown.space.prevent="onKeyDown(item, $event)"
              @keyup.space="onKeyUp()"
            >{{ item.label }}</button>
            <button
              v-if="rowIndex === detailRows.length - 1"
              type="button"
              class="terminal-key col-span-2 !min-w-0 w-full"
              :class="{ 'terminal-key-active': showPaste }"
              :disabled="disabled"
              @mousedown.prevent
              @click="togglePaste()"
            >粘贴</button>
            <slot v-if="rowIndex === detailRows.length - 1" name="extra"></slot>
          </div>
        </div>
      </div>
    </div>
  `,
});
