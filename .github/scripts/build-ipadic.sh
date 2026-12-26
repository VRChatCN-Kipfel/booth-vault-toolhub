#!/usr/bin/env bash
# 产出外置 ipadic 词典目录（不嵌入任何二进制）。
#
# 用法: build-ipadic.sh <输出根目录> [cargo build 附加参数...]
# 产出: <输出根目录>/ipadic/{char_def.bin,dict.trie,dict.vals,dict.valsidx,
#                           dict.words,dict.wordsidx,matrix.mtx,metadata.json,unk.bin}
#
# 原理：lindera-ipadic 的 build.rs 在「embed feature 关 + LINDERA_BUILD_DICTIONARY_CACHE_DIR 已设」
# 时会 fetch + build 词典到该缓存目录而不嵌入；booth-dict 只是把 lindera-ipadic 编进依赖图。
# 缓存目录默认 target/lindera-cache（随 rust-cache 一起恢复，省掉每次下载 12.9MB tarball）。
set -euo pipefail

out_root="${1:?用法: build-ipadic.sh <输出根目录> [cargo build 附加参数...]}"
shift || true

workspace="${GITHUB_WORKSPACE:-$PWD}"
cache_dir="${LINDERA_BUILD_DICTIONARY_CACHE_DIR:-$workspace/target/lindera-cache}"
# MSYS（Git Bash）下 $PWD 是 /d/... 形态，交给原生 cargo 必须是 Windows 认得的形式
if command -v cygpath >/dev/null 2>&1; then
  cache_dir="$(cygpath -m "$cache_dir")"
fi
export LINDERA_BUILD_DICTIONARY_CACHE_DIR="$cache_dir"

cargo build -p booth-dict --release "$@"

src="$(find "$cache_dir" -maxdepth 2 -type d -name lindera-ipadic -print -quit)"
if [ -z "$src" ] || [ ! -f "$src/metadata.json" ]; then
  echo "build-ipadic: 未产出词典（缓存目录 $cache_dir）" >&2
  exit 1
fi

mkdir -p "$out_root"
rm -rf "$out_root/ipadic"
cp -R "$src" "$out_root/ipadic"
echo "build-ipadic: $out_root/ipadic ($(find "$out_root/ipadic" -type f | wc -l) files)"
