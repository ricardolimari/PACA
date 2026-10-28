// PACA Landing — Hero Component
// Renderiza badge de versão (já feito no main.ts)

export function renderHero(): void {
  // Hero é mostly static HTML, version injection acontece no main.ts
  // Apenas garante que o dashboard preview tenha animação de entrada
  const preview = document.getElementById('dashboard-preview');
  if (preview) {
    preview.classList.add('animate-on-scroll');
  }
}
