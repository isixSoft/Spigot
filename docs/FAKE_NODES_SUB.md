# 本地假 nodes-sub(开发和测试用)

> Issue #64。线上 nodes-sub 暂时不能部署新版本时(2026-12-13 起),Spigot 照样开发、测试。
> 假服务只用于开发和测试:发布版的默认设置里推送地址是空的,不会指向它
> (`tests/fake-nodes-sub.e2e.test.ts` 有一条测试守住)。

## 启动

```
pnpm fake:nodes-sub
pnpm fake:nodes-sub -- --port 9000 --scenario overdue
```

启动后打印:

- 推送地址 `http://127.0.0.1:8787/push`
- 推送密钥 `fake-dev-push-key`(`--key` 可以换)
- 访问码 `FAKE2345`,服务地址填 `http://127.0.0.1:8787`
- 订阅 `http://127.0.0.1:8787/l/dev/dev`,后面可加 `/clash` 等格式

开发版(`pnpm dev`)的「Deno Push」设置里填推送地址和密钥,或者在访问码那一栏填服务地址和 `FAKE2345`。
Spigot 对带密钥的请求只放行 https 和本机 http,所以假服务只绑 `127.0.0.1`,不对局域网开放。

## 场景

`--scenario`(或环境变量 `FAKE_SCENARIO`)切换免费池页面要显示的状态:

| 场景 | `/free/status` 的 harvest.state | 其它 |
| --- | --- | --- |
| `ok`(默认) | ok | 24 条假免费节点 |
| `degraded` | degraded | 最近一轮第 2 个源失败 |
| `overdue` | overdue | 9.5 小时没有新一轮 |
| `never` | never | 免费池为空 |
| `nodb` | — | `/pools`、`/free/*` 返回 503(跟没配 DATABASE_URL 一样) |

## 接口

返回格式照 nodes-sub main(2026-12-12)和 nodes-sub PR 62(实测结果字段)。数据在内存里,重启即清空。

| 接口 | 说明 |
| --- | --- |
| `GET/POST /push` | GET 支持 `format=uris/base64/json`;POST 保存并镜像到 `paid-primary` |
| `GET/POST /switch` | 服务开关;关掉后订阅返回 404 |
| `GET /pools`、`GET /pools/{id}?format=json`、`PATCH /pools/{id}`、`POST /pools/{id}/publish` | 两个池:`paid-primary`、`free-published`;发布按池的 URL 过滤规则过滤 |
| `POST /config` | 访问码换配置,返回本机推送地址和密钥 |
| `GET /free/pool`、`GET /free/status`、`POST /free/verify` | 免费池列表、抓取健康、客户端实测上报(下一版 V-1 用) |
| `GET /l/{user}/{id}[/{tag}]` | 订阅:付费池在前合并去重,最多 99 条,末尾一个时间戳节点;所有格式都返回 base64 节点列表 |

鉴权、401 / 400 / 404 / 405 / 503 的规则与真服务一致。

## 跟真服务的差别

- 节点都是假的(example 保留域名、192.0.2.0/24 文档地址),连不通;实测只能测上报流程,测不出真延迟。
- 订阅各格式都返回 base64 节点列表,不渲染 Clash / sing-box 配置。
- 没有频率限制(`/config` 的 429)、没有季度访问码轮换、没有后台网页。
- 免费池的抓取健康是按场景造的固定数据,不会随时间变化。

改了 nodes-sub 的接口时,这里要跟着改,`tests/fake-nodes-sub.e2e.test.ts` 会拿 Spigot 的客户端代码验证两边对得上。
