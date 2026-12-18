<p align="center">
  <img src="assets/icon.png" alt="settle-ledger 图标" width="96" />
</p>

# settle-ledger

> **懂会话生命周期的 AI 工作区过程件自动清理插件。**
> 不靠文件名猜、不弹确认框、不碰正在迭代的项目——作业跑完或归档后，悄悄把过程文件打扫干净，且随时可还原。

当前版本 **0.5.2** · 首个适配：DSH（DeepSeek Harness） · 平台：Windows 已实测，macOS / Linux 兼容未实测 · 许可：MIT

---

## 一眼看懂：装前 vs 装后

<p align="center">
  <img src="docs/assets/before-after.svg" alt="启用 settle-ledger 前后工作区对比" width="100%" />
</p>

---

## 它和其他清理插件差在哪？

市面上已有按规则或模型评估清理工作区的插件，但大多停留在**「事后扫盘 → 弹清单让用户点确认」**。`settle-ledger` 在三个核心维度上走了完全不同的路：

1. **看行为记账，不事后靠猜（0 token）**
   从每一次 `tool/call` 和 `turn/end` 开始记账，清楚知道每个文件**是谁写的、有没有被反复修改、有没有被其他会话读过、那一轮有没有异常中断**。纯本地事实判定，不调模型、不花 token、不靠玄学正则。
2. **懂任务性质，接通归档与置顶**
   自动区分**一次性流水线作业**（空闲 2 小时就清）和**反复修改/可能回退的迭代项目**（长保护不动）；直接监听 DSH 的**归档 / 取消归档 / 置顶**状态——置顶自动保护，归档即确认清理。
3. **全程 0 交互 + 反悔自动回滚**
   源头隔离（`.dsh-scratch/<会话ID>/`）+ 外部回收区（工作区连 `_trash` 都不留）+ 删空目录 + 到期自动真删；万一搬走的文件后续又被读到，插件会**自动按文件搬回原位并熔断暂停**，机制自己兜底。

---

## 15 天真机实测数据

作者本机（Windows，DSH `web` profile）2026-12-02 ~ 12-17 连续日常运行记录：

| 指标 | 实测结果 |
|---|---|
| 累计移出过程件 | **2,588 个文件**（全程后台静默，0 手动确认） |
| 自动两阶段真删释放空间 | **51 批 / 16,271 文件 / 释放 377.38 MB**（含满 7 天临时批与满 30 天历史积压批） |
| 反悔自动回滚实弹验证 | **触发 1 次 → 自动搬回原位 1 次**（过期移走的 `build.py` 再次被读时自动救回，0 丢失） |
| 实时捕获会话归档 | **14 次**；工作区新增 `_trash` 目录 **0** |
| 台账自动压缩 | `4.25 MB (16,123 行)` → **`2.57 MB (9,711 行)`**（瘦身 ~40%）；单次规划 **0.26 秒** |
| 系统告警与巡检稳定性 | 异常告警 **0 条**；v0.5.1 后后台巡检失败 **0 次** |

> [!NOTE]
> 以上数据来自作者单机实测。期间确实发生过 1 次过期移走后又被读取的情况，并由「反悔自动回滚」机制无损搬回原位——这正是本插件坚持「只移不直接删 + 保留期可还原 + 自动回滚」的意义。

---

## 核心工作流程

<p align="center">
  <img src="docs/assets/workflow.svg" alt="settle-ledger 核心生命周期与会话分流流程" width="100%" />
</p>

### 四种会话状态的判定口径

| 会话状态 | 自动判定信号 | 处理策略 |
|---|---|---|
| **一次性作业** | 单向推进（如 task1 → taskn），同一文件未被跨轮反复修改，每轮正常结束 | 空闲 **2 小时**后自动移出工作区；同会话内部流水线读不挡清理 |
| **已归档会话** | 在 DSH 侧边栏点击「归档」 | 预留 **30 分钟**防误操作缓冲，到期自动移出（30 分钟内取消归档立刻撤回） |
| **迭代任务** | 同一文件跨多轮反复编辑、触碰项目目录或 Git 文件、或有异常中断轮次 | 保持 **48 小时 ~ 7 天**长冷却与引用保护，随时回退不丢过程件 |
| **置顶会话** | 在 DSH 侧边栏被「置顶」 | 同迭代任务，优先保护 |

> [!IMPORTANT]
> **关于「归档」的约定**：启用本插件后，在 DSH 中**归档会话 = 确认该会话已结束、希望把它的过程文件清理干净**。归档后 30 分钟内取消归档可立刻中止；即使已被移走，7 天内仍可通过 `settle_restore` 完整找回。

---

## 怎么保证不会删错？

清理工具最怕误删。`settle-ledger` 用**六层防误删安全网 + 反悔自动回滚闭环**把风险压到最低：

<p align="center">
  <img src="docs/assets/safety-rollback.svg" alt="六层防误删闸门与反悔自动回滚闭环" width="100%" />
</p>

- **随时手写豁免**：在工作区根目录建 `_keep.txt`，一行一个 glob（支持 `dir/**`），60 秒内生效，优先级高于一切自动清理规则。
- **机制自动兜底**：万一被移走的文件后续又被会话读取，插件会自动检测反悔（`regret > 0`），按文件粒搬回原位并暂停自动清理，仅在真正异常时发出告警。

---

## 安装与使用（DSH）

### 安装

- **方式一（推荐 · 插件市场一键安装）**：打开 DSH → **Plugin Market（`dshmarket`）** → 搜索 `dsh-settle-ledger` 点击安装。
- **方式二（命令行从 npm 秒装）**：

```powershell
# 从 npm 安装（推荐，速度快）
dsh plugin --profile web add settle-ledger

# 或从 GitHub 安装
# dsh plugin --profile web add github:YUANHONGSHENG/dsh-settle-ledger

# 确认配置已加载
dsh --profile web --dump-config | Select-String settle-ledger

# 重启 dsh web 生效
```

重启后在会话里调用 `settle_status`，看到 `enableSessionModes: true`、`trashDir: "external"`、`scratchDir: ".dsh-scratch"` 即表示正常运行。

### 常用配置（`cordis.patch.yml`）

默认配置就是开箱即用的推荐值，一般无需修改：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `dryRun` | `false` | 设为 `true` 只出计划、不动文件（适合先观察） |
| `enableSessionModes` | `true` | 开启作业态 / 迭代态 / 置顶 / 归档自动区分 |
| `batchIdleHours` | `2` | 一次性作业会话空闲多久后移出工作区（小时） |
| `archiveGraceMinutes` | `30` | 归档后的防误操作缓冲时间（分钟） |
| `scratchDir` | `.dsh-scratch` | 会话专属临时目录（相对工作区根） |
| `trashDir` | `external` | 回收区放在 `~/.dsh/settle/trash/`；设为 `null` 则退回 `<工作区>/_trash` |
| `scratchRetentionDays` | `7` | 临时目录 / 归档批次在回收区的保留天数 |
| `trashRetentionDays` | `30` | 兜底通路批次的保留天数 |
| `sweepIntervalMinutes` | `15` | 后台静默巡检间隔（分钟），`0` 为关闭 |
| `quietNote` | `true` | 平时静音，不向模型上下文注入待结算提醒 |

### 可用工具

| 工具 | 作用 |
|---|---|
| `settle_status` | 查看当前状态与累计清理空间（`reclaimed: { batches, files, mb }`） |
| `settle_restore` | 列出回收区批次；传入 `batch` 一键整批还原（不覆盖同名文件） |
| `settle_audit` | 查看提案数、反悔数、已搬数、已还原数及异常告警 |
| `settle_deliver` | 手动声明交付物，永久保留 |
| `settle_plan` / `settle_apply` | 手动预览计划 / 手动执行（日常无需调用） |
| `settle_purge` | 手动触发回收区过期批次清理（默认 `dryRun: true` 只预览） |

### 暂停或卸载

- **临时停手**：将 `cordis.patch.yml` 中的 `dryRun` 改为 `true` 并重启。
- **彻底卸载**：执行 `dsh plugin --profile web remove settle-ledger`。已移走的文件仍保存在 `~/.dsh/settle/trash/`，可先用 `settle_restore` 或按 `manifest.json` 搬回。

---

## 与同类插件对比

`settle-ledger` 在分级与事务清单机制上参考了社区已有优秀项目（仅参考设计机制，未复制代码）：

| 维度 | [dsh-workspace-hygiene](https://github.com/taoshi1999/dsh-workspace-hygiene) | [dsh-workspace-sweeper](https://github.com/ya123-4/dsh-workspace-sweeper) | **settle-ledger** |
|---|---|---|---|
| 判定依据 | 策略分级 + 模型评估 | 规则引擎（年龄/文件名） | **事件台账（谁写/谁读/是否收尾），0 token** |
| 移动 + 清单 + 还原 | 有 | 有 | 有（纯 Node，跨卷保时间戳） |
| 自动区分作业 vs 迭代 | — | — | **有** |
| 归档 / 置顶原生联动 | — | — | **有（实时监听，取消归档即撤回）** |
| 会话级源头隔离 | — | — | **有（`.dsh-scratch/<会话ID>/`）** |
| 反悔自动回滚 | — | — | **有** |
| 日常人工确认 | 需面板确认 | 部分需要 | **全程 0 交互** |

> [!NOTE]
> `dsh-purge`、`dsh-workspace-cleaner`、`dsh-session-hygiene` 等插件清理的是 DSH 自身的对话日志与缓存，不处理本地工作区过程件，可与本插件互补共存。对比基于公开资料整理，其他插件可能已持续更新。

---

## 已知限制与路线图

**已知限制**
- **平台实测范围**：目前仅在 Windows 上完整实测；核心执行器为纯 Node.js（macOS / Linux 理论可用但未实测），云盘占位桩属性探针仅支持 Windows。
- **客户端适配**：当前仅提供 DSH 适配器；其他 AI 客户端待后续扩展。
- **源头隔离依赖智能体配合**：若智能体偶发将过程件写到 `.dsh-scratch/` 之外，会走台账九道闸兜底；其中 shell 变量动态拼出的路径可能漏记（保守策略：宁可少清，绝不误删）。
- 工作区非临时目录内 ≥ 32 MB 的单个文件不会自动清理，保留人工确认。

**路线图**
- [x] 会话模式自动区分（作业态 / 迭代态 / 置顶 / 归档）与源头隔离
- [x] 外部回收区 + 空目录清理 + 分层静默真删
- [x] 台账自动安全压缩与大台账性能防卡顿（4.25 MB 台账单次计划 ~0.26 秒）
- [ ] 抽离核心为独立引擎，提供 Claude Code / Cursor Hooks 适配器
- [ ] macOS / Linux 实测
- [x] 发布 npm 与 DSH 插件市场（[`settle-ledger`](https://www.npmjs.com/package/settle-ledger) · [awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/YUANHONGSHENG/dsh-settle-ledger/)）

---

## 更多文档

- [docs/DESIGN.md](docs/DESIGN.md)：完整判定规则、事件契约、模块清单与版本演进
- [OPS.md](OPS.md)：运维排错与应急回滚手册

## 许可

[MIT](LICENSE)
