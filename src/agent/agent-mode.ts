/**
 * Modo de execução do PACA.
 *
 * - principal (padrão): painel web + login de usuários; pode cadastrar agentes e operar servidores remotos.
 * - agent: roda em outro servidor, sem painel nem login; só atende o PACA principal, com o token de
 *   pareamento (`Authorization: Bearer <token>`). Ativado por `PACA_MODE=agent` no ambiente do serviço.
 */
export function isAgentMode(): boolean {
  return (process.env.PACA_MODE ?? '').trim().toLowerCase() === 'agent';
}
