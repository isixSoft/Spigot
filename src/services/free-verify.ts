/**
 * free-verify.ts —— 免费池实测的纯逻辑:分享链接反解析、uriHash、结果上报。
 *
 * 规格见 docs/FREE_VERIFY.md。探针内核是 Rust 命令(src-tauri/src/cmd/probe.rs,#56),
 * 这里只有 invoke 的类型封装;一轮的流程在 free-verify-round.ts(#57)。
 * 对应 nodes-sub:
 *   POST /free/verify   routes/free.ts handleFreeVerify
 *   uriHash             free/store.ts hashUri(SHA-256 十六进制,原始字符串,不规范化)
 *
 * 移植自 owner 09-09 未合并的 feat/free-pool-verify(377d017、d9f9622),
 * 请求改走 deno-push.ts 的 authedFetch(B-2),错误改成结构化的 FreeVerifyError。
 */

import { invoke } from "@tauri-apps/api/core";

import {
  authedFetch,
  type ClashProxy,
  type DenoPushSettings,
  InsecureEndpointError,
} from "./deno-push";
import { type FreePoolRow, serverUrlOf } from "./free-pool";

// ---------------------------------------------------------------- uriHash

/**
 * 与 nodes-sub free/store.ts 的 hashUri 一致:hex(SHA-256(UTF-8(uri)))。
 * 对原始字符串算,不 trim、不折叠大小写。
 */
export async function uriHashOf(uri: string): Promise<string> {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(uri),
  );
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** 服务端接受的 uriHash 形状(handleFreeVerify 的校验)。 */
export function isUriHash(s: string): boolean {
  return /^[0-9a-f]{64}$/.test(s);
}

// ---------------------------------------------------------------- 测试用节点名

/**
 * 测试期间给节点用的名字:chk-<uriHash 前 12 位>。
 * 抓来的名字什么字符都有,还可能跟用户节点重名(mihomo 遇到重名拒绝加载整份配置)。
 */
export function checkName(uriHash: string): string {
  return `chk-${uriHash.slice(0, 12)}`;
}

/** 从测试名字认出 uriHash 前缀;不是 checkName 生成的返回 null。 */
export function hashOfCheckName(name: string): string | null {
  const m = /^chk-([0-9a-f]{12})$/.exec(name);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------- 分享链接 → mihomo 节点

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** base64 解码,兼容 URL-safe 和缺省 padding,按 UTF-8 解。解不开返回空串。 */
export function b64decode(s: string): string {
  const t = (s ?? "").trim().replace(/-/g, "+").replace(/_/g, "/");
  if (!t || !/^[A-Za-z0-9+/]*=*$/.test(t)) return "";
  const padded = t + "=".repeat((4 - (t.length % 4)) % 4);
  try {
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return "";
  }
}

/** 传输层参数(ws / grpc),vless 和 trojan 共用同一套写法(与 toShareUri 对应)。 */
function applyTransport(p: ClashProxy, sp: URLSearchParams, net: string): void {
  if (net === "ws") {
    const path = sp.get("path");
    const host = sp.get("host");
    p["ws-opts"] = {
      ...(path ? { path } : {}),
      ...(host ? { headers: { Host: host } } : {}),
    };
  } else if (net === "grpc") {
    const svc = sp.get("serviceName");
    if (svc) p["grpc-opts"] = { "grpc-service-name": svc };
  }
}

/**
 * 分享链接 → mihomo proxy 对象,转不了返回 null。
 *
 * deno-push.ts `toShareUri` 的逆运算,字段映射一一对应。name 取 fragment,
 * 实测时由 parsePoolRows 覆盖成 checkName()。
 */
export function parseShareUri(uri: string): ClashProxy | null {
  const s = (uri ?? "").trim();
  if (!s) return null;
  if (/^vmess:\/\//i.test(s)) return parseVmess(s);

  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  const proto = u.protocol.replace(":", "").toLowerCase();
  if (proto === "ss") return parseSs(u);

  const server = u.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = Number(u.port);
  if (!server || !validPort(port)) return null;

  const name = safeDecode(u.hash.slice(1)) || `${server}:${port}`;
  const sp = u.searchParams;
  const sni = sp.get("sni") || sp.get("peer") || undefined;
  const secret = safeDecode(u.username);

  if (proto === "vless") {
    if (!secret) return null;
    const net = sp.get("type") || "tcp";
    const security = sp.get("security") || "none";
    const fp = sp.get("fp");
    const flow = sp.get("flow");
    const p: ClashProxy = {
      name,
      type: "vless",
      server,
      port,
      uuid: secret,
      network: net,
      udp: true,
      ...(security !== "none" ? { tls: true } : {}),
      ...(sni ? { servername: sni } : {}),
      ...(fp ? { "client-fingerprint": fp } : {}),
      ...(flow ? { flow } : {}),
    };
    if (security === "reality") {
      const pbk = sp.get("pbk");
      // reality 缺公钥必然连不上:当成解析不了,别记成"测了,不通"
      if (!pbk) return null;
      const sid = sp.get("sid");
      p["reality-opts"] = {
        "public-key": pbk,
        ...(sid ? { "short-id": sid } : {}),
      };
    }
    applyTransport(p, sp, net);
    return p;
  }

  if (proto === "trojan") {
    if (!secret) return null;
    const net = sp.get("type") || "tcp";
    const p: ClashProxy = {
      name,
      type: "trojan",
      server,
      port,
      password: secret,
      udp: true,
      ...(sni ? { sni } : {}),
      ...(sp.get("allowInsecure") === "1" ? { "skip-cert-verify": true } : {}),
      ...(net !== "tcp" ? { network: net } : {}),
    };
    applyTransport(p, sp, net);
    return p;
  }

  if (proto === "anytls") {
    if (!secret) return null;
    return {
      name,
      type: "anytls",
      server,
      port,
      password: secret,
      udp: true,
      ...(sni ? { sni } : {}),
      ...(sp.get("insecure") === "1" ? { "skip-cert-verify": true } : {}),
    };
  }

  return null;
}

/**
 * ss:// 两种写法:
 *   ss://base64(method:password)@host:port#name   SIP002(toShareUri 产出的就是这种)
 *   ss://base64(method:password@host:port)#name   老写法,整段编码
 */
function parseSs(u: URL): ClashProxy | null {
  let method: string;
  let password: string;
  let server: string;
  let port: number;

  if (u.username && u.hostname) {
    const decoded = b64decode(safeDecode(u.username));
    const i = decoded.indexOf(":");
    if (i < 0) return null;
    method = decoded.slice(0, i);
    password = decoded.slice(i + 1);
    server = u.hostname.replace(/^\[(.*)\]$/, "$1");
    port = Number(u.port);
  } else {
    // 老写法:URL 解析出的 hostname 其实是 base64,不可信
    const raw = u.href.slice("ss://".length).split("#")[0].replace(/\/$/, "");
    const decoded = b64decode(safeDecode(raw));
    const at = decoded.lastIndexOf("@");
    if (at < 0) return null;
    const cred = decoded.slice(0, at);
    const addr = decoded.slice(at + 1);
    const ci = cred.indexOf(":");
    const ai = addr.lastIndexOf(":");
    if (ci < 0 || ai < 0) return null;
    method = cred.slice(0, ci);
    password = cred.slice(ci + 1);
    server = addr.slice(0, ai);
    port = Number(addr.slice(ai + 1));
  }

  if (!method || !password || !server || !validPort(port)) return null;
  const name = safeDecode(u.hash.slice(1)) || `${server}:${port}`;
  return {
    name,
    type: "ss",
    server,
    port,
    cipher: method,
    password,
    udp: true,
  };
}

function parseVmess(uri: string): ClashProxy | null {
  const decoded = b64decode(uri.slice("vmess://".length).split("#")[0]);
  if (!decoded) return null;
  let c: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(decoded);
    if (!v || typeof v !== "object") return null;
    c = v as Record<string, unknown>;
  } catch {
    return null;
  }
  const str = (k: string) => (c[k] == null ? "" : String(c[k]));
  const server = str("add");
  const port = Number(c.port);
  const uuid = str("id");
  if (!server || !uuid || !validPort(port)) return null;

  const net = str("net") || "tcp";
  const sni = str("sni");
  const p: ClashProxy = {
    name: str("ps") || `${server}:${port}`,
    type: "vmess",
    server,
    port,
    uuid,
    // alterId 缺省 0(AEAD);老链接里可能是字符串
    alterId: Number(c.aid ?? 0) || 0,
    cipher: str("scy") || "auto",
    udp: true,
    network: net,
    ...(str("tls") === "tls" ? { tls: true } : {}),
    ...(sni ? { servername: sni } : {}),
  };
  if (net === "ws") {
    const path = str("path");
    const host = str("host");
    p["ws-opts"] = {
      ...(path ? { path } : {}),
      ...(host ? { headers: { Host: host } } : {}),
    };
  } else if (net === "grpc" && str("path")) {
    p["grpc-opts"] = { "grpc-service-name": str("path") };
  }
  return p;
}

/** 一个待测节点:proxy.name 已改成 checkName(uriHash)。 */
export interface VerifyCandidate {
  uriHash: string;
  proxy: ClashProxy;
}

export interface ParsedPool {
  candidates: VerifyCandidate[];
  /** 解析不了(协议不支持或链接残缺)而跳过的条数,不上报。 */
  skipped: number;
}

/**
 * 拉下来的池子行 → 待测节点。用服务端给的 uriHash(与 uriHashOf(row.uri) 相等)。
 * uriHash 形状不对或链接解析不了的跳过并计数;同一 uriHash 只留第一条。
 */
export function parsePoolRows(
  rows: readonly Pick<FreePoolRow, "uriHash" | "uri">[],
): ParsedPool {
  const candidates: VerifyCandidate[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  for (const row of rows) {
    const proxy = isUriHash(row.uriHash) ? parseShareUri(row.uri) : null;
    if (!proxy) {
      skipped++;
      continue;
    }
    if (seen.has(row.uriHash)) continue;
    seen.add(row.uriHash);
    candidates.push({
      uriHash: row.uriHash,
      proxy: { ...proxy, name: checkName(row.uriHash) },
    });
  }
  return { candidates, skipped };
}

// ---------------------------------------------------------------- 上报 POST /free/verify

/** 一个节点的实测结果,就是 /free/verify results[] 的一项。 */
export interface VerifyResult {
  uriHash: string;
  ok: boolean;
  latencyMs?: number | null;
  err?: string;
}

/** 服务端一个请求最多收多少条(handleFreeVerify 的上限)。 */
export const VERIFY_BATCH_MAX = 10000;

/** /free/verify 成功响应。 */
export interface VerifyResponse {
  ok: true;
  round: number;
  received: number;
  saved: number;
  skipped: number;
  prunedRounds: number;
  keepRounds: number;
}

/** 一次上报(可能分多批)的汇总。服务端每个请求记一轮,所以 rounds 可能有多个。 */
export interface VerifySummary {
  batches: number;
  rounds: number[];
  received: number;
  saved: number;
  skipped: number;
}

export type FreeVerifyErrorKind =
  | "noConfig"
  | "insecure"
  | "network"
  | "unauthorized"
  | "badRequest"
  | "noStorage"
  | "notDeployed"
  | "http";

export class FreeVerifyError extends Error {
  readonly kind: FreeVerifyErrorKind;
  /** HTTP 状态 / 服务端 error 文字 / 底层异常,只用于展示详情。 */
  readonly detail: string;
  /** 出错的批次序号(从 0 起);没发请求就出错时为 0。 */
  readonly batch: number;
  /** 出错之前已经成功的批次汇总(那几轮服务端已经存了)。 */
  readonly completed: VerifySummary;

  constructor(
    kind: FreeVerifyErrorKind,
    message: string,
    detail: string,
    batch: number,
    completed: VerifySummary,
  ) {
    super(message);
    this.name = "FreeVerifyError";
    this.kind = kind;
    this.detail = detail;
    this.batch = batch;
    this.completed = completed;
  }
}

function emptySummary(): VerifySummary {
  return { batches: 0, rounds: [], received: 0, saved: 0, skipped: 0 };
}

/** 把结果切成每批最多 size 条。 */
export function chunkResults<T>(
  items: readonly T[],
  size = VERIFY_BATCH_MAX,
): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/** 服务端 400/503 的 {"error": "..."};不是 JSON 就返回原文前一段。 */
function errorTextOf(body: string): string {
  try {
    const v = JSON.parse(body) as { error?: unknown };
    if (typeof v?.error === "string") return v.error;
  } catch {
    // 落到下面
  }
  return body.slice(0, 160);
}

/**
 * 把一轮实测结果传回服务端。走 authedFetch;超过 VERIFY_BATCH_MAX 条顺序分批,
 * 某批失败即停止并抛 FreeVerifyError(带已成功批次的汇总)。results 为空不发请求。
 */
export async function postVerifyResults(
  settings: DenoPushSettings,
  results: readonly VerifyResult[],
): Promise<VerifySummary> {
  const summary = emptySummary();
  const url = serverUrlOf(settings.pushUrl, "/free/verify");
  if (!url || !settings.pushKey) {
    throw new FreeVerifyError(
      "noConfig",
      "还没配好推送地址和密钥(在设置页里填)",
      "",
      0,
      summary,
    );
  }
  if (results.length === 0) return summary;

  const batches = chunkResults(results);
  for (const [i, batch] of batches.entries()) {
    const fail = (kind: FreeVerifyErrorKind, message: string, detail = "") =>
      new FreeVerifyError(kind, message, detail, i, {
        ...summary,
        rounds: [...summary.rounds],
      });

    let r: Response;
    try {
      r = await authedFetch(url, settings.pushKey, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ results: batch }),
        connectTimeout: 30000,
      });
    } catch (e) {
      if (e instanceof InsecureEndpointError)
        throw fail("insecure", e.message, e.message);
      throw fail("network", `连不上服务器: ${String(e)}`, String(e));
    }

    const text = await r.text().catch(() => "");
    if (!r.ok) {
      const detail = `HTTP ${r.status}: ${errorTextOf(text)}`;
      if (r.status === 401)
        throw fail("unauthorized", "HTTP 401:推送密钥不对", "HTTP 401");
      if (r.status === 400) throw fail("badRequest", detail, errorTextOf(text));
      if (r.status === 503) throw fail("noStorage", detail, detail);
      if (r.status === 404) {
        throw fail(
          "notDeployed",
          "HTTP 404(服务端还没有 /free/verify)",
          "HTTP 404",
        );
      }
      throw fail("http", detail, detail);
    }

    let resp: VerifyResponse;
    try {
      resp = JSON.parse(text) as VerifyResponse;
    } catch {
      throw fail(
        "notDeployed",
        `返回的不是 JSON: ${text.slice(0, 80)}`,
        text.slice(0, 80),
      );
    }
    summary.batches++;
    summary.rounds.push(resp.round);
    summary.received += resp.received ?? batch.length;
    summary.saved += resp.saved ?? 0;
    summary.skipped += resp.skipped ?? 0;
  }
  return summary;
}

// ---------------------------------------------------------------- 探针命令(Rust,#56)

/** probe_verify_proxies 的可选参数;缺省值和范围见 docs/FREE_VERIFY.md「探针命令」。 */
export interface ProbeOptions {
  /** 测速地址,只接受 http/https。缺省 http://cp.cloudflare.com/generate_204。 */
  testUrl?: string;
  /** 单个节点超时,毫秒。缺省 5000,夹到 1000..30000。 */
  timeoutMs?: number;
  /** 同时测几个。缺省 8,夹到 1..32。 */
  concurrency?: number;
}

/** 探针对一个节点的结果。name 是入参里的节点名。 */
export interface ProbeDelayResult {
  name: string;
  ok: boolean;
  latencyMs?: number;
  /** timeout / unreachable / not_found / bad_response / http_<status> / probe_request_failed: ... */
  err?: string;
}

/** 探针命令失败时 reject 的 CommandFailure.code。 */
export type ProbeErrorCode =
  | "PROBE_INVALID_INPUT"
  | "PROBE_BUSY"
  | "PROBE_SETUP_FAILED"
  | "PROBE_SPAWN_FAILED"
  | "PROBE_NOT_READY"
  | "PROBE_CANCELLED";

/**
 * 用临时探针 mihomo 测一批节点(1..5000 个,名字唯一),测完 Rust 侧自己杀进程、删临时目录。
 * 不碰用户主内核。返回与入参同序。失败 reject `{ code: ProbeErrorCode, detail }`。
 */
export function probeVerifyProxies(
  proxies: readonly ClashProxy[],
  options?: ProbeOptions,
): Promise<ProbeDelayResult[]> {
  return invoke<ProbeDelayResult[]>("probe_verify_proxies", {
    proxies,
    options: options ?? null,
  });
}

/** 取消正在跑的探针。幂等,可放在 finally 里。 */
export function probeStop(): Promise<void> {
  return invoke<void>("probe_stop");
}

/** 探针是否在跑。 */
export function probeRunning(): Promise<boolean> {
  return invoke<boolean>("probe_running");
}

/**
 * parsePoolRows 产出的待测节点 → 探针 → VerifyResult[](可直接交给 postVerifyResults)。
 * 按节点名映射回 uriHash;探针没返回的节点不产出结果。空数组不调用命令。
 */
export async function verifyWithProbe(
  candidates: readonly VerifyCandidate[],
  options?: ProbeOptions,
): Promise<VerifyResult[]> {
  if (candidates.length === 0) return [];
  const byName = new Map(candidates.map((c) => [c.proxy.name, c.uriHash]));
  const raw = await probeVerifyProxies(
    candidates.map((c) => c.proxy),
    options,
  );
  const out: VerifyResult[] = [];
  for (const r of raw) {
    const uriHash = byName.get(r.name);
    if (!uriHash) continue;
    out.push(
      r.ok
        ? { uriHash, ok: true, latencyMs: r.latencyMs ?? null }
        : { uriHash, ok: false, err: r.err ?? "unknown" },
    );
  }
  return out;
}
