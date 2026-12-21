#!/usr/bin/env node
/**
 * Android 品牌更名 + 启动图标自检。
 * 运行：node tests/android-branding-test.mjs
 * 退出码：0 全部通过；1 存在失败断言。
 *
 * 覆盖：
 * - AndroidManifest：application-label 为「任务进度监控程序」；包名 com.agentmonitor.app、
 *   versionName 0.0.5 / versionCode 5 不变；保留 INTERNET / ACCESS_NETWORK_STATE /
 *   REQUEST_INSTALL_PACKAGES 权限与 agentmonitor://auth/callback 深链；
 * - MainActivity：用户可见的更新下载标题为「任务进度监控程序 v…」，源码不再出现旧品牌
 *   「Agent 进度」；配置页徽标为勾选；
 * - README / build.ps1：用户可见/注释品牌名同步为新名，旧名不残留；
 * - 图标 PNG：5 个密度文件存在，IHDR 尺寸 48/72/96/144/192；真实解码像素，
 *   非纯色、含白色前景与蓝/青底色，且与 tmp 备份的旧钥匙图像素不同（备份存在时）；
 * - 构建产物：android/dist/agent-monitor.apk 存在时，校验包内 5 个 mipmap 图标条目
 *   存在且尺寸与密度一致（解压 APK 内 PNG 读 IHDR，而非静态字符串匹配）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let passes = 0;
const failures = [];

function check(cond, msg) {
  if (cond) {
    passes += 1;
  } else {
    failures.push(msg);
  }
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ---------- PNG 解码（支持位深 8、颜色类型 2/6） ----------
function decodePng(buf) {
  const magic = buf.subarray(0, 8).toString('hex');
  check(magic === '89504e470d0a1a0a', 'PNG 文件头合法');

  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.slice(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
    }
    off += 12 + len;
  }
  check(width > 0 && height > 0, `PNG IHDR 尺寸可读（${width}x${height}）`);

  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  check(channels && bitDepth === 8, `PNG 为 8 位、颜色类型 ${colorType}（通道 ${channels}）`);

  const bpp = channels * (bitDepth / 8);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const pixels = Buffer.alloc(height * stride);
  let p = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[p++];
    for (let x = 0; x < stride; x += 1) {
      const cur = raw[p++];
      const a = x >= bpp ? pixels[y * stride + x - bpp] : 0;
      const b = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const c = (x >= bpp && y > 0) ? pixels[(y - 1) * stride + x - bpp] : 0;
      let v = cur;
      if (filter === 1) v = cur + a;
      else if (filter === 2) v = cur + b;
      else if (filter === 3) v = cur + ((a + b) >> 1);
      else if (filter === 4) {
        const pa = Math.abs(a - c);
        const pb = Math.abs(b - c);
        const pc = Math.abs(a + b - 2 * c);
        v = cur + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c));
      }
      pixels[y * stride + x] = v & 255;
    }
  }
  return { width, height, channels, pixels, stride };
}

function iconStats(img) {
  const { width, height, channels, pixels, stride } = img;
  const total = width * height;
  const colors = new Set();
  let white = 0;
  let blueCyan = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = y * stride + x * channels;
      const r = pixels[o];
      const g = pixels[o + 1];
      const b = pixels[o + 2];
      colors.add(`${r},${g},${b}`);
      if (r > 225 && g > 225 && b > 225) white += 1;
      // 蓝/青底色：蓝色通道占优（含青 G 较高的区域）
      if (b >= r + 15 && b > 110) blueCyan += 1;
    }
  }
  return { distinct: colors.size, whiteRatio: white / total, blueRatio: blueCyan / total };
}

// ---------- ZIP（APK）中央目录读取 ----------
function listZipEntries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return [];
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    const localOff = buf.readUInt32LE(off + 42);
    entries.push({ name, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntry(buf, entry) {
  const o = entry.localOff;
  const nameLen = buf.readUInt16LE(o + 26);
  const extraLen = buf.readUInt16LE(o + 28);
  const compSize = buf.readUInt32LE(o + 20);
  const method = buf.readUInt16LE(o + 8);
  const start = o + 30 + nameLen + extraLen;
  const comp = buf.slice(start, start + compSize);
  return method === 8 ? zlib.inflateRawSync(comp) : comp;
}

// ---------- 1. Manifest 断言 ----------
const mf = read('android/AndroidManifest.xml');
check(/android:label="任务进度监控程序"/.test(mf),
  'Manifest application-label 为「任务进度监控程序」');
check(!/android:label="Agent 进度"/.test(mf), 'Manifest 不再使用旧品牌「Agent 进度」');
check(/package="com\.agentmonitor\.app"/.test(mf), '包名保持 com.agentmonitor.app');
check(/android:versionName="0\.0\.5"/.test(mf), 'versionName 保持 0.0.5');
check(/android:versionCode="5"/.test(mf), 'versionCode 保持 5');
for (const perm of ['INTERNET', 'ACCESS_NETWORK_STATE', 'REQUEST_INSTALL_PACKAGES']) {
  check(new RegExp(`android\\.permission\\.${perm}`).test(mf), `Manifest 保留权限 ${perm}`);
}
check(/android:scheme="agentmonitor"/.test(mf), '保留 agentmonitor:// 授权回调深链');

// ---------- 2. MainActivity 可见品牌 ----------
const java = read('android/src/com/agentmonitor/app/MainActivity.java');
check(/request\.setTitle\("任务进度监控程序 v" \+ release\.version\)/.test(java),
  '更新下载通知标题为「任务进度监控程序 v…」');
check(!java.includes('Agent 进度'), 'MainActivity 源码不再出现旧品牌「Agent 进度」');
check(java.includes('任务进度监控程序 WebView 壳'), 'MainActivity 类注释同步新品牌名');
check(/icon\.setText\("✓"\)/.test(java), '配置页品牌徽标为勾选（不再是旧字母徽标）');

// ---------- 3. README / build.ps1 ----------
const readme = read('android/README.md');
const ps1 = read('android/build.ps1');
check(readme.includes('任务进度监控程序'), 'README 标题使用新品牌名');
check(!readme.includes('Agent 进度'), 'README 不残留旧品牌「Agent 进度」');
check(ps1.includes('任务进度监控程序'), 'build.ps1 注释使用新品牌名');
check(!ps1.includes('Agent 进度'), 'build.ps1 注释不残留旧品牌「Agent 进度」');

// 生成脚本存在且可复现
const iconScript = path.join(ROOT, 'android/make-icon.ps1');
check(fs.existsSync(iconScript), '保留图标生成脚本 android/make-icon.ps1');

// ---------- 4. 图标 PNG 尺寸 + 像素内容 ----------
const EXPECTED = {
  mdpi: 48,
  hdpi: 72,
  xhdpi: 96,
  xxhdpi: 144,
  xxxhdpi: 192,
};

const oldDir = path.join(ROOT, 'tmp/rename-evidence/old-icons');
const decoded = {};

for (const [density, size] of Object.entries(EXPECTED)) {
  const iconPath = path.join(ROOT, `android/res/mipmap-${density}/ic_launcher.png`);
  check(fs.existsSync(iconPath), `图标文件存在：mipmap-${density}/ic_launcher.png`);
  if (!fs.existsSync(iconPath)) continue;

  const buf = fs.readFileSync(iconPath);
  const img = decodePng(buf);
  decoded[density] = { img, buf };
  check(img.width === size && img.height === size,
    `mipmap-${density} 尺寸 ${size}x${size}（实际 ${img.width}x${img.height}）`);

  const st = iconStats(img);
  check(st.distinct >= 12, `mipmap-${density} 非纯色（ distinct 颜色 ${st.distinct}）`);
  check(st.whiteRatio >= 0.02, `mipmap-${density} 含白色前景像素（占比 ${(st.whiteRatio * 100).toFixed(1)}%）`);
  check(st.blueRatio >= 0.35, `mipmap-${density} 为蓝/青底色（占比 ${(st.blueRatio * 100).toFixed(1)}%）`);

  // 与备份的旧钥匙图对比：哈希不同 + 像素差异占比超过阈值（备份存在时）
  const oldPath = path.join(oldDir, `mipmap-${density}/ic_launcher.png`);
  if (fs.existsSync(oldPath)) {
    const oldBuf = fs.readFileSync(oldPath);
    check(crypto.createHash('sha256').update(oldBuf).digest('hex')
      !== crypto.createHash('sha256').update(buf).digest('hex'),
      `mipmap-${density} 图标哈希与旧钥匙图不同`);
    const oldImg = decodePng(oldBuf);
    check(oldImg.width === img.width && oldImg.height === img.height,
      `mipmap-${density} 新旧图标尺寸一致，可逐像素对比`);
    let diff = 0;
    const px = oldImg.pixels;
    const py = img.pixels;
    for (let i = 0; i < px.length; i += oldImg.channels) {
      if (Math.abs(px[i] - py[i]) > 24 || Math.abs(px[i + 1] - py[i + 1]) > 24
        || Math.abs(px[i + 2] - py[i + 2]) > 24) { diff += 1; }
    }
    const diffRatio = diff / (oldImg.width * oldImg.height);
    check(diffRatio > 0.2, `mipmap-${density} 与旧钥匙图像素差异 > 20%（实际 ${(diffRatio * 100).toFixed(1)}%）`);
  } else {
    console.log(`说明：未找到 tmp 备份旧图标（mipmap-${density}），跳过新旧像素对比。`);
  }
}

// ---------- 5. 构建产物 APK 内图标校验 ----------
const apkPath = path.join(ROOT, 'android/dist/agent-monitor.apk');
if (fs.existsSync(apkPath)) {
  const apk = fs.readFileSync(apkPath);
  const entries = listZipEntries(apk);
  check(entries.length > 0, `APK 中央目录可读（${entries.length} 个条目）`);
  for (const [density, size] of Object.entries(EXPECTED)) {
    const entry = entries.find((e) =>
      new RegExp(`^res/mipmap-${density}(?:-v\\d+)?/ic_launcher\\.png$`).test(e.name));
    check(Boolean(entry), `APK 内含 res/mipmap-${density}/ic_launcher.png`);
    if (entry) {
      const iconBuf = readZipEntry(apk, entry);
      const img = decodePng(iconBuf);
      check(img.width === size && img.height === size,
        `APK 内 mipmap-${density} 图标尺寸 ${size}x${size}（实际 ${img.width}x${img.height}）`);
    }
  }
} else {
  console.log('说明：android/dist/agent-monitor.apk 尚未构建，跳过 APK 内图标校验。');
}

// ---------- 汇总 ----------
console.log(`通过断言：${passes}；失败：${failures.length}`);
if (failures.length) {
  for (const f of failures) console.log('  ✗ ' + f);
  process.exit(1);
}
console.log('全部通过。');
