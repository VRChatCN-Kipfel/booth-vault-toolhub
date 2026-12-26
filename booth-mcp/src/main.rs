//! booth-mcp：零依赖兼容转发壳。
//!
//! 真正的 MCP server 在 `booth mcp`；本进程只透传参数、stdio 与退出码，让既有
//! `.mcp.json` 与安装器 `BoothMCP` 组件无需迁移。
//! **stdout 一个字节都不许写**：那是 MCP 的 JSON-RPC 通道，脏一行即坏协议。

use std::env;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Command;

const TARGET: &str = if cfg!(windows) { "booth.exe" } else { "booth" };

fn main() {
    let exe = env::current_exe().unwrap_or_default();
    let path_var = env::var_os("PATH");
    let Some(target) = locate_booth(&exe, path_var.as_deref()) else {
        eprintln!(
            "booth-mcp: 找不到 booth CLI（已查同目录 {TARGET} 与 PATH），\
             请安装或勾选 booth CLI 组件"
        );
        std::process::exit(2);
    };
    forward(target);
}

fn locate_booth(exe: &Path, path_var: Option<&OsStr>) -> Option<PathBuf> {
    exe.parent()
        .map(|dir| dir.join(TARGET))
        .filter(|path| path.is_file())
        .or_else(|| path_var.and_then(find_in_path))
}

fn find_in_path(path_var: &OsStr) -> Option<PathBuf> {
    env::split_paths(path_var)
        .map(|dir| dir.join(TARGET))
        .find(|candidate| candidate.is_file())
}

#[cfg(windows)]
fn forward(target: PathBuf) -> ! {
    let status = Command::new(&target)
        .arg("mcp")
        .args(env::args_os().skip(1))
        .stdin(std::process::Stdio::inherit())
        .stdout(std::process::Stdio::inherit())
        .stderr(std::process::Stdio::inherit())
        .status();
    match status {
        Ok(status) => std::process::exit(status.code().unwrap_or(1)),
        Err(error) => {
            eprintln!("booth-mcp: 无法启动 {}: {error}", target.display());
            std::process::exit(2);
        }
    }
}

#[cfg(unix)]
fn forward(target: PathBuf) -> ! {
    use std::os::unix::process::CommandExt;

    let error = Command::new(target)
        .arg("mcp")
        .args(env::args_os().skip(1))
        .exec();
    eprintln!("booth-mcp: 无法启动 {TARGET}: {error}");
    std::process::exit(2);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock should be after epoch")
            .as_nanos();
        let dir = env::temp_dir().join(format!("booth-mcp-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp dir should be creatable");
        dir
    }

    #[test]
    fn sibling_wins_when_present() {
        let dir = temp_dir("sibling");
        let target = dir.join(TARGET);
        fs::write(&target, b"").expect("target stub should be writable");
        let exe = dir.join("booth-mcp");
        assert_eq!(locate_booth(&exe, None), Some(target));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn path_is_fallback_and_missing_reports_none() {
        let exe_dir = temp_dir("empty");
        let exe = exe_dir.join("booth-mcp");
        assert_eq!(locate_booth(&exe, None), None);

        let alt = temp_dir("alt");
        let target = alt.join(TARGET);
        fs::write(&target, b"").expect("target stub should be writable");
        let path_var = env::join_paths([alt.as_os_str()]).expect("path should join");
        assert_eq!(locate_booth(&exe, Some(path_var.as_os_str())), Some(target));

        let _ = fs::remove_dir_all(&exe_dir);
        let _ = fs::remove_dir_all(&alt);
    }
}
