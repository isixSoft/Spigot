# 免费池实测——客户端规格

> 对应 Issue #55(纯逻辑:分享链接反解析、`uriHash`、上报)。实现:`src/services/free-verify.ts`,
> 单测 `src/services/free-verify.test.ts`。探针命令(Rust)见下文「探针命令」(Issue #56);界面见下文「界面行为」(Issue #57)。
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
3. **探针内核测**(Issue #56,Rust 命令 `probe_verify_proxies`,见下文「探针命令」):用独立的探针 mihomo
   进程加载这批节点逐个测延迟,不改用户配置。前端封装 `verifyWithProbe(candidates, options)`
   把探针结果按 `checkName` 映射回 `uriHash`,每个节点产出一条 `VerifyResult`:`{ uriHash, ok, latencyMs?, err? }`。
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

## 探针命令(Issue #56)

实现:`src-tauri/src/cmd/probe.rs`(纯函数单测在同文件 `#[cfg(test)]`);前端封装在 `src/services/free-verify.ts`
(`probeVerifyProxies` / `probeStop` / `probeRunning` / `verifyWithProbe`)。移植自 owner 09-09 `feat/free-pool-verify`
的 04d24e4,改成一个命令跑完一整轮。

### 隔离:不碰用户主内核

- 另起一个 mihomo 子进程,用和主内核同一个 sidecar(`verge.clash_core`,只读),参数只有 `-d <probe 目录> -f <probe.yaml>`。
- 工作目录 `<app_home>/probe`,每轮开始前和结束后整个删除;配置文件在 unix 上权限 0600(含 secret)。
- 探针配置:`mixed-port: 0`、`allow-lan: false`、无 `tun`/`dns`/`external-ui`/其它监听端口、
  `profile.store-selected/store-fake-ip: false`、`proxy-groups: []`、`rules: [MATCH,DIRECT]`。
- 对外唯一入口是 `external-controller: 127.0.0.1:<空闲端口>`,带 32 位随机 `secret`。端口由系统分配(绑 `127.0.0.1:0` 后释放)。
- 主内核的启动流程、配置生成、IPC 通道一行不改。应用退出(`RunEvent::Exit`)时兜底杀掉探针。

### `probe_verify_proxies`

```ts
invoke<ProbeDelayResult[]>('probe_verify_proxies', {
  proxies,   // ClashProxy[]:mihomo proxy 对象,1..=5000 个,name 非空且唯一,必须有 type
  options,   // 可选 { testUrl?: string; timeoutMs?: number; concurrency?: number }
})

interface ProbeDelayResult {
  name: string        // 入参里的节点名(免费池实测时是 checkName(uriHash))
  ok: boolean
  latencyMs?: number  // ok 时有
  err?: string        // 不 ok 时有
}
```

- 参数缺省与范围:`testUrl` 缺省 `http://cp.cloudflare.com/generate_204`(与 `delay.ts` 一致),只接受 http/https;
  `timeoutMs` 缺省 5000,夹到 1000..=30000;`concurrency` 缺省 8,夹到 1..=32。
- 流程:校验 → 写配置 → 起进程 → 轮询 `GET /version` 直到应答(最多 15 秒)→ 对每个节点
  `GET /proxies/{name}/delay?url=<testUrl>&timeout=<timeoutMs>`(并发 `concurrency`)→ 杀进程、删目录。
- 返回数组与入参**同序**,每个节点一条。
- `err` 取值:`timeout`(408)、`unreachable`(503,或 200 但 delay 为 0)、`not_found`(404)、`bad_response`(200 但读不出 delay)、
  `http_<status>`(其它状态)、`probe_request_failed: ...`(请求探针 controller 本身失败)。
- 同一时刻只允许一轮。

### `probe_stop` / `probe_running`

- `probe_stop()` → `void`:取消正在跑的一轮(杀进程、删目录),正在等待的 `probe_verify_proxies` 返回 `PROBE_CANCELLED`。
  **幂等**,没在跑也成功,可放在 `finally` 里。
- `probe_running()` → `boolean`。

### 错误

命令失败时 reject 一个 `CommandFailure`:`{ code, detail }`(与其它命令同一形状)。`code`:

| code                  | 含义                                                                |
| --------------------- | ------------------------------------------------------------------- |
| `PROBE_INVALID_INPUT` | `proxies` 为空 / 超过 5000 / 不是对象 / 缺 name 或 type / 重名;testUrl 不是 http(s) |
| `PROBE_BUSY`          | 已有一轮在跑                                                        |
| `PROBE_SETUP_FAILED`  | 找不到空闲端口、建不了目录、写不了配置                              |
| `PROBE_SPAWN_FAILED`  | 找不到 sidecar 或进程起不来                                          |
| `PROBE_NOT_READY`     | 进程起来后立即退出(配置被内核拒绝等),或 15 秒内 controller 不应答;`detail` 带探针最后 20 行输出 |
| `PROBE_CANCELLED`     | 被 `probe_stop` 或应用退出取消;此时**不返回部分结果**(后面的失败不是真的"不通",不能上报) |

### 权限

`probe_*` 是应用自身命令(不是插件命令)。本仓库没有声明 app manifest,应用命令默认对主窗口开放,
不需要在 `src-tauri/capabilities/` 加条目,`pnpm check:caps` 的必需列表不变。

## 界面行为(Issue #57)

免费池页(`src/pages/free-pool.tsx`)在健康状态卡片下面有一张「实测一轮」卡片
(`src/components/free-pool/free-verify.tsx`)。流程和状态机在 `src/services/free-verify-round.ts`
(`runVerifyRound(deps, onProgress, signal)`,依赖注入,单测 `src/services/free-verify-round.test.ts`),组件只做展示。

### 状态机

```
idle → fetching → probing → reporting → done
           任何一步出错 → error;用户取消 → cancelled
```

| 阶段        | 做的事                                                                                   |
| ----------- | ---------------------------------------------------------------------------------------- |
| `fetching`  | 读设置,`fetchFreePool(settings, limit)`;`parsePoolRows` 反解析,得到 total / parsed / skipped |
| `probing`   | `verifyWithProbe(candidates)`(探针命令,一次调用测完,没有逐条进度)                        |
| `reporting` | `postVerifyResults(settings, results)`                                                   |
| `done`      | 显示汇总                                                                                 |

- **一轮测多少条**:下拉选 50 / 100 / 200 / 500(缺省 100),就是 `fetchFreePool` 的 `limit`。
  每条最多 `timeoutMs`(缺省 5 秒)、并发 8,条数越多越久;想测更多就多跑几轮,服务端每轮独立记账。
- **空池 / 全部解析不了**:不调探针、不上报,直接 `done`,卡片显示「免费池是空的」或「测了 0 条」。
- **探针没返回任何结果**:不上报,直接 `done`。

### 汇总

`done` 时卡片显示:拉到多少条(`total`)、测了多少条(`parsed`)、解析不了跳过多少条(`skipped`)、
通(`ok`)/ 不通(`failed`)各多少;通的节点**延迟中位数**(`medianMs`,偶数个取中间两个平均,取整;
ok 但没有延迟的不计入);以及服务端返回的轮号(`rounds`,分批时多个)、存下(`saved`)、服务端跳过(`serverSkipped`)。

### 取消

- 拉池和探针阶段显示「取消」按钮;点了立即调用 `probe_stop`(幂等),探针命令以 `PROBE_CANCELLED` 失败,状态变 `cancelled`。
- 拉池阶段取消:请求本身不中断,回来后不再往下走。
- 上报阶段**不能取消**(按钮禁用):请求已经发出,等它回来,照常 `done`。
- 被取消的一轮**不上报任何结果**(没测完的节点不能算"不通")。
- 没有点取消但探针返回 `PROBE_CANCELLED`(例如应用退出)同样记为 `cancelled`。
- 离开免费池页时自动取消正在跑的一轮。

### 错误

错误**只显示在这张卡片里**(不弹通知,不影响页面其它卡片),写明是哪一步失败(拉取 / 探针 / 上报)、
一句人话,以及「详情」(原始错误文字)。文案在 `layout.freePool.verify.*`(zh / en):

- 拉池失败:`FreePoolError.kind` 复用页面已有的 `layout.freePool.errors.<kind>`。
- 探针失败:`CommandFailure.code`(上文「探针命令 · 错误」的各 code)→ `verify.errors.probe.<code>`,其它异常 → `probe.unknown`。
- 上报失败:`FreeVerifyError.kind`(上文「错误映射」)→ `verify.errors.report.<kind>`;
  卡片仍显示已测出的通过数和中位延迟,以及出错前已成功批次的轮号。
- 其它异常 → `verify.errors.unknown`。
