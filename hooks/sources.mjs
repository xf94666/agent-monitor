// Hook 源注册表：所有软件的上报差异集中在这里，监控端、桥接脚本与安装器共用。
// 新增软件只需追加一条源配置 + 一条安装策略，不改 monitor 主流程。
// 注意：本文件必须保持零依赖，可被 monitor、CLI 脚本与测试直接 import。

// 统一事件：外部软件可以发原始事件名（通过 aliases 映射），也可以直接发标准事件名。
export const CANONICAL_EVENTS = ['session_start', 'prompt', 'tool_start', 'tool_end', 'turn_end'];

export const HOOK_SOURCES = {
  'doubao-work': {
    appName: '豆包工作',
    agent: '豆包工作',
    role: 'doubao-work',
    runPrefix: 'doubao-work-',
    switchPhase: '豆包工作 · 会话已切换',
    workspaceRootsFallback: false,
    // 允许出现在上报体里的字段与截断长度；其余字段（prompt/tool_input/...）一律不读取。
    fields: {
      turn_id: 100,
      agent_id: 100,
      agent_type: 64,
      cwd: 512,
      tool_name: 120,
      model: 64,
      permission_mode: 32,
      runtime_type: 16,
    },
    events: {
      prompt: { phase: '豆包工作 · 接收任务', progress: '收到新输入', status: 'running' },
      tool_start: { phase: '豆包工作 · 调用工具', progress: '调用工具', toolProgress: '调用 {tool}', status: 'running' },
      tool_end: { phase: '豆包工作 · 工具完成', progress: '工具已完成', toolProgress: '{tool} 已完成', status: 'running' },
      turn_end: { phase: '豆包工作 · 本轮结束', progress: '本轮结束', status: 'done' },
    },
    aliases: {
      UserPromptSubmit: 'prompt',
      PreToolUse: 'tool_start',
      PostToolUse: 'tool_end',
      Stop: 'turn_end',
    },
    install: {
      kind: 'doubao-plugin',
      label: '个人插件（无需写配置）',
      detail: 'doubao-work-plugin/com.doubao/hooks/hooks.json',
    },
  },
  trae: {
    appName: 'Trae CN',
    agent: 'Trae',
    role: 'trae',
    runPrefix: 'trae-',
    switchPhase: 'Trae · 会话已切换',
    workspaceRootsFallback: true,
    fields: { cwd: 512, tool_name: 120 },
    events: {
      prompt: { phase: 'Trae · 接收任务', progress: '收到新输入', status: 'running' },
      tool_start: { phase: 'Trae · 调用工具', progress: '调用工具', toolProgress: '调用 {tool}', status: 'running' },
      tool_end: { phase: 'Trae · 工具完成', progress: '工具已完成', toolProgress: '{tool} 已完成', status: 'running' },
      turn_end: { phase: 'Trae · 本轮结束', progress: '本轮结束', status: 'done' },
    },
    aliases: {
      UserPromptSubmit: 'prompt',
      PreToolUse: 'tool_start',
      PostToolUse: 'tool_end',
      Stop: 'turn_end',
      SessionStart: 'session_start',
    },
    install: {
      kind: 'trae-hooks-json',
      label: '全局 hooks.json',
      detail: '%USERPROFILE%\\.trae-cn\\hooks.json',
    },
  },
};

export function getHookSource(id) {
  const key = String(id == null ? '' : id).trim();
  if (!key) return null;
  return Object.prototype.hasOwnProperty.call(HOOK_SOURCES, key) ? HOOK_SOURCES[key] : null;
}

// 原始事件名 → 标准事件名；无法识别返回空串（调用方应静默忽略）。
export function resolveHookEvent(source, rawEvent) {
  if (!source) return '';
  const raw = String(rawEvent == null ? '' : rawEvent).trim();
  if (!raw) return '';
  if (source.aliases && Object.prototype.hasOwnProperty.call(source.aliases, raw)) {
    return source.aliases[raw];
  }
  return CANONICAL_EVENTS.includes(raw) ? raw : '';
}

// 生成 run 的 phase/progress；toolProgress 里的 {tool} 用工具名替换。
export function describeHookEvent(source, canonicalEvent, toolName) {
  const map = source && source.events ? source.events[canonicalEvent] : null;
  if (!map) return null;
  const tool = String(toolName == null ? '' : toolName).trim();
  const progress = tool && map.toolProgress ? map.toolProgress.replace('{tool}', tool) : map.progress;
  return { phase: map.phase, progress, status: map.status };
}

// 安装器 --list 用：暴露安装方式，不暴露内部匹配细节。
export function listHookSources() {
  return Object.keys(HOOK_SOURCES).map((id) => {
    const src = HOOK_SOURCES[id];
    return {
      id,
      appName: src.appName,
      agent: src.agent,
      role: src.role,
      runPrefix: src.runPrefix,
      canonicalEvents: Object.keys(src.events),
      aliases: Object.keys(src.aliases || {}),
      install: src.install || { kind: 'none', label: '未提供安装方式', detail: '' },
    };
  });
}
