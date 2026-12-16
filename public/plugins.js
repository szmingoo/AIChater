import { openPage } from './panel.js';

let deps = null;
let providers = [];
let connections = [];
let mounts = [];
let documents = new Map();
let selectedConnection = null;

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
  const box = document.getElementById('plugin-error');
  box.textContent = message;
  box.hidden = !message;
}

function renderMounts() {
  const box = document.getElementById('plugin-mounts');
  box.replaceChildren();
  box.hidden = !mounts.length;
  for (const mount of mounts) {
    const chip = el('span', 'mount-chip');
    const count = mount.documentIds?.length;
    chip.append(el('span', '', `插件 · ${mount.label}${count ? ` / ${count} 篇文档` : ' / 最近文档'}`));
    chip.append(button('×', () => {
      mounts = mounts.filter((item) => item.connectionId !== mount.connectionId);
      renderMounts();
      renderOptions();
      deps?.refreshComposer();
    }, 'mount-remove'));
    box.append(chip);
  }
}

function renderOptions() {
  const box = document.getElementById('plugin-options');
  box.replaceChildren();
  if (!connections.length) {
    box.append(el('p', 'menu-empty', '还没有连接插件'));
  }
  for (const connection of connections) {
    const provider = providers.find(({ id }) => id === connection.provider);
    const row = el('div', 'mount-option');
    const label = el('label', 'mount-check');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = mounts.some((mount) => mount.connectionId === connection.id);
    check.addEventListener('change', () => {
      if (check.checked) {
        mounts.push({ connectionId: connection.id, provider: connection.provider, label: provider?.label ?? connection.provider, documentIds: null });
      } else {
        mounts = mounts.filter((mount) => mount.connectionId !== connection.id);
      }
      renderMounts();
      renderOptions();
      deps?.refreshComposer();
    });
    label.append(check, el('span', '', `${provider?.label ?? connection.provider}${connection.account ? ` · ${connection.account}` : ''}`));
    row.append(label);
    box.append(row);
  }
  box.append(button('管理插件…', () => {
    document.getElementById('plugin-menu').open = false;
    void openPluginDialog();
  }));
}

function credentialSource(field) {
  if (field.source === 'env') return '已从 .env 读取';
  if (field.source === 'saved') return '已保存';
  return '';
}

function renderCredentials(provider) {
  const section = el('div', 'plugin-credentials');
  const inputs = new Map();
  for (const field of provider.credentials ?? []) {
    const label = el('label', '', field.label);
    const source = credentialSource(field);
    if (source) label.append(el('small', '', source));
    section.append(label);
    const input = document.createElement('input');
    input.autocomplete = 'off';
    input.placeholder = field.hasValue ? (field.secret ? '已保存，留空则不修改' : '') : `请输入 ${field.label}`;
    if (field.secret) {
      input.type = 'password';
      const row = el('div', 'key-row');
      row.append(input, button('👁', () => {
        input.type = input.type === 'password' ? 'text' : 'password';
      }));
      section.append(row);
    } else {
      input.type = 'text';
      input.value = field.value ?? '';
      section.append(input);
    }
    inputs.set(field.key, input);
  }
  const actions = el('div', 'plugin-actions');
  actions.append(button('保存凭据', async () => {
    error();
    const body = { provider: provider.id };
    for (const [key, input] of inputs) body[key] = input.value.trim();
    try {
      await deps.post('/api/plugins/credentials', body);
      await refreshPlugins();
      renderProviders();
      deps.notify('应用凭据已保存。');
    } catch (err) {
      error(err.message);
    }
  }, provider.configured ? 'action' : 'primary-action'));
  section.append(actions);
  if (!provider.configured) section.append(el('p', 'field-hint', '填写并保存完整凭据后才能连接。'));
  return section;
}

function renderProviders() {
  const box = document.getElementById('plugin-list');
  box.replaceChildren();
  for (const provider of providers) {
    const card = el('section', 'plugin-card');
    const head = el('div', 'plugin-card-head');
    head.append(el('strong', '', provider.label));
    const connection = connections.find((item) => item.provider === provider.id);
    head.append(el('span', `kb-badge ${connection ? 'ready' : 'queued'}`, connection ? '已连接' : provider.configured ? '可连接' : '未配置'));
    card.append(head);
    if (provider.caveat) card.append(el('p', 'plugin-caveat', provider.caveat));
    card.append(renderCredentials(provider));
    if (connection) {
      const actions = el('div', 'plugin-actions');
      if (connection.account) actions.append(el('small', '', `账号：${connection.account}`));
      actions.append(button('选择文档并挂载', () => {
        selectedConnection = connection;
        void loadDocuments(connection);
      }));
      actions.append(button('断开连接', async () => {
        if (!window.confirm(`断开 ${provider.label}？已挂载的插件会从会话中移除。`)) return;
        try {
          await deps.api(`/api/plugins/${connection.id}`, { method: 'DELETE' });
          mounts = mounts.filter((mount) => mount.connectionId !== connection.id);
          if (selectedConnection?.id === connection.id) selectedConnection = null;
          renderMounts();
          await refreshPlugins();
          renderProviders();
        } catch (err) {
          error(err.message);
        }
      }, 'danger-action'));
      card.append(actions);
    } else {
      const actions = el('div', 'plugin-actions');
      const connect = button(provider.configured ? '连接并授权' : '请先保存凭据', async () => {
        error();
        try {
          const { url } = await (await deps.post('/api/plugins', { provider: provider.id })).json();
          location.href = url;
        } catch (err) {
          error(err.message);
        }
      }, provider.configured ? 'primary-action' : 'action');
      connect.disabled = !provider.configured;
      connect.title = provider.configured ? '' : '填写并保存应用凭据后才能连接';
      actions.append(connect);
      card.append(actions);
    }
    box.append(card);
  }
  renderDocumentPicker();
}

function renderDocumentPicker() {
  const box = document.getElementById('plugin-documents');
  box.replaceChildren();
  if (!selectedConnection) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const provider = providers.find(({ id }) => id === selectedConnection.provider);
  box.append(el('h3', '', `${provider?.label ?? ''} · 选择要挂载的文档`));
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = '搜索文档标题…';
  search.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      void loadDocuments(selectedConnection, search.value);
    }
  });
  box.append(search);
  const list = el('div', 'plugin-documents');
  const docs = documents.get(selectedConnection.id) ?? [];
  if (!docs.length) list.append(el('p', 'menu-empty', '没有读到文档，试试搜索标题。'));
  const mount = mounts.find((item) => item.connectionId === selectedConnection.id);
  for (const doc of docs) {
    const label = el('label', 'mount-check');
    const check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = Boolean(mount?.documentIds?.includes(doc.externalId));
    check.addEventListener('change', () => {
      const current = mounts.find((item) => item.connectionId === selectedConnection.id);
      const ids = new Set(current?.documentIds ?? []);
      if (check.checked) ids.add(doc.externalId);
      else ids.delete(doc.externalId);
      mounts = mounts.filter((item) => item.connectionId !== selectedConnection.id);
      if (ids.size) {
        mounts.push({
          connectionId: selectedConnection.id, provider: selectedConnection.provider,
          label: provider?.label ?? selectedConnection.provider, documentIds: [...ids],
        });
      }
      renderMounts();
      deps?.refreshComposer();
    });
    label.append(check, el('span', '', doc.title));
    list.append(label);
  }
  box.append(list);
  const actions = el('div', 'plugin-actions');
  actions.append(button('挂载整个插件（最近文档）', () => {
    mounts = mounts.filter((item) => item.connectionId !== selectedConnection.id);
    mounts.push({
      connectionId: selectedConnection.id, provider: selectedConnection.provider,
      label: provider?.label ?? selectedConnection.provider, documentIds: null,
    });
    renderMounts();
    renderDocumentPicker();
    deps?.refreshComposer();
  }));
  box.append(actions);
}

async function loadDocuments(connection, query = '') {
  error();
  try {
    const data = await (await deps.api(`/api/plugins/${connection.id}/documents?query=${encodeURIComponent(query)}`)).json();
    documents.set(connection.id, data.documents);
    selectedConnection = connection;
    renderProviders();
  } catch (err) {
    error(err.message);
  }
}

export function pluginMounts() {
  return mounts.map(({ connectionId, documentIds }) => ({ connectionId, documentIds: documentIds ?? undefined }));
}

export async function refreshPlugins() {
  if (!deps) return;
  try {
    const data = await (await deps.api('/api/plugins')).json();
    providers = data.providers;
    connections = providers.map(({ connection }) => connection).filter(Boolean);
    renderOptions();
  } catch (err) {
    deps.notify(err.message);
  }
}

export function initPlugins(dependencies) {
  deps = dependencies;
  document.getElementById('open-plugins').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    void openPluginDialog();
  });
  document.addEventListener('page-change', ({ detail }) => {
    if (detail.view !== 'plugins') return;
    error();
    void (async () => {
      try {
        await refreshPlugins();
        renderProviders();
      } catch (err) {
        error(err.message);
      }
    })();
  });
  document.getElementById('plugin-menu').addEventListener('toggle', (event) => {
    if (event.target.open) renderOptions();
  });
  void refreshPlugins();
  const params = new URLSearchParams(location.search);
  if (params.has('plugin')) {
    const status = params.get('plugin_status');
    if (status === 'connected') deps.notify('插件已连接。');
    else if (status === 'error') deps.notify(params.get('plugin_message') || '插件授权失败。');
    params.delete('plugin');
    params.delete('plugin_status');
    params.delete('plugin_message');
    const query = params.toString();
    history.replaceState(null, '', `${location.pathname}${query ? `?${query}` : ''}`);
  }
}

export async function openPluginDialog() {
  error();
  openPage('plugins');
}
