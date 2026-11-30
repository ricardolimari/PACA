import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Travas estáticas dos erros de tela que já aconteceram de verdade (index.html é um único <script>
 * inline, difícil de cobrir com teste de execução). Cada caso aponta o incidente que protege.
 */
const html = readFileSync(join(__dirname, 'static', 'index.html'), {
  encoding: 'utf-8',
}).replace(/\r\n/g, '\n');

function between(start: string, end: string): string {
  const i = html.indexOf(start);
  expect(i).toBeGreaterThan(-1);
  const j = html.indexOf(end, i + start.length);
  expect(j).toBeGreaterThan(i);
  return html.slice(i, j);
}

describe('index.html — regressões de tela', () => {
  it('Salvar pastas não relê a tela para gravar o RPO (apagava o compila quando a varredura falhava)', () => {
    const save = between(
      'async function savePastasUnificado()',
      'async function scanAll(opts)',
    );
    expect(save).not.toContain('collectRpoConfig()');
    expect(save).toContain('config: { includesDir: incPath }');
    // varredura que falha ou volta vazia não zera a lista de serviços
    expect(save).toContain('A lista de serviços foi mantida');
    expect(save).toContain('pasta não informada');
    // depois de um problema no bin, a varredura geral não rescaneia o bin (zeraria a lista)
    expect(save).toContain('scanAll({ skipBin: binProblem })');
  });

  it('Salvar pastas dá um só feedback (popup), sem toast repetido', () => {
    const save = between(
      'async function savePastasUnificado()',
      'async function scanAll(opts)',
    );
    expect(save).not.toContain("setStatus(body, variant === 'warn'");
    expect(save).not.toContain("setStatus('Nada a salvar");
  });

  it('sessão expirada no deploy não vira "Deploy falhou" e fecha a confirmação presa sob o login', () => {
    const core = between(
      'async function rpoDeployCore(opts)',
      'function extractDeploySummary',
    );
    expect(core).toContain("showAuthOverlay('login')");
    expect(core).toContain('Sua sessão expirou');
    const expired = between(
      'function handleSessionExpired()',
      'function applyPermissionStyle',
    );
    expect(expired).toContain("'confirm-cancel'");
  });

  it('sem sessão (ou com senha provisória) o painel não chama a API pela rede', () => {
    const wrapper = between(
      'window.fetch = function pacaFetch',
      'function canPerm(',
    );
    expect(wrapper).toContain("code: 'PASSWORD_CHANGE_REQUIRED'");
    expect(wrapper).toContain('Sessão expirada.');
    expect(wrapper).toContain("url.indexOf('/api/auth/') >= 0");
  });

  it('acompanhamento do deploy para sem veredito quando a sessão cai', () => {
    expect(html).toContain('if (busy === null) { sessionLost = true; break; }');
    expect(html).toContain('(busy && busy.statusCode === 401)');
  });

  it('menus de páginas que o perfil não usa ficam escondidos por permissão', () => {
    expect(html).toContain(
      '<button class="nav-item" data-page="config" data-require="config.manage">',
    );
    expect(html).toContain('data-page="dbclone" data-require="dbclone.run"');
    expect(html).toContain(
      "if (page === 'config' && !canPerm('config.manage')) page = DEFAULT_PAGE;",
    );
  });

  it('tema escuro é o padrão e a Auditoria vira cartões no celular', () => {
    expect(html).toContain("applyTheme(saved === 'light' ? 'light' : 'dark')");
    expect(html).toContain('table.sched tr { display: block;');
  });

  it('serviço que o Windows não para: alerta culpa o Windows, vale para parar/reiniciar/em massa e para deploy em andamento', () => {
    expect(html).toContain('O Windows não encerrou o serviço');
    expect(html).toContain('O Windows não conseguiu encerrar ');
    expect(html).toContain("'Sim, encerrar à força'");
    // individual, em massa e decisão pendente do deploy (status.pendingStuck)
    expect(html).toContain('else if (data && data.stuck)');
    expect(html).toContain('void offerForceKill(stuckList, action)');
    expect(html).toContain('void handlePendingStuck(st.pendingStuck)');
    expect(html).toContain('/force-kill-decision');
    expect(html).toContain("thenStart: action === 'restart'");
  });

  it('include faltando: só o popup (sem caixa vermelha no Resultado, banner nem toast de falha)', () => {
    expect(html).toContain('function hasMissingIncludes(result)');
    // laço de acompanhamento, resposta síncrona e retomadas tratam missingIncludes antes de pintar a falha
    expect(html).toContain('if (hasMissingIncludes(lastResultFull)) {');
    expect(html).toContain('if (hasMissingIncludes(data)) {');
    expect(html).toContain('} else if (hasMissingIncludes(last.result)) {');
    expect(html).toContain('rok === false && hasMissingIncludes(last.result)');
    // o ramo "com include faltando" não pinta falha: vai de clearDeployResult() direto ao popup
    const branch = between(
      'if (hasMissingIncludes(lastResultFull)) {',
      '} else {',
    );
    expect(branch).toContain('clearDeployResult();');
    expect(branch).not.toContain('renderResultSummary');
    expect(branch).not.toContain('setStatus');
  });

  it('multiusuário: popup/resultado de deploy só aparece para quem iniciou (retomada ignora operação de outro usuário)', () => {
    expect(html).toContain('function isForeignOp(actor)');
    // retomada após F5 / watcher global: dono vem de busyActors
    expect(html).toContain(
      'const foreign = isForeignOp(busyData.busyActors && busyData.busyActors[env]);',
    );
    // outro usuário: só a barra de progresso; sem resultado/histórico ao terminar
    expect(html).toContain('if (foreign) { hideProgress(); return; }');
    expect(html).toContain("if (!foreign) setStatus(opLabel + ' em andamento");
    // retomada ociosa pelo último resultado: dono vem de last.actor
    expect(html).toContain('if (isForeignOp(last.actor)) return false;');
    // sem sessão carregada nunca consome o marcador nem mostra o resultado
    expect(html).toContain('if (!AuthSession) return; // sem sessão');
  });

  it('"Deploy concluído" não repete: a retomada fica quieta enquanto o deploy desta aba é acompanhado, e toast igual em 8 s vira um só', () => {
    expect(html).toContain('let deployCoreRunning = false;');
    expect(html).toContain('if (deployCoreRunning) return;');
    // opResumeIdle e resumeDeployWatch
    expect(
      html.split('if (deployCoreRunning) return;').length - 1,
    ).toBeGreaterThanOrEqual(2);
    expect(html).toContain('Date.now() - __lastToast.at < 8000');
  });

  it('tarefa em andamento: alerta antes das confirmações e 409 do servidor vira o mesmo alerta', () => {
    expect(html).toContain('async function guardIdle()');
    expect(html).toContain("fetch('/api/activity')");
    expect(html).toContain("d.code === 'TASK_IN_PROGRESS'");
    expect(html).toContain('Há uma tarefa em andamento');
    // pontos de entrada que dependem dos serviços
    for (const fn of [
      'async function runAction(serviceName, action) {',
      'async function bulkActionCore(action) {',
      'async function exclusiveToggle() {',
      'async function rpoRestartCore(stamp) {',
      'async function rpoRollbackCore(stamp) {',
      'async function rpoDefragFlow() {',
      'async function objRemoveFlow() {',
    ]) {
      const i = html.indexOf(fn);
      expect([fn, i]).not.toEqual([fn, -1]);
      expect([fn, html.slice(i, i + 700).includes('guardIdle()')]).toEqual([
        fn,
        true,
      ]);
    }
    expect(html).toContain(
      'if (!(opts && opts.resume) && !(await guardIdle())) return;',
    );
  });

  it('botão do Modo Exclusivo segue o estado real (pendingStopped) e é atualizado após ações de serviço', () => {
    expect(html).toContain('data.pendingStopped');
    expect(html).toContain("' parado(s))'");
    const states = between('async function refreshStates()', 'Página Inicial');
    expect(states).toContain('refreshExclusiveStatus()');
  });

  it('modal de RPOs fora de sincronia é largo e as colunas de valor não quebram no meio da palavra', () => {
    expect(html).toContain(
      '#confirm-modal.wide .modal-box { width: min(920px, 94vw); }',
    );
    expect(html).toContain(
      '#confirm-modal.wide table.sched th:nth-child(n+2), #confirm-modal.wide table.sched td:nth-child(n+2) { white-space: nowrap; }',
    );
    expect(html).toContain("modal.classList.toggle('wide', !!wide);");
    expect(html).toContain('wide: true,');
    // os dois pontos que abrem a confirmação repassam a opção
    expect(html.split('wide: view.wide').length - 1).toBe(2);
  });

  it('confirmações com a tabela Serviço/Ambiente (aplicar patch e afins) usam a caixa larga', () => {
    expect(html).toContain(
      'wide: dests.length > 0, // tabela Serviço/Ambiente',
    );
    expect(html).toContain('okLabel: o.okLabel, wide: dests.length > 0 });');
  });

  it('"RPOs separados detectados": caixa do tamanho da lista e ambiente + serviço na mesma linha', () => {
    expect(html).toContain('<span class="nowrap-line"><strong>');
    expect(html).toContain('fit: true, // caixa do tamanho da lista');
    expect(html).toContain(
      '#confirm-modal.fit .modal-box { width: fit-content;',
    );
    expect(html).toContain(
      '#confirm-modal.wide .nowrap-line, #confirm-modal.fit .nowrap-line { white-space: nowrap; }',
    );
  });

  it('só quem edita configuração grava as pastas de DBAccess/TSS (varredura do login do operador dava 403)', () => {
    expect(
      html.match(
        /if \(!canPerm\('config.manage'\)\) return Promise.resolve\(\);/g,
      ),
    ).toHaveLength(2);
  });
});
