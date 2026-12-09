// settle-core —— 插件内置的执行器（纯 Node，无外部脚本、无 PowerShell）
//
// 为什么要有它：0.2.5 之前真正搬文件靠 ~/.dsh/scripts/dsh-settle.ps1，
// 那东西不在插件包里、只认 Windows 的 pwsh。别人装了只能出计划，等于核心能力没交付。
//
// 契约（与 ps1 版完全一致，两边 manifest 可以互认）：
//   _trash/<yyyyMMdd-HHmmss>/manifest.json  →  [{name, from, to, size, sha256, mtime, movedAt, root, result}]
//   只移动、不删除；同卷 rename（原子），跨卷 copyFile + unlink；
//   目标文件被占用时跳过并留在原处（下次再试），绝不标记成已搬。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { resolveNow } from "./util.mjs";
import { placeholderAttrs } from "./attrs.mjs";

const posix = (p) => String(p).replace(/\\/g, "/");
const norm = (p) => {
  try { return posix(path.resolve(String(p))).replace(/\/+$/, ""); } catch { return ""; }
};
const pad = (n) => String(n).padStart(2, "0");

/** 解析回收暂存区根目录：默认 <root>/_trash；"external" 落到 <stateDir>/trash（移出工作区）。 */
export function resolveTrashDir(root, trashDir, stateDir) {
  const r = norm(root);
  if (!trashDir) return r ? path.join(r, "_trash") : "";
  if (trashDir === "external") {
    const base = stateDir || path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "settle");
    return path.join(base, "trash");
  }
  return path.resolve(String(trashDir));
}

/** 仅在允许的临时目录子树内，自底向上删掉变空的目录（绝不碰 root 本身）。 */
export function pruneEmptyDirs(movedFromPaths, root, allowedBases = []) {
  const r = norm(root);
  const bases = (allowedBases || []).map((b) => norm(b)).filter((b) => b && b !== r && isInside(b, r));
  if (!bases.length || !movedFromPaths?.length) return 0;
  const candidates = new Set();
  for (const p of movedFromPaths) {
    let cur = norm(path.dirname(p));
    while (cur && cur !== r) {
      const hitBase = bases.find((b) => cur === b || cur.toLowerCase().startsWith(b.toLowerCase() + "/"));
      if (!hitBase) break;
      // 保留 _work 根本身，只删其子目录；.dsh-scratch 若完全空了也可一起清掉
      const isWorkRoot = cur.toLowerCase() === hitBase.toLowerCase() && path.basename(hitBase).toLowerCase() === "_work";
      if (!isWorkRoot) candidates.add(cur);
      const parent = norm(path.dirname(cur));
      if (!parent || parent === cur) break;
      cur = parent;
    }
  }
  const sorted = [...candidates].sort((a, b) => b.length - a.length);
  let pruned = 0;
  for (const d of sorted) {
    try {
      fs.rmdirSync(d);
      pruned++;
    } catch {}
  }
  return pruned;
}

/** 批次目录名，和 ps1 的 `Get-Date -Format 'yyyyMMdd-HHmmss'` 同格式（本地时间）。 */
export function batchStamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** child 是否在 parent 之内（规范化后比较，挡 `..` 和大小写差异）。 */
export function isInside(child, parent) {
  const c = norm(child);
  const p = norm(parent);
  if (!c || !p) return false;
  return c === p || c.toLowerCase().startsWith(p.toLowerCase() + "/");
}

export function sha256File(file) {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex").toUpperCase(); } catch { return null; }
}

export function readManifest(dir) {
  // 优先读增量日志 manifest.jsonl：每个文件搬完立刻追加一行，进程崩在两点之间也最多丢最后一行。
  // manifest.json 只是收尾时的汇总快照（老版本/ps1 版只写这个），两者都认。
  try {
    const lines = fs.readFileSync(path.join(dir, "manifest.jsonl"), "utf8").split("\n").filter(Boolean);
    const rows = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    if (rows.length) return rows;
  } catch {}
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
    return Array.isArray(j) ? j : [j];
  } catch { return []; }
}

function writeManifest(dir, rows) {
  try {
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(rows, null, 2), "utf8");
    return true;
  } catch { return false; }
}

/** 目标目录里已有同名文件时换个名字，绝不覆盖。 */
function freeName(destDir, base) {
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  let candidate = base;
  for (let i = 1; fs.existsSync(path.join(destDir, candidate)); i++) {
    if (i > 999) return null;
    candidate = `${stem}~${i}${ext}`;
  }
  return candidate;
}

/**
 * B7（0.4.7）：把权限类失败归到「本来就不该动」。
 * 有属性按属性：System → system-file，ReadOnly → read-only；
 * 探针不可用（非 Windows / pwsh 不在 / 超时）才退到写位：全无写位 → read-only。
 * 两类都不成立返回 null，由调用方记 move-failed:CODE（不猜）。
 * 抽成纯函数是为了能单测 —— Windows 上 rename 一个只读文件其实**不会**抛 EPERM
 * （只读属性挡的是删除，不是改名），用 chmod 造不出这个分支。
 */
export function classifyDenied({ code, attrs, mode } = {}) {
  const c = String(code || "");
  if (c !== "EPERM" && c !== "EACCES") return null;
  const a = attrs ? String(attrs) : "";
  if (/System/i.test(a)) return "system-file";
  if (/ReadOnly/i.test(a)) return "read-only";
  if (!a && (Number(mode) & 0o222) === 0) return "read-only";
  return null;
}

/**
 * 把 paths 里的文件搬进 _trash/<batch>/。同步实现：调用点在 turn/end，量级是个位数到几十个文件。
 * @returns {{ok:boolean, moved:number, batch:string, dir:string, rows:object[], skipped:object[]}}
 */
export function moveToTrash({
  root, paths = [], recentHours = 0, batch, now = Date.now(), attrProbe,
  trashDir = null, stateDir = null, retentionDays = null, pruneEmptyUnder = [],
}) {
  const r = norm(root);
  if (!r) return { ok: false, moved: 0, batch: null, dir: null, rows: [], skipped: [], prunedDirs: 0, error: "bad root" };
  // 时钟可注入（0.4.5）：批次名、movedAt、recentHours 判定统一跟注入的时钟走；
  // 生产留空时 resolveNow 退回真实时间。预算里的耗时（runSettle 的 started）不注入。
  const nowMs = resolveNow(now);
  const trashRoot = resolveTrashDir(r, trashDir, stateDir);
  const name = batch || batchStamp(new Date(nowMs));
  const dir = path.join(trashRoot, name);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {
    return { ok: false, moved: 0, batch: name, dir, rows: [], skipped: [], prunedDirs: 0, error: `mkdir failed: ${e.message}` };
  }

  // 同秒合并：目录已存在就接着往里写，不覆盖上一轮的 manifest（ps1 的已知坑）
  const rows = readManifest(dir);
  const jsonl = path.join(dir, "manifest.jsonl");
  const seen = new Set(rows.map((x) => norm(x.to ?? x.from)));
  const skipped = [];
  const movedFrom = [];
  let moved = 0;

  for (const raw of paths) {
    const from = norm(raw);
    const base = path.basename(from);
    const skip = (why, extra) => skipped.push({ path: from, why, ...(extra || {}) });
    if (!from) { skip("bad-path"); continue; }
    if (!isInside(from, r)) { skip("outside-root"); continue; }
    if (seen.has(from)) { skip("already-moved-this-batch"); continue; }
    let st;
    try { st = fs.statSync(from); } catch { skip("missing"); continue; }
    if (!st.isFile()) { skip("not-a-file"); continue; }
    // B8（0.4.7）：硬链接不搬。搬走一个名字不动内容，但另一条路径看上去就「文件没了」，
    // 而 _trash 里的这一份删掉就会真的伤到数据 —— 代价不对称，直接留在原地。
    if (Number(st.nlink) > 1) { skip("hardlink", { nlink: Number(st.nlink) }); continue; }
    if (recentHours > 0 && nowMs - st.mtimeMs < recentHours * 3600000) { skip("recent"); continue; }
    const target = freeName(dir, base);
    if (!target) { skip("name-collision-overflow"); continue; }
    const to = path.join(dir, target);
    try {
      try {
        fs.renameSync(from, to);                       // 同卷：原子
      } catch (e) {
        if (e.code !== "EXDEV") throw e;
        fs.copyFileSync(from, to);                     // 跨卷：复制 + 删源，失败时源文件不动
        try { fs.unlinkSync(from); } catch { try { fs.unlinkSync(to); } catch {} throw e; }
      }
    } catch (e) {
      // B7（0.4.7）：EPERM/EACCES 未必是「搬不动」，常常是「只读/系统文件，本来就不该动」。
      // 有属性探针就按属性区分；探针不可用（非 Windows / pwsh 不在 / 超时）退到 mode 位。
      // 只有失败路径才探，而且只探这一个文件 —— 不是每次搬都 spawn。
      const code = e.code || "";
      let attrs = null;
      if (code === "EPERM" || code === "EACCES") {
        if (typeof attrProbe === "function") {
          try { const m = attrProbe([from]); attrs = m && typeof m.get === "function" ? m.get(from) : null; } catch { attrs = null; }
        }
        try { if (fs.existsSync(to)) fs.unlinkSync(to); } catch {}   // 别在 _trash 里留半个文件
      }
      const classified = classifyDenied({ code, attrs, mode: st.mode });
      skip(classified || `move-failed:${code || e.message}`);
      continue;
    }
    rows.push({
      name: base,
      from,
      to: norm(to),
      size: st.size,
      sha256: sha256File(to),
      mtime: new Date(st.mtimeMs).toISOString(),
      // A3（0.4.7）：atime 也记下来 —— 跨卷还原要 copy + utimes 才能保住时间戳，
      // 只有 mtime 的话「上次访问时间」会被还原动作本身刷成现在。老 manifest 没有这个字段，
      // 还原时按「只还原 mtime」处理。
      atime: new Date(Number.isFinite(Number(st.atimeMs)) ? Number(st.atimeMs) : st.mtimeMs).toISOString(),
      movedAt: new Date(nowMs).toISOString(),
      root: r,
      result: "moved",
    });
    // 每搬完一个就追加一行：崩在下一次操作之前，这一行已经落盘
    try { fs.appendFileSync(jsonl, JSON.stringify(rows[rows.length - 1]) + "\n", "utf8"); } catch {}
    seen.add(from);
    movedFrom.push(from);
    moved++;
  }

  for (const s of skipped) {
    rows.push({ name: path.basename(s.path), from: s.path, to: null, size: 0, sha256: null, movedAt: new Date(nowMs).toISOString(), root: r, result: "skipped", reason: s.why });
  }

  // 0.5.0：记录批次元信息（工作区根 + 专属保留期，用于外部回收区识别与分层真删）
  if (Number.isFinite(retentionDays) || trashDir) {
    try {
      const metaPath = path.join(dir, "batch-meta.json");
      let prev = {};
      try { prev = JSON.parse(fs.readFileSync(metaPath, "utf8")) || {}; } catch {}
      // 同秒合并时保留期取较大值（保守：不让短保留期覆盖同批里的长保留期文件）
      const nextDays = Number.isFinite(retentionDays)
        ? (Number.isFinite(prev.retentionDays) ? Math.max(prev.retentionDays, retentionDays) : retentionDays)
        : prev.retentionDays;
      fs.writeFileSync(metaPath, JSON.stringify({
        root: r,
        ...(Number.isFinite(nextDays) ? { retentionDays: nextDays } : {}),
        createdAt: prev.createdAt || new Date(nowMs).toISOString(),
      }, null, 2), "utf8");
    } catch {}
  }

  // 0.5.0：搬完文件后自底向上删掉允许范围内的空临时目录
  const prunedDirs = pruneEmptyDirs(movedFrom, r, pruneEmptyUnder);

  // 汇总快照（老读者兼容）+ 收尾：整批完成才写，半途崩了也不影响 jsonl 的完整性
  const ok = writeManifest(dir, rows);
  if (!ok) return { ok: false, moved, batch: name, dir, rows, skipped, prunedDirs, error: "manifest write failed" };
  return { ok: true, moved, batch: name, dir, rows, skipped, prunedDirs };
}

/**
 * 还清单个文件（0.4.7，A3）：先 rename（同卷原子，元数据全保留）；
 * 跨卷（EXDEV）或 opts.forceCopy → copy + 还原 mtime/atime + 删源。
 * 老 manifest 没有 atime 时就只还原 mtime（atime 拿 mtime 顶上）。
 * 任何一步失败：回滚目标文件、源仍然留在 _trash 里，返回结构化原因（不假装成功）。
 * ACL：跨卷 copy 不继承 ACL —— 如实报 aclNotRestored:true，由上层记 warn。
 * @param {{from:string,to:string,mtime?:string,atime?:string}} row manifest 行（from=原位, to=_trash）
 * @param {{forceCopy?:boolean}} opts forceCopy 只给测试用：让跨卷路径能在同卷上被测到
 */
export function restoreOne(row, opts = {}) {
  const src = norm(row?.to ?? "");   // _trash 里那一份
  const dst = norm(row?.from ?? ""); // 要还回去的原位
  if (!src || !dst) return { ok: false, why: "bad-row" };
  // 顺序有意义：先判「原位已被占用」（不覆盖），再判「_trash 里那一份还在不在」。
  // 反过来的话，同一批次被还原两次时第二次会报 trash-missing，把「有冲突」这个更重要的
  // 事实盖掉（0.4.6 的行为是 target-exists 优先，这里保持兼容）。
  if (fs.existsSync(dst)) return { ok: false, why: "target-exists" };   // 不覆盖
  let st;
  try { st = fs.statSync(src); } catch { return { ok: false, why: "trash-missing" }; }
  if (!st.isFile()) return { ok: false, why: "not-a-file" };
  try { fs.mkdirSync(path.dirname(dst), { recursive: true }); } catch (e) {
    return { ok: false, why: `mkdir-failed:${e.code || e.message}` };
  }
  const mtimeMs = Date.parse(row?.mtime ?? "");
  const atimeMs = Date.parse(row?.atime ?? "");
  if (!opts.forceCopy) {
    try {
      fs.renameSync(src, dst);
      return { ok: true, mode: "rename", aclNotRestored: false };   // rename 保留全部元数据
    } catch (e) {
      if (e.code !== "EXDEV") return { ok: false, why: `rename-failed:${e.code || e.message}` };
    }
  }
  // 跨卷：复制 → 还原时间戳 → 删源。任一步失败都要把目标清掉，源不许丢。
  let copied = false;
  try {
    fs.copyFileSync(src, dst);
    copied = true;
    if (Number.isFinite(mtimeMs)) {
      fs.utimesSync(dst, new Date(Number.isFinite(atimeMs) ? atimeMs : mtimeMs), new Date(mtimeMs));
    }
  } catch (e) {
    if (copied) { try { fs.unlinkSync(dst); } catch {} }
    return { ok: false, why: `copy-failed:${e.code || e.message}` };
  }
  try {
    fs.unlinkSync(src);
  } catch (e) {
    try { fs.unlinkSync(dst); } catch {}
    return { ok: false, why: `unlink-failed:${e.code || e.message}` };
  }
  return { ok: true, mode: "copy", aclNotRestored: true };
}

// 落地前复验（0.4.1 P1）：计划是几十秒到几分钟前算的，文件可能已经被改过、
// 删了、或者被同名新文件顶掉。带快照的行必须 size 一致、mtime 相差不超过 1 秒，
// 否则不进本次搬移名单（宁可少搬，不搬错）。没有快照的老计划按原样放行。
function verifySnapshot(rows) {
  const fresh = [], stale = [];
  for (const r of rows) {
    let st;
    try { st = fs.statSync(r.path); } catch { stale.push({ path: r.path, why: "missing" }); continue; }
    const want = r.snap;
    if (!want) { fresh.push(r); continue; }
    if (st.size !== want.size) { stale.push({ path: r.path, why: "size-changed" }); continue; }
    if (Math.abs(st.mtimeMs - want.mtimeMs) > 1000) { stale.push({ path: r.path, why: "mtime-changed" }); continue; }
    fresh.push(r);
  }
  return { fresh, stale };
}

// runSettle：给插件层用的薄包装（ok/moved 形状 + 永不抛）
// ── 执行器：只调用 dsh-settle.ps1 ────────────────────────────
// ── 执行器：只走内置（0.4.0 起删除外部 PowerShell 分支）──────────────
// 纯 Node、跨平台、无 shell。ps1 版曾是默认路径，现在由 settle-core 完全接管；
// 需要旧行为就用 git 历史里的 v0.3.1。
// runSettle：所有"落地"动作的唯一入口。
// 0.4.4 起复验和预算都塞在这里，不再靠调用方"记得先 verify"——
// 只要走到搬文件这一步，快照复验和单次预算一定先执行（无旁路）。
// 0.4.5：第 5 个参数 now 是可注入时钟（透传给 moveToTrash）。预算里的耗时仍用真实时间 ——
// 那是「这一趟跑了多久」的度量，注入了就失去意义。
function runSettle(config, root, rows, recentHours, now) {
  if (!rows || !rows.length) return Promise.resolve({ ok: true, moved: 0, output: "nothing to move", stale: [], budgetHit: null });
  // ① 快照复验：size / mtime 与计划时刻对不上就跳过
  const { fresh, stale } = verifySnapshot(rows);
  if (!fresh.length) {
    return Promise.resolve({ ok: true, moved: 0, stale, budgetHit: null, output: `nothing to move (${stale.length} stale)` });
  }
  // ①.5 云占位桩探测（A4，0.4.7）：只在**落地这一刻**探，且只探前 maxAttrProbe 个。
  // 不放在出计划里，是因为 spawn 一次 pwsh 实测 358ms、批量 30 个 834ms ——
  // turn/end 每轮都跑不起。探针是注入进来的函数（本文件不 spawn）；探不到（null）就退回旧行为。
  let placeholders = [];
  let effective = fresh;
  if (typeof config?.attrProbe === "function" && config?.detectCloudStubs !== false) {
    const maxProbe = Number.isFinite(config?.maxAttrProbe) ? Math.max(0, config.maxAttrProbe) : 20;
    const probeList = fresh.slice(0, maxProbe).map((r) => r.path);
    let attrsMap = null;
    try { attrsMap = probeList.length ? config.attrProbe(probeList) : null; } catch { attrsMap = null; }
    if (attrsMap && typeof attrsMap.get === "function") {
      const hit = new Set();
      for (const p of probeList) if (placeholderAttrs(attrsMap.get(norm(p)))) hit.add(norm(p));
      if (hit.size) {
        placeholders = probeList.filter((p) => hit.has(norm(p)));
        effective = fresh.filter((r) => !hit.has(norm(r.path)));
      }
    }
  }
  // ② 单次预算：一次不搬太多、不搬太大、不耗时太久（对标 Nix --max-freed 的思路）
  const maxFiles = Number.isFinite(config?.maxFilesPerRun) ? config.maxFilesPerRun : 50;
  const maxBytes = Number.isFinite(config?.maxBytesPerRun) ? config.maxBytesPerRun : 64 * 1024 * 1024;
  const maxMs = Number.isFinite(config?.maxMsPerRun) ? config.maxMsPerRun : 3000;
  const started = Date.now();
  const picked = [];
  const pickedRows = [];
  let bytes = 0;
  let budgetHit = null;
  for (const r of effective) {
    let st;
    try { st = fs.statSync(r.path); } catch { continue; }
    if (picked.length >= maxFiles) { budgetHit = "max-files"; break; }
    if (bytes + st.size > maxBytes) { budgetHit = "max-bytes"; break; }
    if (Date.now() - started > maxMs) { budgetHit = "max-ms"; break; }
    picked.push(r.path);
    pickedRows.push(r);
    bytes += st.size;
  }
  const phSkipped = placeholders.map((p) => ({ path: p, why: "cloud-placeholder" }));
  if (!picked.length) {
    return Promise.resolve({
      ok: true, moved: 0, batch: null, skipped: phSkipped, placeholders,
      stale, budgetHit, deferred: 0, prunedDirs: 0,
      output: placeholders.length ? `nothing to move (${placeholders.length} cloud placeholder)` : "nothing to move",
    });
  }
  // 0.5.0：按来源分层保留期（整批全是 scratch/archived 才用短保留期，混批保守取长保留期）
  const shortDays = Number.isFinite(config?.scratchRetentionDays) ? config.scratchRetentionDays : null;
  const longDays = Number.isFinite(config?.trashRetentionDays) ? config.trashRetentionDays : null;
  const allShort = shortDays !== null && pickedRows.every((r) => r.retention === "short");
  const retentionDays = allShort ? shortDays : longDays;
  const pruneEmptyUnder = [];
  if (typeof config?.scratchDir === "string" && config.scratchDir.trim()) {
    pruneEmptyUnder.push(path.join(root, config.scratchDir.trim()));
  }
  if (Array.isArray(config?.bulkDirs)) {
    for (const d of config.bulkDirs) if (typeof d === "string" && d.trim()) pruneEmptyUnder.push(path.join(root, d.trim()));
  }
  try {
    const res = moveToTrash({
      root, paths: picked, recentHours, now, attrProbe: config?.attrProbe,
      trashDir: config?.trashDir || null,
      stateDir: config?.stateDir || null,
      retentionDays,
      pruneEmptyUnder,
    });
    return Promise.resolve({
      ok: res.ok, moved: res.moved, batch: res.batch, prunedDirs: res.prunedDirs || 0,
      skipped: [...(res.skipped || []), ...phSkipped],
      placeholders, stale, budgetHit, deferred: effective.length - picked.length,
      output: `moved ${res.moved}/${picked.length}` +
        (res.prunedDirs ? `, pruned ${res.prunedDirs} dirs` : "") +
        (stale.length ? `, stale ${stale.length}` : "") +
        (placeholders.length ? `, cloud ${placeholders.length}` : "") +
        (budgetHit ? `, budget ${budgetHit} (deferred ${effective.length - picked.length})` : ""),
    });
  } catch (e) {
    // 执行器崩了不能把会话带下水：报 ok:false，让调用方照常写台账
    return Promise.resolve({ ok: false, moved: 0, stale, budgetHit, placeholders, prunedDirs: 0, output: `executor failed: ${e.message}` });
  }
}

export { verifySnapshot, runSettle };
