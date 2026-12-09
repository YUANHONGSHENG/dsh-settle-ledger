import fs from "node:fs";
import path from "node:path";

// 共享小工具：纯函数，无状态。
export const nowIso = () => new Date().toISOString();

// 可注入时钟（0.4.5）：把「现在」变成一个能被测试固定的值。
// 动机：年龄取 max(mtime, ctime, atime)，而 utimes 改不了 ctime，真实时间下造不出「8 天前的文件」，
// 48h / 168h / 30d 三条闸门只能把阈值开到 0 来绕 —— 等于没测到边界。
// 接受 number(ms) / Date / ISO 字符串 / 函数（每次现取一次，支持动态时钟）/ 空值；
// 空值和任何非法值都退回真实时间，所以生产配置留空即可。
// 只做解析，不含分级/时限逻辑（纯原语，util 的纪律见 HANDOFF C11）。
export const resolveNow = (v, depth = 0) => {
  try {
    if (depth > 8) return Date.now();
    if (typeof v === "function") return resolveNow(v(), depth + 1);
    if (v === null || v === undefined || v === "" || typeof v === "boolean") return Date.now();
    if (typeof v === "number") return Number.isFinite(v) ? v : Date.now();
    if (typeof v === "object") {
      const t = v instanceof Date ? v.getTime() : Number(v.valueOf());
      return Number.isFinite(t) ? t : Date.now();
    }
    const t = Date.parse(String(v));
    return Number.isFinite(t) ? t : Date.now();
  } catch {
    return Date.now();
  }
};
export const mb = (n) => Math.round((Number(n) || 0) / 1048576 * 10) / 10;
export const posix = (p) => String(p).replace(/\\/g, "/");
export const norm = (p) => { try { return posix(path.resolve(String(p))).replace(/\/+$/, ""); } catch { return ""; } };
export const mkdirp = (d) => { try { fs.mkdirSync(d, { recursive: true }); } catch {} return d; };
export const stableJSON = (v) => {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJSON).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJSON(v[k])}`).join(",")}}`;
};
export const silent = (fn) => (...args) => {
  try {
    const r = fn(...args);
    if (r && typeof r.catch === "function") r.catch(() => {});
    return r;
  } catch {
    return undefined;
  }
};
export const sessionOf = (exec) => {
  try { return exec?.agent?.session ?? exec?.session ?? {}; } catch { return {}; }
};
