import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const activeSpan = new AsyncLocalStorage();
export const maxTraceSpans = 200;

function startSpan(trace, parentSpanId, name, kind) {
  const span = { spanId: randomBytes(8).toString('hex'), parentSpanId, name, kind, startedAt: new Date().toISOString() };
  const start = performance.now();
  return {
    scope: { trace, spanId: span.spanId },
    finish(status) {
      try {
        trace.store.recordSpan(trace.id, { ...span, endedAt: new Date().toISOString(),
          durationMs: Math.round((performance.now() - start) * 100) / 100, status });
      } catch (error) {
        console.error('Could not save turn span:', error.code || error.name);
      }
    },
  };
}

export function startTurnSpan(store, id, resumed) {
  const root = startSpan({ store, id, count: 1 }, null, resumed ? '继续处理澄清回复' : '处理对话请求', 'agent');
  return {
    finish: root.finish,
    run: (name, kind, work) => activeSpan.run(root.scope, () => traceSpan(name, kind, work)),
  };
}

export async function traceSpan(name, kind, work) {
  const parent = activeSpan.getStore();
  if (!parent || parent.trace.count >= maxTraceSpans) return work();
  parent.trace.count++;
  const child = startSpan(parent.trace, parent.spanId, name, kind);
  let status = 'error';
  try {
    const result = await activeSpan.run(child.scope, work);
    status = 'completed';
    return result;
  } finally {
    child.finish(status);
  }
}
