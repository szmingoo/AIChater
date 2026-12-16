const maxBundleBytes = 512 * 1024;
const maxTextBytes = 64 * 1024;
const archiveFile = /\.(?:zip|skill)$/i;

function base64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('无法读取技能压缩包。'));
    reader.onload = () => resolve(reader.result.split(',', 2)[1]);
    reader.readAsDataURL(file);
  });
}

export function skillAttachment(files, isFolder) {
  if (isFolder) {
    const label = files[0].webkitRelativePath.split('/', 1)[0];
    const textFiles = files.filter(({ name, webkitRelativePath }) => /\.(?:md|txt|csv|json|ya?ml|mdc)$/i.test(name)
      && !/(?:^|\/)(?:scripts|node_modules|\.git|__MACOSX)(?:\/|$)/i.test(webkitRelativePath));
    const size = textFiles.reduce((total, file) => total + file.size, 0);
    if (!textFiles.some((file) => /^skill\.md$/i.test(file.name))) throw new Error('请选择包含 SKILL.md 的技能文件夹。');
    if (size > maxBundleBytes || textFiles.length > 500 || textFiles.some((file) => file.size > maxTextBytes)) {
      throw new Error('所选技能中的文本文件过大或过多。');
    }
    return { label, files: textFiles, isFolder };
  }

  const [file] = files;
  if (archiveFile.test(file.name)) {
    if (file.size > 1024 * 1024) throw new Error('技能压缩包最多 1 MB。');
  } else {
    if (!/\.md$/i.test(file.name)) throw new Error('请选择 SKILL.md、ZIP 或 .skill 文件。');
    if (file.size > maxTextBytes) throw new Error('SKILL.md 最多 64 KB。');
  }
  return { label: file.name, files, isFolder };
}

export async function readSkillAttachment({ files, isFolder }) {
  if (!isFolder && archiveFile.test(files[0].name)) return { archive: await base64(files[0]) };
  const entries = await Promise.all(files.map(async (file) => ({
    path: isFolder ? file.webkitRelativePath : 'SKILL.md',
    content: await file.text(),
  })));
  return { files: entries };
}
