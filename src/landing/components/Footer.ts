// PACA Landing — Footer Component
// Footer é mostly static HTML, apenas garante ano atual

export function renderFooter(): void {
  const yearEl = document.querySelector('.footer-bottom p:first-child');
  if (yearEl) {
    yearEl.textContent = `© ${new Date().getFullYear()} PACA. Todos os direitos reservados.`;
  }
}
