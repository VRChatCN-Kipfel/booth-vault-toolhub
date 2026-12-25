//! CLI 下载输入预检与离线 deeplink 行为回归：非法/越界/付费输入必须在联网前以退出码 2 结束，
//! 不落盘、不泄露敏感参数；合法但已过期 handoff 在离线 TTL 检查阶段失败且不泄密。

use std::fs;
use std::path::PathBuf;
use std::process::{Command, Output};
use std::time::{SystemTime, UNIX_EPOCH};

const BAD_DEEPLINK_MISSING_CLIENT: &str = "https://booth.pm/downloadables/12345678/deeplink?variation_id=7654321&X-Amz-Signature=SECRETSIG&X-Amz-Credential=REDACTED";
const PAID_HANDOFF: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fa.zip%3FX-Amz-Signature%3DSECRETSIG&item_id=7437723&variation_id=7654321&order_id=ORDER123";
const BAD_HANDOFF_HOST: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fevil.example%2Fa.zip%3FX-Amz-Signature%3DSECRETSIG&item_id=7437723&variation_id=7654321";
const EXPIRED_HANDOFF: &str = "booth-library-manager://item-import?dlurl=https%3A%2F%2Fs6.booth.pm%2Fdownloadables%2F12345678%2Fa.zip%3FX-Amz-Date%3D20200101T000000Z%26X-Amz-Expires%3D180%26X-Amz-Signature%3DSECRETSIG&downloadable_filename=sample.zip&order_id";
const RECURSIVE_TOOL: &str = "boothvault://deeplink?url=boothvault%3A%2F%2Fdeeplink%3Furl%3Dhttps%253A%252F%252Fbooth.pm%252Fdownloadables%252F12345678%252Fdeeplink%253Fclient%253Dbooth-library-manager%2526X-Amz-Signature%253DSECRETSIG";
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
fn invalid_deeplink_fails_before_network_with_json_errors() {
    let dir = unique_out_dir("deeplink");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        BAD_DEEPLINK_MISSING_CLIENT,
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
    assert!(message.contains("client"), "error={message}");
    let errors = value["errors"].as_array().expect("errors 应为数组");
    assert_eq!(errors.len(), 1, "errors={errors:?}");
    assert_eq!(errors[0]["kind"], "invalid_deeplink");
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
fn mixed_item_and_bad_deeplink_rejects_whole_batch() {
    let dir = unique_out_dir("mixed");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        ITEM,
        "--items",
        BAD_DEEPLINK_MISSING_CLIENT,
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
    assert_eq!(errors[0]["kind"], "invalid_deeplink");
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
fn paid_handoff_in_shop_flag_fails_closed_without_shop_fallback() {
    let dir = unique_out_dir("paid-handoff");
    let out = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--shop",
        PAID_HANDOFF,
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
    assert!(message.contains("付费或已购"), "error={message}");
    let errors = value["errors"].as_array().expect("errors 应为数组");
    assert_eq!(errors.len(), 1, "errors={errors:?}");
    assert_eq!(errors[0]["kind"], "paid_unsupported");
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
fn bad_host_handoff_and_recursive_tool_scheme_fail_closed() {
    let dir = unique_out_dir("bad-host");
    let out = run_booth(&[
        "download",
        BAD_HANDOFF_HOST,
        "--out",
        dir.to_str().expect("utf-8 temp path"),
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    assert!(stdout.trim().is_empty(), "stdout={stdout}");
    assert!(stderr.starts_with("error: "), "stderr={stderr}");
    assert!(stderr.contains("白名单"), "stderr={stderr}");
    assert_no_secrets(&format!("{stdout}{stderr}"));
    assert_out_dir_empty(&dir);

    let out_tool = run_booth(&[
        "--json",
        "download",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        RECURSIVE_TOOL,
    ]);
    let (stdout, stderr) = streams(&out_tool);
    assert_eq!(
        out_tool.status.code(),
        Some(2),
        "stdout={stdout} stderr={stderr}"
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("stdout 应是合法 JSON");
    assert_eq!(value["errors"][0]["kind"], "invalid_deeplink");
    assert_no_secrets(&format!("{stdout}{stderr}"));
    assert_out_dir_empty(&dir);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn expired_handoff_passes_preflight_and_reports_expired_without_network() {
    let dir = unique_out_dir("expired-handoff");
    let out = run_booth(&[
        "--json",
        "download",
        "--dry-run",
        "--out",
        dir.to_str().expect("utf-8 temp path"),
        "--items",
        EXPIRED_HANDOFF,
    ]);
    let (stdout, stderr) = streams(&out);
    assert_eq!(
        out.status.code(),
        Some(1),
        "stdout={stdout} stderr={stderr}"
    );
    let value: serde_json::Value = serde_json::from_str(&stdout).expect("stdout 应是合法 JSON");
    assert_eq!(value["command"], "download");
    assert_eq!(value["done"], 0);
    let failures = value["failures"].as_array().expect("failures 应为数组");
    assert_eq!(failures.len(), 1);
    assert!(
        failures[0].as_str().unwrap_or("").contains("已过期"),
        "failures={failures:?}"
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
