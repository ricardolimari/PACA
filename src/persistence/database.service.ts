import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Database from 'better-sqlite3';
import { pacaConfig } from '../config/paca.config';
import { migrateGlobalToEnvset } from './env-settings';

/**
 * Backfill de rótulos amigáveis da auditoria: código técnico gravado no
 * histórico → mesmo texto PT-BR das gravações novas. Chave = valor antigo
 * exato em `audit_log.action`, valor = rótulo novo. Alinhado aos `action:`
 * literais já usados nos services/controllers.
 */
export const AUDIT_ACTION_BACKFILL: Readonly<Record<string, string>> = {
  'services.discover': 'Descoberta de serviços',
  'services.scan': 'Varredura de serviços',
  'services.refresh': 'Varredura de serviços',
  'services.start': 'Inicialização de serviço',
  'services.stop': 'Parada de serviço',
  'services.restart': 'Reinício de serviço',
  'services.rpo': 'Definição da pasta RPO',
  'services.create': 'Criação de serviço',
  'rpo.deploy': 'Aplicação de patch',
  'rpo.rollback': 'Rollback de RPO',
  'rpo.config': 'Configuração RPO',
  'rpo.restart': 'Reinicialização de serviços',
  'schedule.execute': 'Execução de agendamento',
  'pgclone.clone': 'Réplica PostgreSQL',
  'oracleclone.clone': 'Réplica Oracle',
  'dbclone.clone': 'Réplica SQL Server',
  'maintenance.exclusive.on': 'Ativação modo exclusivo',
  'maintenance.exclusive.off': 'Desativação modo exclusivo',
  'ini.write': 'Edição de .ini',
  'ini.batch': 'Edição em lote .ini',
  'patch.apply': 'Atualização de binários',
  'patch.restore': 'Restauração de backup de binários',
  'auth.setup': 'Configuração inicial',
  'auth.users.create': 'Criação de usuário',
  'auth.users.activate': 'Ativação de usuário',
  'auth.users.deactivate': 'Desativação de usuário',
  'auth.users.delete': 'Exclusão de usuário',
  'auth.users.role': 'Alteração de papel',
  'browse.native': 'Navegação de arquivos',
  'compile.run': 'Compilação',
  'git.pull': 'Atualização Git',
  'svc-logs.cleanup': 'Limpeza de logs',
  'dictionary.prepare': 'Preparação dicionário',
  'dictionary.run': 'Execução dicionário',
};

/**
 * Aplica o backfill de rótulos na `audit_log`. Idempotente: o WHERE casa só
 * o código técnico exato, então linhas já amigáveis (ou já convertidas)
 * nunca são tocadas — rodar N vezes dá o mesmo resultado.
 */
export function backfillAuditActionLabels(db: Database.Database): void {
  const stmt = db.prepare(`UPDATE audit_log SET action = ? WHERE action = ?`);
  for (const [from, to] of Object.entries(AUDIT_ACTION_BACKFILL)) {
    stmt.run(to, from);
  }
}

/**
 * Backfill para limpar o campo `target` nas ações de RPO que não têm
 * um "objeto" significativo (o alvo é o RPO do compila, não um serviço específico).
 * Isso deixa o CSV de auditoria consistente com a exibição na UI (que mostra "-").
 * Idempotente: só afeta linhas onde target não está vazio.
 */
export function backfillAuditTargetForRpoActions(db: Database.Database): void {
  const actions = [
    'Aplicação de patch',
    'Rollback de RPO',
    'Desfragmentação de RPO',
  ];
  for (const action of actions) {
    db.prepare(
      `UPDATE audit_log SET target = '' WHERE action = ? AND (target IS NOT NULL AND target <> '')`,
    ).run(action);
  }
}

/**
 * DDL da tabela de amostras dos utilitários (Fase 3: histórico de latência
 * TCP e memória dos serviços). Exportada para os specs montarem o mesmo
 * schema em banco de teste sem depender do DatabaseService real (que abre
 * o DB do data dir).
 */
export const UTIL_SAMPLES_DDL = `
      CREATE TABLE IF NOT EXISTS util_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        target TEXT NOT NULL,
        value REAL NOT NULL,
        extra TEXT,
        sampled_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_util_samples_target ON util_samples(target, sampled_at);
`;

@Injectable()
export class DatabaseService implements OnModuleDestroy {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly db: Database.Database;

  constructor() {
    mkdirSync(dirname(pacaConfig.dbPath), { recursive: true });
    this.db = new Database(pacaConfig.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(
      `
      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        result TEXT NOT NULL,
        detail TEXT
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        environment_id TEXT NOT NULL,
        action TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        payload TEXT,
        created_at TEXT NOT NULL,
        executed_at TEXT,
        result TEXT
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );

      CREATE TABLE IF NOT EXISTS lib_updates (
        environment_id TEXT PRIMARY KEY,
        zip_name TEXT NOT NULL,
        zip_hash TEXT NOT NULL,
        applied_at TEXT NOT NULL,
        actor TEXT
      );

      CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_activity TEXT
      );
    ` + UTIL_SAMPLES_DDL,
    );
    // FASE B: desativar usuário sem excluir (1 = ativo, 0 = desativado).
    const userCols = this.db
      .prepare(`PRAGMA table_info(users)`)
      .all() as Array<{ name: string }>;
    if (!userCols.some((c) => c.name === 'active')) {
      this.db.exec(
        `ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1`,
      );
    }
    // Troca de senha obrigatória no primeiro acesso (admin marca ao criar o usuário).
    if (!userCols.some((c) => c.name === 'must_change_password')) {
      this.db.exec(
        `ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`,
      );
    }
    // Sessões: adicionar coluna last_activity para rastrear inatividade
    const sessionCols = this.db
      .prepare(`PRAGMA table_info(sessions)`)
      .all() as Array<{ name: string }>;
    if (!sessionCols.some((c) => c.name === 'last_activity')) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN last_activity TEXT`);
    }
    // Sessão "fechando": o beacon de fechar a aba SÓ MARCA a sessão; se a
    // página voltar (F5/reabrir) em até PAGE_CLOSE_GRACE_MS, o próximo
    // request autenticado limpa a marca e a sessão sobrevive. Sem retorno,
    // o prune apaga a sessão expirada a marca (logoff adiado, ~30s).
    if (!sessionCols.some((c) => c.name === 'pending_close_at')) {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN pending_close_at TEXT`);
    }
    // Autoria do agendamento: quem criou (para a auditoria mostrar o usuário
    // em vez de 'resident-service' na execução). Nullable: agendamentos
    // antigos ficam NULL e seguem com o fallback.
    const scheduleCols = this.db
      .prepare(`PRAGMA table_info(schedules)`)
      .all() as Array<{ name: string }>;
    if (!scheduleCols.some((c) => c.name === 'created_by')) {
      this.db.exec(`ALTER TABLE schedules ADD COLUMN created_by TEXT`);
    }
    // Migração: lastDbaPath (string) -> lastDbaPaths (array JSON)
    const oldDbaPath = this.db
      .prepare(`SELECT value FROM settings WHERE key = 'lastDbaPath'`)
      .get() as { value: string } | undefined;
    if (oldDbaPath && oldDbaPath.value) {
      const existingPaths = this.db
        .prepare(`SELECT value FROM settings WHERE key = 'lastDbaPaths'`)
        .get() as { value: string } | undefined;
      if (!existingPaths || !existingPaths.value) {
        this.db
          .prepare(
            `INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run('lastDbaPaths', JSON.stringify([oldDbaPath.value]));
      }
    }
    // Configuração por etiqueta de ambiente: copia as chaves globais antigas
    // para a etiqueta padrão (Produção) uma única vez.
    migrateGlobalToEnvset(this.db);
    // Backfill idempotente dos rótulos amigáveis da auditoria (histórico
    // com códigos técnicos → mesmos textos PT-BR das gravações novas).
    backfillAuditActionLabels(this.db);
    // Backfill para limpar target nas ações de RPO que mostram "-" na UI.
    backfillAuditTargetForRpoActions(this.db);
  }

  get instance(): Database.Database {
    return this.db;
  }

  onModuleDestroy(): void {
    this.db.close();
  }
}
