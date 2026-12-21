import { randomUUID } from 'node:crypto';

const labels = { scope: '门店或查询日期', date: '查询日期', order: '订单', intent: '用户意图' };
const initialRules = {
  scope: { question: '请提供要查询的门店或日期范围。', replyType: 'text', optionsSource: 'fixed' },
  date: { question: '你要查询哪个日期范围？', replyType: 'text', optionsSource: 'fixed' },
  order: { question: '查到多笔订单，请选择要查询的一笔。', replyType: 'select', optionsSource: 'business' },
  intent: { question: '你希望我具体做什么？', replyType: 'text', optionsSource: 'model' },
};
const automaticIntent = { ...initialRules.intent, questionSource: 'model', replyType: 'both', options: [] };
const ruleTimings = ['before', 'after', 'both'];
const ruleMatchModes = ['keyword', 'semantic'];
const ruleDefaults = { timing: 'before', matchMode: 'keyword' };

export function defaultClarificationConfig() {
  return {
    enabled: false, strategy: 'rules', timing: 'both', maxTurns: 4, requireDate: false, kbId: '', documentId: '',
    ambiguousReply: 'ask_again', businessRules: [], businessRuleDefaults: { ...ruleDefaults },
    rules: Object.fromEntries(Object.entries(initialRules).map(([key, rule]) =>
      [key, { questionSource: 'fixed', options: [], ...rule }])),
  };
}

function configError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function textList(input) {
  return Array.isArray(input) ? [...new Set(input.filter((value) => typeof value === 'string')
    .map((value) => value.trim()).filter(Boolean))] : [];
}

function normalizeRule(input, label, allowBusinessOptions) {
  const { questionSource, question: rawQuestion, replyType, optionsSource, options: rawOptions } = input ?? {};
  const question = typeof rawQuestion === 'string' ? rawQuestion.trim() : '';
  if (!['fixed', 'rewrite', 'model'].includes(questionSource) || !['text', 'select', 'both'].includes(replyType)
    || !['fixed', 'business', 'model'].includes(optionsSource) || question.length > 300) {
    throw configError(label + '的澄清配置无效。');
  }
  if (questionSource !== 'model' && !question) throw configError('请填写「' + label + '」的业务问句。');
  const options = textList(rawOptions);
  if (options.length > 30 || options.some((value) => value.length > 140)) throw configError(label + '的固定选项超出限制。');
  if (replyType !== 'text' && optionsSource === 'fixed' && !options.length) throw configError(label + '需要至少一个固定选项。');
  if (replyType !== 'text' && optionsSource === 'business' && !allowBusinessOptions) {
    throw configError(label + '的选项来源请选择固定配置或模型生成。');
  }
  return { questionSource, question, replyType, optionsSource, options };
}

export const maxBusinessRules = 100;

export function normalizeBusinessRule(rule, { requireKeywords = false } = {}) {
  const { id, timing, matchMode = ruleDefaults.matchMode } = rule ?? {};
  const name = typeof rule?.name === 'string' ? rule.name.trim() : '';
  const keywords = textList(rule?.keywords);
  const answerKeywords = textList(rule?.answerKeywords);
  if (typeof id !== 'string' || !/^[a-f\d-]{36}$/.test(id)
    || !name || name.length > 80 || !ruleTimings.includes(timing) || !ruleMatchModes.includes(matchMode)) {
    throw configError('通用业务规则需要有效的名称、触发时机和命中方式。');
  }
  if (requireKeywords && !keywords.length) throw configError('请填写「' + name + '」的触发关键词。');
  if (keywords.length > 20 || answerKeywords.length > 20
    || [...keywords, ...answerKeywords].some((value) => value.length > 80)) {
    throw configError(name + '的触发关键词和回复关键词各最多 20 个，每项最多 80 字。');
  }
  return { id, name, timing, matchMode, keywords, answerKeywords, ...normalizeRule(rule, name, false) };
}

export function normalizeClarificationConfig(input) {
  const { strategy, timing = 'both', maxTurns, ambiguousReply = 'ask_again' } = input;
  if (!['rules', 'model', 'hybrid'].includes(strategy) || !ruleTimings.includes(timing)) {
    throw configError('请选择有效的触发方式与时机。');
  }
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 10) throw configError('澄清上限须为 1 到 10 次。');
  if (!['ask_again', 'end_task'].includes(ambiguousReply)) throw configError('请选择有效的含糊回复处理方式。');
  const kbId = typeof input.kbId === 'string' ? input.kbId : '';
  const documentId = typeof input.documentId === 'string' ? input.documentId : '';
  if (Boolean(kbId) !== Boolean(documentId)) throw configError('请选择订单知识库和 Excel 文档。');
  const rules = Object.fromEntries(Object.entries(labels).map(([key, label]) =>
    [key, normalizeRule(input.rules?.[key], label, key !== 'intent')]));
  const defaults = input.businessRuleDefaults ?? ruleDefaults;
  if (!ruleTimings.includes(defaults.timing) || !ruleMatchModes.includes(defaults.matchMode)) {
    throw configError('请选择有效的新规则默认值。');
  }
  const businessRuleDefaults = { timing: defaults.timing, matchMode: defaults.matchMode };
  const inputRules = input.businessRules ?? [];
  if (!Array.isArray(inputRules) || inputRules.length > maxBusinessRules) {
    throw configError('最多可配置 ' + maxBusinessRules + ' 条通用业务规则。');
  }
  const ids = new Set();
  const businessRules = inputRules.map((rule) => {
    const normalizedRule = normalizeBusinessRule(rule);
    if (ids.has(normalizedRule.id)) throw configError('通用业务规则不能使用重复的 ID。');
    ids.add(normalizedRule.id);
    return normalizedRule;
  });
  const selected = input.selectedBusinessRuleIds;
  if (selected !== undefined && (!Array.isArray(selected) || selected.some((id) => !ids.has(id)))) {
    throw configError('所选澄清规则已变化，请刷新后重新选择。');
  }
  if (input.enabled === true && strategy !== 'model') {
    const incomplete = businessRules.find(({ id, keywords }) => !keywords.length && (selected === undefined || selected.includes(id)));
    if (incomplete) throw configError('请先到「澄清规则」编辑「' + incomplete.name + '」，填写触发关键词。');
  }
  return { enabled: input.enabled === true, strategy, timing, maxTurns, ambiguousReply, requireDate: input.requireDate === true,
    kbId, documentId, rules, businessRules, businessRuleDefaults,
    ...(selected !== undefined && { selectedBusinessRuleIds: [...new Set(selected)] }) };
}

export function replaceBusinessRules(current, update) {
  if (!Array.isArray(update.businessRules)) throw configError('请提供澄清规则列表。');
  const selected = new Set(current.selectedBusinessRuleIds ?? (current.businessRules ?? []).map(({ id }) => id));
  const selectedBusinessRuleIds = update.businessRules.filter((rule) => selected.has(rule?.id)).map(({ id }) => id);
  return normalizeClarificationConfig({ ...current, businessRules: update.businessRules, selectedBusinessRuleIds,
    businessRuleDefaults: update.businessRuleDefaults ?? current.businessRuleDefaults });
}

export function updateBusinessRuleConditions(rules, updates) {
  if (!Array.isArray(updates) || updates.length > rules.length) throw configError('澄清规则的触发条件无效。');
  const ids = new Set(rules.map(({ id }) => id));
  const conditions = new Map();
  for (const update of updates) {
    const { id, timing, matchMode, answerKeywords } = update ?? {};
    if (!ids.has(id) || conditions.has(id)) throw configError('所选澄清规则已变化，请刷新后重新选择。');
    if (!ruleTimings.includes(timing) || !ruleMatchModes.includes(matchMode)
      || !Array.isArray(answerKeywords)) {
      throw configError('请填写有效的规则触发时机、命中方式和回复关键词。');
    }
    conditions.set(id, { timing, matchMode, answerKeywords });
  }
  return rules.map((rule) => conditions.has(rule.id) ? { ...rule, ...conditions.get(rule.id) } : rule);
}

const normalized = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
const casualMessage = /^(?:你好(?:呀|啊)?|您好|你们好|大家好|嗨|哈[喽啰罗]|早安|早上好|下午好|晚上好|晚安|谢谢(?:你)?|多谢|再见|拜拜|hello|hi|hey|good(?:morning|afternoon|evening|night)|thanks|thankyou|bye)[,.!\?，。！？~～👋]*$/u;
const dateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });

function isoDate(year, month, day) {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? date.toISOString().slice(0, 10) : null;
}

export function readDateRange(value, startedAt) {
  const text = String(value).normalize('NFKC').replace(/\s+/g, '');
  const today = dateFormat.format(new Date(startedAt));
  const [year, month] = today.split('-').map(Number);
  let currentMonth = month;
  let currentYear = year;
  const dates = [...text.matchAll(/(?:(\d{4})[-/.年])?(\d{1,2})[-/.月](\d{1,2})(?:日|号)?|(\d{1,2})[日号]/g)]
    .map((match) => {
      currentYear = match[1] ? Number(match[1]) : currentYear;
      currentMonth = match[2] ? Number(match[2]) : currentMonth;
      return isoDate(currentYear, currentMonth, Number(match[3] ?? match[4]));
    });
  if (dates.length && dates.every(Boolean) && dates[0] <= dates.at(-1)) return { from: dates[0], to: dates.at(-1) };
  if (dates.length) return null;
  const shift = (offset) => new Date(Date.parse(today + 'T00:00:00Z') - offset * 86400000).toISOString().slice(0, 10);
  const relative = text.match(/(最近|过去|近)?(半|\d{1,4}|[一二两三四五六七八九十]{1,3})(个月|个星期|个周|个年|天|星期|周|月|年)(以内|之内|内|来|的)?/);
  if (relative) {
    const [, prefix, amount, unit, suffix] = relative;
    if (prefix || suffix || amount === '半' || (relative[0] === text && unit !== '月')) {
      const digits = '零一二三四五六七八九';
      const [tens, ones] = amount.replace('两', '二').split('十');
      const length = amount === '半' ? 0.5 : /^\d+$/.test(amount) ? Number(amount)
        : ones === undefined ? digits.indexOf(tens) : (tens ? digits.indexOf(tens) : 1) * 10 + (ones ? digits.indexOf(ones) : 0);
      if (length > 0) {
        if (unit === '天' || unit.includes('周') || unit.includes('星期') || (amount === '半' && unit.endsWith('月'))) {
          const days = unit === '天' ? length : unit.endsWith('月') ? 15 : Math.ceil(length * 7);
          return { from: shift(Math.max(0, days - 1)), to: today };
        }
        const months = unit.endsWith('年') ? length * 12 : length;
        const first = new Date(Date.UTC(year, month - 1 - months, 1));
        const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
        const day = Math.min(Number(today.slice(-2)), last);
        const from = isoDate(first.getUTCFullYear(), first.getUTCMonth() + 1, day);
        if (from) return { from, to: today };
      }
    }
  }
  if (/昨天|昨日/.test(text)) return { from: shift(1), to: shift(1) };
  if (/今天|今日/.test(text)) return { from: today, to: today };
  const calendarMonth = text.match(/(?:(\d{4})年)?(\d{1,2})月(?![\d日号])/);
  const monthOffset = /上个?月/.test(text) ? -1 : /本月|这个月/.test(text) ? 0 : null;
  if (calendarMonth || monthOffset !== null) {
    const requestedYear = calendarMonth?.[1] ? Number(calendarMonth[1]) : year;
    const requestedMonth = calendarMonth ? Number(calendarMonth[2]) : month + monthOffset;
    if (calendarMonth && (requestedMonth < 1 || requestedMonth > 12)) return null;
    const start = new Date(Date.UTC(requestedYear, requestedMonth - 1, 1));
    const end = new Date(Date.UTC(requestedYear, requestedMonth, 0));
    return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
  }
  const calendarYear = text.match(/(\d{4})年|今年|去年/);
  if (calendarYear) {
    const requestedYear = calendarYear[1] ?? (calendarYear[0] === '去年' ? year - 1 : year);
    return { from: `${requestedYear}-01-01`, to: `${requestedYear}-12-31` };
  }
  return null;
}

function storedDate(value) {
  const parts = String(value).match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  return parts && isoDate(...parts.slice(1).map(Number));
}

export function orderFields(input, rows, startedAt, current = {}, replyTo = '') {
  const text = normalized(input);
  const storeNames = [...new Set(rows.map(({ store }) => store))].sort((a, b) => b.length - a.length);
  const stores = storeNames.filter((name) => text.includes(normalized(name)));
  const knownStore = stores.length === 1 || (stores.length > 1 && stores.slice(1).every((name) => stores[0].includes(name)))
    ? stores[0] : undefined;
  const requestedStore = stores.length ? undefined : String(input).trim()
    .match(/^(?:请\s*)?(?:帮我\s*)?(?:查一下|查询|查看|查找|查|找|看看|列出)\s*([^\d，,。！？!?]{1,59}?(?:店|网点))\s*的?(?:订单|下单记录)/)?.[1]?.trim();
  const store = knownStore ?? requestedStore;
  const explicit = String(input).normalize('NFKC').match(/(?:订单(?:号|编号)?|序号|编号)\s*(?:为|是|[:#：])?\s*([a-z\d][a-z\d_-]*)(?![a-z\d_-]|\s*月)/i);
  const id = explicit?.[1] ?? (replyTo === 'order' && rows.some((row) => normalized(row.id) === text) ? text : '');
  const date = readDateRange(input, startedAt);
  return { ...current, ...(store && { store }), ...(id && { orderId: id }), ...(date && { date }) };
}

function queryOrders(rows, filters) {
  if (filters.orderId) return rows.filter(({ id }) => normalized(id) === normalized(filters.orderId));
  return rows.filter((row) => {
    if (filters.store && normalized(row.store) !== normalized(filters.store)) return false;
    const date = filters.date && storedDate(row.time);
    return !filters.date || (date && date >= filters.date.from && date <= filters.date.to);
  });
}

export function isOrderQuery(prompt) {
  return /订单|下单记录|序号|\border\b/i.test(prompt)
    && /查|找|看看|看[一下下]|显示|列出|哪笔|下单记录|序号|\b(?:check|find|show|track|lookup)\b/i.test(prompt);
}

export function isOrderCountQuery(prompt) {
  return /(?:订单|下单)的?(?:总?数量|总量|单量|总数|笔数|数(?=$|[是有为：？?。\s]))|(?:订单|下单)(?:总共|一共|共有|有|是)*多少[？?。！!\s]*$/.test(prompt)
    || /(?:订单|下单).{0,8}(?:几|多少)(?:笔|单|条)|(?:几|多少)(?:笔|单|条|个)订单|下(?:过|了|过了)?(?:几|多少)单/.test(prompt)
    || /\b(?:how many|count|number of)\b.{0,30}\borders?\b/i.test(prompt);
}

export function orderCountNeedsDate(prompt) {
  return /最近|近期|短期|过去|近[些来几一二两三四五六七八九十\d]|\d{1,4}[年月]|\brecent(?:ly)?\b|\bpast\b/i.test(prompt);
}

export function countOrders(rows, prompt, state) {
  const { startedAt, exchanges } = state;
  const filters = exchanges.reduce((current, { reply }) => orderFields(reply.value, rows, startedAt, current),
    orderFields(prompt, rows, startedAt));
  const { orderId, ...scope } = filters;
  if (scope.date && !rows.some(({ time }) => storedDate(time))) throw new Error('订单表里没有可用于统计的下单日期。');
  const orders = orderId ? rows.filter(({ id }) => normalized(id) === normalized(orderId)) : rows;
  return { filters, count: queryOrders(orders, scope).length };
}
const orderLabel = (order) => ['序号 ' + order.id, order.name, order.store, order.time].filter(Boolean).join(' · ');
const candidate = (value, label = value) => ({ value, label });

function selectedIntent(exchange) {
  if (exchange?.questionKey !== 'intent') return false;
  if (exchange.reply.optionId) return true;
  const text = normalized(exchange.reply.text);
  if (/不要|不想|不选|不写|不做|不需要|随便|都行/.test(text)) return false;
  const opening = text.split(/[,，;；。.!！?？]/, 1)[0];
  const matching = (value) => exchange.options.filter(({ label }) => value.includes(normalized(label)));
  return matching(opening).length === 1 || matching(text).length === 1;
}

function catalogFor(key, rows, matches, filters) {
  if (key === 'order') return matches.map((row) => candidate(row.id, orderLabel(row)));
  if (key === 'date') {
    const dates = rows.filter((row) => !filters.store || normalized(row.store) === normalized(filters.store))
      .map(({ time }) => storedDate(time)).filter(Boolean);
    return [...new Set(dates)].map((date) => candidate(date));
  }
  return [...new Set(rows.map(({ store }) => store))].map((store) => candidate(store));
}

function optionsFor(key, strings, authoritative, startedAt) {
  if (key === 'intent' || key.startsWith('business:')) return textList(strings).map((value) => candidate(value));
  if (key === 'order') return authoritative.filter(({ value, label }) =>
    strings.some((item) => normalized(item) === normalized(value) || normalized(item) === normalized(label)));
  return strings.filter((value) => authoritative.some((item) => normalized(item.value) === normalized(value))
    || readDateRange(value, startedAt)).map((value) => candidate(value));
}

function containsAny(input, values) {
  const text = normalized(input);
  return values.some((value) => text.includes(normalized(value)));
}

function needsBusinessReply(rule, prompt, prior) {
  if (!prior) return !containsAny(prompt, rule.answerKeywords);
  if (prior.reply.optionId) return false;
  const text = normalized(prior.reply.text);
  if (rule.answerKeywords.length) return !containsAny(text, rule.answerKeywords);
  return /^(?:随便|都行|不知道|不确定|没想好|看着办|那个)[。！!?？]*$/.test(text);
}

function questionText(question) {
  return normalized(question).replace(/[\p{P}\p{S}]/gu, '');
}

function asksTimeRange(question) {
  const text = questionText(question);
  return /^(?:多久的?|多长时间的?)$/.test(text)
    || /(?:最近|近期).{0,12}(?:多久|多长时间|时间范围|几天)/.test(text)
    || /^(?:近|最近|过去)?[\d一二两三四五六七八九十]+(?:天|周|个?月|年)(?:以?内|之内)$/.test(text);
}

async function matchBusinessRule(state, stage, context, model) {
  const selected = state.config.selectedBusinessRuleIds;
  const configuredRules = state.config.businessRules ?? [];
  const rules = configuredRules.filter(({ timing, id, keywords }) =>
    keywords?.length && (selected === undefined || selected.includes(id)) && (timing === stage || timing === 'both'));
  const keywordMatches = rules.filter(({ keywords }) => containsAny(context.prompt, keywords));
  const findExchange = (rule) => state.exchanges.findLast(({ questionKey }) => questionKey === 'business:' + rule.id);
  const pendingMatch = rules.find((rule) => {
    const exchange = findExchange(rule);
    return exchange && needsBusinessReply(rule, context.prompt, exchange);
  });
  if (pendingMatch) return { rule: pendingMatch, matchSource: findExchange(pendingMatch).matchSource ?? 'keyword' };
  const answered = configuredRules.flatMap((rule) => {
    const exchange = findExchange(rule);
    return exchange && !needsBusinessReply(rule, context.prompt, exchange) ? [{ rule, exchange }] : [];
  });
  const needsReply = (rule) => {
    if (!needsBusinessReply(rule, context.prompt, findExchange(rule))) return false;
    const text = questionText(rule.question);
    return !answered.some(({ rule: prior, exchange }) => {
      if (text && [prior.question, exchange.question].some((question) => questionText(question) === text)) return true;
      const sameTrigger = (prior.keywords ?? []).some((word) => containsAny(context.prompt, [word])
        && rule.keywords.some((keyword) => normalized(keyword) === normalized(word)));
      return sameTrigger && asksTimeRange(rule.question) && asksTimeRange(exchange.question);
    });
  };
  if (keywordMatches.length) {
    const rule = keywordMatches.find(needsReply);
    return rule ? { rule, matchSource: 'keyword' } : null;
  }
  const candidates = rules.filter((rule) => rule.matchMode === 'semantic' && needsReply(rule));
  if (!candidates.length || state.semanticChecked?.[stage]) return null;
  state.semanticChecked = { ...state.semanticChecked, [stage]: true };
  for (let offset = 0; offset < candidates.length; offset += 16) {
    const batch = candidates.slice(offset, offset + 16);
    const scenarios = batch.map(({ name, question, keywords }, index) => ({
      key: String(index + 1), name, question: question.slice(0, 140), keywords: keywords.slice(0, 4),
    }));
    const decision = await model('match', { prompt: context.prompt, phase: context.phase, execution: context.execution,
      eligible: scenarios.map(({ key }) => key), scenarios });
    if (!decision) return null;
    const match = scenarios.findIndex(({ key }) => key === decision.key);
    if (match >= 0) return { rule: batch[match], matchSource: 'semantic' };
  }
  return null;
}

export function clarificationReply(pending, input) {
  const answer = input?.answer;
  if (!answer || typeof answer !== 'object' || Array.isArray(answer) || Object.keys(answer).length !== 1) {
    throw configError('请提交一个选项或一段自定义回复。');
  }
  if (typeof answer.optionId === 'string') {
    const option = pending.options.find(({ id }) => id === answer.optionId);
    if (!option) throw configError('这个选项不属于当前澄清。');
    return { value: option.value, label: option.label, optionId: option.id };
  }
  const text = typeof answer.text === 'string' ? answer.text.trim() : '';
  if (!pending.allowFreeText || !text || text.length > 1200) throw configError('当前澄清不接受这段回复，请检查回复方式。');
  return { value: text, label: text, text };
}

export async function advanceClarification({ prompt, state, rows, history, model, execution, onSearch = () => {} }) {
  if (!state.exchanges.length && casualMessage.test(normalized(prompt))) return {};
  const { config, startedAt, exchanges } = state;
  const last = exchanges.at(-1);
  const latest = last?.reply.value ?? prompt;
  const isOrder = Boolean(rows.length && (isOrderQuery(prompt) || state.isOrder));
  state.isOrder = isOrder;
  let filters = isOrder ? orderFields(latest, rows, startedAt, state.filters, last?.questionKey) : {};
  if (isOrder && last?.questionKey === 'order' && last.reply.optionId && rows.some(({ id }) => id === latest)) {
    filters = { ...filters, orderId: latest };
  }
  const hasScope = Boolean(filters.orderId || filters.store || filters.date);
  const before = config.timing !== 'after';
  const after = config.timing !== 'before';
  const stage = execution ? 'after' : 'before';
  const resumeDuringExecution = !execution && !isOrder && last?.phase === 'during_execution';
  const modelStageEnabled = !resumeDuringExecution && (execution ? after : before);
  let phase = execution ? 'during_execution' : 'before_execution';
  state.filters = filters;
  const context = { prompt, history, replies: exchanges.map(({ question, reply }) => ({ question, text: reply.label })),
    latestReply: last?.reply.label ?? '', isOrder, timing: config.timing, phase, filters, candidateCount: 0,
    ...(execution && { execution }) };
  const business = !isOrder && !resumeDuringExecution && config.strategy !== 'model'
    ? await matchBusinessRule(state, stage, context, model)
    : null;
  const businessRule = business?.rule;
  const mandatoryField = isOrder && before && (!hasScope ? 'scope'
    : config.requireDate && !filters.orderId && !filters.date ? 'date' : null);
  let key = businessRule ? 'business:' + businessRule.id : config.strategy === 'model' ? null : mandatoryField;
  let reason = key ? 'rule' : 'model';
  let clarificationDecision;
  if (!key && modelStageEnabled && config.strategy === 'model') {
    const eligible = isOrder
      ? [!hasScope && 'scope', !filters.orderId && !filters.date && 'date'].filter(Boolean)
      : selectedIntent(last) ? [] : ['intent'];
    if (eligible.length) {
      clarificationDecision = await model('decision', { ...context, previousQuestion: last?.question, eligible });
      if (eligible.includes(clarificationDecision?.key)) key = clarificationDecision.key;
      // A vague answer must not silently escape a rule that already asked for an order field.
      if (!key && isOrder && last && eligible.includes(last.questionKey)) key = last.questionKey;
    }
  }
  let matches = [];
  if (!key && isOrder && hasScope) {
    matches = queryOrders(rows, filters);
    context.candidateCount = matches.length;
    if (!filters.orderId) onSearch({ input: filters, output: { count: matches.length } });
    if (after && matches.length > 1 && !filters.orderId) {
      if (config.strategy !== 'model') {
        key = 'order';
        reason = 'rule';
      } else if (last?.questionKey === 'order') {
        key = 'order';
      } else {
        const decision = await model('decision', { ...context, phase: 'during_execution', eligible: ['order'] });
        if (decision?.key === 'order') key = 'order';
      }
      if (key) phase = 'during_execution';
    }
  }
  const countNeedsDate = execution?.orderCount && orderCountNeedsDate(prompt)
    && ![prompt, ...exchanges.map(({ reply }) => reply.value)].some((value) => readDateRange(value, startedAt));
  if (!key && countNeedsDate) {
    key = 'date';
    reason = 'rule';
  }
  if (!key) {
    if (!isOrder) return { };
    const order = hasScope && matches.length === 1 ? matches[0] : null;
    return { order, matches: hasScope ? matches.length : 0, hasScope, filters };
  }
  const unresolvedReply = last?.questionKey === key && (key !== 'intent' || clarificationDecision?.ambiguousReply !== false);
  if (unresolvedReply && config.ambiguousReply === 'end_task') return { ambiguous: true };
  if (exchanges.length >= config.maxTurns) return { limit: true };

  const settings = businessRule ?? (key === 'intent' ? automaticIntent
    : countNeedsDate && key === 'date' ? { ...initialRules.date, questionSource: 'fixed', options: [] } : config.rules[key]);
  const field = businessRule?.name ?? labels[key];
  const allowed = isOrder ? catalogFor(key, rows, matches, filters) : [];
  const fixedOptions = optionsFor(key, settings.options, allowed, startedAt);
  const fallback = settings.optionsSource === 'fixed' ? fixedOptions : allowed;
  let options = settings.replyType === 'text' || settings.optionsSource === 'model' ? [] : fallback;
  let question = settings.question;
  if (settings.questionSource !== 'fixed' || (settings.optionsSource === 'model' && settings.replyType !== 'text')) {
    const draft = await model('draft', { ...context, phase, key, field, question, replyType: settings.replyType,
      options: (settings.optionsSource === 'model' ? allowed : options).slice(0, 100),
      generateOptions: settings.optionsSource === 'model', questionSource: settings.questionSource });
    if (settings.optionsSource === 'model' && settings.replyType !== 'text') {
      options = optionsFor(key, Array.isArray(draft?.options) ? draft.options : [], allowed, startedAt);
    }
    const repeatsPrompt = typeof draft?.question === 'string' && (normalized(draft.question).includes(normalized(prompt))
      || /(?:先)?问我(?:选|要|用|想)/.test(draft.question));
    const proposedQuestion = settings.questionSource !== 'fixed' && typeof draft?.question === 'string'
      && draft.question.trim() && draft.question.length <= 300 && !repeatsPrompt
      ? draft.question.trim() : question;
    if (key === 'intent') {
      options = proposedQuestion === question ? [] : options.filter(({ label }) => label.length <= 140).slice(0, 12);
      if (options.length < 2) options = [];
    }
    const generatedTogether = !isOrder && settings.questionSource === 'model' && settings.optionsSource === 'model';
    const check = proposedQuestion && options.length && !generatedTogether ? await model('validate', { key, field, expected: question,
      question: proposedQuestion, replyType: settings.replyType, options: options.slice(0, 100).map(({ label }) => label) })
      : { matches: true };
    if (proposedQuestion && check?.matches === true) question = proposedQuestion;
    else if (settings.replyType !== 'text') options = fallback;
  }
  if (settings.replyType !== 'text' && !options.length && isOrder && settings.optionsSource !== 'fixed') {
    options = allowed;
  }
  const allowFreeText = settings.replyType !== 'select';
  if (!options.length && !allowFreeText) throw new Error('当前澄清没有可用选项，请检查澄清配置。');
  question ||= options.length ? '你想选择哪一项？' : automaticIntent.question;
  return { clarification: { clarificationId: randomUUID(), questionKey: key, question,
    options: options.map((item) => ({ ...item, id: randomUUID() })), allowFreeText, reason, phase,
    ...(business && { matchSource: business.matchSource }),
    ...(isOrder && phase === 'during_execution' && { candidateCount: matches.length }) } };
}

export function orderResult(result) {
  if (result.order) return [orderLabel(result.order), result.order.status && '状态 ' + result.order.status].filter(Boolean).join('\n');
  if (!result.hasScope) return '请提供门店、下单日期或订单序号。';
  if (!result.matches) return result.filters?.store ? `订单表中没有找到「${result.filters.store}」符合条件的订单。` : '没有找到符合这些条件的订单。';
  return '共找到 ' + result.matches + ' 笔符合条件的订单，请提供具体订单序号。';
}
