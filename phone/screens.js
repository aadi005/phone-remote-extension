// Connection screens (PLAN 7). DOM is built with textContent only (no innerHTML, no inline styles: strict CSP).

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v);
  }
  for (const c of kids) n.append(c);
  return n;
}
const button = (label, onclick, cls = '') => el('button', { type: 'button', class: `btn ${cls}`.trim(), onclick }, label);
const tips = (items) => el('ul', { class: 'tips' }, ...items.map((t) => el('li', {}, t)));

const STEPS = ['contacting', 'direct', 'authenticating'];
const STEP_LABEL = {
  contacting: 'Contacting laptop…',
  direct: 'Connecting directly…',
  authenticating: 'Securing the connection…',
};

function connecting(s) {
  const kids = [el('div', { class: 'spinner', 'aria-hidden': 'true' }), el('h1', {}, STEP_LABEL[s.step] ?? 'Connecting…')];
  if (s.waiting === 'host_absent') {
    kids.push(el('p', {}, `The laptop isn't answering yet. Trying again in ${Math.round(s.retryInMs / 1000)} s.`));
  } else if (s.waiting === 'network') {
    kids.push(el('p', {}, `Can't reach the pairing service. Trying again in ${Math.round(s.retryInMs / 1000)} s.`));
  } else if (s.reconnecting) {
    kids.push(el('p', {}, 'Connection dropped. Reconnecting…'));
  }
  const idx = STEPS.indexOf(s.step);
  kids.push(el('ol', { class: 'steps' }, ...STEPS.map((st, i) =>
    el('li', { class: i < idx ? 'done' : i === idx ? 'now' : '' }, STEP_LABEL[st].replace('…', '')))));
  return kids;
}

function diagText(s) {
  const lines = [`reason: ${s.reason}${s.remote ? ' (reported by laptop)' : ''}`];
  const d = s.diag;
  if (d) {
    lines.push(`ice state: ${d.iceState}`);
    if (d.local) lines.push(`local candidates: host ${d.local.host}, srflx ${d.local.srflx}, relay ${d.local.relay}`);
    if (d.selected) lines.push(`selected pair: ${d.selected.local} / ${d.selected.remote}`);
  }
  lines.push(`secure context: ${globalThis.isSecureContext}`);
  return lines.join('\n');
}

const helpLink = () => el('p', {}, el('a', { href: 'help.html' }, 'More help'));

const forgetBtn = (s, actions) => (s.remembered && actions.forget ? [el('button', { type: 'button', class: 'btn', onclick: () => actions.forget() }, 'Forget this laptop')] : []);

// actions: {retry(), forget?(id?), connect?(id)}
export function renderScreen(root, s, actions) {
  const retry = (label = 'Try again') => button(label, actions.retry, 'primary');
  let kids;
  switch (s.name) {
    case 'connecting': kids = [...connecting(s), ...forgetBtn(s, actions)]; break;
    case 'choose':
      kids = [
        el('h1', {}, 'Connect to a laptop'),
        el('p', {}, 'On the laptop, click the extension icon and Start with this phone, then pick it here.'),
        ...s.devices.map((d) => el('div', { class: 'device-row' },
          button(`Connect to ${d.label}`, () => actions.connect(d.id), 'primary'),
          button('Forget', () => actions.forget(d.id)))),
        el('p', {}, 'Or scan a new QR code from the extension.'),
      ];
      break;
    case 'p2p_failed':
      kids = [
        el('h1', {}, "Couldn't connect directly"),
        el('p', {}, 'Your phone and laptop could not open a direct connection. Try these, in order:'),
        tips([
          'Put the phone and the laptop on the same Wi-Fi network.',
          "University and office Wi-Fi often blocks device-to-device traffic. Turn on your phone's hotspot and join it from the laptop, then scan a new QR code.",
          'Turn off VPNs on both devices.',
          "Mobile data on the phone usually won't work. Use Wi-Fi or the hotspot.",
        ]),
        retry(),
        el('details', { class: 'details' }, el('summary', {}, 'Details'), el('pre', {}, diagText(s))),
        helpLink(),
      ];
      break;
    case 'host_absent':
      kids = [
        el('h1', {}, "Laptop isn't listening"),
        el('p', {}, 'On the laptop, click the extension icon and choose Resume (or Start remote).'),
        retry('Retry'),
        ...forgetBtn(s, actions),
        helpLink(),
      ];
      break;
    case 'signal_down':
      kids = [
        el('h1', {}, "Can't reach the pairing service"),
        el('p', {}, 'Check your internet connection. If it works, the service may be busy; try again later.'),
        retry('Retry'),
      ];
      break;
    case 'bad_pairing':
      kids = [
        el('h1', {}, 'Scan a new QR code'),
        el('p', {}, 'This pairing has expired or is not valid. On the laptop, click the extension icon, then scan the QR code with your phone camera.'),
        el('p', { class: 'details' }, `Reason: ${s.reason ?? 'unknown'}`),
        helpLink(),
      ];
      break;
    case 'no_pairing':
      kids = [
        el('h1', {}, 'Scan the QR code'),
        el('p', {}, 'Open the extension on your laptop and scan its QR code with your phone camera. It opens this page already paired.'),
        helpLink(),
      ];
      break;
    case 'replaced':
      kids = [
        el('h1', {}, 'Opened somewhere else'),
        el('p', {}, 'This remote was taken over by another page or phone.'),
        retry('Use it here'),
      ];
      break;
    case 'ended':
      kids = [
        el('h1', {}, 'Session ended'),
        el('p', {}, 'The session was ended on the laptop. Start a new one from the extension and scan the new QR code.'),
      ];
      break;
    case 'insecure':
      kids = [
        el('h1', {}, 'HTTPS required'),
        el('p', {}, 'This page needs a secure connection (https://) to pair. Scan the QR code again.'),
      ];
      break;
    default:
      kids = [el('h1', {}, 'Something went wrong'), retry()];
  }
  root.replaceChildren(...kids);
}
