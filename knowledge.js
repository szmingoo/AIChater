import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { embeddingModel, embedTexts } from './providers.js';
import { traceSpan } from './tracing.js';

export const dataDirectory = process.env.CHAT_DATA_DIR || fileURLToPath(new URL('./data/', import.meta.url));
const topK = 3;

export function chunkId({ workbook, sheet, category, wording, scenario }) {
  const content = JSON.stringify([workbook, sheet, category, wording, scenario]);
  return `chunk_${createHash('sha256').update(content).digest('hex')}`;
}

const dispute = /调解|纠纷|争执|争吵|冲突|双方当事人|双方.*吵|邻里|邻居|物业|楼上|楼下|扰民|降噪|漏水|渗水|楼道|楼梯口|停车位|占车位|车位被占|达成和解|当事人.*诉求/;
const wording = /话术|用语|台词|短句|发言|开场白|措辞|说法|(?:怎么|如何|怎样).{0,24}(?:说|开口|沟通|劝|安抚|提醒|开场|协商|协调|收尾|缓和)|帮我(?:写|拟|想).{0,15}(?:句|一段|说辞)|(?:写|给|拟|想).{0,6}(?:几句|一句|一段话|一段开场)/;
const standaloneScenario = /开场安抚|制止争吵|倾听诉求|情理劝说|法理劝导|协调协商|达成和解|调解未果|(?:劝架|劝和|息事|让双方|让两边|主持调解)|(?:双方|两边).{0,16}(?:没有谈妥|没谈拢|谈崩|未达成一致|僵持|气头上)/;
const followup = /^(?:(?:可以|能不能|那|再|接着|还是|帮我|如果|要是|请)\s*){0,4}(?:换(?:成|个|一|种)|改(?:成|一下|得)|来(?:一句|一段|几句)|给(?:一句|一段|几句)|(?:简洁|简短|委婉|客气|口语化|正式|直接|柔和|温和|强硬)(?:些|一点|点)|还有(?:吗|别的|其他)|(?:后面|下一步|最后|然后)(?:该)?怎么说|对方.{0,30}(?:怎么办|怎么(?:说|劝))|双方.{0,30}(?:怎么办|怎么(?:说|劝)))/;
const concreteScenarios = new Map([
  ['噪音扰民', /噪[音声]|扰民|太吵|夜里.{0,10}(?:唱歌|装修)|大声放音乐/],
  ['房屋漏水', /漏水|渗水|滴水|泡水/],
  ['楼道占用', /(?:楼道|楼梯口|走廊|公共通道).{0,12}(?:占|堆|堵|摆)|(?:占|堆|堵|摆).{0,16}(?:楼道|楼梯口|走廊|公共通道)/],
  ['停车纠纷', /停车|车位|堵车库/],
  ['调解未果', /调解未果|没(?:有)?谈妥|没谈拢|谈不拢|谈崩|未达成一致|没有达成一致/],
]);

function isMediationRequest(prompt) {
  return (dispute.test(prompt) || standaloneScenario.test(prompt)) && wording.test(prompt);
}

export function mediationQuery(prompt, history) {
  if (isMediationRequest(prompt)) return prompt;
  const last = history.findLast((turn) => turn.status === 'done');
  if (!last?.sources?.length || (!followup.test(prompt) && originalWordingCount(prompt) === null)) return null;
  const anchor = history.findLast((turn) => turn.status === 'done' && turn.sources?.length && isMediationRequest(turn.prompt));
  return `${prompt}\n前一轮调解场景：${anchor?.prompt || last.prompt}`;
}

export function originalWordingCount(prompt) {
  if (!/原话|原文|原句|逐字|照录|照抄/.test(prompt) || /(?:不用|不要|无需).{0,6}(?:原话|原文|原句)|改写|解释|解读|翻译|润色|改成/.test(prompt)) return null;
  const requested = prompt.match(/([1-4一二两三四])\s*(?:条|句|段)/)?.[1];
  return { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4 }[requested] || Number(requested) || 4;
}

export function openKnowledge() {
  const endpoint = (process.env.MILVUS_URL || 'http://127.0.0.1:19530').replace(/\/+$/, '');
  const dbName = process.env.MILVUS_DB || 'default';
  const aliasName = process.env.MILVUS_COLLECTION || 'aichat_mediation';
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.MILVUS_TOKEN) headers.Authorization = `Bearer ${process.env.MILVUS_TOKEN}`;
  const modelFilter = `model == ${JSON.stringify(embeddingModel)}`;

  async function request(operation, body, timeout = 8000) {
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

  async function count(collectionName = aliasName, timeout) {
    try {
      const rows = await request('entities/query', { collectionName, filter: modelFilter, outputFields: ['count(*)'], consistencyLevel: 'Strong' }, timeout);
      return Number(rows[0]['count(*)']);
    } catch (error) {
      if (error.milvusCode === 100 && collectionName === aliasName) return 0;
      throw error;
    }
  }

  async function activeCollection() {
    const aliases = await request('aliases/list', {});
    if (!aliases.includes(aliasName)) return null;
    return (await request('aliases/describe', { aliasName })).collectionName;
  }

  async function search(vector, scenarios) {
    const filter = scenarios.length ? `${modelFilter} && categoryLeaf in ${JSON.stringify(scenarios)}` : modelFilter;
    return traceSpan('查询话术库向量', 'database', () => request('entities/search', {
      collectionName: aliasName, data: [Array.from(vector)], annsField: 'embedding', filter, limit: topK,
      outputFields: ['chunkId', 'passage', 'categoryLeaf'], consistencyLevel: 'Strong',
    }));
  }

  async function replace(passages) {
    const collectionName = `${aliasName}_${randomUUID().replaceAll('-', '')}`;
    const dimension = passages[0]?.embedding.length;
    if (!dimension || passages.some(({ embedding }) => embedding.length !== dimension)) {
      throw new Error('Milvus 导入需要同一维数的有效向量。');
    }
    const distinct = new Map();
    for (const { embedding, ...passage } of passages) {
      const id = chunkId(passage);
      if (!distinct.has(id)) distinct.set(id, {
        chunkId: id, model: embeddingModel, categoryLeaf: passage.category.split('·').at(-1),
        passage, embedding: Array.from(embedding),
      });
    }
    const records = [...distinct.values()];
    const fields = [
      { fieldName: 'chunkId', dataType: 'VarChar', isPrimary: true, elementTypeParams: { max_length: '80' } },
      { fieldName: 'model', dataType: 'VarChar', elementTypeParams: { max_length: '512' } },
      { fieldName: 'categoryLeaf', dataType: 'VarChar', elementTypeParams: { max_length: '1024' } },
      { fieldName: 'passage', dataType: 'JSON' },
      { fieldName: 'embedding', dataType: 'FloatVector', elementTypeParams: { dim: String(dimension) } },
    ];
    try {
      await request('collections/create', {
        collectionName, schema: { autoId: false, enableDynamicField: false, fields },
        indexParams: [{ fieldName: 'embedding', metricType: 'COSINE', params: { index_type: 'FLAT' } }],
      }, 60_000);
      for (let offset = 0; offset < records.length; offset += 128) {
        await request('entities/insert', { collectionName, data: records.slice(offset, offset + 128) }, 30_000);
      }
      await request('collections/load', { collectionName }, 60_000);
      for (let attempt = 0; ; attempt++) {
        const { loadState } = await request('collections/get_load_state', { collectionName });
        if (loadState === 'LoadStateLoaded') break;
        if (attempt >= 30) throw new Error('Milvus 集合加载超时。');
        await delay(1000);
      }
      if (await count(collectionName) !== records.length) throw new Error('Milvus 导入条数校验失败。');
      const previous = await activeCollection();
      await request(previous ? 'aliases/alter' : 'aliases/create', { aliasName, collectionName });
      if (previous?.startsWith(`${aliasName}_`)) {
        await request('collections/drop', { collectionName: previous }).catch((error) => console.error(error.message));
      }
    } catch (error) {
      try {
        if (await activeCollection() === collectionName) return records.length;
        await request('collections/drop', { collectionName });
      } catch (cleanupError) {
        console.error(cleanupError.message);
      }
      throw error;
    }
    return records.length;
  }

  return {
    count: () => count(aliasName, 2500),
    replace,
    async retrieve(request) {
      const query = [...request].slice(0, 320).join('');
      const [vector] = await embedTexts([`为这个句子生成表示以用于检索相关文章：${query}`]);
      const scenarios = [...concreteScenarios].filter(([, aliases]) => aliases.test(query)).map(([category]) => category);
      let hits;
      try {
        hits = await search(vector, scenarios);
        if (!hits.length && scenarios.length) hits = await search(vector, []);
      } catch (error) {
        if (error.milvusCode !== 100) throw error;
      }
      if (!hits?.length) throw new Error('调解话术知识库还没有当前模型的索引，请先运行 npm run rag:import。');
      const ranked = hits.map(({ passage, chunkId, distance, categoryLeaf }) => {
        const metadata = typeof passage === 'string' ? JSON.parse(passage) : passage;
        return { passage: { ...metadata, chunkId }, score: distance + (query.includes(categoryLeaf) ? 0.09 : 0) };
      }).sort((a, b) => b.score - a.score || a.passage.row - b.passage.row || a.passage.chunkId.localeCompare(b.passage.chunkId));
      const limit = Math.max(0.48, ranked[0].score - 0.08);
      return ranked.filter(({ score }) => score >= limit).map(({ passage }) => passage);
    },
  };
}
