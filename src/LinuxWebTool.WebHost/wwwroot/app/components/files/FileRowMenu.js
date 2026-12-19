import { defineComponent, onBeforeUnmount, onMounted, ref } from 'vue';

export default defineComponent({
  name: 'FileRowMenu',
  props: {
    show: { type: Boolean, default: false },
    entry: { type: Object, default: null },
    anchorRect: { type: Object, default: null },
    isArchive: { type: Boolean, default: false },
    isReadOnly: { type: Boolean, default: false },
    virtualRoot: { type: Boolean, default: false },
    canPasteHere: { type: Boolean, default: false },
  },
  emits: ['close', 'copy', 'cut', 'move', 'paste-into', 'link', 'compress', 'extract', 'properties', 'rename', 'remove'],
  setup(props, { emit }) {
    const menuRef = ref(null);

    function styleOf() {
      const r = props.anchorRect;
      const w = 176;
      const h = 290;
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
      const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
      if (!r) return { right: '16px', top: '80px', width: `${w}px` };
      const left = Math.max(8, Math.min(vw - w - 8, (r.right ?? 0) - w));
      const top = (r.bottom ?? 0) + h > vh - 8 ? Math.max(8, (r.top ?? 0) - h) : (r.bottom ?? 0) + 4;
      return { left: `${left}px`, top: `${top}px`, width: `${w}px` };
    }

    function onKeydown(e) {
      if (props.show && e.key === 'Escape') emit('close');
    }

    onMounted(() => { window.addEventListener('keydown', onKeydown); });
    onBeforeUnmount(() => { window.removeEventListener('keydown', onKeydown); });

    const fire = (evt) => { emit(evt, props.entry); emit('close'); };
    return { menuRef, styleOf, fire };
  },
  template: `
    <Teleport to="body">
      <div v-if="show && entry" class="fixed inset-0 z-modal" role="dialog" aria-modal="true" :aria-label="'操作菜单 ' + entry.name" @click.self="$emit('close')">
        <div
          ref="menuRef"
          role="menu"
          class="fixed panel bg-surface-1 border border-line-strong/80 shadow-2xl rounded-lg p-1 flex flex-col gap-0.5 text-xs"
          :style="styleOf()"
          @click.stop
        >
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary disabled:opacity-40" :disabled="virtualRoot" @click="fire('copy')">复制</button>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('cut')">剪切</button>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('move')">移动到…</button>
          <button v-if="entry.isDirectory && canPasteHere" type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-action-soft disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('paste-into')">粘贴到此目录</button>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('link')">创建链接…</button>
          <div class="my-0.5 border-t border-line-subtle/60"></div>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('compress')">压缩…</button>
          <button v-if="isArchive" type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-action-soft disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('extract')">解压…</button>
          <div class="my-0.5 border-t border-line-subtle/60"></div>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary" @click="fire('properties')">属性…</button>
          <div class="my-0.5 border-t border-line-subtle/60"></div>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-action/15 text-fg-primary disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('rename')">重命名</button>
          <button type="button" role="menuitem" class="w-full text-left px-2.5 py-1.5 rounded hover:bg-danger/15 text-danger disabled:opacity-40" :disabled="virtualRoot || isReadOnly" @click="fire('remove')">删除</button>
        </div>
      </div>
    </Teleport>
  `,
});
