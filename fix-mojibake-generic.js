/**
 * Generic Mojibake Fix - Reverses UTF-8 misread as Latin-1/Windows-1252
 * 
 * Algorithm:
 * 1. Read file as UTF-8 (gets corrupted string)
 * 2. Interpret that string as Latin-1 to reconstruct original UTF-8 bytes
 * 3. Decode those bytes as UTF-8
 * 4. Write back as UTF-8
 * 
 * Works for ANY character without needing a pattern list.
 */

const fs = require('fs');
const path = require('path');

function corrigirMojibake(textoCorrompido) {
    // Reinterpret corrupted string as Latin-1 bytes, then decode as UTF-8
    const bytes = Buffer.from(textoCorrompido, 'latin1');
    return bytes.toString('utf-8');
}

function isLikelyCorrupted(text) {
    // Heuristic: text has mojibake if applying fix produces valid UTF-8
    // that's different from original and doesn't introduce replacement chars
    try {
        const fixed = Buffer.from(text, 'latin1').toString('utf-8');
        if (fixed === text) return false; // no change needed
        
        // Check if fixed is valid UTF-8
        const check = Buffer.from(fixed, 'utf-8').toString('utf-8');
        if (check !== fixed) return false; // invalid UTF-8
        if (fixed.includes('\uFFFD')) return false; // has replacement chars
        
        // Additional: fixed should have fewer or equal high-Latin-1 chars
        const originalHigh = (text.match(/[\u0080-\u00FF]/g) || []).length;
        const fixedHigh = (fixed.match(/[\u0080-\u00FF]/g) || []).length;
        
        // If fixed has significantly fewer high-Latin-1 chars, likely was corrupted
        return fixedHigh < originalHigh || fixed.length < text.length;
    } catch {
        return false;
    }
}

function fixFile(filePath, options = {}) {
    const { dryRun = false, verbose = false } = options;
    
    try {
        // Read as UTF-8 (corrupted text)
        const content = fs.readFileSync(filePath, 'utf-8');
        
        // Check if whole file appears corrupted
        if (isLikelyCorrupted(content)) {
            const fixed = Buffer.from(content, 'latin1').toString('utf-8');
            
            if (!dryRun) {
                fs.writeFileSync(filePath, fixed, 'utf-8');
            }
            
            if (verbose) {
                console.log(`  Fixed entire file`);
            }
            return { fixed: true, type: 'full-file' };
        }
        
        // For HTML/JS/TS files, we might want to only fix string literals
        // But for simplicity and correctness, if the whole file passes the test,
        // it's likely a text file that was fully corrupted
        
        return { fixed: false };
    } catch (error) {
        return { error: error.message };
    }
}

// Main CLI
const args = process.argv.slice(2);
const command = args[0];

if (command === 'fix') {
    const targetPath = args[1];
    if (!targetPath) {
        console.error('Usage: node fix-mojibake-generic.js fix <file-or-dir>');
        process.exit(1);
    }
    
    const fullPath = path.resolve(targetPath);
    const EXTS = ['.ts', '.tsx', '.js', '.jsx', '.json', '.html', '.md', '.css', '.scss'];
    const EXCLUDE_DIRS = ['node_modules', 'dist', 'build', '.git', 'dist-install', 'graphify-out', '__pycache__'];
    
    let totalFixed = 0;
    let totalErrors = 0;
    
    function walk(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!EXCLUDE_DIRS.includes(entry.name)) walk(full);
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (['.ts', '.tsx', '.js', '.jsx', '.json', '.html', '.md', '.css', '.scss'].includes(path.extname(entry.name).toLowerCase())) {
                    const result = fixFile(full, { verbose: true });
                    if (result.fixed) {
                        console.log(`Fixed: ${path.relative(process.cwd(), full)}`);
                        totalFixed++;
                    } else if (result.error) {
                        console.error(`Error: ${path.relative(process.cwd(), full)} - ${result.error}`);
                        totalErrors++;
                    }
                }
            }
        }
    }
    
    const stat = fs.statSync(fullPath);
    if (stat.isDirectory()) {
        walk(fullPath);
        console.log(`\nDone. Files fixed: ${totalFixed}, Errors: ${totalErrors}`);
    } else {
        const result = fixFile(fullPath, { verbose: true });
        if (result.fixed) {
            console.log(`Fixed: ${fullPath}`);
        } else if (result.error) {
            console.error(`Error: ${result.error}`);
        } else {
            console.log(`No mojibake detected`);
        }
    }
    process.exit(0);
}

if (command === 'check') {
    // Check for any invalid UTF-8 or replacement chars
    const targetPath = args[1] || process.cwd();
    const fullPath = path.resolve(targetPath);
    const EXCLUDE_DIRS = ['node_modules', 'dist', 'build', '.git', 'dist-install', 'graphify-out'];
    
    let issues = 0;
    
    function checkFile(filePath) {
        try {
            const content = fs.readFileSync(filePath, 'utf-8');
            // Check for replacement chars
            const replCount = (content.match(/\uFFFD/g) || []).length;
            if (replCount > 0) {
                console.log(`REPLACEMENT CHARS: ${path.relative(process.cwd(), filePath)} - ${replCount} occurrences`);
                issues += replCount;
            }
            // Check for invalid UTF-8 sequences by round-tripping
            try {
                const check = Buffer.from(content, 'utf-8').toString('utf-8');
                if (check !== content) {
                    console.log(`INVALID UTF-8: ${path.relative(process.cwd(), filePath)}`);
                    issues++;
                }
            } catch {
                console.log(`INVALID UTF-8 (throw): ${path.relative(process.cwd(), filePath)}`);
                issues++;
            }
        } catch (e) {
            console.log(`READ ERROR: ${path.relative(process.cwd(), filePath)} - ${e.message}`);
        }
    }
    
    function walk(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!['node_modules', '.git', 'graphify-out', '__pycache__'].includes(entry.name)) {
                    walk(full);
                }
            } else if (entry.isFile()) {
                const ext = path.extname(entry.name).toLowerCase();
                if (['.ts', '.tsx', '.js', '.jsx', '.json', '.html', '.md', '.css', '.scss', '.txt'].includes(ext)) {
                    checkFile(full);
                }
            }
        }
    }
    
    walk(fullPath);
    console.log(`\nCheck complete. Issues found: ${issues}`);
    process.exit(issues > 0 ? 1 : 0);
}

if (!command || command === 'help') {
    console.log('Usage:');
    console.log('  node fix-mojibake-generic.js fix <path>    - Fix mojibake in file or directory');
    console.log('  node fix-mojibake-generic.js check <path>  - Check for replacement chars / invalid UTF-8');
    console.log('');
    console.log('Algorithm: reads UTF-8 file, interprets as Latin-1, decodes as UTF-8');
    console.log('This reverses: UTF-8 -> misread as Latin-1 -> re-encoded as UTF-8');
    process.exit(0);
}