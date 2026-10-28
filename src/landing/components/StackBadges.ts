// PACA Landing — StackBadges Component

import { StackItem } from '../data/stack.js';

const ICONS: Record<string, string> = {
  nestjs: `<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2L2 7v10l10 5 10-5V7L12 2zm0 2.5L19.5 9 12 13.5 4.5 9 12 4.5zM4.5 15l7.5 3.75L19.5 15v-5.5L12 12.5 4.5 9.5V15z"/></svg>`,
  typescript: `<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6z"/><text x="12" y="16" font-family="monospace" font-size="8" font-weight="bold" fill="white" text-anchor="middle">TS</text></svg>`,
  database: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"/></svg>`,
  server: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="2" width="20" height="8" rx="2"/><rect x="2" y="14" width="20" height="8" rx="2"/><line x1="6" y1="6" x2="6.01" y2="6"/><line x1="6" y1="18" x2="6.01" y2="18"/></svg>`,
  terminal: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>`,
  'file-text': `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/><polyline points="10 9 9 9 8 9"/></svg>`,
  shield: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>`,
  monitor: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>`,
  windows: `<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M16.94 5.53l-5.36 9.84 2.41 2.52 5.51-9.96-2.56-2.4zM5.05 5.53l5.45 9.84-2.41 2.52-5.61-9.97 2.57-2.39zM6.15 15.75l5.35-9.84 2.53 2.41-5.5 9.97-2.38 2.46zM17.84 15.75l-5.34-9.84-2.53 2.41 5.49 9.97 2.38 2.46z"/></svg>`,
  nodejs: `<svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor"><path d="M12 0C5.37 0 0 5.37 0 12s5.37 12 12 12 12-5.37 12-12S18.63 0 12 0zm5.52 17.34c-.66.18-1.32.3-1.98.3-.78 0-1.47-.18-2.1-.48-.63-.3-1.17-.72-1.62-1.26-.42-.54-.69-1.17-.81-1.89h4.14v3.06c-.12.18-.24.36-.36.54-.3.24-.66.36-1.08.36zm1.5-3.12c.3 0 .6-.12.84-.36.24-.18.36-.42.36-.72V9.72c0-.42-.12-.72-.48-.96-.36-.24-.78-.36-1.32-.36-.66 0-1.2.18-1.62.48-.42.3-.72.66-.84 1.08h-.12V9.6c0-.54.18-1.02.48-1.38.3-.36.72-.54 1.2-.54.48 0 .9.18 1.26.48.36.3.54.66.54 1.08v4.62zm-5.34-5.76c.54 0 1.02-.18 1.38-.48.36-.3.54-.72.54-1.26 0-.54-.18-1.02-.54-1.38-.36-.36-.84-.54-1.38-.54-.66 0-1.2.24-1.62.66-.42.42-.66.9-.66 1.5 0 .6.24 1.08.66 1.5.42.42.96.66 1.62.66zm-4.08 8.88c0 .42.12.78.42 1.08.3.3.72.42 1.2.42.36 0 .72-.12 1.02-.3.3-.18.54-.42.66-.72.12-.3.18-.66.18-1.08v-3.18c0-.54-.12-1.02-.42-1.38-.3-.36-.72-.54-1.2-.54-.48 0-.9.18-1.26.54-.36.36-.54.78-.54 1.26 0 .42.18.78.48 1.08.3.3.72.42 1.2.42.48 0 .9-.12 1.2-.3.36-.18.6-.42.72-.72v-3.24c0-.42-.12-.78-.42-1.08-.3-.3-.72-.42-1.2-.42-.36 0-.72.12-1.02.3-.3.18-.54.42-.66.72-.12.3-.18.66-.18 1.08v3.18zm2.88-8.88v7.32h-3.06v-7.32h3.06z"/></svg>`,
  wifi: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 13a10 10 0 0 1 14 0"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>`,
  folder: `<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>`,
};

const CATEGORY_LABELS: Record<string, string> = {
  runtime: 'Runtime',
  infra: 'Infraestrutura',
  data: 'Dados',
  auth: 'Auth',
};

export function renderStack(items: readonly StackItem[]): void {
  const container = document.getElementById('stack-grid');
  if (!container) return;

  container.innerHTML = items
    .map(
      (item, i) => `
    <article class="stack-card animate-on-scroll delay-${(i % 6) + 1}">
      <div class="stack-icon">${ICONS[item.icon] || ICONS['server']}</div>
      <h3 class="stack-title">${escapeHtml(item.title)}</h3>
      <p class="stack-desc">${escapeHtml(item.description)}</p>
      <span class="badge badge-neutral" style="margin-top: var(--space-3); display: inline-block;">${CATEGORY_LABELS[item.category]}</span>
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
