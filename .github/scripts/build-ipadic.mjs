// 产出外置 ipadic 词典目录（不嵌入任何二进制）。
//
// 用法: node .github/scripts/build-ipadic.mjs <输出根目录> [cargo build 附加参数...]
// 产出: <输出根目录>/ipadic/{char_def.bin,dict.trie,dict.vals,dict.valsidx,
//                           dict.words,dict.wordsidx,matrix.mtx,metadata.json,unk.bin}
//
// 原理：lindera-ipadic 的 build.rs 在「embed feature 关 + LINDERA_BUILD_DICTIONARY_CACHE_DIR 已设」
// 时会 fetch + build 词典到该缓存目录而不嵌入；booth-dict 只是把 lindera-ipadic 编进依赖图。
//
// 缓存目录默认 ./.lindera-cache。**不放 target 里**：rust-cache 保存前会清掉 target 中
// 非 cargo 产物，词典会被清空，而 cargo 指纹仍说 build.rs 刚跑过 -> 不再重跑。
// 万一缓存目录还是缺了词典（例如旧缓存没有它），换一个 env 值强制 build.rs 重跑一次。
//
// 用 Node 而不是 bash：Windows 的 Git Bash 把 /usr/bin 排在 MSVC 前面，其中的 link.exe
// 会遮蔽真 link.exe，cargo 一链接就失败。Node 不开 shell，直接继承 CI 的 pwsh 环境。

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const outRoot = process.argv[2];
if (!outRoot) {
  console.error("用法: node .github/scripts/build-ipadic.mjs <输出根目录> [cargo build 附加参数...]");
  process.exit(1);
}
const extraArgs = process.argv.slice(3);
const cacheDir = resolve(
  process.env.LINDERA_BUILD_DICTIONARY_CACHE_DIR ?? join(process.cwd(), ".lindera-cache"),
);

function findDictionary(dir) {
  if (!existsSync(dir)) return undefined;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dict = join(dir, entry.name, "lindera-ipadic");
    if (existsSync(join(dict, "metadata.json"))) return dict;
  }
  return undefined;
}

function build(dir) {
  const result = spawnSync("cargo", ["build", "-p", "booth-dict", "--release", ...extraArgs], {
    stdio: "inherit",
    env: { ...process.env, LINDERA_BUILD_DICTIONARY_CACHE_DIR: dir },
  });
  if (result.error) {
    console.error(`build-ipadic: 无法启动 cargo: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

let src = findDictionary(cacheDir);
if (!src) {
  build(cacheDir);
  src = findDictionary(cacheDir);
}
if (!src) {
  const forcedDir = `${cacheDir}-rebuild`;
  build(forcedDir);
  src = findDictionary(forcedDir);
  if (src) {
    const rel = relative(forcedDir, dirname(src));
    rmSync(cacheDir, { recursive: true, force: true });
    cpSync(dirname(src), join(cacheDir, rel), { recursive: true });
  }
}
if (!src) {
  console.error(`build-ipadic: 未产出词典（缓存目录 ${cacheDir}）`);
  process.exit(1);
}

const dest = join(resolve(outRoot), "ipadic");
rmSync(dest, { recursive: true, force: true });
mkdirSync(dirname(dest), { recursive: true });
cpSync(src, dest, { recursive: true });
console.log(`build-ipadic: ${dest} (${readdirSync(dest).length} files)`);
