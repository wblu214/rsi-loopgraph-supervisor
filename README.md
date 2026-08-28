# LoopGraph Supervisor

一个 **DSH-first、Harness-neutral、可持久恢复** 的 LoopGraph Supervisor 的 MVP。

它把「Agent 执行 → 验证 → 循环 → HITL → 版本晋级」建模为一张可观测、可暂停、可恢复、可回滚的**有向图**，并用**事件溯源 + 快照**把每一步都落到磁盘上——用于监督 **RSI（Recursive Self-Improvement，递归自我改进）** 这类需要反复「产出 → 验证 → 改进 → 晋级」的 Agent 工作流。

> 这是面向「AI-native / FDE」岗位的作业交付物。核心诉求不是堆一个能跑的东西，而是**清楚地说明每一个决策为什么这么做**。详见 [`docs/DECISIONS.md`](docs/DECISIONS.md)（决策记录）与 [`docs/ASSIGNMENT.md`](docs/ASSIGNMENT.md)（对作业的逐条回应）。

---

## 一句话解释「为什么需要它」

DeepSeek Harness（DSH）本身已经很强：事件溯源的会话、Agent Loop（调模型→跑工具→循环）、Goal 自动续跑、Subagent、Workflow 编排。但它的官方能力里有两个**明确写出来的空白**：

- `dsh-workflow`：「**没有日志化或恢复**——脚本、子 agent 进度和中间值均不设检查点，进程重启后无法继续运行。」
- `dsh-goal`：「**只负责状态，不负责任务调度**」「**没有独立评估器**」。

也就是说：DSH 能「跑一个循环」，但**没有一个东西**能把这个循环当作一张图来**监督**——中途暂停、崩溃后从原地恢复、回滚到某一步、在关键节点要人拍板、把产出从 `draft → verified → released` 逐级晋级。

LoopGraph Supervisor 补的就是这个空。它是 Agent Loop **之上**的一层监督器。

---

## 核心设计（三个关键词）

### 1. LoopGraph —— 把「循环」建模成「图」

不再把 RSI 当成一条平铺的 while 循环，而是四类节点的图：

| 节点 | 语义 | 谁来做 |
|------|------|--------|
| `execute` | 产出 / 改进 artifact | Agent（经 harness） |
| `verify` | 验证 artifact 是否达标 | Agent（经 harness） |
| `gate` | 人类拍板（HITL） | **人**（approve / reject） |
| `promote` | 版本晋级（draft→verified→released） | 引擎 |

边带条件（`pass` / `fail` / `always`），`verify` 失败就顺着 `fail` 边回到 `execute` 形成**迭代循环**，通过就顺着 `pass` 边走向 `gate` / `promote`。这张图本身就是可观测、可干预的对象。

### 2. Harness-neutral —— 核心不 import 任何 Harness

核心引擎只依赖一个 **`HarnessAdapter` 接口**（一个方法：`run(WorkUnit) → HarnessResult`）。

```
src/core/*            ← 纯 TS，零 DSH 依赖（harness-neutral）
src/adapters/mock/*   ← 确定性 mock，跑 demo 和测试
src/adapters/dsh/*    ← DSH-first 集成：DshHarnessAdapter + Cordis 插件
```

要换 Harness（Claude Code / Codex / LangGraph / DSH），只写一个 adapter。这就是「DSH-first，但 Harness-neutral」：**首选 DSH 落地，核心却不被 DSH 锁死**。

### 3. 可持久恢复 —— 事件溯源 + 快照

每次状态迁移都会：

1. 向 **`*.events.jsonl`** 追加一条不可变审计事件（可观测、可回放）；
2. 向 **`*.snapshots.jsonl`** 追加一份完整快照（最后一行为当前状态，前面的行是**回滚点**）。

崩溃后 `load()` 直接读快照恢复；`rollback(nodeId)` 恢复某个节点执行前的快照。审计日志只追加、从不改写。

---

## 快速开始

```bash
npm install
npm run demo      # 确定性演示：无需 LLM / 无需 API key
npm run web       # Web 可视化面板：http://127.0.0.1:3210
npm test          # 5 个测试：happy path / pause / rollback / recovery / 迭代上限
npm run typecheck # tsc --noEmit
```

`npm run demo` 会逐步演示：**创建 → 暂停 → 回滚 → 恢复 → HITL 拒绝（回到循环）→ 崩溃恢复 → HITL 通过 → 版本晋级 → 审计日志**，全程可复现。

### Web 可视化面板

```bash
npm run web     # 然后浏览器打开 http://127.0.0.1:3210
```

一个零依赖（Node 内置 `http` + 原生 SVG）的实时仪表盘，让你**观察并操控**一个正在跑的 run：

- 顶部状态栏：`status / stage / iteration / cursor / artifact`
- 中间 **LoopGraph 图**：节点按状态着色（灰=pending / 蓝=running / 绿=completed / 红=failed / 橙=awaiting HITL），`fail` 回环边红色、`pass` 边绿色；**点击节点可回滚到该节点执行前**
- 控制按钮：Start / Pause / Resume / Approve / Reject / Rollback / Reset
- 右侧：版本晋级历史 + append-only 审计日志

它和 CLI demo 共享同一个 `rsiGraph`（`src/demo/graph.ts`），数据落盘到 `.demo-data/`，服务重启后会**自动恢复**上次的 run（`load()`）。

---

## 能力矩阵（对应作业要求）

| 作业要求 | 落地方式 |
|----------|----------|
| 可观察 | `*.events.jsonl` 审计日志 + 完整快照 + `versions[]` 晋级历史 |
| 可暂停 | `pause()` → 在下一个节点边界停下，写入 `paused` 事件 |
| 可恢复 | 快照 `load()`；`resume()` 从暂停/回滚点继续 |
| 可回滚 | `rollback(nodeId)` 恢复节点执行前的快照 |
| HITL | `gate` 节点 + `approve()` / `reject()`（reject 回到循环重做） |
| 版本晋级 | `promote` 节点 + `versions[]`（draft→verified→released） |
| DSH-first | `DshHarnessAdapter` 用 `ctx.subagents` 委派每个节点；Cordis 插件注册 `loopgraph` 工具 |
| Harness-neutral | 核心只依赖 `HarnessAdapter` 接口；mock/dsh 两个实现互换 |

---

## 项目结构

```
src/
  core/
    types.ts      # 领域模型（节点/边/快照/事件/版本）
    harness.ts    # HarnessAdapter 接口（唯一 seam）
    store.ts      # JsonlStore：events + snapshots 两个 append-only JSONL
    engine.ts     # LoopGraphSupervisor 状态机
    index.ts
  adapters/
    mock/mockHarness.ts   # 确定性 mock（demo/测试用）
    dsh/dshHarness.ts     # DSH-first adapter（ctx.subagents 委派）
    dsh/plugin.ts         # Cordis 插件（在 DSH 内编译）
  demo/run.ts             # 可运行 demo（CLI）
  demo/graph.ts           # 共享的 RSI 示例图
  web/server.ts           # Web 仪表盘服务（零依赖 node:http）
  web/index.html          # Web UI（原生 SVG + vanilla JS）
test/engine.test.ts       # node:test 测试
docs/
  DECISIONS.md            # 决策记录（为什么这么做）
  ARCHITECTURE.md         # 架构细节
  ASSIGNMENT.md           # 对作业的逐条回应
```

---

## 文档

- [`docs/DECISIONS.md`](docs/DECISIONS.md) —— 每个关键决策的「为什么」
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) —— 状态机、持久化、边跟随的细节
- [`docs/ASSIGNMENT.md`](docs/ASSIGNMENT.md) —— 如何回应该岗位作业的每一条要求
- [`resume.md`](resume.md) —— 简历草稿
