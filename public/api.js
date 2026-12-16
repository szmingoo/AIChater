export async function api(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('连接不到本地聊天服务。请运行 npm start 或 start.ps1 后重试。');
  }
  if (!response.ok) {
    if (response.status === 401) location.replace('/login');
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || `请求失败（HTTP ${response.status}）`);
  }
  return response;
}

export function post(path, body, method = 'POST') {
  return api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
