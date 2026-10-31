/** Fonte (.prw .prx .tlpp .ch .apo) ou patch (.ptm .upd .pak): é o que o PACA compila/aplica. ZIP fica de fora. */
const SOURCE_OR_PATCH_RE = /\.(prw|prx|tlpp|ch|apo|ptm|upd|pak)$/i;

/** Só o nome do arquivo (sem pasta). */
function leaf(name: string): string {
  return String(name ?? '')
    .split(/[\\/]/)
    .pop()!
    .trim();
}

/** Nomes de fonte/patch com espaço — não são aceitos (o PACA bloqueia no envio). Sem repetição. */
export function namesWithSpaces(names: string[]): string[] {
  const out: string[] = [];
  for (const raw of names) {
    const n = leaf(raw);
    if (n && SOURCE_OR_PATCH_RE.test(n) && /\s/.test(n) && !out.includes(n)) {
      out.push(n);
    }
  }
  return out;
}

/** Sugestão de nome: espaços viram "_" (ex.: "OGX009 NF.PRW" -> "OGX009_NF.PRW"). */
export function suggestNameWithoutSpaces(name: string): string {
  return leaf(name).replace(/\s+/g, '_');
}
