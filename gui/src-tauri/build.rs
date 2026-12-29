use std::path::Path;

fn main() {
    // tauri-build 的 build.rs 每次 cargo build 都会遍历 bundle.resources 的源目录，
    // 目录不存在直接编译失败（还没开始打包的开发者会踩）。这里兜底建空目录；
    // 真正的 ipadic 词典由 gui/scripts/stage-cli.mjs 在打包前写入。
    let dict_dir = Path::new("binaries/dict/ipadic");
    if !dict_dir.exists() {
        std::fs::create_dir_all(dict_dir).expect("create placeholder ipadic resource dir");
    }
    let ext_dir = Path::new("binaries/extension");
    if !ext_dir.exists() {
        std::fs::create_dir_all(ext_dir).expect("create placeholder extension resource dir");
    }
    tauri_build::build()
}
