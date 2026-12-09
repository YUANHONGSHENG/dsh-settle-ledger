// settle-ledger v0.5.0 专项自测：
// 覆盖：会话模式自动推断（作业态 vs 迭代态 vs 置顶）、同会话流水线读 vs 跨会话读、
//       归档/取消归档（workspaceRegistry + domain/changed）、.dsh-scratch/<sid>/ 大文件与动态文件、
//       空目录自动删除、外部回收区（工作区无 _trash）+ 7 天/30 天分层真删 + 兼容还原、quietNote 静音。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ENTRY = process.env.SETTLE_PLUGIN_ENTRY ||
  path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "settle-ledger", "index.js");
const pluginMod = await import(pathToFileURL(ENTRY).href);
const plugin = pluginMod.default || pluginMod;

let pass = 0, fail = 0;
function check(ok, label, detail) {
  if (ok) { console.log(`  OK   ${label}`); pass++; }
  else { console.error(`  FAIL ${label}${detail !== undefined ? " :: " + JSON.stringify(detail) : ""}`); fail++; }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle-v05-"));
const ws = path.join(tmp, "ws");
const stateDir = path.join(tmp, "state");
fs.mkdirSync(ws, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

// 可控时钟（以当前真实时间为起点，避免 Windows 下 ctimeMs 晚于注入时间）
let nowMs = Date.now();
const clock = () => nowMs;
const H = 3600000;
const M = 60000;
const D = 86400000;

function writeAt(rel, content, mtimeMs = nowMs) {
  const p = path.join(ws, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  const d = new Date(mtimeMs);
  fs.utimesSync(p, d, d);
  return p;
}

// 伪造 Cordis ctx（含 tools / systemPrompt / workspaceRegistry / domain/changed）
function makeBox(cfg = {}) {
  const listeners = new Map();
  const tools = new Map();
  const contexts = new Map();
  const reg = { archivedSessionIds: [], pinnedSessionIds: [] };
  const ctx = {
    on(ev, fn) {
      if (!listeners.has(ev)) listeners.set(ev, []);
      listeners.get(ev).push(fn);
    },
    emit(ev, ...args) {
      for (const fn of listeners.get(ev) || []) fn(...args);
    },
    tools: {
      register(t) { tools.set(t.name, t); },
    },
    systemPrompt: {
      context(c) { contexts.set(c.name, c); },
      getContextOrder() { return 100; },
    },
    workspaceRegistry: reg,
    inject(deps, fn) { fn(ctx); },
  };
  plugin.apply(ctx, {
    enabled: true,
    dryRun: false,
    autoApply: false,
    stateDir,
    trashDir: "external",
    enableSessionModes: true,
    batchIdleHours: 2,
    archiveGraceMinutes: 30,
    scratchDir: ".dsh-scratch",
    injectScratchPrompt: true,
    quietNote: true,
    scratchRetentionDays: 7,
    trashRetentionDays: 30,
    approveMinBytes: 1024, // 设小到 1KB 便于测试大文件在 scratch 里不死锁
    sweepIntervalMinutes: 0,
    now: clock,
    ...cfg,
  });
  return { ctx, tools, contexts, reg };
}

console.log(`entry: ${ENTRY}`);
const box = makeBox();

const mkSession = (id) => ({ id, header: { cwd: ws } });
const callTool = (s, turn, name, args) => box.ctx.emit("session/event", s, {
  type: "tool/call",
  data: { turn, step: 1, name, arguments: JSON.stringify(args) },
});
const endTurn = (s, turn, kind = "completed") => box.ctx.emit("session/event", s, {
  type: "turn/end",
  data: { turn, reason: { kind } },
});

// 1) 源头隔离提示 & 静音模式
const sBatch = mkSession("sess-batch");
box.ctx.emit("session/created", sBatch);
const scratchCtx = box.contexts.get("settle:scratch-dir")?.text({ agent: { session: sBatch } }) || "";
check(scratchCtx.includes(".dsh-scratch/sess-batch"), "injectScratchPrompt 注入当前会话专属临时目录", scratchCtx);

// 2) 作业态（task1→task2 单向流水线，task2 读了 task1 的产物）+ scratch 动态文件 + 大文件
const bStep1 = writeAt(".dsh-scratch/sess-batch/step1.json", "step1");
const bBig = writeAt(".dsh-scratch/sess-batch/big.dat", "x".repeat(2048)); // > 1024B approveMinBytes
const bDyn = writeAt(".dsh-scratch/sess-batch/sub/dynamic.png", "png-by-python"); // 未在 tool/call 出现
const bKeep = writeAt(".dsh-scratch/sess-batch/keep_me.tmp", "keep");
writeAt("_keep.txt", "keep_me.tmp\n");
callTool(sBatch, 1, "write", { path: bStep1 });
callTool(sBatch, 1, "write", { path: bBig });
endTurn(sBatch, 1);
callTool(sBatch, 2, "read", { path: bStep1 }); // 同会话流水线读
endTurn(sBatch, 2);

// 3) 迭代态（同一文件在 turn 1 和 turn 2 被反复编辑）
const sIter = mkSession("sess-iter");
box.ctx.emit("session/created", sIter);
const iterFile = writeAt(".dsh-scratch/sess-iter/draft.tmp", "v1");
callTool(sIter, 1, "write", { path: iterFile });
endTurn(sIter, 1);
callTool(sIter, 2, "edit", { path: iterFile });
endTurn(sIter, 2);

// 4) 置顶会话
const sPin = mkSession("sess-pin");
box.ctx.emit("session/created", sPin);
const pinFile = writeAt(".dsh-scratch/sess-pin/note.tmp", "pinned");
callTool(sPin, 1, "write", { path: pinFile });
endTurn(sPin, 1);
box.ctx.emit("domain/changed", {
  domain: "workspace", table: "", operation: "put",
  value: { archivedSessionIds: [], pinnedSessionIds: ["sess-pin"] },
});

// 5) 跨会话读保护测试（sBatch2 写了文件，但被 sOther 读过 → 必须受保护）
const sBatch2 = mkSession("sess-batch2");
const sOther = mkSession("sess-other");
const sharedFile = writeAt(".dsh-scratch/sess-batch2/shared.tmp", "shared");
callTool(sBatch2, 1, "write", { path: sharedFile });
endTurn(sBatch2, 1);
callTool(sOther, 1, "read", { path: sharedFile });
endTurn(sOther, 1);

// 快进 7 小时（超过 batchIdleHours=2h 与 sessionIdleHours=6h，未到 autoMoveHours=48h）
nowMs += 7 * H;
const plan3h = await box.tools.get("settle_plan").execute({ root: ws }, { session: sBatch });
const tierOf = (plan, file) => {
  const target = file.replace(/\\/g, "/").toLowerCase();
  for (const [k, arr] of [["G1", plan.g1], ["G2", plan.g2], ["G3", plan.g3], ["G4", plan.g4]]) {
    const hit = arr.find((x) => x.path.replace(/\\/g, "/").toLowerCase() === target);
    if (hit) return `${k}:${hit.why}`;
  }
  return "NONE";
};

check(tierOf(plan3h, bStep1) === "G4:batch-session/scratch", "作业态同会话流水线读 3h 后自动进 G4", tierOf(plan3h, bStep1));
check(tierOf(plan3h, bBig) === "G4:batch-session/scratch", "scratch 内大文件（>approveMinBytes）不死锁，进 G4", tierOf(plan3h, bBig));
check(tierOf(plan3h, bDyn) === "G4:batch-session/scratch", "scratch 内未记账动态生成文件被自动捕获进 G4", tierOf(plan3h, bDyn));
check(tierOf(plan3h, bKeep) === "G1:keep-glob", "_keep.txt 在 scratch 内依然 G1 保护", tierOf(plan3h, bKeep));
check(tierOf(plan3h, iterFile) === "G2:iterative-session", "迭代态（同文件跨轮编辑）3h 后受保护不清理", tierOf(plan3h, iterFile));
check(tierOf(plan3h, pinFile) === "G2:pinned-session", "置顶会话 3h 后受保护不清理", tierOf(plan3h, pinFile));
check(tierOf(plan3h, sharedFile) === "G2:recently-read", "跨会话读取的文件仍受 readGraceHours 保护", tierOf(plan3h, sharedFile));

// quietNote：即使有 G4，systemPrompt 里也不注入待结算提醒
const pendingCtx = box.contexts.get("settle:ledger-pending")?.text({ agent: { session: sBatch } }) || "";
check(pendingCtx === "", "quietNote=true 时常态不向 systemPrompt 注入待结算提醒", pendingCtx);

// 6) 执行结算：搬到外部回收区 + 删空临时目录 + 工作区无 _trash
const applied = await box.tools.get("settle_apply").execute({ token: plan3h.token, root: ws }, { session: sBatch });
check(applied.ok === true && applied.moved === 3, "作业态 3 个过程件搬迁成功", applied);
check(!fs.existsSync(path.join(ws, "_trash")), "外部回收区模式：工作区内不产生 _trash 目录");
check(!fs.existsSync(path.join(ws, ".dsh-scratch", "sess-batch", "sub")), "搬完后自动删掉变空的子目录");
check(fs.existsSync(path.join(stateDir, "trash", applied.batch, "manifest.json")), "批次实际落在 stateDir/trash/");

// 还原测试
const listed = await box.tools.get("settle_restore").execute({ root: ws }, { session: sBatch });
check(listed.batches.some((b) => b.batch === applied.batch && b.external === true && b.retentionDays === 7),
  "外部回收区批次正确标记 external + retentionDays=7", listed.batches);

// 7) 归档 + 取消归档测试（把原本受保护的迭代态会话 sess-iter 归档）
box.ctx.emit("domain/changed", {
  domain: "workspace", table: "", operation: "put",
  value: { archivedSessionIds: ["sess-iter"], pinnedSessionIds: ["sess-pin"] },
});
nowMs += 10 * M; // 归档 10 分钟（< 30 分钟缓冲）
const planArch10 = await box.tools.get("settle_plan").execute({ root: ws }, { session: sIter });
check(tierOf(planArch10, iterFile) === "G2:archive-grace", "归档 10 分钟内处于防误归档缓冲期", tierOf(planArch10, iterFile));

// 取消归档 → 立刻撤回
box.ctx.emit("domain/changed", {
  domain: "workspace", table: "", operation: "put",
  value: { archivedSessionIds: [], pinnedSessionIds: ["sess-pin"] },
});
nowMs += 40 * M;
const planUnarch = await box.tools.get("settle_plan").execute({ root: ws }, { session: sIter });
check(tierOf(planUnarch, iterFile) === "G2:iterative-session", "取消归档后立刻恢复迭代态保护", tierOf(planUnarch, iterFile));

// 再次归档并等满 31 分钟 → 进 G4
box.ctx.emit("domain/changed", {
  domain: "workspace", table: "", operation: "put",
  value: { archivedSessionIds: ["sess-iter"], pinnedSessionIds: ["sess-pin"] },
});
nowMs += 31 * M;
const planArch31 = await box.tools.get("settle_plan").execute({ root: ws }, { session: sIter });
check(tierOf(planArch31, iterFile) === "G4:archived-session/scratch", "归档满 30 分钟后自动进 G4", tierOf(planArch31, iterFile));

// 8) 分层自动真删测试：7 天批次在第 8 天两阶段真删（无需等到 30 天）
nowMs += 8 * D;
const p1 = await box.tools.get("settle_purge").execute({ dryRun: false, root: ws }, { session: sBatch });
check(p1.purged.some((x) => x.batch === applied.batch && x.expired === true), "7 天 scratch 批次在第 8 天第一轮打 .expired", p1);
const p2 = await box.tools.get("settle_purge").execute({ dryRun: false, root: ws }, { session: sBatch });
check(p2.files === 3 && !fs.existsSync(path.join(stateDir, "trash", applied.batch)), "7 天 scratch 批次第二轮彻底真删", p2);

// 9) 0.5.2 性能与防卡顿回归：伪 UNC/LaTeX 路径拦截 + 台账安全压缩
const sNoise = mkSession("sess-noise");
callTool(sNoise, 1, "pwsh", { command: 'rg "\\\\begin{tikzpicture}.*?\\\\end{tikzpicture}" > "//fake/unc/path.tmp"' });
endTurn(sNoise, 1);
const rawLedger = fs.readFileSync(path.join(stateDir, "ledger.jsonl"), "utf8");
check(!rawLedger.includes("//fake/unc") && !rawLedger.includes("tikzpicture"), "shell 伪 UNC/LaTeX 路径被拦截不写入台账");

// 构造含死路径（40 天前）+ 伪 UNC 噪音 + 仍在盘文件 + 交付物的台账，验证 compact 安全瘦身
const { Ledger } = await import(pathToFileURL(path.join(path.dirname(ENTRY), "ledger.mjs")).href);
const cDir = path.join(tmp, "compact-state");
const cLedger = new Ledger(cDir);
const aliveFile = writeAt("alive.tmp", "keep");
const oldIso = new Date(nowMs - 40 * D).toISOString();
const newIso = new Date(nowMs - 2 * D).toISOString();
cLedger.append({ t: "write", session: "s-old", task: "s-old#1", path: path.join(ws, "gone-old.tmp"), at: oldIso });
cLedger.append({ t: "read", session: "s-old", task: "s-old#1", path: "//begin/{tikzpicture}", at: newIso });
cLedger.append({ t: "write", session: "s-alive", task: "s-alive#1", path: aliveFile, at: oldIso });
cLedger.append({ t: "deliverable", session: "s-old", task: "s-old", path: path.join(ws, "delivered.md"), at: oldIso });
cLedger.append({ t: "write", session: "s-recent", task: "s-recent#1", path: path.join(ws, "gone-recent.tmp"), at: newIso });
const cRes = cLedger.compact({ retainDays: 30, now: nowMs, minLines: 1 });
const afterRows = cLedger.read();
check(cRes.compacted === true && cRes.dropped === 2 && afterRows.length === 3, "compact 丢弃 40 天前死路径和伪 UNC 噪音，保留在盘/交付物/30 天内记录", { cRes, afterRows });

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `V05: FAIL (${pass} ok, ${fail} fail)` : `V05: PASS (${pass} assertions)`);
if (fail) process.exit(1);
