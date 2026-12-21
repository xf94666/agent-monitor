#!/usr/bin/env node
// Hook 源注册表契约测试：无端口、无临时目录依赖，只校验 hooks/sources.mjs 的结构与事件解析/文案。
// 覆盖：每个源的必填字段、runPrefix 唯一、aliases 指向合法事件、events 项文案完整且 status 合法、
// describeHookEvent / resolveHookEvent / getHookSource / listHookSources 的返回值。
import {
  CANONICAL_EVENTS, HOOK_SOURCES, getHookSource, resolveHookEvent, describeHookEvent, listHookSources,
} from '../hooks/sources.mjs';

let pass = 0, fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

const ids = Object.keys(HOOK_SOURCES);

// ── 用例 1：每个源的结构完整性 ──
check('注册表至少含一个源', ids.length >= 1, JSON.stringify(ids));
for (const id of ids) {
  const src = HOOK_SOURCES[id];
  const required = ['appName', 'agent', 'role', 'runPrefix', 'switchPhase', 'fields', 'events', 'aliases', 'install'];
  const missing = required.filter((k) => src[k] == null);
  check(`源 ${id}：必填字段齐全（${required.join('/')}）`, missing.length === 0, JSON.stringify(missing));
  check(`源 ${id}：appName/agent/role/runPrefix/switchPhase 为非空字符串`,
    ['appName', 'agent', 'role', 'runPrefix', 'switchPhase'].every((k) => typeof src[k] === 'string' && src[k].trim() !== ''),
    JSON.stringify({ appName: src.appName, agent: src.agent, role: src.role, runPrefix: src.runPrefix, switchPhase: src.switchPhase }));
  check(`源 ${id}：fields 为对象且长度上限为正整数`,
    src.fields && typeof src.fields === 'object' && !Array.isArray(src.fields)
    && Object.values(src.fields).every((v) => Number.isInteger(v) && v > 1),
    JSON.stringify(src.fields));
  // 白名单只允许非敏感字段，避免有人把 prompt/tool_input 加进上报字段。
  const sensitive = ['prompt', 'tool_input', 'tool_response', 'last_assistant_message'];
  const leaked = Object.keys(src.fields || {}).filter((k) => sensitive.includes(k));
  check(`源 ${id}：fields 不含敏感字段`, leaked.length === 0, JSON.stringify(leaked));
  check(`源 ${id}：install 含 kind/label/detail`,
    src.install && typeof src.install.kind === 'string' && src.install.kind.trim() !== ''
    && typeof src.install.label === 'string' && typeof src.install.detail === 'string',
    JSON.stringify(src.install));
}

// ── 用例 2：runPrefix 唯一（避免不同源的 run 文件互相覆盖/误关闭） ──
const prefixes = ids.map((id) => HOOK_SOURCES[id].runPrefix);
check('runPrefix 全局唯一', new Set(prefixes).size === prefixes.length, JSON.stringify(prefixes));

// ── 用例 3：aliases 指向该源 events 或 CANONICAL_EVENTS；events 项文案完整 ──
for (const id of ids) {
  const src = HOOK_SOURCES[id];
  const badAliases = Object.entries(src.aliases || {})
    .filter(([, target]) => !(src.events && Object.prototype.hasOwnProperty.call(src.events, target)) && !CANONICAL_EVENTS.includes(target))
    .map(([k, v]) => `${k}→${v}`);
  check(`源 ${id}：aliases 目标均存在`, badAliases.length === 0, JSON.stringify(badAliases));
  const badEvents = Object.entries(src.events || {})
    .filter(([, v]) => !v || typeof v.phase !== 'string' || !v.phase.trim() || typeof v.progress !== 'string' || !v.progress.trim() || !['running', 'done'].includes(v.status))
    .map(([k]) => k);
  check(`源 ${id}：events 每项含 phase/progress 且 status ∈ {running,done}`, badEvents.length === 0, JSON.stringify(badEvents));
  const badProgress = Object.entries(src.events || {})
    .filter(([, v]) => (v.toolProgress != null && typeof v.toolProgress !== 'string') || (typeof v.toolProgress === 'string' && !v.toolProgress.includes('{tool}')))
    .map(([k]) => k);
  check(`源 ${id}：toolProgress 若存在则含 {tool}`, badProgress.length === 0, JSON.stringify(badProgress));
}

// ── 用例 4：事件解析与文案生成（以 trae 为样本，其文案已被现有测试固定） ──
const trae = getHookSource('trae');
check('getHookSource(trae) 返回源配置', !!trae && trae.appName === 'Trae CN', JSON.stringify(trae && trae.appName));

const dStart = describeHookEvent(trae, 'tool_start', 'Edit');
check('describeHookEvent(trae, tool_start, Edit) 为 调用 Edit', !!dStart && dStart.progress === '调用 Edit' && dStart.phase === 'Trae · 调用工具' && dStart.status === 'running', JSON.stringify(dStart));
const dStartNoTool = describeHookEvent(trae, 'tool_start');
check('describeHookEvent(trae, tool_start) 无工具名回退 调用工具', !!dStartNoTool && dStartNoTool.progress === '调用工具', JSON.stringify(dStartNoTool));
const dEnd = describeHookEvent(trae, 'tool_end', 'Edit');
check('describeHookEvent(trae, tool_end, Edit) 为 Edit 已完成', !!dEnd && dEnd.progress === 'Edit 已完成' && dEnd.phase === 'Trae · 工具完成' && dEnd.status === 'running', JSON.stringify(dEnd));
const dEndNoTool = describeHookEvent(trae, 'tool_end');
check('describeHookEvent(trae, tool_end) 无工具名回退 工具已完成', !!dEndNoTool && dEndNoTool.progress === '工具已完成', JSON.stringify(dEndNoTool));
const dTurn = describeHookEvent(trae, 'turn_end', 'Edit');
check('describeHookEvent(trae, turn_end) status done 且不套用工具文案', !!dTurn && dTurn.status === 'done' && dTurn.progress === '本轮结束', JSON.stringify(dTurn));
check('describeHookEvent 未知事件返回 null', describeHookEvent(trae, 'nope') === null, JSON.stringify(describeHookEvent(trae, 'nope')));

check("resolveHookEvent(trae, 'PreToolUse') === 'tool_start'", resolveHookEvent(trae, 'PreToolUse') === 'tool_start', resolveHookEvent(trae, 'PreToolUse'));
check("resolveHookEvent(trae, 'prompt') === 'prompt'", resolveHookEvent(trae, 'prompt') === 'prompt', resolveHookEvent(trae, 'prompt'));
check("resolveHookEvent(trae, 'Nope') === ''", resolveHookEvent(trae, 'Nope') === '', resolveHookEvent(trae, 'Nope'));
check("resolveHookEvent(trae, '') === ''", resolveHookEvent(trae, '') === '', resolveHookEvent(trae, ''));
check('resolveHookEvent(null, prompt) === \'\'', resolveHookEvent(null, 'prompt') === '', resolveHookEvent(null, 'prompt'));

// ── 用例 5：源查找与列表 ──
check("getHookSource('nope') === null", getHookSource('nope') === null, JSON.stringify(getHookSource('nope')));
check("getHookSource('') === null", getHookSource('') === null, JSON.stringify(getHookSource('')));
const listed = listHookSources();
const listedIds = listed.map((s) => s.id);
check('listHookSources 含 trae 与 doubao-work', listedIds.includes('trae') && listedIds.includes('doubao-work'), JSON.stringify(listedIds));
check('listHookSources 项含 appName/agent/role/runPrefix/canonicalEvents/aliases/install',
  listed.every((s) => typeof s.appName === 'string' && typeof s.agent === 'string' && typeof s.role === 'string'
    && typeof s.runPrefix === 'string' && Array.isArray(s.canonicalEvents) && Array.isArray(s.aliases) && !!s.install),
  JSON.stringify(listed));

console.log(`\nHook 注册表测试汇总：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
