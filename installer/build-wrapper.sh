#!/usr/bin/env bash
# 构建 KMark 安装程序外壳（installer/wrapper）：KMark-1.5.0-win-x64-Setup.exe
#
# 为什么需要外壳：Inno Setup 7 的 SetupLdr 启动时要在 %TEMP% 下创建受保护的 is-*.tmp 目录，
# 需要进程令牌里的 SeRestorePrivilege / SeBackupPrivilege 处于「已启用」状态；普通双击启动的
# 进程这两个特权默认是禁用的，会直接报「安装程序无法创建目录 ...is-*.tmp。错误 5: 拒绝访问。」
# 外壳以管理员清单启动、显式启用这些特权，再把内嵌的内层 Setup 释放到用户目录并原样透传参数运行。
#
# 用法（先完成内层构建并签名）：
#   1) bash installer/build-inno.sh
#   2) signtool sign ... installer/out/KMark-1.5.0-win-x64-Setup.exe
#   3) bash installer/build-wrapper.sh
#   4) signtool sign ... installer/out/KMark-1.5.0-win-x64-Setup.exe   （签外壳，交付这一个）
set -euo pipefail
cd "$(dirname "$0")"

VER="1.5.0"
NAME="KMark-${VER}-win-x64-Setup.exe"
INNER="out/${NAME}"

[ -f "$INNER" ] || { echo "缺少内层安装程序：$INNER（请先运行 bash installer/build-inno.sh 并签名）"; exit 1; }
mkdir -p out/core wrapper/payload
cp "$INNER" "out/core/${NAME}"
cp "$INNER" "wrapper/payload/${NAME}"

if [ -n "${CARGO_TARGET_DIR:-}" ]; then
  TARGET_DIR="$CARGO_TARGET_DIR"
else
  TARGET_DIR="$(cd wrapper && pwd)/target"
fi
( cd wrapper && cargo build --release )

cp "$TARGET_DIR/release/KMark-Setup.exe" "$INNER"
ls -la "$INNER" "out/core/${NAME}"
echo "OK: $INNER 已替换为外壳（内层签名副本保留在 out/core/${NAME}）。接下来请对 $INNER 签名后再交付。"
