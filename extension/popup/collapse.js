const COLLAPSE_STORAGE_KEY = 'netproxy_popup_collapsed';
// 默认只展开“当前页面”，其余面板默认折叠。
const DEFAULT_COLLAPSED_CARDS = ['configCard', 'probesCard', 'rulesCard'];

function loadCollapsedCards() {
  try {
    const raw = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (raw === null) return new Set(DEFAULT_COLLAPSED_CARDS);
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return new Set(DEFAULT_COLLAPSED_CARDS);
    return new Set(list.filter((id) => typeof id === 'string'));
  } catch (_) {
    return new Set(DEFAULT_COLLAPSED_CARDS);
  }
}

const collapsedCards = loadCollapsedCards();

function saveCollapsedCards() {
  try {
    localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(Array.from(collapsedCards)));
  } catch (_) {
    // ignore storage failure
  }
}

function applyCollapseState() {
  for (const card of document.querySelectorAll('.card[id]')) {
    const collapsed = collapsedCards.has(card.id);
    card.classList.toggle('collapsed', collapsed);
    const btn = card.querySelector('.collapse-toggle');
    if (btn) btn.setAttribute('aria-expanded', String(!collapsed));
  }
}

function toggleCard(cardId) {
  if (!cardId) return;
  if (collapsedCards.has(cardId)) collapsedCards.delete(cardId);
  else collapsedCards.add(cardId);
  saveCollapsedCards();
  applyCollapseState();
}

function wireCollapsibleCards() {
  for (const head of document.querySelectorAll('.collapsible-head')) {
    head.addEventListener('click', (ev) => {
      if (ev.target.closest('input, select, textarea, a')) return;
      const innerButton = ev.target.closest('button:not(.collapse-toggle)');
      if (innerButton) return;
      const card = head.closest('.card');
      if (card && card.id) toggleCard(card.id);
    });
  }
  applyCollapseState();
}
