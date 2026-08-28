# 架构

这份文档讲**实现细节**：状态机怎么转、边怎么跟随、持久化怎么落盘、崩溃后怎么恢复。配合 [`DECISIONS.md`](DECISIONS.md)（为什么）一起读。

---

## 0. 架构图（速览）

四张图：分层、LoopGraph、状态机、数据流。GitHub 会把这些 Mermaid 代码块渲染成彩色矢量图。

### 0.1 分层架构

```mermaid
graph TD
    subgraph PRES["展示层"]
        CLI["CLI · demo/run.ts"]
        WEB["Web 面板 · web/"]
    end

    subgraph ADAPT["接入层 adapters · 实现 HarnessAdapter"]
        MOCK["mockHarness<br/>确定性假实现"]
        DSH["DshHarnessAdapter<br/>ctx.subagents 委派"]
        PLUGIN["plugin.ts<br/>Cordis 插件"]
    end

    subgraph CORE["core · harness-neutral · 零 DSH 依赖"]
        ENGINE["engine.ts<br/>LoopGraphSupervisor 状态机"]
        HARNESS["harness.ts<br/>HarnessAdapter 接口"]
        STORE["store.ts<br/>JsonlStore"]
        TYPES["types.ts<br/>领域模型"]
    end

    DISK["磁盘持久化<br/>events.jsonl + snapshots.jsonl"]

    CLI --> ENGINE
    WEB --> ENGINE
    MOCK --> HARNESS
    DSH --> HARNESS
    PLUGIN --> DSH
    ENGINE --> HARNESS
    ENGINE --> STORE
    ENGINE --> TYPES
    STORE --> DISK
```

### 0.2 LoopGraph（作业那张图）

```mermaid
graph LR
    START((start)) --> EXE["execute<br/>干活/改进"]
    EXE -->|always| VER["verify<br/>验证"]
    VER -->|"pass 通过"| GATE["gate<br/>人工签字 HITL"]
    VER -->|"fail 不过"| EXE
    GATE -->|"pass 签"| PRO["promote<br/>晋级 → released"]
    GATE -->|"fail 不签"| EXE
    PRO -->|always| ENDN((end))
```

### 0.3 一次 run 的状态机

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> running : start()
    running --> paused : pause()
    paused --> running : resume()
    running --> awaiting_hitl : 遇到 gate
    awaiting_hitl --> running : approve / reject
    running --> rolled_back : rollback()
    rolled_back --> running : resume()
    running --> completed : 走完全部节点
    running --> failed : 异常 / 超过迭代上限
    completed --> [*]
    failed --> [*]
```

### 0.4 数据流 / 持久化

```mermaid
graph TD
    ENGINE["engine.ts<br/>状态机"]

    EMIT["emit()<br/>每次状态迁移"]
    PERSIST["persist()<br/>每个节点边界"]

    EVENTS["events.jsonl<br/>审计日志（append-only）"]
    SNAPS["snapshots.jsonl<br/>快照链（append-only）<br/>最后一行 = 当前状态"]

    LOAD["load() 崩溃恢复"]
    AUDIT["audit() 可观测"]

    ENGINE --> EMIT
    ENGINE --> PERSIST
    EMIT -->|"追加一行事件"| EVENTS
    PERSIST -->|"追加一行快照"| SNAPS
    SNAPS -->|"读最后一行 → 当前状态"| LOAD
    EVENTS -->|"读全部 → 审计轨迹"| AUDIT
    LOAD -->|"重建 state + seq"| ENGINE
```

---

## 1. 分层

```
┌─────────────────────────────────────────────────────────────┐
│  demo/run.ts           可运行演示                            │
├─────────────────────────────────────────────────────────────┤
│  adapters/dsh           DSH-first 集成                       │
│    dshHarness.ts        HarnessAdapter 的 DSH 实现           │
│    plugin.ts            Cordis 插件（ctx.loopgraph + 工具）   │
│  adapters/mock          mockHarness.ts 确定性实现            │
├─────────────────────────────────────────────────────────────┤
│  core（harness-neutral，零 DSH 依赖）                        │
│    engine.ts            LoopGraphSupervisor 状态机           │
│    store.ts             JsonlStore（events + snapshots）      │
│    harness.ts           HarnessAdapter 接口（唯一 seam）      │
│    types.ts             领域模型                              │
└─────────────────────────────────────────────────────────────┘
```

依赖方向是**单向向下**：`demo → adapters → core`，且 `core` 只依赖 Node 内置模块。这是 D4（harness-neutral）的物理体现。

---

## 2. 领域模型

### 2.1 节点（NodeSpec）

| kind | 谁执行 | 产出 | 触发下一个节点的 `ok` |
|------|--------|------|------------------------|
| `execute` | harness | `artifact`（写入 `currentArtifact`） | `ex.ok` |
| `verify` | harness | `score` / `reason` | `v.ok` |
| `gate` | 人 | `decision`（approve/reject） | `approve → true` |
| `promote` | 引擎 | 阶段晋升 + `versions[]` | `true` |

### 2.2 阶段（Stage）

```
draft ──verify 通过──▶ verified ──promote 节点──▶ released
  ▲                        │
  └── gate 拒绝 / verify 失败 ──┘（回到 execute 重做）
```

- `execute` 在 `draft` 阶段产出 artifact。
- `verify` 通过：`draft → verified`（记一条 `versions[]`）。
- `gate` 拒绝：`→ draft`（重做）。
- `promote`：`verified → released`（记一条 `versions[]`）。

### 2.3 状态（RunStatus）

```
idle → running ⇄ paused
              ⇄ awaiting_hitl（gate 节点停下等人）
              → completed / failed / rolled_back
```

---

## 3. 执行引擎（edge-following）

`drive()` 是一个循环：

1. 取 `cursorNodeId`（首次用 `start` 边或入度为 0 的节点）。
2. 跑该节点（见下）。
3. 若节点导致停机（gate / 失败 / 完成）→ 返回。
4. 若 `pauseRequested` → 置 `paused`、落盘、返回（D6：暂停落在节点边界）。
5. 回到 1。

`runNode(node)` 分四类：

- **`gate`**：置 `awaiting_hitl`，发 `gate/requested`，**停下**（cursor 留在 gate）。人调 `approve()/reject()` 后，`decideGate` 记录 decision，按 `ok` 走边，继续 `drive()`。
- **`promote`**：`promoteTo(targetStage)`，走 `always` 边。
- **`execute` / `verify`**：构造 `WorkUnit` 交给 `harness.run()`，把结果写回节点，按 `ok` 走边。

**边跟随（`nextNodeId`）**：取该节点的出边，按 `when` 匹配 `ok`：

- `always`（默认）：恒匹配
- `pass`：`ok === true`
- `fail`：`ok === false`

匹配到的边决定下一个节点；`fail` 边会令 `currentIteration += 1`（RSI 迭代计数），超过 `maxIterations` 即 `failed`（D12）。

---

## 4. 持久化

每个 run 在 `storageDir` 下两个文件（以 `graph.id` 为 run 名）：

```
<graph.id>.events.jsonl     # 审计日志，append-only
<graph.id>.snapshots.jsonl  # 快照链，append-only；最后一行 = 当前状态
```

### 4.1 写路径

引擎的 `emit(type, payload)` 追加审计事件（`seq` 单调递增），`persist()` 追加一份 `cloneSnapshot(state)`。每个节点边界至少落一次快照（「节点刚 pending」那一刻的快照就是**回滚点**）。

### 4.2 恢复（`load`）

```
readSnapshots() → 取最后一行 → 校验 graphId 一致 → 恢复 state + seq
```

不重放事件；事件日志仅供 `audit()` 做可观测性。这是 D2 的取舍：快照是状态真源，事件是审计。

### 4.3 回滚（`rollback`）

1. 在快照链里**从后往前**找「`cursorNodeId === target` 且该节点 `status === 'pending'`」的快照（即该节点执行前的那份）。
2. 恢复它，`status → rolled_back`，内存快照列表**截断**到目标之后。
3. 追加 `rolled_back` 事件（记录 `restoredFromSeq` / `wasAtSeq`），`seq` 保持单调（D7）。

---

## 5. Harness 接口（seam）

```ts
interface HarnessAdapter {
  readonly name: string;
  run(unit: WorkUnit): Promise<HarnessResult>;
}
```

`WorkUnit` 携带 `{ runId, nodeId, kind, task, stage, iteration, artifact }`；`HarnessResult` 是 `{ execute? }` 或 `{ verify? }`。两个实现：

- **`MockHarness`**：`execute` 产出 `{ revision: iteration, quality: iteration×0.5 }`，`verify` 用阈值 0.8 判定。确定性，供 demo/测试。
- **`DshHarnessAdapter`**：把节点编成 prompt，经 `ctx.subagents.start` 委派给一次性子 agent，解析 `result.output`（优先 `structured`）成 JSON。DSH-first 落地。

---

## 6. 已知边界（诚实标注）

1. **快照文件 append-only**：回滚不物理删更靠后的快照行；恢复取「最后一行」。跨进程「回滚→重启→再回滚」需要 `Storage` 层租约/截断（生产化事项）。
2. **DSH adapter 未在本仓库运行时验证**：它按 DSH 公开的 `ctx.subagents` / `Agent` / `defineTool` 接口编写，需在 DSH 部署内编译运行（`plugin.ts` 已被本仓库 `tsc` 排除，见 `tsconfig.json`）。本仓库可运行、可测试的是 core + mock + demo。
3. **单节点串行执行**：MVP 不并发跑多个分支；图可表达分支，但引擎一次走一个 frontier 节点。
4. **审计事件 payload 未强类型化为 discriminated union**：用 `Record<string, unknown>` 保持简洁；关键字段在测试里断言。

这些边界是**有意的**：MVP 的正确范围 = 把监督器的核心语义做对、做可验证，而不是把每个高级特性都塞进来。
