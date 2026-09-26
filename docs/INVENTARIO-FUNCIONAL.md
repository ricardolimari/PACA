# PACA — Inventário Funcional Completo (para teste e apresentação)

> Gerado a partir do código-fonte (`src/web/static/index.html`, controllers em `src/web/`, `src/protheus/`) e do CHANGELOG — reflete exatamente o que está instalado.
> Papéis: **admin** (tudo) · **operator** (opera, sem gerenciar usuários/config) · **viewer** (só leitura).

---

## A. Mapa por página do painel (visão do operador)

| # | Página (menu) | O que faz | Funcionalidades para testar |
|---|---|---|---|
| 1 | **Página Inicial** (`#exec`) | Resumo operacional, atualiza sozinho a cada 10s | Cards de serviços em execução/parados, disco mais cheio, memória, ambientes; **Métricas do servidor** (CPU/memória/discos); **Atividade recente** (últimas ações auditadas); Modo Exclusivo on/off |
| 2 | **Ambientes** (`#environments`) | Serviços Protheus descobertos dos .ini | Tabela por grupo (bin, DBAccess, License, TSS) com estado real (`sc query`); iniciar/parar/reiniciar individual e **em lote**; etiquetas Produção/Homologação/Desenvolvimento; **Modo Exclusivo** (para tudo e sobe trio License → DBAccess → appserver exclusivo; liberação restaura quem rodava); estado nunca desatualiza (auto-refresh pós-ação) |
| 3 | **Agendamentos** (`#schedules`) | Ações automáticas via daemon (poll 30s) | Agendar: iniciar/parar/reiniciar serviços, aplicar patch (com dicionário da hora do agendamento), executar dicionário UPDDISTR, compilação; histórico de execuções |
| 4 | **Binários** (`#patch`) | Atualização de binários do AppServer | Upload de binários → validação → **backup automático versionado** → substituição no compila → **restauração de backup** (rollback de binários); auditoria distinta ("Atualização de binários") |
| 5 | **Patch** (`#rpo`) | Pipeline completo patch/fonte → compila → produção | Upload de `.ptm/.upd/.pak`, fontes `.prw/.tlpp/.prx/.ch/.apo`, **ZIP** (inclusive pacote acumulado 12.1.x); checklist vivo pós-upload com seleção por arquivo; **deploy misto** patch+fontes na mesma operação; **dry-run** de validação; **detecção automática de dicionário SDF** (`sdf/<país>/`, `sx*.txt`, `*.unq`) com cópia para o systemload do principal (países opt-in, "bra" pré-marcado); RPO **Principal vs Secundários** (histórico versionado só no principal; secundário com mesmo SourcePath sem cópia); barra de progresso sticky %; **histórico de deploys com rollback por versão**; **Comparador de fontes** lado a lado; **detecção de divergência** compila×produção antes de promover |
| 6 | **Arquivos .ini** (`#ini`) | Editor de .ini direto no servidor | 1. Pasta e arquivos (navegador embutido estilo Explorer, pastas sem permissão aparecem com 🔒) · 2. Edição com **highlight estilo Notepad++** · 3. **Backups de .ini** (lista, ver diff, restaurar) · 4. **Aplicar em lote**; toda escrita via helper blindado (lock + fsync + rename + read-back verify + backup antes de cada gravação + rollback automático); escrita **a quente** — appserver não precisa parar |
| 7 | **Logs** (`#logs`) | Logs dos serviços Protheus | 1. Serviço e arquivos · 2. Visualização (tail do log do appserver/dbaccess escolhido) · 3. **Limpeza de logs** com preview e auditoria |
| 8 | **Réplica de Base** (`#dbclone`) | Clonar banco de produção para homologação/testes | **SQL Server** (BACKUP+RESTORE com MOVE), **PostgreSQL** (pg_dump/pg_restore, clients 15/16/17 EMBARCADOS no PACA — não instala nada), **Oracle** (Data Pump expdp/impdp); seletor de SGBD com logos; listagem de bancos, clone fire-and-forget com progresso 6 etapas, log, destino existente é destruído com confirmação; senha nunca salva/logada (PGPASSWORD/env, parfile apagado) |
| 9 | **Utilitários** (`#utils`) | Diagnóstico e performance (recomendações TOTVS 12) | **Checkup de Performance** (12 verificações: pasta system >6000 arquivos, plano de energia, indexação de disco, exclusões do Defender, ShowStatus do License, TraceIndex do DBAccess, coesão de RootPath, DBAccess no host do banco, latência >40ms, divergência de binários, Smartclient) com pill de severidade + link TDN + botão de correção quando existe; **Diagnóstico .ini**: toggles IXBLOG=NORUN, DebugThreadUsedMemory, NetTest/SCPing; **Latência da rede** com histórico (sparkline, amostra 60s, p95, pill âmbar >40ms); **Memória dos serviços** (PID/RSS/CPU por serviço, histórico, suspeita de vazamento); **Banco de dados**: detecção automática do SGBD pelo dbaccess.ini (formatos velho E novo), status somente-leitura (fragmentação, estatísticas, tuplas mortas) + manutenções auditadas (sp_updatestats, REBUILD, gather_schema_stats, VACUUM/ANALYZE) — usa ferramenta cliente existente, nunca instala; **Limpeza da pasta system** (dry-run, proteção <15min, modal destrutivo); **Servidor Windows** (plano Alto Desempenho, desabilitar indexação, exclusões do Defender) |
| 10 | **Auditoria** (`#auditoria` → `#audit`) | Histórico completo de operações | Filtro, coluna usuário, rótulos PT-BR, **exportação CSV**; grava só mutações relevantes (não polui com descoberta/login); retenção configurável (dias) com purge automático |
| 11 | **Usuários** (`#users`) | Gestão de acesso | Criar/editar/ativar/desativar usuários; 3 papéis (admin/operator/viewer); auditoria de gestão |
| 12 | **Configurações** (engrenagem, `#config`) | Configura o PACA uma vez | Pastas do ambiente (bin compila/produção, DBAccess, License, TSS — navegador embutido); Definições de compilação (RPOs de destino, marcação do **Principal**); Conexão Protheus (usuário/senha TDS, senha write-only nunca exibida); Ferramentas (advpls/TDS); Retenção de backups; Modo exclusivo (serviço exclusivo); retenção da auditoria; **descoberta automática de ambientes após salvar** |

**Fora do menu, mas vivos no produto:** dicionário UPDDISTR (agendável, endpoint `/api/dictionary/prepare|run`), compilação (`compile` via agendamento/Base Git no backend), comparador de arquivos (`/api/compare`), navegador de arquivos (`/api/fs`, `/api/browse`), **log operacional interno** (`<dataDir>/logs/paca.log`, espelho de toda a API + auditoria, rotação 10MB×5, segredos redigidos — dev-only, sem UI).

---

## B. Funcionalidades transversais (diferenciais de venda)

1. **Blindagem de .ini** — lock por arquivo, tmp único + fsync + rename, read-back verify com reversão automática, backup indexado antes de TODA escrita, preservação CP1252 e CRLF. *Pitch: "a ferramenta que não corrompe appserver.ini — diferente dos scripts caseiros".*
2. **Pipeline compila→produção com promoção atômica** — patch nunca cai direto em produção; RPO promovido por reapontamento de SourcePath; rollback por versão (manifest versionado); cópia leva TODOS os `*.rpo` irmãos com assert pós-cópia; auto-rollback se qualquer etapa falhar.
3. **Segurança de credenciais** — senhas write-only (nunca voltam ao frontend, nunca em log/argv/auditoria); segredos redigidos em todo log.
4. **Acesso remoto real** — painel na rede (celular/outro PC), upload de arquivo por multipart (nada depende de caminho local do cliente), responsivo com menu off-canvas.
5. **Cliente PostgreSQL embarcado 15/16/17** — escolha automática pelo major do servidor; zero instalação no cliente; Oracle/SQL Server usam ferramentas existentes (nunca baixa binário de terceiro).
6. **Daemon autônomo** — agendamentos rodam mesmo com o navegador fechado; estado desejado do Modo Exclusivo; amostradores de latência/memória com retenção 7 dias.
7. **Auditoria blindada** — toda mutação com ator, rótulo PT-BR, exportação, retenção configurável.
8. **Instalador NSSIS + serviço NSSM** — Setup completo, instala como serviço Windows, desinstalação limpa.

---

## C. Roteiro de teste sugerido (sequência única cobre tudo)

1. Login (viewer) → confirmar só-leitura em toda a UI → logout.
2. Página Inicial: aguardar refresh 10s, conferir métricas e atividade recente.
3. Ambientes: parar/iniciar um serviço de baixo impacto; ação em lote; etiquetas.
4. Modo Exclusivo: ativar → conferir trio rodando e resto parado → liberar → conferir restauração.
5. Configurações: salvar pastas → conferir descoberta automática de ambientes.
6. Patch: dry-run → deploy real no compila → conferir histórico versionado → promover → rollback de uma versão.
7. Deploy misto: ZIP com patch+fontes → checklist de seleção → aplicar.
8. Pacote acumulado: ZIP 12.1.x com `sdf/bra/` → conferir dicionário detectado, países opt-in, cópia ao systemload.
9. Arquivos .ini: editar uma chave → conferir backup gerado → restaurar pelo histórico → aplicar em lote.
10. Binários: atualizar binário no compila → restaurar backup.
11. Réplica de Base: clone banco (SGDB que tiver) → conferir progresso/log/auditoria.
12. Utilitários: rodar Checkup completo → aplicar 2-3 correções seguras → conferir histórico de latência/memória → manutenção de banco (fora de pico).
13. Agendamentos: criar um restart agendado para daqui a 2 min → conferir execução pelo daemon.
14. Auditoria: conferir TUDO acima registrado com rótulo PT-BR + exportar CSV.
15. Usuários: criar operator e viewer → testar permissões de cada um.
16. Remoto: abrir o painel pelo celular/outro PC na rede → aplicar um patch pequeno uploadando do celular.

---

## D. Estrutura para apresentação a clientes (pitch)

1. **Abertura (dor):** "Quem já corrompeu um appserver.ini com script caseiro? Quem precisou aplicar patch fora do horário por RDP?"
2. **Demonstração guiada pelas páginas 1→12** (30 min): começa no Checkup de Performance (mostra valor diagnóstico imediato), meio no pipeline de Patch com rollback (o diferencial), fim na Réplica de Base (economia de horas por homologação).
3. **Fechamento (diferenciais):** blindagem de .ini, pipeline compila→produção com rollback por versão, auditoria completa, acesso remoto pelo celular, nada instalado no servidor do cliente além do próprio PACA.
4. **Prova de fidelidade:** deixar o Checkup rodar no ambiente do cliente durante a reunião — vira relatório de diagnóstico de brinde.

*Arquivo gerado em `C:/IA/PACA/docs/INVENTARIO-FUNCIONAL.md` — mantenha versionado junto com o CHANGELOG.*
