/**
 * AGENT-SPEC M1(Issue #49):Deno 读写的离线契约测试 T1–T4。
 *
 * mock 掉 @tauri-apps/plugin-http 的 fetch,换成一个内存版服务端。服务端行为逐条照搬
 * nodes-sub main 上的实现(核对于 2026-12-10):
 *   - routes/push.ts:Bearer PUSH_KEY 鉴权(不对 → 401);
 *     POST 正文 trim 后为空 → 400 "Empty body";正文经 push_pool.ts `legacyRawToLines`
 *     还原(以 vless:// 等或 `#OFF# ` 开头按明文行,否则先 atob);
 *     成功返回 `{ ok, count, at }`;
 *     GET `?format=json` 返回 `{ updatedAt, count(不含停用), nodes: [{ uri, disabled }] }`,
 *     停用行在存储里带 `#OFF# ` 前缀,输出时去掉前缀并标 `disabled: true`;
 *     其它方法 → 405。
 *   - routes/switch.ts:同样的 Bearer 鉴权;GET 返回 `{ up, changedAt }`;
 *     POST 正文 `{"up": <布尔>}`,不是布尔 → 400;其它方法 → 405。
 *
 * 单独一个文件,因为 vi.mock 作用于整个文件。
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const http = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@tauri-apps/plugin-http", () => ({ fetch: http.fetch }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("tauri-plugin-mihomo-api", () => ({
  delayProxyByName: vi.fn(),
  getProxies: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-fs", () => ({
  BaseDirectory: { AppData: 1 },
  exists: vi.fn(async () => false),
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async () => {
    throw new Error("not found");
  }),
  writeTextFile: vi.fn(async () => {}),
}));

import {
  DEFAULT_SETTINGS,
  fetchRemotePool,
  getServiceState,
  type NodeRow,
  pushRows,
  setServiceState,
  switchUrlOf,
} from "./deno-push";

// example 是保留域名,只当占位,不是真实服务地址;密钥是假的
const PUSH_URL = "https://deno.example/push";
const KEY = "fake-push-key-xyz";
const settings = {
  ...DEFAULT_SETTINGS,
  pushUrl: PUSH_URL,
  pushKey: KEY,
  minKeep: 3,
};

// ---------------------------------------------------------------- 内存版服务端

const OFF_PREFIX = "#OFF# ";
const STAMP_PREFIX =
  "vless://00000000-0000-0000-0000-000000000000@127.0.0.1:1?";

/** nodes-sub push_pool.ts legacyRawToLines 的移植。 */
function legacyRawToLines(raw: string): string[] {
  const t = (raw ?? "").trim();
  if (!t) return [];
  const split = (s: string) =>
    s
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  if (
    /^(vmess|vless|trojan|anytls|ss|ssr):\/\//i.test(t) ||
    t.startsWith(OFF_PREFIX)
  ) {
    return split(t);
  }
  try {
    return split(atob(t));
  } catch {
    return split(t);
  }
}

interface Recorded {
  url: string;
  method: string;
  headers: Headers;
  body: string | undefined;
}

interface MockServer {
  /** 存储里的行,停用行带 `#OFF# ` 前缀(与服务端 KV 一致) */
  lines: string[];
  updatedAt: number;
  service: { up: boolean; changedAt: number };
  requests: Recorded[];
  /** 设了就让 /push 的 GET 走旧版服务端:只认 POST,GET 回 405 */
  legacyNoGet: boolean;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function makeServer(): MockServer {
  return {
    lines: [],
    updatedAt: 0,
    service: { up: true, changedAt: 0 },
    requests: [],
    legacyNoGet: false,
  };
}

let server: MockServer;
let clock = 1_000;

async function handle(
  srv: MockServer,
  rawUrl: string,
  init: RequestInit = {},
): Promise<Response> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers = new Headers(init.headers);
  const body = typeof init.body === "string" ? init.body : undefined;
  srv.requests.push({ url: rawUrl, method, headers, body });

  const url = new URL(rawUrl);
  const token = (headers.get("authorization") ?? "")
    .replace(/^Bearer\s+/i, "")
    .trim();
  if (token !== KEY) return new Response("Unauthorized", { status: 401 });

  if (url.pathname === "/push") {
    if (method === "GET" && !srv.legacyNoGet) {
      const format = url.searchParams.get("format") ?? "uris";
      if (format !== "json") return new Response(srv.lines.join("\n") + "\n");
      return json({
        updatedAt: srv.updatedAt,
        count: srv.lines.filter((l) => !l.startsWith(OFF_PREFIX)).length,
        nodes: srv.lines.map((l) =>
          l.startsWith(OFF_PREFIX)
            ? { uri: l.slice(OFF_PREFIX.length), disabled: true }
            : { uri: l, disabled: false },
        ),
      });
    }
    if (method !== "POST")
      return new Response("Method Not Allowed", { status: 405 });
    const text = (body ?? "").trim();
    if (!text) return new Response("Empty body", { status: 400 });
    srv.lines = legacyRawToLines(text);
    srv.updatedAt = ++clock;
    return json({
      ok: true,
      count: text.split(/\r?\n/).filter(Boolean).length,
      at: "x",
    });
  }

  if (url.pathname === "/switch") {
    if (method === "GET") return json(srv.service);
    if (method === "POST") {
      let up: unknown;
      try {
        up = (JSON.parse(body ?? "") as { up?: unknown })?.up;
      } catch {
        return json({ error: "body 不是 JSON" }, 400);
      }
      if (typeof up !== "boolean")
        return json({ error: "up 必须是 true 或 false" }, 400);
      srv.service = { up, changedAt: ++clock };
      return json(srv.service);
    }
    return new Response("Method Not Allowed", { status: 405 });
  }

  return new Response("Not Found", { status: 404 });
}

/** 正文是 UTF-8 文本的 base64(客户端 utf8ToBase64);按字节还原。 */
function decodeBase64Utf8(b64: string): string {
  const bin = atob(b64);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function rows(specs: { proto: string; n: number }[]): NodeRow[] {
  const out: NodeRow[] = [];
  for (const { proto, n } of specs) {
    for (let i = 0; i < n; i++) {
      const name = `${proto}-${i}`;
      out.push({
        name,
        proto,
        server: `${name}.example`,
        port: 443,
        ip: null,
        cc: "US",
        delay: 100 + i,
        uri: `${proto}://secret@${name}.example:443#${encodeURIComponent(`🇺🇸 ${name}`)}`,
      });
    }
  }
  return out;
}

beforeEach(() => {
  server = makeServer();
  http.fetch.mockReset();
  http.fetch.mockImplementation((url: string, init?: RequestInit) =>
    handle(server, url, init),
  );
});

// ---------------------------------------------------------------- T1

describe("T1 pushRows → POST /push", () => {
  it("2xx 成功:Bearer 头、base64 正文 = 选中的 URI + 末尾时间戳节点", async () => {
    const input = rows([
      { proto: "vless", n: 3 },
      { proto: "trojan", n: 2 },
    ]);
    const report = await pushRows(settings, input);

    expect(report.ok).toBe(true);
    expect(report.pushed).toBe(5);
    expect(report.byProto).toEqual({ vless: 3, trojan: 2 });

    expect(server.requests).toHaveLength(1);
    const req = server.requests[0];
    expect(req.url).toBe(PUSH_URL);
    expect(req.method).toBe("POST");
    expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(req.headers.get("content-type")).toMatch(/^text\/plain/);

    const body = req.body!;
    // 正文是单行 base64,不是明文 URI
    expect(body).toMatch(/^[A-Za-z0-9+/]+=*$/);
    const lines = decodeBase64Utf8(body).split("\n");
    expect(lines.at(-1)).toBe(""); // 以换行结尾
    const uris = lines.filter(Boolean);
    expect(uris).toHaveLength(6);
    expect(new Set(uris.slice(0, 5))).toEqual(new Set(input.map((r) => r.uri)));

    const stamp = uris[5];
    expect(stamp.startsWith(STAMP_PREFIX)).toBe(true);
    expect(decodeURIComponent(stamp.slice(stamp.indexOf("#") + 1))).toMatch(
      /^🇺🇸US 更新于 \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
    );

    // 服务端按 legacyRawToLines 还原后存下的就是这 6 行
    expect(server.lines).toEqual(uris);
  });

  it("maxNodes 截断后仍按协议轮转,时间戳节点不计入 pushed", async () => {
    const report = await pushRows(
      { ...settings, maxNodes: 4 },
      rows([
        { proto: "vless", n: 5 },
        { proto: "ss", n: 5 },
      ]),
    );
    expect(report.ok).toBe(true);
    expect(report.pushed).toBe(4);
    expect(report.byProto).toEqual({ vless: 2, ss: 2 });
    expect(server.lines).toHaveLength(5);
  });

  it.each([
    [401, "Unauthorized"],
    [400, "Empty body"],
    [500, "boom"],
  ])("非 2xx(%i)→ ok:false,message 带状态码和返回体", async (status, text) => {
    http.fetch.mockImplementation(async () => new Response(text, { status }));
    const report = await pushRows(settings, rows([{ proto: "vless", n: 4 }]));
    expect(report.ok).toBe(false);
    expect(report.pushed).toBe(0);
    expect(report.message).toContain(`HTTP ${status}`);
    expect(report.message).toContain(text);
  });

  it("密钥不对时真服务端回 401 → ok:false", async () => {
    const report = await pushRows(
      { ...settings, pushKey: "wrong" },
      rows([{ proto: "vless", n: 4 }]),
    );
    expect(report.ok).toBe(false);
    expect(report.message).toContain("HTTP 401");
    expect(server.lines).toEqual([]);
  });

  it("网络失败(fetch 抛错)→ ok:false,message 带原因", async () => {
    http.fetch.mockImplementation(async () => {
      throw new Error("connection refused");
    });
    const report = await pushRows(settings, rows([{ proto: "vless", n: 4 }]));
    expect(report.ok).toBe(false);
    expect(report.pushed).toBe(0);
    expect(report.message).toContain("connection refused");
  });

  it("低于 minKeep → 不发请求,ok:false,服务端旧批次不动", async () => {
    server.lines = ["vless://old@a.example:443#old"];
    const report = await pushRows(settings, rows([{ proto: "vless", n: 2 }]));
    expect(report.ok).toBe(false);
    expect(report.message).toContain("低于安全线 3");
    expect(http.fetch).not.toHaveBeenCalled();
    expect(server.lines).toEqual(["vless://old@a.example:443#old"]);
  });

  it("空选择 / 全是转不出链接的行 → 不发请求", async () => {
    expect((await pushRows(settings, [])).ok).toBe(false);
    const broken = rows([{ proto: "vless", n: 5 }]).map((r) => ({
      ...r,
      uri: "",
    }));
    const report = await pushRows(settings, broken);
    expect(report.ok).toBe(false);
    expect(report.pushed).toBe(0);
    expect(http.fetch).not.toHaveBeenCalled();
  });

  it("没填地址或密钥 → 不发请求", async () => {
    expect(
      (
        await pushRows(
          { ...settings, pushKey: "" },
          rows([{ proto: "vless", n: 4 }]),
        )
      ).ok,
    ).toBe(false);
    expect(
      (
        await pushRows(
          { ...settings, pushUrl: "" },
          rows([{ proto: "vless", n: 4 }]),
        )
      ).ok,
    ).toBe(false);
    expect(http.fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- T2

describe("T2 fetchRemotePool → GET /push?format=json", () => {
  it("GET 同一地址加 ?format=json,带 Bearer 头", async () => {
    await fetchRemotePool(settings);
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0];
    expect(req.method).toBe("GET");
    expect(req.url).toBe(`${PUSH_URL}?format=json`);
    expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
  });

  it("pushUrl 已带查询参数时用 & 接 format=json", async () => {
    await fetchRemotePool({ ...settings, pushUrl: `${PUSH_URL}?v=1` });
    expect(server.requests[0].url).toBe(`${PUSH_URL}?v=1&format=json`);
  });

  it("解析服务端返回体,停用节点(存储里 #OFF# 前缀)→ disabled:true 且 uri 不带前缀", async () => {
    server.lines = [
      "vless://a@a.example:443#A",
      `${OFF_PREFIX}trojan://b@b.example:443#B`,
      "ss://c@c.example:443#C",
    ];
    server.updatedAt = 4242;
    const pool = await fetchRemotePool(settings);
    expect(pool).toEqual({
      updatedAt: 4242,
      count: 2,
      nodes: [
        { uri: "vless://a@a.example:443#A", disabled: false },
        { uri: "trojan://b@b.example:443#B", disabled: true },
        { uri: "ss://c@c.example:443#C", disabled: false },
      ],
    });
  });

  it("空池子 → count 0、nodes 为空", async () => {
    expect(await fetchRemotePool(settings)).toEqual({
      updatedAt: 0,
      count: 0,
      nodes: [],
    });
  });

  it("405(旧版服务端只认 POST)→ 抛错并提示服务端没更新", async () => {
    server.legacyNoGet = true;
    await expect(fetchRemotePool(settings)).rejects.toThrow(
      /HTTP 405.*还没更新/,
    );
  });

  it.each([401, 500])("其它非 2xx(%i)→ 抛错带状态码", async (status) => {
    http.fetch.mockImplementation(async () => new Response("nope", { status }));
    await expect(fetchRemotePool(settings)).rejects.toThrow(`HTTP ${status}`);
  });

  it("网络失败 → 抛错", async () => {
    http.fetch.mockImplementation(async () => {
      throw new Error("connection refused");
    });
    await expect(fetchRemotePool(settings)).rejects.toThrow(
      "connection refused",
    );
  });

  it("没填密钥 → 抛错且不发请求", async () => {
    await expect(
      fetchRemotePool({ ...settings, pushKey: "" }),
    ).rejects.toThrow();
    expect(http.fetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------- T3

describe("T3 往返:pushRows → fetchRemotePool", () => {
  it("拉回来的 URI 包含推上去的那组(外加时间戳节点),全部启用", async () => {
    const input = rows([
      { proto: "vless", n: 3 },
      { proto: "trojan", n: 2 },
      { proto: "ss", n: 1 },
    ]);
    const report = await pushRows(settings, input);
    expect(report.ok).toBe(true);

    const pool = await fetchRemotePool(settings);
    const got = pool.nodes.map((n) => n.uri);
    for (const r of input) expect(got).toContain(r.uri);
    expect(got).toHaveLength(input.length + 1);
    expect(got.filter((u) => u.startsWith(STAMP_PREFIX))).toHaveLength(1);
    expect(pool.nodes.every((n) => !n.disabled)).toBe(true);
    // 服务端 count 只排除停用行,时间戳节点也算一条
    expect(pool.count).toBe(input.length + 1);
    expect(pool.updatedAt).toBeGreaterThan(0);
  });

  it("第二次推送整批覆盖第一次", async () => {
    const first = rows([{ proto: "vless", n: 4 }]);
    const second = rows([{ proto: "trojan", n: 4 }]);
    await pushRows(settings, first);
    await pushRows(settings, second);
    const got = (await fetchRemotePool(settings)).nodes.map((n) => n.uri);
    for (const r of second) expect(got).toContain(r.uri);
    for (const r of first) expect(got).not.toContain(r.uri);
  });
});

// ---------------------------------------------------------------- T4

describe("T4 getServiceState / setServiceState → /switch", () => {
  const SWITCH_URL = "https://deno.example/switch";

  it("switchUrlOf(pushUrl) 是同源的 /switch", () => {
    expect(switchUrlOf(PUSH_URL)).toBe(SWITCH_URL);
    expect(switchUrlOf(`${PUSH_URL}?v=1`)).toBe(SWITCH_URL);
  });

  it("getServiceState:GET switchUrlOf(pushUrl),带 Bearer,不带正文", async () => {
    server.service = { up: false, changedAt: 77 };
    expect(await getServiceState(settings)).toEqual({
      up: false,
      changedAt: 77,
    });
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0];
    expect(req.url).toBe(switchUrlOf(PUSH_URL));
    expect(req.method).toBe("GET");
    expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(req.body).toBeUndefined();
  });

  it.each([false, true])(
    'setServiceState(%s):POST JSON {"up": 布尔}',
    async (up) => {
      const state = await setServiceState(settings, up);
      expect(state.up).toBe(up);
      expect(state.changedAt).toBeGreaterThan(0);
      const req = server.requests[0];
      expect(req.url).toBe(switchUrlOf(PUSH_URL));
      expect(req.method).toBe("POST");
      expect(req.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(req.headers.get("content-type")).toBe("application/json");
      expect(JSON.parse(req.body!)).toEqual({ up });
      // 服务端状态真的变了,再读回来一致
      expect(await getServiceState(settings)).toEqual(state);
    },
  );

  it.each([401, 500])("非 2xx(%i)→ 两个函数都抛错带状态码", async (status) => {
    http.fetch.mockImplementation(async () => new Response("nope", { status }));
    await expect(getServiceState(settings)).rejects.toThrow(`HTTP ${status}`);
    await expect(setServiceState(settings, true)).rejects.toThrow(
      `HTTP ${status}`,
    );
  });

  it("没填密钥或地址不合法 → 抛错且不发请求", async () => {
    await expect(
      getServiceState({ ...settings, pushKey: "" }),
    ).rejects.toThrow();
    await expect(
      setServiceState({ ...settings, pushUrl: "not a url" }, true),
    ).rejects.toThrow();
    expect(http.fetch).not.toHaveBeenCalled();
  });
});
