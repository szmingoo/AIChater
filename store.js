import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readSkillBundle, skillSummary } from './skills.js';
import { maxTraceSpans } from './tracing.js';

export function openStore(directory) {
  mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, 'chat.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      username_key TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_by_expiry ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS account_evaluation_tokens (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS clarification_configs (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      config TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS skills (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      instructions TEXT NOT NULL,
      resources TEXT NOT NULL,
      auto INTEGER NOT NULL,
      PRIMARY KEY(user_id, name)
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      title TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL REFERENCES conversations(id),
      prompt TEXT NOT NULL,
      mode TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      text TEXT NOT NULL DEFAULT '',
      source_image_id TEXT REFERENCES turns(id),
      image_key TEXT,
      error TEXT,
      latency REAL,
      sources TEXT,
      model_sources TEXT,
      skill TEXT,
      skill_install TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS turns_by_conversation ON turns(conversation_id);
    CREATE UNIQUE INDEX IF NOT EXISTS only_one_running_turn
      ON turns(conversation_id) WHERE status = 'running';
    CREATE TABLE IF NOT EXISTS turn_trace_events (
      id INTEGER PRIMARY KEY,
      turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      event TEXT NOT NULL,
      detail TEXT,
      recorded_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS turn_trace_events_by_turn ON turn_trace_events(turn_id, id);
    CREATE TABLE IF NOT EXISTS turn_trace_spans (
      turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      span_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY (turn_id, span_id)
    );
    CREATE TABLE IF NOT EXISTS turn_attachments (
      id TEXT PRIMARY KEY,
      turn_id TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      preview_key TEXT,
      read_issue TEXT,
      stored INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS turn_attachments_by_turn ON turn_attachments(turn_id);
    CREATE TABLE IF NOT EXISTS chat_file_uploads (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      stored INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS chat_file_uploads_by_age ON chat_file_uploads(created_at);
    CREATE TABLE IF NOT EXISTS pending_image_deletions (image_key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS knowledge_bases (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_bases_by_user ON knowledge_bases(user_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS kb_folders (
      id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      parent_id TEXT,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kb_folders_by_kb ON kb_folders(kb_id);
    CREATE TABLE IF NOT EXISTS kb_documents (
      id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
      folder_id TEXT,
      name TEXT NOT NULL,
      kind TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      object_key TEXT NOT NULL,
      pages INTEGER NOT NULL DEFAULT 0,
      chunk_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued',
      stage TEXT,
      error TEXT,
      summary TEXT,
      outline TEXT,
      glossary TEXT,
      wiki TEXT,
      page_keys TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kb_documents_by_kb ON kb_documents(kb_id);
    CREATE INDEX IF NOT EXISTS kb_documents_by_status ON kb_documents(status);
    CREATE TABLE IF NOT EXISTS kb_chunks (
      chunk_id TEXT PRIMARY KEY,
      kb_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      folder_id TEXT NOT NULL DEFAULT '',
      page INTEGER NOT NULL DEFAULT 0,
      heading TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'paragraph',
      ordinal INTEGER NOT NULL,
      text TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS kb_chunks_by_kb ON kb_chunks(kb_id);
    CREATE INDEX IF NOT EXISTS kb_chunks_by_doc ON kb_chunks(doc_id);
    CREATE TABLE IF NOT EXISTS pending_object_deletions (object_key TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS model_profiles (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      api_key TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL,
      temperature REAL NOT NULL DEFAULT 0.7,
      context_window INTEGER NOT NULL DEFAULT 8192,
      vision INTEGER NOT NULL DEFAULT 0,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_profiles_by_user ON model_profiles(user_id, created_at);
    CREATE TABLE IF NOT EXISTS plugin_connections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      account TEXT NOT NULL DEFAULT '',
      credentials TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'connected',
      expires_at INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS plugin_app_credentials (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      credentials TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, provider)
    );
    CREATE TABLE IF NOT EXISTS plugin_documents (
      connection_id TEXT NOT NULL REFERENCES plugin_connections(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      title TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      content TEXT,
      fetched_at INTEGER,
      PRIMARY KEY(connection_id, external_id)
    );
  `);
  if (!db.prepare('PRAGMA table_info(conversations)').all().some(({ name }) => name === 'user_id')) {
    db.exec('ALTER TABLE conversations ADD COLUMN user_id TEXT REFERENCES users(id)');
  }
  db.exec('CREATE INDEX IF NOT EXISTS conversations_by_user ON conversations(user_id, updated_at DESC)');
  const kbColumns = new Set(db.prepare('PRAGMA table_info(knowledge_bases)').all().map(({ name }) => name));
  if (!kbColumns.has('status')) db.exec("ALTER TABLE knowledge_bases ADD COLUMN status TEXT NOT NULL DEFAULT 'ready'");
  if (!kbColumns.has('error')) db.exec('ALTER TABLE knowledge_bases ADD COLUMN error TEXT');
  const attachmentColumns = new Set(db.prepare('PRAGMA table_info(turn_attachments)').all().map(({ name }) => name));
  if (!attachmentColumns.has('preview_key')) db.exec('ALTER TABLE turn_attachments ADD COLUMN preview_key TEXT');
  if (!attachmentColumns.has('read_issue')) db.exec('ALTER TABLE turn_attachments ADD COLUMN read_issue TEXT');
  const columns = new Set(db.prepare('PRAGMA table_info(turns)').all().map(({ name }) => name));
  if (!columns.has('sources')) {
    db.exec('ALTER TABLE turns ADD COLUMN sources TEXT');
  }
  if (!columns.has('model_sources')) {
    db.exec('ALTER TABLE turns ADD COLUMN model_sources TEXT');
  }
  if (!columns.has('image_key')) {
    db.exec('ALTER TABLE turns ADD COLUMN image_key TEXT');
  }
  if (!columns.has('skill')) db.exec('ALTER TABLE turns ADD COLUMN skill TEXT');
  if (!columns.has('skill_install')) db.exec('ALTER TABLE turns ADD COLUMN skill_install TEXT');
  if (!columns.has('kb_scope')) db.exec('ALTER TABLE turns ADD COLUMN kb_scope TEXT');
  if (!columns.has('plugin_scope')) db.exec('ALTER TABLE turns ADD COLUMN plugin_scope TEXT');
  if (!columns.has('clarification_state')) db.exec('ALTER TABLE turns ADD COLUMN clarification_state TEXT');
  const turnColumns = `id, prompt, mode, status, text, source_image_id AS sourceImageId,
    image_key AS imageKey, latency, error, sources, model_sources AS modelSources, skill,
    json_remove(skill_install, '$.bundle') AS skillInstall, kb_scope AS kbScope,
    plugin_scope AS pluginScope, clarification_state AS clarificationState, created_at AS createdAt`;
  const hydrate = ({ sources, modelSources, skillInstall, kbScope, pluginScope, clarificationState, ...turn }) => ({
    ...turn,
    sources: sources === null ? null : JSON.parse(sources),
    modelSources: modelSources === null ? null : JSON.parse(modelSources),
    skillInstall: skillInstall === null ? null : JSON.parse(skillInstall),
    kbScope: kbScope === null ? null : JSON.parse(kbScope),
    pluginScope: pluginScope === null ? null : JSON.parse(pluginScope),
    ...publicClarification(clarificationState),
  });
  const getTurn = db.prepare(`SELECT ${turnColumns} FROM turns WHERE id = ?`);
  const getChat = db.prepare('SELECT id, title, updated_at AS updatedAt FROM conversations WHERE id = ? AND user_id = ?');
  const getTurns = db.prepare(`SELECT ${turnColumns} FROM turns WHERE conversation_id = ? ORDER BY rowid`);
  const waitingTurn = db.prepare(`SELECT ${turnColumns} FROM turns WHERE conversation_id = ? AND status = 'waiting_clarification'`);
  const pendingTurn = db.prepare(`SELECT ${turnColumns} FROM turns WHERE conversation_id = ?
    AND status IN ('waiting_clarification', 'deferred_clarification')
    AND json_extract(clarification_state, '$.pending.clarificationId') = ?`);
  const setClarification = db.prepare('UPDATE turns SET status = ?, clarification_state = ? WHERE id = ? AND status = ?');
  const getClarificationConfig = db.prepare('SELECT config FROM clarification_configs WHERE user_id = ?');
  const saveClarificationConfig = db.prepare(`INSERT INTO clarification_configs (user_id, config) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET config = excluded.config`);
  const getAccountEvaluationToken = db.prepare('SELECT 1 FROM account_evaluation_tokens WHERE user_id = ?');
  const findAccountEvaluationUser = db.prepare('SELECT user_id AS id FROM account_evaluation_tokens WHERE token_hash = ?');
  const saveAccountEvaluationToken = db.prepare(`INSERT INTO account_evaluation_tokens (user_id, token_hash) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash`);
  const removeAccountEvaluationToken = db.prepare('DELETE FROM account_evaluation_tokens WHERE user_id = ?');
  const insertTurn = db.prepare(`INSERT INTO turns (id, conversation_id, prompt, mode, kb_scope, plugin_scope, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertAttachment = db.prepare(`INSERT INTO turn_attachments (id, turn_id, name, mime, size, object_key, stored)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertChatUpload = db.prepare(`INSERT INTO chat_file_uploads (id, user_id, name, mime, size, object_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const readyChatUpload = db.prepare('UPDATE chat_file_uploads SET stored = 1 WHERE id = ?');
  const getChatUpload = db.prepare(`SELECT id, name, mime, size, object_key AS objectKey
    FROM chat_file_uploads WHERE id = ? AND user_id = ? AND stored = 1`);
  const dropChatUpload = db.prepare('DELETE FROM chat_file_uploads WHERE id = ? AND user_id = ? RETURNING object_key AS objectKey');
  const claimChatUpload = db.prepare(`DELETE FROM chat_file_uploads WHERE id = ? AND stored = 1
    AND user_id = (SELECT user_id FROM conversations WHERE id = ?)`);
  const dropExpiredChatUploads = db.prepare('DELETE FROM chat_file_uploads WHERE created_at <= ? RETURNING object_key AS objectKey');
  const savedAttachments = db.prepare(`SELECT id, name, mime, size, preview_key AS previewKey, read_issue AS readIssue
    FROM turn_attachments WHERE turn_id = ? AND stored = 1 ORDER BY rowid`);
  const recordAttachmentResult = db.prepare('UPDATE turn_attachments SET preview_key = ?, read_issue = ? WHERE id = ?');
  const markAttachmentsStored = db.prepare('UPDATE turn_attachments SET stored = 1 WHERE turn_id = ?');
  const ownedAttachment = db.prepare(`SELECT a.name, a.mime, a.size, a.object_key AS objectKey, a.preview_key AS previewKey FROM turn_attachments a
    JOIN turns t ON t.id = a.turn_id JOIN conversations c ON c.id = t.conversation_id
    WHERE a.id = ? AND c.user_id = ? AND a.stored = 1`);
  const updateChat = db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?');
  const create = db.prepare('INSERT INTO conversations (id, user_id, title, updated_at) VALUES (?, ?, ?, ?)');
  const chats = db.prepare('SELECT id, title, updated_at AS updatedAt FROM conversations WHERE user_id = ? ORDER BY updated_at DESC, rowid DESC');
  const renameChat = db.prepare('UPDATE conversations SET title = ? WHERE id = ? AND user_id = ?');
  const runningTurn = db.prepare("SELECT 1 FROM turns WHERE conversation_id = ? AND status = 'running'");
  const queueImages = db.prepare(`INSERT OR IGNORE INTO pending_image_deletions(image_key)
    SELECT image_key FROM turns WHERE conversation_id = ? AND image_key IS NOT NULL`);
  const queueChatAttachments = db.prepare(`INSERT OR IGNORE INTO pending_object_deletions(object_key)
    SELECT key.value FROM turn_attachments a JOIN turns t ON t.id = a.turn_id
    JOIN json_each(json_array(a.object_key, a.preview_key)) key WHERE t.conversation_id = ? AND key.value IS NOT NULL`);
  const queueUnstoredAttachments = db.prepare(`INSERT OR IGNORE INTO pending_object_deletions(object_key)
    SELECT key.value FROM turn_attachments a JOIN json_each(json_array(a.object_key, a.preview_key)) key
    WHERE turn_id = ? AND stored = 0 AND key.value IS NOT NULL`);
  const removeUnstoredAttachments = db.prepare('DELETE FROM turn_attachments WHERE turn_id = ? AND stored = 0');
  const deleteTurns = db.prepare('DELETE FROM turns WHERE conversation_id = ?');
  const deleteChat = db.prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?');
  const queuedImages = db.prepare('SELECT image_key AS imageKey FROM pending_image_deletions ORDER BY rowid LIMIT 8');
  const clearQueuedImage = db.prepare('DELETE FROM pending_image_deletions WHERE image_key = ?');
  const resolve = db.prepare('UPDATE turns SET mode = ?, source_image_id = ? WHERE id = ?');
  const recordSources = db.prepare('UPDATE turns SET sources = ?, model_sources = ? WHERE id = ?');
  const recordTrace = db.prepare('INSERT INTO turn_trace_events (turn_id,event,detail,recorded_at) VALUES (?,?,?,?)');
  const readTrace = db.prepare(`SELECT t.id AS traceId, t.mode, t.status, c.title
    FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE t.id = ? AND c.user_id = ?`);
  const traceEvents = db.prepare(`SELECT event, detail, recorded_at AS recordedAt
    FROM turn_trace_events WHERE turn_id = ? ORDER BY id`);
  const recordSpan = db.prepare('INSERT INTO turn_trace_spans (turn_id,span_id,started_at,data) VALUES (?,?,?,?)');
  const traceSpans = db.prepare('SELECT data FROM turn_trace_spans WHERE turn_id = ? ORDER BY started_at, rowid DESC LIMIT ?');
  const readSpans = (id) => traceSpans.all(id, maxTraceSpans).map(({ data }) => JSON.parse(data));
  const finish = db.prepare(`UPDATE turns SET status = ?, text = ?, image_key = ?, latency = ?, error = ?, skill_install = ? WHERE id = ?`);
  const getImageKey = db.prepare('SELECT image_key AS imageKey FROM turns WHERE id = ?');
  const getOwnedImageKey = db.prepare(`SELECT t.image_key AS imageKey FROM turns t
    JOIN conversations c ON t.conversation_id = c.id WHERE t.id = ? AND c.user_id = ?`);
  const getUser = db.prepare('SELECT id, username, password_hash AS passwordHash FROM users WHERE username_key = ?');
  const insertUser = db.prepare('INSERT INTO users (id, username, username_key, password_hash) VALUES (?, ?, ?, ?) ON CONFLICT(username_key) DO NOTHING');
  const claimLegacy = db.prepare('UPDATE conversations SET user_id = ? WHERE user_id IS NULL');
  const findSession = db.prepare(`SELECT u.id, u.username FROM sessions s
    JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?`);
  const insertSession = db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)');
  const deleteSession = db.prepare('DELETE FROM sessions WHERE token_hash = ?');
  const clearExpiredSessions = db.prepare('DELETE FROM sessions WHERE expires_at <= ?');
  const listSkills = db.prepare('SELECT name, description, auto FROM skills WHERE user_id = ? ORDER BY name');
  const readSkill = db.prepare('SELECT name, description, instructions, resources FROM skills WHERE user_id = ? AND name = ?');
  const installSkill = db.prepare(`INSERT INTO skills(user_id, name, description, instructions, resources, auto)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, name) DO UPDATE SET description = excluded.description,
    instructions = excluded.instructions, resources = excluded.resources, auto = excluded.auto`);
  const recordSkill = db.prepare('UPDATE turns SET skill = ? WHERE id = ?');
  const getSkillInstall = db.prepare(`SELECT t.skill_install AS proposal FROM turns t
    JOIN conversations c ON t.conversation_id = c.id
    WHERE t.id = ? AND t.conversation_id = ? AND c.user_id = ? AND t.status = 'done'`);
  const saveSkillInstall = db.prepare('UPDATE turns SET skill_install = ? WHERE id = ?');
  const insertKb = db.prepare('INSERT INTO knowledge_bases (id, user_id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  const listKbs = db.prepare(`SELECT k.id, k.name, k.description, k.status, k.error,
    k.created_at AS createdAt, k.updated_at AS updatedAt,
    (SELECT COUNT(*) FROM kb_documents d WHERE d.kb_id = k.id) AS docCount,
    (SELECT COUNT(*) FROM kb_chunks c WHERE c.kb_id = k.id) AS chunkCount
    FROM knowledge_bases k WHERE k.user_id = ? ORDER BY k.updated_at DESC, k.rowid DESC`);
  const getKb = db.prepare(`SELECT id, name, description, status, error, created_at AS createdAt, updated_at AS updatedAt
    FROM knowledge_bases WHERE id = ? AND user_id = ?`);
  const getKbStatus = db.prepare('SELECT status FROM knowledge_bases WHERE id = ?');
  const setKbStatus = db.prepare('UPDATE knowledge_bases SET status = ?, error = ?, updated_at = ? WHERE id = ? AND user_id = ?');
  const deletingKbs = db.prepare("SELECT id, user_id AS userId FROM knowledge_bases WHERE status = 'deleting'");
  const touchKb = db.prepare('UPDATE knowledge_bases SET updated_at = ? WHERE id = ?');
  const renameKb = db.prepare('UPDATE knowledge_bases SET name = ?, description = ?, updated_at = ? WHERE id = ? AND user_id = ?');
  const deleteKb = db.prepare('DELETE FROM knowledge_bases WHERE id = ? AND user_id = ?');
  const removeKbChunks = db.prepare('DELETE FROM kb_chunks WHERE kb_id = ?');
  const listFolders = db.prepare(`SELECT id, kb_id AS kbId, parent_id AS parentId, name, created_at AS createdAt
    FROM kb_folders WHERE kb_id = ? ORDER BY name`);
  const getFolder = db.prepare(`SELECT id, kb_id AS kbId, parent_id AS parentId, name, created_at AS createdAt
    FROM kb_folders WHERE kb_id = ? AND id = ?`);
  const insertFolder = db.prepare('INSERT INTO kb_folders (id, kb_id, parent_id, name, created_at) VALUES (?, ?, ?, ?, ?)');
  const updateFolder = db.prepare('UPDATE kb_folders SET name = ?, parent_id = ? WHERE kb_id = ? AND id = ?');
  const deleteFolder = db.prepare('DELETE FROM kb_folders WHERE kb_id = ? AND id = ?');
  const moveFolderDocs = db.prepare('UPDATE kb_documents SET folder_id = ? WHERE kb_id = ? AND folder_id = ?');
  const moveChildFolders = db.prepare('UPDATE kb_folders SET parent_id = ? WHERE kb_id = ? AND parent_id = ?');
  const kbDocColumns = `id, kb_id AS kbId, folder_id AS folderId, name, kind, mime, size, object_key AS objectKey,
    pages, chunk_count AS chunkCount, status, stage, error, summary, outline, glossary, wiki, page_keys AS pageKeys,
    created_at AS createdAt, updated_at AS updatedAt`;
  const listKbDocs = db.prepare(`SELECT ${kbDocColumns} FROM kb_documents WHERE kb_id = ? ORDER BY created_at DESC, rowid DESC`);
  const getKbDoc = db.prepare(`SELECT ${kbDocColumns} FROM kb_documents WHERE kb_id = ? AND id = ?`);
  const getKbDocById = db.prepare(`SELECT ${kbDocColumns} FROM kb_documents WHERE id = ?`);
  const insertKbDoc = db.prepare(`INSERT INTO kb_documents (id, kb_id, folder_id, name, kind, mime, size, object_key,
    status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const queuedKbDocs = db.prepare(`SELECT id FROM kb_documents
    WHERE status IN ('queued', 'parsing', 'embedding', 'summarizing') ORDER BY created_at`);
  const deletingKbDocs = db.prepare("SELECT id FROM kb_documents WHERE status = 'deleting'");
  const interruptKbDocs = db.prepare(`UPDATE kb_documents SET status = 'queued', stage = 'waiting'
    WHERE status IN ('parsing', 'embedding', 'summarizing')`);
  const removeKbDoc = db.prepare('DELETE FROM kb_documents WHERE kb_id = ? AND id = ?');
  const removeDocChunks = db.prepare('DELETE FROM kb_chunks WHERE doc_id = ?');
  const insertChunk = db.prepare(`INSERT INTO kb_chunks (chunk_id, kb_id, doc_id, folder_id, page, heading, kind, ordinal, text)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const docChunks = db.prepare('SELECT chunk_id AS chunkId, page, heading FROM kb_chunks WHERE doc_id = ? ORDER BY ordinal');
  const findTermChunk = db.prepare(`SELECT chunk_id AS chunkId, page FROM kb_chunks
    WHERE doc_id = ? AND text LIKE ? ORDER BY ordinal LIMIT 1`);
  const queueObject = db.prepare('INSERT OR IGNORE INTO pending_object_deletions(object_key) VALUES (?)');
  const queuedObjects = db.prepare('SELECT object_key AS objectKey FROM pending_object_deletions ORDER BY rowid LIMIT 20');
  const clearQueuedObject = db.prepare('DELETE FROM pending_object_deletions WHERE object_key = ?');
  const modelColumns = `id, name, base_url AS baseUrl, api_key AS apiKey, model, temperature,
    context_window AS contextWindow, vision, is_default AS isDefault, created_at AS createdAt, updated_at AS updatedAt`;
  const listModels = db.prepare(`SELECT ${modelColumns} FROM model_profiles WHERE user_id = ? ORDER BY is_default DESC, created_at`);
  const getModel = db.prepare(`SELECT ${modelColumns} FROM model_profiles WHERE id = ? AND user_id = ?`);
  const getDefaultModel = db.prepare(`SELECT ${modelColumns} FROM model_profiles WHERE user_id = ? AND is_default = 1 LIMIT 1`);
  const insertModel = db.prepare(`INSERT INTO model_profiles (id, user_id, name, base_url, api_key, model, temperature,
    context_window, vision, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const clearModelDefaults = db.prepare('UPDATE model_profiles SET is_default = 0 WHERE user_id = ?');
  const setModelDefault = db.prepare('UPDATE model_profiles SET is_default = 1, updated_at = ? WHERE id = ? AND user_id = ?');
  const updateModel = db.prepare(`UPDATE model_profiles SET name = ?, base_url = ?, api_key = ?, model = ?, temperature = ?,
    context_window = ?, vision = ?, is_default = ?, updated_at = ? WHERE id = ? AND user_id = ?`);
  const removeModel = db.prepare('DELETE FROM model_profiles WHERE id = ? AND user_id = ?');
  const pluginColumns = `id, provider, account, credentials, scopes, status, expires_at AS expiresAt,
    created_at AS createdAt, updated_at AS updatedAt`;
  const listPlugins = db.prepare(`SELECT ${pluginColumns} FROM plugin_connections WHERE user_id = ? ORDER BY created_at`);
  const getPlugin = db.prepare(`SELECT ${pluginColumns} FROM plugin_connections WHERE id = ? AND user_id = ?`);
  const getPluginByProvider = db.prepare(`SELECT ${pluginColumns} FROM plugin_connections WHERE user_id = ? AND provider = ?`);
  const insertPlugin = db.prepare(`INSERT INTO plugin_connections (id, user_id, provider, account, credentials, scopes,
    status, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const updatePlugin = db.prepare(`UPDATE plugin_connections SET account = ?, credentials = ?, scopes = ?, status = ?,
    expires_at = ?, updated_at = ? WHERE id = ?`);
  const removePlugin = db.prepare('DELETE FROM plugin_connections WHERE id = ? AND user_id = ?');
  const getPluginAppCredential = db.prepare('SELECT credentials FROM plugin_app_credentials WHERE user_id = ? AND provider = ?');
  const upsertPluginAppCredential = db.prepare(`INSERT INTO plugin_app_credentials (user_id, provider, credentials, updated_at)
    VALUES (?, ?, ?, ?) ON CONFLICT(user_id, provider) DO UPDATE SET credentials = excluded.credentials,
    updated_at = excluded.updated_at`);
  const removePluginAppCredential = db.prepare('DELETE FROM plugin_app_credentials WHERE user_id = ? AND provider = ?');
  const pluginDocs = db.prepare(`SELECT external_id AS externalId, title, type, url, content, fetched_at AS fetchedAt
    FROM plugin_documents WHERE connection_id = ? ORDER BY title`);
  const getPluginDoc = db.prepare(`SELECT external_id AS externalId, title, type, url, content, fetched_at AS fetchedAt
    FROM plugin_documents WHERE connection_id = ? AND external_id = ?`);
  const upsertPluginDoc = db.prepare(`INSERT INTO plugin_documents (connection_id, external_id, title, type, url, content, fetched_at)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(connection_id, external_id) DO UPDATE SET title = excluded.title,
    type = excluded.type, url = excluded.url, content = COALESCE(excluded.content, plugin_documents.content),
    fetched_at = COALESCE(excluded.fetched_at, plugin_documents.fetched_at)`);

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function createUser(username, usernameKey, passwordHash) {
    const id = randomUUID();
    return insertUser.run(id, username, usernameKey, passwordHash).changes ? { id, username } : null;
  }

  function publicClarification(raw) {
    if (!raw) return {};
    const { pending, exchanges, process } = JSON.parse(raw);
    return { clarification: pending, clarifications: exchanges, process };
  }

  function writeSkills(userId, skills) {
    for (const { name, description, instructions, resources, auto } of skills) {
      installSkill.run(userId, name, description, instructions, JSON.stringify(resources), Number(auto));
    }
    if (listSkills.all(userId).length > 64) {
      throw Object.assign(new Error('一个账号最多安装 64 个技能。'), { status: 400 });
    }
  }

  function hydrateKbDocument(row) {
    if (!row) return null;
    return {
      ...row,
      outline: row.outline ? JSON.parse(row.outline) : [],
      glossary: row.glossary ? JSON.parse(row.glossary) : [],
      pageKeys: row.pageKeys ? JSON.parse(row.pageKeys) : {},
    };
  }

  function hydrateModel(row) {
    return row ? { ...row, vision: Boolean(row.vision), isDefault: Boolean(row.isDefault) } : null;
  }

  function hydratePlugin(row) {
    return row ? { ...row } : null;
  }

  const kbDocumentFields = {
    folderId: 'folder_id', name: 'name', pages: 'pages', chunkCount: 'chunk_count', status: 'status',
    stage: 'stage', error: 'error', summary: 'summary', outline: 'outline', glossary: 'glossary',
    wiki: 'wiki', pageKeys: 'page_keys',
  };
  const kbDocumentJson = new Set(['outline', 'glossary', 'pageKeys']);
  const allKbChunks = db.prepare(`SELECT chunk_id AS chunkId, kb_id AS kbId, doc_id AS docId, folder_id AS folderId,
    page, heading, kind, ordinal, text FROM kb_chunks WHERE kb_id = ? LIMIT 12000`);

  function updateKbDocument(id, patch) {
    const entries = Object.entries(patch).filter(([key]) => kbDocumentFields[key]);
    if (!entries.length) return hydrateKbDocument(getKbDocById.get(id));
    const assignments = entries.map(([key]) => `${kbDocumentFields[key]} = ?`);
    const values = entries.map(([key, value]) => {
      if (kbDocumentJson.has(key)) return JSON.stringify(value);
      return value ?? null;
    });
    db.prepare(`UPDATE kb_documents SET ${assignments.join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...values, new Date().toISOString(), id);
    return hydrateKbDocument(getKbDocById.get(id));
  }

  function kbChunksForScopes(scopes) {
    const rows = [];
    for (const { kbId, folderIds } of scopes) {
      if (Array.isArray(folderIds)) {
        if (!folderIds.length) continue;
        const placeholders = folderIds.map(() => '?').join(', ');
        rows.push(...db.prepare(`SELECT chunk_id AS chunkId, kb_id AS kbId, doc_id AS docId, folder_id AS folderId,
          page, heading, kind, ordinal, text FROM kb_chunks WHERE kb_id = ? AND folder_id IN (${placeholders}) LIMIT 12000`)
          .all(kbId, ...folderIds));
      } else {
        rows.push(...allKbChunks.all(kbId));
      }
    }
    return rows;
  }

  return {
    close: () => db.close(),
    recoverInterruptedTurns() {
      transaction(() => db.exec(`
        INSERT OR IGNORE INTO pending_object_deletions(object_key) SELECT object_key FROM chat_file_uploads WHERE stored = 0;
        DELETE FROM chat_file_uploads WHERE stored = 0;
        INSERT OR IGNORE INTO pending_object_deletions(object_key)
          SELECT key.value FROM turn_attachments a JOIN json_each(json_array(a.object_key, a.preview_key)) key
          WHERE stored = 0 AND key.value IS NOT NULL;
        DELETE FROM turn_attachments WHERE stored = 0;
        UPDATE turns SET status = 'error', error = '聊天服务已重启，请重新发送这条消息。' WHERE status = 'running';
      `));
    },
    createUser,
    user: (name) => getUser.get(name),
    provisionAdmin(passwordHash) {
      return transaction(() => {
        const created = createUser('admin', 'admin', passwordHash);
        const id = created?.id ?? getUser.get('admin').id;
        return { created: Boolean(created), claimed: claimLegacy.run(id).changes };
      });
    },
    session: (hash, now) => hash ? findSession.get(hash, now) ?? null : null,
    clarificationConfig: (userId) => JSON.parse(getClarificationConfig.get(userId)?.config ?? 'null'),
    saveClarificationConfig: (userId, config) => saveClarificationConfig.run(userId, JSON.stringify(config)),
    hasAccountEvaluationToken: (userId) => Boolean(getAccountEvaluationToken.get(userId)),
    accountEvaluationUser: (hash) => hash ? findAccountEvaluationUser.get(hash) ?? null : null,
    saveAccountEvaluationToken: (userId, hash) => saveAccountEvaluationToken.run(userId, hash),
    removeAccountEvaluationToken: (userId) => removeAccountEvaluationToken.run(userId),
    createSession(hash, userId, now, expiry, previousHash) {
      transaction(() => {
        clearExpiredSessions.run(now);
        insertSession.run(hash, userId, expiry);
        if (previousHash) deleteSession.run(previousHash);
      });
    },
    deleteSession: (hash) => deleteSession.run(hash),
    listSkills: (userId) => listSkills.all(userId).map(({ auto, ...skill }) => ({ ...skill, auto: Boolean(auto) })),
    skill(userId, name) {
      const row = readSkill.get(userId, name);
      return row ? { ...row, resources: JSON.parse(row.resources) } : null;
    },
    installSkills(userId, skills) {
      transaction(() => writeSkills(userId, skills));
    },
    confirmSkillInstall(id, conversationId, userId, editedDraft) {
      return transaction(() => {
        const raw = getSkillInstall.get(id, conversationId, userId)?.proposal;
        if (!raw) return null;
        const { bundle, ...proposal } = JSON.parse(raw);
        if (proposal.installed) return proposal;
        let skills = bundle;
        if (editedDraft !== undefined) {
          if (!proposal.draft) throw Object.assign(new Error('只有生成的草稿支持编辑。'), { status: 400 });
          skills = readSkillBundle({ files: [{ path: 'SKILL.md', content: editedDraft }] });
          proposal.draft = editedDraft;
        }
        writeSkills(userId, skills);
        proposal.skills = skills.map(skillSummary);
        proposal.installed = true;
        saveSkillInstall.run(JSON.stringify(proposal), id);
        return proposal;
      });
    },
    recordSkill: (id, name) => recordSkill.run(name, id),
    list: (userId) => chats.all(userId),
    conversation: (id, userId) => getChat.get(id, userId),
    renameConversation(id, userId, title) {
      if (!renameChat.run(title, id, userId).changes) return null;
      return getChat.get(id, userId);
    },
    deleteConversation(id, userId) {
      return transaction(() => {
        if (!getChat.get(id, userId)) return 'missing';
        if (runningTurn.get(id)) return 'running';
        queueImages.run(id);
        queueChatAttachments.run(id);
        deleteTurns.run(id);
        deleteChat.run(id, userId);
        return 'deleted';
      });
    },
    pendingImageDeletions: () => queuedImages.all(),
    completeImageDeletion: (key) => clearQueuedImage.run(key),
    knowledgeBases: (userId) => listKbs.all(userId),
    knowledgeBase: (id, userId) => getKb.get(id, userId) ?? null,
    createKnowledgeBase(userId, name, description = '') {
      const id = randomUUID();
      const now = new Date().toISOString();
      insertKb.run(id, userId, name, description, now, now);
      return getKb.get(id, userId);
    },
    updateKnowledgeBase(id, userId, { name, description }) {
      if (!renameKb.run(name, description, new Date().toISOString(), id, userId).changes) return null;
      return getKb.get(id, userId);
    },
    deleteKnowledgeBase(id, userId) {
      return transaction(() => {
        if (!getKb.get(id, userId)) return null;
        const keys = [];
        for (const document of listKbDocs.all(id)) {
          keys.push(document.objectKey);
          const pages = document.pageKeys ? JSON.parse(document.pageKeys) : {};
          keys.push(...Object.values(pages));
        }
        removeKbChunks.run(id);
        for (const key of keys) if (key) queueObject.run(key);
        deleteKb.run(id, userId);
        return keys;
      });
    },
    knowledgeBaseStatus: (id) => getKbStatus.get(id)?.status ?? null,
    setKnowledgeBaseStatus(id, userId, status, error = null) {
      return setKbStatus.run(status, error, new Date().toISOString(), id, userId).changes > 0;
    },
    deletingKnowledgeBases: () => deletingKbs.all(),
    folders: (kbId) => listFolders.all(kbId),
    folder: (kbId, id) => getFolder.get(kbId, id) ?? null,
    createFolder(kbId, name, parentId = null) {
      if (parentId && !getFolder.get(kbId, parentId)) return null;
      const id = randomUUID();
      insertFolder.run(id, kbId, parentId, name, new Date().toISOString());
      return getFolder.get(kbId, id);
    },
    renameFolder(kbId, id, name) {
      const folder = getFolder.get(kbId, id);
      if (!folder) return null;
      updateFolder.run(name, folder.parentId, kbId, id);
      return getFolder.get(kbId, id);
    },
    deleteFolder(kbId, id) {
      const folder = getFolder.get(kbId, id);
      if (!folder) return null;
      transaction(() => {
        moveFolderDocs.run(folder.parentId, kbId, id);
        moveChildFolders.run(folder.parentId, kbId, id);
        deleteFolder.run(kbId, id);
      });
      return folder;
    },
    kbDocuments: (kbId) => listKbDocs.all(kbId).map(hydrateKbDocument),
    kbDocument: (kbId, id) => hydrateKbDocument(getKbDoc.get(kbId, id)),
    kbDocumentById: (id) => hydrateKbDocument(getKbDocById.get(id)),
    createKbDocument(document) {
      const now = new Date().toISOString();
      insertKbDoc.run(document.id, document.kbId, document.folderId ?? null, document.name, document.kind,
        document.mime, document.size, document.objectKey, 'queued', now, now);
      return hydrateKbDocument(getKbDocById.get(document.id));
    },
    updateKbDocument,
    deleteKbDocument(kbId, id) {
      return transaction(() => {
        const document = getKbDoc.get(kbId, id);
        if (!document) return null;
        const pages = document.pageKeys ? JSON.parse(document.pageKeys) : {};
        const keys = [document.objectKey, ...Object.values(pages)];
        removeDocChunks.run(id);
        for (const key of keys) if (key) queueObject.run(key);
        removeKbDoc.run(kbId, id);
        return keys;
      });
    },
    deletingKbDocuments: () => deletingKbDocs.all().map(({ id }) => id),
    queuedKbDocuments: () => queuedKbDocs.all().map(({ id }) => id),
    interruptKbDocuments: () => interruptKbDocs.run(),
    replaceKbChunks(docId, rows) {
      transaction(() => {
        removeDocChunks.run(docId);
        for (const row of rows) {
          insertChunk.run(row.chunkId, row.kbId, row.docId, row.folderId, row.page, row.heading, row.kind, row.ordinal, row.text);
        }
      });
    },
    kbChunks: (docId) => docChunks.all(docId),
    kbChunkByTerm(docId, term) {
      const escaped = term.replace(/[\\%_]/g, (char) => `\\${char}`);
      return findTermChunk.get(docId, `%${escaped}%`) ?? null;
    },
    kbChunksForScopes,
    touchKnowledgeBase: (id) => touchKb.run(new Date().toISOString(), id),
    queueObjectDeletions(keys) {
      transaction(() => {
        for (const key of keys) if (key) queueObject.run(key);
      });
    },
    pendingObjectDeletions: () => queuedObjects.all().map(({ objectKey }) => objectKey),
    completeObjectDeletion: (key) => clearQueuedObject.run(key),
    modelProfiles: (userId) => listModels.all(userId).map(hydrateModel),
    modelProfile: (userId, id) => hydrateModel(getModel.get(id, userId)),
    defaultModelProfile: (userId) => hydrateModel(getDefaultModel.get(userId)),
    saveModelProfile(userId, profile) {
      return transaction(() => {
        const now = new Date().toISOString();
        if (profile.id) {
          const existing = getModel.get(profile.id, userId);
          if (!existing) return null;
          updateModel.run(profile.name, profile.baseUrl, profile.apiKey ?? existing.apiKey, profile.model,
            profile.temperature, profile.contextWindow, Number(profile.vision),
            Number(profile.isDefault), now, profile.id, userId);
          if (profile.isDefault) {
            clearModelDefaults.run(userId);
            setModelDefault.run(now, profile.id, userId);
          }
          return hydrateModel(getModel.get(profile.id, userId));
        }
        const id = randomUUID();
        insertModel.run(id, userId, profile.name, profile.baseUrl, profile.apiKey ?? '', profile.model,
          profile.temperature, profile.contextWindow, Number(profile.vision), profile.isDefault ? 1 : 0, now, now);
        if (profile.isDefault) {
          clearModelDefaults.run(userId);
          setModelDefault.run(now, id, userId);
        }
        return hydrateModel(getModel.get(id, userId));
      });
    },
    setDefaultModel(userId, id) {
      if (!getModel.get(id, userId)) return null;
      transaction(() => {
        clearModelDefaults.run(userId);
        setModelDefault.run(new Date().toISOString(), id, userId);
      });
      return hydrateModel(getModel.get(id, userId));
    },
    deleteModelProfile: (userId, id) => removeModel.run(id, userId).changes > 0,
    pluginConnections: (userId) => listPlugins.all(userId).map(hydratePlugin),
    pluginConnection: (userId, id) => hydratePlugin(getPlugin.get(id, userId)),
    pluginConnectionByProvider: (userId, provider) => hydratePlugin(getPluginByProvider.get(userId, provider)),
    savePluginConnection(userId, connection) {
      return transaction(() => {
        const now = new Date().toISOString();
        const existing = getPluginByProvider.get(userId, connection.provider);
        if (existing) {
          updatePlugin.run(connection.account ?? existing.account, connection.credentials,
            connection.scopes ?? existing.scopes, connection.status ?? 'connected',
            connection.expiresAt ?? null, now, existing.id);
          return hydratePlugin(getPlugin.get(existing.id, userId));
        }
        const id = randomUUID();
        insertPlugin.run(id, userId, connection.provider, connection.account ?? '', connection.credentials,
          connection.scopes ?? '', connection.status ?? 'connected', connection.expiresAt ?? null, now, now);
        return hydratePlugin(getPlugin.get(id, userId));
      });
    },
    updatePluginConnection(userId, id, patch) {
      const existing = getPlugin.get(id, userId);
      if (!existing) return null;
      updatePlugin.run(patch.account ?? existing.account, patch.credentials ?? existing.credentials,
        patch.scopes ?? existing.scopes, patch.status ?? existing.status,
        patch.expiresAt === undefined ? existing.expiresAt : patch.expiresAt, new Date().toISOString(), id);
      return hydratePlugin(getPlugin.get(id, userId));
    },
    deletePluginConnection(userId, id) {
      if (!getPlugin.get(id, userId)) return false;
      removePlugin.run(id, userId);
      return true;
    },
    pluginAppCredential: (userId, provider) => getPluginAppCredential.get(userId, provider)?.credentials ?? null,
    savePluginAppCredential(userId, provider, credentials) {
      upsertPluginAppCredential.run(userId, provider, credentials, new Date().toISOString());
    },
    deletePluginAppCredential: (userId, provider) => removePluginAppCredential.run(userId, provider).changes > 0,
    pluginDocuments: (connectionId) => pluginDocs.all(connectionId),
    pluginDocument: (connectionId, externalId) => getPluginDoc.get(connectionId, externalId) ?? null,
    savePluginDocument(connectionId, document) {
      upsertPluginDoc.run(connectionId, document.externalId, document.title, document.type ?? '',
        document.url ?? '', document.content ?? null, document.fetchedAt ?? null);
    },
    turns: (id) => getTurns.all(id).map(hydrate),
    waitingClarification(chatId, clarificationId) {
      const turn = clarificationId === undefined ? waitingTurn.get(chatId) : pendingTurn.get(chatId, clarificationId);
      return turn && { turn: hydrate(turn), state: JSON.parse(turn.clarificationState) };
    },
    claimClarification(chatId, turnId, clarificationId, state, status = 'running') {
      return transaction(() => {
        const pending = pendingTurn.get(chatId, clarificationId);
        if (pending?.id !== turnId) return null;
        if (status === 'waiting_clarification') {
          if (pending.status !== 'deferred_clarification' || waitingTurn.get(chatId) || runningTurn.get(chatId)) return null;
        } else if (status !== 'cancelled') {
          if (pending.status !== 'waiting_clarification' || runningTurn.get(chatId)) return null;
        }
        setClarification.run(status, JSON.stringify(state), turnId, pending.status);
        updateChat.run(new Date().toISOString(), chatId);
        return hydrate(getTurn.get(turnId));
      });
    },
    recordClarification(turnId, state, waiting = false) {
      setClarification.run(waiting ? 'waiting_clarification' : 'running', JSON.stringify(state), turnId, 'running');
      return hydrate(getTurn.get(turnId));
    },
    create(title, userId) {
      const id = randomUUID();
      create.run(id, userId, title, new Date().toISOString());
      return getChat.get(id, userId);
    },
    begin(conversationId, prompt, mode, { kbScope = null, pluginScope = null, attachments = [], uploads = [] } = {}) {
      return transaction(() => {
        if (waitingTurn.get(conversationId) || runningTurn.get(conversationId)) return null;
        const id = randomUUID();
        const now = new Date().toISOString();
        insertTurn.run(id, conversationId, prompt, mode,
          kbScope ? JSON.stringify(kbScope) : null, pluginScope ? JSON.stringify(pluginScope) : null, now);
        for (const file of attachments) insertAttachment.run(file.id, id, file.name, file.mime, file.size, file.objectKey, 0);
        for (const file of uploads) {
          if (!claimChatUpload.run(file.id, conversationId).changes) {
            throw Object.assign(new Error('附件已移除或已发送，请重新添加。'), { status: 409 });
          }
          insertAttachment.run(file.id, id, file.name, file.mime, file.size, file.objectKey, 1);
        }
        updateChat.run(now, conversationId);
        return hydrate(getTurn.get(id));
      });
    },
    resolve(id, mode, sourceImageId) {
      resolve.run(mode, sourceImageId, id);
    },
    recordSources(id, sources, modelSources) {
      recordSources.run(JSON.stringify(sources), JSON.stringify(modelSources), id);
    },
    recordTrace(id, event, detail) {
      recordTrace.run(id, event, detail, new Date().toISOString());
    },
    turnTrace(id, userId) {
      const trace = readTrace.get(id, userId);
      return trace ? { ...trace, spans: readSpans(id), events: traceEvents.all(id) } : null;
    },
    recordSpan(id, span) {
      recordSpan.run(id, span.spanId, span.startedAt, JSON.stringify(span));
    },
    traceSpans: readSpans,
    turnAttachments: (id) => savedAttachments.all(id),
    ownedAttachment: (id, userId) => ownedAttachment.get(id, userId),
    chatUpload: (id, userId) => getChatUpload.get(id, userId),
    createChatUpload(file, userId) {
      insertChatUpload.run(file.id, userId, file.name, file.mime, file.size, file.objectKey, Date.now());
    },
    finishChatUpload: (id) => readyChatUpload.run(id),
    deleteChatUpload(id, userId) {
      return transaction(() => {
        const file = dropChatUpload.get(id, userId);
        if (file) queueObject.run(file.objectKey);
        return Boolean(file);
      });
    },
    expireChatUploads(before) {
      transaction(() => {
        for (const { objectKey } of dropExpiredChatUploads.all(before)) queueObject.run(objectKey);
      });
    },
    recordAttachmentResult: (id, previewKey, readIssue) => recordAttachmentResult.run(previewKey, readIssue, id),
    markAttachmentsStored: (id) => markAttachmentsStored.run(id),
    discardUnstoredAttachments(id) {
      transaction(() => {
        queueUnstoredAttachments.run(id);
        removeUnstoredAttachments.run(id);
      });
    },
    finish(id, { status = 'done', text = '', imageKey = null, latency = null, error = null, skillInstall = null }) {
      finish.run(status, text, imageKey, latency, error, skillInstall ? JSON.stringify(skillInstall) : null, id);
      return hydrate(getTurn.get(id));
    },
    imageKey: (id) => getImageKey.get(id)?.imageKey,
    ownedImageKey: (id, userId) => getOwnedImageKey.get(id, userId)?.imageKey,
  };
}
