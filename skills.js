import { unzipSync } from 'fflate';
import { parse } from 'yaml';

const maxBundleBytes = 512 * 1024;
const maxTextBytes = 64 * 1024;
const resourceExtension = /\.(?:md|txt|csv|json|ya?ml|mdc)$/i;
const chunksToSkip = /(?:^|\/)(?:\.git|node_modules|__MACOSX)(?:\/|$)/;
const skillFile = /(?:^|\/)skill\.md$/i;

const skillTerm = '(?:skill|技能)';
const politeStart = '(?:(?:请|帮我|给我|为我|麻烦|能不能|可以|你能)\\s*){0,4}';
const makeRequest = new RegExp(`^${politeStart}(?:创建|生成|写|编写|起草|做|制作|设计|新建)[^。！？\\n]{0,100}${skillTerm}|^(?:create|generate|draft|write|make)\\b[^.?!\\n]{0,100}\\bskill\\b`, 'iu');
const installRequest = new RegExp(`^${politeStart}(?:安装|导入)[^。！？\\n]{0,100}${skillTerm}|^(?:install|import)\\b[^.?!\\n]{0,100}\\bskill\\b`, 'iu');
const confirmRequest = new RegExp(`^(?:好的[，, ]*)?${politeStart}(?:确认安装|安装(?:这个|该)${skillTerm}|就安装吧|安装吧|confirm install(?:ation)?)[。！!]?$`, 'iu');
const listRequest = new RegExp(`^${politeStart}(?:查看|列出|显示)(?:我)?(?:的)?(?:已安装的?)?${skillTerm}[。！!]?$`, 'iu');

export function chatSkillAction(prompt, hasAttachment, confirmationId) {
  if (hasAttachment) return 'import';
  if (confirmationId || confirmRequest.test(prompt)) return 'confirm';
  if (listRequest.test(prompt)) return 'list';
  if (makeRequest.test(prompt)) return 'draft';
  if (installRequest.test(prompt)) return 'request-file';
  return null;
}

export function skillSummary({ name, description, auto }) {
  return { name, description, auto };
}

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function normalizePath(value) {
  if (typeof value !== 'string' || value.length > 300) throw invalid('技能包中存在无效路径。');
  const pathname = value.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!pathname || /^(?:\/|[a-z]:)/i.test(pathname) || pathname.includes('\0') || pathname.split('/').includes('..')) {
    throw invalid('技能包中存在无效路径。');
  }
  return pathname;
}

function usefulPath(pathname) {
  return !chunksToSkip.test(pathname) && !/(?:^|\/)scripts\//i.test(pathname) && resourceExtension.test(pathname);
}

function unpack(archive) {
  if (typeof archive !== 'string' || archive.length > 1400 * 1024 || !/^[a-z\d+/]+={0,2}$/i.test(archive)) {
    throw invalid('请选择 1 MB 以内的 ZIP 或 .skill 文件。');
  }
  const zip = Buffer.from(archive, 'base64');
  if (zip.length > 1024 * 1024) throw invalid('技能压缩包最多 1 MB。');
  let entries = 0;
  let size = 0;
  try {
    const files = unzipSync(zip, { filter: ({ name, originalSize }) => {
      if (++entries > 500) throw invalid('技能包最多包含 500 个文件。');
      if (!usefulPath(normalizePath(name))) return false;
      size += originalSize;
      if (originalSize > maxTextBytes || size > maxBundleBytes) throw invalid('技能包中的文本文件过大。');
      return true;
    } });
    const decoder = new TextDecoder('utf-8', { fatal: true });
    return Object.entries(files).map(([path, bytes]) => ({ path, content: decoder.decode(bytes) }));
  } catch (error) {
    if (error.status) throw error;
    throw invalid('无法读取技能压缩包，请使用包含 UTF-8 文本的 ZIP 格式。');
  }
}

export function readSkillBundle({ archive, files }) {
  if (archive !== undefined) files = unpack(archive);
  if (!Array.isArray(files) || !files.length || files.length > 500) throw invalid('请导入包含 SKILL.md 的技能。');
  const textFiles = new Map();
  let size = 0;
  for (const file of files) {
    const path = normalizePath(file?.path);
    if (!usefulPath(path)) continue;
    if (typeof file.content !== 'string' || textFiles.has(path)) throw invalid('技能包中有无效或重复的文件。');
    const bytes = Buffer.byteLength(file.content);
    size += bytes;
    if (bytes > maxTextBytes || size > maxBundleBytes) throw invalid('技能包中的文本文件过大。');
    textFiles.set(path, file.content);
  }
  const manifests = [...textFiles.keys()].filter((path) => skillFile.test(path) && !/(?:^|\/)(?:references|assets|templates)\//i.test(path));
  if (!manifests.length) throw invalid('没有找到 SKILL.md。');
  if (manifests.length > 32) throw invalid('一次最多导入 32 个技能。');

  const names = new Set();
  return manifests.map((path) => {
    const document = textFiles.get(path).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
    const match = document.match(/^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
    if (!match) throw invalid(`${path} 缺少 YAML 头部。`);
    const metadata = readMetadata(match[1], path);
    const name = typeof metadata.name === 'string' ? metadata.name.trim().toLowerCase() : '';
    const description = typeof metadata.description === 'string' ? metadata.description.trim() : '';
    const instructions = match[2].trim();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || !description || description.length > 1024 || !instructions) {
      throw invalid(`${path} 需要有效的 name、description 和技能正文。`);
    }
    if (names.has(name)) throw invalid(`技能包含有重复名称 ${name}。`);
    names.add(name);
    const folder = path.slice(0, path.lastIndexOf('/') + 1);
    const openaiPath = `${folder}agents/openai.yaml`;
    const policy = textFiles.has(openaiPath) ? readMetadata(textFiles.get(openaiPath), openaiPath).policy : null;
    const auto = metadata['disable-model-invocation'] !== true && policy?.allow_implicit_invocation !== false;
    const resources = [...textFiles].flatMap(([filename, content]) => {
      if (!filename.startsWith(folder) || filename === path || filename === openaiPath) return [];
      const relative = filename.slice(folder.length);
      if (!/^(?:references|assets|templates)\//i.test(relative)) return [];
      return [{ path: relative, content }];
    });
    return { name, description, instructions, auto, resources };
  });
}

function readMetadata(yaml, path) {
  try {
    const data = parse(yaml, { maxAliasCount: 0 });
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // Report which imported file needs to be fixed without echoing its contents.
  }
  throw invalid(`${path} 的 YAML 格式无效。`);
}

export function skillContext({ name, instructions, resources }) {
  let remaining = 48 * 1024;
  const selected = [];
  for (const resource of resources) {
    const size = Buffer.byteLength(resource.content);
    if (size > remaining) continue;
    selected.push(resource);
    remaining -= size;
  }
  return JSON.stringify({ name, instructions, resources: selected });
}
