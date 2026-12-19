import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { beginSession, credentials, endSession, hasEvaluationToken, hashPassword, sessionHash, verifyPassword } from './auth.js';
import { openStore } from './store.js';
import { openImageStorage } from './images.js';
import {
  listLlmModels, makeSkillDraft, providerStatus, resolveLlmConfig, routePrompt, runImage, selectSkill,
  skillImagePrompt, streamChat,
} from './providers.js';
import { dataDirectory, mediationQuery, openKnowledge, originalWordingCount } from './knowledge.js';
import { chatSkillAction, readSkillBundle, skillSummary } from './skills.js';
import { documentKind, maxDocumentBytes } from './kb-docs.js';
import { folderDescendants, openKnowledgeBase } from './kb.js';
import { openPlugins } from './plugins/index.js';
import { decryptSecret, encryptSecret } from './secrets.js';

const port = Number(process.env.PORT || 3190);
const browserHosts = new Set(['localhost', '127.0.0.1']);
const evaluationHosts = new Set((process.env.AICHAT_EVALUATION_HOSTS ?? 'localhost,127.0.0.1,host.docker.internal')
  .toLowerCase().split(',').map((host) => host.trim()).filter(Boolean));
const evaluationToken = process.env.AICHAT_EVALUATION_TOKEN ?? '';
if (evaluationToken && !/^[A-Za-z0-9_-]{32,128}$/.test(evaluationToken)) {
  throw new Error('AICHAT_EVALUATION_TOKEN 需为 32 到 128 位 URL 安全字符。');
}
// The leading colon keeps this identity outside the browser login username space.
const evaluationUserKey = ':bencher-evaluation';
const evaluationConversations = '/api/evaluation/conversations';
const evaluationMessages = /^\/api\/evaluation\/conversations\/([a-f\d-]{36})\/messages$/;
const evaluationImages = /^\/api\/evaluation\/images\/([a-f\d-]{36})$/;
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/login', ['login.html', 'text/html; charset=utf-8']],
  ['/login.js', ['login.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/api.js', ['api.js', 'text/javascript; charset=utf-8']],
  ['/kb.js', ['kb.js', 'text/javascript; charset=utf-8']],
  ['/plugins.js', ['plugins.js', 'text/javascript; charset=utf-8']],
  ['/panel.js', ['panel.js', 'text/javascript; charset=utf-8']],
  ['/settings.js', ['settings.js', 'text/javascript; charset=utf-8']],
  ['/skills.js', ['skills.js', 'text/javascript; charset=utf-8']],
  ['/sse.js', ['sse.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const modes = ['auto', 'text', 'generate', 'edit'];
const visionQuestion = /(?:这|那|上|原|本)[个张幅]?(?:图|图片|照片|画面|截图)|图中|看图|画面里|照片里/;
const skillRequestBytes = 1536 * 1024;
const images = openImageStorage();
let store;
let knowledge;
let kb;
let plugins;
let imageJobs = 0;
let cleaningImages = false;
let cleaningObjects = false;
let authAttempts = [];

function json(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(data));
}

function redirect(res, location) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
  res.end();
}

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

async function readJson(req, maxBytes = 64 * 1024) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw badRequest('请求必须使用 application/json。');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw badRequest('消息体过大。');
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw badRequest('请求必须是有效的 JSON 对象。');
}

async function readBody(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) throw badRequest('文件超过大小上限。');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function safeFileName(value) {
  let name = String(value || '').replaceAll('\\', '/').split('/').pop() ?? '';
  try {
    name = decodeURIComponent(name);
  } catch {
    // Keep the raw name when the client sent invalid percent-encoding.
  }
  return [...name.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim()].slice(0, 180).join('') || '未命名文件';
}

function knowledgeScopes(userId, input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw badRequest('知识库挂载参数无效。');
  const scopes = [];
  for (const item of input.slice(0, 4)) {
    if (!item || typeof item.kbId !== 'string' || !/^[a-f\d-]{36}$/.test(item.kbId)) throw badRequest('知识库挂载参数无效。');
    const base = store.knowledgeBase(item.kbId, userId);
    if (!base) throw badRequest('挂载的知识库不存在。');
    let folderIds = null;
    let folderName = '';
    if (item.folderId != null && item.folderId !== '') {
      if (typeof item.folderId !== 'string' || !/^[a-f\d-]{36}$/.test(item.folderId)) throw badRequest('文件夹参数无效。');
      const folder = store.folder(base.id, item.folderId);
      if (!folder) throw badRequest('挂载的文件夹不存在。');
      folderIds = folderDescendants(store.folders(base.id), folder.id);
      folderName = folder.name;
    }
    scopes.push({ kbId: base.id, kbName: base.name, folderId: folderIds ? item.folderId : null, folderIds, folderName });
  }
  return scopes;
}

function publicModel(profile) {
  if (!profile) return null;
  const { apiKey, ...rest } = profile;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}

function modelInput(body, existing = null) {
  const name = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : existing?.name;
  if (!name || [...name].length > 60) throw badRequest('模型名称须为 1 到 60 个字符。');
  const baseUrl = typeof body?.baseUrl === 'string' ? body.baseUrl.trim().replace(/\/+$/, '') : existing?.baseUrl;
  let parsed;
  try {
    parsed = new URL(baseUrl ?? '');
  } catch {
    throw badRequest('服务地址必须是有效的 HTTP 地址。');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw badRequest('服务地址必须是 HTTP 或 HTTPS 地址。');
  const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : existing?.model;
  if (!model || [...model].length > 200) throw badRequest('模型 ID 须为 1 到 200 个字符。');
  const temperature = Number(body?.temperature ?? existing?.temperature ?? 0.7);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw badRequest('温度须在 0 到 2 之间。');
  const contextWindow = Number(body?.contextWindow ?? existing?.contextWindow ?? 8192);
  if (!Number.isInteger(contextWindow) || contextWindow < 512 || contextWindow > 1_000_000) {
    throw badRequest('上下文长度须为 512 到 1000000 之间的整数。');
  }
  return {
    name, baseUrl: parsed.href.replace(/\/+$/, ''), model, temperature, contextWindow,
    vision: body?.vision === undefined ? Boolean(existing?.vision) : Boolean(body.vision),
    isDefault: body?.isDefault === undefined ? Boolean(existing?.isDefault) : Boolean(body.isDefault),
  };
}

function llmForUser(userId) {
  const profile = store.defaultModelProfile(userId);
  if (!profile?.apiKey) return resolveLlmConfig(profile);
  try {
    return resolveLlmConfig({ ...profile, apiKey: decryptSecret(profile.apiKey) });
  } catch {
    return resolveLlmConfig({ ...profile, apiKey: '' });
  }
}

async function authenticate(req, res, register) {
  const { username, usernameKey, password } = credentials(await readJson(req));
  const now = Date.now();
  authAttempts = authAttempts.filter((time) => time > now - 60_000);
  if (authAttempts.length >= 30) return json(res, 429, { error: '登录或注册请求过多，请稍后再试。' }, { 'Retry-After': '60' });
  authAttempts.push(now);

  let user;
  if (register) {
    if (usernameKey === 'admin' || store.user(usernameKey)) return json(res, 409, { error: '该用户名已被占用。' });
    user = store.createUser(username, usernameKey, await hashPassword(password));
    if (!user) return json(res, 409, { error: '该用户名已被占用。' });
  } else {
    const account = store.user(usernameKey);
    const valid = await verifyPassword(password, account?.passwordHash);
    if (!account || !valid) return json(res, 401, { error: '用户名或密码错误。' });
    user = { id: account.id, username: account.username };
  }
  return json(res, register ? 201 : 200, { user }, { 'Set-Cookie': beginSession(store, req, user.id) });
}

function messageText(value) {
  if (typeof value !== 'string' || !value.trim()) throw badRequest('请输入一条消息。');
  if (value.length > 6000) throw badRequest('一条消息最多 6000 个字符。');
  return value.trim();
}

async function createConversation(req, res, userId) {
  const { prompt } = await readJson(req);
  const title = [...messageText(prompt).replace(/\s+/g, ' ')];
  const shortTitle = title.length > 30 ? `${title.slice(0, 30).join('')}…` : title.join('');
  return json(res, 201, { conversation: store.create(shortTitle, userId) });
}

async function evaluationUserId() {
  const existing = store.user(evaluationUserKey);
  if (existing) return existing.id;
  const passwordHash = await hashPassword(randomBytes(32).toString('hex'));
  return (store.createUser('Bencher 评测', evaluationUserKey, passwordHash) ?? store.user(evaluationUserKey)).id;
}

function downloadName(id) {
  return `AIChater-${id.slice(0, 8)}.jpg`;
}

async function imageLinks(id, imageKey) {
  const [imageUrl, downloadUrl] = await Promise.all([images.url(imageKey), images.url(imageKey, downloadName(id))]);
  return { imageUrl, downloadUrl };
}

async function turnResponse({ imageKey, ...turn }) {
  const links = imageKey ? await imageLinks(turn.id, imageKey) : { imageUrl: null, downloadUrl: null };
  return { ...turn, ...links };
}

async function selectTurnSkill(userId, prompt, send) {
  const catalog = store.listSkills(userId);
  const mentioned = [...prompt.matchAll(/(?:^|\s)\$([a-z0-9][a-z0-9_-]{0,63})(?![a-z0-9_-])/gi)];
  const explicit = mentioned.map((match) => match[1].toLowerCase()).find((name) => catalog.some((skill) => skill.name === name));
  if (explicit) return store.skill(userId, explicit);
  const eligible = catalog.filter(({ auto }) => auto);
  if (!eligible.length) return null;
  send('status', { phase: 'selecting-skill' });
  const name = await selectSkill(prompt, eligible);
  return name ? store.skill(userId, name) : null;
}

async function runSkillTurn(action, input, previous, chatId, userId, send, llm) {
  const { prompt, skillBundle, skillConfirmationId, skillDraft } = input;
  if (action === 'confirm') {
    const target = skillConfirmationId ?? previous.findLast((turn) => turn.skillInstall && !turn.skillInstall.installed)?.id;
    if (target) {
      const skillInstall = store.confirmSkillInstall(target, chatId, userId, skillDraft);
      if (!skillInstall) throw badRequest('本会话中没有找到这个技能安装预览。');
      send('skill-installed', { turnId: target, skillInstall });
      return { text: `已安装 ${skillInstall.skills.map(({ name }) => '$' + name).join('、')}。` };
    }
  }
  if (action === 'confirm' || action === 'request-file') {
    return { text: '点输入框里的「附技能包」发送 SKILL.md、技能文件夹、ZIP 或 .skill 文件。也可以发「帮我生成一个整理周报的技能」。' };
  }
  if (action === 'list') {
    const skills = store.listSkills(userId);
    return { text: skills.length
      ? skills.map(({ name, description }) => `$${name} · ${description}`).join('\n\n')
      : '当前账号还没有安装技能。' };
  }

  let draft = null;
  let bundleInput = skillBundle;
  if (action === 'draft') {
    send('status', { phase: 'drafting-skill' });
    draft = await makeSkillDraft(prompt, llm);
    bundleInput = { files: [{ path: 'SKILL.md', content: draft }] };
  }
  const bundle = readSkillBundle(bundleInput);
  const skillInstall = { bundle, skills: bundle.map(skillSummary), draft, installed: false };
  return { text: draft ? '可以编辑下面的草稿，确认后安装。' : '请确认要安装的技能。', skillInstall };
}

async function sendTurn(req, res, chatId, userId, { evaluation = false } = {}) {
  const { prompt: input, mode = 'auto', sourceImageId, skillBundle, skillConfirmationId, skillDraft, knowledge, plugins: pluginInput } =
    await readJson(req, skillRequestBytes);
  if (!store.conversation(chatId, userId)) return json(res, 404, { error: '会话不存在。' });
  if (!modes.includes(mode)) throw badRequest('无效的对话模式。');
  if (skillBundle !== undefined && (!skillBundle || typeof skillBundle !== 'object' || Array.isArray(skillBundle))) {
    throw badRequest('无效的技能包。');
  }
  if (skillConfirmationId !== undefined && (typeof skillConfirmationId !== 'string' || !/^[a-f\d-]{36}$/.test(skillConfirmationId))) {
    throw badRequest('无效的技能安装预览。');
  }
  const hasSkillPayload = skillBundle !== undefined || skillConfirmationId !== undefined;
  const allowsSkill = sourceImageId == null && ['auto', 'text'].includes(mode);
  if ((skillBundle && skillConfirmationId) || (hasSkillPayload && !allowsSkill)) {
    throw badRequest('请将技能安装和图片操作分开提交。');
  }
  if (skillDraft !== undefined && (typeof skillDraft !== 'string' || !skillConfirmationId)) {
    throw badRequest('请指定要安装的技能草稿。');
  }
  const prompt = messageText(skillBundle && (input == null || (typeof input === 'string' && !input.trim())) ? '安装技能包' : input);
  const skillAction = allowsSkill ? chatSkillAction(prompt, Boolean(skillBundle), skillConfirmationId) : null;
  const previous = store.turns(chatId);
  if (previous.some((turn) => turn.status === 'running')) {
    return json(res, 409, { error: '本会话还有一条消息正在处理。' });
  }
  const latestImage = previous.findLast((turn) => turn.imageKey);
  const selected = sourceImageId == null ? latestImage : previous.find((turn) => turn.id === sourceImageId && turn.imageKey);
  if (sourceImageId != null && (!selected || !['auto', 'edit'].includes(mode))) {
    throw badRequest('请选择本会话中的一张图片用于编辑。');
  }
  const kbScopes = knowledgeScopes(userId, knowledge);
  const pluginScopes = plugins.resolveScopes(userId, pluginInput);
  const pending = store.begin(chatId, prompt, skillAction ? 'skill' : mode, {
    kbScope: kbScopes.length ? kbScopes.map(({ kbId, kbName, folderId, folderName }) => ({ kbId, kbName, folderId, folderName })) : null,
    pluginScope: pluginScopes.length ? pluginScopes.map(({ provider, label, documents }) => ({ provider, label, documents })) : null,
  });
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const send = (event, data) => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const heartbeats = setInterval(() => {
    if (!res.destroyed && !res.writableEnded) res.write(': keep-alive\n\n');
  }, 10_000);
  res.once('close', () => clearInterval(heartbeats));

  let text = '';
  let uploadedKey;
  let links = { imageUrl: null, downloadUrl: null };
  try {
    send('accepted', { turn: await turnResponse(pending) });
    send('status', { phase: 'routing' });
    const llm = llmForUser(userId);
    if (skillAction) {
      send('mode', { mode: 'skill', sourceImageId: null });
      const result = await runSkillTurn(skillAction, { prompt, skillBundle, skillConfirmationId, skillDraft }, previous, chatId, userId, send, llm);
      text = result.text;
      send('delta', { text });
      send('done', { turn: await turnResponse(store.finish(pending.id, result)) });
      return;
    }
    const history = previous.filter((turn) => turn.mode !== 'skill');
    const ragQuery = !sourceImageId && ['auto', 'text'].includes(mode) ? mediationQuery(prompt, history) : null;
    const action = mode !== 'auto' ? mode : sourceImageId ? 'edit'
      : await routePrompt(prompt, history, latestImage, Boolean(ragQuery) || kbScopes.length > 0, llm);
    const source = action === 'edit' ? selected : null;
    store.resolve(pending.id, action, source?.id ?? null);
    if (action === 'edit' && !source) throw new Error('这个会话还没有可编辑的图片，请先生成一张。');
    send('mode', { mode: action, sourceImageId: source?.id ?? null });

    const quoteCount = action === 'text' && ragQuery && !kbScopes.length && !pluginScopes.length ? originalWordingCount(prompt) : null;
    const skill = quoteCount ? null : await selectTurnSkill(userId, prompt, send);
    const publishSkill = (name) => {
      store.recordSkill(pending.id, name);
      send('skill', { skill: name });
    };
    let result;
    if (action === 'text') {
      let sources = null;
      let knowledgeSources = null;
      let wikiContext = null;
      const mounted = kbScopes.length > 0 || pluginScopes.length > 0;
      if (mounted) {
        send('status', { phase: 'retrieving' });
        const kbResult = kbScopes.length
          ? await kb.retrieve(prompt, kbScopes, { limit: llm.contextWindow >= 16000 ? 8 : 6 })
          : { items: [], strong: false };
        let pluginResult = { items: [], strong: false };
        if (!kbResult.strong && pluginScopes.length) pluginResult = await plugins.retrieve(prompt, pluginScopes);
        const overview = kbScopes.length > 0 && kb.wantsOverview(prompt);
        const items = kbResult.strong ? kbResult.items
          : pluginResult.items.length ? [...pluginResult.items, ...kbResult.items] : kbResult.items;
        const wiki = overview || !items.length ? kb.wikiSources(kbScopes, prompt) : [];
        if (overview || !items.length) wikiContext = kb.wikiContext(kbScopes, prompt) || null;
        const all = [...wiki, ...items];
        sources = all.map(({ chunkId, kbId, kbName, docId, docName, folderName, page, heading, kind, text: passage, provider, url }) => ({
          chunkId, kbId, kbName, docId, docName, folderName, page, heading, kind, text: passage, provider, url,
        }));
        knowledgeSources = all.map((item, index) => ({
          position: index + 1, chunkId: item.chunkId, text: String(item.text ?? '').slice(0, 900), kind: item.kind,
          docName: item.docName, page: item.page, heading: item.heading, kbName: item.kbName,
          folderName: item.folderName, provider: item.provider, url: item.url,
        }));
        store.recordSources(pending.id, sources, knowledgeSources);
        send('sources', { sources, modelSources: knowledgeSources });
      } else if (ragQuery) {
        send('status', { phase: 'retrieving' });
        sources = await knowledge.retrieve(ragQuery);
        if (quoteCount) sources = sources.slice(0, quoteCount);
      }
      const publishSources = (modelSources) => {
        store.recordSources(pending.id, sources, modelSources);
        send('sources', { sources, modelSources });
      };
      const write = (delta) => {
        text += delta;
        send('delta', { text: delta });
      };
      if (quoteCount) {
        publishSources([]);
        if (!sources.length) write('话术表中未检索到适合这个场景的原话。');
        for (const [index, passage] of sources.entries()) {
          if (index) write('\n\n');
          write(`「${passage.wording}」`);
          write(` [${index + 1}]`);
        }
      } else {
        send('status', { phase: 'writing' });
        if (!mounted && sources) store.recordSources(pending.id, sources, []);
        const modelSources = !mounted && sources ? sources.map(({ chunkId, wording, category, scenario }, index) => ({
          chunkId, position: index + 1, text: wording, category, scenario,
        })) : null;
        const visionImage = !mounted && llm.vision && latestImage?.imageKey && !sourceImageId && visionQuestion.test(prompt)
          ? await images.get(latestImage.imageKey).catch(() => null) : null;
        await streamChat(prompt, history, {
          onDelta: write,
          onReasoning: () => send('status', { phase: 'reasoning' }),
          modelSources,
          knowledgeSources: mounted ? knowledgeSources : null,
          wikiContext,
          image: visionImage,
          onModelSources: mounted ? undefined : publishSources,
          skill,
          onSkill: publishSkill,
          llm,
        });
      }
      if (!text.trim()) throw new Error('模型服务没有返回正文，请重试。');
      result = { text };
    } else {
      imageJobs++;
      try {
        await images.ready();
        const original = source ? await images.get(source.imageKey) : null;
        if (source && !original.length) throw new Error('MinIO 中的参考原图为空。');
        const imagePrompt = skill ? await skillImagePrompt(prompt, action, skill, llm) : prompt;
        if (skill) publishSkill(skill.name);
        send('status', { phase: 'queued' });
        const { image, latency } = await runImage(imagePrompt, original,
          () => send('status', { phase: action === 'edit' ? 'editing' : 'generating' }));
        send('status', { phase: 'saving' });
        const imageKey = `images/${pending.id}.jpg`;
        if (evaluation) {
          const path = `/api/evaluation/images/${pending.id}`;
          links = { imageUrl: path, downloadUrl: path };
        } else {
          links = await imageLinks(pending.id, imageKey);
        }
        await images.put(imageKey, image);
        uploadedKey = imageKey;
        result = { imageKey, latency };
      } finally {
        imageJobs--;
      }
    }
    const { imageKey, ...turn } = store.finish(pending.id, result);
    if (imageKey) send('image', { ...links, sourceImageId: turn.sourceImageId, latency: turn.latency });
    send('done', { turn: { ...turn, ...links } });
  } catch (error) {
    if (uploadedKey && !store.imageKey(pending.id)) {
      await images.remove(uploadedKey).catch((cleanupError) => console.error(cleanupError));
    }
    const message = (error.message || '处理失败，请重试。').slice(0, 700);
    const turn = await turnResponse(store.finish(pending.id, { status: 'error', text, error: message }));
    send('error', { error: message, turn });
  } finally {
    clearInterval(heartbeats);
    res.end();
  }
}

async function cleanDeletedImages() {
  if (cleaningImages) return;
  cleaningImages = true;
  try {
    let batch;
    while ((batch = store.pendingImageDeletions()).length) {
      const results = await Promise.allSettled(batch.map(async ({ imageKey }) => {
        await images.remove(imageKey);
        store.completeImageDeletion(imageKey);
      }));
      const failed = results.find(({ status }) => status === 'rejected');
      if (failed) throw failed.reason;
    }
  } catch (error) {
    console.error('MinIO image deletion will be retried:', error.message);
  } finally {
    cleaningImages = false;
  }
}

async function cleanDeletedObjects() {
  if (cleaningObjects) return;
  cleaningObjects = true;
  try {
    let batch;
    while ((batch = store.pendingObjectDeletions()).length) {
      const results = await Promise.allSettled(batch.map(async (objectKey) => {
        await images.remove(objectKey);
        store.completeObjectDeletion(objectKey);
      }));
      const failed = results.find(({ status }) => status === 'rejected');
      if (failed) throw failed.reason;
    }
  } catch (error) {
    console.error('MinIO 知识库文件删除将重试：', error.message);
  } finally {
    cleaningObjects = false;
  }
}

const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host?.replace(/:\d+$/, '').toLowerCase();
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
    const evaluationChat = pathname.match(evaluationMessages);
    const evaluationImage = pathname.match(evaluationImages);
    if (pathname === evaluationConversations || evaluationChat || evaluationImage) {
      if (!evaluationToken) return json(res, 404, { error: '评测接口未启用。' });
      if (!evaluationHosts.has(host) || req.headers.origin) {
        return json(res, 403, { error: '评测请求必须通过受信任的服务地址访问。' });
      }
      if (!hasEvaluationToken(req, evaluationToken)) {
        return json(res, 401, { error: '评测服务凭证无效。' }, { 'WWW-Authenticate': 'Bearer' });
      }
      const method = evaluationImage ? 'GET' : 'POST';
      if (req.method !== method) return json(res, 405, { error: '评测接口不支持该方法。' }, { Allow: method });
      const userId = await evaluationUserId();
      if (evaluationImage) {
        const imageKey = store.ownedImageKey(evaluationImage[1], userId);
        if (!imageKey) return json(res, 404, { error: '图片不存在。' });
        const image = await images.get(imageKey);
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff', 'Content-Length': image.length });
        return res.end(image);
      }
      if (evaluationChat) return await sendTurn(req, res, evaluationChat[1], userId, { evaluation: true });
      return await createConversation(req, res, userId);
    }
    if (!browserHosts.has(host)) {
      return json(res, 403, { error: '请通过本机地址访问。' });
    }
    if (['POST', 'PATCH', 'DELETE'].includes(req.method) && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      return json(res, 403, { error: '请求必须来自 AIChater 页面。' });
    }
    if (req.method === 'GET' && staticFiles.has(pathname)) {
      if (pathname === '/' || pathname === '/login') {
        const signedIn = Boolean(store.session(sessionHash(req), Date.now()));
        if (pathname === '/' && !signedIn) return redirect(res, '/login');
        if (pathname === '/login' && signedIn) return redirect(res, '/');
      }
      const [name, contentType] = staticFiles.get(pathname);
      const body = await readFile(new URL(`./public/${name}`, import.meta.url));
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': contentType.startsWith('text/html') ? 'no-store' : 'no-cache',
        'Content-Security-Policy': `default-src 'self'; img-src 'self' ${images.origin}; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`,
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(body);
    }
    if (req.method === 'GET' && pathname === '/api/status') {
      const [status, storage, knowledgeCount] = await Promise.all([
        providerStatus(imageJobs > 0), images.online(), knowledge.count().catch(() => null),
      ]);
      return json(res, 200, { ...status, storage, knowledgeCount: knowledgeCount ?? 0, knowledgeOnline: knowledgeCount !== null });
    }
    if (req.method === 'POST' && pathname === '/api/auth/register') return await authenticate(req, res, true);
    if (req.method === 'POST' && pathname === '/api/auth/login') return await authenticate(req, res, false);
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      return json(res, 200, { user: null }, { 'Set-Cookie': endSession(store, req) });
    }
    if (req.method === 'GET' && pathname === '/api/plugins/callback') {
      const result = await plugins.callback(searchParams);
      if (result.redirect) return redirect(res, result.redirect);
      return json(res, 200, result);
    }
    const user = store.session(sessionHash(req), Date.now());
    if (req.method === 'GET' && pathname === '/api/auth/session') return json(res, 200, { user });
    if (!user) return json(res, 401, { error: '请先登录。' });

    if (pathname === '/api/skills') {
      if (req.method === 'GET') return json(res, 200, { skills: store.listSkills(user.id) });
      if (req.method === 'POST') {
        const skills = readSkillBundle(await readJson(req, skillRequestBytes));
        store.installSkills(user.id, skills);
        return json(res, 201, { installed: skills.map(({ name }) => name), skills: store.listSkills(user.id) });
      }
    }
    if (req.method === 'POST' && pathname === '/api/skills/draft') {
      const { prompt } = await readJson(req);
      const content = await makeSkillDraft(messageText(prompt), llmForUser(user.id));
      readSkillBundle({ files: [{ path: 'SKILL.md', content }] });
      return json(res, 200, { content });
    }

    if (pathname === '/api/kb') {
      if (req.method === 'GET') return json(res, 200, { knowledgeBases: store.knowledgeBases(user.id) });
      if (req.method === 'POST') {
        const { name, description } = await readJson(req);
        const label = typeof name === 'string' ? name.trim() : '';
        if (!label || [...label].length > 60) throw badRequest('知识库名称须为 1 到 60 个字符。');
        const created = store.createKnowledgeBase(user.id, label,
          typeof description === 'string' ? description.trim().slice(0, 300) : '');
        return json(res, 201, { knowledgeBase: created });
      }
    }
    const kbBaseRoute = pathname.match(/^\/api\/kb\/([a-f\d-]{36})$/);
    if (kbBaseRoute) {
      const base = store.knowledgeBase(kbBaseRoute[1], user.id);
      if (!base) return json(res, 404, { error: '知识库不存在。' });
      if (req.method === 'GET') {
        return json(res, 200, { knowledgeBase: base, folders: store.folders(base.id), documents: store.kbDocuments(base.id) });
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        const name = typeof body.name === 'string' ? body.name.trim() : base.name;
        if (!name || [...name].length > 60) throw badRequest('知识库名称须为 1 到 60 个字符。');
        const description = typeof body.description === 'string' ? body.description.trim().slice(0, 300) : base.description;
        return json(res, 200, { knowledgeBase: store.updateKnowledgeBase(base.id, user.id, { name, description }) });
      }
      if (req.method === 'DELETE') {
        return json(res, 202, { knowledgeBase: kb.deleteKnowledgeBase(base, user.id) });
      }
    }
    const folderRoute = pathname.match(/^\/api\/kb\/([a-f\d-]{36})\/folders(?:\/([a-f\d-]{36}))?$/);
    if (folderRoute) {
      const base = store.knowledgeBase(folderRoute[1], user.id);
      if (!base) return json(res, 404, { error: '知识库不存在。' });
      const folderId = folderRoute[2];
      if (!folderId && req.method === 'POST') {
        const body = await readJson(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name || [...name].length > 60) throw badRequest('文件夹名称须为 1 到 60 个字符。');
        const parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null;
        const folder = store.createFolder(base.id, name, parentId);
        if (!folder) throw badRequest('上级文件夹不存在。');
        store.touchKnowledgeBase(base.id);
        return json(res, 201, { folder });
      }
      if (folderId && req.method === 'PATCH') {
        const body = await readJson(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name || [...name].length > 60) throw badRequest('文件夹名称须为 1 到 60 个字符。');
        const folder = store.renameFolder(base.id, folderId, name);
        if (!folder) return json(res, 404, { error: '文件夹不存在。' });
        return json(res, 200, { folder });
      }
      if (folderId && req.method === 'DELETE') {
        const folder = store.deleteFolder(base.id, folderId);
        if (!folder) return json(res, 404, { error: '文件夹不存在。' });
        store.touchKnowledgeBase(base.id);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
    }
    const documentRoute = pathname.match(/^\/api\/kb\/([a-f\d-]{36})\/documents(?:\/([a-f\d-]{36}))?(?:\/(retry|file|pages\/(\d+)))?$/);
    if (documentRoute) {
      const base = store.knowledgeBase(documentRoute[1], user.id);
      if (!base) return json(res, 404, { error: '知识库不存在。' });
      const [, , documentId, action] = documentRoute;
      if (!documentId && req.method === 'POST') {
        if (base.status && base.status !== 'ready') throw Object.assign(new Error('知识库正在删除，暂时无法上传。'), { status: 409 });
        const name = safeFileName(searchParams.get('name'));
        const type = documentKind(name);
        if (!type) throw badRequest('仅支持 PDF、DOCX、XLSX 和 CSV 文件。');
        const folderId = searchParams.get('folderId') || null;
        if (folderId && !store.folder(base.id, folderId)) throw badRequest('目标文件夹不存在。');
        if (store.kbDocuments(base.id).length >= 300) throw badRequest('一个知识库最多存放 300 份文档。');
        const buffer = await readBody(req, maxDocumentBytes);
        if (!buffer.length) throw badRequest('文件内容为空。');
        const id = randomUUID();
        const objectKey = `kb/${base.id}/${id}/${name}`;
        try {
          await images.putBytes(objectKey, buffer, type.mime);
        } catch (error) {
          throw Object.assign(new Error(error.message), { status: 503 });
        }
        const document = store.createKbDocument({
          id, kbId: base.id, folderId, name, kind: type.kind, mime: type.mime, size: buffer.length, objectKey,
        });
        store.touchKnowledgeBase(base.id);
        kb.enqueue(id);
        return json(res, 201, { document });
      }
      if (documentId) {
        const document = store.kbDocument(base.id, documentId);
        if (!document) return json(res, 404, { error: '文档不存在。' });
        if (req.method === 'GET' && action === 'file') {
          const location = await images.url(document.objectKey, document.name);
          res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
          return res.end();
        }
        if (req.method === 'GET' && action?.startsWith('pages/')) {
          const page = action.split('/')[1];
          const key = document.pageKeys?.[page];
          if (!key) return json(res, 404, { error: '这一页没有可用的页图。' });
          const location = await images.url(key);
          res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
          return res.end();
        }
        if (req.method === 'POST' && action === 'retry') {
          if (document.status !== 'error') throw badRequest('只有解析失败的文档可以重试。');
          return json(res, 200, { document: kb.retry(document.id) });
        }
        if (req.method === 'GET') return json(res, 200, { document });
        if (req.method === 'DELETE') {
          if (document.status === 'deleting') return json(res, 202, { document });
          return json(res, 202, { document: kb.deleteDocument(document) });
        }
      }
    }

    if (pathname === '/api/models') {
      if (req.method === 'GET') {
        return json(res, 200, {
          profiles: store.modelProfiles(user.id).map(publicModel),
          env: {
            baseUrl: (process.env.LM_STUDIO_URL || 'http://127.0.0.1:1234/v1').replace(/\/+$/, ''),
            model: process.env.LM_STUDIO_MODEL || 'minicpm-v-4.6',
            hasApiKey: Boolean(process.env.LM_STUDIO_API_KEY),
          },
        });
      }
      if (req.method === 'POST') {
        const body = await readJson(req);
        const input = modelInput(body);
        const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? encryptSecret(body.apiKey.trim()) : '';
        return json(res, 201, { profile: publicModel(store.saveModelProfile(user.id, { ...input, apiKey })) });
      }
    }
    if (req.method === 'POST' && (pathname === '/api/models/read' || pathname === '/api/models/test')) {
      const body = await readJson(req);
      let apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      if (!apiKey && typeof body.profileId === 'string') {
        const profile = store.modelProfile(user.id, body.profileId);
        if (!profile) return json(res, 404, { error: '模型配置不存在。' });
        apiKey = profile.apiKey ? decryptSecret(profile.apiKey) : '';
      }
      const baseUrl = typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl.trim() : null;
      if (!baseUrl) throw badRequest('请填写服务地址。');
      let models;
      try {
        models = await listLlmModels({ baseUrl, apiKey });
      } catch (error) {
        throw Object.assign(new Error(error.message), { status: 502 });
      }
      const model = typeof body.model === 'string' ? body.model : '';
      return json(res, 200, { models, matched: model ? models.includes(model) : null });
    }
    const modelRoute = pathname.match(/^\/api\/models\/([a-f\d-]{36})(\/default)?$/);
    if (modelRoute) {
      const profile = store.modelProfile(user.id, modelRoute[1]);
      if (!profile) return json(res, 404, { error: '模型配置不存在。' });
      if (req.method === 'POST' && modelRoute[2]) {
        return json(res, 200, { profile: publicModel(store.setDefaultModel(user.id, profile.id)) });
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req);
        const input = modelInput(body, profile);
        const apiKey = 'apiKey' in body
          ? (typeof body.apiKey === 'string' && body.apiKey.trim() ? encryptSecret(body.apiKey.trim()) : '')
          : undefined;
        return json(res, 200, { profile: publicModel(store.saveModelProfile(user.id, { ...input, id: profile.id, apiKey })) });
      }
      if (req.method === 'DELETE') {
        store.deleteModelProfile(user.id, profile.id);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
    }
    if (pathname === '/api/plugins') {
      if (req.method === 'GET') {
        return json(res, 200, plugins.status(user.id));
      }
      if (req.method === 'POST') {
        const { provider } = await readJson(req);
        const authorization = await plugins.authorize(user.id, provider);
        return json(res, 200, authorization);
      }
    }
    if (pathname === '/api/plugins/credentials') {
      if (req.method !== 'POST') return json(res, 405, { error: '请求方法不支持。' });
      const body = await readJson(req);
      return json(res, 200, plugins.saveCredentials(user.id, body.provider, body));
    }
    if (req.method === 'POST' && pathname === '/api/plugins/test') {
      const { provider } = await readJson(req);
      try {
        return json(res, 200, await plugins.testConnection(user.id, provider));
      } catch (error) {
        throw Object.assign(new Error(error.message), { status: error.status || 502 });
      }
    }
    const pluginRoute = pathname.match(/^\/api\/plugins\/([a-f\d-]{36})(?:\/(documents|mount))?$/);
    if (pluginRoute) {
      const connection = store.pluginConnection(user.id, pluginRoute[1]);
      if (!connection) return json(res, 404, { error: '插件连接不存在。' });
      if (req.method === 'GET' && pluginRoute[2] === 'documents') {
        try {
          return json(res, 200, await plugins.listDocuments(user.id, connection, searchParams.get('query') ?? ''));
        } catch (error) {
          throw Object.assign(new Error(error.message), { status: 502 });
        }
      }
      if (req.method === 'GET' && !pluginRoute[2]) {
        return json(res, 200, { connection: plugins.publicConnection(connection) });
      }
      if (req.method === 'DELETE' && !pluginRoute[2]) {
        store.deletePluginConnection(user.id, connection.id);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
    }

    if (pathname === '/api/conversations') {
      if (req.method === 'GET') return json(res, 200, { conversations: store.list(user.id) });
      if (req.method === 'POST') return await createConversation(req, res, user.id);
    }
    const chatRoute = pathname.match(/^\/api\/conversations\/([a-f\d-]{36})(\/messages)?$/);
    if (chatRoute) {
      const [, id, messages] = chatRoute;
      const conversation = store.conversation(id, user.id);
      if (!conversation) return json(res, 404, { error: '会话不存在。' });
      if (req.method === 'GET' && !messages) {
        return json(res, 200, { conversation, turns: await Promise.all(store.turns(id).map(turnResponse)) });
      }
      if (req.method === 'PATCH' && !messages) {
        const { title: input } = await readJson(req);
        const title = typeof input === 'string' ? input.trim().replace(/\s+/g, ' ') : '';
        if (!title.length || [...title].length > 80) throw badRequest('会话名称须为 1 到 80 个字符。');
        const renamed = store.renameConversation(id, user.id, title);
        if (!renamed) return json(res, 404, { error: '会话不存在。' });
        return json(res, 200, { conversation: renamed });
      }
      if (req.method === 'DELETE' && !messages) {
        const deleted = store.deleteConversation(id, user.id);
        if (deleted === 'missing') return json(res, 404, { error: '会话不存在。' });
        if (deleted === 'running') return json(res, 409, { error: '这条会话正在处理消息，请等本轮完成后再删除。' });
        void cleanDeletedImages();
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (req.method === 'POST' && messages) return await sendTurn(req, res, id, user.id);
    }
    const imageRoute = pathname.match(/^\/api\/images\/([a-f\d-]{36})$/);
    if (req.method === 'GET' && imageRoute) {
      const id = imageRoute[1];
      const imageKey = store.ownedImageKey(id, user.id);
      if (!imageKey) return json(res, 404, { error: '图片不存在。' });
      const location = await images.url(imageKey, searchParams.has('download') ? downloadName(id) : undefined);
      res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
      return res.end();
    }
    return json(res, 404, { error: '接口不存在。' });
  } catch (error) {
    if (!error.status) console.error(error);
    if (!res.headersSent) json(res, error.status || 500, { error: error.status ? error.message : '聊天服务处理失败。' });
    else res.end();
  }
});

server.listen(port, process.env.HOST || '127.0.0.1', () => {
  store = openStore(dataDirectory);
  store.recoverInterruptedTurns();
  knowledge = openKnowledge();
  kb = openKnowledgeBase(store, images);
  kb.open();
  plugins = openPlugins(store);
  void cleanDeletedImages();
  void cleanDeletedObjects();
  setInterval(cleanDeletedImages, 30_000).unref();
  setInterval(cleanDeletedObjects, 30_000).unref();
  console.log(`AIChater  http://127.0.0.1:${server.address().port}`);
});
