# LoopGraph Supervisor

一个给 DeepSeek Harness（DSH）写的 agent 监督器。它把 agent 的「执行 → 验证 → 循环 → 人工签字 → 版本晋级」建模成一张图，每一步都落盘，所以能暂停、能恢复、能回滚，进程崩了也能从原地接着跑。

## 为什么写这个

DSH 本身能跑 agent 循环，但它文档里明说了两件事：workflow 没有检查点、重启后不能恢复；goal 只记状态、不负责调度。递归自我改进（RSI）这种「产出 → 验证 → 改一版再来」的场景，缺的正好是这一层监督。这个项目就是补这个空。

## 跑起来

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

每一步都追加一条审计日志和一份快照。当前状态就是快照的最后一行；回滚就是恢复某一步执行前的快照；崩溃后 `load()` 直接读快照回来。

细节看 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
