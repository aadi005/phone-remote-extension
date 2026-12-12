// Placeholder tabs so the shell is visible. T8 (media.js), T9 (scroll.js) and T10 (keyboard.js) each replace
// their placeholder: drop the matching registerPlaceholder line here and load their module from index.html.
import { registerTab } from './app.js';

const PLACEHOLDERS = [
];

for (const p of PLACEHOLDERS) {
  registerTab({
    id: p.id, label: p.label, icon: p.icon,
    mount(el) {
      const msg = document.createElement('p');
      msg.className = 'placeholder';
      msg.textContent = p.note;
      el.append(msg);
    },
  });
}
