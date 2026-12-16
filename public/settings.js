let deps = null;
let profiles = [];
let editingId = null;
let saving = false;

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
  const box = document.getElementById('settings-error');
  box.textContent = message;
  box.hidden = !message;
}

function hint(message = '') {
  document.getElementById('settings-hint').textContent = message || 'API Key 使用本地 AES-256-GCM 加密保存。';
}

function formValues() {
  return {
    baseUrl: document.getElementById('model-base-url').value.trim(),
    apiKey: document.getElementById('model-api-key').value.trim(),
    model: document.getElementById('model-name').value.trim(),
    temperature: Number(document.getElementById('model-temperature').value),
    contextWindow: Number(document.getElementById('model-context').value),
    vision: document.getElementById('model-vision').checked,
    isDefault: document.getElementById('model-default').checked,
  };
}

function fillForm(profile, fallback) {
  editingId = profile?.id ?? null;
  document.getElementById('model-base-url').value = profile?.baseUrl ?? fallback.baseUrl;
  document.getElementById('model-api-key').value = '';
  document.getElementById('model-api-key').placeholder = profile?.hasApiKey ? '已保存，留空则不修改' : '输入模型服务的 API Key';
  document.getElementById('model-name').value = profile?.model ?? fallback.model;
  document.getElementById('model-temperature').value = String(profile?.temperature ?? 0.7);
  document.getElementById('model-context').value = String(profile?.contextWindow ?? 8192);
  document.getElementById('model-vision').checked = Boolean(profile?.vision);
  document.getElementById('model-default').checked = profile ? profile.isDefault : true;
  hint(profile ? `正在编辑「${profile.name}」。` : '');
}

function renderList() {
  const list = document.getElementById('model-list');
  list.replaceChildren();
  if (!profiles.length) list.append(el('p', 'menu-empty', '还没有保存的模型，当前使用 .env 中的默认配置。'));
  for (const profile of profiles) {
    const row = el('div', 'model-row');
    const info = el('div', 'model-row-info');
    const title = el('strong', '', profile.name);
    if (profile.isDefault) title.append(el('span', 'kb-badge ready', '默认'));
    info.append(title);
    info.append(el('small', '', profile.model));
    info.append(el('small', 'model-url', profile.baseUrl));
    row.append(info);
    const actions = el('div', 'model-row-actions');
    if (!profile.isDefault) {
      actions.append(button('设为默认', async () => {
        try {
          await deps.post(`/api/models/${profile.id}/default`, {});
          await load();
          deps.notify(`已切换默认模型：${profile.model}`);
        } catch (err) {
          error(err.message);
        }
      }));
    }
    actions.append(button('编辑', () => {
      fillForm(profile, profile);
      error();
    }));
    actions.append(button('删除', async () => {
      if (!window.confirm(`删除模型配置「${profile.name}」？`)) return;
      try {
        await deps.api(`/api/models/${profile.id}`, { method: 'DELETE' });
        if (editingId === profile.id) editingId = null;
        await load();
      } catch (err) {
        error(err.message);
      }
    }, 'danger-action'));
    row.append(actions);
    list.append(row);
  }
}

async function load() {
  const data = await (await deps.api('/api/models')).json();
  profiles = data.profiles;
  document.getElementById('settings-model').textContent = profiles.find(({ isDefault }) => isDefault)?.model ?? `${data.env.model}（默认）`;
  renderList();
  if (editingId) {
    const profile = profiles.find(({ id }) => id === editingId);
    if (profile) fillForm(profile, profile);
  } else if (!document.getElementById('model-base-url').value) {
    fillForm(profiles.find(({ isDefault }) => isDefault) ?? profiles[0] ?? null, data.env);
  } else if (profiles.length && !profiles.some(({ id }) => id === editingId)) {
    fillForm(profiles.find(({ isDefault }) => isDefault) ?? profiles[0], data.env);
  }
  return data;
}

async function sendModels(path, extra = {}) {
  const values = formValues();
  const body = { baseUrl: values.baseUrl, apiKey: values.apiKey, model: values.model, ...extra };
  if (!values.apiKey && editingId) body.profileId = editingId;
  return (await deps.post(path, body)).json();
}

export async function refreshSettings() {
  if (!deps) return;
  try {
    await load();
  } catch (err) {
    deps.notify(err.message);
  }
}

export function initSettings(dependencies) {
  deps = dependencies;
  document.getElementById('open-settings').addEventListener('click', () => {
    document.getElementById('sidebar').classList.remove('open');
    void openSettings();
  });
  document.getElementById('settings-close').addEventListener('click', () => document.getElementById('settings-dialog').close());
  document.getElementById('toggle-key').addEventListener('click', () => {
    const input = document.getElementById('model-api-key');
    input.type = input.type === 'password' ? 'text' : 'password';
  });
  document.getElementById('read-models').addEventListener('click', async () => {
    error();
    try {
      const data = await sendModels('/api/models/read');
      const list = document.getElementById('model-suggestions');
      list.replaceChildren(...data.models.map((id) => new Option(id, id)));
      if (!document.getElementById('model-name').value.trim() && data.models.length) {
        document.getElementById('model-name').value = data.models[0];
      }
      hint(`已读取 ${data.models.length} 个模型。`);
    } catch (err) {
      error(err.message);
    }
  });
  document.getElementById('test-model').addEventListener('click', async () => {
    error();
    hint('正在测试连接…');
    try {
      const data = await sendModels('/api/models/test');
      hint(`连接成功，读取到 ${data.models.length} 个模型${data.matched === false ? '，但列表中没有当前填写的模型' : ''}。`);
    } catch (err) {
      hint();
      error(err.message);
    }
  });
  document.getElementById('settings-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (saving) return;
    saving = true;
    error();
    const values = formValues();
    if (!values.baseUrl || !values.model) {
      error('请填写服务地址和模型名称。');
      saving = false;
      return;
    }
    try {
      const body = { name: values.model, ...values, isDefault: values.isDefault || !profiles.length };
      if (!values.apiKey) delete body.apiKey;
      if (editingId) {
        await deps.post(`/api/models/${editingId}`, body, 'PATCH');
      } else {
        await deps.post('/api/models', body);
      }
      editingId = null;
      document.getElementById('model-api-key').value = '';
      await load();
      deps.notify('模型配置已保存，聊天会立即使用新配置。');
    } catch (err) {
      error(err.message);
    } finally {
      saving = false;
    }
  });
  void refreshSettings();
}

export async function openSettings() {
  const dialog = document.getElementById('settings-dialog');
  if (!dialog.open) dialog.showModal();
  error();
  editingId = null;
  document.getElementById('model-base-url').value = '';
  try {
    await load();
  } catch (err) {
    error(err.message);
  }
}
