// PACA Landing — Build Script (esbuild)
// Builds landing page without Vite (avoids Windows EISDIR bug)

import { build } from 'esbuild';
import { copyFileSync, mkdirSync, existsSync, readFileSync, writeFileSync, rmSync, cpSync } from 'fs';
import { resolve, join } from 'path';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const LANDING_SRC = resolve(__dirname, 'src/landing');
const LANDING_DIST = resolve(__dirname, 'dist/landing');
const WEB_STATIC_LANDING = resolve(__dirname, 'dist/web/static/landing');
const TOKENS_CSS = resolve(__dirname, 'src/web/static/css/tokens.css');
const PACKAGE_JSON = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'));

async function buildLanding() {
  console.log('Building PACA landing page...');

  // Clean output dirs
  if (existsSync(LANDING_DIST)) {
    rmSync(LANDING_DIST, { recursive: true, force: true });
  }
  if (existsSync(WEB_STATIC_LANDING)) {
    rmSync(WEB_STATIC_LANDING, { recursive: true, force: true });
  }
  mkdirSync(LANDING_DIST, { recursive: true });
  mkdirSync(join(LANDING_DIST, 'assets'), { recursive: true });
  mkdirSync(WEB_STATIC_LANDING, { recursive: true });
  mkdirSync(join(WEB_STATIC_LANDING, 'assets'), { recursive: true });

  // Read tokens CSS
  const tokensCss = readFileSync(TOKENS_CSS, 'utf8');

  // Read landing styles.css and inline tokens
  let stylesCss = readFileSync(join(LANDING_SRC, 'styles.css'), 'utf8');
  stylesCss = stylesCss.replace(
    "@import '../../web/static/css/tokens.css';",
    tokensCss
  );

  // Write processed CSS to both dist locations
  writeFileSync(join(LANDING_DIST, 'assets', 'styles.css'), stylesCss);
  writeFileSync(join(WEB_STATIC_LANDING, 'assets', 'styles.css'), stylesCss);

  // Build JS bundle with esbuild
  await build({
    entryPoints: [join(LANDING_SRC, 'main.ts')],
    bundle: true,
    outfile: join(LANDING_DIST, 'assets', 'main.js'),
    platform: 'browser',
    format: 'esm',
    target: 'es2020',
    sourcemap: false,
    minify: true,
    external: [],
    loader: {
      '.ts': 'ts',
      '.css': 'text',
    },
    define: {
      '__APP_VERSION__': JSON.stringify(PACKAGE_JSON.version),
    },
  });

  // Copy JS to web static landing
  cpSync(join(LANDING_DIST, 'assets', 'main.js'), join(WEB_STATIC_LANDING, 'assets', 'main.js'));

  // Read HTML and inject version + update script/CSS paths
  let html = readFileSync(join(LANDING_SRC, 'index.html'), 'utf8');

  // Replace version placeholders
  const version = PACKAGE_JSON.version;
  html = html.replace(/__APP_VERSION__/g, version);
  html = html.replace(/v0\.4\.52/g, `v${version}`);

  // Update script and CSS paths for /landing/ base (served from web/static/landing)
  html = html.replace(
    '<script type="module" src="/src/main.ts"></script>',
    '<script type="module" src="/landing/assets/main.js"></script>'
  );

  // Add CSS link
  html = html.replace(
    '</head>',
    '  <link rel="stylesheet" href="/landing/assets/styles.css" />\n</head>'
  );

  // Write final HTML to both locations
  writeFileSync(join(LANDING_DIST, 'index.html'), html);
  writeFileSync(join(WEB_STATIC_LANDING, 'index.html'), html);

  console.log('Landing page built successfully!');
  console.log(`Output: ${LANDING_DIST}`);
  console.log(`Web static: ${WEB_STATIC_LANDING}`);
}

buildLanding().catch((err) => {
  console.error('Build failed:', err);
  process.exit(1);
});