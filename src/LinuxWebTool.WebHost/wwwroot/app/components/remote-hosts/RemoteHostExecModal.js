import { defineComponent, ref } from 'vue';
import { http } from '../../api/client.js';
import { API } from '../../config.js';
import { toast } from '../../store/toast.js';
import AppIcon from '../AppIcon.js';
import { EXEC_PRESETS, stripAnsi } from '../../utils/remoteHostFilters.js';

export default defineComponent({
  name: 'RemoteHostExecModal',
  components: { AppIcon },
  props: { host: { type: Object, required: true } },
  emits: ['close'],
  setup(props, { emit }) {
    const execCommand = ref('uname -a');
    const execTimeout = ref(30);
    const executing = ref(false);
    const execResult = ref(null);

    function applyPreset(cmd) { execCommand.value = cmd; }
    function close() { emit('close'); }

    async function run() {
      if (!execCommand.value?.trim()) { toast.error('请输入需要执行的命令'); return; }
      executing.value = true;
      execResult.value = null;
      try {
        const res = await http(API.remoteHosts.terminalExec(props.host.id), {
          method: 'POST',
          body: { command: execCommand.value.trim(), timeoutSeconds: Number(execTimeout.value) || 30 },
        });
        if (res.ok && res.data) {
          execResult.value = {
            ...res.data,
            output: stripAnsi(res.data.output),
            errorOutput: stripAnsi(res.data.errorOutput || res.data.error || ''),
          };
          if (res.data.exitCode === 0) toast.success('指令执行完成 (耗时 ' + res.data.durationMs + ' ms)');
          else toast.info('指令执行退出，退出码: ' + res.data.exitCode);
        } else {
          toast.error(res.message || '指令执行失败');
        }
      } catch (err) {
        toast.error(err?.message || '指令执行请求异常');
      } finally {
        executing.value = false;
      }
    }

    return { execCommand, execTimeout, executing, execResult, EXEC_PRESETS, applyPreset, close, run };
  },
  template: `
    <div class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="远程运维脚本执行" data-backdrop-dismiss="locked">
      <div class="panel w-full max-w-2xl p-5 flex flex-col gap-4 border-line-strong max-h-[90vh] overflow-y-auto">
        <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
          <div class="flex items-center gap-2">
            <h3 class="font-semibold text-fg-primary text-base">远程运维脚本执行</h3>
            <span class="badge border-action/40 text-action-soft text-xs">{{ host?.name }}</span>
          </div>
          <button type="button" class="text-fg-secondary hover:text-fg-primary text-lg" aria-label="关闭" @click="close()">×</button>
        </div>
        <div class="flex flex-col gap-3 text-xs">
          <div class="flex flex-wrap items-center gap-1.5">
            <span class="text-fg-secondary text-xs">常用预置:</span>
            <button v-for="preset in EXEC_PRESETS" :key="preset.label" type="button" class="badge border-line-strong hover:border-action/60 text-fg-secondary hover:text-action-soft cursor-pointer" @click="applyPreset(preset.cmd)">
              {{ preset.label }}
            </button>
          </div>
          <div>
            <label class="block text-fg-secondary mb-1 font-medium">Shell 指令 *</label>
            <textarea v-model="execCommand" rows="3" class="input font-mono" placeholder="例如: docker ps -a 或 systemctl status nginx"></textarea>
          </div>
          <div class="flex items-center justify-between">
            <div class="flex items-center gap-2">
              <span class="text-fg-secondary">超时限制:</span>
              <input v-model.number="execTimeout" type="number" min="1" max="300" class="input w-20" />
              <span class="text-fg-muted">秒</span>
            </div>
            <button type="button" class="btn btn-primary btn-xs flex items-center gap-1" :disabled="executing" @click="run()">
              <span v-if="executing" class="animate-spin"><AppIcon name="refresh" :size="16" /></span>
              <span v-else><AppIcon name="play" :size="16" /></span>
              <span>{{ executing ? '正在远端执行...' : '立即执行' }}</span>
            </button>
          </div>
          <div v-if="execResult" class="flex flex-col gap-2 mt-2">
            <div class="flex items-center justify-between text-xs px-2 py-1 bg-surface-1 rounded border border-line-subtle">
              <div class="flex items-center gap-2">
                <span>退出码:</span>
                <span class="font-mono font-bold" :class="execResult.exitCode === 0 ? 'text-success' : 'text-danger'">{{ execResult.exitCode }}</span>
              </div>
              <div class="text-fg-secondary">执行耗时: <span class="text-action-soft font-mono">{{ execResult.durationMs }} ms</span></div>
            </div>
            <div v-if="execResult.output" class="flex flex-col gap-1">
              <span class="text-fg-secondary text-xs">标准输出 (STDOUT):</span>
              <pre class="bg-surface-sunken text-fg-primary font-mono text-xs p-3 rounded border border-line-subtle max-h-60 overflow-y-auto whitespace-pre-wrap">{{ execResult.output }}</pre>
            </div>
            <div v-if="execResult.errorOutput || execResult.error" class="flex flex-col gap-1">
              <span class="text-danger text-xs">标准错误 (STDERR):</span>
              <pre class="bg-danger/10 text-danger font-mono text-xs p-3 rounded border border-danger/40 max-h-40 overflow-y-auto whitespace-pre-wrap">{{ execResult.errorOutput || execResult.error }}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>
  `,
});
