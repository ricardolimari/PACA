import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix validation in deployLocked
content = content.replace(
    'if (!patchPath || !existsSync(patchPath)) {\n      return {\n        ok: false,\n        error: `A pasta do patch "${patchPath}" não existe.`,\n      };\n    }',
    'if (!patchPaths || patchPaths.length === 0) {\n      return {\n        ok: false,\n        error: `Nenhum arquivo informado.`,\n      };\n    }\n    for (const p of patchPaths) {\n      if (!existsSync(p)) {\n        return {\n          ok: false,\n          error: `Arquivo não encontrado: "${p}"`,\n        };\n      }\n    }'
)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done")