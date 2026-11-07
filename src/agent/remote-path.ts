/**
 * Caminho do proxy para servidor remoto: `/api/remote/<id>/<resto>` chega ao agente como `/api/<resto>`.
 * O AuthGuard usa o caminho "desembrulhado" para decidir a permissão — quem pode parar um serviço aqui é
 * quem pode parar no servidor remoto, nem mais nem menos.
 */
export function unwrapRemotePath(path: string): string | null {
  const m = /^\/api\/remote\/[^/]+(\/.*)?$/.exec(path);
  if (!m) return null;
  return '/api' + (m[1] ?? '/');
}
