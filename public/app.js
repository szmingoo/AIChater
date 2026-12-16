import { readEvents } from './sse.js';
import { readSkillAttachment, skillAttachment } from './skills.js';
import { api, post } from './api.js';
import { initKnowledge, knowledgeMounts, showPageImage } from './kb.js';
import { initPlugins, pluginMounts } from './plugins.js';
import { initSettings } from './settings.js';

const get = (id) => document.getElementById(id);
const form = get('composer');
const promptBox = get('prompt');
const modeBox = get('mode');
const viewport = get('viewport');
const thread = get('thread');
const runs = new Map();
const skillEdits = new Map();
const phases = {
  routing: '正在判断请求类型', writing: '模型正在生成回复', reasoning: '模型正在思考',
  retrieving: '正在检索知识库与插件',
  'selecting-skill': '正在匹配技能',
  'drafting-skill': 'LM Studio 正在生成技能草稿',
  queued: '等待 FastSD CPU', generating: 'FastSD CPU 正在生图', editing: 'FastSD CPU 正在改图',
  saving: '正在保存到 MinIO',
};
let conversations = [];
let currentUser = null;
let activeId = null;
let turns = [];
let referenceId = null;
let attachment = null;
let creating = false;
let loading = false;
let revision = 0;
let historyRequest = 0;
let editingConversation;
let historyBusy = false;

function el(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function button(label, onClick, className = 'action') {
  const node = el('button', className, label);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function notice(message = '') {
  get('notice').textContent = message;
  get('notice').hidden = !message;
}

function sidebar(open) {
  get('sidebar').classList.toggle('open', open);
  get('sidebar-toggle').setAttribute('aria-expanded', String(open));
}

function renderHistory() {
  get('chat-title').textContent = conversations.find((chat) => chat.id === activeId)?.title || '新会话';
  const list = get('history-list');
  list.replaceChildren();
  if (!conversations.length) list.append(el('p', 'history-empty', '暂无历史会话'));
  for (const chat of conversations) {
    const row = el('div', 'history-row');
    const node = button(chat.title, () => openConversation(chat.id), 'history-item');
    node.title = chat.title;
    if (activeId === chat.id) node.setAttribute('aria-current', 'page');
    const options = button('⋯', () => manageConversation(chat), 'history-options');
    options.setAttribute('aria-label', `管理会话 ${chat.title}`);
    options.setAttribute('aria-haspopup', 'dialog');
    row.append(node, options);
    list.append(row);
  }
}

function historyError(message = '') {
  const error = get('history-error');
  error.textContent = message;
  error.hidden = !message;
}

function manageConversation(conversation) {
  editingConversation = conversation;
  get('history-dialog-title').textContent = '会话选项';
  get('rename-form').hidden = false;
  get('delete-confirmation').hidden = true;
  get('conversation-name').value = conversation.title;
  historyError();
  get('history-dialog').showModal();
  get('conversation-name').select();
}

function confirmConversationDeletion() {
  get('history-dialog-title').textContent = '删除会话？';
  get('delete-description').textContent = `「${editingConversation.title}」的消息和生成图片将一并删除。`;
  get('rename-form').hidden = true;
  get('delete-confirmation').hidden = false;
  historyError();
  get('delete-confirmation').querySelector('.dialog-cancel').focus();
}

async function changeConversation(remove) {
  if (historyBusy) return;
  historyBusy = true;
  const { id } = editingConversation;
  const dialog = get('history-dialog');
  const controls = dialog.querySelectorAll('button, input');
  historyError();
  const title = get('conversation-name').value;
  controls.forEach((control) => { control.disabled = true; });
  try {
    const path = `/api/conversations/${id}`;
    if (remove) {
      await api(path, { method: 'DELETE' });
      historyRequest++;
      conversations = conversations.filter((chat) => chat.id !== id);
      dialog.close();
      if (activeId === id) await openConversation(null);
      else renderHistory();
    } else {
      const { conversation } = await (await post(path, { title }, 'PATCH')).json();
      historyRequest++;
      conversations = conversations.map((chat) => chat.id === id ? conversation : chat);
      renderHistory();
      dialog.close();
    }
  } catch (error) {
    historyError(error.message);
  } finally {
    historyBusy = false;
    controls.forEach((control) => { control.disabled = false; });
  }
}

function chatBusy() {
  return !currentUser || loading || creating || runs.has(activeId) || turns.some((turn) => turn.status === 'running');
}

function updateComposer() {
  const busy = chatBusy();
  const ref = turns.find((turn) => turn.id === referenceId && turn.imageUrl);
  const latest = turns.findLast((turn) => turn.imageUrl);
  get('reference').hidden = !ref;
  if (ref) {
    get('reference-image').src = `/api/images/${ref.id}`;
    get('reference-label').textContent = `使用第 ${turns.indexOf(ref) + 1} 轮的图片`;
  }
  promptBox.placeholder = modeBox.value === 'edit' ? '描述你想对原图做的改动…' : '发消息，或描述你想生成的图片…';
  promptBox.required = !attachment;
  modeBox.disabled = Boolean(attachment);
  get('skill-attachment').hidden = !attachment;
  get('skill-attachment-label').textContent = attachment?.label ?? '';
  get('mode-hint').textContent = attachment ? '发送后预览技能' : {
    auto: latest ? '改图时默认沿用最近一张' : '自动识别文字、生图和改图',
    text: 'LM Studio', generate: 'FastSD CPU',
    edit: ref ? 'FastSD CPU' : latest ? '使用最近一张图片' : '请先生成一张图片',
  }[modeBox.value];
  get('send').disabled = busy || (!attachment && !promptBox.value.trim())
    || (modeBox.value === 'edit' && !latest);
  get('list-skills').disabled = busy;
  for (const control of thread.querySelectorAll('.confirm-skill')) control.disabled = busy;
}

function prepareEdit(turn) {
  attachment = null;
  referenceId = turn.id;
  modeBox.value = 'edit';
  updateComposer();
  promptBox.focus();
}

function renderImage(turn, result) {
  const image = el('img', 'result-image');
  image.addEventListener('error', () => { image.src = `/api/images/${turn.id}`; }, { once: true });
  image.src = turn.imageUrl;
  image.alt = turn.mode === 'edit' ? '编辑后的图片' : '生成的图片';
  image.width = image.height = 512;
  image.loading = 'lazy';
  const preview = button('', () => {
    get('preview').src = `/api/images/${turn.id}`;
    get('lightbox').showModal();
  }, 'preview-button');
  preview.setAttribute('aria-label', '放大查看图片');
  preview.append(image);
  result.append(preview);

  const bar = el('div', 'image-actions');
  bar.append(button('基于此图修改', () => prepareEdit(turn)));
  if (turn.sourceImageId) {
    bar.append(button('查看原图', () => get(`turn-${turn.sourceImageId}`)?.scrollIntoView({ block: 'start' })));
  }
  const download = el('a', 'action', '保存');
  download.href = `/api/images/${turn.id}?download=1`;
  bar.append(download);
  if (turn.latency != null) bar.append(el('span', 'latency', `${Math.round(turn.latency)} 秒`));
  result.append(bar);
}

function renderSources(sources) {
  if (!sources.length) return el('p', 'knowledge-empty', '知识库与插件未检索到相关内容');
  const knowledge = sources.some((source) => source.docName || source.kind === 'plugin' || source.kind === 'wiki');
  const details = el('details', 'sources');
  if (!knowledge) {
    details.append(el('summary', '', `调解话术参考 · ${sources.length} 条`));
    const entries = el('ol', 'source-list');
    for (const { workbook, sheet, row, category, scenario, wording } of sources) {
      const entry = el('li');
      entry.append(el('strong', '', scenario ? `${category} · ${scenario}` : category));
      entry.append(el('p', 'source-quote', wording));
      entry.append(el('small', '', `${workbook} · ${sheet} · 第 ${row} 行`));
      entries.append(entry);
    }
    details.append(entries);
    return details;
  }
  const wikiCount = sources.filter(({ kind }) => kind === 'wiki').length;
  details.append(el('summary', '', `参考资料 · ${sources.length} 条${wikiCount ? '（含文档摘要）' : ''}`));
  const entries = el('ol', 'source-list');
  for (const [index, source] of sources.entries()) {
    const entry = el('li');
    const title = [source.docName, source.heading && source.heading !== source.docName ? source.heading : '']
      .filter(Boolean).join(' · ');
    const heading = el('strong', '', `[${index + 1}] ${title || '知识库资料'}`);
    if (source.kind === 'plugin') heading.append(el('span', 'source-tag', '插件'));
    else if (source.kind === 'wiki') heading.append(el('span', 'source-tag', '摘要'));
    entry.append(heading);
    if (source.text) entry.append(el('p', 'source-quote', source.text));
    const meta = el('div', 'source-meta');
    if (source.page) meta.append(el('small', '', `第 ${source.page} 页`));
    if (source.kbName) meta.append(el('small', '', source.kbName));
    if (source.folderName) meta.append(el('small', '', source.folderName));
    if (source.provider) {
      meta.append(el('small', '', source.provider === 'feishu' ? '飞书云文档' : source.provider === 'tencent-docs' ? '腾讯文档' : source.provider));
    }
    if (source.kbId && source.docId && source.page) {
      meta.append(button('查看页图', () => showPageImage(source.kbId, source.docId, source.page)));
    }
    if (source.url) {
      const link = el('a', 'action', '打开原文');
      link.href = source.url;
      link.target = '_blank';
      link.rel = 'noreferrer';
      meta.append(link);
    }
    if (meta.childElementCount) entry.append(meta);
    entries.append(entry);
  }
  details.append(entries);
  return details;
}

function renderTurnScope(turn) {
  const parts = [];
  for (const item of turn.kbScope ?? []) {
    parts.push(`知识库「${item.kbName}${item.folderName ? ` / ${item.folderName}` : ''}」`);
  }
  for (const item of turn.pluginScope ?? []) {
    const count = item.documents?.length;
    parts.push(`${item.label ?? item.provider}${count ? ` · ${count} 篇文档` : ''}`);
  }
  return parts.length ? el('p', 'turn-scope', `依据：${parts.join('、')}`) : null;
}

function renderSkillInstall(turn) {
  const { skills, draft, installed } = turn.skillInstall;
  const card = el('section', 'skill-card');
  card.append(el('h3', '', installed ? '已安装技能' : '待安装技能'));
  const list = el('ul');
  for (const { name, description } of skills) {
    const item = el('li');
    item.append(el('strong', '', `$${name}`), el('p', '', description));
    list.append(item);
  }
  card.append(list);
  if (installed) return card;

  let editor;
  if (draft !== null) {
    editor = el('textarea', 'skill-draft');
    editor.id = `skill-draft-${turn.id}`;
    editor.rows = 8;
    editor.spellcheck = false;
    editor.value = skillEdits.get(turn.id) ?? draft;
    editor.addEventListener('input', () => skillEdits.set(turn.id, editor.value));
    const label = el('label', '', 'SKILL.md 草稿');
    label.htmlFor = editor.id;
    card.append(label, editor);
  }
  const confirm = button('确认安装', (event) => {
    void sendMessage(event, {
      prompt: '确认安装',
      skillConfirmationId: turn.id,
      skillDraft: editor?.value,
    });
  }, 'primary-action confirm-skill');
  const actions = el('div', 'skill-card-actions');
  actions.append(el('small', '', '安装会更新同名技能。'), confirm);
  card.append(actions);
  return card;
}

function renderTurn(turn) {
  const row = el('article', 'turn');
  row.id = `turn-${turn.id}`;
  const user = el('div', 'user-message');
  user.append(el('p', 'user-bubble', turn.prompt));
  row.append(user);

  const assistant = el('div', 'assistant');
  const icon = el('span', 'assistant-icon', '✦');
  icon.setAttribute('aria-hidden', 'true');
  const result = el('div', 'result');
  const provider = turn.mode === 'text' ? '模型服务' : ['generate', 'edit'].includes(turn.mode) ? 'FastSD CPU' : 'AIChater';
  result.append(el('div', 'provider-name', provider));
  if (turn.skill) result.append(el('span', 'applied-skill', `技能 $${turn.skill}`));
  if (turn.text || (turn.mode === 'text' && turn.status === 'running')) {
    result.append(el('div', 'reply', turn.text));
  }
  if (turn.imageUrl) renderImage(turn, result);
  else if (turn.status === 'done' && ['generate', 'edit'].includes(turn.mode)) {
    result.append(el('p', 'image-deleted', '图片已删除'));
  }
  if (turn.status === 'running' && !turn.text) {
    const label = phases[turn.phase] || (turn.mode === 'edit' ? 'FastSD CPU 正在改图'
      : turn.mode === 'generate' ? 'FastSD CPU 正在生图' : '正在处理');
    const progress = el('div', 'progress');
    progress.setAttribute('role', 'status');
    const elapsed = el('time', 'elapsed');
    elapsed.dateTime = turn.createdAt;
    progress.append(el('i', 'spinner'), el('span', '', label), elapsed);
    result.append(progress);
  }
  if (turn.error) {
    const rowError = el('div', 'turn-error');
    rowError.append(el('p', '', turn.error), button('重新填写', () => {
      promptBox.value = turn.prompt;
      modeBox.value = turn.mode === 'skill' ? 'auto' : turn.mode;
      referenceId = turn.sourceImageId;
      updateComposer();
      promptBox.focus();
    }));
    result.append(rowError);
  }
  if (turn.skillInstall) result.append(renderSkillInstall(turn));
  const scope = renderTurnScope(turn);
  if (scope) result.append(scope);
  if (turn.sources && turn.status !== 'running') result.append(renderSources(turn.sources));
  assistant.append(icon, result);
  row.append(assistant);
  return row;
}

function nearBottom() {
  return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 100;
}

function updateElapsed() {
  for (const clock of thread.querySelectorAll('.elapsed')) {
    const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(clock.dateTime)) / 1000));
    clock.textContent = seconds ? `${seconds} 秒` : '';
  }
}

function renderThread(forceScroll = false) {
  const follow = forceScroll || nearBottom();
  get('empty').hidden = turns.length > 0 || loading;
  thread.hidden = !turns.length;
  thread.replaceChildren(...turns.map(renderTurn));
  updateElapsed();
  updateComposer();
  if (follow) viewport.scrollTop = viewport.scrollHeight;
}

async function loadConversation(id, forceScroll = false) {
  const current = revision;
  const { turns: stored } = await (await api(`/api/conversations/${id}`)).json();
  if (activeId !== id || revision !== current) return;
  const run = runs.get(id)?.turn;
  turns = stored.map((turn) => turn.status === 'running' && turn.id === run?.id ? run : turn);
  loading = false;
  renderThread(forceScroll);
}

async function openConversation(id) {
  if (!currentUser || creating) return;
  const current = ++revision;
  activeId = id;
  localStorage.setItem(`aichat:conversation:${currentUser.id}`, id || '');
  turns = [];
  referenceId = null;
  attachment = null;
  skillEdits.clear();
  get('skill-menu').open = false;
  loading = Boolean(id);
  promptBox.value = '';
  modeBox.value = 'auto';
  notice();
  sidebar(false);
  renderHistory();
  renderThread(true);
  if (!id) return promptBox.focus();
  try {
    await loadConversation(id, true);
  } catch (error) {
    if (revision !== current) return;
    loading = false;
    notice(error.message);
    renderThread();
  }
}

function applyTurn(id, turn, deltaOnly = false) {
  if (activeId !== id) return;
  const index = turns.findIndex((item) => item.id === turn.id);
  if (index === -1) turns.push(turn);
  else turns[index] = turn;
  const reply = deltaOnly && get(`turn-${turn.id}`)?.querySelector('.reply');
  if (reply && reply.textContent) {
    const follow = nearBottom();
    reply.textContent = turn.text;
    if (follow) viewport.scrollTop = viewport.scrollHeight;
  } else {
    const old = get(`turn-${turn.id}`);
    if (old) {
      const follow = nearBottom();
      old.replaceWith(renderTurn(turn));
      updateElapsed();
      updateComposer();
      if (follow) viewport.scrollTop = viewport.scrollHeight;
    } else renderThread(true);
  }
}

async function sendMessage(event, request) {
  event.preventDefault();
  if (request ? chatBusy() : get('send').disabled) return;
  const attached = request ? null : attachment;
  const input = promptBox.value.trim();
  const prompt = request?.prompt ?? (input || `安装技能包 ${attached.label}`);
  const mode = request ? 'text' : modeBox.value;
  const sourceImageId = request ? null : referenceId;
  let id = activeId;
  let run;
  notice();
  try {
    let skillBundle;
    if (!id || attached) {
      creating = true;
      updateComposer();
      let conversation;
      try {
        if (attached) skillBundle = await readSkillAttachment(attached);
        if (!id) ({ conversation } = await (await post('/api/conversations', { prompt })).json());
      } finally {
        creating = false;
      }
      if (conversation) {
        id = activeId = conversation.id;
        localStorage.setItem(`aichat:conversation:${currentUser.id}`, id);
        conversations.unshift(conversation);
        renderHistory();
      }
    }
    run = { turn: null, ended: false };
    runs.set(id, run);
    if (!request) {
      promptBox.value = '';
      referenceId = null;
      attachment = null;
      if (sourceImageId) modeBox.value = 'auto';
    }
    updateComposer();
    const response = await post(`/api/conversations/${id}/messages`, {
      prompt, mode, sourceImageId, skillBundle,
      ...(request ? {} : { knowledge: knowledgeMounts(), plugins: pluginMounts() }),
      ...request,
    });
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('聊天服务未返回 SSE。');
    for await (const { event: type, data } of readEvents(response.body)) {
      const value = JSON.parse(data);
      if (type === 'skill-installed') {
        if (activeId === id) {
          const target = turns.find(({ id }) => id === value.turnId);
          skillEdits.delete(value.turnId);
          if (target) applyTurn(id, { ...target, skillInstall: value.skillInstall });
        }
        continue;
      }
      if (value.turn) run.turn = value.turn;
      if (!run.turn) continue;
      if (type === 'mode') Object.assign(run.turn, value);
      if (type === 'status') run.turn.phase = value.phase;
      if (type === 'delta') run.turn.text += value.text;
      if (type === 'image' || type === 'sources' || type === 'skill') Object.assign(run.turn, value);
      if (type === 'done' || type === 'error') run.ended = true;
      applyTurn(id, run.turn, type === 'delta');
    }
    if (!run.ended) throw new Error('实时连接已中断，正在恢复会话。');
  } catch (error) {
    if (activeId === id) {
      notice(error.message);
      if (!request && !promptBox.value && !attachment && !run?.turn) {
        promptBox.value = input;
        attachment = attached;
        modeBox.value = mode;
        referenceId = sourceImageId;
      }
    }
  } finally {
    if (run) runs.delete(id);
    updateComposer();
    try {
      if (id && activeId === id && !run?.ended) await loadConversation(id);
      await loadHistory();
    } catch (error) {
      if (activeId === id) notice(error.message);
    }
  }
}

async function loadHistory() {
  const request = ++historyRequest;
  const data = await (await api('/api/conversations')).json();
  if (request !== historyRequest) return;
  conversations = data.conversations;
  renderHistory();
}

async function checkServices() {
  get('refresh-status').disabled = true;
  try {
    const state = await (await api('/api/status')).json();
    for (const key of ['text', 'image', 'storage']) {
      const row = get(`${key}-service`);
      row.dataset.state = state[key] ? 'online' : 'offline';
      row.querySelector('small').textContent = state[key] ? '在线' : '离线';
    }
    get('text-service').title = state.model;
    const knowledge = get('knowledge-service');
    knowledge.dataset.state = state.knowledgeCount > 0 ? 'online' : 'offline';
    knowledge.querySelector('small').textContent = state.knowledgeOnline === false ? '离线' : state.knowledgeCount ? `${state.knowledgeCount} 条` : '未导入';
  } catch {
    for (const key of ['text', 'image', 'storage', 'knowledge']) {
      const row = get(`${key}-service`);
      delete row.dataset.state;
      row.querySelector('small').textContent = '未知';
    }
  } finally {
    get('refresh-status').disabled = false;
  }
}

form.addEventListener('submit', sendMessage);
promptBox.addEventListener('input', updateComposer);
promptBox.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  if (!get('send').disabled) form.requestSubmit();
});
modeBox.addEventListener('change', () => {
  if (modeBox.value !== 'edit') referenceId = null;
  updateComposer();
});
get('clear-reference').addEventListener('click', () => { referenceId = null; updateComposer(); });
get('clear-skill-attachment').addEventListener('click', () => { attachment = null; updateComposer(); promptBox.focus(); });
for (const id of ['skill-file', 'skill-folder']) {
  const picker = get(id);
  get(`choose-${id}`).addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const files = [...picker.files];
    picker.value = '';
    if (!files.length || creating) return;
    get('skill-menu').open = false;
    try {
      attachment = skillAttachment(files, id === 'skill-folder');
      modeBox.value = 'auto';
      referenceId = null;
      notice();
      updateComposer();
      promptBox.focus();
    } catch (error) {
      notice(error.message);
    }
  });
}
get('list-skills').addEventListener('click', (event) => {
  get('skill-menu').open = false;
  void sendMessage(event, { prompt: '查看已安装技能' });
});
get('new-chat').addEventListener('click', () => openConversation(null));
get('sidebar-toggle').addEventListener('click', () => sidebar(!get('sidebar').classList.contains('open')));
get('refresh-status').addEventListener('click', checkServices);
get('rename-form').addEventListener('submit', (event) => { event.preventDefault(); void changeConversation(false); });
get('ask-delete').addEventListener('click', confirmConversationDeletion);
get('confirm-delete').addEventListener('click', () => changeConversation(true));
get('history-dialog').addEventListener('cancel', (event) => { if (historyBusy) event.preventDefault(); });
for (const cancel of document.querySelectorAll('#history-dialog .dialog-cancel')) {
  cancel.addEventListener('click', () => get('history-dialog').close());
}
get('logout').addEventListener('click', async () => {
  const logout = get('logout');
  logout.disabled = true;
  try {
    await post('/api/auth/logout', {});
    location.replace('/login');
  } catch (error) {
    notice(error.message);
    logout.disabled = false;
  }
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
for (const shortcut of document.querySelectorAll('[data-prompt]')) {
  shortcut.addEventListener('click', () => {
    promptBox.value = shortcut.dataset.prompt;
    modeBox.value = 'auto';
    updateComposer();
    promptBox.focus();
  });
}
get('lightbox').addEventListener('click', (event) => {
  if (event.target === get('lightbox')) get('lightbox').close();
});

let polling = false;
setInterval(async () => {
  updateElapsed();
  if (polling || !activeId || runs.has(activeId) || !turns.some((turn) => turn.status === 'running')) return;
  polling = true;
  const id = activeId;
  try {
    await loadConversation(id);
    if (activeId === id) notice();
  } catch (error) {
    if (activeId === id) notice(error.message);
  } finally {
    polling = false;
  }
}, 1500);

initKnowledge({ api, post, notify: notice, refreshComposer: updateComposer });
initPlugins({ api, post, notify: notice, refreshComposer: updateComposer });
initSettings({ api, post, notify: notice });

checkServices();
try {
  const { user } = await (await api('/api/auth/session')).json();
  if (!user) location.replace('/login');
  else {
    currentUser = user;
    get('account-name').textContent = user.username;
    get('account-name').title = user.username;
    get('account').hidden = false;
    await loadHistory();
    const saved = localStorage.getItem(`aichat:conversation:${user.id}`) ?? localStorage.getItem('aichat:conversation');
    if (!activeId && !creating && conversations.some((chat) => chat.id === saved)) await openConversation(saved);
  }
} catch (error) {
  notice(error.message);
}
updateComposer();
