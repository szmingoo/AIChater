const pages = ['kb', 'plugins', 'settings'];
const triggers = { kb: 'open-kb', plugins: 'open-plugins', settings: 'open-settings' };

export function openPage(view) {
  if (!pages.includes(view)) return;
  document.getElementById('chat-view').hidden = true;
  for (const id of pages) {
    document.getElementById(`page-${id}`).hidden = id !== view;
    document.getElementById(triggers[id]).classList.toggle('active', id === view);
  }
  document.dispatchEvent(new CustomEvent('page-change', { detail: { view } }));
}

export function showChat() {
  document.getElementById('chat-view').hidden = false;
  for (const id of pages) {
    document.getElementById(`page-${id}`).hidden = true;
    document.getElementById(triggers[id]).classList.remove('active');
  }
  document.dispatchEvent(new CustomEvent('page-change', { detail: { view: null } }));
}

export function initPage() {
  for (const button of document.querySelectorAll('[data-page-close]')) {
    button.addEventListener('click', showChat);
  }
}
