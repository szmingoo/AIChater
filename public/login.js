const form = document.getElementById('auth-form');
const password = document.getElementById('password');
const submit = document.getElementById('auth-submit');
const error = document.getElementById('auth-error');
const registering = new URLSearchParams(location.search).get('mode') === 'register';
const label = registering ? '注册' : '登录';

if (registering) {
  document.title = '注册 · AIChater';
  document.getElementById('auth-title').textContent = '创建账号';
  document.getElementById('auth-switch-label').textContent = '已有账号？';
  const link = document.getElementById('auth-switch-link');
  link.href = '/login';
  link.textContent = '登录';
  form.action = '/api/auth/register';
  password.autocomplete = 'new-password';
  password.minLength = 6;
  submit.textContent = label;
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  submit.textContent = `${label}中…`;
  error.hidden = true;
  try {
    const response = await fetch(form.action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: form.elements.username.value, password: password.value }),
    });
    if (response.ok) {
      location.replace('/');
      return;
    }
    const result = await response.json().catch(() => ({}));
    error.textContent = result.error || `${label}失败，请重试。`;
  } catch {
    error.textContent = '连接不到本地聊天服务，请重试。';
  }
  error.hidden = false;
  submit.textContent = label;
  submit.disabled = false;
});
