import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openStore } from '../store.js';
import { startTurnSpan, traceSpan } from '../tracing.js';

test('保存澄清前后各阶段的调用层级和失败状态', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'aichater-spans-'));
  const store = openStore(directory);
  try {
    const user = store.createUser('trace', 'trace', 'fixture');
    const chat = store.create('测试轨迹', user.id);
    const turn = store.begin(chat.id, '查订单', 'text');
    const initial = startTurnSpan(store, turn.id, false);
    await initial.run('澄清', 'chain', async () => true);
    initial.finish('waiting');

    const resumed = startTurnSpan(store, turn.id, true);
    await assert.rejects(resumed.run('订单统计', 'tool', () => traceSpan('查询存储', 'storage', async () => {
      await Promise.resolve();
      throw new Error('storage unavailable');
    })), /storage unavailable/);
    resumed.finish('error');

    const trace = store.turnTrace(turn.id, user.id);
    const spans = new Map(trace.spans.map(span => [span.name, span]));
    assert.equal(spans.size, 5);
    assert.equal(spans.get('处理对话请求').status, 'waiting');
    assert.equal(spans.get('澄清').parentSpanId, spans.get('处理对话请求').spanId);
    assert.equal(spans.get('订单统计').parentSpanId, spans.get('继续处理澄清回复').spanId);
    assert.equal(spans.get('查询存储').parentSpanId, spans.get('订单统计').spanId);
    assert.equal(spans.get('查询存储').status, 'error');
    assert.ok(trace.spans.every(span => span.endedAt && span.durationMs >= 0));
    assert.equal(store.turnTrace(turn.id, 'another-user'), null);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
