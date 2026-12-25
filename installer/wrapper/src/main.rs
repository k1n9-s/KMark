//! KMark 安装程序外壳（单文件 Setup 的入口）
//!
//! 背景：安装程序本体由 Inno Setup 生成。Inno Setup 7 的 SetupLdr 启动时会先在
//! `%TEMP%` 下创建一个「受保护临时目录」（属主设为 Administrators、仅授予当前用户
//! 只读执行权限），再把自己的主体解包进去运行。创建这种目录需要进程令牌里的
//! `SeRestorePrivilege` / `SeBackupPrivilege` 处于**已启用**状态；普通双击启动的
//! 进程里这些特权虽然存在但默认是禁用的，于是 SetupLdr 会直接报
//! 「安装程序无法创建目录 ...\Temp\is-XXXX.tmp。错误 5: 拒绝访问。」而根本进不到
//! 安装向导。
//!
//! 解决办法：用这个外壳包一层——
//!   1. 外壳自身以管理员身份启动（manifest requireAdministrator）；
//!   2. 启动时显式启用当前令牌里的 SeRestorePrivilege / SeBackupPrivilege /
//!      SeTakeOwnershipPrivilege（子进程会继承「已启用」状态）；
//!   3. 把内嵌的、已签名的 Inno Setup 安装程序释放到一个用户可写目录
//!      （依次尝试 %LOCALAPPDATA%\KMark\Setup、%APPDATA%\KMark\Setup、安装包同目录、
//!      %TEMP%\KMarkSetup，避开个别安全软件对特定目录的拦截），再以相同的命令行参数
//!      启动它并等待其结束；
//!   4. 内层退出后清理释放出来的文件，并把退出码原样返回。
//!
//! 这样用户双击 `KMark-1.5.1-win-x64-Setup.exe` 看到的就是正常的安装向导；
//! 在线更新静默调用（/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /RELAUNCH=1）同样适用。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Command;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, LUID};
use windows::Win32::Security::{
    AdjustTokenPrivileges, LookupPrivilegeValueW, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES,
    TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

/// 内嵌的 Inno Setup 安装程序（已签名）
const INNER: &[u8] = include_bytes!("../payload/KMark-1.5.1-win-x64-Setup.exe");
const INNER_NAME: &str = "KMark-1.5.1-win-x64-Setup.exe";

/// 可选的诊断日志：设置环境变量 KMARK_SETUP_TRACE 指向一个文件路径时，把关键步骤追加写入该文件。
/// 正常使用不产生任何日志文件。
fn trace(msg: &str) {
    if let Some(p) = std::env::var_os("KMARK_SETUP_TRACE") {
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(PathBuf::from(p))
        {
            use std::io::Write;
            let _ = writeln!(f, "{}", msg);
        }
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn fatal(msg: &str) {
    trace(&format!("fatal: {}", msg.replace('\n', " | ")));
    let text = wide(msg);
    let cap = wide("KMark 安装程序");
    unsafe {
        MessageBoxW(
            None,
            PCWSTR(text.as_ptr()),
            PCWSTR(cap.as_ptr()),
            MB_OK | MB_ICONERROR,
        );
    }
}

/// 在当前进程令牌里启用指定特权；子进程会继承「已启用」状态
fn enable_privilege(name: &str) -> bool {
    unsafe {
        let mut token = HANDLE::default();
        if OpenProcessToken(
            GetCurrentProcess(),
            TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
            &mut token,
        )
        .is_err()
        {
            return false;
        }
        let name_w = wide(name);
        let mut luid = LUID::default();
        let mut ok = LookupPrivilegeValueW(None, PCWSTR(name_w.as_ptr()), &mut luid).is_ok();
        if ok {
            let mut tp = TOKEN_PRIVILEGES::default();
            tp.PrivilegeCount = 1;
            tp.Privileges[0].Luid = luid;
            tp.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
            ok = AdjustTokenPrivileges(token, false, Some(&tp), 0, None, None).is_ok();
        }
        let _ = CloseHandle(token);
        ok
    }
}

fn main() {
    trace(&format!(
        "--- start exe={:?} cwd={:?} args={:?}",
        std::env::current_exe(),
        std::env::current_dir(),
        std::env::args_os().skip(1).collect::<Vec<_>>()
    ));
    // 1. 启用创建受保护临时目录所需的特权（普通双击启动时这些特权默认是禁用的）
    let mut priv_note = String::new();
    for p in [
        "SeRestorePrivilege",
        "SeBackupPrivilege",
        "SeTakeOwnershipPrivilege",
    ] {
        if !enable_privilege(p) {
            priv_note.push_str(p);
            priv_note.push(' ');
        }
    }
    trace(&format!("privileges not enabled: [{}]", priv_note));

    // 2. 把内层安装程序释放到用户可写目录（不放 %TEMP%）。按顺序尝试多个候选位置：
    //    个别安全软件会拦截安装类程序在特定目录创建文件，换一个可写位置即可。
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(v) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(PathBuf::from(v).join("KMark").join("Setup"));
    }
    if let Some(v) = std::env::var_os("APPDATA") {
        candidates.push(PathBuf::from(v).join("KMark").join("Setup"));
    }
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(dir) = exe_path.parent() {
            candidates.push(dir.join(".kmark_setup_cache"));
        }
    }
    candidates.push(std::env::temp_dir().join("KMarkSetup"));

    let mut errors = String::new();
    let mut chosen: Option<(PathBuf, PathBuf)> = None;
    for dir in candidates {
        let exe = dir.join(INNER_NAME);
        let res = std::fs::create_dir_all(&dir).and_then(|_| std::fs::write(&exe, INNER));
        match res {
            Ok(()) => {
                trace(&format!("extracted to {:?}", exe));
                chosen = Some((dir, exe));
                break;
            }
            Err(e) => {
                trace(&format!("candidate {:?} failed: {}", dir, e));
                errors.push_str(&format!("{} -> {}\n", dir.display(), e));
            }
        }
    }
    let (dir, exe) = match chosen {
        Some(v) => v,
        None => {
            trace("no writable candidate dir, aborting");
            fatal(&format!(
                "无法释放安装程序：\n{}\n(未启用特权: {})",
                errors, priv_note
            ));
            std::process::exit(1);
        }
    };

    // 3. 以原样参数启动内层安装程序并等待结束
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    trace(&format!("launching {:?} args={:?} cwd={:?}", exe, args, dir));
    let status = Command::new(&exe).args(&args).current_dir(&dir).status();
    trace(&format!("inner status: {:?}", status));

    // 4. 清理释放出来的文件（失败不影响安装结果，下次运行会覆盖）
    let _ = std::fs::remove_file(&exe);
    let _ = std::fs::remove_dir(&dir);

    match status {
        Ok(s) => std::process::exit(s.code().unwrap_or(0)),
        Err(e) => {
            trace(&format!("spawn failed: {}", e));
            fatal(&format!("无法启动安装程序：\n{}", e));
            std::process::exit(1);
        }
    }
}
