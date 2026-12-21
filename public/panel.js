const pages = ['kb', 'plugins', 'settings', 'clarification', 'clarification-rules'];
const triggers = { kb: 'open-kb', plugins: 'open-plugins', settings: 'open-settings', clarification: 'open-clarification',
  'clarification-rules': 'open-clarification-rules' };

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
