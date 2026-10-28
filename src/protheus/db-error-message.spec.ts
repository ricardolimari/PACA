import {
  friendlyDbAuthMessage,
  friendlyDbConnectionMessage,
  sanitizeDbErrorMessage,
  stripDbCommandPrefix,
} from './db-error-message';

describe('db-error-message', () => {
  it('auth por engine vira frase curta', () => {
    expect(
      friendlyDbAuthMessage('password authentication failed for "u"'),
    ).toMatch(/usuário ou senha inválidos/i);
    expect(friendlyDbAuthMessage("Login failed for user 'sa'.")).toMatch(
      /usuário ou senha inválidos/i,
    );
    expect(
      friendlyDbAuthMessage('ORA-01017: invalid username/password'),
    ).toMatch(/usuário ou senha inválidos/i);
    expect(friendlyDbAuthMessage('connection refused')).toBeNull();
  });

  it('conexão recusada/timeout vira frase com host', () => {
    expect(
      friendlyDbConnectionMessage(
        'connect ECONNREFUSED 1.2.3.4:5432',
        'h',
        5432,
      ),
    ).toBe(
      'Não foi possível conectar ao banco de dados em h:5432 — verifique a conexão.',
    );
    expect(
      friendlyDbConnectionMessage('ORA-12541: TNS:no listener', 'h', 1521),
    ).toContain('h:1521');
    expect(friendlyDbConnectionMessage('语法错误', 'h', 1)).toBeNull();
  });

  it('tira o "Command failed:" e mantém o tail do servidor', () => {
    const wall =
      'Command failed: C:\\Program Files\\PACA\\app\\bin\\pgsql\\17\\psql.exe -h localhost -p 5432 -U *** -d *** -v ON_ERROR_STOP=1 -c SHOW server_version_num\n' +
      'psql: error: connection to server at "localhost" (::1), port 5432 failed: FATAL:  autenticação do tipo senha falhou para o usuário "***"';
    const out = sanitizeDbErrorMessage(wall, 'localhost', 5432);
    expect(out).toMatch(/usuário ou senha inválidos/i);
    expect(out).not.toContain('Program Files');
    expect(out).not.toContain('Command failed');
  });

  it('tail útil sem prefixo passa (ex.: banco inexistente)', () => {
    const out = sanitizeDbErrorMessage(
      'psql: error: database "x" does not exist',
      'h',
      5432,
    );
    expect(out).toContain('does not exist');
    expect(out).not.toContain('Command failed');
  });

  it('só linha de comando vira fallback genérico', () => {
    expect(stripDbCommandPrefix('Command failed: C:\\x.exe -h y')).toBe(
      'falha na operação com o banco de dados.',
    );
  });
});
