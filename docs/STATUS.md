# 项目状态

> 这一页回答"现在做到哪了"。任务明细以 GitHub Issues 为准,这里只记结论。
> 规则(见 AGENTS.md):一个 Issue 完成、且改变了下面的内容时,在同一个 PR 里更新对应的行。

最后更新:2026-12-14

## 当前目标

- v1.0.2 发布验收清单:见 [docs/RELEASE-v1.0.2.md](RELEASE-v1.0.2.md)(阶段 A,每条已标对应 Issue / PR)。

## 进行中

| Issue | 内容 | 负责 | 状态 |
| --- | --- | --- | --- |
| #64 | 本地假 nodes-sub(`pnpm fake:nodes-sub`),开发和测试不依赖线上,见 docs/FAKE_NODES_SUB.md | Claude | 本 PR |
| #55 | V-1 免费池实测纯逻辑(反解析、uriHash、/free/verify 上报) | Claude | PR 58 已开;属下一版范围,建议 v1.0.2 打 tag 后再合 |
| #56 | V-2 免费池实测 Rust 独立探针命令 | Claude | PR 59 已开,先合 PR 58;同上 |
| #57 | V-3 免费池页「实测一轮」 | Claude | PR 60 已开,先合 PR 59;同上 |

## 等 owner

- #20 免费池页面:代码已合(PR 34);nodes-sub PR 37(`/free/status`)12-12 已部署上线,可以在 Windows 构建产物里截图验收。
- nodes-sub 部署:12-13 起 Deno Deploy 组织因账单暂停,新部署失败;nodes-sub #46、#47 已合未部署,#48 #49 #60 #62 等恢复后再合。
- AGENT-SPEC BUG-M2-001:`scripts/` 下加节点源地址配置;加好之前 M2 不算 done,T6 在线探测不做。
- AGENT-SPEC T7:真机 Deno 冒烟。
- 自动合并没生效,两处都要 owner 开:仓库 secret `BOT_TOKEN` 没配(「开启 auto-merge」「更新落后的 PR」都失败,见 docs/GITHUB-SETUP.md 第 3 步);仓库设置 Allow auto-merge 是关的。
- v1.0.2 手工验收(见 RELEASE-v1.0.2.md 的 **[你]** 项):Windows 便携版冒烟(#18)、免费池页截图(#20)。
- #23(agent-review 加超时)已过时:agent-review 在 #45 已去掉,可以关闭。

## 最近完成(已合并到 main)

| Issue | 内容 | PR |
| --- | --- | --- |
| #62 | 发布清单和本页跟上 nodes-sub 12-12 的合并 | 63 |
| #53 / #61 | 本页跟上实际状态;发布清单勾上已合并项 | 54 |
| #49 | AGENT-SPEC M1 T1–T4:Deno 读写离线契约测试 | 52 |
| #50 | AGENT-SPEC M2 T5:合成节点列表 fixture + 离线解析 | 51 |
| #26 | P-009a 多池列表与选择(只读) | 36 |
| #27 | B-2 带 PUSH_KEY 的请求只发到 HTTPS | 37 |
| #28 | P-009c 访问码换配置(/config 客户端) | 39 |
| #29 | P-010 付费节点发布到池 | 40 |
| #30 | P-011 免费候选发布到 free-published | 41 |
| #31 | P-012 池过滤规则编辑 + 发布预览计数 | 42 |
| #20 | 免费池页面(只读) | 34 |
| #19 | 删除不再使用的 crates/clash-verge-* | 33 |
| #21 / #22 | v1.0.2 发布验收清单、MODIFICATIONS 补充 | 35、38 |
| #25 | 清掉 main 上 4 条 eslint 告警 | 32 |
| #43 / #44 | portable.mjs 回退程序名;free-pool.ts 走 authedFetch | 47、48 |

## 已知问题

- 见 Issues 中带 `bug` 标签的条目。
