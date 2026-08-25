import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix listPatchSources - restore to correct syntax
content = content.replace(
    '''private listPatchSources(patchPath: string): string[] {
    const extensions = ['.prw', '.prx', '.ch', '.apo', '.tlpp'];
    try {
      const entries = readdirSync(patchPath: patchPaths.join(', '), { withFileTypes: true });
      const files = entries
        .filter(
          (e) =>
            e.isFile() &&
            extensions.some((ext) => e.name.toLowerCase().endsWith(ext)),
        )
        .map((e) => join(patchPath: patchPaths.join(', '), e.name));
      return files;
    } catch {
      return [patchPath];
    }
  }''',
    '''private listPatchSources(patchPath: string): string[] {
    const extensions = ['.prw', '.prx', '.ch', '.apo', '.tlpp'];
    try {
      const entries = readdirSync(patchPath, { withFileTypes: true });
      const files = entries
        .filter(
          (e) =>
            e.isFile() &&
            extensions.some((ext) => e.name.toLowerCase().endsWith(ext)),
        )
        .map((e) => join(patchPath, e.name));
      return files;
    } catch {
      return [patchPath];
    }
  }'''
)

# Also fix resolvePatchTarget if it has the same issue
content = content.replace(
    '''private resolvePatchTarget(patchPath: string): string | undefined {
    if (this.isPatchFile(patchPath)) {
      return patchPath;
    }
    try {
      const entries = readdirSync(patchPath: patchPaths.join(', '), { withFileTypes: true });
      const patches = entries
        .filter(
          (e) => e.isFile() && /\\.(ptm|upd|pak)$/i.test(e.name),
        )
        .map((e) => join(patchPath: patchPaths.join(', '), e.name));
      return patches.sort((a, b) => b.length - a.length)[0];
    } catch {
      return undefined;
    }
  }''',
    '''private resolvePatchTarget(patchPath: string): string | undefined {
    if (this.isPatchFile(patchPath)) {
      return patchPath;
    }
    try {
      const entries = readdirSync(patchPath, { withFileTypes: true });
      const patches = entries
        .filter(
          (e) => e.isFile() && /\\.(ptm|upd|pak)$/i.test(e.name),
        )
        .map((e) => join(patchPath, e.name));
      return patches.sort((a, b) => b.length - a.length)[0];
    } catch {
      return undefined;
    }
  }'''
)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done fixing listPatchSources and resolvePatchTarget")