/**
 * #55 免费池实测纯逻辑:反解析(与 toShareUri 往返)、uriHash(与服务端 hashUri 同算法)、
 * postVerifyResults(mock HTTP)。测试数据只用合成节点:example.com、RFC 5737 地址、假 UUID。
 * #56 探针命令的 invoke 封装(mock invoke)。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: http.fetch }));
const tauri = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauri.invoke }));

import {
  type ClashProxy,
  DEFAULT_SETTINGS,
  toShareUri,
  utf8ToBase64,
} from "./deno-push";
import {
  b64decode,
  checkName,
  chunkResults,
  FreeVerifyError,
  hashOfCheckName,
  isUriHash,
  parsePoolRows,
  parseShareUri,
  postVerifyResults,
  probeRunning,
  probeStop,
  probeVerifyProxies,
  uriHashOf,
  verifyWithProbe,
  VERIFY_BATCH_MAX,
  type VerifyCandidate,
  type VerifyResult,
} from "./free-verify";

const UUID = "00000000-0000-4000-8000-000000000001";
const H1 = "4218cd1d0e0af38b324ebe951eead7336cf3e1100314215c43338372f6bdd79c";
const H2 = "54c026209aa6c8e6226309cea0085bd1aebce4e3ae680085c0c36475e5587aea";

// ---------------------------------------------------------------- uriHash

describe("uriHashOf(与 nodes-sub free/store.ts hashUri 同算法)", () => {
  // 期望值由服务端 hashUri 的原样代码(crypto.subtle SHA-256 → 小写 hex)在本机 node 22 算出后写死
  it.each([
    [
      `vless://${UUID}@192.0.2.10:443?encryption=none&type=tcp&security=tls&sni=example.com#test-a`,
      H1,
    ],
    ["trojan://pass@198.51.100.7:443?sni=example.com#%E6%B5%8B%E8%AF%95", H2],
    [
      `  vless://${UUID}@192.0.2.10:443#x  `,
      "5e8c643fff66a8334d2bdd3fc119f8aee5f58fdaa85bb55c3248385df76502fb",
    ],
    // 空串的 SHA-256 是公开的已知值,独立校验实现
    ["", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  ])("%j", async (uri, want) => {
    expect(await uriHashOf(uri)).toBe(want);
  });

  it("不 trim、不折叠大小写", async () => {
    const a = `vless://${UUID}@192.0.2.10:443#x`;
    expect(await uriHashOf(a)).not.toBe(await uriHashOf(` ${a}`));
    expect(await uriHashOf(a)).not.toBe(await uriHashOf(a.toUpperCase()));
  });

  it("isUriHash 与服务端校验同形", () => {
    expect(isUriHash(H1)).toBe(true);
    expect(isUriHash(H1.toUpperCase())).toBe(false);
    expect(isUriHash(H1.slice(1))).toBe(false);
  });
});

// ---------------------------------------------------------------- 测试名

describe("checkName / hashOfCheckName", () => {
  it("往返", () => {
    expect(checkName(H1)).toBe("chk-4218cd1d0e0a");
    expect(hashOfCheckName(checkName(H1))).toBe(H1.slice(0, 12));
  });
  it("认不出用户自己的节点", () => {
    expect(hashOfCheckName("香港 01")).toBeNull();
    expect(hashOfCheckName("chk-XYZ")).toBeNull();
  });
});

// ---------------------------------------------------------------- 反解析

/** 往返比较的关键字段(name 也比:fragment 要能还原中文和 emoji)。 */
const KEYS = [
  "name",
  "type",
  "server",
  "port",
  "uuid",
  "password",
  "cipher",
  "network",
  "flow",
  "servername",
  "sni",
  "client-fingerprint",
  "skip-cert-verify",
  "reality-opts",
  "ws-opts",
  "grpc-opts",
] as const;

function pick(p: ClashProxy): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of KEYS) if (p[k] !== undefined) out[k] = p[k];
  out.tls = !!p.tls || !!p["reality-opts"];
  return out;
}

const ROUND_TRIP: ClashProxy[] = [
  {
    name: "vless-reality 测试 🚀",
    type: "vless",
    server: "192.0.2.10",
    port: 443,
    uuid: UUID,
    network: "tcp",
    tls: true,
    servername: "example.com",
    flow: "xtls-rprx-vision",
    "client-fingerprint": "chrome",
    "reality-opts": {
      "public-key": "fakePublicKey0000000000000000000000000000000",
      "short-id": "ab12",
    },
  },
  {
    name: "vless-ws",
    type: "vless",
    server: "node.example.com",
    port: 8443,
    uuid: UUID,
    network: "ws",
    tls: true,
    servername: "example.com",
    "ws-opts": { path: "/ws?ed=2048", headers: { Host: "cdn.example.com" } },
  },
  {
    name: "vless-grpc",
    type: "vless",
    server: "198.51.100.7",
    port: 443,
    uuid: UUID,
    network: "grpc",
    tls: true,
    "grpc-opts": { "grpc-service-name": "svc" },
  },
  {
    name: "trojan-ws",
    type: "trojan",
    server: "203.0.113.5",
    port: 443,
    password: "p@ss:word/1",
    sni: "example.com",
    "skip-cert-verify": true,
    network: "ws",
    "ws-opts": { path: "/t", headers: { Host: "example.com" } },
  },
  {
    name: "anytls",
    type: "anytls",
    server: "203.0.113.9",
    port: 443,
    password: "any-pass",
    sni: "example.com",
    "skip-cert-verify": true,
  },
  {
    name: "vmess-ws 中文",
    type: "vmess",
    server: "vm.example.com",
    port: 443,
    uuid: UUID,
    // toShareUri 不带 scy,反解析缺省 auto
    cipher: "auto",
    network: "ws",
    tls: true,
    servername: "example.com",
    "ws-opts": { path: "/vm", headers: { Host: "vm.example.com" } },
  },
  {
    name: "ss",
    type: "ss",
    server: "192.0.2.44",
    port: 8388,
    cipher: "aes-256-gcm",
    password: "fake/pass+word=",
  },
];

describe("parseShareUri:与 toShareUri 往返一致", () => {
  it.each(ROUND_TRIP.map((p) => [p.name, p] as const))("%s", (_n, p) => {
    const uri = toShareUri(p);
    expect(uri).not.toBe("");
    const back = parseShareUri(uri);
    expect(back).not.toBeNull();
    expect(pick(back!)).toEqual(pick(p));
  });

  it("二次往返得到同一条链接(hash 不变)", () => {
    for (const p of ROUND_TRIP) {
      const uri = toShareUri(p);
      expect(toShareUri(parseShareUri(uri)!)).toBe(uri);
    }
  });
});

describe("parseShareUri:其它写法", () => {
  it("ss 老写法(整段 base64)", () => {
    const uri = `ss://${utf8ToBase64("chacha20-ietf-poly1305:pw@192.0.2.8:8388")}#old`;
    expect(parseShareUri(uri)).toMatchObject({
      type: "ss",
      server: "192.0.2.8",
      port: 8388,
      cipher: "chacha20-ietf-poly1305",
      password: "pw",
      name: "old",
    });
  });

  it("vmess grpc + 字符串 aid + scy", () => {
    const conf = {
      add: "192.0.2.9",
      port: "443",
      id: UUID,
      aid: "2",
      net: "grpc",
      path: "g",
      scy: "aes-128-gcm",
    };
    const p = parseShareUri(`vmess://${utf8ToBase64(JSON.stringify(conf))}`);
    expect(p).toMatchObject({
      type: "vmess",
      alterId: 2,
      cipher: "aes-128-gcm",
      "grpc-opts": { "grpc-service-name": "g" },
      name: "192.0.2.9:443",
    });
  });

  it("trojan 的 peer 当 sni", () => {
    expect(
      parseShareUri("trojan://pw@192.0.2.1:443?peer=example.com#t"),
    ).toMatchObject({
      sni: "example.com",
    });
  });

  it("b64decode 兼容 URL-safe 和缺 padding", () => {
    expect(b64decode("5rWL6K-V")).toBe("测试");
    expect(b64decode("YQ")).toBe("a");
    expect(b64decode("!!")).toBe("");
  });
});

describe("parseShareUri:残缺输入返回 null", () => {
  it.each([
    ["空", ""],
    ["不是 URL", "not a uri"],
    ["不支持的协议", "hysteria2://pw@192.0.2.1:443#h"],
    ["vless 缺端口", `vless://${UUID}@192.0.2.1?type=tcp#a`],
    ["vless 端口越界", `vless://${UUID}@192.0.2.1:70000#a`],
    ["vless 端口 0", `vless://${UUID}@192.0.2.1:0#a`],
    ["vless 缺 uuid", "vless://@192.0.2.1:443#a"],
    [
      "reality 缺 pbk",
      `vless://${UUID}@192.0.2.1:443?security=reality&sni=example.com#a`,
    ],
    ["trojan 缺密码", "trojan://@192.0.2.1:443#a"],
    ["anytls 缺密码", "anytls://@192.0.2.1:443/?sni=example.com#a"],
    ["vmess 不是 base64", "vmess://!!!"],
    ["vmess 不是 JSON", `vmess://${utf8ToBase64("hello")}`],
    [
      "vmess 缺 add",
      `vmess://${utf8ToBase64(JSON.stringify({ port: 443, id: UUID }))}`,
    ],
    [
      "vmess 缺 id",
      `vmess://${utf8ToBase64(JSON.stringify({ add: "192.0.2.1", port: 443 }))}`,
    ],
    ["ss 凭据没有冒号", `ss://${utf8ToBase64("nocolon")}@192.0.2.1:8388#s`],
    ["ss 老写法没有 @", `ss://${utf8ToBase64("aes-256-gcm:pw")}#s`],
  ])("%s", (_n, uri) => {
    expect(parseShareUri(uri)).toBeNull();
  });
});

describe("parsePoolRows", () => {
  it("改名成 checkName,跳过解析不了的并计数,同 hash 去重", () => {
    const good = `vless://${UUID}@192.0.2.10:443?security=tls&sni=example.com#test-a`;
    const r = parsePoolRows([
      { uriHash: H1, uri: good },
      { uriHash: H1, uri: good },
      { uriHash: H2, uri: "hysteria2://pw@192.0.2.1:443#h" },
      { uriHash: "bad", uri: good },
    ]);
    expect(r.skipped).toBe(2);
    expect(r.candidates).toHaveLength(1);
    expect(r.candidates[0].uriHash).toBe(H1);
    expect(r.candidates[0].proxy.name).toBe(checkName(H1));
    expect(r.candidates[0].proxy.server).toBe("192.0.2.10");
  });
});

// ---------------------------------------------------------------- 上报

const SETTINGS = {
  ...DEFAULT_SETTINGS,
  // example 是保留域名,只当占位
  pushUrl: "https://deno.example/push",
  pushKey: "<PUSH_KEY>",
};

function respond(status: number, body: string) {
  http.fetch.mockResolvedValueOnce(
    new Response(body, {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

function okBody(round: number, n: number, saved = n) {
  return JSON.stringify({
    ok: true,
    round,
    received: n,
    saved,
    skipped: n - saved,
    prunedRounds: 0,
    keepRounds: 30,
  });
}

const RESULTS: VerifyResult[] = [
  { uriHash: H1, ok: true, latencyMs: 240 },
  { uriHash: H2, ok: false, err: "timeout" },
];

async function errorOf(p: Promise<unknown>): Promise<FreeVerifyError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(FreeVerifyError);
    return e as FreeVerifyError;
  }
  throw new Error("应该抛错但没有");
}

describe("postVerifyResults", () => {
  beforeEach(() => http.fetch.mockReset());

  it("成功:POST /free/verify,带 Bearer 和 JSON 体", async () => {
    respond(200, okBody(7, 2, 1));
    const s = await postVerifyResults(SETTINGS, RESULTS);
    expect(s).toEqual({
      batches: 1,
      rounds: [7],
      received: 2,
      saved: 1,
      skipped: 1,
    });
    expect(http.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = http.fetch.mock.calls[0];
    expect(url).toBe("https://deno.example/free/verify");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer <PUSH_KEY>");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(init.body)).toEqual({ results: RESULTS });
  });

  it("超过 10000 条分批顺序发送,汇总各轮", async () => {
    const many: VerifyResult[] = Array.from(
      { length: VERIFY_BATCH_MAX * 2 + 5 },
      () => ({
        uriHash: H1,
        ok: true,
        latencyMs: 1,
      }),
    );
    respond(200, okBody(1, VERIFY_BATCH_MAX));
    respond(200, okBody(2, VERIFY_BATCH_MAX));
    respond(200, okBody(3, 5));
    const s = await postVerifyResults(SETTINGS, many);
    expect(s.batches).toBe(3);
    expect(s.rounds).toEqual([1, 2, 3]);
    expect(s.received).toBe(many.length);
    const sizes = http.fetch.mock.calls.map(
      (c) => JSON.parse(c[1].body).results.length,
    );
    expect(sizes).toEqual([VERIFY_BATCH_MAX, VERIFY_BATCH_MAX, 5]);
  });

  it("chunkResults 边界", () => {
    expect(chunkResults([], 3)).toEqual([]);
    expect(chunkResults([1, 2, 3], 3)).toEqual([[1, 2, 3]]);
    expect(chunkResults([1, 2, 3, 4], 3)).toEqual([[1, 2, 3], [4]]);
  });

  it("空结果不发请求", async () => {
    const s = await postVerifyResults(SETTINGS, []);
    expect(s).toEqual({
      batches: 0,
      rounds: [],
      received: 0,
      saved: 0,
      skipped: 0,
    });
    expect(http.fetch).not.toHaveBeenCalled();
  });

  it("没配地址或密钥 → noConfig,不发请求", async () => {
    expect(
      (await errorOf(postVerifyResults({ ...SETTINGS, pushKey: "" }, RESULTS)))
        .kind,
    ).toBe("noConfig");
    expect(
      (await errorOf(postVerifyResults({ ...SETTINGS, pushUrl: "" }, RESULTS)))
        .kind,
    ).toBe("noConfig");
    expect(http.fetch).not.toHaveBeenCalled();
  });

  it("http 非本机 → insecure,不发请求", async () => {
    const e = await errorOf(
      postVerifyResults(
        { ...SETTINGS, pushUrl: "http://deno.example/push" },
        RESULTS,
      ),
    );
    expect(e.kind).toBe("insecure");
    expect(http.fetch).not.toHaveBeenCalled();
  });

  it("网络错误 → network", async () => {
    http.fetch.mockRejectedValueOnce(new Error("dns error"));
    const e = await errorOf(postVerifyResults(SETTINGS, RESULTS));
    expect(e.kind).toBe("network");
    expect(e.detail).toContain("dns error");
  });

  it.each([
    [401, "Unauthorized", "unauthorized"],
    [
      400,
      JSON.stringify({ error: "第 0 条的 ok 必须是 true/false" }),
      "badRequest",
    ],
    [
      503,
      JSON.stringify({ error: "未配置 DATABASE_URL,免费池没有存储后端" }),
      "noStorage",
    ],
    [404, "Not Found", "notDeployed"],
    [500, "boom", "http"],
  ] as const)("HTTP %i → %s", async (status, body, kind) => {
    respond(status, body);
    const e = await errorOf(postVerifyResults(SETTINGS, RESULTS));
    expect(e.kind).toBe(kind);
    expect(e.batch).toBe(0);
  });

  it("400 的 detail 是服务端 error 文字", async () => {
    respond(
      400,
      JSON.stringify({ error: "第 3 条的 uriHash 不是 64 位十六进制" }),
    );
    const e = await errorOf(postVerifyResults(SETTINGS, RESULTS));
    expect(e.detail).toBe("第 3 条的 uriHash 不是 64 位十六进制");
  });

  it("200 但不是 JSON → notDeployed", async () => {
    respond(200, "<!doctype html><html></html>");
    expect((await errorOf(postVerifyResults(SETTINGS, RESULTS))).kind).toBe(
      "notDeployed",
    );
  });

  it("第二批失败:停止,错误里带第一批的汇总", async () => {
    const many: VerifyResult[] = Array.from(
      { length: VERIFY_BATCH_MAX * 3 },
      () => ({
        uriHash: H1,
        ok: false,
      }),
    );
    respond(200, okBody(9, VERIFY_BATCH_MAX));
    respond(503, JSON.stringify({ error: "x" }));
    const e = await errorOf(postVerifyResults(SETTINGS, many));
    expect(e.kind).toBe("noStorage");
    expect(e.batch).toBe(1);
    expect(e.completed).toMatchObject({
      batches: 1,
      rounds: [9],
      received: VERIFY_BATCH_MAX,
    });
    expect(http.fetch).toHaveBeenCalledTimes(2);
  });
});

// ---------------------------------------------------------------- 探针命令 invoke 封装(#56)

describe("探针命令 invoke 封装", () => {
  const P1 = {
    name: checkName(H1),
    type: "ss",
    server: "192.0.2.1",
    port: 8388,
  } satisfies ClashProxy;
  const P2 = {
    name: checkName(H2),
    type: "vless",
    server: "192.0.2.2",
    port: 443,
  } satisfies ClashProxy;
  const CANDS: VerifyCandidate[] = [
    { uriHash: H1, proxy: P1 },
    { uriHash: H2, proxy: P2 },
  ];

  beforeEach(() => {
    tauri.invoke.mockReset();
  });

  it("probeVerifyProxies:命令名和参数(options 缺省传 null)", async () => {
    tauri.invoke.mockResolvedValueOnce([]);
    await probeVerifyProxies([P1]);
    expect(tauri.invoke).toHaveBeenCalledWith("probe_verify_proxies", {
      proxies: [P1],
      options: null,
    });

    const opts = {
      testUrl: "https://example.com/204",
      timeoutMs: 3000,
      concurrency: 4,
    };
    tauri.invoke.mockResolvedValueOnce([
      { name: P1.name, ok: true, latencyMs: 9 },
    ]);
    await expect(probeVerifyProxies([P1], opts)).resolves.toEqual([
      { name: P1.name, ok: true, latencyMs: 9 },
    ]);
    expect(tauri.invoke).toHaveBeenLastCalledWith("probe_verify_proxies", {
      proxies: [P1],
      options: opts,
    });
  });

  it("probeStop / probeRunning:命令名", async () => {
    tauri.invoke.mockResolvedValueOnce(undefined);
    await probeStop();
    expect(tauri.invoke).toHaveBeenLastCalledWith("probe_stop");
    tauri.invoke.mockResolvedValueOnce(true);
    await expect(probeRunning()).resolves.toBe(true);
    expect(tauri.invoke).toHaveBeenLastCalledWith("probe_running");
  });

  it("verifyWithProbe:按节点名映射回 uriHash,未知名字丢弃", async () => {
    tauri.invoke.mockResolvedValueOnce([
      { name: P1.name, ok: true, latencyMs: 120 },
      { name: P2.name, ok: false, err: "timeout" },
      { name: "chk-ffffffffffff", ok: true, latencyMs: 1 },
    ]);
    await expect(verifyWithProbe(CANDS)).resolves.toEqual([
      { uriHash: H1, ok: true, latencyMs: 120 },
      { uriHash: H2, ok: false, err: "timeout" },
    ]);
    expect(tauri.invoke).toHaveBeenCalledWith("probe_verify_proxies", {
      proxies: [P1, P2],
      options: null,
    });
  });

  it("verifyWithProbe:缺 latencyMs / err 时补 null / unknown", async () => {
    tauri.invoke.mockResolvedValueOnce([
      { name: P1.name, ok: true },
      { name: P2.name, ok: false },
    ]);
    await expect(verifyWithProbe(CANDS)).resolves.toEqual([
      { uriHash: H1, ok: true, latencyMs: null },
      { uriHash: H2, ok: false, err: "unknown" },
    ]);
  });

  it("verifyWithProbe:空数组不调用命令", async () => {
    await expect(verifyWithProbe([])).resolves.toEqual([]);
    expect(tauri.invoke).not.toHaveBeenCalled();
  });

  it("命令失败原样 reject(CommandFailure)", async () => {
    const failure = { code: "PROBE_BUSY", detail: "已有一轮探针在跑" };
    tauri.invoke.mockRejectedValueOnce(failure);
    await expect(verifyWithProbe(CANDS)).rejects.toEqual(failure);
  });
});
