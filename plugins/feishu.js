const apiBase = 'https://open.feishu.cn';
const authBase = 'https://accounts.feishu.cn';
const envKeys = ['FEISHU_APP_ID', 'FEISHU_APP_SECRET'];
const credentialFields = [
  { key: 'appId', label: 'App ID', env: 'FEISHU_APP_ID' },
  { key: 'appSecret', label: 'App Secret', env: 'FEISHU_APP_SECRET', secret: true },
];
const scopes = [
  'offline_access', 'docx:document:readonly', 'sheets:spreadsheet:readonly',
  'bitable:app:readonly', 'wiki:wiki:readonly', 'drive:drive:readonly',
];

async function tokenRequest(app, body) {
  const response = await fetch(`${authBase}/oauth/v3/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: app.appId,
      client_secret: app.appSecret,
      ...body,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!data.access_token) {
    throw new Error(`飞书授权失败：${data.error_description || data.error || data.msg || `HTTP ${response.status}`}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? '',
    expiresAt: Date.now() + Number(data.expires_in ?? 7200) * 1000,
    scope: data.scope ?? scopes.join(' '),
    openId: '',
  };
}

async function api(credentials, path, options = {}) {
  const response = await fetch(`${apiBase}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${credentials.accessToken}`, 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || (data.code !== undefined && data.code !== 0)) {
    throw new Error(`飞书接口返回：${data.msg || data.message || `HTTP ${response.status}`}`);
  }
  return data.data ?? data;
}

async function sheetText(credentials, token) {
  const meta = await api(credentials, `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}/sheets/query`);
  const sheets = meta.sheets ?? [];
  if (!sheets.length) throw new Error('飞书表格没有可读取的工作表。');
  const parts = [];
  for (const sheet of sheets.slice(0, 4)) {
    const range = `${sheet.sheet_id}!A1:Z200`;
    const data = await api(credentials,
      `/open-apis/sheets/v2/spreadsheets/${encodeURIComponent(token)}/values/${encodeURIComponent(range)}?valueRenderOption=ToString`);
    const rows = data.valueRange?.values ?? [];
    parts.push(`## ${sheet.title ?? sheet.sheet_id}\n${rows.map((row) => (row ?? []).map((cell) => cell?.text ?? cell ?? '').join(' | ')).join('\n')}`);
  }
  return parts.join('\n\n');
}

async function bitableText(credentials, token) {
  const tables = await api(credentials, `/open-apis/bitable/v1/apps/${encodeURIComponent(token)}/tables?page_size=20`);
  const parts = [];
  for (const table of (tables.items ?? []).slice(0, 4)) {
    const records = await api(credentials,
      `/open-apis/bitable/v1/apps/${encodeURIComponent(token)}/tables/${encodeURIComponent(table.table_id)}/records?page_size=100`);
    const lines = (records.items ?? []).map(({ fields }) => Object.entries(fields ?? {})
      .map(([key, value]) => `${key}: ${typeof value === 'object' ? JSON.stringify(value) : value}`).join(' | '));
    parts.push(`## ${table.name ?? table.table_id}\n${lines.join('\n')}`);
  }
  return parts.join('\n\n');
}

export default {
  id: 'feishu',
  label: '飞书云文档',
  envKeys,
  credentialFields,
  scopes,
  caveat: '需要飞书企业或团队租户的自建应用，并由管理员审批文档读取权限；应用未发布时只能访问创建者可见的文档。个人版租户是否可创建自建应用官方未确认。',
  authorizeUrl(app, { redirectUri, state }) {
    return `${authBase}/open-apis/authen/v1/authorize?${new URLSearchParams({
      client_id: app.appId,
      response_type: 'code',
      redirect_uri: redirectUri,
      scope: scopes.join(' '),
      state,
      prompt: 'consent',
    })}`;
  },
  exchange(app, { code, redirectUri }) {
    return tokenRequest(app, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
  },
  refresh(app, credentials) {
    return tokenRequest(app, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
  },
  async account(credentials) {
    try {
      const data = await api(credentials, '/open-apis/authen/v1/user_info');
      return data.name ?? data.en_name ?? '';
    } catch {
      return '';
    }
  },
  async test(app) {
    const response = await fetch(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ app_id: app.appId, app_secret: app.appSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.code !== 0 || !data.tenant_access_token) {
      const reason = data.msg || data.message || data.error_description || '应用凭据未被飞书接受。';
      throw new Error(`飞书接口返回 HTTP ${response.status}${data.code ? `（错误码 ${data.code}）` : ''}：${reason}`);
    }
    const minutes = Math.round(Number(data.expire || 7200) / 60);
    try {
      const info = await api({ accessToken: data.tenant_access_token }, '/open-apis/tenant/v2/tenant/query');
      const tenant = info.tenant?.name;
      return {
        account: tenant ? `租户 ${tenant}` : `App ID ${app.appId}`,
        detail: `tenant_access_token 校验通过，有效期约 ${minutes} 分钟`,
      };
    } catch (error) {
      return {
        account: `App ID ${app.appId}`,
        detail: `tenant_access_token 获取成功，租户信息读取失败：${error.message}`,
      };
    }
  },
  async listDocuments(credentials, query = '') {
    if (query.trim()) {
      const data = await api(credentials, '/open-apis/suite/docs-api/search/object', {
        method: 'POST',
        body: JSON.stringify({
          search_key: query.trim().slice(0, 100), count: 30, offset: 0,
          docs_types: ['doc', 'sheet', 'bitable', 'slides', 'mindnote', 'file'],
        }),
      });
      return (data.docs_entities ?? data.entities ?? []).map((item) => ({
        externalId: item.docs_token ?? item.docsToken,
        title: item.title ?? '未命名文档',
        type: item.docs_type ?? item.docsType ?? 'docx',
        url: '',
      })).filter(({ externalId }) => externalId);
    }
    const data = await api(credentials, '/open-apis/drive/v1/files?page_size=50&order_by=EditedTime&direction=DESC');
    return (data.files ?? []).filter(({ type }) => ['docx', 'doc', 'sheet', 'bitable', 'slides'].includes(type))
      .map((file) => ({ externalId: file.token, title: file.name, type: file.type, url: file.url ?? '' }));
  },
  async fetchDocument(credentials, document) {
    let { externalId, type } = document;
    if (type === 'wiki') {
      const node = await api(credentials, `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(externalId)}&obj_type=wiki`);
      externalId = node.node?.obj_token ?? node.obj_token;
      type = node.node?.obj_type ?? node.obj_type;
    }
    if (type === 'docx' || type === 'doc' || !type) {
      try {
        const data = await api(credentials, `/open-apis/docx/v1/documents/${encodeURIComponent(externalId)}/raw_content`);
        if (!data.content) throw new Error('飞书文档没有可读取的文本内容。');
        return data.content;
      } catch (error) {
        if (type === 'doc') throw new Error('旧版飞书文档暂不支持，请转为新版文档（docx）后再挂载。');
        throw error;
      }
    }
    if (type === 'sheet') return sheetText(credentials, externalId);
    if (type === 'bitable') return bitableText(credentials, externalId);
    throw new Error(`暂不支持读取飞书 ${type} 类型的文档。`);
  },
};
