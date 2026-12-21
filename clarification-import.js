import { randomUUID } from 'node:crypto';
import readWorkbook from 'read-excel-file/node';
import { maxBusinessRules, normalizeBusinessRule } from './clarification.js';
import { parseCsvRows } from './kb-docs.js';
import { officeZip } from './chat-files.js';

export const maxRuleImportBytes = 2 * 1024 * 1024;

const columns = {
  name: '规则名称',
  question: '业务问句',
  keywords: '触发关键词',
  answerKeywords: '有效回复关键词',
  timing: '规则触发时机',
  matchMode: '命中方式',
  questionSource: '问题来源',
  replyType: '回复方式',
  optionsSource: '选项来源',
  options: '固定选项',
};

const choices = {
  timing: { '开始执行任务前': 'before', '执行中': 'after', '开始执行任务前或执行中': 'both' },
  matchMode: { '关键词匹配': 'keyword', '关键词优先，模型语义匹配兜底': 'semantic' },
  questionSource: { '业务固定问句': 'fixed', '模型润色问句': 'rewrite', '模型生成问句': 'model' },
  replyType: { '仅自由输入': 'text', '仅选择': 'select', '选择或自定义输入': 'both' },
  optionsSource: { '业务固定选项': 'fixed', '模型生成选项': 'model' },
};

function importError(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function readChoice(key, value, fallback) {
  if (!value) return fallback;
  const choicesForKey = choices[key];
  if (Object.hasOwn(choicesForKey, value)) return choicesForKey[value];
  if (Object.values(choicesForKey).includes(value)) return value;
  throw importError('「' + columns[key] + '」的值无效。');
}

const cellText = (value) => String(value ?? '').trim();
const keywordList = (value) => value.split(/[,，、;；\r\n]+/);

export function ruleImportTemplate() {
  const rows = [Object.values(columns), [
    '确认通知对象', '这份通知发给谁？', '写通知，起草公告', '全体员工，门店负责人',
    '开始执行任务前', '关键词匹配', '业务固定问句', '选择或自定义输入', '业务固定选项', '全体员工\n门店负责人',
  ]];
  return '\uFEFF' + rows.map((row) => row.map((value) => '"' + value.replaceAll('"', '""') + '"').join(',')).join('\r\n') + '\r\n';
}

export async function importBusinessRules(buffer, extension, defaults) {
  if (!buffer.length) throw importError('文件内容为空。');
  let rows;
  try {
    if (extension === 'xlsx') {
      officeZip(buffer);
      rows = (await readWorkbook(buffer))[0]?.data ?? [];
    } else {
      rows = parseCsvRows(buffer, { strict: true });
    }
  } catch {
    throw importError('无法读取规则文件，请检查文件格式和内容。');
  }

  const headerIndex = rows.findIndex((row) => row.some((value) => cellText(value)));
  if (headerIndex < 0) throw importError('文件中没有可读取的规则。');
  const headers = rows[headerIndex].map(cellText);
  const indexes = new Map();
  for (const [key, label] of Object.entries(columns)) {
    const index = headers.indexOf(label);
    if (index >= 0 && headers.lastIndexOf(label) !== index) throw importError('表头包含重复列「' + label + '」。');
    indexes.set(key, index);
  }
  const missing = ['name', 'question', 'keywords'].filter((key) => indexes.get(key) < 0);
  if (missing.length) throw importError('表头缺少必填列：' + missing.map((key) => columns[key]).join('、') + '。');

  const imported = [];
  for (let index = headerIndex + 1; index < rows.length; index++) {
    const row = rows[index];
    if (!row.some((value) => cellText(value))) continue;
    if (imported.length === maxBusinessRules) throw importError('每次最多导入 ' + maxBusinessRules + ' 条规则。');
    const cell = (key) => cellText(row[indexes.get(key)]);
    try {
      for (const key of ['name', 'question', 'keywords']) {
        if (!cell(key)) throw importError('请填写「' + columns[key] + '」。');
      }
      imported.push(normalizeBusinessRule({
        id: randomUUID(),
        name: cell('name'),
        question: cell('question'),
        keywords: keywordList(cell('keywords')),
        answerKeywords: keywordList(cell('answerKeywords')),
        timing: readChoice('timing', cell('timing'), defaults.timing),
        matchMode: readChoice('matchMode', cell('matchMode'), defaults.matchMode),
        questionSource: readChoice('questionSource', cell('questionSource'), 'fixed'),
        replyType: readChoice('replyType', cell('replyType'), 'text'),
        optionsSource: readChoice('optionsSource', cell('optionsSource'), 'fixed'),
        options: cell('options').split(/[;；\r\n]+/),
      }));
    } catch (error) {
      throw importError('第 ' + (index + 1) + ' 行：' + error.message);
    }
  }
  if (!imported.length) throw importError('请在表头下至少填写一条规则。');
  return imported;
}
