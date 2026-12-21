import assert from 'node:assert/strict';
import { test } from 'node:test';
import { importBusinessRules, ruleImportTemplate } from '../clarification-import.js';

const defaults = { timing: 'after', matchMode: 'semantic' };

test('模板可以直接导入，多个规则按顺序解析并应用默认值', async () => {
  const csv = ruleImportTemplate()
    + '\r\n第二条规则,请补充具体时间,发公告,,,,,仅自由输入,,\r\n';
  const [first, second] = await importBusinessRules(Buffer.from(csv), 'csv', defaults);
  assert.equal(first.name, '确认通知对象');
  assert.deepEqual(first.keywords, ['写通知', '起草公告']);
  assert.deepEqual(first.options, ['全体员工', '门店负责人']);
  assert.equal(first.timing, 'before');
  assert.equal(first.replyType, 'both');
  assert.equal(second.name, '第二条规则');
  assert.equal(second.timing, 'after');
  assert.equal(second.matchMode, 'semantic');
  assert.notEqual(first.id, second.id);
});

test('错误报告保留空白行的位置，整批拒绝无效规则', async () => {
  const csv = '业务问句,规则名称,触发关键词,回复方式,固定选项\r\n你要发给谁,通知,发通知,,\r\n\r\n你要怎么发,渠道,发通知,仅选择,\r\n';
  await assert.rejects(importBusinessRules(Buffer.from(csv), 'csv', defaults), /第 4 行.*固定选项/);
  await assert.rejects(importBusinessRules(Buffer.from('规则名称,业务问句\n测试,需要什么'), 'csv', defaults), /表头缺少.*触发关键词/);
});
