# AGENTS.md

PACA — Protheus Administration & Control Agent. NestJS (v11) app that runs on a Windows server as an NSSM service, discovers Protheus environments from INI files, controls Windows services via `sc.exe`, deploys RPOs, applies patches, schedules operations, and audits everything into SQLite. Web panel bound to `0.0.0.0:<port>` (default 1010) — accessible from other machines on the network, not just localhost. Remote access (phone, other PCs on the LAN) is a real, intended use case.

## Commands

```bash
npm run start:dev      # dev (watch)
npm run build          # nest build -> dist/
npm run start:prod     # node dist/main
npm run lint           # eslint WITH --fix (type-checked config)
npm test               # unit tests (jest, src/**/*.spec.ts)
npm run test:e2e       # e2e (test/jest-e2e.json, test/app.e2e-spec.ts)
npm run sync:installer-deps  # sincroniza package.json/node_modules com build-installer/content/app
npm run build:installer      # build + sync + makensis
```

## Platform / runtime constraints

- **Windows-only, service context.** The code shells out to `sc.exe`, `powershell.exe`, and NSSM. Service states come from `sc query` output (numeric codes; 1056/1062 = already running/stopped are treated as success, 1060 = not found).
- **Protheus INI files are CP1252-encoded, not UTF-8.** Use `IniFile` / `iconv-lite` (`src/protheus/ini-file.ts`). When rewriting INIs (e.g. `RpoDeployService.rewriteIniValue`), write CP1252 — never UTF-8.
- **Parsing de `.ini` deve ser case-insensitive para nomes de seção e de chave.** Clientes reais usam `[Service]`, `[SERVICE]`, `[service]` e `Name=`/`NAME=`/`DisplayName=`/`displayname=` de forma inconsistente — o parser precisa normalizar para minúsculas na comparação, mantendo o valor original para exibição. Isso é o comportamento correto do formato INI, não uma correção especial.
- **Nome de serviço pode vir em formato alternativo.** Além de `[Service] Name=`/`DisplayName=`, alguns papéis (ex.: o "broker"/balanceador de conexão) declaram o nome via chaves com nome próprio `SERVICE_NAME=`/`SERVICE_DISPLAY_NAME=`, que podem estar dentro de **qualquer seção** do arquivo (ex.: `[BALANCE_HTTP]`), não só uma seção chamada "Service". Busque esse padrão em todo o arquivo, não só dentro de `[Service]`. Valores entre aspas duplas devem ter as aspas removidas ao extrair.
- **Não confie em nome de arquivo ou de seção para classificar o papel de um appserver** (compila, produção, rest, etc.) — nomenclatura varia livremente entre clientes (`MeuRH`, `taf`, `wf`, `job_klass`, `red app mnt`...). Use sinais estruturais do `.ini` (presença de `SourcePath`, `[HTTPREST]`, `[TCP]`) em vez de nome.
- **Config via env** (`src/config/paca.config.ts`): `PACA_PORT` (default 1010), `PACA_DATA_DIR` (default `%PROGRAMDATA%\PACA`), `PACA_DB_PATH`. SQLite (better-sqlite3, WAL) lives at `paca.db` under data dir; tables auto-migrate on startup.
- **Seleção de pasta sempre usa o navegador de arquivos embutido do PACA** (`/api/fs/list`, modal "Navegar no servidor") — nunca tenta o seletor nativo do Windows primeiro. O seletor nativo (`NativePickerService`/`pick.native.ps1`) foi removido do fluxo de pasta porque falha de forma inconsistente quando o PACA roda como serviço sem sessão interativa (códigos de erro 1, 4, etc.) — em vez de tentar e cair num fallback com mensagem de falha visível, o navegador embutido é sempre o caminho direto, com comportamento idêntico local ou remoto.
- **Seleção de arquivo (patch/fonte) sempre usa upload real do navegador** (`multipart/form-data` para `/api/rpo/upload` ou endpoint equivalente) — nunca depende de obter um caminho de disco do lado do cliente. Isso funciona local ou remotamente (celular, outro PC), porque transfere o conteúdo do arquivo, não um caminho.
- **Limitação de acesso a pastas de perfil de usuário.** O serviço PACA roda como `LocalSystem` e **não tem permissão de leitura** em pastas dentro de perfis de usuário específicos (`C:\Users\<usuario>\OneDrive`, `Documentos`, `Desktop`, etc.). O navegador embutido não tenta contornar a permissão — pastas sem acesso aparecem na lista com indicação visual de bloqueio (ícone 🔒, tooltip) em vez de sumirem silenciosamente. Para caminhos que o PACA precisa acessar (ex.: pasta de Includes), oriente o uso de um caminho fora do perfil de usuário (ex.: `C:\TOTVS\...`, `C:\Includes`).
- App serves `src/web/static/index.html`; source fallback path is used if `dist/web/static` is absent.

## Modelo de domínio — conceitos específicos do PACA

- **Compila vs Produção**: patch/fonte é sempre validado e aplicado primeiro no ambiente de **compila**, nunca direto em produção. Produção só é promovida (RPO reapontado via `SourcePath`) depois de validado.
- **Múltiplos ambientes por `.ini`**: um único `appserver.ini` pode conter várias seções de ambiente (cada uma identificada por ter `SourcePath=`), cada uma com seu próprio RPO — mesmo processo físico/porta pode servir RPOs diferentes dependendo do nome de ambiente usado na conexão. O seletor de compila deve enumerar **todos** os ambientes de **todos** os `.ini` do sistema (não filtrar por nome de arquivo) e deixar o usuário escolher — nunca adivinhar automaticamente qual é "o real".
- **Ambiente-irmão do compila**: quando o ambiente escolhido como compila compartilha o mesmo `.ini`/serviço físico com outro ambiente (ex.: `P12_PROD_COMPILA` e `P12_PROD_EXCLUSIVO` no mesmo arquivo), esse outro ambiente aparece como opção extra de destino de produção — mesmo não sendo o ambiente padrão daquele `.ini`. Reiniciar um implica reiniciar o outro junto (mesmo processo físico).
- **RPO Principal vs Secundário**: cliente pode escolher, appserver por appserver de produção, um como **Principal** (mantém histórico versionado com data/hora, rollback por versão) e os demais como **Secundários**. Secundário com `SourcePath` igual ao Principal não precisa de cópia nenhuma (já está automaticamente atualizado). Secundário com `SourcePath` diferente é sobrescrito diretamente a cada promoção, sem gerar histórico próprio — rollback do Principal também reverte os Secundários com o conteúdo da versão revertida.
- **Lista de "Produção (appservers)"**: filtro é sempre "tem `SourcePath` própria" — nunca filtrar por campo `type` (`appserver`/`dbaccess`/`rest`), que serve só para exibição em outras telas e já causou bugs reais de exclusão indevida (Rest, appserver com `[DBAccess]` embutido).
- **"Broker"** é um papel de infraestrutura do Protheus (balanceador de conexão entre appservers "slave") — usa formato de config próprio (`[BALANCE_HTTP]`), não executa/serve RPO como um appserver comum. Não precisa ser tratado como alvo de patch/promoção.
- **Nunca redistribuir binário proprietário de terceiro.** O PACA não deve hospedar, baixar automaticamente, nem servir cópias de executáveis/binários da TOTVS a partir de infraestrutura própria — isso excede a licença de uso do cliente e cria risco jurídico real, especialmente relevante por ser um produto comercial vendido a múltiplos clientes. Funcionalidades de "atualização" devem sempre operar sobre um binário que o próprio cliente já obteve pelo canal oficial dele.

## Architecture

- `src/web/` — REST controllers (`web.module.ts`), all Nest modules listed there.
- `src/protheus/` — domain: `discovery.service.ts` (finds INIs), `ini-file.ts` (CP1252 parse), `sc.service.ts` (service control), `rpo-deploy.service.ts` (the biggest god-node: deploy/rollback/manifests/compila/principal-secundario — cresceu bastante, candidato a refatoração futura via skill `improve-codebase-architecture` se ficar difícil de manter), `notify.service.ts`.
- `src/persistence/` — `database.service.ts` (SQLite + migration), `audit-log.service.ts`, `schedule.repository.ts`, `settings.repository.ts`.
- `src/daemon/resident.service.ts` — polls due schedules every 30s and executes `rpoDeploy` / `patch` / `start` / `stop` / `restart`.
- `src/agent/` — **multi-servidor**: o mesmo app roda em dois modos. **Principal** (padrão): painel + login; cadastra servidores remotos (`/api/agents`, `agents.list` + `agents.token.<id>` em settings) e repassa `/api/remote/<id>/<resto>` ao agente como `/api/<resto>` (`remote-proxy.controller.ts`), trocando a sessão pelo token dele — a tela inteira opera o servidor escolhido sem duplicar rota (no `index.html`, `window.fetch` reescreve `/api/...` com o servidor ativo; `/api/auth`, `/api/agents`, `/api/health` e `envTheme.*` ficam sempre locais). A permissão do proxy é a do caminho no servidor remoto (`unwrapRemotePath` no `AuthGuard`). **Agente** (`PACA_MODE=agent` no ambiente do serviço NSSM, ex.: `nssm set PACA AppEnvironmentExtra PACA_MODE=agent`): sem painel nem login; só atende `Authorization: Bearer <token>` (token gerado no 1º boot em `agent-token.txt` da pasta de dados, legível só por SYSTEM/Administradores; apagar o arquivo e reiniciar troca o token; `PACA_AGENT_TOKEN` fixa um). `/api/health` é o único endpoint público do agente. Instalador próprio: `build-installer/paca-agent.nsi` → `INSTALADOR\PACA-Agent-Setup-<versão>.exe` (`npm run build:installer:agent`; serviço NSSM `PACA-Agent`, pasta `Program Files\PACA-Agent`, dados em `%PROGRAMDATA%\PACA-Agent`, regra de firewall "PACA Agent" com `remoteip` do principal quando informado, scripts `install-agent-service.cmd`/`remove-agent-service.cmd`; no fim lê o `agent-token.txt` — o instalador roda como Administrador — e mostra o token numa tela copiável). Instalação independente do PACA principal: os dois coexistem na mesma máquina.
- Runtime deps: `better-sqlite3`, `iconv-lite`, `ini`, `systeminformation`, `uuid`, Nest core. Don't add heavy deps casually — e quando adicionar, ver seção "Dependências" abaixo, elas não chegam na instalação real só por copiar `dist/`.

## Notificações (toast) — quando usar

- Toast aparece **só** para ação explícita do usuário que não tenha outro feedback visível (iniciar/parar/reiniciar serviço, erro em qualquer lugar do sistema).
- **Nunca** para etapas intermediárias de um fluxo automático ou de um fluxo maior que já tem seu próprio resumo final (popup, log, lista atualizada) — ex.: os passos internos de varredura disparados por um botão "Salvar" não devem gerar toast próprio, só o popup de resultado final.
- Se uma ação já é visualmente óbvia pelo resultado na tela (campo preenchido, item na lista), não precisa de toast confirmando o óbvio.

## Installer / versioning

- Version is **duplicated**: `package.json` **and** `build-installer/paca.nsi` `DisplayVersion` (+ `OutFile`) **and** `build-installer/paca-agent.nsi` (`DisplayVersion` + `OutFile`) **and** `build-installer/content/app/package.json`. Bump all four on release.
- Installer build is **not** an npm script by default — use `npm run build:installer` (build + sync + makensis) para garantir consistência.
- **Encoding do instalador NSIS (`build-installer/paca.nsi` e `build-installer/paca-agent.nsi`):** arquivo **obrigatoriamente** salvo como **UTF-8 com BOM** e com `Unicode true` como **primeira linha**. Verificação: `makensis` deve logar `Processing script file: "paca.nsi" (UTF8)` — se logar `(ANSI)`, o BOM foi perdido. `license.txt` (via `MUI_PAGE_LICENSE`) segue a mesma regra quando tiver acento. Com isso configurado corretamente, texto novo com acento funciona automaticamente, sem correção string-por-string.
- **Desinstalador deve sempre remover a entrada de "Programas e Recursos"**, mesmo que passos anteriores (parar serviço, remover do NSSM) falhem — a limpeza de `DeleteRegKey HKLM "${UNINST_KEY}"` (nas duas views, `SetRegView 64` e `SetRegView 32`) deve rodar incondicionalmente, sem `Abort` em caso de erro de passos anteriores. Use `nsExec::ExecToLog` + `Pop $0` (ignorando o código) para os passos de limpeza de serviço/firewall, não deixe uma falha ali interromper a limpeza do registro.
- **Dependências — duas cópias independentes que desincronizam sozinhas:** `build-installer/content/app/node_modules` (fonte do instalador) **e** `C:\Program Files\PACA\app\node_modules` (instalação viva). Corrigir uma não corrige a outra. Sempre que `package.json#dependencies` mudar:
  - **Instalação viva** → `deploy-local.ps1` já faz isso automaticamente (roda `sync-installer-deps.ps1` e espelha para `Program Files` via robocopy).
  - **Fonte do instalador** → `sync-installer-deps.ps1` copia `package.json`/`package-lock.json` para `build-installer/content/app/` e roda `npm ci --omit=dev` ali. Nunca copie uma dependência manualmente — use o script. Valide com `Test-Path build-installer/content/app/node_modules/<nova-dep>` antes de `makensis`.
- **`deploy-local.ps1` também deve parar o serviço PACA antes de qualquer cópia de arquivo** (tanto `dist/` quanto `node_modules/`) — copiar com o serviço rodando pode falhar em arquivos travados (módulos nativos como `better-sqlite3`), causando robocopy código 9 (falha parcial). Serviço só reinicia no final, depois de tudo copiado com sucesso.
- **Recuperação manual / cópia de `dist\` — nunca usar `Copy-Item -Recurse` para copiar `dist\` inteiro por cima de um destino que já existe ou existiu parcialmente** — isso pode aninhar pastas (`dist\dist\...`) de forma confusa quando o cmdlet interpreta o destino como subpasta em vez de espelho. Usar sempre `robocopy "<origem>" "<destino>" /MIR` (espelhamento completo, remove qualquer resíduo do destino que não exista mais na origem) para esse tipo de cópia, tanto no script automático (`deploy-local.ps1` usa `/MIR` no passo 5) quanto em qualquer correção manual. `Copy-Item -Recurse` só é seguro para arquivos individuais isolados, nunca para espelhar `dist\` inteiro.

## Testing quirks

- Unit specs mock `node:child_process`/`execFile` (see `sc.service.spec.ts`); do not spawn real `sc.exe`.
- **`npm run test:e2e` boots the full `AppModule`, which opens the real SQLite DB at the default data dir.** Set `PACA_DATA_DIR` to a temp dir if you don't want to touch real data.
- Jest config lives in `package.json` (rootDir `src`); `test/jest-e2e.json` is a separate config.
- Code style: Prettier (`singleQuote: true`, `trailingComma: "all"`). ESLint `recommendedTypeChecked`; `no-explicit-any` off, `no-floating-promises` warn. Run `npm run format`/lint before finishing.
- **Passing tests proves the source code logic is correct. It does NOT prove the running installation reflects it.** Ver "Implantação completa" abaixo.

## Guardrail de UI em `src/web/static/index.html` — regra permanente

Esse arquivo é um único `<script>` inline gigante (9000+ linhas), com todas as páginas do painel como `<section class="page">` dentro de um único `<main>`. Um erro de sintaxe em QUALQUER parte do `<script>` invalida ele inteiro — nada executa, nem o `preventDefault()` do formulário de login, que então cai no fallback HTML nativo e faz o navegador mostrar o JSON cru da API em vez do painel. Isso já aconteceu de verdade neste projeto mais de uma vez (edições incompletas deixando fragmentos de código órfãos) — ver `CHANGELOG.md`. Uma referência direta (`$('algum-id')` ou `document.getElementById('algum-id')`) a um id que não existe mais no HTML tem o mesmo efeito. Uma `<section class="page">` nova colada fora de `<main>` (ex.: depois de `</script></body>` em vez de dentro de `<main>` com as outras) resulta em tela vazia ao clicar no menu — também já aconteceu de verdade (tela "Ajustes de Ambiente" inteira implementada, só que no lugar errado do arquivo, e com a lógica inteira colada duas vezes por cima disso).

- **`npm run build` roda `check-web-ui.js` automaticamente antes de compilar (via `prebuild`)** — ele extrai o `<script>` de `index.html` e confere, nessa ordem: (1) sintaxe válida (`node:vm`), (2) nenhum `$('id')`/`getElementById('id')` encadeado direto (sem checar null) apontando pra um id que não existe, (3) nenhuma `<section class="page">` fora de `<main>...</main>`, (4) nenhuma função declarada mais de uma vez no nível raiz do `<script>` (funções locais com o mesmo nome dentro de closures diferentes não contam — só a duplicata direta no topo), (5) **encoding íntegro** (roda primeiro): nenhuma linha com dupla codificação UTF-8 — texto UTF-8 relido como Windows-1252 e regravado por outra ferramenta, ex.: `PÃ¡gina` no lugar de `Página` — e nenhum BOM; a detecção relê a linha como Windows-1252 e só acusa quando o resultado é UTF-8 válido e diferente, então `NÃO`, `Ú` e emojis corretos não dão falso positivo (a sintaxe do `<script>` continua válida nesse caso, por isso nenhuma das outras checagens pega; já foi parar numa instalação por deploy-local). Se algo estiver quebrado, o build falha com mensagem clara e `deploy-local.ps1` aborta — **não é possível implantar nenhuma dessas cinco classes de bug por acidente**, mesmo que quem editou esqueça de testar manualmente.
- **Qualquer edição em `index.html` — sua ou de outra ferramenta/agente — deve rodar `npm run check:web-ui` antes de considerar a tarefa pronta.** Não desative, não contorne e não pule esse check para "economizar tempo"; ele existe especificamente por causa de incidentes reais de login quebrado e de tela nova vazia.
- Ao remover um elemento do HTML (id, botão, seção), sempre confira se algum `$('aquele-id')` no JS ainda referencia ele direto. Se o elemento é opcional de verdade, use o padrão já estabelecido no arquivo: `const el = $('id'); if (el) el.algumaCoisa(...)`.
- **Ao criar uma página nova**, a `<section id="..." class="page hidden">` dela vai **dentro de `<main>`**, ao lado das outras páginas (procure `<section id="users"` como referência de onde inserir) — nunca no fim do arquivo depois de `</script>`.
- Se uma sessão de IA for interrompida/retomada no meio de uma tarefa grande (contexto compactado, resposta cortada), **releia o que já foi escrito antes de continuar** em vez de reescrever um trecho do zero — é assim que uma função inteira acaba colada duas vezes.
- Não amplie `check-web-ui.js` para virar um linter genérico — ele é deliberadamente restrito a essas cinco classes exatas de erro, cada uma já causou um incidente real. Para lint completo, use ESLint/Prettier (já configurados para os arquivos `.ts`).

## Knowledge graph

`graphify-out/` holds a queryable code graph of this repo (`graph.html` to view, `GRAPH_REPORT.md` for the audit). Prefer a graphify query over manual hunting for "how does X connect to Y".

---

# PACA — Diretrizes de UI/Design

## O que o PACA é, visualmente

O PACA **não é um site institucional nem um SaaS de marketing.** É uma ferramenta de administração onde alguém vai decidir, sob pressão, se aperta um botão que pode derrubar produção. O critério de "bonito" aqui não é impressionar — é **reduzir erro operacional**.

Referências de tom corretas: **Docker Desktop, Datadog, Vercel dashboard, Linear, GitHub Desktop.** Referências erradas: landing page de SaaS, portfólio, site de marketing.

## Evite o "genérico de IA"

Fuja destes três clichês: (1) fundo creme com serifa contrastante e acento terracota; (2) fundo quase-preto com um único acento neon; (3) layout estilo jornal com hairlines e zero border-radius. O risco real do PACA é o clichê de **dashboard genérico de admin**: cards brancos com sombra, ícones de estoque, azul-corporativo sem personalidade. Tem identidade própria pra construir — deliberada, não "diferente por ser diferente".

## Modo escuro é o padrão, não opcional

Construa o tema **escuro primeiro**, claro como alternativa. Paleta base: fundo `slate-900`/`slate-950`, texto `slate-100`/`slate-300`, um único acento de marca (ciano/teal) usado com moderação.

## Hierarquia de severidade — a regra mais importante do documento

- **Neutro/informativo**: tom neutro, sem cor de alerta.
- **Atenção** (disco em 80%, sessão pendurada, divergência): âmbar/amarelo.
- **Erro/crítico** (serviço parado, falha de patch): vermelho.
- **Ação destrutiva** (parar serviço, aplicar patch, rollback, restart de produção): botão sempre visualmente distinto, exige confirmação explícita.
- **Sucesso**: verde, com parcimônia.

Nunca reutilize a cor de "sucesso" pra botão neutro, nem "erro" pra aviso.

## Ações destrutivas exigem fricção deliberada

- Botão visualmente distinto (cor de alerta).
- Modal de confirmação que **repete o que vai acontecer em linguagem do operador**, nunca "Tem certeza?" genérico.
- Consequência colateral (ex.: `BuildKillUsers` afetando vizinhos) mostrada antes do clique final.
- Ações agendadas mostram o mesmo nível de detalhe que mostrariam executando agora.

## Densidade e tipografia

Priorize **tabelas e listas densas** sobre cards grandes com espaço em branco. Fonte monoespaçada para logs/timestamps/caminhos/hashes. Fonte de interface para rótulos e texto corrido.

## Estados vazios e erros — linguagem do sistema, não do usuário

Erro nunca se desculpa e nunca é vago — diz o que aconteceu e o que fazer a seguir. Tela vazia é convite à ação, não silêncio.

## Nomeie pelo que o operador reconhece

Vocabulário do Protheus/operação, não da implementação interna. Nome da ação idêntico do botão até a confirmação até o resultado.

## Responsividade

O PACA é acessado também via rede local (celular, outro PC). Layout responsivo é obrigatório: sidebar colapsa em menu off-canvas com overlay em telas pequenas, tabelas viram cartões empilhados, alvos de toque mínimo 44x44px. Acessibilidade de foco de teclado é obrigatória.

## Processo de construção

Antes de codar uma tela nova: descreva a paleta, a fonte de interface e a de dado técnico, e o "elemento de assinatura" da tela. Revisar contra os clichês listados antes de considerar pronto.

---

## Regra permanente: Codificação UTF-8 explícita (anti-mojibake)

**Todo arquivo de texto do projeto deve ser lido/escrito sempre com UTF-8 explícito.** Nunca a codificação padrão do SO (Windows = cp1252, causa mais comum de mojibake).

1. **Node.js**: todo `fs.readFileSync`/`writeFileSync`/etc. com `{ encoding: 'utf-8' }` explícito. Exceção: binários e INI do Protheus (CP1252 via `iconv-lite`).
2. **Python**: `open()` sempre com `encoding='utf-8'` explícito.
3. **HTML**: `<meta charset="UTF-8">` como primeira tag de `<head>`.
4. **Editor/IDE**: salvar como UTF-8 sem BOM. **Exceção: `build-installer/paca.nsi` e `license.txt` do instalador devem ser UTF-8 *com* BOM** — único caso com BOM no projeto, exigido pelo NSIS.
5. **Build**: qualquer script que leia/escreva texto usa UTF-8 explícito. O bug original surgiu ao embutir a logo em base64 no HTML — nunca volte a fazer isso; a logo é um `logo.png` externo, referenciado via `<img src="/logo.png">`.
6. **Verificação de rotina**, de dentro de `C:\IA\PACA`:
   ```powershell
   [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
   Select-String -Path "src\web\static\index.html" -Pattern "Ã|â" -Encoding utf8
   ```
   Deve retornar vazio. **Não existe mais nenhum script auxiliar dedicado** (`fix-encoding.js`, `fix-paca-installed.ps1/.bat` foram deletados por terem um verificador quebrado que contava letras soltas como mojibake, gerando milhares de falsos positivos) — o `Select-String` acima é o único método de verificação válido. Não recrie um verificador por lista/contagem de caracteres. Única exceção deliberada: para `src/web/static/index.html`, o `check-web-ui.js` (classe 5, roda no `prebuild`) detecta dupla codificação por **releitura** (Windows-1252 → UTF-8 válido e diferente), que não tem o falso positivo da contagem — não o troque por contagem.
7. Ao adicionar texto novo em português com acento: confirmar visualmente no browser (fechar e reabrir, não só `Ctrl+F5`).

## Implantação completa (regra crítica — leia antes de considerar qualquer tarefa concluída)

- **`deploy-local.ps1` faz o ciclo completo**: para serviço → build → substitui `dist`/`node_modules` → reinicia serviço. Nenhuma tarefa está concluída sem rodar esse script até o fim com sucesso.
- **Dependências novas não viajam sozinhas** — ver seção "Dependências" acima. Sempre que uma tarefa tocar `package.json`, confirme que as duas cópias (instalação viva e fonte do instalador) foram atualizadas.
- **Se `deploy-local.ps1` não puder rodar por falta de privilégio de administrador: isso NÃO é implantação parcial aceitável.** Não substitua por "build manual + robocopy" silencioso.
- **Contorno para sessão sem privilégio de administrador (Claude Code, Hermes/OpenCode, etc.): existe a tarefa agendada `PACA-Deploy`**, registrada rodando como `SYSTEM` (mesma identidade do serviço PACA), que permite disparar um deploy real sem precisar de UAC:
  ```powershell
  schtasks /run /tn "PACA-Deploy"
  # aguarde uns 30-90s (o deploy-local.ps1 completo roda por trás), depois:
  schtasks /query /tn "PACA-Deploy" /v /fo LIST   # "Last Result": 0 = sucesso
  sc.exe query PACA                                # confirmação real, sempre
  ```
  **Essa tarefa vive só no Agendador de Tarefas do Windows — não é rastreada pelo git e pode sumir silenciosamente** (atualização do Windows, limpeza manual, reinstalação do PACA). Se `schtasks /run /tn "PACA-Deploy"` falhar com "não pode encontrar o arquivo especificado", ou `Get-ScheduledTask -TaskName "PACA-Deploy"` não achar nada, a tarefa foi perdida — rode `setup-deploy-task.ps1` como Administrador (uma vez) para recriá-la. **Não tente contornar a ausência dela inventando outro mecanismo de elevação** (ex.: salvar credenciais, `runas`, desabilitar UAC) — só recrie a tarefa ou peça ao usuário para rodar `deploy-local.ps1` ele mesmo como Administrador.
- **Se a implantação real não aconteceu, a tarefa NÃO pode ser reportada como concluída** — nem com todos os testes automatizados passando. Testes provam que o código-fonte está certo; não provam que a instalação real reflete isso.
- **A frase de aviso precisa ser literalmente a primeira linha da resposta, não um parágrafo em algum lugar do meio ou fim de um relatório técnico longo.** Formato exigido, sempre que a implantação não tiver completado:
  > ⚠️ AINDA NÃO IMPLANTADO NA INSTALAÇÃO REAL — rode `deploy-local.ps1` como Administrador antes desta correção valer.
  
  Essa linha vem **antes** de qualquer diagnóstico, diff, ou resumo técnico — não depois. Isso já foi ignorado (colocado em algum lugar do meio do relatório) mais de uma vez; não é negociável.
- **Verificação mínima pós-implantação**: `sc.exe query PACA` deve mostrar `RUNNING`. Se não, ou antes de reportar qualquer correção como testada, rode em primeiro plano para ver o erro real:
  ```powershell
  sc.exe stop PACA
  cd "C:\Program Files\PACA\app\dist"
  node main.js
  ```
  Use o painel normalmente enquanto roda, confirme sem erro, `Ctrl+C`, depois `sc.exe start PACA`.

## Definition of Done (checklist final)

- [ ] Diagnóstico com evidência antes de editar (não presumir causa).
- [ ] Correção cirúrgica: `git diff --stat` proporcional ao problema — se muito maior que o esperado, parar e explicar.
- [ ] `deploy-local.ps1` rodado até o fim com sucesso, **ou** aviso destacado como primeira linha da resposta de que não rodou, e por quê.
- [ ] `sc.exe query PACA` = `RUNNING` confirmado, ou log real (`node main.js`) revisado sem erro.
- [ ] Teste contra `http://127.0.0.1:1010` (instalação real), nunca só porta/instância temporária.
- [ ] Evidência bruta anexada (print, saída de comando, trecho real do arquivo servido) — nunca apenas "funciona".
- [ ] Instalador empacota pastas inteiras, nunca lista manual de arquivos.
- [ ] `CHANGELOG.md` atualizado com uma linha descrevendo a mudança.
- [ ] Commit feito antes de seguir para a próxima tarefa. Checkpoint antes de mudança que toque mais de um arquivo.

## Nunca executar comandos amplos/destrutivos sobre processos ou janelas do usuário

Já aconteceu de uma tarefa de UI matar o Chrome inteiro (`taskkill /IM chrome.exe /F`), derrubando janelas do usuário sem relação com a tarefa.

- Nunca afete processos/janelas **por nome genérico** (`taskkill /IM <processo>`, `Stop-Process -Name <nome>`) quando isso pode atingir instâncias fora do escopo da tarefa.
- **Para testar no navegador, sempre isole**: use a skill `webapp-testing` (navegador automatizado próprio), ou abra Chrome com perfil temporário isolado (`--user-data-dir=<pasta temporária>`) guardando o PID exato aberto por você.
- Ao encerrar, feche **apenas esse PID específico** (`Stop-Process -Id <PID>`), nunca por nome genérico.
- Com essa isolação, pode testar e encerrar de forma autônoma, sem precisar perguntar — o ponto não é pedir permissão a cada teste, é garantir que o processo encerrado é comprovadamente o que você mesmo abriu.
- Esse princípio vale para qualquer comando de efeito amplo sobre o sistema do usuário, não só `taskkill`.

## Nunca trocar o mecanismo de gerenciamento de serviço

O PACA usa **NSSM**, ponto final. Isso já foi trocado sem autorização por um executável C# customizado (`PACAService.exe`) duas vezes ao longo do projeto, causando falha silenciosa de inicialização difícil de depurar (sem log claro, ao contrário do NSSM). Nunca substitua o NSSM por uma alternativa "mais elegante" por conta própria — se algo parecer errado com o NSSM, diagnostique e corrija o uso dele, não troque o mecanismo.