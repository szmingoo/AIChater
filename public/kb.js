let deps = null;
let bases = [];
let activeBaseId = null;
let tree = { folders: [], documents: [] };
let uploadFolderId = null;
let detailId = null;
let mounts = [];
let timer = null;
let busy = false;

const statusText = {
  queued: '等待解析', parsing: '解析中', embedding: '向量化中', summarizing: '生成摘要中',
  ready: '已完成', error: '失败',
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
  return tree.documents.some(({ status }) => ['queued', 'parsing', 'embedding', 'summarizing'].includes(status));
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

function renderBaseList() {
  const list = document.getElementById('kb-base-list');
  list.replaceChildren();
  if (!bases.length) list.append(el('p', 'menu-empty', '还没有知识库'));
  for (const base of bases) {
    const row = button(base.name, async () => {
      activeBaseId = base.id;
      uploadFolderId = null;
      detailId = null;
      await loadTree();
      renderBaseList();
    }, `kb-base${base.id === activeBaseId ? ' active' : ''}`);
    row.title = `${base.docCount} 份文档 · ${base.chunkCount} 个片段`;
    list.append(row);
  }
}

function renderTree() {
  const box = document.getElementById('kb-tree');
  box.replaceChildren();
  if (!activeBaseId) {
    box.append(el('p', 'menu-empty', '先创建一个知识库，再上传 PDF、Word、Excel 或 CSV。'));
    return;
  }
  document.getElementById('kb-title').textContent = bases.find((base) => base.id === activeBaseId)?.name ?? '';
  const meta = bases.find((base) => base.id === activeBaseId);
  document.getElementById('kb-meta').textContent = meta ? `${meta.docCount} 份文档 · ${meta.chunkCount} 个片段` : '';

  const root = el('div', `kb-folder-row${uploadFolderId === null ? ' selected' : ''}`);
  root.append(button('未分类（根目录）', () => {
    uploadFolderId = null;
    renderTree();
  }, 'kb-folder-name'));
  root.append(el('small', '', `${activeDocs().filter((doc) => !doc.folderId).length} 份`));
  box.append(root);
  const rootDocs = activeDocs().filter((doc) => !doc.folderId);
  for (const doc of rootDocs) box.append(renderDocument(doc, 1));

  const renderFolder = (folder, depth) => {
    const row = el('div', `kb-folder-row${uploadFolderId === folder.id ? ' selected' : ''} kb-depth-${Math.min(depth, 5)}`);
    const name = button(folder.name, () => {
      uploadFolderId = folder.id;
      renderTree();
    }, 'kb-folder-name');
    row.append(name);
    row.append(el('small', '', `${activeDocs().filter((doc) => doc.folderId === folder.id).length} 份`));
    const actions = el('span', 'kb-folder-actions');
    actions.append(button('改名', async () => {
      const value = window.prompt('文件夹名称', folder.name);
      if (!value?.trim()) return;
      try {
        await deps.post(`/api/kb/${activeBaseId}/folders/${folder.id}`, { name: value.trim() }, 'PATCH');
        await loadTree();
      } catch (err) {
        error(err.message);
      }
    }));
    actions.append(button('删除', async () => {
      if (!window.confirm(`删除文件夹「${folder.name}」？其中的文档会移到根目录。`)) return;
      try {
        await deps.api(`/api/kb/${activeBaseId}/folders/${folder.id}`, { method: 'DELETE' });
        if (uploadFolderId === folder.id) uploadFolderId = null;
        await loadTree();
      } catch (err) {
        error(err.message);
      }
    }));
    row.append(actions);
    box.append(row);
    for (const child of tree.folders.filter((item) => item.parentId === folder.id)) renderFolder(child, depth + 1);
    for (const doc of activeDocs().filter((item) => item.folderId === folder.id)) box.append(renderDocument(doc, depth + 1));
  };
  for (const folder of tree.folders.filter((item) => !item.parentId)) renderFolder(folder, 0);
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
  row.append(badge);
  if (doc.status === 'ready') row.append(el('small', '', `${doc.chunkCount} 片段`));
  if (doc.status === 'error') row.append(button('重试', async () => {
    try {
      await deps.post(`/api/kb/${activeBaseId}/documents/${doc.id}/retry`, {});
      await loadTree();
    } catch (err) {
      error(err.message);
    }
  }));
  row.append(button('删除', async () => {
    if (!window.confirm(`删除文档「${doc.name}」及其索引？`)) return;
    try {
      await deps.api(`/api/kb/${activeBaseId}/documents/${doc.id}`, { method: 'DELETE' });
      if (detailId === doc.id) detailId = null;
      await loadTree();
    } catch (err) {
      error(err.message);
    }
  }));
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
  if (previous !== activeBaseId) {
    uploadFolderId = null;
    detailId = null;
  }
  document.getElementById('kb-summary').textContent = bases.length ? `${bases.length} 个` : '';
  renderBaseList();
  renderOptions();
  await loadTree();
}

async function loadTree() {
  if (!activeBaseId) {
    tree = { folders: [], documents: [] };
    renderTree();
    renderDetail();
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
  if (pendingDocs()) {
    if (!timer) timer = setInterval(() => { void loadTree().catch(() => {}); }, 2500);
  } else if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

async function upload(files) {
  if (!activeBaseId || busy) return;
  const base = activeBaseId;
  const folder = uploadFolderId;
  busy = true;
  error();
  try {
    for (const file of files) {
      if (!/\.(pdf|docx|xlsx|csv)$/i.test(file.name)) {
        error(`跳过 ${file.name}：仅支持 PDF、DOCX、XLSX、CSV。`);
        continue;
      }
      const query = new URLSearchParams({ name: file.name });
      if (folder) query.set('folderId', folder);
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
  document.getElementById('kb-close').addEventListener('click', () => document.getElementById('kb-dialog').close());
  document.getElementById('kb-dialog').addEventListener('cancel', () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  });
  document.getElementById('kb-dialog').addEventListener('close', () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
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
  document.getElementById('kb-new-folder').addEventListener('click', async () => {
    if (!activeBaseId) return error('请先创建知识库。');
    const name = window.prompt('新文件夹名称');
    if (!name?.trim()) return;
    try {
      await deps.post(`/api/kb/${activeBaseId}/folders`, { name: name.trim(), parentId: uploadFolderId });
      await loadTree();
    } catch (err) {
      error(err.message);
    }
  });
  document.getElementById('kb-upload').addEventListener('click', () => {
    if (!activeBaseId) return error('请先创建知识库。');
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
  const dialog = document.getElementById('kb-dialog');
  if (!dialog.open) dialog.showModal();
  error();
  try {
    await loadBases();
  } catch (err) {
    error(err.message);
  }
}
