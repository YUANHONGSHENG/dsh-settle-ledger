// settle-ledger 0.2.3 — 任务边界驱动的 workspace 残留结算（DSH 插件）
//
// 设计取舍（本机实测 + 两个既有实现的合并）：
//   台账（本文独有）：谁在哪个 turn 写了什么、谁读过什么、任务何时交付。
//   分级（借 workspace-hygiene 的 G1–G4 + workspace-sweeper 的 L0–L4）：
//     G1 never    敏感文件名 / 凭据 / 交付物 / .git|node_modules|隐藏目录 / 工作区外 / git tracked / _keep.txt
//     G2 keep     被后续任务读过、或产生它的任务还没交付 → 不动，只记事实
//     G3 approve  够格但有风险（≥32 MiB、扩展名语义不明）→ 只列，要显式 token 才动
//     G4 auto     由已交付任务产生 + 从未被引用 + 非敏感 + 超冷却期 + 可弃扩展名 → 交给 dsh-settle.ps1 -Only -Apply
//   plan token（借 hygiene 的 policyFingerprint）：判定 + 策略一起 hash，5 分钟一个时间桶，
//     防止「看过计划 → 状态已变 → 点确认」把错的名单执行掉。
//   执行（借 ps1）：只移动，_trash/<时间戳>/ + manifest.json(SHA-256)，可整批搬回。
//   本插件自己不删任何东西；restore 只搬回，不覆盖已存在的同名文件。
//
// 事件面（本机实测，不是 BRIEF 里那套 claudeCodeMods 命名）：
//   session/created(session)
//   session/event(session, event) → event.type 'tool/call' {turn,step,callId,name,arguments}
//                                              'turn/end'  {turn,reason}
// 任何路径抛错都静默吞掉：插件坏了不能把会话带下水。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { silent, mkdirp, posix, norm, mb, nowIso, resolveNow, sessionOf } from "./util.mjs";
import { makeJudge } from "./judge.mjs";
import { buildPlan } from "./planner.mjs";
import { batchTime, purgeTrash, rollbackPaths, restoreBatch, listTrashBatches } from "./store.mjs";
import { Ledger, makeTokenStore } from "./ledger.mjs";
import { writePlan, prunePlans } from "./plans.mjs";
import { makeStats } from "./stats.mjs";
import { makeAttrCache, probeAttributes } from "./attrs.mjs";
import { runSettle } from "./settle-core.mjs";

export const name = "settle-ledger";
export const inject = ["tools"];

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");

const DEFAULTS = {
  enabled: true,
  // true = 只出计划。上线第一天建议 true，看一周计划再改 false。
  dryRun: true,
  // turn/end 时自动执行 G4（不需要人点头）。false 时只出计划。
  autoApply: true,
  cooldownHours: 2,
  // 会话空闲多少小时之后，冷却从「活跃冷却」切到「空闲冷却」。
  // 0.2.5：它不再是硬闸（0.2.4 里会话活着就永久不清，长会话里已完成 turn 的尸体永远清不掉），
  // 只决定冷却用哪个时长：会话活着 → 长冷却（给断网重连留窗口）；空闲 → 短冷却。
  sessionIdleHours: 6,
  // 自己写的文件又被读过之后，至少再等这么久才动（存量文件被读是永久保护，不走这条）。
  // 自己写又被读过之后的延保。必须 ≥ autoMoveHours（否则读过也挡不住到期自动搬）——取二者较大值。
  readGraceHours: 168,
  // 冷却分两段（0.2.7，来源：BuildKit 默认 GC「可再生成 48h 未用才清」、systemd /tmp 10d / /var/tmp 30d）：
  //   age < cooldownHours（2h / 活跃会话 6h）→ 太热，不动
  //   cooldown ≤ age < autoMoveHours（48h）→ 只记事实（warming），不自动搬
  //   age ≥ autoMoveHours → 才有资格进 G4
  autoMoveHours: 48,
  // G3 的自动出口（0.4.4）：两栖扩展名 / 未知扩展名 / 0 字节文件，
  // 过了这个时长（默认 7 天）且仍未被读、未声明交付，就自动搬走，不再等人点名 ——
  // 这样 G3 不会变成「永远要人管」的死角，同时比 G4 的 48h 多出 5 天观察期。
  g3AutoHours: 168,
  // 回收门（0.3.0）：_trash 里超过这么多天的批次**真删**。
  // 真删是唯一不可逆的动作，所以逐批核 manifest、逐文件核大小；对不上就整批跳过。
  trashRetentionDays: 30,
  // 0.5.0：来源明确的临时目录/归档批次保留期（天）。默认 7 天后台静默真删。
  scratchRetentionDays: 7,
  // 0.5.0：回收暂存区位置。null = 沿用 <workspace>/_trash；"external" = <stateDir>/trash（移出工作区，肉眼彻底干净）。
  trashDir: null,
  autoPurge: true,
  // 0.5.0：启用会话模式自动区分（作业态 2h 缓冲 vs 迭代态长保护 + 主动归档 30 分钟缓冲）。
  enableSessionModes: false,
  batchIdleHours: 2,
  archiveGraceMinutes: 30,
  // 0.5.0：会话专属临时目录（相对 workspace 根），配合 systemPrompt 引导过程件从源头收口。
  scratchDir: ".dsh-scratch",
  injectScratchPrompt: false,
  // 0.5.0：静音模式。true 时常态下不向 systemPrompt 注入「待结算 N 项/刚搬走 N 项」，仅在反悔回滚或契约异常时告警。
  quietNote: false,
  // 0.5.0：后台空闲巡检间隔（分钟）。0 = 关闭；生产建议 15（unref 定时器，不阻塞退出）。
  sweepIntervalMinutes: 0,
  approveMinBytes: 32 * 1024 * 1024,
  stateDir: path.join(DSH_HOME, "settle"),
  // 语义两栖的扩展名：既可能是交付物（图表、报告），也可能是过程件（截图、导出）。
  // 光看扩展名判断不了，所以默认只进 G3 等点名；只有文件名命中了「明显是过程件」的模式才放行 G4。
  // 0.4.16：代码/页面类扩展名从「可弃」移到这里。它们既可能是探路脚本（probe-x.mjs），
  // 也可能是项目源码（demo/js/game.js）—— 光看扩展名分不出，和 png 同一类问题。
  ambiguousExtensions: [".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg",
    ".js", ".mjs", ".cjs", ".ts", ".py", ".ps1", ".bat", ".cmd", ".sh", ".vbs", ".html", ".css"],
  // 项目标记：目录里出现任意一个，就认为这是「正在做的项目」，整棵目录不自动搬。
  // 起因：2026-11-18 把 `_work/2026-11-18-desktop-pack`（701 文件 / 99 MB）当过程件搬走了。
  // 目录结构信号：递归文件数超过这个值就当「项目/产物目录」，整棵不自动搬。
  // 起因：desktop-pack（701 文件）没有 package.json/index.html，marker 认不出来。
  denseDirFiles: 30,
  projectMarkers: ["index.html", "package.json", "pyproject.toml", "Cargo.toml", "go.mod",
    "Makefile", "tsconfig.json", "vite.config.js", "vite.config.ts"],
  processNamePatterns: ["shot*", "screenshot*", "before*", "after*", "crop*", "zoom*", "dump*", "probe*", "tmp*", "step*", "scan*"],
  deliverableExtensions: [".md", ".docx", ".doc", ".pdf", ".pptx", ".ppt", ".xlsx", ".xls", ".csv", ".odt"],
  deliverableNames: ["HANDOFF.md", "MANIFEST.md", "README.md", "AGENTS.md"],
  // 可弃扩展名：**只允许一份**（2026-11-13 删掉了重复声明 —— 同一对象字面量里写两次，
  // 前者是死代码，改它一点效果都没有，属于"看着改了其实没改"的同一类问题）。
  // png/jpg/… 也在这个列表里，但 judge 先判 ambiguousExtensions，所以它们仍走 G3，
  // 只有文件名命中 processNamePatterns（shot*/tmp*/probe*…）才放行 G4。顺序依赖写在这里，别调。
  disposableExtensions: [
    ".tmp", ".temp", ".partial", ".log", ".bak", ".dump", ".out", ".err",
    ".txt", ".json",
  ],
  neverDirs: [".git", ".hg", ".svn", "node_modules", ".venv", "venv", "__pycache__", "_trash", ".dsh"],
  sensitive: [
    "\\.env", "\\.pem$", "\\.key$", "\\.pfx$", "id_rsa", "id_ed25519",
    "token", "secret", "credential", "password", "cookie",
  ],
  readTools: ["read", "grep", "glob", "read_image", "modlens_read_image", "present"],
  writeTools: ["write", "edit"],
  // 0.2.3：过程件多数是 shell 里造出来的。命令里的路径按「写命令 → write，否则 read」记账，
  // 且 shell 记账的 write 还要过 mtime 校验（见 buildPlan），防止 echo 里的字面路径被当成写入。
  shellTools: ["pwsh", "bash"],
  // 开场自检进不进上下文（BRIEF 第 6 条）。false 时只落 last-check.txt。
  injectNote: true,
  noteContextName: "settle:ledger-pending",
  // 0.4.9：按目录约定收过程件的目录（相对 workspace 根）。这是「约定」不是「猜测」——
  // AGENTS.md 第 13 条把 _work/<日期>-<任务>/ 定义为过程件区，写进约定的目录里的东西
  // 本来就只用于本次任务。空数组 [] 关闭这条通路（只走台账驱动的九道闸）。
  // 注意：即使命中，也仍然要过 judge（G1）、引用保护、会话空闲、48h 年龄 —— 不是无条件搬。
  // 0.4.10：这底下的 .md / HANDOFF.md 之类「像交付物」的，不再享受 G1 永久豁免，
  // 而是降一档 G3（why: bulk-soft/doc-ext，168h 后由机制自己走）；_keep.txt 命中仍是 G1。
  bulkDirs: ["_work"],
  // 0.4.15：bulk 通路自己的年龄门槛（小时）。默认 48 = 与 autoMoveHours 一致。
  // `_work` 是声明过的过程件区，运行配置可单独调低 —— 本机 cordis.patch.yml 里是 24：
  // 普通垃圾 24h 就走，但会话空闲闸（6h）、引用保护、judge(G1)、.md→168h 都还在，
  // 所以这不是"更快地误杀"，只是"垃圾少躺一天"。主通路（台账驱动的九道闸）仍 48h。
  bulkAgeHours: 48,
  // A4（0.4.7）：云占位桩（OneDrive/Dropbox 的 ReparsePoint/Offline）内容不在本地，不该搬。
  // 探针要 spawn 一次 pwsh（实测 358ms，批量 30 个 834ms），所以只在**落地那一刻**跑，
  // 不进「每次出计划」；结果写 attrs-cache.json，judge 下次直接判 G1。
  detectCloudStubs: true,
  maxAttrProbe: 20,
  // 测试用可注入时钟（number(ms) / Date / ISO 字符串 / 函数；解析见 util.resolveNow）。
  // 生产留空 = 真实时间。故意不做成工具参数：模型可设的时钟能让「文件够老」可被伪造。
  now: null,
};

// shell 命令里出现这些就算写：重定向或写文件类 cmdlet/工具。
const SHELL_WRITE_RX = /(?:^|[^0-9&<])>>?\s*[^\s&|]|\b(?:New-Item|Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|Rename-Item|Expand-Archive|Compress-Archive|tee|touch|dd)\b/i;

// C9（0.4.8）：台账（Ledger）和 token 一次性门都搬到 ledger.mjs 了。

// 命令文本里的路径 token。
// 0.2.2 用 /["']([^"']{3,260})["']/ 成对抓引号 —— 遇到 'x' > "path" 这种
// 短单引号串会先吃掉下一个双引号，把真路径漏掉（实测）。0.2.3 改成先按引号拆段，
// 每段再按空白/管道/重定向拆 token：带盘符的段整段保留（路径里有空格也不烂）。
// 0.5.2：拒绝以 // 或 \\ 开头的伪 UNC/正则/LaTeX token 及含通配符/大括号的噪音，
// 防止写入台账后在 Windows 上触发每次 2.7 秒的 SMB 网络超时。
const INVALID_PATH_TOKEN_RX = /[*?<>|{}\r\n\t]|^(?:\/\/|\\\\)/;
function pathTokensInCommand(command) {
  const out = new Set();
  for (const seg of String(command).split(/["']/)) {
    const s = seg.trim();
    if (!s || INVALID_PATH_TOKEN_RX.test(s)) continue;
    const absolute = /^(?:[A-Za-z]:[\\/]|\/(?!\/)|\.{1,2}[\\/])/.test(s) && /[\\/]/.test(s);
    const cands = absolute ? [s] : s.split(/[\s|;&<>()]+/);
    for (const raw of cands) {
      const t = raw.trim().replace(/^[(\[{]+/, "").replace(/[)\]}.,;:]+$/, "");
      if (t.length < 3 || t.startsWith("-") || /^[a-z]+:\/\//i.test(t)) continue;
      if (INVALID_PATH_TOKEN_RX.test(t) || t.includes("$")) continue;
      if (/[\\/]/.test(t) || /\.[A-Za-z0-9]{1,8}$/.test(t)) out.add(t);
    }
  }
  return [...out];
}

function pathsFromArguments(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let args;
  try { args = JSON.parse(raw); } catch { return []; }
  if (!args || typeof args !== "object") return [];
  const out = new Set();
  for (const key of ["path", "file_path", "filePath", "target", "destination"]) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  }
  for (const key of ["paths", "files", "targets"]) {
    const v = args[key];
    if (Array.isArray(v)) for (const s of v) if (typeof s === "string" && s.trim()) out.add(s.trim());
  }
  // shell 命令里带的路径
  for (const key of ["command", "cmd"]) {
    const cmd = args[key];
    if (typeof cmd !== "string") continue;
    for (const t of pathTokensInCommand(cmd)) out.add(t);
  }
  return [...out];
}

// shell 命令是写还是读：只看命令文本，不看文件名。
function shellIsWrite(rawArguments) {
  try {
    const args = typeof rawArguments === "string" ? JSON.parse(rawArguments) : rawArguments;
    const cmd = String(args?.command ?? args?.cmd ?? "");
    return SHELL_WRITE_RX.test(cmd);
  } catch {
    return false;
  }
}

// ── 并发锁：同一 workspace 同时只跑一次执行 ──────────────────
function withLock(stateDir, fn) {
  const lock = path.join(stateDir, "apply.lock");
  try {
    const st = fs.statSync(lock);
    if (Date.now() - st.mtimeMs < 10 * 60000) return Promise.resolve({ ok: false, error: "another apply is running" });
  } catch {}
  try { fs.writeFileSync(lock, `${process.pid} ${nowIso()}`, "utf8"); } catch {}
  const release = () => { try { fs.unlinkSync(lock); } catch {} };
  let result;
  try {
    result = fn();
  } catch (e) {
    release();
    return Promise.resolve({ ok: false, error: e.message });
  }
  if (result && typeof result.then === "function") return result.finally(release);
  release();
  return Promise.resolve(result);
}

// ── 插件本体 ────────────────────────────────────────────────
export function apply(ctx, configInput) {
  const config = { ...DEFAULTS, ...(configInput || {}) };
  if (!config.enabled) return;
  // 每次现取一次：now 是函数时（动态时钟）也能拿到当前值；解析规则全在 resolveNow 里。
  const clock = () => resolveNow(config.now);
  const clockIso = () => new Date(clock()).toISOString();

  const stateDir = mkdirp(config.stateDir);
  const plansDir = mkdirp(path.join(stateDir, "plans"));
  const ledger = new Ledger(stateDir);
  // A4：属性缓存 + 探针（探针只在这里构造，settle-core 只收函数，保持它「不 spawn」）
  const attrCache = makeAttrCache(stateDir);
  // attrProbeOverride 只给测试用（注入假探针，不依赖本机真有 OneDrive 占位桩）；
  // 生产不配置 = 真探针。无论真假，命中结果都进同一份缓存，judge 下次直接判 G1。
  const attrProbe = (paths) => {
    const map = typeof config.attrProbeOverride === "function"
      ? config.attrProbeOverride(paths)
      : probeAttributes(paths, { timeoutMs: 4000 });
    if (map) attrCache.remember(paths, map);
    return map;
  };
  const judge = makeJudge(config, { attrOf: (p) => attrCache.attrsOf(p) });
  // runSettle 拿到的 config 多一个 attrProbe（落地那一刻的占位桩探测）
  const settleConfig = { ...config, attrProbe };
  const stats = makeStats(stateDir, ledger);

  // C9（0.4.8）：token 一次性门在 ledger.mjs（makeTokenStore）里，这里只用它的两个方法。
  const tokenStore = makeTokenStore(stateDir, { max: 50, ledger });
  let contractWarned = false;  // 事件契约告警只在每个进程报一次
  // E（0.4.13）：事件契约坏掉的会话。宿主字段形状一变（event.data 里 name/turn 取不到），
  // 记账会静默全空，而 _work 的 bulk 通路**不看台账** —— 引用保护和交付登记同时失效时它照样搬
  // 48h 老文件，这就是"盲眼自动搬"。所以：契约一坏，本会话的自动写路径全关。
  // 注意是 per-session：别的会话照常；人工读工具（settle_plan/apply/status/audit…）也照常可用。
  const brokenSessions = new Set();
  const brokenWarned = new Set();
  const roots = new Map();     // sessionId -> workspace root
  const lastPlan = new Map();  // root -> plan
  const notes = new Map();     // root -> 开场自检那一行（当前 root 才有值）
  // 0.5.0：实时归档与置顶会话状态（来自 DSH workspaceRegistry + domain/changed）
  const liveArchived = new Map(); // sessionId -> archivedAtMs
  let livePinned = new Set();
  const trashOpts = () => ({ trashDir: config.trashDir || null, stateDir });

  // 订阅 DSH workspaceRegistry（可选依赖，测试或无该服务的 profile 静默跳过）
  let registryMounted = false;
  const syncWorkspaceState = (archivedIds, pinnedIds, recordDiff) => {
    const nextArch = new Set((archivedIds || []).map(String));
    const ts = clock();
    const iso = new Date(ts).toISOString();
    for (const id of nextArch) {
      if (!liveArchived.has(id)) {
        liveArchived.set(id, ts);
        if (recordDiff) ledger.append({ t: "session-archived", session: id, at: iso });
      }
    }
    for (const id of [...liveArchived.keys()]) {
      if (!nextArch.has(id)) {
        liveArchived.delete(id);
        if (recordDiff) ledger.append({ t: "session-unarchived", session: id, at: iso });
      }
    }
    if (Array.isArray(pinnedIds)) livePinned = new Set(pinnedIds.map(String));
  };
  const mountWorkspaceRegistry = silent((scope) => {
    const reg = scope?.workspaceRegistry;
    if (registryMounted || !reg) return;
    registryMounted = true;
    syncWorkspaceState(reg.archivedSessionIds, reg.pinnedSessionIds, false);
    const handler = silent((change) => {
      if (!change || change.domain !== "workspace" || change.table !== "" || change.operation !== "put") return;
      const val = change.value;
      if (!val || typeof val !== "object") return;
      if (Array.isArray(val.archivedSessionIds) || Array.isArray(val.pinnedSessionIds)) {
        syncWorkspaceState(
          Array.isArray(val.archivedSessionIds) ? val.archivedSessionIds : [...liveArchived.keys()],
          Array.isArray(val.pinnedSessionIds) ? val.pinnedSessionIds : [...livePinned],
          true,
        );
      }
    });
    if (typeof scope.on === "function") scope.on("domain/changed", handler);
    else if (typeof ctx.on === "function") ctx.on("domain/changed", handler);
  });
  try {
    if (typeof ctx.inject === "function") ctx.inject(["workspaceRegistry"], (scope) => mountWorkspaceRegistry(scope));
    else mountWorkspaceRegistry(ctx);
  } catch {}

  const rootFor = (session) => {
    const id = String(session?.id ?? "");
    if (roots.has(id)) return roots.get(id);
    const pick = () => {
      const cands = [];
      try { cands.push(session?.header?.cwd); } catch {}
      try { cands.push(session?.meta?.cwd); } catch {}
      try { cands.push(session?.cwd); } catch {}
      // 官方 owner：workingDirectory.get(session) 不碰磁盘就有了
      try { cands.push(ctx.get?.("workingDirectory")?.get?.(session)); } catch {}
      cands.push(process.cwd());
      for (const c of cands) if (typeof c === "string" && c.trim()) return norm(c);
      return norm(process.cwd());
    };
    const r = pick();
    roots.set(id, r);
    return r;
  };

  const planFor = (root) => buildPlan({
    root, ledger, config, judge, now: clock(),
    sessionState: { archived: liveArchived, pinned: livePinned },
  });

  // 回收门的自动执行：只在 turn/end 或后台巡检顺带跑一次，量很小（只处理过期批次），失败静默。
  // 顺序很重要：回滚优先于真删 —— protect 里是还没搬回的反悔路径，含这些文件的批次整批跳过。
  let lastCompactMs = 0;
  const purgeIfDue = (root, protectPaths = []) => {
    if (!config.autoPurge) return;
    try {
      const protect = new Set(protectPaths.map((p) => String(p).replace(/\\/g, "/")));
      const nowMs = clock();
      const res = purgeTrash({
        root, stateDir, trashDir: config.trashDir || null,
        retentionDays: config.trashRetentionDays, dryRun: config.dryRun, protect, now: nowMs,
      });
      if (res.files > 0) {
        ledger.append({ t: "purge", root: posix(root), at: nowIso(), batches: res.purged.filter((x) => !x.expired).length, files: res.files, bytes: res.bytes, dryRun: !!config.dryRun });
      }
      // 计划文件跟着同一个保留期轮转，不然 plans/ 会一年堆几万份
      prunePlans(plansDir, config.trashRetentionDays, nowMs);
      // 0.5.2：台账自动安全压缩（每 6 小时最多跑一次，保留所有在盘文件、交付物和保留期内记录）
      if (!config.dryRun && nowMs - lastCompactMs >= 6 * 3600000) {
        lastCompactMs = nowMs;
        ledger.compact({ retainDays: config.trashRetentionDays, now: nowMs });
      }
    } catch {}
  };

  // 0.2.3：开场自检的事实改成「这一份计划里还有多少项没结算」。
  // 0.2.2 用 entries.filter(turn-end && !e.settled).length —— settled 字段从来没写过，
  // 于是数字只增不减，永远是「遗留 14 个 turn」。G4/G3 才是有账可查的待结算量：
  // 文件被搬走 / 被声明交付 / 被读过之后，这个数字自然回到 0，不需要额外标记。
  const refreshNote = (root, plan) => {
    const n = plan.g4.length + plan.g3.length;
    if (!n) { notes.delete(root); return ""; }
    // 短句，不放路径：这行会进每次请求的 runtime context，字数就是 token。
    const note = `[settle] ${n} 项过程件待结算（可清 ${plan.g4.length} / 待确认 ${plan.g3.length}${config.dryRun ? "；dryRun" : ""}）：settle_status`;
    if (config.quietNote) notes.delete(root);
    else notes.set(root, note);
    return note;
  };

  // 13) 静默失败留痕（0.4.6，D13）：last-check.txt 里追加 warn 计数。
  // 只进文件、不进上下文 —— warn 值得查，但不该每轮都占 system prompt 的字数。
  const writeCheckFile = (note) => {
    try {
      const warns = stats.warnCount();
      fs.writeFileSync(
        path.join(stateDir, "last-check.txt"),
        (note ? `${note}\n` : "[settle] 无遗留\n") + (warns ? `⚠ ${warns} 条静默失败（settle_audit 看详情）\n` : ""),
        "utf8",
      );
    } catch {}
  };
  let lastWarnCount = stats.warnCount();
  // turn/end 里出现新 warn 时顺手刷新这个文件（不额外 spawn、不动上下文）
  const syncCheckOnWarn = (root) => {
    const n = stats.warnCount();
    if (n === lastWarnCount) return;
    lastWarnCount = n;
    writeCheckFile(notes.get(root) ?? "");
  };

  // 真搬完告诉 agent 东西去哪了 —— 否则它下一轮读不到文件只会当成故障。
  // 和待结算那行并存（不覆盖），搬完不剩东西时只留这一行，下一轮 turn/end 自动清掉。
  const markMoved = (root, batch, moved) => {
    if (!moved || config.quietNote) return;
    const line = `[settle] 刚把 ${moved} 项过程件搬到 _trash/${batch ?? "?"}（settle_restore 整批还原）`;
    const pending = notes.get(root);
    notes.set(root, pending ? `${pending}\n${line}` : line);
  };

  // 1) 开场自检（BRIEF 第 6 条）：上个会话没清干净的事实落一行，并进上下文
  ctx.on("session/created", silent((session) => {
    const root = rootFor(session);
    ledger.append({ t: "session-start", session: String(session?.id ?? ""), root: posix(root), at: nowIso() });
    const note = refreshNote(root, planFor(root));
    writeCheckFile(note);        // D13：warn 计数只落文件，不进上下文
    if (note) console.error(note);
  }));

  // 2) 记账 + 任务边界（第 1、2、4、5 条）
  ctx.on("session/event", silent((session, event) => {
    if (!event || typeof event !== "object") return;
    // 宿主事件契约校验：字段名一变，记账会静默全空但又"看起来在正常跑"。
    // 每个会话只报一次，进 warn（settle_audit 可查），不刷屏、不占上下文。
    if (typeof event.type !== "string") {
      brokenSessions.add(String(session?.id ?? ""));
      if (!contractWarned) { contractWarned = true; stats.addWarn({ kind: "event-contract", detail: Object.keys(event).slice(0, 8) }); }
      return;
    }
    // SessionEvent 的形状是 { type, seq, time, data }，载荷在 data 里（实测）。
    // 兼容扁平形状（自测里这么造事件）。
    const p = event.data && typeof event.data === "object" ? event.data : event;
    const root = rootFor(session);
    const sessionId = String(session?.id ?? "");
    const task = `${sessionId}#${p.turn ?? 0}`;

    if (event.type === "tool/call") {
      // E：形状不对就先标记（记账会是空的，不能让自动路径继续跑）
      if (typeof p.turn !== "number" || !p.name) brokenSessions.add(sessionId);
      const tool = String(p.name ?? "");
      const isShell = config.shellTools.includes(tool);
      const kind = config.writeTools.includes(tool) ? "write"
        : config.readTools.includes(tool) ? "read"
        : isShell ? (shellIsWrite(p.arguments) ? "write" : "read")
        : null;
      if (!kind) return;
      for (const raw of pathsFromArguments(p.arguments)) {
        const abs = path.isAbsolute(raw) ? norm(raw) : norm(path.join(root, raw));
        if (!abs) continue;
        ledger.append({ t: kind, task, session: sessionId, turn: p.turn, step: p.step, tool, path: abs, at: nowIso() });
      }
      return;
    }

    if (event.type === "turn/end") {
      if (p.turn === undefined) brokenSessions.add(sessionId);
      ledger.append({ t: "turn-end", task, session: sessionId, turn: p.turn, reason: p.reason, at: nowIso() });
      // E（0.4.13）：契约坏了 → 只记账、只出计划，**不**自动搬、**不**自动 purge、**不**做反悔回滚。
      // 宁可这一轮不清，也不要在"看不见引用/交付/读"的状态下动文件。
      if (brokenSessions.has(sessionId)) {
        if (!brokenWarned.has(sessionId)) {
          brokenWarned.add(sessionId);
          stats.addWarn({ kind: "event-contract-broken", session: sessionId, detail: "event payload shape changed; auto-settle disabled for this session" });
        }
        notes.set(root, "[settle] ⚠ 事件契约异常，本会话自动搬已停（settle_audit 看详情）");
        syncCheckOnWarn(root);
        return;
      }
      const plan = planFor(root);
      lastPlan.set(root, plan);
      stats.record(plan);
      refreshNote(root, plan);
      writePlan(plansDir, plan);   // C10：落盘细节在 plans.mjs
      // 反悔 >0：判定动过「有人在用」的东西 —— 先把已搬走的按文件粒度搬回原位，再只出计划。
      const pending = stats.pendingRollback();
      if (pending.length) {
        const rb = rollbackPaths(root, pending.map((x) => x.path), { forceCopy: Boolean(config.restoreForceCopy), ...trashOpts() });
        if (rb.aclNotRestored) stats.addWarn({ kind: "restore-acl", count: (rb.restored || []).length });
        stats.markRolledBack(rb.restored.map((x) => String(x.path).replace(/\\/g, "/")));
        if (rb.restored.length) {
          ledger.append({ t: "rollback", root: posix(root), at: nowIso(), restored: rb.restored.length, skipped: rb.skipped.length });
          stats.bump("restored", rb.restored.length);   // B6：自动回滚同样计数
        }
        // 还没搬回的（原位被占/在 _trash 里找不到）继续保护，别让回收门顺手删掉
        const stillPending = stats.pendingRollback().map((x) => x.path);
        purgeIfDue(root, stillPending);
        notes.set(root, `[settle] ⚠ ${pending.length} 个已提案文件在提案后被读过（潜在误杀）` +
          `${rb.restored.length ? `，已自动搬回 ${rb.restored.length} 个` : "，都没被搬走"}；自动搬已暂停：settle_audit`);
        return;
      }
      purgeIfDue(root);
      syncCheckOnWarn(root);
      if (config.dryRun || !config.autoApply || plan.g4.length === 0) return;
      void withLock(stateDir, () => runSettle(settleConfig, root, plan.g4, 0, clock())).then((res) => {
        if (res?.stale?.length) stats.addWarn({ kind: "stale-plan", skipped: res.stale.length, sample: res.stale.slice(0, 3).map((x) => x.path) });
        if (res?.placeholders?.length) stats.addWarn({ kind: "cloud-placeholder", count: res.placeholders.length, sample: res.placeholders.slice(0, 3) });
        ledger.append({ t: "apply", root: posix(root), at: nowIso(), dryRun: false, moved: res?.moved ?? 0, ok: !!res?.ok });
        // B6（0.4.11）：自动搬也要计数。原来只写台账不 bump，settle_audit 的 moved 只统计手动那一路，
        // 自动搬得越多越对不上 —— 「报的数 ≠ 实际发生的事」。
        if (res?.ok) stats.bump("moved", res?.moved ?? 0);
        refreshNote(root, planFor(root));
        if (res?.ok && res?.moved) tokenStore.consume(plan.token);   // 自动搬走走同一个消耗入口，不做两套
        if (res?.ok) markMoved(root, res.batch, res.moved);
        syncCheckOnWarn(root);                                 // D13：这一轮新增的 warn 也落到 last-check.txt
      });
    }
  }));

  // 3) 工具面
  const outText = (value) => [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }];

  ctx.tools.register(defineTool({
    name: "settle_status",
    description: "看 workspace 残留结算的状态：台账里记了多少写入/引用、有哪几档候选、_trash 里有几批可还原。只读。",
    parameters: {
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      const plan = planFor(root);
      const entries = ledger.read();
      const allTrash = listTrashBatches(root, trashOpts());
      const reclaimedBytes = allTrash.reduce((s, b) => s + (b.bytes || 0), 0);
      const reclaimedFiles = allTrash.reduce((s, b) => s + (b.files || 0), 0);
      return {
        root,
        ledger: {
          writes: entries.filter((e) => e.t === "write").length,
          reads: entries.filter((e) => e.t === "read").length,
          turnsEnded: entries.filter((e) => e.t === "turn-end").length,
          deliverables: entries.filter((e) => e.t === "deliverable").length,
        },
        tiers: { G1: plan.g1.length, G2: plan.g2.length, G3: plan.g3.length, G4: plan.g4.length },
        autoEligibleBytes: plan.g4.reduce((s, x) => s + x.size, 0),
        reclaimed: { batches: allTrash.length, files: reclaimedFiles, bytes: reclaimedBytes, mb: mb(reclaimedBytes) },
        pendingNote: notes.get(root) ?? "",
        trash: allTrash.slice(0, 10),
        trashDir: config.trashDir || "_trash",
        dryRun: config.dryRun,
        enableSessionModes: Boolean(config.enableSessionModes),
        batchIdleHours: config.batchIdleHours,
        archiveGraceMinutes: config.archiveGraceMinutes,
        scratchDir: config.scratchDir,
        scratchCount: plan.scratchCount ?? 0,
        sessionModes: plan.sessionModes ?? {},
        sessionIdleHours: config.sessionIdleHours,
        autoMoveHours: config.autoMoveHours,
        bulkAgeHours: config.bulkAgeHours ?? config.autoMoveHours,
        trashRetentionDays: config.trashRetentionDays,
        scratchRetentionDays: config.scratchRetentionDays,
        autoPurge: config.autoPurge,
        clockInjected: Boolean(config.now),
        gitExempt: plan.g1.filter((x) => x.why === "git-tracked").length,
        workdirBulk: plan.g4.filter((x) => x.why === "workdir-bulk").length,
        bulkSoft: plan.g3.filter((x) => String(x.why).startsWith("bulk-soft/")).length,
        stateDir,
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "settle_audit",
    description: "自动量化：提案总数 / 反悔数（提案后被读过 = 潜在误杀）/ 真搬数 / 还原数。只读，反悔>0 时自动搬已停。",
    parameters: {
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      const view = stats.view();
      // 回收门统计（B2，0.4.11）：口径必须与 purgeTrash 完全一致 —— 吃 config.trashRetentionDays，
      // 也吃注入时钟。原来硬编码 30 天 + Date.now()：配置成 7 天时这里仍按 30 天报，
      // 于是「报的数 ≠ 回收门会做的事」。字段名 trashOver30Days 保留（外部可能已有调用）。
      const retentionDays = Number.isFinite(config.trashRetentionDays) ? config.trashRetentionDays : 30;
      const nowMs = clock();
      const old = listTrashBatches(root, trashOpts()).filter((b) => {
        const stamp = batchTime(b.batch);
        const effDays = Number.isFinite(b.retentionDays) ? Math.min(retentionDays, b.retentionDays) : retentionDays;
        return stamp > 0 && nowMs - stamp > effDays * 86400000;
      });
      return {
        root,
        ...view,
        // B8（0.4.11）：结论必须反映**实际行为**。turn/end 真正决定暂停用的是
        // stats.pendingRollback()（= alarm，已排除回滚过的），不是 regret；
        // 原来回滚完之后 regret 仍 >0，结论却一直说「自动搬已暂停」。
        verdict: view.proposals === 0
          ? "还没有提案：语料不足"
          : view.alarm > 0
            ? "有 " + view.alarm + " 个待回滚的反悔：自动搬已暂停"
            : view.regret > 0
              ? "反悔已全部回滚（历史 " + view.regret + " 个），自动搬已恢复"
              : "提案干净：继续积累到 20 个再下判断",
        trashOver30Days: old.map((b) => b.batch),
        trashRetentionDays: retentionDays,   // 当前口径（trashOver30Days 这个名字是历史包袱）
        warnings: view.warn || [],
        statsFile: path.join(stateDir, "stats.json"),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "settle_purge",
    description: "回收门：把 _trash 里超过保留期（默认 30 天）的批次真删。dryRun 默认 true，只报告；只删 _trash 内、且 manifest 大小能对上的文件。",
    parameters: {
      days: { type: "number", description: "保留天数，省略用配置里的 trashRetentionDays。" },
      dryRun: { type: "boolean", description: "false 才真删；省略/true 只报告。" },
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      const days = Number.isFinite(args?.days) ? args.days : config.trashRetentionDays;
      const res = purgeTrash({ root, stateDir, trashDir: config.trashDir || null, retentionDays: days, dryRun: args?.dryRun !== false, now: clock() });
      if (!res.purged.some((x) => x.dryRun) && res.files > 0) {
        ledger.append({ t: "purge", root: posix(root), at: nowIso(), batches: res.purged.length, files: res.files, bytes: res.bytes, manual: true });
      }
      return { root, retentionDays: days, ...res, log: path.join(stateDir, "purge.log") };
    },
  }));

  ctx.tools.register(defineTool({
    name: "settle_plan",
    description: "出一份结算计划（不动文件）：G1 永不碰 / G2 有事实保护 / G3 需确认 / G4 可自动清。返回 token，settle_apply 要用它。",
    parameters: {
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      const plan = planFor(root);
      lastPlan.set(root, plan);
      stats.record(plan);
      writePlan(plansDir, plan);   // C10：落盘细节在 plans.mjs
      return plan;
    },
  }));

  ctx.tools.register(defineTool({
    name: "settle_apply",
    description: "执行结算：只搬 G4（必要时加 confirm 里的 G3 路径），移动 A 档文件到 _trash/<时间戳>/，带 manifest.json，可整批还原。必须带 settle_plan 返回的 token。",
    parameters: {
      token: { type: "string", required: true, description: "settle_plan 返回的 token（5 分钟有效）。" },
      confirm: { type: "array", items: { type: "string" }, description: "要一起动的 G3 路径（需人工明确点名）。" },
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      if (config.dryRun) return { ok: false, error: "dryRun=true：只出计划，不动文件（改 profile 配置里的 dryRun 再试）" };
      const plan = planFor(root);
      const planned = lastPlan.get(root);
      // 复验必须对着「生成计划那一刻的快照」，不能对着刚重算的计划 ——
      // 否则文件改过之后重算，快照跟着变，复验永远通过（等于没有复验）。
      const base = planned && planned.token === args?.token ? planned : plan;
      // 一次性门（A5）先于有效性检查：用过的 token 无论状态怎么变都只能重跑 settle_plan
      if (tokenStore.used(args?.token)) return { ok: false, error: "token 已用过（一次性）：重跑 settle_plan 拿新 token" };
      const tokenOk = args?.token === plan.token ||
        (planned?.token === args?.token && Math.abs(planned.bucket - plan.bucket) <= 1);
      if (!tokenOk) return { ok: false, error: "token 过期或状态已变：重跑 settle_plan 拿新 token", current: plan.token };

      const confirmed = new Set((args?.confirm || []).map((p) => norm(p)));
      const g3Picked = base.g3.filter((x) => confirmed.has(norm(x.path)));
      const rejected = base.g3.filter((x) => !confirmed.has(norm(x.path))).map((x) => x.path);
      const targets = [...base.g4, ...g3Picked];
      const stale = [];   // 复验现在在 runSettle 内部强制做

      const res = await withLock(stateDir, () => runSettle(settleConfig, root, targets, 0, clock()));
      if (res?.stale?.length) stats.addWarn({ kind: "stale-apply", skipped: res.stale.length, sample: res.stale.slice(0, 3).map((x) => x.path) });
      if (res?.placeholders?.length) stats.addWarn({ kind: "cloud-placeholder", count: res.placeholders.length, sample: res.placeholders.slice(0, 3) });
      if (res?.ok === false && res?.error) return { ok: false, error: res.error };
      ledger.append({ t: "apply", root: posix(root), at: nowIso(), dryRun: false, moved: res.moved, ok: !!res.ok, token: plan.token });
      if (res.ok) stats.bump("moved", res.moved);
      if (res.ok) tokenStore.consume(args?.token ?? plan.token);   // 只有真成功才算用过（失败/被锁挡住的不占额度）
      refreshNote(root, planFor(root));
      const batch = res.batch ?? listTrashBatches(root, trashOpts())[0]?.batch;
      if (res.ok) markMoved(root, batch, res.moved);
      return {
        ok: !!res.ok, moved: res.moved, batch, output: res.output,
        g3Rejected: rejected, stalePlan: res.stale || [],
        placeholders: res.placeholders || [],   // A4：命中云占位桩、被剔出本次搬移的路径
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: "settle_restore",
    description: "把 _trash 里的批次整批搬回原位（只搬回，不覆盖已存在的同名文件）；不给 batch 就列出可还原的批次。",
    parameters: {
      batch: { type: "string", description: "_trash 下的批次名（时间戳），省略则只列。" },
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      if (!args?.batch) return { ok: true, batches: listTrashBatches(root, trashOpts()) };
      // restoreForceCopy 只给测试用（模拟跨卷）；生产不配置 = 按 rename/EXDEV 自动选路
      const res = restoreBatch(root, args.batch, { forceCopy: Boolean(config.restoreForceCopy), ...trashOpts() });
      if (res.aclNotRestored) stats.addWarn({ kind: "restore-acl", batch: args.batch, copied: res.copied || 0 });
      ledger.append({ t: "restore", root: posix(root), at: nowIso(), batch: args.batch, restored: res.restored?.length ?? 0 });
      stats.bump("restored", res.restored?.length ?? 0);
      refreshNote(root, planFor(root));
      return res;
    },
  }));

  ctx.tools.register(defineTool({
    name: "settle_deliver",
    description: "声明本任务交付物（永久不动）。任务收尾时调用一次，路径写绝对或相对 workspace 均可。",
    parameters: {
      paths: { type: "array", required: true, items: { type: "string" }, description: "交付物路径清单。" },
      root: { type: "string", description: "workspace 根；省略则用当前会话 cwd。" },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => outText(value),
    },
    execute: async (args, exec) => {
      const root = norm(args?.root || rootFor(sessionOf(exec)));
      const sessionId = String(sessionOf(exec)?.id ?? "");
      const list = (args?.paths || []).map((p) => (path.isAbsolute(p) ? norm(p) : norm(path.join(root, p)))).filter(Boolean);
      for (const p of list) ledger.append({ t: "deliverable", task: sessionId, session: sessionId, path: p, at: nowIso() });
      return { ok: true, declared: list.length, paths: list };
    },
  }));

  // 4) 开场自检进上下文（BRIEF 第 6 条）：注册一条动态 runtime context，
  //    每次组装都现读 notes；没有遗留就返回空串，什么都不贡献 —— 清干净了自然消失。
  //    systemPrompt 服务不在（别的 profile 没挂 dsh-system-prompt）就静默跳过，不影响工具面。
  let noteMounted = false;
  const mountNote = silent((scope) => {
    const sp = scope?.systemPrompt;
    if (!config.injectNote || noteMounted || !sp || typeof sp.context !== "function") return;
    let order = 118; // 紧跟 APPROVAL_POLICY(115)，排在工具说明之前
    try {
      const o = sp.getContextOrder?.("WORKING_DIRECTORY");
      if (Number.isFinite(o)) order = o + 18;
    } catch {}
    const register = () => sp.context({
      name: config.noteContextName,
      order,
      // 骨架和 dsh-sandbox-policy / dsh-user-approval 一样：context 里能拿到 agent.session，
      // 有 session 就只吐这个 workspace 的一行，拿不到才退化成全部。
      text: (context) => {
        try {
          const s = context?.agent?.session;
          const root = s ? rootFor(s) : "";
          if (root) return notes.get(root) ?? "";
          return [...notes.values()].filter(Boolean).join("\n");
        } catch {
          return "";
        }
      },
    });
    if (typeof scope.effect === "function") scope.effect(register, "settle.note");
    else register();
    // 0.5.0：源头隔离引导 —— 告诉当前会话把临时脚本和中间过程件统一写进 .dsh-scratch/<sessionId>/
    if (config.injectScratchPrompt && typeof config.scratchDir === "string" && config.scratchDir.trim()) {
      const scratchRel = config.scratchDir.trim().replace(/^\/+|\/+$/g, "");
      const regScratch = () => sp.context({
        name: "settle:scratch-dir",
        order: order + 1,
        text: (context) => {
          try {
            const s = context?.agent?.session;
            const sid = String(s?.id ?? "").trim();
            if (!sid) return "";
            const root = rootFor(s);
            const dir = posix(path.join(root, scratchRel, sid));
            return `[scratch] 本次会话的临时脚本、探路文件、中间截图等过程件请统一放到 ${dir}/（最终交付物仍写到目标位置）。`;
          } catch {
            return "";
          }
        },
      });
      if (typeof scope.effect === "function") scope.effect(regScratch, "settle.scratch");
      else regScratch();
    }
    noteMounted = true;
  });
  try {
    if (typeof ctx.inject === "function") ctx.inject(["systemPrompt"], (scope) => mountNote(scope));
    else mountNote(ctx);
  } catch {}

  // 5) 0.5.0 后台空闲巡检：定时结算已过缓冲期的作业态/归档会话并触发回收门，不再死等下一次 turn/end
  const sweepRoots = () => {
    const set = new Set([...roots.values()].filter(Boolean));
    try {
      for (const e of ledger.read()) if (e.root) set.add(norm(e.root));
    } catch {}
    return [...set].filter(Boolean);
  };
  let sweeping = false;
  const runSweep = silent(async () => {
    if (sweeping || config.dryRun || !config.autoApply) return;
    sweeping = true;
    try {
      for (const root of sweepRoots()) {
        if (!fs.existsSync(root)) continue;
        const plan = planFor(root);
        lastPlan.set(root, plan);
        stats.record(plan);
        refreshNote(root, plan);
        const pending = stats.pendingRollback();
        if (pending.length) {
          const rb = rollbackPaths(root, pending.map((x) => x.path), { forceCopy: Boolean(config.restoreForceCopy), ...trashOpts() });
          stats.markRolledBack(rb.restored.map((x) => String(x.path).replace(/\\/g, "/")));
          if (rb.restored.length) {
            ledger.append({ t: "rollback", root: posix(root), at: nowIso(), restored: rb.restored.length, skipped: rb.skipped.length });
            stats.bump("restored", rb.restored.length);
          }
          purgeIfDue(root, stats.pendingRollback().map((x) => x.path));
          continue;
        }
        purgeIfDue(root);
        if (plan.g4.length === 0) continue;
        // 0.5.1：多工作区串行 await，避免不同工作区并发抢同一把 apply.lock
        const res = await withLock(stateDir, () => runSettle(settleConfig, root, plan.g4, 0, clock()));
        if (res?.stale?.length) stats.addWarn({ kind: "stale-plan", skipped: res.stale.length, sample: res.stale.slice(0, 3).map((x) => x.path) });
        if (res?.placeholders?.length) stats.addWarn({ kind: "cloud-placeholder", count: res.placeholders.length, sample: res.placeholders.slice(0, 3) });
        ledger.append({ t: "apply", root: posix(root), at: nowIso(), dryRun: false, moved: res?.moved ?? 0, ok: !!res?.ok, source: "sweep" });
        if (res?.ok) stats.bump("moved", res?.moved ?? 0);
        refreshNote(root, planFor(root));
        if (res?.ok && res?.moved) tokenStore.consume(plan.token);
        if (res?.ok) markMoved(root, res.batch, res.moved);
        syncCheckOnWarn(root);
      }
    } finally {
      sweeping = false;
    }
  });
  let sweepTimer = null;
  if (Number.isFinite(config.sweepIntervalMinutes) && config.sweepIntervalMinutes > 0) {
    sweepTimer = setInterval(runSweep, Math.max(1, config.sweepIntervalMinutes) * 60000);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  }

  // 6) 停机：清理定时器并留一条记录
  ctx.on("dispose", silent(() => {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    ledger.append({ t: "session-end", at: nowIso() });
  }));
}

const plugin = { name, inject, apply };
export default plugin;
