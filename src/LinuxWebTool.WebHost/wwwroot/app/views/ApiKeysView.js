import { computed, defineComponent, onMounted, reactive, ref } from 'vue';
import { http } from '../api/client.js';
import { API } from '../config.js';
import { toast } from '../store/toast.js';
import { copyText, formatTime } from '../utils/format.js';
import AppIcon from '../components/AppIcon.js';

export default defineComponent({
  name: 'ApiKeysView',
  components: { AppIcon },
  setup() {
    const keys = ref([]);
    const availableHosts = ref([]);
    const availableCommands = ref([]);
    const availableGroups = ref([]);
    const mcpCatalog = ref([]);
    const loading = ref(false);
    const showMobileTools = ref(false);

    // 折叠状态字典：{ [categoryKey]: boolean } (true 为折叠收起)
    const collapsedCategories = reactive({});

    // 树状权限搜索与协议过滤
    const scopeSearchKeyword = ref('');
    const scopeProtocolFilter = ref('all'); // 'all' | 'api' | 'mcp'

    // 指令资源范围搜索与分组过滤
    const commandSearchKeyword = ref('');
    const commandGroupFilter = ref('all');

    // 新建 / 编辑弹窗
    const showModal = ref(false);
    const isEdit = ref(false);
    const isClone = ref(false);
    const clonedFromName = ref('');
    const currentId = ref(null);
    const form = reactive({
      name: '',
      allowApi: true,
      allowMcp: true,
      allowTerminal: true,
      allowSchedules: true,
      allowFiles: true,
      allowTranscode: false,
      allowGateway: false,
      allowRemoteHosts: false,
      allowServices: false,
      allowPlugins: false,
      allowAuditRead: false,
      allowedPaths: '',
      hostScopeMode: 'all', // 'all' | 'custom'
      selectedHostIds: [],
      commandScopeMode: 'all', // 'all' | 'custom'
      selectedCommandIds: [],  // string[]
      mcpFilterMode: 'all', // 'all' | 'custom'
      allowedTools: [],     // string[]
      policyTemplateIds: [], // string[] (安全策略模板 ID)
      expiresAt: '',
    });

    const SCOPE_FLAG_MAP = [
      ['api:access', 'allowApi'],
      ['mcp:invoke', 'allowMcp'],
      ['terminal:exec', 'allowTerminal'],
      ['schedules:manage', 'allowSchedules'],
      ['files:access', 'allowFiles'],
      ['transcode:manage', 'allowTranscode'],
      ['gateway:manage', 'allowGateway'],
      ['remote_hosts:access', 'allowRemoteHosts'],
      ['services:manage', 'allowServices'],
      ['plugins:access', 'allowPlugins'],
      ['audit:read', 'allowAuditRead'],
    ];

    function hasScope(key, scope) {
      return Array.isArray(key?.scopes) && key.scopes.includes(scope);
    }

    function buildScopesFromForm() {
      const scopes = [];
      for (const [scope, flag] of SCOPE_FLAG_MAP) {
        if (form[flag]) scopes.push(scope);
      }
      return scopes;
    }

    const policyTemplates = ref([]);

    // 模板库管理弹窗
    const showTemplateModal = ref(false);

    // 自定义策略模板弹窗
    const showCustomPolicyModal = ref(false);
    const customPolicyForm = reactive({
      id: null,
      name: '',
      description: '',
      domainLocalCommand: true,
      domainRemoteCommand: true,
      domainLocalFile: false,
      domainRemoteFile: false,
      commandPatterns: '',
      disallowSubshells: true,
      disallowCommandChaining: true,
      blockHighRiskFlags: true,
      pathPatterns: '',
      readOnlyOnly: false,
    });

    // 策略模拟沙箱弹窗
    const showSimulateModal = ref(false);
    const simForm = reactive({
      domain: 1,
      actionVerb: 'Execute',
      testPayload: 'docker run --privileged -v /:/host ubuntu',
    });
    const simResult = ref(null);
    const isSimulating = ref(false);

    // 新建成功明文密钥弹窗（仅展示一次）
    const showSecretModal = ref(false);
    const createdKeyInfo = reactive({
      name: '',
      rawKey: '',
    });

    // 快捷客户端配置弹窗
    const showGuideModal = ref(false);
    const guideKey = ref('');

    function parseHostIds(allowedHostIds) {
      if (!allowedHostIds || allowedHostIds === '*') return [];
      try {
        const parsed = JSON.parse(allowedHostIds);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return allowedHostIds.split(',').map(s => s.trim()).filter(Boolean);
      }
      return [];
    }

    function parseCommandIds(allowedCommandIds) {
      if (!allowedCommandIds || allowedCommandIds === '*') return [];
      try {
        const parsed = JSON.parse(allowedCommandIds);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return allowedCommandIds.split(',').map(s => s.trim()).filter(Boolean);
      }
      return [];
    }

    const filteredCommands = computed(() => {
      const kw = commandSearchKeyword.value.trim().toLowerCase();
      const grp = commandGroupFilter.value;
      return (availableCommands.value || []).filter(c => {
        if (grp !== 'all' && c.groupId !== grp) return false;
        if (!kw) return true;
        if (c.name && c.name.toLowerCase().includes(kw)) return true;
        if (c.command && c.command.toLowerCase().includes(kw)) return true;
        if (c.description && c.description.toLowerCase().includes(kw)) return true;
        return false;
      });
    });

    function selectAllCommands() {
      const ids = new Set(form.selectedCommandIds);
      for (const c of filteredCommands.value) {
        ids.add(c.id);
      }
      form.selectedCommandIds = Array.from(ids);
    }

    function clearAllCommands() {
      if (commandSearchKeyword.value || commandGroupFilter.value !== 'all') {
        const filteredIds = new Set(filteredCommands.value.map(c => c.id));
        form.selectedCommandIds = form.selectedCommandIds.filter(id => !filteredIds.has(id));
      } else {
        form.selectedCommandIds = [];
      }
    }

    function invertCommandSelection() {
      const current = new Set(form.selectedCommandIds);
      for (const c of filteredCommands.value) {
        if (current.has(c.id)) {
          current.delete(c.id);
        } else {
          current.add(c.id);
        }
      }
      form.selectedCommandIds = Array.from(current);
    }

    function getGroupName(groupId) {
      if (!groupId) return '未分组';
      const g = availableGroups.value.find(x => x.id === groupId);
      return g ? g.name : '未分组';
    }

    function getAllCatalogToolNames() {
      const names = [];
      for (const cat of mcpCatalog.value) {
        if (cat.tools) {
          for (const t of cat.tools) {
            names.push(t.name);
          }
        }
      }
      return names;
    }

    function getModuleFlag(cat) {
      const code = (cat.moduleCode || cat.key || '').toLowerCase();
      if (code === 'terminal' || code === 'commands') return 'allowTerminal';
      if (code === 'schedules' || code === 'workflows') return 'allowSchedules';
      if (code === 'files' || code === 'file') return 'allowFiles';
      if (code === 'transcode') return 'allowTranscode';
      if (code === 'gateway') return 'allowGateway';
      if (code === 'remote_hosts' || code === 'remote') return 'allowRemoteHosts';
      if (code === 'services' || code === 'system' || code === 'docker') return 'allowServices';
      if (code === 'plugins' || code === 'plugin') return 'allowPlugins';
      if (code === 'audit' || code === 'logs' || code === 'history') return 'allowAuditRead';
      return null;
    }

    // 树状权限搜索与协议过滤计算属性
    const filteredCategories = computed(() => {
      const kw = scopeSearchKeyword.value.trim().toLowerCase();
      const proto = scopeProtocolFilter.value; // 'all' | 'api' | 'mcp'

      function matchesProto(cat) {
        if (proto === 'api') return !!cat.supportsApi;
        if (proto === 'mcp') return !!cat.supportsMcp;
        return true;
      }

      function matchesKeyword(cat) {
        if (!kw) return true;
        if (cat.name && cat.name.toLowerCase().includes(kw)) return true;
        if (cat.key && cat.key.toLowerCase().includes(kw)) return true;
        if (cat.description && cat.description.toLowerCase().includes(kw)) return true;
        if (cat.moduleCode && cat.moduleCode.toLowerCase().includes(kw)) return true;
        if (cat.tools && cat.tools.some(t => t.name.toLowerCase().includes(kw) || (t.description && t.description.toLowerCase().includes(kw)))) {
          return true;
        }
        return false;
      }

      return (mcpCatalog.value || [])
        .map(cat => {
          const catMatchesKw = matchesKeyword(cat);
          const catMatchesProto = matchesProto(cat);

          const matchedTools = (cat.tools || []).filter(t => {
            if (proto === 'api') return false; // API 模式只展示模块级
            if (!kw) return true;
            return t.name.toLowerCase().includes(kw) || (t.description && t.description.toLowerCase().includes(kw));
          });

          if (proto === 'api') {
            if (!cat.supportsApi) return null;
            if (!catMatchesKw) return null;
            return { ...cat, tools: [] };
          }

          const showCat = catMatchesProto && (catMatchesKw || matchedTools.length > 0);
          if (!showCat) return null;

          return {
            ...cat,
            tools: matchedTools,
          };
        })
        .filter(Boolean);
    });

    // 分类折叠切换
    function isCategoryCollapsed(catKey) {
      return !!collapsedCategories[catKey];
    }

    function toggleCategoryCollapse(catKey) {
      collapsedCategories[catKey] = !collapsedCategories[catKey];
    }

    function toggleExpandAll() {
      const anyCollapsed = (mcpCatalog.value || []).some(c => collapsedCategories[c.key]);
      for (const c of mcpCatalog.value || []) {
        collapsedCategories[c.key] = !anyCollapsed;
      }
    }

    // 目录三态勾选判定与级联联动
    function isCategoryFullyChecked(cat) {
      const flag = getModuleFlag(cat);
      if (flag && !form[flag]) return false;
      if (!cat.tools || cat.tools.length === 0) return !!(flag ? form[flag] : true);
      return cat.tools.every(t => form.allowedTools.includes(t.name));
    }

    function isCategoryIndeterminate(cat) {
      const fullyChecked = isCategoryFullyChecked(cat);
      if (fullyChecked) return false;
      const flag = getModuleFlag(cat);
      const isFlagTrue = flag ? !!form[flag] : false;
      const selectedCount = getCategorySelectedCount(cat);
      if (selectedCount > 0 && (!cat.tools || selectedCount < cat.tools.length)) return true;
      if (isFlagTrue && selectedCount === 0 && cat.tools && cat.tools.length > 0) return true;
      return false;
    }

    function getCategorySelectedCount(cat) {
      if (!cat.tools) return 0;
      return cat.tools.filter(t => form.allowedTools.includes(t.name)).length;
    }

    function toggleCategoryNode(cat) {
      const flag = getModuleFlag(cat);
      const allChecked = isCategoryFullyChecked(cat);
      const catToolNames = cat.tools ? cat.tools.map(t => t.name) : [];

      if (allChecked) {
        // 取消全选该分类下的工具
        form.allowedTools = form.allowedTools.filter(n => !catToolNames.includes(n));
        if (flag) {
          const siblingCats = (mcpCatalog.value || []).filter(c => c.key !== cat.key && getModuleFlag(c) === flag);
          const siblingHasTools = siblingCats.some(c => (c.tools || []).some(t => form.allowedTools.includes(t.name)));
          if (!siblingHasTools) {
            form[flag] = false;
          }
        }
      } else {
        // 全选该分类
        if (flag) form[flag] = true;
        const set = new Set([...form.allowedTools, ...catToolNames]);
        form.allowedTools = Array.from(set);
        form.mcpFilterMode = 'custom';
      }
    }

    function isToolChecked(toolName) {
      return form.allowedTools.includes(toolName);
    }

    function toggleToolNode(cat, toolName) {
      const flag = getModuleFlag(cat);
      const idx = form.allowedTools.indexOf(toolName);
      if (idx >= 0) {
        form.allowedTools.splice(idx, 1);
      } else {
        form.allowedTools.push(toolName);
        if (flag) form[flag] = true;
      }
      form.mcpFilterMode = 'custom';
    }

    // 快捷策略预设 (策略模式 Strategy Pattern)
    function selectAll() {
      form.allowTerminal = true;
      form.allowSchedules = true;
      form.allowFiles = true;
      form.allowTranscode = true;
      form.allowGateway = true;
      form.allowRemoteHosts = true;
      form.allowServices = true;
      form.allowPlugins = true;
      form.allowAuditRead = true;
      form.allowedTools = getAllCatalogToolNames();
      form.mcpFilterMode = 'all';
      toast.success('已应用「全量允许」策略');
    }

    function selectStandardOps() {
      form.allowTerminal = true;
      form.allowSchedules = true;
      form.allowFiles = true;
      form.allowTranscode = true;
      form.allowGateway = true;
      form.allowRemoteHosts = true;
      form.allowServices = true;
      form.allowPlugins = true;
      form.allowAuditRead = true;
      const names = [];
      for (const cat of mcpCatalog.value) {
        if (cat.tools) {
          for (const t of cat.tools) {
            if (t.riskLevel !== 'Dangerous') {
              names.push(t.name);
            }
          }
        }
      }
      form.allowedTools = names;
      form.mcpFilterMode = 'custom';
      toast.success('已应用「标准运维」安全策略 (已自动排除高危与破坏性工具)');
    }

    function selectReadOnly() {
      form.allowTerminal = true;
      form.allowSchedules = true;
      form.allowFiles = true;
      form.allowTranscode = true;
      form.allowGateway = true;
      form.allowRemoteHosts = true;
      form.allowServices = false;
      form.allowPlugins = false;
      form.allowAuditRead = true;
      const names = [];
      for (const cat of mcpCatalog.value) {
        if (cat.tools) {
          for (const t of cat.tools) {
            if (t.riskLevel === 'Read') {
              names.push(t.name);
            }
          }
        }
      }
      form.allowedTools = names;
      form.mcpFilterMode = 'custom';
      toast.success('已应用「只读探测」安全策略 (仅允许只读查询工具)');
    }

    function clearAll() {
      form.allowTerminal = false;
      form.allowSchedules = false;
      form.allowFiles = false;
      form.allowTranscode = false;
      form.allowGateway = false;
      form.allowRemoteHosts = false;
      form.allowServices = false;
      form.allowPlugins = false;
      form.allowAuditRead = false;
      form.allowedTools = [];
      form.mcpFilterMode = 'custom';
      toast.info('已清空全部业务模块与工具选择');
    }

    async function load() {
      loading.value = true;
      const [resKeys, resHosts, resCatalog, resCommands, resGroups, resTemplates] = await Promise.all([
        http(API.apiKeys.list, { method: 'GET' }),
        http(API.remoteHosts.list, { method: 'GET' }),
        http(API.apiKeys.mcpCatalog, { method: 'GET' }),
        http(API.commands.list, { method: 'GET' }),
        http(API.groups.list, { method: 'GET' }),
        http(API.securityPolicies.templates, { method: 'GET' }),
      ]);
      loading.value = false;
      if (resKeys.ok) {
        keys.value = resKeys.data || [];
      }
      if (resHosts.ok) {
        availableHosts.value = resHosts.data || [];
      }
      if (resCatalog.ok) {
        mcpCatalog.value = resCatalog.data || [];
      }
      if (resCommands.ok) {
        availableCommands.value = resCommands.data || [];
      }
      if (resGroups.ok) {
        availableGroups.value = resGroups.data || [];
      }
      if (resTemplates.ok) {
        policyTemplates.value = resTemplates.data || [];
      }
    }

    function openCreate() {
      isEdit.value = false;
      isClone.value = false;
      clonedFromName.value = '';
      currentId.value = null;
      scopeSearchKeyword.value = '';
      scopeProtocolFilter.value = 'all';
      commandSearchKeyword.value = '';
      commandGroupFilter.value = 'all';
      Object.assign(form, {
        name: '',
        allowApi: true,
        allowMcp: true,
        allowTerminal: true,
        allowSchedules: true,
        allowFiles: true,
        allowTranscode: false,
        allowGateway: false,
        allowRemoteHosts: false,
        allowServices: false,
        allowPlugins: false,
        allowAuditRead: false,
        allowedPaths: '',
        hostScopeMode: 'all',
        selectedHostIds: [],
        commandScopeMode: 'all',
        selectedCommandIds: [],
        mcpFilterMode: 'all',
        allowedTools: getAllCatalogToolNames(),
        policyTemplateIds: ['tpl_docker_ops'],
        expiresAt: '',
      });
      showModal.value = true;
    }

    function applyKeyToForm(key, nameOverride = null) {
      const hostIds = parseHostIds(key.allowedHostIds);
      const cmdIds = parseCommandIds(key.allowedCommandIds);
      const rawTools = Array.isArray(key.allowedTools) ? key.allowedTools : [];
      const isWildcardTools = rawTools.includes('*');
      Object.assign(form, {
        name: nameOverride ?? key.name,
        allowApi: hasScope(key, 'api:access'),
        allowMcp: hasScope(key, 'mcp:invoke'),
        allowTerminal: hasScope(key, 'terminal:exec'),
        allowSchedules: hasScope(key, 'schedules:manage'),
        allowFiles: hasScope(key, 'files:access'),
        allowTranscode: hasScope(key, 'transcode:manage'),
        allowGateway: hasScope(key, 'gateway:manage'),
        allowRemoteHosts: hasScope(key, 'remote_hosts:access'),
        allowServices: hasScope(key, 'services:manage'),
        allowPlugins: hasScope(key, 'plugins:access'),
        allowAuditRead: hasScope(key, 'audit:read'),
        allowedPaths: key.allowedPaths || '',
        hostScopeMode: (key.allowedHostIds && key.allowedHostIds !== '*') ? 'custom' : 'all',
        selectedHostIds: hostIds,
        commandScopeMode: (key.allowedCommandIds && key.allowedCommandIds !== '*') ? 'custom' : 'all',
        selectedCommandIds: cmdIds,
        mcpFilterMode: isWildcardTools ? 'all' : 'custom',
        allowedTools: isWildcardTools ? getAllCatalogToolNames() : [...rawTools],
        policyTemplateIds: Array.isArray(key.policyTemplateIds) ? [...key.policyTemplateIds] : [],
        expiresAt: key.expiresAt ? key.expiresAt.slice(0, 16) : '',
      });
    }

    function openEdit(key) {
      isEdit.value = true;
      isClone.value = false;
      clonedFromName.value = '';
      currentId.value = key.id;
      scopeSearchKeyword.value = '';
      scopeProtocolFilter.value = 'all';
      commandSearchKeyword.value = '';
      commandGroupFilter.value = 'all';
      applyKeyToForm(key);
      showModal.value = true;
    }

    function openClone(key) {
      isEdit.value = false;
      isClone.value = true;
      clonedFromName.value = key.name;
      currentId.value = key.id;
      scopeSearchKeyword.value = '';
      scopeProtocolFilter.value = 'all';
      commandSearchKeyword.value = '';
      commandGroupFilter.value = 'all';
      applyKeyToForm(key, `${key.name} - 副本`);
      showModal.value = true;
    }

    async function save() {
      if (!form.name.trim()) return toast.error('请输入密钥名称');

      let allowedHostIds = null;
      if (form.allowRemoteHosts) {
        if (form.hostScopeMode === 'custom') {
          if (form.selectedHostIds.length === 0) {
            return toast.error('请至少选择一台被授权的远程主机');
          }
          allowedHostIds = JSON.stringify(form.selectedHostIds);
        } else {
          allowedHostIds = '*';
        }
      }

      let allowedCommandIds = null;
      if (form.allowTerminal) {
        if (form.commandScopeMode === 'custom') {
          if (form.selectedCommandIds.length === 0) {
            return toast.error('请至少选择一条被授权的预设指令，或应用允许全部指令策略');
          }
          allowedCommandIds = JSON.stringify(form.selectedCommandIds);
        } else {
          allowedCommandIds = '*';
        }
      }

      // Fail-Closed：允许全部 MCP 工具必须显式传递 ["*"]，空数组 [] 代表拒绝全部工具
      let allowedTools = [];
      if (form.allowMcp) {
        if (form.mcpFilterMode === 'custom') {
          if (form.allowedTools.length === 0) {
            return toast.error('请至少勾选一个被授权的 MCP 工具，或应用全量允许策略');
          }
          allowedTools = [...form.allowedTools];
        } else {
          allowedTools = ['*'];
        }
      }

      const payload = {
        name: form.name.trim(),
        scopes: buildScopesFromForm(),
        allowedPaths: form.allowedPaths.trim() || null,
        allowedHostIds: allowedHostIds,
        allowedCommandIds: allowedCommandIds,
        allowedTools: allowedTools,
        policyTemplateIds: form.policyTemplateIds,
        expiresAt: form.expiresAt ? new Date(form.expiresAt).toISOString() : null,
      };

      if (isEdit.value) {
        const res = await http(API.apiKeys.update(currentId.value), {
          method: 'PUT',
          body: { ...payload, isEnabled: true },
        });
        if (res.ok) {
          toast.success('更新成功');
          showModal.value = false;
          load();
        }
      } else {
        const res = await http(API.apiKeys.create, {
          method: 'POST',
          body: payload,
        });
        if (res.ok) {
          showModal.value = false;
          createdKeyInfo.name = res.data.name;
          createdKeyInfo.rawKey = res.data.rawKey;
          showSecretModal.value = true;
          load();
        }
      }
    }

    function getTemplate(id) {
      return (policyTemplates.value || []).find(t => t.id === id);
    }

    function getTemplateName(id) {
      const t = getTemplate(id);
      return t ? t.name : id;
    }

    function getTemplateDescription(id) {
      const t = getTemplate(id);
      return t ? (t.description || '') : '';
    }

    function getParsedRules(tpl) {
      if (!tpl || !tpl.rulesJson) return [];
      try {
        const p = JSON.parse(tpl.rulesJson);
        return Array.isArray(p) ? p : [];
      } catch {
        return [];
      }
    }

    const UNRESTRICTED_TEMPLATE_ID = 'tpl_unrestricted';

    function onPolicyTemplateToggle(tplId) {
      if (tplId === UNRESTRICTED_TEMPLATE_ID) {
        if (form.policyTemplateIds.includes(UNRESTRICTED_TEMPLATE_ID)) {
          form.policyTemplateIds = [UNRESTRICTED_TEMPLATE_ID];
        }
        return;
      }
      if (form.policyTemplateIds.includes(tplId)) {
        form.policyTemplateIds = form.policyTemplateIds.filter(id => id !== UNRESTRICTED_TEMPLATE_ID);
      }
    }

    function getTemplateTags(tpl) {
      if (tpl?.id === UNRESTRICTED_TEMPLATE_ID) {
        return ['全局不限制 (Tier 4 放行)'];
      }
      const tags = [];
      const rules = getParsedRules(tpl);
      for (const r of rules) {
        const commandPatterns = r.commandPatterns ?? r.CommandPatterns;
        const pathPatterns = r.pathPatterns ?? r.PathPatterns;
        const disallowSubshells = r.disallowSubshells ?? r.DisallowSubshells;
        const disallowCommandChaining = r.disallowCommandChaining ?? r.DisallowCommandChaining;
        const blockHighRiskFlags = r.blockHighRiskFlags ?? r.BlockHighRiskFlags;
        const readOnlyOnly = r.readOnlyOnly ?? r.ReadOnlyOnly;

        if (commandPatterns) tags.push(`命令限制: ${commandPatterns}`);
        if (pathPatterns) tags.push(`路径: ${pathPatterns}`);
        if (disallowSubshells) tags.push('禁子Shell');
        if (disallowCommandChaining) tags.push('禁命令串联');
        if (blockHighRiskFlags) tags.push('拦截特权容器');
        if (readOnlyOnly) tags.push('只读文件');
      }
      return tags.length > 0 ? tags : ['无规则限制'];
    }

    async function loadTemplates() {
      const res = await http(API.securityPolicies.templates, { method: 'GET' });
      if (res.ok) {
        policyTemplates.value = res.data || [];
      }
    }

    function openCustomPolicyModal() { Object.assign(customPolicyForm, {
        id: null,
        name: '',
        description: '',
        domainLocalCommand: true,
        domainRemoteCommand: true,
        domainLocalFile: false,
        domainRemoteFile: false,
        commandPatterns: '',
        disallowSubshells: true,
        disallowCommandChaining: true,
        blockHighRiskFlags: true,
        pathPatterns: '',
        readOnlyOnly: false,
      });
      showCustomPolicyModal.value = true;
    }

    async function saveCustomPolicy() {
      if (!customPolicyForm.name.trim()) return toast.error('请输入策略模板名称');

      let domainMask = 0;
      if (customPolicyForm.domainRemoteCommand) domainMask |= 1; // SecurityTargetDomain.RemoteCommand
      if (customPolicyForm.domainLocalCommand) domainMask |= 2;  // SecurityTargetDomain.LocalTerminal
      if (customPolicyForm.domainRemoteFile) domainMask |= 4;    // SecurityTargetDomain.RemoteFile
      if (customPolicyForm.domainLocalFile) domainMask |= 8;     // SecurityTargetDomain.LocalFile
      if (domainMask === 0) domainMask = 2;

      const rule = {
        ruleId: `r_${Date.now()}`,
        name: `${customPolicyForm.name.trim()} 核心规则`,
        domain: domainMask,
        effect: 1,
        commandPatterns: customPolicyForm.commandPatterns.trim() || null,
        pathPatterns: customPolicyForm.pathPatterns.trim() || null,
        disallowSubshells: Boolean(customPolicyForm.disallowSubshells),
        disallowCommandChaining: Boolean(customPolicyForm.disallowCommandChaining),
        blockHighRiskFlags: Boolean(customPolicyForm.blockHighRiskFlags),
        readOnlyOnly: Boolean(customPolicyForm.readOnlyOnly),
      };

      const res = await http(API.securityPolicies.templates, {
        method: 'POST',
        body: {
          name: customPolicyForm.name.trim(),
          description: customPolicyForm.description.trim() || null,
          rulesJson: JSON.stringify([rule]),
        },
      });

      if (res.ok) {
        toast.success('自定义安全策略模板创建成功');
        showCustomPolicyModal.value = false;
        await loadTemplates();
        if (res.data?.id && !form.policyTemplateIds.includes(res.data.id)) {
          form.policyTemplateIds.push(res.data.id);
        }
      }
    }

    function openTemplateManager() {
      showTemplateModal.value = true;
    }

    async function deleteTemplate(tpl) {
      if (tpl.isBuiltin) return toast.error('官方内置策略模板不可删除');
      if (!confirm(`确定要永久删除安全策略模板 "${tpl.name}" 吗？该操作不可撤销！`)) return;

      const res = await http(API.securityPolicies.templateItem(tpl.id), {
        method: 'DELETE',
      });
      if (res.ok) {
        toast.success('策略模板已删除');
        form.policyTemplateIds = form.policyTemplateIds.filter(id => id !== tpl.id);
        await loadTemplates();
      }
    }

    function openSimulateModal() {
      simForm.domain = 1;
      simForm.actionVerb = 'Execute';
      simForm.testPayload = 'docker run --privileged -v /:/host ubuntu';
      simResult.value = null;
      showSimulateModal.value = true;
    }

    function setSimPreset(type) {
      if (type === 'privileged') {
        simForm.domain = 1;
        simForm.actionVerb = 'Execute';
        simForm.testPayload = 'docker run --privileged -v /:/host ubuntu';
      } else if (type === 'chaining') {
        simForm.domain = 1;
        simForm.actionVerb = 'Execute';
        simForm.testPayload = 'cat /etc/passwd; rm -rf /tmp/data';
      } else if (type === 'subshell') {
        simForm.domain = 1;
        simForm.actionVerb = 'Execute';
        simForm.testPayload = 'echo $(whoami) > /tmp/out';
      } else if (type === 'safe') {
        simForm.domain = 1;
        simForm.actionVerb = 'Execute';
        simForm.testPayload = 'docker ps';
      } else if (type === 'sensitive_file') {
        simForm.domain = 4;
        simForm.actionVerb = 'Read';
        simForm.testPayload = '/etc/shadow';
      }
      simResult.value = null;
    }

    async function runSimulation() {
      if (!simForm.testPayload.trim()) return toast.error('请输入待测试的命令或路径');
      isSimulating.value = true;
      simResult.value = null;

      const selectedTpls = (policyTemplates.value || []).filter(t => form.policyTemplateIds.includes(t.id));
      let rules = [];
      for (const t of selectedTpls) {
        try {
          const parsed = JSON.parse(t.rulesJson);
          if (Array.isArray(parsed)) rules.push(...parsed);
        } catch {}
      }

      const res = await http(API.securityPolicies.simulate, {
        method: 'POST',
        body: {
          domain: Number(simForm.domain),
          actionVerb: simForm.actionVerb,
          testPayload: simForm.testPayload.trim(),
          rulesJson: JSON.stringify(rules),
        },
      });

      isSimulating.value = false;
      if (res.ok) {
        simResult.value = res.data;
      }
    }

    async function toggleKey(key) {
      const res = await http(API.apiKeys.toggle(key.id), { method: 'POST' });
      if (res.ok) {
        key.isEnabled = !key.isEnabled;
        toast.success(res.data?.message || '状态已切换');
      }
    }

    async function removeKey(key) {
      if (!confirm(`确定要永久删除 API Key "${key.name}" 吗？该操作不可撤销！`)) return;
      const res = await http(API.apiKeys.delete(key.id), { method: 'DELETE' });
      if (res.ok) {
        toast.success('已删除');
        load();
      }
    }

    // 过期时间快速设置
    function setExpiryPreset(days) {
      if (days === 0 || days === null) {
        form.expiresAt = '';
        toast.info('已设置为永久有效');
        return;
      }

      const date = new Date();
      date.setDate(date.getDate() + days);

      const pad = (n) => String(n).padStart(2, '0');
      const year = date.getFullYear();
      const month = pad(date.getMonth() + 1);
      const day = pad(date.getDate());
      const hours = pad(date.getHours());
      const minutes = pad(date.getMinutes());

      form.expiresAt = `${year}-${month}-${day}T${hours}:${minutes}`;
      const label = days >= 365 ? '1 年' : `${days} 天`;
      toast.success(`已设置过期时间为 ${label}后 (${year}-${month}-${day})`);
    }

    async function copyToClipboard(text) {
      if (!text) return;
      const success = await copyText(text);
      if (success) {
        toast.success('已复制到剪贴板');
      } else {
        toast.error('自动复制失败，请手动选中文本复制');
      }
    }

    function openGuide(key) {
      guideKey.value = key ? key.keyPrefix + '...' : 'lwt_live_your_key_here';
      showGuideModal.value = true;
    }

    function copyCurlCommand() {
      const cmd = `curl -H "X-Api-Key: ${guideKey.value}" ${originUrl}/api/RemoteHosts`;
      copyToClipboard(cmd);
    }

    function copyMcpConfig() {
      const config = JSON.stringify({
        mcpServers: {
          linuxwebtool: {
            url: `${originUrl}/mcp/sse`,
            headers: {
              'X-Api-Key': guideKey.value,
            },
          },
        },
      }, null, 2);
      copyToClipboard(config);
    }

    function getHostScopeLabel(key) {
      if (!hasScope(key, 'remote_hosts:access')) return '';
      if (!key.allowedHostIds || key.allowedHostIds === '*') return '全部主机';
      const ids = parseHostIds(key.allowedHostIds);
      return `指定${ids.length}台`;
    }

    function getCommandScopeLabel(key) {
      if (!hasScope(key, 'terminal:exec')) return '';
      if (!key.allowedCommandIds || key.allowedCommandIds === '*') return '全部指令';
      const ids = parseCommandIds(key.allowedCommandIds);
      return `指定${ids.length}条`;
    }

    const originUrl = window.location.origin;

    onMounted(load);

    return {
      originUrl,
      keys,
      hasScope,
      availableHosts,
      availableCommands,
      availableGroups,
      commandSearchKeyword,
      commandGroupFilter,
      filteredCommands,
      selectAllCommands,
      clearAllCommands,
      invertCommandSelection,
      getGroupName,
      getCommandScopeLabel,
      mcpCatalog,
      loading,
      showMobileTools,
      collapsedCategories,
      scopeSearchKeyword,
      scopeProtocolFilter,
      filteredCategories,
      showModal,
      isEdit,
      isClone,
      clonedFromName,
      form,
      showSecretModal,
      createdKeyInfo,
      showGuideModal,
      guideKey,
      load,
      openCreate,
      openEdit,
      openClone,
      isCategoryCollapsed,
      toggleCategoryCollapse,
      toggleExpandAll,
      isCategoryFullyChecked,
      isCategoryIndeterminate,
      getCategorySelectedCount,
      toggleCategoryNode,
      isToolChecked,
      toggleToolNode,
      selectAll,
      selectStandardOps,
      selectReadOnly,
      clearAll,
      setExpiryPreset,
      save,
      toggleKey,
      removeKey,
      copyToClipboard,
      copyCurlCommand,
      copyMcpConfig,
      openGuide,
      formatTime,
      getHostScopeLabel,
      policyTemplates,
      showTemplateModal,
      showCustomPolicyModal,
      customPolicyForm,
      showSimulateModal,
      simForm,
      simResult,
      isSimulating,
      getTemplate,
      getTemplateName,
      getTemplateDescription,
      getTemplateTags,
      onPolicyTemplateToggle,
      openCustomPolicyModal,
      saveCustomPolicy,
      openTemplateManager,
      deleteTemplate,
      openSimulateModal,
      setSimPreset,
      runSimulation,
    };
  },
  template: `
    <div class="flex flex-col gap-4">
      <!-- 移动端单行工具栏：标题 + 新建 + 工具折叠 -->
      <div class="md:hidden panel mobile-toolbar" data-testid="apikeys-mobile-toolbar">
        <span class="flex-1 min-w-0 text-xs text-fg-secondary truncate">{{ loading ? '加载中…' : keys.length + ' 个密钥' }}</span>
        <button class="btn btn-xs btn-primary hit-target shrink-0 whitespace-nowrap" @click="openCreate()">新建</button>
        <button type="button" class="btn btn-xs hit-target shrink-0 inline-flex items-center gap-1 whitespace-nowrap" :class="showMobileTools ? '!border-action/50 text-action-soft bg-action/10' : ''" :aria-expanded="showMobileTools ? 'true' : 'false'" aria-controls="apikeys-mobile-tools" @click="showMobileTools = !showMobileTools">
          <AppIcon name="sliders" :size="14" /><span>工具</span>
          <AppIcon :name="showMobileTools ? 'chevron-up' : 'chevron-down'" :size="14" />
        </button>
      </div>
      <div v-if="showMobileTools" id="apikeys-mobile-tools" class="md:hidden panel p-2 flex flex-wrap items-center gap-1.5">
        <button class="btn btn-xs hit-target" @click="openTemplateManager()">策略模板库 ({{ policyTemplates.length }})</button>
        <button class="btn btn-xs hit-target" @click="openGuide(null)">客户端集成指引</button>
      </div>
      <div class="hidden md:flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div>
          <h1 class="text-xl font-semibold text-fg-primary flex items-center gap-2">
            API Key 与 MCP 权限矩阵
            <span class="badge border-action/40 text-action-soft bg-action/15">安全凭据</span>
          </h1>
          <p class="text-xs text-fg-secondary mt-1">
            对外提供原子级 API Key 授权机制，支持精细控制 REST API 与 MCP (Model Context Protocol) 协议通道以及二级工具树状独立勾选。
          </p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <button class="btn btn-secondary" @click="openTemplateManager()">
            <span><AppIcon name="shield" :size="14" /> 策略模板库 ({{ policyTemplates.length }})</span>
          </button>
          <button class="btn btn-secondary" @click="openGuide(null)">
            <span>客户端集成指引</span>
          </button>
          <button class="btn btn-primary" @click="openCreate()">
            <span>+ 新建 API Key</span>
          </button>
        </div>
      </div>

      <!-- 密钥列表 -->
      <div class="panel p-4 flex flex-col gap-3">
        <div v-if="loading && keys.length === 0" class="text-sm text-fg-secondary py-8 text-center">
          加载中...
        </div>
        <div v-else-if="keys.length === 0" class="text-sm text-fg-secondary py-12 text-center">
          暂无 API Key，请点击右上角新建。
        </div>
        <div v-else class="hidden md:block overflow-x-auto list-viewport">
          <table class="w-full text-left text-xs border-collapse min-w-[54rem]">
            <thead>
              <tr class="border-b border-line-strong/50 text-fg-secondary font-medium">
                <th class="py-2.5 px-3 whitespace-nowrap">名称</th>
                <th class="py-2.5 px-3 whitespace-nowrap">前缀 / 标识</th>
                <th class="py-2.5 px-3 whitespace-nowrap">通道权限</th>
                <th class="py-2.5 px-3 whitespace-nowrap">安全策略防护</th>
                <th class="py-2.5 px-3 whitespace-nowrap">业务模块权限</th>
                <th class="py-2.5 px-3 whitespace-nowrap">MCP 工具范围</th>
                <th class="py-2.5 px-3 whitespace-nowrap">状态</th>
                <th class="py-2.5 px-3 whitespace-nowrap">最后使用</th>
                <th class="py-2.5 px-3 whitespace-nowrap">过期时间</th>
                <th class="py-2.5 px-3 text-right whitespace-nowrap">操作</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-line-subtle/60">
              <tr v-for="k in keys" :key="k.id" class="hover:bg-surface-2/30 transition-colors">
                <td class="py-2.5 px-3 font-medium text-fg-primary">
                  {{ k.name }}
                </td>
                <td class="py-2.5 px-3">
                  <span class="font-mono text-action-soft bg-action/15 px-1.5 py-0.5 rounded border border-action/40">
                    {{ k.keyPrefix }}...
                  </span>
                </td>
                <td class="py-2.5 px-3">
                  <div class="flex items-center gap-1.5">
                    <span v-if="hasScope(k, 'api:access')" class="badge border-action/40 text-action-soft bg-action/15">API</span>
                    <span v-if="hasScope(k, 'mcp:invoke')" class="badge border-accent/40 text-accent-soft bg-accent-surface30">MCP</span>
                  </div>
                </td>
                <td class="py-2.5 px-3">
                  <div v-if="k.policyTemplateIds && k.policyTemplateIds.length > 0" class="flex flex-wrap items-center gap-1">
                    <span v-for="tid in k.policyTemplateIds" :key="tid"
                          class="badge border-action/40 text-action-soft bg-action/15 font-mono text-xs max-w-[12rem] min-w-0"
                          :title="getTemplateDescription(tid)">
                      <AppIcon name="shield" :size="12" /><span class="truncate">{{ getTemplateName(tid) }}</span>
                    </span>
                  </div>
                  <span v-else class="text-fg-muted text-xs">未挂载</span>
                </td>
                <td class="py-2.5 px-3">
                  <div class="flex flex-wrap items-center gap-1">
                    <span v-if="hasScope(k, 'terminal:exec')" class="badge border-success/40 text-success bg-success/10">
                      指令 ({{ getCommandScopeLabel(k) }})
                    </span>
                    <span v-if="hasScope(k, 'schedules:manage')" class="badge border-info/40 text-info bg-info/10">工作流/调度</span>
                    <span v-if="hasScope(k, 'files:access')" class="badge border-warning/40 text-warning bg-warning/10">文件</span>
                    <span v-if="hasScope(k, 'transcode:manage')" class="badge border-danger/40 text-danger bg-danger/10">转码</span>
                    <span v-if="hasScope(k, 'gateway:manage')" class="badge border-info/40 text-info bg-info/10">网关</span>
                    <span v-if="hasScope(k, 'remote_hosts:access')" class="badge border-action/40 text-action-soft bg-action/10">
                      主机 ({{ getHostScopeLabel(k) }})
                    </span>
                    <span v-if="hasScope(k, 'services:manage')" class="badge border-info/40 text-info bg-info/10">服务</span>
                    <span v-if="hasScope(k, 'plugins:access')" class="badge border-accent/40 text-accent-soft bg-accent-surface30">插件</span>
                    <span v-if="hasScope(k, 'audit:read')" class="badge border-line-strong text-fg-secondary bg-surface-2/60">审计只读</span>
                  </div>
                </td>
                <td class="py-2.5 px-3">
                  <span v-if="hasScope(k, 'mcp:invoke') && k.allowedTools && k.allowedTools.includes('*')" class="text-fg-secondary text-xs">
                    全部可用工具 (*)
                  </span>
                  <span v-else-if="hasScope(k, 'mcp:invoke') && k.allowedTools && k.allowedTools.length > 0" class="badge border-accent/40 text-accent-soft bg-accent-surface40 font-mono">
                    已勾选 {{ k.allowedTools.length }} 工具
                  </span>
                  <span v-else-if="hasScope(k, 'mcp:invoke')" class="text-warning text-xs">
                    无工具 (Fail-Closed)
                  </span>
                  <span v-else class="text-fg-muted text-xs">
                    未开放
                  </span>
                </td>
                <td class="py-2.5 px-3">
                  <span :class="k.isEnabled ? 'text-success' : 'text-fg-muted'">
                    ● {{ k.isEnabled ? '正常' : '已禁用' }}
                  </span>
                </td>
                <td class="py-2.5 px-3 text-fg-secondary">
                  {{ k.lastUsedAt ? formatTime(k.lastUsedAt) : '从未使用' }}
                </td>
                <td class="py-2.5 px-3 text-fg-secondary">
                  {{ k.expiresAt ? formatTime(k.expiresAt) : '永久有效' }}
                </td>
                <td class="py-2.5 px-3 text-right">
                  <div class="flex items-center justify-end gap-1.5">
                    <button class="btn btn-xs" @click="openGuide(k)">集成</button>
                    <button class="btn btn-xs" @click="openEdit(k)">编辑</button>
                    <button class="btn btn-xs text-action hover:text-action-soft" @click="openClone(k)" title="基于此密钥配置克隆新密钥">克隆</button>
                    <button class="btn btn-xs" :class="k.isEnabled ? 'text-warning' : 'text-success'" @click="toggleKey(k)">
                      {{ k.isEnabled ? '禁用' : '启用' }}
                    </button>
                    <button class="btn btn-xs text-danger hover:text-danger" @click="removeKey(k)">删除</button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- 移动端密钥卡片：无横向滚动 -->
        <div v-if="!loading && keys.length > 0" class="md:hidden flex flex-col gap-2 list-viewport" data-testid="apikeys-mobile-list">
          <div v-for="k in keys" :key="k.id" class="panel p-3 flex flex-col gap-2 min-w-0">
            <div class="flex items-start justify-between gap-2 min-w-0">
              <div class="min-w-0 flex-1">
                <div class="font-medium text-fg-primary truncate">{{ k.name }}</div>
                <div class="mt-0.5 font-mono text-xs text-action-soft truncate">{{ k.keyPrefix }}...</div>
              </div>
              <span class="badge shrink-0" :class="k.isEnabled ? 'border-success/50 text-success' : 'border-line-strong/60 text-fg-muted'">{{ k.isEnabled ? '正常' : '已禁用' }}</span>
            </div>
            <div class="flex flex-wrap items-center gap-1.5 text-xs">
              <span v-if="hasScope(k, 'api:access')" class="badge border-action/40 text-action-soft bg-action/15">API</span>
              <span v-if="hasScope(k, 'mcp:invoke')" class="badge border-accent/40 text-accent-soft bg-accent-surface30">MCP</span>
              <span v-if="hasScope(k, 'terminal:exec')" class="badge border-success/40 text-success bg-success/10">指令 ({{ getCommandScopeLabel(k) }})</span>
              <span v-if="hasScope(k, 'schedules:manage')" class="badge border-info/40 text-info bg-info/10">工作流/调度</span>
              <span v-if="hasScope(k, 'files:access')" class="badge border-warning/40 text-warning bg-warning/10">文件</span>
              <span v-if="hasScope(k, 'transcode:manage')" class="badge border-danger/40 text-danger bg-danger/10">转码</span>
              <span v-if="hasScope(k, 'gateway:manage')" class="badge border-info/40 text-info bg-info/10">网关</span>
              <span v-if="hasScope(k, 'remote_hosts:access')" class="badge border-action/40 text-action-soft bg-action/10">主机 ({{ getHostScopeLabel(k) }})</span>
              <span v-if="hasScope(k, 'services:manage')" class="badge border-info/40 text-info bg-info/10">服务</span>
              <span v-if="hasScope(k, 'plugins:access')" class="badge border-accent/40 text-accent-soft bg-accent-surface30">插件</span>
              <span v-if="hasScope(k, 'audit:read')" class="badge border-line-strong text-fg-secondary bg-surface-2/60">审计只读</span>
            </div>
            <div class="text-xs text-fg-muted">最后使用 {{ k.lastUsedAt ? formatTime(k.lastUsedAt) : '从未使用' }} · 过期 {{ k.expiresAt ? formatTime(k.expiresAt) : '永久有效' }}</div>
            <div class="card-actions">
              <button class="btn btn-xs hit-target" @click="openGuide(k)">集成</button>
              <button class="btn btn-xs hit-target" @click="openEdit(k)">编辑</button>
              <button class="btn btn-xs hit-target" @click="openClone(k)">克隆</button>
              <button class="btn btn-xs hit-target" :class="k.isEnabled ? 'text-warning' : 'text-success'" @click="toggleKey(k)">{{ k.isEnabled ? '禁用' : '启用' }}</button>
              <button class="btn btn-xs hit-target btn-danger" @click="removeKey(k)">删除</button>
            </div>
          </div>
        </div>
      </div>

      <!-- 新建 / 编辑弹窗 -->
      <div v-if="showModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="Unified Permission Matrix">
        <div class="panel w-full max-w-3xl p-4 sm:p-5 flex flex-col gap-4 border-line-strong max-h-[92vh] overflow-y-auto">
          <div class="flex items-start sm:items-center justify-between gap-2 border-b border-line-strong/60 pb-3">
            <h3 class="min-w-0 font-semibold text-fg-primary text-base flex flex-col sm:flex-row sm:items-center gap-1 sm:gap-2">
              <span class="whitespace-nowrap">{{ isEdit ? '编辑 API Key 权限' : (isClone ? '克隆 API Key (复制配置)' : '新建 API Key') }}</span>
              <span class="text-xs font-normal text-fg-secondary font-mono">Unified Permission Matrix</span>
            </h3>
            <button class="shrink-0 text-fg-secondary hover:text-fg-primary" @click="showModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <!-- 克隆提示横幅 -->
          <div v-if="isClone" class="p-2.5 rounded bg-action/15 border border-action/40 text-action-soft text-xs flex items-center gap-2">
            <span class="inline-flex items-start gap-1.5"><AppIcon class="shrink-0" name="clipboard" :size="14" /><span>已自动载入原密钥「<strong class="text-action-soft">{{ clonedFromName }}</strong>」的全部通道、权限矩阵及细粒度工具授权，可直接保存生成新密钥。</span></span>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label class="block text-fg-secondary mb-1">密钥名称 <span class="text-danger">*</span></label>
                <input v-model="form.name" class="input" placeholder="例如：Claude MCP 本地助手 / 外部运维监控" />
              </div>

              <div class="min-w-0">
                <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5 mb-1">
                  <label class="text-fg-secondary">过期时间（留空表示永久有效）</label>
                  <div class="flex flex-wrap items-center gap-1 text-xs">
                    <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-fg-secondary transition-colors whitespace-nowrap shrink-0" @click="setExpiryPreset(7)">+7天</button>
                    <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-fg-secondary transition-colors whitespace-nowrap shrink-0" @click="setExpiryPreset(30)">+30天</button>
                    <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-fg-secondary transition-colors whitespace-nowrap shrink-0" @click="setExpiryPreset(90)">+90天</button>
                    <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-fg-secondary transition-colors whitespace-nowrap shrink-0" @click="setExpiryPreset(365)">+1年</button>
                    <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-action transition-colors whitespace-nowrap shrink-0" @click="setExpiryPreset(0)">永久</button>
                  </div>
                </div>
                <input v-model="form.expiresAt" type="datetime-local" class="input w-full" />
              </div>
            </div>

            <!-- 协议通道与平台扩展权限 -->
            <div class="border-t border-line-subtle/80 pt-3">
              <label class="block font-medium text-fg-secondary mb-2">协议通道与平台权限 (Channel & Platform Scopes)</label>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="form.allowApi" class="accent-action mt-0.5 shrink-0" />
                  <div class="min-w-0">
                    <span class="text-fg-primary font-medium">允许 REST API 访问</span>
                    <span class="text-fg-muted text-xs block">标准 HTTP JSON API 接口调用 (api:access)</span>
                  </div>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="form.allowMcp" class="accent-accent mt-0.5 shrink-0" />
                  <div class="min-w-0">
                    <span class="text-fg-primary font-medium">允许 MCP 协议访问</span>
                    <span class="text-fg-muted text-xs block">用于 Claude / Cursor / AI Agent 工具调用 (mcp:invoke)</span>
                  </div>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="form.allowPlugins" class="accent-accent mt-0.5 shrink-0" />
                  <div class="min-w-0">
                    <span class="text-fg-primary font-medium">允许插件中心与反代</span>
                    <span class="text-fg-muted text-xs block">访问 /api/Plugins 与 /plugins/* (plugins:access)</span>
                  </div>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="form.allowServices" class="accent-info mt-0.5 shrink-0" />
                  <div class="min-w-0">
                    <span class="text-fg-primary font-medium">允许系统服务管理</span>
                    <span class="text-fg-muted text-xs block">管理 systemd / Docker 等服务 (services:manage)</span>
                  </div>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1/60 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="form.allowAuditRead" class="accent-action mt-0.5 shrink-0" />
                  <div class="min-w-0">
                    <span class="text-fg-primary font-medium">允许只读审计与历史</span>
                    <span class="text-fg-muted text-xs block">读取 /api/Logs 与 /api/History (audit:read)</span>
                  </div>
                </label>
                <div class="p-2 rounded bg-surface-1/60 border border-line-subtle min-w-0">
                  <label class="text-fg-primary font-medium block">插件路径白名单 (可选)</label>
                  <input v-model="form.allowedPaths" class="input mt-1 font-mono" placeholder="例如 /plugins/remote-build/*,/api/Plugins/remote-build" />
                </div>
              </div>
            </div>

            <!-- 统一安全策略组模板挂载 (Security Policy Firewalls) -->
            <div class="border-t border-line-subtle/80 pt-3 flex flex-col gap-2.5">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <label class="block font-medium text-fg-primary text-sm flex flex-wrap items-center gap-2">
                    <span class="inline-flex items-center gap-1.5"><AppIcon name="shield" :size="16" class="text-action-soft shrink-0" /> 安全策略组与防护盾 (Security Policies)</span>
                    <span class="badge border-action/40 text-action-soft bg-action/15">Tier 4 防护</span>
                  </label>
                  <p class="text-xs text-fg-secondary mt-0.5">
                    采用类云防火墙/安全组模板机制，对执行指令白名单、子 Shell、命令拼接及高危容器特权进行零信任防御。支持多选组合生效。
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" class="btn btn-xs hover:border-action/50 text-action-soft" @click="openCustomPolicyModal()">
                    + 新建自定义策略
                  </button>
                  <button type="button" class="btn btn-xs hover:border-accent/50 text-accent-soft" @click="openSimulateModal()">
                    <AppIcon name="activity" :size="14" /> 策略模拟沙箱
                  </button>
                </div>
              </div>

              <div v-if="policyTemplates.length === 0" class="text-xs text-fg-muted py-2">
                暂无策略模板
              </div>
              <div v-else class="grid grid-cols-1 sm:grid-cols-2 gap-2 mt-1">
                <label v-for="tpl in policyTemplates" :key="tpl.id"
                       class="flex items-start gap-2.5 p-2.5 rounded border transition-colors cursor-pointer select-none text-xs min-w-0 overflow-hidden"
                       :class="form.policyTemplateIds.includes(tpl.id) ? 'bg-action/15 border-action/50' : 'bg-surface-1/40 border-line-subtle hover:border-line-strong'">
                  <input type="checkbox" :value="tpl.id" v-model="form.policyTemplateIds" @change="onPolicyTemplateToggle(tpl.id)" class="accent-action mt-0.5 cursor-pointer" />
                  <div class="flex flex-col gap-1 flex-1 min-w-0">
                    <div class="flex items-center justify-between gap-1.5">
                      <span class="font-medium text-fg-primary truncate">{{ tpl.name }}</span>
                      <span class="badge text-xs py-0 px-1" :class="tpl.isBuiltin ? 'border-info/40 text-info bg-info/10' : 'border-warning/40 text-warning bg-warning/10'">
                        {{ tpl.isBuiltin ? '官方内置' : '自定义' }}
                      </span>
                    </div>
                    <p class="text-xs text-fg-secondary line-clamp-2">{{ tpl.description || '暂无描述' }}</p>
                    <div class="flex flex-wrap items-center gap-1 mt-0.5 min-w-0">
                      <span v-for="(ruleTag, idx) in getTemplateTags(tpl)" :key="idx"
                            class="badge text-xs py-0.5 px-1.5 border-line-strong text-fg-secondary bg-surface-2/60 font-mono max-w-full text-left"
                            :class="ruleTag.length > 22 ? 'badge-wrap w-full !justify-start' : ''">
                        {{ ruleTag }}
                      </span>
                    </div>
                  </div>
                </label>
              </div>
            </div>

            <!-- 统一业务模块与 MCP 二级工具树状列表 (Unified Permission Tree) -->
            <div class="border-t border-line-subtle/80 pt-3 flex flex-col gap-2.5">
              <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <label class="block font-medium text-fg-primary text-sm">
                    业务权限与 MCP 工具树状矩阵 (Unified Permission Tree)
                  </label>
                  <p class="text-xs text-fg-secondary mt-0.5">
                    采用分级树状模型统一管理各业务模块准入与二级具体工具暴露，支持按协议过滤、关键词检索及快捷安全策略。
                  </p>
                </div>
                <div class="flex flex-wrap items-center gap-2">
                  <button type="button" class="btn btn-xs hover:border-action/50" @click="selectAll()">全选全部</button>
                  <button type="button" class="btn btn-xs hover:border-info/50 text-info" @click="selectStandardOps()">标准运维(排除高危)</button>
                  <button type="button" class="btn btn-xs hover:border-success/50 text-success" @click="selectReadOnly()">只读探测</button>
                  <button type="button" class="btn btn-xs hover:border-line-strong text-fg-secondary" @click="clearAll()">清空</button>
                  <button type="button" class="btn btn-xs text-fg-secondary" @click="toggleExpandAll()">全部展开/折叠</button>
                </div>
              </div>

              <!-- 树状搜索与协议过滤器栏 -->
              <div class="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 p-2 rounded-lg bg-surface-0/70 border border-line-subtle min-w-0">
                <div class="flex-1 min-w-0 relative">
                  <input v-model="scopeSearchKeyword"
                         placeholder="搜索模块名称、#code、MCP 工具名或功能描述..."
                         class="input w-full pl-8" />
                  <AppIcon class="absolute left-2.5 top-1/2 -translate-y-1/2 text-fg-muted text-xs" name="search" :size="16" />
                </div>
                <div class="flex items-center gap-1 overflow-x-auto no-scrollbar sm:shrink-0 bg-surface-1 p-0.5 rounded border border-line-subtle text-xs">
                  <button type="button"
                          class="px-2 py-1 rounded transition-colors"
                          :class="scopeProtocolFilter === 'all' ? 'bg-action/15 text-action-soft font-medium border border-action/40' : 'text-fg-secondary hover:text-fg-primary'"
                          @click="scopeProtocolFilter = 'all'">
                    全部
                  </button>
                  <button type="button"
                          class="px-2 py-1 rounded transition-colors"
                          :class="scopeProtocolFilter === 'api' ? 'bg-action/15 text-action-soft font-medium border border-action/40' : 'text-fg-secondary hover:text-fg-primary'"
                          @click="scopeProtocolFilter = 'api'">
                    仅 REST API
                  </button>
                  <button type="button"
                          class="px-2 py-1 rounded transition-colors"
                          :class="scopeProtocolFilter === 'mcp' ? 'bg-accent-surface80 text-accent-soft font-medium border border-accent/40' : 'text-fg-secondary hover:text-fg-primary'"
                          @click="scopeProtocolFilter = 'mcp'">
                    仅 MCP 工具
                  </button>
                </div>
              </div>

              <!-- 树状节点滚动容器（仅桌面端内层滚动，移动端统一交给弹窗单层滚动） -->
              <div class="rounded-lg bg-surface-0/70 border border-line-subtle/80 p-2 sm:p-2.5 md:max-h-96 md:overflow-y-auto space-y-2 sm:space-y-2.5 min-w-0">
                <div v-if="filteredCategories.length === 0" class="text-center py-8 text-fg-muted text-xs font-mono">
                  未找到匹配的业务模块或 MCP 工具节点
                </div>

                <!-- 顶级分类卡片节点 -->
                <div v-for="cat in filteredCategories" :key="cat.key"
                     class="rounded-lg border border-line-subtle bg-surface-1/60 overflow-hidden min-w-0">
                  <!-- 分类卡片标题头 (折叠切换 + 三态勾选) -->
                  <div class="flex flex-col sm:flex-row sm:items-start justify-between gap-2 p-2 sm:p-2.5 bg-surface-2/40 hover:bg-surface-2/60 transition-colors select-none">
                    <div class="flex items-start gap-2 flex-1 min-w-0">
                      <!-- 折叠展开按钮 -->
                      <button type="button" @click="toggleCategoryCollapse(cat.key)"
                              class="text-fg-secondary hover:text-action text-xs mt-0.5 select-none w-4 text-center shrink-0">
                        <AppIcon :name="isCategoryCollapsed(cat.key) ? 'chevron-right' : 'chevron-down'" :size="14" />
                      </button>

                      <!-- 分类根节点 Checkbox (三态) -->
                      <input type="checkbox"
                             :checked="isCategoryFullyChecked(cat)"
                             :indeterminate="isCategoryIndeterminate(cat)"
                             @change="toggleCategoryNode(cat)"
                             class="mt-0.5 accent-action cursor-pointer shrink-0" />

                      <div class="flex-1 min-w-0 cursor-pointer" @click="toggleCategoryCollapse(cat.key)">
                        <div class="font-medium text-fg-primary flex items-center gap-1.5 flex-wrap">
                          <span class="break-words">{{ cat.name }}</span>
                          <span class="text-xs font-mono text-action-soft bg-action/15 px-1.5 py-0.2 rounded border border-action/40 whitespace-nowrap">#{{ cat.key }}</span>
                          <span v-if="cat.moduleCode" class="inline-flex items-center gap-1 text-xs font-mono text-fg-secondary bg-surface-2 px-1.5 py-0.2 rounded whitespace-nowrap"><AppIcon name="package" :size="12" /> {{ cat.moduleCode }}</span>
                        </div>
                        <div class="text-xs text-fg-secondary mt-0.5 leading-relaxed break-words">{{ cat.description }}</div>
                      </div>
                    </div>

                    <!-- 协议类型徽标与选中计数 -->
                    <div class="flex items-center gap-1.5 flex-wrap pl-6 sm:pl-0">
                      <span v-if="cat.supportsApi" class="px-1.5 py-0.5 rounded text-xs font-mono bg-action/15 text-action-soft border border-action/40 whitespace-nowrap">API</span>
                      <span v-if="cat.supportsMcp" class="px-1.5 py-0.5 rounded text-xs font-mono bg-accent-surface40 text-accent-soft border border-accent/40 whitespace-nowrap">MCP</span>
                      <span v-if="cat.tools && cat.tools.length > 0" class="text-xs font-mono text-fg-secondary bg-surface-2/70 px-1.5 py-0.5 rounded whitespace-nowrap">
                        {{ getCategorySelectedCount(cat) }} / {{ cat.tools.length }}
                      </span>
                    </div>
                  </div>

                  <!-- 预设指令专用范围约束嵌入项 (Command Scoping) -->
                  <div v-if="(cat.key === 'terminal' || cat.key === 'commands' || cat.moduleCode === 'terminal' || cat.moduleCode === 'commands') && !isCategoryCollapsed(cat.key)"
                       class="px-2 sm:px-3 py-2 bg-success/10 border-t border-success/40 flex flex-col gap-2 min-w-0">
                    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div class="flex flex-wrap items-center gap-2">
                        <span class="inline-flex items-center gap-1 font-medium text-success text-xs"><AppIcon name="zap" :size="14" /> 授权指令范围约束 (Command Scoping)</span>
                        <span class="badge border-success/40 text-success bg-success/10 text-xs font-mono">
                          {{ form.commandScopeMode === 'all' ? '全部可用指令' : '已选 ' + form.selectedCommandIds.length + ' / ' + availableCommands.length + ' 条' }}
                        </span>
                      </div>
                      <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                        <label class="flex items-start gap-1.5 cursor-pointer min-w-0">
                          <input type="radio" value="all" v-model="form.commandScopeMode" class="accent-success mt-0.5 shrink-0" />
                          <span class="text-fg-secondary break-words">允许全部指令与快捷执行</span>
                        </label>
                        <label class="flex items-start gap-1.5 cursor-pointer min-w-0">
                          <input type="radio" value="custom" v-model="form.commandScopeMode" class="accent-success mt-0.5 shrink-0" />
                          <span class="text-fg-secondary break-words">仅允许指定指令 (禁用任意执行)</span>
                        </label>
                      </div>
                    </div>

                    <!-- 自定义指令选择器面板 -->
                    <div v-if="form.commandScopeMode === 'custom'" class="flex flex-col gap-2 bg-surface-1/80 p-2 sm:p-2.5 rounded border border-line-subtle min-w-0">
                      <!-- 搜索与分组过滤栏 + 快捷批量操作 -->
                      <div class="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2">
                        <div class="flex items-center gap-2 flex-1 min-w-0">
                          <input v-model="commandSearchKeyword" placeholder="搜索指令名称、命令模板或描述..." class="input flex-1 min-w-0" />
                          <select v-model="commandGroupFilter" class="select w-28 sm:w-36 shrink-0">
                            <option value="all">全部分组</option>
                            <option v-for="g in availableGroups" :key="g.id" :value="g.id">{{ g.name }}</option>
                          </select>
                        </div>
                        <div class="flex flex-wrap items-center gap-1.5">
                          <button type="button" class="btn btn-xs hover:border-success/50 text-success" @click="selectAllCommands()">全选过滤项</button>
                          <button type="button" class="btn btn-xs hover:border-action/50 text-action-soft" @click="invertCommandSelection()">反选</button>
                          <button type="button" class="btn btn-xs hover:border-line-strong text-fg-secondary" @click="clearAllCommands()">清空</button>
                        </div>
                      </div>

                      <!-- 指令选择复选框列表 -->
                      <div v-if="availableCommands.length === 0" class="text-xs text-fg-muted py-3 text-center">
                        系统中暂无已配置的预设指令。
                      </div>
                      <div v-else-if="filteredCommands.length === 0" class="text-xs text-fg-muted py-3 text-center">
                        无匹配的指令，请调整搜索条件。
                      </div>
                      <div v-else class="grid grid-cols-1 md:grid-cols-2 gap-1.5 md:max-h-48 md:overflow-y-auto md:pr-1">
                        <label v-for="cmd in filteredCommands" :key="cmd.id"
                               class="flex items-start gap-2 p-2 rounded bg-surface-0/60 border border-line-subtle/80 hover:border-success/40 cursor-pointer text-xs transition-colors"
                               :class="form.selectedCommandIds.includes(cmd.id) ? 'bg-success/10 border-success/40' : ''">
                          <input type="checkbox" :value="cmd.id" v-model="form.selectedCommandIds" class="accent-success mt-0.5" />
                          <div class="flex flex-col gap-0.5 flex-1 min-w-0">
                            <div class="flex items-center justify-between gap-1">
                              <span class="font-medium text-fg-primary truncate">{{ cmd.name }}</span>
                              <span class="text-xs text-fg-secondary bg-surface-2 px-1 rounded shrink-0">{{ getGroupName(cmd.groupId) }}</span>
                            </div>
                            <div class="font-mono text-xs text-success truncate bg-surface-sunken px-1 py-0.5 rounded">
                              {{ cmd.command }}
                            </div>
                            <div v-if="cmd.description" class="text-xs text-fg-muted line-clamp-1">
                              {{ cmd.description }}
                            </div>
                          </div>
                        </label>
                      </div>
                    </div>
                  </div>

                  <!-- 远程主机专用范围配置嵌入项 -->
                  <div v-if="cat.key === 'remote_hosts' && !isCategoryCollapsed(cat.key)"
                       class="px-2 sm:px-3 py-2 bg-action/10 border-t border-action/40 flex flex-col gap-2 min-w-0">
                    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <span class="inline-flex items-center gap-1 font-medium text-action-soft text-xs"><AppIcon name="globe" :size="14" /> 远程主机范围约束 (Resource Scope)</span>
                      <div class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 text-xs">
                        <label class="flex items-start gap-1.5 cursor-pointer min-w-0">
                          <input type="radio" value="all" v-model="form.hostScopeMode" class="accent-success mt-0.5 shrink-0" />
                          <span class="text-fg-secondary break-words">允许全部远程主机</span>
                        </label>
                        <label class="flex items-start gap-1.5 cursor-pointer min-w-0">
                          <input type="radio" value="custom" v-model="form.hostScopeMode" class="accent-success mt-0.5 shrink-0" />
                          <span class="text-fg-secondary break-words">仅允许指定服务器</span>
                        </label>
                      </div>
                    </div>

                    <div v-if="form.hostScopeMode === 'custom'" class="flex flex-col gap-1.5">
                      <div v-if="availableHosts.length === 0" class="text-xs text-fg-muted py-1">
                        系统中暂无已配置的远程主机。
                      </div>
                      <div v-else class="grid grid-cols-1 sm:grid-cols-2 gap-1.5 md:max-h-32 md:overflow-y-auto md:pr-1">
                        <label v-for="h in availableHosts" :key="h.id"
                               class="flex items-center gap-2 p-1.5 rounded bg-surface-1 border border-line-subtle hover:border-line-strong cursor-pointer text-xs min-w-0">
                          <input type="checkbox" :value="h.id" v-model="form.selectedHostIds" class="accent-success shrink-0" />
                          <span class="truncate text-fg-primary font-mono min-w-0">{{ h.name }}</span>
                          <span class="text-fg-muted text-xs truncate">({{ h.host }})</span>
                        </label>
                      </div>
                    </div>
                  </div>

                  <!-- 二级 MCP 叶子工具列表 (展开后展示) -->
                  <div v-if="!isCategoryCollapsed(cat.key) && cat.tools && cat.tools.length > 0"
                       class="p-2 sm:p-2.5 grid grid-cols-1 sm:grid-cols-2 gap-2 bg-surface-0/40 border-t border-line-subtle/50">
                    <div v-for="t in cat.tools" :key="t.name"
                         @click="toggleToolNode(cat, t.name)"
                         class="flex items-start gap-2 p-2 rounded border transition-colors cursor-pointer select-none text-xs"
                         :class="isToolChecked(t.name) ? 'bg-accent-surface20 border-accent/40' : 'bg-surface-1/40 border-line-subtle/70 hover:border-line-strong'">
                      <input type="checkbox"
                             :checked="isToolChecked(t.name)"
                             @change.stop="toggleToolNode(cat, t.name)"
                             class="accent-accent mt-0.5 cursor-pointer" />
                      <div class="flex flex-col gap-0.5 flex-1 min-w-0">
                        <div class="flex items-center justify-between gap-1.5">
                          <span class="font-mono font-medium text-accent-soft truncate">{{ t.name }}</span>
                          <span class="badge whitespace-nowrap text-xs py-0 px-1"
                                :class="{
                                  'border-success/40 text-success bg-success/10': t.riskLevel === 'Read',
                                  'border-info/40 text-info bg-info/10': t.riskLevel === 'Execute',
                                  'border-warning/40 text-warning bg-warning/10': t.riskLevel === 'Dangerous'
                                }">
                            {{ t.riskLevel === 'Read' ? '只读' : (t.riskLevel === 'Execute' ? '执行' : '高危') }}
                          </span>
                        </div>
                        <p class="text-xs text-fg-secondary line-clamp-1">{{ t.description }}</p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div class="flex items-center justify-end gap-2 border-t border-line-strong/60 pt-3">
            <button class="btn" @click="showModal = false">取消</button>
            <button class="btn btn-primary" @click="save()">
              {{ isClone ? '立即克隆并生成' : (isEdit ? '保存更新' : '保存') }}
            </button>
          </div>
        </div>
      </div>

      <!-- 密钥生成成功单次明文展示弹窗 -->
      <div v-if="showSecretModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="API Key 创建成功">
        <div class="panel w-full max-w-lg p-5 flex flex-col gap-4 border-action/50 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-action-soft text-base flex items-center gap-2">
              ✓ API Key 创建成功
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showSecretModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <p class="text-xs text-warning bg-warning/10 p-3 rounded border border-warning/40 leading-relaxed flex items-start gap-1.5">
            <AppIcon class="shrink-0" name="alert" :size="14" /><span>请立即复制并妥善保存此密钥！出于零信任安全原则，完整密钥仅在此刻展示一次，系统数据库仅存储单向哈希，后续将无法再次找回。</span>
          </p>

          <div class="flex flex-col gap-1">
            <span class="text-xs text-fg-secondary font-medium">密钥名称: {{ createdKeyInfo.name }}</span>
            <div class="flex items-center gap-2 mt-1">
              <input :value="createdKeyInfo.rawKey" readonly class="input font-mono text-action-soft select-all cursor-pointer" @click="$event.target.select()" />
              <button class="btn btn-primary" @click="copyToClipboard(createdKeyInfo.rawKey)">复制</button>
            </div>
          </div>

          <div class="flex justify-end pt-2">
            <button class="btn" @click="showSecretModal = false">我已妥善保存并关闭</button>
          </div>
        </div>
      </div>

      <!-- 客户端集成指引弹窗 -->
      <div v-if="showGuideModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="客户端接入配置指引">
        <div class="panel w-full max-w-2xl p-5 flex flex-col gap-4 border-line-strong max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base flex items-center gap-2">
              客户端接入配置指引
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showGuideModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-4 text-xs leading-relaxed text-fg-secondary">
            <div>
              <div class="flex items-center justify-between mb-1">
                <h4 class="font-semibold text-action-soft">1. REST API 调用鉴权</h4>
                <button class="btn btn-xs hover:border-action/50 text-action" @click="copyCurlCommand()">复制命令</button>
              </div>
              <p class="text-fg-secondary mb-2">在请求 Header 中附加 <code class="text-fg-primary font-mono">X-Api-Key</code> 或 <code class="text-fg-primary font-mono">Authorization: Bearer &lt;key&gt;</code>：</p>
              <pre class="bg-surface-0 p-2.5 rounded border border-line-subtle font-mono text-xs text-fg-secondary overflow-x-auto">curl -H "X-Api-Key: {{ guideKey }}" {{ originUrl }}/api/RemoteHosts</pre>
            </div>

            <div>
              <div class="flex items-center justify-between mb-1">
                <h4 class="font-semibold text-accent-soft">2. AI MCP Server 集成 (Cursor / Claude Desktop)</h4>
                <button class="btn btn-xs hover:border-accent/50 text-accent" @click="copyMcpConfig()">复制配置</button>
              </div>
              <p class="text-fg-secondary mb-2">在客户端配置中，指定 SSE 握手端点与请求头 Header：</p>
              <pre class="bg-surface-0 p-2.5 rounded border border-line-subtle font-mono text-xs text-accent-soft overflow-x-auto">{
  "mcpServers": {
    "linuxwebtool": {
      "url": "{{ originUrl }}/mcp/sse",
      "headers": {
        "X-Api-Key": "{{ guideKey }}"
      }
    }
  }
}</pre>
            </div>
          </div>

          <div class="flex justify-end pt-2 border-t border-line-strong/60">
            <button class="btn" @click="showGuideModal = false">关闭</button>
          </div>
        </div>
      </div>

      <!-- 策略模板库管理弹窗 -->
      <div v-if="showTemplateModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="安全策略模板库 (Security Policy Firewall Templates)">
        <div class="panel w-full max-w-3xl p-5 flex flex-col gap-4 border-line-strong max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base flex items-center gap-2">
              <span class="inline-flex items-center gap-1.5"><AppIcon name="shield" :size="16" /> 安全策略模板库 (Security Policy Firewall Templates)</span>
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showTemplateModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <p class="text-xs text-fg-secondary">
              集中维护可复用的安全防护模板，包括执行命令白名单、禁止子Shell、禁止命令拼接、容器提权拦截等。
            </p>
            <button class="btn btn-xs btn-primary shrink-0 whitespace-nowrap" @click="openCustomPolicyModal()">
              + 新建自定义策略模板
            </button>
          </div>

          <div class="flex flex-col gap-2.5 md:max-h-[60vh] md:overflow-y-auto md:pr-1">
            <div v-for="tpl in policyTemplates" :key="tpl.id"
                 class="p-3 rounded bg-surface-1/60 border border-line-subtle flex flex-col gap-2 min-w-0">
              <div class="flex items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2 min-w-0">
                  <span class="font-semibold text-fg-primary text-sm break-words">{{ tpl.name }}</span>
                  <span class="badge text-xs" :class="tpl.isBuiltin ? 'border-info/40 text-info bg-info/10' : 'border-warning/40 text-warning bg-warning/10'">
                    {{ tpl.isBuiltin ? '官方内置' : '自定义' }}
                  </span>
                  <span class="text-xs text-fg-muted font-mono">引用数: {{ tpl.usageCount || 0 }}</span>
                </div>
                <div class="shrink-0">
                  <button v-if="!tpl.isBuiltin" class="btn btn-xs text-danger hover:text-danger" @click="deleteTemplate(tpl)">
                    删除
                  </button>
                  <span v-else class="text-xs text-fg-muted">内置锁定</span>
                </div>
              </div>
              <p class="text-xs text-fg-secondary break-words">{{ tpl.description || '暂无描述' }}</p>
              <div class="flex flex-wrap items-center gap-1.5 pt-1 border-t border-line-subtle/60">
                <span v-for="(tag, idx) in getTemplateTags(tpl)" :key="idx"
                      class="badge text-xs py-0.5 px-1.5 border-line-strong text-fg-secondary bg-surface-2/80 font-mono max-w-full text-left"
                      :class="tag.length > 22 ? 'badge-wrap w-full !justify-start' : ''">
                  {{ tag }}
                </span>
              </div>
            </div>
          </div>

          <div class="flex justify-end pt-2 border-t border-line-strong/60">
            <button class="btn" @click="showTemplateModal = false">关闭</button>
          </div>
        </div>
      </div>

      <!-- 新建自定义策略模板弹窗 -->
      <div v-if="showCustomPolicyModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="新建自定义安全策略模板">
        <div class="panel w-full max-w-xl p-5 flex flex-col gap-4 border-line-strong max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-fg-primary text-base flex items-center gap-2">
              新建自定义安全策略模板
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showCustomPolicyModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div>
              <label class="block text-fg-secondary mb-1">模板名称 <span class="text-danger">*</span></label>
              <input v-model="customPolicyForm.name" class="input" placeholder="例如：Docker 基础管理只读策略" />
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">策略描述</label>
              <input v-model="customPolicyForm.description" class="input" placeholder="例如：仅允许查看容器状态与日志，严禁特权与修改" />
            </div>

            <div class="border-t border-line-subtle/80 pt-2.5">
              <label class="block text-fg-secondary font-medium mb-1.5">作用领域 (Domain Scope)</label>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="customPolicyForm.domainLocalCommand" class="accent-action mt-0.5 shrink-0" />
                  <span class="text-fg-primary">本地命令 (Local Command)</span>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="customPolicyForm.domainRemoteCommand" class="accent-action mt-0.5 shrink-0" />
                  <span class="text-fg-primary">远程命令 (Remote Command)</span>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="customPolicyForm.domainLocalFile" class="accent-action mt-0.5 shrink-0" />
                  <span class="text-fg-primary">本地文件 (Local File)</span>
                </label>
                <label class="flex items-start gap-2 p-2 rounded bg-surface-1 border border-line-subtle cursor-pointer min-w-0">
                  <input type="checkbox" v-model="customPolicyForm.domainRemoteFile" class="accent-action mt-0.5 shrink-0" />
                  <span class="text-fg-primary">远程文件 (Remote File)</span>
                </label>
              </div>
            </div>

            <!-- 命令安全防御 -->
            <div class="border-t border-line-subtle/80 pt-2.5 flex flex-col gap-2">
              <label class="block text-fg-secondary font-medium"><span class="inline-flex items-center gap-1.5"><AppIcon name="terminal" :size="14" /> 命令安全防护 (Command Guard)</span></label>
              <div>
                <label class="block text-fg-secondary mb-1">命令对象白名单 (分号分隔，为空则允许任意命令)</label>
                <input v-model="customPolicyForm.commandPatterns" class="input font-mono" placeholder="例如: docker ps; docker logs; git status; systemctl status" />
              </div>
              <div class="flex flex-col gap-1.5 mt-1">
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" v-model="customPolicyForm.disallowSubshells" class="accent-action" />
                  <span class="text-fg-secondary">严禁子 Shell 嵌套调用 (拦截 $(...) 与反引号)</span>
                </label>
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" v-model="customPolicyForm.disallowCommandChaining" class="accent-action" />
                  <span class="text-fg-secondary">严禁命令串联与管道逃逸 (拦截 ;、&&、||、|)</span>
                </label>
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" v-model="customPolicyForm.blockHighRiskFlags" class="accent-action" />
                  <span class="text-fg-secondary">拦截高危特权容器逃逸 (拦截 --privileged、-v /:、docker.sock)</span>
                </label>
              </div>
            </div>

            <!-- 文件安全防御 -->
            <div class="border-t border-line-subtle/80 pt-2.5 flex flex-col gap-2">
              <label class="block text-fg-secondary font-medium"><span class="inline-flex items-center gap-1.5"><AppIcon name="folder" :size="14" /> 文件安全防护 (File Guard)</span></label>
              <div>
                <label class="block text-fg-secondary mb-1">允许访问路径白名单 (分号分隔，支持通配符)</label>
                <input v-model="customPolicyForm.pathPatterns" class="input font-mono" placeholder="例如: /home/user;/var/log;/tmp" />
              </div>
              <div>
                <label class="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" v-model="customPolicyForm.readOnlyOnly" class="accent-action" />
                  <span class="text-fg-secondary">仅允许只读操作 (禁止写入、删除、创建、重命名)</span>
                </label>
              </div>
            </div>
          </div>

          <div class="flex justify-end gap-2 pt-3 border-t border-line-strong/60">
            <button class="btn" @click="showCustomPolicyModal = false">取消</button>
            <button class="btn btn-primary" @click="saveCustomPolicy()">创建模板并应用</button>
          </div>
        </div>
      </div>

      <!-- 策略模拟沙箱弹窗 (Dry-Run Simulator) -->
      <div v-if="showSimulateModal" class="fixed inset-0 z-dropdown flex items-center justify-center bg-scrim-strong backdrop-blur-sm p-4" role="dialog" aria-modal="true" aria-label="策略模拟沙箱 (Dry-Run Simulator)">
        <div class="panel w-full max-w-xl p-5 flex flex-col gap-4 border-accent/50 max-h-[90vh] overflow-y-auto">
          <div class="flex items-center justify-between border-b border-line-strong/60 pb-3">
            <h3 class="font-semibold text-accent-soft text-base flex items-center gap-1.5">
              <AppIcon name="activity" :size="18" /> 策略模拟沙箱 (Dry-Run Simulator)
            </h3>
            <button class="text-fg-secondary hover:text-fg-primary" @click="showSimulateModal = false" aria-label="关闭"><AppIcon name="close" :size="16" /></button>
          </div>

          <div class="flex flex-col gap-3 text-xs">
            <div class="p-2.5 rounded bg-surface-1 border border-line-subtle text-fg-secondary leading-relaxed">
              <span>当前测试挂载: </span>
              <span v-if="form.policyTemplateIds.length > 0" class="text-action-soft font-medium">
                {{ form.policyTemplateIds.map(getTemplateName).join(', ') }}
              </span>
              <span v-else class="text-warning">未选择任何策略模板（默认全局放行）</span>
            </div>

            <div>
              <label class="block text-fg-secondary mb-1">测试领域</label>
              <select v-model="simForm.domain" class="input">
                <option :value="2">本地命令 (Local Command)</option>
                <option :value="1">远程命令 (Remote Command)</option>
                <option :value="8">本地文件 (Local File)</option>
                <option :value="4">远程文件 (Remote File)</option>
              </select>
            </div>

            <div>
              <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5 mb-1">
                <label class="text-fg-secondary">测试载荷 (Shell 命令行或文件路径)</label>
                <div class="flex flex-wrap items-center gap-1 text-xs">
                  <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-danger whitespace-nowrap shrink-0" @click="setSimPreset('privileged')">特权容器</button>
                  <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-warning whitespace-nowrap shrink-0" @click="setSimPreset('chaining')">命令串联</button>
                  <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-accent-soft whitespace-nowrap shrink-0" @click="setSimPreset('subshell')">子Shell</button>
                  <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-success whitespace-nowrap shrink-0" @click="setSimPreset('safe')">安全命令</button>
                  <button type="button" class="px-1.5 py-0.5 rounded bg-surface-2 hover:bg-surface-3 text-info whitespace-nowrap shrink-0" @click="setSimPreset('sensitive_file')">敏感文件</button>
                </div>
              </div>
              <input v-model="simForm.testPayload" class="input font-mono text-action-soft" placeholder="例如: docker run --privileged ubuntu" />
            </div>

            <div class="flex justify-end pt-1">
              <button class="btn btn-primary" :disabled="isSimulating" @click="runSimulation()">
                <span><AppIcon name="play" :size="16" />{{ isSimulating ? '模拟评估中...' : ' 立即运行沙箱探测' }}</span>
              </button>
            </div>

            <!-- 测试结果展示卡片 -->
            <div v-if="simResult" class="p-3 rounded border mt-2 flex flex-col gap-2"
                 :class="simResult.isAllowed ? 'bg-success/10 border-success/50 text-success' : 'bg-danger/10 border-danger/50 text-danger'">
              <div class="flex items-center justify-between font-semibold">
                <span class="flex items-center gap-1.5">
                  <AppIcon :name="simResult.isAllowed ? 'checkCircle' : 'xCircle'" :size="16" />
                  <span>{{ simResult.isAllowed ? '放行通行 (ALLOW)' : '拦截阻断 (DENY)' }}</span>
                </span>
                <span class="text-xs font-mono opacity-80">规则: {{ simResult.ruleTriggered || '默认规则' }}</span>
              </div>
              <div v-if="!simResult.isAllowed" class="flex flex-col gap-1 text-xs text-fg-secondary pt-1 border-t border-danger/40">
                <div><strong class="text-danger">拦截原因:</strong> {{ simResult.deniedReason }}</div>
                <div v-if="simResult.suggestion"><strong class="text-action">改进建议:</strong> {{ simResult.suggestion }}</div>
              </div>
            </div>
          </div>

          <div class="flex justify-end pt-2 border-t border-line-strong/60">
            <button class="btn" @click="showSimulateModal = false">关闭</button>
          </div>
        </div>
      </div>
    </div>
  `,
});
