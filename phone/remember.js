// "Remember this laptop" bar (T17), shown on top of the remote once connected. Built with DOM APIs only (strict CSP).
// ctl: {isRemembered():bool, label():string|null, remember():Promise<bool>, forget():void}
export function mountRememberBar(parent, ctl) {
  const bar = document.createElement('div');
  bar.className = 'rememberbar';
  const box = document.createElement('input');
  box.type = 'checkbox'; box.id = 'remember-box';
  const lab = document.createElement('label');
  lab.htmlFor = 'remember-box';
  const hint = document.createElement('span');
  hint.className = 'rememberhint';
  lab.append(box, hint);
  bar.append(lab);
  const sync = () => {
    box.checked = ctl.isRemembered();
    box.disabled = false;
    hint.textContent = box.checked ? ` Remembered: ${ctl.label() ?? 'this laptop'}. Untick to forget.` : ' Remember this laptop (reconnect without scanning)';
  };
  box.addEventListener('change', async () => {
    if (box.checked) {
      box.disabled = true;
      hint.textContent = ' Saving…';
      await ctl.remember();
    } else ctl.forget();
    sync();
  });
  sync();
  parent.prepend(bar);
  return { sync, el: bar };
}
