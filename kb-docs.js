import { unzipSync, strFromU8 } from 'fflate';
import readWorkbook from 'read-excel-file/node';

export const maxDocumentBytes = 80 * 1024 * 1024;
export const maxRenderedPages = 80;

const kinds = new Map([
  ['pdf', { kind: 'pdf', mime: 'application/pdf' }],
  ['docx', { kind: 'docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }],
  ['xlsx', { kind: 'xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }],
  ['csv', { kind: 'csv', mime: 'text/csv; charset=utf-8' }],
]);

const softChunkChars = 600;
const hardChunkChars = 1200;
const sentenceEnd = /(?<=[。！？!?；;])|\n/g;

export function documentKind(name) {
  const extension = /\.([a-z0-9]+)$/i.exec(String(name || ''))?.[1]?.toLowerCase();
  return kinds.get(extension) ?? null;
}

function cleanText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function paragraphBlocks(text, page, kind = 'paragraph') {
  const lines = cleanText(text).split('\n').map((line) => line.trim()).filter(Boolean);
  const blocks = [];
  let buffer = '';
  for (const line of lines) {
    buffer = buffer ? `${buffer}\n${line}` : line;
    if (buffer.length >= 320 || /[。！？!?；;]$/.test(line)) {
      blocks.push({ text: buffer, page, kind });
      buffer = '';
    }
  }
  if (buffer) blocks.push({ text: buffer, page, kind });
  return blocks;
}

function sectionList(headings) {
  const sections = [];
  const stack = [];
  let current = { title: '', level: 0, path: [], page: 0, blocks: [] };
  for (const item of headings) {
    if (item.heading == null) {
      current.blocks.push(...(item.blocks ?? []));
      continue;
    }
    if (current.blocks.length || current.title) sections.push(current);
    stack[item.level - 1] = item.heading;
    stack.length = item.level;
    current = {
      title: item.heading,
      level: item.level,
      path: stack.filter(Boolean),
      page: item.page,
      blocks: item.blocks,
    };
  }
  if (current.blocks.length || current.title) sections.push(current);
  return sections.filter((section) => section.title || section.blocks.length);
}

async function parsePdf(buffer, savePageImage, shouldRenderPage) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = new URL('./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs', import.meta.url).href;
  const loading = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    isEvalSupported: false,
    useSystemFonts: true,
    disableFontFace: true,
    standardFontDataUrl: new URL('./node_modules/pdfjs-dist/standard_fonts/', import.meta.url).href,
  });
  const document = await loading.promise;
  const warnings = [];
  const headings = [];
  const sizeWeights = new Map();
  let scannedPages = 0;
  for (let number = 1; number <= document.numPages; number++) {
    const page = await document.getPage(number);
    const content = await page.getTextContent();
    const lines = [];
    let current = null;
    for (const item of content.items) {
      if (typeof item.str !== 'string' || !item.str.trim()) continue;
      const size = Math.round((Math.hypot(item.transform?.[2] ?? 0, item.transform?.[3] ?? 0) || item.height || 10) * 10) / 10;
      const y = Math.round(item.transform?.[5] ?? 0);
      if (!current || Math.abs(current.y - y) > 3 || current.size !== size) {
        current = { text: '', y, size };
        lines.push(current);
      }
      current.text += item.str;
      sizeWeights.set(size, (sizeWeights.get(size) ?? 0) + item.str.length);
    }
    const textLength = lines.reduce((sum, line) => sum + line.text.trim().length, 0);
    if (textLength < 5) {
      scannedPages++;
      warnings.push(`第 ${number} 页没有可检索的文字层。`);
    }
    let bodySize = 10;
    let bestWeight = 0;
    for (const [size, weight] of sizeWeights) {
      if (weight > bestWeight) {
        bestWeight = weight;
        bodySize = size;
      }
    }
    let section = null;
    const flush = () => {
      if (section?.blocks?.length) headings.push(section);
      section = null;
    };
    for (const line of lines) {
      const text = cleanText(line.text);
      if (!text) continue;
      const short = text.length <= 80;
      const numbered = /^(?:第[一二三四五六七八九十百\d]+[章节篇部分]|[一二三四五六七八九十]+、|\d+(?:\.\d+){0,2}[.、\s])/.test(text);
      const headingLike = short && (line.size >= bodySize * 1.18 || (numbered && line.size >= bodySize * 1.02));
      if (headingLike) {
        flush();
        const level = line.size >= bodySize * 1.5 ? 1 : numbered ? Math.min(4, (text.match(/^\d+(?:\.\d+)*/)?.[0]?.split('.').length ?? 2)) : 2;
        section = { heading: text, level, page: number, blocks: [] };
      } else {
        if (!section) section = { heading: null, level: 1, page: number, blocks: [] };
        section.blocks.push(...paragraphBlocks(text, number));
      }
    }
    flush();
    if (number <= maxRenderedPages && savePageImage && (!shouldRenderPage || shouldRenderPage(number, textLength))) {
      try {
        const { createCanvas } = await import('@napi-rs/canvas');
        const { width, height } = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: Math.min(1.35, 1800 / Math.max(width, height)) });
        const canvas = createCanvas(Math.ceil(viewport.width), Math.ceil(viewport.height));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
        await savePageImage(number, canvas.toBuffer('image/jpeg', 82));
      } catch (error) {
        warnings.push(`第 ${number} 页生成页图失败：${error.message}`);
      }
    }
    page.cleanup();
  }
  if (document.numPages > maxRenderedPages) warnings.push(`文档共 ${document.numPages} 页，仅保留前 ${maxRenderedPages} 页的页图。`);
  await document.destroy();
  return { pages: document.numPages, sections: sectionList(headings), warnings, scannedPages };
}

export function decodeXml(value) {
  return String(value)
    .replace(/<w:tab\s*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\s*\/>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
}

function docxHeadingLevel(paragraph) {
  const style = /<w:pStyle\s+w:val="([^"]+)"/.exec(paragraph)?.[1] ?? '';
  const outline = /<w:outlineLvl\s+w:val="(\d+)"/.exec(paragraph)?.[1];
  const styleLevel = /(?:heading|标题)\s*([1-6])/i.exec(style)?.[1];
  const level = Number(styleLevel ?? (outline !== undefined ? Number(outline) + 1 : 0));
  return level >= 1 && level <= 6 ? level : 0;
}

function docxTableText(table) {
  const rows = [];
  for (const row of table.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
    const cells = [];
    for (const cell of row[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
      const text = decodeXml([...cell[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((match) => match[1]).join(' ')).replace(/\s+/g, ' ').trim();
      cells.push(text);
    }
    if (cells.some(Boolean)) rows.push(cells.join(' | '));
  }
  return rows.join('\n');
}

async function parseDocx(buffer) {
  const files = unzipSync(new Uint8Array(buffer));
  const main = files['word/document.xml'];
  if (!main) throw new Error('Word 文档缺少 word/document.xml。');
  const xml = strFromU8(main);
  const body = /<w:body>([\s\S]*)<\/w:body>/.exec(xml)?.[1] ?? xml;
  const headings = [];
  const stack = [];
  let section = { heading: null, level: 1, page: 0, blocks: [] };
  const flush = () => {
    if (section.blocks.length) headings.push(section);
  };
  const media = Object.keys(files).filter((path) => /^word\/media\/[^/]+$/.test(path) && !path.endsWith('/'));
  for (const match of body.matchAll(/<w:(p|tbl)\b[\s\S]*?<\/w:\1>/g)) {
    if (match[1] === 'tbl') {
      const text = docxTableText(match[0]);
      if (text) section.blocks.push({ text, page: 0, kind: 'table' });
      continue;
    }
    const paragraph = match[0];
    const text = decodeXml([...paragraph.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((item) => item[1]).join('')).trim();
    if (!text) continue;
    const level = docxHeadingLevel(paragraph);
    if (level) {
      flush();
      stack[level - 1] = text.replace(/\s+/g, ' ');
      stack.length = level;
      section = { heading: stack[level - 1], level, page: 0, blocks: [] };
    } else {
      section.blocks.push(...paragraphBlocks(text, 0));
    }
  }
  flush();
  return {
    pages: 0,
    sections: sectionList(headings),
    warnings: media.length ? [`文档包含 ${media.length} 个图片或附件，已保留原始文件但不参与文字检索。`] : [],
  };
}

function cellText(value) {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).replace(/\s+/g, ' ').trim();
}

async function parseXlsx(buffer) {
  const sheets = await readWorkbook(buffer);
  const sections = [];
  for (const { sheet, data } of sheets) {
    const rows = data.map((row) => row.map(cellText)).filter((row) => row.some(Boolean));
    if (!rows.length) continue;
    const header = rows[0].filter(Boolean).length >= 2 ? rows[0] : null;
    const bodyRows = header ? rows.slice(1) : rows;
    const blocks = [];
    if (header && !bodyRows.length) blocks.push({ text: header.join(' | '), page: 0, kind: 'table' });
    for (let offset = 0; offset < bodyRows.length; offset += 40) {
      const lines = bodyRows.slice(offset, offset + 40).map((row) => row.join(' | '));
      const text = [...(header ? [header.join(' | ')] : []), ...lines].filter(Boolean).join('\n');
      if (text) blocks.push({ text, page: 0, kind: 'table' });
    }
    sections.push({ title: sheet, level: 1, path: [sheet], page: 0, blocks });
  }
  if (!sections.length) throw new Error('Excel 中没有可读取的工作表内容。');
  return { pages: 0, sections, warnings: [] };
}

export function parseCsvRows(buffer, { strict = false } = {}) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch {
    text = new TextDecoder('gb18030').decode(buffer);
  }
  text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const delimiter = [',', '\t', ';'].map((value) => ({ value, count: (text.split('\n')[0].match(new RegExp(`\\${value}`, 'g')) ?? []).length }))
    .sort((a, b) => b.count - a.count)[0].value;
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"';
        index++;
      } else if (char === '"') quoted = false;
      else cell += char;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === delimiter) {
      row.push(cell.trim());
      cell = '';
    } else if (char === '\n') {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else cell += char;
  }
  if (strict && quoted) throw new Error('CSV 引号未闭合。');
  row.push(cell.trim());
  rows.push(row);
  return rows;
}

function parseCsv(buffer, name) {
  const rows = parseCsvRows(buffer).filter((row) => row.some(Boolean));
  if (!rows.length) throw new Error('CSV 中没有可读取的行。');
  const header = rows[0];
  const blocks = [];
  for (let offset = 1; offset < rows.length; offset += 40) {
    const lines = rows.slice(offset, offset + 40).map((cells) => cells.join(' | '));
    blocks.push({ text: [header.join(' | '), ...lines].join('\n'), page: 0, kind: 'table' });
  }
  if (!rows.slice(1).length) blocks.push({ text: header.join(' | '), page: 0, kind: 'table' });
  const title = name.replace(/\.[^.]+$/, '');
  return { pages: 0, sections: [{ title, level: 1, path: [title], page: 0, blocks }], warnings: [] };
}

export async function parseDocument({ buffer, name, savePageImage, shouldRenderPage }) {
  const type = documentKind(name);
  if (!type) throw new Error('仅支持 PDF、DOCX、XLSX 和 CSV 文件。');
  if (!buffer?.length) throw new Error('文件内容为空。');
  if (buffer.length > maxDocumentBytes) throw new Error('文件超过 80 MB 上限。');
  if (type.kind === 'pdf') return { kind: type.kind, ...(await parsePdf(buffer, savePageImage, shouldRenderPage)) };
  if (type.kind === 'docx') return { kind: type.kind, ...(await parseDocx(buffer)) };
  if (type.kind === 'xlsx') return { kind: type.kind, ...(await parseXlsx(buffer)) };
  return { kind: type.kind, ...parseCsv(buffer, name) };
}

function splitLongText(text, limit) {
  const pieces = [];
  let rest = text;
  while (rest.length > limit) {
    let cut = -1;
    for (const match of rest.slice(0, limit).matchAll(sentenceEnd)) cut = match.index + match[0].length;
    if (cut <= 0) cut = limit;
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) pieces.push(rest);
  return pieces.filter(Boolean);
}

export function chunkSections(sections) {
  const chunks = [];
  const push = (chunk) => {
    for (const text of splitLongText(chunk.text, hardChunkChars)) {
      if (text.replace(/\s/g, '').length < 2) continue;
      chunks.push({ ...chunk, text, ordinal: chunks.length });
    }
  };
  for (const section of sections) {
    const heading = section.path.filter(Boolean).join(' > ') || section.title || '';
    let current = null;
    const flush = () => {
      if (current?.text.trim()) push(current);
      current = null;
    };
    for (const block of section.blocks) {
      const text = cleanText(block.text);
      if (!text) continue;
      if (!current || current.kind !== (block.kind ?? 'paragraph')) {
        flush();
        current = { text: '', page: block.page ?? section.page ?? 0, heading, kind: block.kind ?? 'paragraph' };
      }
      if (current.text && current.text.length + text.length + 1 > softChunkChars) {
        flush();
        current = { text: '', page: block.page ?? section.page ?? 0, heading, kind: block.kind ?? 'paragraph' };
      }
      current.text = current.text ? `${current.text}\n${text}` : text;
    }
    flush();
  }
  return chunks;
}
