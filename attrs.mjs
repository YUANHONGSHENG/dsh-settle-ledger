// attrs.mjs —— Windows 文件属性探针（0.4.7，A4/B7）
//
// 为什么单独一个文件：云占位桩（OneDrive/Dropbox/Google Drive 的 ReparsePoint/Offline 文件）
// 内容根本不在本地，搬走等于搬一个空壳。判定它只能问 Windows 的 Attributes，
// 而拿属性的唯一可靠办法是 spawn 一次 pwsh。**成本实测**：单次 pwsh 启动 358ms，
// 一次 spawn 批量取 30 个文件 834ms —— 放到「每次出计划」里太贵（turn/end 每轮 +0.8s）。
// 所以：探针只在**落地那一刻**跑（真要搬才有 0~5 个文件），结果进 attrs-cache.json，
// judge 下次直接读缓存判 G1，不再 spawn。
//
// 纪律：纯 Node、无第三方依赖；平台不是 win32 时一律返回 null 让调用方退回旧启发式；
// 失败/超时/pwsh 不在 → 返回 null（**不是空 Map**），绝不把「没探到」当成「不是占位桩」。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { norm } from "./util.mjs";

// 命中任一即视为「内容不在本地」的占位桩：
//   ReparsePoint        —— 云盘的重解析点（最常用信号）
//   Offline             —— 文件被分层到云端（Windows 的 offline attribute）
//   RecallOnOpen/DataAccess —— 打开时才回拉内容
const STUB_RX = /ReparsePoint|Offline|RecallOnDataAccess|RecallOnOpen/i;
const SEP = String.fromCharCode(9); // 输出分隔用真 tab（避免在模板字符串里写反引号转义）

export const placeholderAttrs = (attrs) => Boolean(attrs) && STUB_RX.test(String(attrs));

/**
 * 一次 spawn 批量取 Attributes。
 * @param {string[]} paths 绝对路径
 * @param {{timeoutMs?:number}} opts
 * @returns {Map<string,string>|null} 键是 norm() 后的路径；失败/超时/pwsh 不在 → null
 */
export function probeAttributes(paths, { timeoutMs = 4000 } = {}) {
  if (process.platform !== "win32") return null;
  const list = [...new Set((paths || []).map((p) => norm(p)).filter(Boolean))];
  if (!list.length) return null;
  const listFile = path.join(os.tmpdir(), `settle-attrs-${process.pid}-${Date.now()}.txt`);
  try {
    fs.writeFileSync(listFile, list.join("\r\n"), "utf8");
    const esc = listFile.replace(/'/g, "''");
    // 关键：pwsh 默认按 ANSI 代码页（本机 936）输出，中文路径到 Node 这边就是乱码，
    // norm() 后跟输入对不上 → 缓存键错 → 占位桩永远命中不了。显式把输出编码钉成 UTF-8。
    const script =
      "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;" +
      "$ErrorActionPreference='SilentlyContinue';" +
      `Get-Content -LiteralPath '${esc}' -Encoding UTF8 | ` +
      "ForEach-Object { if ($_) { $i = Get-Item -LiteralPath $_ -Force -ErrorAction SilentlyContinue; " +
      `if ($i) { \"$($i.FullName)\" + [char]9 + \"$($i.Attributes)\" } } }`;
    const raw = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script], {
      encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    });
    const out = new Map();
    for (const line of String(raw).split(/\r?\n/)) {
      const i = line.lastIndexOf(SEP);
      if (i <= 0) continue;
      const p = norm(line.slice(0, i));
      const attrs = line.slice(i + 1).trim();
      if (p && attrs) out.set(p, attrs);
    }
    // 一个都没探到 = 探针没起作用（Get-Item 全失败），按失败处理
    return out.size ? out : null;
  } catch {
    return null;
  } finally {
    try { fs.unlinkSync(listFile); } catch {}
  }
}

/**
 * 占位桩缓存：只缓存**命中占位桩**的路径（命中才有判定价值），落盘 attrs-cache.json。
 * 读接口同步、纯内存（judge 每个文件都会问一次，不能碰磁盘）。
 */
export function makeAttrCache(stateDir, { ttlDays = 7, max = 200 } = {}) {
  const file = path.join(stateDir, "attrs-cache.json");
  const ttlMs = Math.max(1, Number(ttlDays) || 7) * 86400000;
  const cap = Math.max(1, Number(max) || 200);
  let map = {};
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    if (j && typeof j === "object" && !Array.isArray(j)) map = j;
  } catch {}
  const prune = () => {
    const now = Date.now();
    const rows = Object.entries(map)
      .filter(([, v]) => v && Number.isFinite(Number(v.at)) && now - Number(v.at) < ttlMs)
      .sort((a, b) => Number(b[1].at) - Number(a[1].at));
    map = Object.fromEntries(rows.slice(0, cap));
  };
  prune();
  const save = () => { try { fs.writeFileSync(file, JSON.stringify(map, null, 1), "utf8"); } catch {} };

  return {
    file,
    /** 同步读：命中占位桩返回 attrs 字符串，否则 null（过期的当没命中） */
    attrsOf(p) {
      const key = norm(p);
      if (!key) return null;
      const hit = map[key];
      if (!hit) return null;
      if (Date.now() - Number(hit.at || 0) > ttlMs) return null;
      return hit.attrs ? String(hit.attrs) : null;
    },
    /** 把一次探针结果并入缓存：只记命中的占位桩；返回新增条数 */
    remember(paths, attrsMap) {
      if (!attrsMap || typeof attrsMap.get !== "function") return 0;
      let n = 0;
      const at = Date.now();
      for (const p of paths || []) {
        const key = norm(p);
        const attrs = key ? attrsMap.get(key) : null;
        if (!key || !attrs || !placeholderAttrs(attrs)) continue;
        map[key] = { attrs: String(attrs), at };
        n++;
      }
      if (n) { prune(); save(); }
      return n;
    },
    size() { return Object.keys(map).length; },
    keys() { return Object.keys(map); },
  };
}
