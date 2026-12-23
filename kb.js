import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseDocument, chunkSections, maxDocumentBytes } from './kb-docs.js';
import { embedTexts, embeddingModel, summarizeKnowledgeDocument } from './providers.js';
import { traceSpan } from './tracing.js';

const queryPrefix = '为这个句子生成表示以用于检索相关文章：';
const vectorHits = 40;
const defaultLimit = 8;
const kbModelFilter = `model == ${JSON.stringify(embeddingModel)}`;

function milvusFilter(scopes) {
  const parts = [];
  for (const scope of scopes) {
    const kb = `kbId == ${JSON.stringify(scope.kbId)}`;
    if (Array.isArray(scope.folderIds)) {
      if (!scope.folderIds.length) continue;
      parts.push(`(${kb} && folderId in ${JSON.stringify(scope.folderIds)})`);
    } else {
      parts.push(kb);
    }
  }
  return parts.length ? `(${parts.join(' || ')}) && ${kbModelFilter}` : null;
}

function chunkKey(docId, ordinal, text) {
  const hash = createHash('sha256').update(`${docId}:${ordinal}:${text.slice(0, 48)}`).digest('hex');
  return `kb_${hash}`;
}

function tokenize(text) {
  const tokens = [];
  const lower = String(text || '').toLowerCase();
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9._-]*/g)) tokens.push(match[0]);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) tokens.push(run);
    for (let index = 0; index < run.length - 1; index++) tokens.push(run.slice(index, index + 2));
  }
  return tokens;
}

function uniqueTokens(text) {
  return [...new Set(tokenize(text))];
}

function keywordRank(queryTokens, chunks) {
  if (!queryTokens.length || !chunks.length) return new Map();
  const wanted = new Set(queryTokens);
  const entries = chunks.map((chunk) => {
    const tokens = tokenize(`${chunk.heading}\n${chunk.text}`);
    const frequencies = new Map();
    for (const token of tokens) {
      if (wanted.has(token)) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    }
    return { chunk, length: tokens.length, frequencies };
  });
  const total = entries.length;
  const average = entries.reduce((sum, entry) => sum + entry.length, 0) / total || 1;
  const documentFrequency = new Map();
  for (const entry of entries) {
    for (const token of entry.frequencies.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const k1 = 1.2;
  const b = 0.75;
  const scored = entries.map((entry) => {
    let score = 0;
    for (const token of queryTokens) {
      const frequency = entry.frequencies.get(token) ?? 0;
      if (!frequency) continue;
      const df = documentFrequency.get(token) ?? 0;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      score += idf * (frequency * (k1 + 1)) / (frequency + k1 * (1 - b + b * entry.length / average));
    }
    if (entry.chunk.heading) {
      const heading = entry.chunk.heading.toLowerCase();
      if (queryTokens.some((token) => heading.includes(token))) score += 1.5;
    }
    return { chunk: entry.chunk, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
  const best = scored[0]?.score || 1;
  return new Map(scored.slice(0, 200).map(({ chunk, score }) => [chunk.chunkId, score / best]));
}

export function openKnowledgeBase(store, images) {
  const endpoint = (process.env.MILVUS_URL || 'http://127.0.0.1:19530').replace(/\/+$/, '');
  const dbName = process.env.MILVUS_DB || 'default';
  const collection = process.env.MILVUS_KB_COLLECTION || 'aichat_kb_chunks';
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.MILVUS_TOKEN) headers.Authorization = `Bearer ${process.env.MILVUS_TOKEN}`;
  let collectionPromise = null;
  let loaded = false;
  let dimension = 0;
  let chain = Promise.resolve();
  const queued = new Set();
  const deletingDocs = new Set();
  const deletingBases = new Set();

  async function request(operation, body, timeout = 15_000) {
    let response;
    try {
      response = await fetch(`${endpoint}/v2/vectordb/${operation}`, {
        method: 'POST', headers, body: JSON.stringify({ dbName, ...body }), signal: AbortSignal.timeout(timeout),
      });
    } catch (error) {
      throw new Error('无法连接 Milvus 向量数据库。', { cause: error });
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.code !== 0) {
      throw Object.assign(new Error(`Milvus ${operation}：${result.message || response.status}`), { milvusCode: result.code });
    }
    return result.data;
  }

  async function loadCollection() {
    if (loaded) return;
    await request('collections/load', { collectionName: collection }, 60_000);
    for (let attempt = 0; ; attempt++) {
      const state = await request('collections/get_load_state', { collectionName: collection });
      if (state?.loadState === 'LoadStateLoaded' || state?.state === 'Loaded') break;
      if (attempt >= 30) throw new Error('Milvus 知识库集合加载超时。');
      await delay(1000);
    }
    loaded = true;
  }

  async function ensureCollection(dim) {
    dimension = dim;
    collectionPromise ??= (async () => {
      let description;
      try {
        description = await request('collections/describe', { collectionName: collection });
      } catch (error) {
        if (error.milvusCode !== 100) throw error;
      }
      if (description) {
        const fields = description.fields ?? description.schema?.fields ?? [];
        const field = fields.find(({ name, fieldName }) => (name ?? fieldName) === 'embedding');
        const existing = Number(field?.elementTypeParams?.dim ?? field?.params?.dim ?? field?.dim ?? 0);
        if (existing && existing !== dim) {
          throw new Error(`知识库索引是 ${existing} 维，当前嵌入模型输出 ${dim} 维，请清空知识库后重新上传。`);
        }
        await loadCollection();
        return;
      }
      await request('collections/create', {
        collectionName: collection,
        schema: {
          autoId: false,
          enableDynamicField: false,
          fields: [
            { fieldName: 'chunkId', dataType: 'VarChar', isPrimary: true, elementTypeParams: { max_length: '80' } },
            { fieldName: 'kbId', dataType: 'VarChar', elementTypeParams: { max_length: '64' } },
            { fieldName: 'docId', dataType: 'VarChar', elementTypeParams: { max_length: '64' } },
            { fieldName: 'folderId', dataType: 'VarChar', elementTypeParams: { max_length: '64' } },
            { fieldName: 'page', dataType: 'Int64' },
            { fieldName: 'heading', dataType: 'VarChar', elementTypeParams: { max_length: '1024' } },
            { fieldName: 'kind', dataType: 'VarChar', elementTypeParams: { max_length: '32' } },
            { fieldName: 'model', dataType: 'VarChar', elementTypeParams: { max_length: '512' } },
            { fieldName: 'embedding', dataType: 'FloatVector', elementTypeParams: { dim: String(dim) } },
          ],
        },
        indexParams: [{ fieldName: 'embedding', metricType: 'COSINE', params: { index_type: 'FLAT' } }],
      }, 60_000);
      loaded = false;
      await loadCollection();
    })().catch((error) => {
      collectionPromise = null;
      loaded = false;
      throw error;
    });
    return collectionPromise;
  }

  async function deleteVectors(filter) {
    try {
      await ensureLoadedForSearch();
      await request('entities/delete', { collectionName: collection, filter });
    } catch (error) {
      if (error.milvusCode !== 100) throw error;
    }
  }

  async function ensureLoadedForSearch() {
    if (loaded) return;
    try {
      await request('collections/describe', { collectionName: collection });
    } catch (error) {
      if (error.milvusCode === 100) return;
      throw error;
    }
    await loadCollection();
  }

  async function searchVectors(vector, filter, limit = vectorHits) {
    try {
      await ensureLoadedForSearch();
      return await request('entities/search', {
        collectionName: collection,
        data: [Array.from(vector)],
        annsField: 'embedding',
        filter,
        limit,
        outputFields: ['chunkId', 'kbId', 'docId', 'folderId', 'page', 'heading', 'kind'],
        consistencyLevel: 'Strong',
      }, 20_000);
    } catch (error) {
      if (error.milvusCode === 100) return [];
      throw error;
    }
  }

  function scopeDocuments(scopes) {
    const documents = [];
    const folders = new Map();
    for (const scope of scopes) {
      const folderList = store.folders(scope.kbId);
      for (const folder of folderList) folders.set(`${scope.kbId}:${folder.id}`, folder.name);
      for (const document of store.kbDocuments(scope.kbId)) {
        if (Array.isArray(scope.folderIds) && !scope.folderIds.includes(document.folderId ?? '')) continue;
        documents.push({ ...document, kbName: scope.kbName, folderName: folders.get(`${scope.kbId}:${document.folderId}`) ?? '' });
      }
    }
    return documents;
  }

  function outlineFor(document) {
    return (document.outline ?? []).map(({ title, page }) => ({ title, page }));
  }

  function wikiContext(scopes, query = '') {
    const documents = scopeDocuments(scopes).filter((document) => document.status === 'ready');
    if (!documents.length) return '';
    const mentioned = documents.filter(({ name }) => name && query.includes(name.replace(/\.[^.]+$/, '')));
    const selected = (mentioned.length ? mentioned : documents).slice(0, 6);
    const limit = 3200;
    let used = 0;
    const blocks = [];
    for (const document of selected) {
      const outline = outlineFor(document).slice(0, 12)
        .map(({ title, page }, index) => `${index + 1}. ${title}${page ? `（第 ${page} 页）` : ''}`).join('\n');
      const glossary = (document.glossary ?? []).slice(0, 6)
        .map(({ term, definition }) => `- ${term}：${definition}`).join('\n');
      const block = `《${document.name}》\n摘要：${document.summary || '（暂无摘要）'}${outline ? `\n目录：\n${outline}` : ''}${glossary ? `\n术语：\n${glossary}` : ''}`;
      if (used + block.length > limit) break;
      used += block.length;
      blocks.push(block);
    }
    return blocks.join('\n\n');
  }

  function wikiSources(scopes, query = '') {
    return scopeDocuments(scopes)
      .filter((document) => document.status === 'ready' && document.summary)
      .filter((document) => !query || query.includes(document.name.replace(/\.[^.]+$/, '')) || wantsOverview(query))
      .slice(0, 4)
      .map((document) => ({
        chunkId: document.outline?.[0]?.chunkId ?? null,
        kbId: document.kbId,
        kbName: document.kbName,
        docId: document.id,
        docName: document.name,
        folderId: document.folderId ?? '',
        page: document.outline?.[0]?.page ?? 0,
        heading: '文档摘要',
        kind: 'wiki',
        text: `${document.summary}${document.outline?.length ? ` 章节目录：${outlineFor(document).slice(0, 8).map(({ title }) => title).join(' / ')}` : ''}`,
        score: 0,
      }));
  }

  async function updateReady(document, chunks, parsed, pageKeys) {
    const current = store.kbDocumentById(document.id);
    if (!current || current.status === 'deleting' || store.knowledgeBaseStatus(document.kbId) !== 'ready') return;
    const started = Date.now();
    store.updateKbDocument(document.id, {
      status: 'embedding', stage: 'embedding', pages: parsed.pages, pageKeys, chunkCount: chunks.length,
    });
    const vectors = [];
    for (let offset = 0; offset < chunks.length; offset += 16) {
      const batch = chunks.slice(offset, offset + 16);
      vectors.push(...await embedTexts(batch.map(({ heading, text }) => heading ? `${heading}\n${text}` : text)));
    }
    const afterEmbedding = store.kbDocumentById(document.id);
    if (!afterEmbedding || afterEmbedding.status === 'deleting' || store.knowledgeBaseStatus(document.kbId) !== 'ready') return;
    await ensureCollection(vectors[0].length);
    const folderId = document.folderId ?? '';
    const records = chunks.map((chunk, index) => ({
      chunkId: chunkKey(document.id, chunk.ordinal, chunk.text),
      kbId: document.kbId,
      docId: document.id,
      folderId,
      page: chunk.page ?? 0,
      heading: chunk.heading ?? '',
      kind: chunk.kind ?? 'paragraph',
      model: embeddingModel,
      embedding: Array.from(vectors[index]),
    }));
    store.replaceKbChunks(document.id, records.map((record, index) => ({
      ...record, ordinal: chunks[index].ordinal, text: chunks[index].text,
    })));
    await deleteVectors(`docId == ${JSON.stringify(document.id)}`);
    for (let offset = 0; offset < records.length; offset += 64) {
      await request('entities/insert', { collectionName: collection, data: records.slice(offset, offset + 64) }, 60_000);
    }
    store.updateKbDocument(document.id, { status: 'summarizing', stage: 'summarizing', chunkCount: records.length });
    await buildWiki(document, records, chunks);
    store.updateKbDocument(document.id, { status: 'ready', stage: 'ready', error: null });
    store.touchKnowledgeBase(document.kbId);
    return { chunks: records.length, ms: Date.now() - started };
  }

  async function buildWiki(document, records, chunks) {
    const outline = [];
    const seen = new Set();
    records.forEach((record, index) => {
      const heading = record.heading;
      if (!heading || seen.has(heading)) return;
      seen.add(heading);
      outline.push({
        title: heading.split(' > ').at(-1), path: heading, level: heading.split(' > ').length,
        page: record.page, chunkId: record.chunkId,
      });
    });
    const excerpt = chunks.slice(0, 5).map(({ text }) => text).join('\n').slice(0, 2400);
    let summary = '';
    let glossary = [];
    try {
      const generated = await summarizeKnowledgeDocument({
        name: document.name, outline: outline.slice(0, 20).map(({ title }) => title), excerpt,
      });
      summary = generated.summary;
      glossary = generated.glossary;
    } catch (error) {
      console.error('知识库摘要生成失败，不影响检索：', error.message);
    }
    if (!summary) summary = `${document.name}：${chunks[0].text.replace(/\s+/g, ' ').slice(0, 80)}`;
    glossary = glossary.map((item) => {
      const hit = store.kbChunkByTerm(document.id, item.term.slice(0, 40));
      return hit ? { ...item, chunkId: hit.chunkId, page: hit.page } : null;
    }).filter(Boolean).slice(0, 12);
    const markdown = [
      `# ${document.name}`,
      `> ${summary}`,
      outline.length ? `\n## 章节大纲\n${outline.map(({ title, page, level }) => `${'  '.repeat(Math.max(0, level - 1))}- ${title}${page ? `（第 ${page} 页）` : ''}`).join('\n')}` : '',
      glossary.length ? `\n## 术语与实体\n${glossary.map(({ term, definition, page }) => `- **${term}**：${definition}${page ? `（第 ${page} 页）` : ''}`).join('\n')}` : '',
    ].filter(Boolean).join('\n');
    store.updateKbDocument(document.id, { summary, outline, glossary, wiki: markdown });
  }

  async function processDocument(id) {
    const document = store.kbDocumentById(id);
    if (!document || document.status === 'deleting') return;
    const alive = () => {
      const current = store.kbDocumentById(id);
      return Boolean(current) && current.status !== 'deleting' && store.knowledgeBaseStatus(current.kbId) === 'ready';
    };
    if (!alive()) return;
    const update = (patch) => alive() ? store.updateKbDocument(id, patch) : null;
    update({ status: 'parsing', stage: 'parsing', error: null });
    try {
      const buffer = await images.readObject(document.objectKey, maxDocumentBytes);
      const pageKeys = {};
      const parsed = await parseDocument({
        buffer,
        name: document.name,
        savePageImage: async (page, jpeg) => {
          if (!alive()) return;
          const key = `kb/${document.kbId}/${document.id}/pages/${page}.jpg`;
          await images.putBytes(key, jpeg, 'image/jpeg');
          pageKeys[page] = key;
          update({ pageKeys });
        },
      });
      if (!alive()) return;
      const chunks = chunkSections(parsed.sections);
      if (!chunks.length) throw new Error('没有解析到可检索的文字内容。');
      store.updateKbDocument(id, { pages: parsed.pages, pageKeys });
      await updateReady(document, chunks, parsed, pageKeys);
      const warnings = parsed.warnings?.length ? `；${parsed.warnings.slice(0, 2).join(' ')}` : '';
      console.log(`知识库：${document.name} 已入库 ${chunks.length} 个片段${warnings}`);
    } catch (error) {
      console.error(`知识库解析失败：${document.name}`, error);
      update({ status: 'error', stage: 'error', error: (error.message || '解析失败。').slice(0, 700) });
    }
  }

  function enqueue(id) {
    if (queued.has(id)) return;
    queued.add(id);
    chain = chain.then(() => processDocument(id)).catch((error) => console.error('知识库任务异常：', error))
      .finally(() => queued.delete(id));
  }

  async function removeDocumentJob(id) {
    const document = store.kbDocumentById(id);
    if (!document) return;
    try {
      await deleteVectors(`docId == ${JSON.stringify(id)}`);
      store.deleteKbDocument(document.kbId, id);
      store.touchKnowledgeBase(document.kbId);
    } catch (error) {
      console.error(`知识库文档删除失败：${document.name}`, error);
      store.updateKbDocument(id, {
        status: 'delete_error', stage: 'delete_error', error: (error.message || '删除失败。').slice(0, 700),
      });
    }
  }

  function enqueueDeleteDocument(id) {
    if (deletingDocs.has(id)) return;
    deletingDocs.add(id);
    chain = chain.then(() => removeDocumentJob(id)).catch((error) => console.error('知识库文档删除异常：', error))
      .finally(() => deletingDocs.delete(id));
  }

  async function removeKnowledgeBaseJob(id, userId) {
    try {
      await deleteVectors(`kbId == ${JSON.stringify(id)}`);
      store.deleteKnowledgeBase(id, userId);
    } catch (error) {
      console.error('知识库删除失败：', error);
      store.setKnowledgeBaseStatus(id, userId, 'delete_error', (error.message || '删除失败。').slice(0, 700));
    }
  }

  function enqueueDeleteKnowledgeBase(id, userId) {
    if (deletingBases.has(id)) return;
    deletingBases.add(id);
    chain = chain.then(() => removeKnowledgeBaseJob(id, userId)).catch((error) => console.error('知识库删除异常：', error))
      .finally(() => deletingBases.delete(id));
  }

  async function retrieve(query, scopes, { limit = defaultLimit } = {}) {
    const text = String(query || '').slice(0, 400).trim();
    if (!text || !scopes.length) return { items: [], strong: false };
    const filter = milvusFilter(scopes);
    if (!filter) return { items: [], strong: false };
    const [vector] = await embedTexts([`${queryPrefix}${text}`]);
    const hits = await traceSpan('查询知识库向量', 'database', () => searchVectors(vector, filter));
    const chunks = store.kbChunksForScopes(scopes);
    if (!chunks.length) return { items: [], strong: false };
    const queryTokens = uniqueTokens(text);
    const keywords = keywordRank(queryTokens, chunks);
    const byId = new Map(chunks.map((chunk) => [chunk.chunkId, chunk]));
    const documents = new Map(scopeDocuments(scopes).map((document) => [document.id, document]));
    const scores = new Map();
    for (const hit of hits) {
      if (!byId.has(hit.chunkId)) continue;
      scores.set(hit.chunkId, { vector: Number(hit.distance) || 0, keyword: 0 });
    }
    for (const [chunkId, score] of keywords) {
      const entry = scores.get(chunkId) ?? { vector: 0, keyword: 0 };
      entry.keyword = score;
      scores.set(chunkId, entry);
    }
    const ranked = [...scores].map(([chunkId, entry]) => {
      const chunk = byId.get(chunkId);
      const vectorScore = Math.min(1, Math.max(0, (entry.vector - 0.2) / 0.6));
      const headingBoost = chunk.heading && queryTokens.some((token) => chunk.heading.toLowerCase().includes(token)) ? 0.03 : 0;
      return {
        chunk,
        vector: entry.vector,
        keyword: entry.keyword,
        score: 0.62 * vectorScore + 0.38 * entry.keyword + headingBoost,
      };
    }).sort((a, b) => b.score - a.score);
    const best = ranked[0];
    if (!best) return { items: [], strong: false };
    const floor = Math.max(0.16, best.score * 0.5);
    const items = ranked.filter((entry) => entry.score >= floor).slice(0, limit).map((entry) => {
      const document = documents.get(entry.chunk.docId);
      return {
        chunkId: entry.chunk.chunkId,
        kbId: entry.chunk.kbId,
        kbName: document?.kbName ?? '',
        docId: entry.chunk.docId,
        docName: document?.name ?? '未知文档',
        folderId: entry.chunk.folderId,
        folderName: document?.folderName ?? '',
        page: entry.chunk.page,
        heading: entry.chunk.heading,
        kind: entry.chunk.kind,
        text: entry.chunk.text.slice(0, 900),
        vector: Math.round(entry.vector * 1000) / 1000,
        keyword: Math.round(entry.keyword * 1000) / 1000,
        score: Math.round(entry.score * 1000) / 1000,
      };
    });
    const strong = Boolean(items.length && best.score >= 0.34 && (best.vector >= 0.33 || best.keyword >= 0.5));
    return { items, strong };
  }

  return {
    open() {
      store.interruptKbDocuments();
      for (const id of store.queuedKbDocuments()) enqueue(id);
      for (const id of store.deletingKbDocuments()) enqueueDeleteDocument(id);
      for (const base of store.deletingKnowledgeBases()) enqueueDeleteKnowledgeBase(base.id, base.userId);
    },
    enqueue,
    retry(id) {
      const document = store.kbDocumentById(id);
      if (!document || document.status !== 'error') return null;
      store.updateKbDocument(id, { status: 'queued', stage: 'waiting', error: null });
      enqueue(id);
      return store.kbDocumentById(id);
    },
    deleteDocument(document) {
      store.updateKbDocument(document.id, { status: 'deleting', stage: 'deleting', error: null });
      enqueueDeleteDocument(document.id);
      return store.kbDocumentById(document.id);
    },
    deleteKnowledgeBase(base, userId) {
      store.setKnowledgeBaseStatus(base.id, userId, 'deleting', null);
      enqueueDeleteKnowledgeBase(base.id, userId);
      return store.knowledgeBase(base.id, userId);
    },
    retrieve,
    wikiContext,
    wikiSources,
    wantsOverview(query) {
      return wantsOverview(query);
    },
  };
}

export function wantsOverview(query) {
  return /(?:这份|这些|该|整个|全部|所有)?(?:文档|资料|知识库|文件|材料).{0,10}(?:讲了|说了|介绍|概括|总结|内容|目录|大纲|章节)|有哪些(?:章节|文档|资料|内容|材料)|总结一下|概括一下|概览|目录|大纲/.test(query);
}

export function folderDescendants(folders, folderId) {
  const result = [folderId];
  let frontier = [folderId];
  while (frontier.length) {
    const children = folders.filter((folder) => frontier.includes(folder.parentId)).map((folder) => folder.id);
    const fresh = children.filter((id) => !result.includes(id));
    result.push(...fresh);
    frontier = fresh;
  }
  return result;
}
