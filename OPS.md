# settle-ledger 运维手册

> 这份只讲「出问题怎么查、怎么回」。设计取舍与判据见 `README.md`，历史改动见 `HANDOFF.md`。
> 前提：所有动作都是**移动 + 留痕**，插件自己只做两件不可逆以外的事 —— 唯一不可逆的是回收门真删，且它必须过两道校验。

## 0. 一分钟体检

```powershell
# 进程里跑的是哪一版？（clockInjected / gitExempt 这类字段是版本指纹）
# 在会话里调 settle_status，看返回
# 磁盘上的状态：台账 / 计划 / 回收日志 / 开场自检
Get-Content "$env:USERPROFILE\.dsh\settle\last-check.txt"
Get-Content "$env:USERPROFILE\.dsh\settle\purge.log" -Tail 5
(Get-Content "$env:USERPROFILE\.dsh\settle\ledger.jsonl" | Measure-Object -Line).Lines
```

`last-check.txt` 三种形态：

| 内容 | 含义 |
|---|---|
| `[settle] 无遗留` | 上一轮结束时没有待结算项 |
| `[settle] N 项过程件待结算（可清 X / 待确认 Y）…` | 有候选；X 会自动搬，Y 等 168h 或人工点名 |
| `⚠ N 条静默失败（settle_audit 看详情）` | 有失败被吞了，去 `settle_audit.warnings` 看 |

`dsh-settle.ps1 -Check` 的输出形状（2026-11-13 起，口径标记 `single-enum/v2`）：

```
[settle] 真过程件 30 个（可搬 29 / 待定 1） · 跳过: never-dir(dir) 6 / deliverable-name 4 / deliverable-ext 40 · _trash 14 批 468.5MB
```

三段必须分开读：

| 段 | 含义 | 该不该管 |
|---|---|---|
| 真过程件 N（可搬 a / 待定 b） | `-Apply` 真正会动的集合 | `a` 可不管（插件 48h/168h 会做）；`b` 默认不动 |
| 跳过: never-dir / 交付物 / keep | **明确不动的**，单独计数 | 永远不该被当成"待处理"；`never-dir` 是进入次数，不是文件数 |
| `_trash` N 批 M MB | 30 天回收窗口里的**库存** | 到点自动删，不用管 |

**这条以前是错的**：`-Check` 报「待结算 68802 个」，而那 68802 里 99.98% 是某个任务 fixture 的 `node_modules` —— 它既不该动，也不该出现在"待结算"里。谁看到那个数字都会去跑 `-Apply`，而那次覆盖了 6369 个文件。

## 1. 排查

### 1.1 它到底判了什么

```
settle_plan → { g1, g2, g3, g4, token }
```

每行都带 `why`，这是排查的唯一入口：

| `why` | 落档 | 含义 / 什么时候会自己变 |
|---|---|---|
| `git-tracked` | G1 | HEAD 已提交 |
| `git-staged-not-committed` | G2 | `git add` 了没提交 —— 不搬；`git commit` 后 60s 内转 G1（judge 有 60s 缓存） |
| `deliverable-declared` | G2 | `settle_deliver` 声明过 |
| `preexisting-referenced` | G2 | 存量文件被读过，永久 |
| `recently-read` | G2 | 自己写又被读，`readGraceHours`(168h) 内 |
| `shell-no-mutation` | G2 | 命令里出现路径但文件没真被动过（mtime 校验） |
| `interrupted-turn` | G2 | turn 以非 `completed` 结束（断网/中断/报错） |
| `task-not-closed` | G2 | 还没到过 turn/end |
| `session-live-cooldown` / `in-cooldown` | G2 | 太热（会话活跃 6h / 空闲 2h） |
| `warming` | G2 | 过了冷却但不到 48h，只记事实 |
| `cloud-placeholder` | G1 | 云同步占位桩（ReparsePoint/Offline），搬走只会搬个桩 |
| `bulk-soft/doc-ext` | G3 | **`_work/**` 里的 `.md` 等交付物扩展名**：过程件区里不算交付物，但也不 48h 就搬，168h 后自动进 G4 |
| `workdir-bulk` | G4 | `bulkDirs`（默认 `_work`）下 age ≥48h 的文件，**不要求台账有记录**（目录约定） |
| `ambiguous-ext` / `unknown-ext` / `zero-byte` | G3 | 到 168h 自动进 G4（`delayed-auto/<原判据>`），没到点带 `autoAfter` |
| `big` | G3 | ≥32 MiB，永不自动，等 `settle_apply` + `confirm` |
| `task-delivered/<tool>` | G4 | 够格自动搬 |

### 1.2 该搬没搬

按上面表倒查 `why` 就行。三个常见「看起来是 bug 其实是设计」：

- **`session-live-cooldown`**：会话还活着（6h 内有事件）。这是给断网重连留的窗口，不是故障。
- **`git-staged-not-committed`**：文件在索引里、HEAD 里没有。`git reset` 一下就会回到常规判定。
- **`warming`**：48h 观察期。`autoMoveHours` 改小会立刻生效，但要先想清楚代价。
- **`_work` 里的东西没进候选**：两条通路各有时限 —— 非 `.md` 走 48h（`workdir-bulk`），`.md` 走 168h（`bulk-soft/doc-ext`）；会话活跃时一律先按 6h 冷却挡着。`node_modules`/`.git`/`.dsh`/`_trash` 下的文件**根本不会出现在计划里**（遍历时剪枝，不是判 G1 再丢）。

### 1.3 搬不动 / 静默失败

```powershell
# 在会话里：settle_audit 的 warnings 字段（滚动保留最近 20 条，不进上下文、不占 token）
```

| `kind` | 含义 |
|---|---|
| `stale-plan` / `stale-apply` | 计划生成后文件被改过（size/mtime 对不上）→ 跳过，不搬 |
| `budget` | 单次预算撞顶（`maxFilesPerRun` / `maxBytesPerRun` / `maxMsPerRun`），`deferred` 是留给下轮的数量 |
| `restore-acl` | 跨卷还原只有内容、没有 ACL（Node 拿不到 Windows ACL） |
| `cloud-placeholder` | 探到占位桩，没搬 |
| `event-contract` | 宿主的 `session/event` 形状变了 —— 记账会静默空掉，必须处理 |

`_trash/<批次>/manifest.jsonl` 里 `result:"skipped"` 的行带 `reason`：`outside-root` / `missing` / `not-a-file` / `recent` / `move-failed:CODE` / `read-only` / `system-file` / `hardlink` / `cloud-placeholder` / `name-collision-overflow`。

### 1.4 回收门

```powershell
# 只报告，不删（默认）
settle_purge { dryRun: true }
# 日志：删了哪批、几个文件、多少字节
Get-Content "$env:USERPROFILE\.dsh\settle\purge.log" -Tail 10
```

跳过原因只会是 `pending-rollback`（有反悔还没搬回）、`size-mismatch`（manifest 与盘上大小对不上）、`unlink-failed`、`partial`（删不干净，残留仍在）。前三个都是**整批不动**，不会删一半；`partial` 表示"删了部分但没干净"，批次目录会留着、`.expired` 与 `manifest.json` 保留，下一轮自动重试。

## 2. 回滚

按代价从轻到重：

### 2.1 把搬走的搬回来（最常见）

```
settle_restore                       → 列出所有批次
settle_restore { batch: "20261113-170527" }
```

- 按 manifest 逐文件搬回，**不覆盖**已存在的同名文件（跳过的会列在 `skipped`，`why: target-exists`）。
- 跨卷也支持（copy + 还原 mtime；ACL 拿不到会记 `restore-acl` warn，别指望它悄悄成功）。

### 2.2 单个文件被误判过（反悔）

不用手动搬：判定过 G4 之后又被读过的文件，下一轮 turn/end 会**按文件粒度**自动搬回原位，并从告警里剔除。手动核对：

```
settle_audit   → regret（提案后被读过的数）+ top（明细）
```

`regret > 0` 是红线：插件会自己停自动搬，只出计划。

### 2.3 先停手

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml 里 settle-ledger 那条 config
dryRun: true          # 只出计划，不动文件
autoPurge: false      # 连回收门也停
```

改完重启 dsh web 才生效。配置文件先备份：

```powershell
Copy-Item "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml" "$env:USERPROFILE\.dsh\profiles\web\cordis.patch.yml.bak.$(Get-Date -f yyyyMMdd-HHmmss)"
```

### 2.4 整条摘掉

```powershell
dsh plugin --profile web remove settle-ledger
```

台账（`$DSH_HOME/settle/`）和 `_trash/` 都留着，随时能按 manifest 手工搬回。

## 3. 重启与生效

改代码、改配置都必须重启 dsh web 才生效（ESM 已缓存；`plugin add` 是复制不是链接）。改完源码先**同步两份**再重启，否则跑的还是旧的：

```powershell
$src="$env:USERPROFILE\.dsh\plugins\settle-ledger"; $dst="$env:USERPROFILE\.dsh\profiles\web\node_modules\settle-ledger"
Copy-Item "$src\*.js","$src\*.mjs","$src\*.json","$src\*.yml","$src\*.md" $dst -Force
Copy-Item "$src\test\*.mjs" "$dst\test\" -Force
pwsh -NoProfile -File "$env:USERPROFILE\.dsh\scripts\restart-dsh-web.ps1"
```

**生效判据（别只看进程起来了）**：新会话里调 `settle_status`，返回里要有 `clockInjected` 与 `gitExempt` —— 这两个字段是 0.4.5 / 0.4.6 才有的。

## 4. 配置项

| 键 | 默认 | 作用 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `dryRun` | `true` | 只出计划 |
| `autoApply` | `true` | turn/end 时自动搬 G4 |
| `cooldownHours` | `2` | 会话空闲时的冷却 |
| `sessionIdleHours` | `6` | 多久算「会话空闲」；会话活跃时冷却取这个值 |
| `autoMoveHours` | `48` | 进 G4 的年龄门槛 |
| `g3AutoHours` | `168` | G3 自动进 G4 的年龄门槛 |
| `readGraceHours` | `168` | 自己写又被读的延保（不小于 `autoMoveHours`） |
| `trashRetentionDays` | `30` | 回收门保留期 |
| `autoPurge` | `true` | turn/end 时顺带跑回收门 |
| `approveMinBytes` | `32MiB` | 超过就永不自动 |
| `maxFilesPerRun` / `maxBytesPerRun` / `maxMsPerRun` | `50` / `64MiB` / `3000` | 单次预算，撞顶留到下轮 |
| `detectCloudStubs` / `maxAttrProbe` | `true` / `20` | 落地前探云占位桩（Windows，一次 spawn） |
| `now` | `null` | **测试专用**可注入时钟；生产留空。不是工具参数，模型改不了 |
| `bulkDirs` | `["_work"]` | 目录级通路：这些目录下的文件不要求台账记录也能进候选（仍过 judge / 引用保护 / 冷却 / 年龄）。`[]` 可关掉 |
| `bulkAgeHours` | `48` | bulk 通路自己的年龄门槛（本机运行配置是 **12**，用户 2026-11-14 明确要求，先观察真实效果；偏离两个评审 Bot 的默认建议，理由：`_work` 是声明的过程件区，约定比通用假设更明确）。改小不牺牲防护 —— 会话空闲闸、引用保护、judge、`.md→168h` 都还在 |

## 4.1 两套机制的分工（别搞混）

| | settle-ledger 插件 | `~/.dsh/scripts/dsh-settle.ps1` |
|---|---|---|
| 判定依据 | 台账事实 + `bulkDirs` 目录约定 | 文件名模式 + `_work/` 整棵树（never-dirs 已剪枝） |
| 撞名 | `freeName` 加 `~1`，**绝不覆盖** | 保留相对结构 + `~1`，**绝不覆盖**（2026-11-13 前是扁平搬 + `-Force` 覆盖） |
| 时延 | 会话空闲 6h / 文件 48h（`.md` 168h） | 立即（根目录与 `-Only` 名单跳过最近 N 小时；`_work` 不受此限） |
| 定位 | 主路径，turn/end 自动 | 兜底 + 手工收尾（`-Check` 只看数、`-Apply` 才动） |
| 大动作保护 | 单次预算（50 个 / 64MiB / 3s） | 熔断（`-MaxItems` 2000 / `-MaxMB` 200，越限须 `-Force`） |

## 5. 三条硬边界（不要试图绕过）

1. **插件不删文件**（唯一例外是回收门对 `_trash` 里过期批次的真删，且必须过 manifest + size 两道校验）。
2. **只动 `_trash` 和工作区内的候选文件**；工作区外、`neverDirs`、敏感名一律 G1。
3. **搬走不改对话历史**；只有 agent 主动再读文件才受影响，而那时它所在会话必然还活着 → 被空闲闸挡着。
4. **manifest.json 是数据、不是指令**（0.4.12 起）：`restoreBatch` / `rollbackPaths` / `purgeTrash` 解释它之前先校验 `to` 在批次目录内、`from` 在 workspace 内，越界记 `outside-manifest` 跳过。伪造的 manifest 不能把工作区外的文件删掉或搬进来。

## 6. 「假债务」怎么防（2026-11-13 加的六条措施）

假债务 = 报出来的数字 ≠ 真正该动的集合。它比"漏清"更危险，因为会诱使人做一次大动作。防复发靠结构，不靠自觉：

| # | 措施 | 落在哪 | 怎么验证 |
|---|---|---|---|
| 1 | **单一枚举**：`-Check` / dry-run / `-Apply` 共用 `Get-SettleSplit`，三处不各写一遍 | `dsh-settle.ps1` | `-Check` 的「可搬」数必须等于 dry-run 的「本次将移动」数 |
| 2 | **分段报数**：真过程件 / 跳过原因（never-dir、交付物、keep）/ `_trash` 库存，三段分开打 | `-Check` 输出 | 跳过项永远不出现在「真过程件」里 |
| 3 | **never-dirs 剪枝**：统计与清扫都不进入 `.git/.hg/.svn/node_modules/.venv/venv/__pycache__/_trash/.dsh`，与插件同一份语义 | `Get-FilesPruned` | `_work/**/node_modules` 里的文件既不计数也不搬 |
| 4 | **熔断**：候选 > `-MaxItems`(2000) 或总量 > `-MaxMB`(200) 时默认**拒绝执行**，必须 `-Force` | `-Apply` 前 | 无 `-Force` 时 `_trash` 不产生任何批次 |
| 5 | **结构保真 + 撞名不覆盖**：`_work` 下保留相对路径，同名加 `~1` | 移动循环 | manifest 行数 == 目标去重数 == 批次内实物数 |
| 6 | **口径标记 + 备份**：输出带 `single-enum/v2`；改脚本前先 `.bak.<时间戳>` | 脚本头部 / `~/.dsh/scripts/*.bak.*` | 三个数对不上就先怀疑口径版本不同 |

判读口诀：**先看「可搬」那几个，不看总数**；总数里包含跳过项和库存，本来就会很大。

### 6.1 2026-11-13 全库审计（8 处已修 + 2 处查过无偏差）

| # | 位置 | 症状（报的数 vs 实际） | 修法 |
|---|---|---|---|
| 1 | `dsh-settle.ps1 -Check` | 报「待结算 68802」、实际该动 30（`_work/**/node_modules` 被算成过程件） | never-dirs 剪枝 + 分段报数 |
| 2 | ps1 三处枚举 | `-Check` 逐文件分类、dry-run/`-Apply` 按目录整棵 → 数字与集合可以不同 | 单一枚举 `Get-SettleSplit` |
| 3 | ps1 移动循环 | manifest 14331 行 / 实物 7962 个（同名互相覆盖） | 保留相对结构 + `~1` |
| 4 | ps1 `-Purge` / `-Check` 老化 | 按**目录 mtime** 判龄，插件按**批次名** → 同一批次两边结论不同 | `Get-BatchTime` 按名字解析，mtime 兜底 |
| 5 | 插件 `listTrashBatches` | 只数顶层 → 嵌套批次报「1 个 / 11MB」，实际 14252 个 / 258MB | 递归统计 + `deep` 标记 |
| 6 | 插件 `settle_audit` | `trashOver30Days` 硬编码 30 天 + `Date.now()`，配置改了它不跟 | 跟 `trashRetentionDays` + 注入时钟 |
| 7 | 插件 `purgeTrash` | 报 `purged` 但嵌套文件还在；manifest 已被删 → 下一轮永久卡住 | 递归孤儿 + 自底向上清空 + 残留报 `partial` |
| 8 | 插件计数与结论 | 自动搬/自动回滚不计 `moved`/`restored`；回滚完仍报「自动搬已暂停」 | `stats.bump` 两条路径 + `verdict` 用 `alarm` |
| 9 | 插件 `DEFAULTS` | `disposableExtensions` 声明两次，前一份死代码（改它不生效） | 删重复 + 注释写清顺序依赖 |

**查过但确认无偏差**（留证，不改）：
- ps1 的 `_trash` 大小统计：`Get-ChildItem -Recurse` 与 .NET 递归两种口径**逐批一致**（合计 468.5 MB）→ 长路径截断在这棵树上没有发生。
- profile 生效配置：`settle_status` 返回的字段与 `cordis.patch.yml` + `DEFAULTS` 一致，没有「写了不生效」的键。

**一条通用判据**（下次审计直接照用）：对每个"报出来的数"，问三句 —— ① 它和真正会动的集合是同一个枚举出来的吗？② 它用的阈值/时钟和真动作是同一份配置吗？③ 它统计的范围（递归？含元数据？跳过算什么档？）在文档里写清了吗？三句有一句答不上，就是潜在假债务。

## 0.4.16（2026-11-18）事故修复：项目目录不再被当过程件

**事故**：`_work/2026-11-18-desktop-pack`（590 文件 / 108.8 MB）和 `_work/2026-11-17-meetpoint-style`（28 文件）
被 `workdir-bulk` 通路整批搬进 `_trash`。已按 manifest 全部搬回原位（618/618，0 冲突）。

**根因**：`bulkDirs: ["_work"]` 按目录约定收件，但只看单文件扩展名，看不见「这是一整个项目」。

**修复三处**：
1. `projectMarkers`（index.html / package.json / pyproject.toml / Cargo.toml / go.mod / Makefile / tsconfig.json / vite.config.* / .git / .gitignore）
   —— 目录里出现任一，整棵子树判 `G1 project-dir`，一个文件都不动。
2. 代码/页面类扩展名（.js .mjs .cjs .ts .py .ps1 .bat .cmd .sh .vbs .html .css）从 `disposableExtensions` 移入 `ambiguousExtensions`
   —— 不再「看见 .js 就默认可弃」；要么文件名命中 `processNamePatterns`（probe*/tmp*/dump*…）直接 G4，要么进 G3 等 7 天。
3. `_keep.txt` 支持目录级 glob：含 `/` 的模式匹配相对 workspace 根的路径，例如 `_work/**` 一次保住整个过程件区。

**测试**：新增 `test/bulk.mjs`（6 条：项目目录 G1 ×2、识别目录数、散落源码不自动搬、命过程件名仍能清、普通转储仍可弃）；
`e2e.mjs` 125 条、`executor.mjs` 11 条、`merge-case.mjs` 5 轮全过。

**用户可用的手写豁免**：在 workspace 根建 `_keep.txt`，一行一个 glob，支持 `dir/**`。60 秒内生效。

## 0.4.17（2026-11-18）用真实 workspace 验证时又抓到三个洞

0.4.16 只修了 bulk 通路，拿真实 `_work` 跑 dry-run 后发现的：

1. **主通路没有 project-dir 闸**：台账里记过的文件走九道闸，不看目录结构。desktop-pack 369 条判定里 328 条是 `session-live-cooldown`（主通路），冷却一过就进 G4。已补。
2. **只看直接父目录**：`src/*.js` 的 dirname 是 `src/`（无 marker），根目录的 `index.html` 管不到。改成向上找祖先（`isProtectedTree`）。
3. **打包产物目录认不出来**：`desktop-pack` 没有 package.json / index.html，marker 全落空。补结构信号 `denseDirFiles: 30` —— 递归文件数超过 30 的目录当「项目/产物目录」，整棵 G1（`dense-dir`）。**只在 bulkDirs 内生效**，否则整个 workspace 都会被保护。
4. 顺带：`.git` / `.gitignore` 从 projectMarkers 移除 —— 每个仓库都有，会把整仓判成 project-dir，抢在 git-tracked / git-staged 之前。

**真实 dry-run 验证（当前 workspace）**：G1 516 / G2 9 / G3 0 / **G4 0** —— 零自动搬移。
`_work/2026-11-18-desktop-pack`（701 文件）：369 条进判定，354 `dense-dir` + 14 `project-dir` + 1 冷却，**0 个可搬**。
`_work/2026-11-17-meetpoint-style`（87 文件）：10 `project-dir` + 51 `dense-dir`，**0 个可搬**。

测试：`e2e` 125 / `bulk` 6 / `executor` 11 / `merge-case` 5 全过。
