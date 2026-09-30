#!/usr/bin/env node
/**
 * Guardrail de build para src/web/static/index.html.
 *
 * Roda automaticamente antes de `npm run build` (ver "prebuild" no
 * package.json) e trava o build — e por consequência trava o
 * deploy-local.ps1, que aborta se `npm run build` falhar — sempre que
 * detectar as duas classes de erro que já derrubaram a tela de login
 * do PACA mais de uma vez:
 *
 *   1. Erro de sintaxe no <script> inline (ex.: um fragmento de código
 *      órfão deixado por uma edição incompleta). Um <script> inválido
 *      não executa NADA, então nem o preventDefault() do formulário de
 *      login roda — o navegador cai no fallback nativo do <form> e
 *      manda o POST direto pra API, mostrando o JSON cru na tela.
 *
 *   2. Referência a um id inexistente (`$('algum-id')` ou
 *      `document.getElementById('algum-id')`) encadeada direto sem
 *      checar null antes. Se o elemento sumiu do HTML numa edição e
 *      ninguém notou, isso lança uma exceção em tempo de execução que
 *      pode travar a inicialização do script antes de alcançar código
 *      mais abaixo no arquivo — incluindo os bindings de autenticação,
 *      se estiverem depois do ponto que quebrou.
 *
 * Isso NÃO é um linter genérico — é um teste bem específico para essa
 * classe exata de regressão, porque apenar ela já aconteceu de verdade
 * neste projeto (ver CHANGELOG.md). Não expanda este arquivo para virar
 * um linter completo; se quiser mais cobertura, use ESLint de verdade.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const HTML_PATH = path.join(__dirname, 'src', 'web', 'static', 'index.html');

function fail(title, details) {
  console.error('\n' + '='.repeat(70));
  console.error('FALHA NO CHECK DE UI: ' + title);
  console.error('='.repeat(70));
  console.error(details);
  console.error('\nArquivo: ' + HTML_PATH);
  console.error(
    'Isso bloqueia o build de propósito — já quebrou a tela de login\n' +
      'do PACA mais de uma vez. Corrija antes de continuar.\n',
  );
  process.exitCode = 1;
}

function main() {
  if (!fs.existsSync(HTML_PATH)) {
    // Nada a checar (ex.: rodando fora do repo fonte); não é erro.
    return;
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  const scriptMatches = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
  if (scriptMatches.length === 0) {
    fail(
      'Nenhum <script> encontrado em index.html',
      'Esperado pelo menos um bloco <script> inline. Se a estrutura do\n' +
        'arquivo mudou de propósito, ajuste este checker.',
    );
    return;
  }

  // ---------- 1) Sintaxe do(s) <script> ----------
  let syntaxOk = true;
  for (const m of scriptMatches) {
    const code = m[1];
    try {
      new vm.Script(code, { filename: 'index.html:<script>' });
    } catch (err) {
      syntaxOk = false;
      fail(
        'Erro de sintaxe no <script> de index.html',
        String(err && err.stack ? err.stack : err) +
          '\n\nUm <script> com erro de sintaxe não executa nada — inclusive\n' +
          'quebra o login (o formulário cai no fallback nativo do HTML).',
      );
    }
  }
  if (!syntaxOk) return;

  // ---------- 2) Referências a id inexistente ----------
  const realIds = new Set();
  const idRe = /\bid\s*=\s*["']([^"']+)["']/g;
  let idMatch;
  while ((idMatch = idRe.exec(html))) realIds.add(idMatch[1]);

  // $('id').algumaCoisa / $("id").algumaCoisa / document.getElementById('id').algumaCoisa
  // — só pega o caso "encadeado direto", que é o que lança exceção.
  // Uma variável guardada e checada com `if (x) x.foo` não cai aqui de propósito.
  const chainRe =
    /(?:\$\(\s*["']([a-zA-Z0-9_-]+)["']\s*\)|document\.getElementById\(\s*["']([a-zA-Z0-9_-]+)["']\s*\))\s*\.\s*[a-zA-Z_]/g;

  const missing = new Map();
  for (const m of scriptMatches) {
    const code = m[1];
    let c;
    chainRe.lastIndex = 0;
    while ((c = chainRe.exec(code))) {
      const id = c[1] || c[2];
      if (!realIds.has(id)) {
        const line = code.slice(0, c.index).split('\n').length;
        if (!missing.has(id)) missing.set(id, []);
        missing.get(id).push(line);
      }
    }
  }

  if (missing.size > 0) {
    const lines = [];
    for (const [id, occurrences] of missing) {
      lines.push(
        `  - "${id}" referenciado direto (sem checar null) em ${occurrences.length} ` +
          `ponto(s): linha(s) ${occurrences.slice(0, 8).join(', ')}` +
          (occurrences.length > 8 ? ', ...' : '') +
          ' do <script> — mas esse id não existe em nenhum elemento do HTML.',
      );
    }
    fail(
      'Referência a id inexistente em index.html',
      lines.join('\n') +
        '\n\nCada uma dessas linhas lança "Cannot read properties of null" assim\n' +
        'que o script rodar (elemento removido/renomeado no HTML mas a\n' +
        'referência no JS não acompanhou). Corrija o id, ou troque por uma\n' +
        'checagem de null como `const el = $(\'...\'); if (el) el.algumaCoisa` se\n' +
        'o elemento é opcional de verdade.',
    );
    return;
  }

  console.log('check-web-ui: OK (sintaxe do <script> válida, nenhum id órfão referenciado direto).');
}

main();
