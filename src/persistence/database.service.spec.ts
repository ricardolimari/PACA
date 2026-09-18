import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  AUDIT_ACTION_BACKFILL,
  backfillAuditActionLabels,
} from './database.service';

const SCHEMA = `
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    result TEXT NOT NULL,
    detail TEXT
  );
`;

function insertAction(mem: Database.Database, action: string): void {
  mem
    .prepare(
      `INSERT INTO audit_log (timestamp, actor, action, target, result, detail)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run('2026-09-10T10:00:00.000Z', 'tester', action, null, 'success', null);
}

describe('backfillAuditActionLabels (rótulos amigáveis da auditoria)', () => {
  it('converte código técnico conhecido para o rótulo PT-BR', () => {
    const mem = new Database(':memory:');
    mem.exec(SCHEMA);
    insertAction(mem, 'rpo.deploy');
    backfillAuditActionLabels(mem);
    const row = mem
      .prepare(`SELECT action FROM audit_log`)
      .get() as { action: string };
    expect(row.action).toBe('Aplicação de patch');
    mem.close();
  });

  it('é idempotente: action amigável permanece intacta ao rodar de novo', () => {
    const mem = new Database(':memory:');
    mem.exec(SCHEMA);
    insertAction(mem, 'rpo.deploy');
    insertAction(mem, 'Aplicação de patch');
    backfillAuditActionLabels(mem);
    backfillAuditActionLabels(mem);
    const rows = mem
      .prepare(`SELECT action FROM audit_log ORDER BY id`)
      .all() as Array<{ action: string }>;
    expect(rows.map((r) => r.action)).toEqual([
      'Aplicação de patch',
      'Aplicação de patch',
    ]);
    mem.close();
  });

  it('cobre os códigos técnicos históricos conhecidos', () => {
    for (const legacy of [
      'environments.discover',
      'environments.scan',
      'environments.start',
      'environments.stop',
      'environments.restart',
      'rpo.rollback',
      'schedule.execute',
      'pgclone.clone',
      'maintenance.exclusive.on',
      'ini.write',
    ]) {
      expect(AUDIT_ACTION_BACKFILL[legacy]).toBeTruthy();
    }
  });
});

describe('DatabaseService (boot aplica o backfill no banco real)', () => {
  let dir: string;
  let dbPath: string;
  let previousDbPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'paca-db-backfill-'));
    dbPath = join(dir, 'paca.db');
    previousDbPath = process.env.PACA_DB_PATH;
    process.env.PACA_DB_PATH = dbPath;
    jest.resetModules();
  });

  afterEach(() => {
    if (previousDbPath === undefined) delete process.env.PACA_DB_PATH;
    else process.env.PACA_DB_PATH = previousDbPath;
    jest.resetModules();
    rmSync(dir, { recursive: true, force: true });
  });

  it('linha técnica gravada antes do boot sai lida com rótulo amigável', () => {
    // Simula o histórico antigo: banco já existe com código técnico.
    const seed = new Database(dbPath);
    seed.exec(SCHEMA);
    seed
      .prepare(
        `INSERT INTO audit_log (timestamp, actor, action, target, result, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        '2026-09-10T10:00:00.000Z',
        'tester',
        'rpo.deploy',
        null,
        'success',
        null,
      );
    seed.close();

    // Boot: a migration do construtor aplica o backfill.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseService } = require('./database.service') as {
      DatabaseService: new () => { instance: Database.Database };
    };
    const service = new DatabaseService();
    const row = service.instance
      .prepare(`SELECT action FROM audit_log`)
      .get() as { action: string };
    expect(row.action).toBe('Aplicação de patch');
    service.instance.close();
  });
});
