import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix listPatchSources - should use patchPath (single string), not patchPaths
content = content.replace(
    'private listPatchSources(patchPath: string): string[] {\n    const extensions = [\'\\.prw\', \'\\.prx\', \'\\.ch\', \'\\.apo\', \'\\.tlpp\'];\n    try {\n      const entries = readdirSync(patchPaths.join(\', \'), { withFileTypes: true });\n      const files = entries\n        .filter(\n          (e) =>\n            e.isFile() &&\n            extensions.some((ext) => e.name.toLowerCase().endsWith(ext)),\n        )\n        .map((e) => join(patchPaths.join(\', \'), e.name));\n      return files;\n    } catch {\n      return [patchPath];\n    }\n  }',
    'private listPatchSources(patchPath: string): string[] {\n    const extensions = [\'\\.prw\', \'\\.prx\', \'\\.ch\', \'\\.apo\', \'\\.tlpp\'];\n    try {\n      const entries = readdirSync(patchPath, { withFileTypes: true });\n      const files = entries\n        .filter(\n          (e) =>\n            e.isFile() &&\n            extensions.some((ext) => e.name.toLowerCase().endsWith(ext)),\n        )\n        .map((e) => join(patchPath, e.name));\n      return files;\n    } catch {\n      return [patchPath];\n    }\n  }'
)

# Fix resolvePatchTarget - should use patchPath (single string), not patchPaths
content = content.replace(
    'private resolvePatchTarget(patchPath: string): string | undefined {\n    if (this.isPatchFile(patchPath)) {\n      return patchPath;\n    }\n    try {\n      const entries = readdirSync(patchPaths.join(\', \'), { withFileTypes: true });\n      const patches = entries\n        .filter(\n          (e) => e.isFile() && /\\.(ptm|upd|pak)$/i.test(e.name),\n        )\n        .map((e) => join(patchPaths.join(\', \'), e.name));\n      return patches.sort((a, b) => b.length - a.length)[0];\n    } catch {\n      return undefined;\n    }\n  }',
    'private resolvePatchTarget(patchPath: string): string | undefined {\n    if (this.isPatchFile(patchPath)) {\n      return patchPath;\n    }\n    try {\n      const entries = readdirSync(patchPath, { withFileTypes: true });\n      const patches = entries\n        .filter(\n          (e) => e.isFile() && /\\.(ptm|upd|pak)$/i.test(e.name),\n        )\n        .map((e) => join(patchPath, e.name));\n      return patches.sort((a, b) => b.length - a.length)[0];\n    } catch {\n      return undefined;\n    }\n  }'
)

# Fix manifest - RpoManifest expects patchPath: string, so store joined string
content = content.replace(
    'patchPaths.join(\', \'),',
    'patchPath: patchPaths.join(\', \'),'
)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done fixing")