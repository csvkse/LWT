// 媒体预览路由壳层：按媒体类型分发至图片/视频/音频/PDF 子面板，并统一授权地址缓存。
import { computed, defineComponent, ref, watch } from 'vue';
import { buildAuthorizedUrl } from '../../api/client.js';
import { API } from '../../config.js';
import EmptyState from '../EmptyState.js';
import AudioPreviewPane from './AudioPreviewPane.js';
import ImagePreviewPane from './ImagePreviewPane.js';
import PdfPreviewPane from './PdfPreviewPane.js';
import VideoPlayerPane from './VideoPlayerPane.js';

export default defineComponent({
  name: 'MediaPreviewPane',
  components: { AudioPreviewPane, EmptyState, ImagePreviewPane, PdfPreviewPane, VideoPlayerPane },
  props: {
    filePath: { type: String, default: '' },
    fileName: { type: String, default: '' },
    target: { type: String, default: 'container' },
    mediaKind: { type: String, default: '' },
    siblings: { type: Array, default: () => [] },
    isFullscreen: { type: Boolean, default: false },
  },
  emits: ['download', 'select-entry', 'transcode', 'toggle-fullscreen', 'controls-change'],
  setup(props, { emit }) {
    const mediaCache = { key: '', url: '' };
    function resolveMediaUrl() {
      const target = props.target || 'container';
      const key = `${target}|${props.filePath || ''}`;
      if (mediaCache.key !== key) {
        mediaCache.key = key;
        mediaCache.url = buildAuthorizedUrl(API.files.download, { path: props.filePath, target, inline: true });
      }
      return mediaCache.url;
    }
    // 仅按 filePath/target 缓存授权地址，避免 JWT 续约刷新 auth.token 触发视频/音频重载。
    const mediaUrl = ref(resolveMediaUrl());
    watch(() => [props.target, props.filePath], () => { mediaUrl.value = resolveMediaUrl(); });
    const siblingIndex = computed(() => (props.siblings || []).findIndex((item) => item && item.path === props.filePath));
    const siblingTotal = computed(() => (props.siblings || []).length);
    return {
      mediaUrl, siblingIndex, siblingTotal,
      emitDownload: () => emit('download'),
      onSelectEntry: (entry) => emit('select-entry', entry),
    };
  },
  template: `
    <div class="w-full h-full min-h-0 flex flex-col overflow-hidden">
      <PdfPreviewPane v-if="mediaKind === 'pdf'" :file-path="filePath" :target="target" :media-url="mediaUrl" :is-fullscreen="isFullscreen" @download="emitDownload()" @toggle-fullscreen="$emit('toggle-fullscreen')" />
      <ImagePreviewPane v-else-if="mediaKind === 'image'" :file-path="filePath" :file-name="fileName" :target="target" :media-url="mediaUrl" :siblings="siblings" :is-fullscreen="isFullscreen" @download="emitDownload()" @select-entry="onSelectEntry($event)" @toggle-fullscreen="$emit('toggle-fullscreen')" @controls-change="$emit('controls-change', $event)" />
      <div v-else-if="mediaKind === 'video'" class="w-full h-full min-h-0 flex items-center justify-center p-2 sm:p-3 overflow-hidden">
        <VideoPlayerPane :file-path="filePath" :file-name="fileName" :target="target" :media-url="mediaUrl" :siblings="siblings" :sibling-index="siblingIndex" :sibling-total="siblingTotal" :is-fullscreen="isFullscreen" @download="emitDownload()" @select-entry="onSelectEntry($event)" @transcode="$emit('transcode')" />
      </div>
      <AudioPreviewPane v-else-if="mediaKind === 'audio'" :file-path="filePath" :file-name="fileName" :target="target" :media-url="mediaUrl" @download="emitDownload()" />
      <div v-else class="flex-1 min-h-0 flex items-center justify-center p-4">
        <EmptyState icon="file" title="不支持的媒体类型" description="当前文件不是受支持的媒体类型，可前往转码转换格式，或切换打开方式与下载查看。" action-label="前往转码" @action="$emit('transcode')" />
      </div>
    </div>
  `,
});
