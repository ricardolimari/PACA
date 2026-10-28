// PACA Landing Page — Main Entry
// Bootstrap: theme toggle, smooth scroll, intersection observer animations
// CSS is linked in HTML via <link rel="stylesheet" href="/landing/assets/styles.css" />

// Version injected by esbuild define at build time
declare const __APP_VERSION__: string;

// Import components
import { renderHero } from './components/Hero.js';
import { renderProblems } from './components/Problems.js';
import { renderFeatures } from './components/FeatureGrid.js';
import { renderTimeline } from './components/Timeline.js';
import { renderStack } from './components/StackBadges.js';
import { renderRequirements } from './components/Requirements.js';
import { renderScreenshots } from './components/ScreenshotFrame.js';
import { renderFooter } from './components/Footer.js';
import { features } from './data/features.js';
import { problems } from './data/problems.js';
import { timelineSteps } from './data/timeline.js';
import { stackItems } from './data/stack.js';
import { requirements } from './data/requirements.js';
import { screenshots } from './data/screenshots.js';

// Version from package.json (injected at build time via esbuild define)
const APP_VERSION = __APP_VERSION__;

// Initialize all components
function init() {
  // Set version in all places
  document
    .querySelectorAll('[id^="hero-version"], [id^="cta-version"]')
    .forEach((el) => {
      el.textContent = APP_VERSION;
    });

  // Render sections
  renderHero();
  renderProblems(problems);
  renderFeatures(features);
  renderTimeline(timelineSteps);
  renderStack(stackItems);
  renderRequirements(requirements);
  renderScreenshots(screenshots);
  renderFooter();

  // Theme toggle
  initThemeToggle();

  // Smooth scroll for anchor links
  initSmoothScroll();

  // Intersection Observer for scroll animations
  initScrollAnimations();

  // Header scroll effect
  initHeaderScroll();
}

// Theme Toggle
function initThemeToggle() {
  const toggle = document.getElementById('theme-toggle');
  const html = document.documentElement;
  const sunIcon = toggle?.querySelector('.icon-sun') as HTMLElement | null;
  const moonIcon = toggle?.querySelector('.icon-moon') as HTMLElement | null;

  function updateIcons(theme: string) {
    if (sunIcon && moonIcon) {
      sunIcon.style.display = theme === 'light' ? 'none' : 'block';
      moonIcon.style.display = theme === 'light' ? 'block' : 'none';
    }
  }

  // Load saved theme
  const savedTheme = localStorage.getItem('paca-theme') || 'dark';
  html.setAttribute('data-theme', savedTheme);
  updateIcons(savedTheme);

  toggle?.addEventListener('click', () => {
    const newTheme =
      html.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    html.setAttribute('data-theme', newTheme);
    localStorage.setItem('paca-theme', newTheme);
    updateIcons(newTheme);
  });
}

// Smooth Scroll
function initSmoothScroll() {
  document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    anchor.addEventListener('click', (e) => {
      const href = anchor.getAttribute('href');
      if (href === '#') return;
      const target = document.querySelector(href) as HTMLElement | null;
      if (target) {
        e.preventDefault();
        const headerEl = document.querySelector('.header');
        const headerHeight = headerEl?.offsetHeight || 72;
        const targetPosition =
          target.getBoundingClientRect().top + window.scrollY - headerHeight;
        window.scrollTo({ top: targetPosition, behavior: 'smooth' });
        target.focus({ preventScroll: true });
      }
    });
  });
}

// Scroll Animations (IntersectionObserver)
function initScrollAnimations() {
  const prefersReduced = window.matchMedia(
    '(prefers-reduced-motion: reduce)',
  ).matches;
  if (prefersReduced) {
    document
      .querySelectorAll('.animate-on-scroll')
      .forEach((el) => el.classList.add('animated'));
    return;
  }

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add('animated');
          observer.unobserve(entry.target);
        }
      });
    },
    { threshold: 0.1, rootMargin: '0px 0px -50px 0px' },
  );

  document
    .querySelectorAll('.animate-on-scroll')
    .forEach((el) => observer.observe(el));
}

// Header Scroll Effect
function initHeaderScroll() {
  const header = document.querySelector('.header');
  if (!header) return;

  let lastScroll = 0;
  window.addEventListener(
    'scroll',
    () => {
      const currentScroll = window.scrollY;
      if (currentScroll > 20) {
        header.classList.add('scrolled');
      } else {
        header.classList.remove('scrolled');
      }
      lastScroll = currentScroll;
    },
    { passive: true },
  );
}

// Initialize on DOM ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
