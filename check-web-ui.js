#!/usr/bin/env node
/**
 * Guardrail de build para src/web/static/index.html.
 *
 * Roda automaticamente antes de `npm run build` (ver "prebuild" no
 * package.json) e trava o build — e por consequência trava o
 * deploy-local.ps1, que aborta se `npm run build` falhar — sempre que
 * detectar as classes de erro que já derrubaram a tela de login
 * do PACA (ou estragaram todo o texto dela) mais de uma vez:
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
 *   3. Uma `<section id="..." class="page ...">` (uma página do painel)
 *      posicionada FORA de `<main>` — por exemplo colada depois de
 *      `</script></body>` em vez de dentro de `<main>` junto das outras
 *      páginas. O JS de navegação (`goTo()`) acha e desoculta a seção
 *      normalmente (`querySelectorAll` busca o documento inteiro), mas
 *      ela não faz parte do grid de layout da página — o resultado é a
 *      tela central ficar vazia ao clicar no item do menu. Já aconteceu
 *      de verdade (tela "Ajustes de Ambiente" implementada inteira, só
 *      que colada no lugar errado do arquivo).
 *
 *   4. A mesma função (`function nome(...)`/`async function nome(...)`)
 *      declarada mais de uma vez no nível raiz do `<script>`. A segunda
 *      declaração sobrescreve a primeira silenciosamente (não lança
 *      erro), mas é um sinal forte de que um bloco inteiro foi colado
 *      duas vezes — normalmente por causa de uma sessão de IA que perdeu
 *      o fio e regerou um trecho que já tinha escrito antes. Também já
 *      aconteceu de verdade (toda a lógica da tela "Ajustes de Ambiente"
 *      apareceu duplicada, lado a lado, no mesmo arquivo).
 *
 *   5. Encoding corrompido: texto UTF-8 regravado por outra ferramenta
 *      lendo o arquivo como Windows-1252 ("dupla codificação": `Página`
 *      vira `PÃ¡gina`, `—` vira `â€”`), geralmente com BOM. A sintaxe do
 *      <script> continua válida, então NADA acima pega — o painel sobe com
 *      todos os acentos quebrados. Aconteceu 3 vezes (CHANGELOG.md no
 *      release 0.4.57; index.html duas vezes em 2026-10-29, a segunda foi
 *      parar numa instalação por deploy-local). A detecção NÃO conta letras
 *      soltas (o verificador antigo dava milhares de falsos positivos com
 *      `NÃO`, `Ú`...): relê cada linha como Windows-1252 e só acusa quando o
 *      resultado é UTF-8 válido e diferente da linha — `Página` e `NÃO`
 *      falham nesse teste (não são UTF-8 válido), `PÃ¡gina` passa. BOM no
 *      início também falha (regra do AGENTS.md: UTF-8 sem BOM).
 *
 * Isso NÃO é um linter genérico — é um teste bem específico para essas
 * classes exatas de regressão, porque cada uma já aconteceu de verdade
 * neste projeto (ver CHANGELOG.md). Não expanda este arquivo para virar
 * um linter completo; se quiser mais cobertura, use ESLint de verdade.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

// PACA_CHECK_WEB_UI_HTML só existe para testar o script de ponta a ponta com
// uma cópia adulterada; o build e o deploy sempre usam o arquivo do repositório.
const HTML_PATH =
  process.env.PACA_CHECK_WEB_UI_HTML ||
  path.join(__dirname, 'src', 'web', 'static', 'index.html');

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

// ---------- 5) Encoding: dupla codificação UTF-8 ----------
// Bytes do Windows-1252 nas posições 0x80-0x9F (o resto de 0x00-0xFF coincide
// com os 256 primeiros code points do Unicode).
const CP1252_SPECIALS = new Map([
  [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84], [0x2026, 0x85],
  [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88], [0x2030, 0x89], [0x0160, 0x8a],
  [0x2039, 0x8b], [0x0152, 0x8c], [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92],
  [0x201c, 0x93], [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
  [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b], [0x0153, 0x9c],
  [0x017e, 0x9e], [0x0178, 0x9f],
]);
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
// Linha com este marcador é ignorada (ex.: comentário que documenta mojibake).
const ALLOW_MARKER = 'check-web-ui:allow-mojibake';

/** Relê a linha como Windows-1252 e decodifica como UTF-8; null se não for possível. */
function reinterpretAsUtf8(line) {
  const bytes = new Uint8Array(line.length);
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    const b = code < 0x100 ? code : CP1252_SPECIALS.get(code);
    if (b === undefined) return null; // caractere fora do cp1252: não é dupla codificação simples
    bytes[i] = b;
  }
  try {
    return UTF8_STRICT.decode(bytes);
  } catch {
    return null; // não é UTF-8 válido: texto normal (`Página`, `NÃO`, `Ú`...)
  }
}

/** Linhas que são UTF-8 relido como Windows-1252: [{ line, text, fixed }]. */
function findDoubleEncodedLines(text) {
  const found = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, '');
    if (!/[^\x00-\x7f]/.test(line) || line.includes(ALLOW_MARKER)) continue;
    const fixed = reinterpretAsUtf8(line);
    if (fixed !== null && fixed !== line) found.push({ line: i + 1, text: line, fixed });
  }
  return found;
}

/**
 * Dado um código JS e uma lista de índices (ordenados crescente), devolve a
 * profundidade de chaves `{}` em cada um desses índices — ignorando chaves
 * dentro de comentários, strings e template literals. Não é um parser JS
 * completo (não lida com `${...}` aninhado dentro de template literal como
 * código real, por exemplo), só o suficiente para separar "declarado direto
 * no <script>" de "declarado dentro de outra função" neste arquivo.
 */
function depthAtIndices(code, indices) {
  const results = new Array(indices.length);
  let nextIdx = 0;
  let depth = 0;
  let state = 'normal'; // normal | line-comment | block-comment | squote | dquote | template
  for (let i = 0; i < code.length; i++) {
    while (nextIdx < indices.length && indices[nextIdx] === i) {
      results[nextIdx] = depth;
      nextIdx++;
    }
    const c = code[i];
    const next = code[i + 1];
    if (state === 'normal') {
      if (c === '/' && next === '/') { state = 'line-comment'; i++; continue; }
      if (c === '/' && next === '*') { state = 'block-comment'; i++; continue; }
      if (c === "'") { state = 'squote'; continue; }
      if (c === '"') { state = 'dquote'; continue; }
      if (c === '`') { state = 'template'; continue; }
      if (c === '{') depth++;
      else if (c === '}') depth--;
    } else if (state === 'line-comment') {
      if (c === '\n') state = 'normal';
    } else if (state === 'block-comment') {
      if (c === '*' && next === '/') { state = 'normal'; i++; }
    } else if (state === 'squote' || state === 'dquote') {
      if (c === '\\') { i++; continue; }
      if ((state === 'squote' && c === "'") || (state === 'dquote' && c === '"')) state = 'normal';
    } else if (state === 'template') {
      if (c === '\\') { i++; continue; }
      if (c === '`') state = 'normal';
    }
  }
  while (nextIdx < indices.length) { results[nextIdx] = depth; nextIdx++; }
  return results;
}

function main() {
  if (!fs.existsSync(HTML_PATH)) {
    // Nada a checar (ex.: rodando fora do repo fonte); não é erro.
    return;
  }
  const html = fs.readFileSync(HTML_PATH, 'utf-8');

  // ---------- 5) Encoding (roda primeiro: com o texto quebrado o resto perde o sentido) ----------
  const hasBom = html.charCodeAt(0) === 0xfeff;
  const garbled = findDoubleEncodedLines(html);
  if (garbled.length > 0 || hasBom) {
    const parts = [];
    if (garbled.length > 0) {
      parts.push(
        `${garbled.length} linha(s) com DUPLA CODIFICAÇÃO UTF-8 (texto UTF-8 relido como Windows-1252 e regravado: ` +
          '`Página` virou `PÃ¡gina`, `—` virou `â€”`). Primeiras:',
      );
      for (const g of garbled.slice(0, 6)) {
        parts.push(
          `  - linha ${g.line}: ${g.text.trim().slice(0, 90)}\n` +
            `      deveria ser: ${g.fixed.trim().slice(0, 90)}`,
        );
      }
      if (garbled.length > 6) parts.push(`  ... e mais ${garbled.length - 6} linha(s).`);
    }
    if (hasBom) {
      parts.push('O arquivo começa com BOM (EF BB BF). A regra do projeto é UTF-8 SEM BOM.');
    }
    fail(
      'Encoding corrompido em index.html',
      parts.join('\n') +
        '\n\nCausa mais comum: outra ferramenta/editor regravou o arquivo lendo UTF-8 como\n' +
        'Windows-1252. O painel sobe com todos os acentos quebrados e NADA mais acusa isso\n' +
        '(a sintaxe do <script> segue válida) — já foi parar numa instalação por deploy-local.\n' +
        'Correção: restaure a versão boa do git (`git show HEAD:src/web/static/index.html`)\n' +
        'e reaplique só as suas edições; ou reverta a regravação linha a linha (encode\n' +
        'Windows-1252 -> decode UTF-8), sem BOM. Não corrija por substituição de strings.\n' +
        `Linha que documenta mojibake de propósito? Acrescente o marcador "${ALLOW_MARKER}".`,
    );
    return;
  }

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

  // ---------- 3) Seção de página fora de <main> ----------
  const mainOpenMatch = /<main\b[^>]*>/.exec(html);
  const mainCloseIdx = html.indexOf('</main>');
  if (!mainOpenMatch || mainCloseIdx === -1) {
    fail(
      'Não encontrei <main>...</main> em index.html',
      'Esperado um único elemento <main> contendo todas as páginas (<section\n' +
        'class="page">). Se a estrutura mudou de propósito, ajuste este checker.',
    );
    return;
  }
  const mainStart = mainOpenMatch.index + mainOpenMatch[0].length;
  const mainEnd = mainCloseIdx;

  const sectionRe = /<section\s+id="([a-zA-Z0-9_-]+)"\s+class="page\b[^"]*"/g;
  const outside = [];
  let sMatch;
  while ((sMatch = sectionRe.exec(html))) {
    if (sMatch.index < mainStart || sMatch.index > mainEnd) {
      const line = html.slice(0, sMatch.index).split('\n').length;
      outside.push({ id: sMatch[1], line });
    }
  }
  if (outside.length > 0) {
    fail(
      'Seção de página fora de <main> em index.html',
      outside
        .map((o) => `  - <section id="${o.id}" class="page ...">, linha ${o.line}, está fora de <main>...</main>.`)
        .join('\n') +
        '\n\nMova essa(s) seção(ões) para dentro de <main>, junto das outras\n' +
        '<section class="page">, antes de </main>. Fora dali o goTo() ainda\n' +
        'consegue desocultar a seção (querySelectorAll busca o documento\n' +
        'inteiro), mas ela cai fora do grid de layout e a tela central fica\n' +
        'vazia — já aconteceu de verdade (tela "Ajustes de Ambiente").',
    );
    return;
  }

  // ---------- 4) Função duplicada no nível raiz do <script> ----------
  // "Nível raiz" = declarada diretamente no <script>, fora de qualquer outra
  // função/bloco (depth 0). Funções locais com o mesmo nome dentro de
  // funções diferentes (closures distintas) são normais e não devem ser
  // acusadas — por isso rastreamos profundidade de chaves de verdade
  // (ignorando chaves dentro de strings/template literals/comentários) em
  // vez de só confiar em indentação.
  const fnRe = /(?:^|[^.\w$])(?:async\s+)?function\s+([a-zA-Z_$][\w$]*)\s*\(/g;
  const fnLines = new Map();
  for (const m of scriptMatches) {
    const code = m[1];
    const matches = [];
    let f;
    fnRe.lastIndex = 0;
    while ((f = fnRe.exec(code))) {
      matches.push({ name: f[1], index: f.index + f[0].indexOf('function') });
    }
    const depths = depthAtIndices(code, matches.map((x) => x.index));
    matches.forEach((mm, i) => {
      if (depths[i] !== 0) return; // nested — closure local legítima, ignora
      const line = code.slice(0, mm.index).split('\n').length;
      if (!fnLines.has(mm.name)) fnLines.set(mm.name, []);
      fnLines.get(mm.name).push(line);
    });
  }
  const duplicated = [...fnLines.entries()].filter(([, lines]) => lines.length > 1);
  if (duplicated.length > 0) {
    fail(
      'Função declarada mais de uma vez em index.html',
      duplicated
        .map(([name, lines]) => `  - "${name}" declarada ${lines.length}x: linha(s) ${lines.join(', ')} do <script>.`)
        .join('\n') +
        '\n\nA última declaração sobrescreve as anteriores silenciosamente — sem\n' +
        'erro nenhum — mas isso quase sempre é um bloco inteiro colado duas\n' +
        'vezes por engano. Remova a(s) cópia(s) duplicada(s), mantendo só uma.',
    );
    return;
  }

  console.log('check-web-ui: OK (sintaxe do <script> válida, nenhum id órfão referenciado direto, nenhuma seção de página fora de <main>, nenhuma função duplicada, encoding UTF-8 íntegro).');
}

if (require.main === module) {
  main();
}

module.exports = { findDoubleEncodedLines, reinterpretAsUtf8 };
