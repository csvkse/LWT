import { defineComponent, toRef } from 'vue';
import { useFileTree } from '../../utils/fileTree.js';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginFileTree',
  components: { AppIcon },
  props: {
    fileList: {
      type: Array,
      default: () => [],
    },
    activeFile: {
      type: String,
      default: '',
    },
    uploading: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['select', 'upload'],
  setup(props, { emit }) {
    const fileListRef = toRef(props, 'fileList');
    const activeFileRef = toRef(props, 'activeFile');
    const { visibleNodes, toggleFolder, expandAll, collapseAll } = useFileTree(fileListRef, activeFileRef);

    function onNodeClick(node) {
      if (!node) return;
      if (node.isDir) {
        toggleFolder(node.fullPath);
      } else {
        emit('select', node.fullPath);
      }
    }

    return {
      visibleNodes,
      onNodeClick,
      expandAll,
      collapseAll,
    };
  },
  template: `
    <div class="w-64 shrink-0 bg-surface-0 border-r border-line-subtle/60 flex flex-col overflow-hidden">
      <!-- 头部操作栏 -->
      <div class="px-2.5 py-1.5 bg-surface-1/80 border-b border-line-subtle/40 flex items-center justify-between shrink-0">
        <span class="text-xs font-semibold text-fg-secondary uppercase tracking-wider flex items-center gap-1">
          <AppIcon name="folder" :size="16" />
          <span>文件 ({{ fileList.length }})</span>
        </span>
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="btn-ghost text-xs px-1.5 py-0.5 text-action hover:text-action-soft font-medium"
            title="上传新文件到当前插件"
            :disabled="uploading"
            @click="$emit('upload')"
          >
            + 上传
          </button>
          <button
            type="button"
            class="btn-ghost text-xs px-1 py-0.5 text-fg-secondary hover:text-action-soft"
            title="展开全部目录"
            @click="expandAll()"
          >
            展开
          </button>
          <button
            type="button"
            class="btn-ghost text-xs px-1 py-0.5 text-fg-secondary hover:text-action-soft"
            title="折叠除当前文件外的所有目录"
            @click="collapseAll()"
          >
            收起
          </button>
        </div>
      </div>

      <!-- 树节点列表（自适应滚动） -->
      <div class="flex-1 min-h-0 overflow-y-auto list-viewport p-1 space-y-0.5 font-mono text-xs select-none">
        <div v-if="visibleNodes.length === 0" class="p-3 text-center text-fg-muted text-xs italic">
          暂无文件
        </div>
        <button
          v-for="node in visibleNodes"
          :key="node.fullPath"
          type="button"
          class="w-full flex items-center text-left py-1 px-1.5 rounded transition-colors group"
          :class="node.isDir
            ? 'text-fg-secondary hover:bg-surface-1/80 font-medium'
            : (activeFile === node.fullPath
              ? 'bg-action/20 text-action-soft font-semibold'
              : 'text-fg-secondary hover:bg-surface-1/80 hover:text-fg-primary')"
          :style="{ paddingLeft: (node.depth * 14 + 6) + 'px' }"
          @click="onNodeClick(node)"
        >
          <span v-if="node.isDir" class="w-3 text-center text-xs text-fg-muted group-hover:text-action shrink-0 mr-1">
            <AppIcon :name="node.isExpanded ? 'chevron-down' : 'chevron-right'" :size="14" />
          </span>
          <span v-else class="w-3 shrink-0 mr-1"></span>
          <span class="mr-1.5 text-xs shrink-0 select-none">{{ node.icon }}</span>
          <span class="truncate flex-1" :title="node.fullPath">{{ node.name }}</span>
          <span v-if="node.isDir" class="text-xs text-fg-muted font-normal ml-1 shrink-0">
            ({{ node.childCount }})
          </span>
        </button>
      </div>
    </div>
  `,
});
