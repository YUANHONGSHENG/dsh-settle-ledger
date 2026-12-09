import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { posix } from "./util.mjs";
import { placeholderAttrs } from "./attrs.mjs";

// ── 判定 ────────────────────────────────────────────────────
// attrOf(path) 是注入的同步读接口（读 attrs-cache.json 的内存副本）：命中云占位桩就 G1。
// 探针真身不在这里 —— spawn pwsh 太贵，只在落地那一刻探（见 settle-core 的 runSettle）。
function makeJudge(config, { attrOf } = {}) {
  const sens = config.sensitive.map((s) => new RegExp(s, "i"));
  const neverDirs = config.neverDirs.map((d) => d.toLowerCase());
  let gitCache = null;

  // A2（0.4.6）：G1 的 git 豁免只认 **HEAD 已提交**。
  // 原来用 ls-files（= 索引），一次误 `git add` 就把构建产物变成 G1 永久豁免 ——
  // 索引表达的是「打算提交」，不是「已提交」，跟「人在主动用它」不是一回事。
  //   · ls-tree -r HEAD → 已提交 → 才算永久豁免（G1:git-tracked）
  //   · ls-files        → 在索引里但 HEAD 没有（加了没提交）→ G2:git-staged-not-committed
  //                      不搬（人正在加它），但不是豁免；git reset 后自然回到常规判定。
  // 两个集合共用一个 60s 缓存条目，避免每次 judge 都 spawn 两次。
  // git 失败（不是仓库 / 没有 HEAD / 没装 git）一律静默退回空集 —— 谁都不豁免。
  const gitSets = (root) => {
    if (gitCache && gitCache.root === root && Date.now() - gitCache.at < 60000) return gitCache;
    const readZ = (args) => {
      const out = new Set();
      try {
        const raw = execFileSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 4000, stdio: ["ignore", "pipe", "ignore"] });
        for (const p of raw.split("\0")) if (p) out.add(posix(p).toLowerCase());
      } catch {}
      return out;
    };
    gitCache = {
      root,
      at: Date.now(),
      // HEAD 不存在（新仓库/没提交过）时这条会失败 → tracked 为空 → 谁都不豁免
      tracked: readZ(["ls-tree", "-r", "--name-only", "-z", "HEAD"]),
      staged: readZ(["ls-files", "-z"]),
    };
    return gitCache;
  };

  // 0.4.9：_keep.txt 按 root 缓存 60s。目录级通路（workdir-bulk）会 judge 上千个文件，
  // 原来每个文件都 readFileSync 一次 —— 纯浪费。60s 与 git 缓存同一个口径：改 _keep.txt
  // 最多 60s 后生效（保护类配置偏保守，宁可多留一会儿）。
  let keepCache = null;
  const keepGlobs = (root) => {
    if (keepCache && keepCache.root === root && Date.now() - keepCache.at < 60000) return keepCache.globs;
    const globs = readKeepGlobs(root);
    keepCache = { root, at: Date.now(), globs };
    return globs;
  };
  const readKeepGlobs = (root) => {
    try {
      return fs.readFileSync(path.join(root, "_keep.txt"), "utf8")
        .split("\n").map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"));
    } catch { return []; }
  };
  // 0.4.16：_keep.txt 支持目录级 glob —— 含 `/` 的模式匹配「相对 workspace 根的路径」，
  // 否则仍匹配文件名（老行为不变）。这样用户能写 `_work/**` 一次保住整个过程件区，
  // 不必逐扩展名去猜。（起因：2026-11-18 把 _work/<项目> 整棵搬走，用户没有任何手写豁免手段。）
  // glob → RegExp：`**` 跨目录，`*` 单层，`?` 单字符。路径模式用相对 workspace 根的路径匹配。
  const globToRe = (g) => {
    const p = g.replace(/\\/g, "/");
    const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const body = p.split("**")
      .map((seg) => esc(seg).replace(/\\\*/g, "[^/]*").replace(/\\\?/g, "."))
      .join(".*");
    return new RegExp("^" + body + "$", "i");
  };
  const globHitPath = (relPath, base, globs) => globs.some((g) => {
    const isPathPattern = /[\\/]/.test(g);
    const target = isPathPattern ? relPath : base;
    if (!target) return false;
    try { return globToRe(g).test(target); } catch { return false; }
  });
  const globHit = (name, globs) => globs.some((g) => {
    const re = new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$", "i");
    return re.test(name);
  });

  return function judge(absPath, root) {
    const p = posix(absPath);
    const rel = p.toLowerCase().startsWith(posix(root).toLowerCase()) ? p.slice(posix(root).length).replace(/^\/+/, "") : null;
    const base = path.basename(p);
    const ext = path.extname(base).toLowerCase();
    const parts = (rel ?? p).split("/").map((s) => s.toLowerCase());

    const scratchRoot = typeof config.scratchDir === "string" && config.scratchDir.trim()
      ? config.scratchDir.trim().replace(/^\/+|\/+$/g, "").toLowerCase()
      : "";
    if (rel === null) return { tier: "G1", why: "outside-workspace" };
    if (parts.some((s) => neverDirs.includes(s))) return { tier: "G1", why: "never-dir" };
    if (parts.slice(0, -1).some((s, idx) => s.startsWith(".") && !(idx === 0 && scratchRoot && s === scratchRoot))) {
      return { tier: "G1", why: "hidden-dir" };
    }
    if (sens.some((re) => re.test(base))) return { tier: "G1", why: "sensitive-name" };
    // 0.4.10：_keep.txt 提到交付物判定**之前**。它是用户显式点名要保住的东西，
    // 应该能覆盖「交付物扩展名/名字」这个默认判定 —— 两者都是 G1，档位不变，
    // 只是 why 更准确（而且这才让「keep 优先于 bulk-soft」这句话成立）。
    if (globHitPath(rel, base, keepGlobs(root))) return { tier: "G1", why: "keep-glob" };
    if (config.deliverableNames.includes(base)) return { tier: "G1", why: "deliverable-name" };
    if (config.deliverableExtensions.includes(ext)) return { tier: "G1", why: "deliverable-ext" };
    const git = gitSets(root);
    if (git.tracked.has(rel.toLowerCase())) return { tier: "G1", why: "git-tracked" };
    // A4（0.4.7）：云占位桩（ReparsePoint / Offline / RecallOn*）内容根本不在本地，
    // 搬走等于搬一个空壳，而且可能触发云盘把内容拉回来 —— 一律 G1，永久豁免。
    // 这里只读缓存（同步、纯内存），绝不 spawn。
    const attrs = typeof attrOf === "function" ? attrOf(p) : null;
    if (attrs && placeholderAttrs(attrs)) return { tier: "G1", why: "cloud-placeholder" };
    if (git.staged.has(rel.toLowerCase())) return { tier: "G2", why: "git-staged-not-committed" };
    // 备份件（*.bak.20261112-193021）扩展名是 .20261112-193021，靠扩展名认不出来；
    // 这类命名本身就是过程件的强信号，明确放行为可弃，免得堆在 G3 里没人点。
    if (/\.bak[._-]\d{8}/i.test(base)) return null;
    // 两栖扩展名：默认当"语义不明"进 G3（要人点名），只有文件名明显是过程件才放行
    if (config.ambiguousExtensions.includes(ext) && !globHit(base, config.processNamePatterns)) {
      return { tier: "G3", why: "ambiguous-ext" };
    }
    if (!config.disposableExtensions.includes(ext) && !config.ambiguousExtensions.includes(ext)) {
      return { tier: "G3", why: "unknown-ext" };
    }
    return null; // 交给 G2/G4 的事实时序判定
  };
}

export { makeJudge };
