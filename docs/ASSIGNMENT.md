# 对作业的逐条回应

> 作业原文（核心）：
> 通过 DSH 构建一个 **DSH-first、Harness-neutral、可持久恢复**的 LoopGraph Supervisor，使 Agent **执行、验证、循环、HITL 和版本晋级**都可观察、可暂停、可恢复、可回滚。一个可运行的 demo 就行；最重要的是**清楚自己做了什么、为什么这么做**。

下面是我对自己做的这件事的「自证」——不是罗列功能，而是说清楚每一步的**动机**。

---

## 1. 我先把三个术语定义清楚，再动手

做之前我花时间确认了这几个词，因为它们决定方向：

- **FDE = Forward Deployed Engineer**（前置部署工程师）：把 AI/Agent 能力**前置部署到客户真实场景并落地**。这直接影响了架构决策——见第 3 点「harness-neutral」。
- **RSI = Recursive Self-Improvement**（递归自我改进）：Agent 反复「产出 → 验证 → 改进」，需要监督。
- **DSH = DeepSeek Harness**：基于 Cordis 的「一切皆插件」Agent harness，核心是**事件溯源**（session 日志是唯一真源）。

我还读了 DSH 的关键包文档，找到了它**明确承认的两个空白**（这成了整个作业的「题眼」）：

> - `dsh-workflow`：「没有日志化或恢复——脚本、子 agent 进度和中间值均不设检查点，进程重启后无法继续运行。」
> - `dsh-goal`：「只负责状态，不负责任务调度」「没有独立评估器」。

**结论**：DSH 能跑循环，但缺一个「把循环当图来监督」的东西。我的 LoopGraph Supervisor 就是补这个空。这不是拍脑袋，是读了源码文档后的定点切入。

---

## 2. 我交付了什么

一个**可运行、可测试、可复现**的 MVP（不是 PPT）：

| 交付物 | 状态 |
|--------|------|
| `src/core/` — harness-neutral 引擎 + 持久化（零 DSH 依赖） | ✅ 运行 + 测试通过 |
| `src/adapters/mock/` — 确定性 adapter | ✅ 驱动 demo 和 5 个测试 |
| `src/adapters/dsh/` — DSH-first adapter + Cordis 插件 | ✅ 代码完整，标注为需在 DSH 内编译 |
| `src/demo/run.ts` — 演示全生命周期 | ✅ `npm run demo` 直接跑 |
| `test/engine.test.ts` — 5 个测试 | ✅ 全绿 |
| 文档（README / DECISIONS / ARCHITECTURE / ASSIGNMENT） | ✅ |

验证命令：

```bash
npm run demo       # 创建→暂停→回滚→恢复→HITL→崩溃恢复→晋级→审计
npm test           # 5/5 通过
npm run typecheck  # tsc --noEmit 通过
```

---

## 3. 逐条回应作业要求

### 「DSH-first」
- `DshHarnessAdapter` 把每个节点委派给 DSH 的 `ctx.subagents` 子 agent。
- `plugin.ts` 是标准 Cordis 插件（`apply(ctx)` + `defineTool`），在 DSH 内注册 `ctx.loopgraph` 服务和 `loopgraph` 工具。
- 设计哲学直接对齐 DSH 的「事件溯源」「一切皆插件」「能力 seam」。
- **但**：核心不 import DSH，所以「DSH-first」是**首选落地路径**，不是**唯一锁定**。

### 「Harness-neutral」
- `src/core/` 里 `grep` 不到任何 `@deepseek-ai`——核心只依赖 `HarnessAdapter` 接口。
- 换 harness = 写一个 adapter（`mock` 和 `dsh` 就是同接口的两个实现，已经是证明）。
- 这正是 FDE 的价值：**同一套监督逻辑，前置部署到不同客户的 harness 现场**。

### 「可持久恢复」
- 每个 run 两个 append-only JSONL：`events`（审计）+ `snapshots`（快照链）。
- `load()` 从快照最后一行恢复，`rollback()` 从快照链恢复任意节点执行前状态。
- 测试里有「崩溃恢复」用例：跑一半 → 新建 store/harness → `load()` → 状态精确重建 → 继续 approve 完成。

### 「可观察」
- `*.events.jsonl` 记录每一次迁移（`node/started`、`node/completed`、`gate/requested`、`version/promoted`、`paused`、`rolled_back`……）。
- `snapshot` 是任意时刻的完整投影（每个节点的状态、阶段、迭代号、当前 artifact）。
- `versions[]` 是晋级历史（draft→verified→released）。

### 「可暂停 / 可恢复」
- `pause()` 设标志，引擎在**节点边界**停下；`resume()` 从暂停点继续。
- demo 第 2 步演示了「跑一个节点 → 停」，第 4 步演示「恢复 → 跑到 HITL」。

### 「可回滚」
- `rollback(nodeId)` 恢复该节点执行前的快照，节点回到 pending，`resume()` 重跑。
- demo 第 3 步演示了把已完成的 `execute` 回滚回 pending。

### 「HITL」
- `gate` 节点 + `approve()` / `reject()`。`reject` 有领域语义：阶段降回 `draft`、顺着 `fail` 边回到 `execute` 重做一轮。
- demo 第 5 步演示 reject 让循环继续到 iteration 3，第 7 步演示 approve 放行。

### 「版本晋级」
- 显式 `draft → verified → released`，`promote` 节点 + `versions[]` 晋级日志。
- demo 第 8 步打印晋级历史。

### 「可运行的 demo」
- `npm run demo`，确定性、无密钥，任何机器可复现（见 D10）。

---

## 4. 我最想证明的一点：我清楚每个决策

功能谁都能写，**「为什么」才是这道作业的考点**。我把 12 个关键决策写成了 ADR（[`docs/DECISIONS.md`](DECISIONS.md)），每个都包含「替代方案」和「选择理由」。举三个最能说明问题的：

1. **为什么用图不用循环**（D1）：因为「暂停/回滚/晋级」需要**可命名的位点**，扁平循环没有节点边界。
2. **为什么 HITL 是节点而不是开关**（D5）：因为 `reject` 是领域动作（降级+重做），不是「取消暂停」。
3. **为什么 demo 用 mock 而不是接真 LLM**（D10）：因为监督器的正确性是**控制面正确性**，必须可复现；接真 LLM 会把「控制面对不对」淹没在「模型输出随机性」里。

这些不是事后补的漂亮话，而是**决定了代码长什么样**的选择——你看代码结构就能对得上（例如 `core/` 零依赖对应 D4，`snapshots.jsonl` 对应 D2/D3）。

---

## 5. 我也诚实标注「没做到什么」

真正的工程能力包含**知道边界**：

- DSH adapter 是按公开接口写的，但**没在本仓库运行时验证**（需在 DSH 部署内编译运行）；本仓库可运行、可测试的是 core + mock + demo。这一点在 README、ARCHITECTURE「已知边界」里都写明了，没有含糊。
- 回滚的「跨进程重启后再回滚」语义、并发分支执行、事件 payload 的强类型化，都标注为「生产化事项」，没有假装已经解决。

---

## 6. 如果给我更多时间，我会做

1. 把 `Storage` 换 SQLite，加跨进程租约，解决 D7 标注的回滚边界。
2. 用 DSH 的**可继续子 agent**复用会话，替代每次节点都新建一次性子 agent（D11 的代价）。
3. 给 `plugin.ts` 补一个真实 DSH 冒烟测试。
4. 加一个最小的 Web/终端 TUI，让「可观察」从 JSONL 变成可视化图。
