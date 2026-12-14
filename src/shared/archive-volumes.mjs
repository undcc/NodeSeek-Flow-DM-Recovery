import { BACKUP_FILE_LIMIT, BACKUP_SET_LIMIT } from './backup-limits.mjs';

const volumeBytes = 60 * 1024 * 1024;
const volumeTag = 'nodeseek-flow-volume';
const volumeHash = async (bytes) =>
  Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
    b.toString(16).padStart(2, '0')
  ).join('');
export async function archiveParts(text, kind) {
  const raw = new Blob([text]);
  if (raw.size > BACKUP_SET_LIMIT) throw Error('本次备份超过 256 MiB 分卷处理上限，原数据已保留');
  if (raw.size <= BACKUP_FILE_LIMIT) return [];
  const bytes = new Uint8Array(await raw.arrayBuffer()),
    id = await volumeHash(bytes),
    count = Math.ceil(bytes.length / volumeBytes),
    parts = [];
  for (let index = 0; index < count; index++) {
    const chunk = bytes.subarray(index * volumeBytes, (index + 1) * volumeBytes);
    const header = {
      format: volumeTag,
      version: 1,
      kind,
      id,
      total: bytes.length,
      count,
      index,
      sha256: await volumeHash(chunk),
    };
    parts.push({
      suffix: '.' + id.slice(0, 10) + '.' + (index + 1) + '-of-' + count + '.nsfpart',
      blob: new Blob([JSON.stringify(header) + '\n', chunk], { type: 'application/octet-stream' }),
    });
  }
  return parts;
}
const archiveWindows = new WeakMap();
export function closeArchiveParts(doc) {
  archiveWindows.get(doc)?.();
}
export async function saveArchive(doc, text, name, kind, single, active) {
  const parts = await archiveParts(text, kind);
  if (!active()) return 0;
  if (!parts.length) {
    await single(text, name);
    return 1;
  }
  closeArchiveParts(doc);
  const win = doc.defaultView,
    dialog = doc.createElement('dialog'),
    links = [];
  dialog.setAttribute('aria-label', '分卷下载');
  dialog.style.cssText =
    'background:var(--flow-panel,Canvas);color:var(--flow-text,CanvasText);border:1px solid #94a3b8;border-radius:10px;padding:20px;width:min(360px,90vw);margin:auto';
  const note = doc.createElement('p');
  note.textContent =
    '已发起 ' + parts.length + ' 个分卷下载。如有遗漏，点击对应分卷补下。导入时请同时选择全部分卷。';
  dialog.append(note);
  const close = () => {
    if (archiveWindows.get(doc) !== close) return;
    archiveWindows.delete(doc);
    win.removeEventListener('pagehide', close);
    dialog.remove();
    win.setTimeout(() => links.forEach((a) => win.URL.revokeObjectURL(a.href)), 30000);
  };
  archiveWindows.set(doc, close);
  try {
    parts.forEach(({ suffix, blob }, i) => {
      const a = doc.createElement('a');
      a.download = name.replace(/\.json$/i, '') + suffix;
      a.href = win.URL.createObjectURL(blob);
      a.textContent = '下载第 ' + (i + 1) + ' 卷 · ' + (blob.size / 1048576).toFixed(1) + ' MiB';
      a.style.cssText = 'display:block;padding:6px 0;text-decoration:underline;color:inherit';
      links.push(a);
      dialog.append(a);
    });
    const done = doc.createElement('button');
    done.type = 'button';
    done.textContent = '关闭';
    done.onclick = () => dialog.close();
    dialog.append(done);
    dialog.addEventListener('close', close, { once: true });
    win.addEventListener('pagehide', close);
    doc.body.append(dialog);
    dialog.showModal();
    for (const link of links) link.click();
    return links.length;
  } catch (e) {
    close();
    throw e;
  }
}
