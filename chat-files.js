import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { createCanvas, Image } from '@napi-rs/canvas';
import { AlphaAction, ColorSpace, ImageMagick, MagickColors, MagickFormat, MagickReadSettings,
  ResourceLimits, initializeImageMagick } from '@imagemagick/magick-wasm';
import { fileTypeFromBuffer } from 'file-type';
import { strFromU8, unzipSync } from 'fflate';
import { decodeXml, parseDocument } from './kb-docs.js';

const rasterFormats = new Map([
  ...'arw avif bmp cr2 cr3 dds dng exr gif heic heif ico j2c jng jp2 jpc jxl nef orf pbm pcx pef pgm pnm ppm psd raf rw2 sr2 tga tiff webp xcf'.split(' ')
    .map((ext) => [ext, ext.toUpperCase()]),
  ['apng', MagickFormat.Png], ['cur', MagickFormat.Ico], ['jpg', MagickFormat.Jpeg], ['jpeg', MagickFormat.Jpeg],
  ['j2k', MagickFormat.J2k], ['png', MagickFormat.Png], ['tif', MagickFormat.Tiff], ['svg', MagickFormat.Svg],
]);
const legacyText = /\.(?:csv|tsv|txt|md|log|srt|vtt|json|jsonl|xml|html?|css|ini|toml|ya?ml)$/i;
const zippedDocuments = new Set(['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp']);
const svgRoot = /^\s*(?:<\?xml\b[^?]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>]*>\s*)?<svg(?=\s|>)/i;
let decoder;

export const chatFileKey = (id) => `chat-files/${id}`;

export function legacyInlineImage(mime) {
  return mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp';
}

function readText(buffer, allowLegacy = false) {
  const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? 'utf-16le'
    : buffer[0] === 0xfe && buffer[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
  } catch {
    if (!allowLegacy || encoding !== 'utf-8') return '';
    try { text = new TextDecoder('gb18030', { fatal: true }).decode(buffer); } catch { return ''; }
  }
  return /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/.test(text) ? '' : text.trim();
}

async function modelImage(buffer, format) {
  if (format === MagickFormat.Svg) {
    const image = new Image(1600, 1600);
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = buffer;
    });
    const canvas = createCanvas(image.width, image.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    return canvas.toBuffer('image/jpeg', 90);
  }
  decoder ??= (async () => {
    const wasm = await readFile(new URL(import.meta.resolve('@imagemagick/magick-wasm/magick.wasm')));
    await initializeImageMagick(wasm);
    ResourceLimits.width = 16000n;
    ResourceLimits.height = 16000n;
    ResourceLimits.area = 30_000_000n;
    ResourceLimits.memory = 256n * 1024n * 1024n;
    ResourceLimits.maxMemoryRequest = ResourceLimits.memory;
    ResourceLimits.disk = 0n;
  })().catch((error) => { decoder = undefined; throw error; });
  await decoder;
  const settings = new MagickReadSettings({ format, frameIndex: 0, frameCount: 1 });
  return ImageMagick.read(buffer, settings, (image) => {
    image.autoOrient();
    const scale = Math.min(1, 1600 / Math.max(image.width, image.height));
    if (scale < 1) image.resize(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
    image.colorSpace = ColorSpace.sRGB;
    image.backgroundColor = MagickColors.White;
    image.alpha(AlphaAction.Remove);
    image.strip();
    image.quality = 90;
    return image.write(MagickFormat.Jpeg, (bytes) => Buffer.from(bytes));
  });
}

async function classify(file) {
  const buffer = file.buffer;
  const uncompressedTga = buffer.length >= 18 && buffer[1] === 0 && (buffer[2] === 2 || buffer[2] === 3)
    && [8, 16, 24, 32].includes(buffer[16])
    && 18 + buffer[0] + buffer.readUInt16LE(12) * buffer.readUInt16LE(14) * buffer[16] / 8 === buffer.length;
  if (uncompressedTga || buffer.toString('latin1', Math.max(0, buffer.length - 18)) === 'TRUEVISION-XFILE.\0') {
    return { ...file, format: MagickFormat.Tga };
  }
  const detected = await fileTypeFromBuffer(file.buffer).catch(() => undefined);
  const suffix = /\.([^.]+)$/.exec(file.name)?.[1].toLowerCase();
  let svg = file.buffer;
  if (detected?.ext === 'gz' && suffix === 'svgz') {
    try { svg = gunzipSync(svg, { maxOutputLength: 5 * 1024 * 1024 }); } catch { return { ...file }; }
  }
  if ((!detected || detected.ext === 'xml' || svg !== file.buffer) && svgRoot.test(svg.subarray(0, 4096).toString('utf8'))) {
    return { ...file, imageBuffer: svg, format: MagickFormat.Svg };
  }
  const ext = detected?.ext === 'zip' && zippedDocuments.has(suffix) ? suffix : detected?.ext;
  const format = rasterFormats.get(ext) ?? (!detected && suffix !== 'svg' ? rasterFormats.get(suffix) : undefined);
  return { ...file, ext, format };
}

export function officeZip(buffer, keep = () => false) {
  let expanded = 0;
  return unzipSync(buffer, { filter({ name, originalSize }) {
    expanded += originalSize;
    if (expanded > 80 * 1024 * 1024) throw new Error('文档解压后超过 80 MB。');
    return keep(name);
  } });
}

function presentationText(buffer) {
  const slides = officeZip(buffer, (name) => /^ppt\/slides\/slide\d+\.xml$/.test(name));
  return Object.entries(slides).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }))
    .flatMap(([path, xml]) => {
      const lines = [...strFromU8(xml).matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((match) => decodeXml(match[1]));
      return lines.length ? [`[第 ${path.match(/(\d+)\.xml$/)[1]} 页]`, ...lines] : [];
    }).join('\n');
}

async function documentText({ buffer, ext }, savePageImage, shouldRenderPage) {
  if (ext === 'pptx') return { text: presentationText(buffer) };
  if (['odt', 'ods', 'odp'].includes(ext)) {
    const content = officeZip(buffer, (name) => name === 'content.xml')['content.xml'];
    const xml = content ? strFromU8(content) : '';
    return { text: decodeXml(xml.replace(/<\/(?:text:[ph]|table:table-row)>/g, '\n')
      .replace(/<\/table:table-cell>/g, '\t')).trim() };
  }
  if (ext === 'docx' || ext === 'xlsx') officeZip(buffer);
  const { sections, scannedPages } = await parseDocument({ buffer, name: `attachment.${ext}`, savePageImage, shouldRenderPage });
  const text = sections.filter(({ blocks }) => blocks.length).flatMap(({ title, page, blocks }) => [
    page ? `[第 ${page} 页] ${title}` : title, ...blocks.map((block) => block.text),
  ]).filter(Boolean).join('\n').trim();
  return { text, scannedPages };
}

export async function readChatFiles(files, vision) {
  const classified = await Promise.all(files.map(classify));
  const result = [];
  let scanPagesLeft = Math.min(3, 6 - classified.filter(({ format }) => format).length);
  for (const file of classified) {
    const { id, name, ext, format, buffer, imageBuffer } = file;
    const attachment = { id, name, images: [] };
    result.push(attachment);
    if (format) {
      try {
        const preview = await modelImage(imageBuffer ?? buffer, format);
        attachment.preview = preview;
        if (vision) attachment.images.push({ buffer: preview });
        else attachment.readIssue = '当前模型未启用视觉输入。';
      } catch {
        attachment.readIssue = '无法解码此图片，请尝试转换为 PNG 或 JPEG。';
      }
      continue;
    }
    try {
      const kind = ext ?? (/\.csv$/i.test(name) ? 'csv' : undefined);
      if (kind === 'pdf' || kind === 'csv' || zippedDocuments.has(kind)) {
        const { text, scannedPages } = await documentText({ buffer, ext: kind },
          vision ? (page, image) => { attachment.images.push({ page, buffer: image }); scanPagesLeft--; } : undefined,
          (_page, textLength) => textLength < 5 && scanPagesLeft > 0,
        );
        attachment.text = text;
        attachment.unreadPages = (scannedPages ?? 0) - attachment.images.length;
        if (attachment.unreadPages) attachment.readIssue = vision ? `有 ${attachment.unreadPages} 页扫描内容未读取。`
          : '部分页面是扫描件，需要启用视觉输入。';
      } else if (!kind || kind === 'rtf' || kind === 'xml') {
        attachment.text = readText(buffer, legacyText.test(name));
      }
      if (!attachment.text && !attachment.images.length && !attachment.readIssue) {
        attachment.readIssue = buffer.length ? '当前无法提取此文件的内容。' : '此文件为空。';
      }
    } catch {
      attachment.readIssue = '文件内容无法解析，可能已损坏、加密或超出解析上限。';
    }
  }
  return result;
}
