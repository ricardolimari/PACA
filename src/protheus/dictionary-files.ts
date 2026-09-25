/**
 * Classificação de arquivos de dicionário de dados (pacotes acumulados TOTVS).
 *
 * Pacotes acumulados trazem, além dos patches (.ptm/.upd/.pak), os arquivos de
 * dicionário — `sx*.txt` (ex.: sxsbra.txt) e `*.unq` (ex.: sx2.unq) —
 * normalmente dentro de uma pasta de país (ex.: "bra/"). O helper centraliza
 * a detecção para o upload (checklist próprio) e o deploy (cópia para o
 * systemload do appserver principal de produção).
 */

/** Basename tolerante a separador Windows/posix. */
function basenameOf(name: string): string {
  const parts = name.split(/[\\/]/);
  return parts[parts.length - 1] ?? '';
}

/**
 * true quando o BASENAME casa /^sx.*\.txt$/i OU tem extensão .unq
 * (case-insensitive). Ex.: sxsbra.txt, SXSBRA.TXT, sx2.unq → true;
 * sdfpacote.txt, hlpdf010.txt, menu.xnu, patch.ptm → false.
 */
export function isDictionaryFileName(name: string): boolean {
  const base = basenameOf(String(name ?? '')).trim();
  if (!base) return false;
  if (/\.unq$/i.test(base)) return true;
  return /^sx.*\.txt$/i.test(base);
}

/**
 * Primeiro segmento de pasta do entryName (tolerante a '/' e '\\').
 * Ex.: "bra/sxsbra.txt" → "bra"; "sxsbra.txt" (sem pasta) → "(raiz)".
 */
export function dictionaryCountryGroup(entryName: string): string {
  const name = String(entryName ?? '');
  const idx = name.search(/[\\/]/);
  if (idx < 0) return '(raiz)';
  const first = name.slice(0, idx).trim();
  return first || '(raiz)';
}
