//! CLI 下载输入预检回归：非法输入必须在联网前以退出码 2 结束，且不落盘、不泄露敏感参数。

use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

const DEEPLINK: &str = "https://booth.pm/downloadables/12345678/deeplink?client=booth-library-manager&variation_id=7654321&X-Amz-Signature=SECRETSIG&X-Amz-Credential=REDACTED";
const HANDOFF: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fbooth.pm%2Fdownloadables%2F12345678%2Fdeeplink%3FX-Amz-Signature%3DSECRET&item_id=7437723&variation_id=7654321&order_id=ORDER123";
const ITEM: &str = "https://booth.pm/ja/items/7437723";

fn unique_out_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock should be after epoch")
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "booth-cli-input-{tag}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).expect("temp output dir should be creatable");
    dir
}

fn run_booth(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_booth"))
        .args(args)
        .output()
        .expect("booth binary should start")
}

fn streams(out: &Output) -> (String, String) {
    (
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

fn assert_no_secrets(text: &str) {
    for needle in [
        "SECRETSIG",
        "X-Amz-Signature",
        "X-Amz-Credential",
        "REDACTED",
        "dlurl",
        "variation_id",
        "7654321",
        "order_id",
        "ORDER123",
    ] {
        assert!(!text.contains(needle), "输出泄露敏感参数 {needle}: {text}");
    }
}

fn assert_out_dir_empty(dir: &PathBuf) {
    let entries: Vec<_> = fs::read_dir(dir)
        .expect("output dir should exist")
        .collect();
    assert!(entries.is_empty(), "失败路径不应落盘，实际有 {entries:?}");
}

#[test]
fn deeplink_fails_before_network_with_json_errors() {
    let dir = unique_out_dir("deeplink");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        DEEPLINK,
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("stdout 应是合法 JSON");
    assert_eq!(value["command"], "error");
    let message = value["error"].as_str().expect("error 应为字符串");
    assert!(
        message.contains("暂不支持 BOOTH deeplink 下载链接"),
        "error={message}"
    );
    let errors = value["errors"].as_array().expect("errors 应为数组");
    assert_eq!(errors.len(), 1, "errors={errors:?}");
    assert_eq!(errors[0]["kind"], "deeplink_unsupported");
    assert_eq!(
        errors[0]["token"],
        "https://booth.pm/downloadables/12345678/deeplink"
    );
    assert_eq!(errors[0]["message"], message);
    let combined = format!("{stdout}{stderr}");
    assert_no_secrets(&combined);
    assert_out_dir_empty(&dir);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn mixed_item_and_deeplink_rejects_whole_batch() {
    let dir = unique_out_dir("mixed");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        ITEM,
        "--items",
        DEEPLINK,
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("stdout 应是合法 JSON");
    assert_eq!(value["command"], "error");
    let errors = value["errors"].as_array().expect("errors 应为数组");
    assert_eq!(errors.len(), 1, "只应报告 deeplink 错误: {errors:?}");
    assert_eq!(errors[0]["kind"], "deeplink_unsupported");
    let message = value["error"].as_str().expect("error 应为字符串");
    assert!(
        !message.contains("7437723"),
        "合法项不应出现在错误里: {message}"
    );
    assert!(!stdout.contains("7437723"), "合法项不应被输出: {stdout}");
    assert_no_secrets(&format!("{stdout}{stderr}"));
    assert_out_dir_empty(&dir);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn handoff_in_shop_flag_fails_without_shop_fallback() {
    let dir = unique_out_dir("handoff");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--shop",
        HANDOFF,
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("stdout 应是合法 JSON");
    assert_eq!(value["command"], "error");
    let message = value["error"].as_str().expect("error 应为字符串");
    assert!(
        message.contains("暂不支持 BOOTH Library Manager 协议链接"),
        "error={message}"
    );
    let errors = value["errors"].as_array().expect("errors 应为数组");
    assert_eq!(errors.len(), 1, "errors={errors:?}");
    assert_eq!(errors[0]["kind"], "handoff_unsupported");
    assert_eq!(errors[0]["token"], "booth-library-manager://item-import");
    let combined = format!("{stdout}{stderr}");
    assert!(
        !combined.contains("7437723"),
        "handoff 参数不应被当店铺或商品: {combined}"
    );
    assert_no_secrets(&combined);
    assert_out_dir_empty(&dir);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn positional_shop_handoff_reports_on_stderr_without_json() {
    let dir = unique_out_dir("positional");
    let out = run_booth(&[
        "download",
        HANDOFF,
        "--out",
        dir.to_str().expect("utf-8 temp path"),
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    assert!(
        stdout.trim().is_empty(),
        "非 JSON 失败不应写 stdout: {stdout}"
    );
    assert!(
        stderr.starts_with("error: "),
        "stderr 应以 error: 开头: {stderr}"
    );
    assert!(
        stderr.contains("暂不支持 BOOTH Library Manager 协议链接"),
        "stderr={stderr}"
    );
    assert_no_secrets(&format!("{stdout}{stderr}"));
    assert_out_dir_empty(&dir);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn non_booth_url_alone_is_empty_target_error() {
    let dir = unique_out_dir("external");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        "https://example.com/items/9999999",
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("stdout 应是合法 JSON");
    assert_eq!(value["command"], "error");
    let message = value["error"].as_str().expect("error 应为字符串");
    assert!(message.contains("提供店铺 URL/子域名"), "error={message}");
    assert!(
        value.get("errors").is_none(),
        "外部 URL 是忽略而非解析错误: {value}"
    );
    assert_out_dir_empty(&dir);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn download_help_displays_shop_value_name() {
    let out = run_booth(&["download", "--help"]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(0),
        "stdout={stdout} stderr={stderr}"
    );
    assert!(
        stdout.contains("--shop <SHOP>"),
        "help 应显示 --shop <SHOP>: {stdout}"
    );
    assert!(
        !stdout.contains("SHOP_OPTION"),
        "help 不应暴露内部字段名 SHOP_OPTION: {stdout}"
    );
}
