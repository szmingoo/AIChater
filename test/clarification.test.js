import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { advanceClarification, clarificationReply, countOrders, defaultClarificationConfig, isOrderCountQuery, normalizeBusinessRule, normalizeClarificationConfig, readDateRange,
  replaceBusinessRules, updateBusinessRuleConditions } from '../clarification.js';
import { orderSource, orderRows } from '../order-data.js';
import { openStore } from '../store.js';
import { accountEvaluationTokenHash, createAccountEvaluationToken } from '../auth.js';

const rows = orderRows([{ data: [
  ['订单信息表'],
  ['序号', '下单时间', '订单名称', '门店'],
  [1, '2026-06-01 12:30', '白衬衫', '浦东店'],
  [2, '2026-06-10 09:00', '蓝短袖', '浦东店'],
  [3, '2026-06-17 18:00', '皮包', '徐汇店'],
] }]);

function context(overrides = {}) {
  return { config: { ...defaultClarificationConfig(), ...overrides }, startedAt: '2026-06-20T03:00:00Z',
    pending: null, exchanges: [], process: [] };
}

const noModel = () => assert.fail('纯业务规则不需要调用模型');
const run = (state, prompt, model = noModel, orders = rows, onSearch, execution) => advanceClarification({
  state, prompt, model, rows: orders, history: [], onSearch, execution,
});

function reply(state, pending, answer) {
  state.exchanges.push({ ...pending, reply: clarificationReply(pending, { answer }) });
}

test('同一轮接受含糊回复、补充日期，再从实际订单中选择', async () => {
  const state = context({ requireDate: true });
  const prompt = '帮我查浦东店的订单';
  const first = (await run(state, prompt)).clarification;
  assert.equal(first.questionKey, 'date');
  assert.equal(first.allowFreeText, true);
  reply(state, first, { text: '就最近那几天' });
  const second = (await run(state, prompt)).clarification;
  assert.equal(second.questionKey, 'date');
  assert.notEqual(first.clarificationId, second.clarificationId);
  reply(state, second, { text: '6 月 1 日到 6 月 15 日' });
  const third = (await run(state, prompt)).clarification;
  assert.equal(third.questionKey, 'order');
  assert.deepEqual(third.options.map(({ value }) => value), ['1', '2']);
  assert.throws(() => clarificationReply(third, { answer: { text: '2' } }), /回复方式/);
  reply(state, third, { optionId: third.options[1].id });
  const result = await run(state, prompt);
  assert.equal(result.order.id, '2');
});

test('唯一序号直接完成，门店内只有一笔时无需选择', async () => {
  assert.equal((await run(context(), '查序号 3')).order.store, '徐汇店');
  assert.equal((await run(context(), '查徐汇店的订单')).order.id, '3');
  assert.deepEqual(readDateRange('2026-06-01 到 2026-06-15', '2026-06-20T03:00:00Z'),
    { from: '2026-06-01', to: '2026-06-15' });
});

test('执行前的日期选项取自当前门店的订单表', async () => {
  const state = context({ requireDate: true });
  state.config.rules.date.replyType = 'select';
  state.config.rules.date.optionsSource = 'business';
  const prompt = '查浦东店的订单';
  const { clarification } = await run(state, prompt);
  assert.equal(clarification.phase, 'before_execution');
  assert.deepEqual(clarification.options.map(({ value }) => value), ['2026-06-01', '2026-06-10']);
  reply(state, clarification, { optionId: clarification.options[1].id });
  assert.equal((await run(state, prompt)).order.id, '2');
});

test('选项加自定义入口支持自由输入并匹配实际序号', async () => {
  const state = context();
  state.config.rules.order.replyType = 'both';
  const prompt = '帮我查浦东店的订单';
  const { clarification } = await run(state, prompt);
  assert.throws(() => clarificationReply(clarification, { answer: { optionId: 'unknown' } }), /不属于/);
  reply(state, clarification, { text: '2' });
  assert.equal((await run(state, prompt)).order.id, '2');
});

test('问句与固定选项错配时恢复业务问句', async () => {
  const state = context({ strategy: 'hybrid' });
  state.config.rules.order.questionSource = 'rewrite';
  state.config.rules.order.optionsSource = 'fixed';
  state.config.rules.order.options = ['1', '2'];
  const { clarification } = await run(state, '帮我查浦东店的订单', (action) => {
    if (action === 'draft') return { question: '请选择两个门店。', options: [] };
    if (action === 'validate') return { matches: false };
    return assert.fail('命中规则时不需要模型判断');
  });
  assert.equal(clarification.reason, 'rule');
  assert.equal(clarification.question, state.config.rules.order.question);
  assert.deepEqual(clarification.options.map(({ value }) => value), ['1', '2']);
});

test('模型判断可生成问题和选项，轮内回答后继续普通对话', async () => {
  const state = context({ strategy: 'model' });
  state.config.rules.intent = { ...state.config.rules.intent, replyType: 'select', optionsSource: 'fixed', options: ['原固定选项'] };
  const model = (action, input) => {
    if (action === 'decision') return { key: input.replies.length ? '' : 'intent' };
    if (action === 'draft') {
      assert.equal(input.questionSource, 'model');
      return { question: '你要写邮件还是通知？', options: ['邮件', '通知'] };
    }
    return { matches: true };
  };
  const { clarification } = await run(state, '帮我写一下', model, []);
  assert.equal(clarification.reason, 'model');
  assert.equal(clarification.question, '你要写邮件还是通知？');
  assert.deepEqual(clarification.options.map(({ value }) => value), ['邮件', '通知']);
  assert.equal(clarification.allowFreeText, true);
  reply(state, clarification, { text: '写一封简短邮件，通知同事会议改到周三。' });
  assert.deepEqual(await run(state, '帮我写一下', noModel, []), {});
});

test('自动追问没有合适选项时保留自由输入，问句生成失败时也可以继续', async () => {
  const model = (action) => action === 'decision' ? { key: 'intent' } : { question: '需要我熟悉哪些背景？', options: [] };
  const { clarification } = await run(context({ strategy: 'model' }), '帮我准备一下', model, []);
  assert.equal(clarification.question, '需要我熟悉哪些背景？');
  assert.deepEqual(clarification.options, []);
  assert.equal(clarification.allowFreeText, true);

  const failure = (action) => action === 'decision' ? { key: 'intent' } : null;
  const fallback = (await run(context({ strategy: 'model' }), '帮我准备一下', failure, [])).clarification;
  assert.equal(fallback.question, '你希望我具体做什么？');
  assert.deepEqual(fallback.options, []);
  assert.equal(fallback.allowFreeText, true);
});

test('只允许配置内的触发阶段，达到上限可结束', async () => {
  assert.equal((await run(context({ timing: 'after' }), '查询订单')).clarification, undefined);
  assert.equal((await run(context({ timing: 'before' }), '查浦东店的订单')).matches, 2);
  const state = context({ maxTurns: 1 });
  const { clarification } = await run(state, '查一下订单');
  reply(state, clarification, { text: '就那几个' });
  assert.deepEqual(await run(state, '查一下订单'), { limit: true });
  assert.equal(normalizeClarificationConfig({ ...defaultClarificationConfig(), enabled: true }).documentId, '');
});

test('含糊回复按配置结束当前任务，补齐字段后仍可进入下一次澄清', async () => {
  const config = defaultClarificationConfig();
  delete config.ambiguousReply;
  assert.equal(normalizeClarificationConfig(config).ambiguousReply, 'ask_again');
  assert.throws(() => normalizeClarificationConfig({ ...config, ambiguousReply: 'unknown' }), /含糊回复/);
  assert.equal(normalizeClarificationConfig({ ...config, enabled: true, strategy: 'model', timing: 'after' }).documentId, '');

  const prompt = '查一下订单';
  const ambiguous = context({ ambiguousReply: 'end_task' });
  const first = (await run(ambiguous, prompt)).clarification;
  reply(ambiguous, first, { text: '还是那个' });
  assert.deepEqual(await run(ambiguous, prompt), { ambiguous: true });

  const clear = context({ ambiguousReply: 'end_task' });
  clear.config.rules.order.replyType = 'both';
  reply(clear, (await run(clear, prompt)).clarification, { text: '浦东店' });
  const next = (await run(clear, prompt)).clarification;
  assert.equal(next.questionKey, 'order');
  assert.equal(next.phase, 'during_execution');
  reply(clear, next, { text: '记不清序号' });
  assert.deepEqual(await run(clear, prompt), { ambiguous: true });
});

test('模型可以判断回复已解决前一个问题，但仍需要补充其他信息', async () => {
  const state = context({ strategy: 'model', ambiguousReply: 'end_task' });
  const prompt = '帮我写个通知';
  const decide = (_action, input) => ({
    key: 'intent', ambiguousReply: input.latestReply === '随便',
  });
  reply(state, (await run(state, prompt, decide, [])).clarification, { text: '活动延期通知' });
  const { clarification } = await run(state, prompt, decide, []);
  assert.equal(clarification.questionKey, 'intent');
  reply(state, clarification, { text: '随便' });
  assert.deepEqual(await run(state, prompt, decide, []), { ambiguous: true });
});

test('执行前先澄清缺失信息，执行中澄清前先查询真实候选', async () => {
  const searches = [];
  const onSearch = (step) => searches.push(step);
  const early = await run(context(), '查一下订单', noModel, rows, onSearch);
  assert.equal(early.clarification.phase, 'before_execution');
  assert.equal(searches.length, 0);

  const state = context({ timing: 'after' });
  const prompt = '查浦东店的订单';
  const result = await run(state, prompt, noModel, rows, onSearch);
  assert.deepEqual(searches, [{ input: { store: '浦东店' }, output: { count: 2 } }]);
  assert.equal(result.clarification.phase, 'during_execution');
  assert.equal(result.clarification.candidateCount, 2);
  reply(state, result.clarification, { optionId: result.clarification.options[1].id });
  assert.equal((await run(state, prompt, noModel, rows, onSearch)).order.id, '2');
  assert.equal(searches.length, 1);
});

test('指定不存在的门店时按门店查询并返回零笔', async () => {
  const searches = [];
  const result = await run(context(), '查不存在的门店的订单', noModel, rows, (step) => searches.push(step));
  assert.equal(result.clarification, undefined);
  assert.equal(result.matches, 0);
  assert.deepEqual(searches, [{ input: { store: '不存在的门店' }, output: { count: 0 } }]);
});

test('模型可以在实际查询后决定澄清，并在固定问句下生成有效选项', async () => {
  const state = context({ strategy: 'model', timing: 'after' });
  state.config.rules.order.optionsSource = 'model';
  const events = [];
  const model = (action, input) => {
    events.push(action);
    if (action === 'decision') {
      assert.equal(input.phase, 'during_execution');
      assert.equal(input.candidateCount, 2);
      return { key: 'order' };
    }
    if (action === 'draft') {
      assert.equal(input.questionSource, 'fixed');
      assert.deepEqual(input.options.map(({ value }) => value), ['1', '2']);
      return { question: '这个提议不应覆盖固定问句。', options: ['2', '3'] };
    }
    return { matches: true };
  };
  const { clarification } = await run(state, '查浦东店的订单', model, rows, () => events.push('search'));
  assert.deepEqual(events, ['search', 'decision', 'draft', 'validate']);
  assert.equal(clarification.question, state.config.rules.order.question);
  assert.deepEqual(clarification.options.map(({ value }) => value), ['2']);
});

const noticeRule = {
  id: '6830cc76-f2ee-4505-bfd9-24a4bca246c2', timing: 'before', name: '确认通知对象',
  keywords: ['写通知', '起草公告'], answerKeywords: ['全体员工', '门店负责人'],
  questionSource: 'fixed', question: '这份通知发给谁？', replyType: 'both', optionsSource: 'fixed',
  options: ['全体员工', '门店负责人'],
};

test('单纯问候和致谢跳过澄清，带问候的具体请求仍可触发规则', async () => {
  const businessRules = [{ ...noticeRule, keywords: ['写通知'], matchMode: 'semantic' }];
  for (const strategy of ['model', 'hybrid', 'rules']) {
    for (const greeting of ['你好', '您好！', '你好 👋', 'Hello!', '谢谢你。']) {
      const state = context({ enabled: true, strategy, businessRules });
      assert.deepEqual(await run(state, greeting, noModel, []), {});
      assert.deepEqual(await run(state, greeting, noModel, [], undefined, { sourceCount: 0 }), {});
    }
  }
  const state = context({ enabled: true, strategy: 'hybrid', businessRules });
  const { clarification } = await run(state, '你好，请帮我写通知', noModel, []);
  assert.equal(clarification.question, noticeRule.question);
});

test('模型生成问句时可省略业务问句，失败时根据可用选项显示通用问句', async () => {
  const settings = { ...noticeRule, questionSource: 'model', question: '  ' };
  const rule = normalizeBusinessRule(settings);
  assert.equal(rule.question, '');
  for (const questionSource of ['fixed', 'rewrite']) {
    assert.throws(() => normalizeBusinessRule({ ...settings, questionSource }), /业务问句/);
  }
  const prompt = '帮我写通知';
  const model = (action, input) => {
    if (action === 'validate') return { matches: true };
    assert.equal(action, 'draft');
    assert.equal(input.question, '');
    return { question: '这则公告发给谁？' };
  };
  const configured = context({ businessRules: [rule] });
  const { clarification } = await run(configured, prompt, model, []);
  assert.equal(clarification.question, '这则公告发给谁？');
  const unavailable = (action) => { assert.equal(action, 'draft'); return null; };
  const fixedOptions = (await run(context({ businessRules: [rule] }), prompt, unavailable, [])).clarification;
  assert.equal(fixedOptions.question, '你想选择哪一项？');
  assert.deepEqual(fixedOptions.options.map(({ label }) => label), noticeRule.options);
  const freeText = (await run(context({ businessRules: [{ ...rule, replyType: 'text' }] }), prompt, unavailable, [])).clarification;
  assert.equal(freeText.question, '你希望我具体做什么？');
  assert.deepEqual(freeText.options, []);
});

test('保存规则时保留原有选择，新规则待选择，移除规则时同步清理选择', () => {
  const current = { ...defaultClarificationConfig(), enabled: true, businessRules: [noticeRule] };
  const extraRule = { ...noticeRule, id: '54def95a-8402-4c2e-b55d-bf3f0dea0d8d', name: '确认公告日期' };
  const updated = replaceBusinessRules(current, { businessRules: [noticeRule, extraRule] });
  assert.equal(updated.enabled, true);
  assert.deepEqual(updated.selectedBusinessRuleIds, [noticeRule.id]);
  assert.deepEqual(replaceBusinessRules(updated, { businessRules: [extraRule] }).selectedBusinessRuleIds, []);
  const deselected = normalizeClarificationConfig({ ...updated, selectedBusinessRuleIds: [] });
  assert.deepEqual(replaceBusinessRules(deselected, { businessRules: updated.businessRules }).selectedBusinessRuleIds, []);
  assert.throws(() => normalizeClarificationConfig({ ...updated, selectedBusinessRuleIds: ['missing'] }), /所选澄清规则/);
});

test('聊天匹配所选规则最新的触发关键词，保存澄清配置时保留关键词', async () => {
  const current = { ...defaultClarificationConfig(), enabled: true, businessRules: [noticeRule] };
  const draft = { ...noticeRule, id: '54def95a-8402-4c2e-b55d-bf3f0dea0d8d', name: '确认公告日期',
    question: '哪天发？', matchMode: 'semantic', keywords: [], answerKeywords: [] };
  const added = replaceBusinessRules(current, { businessRules: [noticeRule, draft] });
  assert.deepEqual(added.selectedBusinessRuleIds, [noticeRule.id]);
  const selectedBusinessRuleIds = [draft.id];
  assert.throws(() => normalizeClarificationConfig({ ...added, selectedBusinessRuleIds }), /确认公告日期.*触发关键词/);
  assert.deepEqual(await run(context({ ...added, selectedBusinessRuleIds }), '拟一份公告', noModel, []), {});
  assert.throws(() => normalizeBusinessRule(draft, { requireKeywords: true }), /触发关键词/);
  const rule = normalizeBusinessRule({ ...draft, matchMode: 'keyword', keywords: ['拟一份公告'] }, { requireKeywords: true });
  const conditions = { id: draft.id, timing: 'both', matchMode: 'keyword', keywords: ['过期词'],
    answerKeywords: ['周五'], question: '这次更新只接受时机、命中方式和回复关键词。' };
  const businessRules = updateBusinessRuleConditions([noticeRule, rule], [conditions]);
  const config = normalizeClarificationConfig({ ...added, businessRules, selectedBusinessRuleIds });
  assert.equal(config.businessRules[0].question, noticeRule.question);
  assert.equal(config.businessRules[1].question, draft.question);
  assert.equal(config.businessRules[1].timing, 'both');
  assert.deepEqual(config.businessRules[1].keywords, ['拟一份公告']);
  assert.deepEqual(config.businessRules[1].answerKeywords, ['周五']);
  assert.equal((await run(context(config), '拟一份公告', noModel, [])).clarification.question, draft.question);
  assert.deepEqual(await run(context(config), '拟一份公告，周五发', noModel, []), {});
  const editedRule = normalizeBusinessRule({ ...config.businessRules[1], keywords: ['安排发布'] }, { requireKeywords: true });
  const edited = replaceBusinessRules(config, { businessRules: [config.businessRules[0], editedRule] });
  assert.deepEqual(edited.selectedBusinessRuleIds, selectedBusinessRuleIds);
  assert.deepEqual(await run(context(edited), '拟一份公告', noModel, []), {});
  assert.equal((await run(context(edited), '请安排发布', noModel, [])).clarification.question, draft.question);
  assert.throws(() => updateBusinessRuleConditions(added.businessRules, [{ ...conditions, id: 'missing' }]), /所选澄清规则/);
});

test('只匹配配置中选中的规则，并保持管理列表顺序', async () => {
  const extraRule = { ...noticeRule, id: '54def95a-8402-4c2e-b55d-bf3f0dea0d8d', question: '哪天发？' };
  const rules = [noticeRule, extraRule];
  const prompt = '帮我写通知';
  assert.deepEqual(await run(context({ businessRules: rules, selectedBusinessRuleIds: [] }), prompt, noModel, []), {});
  const { clarification } = await run(context({ businessRules: rules, selectedBusinessRuleIds: [extraRule.id] }), prompt, noModel, []);
  assert.equal(clarification.question, extraRule.question);
  const both = await run(context({ businessRules: rules, selectedBusinessRuleIds: [extraRule.id, noticeRule.id] }), prompt, noModel, []);
  assert.equal(both.clarification.question, noticeRule.question);
});

test('混合模式未命中业务规则时直接进入普通聊天', async () => {
  const state = context({ strategy: 'hybrid', businessRules: [noticeRule] });
  assert.deepEqual(await run(state, '今天天气怎么样', noModel, []), {});
  assert.deepEqual(await run(state, '今天天气怎么样', noModel, [], undefined, { sourceCount: 0 }), {});
  const semantic = context({ strategy: 'hybrid', businessRules: [{ ...noticeRule, matchMode: 'semantic' }] });
  assert.deepEqual(await run(semantic, '今天天气怎么样', (action) => {
    assert.equal(action, 'match');
    return { key: '' };
  }, []), {});
});

test('同关键词的规则复用已回答的时间范围，仍可追问其他信息', async () => {
  const prompt = '最近下单数量';
  const period = { ...noticeRule, keywords: [prompt], answerKeywords: [], question: '多久的？', options: ['一周', '一个月'] };
  const rest = [
    { ...period, id: '54def95a-8402-4c2e-b55d-bf3f0dea0d8d', question: '最近是指多久以内的订单？', optionsSource: 'model' },
    { ...period, id: '54def95a-8402-4c2e-b55d-bf3f0dea0d8e', question: '一周内？', questionSource: 'model', optionsSource: 'model' },
  ];
  const state = context({ strategy: 'hybrid', maxTurns: 6, businessRules: [period, ...rest] });
  const first = (await run(state, prompt, noModel, [])).clarification;
  assert.equal(first.question, '多久的？');
  reply(state, first, { text: '随便' });
  const retry = (await run(state, prompt, noModel, [])).clarification;
  assert.equal(retry.question, first.question);
  reply(state, retry, { optionId: retry.options[1].id });
  assert.deepEqual(await run(state, prompt, noModel, []), {});

  const storeRule = { ...period, id: '54def95a-8402-4c2e-b55d-bf3f0dea0d8f',
    question: '请问要统计哪个门店？', options: ['浦东店', '徐汇店'] };
  state.config.businessRules.push(storeRule);
  assert.equal((await run(state, prompt, noModel, [])).clarification.question, storeRule.question);
});

test('最近下单数量使用已选的时间范围统计订单表', async () => {
  const prompt = '最近下单数量';
  const state = context({ strategy: 'hybrid', businessRules: [{ ...noticeRule, keywords: [prompt], answerKeywords: [],
    question: '最近是指多久以内的订单？', options: ['2个月内的', '1周内的', '半年内的'] }] });
  assert.equal(isOrderCountQuery(prompt), true);
  assert.equal(isOrderCountQuery('订单多少钱？'), false);
  const first = (await run(state, prompt, noModel, [])).clarification;
  reply(state, first, { optionId: first.options[2].id });
  assert.deepEqual(await run(state, prompt, noModel, [], undefined, { orderCount: true }), {});
  assert.deepEqual(countOrders(rows, prompt, state), {
    filters: { date: { from: '2025-12-20', to: '2026-06-20' } }, count: 3,
  });
  assert.deepEqual(readDateRange('1周内的', state.startedAt), { from: '2026-06-14', to: '2026-06-20' });
  assert.deepEqual(readDateRange('2个月内的', state.startedAt), { from: '2026-04-20', to: '2026-06-20' });
  assert.deepEqual(readDateRange('最近一个月', '2026-03-31T03:00:00Z'), { from: '2026-02-28', to: '2026-03-31' });
  assert.equal(countOrders(rows, '浦东店最近7天下单数量', context()).count, 0);
  const unknownRange = await run(context(), prompt, noModel, [], undefined, { orderCount: true });
  assert.equal(unknownRange.clarification.questionKey, 'date');
});

test('未挂载知识库时选用订单表，多份表需要明确指定', () => {
  const bases = [{ id: 'orders', name: '订单信息', status: 'ready' }, { id: 'misc', name: '话术', status: 'ready' }];
  const doc = { id: 'main', name: '订单信息表.xlsx', status: 'ready', kind: 'xlsx' };
  const documents = { orders: [doc], misc: [{ ...doc, id: 'notes', name: '话术.xlsx' }] };
  const store = { knowledgeBases: (user) => user === 'owner' ? bases : [], kbDocuments: (id) => documents[id] };
  assert.equal(orderSource(store, 'owner', null, [], '最近下单数量').docId, doc.id);
  assert.equal(orderSource(store, 'owner', null, [], '查 2026-10-02 的订单').docId, doc.id);
  assert.throws(() => orderSource(store, 'another', null, [], '查 2026-10-02 的订单'), /没有可用/);
  documents.orders.push({ ...doc, id: 'archived', name: '历史订单表.xlsx' });
  assert.throws(() => orderSource(store, 'owner', null, [], '最近下单数量'), /多份订单表/);
  assert.equal(orderSource(store, 'owner', null, [], '统计历史订单表的订单数量').docId, 'archived');
});

test('新规则默认值可以独立保存，已有规则保留自己的时机和命中方式', () => {
  const legacy = defaultClarificationConfig();
  delete legacy.businessRuleDefaults;
  assert.deepEqual(normalizeClarificationConfig(legacy).businessRuleDefaults, { timing: 'before', matchMode: 'keyword' });
  const config = normalizeClarificationConfig({ ...legacy, businessRuleDefaults: { timing: 'both', matchMode: 'semantic' },
    businessRules: [noticeRule] });
  assert.deepEqual(config.businessRuleDefaults, { timing: 'both', matchMode: 'semantic' });
  assert.equal(config.businessRules[0].timing, 'before');
  assert.equal(config.businessRules[0].matchMode, 'keyword');
  assert.throws(() => normalizeClarificationConfig({ ...legacy,
    businessRuleDefaults: { timing: 'unknown', matchMode: 'keyword' } }), /默认值/);
});

test('未绑定知识库时命中通用关键词规则，初始问题有答案时跳过', async () => {
  const config = normalizeClarificationConfig({ ...defaultClarificationConfig(), enabled: true,
    businessRules: [noticeRule] });
  const prompt = '帮我写通知，周五暂停营业';
  const state = context(config);
  assert.deepEqual(await run(state, '讲个故事', noModel, []), {});
  assert.deepEqual(await run(state, '帮我给门店负责人写通知', noModel, []), {});
  const { clarification } = await run(state, prompt, noModel, []);
  assert.equal(clarification.phase, 'before_execution');
  assert.equal(clarification.question, noticeRule.question);
  assert.equal(clarification.reason, 'rule');
  assert.equal(clarification.matchSource, 'keyword');
  assert.deepEqual(clarification.options.map(({ label }) => label), noticeRule.options);
  reply(state, clarification, { text: '还没想好' });
  const again = (await run(state, prompt, noModel, [])).clarification;
  assert.equal(again.questionKey, clarification.questionKey);
  reply(state, again, { text: '发给门店负责人' });
  assert.deepEqual(await run(state, prompt, noModel, []), {});
});

test('语义匹配在无关键词命中时只使用已开启规则，选中后保持同一条规则', async () => {
  const state = context({ businessRules: [{ ...noticeRule, matchMode: 'semantic' }] });
  const prompt = '周五暂停营业，拟一份对外告知';
  let calls = 0;
  function model(action, input) {
    assert.equal(action, 'match');
    assert.equal(input.prompt, prompt);
    assert.deepEqual(input.eligible, ['1']);
    assert.equal(input.scenarios[0].name, noticeRule.name);
    calls++;
    return { key: '1' };
  }
  const { clarification } = await run(state, prompt, model, []);
  assert.equal(clarification.matchSource, 'semantic');
  reply(state, clarification, { text: '没想好' });
  const again = (await run(state, prompt, model, [])).clarification;
  assert.equal(again.questionKey, clarification.questionKey);
  assert.equal(again.matchSource, 'semantic');
  reply(state, again, { optionId: again.options[0].id });
  assert.deepEqual(await run(state, prompt, model, []), {});
  assert.equal(calls, 1);
  assert.deepEqual(await run(context({ businessRules: [noticeRule] }), prompt, noModel, []), {});
  assert.equal((await run(context({ businessRules: [{ ...noticeRule, matchMode: 'semantic' }] }),
    '起草公告', noModel, [])).clarification.matchSource, 'keyword');
});

test('通用规则可以在任务准备后触发，在同一轮选择后继续', async () => {
  const prompt = '帮我起草公告';
  const state = context({ timing: 'both', businessRules: [{ ...noticeRule, timing: 'after' }] });
  assert.deepEqual(await run(state, prompt, noModel, []), {});
  const execution = { skill: null, sourceCount: 0 };
  const { clarification } = await run(state, prompt, noModel, [], undefined, execution);
  assert.equal(clarification.phase, 'during_execution');
  assert.equal(clarification.candidateCount, undefined);
  reply(state, clarification, { optionId: clarification.options[0].id });
  assert.deepEqual(await run(state, prompt, noModel, []), {});
  assert.deepEqual(await run(state, prompt, noModel, [], undefined, execution), {});
});

test('同一条规则可在两个阶段判断，得到有效回复后只问一次', async () => {
  const config = normalizeClarificationConfig({ ...defaultClarificationConfig(), timing: 'after',
    businessRules: [{ ...noticeRule, timing: 'both' }] });
  const prompt = '帮我写通知';
  const state = context(config);
  const first = (await run(state, prompt, noModel, [])).clarification;
  assert.equal(first.phase, 'before_execution');
  reply(state, first, { optionId: first.options[0].id });
  assert.deepEqual(await run(state, prompt, noModel, [], undefined, { sourceCount: 0 }), {});

  const semantic = context({ timing: 'before',
    businessRules: [{ ...noticeRule, timing: 'both', matchMode: 'semantic' }] });
  const vague = '周五暂停营业，需要对外告知';
  const model = (_action, input) => ({ key: input.execution?.sourceCount ? '1' : '' });
  assert.deepEqual(await run(semantic, vague, model, []), {});
  const { clarification } = await run(semantic, vague, model, [], undefined, { sourceCount: 1 });
  assert.equal(clarification.phase, 'during_execution');
  reply(semantic, clarification, { optionId: clarification.options[0].id });
  assert.deepEqual(await run(semantic, vague, noModel, []), {});
  assert.deepEqual(await run(semantic, vague, noModel, [], undefined, { sourceCount: 1 }), {});
});

test('账号凭证按用户绑定，澄清状态跨重启保留且只能领取一次', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'aichater-clarification-test-'));
  let store = openStore(path);
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }); });
  const user = store.createUser('qa', 'qa', 'hash');
  const chat = store.create('测试', user.id);
  const { token, hash } = createAccountEvaluationToken();
  store.saveAccountEvaluationToken(user.id, hash);
  assert.equal(store.accountEvaluationUser(accountEvaluationTokenHash({ headers: { authorization: 'Bearer ' + token } })).id, user.id);
  const turn = store.begin(chat.id, '查订单', 'text');
  const initial = { pending: { clarificationId: 'request-1' }, exchanges: [], process: [], internal: 'private' };
  assert.equal(store.recordClarification(turn.id, initial, true).status, 'waiting_clarification');
  assert.equal(store.begin(chat.id, '并行请求', 'text'), null);
  store.close();
  store = openStore(path);
  store.recoverInterruptedTurns();
  const waiting = store.waitingClarification(chat.id);
  assert.equal(waiting.turn.clarification.clarificationId, 'request-1');
  assert.equal(waiting.turn.internal, undefined);
  assert.equal(store.claimClarification(chat.id, turn.id, 'wrong-id', {}), null);
  const resumed = store.claimClarification(chat.id, turn.id, 'request-1', { ...initial, pending: null });
  assert.equal(resumed.id, turn.id);
  assert.equal(store.claimClarification(chat.id, turn.id, 'request-1', {}), null);
  store.removeAccountEvaluationToken(user.id);
  assert.equal(store.accountEvaluationUser(hash), null);
});

test('暂存澄清后可以继续聊天，恢复时保留原问题且不会打断其他轮次', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'aichater-deferred-clarification-'));
  let store = openStore(path);
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }); });
  const user = store.createUser('qa', 'qa', 'hash');
  const chat = store.create('测试', user.id);
  const first = store.begin(chat.id, '原任务', 'text');
  const state = { pending: { clarificationId: 'first', question: '原澄清问句' }, exchanges: [], process: [] };
  store.recordClarification(first.id, state, true);
  const defer = () => store.claimClarification(chat.id, first.id, 'first', state, 'deferred_clarification');
  const resume = () => store.claimClarification(chat.id, first.id, 'first', state, 'waiting_clarification');
  assert.equal(defer().status, 'deferred_clarification');
  assert.equal(defer(), null);
  assert.equal(store.waitingClarification(chat.id), undefined);
  store.close();
  store = openStore(path);
  store.recoverInterruptedTurns();
  assert.deepEqual(store.waitingClarification(chat.id, 'first').turn.clarification, state.pending);

  const other = store.begin(chat.id, '另一个问题', 'text');
  assert.ok(other);
  assert.equal(resume(), null);
  store.recordClarification(other.id, { ...state, pending: { clarificationId: 'second' } }, true);
  assert.equal(resume(), null);
  assert.equal(store.claimClarification(chat.id, other.id, 'second', { ...state, pending: null }, 'cancelled').status, 'cancelled');
  assert.equal(resume().status, 'waiting_clarification');
  assert.equal(resume(), null);
  assert.deepEqual(store.waitingClarification(chat.id).turn.clarification, state.pending);
  assert.equal(store.claimClarification(chat.id, first.id, 'first', { ...state, pending: null }).status, 'running');
});
