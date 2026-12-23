const labels = {
  accepted: '收到业务请求', resumed: '收到澄清回复，继续执行', status: '处理阶段', mode: '确定输出模式',
  skill: '选用 Skill', execution_step: '业务步骤', clarification_required: '发起澄清',
  sources: '返回检索来源', attachments: '处理附件', image: '返回图片', done: '请求完成', error: '请求失败',
};
const stages = {
  routing: '判断业务类型', writing: '生成回复', reasoning: '模型推理', retrieving: '检索业务资料',
  'reading-attachments': '读取附件', 'selecting-skill': '选择 Skill', 'drafting-skill': '生成 Skill 草稿',
  queued: '等待生图服务', generating: '生成图片', editing: '编辑图片', saving: '保存文件',
  before: '执行前', during: '执行中', auto: '自动', text: '文本', image: '文生图', edit: '图生图', skill: 'Skill',
};
const states = { running: '执行中', waiting_clarification: '等待澄清', deferred_clarification: '澄清已暂存',
  cancelled: '已取消', done: '已完成', error: '执行错误' };
const summary = document.getElementById('trace-summary');
const formatTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3 });
const spanStatuses = { completed: '完成', error: '错误', waiting: '等待澄清' };

function displaySpans(spans) {
  const children = Map.groupBy(spans, ({ parentSpanId }) => parentSpanId);
  const ids = new Set(spans.map(({ spanId }) => spanId));
  function list(nodes) {
    const branch = document.createElement('ol');
    branch.className = 'trace-span-list';
    for (const span of nodes) {
      const item = document.createElement('li');
      item.textContent = `${span.name} · ${spanStatuses[span.status] ?? span.status} · ${span.durationMs} ms`;
      const nested = children.get(span.spanId);
      if (nested?.length) item.append(list(nested));
      branch.append(item);
    }
    return branch;
  }
  const section = document.getElementById('trace-spans');
  section.append(list(spans.filter(({ parentSpanId }) => !ids.has(parentSpanId))));
  section.hidden = false;
}

try {
  const traceId = location.pathname.split('/').at(-1);
  const response = await fetch(`/api/traces/${encodeURIComponent(traceId)}`);
  if (response.status === 401) {
    location.replace(`/login?next=${encodeURIComponent(location.pathname)}`);
  } else if (!response.ok) {
    summary.textContent = response.status === 404 ? '找不到该业务轨迹，请确认使用了发起业务请求的账号。' : '读取业务轨迹失败，请刷新重试。';
  } else {
    const trace = await response.json();
    const status = states[trace.status] || trace.status;
    summary.textContent = [trace.title, status, !trace.events.length && '暂无执行事件'].filter(Boolean).join(' · ');
    document.getElementById('trace-id').textContent = trace.traceId;
    document.getElementById('trace-reference').hidden = false;
    if (trace.spans?.length) displaySpans(trace.spans);
    const events = document.getElementById('trace-events');
    for (const event of trace.events) {
      const item = document.createElement('li');
      const time = document.createElement('time');
      time.dateTime = event.recordedAt;
      time.textContent = formatTime.format(new Date(event.recordedAt));
      const content = document.createElement('p');
      content.textContent = [labels[event.event] || event.event, stages[event.detail] || event.detail].filter(Boolean).join(' · ');
      item.append(time, content);
      events.append(item);
    }
    events.hidden = !trace.events.length;
  }
} catch {
  summary.textContent = '读取业务轨迹失败，请刷新重试。';
}
