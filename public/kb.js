import { openPage } from './panel.js';

let deps = null;
let bases = [];
let activeBaseId = null;
let tree = { folders: [], documents: [] };
let detailId = null;
let mounts = [];
let timer = null;
let kbVisible = false;
let busy = false;

const statusText = {
  queued: '等待解析', parsing: '解析中', embedding: '向量化中', summarizing: '生成摘要中',
  ready: '已完成', error: '失败', deleting: '删除中', delete_error: '删除失败',
};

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

function iconButton(title, onClick, className = 'kb-icon-action') {
  const node = el('button', className, '×');
  node.type = 'button';
  node.title = title;
  node.setAttribute('aria-label', title);
  node.addEventListener('click', onClick);
  return node;
}

function emptyState(title, hint) {
  const box = el('div', 'kb-empty');
  box.append(el('strong', '', title));
  box.append(el('p', '', hint));
  return box;
}

function error(message = '') {
  const box = document.getElementById('kb-error');
  box.textContent = message;
  box.hidden = !message;
}

function folderName(id) {
  return tree.folders.find((folder) => folder.id === id)?.name ?? '';
}

function activeDocs() {
  return tree.documents;
}

function pendingDocs() {
  return tree.documents.some(({ status }) => ['queued', 'parsing', 'embedding', 'summarizing', 'deleting'].includes(status));
}

function syncPolling() {
  const busy = kbVisible && (pendingDocs() || bases.some(({ status }) => status === 'deleting'));
  if (busy) {
    if (!timer) timer = setInterval(() => { void loadBases().catch(() => {}); }, 1800);
  } else if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

function renderMounts() {
  const box = document.getElementById('knowledge-mounts');
  box.replaceChildren();
  box.hidden = !mounts.length;
  for (const mount of mounts) {
    const chip = el('span', 'mount-chip');
    chip.append(el('span', '', `知识库 · ${mount.kbName}${mount.folderName ? ` / ${mount.folderName}` : ''}`));
    chip.append(button('×', () => {
      mounts = mounts.filter((item) => item.kbId !== mount.kbId);
      renderMounts();
      renderOptions();
      deps?.refreshComposer();
    }, 'mount-remove'));
    box.append(chip);
  }
}

function renderOptions() {
  const box = document.getElementById('knowledge-options');
  if (!box) return;
  box.replaceChildren();
  if (!bases.length) {
    box.append(el('p', 'menu-empty', '还没有知识库'));
    return;
  }
  for (const base of bases) {
    if (base.status && base.status !== 'ready') continue;
    const row = el('div', 'mount-option');
    const label = el('label', 'mount-check');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = mounts.some((mount) => mount.kbId === base.id);
    check.addEventListener('change', () => {
      if (check.checked) {
        mounts.push({ kbId: base.id, kbName: base.name, folderId: null, folderName: '' });
      } else {
        mounts = mounts.filter((mount) => mount.kbId !== base.id);
      }
      renderMounts();
      renderOptions();
      deps?.refreshComposer();
    });
    label.append(check, el('span', '', base.name));
    row.append(label);
    if (check.checked) {
      const select = document.createElement('select');
      select.className = 'mount-folder';
      select.append(new Option('全部文件夹', ''));
      for (const folder of tree.folders.length && activeBaseId === base.id ? tree.folders : []) {
        select.append(new Option(folder.name, folder.id));
      }
      const mount = mounts.find((item) => item.kbId === base.id);
      select.value = mount.folderId ?? '';
      select.addEventListener('change', () => {
        mount.folderId = select.value || null;
        mount.folderName = select.value ? folderName(select.value) : '';
        renderMounts();
        renderOptions();
      });
      row.append(select);
    }
    box.append(row);
  }
  box.append(button('管理知识库…', () => {
    document.getElementById('knowledge-menu').open = false;
    void openKnowledgeDialog();
  }));
}

function deleteBase(base) {
  if (base.status === 'deleting') return;
  const retry = base.status === 'delete_error';
  if (!window.confirm(`${retry ? '重试删除' : '删除'}知识库「${base.name}」？其下所有文档、向量、页图与摘要会一并删除，且不可恢复。`)) return;
  error();
  void (async () => {
    try {
      await deps.api(`/api/kb/${base.id}`, { method: 'DELETE' });
      if (activeBaseId === base.id) detailId = null;
      await loadBases();
    } catch (err) {
      error(err.message);
    }
  })();
}

function deleteDocument(doc) {
  if (doc.status === 'deleting') return;
  const retry = doc.status === 'delete_error';
  if (!window.confirm(`${retry ? '重试删除' : '删除'}文档「${doc.name}」？原文、页图、向量与摘要会一并删除，且不可恢复。`)) return;
  error();
  void (async () => {
    try {
      await deps.api(`/api/kb/${activeBaseId}/documents/${doc.id}`, { method: 'DELETE' });
      if (detailId === doc.id) detailId = null;
      await loadTree();
      await loadBases();
    } catch (err) {
      error(err.message);
    }
  })();
}

function renderBaseList() {
  const list = document.getElementById('kb-base-list');
  list.replaceChildren();
  if (!bases.length) list.append(el('p', 'menu-empty', '还没有知识库'));
  for (const base of bases) {
    const status = base.status ?? 'ready';
    const row = el('div', `kb-base-row${base.id === activeBaseId ? ' active' : ''}${status === 'deleting' ? ' busy' : ''}`);
    const name = button(base.name, async () => {
      if (status === 'deleting') return;
      activeBaseId = base.id;
      detailId = null;
      await loadTree();
      renderBaseList();
    }, `kb-base${base.id === activeBaseId ? ' active' : ''}`);
    name.disabled = status === 'deleting';
    name.title = `${base.name} · ${base.docCount ?? 0} 份文档`;
    row.append(name);
    if (status === 'deleting') {
      row.append(el('small', 'kb-base-state', '删除中'));
    } else if (status === 'delete_error') {
      row.append(el('small', 'kb-base-state error', '删除失败'));
      row.append(iconButton('重试删除这个知识库', () => deleteBase(base)));
    } else {
      row.append(iconButton(`删除知识库「${base.name}」`, () => deleteBase(base)));
    }
    list.append(row);
  }
}

function renderTree() {
  const box = document.getElementById('kb-tree');
  box.replaceChildren();
  const active = bases.find((base) => base.id === activeBaseId) ?? null;
  document.getElementById('kb-title').textContent = active?.name ?? '';
  document.getElementById('kb-meta').textContent = active ? `${active.docCount ?? 0} 份文档 · ${active.chunkCount ?? 0} 个片段` : '';
  if (!activeBaseId) {
    box.append(emptyState(
      bases.length ? '先选择一个知识库' : '还没有知识库',
      bases.length ? '在左侧点选知识库，查看其中的文档与索引状态。' : '先在左侧创建知识库，再上传 PDF、Word、Excel 或 CSV。',
    ));
    return;
  }
  const docs = activeDocs();
  if (!docs.length) {
    box.append(emptyState('这个知识库还没有文档', '点右上角「上传文档」添加 PDF、Word、Excel 或 CSV，解析、向量化与摘要会在后台完成。'));
    return;
  }
  for (const doc of docs) box.append(renderDocument(doc, 1));
}

function renderDocument(doc, depth) {
  const row = el('div', `kb-doc-row kb-depth-${Math.min(depth, 5)}`);
  const open = button(doc.name, () => {
    detailId = detailId === doc.id ? null : doc.id;
    renderTree();
    renderDetail();
  }, 'kb-doc-name');
  open.title = doc.name;
  row.append(open);
  const badge = el('span', `kb-badge ${doc.status}`, statusText[doc.status] ?? doc.status);
  if (doc.error) badge.title = doc.error;
  row.append(badge);
  if (doc.status === 'ready') row.append(el('small', '', `${doc.chunkCount} 片段`));
  if (doc.status === 'error') row.append(button('重试', async () => {
    try {
      await deps.post(`/api/kb/${activeBaseId}/documents/${doc.id}/retry`, {});
      await loadTree();
    } catch (err) {
      error(err.message);
    }
  }, 'action kb-row-action'));
  if (doc.status !== 'deleting') {
    row.append(iconButton(doc.status === 'delete_error' ? `重试删除「${doc.name}」` : `删除文档「${doc.name}」`,
      () => deleteDocument(doc)));
  }
  return row;
}

function renderDetail() {
  const box = document.getElementById('kb-detail');
  const doc = activeDocs().find(({ id }) => id === detailId);
  if (!doc) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.replaceChildren();
  const head = el('div', 'kb-detail-head');
  head.append(el('strong', '', doc.name));
  head.append(el('small', '', `${doc.kind.toUpperCase()} · ${(doc.size / 1024).toFixed(0)} KB · ${statusText[doc.status] ?? doc.status}`));
  head.append(button('下载原文件', () => {
    location.href = `/api/kb/${activeBaseId}/documents/${doc.id}/file`;
  }));
  box.append(head);
  if (doc.error) box.append(el('p', 'notice', doc.error));
  if (doc.summary) box.append(el('p', 'kb-summary', doc.summary));
  if (doc.outline?.length) {
    box.append(el('h4', '', '章节大纲'));
    const list = el('ul', 'kb-outline');
    for (const item of doc.outline.slice(0, 30)) {
      const li = el('li');
      li.append(el('span', '', `${item.title}${item.page ? ` · 第 ${item.page} 页` : ''}`));
      if (item.page) li.append(button('查看页图', () => showPageImage(activeBaseId, doc.id, item.page)));
      list.append(li);
    }
    box.append(list);
  }
  if (doc.glossary?.length) {
    box.append(el('h4', '', '术语与实体'));
    const list = el('ul', 'kb-glossary');
    for (const item of doc.glossary) list.append(el('li', '', `${item.term}：${item.definition}${item.page ? `（第 ${item.page} 页）` : ''}`));
    box.append(list);
  }
  if (doc.wiki) box.append(el('pre', 'kb-wiki', doc.wiki));
}

async function loadBases() {
  const data = await (await deps.api('/api/kb')).json();
  bases = data.knowledgeBases;
  const previous = activeBaseId;
  if (!bases.some((base) => base.id === activeBaseId)) activeBaseId = bases[0]?.id ?? null;
  if (previous !== activeBaseId) detailId = null;
  if (bases.length) error();
  mounts = mounts.filter((mount) => bases.some((base) => base.id === mount.kbId && (!base.status || base.status === 'ready')));
  renderMounts();
  renderBaseList();
  renderOptions();
  await loadTree();
  syncPolling();
}

async function loadTree() {
  if (!activeBaseId) {
    tree = { folders: [], documents: [] };
    renderTree();
    renderDetail();
    syncPolling();
    return;
  }
  const data = await (await deps.api(`/api/kb/${activeBaseId}`)).json();
  tree = { folders: data.folders, documents: data.documents };
  const index = bases.findIndex((base) => base.id === activeBaseId);
  if (index !== -1) {
    bases[index] = {
      ...bases[index],
      docCount: tree.documents.length,
      chunkCount: tree.documents.reduce((sum, doc) => sum + doc.chunkCount, 0),
    };
    renderBaseList();
  }
  renderTree();
  renderDetail();
  renderOptions();
  syncPolling();
}

async function upload(files) {
  if (!activeBaseId || busy) return;
  const base = activeBaseId;
  busy = true;
  error();
  try {
    for (const file of files) {
      if (!/\.(pdf|docx|xlsx|csv)$/i.test(file.name)) {
        error(`跳过 ${file.name}：仅支持 PDF、DOCX、XLSX、CSV。`);
        continue;
      }
      const query = new URLSearchParams({ name: file.name });
      await deps.api(`/api/kb/${base}/documents?${query}`, {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      });
    }
    await loadTree();
    deps.notify('文件已上传，正在后台解析入库。');
  } catch (err) {
    error(err.message);
  } finally {
    busy = false;
  }
}

export async function refreshKnowledge() {
  if (!deps) return;
  try {
    await loadBases();
  } catch (err) {
    deps.notify(err.message);
  }
}

export function knowledgeMounts() {
  return mounts.map(({ kbId, folderId }) => ({ kbId, folderId }));
}

export function initKnowledge(dependencies) {
  deps = dependencies;
  document.getElementById('open-kb').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    void openKnowledgeDialog();
  });
  document.addEventListener('page-change', ({ detail }) => {
    kbVisible = detail.view === 'kb';
    if (kbVisible) {
      error();
      void loadBases().catch((err) => error(err.message));
      return;
    }
    syncPolling();
  });
  document.getElementById('kb-create-base').addEventListener('click', async () => {
    const name = window.prompt('新知识库名称');
    if (!name?.trim()) return;
    try {
      const { knowledgeBase } = await (await deps.post('/api/kb', { name: name.trim() })).json();
      activeBaseId = knowledgeBase.id;
      await loadBases();
    } catch (err) {
      error(err.message);
    }
  });
  document.getElementById('kb-upload').addEventListener('click', () => {
    if (!activeBaseId) return error(bases.length ? '请选择一个知识库。' : '请先创建知识库。');
    document.getElementById('kb-file').click();
  });
  document.getElementById('kb-file').addEventListener('change', (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    void upload(files);
  });
  document.getElementById('knowledge-menu').addEventListener('toggle', (event) => {
    if (event.target.open) renderOptions();
  });
  void refreshKnowledge();
}

export function showPageImage(kbId, docId, page) {
  const lightbox = document.getElementById('lightbox');
  const image = document.getElementById('preview');
  image.src = `/api/kb/${kbId}/documents/${docId}/pages/${page}`;
  image.alt = `文档第 ${page} 页`;
  lightbox.showModal();
}

export async function openKnowledgeDialog() {
  error();
  openPage('kb');
}
