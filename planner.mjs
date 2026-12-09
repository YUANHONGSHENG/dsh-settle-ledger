import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { mb, norm, posix, resolveNow, stableJSON } from "./util.mjs";

// 规则版本：任何判定语义改动都改这里 —— 它参与 token hash，升版即让旧计划全部失效。
const RULES_VERSION = "0.5.0";

function buildPlan({ root, ledger, config, judge, now = Date.now(), sessionState = {} }) {
  // 时钟可注入（0.4.5）：形参名不变，进来就解析成毫秒。
  // 判定里所有「现在」都用 nowMs，所以测试把 now 钉在未来时间戳时，ageH 自然变大，
  // 48h / 168h / 30d 的边界两侧都能精确测；生产留空 = resolveNow 退回真实时间。
  const nowMs = resolveNow(now);
  const entries = ledger.read();
  // B6（0.4.8）：行身份归一。Windows 上 Foo.txt / foo.txt / FOO~1.TXT 是同一个文件，
  // 而台账记的是模型当时给的那个拼法 —— 不归一的话引用保护/冷却/G4 资格会各算一遍，
  // 最坏情况是「读过的那个拼法挡住了、没读的那个拼法照样被搬」。
  //   · realpathSync.native：解 8.3 短名，并拿回真实大小写（不用模型给的拼法当输出）；
  //   · 失败（文件不在/没权限）→ 退回 norm + 小写，至少大小写两种拼法能归一；
  //   · 记忆化只在**这一趟 buildPlan 内**生效（Map 建在函数里）：所以在同一份台账上
  //     删掉再重建同名文件，下一趟计划会重新 realpath，不会被上一趟的缓存骗成永久命中。
  // bulkDirs：按目录约定收过程件的目录（AGENTS.md 第 13 条：_work/<日期>-<任务>/ 是过程件区，
  // 交付物只写根目录或用户指定目录）。这里先算出来，主通路与 bulk 通路都要用它判断 soft 降档。
  const bulkDirs = Array.isArray(config.bulkDirs) ? config.bulkDirs.filter((d) => typeof d === "string" && d.trim()) : [];
  const bulkRoots = bulkDirs.map((d) => norm(path.join(root, d))).filter(Boolean);
  const inBulk = (p) => {
    const lp = String(p).toLowerCase();
    return bulkRoots.some((b) => lp === b.toLowerCase() || lp.startsWith(b.toLowerCase() + "/"));
  };
  // 0.5.0：会话专属临时目录（.dsh-scratch/<sessionId>/）
  const scratchDirName = typeof config.scratchDir === "string" && config.scratchDir.trim() ? config.scratchDir.trim() : "";
  const scratchBase = scratchDirName ? norm(path.join(root, scratchDirName)) : "";
  const inScratch = (p) => {
    if (!scratchBase) return false;
    const lp = String(p).toLowerCase();
    return lp.startsWith(scratchBase.toLowerCase() + "/");
  };
  const scratchSessionOf = (p) => {
    if (!inScratch(p)) return "";
    const rest = String(p).slice(scratchBase.length + 1);
    const seg = rest.split("/")[0] || "";
    return seg;
  };
  // bulk-soft（0.4.10）：bulkDirs 里「扩展名/文件名像交付物」的东西不享受永久豁免，而是降一档到 G3
  // —— 和两栖扩展名同一档：不是 48h 就搬，也不是永不动，到 g3AutoHours（168h）由机制自己走。
  // 根目录的 .md / HANDOFF.md 仍然 G1（政策只在 bulkDirs 内放宽）；_keep.txt 命中的仍是 G1（更高优先）。
  const softWhyOf = (p, verdict) => {
    if (!verdict || verdict.tier !== "G1") return null;
    if (verdict.why !== "deliverable-ext" && verdict.why !== "deliverable-name") return null;
    if (!inBulk(p)) return null;
    return "bulk-soft/doc-ext";
  };

  const rootLow = posix(root).toLowerCase().replace(/\/+$/, "");
  const underRoot = (p) => {
    const lp = String(p).toLowerCase();
    return lp === rootLow || lp.startsWith(rootLow + "/");
  };
  const BAD_REALPATH_RX = /^\/\/|[*?<>|{}\r\n]/;
  const identCache = new Map();   // 拼法 -> { ident, real, exists }
  const identOf = (p) => {
    const key = posix(p);
    const hit = identCache.get(key);
    if (hit) return hit;
    let real = key;
    let exists = null; // null = 未探测（工作区外），true/false = 已由 realpath 确认
    // 0.5.2：绝不对 UNC 路径（//...）、含非法字符的伪路径、或当前工作区外的路径调 realpathSync
    // （实测 Windows 上 5 条 LaTeX/正则伪 UNC 路径就会引发 13.5 秒 SMB 超时）。
    if (!BAD_REALPATH_RX.test(key) && underRoot(key)) {
      try { real = posix(fs.realpathSync.native(p)); exists = true; } catch { exists = false; }
    }
    const rec = { ident: real.toLowerCase(), real, exists };
    identCache.set(key, rec);
    return rec;
  };
  const writes = new Map(); // path -> 最后一条写入
  const referenced = new Set();
  const delivered = new Set();
  const closedTasks = new Set();      // 已到过任务边界（turn/end）的任务
  const interruptedTasks = new Set(); // 被中断/取消结束的 turn：产物一律先留着
  const lastSeen = new Map();         // session -> 最后一条事件时间（毫秒）
  const firstKind = new Map();        // path -> 首次出现的类型（write / read）
  const lastRead = new Map();         // path -> 最后一次被读的时间（毫秒）
  // 0.5.0：会话行为画像（用于自动区分「作业态」与「迭代态」+ 归档/置顶状态）
  const readersByFile = new Map();           // ident -> Set<sessionId>
  const writeTurnsBySession = new Map();     // sessionId -> Map<ident, Set<turn>>
  const tasksBySession = new Map();          // sessionId -> Set<task>
  const filesBySession = new Map();          // sessionId -> Set<realPath>
  const archivedAt = new Map();              // sessionId -> archivedAtMs
  const pinnedSessions = new Set(
    sessionState?.pinned instanceof Set ? sessionState.pinned
      : Array.isArray(sessionState?.pinned) ? sessionState.pinned : [],
  );

  for (const e of entries) {
    if (e.t === "write" && e.path) {
      const { ident, real, exists } = identOf(e.path);
      writes.set(ident, { ...e, realPath: real, _exists: exists });   // 同一文件的不同拼法：后一条覆盖前一条（和原来一样）
      if (!firstKind.has(ident)) firstKind.set(ident, "write");
      if (e.session) {
        if (!writeTurnsBySession.has(e.session)) writeTurnsBySession.set(e.session, new Map());
        const fm = writeTurnsBySession.get(e.session);
        if (!fm.has(ident)) fm.set(ident, new Set());
        fm.get(ident).add(Number.isFinite(e.turn) ? e.turn : 0);
        if (e.task) {
          if (!tasksBySession.has(e.session)) tasksBySession.set(e.session, new Set());
          tasksBySession.get(e.session).add(e.task);
        }
        if (!filesBySession.has(e.session)) filesBySession.set(e.session, new Set());
        filesBySession.get(e.session).add(real);
      }
    } else if (e.t === "read" && e.path) {
      const { ident } = identOf(e.path);
      referenced.add(ident);
      lastRead.set(ident, Date.parse(e.at) || 0);
      if (e.session) {
        if (!readersByFile.has(ident)) readersByFile.set(ident, new Set());
        readersByFile.get(ident).add(e.session);
      }
      // 先 read 后 write = 这是存量文件（我们没造它），永久保护；
      // 先 write 后 read = 自己造自己读，只延保一段时间，不能永久挡住清理。
      if (!firstKind.has(ident)) firstKind.set(ident, "read");
    } else if (e.t === "deliverable" && e.path) delivered.add(identOf(e.path).ident);
    else if (e.t === "turn-end" && e.task) {
      closedTasks.add(e.task);
      // reason 形状是 {kind:"completed"}；断网、Ctrl+C、用户打断会是别的 kind。
      // 只有正常完成的 turn 才算「任务收尾」，中断的产物保持 G2。
      const kind = typeof e.reason === "string" ? e.reason : e.reason?.kind;
      if (kind && kind !== "completed") interruptedTasks.add(e.task);
    } else if (e.t === "session-archived" && e.session) {
      const ms = Date.parse(e.at || "");
      archivedAt.set(e.session, Number.isFinite(ms) ? ms : nowMs);
    } else if (e.t === "session-unarchived" && e.session) {
      archivedAt.delete(e.session);
    }
    if (e.session && e.at) {
      const ms = Date.parse(e.at);
      if (Number.isFinite(ms) && ms > (lastSeen.get(e.session) ?? 0)) lastSeen.set(e.session, ms);
    }
  }
  // 合并宿主的实时归档态（避免插件重启前归档的会话漏记）
  if (sessionState?.archived instanceof Map) {
    for (const [sid, ms] of sessionState.archived) {
      if (!archivedAt.has(sid)) archivedAt.set(sid, Number.isFinite(ms) ? ms : nowMs);
    }
  }
  // 0.4.16：项目目录整棵保护。判断依据是目录里的「标记文件」，不是文件名猜语义。
  const projectMarkers = new Set((config.projectMarkers || []).map((s) => String(s).toLowerCase()));
  const projectCache = new Map();
  const isProjectDir = (d) => {
    if (projectCache.has(d)) return projectCache.get(d);
    let hit = false;
    try {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (projectMarkers.has(e.name.toLowerCase())) { hit = true; break; }
      }
    } catch {}
    projectCache.set(d, hit);
    return hit;
  };
  // 递归数文件（带缓存 + 上限短路）：用来识别「项目/产物目录」——超过 dense 阈值立刻停止遍历。
  const denseLimit = Number.isFinite(config.denseDirFiles) ? config.denseDirFiles : 30;
  const countCache = new Map();
  const dirFileCount = (d) => {
    if (countCache.has(d)) return countCache.get(d);
    let n = 0;
    const stack = [d];
    const cap = denseLimit > 0 ? denseLimit + 1 : Infinity;
    while (stack.length && n < cap) {
      const cur = stack.pop();
      let ents = [];
      try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) stack.push(path.join(cur, e.name));
        else { n++; if (n >= cap) break; }
      }
    }
    countCache.set(d, n);
    return n;
  };
  // 向上找祖先：任一层是「项目目录」或「密集目录」→ 整棵子树受保护。
  // 返回判据字符串（写进 why 方便审计），不吃保护就返回 null。
  const isProtectedTree = (file, rootDir, allowDense = true) => {
    const dense = Number.isFinite(config.denseDirFiles) ? config.denseDirFiles : 30;
    let cur = path.dirname(file);
    const stop = path.resolve(rootDir);
    for (let i = 0; i < 12; i++) {
      if (isProjectDir(cur)) return "project-dir";
      if (allowDense && dense > 0 && dirFileCount(cur) > dense) return "dense-dir";
      const parent = path.dirname(cur);
      if (parent === cur) break;
      if (!posix(parent).toLowerCase().startsWith(posix(stop).toLowerCase())) break;
      cur = parent;
    }
    return null;
  };
  const isUnderProject = (file, rootDir) => {
    let dir = path.dirname(file);
    const stop = path.resolve(rootDir);
    for (let i = 0; i < 12; i++) {
      if (isProjectDir(dir)) return true;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      if (!posix(parent).toLowerCase().startsWith(posix(stop).toLowerCase())) break;
      dir = parent;
    }
    return false;
  };
  let projectDirs = 0;
  let scratchCount = 0;

  // 0.5.0：全自动会话模式推断（archived / pinned / iterative / batch）
  const modeCache = new Map();
  const classifySession = (sid) => {
    if (!sid) return "batch";
    if (modeCache.has(sid)) return modeCache.get(sid);
    let mode = "batch";
    if (archivedAt.has(sid)) {
      mode = "archived";
    } else if (pinnedSessions.has(sid)) {
      mode = "pinned";
    } else {
      // ① 有未收尾或异常中断的 turn → 保守判迭代态
      const tasks = tasksBySession.get(sid);
      if (tasks) {
        for (const t of tasks) {
          if (interruptedTasks.has(t) || !closedTasks.has(t)) { mode = "iterative"; break; }
        }
      }
      // ② 同一文件跨多个 turn 被反复修改/覆写 → 明显在迭代打磨，防回退
      if (mode === "batch") {
        const fm = writeTurnsBySession.get(sid);
        if (fm) {
          for (const turns of fm.values()) {
            if (turns.size >= 2) { mode = "iterative"; break; }
          }
        }
      }
      // ③ 触碰了项目目录或 git 仓库内的文件 → 研发/迭代项目
      if (mode === "batch") {
        const files = filesBySession.get(sid);
        if (files) {
          for (const f of files) {
            if (inScratch(f)) continue;
            if (isProtectedTree(f, root, false)) { mode = "iterative"; break; }
            const v = judge(f, root);
            if (v && (v.why === "git-tracked" || v.why === "git-staged-not-committed")) { mode = "iterative"; break; }
          }
        }
      }
    }
    modeCache.set(sid, mode);
    return mode;
  };
  const isCrossSessionRead = (ident, ownerSid) => {
    if (firstKind.get(ident) !== "write") return true;
    const readers = readersByFile.get(ident);
    if (!readers || !readers.size) return false;
    for (const r of readers) if (r !== ownerSid) return true;
    return false;
  };
  const useSessionModes = Boolean(config.enableSessionModes);
  const batchIdleHours = Number.isFinite(config.batchIdleHours) ? config.batchIdleHours : 2;
  const archiveGraceMs = (Number.isFinite(config.archiveGraceMinutes) ? config.archiveGraceMinutes : 30) * 60000;

  const g1 = [], g2 = [], g3 = [], g4 = [];

  for (const [ident, rec] of writes) {
    // 落到 g1..g4 的 path 用**规范路径**（realpath native 的结果，保住真实大小写），
    // 不用模型给的那个拼法 —— 否则执行器会按拼法去搬，_trash 里的名字也跟着乱。
    const p = rec.realPath;
    if (rec._exists === false || BAD_REALPATH_RX.test(p)) continue;
    let st;
    try { st = fs.statSync(p); } catch { continue; }        // 已不在盘上：跳过
    if (!st.isFile()) continue;
    const isScratchFile = inScratch(p);
    const ownerSid = rec.session || (isScratchFile ? scratchSessionOf(p) : "");
    const sMode = (useSessionModes || isScratchFile) ? classifySession(ownerSid) : null;
    const verdict = judge(p, root);
    // 与 bulk 通路同一把闸：所在目录是项目目录（有 index.html / package.json / .git …）
    // → 整棵不自动搬。只有 bulk 通路有这把闸是不够的：台账里记过的文件走主通路，
    // 冷却一过照样进 G4（2026-11-18 的真实验证就抓到了这一条）。
    const treeWhy = isProtectedTree(p, root, false);   // 主通路只认 project-dir，不认 dense-dir
    if (treeWhy) { g1.push({ path: p, size: mb(st.size), why: treeWhy }); continue; }
    const softBulk = softWhyOf(p, verdict);   // 0.4.10：bulkDirs 里的交付物类 → 降 G3（见 softWhyOf）
    // 0.5.0：.dsh-scratch/<sid>/ 明确是会话过程件区，doc/deliverable 扩展名不享永久 G1（_keep.txt/敏感名/git/项目目录仍 G1）
    const scratchRelaxedDoc = isScratchFile && verdict && verdict.tier === "G1"
      && (verdict.why === "deliverable-ext" || verdict.why === "deliverable-name");
    if (verdict && verdict.tier === "G1" && !softBulk && !scratchRelaxedDoc) { g1.push({ path: p, size: mb(st.size), why: verdict.why }); continue; }
    // 判定直接给 G2 的（A2：git 索引里有、HEAD 里没有 = 加了没提交）：不搬，也不是永久豁免
    if (verdict && verdict.tier === "G2") { g2.push({ path: p, size: mb(st.size), why: verdict.why }); continue; }
    if (delivered.has(ident)) { g2.push({ path: p, size: mb(st.size), why: "deliverable-declared" }); continue; }
    // shell 记账的写入要过「有没有真被动过」的校验
    if (config.shellTools.includes(rec.tool)) {
      const at = Date.parse(rec.at || "");
      const touched = Math.max(st.mtimeMs, Number(st.ctimeMs) || 0, Number(st.atimeMs) || 0);
      if (!Number.isFinite(at) || touched + 5000 < at) {
        g2.push({ path: p, size: mb(st.size), why: "shell-no-mutation" });
        continue;
      }
    }
    const touchedMs = Math.max(st.mtimeMs, Number(st.ctimeMs) || 0, Number(st.atimeMs) || 0);
    const ageH = (nowMs - touchedMs) / 3600000;
    const archMs = ownerSid ? archivedAt.get(ownerSid) : undefined;
    const archReady = sMode === "archived" && Number.isFinite(archMs)
      && (nowMs - archMs >= archiveGraceMs) && (nowMs - touchedMs >= archiveGraceMs);
    const batchIdleMs = ownerSid ? (nowMs - (lastSeen.get(ownerSid) ?? 0)) : Infinity;
    const batchReady = sMode === "batch" && (batchIdleMs >= batchIdleHours * 3600000) && (ageH >= batchIdleHours);

    if (referenced.has(ident)) {
      // 存量文件被读过 → 永久保护；自己写的文件被读过 → 只是延保，不能永久挡住清理。
      if (firstKind.get(ident) !== "write") { g2.push({ path: p, size: mb(st.size), why: "preexisting-referenced" }); continue; }
      const rd = lastRead.get(ident) ?? 0;
      // 0.5.0：同一作业会话内部 task1→task2 流水线传递的读，在会话归档或作业空闲到期后不再挡住 7 天
      const internalPipelineExpired = (archReady || batchReady) && !isCrossSessionRead(ident, ownerSid);
      if (!internalPipelineExpired && nowMs - rd < config.readGraceHours * 3600000) {
        g2.push({ path: p, size: mb(st.size), why: "recently-read" });
        continue;
      }
    }
    // 0.5.0：归档会话走专属短窗口（默认 30 分钟），跳过任务边界/48h warming
    if (sMode === "archived") {
      if (!archReady) { g2.push({ path: p, size: mb(st.size), why: "archive-grace" }); continue; }
      if (isScratchFile) {
        g4.push({ path: p, size: mb(st.size), why: "archived-session/scratch", retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
        scratchCount++;
        continue;
      }
      if (st.size >= config.approveMinBytes) { g3.push({ path: p, size: mb(st.size), why: "big" }); continue; }
      const softReason = softBulk ?? verdict?.why ?? (st.size === 0 ? "zero-byte" : null);
      if (!softReason) {
        g4.push({ path: p, size: mb(st.size), why: `archived-session/${rec.tool}`, retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
        continue;
      }
      // 归档会话里位于工作区外的非过程扩展名仍保守走 G3（防误伤）
      g3.push({ path: p, size: mb(st.size), why: softReason, autoAfter: new Date(nowMs + Math.max(0, config.g3AutoHours - ageH) * 3600000).toISOString() });
      continue;
    }
    // 任务边界才算「已收尾」：turn/end 没记到的任务，产物一律先留着
    if (interruptedTasks.has(rec.task)) { g2.push({ path: p, size: mb(st.size), why: "interrupted-turn" }); continue; }
    if (!closedTasks.has(rec.task)) { g2.push({ path: p, size: mb(st.size), why: "task-not-closed" }); continue; }
    // 0.5.0：作业态（单向推进、无迭代修改）空闲达 batchIdleHours（默认 2h）即可结算
    if (sMode === "batch") {
      if (!batchReady) {
        g2.push({ path: p, size: mb(st.size), why: "batch-cooldown" });
        continue;
      }
      if (isScratchFile) {
        g4.push({ path: p, size: mb(st.size), why: "batch-session/scratch", retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
        scratchCount++;
        continue;
      }
      if (st.size >= config.approveMinBytes) { g3.push({ path: p, size: mb(st.size), why: "big" }); continue; }
      const softReason = softBulk ?? verdict?.why ?? (st.size === 0 ? "zero-byte" : null);
      if (!softReason) {
        g4.push({ path: p, size: mb(st.size), why: `batch-session/${rec.tool}`, retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
        continue;
      }
    }
    // 冷却：会话还活着就用长冷却（默认 6h），会话空闲了用短冷却（默认 2h）。
    // 0.2.4 之前这里是「会话活着就永久不动」——长会话里已完成 turn 的尸体永远清不掉。
    const live = (nowMs - (lastSeen.get(rec.session) ?? 0)) / 3600000 < config.sessionIdleHours;
    const cooldown = live ? config.sessionIdleHours : config.cooldownHours;
    if (ageH < cooldown) {
      g2.push({ path: p, size: mb(st.size), why: live ? "session-live-cooldown" : "in-cooldown" });
      continue;
    }
    // 2h~48h：只记事实。2h 只说明「还热」，不构成「可以无确认搬走」的理由。
    if (ageH < config.autoMoveHours) {
      const warmWhy = sMode === "pinned" ? "pinned-session" : (sMode === "iterative" ? "iterative-session" : "warming");
      g2.push({ path: p, size: mb(st.size), why: warmWhy });
      continue;
    }
    // ── G3 的出口（0.4.4）：不再要求人点名 ──────────────────────
    // 原来两栖/未知扩展进 G3 就出不来，等于「要人管」，破坏了无感。
    // 现在给它一条「延迟自动」的路：条件比 G4 更严、时间更长，
    // 满足就自动搬，不满足才留在 G3 并标出会自动处理的时刻。
    // 大文件（≥ approveMinBytes）仍然不出这条口子 —— 误搬代价太高。
    if (st.size >= config.approveMinBytes && !isScratchFile) { g3.push({ path: p, size: mb(st.size), why: "big" }); continue; }
    const softReason = isScratchFile ? null : (softBulk ?? verdict?.why ?? (st.size === 0 ? "zero-byte" : null));
    if (softReason) {
      if (ageH >= config.g3AutoHours) {
        g4.push({
          path: p, size: mb(st.size), why: `delayed-auto/${softReason}`,
          snap: { size: st.size, mtimeMs: st.mtimeMs },
        });
        continue;
      }
      g3.push({
        path: p, size: mb(st.size), why: softReason,
        autoAfter: new Date(nowMs + (config.g3AutoHours - ageH) * 3600000).toISOString(),
      });
      continue;
    }
    if (isScratchFile) scratchCount++;
    g4.push({
      path: p, size: mb(st.size),
      why: isScratchFile ? "scratch-expired" : `task-delivered/${rec.tool}`,
      ...(isScratchFile ? { retention: "short" } : {}),
      snap: { size: st.size, mtimeMs: st.mtimeMs },
    });
  }

  // ── 0.5.0：会话专属临时目录（.dsh-scratch/<sessionId>/）收口 ────
  // 捕获脚本/Python 动态生成、未出现在 tool/call 参数里的过程件；取消 32MB 死锁。
  const scratchHandled = new Set();
  if (scratchBase && fs.existsSync(scratchBase)) {
    const skipDir = new Set((config.neverDirs || []).map((d) => String(d).toLowerCase()));
    let sidDirs = [];
    try { sidDirs = fs.readdirSync(scratchBase, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.isSymbolicLink()); } catch {}
    for (const sd of sidDirs) {
      const sid = sd.name;
      const sMode = classifySession(sid);
      const sArchMs = archivedAt.get(sid);
      const sLastMs = lastSeen.get(sid) ?? 0;
      const stack = [path.join(scratchBase, sid)];
      while (stack.length) {
        const cur = stack.pop();
        let st;
        try { st = fs.lstatSync(cur); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          try {
            for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
              if (e.isSymbolicLink()) continue;
              if (e.isDirectory() && skipDir.has(e.name.toLowerCase())) continue;
              stack.push(path.join(cur, e.name));
            }
          } catch {}
          continue;
        }
        if (!st.isFile()) continue;
        const { ident, real } = identOf(cur);
        if (writes.has(ident) || scratchHandled.has(ident)) continue;
        scratchHandled.add(ident);
        const p = real;
        const verdict = judge(p, root);
        const relaxDoc = verdict && verdict.tier === "G1"
          && (verdict.why === "deliverable-ext" || verdict.why === "deliverable-name");
        if (verdict && verdict.tier === "G1" && !relaxDoc) { g1.push({ path: p, size: mb(st.size), why: verdict.why }); continue; }
        if (verdict && verdict.tier === "G2") { g2.push({ path: p, size: mb(st.size), why: verdict.why }); continue; }
        if (delivered.has(ident)) { g2.push({ path: p, size: mb(st.size), why: "deliverable-declared" }); continue; }
        if (referenced.has(ident) && isCrossSessionRead(ident, sid)) {
          if (firstKind.get(ident) !== "write") { g2.push({ path: p, size: mb(st.size), why: "preexisting-referenced" }); continue; }
          const rd = lastRead.get(ident) ?? 0;
          if (nowMs - rd < config.readGraceHours * 3600000) { g2.push({ path: p, size: mb(st.size), why: "recently-read" }); continue; }
        }
        const touchedMs = Math.max(st.mtimeMs, Number(st.ctimeMs) || 0, Number(st.atimeMs) || 0);
        const ageH = (nowMs - touchedMs) / 3600000;
        if (sMode === "archived") {
          if (!Number.isFinite(sArchMs) || nowMs - sArchMs < archiveGraceMs || nowMs - touchedMs < archiveGraceMs) {
            g2.push({ path: p, size: mb(st.size), why: "archive-grace" });
            continue;
          }
          g4.push({ path: p, size: mb(st.size), why: "archived-session/scratch", retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
          scratchCount++;
          continue;
        }
        if (sMode === "pinned" || sMode === "iterative") {
          if (ageH < config.autoMoveHours) {
            g2.push({ path: p, size: mb(st.size), why: sMode === "pinned" ? "pinned-session" : "iterative-session" });
            continue;
          }
          g4.push({ path: p, size: mb(st.size), why: "scratch-expired", retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
          scratchCount++;
          continue;
        }
        // batch 或无会话记录的孤儿 scratch 目录：空闲超过 batchIdleHours（默认 2h）自动收走
        const idleMs = sLastMs > 0 ? (nowMs - sLastMs) : Infinity;
        if (idleMs < batchIdleHours * 3600000 || ageH < batchIdleHours) {
          g2.push({ path: p, size: mb(st.size), why: "batch-cooldown" });
          continue;
        }
        g4.push({ path: p, size: mb(st.size), why: "batch-session/scratch", retention: "short", snap: { size: st.size, mtimeMs: st.mtimeMs } });
        scratchCount++;
      }
    }
  }

  // ── workdir-bulk（0.4.9）：按目录约定收过程件 ────────────────────
  // 与上面九道闸最大的不同：这里**不要求台账有记录**。_work/<日期>-<任务>/ 是 AGENTS.md 第 13 条
  // 定义的过程件区，属于「约定」而不是「猜测」；那些历史遗留文件从没被本插件记账过，
  // 否则永远进不了 G4（实测 9346 个文件一个都动不了，只能靠外部脚本）。
  // 但「不要求记账」不等于「不看证据」：仍然逐条过 judge（G1 优先）、引用保护、会话空闲、年龄。
  let workdirBulk = 0;
  if (bulkDirs.length) {
    // 会话热度用「整个 workspace 最近一条台账事件」
    let lastEventMs = 0;
    for (const ms of lastSeen.values()) if (ms > lastEventMs) lastEventMs = ms;
    const handled = new Set();
    const skipDir = new Set((config.neverDirs || []).map((d) => String(d).toLowerCase()));   // 0.4.10：按 neverDirs 剪枝，不进入
    for (const rel of bulkDirs) {
      let baseDir = norm(path.join(root, rel));
      if (!baseDir) continue;
      // 0.5.2：对 bulk 根目录做一次 realpath，后续 readdirSync 拼出的子路径天然就是真实大小写，省去数千次 realpathSync
      try { baseDir = posix(fs.realpathSync.native(baseDir)); } catch { continue; }
      if (isProjectDir(baseDir)) { g1.push({ path: posix(baseDir), size: 0, why: "project-dir" }); continue; }
      const stack = [];
      try {
        for (const e of fs.readdirSync(baseDir, { withFileTypes: true })) {
          if (e.isSymbolicLink()) continue;                       // 不跟 junction/符号链接进去
          if (e.isDirectory() && skipDir.has(e.name.toLowerCase())) continue;   // 反正 judge 也会判 G1
          stack.push(path.join(baseDir, e.name));
        }
      } catch { continue; }                                        // 目录不存在：跳过
      while (stack.length) {
        const cur = stack.pop();
        let st;
        try { st = fs.lstatSync(cur); } catch { continue; }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          // 项目目录（有 index.html / package.json …）或密集目录（> denseDirFiles）整棵剪枝不深入
          if (isProjectDir(cur)) {
            g1.push({ path: posix(cur), size: 0, why: "project-dir" });
            projectDirs++;
            continue;
          }
          if (denseLimit > 0 && dirFileCount(cur) > denseLimit) {
            g1.push({ path: posix(cur), size: 0, why: "dense-dir" });
            continue;
          }
          try {
            for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
              if (e.isSymbolicLink()) continue;
              if (e.isDirectory() && skipDir.has(e.name.toLowerCase())) continue;
              stack.push(path.join(cur, e.name));
            }
          } catch {}
          continue;
        }
        if (!st.isFile()) continue;
        const real = posix(cur);
        const ident = real.toLowerCase();
        if (writes.has(ident) || handled.has(ident)) continue;   // 台账里有的已由九道闸判过；同一文件只算一次
        handled.add(ident);
        const p = real;
        // a/b/c：judge 说了算（G1 永久豁免 / G2 加了没提交），bulk 不越权
        const verdict = judge(p, root);
        const treeWhy = isProtectedTree(p, root);
        if (treeWhy) { g1.push({ path: p, size: mb(st.size), why: treeWhy }); continue; }
        const softBulk = softWhyOf(p, verdict);   // 0.4.10：_work/** 里的 .md 降到 G3，不是永久豁免
        if (verdict && verdict.tier === "G1" && !softBulk) { g1.push({ path: p, size: mb(st.size), why: verdict.why }); continue; }
        if (verdict && verdict.tier === "G2") { g2.push({ path: p, size: mb(st.size), why: verdict.why }); continue; }
        // f：台账里出现过 read 就按老规则保守处理 —— 见过面就算「有人在用」
        if (referenced.has(ident)) {
          if (firstKind.get(ident) !== "write") { g2.push({ path: p, size: mb(st.size), why: "preexisting-referenced" }); continue; }
          const rd = lastRead.get(ident) ?? 0;
          if (nowMs - rd < config.readGraceHours * 3600000) { g2.push({ path: p, size: mb(st.size), why: "recently-read" }); continue; }
        }
        // e+d：会话热度只决定「用哪个冷却」，与九道闸完全同语义（why 也一致）。
        // 为什么不做成硬挡：turn/end 是先往台账追加 turn-end 事件、再算计划 —— 硬挡的话
        // workspace 在每一趟 turn/end 里都算「刚活跃」，这条通路在生产里一个文件都搬不走
        // （实测：硬挡版本对真实 workspace 出 G4=0）。所以活跃时用长冷却 sessionIdleHours（6h），
        // 空闲时用短冷却 cooldownHours（2h）；防误搬真正靠的是「48h 年龄 + 引用保护 + judge」。
        // 年龄口径照旧：max(mtime, ctime, atime)，ctime 挡「刚复制进来的老 mtime」。
        // 0.4.15：bulk 的年龄门槛与主通路分开（bulkAgeHours，默认 48 = 与 autoMoveHours 相同）。
        // `_work` 是声明过的过程件区（AGENTS.md 第 13 条），运行配置可单独调低（本机 24h）；
        // 防误搬仍然靠「会话空闲闸 + 引用保护 + judge(G1)」，年龄不是唯一防线。
        const ageH = (nowMs - Math.max(st.mtimeMs, Number(st.ctimeMs) || 0, Number(st.atimeMs) || 0)) / 3600000;
        const bulkAge = Number.isFinite(config.bulkAgeHours) ? config.bulkAgeHours : config.autoMoveHours;
        const live = (nowMs - lastEventMs) / 3600000 < config.sessionIdleHours;
        const cooldown = live ? config.sessionIdleHours : config.cooldownHours;
        if (ageH < cooldown) { g2.push({ path: p, size: mb(st.size), why: live ? "session-live-cooldown" : "in-cooldown" }); continue; }
        if (ageH < bulkAge) { g2.push({ path: p, size: mb(st.size), why: "warming" }); continue; }
        // 大文件 / 两栖扩展名 / 未知扩展名 / 0 字节：和主通路一样走 G3，不在这里开口子
        if (st.size >= config.approveMinBytes) { g3.push({ path: p, size: mb(st.size), why: "big" }); continue; }
        const soft = softBulk ?? verdict?.why ?? (st.size === 0 ? "zero-byte" : null);
        if (soft) {
          if (ageH >= config.g3AutoHours) {
            g4.push({ path: p, size: mb(st.size), why: `delayed-auto/${soft}`, snap: { size: st.size, mtimeMs: st.mtimeMs } });
            continue;
          }
          g3.push({
            path: p, size: mb(st.size), why: soft,
            autoAfter: new Date(nowMs + (config.g3AutoHours - ageH) * 3600000).toISOString(),
          });
          continue;
        }
        g4.push({ path: p, size: mb(st.size), why: "workdir-bulk", snap: { size: st.size, mtimeMs: st.mtimeMs } });
        workdirBulk++;
      }
    }
  }

  const sortByPath = (a, b) => (a.path < b.path ? -1 : 1);
  for (const g of [g1, g2, g3, g4]) g.sort(sortByPath);

  const policy = {
    dryRun: config.dryRun, cooldownHours: config.cooldownHours,
    sessionIdleHours: config.sessionIdleHours, readGraceHours: config.readGraceHours,
    autoMoveHours: config.autoMoveHours, g3AutoHours: config.g3AutoHours,
    bulkDirs: [...bulkDirs].sort(),
    scratchDir: scratchDirName,
    enableSessionModes: useSessionModes,
    batchIdleHours,
    archiveGraceMinutes: Number.isFinite(config.archiveGraceMinutes) ? config.archiveGraceMinutes : 30,
    trashRetentionDays: config.trashRetentionDays,
    approveMinBytes: config.approveMinBytes,
    disposableExtensions: [...config.disposableExtensions].sort(),
    deliverableExtensions: [...config.deliverableExtensions].sort(),
    neverDirs: [...config.neverDirs].sort(), sensitive: [...config.sensitive].sort(),
  };
  const bucket = Math.floor(nowMs / 300000);
  const token = createHash("sha256")
    .update(stableJSON({ v: RULES_VERSION, root: posix(root), bucket, policy, g4: g4.map((x) => x.path) }))
    .digest("hex").slice(0, 16);

  const sessionModes = Object.fromEntries(modeCache.entries());
  // 计划时间跟注入时钟走（和 autoAfter 一致），否则测试里 at 会和判定的时间基准对不上
  return {
    at: new Date(nowMs).toISOString(), root: posix(root), token, bucket,
    g1, g2, g3, g4, workdirBulk, projectDirs, scratchCount, sessionModes,
  };
}

export { buildPlan };
