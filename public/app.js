import { readEvents } from './sse.js';
import { chatFilesError, maxChatFiles, maxChatFileBytes, maxChatFilesBytes } from './chat-files.js';
import { readSkillAttachment, skillAttachment } from './skills.js';
import { api, post } from './api.js';
import { initKnowledge, knowledgeMounts, showPageImage } from './kb.js';
import { initPlugins, pluginMounts } from './plugins.js';
import { initSettings } from './settings.js?v=20261220h';
import { showChat } from './panel.js';
import { initClarification } from './clarification.js?v=20261220bb';

const get = (id) => document.getElementById(id);
const form = get('composer');
const promptBox = get('prompt');
const modeBox = get('mode');
const viewport = get('viewport');
const thread = get('thread');
const filePicker = get('chat-file-picker');
const sidebarPanel = get('sidebar');
const sidebarCollapse = get('sidebar-collapse');
const mobileLayout = matchMedia('(max-width: 730px)');
const historyMenu = get('history-menu');
const accountMenu = get('account-menu');
const account = get('account');
const runs = new Map();
const skillEdits = new Map();
const messageEdits = new Map();
const clarificationDrafts = new Map();
const phases = {
  routing: '正在判断请求类型', writing: '模型正在生成回复', reasoning: '模型正在思考',
  retrieving: '正在检索知识库与插件',
  'reading-attachments': '正在读取附件',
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
let messageFiles = [];
let creating = false;
let loading = false;
let revision = 0;
let historyRequest = 0;
let historyMenuTarget;
let renameDraft;
let deleteTarget;
let deletingConversation = false;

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

function setMessageFiles(files) {
  messageFiles = files;
  renderMessageFiles();
}

function renderMessageFiles() {
  const list = get('chat-files');
  list.replaceChildren();
  list.hidden = !messageFiles.length;
  for (const file of messageFiles) {
    const chip = el('li', 'reference chat-file-chip');
    const name = el(file.url ? 'a' : 'span', 'chat-file-name', file.name);
    name.title = file.name;
    if (file.url) {
      name.href = `${file.url}?download=1`;
      name.download = file.name;
    }
    chip.append(name);
    if (file.removing || !file.url) {
      const status = el('small', '', file.removing ? '正在移除…' : file.error ? '上传失败' : '上传中…');
      status.setAttribute('role', 'status');
      status.title = file.error ?? '';
      chip.append(status);
    }
    if (file.error && !file.removing) {
      chip.append(button('重试', () => uploadMessageFile(file), 'chat-file-retry'));
    }
    const remove = button('×', () => {
      if (!creating) void removeMessageFile(file);
      promptBox.focus();
    }, 'chat-file-remove');
    remove.disabled = Boolean(file.removing);
    remove.setAttribute('aria-label', `移除附件 ${file.name}`);
    chip.append(remove);
    list.append(chip);
  }
}

function uploadMessageFile(file) {
  if (file.upload || !file.input || file.removing) return;
  file.error = null;
  file.upload = api(`/api/chat-files?${new URLSearchParams({ name: file.name })}`, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file.input,
  }).then(async (response) => {
    const { attachment: uploaded } = await response.json();
    file.url = uploaded.url;
    file.input = null;
  }).catch((error) => {
    file.error = error.message;
    if (messageFiles.includes(file) && !file.removing) notice(error.message);
  }).finally(() => {
    file.upload = null;
    if (messageFiles.includes(file)) {
      renderMessageFiles();
      updateComposer();
    }
  });
  renderMessageFiles();
  updateComposer();
}

async function removeMessageFile(file) {
  if (file.removing) return;
  file.removing = true;
  renderMessageFiles();
  updateComposer();
  try {
    await file.upload;
    if (file.url) await api(file.url, { method: 'DELETE' });
    setMessageFiles(messageFiles.filter((item) => item !== file));
  } catch (error) {
    file.removing = false;
    if (messageFiles.includes(file)) notice(error.message);
    renderMessageFiles();
  } finally {
    updateComposer();
  }
}

function addMessageFiles(files) {
  if (!files.length || creating || !currentUser || waitingClarification()) return;
  if (attachment) return notice('请先发送或移除技能包，再添加聊天附件。');
  const additions = files.map((input) => ({ input, name: input.name, size: input.size }));
  const next = [...messageFiles, ...additions];
  const invalid = chatFilesError(next);
  if (invalid) return notice(invalid);
  setMessageFiles(next);
  modeBox.value = 'text';
  referenceId = null;
  notice();
  for (const file of additions) uploadMessageFile(file);
  promptBox.focus();
}

function sidebar(open) {
  sidebarPanel.classList.toggle('open', open);
  get('sidebar-toggle').setAttribute('aria-expanded', String(open));
  if (!open) {
    hideHistoryMenu();
    if (accountMenu.matches(':popover-open')) accountMenu.hidePopover();
  }
}

function toggleSidebarWidth() {
  if (mobileLayout.matches) {
    sidebar(false);
    get('sidebar-toggle').focus();
    return;
  }
  const follow = nearBottom();
  hideHistoryMenu();
  const collapsed = sidebarPanel.parentElement.classList.toggle('sidebar-collapsed');
  sidebarCollapse.title = collapsed ? '展开侧栏' : '收起侧栏';
  sidebarCollapse.setAttribute('aria-label', sidebarCollapse.title);
  sidebarCollapse.setAttribute('aria-expanded', String(!collapsed));
  if (follow) viewport.scrollTop = viewport.scrollHeight;
}

function calendarDay(date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

function historyDateLabel(updatedAt, today) {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return '日期未知';
  const days = today - calendarDay(date);
  if (days <= 0) return '今天';
  if (days <= 7) return '7 天内';
  if (days <= 30) return '30 天内';
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function renderHistory() {
  get('chat-title').textContent = conversations.find((chat) => chat.id === activeId)?.title || '新会话';
  const list = get('history-list');
  const keepRenameFocus = document.activeElement?.classList.contains('history-name-input');
  hideHistoryMenu();
  const content = document.createDocumentFragment();
  if (!conversations.length) content.append(el('p', 'history-empty', '暂无历史会话'));
  const today = calendarDay(new Date());
  const groups = new Map();
  for (const chat of conversations) {
    const dateLabel = historyDateLabel(chat.updatedAt, today);
    if (!groups.has(dateLabel)) {
      const section = el('section', 'history-group');
      section.append(el('h2', 'history-group-date', dateLabel));
      groups.set(dateLabel, section);
      content.append(section);
    }
    const row = el('div', 'history-row');
    row.dataset.conversationId = chat.id;
    groups.get(dateLabel).append(row);
    if (renameDraft?.id === chat.id) {
      row.append(renderConversationRename(renameDraft));
      continue;
    }
    const node = button(chat.title, () => openConversation(chat.id), 'history-item');
    node.title = chat.title;
    if (activeId === chat.id) node.setAttribute('aria-current', 'page');
    const options = button('⋯', (event) => showHistoryMenu(chat, event.currentTarget), 'history-options');
    options.setAttribute('aria-label', `管理会话 ${chat.title}`);
    options.setAttribute('aria-haspopup', 'menu');
    options.setAttribute('aria-controls', historyMenu.id);
    options.setAttribute('aria-expanded', 'false');
    row.append(node, options);
  }
  list.replaceChildren(content);
  if (keepRenameFocus) list.querySelector('.history-name-input')?.focus({ preventScroll: true });
}

function historyError(message = '') {
  const error = get('history-error');
  error.textContent = message;
  error.hidden = !message;
}

function hideHistoryMenu() {
  if (historyMenu.matches(':popover-open')) historyMenu.hidePopover();
}

function positionSidebarMenu(menu, trigger, alignEnd = false) {
  const anchor = trigger.getBoundingClientRect();
  const { width, height } = menu.getBoundingClientRect();
  const top = anchor.bottom + height + 12 <= innerHeight ? anchor.bottom + 4 : Math.max(8, anchor.top - height - 4);
  const left = Math.max(8, Math.min(alignEnd ? anchor.right - width : anchor.left, innerWidth - width - 8));
  menu.style.top = top + 'px';
  menu.style.left = left + 'px';
}

function showHistoryMenu(chat, trigger) {
  const same = historyMenuTarget?.trigger === trigger && historyMenu.matches(':popover-open');
  hideHistoryMenu();
  if (same) return;
  historyMenuTarget = { chat, trigger };
  trigger.setAttribute('aria-expanded', 'true');
  historyMenu.showPopover();
  positionSidebarMenu(historyMenu, trigger);
  historyMenu.querySelector('button').focus({ preventScroll: true });
}

function conversationOptions(id) {
  return get('history-list').querySelector(`[data-conversation-id="${id}"] .history-options`);
}

function renderConversationRename(draft) {
  const editor = el('form', 'history-rename');
  const input = el('input', 'history-name-input');
  input.value = draft.title;
  input.maxLength = 160;
  input.required = true;
  input.disabled = draft.saving;
  input.setAttribute('aria-label', '会话名称');
  input.title = '按 Enter 保存，按 Esc 取消';
  const error = el('p', 'history-rename-error', draft.error);
  error.hidden = !draft.error;
  error.setAttribute('role', 'alert');
  input.addEventListener('input', () => {
    draft.title = input.value;
    draft.error = '';
    error.hidden = true;
  });
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.isComposing || draft.saving) return;
    event.preventDefault();
    renameDraft = null;
    renderHistory();
    conversationOptions(draft.id)?.focus({ preventScroll: true });
  });
  editor.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (draft.saving || !draft.title.trim()) return;
    draft.saving = input.disabled = true;
    try {
      const { conversation } = await (await post(`/api/conversations/${draft.id}`, { title: draft.title }, 'PATCH')).json();
      historyRequest++;
      conversations = conversations.map((chat) => chat.id === draft.id ? conversation : chat);
      if (renameDraft === draft) renameDraft = null;
      renderHistory();
      if (!renameDraft) conversationOptions(draft.id)?.focus({ preventScroll: true });
    } catch (failure) {
      draft.error = failure.message;
      if (renameDraft === draft) renderHistory();
    } finally {
      draft.saving = false;
      const liveInput = get('history-list').querySelector(`[data-conversation-id="${draft.id}"] .history-name-input`);
      if (liveInput) liveInput.disabled = false;
    }
  });
  editor.append(input, error);
  return editor;
}

function startConversationRename(chat) {
  renameDraft = { id: chat.id, title: chat.title };
  renderHistory();
  const input = get('history-list').querySelector('.history-name-input');
  input.focus({ preventScroll: true });
  input.select();
}

function confirmConversationDeletion(chat) {
  deleteTarget = chat;
  get('delete-description').textContent = `「${chat.title}」的消息和生成图片将一并删除。`;
  historyError();
  get('history-dialog').showModal();
  get('cancel-delete').focus();
}

async function deleteConversation() {
  if (deletingConversation || !deleteTarget) return;
  deletingConversation = true;
  const { id } = deleteTarget;
  const dialog = get('history-dialog');
  const controls = dialog.querySelectorAll('button');
  historyError();
  controls.forEach((control) => { control.disabled = true; });
  try {
    await api(`/api/conversations/${id}`, { method: 'DELETE' });
    historyRequest++;
    conversations = conversations.filter((chat) => chat.id !== id);
    if (renameDraft?.id === id) renameDraft = null;
    dialog.close();
    if (activeId === id) await openConversation(null);
    else renderHistory();
  } catch (error) {
    historyError(error.message);
  } finally {
    deletingConversation = false;
    controls.forEach((control) => { control.disabled = false; });
  }
}

function chatBusy() {
  return !currentUser || loading || creating || runs.has(activeId) || turns.some((turn) => turn.status === 'running');
}

function waitingClarification() {
  return turns.find((turn) => turn.status === 'waiting_clarification')?.clarification;
}

function updateComposer() {
  const busy = chatBusy();
  const waiting = waitingClarification();
  form.hidden = get('composer-keyboard-hint').hidden = Boolean(waiting);
  const ref = turns.find((turn) => turn.id === referenceId && turn.imageUrl);
  const latest = turns.findLast((turn) => turn.imageUrl);
  get('reference').hidden = !ref;
  if (ref) {
    get('reference-image').src = `/api/images/${ref.id}`;
    get('reference-label').textContent = `使用第 ${turns.indexOf(ref) + 1} 轮的图片`;
  }
  promptBox.placeholder = messageFiles.length ? '输入关于附件的问题…'
    : modeBox.value === 'edit' ? '描述你想对原图做的改动…' : '发消息，或描述你想生成的图片…';
  promptBox.required = !attachment && !messageFiles.length;
  modeBox.disabled = Boolean(attachment || messageFiles.length);
  get('choose-chat-files').disabled = !currentUser || creating || Boolean(waiting);
  get('skill-attachment').hidden = !attachment;
  get('skill-attachment-label').textContent = attachment?.label ?? '';
  get('send').disabled = busy || Boolean(waiting) || (!attachment && !messageFiles.length && !promptBox.value.trim())
    || messageFiles.some(({ url, removing }) => !url || removing) || (modeBox.value === 'edit' && !latest);
  get('list-skills').disabled = busy || Boolean(waiting);
  for (const control of thread.querySelectorAll('.clarification-option, .clarification-switch')) control.disabled = busy;
  for (const control of thread.querySelectorAll('.confirm-skill, .clarification-resume')) control.disabled = busy || Boolean(waiting);
  for (const editor of thread.querySelectorAll('.clarification-free-reply')) {
    const text = editor.elements.answer;
    text.readOnly = busy;
    editor.querySelector('button').disabled = busy || !text.value.trim();
  }
  for (const control of thread.querySelectorAll('.message-edit-submit')) {
    control.disabled = busy || Boolean(waiting) || !control.form.elements.message.value.trim();
  }
}

function prepareEdit(turn) {
  if (waitingClarification()) return;
  if (messageFiles.length) return notice('请先发送或移除聊天附件，再编辑图片。');
  attachment = null;
  referenceId = turn.id;
  modeBox.value = 'edit';
  updateComposer();
  promptBox.focus();
}

function renderClarification(turn) {
  const { clarificationId, question, options, allowFreeText, candidateCount } = turn.clarification;
  const deferred = turn.status === 'deferred_clarification';
  const card = el('div', 'clarification-card');
  const heading = el('div', 'clarification-card-heading');
  heading.append(el('span', 'clarification-icon', ''), el('strong', '', deferred ? '待回复的澄清' : '需要补充信息'));
  heading.firstChild.setAttribute('aria-hidden', 'true');
  if (Number.isInteger(candidateCount)) heading.append(el('span', 'field-hint', `找到 ${candidateCount} 笔订单`));
  if (!deferred) {
    const close = button('×', () => sendMessage(null, { clarificationId, defer: true }), 'clarification-switch');
    close.title = '切回普通聊天';
    close.setAttribute('aria-label', close.title);
    heading.append(close);
  }
  const message = el('p', 'clarification-question', question);
  message.id = 'clarification-question-' + clarificationId;
  card.append(heading, message);
  if (deferred) {
    card.append(button('回复澄清', () => sendMessage(null, { clarificationId, resume: true }), 'action clarification-resume'));
    return card;
  }
  if (options.length) {
    const choices = el('div', 'clarification-card-options');
    choices.setAttribute('role', 'group');
    choices.setAttribute('aria-labelledby', message.id);
    options.forEach(({ id: optionId, label }, index) => {
      const choice = button('', () => sendMessage(null, { clarificationId, answer: { optionId } }), 'clarification-option');
      const number = el('span', 'clarification-option-number', String(index + 1));
      number.setAttribute('aria-hidden', 'true');
      choice.append(number, el('span', '', label));
      choices.append(choice);
    });
    card.append(choices);
  }
  if (allowFreeText) {
    const editor = el('form', 'clarification-free-reply');
    const text = el('textarea');
    text.id = 'clarification-answer-' + clarificationId;
    text.name = 'answer';
    text.value = clarificationDrafts.get(clarificationId) ?? '';
    text.required = true;
    text.maxLength = 1200;
    text.rows = 2;
    text.placeholder = options.length ? '输入其他答案…' : '输入你的回复…';
    const label = el('label', '', options.length ? '其他' : '回复');
    label.htmlFor = text.id;
    const submit = el('button', 'primary-action', '发送');
    submit.type = 'submit';
    submit.setAttribute('aria-label', '发送澄清回复');
    text.addEventListener('input', () => {
      clarificationDrafts.set(clarificationId, text.value);
      submit.disabled = chatBusy() || !text.value.trim();
    });
    text.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!submit.disabled) editor.requestSubmit();
    });
    editor.addEventListener('submit', (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      void sendMessage(null, { clarificationId, answer: { text: text.value.trim() } });
    });
    const controls = el('div', 'clarification-reply-controls');
    controls.append(text, submit);
    editor.append(label, controls);
    card.append(editor);
  }
  return card;
}

function previewImage(url, alt) {
  get('preview').src = url;
  get('preview').alt = alt;
  get('lightbox').showModal();
}

function renderImage(turn, result) {
  const image = el('img', 'result-image');
  image.addEventListener('error', () => { image.src = `/api/images/${turn.id}`; }, { once: true });
  image.src = turn.imageUrl;
  image.alt = turn.mode === 'edit' ? '编辑后的图片' : '生成的图片';
  image.width = image.height = 512;
  image.loading = 'lazy';
  const preview = button('', () => previewImage(`/api/images/${turn.id}`, image.alt), 'preview-button');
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

function renderUserPrompt(turn) {
  const content = el('div', 'user-prompt');
  const restoreBubble = (focus = false) => {
    messageEdits.delete(turn.id);
    const bubble = renderUserPrompt(turn);
    content.replaceWith(bubble);
    if (focus) bubble.querySelector('.message-edit').focus({ preventScroll: true });
  };
  if (messageEdits.has(turn.id)) {
    content.classList.add('is-editing');
    const editor = el('form', 'message-editor');
    const text = el('textarea');
    text.name = 'message';
    text.value = messageEdits.get(turn.id);
    text.maxLength = 6000;
    text.rows = 3;
    text.required = true;
    text.setAttribute('aria-label', '编辑消息');
    const actions = el('div', 'message-editor-actions');
    const cancel = button('取消', () => restoreBubble(true));
    const submit = el('button', 'primary-action message-edit-submit', '发送');
    submit.type = 'submit';
    const sync = () => { submit.disabled = chatBusy() || Boolean(waitingClarification()) || !text.value.trim(); };
    sync();
    text.addEventListener('input', () => {
      messageEdits.set(turn.id, text.value);
      sync();
    });
    text.addEventListener('keydown', (event) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!cancel.disabled) restoreBubble(true);
      } else if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        if (!submit.disabled) editor.requestSubmit();
      }
    });
    editor.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      cancel.disabled = text.readOnly = true;
      try {
        await sendMessage(null, { prompt: text.value.trim(), mode: 'auto', knowledge: knowledgeMounts(), plugins: pluginMounts() }, () => {
          messageEdits.delete(turn.id);
          const visibleEditor = get(`turn-${turn.id}`)?.querySelector('.user-prompt.is-editing');
          visibleEditor?.replaceWith(renderUserPrompt(turn));
        });
      } finally {
        cancel.disabled = text.readOnly = false;
        sync();
      }
    });
    actions.append(cancel, submit);
    editor.append(text, actions);
    content.append(editor);
    return content;
  }
  const actions = el('div', 'user-message-actions');
  const edit = button('', () => {
    messageEdits.set(turn.id, turn.prompt);
    const editor = renderUserPrompt(turn);
    content.replaceWith(editor);
    const text = editor.querySelector('textarea');
    text.focus({ preventScroll: true });
    text.setSelectionRange(text.value.length, text.value.length);
  }, 'message-action message-edit');
  edit.title = '编辑消息';
  edit.setAttribute('aria-label', edit.title);
  const pencil = el('span', 'message-pencil-icon');
  pencil.setAttribute('aria-hidden', 'true');
  edit.append(pencil);
  let copyReset;
  const copy = button('', async () => {
    try {
      await navigator.clipboard.writeText(turn.prompt);
      copy.dataset.feedback = '已复制';
    } catch {
      copy.dataset.feedback = '复制失败';
    }
    clearTimeout(copyReset);
    copyReset = setTimeout(() => { delete copy.dataset.feedback; }, 2000);
  }, 'message-action message-copy');
  copy.title = '复制消息';
  copy.setAttribute('aria-label', copy.title);
  const sheets = el('span', 'message-copy-icon');
  sheets.setAttribute('aria-hidden', 'true');
  copy.append(sheets);
  actions.append(copy, edit);
  content.append(el('p', 'user-bubble', turn.prompt), actions);
  return content;
}

function renderTurn(turn) {
  const row = el('article', 'turn');
  row.id = `turn-${turn.id}`;
  const user = el('div', 'user-message');
  if (turn.attachments?.length) {
    const list = el('ul', 'chat-files sent-files');
    list.setAttribute('aria-label', '消息附件');
    for (const { name, url, previewUrl, readIssue } of turn.attachments) {
      const item = el('li', 'sent-file');
      if (previewUrl) {
        const image = el('img', 'chat-file-image');
        image.src = previewUrl;
        image.alt = name;
        image.loading = 'lazy';
        const preview = button('', () => previewImage(previewUrl, name), 'chat-file-preview');
        preview.setAttribute('aria-label', `预览 ${name}`);
        preview.append(image);
        item.append(preview);
      }
      const download = el('a', 'action chat-file-download', name);
      download.href = `${url}?download=1`;
      download.download = name;
      download.title = `下载 ${name}`;
      item.append(download);
      if (readIssue) item.append(el('small', 'chat-file-issue', readIssue));
      list.append(item);
    }
    user.append(list);
  }
  if (turn.prompt) user.append(renderUserPrompt(turn));
  row.append(user);

  const assistant = el('div', 'assistant');
  const icon = el('span', 'assistant-icon', '✦');
  icon.setAttribute('aria-hidden', 'true');
  const result = el('div', 'result');
  const orderTurn = turn.process?.some(({ name }) => name.startsWith('order:'))
    || ['scope', 'date', 'order'].includes(turn.clarification?.questionKey);
  const provider = orderTurn ? '订单查询'
    : turn.mode === 'text' ? '模型服务' : ['generate', 'edit'].includes(turn.mode) ? 'FastSD CPU' : 'AIChater';
  result.append(el('div', 'provider-name', provider));
  if (turn.skill) result.append(el('span', 'applied-skill', `技能 $${turn.skill}`));
  if (turn.clarifications?.length) {
    const history = el('details', 'clarification-history');
    history.append(el('summary', '', '已回复 ' + turn.clarifications.length + ' 次澄清'));
    for (const entry of turn.clarifications) {
      history.append(el('p', '', entry.question), el('p', 'clarification-answer', entry.reply.label));
    }
    result.append(history);
  }
  if (turn.clarification) result.append(renderClarification(turn));
  if (turn.status === 'cancelled') result.append(el('p', 'field-hint', '澄清已取消'));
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
  showChat();
  activeId = id;
  localStorage.setItem(`aichat:conversation:${currentUser.id}`, id || '');
  turns = [];
  referenceId = null;
  attachment = null;
  const discardedFiles = messageFiles;
  setMessageFiles([]);
  for (const file of discardedFiles) void removeMessageFile(file);
  skillEdits.clear();
  messageEdits.clear();
  clarificationDrafts.clear();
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

async function sendMessage(event, request, onAccepted) {
  event?.preventDefault();
  if (request ? chatBusy() : get('send').disabled) return;
  const waiting = waitingClarification();
  if (waiting && request?.clarificationId !== waiting.clarificationId) return;
  const reply = Boolean(request?.clarificationId);
  const attached = request ? null : attachment;
  const files = request ? [] : messageFiles;
  const input = promptBox.value.trim();
  const prompt = request?.prompt ?? (input || (attached ? `安装技能包 ${attached.label}` : ''));
  const mode = request || files.length ? 'text' : modeBox.value;
  const sourceImageId = request ? null : referenceId;
  const current = revision;
  let id = activeId;
  let run;
  function restoreDraft() {
    if (request || revision !== current || promptBox.value || attachment || messageFiles.length) return;
    promptBox.value = input;
    attachment = attached;
    setMessageFiles(files);
    modeBox.value = mode;
    referenceId = sourceImageId;
  }
  notice();
  try {
    let skillBundle;
    if (!id || attached) {
      creating = true;
      updateComposer();
      let conversation;
      try {
        if (attached) skillBundle = await readSkillAttachment(attached);
        if (!id) ({ conversation } = await (await post('/api/conversations', { prompt: prompt || files[0]?.name })).json());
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
      setMessageFiles([]);
      if (sourceImageId || files.length) modeBox.value = 'auto';
    }
    updateComposer();
    const path = `/api/conversations/${id}/messages`;
    const message = reply ? request : {
      prompt, mode, sourceImageId, skillBundle,
      ...(files.length ? { attachmentUrls: files.map(({ url }) => url) } : {}),
      ...(request ? {} : { knowledge: knowledgeMounts(), plugins: pluginMounts() }),
      ...request,
    };
    const response = await post(path, message);
    if (request?.cancel || request?.defer || request?.resume) {
      const { turn } = await response.json();
      run.ended = true;
      applyTurn(id, turn);
      return;
    }
    if (!response.headers.get('content-type')?.includes('text/event-stream')) throw new Error('聊天服务未返回 SSE。');
    for await (const { event: type, data } of readEvents(response.body)) {
      const value = JSON.parse(data);
      if (type === 'accepted' && activeId === id && revision === current) {
        if (reply) clarificationDrafts.delete(request.clarificationId);
        onAccepted?.();
      }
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
      if (type === 'execution_step') run.turn.process = [...(run.turn.process ?? []), value.step];
      if (type === 'delta') run.turn.text += value.text;
      if (type === 'image' || type === 'sources' || type === 'skill' || type === 'attachments') Object.assign(run.turn, value);
      if (type === 'done' || type === 'error' || type === 'clarification_required') run.ended = true;
      if (type === 'error' && files.length && !run.turn.attachments?.length) restoreDraft();
      applyTurn(id, run.turn, type === 'delta');
    }
    if (!run.ended) throw new Error('实时连接已中断，正在恢复会话。');
  } catch (error) {
    if (activeId === id) {
      notice(error.message);
      if (!run?.turn) restoreDraft();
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
    if (activeId === id && run?.ended) {
      if (request?.defer) promptBox.focus({ preventScroll: true });
      else if (request?.resume || (waitingClarification() && document.activeElement === document.body)) {
        thread.querySelector('.clarification-option, .clarification-free-reply textarea')?.focus({ preventScroll: true });
      }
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

form.addEventListener('submit', sendMessage);
get('chat-file-help').textContent = `上传文档或图片\n最多 ${maxChatFiles} 个，每个 ${maxChatFileBytes / 1024 ** 2} MB\n合计最多 ${maxChatFilesBytes / 1024 ** 2} MB`;
get('choose-chat-files').addEventListener('click', () => filePicker.click());
filePicker.addEventListener('change', () => {
  const files = [...filePicker.files];
  filePicker.value = '';
  addMessageFiles(files);
});
promptBox.addEventListener('paste', (event) => {
  const clipboard = event.clipboardData;
  if (!clipboard) return;
  const files = [...clipboard.files];
  if (!files.length) {
    for (const item of clipboard.items) {
      const file = item.kind === 'file' ? item.getAsFile() : null;
      if (file) files.push(file);
    }
  }
  if (!files.length) return;
  event.preventDefault();
  addMessageFiles(files);
});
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
    if (messageFiles.length) return notice('请先发送或移除聊天附件，再添加技能包。');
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
get('sidebar-toggle').addEventListener('click', () => sidebar(!sidebarPanel.classList.contains('open')));
sidebarCollapse.addEventListener('click', toggleSidebarWidth);
mobileLayout.addEventListener('change', () => {
  const collapsed = !mobileLayout.matches && sidebarPanel.parentElement.classList.contains('sidebar-collapsed');
  sidebarCollapse.title = collapsed ? '展开侧栏' : '收起侧栏';
  sidebarCollapse.setAttribute('aria-label', sidebarCollapse.title);
  sidebarCollapse.setAttribute('aria-expanded', String(!collapsed));
});
historyMenu.addEventListener('beforetoggle', (event) => {
  if (event.newState === 'closed') {
    historyMenuTarget?.trigger.setAttribute('aria-expanded', 'false');
    historyMenuTarget = null;
  }
});
historyMenu.addEventListener('keydown', (event) => {
  const options = Array.from(historyMenu.querySelectorAll('button'));
  const active = options.indexOf(document.activeElement);
  if (event.key === 'Escape') {
    event.preventDefault();
    const trigger = historyMenuTarget?.trigger;
    hideHistoryMenu();
    trigger?.focus({ preventScroll: true });
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    options[(active + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length].focus();
  } else if (event.key === 'Tab') {
    hideHistoryMenu();
  }
});
get('history-list').addEventListener('scroll', hideHistoryMenu);
window.addEventListener('resize', () => {
  hideHistoryMenu();
  if (accountMenu.matches(':popover-open')) positionSidebarMenu(accountMenu, account, true);
});
document.addEventListener('pointerdown', (event) => {
  if (historyMenuTarget && !historyMenu.contains(event.target) && !historyMenuTarget.trigger.contains(event.target)) hideHistoryMenu();
});
get('rename-conversation').addEventListener('click', () => {
  const chat = historyMenuTarget?.chat;
  hideHistoryMenu();
  if (chat) startConversationRename(chat);
});
get('delete-conversation').addEventListener('click', () => {
  const chat = historyMenuTarget?.chat;
  hideHistoryMenu();
  if (chat) confirmConversationDeletion(chat);
});
get('cancel-delete').addEventListener('click', () => get('history-dialog').close());
get('confirm-delete').addEventListener('click', deleteConversation);
get('history-dialog').addEventListener('cancel', (event) => { if (deletingConversation) event.preventDefault(); });
get('history-dialog').addEventListener('close', () => {
  if (deleteTarget) conversationOptions(deleteTarget.id)?.focus({ preventScroll: true });
  deleteTarget = null;
});
accountMenu.addEventListener('toggle', () => {
  const open = accountMenu.matches(':popover-open');
  account.setAttribute('aria-expanded', String(open));
  if (!open) return;
  get('account-error').hidden = true;
  positionSidebarMenu(accountMenu, account, true);
  accountMenu.querySelector('button').focus({ preventScroll: true });
});
accountMenu.addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  event.preventDefault();
  const items = Array.from(accountMenu.querySelectorAll('button:enabled'));
  const current = items.indexOf(document.activeElement);
  const offset = event.key === 'ArrowDown' ? 1 : -1;
  items[(current + offset + items.length) % items.length]?.focus();
});
get('logout').addEventListener('click', async () => {
  const logout = get('logout');
  const errorMessage = get('account-error');
  errorMessage.hidden = true;
  logout.disabled = true;
  try {
    await post('/api/auth/logout', {});
    location.replace('/login');
  } catch (error) {
    errorMessage.textContent = error.message;
    errorMessage.hidden = false;
    logout.disabled = false;
  }
});
window.addEventListener('pageshow', (event) => {
  if (event.persisted) location.reload();
});
for (const shortcut of document.querySelectorAll('[data-prompt]')) {
  shortcut.addEventListener('click', () => {
    promptBox.value = shortcut.dataset.prompt;
    if (!messageFiles.length) modeBox.value = 'auto';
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
initClarification();
document.addEventListener('page-change', ({ detail: { view } }) => {
  const header = view ? get('page-' + view).querySelector('.page-head') : get('chat-view').querySelector('.header');
  header.prepend(get('sidebar-toggle'));
  sidebar(false);
  updateComposer();
});

try {
  const { user } = await (await api('/api/auth/session')).json();
  if (!user) location.replace('/login');
  else {
    currentUser = user;
    get('account-name').textContent = user.username;
    get('account-name').title = user.username;
    account.setAttribute('aria-label', user.username + '，账号菜单');
    account.hidden = false;
    await loadHistory();
    const saved = localStorage.getItem(`aichat:conversation:${user.id}`) ?? localStorage.getItem('aichat:conversation');
    if (!activeId && !creating && conversations.some((chat) => chat.id === saved)) await openConversation(saved);
  }
} catch (error) {
  notice(error.message);
}
updateComposer();
