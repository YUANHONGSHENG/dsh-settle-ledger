// 内置执行器（settle-core）单测：不经过插件、不经过 PowerShell，只测移动语义和 manifest 契约。
// 跑法：node "$env:USERPROFILE\.dsh\plugins\settle-ledger\test\executor.mjs"
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await import(pathToFileURL(path.join(here, "..", "settle-core.mjs")).href);
const store = await import(pathToFileURL(path.join(here, "..", "store.mjs")).href);   // purgeTrash 在 store.mjs（settle-core 只管搬运）

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle-core-"));
const ws = path.join(tmp, "ws");
const outside = path.join(tmp, "outside.txt");
fs.mkdirSync(path.join(ws, "_work"), { recursive: true });
const OLD = Date.now() / 1000 - 3 * 86400;
const put = (rel, body = "x") => {
  const p = path.join(ws, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
  fs.utimesSync(p, OLD, OLD);
  return p;
};

const a = put("a.tmp", "AAA");
const b = put("_work/b.log", "BBB");
fs.writeFileSync(outside, "nope");

// 1) 正常搬 2 个 + 拒绝工作区外 + 跳过不存在的
// 同秒合并这一族检查原来靠墙上时钟（跨秒即 flake）；A1 之后可以用注入时钟钉死
const T0 = Date.now();
const r1 = core.moveToTrash({ root: ws, paths: [a, b, outside, path.join(ws, "ghost.tmp")], now: T0 });
const goneAfterMove = !fs.existsSync(a) && !fs.existsSync(b);
const manPath = path.join(ws, "_trash", r1.batch, "manifest.json");
const man = JSON.parse(fs.readFileSync(manPath, "utf8"));
const moved = man.filter((x) => x.result === "moved");
const skipped = man.filter((x) => x.result === "skipped");

// 2) 同一批再搬一次（模拟同秒合并）：manifest 必须累加，不能覆盖
const c = put("c.tmp", "CCC");
const r2 = core.moveToTrash({ root: ws, paths: [c], now: T0 });   // 与 r1 同一时钟 = 同一批次目录
const afterMerge = JSON.parse(fs.readFileSync(manPath, "utf8")).filter((x) => x.result === "moved").length;

// 3) 同名冲突：_trash 里已有同名文件，不能覆盖，要换名
const d1 = put("dup.tmp", "first");
core.moveToTrash({ root: ws, paths: [d1], now: T0 + 1000 });
const d2 = put("dup.tmp", "second");
const r3 = core.moveToTrash({ root: ws, paths: [d2], now: T0 + 1000 });
const dupFiles = fs.readdirSync(path.join(ws, "_trash", r3.batch)).filter((f) => f.startsWith("dup"));

// 4) 还原：按 manifest 的 from/to 搬回，已被占位的跳过
const back = core.readManifest(path.join(ws, "_trash", r1.batch));
let restored = 0;
const restorePlan = back.filter((x) => x.result === "moved").map((x) => ({ from: x.from, hasFrom: fs.existsSync(x.from), hasTo: fs.existsSync(x.to) }));
const want = new Set(["a.tmp", "b.log"]);
for (const row of back) {
  if (row.result !== "moved" || !want.has(row.name)) continue;
  if (!fs.existsSync(row.from)) { fs.renameSync(row.to, row.from); restored++; }
}
const conflict = core.readManifest(path.join(ws, "_trash", r1.batch)).find((x) => x.name === "a.tmp");

// 5) 注入时钟（0.4.5）：批次名和 movedAt 都跟注入的 now 走，不是真实时间
const T = Date.now() + 50 * 3600000;
const clk = put("clock.tmp", "CLOCK");
const r4 = core.moveToTrash({ root: ws, paths: [clk], now: T });
const clkRow = core.readManifest(path.join(ws, "_trash", r4.batch)).find((x) => x.name === "clock.tmp");

// 6) A3（0.4.7）：还原保留时间戳 —— 同卷 rename 与「跨卷」copy 两条路
const MT = Date.parse("2026-01-02T03:04:05.000Z");
const AT = Date.parse("2026-01-03T04:05:06.000Z");
const fin = (p) => { fs.utimesSync(p, new Date(AT), new Date(MT)); return p; };
const ra = fin(put("restore-a.tmp", "RA"));
const rA = core.moveToTrash({ root: ws, paths: [ra], now: T0 + 5000 });
const rowA = core.readManifest(path.join(ws, "_trash", rA.batch)).find((x) => x.name === "restore-a.tmp");
const backA = core.restoreOne(rowA);
const stA = fs.statSync(ra);
const mtA = stA.mtimeMs, atA = stA.atimeMs;
const rb = fin(put("restore-b.tmp", "RB"));
const rB = core.moveToTrash({ root: ws, paths: [rb], now: T0 + 6000 });
const rowB = core.readManifest(path.join(ws, "_trash", rB.batch)).find((x) => x.name === "restore-b.tmp");
const backB = core.restoreOne(rowB, { forceCopy: true });   // forceCopy = 跨卷路径（本机同卷，但走 copy 分支）
const stB = fs.statSync(rb);
const mtB = stB.mtimeMs, atB = stB.atimeMs;
// 失败路径：原位被占用 → 不覆盖、_trash 里那份不许丢；源不存在 → 结构化原因
const rc = fin(put("restore-c.tmp", "RC"));
const rC = core.moveToTrash({ root: ws, paths: [rc], now: T0 + 7000 });
const rowC = core.readManifest(path.join(ws, "_trash", rC.batch)).find((x) => x.name === "restore-c.tmp");
fs.writeFileSync(rc, "occupied");
const backC = core.restoreOne(rowC);
const trashKept = fs.existsSync(path.join(ws, "_trash", rC.batch, "restore-c.tmp"));
const backMissing = core.restoreOne({ from: path.join(ws, "ghost.tmp"), to: path.join(ws, "_trash", "nope", "x.tmp") });

// 7) B7（0.4.7）：权限类失败的属性归类。Windows 上 rename 一个只读文件其实不抛 EPERM
// （只读属性挡删除不挡改名），所以这里断言纯函数 classifyDenied，另外把实测结果打印出来。
const ro = put("readonly.tmp", "RO");
fs.chmodSync(ro, 0o444);
const rD = core.moveToTrash({ root: ws, paths: [ro], now: T0 + 8000, attrProbe: () => new Map([[ro.replace(/\\/g, "/"), "ReadOnly,Archive"]]) });
const roSkipped = rD.skipped.some((x) => x.why === "read-only");
const roStill = fs.existsSync(ro);
const clsRead = core.classifyDenied({ code: "EPERM", attrs: "ReadOnly,Archive", mode: 0o666 });
const clsSys = core.classifyDenied({ code: "EACCES", attrs: "System,Archive", mode: 0o666 });
const clsMode = core.classifyDenied({ code: "EPERM", attrs: null, mode: 0o444 });
const clsNone = core.classifyDenied({ code: "EPERM", attrs: "Archive", mode: 0o666 });

// 8) B8（0.4.7）：硬链接不搬
const hl1 = put("link-a.tmp", "HL");
const hl2 = path.join(ws, "link-b.tmp");
let hlLinked = false;
try { fs.linkSync(hl1, hl2); hlLinked = true; } catch {}
const rE = core.moveToTrash({ root: ws, paths: [hl1], now: T0 + 9000 });

// 9) C10（0.4.8）：plans.mjs —— 计划快照落盘 + 轮转
const plans = await import(pathToFileURL(path.join(here, "..", "plans.mjs")).href);
const plansDir = path.join(tmp, "plans");
fs.mkdirSync(plansDir, { recursive: true });
const planFile = plans.writePlan(plansDir, { at: "test", g4: [] });
const planNameOk = Boolean(planFile) && /[\\/]plan-\d+\.json$/.test(planFile) && fs.existsSync(planFile);
const stalePlan = path.join(plansDir, "plan-1000.json");
fs.writeFileSync(stalePlan, "{}");
const oldT = new Date(Date.now() - 40 * 86400000);
fs.utimesSync(stalePlan, oldT, oldT);
const prunedCount = plans.prunePlans(plansDir, 30, Date.now());
const pruneOk = prunedCount >= 1 && !fs.existsSync(stalePlan) && fs.existsSync(planFile);

// 10) B3（0.4.11）：purgeTrash 的 files/bytes 在嵌套场景下等于递归真数
const psNested = path.join(tmp, "purge-nested");
const pnDir = path.join(psNested, "_trash", "20261001-000000");
fs.mkdirSync(path.join(pnDir, "a", "b"), { recursive: true });
const pnX = path.join(pnDir, "a", "b", "x.tmp");
const pnY = path.join(pnDir, "a", "y.tmp");
fs.writeFileSync(pnX, "12345");
fs.writeFileSync(pnY, "12");
fs.writeFileSync(path.join(pnDir, "manifest.json"), JSON.stringify([
  { name: "x.tmp", from: "F:/ws/_work/x.tmp", to: pnX.replace(/\\/g, "/"), size: 5, sha256: core.sha256File(pnX), result: "moved" },
  { name: "y.tmp", from: "F:/ws/_work/y.tmp", to: pnY.replace(/\\/g, "/"), size: 2, sha256: core.sha256File(pnY), result: "moved" },
]), "utf8");
fs.writeFileSync(path.join(pnDir, ".expired"), "x", "utf8");
const pnRes = store.purgeTrash({ root: psNested, stateDir: path.join(psNested, "st"), retentionDays: 30, now: Date.parse("2026-12-31T00:00:00Z") });

// 11) B3：空目录批（没有 manifest、没有文件）也能清掉，不算 partial
const psEmpty = path.join(tmp, "purge-empty");
const peDir = path.join(psEmpty, "_trash", "20261002-000000");
fs.mkdirSync(path.join(peDir, "only", "dirs"), { recursive: true });
const peRes = store.purgeTrash({ root: psEmpty, stateDir: path.join(psEmpty, "st"), retentionDays: 30, now: Date.parse("2026-12-31T00:00:00Z") });

// 12) 0.4.12 围栏：伪造 manifest 的 `to` 指向工作区外 → 不许删、不许搬，记 outside-manifest
const psEsc = path.join(tmp, "escape");
const escDir = path.join(psEsc, "_trash", "20261001-000000");
fs.mkdirSync(escDir, { recursive: true });
const victim = path.join(tmp, "victim.txt");
fs.writeFileSync(victim, "do-not-delete-me");
const victimSize = fs.statSync(victim).size;
fs.writeFileSync(path.join(escDir, "manifest.json"), JSON.stringify([
  { name: "victim.txt", from: "F:/ws/_work/x.txt", to: victim.replace(/\\/g, "/"), size: victimSize, result: "moved" },
]), "utf8");
fs.writeFileSync(path.join(escDir, ".expired"), "x", "utf8");
const escPurge = store.purgeTrash({ root: psEsc, stateDir: path.join(psEsc, "st"), retentionDays: 30, now: Date.parse("2026-12-31T00:00:00Z") });
const victimSafe = fs.existsSync(victim);
const escSkipped = escPurge.skipped.some((x) => x.why === "outside-manifest");

// 13) 0.4.12 围栏：restoreBatch / rollbackPaths 的 `to` 指到工作区外 → 拒绝，不搬
const psEsc2 = path.join(tmp, "escape2");
const esc2Dir = path.join(psEsc2, "_trash", "20261003-000000");
fs.mkdirSync(esc2Dir, { recursive: true });
const victim2 = path.join(tmp, "victim2.txt");
fs.writeFileSync(victim2, "keep-me-here");
fs.writeFileSync(path.join(esc2Dir, "manifest.json"), JSON.stringify([
  { name: "victim2.txt", from: "F:/ws/_work/y.txt", to: victim2.replace(/\\/g, "/"), size: fs.statSync(victim2).size, result: "moved" },
]), "utf8");
const escRestore = store.restoreBatch(psEsc2, "20261003-000000");
const victim2Safe = fs.existsSync(victim2) && !fs.existsSync(path.join(psEsc2, "_work", "y.txt"));
const escRestoreSkipped = (escRestore.skipped || []).some((x) => x.why === "outside-manifest");
const escRollback = store.rollbackPaths(psEsc2, ["F:/ws/_work/y.txt"]);
const escRollbackSkipped = (escRollback.skipped || []).some((x) => x.why === "outside-manifest");

// 14) F②（0.4.13）：同等大小掉包 → content-mismatch，整批不删
const PURGE_NOW2 = Date.parse("2026-12-31T00:00:00Z");
const psSha = path.join(tmp, "sha-guard");
const shaDir = path.join(psSha, "_trash", "20261004-000000");
fs.mkdirSync(shaDir, { recursive: true });
const shaFile = path.join(shaDir, "victim.tmp");
fs.writeFileSync(shaFile, "AAAAA");
const shaOriginal = core.sha256File(shaFile);
fs.writeFileSync(path.join(shaDir, "manifest.json"), JSON.stringify([
  { name: "victim.tmp", from: "F:/ws/_work/victim.tmp", to: shaFile.replace(/\\/g, "/"), size: 5, sha256: shaOriginal, result: "moved" },
]), "utf8");
fs.writeFileSync(path.join(shaDir, ".expired"), "x", "utf8");
fs.writeFileSync(shaFile, "BBBBB");                       // 掉包：同样 5 字节，内容不同
const shaRes = store.purgeTrash({ root: psSha, stateDir: path.join(psSha, "st"), retentionDays: 30, now: PURGE_NOW2 });
const tamperedSkipped = shaRes.skipped.some((x) => x.batch === "20261004-000000" && x.why === "content-mismatch") &&
  !shaRes.purged.some((x) => x.batch === "20261004-000000") && fs.existsSync(shaFile);
// 15) 改回原内容 → 正常删（包 try：万一校验失效导致上一轮已经删掉，这里要给出 FAIL 而不是抛错）
let shaFixedOk = false;
try {
  fs.writeFileSync(shaFile, "AAAAA");
  const shaRes2 = store.purgeTrash({ root: psSha, stateDir: path.join(psSha, "st"), retentionDays: 30, now: PURGE_NOW2 });
  shaFixedOk = shaRes2.purged.some((x) => x.batch === "20261004-000000") && !fs.existsSync(shaDir);
} catch { shaFixedOk = false; }
// 16) manifest 缺 sha256 → no-checksum 跳过，不许删
const psNoSum = path.join(tmp, "sha-missing");
const nsDir = path.join(psNoSum, "_trash", "20261005-000000");
fs.mkdirSync(nsDir, { recursive: true });
const nsFile = path.join(nsDir, "nosum.tmp");
fs.writeFileSync(nsFile, "nosum");
fs.writeFileSync(path.join(nsDir, "manifest.json"), JSON.stringify([
  { name: "nosum.tmp", from: "F:/ws/_work/nosum.tmp", to: nsFile.replace(/\\/g, "/"), size: 5, result: "moved" },
]), "utf8");
fs.writeFileSync(path.join(nsDir, ".expired"), "x", "utf8");
const nsRes = store.purgeTrash({ root: psNoSum, stateDir: path.join(psNoSum, "st"), retentionDays: 30, now: PURGE_NOW2 });
const noSumSkipped = nsRes.skipped.some((x) => x.why === "no-checksum") && fs.existsSync(nsFile) &&
  !nsRes.purged.some((x) => x.batch === "20261005-000000");

const checks = {
  "搬走 2 个": r1.moved === 2,
  "工作区外被拒": skipped.some((x) => x.reason === "outside-root"),
  "不存在的文件跳过": skipped.some((x) => x.reason === "missing"),
  "源文件已不在原位": goneAfterMove,
  "manifest 到了 _trash/<批次>/": fs.existsSync(manPath),
  "SHA-256 是 64 位大写十六进制": /^[0-9A-F]{64}$/.test(moved[0].sha256 || ""),
  "row 带 from/to/size/mtime": ["from", "to", "size", "mtime", "root"].every((k) => moved[0][k] !== undefined),
  "同秒合并不覆盖 manifest（3 条 moved）": afterMerge === 3,
  "同名冲突换成 ~1 不覆盖": dupFiles.length === 2 && dupFiles.some((f) => f.includes("~1")),
  "还原把文件搬回原位": restored === 2 && fs.existsSync(a) && fs.existsSync(b),
  "批次目录名是 yyyyMMdd-HHmmss": /^\d{8}-\d{6}$/.test(r1.batch),
  "注入时钟：批次名等于 batchStamp(new Date(T))": r4.batch === core.batchStamp(new Date(T)),
  "注入时钟：manifest 的 movedAt === ISO(T)": clkRow?.movedAt === new Date(T).toISOString(),
  // rename 路径只断言 mtime：搬移时 sha256File 要读一遍内容，本机读操作会把 atime 刷成现在
  // （实测），所以「atime 应该等于搬之前的 atime」这条在 rename 分支上本来就不成立。
  "A3 同卷还原后 mtime 与 manifest 一致": backA.mode === "rename" && Math.abs(mtA - MT) <= 2,
  // 注意：Windows 上 copyFileSync 会保留 mtime 但**不保留 atime**（实测），
  // 所以这条必须连 atime 一起断言，否则「忘了 utimes」根本测不出来。
  "A3 forceCopy（跨卷路径）还原后 mtime/atime 一致": backB.mode === "copy" && Math.abs(mtB - MT) <= 2 && Math.abs(atB - AT) <= 2,
  "A3 跨卷 copy 如实报 aclNotRestored": backB.aclNotRestored === true && backA.aclNotRestored === false,
  "A3 还原失败给结构化原因且不丢源": backC.ok === false && backC.why === "target-exists" && trashKept && backMissing.why === "trash-missing",
  "A3 manifest 行记了 atime": typeof moved[0].atime === "string" && moved[0].atime.length > 10,
  "B7 属性归类：ReadOnly→read-only / System→system-file": clsRead === "read-only" && clsSys === "system-file",
  "B7 探针不可用退写位；其它属性不猜（null）": clsMode === "read-only" && clsNone === null,
  "B7 只读文件实测（Windows 允许 rename 则打印跳过）": (() => {
    if (roSkipped) return roStill;
    console.log(`    （B7 只读实测：本机 rename 只读文件未抛 EPERM，被正常搬走 → 该分支靠 classifyDenied 覆盖；roSkipped=${roSkipped} roStill=${roStill}）`);
    return true;
  })(),
  "B8 硬链接不搬（两个名字都在）": hlLinked && rE.moved === 0 && rE.skipped.some((x) => x.why === "hardlink") && fs.existsSync(hl1) && fs.existsSync(hl2),
  "C10 writePlan 落在 plans/ 且文件名是 plan-<ms>.json": planNameOk,
  "C10 prunePlans 只清过期的 plan-*.json": pruneOk,
  "B3 purgeTrash 嵌套场景 files/bytes = 递归真数（2 / 7）且目录已删": pnRes.files === 2 && pnRes.bytes === 7 && !fs.existsSync(pnDir),
  "B3 空目录批（无 manifest 无文件）被清掉且不算 partial": peRes.purged.some((x) => x.batch === "20261002-000000") && !peRes.skipped.length && !fs.existsSync(peDir),
  "F② 同等大小掉包 → content-mismatch，整批不删": tamperedSkipped,
  "F② 内容改回去 → 正常删掉": shaFixedOk,
  "F② manifest 缺 sha256 → no-checksum 跳过，不许删": noSumSkipped,
  "0.4.12 伪造 manifest 的 to 指向工作区外 → purge 不删（victim 仍在）": escSkipped && victimSafe,
  "0.4.12 restoreBatch 拒绝工作区外的 to（victim2 仍在原位）": escRestoreSkipped && victim2Safe,
  "0.4.12 rollbackPaths 拒绝工作区外的 to": escRollbackSkipped && victim2Safe,
};

let ok = true;
for (const [k, v] of Object.entries(checks)) {
  console.log(`  ${v ? "OK  " : "FAIL"} ${k}`);
  if (!v) ok = false;
}
if (!ok) console.log("  debug:", JSON.stringify({ restored, restorePlan }));
console.log(ok ? "EXECUTOR: PASS" : "EXECUTOR: FAIL");
process.exit(ok ? 0 : 1);
