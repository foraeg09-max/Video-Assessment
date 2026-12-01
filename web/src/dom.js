// Safe DOM builder: user-controlled strings only ever become text nodes (no innerHTML => no XSS sink).
export function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
export const root = () => document.getElementById('app');
export function mount(...nodes) { const r = root(); r.replaceChildren(...nodes.flat().filter(Boolean)); r.focus(); }
let tt; export function toast(msg) { const t = document.getElementById('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(tt); tt = setTimeout(() => (t.style.display = 'none'), 4500); }
export const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const errMsg = (e) => (e?.message || 'Something went wrong.').replace(/^.*?:\s*/, '');
export function field(label, input, hint) { const id = 'f' + Math.random().toString(36).slice(2); input.id = id; return h('div', {}, h('label', { for: id }, label), input, hint && h('div', { class: 'small muted' }, hint)); }
