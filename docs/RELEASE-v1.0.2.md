# Spigot v1.0.2 发布验收清单(草案,待你确认)

> 范围:Spigot 能从 nodes-sub 拉到免费节点池并显示;能看出 nodes-sub 的定时抓取是否正常。
> **不在范围**:节点实测/验证、/config 访问码、多池客户端、其它新功能(全部冻结到下一版)。
> 规则:一步一个 PR;你合并;我不发 Release;每个 PR 附"跑了什么 / 没跑什么"的验证报告;
> 下面每一条都打勾才算 v1.0.2 完成。标 **[你]** 的需要你的环境(线上服务、密钥、Windows 机器),我做不了,我会给出可复制的步骤。

<!--
本文件来自 Issue #21 的「清单原文」,只多了每条后面的 Issue / PR 号,以及 owner 12-09 决定纳入阶段 A 的一条(见步骤 3 末尾)。
跨仓库写 isixSoft/nodes-sub#N;本仓库写 #N。勾选状态随各 PR 更新:只勾已合并且验证过的项,[你] 的项由 owner 勾。
-->

## 步骤 1 — nodes-sub:后台节点管理修复 + CI 变绿(PR 26,已开)
- [x] 后台保存 / 清空 / 恢复上一版 / 导入备份之后,KV 内容同步写入 paid-primary 池 — isixSoft/nodes-sub#29(PR isixSoft/nodes-sub#26)
- [x] 同步失败时后台显示失败和原因,不显示"已保存" — isixSoft/nodes-sub#29(PR isixSoft/nodes-sub#26)
- [x] 未配置 DATABASE_URL 时行为与以前一致 — isixSoft/nodes-sub#29(PR isixSoft/nodes-sub#26)
- [x] 单元测试覆盖:保存、清空、/push 推空仍被拦、无数据库、写池失败(5 个) — isixSoft/nodes-sub#29(PR isixSoft/nodes-sub#26)
- [x] GitHub CI(类型检查 + lint + 测试)在 PR 上为绿 ✅ 已绿 — isixSoft/nodes-sub#29(PR isixSoft/nodes-sub#26)
- [ ] **[你]** 部署后在后台改一个节点,订阅链接内容跟着变 — isixSoft/nodes-sub#29

## 步骤 2 — Spigot:修复编译(PR 15,已开)
- [x] main 上 10-27 起的编译错误消失(E0583 commands 模块) — #18(PR #15)
- [x] 本地 `cargo check --workspace`、`cargo fmt --check` 通过 ✅ 已在 Linux 跑过 — #18(PR #15)
- [x] **CI 四个平台构建全部为绿**(Windows x64 / macOS ARM / macOS Intel / Linux),不只是 Windows — #18(PR #15,构建 run 48298901769)
- [x] 前端 `tsc --noEmit`、`vitest`、`eslint` 通过 — #25(PR #32)
- [x] 删除不再使用的 `crates/clash-verge-*` 目录(单独 PR,构建仍为绿) — #19(PR #33) ✅ main ea46f28 四平台构建为绿
- [ ] **[你]** 下载 CI 产出的 Windows 便携版,能启动、能正常代理、Deno Push 页能拉回服务器节点 — #18

## 步骤 3 — nodes-sub:`GET /free/status` + 后台抓取健康横幅
接口契约(写进 nodes-sub `docs/FREE_STATUS.md`):
- PUSH_KEY 鉴权;没带/带错 → 401;非 GET → 405;没配 DATABASE_URL → 503 并说明原因
- 返回 `harvest`(state = ok / degraded / overdue / never,message,lastRunAt,hoursSinceLastRun,最近一轮每个源的 ok/解析/入库/错误,缺席的已启用源)和 `pool`(总数、凭据数、按协议)
- 判定:超过 7 小时没有新一轮 = overdue(cron 每 6 小时);最近一轮任一源失败或入库 0 = degraded
- 不返回任何节点 URI
验收:
- [x] 纯函数判定 6 个单测 + 路由 3 个单测(401 / 405 / 503) ✅ 本地已写已过 — isixSoft/nodes-sub#30(PR isixSoft/nodes-sub#37)✅ 12-12 已合并(nodes-sub main 084a5a6)
- [x] CI 绿 — isixSoft/nodes-sub#30(PR isixSoft/nodes-sub#37)✅ 084a5a6 的 check 为 success
- [x] 后台免费池页顶部显示状态横幅 — isixSoft/nodes-sub#30(PR isixSoft/nodes-sub#37)✅ 单测 `free/health_test.ts`「后台横幅」覆盖;12-12 已部署(线上页面未亲眼看过)
- [ ] **[你]** 部署后 `curl -H "Authorization: Bearer <PUSH_KEY>" https://<你的域名>/free/status` 返回真实数据,lastRunAt 在最近 6 小时内;贴输出(可打码) — isixSoft/nodes-sub#30
- [x] 订阅合并为 0 条(空池)时回退到 KV 并记日志 — isixSoft/nodes-sub#31(PR isixSoft/nodes-sub#38)(清单原文没有这一条:owner 12-09 决定纳入阶段 A) ✅ 12-10 01:56 已合并,线上订阅恢复(见 isixSoft/nodes-sub#53)

## 步骤 4 — Spigot:免费池页面
- [x] 左侧导航新增"免费池"页(排在 Deno Push 之后),中英文标签 — #20(PR #34)
- [x] 页面顶部:抓取健康状态(颜色 + 一句话 + 最近一轮各源结果)、池子总数和协议分布 — #20(PR #34)
- [x] 节点列表:名称、协议、服务器:端口、来源、出现次数、最近出现时间;大列表不卡(虚拟化或分页) — #20(PR #34)
- [x] 复制全部 / 复制选中的分享链接 — #20(PR #34)
- [x] 错误要说人话:没配密钥、密钥错(401)、服务端没更新(404 / 返回 HTML)、网络失败 — #20(PR #34)
- [x] 单测:地址推导、鉴权头、limit 夹取、401、HTML 回落、标签映射(6 个) ✅ 本地已写已过 — #20(PR #34)
- [x] `tsc` / `eslint` / `vitest` 全过;CI 四平台构建绿 — #20(PR #34) ✅ main ea46f28 四平台构建为绿
- [ ] **[你]** 在 Windows 构建产物里打开免费池页,看到真实的健康状态和节点列表;截图 — #20

## 步骤 5 — 文档
- [x] nodes-sub README:新增 `/free/status`;Spigot 链接改成 isixSoft — isixSoft/nodes-sub#30(`/free/status` 一节,PR isixSoft/nodes-sub#37)、isixSoft/nodes-sub#34(Spigot 链接,PR isixSoft/nodes-sub#46)✅ 两处都已在 nodes-sub main(12-12)
- [x] Spigot MODIFICATIONS.md:记录免费池页面、crate 改名后的"同步上游"做法 — #22
- [x] 代码里引用但缺失的文档:`POOL_MVP_SPEC`、`CONFIG_AUTH_CODE.md` —— 你有原稿就放原稿;没有就从代码反推一份并标注"由代码反推",或把引用改成指向实际代码 — isixSoft/nodes-sub#32(`POOL_MVP_SPEC`,PR isixSoft/nodes-sub#36)、isixSoft/nodes-sub#33(`CONFIG_AUTH_CODE.md`,PR isixSoft/nodes-sub#35)(两份都已合并:PR isixSoft/nodes-sub#36 12-10、PR isixSoft/nodes-sub#35 12-12 93c2976)
- [x] 本清单提交为 Spigot `docs/RELEASE-v1.0.2.md`,勾选状态随 PR 更新 — #21

## 步骤 6 — 发布 [你]
- [ ] 以上全部打勾后,你决定打 `v1.0.2` tag 或手动触发构建并勾选发布 — owner 决定,无对应 Issue
