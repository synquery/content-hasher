# archive-tools

フォルダを ZIP 化する **zipper** と、アーカイブのハッシュステータスファイルを生成する **hasher** の 2 本組 CLI ツールです。

## インストール

```bash
npm install
chmod +x zipper.js hasher.js
```

Node.js 18 以上が必要です。

---

## zipper.js

指定ディレクトリ内の各サブフォルダを、圧縮レベル 0（無圧縮）で個別に ZIP 化します。

### 使い方

```bash
./zipper.js [options] <dir>
```

### オプション

| オプション | 説明 | デフォルト |
|---|---|---|
| `-o <dir>` | 出力ディレクトリ | `<dir>` と同じ場所 |
| `-s` | stdout モード: `<dir>` そのものを ZIP 化して stdout に流す | |
| `-h, --help` | ヘルプを表示 | |

### 例

```bash
# ./target 内の各フォルダをその場に ZIP 化
./zipper.js ./target

# 出力先を指定
./zipper.js -o ./zips ./target

# 単一フォルダを stdout に流す（hasher へのパイプ用）
./zipper.js -s ./target/myapp
```

### 動作イメージ

```
target/
├── appA/
└── appB/

↓ ./zipper.js -o ./zips ./target

zips/
├── appA.zip
└── appB.zip
```

---

## hasher.js

アーカイブファイル（ZIP / tar.gz）の内容をハッシュ化し、ステータスファイル（`.md`）を生成します。
`featureA-hash.js` と同一のアルゴリズムで動作します。

### 使い方

```bash
./hasher.js [options] <dir>          # ディレクトリ内のアーカイブをまとめて処理
./hasher.js [options] <archive>      # アーカイブファイルを単体で処理
./zipper.js -s <folder> | ./hasher.js  # stdin から ZIP を受け取って処理
```

### オプション

| オプション | 説明 | デフォルト |
|---|---|---|
| `-i <file>` | ignore リストファイル | （なし） |
| `-a <algo>` | ハッシュアルゴリズム | `sha256` |
| `-o <dir>` | 出力ディレクトリ | カレントディレクトリ |
| `-n <name>` | stdin モード時のアーカイブ名 | `stdin.zip` |
| `-h, --help` | ヘルプを表示 | |

使用できるアルゴリズム: `sha256` / `sha512` / `sha3_256` / `sha3_512`

### 例

```bash
# ./zips 内のアーカイブをまとめて処理
./hasher.js -i ./ignores.txt ./zips

# 単体ファイルを処理
./hasher.js -i ./ignores.txt ./zips/sample.zip

# zipper からパイプして処理（一時ファイル不要）
./zipper.js -s ./myapp | ./hasher.js -i ./ignores.txt -n myapp.zip
```

---

## zipper + hasher パイプライン

```bash
# フォルダ単体を ZIP 化 → 即ハッシュ
./zipper.js -s ./target/myapp | ./hasher.js -i ./ignores.txt -n myapp.zip

# まとめて ZIP 化してから一括ハッシュ
./zipper.js -o ./zips ./target
./hasher.js -i ./ignores.txt ./zips
```

進捗・ログは stderr に出るため、パイプ中でも邪魔になりません。

---

## ignore リスト

1 行 1 パターンのテキストファイルです。

```
# ディレクトリ（末尾 / で指定）
node_modules/

# 特定ファイル名（basename 一致）
.DS_Store

# ワイルドカード
*.md
*.log

# パス指定（/ を含むと完全パス一致）
dist/bundle.js
```

マッチルール（優先順）:

1. 末尾 `/` → そのディレクトリ以下すべて
2. `/` を含まない → エントリの basename と一致
3. `*` を含む → glob パターン（`*` = `/` 以外の任意文字列、`**` = 任意）
4. `/` を含む → 完全パス一致

---

## 出力ファイル（hasher）

`YYMMDD_hhmm-<アーカイブ名>.md` として生成されます。

```
# Archive Content Status
Archive-Name: myapp.zip
Created: 2026-06-24 12:00
Algorithm: sha256
BodyHash: 4d537ece...
ZipHash:  5b6f23eb...
EntrySize: 5
Ignore-Rules:
  *.md
  node_modules/
---
D	src/	-	6626e24e...	-	-	files:2,dirs:0
F	src/index.js	22	5e39b3ff...	N/A	2026-06-24T03:56:06.000Z	-
F	src/utils.js	13	95befdd6...	N/A	2026-06-24T03:56:06.000Z	-
```

### Body の列

`TYPE` `PATH` `SIZE` `HASH` `CREATED` `MODIFIED` `EXTRA` の 7 列（タブ区切り）

| TYPE | 対象 | EXTRA |
|---|---|---|
| `F` | 通常ファイル | `-` |
| `D` | ディレクトリ | `files:N,dirs:N`（直接の子の数） |
| `N` | node_modules パッケージ | `version:x.y.z` |

---

## 標準化手法

1. フォルダ(content-hasher)ごと ~/workspaces フォルダに入れます
2. chmod 755 ./*.js で実行可能にしておきます
3. vi ~/workspaces/content-hasher/ignores.txt をいつも設定する形に設定しておきます
4. cd でハッシュ化したいディレクトリのあるフォルダに移動します（VSCode であれば「ターミナル」メニューから開くと便利）
5. ディレクトリ abc のハッシュ化を実行したい時は以下のコマンドを実行します:
  PATH_TO_TOOL=~/workspaces/content-hasher/
  MDL=dev_synquery-manage
  ${PATH_TO_TOOL}zipper.js -s ${MDL} | ${PATH_TO_TOOL}hasher.js -i ./ignores.txt -n ${MDL}.zip
  or
  ${PATH_TO_TOOL}zipper.js -s ${MDL} | ${PATH_TO_TOOL}hasher.js -i ${PATH_TO_TOOL}ignores.txt -n ${MDL}.zip
6. カレントフォルダに .md ファイルが出来上がります。
  open .
7. zip する時は:
  ${PATH_TO_TOOL}zipper.js -s ${MDL} > ${MDL}.zip

---

## 依存ライブラリ

| パッケージ | 用途 |
|---|---|
| `archiver` | ZIP ストリーム生成（zipper） |
| `jszip` | ZIP 解析（hasher） |
| `pako` | gzip 展開（hasher） |
| `tar` | tar 解析（hasher） |
| `@noble/hashes` | SHA-256 / SHA-512 / SHA3 ハッシュ計算（hasher） |
