import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import readWorkbook from 'read-excel-file/node';
import { dataDirectory, openKnowledge } from './knowledge.js';
import { embedTexts, embeddingModel } from './providers.js';

async function readSpreadsheet(file) {
  const workbook = basename(file);
  const passages = [];
  for (const { sheet, data } of await readWorkbook(file)) {
    const header = data.findIndex((row) => ['序号', '话术类别', '话术内容', '适用场景'].every((label) => row.includes(label)));
    if (header < 0) continue;
    const [serial, group, text, context] = ['序号', '话术类别', '话术内容', '适用场景'].map((column) => data[header].indexOf(column));
    for (const [index, cells] of data.entries()) {
      if (index <= header || !/^\d+$/.test(String(cells[serial]))) continue;
      const category = cells[group];
      const wording = cells[text];
      const scenario = cells[context] ?? '';
      if (typeof category !== 'string' || typeof wording !== 'string') {
        throw new Error(`${sheet} 第 ${index + 1} 行缺少话术类别或话术内容。`);
      }
      passages.push({ workbook, sheet, row: index + 1, category, wording, scenario });
    }
  }
  if (!passages.length) throw new Error('没有找到包含「序号」「话术类别」「话术内容」「适用场景」的有效话术行。');

  for (let offset = 0; offset < passages.length; offset += 12) {
    const batch = passages.slice(offset, offset + 12);
    const vectors = await embedTexts(batch.map(({ category, wording, scenario }) =>
      `调解话术｜类别：${category}\n适用场景：${scenario}\n话术：${wording}`));
    batch.forEach((passage, index) => { passage.embedding = vectors[index]; });
  }
  return passages;
}

function readLegacyVectors() {
  const db = new DatabaseSync(join(dataDirectory, 'knowledge.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare(`SELECT workbook, sheet, row_number AS row, category, wording, scenario, embedding
      FROM passages WHERE model = ? ORDER BY workbook, sheet, row_number`).all(embeddingModel);
    if (!rows.length) throw new Error('原 SQLite 知识库没有当前模型的向量。');
    return rows.map(({ embedding, ...passage }) => {
      const bytes = Buffer.from(embedding);
      if (!bytes.length || bytes.length % 4) throw new Error('原 SQLite 知识库存在无效向量。');
      const vector = Array.from({ length: bytes.length / 4 }, (_, index) => bytes.readFloatLE(index * 4));
      if (!vector.every(Number.isFinite)) throw new Error('原 SQLite 知识库存在无效向量。');
      return { ...passage, embedding: vector };
    });
  } finally {
    db.close();
  }
}

try {
  const argument = process.argv[2];
  const file = argument || process.env.RAG_WORKBOOK || 'D:/LenovoQMDownload/基层矛盾纠纷调解通用话术.xlsx';
  const passages = argument === '--from-sqlite' ? readLegacyVectors() : await readSpreadsheet(file);
  const count = await openKnowledge().replace(passages);
  console.log(`已向 Milvus 导入 ${count} 条话术（${embeddingModel}）。`);
} catch (error) {
  console.error(`导入调解话术失败：${error.message}`);
  process.exitCode = 1;
}
