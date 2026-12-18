// 补丁包构建：产出 kimi-code-monitor-desktop-vX.Y.Z.zip（版本见包内 kcm/VERSION）
// 内容：install.mjs + install.sh + client-app.mjs + scan.mjs / fetch-wallet.mjs（零依赖单文件）+ kcm/（loader、panel-app、样式、Rive、默认关闭的宠物配置）
// 与扩展共用 src/ 与 content.css/rive，一次源码改动两侧同时生效。
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipDirectory } from './lib/zip.mjs';
import { updateSha256Sums } from './lib/sha256sums.mjs';
import { isMainModule } from './lib/is-main.mjs';

const DEFAULT_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

export async function buildPatch({ root = DEFAULT_ROOT } = {}) {
  // 脚本在 scripts/，仓库根是它的上一级：产物（dist-patch/ 与 zip）都落在仓库根
  const absoluteRoot = path.resolve(root);
  const STAGE = path.join(absoluteRoot, 'dist-patch');

  fs.rmSync(STAGE, { recursive: true, force: true });
  fs.mkdirSync(path.join(STAGE, 'kcm'), { recursive: true });

  // scan.mjs / fetch-wallet.mjs 打包成零依赖单文件（解析依赖内联）
  await build({
    absWorkingDir: absoluteRoot,
    entryPoints: [path.join(absoluteRoot, 'src/panel-app/patch/scan.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node16',
    sourcemap: false,
    logLevel: 'info',
    outfile: path.join(STAGE, 'scan.mjs')
  });

  await build({
    absWorkingDir: absoluteRoot,
    entryPoints: [path.join(absoluteRoot, 'src/panel-app/patch/fetch-wallet.mjs')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node16',
    sourcemap: false,
    logLevel: 'info',
    outfile: path.join(STAGE, 'fetch-wallet.mjs')
  });

  // 面板 bundle（与 build.mjs 的 panel-app 目标同配置）
  await build({
    absWorkingDir: absoluteRoot,
    entryPoints: [path.join(absoluteRoot, 'src/panel-app.js')],
    bundle: true,
    format: 'iife',
    target: 'chrome120',
    sourcemap: false,
    logLevel: 'info',
    outfile: path.join(STAGE, 'kcm/panel-app.js')
  });

  // loader / 安装器 / 样式 / Rive 资产
  // 安装器：install.mjs 是唯一逻辑（跨平台）；install.sh / install.cmd 是各平台的
  // 「点火器」薄壳——只负责找到运行时（客户端自带 Node 优先），不含安装行为
  const PATCH = path.join(absoluteRoot, 'src/panel-app/patch');
  fs.copyFileSync(path.join(PATCH, 'loader.js'), path.join(STAGE, 'kcm/loader.js'));
  // install.cmd 双保险：源文件已是 ASCII+CRLF，这里再强制一次——工作区行尾
  // 状态（autocrlf/编辑器）不可信，批处理在 LF 或非 ASCII 下会被 cmd 误解析
  // （GBK 代码页下 UTF-8 中文注释被按字节切分成垃圾命令，2026-09-21 真实反馈）
  fs.writeFileSync(
    path.join(STAGE, 'install.cmd'),
    fs.readFileSync(path.join(PATCH, 'install.cmd')).toString('utf8').replace(/\r?\n/g, '\r\n')
  );
  fs.copyFileSync(path.join(PATCH, 'install.sh'), path.join(STAGE, 'install.sh'));
  fs.chmodSync(path.join(STAGE, 'install.sh'), 0o755);
  fs.copyFileSync(path.join(PATCH, 'install.mjs'), path.join(STAGE, 'install.mjs'));
  for (const module of ['html.js', 'payload.js']) {
    fs.copyFileSync(path.join(PATCH, module), path.join(STAGE, module));
  }
  fs.copyFileSync(path.join(absoluteRoot, 'src/client-app.mjs'), path.join(STAGE, 'client-app.mjs'));
  fs.copyFileSync(path.join(absoluteRoot, 'content.css'), path.join(STAGE, 'kcm/content.css'));
  fs.mkdirSync(path.join(STAGE, 'kcm/pet'), { recursive: true });
  fs.copyFileSync(path.join(PATCH, 'pet-config.js'), path.join(STAGE, 'kcm/pet/config.js'));
  fs.cpSync(path.join(absoluteRoot, 'rive'), path.join(STAGE, 'kcm/rive'), { recursive: true });

  const version = JSON.parse(fs.readFileSync(path.join(absoluteRoot, 'manifest.json'), 'utf8')).version;
  // 补丁版本标记：doctor.mjs 与技能自更新比对用
  fs.writeFileSync(path.join(STAGE, 'kcm', 'VERSION'), `${version}\n`);
  const out = path.join(absoluteRoot, `kimi-code-monitor-desktop-v${version}.zip`);
  zipDirectory(STAGE, out);
  updateSha256Sums({ root: absoluteRoot });
  return out;
}

if (isMainModule(import.meta.url)) {
  const out = await buildPatch();
  console.log(`已生成 ${path.basename(out)}`);
}
