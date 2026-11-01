import { resolve, sep } from 'node:path';

/** `true` se `target` é a própria pasta `root` ou está dentro dela (sem diferenciar maiúsculas, como o Windows). */
export function isInsideRoot(target: string, root: string): boolean {
  const t = resolve(target).toLowerCase();
  const r = resolve(root).toLowerCase();
  return t === r || t.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** Usuários que não são admin só leem/gravam .ini dentro das pastas configuradas (bin, License, DBAccess, TSS). */
export function isAllowedIniPath(target: string, roots: string[]): boolean {
  const clean = String(target ?? '')
    .split('::')[0]
    .trim();
  if (!clean) return false;
  return roots.filter(Boolean).some((root) => isInsideRoot(clean, root));
}
