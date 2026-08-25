with open(r'C:\IA\PACA\src\web\static\index.html', 'r', encoding='utf-8') as f:
    content = f.read()

# Update rpoDeploy function to use file input and validate mixed types
old_rpo_deploy = '''      async function rpoDeploy() {
        const patchPath = $('rpo-patch-path').value.trim();
        if (!rpoEnv || !patchPath) {
          setStatus('Selecione o ambiente e informe a pasta do patch.', 'error');
          return;
        }'''

new_rpo_deploy = '''      async function rpoDeploy() {
        // Get files from file input (multi-select) or text input (folder path for legacy)
        const fileInput = $('rpo-patch-files');
        const patchPaths = fileInput && fileInput.files.length > 0
          ? Array.from(fileInput.files).map(f => f.name)
          : ($('rpo-patch-path').value.trim() ? [$('rpo-patch-path').value.trim()] : []);
        
        // Validate: block mixing patch (.ptm/.upd/.pak) with source (.prw/.tlpp/.prx/.ch/.apo)
        const patchExts = ['.ptm', '.upd', '.pak'];
        const sourceExts = ['.prw', '.tlpp', '.prx', '.ch', '.apo'];
        let hasPatch = false;
        let hasSource = false;
        for (const name of patchPaths) {
          const lower = name.toLowerCase();
          if (patchExts.some(ext => lower.endsWith(ext))) hasPatch = true;
          if (sourceExts.some(ext => lower.endsWith(ext))) hasSource = true;
        }
        if (hasPatch && hasSource) {
          setStatus('Selecione apenas um patch pronto (.ptm/.upd/.pak) OU um ou mais arquivos de fonte (.prw/.tlpp/.prx/.ch/.apo), não os dois juntos.', 'error');
          return;
        }
        if (!rpoEnv || patchPaths.length === 0) {
          setStatus('Selecione o ambiente e informe o(s) arquivo(s) de patch/fonte.', 'error');
          return;
        }'''

content = content.replace(old_rpo_deploy, new_rpo_deploy)

# Update the fetch body to send patchPaths array
old_fetch_body = '''body: JSON.stringify({
                environmentId: rpoEnv,
                patchPath,
                restart,
                confirmCloneCompila,
                ...creds,
              }),'''

new_fetch_body = '''body: JSON.stringify({
                environmentId: rpoEnv,
                patchPaths,
                restart,
                confirmCloneCompila,
                ...creds,
              }),'''

content = content.replace(old_fetch_body, new_fetch_body)

# Update rpoSchedule to also use patchPaths
old_rpo_schedule = '''      async function rpoSchedule() {
        const patchPath = $('rpo-patch-path').value.trim();
        const when = $('rpo-when').value;
        if (!rpoEnv || !patchPath || !when) {
          setStatus('Selecione o ambiente, a pasta do patch e a data/hora.', 'error');
          return;
        }'''

new_rpo_schedule = '''      async function rpoSchedule() {
        const fileInput = $('rpo-patch-files');
        const patchPaths = fileInput && fileInput.files.length > 0
          ? Array.from(fileInput.files).map(f => f.name)
          : ($('rpo-patch-path').value.trim() ? [$('rpo-patch-path').value.trim()] : []);
        
        // Validate: block mixing patch with source
        const patchExts = ['.ptm', '.upd', '.pak'];
        const sourceExts = ['.prw', '.tlpp', '.prx', '.ch', '.apo'];
        let hasPatch = false;
        let hasSource = false;
        for (const name of patchPaths) {
          const lower = name.toLowerCase();
          if (patchExts.some(ext => lower.endsWith(ext))) hasPatch = true;
          if (sourceExts.some(ext => lower.endsWith(ext))) hasSource = true;
        }
        if (hasPatch && hasSource) {
          setStatus('Selecione apenas um patch pronto (.ptm/.upd/.pak) OU um ou mais arquivos de fonte (.prw/.tlpp/.prx/.ch/.apo), não os dois juntos.', 'error');
          return;
        }
        if (!rpoEnv || patchPaths.length === 0 || !$('rpo-when').value) {
          setStatus('Selecione o ambiente, o(s) arquivo(s) de patch/fonte e a data/hora.', 'error');
          return;
        }'''

content = content.replace(old_rpo_schedule, new_rpo_schedule)

# Update rpoSchedule fetch body to send patchPaths
old_schedule_fetch = '''payload: { environmentId: rpoEnv, patchPath },'''

new_schedule_fetch = '''payload: { environmentId: rpoEnv, patchPaths },'''

content = content.replace(old_schedule_fetch, new_schedule_fetch)

with open(r'C:\IA\PACA\src\web\static\index.html', 'w', encoding='utf-8') as f:
    f.write(content)

print("Done updating rpoDeploy and rpoSchedule")