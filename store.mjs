import fs from "node:fs";
import path from "node:path";
import { mb, norm, nowIso, posix, resolveNow } from "./util.mjs";
import { readManifest, restoreOne, isInside, sha256File, resolveTrashDir } from "./settle-core.mjs";

const TRASH_META = new Set(["manifest.json", "manifest.jsonl", "batch-meta.json", ".expired"]);

function readBatchMeta(dir) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "batch-meta.json"), "utf8"));
    return raw && typeof raw === "object" ? raw : null;
  } catch { return null; }
}

/**
 * 返回需要扫描的回收区根目录列表：
 * - 若配置了外部回收区（trashDir），主目录在外部，同时兼容旧的 <root>/_trash 以便还原/清理历史批次。
 * - 若未配置外部回收区，只返回 [<root>/_trash]。
 */
function trashRootsFor(root, opts = {}) {
  const legacy = norm(path.join(root, "_trash"));
  const primary = norm(resolveTrashDir(root, opts.trashDir || null, opts.stateDir || null));
  const list = [];
  if (primary) list.push({ dir: primary, external: primary.toLowerCase() !== legacy.toLowerCase() });
  if (legacy && legacy.toLowerCase() !== primary.toLowerCase()) list.push({ dir: legacy, external: false });
  return list;
}

/** 外部回收区跨工作区共用时，判断该批次是否属于指定 root。 */
function batchBelongsToRoot(batchDir, root) {
  const r = norm(root).toLowerCase();
  if (!r) return true;
  const meta = readBatchMeta(batchDir);
  if (meta?.root) return norm(meta.root).toLowerCase() === r;
  const rows = readManifest(batchDir);
  const first = rows.find((x) => x?.root || x?.from);
  if (first?.root) return norm(first.root).toLowerCase() === r;
  if (first?.from) return isInside(first.from, root);
  return true;
}

// ── 回收门的另一半（0.3.0）：超过保留期的批次**真删**。
// 只删自己搬进去的东西：逐批核 manifest、逐文件核大小（对不上就整批不动），
// 删完写 purge.log（批次/文件数/字节数/时间）。dryRun 时只报不删。
function batchTime(name) {
  const m = /^(\d{8})-(\d{6})$/.exec(String(name));
  if (!m) return 0;
  return new Date(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8),
    +m[2].slice(0, 2), +m[2].slice(2, 4), +m[2].slice(4, 6)).getTime();
}

// A3（0.4.7）：还原走 settle-core 的 restoreOne —— 同卷 rename、跨卷 copy + 还原时间戳，
// 失败一律结构化（不再把 EXDEV 记成一句 skip 就当成功了）。
// opts.forceCopy 只给测试用；生产不传，实际按 rename / EXDEV 自动选路。
function restoreBatch(root, batch, opts = {}) {
  if (!batch) return { ok: false, error: "batch required" };
  let dir = null;
  for (const tr of trashRootsFor(root, opts)) {
    const cand = path.join(tr.dir, batch);
    if (fs.existsSync(cand)) { dir = cand; break; }
  }
  if (!dir) dir = path.join(root, "_trash", batch);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")); } catch (e) {
    return { ok: false, error: `manifest unreadable: ${e.message}` };
  }
  const rows = Array.isArray(manifest) ? manifest : [manifest];
  const restored = [], skipped = [];
  let copied = 0, aclNotRestored = false;
  for (const r of rows) {
    if (r.result !== "moved") continue;
    // 0.4.12：manifest 是不可信输入。`to` 必须落在批次目录内、`from` 必须落在 workspace 内，
    // 否则一次损坏/伪造的 manifest 就能把工作区外的文件搬进来（rename）或覆盖。
    if (!isInside(String(r.to ?? ""), dir) || !isInside(String(r.from ?? ""), root)) {
      skipped.push({ path: r.from, why: "outside-manifest" });
      continue;
    }
    const one = restoreOne(r, opts);
    if (!one.ok) { skipped.push({ path: r.from, why: one.why }); continue; }
    restored.push({ path: r.from, size: mb(r.size), mode: one.mode });
    if (one.mode === "copy") copied++;
    if (one.aclNotRestored) aclNotRestored = true;
  }
  return { ok: true, batch, restored, skipped, copied, aclNotRestored };
}

/**
 * 递归收一个批次目录下的真实文件（plan 里的"文件数"必须是递归真数）。
 * 批次根目录的 manifest.json / manifest.jsonl / .expired 是元数据，不算文件；
 * 嵌套层里同名的东西是**被搬进来的内容**，照常算（它们本来也是别人的文件）。
 */
function walkTrashDir(dir) {
  const files = [];
  let bytes = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let items = [];
    try { items = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of items) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) { stack.push(full); continue; }
      if (!e.isFile()) continue;
      if (cur === dir && TRASH_META.has(e.name)) continue;
      let size = 0;
      try { size = fs.statSync(full).size; } catch {}
      files.push({ path: full, size, rel: path.relative(dir, full).replace(/\\/g, "/") });
      bytes += size;
    }
  }
  return { files, bytes };
}

// B1（0.4.11）：批次统计必须递归。ps1 保留相对结构后，批次里是 _work/task/... 嵌套树，
// 只数顶层会把 14252 个文件报成 1 个 —— 「报的数 ≠ 真正会动的集合」。
function listTrashBatches(root, opts = {}) {
  const out = [];
  const seen = new Set();
  for (const tr of trashRootsFor(root, opts)) {
    let entries = [];
    try { entries = fs.readdirSync(tr.dir, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { continue; }
    for (const d of entries) {
      if (seen.has(d.name)) continue;
      const full = path.join(tr.dir, d.name);
      if (tr.external && !batchBelongsToRoot(full, root)) continue;
      seen.add(d.name);
      const { files, bytes } = walkTrashDir(full);
      const meta = readBatchMeta(full);
      out.push({
        batch: d.name,
        files: files.length,
        bytes,
        size: mb(bytes),                                  // 老字段：MB，保留兼容
        deep: files.some((x) => x.rel.includes("/")),     // 有没有嵌套结构
        ...(tr.external ? { external: true } : {}),
        ...(Number.isFinite(meta?.retentionDays) ? { retentionDays: meta.retentionDays } : {}),
      });
    }
  }
  return out.sort((a, b) => (a.batch < b.batch ? 1 : -1));
}

/**
 * 删掉这批文件，并自底向上删除**空**子目录（批次目录本身留给调用方）。
 * 返回 ok=false 表示还有残留（有文件没删掉）：调用方据此报 partial，不许报 purged。
 */
function purgeBatchTree(dir, files) {
  const unlinkFailed = [];
  for (const x of files) {
    try { fs.unlinkSync(x.to); } catch (e) { unlinkFailed.push({ path: x.to, code: e.code || e.message }); }
  }
  // 自底向上：先列出所有子目录，深的先 rmdir（非空会失败，失败就留着，交给下面的残留检查）
  const subdirs = [];
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let items = [];
    try { items = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const e of items) {
      if (!e.isDirectory()) continue;
      const p = path.join(cur, e.name);
      subdirs.push(p);
      stack.push(p);
    }
  }
  subdirs.sort((a, b) => b.length - a.length);
  for (const d of subdirs) { try { fs.rmdirSync(d); } catch {} }
  // 复核：只剩批次根的元数据才算干净。
  // 0.4.13：除了文件，还要看「除元数据外的残留条目」——目录里若留着 junction / 符号链接，
  // rmdir 会失败，结果是「报了 purged 但目录还在」（又一种假账）。
  const left = walkTrashDir(dir);
  const leftEntries = [];
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (TRASH_META.has(e.name)) continue;
      leftEntries.push(path.join(dir, e.name));
    }
  } catch {}
  const remaining = [...unlinkFailed.map((x) => x.path), ...left.files.map((x) => x.path), ...leftEntries];
  return {
    ok: unlinkFailed.length === 0 && left.files.length === 0 && leftEntries.length === 0,
    remaining: [...new Set(remaining)].slice(0, 10),
    detail: unlinkFailed.length
      ? "unlink-failed:" + unlinkFailed.map((x) => x.code).slice(0, 3).join(",")
      : (left.files.length ? "residue" : (leftEntries.length ? "residue-entries" : "")),
  };
}

function purgeTrash({ root, stateDir, trashDir = null, retentionDays = 30, dryRun = false, now = Date.now(), protect = new Set() }) {
  // 时钟可注入（0.4.5）：保留期要能在测试里精确落两侧，不能靠「把保留天数改成 0」绕
  const nowMs = resolveNow(now);
  const res = { purged: [], skipped: [], files: 0, bytes: 0 };

  const logPurge = (name, count, bytes, deleted) => {
    try {
      // 真删不可逆，所以留的不只是计数：删了哪些文件也记下来（限 200 条，防日志膨胀）
      fs.appendFileSync(path.join(stateDir, "purge.log"),
        JSON.stringify({ at: nowIso(), batch: name, files: count, bytes, deleted: deleted.slice(0, 200) }) + "\n", "utf8");
    } catch {}
  };

  for (const tr of trashRootsFor(root, { trashDir, stateDir })) {
    const trashDirPath = tr.dir;
    let dirs = [];
    try { dirs = fs.readdirSync(trashDirPath, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }

    for (const name of dirs) {
      const stamp = batchTime(name);
      if (!stamp) continue;
      const dir = path.join(trashDirPath, name);
      if (tr.external && !batchBelongsToRoot(dir, root)) continue;
      // 0.5.0：支持按批次分层保留期（scratch/归档批次 7 天，兜底 30 天），取配置与批次的较小值
      const meta = readBatchMeta(dir);
      const effDays = Number.isFinite(meta?.retentionDays) ? Math.min(retentionDays, meta.retentionDays) : retentionDays;
      const cutoff = nowMs - effDays * 86400000;
      if (stamp > cutoff) continue;
      const hasManifest = fs.existsSync(path.join(dir, "manifest.json")) || fs.existsSync(path.join(dir, "manifest.jsonl"));
      const rows = readManifest(dir);

    // ① 清单校验：原件还在不在、大小对不对、有没有未回滚的反悔
    const listed = [];
    // 0.4.13：被跳过的项（no-checksum / outside-manifest）进 shield —— 它们既不算 listed，
    // 也不许被下面的递归孤儿扫描顺手删掉。否则「无法自证所以不删」立刻被孤儿逻辑打脸。
    const shield = new Set();
    let mismatch = null;
    let mismatchWhy = "size-mismatch";
    let protectedHit = null;
    for (const r of rows) {
      if (r.result !== "moved" || !r.to) continue;
      if (r.from && protect.has(String(r.from).replace(/\\/g, "/"))) { protectedHit = r.from; break; }
      // 0.4.12：manifest 是不可信输入，`to` 必须在批次目录内。否则伪造 manifest 能删掉工作区外的任意文件。
      if (!isInside(String(r.to), dir)) { res.skipped.push({ batch: name, path: r.to, why: "outside-manifest" }); continue; }
      let st;
      try { st = fs.statSync(r.to); } catch { continue; }   // 已经不在（被还原/手删）
      if (Number.isFinite(r.size) && st.size !== r.size) { mismatch = r.to; mismatchWhy = "size-mismatch"; break; }
      // F②（0.4.13）：只核 size 挡不住「同等大小掉包」—— manifest 里本来就有 sha256，之前一直没用上。
      // 缺 sha256 的行按 no-checksum 跳过（无法自证是真删「它搬进去的那一份」就不删）；
      // 对不上 → 整批 content-mismatch（不删；dryRun 也同样报出来）。
      const want = typeof r.sha256 === "string" && r.sha256.trim() ? r.sha256.trim().toUpperCase() : null;
      if (!want) { res.skipped.push({ batch: name, path: r.to, why: "no-checksum" }); shield.add(norm(r.to)); continue; }
      const got = sha256File(r.to);
      if (got !== want) { mismatch = r.to; mismatchWhy = got === null ? "unreadable" : "content-mismatch"; break; }
      listed.push({ to: norm(r.to), size: st.size, orphan: false });
    }
    if (protectedHit) { res.skipped.push({ batch: name, path: protectedHit, why: "pending-rollback" }); continue; }
    if (mismatch) { res.skipped.push({ batch: name, path: mismatch, why: mismatchWhy }); continue; }

    // ② 递归扫盘：manifest 没列的文件（**任意层**）都是孤儿。原来是只扫顶层，
    // 所以嵌套批次删完顶层后，深层的 notes.tmp 永远留着、还每轮重新打 .expired —— 死循环的根。
    const listedSet = new Set(listed.map((x) => norm(x.to)));
    const walked = walkTrashDir(dir);
    const orphans = walked.files
      .filter((x) => !listedSet.has(norm(x.path)) && !shield.has(norm(x.path)))
      .map((x) => ({ to: norm(x.path), size: x.size, orphan: true }));
    const files = [...listed, ...orphans];
    const bytes = files.reduce((s, x) => s + x.size, 0);

    // ③ 没有 manifest：没有还原信息，打标记也没用 —— 直接按孤儿批处理（空目录也删）
    if (!hasManifest) {
      if (dryRun) { res.purged.push({ batch: name, files: files.length, bytes, dryRun: true, why: "no-manifest" }); continue; }
      const cleared = purgeBatchTree(dir, files);
      if (!cleared.ok) { res.skipped.push({ batch: name, why: "partial", detail: cleared.detail, remaining: cleared.remaining }); continue; }
      for (const meta of TRASH_META) { try { fs.unlinkSync(path.join(dir, meta)); } catch {} }
      let gone = false;
      try { fs.rmdirSync(dir); gone = true; } catch {}
      if (!gone) { res.skipped.push({ batch: name, why: "partial", detail: "rmdir-failed", remaining: [dir] }); continue; }
      res.purged.push({ batch: name, files: files.length, bytes, why: "no-manifest" });
      res.files += files.length;
      res.bytes += bytes;
      logPurge(name, files.length, bytes, files.map((x) => ({ name: path.basename(x.to), size: x.size, orphan: !!x.orphan })));
      continue;
    }

    // ④ 两阶段：过期批次先打标记（.expired），下一轮 turn/end 才真删。
    // 这样「人离开很久回来第一次」只会看到「已到期、下次删」，不会一回来就丢文件。
    const expiredMark = path.join(dir, ".expired");
    if (!fs.existsSync(expiredMark)) {
      if (!dryRun) { try { fs.writeFileSync(expiredMark, new Date(nowMs).toISOString(), "utf8"); } catch {} }
      res.purged.push({ batch: name, files: 0, bytes: 0, pendingFiles: files.length, pendingBytes: bytes, expired: true, dryRun });
      continue;
    }
    if (dryRun) { res.purged.push({ batch: name, files: files.length, bytes, dryRun: true }); continue; }

    // ⑤ 真删：文件 → 空子目录 → 复核 → 元数据 → 批次目录。
    // 任何残留都不报 purged、也不动元数据（否则下一轮失去上下文，就是现在这个死循环）。
    const cleared = purgeBatchTree(dir, files);
    if (!cleared.ok) { res.skipped.push({ batch: name, why: "partial", detail: cleared.detail, remaining: cleared.remaining }); continue; }
    for (const meta of TRASH_META) { try { fs.unlinkSync(path.join(dir, meta)); } catch {} }
    let gone = false;
    try { fs.rmdirSync(dir); gone = true; } catch {}
    if (!gone) { res.skipped.push({ batch: name, why: "partial", detail: "rmdir-failed", remaining: [dir] }); continue; }
    res.purged.push({ batch: name, files: files.length, bytes });
    res.files += files.length;
    res.bytes += bytes;
    logPurge(name, files.length, bytes, files.map((x) => ({ name: path.basename(x.to), size: x.size, orphan: !!x.orphan })));
    }
  }
  return res;
}


// C10（0.4.8）：prunePlans 搬去 plans.mjs —— 它管的是 plans/，不是 _trash。
// 这个文件只负责 _trash 那一侧（搬运 / 还原 / 回收门 / 批次清单）。

// 反悔回滚（0.2.9）：某个文件被判过 G4、之后又被读过 —— 如果它已经被搬进 _trash，
// 就按文件粒度搬回原位（不动同批次里的其它文件）。目标位置已被占用时不覆盖，留给人工。
function rollbackPaths(root, paths, opts = {}) {
  const want = new Set(paths.map((p) => String(p).replace(/\\/g, "/")));
  const restored = [];
  const skipped = [];
  let aclNotRestored = false;
  for (const tr of trashRootsFor(root, opts)) {
    const trashDir = tr.dir;
    let batches = [];
    try { batches = fs.readdirSync(trashDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { continue; }
    for (const b of batches) {
      const bDir = path.join(trashDir, b);
      if (tr.external && !batchBelongsToRoot(bDir, root)) continue;
      const rows = readManifest(bDir);
      for (const r of rows) {
        if (r.result !== "moved" || !r.from || !r.to) continue;
        if (!want.has(String(r.from).replace(/\\/g, "/"))) continue;
        // 0.4.12：与 restoreBatch 同一道围栏 —— 伪造 manifest 不能把文件搬出/搬进工作区。
        if (!isInside(String(r.to), bDir) || !isInside(String(r.from), root)) {
          skipped.push({ path: r.from, why: "outside-manifest" });
          continue;
        }
        const one = restoreOne(r, opts);
        if (!one.ok) { skipped.push({ path: r.from, why: one.why }); continue; }
        restored.push({ path: r.from, batch: b, mode: one.mode });
        if (one.aclNotRestored) aclNotRestored = true;
      }
    }
  }
  return { restored, skipped, aclNotRestored };
}

export { batchTime, restoreBatch, listTrashBatches, purgeTrash, rollbackPaths };
