#!/usr/bin/env node
/**
 * zipper.js — フォルダを個別に ZIP 化する CLI ツール
 * 外部依存なし。Node.js 標準モジュールのみ使用。
 *
 * 使い方:
 *   ./zipper.js [options] <dir>
 *
 * オプション:
 *   -o <dir>    出力ディレクトリ（デフォルト: <dir> と同じ場所）
 *   -s          stdout モード: <dir> を直接 ZIP 化して stdout に流す
 *   -f          フラット展開モード: ZIP 内にフォルダ名を含めない（デフォルトは含める）
 *   -h, --help  このヘルプを表示
 *
 * 例:
 *   ./zipper.js ./target                    # 各フォルダ名をパスに含めて ZIP 化
 *   ./zipper.js -f ./target                 # フォルダ名なし（以前の挙動）
 *   ./zipper.js -o ./zips ./target
 *   ./zipper.js -s ./target/myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
 *   ./zipper.js -s -f ./target/myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
 */

'use strict';

import { readdirSync, statSync, readFileSync, writeFileSync } from 'fs';
import { resolve, join, relative, basename } from 'path';

// ============================================================
// CRC-32
// ============================================================
const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();

const crc32 = (buf) => {
  let crc = 0xFFFFFFFF;
  for (const b of buf) crc = CRC32_TABLE[(crc ^ b) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
};

// ============================================================
// リトルエンディアンヘルパー
// ============================================================
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n,     0); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; };

// ============================================================
// ZIP ビルダー（store: 圧縮なし = zip -r0 相当）
// ============================================================
const buildZip = (entries) => {
  const DOS_DATE = 0x4A21; // 2017-01-01
  const DOS_TIME = 0x0000;
  const locals   = [];
  const centrals = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBytes = Buffer.from(name, 'utf8');
    const crc       = crc32(data);
    const size      = data.length;
    const flags     = 0x0800; // UTF-8

    const local = Buffer.concat([
      Buffer.from([0x50, 0x4B, 0x03, 0x04]),
      u16(20), u16(flags), u16(0),
      u16(DOS_TIME), u16(DOS_DATE),
      u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0),
      nameBytes, data,
    ]);

    const central = Buffer.concat([
      Buffer.from([0x50, 0x4B, 0x01, 0x02]),
      u16(20), u16(20), u16(flags), u16(0),
      u16(DOS_TIME), u16(DOS_DATE),
      u32(crc), u32(size), u32(size),
      u16(nameBytes.length), u16(0), u16(0),
      u16(0), u16(0), u32(0), u32(offset),
      nameBytes,
    ]);

    locals.push(local);
    centrals.push(central);
    offset += local.length;
  }

  const cdBuf = Buffer.concat(centrals);
  const eocd  = Buffer.concat([
    Buffer.from([0x50, 0x4B, 0x05, 0x06]),
    u16(0), u16(0),
    u16(entries.length), u16(entries.length),
    u32(cdBuf.length), u32(offset),
    u16(0),
  ]);

  return Buffer.concat([...locals, cdBuf, eocd]);
};

// ============================================================
// ディレクトリ走査
// ============================================================

/**
 * srcDir 以下のファイルを再帰的に収集し { name, data }[] を返す
 * @param {string}  srcDir  - 走査するディレクトリ
 * @param {string}  prefix  - ZIP 内パスの先頭に付けるプレフィックス（例: 'myapp/'）
 */
const collectEntries = (srcDir, prefix) => {
  const entries = [];
  const walk    = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st   = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel  = relative(srcDir, full).replace(/\\/g, '/');
        const data = readFileSync(full);
        entries.push({ name: prefix + rel, data });
      }
    }
  };
  walk(srcDir);
  return entries;
};

// ============================================================
// CLI
// ============================================================

const printHelp = () => {
  console.error(`
使い方:
  ./zipper.js [options] <dir>

オプション:
  -o <dir>    出力ディレクトリ（デフォルト: <dir> と同じ場所）
  -s          stdout モード: <dir> を直接 ZIP 化して stdout に流す
  -f          フラット展開モード: ZIP 内にフォルダ名を含めない
  -h, --help  このヘルプを表示

例:
  ./zipper.js ./target                 # 各フォルダ名をパスに含めて ZIP 化（デフォルト）
  ./zipper.js -f ./target              # フォルダ名なし
  ./zipper.js -o ./zips ./target
  ./zipper.js -s ./target/myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
  ./zipper.js -s -f ./target/myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
`.trim());
};

const parseArgs = (argv) => {
  const args = { outDir: null, stdout: false, flat: false, targetDir: null };
  let i = 0;
  while (i < argv.length) {
    if (argv[i] === '-o' && argv[i + 1]) {
      args.outDir = argv[++i];
    } else if (argv[i] === '-s') {
      args.stdout = true;
    } else if (argv[i] === '-f') {
      args.flat = true;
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

const main = () => {
  const args = parseArgs(process.argv.slice(2));

  if (!args.targetDir) {
    console.error('エラー: 対象ディレクトリを指定してください。');
    printHelp();
    process.exit(1);
  }

  const targetDir = resolve(args.targetDir);

  try { statSync(targetDir); } catch {
    console.error('エラー: ディレクトリが見つかりません: ' + targetDir);
    process.exit(1);
  }

  // ── stdout モード ──────────────────────────────────────────
  if (args.stdout) {
    const folderName = basename(targetDir);
    const prefix     = args.flat ? '' : folderName + '/';
    const entries    = collectEntries(targetDir, prefix);
    const zip        = buildZip(entries);
    process.stdout.write(zip);
    return;
  }

  // ── 通常モード ────────────────────────────────────────────
  const outDir = args.outDir ? resolve(args.outDir) : targetDir;

  const subDirs = readdirSync(targetDir).filter((name) => {
    if (name.startsWith('.')) return false;
    return statSync(join(targetDir, name)).isDirectory();
  });

  if (subDirs.length === 0) {
    console.log('サブフォルダが見つかりませんでした: ' + targetDir);
    process.exit(0);
  }

  const modeLabel = args.flat ? 'フラット（フォルダ名なし）' : '通常（フォルダ名あり）';
  console.log('対象ディレクトリ: ' + targetDir);
  console.log('出力先: '         + outDir);
  console.log('モード: '         + modeLabel);
  console.log('フォルダ数: '     + subDirs.length + ' 件\n');

  let ok = 0;
  let ng = 0;

  for (const name of subDirs) {
    const srcDir  = join(targetDir, name);
    const zipPath = join(outDir, name + '.zip');
    const prefix  = args.flat ? '' : name + '/';
    process.stdout.write('[圧縮中] ' + name + ' → ' + name + '.zip ... ');
    try {
      const entries = collectEntries(srcDir, prefix);
      const zip     = buildZip(entries);
      writeFileSync(zipPath, zip);
      console.log('✓ (' + entries.length + ' files)');
      ok++;
    } catch (e) {
      console.log('✗ ' + e.message);
      ng++;
    }
  }

  console.log('\n完了: 成功 ' + ok + ' / エラー ' + ng + ' / 合計 ' + subDirs.length);
};

main();
