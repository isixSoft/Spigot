# 免费池页面(只读)——客户端规格

> 对应 Issue #20。实现:`src/pages/free-pool.tsx`、`src/components/free-pool/pool-table.tsx`、
> `src/services/free-pool.ts`(单测 `tests/free-pool.test.ts`)。

## 范围

- 左侧导航在「Deno Push」之后新增「免费池 / Free Pool」页(路径 `/free-pool`)。
- 只读:只调 `GET /free/status` 和 `GET /free/pool?format=json`。
- **不做**:节点实测 / 验证、多池、调 `/config`(下一版)。

## 服务地址与密钥

复用 Deno Push 的设置(`services/deno-push.ts` 的 `loadSettings`,在设置页「Deno Push」一节填写):

- 地址:由 `pushUrl` 推出同一台服务器上的路径(`new URL('/free/status', pushUrl)`)。
- 鉴权:`Authorization: Bearer <PUSH_KEY>`,与 `/push` 同一个密钥。

## 用到的服务端接口(以 nodes-sub 服务端代码为准)

### `GET /free/status`

契约见 nodes-sub 仓库 `docs/FREE_STATUS.md`(Issue #30)。客户端用到的字段:

- `harvest.state`(`ok | degraded | overdue | never`)、`harvest.message`、`harvest.lastRunAt`、
  `harvest.hoursSinceLastRun`、`harvest.lastRound[]`(`source / ok / parsed / kept / err`)、
  `harvest.missingSources[]`
- `pool.total`、`pool.creds`、`pool.byProto[]`(`proto / n`)

### `GET /free/pool?format=json&limit=<n>`

nodes-sub `routes/free.ts` 的 `handleFreePool`。返回 `{ count, nodes }`,`nodes` 每行字段来自
`free/store.ts` 的 `toRow`:`uriHash, uri, proto, name, server, port, endpointId, credId, sourceId,
firstSeen, lastSeen, seenCount`。服务端把 `limit` 夹在 1..5000,并且每套凭据默认最多给 3 条
(`perCred`)、只给最近 7 天出现过的(`days`)。客户端请求 `limit=5000`。

## 页面

- 顶部:健康状态(`ok` 绿 / `degraded` 黄 / `overdue` 红 / `never` 灰)+ 服务端给的一句话
  + 最近一轮各源结果 + 缺席的已启用源;池子总数、不同凭据数、协议分布。
- 列表:名称、协议、服务器:端口、来源、出现次数、最近出现时间;虚拟化渲染,几千条不卡;
  可按名称 / 服务器 / 来源搜索、按协议筛选。
- 复制:「复制全部链接」复制已拉到的全部节点,「复制选中链接」复制勾选的节点;每行一条分享链接。

## 错误提示

两个接口各自提示,一个失败不影响另一个显示。

| 情况 | 判定 | 提示 |
| --- | --- | --- |
| 没配地址或密钥 | 本地判断,不发请求 | 去设置页「Deno Push」填 |
| 密钥错 | HTTP 401 | 检查 PUSH_KEY 是否与服务端一致 |
| 服务端没更新 | HTTP 404,或 200 但返回的不是 JSON(HTML) | 先更新订阅服务 |
| 服务端没配存储 | HTTP 503 | 服务端没配 DATABASE_URL |
| 网络失败 | 请求抛异常(断网、解析失败、超时) | 检查网络和推送地址 |
| 其它 HTTP 错误 | 其它非 2xx | 通用提示 + 状态码和返回片段 |
