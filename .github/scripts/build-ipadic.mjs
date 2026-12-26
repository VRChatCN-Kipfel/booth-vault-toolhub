// 产出外置 ipadic 词典目录（不嵌入任何二进制）。
//
// 用法: node .github/scripts/build-ipadic.mjs <输出根目录> [cargo build 附加参数...]
// 产出: <输出根目录>/ipadic/{char_def.bin,dict.trie,dict.vals,dict.valsidx,
//                           dict.words,dict.wordsidx,matrix.mtx,metadata.json,unk.bin}
//
// 原理：lindera-ipadic 的 build.rs 在「embed feature 关 + LINDERA_BUILD_DICTIONARY_CACHE_DIR 已设」
// 时会 fetch + build 词典到该缓存目录而不嵌入；booth-dict 只是把 lindera-ipadic 编进依赖图。
// 缓存目录默认 target/lindera-cache（随 rust-cache 一起恢复，省掉每次下载 12.9MB tarball）。
//
// 用 Node 而不是 bash：Windows 的 Git Bash 把 /usr/bin 排在 MSVC 前面，其中的 link.exe
// 会遮蔽真 link.exe，cargo 一链接就失败。Node 不开 shell，直接继承 CI 的 pwsh 环境。

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const outRoot = process.argv[2];
if (!outRoot) {
  console.error("用法: node .github/scripts/build-ipadic.mjs <输出根目录> [cargo build 附加参数...]");
  process.exit(1);
}
const extraArgs = process.argv.slice(3);
const cacheDir = resolve(
  process.env.LINDERA_BUILD_DICTIONARY_CACHE_DIR ?? join(process.cwd(), "target", "lindera-cache"),
);

const build = spawnSync("cargo", ["build", "-p", "booth-dict", "--release", ...extraArgs], {
  stdio: "inherit",
  env: { ...process.env, LINDERA_BUILD_DICTIONARY_CACHE_DIR: cacheDir },
});
if (build.error) {
  console.error(`build-ipadic: 无法启动 cargo: ${build.error.message}`);
  process.exit(1);
}
if (build.status !== 0) process.exit(build.status ?? 1);

const src = existsSync(cacheDir)
  ? readdirSync(cacheDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(cacheDir, entry.name, "lindera-ipadic"))
      .find((dir) => existsSync(join(dir, "metadata.json")))
  : undefined;
if (!src) {
  console.error(`build-ipadic: 未产出词典（缓存目录 ${cacheDir}）`);
  process.exit(1);
}

const dest = join(resolve(outRoot), "ipadic");
rmSync(dest, { recursive: true, force: true });
mkdirSync(dirname(dest), { recursive: true });
cpSync(src, dest, { recursive: true });
console.log(`build-ipadic: ${dest} (${readdirSync(dest).length} files)`);
