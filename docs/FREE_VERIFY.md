# 免费池实测——客户端规格

> 对应 Issue #55(纯逻辑:分享链接反解析、`uriHash`、上报)。实现:`src/services/free-verify.ts`,
> 单测 `src/services/free-verify.test.ts`。探针内核(Rust)和界面是后续 Issue,本文先把它们要用的契约定下来。
> 来源:owner 09-09 未合并的 `feat/free-pool-verify` 分支(377d017、d9f9622 的 services 部分),按现在的 main 改写。

## 为什么在客户端测

Deno Deploy 上没有代理内核,拨不了节点;服务端只能记"这条链接长什么样",记不了"它现在还能不能用"。
免费节点最常见的死法是凭据失效或被封,端口照样开着,所以只能真拨一次才知道。Spigot 本机有 mihomo。

## 一轮实测的流程

1. **拉池**:`fetchFreePool(settings, limit)`(`src/services/free-pool.ts`,`GET /free/pool?format=json`,
   见 `docs/FREE_POOL.md`)。每行带服务端算好的 `uriHash` 和原始 `uri`。
2. **反解析**:`parsePoolRows(rows)` 把每行 `uri` 反解析成 mihomo proxy 对象(`parseShareUri`,
   是 `deno-push.ts` `toShareUri` 的逆运算)。解析不了的**跳过并计数**(`skipped`),不上报——
   硬塞一个残缺节点进去只会得到"测了,不通",那是污染数据。
   节点名一律改成 `checkName(uriHash)` = `chk-<uriHash 前 12 位>`:抓来的名字什么字符都有,
   还可能和用户自己的节点重名(mihomo 遇到重名拒绝加载整份配置);测完用 `hashOfCheckName(name)` 映射回 `uriHash`。
3. **探针内核测**(后续 Issue,Rust):用独立的探针 mihomo 进程加载这批节点逐个测延迟,不改用户配置。
   每个节点产出一条 `VerifyResult`:`{ uriHash, ok, latencyMs?, err? }`。
4. **上报**:`postVerifyResults(settings, results)` → `POST /free/verify`。

## `POST /free/verify` 契约

以 nodes-sub 服务端代码为准:`routes/free.ts` 的 `handleFreeVerify`(路由在 `main.ts`,`path === "/free/verify"`),
存储在 `free/store.ts` 的 `saveChecks`。

- 地址:`new URL('/free/verify', pushUrl)`,和 `/free/pool` 同一台服务器。
- 鉴权:`Authorization: Bearer <PUSH_KEY>`。客户端**必须**走 `deno-push.ts` 的 `authedFetch`
  (B-2:只放行 https 和本机 http;不过关不发请求)。
- 请求体:

  ```json
  {
    "results": [
      { "uriHash": "<64 位小写十六进制>", "ok": true, "latencyMs": 240 },
      { "uriHash": "<64 位小写十六进制>", "ok": false, "err": "timeout" }
    ]
  }
  ```

  服务端校验顺序(先鉴权,再方法,再请求体,最后存储后端):
  - token 不等于 PUSH_KEY → `401 Unauthorized`(纯文本)
  - 不是 POST → `405`
  - 不是合法 JSON / 没有 `results` 数组 / `results` 为空 / 超过 **10000** 条 → `400 {"error": "..."}`
  - 第 i 条 `uriHash` 不是 `^[0-9a-f]{64}$`、`ok` 不是布尔、`latencyMs` 不是非负有限数字(可为 null/缺省)→ `400`
  - 没配 `DATABASE_URL` → `503 {"error": "未配置 DATABASE_URL,免费池没有存储后端"}`(请求体合法时才会走到这里)

- 成功响应 `200`:

  ```json
  { "ok": true, "round": 12, "received": 300, "saved": 298, "skipped": 2,
    "prunedRounds": 0, "keepRounds": <CHECK_ROUNDS> }
  ```

  `saved` 可能小于 `received`:库里已经被 prune 掉的节点会跳过。**轮号由服务端分配,每个请求一轮**,只保留最近 `CHECK_ROUNDS` 轮。

### 分批

单个请求最多 10000 条(`VERIFY_BATCH_MAX`)。超过时客户端按 10000 一批顺序发送;因为服务端每个请求记一轮,
**一次超过 10000 条的上报会占多轮**(池子上限 5000,正常一轮不会超)。`results` 为空时客户端不发请求,直接返回全 0 的汇总
(服务端会对空数组回 400)。某一批失败时停止后续批次,抛出的错误里带上已成功批次的汇总(`completed`)和失败批次序号(`batch`)。

## `uriHash` 定义

与 nodes-sub `free/store.ts` 的 `hashUri` 一致:

```ts
hex(SHA - 256(UTF - 8(uri))); // 64 位小写十六进制
```

- 对**原始字符串**算,不 trim、不做大小写折叠、不去掉 `#name`。(`pool_store.ts` 里同名的 `hashUri` 是付费池的,
  会先规范化,**不是**这一个。)
- 入库时由 `free/harvest.ts` 对 `n.uri` 计算(`hashUri(n.uri)`),`/free/pool` 返回的 `uri` 就是那个字符串,
  所以客户端对 `row.uri` 算出的 `uriHashOf(row.uri)` 等于 `row.uriHash`。上报时优先直接用服务端给的 `row.uriHash`;
  `uriHashOf` 用于校验和没有现成 hash 的场景。
- 客户端实现用 WebCrypto `crypto.subtle.digest('SHA-256', ...)`,和服务端同一个 API。

## 错误映射

`postVerifyResults` 失败抛 `FreeVerifyError`,`kind` 供界面翻译成人话,`message`/`detail` 只用于日志:

| kind           | 触发                                                                     |
| -------------- | ------------------------------------------------------------------------ |
| `noConfig`     | 没填推送地址或密钥 / 地址拼不出 URL,没发请求                             |
| `insecure`     | `authedFetch` 抛 `InsecureEndpointError`(不是 https 且不是本机),没发请求 |
| `network`      | 请求没发出去或没收到回应(断网、DNS、超时、证书)                          |
| `unauthorized` | 401:密钥不对                                                             |
| `badRequest`   | 400:请求体被服务端拒绝,`detail` 是服务端 `error` 文字(指出第几条错在哪)  |
| `noStorage`    | 503:服务端没配 `DATABASE_URL`                                            |
| `notDeployed`  | 404,或 200 但返回的不是 JSON(服务端还没这个接口,落到默认页面)            |
| `http`         | 其它 HTTP 状态                                                           |

## 反解析支持范围

与 `toShareUri` 支持的协议一致:`vless`(tls / reality / ws / grpc)、`trojan`(ws / grpc)、`anytls`、
`vmess`(base64 JSON,ws / grpc)、`ss`(SIP002 `base64(method:password)@host:port` 和老写法整段 base64)。
端口不在 1..65535、缺 uuid/密码、reality 缺 `pbk`、base64/JSON 解不开 → 返回 `null`(计入 `skipped`)。
往返一致性(`toShareUri` → `parseShareUri` 关键字段相同)由单测钉住。
