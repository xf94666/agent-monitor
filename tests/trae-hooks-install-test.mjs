#!/usr/bin/env node
// scripts/install-trae-hooks.mjs 行为测试：全部用临时目录里的 hooks.json，绝不触碰真实 %USERPROFILE%\.trae-cn\hooks.json。
// 覆盖：新建、合并保留用户 Hook、幂等、备份、坏 JSON 不写、--remove、--dry-run。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INSTALLER = path.join(ROOT, 'scripts', 'install-trae-hooks.mjs');
const HOOK_SCRIPT = path.join(ROOT, 'scripts', 'trae-hook.mjs');
const EVENTS = ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'];

let pass = 0;
let fail = 0;
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} — ${detail}`); }
}

function runInstaller(file, args = [], env = {}) {
  const r = spawnSync(process.execPath, [INSTALLER, '--target', file, ...args], {
    env: { ...process.env, QB_TRAE_HOOKS_FILE: '', ...env },
    encoding: 'utf8',
    timeout: 30000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }
function readRaw(file) { return fs.readFileSync(file, 'utf8'); }
function writeJson(file, obj) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(obj, null, 2), 'utf8'); }

function isOurs(group) {
  const hooks = group && Array.isArray(group.hooks) ? group.hooks : [];
  return hooks.some((h) => typeof h?.command === 'string' && /agent-monitor/i.test(h.command) && /trae-hook\.mjs/i.test(h.command));
}
function ourGroups(config, event) {
  const list = config.hooks?.[event];
  return Array.isArray(list) ? list.filter(isOurs) : [];
}
function backupsOf(file) {
  const dir = path.dirname(file);
  const base = path.basename(file) + '.bak-';
  return fs.readdirSync(dir).filter((f) => f.startsWith(base)).map((f) => path.join(dir, f)).sort();
}

function main() {
  if (!fs.existsSync(INSTALLER)) {
    console.error(`缺少安装器：${INSTALLER}`);
    process.exit(1);
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'am-trae-hooks-'));

  try {
    // ── 用例 1：文件不存在 → 创建 version:1 + 四事件各一组 ──
    const fileA = path.join(tmpRoot, 'a', 'hooks.json');
    const r1 = runInstaller(fileA);
    check('用例1：退出码 0', r1.status === 0, `${r1.status} ${r1.stderr}`);
    check('用例1：创建了 hooks.json', fs.existsSync(fileA), fileA);
    if (fs.existsSync(fileA)) {
      const cfg = readJson(fileA);
      check('用例1：version 为 1', cfg.version === 1, JSON.stringify(cfg.version));
      for (const ev of EVENTS) {
        const groups = cfg.hooks?.[ev];
        check(`用例1：${ev} 恰好一组`, Array.isArray(groups) && groups.length === 1, JSON.stringify(groups));
        const hooks = (groups?.[0]?.hooks) || [];
        check(`用例1：${ev} 组含 1 个 command hook`, hooks.length === 1 && hooks[0].type === 'command', JSON.stringify(hooks));
        check(`用例1：${ev} timeout 为 5`, hooks[0]?.timeout === 5, JSON.stringify(hooks[0]));
        const cmd = hooks[0]?.command || '';
        check(`用例1：${ev} command 指向真实 trae-hook.mjs`, cmd.includes(HOOK_SCRIPT) && cmd.includes('agent-monitor'), cmd);
        check(`用例1：${ev} command 以 node + 双引号包裹脚本路径`, /^node "/.test(cmd) && cmd.endsWith('"'), cmd);
      }
      check('用例1：command 中脚本路径真实存在', cmdPathOf(fileA) === HOOK_SCRIPT, cmdPathOf(fileA));
    }
    check('用例1：新建文件不产生备份', backupsOf(fileA).length === 0, JSON.stringify(backupsOf(fileA)));

    // ── 用例 2：已有用户 Hook → 合并，用户组原样保留 ──
    const fileB = path.join(tmpRoot, 'b', 'hooks.json');
    const userNotification = { matcher: '*', hooks: [{ type: 'command', command: 'echo user-notification', timeout: 30 }] };
    const userPreToolUse = { matcher: 'Write', hooks: [{ type: 'command', command: 'echo user-pretool', timeout: 10 }] };
    const initialB = {
      version: 1,
      extraTopLevelKey: { keep: true },
      hooks: {
        Notification: [userNotification],
        PreToolUse: [userPreToolUse],
      },
    };
    writeJson(fileB, initialB);
    const r2 = runInstaller(fileB);
    check('用例2：退出码 0', r2.status === 0, `${r2.status} ${r2.stderr}`);
    const cfgB = readJson(fileB);
    check('用例2：version 保留', cfgB.version === 1, JSON.stringify(cfgB.version));
    check('用例2：顶层其他键保留', JSON.stringify(cfgB.extraTopLevelKey) === JSON.stringify({ keep: true }), JSON.stringify(cfgB.extraTopLevelKey));
    check('用例2：Notification 用户组原样保留', JSON.stringify(cfgB.hooks.Notification) === JSON.stringify([userNotification]), JSON.stringify(cfgB.hooks.Notification));
    check('用例2：PreToolUse 用户组仍存在', JSON.stringify(cfgB.hooks.PreToolUse).includes('echo user-pretool'), JSON.stringify(cfgB.hooks.PreToolUse));
    check('用例2：PreToolUse 用户组字段未变', JSON.stringify(cfgB.hooks.PreToolUse[0]) === JSON.stringify(userPreToolUse), JSON.stringify(cfgB.hooks.PreToolUse[0]));
    check('用例2：PreToolUse 同时存在我们的组', ourGroups(cfgB, 'PreToolUse').length === 1, JSON.stringify(cfgB.hooks.PreToolUse));
    for (const ev of EVENTS) {
      check(`用例2：${ev} 有且仅有一个我们的组`, ourGroups(cfgB, ev).length === 1, JSON.stringify(cfgB.hooks[ev]));
    }
    check('用例2：未新增无关事件键', Object.keys(cfgB.hooks).sort().join(',') === ['Notification', 'PostToolUse', 'PreToolUse', 'Stop', 'UserPromptSubmit'].sort().join(','), JSON.stringify(Object.keys(cfgB.hooks)));

    // ── 用例 3：幂等 —— 再安装一次，组数不变、命令去重 ──
    const beforeC = readRaw(fileB);
    const r3 = runInstaller(fileB);
    check('用例3：第二次安装退出码 0', r3.status === 0, `${r3.status} ${r3.stderr}`);
    const cfgC = readJson(fileB);
    for (const ev of EVENTS) {
      check(`用例3：${ev} 组数不增加`, (cfgC.hooks[ev] || []).length === (cfgB.hooks[ev] || []).length, JSON.stringify(cfgC.hooks[ev]));
      check(`用例3：${ev} 我们的组仍只有一个`, ourGroups(cfgC, ev).length === 1, JSON.stringify(cfgC.hooks[ev]));
      const cmds = (cfgC.hooks[ev] || []).flatMap((g) => (g.hooks || []).map((h) => h.command));
      check(`用例3：${ev} 命令不重复`, new Set(cmds).size === cmds.length, JSON.stringify(cmds));
    }
    check('用例3：内容完全未变', readRaw(fileB) === beforeC, '内容发生变化');
    check('用例3：未产生额外备份', backupsOf(fileB).length === 1, JSON.stringify(backupsOf(fileB)));
    check('用例3：stdout 报告 unchanged', /unchanged/.test(r3.stdout), r3.stdout);

    // ── 用例 4：备份文件存在且内容等于安装前 ──
    const baks = backupsOf(fileB);
    check('用例4：生成了 1 个备份', baks.length === 1, JSON.stringify(baks));
    check('用例4：备份文件名符合 .bak-YYYYMMDD-HHmmss', baks.length === 1 && /\.bak-\d{8}-\d{6}$/.test(baks[0]), baks[0] || '');
    check('用例4：备份内容等于安装前', baks.length === 1 && readRaw(baks[0]) === JSON.stringify(initialB, null, 2), baks[0] || '');
    check('用例4：stdout 输出备份路径', baks.length === 1 && r2.stdout.includes(baks[0]), r2.stdout);

    // ── 用例 5：坏 JSON → 退出码 1、文件字节不变、不生成备份 ──
    const fileD = path.join(tmpRoot, 'd', 'hooks.json');
    fs.mkdirSync(path.dirname(fileD), { recursive: true });
    const badRaw = '{ "version": 1, "hooks": { "PreToolUse": [ }';
    fs.writeFileSync(fileD, badRaw, 'utf8');
    const r5 = runInstaller(fileD);
    check('用例5：坏 JSON 退出码 1', r5.status === 1, `${r5.status} ${r5.stderr}`);
    check('用例5：stderr 有明确错误', /JSON|hooks/.test(r5.stderr), r5.stderr);
    check('用例5：文件字节不变', readRaw(fileD) === badRaw, readRaw(fileD));
    check('用例5：不生成备份', backupsOf(fileD).length === 0, JSON.stringify(backupsOf(fileD)));

    // 5b：hooks 不是对象 → 退出码 1 且不写
    const fileD2 = path.join(tmpRoot, 'd2', 'hooks.json');
    const badShape = JSON.stringify({ version: 1, hooks: [1, 2, 3] });
    fs.mkdirSync(path.dirname(fileD2), { recursive: true });
    fs.writeFileSync(fileD2, badShape, 'utf8');
    const r5b = runInstaller(fileD2);
    check('用例5b：hooks 非对象退出码 1', r5b.status === 1, `${r5b.status} ${r5b.stderr}`);
    check('用例5b：文件字节不变', readRaw(fileD2) === badShape, readRaw(fileD2));

    // ── 用例 6：--remove 只删我们的组 ──
    const fileE = path.join(tmpRoot, 'e', 'hooks.json');
    writeJson(fileE, initialB);
    runInstaller(fileE);
    const r6 = runInstaller(fileE, ['--remove']);
    check('用例6：--remove 退出码 0', r6.status === 0, `${r6.status} ${r6.stderr}`);
    const cfgE = readJson(fileE);
    for (const ev of EVENTS) {
      check(`用例6：${ev} 我们的组已删除`, ourGroups(cfgE, ev).length === 0, JSON.stringify(cfgE.hooks?.[ev]));
    }
    check('用例6：我们的组导致空数组的事件键被删除', !('UserPromptSubmit' in (cfgE.hooks || {})) && !('Stop' in (cfgE.hooks || {})) && !('PostToolUse' in (cfgE.hooks || {})), JSON.stringify(Object.keys(cfgE.hooks || {})));
    check('用例6：Notification 用户组保留', JSON.stringify(cfgE.hooks.Notification) === JSON.stringify([userNotification]), JSON.stringify(cfgE.hooks.Notification));
    check('用例6：PreToolUse 用户组保留', JSON.stringify(cfgE.hooks.PreToolUse) === JSON.stringify([userPreToolUse]), JSON.stringify(cfgE.hooks.PreToolUse));
    check('用例6：version 与顶层键保留', cfgE.version === 1 && JSON.stringify(cfgE.extraTopLevelKey) === JSON.stringify({ keep: true }), JSON.stringify(cfgE));

    // 6b：删除后再次安装可恢复
    const r6b = runInstaller(fileE);
    check('用例6b：删除后可重新安装', r6b.status === 0 && EVENTS.every((ev) => ourGroups(readJson(fileE), ev).length === 1), r6b.stdout);

    // ── 用例 7：--dry-run 不写文件 ──
    const fileF = path.join(tmpRoot, 'f', 'hooks.json');
    writeJson(fileF, initialB);
    const rawBefore = readRaw(fileF);
    const r7 = runInstaller(fileF, ['--dry-run']);
    check('用例7：--dry-run 退出码 0', r7.status === 0, `${r7.status} ${r7.stderr}`);
    check('用例7：文件未写入（字节相同）', readRaw(fileF) === rawBefore, readRaw(fileF));
    check('用例7：不生成备份', backupsOf(fileF).length === 0, JSON.stringify(backupsOf(fileF)));
    check('用例7：stdout 打印将写入的 JSON', r7.stdout.includes('"hooks"') && r7.stdout.includes('trae-hook.mjs'), r7.stdout);
    check('用例7：stdout 含 added/updated 计数', /added=\d+/.test(r7.stdout) && /updated=\d+/.test(r7.stdout), r7.stdout);

    // 7b：--dry-run 在文件不存在时也不创建
    const fileG = path.join(tmpRoot, 'g', 'hooks.json');
    const r7b = runInstaller(fileG, ['--dry-run']);
    check('用例7b：--dry-run 不创建文件', r7b.status === 0 && !fs.existsSync(fileG), `${r7b.status} exists=${fs.existsSync(fileG)}`);

    // ── 用例 8：重复的我们的组 → 只保留一个 ──
    const fileH = path.join(tmpRoot, 'h', 'hooks.json');
    const dupCommand = `node "${HOOK_SCRIPT}"`;
    writeJson(fileH, {
      version: 1,
      hooks: {
        PreToolUse: [
          { hooks: [{ type: 'command', command: dupCommand, timeout: 5 }] },
          { hooks: [{ type: 'command', command: dupCommand, timeout: 30 }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo keep-me', timeout: 10 }] },
        ],
      },
    });
    const r8 = runInstaller(fileH);
    check('用例8：重复组退出码 0', r8.status === 0, `${r8.status} ${r8.stderr}`);
    const cfgH = readJson(fileH);
    check('用例8：我们的组去重后只剩一个', ourGroups(cfgH, 'PreToolUse').length === 1, JSON.stringify(cfgH.hooks.PreToolUse));
    check('用例8：用户组保留', JSON.stringify(cfgH.hooks.PreToolUse).includes('echo keep-me'), JSON.stringify(cfgH.hooks.PreToolUse));
    check('用例8：保留组的 timeout 被规范为 5', ourGroups(cfgH, 'PreToolUse')[0]?.hooks?.[0]?.timeout === 5, JSON.stringify(ourGroups(cfgH, 'PreToolUse')));

    // ── 用例 9：环境变量 QB_TRAE_HOOKS_FILE 生效（不传 --target） ──
    const fileI = path.join(tmpRoot, 'i', 'hooks.json');
    const r9 = spawnSync(process.execPath, [INSTALLER], {
      env: { ...process.env, QB_TRAE_HOOKS_FILE: fileI },
      encoding: 'utf8',
      timeout: 30000,
    });
    check('用例9：QB_TRAE_HOOKS_FILE 退出码 0', r9.status === 0, `${r9.status} ${r9.stderr}`);
    check('用例9：写到环境变量指定路径', fs.existsSync(fileI) && (r9.stdout || '').includes(fileI), r9.stdout);
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nTrae Hooks 安装器测试汇总：PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
}

function cmdPathOf(file) {
  const cfg = readJson(file);
  const cmd = ourGroups(cfg, 'UserPromptSubmit')[0]?.hooks?.[0]?.command || '';
  const m = cmd.match(/^node "(.*)"$/);
  return m ? m[1] : '';
}

main();
