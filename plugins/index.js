import { randomUUID } from 'node:crypto';
import feishu from './feishu.js';
import tencentDocs from './tencent-docs.js';
import { decryptSecret, encryptSecret } from '../secrets.js';
import { traceSpan } from '../tracing.js';

const providers = new Map([[feishu.id, feishu], [tencentDocs.id, tencentDocs]]);
const states = new Map();
const contentLimit = 400_000;
const cacheMilliseconds = 6 * 60 * 60 * 1000;

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function publicUrl() {
  return (process.env.AICHAT_PUBLIC_URL || `http://127.0.0.1:${process.env.PORT || 3190}`).replace(/\/+$/, '');
}

function terms(text) {
  const output = new Set();
  const lower = String(text || '').toLowerCase();
  for (const match of lower.matchAll(/[a-z0-9][a-z0-9._-]*/g)) output.add(match[0]);
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) output.add(run);
    for (let index = 0; index < run.length - 1; index++) output.add(run.slice(index, index + 2));
  }
  return [...output];
}

function scoreText(tokens, text) {
  const lower = text.toLowerCase();
  let score = 0;
  for (const token of tokens) {
    let index = lower.indexOf(token);
    while (index !== -1) {
      score += 1;
      index = lower.indexOf(token, index + token.length);
    }
  }
  return score / Math.sqrt(Math.max(1, text.length / 200));
}

function splitContent(text) {
  const pieces = [];
  let current = '';
  for (const line of String(text).split(/\r?\n/)) {
    const value = line.trim();
    if (!value) continue;
    if (current && current.length + value.length + 1 > 900) {
      pieces.push(current);
      current = '';
    }
    current = current ? `${current}\n${value}` : value;
    while (current.length > 1400) {
      pieces.push(current.slice(0, 900));
      current = current.slice(900);
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

function readCredentials(connection) {
  try {
    return JSON.parse(decryptSecret(connection.credentials));
  } catch {
    try {
      return JSON.parse(connection.credentials);
    } catch {
      throw invalid('插件凭据已损坏，请重新连接。');
    }
  }
}

export function openPlugins(store) {
  function publicConnection(connection) {
    if (!connection) return null;
    return {
      id: connection.id,
      provider: connection.provider,
      account: connection.account,
      status: connection.status,
      expiresAt: connection.expiresAt,
      updatedAt: connection.updatedAt,
    };
  }

  function savedAppCredentials(userId, provider) {
    const payload = store.pluginAppCredential(userId, provider.id);
    if (!payload) return {};
    try {
      return JSON.parse(decryptSecret(payload));
    } catch {
      return {};
    }
  }

  function appCredentials(userId, provider) {
    const saved = savedAppCredentials(userId, provider);
    const values = {};
    for (const field of provider.credentialFields) {
      values[field.key] = String(saved[field.key] ?? process.env[field.env] ?? '').trim();
    }
    return values;
  }

  function appConfigured(provider, app) {
    return provider.credentialFields.every(({ key }) => Boolean(app[key]));
  }

  function status(userId) {
    const connections = store.pluginConnections(userId);
    return {
      providers: [...providers.values()].map((provider) => {
        const app = appCredentials(userId, provider);
        const saved = savedAppCredentials(userId, provider);
        return {
          id: provider.id,
          label: provider.label,
          scopes: provider.scopes,
          caveat: provider.caveat,
          configured: appConfigured(provider, app),
          credentials: provider.credentialFields.map((field) => ({
            key: field.key,
            label: field.label,
            secret: Boolean(field.secret),
            value: field.secret ? '' : app[field.key],
            hasValue: Boolean(app[field.key]),
            source: saved[field.key] ? 'saved' : process.env[field.env] ? 'env' : '',
          })),
          connection: publicConnection(connections.find(({ provider: id }) => id === provider.id)),
        };
      }),
      redirectUri: `${publicUrl()}/api/plugins/callback`,
    };
  }

  function saveCredentials(userId, providerId, input) {
    const provider = providers.get(providerId);
    if (!provider) throw invalid('未知的插件类型。');
    const existing = savedAppCredentials(userId, provider);
    const next = { ...existing };
    for (const field of provider.credentialFields) {
      const value = typeof input?.[field.key] === 'string' ? input[field.key].trim() : '';
      if (value) next[field.key] = value.slice(0, 1000);
    }
    const effective = {};
    for (const field of provider.credentialFields) {
      effective[field.key] = String(next[field.key] ?? process.env[field.env] ?? '').trim();
    }
    if (!appConfigured(provider, effective)) {
      throw invalid(`请填写 ${provider.credentialFields.map(({ label }) => label).join(' / ')}。`);
    }
    if (Object.keys(next).length) {
      store.savePluginAppCredential(userId, provider.id, encryptSecret(JSON.stringify(next)));
    }
    return status(userId);
  }

  async function authorize(userId, providerId) {
    const provider = providers.get(providerId);
    if (!provider) throw invalid('未知的插件类型。');
    const app = appCredentials(userId, provider);
    if (!appConfigured(provider, app)) {
      throw invalid(`请先填写并保存 ${provider.label} 的应用凭据。`);
    }
    const redirectUri = `${publicUrl()}/api/plugins/callback`;
    const state = randomUUID();
    states.set(state, { userId, provider: provider.id, redirectUri, at: Date.now() });
    for (const [key, entry] of states) if (Date.now() - entry.at > 10 * 60_000) states.delete(key);
    return { url: provider.authorizeUrl(app, { redirectUri, state }), redirectUri };
  }

  async function credentialsFor(userId, connection) {
    const provider = providers.get(connection.provider);
    const app = appCredentials(userId, provider);
    let credentials = readCredentials(connection);
    if (!credentials.clientId && app.clientId) credentials = { ...credentials, clientId: app.clientId };
    if (credentials.expiresAt && credentials.expiresAt < Date.now() + 120_000 && credentials.refreshToken) {
      try {
        const refreshed = await provider.refresh(app, credentials);
        const merged = { ...credentials, ...refreshed, openId: refreshed.openId || credentials.openId };
        store.updatePluginConnection(userId, connection.id, {
          credentials: encryptSecret(JSON.stringify(merged)), expiresAt: merged.expiresAt ?? null, status: 'connected',
        });
        return merged;
      } catch (error) {
        console.error('插件凭据刷新失败：', error.message);
      }
    }
    return credentials;
  }

  async function callback(searchParams) {
    const state = searchParams.get('state');
    const entry = states.get(state);
    if (!entry || Date.now() - entry.at > 10 * 60_000) {
      return { redirect: `/?plugin=error&plugin_message=${encodeURIComponent('授权已过期，请重新连接。')}` };
    }
    states.delete(state);
    const provider = providers.get(entry.provider);
    if (searchParams.get('error')) {
      return { redirect: `/?plugin=${provider.id}&plugin_status=error&plugin_message=${encodeURIComponent(searchParams.get('error_description') || '授权被拒绝。')}` };
    }
    try {
      const app = appCredentials(entry.userId, provider);
      if (!appConfigured(provider, app)) throw new Error(`请重新填写 ${provider.label} 的应用凭据。`);
      const credentials = await provider.exchange(app, { code: searchParams.get('code') ?? '', redirectUri: entry.redirectUri });
      const account = await provider.account(credentials);
      store.savePluginConnection(entry.userId, {
        provider: provider.id, account, credentials: encryptSecret(JSON.stringify(credentials)),
        scopes: credentials.scope ?? provider.scopes.join(' '), status: 'connected', expiresAt: credentials.expiresAt ?? null,
      });
      return { redirect: `/?plugin=${provider.id}&plugin_status=connected` };
    } catch (error) {
      return { redirect: `/?plugin=${provider.id}&plugin_status=error&plugin_message=${encodeURIComponent(error.message)}` };
    }
  }

  function resolveScopes(userId, input) {
    if (input === undefined || input === null) return [];
    if (!Array.isArray(input)) throw invalid('插件挂载参数无效。');
    const scopes = [];
    for (const item of input.slice(0, 2)) {
      if (!item || typeof item.connectionId !== 'string') throw invalid('插件挂载参数无效。');
      const connection = store.pluginConnection(userId, item.connectionId);
      if (!connection) throw invalid('挂载的插件连接不存在。');
      const provider = providers.get(connection.provider);
      if (!provider) throw invalid('插件类型不受支持。');
      const documentIds = Array.isArray(item.documentIds)
        ? [...new Set(item.documentIds.filter((id) => typeof id === 'string'))].slice(0, 8)
        : null;
      const documents = (documentIds ?? []).map((id) => {
        const cached = store.pluginDocument(connection.id, id);
        return cached ? { externalId: cached.externalId, title: cached.title, type: cached.type, url: cached.url } : null;
      }).filter(Boolean);
      scopes.push({ userId, connection, provider, label: provider.label, documentIds, documents });
    }
    return scopes;
  }

  async function fetchContent(userId, scope, meta) {
    const provider = providers.get(scope.connection.provider);
    const credentials = await credentialsFor(userId, scope.connection);
    let cached = store.pluginDocument(scope.connection.id, meta.externalId);
    const fresh = cached?.content && Date.now() - (cached.fetchedAt ?? 0) < cacheMilliseconds;
    if (!fresh) {
      const content = await provider.fetchDocument(credentials, {
        externalId: meta.externalId, type: meta.type || cached?.type,
      });
      const stored = String(content).slice(0, contentLimit);
      store.savePluginDocument(scope.connection.id, {
        externalId: meta.externalId,
        title: meta.title || cached?.title || '未命名文档',
        type: meta.type || cached?.type || '',
        url: meta.url || cached?.url || '',
        content: stored,
        fetchedAt: Date.now(),
      });
      cached = { ...cached, ...meta, content: stored, fetchedAt: Date.now() };
    }
    return cached;
  }

  async function retrieve(query, scopes, { limit = 6 } = {}) {
    const tokens = terms(query);
    if (!tokens.length || !scopes.length) return { items: [], strong: false };
    const scored = [];
    for (const scope of scopes) {
      try {
        const provider = providers.get(scope.connection.provider);
        const credentials = await credentialsFor(scope.userId, scope.connection);
        let metas = scope.documents;
        if (!metas.length) metas = (await traceSpan('列出插件文档', 'tool', () => provider.listDocuments(credentials, ''))).slice(0, 5);
        for (const meta of metas.slice(0, 8)) {
          try {
            const document = await traceSpan('读取插件文档', 'tool', () => fetchContent(scope.userId, scope, meta));
            const perDocument = splitContent(document.content)
              .map((text) => ({ text, score: scoreText(tokens, `${document.title}\n${text}`) }))
              .filter(({ score }) => score > 0)
              .sort((a, b) => b.score - a.score)
              .slice(0, 3);
            for (const piece of perDocument) {
              scored.push({
                chunkId: `plugin_${scope.connection.id}_${meta.externalId}_${scored.length}`,
                provider: scope.provider,
                pluginName: scope.label,
                docId: meta.externalId,
                docName: document.title,
                url: document.url ?? meta.url ?? '',
                page: 0,
                heading: document.title,
                kind: 'plugin',
                text: piece.text,
                score: piece.score,
              });
            }
          } catch (error) {
            console.error(`插件文档读取失败（${scope.label}）：`, error.message);
          }
        }
      } catch (error) {
        console.error(`插件连接读取失败（${scope.label}）：`, error.message);
      }
    }
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0]?.score ?? 0;
    const items = scored.filter(({ score }) => score >= Math.max(1.2, best * 0.35)).slice(0, limit)
      .map((item) => ({ ...item, score: Math.round((item.score / (best || 1)) * 1000) / 1000 }));
    return { items, strong: items.length > 0 && best >= 1.5 };
  }

  async function testConnection(userId, providerId) {
    const provider = providers.get(providerId);
    if (!provider) throw invalid('未知的插件类型。');
    const app = appCredentials(userId, provider);
    if (!appConfigured(provider, app)) throw invalid(`请先保存 ${provider.label} 的完整应用凭据。`);
    const connection = store.pluginConnections(userId).find(({ provider: id }) => id === provider.id);
    let credentials = null;
    if (connection) {
      try {
        credentials = readCredentials(connection);
      } catch {
        credentials = null;
      }
    }
    const started = Date.now();
    const result = await provider.test(app, credentials);
    return {
      provider: provider.id,
      label: provider.label,
      account: result.account,
      detail: result.detail ?? '',
      latencyMs: Date.now() - started,
    };
  }

  async function listDocuments(userId, connection, query = '') {
    const provider = providers.get(connection.provider);
    if (!provider) throw invalid('插件类型不受支持。');
    const credentials = await credentialsFor(userId, connection);
    const documents = await provider.listDocuments(credentials, query);
    for (const document of documents) {
      store.savePluginDocument(connection.id, { ...document, content: null, fetchedAt: null });
    }
    return { documents, cached: store.pluginDocuments(connection.id) };
  }

  return {
    status,
    authorize,
    callback,
    saveCredentials,
    testConnection,
    resolveScopes,
    retrieve,
    listDocuments,
    publicConnection,
  };
}
