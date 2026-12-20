; KMark 安装程序脚本（Inno Setup 6/7）
; 构建方式：bash installer/build-inno.sh（内部调用 deps/inno/is/tools/ISCC.exe）
; 设计：整机安装到 {autopf}\KMark（Program Files），启动即请求管理员权限（UAC 一次）；
;       自签名证书导入作为可选任务（安装程序已是管理员，勾选后直接导入受信任根 + 受信任发布者）；
;       系统缺少 WebView2 运行时则自动静默安装随包附带的微软官方引导程序。
; 为什么必须"启动即提权"：Inno Setup 的外层加载器（SetupLdr）在显示界面之前，必须先以当前令牌
; 在 %TEMP% 下创建受保护临时目录 is-XXXXXXXXXX.tmp 并把真正的安装程序解包进去。若以普通（未提升）
; 权限启动，在启用了安全加固 / 受保护临时目录策略的机器上创建该目录会直接失败，报
; 「安装程序无法创建目录 ...\Temp\is-*.tmp。错误 5: 拒绝访问。」（此前的 NSIS 版也因同样原因报
; NSIS Error: Error writing temporary file）。改为 PrivilegesRequired=admin 后 UAC 在最前面弹，
; 加载器以管理员令牌解包，不再出现该错误。

#define AppName "KMark"
#define AppVersion "1.3.0"
#define AppExe "KMark.exe"
#define AppPublisher "KMark"
#define AppId "{{1C9C4E19-1AFB-4F9D-8CD9-CD01D4A7DD4F}"
#define CertThumb "2C2333D0D992B8B89AD5F581ED91344E48B933A2"

#ifndef StageDir
  #define StageDir "stage"
#endif
#ifndef OutDir
  #define OutDir "out"
#endif

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
VersionInfoVersion=1.3.0.0
VersionInfoCompany={#AppPublisher}
VersionInfoDescription={#AppName} {#AppVersion} 安装程序
VersionInfoProductName={#AppName}
VersionInfoProductVersion={#AppVersion}
VersionInfoCopyright=Copyright (C) 2026 KMark
DefaultDirName={autopf}\KMark
DisableProgramGroupPage=yes
PrivilegesRequired=admin
OutputDir={#OutDir}
OutputBaseFilename=KMark-1.3.0-win-x64-Setup
SetupIconFile=assets\kmark.ico
WizardStyle=modern
DisableWelcomePage=no
WizardImageFile=assets\sidebar.bmp
WizardSmallImageFile=assets\small.bmp
Compression=lzma2/max
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
ShowLanguageDialog=no
; 登记/移除文件关联后通知资源管理器刷新，无需重启即可在「打开方式」里看到 KMark
ChangesAssociations=yes
; 静默安装 /VERYSILENT /SUPPRESSMSGBOXES /NORESTART  [/DIR="安装目录"]
#ifdef TESTMODE
Uninstallable=no
#else
Uninstallable=yes
UninstallDisplayName={#AppName} {#AppVersion}
UninstallDisplayIcon={app}\{#AppExe}
#endif

[Languages]
Name: "chs"; MessagesFile: "deps\inno\is\tools\Languages\ChineseSimplified.isl"

[Messages]
WelcomeLabel1=欢迎安装 [name]
WelcomeLabel2=KMark 是一款用 Rust + WebView2 打造的所见即所得 Markdown 编辑器：点哪改哪，看到的始终是渲染后的效果，单文件约 1 MB。%n%n安装程序会把 KMark 装到本机目录 C://Program Files\KMark，并创建桌面与开始菜单快捷方式、登记到「已安装的应用」里，随时可以卸载。%n%n点击「下一步」继续。
FinishedHeadingLabel=KMark 安装完成
FinishedLabel=KMark 1.3.0 已安装到：[name]%n%n个人数据（草稿、设置、WebView2 缓存与更新安装包）保存在 %APPDATA%\KMark，卸载时默认保留。%n%n现在可以在 .md 文件上右键 →「打开方式」选择 KMark 并设为默认，之后双击即可直接编辑。%n%n点击「完成」关闭安装程序。

[CustomMessages]
TaskGroup=附加任务：
TaskDesktop=创建桌面快捷方式(&D)
TaskStartMenu=创建开始菜单快捷方式(&S)
TaskCert=同时安装 KMark 自签名证书（推荐，减少 SmartScreen 提示）(&C)
LaunchText=立即运行 KMark
MsgKMarkRunning=检测到 KMark 正在运行。安装前需要先关闭它（未保存的修改会自动保存在草稿里）。%n%n是否现在关闭 KMark 并继续安装？
MsgUninstallRunning=检测到 KMark 正在运行。卸载前需要先关闭它（未保存的修改会自动保存在草稿里）。%n%n是否现在关闭 KMark 并继续卸载？
MsgKMarkCloseFail=无法关闭正在运行的 KMark。%n%n请手动关闭 KMark 窗口后，再重新运行本程序。
MsgCertSkipped=KMark 自签名证书没有导入成功（可能被安全软件拦截）。%n%n程序已正常安装，不影响使用；如需减少 SmartScreen 提示，可稍后到安装目录右键「安装证书.bat」，以管理员身份运行。
MsgCertDone=KMark 自签名证书已导入本机受信任的根证书颁发机构与受信任的发布者。
MsgWebView2Fail=WebView2 运行时未能自动安装（退出码 %1）。%n%nKMark 程序本身已经装好，但可能无法打开窗口。请到微软官网搜索「WebView2 Runtime」手动下载安装，然后重新打开 KMark。
MsgDeleteData=是否同时删除 KMark 的个人数据？%n%n包括 %APPDATA%\KMark 下的草稿、设置与 WebView2 缓存。%n选择「否」将保留这些数据，重新安装后可继续使用。

[Tasks]
Name: "desktopicon"; Description: "{cm:TaskDesktop}"; GroupDescription: "{cm:TaskGroup}"
Name: "startmenu"; Description: "{cm:TaskStartMenu}"; GroupDescription: "{cm:TaskGroup}"
Name: "cert"; Description: "{cm:TaskCert}"; GroupDescription: "{cm:TaskGroup}"

[Files]
Source: "{#StageDir}\KMark.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\使用说明.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\THIRD-PARTY-NOTICES.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\KMark-CodeSign.cer"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#StageDir}\安装证书.bat"; DestDir: "{app}"; Flags: ignoreversion
Source: "deps\MicrosoftEdgeWebview2Setup.exe"; DestDir: "{tmp}"; Flags: dontcopy

[Icons]
Name: "{autodesktop}\KMark"; Filename: "{app}\{#AppExe}"; IconFilename: "{app}\{#AppExe}"; IconIndex: 0; Tasks: desktopicon
Name: "{autoprograms}\KMark\KMark"; Filename: "{app}\{#AppExe}"; IconFilename: "{app}\{#AppExe}"; IconIndex: 0; Tasks: startmenu
Name: "{autoprograms}\KMark\使用说明"; Filename: "{app}\使用说明.txt"; Tasks: startmenu
#ifndef TESTMODE
Name: "{autoprograms}\KMark\卸载 KMark"; Filename: "{uninstallexe}"; Tasks: startmenu
#endif

[Registry]
; 文件关联（按当前用户登记）：注册 KMark 的 ProgID，并把 KMark 加入 .md / .markdown 的「打开方式」候选。
; 不强行改写用户已有的默认程序（Windows 10/11 的默认应用由用户在「打开方式 → 始终」里选定）。
Root: HKCU; Subkey: "Software\Classes\KMark.md"; ValueType: string; ValueName: ""; ValueData: "KMark Markdown 文档"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\KMark.md\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\KMark.exe,0"
Root: HKCU; Subkey: "Software\Classes\KMark.md\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\KMark.exe"" ""%1"""
Root: HKCU; Subkey: "Software\Classes\.md\OpenWithProgids"; ValueType: string; ValueName: "KMark.md"; ValueData: ""; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\.markdown\OpenWithProgids"; ValueType: string; ValueName: "KMark.md"; ValueData: ""; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\KMark\Capabilities"; ValueType: string; ValueName: "ApplicationName"; ValueData: "KMark"
Root: HKCU; Subkey: "Software\KMark\Capabilities"; ValueType: string; ValueName: "ApplicationDescription"; ValueData: "KMark 所见即所得 Markdown 编辑器"
Root: HKCU; Subkey: "Software\KMark\Capabilities\FileAssociations"; ValueType: string; ValueName: ".md"; ValueData: "KMark.md"
Root: HKCU; Subkey: "Software\KMark\Capabilities\FileAssociations"; ValueType: string; ValueName: ".markdown"; ValueData: "KMark.md"
Root: HKCU; Subkey: "Software\RegisteredApplications"; ValueType: string; ValueName: "KMark"; ValueData: "Software\KMark\Capabilities"; Flags: uninsdeletevalue
Root: HKCU; Subkey: "Software\KMark"; Flags: uninsdeletekey

[Run]
Filename: "{app}\{#AppExe}"; Description: "{cm:LaunchText}"; Flags: nowait postinstall skipifsilent
; 在线更新：无界面静默安装时由新版 KMark 带上 /RELAUNCH=1，装完后自动拉起新版本
Filename: "{app}\{#AppExe}"; Flags: nowait; Check: ShouldRelaunch

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Code]
const
  WebView2Guid = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

{ 是否有 KMark 正在运行（含从其他目录打开的绿色版，按进程名判断，纯 cmd 实现不依赖 PowerShell） }
function IsKMarkRunning(): Boolean;
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{cmd}'),
       '/C tasklist /FI "IMAGENAME eq KMark.exe" /NH | find /I "KMark.exe" >nul 2>&1',
       '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := (ResultCode = 0);
end;

{ 关闭正在运行的 KMark：先发关闭消息让它正常收尾，1 秒后仍未退出再强制结束（草稿已自动保存） }
procedure KillKMark();
var
  ResultCode: Integer;
begin
  Exec(ExpandConstant('{cmd}'), '/C taskkill /IM KMark.exe >nul 2>&1',
       '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Sleep(1000);
  if IsKMarkRunning() then
  begin
    Exec(ExpandConstant('{cmd}'), '/C taskkill /F /IM KMark.exe >nul 2>&1',
         '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(800);
  end;
end;

function QueryPv(const Root: Integer; const SubKey: String): Boolean;
var
  S: String;
begin
  Result := RegQueryStringValue(Root, SubKey + '\Clients\' + WebView2Guid, 'pv', S)
            and (S <> '') and (S <> '0.0.0.0');
end;

function HasWebView2(): Boolean;
begin
  Result := QueryPv(HKLM32, 'SOFTWARE\Microsoft\EdgeUpdate')
         or QueryPv(HKLM64, 'SOFTWARE\Microsoft\EdgeUpdate')
         or QueryPv(HKCU32, 'Software\Microsoft\EdgeUpdate')
         or QueryPv(HKCU64, 'Software\Microsoft\EdgeUpdate');
end;

{ 在线更新自动重启：安装程序带 /RELAUNCH=1 参数（仅静默更新时由 KMark 传入） }
function ShouldRelaunch(): Boolean;
begin
  Result := ExpandConstant('{param:RELAUNCH|0}') = '1';
end;

function InitializeSetup(): Boolean;
begin
  Result := True;
  while IsKMarkRunning() do
  begin
    if WizardSilent() then
    begin
      KillKMark();
      if IsKMarkRunning() then
      begin
        Result := False;
        Exit;
      end;
    end
    else if MsgBox(ExpandConstant('{cm:MsgKMarkRunning}'), mbConfirmation, MB_YESNO) = IDYES then
    begin
      KillKMark();
      if IsKMarkRunning() then
      begin
        MsgBox(ExpandConstant('{cm:MsgKMarkCloseFail}'), mbError, MB_OK);
        Result := False;
        Exit;
      end;
    end
    else
    begin
      Result := False;
      Exit;
    end;
  end;
end;

function InitializeUninstall(): Boolean;
begin
  Result := True;
  while IsKMarkRunning() do
  begin
    if UninstallSilent() then
    begin
      KillKMark();
      if IsKMarkRunning() then
      begin
        Result := False;
        Exit;
      end;
    end
    else if MsgBox(ExpandConstant('{cm:MsgUninstallRunning}'), mbConfirmation, MB_YESNO) = IDYES then
    begin
      KillKMark();
      if IsKMarkRunning() then
      begin
        MsgBox(ExpandConstant('{cm:MsgKMarkCloseFail}'), mbError, MB_OK);
        Result := False;
        Exit;
      end;
    end
    else
    begin
      Result := False;
      Exit;
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  ExePath: String;
begin
  Result := '';
  if not HasWebView2() then
  begin
    ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
    ExePath := ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe');
    if Exec(ExePath, '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, ResultCode) then
    begin
      if ResultCode <> 0 then
        MsgBox(FmtMessage(ExpandConstant('{cm:MsgWebView2Fail}'), [IntToStr(ResultCode)]), mbError, MB_OK);
    end
    else
      MsgBox(FmtMessage(ExpandConstant('{cm:MsgWebView2Fail}'), ['-1']), mbError, MB_OK);
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  CertPath, CmdPath: String;
  ResultCode: Integer;
  Script: String;
begin
  if CurStep = ssPostInstall then
  begin
    if WizardIsTaskSelected('cert') and (not WizardSilent()) then
    begin
      CertPath := ExpandConstant('{app}\KMark-CodeSign.cer');
      if FileExists(CertPath) then
      begin
        CmdPath := ExpandConstant('{tmp}\kmark-cert.cmd');
        Script := '@echo off' + #13#10
          + 'certutil -addstore -f Root "' + CertPath + '" >nul 2>&1' + #13#10
          + 'certutil -addstore -f TrustedPublisher "' + CertPath + '" >nul 2>&1' + #13#10;
        SaveStringToFile(CmdPath, Script, False);
        { 安装程序启动时已通过 UAC 提权，这里直接以当前（管理员）令牌执行，无需再次 runas }
        if Exec(ExpandConstant('{cmd}'), '/C "' + CmdPath + '"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
           and (ResultCode = 0) then
          MsgBox(ExpandConstant('{cm:MsgCertDone}'), mbInformation, MB_OK)
        else
          MsgBox(ExpandConstant('{cm:MsgCertSkipped}'), mbInformation, MB_OK);
        DeleteFile(CmdPath);
      end;
    end;
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
  begin
    if not UninstallSilent() then
    begin
      if MsgBox(ExpandConstant('{cm:MsgDeleteData}'), mbConfirmation, MB_YESNO) = IDYES then
        DelTree(ExpandConstant('{userappdata}\KMark'), True, True, True);
    end;
  end;
end;
