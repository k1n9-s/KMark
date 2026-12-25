#!/usr/bin/env bash
# 构建 KMark 安装程序（Inno Setup）：KMark-1.5.1-win-x64-Setup.exe
# 前置：已构建并签名的 KMark.exe 位于 ../KMark-1.5.1-win-x64/
# 用法：bash installer/build-inno.sh [test]     # test = 不生成卸载器（用于受限环境测试）
set -euo pipefail
cd "$(dirname "$0")"

ROOT="$(cd .. && pwd)"
PROJ="$(cd "$ROOT/.." && pwd)"
ISCC="deps/inno/is/tools/ISCC.exe"
[ -f "$ISCC" ] || { echo "缺少 ISCC：$ISCC"; exit 1; }

src=""
for cand in "$PROJ/KMark-1.5.1-win-x64" "$ROOT/target/release"; do
  if [ -f "$cand/KMark.exe" ]; then src="$cand"; break; fi
done
[ -n "$src" ] || { echo "找不到 KMark.exe"; exit 1; }

mode="${1:-release}"
outdir="out"
extra=""
if [ "$mode" = "test" ]; then
  outdir="out/test"
  extra="/DTESTMODE=1"
fi

rm -rf stage && mkdir -p stage "$outdir"
cp "$src/KMark.exe" stage/
cp "$PROJ/KMark-1.5.1-win-x64/使用说明.txt" stage/
cp "$PROJ/KMark-1.5.1-win-x64/THIRD-PARTY-NOTICES.txt" stage/
cp "$PROJ/KMark-1.5.1-win-x64/KMark-CodeSign.cer" stage/
cp "$PROJ/KMark-1.5.1-win-x64/安装证书.bat" stage/
rm -f stage/*.log

MSYS_NO_PATHCONV=1 "$ISCC" $extra "/DOutDir=$outdir" KMark.iss

ls -la "$outdir"
echo "OK: $outdir/KMark-1.5.1-win-x64-Setup.exe"
