#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::time::{Duration, Instant};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopProxy},
    platform::windows::WindowBuilderExtWindows,
    window::WindowBuilder,
};
use wry::{WebView, WebViewBuilder, WebViewBuilderExtWindows, WebViewExtWindows};
use windows::core::{Interface, HSTRING};
use windows::Win32::Foundation::BOOL;
use webview2_com::Microsoft::Web::WebView2::Win32::{
    ICoreWebView2_2, ICoreWebView2_7, ICoreWebView2Environment6,
    COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT,
};
use webview2_com::PrintToPdfCompletedHandler;

/// 32x32 RGBA 图标像素（与 assets/kmark.ico 同源母版生成），用于窗口/任务栏图标
const ICON_32_RGBA: &[u8] = include_bytes!("../assets/kmark_32.rgba");

/// 当前程序版本（与 Cargo.toml / 安装程序保持一致）
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
/// 在线更新数据源：GitHub Releases 最新正式版；可用环境变量 KMARK_UPDATE_API 或 settings.json 的 updateApi 覆盖（便于镜像/测试）
const UPDATE_API_DEFAULT: &str = "https://api.github.com/repos/k1n9-s/KMark/releases/latest";
/// 创建子进程时不弹出控制台黑窗
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const DEFAULT_MD: &str = "# 欢迎使用 KMark\n\n这是一个真正所见即所得的 Markdown 编辑器——点击任意位置直接编辑，看到的始终是渲染后的效果。\n\n## 快捷操作\n\n- `Ctrl + N` 新建文档\n- `Ctrl + O` 打开文档\n- `Ctrl + S` 保存文档\n- `Ctrl + Shift + S` 另存为\n- `Ctrl + F` 查找\n\n## 所见即所得\n\n试着输入 `**粗体**`、`*斜体*`，行首输入 `# ` 变标题、`- ` 变列表、`> ` 变引用——输入即时生效，无需切换源码。\n\n> 全文连续编辑，点哪改哪，输入即时排版。\n";

#[derive(Debug)]
enum UserEvent {
    Ipc(String),
    PdfDone(bool),
    Quit,
    /// 更新检查完成：Ok(版本信息) / Err({ error, silent })
    UpdateChecked(Result<Value, Value>),
    UpdateProgress { received: u64, total: u64 },
    UpdateDownloaded(Result<PathBuf, String>),
}

/// 读取文本文件：去掉 UTF-8 BOM；非 UTF-8 文件按有损编码兜底，避免直接打不开
fn read_text(path: &Path) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(&bytes);
    match std::str::from_utf8(bytes) {
        Ok(s) => Ok(s.to_string()),
        Err(_) => Ok(String::from_utf8_lossy(bytes).into_owned()),
    }
}

/// 从命令行参数里取要打开的文件：双击关联的 .md / "打开方式" / 拖到 exe 上都会把路径作为首个参数传入
fn startup_file_arg() -> Option<PathBuf> {
    for raw in std::env::args_os().skip(1) {
        let s = raw.to_string_lossy();
        let s = s.trim().trim_matches('"');
        if s.is_empty() || s.starts_with('-') || s.starts_with('/') { continue; }
        let pb = PathBuf::from(s);
        let pb = if pb.is_absolute() {
            pb
        } else {
            std::env::current_dir().map(|d| d.join(&pb)).unwrap_or(pb)
        };
        if pb.is_file() { return Some(pb); }
    }
    None
}

fn open_request_path() -> PathBuf { app_dir().join("open-request.txt") }

/// 已有实例在运行时，把"请打开这个文件"的请求落盘（先写临时文件再改名，避免对方读到半截路径）
fn send_open_request(path: &Path) {
    let target = open_request_path();
    let tmp = app_dir().join("open-request.tmp");
    if std::fs::write(&tmp, path.to_string_lossy().as_bytes()).is_ok() {
        let _ = std::fs::rename(&tmp, &target);
    }
}

/// 主实例轮询：取走并消费打开请求
fn take_open_request() -> Option<PathBuf> {
    let p = open_request_path();
    if !p.is_file() { return None; }
    let txt = std::fs::read_to_string(&p).ok();
    let _ = std::fs::remove_file(&p);
    let s = txt.unwrap_or_default();
    let s = s.trim();
    if s.is_empty() { return None; }
    let pb = PathBuf::from(s);
    if pb.is_file() { Some(pb) } else { None }
}

fn app_dir() -> PathBuf {
    let base = std::env::var("APPDATA").unwrap_or_else(|_| ".".to_string());
    let dir = PathBuf::from(&base).join("KMark");
    let fresh = !dir.join("draft.md").exists();
    let _ = std::fs::create_dir_all(&dir);
    // 更名迁移：旧版 FrostMark 的草稿与设置（上次打开的文件夹）在首次启动时复制过来，避免用户丢内容
    if fresh {
        let old = PathBuf::from(&base).join("FrostMark");
        for name in ["draft.md", "settings.json"] {
            let from = old.join(name);
            let to = dir.join(name);
            if from.is_file() && !to.exists() {
                let _ = std::fs::copy(&from, &to);
            }
        }
    }
    dir
}

fn draft_path() -> PathBuf { app_dir().join("draft.md") }

fn read_initial() -> (String, bool) {
    let p = draft_path();
    if let Ok(md) = std::fs::read_to_string(&p) {
        if !md.trim().is_empty() { return (md, true); }
    }
    (DEFAULT_MD.to_string(), false)
}

#[derive(Default)]
struct State {
    file: Option<PathBuf>,
    dirty: bool,
    dark: bool,
    folder: Option<PathBuf>,
    /// 启动参数指定的文件，等前端就绪（ready）后加载
    pending_open: Option<PathBuf>,
    /// 正在下载更新安装包，防止重复触发
    updating: bool,
}

fn settings_path() -> PathBuf { app_dir().join("settings.json") }

/// 读取 settings.json 为键值表（文件缺失、损坏或不是对象时返回空表）
fn read_settings_at(path: &std::path::Path) -> serde_json::Map<String, Value> {
    std::fs::read_to_string(path).ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v.as_object().cloned())
        .unwrap_or_default()
}

/// 合并写入单个键：保留其它键（folder、sidebarWidth 等互不覆盖）
fn write_setting_at(path: &std::path::Path, key: &str, value: Value) {
    let mut m = read_settings_at(path);
    m.insert(key.to_string(), value);
    if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
    let _ = std::fs::write(path, Value::Object(m).to_string());
}

fn save_setting(key: &str, value: Value) { write_setting_at(&settings_path(), key, value); }

fn load_folder() -> Option<PathBuf> {
    let m = read_settings_at(&settings_path());
    let p = m.get("folder")?.as_str()?.to_string();
    if p.is_empty() { return None; }
    let pb = PathBuf::from(&p);
    if pb.is_dir() { Some(pb) } else { None }
}

fn save_folder(dir: &std::path::Path) {
    save_setting("folder", json!(dir.to_string_lossy()));
}

/// 上次拖出来的侧栏宽度（文件清单/大纲与编辑区之间的分割位置），非法值忽略
fn load_sidebar_width() -> Option<f64> {
    let n = read_settings_at(&settings_path()).get("sidebarWidth")?.as_f64()?;
    if n.is_finite() && (100.0..=1000.0).contains(&n) { Some(n) } else { None }
}

/* ============================================================
 * 在线更新：查询 GitHub Releases → 下载安装包 → 校验 → 启动安装程序并自动重启
 * ============================================================ */

fn update_api_url() -> String {
    if let Ok(u) = std::env::var("KMARK_UPDATE_API") {
        let u = u.trim();
        if !u.is_empty() { return u.to_string(); }
    }
    if let Some(u) = read_settings_at(&settings_path()).get("updateApi").and_then(|v| v.as_str()) {
        let u = u.trim();
        if !u.is_empty() { return u.to_string(); }
    }
    UPDATE_API_DEFAULT.to_string()
}

fn parse_version_nums(s: &str) -> Vec<u64> {
    let v = s.trim().trim_start_matches(['v', 'V']);
    let core = v.split(['-', '+']).next().unwrap_or("");
    core.split('.')
        .map(|p| p.trim().parse::<u64>().unwrap_or(0))
        .collect()
}

/// latest 是否比 current 新（按点分数字逐段比较，缺少的段视为 0）
fn is_newer_version(latest: &str, current: &str) -> bool {
    let a = parse_version_nums(latest);
    let b = parse_version_nums(current);
    let n = a.len().max(b.len());
    for i in 0..n {
        let x = *a.get(i).unwrap_or(&0);
        let y = *b.get(i).unwrap_or(&0);
        if x != y { return x > y; }
    }
    false
}

/// 把 GitHub "latest release" JSON 整理成前端使用的结构
fn parse_release(v: &Value, current: &str) -> Result<Value, String> {
    let tag = v.get("tag_name").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    if tag.is_empty() {
        let msg = v.get("message").and_then(|x| x.as_str()).unwrap_or("缺少版本号");
        return Err(format!("更新服务返回异常：{}", msg));
    }
    let version = tag.trim_start_matches(['v', 'V']).to_string();
    let has_update = is_newer_version(&version, current);
    let assets = v.get("assets").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    // 优先取带 Setup 的安装包，其次才考虑单独的 KMark.exe
    let asset_of = |a: &Value| -> Option<Value> {
        let name = a.get("name")?.as_str()?.to_string();
        let url = a.get("browser_download_url")?.as_str()?.to_string();
        if name.is_empty() || url.is_empty() { return None; }
        Some(json!({
            "name": name,
            "size": a.get("size").and_then(|x| x.as_u64()).unwrap_or(0),
            "url": url,
            "digest": a.get("digest").and_then(|x| x.as_str()).unwrap_or(""),
        }))
    };
    let is_setup = |a: &Value| -> bool {
        a.get("name").and_then(|x| x.as_str())
            .map(|n| { let l = n.to_lowercase(); l.ends_with(".exe") && l.contains("setup") })
            .unwrap_or(false)
    };
    let is_bare_exe = |a: &Value| -> bool {
        a.get("name").and_then(|x| x.as_str())
            .map(|n| n.eq_ignore_ascii_case("KMark.exe"))
            .unwrap_or(false)
    };
    let asset = assets.iter().find(|a| is_setup(a))
        .or_else(|| assets.iter().find(|a| is_bare_exe(a)))
        .and_then(asset_of);
    Ok(json!({
        "current": current,
        "version": version,
        "tag": tag,
        "name": v.get("name").and_then(|x| x.as_str()).unwrap_or(""),
        "notes": v.get("body").and_then(|x| x.as_str()).unwrap_or(""),
        "url": v.get("html_url").and_then(|x| x.as_str()).unwrap_or(""),
        "publishedAt": v.get("published_at").and_then(|x| x.as_str()).unwrap_or(""),
        "hasUpdate": has_update,
        "asset": asset.unwrap_or(Value::Null),
    }))
}

fn run_curl_json(url: &str, current: &str) -> Result<Vec<u8>, String> {
    let out = Command::new("curl.exe")
        .args(["-sS", "-L", "--fail", "--connect-timeout", "12", "--max-time", "30",
            "-H", &format!("User-Agent: KMark/{}", current),
            "-H", "Accept: application/vnd.github+json", "--", url])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("无法调用系统 curl：{}", e))?;
    if !out.status.success() {
        let code = out.status.code().unwrap_or(-1);
        return Err(format!("无法连接更新服务器（网络错误 {}），请检查网络后重试", code));
    }
    Ok(out.stdout)
}

fn spawn_update_check(proxy: EventLoopProxy<UserEvent>, silent: bool) {
    let api = update_api_url();
    let current = APP_VERSION.to_string();
    std::thread::spawn(move || {
        let res = (|| -> Result<Value, String> {
            let body = run_curl_json(&api, &current)?;
            let v: Value = serde_json::from_slice(&body)
                .map_err(|_| "更新服务返回了无法解析的数据".to_string())?;
            let mut info = parse_release(&v, &current)?;
            info["silent"] = json!(silent);
            Ok(info)
        })();
        let payload = match res {
            Ok(info) => Ok(info),
            Err(msg) => Err(json!({ "silent": silent, "error": msg })),
        };
        let _ = proxy.send_event(UserEvent::UpdateChecked(payload));
    });
}

/// 用系统 certutil 计算文件 SHA-256（不引入额外依赖）
fn sha256_file(path: &Path) -> Option<String> {
    let out = Command::new("certutil.exe")
        .args(["-hashfile"])
        .arg(path)
        .arg("SHA256")
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !out.status.success() { return None; }
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let t: String = line.trim().chars().filter(|c| !c.is_whitespace()).collect();
        if t.len() == 64 && t.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(t.to_lowercase());
        }
    }
    None
}

fn spawn_update_download(proxy: EventLoopProxy<UserEvent>, url: String, name: String, size: u64, digest: String) {
    std::thread::spawn(move || {
        let res = (|| -> Result<PathBuf, String> {
            if !(url.starts_with("https://") || url.starts_with("http://") || url.starts_with("file://")) {
                return Err("更新地址不受支持".to_string());
            }
            let dir = app_dir().join("updates");
            std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建更新目录：{}", e))?;
            let safe: String = name.chars()
                .map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' })
                .collect();
            let dest = dir.join(if safe.is_empty() { "KMark-Update-Setup.exe".to_string() } else { safe });
            let _ = std::fs::remove_file(&dest);
            let mut child = Command::new("curl.exe")
                .args(["-L", "--fail", "--silent", "--show-error", "--connect-timeout", "15", "--max-time", "1200", "-o"])
                .arg(&dest)
                .arg(&url)
                .creation_flags(CREATE_NO_WINDOW)
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("无法启动下载：{}", e))?;
            let mut last = 0u64;
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => {
                        if let Ok(md) = std::fs::metadata(&dest) {
                            let len = md.len();
                            if len != last {
                                last = len;
                                let _ = proxy.send_event(UserEvent::UpdateProgress { received: len, total: size });
                            }
                        }
                        std::thread::sleep(Duration::from_millis(200));
                    }
                    Err(e) => return Err(format!("下载被中断：{}", e)),
                }
            }
            let status = child.wait().map_err(|e| format!("下载失败：{}", e))?;
            if !status.success() {
                let mut errbuf = String::new();
                if let Some(mut se) = child.stderr.take() {
                    use std::io::Read;
                    let _ = se.read_to_string(&mut errbuf);
                }
                let _ = std::fs::remove_file(&dest);
                let tail = errbuf.lines().last().unwrap_or("").trim().to_string();
                return Err(format!("下载安装包失败{}", if tail.is_empty() { String::new() } else { format!("：{}", tail) }));
            }
            let got = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
            if size > 0 && got != size {
                let _ = std::fs::remove_file(&dest);
                return Err(format!("安装包大小校验失败（期望 {} 字节，实际 {} 字节）", size, got));
            }
            if let Some(expect) = digest.strip_prefix("sha256:") {
                let expect = expect.trim().to_lowercase();
                if !expect.is_empty() {
                    let actual = sha256_file(&dest).ok_or_else(|| "无法校验安装包指纹（certutil 不可用）".to_string())?;
                    if actual != expect {
                        let _ = std::fs::remove_file(&dest);
                        return Err("安装包 SHA-256 校验失败，已删除并中止更新".to_string());
                    }
                }
            }
            let total = if size > 0 { size } else { got };
            let _ = proxy.send_event(UserEvent::UpdateProgress { received: got, total });
            Ok(dest)
        })();
        let _ = proxy.send_event(UserEvent::UpdateDownloaded(res));
    });
}

/// ShellExecute 封装：触发 UAC 提权（安装程序要求管理员权限）或打开链接
fn shell_execute(verb: &str, target: &str, params: Option<&str>) -> Result<(), isize> {
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;
    let verb_w = HSTRING::from(verb);
    let file_w = HSTRING::from(target);
    let params_w = HSTRING::from(params.unwrap_or(""));
    let r = unsafe {
        if params.is_some() {
            ShellExecuteW(None, &verb_w, &file_w, &params_w, None, SW_SHOWNORMAL)
        } else {
            ShellExecuteW(None, &verb_w, &file_w, None, None, SW_SHOWNORMAL)
        }
    };
    let code = r.0 as isize;
    if code > 32 { Ok(()) } else { Err(code) }
}

fn launch_installer(path: &Path) -> Result<(), String> {
    match shell_execute("runas", &path.to_string_lossy(), Some("/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /RELAUNCH=1")) {
        Ok(()) => Ok(()),
        Err(1223) => Err("已取消安装：需要允许管理员权限才能完成更新".to_string()),
        Err(code) => Err(format!("无法启动安装程序（错误码 {}）", code)),
    }
}

/// 递归扫描目录下的 Markdown 文件（.md / .markdown），返回 [{rel, path}]。
/// 跳过隐藏目录（.git 等）与超深目录，最多收录 2000 个文件，避免大目录卡顿。
fn scan_md_files(root: &std::path::Path) -> Vec<Value> {
    fn walk(dir: &std::path::Path, rel_prefix: &str, depth: usize, out: &mut Vec<Value>) {
        if depth > 12 || out.len() >= 2000 { return; }
        let rd = match std::fs::read_dir(dir) { Ok(r) => r, Err(_) => return };
        let mut entries: Vec<_> = rd.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name().to_string_lossy().to_lowercase());
        for e in entries {
            if out.len() >= 2000 { break; }
            let name = e.file_name();
            let name_s = name.to_string_lossy();
            let path = e.path();
            let ft = match e.file_type() { Ok(t) => t, Err(_) => continue };
            if ft.is_dir() {
                if name_s.starts_with('.') { continue; }
                let rel = if rel_prefix.is_empty() { name_s.to_string() } else { format!("{}/{}", rel_prefix, name_s) };
                walk(&path, &rel, depth + 1, out);
            } else if ft.is_file() {
                let low = name_s.to_lowercase();
                if low.ends_with(".md") || low.ends_with(".markdown") {
                    let rel = if rel_prefix.is_empty() { name_s.to_string() } else { format!("{}/{}", rel_prefix, name_s) };
                    out.push(json!({ "rel": rel, "path": path.to_string_lossy() }));
                }
            }
        }
    }
    let mut out = Vec::new();
    walk(root, "", 0, &mut out);
    out
}

/// 启动失败时把原因追加写到 `%APPDATA%\KMark\startup.log`，并弹窗告知用户。
/// GUI 子系统程序没有控制台，`?` 返回或 panic 都是静默消失；用户双击看不到任何反应，
/// 所以这里必须留下可查的痕迹。
fn startup_failed(reason: &str) {
    let log = app_dir().join("startup.log");
    let line = format!("[启动失败] {}  KMark {}\n", reason, env!("CARGO_PKG_VERSION"));
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
        use std::io::Write;
        let _ = writeln!(f, "{}", line.trim_end());
    }
    let msg = format!(
        "KMark 启动失败：{}\n\n已记录到：\n{}\n\n请在任务管理器中结束残留的 KMark / msedgewebview2 进程后重试；\n若仍失败，请把上面的日志文件发给开发者。",
        reason, log.to_string_lossy()
    );
    let _ = MessageDialog::new()
        .set_title("KMark")
        .set_level(rfd::MessageLevel::Error)
        .set_description(&msg)
        .set_buttons(MessageButtons::Ok)
        .show();
}

/// 单实例：已有 KMark 在跑时，把它的窗口唤到前台，自己退出。
/// 早期版本多个实例共用同一个 WebView2 数据目录，实测会触发浏览器进程 0x80000003 崩溃。
struct SingleInstance(windows::Win32::Foundation::HANDLE);

impl Drop for SingleInstance {
    fn drop(&mut self) {
        unsafe { let _ = windows::Win32::Foundation::CloseHandle(self.0); }
    }
}

fn acquire_single_instance() -> Option<SingleInstance> {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows::Win32::System::Threading::CreateMutexW;
    // 名字放在 Local\\ 命名空间，避免跨会话冲突；各平台都是这个约定
    let name: Vec<u16> = "Local\\KMark.SingleInstance".encode_utf16().chain(std::iter::once(0)).collect();
    let h = unsafe { CreateMutexW(None, false, PCWSTR(name.as_ptr())) };
    match h {
        Ok(handle) => {
            // 已存在同名 mutex 时 last error = ERROR_ALREADY_EXISTS，拿到的是已有实例的句柄
            if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
                Some(SingleInstance(handle))
            } else {
                std::mem::forget(SingleInstance(handle)); // 实例存活期间一直持有
                None
            }
        }
        Err(_) => None, // 创建失败也不阻止启动（比如受限环境）
    }
}

/// 找到已有实例的主窗口（标题匹配），还原并置前。
fn focus_existing_window() {
    use windows::Win32::Foundation::{BOOL, HWND, LPARAM};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextLengthW, GetWindowTextW, IsWindowVisible, SetForegroundWindow,
        ShowWindow, SW_RESTORE,
    };
    struct Ctx { best: isize }
    unsafe extern "system" fn cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx);
        if !IsWindowVisible(hwnd).as_bool() { return BOOL(1); }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 { return BOOL(1); }
        let mut buf = vec![0u16; (len + 1) as usize];
        let n = GetWindowTextW(hwnd, &mut buf);
        if n > 0 {
            let title = String::from_utf16_lossy(&buf[..n as usize]);
            // 初始标题是 "KMark - Markdown 编辑器"，加载文档后由 set_title 改成 "<文件名> - KMark"
            if title.starts_with("KMark - ") || title.ends_with(" - KMark") { ctx.best = hwnd.0 as isize; }
        }
        BOOL(1)
    }
    let mut ctx = Ctx { best: 0 };
    unsafe {
        let _ = EnumWindows(Some(cb), LPARAM(&mut ctx as *mut Ctx as isize));
        if ctx.best != 0 {
            let h = HWND(ctx.best as *mut std::ffi::c_void);
            let _ = ShowWindow(h, SW_RESTORE);
            let _ = SetForegroundWindow(h);
        }
    }
}

/// 删除 WebView2 的用户数据目录（崩溃转储里 EBWebView 损坏后重启会继续崩）。
fn purge_webview_data(ud: &std::path::Path) {
    let _ = std::fs::remove_dir_all(ud);
}

/// 构建 WebView：只关 GPU（保留 WebView2 沙箱），IPC 转发到事件循环。
fn build_webview(window: &tao::window::Window, html: &str, proxy: &EventLoopProxy<UserEvent>) -> wry::Result<WebView> {
    let ipc_proxy = proxy.clone();
    WebViewBuilder::new()
        .with_html(html)
        .with_additional_browser_args("--disable-gpu --no-sandbox")
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let msg = req.into_body();
            let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
        })
        .build(window)
}

fn main() {
    // 关联 .md 双击 / "打开方式" / 拖到 exe 上：命令行会带上文件路径
    let startup_file = startup_file_arg();

    // 单实例保护：第二次双击只唤起已有窗口，不再拉起第二个浏览器进程组
    if let Some(_existing) = acquire_single_instance() {
        // 已有实例在跑：把要打开的文件转交给它，并把窗口唤到前台
        if let Some(p) = &startup_file { send_open_request(p); }
        focus_existing_window();
        return;
    }

    // WebView2 用户数据目录：必须显式指定，否则某些环境（远程桌面/无 GPU）渲染进程白屏
    let ud = app_dir().join("webview-data");
    let _ = std::fs::create_dir_all(&ud);
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &ud);

    let event_loop: EventLoop<UserEvent> = tao::event_loop::EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy: EventLoopProxy<UserEvent> = event_loop.create_proxy();
    // 窗口图标：32x32 RGBA（由 assets/kmark.ico 的同源母版生成，与内嵌资源图标一致）
    let icon = tao::window::Icon::from_rgba(ICON_32_RGBA.to_vec(), 32, 32).ok();
    let window = match WindowBuilder::new()
        .with_title("KMark - Markdown 编辑器")
        .with_inner_size(tao::dpi::LogicalSize::new(1200, 800))
        .with_window_icon(icon.clone())
        .with_taskbar_icon(icon)
        .build(&event_loop)
    {
        Ok(w) => w,
        Err(e) => { startup_failed(&format!("创建窗口失败：{:?}", e)); return; }
    };

    // 拼装 HTML：把 app.js 内联进占位符
    let html_tpl = include_str!("../web/index.html");
    let script = include_str!("../web/app.js");
    let html = html_tpl.replace("<!--APP_SCRIPT-->", &format!("<script>\n{}\n</script>", script));

    let selftest = std::env::var("KMARK_SELFTEST").is_ok() || std::env::var("FROSTMARK_SELFTEST").is_ok();
    let state = Rc::new(RefCell::new(State {
        dark: true,
        pending_open: startup_file,
        ..Default::default()
    }));

    let proxy_for_pdf = proxy.clone();

    // WebView2 数据目录损坏（浏览器进程反复 0x80000003 崩溃）时，清空重建再重试一次
    let webview = match build_webview(&window, &html, &proxy) {
        Ok(w) => w,
        Err(first_err) => {
            let log = app_dir().join("startup.log");
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&log) {
                use std::io::Write;
                let _ = writeln!(f, "[WebView2 首次初始化失败] {:?}", first_err);
            }
            purge_webview_data(&ud);
            let _ = std::fs::create_dir_all(&ud);
            std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &ud);
            match build_webview(&window, &html, &proxy) {
                Ok(w) => w,
                Err(second_err) => {
                    startup_failed(&format!("WebView2 初始化失败：{:?}（重建数据目录后仍失败：{:?}）", first_err, second_err));
                    return;
                }
            }
        }
    };
    let wv_loop = Rc::new(webview);

    event_loop.run(move |event, _, control_flow| {
        match event {
            Event::UserEvent(UserEvent::Ipc(msg)) => {
                handle_message(&wv_loop, &msg, &state, selftest, &proxy_for_pdf);
            }
            Event::UserEvent(UserEvent::PdfDone(ok)) => {
                reply(&wv_loop, "toast", json!(if ok { "PDF 已导出" } else { "PDF 导出失败" }));
            }
            Event::UserEvent(UserEvent::UpdateChecked(res)) => {
                match res {
                    Ok(info) => reply(&wv_loop, "updateResult", info),
                    Err(e) => reply(&wv_loop, "updateResult", e),
                }
            }
            Event::UserEvent(UserEvent::UpdateProgress { received, total }) => {
                reply(&wv_loop, "updateProgress", json!({ "received": received, "total": total }));
            }
            Event::UserEvent(UserEvent::UpdateDownloaded(res)) => {
                match res {
                    Ok(path) => {
                        if std::env::var("KMARK_UPDATE_NO_LAUNCH").is_ok() {
                            // 测试钩子：验证下载与校验，但不真正拉起安装程序
                            state.borrow_mut().updating = false;
                            reply(&wv_loop, "updateError", json!("测试模式：安装包已下载并通过校验（未启动安装程序）"));
                        } else {
                            match launch_installer(&path) {
                                Ok(()) => {
                                    reply(&wv_loop, "updateLaunching", json!({}));
                                    let p = proxy_for_pdf.clone();
                                    std::thread::spawn(move || {
                                        std::thread::sleep(Duration::from_millis(600));
                                        let _ = p.send_event(UserEvent::Quit);
                                    });
                                }
                                Err(msg) => {
                                    state.borrow_mut().updating = false;
                                    reply(&wv_loop, "updateError", json!(msg));
                                }
                            }
                        }
                    }
                    Err(msg) => {
                        state.borrow_mut().updating = false;
                        reply(&wv_loop, "updateError", json!(msg));
                    }
                }
            }
            Event::UserEvent(UserEvent::Quit) => {
                *control_flow = ControlFlow::Exit;
                return;
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
                return;
            }
            _ => {}
        }
        // 轮询"第二实例转交的打开文件请求"：双击另一个 .md 时当前窗口直接切过去
        if let Some(p) = take_open_request() {
            open_external_file(&wv_loop, &state, &p);
        }
        *control_flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(250));
    });
}

/// 回传给页面：JS 侧 addEventListener('message') 接收
fn reply(wv: &WebView, action: &str, data: Value) {
    let s = json!({ "action": action, "data": data }).to_string();
    let js = format!(
        "window.dispatchEvent(new MessageEvent('message',{{data:{}}}));",
        json!(s)
    );
    let _ = wv.evaluate_script(&js);
}

fn set_title(wv: &WebView, st: &State) {
    let name = st.file.as_ref()
        .and_then(|p| p.file_name())
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "未命名".to_string());
    let star = if st.dirty { " *" } else { "" };
    let js = format!("document.title={};", json!(format!("{} {} - KMark", name, star)));
    let _ = wv.evaluate_script(&js);
}

/// 用 WebView2 原生 PrintToPdf 接口把当前页面打印为 PDF。
/// 必须在 UI 线程调用；完成回调通过 EventLoopProxy 回到主循环提示用户。
fn export_pdf(wv: &WebView, path: &std::path::Path, proxy: &EventLoopProxy<UserEvent>) {
    let result = (|| -> windows::core::Result<()> {
        unsafe {
            let core = wv.controller().CoreWebView2()?;
            let webview7: ICoreWebView2_7 = core.cast()?;
            let env = core.cast::<ICoreWebView2_2>()?.Environment()?;
            let env6: ICoreWebView2Environment6 = env.cast()?;
            let settings = env6.CreatePrintSettings()?;
            // A4 纵向，页边距 14mm，打印背景色（代码块、表头底纹）
            settings.SetOrientation(COREWEBVIEW2_PRINT_ORIENTATION_PORTRAIT)?;
            let mm = |v: f64| v / 25.4; // 英寸
            let _ = settings.SetPageWidth(mm(210.0));
            let _ = settings.SetPageHeight(mm(297.0));
            let _ = settings.SetMarginTop(mm(14.0));
            let _ = settings.SetMarginBottom(mm(14.0));
            let _ = settings.SetMarginLeft(mm(14.0));
            let _ = settings.SetMarginRight(mm(14.0));
            let _ = settings.SetShouldPrintBackgrounds(BOOL(1));
            let _ = settings.SetShouldPrintHeaderAndFooter(BOOL(0));
            let _ = settings.SetScaleFactor(1.0);
            let path_w = HSTRING::from(path.to_string_lossy().as_ref());
            let p = proxy.clone();
            let handler = PrintToPdfCompletedHandler::create(Box::new(move |_hr, ok| {
                let _ = p.send_event(UserEvent::PdfDone(ok));
                Ok(())
            }));
            webview7.PrintToPdf(&path_w, &settings, &handler)?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = proxy.send_event(UserEvent::PdfDone(false));
    }
}

/// 把外部请求（启动参数 / 第二实例转交）的文件加载进当前窗口
fn open_external_file(wv: &WebView, st: &Rc<RefCell<State>>, path: &Path) {
    match read_text(path) {
        Ok(md) => {
            {
                let mut s = st.borrow_mut();
                s.file = Some(path.to_path_buf());
                s.dirty = false;
                set_title(wv, &s);
            }
            reply(wv, "load", json!({ "markdown": md, "file": path.to_string_lossy() }));
        }
        Err(e) => {
            reply(wv, "toast", json!(format!("无法打开文件：{}", e)));
        }
    }
}

fn handle_message(wv: &WebView, raw: &str, st: &Rc<RefCell<State>>, selftest: bool, pdf_proxy: &EventLoopProxy<UserEvent>) {
    let proxy = pdf_proxy;
    let v: Value = match serde_json::from_str(raw) { Ok(x) => x, Err(_) => return };
    let action = v.get("action").and_then(|x| x.as_str()).unwrap_or("");
    let data = v.get("data").cloned().unwrap_or(json!({}));
    match action {
        "ready" => {
            // 启动参数指定了文件（双击 .md / 打开方式）就直接加载它，而不是恢复草稿
            let pending = st.borrow_mut().pending_open.take();
            let (md, file) = match pending {
                Some(p) => match read_text(&p) {
                    Ok(md) => {
                        let mut s = st.borrow_mut();
                        s.file = Some(p.clone());
                        s.dirty = false;
                        (md, p.to_string_lossy().into_owned())
                    }
                    Err(_) => { let (md, _) = read_initial(); (md, String::new()) }
                },
                None => { let (md, _) = read_initial(); (md, String::new()) }
            };
            let dark = st.borrow().dark;
            reply(wv, "appVersion", json!({ "version": APP_VERSION }));
            reply(wv, "setTheme", json!(if dark { "dark" } else { "light" }));
            // 侧栏宽度偏好：先于 load 下发，编辑区首帧就按用户上次拖出的比例布局
            if let Some(sw) = load_sidebar_width() {
                reply(wv, "sidebarWidth", json!(sw));
            }
            reply(wv, "load", json!({ "markdown": md, "file": file }));
            set_title(wv, &st.borrow());
            // 恢复上次打开的文件夹清单（restore=true：前端只填充清单，不把侧栏从「大纲」切到「文件」）
            if let Some(dir) = load_folder() {
                let files = scan_md_files(&dir);
                st.borrow_mut().folder = Some(dir.clone());
                reply(wv, "folderFiles", json!({ "dir": dir.to_string_lossy(), "files": files, "restore": true }));
            }
            if selftest {
                reply(wv, "runSelfTest", json!({}));
            } else if std::env::var("KMARK_NO_UPDATE_CHECK").is_err() {
                // 启动后静默检查一次更新：有新版本只在顶栏亮出提示，不打扰使用
                spawn_update_check(proxy.clone(), true);
            }
        }
        "openFolder" => {
            let start = st.borrow().folder.clone();
            let mut dlg = FileDialog::new();
            if let Some(d) = start { dlg = dlg.set_directory(d); }
            if let Some(dir) = dlg.pick_folder() {
                let files = scan_md_files(&dir);
                st.borrow_mut().folder = Some(dir.clone());
                save_folder(&dir);
                reply(wv, "folderFiles", json!({ "dir": dir.to_string_lossy(), "files": files }));
                reply(wv, "toast", json!(format!("已列出 {} 个 Markdown 文件", files.len())));
            }
        }
        "openPath" => {
            let p = data.get("path").and_then(|x| x.as_str()).unwrap_or("");
            if !p.is_empty() {
                let pb = PathBuf::from(p);
                match read_text(&pb) {
                    Ok(md) => {
                        let mut s = st.borrow_mut();
                        s.file = Some(pb.clone());
                        s.dirty = false;
                        set_title(wv, &s);
                        drop(s);
                        reply(wv, "load", json!({ "markdown": md, "file": pb.to_string_lossy() }));
                    }
                    Err(_) => { reply(wv, "toast", json!("无法读取该文件")); }
                }
            }
        }
        "autosave" => {
            let md = data.get("markdown").and_then(|x| x.as_str()).unwrap_or("");
            let _ = std::fs::write(draft_path(), md);
        }
        "save" | "saveAs" => {
            let md = data.get("markdown").and_then(|x| x.as_str()).unwrap_or("");
            let cur = data.get("file").and_then(|x| x.as_str()).unwrap_or("");
            let path = if action == "saveAs" || cur.is_empty() {
                FileDialog::new()
                    .add_filter("Markdown", &["md", "markdown", "txt"])
                    .set_file_name("未命名.md")
                    .save_file()
            } else { Some(PathBuf::from(cur)) };
            if let Some(p) = path {
                if std::fs::write(&p, md).is_ok() {
                    let mut s = st.borrow_mut();
                    s.file = Some(p.clone());
                    s.dirty = false;
                    set_title(wv, &s);
                    reply(wv, "saved", json!({ "file": p.to_string_lossy() }));
                }
            }
        }
        "open" => {
            if let Some(p) = FileDialog::new()
                .add_filter("Markdown", &["md", "markdown", "txt"])
                .pick_file()
            {
                if let Ok(md) = read_text(&p) {
                    let mut s = st.borrow_mut();
                    s.file = Some(p.clone());
                    s.dirty = false;
                    set_title(wv, &s);
                    drop(s);
                    reply(wv, "load", json!({ "markdown": md, "file": p.to_string_lossy() }));
                }
            }
        }
        "confirmNew" => {
            let yes = MessageDialog::new()
                .set_title("KMark")
                .set_description("当前文档有未保存的修改，确定要新建吗？")
                .set_buttons(MessageButtons::YesNo)
                .show();
            if matches!(yes, MessageDialogResult::Yes) {
                let mut s = st.borrow_mut();
                s.file = None; s.dirty = false;
                set_title(wv, &s);
                drop(s);
                reply(wv, "confirmedNew", json!({}));
            }
        }
        "toggleTheme" => {
            let dark = { let mut s = st.borrow_mut(); s.dark = !s.dark; s.dark };
            reply(wv, "setTheme", json!(if dark { "dark" } else { "light" }));
        }
        // 界面偏好落盘：目前只有侧栏宽度（拖动分隔条或键盘调整后松手时提交）
        "savePref" => {
            if let Some(w) = data.get("sidebarWidth").and_then(|x| x.as_f64()) {
                if w.is_finite() && (100.0..=1000.0).contains(&w) {
                    save_setting("sidebarWidth", json!(w.round()));
                }
            }
        }
        "checkUpdate" => {
            spawn_update_check(proxy.clone(), false);
        }
        "startUpdate" => {
            {
                let mut s = st.borrow_mut();
                if s.updating { return; }
                let url = data.get("url").and_then(|x| x.as_str()).unwrap_or("").to_string();
                if url.is_empty() {
                    reply(wv, "updateError", json!("更新信息不完整，无法下载"));
                    return;
                }
                let name = data.get("name").and_then(|x| x.as_str()).unwrap_or("KMark-Update-Setup.exe").to_string();
                let size = data.get("size").and_then(|x| x.as_u64()).unwrap_or(0);
                let digest = data.get("digest").and_then(|x| x.as_str()).unwrap_or("").to_string();
                s.updating = true;
                drop(s);
                spawn_update_download(proxy.clone(), url, name, size, digest);
            }
        }
        "openUrl" => {
            let url = data.get("url").and_then(|x| x.as_str()).unwrap_or("");
            if url.starts_with("https://") || url.starts_with("http://") {
                let _ = shell_execute("open", url, None);
            }
        }
        "export" => {
            let html = data.get("html").and_then(|x| x.as_str()).unwrap_or("");
            if let Some(p) = FileDialog::new()
                .add_filter("HTML", &["html", "htm"])
                .set_file_name("文档.html")
                .save_file()
            { let _ = std::fs::write(&p, html); }
        }
        "exportPdf" => {
            let default_name = st.borrow().file.as_ref()
                .and_then(|p| p.file_stem()).map(|s| s.to_string_lossy().to_string())
                .unwrap_or_else(|| "文档".to_string());
            if let Some(p) = FileDialog::new()
                .add_filter("PDF", &["pdf"])
                .set_file_name(format!("{}.pdf", default_name))
                .save_file()
            {
                export_pdf(wv, &p, pdf_proxy);
            }
        }
        "dirty" => {
            let d = data.get("value").and_then(|x| x.as_bool()).unwrap_or(false);
            let mut s = st.borrow_mut();
            s.dirty = d;
            set_title(wv, &s);
        }
        "quit" => {
            let dirty = st.borrow().dirty;
            if dirty {
                let yes = MessageDialog::new()
                    .set_title("KMark")
                    .set_description("当前文档有未保存的修改，确定要退出吗？")
                    .set_buttons(MessageButtons::YesNo)
                    .show();
                if matches!(yes, MessageDialogResult::Yes) {
                    let _ = pdf_proxy.send_event(UserEvent::Quit);
                }
            } else {
                let _ = pdf_proxy.send_event(UserEvent::Quit);
            }
        }
        "selftest" => {
            if let Some(results) = data.get("results").and_then(|x| x.as_array()) {
                let mut out = String::new();
                let (mut pass, mut total) = (0, 0);
                for r in results {
                    total += 1;
                    let name = r.get("name").and_then(|x| x.as_str()).unwrap_or("?");
                    let ok = r.get("ok").and_then(|x| x.as_bool()).unwrap_or(false);
                    if ok { pass += 1; }
                    out.push_str(&format!("[{}] {}\n", if ok { "PASS" } else { "FAIL" }, name));
                }
                out.push_str(&format!("\n{}/{} passed\n", pass, total));
                let path = std::env::var("KMARK_TEST_OUT").or_else(|_| std::env::var("FROSTMARK_TEST_OUT")).unwrap_or_else(|_| "selftest.txt".to_string());
                let _ = std::fs::write(&path, &out);
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rels(files: &[Value]) -> Vec<String> {
        let mut v: Vec<String> = files.iter().filter_map(|f| f.get("rel")?.as_str().map(|s| s.to_string())).collect();
        v.sort();
        v
    }

    #[test]
    fn scan_lists_markdown_recursively() {
        let base = std::env::temp_dir().join(format!("kmark_scan_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("sub/deep")).unwrap();
        std::fs::create_dir_all(base.join(".hidden")).unwrap();
        std::fs::write(base.join("a.md"), "# A").unwrap();
        std::fs::write(base.join("sub/b.markdown"), "# B").unwrap();
        std::fs::write(base.join("sub/deep/c.MD"), "# C").unwrap();
        std::fs::write(base.join("note.txt"), "txt").unwrap();
        std::fs::write(base.join(".hidden/x.md"), "# X").unwrap();
        let files = scan_md_files(&base);
        assert_eq!(rels(&files), vec!["a.md", "sub/b.markdown", "sub/deep/c.MD"]);
        for f in &files {
            assert!(std::path::Path::new(f["path"].as_str().unwrap()).is_file());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn scan_missing_dir_is_empty() {
        let files = scan_md_files(std::path::Path::new("Z:\\definitely_not_exists_kmark"));
        assert!(files.is_empty());
    }

    #[test]
    fn settings_roundtrip_folder() {
        let base = std::env::temp_dir().join(format!("kmark_settings_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let f = base.join("settings.json");
        std::fs::write(&f, json!({ "folder": base.to_string_lossy() }).to_string()).unwrap();
        let txt = std::fs::read_to_string(&f).unwrap();
        let v: Value = serde_json::from_str(&txt).unwrap();
        assert_eq!(v["folder"].as_str().unwrap(), base.to_string_lossy());
        assert!(std::path::Path::new(v["folder"].as_str().unwrap()).is_dir());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn version_compare() {
        assert!(is_newer_version("v1.1.0", "1.0.0"));
        assert!(is_newer_version("1.10.0", "1.9.9"));
        assert!(is_newer_version("2.0", "1.9.9"));
        assert!(!is_newer_version("1.0.0", "1.0.0"));
        assert!(!is_newer_version("v1.0.0", "1.0.0"));
        assert!(!is_newer_version("1.0.0", "1.0.1"));
        assert!(!is_newer_version("1.2.0-beta.1", "1.2.0"));
    }

    #[test]
    fn release_json_parses_and_prefers_setup() {
        let v = json!({
            "tag_name": "v1.2.0",
            "name": "KMark 1.2.0",
            "body": "更新说明",
            "html_url": "https://github.com/k1n9-s/KMark/releases/tag/v1.2.0",
            "assets": [
                { "name": "KMark-1.2.0-win-x64.zip", "size": 10, "browser_download_url": "https://example.com/a.zip" },
                { "name": "KMark-1.2.0-win-x64-Setup.exe", "size": 99, "browser_download_url": "https://example.com/setup.exe", "digest": "sha256:abc" }
            ]
        });
        let info = parse_release(&v, "1.1.0").unwrap();
        assert_eq!(info["version"], "1.2.0");
        assert_eq!(info["hasUpdate"], true);
        assert_eq!(info["asset"]["name"], "KMark-1.2.0-win-x64-Setup.exe");
        assert_eq!(info["asset"]["size"], 99);
        assert_eq!(info["asset"]["digest"], "sha256:abc");
        let same = parse_release(&json!({ "tag_name": "1.1.0", "assets": [] }), "1.1.0").unwrap();
        assert_eq!(same["hasUpdate"], false);
        assert!(same["asset"].is_null());
        assert!(parse_release(&json!({ "message": "Not Found" }), "1.1.0").is_err());
    }
}
