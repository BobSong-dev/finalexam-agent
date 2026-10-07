// F8 · Windows 便携包组装：standalone 产物 + node.exe + 启动器 + .env 支持。
//
// 产出 dist/finalexam-agent-windows/：
//   finalexam.bat          双击启动（自动开浏览器）
//   node.exe               从当前 Node 安装复制（目标机器无需安装 Node）
//   app/                   Next standalone（server.js + node_modules + .next）
//   app/launcher.cjs       读包根 .env、固定数据目录到包根 data/、再拉起 server
//   .env.example           可选配置模板（复制为 .env 生效）
//   使用说明.txt
//
// 说明：真正的"单文件 exe"（把整个 Next 服务器塞进一个可执行文件）在
// Node 生态没有可靠支持——pkg 已停止维护、Node SEA 不支持目录型应用、
// Electron 是重量级新增架构。本脚本交付的是自托管应用的标准分发形态：
// 解压即用、双击启动、无需安装任何运行时。
import { cp, mkdir, mkdtemp, rm, writeFile, access, copyFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import process from "node:process";

const repoRoot = process.cwd();
const standaloneDir = path.join(repoRoot, ".next", "standalone");
const staticDir = path.join(repoRoot, ".next", "static");
const publicDir = path.join(repoRoot, "public");
const outRoot = path.join(repoRoot, "dist", "finalexam-agent-windows");
const appDir = path.join(outRoot, "app");
const nodeExe = process.execPath;

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.error("该脚本面向 Windows 便携包（当前平台不是 win32）。");
    process.exit(1);
  }
  if (!(await exists(path.join(standaloneDir, "server.js")))) {
    console.error("未找到 .next/standalone/server.js —— 先运行 npm run build。");
    process.exit(1);
  }

  await rm(outRoot, { recursive: true, force: true });
  await mkdir(appDir, { recursive: true });

  // 1. standalone 主体（跳过构建机上无关的本地数据与测试产物）。
  await cp(standaloneDir, appDir, {
    recursive: true,
    filter: (source) => {
      const relative = path.relative(standaloneDir, source);
      if (!relative) return true;
      const top = relative.split(path.sep)[0];
      return !["data", "test-results", ".git", "uploads"].includes(top);
    },
  });
  // 2. Next standalone 的标准补齐：静态资源（与 public，若存在）。
  await cp(staticDir, path.join(appDir, ".next", "static"), { recursive: true });
  if (existsSync(publicDir)) await cp(publicDir, path.join(appDir, "public"), { recursive: true });
  // 3. Node 运行时。
  await copyFile(nodeExe, path.join(outRoot, "node.exe"));

  // 4. 启动器：.env 加载 + 便携数据目录 + 固定回环监听。
  await writeFile(
    path.join(appDir, "launcher.cjs"),
    `// 便携启动器：读取包根 .env（外部已设置的环境变量优先；文件内后写的键
// 覆盖先写的），把数据目录固定在包根 data/（相对路径一律按包根解释，
// 不受双击/命令行启动时的工作目录影响），默认只监听本机回环。
const fs = require("node:fs");
const path = require("node:path");

const appDir = __dirname;
const packageRoot = path.dirname(appDir);

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  const overrides = new Map();
  for (const raw of fs.readFileSync(file, "utf8").split(/\\r?\\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quoted = /^"(.*)"$/.exec(value);
    if (quoted) value = quoted[1];
    overrides.set(match[1], value);
  }
  for (const [key, value] of overrides) {
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadEnv(path.join(packageRoot, ".env"));
const dataDir = process.env.FINALE_DATA_DIR || "data";
process.env.FINALE_DATA_DIR = path.isAbsolute(dataDir)
  ? dataDir
  : path.resolve(packageRoot, dataDir);
process.env.PORT = process.env.PORT || "3210";
process.env.HOSTNAME = process.env.HOSTNAME || "127.0.0.1";

console.log("[finalexam] data directory:", process.env.FINALE_DATA_DIR);
console.log("[finalexam] listening on http://127.0.0.1:" + process.env.PORT);
require(path.join(appDir, "server.js"));
`,
  );

  // 5. 启动批处理（ASCII 内容避免 bat 编码问题；中文说明放 txt）。
  await writeFile(
    path.join(outRoot, "finalexam.bat"),
    `@echo off
title Finalexam Agent
cd /d "%~dp0"
rem Open the browser once the server is likely ready (4s), then run in foreground.
start "" cmd /c "timeout /t 4 /nobreak >nul & start http://127.0.0.1:3210"
"node.exe" "app\\launcher.cjs"
echo.
echo Server stopped. Press any key to close this window.
pause >nul
`,
  );

  // 6. 配置模板 + 使用说明。
  await copyFile(path.join(repoRoot, ".env.example"), path.join(outRoot, ".env.example"));
  await writeFile(
    path.join(outRoot, "使用说明.txt"),
    `期末星图 · Finalexam Agent（Windows 便携版）
==========================================

启动
  双击 finalexam.bat —— 会自动打开浏览器访问 http://127.0.0.1:3210。
  首次启动会在本目录创建 data\\ 文件夹（课程、资料、练习记录都在里面）。
  关闭：关掉黑色控制台窗口即可。

配置 AI（可选但推荐）
  把 .env.example 复制一份命名为 .env，放在本目录（与 finalexam.bat 同级），
  按需填写后重启。常用项：
    OPENAI_API_KEY=...          AI 服务密钥
    OPENAI_BASE_URL=...         OpenAI 兼容服务地址（如 https://api.deepseek.com）
    OPENAI_MODEL=...            模型名（如 deepseek-v4-pro）
  也可以完全不在 .env 里放密钥：启动后在页面「AI 设置」里填写仅本会话有效的密钥。

邮件简报 / 定时任务（可选）
  邮件与 cron 相关变量见 .env.example 内注释；不配置不影响其他功能。

数据与备份
  所有数据都在 data\\ 目录；备份/迁移 = 复制整个文件夹。
  页面内「个人资料 → 导出工作区数据」可导出 JSON 备份。

注意
  - 端口默认 3210；如被占用，在 .env 里写 PORT=其他端口。
  - 本包只在本地监听 127.0.0.1，不要直接暴露到公网。
  - 升级：用新包替换整个文件夹，但保留旧包的 data\\ 与 .env。
`,
  );

  // 7. 压缩包（PowerShell Compress-Archive；失败不阻塞，文件夹本身可用）。
  let zipPath = "";
  try {
    zipPath = path.join(path.dirname(outRoot), "finalexam-agent-windows.zip");
    execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `Compress-Archive -Path "${outRoot}" -DestinationPath "${zipPath}" -Force`,
      ],
      { stdio: "ignore" },
    );
  } catch {
    zipPath = "";
  }

  console.log(`package ready: ${outRoot}`);
  if (zipPath) console.log(`zip archive:  ${zipPath}`);
  console.log("next: double-click finalexam.bat");
}

main().catch((error) => {
  console.error(`打包失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
