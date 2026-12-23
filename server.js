import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { accountEvaluationTokenHash, beginSession, createAccountEvaluationToken, credentials, endSession,
  hasEvaluationToken, hashPassword, sessionHash, verifyPassword } from './auth.js';
import { openStore } from './store.js';
import { startTurnSpan, traceSpan } from './tracing.js';
import { openImageStorage } from './images.js';
import {
  clarifyWithModel, listLlmModels, makeSkillDraft, providerStatus, resolveLlmConfig, routePrompt, runImage, selectSkill,
  skillImagePrompt, streamChat,
} from './providers.js';
import { dataDirectory, mediationQuery, openKnowledge, originalWordingCount } from './knowledge.js';
import { chatSkillAction, readSkillBundle, skillSummary } from './skills.js';
import { documentKind, maxDocumentBytes } from './kb-docs.js';
import { folderDescendants, openKnowledgeBase } from './kb.js';
import { openPlugins } from './plugins/index.js';
import { decryptSecret, encryptSecret } from './secrets.js';
import { advanceClarification, clarificationReply, countOrders, defaultClarificationConfig, isOrderCountQuery, isOrderQuery,
  normalizeBusinessRule, normalizeClarificationConfig, orderCountNeedsDate, orderResult, readDateRange, replaceBusinessRules,
  updateBusinessRuleConditions } from './clarification.js';
import { orderSource, orderReader } from './order-data.js';
import { chatFileKey, legacyInlineImage, readChatFiles } from './chat-files.js';
import { importBusinessRules, maxRuleImportBytes, ruleImportTemplate } from './clarification-import.js';
import { chatFilesError, maxChatFileBytes, maxChatFiles, maxChatFilesBytes } from './public/chat-files.js';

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
const evaluationConversationState = /^\/api\/evaluation\/conversations\/([a-f\d-]{36})\/state$/;
const evaluationImages = /^\/api\/evaluation\/images\/([a-f\d-]{36})$/;
const tracePage = /^\/traces\/([a-f\d-]{36})$/;
const traceApi = /^\/api\/traces\/([a-f\d-]{36})$/;
const traceEvents = new Set(['accepted', 'status', 'mode', 'skill', 'execution_step', 'clarification_required',
  'done', 'error', 'sources', 'attachments', 'image']);
const turnEndEvents = new Map([['done', 'completed'], ['error', 'error'], ['clarification_required', 'waiting']]);
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/login', ['login.html', 'text/html; charset=utf-8']],
  ['/login.js', ['login.js', 'text/javascript; charset=utf-8']],
  ['/trace.html', ['trace.html', 'text/html; charset=utf-8']],
  ['/trace.js', ['trace.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/chat-files.js', ['chat-files.js', 'text/javascript; charset=utf-8']],
  ['/api.js', ['api.js', 'text/javascript; charset=utf-8']],
  ['/clarification.js', ['clarification.js', 'text/javascript; charset=utf-8']],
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
const chatFileRoute = /^\/api\/chat-files\/([a-f\d-]{36})$/;
const chatUploadLifetime = 24 * 60 * 60 * 1000;
const images = openImageStorage();
let store;
let knowledge;
let kb;
let plugins;
let readOrders;
let imageJobs = 0;
let cleaningImages = false;
let objectCleanup;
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

function safeFileName(value, encoded = true) {
  let name = String(value || '').replaceAll('\\', '/').split('/').pop() ?? '';
  try {
    if (encoded) name = decodeURIComponent(name);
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
  return { ...turn, ...links, ...attachmentLinks(turn.id) };
}

function attachmentLinks(turnId) {
  const attachments = store.turnAttachments(turnId).map(({ id, previewKey, ...file }) => {
    const url = `/api/chat-files/${id}`;
    return { ...file, url, previewUrl: previewKey || legacyInlineImage(file.mime) ? url : null };
  });
  return attachments.length ? { attachments } : {};
}

async function uploadChatFile(req, res, userId, name) {
  if (req.headers['content-type'] !== 'application/octet-stream') throw badRequest('请上传原始附件内容。');
  const buffer = await readBody(req, maxChatFileBytes);
  const id = randomUUID();
  const mime = 'application/octet-stream';
  const objectKey = chatFileKey(id);
  const file = { id, name, mime, size: buffer.length, objectKey };
  store.createChatUpload(file, userId);
  try {
    await images.ready();
    await images.putBytes(objectKey, buffer, mime);
    store.finishChatUpload(id);
  } catch (error) {
    store.deleteChatUpload(id, userId);
    void cleanDeletedObjects();
    throw Object.assign(new Error(error.message), { status: 503 });
  }
  return json(res, 201, { attachment: { name, size: file.size, url: `/api/chat-files/${id}` } });
}

function resolveChatUploads(links, userId) {
  if (links === undefined) return [];
  if (!Array.isArray(links) || links.length > maxChatFiles || new Set(links).size !== links.length) {
    throw badRequest('附件链接无效或重复。');
  }
  const uploads = links.map((link) => {
    const id = typeof link === 'string' && chatFileRoute.exec(link)?.[1];
    if (!id) throw badRequest('附件链接无效。');
    const file = store.chatUpload(id, userId);
    if (!file) throw Object.assign(new Error('附件链接已失效或不可用，请重新添加。'), { status: 409 });
    return file;
  });
  const invalid = uploads.length && chatFilesError(uploads);
  if (invalid) throw badRequest(invalid);
  return uploads;
}

async function readTurnRequest(req, evaluation) {
  const type = req.headers['content-type'] ?? '';
  if (evaluation || type.split(';')[0].trim() !== 'multipart/form-data') return { input: await readJson(req, skillRequestBytes), files: [] };
  const body = await readBody(req, maxChatFilesBytes + skillRequestBytes);
  let input;
  let parts;
  try {
    parts = await new Response(body, { headers: { 'Content-Type': type } }).formData();
    const messages = parts.getAll('message');
    if (messages.length !== 1 || typeof messages[0] !== 'string' || Buffer.byteLength(messages[0]) > skillRequestBytes) throw new Error();
    input = JSON.parse(messages[0]);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
  } catch {
    throw badRequest('附件消息格式无效。');
  }
  const uploads = parts.getAll('files');
  if (uploads.some((file) => !(file instanceof File))) throw badRequest('附件格式无效。');
  const files = uploads.map((upload) => {
    const name = safeFileName(upload.name, false);
    return { name, mime: 'application/octet-stream', size: upload.size, upload };
  });
  const invalid = chatFilesError(files);
  if (invalid) throw badRequest(invalid);
  return { input, files: await Promise.all(files.map(async ({ upload, ...file }) => {
    const id = randomUUID();
    return { ...file, id, objectKey: chatFileKey(id), buffer: Buffer.from(await upload.arrayBuffer()) };
  })) };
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
    draft = await traceSpan('生成 Skill 草稿', 'generation', () => makeSkillDraft(prompt, llm));
    bundleInput = { files: [{ path: 'SKILL.md', content: draft }] };
  }
  const bundle = readSkillBundle(bundleInput);
  const skillInstall = { bundle, skills: bundle.map(skillSummary), draft, installed: false };
  return { text: draft ? '可以编辑下面的草稿，确认后安装。' : '请确认要安装的技能。', skillInstall };
}

async function sendTurn(req, res, chatId, userId, { evaluation = false } = {}) {
  if (!store.conversation(chatId, userId)) return json(res, 404, { error: '会话不存在。' });
  let { input: inputBody, files } = await readTurnRequest(req, evaluation);
  if (inputBody.attachmentUrls !== undefined && (evaluation || files.length)) throw badRequest('当前请求不支持预上传附件链接。');
  const uploads = resolveChatUploads(inputBody.attachmentUrls, userId);
  const hasFiles = files.length > 0 || uploads.length > 0;
  let continuation;
  let state;
  if (Object.hasOwn(inputBody, 'clarificationId')) {
    if (hasFiles) throw badRequest('请先回答或取消当前澄清，再发送附件。');
    const { clarificationId, cancel, defer, resume, answer } = inputBody;
    if (typeof clarificationId !== 'string' || !clarificationId) throw badRequest('请指定要处理的澄清。');
    if ([cancel === true, defer === true, resume === true, answer !== undefined].filter(Boolean).length !== 1) {
      throw badRequest('请提交一种澄清操作。');
    }
    const waiting = store.waitingClarification(chatId, clarificationId);
    if (!waiting) {
      return json(res, 409, { error: '这次澄清已结束或不属于当前会话。' });
    }
    state = waiting.state;
    const status = cancel === true ? 'cancelled' : defer === true ? 'deferred_clarification'
      : resume === true ? 'waiting_clarification' : 'running';
    if (status === 'running') state.exchanges.push({ ...state.pending, reply: clarificationReply(state.pending, inputBody) });
    if (status === 'running' || status === 'cancelled') state.pending = null;
    continuation = store.claimClarification(chatId, waiting.turn.id, clarificationId, state, status);
    if (!continuation) {
      return json(res, 409, { error: resume === true ? '请先完成或暂存当前澄清，再继续这一条。' : '这次澄清的状态已变化。' });
    }
    if (status !== 'running') return json(res, 200, { turn: await turnResponse(continuation) });
    inputBody = { prompt: continuation.prompt, mode: 'text', ...state.mounts };
  }
  const { prompt: input, mode = 'auto', sourceImageId, skillBundle, skillConfirmationId, skillDraft,
    knowledge, plugins: pluginInput } = inputBody;
  if (!modes.includes(mode)) throw badRequest('无效的对话模式。');
  if (skillBundle !== undefined && (!skillBundle || typeof skillBundle !== 'object' || Array.isArray(skillBundle))) {
    throw badRequest('无效的技能包。');
  }
  if (skillConfirmationId !== undefined && (typeof skillConfirmationId !== 'string' || !/^[a-f\d-]{36}$/.test(skillConfirmationId))) {
    throw badRequest('无效的技能安装预览。');
  }
  const hasSkillPayload = skillBundle !== undefined || skillConfirmationId !== undefined;
  if (hasFiles && (hasSkillPayload || sourceImageId != null || !['auto', 'text'].includes(mode))) {
    throw badRequest('请将附件阅读、技能安装和生图改图分开提交。');
  }
  const llm = llmForUser(userId);
  const allowsSkill = !hasFiles && sourceImageId == null && ['auto', 'text'].includes(mode);
  if ((skillBundle && skillConfirmationId) || (hasSkillPayload && !allowsSkill)) {
    throw badRequest('请将技能安装和图片操作分开提交。');
  }
  if (skillDraft !== undefined && (typeof skillDraft !== 'string' || !skillConfirmationId)) {
    throw badRequest('请指定要安装的技能草稿。');
  }
  const emptyPrompt = input == null || (typeof input === 'string' && !input.trim());
  const prompt = messageText(emptyPrompt && hasFiles ? '请说明这些附件的内容。' : emptyPrompt && skillBundle ? '安装技能包' : input);
  const skillAction = allowsSkill && !continuation ? chatSkillAction(prompt, Boolean(skillBundle), skillConfirmationId) : null;
  const chatTurns = store.turns(chatId);
  const previous = continuation ? chatTurns.slice(0, chatTurns.findIndex(({ id }) => id === continuation.id)) : chatTurns;
  if (previous.some((turn) => turn.status === 'running')) {
    return json(res, 409, { error: '本会话还有一条消息正在处理。' });
  }
  const latestImage = previous.findLast((turn) => turn.imageKey);
  const selected = sourceImageId == null ? latestImage : previous.find((turn) => turn.id === sourceImageId && turn.imageKey);
  if (sourceImageId != null && (!selected || !['auto', 'edit'].includes(mode))) {
    throw badRequest('请选择本会话中的一张图片用于编辑。');
  }
  let kbScopes;
  let pluginScopes;
  try {
    kbScopes = knowledgeScopes(userId, knowledge);
    pluginScopes = plugins.resolveScopes(userId, pluginInput);
  } catch (error) {
    if (continuation) store.finish(continuation.id, { status: 'error', error: error.message });
    throw error;
  }
  const pending = continuation ?? store.begin(chatId, prompt, skillAction ? 'skill' : mode, {
    kbScope: kbScopes.length ? kbScopes.map(({ kbId, kbName, folderId, folderName }) => ({ kbId, kbName, folderId, folderName })) : null,
    pluginScope: pluginScopes.length ? pluginScopes.map(({ provider, label, documents }) => ({ provider, label, documents })) : null,
    attachments: files,
    uploads,
  });
  if (!pending) return json(res, 409, { error: '本会话有尚未结束的消息，请先完成澄清。' });
  const span = startTurnSpan(store, pending.id, Boolean(continuation));
  const trace = { traceId: pending.id, traceUrl: `/traces/${pending.id}` };
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'X-Accel-Buffering': 'no',
    'X-Trace-Id': trace.traceId,
    'X-Trace-Url': trace.traceUrl,
  });
  res.flushHeaders();
  let lastStage;
  let terminal;
  const writeEvent = (event, data) => {
    if (!res.destroyed && !res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const send = (event, data) => {
    if (traceEvents.has(event)) {
      const stage = { status: data.phase, mode: data.mode, skill: data.skill, clarification_required: data.phase,
        execution_step: data.step ? [data.step.name, data.step.status].filter(Boolean).join(' · ') : null }[event] ?? null;
      const phase = event === 'status' ? stage : undefined;
      if (event !== 'status' || phase !== lastStage) {
        try {
          store.recordTrace(pending.id, event === 'accepted' && continuation ? 'resumed' : event, stage);
        } catch (error) {
          console.error('Could not save turn trace event:', error.code || error.name);
        }
      }
      lastStage = phase;
    }
    if (turnEndEvents.has(event)) terminal = { event, data };
    else writeEvent(event, event === 'accepted' ? { ...data, ...trace } : data);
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
    if (skillAction) {
      send('mode', { mode: 'skill', sourceImageId: null });
      const result = await span.run('执行 Skill 操作', 'tool', () =>
        runSkillTurn(skillAction, { prompt, skillBundle, skillConfirmationId, skillDraft }, previous, chatId, userId, send, llm));
      text = result.text;
      send('delta', { text });
      send('done', { turn: await turnResponse(store.finish(pending.id, result)) });
      return;
    }
    const history = previous.filter((turn) => turn.mode !== 'skill');
    const acceptsLookup = !hasFiles && !sourceImageId && ['auto', 'text'].includes(mode);
    const config = acceptsLookup ? state?.config ?? store.clarificationConfig(userId) : null;
    const orderCount = acceptsLookup && isOrderCountQuery(prompt);
    const orderLookup = acceptsLookup && !orderCount && config?.enabled && isOrderQuery(prompt);
    const ragQuery = acceptsLookup && !orderCount && !orderLookup ? mediationQuery(prompt, history) : null;
    const action = hasFiles || orderCount || orderLookup ? 'text' : mode !== 'auto' ? mode : sourceImageId ? 'edit'
      : await span.run('判断意图并路由', 'chain', () =>
        routePrompt(prompt, history, latestImage, Boolean(ragQuery) || kbScopes.length > 0, llm));
    const source = action === 'edit' ? selected : null;
    store.resolve(pending.id, action, source?.id ?? null);
    if (action === 'edit' && !source) throw new Error('这个会话还没有可编辑的图片，请先生成一张。');
    send('mode', { mode: action, sourceImageId: source?.id ?? null });

    const quoteCount = action === 'text' && ragQuery && !kbScopes.length && !pluginScopes.length ? originalWordingCount(prompt) : null;
    let resolvedPrompt = prompt;
    if (action === 'text' && config?.enabled) {
      state ??= { config, startedAt: pending.createdAt, exchanges: [], pending: null, process: [],
        mounts: { knowledge, plugins: pluginInput } };
      if (orderLookup) state.orderSource ??= orderSource(store, userId, config, kbScopes, prompt);
      const result = await span.run('执行前澄清', 'chain', () =>
        runClarification({ turn: pending, state, prompt, history, chatId, userId, llm, send }));
      if (result === null) return;
      resolvedPrompt = result;
    }
    if (orderCount) {
      if (state) {
        const result = await span.run('执行中澄清', 'chain', () =>
          runClarification({ turn: pending, state, prompt, history, chatId, userId, llm, send, execution: { orderCount: true } }));
        if (result === null) return;
      }
      await span.run('统计订单', 'tool', () => sendOrderCount({ turn: pending, state, prompt, userId, kbScopes, send }));
      return;
    }
    let attachments = [];
    if (hasFiles) {
      send('status', { phase: 'reading-attachments' });
      const inputs = uploads.length ? await span.run('读取已上传附件', 'storage', () => Promise.all(uploads.map(async (file) => ({
        ...file, buffer: await images.readObject(file.objectKey, file.size),
      })))) : files;
      attachments = await span.run('解析附件', 'tool', () => readChatFiles(inputs, llm.vision));
      if (files.length) await images.ready();
      for (const [index, file] of inputs.entries()) {
        const { preview, readIssue } = attachments[index];
        const previewKey = preview ? `${file.objectKey}.preview.jpg` : null;
        attachments[index].url = `/api/chat-files/${file.id}`;
        store.recordAttachmentResult(file.id, previewKey, readIssue ?? null);
        if (files.length) await images.putBytes(file.objectKey, file.buffer, file.mime);
        if (previewKey) {
          try {
            await images.put(previewKey, preview);
          } catch (error) {
            if (files.length) throw error;
            store.queueObjectDeletions([previewKey]);
            store.recordAttachmentResult(file.id, null, readIssue ?? null);
            void cleanDeletedObjects();
          }
        }
      }
      if (files.length) store.markAttachmentsStored(pending.id);
      send('attachments', attachmentLinks(pending.id));
      if (attachments.every(({ text: content, images: pictures }) => !content && !pictures.length)) {
        text = ['附件已保存，可下载原文件。', ...attachments.map(({ name, readIssue }) => `- ${name}：${readIssue}`)].join('\n');
        send('delta', { text });
        send('done', { turn: await turnResponse(store.finish(pending.id, { text })) });
        return;
      }
    }
    const skill = quoteCount || hasFiles ? null : await span.run('选择 Skill', 'chain', () => selectTurnSkill(userId, resolvedPrompt, send));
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
          ? await span.run('检索知识库', 'retriever', () => kb.retrieve(resolvedPrompt, kbScopes, { limit: llm.contextWindow >= 16000 ? 8 : 6 }))
          : { items: [], strong: false };
        let pluginResult = { items: [], strong: false };
        if (!kbResult.strong && pluginScopes.length) {
          pluginResult = await span.run('检索插件文档', 'retriever', () => plugins.retrieve(resolvedPrompt, pluginScopes));
        }
        const overview = kbScopes.length > 0 && kb.wantsOverview(resolvedPrompt);
        const items = kbResult.strong ? kbResult.items
          : pluginResult.items.length ? [...pluginResult.items, ...kbResult.items] : kbResult.items;
        const wiki = overview || !items.length ? kb.wikiSources(kbScopes, resolvedPrompt) : [];
        if (overview || !items.length) wikiContext = kb.wikiContext(kbScopes, resolvedPrompt) || null;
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
        sources = await span.run('检索话术库', 'retriever', () => knowledge.retrieve(ragQuery));
        if (quoteCount) sources = sources.slice(0, quoteCount);
      }
      if (state) {
        const execution = { skill: skill?.name ?? null, sourceCount: sources?.length ?? 0 };
        const result = await span.run('执行中澄清', 'chain', () =>
          runClarification({ turn: pending, state, prompt, history, chatId, userId, llm, send, execution }));
        if (result === null) return;
        resolvedPrompt = result;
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
        const visionImage = !hasFiles && !mounted && llm.vision && latestImage?.imageKey && !sourceImageId && visionQuestion.test(prompt)
          ? await span.run('读取参考图', 'storage', () => images.get(latestImage.imageKey)).catch(() => null) : null;
        await span.run('生成正文', 'generation', async () => {
          await streamChat(resolvedPrompt, history, {
            onDelta: write,
            onReasoning: () => send('status', { phase: 'reasoning' }),
            modelSources,
            knowledgeSources: mounted ? knowledgeSources : null,
            wikiContext,
            image: visionImage,
            attachments,
            onModelSources: mounted ? undefined : publishSources,
            skill,
            onSkill: publishSkill,
            llm,
          });
          if (!text.trim()) throw new Error('模型服务没有返回正文，请重试。');
        });
      }
      result = { text };
    } else {
      imageJobs++;
      try {
        await span.run('检查图片存储', 'storage', () => images.ready());
        const original = source ? await span.run('读取原图', 'storage', () => images.get(source.imageKey)) : null;
        if (source && !original.length) throw new Error('MinIO 中的参考原图为空。');
        const imagePrompt = skill ? await span.run('准备图片指令', 'generation', () => skillImagePrompt(prompt, action, skill, llm)) : prompt;
        if (skill) publishSkill(skill.name);
        send('status', { phase: 'queued' });
        const { image, latency } = await span.run(action === 'edit' ? '编辑图片' : '生成图片', 'tool', () =>
          runImage(imagePrompt, original, () => send('status', { phase: action === 'edit' ? 'editing' : 'generating' })));
        send('status', { phase: 'saving' });
        const imageKey = `images/${pending.id}.jpg`;
        if (evaluation) {
          const path = `/api/evaluation/images/${pending.id}`;
          links = { imageUrl: path, downloadUrl: path };
        } else {
          links = await imageLinks(pending.id, imageKey);
        }
        await span.run('保存图片', 'storage', () => images.put(imageKey, image));
        uploadedKey = imageKey;
        result = { imageKey, latency };
      } finally {
        imageJobs--;
      }
    }
    const { imageKey, ...turn } = store.finish(pending.id, result);
    if (imageKey) send('image', { ...links, sourceImageId: turn.sourceImageId, latency: turn.latency });
    send('done', { turn: { ...turn, ...links, ...(hasFiles && attachmentLinks(turn.id)) },
      ...(state?.process.length && { process: state.process }) });
  } catch (error) {
    if (hasFiles) {
      store.discardUnstoredAttachments(pending.id);
      void cleanDeletedObjects();
    }
    if (uploadedKey && !store.imageKey(pending.id)) {
      await images.remove(uploadedKey).catch((cleanupError) => console.error(cleanupError));
    }
    const message = (error.message || '处理失败，请重试。').slice(0, 700);
    const turn = await turnResponse(store.finish(pending.id, { status: 'error', text, error: message }));
    send('error', { error: message, turn });
  } finally {
    clearInterval(heartbeats);
    span.finish(turnEndEvents.get(terminal?.event) ?? 'error');
    if (terminal) {
      let spans = [];
      try {
        spans = store.traceSpans(pending.id);
      } catch (error) {
        console.error('Could not read turn spans:', error.code || error.name);
      }
      writeEvent(terminal.event, { ...terminal.data, ...trace, spans });
    }
    res.end();
  }
}

async function runClarification({ turn, state, prompt, history, chatId, userId, llm, send, execution }) {
  const { config, orderSource: source } = state;
  if (source && !execution) send('status', { phase: 'retrieving' });
  const rows = source && !execution ? await traceSpan('读取订单表', 'retriever', () => readOrders(userId, source.kbId, source.docId)) : [];
  const result = await advanceClarification({ prompt, state, rows, execution,
    history: history.filter(({ status }) => status === 'done').slice(-3)
      .map(({ prompt: request, text }) => ({ request: request.slice(0, 500), text: text.slice(0, 500) })),
    onSearch: ({ input, output }) => {
      const step = { name: 'order:search', status: 'completed', input, output };
      state.process.push(step);
      store.recordClarification(turn.id, state);
      send('execution_step', { turnId: turn.id, step });
    },
    model: async (action, input) => {
      try {
        return await traceSpan('调用澄清模型', 'generation', () => clarifyWithModel(action, input, llm));
      } catch (error) {
        if (action === 'decision' && config.strategy === 'model') throw error;
        return null;
      }
    },
  });
  if (result.limit || result.ambiguous) {
    store.recordClarification(turn.id, state);
    throw new Error(result.ambiguous ? '澄清回复仍不明确，已按配置结束任务。' : '已达到澄清次数上限，任务尚未完成。');
  }
  if (result.clarification) {
    if (execution && !state.process.some(({ name }) => name === 'chat:prepare')) {
      const step = { name: 'chat:prepare', status: 'completed', output: execution };
      state.process.push(step);
      send('execution_step', { turnId: turn.id, step });
    }
    state.pending = result.clarification;
    const paused = store.recordClarification(turn.id, state, true);
    send('clarification_required', { ...state.pending, conversationId: chatId,
      turnId: turn.id, turn: await turnResponse(paused) });
    return null;
  }
  if (state.isOrder) {
    const text = orderResult(result);
    const output = { count: result.matches, orderId: result.order?.id ?? null };
    state.process.push({ name: 'order:query', status: 'completed', input: result.filters, output });
    recordOrderSource(turn.id, source, '订单查询', text, send);
    store.recordClarification(turn.id, state);
    send('delta', { text });
    send('done', { turn: await turnResponse(store.finish(turn.id, { text })), process: state.process, order: result.order });
    return null;
  }
  if (!state.exchanges.length) return prompt;
  store.recordClarification(turn.id, state);
  return ['用户的原始任务：' + prompt, ...state.exchanges.map(({ question, reply }) =>
    '澄清问题：' + question + '\n用户回复：' + reply.label), '根据以上已提供的回复，继续执行用户的原始任务。'].join('\n\n');
}

async function sendOrderCount({ turn, state, prompt, userId, kbScopes, send }) {
  const startedAt = state?.startedAt ?? turn.createdAt;
  const exchanges = state?.exchanges ?? [];
  if (orderCountNeedsDate(prompt) && ![prompt, ...exchanges.map(({ reply }) => reply.value)].some((value) => readDateRange(value, startedAt))) {
    const text = '请提供要统计的时间范围，例如最近一个月。';
    send('done', { turn: await turnResponse(store.finish(turn.id, { text })) });
    return;
  }
  const config = state?.config ?? store.clarificationConfig(userId);
  const source = orderSource(store, userId, config, kbScopes, prompt);
  send('status', { phase: 'retrieving' });
  const rows = await traceSpan('读取订单表', 'retriever', () => readOrders(userId, source.kbId, source.docId));
  const { filters, count } = countOrders(rows, prompt, { startedAt, exchanges });
  const { date, store: shop, orderId } = filters;
  const period = date ? `${date.from} 至 ${date.to}` : '全部日期';
  const text = `${period}${shop ? `，${shop}` : ''}${orderId ? `，订单 ${orderId}` : ''}，共 ${count} 笔订单。`;
  recordOrderSource(turn.id, source, '订单统计', text, send);
  const step = { name: 'order:query', status: 'completed', input: filters, output: { count } };
  const execution = state ?? { exchanges: [], pending: null, process: [] };
  execution.process.push(step);
  store.recordClarification(turn.id, execution);
  send('execution_step', { turnId: turn.id, step });
  send('delta', { text });
  send('done', { turn: await turnResponse(store.finish(turn.id, { text })), process: execution.process });
}

function recordOrderSource(turnId, source, heading, text, send) {
  const sources = [{ ...source, kind: 'table', heading, text, url: `/api/kb/${source.kbId}/documents/${source.docId}/file` }];
  store.recordSources(turnId, sources, []);
  send('sources', { sources, modelSources: [] });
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

function cleanDeletedObjects() {
  objectCleanup ??= drainDeletedObjects().finally(() => { objectCleanup = undefined; });
  return objectCleanup;
}

async function drainDeletedObjects() {
  try {
    store.expireChatUploads(Date.now() - chatUploadLifetime);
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
    console.error('MinIO 文件删除将重试：', error.message);
  }
}

const server = createServer(async (req, res) => {
  try {
    const host = req.headers.host?.replace(/:\d+$/, '').toLowerCase();
    const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
    const evaluationChat = pathname.match(evaluationMessages);
    const evaluationState = pathname.match(evaluationConversationState);
    const evaluationImage = pathname.match(evaluationImages);
    if (pathname === evaluationConversations || evaluationChat || evaluationState || evaluationImage) {
      if (!evaluationHosts.has(host) || req.headers.origin) {
        return json(res, 403, { error: '评测请求必须通过受信任的服务地址访问。' });
      }
      const accountHash = accountEvaluationTokenHash(req);
      const account = req.headers.authorization ? store.accountEvaluationUser(accountHash)
        : store.session(sessionHash(req), Date.now());
      if (!account && !accountHash && !req.headers.cookie && !evaluationToken) {
        return json(res, 404, { error: '评测接口未启用。' });
      }
      if (!account && (!evaluationToken || !hasEvaluationToken(req, evaluationToken))) {
        return json(res, 401, { error: '评测服务凭证无效。' }, { 'WWW-Authenticate': 'Bearer' });
      }
      const method = evaluationState || evaluationImage ? 'GET' : 'POST';
      if (req.method !== method) return json(res, 405, { error: '评测接口不支持该方法。' }, { Allow: method });
      const userId = account?.id ?? await evaluationUserId();
      if (evaluationState) {
        // Read-only persisted conversation evidence for Bencher state assertions.
        const conversation = store.conversation(evaluationState[1], userId);
        if (!conversation) return json(res, 404, { error: '会话不存在。' });
        const turns = store.turns(conversation.id).map(turn => ({
          id: turn.id, status: turn.status, mode: turn.mode, hasImage: Boolean(turn.imageKey),
        }));
        return json(res, 200, { conversationId: conversation.id, turnCount: turns.length, turns });
      }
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
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) {
      return json(res, 403, { error: '请求必须来自 AIChater 页面。' });
    }
    const traceRoute = tracePage.test(pathname);
    if (req.method === 'GET' && (traceRoute || staticFiles.has(pathname))) {
      if (pathname === '/' || pathname === '/login' || traceRoute) {
        const signedIn = Boolean(store.session(sessionHash(req), Date.now()));
        if (pathname === '/' && !signedIn) return redirect(res, '/login');
        if (traceRoute && !signedIn) return redirect(res, `/login?next=${encodeURIComponent(pathname)}`);
        if (pathname === '/login' && signedIn) {
          const next = searchParams.get('next') || '';
          return redirect(res, tracePage.test(next) ? next : '/');
        }
      }
      const [name, contentType] = staticFiles.get(traceRoute ? '/trace.html' : pathname);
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

    const traceMatch = pathname.match(traceApi);
    if (traceMatch && req.method === 'GET') {
      let trace = store.turnTrace(traceMatch[1], user.id);
      if (!trace && user.id === store.user('admin')?.id) {
        const evaluator = store.user(evaluationUserKey);
        if (evaluator) trace = store.turnTrace(traceMatch[1], evaluator.id);
      }
      return trace ? json(res, 200, trace) : json(res, 404, { error: '找不到该业务轨迹。' });
    }

    if (pathname === '/api/clarification/rules/template' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent('澄清规则导入模板.csv'),
        'Cache-Control': 'private, no-store' });
      return res.end(ruleImportTemplate());
    }
    if (pathname === '/api/clarification/rules/import' && req.method === 'POST') {
      const name = safeFileName(searchParams.get('name'), false);
      const extension = name.split('.').at(-1).toLowerCase();
      if (!/\.(xlsx|csv)$/i.test(name)) throw badRequest('请上传 XLSX 或 CSV 文件。');
      const saved = store.clarificationConfig(user.id)?.businessRuleDefaults ?? defaultClarificationConfig().businessRuleDefaults;
      const timing = searchParams.get('timing') ?? saved.timing;
      const matchMode = searchParams.get('matchMode') ?? saved.matchMode;
      if (!['before', 'after', 'both'].includes(timing) || !['keyword', 'semantic'].includes(matchMode)) {
        throw badRequest('请选择有效的新规则默认值。');
      }
      const buffer = await readBody(req, maxRuleImportBytes);
      return json(res, 200, { rules: await importBusinessRules(buffer, extension, { timing, matchMode }) });
    }
    const clarificationRuleRoute = pathname.match(/^\/api\/clarification\/rules(?:\/([a-f\d-]{36}))?$/);
    if (clarificationRuleRoute) {
      const id = clarificationRuleRoute[1];
      if (!id && req.method === 'GET') {
        const { businessRules, businessRuleDefaults } = store.clarificationConfig(user.id) ?? defaultClarificationConfig();
        return json(res, 200, { businessRules, businessRuleDefaults });
      }
      const method = req.method;
      if (id ? ['PATCH', 'DELETE'].includes(method) : ['POST', 'PUT', 'PATCH'].includes(method)) {
        const body = method === 'DELETE' ? {} : await readJson(req, 512 * 1024);
        const current = store.clarificationConfig(user.id) ?? defaultClarificationConfig();
        const existing = current.businessRules ?? [];
        let businessRules = existing;
        if (id) {
          const index = existing.findIndex((rule) => rule.id === id);
          if (index < 0) return json(res, 404, { error: '澄清规则不存在。' });
          if (method === 'DELETE') businessRules = existing.filter((rule) => rule.id !== id);
          else {
            const rule = normalizeBusinessRule({ ...existing[index], ...body, id }, { requireKeywords: true });
            businessRules = existing.with(index, rule);
          }
        } else if (method === 'POST') {
          if (!Array.isArray(body.businessRules) || !body.businessRules.length) throw badRequest('请提供要新增的澄清规则。');
          const defaults = current.businessRuleDefaults ?? defaultClarificationConfig().businessRuleDefaults;
          const added = body.businessRules.map((rule) => normalizeBusinessRule({ ...defaults, ...rule }, { requireKeywords: true }));
          businessRules = [...existing, ...added];
        } else if (method === 'PUT') {
          businessRules = body.businessRules;
        }
        const config = replaceBusinessRules(current, {
          businessRules, businessRuleDefaults: !id && method !== 'POST' ? body.businessRuleDefaults : undefined,
        });
        store.saveClarificationConfig(user.id, config);
        return json(res, 200, { businessRules: config.businessRules, businessRuleDefaults: config.businessRuleDefaults });
      }
    }
    if (pathname === '/api/clarification') {
      if (req.method === 'GET') {
        const sources = store.knowledgeBases(user.id).flatMap(({ id: kbId, name: kbName }) =>
          store.kbDocuments(kbId).filter(({ kind, status }) => kind === 'xlsx' && status === 'ready')
            .map(({ id, name }) => ({ id, name, kbId, kbName })));
        return json(res, 200, { config: store.clarificationConfig(user.id) ?? defaultClarificationConfig(),
          sources, hasToken: store.hasAccountEvaluationToken(user.id) });
      }
      if (req.method === 'PUT') {
        const config = normalizeClarificationConfig(await readJson(req, 512 * 1024));
        if (config.documentId) {
          const base = store.knowledgeBase(config.kbId, user.id);
          const source = base && store.kbDocument(config.kbId, config.documentId);
          if (!source || source.kind !== 'xlsx' || source.status !== 'ready') throw badRequest('请选择可用的 Excel 订单表。');
        }
        store.saveClarificationConfig(user.id, config);
        return json(res, 200, { config });
      }
      if (req.method === 'PATCH') {
        const body = await readJson(req, 512 * 1024);
        const current = store.clarificationConfig(user.id) ?? defaultClarificationConfig();
        for (const field of ['enabled', 'strategy', 'maxTurns', 'ambiguousReply', 'selectedBusinessRuleIds', 'businessRuleDefaults']) {
          if (Object.hasOwn(body, field)) current[field] = body[field];
        }
        if (Object.hasOwn(body, 'businessRuleConditions')) {
          current.businessRules = updateBusinessRuleConditions(current.businessRules ?? [], body.businessRuleConditions);
        }
        const config = normalizeClarificationConfig(current);
        store.saveClarificationConfig(user.id, config);
        return json(res, 200, { config });
      }
    }
    if (pathname === '/api/clarification/evaluation-token') {
      if (req.method === 'POST') {
        const { token, hash } = createAccountEvaluationToken();
        store.saveAccountEvaluationToken(user.id, hash);
        return json(res, 201, { token });
      }
      if (req.method === 'DELETE') {
        store.removeAccountEvaluationToken(user.id);
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
    }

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
            vision: resolveLlmConfig().vision,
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
        void cleanDeletedObjects();
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      if (req.method === 'POST' && messages) return await sendTurn(req, res, id, user.id);
    }
    if (pathname === '/api/chat-files' && req.method === 'POST') {
      return await uploadChatFile(req, res, user.id, safeFileName(searchParams.get('name'), false));
    }
    const attachmentRoute = pathname.match(chatFileRoute);
    if (req.method === 'DELETE' && attachmentRoute) {
      if (store.deleteChatUpload(attachmentRoute[1], user.id)) await cleanDeletedObjects();
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (req.method === 'GET' && attachmentRoute) {
      const file = store.ownedAttachment(attachmentRoute[1], user.id) ?? store.chatUpload(attachmentRoute[1], user.id);
      if (!file) return json(res, 404, { error: '附件不存在。' });
      const inline = Boolean(file.previewKey || legacyInlineImage(file.mime)) && !searchParams.has('download');
      const preview = inline && file.previewKey;
      const body = await images.readObject(preview || file.objectKey, preview ? maxChatFileBytes : file.size);
      const filename = encodeURIComponent(file.name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16)}`);
      res.writeHead(200, {
        'Content-Type': inline ? preview ? 'image/jpeg' : file.mime : 'application/octet-stream',
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${filename}`,
        'Content-Length': body.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      });
      return res.end(body);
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
  readOrders = orderReader(store, images);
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
