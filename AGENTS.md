# AGENTS.md — Spigot 协作规则

本文件是 Claude、OpenCode 以及任何在本仓库工作的代理**必须遵守**的规则。
OpenCode 会自动读取本文件;Claude 通过 `CLAUDE.md` 指向本文件。
规则里能由机器检查的部分,已经由 GitHub 规则集和 `.github/workflows/` 强制执行;
设置方法见 `docs/GITHUB-SETUP.md`。

## 0. 本仓库

**Spigot 是桌面客户端(Tauri + Rust + React,基于 Clash Verge Rev)。合并到 main 只构建安装包,不发版。**
所以本仓库**全自动合并**:必需检查全绿,GitHub 自动 squash 合并。

| 角色 | 负责 |
| --- | --- |
| OpenCode | 按 Issue 开发客户端;修自己 PR 的 CI 和审查意见(含自动修复) |
| Claude | 写 Issue(范围、验收标准、验证方法);审查 OpenCode 的 PR(人工,在 PR 里留评论) |
| owner(isixSoft) | 确认验收标准;在安装包上做手工冒烟;**决定发版** |

- **代理不手动合并 PR,不手动开启 auto-merge。** auto-merge 由 `auto-merge.yml` 自动开启;
  合并条件只能是检查全绿,代理不得用任何别的方式把 PR 弄进 main(owner 明确要求代合并的除外)。
- **安装包上的手工冒烟(Windows 便携版等)和线上 Deno 服务的冒烟只由 owner 做。**
  代理只跑本地检查,并在验证记录的「没有跑」里写明。
- main 的必需检查:`frontend`(Tauri 权限检查 + 前端测试)、`rust`(格式检查 + 编译检查)、
  `pr-rules`(PR 规则检查)。
  (2026-12-10 起去掉了自动代理审查 `agent-review`:OpenCode 的 API 密钥没配,owner 决定改为人工审查。)

本地检查命令(提 PR 前跑,结果写进验证记录;跑不了的写进「没有跑」并说明原因):

```bash
pnpm i
pnpm typecheck
pnpm lint
pnpm check:caps
pnpm test
cargo fmt --all -- --check
cargo check --workspace
```

`cargo check` 在 Linux 上需要 webkit2gtk-4.1 等开发库,以及 `src-tauri/sidecar` 下的占位文件,
做法与 `.github/workflows/pr-check.yml` 的 `rust` 任务一致。

## 1. 每件事的流程

1. **从 Issue 开工。** 没有 Issue 的活不做。Issue 里必须有「范围」「验收标准」「验证方法」三节;
   缺了就先在 Issue 里补齐并等 owner 确认,不要自己脑补。
2. **一个 Issue = 一个分支 = 一个 PR。** 分支名:
   - OpenCode:`opencode/<issue号>-<简短描述>`
   - Claude:`claude/<issue号>-<简短描述>`
   - owner 本人:`owner/<随意>`
3. **从最新的 main 拉分支。** 永远不直接推 main(main 有规则保护,推也推不上去)。
4. **PR 按模板写**(`.github/pull_request_template.md`):关联 Issue、验收清单逐条打勾、
   验证记录写清「实际跑过」和「没有跑」。「PR 规则检查」会逐项检查,不过就合不进去。
   需要 owner 手工冒烟的验收项,在 PR 里写明步骤,不要替 owner 打勾。
5. **等检查全绿**,然后自动合并。见第 3 节。
6. **合并后收尾:** Issue 被 `Closes #` 自动关闭;如果这件事改变了项目状态,
   在同一个 PR 里更新 `docs/STATUS.md` 对应的那一行;有发布清单(如 `docs/RELEASE-v1.0.2.md`)的,
   同一个 PR 里勾上对应项。

## 2. 硬规则

- **验证记录必须真实。** 没跑过的不许写成跑过。跑不了的(例如需要 owner 的 Windows 机器或线上环境)写进「没有跑」并说明原因。
- **修 bug 必须带测试。** 先写一个能复现 bug 的测试(修之前失败、修之后通过),再修。
  确实无法自动化测试的,在 PR 正文写「无需测试:<具体理由>」,审查者会判断理由是否成立。
- **不许为了过检查而降低检查。** 不删测试、不跳过测试、不放宽断言、不改 `.github/` 来绕过。
  `.github/`、`AGENTS.md`、`CLAUDE.md` 的改动只能来自 owner 明确要求的 Issue。
- **规格文档必须进仓库。** 代码里引用的规格、接口约定,放在 `docs/` 下并提交,不能只存在聊天记录或本机。
  规格有变化,先在同一个 PR 里改 `docs/`,再改代码。
- **不编造外部地址。** 节点源 URL、第三方接口地址等,只用 owner 给的或仓库里已有的。
- **不提交密钥。** PUSH_KEY、访问码、数据库地址、域名等只用占位符;本地存储只存非密钥配置。
- **不碰别人的分支。** 不往对方的 PR 分支推代码,除非是第 4 节的自动修复流程。
- **不发版。** 打 tag、发 Release 只在 owner 明确要求时做。
- **工作不能只留在本机。** 每个任务结束时推送自己的功能分支并开 PR(可以是草稿)。

## 3. 审查与合并

- 谁写谁不审:`opencode/*` 由 Claude 审,`claude/*` 由 owner 审(或 owner 指定 Claude 代审)。
  不再有自动审查的 GitHub Actions 工作流,审查意见直接写在 PR 评论里。
- 审查只给两种结论:`APPROVE` 或 `REQUEST_CHANGES`。只有「不改就不能合」的问题才算 blocking。
  审查要核对:验收标准是否真的满足、正确性、回归风险、bug 修复是否带测试、是否违反本文件。
- **main 要求「合并前分支必须是最新的」。** main 一更新,`auto-merge.yml` 会把落后的 PR 自动更新到最新 main
  并重跑全部检查;有冲突就请 OpenCode 解决。这保证了每次合进 main 的代码都是和 main 上已有的所有改动一起测过的。

## 4. 失败了怎么办

- CI 红了:自动在 PR 上发 `/opencode` 评论(带失败日志),OpenCode 修好后推回同一分支,检查自动重跑。
  修的时候先找根因,不要盲目重跑。
- 审查要求修改:作者按意见修,修完推上去后请审查者再看。有异议就在 PR 里回复说明,不要硬推。
- **同一个 PR 自动修复 3 次还不过,停手。** 工作流会打 `needs-owner` 标签并 @owner;
  在 PR 里写清楚卡在哪里,等人来决定。不要无限循环。
