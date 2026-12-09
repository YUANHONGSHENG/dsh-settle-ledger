// 专项回归：同一秒内两次 apply（批次目录名只到秒）时，moved 计数、批次数、manifest 不能错。
// 0.2.2 靠「执行后有没有新目录」判断批次，合并时数成 0；dsh-settle.ps1 的 manifest 又是
// 整份覆盖写，会抹掉上一轮的行。0.2.3 数 manifest 行增量 + 按 to 去重合并补回。
// 连跑 5 轮，天然会落在同秒的轮次上（实测 1~2/5），合并路径不靠运气才会被覆盖到。
//
// 跑法：node "$env:USERPROFILE\.dsh\plugins\settle-ledger\test\merge-case.mjs"
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const entries = [
  process.env.SETTLE_PLUGIN_ENTRY,
  path.join(here, "..", "index.js"),
  path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "settle-ledger", "index.js"),
].filter(Boolean);
let mod, loadedFrom, lastErr;
for (const c of entries) {
  try { mod = await import(pathToFileURL(c).href); loadedFrom = c; break; } catch (e) { lastErr = e; }
}
if (!mod) { console.error(`no loadable entry: ${lastErr?.message}`); process.exit(2); }
console.log(`entry: ${loadedFrom}`);

const OLD = Date.now() / 1000 - 3 * 86400;
let merged = 0, ok = 0;

for (let i = 0; i < 5; i++) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle-merge-"));
  const home = path.join(tmp, "h");
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  process.env.DSH_HOME = home;

  const put = (rel) => {
    const p = path.join(ws, rel);
    fs.writeFileSync(p, "x");
    fs.utimesSync(p, OLD, OLD);
    return p;
  };
  const a = put("a.tmp");
  const b = put("b.bin");

  const hooks = new Map(), tools = new Map();
  const ctx = {
    on(e, f) { if (!hooks.has(e)) hooks.set(e, []); hooks.get(e).push(f); },
    tools: { register(d) { tools.set(d.name, d); } },
    get() {}, effect(f) { return f(); }, inject(_n, cb) { cb(ctx); },
    systemPrompt: { context() { return () => {}; }, getContextOrder() { return 100; } },
  };
  mod.apply(ctx, { enabled: true, dryRun: false, autoApply: false, cooldownHours: 0, sessionIdleHours: 0, autoMoveHours: 0, stateDir: path.join(home, "settle") });
  const s = { id: `s${i}`, meta: { cwd: ws } };
  const emit = (e, ...x) => { for (const f of hooks.get(e) || []) f(...x); };
  emit("session/created", s);
  emit("session/event", s, { type: "tool/call", turn: 1, step: 1, name: "write", arguments: JSON.stringify({ file_path: a }) });
  emit("session/event", s, { type: "tool/call", turn: 1, step: 2, name: "write", arguments: JSON.stringify({ file_path: b }) });
  emit("session/event", s, { type: "turn/end", turn: 1, reason: { kind: "completed" } });

  const p1 = await tools.get("settle_plan").execute({ root: ws }, { session: s });
  const r1 = await tools.get("settle_apply").execute({ token: p1.token, root: ws }, { session: s });
  const p2 = await tools.get("settle_plan").execute({ root: ws }, { session: s });
  const r2 = await tools.get("settle_apply").execute({ token: p2.token, confirm: [b], root: ws }, { session: s });

  const same = r1.batch === r2.batch;
  if (same) merged++;
  // 合并时还要保证第一批的行没被覆盖丢掉：还原同一批次应把两个文件都搬回来
  let restoreOk = true;
  if (same && r1.batch) {
    const back = await tools.get("settle_restore").execute({ batch: r1.batch, root: ws }, { session: s });
    restoreOk = fs.existsSync(a) && fs.existsSync(b) && (back.restored || []).length >= 2;
  }
  const good = r1.moved === 1 && r2.moved === 1 && Boolean(r1.batch) && Boolean(r2.batch) && restoreOk;
  if (good) ok++;
  console.log(`  run${i}: batch1=${r1.batch} moved=${r1.moved} | batch2=${r2.batch} moved=${r2.moved} | ${same ? "merged(同一批次)" : "separate"} | restore=${restoreOk ? "OK" : "FAIL"} | ${good ? "OK" : "FAIL"}`);
}

console.log(`合并发生 ${merged}/5 轮；计数正确 ${ok}/5 → ${ok === 5 ? "PASS" : "FAIL"}`);
process.exit(ok === 5 ? 0 : 1);

