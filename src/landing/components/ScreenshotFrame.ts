// PACA Landing — ScreenshotFrame Component

import { Screenshot } from '../data/screenshots.js';

const PLACEHOLDER_SVG = `
<svg width="100%" height="100%" viewBox="0 0 800 500" fill="none" xmlns="http://www.w3.org/2000/svg" style="background: var(--panel-2);">
  <rect width="800" height="500" fill="var(--panel-2)"/>
  <rect x="50" y="50" width="700" height="60" rx="8" fill="var(--panel)" stroke="var(--border)"/>
  <rect x="50" y="130" width="200" height="300" rx="8" fill="var(--panel)" stroke="var(--border)"/>
  <rect x="270" y="130" width="480" height="140" rx="8" fill="var(--panel)" stroke="var(--border)"/>
  <rect x="270" y="290" width="230" height="140" rx="8" fill="var(--panel)" stroke="var(--border)"/>
  <rect x="520" y="290" width="230" height="140" rx="8" fill="var(--panel)" stroke="var(--border)"/>
  <text x="400" y="420" text-anchor="middle" font-family="var(--font-ui)" font-size="14" fill="var(--faint)">Screenshot placeholder — substituir por print real</text>
</svg>
`;

export function renderScreenshots(items: readonly Screenshot[]): void {
  const container = document.getElementById('screenshots-grid');
  if (!container) return;

  container.innerHTML = items
    .map(
      (item, i) => `
    <article class="screenshot-frame animate-on-scroll delay-${(i % 6) + 1}">
      <div class="screenshot-img" style="background: var(--panel-2); min-height: 280px; display: flex; align-items: center; justify-content: center;">
        ${PLACEHOLDER_SVG}
      </div>
      <div class="screenshot-caption">
        <h3 class="screenshot-title">${escapeHtml(item.title)}</h3>
        <p class="screenshot-desc">${escapeHtml(item.description)}</p>
      </div>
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
