# LoopGraph Supervisor

一个给 DeepSeek Harness（DSH）写的 agent 监督器。它把 agent 的「执行 → 验证 → 循环 → 人工签字 → 版本晋级」建模成一张图，支持在节点边界暂停、从已写入的快照恢复，以及回滚监督器状态。

## 为什么写这个

DSH 本身能跑 agent 循环，但它文档里明说了两件事：workflow 没有检查点、重启后不能恢复；goal 只记状态、不负责调度。递归自我改进（RSI）这种「产出 → 验证 → 改一版再来」的场景，缺的正好是这一层监督。这个项目就是补这个空。

## 跑起来

需要 Node.js 20.6 或以上版本。

```bash
npm install
npm run demo    # 终端里逐步演示整个流程
npm run web     # web 面板，浏览器打开 http://127.0.0.1:3210
npm test        # 5 个测试
npm run typecheck
```

demo 和 web 面板都用的是一个确定性的 mock，不接真实 LLM、不用 key，任何机器上跑出来的结果都一样。

## 结构

```
src/
  core/           核心引擎，不依赖 DSH，只通过 HarnessAdapter 接口干活
  adapters/mock/  假实现，demo 和测试用
  adapters/dsh/   接 DSH 的真实现（ctx.subagents 委派 + Cordis 插件）
  demo/           命令行演示
  web/            web 面板（node 内置 http + 原生 SVG，零依赖）
test/             测试
docs/             架构说明
```

核心逻辑和 DSH 是解耦的：换一个 harness 只换 adapter，引擎不用动。这也是「DSH-first，但 harness-neutral」——优先接 DSH，但不被它锁死。

## 大概怎么工作的

图上有四种节点：

- `execute` 干活/改进，产出 artifact
- `verify` 验证，不过就回到 execute 再来一轮（迭代号 +1）
- `gate` 人工签字，approve 放行、reject 打回去重做
- `promote` 晋级，draft → verified → released

审计事件与状态快照分别追加到两个 JSONL 文件中。`load()` 从最后一份快照恢复，不重放审计日志。若进程在写入两者之间退出，日志可能比恢复出的状态更新。恢复和回滚只管理监督器状态，不会撤销 Harness 已执行的外部操作，也不保证外部操作只执行一次。

细节看 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
