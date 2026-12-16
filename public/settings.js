import { openPage } from './panel.js';

let deps = null;
let profiles = [];
let editingId = null;
let saving = false;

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
  document.getElementById('model-vision').checked = Boolean(profile?.vision);
  document.getElementById('model-default').checked = profile ? profile.isDefault : true;
  hint(profile ? `正在编辑「${profile.name}」。` : '');
}

async function load() {
  const data = await (await deps.api('/api/models')).json();
  profiles = data.profiles;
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
  error();
  editingId = null;
  document.getElementById('model-base-url').value = '';
  openPage('settings');
  try {
    await load();
  } catch (err) {
    error(err.message);
  }
}
