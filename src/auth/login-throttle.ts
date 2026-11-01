/**
 * Freio de tentativas de login (em memória, por processo): depois de MAX_FAILURES senhas erradas
 * para o mesmo usuário+origem dentro da janela, bloqueia por LOCK_MS. Um acerto zera o contador.
 * Há também um teto por origem (varrer usuários diferentes da mesma máquina).
 */
const WINDOW_MS = 10 * 60_000;
const LOCK_MS = 5 * 60_000;
const MAX_FAILURES = 5;
const MAX_FAILURES_PER_IP = 20;

interface Entry {
  failures: number[];
  lockedUntil: number;
}

export class LoginThrottle {
  private readonly byUser = new Map<string, Entry>();
  private readonly byIp = new Map<string, Entry>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  /** Segundos restantes de bloqueio (0 = pode tentar). */
  retryAfterSeconds(username: string, ip: string): number {
    const t = this.now();
    const until = Math.max(
      this.byUser.get(this.userKey(username, ip))?.lockedUntil ?? 0,
      this.byIp.get(ip)?.lockedUntil ?? 0,
    );
    return until > t ? Math.ceil((until - t) / 1000) : 0;
  }

  recordFailure(username: string, ip: string): void {
    this.bump(this.byUser, this.userKey(username, ip), MAX_FAILURES);
    this.bump(this.byIp, ip, MAX_FAILURES_PER_IP);
    this.prune();
  }

  recordSuccess(username: string, ip: string): void {
    this.byUser.delete(this.userKey(username, ip));
  }

  private userKey(username: string, ip: string): string {
    return `${username.trim().toLowerCase()}|${ip}`;
  }

  private bump(map: Map<string, Entry>, key: string, max: number): void {
    const t = this.now();
    const entry = map.get(key) ?? { failures: [], lockedUntil: 0 };
    entry.failures = entry.failures.filter((at) => t - at < WINDOW_MS);
    entry.failures.push(t);
    if (entry.failures.length >= max) {
      entry.lockedUntil = t + LOCK_MS;
      entry.failures = [];
    }
    map.set(key, entry);
  }

  private prune(): void {
    if (this.byUser.size + this.byIp.size < 1000) return;
    const t = this.now();
    for (const map of [this.byUser, this.byIp]) {
      for (const [key, e] of map) {
        if (
          e.lockedUntil < t &&
          e.failures.every((at) => t - at >= WINDOW_MS)
        ) {
          map.delete(key);
        }
      }
    }
  }
}
