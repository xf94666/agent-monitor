#!/usr/bin/env node
// 敏感信息扫描器：检查暂存区 / 已跟踪文件 / 指定文件中的公网 IP、私钥、常见 token 和敏感文件名。
// 输出永远脱敏，命中时以非 0 退出，供 Git hooks、CI 和人工检查使用。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const IPV4_RE = /(?<![\d.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\d.])/g;
const IPV6_URL_RE = /https?:\/\/\[([0-9a-fA-F:]+)\]/g;
const PRIVATE_KEY_RE = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/;
const TOKEN_RES = [
  { label: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g },
  { label: 'API secret key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { label: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/g },
];

export function isAllowedIPv4(ip) {
  const parts = String(ip).split('.').map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // 未指定 / 私网 / 回环
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 私网
  if (a === 192 && b === 168) return true; // 私网
  if (a === 198 && (b === 18 || b === 19)) return true; // 基准测试网段
  if (a >= 224) return true; // 组播 / 保留
  return false;
}

function maskIPv4(ip) {
  const p = String(ip).split('.');
  return `${p[0]}.${p[1]}.*.*`;
}

function isBinary(buf) {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export function scanText(text, file, source = 'file') {
  const findings = [];
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    IPV4_RE.lastIndex = 0;
    let m;
    while ((m = IPV4_RE.exec(line))) {
      if (!isAllowedIPv4(m[0])) {
        findings.push({ type: 'PUBLIC_IP', file, line: lineNo, source, detail: `公网 IPv4 ${maskIPv4(m[0])}` });
      }
    }
    IPV6_URL_RE.lastIndex = 0;
    while ((m = IPV6_URL_RE.exec(line))) {
      if (m[1].toLowerCase() !== '::1') {
        findings.push({ type: 'PUBLIC_IPV6', file, line: lineNo, source, detail: '公网 IPv6 URL（已脱敏）' });
      }
    }
    if (PRIVATE_KEY_RE.test(line)) {
      findings.push({ type: 'PRIVATE_KEY', file, line: lineNo, source, detail: '私钥块（已脱敏）' });
    }
    for (const { label, re } of TOKEN_RES) {
      re.lastIndex = 0;
      if (re.test(line)) findings.push({ type: 'TOKEN', file, line: lineNo, source, detail: `${label}（已脱敏）` });
    }
    if (path.basename(file).toLowerCase() === 'server.txt') {
      findings.push({ type: 'SENSITIVE_FILE', file, line: lineNo, source, detail: 'server.txt 不应入库（已脱敏）' });
      break;
    }
  }
  return findings;
}

function gitOutput(root, args, encoding = 'utf8') {
  return execFileSync('git', ['-C', root, ...args], { encoding, maxBuffer: 64 * 1024 * 1024 });
}

function listZ(buf) {
  return Buffer.isBuffer(buf) ? buf.toString('utf8').split('\0').filter(Boolean) : String(buf).split('\0').filter(Boolean);
}

function scanBuffer(buf, rel, source, maxBytes) {
  if (buf.length > maxBytes) return { findings: [], skipped: 'too-large' };
  if (isBinary(buf)) return { findings: [], skipped: 'binary' };
  return { findings: scanText(buf.toString('utf8'), rel, source), skipped: null };
}

function collect(root, mode, files, maxBytes) {
  const findings = [];
  let scanned = 0;
  const skipped = [];
  const add = (rel, buf, source) => {
    const r = scanBuffer(buf, rel, source, maxBytes);
    scanned++;
    findings.push(...r.findings);
    if (r.skipped) skipped.push(`${rel} (${r.skipped})`);
  };

  if (mode === 'staged') {
    const names = listZ(gitOutput(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], 'buffer'));
    for (const rel of names) {
      if (rel.startsWith('.git/') || rel.includes('/.git/')) continue;
      let buf;
      try { buf = gitOutput(root, ['show', `:${rel}`], 'buffer'); } catch { continue; }
      add(rel, buf, 'staged');
    }
  } else if (mode === 'tracked') {
    const names = listZ(gitOutput(root, ['ls-files', '-z'], 'buffer'));
    for (const rel of names) {
      const abs = path.join(root, rel);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
      add(rel, fs.readFileSync(abs), 'tracked');
    }
  } else {
    for (const f of files) {
      const abs = path.resolve(root, f);
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        skipped.push(`${f} (missing)`);
        continue;
      }
      const rel = path.relative(root, abs).split(path.sep).join('/');
      add(rel, fs.readFileSync(abs), 'file');
    }
  }
  return { findings, scanned, skipped };
}

function usage() {
  console.log(`用法：
  node scripts/check-sensitive.mjs --staged
  node scripts/check-sensitive.mjs --tracked
  node scripts/check-sensitive.mjs --root <dir> --files <file...>

说明：扫描公网 IP、私钥、常见 token 与 server.txt；命中返回 1，输出已脱敏。`);
}

function main() {
  const argv = process.argv.slice(2);
  let root = DEFAULT_ROOT;
  let mode = 'tracked';
  let files = [];
  let maxBytes = DEFAULT_MAX_BYTES;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { usage(); return; }
    if (a === '--staged') { mode = 'staged'; continue; }
    if (a === '--tracked') { mode = 'tracked'; continue; }
    if (a === '--root') { root = path.resolve(argv[++i] || ''); continue; }
    if (a === '--max-bytes') { maxBytes = Math.max(1024, Number(argv[++i]) || DEFAULT_MAX_BYTES); continue; }
    if (a === '--files') {
      mode = 'files';
      while (i + 1 < argv.length && !argv[i + 1].startsWith('--')) files.push(argv[++i]);
      continue;
    }
    if (!a.startsWith('--')) { mode = 'files'; files.push(a); continue; }
    console.error(`未知参数：${a}`);
    usage();
    process.exit(2);
  }

  if (!fs.existsSync(root)) {
    console.error(`目录不存在：${root}`);
    process.exit(2);
  }
  if (mode === 'files' && files.length === 0) {
    console.error('缺少要扫描的文件');
    process.exit(2);
  }

  const { findings, scanned, skipped } = collect(root, mode, files, maxBytes);
  if (findings.length) {
    console.error(`发现 ${findings.length} 处敏感信息（已脱敏）：`);
    for (const f of findings.slice(0, 80)) {
      console.error(`  - [${f.type}] ${f.file}:${f.line} (${f.source}) ${f.detail}`);
    }
    if (findings.length > 80) console.error(`  ... 其余 ${findings.length - 80} 处未展开`);
    console.error('已阻止本次操作；请移除敏感信息后重试，不要使用 --no-verify 绕过。');
    process.exit(1);
  }
  console.log(`敏感信息检查通过（${scanned} 个文件${skipped.length ? `，跳过 ${skipped.length} 个` : ''}）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}