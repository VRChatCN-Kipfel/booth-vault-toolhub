import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { packExtension } from "../../extension/scripts/pack.mjs";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDir, "..", "..");
const isWin = process.platform === "win32";
const names = isWin
  ? ["booth.exe", "booth-mcp.exe", "booth-shell.exe"]
  : ["booth", "booth-mcp"];

// 打包目标 triple（如 aarch64-apple-darwin）。CI 经环境变量显式传入，
// 命中则精确锁定 target/<triple>/release/ 下的产物，不赌 mtime；本地未传则回退到遍历定位。
const targetTriple = process.env.BOOTH_TARGET;
const candidates = [];
const collectRelease = (dir) => {
  const release = join(dir, "release");
  if (existsSync(release)) candidates.push(release);
};
if (targetTriple) {
  collectRelease(join(root, "target", targetTriple));
} else {
  collectRelease(join(root, "target"));
  if (existsSync(join(root, "target"))) {
    for (const entry of readdirSync(join(root, "target"), { withFileTypes: true })) {
      if (entry.isDirectory()) collectRelease(join(root, "target", entry.name));
    }
  }
}

const picked = new Map();
for (const dir of candidates) {
  for (const name of names) {
    const path = join(dir, name);
    if (!existsSync(path)) continue;
    const mtime = statSync(path).mtimeMs;
    if (!picked.has(name) || mtime > picked.get(name)[1]) {
      picked.set(name, [path, mtime]);
    }
  }
}

const missing = names.filter((name) => !picked.has(name));
if (missing.length > 0) {
  console.error(`[stage-cli] 缺少 CLI 二进制：${missing.join(", ")}`);
  console.error("[stage-cli] 请先执行 cargo build --release --workspace");
  process.exit(1);
}

const boothKey = isWin ? "booth.exe" : "booth";
const mcpKey = isWin ? "booth-mcp.exe" : "booth-mcp";
const boothSrc = picked.get(boothKey)[0];
const boothMcpSrc = picked.get(mcpKey)[0];
const boothShellSrc = isWin ? picked.get("booth-shell.exe")[0] : "";
const projectOut = dirname(boothSrc);

// ipadic 词典（外置资源）：tauri.conf.json 的 bundle.resources 指向
// src-tauri/binaries/dict/ipadic，打包前必须就位。
const dictDirs = candidates
  .map((dir) => join(dir, "dict", "ipadic"))
  .filter((dir) => existsSync(join(dir, "metadata.json")))
  .map((dir) => [dir, statSync(dir).mtimeMs])
  .sort((a, b) => b[1] - a[1]);
if (dictDirs.length === 0) {
  console.error("[stage-cli] 缺少 ipadic 词典：target/**/release/dict/ipadic/metadata.json");
  console.error("[stage-cli] 请先执行 node .github/scripts/build-ipadic.mjs target/release/dict");
  process.exit(1);
}
const dictSrc = dictDirs[0][0];
const dictDest = join(scriptDir, "..", "src-tauri", "binaries", "dict", "ipadic");
rmSync(dictDest, { recursive: true, force: true });
cpSync(dictSrc, dictDest, { recursive: true });
console.log("[stage-cli] ipadic dictionary -> " + dictSrc);

const extDest = join(scriptDir, "..", "src-tauri", "binaries", "extension");
rmSync(extDest, { recursive: true, force: true });
mkdirSync(extDest, { recursive: true });
const extResult = packExtension({
  outDir: extDest,
  skipCrx: !process.env.EXTENSION_CRX_KEY_PATH,
});
rmSync(join(extDest, "firefox-unpacked"), { recursive: true, force: true });
rmSync(join(extDest, "booth-vault-toolhub-extension-chromium-unpacked.zip"), { force: true });
console.log(
  `[stage-cli] extension -> ${extDest} (v${extResult.version}${extResult.chromiumCrxPath ? ", with CRX" : ", no CRX"})`
);

if (!isWin) {
  const macCliDir = join(scriptDir, "..", "src-tauri", "binaries");
  mkdirSync(macCliDir, { recursive: true });
  cpSync(boothSrc, join(macCliDir, "booth"));
  cpSync(boothMcpSrc, join(macCliDir, "booth-mcp"));
  console.log("[stage-cli] booth -> " + boothSrc);
  console.log("[stage-cli] booth-mcp -> " + boothMcpSrc);
  console.log("[stage-cli] macOS: CLI 已复制到 " + macCliDir + "（经 bundle.macOS.files 进 dmg）");
  process.exit(0);
}

const xmlEsc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const wxs = `<?if $(sys.BUILDARCH)="x86"?>
    <?define Win64 = "no" ?>
<?elseif $(sys.BUILDARCH)="x64"?>
    <?define Win64 = "yes" ?>
<?elseif $(sys.BUILDARCH)="arm64"?>
    <?define Win64 = "yes" ?>
<?else?>
    <?error Unsupported value of sys.BUILDARCH=$(sys.BUILDARCH)?>
<?endif?>

<Wix xmlns="http://schemas.microsoft.com/wix/2006/wi">
    <Fragment>
        <DirectoryRef Id="INSTALLDIR">
            <Component Id="booth.exe" Guid="*" Win64="$(var.Win64)">
                <File Id="booth_exe_file" Source="${xmlEsc(boothSrc)}" KeyPath="yes"/>
            </Component>
            <Component Id="booth_mcp.exe" Guid="*" Win64="$(var.Win64)">
                <File Id="booth_mcp_exe_file" Source="${xmlEsc(boothMcpSrc)}" KeyPath="yes"/>
            </Component>
            <Component Id="booth_shell.exe" Guid="*" Win64="$(var.Win64)">
                <File Id="booth_shell_exe_file" Source="${xmlEsc(boothShellSrc)}" KeyPath="yes"/>
            </Component>
        </DirectoryRef>

        <!-- user PATH: placed in TARGETDIR (dir keypath) so it installs even if all
             file features are unchecked; native Environment table removes only our
             appended segment on uninstall (Permanent=no). -->
        <DirectoryRef Id="TARGETDIR">
            <Component Id="AddBoothToPath" Guid="{7726564C-F68A-48B6-9CE1-D283EACF716A}" KeyPath="yes">
                <Environment Id="AddBoothToPathEnv" Name="PATH" Value="[INSTALLDIR]" Action="set" Part="last" System="no" />
            </Component>
            <!-- Self-registered location var: written on install with Permanent="yes" so
                 uninstall does not blindly wipe a value later updated by a portable instance;
                 value-matched cleanup on uninstall runs via main.wxs RemoveToolhubLocation. -->
            <Component Id="RegisterToolhubLocation" Guid="{D78CAD9C-C0A8-4AD9-8715-BFC6DB0E82E6}" KeyPath="yes">
                <Environment Id="ToolhubLocationEnv" Name="BOOTHVAULT_TOOLHUB" Value="[INSTALLDIR]" Action="set" Permanent="yes" System="no" />
            </Component>
        </DirectoryRef>

        <Feature Id="BoothCLI" Title="booth CLI" Level="1" Absent="allow">
            <ComponentRef Id="booth.exe"/>
        </Feature>
        <Feature Id="BoothMCP" Title="booth MCP server" Level="1" Absent="allow">
            <ComponentRef Id="booth_mcp.exe"/>
        </Feature>
        <Feature Id="BoothShell" Title="booth Shell" Level="1" Absent="allow">
            <ComponentRef Id="booth_shell.exe"/>
        </Feature>
        <Feature Id="AddToPath" Title="Add booth dir to user PATH" Level="1" Absent="allow">
            <ComponentRef Id="AddBoothToPath"/>
        </Feature>
    </Fragment>
</Wix>
`;

writeFileSync(join(scriptDir, "..", "src-tauri", "wix", "generated.wxs"), wxs, "utf8");
console.log(
  "[stage-cli] generated.wxs -> " + join(scriptDir, "..", "src-tauri", "wix", "generated.wxs")
);

const nsh = `; build-time generated: absolute paths of the 3 booth binaries, do not edit
!define BOOTH_CLI_SRC "${boothSrc}"
!define BOOTH_MCP_SRC "${boothMcpSrc}"
!define BOOTH_SHELL_SRC "${boothShellSrc}"
`;
const nshDir = join(projectOut, "nsis");
mkdirSync(nshDir, { recursive: true });
writeFileSync(join(nshDir, "generated.nsh"), nsh, "utf8");
console.log("[stage-cli] generated.nsh -> " + join(nshDir, "generated.nsh"));

const envarSrc = resolve(scriptDir, "..", "src-tauri", "nsis", "plugins", "EnVar.dll");
if (!existsSync(envarSrc)) {
  console.error(`[stage-cli] 缺少 EnVar.dll：${envarSrc}`);
  process.exit(1);
}
const pluginDir = join(nshDir, "plugins");
mkdirSync(pluginDir, { recursive: true });
cpSync(envarSrc, join(pluginDir, "EnVar.dll"));
console.log("[stage-cli] EnVar.dll -> " + join(pluginDir, "EnVar.dll"));
console.log("[stage-cli] 完成");
