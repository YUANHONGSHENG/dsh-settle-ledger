// ledger.mjs —— 台账与 token 一次性门（0.4.8，C9）
//
// 从 index.js 搬出来的两件事：
//   1) Ledger：只追加 / 只读回，不做任何判定（谁在哪个 turn 写了什么、谁读过、任务何时交付）。
//   2) makeTokenStore：token 只用一次的凭证仓库（内存 Set + 落盘 token-used.json + 台账记录）。
// index.js 只保留 `new Ledger(...)` 和 `tokenStore.used/consume` 的调用点，
// 不再出现 token-used.json 的读写细节。
import fs from "node:fs";
import path from "node:path";
import { mkdirp, nowIso } from "./util.mjs";

// ── 台账 ────────────────────────────────────────────────────
const BAD_PATH_RX = /^\/\/|[*?<>|{}\r\n\t]/;

class Ledger {
  constructor(dir) {
    this.dir = mkdirp(dir);
    this.file = path.join(this.dir, "ledger.jsonl");
    this._cache = null;
    this._statKey = "";
  }
  append(entry) {
    try {
      const line = JSON.stringify(entry) + "\n";
      fs.appendFileSync(this.file, line, "utf8");
      if (this._cache) {
        this._cache.push(entry);
        const st = fs.statSync(this.file);
        this._statKey = `${st.size}:${st.mtimeMs}`;
      }
    } catch {
      this._cache = null;
      this._statKey = "";
    }
  }
  read() {
    try {
      const st = fs.statSync(this.file);
      const key = `${st.size}:${st.mtimeMs}`;
      if (this._cache && this._statKey === key) return this._cache;
      const rows = fs.readFileSync(this.file, "utf8").split("\n").filter(Boolean).map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      }).filter(Boolean);
      this._cache = rows;
      this._statKey = key;
      return rows;
    } catch {
      this._cache = null;
      this._statKey = "";
      return [];
    }
  }
  /**
   * 0.5.2 安全压缩：
   *   1) 剔除明显伪路径噪音（// UNC / 含正则大括号、通配符的 shell 误提取行）；
   *   2) 剔除「文件已不在盘上且早于 retainDays（默认 30 天）」的历史 write/read；
   *   3) 对已消失且无活跃文件的老 turn-end / session-start 同步清理；
   *   4) 永久保留所有 deliverable、仍在盘上的文件完整记录、近期记录、以及全部未过期审计事件；
   *   5) 原子写（tmp + rename），压缩失败不影响原文件。
   */
  compact({ retainDays = 30, now = Date.now(), minLines = 4000 } = {}) {
    const entries = this.read();
    if (entries.length < minLines) return { compacted: false, before: entries.length, after: entries.length, dropped: 0 };
    const cutoff = (typeof now === "number" ? now : Date.now()) - retainDays * 86400000;
    // 先缓存路径存在性（跳过伪 UNC 路径，绝不触发网络超时）
    const existsCache = new Map();
    const pathExists = (p) => {
      if (!p || BAD_PATH_RX.test(p)) return false;
      if (existsCache.has(p)) return existsCache.get(p);
      let ok = false;
      try { ok = fs.existsSync(p); } catch {}
      existsCache.set(p, ok);
      return ok;
    };
    const liveSessions = new Set();
    const kept = [];
    for (const e of entries) {
      const atMs = Date.parse(e.at || "") || 0;
      if (e.t === "deliverable" || e.t === "purge" || e.t === "rollback" || e.t === "restore" || e.t === "token-used") {
        kept.push(e);
        continue;
      }
      if (e.t === "write" || e.t === "read") {
        const p = String(e.path || "");
        if (BAD_PATH_RX.test(p)) continue; // 明确噪音，直接丢弃
        const alive = pathExists(p);
        if (alive || atMs >= cutoff) {
          kept.push(e);
          if (e.session) liveSessions.add(e.session);
        }
        continue;
      }
      if (e.t === "session-archived" || e.t === "session-unarchived") {
        if ((e.session && liveSessions.has(e.session)) || atMs >= cutoff) kept.push(e);
        continue;
      }
      // turn-end / session-start / apply / session-end：保留活跃会话或保留期内的
      if ((e.session && liveSessions.has(e.session)) || atMs >= cutoff) kept.push(e);
    }
    const dropped = entries.length - kept.length;
    if (dropped <= 0) return { compacted: false, before: entries.length, after: entries.length, dropped: 0 };
    try {
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, kept.map((x) => JSON.stringify(x)).join("\n") + "\n", "utf8");
      fs.renameSync(tmp, this.file);
      this._cache = kept;
      const st = fs.statSync(this.file);
      this._statKey = `${st.size}:${st.mtimeMs}`;
      return { compacted: true, before: entries.length, after: kept.length, dropped };
    } catch {
      return { compacted: false, before: entries.length, after: entries.length, dropped: 0 };
    }
  }
}

// ── token 一次性（0.4.6 A5 的行为，0.4.8 C9 搬家）──────────────
// 一个 token 只允许执行一次：token 是「看过这份名单」的凭证，执行过之后再用同一个 token
// 只能是把旧名单重放一遍（落地前的快照复验能挡掉大部分，但挡不掉重放本身的副作用）。
// 内存 Set 管同一进程；落盘最近 max 个管重启。失败/过期/被并发锁挡住的 token 不占额度 ——
// 占用只发生在调用方确认「真的搬成功了」之后。
function makeTokenStore(stateDir, { max = 50, ledger } = {}) {
  const file = path.join(stateDir, "token-used.json");
  const log = ledger || new Ledger(stateDir);   // 台账同目录，不传就自己开一份（同一文件）
  const cap = Math.max(1, Number(max) || 50);
  const load = () => {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(j)
        ? j.filter((x) => x && x.token).map((x) => ({ token: String(x.token), at: String(x.at || "") }))
        : [];
    } catch { return []; }
  };
  let list = load().slice(-cap);
  const set = new Set(list.map((x) => x.token));

  return {
    file,
    /** 这个 token 是否已经被用过（同步、纯内存） */
    used(token) { return Boolean(token) && set.has(String(token)); },
    /** 记一次使用：落盘（只留最近 cap 个）+ 台账一行；重复 token 返回 false */
    consume(token) {
      const id = String(token ?? "");
      if (!id || set.has(id)) return false;
      set.add(id);
      list = list.concat([{ token: id, at: nowIso() }]).slice(-cap);
      try { fs.writeFileSync(file, JSON.stringify(list, null, 1), "utf8"); } catch {}
      log.append({ t: "token-used", token: id, at: nowIso() });
      return true;
    },
    /** 最近用过的 token（观测用） */
    list() { return list.slice(); },
    size() { return list.length; },
  };
}

export { Ledger, makeTokenStore };
