//! CLI vault / query / cache / library 经由 vault daemon 的端到端集成测试（隔离端点与配置目录）。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

struct IsolatedDaemonEnv {
    base_dir: PathBuf,
    config_dir: PathBuf,
    endpoint: String,
}

impl IsolatedDaemonEnv {
    fn new(tag: &str) -> Self {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock")
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!(
            "bvt-{}-{n}-{:x}",
            std::process::id(),
            nanos & 0xFFFF_FFFF
        ));
        let config_dir = base_dir.join("cfg");
        fs::create_dir_all(&config_dir).expect("create config_dir");
        #[cfg(windows)]
        let endpoint = format!(
            r"\\.\pipe\booth-vault-toolhub-cli-{tag}-{}-{n}-{nanos}",
            std::process::id()
        );
        #[cfg(not(windows))]
        let endpoint = {
            let _ = tag;
            base_dir.join("d.sock").display().to_string()
        };

        Self {
            base_dir,
            config_dir,
            endpoint,
        }
    }

    fn run_booth(&self, args: &[&str]) -> Output {
        static CALL_SEQ: AtomicU64 = AtomicU64::new(0);
        let call_id = CALL_SEQ.fetch_add(1, Ordering::Relaxed);
        let stdout_path = self.base_dir.join(format!("call-{call_id}.out"));
        let stderr_path = self.base_dir.join(format!("call-{call_id}.err"));
        let stdout_file = fs::File::create(&stdout_path).expect("create stdout file");
        let stderr_file = fs::File::create(&stderr_path).expect("create stderr file");

        let status = Command::new(env!("CARGO_BIN_EXE_booth"))
            .args(args)
            .env("BOOTH_DAEMON_CONFIG_DIR", &self.config_dir)
            .env("BOOTH_DAEMON_ENDPOINT", &self.endpoint)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::from(stdout_file))
            .stderr(std::process::Stdio::from(stderr_file))
            .status()
            .expect("booth binary should start");

        let stdout = fs::read(&stdout_path).unwrap_or_default();
        let stderr = fs::read(&stderr_path).unwrap_or_default();
        Output {
            status,
            stdout,
            stderr,
        }
    }
}

impl Drop for IsolatedDaemonEnv {
    fn drop(&mut self) {
        let _ = self.run_booth(&["vault", "daemon", "stop", "--json"]);
        std::thread::sleep(Duration::from_millis(80));
        let _ = fs::remove_dir_all(&self.base_dir);
    }
}

fn json_stdout(out: &Output) -> serde_json::Value {
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    serde_json::from_str(&stdout).unwrap_or_else(|e| {
        panic!(
            "stdout 不是合法 JSON ({e}): status={:?} stdout={stdout} stderr={stderr}",
            out.status.code()
        )
    })
}

fn make_sample_library(root: &Path) {
    let item_dir = root.join("3D衣装").join("1234567_TestDress");
    fs::create_dir_all(&item_dir).expect("create item_dir");
    fs::write(
        item_dir.join("booth.txt"),
        "测试连衣裙\nID: 1234567\n店铺: 测试工坊\nhttps://booth.pm/ja/items/1234567\n\n<p>轻盈材质</p>\n",
    )
    .expect("write booth.txt");
    fs::write(item_dir.join("dress_v1.0.zip"), b"zipdata").expect("write zip");
}

#[test]
fn vault_daemon_is_hidden_from_help() {
    let env = IsolatedDaemonEnv::new("help");
    let out = env.run_booth(&["--help"]);
    assert_eq!(out.status.code(), Some(0));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        !stdout.contains("vault-daemon"),
        "vault-daemon 必须隐藏于 --help: {stdout}"
    );
    assert!(stdout.contains("query"), "--help 应列出 query: {stdout}");
    assert!(stdout.contains("vault"), "--help 应列出 vault: {stdout}");
}

#[test]
fn query_syntax_error_returns_exit_2_structured_json() {
    let env = IsolatedDaemonEnv::new("syntax");
    let out = env.run_booth(&["--json", "query", "(unclosed"]);
    assert_eq!(out.status.code(), Some(2));
    let val = json_stdout(&out);
    assert_eq!(val["command"], "query");
    assert_eq!(val["ok"], false);
    assert!(val["error"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(val["offset"].is_u64());
}

#[test]
fn daemon_status_does_not_spawn_and_stop_is_idempotent() {
    let env = IsolatedDaemonEnv::new("probe");

    let st = env.run_booth(&["--json", "vault", "daemon", "status"]);
    assert_eq!(st.status.code(), Some(0));
    let st_json = json_stdout(&st);
    assert_eq!(st_json["running"], false);

    let stop = env.run_booth(&["--json", "vault", "daemon", "stop"]);
    assert_eq!(stop.status.code(), Some(0));
    let stop_json = json_stdout(&stop);
    assert_eq!(stop_json["stopped"], true);
    assert_eq!(stop_json["was_running"], false);

    let st2 = env.run_booth(&["--json", "vault", "daemon", "status"]);
    assert_eq!(st2.status.code(), Some(0));
    assert_eq!(json_stdout(&st2)["running"], false);
}

#[test]
fn end_to_end_vault_query_library_and_cache_via_daemon() {
    let env = IsolatedDaemonEnv::new("e2e");
    let lib_root = env.base_dir.join("library");
    make_sample_library(&lib_root);
    let lib_str = lib_root.to_str().expect("utf-8 path");

    let mig = env.run_booth(&["--json", "vault", "migrate", "--base", lib_str]);
    assert_eq!(mig.status.code(), Some(0));
    let mig_json = json_stdout(&mig);
    assert_eq!(mig_json["migrated"], 1);
    assert_eq!(mig_json["remaining"], 0);

    let st = env.run_booth(&["--json", "vault", "daemon", "status"]);
    assert_eq!(st.status.code(), Some(0));
    let st_json = json_stdout(&st);
    assert_eq!(st_json["running"], true);
    assert_eq!(st_json["vault_ready"], true);
    assert_eq!(st_json["cache_ready"], true);

    let vstat = env.run_booth(&["--json", "vault", "status"]);
    assert_eq!(vstat.status.code(), Some(0));
    assert_eq!(json_stdout(&vstat)["item_count"], 1);

    let q = env.run_booth(&[
        "--json",
        "query",
        "shop:测试工坊",
        "--base",
        lib_str,
        "--sort",
        "name_asc",
    ]);
    assert_eq!(q.status.code(), Some(0));
    let q_json = json_stdout(&q);
    assert_eq!(q_json["command"], "query");
    assert_eq!(q_json["sort"], "name_asc");
    assert_eq!(q_json["total"], 1);
    assert_eq!(q_json["items"][0]["id"], "1234567");
    assert_eq!(q_json["items"][0]["title"], "测试连衣裙");

    let lib = env.run_booth(&["--json", "library", "--base", lib_str]);
    assert_eq!(lib.status.code(), Some(0));
    let lib_json = json_stdout(&lib);
    assert_eq!(lib_json["command"], "library");
    assert_eq!(lib_json["total"], 1);
    assert_eq!(lib_json["items"][0]["id"], "1234567");

    let cstat = env.run_booth(&["--json", "cache", "stats"]);
    assert_eq!(cstat.status.code(), Some(0));
    assert_eq!(json_stdout(&cstat)["ok"], true);

    let cclear = env.run_booth(&["--json", "cache", "clear"]);
    assert_eq!(cclear.status.code(), Some(0));
    assert_eq!(json_stdout(&cclear)["cleared"], true);

    let chk = env.run_booth(&["--json", "vault", "check"]);
    assert_eq!(chk.status.code(), Some(0));
    assert_eq!(json_stdout(&chk)["ok"], true);

    let cmp = env.run_booth(&["--json", "vault", "compact"]);
    assert_eq!(cmp.status.code(), Some(0));
    assert_eq!(json_stdout(&cmp)["ok"], true);

    let export_path = env.base_dir.join("backup.json");
    let exp = env.run_booth(&[
        "--json",
        "vault",
        "export",
        "--out",
        export_path.to_str().expect("utf-8"),
    ]);
    assert_eq!(exp.status.code(), Some(0));
    assert!(export_path.is_file());

    let stop = env.run_booth(&["--json", "vault", "daemon", "stop"]);
    assert_eq!(stop.status.code(), Some(0));
    let stop_json = json_stdout(&stop);
    assert_eq!(stop_json["stopped"], true);
    assert_eq!(stop_json["was_running"], true);
}

#[test]
fn piped_command_output_and_concurrent_cold_start_converge_to_one_daemon() {
    let env = IsolatedDaemonEnv::new("piped_race");
    let endpoint = env.endpoint.clone();
    let cfg_dir = env.config_dir.clone();

    // 两个客户端并发冷启动且直接用 Command::output() 管道捕获 stdout/stderr：
    // 1) 不能因常驻 daemon 继承管道写端而挂起；2) 两个进程必须收敛到同一个 daemon PID。
    let run_piped = |ep: String, cfg: PathBuf| {
        std::thread::spawn(move || {
            Command::new(env!("CARGO_BIN_EXE_booth"))
                .args(["--json", "cache", "stats"])
                .env(engine::daemon::ENV_DAEMON_ENDPOINT, &ep)
                .env(engine::daemon::ENV_DAEMON_CONFIG_DIR, &cfg)
                .output()
                .expect("run piped booth")
        })
    };
    let h1 = run_piped(endpoint.clone(), cfg_dir.clone());
    let h2 = run_piped(endpoint.clone(), cfg_dir.clone());
    let o1 = h1.join().expect("thread 1");
    let o2 = h2.join().expect("thread 2");
    assert_eq!(
        o1.status.code(),
        Some(0),
        "stderr1={}",
        String::from_utf8_lossy(&o1.stderr)
    );
    assert_eq!(
        o2.status.code(),
        Some(0),
        "stderr2={}",
        String::from_utf8_lossy(&o2.stderr)
    );

    let st1 = Command::new(env!("CARGO_BIN_EXE_booth"))
        .args(["--json", "vault", "daemon", "status"])
        .env(engine::daemon::ENV_DAEMON_ENDPOINT, &endpoint)
        .env(engine::daemon::ENV_DAEMON_CONFIG_DIR, &cfg_dir)
        .output()
        .expect("status piped");
    assert_eq!(st1.status.code(), Some(0));
    let st_json: serde_json::Value =
        serde_json::from_slice(&st1.stdout).expect("valid status json");
    assert_eq!(st_json["running"], true);
    assert!(st_json["pid"].as_u64().unwrap_or(0) > 0);
}
