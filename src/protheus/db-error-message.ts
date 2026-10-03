/**
 * Frases curtas para falhas de banco na Réplica (listar/clonar) e no
 * checkup. O técnico redigido fica no log/auditoria; a UI recebe só o
 * essencial, nunca caminho de binário nem linha de comando.
 */

export const DB_AUTH_FRIENDLY =
  'Usuário ou senha inválidos para o banco de dados. Confira em Configurações.';

/** Falha de login por engine (também usada dentro dos services). */
export function friendlyDbAuthMessage(text: string): string | null {
  if (
    /password authentication failed|28P01|role "[^"]*" does not exist|Login failed for user|18456|ORA-01017|invalid username\/password|autentica.{0,4}o do tipo senha falhou|falhou para o usu.{0,4}rio|senha (incorreta|inválida|invalida)/i.test(
      text,
    )
  ) {
    return DB_AUTH_FRIENDLY;
  }
  return null;
}

const CONNECTION_MARKERS =
  /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH|EHOSTDOWN|ENETUNREACH|Connection refused|connect timed out|could not connect|connection to server .* failed|TNS:could not resolve|ORA-12154|ORA-12541|ORA-12514/i;

/** Sem resposta / fora do ar: frase curta com host (quando conhecido). */
export function friendlyDbConnectionMessage(
  text: string,
  host?: string,
  port?: number | string,
): string | null {
  if (!CONNECTION_MARKERS.test(text)) return null;
  const where =
    host && String(host).trim()
      ? ` em ${String(host).trim()}${port ? `:${port}` : ''}`
      : '';
  return `Não foi possível conectar ao banco de dados${where} — verifique se o serviço está no ar.`;
}

/**
 * Tira o `Command failed: <binário + args>` do execFile, mantendo o tail do
 * servidor (ex.: `database "x" does not exist`), que é útil. Sem tail,
 * devolve fallback genérico.
 */
export function stripDbCommandPrefix(text: string): string {
  const lines = String(text ?? '').split(/\r?\n/);
  const rest =
    lines.length > 0 && lines[0].trim().startsWith('Command failed:')
      ? lines.slice(1)
      : lines;
  const tail = rest
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ');
  return tail || 'falha na operação com o banco de dados.';
}

/**
 * Texto final para a UI: auth → conexão (com host/porta) → tail limpo.
 * Idempotente (pode receber texto já amigável).
 */
export function sanitizeDbErrorMessage(
  text: string,
  host?: string,
  port?: number | string,
): string {
  const raw = String(text ?? '');
  return (
    friendlyDbAuthMessage(raw) ??
    friendlyDbConnectionMessage(raw, host, port) ??
    stripDbCommandPrefix(raw)
  );
}
