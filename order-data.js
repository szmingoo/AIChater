import readWorkbook from 'read-excel-file/node';
import { maxDocumentBytes } from './kb-docs.js';
import { traceSpan } from './tracing.js';

const columns = {
  id: ['订单号', '订单编号', '订单ID', '序号', 'order_id'],
  store: ['门店', '门店名称', '店铺', '店铺名称', 'store'],
  time: ['下单时间', '下单日期', '订单日期', '订单时间', '日期', 'order_date'],
  name: ['订单名称', '商品名称', '商品', '产品名称', 'product'],
  status: ['订单状态', '状态', 'status'],
};

function cell(value) {
  return value instanceof Date ? value.toISOString().slice(0, 19).replace('T', ' ') : String(value ?? '').trim();
}

export function orderRows(sheets) {
  const results = new Map();
  for (const { data } of sheets) {
    const header = data.findIndex((row) => columns.id.some((name) => row.map(cell).includes(name))
      && columns.store.some((name) => row.map(cell).includes(name)));
    if (header < 0) continue;
    const names = data[header].map(cell);
    const indexes = Object.fromEntries(Object.entries(columns).map(([key, namesForField]) =>
      [key, names.findIndex((name) => namesForField.includes(name))]));
    for (const row of data.slice(header + 1)) {
      const order = Object.fromEntries(Object.entries(indexes).map(([key, index]) => [key, cell(row[index])]));
      if (!order.id || !order.store) continue;
      if (results.has(order.id.toLowerCase())) throw new Error('订单表含重复编号，请使用能唯一定位订单的表格。');
      results.set(order.id.toLowerCase(), order);
    }
  }
  if (!results.size) throw new Error('订单表缺少可用数据，请检查序号或订单号、门店等表头。');
  return [...results.values()];
}

export function orderSource(store, userId, config, scopes, prompt) {
  const bases = store.knowledgeBases(userId).filter(({ status }) => status === 'ready');
  const orders = /订单|下单|\border/i;
  const candidates = bases.flatMap((base) => {
    const selected = scopes.filter(({ kbId }) => kbId === base.id);
    if (scopes.length && !selected.length) return [];
    return store.kbDocuments(base.id).filter((doc) => doc.kind === 'xlsx' && doc.status === 'ready'
      && (!selected.length || selected.some(({ folderIds }) => !folderIds || folderIds.includes(doc.folderId))))
      .map((doc) => ({ kbId: base.id, kbName: base.name, docId: doc.id, docName: doc.name }));
  });
  const named = candidates.filter(({ docName }) => prompt.includes(docName) || prompt.includes(docName.replace(/\.xlsx$/i, '')));
  const inNamedBase = candidates.filter(({ kbName }) => prompt.includes(kbName));
  const configured = candidates.find(({ kbId, docId }) => kbId === config?.kbId && docId === config?.documentId);
  const available = named.length ? named : inNamedBase.length ? inNamedBase : configured ? [configured]
    : candidates.filter(({ kbName, docName }) => scopes.length || orders.test(kbName) || orders.test(docName));
  if (!available.length) throw new Error('知识库里没有可用的 Excel 订单表。');
  if (available.length > 1) throw new Error('找到多份订单表，请在问题中写明要查询的文件名。');
  return available[0];
}

export function orderReader(store, images) {
  const cache = new Map();
  return async (userId, kbId, documentId) => {
    if (!store.knowledgeBase(kbId, userId)) throw new Error('订单知识库不可用。');
    const document = store.kbDocument(kbId, documentId);
    if (!document || document.kind !== 'xlsx' || document.status !== 'ready') {
      throw new Error('请选择已处理完成的 Excel 订单表。');
    }
    const cached = cache.get(document.id);
    if (cached?.version === document.updatedAt) return cached.rows;
    const buffer = await traceSpan('从对象存储读取订单表', 'storage', () => images.readObject(document.objectKey, maxDocumentBytes));
    const rows = await traceSpan('解析订单表', 'tool', async () => orderRows(await readWorkbook(buffer)));
    if (cache.size >= 8) cache.delete(cache.keys().next().value);
    cache.set(document.id, { version: document.updatedAt, rows });
    return rows;
  };
}
