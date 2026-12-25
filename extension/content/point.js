// Point agent page tools (docs/AGENT.md §5): collect clickable items, own the selection + highlight ring, move, click, type.
// Classic script, plugs into core.js. Top frame only, and it does nothing until a point.* command arrives.
(() => {
  'use strict';
  const g = globalThis;
  const PR = g.PR;
  if (!PR || PR.point || !PR.isTop) return;

  const ROLES = ['button', 'link', 'tab', 'menuitem', 'option', 'checkbox', 'radio', 'switch', 'searchbox', 'combobox', 'textbox'];
  const NATIVE = 'a[href],button,input,select,textarea,summary,[contenteditable]:not([contenteditable="false"]),'
    + ROLES.map((r) => `[role="${r}"]`).join(',');
  const WEAK = '[onclick],[tabindex]:not([tabindex^="-"])'; // may be a whole container: never hides real controls inside it
  const ENTRY = 'input:not([type=submit]):not([type=button]):not([type=reset]):not([type=image]),textarea,select,'
    + '[contenteditable]:not([contenteditable="false"])'; // holds a value
  const FIELD = `${ENTRY},[role="textbox"],[role="searchbox"],[role="combobox"]`;
  const SUBMIT = 'button[type=submit],input[type=submit],input[type=image],button:not([type])';
  const CARD = 'li,article,[data-component-type],[data-asin],ytd-rich-item-renderer,ytd-video-renderer';
  const HEADING = 'h1,h2,h3,h4,h5,h6,[role="heading"]';
  const titled = (n) => !!n && /title|heading/i.test(`${n.id} ${attr(n, 'class')}`);
  const RISKY = /\b(buy|pay|purchase|place (your )?order|checkout|check out|delete|remove|submit|send|transfer|donate|post|publish|reply|comment|subscribe)\b/i;
  const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  const MAX = 400;
  const ids = new WeakMap(); // element -> 'c12'
  const refs = new Map(); // 'c12' -> WeakRef
  let lastId = 0, selected = null; // selected: id
  const tag = (el) => String(el.tagName).toLowerCase();
  const attr = (el, n) => el.getAttribute(n) || '';
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const parentOf = (el) => el.parentElement || el.getRootNode?.().host || null;
  const up = (el, test) => { for (let n = el; n; n = parentOf(n)) if (test(n)) return n; return null; };
  const isPassword = (el) => String(el.type).toLowerCase() === 'password' || /password/i.test(attr(el, 'autocomplete'));
  function idOf(el) {
    let id = ids.get(el);
    if (!id) { id = `c${++lastId}`; ids.set(el, id); refs.set(id, new WeakRef(el)); }
    return id;
  }
  const byId = (id) => { const el = refs.get(id)?.deref(); return el && el.isConnected ? el : null; };
  const labelledBy = (el) => attr(el, 'aria-labelledby').split(/\s+/).map((i) => i && el.getRootNode().getElementById?.(i))
    .filter((n) => n && !n.matches(FIELD)).map((n) => n.textContent).join(' ');
  // Accessible name. Never a field's value or typed content (innerText of textarea/contenteditable is the value).
  function label(el) {
    const caption = tag(el) === 'input' && /^(submit|button|reset)$/i.test(el.type); // value of a button input is its caption
    const tries = [attr(el, 'aria-label'), labelledBy(el), el.matches(FIELD) ? '' : el.innerText, caption ? el.value || el.type : '',
      attr(el, 'title'), attr(el, 'alt') || el.querySelector?.('img[alt]')?.getAttribute('alt'), attr(el, 'placeholder'), attr(el, 'name')];
    return tries.map(clean).find(Boolean) || '';
  }
  // Needs a human confirm: ANY name source reads risky (aria-label must not hide "Place order"), or it submits a password form.
  function isRisky(el) {
    const names = [attr(el, 'aria-label'), labelledBy(el), attr(el, 'title'), attr(el, 'alt') || el.querySelector?.('img[alt]')?.getAttribute('alt'),
      ...(el.matches(ENTRY) ? [] : [label(el), el.innerText, el.value])]; // never read what a field holds
    return RISKY.test(names.filter(Boolean).join(' | ').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' '))
      || (el.matches(SUBMIT) && !!(el.form || el.closest?.('form'))?.querySelector('input[type=password]'));
  }
  function role(el) {
    const r = attr(el, 'role').trim().split(/\s+/)[0]; // page text: only a known role may pass through
    if (ROLES.includes(r)) return r;
    const t = tag(el);
    if (t === 'a' || t === 'select') return t === 'a' ? 'link' : 'combobox';
    if (t === 'input') {
      const type = String(el.type).toLowerCase();
      if (/^(checkbox|radio)$/.test(type)) return type;
      if (/^(submit|button|reset|image|file|color|range)$/.test(type)) return 'button';
      return type === 'search' ? 'searchbox' : 'textbox';
    }
    return t === 'textarea' || el.isContentEditable ? 'textbox' : 'button';
  }
  const LANDMARK = { __proto__: null, header: 'nav', nav: 'nav', banner: 'nav', navigation: 'nav', aside: 'side', complementary: 'side', footer: 'footer', contentinfo: 'footer', main: 'main' };
  const landmark = (n) => LANDMARK[tag(n)] || LANDMARK[attr(n, 'role')];
  const region = (el) => { const hit = up(el, landmark); return hit ? landmark(hit) : 'other'; };
  const isAd = (el, sponsored) => !!up(el, (n) => String(n.id).startsWith('ad-') || attr(n, 'class').includes('ad-slot')
    || tag(n) === 'ytd-ad-slot-renderer' || sponsored.has(n));
  const visible = (el, r) => r.width > 0 && r.height > 0 && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const onScreen = (r, margin = 0) => r.bottom > -g.innerHeight * margin && r.top < g.innerHeight * (1 + margin)
    && r.right > -g.innerWidth * margin && r.left < g.innerWidth * (1 + margin);

  // -> {list:[{el, rect (viewport)}], sponsored:Set<card>, frames, hasMain}
  function collect() {
    const found = new Map(); // el -> rect
    const sponsored = new Set();
    let frames = 0, hasMain = false;
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        const t = tag(el);
        if (t === 'iframe' || t === 'frame') frames++;
        if (t === 'main' || attr(el, 'role') === 'main') hasMain = true;
        if (!el.childElementCount && el.textContent.trim() === 'Sponsored') { const card = el.closest(CARD); if (card) sponsored.add(card); }
        if ((el.matches(NATIVE) || el.matches(WEAK)) && !(t === 'input' && el.type === 'hidden')) {
          const r = el.getBoundingClientRect();
          if (visible(el, r)) found.set(el, r);
        }
        if (el.shadowRoot) walk(el.shadowRoot);
      }
    };
    walk(g.document);
    // Outermost of nested clickables wins, except a wrapper that would hide a text field or (if weak) a real control.
    const dropped = new Set();
    for (const el of found.keys()) {
      for (let p = parentOf(el); p; p = parentOf(p)) {
        if (!found.has(p)) continue;
        if ((el.matches(ENTRY) && !p.matches(ENTRY)) || (el.matches(NATIVE) && !p.matches(NATIVE))) dropped.add(p);
      }
    }
    for (const el of found.keys()) {
      if (!dropped.has(el) && up(parentOf(el), (p) => found.has(p) && !dropped.has(p))) dropped.add(el);
    }
    let list = [...found].filter(([el]) => !dropped.has(el)).map(([el, rect]) => ({ el, rect }));
    if (list.length > MAX) { // keep the ones nearest the screen, in document order
      const far = ({ rect: r }) => Math.abs(r.top + r.height / 2 - g.innerHeight / 2);
      const keep = new Set([...list].sort((a, b) => far(a) - far(b)).slice(0, MAX));
      list = list.filter((c) => keep.has(c));
    }
    return { list, sponsored, frames, hasMain };
  }
  // What the SW sees of one item (ranking and risk checks live there).
  function describe(el, rect = el.getBoundingClientRect(), sponsored = new Set()) {
    const form = el.form || el.closest?.('form');
    return {
      id: idOf(el), role: role(el), label: label(el), region: region(el), ad: isAd(el, sponsored),
      rect: { x: Math.round(rect.left + g.scrollX), y: Math.round(rect.top + g.scrollY), w: Math.round(rect.width), h: Math.round(rect.height) },
      inView: onScreen(rect),
      href: el.href ? String(el.href).slice(0, 300) : '',
      search: el.matches(FIELD) && (el.type === 'search' || /^(searchbox|combobox)$/.test(attr(el, 'role'))
        || /^(q|search_query)$/.test(attr(el, 'name')) || /search/i.test(attr(el, 'placeholder'))),
      risky: isRisky(el),
      secret_submit: !!form?.querySelector('input[type=password]'),
      // Enter in this field presses the form's button: form.elements also holds buttons tied by form="id".
      form_risky: !!form && el.matches(FIELD) && [...form.querySelectorAll(SUBMIT), ...(form.elements || [])].some((b) => b.matches(SUBMIT) && isRisky(b)),
      heading: !!(up(el, (n) => n.matches(HEADING)) || el.querySelector?.(HEADING)) || titled(el) || titled(parentOf(el)),
    };
  }
  const brief = (el) => ({ id: idOf(el), role: role(el), label: label(el).slice(0, 60) });
  // D-pad geometry (pure). cur, cands[i]: {rect:{left, top, width, height}} in one coordinate system. -> the best candidate or null
  function nearest(cur, cands, dir) {
    const [dx, dy] = DIRS[dir];
    const mid = (r) => [r.left + r.width / 2, r.top + r.height / 2];
    const [cx, cy] = mid(cur.rect);
    let best = null, bestScore = Infinity;
    for (const c of cands) {
      const [x, y] = mid(c.rect);
      const along = (x - cx) * dx + (y - cy) * dy;
      if (along < 4) continue;
      const [a, b] = [cur.rect, c.rect];
      const overlap = dx ? b.top < a.top + a.height && a.top < b.top + b.height : b.left < a.left + a.width && a.left < b.left + b.width;
      const score = along + (overlap ? 0 : 2 * Math.abs(dx ? y - cy : x - cx));
      if (score < bestScore) { best = c; bestScore = score; }
    }
    return best;
  }
  let host = null, box = null, tick = null;
  function hideRing() {
    if (tick !== null) { clearInterval(tick); tick = null; }
    if (box) box.style.display = 'none';
  }
  function drawRing() {
    const el = byId(selected);
    if (!el) { hideRing(); return; }
    const r = el.getBoundingClientRect();
    Object.assign(box.style, { display: 'block', left: `${r.left - 4}px`, top: `${r.top - 4}px`, width: `${r.width + 2}px`, height: `${r.height + 2}px` });
  }
  function showRing() {
    if (!host) {
      host = g.document.createElement('div');
      for (const [k, v] of [['all', 'initial'], ['display', 'block'], ['position', 'fixed'], ['z-index', '2147483647']]) host.style.setProperty(k, v, 'important');
      box = g.document.createElement('div');
      box.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;border:3px solid #ff3d00;border-radius:6px;box-shadow:0 0 0 2px #fff';
      host.attachShadow({ mode: 'closed' }).appendChild(box);
      for (const t of ['scroll', 'resize']) g.addEventListener(t, () => { if (tick !== null) drawRing(); }, { capture: true, passive: true });
    }
    if (!host.isConnected) g.document.documentElement.appendChild(host);
    if (tick === null) tick = setInterval(drawRing, 250); // layout shifts and removed elements
    drawRing();
  }
  const fail = (info, error = 'unsupported') => ({ ok: false, error, info });
  const ok = (info) => ({ ok: true, info });
  const reveal = (el) => !onScreen(el.getBoundingClientRect()) && (el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' }), true); // -> scrolled
  function select(el) { selected = idOf(el); const scrolled = reveal(el); showRing(); return scrolled; }
  const isId = (id) => typeof id === 'string' && /^c[0-9]{1,5}$/.test(id);
  // Focused item, else first on-screen main item, else first on screen.
  function pickDefault(list) {
    const active = PR.keyboard?.deepActive();
    return (list.find((c) => c.el === active) || list.find((c) => onScreen(c.rect) && region(c.el) === 'main')
      || list.find((c) => onScreen(c.rect)) || list[0])?.el;
  }
  function show() { // a selection still on screen stays: a redraw must not move it
    let el = byId(selected);
    const r = el?.getBoundingClientRect();
    if (!el || !visible(el, r) || !onScreen(r)) el = pickDefault(collect().list);
    if (!el) return fail('no_items');
    select(el);
    return ok(brief(el));
  }
  function move(dir) {
    let el = byId(selected);
    if (!el || !onScreen(el.getBoundingClientRect(), 0.5)) return show(); // nothing to move from
    const find = () => nearest({ rect: el.getBoundingClientRect() }, collect().list.filter((c) => c.el !== el && onScreen(c.rect, 0.5)), dir);
    let next = find();
    let scrolled = false;
    if (!next) {
      const [dx, dy] = DIRS[dir];
      g.scrollBy({ left: dx * g.innerWidth * 0.8, top: dy * g.innerHeight * 0.8, behavior: 'instant' });
      scrolled = true;
      next = find();
    }
    if (!next) { showRing(); return ok({ edge: true }); }
    select(next.el);
    return ok(scrolled ? { ...brief(next.el), scrolled } : brief(next.el));
  }
  const centre = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; };
  // A viewport point where a real click lands on el: the middle of the visible part of one of its boxes (a wrapped link's
  // bounding-box centre can be between its lines), or null when something else is on top there.
  function hitPoint(el) {
    for (const r of el.getClientRects()) {
      const left = Math.max(r.left, 0), right = Math.min(r.right, g.innerWidth);
      const top = Math.max(r.top, 0), bottom = Math.min(r.bottom, g.innerHeight);
      if (right - left < 1 || bottom - top < 1) continue;
      const x = Math.round((left + right) / 2), y = Math.round((top + bottom) / 2);
      let hit = g.document.elementFromPoint(x, y);
      for (let deeper; (deeper = hit?.shadowRoot?.elementFromPoint(x, y)) && deeper !== hit;) hit = deeper;
      for (let n = hit; n; n = n.assignedSlot || parentOf(n)) if (n === el) return { x, y };
    }
    return null;
  }
  // For a trusted click. Off the screen or under a sticky header: centre it and look again; still not hit -> 'covered'.
  function locate(el) {
    const { x, y } = centre(el);
    let at = x >= 0 && x < g.innerWidth && y >= 0 && y < g.innerHeight ? hitPoint(el) : null;
    if (!at) {
      el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      at = hitPoint(el);
    }
    return at ? ok(at) : fail('covered');
  }
  function click(el) {
    reveal(el);
    el.focus?.({ preventScroll: true });
    const { x, y } = centre(el);
    const init = { bubbles: true, cancelable: true, composed: true, button: 0, clientX: x, clientY: y };
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup']) {
      el.dispatchEvent(type.startsWith('pointer') ? new g.PointerEvent(type, init) : new g.MouseEvent(type, init));
    }
    if (el.click) el.click(); else el.dispatchEvent(new g.MouseEvent('click', init)); // SVG elements have no click()
  }
  // The button that submits this field. Never a risky or password-form one: that needs the confirm step.
  function submitButton(el) {
    if (el.form?.querySelector('input[type=password]')) return null;
    const safe = (b) => b && !isRisky(b) ? b : null;
    const own = safe(el.form?.querySelector(SUBMIT));
    if (own) return own;
    for (let p = parentOf(el), i = 0; p && i < 4; p = parentOf(p), i++) {
      const hit = [...p.querySelectorAll('button,[role="button"],input[type=submit]')].find((b) => /search/i.test(label(b)) && safe(b));
      if (hit) return hit;
    }
    return null;
  }
  async function type(el, { text, submit }) {
    if (isPassword(el)) return fail('password');
    const kind = PR.keyboard?.fieldKind(el);
    if (!kind || (submit && kind !== 'input')) return fail('not_field'); // Enter in a multi-line field is a newline, not a submit
    reveal(el);
    el.focus({ preventScroll: true });
    if (PR.keyboard.deepActive() !== el) return fail('not_field'); // never type into whatever else has the focus
    if (kind === 'contenteditable') g.getSelection().selectAllChildren(el); else el.select();
    const r = PR.keyboard.handle('key.text', { text, _pick: true });
    if (r === PR.SKIP) return fail('not_field');
    if (!r.ok) return r;
    if (!submit) return ok({ ...brief(el), submitted: false });
    const url = g.location.href;
    let formSent = false; // the form took the Enter: clicking its button too would submit twice
    const onSubmit = () => { formSent = true; };
    let left = false, wake; // left = unloading: never click a button on a page that is on its way out
    const onLeave = () => { left = true; wake?.(); };
    el.form?.addEventListener('submit', onSubmit, { once: true });
    g.addEventListener('pagehide', onLeave);
    const sent = PR.keyboard.handle('key.special', { key: 'Enter', count: 1, _pick: true });
    const failed = sent !== PR.SKIP && !sent.ok;
    if (!failed && !left) await new Promise((done) => { wake = done; setTimeout(done, 1500); });
    el.form?.removeEventListener('submit', onSubmit);
    g.removeEventListener('pagehide', onLeave);
    if (failed) return sent;
    if (!formSent && !left && g.location.href === url) { const b = submitButton(el); if (b) click(b); }
    return ok({ ...brief(el), submitted: true });
  }
  function handle(action, args) {
    if (action === 'point.show') return show();
    if (action === 'point.move') return Object.hasOwn(DIRS, args.dir) ? move(args.dir) : fail('bad_dir');
    if (action === 'point.clear') { selected = null; hideRing(); return ok(); }
    if (action === 'point.scan') {
      const { list, sponsored, frames, hasMain } = collect();
      const items = list.filter((c) => !isPassword(c.el)).map((c) => describe(c.el, c.rect, sponsored));
      return ok({ items, frames_skipped: frames, has_main: hasMain });
    }
    if (action === 'point.state') {
      const el = byId(selected);
      return ok({ selected: el && !isPassword(el) ? describe(el) : null });
    }
    if (action === 'point.select' || action === 'point.locate') {
      if (!isId(args.id)) return fail('bad_id');
      const el = byId(args.id);
      if (!el) return fail('stale_id');
      if (action === 'point.locate') return locate(el);
      const scrolled = select(el);
      return ok({ ...brief(el), scrolled });
    }
    if (action === 'point.click' || action === 'point.type') {
      if (action === 'point.type' && (typeof args.text !== 'string' || !args.text || args.text.length > 200
        || (args.submit !== undefined && typeof args.submit !== 'boolean'))) return fail('bad_text');
      // An agent names the item it checked: a D-pad move in between must not redirect the press.
      if (args.id !== undefined && args.id !== selected) return fail(isId(args.id) ? 'stale_id' : 'bad_id');
      const el = byId(selected);
      if (!el) return fail(selected ? 'stale_id' : 'no_selection');
      if (action === 'point.type') return type(el, args);
      const info = brief(el); // before the click: the element may change or go
      click(el);
      return ok(info);
    }
    return fail(action);
  }
  PR.register('point', handle);
  PR.point = { nearest };
})();
