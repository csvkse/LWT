import { computed, defineComponent, onMounted, onUnmounted, reactive, ref, shallowRef } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http, httpDownload } from '../api/client.js';
import { API } from '../config.js';
import { openConfirm } from '../store/modal.js';
import { toast } from '../store/toast.js';
import FilePicker from '../components/FilePicker.js';
import AppIcon from '../components/AppIcon.js';
import {
  formatBytes, formatDuration, formatTime, transcodeModeLabel, transcodeStatusMeta, transcodeTriggerLabel,
} from '../utils/format.js';

const TABS = [
  { key: 'submit', label: '一次性转码' },
  { key: 'queue', label: '任务队列' },
  { key: 'presets', label: '转码预设' },
  { key: 'watch', label: '监听规则' },
];

// 源为文件夹时的常用媒体扩展
const SUGGESTED_PATTERNS = '.mkv,.avi,.mov,.wmv,.flv,.ts,.m2ts,.mp4';

export default defineComponent({
  name: 'TranscodeView',
  components: { AppIcon, FilePicker },
  setup() {
    const route = useRoute();
    const router = useRouter();
    function openRemoteSettings() {
      router.push({ path: '/settings', query: { tab: 'media' } });
    }
    const tab = ref('submit');
    const showMobileTools = ref(false);
    const showHardwareDetails = ref(false);
    const currentTabLabel = computed(() => (TABS.find((t) => t.key === tab.value) || {}).label || '一次性转码');
    const ffmpeg = reactive({ available: false, version: '', message: '' });
    const presets = ref([]);
    const importInput = ref(null);

    // ---- 一次性提交表单 ----
    const submitForm = reactive({
      sourcePath: '', presetId: '', customArgs: '', outputContainer: 'mp4',
      outputMode: 1, filePatterns: SUGGESTED_PATTERNS, recursive: true, outputDir: '',
      useHardwareAccel: true, hardwareBackend: 'auto', isFullCommand: false,
    });
    const submitting = ref(false);

    // ---- 队列 ----
    const jobs = shallowRef([]);
    const jobTotal = ref(0);
    const jobQuery = reactive({ page: 1, pageSize: 20, status: '' });
    const jobLoading = ref(false);
    const jobsLoaded = ref(false);
    const actJobId = ref(null);
    const commandView = reactive({ show: false, command: '', label: '', fallbackReason: '', fallbackFrom: '' });

    function showCommand(job) {
      commandView.command = job.commandLine || '';
      commandView.label = `${job.sourcePath} → ${job.outputPath || ''}`;
      commandView.fallbackReason = job.fallbackReason || '';
      commandView.fallbackFrom = job.fallbackFromCommand || '';
      commandView.show = true;
    }

    // ---- 预设编辑 ----
    const showPresetEditor = ref(false);
    const editingPresetId = ref(null);
    const presetSaving = ref(false);
    const presetForm = reactive({
      name: '', container: 'mp4', videoCodec: 'libx264', videoQuality: 23,
      audioCodec: 'aac', audioBitrate: '128k', extraArgs: '', description: '',
    });
    const presetCodecOptions = ['libx264', 'libx265', 'copy', ''];
    const presetAudioOptions = ['aac', 'libmp3lame', 'copy', ''];

    // ---- 远程转码节点配置 ----
    const remoteForm = reactive({
      enabled: false, workerUrl: '', token: '', sourceBaseUrl: '', hasToken: false, source: 'none', clearToken: false,
    });
    const remoteLoading = ref(false);
    const remoteSaving = ref(false);
    const remoteTesting = ref(false);
    const remoteTestResult = ref(null);
    const managedHosts = ref([]);
    const autoSetupForm = reactive({ remoteHostId: '', port: 18120 });
    const autoSettingUp = ref(false);

    async function loadManagedHosts() {
      const res = await http(API.remoteHosts.list, { method: 'GET' });
      if (res.ok && Array.isArray(res.data)) {
        managedHosts.value = res.data;
        if (!autoSetupForm.remoteHostId && res.data.length > 0) {
          autoSetupForm.remoteHostId = res.data[0].id;
        }
      }
    }

    async function autoSetupRemote() {
      if (!autoSetupForm.remoteHostId) return toast.error('请选择一个远程纳管节点');
      if (!remoteForm.sourceBaseUrl.trim()) fillCurrentOrigin();
      autoSettingUp.value = true;
      remoteTestResult.value = null;
      try {
        const res = await http(API.transcode.remoteConfigAutoSetup, {
          method: 'POST',
          body: {
            remoteHostId: autoSetupForm.remoteHostId,
            port: Number(autoSetupForm.port) || 18120,
            sourceBaseUrl: remoteForm.sourceBaseUrl.trim(),
          },
        });
        if (res.ok && res.data) {
          toast.success(res.data.message || '远程转码节点一键部署成功');
          if (res.data.test) remoteTestResult.value = res.data.test;
          await loadRemoteConfig();
        }
      } finally {
        autoSettingUp.value = false;
      }
    }

    async function loadRemoteConfig() {
      remoteLoading.value = true;
      try {
        const res = await http(API.transcode.remoteConfig, { method: 'GET' });
        if (res.ok && res.data) {
          remoteForm.enabled = Boolean(res.data.enabled);
          remoteForm.workerUrl = res.data.workerUrl || '';
          remoteForm.sourceBaseUrl = res.data.sourceBaseUrl || '';
          remoteForm.hasToken = Boolean(res.data.hasToken);
          remoteForm.source = res.data.source || 'none';
          remoteForm.token = '';
          remoteForm.clearToken = false;
          if (remoteForm.enabled && remoteForm.workerUrl && !remoteTestResult.value) {
            http(API.transcode.remoteConfigTest, { method: 'POST', body: {} }).then((tr) => {
              if (tr.ok && tr.data) remoteTestResult.value = tr.data;
            }).catch(() => {});
          }
        }
      } finally {
        remoteLoading.value = false;
      }
    }

    function fillCurrentOrigin() {
      if (typeof window !== 'undefined' && window.location?.origin) {
        remoteForm.sourceBaseUrl = window.location.origin;
      }
    }

    async function saveRemoteConfig() {
      remoteSaving.value = true;
      try {
        const res = await http(API.transcode.remoteConfig, {
          method: 'PUT',
          body: {
            enabled: remoteForm.enabled,
            workerUrl: remoteForm.workerUrl.trim(),
            token: remoteForm.token.trim(),
            clearToken: remoteForm.clearToken,
            sourceBaseUrl: remoteForm.sourceBaseUrl.trim(),
          },
        });
        if (res.ok) {
          toast.success(res.data?.message || '远程转码配置已保存并立即生效');
          await loadRemoteConfig();
        }
      } finally {
        remoteSaving.value = false;
      }
    }

    async function testRemoteConfig() {
      remoteTesting.value = true;
      remoteTestResult.value = null;
      try {
        const res = await http(API.transcode.remoteConfigTest, {
          method: 'POST',
          body: {
            workerUrl: remoteForm.workerUrl.trim(),
            token: remoteForm.token.trim(),
          },
        });
        if (res.ok && res.data) {
          remoteTestResult.value = res.data;
          if (res.data.ok) toast.success(`远端节点连接成功（${res.data.latencyMs} ms）`);
          else toast.error(res.data.message || '远端节点连接失败');
        }
      } finally {
        remoteTesting.value = false;
      }
    }

    // ---- 监听规则 ----
    const watchRules = ref([]);
    const showWatchEditor = ref(false);
    const editingWatchId = ref(null);
    const watchSaving = ref(false);
    const watchForm = reactive({
      name: '', watchPath: '', filePatterns: SUGGESTED_PATTERNS, presetId: '',
      outputMode: 1, recursive: true, mode: 0, pollSeconds: 300, enabled: true,
      useHardwareAccel: true, hardwareBackend: 'auto',
    });

    const loading = ref(false);
    const loadError = ref('');
    let timer = null;

    // ---- 可视化选择器 ----
    const picker = reactive({ show: false, mode: 'folder', target: '', startPath: '/' });
    function openPicker(mode, target, startPath) {
      picker.mode = mode;
      picker.target = target;
      picker.startPath = startPath || '/';
      picker.show = true;
    }
    function onPickerSelect(path) {
      picker.show = false;
      if (picker.target === 'source') {
        submitForm.sourcePath = path;
      } else if (picker.target === 'watch') {
        watchForm.watchPath = path;
      }
    }
    function onPickerClose() {
      picker.show = false;
    }

    async function loadFfmpeg() {
      const result = await http(API.transcode.detectFfmpeg);
      if (result.ok && result.data && typeof result.data.available === 'boolean') { Object.assign(ffmpeg, result.data);
      } else if (!result.ok) {
        throw new Error(result.message || 'ffmpeg 状态检测失败');
      } else {
        throw new Error('ffmpeg 检测响应格式异常');
      }
    }

    async function loadPresets() {
      const result = await http(API.transcode.presets, { method: 'GET' });
      if (result.ok && Array.isArray(result.data)) {
        presets.value = result.data;
      } else if (!result.ok) {
        throw new Error(result.message || '转码预设加载失败');
      } else {
        throw new Error('转码预设响应格式异常');
      }
    }

    async function exportPresets() {
      const result = await httpDownload(API.transcode.presetExport);
      if (result.ok) {
        toast.success(`已导出 ${presets.value.length} 个预设（${result.filename}）`);
      }
    }

    function triggerImport() {
      const input = importInput.value;
      if (input) input.click();
    }

    async function onImportFile(event) {
      const file = event.target.files && event.target.files[0];
      event.target.value = ''; // 允许重复选择同一文件
      if (!file) return;
      if (!file.name.toLowerCase().endsWith('.json')) {
        toast.error('请选择 .json 预设文件');
        return;
      }
      let items;
      try {
        const text = await file.text();
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error('文件内容不是预设数组');
        items = parsed;
      } catch (e) {
        toast.error(`预设文件解析失败：${e.message}`);
        return;
      }
      const result = await http(API.transcode.presetImport, { method: 'POST', body: items });
      if (!result.ok) return;
      if (result.data.imported > 0) {
        toast.success(`导入 ${result.data.imported} 个预设，跳过 ${result.data.skipped} 个`);
      } else {
        toast.info(result.data.skipped > 0 ? '无新预设可导入（已存在同名）' : '文件里没有可导入的预设');
      }
      await loadPresets();
    }

    let jobRefreshing = false;
    let jobPollingActive = false;

    async function loadJobs() {
      // 轮询/手动刷新重叠时保留第一个请求的结果，避免慢响应互相覆盖造成闪烁。
      if (jobRefreshing) return;
      jobRefreshing = true;
      if (!jobsLoaded.value) jobLoading.value = true;
      try {
        const result = await http(API.transcode.jobs, {
          params: {
            page: jobQuery.page, pageSize: jobQuery.pageSize,
            status: jobQuery.status, watchRuleId: undefined,
          },
        });
        if (result.ok && result.data && Array.isArray(result.data.items) && Number.isFinite(Number(result.data.total))) {
          jobs.value = result.data.items;
          jobTotal.value = Number(result.data.total);
          loadError.value = '';
        } else if (!result.ok) {
          throw new Error(result.message || '转码任务加载失败');
        } else {
          throw new Error('转码任务响应格式异常');
        }
      } catch (error) {
        loadError.value = error?.message || '转码任务加载失败';
      } finally {
        jobRefreshing = false;
        jobsLoaded.value = true;
        jobLoading.value = false;
      }
    }

    function scheduleJobRefresh(delay = 5000) {
      if (!jobPollingActive) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        await loadJobs();
        scheduleJobRefresh();
      }, delay);
    }

    async function loadWatch() {
      const result = await http(API.transcode.watchRules, { method: 'GET' });
      if (result.ok && Array.isArray(result.data)) {
        watchRules.value = result.data;
      } else if (!result.ok) {
        throw new Error(result.message || '监听规则加载失败');
      } else {
        throw new Error('监听规则响应格式异常');
      }
    }

    async function loadAll() {
      loading.value = true;
      loadError.value = '';
      try {
        const results = await Promise.allSettled([loadFfmpeg(), loadPresets(), loadJobs(), loadWatch()]);
        const failed = results.find((item) => item.status === 'rejected');
        if (failed) {
          loadError.value = failed.reason?.message || '转码页面初始化失败';
        }
      } catch (error) {
        loadError.value = error?.message || '转码页面初始化失败';
      } finally {
        loading.value = false;
      }
    }

    // ---- 一次性提交 ----
    function resetSubmit() { Object.assign(submitForm, {
        sourcePath: '', presetId: presets.value[0]?.id || '', customArgs: '', outputContainer: 'mp4',
        outputMode: 1, filePatterns: SUGGESTED_PATTERNS, recursive: true, outputDir: '',
        useHardwareAccel: true, hardwareBackend: 'auto', isFullCommand: false,
      });
    }

    async function submit() {
      if (!submitForm.sourcePath.trim()) return toast.error('请填写源文件 / 源文件夹路径');
      if (!submitForm.customArgs && !submitForm.presetId) return toast.error('请选择预设或填写自定义参数');
      // 完整命令模式仅支持单文件（含固定 -i 与输出路径，无法逐文件替换）。按文件名是否含扩展名点判断。
      if (submitForm.isFullCommand && submitForm.customArgs) {
        const base = String(submitForm.sourcePath).replace(/[/\\]+$/, '').split(/[/\\]/).pop() || '';
        if (!base.includes('.')) return toast.error('完整命令模式仅支持单文件，请改用非完整模式或选择具体文件路径');
      }
      submitting.value = true;
      try {
        const result = await http(API.transcode.submit, {
          method: 'POST',
          body: {
            sourcePath: submitForm.sourcePath,
            // 预设已展开到 customArgs（模板快照）时以 customArgs 为准，presetId 置空；未展开（手填自定义）则随 presetId
            presetId: submitForm.customArgs ? null : (submitForm.presetId || null),
            presetName: submitForm.customArgs ? (presetById(submitForm.presetId)?.name || null) : null,
            customArgs: submitForm.customArgs || null,
            outputContainer: submitForm.customArgs ? (submitForm.outputContainer || null) : null,
            outputMode: Number(submitForm.outputMode),
            filePatterns: submitForm.filePatterns || null,
            recursive: submitForm.recursive,
            outputDir: submitForm.outputDir || null,
            useHardwareAccel: submitForm.useHardwareAccel,
            hardwareBackend: submitForm.hardwareBackend,
            isFullCommand: submitForm.isFullCommand,
          },
        });
        if (result.ok) {
          toast.success(result.data.message);
          tab.value = 'queue';
          await loadJobs();
        }
      } finally {
        submitting.value = false;
      }
    }

    async function cancelJob(job) {
      actJobId.value = job.id;
      try {
        const result = await http(API.transcode.jobCancel(job.id), { method: 'POST' });
        if (result.ok) toast.success(result.data.message);
        await loadJobs();
      } finally {
        actJobId.value = null;
      }
    }

    async function retryJob(job) {
      actJobId.value = job.id;
      try {
        const result = await http(API.transcode.jobRetry(job.id), { method: 'POST' });
        if (result.ok) toast.success(result.data.message);
        await loadJobs();
      } finally {
        actJobId.value = null;
      }
    }

    function clearFinished() {
      openConfirm({
        title: '清理已完成的任务记录',
        message: '将删除所有已结束（成功/失败/取消/中断）的任务记录，日志文件保留。确定？',
        confirmText: '清理',
        danger: true,
        onConfirm: async () => {
          const result = await http(API.transcode.jobClearFinished, { method: 'POST' });
          if (result.ok) {
            toast.success(result.data.message);
            await loadJobs();
          }
        },
      });
    }

    // ---- 预设 ----
    function openPresetCreate() {
      editingPresetId.value = null;
      Object.assign(presetForm, {
        name: '', container: 'mp4', videoCodec: 'libx264', videoQuality: 23,
        audioCodec: 'aac', audioBitrate: '128k', extraArgs: '', description: '',
      });
      showPresetEditor.value = true;
    }

    function openPresetEdit(preset) {
      editingPresetId.value = preset.id;
      Object.assign(presetForm, {
        name: preset.name, container: preset.container || 'mp4',
        videoCodec: preset.videoCodec || '', videoQuality: preset.videoQuality ?? 23,
        audioCodec: preset.audioCodec || '', audioBitrate: preset.audioBitrate || '',
        extraArgs: preset.extraArgs || '', description: preset.description || '',
      });
      showPresetEditor.value = true;
    }

    async function savePreset() {
      if (!presetForm.name.trim()) return toast.error('请输入预设名称');
      if (!presetForm.container.trim()) return toast.error('请输入输出格式');
      if (presetForm.videoCodec === '' && presetForm.audioCodec === '') return toast.error('视频 / 音频至少保留一项');
      presetSaving.value = true;
      try {
        const payload = {
          name: presetForm.name,
          container: presetForm.container,
          videoCodec: presetForm.videoCodec || null,
          videoQuality: presetForm.videoQuality === '' ? null : Number(presetForm.videoQuality),
          audioCodec: presetForm.audioCodec || null,
          audioBitrate: presetForm.audioBitrate || null,
          extraArgs: presetForm.extraArgs || null,
          description: presetForm.description || null,
        };
        const result = editingPresetId.value
          ? await http(API.transcode.presetItem(editingPresetId.value), { method: 'PUT', body: payload })
          : await http(API.transcode.presets, { method: 'POST', body: payload });
        if (result.ok) {
          toast.success(editingPresetId.value ? '预设已更新' : '预设已创建');
          showPresetEditor.value = false;
          await loadPresets();
        }
      } finally {
        presetSaving.value = false;
      }
    }

    function removePreset(preset) {
      openConfirm({
        title: '删除转码预设',
        message: `确定删除预设「${preset.name}」？若被监听规则或运行中任务引用将无法删除。`,
        confirmText: '删除',
        danger: true,
        onConfirm: async () => {
          const result = await http(API.transcode.presetItem(preset.id), { method: 'DELETE' });
          if (result.ok) {
            toast.success('预设已删除');
            await loadPresets();
          }
        },
      });
    }

    // ---- 监听规则 ----
    function presetById(id) {
      return presets.value.find((p) => p.id === id);
    }

    // 硬件编码器后端 → 具体编码器家族后缀（与后端软件编码器家族映射一致）
    const SOFTWARE_FAMILY = {
      libx264: 'h264', libx265: 'hevc', libvpx: 'vp8',
      'libvpx-vp9': 'vp9', 'libaom-av1': 'av1', 'libsvtav1': 'av1',
    };
    // 后端优先级（auto 时按就绪后端 + 此顺序选）
    const BACKEND_PRIORITY = ['vaapi', 'nvenc', 'qsv', 'v4l2m2m', 'mfx', 'amf', 'videotoolbox'];
    // 后端 → 硬件全局/滤镜参数；DRI 设备路径必须复用后端探针结果，不能固定 renderD128。
    function hwBackendCode(backend) {
      const device = ffmpeg.hwBackendDevices?.[backend] || '/dev/dri/renderD128';
      return {
        vaapi: `-vaapi_device ${device} -hwaccel vaapi -vf format=nv12,hwupload`,
        nvenc: '-hwaccel cuda -hwaccel_output_format cuda',
        qsv: `-init_hw_device qsv=hw,child_device=${device} -hwaccel qsv -vf format=nv12`,
        v4l2m2m: '-hwaccel v4l2m2m',
      }[backend] || '';
    }

    /// 预测输出真实路径（复刻后端 OutputPathPlanner.Plan：替换/并存/重名避让）
    function predictOutputPath(input, container, outputMode, outputDir) {
      const ext = (container || 'mp4').trim().replace(/^\./, '') || 'mp4';
      const dir = (outputDir && outputDir.trim()) || (input.lastIndexOf('/') >= 0 ? input.slice(0, input.lastIndexOf('/') + 1) : './');
      const name = input.slice(input.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
      const base = (dir.endsWith('/') ? dir : dir + '/') + name;
      if (String(outputMode) === '0') return base + '.' + ext; // 替换模式（并存=1 见下）
      // 并存：重名避让（前端仅预测 base，实际以运行时为准）
      return base + '.' + ext;
    }

    /// 展开预设为完整 ffmpeg 命令（含 -i 输入、具体硬件编码器、输出路径）。
    /// 复刻后端 BuildFullCommand 的核心映射：硬件后端决定 -c:v 编码器类型与硬件上下文。
    function buildFullCommandFromPreset(preset, input, output, hwBackends, hwEncoders, preferredBackend, useHardwareAccel) {
      const video = (preset.videoCodec || '').trim();
      const audio = (preset.audioCodec || '').trim();
      const q = preset.videoQuality;
      const hwReady = Array.isArray(hwBackends) ? hwBackends : [];
      const hwList = Array.isArray(hwEncoders) ? hwEncoders : [];
      const pref = (preferredBackend || 'auto').trim() || 'auto';

      // 判定硬件方案：指定后端 → {family}_{backend}；auto → 就绪优先级第一个可用
      let hwCodec = null, hwCtx = '';
      const family = SOFTWARE_FAMILY[video];
      if (family && useHardwareAccel) {
        const candidates = pref === 'auto'
          ? BACKEND_PRIORITY.filter(b => hwReady.includes(b))
          : [pref];
        for (const b of candidates) {
          const codec = family + '_' + b;
          if (hwList.includes(codec)) { hwCodec = codec; hwCtx = hwBackendCode(b); break; }
        }
      }
      // 预设本身是硬件编码器（如 h264_vaapi）→ 直接用
      if (!hwCodec && /_(nvenc|vaapi|qsv|v4l2m2m|mfx|amf)$/.test(video)) {
        const b = video.slice(video.lastIndexOf('_') + 1);
        if (hwList.includes(video)) { hwCodec = video; hwCtx = hwBackendCode(b); }
      }

      const parts = ['ffmpeg', '-y'];
      if (hwCodec) {
        // 硬件全局/解码选项须在 -i 之前
        if (hwCtx) parts.push(...hwCtx.split(' '));
      }
      parts.push('-i', input);
      if (hwCodec) {
        parts.push('-c:v', hwCodec);
        if (q >= 0 && q <= 51) parts.push('-qp', String(q));
      } else if (video === '') {
        parts.push('-vn');
      } else if (video === 'copy') {
        parts.push('-c:v', 'copy');
      } else {
        parts.push('-c:v', video);
        if (q >= 0 && q <= 51) parts.push('-crf', String(q));
      }
      // 音频
      if (audio === '') parts.push('-an');
      else if (audio === 'copy') parts.push('-c:a', 'copy');
      else {
        parts.push('-c:a', audio);
        if (preset.audioBitrate) parts.push('-b:a', preset.audioBitrate);
      }
      // 容器：mp4 + 非 copy → faststart
      if (((preset.container || '').trim().toLowerCase() === 'mp4') && video !== 'copy') parts.push('-movflags', '+faststart');
      // 额外参数
      if (preset.extraArgs) parts.push(...preset.extraArgs.trim().split(/\s+/).filter(Boolean));
      // 骨架：... -progress pipe:1 -nostats <output>
      parts.push('-progress', 'pipe:1', '-nostats', output);
      return parts.join(' ');
    }

    /// 展开预设为中间段参数（不含 -i/输出/-progress），供非完整模式预填。复刻后端 BuildArgsFromPreset。
    function buildArgsFromPreset(preset, hwBackends, hwEncoders, preferredBackend, useHardwareAccel) {
      const video = (preset.videoCodec || '').trim();
      const audio = (preset.audioCodec || '').trim();
      const q = preset.videoQuality;
      const hwReady = Array.isArray(hwBackends) ? hwBackends : [];
      const hwList = Array.isArray(hwEncoders) ? hwEncoders : [];
      const pref = (preferredBackend || 'auto').trim() || 'auto';

      // 判定硬件方案（与 buildFullCommandFromPreset 一致）
      let hwCodec = null;
      const family = SOFTWARE_FAMILY[video];
      if (family && useHardwareAccel) {
        const candidates = pref === 'auto'
          ? BACKEND_PRIORITY.filter(b => hwReady.includes(b))
          : [pref];
        for (const b of candidates) {
          const codec = family + '_' + b;
          if (hwList.includes(codec)) { hwCodec = codec; break; }
        }
      }
      if (!hwCodec && /_(nvenc|vaapi|qsv|v4l2m2m|mfx|amf)$/.test(video)) {
        if (hwList.includes(video)) hwCodec = video;
      }

      const parts = [];
      if (hwCodec) {
        // 硬件滤镜段（非完整模式由 BuildWithHw 注入全局段，这里只放 -vf 与 -c:v）
        const b = hwCodec.slice(hwCodec.lastIndexOf('_') + 1);
        if (b === 'vaapi') parts.push('-vf', 'format=nv12,hwupload');
        else if (b === 'qsv') parts.push('-vf', 'format=nv12');
        parts.push('-c:v', hwCodec);
        if (q >= 0 && q <= 51) parts.push('-qp', String(q));
      } else if (video === '') {
        parts.push('-vn');
      } else if (video === 'copy') {
        parts.push('-c:v', 'copy');
      } else {
        parts.push('-c:v', video);
        if (q >= 0 && q <= 51) parts.push('-crf', String(q));
      }
      if (audio === '') parts.push('-an');
      else if (audio === 'copy') parts.push('-c:a', 'copy');
      else {
        parts.push('-c:a', audio);
        if (preset.audioBitrate) parts.push('-b:a', preset.audioBitrate);
      }
      if (((preset.container || '').trim().toLowerCase() === 'mp4') && video !== 'copy') parts.push('-movflags', '+faststart');
      if (preset.extraArgs) parts.push(...preset.extraArgs.trim().split(/\s+/).filter(Boolean));
      return parts.join(' ');
    }

    /// 选中预设 → 展开到 customArgs（模板快照，可编辑）。完整模式→完整命令；非完整→中间段参数。
    function syncPresetToArgs() {
      const preset = presetById(submitForm.presetId);
      if (!preset) return;             // 选了"使用自定义参数"或未选，不自动展开
      if (!submitForm.sourcePath) return;
      const hwCtx = { hwBackends: ffmpeg.hwBackends, hwEncoders: ffmpeg.hwEncoders, preferredBackend: submitForm.hardwareBackend, useHardwareAccel: submitForm.useHardwareAccel };
      if (submitForm.isFullCommand) {
        const output = predictOutputPath(submitForm.sourcePath, preset.container, submitForm.outputMode, submitForm.outputDir);
        submitForm.customArgs = buildFullCommandFromPreset(preset, submitForm.sourcePath, output,
          hwCtx.hwBackends, hwCtx.hwEncoders, hwCtx.preferredBackend, hwCtx.useHardwareAccel);
      } else {
        submitForm.customArgs = buildArgsFromPreset(preset,
          hwCtx.hwBackends, hwCtx.hwEncoders, hwCtx.preferredBackend, hwCtx.useHardwareAccel);
      }
    }

    function openWatchCreate() {
      editingWatchId.value = null;
      Object.assign(watchForm, {
        name: '', watchPath: '', filePatterns: SUGGESTED_PATTERNS, presetId: presets.value[0]?.id || '',
        outputMode: 1, recursive: true, mode: 0, pollSeconds: 300, enabled: true,
      });
      showWatchEditor.value = true;
    }

    function openWatchEdit(rule) {
      editingWatchId.value = rule.id;
      Object.assign(watchForm, {
        name: rule.name, watchPath: rule.watchPath, filePatterns: rule.filePatterns || SUGGESTED_PATTERNS,
        presetId: rule.presetId, outputMode: rule.outputMode,
        recursive: rule.recursive, mode: rule.mode, pollSeconds: rule.pollSeconds, enabled: rule.enabled,
      });
      showWatchEditor.value = true;
    }

    async function saveWatch() {
      if (!watchForm.name.trim()) return toast.error('请输入规则名称');
      if (!watchForm.watchPath.trim()) return toast.error('请输入监听目录');
      if (!watchForm.presetId) return toast.error('请选择转码预设');
      watchSaving.value = true;
      try {
        const payload = {
          name: watchForm.name,
          watchPath: watchForm.watchPath,
          filePatterns: watchForm.filePatterns || null,
          presetId: watchForm.presetId,
          outputMode: Number(watchForm.outputMode),
          recursive: watchForm.recursive,
          mode: Number(watchForm.mode),
          pollSeconds: Number(watchForm.pollSeconds),
          enabled: watchForm.enabled,
          useHardwareAccel: watchForm.useHardwareAccel,
          hardwareBackend: watchForm.hardwareBackend,
        };
        const result = editingWatchId.value
          ? await http(API.transcode.watchRuleItem(editingWatchId.value), { method: 'PUT', body: payload })
          : await http(API.transcode.watchRules, { method: 'POST', body: payload });
        if (result.ok) {
          toast.success(editingWatchId.value ? '监听规则已更新' : '监听规则已创建');
          showWatchEditor.value = false;
          await loadWatch();
        }
      } finally {
        watchSaving.value = false;
      }
    }

    async function toggleWatch(rule) {
      const result = await http(API.transcode.watchRuleToggle(rule.id), { method: 'POST' });
      if (result.ok) {
        toast.success(result.data.enabled ? '监听已启用' : '监听已停用');
        await loadWatch();
      }
    }

    function removeWatch(rule) {
      openConfirm({
        title: '删除监听规则',
        message: `确定删除规则「${rule.name}」？已入队的任务不受影响，正在监听的文件将停止自动转码。`,
        confirmText: '删除',
        danger: true,
        onConfirm: async () => {
          const result = await http(API.transcode.watchRuleItem(rule.id), { method: 'DELETE' });
          if (result.ok) {
            toast.success('规则已删除');
            await loadWatch();
          }
        },
      });
    }

    function isPathActive(p) {
      return jobs.value.some((j) =>
        (j.status === 0 || j.status === 1) && (j.sourcePath === p || (j.outputPath && j.outputPath === p)));
    }

    function watchStatus(rule) {
      if (!rule.enabled) return { label: '已停用', dot: 'bg-fg-muted', class: 'border-line-strong/60 text-fg-muted' };
      return { label: rule.mode === 1 ? '监听中(FSE)' : '监听中(轮询)', dot: 'bg-success', class: 'border-success/50 text-success' };
    }

    const totalPages = computed(() => Math.max(1, Math.ceil(jobTotal.value / jobQuery.pageSize)));
    function goPage(delta) {
      const next = jobQuery.page + delta;
      if (next < 1 || next > totalPages.value) return;
      jobQuery.page = next;
      loadJobs();
    }

    onMounted(() => {
      resetSubmit();
      const initialPath = typeof route.query?.path === 'string' ? route.query.path : '';
      if (initialPath) submitForm.sourcePath = initialPath;
      const initialTarget = typeof route.query?.target === 'string' ? route.query.target : '';
      if (initialTarget.startsWith('docker:')) picker.target = initialTarget;
      loadAll();
      loadRemoteConfig();
      loadManagedHosts();
      jobPollingActive = true;
      scheduleJobRefresh();
    });
    onUnmounted(() => {
      jobPollingActive = false;
      clearTimeout(timer);
      timer = null;
    });

    return { TABS, tab, ffmpeg, presets, showMobileTools, showHardwareDetails, currentTabLabel,
      picker, openPicker, onPickerSelect, onPickerClose,
      submitForm, submitting, submit, resetSubmit, syncPresetToArgs,
      jobs, jobTotal, jobQuery, jobLoading, actJobId, cancelJob, retryJob, clearFinished, goPage, totalPages,
      commandView, showCommand,
      showPresetEditor, editingPresetId, presetSaving, presetForm, openPresetCreate, openPresetEdit, savePreset, removePreset,
      presetCodecOptions, presetAudioOptions,
      exportPresets, triggerImport, onImportFile, importInput,
      watchRules, showWatchEditor, editingWatchId, watchSaving, watchForm, openWatchCreate, openWatchEdit, saveWatch, toggleWatch, removeWatch,
      remoteForm, remoteLoading, remoteSaving, remoteTesting, remoteTestResult, loadRemoteConfig, saveRemoteConfig, testRemoteConfig, fillCurrentOrigin,
      managedHosts, autoSetupForm, autoSettingUp, autoSetupRemote, openRemoteSettings,
      presetById, isPathActive, watchStatus,
      formatBytes, formatDuration, formatTime, transcodeStatusMeta, transcodeModeLabel, transcodeTriggerLabel, loading, loadError,
      loadAll, loadJobs,
    };
  },
  template: `
    <div class="flex flex-col gap-4">
      <!-- 移动端单行工具栏：当前 Tab + 切换折叠 -->
      <div class="md:hidden panel mobile-toolbar" data-testid="transcode-mobile-toolbar">
        <span class="flex-1 min-w-0 text-xs font-medium text-fg-primary truncate">{{ currentTabLabel }}</span>
        <button type="button" class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap" :class="showMobileTools ? '!border-action/50 text-action-soft bg-action/10' : ''" :aria-expanded="showMobileTools ? 'true' : 'false'" aria-controls="transcode-mobile-tabs" @click="showMobileTools = !showMobileTools">
          <AppIcon name="sliders" :size="14" /><span>切换</span>
          <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
      </div>
      <div v-if="showMobileTools" id="transcode-mobile-tabs" class="md:hidden panel p-2 flex flex-wrap gap-1.5">
        <button v-for="t in TABS" :key="t.key" class="btn btn-xs hit-target" :class="tab === t.key ? 'btn-primary' : ''" @click="tab = t.key; showMobileTools = false">{{ t.label }}</button>
      </div>
      <div class="hidden md:flex flex-wrap items-center gap-2">
        <h2 class="text-sm text-fg-secondary">FFmpeg 媒体转码</h2>
        <span v-if="ffmpeg.available" class="badge border-success/50 text-success">● ffmpeg 可用</span>
        <span v-else class="badge border-danger/50 text-danger">○ ffmpeg 不可用</span>
        <span v-if="remoteForm.enabled"
              class="badge border-success/50 text-success inline-flex items-center gap-1 cursor-pointer"
              :title="remoteTestResult && remoteTestResult.ok ? '远端节点：' + remoteForm.workerUrl + '（' + remoteTestResult.latencyMs + ' ms）· 点击前往系统设置' : '远端节点：' + remoteForm.workerUrl + ' · 点击前往系统设置'"
              @click="openRemoteSettings()">
          <AppIcon name="zap" :size="12" />
          {{ remoteTestResult && remoteTestResult.ok ? '远程转码 · ' + remoteTestResult.hardwareEncoder : '远程转码已启用' }}
        </span>
        <span v-else-if="ffmpeg.available && ffmpeg.hardwareReady"
              class="badge border-action/50 text-action-soft inline-flex items-center gap-1" title="已通过真实编码探针验证"><AppIcon name="zap" :size="12" /> 硬件加速可用</span>
        <span v-else-if="ffmpeg.available && (!ffmpeg.hwEncoders || !ffmpeg.hwEncoders.length)"
              class="badge border-line-control/40 text-fg-secondary inline-flex items-center gap-1" title="未检测到可用的硬件视频编码器（可前往「远程节点」配置远端硬编）"><AppIcon name="info" :size="12" /> 本地无硬件加速</span>
        <span v-else-if="ffmpeg.available && !ffmpeg.hardwareReady && ffmpeg.hwEncoders && ffmpeg.hwEncoders.length"
              class="badge border-warning/50 text-warning inline-flex items-center gap-1" title="编码器存在，但真实编码探针未通过"><AppIcon name="alert" :size="12" /> 硬件驱动异常</span>
        <div class="ml-auto flex gap-1">
          <button v-for="t in TABS" :key="t.key" class="btn btn-xs"
                  :class="tab === t.key ? 'btn-primary' : ''" @click="tab = t.key">{{ t.label }}</button>
        </div>
      </div>

      <div v-if="!ffmpeg.available" class="panel !border-danger/40 bg-danger/5 text-danger text-xs leading-relaxed px-4 py-3">
        未检测到 ffmpeg，转码任务将无法执行。<br />
        Docker 镜像已内置；桌面部署请安装 ffmpeg（<code class="font-mono">apt install ffmpeg</code>/<code class="font-mono">brew install ffmpeg</code>/<code class="font-mono">winget install ffmpeg</code>）
        或通过环境变量 <code class="font-mono">Media__FfmpegPath</code> 指定绝对路径。<br />
        <span v-if="ffmpeg.message" class="text-danger">{{ ffmpeg.message }}</span>
      </div>

      <div v-if="ffmpeg.available" class="panel px-3 py-1.5 text-xs text-fg-secondary">
        <button
          type="button"
          class="w-full flex items-center gap-2 py-1 text-left cursor-pointer"
          :aria-expanded="showHardwareDetails ? 'true' : 'false'"
          aria-controls="transcode-hw-details"
          data-testid="transcode-hw-summary"
          @click="showHardwareDetails = !showHardwareDetails"
        >
          <span v-if="remoteForm.enabled" class="inline-flex items-center gap-1 text-success">
            <AppIcon name="zap" :size="14" />{{ remoteTestResult && remoteTestResult.ok ? '远程硬编已接管（' + remoteTestResult.hardwareEncoder + '，本机仅作离线兜底）' : '远程转码已启用（本机仅作离线兜底）' }}
          </span>
          <span v-else-if="ffmpeg.hardwareReady" class="inline-flex items-center gap-1 text-action-soft"><AppIcon name="checkCircle" :size="14" />硬件加速可用</span>
          <span v-else-if="ffmpeg.hwEncoders && ffmpeg.hwEncoders.length" class="inline-flex items-center gap-1 text-warning"><AppIcon name="alert" :size="14" />本机硬件加速未就绪（回退软件编码）</span>
          <span v-else class="inline-flex items-center gap-1 text-fg-muted"><AppIcon name="info" :size="14" />本机无硬件加速（使用软件编码）</span>
          <span class="ml-auto shrink-0 inline-flex items-center gap-1 text-fg-muted">
            <span>{{ showHardwareDetails ? '收起' : '详情' }}</span>
            <AppIcon :name="showHardwareDetails ? 'chevron-up' : 'chevron-down'" :size="14" />
          </span>
        </button>
        <div v-if="showHardwareDetails" id="transcode-hw-details" class="pb-2 flex flex-col gap-2 border-t border-line-subtle pt-2" data-testid="transcode-hw-details">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-fg-muted">硬件加速：</span>
            <template v-if="ffmpeg.hwEncoders && ffmpeg.hwEncoders.length">
              <span class="font-mono break-all" :class="ffmpeg.hardwareReady ? 'text-action-soft' : 'text-warning'">
                {{ (ffmpeg.hardwareReady && ffmpeg.hwBackends.length ? ffmpeg.hwBackends : ffmpeg.hwEncoders).join(' · ') }}
              </span>
              <span class="text-fg-muted">{{ ffmpeg.hardwareReady ? '（真实编码探针已通过）' : '（真实编码探针未通过，仍会回退软件编码）' }}</span>
            </template>
            <span v-else class="text-fg-muted">当前环境未检测到硬件编码器，将使用软件编码（libx264/libx265）。GPU 直通见 README「GPU（NVIDIA/Intel/AMD）」节。</span>
          </div>
          <div v-if="ffmpeg.gpuName || ffmpeg.gpuDriverVersion" class="flex flex-wrap items-center gap-x-2">
            <span class="text-fg-muted">GPU：</span>
            <span class="font-mono text-fg-secondary">{{ [ffmpeg.gpuName, ffmpeg.gpuDriverVersion, ffmpeg.gpuDevice].filter(Boolean).join(' / ') }}</span>
          </div>
          <div v-if="ffmpeg.available && !ffmpeg.hardwareReady && ffmpeg.hardwareMessage"
               class="rounded border border-warning/30 bg-warning/5 px-2 py-1 text-warning break-all">
            {{ ffmpeg.hardwareMessage }}
          </div>
        </div>
      </div>
      <div v-if="loadError" class="panel !border-warning/40 bg-warning/5 text-warning text-xs px-4 py-3 flex items-center gap-3">
        <span>{{ loadError }}</span>
        <button class="btn btn-xs ml-auto" @click="loadAll()">重试</button>
      </div>

      <!-- ============ 一次性转码 ============ -->
      <div v-show="tab === 'submit'" class="panel p-4 flex flex-col gap-3 max-w-3xl">
        <label class="block">
          <span class="text-xs text-fg-muted mb-1 block">源文件 / 源文件夹（服务器本地可访问路径）*</span>
          <div class="flex gap-2">
            <input class="input font-mono flex-1" v-model="submitForm.sourcePath" placeholder="/mnt/media/movies 或 /mnt/media/file.mkv" @change="syncPresetToArgs()" />
            <button class="btn btn-xs" title="可视化选择文件或文件夹" @click="openPicker('any', 'source', submitForm.sourcePath || '/')"><AppIcon name="folderOpen" :size="14" /> 选择</button>
          </div>
          <p class="text-xs text-fg-muted mt-1">文件 → 单任务；文件夹 → 按扩展名过滤批量入队。路径直接在运行该服务的机器上解析。</p>
        </label>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">转码预设（或下方自定义参数）</span>
            <select class="input" v-model="submitForm.presetId" @change="syncPresetToArgs()">
              <option value="">使用自定义参数</option>
              <option v-for="p in presets" :key="p.id" :value="p.id">{{ p.name }}（{{ p.container }}）</option>
            </select>
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">输出模式</span>
            <select class="input" v-model="submitForm.outputMode">
              <option :value="0">替换源文件（先转临时文件，成功后删除源）</option>
              <option :value="1">并存（保留源文件，重名自动加序号）</option>
            </select>
          </label>
        </div>
        <label class="block">
          <span class="text-xs text-fg-muted mb-1 block" v-if="!submitForm.isFullCommand">自定义 ffmpeg 参数（使用自定义参数时生效，{input}/{output} 之外的中间段）</span>
          <span class="text-xs text-fg-muted mb-1 block" v-else>完整 ffmpeg 命令（含 -i 输入与输出路径；进度/输出规划/硬件加速均不生效）</span>
          <input class="input font-mono" v-model="submitForm.customArgs"
                 :placeholder="submitForm.isFullCommand ? 'ffmpeg -i /in.mp4 -c:v libx264 -crf 20 /out.mp4' : '-c:v libx264 -crf 20 -c:a aac -b:a 128k'" />
        </label>
        <label class="flex items-center gap-2 text-sm text-fg-secondary">
          <input type="checkbox" v-model="submitForm.isFullCommand" class="accent-action" @change="syncPresetToArgs()" /> 高级：完整命令模式
        </label>
        <div v-if="submitForm.isFullCommand" class="text-xs text-warning px-3 py-2 rounded-lg border border-warning/30 bg-warning/10 -mt-1">
          <AppIcon class="shrink-0" name="alert" :size="14" /> 完整命令模式由你自写整条命令（含输入与输出路径）：系统不注入「-progress pipe:1」因此<b>进度百分比不可用</b>；
          不规划输出（替换/并存失效），也不删除源文件；硬件加速开关与后端选择<b>不生效</b>。系统仅在任务队列记录命令与退出码/错误日志。
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
          <label v-if="submitForm.customArgs && !submitForm.isFullCommand" class="block">
            <span class="text-xs text-fg-muted mb-1 block">输出扩展名 *</span>
            <input class="input font-mono" v-model="submitForm.outputContainer" placeholder="mp4 / mkv / mp3" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">源为文件夹时的扩展名过滤</span>
            <input class="input font-mono" v-model="submitForm.filePatterns" placeholder=".mkv,.avi,.mov" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">输出目录（留空=源目录）</span>
            <input class="input font-mono" v-model="submitForm.outputDir" placeholder="/mnt/media/out" />
          </label>
        </div>
        <div class="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2 text-sm text-fg-secondary">
          <label class="inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer">
            <input type="checkbox" v-model="submitForm.useHardwareAccel" class="accent-action" @change="syncPresetToArgs()" />
            <AppIcon name="zap" :size="14" class="text-warning shrink-0" />
            <span>使用硬件加速</span>
          </label>
          <select v-model="submitForm.hardwareBackend" class="input !w-full sm:!w-52" @change="syncPresetToArgs()"
                  :title="ffmpeg.hwBackends && ffmpeg.hwBackends.length ? '就绪后端：' + ffmpeg.hwBackends.join(' · ') : ''">
            <option value="auto">auto（按硬件自动选）</option>
            <option value="nvenc">nvenc（NVIDIA）</option>
            <option value="qsv">qsv（Intel）</option>
            <option value="vaapi">vaapi（Intel/AMD）</option>
            <option value="v4l2m2m">v4l2m2m</option>
          </select>
          <span class="text-xs text-fg-muted leading-snug break-words sm:min-w-0 sm:flex-1 whitespace-normal" :title="ffmpeg.hwEncoders && ffmpeg.hwEncoders.length ? '当前环境支持：' + ffmpeg.hwEncoders.join(' · ') : '当前环境未检测到硬件编码器，将使用软件编码'">
            （{{
              ffmpeg.hwEncoders && ffmpeg.hwEncoders.length
                ? '检测到 ' + ffmpeg.hwEncoders.length + ' 个硬件编码器，软件预设将自动映射'
                : '当前环境未检测到，将自动回退软件编码'
            }}）{{ ffmpeg.hwBackends && ffmpeg.hwBackends.length ? ' · 就绪：' + ffmpeg.hwBackends.join('/') : '' }}
          </span>
        </div>
        <label class="flex items-center gap-2 text-sm text-fg-secondary">
          <input type="checkbox" v-model="submitForm.recursive" class="accent-action" /> 包含子文件夹（仅文件夹模式）
        </label>
        <div class="flex justify-end gap-2 mt-1">
          <button class="btn" @click="resetSubmit()">重置</button>
          <button class="btn btn-primary" :disabled="submitting" @click="submit()">{{ submitting ? '加入队列中…' : '⤓ 提交转码' }}</button>
        </div>
      </div>

      <!-- ============ 任务队列 ============ -->
      <div v-show="tab === 'queue'" class="flex flex-col gap-3">
        <div class="panel p-3 flex items-center flex-wrap gap-2">
          <select class="input !w-36" v-model="jobQuery.status">
            <option value="">全部状态</option>
            <option value="0">排队</option>
            <option value="1">转码中</option>
            <option value="2">成功</option>
            <option value="3">失败</option>
            <option value="4">已取消</option>
            <option value="5">中断</option>
          </select>
          <span class="text-xs text-fg-muted">共 {{ jobTotal }} 个任务</span>
          <div class="ml-auto flex gap-2">
            <button class="btn btn-xs" @click="loadJobs()">刷新</button>
            <button class="btn btn-xs btn-danger" @click="clearFinished()">清理已结束</button>
          </div>
        </div>
        <div class="hidden md:block panel overflow-x-auto">
          <table class="data-table min-w-[62rem]">
            <thead>
              <tr>
                <th class="whitespace-nowrap">状态</th>
                <th class="whitespace-nowrap">源文件</th>
                <th class="whitespace-nowrap">输出</th>
                <th class="whitespace-nowrap">预设</th>
                <th class="whitespace-nowrap">进度</th>
                <th class="whitespace-nowrap">触发</th>
                <th class="whitespace-nowrap">时间</th>
                <th class="text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!jobs.length && !jobLoading"><td colspan="8" class="text-fg-muted py-8 text-center">暂无转码任务，切换到「一次性转码」提交</td></tr>
              <tr v-for="job in jobs" :key="job.id">
                <td><span class="badge" :class="transcodeStatusMeta(job.status).class">{{ transcodeStatusMeta(job.status).label }}</span></td>
                <td class="max-w-[14rem]">
                  <div class="truncate font-mono text-xs text-action-soft" :title="job.sourcePath">{{ job.sourcePath }}</div>
                  <div v-if="job.sourceSizeBytes" class="text-xs text-fg-muted">{{ formatBytes(job.sourceSizeBytes) }}</div>
                </td>
                <td class="max-w-[10rem] truncate font-mono text-xs text-fg-secondary" :title="job.outputPath">{{ job.outputPath || '—' }}</td>
                <td class="text-xs text-fg-secondary">
                  {{ job.presetName || (job.customArgs ? '自定义' : '—') }}
                  <span class="ml-1 badge align-middle" :class="job.usedHardwareAccel ? 'border-action/50 text-action-soft' : 'border-line-control/40 text-fg-secondary'"
                        :title="job.usedHardwareAccel ? '本次实际使用硬件编码器' : ((job.fallbackReason) || (job.useHardwareAccel ? '请求了加速但回退为软件编码' : '未启用硬件加速'))">
                    {{ job.usedHardwareAccel ? '硬件' : '软件' }}
                  </span>
                </td>
                <td class="min-w-[6rem]">
                  <div class="flex items-center gap-2">
                    <div class="h-1.5 flex-1 rounded bg-surface-2 overflow-hidden">
                      <div class="h-full" :class="job.status === 1 ? 'bg-action' : 'bg-surface-3'"
                           :style="{ width: (job.progress || 0) + '%' }"></div>
                    </div>
                    <span class="text-xs text-fg-muted whitespace-nowrap">{{ (job.progress || 0).toFixed(1) }}%<template v-if="job.speedText"> · {{ job.speedText }}</template></span>
                  </div>
                  <div v-if="job.errorOutput" class="text-xs text-danger truncate max-w-[12rem] mt-0.5" :title="job.errorOutput">{{ job.errorOutput }}</div>
                </td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ transcodeTriggerLabel(job.trigger) }}</td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ formatTime(job.startTime || job.queueTime) }}</td>
                <td class="text-right whitespace-nowrap">
                  <div class="inline-flex items-center gap-1.5">
                    <button v-if="job.commandLine" class="btn btn-xs" title="查看实际执行的 ffmpeg 命令" @click="showCommand(job)">命令</button>
                    <template v-if="job.status === 0 || job.status === 1">
                      <button class="btn btn-xs btn-danger" :disabled="actJobId === job.id" @click="cancelJob(job)">取消</button>
                    </template>
                    <template v-else-if="job.status === 3 || job.status === 4 || job.status === 5">
                      <button class="btn btn-xs" :disabled="actJobId === job.id" @click="retryJob(job)">重试</button>
                    </template>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端任务卡片：无横向滚动 -->
        <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="transcode-jobs-mobile-list">
          <div v-if="!jobs.length && !jobLoading" class="panel p-6 text-center text-fg-muted text-xs">暂无转码任务</div>
          <div v-for="job in jobs" :key="job.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="flex items-start justify-between gap-2 min-w-0">
              <span class="font-mono text-xs text-action-soft break-all min-w-0">{{ job.sourcePath }}</span>
              <span class="badge shrink-0" :class="transcodeStatusMeta(job.status).class">{{ transcodeStatusMeta(job.status).label }}</span>
            </div>
            <div class="font-mono text-xs text-fg-muted break-all truncate">{{ job.outputPath || '—' }}</div>
            <div class="flex items-center gap-2">
              <div class="h-1.5 flex-1 rounded bg-surface-2 overflow-hidden"><div class="h-full" :class="job.status === 1 ? 'bg-action' : 'bg-surface-3'" :style="{ width: (job.progress || 0) + '%' }"></div></div>
              <span class="text-xs text-fg-muted whitespace-nowrap">{{ (job.progress || 0).toFixed(1) }}%</span>
            </div>
            <div class="text-xs text-fg-muted">{{ job.presetName || (job.customArgs ? '自定义' : '—') }} · {{ transcodeTriggerLabel(job.trigger) }} · {{ formatTime(job.startTime || job.queueTime) }}</div>
            <div class="card-actions">
              <button v-if="job.commandLine" class="btn btn-xs hit-target" @click="showCommand(job)">命令</button>
              <button v-if="job.status === 0 || job.status === 1" class="btn btn-xs hit-target btn-danger" :disabled="actJobId === job.id" @click="cancelJob(job)">取消</button>
              <button v-else-if="job.status === 3 || job.status === 4 || job.status === 5" class="btn btn-xs hit-target" :disabled="actJobId === job.id" @click="retryJob(job)">重试</button>
            </div>
          </div>
        </div>
        <div class="flex items-center justify-between text-sm text-fg-muted">
          <span></span>
          <div class="flex items-center gap-2">
            <button class="btn btn-xs" :disabled="jobQuery.page <= 1" @click="goPage(-1)">上一页</button>
            <span>{{ jobQuery.page }} / {{ totalPages }}</span>
            <button class="btn btn-xs" :disabled="jobQuery.page >= totalPages" @click="goPage(1)">下一页</button>
          </div>
        </div>
      </div>

      <!-- ============ 转码预设 ============ -->
      <div v-show="tab === 'presets'" class="flex flex-col gap-3">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-xs text-fg-muted">预设用于一键配置 ffmpeg 参数；内置预设可编辑、可删除。</span>
          <div class="ml-auto flex gap-1.5">
            <button class="btn btn-xs" title="导出全部预设为 JSON 文件" @click="exportPresets()"><AppIcon name="download" :size="14" /> 导出</button>
            <button class="btn btn-xs" title="从 JSON 文件导入预设" @click="triggerImport()"><AppIcon name="upload" :size="14" /> 导入</button>
            <button class="btn btn-primary" @click="openPresetCreate()"><AppIcon name="plus" :size="14" /> 新建预设</button>
            <input ref="importInput" type="file" accept=".json" class="hidden" @change="onImportFile($event)" />
          </div>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div v-for="p in presets" :key="p.id" class="panel p-4 flex flex-col gap-2">
            <div class="flex items-center gap-2">
              <h3 class="text-sm font-medium text-fg-primary">{{ p.name }}
                <span v-if="p.isBuiltin" class="badge border-accent/50 text-accent-soft !text-[0.625rem]">内置</span>
              </h3>
              <div class="ml-auto flex gap-1">
                <button class="btn btn-xs" @click="openPresetEdit(p)">编辑</button>
                <button class="btn btn-xs btn-danger" @click="removePreset(p)">删除</button>
              </div>
            </div>
            <div class="font-mono text-xs text-action-soft break-all">[{{ p.container }}]
              {{ p.videoCodec ? '-c:v ' + p.videoCodec + (p.videoQuality != null ? ' -crf ' + p.videoQuality : '') : '-vn' }}
              {{ p.audioCodec ? ' | ' + (p.audioCodec === 'copy' ? '-c:a copy' : '-c:a ' + p.audioCodec + (p.audioBitrate ? ' -b:a ' + p.audioBitrate : '')) : ' | -an' }}
            </div>
            <p v-if="p.description" class="text-xs text-fg-muted">{{ p.description }}</p>
          </div>
          <div v-if="!presets.length" class="text-fg-muted text-sm py-8 text-center">暂无预设，点右上角「新建预设」</div>
        </div>
      </div>

      <!-- ============ 监听规则 ============ -->
      <div v-show="tab === 'watch'" class="flex flex-col gap-3">
        <div class="flex items-center flex-wrap gap-2">
          <span class="text-xs text-fg-muted">监听文件夹，新增匹配文件后自动入队转码。网络挂载盘（SMB）请用轮询模式。</span>
          <button class="btn btn-primary ml-auto" @click="openWatchCreate()"><AppIcon name="plus" :size="14" /> 新建监听规则</button>
        </div>
        <div class="hidden md:block panel overflow-x-auto">
          <table class="data-table min-w-[56rem]">
            <thead>
              <tr>
                <th class="whitespace-nowrap">状态</th>
                <th class="whitespace-nowrap">名称</th>
                <th class="whitespace-nowrap">监听目录</th>
                <th class="whitespace-nowrap">扩展名</th>
                <th class="whitespace-nowrap">预设</th>
                <th class="whitespace-nowrap">输出/递归</th>
                <th class="whitespace-nowrap">扫描方式</th>
                <th class="whitespace-nowrap">上次扫描</th>
                <th class="text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!watchRules.length"><td colspan="9" class="text-fg-muted py-8 text-center">暂无监听规则</td></tr>
              <tr v-for="rule in watchRules" :key="rule.id">
                <td><span class="badge" :class="watchStatus(rule).class"><span class="inline-block w-1.5 h-1.5 rounded-full mr-1.5 align-middle" :class="watchStatus(rule).dot"></span>{{ watchStatus(rule).label }}</span></td>
                <td class="text-fg-primary">{{ rule.name }}</td>
                <td class="max-w-[14rem] truncate font-mono text-xs text-action-soft" :title="rule.watchPath">{{ rule.watchPath }}</td>
                <td class="max-w-[10rem] truncate text-xs text-fg-muted" :title="rule.filePatterns">{{ rule.filePatterns || '默认全集' }}</td>
                <td class="text-fg-secondary text-xs">{{ presetById(rule.presetId)?.name || '—' }}</td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ transcodeModeLabel(rule.outputMode) }}<template v-if="rule.recursive"> · 递归</template></td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ rule.mode === 1 ? '文件事件' : '轮询 ' + rule.pollSeconds + 's' }}</td>
                <td class="text-xs text-fg-muted whitespace-nowrap">{{ formatTime(rule.lastScanTime) }}</td>
                <td class="text-right whitespace-nowrap">
                  <div class="inline-flex items-center gap-1.5">
                    <button class="badge" :class="rule.enabled ? 'border-success/50 text-success' : 'border-line-strong/60 text-fg-muted'"
                            @click="toggleWatch(rule)"><AppIcon name="dot" :size="16" />{{ rule.enabled ? ' 启用' : ' 停用' }}</button>
                    <button class="btn btn-xs" @click="openWatchEdit(rule)">编辑</button>
                    <button class="btn btn-xs btn-danger" @click="removeWatch(rule)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端监听规则卡片：无横向滚动 -->
        <div class="md:hidden flex flex-col gap-2 list-viewport" data-testid="transcode-watch-mobile-list">
          <div v-if="!watchRules.length" class="panel p-6 text-center text-fg-muted text-xs">暂无监听规则</div>
          <div v-for="rule in watchRules" :key="rule.id" class="panel p-3 flex flex-col gap-1.5 min-w-0">
            <div class="flex items-center justify-between gap-2 min-w-0">
              <span class="font-medium text-fg-primary truncate">{{ rule.name }}</span>
              <span class="badge shrink-0" :class="watchStatus(rule).class">{{ watchStatus(rule).label }}</span>
            </div>
            <div class="font-mono text-xs text-action-soft break-all">{{ rule.watchPath }}</div>
            <div class="text-xs text-fg-muted truncate">{{ rule.filePatterns || '默认全集' }} · {{ presetById(rule.presetId)?.name || '—' }}</div>
            <div class="card-actions">
              <button class="btn btn-xs hit-target" :class="rule.enabled ? 'border-success/50 text-success' : 'text-fg-muted'" @click="toggleWatch(rule)">{{ rule.enabled ? '停用' : '启用' }}</button>
              <button class="btn btn-xs hit-target" @click="openWatchEdit(rule)">编辑</button>
              <button class="btn btn-xs hit-target btn-danger" @click="removeWatch(rule)">删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- ============ 远程转码节点配置 ============ -->
      <div v-if="tab === 'remote'" class="panel p-4 flex flex-col gap-4 max-w-2xl">
        <div class="flex items-center justify-between gap-2">
          <div>
            <h3 class="text-sm font-medium text-fg-primary">远程转码节点（实时播放 + 离线队列热生效）</h3>
            <p class="text-xs text-fg-muted mt-0.5">启用后，本机无硬件编码器时自动将视频转码路由至远端节点（如安卓 MediaCodec / 独立 GPU 主机），远端离线自动回退本地。</p>
          </div>
          <span class="badge shrink-0" :class="remoteForm.enabled ? 'border-success/50 text-success' : 'border-line-control/40 text-fg-muted'">
            {{ remoteForm.enabled ? '已启用' : '未启用' }}
          </span>
        </div>

        <!-- 从远程纳管节点一键自动部署 -->
        <div class="p-3 rounded-lg border border-action/30 bg-action/5 flex flex-col gap-2.5">
          <div class="text-xs font-medium text-action-soft">从远程纳管节点一键自动部署（自动同步 Worker、密钥与白名单）</div>
          <div class="flex flex-wrap items-center gap-2">
            <select class="input flex-1 min-w-44" v-model="autoSetupForm.remoteHostId">
              <option value="" disabled>{{ managedHosts.length ? '选择远程纳管节点…' : '暂无已纳管的远程节点' }}</option>
              <option v-for="h in managedHosts" :key="h.id" :value="h.id">{{ h.name }} ({{ h.host }})</option>
            </select>
            <input class="input w-24 font-mono" type="number" min="1024" max="65535" v-model="autoSetupForm.port" title="远端 Worker 端口" />
            <button type="button" class="btn btn-primary shrink-0" :disabled="autoSettingUp || !autoSetupForm.remoteHostId" @click="autoSetupRemote()">
              {{ autoSettingUp ? '自动部署中…' : '一键部署并启用' }}
            </button>
          </div>
        </div>

        <label class="flex items-center gap-2 text-sm text-fg-primary">
          <input type="checkbox" v-model="remoteForm.enabled" class="accent-action" />
          启用远程转码（保存后立即生效，无需重启容器）
        </label>

        <div class="flex flex-col gap-3">
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">远程节点地址（Worker URL）</span>
            <input class="input font-mono" v-model="remoteForm.workerUrl" placeholder="例如：http://10.126.1.22:18120" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 block">内部密钥（X-LWT-Internal-Secret）</span>
            <input class="input font-mono" type="password" v-model="remoteForm.token"
                   :placeholder="remoteForm.hasToken ? '已保存密钥（留空保持不变）' : '填写远端节点密钥'" />
          </label>
          <label class="block">
            <span class="text-xs text-fg-muted mb-1 flex items-center justify-between">
              <span>本机回调地址（供远端拉取本地媒体文件）</span>
              <button type="button" class="text-action-soft hover:underline text-xs" @click="fillCurrentOrigin()">填入当前地址</button>
            </span>
            <input class="input font-mono" v-model="remoteForm.sourceBaseUrl" placeholder="例如：http://10.126.1.60:5270" />
          </label>
        </div>

        <div v-if="remoteTestResult" class="px-3 py-2 rounded-lg border text-xs flex flex-col gap-1"
             :class="remoteTestResult.ok ? 'border-success/40 bg-success/10 text-success' : 'border-danger/40 bg-danger/10 text-danger'">
          <div class="font-medium">{{ remoteTestResult.message }}（{{ remoteTestResult.latencyMs }} ms）</div>
          <div v-if="remoteTestResult.ok" class="text-fg-secondary font-mono">
            编码器：{{ remoteTestResult.hardwareEncoder }} · 后端：{{ remoteTestResult.hardwareBackend }} · {{ remoteTestResult.ffmpegVersion }}
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2 pt-1">
          <button type="button" class="btn btn-primary" :disabled="remoteSaving" @click="saveRemoteConfig()">
            {{ remoteSaving ? '保存中…' : '保存并立即生效' }}
          </button>
          <button type="button" class="btn" :disabled="remoteTesting || !remoteForm.workerUrl.trim()" @click="testRemoteConfig()">
            {{ remoteTesting ? '探测中…' : '测试连接与硬编能力' }}
          </button>
          <span class="text-xs text-fg-muted ml-auto">配置来源：{{ remoteForm.source === 'config' ? '页面持久化' : (remoteForm.source === 'env' ? '环境变量' : '未配置') }}</span>
        </div>
      </div>

      <!-- ============ 预设编辑弹窗 ============ -->
      <div v-if="showPresetEditor" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="转码预设编辑器">
        <div class="panel w-full max-w-lg p-5 max-h-[90vh] overflow-y-auto">
          <h3 class="font-display text-base text-action-soft mb-4">{{ editingPresetId ? '编辑预设' : '新建预设' }}</h3>
          <div class="flex flex-col gap-3">
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">预设名称 *</span>
              <input class="input" v-model="presetForm.name" placeholder="例如：MP4 H.264 高清" />
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">输出格式 / 扩展名 *</span>
              <input class="input font-mono" v-model="presetForm.container" placeholder="mp4 / mkv / mp3" />
            </label>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">视频编解码（空=去视频提取音频；可填硬件编码器如 h264_nvenc）</span>
                <input class="input font-mono" list="preset-codec-list" v-model="presetForm.videoCodec"
                       placeholder="libx264 / h264_nvenc / copy / 空" />
                <datalist id="preset-codec-list">
                  <option v-for="c in presetCodecOptions" :key="c" :value="c">{{ c || '（去视频）' }}</option>
                </datalist>
              </label>
              <label v-if="presetForm.videoCodec && presetForm.videoCodec !== 'copy'" class="block">
                <span class="text-xs text-fg-muted mb-1 block">CRF 质量（0~51）</span>
                <input class="input" type="number" min="0" max="51" v-model="presetForm.videoQuality" />
              </label>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">音频编解码（空=去音频）</span>
                <select class="input" v-model="presetForm.audioCodec">
                  <option v-for="c in presetAudioOptions" :key="c" :value="c">{{ c || '（去音频）' }}</option>
                </select>
              </label>
              <label v-if="presetForm.audioCodec && presetForm.audioCodec !== 'copy'" class="block">
                <span class="text-xs text-fg-muted mb-1 block">音频码率</span>
                <input class="input font-mono" v-model="presetForm.audioBitrate" placeholder="128k / 192k" />
              </label>
            </div>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">额外 ffmpeg 参数（附加在输出前）</span>
              <input class="input font-mono" v-model="presetForm.extraArgs" placeholder="-movflags +faststart -preset medium" />
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">备注</span>
              <input class="input" v-model="presetForm.description" />
            </label>
          </div>
          <div class="flex justify-end gap-2 mt-5">
            <button class="btn" @click="showPresetEditor = false">取消</button>
            <button class="btn btn-primary" :disabled="presetSaving" @click="savePreset()">{{ presetSaving ? '保存中…' : '保存' }}</button>
          </div>
        </div>
      </div>

      <!-- ============ 监听规则编辑弹窗 ============ -->
      <div v-if="showWatchEditor" class="fixed inset-0 z-modal flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="转码预设编辑器">
        <div class="panel w-full max-w-lg p-5 max-h-[90vh] overflow-auto">
          <h3 class="font-display text-base text-action-soft mb-4">{{ editingWatchId ? '编辑监听规则' : '新建监听规则' }}</h3>
          <div class="flex flex-col gap-3">
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">规则名称 *</span>
              <input class="input" v-model="watchForm.name" placeholder="例如：下载目录自动转码" />
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">监听目录 *</span>
              <div class="flex gap-2">
                <input class="input font-mono flex-1" v-model="watchForm.watchPath" placeholder="/mnt/media/movies" />
                <button class="btn btn-xs" title="可视化选择" @click="openPicker('folder', 'watch', watchForm.watchPath || '/')"><AppIcon name="folderOpen" :size="14" /> 选择</button>
              </div>
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">扩展名过滤</span>
              <input class="input font-mono" v-model="watchForm.filePatterns" placeholder=".mkv,.avi,.mov" />
            </label>
            <label class="block">
              <span class="text-xs text-fg-muted mb-1 block">转码预设 *</span>
              <select class="input" v-model="watchForm.presetId">
                <option v-for="p in presets" :key="p.id" :value="p.id">{{ p.name }}（{{ p.container }}）</option>
              </select>
            </label>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">输出模式</span>
                <select class="input" v-model="watchForm.outputMode">
                  <option :value="0">替换源文件</option>
                  <option :value="1">并存</option>
                </select>
              </label>
              <label class="block">
                <span class="text-xs text-fg-muted mb-1 block">扫描方式</span>
                <select class="input" v-model="watchForm.mode">
                  <option :value="0">轮询（网络盘 / SMB，推荐）</option>
                  <option :value="1">文件事件（仅本地盘实时）</option>
                </select>
              </label>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label v-if="watchForm.mode === 0" class="block">
                <span class="text-xs text-fg-muted mb-1 block">轮询间隔（秒，最小 30）</span>
                <input class="input" type="number" min="30" max="86400" v-model="watchForm.pollSeconds" />
              </label>
              <label class="flex items-center gap-2 text-sm text-fg-secondary mt-5">
                <input type="checkbox" v-model="watchForm.recursive" class="accent-action" /> 包含子目录
              </label>
            </div>
            <label class="flex items-center gap-2 text-sm text-fg-secondary">
              <input type="checkbox" v-model="watchForm.enabled" class="accent-action" /> 创建后启用
            </label>
            <label class="flex items-center gap-2 text-sm text-fg-secondary">
              <input type="checkbox" v-model="watchForm.useHardwareAccel" class="accent-action" /> 使用硬件加速
              <select v-model="watchForm.hardwareBackend" class="input w-auto !w-36"
                      :title="ffmpeg.hwBackends && ffmpeg.hwBackends.length ? '就绪后端：' + ffmpeg.hwBackends.join(' · ') : ''">
                <option value="auto">auto（按硬件自动选）</option>
                <option value="nvenc">nvenc（NVIDIA）</option>
                <option value="qsv">qsv（Intel）</option>
                <option value="vaapi">vaapi（Intel/AMD）</option>
                <option value="v4l2m2m">v4l2m2m</option>
              </select>
              <span class="text-xs text-fg-muted">（{{ ffmpeg.hwEncoders && ffmpeg.hwEncoders.length ? '检测到 ' + ffmpeg.hwEncoders.length + ' 个硬件编码器' : '未检测到，将回退软件编码' }}）</span>
            </label>
          </div>
          <div class="flex justify-end gap-2 mt-5">
            <button class="btn" @click="showWatchEditor = false">取消</button>
            <button class="btn btn-primary" :disabled="watchSaving" @click="saveWatch()">{{ watchSaving ? '保存中…' : '保存' }}</button>
          </div>
        </div>
      </div>

      <FilePicker :show="picker.show" :mode="picker.mode" :start-path="picker.startPath"
                  @select="onPickerSelect" @close="onPickerClose" />

      <!-- 实际转码命令查看弹窗 -->
      <div v-if="commandView.show" class="fixed inset-0 z-sheet flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4"
           @click.self="commandView.show = false" role="dialog" aria-modal="true" aria-label="实际转码命令">
        <div class="panel w-full max-w-3xl p-5 max-h-[88vh] flex flex-col">
          <div class="flex items-center gap-2 mb-3">
            <h3 class="font-display text-base text-action-soft">实际转码命令</h3>
            <span class="text-xs text-fg-muted truncate flex-1" :title="commandView.label">{{ commandView.label }}</span>
            <button class="btn btn-xs ml-auto" @click="commandView.show = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>
          <div v-if="commandView.fallbackReason" class="mb-2 px-3 py-2 rounded-lg border border-warning/40 bg-warning/10 text-xs text-warning">
            <AppIcon class="shrink-0" name="alert" :size="14" /> 已回退：{{ commandView.fallbackReason }}
          </div>
          <pre v-if="commandView.fallbackFrom" class="flex-1 overflow-auto text-xs font-mono leading-relaxed p-3 bg-surface-sunken rounded-lg border border-line-subtle/40 whitespace-pre-wrap break-all mt-1">
            <span class="block text-fg-muted mb-1">——— 回退前的硬件命令（实际未执行）———</span>{{ commandView.fallbackFrom }}
          </pre>
          <pre class="flex-1 overflow-auto text-xs font-mono leading-relaxed p-3 bg-surface-sunken rounded-lg border border-line-subtle/40 whitespace-pre-wrap break-all mt-1">{{ commandView.command }}</pre>
          <div class="flex justify-end gap-2 mt-3">
            <button class="btn" @click="commandView.show = false">关闭</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
