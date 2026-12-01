// GitHub Pages cannot send frame-ancestors headers, so refuse to run inside someone else's frame.
if (window.top !== window.self) { document.documentElement.remove(); throw new Error('framed'); }
import { h, mount } from './dom.js';
import { renderCandidate } from './candidate.js';
import { renderStaff } from './staff.js';

function route() {
  if (location.hash === '#staff') return renderStaff();
  if (location.hash === '#candidate') return renderCandidate();
  mount(h('div', { class: 'card stack' }, h('h1', {}, 'Video assessment'),
    h('p', {}, 'Record your answers on any device with a camera. Nothing to install.'),
    h('div', { class: 'row' },
      h('button', { onclick: () => (location.hash = '#candidate') }, 'Start my assessment'),
      h('button', { class: 'ghost', onclick: () => (location.hash = '#staff') }, 'Evaluator or admin sign in'))));
}
addEventListener('hashchange', route); route();
