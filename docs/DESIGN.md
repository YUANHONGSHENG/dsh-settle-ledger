# settle-ledger 0.5.0

DSH 插件：按**台账事实 + 会话模式**全程无感清理任务过程件，工作区肉眼彻底干净，回收区到期自动静默真删（保留期内可一键还原）。

## 0.5.0 核心升级（全程无感 · 归档即清 · 迭代保护）

- **源头隔离**：会话开始时自动引导将临时脚本、探路文件、中间截图写进 `<workspace>/.dsh-scratch/<sessionId>/`（取消 32 MiB 死锁，不漏记脚本动态生成的文件；搬完后自动删除变空的临时子目录）。
- **作业态 vs 迭代态（全自动推断，0 交互）**：
  - **迭代态**（同一文件跨多轮反复编辑 / 涉及项目目录或 git / 置顶会话 / 中断未完成）：保持长冷却（48h~7d）与引用保护，防止迭代回退时丢失中间产物。
  - **作业态**（`task1→taskn` 单向流水线正常收尾）：会话空闲 **2 小时**后后台自动移出工作区（同会话内部流水线读不再挡住 7 天，跨会话读仍受保护）。
- **归档语义（重要说明）**：
  - 在 DSH 中**归档会话 = 确认该会话已完成、希望清理干净**。
  - 插件实时监听 DSH `workspaceRegistry` 的归档/取消归档事件：归档后预留 **30 分钟**防误归档缓冲窗口（期间取消归档立刻中止清理），到期自动移出工作区。
- **彻底清干净（0 弹窗、0 手动确认）**：
  - 回收暂存区默认移出工作区至 `~/.dsh/settle/trash/`（工作区不再出现 `_trash`，同时兼容还原历史 `<workspace>/_trash` 批次）；
  - 临时目录 / 归档批次 **7 天**后台静默真删，兜底通路 **30 天**静默真删；
  - 后台每 **15 分钟**低开销巡检，不再死等下一次 `turn/end`；默认开启 `quietNote`，平时完全不向模型上下文注入待结算提醒。

## 它和现成插件差在哪

GitHub 上同类已有 5 个，其中两个已经很成熟：

| 能力 | workspace-hygiene | workspace-sweeper | settle-ledger |
|---|---|---|---|
| 分级判定 | G1–G4 policy + 模型评估 | L0–L4 规则引擎（R1–R18） | G1–G4，**判定输入是台账事实** |
| 移动 + manifest + 还原 | 有 | 有 | 有（内置纯 Node 执行器，无外部脚本）|
| 敏感文件/凭据保护 | 有 | 有 | 有 |
| git tracked 保护 | 有 | — | 有 |
| plan token 防过期执行 | policyFingerprint | confirmToken | 5 分钟时间桶 hash |
| **谁写的 / 谁读过的 / 任务何时交付 / 会话还活着吗** | 靠上下文模型猜 | 靠目录年龄和名字 | **记事件**（本插件独有）|
| 无感（不占对话轮次） | 需面板确认 | L1 自动、L2 确认 | turn/end 自动 |

差别只有一条：**别的插件没有任务边界，只能靠文件名/年龄/模型猜**。名字猜不准（实测 145 个过程件里规则只认出 82 个），模型猜要花钱还可能错。本插件不猜：它记 `tool/call`，知道哪个文件是哪个 turn 写的、之后有没有人读过、那个会话是不是还在跑。

## 分级

| 档 | 判据 | 动作 |
|---|---|---|
| G1 never | 敏感名/凭据、交付物扩展名或名、`.git`/`node_modules`/隐藏目录、工作区外、**git 已提交**（HEAD）、`_keep.txt` 命中、**云占位桩**（ReparsePoint/Offline） | 永不碰 |
| G2 keep | 存量文件被读过（永久）、自己写的又被读过（168h 延保，且不小于 48h 门槛）、任务没交付、turn 被中断结束、太热（会话活跃 6h / 空闲 2h）、**冷却已过但不到 48h（warming）**、`git add` 了但没提交、shell 记账但文件没真被改 | 不动，只记事实 |
| G3 approve | **两栖扩展名**（png/jpg/svg 等图表也可能是交付物）、未知扩展名、0 字节、≥ 32 MiB、**`_work/**` 里的交付物扩展名/名**（`bulk-soft/doc-ext`）。前置闸（未被读 / 未声明交付 / 会话空闲 / 过冷却）都满足且 **age ≥ 168h** 的，自动进 G4（`why` 标 `delayed-auto/<原判据>`）；没到 168h 的留在 G3 并带 `autoAfter`（什么时候会自动处理）；**≥ 32 MiB 永不自动，保留人工确认** | 到点自动搬；不到点只列，也可 `settle_apply` 带 `confirm` 立刻点名 |
| G4 auto | ① 任务 completed + **age ≥ 48h** + 不是存量引用 + 非敏感 + 明确可弃的扩展名（或命中 shot/tmp/probe/dump 这类过程件命名）；② 由 G3 熬到 168h；③ **目录约定**：`bulkDirs`（默认 `["_work"]`）下 age ≥ 48h 的文件（`workdir-bulk`）—— 这条**不要求台账有记录**，因为 `_work/` 按 AGENTS.md 第 13 条就是过程件区，仍逐条过 judge（G1 优先）、引用保护、冷却、`_keep.txt`，且遍历时在 `neverDirs` 上剪枝 | `turn/end` 时自动搬进 `_trash/<时间戳>/`；批次满 30 天由回收门真删 |

## 工具面

| 工具 | 作用 |
|---|---|
| `settle_status` | 只读：台账计数、G1–G4 各几个、`_trash` 里几批可还原、当前自检行 |
| `settle_plan` | 出计划（不动文件），返回 `token` |
| `settle_apply` | 执行：G4 全动，G3 只动 `confirm` 点名的；`token` 5 分钟内有效 |
| `settle_restore` | 列批次 / 整批搬回（不覆盖已存在的同名文件） |
| `settle_deliver` | 任务收尾声明交付物，永久保留 |
| `settle_audit` | **自动量化**：提案数 / 反悔数 / 真搬数 / 还原数 + 一句结论 + 最近的静默失败（`warnings`）。只读 |
| `settle_purge` | 回收门：`_trash` 里超过保留期（默认 30 天）的批次真删；默认 `dryRun` 只报告，`dryRun: false` 才删 |

## 事件面（实测，不是 BRIEF 里那套）

```
session/created(session)                 → 开场自检：算一遍计划，遗留项落 last-check.txt 并进上下文
session/event(session, event)
  event.type = 'tool/call'               → {turn, step, callId, name, arguments}
  event.type = 'turn/end'                → {turn, reason}，任务边界
```

BRIEF 写的 `turn.complete` / `tool.call` 属于 `claudeCodeMods` 桥，本机 web profile 没挂这个服务，照那套写收不到任何事件。载荷形状是 `{type, seq, time, data}`，真参数在 `data` 里。

`turn/end.reason` 是 `{kind: …}`，本机实测的取值域：`completed` / `aborted` / `blocked` / `error` / `max-tokens` / `interrupted` / `forked`。**只有 `completed` 算收尾**，其余一律当"没做完"，产物保持 G2。

## 防误杀：为什么它不会动你正在用的东西

清理工具的风险从来不是"漏清"，是"错杀"。四道闸从粗到细：

1. **要 provenance（出处）**：只有台账里明确记为"某个 tool/call 写出来的"路径才可能进 G4。盘上多出来的、抽不到路径的（命令里的变量、非白名单写法），一律不动 —— 漏记的代价是少清，不是误删。
2. **任务边界 + 中断即保留**：只有 `turn/end.reason.kind === 'completed'` 的 turn 才算收尾；`aborted / blocked / error / max-tokens / interrupted` 全当没做完。**冷却按会话活跃度分档**：会话还在活动 → 冷却 6h（给断网重连留窗口），会话已空闲 → 冷却 2h。0.2.4 里"会话活着就永久不动"会把长会话里已完成 turn 的尸体永远留在盘上，0.2.5 改成冷却而不是硬闸。
3. **引用分级**：存量文件（先 read 后 write，说明是我们之前就有的）被读过 → **永久**保护；自己写的文件又被读过 → 只延保 168h（`readGraceHours`，判定时取 `max(readGraceHours, autoMoveHours)`），不能永久挡住清理。
4. **两栖扩展名降级**：png/jpg/svg/webp/gif 这些既可能是交付图表也可能是截图，**默认只进 G3 等点名**，只有文件名命中 `shot*/tmp*/probe*/dump*/before*/after*/crop*/step*` 这类过程件模式才放行 G4。`md/docx/pptx/xlsx/pdf` 一律 G1 永不碰。
5. **其余保护**：敏感名/凭据、`_keep.txt`、**git 已提交**（只认 HEAD，`git add` 未提交不算豁免 —— 一次误 add 不该把构建产物变成永久根）、云占位桩（搬走只会搬个桩）、never-dirs、≥32MiB 要人确认。

真搬了也不会失联：搬完上下文里会多一行 `[settle] 刚把 N 项过程件搬到 _trash/<批次>（settle_restore 整批还原）`，`_trash` 里的批次至少留 30 天，`settle_restore` 整批搬回（不覆盖已存在的同名文件）。

注意：**搬走文件不改对话历史**。模型"读前面的上下文"读到的是历史里的工具结果，不是磁盘文件；只有 agent 主动再读一次文件才会受影响，而那正是上面第 2、3 条挡住的情况。

## 记账口径

- `write` / `edit` 工具 → `write`（候选池）。
- `read` / `grep` / `glob` / `read_image` / `present` → `read`（引用即保护，永不进候选）。
- `pwsh` / `bash` → 看命令文本：出现重定向或 `Set-Content`/`New-Item`/`Out-File`/`Copy-Item`/`Move-Item`/`tee` 等 → `write`，否则 `read`。**并且** shell 记账的 `write` 还要过 mtime 校验：文件 mtime 早于记账时间 5 秒以上就当没动过，降级成 G2 `shell-no-mutation`。防的是命令里 `echo "C:\path"` 这种字面路径被当成真写入。

已知粗糙处（都是偏保守）：判定按整条命令，一条里同时读和写会全记 `write`；命令里的变量路径（`"$dir\x.tmp"`）抽不出来，等于漏记；非白名单写法（自写 python 脚本里写文件）也抓不到。抓不到只会漏，不会错杀。

## 数据落在哪

```
$DSH_HOME/settle/ledger.jsonl       台账：一行一条事实
$DSH_HOME/settle/plans/plan-*.json  每个 turn/end 一份计划
$DSH_HOME/settle/last-check.txt     开场自检的最近一行（"无遗留" 也会写；有静默失败时追加 ⚠ 一行）
$DSH_HOME/settle/stats.json         自动量化：历史 G4 提案 / 反悔 / moved / restored / 滚动 warnings
$DSH_HOME/settle/purge.log          每次真删的留痕（批次 / 文件数 / 字节数 / 时间）
$DSH_HOME/settle/token-used.json    一次性 token 的最近 50 条（防重入；进程重启后仍然有效）
$DSH_HOME/settle/attrs-cache.json   云占位桩的**负缓存**（只记命中的路径，7 天过期，≤200 条）
<workspace>/_trash/<时间戳>/        manifest.jsonl（增量，每搬一个 append 一行）+ manifest.json（收尾汇总）
```

## 开场自检与 token 成本（BRIEF 第 6 条）

`session/created` 时算一遍计划，两种形态写进 `last-check.txt`，并通过 `systemPrompt.context()` 注册成动态 runtime context（order 118）：

- 有遗留：`[settle] 3 项过程件待结算（可清 2 / 待确认 1）：settle_status`
- 刚搬完：`[settle] 刚把 3 项过程件搬到 _trash/20261112-201905（settle_restore 整批还原）`

**成本**：没遗留时返回空串，对上下文的贡献是 0；有遗留时一行 ~35 字。判定全程本地计算，一次模型调用都不发。这行不是每轮新写，是同一个 runtime context 的快照，内容不变就不会重复占位。

## 自测

```powershell
node "$env:USERPROFILE\.dsh\plugins\settle-ledger\test\e2e.mjs"
node "$env:USERPROFILE\.dsh\plugins\settle-ledger\test\executor.mjs"
node "$env:USERPROFILE\.dsh\plugins\settle-ledger\test\merge-case.mjs"
```

`e2e.mjs` **102 项断言**（全程临时目录）：分级判定、shell 记账与 mtime 校验、自检注入与归零、token、并发锁、dryRun 拒绝、真移动、manifest SHA-256、整批还原、还原同名冲突、G3 必须点名、中断 turn 保留、活会话走长冷却、存量引用永久保护、自己写又被读只延保、图表类两栖扩展名只进 G3、命令只提到文件不算写入、反悔自动回滚、计划过期复验、**48h / 168h / 30 天三条闸门的两侧**（注入时钟）、**git 只认 HEAD / 索引态降 G2**、**token 一次性（含重启后）**、**云占位桩剔出搬移并进负缓存**、**跨卷还原保留 mtime+atime 与 ACL 如实上报**、**只读/系统/硬链接不搬**、**大小写与 8.3 短名同身份**、**`util.mjs` 纪律守卫**（政策词 + 导出面白名单）、**`_work/**` 目录级通路**（无台账记录也能进 G4、48h 门槛两侧、活跃冷却、交付物不越权、keep 优先、引用保护不绕过、同名同批搬移改成 `~1` 不覆盖、`bulkDirs:[]` 关得掉、`neverDirs` 剪枝后连行都不出现）、**`_work/**` 的 `.md` 走 `bulk-soft` 168h 轨道**。`executor.mjs` **24 项**（移动语义、manifest 契约、注入时钟、`restoreOne` 跨卷分支、`classifyDenied`、`writePlan`/`prunePlans`）。`merge-case.mjs` 连跑 5 轮压"同秒两批合并"（判据是计数正确 5/5；合并次数靠同秒运气，本来就 0~5/5 抖）。

**可注入时钟（0.4.5）**：年龄取 `max(mtime, ctime, atime)`，而 `utimes` 改不了 ctime —— 真实时间下造不出「8 天前的文件」，48h / 168h / 30 天三条闸门以前只能把阈值设成 0 绕过去，等于没测边界。现在 `buildPlan` / `purgeTrash` / `prunePlans` / `moveToTrash` / `runSettle` 都接受 `now`，插件层由配置项 `now`（number / Date / ISO / 函数，空值 = 真实时间）统一提供，测试把它钉到未来时间戳，`ageH` 自然变大，两侧都能测。**它不是工具参数**：模型可设的时钟能让「文件够老」被伪造。`settle_status.clockInjected` 能看出当前实例有没有注入。

默认测**已装到 profile 的那份**（源码目录没有 node_modules，peer 依赖解析不到）；设 `SETTLE_PLUGIN_ENTRY` 可指定别的入口；两份文件不一致时打 `WARN`。

## 已知边界与跨平台

**行为上的边界（都是故意选的保守侧）**

| 边界 | 说明 |
|---|---|
| token 一次性 | `settle_apply` 用一个 token 成功执行后，同 token 再调直接拒。**turn/end 的自动搬也消耗同一个 token**，所以"先 settle_plan、这一轮结束自动搬了、再 apply"会拿到「已用过」而不是「没东西可搬」——重跑 `settle_plan` 即可。G3 的 `confirm` **要一次点名完**，拆成两次调用会被拒。 |
| git 判定延迟 | judge 的 git 集合有 60s 缓存：刚 `git commit` 的文件最多 60s 后才转 G1（偏保守，不会误搬）。 |
| 占位桩探针 | 只在**落地那一刻**跑，一个批次一次 spawn（实测 0.4~1.1s，含 pwsh 启动）。非 Windows、pwsh 不可用、或探针返回 `null` → 退回「0 字节 + 可弃扩展名 → G3」的启发式。 |
| ACL | 跨卷还原只搬内容 + mtime/atime，ACL 拿不到（Node 无 Windows ACL API），如实记 `restore-acl` warn。 |
| 归一的代价 | 身份归一用 `realpathSync.native`：文件不在盘上时退回小写比较，所以"删了又被同名重建"在**同一趟计划内**仍算旧身份（跨趟会重新判定）。 |
| 量化结论 | `settle_audit.proposals` 到 20 个才有统计意义；在此之前只报事实，不下判断。 |
| `_work` 通路的冷却语义 | bulk 通路用的是和九道闸**同一套**冷却（会话活跃 6h / 空闲 2h），不是"会话活跃就硬挡"—— 后者在 `turn/end` 上恒成立（它先写事件、再算计划），会把这条通路永久锁死。防误搬交给「48h 年龄 + 引用保护 + judge(G1)」三道。 |
| `_work` 里的 `.md` | 按 AGENTS.md 第 13 条，`bulkDirs` 内是过程件区，所以 `.md` 不再算交付物 —— 但**也不是 48h 就搬**：进 G3 `bulk-soft/doc-ext`，168h 后自动搬。**根目录**的 `.md` 仍是 G1 永久；`_keep.txt` 命中的（含 `.md`）永远优先。 |
| 遍历成本 | bulk 遍历在 `neverDirs` 上剪枝，不进入 `node_modules`/`.git`/`.dsh`/`_trash`。不剪的话按 17µs/文件算，7 万个文件 ≈ **1.24s/趟 turn/end**（实测 8001 文件 140ms，外推）；剪枝后 8000 文件 **59ms**（实测）。 |
| `_trash` 统计口径 | `listTrashBatches` **递归**统计，且 `files` **不含**批次根元数据（`manifest.json` / `manifest.jsonl` / `.expired`），行里带 `deep` 标记。所以「修完数字变小 1」不一定是丢数，是元数据不再被算进去。 |
| 回收门 partial | 删不干净（残留、权限、目录占用）时**不报 purged**：记 `skipped: partial` 并保留 `.expired` 与 `manifest.json` 供下轮重试。没有 manifest 但目录非空的批次按 `no-manifest` 当孤儿批回收。 |

**跨平台**：执行器（`settle-core.mjs`）是纯 Node，无 shell 调用，macOS / Linux 可用 —— `rename`（同卷原子）、跨卷 `copyFile + unlink`、manifest 契约都一致。平台差异只有三处：① `attrs.mjs` 的属性探针是 Windows 专用（别处返回 `null`，退启发式）；② `classifyDenied` 的属性分支在拿不到探针时退回 POSIX 写位（`mode & 0o222`）；③ `nlink > 1` 的硬链接判定在 Linux 上更常命中（包管理器、硬链接去重都会造）。`_trash` 与工作区不同卷时走 copy 分支，比同卷慢但语义相同。

## 模块

| 文件 | 行 | 职责 |
|---|---|---|
| `index.js` | 651 | 配置 + 7 个工具注册 + `session/created`/`session/event` 事件 + runtime context + 属性探针接线 |
| `settle-core.mjs` | 335 | 纯 Node 执行器：`moveToTrash`（rename / copy+unlink / manifest.jsonl 增量）、`verifySnapshot`、单次预算、`restoreOne`、`classifyDenied` |
| `planner.mjs` | 269 | 10 道闸 → g1..g4 + token + 内容快照；身份归一；G3 到 168h 的自动出口；`bulkDirs` 目录级通路（含 `neverDirs` 剪枝） |
| `store.mjs` | 158 | `_trash` 那一侧：批次时间 / 整批还原 / 按文件回滚 / 真删（两阶段） |
| `attrs.mjs` | 121 | Windows `Attributes` 一次 spawn 批量探针 + 占位桩负缓存 |
| `stats.mjs` | 106 | 提案·反悔·moved·restored + 滚动 warnings |
| `judge.mjs` | 104 | 静态分级：G1（工作区外/敏感/交付物/never-dir/**HEAD 已提交**/**keep 最高优先**/**云占位桩**）· G3（两栖/未知） |
| `ledger.mjs` | 70 | 台账追加/读取 + 一次性 token 落盘（`token-used.json`） |
| `util.mjs` | 49 | 纯原语：nowIso / resolveNow / mb / posix / norm / mkdirp / stableJSON / silent / sessionOf（有守卫，见自测） |
| `plans.mjs` | 40 | 计划落盘 + 轮转（按保留期清 `plan-*.json`） |

## 装法

```powershell
dsh plugin --profile web add file:$env:USERPROFILE\.dsh\plugins\settle-ledger
dsh --profile web --dump-config | Select-String settle-ledger
# 重启 dsh web 才生效
```

改完源码要同步两份：`~/.dsh/plugins/settle-ledger/`（源）和 `~/.dsh/profiles/web/node_modules/settle-ledger/`（运行时实际加载的那份，`plugin add` 是复制不是链接）。

**可移植性（0.2.6 起）**：真搬文件走内置的 `settle-core.mjs` —— 纯 Node、跨平台、无外部脚本、无 shell。旧的 `~/.dsh/scripts/dsh-settle.ps1` 保留为对照/兜底，配置 `executor: "pwsh"` 才走它。manifest 格式两边一致，批次可以互认。

## 回滚

完整清单（一分钟体检 / 为什么该搬没搬 / 静默失败怎么读 / 按代价从轻到重的四种回滚）见 **`OPS.md`**。

```powershell
dsh plugin --profile web remove settle-ledger
# 已搬走的文件：settle_restore 整批搬回，或直接按 manifest.json 里的 to/from 搬
# 真删：超过 trashRetentionDays（默认 30 天）的批次由插件自动删；也可手动 settle_purge / 旧脚本
#   不加 -ConfirmPurge 只列不删；_trash 里的东西不会自己消失
# 只想先停手：把 cordis.patch.yml 的 dryRun 改回 true 并重启（继续出计划，不动文件）
```

## 设计来源

分级模型、指纹防过期、移动+manifest+可还原这些取舍，参考了两个 MIT 许可的既有实现（**只读源码、抄机制，没有复制任何代码行**；逐条对照见 `_work/2026-11-12-settle-plugin/design-notes.md`）：

- [`taoshi1999/dsh-workspace-hygiene`](https://github.com/taoshi1999/dsh-workspace-hygiene) — G1–G4 policy 分级、保护名单、`policyFingerprint`、事务化移动。
- [`ya123-4/dsh-workspace-sweeper`](https://github.com/ya123-4/dsh-workspace-sweeper) — L0–L4 规则引擎、纯判定函数、确认门、并发锁。
- [`metabolism-tools/workspace-metabolism`](https://github.com/metabolism-tools/workspace-metabolism) — policy 文件分级与回收区思路（Python，未取源码）。

本插件独有的部分：任务边界台账（`tool/call` / `turn/end` / 会话空闲）、引用即保护、不调用模型判定、给 `dsh-settle.ps1` 补的 `-Only`/`-OnlyFile` 执行入口。

## 版本记录

- 0.2.0 — 五工具齐全；G1–G4 判定；token + 并发锁；e2e 13 项自测通过。
- 0.2.1 — 修 `session/event` 载荷要从 `event.data` 取（实测形状 `{type,seq,time,data}`）。
- 0.2.2 — root 解析顺序加 `session.header.cwd` 与 `workingDirectory.get()`；任务边界改用已记录的 `turn-end`。
- 0.2.3 — ① 开场自检从"永远只增的 turn 计数"改成 G4+G3 待结算量并注册成动态 runtime context；② 台账补 `pwsh`/`bash` 记账 + mtime 校验；③ 命令取路径改成引号拆段+token；④ 删掉从未写入的 `deliveredTasks`；⑤ 批次统计改成按 manifest 行增量，并在同秒合并时补回被覆盖的行。
- 0.2.4 — ① **会话空闲闸**（`sessionIdleHours` 默认 6h）：会话还活着就不动它的产物，断网重连/跨 turn 继续天然安全；② **中断即保留**：只有 `reason.kind === 'completed'` 的 turn 才算收尾；③ 搬完在上下文留一行"刚搬到哪批、怎么还原"；④ 自检行去掉路径（省 token）；⑤ `dryRun` 默认改 `false` —— 结束即真搬；⑥ 自测 24 → 26 项。
- 0.2.5 — ① 会话空闲从「硬闸」改成「冷却分档」（活跃 6h / 空闲 2h），修长会话里已完成 turn 的尸体永远清不掉；② 引用保护分级：存量文件被读永久保护，自己写又被读只延保 `readGraceHours`(24h)；③ shell 写入的「真被动过」校验改用 `max(mtime, ctime)`，修 `Copy-Item` 保源 mtime 导致新文件被误判成没动过；④ G3 也要过冷却；⑤ **两栖扩展名**（png/jpg/svg/webp/gif）默认只进 G3 等点名，只有命中过程件命名（shot*/tmp*/probe*/dump*/step*…）才放行 G4；⑥ 自测 26 → 29 项。
- 0.2.6 — ① 新增内置执行器 `settle-core.mjs`（纯 Node）：同卷 `rename` 原子搬移、跨卷 `copyFile+unlink`、目标被占/不存在/工作区外一律跳过并记原因、同名自动加 `~1`、manifest 与 ps1 版互认；② 批次写 manifest 改成「读旧 + 追加」，从根上消灭了 ps1 同秒覆盖写丢行的问题；③ `executor: auto|node|pwsh`，auto 内置失败时退回 ps1；④ 新增 `test/executor.mjs` 11 项单测。
- 0.2.7 — ① **G4 的年龄门槛提到 48h**（`autoMoveHours`）：2h 只表示"还热"，2~48h 归入 `warming` 只记事实，不给"无确认搬走"的资格。依据 BuildKit 默认 GC（可再生成 48h 未用才清）、systemd `/tmp` 10 天 / `/var/tmp` 30 天、git `gc.pruneExpire` 2 周；② 年龄取 `max(mtime, ctime, atime)` —— 对齐 `tmpfiles.d(5)` 的默认 `abcm` 语义（任一较新即不清理），补上"被别的进程打开过"这一信号。
- 0.2.8 — ① **自动量化**：每次 turn/end 把 G4 提案并入 `stats.json`，重算"提案之后又被读过"的反悔数；② 新增 `settle_audit` 工具（六个工具了）；③ **反悔 > 0 自动暂停自动搬**（只出计划 + 上下文报警），不需要人盯着；④ 自测 29 → 32 项。
- 0.2.9 — ① **反悔自动回滚**：判过 G4、之后又被读过的文件，如果已经被搬走，下一轮 turn/end 会按**文件粒度**搬回原位（不动同批次其它文件；原位被占用则跳过并提示），搬回后不再计入告警；② `.pdf` 回到交付物名单（0.2.6 改两栖扩展名时误删，会落到 G3）；③ `*.bak.<8位日期>` 识别为过程件；④ `settle_audit` 增加 `trashOver30Days`（只统计，不删）；⑤ 自测 32 → 34 项。
- 0.3.0 — ① **回收门闭环**：`_trash` 里超过 `trashRetentionDays`（默认 30 天）的批次在 turn/end 时**真删**，不再是"只搬家"；② 删除前逐批读 manifest、逐文件核大小（对不上就整批不动），失败保留原状；③ 每次删除写 `$DSH_HOME/settle/purge.log`（批次/文件数/字节数/时间）；④ 新增 `settle_purge` 工具（默认 dryRun，只报告）；⑤ `settle_audit` 的 `trashOver30Days` 改为报告待删批次；⑥ 自测 34 → 37 项。
- 0.3.1 — 评审后加固：① `manifest.jsonl` **增量写**（每搬完一个文件立刻 append 一行），`manifest.json` 只做收尾汇总，崩在中间最多丢最后一行；② 回收门**两阶段**：过期批次先打 `.expired`，下一轮才真删（"人离开很久回来"不会一进门就丢文件）；③ 回滚**优先于**真删，且待回滚路径所在的批次整批跳过；④ 孤儿回收：目录里存在但 manifest 没列的文件（崩在 rename 与记账之间）在过期时一并收走；⑤ `stats.json` 改原子写（tmp + rename）；⑥ `plans/` 随回收门同寿命轮转；⑦ `readGraceHours` 24 → **168h 且不小于 autoMoveHours**（原来 24h 比 48h 门槛还短，读过一次也挡不住到期搬运）；⑧ 自测 37 → 39 项。
- 0.4.0 — **瘦身**：① 删掉外部 PowerShell 执行分支（`runSettlePs1` 89 行 + `resolveScript` + `spawn` 依赖），执行只走内置 settle-core；② `executor` 配置项随之删除；③ 发布物只含运行时（`index.js` / `settle-core.mjs` / `cordis.patch.yml` / `README.md`），测试不进包。源码 1133 → 1044 行、56.2 → 51.7 KB；发布物 105.5 → **73.4 KB**。
- 0.4.1 — **P1 加固**：① G4 行带内容快照 `{size, mtimeMs}`，落地前（turn/end 自动搬 与 `settle_apply`）逐条复验，size 变或 mtime 差 >1s 就跳过 —— 计划生成后被改动/删了/被同名新文件顶掉的文件不会再被按旧名单搬；`settle_apply` 改为对着**生成计划时的快照**复验（不是对着刚重算的计划，否则等于没复验）；② 0 字节 + 可弃扩展名降 G3（可能是 OneDrive/坚果云按需下载的占位桩，`stat` 拿到的是假大小）；③ 静默失败可见：`stats.addWarn` 滚动保留最近 20 条，`settle_audit.warn` 一调就能看到（不进对话上下文，不占 token）；④ 自测 39 → 43 项。
- 0.4.2 — **拆模块**（逻辑一行没改，43 项 e2e 原样通过）：`index.js` 只留配置 + 7 个工具注册 + 事件处理（1085 → 588 行）；新增 `util.mjs`（纯函数）、`judge.mjs`（静态分级）、`planner.mjs`（8 道闸 + 快照复验）、`store.mjs`（还原/回滚/真删/计划轮转）、`stats.mjs`（量化 + warn）、`runner.mjs`（执行分派）。发布物 78.4 KB。
- 0.4.3 — 按第四次评审修结构：① `verifySnapshot` 从 planner 挪到 `settle-core`（它属于落地路径，不是判定路径，避免 runner/apply 为了复验去依赖整个规划模块）；② `runner.mjs` 空壳并回 `settle-core`（删一个文件）；③ `store.mjs` 不再自己实现 `readManifestSafe`，改用 `settle-core.readManifest`（清单读写收成一处，防 schema 漂移）；④ `session/event` 入口加**事件契约校验**：`event.type` 不是字符串就记 `warn(event-contract)` 并 `return`，不再被 `silent` 吞掉（宿主字段一改，记账会静默全空却"看起来正常"）。
- 0.4.4 — ① **G3 的自动出口**（`g3AutoHours` 默认 168h）：两栖扩展名 / 未知扩展名 / 0 字节文件，前置闸都满足且过 7 天就自动进 G4（`why` 标 `delayed-auto/<原判据>`），没到点的留 G3 并带 `autoAfter` —— G3 不再是"只能等人点名"的死角；≥ 32 MiB 永不出这个口子；② 复验与预算下沉到 `runSettle` 内部（没有旁路：走到搬文件就一定先核快照）；③ 单次预算 `maxFilesPerRun`(50) / `maxBytesPerRun`(64MiB) / `maxMsPerRun`(3000ms)，超限就停、剩余留到下轮（`budgetHit` + `deferred`）；④ `RULES_VERSION` 参与 token，判定语义一改旧计划全部失效；⑤ 自测 43 → 46 项。
- 0.4.5 — **可注入时钟**（A1）：① 新增 `util.resolveNow`（number / Date / ISO / 函数 / 空值，非法值退回真实时间，纯原语）；② `buildPlan` / `purgeTrash` / `prunePlans` / `moveToTrash` / `runSettle` 全部接受 `now`，插件层由配置项 `now` 统一提供，`settle_status.clockInjected` 可观测；③ **`now` 故意不做成工具参数**（模型可设的时钟能让"文件够老"被伪造）；④ `RULES_VERSION` 与判定语义未变（旧计划继续有效）；预算里的耗时仍走真实时间（那是"这一趟跑了多久"的度量，注入了就失去意义）；⑤ 48h / 168h / 30 天三条闸门第一次被两侧钉住（`e2e` 46 → **55**、`executor` 11 → **13**）。
- 0.4.6 — ① **git 豁免收窄到 HEAD**（A2）：判据从 `git ls-files`（索引）换成 `git ls-tree -r HEAD`（已提交），一次误 `git add` 不再把构建产物变成永久豁免；只加进索引、没提交的降 **G2 `git-staged-not-committed`**（不搬，但 `git reset` 后自然回到常规判定），`git commit` 后 60s 内转 G1（judge 有 60s 缓存）；`settle_status.gitExempt` 单列「因 git 豁免」的条数。② **token 一次性**（A5）：成功执行过的 token 再调 `settle_apply` 直接拒（`token-used.json` 落盘最近 50 条，进程重启后仍挡重入；失败/过期/被锁挡住的不占额度）；台账记 `token-used`。③ **静默失败可见**（D13）：`last-check.txt` 追加 `⚠ N 条静默失败（settle_audit 看详情）`，只落文件、不进上下文；④ 自测 55 → **68**、executor 13 项（同秒合并改用注入时钟，消掉跨秒 flake）。
- 0.4.7 — ① **云占位桩真检测**（A4）：新增 `attrs.mjs`（一次 spawn 批量取 Windows `Attributes`，失败返回 `null` 而不是空 Map，平台门非 Windows 直接不探），在**落地那一刻**只探本轮要搬的前 20 个（实测一次 spawn 约 0.4~1.1s，放"每次出计划"太贵），命中 `ReparsePoint/Offline` 的剔出搬移名单、记 `cloud-placeholder` warn，并写进 `attrs-cache.json` 负缓存（7 天、≤200 条）——下一轮 judge 直接判 `G1:cloud-placeholder`，不再 spawn。② **还原保留时间戳**（A3）：`restoreOne` 统一还原路径 —— 同卷 rename、跨卷 `copyFile + utimes(mtime/atime) + unlink`，失败回滚目标、源不动、原因结构化；ACL 拿不到就如实报 `aclNotRestored` 并记 `restore-acl` warn，不假装成功；manifest 行起记 `atime`。③ **只读/系统属性**（B7）：`classifyDenied` 纯函数按 `System` → `system-file`、`ReadOnly` → `read-only`、探针不可用退写位，否则仍记 `move-failed:CODE`。④ **硬链接**（B8）：`nlink > 1` 直接 skip `hardlink`（搬走一个名字会让另一路径断裂）。⑤ 自测 68 → **79**、executor 13 → **22**。
- 0.4.8 — ① **身份归一**（B6）：`identOf` 用 `realpathSync.native` + 小写作身份键（记忆化建在 `buildPlan` 内，一趟一份），`Foo.txt` / `foo.txt` / `FOO~1.TXT` 折成同一条；落进计划的 `path` 换成规范路径（保住真实大小写），台账仍记模型实际用的拼法。② **拆 `ledger.mjs`**（C9）：`Ledger` + 一次性 token 落盘搬出去，`index.js` 679 → 642 行。③ **拆 `plans.mjs`**（C10）：`writePlan` / `prunePlans` 从 `store.mjs` 挪走（它管计划文件、不管 `_trash`）。④ **`util.mjs` 纪律守卫**（C11）：e2e 断言 util 源码不含分级/时限词、导出面**完全等于**白名单 —— 顺手往 util 塞业务逻辑会被当场挡住。⑤ 自测 79 → **86**、executor 22 → **24**。
- 0.4.9 — **目录级通路 `workdir-bulk`**：`bulkDirs`（默认 `["_work"]`）下的文件**不要求台账有记录**也能进候选（`_work/` 按 AGENTS.md 第 13 条就是过程件区，这是约定不是猜测），但仍逐条过 judge（G1 优先）、引用保护、冷却、48h 年龄；执行侧**完全复用** `runSettle`（快照复验 / 预算 / 撞名 `~1` 不覆盖 / 占位桩 / 硬链接 / 只读）。这解决了一个真问题：节点子进程造出来的过程件插件以前完全看不见，只能靠那个会覆盖同名文件的老脚本。另：`judge` 的 `_keep.txt` 按 root 缓存 60s（bulk 会 judge 上千个文件）。自测 86 → **95**。
- 0.4.10 — ① **`_work/**` 里的 `.md` 走 `bulk-soft/doc-ext`**（G3，168h 后自动搬）：`_work` 里的 `.md` 是过程件不是交付物，但也不该 48h 就搬；根目录政策不变，`_keep.txt` 优先。② **bulk 遍历在 `neverDirs` 上剪枝**：不再走进 `node_modules`/`.git`/`.dsh`/`_trash`（0.4.9 是硬编码列表，漏了 `.dsh`），剪枝列表改由 `config.neverDirs` 驱动，两边不再漂。③ **修一个真 bug**：`judge` 里 `keep-glob` 原来排在 `deliverable-ext`/`deliverable-name` **之后**，意味着把 `*.md` 写进 `_keep.txt` 一直是空操作 —— 现在 keep 提到最前（两者都是 G1，只改 `why`）。④ 自测 95 → **102**。
- 0.4.11 — **「假债务」审计后的一轮修正**（报的数 ≠ 真正会动的集合，五处同源）：① `listTrashBatches` **递归统计**并返回 `deep`（改前只数顶层，嵌套批次报成「1 个 / 11MB」，实际 14252 个 / 258MB）；② `settle_audit.trashOver30Days` 改用 `trashRetentionDays` + 注入时钟（改前硬编码 30 天、用 `Date.now()`，配置与报数可以不一致）；③ **回收门重写**：孤儿按递归扫（任意层）、没有 manifest 的非空批次按 `no-manifest` 回收、删完自底向上清空并**复核残留**——有残留就 `skipped: partial` 且保留 `.expired`/`manifest.json`（改前会报"已删"却留着嵌套文件，下一轮因 manifest 已删而永久卡住）；④ turn/end 的**自动搬**与**反悔自动回滚**也计入 `moved`/`restored`（改前只统计手动那一路）；⑤ `settle_audit.verdict` 改用 `alarm` 而不是 `regret`（改前回滚完成后仍一直说「自动搬已暂停」）；⑥ 顺手删掉 `DEFAULTS` 里重复声明的 `disposableExtensions`（前一份是死代码）；⑦ 自测 102 → **111**、executor 24 → **26**。
- 0.4.12 — **manifest 路径围栏**（安全）：`restoreBatch` / `rollbackPaths` / `purgeTrash` 之前直接信 `manifest.json` 里的 `from`/`to`，一个伪造/损坏的 manifest 就能把工作区外的文件删掉（实测：`to` 指向批次目录外 → 回收门删掉了工作区外文件）。现在三处都在解释 manifest 时校验 `isInside(to, 批次目录)` 与 `isInside(from, root)`，越界记 `outside-manifest` 并跳过。测试：executor 26 → **29**（三条逃逸用例，改前伪造 manifest 能删掉 `victim.txt`，改后文件仍在原位）。
- 0.4.13 — **与两个云端 Bot 评审后的两条 P0/P1**：① **事件契约失效即停自动写路径**（E）：`tool/call` 缺 `name`/`turn`、`turn/end` 缺 `turn`、`event.type` 非字符串 → 标记该会话，`turn/end` 只记账、只出计划，跳过自动搬/自动 purge/反悔回滚，记 `event-contract-broken` warn；只读工具照常。原因：契约一坏，台账记账静默全空，而 `_work` bulk 通路不看台账，引用保护和交付登记全失效时会"盲眼自动搬"。② **回收门 sha256 复验**（F②）：真删前 `sha256File(to)` 与 manifest 比对，不符整批 `content-mismatch`、缺 hash 记 `no-checksum` 并进 shield（不被孤儿扫描顺手删）；顺带把「残留条目」纳入 partial 判定（junction 会让 `rmdir` 失败却曾报 purged）。自测 111 → **115**、executor 29 → **32**。
- 0.4.14 — **台账的 purge 行只记「真删」**：turn/end 的自动回收门以前把「打 `.expired` 标记」那一轮（`files=0`）也记成 `t:"purge"`，于是台账里「purge 发生 N 次」和「真删 N 次」对不上；现在 `files>0` 才记，`batches` 也只数真删的批（与 `settle_purge` 人工路径对齐）。自测 115 → **117**。
- 0.4.15 — **bulk 通路独立的年龄门槛 `bulkAgeHours`**：`_work` 这类声明过的过程件区，垃圾本来就不该躺满 48h。默认 48（行为与以前完全一致），运行配置可单独调低（本机 `cordis.patch.yml` 是 **12**，用户明确要求，先观察真实效果）；主通路（台账驱动的九道闸）仍是 `autoMoveHours` 48h。防护不减：会话空闲闸（6h）、引用保护、`judge`（G1）、`.md→168h`、`_keep.txt` 都还在，这只是"垃圾少躺半天"。`settle_status.bulkAgeHours` 可观测。自测 117 → **121**。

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
