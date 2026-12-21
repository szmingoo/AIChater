export const maxChatFiles = 6;
export const maxChatFileBytes = 10 * 1024 * 1024;
export const maxChatFilesBytes = 20 * 1024 * 1024;

export function chatFilesError(files) {
  if (!files.length || files.length > maxChatFiles) return `一条消息可附加 1 到 ${maxChatFiles} 个文件。`;
  let total = 0;
  for (const { name, size } of files) {
    if (size > maxChatFileBytes) return `「${name}」超过单个附件 10 MB 的上限。`;
    total += size;
  }
  return total > maxChatFilesBytes ? '一条消息中的文件合计最多 20 MB。' : null;
}
