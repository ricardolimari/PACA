// PACA Landing — Requirements Component

import { Requirement } from '../data/requirements.js';

const ICONS: Record<string, string> = {
  windows: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M16.94 5.53l-5.36 9.84 2.41 2.52 5.51-9.96-2.56-2.4zM5.05 5.53l5.45 9.84-2.41 2.52-5.61-9.97 2.57-2.39zM6.15 15.75l5.35-9.84 2.53 2.41-5.5 9.97-2.38 2.46zM17.84 15.75l-5.34-9.84-2.53 2.41 5.49 9.97 2.38 2.46z"/></svg>`,
  nodejs: `<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12s5.37 12 12 12 12-5.37 12-12S18.63 0 12 0zm5.52 17.34c-.66.18-1.32.3-1.98.3-.78 0-1.47-.18-2.1-.48-.63-.3-1.17-.72-1.62-1.26-.42-.54-.69-1.17-.81-1.89h4.14v3.06c-.12.18-.24.36-.36.54-.3.24-.66.36-1.08.36zm1.5-3.12c.3 0 .6-.12.84-.36.24-.18.36-.42.36-.72V9.72c0-.42-.12-.72-.48-.96-.36-.24-.78-.36-1.32-.36-.66 0-1.2.18-1.62.48-.42.3-.72.66-.84 1.08h-.12V9.6c0-.54.18-1.02.48-1.38.3-.36.72-.54 1.2-.54.48 0 .9.18 1.26.48.36.3.54.66.54 1.08v4.62zm-5.34-5.76c.54 0 1.02-.18 1.38-.48.36-.3.54-.72.54-1.26 0-.54-.18-1.02-.54-1.38-.36-.36-.84-.54-1.38-.54-.66 0-1.2.24-1.62.66-.42.42-.66.9-.66 1.5 0 .6.24 1.08.66 1.5.42.42.96.66 1.62.66zm-4.08 8.88c0 .42.12.78.42 1.08.3.3.72.42 1.2.42.36 0 .72-.12 1.02-.3.3-.18.54-.42.66-.72.12-.3.18-.66.18-1.08v-3.18c0-.54-.12-1.02-.42-1.38-.3-.36-.72-.54-1.2-.54-.48 0-.9.18-1.26.54-.36.36-.54.78-.54 1.26 0 .42.18.78.48 1.08.3.3.72.42 1.2.42.48 0 .9-.12 1.2-.3.36-.18.6-.42.72-.72v-3.24c0-.42-.12-.78-.42-1.08-.3-.3-.72-.42-1.2-.42-.36 0-.72.12-1.02.3-.3.18-.54.42-.66.72-.12.3-.18.66-.18 1.08v3.18zm2.88-8.88v7.32h-3.06v-7.32h3.06z"/></svg>`,
  wifi: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 13a10 10 0 0 1 14 0"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>`,
  folder: `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
};

export function renderRequirements(items: readonly Requirement[]): void {
  const container = document.getElementById('requirements-grid');
  if (!container) return;

  container.innerHTML = items
    .map(
      (item, i) => `
    <article class="requirement-card animate-on-scroll delay-${(i % 6) + 1}">
      <header>
        <div class="requirement-icon">${ICONS[item.icon] || ICONS['folder']}</div>
        <h3 class="requirement-title">${escapeHtml(item.title)}</h3>
      </header>
      <p class="requirement-desc">${escapeHtml(item.description)}</p>
      <ul class="requirement-list">
        ${item.items.map((sub) => `<li>${escapeHtml(sub)}</li>`).join('')}
      </ul>
    </article>
  `,
    )
    .join('');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&')
    .replace(/</g, '<')
    .replace(/>/g, '>')
    .replace(/"/g, '"')
    .replace(/'/g, '&#039;');
}
