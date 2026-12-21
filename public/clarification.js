import { api, post } from './api.js';
import { openPage } from './panel.js';

const get = (id) => document.getElementById(id);
const settings = get('clarification-settings');
const rulesForm = get('clarification-rules-form');
const rulesActions = get('clarification-rules-actions');
const defaultBusinessRule = { timing: 'before', matchMode: 'keyword' };
const ruleTimings = [['before', '开始执行任务前'], ['after', '执行中'], ['both', '开始执行任务前或执行中']];
const ruleMatchModes = [['keyword', '关键词匹配'], ['semantic', '关键词优先，模型语义匹配兜底']];
const ruleReplyTypes = [['text', '仅自由输入'], ['select', '仅选择'], ['both', '选择或自定义输入']];
const ruleOptionSources = [['fixed', '业务固定选项'], ['model', '模型生成选项']];
let toastTimer;

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function select(options, value) {
  const node = element('select');
  for (const [key, label] of options) node.add(new Option(label, key));
  node.value = value;
  return node;
}

function field(name, control, className = '') {
  const label = element('label', className);
  label.append(element('span', '', name), control);
  return label;
}

function input(type, value) {
  const node = element('input');
  node.type = type;
  if (type === 'checkbox') node.checked = value;
  else node.value = value;
  return node;
}

function group(title) {
  const node = element('fieldset', 'settings-group clarification-group');
  node.setAttribute('aria-label', title);
  return node;
}

function status(node, text = '') {
  node.textContent = text;
  node.hidden = !text;
}

function showSavedToast() {
  const toast = get('clarification-toast');
  clearTimeout(toastTimer);
  toast.textContent = '澄清配置已保存。';
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 3000);
}

function ruleFields(section, rule) {
  const questionSource = select([['fixed', '业务固定问句'], ['rewrite', '模型润色问句'], ['model', '模型生成问句']], rule.questionSource);
  const question = input('text', rule.question);
  question.maxLength = 300;
  const reply = select(ruleReplyTypes, rule.replyType);
  const optionsSource = select(ruleOptionSources, rule.optionsSource === 'model' ? 'model' : 'fixed');
  const options = element('textarea');
  options.rows = 3;
  options.value = rule.options.join('\n');
  const questionLabel = field('业务问句', question, 'clarification-wide');
  const sourceLabel = field('选项来源', optionsSource);
  const optionsHint = element('small', '', '使用「仅选择」或「选择或自定义输入」时可配置。');
  sourceLabel.append(optionsHint);
  const optionsLabel = field('固定选项（每行一项）', options, 'clarification-wide');
  const sync = () => {
    question.required = questionSource.value !== 'model';
    questionLabel.firstElementChild.textContent = question.required ? '业务问句' : '业务问句（生成失败时使用，可选）';
    optionsSource.disabled = reply.value === 'text';
    optionsHint.hidden = !optionsSource.disabled;
    optionsLabel.hidden = optionsSource.disabled || optionsSource.value !== 'fixed';
    options.required = !optionsLabel.hidden;
  };
  for (const node of [reply, questionSource, optionsSource]) node.addEventListener('change', sync);
  sync();
  section.append(field('问题来源', questionSource), questionLabel, field('回复方式', reply), sourceLabel, optionsLabel);
  return () => ({ questionSource: questionSource.value, question: question.value, replyType: reply.value,
    optionsSource: optionsSource.value, options: options.value.split('\n') });
}

function connectRuleImport(button, appendRules) {
  const dialog = get('rule-import-dialog');
  const drop = get('rule-import-drop');
  const fileInput = get('rule-import-file');
  const confirm = get('rule-import-submit');
  const cancel = get('rule-import-cancel');
  const close = get('rule-import-close');
  const filename = get('rule-import-filename');
  const error = get('rule-import-error');
  let file;
  let importing = false;
  const sync = () => {
    drop.disabled = cancel.disabled = close.disabled = importing;
    confirm.disabled = importing || !file;
    confirm.textContent = importing ? '导入中…' : '导入';
  };
  const choose = (files) => {
    file = null;
    status(error);
    if (files.length !== 1) status(error, '每次请选择一个规则文件。');
    else if (!/\.(xlsx|csv)$/i.test(files[0].name)) status(error, '请选择 XLSX 或 CSV 文件。');
    else if (files[0].size > 2 * 1024 * 1024) status(error, '文件最大支持 2 MB。');
    else if (!files[0].size) status(error, '文件内容为空。');
    else file = files[0];
    status(filename, file?.name ?? '');
    sync();
  };
  button.onclick = () => {
    file = null;
    fileInput.value = '';
    drop.classList.remove('is-dragging');
    status(filename);
    status(error);
    sync();
    dialog.showModal();
  };
  close.onclick = cancel.onclick = () => dialog.close();
  dialog.oncancel = (event) => { if (importing) event.preventDefault(); };
  drop.onclick = () => fileInput.click();
  fileInput.onchange = () => {
    if (fileInput.files.length) choose(fileInput.files);
    fileInput.value = '';
  };
  drop.ondragover = (event) => {
    event.preventDefault();
    if (!importing && event.dataTransfer.types.includes('Files')) drop.classList.add('is-dragging');
  };
  drop.ondragleave = (event) => { if (!drop.contains(event.relatedTarget)) drop.classList.remove('is-dragging'); };
  drop.ondrop = (event) => {
    event.preventDefault();
    drop.classList.remove('is-dragging');
    if (!importing) choose(event.dataTransfer.files);
  };
  confirm.onclick = async () => {
    if (!file || importing) return;
    importing = true;
    status(error);
    sync();
    try {
      const params = new URLSearchParams({ name: file.name });
      const response = await api('/api/clarification/rules/import?' + params, { method: 'POST', body: file });
      appendRules((await response.json()).rules);
      dialog.close();
    } catch (failure) {
      status(error, failure.message);
    } finally {
      importing = false;
      sync();
    }
  };
}

const keywordList = (value) => value.split(/[,，]/).map((word) => word.trim()).filter(Boolean);

function ruleEditorFields(form, rule) {
  const name = input('text', rule.name);
  name.required = true;
  name.maxLength = 80;
  const keywords = input('text', rule.keywords?.join('，') ?? '');
  keywords.required = true;
  const content = element('div', 'clarification-business-fields');
  const readContent = ruleFields(content, rule);
  form.append(field('规则名称', name), field('触发关键词（用逗号分隔）', keywords), content);
  return () => {
    const words = keywordList(keywords.value);
    if (!words.length) throw new Error('请填写触发关键词。');
    return { id: rule.id, name: name.value.trim(), keywords: words, ...readContent() };
  };
}

function ruleConditionFields(form, rule) {
  const timing = select(ruleTimings, rule.timing);
  const matchMode = select(ruleMatchModes, rule.matchMode);
  const answers = input('text', rule.answerKeywords.join('，'));
  const answerField = field('有效回复关键词（可选）', answers, 'clarification-wide');
  answerField.append(element('small', '', '原始提问包含任一关键词时跳过追问。自由输入的回复包含任一关键词时，视为已答清楚。'));
  const conditions = element('div', 'clarification-business-fields');
  conditions.append(field('规则触发时机', timing), field('命中方式', matchMode),
    answerField);
  form.append(conditions);
  return () => ({ id: rule.id, timing: timing.value, matchMode: matchMode.value,
    answerKeywords: keywordList(answers.value) });
}

function showRuleRecord(title, action, renderFields, apply, danger = false) {
  const modal = get('rule-record-dialog');
  const form = get('rule-record-form');
  const fields = get('rule-record-fields');
  const error = get('rule-record-error');
  const submit = get('rule-record-submit');
  const cancel = get('rule-record-cancel');
  get('rule-record-title').textContent = title;
  submit.textContent = action;
  submit.className = danger ? 'danger-action confirm-delete' : 'primary-action';
  cancel.onclick = () => modal.close();
  modal.oncancel = (event) => { if (submit.disabled) event.preventDefault(); };
  status(error);
  fields.replaceChildren();
  const values = renderFields(fields);
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = cancel.disabled = true;
    status(error);
    try {
      await apply(values?.());
      modal.close();
    } catch (failure) {
      status(error, failure.message);
    } finally {
      submit.disabled = cancel.disabled = false;
    }
  };
  modal.showModal();
  if (danger) cancel.focus();
}

function renderRules({ businessRules = [] }) {
  const endpoint = '/api/clarification/rules';
  let rules = businessRules;
  let importedRules = [];
  let saving = false;
  const add = element('button', 'action');
  const addIcon = element('span', 'clarification-action-icon', '＋');
  addIcon.setAttribute('aria-hidden', 'true');
  add.append(addIcon, '新增规则');
  add.type = 'button';
  const importButton = element('button', 'action');
  const importIcon = element('span', 'clarification-action-icon', '⇧');
  importIcon.setAttribute('aria-hidden', 'true');
  importButton.append(importIcon, '导入');
  importButton.type = 'button';
  const saveImported = element('button', 'primary-action', '保存导入规则');
  saveImported.type = 'button';
  const result = element('p', 'field-hint clarification-import-status');
  result.setAttribute('role', 'status');
  result.hidden = true;
  const table = element('table', 'clarification-rule-table');
  table.setAttribute('aria-label', '澄清规则列表');
  const head = element('tr');
  for (const name of ['规则名称', '业务问句', '回复方式', '选项来源', '操作']) {
    const column = element('th', '', name);
    column.scope = 'col';
    head.append(column);
  }
  table.createTHead().append(head);
  const rows = table.createTBody();
  const tableWrap = element('div', 'clarification-rule-table-wrap');
  tableWrap.append(table);
  const empty = element('section', 'clarification-rule-empty');
  const emptyIcon = element('span', 'clarification-empty-icon');
  emptyIcon.setAttribute('aria-hidden', 'true');
  const emptyActions = element('div', 'clarification-rule-actions');
  empty.append(emptyIcon, element('h3', '', '暂无澄清规则'),
    element('p', 'field-hint', '新增或导入规则后，可在「澄清配置」中选择启用。'), emptyActions);
  function refresh() {
    const count = rules.length + importedRules.length;
    tableWrap.hidden = !count;
    empty.hidden = count > 0;
    const actions = count ? rulesActions : emptyActions;
    if (add.parentElement !== actions) {
      if (count) actions.append(importButton, add);
      else actions.append(add, importButton);
      add.className = count ? 'action' : 'primary-action';
    }
    add.disabled = importButton.disabled = saving || count >= 100;
    saveImported.hidden = !importedRules.length;
    saveImported.disabled = saving;
  }
  function renderRows() {
    rows.replaceChildren();
    for (const rule of [...rules, ...importedRules]) {
      const unsaved = importedRules.includes(rule);
      const row = element('tr');
      const name = element('th', '', rule.name);
      name.scope = 'row';
      if (unsaved) name.append(element('small', 'clarification-rule-draft', '待保存'));
      const buttons = element('div', 'clarification-row-actions');
      const edit = element('button', 'action', '编辑');
      const remove = element('button', 'action clarification-rule-delete', '删除');
      edit.type = remove.type = 'button';
      edit.onclick = () => { if (!saving) editRule(rule, unsaved); };
      remove.onclick = () => { if (!saving) deleteRule(rule, unsaved); };
      buttons.append(edit, remove);
      const actionCell = element('td');
      actionCell.append(buttons);
      const reply = ruleReplyTypes.find(([key]) => key === rule.replyType)?.[1] ?? '—';
      const source = rule.replyType === 'text' ? '—' : ruleOptionSources.find(([key]) => key === rule.optionsSource)?.[1] ?? '—';
      row.append(name, element('td', '', rule.question), element('td', '', reply), element('td', '', source), actionCell);
      rows.append(row);
    }
    refresh();
  }
  async function saveChanges(request) {
    saving = true;
    status(result);
    refresh();
    try {
      const data = await (await request()).json();
      rules = data.businessRules;
    } finally {
      saving = false;
      refresh();
    }
  }
  function editRule(rule, unsaved = false) {
    const newRule = !rule;
    const initial = rule ?? { id: crypto.randomUUID(), name: '',
      questionSource: 'fixed', question: '', replyType: 'text', optionsSource: 'fixed', options: [] };
    showRuleRecord(newRule ? '新增规则' : '编辑规则', '保存', (fields) => ruleEditorFields(fields, initial), async (values) => {
      if (unsaved) {
        importedRules = importedRules.map((item) => item.id === values.id ? { ...item, ...values } : item);
      } else {
        await saveChanges(() => newRule ? post(endpoint, { businessRules: [values] }) : post(endpoint + '/' + values.id, values, 'PATCH'));
        status(result, newRule ? '规则已新增，可在澄清配置中选择。' : '规则已更新。');
      }
      renderRows();
    });
  }
  function deleteRule(rule, unsaved) {
    showRuleRecord('删除规则', '删除', (fields) => {
      fields.append(element('p', '', '删除「' + rule.name + '」？'));
    }, async () => {
      if (unsaved) importedRules = importedRules.filter(({ id }) => id !== rule.id);
      else await saveChanges(() => api(endpoint + '/' + rule.id, { method: 'DELETE' }));
      status(result, '规则已删除。');
      renderRows();
    }, true);
  }
  add.onclick = () => editRule();
  connectRuleImport(importButton, (batch) => {
    if (rules.length + importedRules.length + batch.length > 100) throw new Error('导入后规则将超过 100 条，请先删除部分规则。');
    importedRules.push(...batch);
    status(result, '已导入 ' + batch.length + ' 条规则，请确认后保存。');
    renderRows();
  });
  saveImported.onclick = async () => {
    if (saving) return;
    try {
      await saveChanges(() => post(endpoint, { businessRules: importedRules }));
      importedRules = [];
      status(result, '导入规则已保存，可在澄清配置中选择。');
      renderRows();
    } catch (failure) {
      status(result, failure.message);
    }
  };
  rulesForm.onsubmit = (event) => event.preventDefault();
  rulesActions.replaceChildren(saveImported);
  rulesForm.replaceChildren(result, tableWrap, empty);
  renderRows();
}

function renderRuleSelection(config) {
  const section = group('澄清规则');
  const dropdown = element('details', 'clarification-rule-dropdown');
  const summary = element('summary', '', '请选择澄清规则');
  const list = element('div', 'clarification-rule-options');
  dropdown.append(summary, list);
  dropdown.addEventListener('focusout', (event) => {
    if (event.relatedTarget && !dropdown.contains(event.relatedTarget)) dropdown.open = false;
  });
  dropdown.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !dropdown.open) return;
    event.preventDefault();
    dropdown.open = false;
    summary.focus();
  });
  const names = element('ul', 'clarification-selected-names');
  names.setAttribute('aria-label', '已选择的澄清规则');
  section.append(element('strong', '', '澄清规则'), dropdown, names);
  let rules = config.businessRules ?? [];
  const drafts = new Map();
  const selected = new Set(config.selectedBusinessRuleIds ?? rules.map(({ id }) => id));
  const selectedRules = () => rules.filter(({ id }) => selected.has(id));
  const refresh = () => {
    const picked = selectedRules();
    names.replaceChildren(...picked.map((rule) => {
      const row = element('li');
      const button = element('button', 'clarification-selected-rule', rule.name);
      button.type = 'button';
      button.title = '配置触发条件';
      button.setAttribute('aria-label', rule.name + '，配置触发条件');
      button.onclick = () => {
        showRuleRecord(rule.name + ' · 触发条件', '确定',
          (fields) => ruleConditionFields(fields, drafts.get(rule.id) ?? rule),
          (conditions) => drafts.set(rule.id, conditions));
      };
      row.append(button);
      return row;
    }));
    names.hidden = !picked.length;
  };
  const renderOptions = () => {
    list.replaceChildren();
    if (!rules.length) list.append(element('p', 'field-hint', '暂无已保存的规则。'));
    for (const rule of rules) {
      const checkbox = input('checkbox', selected.has(rule.id));
      checkbox.value = rule.id;
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.add(rule.id);
        else selected.delete(rule.id);
        refresh();
      });
      const row = element('label', 'clarification-select-rule');
      row.title = rule.name;
      row.append(checkbox, element('span', '', rule.name));
      list.append(row);
    }
  };
  renderOptions();
  refresh();
  return {
    section,
    values: () => selectedRules().map(({ id }) => id),
    conditions: () => [...drafts.values()].filter(({ id }) => selected.has(id)),
    commit(savedRules, savedConditions) {
      rules = savedRules;
      for (const condition of savedConditions) {
        if (drafts.get(condition.id) === condition) drafts.delete(condition.id);
      }
      renderOptions();
      refresh();
    },
  };
}

function renderSettings({ config }) {
  const enabled = input('checkbox', config.enabled);
  const strategy = select([['rules', '业务规则'], ['model', '模型判断'], ['hybrid', '模型与业务规则结合']], config.strategy);
  const ambiguous = select([['ask_again', '继续追问'], ['end_task', '结束当前任务']], config.ambiguousReply ?? 'ask_again');
  ambiguous.id = 'clarification-ambiguous-reply';
  const maximum = input('number', config.maxTurns);
  maximum.min = 1;
  maximum.max = 10;
  maximum.required = true;
  const general = group('触发设置');
  const strategyHint = element('p', 'field-hint clarification-strategy-hint');
  general.append(field('判断方式', strategy), strategyHint);
  const defaults = group('新规则默认值');
  const { timing, matchMode } = config.businessRuleDefaults ?? defaultBusinessRule;
  const defaultTiming = select(ruleTimings, timing);
  const defaultMatch = select(ruleMatchModes, matchMode);
  const defaultFields = element('div', 'clarification-business-fields');
  defaultFields.append(field('默认触发时机', defaultTiming), field('默认命中方式', defaultMatch));
  defaults.append(defaultFields);
  const followUp = group('继续追问');
  followUp.append(field('回复仍含糊时', ambiguous), field('每轮最多澄清次数', maximum));
  const selection = renderRuleSelection(config);
  const syncMode = () => {
    selection.section.hidden = strategy.value === 'model';
    selection.section.disabled = selection.section.hidden;
    status(strategyHint, {
      model: '模型自行判断是否需要澄清，并生成问句和可选项。',
      hybrid: '命中所选规则时按规则澄清，未命中时直接由 AI 回答。',
    }[strategy.value]);
  };
  strategy.addEventListener('change', syncMode);
  syncMode();
  const error = element('p', 'notice dialog-notice');
  error.setAttribute('role', 'status');
  error.hidden = true;
  const save = element('button', 'primary-action', '保存澄清配置');
  const actions = element('div', 'settings-buttons clarification-save-actions');
  actions.append(field('启用澄清', enabled, 'clarification-enable'), save);
  settings.replaceChildren(general, defaults, selection.section, followUp, actions, error);
  settings.onsubmit = async (event) => {
    event.preventDefault();
    save.disabled = true;
    status(error);
    try {
      const update = { enabled: enabled.checked, strategy: strategy.value,
        maxTurns: Number(maximum.value), ambiguousReply: ambiguous.value,
        businessRuleDefaults: { timing: defaultTiming.value, matchMode: defaultMatch.value } };
      const conditions = selection.section.hidden ? [] : selection.conditions();
      if (!selection.section.hidden) {
        update.selectedBusinessRuleIds = selection.values();
        if (conditions.length) update.businessRuleConditions = conditions;
      }
      const response = await post('/api/clarification', update, 'PATCH');
      const { config: saved } = await response.json();
      selection.commit(saved.businessRules, conditions);
      showSavedToast();
    } catch (failure) {
      status(error, failure.message);
    } finally {
      save.disabled = false;
    }
  };
}

export function initClarification() {
  document.addEventListener('click', (event) => {
    const dropdown = settings.querySelector('.clarification-rule-dropdown[open]');
    if (dropdown && !dropdown.contains(event.target)) dropdown.open = false;
  });
  for (const [view, form, endpoint, render] of [
    ['clarification', settings, '/api/clarification', renderSettings],
    ['clarification-rules', rulesForm, '/api/clarification/rules', renderRules],
  ]) {
    get('open-' + view).onclick = async () => {
      openPage(view);
      if (form === rulesForm) rulesActions.replaceChildren();
      const loading = element('p', 'field-hint', '正在读取…');
      form.onsubmit = null;
      form.replaceChildren(loading);
      try {
        const data = await (await api(endpoint)).json();
        if (form.contains(loading)) render(data);
      } catch (error) {
        if (form.contains(loading)) form.replaceChildren(element('p', 'notice', error.message));
      }
    };
  }
}
