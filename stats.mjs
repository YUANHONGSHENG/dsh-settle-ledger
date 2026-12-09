import fs from "node:fs";
import path from "node:path";
import { nowIso } from "./util.mjs";

// ── 自动量化（0.2.8）：把「提案 / 反悔 / 真搬 / 还原」四个数落盘，
// 反悔一旦 >0 就自动降级成只出计划 —— 不用人盯着看。
function makeStats(stateDir, ledger) {
  const file = path.join(stateDir, "stats.json");
  const load = () => {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return { proposals: {}, moved: 0, restored: 0, alarm: 0 }; }
  };
  // 原子写：先写 .tmp 再 rename，进程被杀也不会留下半个 JSON
  const save = (s) => {
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(s, null, 2), "utf8");
      fs.renameSync(tmp, file);
    } catch {}
  };

  const readsAfter = () => {
    const m = new Map();
    for (const e of ledger.read()) {
      if (e.t !== "read" || !e.path) continue;
      const p = String(e.path).replace(/\\/g, "/");
      const at = Date.parse(e.at) || 0;
      if (at > (m.get(p) ?? 0)) m.set(p, at);
    }
    return m;
  };

  return {
    /** 把这一轮的 G4 提案并进历史，并重算「提案之后又被读过」的个数。 */
    record(plan) {
      const s = load();
      s.proposals = s.proposals || {};
      s.archivedProposals = Number(s.archivedProposals) || 0;
      const at = Date.parse(plan.at) || Date.now();
      for (const row of plan.g4) {
        if (!s.proposals[row.path]) s.proposals[row.path] = { firstAt: at, why: row.why, readsAfter: 0 };
      }
      const lastRead = readsAfter();
      let alarm = 0;
      // 0.5.2：超过 30 天、无反悔、且已不在盘上的旧提案折叠进 archivedProposals，防止 stats.json 无限膨胀
      const pruneCutoff = at - 30 * 86400000;
      for (const [p, cur] of Object.entries(s.proposals)) {
        const seen = lastRead.get(p) ?? 0;
        const n = seen > cur.firstAt ? 1 : 0;
        cur.readsAfter = n;
        // 已经自动搬回过的，不再计入告警（否则会一直响）
        if (n && !cur.rolledBack) alarm++;
        else if (!n && cur.firstAt > 0 && cur.firstAt < pruneCutoff && !/^\/\/|[*?<>|{}\r\n]/.test(p) && !fs.existsSync(p)) {
          delete s.proposals[p];
          s.archivedProposals++;
        }
      }
      s.alarm = alarm;
      s.lastRun = nowIso();
      save(s);
      return s;
    },
    /** 反悔且还没搬回过的路径清单。 */
    pendingRollback() {
      const s = load();
      return Object.entries(s.proposals || {})
        .filter(([, v]) => v.readsAfter > 0 && !v.rolledBack)
        .map(([p, v]) => ({ path: p, why: v.why }));
    },
    markRolledBack(paths) {
      const s = load();
      for (const p of paths) {
        const cur = (s.proposals || {})[p];
        if (cur) cur.rolledBack = nowIso();
      }
      s.alarm = Object.values(s.proposals || {}).filter((v) => v.readsAfter > 0 && !v.rolledBack).length;
      save(s);
      return s;
    },
    // 静默失败不该只躺在台账里：滚动保留最近 20 条，settle_audit 一调就能看到
    addWarn(entry) {
      const s = load();
      s.warn = (s.warn || []).slice(-19).concat([{ at: nowIso(), ...entry }]);
      save(s);
      return s;
    },
    bump(kind, n) {
      const s = load();
      s[kind] = (s[kind] || 0) + (Number(n) || 0);
      s.lastRun = nowIso();
      save(s);
      return s;
    },
    view() {
      const s = load();
      const entries = Object.entries(s.proposals || {});
      return {
        proposals: entries.length + (Number(s.archivedProposals) || 0),
        regret: entries.filter(([, v]) => v.readsAfter > 0).length,
        moved: s.moved || 0,
        restored: s.restored || 0,
        alarm: s.alarm || 0,
        lastRun: s.lastRun || null,
        warn: (s.warn || []).filter((w) => w?.kind !== "budget").slice(-5),
        top: entries.filter(([, v]) => v.readsAfter > 0).slice(0, 10).map(([p, v]) => ({ path: p, why: v.why })),
      };
    },
    // 静默失败的总条数（排除正常的 budget 分批限流，避免误报成失败）
    warnCount() { return (load().warn || []).filter((w) => w?.kind !== "budget").length; },
    alarm() { return load().alarm || 0; },
  };
}

export { makeStats };
