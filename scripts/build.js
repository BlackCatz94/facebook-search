import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import JavaScriptObfuscator from 'javascript-obfuscator';
import archiver from 'archiver';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const RELEASE_DIR = path.join(ROOT, 'release');

const OBFUSCATOR_OPTIONS = {
  compact: true,
  controlFlowFlattening: false,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: 'hexadecimal',
  log: false,
  numbersToExpressions: true,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayEncoding: ['base64'],
  stringArrayThreshold: 0.75,
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
  reservedNames: ['^chrome$', '^browser$'],
};

const INCLUDE_TOP_LEVEL = new Set(['manifest.json', 'background', 'content', 'lib', 'sidepanel', 'icons']);

const COPY_AS_IS_EXTENSIONS = new Set([
  '.html',
  '.css',
  '.json',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.ico',
]);

const SKIP_DIRS = new Set(['node_modules', 'dist', 'release', 'test', 'scripts', '.git']);

function readManifestVersion() {
  const manifestPath = path.join(ROOT, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return manifest.version || '0.0.0';
}

function emptyDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function collectFiles(dir, files = [], relativeRoot = '') {
  if (!fs.existsSync(dir)) return files;

  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = relativeRoot ? path.join(relativeRoot, entry.name) : entry.name;

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFiles(fullPath, files, relativePath);
      continue;
    }

    files.push({ fullPath, relativePath });
  }

  return files;
}

function shouldCopyAsIs(filePath) {
  return COPY_AS_IS_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function obfuscateFile(sourcePath, targetPath) {
  const source = fs.readFileSync(sourcePath, 'utf8');
  const result = JavaScriptObfuscator.obfuscate(source, OBFUSCATOR_OPTIONS);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, result.getObfuscatedCode(), 'utf8');
}

function copyFile(sourcePath, targetPath) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.copyFileSync(sourcePath, targetPath);
}

async function createZip(sourceDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });

  await new Promise((resolve, reject) => {
    const output = fs.createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    output.on('close', resolve);
    archive.on('error', reject);

    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize();
  });
}

async function build() {
  const version = readManifestVersion();
  const zipName = `facebook-search-helper-v${version}.zip`;
  const zipPath = path.join(RELEASE_DIR, zipName);

  console.log('[build] Cleaning output directories…');
  emptyDir(DIST);
  fs.mkdirSync(RELEASE_DIR, { recursive: true });

  const sourceFiles = [];

  for (const name of INCLUDE_TOP_LEVEL) {
    const fullPath = path.join(ROOT, name);
    if (!fs.existsSync(fullPath)) continue;

    if (fs.statSync(fullPath).isDirectory()) {
      sourceFiles.push(...collectFiles(fullPath, [], name));
      continue;
    }

    sourceFiles.push({ fullPath, relativePath: name });
  }

  let jsCount = 0;
  let assetCount = 0;

  for (const { fullPath, relativePath } of sourceFiles) {
    const targetPath = path.join(DIST, relativePath);

    if (path.extname(fullPath).toLowerCase() === '.js') {
      console.log(`[build] Obfuscating ${relativePath}`);
      obfuscateFile(fullPath, targetPath);
      jsCount += 1;
      continue;
    }

    if (shouldCopyAsIs(fullPath)) {
      console.log(`[build] Copying ${relativePath}`);
      copyFile(fullPath, targetPath);
      assetCount += 1;
    }
  }

  if (!fs.existsSync(path.join(DIST, 'manifest.json'))) {
    throw new Error('manifest.json was not copied to dist/. Build aborted.');
  }

  console.log(`[build] Creating ${zipName}…`);
  await createZip(DIST, zipPath);

  const zipSizeKb = Math.round(fs.statSync(zipPath).size / 1024);
  console.log(`[build] Done.`);
  console.log(`[build] Obfuscated ${jsCount} JS file(s), copied ${assetCount} asset(s).`);
  console.log(`[build] Output: ${path.relative(ROOT, DIST)}`);
  console.log(`[build] Zip: ${path.relative(ROOT, zipPath)} (${zipSizeKb} KB)`);
}

build().catch((error) => {
  console.error('[build] Failed:', error);
  process.exit(1);
});
