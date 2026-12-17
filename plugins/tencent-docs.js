const oauthBase = 'https://docs.qq.com';
const envKeys = ['TENCENT_DOCS_CLIENT_ID', 'TENCENT_DOCS_CLIENT_SECRET'];
const credentialFields = [
  { key: 'clientId', label: 'Client ID', env: 'TENCENT_DOCS_CLIENT_ID' },
  { key: 'clientSecret', label: 'Client Secret', env: 'TENCENT_DOCS_CLIENT_SECRET', secret: true },
];
const scopes = ['scope.drive.readonly', 'scope.doc.readonly', 'scope.user.info.base'];

async function tokenRequest(app, params) {
  const response = await fetch(`${oauthBase}/oauth/v2/token?${new URLSearchParams({
    client_id: app.clientId,
    client_secret: app.clientSecret,
    ...params,
  })}`, { signal: AbortSignal.timeout(15_000) });
  const data = await response.json().catch(() => ({}));
  if (!data.access_token) {
    throw new Error(`腾讯文档授权失败：${data.message || data.error_description || `HTTP ${response.status}`}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? '',
    expiresAt: Date.now() + Number(data.expires_in ?? 30 * 24 * 3600) * 1000,
    openId: data.user_id ?? data.open_id ?? '',
    scope: data.scope ?? scopes.join(' '),
  };
}

async function api(credentials, path) {
  const response = await fetch(`${oauthBase}${path}`, {
    headers: {
      'Access-Token': credentials.accessToken,
      'Client-Id': credentials.clientId || process.env.TENCENT_DOCS_CLIENT_ID,
      'Open-Id': credentials.openId,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(15_000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || (data.code !== undefined && data.code !== 0)) {
    throw new Error(`腾讯文档接口返回：${data.message || data.msg || `HTTP ${response.status}`}`);
  }
  return data.data ?? data;
}

function textFromNodes(node, output = []) {
  if (!node || typeof node !== 'object') return output;
  if (typeof node.text === 'string') output.push(node.text);
  if (typeof node.content === 'string') output.push(node.content);
  for (const child of node.children ?? node.elements ?? []) textFromNodes(child, output);
  return output;
}

export default {
  id: 'tencent-docs',
  label: '腾讯文档',
  envKeys,
  credentialFields,
  scopes,
  caveat: '腾讯文档开放平台目前仅面向企业主体开放 API（需对公验证、应用审核）；个人主体暂不可接入。授权回调地址必须是 HTTPS 且已加入应用白名单，本地 http 地址无法完成授权。当前连接器支持普通文档（doc）读取，表格/幻灯片需走导出接口（每日次数受限）。',
  authorizeUrl(app, { redirectUri, state }) {
    return `${oauthBase}/oauth/v2/authorize?${new URLSearchParams({
      client_id: app.clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'all',
      state,
      new_login: '1',
    })}`;
  },
  async exchange(app, { code, redirectUri }) {
    const credentials = await tokenRequest(app, { grant_type: 'authorization_code', code, redirect_uri: redirectUri });
    return { ...credentials, clientId: app.clientId };
  },
  refresh(app, credentials) {
    return tokenRequest(app, { grant_type: 'refresh_token', refresh_token: credentials.refreshToken });
  },
  async account(credentials) {
    try {
      const response = await fetch(`${oauthBase}/oauth/v2/userinfo?access_token=${encodeURIComponent(credentials.accessToken)}`,
        { signal: AbortSignal.timeout(10_000) });
      const data = await response.json().catch(() => ({}));
      return data.nick ?? data.nickname ?? '';
    } catch {
      return '';
    }
  },
  async test(app, credentials) {
    if (!credentials?.accessToken) {
      throw new Error('腾讯文档的应用凭据无法单独校验：请先点「连接并授权」完成一次用户授权，再测试即可读取账号信息。');
    }
    const response = await fetch(`${oauthBase}/oauth/v2/userinfo?access_token=${encodeURIComponent(credentials.accessToken)}`,
      { signal: AbortSignal.timeout(15_000) });
    const data = await response.json().catch(() => ({}));
    const nick = data.nick ?? data.nickname ?? '';
    if (!response.ok || (data.ret !== undefined && data.ret !== 0) || !nick) {
      const reason = data.msg || data.message || '未返回账号信息，可能是访问令牌已过期。';
      throw new Error(`腾讯文档接口返回 HTTP ${response.status}${data.ret ? `（ret ${data.ret}）` : ''}：${reason}`);
    }
    const openId = credentials.openId || data.openId || '';
    return { account: `账号 ${nick}`, detail: `用户授权有效${openId ? `，Open ID ${openId}` : ''}` };
  },
  async listDocuments(credentials, query = '') {
    const data = query.trim()
      ? await api(credentials, `/openapi/drive/v2/search?${new URLSearchParams({
        searchKey: query.trim().slice(0, 100), searchType: 'title', size: '30', start: '0',
      })}`)
      : await api(credentials, `/openapi/drive/v2/folders/${encodeURIComponent('/')}?start=0&limit=20`);
    return (data.list ?? data.documents ?? []).map((item) => ({
      externalId: item.ID ?? item.id ?? item.fileID,
      title: item.title ?? '未命名文档',
      type: item.type ?? '',
      url: item.url ?? '',
    })).filter(({ externalId }) => externalId);
  },
  async fetchDocument(credentials, document) {
    const type = document.type ?? '';
    if (!type || type === 'doc') {
      const data = await api(credentials, `/openapi/doc/v3/${encodeURIComponent(document.externalId)}`);
      const text = textFromNodes(data.document ?? data).join('\n').trim();
      if (!text) throw new Error('腾讯文档没有可读取的文本内容。');
      return text;
    }
    if (type === 'sheet') {
      throw new Error('腾讯文档表格需要指定工作表与范围，当前连接器暂未支持；可先导出为 PDF 或 Word 后挂载。');
    }
    if (['slide', 'pdf'].includes(type)) {
      throw new Error(`腾讯文档 ${type} 暂未开放正文读取接口，只能通过导出任务获取（每日次数受限）。`);
    }
    throw new Error(`暂不支持读取腾讯文档 ${type} 类型的文档。`);
  },
};
