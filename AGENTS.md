# AGENTS.md

PACA — Protheus Administration & Control Agent. NestJS (v11) app that runs on a Windows server as an NSSM service, discovers Protheus environments from INI files, controls Windows services via `sc.exe`, deploys RPOs, applies patches, schedules operations, and audits everything into SQLite. Web panel bound to `127.0.0.1:<port>` (default 1010).

## Commands

```bash
npm run start:dev      # dev (watch)
npm run build          # nest build -> dist/
npm run start:prod     # node dist/main
npm run lint           # eslint WITH --fix (type-checked config)
npm test               # unit tests (jest, src/**/*.spec.ts)
npm run test:e2e       # e2e (test/jest-e2e.json, test/app.e2e-spec.ts)
```

## Platform / runtime constraints

- **Windows-only, service context.** The code shells out to `sc.exe`, `powershell.exe`, and NSSM. Service states come from `sc query` output (numeric codes; 1056/1062 = already running/stopped are treated as success, 1060 = not found).
- **Protheus INI files are CP1252-encoded, not UTF-8.** Use `IniFile` / `iconv-lite` (`src/protheus/ini-file.ts`). When rewriting INIs (e.g. `RpoDeployService.rewriteIniValue`), write CP1252 — never UTF-8.
- **Config via env** (`src/config/paca.config.ts`): `PACA_PORT` (default 1010), `PACA_DATA_DIR` (default `%PROGRAMDATA%\PACA`), `PACA_DB_PATH`. SQLite (better-sqlite3, WAL) lives at `paca.db` under data dir; tables auto-migrate on startup.
- Native file picker (`NativePickerService`) spawns `scripts/pick.native.ps1`, which launches a GUI dialog in the **interactive user session** via WTS — fails without an active console session; the panel's browser fallback exists for that case.
- App serves `src/web/static/index.html`; source fallback path is used if `dist/web/static` is absent.
- **Limitação de acesso a pastas de perfil de usuário.** O serviço PACA roda como `LocalSystem` e **não tem permissão de leitura** em pastas dentro de perfis de usuário específicos (`C:\Users\<usuario>\OneDrive`, `Documentos`, `Desktop`, etc. daquele perfil). O navegador embutido (`/api/fs/list`) **não tenta contornar** a permissão — pastas sem acesso aparecem na lista com indicação visual de bloqueio (ícone 🔒, texto acinzentado, tooltip "Sem permissão de acesso") em vez de sumirem silenciosamente. Para caminhos que o PACA precisa acessar (ex.: pasta de Includes), use sempre um caminho fora do perfil de usuário (ex.: `C:\TOTVS\...`, `C:\Includes`).

## Architecture

- `src/web/` — REST controllers (`web.module.ts`), all Nest modules listed there.
- `src/protheus/` — domain: `discovery.service.ts` (finds INIs), `ini-file.ts` (CP1252 parse), `sc.service.ts` (service control), `rpo-deploy.service.ts` (the biggest god-node: deploy/rollback/manifests), `patch.service.ts`, `notify.service.ts`, `native-picker.service.ts`.
- `src/persistence/` — `database.service.ts` (SQLite + migration), `audit-log.service.ts`, `schedule.repository.ts`, `settings.repository.ts`.
- `src/daemon/resident.service.ts` — polls due schedules every 30s and executes `rpoDeploy` / `patch` / `start` / `stop` / `restart`.
- Settings keys used at runtime: `rpoPath`, `notify.webhook`, `notify.command`.
- Runtime deps are intentionally minimal: `better-sqlite3`, `iconv-lite`, `ini`, `systeminformation`, Nest core. Don't add heavy deps casually.

## Installer / versioning

- Version is **duplicated**: `package.json` **and** `build-installer/paca.nsi` `DisplayVersion` (both 0.2.0 today) **and** `build-installer/content/app/package.json`. Bump all three on release.
- Installer build is **not** an npm script — NSIS script `build-installer/paca.nsi` packages pre-built `content/app/dist`, `content/app/node_modules`, `runtime/node.exe`, `nssm.exe`. After code changes you must refresh `content/app/dist` (and node_modules when deps change) before building.
- `build/sign-installer.cmd` signs `build-installer/out\PACA-Setup.exe` with signtool from the Windows SDK.
- **Encoding do instalador NSIS (`build-installer/paca.nsi`):** arquivo **obrigatoriamente** salvo como **UTF-8 com BOM** e com `Unicode true` como **primeira linha** (antes de qualquer outra instrução). Esse é o formato que o compilador `makensis` espera para interpretar corretamente caracteres acentuados escritos diretamente no script. Com essa configuração, qualquer texto novo com acentos (ex.: "instalação", "será", "atualização") funciona automaticamente — **não são necessárias correções string-por-string** como foi feito historicamente no `index.html`. Verificação: `makensis` deve logar `Processing script file: "paca.nsi" (UTF8)`; se logar `(ANSI)` o arquivo perdeu o BOM. Nunca salvar `paca.nsi` como UTF-8 sem BOM nem como ANSI/CP1252. O `license.txt` incluído via `MUI_PAGE_LICENSE` também deve estar em UTF-8 com BOM quando contiver acentos, para que o modo Unicode o renderize corretamente.
- **Dependências — duas cópias independentes que desincronizam sozinhas:** existe `build-installer/content/app/node_modules` (fonte do instalador NSIS) **e** `C:\Program Files\PACA\app\node_modules` (instalação viva). **Corrigir uma não corrige a outra.** Toda vez que `package.json#dependencies` mudar (ex.: adicionar `uuid`), **ambas** precisam ser atualizadas:
  - **Instalação viva** → `deploy-local.ps1` já faz isso automaticamente desde o fix: roda `build-installer/sync-installer-deps.ps1` e depois espelha `build-installer/content/app/node_modules` para `C:\Program Files\PACA\app\node_modules` via robocopy (além de `dist`).
  - **Fonte do instalador** → `build-installer/sync-installer-deps.ps1` copia `package.json`+`package-lock.json` da raiz para `build-installer/content/app/` e roda `npm ci --omit=dev` (ou `npm install --omit=dev`) nesse prefix; valida que toda `dependencies` está presente. **Nunca** copie uma dependência manualmente (`Copy-Item uuid`); use o script. O npm script `npm run sync:installer-deps` e `npm run build:installer` (build + sync + makensis) garantem isso antes de empacotar. Validar com `Test-Path build-installer/content/app/node_modules/<nova-dep>` antes de chamar `makensis`.

## Testing quirks

- Unit specs mock `node:child_process`/`execFile` (see `sc.service.spec.ts`); do not spawn real `sc.exe`.
- **`npm run test:e2e` boots the full `AppModule`, which opens the real SQLite DB at the default data dir.** It creates/uses `%PROGRAMDATA%\PACA\paca.db`. Set `PACA_DATA_DIR` to a temp dir if you don't want to touch real data.
- Jest config lives in `package.json` (rootDir `src`); `test/jest-e2e.json` is a separate config.
- Code style: Prettier with `singleQuote: true`, `trailingComma: "all"`. ESLint is `recommendedTypeChecked`; `no-explicit-any` off, `no-floating-promises` warn. `npm run lint` auto-fixes, so run `npm run format`/lint before finishing.

## Knowledge graph

`graphify-out/` holds a queryable code graph of this repo (`graph.html` to view, `GRAPH_REPORT.md` for the audit). On a "how does X connect to Y" question, prefer a graphify query over manual hunting.


# PACA — Diretrizes de UI/Design

> Adicionar como seção do `AGENTS.md` do projeto, ou como arquivo separado referenciado nele. Vale para toda tela do PACA (Electron + React + Tailwind).

## O que o PACA é, visualmente

O PACA **não é um site institucional nem um SaaS de marketing.** É uma ferramenta de administração onde alguém vai decidir, sob pressão, se aperta um botão que pode derrubar produção. O critério de "bonito" aqui não é impressionar — é **reduzir erro operacional**. Toda decisão de design deve responder: isso deixa mais fácil ou mais difícil o operador entender o estado do sistema e evitar um erro caro?

Referências de tom corretas: **Docker Desktop, Datadog, Vercel dashboard, Linear, GitHub Desktop.** Referências erradas: landing page de SaaS, portfólio, site de marketing. Se uma tela do PACA parecer um site institucional, está errada — falta densidade de informação e sobra decoração.

## Evite o "genérico de IA"

Fuja destes três clichês que qualquer gerador cai por padrão, a menos que o objetivo seja exatamente algum deles: (1) fundo creme com serifa contrastante e acento terracota; (2) fundo quase-preto com um único acento neon (verde-ácido ou vermelho vivo); (3) layout estilo jornal com hairlines e zero border-radius. Nenhum combina com ferramenta de administração de qualquer forma — o risco real do PACA é o clichê de **dashboard genérico de admin**: cards brancos com sombra, ícones de estoque do Bootstrap, azul-corporativo sem personalidade nenhuma. Isso também deve ser evitado — tem identidade própria pra construir (ver paleta abaixo), não é sobre ser "diferente" por ser diferente, é sobre ser deliberado.

## Modo escuro é o padrão, não opcional

Ferramenta de sysadmin roda ligada o dia inteiro na tela de quem trabalha em ambiente escuro/terminal boa parte do tempo (o próprio VS Code, o TDS). Construa o tema **escuro primeiro**, claro como alternativa — não o contrário. Paleta base: fundo `slate-900`/`slate-950`, texto `slate-100`/`slate-300`, um único acento de marca (ciano ou teal, coerente com a logo que você está desenvolvendo) usado com moderação — não em todo botão.

## Hierarquia de severidade — a regra mais importante do documento

Toda informação e toda ação no PACA tem uma severidade, e a cor precisa comunicar isso de forma consistente em **todo** o app, sem exceção:

- **Neutro/informativo** (status normal, "serviço rodando"): tom neutro, sem cor de alerta.
- **Atenção** (disco em 80%, sessão pendurada, divergência detectada): âmbar/amarelo.
- **Erro/crítico** (serviço parado, falha de patch, ambiente caído): vermelho.
- **Ação destrutiva** (parar serviço, aplicar patch, rollback, restart de produção): botão nunca deve ter a cor neutra do resto da UI — precisa se destacar visualmente como diferente de um botão comum, e exige confirmação explícita (ver abaixo).
- **Sucesso** (patch aplicado, backup concluído): verde, usado com parcimônia — reservado para confirmação de conclusão, não decoração.

Nunca reutilize a cor de "sucesso" pra botão de ação neutra, nem "erro" pra algo que é só aviso. Essa disciplina de cor é o que faz o operador confiar no olho, de relance, sem ler o texto todo.

## Ações destrutivas exigem fricção deliberada

Isso é regra de UX, não só de visual: parar serviço, aplicar/agendar patch, e rollback **nunca** disparam com um único clique casual.
- Botão visualmente distinto (cor de alerta, não a cor de ação padrão do app).
- Modal de confirmação que **repete o que vai acontecer em linguagem do operador** ("Isso vai parar o AppServer de Produção e desconectar N usuários"), nunca um genérico "Tem certeza?".
- Quando aplicável (ex.: `BuildKillUsers` afetando ambientes vizinhos), a confirmação mostra explicitamente a consequência colateral antes do clique final — não depois.
- Ações agendadas mostram, no momento de agendar, o mesmo nível de detalhe que mostrariam se fosse executar agora.

## Densidade e tipografia

Painel de administração é lido em bloco, não navegado como texto corrido — priorize **tabelas e listas densas** sobre cards grandes com muito espaço em branco. Espaço em branco generoso é ótimo pra landing page; numa tela onde o operador precisa ver o status de 6 serviços de uma vez, é ruído. Fonte monoespaçada (ex.: `JetBrains Mono`, `IBM Plex Mono`) para: logs, timestamps, caminhos de arquivo, nomes de serviço, hashes, exit codes — qualquer coisa que seja dado técnico exato. Fonte de interface (`Inter` ou similar) para rótulos, botões e texto corrido.

## Estados vazios e erros — linguagem do sistema, não do usuário

Erro nunca se desculpa e nunca é vago. "Falha ao conectar" não serve — "Não foi possível conectar ao AppServer em <ip>:<porta>. Verifique se o serviço está no ar." serve. Toda mensagem de erro do PACA deve dizer **o que aconteceu** e, quando possível, **o que fazer a seguir**. Tela vazia (nenhum ambiente configurado ainda) é convite à ação, não silêncio — botão claro de "Configurar primeiro ambiente", não uma tela em branco.

## Nomeie pelo que o operador reconhece

Use vocabulário do Protheus/operação, não da implementação interna. "Parar AppServer", não "Executar sc stop". "Aplicar patch no ambiente de compilação", não "Rodar advpls patchApply". A pessoa que usa o PACA pode não saber o que é `SourcePath` — mas sabe o que é "ambiente" e "RPO". Mantenha o nome da ação idêntico do botão até a confirmação até o resultado: se o botão diz "Aplicar Patch", a notificação de sucesso diz "Patch aplicado", nunca "Operação concluída".

## Processo de construção (mesma disciplina de qualquer feature)

Antes de codar uma tela nova: descreva em uma frase a paleta (4-6 hex nomeados), a fonte de interface e a de dado técnico, e o "elemento de assinatura" daquela tela (o que a torna reconhecível como PACA, não como dashboard genérico) — pode ser a forma como o status de severidade aparece, ou como o histórico de versões de RPO é visualizado como linha do tempo. Só depois disso escrever CSS/JSX. Revisar contra os clichês listados acima antes de considerar pronto.

Responsivo não é prioridade (app desktop, janela fixa é aceitável), mas **acessibilidade de foco de teclado é obrigatória** — um operador administrando servidor de madrugada, cansado, se beneficia de conseguir navegar sem mouse.

---

## Regra permanente: Codificação UTF-8 explícita (anti-mojibake)

**Todo arquivo de texto do projeto (código, HTML, markdown, JSON) deve ser lido e escrito sempre com codificação UTF-8 explícita.** Nunca usar a codificação padrão do sistema operacional (Windows = cp1252/Latin-1, a causa mais comum de mojibake).

### Regras obrigatórias:
1. **Node.js**: Todo `fs.readFileSync`/`fs.writeFileSync`/`fs.readFile`/`fs.writeFile` deve ter `{ encoding: 'utf-8' }` explícito. Exceção: leitura/escrita de arquivos binários (imagens, executáveis) ou INI do Protheus (CP1252 via `iconv-lite`).
2. **Python**: Todo `open()` deve ter `encoding='utf-8'` explícito. Python no Windows assume cp1252 por padrão.
3. **HTML**: Todo arquivo HTML deve ter `<meta charset="UTF-8">` como primeira tag dentro de `<head>`.
4. **Editor/IDE**: Configurar salvamento como UTF-8 sem BOM. Se houver `.editorconfig`, adicionar `charset = utf-8`. **Exceção: `build-installer/paca.nsi` (e `license.txt` do instalador) devem ser UTF-8 *com* BOM + `Unicode true` na primeira linha — único caso com BOM no projeto, exigido pelo compilador NSIS.**
5. **Build/CI**: Qualquer script de build, geração de asset, conversão de imagem/logo que leia/escreva arquivos de texto deve usar UTF-8 explícito. O bug de encoding no PACA surgiu quando a logo foi embutida em base64 no HTML — a reabertura/regravação do HTML usou a codificação errada e corrompeu todo o texto existente.
6. **Validação**: Antes de considerar uma tarefa concluída, rodar `npm run build` e confirmar que `dist/` não contém padrões de mojibake (ex.: `Ã§`, `Ã£`, `Ã¡`, `Ã©`, `Ã­`, `Ã³`, `Ãº`, `Ãµ`, `Ãª`, `â€`, `â€"`). Script de verificação: `node fix-encoding.js` (roda automaticamente no `npm run build`).

### Verificação de rotina:
- Após qualquer alteração em arquivos de texto: `npm run build && node fix-encoding.js`
- Se a varredura retornar > 0 ocorrências, a build falha — corrigir antes de prosseguir.
- Ao adicionar texto novo em português com acentos: confirmar visualmente no browser (após `Ctrl+F5`) que o caractere aparece corretamente.

### Scripts de apoio:
- `fix-encoding.js` — corrige mojibake no `dist/` após build (roda automaticamente no `npm run build`)
- `fix-paca-installed.ps1` — corrige mojibake no instalado (`C:\Program Files\PACA\app\dist\...`) — **rodar como Administrador**
- `fix-paca-installed.bat` — wrapper para clicar e rodar como Admin

## Definition of Done (reforçada)

- Nenhuma tarefa está concluída sem rodar `deploy-local.ps1` até o fim com sucesso — implantar no código-fonte não é suficiente, a instalação real em `C:\Program Files\PACA` precisa refletir a mudança.
- Nunca testar contra uma porta/instância temporária de desenvolvimento e considerar isso prova de que funciona na instalação real — sempre testar contra `http://127.0.0.1:1010` depois do deploy completo.
- Toda alteração de UI/funcionalidade só é considerada válida com evidência bruta: print de tela, saída de comando, ou trecho real do arquivo servido — nunca apenas a afirmação de que "funciona".
- O instalador (NSIS ou equivalente) deve empacotar pastas inteiras (`dist/`, `scripts/`, etc.), nunca uma lista manual de arquivos individuais — isso já causou bugs de arquivo faltante antes (logo, seletor nativo).
- Toda tarefa concluída e testada termina com um commit Git (`git add -A && git commit -m "..."`) antes de seguir para a próxima — nunca acumular várias tarefas sem commit entre elas.
- Antes de qualquer mudança que toque em mais de um arquivo, criar um commit de checkpoint primeiro, para permitir reverter isolado se o resultado não for aprovado.
- Correção cirúrgica é a prioridade: para um bug pontual, o `git diff --stat` da correção deve ser proporcional ao problema — uma mudança pequena não deve gerar centenas/milhares de linhas de diff. Se gerar, parar e explicar antes de prosseguir.
- Ao terminar, adicionar uma linha em `CHANGELOG.md` (criar o arquivo se não existir) descrevendo a mudança em uma frase, para que apareça automaticamente documentada na próxima versão do instalador.


## Nunca executar comandos amplos/destrutivos sobre processos ou janelas do usuário

Já aconteceu de uma tarefa sem relação nenhuma com processos do sistema (ajuste de UI) matar o Chrome inteiro (`taskkill /IM chrome.exe /F` ou equivalente), derrubando todas as janelas abertas do usuário, incluindo trabalho não relacionado à tarefa.

**Regra permanente:**
- Nunca execute comandos que afetem processos ou janelas **por nome genérico** (`taskkill /IM <processo>`, `Stop-Process -Name <nome>`) quando isso pode atingir instâncias que não têm relação com a tarefa atual — isso inclui navegadores, editores, e qualquer aplicativo que o usuário provavelmente tem aberto para outras coisas.
- **Se precisar testar algo no navegador, sempre abra uma instância isolada, própria para teste — nunca reaproveite ou dependa do navegador que o usuário já tem aberto.** Formas de isolar:
  - Use a skill/ferramenta de teste de webapp já instalada no projeto (`webapp-testing`), que controla seu próprio navegador automatizado (ex.: Playwright/Puppeteer), separado de qualquer janela manual do usuário.
  - Se abrir o Chrome manualmente para teste, sempre com um perfil temporário isolado (ex.: `--user-data-dir=<pasta temporária>`), e guarde o PID exato do processo que você mesmo iniciou.
  - Ao encerrar, feche **apenas esse PID específico** (`Stop-Process -Id <PID>`), nunca por nome genérico do processo.
- Com essa isolação, você pode testar e encerrar sua própria instância de navegador livremente, de forma autônoma, sem precisar perguntar ao usuário — o ponto não é pedir permissão a cada teste, é garantir que o processo encerrado seja sempre e comprovadamente o que você mesmo abriu, nunca algo que possa pertencer ao usuário.
- Esse princípio (nunca ação ampla que possa atingir algo fora do escopo da tarefa) vale para qualquer comando de efeito amplo sobre o sistema do usuário, não só `taskkill` de navegador.