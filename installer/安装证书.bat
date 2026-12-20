@echo off
chcp 65001 >nul
setlocal
set "CER=%~dp0KMark-CodeSign.cer"
if not exist "%CER%" (
  echo [错误] 找不到证书文件 KMark-CodeSign.cer
  pause
  exit /b 1
)
echo 正在安装 KMark 自签名代码签名证书到本机受信任存储...
certutil -addstore -f Root "%CER%" >nul
certutil -addstore -f TrustedPublisher "%CER%" >nul
if %errorlevel% neq 0 (
  echo [失败] 需要以管理员身份运行本脚本。
  pause
  exit /b 1
)
echo 安装完成。现在双击 KMark.exe 不会再出现 SmartScreen 提示。
pause
