import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# Fix the literal \n in method signatures
content = content.replace('async deploy(\\n    environmentId: string,\\n    patchPaths: string[],', 'async deploy(\n    environmentId: string,\n    patchPaths: string[],')
content = content.replace('private async deployLocked(\\n    environmentId: string,\\n    patchPaths: string[],', 'private async deployLocked(\n    environmentId: string,\n    patchPaths: string[],')

# Also fix buildScript signature if it has the same issue
content = content.replace('buildScript(\\n    cfg: RpoConfig,\\n    action: string,\\n    server: string,\\n    environmentName: string,\\n    patchPaths: string[],', 'buildScript(\n    cfg: RpoConfig,\n    action: string,\n    server: string,\n    environmentName: string,\n    patchPaths: string[],')

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Fixed literal newlines")