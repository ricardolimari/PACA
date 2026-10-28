// PACA Landing — Timeline Component

import { TimelineStep } from '../data/timeline.js';

export function renderTimeline(steps: readonly TimelineStep[]): void {
  const container = document.getElementById('flow-timeline');
  if (!container) return;

  container.innerHTML = steps
    .map(
      (step, i) => `
    <article class="timeline-step animate-on-scroll delay-${i + 1}" data-severity="${step.severity}">
      <div class="timeline-marker">${step.number}</div>
      <div class="timeline-content">
        <h3 class="timeline-title">${escapeHtml(step.title)}</h3>
        <p class="timeline-desc">${escapeHtml(step.description)}</p>
        <div class="timeline-tags">
          ${step.tags.map((tag) => `<span class="timeline-tag">${escapeHtml(tag)}</span>`).join('')}
        </div>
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
