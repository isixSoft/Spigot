//! 探针内核:**另起一个临时 mihomo 进程**专门测免费池节点,不碰用户正在用的内核。
//!
//! 契约见 `docs/FREE_VERIFY.md`「探针命令」一节。移植自 owner 09-09 未合并的
//! `feat/free-pool-verify` 04d24e4(`probe_start/probe_stop/probe_running`),改成一个命令做完一整轮:
//! 起进程 → 等 controller 应答 → 逐个 `/proxies/{name}/delay` → 杀进程、删临时目录。
//!
//! ## 为什么要独立进程
//!
//! 往主内核注入节点要重载配置(现有连接会断)、节点会被塞进策略组、测到一半崩了还得有人清配置。
//! 独立进程把这些全免了:**主内核的启动参数、配置文件、工作目录一个字节都不动**。
//!
//! ## 探针是"聋哑"的
//!
//! 配置里 `mixed-port: 0`(不监听代理端口)、没有 tun / dns / external-ui、不设系统代理。
//! 对外唯一的口子是本机回环上的 external-controller,带 32 位随机 secret。
//! 工作目录 `$APPDATA/<app>/probe`,跟主内核分开,每轮开始前和结束后整个删掉。
//!
//! ## 端口
//!
//! 绑 `127.0.0.1:0` 让系统分配空闲端口,记下再释放。中间有一小段竞态窗口,撞上了就是探针
//! 起不来、返回 `PROBE_NOT_READY`,重来一次即可 —— 比写死端口安全。

use super::{CmdResult, CommandFailure};
use crate::utils::dirs;
use futures::StreamExt as _;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use spigot_logging::{Type, logging};
use std::collections::HashSet;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri_plugin_shell::ShellExt as _;
use tauri_plugin_shell::process::{CommandChild, CommandEvent};

/// 一轮最多测多少个节点。免费池服务端上限 5000(见 docs/FREE_POOL.md)。
pub const PROBE_MAX_PROXIES: usize = 5000;
/// 默认测速地址,与前端 `delay.ts` 的默认值一致。
pub const PROBE_DEFAULT_TEST_URL: &str = "http://cp.cloudflare.com/generate_204";
pub const PROBE_DEFAULT_TIMEOUT_MS: u32 = 5000;
pub const PROBE_MIN_TIMEOUT_MS: u32 = 1000;
pub const PROBE_MAX_TIMEOUT_MS: u32 = 30000;
pub const PROBE_DEFAULT_CONCURRENCY: usize = 8;
pub const PROBE_MAX_CONCURRENCY: usize = 32;
/// 等 controller 应答的上限。
const PROBE_READY_TIMEOUT: Duration = Duration::from_secs(15);
const PROBE_READY_POLL: Duration = Duration::from_millis(150);
/// 起不来时错误里带上探针最后几行输出。
const PROBE_LOG_TAIL: usize = 20;

/// 错误码(`CommandFailure.code`),前端据此翻译。
pub mod codes {
    pub const BUSY: &str = "PROBE_BUSY";
    pub const INVALID_INPUT: &str = "PROBE_INVALID_INPUT";
    pub const SETUP_FAILED: &str = "PROBE_SETUP_FAILED";
    pub const SPAWN_FAILED: &str = "PROBE_SPAWN_FAILED";
    pub const NOT_READY: &str = "PROBE_NOT_READY";
    pub const CANCELLED: &str = "PROBE_CANCELLED";
}

// ---------------------------------------------------------------- 入参 / 返回值

/// `probe_verify_proxies` 的可选参数(前端传 camelCase)。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeOptionsInput {
    pub test_url: Option<String>,
    pub timeout_ms: Option<u32>,
    pub concurrency: Option<u32>,
}

/// 规整后的参数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeOptions {
    pub test_url: String,
    pub timeout_ms: u32,
    pub concurrency: usize,
}

/// 一个节点的测试结果。`name` 是入参里的节点名(免费池实测时是 `chk-<uriHash 前 12 位>`)。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProbeDelayResult {
    pub name: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub err: Option<String>,
}

// ---------------------------------------------------------------- 纯函数(有单测)

/// 参数取默认值并夹到允许范围;测速地址必须是 http(s)。
pub fn normalize_options(input: Option<ProbeOptionsInput>) -> Result<ProbeOptions, String> {
    let input = input.unwrap_or_default();
    let test_url = match input.test_url.as_deref().map(str::trim) {
        None | Some("") => PROBE_DEFAULT_TEST_URL.to_owned(),
        Some(u) => {
            let parsed = reqwest::Url::parse(u).map_err(|e| format!("testUrl 不是合法 URL: {e}"))?;
            if !matches!(parsed.scheme(), "http" | "https") {
                return Err(format!("testUrl 只能是 http/https,收到 {}", parsed.scheme()));
            }
            u.to_owned()
        }
    };
    let timeout_ms = input
        .timeout_ms
        .unwrap_or(PROBE_DEFAULT_TIMEOUT_MS)
        .clamp(PROBE_MIN_TIMEOUT_MS, PROBE_MAX_TIMEOUT_MS);
    let concurrency = input
        .concurrency
        .map_or(PROBE_DEFAULT_CONCURRENCY, |c| c as usize)
        .clamp(1, PROBE_MAX_CONCURRENCY);
    Ok(ProbeOptions {
        test_url,
        timeout_ms,
        concurrency,
    })
}

/// 校验待测节点:1..=PROBE_MAX_PROXIES 个对象,每个有非空字符串 `name`、字符串 `type`,名字不重复
/// (mihomo 遇到重名会拒绝加载整份配置)。返回节点名列表,顺序与入参一致。
pub fn validate_proxies(proxies: &[serde_json::Value]) -> Result<Vec<String>, String> {
    if proxies.is_empty() {
        return Err("proxies 为空".into());
    }
    if proxies.len() > PROBE_MAX_PROXIES {
        return Err(format!("proxies 超过上限 {PROBE_MAX_PROXIES}: {}", proxies.len()));
    }
    let mut seen = HashSet::with_capacity(proxies.len());
    let mut names = Vec::with_capacity(proxies.len());
    for (i, p) in proxies.iter().enumerate() {
        let obj = p.as_object().ok_or_else(|| format!("proxies[{i}] 不是对象"))?;
        let name = obj
            .get("name")
            .and_then(serde_json::Value::as_str)
            .filter(|n| !n.trim().is_empty())
            .ok_or_else(|| format!("proxies[{i}] 缺少 name"))?;
        if obj.get("type").and_then(serde_json::Value::as_str).is_none() {
            return Err(format!("proxies[{i}] 缺少 type"));
        }
        if !seen.insert(name) {
            return Err(format!("proxies[{i}] 节点名重复: {name}"));
        }
        names.push(name.to_owned());
    }
    Ok(names)
}

/// 生成探针的最小配置(YAML)。**刻意不写 tun / dns / external-ui / 任何代理监听端口**,
/// 也不让它往工作目录写选择缓存。
pub fn build_probe_config(port: u16, secret: &str, proxies: &[serde_json::Value]) -> Result<String, String> {
    let config = serde_json::json!({
        "mixed-port": 0,
        "allow-lan": false,
        "mode": "rule",
        "log-level": "warning",
        "ipv6": false,
        "geo-auto-update": false,
        "external-controller": format!("127.0.0.1:{port}"),
        "secret": secret,
        "profile": { "store-selected": false, "store-fake-ip": false },
        "proxies": proxies,
        "proxy-groups": [],
        "rules": ["MATCH,DIRECT"],
    });
    serde_yaml_ng::to_string(&config).map_err(|e| format!("生成探针配置失败: {e}"))
}

/// 让系统在本机回环上分配一个空闲 TCP 端口。
pub fn pick_free_port() -> std::io::Result<u16> {
    let listener = TcpListener::bind("127.0.0.1:0")?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// 解析 mihomo `GET /proxies/{name}/delay` 的响应。
///
/// - 200 `{"delay": N}` 且 N > 0 → 通
/// - 408 → `timeout`;503 → `unreachable`(mihomo 的 "An error occurred in the delay test")
/// - 404 → `not_found`(探针配置里没这个节点,不该发生)
/// - 其它 → `http_<status>`;200 但读不出 delay → `bad_response`
pub fn parse_delay_response(name: &str, status: u16, body: &str) -> ProbeDelayResult {
    let fail = |err: String| ProbeDelayResult {
        name: name.to_owned(),
        ok: false,
        latency_ms: None,
        err: Some(err),
    };
    match status {
        200 => {
            let delay = serde_json::from_str::<serde_json::Value>(body)
                .ok()
                .and_then(|v| v.get("delay").and_then(serde_json::Value::as_u64));
            match delay.and_then(|d| u32::try_from(d).ok()) {
                Some(d) if d > 0 => ProbeDelayResult {
                    name: name.to_owned(),
                    ok: true,
                    latency_ms: Some(d),
                    err: None,
                },
                // mihomo 偶尔对失败也回 200 + delay 0
                Some(_) => fail("unreachable".into()),
                None => fail("bad_response".into()),
            }
        }
        408 => fail("timeout".into()),
        503 => fail("unreachable".into()),
        404 => fail("not_found".into()),
        s => fail(format!("http_{s}")),
    }
}

/// `/proxies/{name}/delay?url=..&timeout=..` 的完整地址;节点名按路径段编码。
pub fn delay_url(port: u16, name: &str, opts: &ProbeOptions) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(&format!("http://127.0.0.1:{port}/proxies")).map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|()| "controller 地址不能拼路径".to_owned())?
        .push(name)
        .push("delay");
    url.query_pairs_mut()
        .append_pair("url", &opts.test_url)
        .append_pair("timeout", &opts.timeout_ms.to_string());
    Ok(url)
}

// ---------------------------------------------------------------- 进程管理

/// 正在跑的探针。同一时刻只允许一轮。
struct ProbeSession {
    child: CommandChild,
    dir: PathBuf,
}

static RUNNING: AtomicBool = AtomicBool::new(false);
static CANCELLED: AtomicBool = AtomicBool::new(false);
static SESSION: Mutex<Option<ProbeSession>> = Mutex::new(None);

/// 杀进程、删目录。幂等;任何一步失败只记日志(下次开跑前会再删一次目录)。
fn cleanup_session() {
    let session = SESSION.lock().take();
    if let Some(ProbeSession { child, dir }) = session {
        let pid = child.pid();
        match child.kill() {
            Ok(()) => logging!(info, Type::Core, "探针内核已停止 (pid {})", pid),
            Err(e) => logging!(warn, Type::Core, "停探针内核时出错(可能已经退了): {e}"),
        }
        remove_dir_best_effort(&dir);
    }
}

fn remove_dir_best_effort(dir: &Path) {
    if dir.exists()
        && let Err(e) = std::fs::remove_dir_all(dir)
    {
        logging!(warn, Type::Core, "删不掉探针临时目录 {}: {e}", dir.display());
    }
}

/// 持有它 = 持有"本轮探针"。drop 时(正常返回、出错、前端取消导致 future 被丢弃)都会清理。
struct RunGuard;

impl RunGuard {
    fn acquire() -> Option<Self> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()
            .map(|_| {
                CANCELLED.store(false, Ordering::Release);
                Self
            })
    }
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        cleanup_session();
        RUNNING.store(false, Ordering::Release);
    }
}

fn probe_dir() -> anyhow::Result<PathBuf> {
    Ok(dirs::app_home_dir()?.join("probe"))
}

fn write_config(path: &Path, content: &str) -> std::io::Result<()> {
    use std::io::Write as _;
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        // 配置里有 controller secret
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(content.as_bytes())
}

/// 探针进程的输出尾巴和是否已退出。
#[derive(Default)]
struct ProbeOutput {
    tail: Mutex<Vec<String>>,
    terminated: AtomicBool,
}

impl ProbeOutput {
    fn tail_text(&self) -> String {
        self.tail.lock().join("\n")
    }
}

fn spawn_probe(core: &str, dir: &Path, cfg: &Path) -> CmdResult<Arc<ProbeOutput>> {
    let app = crate::core::handle::Handle::app_handle();
    let dir_str = dir
        .to_str()
        .ok_or_else(|| CommandFailure::coded(codes::SETUP_FAILED, "探针目录不是合法 UTF-8"))?;
    let cfg_str = cfg
        .to_str()
        .ok_or_else(|| CommandFailure::coded(codes::SETUP_FAILED, "探针配置路径不是合法 UTF-8"))?;
    let command = app
        .shell()
        .sidecar(core)
        .map_err(|e| CommandFailure::coded(codes::SPAWN_FAILED, format_args!("找不到内核 {core:?}: {e:#}")))?
        .args(["-d", dir_str, "-f", cfg_str]);
    let (mut rx, child) = command
        .spawn()
        .map_err(|e| CommandFailure::coded(codes::SPAWN_FAILED, format_args!("探针内核起不来: {e:#}")))?;
    logging!(info, Type::Core, "探针内核已启动 (pid {})", child.pid());
    *SESSION.lock() = Some(ProbeSession {
        child,
        dir: dir.to_path_buf(),
    });

    let output = Arc::new(ProbeOutput::default());
    let sink = Arc::clone(&output);
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) | CommandEvent::Stderr(line) => {
                    let mut tail = sink.tail.lock();
                    tail.push(String::from_utf8_lossy(&line).trim_end().to_owned());
                    if tail.len() > PROBE_LOG_TAIL {
                        tail.remove(0);
                    }
                }
                CommandEvent::Terminated(term) => {
                    sink.tail
                        .lock()
                        .push(format!("探针进程退出: code={:?} signal={:?}", term.code, term.signal));
                    sink.terminated.store(true, Ordering::Release);
                    break;
                }
                _ => {}
            }
        }
    });
    Ok(output)
}

async fn wait_ready(client: &reqwest::Client, port: u16, secret: &str, output: &ProbeOutput) -> CmdResult<()> {
    let url = format!("http://127.0.0.1:{port}/version");
    let deadline = tokio::time::Instant::now() + PROBE_READY_TIMEOUT;
    loop {
        if output.terminated.load(Ordering::Acquire) {
            return Err(CommandFailure::coded(
                codes::NOT_READY,
                format_args!("探针内核启动后立即退出:\n{}", output.tail_text()),
            ));
        }
        if CANCELLED.load(Ordering::Acquire) {
            return Err(CommandFailure::coded(codes::CANCELLED, "探针已被取消"));
        }
        if let Ok(r) = client.get(&url).bearer_auth(secret).send().await
            && r.status().is_success()
        {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(CommandFailure::coded(
                codes::NOT_READY,
                format_args!(
                    "探针 controller {}s 内没有应答(端口可能被抢):\n{}",
                    PROBE_READY_TIMEOUT.as_secs(),
                    output.tail_text()
                ),
            ));
        }
        tokio::time::sleep(PROBE_READY_POLL).await;
    }
}

async fn test_one(
    client: &reqwest::Client,
    port: u16,
    secret: &str,
    name: String,
    opts: &ProbeOptions,
) -> ProbeDelayResult {
    let url = match delay_url(port, &name, opts) {
        Ok(u) => u,
        Err(e) => return parse_delay_failure(name, e),
    };
    // 比 mihomo 自己的 timeout 多给 3 秒,让它先回 408
    let budget = Duration::from_millis(u64::from(opts.timeout_ms) + 3000);
    match client.get(url).bearer_auth(secret).timeout(budget).send().await {
        Ok(r) => {
            let status = r.status().as_u16();
            let body = r.text().await.unwrap_or_default();
            parse_delay_response(&name, status, &body)
        }
        Err(e) => parse_delay_failure(name, format!("probe_request_failed: {e}")),
    }
}

const fn parse_delay_failure(name: String, err: String) -> ProbeDelayResult {
    ProbeDelayResult {
        name,
        ok: false,
        latency_ms: None,
        err: Some(err),
    }
}

// ---------------------------------------------------------------- 命令

/// 用临时探针内核测一批节点的延迟,测完清理进程和临时目录。
///
/// - `proxies`:mihomo proxy 对象数组(前端 `parsePoolRows` 产出的 `candidate.proxy`),名字必须唯一。
/// - `options`:`{ testUrl?, timeoutMs?, concurrency? }`,缺省 `http://cp.cloudflare.com/generate_204` / 5000 / 8。
///
/// 返回与入参同序的结果数组。同一时刻只允许一轮,第二轮直接返回 `PROBE_BUSY`。
#[tauri::command]
pub async fn probe_verify_proxies(
    proxies: Vec<serde_json::Value>,
    options: Option<ProbeOptionsInput>,
) -> CmdResult<Vec<ProbeDelayResult>> {
    let names = validate_proxies(&proxies).map_err(|e| CommandFailure::coded(codes::INVALID_INPUT, e))?;
    let opts = normalize_options(options).map_err(|e| CommandFailure::coded(codes::INVALID_INPUT, e))?;
    let _guard = RunGuard::acquire().ok_or_else(|| CommandFailure::coded(codes::BUSY, "已有一轮探针在跑"))?;

    let setup = |e: &dyn std::fmt::Display| CommandFailure::coded(codes::SETUP_FAILED, e);
    let port = pick_free_port().map_err(|e| setup(&format_args!("找不到空闲端口: {e}")))?;
    let secret = nanoid::nanoid!(32);
    let config = build_probe_config(port, &secret, &proxies).map_err(|e| setup(&e))?;
    drop(proxies);

    let dir = probe_dir().map_err(|e| setup(&format_args!("{e:#}")))?;
    // 上一轮如果没删干净(比如 Windows 上进程还没退就删目录),这里再删一次
    remove_dir_best_effort(&dir);
    std::fs::create_dir_all(&dir).map_err(|e| setup(&format_args!("建不了探针目录 {}: {e}", dir.display())))?;
    let cfg_path = dir.join("probe.yaml");
    write_config(&cfg_path, &config).map_err(|e| setup(&format_args!("写不了探针配置: {e}")))?;

    // 和主内核用同一个 sidecar(用户选的 verge-mihomo / alpha),但参数、配置、目录全是探针自己的;
    // 只读 verge 配置,不改它
    let core = crate::config::Config::verge().await.latest_arc().get_valid_clash_core();
    let output = spawn_probe(&core, &dir, &cfg_path)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .build()
        .map_err(|e| setup(&format_args!("{e}")))?;
    wait_ready(&client, port, &secret, &output).await?;
    logging!(
        info,
        Type::Core,
        "探针 controller 就绪 (port {}),开始测 {} 个节点",
        port,
        names.len()
    );

    let results: Vec<ProbeDelayResult> = futures::stream::iter(names)
        .map(|name| test_one(&client, port, &secret, name, &opts))
        .buffered(opts.concurrency)
        .collect()
        .await;

    if CANCELLED.load(Ordering::Acquire) {
        // 被取消时后面的请求都会失败,结果不能当"测了,不通"上报
        return Err(CommandFailure::coded(codes::CANCELLED, "探针已被取消"));
    }
    Ok(results)
}

/// 取消正在跑的探针。**幂等**:没在跑也返回 Ok(前端在 finally 里调,不能把真正的错误盖掉)。
/// 正在跑的 `probe_verify_proxies` 会返回 `PROBE_CANCELLED`。
#[tauri::command]
pub fn probe_stop() {
    if RUNNING.load(Ordering::Acquire) {
        CANCELLED.store(true, Ordering::Release);
        cleanup_session();
    }
}

/// 探针是否在跑。
#[tauri::command]
pub fn probe_running() -> bool {
    RUNNING.load(Ordering::Acquire)
}

/// 应用退出时兜底:探针是我们自己 spawn 的子进程,不归主内核的 session cleanup 管,
/// 不收掉会留下一个占端口、连着网、用户看不见的孤儿 mihomo。幂等。
pub fn kill_probe_on_exit() {
    CANCELLED.store(true, Ordering::Release);
    cleanup_session();
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn opts() -> ProbeOptions {
        normalize_options(None).unwrap_or_else(|e| unreachable!("{e}"))
    }

    #[test]
    fn options_default_and_clamp() {
        assert_eq!(
            opts(),
            ProbeOptions {
                test_url: PROBE_DEFAULT_TEST_URL.into(),
                timeout_ms: PROBE_DEFAULT_TIMEOUT_MS,
                concurrency: PROBE_DEFAULT_CONCURRENCY,
            }
        );
        let o = normalize_options(Some(ProbeOptionsInput {
            test_url: Some("  ".into()),
            timeout_ms: Some(10),
            concurrency: Some(1000),
        }));
        assert_eq!(
            o,
            Ok(ProbeOptions {
                test_url: PROBE_DEFAULT_TEST_URL.into(),
                timeout_ms: PROBE_MIN_TIMEOUT_MS,
                concurrency: PROBE_MAX_CONCURRENCY,
            })
        );
        let o = normalize_options(Some(ProbeOptionsInput {
            test_url: Some("https://example.com/204".into()),
            timeout_ms: Some(999_999),
            concurrency: Some(0),
        }));
        assert_eq!(
            o.as_ref().map(|o| (o.timeout_ms, o.concurrency)),
            Ok((PROBE_MAX_TIMEOUT_MS, 1))
        );
    }

    #[test]
    fn options_reject_non_http_url() {
        for bad in ["ftp://example.com/", "not a url", "file:///etc/passwd"] {
            let r = normalize_options(Some(ProbeOptionsInput {
                test_url: Some(bad.into()),
                ..Default::default()
            }));
            assert!(r.is_err(), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn options_deserialize_camel_case() {
        let v: ProbeOptionsInput =
            serde_json::from_value(json!({"testUrl": "http://a/", "timeoutMs": 3000, "concurrency": 4}))
                .unwrap_or_default();
        assert_eq!(v.test_url.as_deref(), Some("http://a/"));
        assert_eq!(v.timeout_ms, Some(3000));
        assert_eq!(v.concurrency, Some(4));
    }

    #[test]
    fn validate_accepts_unique_named_proxies() {
        let p = vec![
            json!({"name": "chk-aaaaaaaaaaaa", "type": "ss", "server": "1.1.1.1", "port": 1}),
            json!({"name": "chk-bbbbbbbbbbbb", "type": "vless"}),
        ];
        assert_eq!(
            validate_proxies(&p),
            Ok(vec!["chk-aaaaaaaaaaaa".to_owned(), "chk-bbbbbbbbbbbb".to_owned()])
        );
    }

    #[test]
    fn validate_rejects_bad_input() {
        assert!(validate_proxies(&[]).is_err());
        assert!(validate_proxies(&[json!("x")]).is_err());
        assert!(validate_proxies(&[json!({"type": "ss"})]).is_err());
        assert!(validate_proxies(&[json!({"name": " ", "type": "ss"})]).is_err());
        assert!(validate_proxies(&[json!({"name": "a"})]).is_err());
        let dup = validate_proxies(&[json!({"name": "a", "type": "ss"}), json!({"name": "a", "type": "ss"})]);
        assert!(dup.is_err_and(|e| e.contains("重复")));
        let many = vec![json!({"name": "a", "type": "ss"}); PROBE_MAX_PROXIES + 1];
        assert!(validate_proxies(&many).is_err_and(|e| e.contains("上限")));
    }

    #[test]
    fn config_is_isolated_and_loads_proxies() {
        let proxies = vec![
            json!({"name": "chk-aaaaaaaaaaaa", "type": "ss", "server": "1.2.3.4", "port": 8388,
            "cipher": "aes-128-gcm", "password": "p:w\"x"}),
        ];
        let yaml = build_probe_config(43210, "s3cret", &proxies).unwrap_or_default();
        let v: serde_yaml_ng::Value = serde_yaml_ng::from_str(&yaml).unwrap_or_default();
        assert_eq!(v["mixed-port"].as_u64(), Some(0));
        assert_eq!(v["allow-lan"].as_bool(), Some(false));
        assert_eq!(v["external-controller"].as_str(), Some("127.0.0.1:43210"));
        assert_eq!(v["secret"].as_str(), Some("s3cret"));
        assert_eq!(v["profile"]["store-selected"].as_bool(), Some(false));
        assert_eq!(v["rules"][0].as_str(), Some("MATCH,DIRECT"));
        assert_eq!(v["proxies"][0]["name"].as_str(), Some("chk-aaaaaaaaaaaa"));
        assert_eq!(v["proxies"][0]["password"].as_str(), Some("p:w\"x"));
        assert_eq!(v["proxies"][0]["port"].as_u64(), Some(8388));
        // 不能有任何会和主内核抢资源的监听或接管
        for key in [
            "tun",
            "dns",
            "port",
            "socks-port",
            "redir-port",
            "tproxy-port",
            "external-ui",
            "external-controller-unix",
            "external-controller-pipe",
        ] {
            assert!(v.get(key).is_none(), "探针配置不该有 {key}");
        }
    }

    #[test]
    fn free_port_is_nonzero_and_bindable() {
        let port = pick_free_port().unwrap_or(0);
        assert_ne!(port, 0);
        assert!(TcpListener::bind(("127.0.0.1", port)).is_ok());
    }

    #[test]
    fn delay_response_parsing() {
        assert_eq!(
            parse_delay_response("a", 200, r#"{"delay":240}"#),
            ProbeDelayResult {
                name: "a".into(),
                ok: true,
                latency_ms: Some(240),
                err: None
            }
        );
        let err = |status, body| parse_delay_response("a", status, body).err;
        assert_eq!(err(200, r#"{"delay":0}"#).as_deref(), Some("unreachable"));
        assert_eq!(err(200, "oops").as_deref(), Some("bad_response"));
        assert_eq!(err(408, r#"{"message":"Timeout"}"#).as_deref(), Some("timeout"));
        assert_eq!(
            err(503, r#"{"message":"An error occurred in the delay test"}"#).as_deref(),
            Some("unreachable")
        );
        assert_eq!(err(404, "").as_deref(), Some("not_found"));
        assert_eq!(err(401, "").as_deref(), Some("http_401"));
    }

    #[test]
    fn result_serializes_to_frontend_contract() {
        let ok = parse_delay_response("chk-aaaaaaaaaaaa", 200, r#"{"delay":12}"#);
        assert_eq!(
            serde_json::to_value(ok).unwrap_or_default(),
            json!({"name": "chk-aaaaaaaaaaaa", "ok": true, "latencyMs": 12})
        );
        let bad = parse_delay_response("x", 408, "");
        assert_eq!(
            serde_json::to_value(bad).unwrap_or_default(),
            json!({"name": "x", "ok": false, "err": "timeout"})
        );
    }

    #[test]
    fn delay_url_encodes_name_and_query() {
        let o = ProbeOptions {
            test_url: "http://cp.cloudflare.com/generate_204?a=1&b=2".into(),
            timeout_ms: 3000,
            concurrency: 1,
        };
        let u = delay_url(9090, "a b/c", &o).map(|u| u.to_string()).unwrap_or_default();
        assert!(u.starts_with("http://127.0.0.1:9090/proxies/a%20b%2Fc/delay?"), "{u}");
        assert!(
            u.contains("url=http%3A%2F%2Fcp.cloudflare.com%2Fgenerate_204%3Fa%3D1%26b%3D2"),
            "{u}"
        );
        assert!(u.ends_with("&timeout=3000"), "{u}");
    }

    #[test]
    fn stop_and_running_are_idempotent_when_idle() {
        probe_stop();
        probe_stop();
        assert!(!probe_running());
    }
}
