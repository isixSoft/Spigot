# Spigot agent SPEC

**Status**: active · 2026-10-26 (owner decisions locked)  
**Owner**: isixSoft  
**Scope**: work the hourly agent (and humans) may do **before** a full product rewrite.

App build / portable packaging may still be in flight. **This SPEC does not wait on a green release artifact.** Unit and contract tests can land first; UI E2E that needs a built binary is marked `needs-binary`.

Related history (not a queue): root `MODIFICATIONS.md`.

---

## 0. Working rules

1. **Two mainlines only** until both are `done`:
   - **M1 — 打通读写** (Deno push service read + write end-to-end)
   - **M2 — GitHub 可抓取节点测试** (nodes whose share URIs / lists are obtainable from GitHub)
2. One PR (or one coherent commit series) should advance **one** checklist item, not both mainlines mixed without note.
3. Prefer **tests and pure functions** in `src/services/deno-push.ts` (+ `*.test.ts`). Avoid upstream file churn.
4. **Secrets**: never commit `PUSH_KEY`, real deploy URLs with keys, or private subscription tokens. Tests use fixtures / env / `.env.example` names only.
5. Logs: any agent run appends a short entry under `docs/agent-log/` (`YYYY-MM-DD.md`) with: item id, pass/fail, commands, next blocked reason.
6. Do **not** open GitHub Releases from the agent unless the owner explicitly asks.

---

## Owner decisions (2026-10-26)

| # | Decision |
|---|----------|
| 1 | **Pool path**: `GET` on the **same origin** as `pushUrl`, path `/push` (same host; `switchUrlOf` → `/switch`). Document variable names only in `.env.example` when added. |
| 2 | **M2 source list**: Expected to live in a **config file under `scripts/`** listing pages/URLs the owner wants fetched. **Audit 2026-10-26: no such file exists** → **BUG-M2-001** (owner will fix; agent must not invent URLs). |
| 3 | **Live / real Deno**: Owner will smoke-test manually when free. **M1 `done` = offline mock contract tests only** (T1–T4). T7 stays optional and is not a gate. |

---

## Known bugs blocking or shaping the queue

### BUG-M2-001 — missing scrape-sources config

- **Found**: 2026-10-26
- **Expected**: A config under `scripts/` (e.g. `scripts/node-sources.json` or similar) listing GitHub pages / raw / gist URLs to fetch for node tests.
- **Actual**: No such file. `scripts/` only has build/portable/i18n/updater helpers. No `filename:sources*`, no `raw.githubusercontent` references in app code except the **GeoIP CSV** hardcode in `deno-push.ts` (`sapics/ip-location-db`), which is **not** the node-list source list.
- **Also missing**: `src/services/fixtures/github-nodes/` (SPEC placeholder; not created yet). *Update 2026-12-10 (Issue #50): directory now exists with synthetic fixtures only; the scripts/ config is still missing, so this bug stays open.*
- **Owner action**: add the config (and optionally seed fixtures).
- **Agent action until fixed**: M2 offline work may use **synthetic** fixtures only; **do not** invent public scrape URLs. T6 (`SPIGOT_NET=1`) stays blocked until BUG-M2-001 is closed or owner pastes URLs into the config.

---

## M1 — 打通读写 (Deno bidirectional)

### Goal

Prove and lock the **write path** (client → Deno `/push`) and the **read path** (Deno → client: pool + switch), so “双向都通” is measurable without relying on manual guesswork.

### Current code map (main)

| Direction | Client | Server (nodes-sub / Deno Deploy — out of this repo) |
|-----------|--------|------------------------------------------------------|
| Write | `pushRows` / `pushToDeno` → `POST pushUrl` + key | `/push` |
| Read pool | `fetchRemotePool` → `GET` same origin as push | **`GET /push`** (locked) |
| Read switch | switch UI → `switchUrlOf(pushUrl)` | `/switch` |

Pure helpers already unit-tested: `pickForPush`, `switchUrlOf`, `nameOfUri`, GeoIP, `toShareUri`, etc. Contract tests against a mocked HTTP boundary for both directions (T1–T4): `src/services/deno-push-contract.test.ts` (Issue #49; mock server mirrors nodes-sub `routes/push.ts`, `routes/switch.ts`, `push_pool.ts` `legacyRawToLines` as of 2026-12-10).

### Acceptance

#### M1.1 Write path (client → server)

- [x] Given a **mock** HTTP server that accepts `POST` with the project’s auth header/body shape, `pushRows` sends the expected payload and treats 2xx as success.
- [x] Non-2xx and network failure surface a **structured** error (no silent empty success).
- [x] `minKeep` / empty selection: client **refuses** to push when below threshold (existing product rule); test locks that behaviour.

#### M1.2 Read path (server → client)

- [x] `fetchRemotePool` parses a fixture body that matches the server’s list format (including `#OFF# ` disabled prefix if still in protocol).
- [x] Round-trip invariant test: **push fixture set → fetch pool → names/URIs contain the pushed set** (mock server implementing both POST and GET on `/push`).
- [x] Switch request URL/method contract against mock (builds on existing `switchUrlOf` unit tests).

#### M1.3 Definition of done for M1

- All boxes in M1.1–M1.2 checked (mock only).
- `pnpm test` green on the new tests.
- Agent-log note: “M1 contract tests landed”.
- **Live Deno is owner-owned** (decision 3); not required for M1 done.

### Out of scope for M1

- Redesigning GeoIP or scan UI.
- Changing Clash upstream merge behaviour.
- Auto-updater / signing.

---

## M2 — GitHub 可抓取节点测试

### Goal

Automated tests for **nodes (or node lists) that can be fetched from GitHub** — raw / gist / release asset — so parsing and pipeline behaviour does not depend on a running Clash core.

### Interpretation

| In scope | Out of scope |
|----------|----------------|
| Config-driven URL list under `scripts/` (**BUG-M2-001** until present) | Inventing scrape targets without owner config |
| In-repo fixtures under `src/services/fixtures/github-nodes/` (synthetic OK until config exists) | Scraping arbitrary HTML without a listed URL |
| Offline parse + `pickForPush` determinism | Committing secrets |
| Optional net probe only after config lists URLs | Treating GeoIP CSV URL as the node source list |

### Acceptance

#### M2.1 Fixtures / config

- [ ] **BUG-M2-001 closed**: `scripts/` contains the owner’s source URL config (format owner chooses; document path in this SPEC when added).
- [x] At least one fixture under `src/services/fixtures/github-nodes/` (synthetic allowed while bug open). — `synthetic-list.txt` + base64 body `synthetic-list.b64.txt` (Issue #50).
- [x] Parser helper: split lines, ignore comments/empties, collect supported schemes. — `parseNodeList` in `src/services/node-list.ts` (reuses `SUPPORTED` from `deno-push.ts`; also decodes a whole-body base64 subscription).

#### M2.2 Offline tests (required for M2 done)

- [x] Fixture parses to a non-zero list of URIs.
- [x] `nameOfUri` on fixture lines does not throw; empty fragment → `''`.
- [x] `pickForPush` with synthetic `cc`/`delay` yields deterministic counts. — all three in `src/services/node-list.test.ts` (Issue #50).

#### M2.3 Online probe (optional; blocked on BUG-M2-001)

- [ ] With `SPIGOT_NET=1`, GET each URL from the scripts config; expect 200 and at least one share line where applicable.
- [ ] Without `SPIGOT_NET=1`, skip.

#### M2.4 Definition of done for M2

- M2.1 (bug closed + fixture) + M2.2 green in default CI.
- M2.3 not required for `done`.

---

## Agent queue (ordered)

| ID | Mainline | Item | Depends |
|----|----------|------|--------|
| T1 | M1 | Mock HTTP: `pushRows` success + error paths | — |
| T2 | M1 | Mock HTTP: `fetchRemotePool` + `#OFF#` | — |
| T3 | M1 | Mock round-trip push → get | T1, T2 |
| T4 | M1 | Switch request contract (mock) | — |
| T5 | M2 | Synthetic fixtures + parse + `pickForPush` offline | — |
| T6 | M2 | `SPIGOT_NET=1` GET from scripts config | T5 + **BUG-M2-001 fixed** |
| T7 | M1 | Live Deno smoke | T3 + owner env; **owner-run, not agent gate** |

Agent takes **lowest ID not done**. T6 must not invent URLs.

---

## Automation (not enabled until owner says so)

1. Read this SPEC + `docs/agent-log/`.
2. Implement next open `T*` on branch `agent/tN-short-name`.
3. Run `pnpm test` (and typecheck if in CI).
4. Open PR or push branch; append agent-log.
5. One item per hour max.

**Do not enable until owner confirms.**

---

## P-009a — 多池列表与选择(Deno Push 页,只读)

Issue #26。服务端接口以 nodes-sub `routes/pools.ts` 为准。

- 地址:`GET <pushUrl 同源>/pools`(`poolsUrlOf`,写法同 `switchUrlOf`),`Authorization: Bearer <PUSH_KEY>`。
- 成功:`{ "pools": PoolView[] }`,字段为服务端 `toPoolView` 白名单:
  `id, name, kind, role, priority, enabled, subscribeEnabled, publishMode, filterInclude, filterExclude, nodeCount, updatedAt`。
- 失败映射(`fetchPools` 抛 `PoolsError`,界面按 code 出中英文文案):
  `401 → unauthorized`;`503 → no_database`(服务端没配 DATABASE_URL);
  返回 HTML / 404 / 不是含 `pools` 数组的 JSON → `outdated`(服务端没更新);其它非 2xx → `http`;连不上 → `network`。
- 界面:Deno Push 页「订阅池」卡片显示 name、id、role、priority、nodeCount、enabled、subscribeEnabled、updatedAt。
  选中的 `poolId` 存在 `$APPDATA/spigot/settings.json`(非密钥),默认 `paid-primary`;记住的池不存在时回到 `paid-primary`
  (连它也没有则选列表第一个)。
- 拉取失败只在卡片内显示,不影响扫描、推送、服务开关。
- 只读:不发布、不改池;推送仍走原来的 `/push`。HTTPS 强化(B-2)、访问码(B-3)不在本项。

---

## B-2 — 带 PUSH_KEY 的请求只发到 HTTPS

Issue #27。只改客户端,不改请求内容和服务端。

- 所有带 `Authorization: Bearer <PUSH_KEY>` 的请求(`/push` 的 POST 和 GET、`/switch`、`/pools`、以后的 `/free/*`、publish)
  都经过 `services/deno-push.ts` 里的 `authedFetch`,它在发请求前调用 `assertSecureEndpoint(url)`。
  新增带密钥的请求一律走 `authedFetch`,不要直接 `fetch` 加 `authorization` 头。
- 判定(`checkSecureEndpoint`):
  - `https://` → 通过;
  - `http://` 只在主机名是 `localhost`、`127.0.0.1`、`[::1]` 时通过(本地调试),其它 http 地址 → `insecure`;
  - 其它协议 → `insecure`;解析不了的 URL → `invalid`。
- 被拒时**不发请求**,抛 `InsecureEndpointError`(`reason` 为 `insecure` / `invalid`):
  `pushRows` / `pushToDeno` 返回失败报告,`fetchRemotePool` / `getServiceState` / `setServiceState` 抛错,
  `fetchPools` 抛 `PoolsError('insecure')`,池卡片显示中英文提示。
- 设置页保存推送地址时同样校验:非空且不通过时显示提示,推送地址**不写入**设置文件(保留上一次保存的地址),
  其它字段照常保存。逻辑在 `pushUrlForSave(input, lastSaved)`。

---

## P-009c — 访问码换配置(`/config` 客户端)

Issue #28。服务端契约以 nodes-sub `docs/CONFIG_AUTH_CODE.md` 和 `routes/config.ts` 为准;本节只记客户端约定。

- 入口:设置页「Deno Push」一节的「用访问码获取配置」。输入**服务地址**和 **8 位访问码**。
  服务地址默认取当前推送地址的 origin;请求发到服务地址同源的 `/config`(`configUrlOf`,与 `/pools` 的做法一样)。
- 请求:`POST <服务地址>/config`,`content-type: application/json`,body 只有 `{"code":"<访问码>"}`。
  **不带** `Authorization` / PUSH_KEY。
  不跟随重定向(`maxRedirections: 0`),3xx 按 `http` 失败处理,免得带码的请求被转到别的地址。
- 访问码本地先校验(`normalizeAccessCode` / `checkAccessCode`):去掉所有空白、转大写后,
  必须匹配 `^[A-HJ-NP-Z2-9]{8}$`(8 位,字符集 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`,没有 I、O、0、1)。
  不合格不发请求。发出去的是规范化后的码。
- 因为成功响应里有 `pushKey`,服务地址同样必须通过 B-2 的 `checkSecureEndpoint`(https,本机 http 例外),
  不通过不发请求。返回的 `pushUrl` 也必须通过,否则不保存。
- 成功(200):返回体必须有非空字符串 `pushUrl`、`pushKey`;`maxNodes` / `maxDelay` / `minKeep`
  按数字解析,不是正数时保留本地原值;`geoipStrict` 只接受布尔值,否则保留原值。
  然后**重新读一遍设置文件**再合并这 6 个字段写回(`poolId` 等其它字段不动),与现有设置存储方式一致。
- 失败(`ConfigCodeError.code`,界面按 code 选中英文文案):
  | code | 条件 |
  | --- | --- |
  | `invalid_code` | 本地校验没过(不发请求) |
  | `invalid_url` | 服务地址不是合法网址(不发请求) |
  | `insecure` | 服务地址不是 https(本机 http 除外)(不发请求) |
  | `unauthorized` | 401,码无效或已过期(按季度轮换) |
  | `rate_limited` | 429,太频繁(服务端每 IP 每分钟 20 次) |
  | `unavailable` | 503,服务端没配好 |
  | `outdated` | 返回 HTML、404 或 405:服务端没有 `/config`,或地址填错 |
  | `bad_response` | 200 但不是 JSON、缺字段,或返回的推送地址不是 https |
  | `http` | 其它 HTTP 错误(含 400) |
  | `network` | 连不上 |
- **访问码不落盘**:不写设置文件、不进任何本地存储;错误对象的 message、日志和界面提示里不出现访问码和 pushKey
  (错误 message 只带状态码,不带返回体)。成功后输入框清空。

---

## P-010 — 付费节点发布到池(`POST /pools/{poolId}/publish`)

Issue #29。服务端以 nodes-sub `routes/pools.ts`(`parsePublishBody`、`poolStoreErrorToResponse`)为准;本节只记客户端约定。

- 地址:`POST <pushUrl 同源>/pools/{poolId}/publish`(`publishUrlOf`),`poolId` 用 `encodeURIComponent` 编码。
  带 `Authorization: Bearer <PUSH_KEY>`,走 `authedFetch`(B-2:https,本机 http 例外;不过关不发请求)。
- 目标池:P-009a 池卡片里选中的 `poolId`。池列表还没拉到(或拉取失败)时不能发布。
- 请求体(`content-type: application/json`):
  `{ "mode": "replace" | "append", "batchTag": "spigot-<ISO 时间>", "nodes": [{ "uri", "name", "protocol" }] }`。
  `nodes` 是节点表里**当前勾选、能转成分享链接**的行,字段对应服务端 `PoolNodeInput`;
  不截断到 `maxNodes`、不加 /push 那个时间戳标记节点(那是 /push 的约定)。服务端会按池的 URL 过滤规则过滤、去重。
- 模式默认 `replace`。`replace` 前必须二次确认,确认框写明目标池、将被替换的现有条数(取池列表里该池的 `nodeCount`)和将发布的条数;
  `append` 不弹确认。
- 成功(200):`{ ok, poolId, mode, received, published, skipped, deduped, filtered, updatedAt }`。
  计数字段不是数字时按 0 处理。界面显示 received / published / skipped / deduped / filtered,并刷新池列表(nodeCount 会变)。
- 失败(`PublishError.code`,界面按 code 选中英文文案):
  | code | 条件 |
  | --- | --- |
  | `not_configured` | 推送地址或密钥没填(不发请求) |
  | `invalid_pool` | poolId 为空(不发请求) |
  | `insecure` | 推送地址不是 https(本机 http 除外)或不是合法网址(不发请求) |
  | `bad_request` | 400(请求体 / poolId / nodes 不合法),附服务端 `error` |
  | `unauthorized` | 401,密钥不对 |
  | `pool_not_found` | 404 且返回 JSON 的 `error` 不是 `Not Found`(服务端 `pool_not_found`) |
  | `outdated` | 返回 HTML、405,或 404 且 `error` 为 `Not Found` / 不是 JSON:服务端还没有 publish 接口 |
  | `no_database` | 503,服务端没配 DATABASE_URL |
  | `bad_response` | 200 但不是 JSON |
  | `http` | 其它 HTTP 错误(含 500) |
  | `network` | 连不上 |
- 原来的「推送选中」(`/push`)不变,两者互不影响。

## P-012 — 池过滤规则编辑 + 发布预览计数(`PATCH /pools/{poolId}`)

Issue #31。服务端以 nodes-sub `routes/pools.ts`、`pool_filter.ts`、`docs/POOL_MVP_SPEC.md` 4.2 节为准
(分支 `claude/41-pool-filter-patch`,提交 `1e7448f`,nodes-sub PR 45 / Issue #41);本节只记客户端约定。

- 位置:Deno Push 页,「订阅池」卡片和「发布到池」卡片之间的「过滤规则」卡片(`components/deno-push/pool-filter-editor.tsx`),
  编辑池卡片里选中的池。池列表没拉到时不显示编辑框。
- 编辑:两个多行文本框 `filterInclude` / `filterExclude`,**每行一条**。初始值取池列表(`GET /pools`)里该池的两个数组。
  文本 → 规则:按换行拆分后走 `normalizeFilterRules`(每条 trim、丢空白行、保序、不去重),与服务端一致。
- 保存:`PATCH <pushUrl 同源>/pools/{poolId}`(`poolFilterUrlOf`,`poolId` 用 `encodeURIComponent`),
  带 `Authorization: Bearer <PUSH_KEY>`,走 `authedFetch`(B-2)。请求体总是**两个字段都给**、整体替换:
  `{ "filterInclude": [...], "filterExclude": [...] }`(都为空 = 关闭该池过滤)。
- 发请求前先在本地按服务端上限校验:每侧规范化后最多 100 条(`MAX_FILTER_RULES`),单条 trim 后最多 200 字符
  (`MAX_FILTER_RULE_LENGTH`)。超限不发请求,直接提示。
- 成功(200):`{ ok: true, pool: <池视图> }`,用返回的 `pool.filterInclude / filterExclude` 回填编辑框并刷新池列表。
  返回体里没有这两个数组 → `bad_response`。
- **保存失败不丢用户输入**:编辑框内容保持不变,只在卡片里显示错误。切换到别的池才会换成那个池的规则。
  池列表刷新(例如发布后)时,编辑框里有未保存的修改就不覆盖。
- 失败(`PoolFilterError.code`,界面按 code 选中英文文案):
  | code | 条件 |
  | --- | --- |
  | `not_configured` | 推送地址或密钥没填(不发请求) |
  | `invalid_pool` | poolId 为空(不发请求) |
  | `invalid_rules` | 本地校验超过上限(不发请求) |
  | `insecure` | 推送地址不是 https(本机 http 除外)或不是合法网址(不发请求) |
  | `bad_request` | 400,附服务端 `error` |
  | `unauthorized` | 401,密钥不对 |
  | `pool_not_found` | 404 且返回 JSON 的 `error` 不是 `Not Found`(服务端 `pool_not_found`) |
  | `outdated` | 返回 HTML、405,或 404 且 `error` 为 `Not Found` / 不是 JSON:服务端还没有 PATCH 接口(提示「服务端还没更新」) |
  | `no_database` | 503,服务端没配 DATABASE_URL |
  | `bad_response` | 200 但不是 JSON 或缺 `pool` 的两个规则数组 |
  | `http` | 其它 HTTP 错误(含 500) |
  | `network` | 连不上 |

### 本地匹配与发布预览

- `src/services/pool-filter.ts` 逐条移植 nodes-sub `pool_filter.ts`(提交 `1e7448f`)的语义:
  - 匹配对象是**完整 URI**,不区分大小写;规则不含 `*` 时按子串匹配;含 `*` 时 `*` 匹配任意(含零个)字符,并整串匹配。
  - 保留条件:(没有 include 规则 或 命中任一 include)且 不命中任一 exclude。两侧都为空 = 过滤关闭,全部保留。
  - 测试用例从 nodes-sub `pool_filter_test.ts` 抄过来,注明出处与提交号。
- 发布预览:对「发布到池」将要发送的节点(节点表里勾选且能转成分享链接的行,即 `toPublishNodes`),按服务端
  `applyUrlFilterToPoolNodeInputs` 的口径计数:`uri` 去掉 `#` 后为空白的行不算被过滤(服务端计入 `skipped`)。
  显示「会保留 N / 会被过滤 M」。
  - 按**已保存**的规则(池列表里的值)算一份 —— 这是下一次发布时服务端会用的规则,`M` 应等于发布返回的 `filtered`。
  - 编辑框有未保存修改时,再按编辑中的规则算一份,并标明「未保存」。
- 预览只是本地估算,不发请求;过滤以服务端为准。
