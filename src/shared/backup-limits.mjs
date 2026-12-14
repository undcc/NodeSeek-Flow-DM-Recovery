export const BACKUP_FILE_LIMIT = 64 * 1024 * 1024;
export const BACKUP_SET_LIMIT = 256 * 1024 * 1024;
export function storageFailure(error) {
  if (
    error?.code === 'storage_full' ||
    !/quota|disk (?:is )?full|storage (?:is )?full|no space left|not enough (?:disk )?space|磁盘空间不足|存储空间不足/i.test(
      String(error?.name) + ' ' + String(error?.message ?? error)
    )
  )
    return error;
  const detail = String(error?.message || '');
  const advice = detail.startsWith('本地存储空间不足，')
    ? detail.slice('本地存储空间不足，'.length)
    : '请释放空间后重试，勿清除扩展或脚本数据';
  return Object.assign(Error('本地存储空间不足，' + advice), { code: 'storage_full' });
}
