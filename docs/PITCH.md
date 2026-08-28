# 给面试官的项目介绍话术

> 把 `https://github.com/wblu214/rsi-loopgraph-supervisor` 替换成你的实际链接后即可使用。
> 核心策略：**不说「我很强」，而是「我发现了什么缺口、为什么、怎么落地、结果可复现」**——这恰好命中岗位「自驱 + 清楚自己做了什么」的考点。

---

## 1. 一句话版本（打招呼/开场）

> 我读了 DeepSeek Harness 的源码文档，发现它自己承认有两个空白：workflow 没有检查点、goal 不做调度。我就针对这个，用 DSH 做了一个可运行、可回滚、可恢复的 LoopGraph Supervisor 来补上它——不是等安排，是我自己立的项。代码和 12 条决策记录都在 GitHub 上。

---

## 2. 标准版本（可直接粘贴的一段话，~300 字）

> 这是我自驱完成的一个项目：**LoopGraph Supervisor**——一个 DSH-first、Harness-neutral、可持久恢复的 Agent 监督器。
>
> 起因是我读 DSH 文档时发现它明确写着「workflow 没有日志化或恢复」「goal 只负责状态、不负责任务调度」，而 RSI（递归自我改进）这种「产出→验证→改进→晋级」的工作流恰恰需要监督层。于是我把 Agent 执行建模成一张 LoopGraph（execute/verify/gate/promote + 条件边），让**执行、验证、循环、HITL、版本晋级**都可观察、可暂停、可恢复、可回滚。
>
> 两个我觉得值得说的点：一是**Harness-neutral**——核心引擎零 DSH 依赖、只依赖一个 adapter 接口，所以同一套监督逻辑能前置部署到不同客户的 harness（这正是 FDE 要干的事）；二是**我把每个决策都写成了 ADR**——为什么用图不用循环、为什么 HITL 是节点不是开关、为什么 demo 用确定性 mock 而非真 LLM，12 条都有「替代方案 + 选择理由」。
>
> 结果是可复现的：`npm run demo` 完整演示 8 步生命周期，5 个测试全绿，还有一个零依赖的 Web 面板能实时看图和操控。GitHub：https://github.com/wblu214/rsi-loopgraph-supervisor

---

## 3. 详细版本（如果对方想展开，用这个结构）

**背景 / 我发现了什么**
- DSH 是「一切皆插件」+ 事件溯源的 harness，但 `dsh-workflow` 无检查点、`dsh-goal` 无调度/无评估器。

**我做了什么**
- 四类节点（execute/verify/gate/promote）+ 条件边 → LoopGraph。
- 事件溯源 + 快照持久化 → 可观察/可恢复/可回滚。
- `HarnessAdapter` 接口 → harness-neutral；DSH 经 `ctx.subagents` 接入 → DSH-first。

**怎么证明它是对的**
- 5 个测试覆盖 happy path / 暂停 / 回滚 / 崩溃恢复 / 迭代上限，全绿。
- `npm run demo` 确定性复现 8 步生命周期。
- Web 面板零依赖（node:http + SVG）实时观察 + 操控。

**我的决策依据（最重要）**
- 12 条 ADR，每条含替代方案 + 选择理由（见 `docs/DECISIONS.md`）。

**诚实的边界**
- DSH adapter 按公开接口写、需在 DSH 内编译；本仓库可运行/可测试的是 core + mock + demo。

---

## 4. 可能的追问 + 应对要点

| 追问 | 应对要点 |
|------|----------|
| 「为什么不直接用一个 while 循环？」 | 循环没有「节点边界」，暂停/回滚/晋级没有落点；图能表达分支与回环（指向 D1） |
| 「Harness-neutral 是不是过度设计？」 | 不是。FDE 要跨客户 harness 部署；换 harness 只写一个 adapter，`mock`/`dsh` 已经是同接口两个实现 |
| 「为什么 demo 不接真 LLM？」 | 监督器的正确性是控制面正确性，必须可复现；接真 LLM 会把对错淹没在随机性里（指向 D10） |
| 「可恢复到底怎么实现的？」 | 快照链最后一行=当前状态，`load()` O(1) 恢复；回滚=恢复节点执行前快照（指向 D2/D7） |
| 「HITL 怎么做的？」 | `gate` 节点停下等人，`reject` 有领域语义（降级+重做一轮），不是「取消暂停」（指向 D5） |
| 「有什么没做好的？」 | 主动说边界：回滚跨进程语义、DSH adapter 未运行时验证、单节点串行——见 ARCHITECTURE「已知边界」 |

---

## 5. 发送建议

- **私聊/微信**：用第 2 段「标准版本」。
- **邮件/附件**：第 3 段「详细版本」+ GitHub 链接 + 简历。
- **口头自我介绍（30 秒版）**：第 1 段「一句话」扩到三句——「发现缺口 → 做了什么 → 结果可复现」。
