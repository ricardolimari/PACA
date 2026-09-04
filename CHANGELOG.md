# Changelog

## [0.4.25] - 2026-09-01
- fix: simplifica rótulos do AppServer de compilação e lista de produção — remove caminho bin e RPO do texto visível, formato agora `serviceDisplay - nomeDoAmbiente` (ex.: `02 - TOTVS | Appserver Compila - LIMA_COMP`) (`src/web/static/index.html:1119` `getCompilaOptions` / produção)
- fix: remove palavra `Ambiente:` do rótulo de compila/produção — troca ` - Ambiente: ENV` por ` - ENV` (`src/web/static/index.html:1127`)
- feat: adiciona etiqueta de ambiente (Produção/Homologação/Desenvolvimento) por serviço — `ENV_TAG_OPTIONS`, `envTagSort`, ordenação Produção → Homologação → Desenvolvimento, pills coloridas e `dash-tag-summary` no dashboard (`src/web/static/index.html`)

## [0.4.26] - 2026-09-01
- fix: garante remoção completa da entrada em "Programas e Recursos" ao desinstalar — `Section "Uninstall"` agora usa `SetRegView 64` + `DeleteRegKey` nas duas visões (64/32), corrige `Pop $0` faltante após `nsExec` do `remove-service.cmd`, adiciona fallback `sc.exe stop/delete PACA` e garante que `DeleteRegKey HKLM "...\Uninstall\PACA"` sempre execute mesmo se serviço já não existir ou `nssm.exe` estiver ausente (`build-installer/paca.nsi:226`)
- fix: adiciona espaço após vírgula na lista de ambientes múltiplos — `App_Environment` com `LIMA_EXCLUSIVO,COMPILA` agora exibido como `LIMA_EXCLUSIVO, COMPILA` (`src/protheus/protheus-environment.ts:132` / `src/web/static/index.html:3244`)
- fix: corrige classificação appserver vs dbaccess quando ini tem seção DBAccess embutida — `inferTypeFromDocument()` agora só classifica como `dbaccess`/`license` quando não há marcadores de AppServer (`src/protheus/discovery.service.ts:54`)
- fix: diagnóstico e correção de AppServer não detectado na varredura — trata BOM UTF-8 (`src/protheus/ini-file.ts:53`), normaliza `Service Name` com `trim()` e detecção case-insensitive de `[Service]` (`src/protheus/discovery.service.ts:110`), robustece `resolveServiceByPath` para `PathName` com argumentos `-config:` e bin compartilhado com checagem por delimitador `\` (`src/protheus/sc.service.ts:70`)
- fix: corrige `Cannot find module 'uuid'` no serviço recém-instalado — `build-installer/sync-installer-deps.ps1` + `deploy-local.ps1` garantem duas cópias sincronizadas de `node_modules` via `package.json` (`build-installer/content/app/node_modules` e `C:\Program Files\PACA\app\node_modules`)
- feat: redesenha navegador embutido com visual estilo Explorer do Windows — sidebar Este Computador/drives/atalhos PACA, breadcrumb clicável, navegação histórico, ícones SVG (`src/web/static/index.html`)
- fix: indica pastas sem permissão no navegador embutido (ícone 🔒, texto acinzentado) em vez de sumirem silenciosamente (`src/web/fs.controller.ts`)
- fix: atualiza dropdown de compila automaticamente após salvar pastas em Configurações — `savePastasUnificado()` agora chama `fillRpoEnvSelect()` com `getCompilaOptions()` preservando seleção existente, sem precisar escanear em outra página (`src/web/static/index.html:3182` / `3076`)

## [0.4.28] - 2026-09-02
- fix: lista de produção inclui qualquer ambiente com RPO, não só type=appserver — critério trocado de `type === 'appserver'` para presença de `rpoEnvironments.length > 0` (SourcePath), inclui REST/portal/etc. com RPO próprio e exclui License/DBAccess/TSS sem RPO (`src/web/static/index.html:3258`)
- fix: corrige mojibake no instalador NSIS ("instalaÃ§Ã£o" / "serÃ¡") — regrava `build-installer/paca.nsi` como UTF-8 com BOM com `Unicode true` na primeira linha, para que o `makensis` interprete acentos diretamente no script sem correções string-por-string; `makensis` agora loga `(UTF8)` e todas as telas (boas-vindas, licença, escolha de pasta, porta, instalação) exibem acentos corretos (`build-installer/paca.nsi:1`)

## [0.4.29] - 2026-09-03
- feat: diferencia RPO principal (com histórico versionado) de secundários (sobrescrita direta) — Configurações ganha seleção rádio para marcar qual appserver é Principal entre os de produção; promoção cria pasta versionada só para o principal e secundários com mesmo SourcePath são reapontados sem cópia extra (Cenário A), secundários com SourcePath distinto são sobrescritos diretamente (sem pasta versionada) após checagem de divergência; rollback do principal sobrescreve secundários do Cenário B com conteúdo histórico; manifest estende `primaryProdIni`/`secondaryOverwrites` e restarts cobrem secundários (`src/protheus/rpo-deploy.service.ts:25` / `src/web/rpo.controller.ts:88` / `src/web/static/index.html:3255`)

 ## [0.4.30] - 2026-09-04
- fix: melhora textos da seção de compilação, troca radio por toggle switch exclusivo — "Destino — os arquivos appserver.ini..." trocado por "Marque aqui os RPOs de destino que serão atualizados ao compilar e aplicar um patch." e adicionado hint "Marque qual é o RPO Principal — o ambiente onde os usuários se conectam..."; coluna Principal agora usa toggle switch (`.paca-toggle`) com seleção exclusiva entre todas as listas (produção + ambientes no mesmo serviço do compila), reaproveitando paleta `--accent`/`--panel-2` sem nova dependência; persistência via `primaryProdIni` mantida (`src/web/static/index.html:327` / `989` / `3294`)
  - fix: separa mensagens de destino e principal em colunas lado a lado — `field-hint` de destino à esquerda e hint do Principal à direita dentro de `.field-hint-row` (grid 1fr 1fr, empilha em <640px), reaproveitando estilo `field-hint` existente (`src/web/static/index.html:327` / `991`)
  - fix: corrige feedback e estado travado dos 4 botões Salvar em Configurações — `showSaveResult` faltava `modal.classList.remove('hidden')` (raiz do "clico e nada acontece" e botão apagado); `savePastasUnificado` agora usa `try/finally` para sempre reabilitar botão e `hideProgress`, sucesso vira toast simples "Pastas salvas com sucesso." (sem popup) e campo vazio é silenciosamente ignorado (sem destaque de erro); `savePipeline`/`saveConexao`/`saveFerramentas` ganham `disabled`+`try/finally` e toast de sucesso, popup só em erro real; verificado via DevTools sem pageerror e botão volta ao normal sem F5 (`src/web/static/index.html:1390` / `2981` / `3510` / `3561` / `3589`)

 ## [0.4.31] - 2026-09-04
- fix: remove License Server da lista de produção, mantém Rest — filtro de "Produção (appservers)" agora exige `sourceLabel === 'Bin'` e `rpoEnvironments.some(r=>r.sourcePath.trim()!=='')`, excluindo License/DBAccess/TSS mesmo quando têm SourcePath (caso real: `C:\TOTVS\License\data\apo\`) e mantendo Rest/portal com RPO próprio (corrige regressão do fix 0.4.28) (`src/web/static/index.html:3286`)

  ## [0.4.32] - 2026-09-04
  - fix: centraliza textos verticalmente e melhora contraste de texto secundário — `.field-hint-row` ganha `align-items: center` para alinhar "Marque aqui os RPOs de destino..." (1 linha) com "Marque qual é o RPO Principal..." (2 linhas); `--muted`/`--faint`/`--neutral` ajustados nos dois temas via variáveis centralizadas (`:root` escuro `#cbd5e1`/`#94a3b8`, claro `#475569`/`#64748b`) para contraste WCAG AA confortável sem tocar `--accent`/`--warn`/`--critical`/`--ok` (`src/web/static/index.html:32` / `89` / `327`)
  - fix: remove caixa-alta do subtítulo da logo e destaca iniciais em negrito — `.brand .tag` perde `text-transform: uppercase`/`letter-spacing 0.04em`, passa a `none`/`0.02em`, e cada inicial de "Protheus Administration & Control Agent" ganha `<strong>` com `font-weight:700` e `color:var(--text)` (`src/web/static/index.html:156` / `681`)

## [0.4.27] - 2026-09-01
- fix: revisao geral de toasts, aparecem so em acao explicita relevante — remove "Selecionado: ..." (campo ja e confirmacao visual), silencia etapas internas de savePastasUnificado (progress/escaneando/dbaccess adicionado) mantendo so popup final, silencia intermediarios de scanAll/bulk/rpoDeploy e sucessos ja cobertos por popup (Pipeline/Conexao/Ferramentas), mantem todo erro e acoes pontuais (start/stop/restart, patch, rollback, agendamento) — `src/web/static/index.html`
- fix: silencia toasts da rotina automática de inicialização (init/scan) — setStatus ganha flag {silent:true} (erros ainda aparecem), auto-scan mostra no máximo um resumo único "Ambientes carregados: N encontrado(s)" em vez de 7-8 balões empilhados
- style: reverte visual para estado pre-skills, preserva funcionalidades — restaura :root (cores #2dd4bf, radius 10/14/20, shadows, espaços) e densidade base (body 14px/236px/radial, main 22/30/40, config-section 28px/16px) mantendo toast, popups dos 4 Salvar, trava concorrente e histórico de RPO
- style: repaginada anti-ui-slop (contrato teal #14B8A6 + slate-950, mono JetBrains Mono, trilho de severidade) — remove gradientes/shadows/lifts decorativos, densifica tabelas/painéis, hierarquia primária única no hero (Escanear tudo sólido), sidebar flat com rail teal, stat-cards sem tint — backup em `.backup-repaginada-20260830/` para rollback
- fix: remove linguagem de pendência do reinício opcional (hot patch neutro) e confirma escopo do restart apenas para appservers — pill "reinício pendente" (vermelha) agora "Aplicado (sem reinício)" (neutra), textos de confirmação/status/notificação neutralizados, dashboard não conta hot patch como pendência, botão Reiniciar agora mantido
- fix: trava deploy concorrente, corrige Failed to fetch, esconde painel de resultado por padrão — deploy agora dispara em background (resposta rápida, polling de log, sem manter conexão aberta minutos), trava global (409) para qualquer nova aplicação enquanto houver deploy em andamento (inclui restarts), agendamento adiado 5min com auditoria, painel Saída/Resultado recolhido em <details> e limpo ao iniciar
- fix: exibe histórico de versões de RPO para rollback na tela Patch — corrige listManifests (duplo prefixo rpo_) e mescla pastas físicas em disco (robustez mesmo sem manifest), histórico carrega automaticamente para ambiente ativo
- fix: reverte mecanismo de serviço de PACAService.exe (wrapper C#) para NSSM — corrige falha silenciosa de inicialização, restaura logs claros em logs/paca.out.log e AppEnvironmentExtra com PACA_HOST
- fix: corrige DisplayName do serviço Windows de "Assistant" para "Agent" (PACA - Protheus Administration & Control Agent) no binário PACAService.exe e no instalador (NSIS + sc config)
- fix: adiciona espera com retry (até 60s, a cada 2-3s) após reinício do compila antes de validar/aplicar, evita race 'Server returned a non numeric value' quando o AppServer ainda não está pronto para TDS
- feat: simplifica conexão do compila (auto host/porta), evita pedir senha já salva
- fix: corrige limpeza prematura do upload no deploy de RPO quando há divergência compila/produção — mantém diretório temporário enquanto aguarda confirmação (cloneCompila) e só limpa após sucesso/falha/cancelamento explícito (via /api/rpo/upload/cleanup)
- feat: simplifica seção Pastas em Configurações, remove abas, unifica botão Salvar e move Includes para Definição de Pastas do Ambiente
- fix: ajustes de UI e bug de persistência em Configurações — remove textos/includes hint, remove campo Pasta apo, popup para resultado de Salvar, corrige carregamento de Includes no F5, ajusta espaçamentos e fundo das seções
- fix: corrige tela inicial e Ambientes vazios no F5 — isola fetch /api/rpo/config em try/catch próprio após preenchimento dos campos e corrige crash em scan()/scanSpecial() por elementos inexistentes (scan-btn etc.) que abortava a varredura automática do init()
- feat: tema Claro como padrão no primeiro acesso (antes Escuro)
- fix: Ambientes não atualizava status após parar/iniciar — adiciona re-render garantido em executeAction e corrige cores (Em Execução agora verde/ok com linha ok, Parado vermelho)
- style: remove barra (form-row) do botão Salvar em Configurações > Definição de Pastas do Ambiente
- style: remove bloco "RPOs detectados / Descobrir RPOs" da página Configurações
- feat: mantém página atual após F5 (hash + localStorage) em vez de voltar sempre ao Início
- feat: "Atividade recente" exibe nome em português (ex.: "Parou o serviço" em vez de "environments.stop")
- feat: Auditoria também exibe nomes em português
- refactor: Configurações com Salvar por seção (Pipeline/Conexão/Ferramentas) e remoção do botão geral "Salvar configuração Patch"
- style: Configurações renomeia "2. Pipeline de Patch"→"Definições de Compilação", "3. Conexão TDS"→"Conexão Protheus", "Usuário/Senha TDS"→"Usuário/Senha Protheus"
- style: Conexão Protheus junta Usuário/Senha no mesmo bloco e iguala estilo do campo senha ao de usuário
- fix: popup de Pastas com cores por status (ok/warn/error) e textos claros; demais Salvamentos agora exibem popup de sucesso/erro
- fix: Agendamentos atualiza status do serviço automaticamente após execução (polling a cada 10s + refresh silencioso)
- fix: "Com pendência" atualiza em tempo real durante reinício agendado (polling de serviços a cada 5s enquanto houver warn/pending)
- fix: Atividade recente exibe mais ações (scan/discover/rpo.config) e até 12 itens, sem espaço vazio
- fix: seletor de patch usa seletor nativo (multi-arquivo) enviando caminhos completos ao servidor — evita "Arquivo não encontrado"
- fix: selecao de arquivo via upload real, remove dependencia de caminho de disco
- feat: padroniza feedback em popup nos 4 botões Salvar de Configurações — generaliza showPastasResult para showSaveResult reutilizável (usada pelos 4 botões), mantém setStatus em paralelo e corrige exibição do modal (modal.classList.remove hidden)
- feat: substitui linha de status fixa por notificações toast — remove #status do topo, cria #toast-stack fixo canto inferior direito (empilhadas, desaparecem sozinhas: 4s neutro/ok, 6s warn, 7s error), cores por severidade, persiste entre páginas sem ficar grudada
 - feat: suporta múltiplos ambientes/RPOs dentro de um único appserver.ini para seleção de compila — descoberta expande seções com SourcePath (`ProtheusEnvironment.rpoEnvironments`), dropdown de compila lista cada combinação serviço×ambiente (`service — Ambiente ENV (RPO: ...)` com flag [padrão]), novo campo `compilaEnvironment` em `RpoConfig` com fallback para `App_Environment`/primeira seção (compatível com configs antigas), `resolveCompila` usa ambiente escolhido para hash/divergência e `advpls` conecta no ambiente certo (`buildScript` com `environment=ENV`)
 - fix: corrige `robocopy código 9` no deploy-local — move `sc.exe stop PACA` para antes de qualquer cópia (`[2/6]`), sincronização de `node_modules` (`[3/6]`) e `dist` (`[4/6]-[5/6]`) agora ocorrem com serviço parado, evita travamento de `better-sqlite3` em uso; corrige encoding UTF-8 do script (BOM + `[Console]::OutputEncoding = UTF8` + `chcp 65001`) eliminando `SincronizandÃ¡`/`cÃ³digo` (`deploy-local.ps1:1`)

## v0.3.4
- Ponto de partida do changelog — histórico anterior consolidado no git log
