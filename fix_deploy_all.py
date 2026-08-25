import re

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Fix resolvePatchActions to use patchPaths array and normalizePatchFiles
old_resolve_patch_actions = '''  private resolvePatchActions(
    cfg: RpoConfig,
    patchPath: string,
  ): { validate: string; apply: string } {
    if (this.resolvePatchTarget(patchPath)) {
      return { validate: 'patchValidate', apply: 'patchApply' };
    }
    return {
      validate: cfg.validateAction || 'compile',
      apply: cfg.applyAction || 'compile',
    };
  }'''

new_resolve_patch_actions = '''  private resolvePatchActions(
    cfg: RpoConfig,
    patchPaths: string[],
  ): { validate: string; apply: string } {
    const normalized = this.normalizePatchFiles(patchPaths);
    if (normalized.type === 'patch') {
      return { validate: 'patchValidate', apply: 'patchApply' };
    }
    return {
      validate: cfg.validateAction || 'compile',
      apply: cfg.applyAction || 'compile',
    };
  }'''

content = content.replace(old_resolve_patch_actions, new_resolve_patch_actions)

# 2. Fix all patchPath -> patchPaths in deployLocked method body
# Line 1376: Deploy iniciado log
content = content.replace(
    '`Deploy iniciado: patch "${patchPath}", ambiente "${environmentId}".`,',
    '`Deploy iniciado: patch "${patchPaths.join(\', \')}", ambiente "${environmentId}".`,'
)

# Line 1419: resolvePatchActions call
content = content.replace(
    'const actions = this.resolvePatchActions(cfg, patchPath);',
    'const actions = this.resolvePatchActions(cfg, patchPaths);'
)

# Line 1431: buildScript auth call
content = content.replace(
    'this.buildScript(\n          cfg,\n          \'auth\',\n          server,\n          compilaSection.sectionName,\n          patchPath,\n        ),',
    'this.buildScript(\n          cfg,\n          \'auth\',\n          server,\n          compilaSection.sectionName,\n          patchPaths,\n        ),'
)

# Line 1535: buildScript validate call
content = content.replace(
    'this.buildScript(\n          cfg,\n          actions.validate,\n          server,\n          compilaSection.sectionName,\n          patchPath,\n        ),',
    'this.buildScript(\n          cfg,\n          actions.validate,\n          server,\n          compilaSection.sectionName,\n          patchPaths,\n        ),'
)

# Line 1576: buildScript apply call
content = content.replace(
    'this.buildScript(\n          cfg,\n          actions.apply,\n          server,\n          compilaSection.sectionName,\n          patchPath,\n        ),',
    'this.buildScript(\n          cfg,\n          actions.apply,\n          server,\n          compilaSection.sectionName,\n          patchPaths,\n        ),'
)

# 3. Fix manifest patchPath to store joined paths
content = content.replace(
    'patchPath,',
    'patchPaths.join(\', \'),'
)

with open(r'C:\IA\PACA\src\protheus\rpo-deploy.service.ts', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done fixing rpo-deploy.service.ts")