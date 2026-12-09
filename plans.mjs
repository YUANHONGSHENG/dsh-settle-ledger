// plans.mjs —— plans/ 的落盘与轮转（0.4.8，C10）
//
// 从 store.mjs 搬出来：store 管的是 _trash（搬运记录），plans 管的是每次出计划的快照。
// 原来 prunePlans 待在 store.mjs 里属于放错楼层 —— 它既不读 _trash 也不碰 manifest。
// 两者唯一的共同点是「同一个保留期」，而那只是调用方传进来的一个数。
import fs from "node:fs";
import path from "node:path";
import { resolveNow } from "./util.mjs";

/** 落一份计划快照，返回文件路径（失败返回 null，调用方不必关心异常）。 */
function writePlan(plansDir, plan) {
  const file = path.join(plansDir, `plan-${Date.now()}.json`);
  try {
    fs.writeFileSync(file, JSON.stringify(plan, null, 2), "utf8");
    return file;
  } catch {
    return null;
  }
}

/**
 * 计划文件轮转：plans/ 里每次 turn/end 落一份，和 _trash 同寿命清掉，
 * 否则一年下来几万份小 JSON（它们是审计证据，但 30 天足够追查）。
 * now 可注入（与 purgeTrash 同一个时钟），保留期才一致。
 */
function prunePlans(plansDir, retentionDays, now = Date.now()) {
  const nowMs = resolveNow(now);
  const cutoff = nowMs - retentionDays * 86400000;
  let n = 0;
  try {
    for (const e of fs.readdirSync(plansDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.startsWith("plan-")) continue;
      const p = path.join(plansDir, e.name);
      try { if (fs.statSync(p).mtimeMs < cutoff) { fs.unlinkSync(p); n++; } } catch {}
    }
  } catch {}
  return n;
}

export { writePlan, prunePlans };
