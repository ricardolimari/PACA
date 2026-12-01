# Plano — PACA multi-ambientes (Prod / Hml / Dev) numa tela só

Branch: `feat/ambientes-multi` (restauração: tag `pre-ambientes-multi`). Fase 1 (faixa + etiqueta) e Agente já feitos.

## 1. Princípio

O ambiente é uma **etiqueta** (PRD / HML / DEV, cor livre). Cada etiqueta tem o seu **conjunto de configuração**. A faixa do topo escolhe a etiqueta ativa; Configurações, Patchs, Serviços etc. passam a operar o conjunto dela. Servidor (Local ou agente) é só onde as coisas rodam.

Quando o ambiente está em outro servidor → agente. No mesmo servidor → só a etiqueta (cada etiqueta aponta para a sua pasta bin, DBAccess, TSS, License).

## 2. Levantamento (o que existe hoje)

Todas as configurações ficam na tabela `settings` (chave/valor), `src/persistence/settings.repository.ts`. ~86 chamadas `settings.get/set` em 18 arquivos.

### 2.1 Chaves GLOBAIS (precisam virar por etiqueta)

| Chave | Conteúdo | Quem lê/grava |
|---|---|---|
| `lastBinPath` | pasta bin (única!) | `ini-edit.service` (341, 656), `maintenance.service` (399), `utils.service` (2257, 4433), `environments.controller` (138), `ini.controller` (48), `metrics.controller` (88, 134) |
| `lastLicensePath` | pasta do License Server | `ini-edit`, `maintenance` (390, 412), `utils` (1126), `environments.controller` (33), `ini.controller` (49), `metrics.controller` (89) |
| `lastDbaPaths` (+ legado `lastDbaPath`) | pastas DBAccess (master + slaves) | `settings.repository.dbaPaths()`, `settings.controller` (103-115), `environments.controller` (32, 182), `utils` (1127, 3652), `database.service` (migração 209-221) |
| `lastTssPaths` (+ legado `lastTssPath`) | pastas TSS | `settings.repository.tssPaths()`, `settings.controller` (121-133), `environments.controller` (34, 182) |
| `lastRpoEnv` | ambiente de RPO "atual" da tela | `rpo-deploy.service` (864), `utils.service` (1690) |
| `rpo.retention` / `rpoRetention` | retenção de RPOs (padrão) | `rpo-deploy.service` (6848) |
| `rpoPath` | caminho do RPO (legado) | `rpo-deploy.service` (2030) |
| `envTag.<serviço>` | etiqueta do serviço | Fase 1 (já existe) |

### 2.2 Chaves que JÁ são por ambiente (`rpo.<environmentId>`)

`rpo.<environmentId>` guarda um JSON `RpoConfig` (`rpo-deploy.service.ts:53`): compila (serviço/ini/ambiente), `prodServices`, `prodInis`, `primaryProdIni(s)`, `iniServices`, advpls, **`tdsUser`/`tdsPsw`**, **`includesDir`**, `applyOldProgram`, `versionsBaseFolder`. E `rpo.<environmentId>.retention`.

Ou seja: a parte de RPO/compilação já é por `environmentId`. O que falta é **a etiqueta decidir qual `environmentId` (e qual bin/DBAccess/TSS/License) está ativo**, em vez de `lastRpoEnv` + chaves globais.

### 2.3 Fora do escopo (continuam globais)

`agents.*`, `audit.retentionDays`, usuários/sessões/permissões, `notify.*`, git (`git.service`), `theme`. Agente remoto tem a sua própria `settings` no servidor dele.

## 3. Modelo proposto

Novo namespace: `envset.<etiqueta>.<campo>` (etiqueta = id estável: `prd`, `hml`, `dev`; o nome exibido e a cor continuam livres).

```
envset.<etiqueta>.binPath
envset.<etiqueta>.licensePath
envset.<etiqueta>.dbaPaths      (JSON array)
envset.<etiqueta>.tssPaths      (JSON array)
envset.<etiqueta>.rpoEnv        (environmentId do RPO desta etiqueta)
envset.<etiqueta>.inherit       (JSON: campos herdados de outra etiqueta, ex.: {"licensePath":"prd"})
envset.<etiqueta>.deployMode    ("history" | "promote")
```

`SettingsRepository` ganha uma API com escopo: `forEnv(tag).binPath()`, `.dbaPaths()`, … A resolução é: valor próprio → herdado → (fallback) chave global antiga. Nada além do repositório lê `lastXxx` diretamente depois da migração.

**Herança:** Hml/Dev podem marcar "igual a Produção" por campo (comum: mesmo License e DBAccess). Preenche uma vez, não desincroniza.

**Migração (zero impacto para quem tem 1 ambiente):** no boot, se não existe `envset.*`, copiar as chaves globais para a etiqueta **ativa/padrão (Produção)** e manter o fallback global lendo. Cliente com um ambiente só não vê diferença.

## 4. Histórico de deploy só em Produção

Hoje (`rpo-deploy.service.ts`): `deploy()` linha 4496, `rollback()` 7230, `listHistory()` 2068, manifests em `rpo_manifests`/`rpo_history`, retenção 6848+, pastas versionadas `PREFIXO_AAAA-MM-DD_HHMM` por Principal.

Regra nova por etiqueta (`deployMode`):
- **PRD = `history`**: comportamento atual (pasta versionada, manifest, histórico, rollback, retenção, Principal/Secundário).
- **HML/DEV = `promote`**: sem pasta versionada, sem manifest, sem rollback, sem retenção. O deploy sobrescreve o RPO do appserver da etiqueta (com o backup atômico mínimo que o fluxo atual já faz para poder abortar sem deixar RPO pela metade, descartado ao final em sucesso). Auditoria continua registrando (quem/quando/o quê) — auditoria ≠ histórico de versões.
- UI: em HML/DEV some a aba/tela de Histórico e o botão Rollback; em vez disso aparece "Promover RPO".
- Backend: `deploy()` ramifica no ponto em que hoje cria a pasta versionada; `rollback`/`listHistory`/retenção recusam (`409`) para etiqueta `promote`.

## 5. "Promover RPO" (igual ao TCloud)

No TCloud, o RPO validado em um ambiente é **promovido** para o seguinte (Dev → Hml → Prod) sem reaplicar patch: copia-se o RPO já pronto.

No PACA:
- Botão **Promover RPO** na etiqueta de destino (HML/DEV, e também PRD → que aí **gera histórico**, por ser Produção).
- Origem = RPO atual de outra etiqueta (o `SourcePath` do ambiente escolhido). Prévia em linguagem do operador: origem, destino, tamanho/data dos RPOs, serviços que serão parados/reiniciados e ambiente-irmão afetado (mesmo `.ini`).
- Fluxo: parar serviços do destino → copiar RPO (`robocopy`, validar hash/tamanho) → reapontar/reiniciar conforme regra existente → auditoria `Promoção de RPO origem→destino`.
- Em PRD vira uma promoção versionada (reaproveita o caminho de histórico/rollback existente). Em HML/DEV é sobrescrita direta (seção 4).
- Respeita "Compila vs Produção": a promoção para PRD só aceita origem que já passou por validação (compila/HML); confirmação destrutiva, com fricção.
- Permissão nova `rpo.promote` (em `src/auth/roles.ts`), operador/admin; agendável como `rpoPromote` no `resident.service`.
- Entre servidores (origem num agente, destino no Local ou vice-versa): na 1ª versão só mesma máquina; entre máquinas depois (transferência via agente).

## 6. Etapas

1. **Modelo de dados (sem mudar telas):** `envset.*` + API no `SettingsRepository`, herança, migração do global para a etiqueta padrão, fallback. Testes unitários (herança, migração, fallback).
2. **Configurações segue a etiqueta:** a tela carrega/grava o conjunto da etiqueta ativa; campos "igual a Produção"; faixa colorida no topo da página. Controllers `settings`, `environments`, `ini`, `metrics` passam a ler via API com escopo.
3. **Operações usam a etiqueta:** `maintenance`, `utils`, `ini-edit`, `rpo-deploy`, `resident` (agendamentos gravam a etiqueta e nunca caem em outra por padrão). Auditoria registra etiqueta + servidor.
4. **Histórico só em PRD** (seção 4) + remover Histórico/Rollback da UI de HML/DEV.
5. **Promover RPO** (seção 5): backend, prévia, confirmação, agendamento, auditoria.
6. **Visão consolidada:** os três ambientes lado a lado (status, versão do RPO, alertas), agrupando por etiqueta entre Local e agentes; filtrar Patchs/Dashboard pela etiqueta.
7. **Validação ponta a ponta:** ambiente LIMA local (ver memória `ambiente-teste-lima-local`), um agente real e o deploy via tarefa `PACA-Deploy`.

## 7. Riscos

- **Maior risco:** operação em HML lendo configuração de PRD por engano (fallback global). Mitigação: depois da migração, `envset` é a única fonte; sem etiqueta explícita a operação falha, não adivinha. Agendamentos persistem a etiqueta.
- 86 pontos de leitura de `settings` a revisar (lista na seção 2); fazer por etapas, com `grep` de `lastBinPath|lastLicensePath|lastDbaPath|lastTssPath|lastRpoEnv` zerado ao fim da etapa 3.
- `rpo-deploy.service.ts` já é o god-node (~7.500 linhas): colocar o ramo `promote` em arquivo novo (`rpo-promote.service.ts`) em vez de crescer o arquivo.
- Instalação com `.ini` multi-ambiente: reiniciar um reinicia o ambiente-irmão (regra já existente) — a prévia da promoção precisa avisar.
- Retrocompatibilidade da API: endpoints sem `env` continuam funcionando usando a etiqueta padrão.
- `index.html`: rodar `npm run check:web-ui` a cada edição; deploy completo via `PACA-Deploy` antes de dar por concluído.
