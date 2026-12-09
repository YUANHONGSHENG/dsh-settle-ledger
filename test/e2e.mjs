// settle-ledger 端到端自测：假 ctx 灌事件 → 出计划 → 真执行 → 真还原。
// 全程在临时目录里，不碰真实 workspace；DSH_HOME 也指到临时目录。
//
// 跑法：node "$env:USERPROFILE\.dsh\plugins\settle-ledger\test\e2e.mjs"
// 覆盖：分级判定 / shell 记账 / 开场自检注入 / token / 并发锁 / dryRun /
//       移走 / manifest+sha256 / 还原 / 还原冲突 / G3 确认 / 自检归零
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle-e2e-"));
const home = path.join(tmp, "dshhome");
const ws = path.join(tmp, "ws");
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(path.join(ws, "_work"), { recursive: true });
process.env.DSH_HOME = home;

// 源码目录里没有 node_modules（peer 依赖靠 profile 的 node_modules 解析），
// 所以依次探：环境变量指定 → 本目录源码 → 已装到 profile 的副本，用第一个能 import 成功的。
const entries = [
  process.env.SETTLE_PLUGIN_ENTRY,
  path.join(here, "..", "index.js"),
  path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "settle-ledger", "index.js"),
].filter(Boolean);
let mod, loadedFrom, lastErr;
for (const c of entries) {
  try { mod = await import(pathToFileURL(c).href); loadedFrom = c; break; } catch (e) { lastErr = e; }
}
if (!mod) { console.error(`no loadable entry (${entries.join(" | ")}): ${lastErr?.message}`); process.exit(2); }
console.log(`entry: ${loadedFrom}`);
// 源和已装副本可能不一致（plugin add 是复制不是链接），测的是实际加载的那份
const srcFile = path.join(here, "..", "index.js");
if (path.resolve(srcFile) !== path.resolve(loadedFrom)) {
  const h = (f) => fs.readFileSync(f, "utf8");
  if (h(srcFile) !== h(loadedFrom)) console.log(`WARN: ${srcFile} 与已装副本不同（改了源码但没同步）`);
}

// 0.4.13：回收门现在会核 sha256，夹具里的 manifest 必须带**真** hash
// （故意用独立实现，不复用插件那两份，免得自证）。
const shaOfFile = (f) => { try { return createHash("sha256").update(fs.readFileSync(f)).digest("hex").toUpperCase(); } catch { return null; } };

const OLD = Date.now() / 1000 - 3 * 86400;
const put = (rel, body, mtime = OLD) => {
  const p = path.join(ws, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.utimesSync(p, mtime, mtime);
  return p;
};

const probe = put("probe.tmp", "scratch");
const dumpJ = put("dump_state.json", "{}");
const report = put("report.md", "# report");
const blob = put("data.bin", "binary");
const nm = put("node_modules/x.js", "dep");
const secret = put("secret_token.txt", "sk-xxx");
const workPng = put("_work/step12.png", "png");
const shellOut = path.join(ws, "_work", "shot.png");   // 由 pwsh 写出来，mtime=现在
const shellEcho = put("echo_note.txt", "old");        // 只被命令文本提到，实际没改
const chart = put("_work/chart.png", "figure");       // 两栖：可能是交付图表

function makeCtx() {
  const hooks = new Map();
  const tools = new Map();
  const box = { noteProvider: null, hooks, tools };
  const ctx = {
    on(e, fn) { if (!hooks.has(e)) hooks.set(e, []); hooks.get(e).push(fn); },
    tools: { register(def) { tools.set(def.name, def); } },
    get() { return undefined; },
    effect(fn) { return fn(); },
    inject(_names, cb) { cb(ctx); },
    systemPrompt: {
      context(def) { box.noteProvider = def; return () => { box.noteProvider = null; }; },
      getContextOrder() { return 100; },
    },
  };
  box.emit = (e, ...a) => { for (const fn of hooks.get(e) || []) fn(...a); };
  return { ctx, box };
}

const { ctx, box } = makeCtx();
const stateDir = path.join(home, "settle");
mod.apply(ctx, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, sessionIdleHours: 0, autoMoveHours: 0, stateDir });

const session = { id: "s1", meta: { cwd: ws } };
box.emit("session/created", session);

const call = (name, args, step) =>
  box.emit("session/event", session, {
    type: "tool/call", turn: 1, step, callId: `c${step}`, name,
    arguments: JSON.stringify(args),
  });

call("write", { file_path: probe }, 1);
call("write", { file_path: dumpJ }, 2);
call("write", { file_path: report }, 3);
call("write", { file_path: blob }, 4);
call("write", { file_path: nm }, 5);
call("write", { file_path: secret }, 6);
call("write", { file_path: workPng }, 7);
call("read", { path: dumpJ }, 8);
// shell 写：命令里有重定向，文件随后真的出现（mtime=现在）→ 应进 G4
call("pwsh", { command: `Write-Output 'x' > "${shellOut.replace(/\\/g, "/")}"` }, 9);
fs.writeFileSync(shellOut, "png");
// shell 只提到路径：命令像写，但文件没被改过 → 应被 mtime 校验挡到 G2

call("write", { file_path: chart }, 10);
await box.tools.get("settle_deliver").execute({ paths: [report], root: ws }, { session });
box.emit("session/event", session, { type: "turn/end", turn: 1, reason: { kind: "completed" } });

const plan = await box.tools.get("settle_plan").execute({ root: ws }, { session });
const pj = (x) => String(x).replace(/\\/g, "/");
const tier = (p0) => {
  const p = pj(p0);
  for (const [k, list] of [["G1", plan.g1], ["G2", plan.g2], ["G3", plan.g3], ["G4", plan.g4]]) {
    const hit = list.find((x) => x.path === p);
    if (hit) return `${k}:${hit.why}`;
  }
  return "none";
};

for (const [name, p] of [
  ["probe.tmp", probe],
  ["dump_state.json(读)", dumpJ],
  ["report.md(交付)", report],
  ["data.bin(未知扩展)", blob],
  ["node_modules", nm],
  ["secret_token", secret],
  ["_work/step12.png", workPng],
  ["_work/shot.png(shell 写)", shellOut],
  ["_work/chart.png(两栖)", chart],

]) console.log(`  ${name.padEnd(28)} -> ${tier(p)}`);

const noteText = () => (box.noteProvider ? box.noteProvider.text({}) : "");
const noteBefore = noteText();
const statusBefore = await box.tools.get("settle_status").execute({ root: ws }, { session });

// 并发锁
const lock = path.join(stateDir, "apply.lock");
fs.writeFileSync(lock, "1", "utf8");
const locked = await box.tools.get("settle_apply").execute({ token: plan.token, root: ws }, { session });
fs.unlinkSync(lock);

// token 不对
const badToken = await box.tools.get("settle_apply").execute({ token: "deadbeefdeadbeef", root: ws }, { session });

// 真执行（只 G4）
const applied = await box.tools.get("settle_apply").execute({ token: plan.token, root: ws }, { session });
const batch = applied.batch || "x";
const manifestPath = path.join(ws, "_trash", batch, "manifest.json");
const manifestOk = fs.existsSync(manifestPath) &&
  (JSON.parse(fs.readFileSync(manifestPath, "utf8"))[0].sha256 || "").length === 64;
const noteAfterG4 = noteText();

// G3 要显式点名：不点名不动，点名才动
// 批次目录名只到秒，隔开一秒再跑，免得两批并进同一个 _trash/<ts>/
await new Promise((r) => setTimeout(r, 1200));
const planG3 = await box.tools.get("settle_plan").execute({ root: ws }, { session });
const g3LeftAlone = fs.existsSync(blob);
const appliedG3 = await box.tools.get("settle_apply").execute({ token: planG3.token, confirm: [blob, chart], root: ws }, { session });
const noteAfterG3 = noteText();
// 「刚搬到 _trash」那行会留到下一次 turn/end 重算时才清掉
box.emit("session/event", session, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
const noteAfterAll = noteText();
console.log(`  apply(G4): ${JSON.stringify({ ok: applied.ok, moved: applied.moved, batch })}`);
console.log(`  apply(G3 confirm): ${JSON.stringify({ ok: appliedG3.ok, moved: appliedG3.moved, batch: appliedG3.batch })}`);
console.log(`  note(G4 后): ${noteAfterG4}`);
console.log(`  note(G3 后): ${noteAfterG3}`);
console.log(`  note(下一轮 turn/end 后): ${JSON.stringify(noteAfterAll)}`);

// 还原：批次目录名只到秒，两批可能并进同一个 _trash/<ts>/ —— 去重后逐个搬回
const batches = [...new Set([appliedG3.batch, batch].filter(Boolean))];
let restoredCount = 0;
for (const b of batches) {
  const r = await box.tools.get("settle_restore").execute({ batch: b, root: ws }, { session });
  restoredCount += (r.restored || []).length;
}
const blobBack = fs.existsSync(blob);
fs.writeFileSync(probe, "new-owner");                 // 占住 probe.tmp 的原位
const restored2 = await box.tools.get("settle_restore").execute({ batch, root: ws }, { session });

// dryRun 模式：另起一个 ctx，确认 apply 拒绝
const { ctx: ctx2, box: box2 } = makeCtx();
mod.apply(ctx2, { enabled: true, dryRun: true, autoApply: true, cooldownHours: 0, sessionIdleHours: 0, autoMoveHours: 0, stateDir: path.join(home, "settle2") });
box2.emit("session/created", session);
box2.emit("session/event", session, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const plan2 = await box2.tools.get("settle_plan").execute({ root: ws }, { session });
const dryRunApply = await box2.tools.get("settle_apply").execute({ token: plan2.token, root: ws }, { session });

// 防误杀两道闸：中断的 turn、还活着的会话 —— 都要留在 G2（默认 sessionIdleHours=6）
const { ctx: ctx3, box: box3 } = makeCtx();
mod.apply(ctx3, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, stateDir: path.join(home, "settle3") });
const s3 = { id: "s3", meta: { cwd: ws } };
box3.emit("session/created", s3);
const call3 = (name, args, step, turn) =>
  box3.emit("session/event", s3, { type: "tool/call", turn, step, name, arguments: JSON.stringify(args) });
const cutFile = put("_work/cut-run.tmp", "half-done");     // 断网那次跑的产物
const liveFile = put("_work/live-turn.tmp", "still-needed");
const preFile = put("_work/preexisting.tmp", "was-here-before"); // 存量文件：先读后写
const scratchPy = put("_work/scratch-edit.py", "print(1)");      // 自己写又被自己读
call3("read", { path: preFile }, 0, 1);
call3("write", { file_path: preFile }, 1, 1);
call3("write", { file_path: cutFile }, 2, 1);   // 中断那一轮里写的产物
box3.emit("session/event", s3, { type: "turn/end", turn: 1, reason: { kind: "interrupted" } });
call3("write", { file_path: liveFile }, 3, 2);
box3.emit("session/event", s3, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
call3("write", { file_path: scratchPy }, 4, 3);
call3("read", { path: scratchPy }, 5, 3);
box3.emit("session/event", s3, { type: "turn/end", turn: 3, reason: { kind: "completed" } });
const plan3 = await box3.tools.get("settle_plan").execute({ root: ws }, { session: s3 });
const tier3 = (p0) => {
  const p = pj(p0);
  for (const [k, list] of [["G1", plan3.g1], ["G2", plan3.g2], ["G3", plan3.g3], ["G4", plan3.g4]]) {
    const hit = list.find((x) => x.path === p);
    if (hit) return `${k}:${hit.why}`;
  }
  return "none";
};

// 纯判定：命令「提到」某个已有文件但没真改它 → 必须判 shell-no-mutation。
// 手工造一份台账：写入记录的 at 在未来，文件本身的 mtime/ctime 都在现在，
// 于是「文件比记录还旧」成立，等价于真实场景里「命令里出现路径但没落盘」。
const settle4 = path.join(home, "settle4");
fs.mkdirSync(settle4, { recursive: true });
const future = new Date(Date.now() + 2 * 3600000).toISOString();
const pastIso = new Date(Date.now() - 3600000).toISOString();
const nowIsoT = new Date().toISOString();
fs.writeFileSync(path.join(settle4, "ledger.jsonl"), [
  { t: "session-start", session: "s4", root: ws, at: pastIso },
  { t: "write", task: "s4#1", session: "s4", turn: 1, step: 1, tool: "pwsh", path: pj(shellEcho), at: future },
  { t: "turn-end", task: "s4#1", session: "s4", turn: 1, reason: { kind: "completed" }, at: pastIso },
].map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
const { ctx: ctx4, box: box4 } = makeCtx();
mod.apply(ctx4, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0, stateDir: settle4 });
const plan4 = await box4.tools.get("settle_plan").execute({ root: ws }, { session: { id: "s4", meta: { cwd: ws } } });
const tier4 = (p0) => {
  const p = pj(p0);
  for (const [k, list] of [["G1", plan4.g1], ["G2", plan4.g2], ["G3", plan4.g3], ["G4", plan4.g4]]) {
    const hit = list.find((x) => x.path === p);
    if (hit) return `${k}:${hit.why}`;
  }
  return "none";
};

// 自动量化（0.2.8）：提案 → 反悔 的链路必须自己跑通
const { ctx: ctx5, box: box5 } = makeCtx();
mod.apply(ctx5, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, sessionIdleHours: 0, stateDir: path.join(home, "settle5") });
const s5 = { id: "s5", meta: { cwd: ws } };
box5.emit("session/created", s5);
const watch = put("_work/watch.tmp", "proposal-me");
box5.emit("session/event", s5, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: watch }) });
box5.emit("session/event", s5, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const p5 = await box5.tools.get("settle_plan").execute({ root: ws }, { session: s5 });

const audit1 = await box5.tools.get("settle_audit").execute({ root: ws }, { session: s5 });

// 提案之后再读一次 → 应当被记成「反悔」
box5.emit("session/event", s5, { type: "tool/call", turn: 2, step: 1, name: "read", arguments: JSON.stringify({ path: watch }) });
box5.emit("session/event", s5, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
const audit2 = await box5.tools.get("settle_audit").execute({ root: ws }, { session: s5 });


// 反悔自动回滚（0.2.9）：搬走 → 之后被读 → 下一轮 turn/end 必须把它搬回原位
const { ctx: ctx6, box: box6 } = makeCtx();
mod.apply(ctx6, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, sessionIdleHours: 0, stateDir: path.join(home, "settle6") });
const s6 = { id: "s6", meta: { cwd: ws } };
box6.emit("session/created", s6);
const back = put("_work/comeback.tmp", "moved-then-read");
box6.emit("session/event", s6, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: back }) });
box6.emit("session/event", s6, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const plan6 = await box6.tools.get("settle_plan").execute({ root: ws }, { session: s6 });
const applied6 = await box6.tools.get("settle_apply").execute({ token: plan6.token, root: ws }, { session: s6 });
const goneAfterMove = !fs.existsSync(back) && applied6.moved >= 1;
box6.emit("session/event", s6, { type: "tool/call", turn: 2, step: 1, name: "read", arguments: JSON.stringify({ path: back }) });
box6.emit("session/event", s6, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
const cameBack = fs.existsSync(back);
const audit6 = await box6.tools.get("settle_audit").execute({ root: ws }, { session: s6 });
// 回收门（0.3.0）：31 天前的批次 dry-run 不删、真删才删
const oldDate = new Date(Date.now() - 31 * 86400000);
const p2 = (n) => String(n).padStart(2, "0");
const oldStamp = `${oldDate.getFullYear()}${p2(oldDate.getMonth() + 1)}${p2(oldDate.getDate())}-${p2(oldDate.getHours())}${p2(oldDate.getMinutes())}${p2(oldDate.getSeconds())}`;
const oldDir = path.join(ws, "_trash", oldStamp);
fs.mkdirSync(oldDir, { recursive: true });
const oldFile = path.join(oldDir, "ancient.tmp");
fs.writeFileSync(oldFile, "0123456789");
fs.writeFileSync(path.join(oldDir, "manifest.json"), JSON.stringify([{
  name: "ancient.tmp", from: pj(path.join(ws, "_work", "ancient.tmp")), to: pj(oldFile),
  size: 10, sha256: shaOfFile(oldFile), result: "moved",
}]), "utf8");
const { ctx: ctx7, box: box7 } = makeCtx();
mod.apply(ctx7, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, sessionIdleHours: 0, autoPurge: true, trashRetentionDays: 30, stateDir: path.join(home, "settle7") });
const s7 = { id: "s7", meta: { cwd: ws } };
const purgeDry = await box7.tools.get("settle_purge").execute({ dryRun: true, root: ws }, { session: s7 });
const aliveAfterDry = fs.existsSync(oldFile);
// 两阶段：第一次真跑只打 .expired 标记，第二次才真删
const purgeMark = await box7.tools.get("settle_purge").execute({ dryRun: false, root: ws }, { session: s7 });
const markedOnly = fs.existsSync(oldFile) && purgeMark.purged.some((x) => x.expired);
// 0.4.14：打标记的那一轮 files=0，不记 t:"purge" —— 只有真删才进审计台账
const ledgerPurgeRows = () => {
  try {
    return fs.readFileSync(path.join(home, "settle7", "ledger.jsonl"), "utf8")
      .split("\n").filter(Boolean)
      .filter((l) => { try { return JSON.parse(l).t === "purge"; } catch { return false; } });
  } catch { return []; }
};
const purgeRowsAfterMark = ledgerPurgeRows().length;
// 孤儿：目录里有、manifest 没列（模拟崩在 rename 与写 manifest 之间）
const orphanFile = path.join(oldDir, "orphan.tmp");
fs.writeFileSync(orphanFile, "lost");
const purgeReal = await box7.tools.get("settle_purge").execute({ dryRun: false, root: ws }, { session: s7 });
const purgeRowsAfterReal = ledgerPurgeRows().length;


const dirEmptyOrGone = !fs.existsSync(oldDir) || fs.readdirSync(oldDir).length === 0;
const goneAfterPurge = !fs.existsSync(oldFile) && dirEmptyOrGone;
const purgeLogPath = path.join(home, "settle7", "purge.log");
const purgeLog = fs.existsSync(purgeLogPath);
const purgeLogText = purgeLog ? fs.readFileSync(purgeLogPath, "utf8") : "";
const orphanGone = !fs.existsSync(orphanFile);

// P1（0.4.1）：落地前复验 —— 计划生成后文件被改动，就不许按旧名单搬
const { ctx: ctx8, box: box8 } = makeCtx();
mod.apply(ctx8, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, sessionIdleHours: 0, stateDir: path.join(home, "settle8") });
const s8 = { id: "s8", meta: { cwd: ws } };
box8.emit("session/created", s8);
const mutable = put("_work/mutable.tmp", "original");
box8.emit("session/event", s8, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: mutable }) });
box8.emit("session/event", s8, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const plan8 = await box8.tools.get("settle_plan").execute({ root: ws }, { session: s8 });
const hasSnap = Boolean(plan8.g4.find((x) => x.path === pj(mutable))?.snap);
fs.appendFileSync(mutable, "-changed-after-plan");          // 计划之后被改
const applyStale = await box8.tools.get("settle_apply").execute({ token: plan8.token, root: ws }, { session: s8 });
// 0.4.9 起这条断言不再依赖「计划里只有一行」：workdir-bulk 通路会把同一个 workspace 里
// 别的 _work 文件也列进来，所以 moved 可以是 >0。它真正要保的是「改动过的那份没被搬」——
// 于是直接查两件事：复验把它报成 stale，且它没出现在这一批的 manifest 里。
const staleManPath = applyStale.batch ? path.join(ws, "_trash", applyStale.batch, "manifest.json") : null;
const staleRows = staleManPath && fs.existsSync(staleManPath) ? JSON.parse(fs.readFileSync(staleManPath, "utf8")) : [];
const staleSkipped = (applyStale.stalePlan || []).some((x) => x.path === pj(mutable)) &&
  fs.existsSync(mutable) &&
  !staleRows.some((r) => String(r.from || "").replace(/\\/g, "/") === pj(mutable));
const stillThere = fs.existsSync(mutable);
const audit8 = await box8.tools.get("settle_audit").execute({ root: ws }, { session: s8 });
const warnVisible = Array.isArray(audit8.warnings) && audit8.warnings.some((w) => w.kind === "stale-apply");

// 0 字节的可弃扩展名 → G3（可能是云同步占位桩，也可能是空产物）
const zeroFile = put("_work/empty-probe.tmp", "");
box8.emit("session/event", s8, { type: "tool/call", turn: 2, step: 1, name: "write", arguments: JSON.stringify({ file_path: zeroFile }) });
box8.emit("session/event", s8, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
const plan8b = await box8.tools.get("settle_plan").execute({ root: ws }, { session: s8 });
const zeroIsG3 = plan8b.g3.some((x) => x.path === pj(zeroFile) && x.why === "zero-byte");


// 0.4.4：G3 的自动出口（不再要人点名）+ runSettle 内部预算
const { ctx: ctx9, box: box9 } = makeCtx();
mod.apply(ctx9, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, sessionIdleHours: 0, g3AutoHours: 168, maxFilesPerRun: 1, stateDir: path.join(home, "settle9") });
const s9 = { id: "s9", meta: { cwd: ws } };
box9.emit("session/created", s9);
// 8 天前的双栖扩展名（png）：默认 G3，但过了 g3AutoHours 应自动进 G4
const oldPng = put("_work/old-figure.png", "png-bytes");
const eightDays = Date.now() / 1000 - 8 * 86400;
fs.utimesSync(oldPng, eightDays, eightDays);
// 两个过 48h 的普通过程件，用来撞 maxFilesPerRun=1 的预算
const b1 = put("_work/budget-a.tmp", "a");
const b2 = put("_work/budget-b.tmp", "b");
for (const p of [b1, b2]) { const t = Date.now() / 1000 - 5 * 86400; fs.utimesSync(p, t, t); }
for (const [i, p] of [oldPng, b1, b2].entries()) {
  box9.emit("session/event", s9, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: p }) });
}
box9.emit("session/event", s9, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const plan9 = await box9.tools.get("settle_plan").execute({ root: ws }, { session: s9 });
// 用两个配置验证边界两侧：g3AutoHours=0 → 自动进 G4；默认 168 → 留在 G3 且带 autoAfter
const { ctx: ctx9b, box: box9b } = makeCtx();
mod.apply(ctx9b, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, sessionIdleHours: 0, g3AutoHours: 0, stateDir: path.join(home, "settle9") });
const plan9b = await box9b.tools.get("settle_plan").execute({ root: ws }, { session: s9 });
const pngAuto = plan9b.g4.some((x) => x.path === pj(oldPng) && String(x.why).startsWith("delayed-auto/"));
const pngWaiting = plan9.g3.some((x) => x.path === pj(oldPng) && Boolean(x.autoAfter));
const apply9 = await box9.tools.get("settle_apply").execute({ token: plan9.token, root: ws }, { session: s9 });
const budgetWorked = apply9.ok && apply9.moved === 1 && /budget/.test(String(apply9.output || ""));

// ── 可注入时钟（0.4.5）：48h / 168h / 30d 三条闸门在真实时间下造不出来 ─────────
// 为什么必须能注入：年龄取 max(mtime, ctime, atime)，而 utimes 改不了 ctime，
// 所以「造一个 8 天前的文件」在真实时间下做不到；以前的测试全靠把
// cooldownHours / autoMoveHours / g3AutoHours 设成 0 绕过闸门，边界从没被钉住。
// 这里把 now 钉到未来时间戳，ageH 自然变大，闸门两侧都能精确测。
// 独立 workspace（wsc）：不往共享的 ws 里加文件，否则会打乱上面那些检查的计数。
const wsc = path.join(tmp, "wsc");
fs.mkdirSync(path.join(wsc, "_work"), { recursive: true });
const putC = (rel, body) => {
  const p = path.join(wsc, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);           // mtime = 真实现在，靠注入时钟把它变「老」
  return p;
};
const H = 3600000, DAY = 86400000;
const BASE = Date.now();
const stampOf = (d) => {
  const q = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${q(d.getMonth() + 1)}${q(d.getDate())}-${q(d.getHours())}${q(d.getMinutes())}${q(d.getSeconds())}`;
};
const tierC = (p0, plan) => {
  const p = pj(p0);
  for (const [k, list] of [["G1", plan.g1], ["G2", plan.g2], ["G3", plan.g3], ["G4", plan.g4]]) {
    const hit = list.find((x) => x.path === p);
    if (hit) return { s: `${k}:${hit.why}`, why: hit.why, row: hit };
  }
  return { s: "none" };
};
let clockSeq = 0;
// 起一个注入时钟的实例：session/created → write → turn/end(completed) → settle_plan
const withClock = async (file, nowArg, overrides = {}) => {
  const { ctx: c, box: b } = makeCtx();
  const id = `sc${++clockSeq}`;
  mod.apply(c, {
    enabled: true, dryRun: false, autoApply: false, autoPurge: false,
    cooldownHours: 2, sessionIdleHours: 0, readGraceHours: 0,
    autoMoveHours: 48, g3AutoHours: 168, trashRetentionDays: 30,
    stateDir: path.join(home, `clockstate${clockSeq}`), now: nowArg, ...overrides,
  });
  const s = { id, meta: { cwd: wsc } };
  b.emit("session/created", s);
  b.emit("session/event", s, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: file }) });
  b.emit("session/event", s, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
  const plan = await b.tools.get("settle_plan").execute({ root: wsc }, { session: s });
  return { plan, box: b, session: s };
};

// ① 48h 闸门：同一个文件、同一份台账，只换时钟
const c48 = putC("_work/clock48.tmp", "clock-me");
const w49 = await withClock(c48, BASE + 49 * H);
const w47 = await withClock(c48, BASE + 47 * H);
const w1h = await withClock(c48, BASE + 1 * H);
const t49 = tierC(c48, w49.plan).s;
const t47 = tierC(c48, w47.plan).s;
const t1h = tierC(c48, w1h.plan).s;

// ② 168h（G3 自动出口）：两栖扩展名，167h 还在等、169h 已自动搬
const c168 = putC("_work/c168.png", "png-bytes");
const w167 = await withClock(c168, BASE + 167 * H);
const w169 = await withClock(c168, BASE + 169 * H);
const r167 = tierC(c168, w167.plan);
const r169 = tierC(c168, w169.plan);
const autoAfterMs = Date.parse(r167.row?.autoAfter || "");
const autoAfterOk = Number.isFinite(autoAfterMs) && Math.abs(autoAfterMs - (BASE + 168 * H)) <= 2000;
const delayedAuto = r169.s.startsWith("G4:") && String(r169.why || "").startsWith("delayed-auto/");

// ③ 30 天回收门：造一批「真实现在」的批次，用注入时钟把它变成 29 天 / 31 天前
const cBatch = stampOf(new Date(BASE));
const cDir = path.join(wsc, "_trash", cBatch);
fs.mkdirSync(cDir, { recursive: true });
const cFile = path.join(cDir, "clock-ancient.tmp");
fs.writeFileSync(cFile, "0123456789");
fs.writeFileSync(path.join(cDir, "manifest.json"), JSON.stringify([{
  name: "clock-ancient.tmp", from: pj(path.join(wsc, "_work", "clock-ancient.tmp")), to: pj(cFile),
  size: 10, sha256: shaOfFile(cFile), result: "moved",
}]), "utf8");
const purger = (nowArg, tag) => {
  const { ctx: c, box: b } = makeCtx();
  mod.apply(c, {
    enabled: true, dryRun: false, autoApply: false, autoPurge: false,
    trashRetentionDays: 30, stateDir: path.join(home, `clockpurge-${tag}`), now: nowArg,
  });
  const ps = { id: `scp-${tag}` };
  return (args) => b.tools.get("settle_purge").execute({ ...args, root: wsc }, { session: ps });
};
const purge29 = purger(BASE + 29 * DAY, "d29");
const purge31 = purger(BASE + 31 * DAY, "d31");
const dry29 = await purge29({ dryRun: true });
const dry31 = await purge31({ dryRun: true });
const gateOk = dry29.purged.length === 0 && dry31.purged.length === 1 && fs.existsSync(cFile);
const mark31 = await purge31({ dryRun: false });
const markedClock = fs.existsSync(cFile) && (mark31.purged || []).some((x) => x.expired === true);
const real31 = await purge31({ dryRun: false });
const goneClock = !fs.existsSync(cFile) && real31.files >= 1;

// ④ 执行器时钟：settle_apply 的批次名和 movedAt 必须跟注入时钟，不是真实时间
const T = BASE + 50 * H;
const cApply = putC("_work/clock-apply.tmp", "apply-clock");
const wApply = await withClock(cApply, T);
const applyClock = await wApply.box.tools.get("settle_apply").execute({ token: wApply.plan.token, root: wsc }, { session: wApply.session });
const expBatch = stampOf(new Date(T));
const cMan = path.join(wsc, "_trash", applyClock.batch || "none", "manifest.json");
const cRow = fs.existsSync(cMan) ? JSON.parse(fs.readFileSync(cMan, "utf8")).find((x) => x.name === "clock-apply.tmp") : null;
const executorClockOk = applyClock.ok === true && applyClock.batch === expBatch && cRow?.movedAt === new Date(T).toISOString();

// ⑤ 观测：注入了时钟的实例能看出来（生产留空 = false）
const statusClock = await w49.box.tools.get("settle_status").execute({ root: wsc }, { session: w49.session });
const clockObservable = statusClock.clockInjected === true && statusBefore.clockInjected === false;
console.log(`  clock: ${JSON.stringify({ t49, t47, t1h, g3: r167.s, g4: r169.why, purge: [dry29.purged.length, dry31.purged.length], batch: applyClock.batch, injected: statusClock.clockInjected })}`);

// ── A2（0.4.6）：G1 的 git 豁免只认 HEAD 已提交 ──────────────────
// 以前用 ls-files（= 索引），一次误 git add 就把构建产物变成永久豁免；
// 现在：HEAD 里有 → G1；只有索引里有 → G2（不搬，但也不是豁免）。
// 每个阶段用独立实例 = 独立 judge 缓存（缓存 60s，同一实例里改仓库看不到）。
const gitAt = (root, ...a) => {
  try {
    return execFileSync("git", ["-C", root, "-c", "user.email=a@b", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a],
      { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
  } catch { return ""; }
};
const putAt = (root, rel, body) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  return p;
};
// 在任意 root 上灌 write 事件 + turn/end，再出一份计划
const planIn = async (root, files, stateName, overrides = {}) => {
  const { ctx: c, box: b } = makeCtx();
  mod.apply(c, {
    enabled: true, dryRun: false, autoApply: false, autoPurge: false,
    cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0,
    ...overrides, stateDir: path.join(home, stateName),
  });
  const s = { id: stateName, meta: { cwd: root } };
  b.emit("session/created", s);
  files.forEach((f, i) => b.emit("session/event", s, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: f }) }));
  b.emit("session/event", s, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
  const plan = await b.tools.get("settle_plan").execute({ root }, { session: s });
  return { plan, box: b, session: s };
};

const wgit = path.join(tmp, "wgit");
fs.mkdirSync(path.join(wgit, "_work"), { recursive: true });
gitAt(wgit, "init", "-q");
const gCommitted = putAt(wgit, "_work/committed.tmp", "committed");
const gStaged = putAt(wgit, "_work/staged.tmp", "staged");
gitAt(wgit, "add", "_work/committed.tmp");
gitAt(wgit, "commit", "-q", "-m", "one");
gitAt(wgit, "add", "_work/staged.tmp");
const gitP1 = await planIn(wgit, [gCommitted, gStaged], "settle-git1");
const g1Committed = tierC(gCommitted, gitP1.plan).s;
const g2Staged = tierC(gStaged, gitP1.plan).s;
// 提交之后（新实例 = 新缓存）应当升到 G1
gitAt(wgit, "commit", "-q", "-m", "two");
const gitP2 = await planIn(wgit, [gStaged], "settle-git2");
const g1AfterCommit = tierC(gStaged, gitP2.plan).s;
const gitStatus = await gitP2.box.tools.get("settle_status").execute({ root: wgit }, { session: gitP2.session });
// 只 init、没有 HEAD 的空仓库：add 过也不算豁免
const wgit2 = path.join(tmp, "wgit2");
fs.mkdirSync(path.join(wgit2, "_work"), { recursive: true });
gitAt(wgit2, "init", "-q");
const gEmpty = putAt(wgit2, "_work/added.tmp", "added");
gitAt(wgit2, "add", ".");
const gitP3 = await planIn(wgit2, [gEmpty], "settle-git3");
const g2NoHead = tierC(gEmpty, gitP3.plan).s;

// ── A5（0.4.6）：token 一次性 / 重入保护 ────────────────────────
const wa = path.join(tmp, "wa");
fs.mkdirSync(path.join(wa, "_work"), { recursive: true });
const tokDir = path.join(home, "settle-token");
const { ctx: ctxT, box: boxT } = makeCtx();
mod.apply(ctxT, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0, stateDir: tokDir,
});
const sT = { id: "st", meta: { cwd: wa } };
boxT.emit("session/created", sT);
const wTok1 = putAt(wa, "_work/tok1.tmp", "t1");
boxT.emit("session/event", sT, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: wTok1 }) });
boxT.emit("session/event", sT, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const tokPlan1 = await boxT.tools.get("settle_plan").execute({ root: wa }, { session: sT });
const tokApply1 = await boxT.tools.get("settle_apply").execute({ token: tokPlan1.token, root: wa }, { session: sT });
const tokApply2 = await boxT.tools.get("settle_apply").execute({ token: tokPlan1.token, root: wa }, { session: sT });
// 错 token 走不到执行，不该占额度
const tokBad = await boxT.tools.get("settle_apply").execute({ token: "deadbeefdeadbeef", root: wa }, { session: sT });
// 重跑 settle_plan 拿新 token，必须还能正常应用
const wTok2 = putAt(wa, "_work/tok2.tmp", "t2");
boxT.emit("session/event", sT, { type: "tool/call", turn: 2, step: 1, name: "write", arguments: JSON.stringify({ file_path: wTok2 }) });
boxT.emit("session/event", sT, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
const tokPlan2 = await boxT.tools.get("settle_plan").execute({ root: wa }, { session: sT });
const tokApply3 = await boxT.tools.get("settle_apply").execute({ token: tokPlan2.token, root: wa }, { session: sT });
// 重启模拟：新实例读同一份 token-used.json
const { ctx: ctxT2, box: boxT2 } = makeCtx();
mod.apply(ctxT2, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, autoMoveHours: 0, stateDir: tokDir,
});
const tokRestart = await boxT2.tools.get("settle_apply").execute({ token: tokPlan1.token, root: wa }, { session: { id: "st2", meta: { cwd: wa } } });
const usedFile = path.join(tokDir, "token-used.json");
const usedRows = fs.existsSync(usedFile) ? JSON.parse(fs.readFileSync(usedFile, "utf8")) : [];
const tokOnce = tokApply1.ok === true && tokApply1.moved >= 1 && tokApply2.ok === false && /用过/.test(String(tokApply2.error));
const tokNoSideEffect = (tokApply2.stalePlan || []).length === 0 && !tokApply2.moved;
const tokReplan = tokPlan2.token !== tokPlan1.token && tokApply3.ok === true && tokApply3.moved >= 1;
const tokFileOk = fs.existsSync(usedFile) && Array.isArray(usedRows) && usedRows.length >= 1 && usedRows.length <= 50;
const tokBadNotCounted = tokBad.ok === false && !usedRows.some((x) => x.token === "deadbeefdeadbeef");
const tokRestartBlocked = tokRestart.ok === false && /用过/.test(String(tokRestart.error));

// ── D13（0.4.6）：静默失败写进 last-check.txt，但不进上下文 ──────────
const checkPath8 = path.join(home, "settle8", "last-check.txt");
fs.rmSync(checkPath8, { force: true });   // 先删掉：确认下面这行是 session/created 自己写的
const s8w = { id: "s8-warn", meta: { cwd: ws } };
box8.emit("session/created", s8w);
const checkWarnText = fs.readFileSync(checkPath8, "utf8");
const d13WarnInFile = checkWarnText.includes("⚠");
const d13NotInContext = !(box8.noteProvider ? box8.noteProvider.text({}) : "").includes("⚠");
// 没有 warn 的实例：文件里不该有 ⚠
const cleanDir = path.join(home, "settle-d13clean");
const { ctx: ctxC, box: boxC } = makeCtx();
mod.apply(ctxC, { enabled: true, dryRun: false, autoApply: false, stateDir: cleanDir });
boxC.emit("session/created", { id: "sc-clean", meta: { cwd: ws } });
const cleanCheckText = fs.readFileSync(path.join(cleanDir, "last-check.txt"), "utf8");
const d13CleanNoWarn = !cleanCheckText.includes("⚠");
console.log("  a2a5d13: " + JSON.stringify({ git: [g1Committed, g2Staged, g1AfterCommit, g2NoHead], gitExempt: gitStatus.gitExempt, tok: [tokApply1.moved, tokApply2.error, usedRows.length, tokRestart.error], d13: checkWarnText.trim().split("\n").slice(0, 2) }));

// ── A4（0.4.7）：云占位桩真检测（注入假探针，不依赖本机真有 OneDrive）─────────
const attrsMod = await import(pathToFileURL(path.join(here, "..", "attrs.mjs")).href);
const wcloud = path.join(tmp, "wcloud");
fs.mkdirSync(path.join(wcloud, "_work"), { recursive: true });
const cf1 = putAt(wcloud, "_work/stub1.tmp", "stub-bytes");
const cf2 = putAt(wcloud, "_work/plain1.tmp", "plain-bytes");
// 探针收到的是 norm() 后的路径（正斜杠），所以键直接用回调给的值
const fakeStub = (paths) => new Map(paths.map((p) => [p, String(p).endsWith("stub1.tmp") ? "Offline, ReparsePoint" : "Archive"]));
const cloudDir = path.join(home, "settle-cloud");
const { ctx: ctxCl, box: boxCl } = makeCtx();
mod.apply(ctxCl, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0,
  stateDir: cloudDir, attrProbeOverride: fakeStub,
});
const sCl = { id: "sc-cloud", meta: { cwd: wcloud } };
boxCl.emit("session/created", sCl);
[cf1, cf2].forEach((f, i) => boxCl.emit("session/event", sCl, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: f }) }));
boxCl.emit("session/event", sCl, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const planCl = await boxCl.tools.get("settle_plan").execute({ root: wcloud }, { session: sCl });
const applyCl = await boxCl.tools.get("settle_apply").execute({ token: planCl.token, root: wcloud }, { session: sCl });
const cloudMovedOne = applyCl.moved === 1 && fs.existsSync(cf1) && !fs.existsSync(cf2);
const cloudSkipped = (applyCl.placeholders || []).map((x) => String(x).replace(/\\/g, "/")).includes(pj(cf1));
const auditCl = await boxCl.tools.get("settle_audit").execute({ root: wcloud }, { session: sCl });
const cloudWarn = (auditCl.warnings || []).some((w) => w.kind === "cloud-placeholder");
// ② 缓存：只记命中的占位桩；下一个实例（真探针，plan 时不 spawn）直接判 G1
const cacheFile = path.join(cloudDir, "attrs-cache.json");
const cacheRows = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {};
const cacheHasStub = Boolean(cacheRows[pj(cf1)]);
const cacheNoPlain = !cacheRows[pj(cf2)];
const { ctx: ctxCl2, box: boxCl2 } = makeCtx();
mod.apply(ctxCl2, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, autoMoveHours: 0, stateDir: cloudDir,
});
const planCl2 = await boxCl2.tools.get("settle_plan").execute({ root: wcloud }, { session: { id: "sc-cloud2", meta: { cwd: wcloud } } });
const stubIsG1 = tierC(cf1, planCl2).s === "G1:cloud-placeholder";
// ④ 探针返回 null（失败）→ 完全退回旧行为：0 字节可弃扩展名仍 G3，其它照搬
const wfall = path.join(tmp, "wfall");
fs.mkdirSync(path.join(wfall, "_work"), { recursive: true });
const zf = putAt(wfall, "_work/empty-probe.tmp", "");
const nf = putAt(wfall, "_work/normal1.tmp", "normal");
const { ctx: ctxFa, box: boxFa } = makeCtx();
mod.apply(ctxFa, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0,
  stateDir: path.join(home, "settle-fall"), attrProbeOverride: () => null,
});
const sFa = { id: "sc-fall", meta: { cwd: wfall } };
boxFa.emit("session/created", sFa);
[zf, nf].forEach((f, i) => boxFa.emit("session/event", sFa, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: f }) }));
boxFa.emit("session/event", sFa, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const planFa = await boxFa.tools.get("settle_plan").execute({ root: wfall }, { session: sFa });
const faZeroG3 = (planFa.g3 || []).some((x) => x.path === pj(zf) && x.why === "zero-byte");
const applyFa = await boxFa.tools.get("settle_apply").execute({ token: planFa.token, root: wfall }, { session: sFa });
const nullFallbackOk = faZeroG3 && applyFa.moved === 1 && !fs.existsSync(nf) && fs.existsSync(zf);
// ⑤ 真探针（会真 spawn pwsh）：普通文件应带 Archive，且中文路径不许乱码
const realFile = path.join(here, "..", "attrs.mjs");
const realMap = attrsMod.probeAttributes([realFile]);
const realAttrs = realMap && realMap.size ? [...realMap.entries()][0] : null;
const realProbeOk = Boolean(realAttrs) && /Archive/i.test(String(realAttrs[1])) && realAttrs[0] === pj(realFile);
console.log("  a4: " + JSON.stringify({ moved: applyCl.moved, placeholders: applyCl.placeholders, cache: Object.keys(cacheRows).length, stubIsG1, nullFallback: nullFallbackOk, real: realAttrs }));

// ── A3（0.4.7）：还原保留时间戳（同卷 rename / 跨卷 copy / ACL 如实报 / 失败不丢源）──
const wres = path.join(tmp, "wres");
fs.mkdirSync(path.join(wres, "_work"), { recursive: true });
const RM = Date.parse("2026-02-03T04:05:06.000Z");
const mkTimed = (root, rel, body) => {
  const p = putAt(root, rel, body);
  fs.utimesSync(p, new Date(RM), new Date(RM));
  return p;
};
const res1 = mkTimed(wres, "_work/keep-a.tmp", "KA");
const res2 = mkTimed(wres, "_work/keep-b.tmp", "KB");
const { ctx: ctxR, box: boxR } = makeCtx();
mod.apply(ctxR, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0,
  stateDir: path.join(home, "settle-restore"),
});
const sR = { id: "sc-res", meta: { cwd: wres } };
boxR.emit("session/created", sR);
[res1, res2].forEach((f, i) => boxR.emit("session/event", sR, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: f }) }));
boxR.emit("session/event", sR, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const planR = await boxR.tools.get("settle_plan").execute({ root: wres }, { session: sR });
const applyR = await boxR.tools.get("settle_apply").execute({ token: planR.token, root: wres }, { session: sR });
const manR = path.join(wres, "_trash", applyR.batch || "none", "manifest.json");
const rowsR = fs.existsSync(manR) ? JSON.parse(fs.readFileSync(manR, "utf8")).filter((x) => x.result === "moved") : [];
const rowRes1 = rowsR.find((x) => x.name === "keep-a.tmp");
const restoreR = await boxR.tools.get("settle_restore").execute({ batch: applyR.batch, root: wres }, { session: sR });
const mtRestored = fs.statSync(res1).mtimeMs;
const renameOk = restoreR.restored.length === 2 && Math.abs(mtRestored - RM) <= 2;
// ②③ 跨卷路径 + ACL 如实报：同一个 stateDir 新实例，restoreForceCopy
const res3 = mkTimed(wres, "_work/copy-a.tmp", "CA");
const res4 = mkTimed(wres, "_work/copy-b.tmp", "CB");
const { ctx: ctxRc, box: boxRc } = makeCtx();
mod.apply(ctxRc, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 0, autoMoveHours: 0,
  stateDir: path.join(home, "settle-restore2"), restoreForceCopy: true,
});
const sRc = { id: "sc-res2", meta: { cwd: wres } };
boxRc.emit("session/created", sRc);
[res3, res4].forEach((f, i) => boxRc.emit("session/event", sRc, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: f }) }));
boxRc.emit("session/event", sRc, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const planRc = await boxRc.tools.get("settle_plan").execute({ root: wres }, { session: sRc });
const applyRc = await boxRc.tools.get("settle_apply").execute({ token: planRc.token, root: wres }, { session: sRc });
const manRc = path.join(wres, "_trash", applyRc.batch || "none", "manifest.json");
const rowsRc = fs.existsSync(manRc) ? JSON.parse(fs.readFileSync(manRc, "utf8")).filter((x) => x.result === "moved") : [];
const rowCopyA = rowsRc.find((x) => x.name === "copy-a.tmp");
const rowCopyB = rowsRc.find((x) => x.name === "copy-b.tmp");
fs.writeFileSync(res4, "occupied");   // 占住 copy-b 的原位
const restoreRc = await boxRc.tools.get("settle_restore").execute({ batch: applyRc.batch, root: wres }, { session: sRc });
const stRes3 = fs.statSync(res3);
// copyFile 保留 mtime、不保留 atime（Windows 实测），两个都要对才算真的还原了时间戳
const copyMtimeOk = Math.abs(stRes3.mtimeMs - RM) <= 2 && Math.abs(stRes3.atimeMs - RM) <= 2 && (restoreRc.restored || []).some((x) => x.mode === "copy");
const aclReported = restoreRc.aclNotRestored === true;
const auditRc = await boxRc.tools.get("settle_audit").execute({ root: wres }, { session: sRc });
const aclWarn = (auditRc.warnings || []).some((w) => w.kind === "restore-acl");
// ④ 失败不丢源：目标被占用时那一份必须还在 _trash；源不存在时报结构化原因
const conflictKept = (restoreRc.skipped || []).some((x) => x.why === "target-exists") &&
  fs.existsSync(path.join(wres, "_trash", applyRc.batch || "none", "copy-b.tmp"));
try { fs.unlinkSync(path.join(wres, "_trash", applyRc.batch || "none", "copy-b.tmp")); } catch {}
try { fs.unlinkSync(res4); } catch {}
const restoreAgain = await boxRc.tools.get("settle_restore").execute({ batch: applyRc.batch, root: wres }, { session: sRc });
const missingReported = (restoreAgain.skipped || []).some((x) => x.why === "trash-missing");
console.log("  a3: " + JSON.stringify({ renameMtime: mtRestored === RM, modes: (restoreRc.restored || []).map((x) => x.mode), acl: aclReported, skipped: (restoreRc.skipped || []).map((x) => x.why) }));

// ── B6（0.4.8）：大小写 / 8.3 短名的身份归一 ──────────────────────
// Windows 上 Foo.txt / foo.txt / FOO~1.TXT 是同一个文件；台账记的是模型当时的拼法，
// 判定必须按「同一个文件」算，落到计划里的 path 必须是规范路径（真实大小写）。
const lowerOf = (s) => String(s).toLowerCase().replace(/\\/g, "/");
const rowsFor = (plan, p) => [...plan.g1, ...plan.g2, ...plan.g3, ...plan.g4].filter((x) => lowerOf(x.path) === lowerOf(p));
const wcase = path.join(tmp, "wcase");
fs.mkdirSync(path.join(wcase, "_work"), { recursive: true });
const upFile = putAt(wcase, "_work/CaseName.TMP", "case-body");
const lowSpelling = path.join(wcase, "_work", "casename.tmp");   // 同一个文件的另一种拼法
const { ctx: ctxCase, box: boxCase } = makeCtx();
mod.apply(ctxCase, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 168, autoMoveHours: 0,
  stateDir: path.join(home, "settle-case"),
});
const sCase = { id: "sc-case", meta: { cwd: wcase } };
boxCase.emit("session/created", sCase);
const evCase = (kind, f, step) => boxCase.emit("session/event", sCase, {
  type: "tool/call", turn: 1, step, name: kind === "read" ? "read" : "write",
  arguments: JSON.stringify(kind === "read" ? { path: f } : { file_path: f }),
});
evCase("write", upFile, 1);          // 大写拼法写一次
evCase("write", lowSpelling, 2);     // 小写拼法再写一次（同一个文件）
// 跨拼法的保护：先读后写 → 存量保护；先写后读 → 延保
const preGuard = putAt(wcase, "_work/Guard.One.TMP", "pre");
const selfGuard = putAt(wcase, "_work/Guard.Two.TMP", "self");
evCase("read", path.join(wcase, "_work", "guard.one.tmp"), 3);
evCase("write", preGuard, 4);
evCase("write", selfGuard, 5);
evCase("read", path.join(wcase, "_work", "guard.two.tmp"), 6);
boxCase.emit("session/event", sCase, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const planCase = await boxCase.tools.get("settle_plan").execute({ root: wcase }, { session: sCase });
const caseRows = rowsFor(planCase, upFile);
const caseSingle = caseRows.length === 1;
const caseCanonical = caseRows.length === 1 && caseRows[0].path === pj(upFile);   // realpath 拿回真实大小写
const preWhys = tierC(preGuard, planCase).s;
const selfWhys = tierC(selfGuard, planCase).s;
const crossSpellingGuard = preWhys === "G2:preexisting-referenced" && selfWhys === "G2:recently-read";
// ③ 8.3 短名：取不到就打印原因并跳过（8dot3 生成可能被系统关掉）
const shortNameOf = (p) => {
  try {
    const esc = String(p).replace(/'/g, "''");
    const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;$fso=New-Object -ComObject Scripting.FileSystemObject;" +
      "$fso.GetFile('" + esc + "').ShortPath";
    const out = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script],
      { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!out) return null;
    if (lowerOf(out) === lowerOf(p)) return null;    // 没生成 8.3 名
    return out;
  } catch { return null; }
};
const shortSpelling = shortNameOf(upFile);
let shortRows = -1;
if (shortSpelling) {
  const wShort = await planIn(wcase, [shortSpelling], "settle-short83");
  shortRows = rowsFor(wShort.plan, upFile).length;
}
const shortNameOk = shortSpelling ? shortRows === 1 : true;
if (!shortSpelling) console.log("  b6: 本机取不到 8.3 短名（8dot3 生成可能被关掉）→ ③ 跳过");
// ④ 记忆化不许把「已删除」当成永久命中：同一实例里删掉再重建，必须重新判定
const wmemo = path.join(tmp, "wmemo");
fs.mkdirSync(path.join(wmemo, "_work"), { recursive: true });
const memoFile = putAt(wmemo, "_work/memo.tmp", "first-body");
const { ctx: ctxMemo, box: boxMemo } = makeCtx();
mod.apply(ctxMemo, {
  enabled: true, dryRun: false, autoApply: false, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, autoMoveHours: 0, stateDir: path.join(home, "settle-memo"),
});
const sMemo = { id: "sc-memo", meta: { cwd: wmemo } };
boxMemo.emit("session/created", sMemo);
boxMemo.emit("session/event", sMemo, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: memoFile }) });
boxMemo.emit("session/event", sMemo, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
const memoBefore = rowsFor(await boxMemo.tools.get("settle_plan").execute({ root: wmemo }, { session: sMemo }), memoFile).length;
fs.unlinkSync(memoFile);
const memoGone = rowsFor(await boxMemo.tools.get("settle_plan").execute({ root: wmemo }, { session: sMemo }), memoFile).length;
fs.writeFileSync(memoFile, "second-body");
const memoBack = rowsFor(await boxMemo.tools.get("settle_plan").execute({ root: wmemo }, { session: sMemo }), memoFile).length;
const memoOk = memoBefore === 1 && memoGone === 0 && memoBack === 1;
console.log("  b6: " + JSON.stringify({ case: caseRows.map((x) => x.path), pre: preWhys, self: selfWhys, short: shortSpelling ? shortRows : "skip", memo: [memoBefore, memoGone, memoBack] }));

// ── C11（0.4.8）：util.mjs 纪律守卫 ───────────────────────────
// util 是纯原语层，一旦塞进分级/时限逻辑就变成第二个政策层（判定会分叉、token 会漂）。
// 两条硬断言：源码里不许出现政策词；导出面必须**完全等于**白名单（多一个少一个都红）。
const utilSrcFile = path.join(here, "..", "util.mjs");
const utilLoadedFile = path.join(path.dirname(loadedFrom), "util.mjs");
const utilFiles = [...new Set([utilSrcFile, utilLoadedFile])].filter((f) => fs.existsSync(f));
const UTIL_BANNED = /\bG[1-4]\b|cooldown|autoMove|g3Auto|readGrace|trashRetention|approveMin|tier/;
const utilClean = utilFiles.every((f) => !UTIL_BANNED.test(fs.readFileSync(f, "utf8")));
const UTIL_ALLOWED = ["mb", "mkdirp", "norm", "nowIso", "posix", "resolveNow", "sessionOf", "silent", "stableJSON"];
let utilFaceOk = true;
for (const f of utilFiles) {
  const m = await import(pathToFileURL(f).href);
  if (Object.keys(m).sort().join(",") !== UTIL_ALLOWED.join(",")) utilFaceOk = false;
}
console.log("  c11: " + JSON.stringify({ files: utilFiles.length, clean: utilClean, face: utilFaceOk }));

// ── workdir-bulk（0.4.9）：按目录约定收 _work/** 里的过程件 ──────────
// 关键差异：候选**不要求台账有记录**（历史遗留文件从来没被记过账）；
// 但 judge（G1）/ 引用保护 / 会话空闲 / 48h 年龄 一条都不能少。
// 每个场景一个独立 workspace + 独立实例，互不干扰。
let bulkSeq = 0;
const wsBulk = (name) => {
  const d = path.join(tmp, name);
  fs.mkdirSync(path.join(d, "_work"), { recursive: true });
  return d;
};
const bulkCtx = (root, overrides = {}) => {
  const { ctx: c, box: b } = makeCtx();
  const id = "sb" + (++bulkSeq);
  mod.apply(c, {
    enabled: true, dryRun: false, autoApply: false, autoPurge: false,
    cooldownHours: 2, sessionIdleHours: 0, readGraceHours: 168,
    autoMoveHours: 48, g3AutoHours: 168, bulkDirs: ["_work"],
    stateDir: path.join(home, "bulkstate" + bulkSeq), ...overrides,
  });
  const s = { id, meta: { cwd: root } };
  b.emit("session/created", s);
  const event = (name, args) => b.emit("session/event", s, { type: "tool/call", turn: 1, step: 1, name, arguments: JSON.stringify(args) });
  return {
    box: b,
    session: s,
    plan: () => b.tools.get("settle_plan").execute({ root }, { session: s }),
    apply: (p) => b.tools.get("settle_apply").execute({ token: p.token, root }, { session: s }),
    status: () => b.tools.get("settle_status").execute({ root }, { session: s }),
    read: (f) => event("read", { path: f }),
    write: (f) => event("write", { file_path: f }),
  };
};

// ①②⑧⑨：_work/x.tmp 只在盘上，台账里一个字都没有
const wbulk1 = wsBulk("wbulk1");
const bulkX = putAt(wbulk1, "_work/x.tmp", "bulk-body");
const bLate = bulkCtx(wbulk1, { now: Date.now() + 49 * H });
const planBulkLate = await bLate.plan();
const bEarly = bulkCtx(wbulk1, { now: Date.now() + 47 * H });
const planBulkEarly = await bEarly.plan();
const bOff = bulkCtx(wbulk1, { now: Date.now() + 49 * H, bulkDirs: [] });
const planBulkOff = await bOff.plan();
const statusBulk = await bLate.status();
const bulkLate = tierC(bulkX, planBulkLate).s;
const bulkEarly = tierC(bulkX, planBulkEarly).s;
const bulkOffRows = rowsFor(planBulkOff, bulkX).length;
// ③ 会话活跃（刚有 session/start 事件，sessionIdleHours=6，真时钟）→ 不搬
const wbulk2 = wsBulk("wbulk2");
const bulkY = putAt(wbulk2, "_work/y.tmp", "fresh-body");
const bLive = bulkCtx(wbulk2, { sessionIdleHours: 6 });
const planLive = await bLive.plan();
const bulkLive = tierC(bulkY, planLive).s;
// ④ 交付物扩展名：bulk 不越权
// 0.4.10 起 _work/** 里的 .md 会降 G3（bulk-soft），所以这条改为钉「根目录仍是 G1」——
// 政策只在 bulkDirs 内放宽。根目录文件没有 bulk 通路，靠台账写入事件进候选。
const wbulk3 = wsBulk("wbulk3");
const bulkReport = putAt(wbulk3, "report.md", "# report");
const bRep = bulkCtx(wbulk3, { now: Date.now() + 49 * H });
bRep.write(bulkReport);
const bulkReportWhy = tierC(bulkReport, await bRep.plan()).s;
// ⑤ _keep.txt 命中：*.png → 不动
const wbulk4 = wsBulk("wbulk4");
fs.writeFileSync(path.join(wbulk4, "_keep.txt"), "*.png\n", "utf8");
const bulkShot = putAt(wbulk4, "_work/shot.png", "png");
const bKeep = bulkCtx(wbulk4, { now: Date.now() + 49 * H });
const bulkKeepWhy = tierC(bulkShot, await bKeep.plan()).s;
// ⑥ 台账里 read 过（但没有 write）：仍然永久保护
const wbulk5 = wsBulk("wbulk5");
const bulkLegacy = putAt(wbulk5, "_work/legacy.tmp", "legacy");
const bRef = bulkCtx(wbulk5, { now: Date.now() + 49 * H });
bRef.read(bulkLegacy);
const bulkLegacyWhy = tierC(bulkLegacy, await bRef.plan()).s;
// ⑦ 真搬：两个同名文件同批 → 第二个改名 ~1，内容都在（老脚本就是死在这）
const wbulk6 = wsBulk("wbulk6");
fs.mkdirSync(path.join(wbulk6, "_work", "a"), { recursive: true });
fs.mkdirSync(path.join(wbulk6, "_work", "b"), { recursive: true });
const dupA = putAt(wbulk6, "_work/a/dup.tmp", "AAA");
const dupB = putAt(wbulk6, "_work/b/dup.tmp", "BBB");
const bDup = bulkCtx(wbulk6, { now: Date.now() + 49 * H });
const planDup = await bDup.plan();
const dupTiers = [tierC(dupA, planDup).s, tierC(dupB, planDup).s];
const applyDup = await bDup.apply(planDup);
const dupDir = path.join(wbulk6, "_trash", applyDup.batch || "none");
const dupNames = fs.existsSync(dupDir) ? fs.readdirSync(dupDir).filter((n) => n.startsWith("dup")).sort() : [];
const dupBody = dupNames.map((n) => fs.readFileSync(path.join(dupDir, n), "utf8")).sort().join("|");
const dupSafe = applyDup.moved === 2 && dupNames.length === 2 &&
  dupNames.some((n) => n.includes("~1")) && dupBody === "AAA|BBB";
console.log("  bulk: " + JSON.stringify({ late: bulkLate, early: bulkEarly, live: bulkLive, md: bulkReportWhy, keep: bulkKeepWhy, legacy: bulkLegacyWhy, dup: [applyDup.moved, dupNames], off: bulkOffRows, status: statusBulk.workdirBulk }));

// ── bulkAgeHours（0.4.15）：bulk 通路自己的年龄门槛。默认 48（与 autoMoveHours 一致），
// 可单独调低 —— `_work` 是声明过的过程件区，运行配置（cordis.patch.yml）里本机是 24。
const wbulk7 = wsBulk("wbulk7");
const bulkZ = putAt(wbulk7, "_work/z.tmp", "z-body");
const b24late = bulkCtx(wbulk7, { now: Date.now() + 25 * H, bulkAgeHours: 24 });
const planB24late = await b24late.plan();
const b24early = bulkCtx(wbulk7, { now: Date.now() + 23 * H, bulkAgeHours: 24 });
const planB24early = await b24early.plan();
const b48 = bulkCtx(wbulk7, { now: Date.now() + 25 * H });   // 不传 bulkAgeHours → 默认 48
const planB48 = await b48.plan();
const bulkAgeLate = tierC(bulkZ, planB24late).s;
const bulkAgeEarly = tierC(bulkZ, planB24early).s;
const bulkAgeDefault48 = tierC(bulkZ, planB48).s;
const statusB24 = await b24late.status();
const bulkAgeField = statusB24.bulkAgeHours === 24;
console.log("  bulkAge: " + JSON.stringify({ late: bulkAgeLate, early: bulkAgeEarly, default48: bulkAgeDefault48, field: bulkAgeField }));

// ── bulk-soft + neverDirs 剪枝（0.4.10）────────────────────────
// _work/** 按 AGENTS.md 第 13 条是过程件专用区，所以这底下的 .md / HANDOFF.md 不是交付物：
// 不再是 G1 永久豁免，而是降一档到 G3（bulk-soft/doc-ext），168h 后由机制自己走。
// 根目录的 .md 仍然是 G1（上一条已在钉）。_keep.txt 命中仍是 G1（更高优先）。
const SOFTBASE = Date.now();
const wsoft1 = wsBulk("wsoft1");
const softMd = putAt(wsoft1, "_work/notes.md", "# notes");
const sSoft1 = bulkCtx(wsoft1, { now: SOFTBASE + 49 * H });
const planSoft = await sSoft1.plan();
const softRow = tierC(softMd, planSoft);
const softInG4 = (planSoft.g4 || []).some((x) => x.path === pj(softMd));
const softAutoMs = Date.parse(softRow.row?.autoAfter || "");
const softLateOk = softRow.s === "G3:bulk-soft/doc-ext" && !softInG4 &&
  Number.isFinite(softAutoMs) && Math.abs(softAutoMs - (SOFTBASE + 168 * H)) <= 5000;
const s1Old = bulkCtx(wsoft1, { now: SOFTBASE + 169 * H });
const softOldWhy = tierC(softMd, await s1Old.plan()).s;
const softOldOk = softOldWhy.startsWith("G4:") && /delayed-auto|workdir-bulk/.test(softOldWhy);
const statusSoft = await sSoft1.status();
// HANDOFF.md 在 _work 里：文件名命中也要降 G3，不直接搬
const wsoft2 = wsBulk("wsoft2");
const softHand = putAt(wsoft2, "_work/HANDOFF.md", "# handoff");
const sSoft2 = bulkCtx(wsoft2, { now: SOFTBASE + 49 * H });
const softHandWhy = tierC(softHand, await sSoft2.plan()).s;
// _keep.txt 命中 *.md：keep 优先于 bulk-soft，仍是 G1
const wsoft3 = wsBulk("wsoft3");
fs.writeFileSync(path.join(wsoft3, "_keep.txt"), "*.md\n", "utf8");
const softKeep = putAt(wsoft3, "_work/keepme.md", "# keep");
const sSoft3 = bulkCtx(wsoft3, { now: SOFTBASE + 49 * H });
const softKeepWhy = tierC(softKeep, await sSoft3.plan()).s;
// neverDirs 剪枝：_work/big/node_modules 里 7 万文件那种情况，不进入、不产生候选行
const wsoft4 = wsBulk("wsoft4");
const nmDeep = putAt(wsoft4, "_work/big/node_modules/pkg/x.tmp", "nm");
const realSib = putAt(wsoft4, "_work/big/real.tmp", "real");
const sSoft4 = bulkCtx(wsoft4, { now: SOFTBASE + 49 * H });
const planPrune = await sSoft4.plan();
const nmRows = rowsFor(planPrune, nmDeep).length;
const pruneOk = nmRows === 0;                       // 连 g1 里都不该出现（剪枝，不是判 G1）
const siblingWhy = tierC(realSib, planPrune).s;     // 剪枝不影响同级正常文件
console.log("  soft: " + JSON.stringify({ md: softRow.s, autoAfter: Boolean(softRow.row?.autoAfter), old: softOldWhy, handoff: softHandWhy, keep: softKeepWhy, bulkSoft: statusSoft.bulkSoft, pruned: nmRows, sibling: siblingWhy }));

// ── B1/B2/B3/B6/B8（0.4.11）：回收门的"真数"与 partial ────────────
// 全部用临时 ws，绝不碰真实 _trash（那里有 14 个真实批次）。
const storeMod = await import(pathToFileURL(path.join(here, "..", "store.mjs")).href);
const wsPurge = (name) => { const d = path.join(tmp, name); fs.mkdirSync(path.join(d, "_trash"), { recursive: true }); return d; };
const PURGE_NOW = Date.parse("2026-12-31T00:00:00Z");
const purgeOf = (root, nowArg, dryRun) => storeMod.purgeTrash({ root, stateDir: path.join(tmp, "plog-" + Math.random().toString(36).slice(2)), retentionDays: 30, dryRun: !!dryRun, now: nowArg });

// ① B1：嵌套批次的 files/bytes 必须是递归真数（顶层只有 1 个文件）
const wlist = wsPurge("wlist");
const lBatch = "20261101-000000";
const lDir = path.join(wlist, "_trash", lBatch);
fs.mkdirSync(path.join(lDir, "_work", "task", "sub"), { recursive: true });
fs.writeFileSync(path.join(lDir, "_work", "task", "a.tmp"), "1");
fs.writeFileSync(path.join(lDir, "_work", "task", "sub", "b.tmp"), "22");
fs.writeFileSync(path.join(lDir, "_work", "task", "sub", "c.tmp"), "333");
fs.writeFileSync(path.join(lDir, "_work", "top.tmp"), "4444");
fs.writeFileSync(path.join(lDir, "manifest.json"), "[]", "utf8");
const lRow = (storeMod.listTrashBatches(wlist) || []).find((b) => b.batch === lBatch);
const b1Ok = Boolean(lRow) && lRow.files === 4 && lRow.bytes === 10 && lRow.deep === true;

// ② B3：嵌套孤儿（manifest 没列、在 node_modules 深处）也回收，且**目录真的不存在**
const wgone = wsPurge("wgone");
const gBatch = "20261001-000000";
const gDir = path.join(wgone, "_trash", gBatch);
fs.mkdirSync(path.join(gDir, "_work", "task", "node_modules", "pkg"), { recursive: true });
const gListed = path.join(gDir, "_work", "task", "listed.tmp");
fs.writeFileSync(gListed, "L");
fs.writeFileSync(path.join(gDir, "_work", "task", "node_modules", "pkg", "dep.js"), "DD");
fs.writeFileSync(path.join(gDir, "manifest.json"), JSON.stringify([{
  name: "listed.tmp", from: pj(path.join(wgone, "_work", "task", "listed.tmp")), to: pj(gListed), size: 1, sha256: shaOfFile(gListed), result: "moved",
}]), "utf8");
fs.writeFileSync(path.join(gDir, ".expired"), "x", "utf8");
const gRes = purgeOf(wgone, PURGE_NOW, false);
const nestedGone = gRes.files === 2 && gRes.bytes === 3 && !fs.existsSync(gDir);

// ③ B3：删不干净时不许报 purged（manifest 行指向一个目录 → unlink 必失败），元数据要留着
const wpart = wsPurge("wpart");
const pBatch = "20261002-000000";
const pDir = path.join(wpart, "_trash", pBatch);
fs.mkdirSync(path.join(pDir, "_work", "task"), { recursive: true });
const pFile = path.join(pDir, "_work", "task", "ok.tmp");
fs.writeFileSync(pFile, "ok");
// 造「清不干净」：批次里放一个 junction（不是文件也不是目录 —— walk 扫不到，rmdir 又删不掉）。
// 0.4.13 起 manifest 行没有 sha256 会被 no-checksum 跳过，所以原来「指向目录」的造法不再走删除流程。
const jTarget = path.join(tmp, "junction-target");
fs.mkdirSync(jTarget, { recursive: true });
let junctionOk = true;
try { fs.symlinkSync(jTarget, path.join(pDir, "stuck-junction"), "junction"); } catch { junctionOk = false; }
fs.writeFileSync(path.join(pDir, "manifest.json"), JSON.stringify([
  { name: "ok.tmp", from: pj(path.join(wpart, "_work", "ok.tmp")), to: pj(pFile), size: 2, sha256: shaOfFile(pFile), result: "moved" },
]), "utf8");
fs.writeFileSync(path.join(pDir, ".expired"), "x", "utf8");
const pRes = purgeOf(wpart, PURGE_NOW, false);
const partialOk = junctionOk && !pRes.purged.some((x) => x.batch === pBatch) &&
  pRes.skipped.some((x) => x.batch === pBatch && x.why === "partial") &&
  fs.existsSync(path.join(pDir, "manifest.json")) && fs.existsSync(path.join(pDir, ".expired"));

// ④ B3：partial 之后修好条件再跑 → 真的删掉（不再死循环）
try { fs.unlinkSync(path.join(pDir, "stuck-junction")); } catch {}   // 修好条件：删掉残留的 junction
const pRetry = purgeOf(wpart, PURGE_NOW, false);
const retryOk = pRetry.purged.some((x) => x.batch === pBatch) && !fs.existsSync(pDir);

// ⑤ B3：没有 manifest 但目录非空 → 当孤儿批回收（no-manifest），目录消失
const wnm = wsPurge("wnm");
const nmBatch = "20261003-000000";
const nmDir = path.join(wnm, "_trash", nmBatch);
fs.mkdirSync(path.join(nmDir, "deep", "deeper"), { recursive: true });
fs.writeFileSync(path.join(nmDir, "deep", "deeper", "x.tmp"), "xy");
const nmRes = purgeOf(wnm, PURGE_NOW, false);
const noManifestOk = nmRes.purged.some((x) => x.batch === nmBatch && x.why === "no-manifest") && !fs.existsSync(nmDir);

// ⑥ B2：trashOver30Days 跟 config.trashRetentionDays + 注入时钟走（真 10 天前）
const wret = wsPurge("wret");
const RET_T = Date.parse("2026-06-30T12:00:00Z");
const retStamp = stampOf(new Date(RET_T - 10 * 86400000));
const retDir = path.join(wret, "_trash", retStamp);
fs.mkdirSync(retDir, { recursive: true });
fs.writeFileSync(path.join(retDir, "old.tmp"), "1");
fs.writeFileSync(path.join(retDir, "manifest.json"), JSON.stringify([{
  name: "old.tmp", from: pj(path.join(wret, "_work", "old.tmp")), to: pj(path.join(retDir, "old.tmp")), size: 1, sha256: shaOfFile(path.join(retDir, "old.tmp")), result: "moved",
}]), "utf8");
const auditFor = async (retention, tag) => {
  const { ctx: c, box: b } = makeCtx();
  mod.apply(c, {
    enabled: true, dryRun: false, autoApply: false, autoPurge: false,
    trashRetentionDays: retention, stateDir: path.join(home, "settle-ret-" + tag), now: RET_T,
  });
  return b.tools.get("settle_audit").execute({ root: wret }, { session: { id: "sc-ret-" + tag, meta: { cwd: wret } } });
};
const ret7 = await auditFor(7, "d7");
const ret30 = await auditFor(30, "d30");
const retentionOk = (ret7.trashOver30Days || []).includes(retStamp) &&
  !(ret30.trashOver30Days || []).includes(retStamp) &&
  ret7.trashRetentionDays === 7 && ret30.trashRetentionDays === 30;

// ⑦ B6：只靠 turn/end 自动搬也要计入 moved
const wstat = path.join(tmp, "wstats");
fs.mkdirSync(path.join(wstat, "_work"), { recursive: true });
const { ctx: ctxSt, box: boxSt } = makeCtx();
mod.apply(ctxSt, {
  enabled: true, dryRun: false, autoApply: true, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 168, autoMoveHours: 0,
  stateDir: path.join(home, "settle-b6"),
});
const sSt = { id: "sc-b6", meta: { cwd: wstat } };
boxSt.emit("session/created", sSt);
const statA = putAt(wstat, "_work/stat-a.tmp", "sa");
const statB = putAt(wstat, "_work/stat-b.tmp", "sb");
[statA, statB].forEach((f, i) => boxSt.emit("session/event", sSt, { type: "tool/call", turn: 1, step: i + 1, name: "write", arguments: JSON.stringify({ file_path: f }) }));
boxSt.emit("session/event", sSt, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
await new Promise((r) => setTimeout(r, 120));                 // 自动搬在 promise 链里，等一拍
const auditMoved = await boxSt.tools.get("settle_audit").execute({ root: wstat }, { session: sSt });
const b6MovedOk = auditMoved.moved === 2;
// ⑧ B6：其中一份被读 → 下一轮 turn/end 自动搬回，也要计入 restored
boxSt.emit("session/event", sSt, { type: "tool/call", turn: 2, step: 1, name: "read", arguments: JSON.stringify({ path: statA }) });
boxSt.emit("session/event", sSt, { type: "turn/end", turn: 2, reason: { kind: "completed" } });
await new Promise((r) => setTimeout(r, 120));
const auditRestored = await boxSt.tools.get("settle_audit").execute({ root: wstat }, { session: sSt });
const b6RestoredOk = auditRestored.restored === 1 && fs.existsSync(statA);
// ⑨ B8：回滚完之后结论必须说「已恢复」，不是「已暂停」
const b8Text = String(auditRestored.verdict || "");
const b8Ok = auditRestored.alarm === 0 && auditRestored.regret >= 1 && b8Text.includes("已恢复") && !b8Text.includes("已暂停");
console.log("  purge: " + JSON.stringify({
  list: lRow ? [lRow.files, lRow.bytes, lRow.deep] : null, nested: [gRes.files, gRes.bytes],
  partial: (pRes.skipped || []).map((x) => x.why), retry: !!pRetry.purged.length,
  noManifest: (nmRes.purged || []).map((x) => x.why), retention: [ret7.trashRetentionDays, ret30.trashOver30Days],
  b6: [auditMoved.moved, auditRestored.restored], b8: [auditRestored.alarm, auditRestored.regret, b8Text],
}));

// ── E（0.4.13）：事件契约坏了 → 本会话关闭自动搬/自动 purge/自动回滚 ──────
// 为什么必须关：event.data 形状一变，name/turn 取不到 → 记账静默全空，
// 而 _work 的 bulk 通路**不看台账**，于是在引用保护和交付登记都失效的情况下照样搬 48h 老文件。
const wEv = path.join(tmp, "wevent");
fs.mkdirSync(path.join(wEv, "_work"), { recursive: true });
const evBroken = putAt(wEv, "_work/broken.tmp", "b");
const evGood = putAt(wEv, "_work/good.tmp", "g");
const { ctx: ctxEv, box: boxEv } = makeCtx();
mod.apply(ctxEv, {
  enabled: true, dryRun: false, autoApply: true, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 168, autoMoveHours: 0,
  stateDir: path.join(home, "settle-event"),
});
// ① 坏会话：tool/call 少 name（形状变了）
const sEvBad = { id: "sc-ev-bad", meta: { cwd: wEv } };
boxEv.emit("session/created", sEvBad);
boxEv.emit("session/event", sEvBad, { type: "tool/call", turn: 1, step: 1, arguments: JSON.stringify({ file_path: evBroken }) });
boxEv.emit("session/event", sEvBad, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
await new Promise((r) => setTimeout(r, 150));
const evBrokenKept = fs.existsSync(evBroken);
const auditEv = await boxEv.tools.get("settle_audit").execute({ root: wEv }, { session: sEvBad });
const evContractWarn = (auditEv.warnings || []).some((w) => w.kind === "event-contract-broken");
// ② 同 stateDir 的另一条**正常**会话：照常自动搬（坏的是 per-session，不是全局）
const sEvGood = { id: "sc-ev-good", meta: { cwd: wEv } };
boxEv.emit("session/created", sEvGood);
boxEv.emit("session/event", sEvGood, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: evGood }) });
boxEv.emit("session/event", sEvGood, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
await new Promise((r) => setTimeout(r, 150));
const evGoodMoved = !fs.existsSync(evGood);
// ③ 契约恢复正常（新实例 + 正常事件形状）：不误伤
const evFresh = putAt(wEv, "_work/fresh.tmp", "f");
const { ctx: ctxEv2, box: boxEv2 } = makeCtx();
mod.apply(ctxEv2, {
  enabled: true, dryRun: false, autoApply: true, autoPurge: false,
  cooldownHours: 0, sessionIdleHours: 0, readGraceHours: 168, autoMoveHours: 0,
  stateDir: path.join(home, "settle-event"),
});
const sEvFresh = { id: "sc-ev-fresh", meta: { cwd: wEv } };
boxEv2.emit("session/created", sEvFresh);
boxEv2.emit("session/event", sEvFresh, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: evFresh }) });
boxEv2.emit("session/event", sEvFresh, { type: "turn/end", turn: 1, reason: { kind: "completed" } });
await new Promise((r) => setTimeout(r, 150));
const evFreshMoved = !fs.existsSync(evFresh);
console.log("  event: " + JSON.stringify({ brokenKept: evBrokenKept, warn: evContractWarn, goodMoved: evGoodMoved, freshMoved: evFreshMoved }));


// 0.4.16: _work 下的项目目录整棵保护; 代码类扩展名不再当可弃
const ws10 = path.join(tmp, "ws10");
fs.mkdirSync(ws10, { recursive: true });
const { ctx: ctx10, box: box10 } = makeCtx();
mod.apply(ctx10, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, autoMoveHours: 0, bulkAgeHours: 0, sessionIdleHours: 0, stateDir: path.join(home, "settle10") });
const s10 = { id: "s10", meta: { cwd: ws10 } };
box10.emit("session/created", s10);
const projDir = path.join(ws10, "_work", "proj-a");
fs.mkdirSync(path.join(projDir, "js"), { recursive: true });
const projIndex = path.join(projDir, "index.html");
const projMain = path.join(projDir, "js", "main.js");
fs.writeFileSync(projIndex, "<html></html>");
fs.writeFileSync(projMain, "console.log(1)");
const looseSrc = path.join(ws10, "_work", "loose", "random.js");
fs.mkdirSync(path.dirname(looseSrc), { recursive: true });
fs.writeFileSync(looseSrc, "x");
const probeScript = path.join(ws10, "_work", "loose", "probe-x.mjs");
fs.writeFileSync(probeScript, "x");
const dumpTxt = path.join(ws10, "_work", "loose", "dump.txt");
fs.writeFileSync(dumpTxt, "x");
for (const p of [projIndex, projMain, looseSrc, probeScript, dumpTxt]) {
  const t = Date.now() / 1000 - 5 * 86400;
  fs.utimesSync(p, t, t);
}
const plan10 = await box10.tools.get("settle_plan").execute({ root: ws10 }, { session: s10 });
const tier10 = (p0) => {
  const p = pj(p0);
  for (const [k, list] of [["G1", plan10.g1], ["G2", plan10.g2], ["G3", plan10.g3], ["G4", plan10.g4]]) {
    const hit = list.find((x) => x.path === p || p.startsWith(x.path + "/"));
    if (hit) return k + ":" + hit.why;
  }
  return "none";
};
const projProtected = tier10(projIndex).startsWith("G1:project-dir") && tier10(projMain).startsWith("G1:project-dir");
const looseNotAuto = !tier10(looseSrc).startsWith("G4");
const probeStillAuto = tier10(probeScript).startsWith("G4");
const dumpStillAuto = tier10(dumpTxt).startsWith("G4");
console.log("  dbg proj:", tier10(projIndex), "| main:", tier10(projMain), "| loose.js:", tier10(looseSrc), "| probe.mjs:", tier10(probeScript), "| dump.txt:", tier10(dumpTxt));
const checks = {
  "probe.tmp → G4": tier(probe).startsWith("G4"),
  "自己写又被读的 dump_state.json → G2 recently-read": tier(dumpJ) === "G2:recently-read",
  "交付物 report.md → G1/G2": /^G[12]/.test(tier(report)),
  "未知扩展 data.bin → G3": tier(blob).startsWith("G3:unknown-ext"),
  "图表类两栖扩展名 → G3 要人点名": tier(chart) === "G3:ambiguous-ext",
  "量化：第一轮记下提案": audit1.proposals >= 1 && audit1.regret === 0,
  "量化：提案后被读 → 记成反悔并触发告警": audit2.regret >= 1 && audit2.alarm >= 1,
  "量化：有反悔时结论是暂停": String(audit2.verdict).includes("暂停"),
  "搬走之后被读过 → 自动搬回原位": goneAfterMove && cameBack,
  "回滚后不再计入告警": audit6.alarm === 0,
  "计划后被改动的文件不在搬运名单": staleSkipped,
  "被改动的文件没被搬走": stillThere,
  "静默失败进 warnings": warnVisible,
  "0 字节可弃扩展名降 G3": zeroIsG3,
  "G3 到点后自动进 G4（delayed-auto）": pngAuto,
  "G3 未到点留在 G3 且标出 autoAfter": pngWaiting,
  "单次预算生效（maxFiles=1 只搬 1 个）": budgetWorked,
  "项目目录整棵 G1（index.html + js/）": projProtected,
  "散落的项目源码不直接进 G4": looseNotAuto,
  "命过程件名的脚本没被 G1 豁免（进 G4 的行为见 test/bulk.mjs）": !tier10(probeScript).startsWith("G1"),
  "普通转储没被 G1 豁免（进 G4 的行为见 test/bulk.mjs）": !tier10(dumpTxt).startsWith("G1"),
  "回收门 dry-run 不删": purgeDry.purged.length >= 1 && aliveAfterDry,
  "两阶段：第一次只打 .expired 标记": markedOnly,
  "回收门真删过期批次": purgeReal.files >= 1 && goneAfterPurge,
  "0.4.14 打标记不算 purge（台账 0 行）": purgeRowsAfterMark === 0,
  "0.4.14 真删才记 purge（台账 1 行）": purgeRowsAfterReal === 1,
  "purge.log 留了记录（含被删文件名）": purgeLog && purgeLogText.includes("ancient.tmp"),
  "孤儿文件也被回收门收走": orphanGone && purgeLogText.includes("orphan.tmp"),
  "node_modules → G1": tier(nm).startsWith("G1"),
  "凭据 secret_token → G1": tier(secret).startsWith("G1"),
  "shell 写到的 shot.png → G4": tier(shellOut).startsWith("G4"),
  "命令只提到路径、文件没被改 → G2 shell-no-mutation": tier4(shellEcho) === "G2:shell-no-mutation",
  "开场自检进了上下文": noteBefore.includes("[settle]") && noteBefore.includes("项过程件"),
  "settle_status 带 pendingNote": String(statusBefore.pendingNote || "").includes("[settle]"),
  "并发锁挡住第二次 apply": locked.ok === false && /running/.test(String(locked.error)),
  "错 token 被拒": badToken.ok === false && /token/.test(String(badToken.error)),
  "apply 成功且至少动 3 个": applied.ok === true && applied.moved >= 3,
  "G4 清完、G3 仍待确认（自检不归零）": noteAfterG4.includes("待确认 2"),
  "G3 不点名就不动": g3LeftAlone === true && fs.existsSync(blob) === true,
  "G3 点名后才搬走": appliedG3.ok === true && appliedG3.moved >= 2,
  "批次名可解析": Boolean(appliedG3.batch) && Boolean(batch),
  "全部清完自检归零": noteAfterAll === "",
  "manifest 有 SHA-256": manifestOk,
  "还原搬回 5 项以上（含两个 G3）": restoredCount >= 5,
  "还原后 G3 文件回位": blobBack,
  "还原冲突不覆盖": (restored2.skipped || []).some((x) => x.why === "target-exists") && fs.readFileSync(probe, "utf8") === "new-owner",
  "交付物与依赖全程没动": fs.existsSync(report) && fs.existsSync(nm),
  "dryRun 模式拒绝执行": dryRunApply.ok === false && /dryRun/.test(String(dryRunApply.error)),
  "断网中断的 turn 产物留在 G2": tier3(cutFile) === "G2:interrupted-turn",
  "活会话内的新产物走长冷却": tier3(liveFile) === "G2:session-live-cooldown",
  "存量文件被读过 → 永久保护": tier3(preFile) === "G2:preexisting-referenced",
  "自己写又被读 → 只延保（24h 内不动）": tier3(scratchPy) === "G2:recently-read",
  "注入时钟 +49h → G4（48h 闸门已过）": t49.startsWith("G4:task-delivered"),
  "注入时钟 +47h → G2 warming（48h 闸门未过）": t47 === "G2:warming",
  "注入时钟 +1h → G2 in-cooldown（2h 冷却未过）": t1h === "G2:in-cooldown",
  "168h 未到 → G3 ambiguous-ext 且 autoAfter 跟注入时钟": r167.s === "G3:ambiguous-ext" && autoAfterOk,
  "168h 已过 → G4 且 why 以 delayed-auto/ 开头": delayedAuto,
  "30 天门：+29d 不报、+31d 只报不删（dryRun）": gateOk,
  "30 天门：两阶段（先 .expired，第二次真删）": markedClock && goneClock,
  "执行器时钟：批次名与 movedAt 跟注入时钟": executorClockOk,
  "settle_status 报 clockInjected（注入 true / 不注入 false）": clockObservable,
  "A2 已提交的文件 → G1:git-tracked": g1Committed === "G1:git-tracked",
  "A2 只 git add 没提交 → G2:git-staged-not-committed": g2Staged === "G2:git-staged-not-committed",
  "A2 之后提交 → 升到 G1:git-tracked": g1AfterCommit === "G1:git-tracked",
  "A2 settle_status.gitExempt 数到豁免": gitStatus.gitExempt >= 1,
  "A2 空仓库（无 HEAD）add 过也不算豁免，仍 G2": g2NoHead === "G2:git-staged-not-committed",
  "A5 同一 token 第二次被拒（用过）且第一次真搬": tokOnce,
  "A5 第二次没有新增 stale/skipped": tokNoSideEffect,
  "A5 重跑 settle_plan 拿新 token 能正常应用": tokReplan,
  "A5 token-used.json 落盘且 ≤50 条": tokFileOk,
  "A5 错 token 的失败不进 used 列表": tokBadNotCounted,
  "A5 重启后（新实例读落盘）仍挡重入": tokRestartBlocked,
  "D13 静默失败写进 last-check.txt 但不进上下文": d13WarnInFile && d13NotInContext,
  "D13 没有 warn 时 last-check.txt 不含 ⚠": d13CleanNoWarn,
  "A4 占位桩被剔出搬移（skipped cloud-placeholder）": cloudSkipped && cloudMovedOne,
  "A4 出现 cloud-placeholder warn": cloudWarn,
  "A4 假探针报 Archive → 正常搬走": cloudMovedOne,
  "A4 缓存只记命中的占位桩（Archive 不写）": cacheHasStub && cacheNoPlain,
  "A4 下一个实例靠缓存直接判 G1:cloud-placeholder": stubIsG1,
  "A4 探针返回 null → 退回旧行为（0 字节仍 G3、其它照搬）": nullFallbackOk,
  "A4 真探针读到普通文件带 Archive（含中文路径不乱码）": realProbeOk,
  "A3 同卷还原后 mtime 与 manifest 一致": renameOk,
  "A3 跨卷 copy 还原后 mtime 一致（restoreForceCopy）": copyMtimeOk,
  "A3 跨卷 copy 如实报 aclNotRestored + restore-acl warn": aclReported && aclWarn,
  "A3 还原失败不丢源且给结构化原因": conflictKept && missingReported,
  "B6 同一文件两种大小写 → 计划里只有一行": caseSingle,
  "B6 落到计划的 path 是规范路径（真实大小写）": caseCanonical,
  "B6 跨拼法仍能互相看到（读一个拼法 → 写另一个拼法照样被保护）": crossSpellingGuard,
  "B6 8.3 短名与长名同身份（取不到则跳过并打印原因）": shortNameOk,
  "B6 记忆化不吃掉「删了重建」：删后 0 行、重建后 1 行": memoOk,
  "C11 util.mjs 源码不含分级/时限词": utilClean,
  "C11 util.mjs 导出面完全等于白名单": utilFaceOk,
  "0.4.9 _work 里无台账记录的老文件 → G4:workdir-bulk": bulkLate === "G4:workdir-bulk",
  "0.4.15 bulkAgeHours=24 时 +25h → G4:workdir-bulk": bulkAgeLate === "G4:workdir-bulk",
  "0.4.15 bulkAgeHours=24 时 +23h → G2:warming": bulkAgeEarly === "G2:warming",
  "0.4.15 不传 bulkAgeHours 默认仍是 48（+25h → warming）": bulkAgeDefault48 === "G2:warming",
  "0.4.15 settle_status 暴露 bulkAgeHours": bulkAgeField,
  "0.4.9 只到 47h → G2:warming（bulk 不越过 48h 门槛）": bulkEarly === "G2:warming",
  "0.4.9 会话活跃 → G2:session-live-cooldown": bulkLive === "G2:session-live-cooldown",
  "0.4.9/0.4.10 根目录交付物扩展名仍 G1（政策只在 bulkDirs 内放宽）": bulkReportWhy === "G1:deliverable-ext",
  "0.4.9 _keep.txt 命中 → G1:keep-glob，不进 bulk": bulkKeepWhy === "G1:keep-glob",
  "0.4.9 台账里 read 过仍永久保护（bulk 不绕过引用保护）": bulkLegacyWhy === "G2:preexisting-referenced",
  "0.4.9 同名文件同批搬迁 → 第二个改名 ~1，绝不覆盖": dupSafe,
  "0.4.9 bulkDirs: [] 关掉通路（该文件不进候选）": bulkOffRows === 0,
  "0.4.9 settle_status.workdirBulk 计数正确": statusBulk.workdirBulk === 1,
  "0.4.10 _work 里的 .md → G3 bulk-soft/doc-ext + autoAfter，不在 G4": softLateOk,
  "0.4.10 同一文件到 169h → 自动进 G4（delayed-auto，机制自己走）": softOldOk,
  "0.4.10 _work/HANDOFF.md → G3 bulk-soft（不是 G1 也不是 G4）": softHandWhy === "G3:bulk-soft/doc-ext",
  "0.4.10 _keep.txt 命中 *.md 仍是 G1:keep-glob（keep 优先）": softKeepWhy === "G1:keep-glob",
  "0.4.10 settle_status.bulkSoft 计数正确": statusSoft.bulkSoft === 1,
  "0.4.10 neverDirs 剪枝：node_modules 里的文件连 g1 都不出现": pruneOk,
  "0.4.10 剪枝不影响同级正常文件（real.tmp 仍 G4:workdir-bulk）": siblingWhy === "G4:workdir-bulk",
  "B1 listTrashBatches 递归统计（4 文件 / 10 字节 / deep）": b1Ok,
  "B3 嵌套孤儿被回收且批次目录真的不存在": nestedGone,
  "B3 删不干净 → 不报 purged、记 partial、元数据保留": partialOk,
  "B3 partial 之后修好条件重跑 → 真删（不再死循环）": retryOk,
  "B3 没有 manifest 的非空批次 → no-manifest 回收": noManifestOk,
  "B2 trashOver30Days 跟 trashRetentionDays + 注入时钟走": retentionOk,
  "B6 turn/end 自动搬计入 stats.moved": b6MovedOk,
  "B6 turn/end 自动回滚计入 stats.restored": b6RestoredOk,
  "B8 回滚后 verdict 说「已恢复」而不是「已暂停」": b8Ok,
  "E 契约异常 → 本会话不自动搬（48h 老文件留在原地）": evBrokenKept,
  "E 契约异常 → settle_audit 出现 event-contract-broken": evContractWarn,
  "E 同 stateDir 的正常会话照常自动搬（per-session，不是全局）": evGoodMoved,
  "E 契约恢复正常后不误伤（新实例照常自动搬）": evFreshMoved,
};

let ok = true;
for (const [k, v] of Object.entries(checks)) {
  console.log(`  ${v ? "OK  " : "FAIL"} ${k}`);
  if (!v) ok = false;
}
console.log(ok ? "SELFTEST: PASS" : "SELFTEST: FAIL");
process.exit(ok ? 0 : 1);
