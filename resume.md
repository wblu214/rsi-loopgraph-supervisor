# 简历草稿（请替换 【】 占位符后使用）

> 说明：这是一份针对「AI-native / FDE / 自驱」岗位的**定向简历草稿**。所有 【】 都是需要你替换成真实信息的地方。核心项目（LoopGraph Supervisor）已经写实，可直接作为「作业」这部分的素材。

---

## 【你的姓名】

- 求职意向：FDE（Forward Deployed Engineer）/ AI-native 工程师
- 工作方式：可远程 / 上海（魔速空间）
- 期望薪资：¥6,000–7,000 + 股权
- 联系方式：【手机 / 邮箱】｜ GitHub：【github 链接】｜ 博客/作品集：【可选】

---

## 一句话定位

**AI-native、强自驱的工程师：主动从真实场景里发现需求，用 DeepSeek Harness（DSH）把 Agent 工作流落成可监督、可恢复、可交付的系统。**

---

## 核心能力（对应岗位要求）

| 岗位要求 | 我的对应 |
|----------|----------|
| 非常自驱、主动发现需求 | 不等安排：从 DSH 官方文档里**自己找出**「workflow 无检查点、goal 无调度」这两个明确空白，主动立项补上（见下方项目） |
| 非常 AI-native、FDE 玩得溜 | 熟练用 DSH 的 event-sourcing / agent-loop / goal / subagent / workflow 能力；理解 FDE = 把方案**前置部署**到不同客户 harness 现场 |
| 积极主动、能把需求落地 | 从「想法 → 架构决策 → 可运行 demo → 测试 → 文档 → git」全流程独立走完 |
| 清楚自己做了什么、为什么 | 交付物含 12 条 ADR 决策记录，每个决策都有「替代方案 + 选择理由」 |

---

## 项目经历

### LoopGraph Supervisor —— DSH-first、Harness-neutral、可持久恢复的 Agent 监督器（MVP）

**背景**：DeepSeek Harness 能跑 Agent 循环，但官方 `dsh-workflow` 明确「没有日志化或恢复」、`dsh-goal` 明确「只负责状态、不负责任务调度」。RSI（递归自我改进）这类需要反复「产出→验证→改进→晋级」的工作流，缺一个**监督层**。

**我做的**：
- 把 Agent 执行建模为 **LoopGraph**（`execute / verify / gate / promote` 四类节点 + 条件边），而不是扁平循环；
- 核心引擎 **harness-neutral**（零 DSH 依赖，只依赖一个 `HarnessAdapter` 接口），DSH 经 adapter 接入——同一套监督逻辑可部署到不同客户 harness；
- **事件溯源 + 快照**持久化：可观察（append-only 审计日志）、可暂停、可恢复（崩溃后 `load()` 精确重建）、可回滚（恢复任意节点执行前快照）、HITL（`gate` + approve/reject）、版本晋级（`draft→verified→released`）；
- 交付可运行 demo（`npm run demo`，确定性、无密钥）+ 5 个测试 + 12 条 ADR 决策记录。

**技术栈**：TypeScript / Node / 事件溯源 / DeepSeek Harness。

**结果**：`npm test` 5/5 通过，`npm run typecheck` 通过；demo 完整演示 8 个生命周期步骤。GitHub：**【链接】**

### 【其他项目 1：请替换】

- 一句话描述 + 技术栈 + 结果。

### 【其他项目 2：请替换】

- 一句话描述 + 技术栈 + 结果。

---

## 技术栈

- **语言**：TypeScript / JavaScript（Node）、【补充 Python/Go 等你会的】
- **AI/Agent**：DeepSeek Harness（agent-loop / goal / subagent / workflow / session-persistence）、LLM API、【补充：LangGraph / Claude Code / Codex 等你用过的】
- **工程**：事件溯源、持久化、状态机、测试（node:test）、git / GitHub
- **补充**：【数据库、云、容器等你会的】

---

## 自我驱动力（一句话证据）

> 我不把「给我一个明确任务」当工作方式。我习惯**从空白里立项**：读文档 → 找到没被满足的需求 → 定架构 → 写代码 → 写清楚为什么 → 交付可复现的结果。上面这个 LoopGraph Supervisor 就是照这个流程，从零独立做完的。
