# 项目状态

> 这一页回答"现在做到哪了"。任务明细以 GitHub Issues 为准,这里只记结论。
> 规则(见 AGENTS.md):一个 Issue 完成、且改变了下面的内容时,在同一个 PR 里更新对应的行。

最后更新:2026-12-10

## 当前目标

- v1.0.2 发布验收清单:见 [docs/RELEASE-v1.0.2.md](RELEASE-v1.0.2.md)(阶段 A,每条已标对应 Issue / PR)。

## 进行中

| Issue | 内容 | 负责 | 状态 |
| --- | --- | --- | --- |
| #26 | P-009a 多池列表与选择(Deno Push 页,只读) | Claude | PR 已开,待审查;依赖 PR 32 先合 |
| #27 | B-2 带 PUSH_KEY 的请求只发到 HTTPS(本机 http 例外) | Claude | PR 已开,待审查;依赖 PR 32、PR 36 先合 |
| #28 | P-009c 访问码换配置(设置页 /config 客户端) | Claude | PR 已开,待审查;依赖 PR 32、PR 36、PR 37 先合 |
| #29 | P-010 付费节点发布到池(Deno Push 页「发布到池」,POST /pools/{poolId}/publish) | Claude | PR 已开,待审查;依赖 PR 32、PR 36、PR 37、PR 39 先合 |
| #20 | 免费池页面(只读) | Claude | PR 已开;等 nodes-sub PR 37 上线后 owner 在 Windows 构建产物里截图验收 |
| #30 | P-011 免费候选发布到 free-published(免费池页「发布到 free-published」,默认 append) | Claude | PR 已开,待审查;依赖 PR 32、PR 34、PR 36、PR 37、PR 39、PR 40 先合 |
| #31 | P-012 池过滤规则编辑 + 发布预览计数(Deno Push 页「过滤规则」,PATCH /pools/{poolId}) | Claude | PR 已开,待审查;依赖 PR 32、36、37、39、40 先合;服务端 PATCH 在 nodes-sub PR 45 |
| #49 | AGENT-SPEC M1 T1–T4:Deno 读写离线契约测试(mock /push、/switch) | Claude | PR 已开,待审查;M1.1/M1.2 勾选已更新 |

## 已知问题

- 见 Issues 中带 `bug` 标签的条目。
