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

  it('só quem edita configuração grava as pastas de DBAccess/TSS (varredura do login do operador dava 403)', () => {
    expect(
      html.match(
        /if \(!canPerm\('config.manage'\)\) return Promise.resolve\(\);/g,
      ),
    ).toHaveLength(2);
  });
});
