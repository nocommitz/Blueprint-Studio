// Shared helpers for all pages.

// ---- loading screen: shown until the page calls ready()
const loaderStart = performance.now();
document.documentElement.classList.add('is-loading');
const loader = document.createElement('div');
loader.id = 'bp-loader';
loader.innerHTML = '<div class="in"><img src="/img/loader.svg" alt=""><div class="t">Blueline</div><div class="s">Loading</div></div>';
document.body.prepend(loader);
setTimeout(() => ready(), 10000);   // never leave the page stuck behind the loader
let isReady = false;
export async function ready() {
  if (isReady) return; isReady = true;
  const wait = Math.max(0, 900 - (performance.now() - loaderStart));   // let the animation play once
  await new Promise(r => setTimeout(r, wait));
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  document.documentElement.classList.remove('is-loading');
  loader.classList.add('gone');
  setTimeout(() => loader.remove(), 600);
}

export async function api(path, opts = {}) {
  const init = { ...opts, headers: { ...(opts.headers || {}) } };
  if (opts.json !== undefined) {
    init.method = init.method || 'POST';
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.json);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !opts.allow401) { location.href = '/'; throw new Error('Not logged in'); }
  if (!res.ok) throw new Error(data.error || `Something went wrong (${res.status}).`);
  return data;
}

export function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : String(c));
  return n;
}

export const STATUS = {
  draft: 'Draft',
  awaiting: 'Waiting for client',
  approved: 'Approved',
  changes: 'Changes requested',
};
export const badge = s => el('span', { class: `badge ${s}` }, STATUS[s] || s);

export function when(ts) {
  const d = new Date(ts.replace(' ', 'T') + 'Z');
  return d.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

const KIND = { approve: 'Approved', changes: 'Requested changes', comment: '' };
export function renderThread(container, messages, emptyText) {
  const key = JSON.stringify(messages.map(m => m.id));
  if (container.dataset.key === key) return;          // nothing new: leave it alone
  const isUpdate = container.dataset.key !== undefined;
  container.dataset.key = key;
  container.replaceChildren();
  if (!messages.length) { container.append(el('div', { class: 'muted' }, emptyText)); return; }
  for (const m of messages) {
    container.append(el('div', { class: `msg ${m.author_type} ${m.kind}` },
      el('div', { class: 'meta' },
        el('strong', {}, m.author_name || (m.author_type === 'client' ? 'Client' : 'Architect')),
        KIND[m.kind] ? badge(m.kind === 'approve' ? 'approved' : 'changes') : null,
        el('span', {}, when(m.created))),
      m.body ? el('div', { class: 'body' }, m.body) : null));
  }
  if (isUpdate) container.lastChild?.animate([{ background: '#fff6c7' }, {}], { duration: 1500 });
}

// view switcher on top of the 3D view: Outside | each floor, plus options for floor views
export function mountToolbar(bar, viewer) {
  bar.replaceChildren();
  const seg = el('div', { class: 'seg' });
  const opts = el('div', { class: 'opts' },
    el('label', {}, el('input', { type: 'checkbox', onchange: e => viewer.setFullWalls(e.target.checked) }), 'Full-height walls'),
    el('label', {}, el('input', { type: 'checkbox', checked: true, onchange: e => viewer.setLabels(e.target.checked) }), 'Room names'));
  const views = [['outside', 'Outside'], ...viewer.floorNames().map((n, i) => [i, n])];
  const buttons = views.map(([v, name]) => el('button', {
    onclick: () => {
      viewer.setView(v);
      buttons.forEach(b => b.classList.toggle('on', b.dataset.v === String(v)));
      opts.hidden = v === 'outside';
    },
    'data-v': String(v),
  }, name));
  buttons[0].classList.add('on');
  opts.hidden = true;
  seg.append(...buttons);
  bar.append(seg, opts,
    el('button', { class: 'btn sm', title: 'Reset camera', onclick: () => viewer.resetCamera() }, '⟲ Reset view'));
  bar.parentElement.querySelector('.hint')?.remove();
  bar.parentElement.append(el('div', { class: 'hint' }, 'Drag to rotate · Scroll to zoom · Right-drag to move'));
}
