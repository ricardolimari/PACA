import Database from 'better-sqlite3';
import {
  AUDIT_RETENTION_DEFAULT_DAYS,
  AuditLogService,
  auditRowsToCsv,
  clampAuditLimit,
  sanitizeAuditRetentionDays,
} from './audit-log.service';
import type { DatabaseService } from './database.service';

function makeService() {
  const mem = new Database(':memory:');
  mem.exec(`
    CREATE TABLE audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp TEXT NOT NULL,
      actor TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT,
      result TEXT NOT NULL,
      detail TEXT
    );
  `);
  const db = { instance: mem } as DatabaseService;
  const service = new AuditLogService(db);
  const insert = (
    timestamp: string,
    actor: string,
    action: string,
    target: string | null,
    result: string,
    detail: string | null,
  ) => {
    mem
      .prepare(
        `INSERT INTO audit_log (timestamp, actor, action, target, result, detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(timestamp, actor, action, target, result, detail);
  };
  return { service, insert };
}

describe('AuditLogService (filtros + paginação + CSV)', () => {
  it('list() legado continua devolvendo array direto', () => {
    const { service, insert } = makeService();
    insert(
      '2026-09-10T10:00:00.000Z',
      'ana',
      'Aplicação de patch',
      'ENV1',
      'success',
      null,
    );
    const rows = service.list();
    expect(Array.isArray(rows)).toBe(true);
    expect(rows).toHaveLength(1);
  });

  it('excludeActor exclui o actor interno exato (case-insensitive) sem afetar os demais', () => {
    const { service, insert } = makeService();
    insert(
      '2026-09-10T10:00:00.000Z',
      'web-ui',
      'Configuração RPO',
      'ENV1',
      'success',
      null,
    );
    insert(
      '2026-09-10T10:01:00.000Z',
      'WEB-UI',
      'Configuração RPO',
      'ENV2',
      'success',
      null,
    );
    insert(
      '2026-09-10T10:02:00.000Z',
      'lima',
      'Aplicação de patch',
      'ENV1',
      'success',
      null,
    );
    insert(
      '2026-09-10T10:03:00.000Z',
      'web-ui-claro',
      'Ação de outro actor',
      'ENV3',
      'success',
      null,
    );
    const page = service.listFiltered({ excludeActor: 'web-ui' });
    // Só os dois registros do actor interno some; 'web-ui-claro' é outro
    // actor (exclusão é igualdade exata, não substring).
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => r.actor).sort()).toEqual([
      'lima',
      'web-ui-claro',
    ]);
  });

  it('filtros combinados (action + actor + result + q) com COUNT total', () => {
    const { service, insert } = makeService();
    insert(
      '2026-09-10T10:00:00.000Z',
      'ana',
      'Aplicação de patch',
      'ENV1',
      'success',
      '{"env":"ENV1"}',
    );
    insert(
      '2026-09-10T11:00:00.000Z',
      'ana',
      'Rollback de RPO',
      'ENV1',
      'success',
      null,
    );
    insert(
      '2026-09-10T12:00:00.000Z',
      'bruno',
      'Aplicação de patch',
      'ENV2',
      'failure',
      'falhou feio',
    );
    insert(
      '2026-09-10T13:00:00.000Z',
      'ana',
      'patch.apply',
      'ENV1',
      'success',
      null,
    );

    const page = service.listFiltered({
      action: 'de',
      actor: 'ana',
      result: 'success',
      q: 'ENV1',
    });
    expect(page.total).toBe(2);
    expect(page.rows).toHaveLength(2);
    const actions = page.rows.map((r) => r.action).sort();
    expect(actions).toEqual(['Aplicação de patch', 'Rollback de RPO']);
  });

  it('q busca em target e em detail (texto bruto)', () => {
    const { service, insert } = makeService();
    insert(
      '2026-09-10T10:00:00.000Z',
      'ana',
      'Aplicação de patch',
      'ENV1',
      'success',
      null,
    );
    insert(
      '2026-09-10T11:00:00.000Z',
      'ana',
      'Aplicação de patch',
      'OUTRO',
      'success',
      'motivo: ENV1 divergente',
    );
    insert(
      '2026-09-10T12:00:00.000Z',
      'ana',
      'Aplicação de patch',
      'NADA',
      'success',
      'sem relação',
    );

    const page = service.listFiltered({ q: 'env1' });
    expect(page.total).toBe(2);
  });

  it('curingas do LIKE (% _) na busca são tratados como texto, não como "qualquer coisa"', () => {
    const { service, insert } = makeService();
    insert(
      '2026-09-10T10:00:00.000Z',
      'ana',
      'X',
      'ENV1',
      'success',
      '100% ok',
    );
    insert(
      '2026-09-10T11:00:00.000Z',
      'ana',
      'X',
      'ENV2',
      'success',
      'sem simbolo',
    );
    expect(service.listFiltered({ q: '%' }).total).toBe(1);
    expect(service.listFiltered({ q: '_' }).total).toBe(0);
    expect(service.listFiltered({ actor: '%' }).total).toBe(0);
  });

  it('since/until com data pura cobrem o dia inteiro', () => {
    const { service, insert } = makeService();
    insert('2026-09-09T23:59:00.000Z', 'ana', 'a', null, 'success', null);
    insert('2026-09-10T00:01:00.000Z', 'ana', 'b', null, 'success', null);
    insert('2026-09-10T23:59:00.000Z', 'ana', 'c', null, 'success', null);
    insert('2026-09-11T00:01:00.000Z', 'ana', 'd', null, 'success', null);

    const page = service.listFiltered({
      since: '2026-09-10',
      until: '2026-09-10',
    });
    expect(page.total).toBe(2);
    expect(page.rows.map((r) => r.action).sort()).toEqual(['b', 'c']);
  });

  it('paginação: limit/offset fatiam e total conta tudo', () => {
    const { service, insert } = makeService();
    for (let i = 1; i <= 5; i += 1) {
      insert(
        `2026-09-10T10:0${i}:00.000Z`,
        'ana',
        `acao.${i}`,
        null,
        'success',
        null,
      );
    }
    const first = service.listFiltered({ limit: 2, offset: 0 });
    expect(first.total).toBe(5);
    expect(first.rows).toHaveLength(2);
    expect(first.limit).toBe(2);
    expect(first.offset).toBe(0);

    const last = service.listFiltered({ limit: 2, offset: 4 });
    expect(last.total).toBe(5);
    expect(last.rows).toHaveLength(1);
    // Ordem DESC por id: a última página traz a ação mais antiga.
    expect(last.rows[0].action).toBe('acao.1');
  });

  it('limit é travado no máximo (1000)', () => {
    expect(clampAuditLimit(5000)).toBe(1000);
    expect(clampAuditLimit('abc')).toBe(100);
    expect(clampAuditLimit(0)).toBe(1);
  });

  it('CSV tem cabeçalho e escapa `;` e aspas', () => {
    const csv = auditRowsToCsv([
      {
        id: 1,
        timestamp: '2026-09-10T10:00:00.000Z',
        actor: 'ana',
        action: 'Aplicação de patch',
        target: 'ENV1; filial "01"',
        result: 'success',
        detail: { motivo: 'confira; "tudo"' },
      },
    ]);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe('id;timestamp;ambiente;actor;action;target;result;detail');
    // `;` força aspas; `"` interna dobra.
    expect(lines[1]).toContain('"ENV1; filial ""01"""');
    // detail é objeto → JSON com `;` também vai quotado (com as aspas do JSON dobradas).
    expect(lines[1]).toContain('confira;');
    expect(lines[1]).toContain('""motivo""');
    expect(lines[1].split(';').length).toBeGreaterThanOrEqual(7);
  });

  it('CSV com campo simples não usa aspas', () => {
    const csv = auditRowsToCsv([
      {
        id: 2,
        timestamp: '2026-09-10T10:00:00.000Z',
        actor: 'ana',
        action: 'patch.apply',
        target: 'ENV1',
        result: 'success',
        detail: null,
      },
    ]);
    const lines = csv.split('\r\n');
    expect(lines[1]).toBe(
      '2;2026-09-10T10:00:00.000Z;;ana;patch.apply;ENV1;success;',
    );
  });

  it('sanitizeAuditRetentionDays: inteiro, mín. 1, inválido cai no default 90', () => {
    expect(sanitizeAuditRetentionDays(30)).toBe(30);
    expect(sanitizeAuditRetentionDays('45')).toBe(45);
    expect(sanitizeAuditRetentionDays(30.9)).toBe(30);
    // Piso de segurança: nunca 0 (nunca apaga tudo).
    expect(sanitizeAuditRetentionDays(0)).toBe(1);
    expect(sanitizeAuditRetentionDays(-5)).toBe(1);
    expect(sanitizeAuditRetentionDays('abc')).toBe(
      AUDIT_RETENTION_DEFAULT_DAYS,
    );
    expect(sanitizeAuditRetentionDays('')).toBe(AUDIT_RETENTION_DEFAULT_DAYS);
    expect(sanitizeAuditRetentionDays(undefined)).toBe(
      AUDIT_RETENTION_DEFAULT_DAYS,
    );
    expect(sanitizeAuditRetentionDays(99999)).toBe(3650);
  });

  it('purgeOlderThanDays apaga só o mais antigo que N dias', () => {
    const { service, insert } = makeService();
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    const day = 24 * 60 * 60 * 1000;
    insert(iso(100 * day), 'a', 'antigo1', null, 'success', null);
    insert(iso(100 * day), 'a', 'antigo2', null, 'success', null);
    insert(iso(10 * day), 'a', 'recente', null, 'success', null);
    const removed = service.purgeOlderThanDays(90);
    expect(removed).toBe(2);
    const rest = service.list();
    expect(rest.map((r) => r.action)).toEqual(['recente']);
  });

  it('purgeOlderThanDays com 0 dias usa o piso de 1 dia (nunca apaga tudo)', () => {
    const { service } = makeService();
    service.record({ actor: 'a', action: 'agora', result: 'success' });
    const removed = service.purgeOlderThanDays(0);
    expect(removed).toBe(0);
    expect(service.list()).toHaveLength(1);
  });
});
