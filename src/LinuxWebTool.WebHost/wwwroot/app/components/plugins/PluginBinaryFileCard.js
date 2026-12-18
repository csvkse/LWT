import { defineComponent } from 'vue';
import AppIcon from '../AppIcon.js';

export default defineComponent({
  name: 'PluginBinaryFileCard',
  components: { AppIcon },
  props: {
    activeFile: {
      type: String,
      required: true,
    },
    fileSizeBytes: {
      type: Number,
      default: 0,
    },
    uploading: {
      type: Boolean,
      default: false,
    },
  },
  emits: ['download', 'replace'],
  setup() {
    function formatSize(bytes) {
      if (!bytes || bytes <= 0) return '0 B';
      const k = 1024;
      const sizes = ['B', 'KB', 'MB', 'GB'];
      const i = Math.floor(Math.log(bytes) / Math.log(k));
      return (bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1) + ' ' + sizes[i];
    }

    return {
      formatSize,
    };
  },
  template: `
    <div class="flex-1 flex flex-col items-center justify-center p-8 bg-surface-0/40 text-center">
      <div class="panel max-w-lg w-full p-6 border border-action/30 bg-surface-1/70 shadow-xl space-y-4">
        <div class="text-action flex justify-center"><AppIcon name="settings" :size="36" /></div>
        <div>
          <h3 class="text-base font-bold text-fg-primary font-mono break-all">{{ activeFile }}</h3>
          <div class="text-xs text-fg-secondary mt-1">
            大小: <span class="text-action-soft font-mono">{{ formatSize(fileSizeBytes) }}</span> ({{ fileSizeBytes.toLocaleString() }} 字节)
          </div>
        </div>

        <div class="p-3 rounded bg-surface-0/80 border border-line-subtle text-left text-xs text-fg-secondary space-y-1.5 leading-relaxed">
          <div class="flex items-center gap-1.5 text-action-soft font-medium">
            <AppIcon name="bulb" :size="16" />
            <span>动态热补丁说明：</span>
          </div>
          <div>• 此文件为可执行二进制程序或动态链接库，系统已自动赋予 Linux 可执行权限 (0755)。</div>
          <div>• 您可以通过【上传替换】直接更新插件核心二进制，<strong>无需重新构建 Docker 镜像或重建容器</strong>。</div>
          <div>• 替换后仅需在插件列表点击【重启】即可立即生效最新编译的二进制程序。</div>
        </div>

        <div class="flex items-center justify-center gap-3 pt-2">
          <button
            type="button"
            class="btn btn-secondary btn-xs flex items-center gap-2"
            @click="$emit('download')"
          >
            <span><AppIcon name="download" :size="14" /></span>
            <span>下载二进制文件</span>
          </button>
          <button
            type="button"
            class="btn btn-primary btn-xs flex items-center gap-2 shadow-lg shadow-md"
            :disabled="uploading"
            @click="$emit('replace')"
          >
            <span><AppIcon name="upload" :size="16" /></span>
            <span>{{ uploading ? '上传替换中...' : '上传替换 (热更)' }}</span>
          </button>
        </div>
      </div>
    </div>
  `,
});
