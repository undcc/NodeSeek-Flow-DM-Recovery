import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Script } from 'node:vm';
import { bundle, output } from './build.mjs';

const code = await readFile(output, 'utf8');
assert(code === await bundle(), 'Rebuild the userscript from the current source first');
new Script(code);
const header = code.split('// ==/UserScript==')[0];
const values = key => Array.from(header.matchAll(new RegExp('^// +@' + key + ' +(.+)$', 'gm')), m => m[1]);
// Keep the installation identity stable across localized display names.
assert.deepEqual(values('name'), ['NodeSeek 私信找回']);
for (const locale of ['zh-CN', 'zh-TW', 'zh-HK', 'zh', 'en']) {
  assert.deepEqual(values('name:' + locale), ['NodeSeek Flow - 历史私信找回']);
}
assert.deepEqual(values('namespace'), ['nodeseek-flow-private-recovery']);
assert.deepEqual(values('match'), [
  'https://www.nodeseek.com/notification*',
  'https://nodeseek.com/notification*'
]);
assert.deepEqual(values('grant'), ['GM.getValue', 'GM.setValue', 'GM.deleteValue', 'GM.addStyle', 'unsafeWindow']);
assert(!/^\/\/ +@(?:require|resource|connect|include|updateURL|downloadURL)\b/m.test(header));
assert(code.includes('Permission is hereby granted'));
assert(!code.includes('sourceMappingURL'));
assert(Buffer.byteLength(code) < 2_000_000);
console.log('Verified SHA-256', createHash('sha256').update(code).digest('hex'));
