#!/usr/bin/env node
/**
 * hasher.js — featureA-hash.js の CLI 版
 *
 * 使い方:
 *   ./hasher.js [options] <dir>          # ディレクトリ内のアーカイブをまとめて処理
 *   ./hasher.js [options] <archive>      # アーカイブファイルを単体で処理
 *   zipper.js -s <folder> | ./hasher.js  # stdin から ZIP を受け取って処理
 *
 * オプション:
 *   -i <file>   ignore リストファイル（省略可）
 *   -a <algo>   アルゴリズム: sha256|sha512|sha3_256|sha3_512（デフォルト: sha256）
 *   -o <dir>    出力ディレクトリ（デフォルト: カレントディレクトリ）
 *   -n <name>   stdin モード時のアーカイブ名（デフォルト: stdin.zip）
 *   -h, --help  このヘルプを表示
 *
 * 例:
 *   ./hasher.js -i ./ignores.txt ./zips
 *   ./hasher.js -i ./ignores.txt ./zips/sample.zip
 *   ./zipper.js -s ./myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
 */

'use strict';

import { readFileSync, writeFileSync, readdirSync, statSync } from 'fs';
import { resolve, join, basename } from 'path';
import { Readable } from 'stream';
import { sha256, sha512 } from '@noble/hashes/sha2.js';
import { sha3_256, sha3_512 } from '@noble/hashes/sha3.js';
import JSZip from 'jszip';
import pako from 'pako';
import * as tar from 'tar';

// ============================================================
// ハッシュアルゴリズムテーブル（featureA-hash.js の HASH_ALGOS 相当）
// ============================================================
const HASH_ALGOS = { sha256, sha512, sha3_256, sha3_512 };

// ============================================================
// Section 0: アーカイブパーサー抽象化層（featureA-hash.js と同一ロジック）
// ============================================================

/** ファイル名とマジックバイトからアーカイブ形式を検出する */
const detectArchiveFormat = (buffer, archiveFileName) => {
  const lower = archiveFileName.toLowerCase();
  if (lower.endsWith('.zip'))                                  { return 'zip'; }
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz'))    { return 'tar.gz'; }
  if (buffer.length < 4)                                       { return null; }
  if (buffer[0] === 0x50 && buffer[1] === 0x4B &&
      buffer[2] === 0x03 && buffer[3] === 0x04)               { return 'zip'; }
  if (buffer[0] === 0x1F && buffer[1] === 0x8B)               { return 'tar.gz'; }
  return null;
};

/** アーカイブ拡張子を除去したベース名を返す */
const stripArchiveExtension = (name) => {
  if (/\.tar\.gz$/i.test(name)) { return name.slice(0, -7); }
  if (/\.tgz$/i.test(name))     { return name.slice(0, -4); }
  if (/\.zip$/i.test(name))     { return name.slice(0, -4); }
  return name;
};

/** アーカイブ対象拡張子かどうかを返す */
const isArchiveFile = (name) => {
  const lower = name.toLowerCase();
  return lower.endsWith('.zip') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
};

/** パス正規化（\ → /、ディレクトリは末尾 / 確保） */
const normalizePath = (rawPath, isDir) => {
  let p = rawPath.replace(/\\/g, '/');
  if (isDir && !p.endsWith('/')) { p = p + '/'; }
  return p;
};

/** JSZip アダプター: Buffer → ArchiveEntry[] */
const parseZipAdapter = (buffer) => {
  // JSZip は ArrayBuffer を受け取る
  const ab = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
  return JSZip.loadAsync(ab).then((zip) => {
    const entries = [];
    zip.forEach((relativePath, zipEntry) => {
      entries.push({
        path:    normalizePath(relativePath, zipEntry.dir),
        isDir:   zipEntry.dir,
        content: () => zipEntry.async('uint8array'),
        date:    zipEntry.date || null
      });
    });
    return entries;
  });
};

/** tar.gz アダプター: Buffer → ArchiveEntry[] */
const parseTarGzAdapter = (buffer) => {
  return Promise.resolve().then(() => {
    // pako で gzip 展開
    const tarBytes = pako.ungzip(buffer);

    // tar.Parser でエントリを収集
    return new Promise((res, rej) => {
      const entries = [];
      const parser  = new tar.Parser();

      parser.on('entry', (entry) => {
        const rawPath = entry.path;
        const isDir   = entry.type === 'Directory';
        const date    = entry.mtime || null;
        const chunks  = [];

        entry.on('data', (chunk) => chunks.push(chunk));
        entry.on('end', () => {
          const data = Buffer.concat(chunks);
          entries.push({
            path:    normalizePath(rawPath, isDir),
            isDir,
            content: () => Promise.resolve(new Uint8Array(data)),
            date
          });
        });
        entry.on('error', rej);
        entry.resume();
      });

      parser.on('end',   () => res(entries));
      parser.on('error', rej);

      // Uint8Array → Readable stream → parser
      const readable = Readable.from(Buffer.from(tarBytes));
      readable.pipe(parser);
    });
  })['catch']((e) => {
    throw new Error('tar.gz 解析エラー: ' + (e && e.message ? e.message : String(e)));
  });
};

/** アーカイブ形式を判定し ArchiveEntry[] を返す */
const parseArchive = (buffer, archiveFileName) => {
  const format = detectArchiveFormat(buffer, archiveFileName);
  if (format === 'zip')    { return parseZipAdapter(buffer); }
  if (format === 'tar.gz') { return parseTarGzAdapter(buffer); }
  return Promise.reject(new Error('未対応のアーカイブ形式: ' + archiveFileName));
};

// ============================================================
// Section 1: ハッシュユーティリティ（featureA-hash.js と同一）
// ============================================================

const bytesToHex = (bytes) =>
  Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');

const computeHash = (data, algorithmId) => {
  const hashFn = HASH_ALGOS[algorithmId];
  if (!hashFn) { throw new Error('Unknown algorithm: ' + algorithmId); }
  return bytesToHex(hashFn(data));
};

const strToUint8 = (str) => new TextEncoder().encode(str);

// ============================================================
// Section 2: パスユーティリティ（featureA-hash.js と同一）
// ============================================================

const getBaseName = (entryPath) => {
  const p   = entryPath.endsWith('/') ? entryPath.slice(0, -1) : entryPath;
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(idx + 1) : p;
};

const getParentDir = (entryPath) => {
  const p   = entryPath.endsWith('/') ? entryPath.slice(0, -1) : entryPath;
  const idx = p.lastIndexOf('/');
  return idx >= 0 ? p.slice(0, idx + 1) : '';
};

const isNodeModulesDir        = (dirPath)  => getBaseName(dirPath) === 'node_modules';
const isInsideChildNodeModules = (entryPath) => /node_modules\/[^/]+\/node_modules\//.test(entryPath);
const isInsideNmPackage        = (filePath)  => /node_modules\/(?!node_modules\/)([^/]+)\//.test(filePath);
const isDirectNmPackageDir     = (dirPath)   => {
  const parent = getParentDir(dirPath);
  return parent !== '' && isNodeModulesDir(parent);
};

// ============================================================
// Section 3: Ignore パターンマッチング（featureA-hash.js と同一）
// ============================================================

const parseIgnoreList = (text) => {
  if (!text || !text.trim()) { return []; }
  return text.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
};

const globToRegex = (pattern) => {
  const specials = '.+?^${}()|[]\\';
  let result = '';
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === '*' && i + 1 < pattern.length && pattern[i + 1] === '*') {
      result += '.*';
      i += 2;
    } else if (pattern[i] === '*') {
      result += '[^/]*';
      i += 1;
    } else if (specials.indexOf(pattern[i]) >= 0) {
      result += '\\' + pattern[i];
      i += 1;
    } else {
      result += pattern[i];
      i += 1;
    }
  }
  return new RegExp('^' + result + '$');
};

const matchesPattern = (entryPath, pattern) => {
  if (!pattern) { return false; }
  if (pattern.endsWith('/'))      { 
    if(entryPath === pattern || entryPath.startsWith(pattern)) { return true; }
    return entryPath.includes('/' + pattern);
  }
  if (pattern.indexOf('*') >= 0)  { return globToRegex(pattern).test(entryPath); }
  if (pattern.indexOf('/') >= 0)  { return entryPath === pattern; }
  return getBaseName(entryPath) === pattern;
};

const isIgnored = (entryPath, ignorePatterns) =>
  ignorePatterns.some((p) => matchesPattern(entryPath, p));

// ============================================================
// Section 4: マニフェストインデックス（featureA-hash.js と同一）
// ============================================================

const buildManifestIndex = (fileHashMap) => {
  const index = new Map();
  fileHashMap.forEach((hash, filePath) => {
    let dir = getParentDir(filePath);
    let rel = getBaseName(filePath);
    while (true) {
      if (!index.has(dir)) { index.set(dir, []); }
      index.get(dir).push(rel + ':' + hash + '\n');
      if (dir === '') { break; }
      const nextDir = getParentDir(dir);
      rel = getBaseName(dir) + '/' + rel;
      dir = nextDir;
    }
  });
  return index;
};

const computeManifestHashFromIndex = (basePath, manifestIndex, algorithmId) => {
  const rawPairs = manifestIndex.get(basePath);
  if (!rawPairs || rawPairs.length === 0) {
    return computeHash(strToUint8(''), algorithmId);
  }
  const sorted = rawPairs.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return computeHash(strToUint8(sorted.join('')), algorithmId);
};

// ============================================================
// Section 4.5: 子エントリカウントインデックス（featureA-hash.js と同一）
// ============================================================

const buildChildrenIndex = (allFiles, allDirs) => {
  const index = new Map();
  const inc = (dirPath, key) => {
    if (!index.has(dirPath)) { index.set(dirPath, { files: 0, dirs: 0 }); }
    index.get(dirPath)[key] += 1;
  };
  allFiles.forEach((e) => inc(getParentDir(e.path), 'files'));
  allDirs.forEach((e)  => inc(getParentDir(e.path), 'dirs'));
  return index;
};

// ============================================================
// Section 5: ステータスファイル生成（featureA-hash.js と同一）
// ============================================================

const getNowFormatted = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
    ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
};

const getNowPrefix = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const yy  = String(now.getFullYear()).slice(-2);
  return yy + pad(now.getMonth() + 1) + pad(now.getDate()) +
    '_' + pad(now.getHours()) + pad(now.getMinutes());
};

const generateStatusContent = (archiveName, algorithmId, ignorePatterns, bodyStr, bodyHash, zipHash, entrySize) => {
  const lines = [];
  lines.push('# Archive Content Status');
  lines.push('Archive-Name: ' + archiveName);
  lines.push('Created: '      + getNowFormatted());
  lines.push('Algorithm: '    + algorithmId);
  lines.push('BodyHash: '     + bodyHash);
  lines.push('ZipHash: '      + zipHash);
  lines.push('EntrySize: '    + entrySize);
  lines.push('Ignore-Rules:');
  if (ignorePatterns.length === 0) {
    lines.push('  (none)');
  } else {
    ignorePatterns.forEach((p) => lines.push('  ' + p));
  }
  lines.push('---');
  return lines.join('\n') + '\n' + bodyStr;
};

// ============================================================
// Section 6: メイン処理（featureA-hash.js の processArchive と同一ロジック）
// ============================================================

/**
 * アーカイブ Buffer を処理しステータスファイルコンテンツを返す
 * @param {Buffer}            buffer
 * @param {string}            archiveFileName
 * @param {string}            algorithmId
 * @param {string[]}          ignorePatterns
 * @param {function(string)}  onProgress
 * @returns {Promise<{content:string, filename:string, entryCount:number}>}
 */
const processArchive = (buffer, archiveFileName, algorithmId, ignorePatterns, onProgress) => {
  const format  = detectArchiveFormat(buffer, archiveFileName);
  const zipHash = computeHash(new Uint8Array(buffer), algorithmId);

  onProgress(format === 'tar.gz' ? 'gzip を展開し tar を解析中...' : 'ZIP を解析中...');

  return parseArchive(buffer, archiveFileName).then((rawEntries) => {
    const archiveEntryMap = new Map();
    rawEntries.forEach((entry) => archiveEntryMap.set(entry.path, entry));

    onProgress('エントリを分類中... (' + rawEntries.length + ' 件)');

    const validEntries = rawEntries.filter((item) =>
      !isIgnored(item.path, ignorePatterns) && !isInsideChildNodeModules(item.path)
    );

    const fEntries      = validEntries.filter((e) => !e.isDir && !isInsideNmPackage(e.path));
    const nmFileEntries = validEntries.filter((e) => !e.isDir && isInsideNmPackage(e.path));
    const dEntries      = validEntries.filter((e) =>
      e.isDir && !isNodeModulesDir(e.path) && !isDirectNmPackageDir(e.path) && !isInsideNmPackage(e.path)
    );
    const nCandidates   = validEntries.filter((e) => e.isDir && isDirectNmPackageDir(e.path));
    const nmDirs        = validEntries.filter((e) => e.isDir && isNodeModulesDir(e.path));

    onProgress('ファイルハッシュを計算中... (F:' + fEntries.length + ' / nm:' + nmFileEntries.length + ' 件)');

    const fHashPromises = fEntries.map((item) =>
      item.content().then((data) => ({
        path:     item.path,
        hash:     computeHash(data, algorithmId),
        size:     data.byteLength,
        modified: item.date ? item.date.toISOString() : '-'
      }))
    );

    const nmHashPromises = nmFileEntries.map((item) =>
      item.content().then((data) => ({
        path: item.path,
        hash: computeHash(data, algorithmId)
      }))
    );

    return Promise.all([Promise.all(fHashPromises), Promise.all(nmHashPromises)]).then((results) => {
      const fResults  = results[0];
      const nmResults = results[1];

      const fileHashMap = new Map();
      fResults.forEach((r) => fileHashMap.set(r.path, r.hash));

      const nmFileHashMap = new Map();
      nmResults.forEach((r) => nmFileHashMap.set(r.path, r.hash));

      const allCountableFiles = fEntries.concat(nmFileEntries);
      const allCountableDirs  = dEntries.concat(nCandidates).concat(nmDirs);

      const fileManifestIndex = buildManifestIndex(fileHashMap);
      const nmManifestIndex   = buildManifestIndex(nmFileHashMap);
      const childrenIndex     = buildChildrenIndex(allCountableFiles, allCountableDirs);

      onProgress('ディレクトリハッシュを計算中... (D:' + dEntries.length + ' 件)');

      const statusEntries = [];

      fResults.forEach((r) => {
        statusEntries.push({
          type:     'F',
          path:     r.path,
          size:     String(r.size),
          hash:     r.hash,
          created:  'N/A',
          modified: r.modified,
          extra:    '-'
        });
      });

      dEntries.forEach((item) => {
        const dHash = computeManifestHashFromIndex(item.path, fileManifestIndex, algorithmId);
        const count = childrenIndex.get(item.path) || { files: 0, dirs: 0 };
        statusEntries.push({
          type:     'D',
          path:     item.path,
          size:     '-',
          hash:     dHash,
          created:  '-',
          modified: '-',
          extra:    'files:' + count.files + ',dirs:' + count.dirs
        });
      });

      const nmIsIgnored = ignorePatterns.some((p) => p === 'node_modules/' || p === 'node_modules');
      onProgress(
        nmIsIgnored
          ? 'パッケージマニフェストをスキップ（node_modules は ignore 対象）'
          : 'パッケージマニフェストを計算中... (N:' + nCandidates.length + ' 件)'
      );

      const nPromises = nmIsIgnored ? [] : nCandidates.map((item) => {
        const pkgPath    = item.path;
        const pkgJsonKey = pkgPath + 'package.json';
        const pkgEntry   = archiveEntryMap.get(pkgJsonKey);

        let versionPromise;
        if (pkgEntry && !pkgEntry.isDir) {
          versionPromise = pkgEntry.content().then((bytes) => {
            const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
            try {
              const obj = JSON.parse(text);
              return (obj && obj.version) ? String(obj.version) : 'N/A';
            } catch (e) {
              return 'N/A';
            }
          })['catch'](() => 'N/A');
        } else {
          versionPromise = Promise.resolve('N/A');
        }

        return versionPromise.then((version) => ({
          type:     'N',
          path:     pkgPath,
          size:     '-',
          hash:     computeManifestHashFromIndex(pkgPath, nmManifestIndex, algorithmId),
          created:  '-',
          modified: '-',
          extra:    'version:' + version
        }));
      });

      return Promise.all(nPromises).then((nEntries) => {
        nEntries.forEach((e) => statusEntries.push(e));
        statusEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        onProgress('ステータスファイルを生成中...');

        const bodyLines     = [];
        const bodyHashLines = [];
        statusEntries.forEach((e) => {
          bodyLines.push([e.type, e.path, e.size, e.hash, e.created, e.modified, e.extra].join('\t'));
          bodyHashLines.push([e.type, e.path, e.size, e.hash].join('\t'));
        });
        const bodyStr     = bodyLines.length > 0 ? bodyLines.join('\n') + '\n' : '';
        const bodyHashStr = bodyHashLines.length > 0 ? bodyHashLines.join('\n') + '\n' : '';
        const bodyHash    = computeHash(strToUint8(bodyHashStr), algorithmId);
        const entrySize   = bodyLines.length;

        const archiveBase = stripArchiveExtension(archiveFileName);
        const filename    = getNowPrefix() + '-' + archiveBase + '.md';

        const content = generateStatusContent(
          archiveFileName, algorithmId, ignorePatterns,
          bodyStr, bodyHash, zipHash, entrySize
        );

        return { content, filename, entryCount: statusEntries.length };
      });
    });
  });
};

// ============================================================
// CLI エントリポイント
// ============================================================

const printHelp = () => {
  console.error(`
使い方:
  ./hasher.js [options] <dir>          # ディレクトリ内のアーカイブをまとめて処理
  ./hasher.js [options] <archive>      # アーカイブファイルを単体で処理
  zipper.js -s <folder> | ./hasher.js  # stdin から ZIP を受け取って処理

オプション:
  -i <file>    ignore リストファイル（省略可）
  -a <algo>    アルゴリズム: sha256|sha512|sha3_256|sha3_512（デフォルト: sha256）
  -o <dir>     出力ディレクトリ（デフォルト: カレントディレクトリ）
  -n <name>    stdin モード時のアーカイブ名（デフォルト: stdin.zip）
  -h, --help   このヘルプを表示

例:
  ./hasher.js -i ./ignores.txt ./zips
  ./hasher.js -i ./ignores.txt -a sha512 -o ./out ./zips
  ./zipper.js -s ./myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
`.trim());
};

const parseArgs = (argv) => {
  const args = { ignoreFile: null, algorithm: 'sha256', outDir: null, targetDir: null, stdinName: 'stdin.zip' };
  let i = 0;
  while (i < argv.length) {
    if (argv[i] === '-i' && argv[i + 1]) {
      args.ignoreFile = argv[++i];
    } else if (argv[i] === '-a' && argv[i + 1]) {
      args.algorithm = argv[++i];
    } else if (argv[i] === '-o' && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (argv[i] === '-n' && argv[i + 1]) {
      args.stdinName = argv[++i];
    } else if (argv[i] === '-h' || argv[i] === '--help') {
      printHelp();
      process.exit(0);
    } else if (!argv[i].startsWith('-')) {
      args.targetDir = argv[i];
    } else {
      console.error('不明なオプション: ' + argv[i]);
      process.exit(1);
    }
    i++;
  }
  return args;
};

/**
 * stdin のバイト列をすべて読み込んで Buffer を返す
 * @returns {Promise<Buffer>}
 */
const readStdin = () => {
  return new Promise((res, rej) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end',  () => res(Buffer.concat(chunks)));
    process.stdin.on('error', rej);
  });
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));

  if (!HASH_ALGOS[args.algorithm]) {
    console.error('エラー: 不明なアルゴリズム "' + args.algorithm + '"');
    console.error('使用可能: sha256, sha512, sha3_256, sha3_512');
    process.exit(1);
  }

  // ignore リスト読み込み
  let ignorePatterns = [];
  if (args.ignoreFile) {
    try {
      const ignoreText = readFileSync(resolve(args.ignoreFile), 'utf8');
      ignorePatterns   = parseIgnoreList(ignoreText);
      console.error('ignore リスト: ' + args.ignoreFile + ' (' + ignorePatterns.length + ' パターン)');
      ignorePatterns.forEach((p) => console.error('  ' + p));
    } catch (e) {
      console.error('エラー: ignore ファイルを読み込めません: ' + args.ignoreFile);
      process.exit(1);
    }
  }

  /**
   * 単一アーカイブを処理してファイルに書き出す共通処理
   * @param {Buffer} buffer
   * @param {string} archiveName
   * @param {string} archiveDir   - アーカイブの置き場所（-o 未指定時の出力先）
   */
  const processSingle = async (buffer, archiveName, archiveDir) => {
    console.error('─'.repeat(60));
    console.error('[' + archiveName + ']');
    const onProgress = (msg) => console.error('  …  ' + msg);
    const result  = await processArchive(buffer, archiveName, args.algorithm, ignorePatterns, onProgress);
    const outDir  = args.outDir ? resolve(args.outDir) : archiveDir;
    const outPath = join(outDir, result.filename);
    writeFileSync(outPath, result.content, 'utf8');
    console.error('  ✓ 完了: ' + result.entryCount + ' エントリ → ' + outPath);
  };

  // ── stdin モード: 引数なしかつ stdin が TTY でない場合 ──────────────────
  const isStdin = !args.targetDir && !process.stdin.isTTY;
  if (isStdin) {
    console.error('stdin から読み込み中...');
    const buffer = await readStdin();
    await processSingle(buffer, args.stdinName, resolve('.'));
    return;
  }

  if (!args.targetDir) {
    console.error('エラー: 対象ディレクトリまたはアーカイブファイルを指定してください。');
    printHelp();
    process.exit(1);
  }

  const targetPath = resolve(args.targetDir);
  let stat;
  try { stat = statSync(targetPath); } catch {
    console.error('エラー: パスが見つかりません: ' + targetPath);
    process.exit(1);
  }

  // ── 単体ファイルモード ───────────────────────────────────────────────────
  if (stat.isFile()) {
    const buffer     = readFileSync(targetPath);
    const archiveDir = resolve(targetPath, '..');
    await processSingle(buffer, basename(targetPath), archiveDir);
    return;
  }

  // ── ディレクトリモード: 内包するアーカイブをまとめて処理 ─────────────────
  const files = readdirSync(targetPath)
    .filter((name) => isArchiveFile(name))
    .sort();

  if (files.length === 0) {
    console.error('アーカイブファイルが見つかりませんでした: ' + targetPath);
    process.exit(0);
  }

  console.error('\n対象ディレクトリ: ' + targetPath);
  console.error('アルゴリズム: '     + args.algorithm);
  console.error('アーカイブ数: '     + files.length + ' 件\n');

  let successCount = 0;
  let errorCount   = 0;

  for (const name of files) {
    try {
      const buffer = readFileSync(join(targetPath, name));
      await processSingle(buffer, name, targetPath);
      successCount++;
    } catch (e) {
      console.error('  ✗ 処理エラー: ' + e.message);
      errorCount++;
    }
  }

  console.error('─'.repeat(60));
  console.error('\n完了: 成功 ' + successCount + ' / エラー ' + errorCount + ' / 合計 ' + files.length);
};

main().catch((e) => {
  console.error('致命的エラー:', e);
  process.exit(1);
});
