// bulk 通路专项自测（独立干净工作区，不受 e2e 里上百个 fixture 干扰）
// 验证：项目目录整棵 G1 / 散落源码不自动搬 / 命过程件名仍能清 / 普通转储仍可弃
// 跑法：node test/bulk.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "settle-bulk-"));
const ws = path.join(tmp, "ws");
const home = path.join(tmp, "home");
process.env.DSH_HOME = home;

const entries = [
  process.env.SETTLE_PLUGIN_ENTRY,
  path.join(here, "..", "index.js"),
  path.join(os.homedir(), ".dsh", "profiles", "web", "node_modules", "settle-ledger", "index.js"),
].filter(Boolean);
let mod, loadedFrom, lastErr;
for (const c of entries) {
  try { mod = await import(pathToFileURL(c).href); loadedFrom = c; break; } catch (e) { lastErr = e; }
}
if (!mod) { console.error("no loadable entry:", lastErr?.message); process.exit(2); }
console.log("entry:", loadedFrom);

const OLD = Date.now() / 1000 - 5 * 86400;
const put = (rel) => {
  const p = path.join(ws, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "x");
  fs.utimesSync(p, OLD, OLD);
  return p;
};

// ① 项目目录（有 index.html）② 散落源码 ③ 命过程件名 ④ 普通转储
const projIndex = put("_work/proj-a/index.html");
const projMain = put("_work/proj-a/js/main.js");
const projPkg = put("_work/proj-b/package.json");
const projSrcB = put("_work/proj-b/src/app.ts");
const looseSrc = put("_work/loose/random.js");
const probeScript = put("_work/loose/probe-x.mjs");
const dumpTxt = put("_work/loose/dump.txt");

const hooks = new Map(), tools = new Map();
const ctx = {
  on(e, f) { if (!hooks.has(e)) hooks.set(e, []); hooks.get(e).push(f); },
  tools: { register(d) { tools.set(d.name, d); } },
  get() {}, effect(f) { return f(); }, inject(_n, cb) { cb(ctx); },
  systemPrompt: { context() { return () => {}; }, getContextOrder() { return 100; } },
};
mod.apply(ctx, {
  enabled: true, dryRun: false, autoApply: false,
  cooldownHours: 0, autoMoveHours: 0, bulkAgeHours: 0, sessionIdleHours: 0, g3AutoHours: 168,
  stateDir: path.join(home, "settle"),
});
const s = { id: "bulk", meta: { cwd: ws } };
const emit = (e, ...a) => { for (const f of hooks.get(e) || []) f(...a); };
emit("session/created", s);
const plan = await tools.get("settle_plan").execute({ root: ws }, { session: s });

const pj = (x) => String(x).replace(/\\/g, "/");
const tier = (p0) => {
  const p = pj(p0);
  for (const [k, list] of [["G1", plan.g1], ["G2", plan.g2], ["G3", plan.g3], ["G4", plan.g4]]) {
    const hit = list.find((x) => x.path === p || p.startsWith(x.path + "/"));
    if (hit) return k + ":" + hit.why;
  }
  return "none";
};
for (const [n, f] of [["proj-a/index.html", projIndex], ["proj-a/js/main.js", projMain],
  ["proj-b/package.json", projPkg], ["proj-b/src/app.ts", projSrcB],
  ["loose/random.js", looseSrc], ["loose/probe-x.mjs", probeScript], ["loose/dump.txt", dumpTxt]]) {
  console.log(`  ${n.padEnd(24)} -> ${tier(f)}`);
}
console.log(`  projectDirs = ${plan.projectDirs}`);

const checks = {
  "有 index.html 的目录整棵 G1": tier(projIndex) === "G1:project-dir" && tier(projMain) === "G1:project-dir",
  "有 package.json 的目录整棵 G1": tier(projPkg) === "G1:project-dir" && tier(projSrcB) === "G1:project-dir",
  "识别出 2 个项目目录": plan.projectDirs === 2,
  "散落源码不自动搬": !tier(looseSrc).startsWith("G4"),
  "命过程件名的脚本仍能清": tier(probeScript).startsWith("G4"),
  "普通转储仍可弃": tier(dumpTxt).startsWith("G4"),
};

let ok = true;
for (const [k, v] of Object.entries(checks)) {
  console.log(`  ${v ? "OK  " : "FAIL"} ${k}`);
  if (!v) ok = false;
}
console.log(ok ? "BULK: PASS" : "BULK: FAIL");
process.exit(ok ? 0 : 1);
