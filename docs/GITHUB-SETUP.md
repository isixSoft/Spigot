# Spigot:GitHub 设置步骤

这份文档告诉 owner 需要在 GitHub 网页上点哪些设置,才能让 AGENTS.md 里的规则和全自动流程生效。
**Spigot 全自动**:检查全绿就自动合并;失败了自动叫 OpenCode 修,最多 3 次,之后停下来找你。
合并到 main 只会构建安装包,**不会发版**,发版仍然只在你要求时做。

## 全自动流程长什么样

```
OpenCode(你本机)开 PR(分支 opencode/12-xxx)
   │
   ├─ auto-merge.yml:自动开启 auto-merge(squash)
   ├─ pr-check.yml:frontend + rust 检查          ──失败──┐
   ├─ pr-rules.yml:PR 格式检查                           │
   └─ agent-review.yml:Claude 审查  ──REQUEST_CHANGES──┤
                                                         ▼
                          在 PR 上自动发 "/opencode 请修复……"(带失败日志)
                                                         ▼
                          opencode.yml:OpenCode 在 GitHub Actions 里修好,推回同一分支
                                                         ▼
                                   所有检查重跑(最多循环 3 次,第 4 次停下 @你)
   │
   ▼ 四项全绿
GitHub 自动 squash 合并进 main → build.yml 出安装包(不发 Release)
   │
   ▼
auto-merge.yml:其它落后的 PR 自动更新到最新 main,重新跑检查;有冲突就叫 OpenCode 解决
```

Claude 开的 PR(`claude/*`)同理,只是由 OpenCode 来审。

**为什么不用 merge queue:** GitHub 的 merge queue 只对组织(Organization)名下的仓库开放,
isixSoft 是个人账号,用不了。上面的「分支必须最新 + 自动更新落后的 PR」能达到同样的保证:
每个 PR 都是在包含 main 上所有已合并改动的基础上测过才合的,只是多个 PR 要排着一个个重跑。

## 顺序

1. 先合并 PR 15(修复编译;不先合,`rust` 检查永远是红的)。
2. 做第 1~4 步(仓库设置、OpenCode App、三个密钥、Actions 权限)。
3. 手动合并本 PR(这时 auto-merge 还没生效,所以要你点)。
4. 做第 5 步(规则集)。
5. 做第 6 步(试运行一次)。

## 第 1 步:仓库合并设置

打开 <https://github.com/isixSoft/Spigot/settings>,停在 **General** 页,往下滚到 **Pull Requests**:

| 选项 | 设成 | 为什么 |
| --- | --- | --- |
| Allow merge commits | 不勾 | 只留一种合并方式 |
| Allow squash merging | **勾** | 一个 PR 在 main 上就是一个提交 |
| Allow rebase merging | 不勾 | 同上 |
| Always suggest updating pull request branches | **勾** | 方便你手动处理时更新分支 |
| Allow auto-merge | **勾** | 全自动合并靠它 |
| Automatically delete head branches | **勾** | 合并后自动删分支 |

## 第 2 步:安装 OpenCode GitHub App

打开 <https://github.com/apps/opencode-agent>,点 **Install**(已装过就是 **Configure**),
选 **Only select repositories** → 勾 **Spigot** → 保存。

自动修复时,OpenCode 用这个 App 的身份推代码。用 App 推上来的提交会触发检查重跑;
换成默认的 GITHUB_TOKEN 推则不会触发,所以这个 App 是必须的。

(也可以在本机 Spigot 目录里运行 `opencode github install`,它会引导你装 App、配密钥。
它还会生成一个 `.github/workflows/opencode.yml` —— 本 PR 已经带了这个文件,**不要用它生成的覆盖**。)

## 第 3 步:三个密钥

打开 <https://github.com/isixSoft/Spigot/settings/secrets/actions>,点 **New repository secret**,
加下面三个:

### `OPENCODE_API_KEY`

OpenCode 审查 Claude 的 PR、以及自动修复时用。在 <https://opencode.ai> 登录,进入控制台(Zen)生成 API key。

(可选)换模型:同一页切到 **Variables** 标签,新建 `OPENCODE_MODEL`,值填 `opencode/<模型ID>`。
不设就用 `opencode/big-pickle`。

### `CLAUDE_CODE_OAUTH_TOKEN`

Claude 审查 OpenCode 的 PR 时用,走你的 Claude 订阅额度。在装了 Claude Code 的电脑上运行:

```bash
claude setup-token
```

按提示登录后,它会打印一个令牌,把它粘贴进来。

### `BOT_TOKEN`

一个只对 Spigot 有效的个人令牌。用它做三件事:开启 auto-merge、更新落后的 PR、发 `/opencode` 修复评论。
**为什么不能用默认的 GITHUB_TOKEN:** GitHub 规定,用 GITHUB_TOKEN 做的操作不会触发其他工作流 ——
用它发的评论叫不醒 OpenCode,用它更新的分支不会重跑检查,用它合并的提交不会触发 build.yml 出安装包。

生成方法:

1. 打开 <https://github.com/settings/personal-access-tokens/new>(Fine-grained token)。
2. **Token name**:`spigot-bot`
3. **Expiration**:选 1 年(到期前 GitHub 会发邮件提醒,届时重新生成并替换这个 secret)。
4. **Resource owner**:isixSoft
5. **Repository access**:**Only select repositories** → 选 **Spigot**
6. **Permissions** → **Repository permissions**,设置:
   - **Actions**:Read-only(读失败日志,贴给 OpenCode)
   - **Contents**:Read and write(更新 PR 分支)
   - **Issues**:Read and write(发评论、打标签)
   - **Pull requests**:Read and write(开启 auto-merge)
   - **Workflows**:Read and write(main 上的工作流文件有改动时,更新 PR 分支需要这个权限)
   - 其余保持 No access
7. 点 **Generate token**,复制,回到 Spigot 的 secrets 页面新建 `BOT_TOKEN`,粘贴。

## 第 4 步:Actions 权限

打开 <https://github.com/isixSoft/Spigot/settings/actions>:

- **Actions permissions**:保持 **Allow all actions and reusable workflows**
  (或者选允许列表,至少放行:`actions/*`、`pnpm/action-setup`、`swatinem/rust-cache`、
  `anthropics/claude-code-action`、`anomalyco/opencode`、`tauri-apps/tauri-action`、`dtolnay/rust-toolchain`)。
- **Approval for running fork pull request workflows from contributors**:选
  **Require approval for all external contributors**。仓库是公开的,陌生人的 PR 不能自动跑。

## 第 5 步:main 分支规则集

打开 <https://github.com/isixSoft/Spigot/settings/rules>,点 **New ruleset** → **New branch ruleset**。

1. **Ruleset name**:`main 保护`
2. **Enforcement status**:改成 **Active**
3. **Bypass list**:**留空**(代理用的是你的身份,你能绕过它们就能绕过)
4. **Target branches**:点 **Add target** → **Include default branch**
5. 勾选:
   - **Restrict deletions**(默认已勾)
   - **Require a pull request before merging**
     - **Required approvals**:**0**(PR 都是以你的账号开的,GitHub 不允许自己批准自己;
       代理审查由 `agent-review` 这个必需检查来保证)
     - **Allowed merge methods**:只留 **Squash**
   - **Require status checks to pass**
     - 勾 **Require branches to be up to date before merging**
     - 点 **Add checks**,依次添加:`frontend`、`rust`、`pr-rules`、`agent-review`
       (来源选 GitHub Actions。搜不到说明还没在任何 PR 上跑过,先合本 PR,等下一个 PR 跑过再加)
   - **Block force pushes**(默认已勾)
6. 点 **Create**。

## 第 6 步:试运行

1. 在 Spigot 建一个小 Issue,例如"README 加一行说明",写好验收标准。
2. 让 OpenCode 在你本机做这个 Issue,按 AGENTS.md 开 PR。
3. 在 PR 页面观察:底部出现 "Auto-merge enabled";四项检查依次变绿;
   出现一条 Claude 审查评论(最后一行 `REVIEW-VERDICT: APPROVE`);然后自动合并。
4. 有任何一步卡住,把 PR 链接发给 Claude 看。

## 紧急停止

- 停掉所有自动合并:第 1 步里把 **Allow auto-merge** 取消勾选。
- 停掉自动修复:打开 <https://github.com/isixSoft/Spigot/actions>,左侧选 **opencode** → 右上 **···** → **Disable workflow**。
- 单个 PR 停下:在 PR 页面点 **Disable auto-merge**,或者把它转成草稿。

## 费用提醒

- 每次往 PR 推提交,都会跑一次 AI 审查(用 OpenCode 的 key 或你的 Claude 订阅额度)。
- 自动修复每个 PR 最多 3 次。
- `rust` 检查每次 10~20 分钟 Actions 时间;公开仓库的 Actions 免费。
