import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
export const output = resolve(root, 'dist/NodeSeek-Private-Message-Recovery.user.js');

export async function bundle() {
  const read = name => readFile(resolve(root, name), 'utf8');
  const { version } = JSON.parse(await read('package.json'));
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid version');
  const license = await read('LICENSE');
  const css = await read('src/recovery.css');
  const result = await build({
    absWorkingDir: root,
    entryPoints: ['src/entry.mjs'],
    bundle: true,
    charset: 'utf8',
    target: ['chrome110', 'firefox115'],
    format: 'iife',
    globalName: 'NodeSeekPrivateMessageRecovery',
    minify: false,
    legalComments: 'inline',
    sourcemap: false,
    metafile: true,
    write: false
  });
  if (Object.keys(result.metafile.inputs).some(path => !/^src\/(?:shared\/)?[\w-]+\.mjs$/.test(path))) {
    throw Error('Unexpected dependency');
  }

  return `// ==UserScript==
// @name         NodeSeek Flow - 历史私信找回
// @name:zh-CN NodeSeek Flow - 历史私信找回
// @name:zh-TW NodeSeek Flow - 历史私信找回
// @name:zh-HK NodeSeek Flow - 历史私信找回
// @name:zh NodeSeek Flow - 历史私信找回
// @name:en NodeSeek Flow - 历史私信找回
// @namespace    nodeseek-flow-private-recovery
// @version      ${version}
// @description  一键找回 NodeSeek 历史私信，支持暂停、断点续查、进度显示和导出备份。建议搭配 NodeSeek Flow 使用，实现历史会话查看、私信正文搜索及聊天记录迁移。
// @description:zh-CN 一键找回当前账号仍可读取的 NodeSeek 历史私信，支持暂停、断点续查和下载备份。搭配 NodeSeek Flow 可搜索私信正文和迁移聊天记录。
// @description:zh-TW 找回目前帳號仍可讀取的 NodeSeek 歷史私訊，支援暫停、接續查找及下載備份。搭配 NodeSeek Flow 可搜尋私訊內容及移轉聊天記錄。
// @description:zh-HK 找回目前帳戶仍可讀取的 NodeSeek 歷史私訊，支援暫停、繼續查找及下載備份。配合 NodeSeek Flow 可搜尋私訊內容及轉移聊天記錄。
// @description:zh 找回当前账号仍可读取的 NodeSeek 历史私信，支持暂停、续查和下载备份。搭配 NodeSeek Flow 可搜索正文和迁移聊天记录。
// @description:en Find and download older NodeSeek conversations your account can still access. Pause and resume anytime. Import the backup into NodeSeek Flow to search messages or move them to another device.
// @match        https://www.nodeseek.com/notification*
// @match        https://nodeseek.com/notification*
// @run-at       document-idle
// @noframes
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM.deleteValue
// @grant        GM.addStyle
// @grant        unsafeWindow
// @license      MIT
// ==/UserScript==
/*
${license.trimEnd()}
*/
${result.outputFiles[0].text}
GM.addStyle(${JSON.stringify(css)});
NodeSeekPrivateMessageRecovery.startPrivateMessageRecovery(window, GM, unsafeWindow)
  .catch(() => console.error('私信找回初始化失败，请检查脚本权限和本地存储。'));
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await mkdir(resolve(root, 'dist'), { recursive: true });
  await writeFile(output, await bundle());
  console.log('Built dist/NodeSeek-Private-Message-Recovery.user.js');
}
