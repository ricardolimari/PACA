/**
 * Classificação de arquivos de dicionário de dados (pacotes acumulados TOTVS).
 *
 * Pacotes acumulados trazem, além dos patches (.ptm/.upd/.pak), os arquivos
 * de dicionário em dois formatos: `sx*.txt` (ex.: sxsbra.txt) e `*.unq`
 * (ex.: sx2.unq), soltos ou dentro de uma pasta de país (ex.: "bra/"); e o
 * dicionário SDF do acumulado (ex.: 12.1.2510) em `sdf/<país>/` — TODO o
 * conteúdo da pasta do país (ex.: "sdf/bra/sdfbra.txt",
 * "sdf/bra/hlpdfpor.txt") é dicionário. O helper centraliza a detecção
 * para o upload (checklist próprio) e o deploy (cópia para o systemload do
 * appserver principal de produção).
 */

/** Basename tolerante a separador Windows/posix. */
function basenameOf(name: string): string {
  const parts = name.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

/**
 * Dicionário SDF do acumulado: caminho `sdf/<país>/<arquivo>` (separador '/'
 * ou '\\'), país de 2+ caracteres. Retorna o país capturado ou null quando
 * o caminho não é esse formato (dir "sdf/", "sdf/arg/" e arquivos fora de
 * sdf/ não casam).
 */
const SDF_COUNTRY_RE = /^sdf[\\/]([a-z0-9_-]{2,})[\\/][^\\/]+$/i;

function sdfCountryOf(entryName: string): string | null {
  const m = SDF_COUNTRY_RE.exec(String(entryName ?? ''));
  return m ? (m[1] ?? null) : null;
}

/**
 * true quando o BASENAME casa /^sx.*\.txt$/i OU tem extensão .unq
 * (case-insensitive), OU o caminho completo é dicionário SDF do acumulado
 * (sdf/<país>/<arquivo>). Ex.: sxsbra.txt, SXSBRA.TXT, sx2.unq,
 * sdf/bra/sdfbra.txt, sdf/arg/hlpdfspa.txt → true; sdfpacote.txt,
 * hlpdf010.txt, menu.xnu, patch.ptm, "sdf/", "sdf/bra/" (dir) → false.
 */
export function isDictionaryFileName(name: string): boolean {
  const raw = String(name ?? '');
  const base = basenameOf(raw).trim();
  if (!base) return false;
  if (/\.unq$/i.test(base)) return true;
  if (/^sx.*\.txt$/i.test(base)) return true;
  return sdfCountryOf(raw) !== null;
}

/**
 * País do dicionário: caminho sdf/<país>/<arquivo> devolve o país capturado
 * (ex.: "sdf/bra/sdfbra.txt" → "bra"); demais caminhos devolvem o primeiro
 * segmento de pasta (tolerante a '/' e '\\'; ex.: "bra/sxsbra.txt" → "bra")
 * ou "(raiz)" sem pasta (ex.: "sxsbra.txt").
 */
export function dictionaryCountryGroup(entryName: string): string {
  const name = String(entryName ?? '');
  const sdf = sdfCountryOf(name);
  if (sdf) return sdf;
  const idx = name.search(/[\\/]/);
  if (idx < 0) return '(raiz)';
  const first = name.slice(0, idx).trim();
  return first || '(raiz)';
}
