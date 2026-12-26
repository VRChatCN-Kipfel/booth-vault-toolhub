//! 本 crate 不含代码：唯一职责是把 `lindera-ipadic` 的 `build.rs` 编进本工作区。
//!
//! 设了 `LINDERA_BUILD_DICTIONARY_CACHE_DIR=<目录>` 再 `cargo build -p booth-dict`，
//! 该 build.rs 会把 ipadic 词典构建到 `<目录>/<版本>-fmt<格式号>/lindera-ipadic/`，
//! 且**不嵌入**二进制（`embed-ipadic` feature 未开）。不设该变量时 build.rs 是
//! no-op：不下载、不产出。
//!
//! 产出脚本见 `.github/scripts/build-ipadic.mjs`；运行期查找与降级见 `engine/src/kana.rs`。
