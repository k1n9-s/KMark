#!/usr/bin/env bash
# 构建 KMark 安装程序（Inno Setup 7）：out/KMark-1.0.0-win-x64-Setup.exe
#
# 前置：
#   1. 在项目根目录执行 `cargo build --release`（产出 target/release/kmark.exe）
#   2. 准备 Inno Setup 7（含 ISCC.exe 与 Languages\ 目录），放到 installer/deps/inno/is/；
#      或用环境变量 ISCC 指向 ISCC.exe，并将 ChineseSimplified.isl 放到其同级 Languages\ 下
#   3. 将微软官方 WebView2 引导程序 MicrosoftEdgeWebview2Setup.exe 放到
#      installer/deps/MicrosoftEdgeWebview2Setup.exe
#      （https://developer.microsoft.com/microsoft-edge/webview2/ 页面下载 Evergreen Bootstrapper）
#
# 用法：bash installer/build-inno.sh [test]     # test = 不生成卸载器（仅用于测试安装流程）
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
ISCC="${ISCC:-deps/inno/is/tools/ISCC.exe}"
[ -f "$ISCC" ] || { echo "缺少 ISCC：$ISCC（可设置环境变量 ISCC 指向 ISCC.exe）"; exit 1; }

EXE="${KMARK_EXE:-$ROOT/target/release/kmark.exe}"
[ -f "$EXE" ] || { echo "找不到 $EXE，请先在项目根目录执行 cargo build --release"; exit 1; }

mode="${1:-release}"
outdir="out"
extra=""
if [ "$mode" = "test" ]; then
  outdir="out/test"
  extra="/DTESTMODE=1"
fi

rm -rf stage && mkdir -p stage "$outdir"
cp "$EXE" stage/KMark.exe
cp "$ROOT/使用说明.txt" stage/
cp "$ROOT/THIRD-PARTY-NOTICES.txt" stage/
cp KMark-CodeSign.cer stage/
cp 安装证书.bat stage/

MSYS_NO_PATHCONV=1 "$ISCC" $extra "/DOutDir=$outdir" KMark.iss

ls -la "$outdir"
echo "OK: $outdir/KMark-1.0.0-win-x64-Setup.exe"
