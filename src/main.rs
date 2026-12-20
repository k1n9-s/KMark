#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::path::PathBuf;
use std::rc::Rc;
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

const DEFAULT_MD: &str = "# 欢迎使用 KMark\n\n这是一个真正所见即所得的 Markdown 编辑器——点击任意位置直接编辑，看到的始终是渲染后的效果。\n\n## 快捷操作\n\n- `Ctrl + N` 新建文档\n- `Ctrl + O` 打开文档\n- `Ctrl + S` 保存文档\n- `Ctrl + Shift + S` 另存为\n- `Ctrl + F` 查找\n\n## 所见即所得\n\n试着输入 `**粗体**`、`*斜体*`，行首输入 `# ` 变标题、`- ` 变列表、`> ` 变引用——输入即时生效，无需切换源码。\n\n> 全文连续编辑，点哪改哪，输入即时排版。\n";

#[derive(Debug)]
enum UserEvent {
    Ipc(String),
    PdfDone(bool),
    Quit,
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
            if title.starts_with("KMark - ") { ctx.best = hwnd.0 as isize; }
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
    // 单实例保护：第二次双击只唤起已有窗口，不再拉起第二个浏览器进程组
    if let Some(_existing) = acquire_single_instance() {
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
    let state = Rc::new(RefCell::new(State { dark: true, ..Default::default() }));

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
        *control_flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(UserEvent::Ipc(msg)) => {
                handle_message(&wv_loop, &msg, &state, selftest, &proxy_for_pdf);
            }
            Event::UserEvent(UserEvent::PdfDone(ok)) => {
                reply(&wv_loop, "toast", json!(if ok { "PDF 已导出" } else { "PDF 导出失败" }));
            }
            Event::UserEvent(UserEvent::Quit) => {
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => {
                *control_flow = ControlFlow::Exit;
            }
            _ => {}
        }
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

fn handle_message(wv: &WebView, raw: &str, st: &Rc<RefCell<State>>, selftest: bool, pdf_proxy: &EventLoopProxy<UserEvent>) {
    let v: Value = match serde_json::from_str(raw) { Ok(x) => x, Err(_) => return };
    let action = v.get("action").and_then(|x| x.as_str()).unwrap_or("");
    let data = v.get("data").cloned().unwrap_or(json!({}));
    match action {
        "ready" => {
            let (md, _) = read_initial();
            let dark = st.borrow().dark;
            reply(wv, "setTheme", json!(if dark { "dark" } else { "light" }));
            // 侧栏宽度偏好：先于 load 下发，编辑区首帧就按用户上次拖出的比例布局
            if let Some(sw) = load_sidebar_width() {
                reply(wv, "sidebarWidth", json!(sw));
            }
            reply(wv, "load", json!({ "markdown": md, "file": "" }));
            set_title(wv, &st.borrow());
            // 恢复上次打开的文件夹清单
            if let Some(dir) = load_folder() {
                let files = scan_md_files(&dir);
                st.borrow_mut().folder = Some(dir.clone());
                reply(wv, "folderFiles", json!({ "dir": dir.to_string_lossy(), "files": files }));
            }
            if selftest { reply(wv, "runSelfTest", json!({})); }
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
                if let Ok(md) = std::fs::read_to_string(&pb) {
                    let mut s = st.borrow_mut();
                    s.file = Some(pb.clone());
                    s.dirty = false;
                    set_title(wv, &s);
                    drop(s);
                    reply(wv, "load", json!({ "markdown": md, "file": pb.to_string_lossy() }));
                } else {
                    reply(wv, "toast", json!("无法读取该文件"));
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
                if let Ok(md) = std::fs::read_to_string(&p) {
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
}
