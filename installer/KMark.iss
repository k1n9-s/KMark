; KMark 安装程序脚本（Inno Setup 6/7）
; 构建方式：bash installer/build-inno.sh（内部调用 deps/inno/is/tools/ISCC.exe）
; 设计：整机安装到 {autopf}\KMark（Program Files），启动即请求管理员权限（UAC 一次）；
;       自签名证书导入作为可选任务（安装程序已是管理员，勾选后直接导入受信任根 + 受信任发布者）；
;       系统缺少 WebView2 运行时则自动静默安装随包附带的微软官方引导程序。
;
; 【重要】本脚本编译出的 Setup 不能直接交付给用户双击，必须再经 installer/wrapper 包一层外壳：
;   Inno Setup 7 的外层加载器（SetupLdr）启动时会在 %TEMP% 下创建「受保护临时目录」is-XXXXXXXXXX.tmp
;   （属主设为 Administrators、仅授予当前用户只读执行权限），再把安装主体解包进去运行。
;   创建这种目录要求进程令牌里的 SeRestorePrivilege / SeBackupPrivilege 处于「已启用」状态；
;   而无论是否经过 UAC 提权，普通双击启动的进程这两个特权默认都是「已禁用」的，
;   于是 SetupLdr 直接报「安装程序无法创建目录 ...\Temp\is-*.tmp。错误 5: 拒绝访问。」并退出，
;   用户看到的就是「安装程序无法运行」。UseSetupLdr=no 也绕不开（Setup 主体同样要创建该目录）。
;   解决办法见 installer/wrapper：外壳以管理员清单启动，显式启用还原/备份/取得所有权特权，
;   把内嵌的、已签名的本脚本产物释放到 %LOCALAPPDATA%\KMark\Setup 后原样透传参数启动并等待结束，
;   最后清理临时文件并返回退出码。交付的 KMark-*-Setup.exe 是外壳，本脚本产物只是它的内嵌载荷。
;   构建顺序：bash installer/build-inno.sh → 签名 out\KMark-*-Setup.exe → 复制到 wrapper\payload\
;             → 在 installer\wrapper 下 cargo build --release → 签名外壳 → 交付。

#define AppName "KMark"
#define AppVersion "1.4.0"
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
VersionInfoVersion=1.4.0.0
VersionInfoCompany={#AppPublisher}
VersionInfoDescription={#AppName} {#AppVersion} 安装程序
VersionInfoProductName={#AppName}
VersionInfoProductVersion={#AppVersion}
VersionInfoCopyright=Copyright (C) 2026 KMark
DefaultDirName={autopf}\KMark
DisableProgramGroupPage=yes
PrivilegesRequired=admin
OutputDir={#OutDir}
OutputBaseFilename=KMark-1.4.0-win-x64-Setup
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
FinishedLabel=KMark 1.4.0 已安装到：[name]%n%n个人数据（草稿、设置、WebView2 缓存与更新安装包）保存在 %APPDATA%\KMark，卸载时默认保留。%n%n现在可以在 .md 文件上右键 →「打开方式」选择 KMark 并设为默认，之后双击即可直接编辑。%n%n点击「完成」关闭安装程序。

[CustomMessages]
TaskGroup=附加任务：
TaskDesktop=创建桌面快捷方式(&D)
TaskStartMenu=创建开始菜单快捷方式(&S)
TaskCert=同时安装 KMark 自签名证书（推荐，减少 SmartScreen 提示）(&C)
LaunchText=立即运行 KMark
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

{ 静默关闭正在运行的 KMark：先发关闭消息让它正常收尾，之后仍未退出再强制结束（草稿每 1.5 秒自动保存）。
  返回 True 表示已没有 KMark 在运行。整个流程不弹任何对话框。 }
function CloseRunningKMark(): Boolean;
var
  ResultCode: Integer;
  I: Integer;
begin
  for I := 1 to 4 do
  begin
    if not IsKMarkRunning() then
    begin
      Result := True;
      Exit;
    end;
    if I = 1 then
      Exec(ExpandConstant('{cmd}'), '/C taskkill /IM KMark.exe >nul 2>&1',
           '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
    else
      Exec(ExpandConstant('{cmd}'), '/C taskkill /F /IM KMark.exe >nul 2>&1',
           '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
    Sleep(900);
  end;
  Result := not IsKMarkRunning();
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
  { 启动阶段不弹任何询问框：先让安装界面正常出现，真正开始复制文件前再静默关闭正在运行的 KMark。
    这样即使有旧版本在运行，用户双击后看到的也是正常的安装向导，而不是一个突兀的弹窗或「没反应」。 }
  Result := True;
end;

function InitializeUninstall(): Boolean;
begin
  Result := CloseRunningKMark();
  if not Result then
    MsgBox(ExpandConstant('{cm:MsgKMarkCloseFail}'), mbError, MB_OK);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
  ExePath: String;
begin
  Result := '';
  { 开始安装前静默关闭正在运行的 KMark（含绿色版）；关不掉就把原因显示在向导里 }
  if IsKMarkRunning() and (not CloseRunningKMark()) then
  begin
    Result := ExpandConstant('{cm:MsgKMarkCloseFail}');
    Exit;
  end;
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
        CmdPath := ExpandConstant('{app}\kmark-cert.cmd');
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
