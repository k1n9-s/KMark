#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use rfd::{FileDialog, MessageButtons, MessageDialog, MessageDialogResult};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::rc::Rc;
use std::time::{Duration, Instant};
use tao::{
    dpi::{LogicalSize, PhysicalPosition},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopProxy, EventLoopWindowTarget},
    platform::windows::WindowBuilderExtWindows,
    window::{Window, WindowBuilder, WindowId},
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
    /// 图片预览窗口发来的消息（vid 区分是哪一个预览窗口）
    ViewerIpc { vid: u64, msg: String },
    PdfDone(bool),
    Quit,
    /// 更新检查完成：Ok(版本信息) / Err({ error, silent })
    UpdateChecked(Result<Value, Value>),
    UpdateProgress { received: u64, total: u64 },
    UpdateDownloaded(Result<PathBuf, String>),
    /// 从系统拖入编辑窗口的文件路径（图片和附件共用入口）
    DroppedFiles(Vec<PathBuf>),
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

/* ============================================================
 * 图片加载：页面运行在 about:blank 源下，Markdown 里的相对路径与 file://
 * 都不能由 WebView 直接加载。这里把本地图片读成 data URL 交给页面渲染，
 * 远程图片则先用 WebView 直连，失败时再由系统 curl 兜底取回。
 * ============================================================ */

/// 单张图片允许的最大字节数（避免超大文件拖慢 IPC）
const IMAGE_MAX_BYTES: u64 = 24 * 1024 * 1024;

fn percent_decode_path(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hi = (b[i + 1] as char).to_digit(16);
            let lo = (b[i + 2] as char).to_digit(16);
            if let (Some(h), Some(l)) = (hi, lo) {
                out.push(((h << 4) | l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// file:///C:/a.png → C:/a.png；file://server/share/a.png → //server/share/a.png
fn file_url_to_path(s: &str) -> Option<String> {
    let rest = s.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    let decoded = percent_decode_path(rest);
    let bytes = decoded.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[2] == b':' {
        return Some(decoded[1..].to_string());
    }
    if bytes.first() == Some(&b'/') {
        return Some(decoded);
    }
    Some(format!("//{}", decoded))
}

fn is_remote_or_data_src(src: &str) -> bool {
    let l = src.trim().to_ascii_lowercase();
    l.starts_with("http://") || l.starts_with("https://") || l.starts_with("data:") || l.starts_with("blob:")
}

/// 解析文档中的本地文件路径（图片与附件共用）：绝对路径、相对文档目录、file:// 与 %20 编码
fn resolve_image_path(src: &str, doc_file: Option<&Path>) -> Result<PathBuf, String> {
    let raw = src.trim();
    if raw.is_empty() { return Err("图片地址为空".to_string()); }
    if is_remote_or_data_src(raw) { return Err("该地址由页面直接加载".to_string()); }
    let decoded = if raw.to_ascii_lowercase().starts_with("file://") {
        file_url_to_path(raw).ok_or_else(|| "无效的 file 地址".to_string())?
    } else {
        percent_decode_path(raw)
    };
    let decoded = decoded.trim();
    let p = PathBuf::from(decoded);
    if p.is_absolute() { return Ok(p); }
    // 以单个 / 或 \ 开头：相对当前文档所在盘符的根目录
    if decoded.starts_with('/') || decoded.starts_with('\\') {
        if let Some(doc) = doc_file {
            if let Some(std::path::Component::Prefix(pref)) = doc.components().next() {
                let mut root = PathBuf::from(pref.as_os_str());
                root.push("\\"); // 盘符根目录（C: → C:\）
                root.push(decoded.trim_start_matches(|c| c == '/' || c == '\\'));
                return Ok(root);
            }
        }
    }
    let base = match doc_file.and_then(|d| d.parent()) {
        Some(d) if !d.as_os_str().is_empty() => d.to_path_buf(),
        _ => std::env::current_dir().map_err(|e| format!("无法确定文档所在目录：{}", e))?,
    };
    Ok(base.join(decoded))
}

fn image_mime_by_ext(ext: &str) -> Option<&'static str> {
    match ext.trim_start_matches('.').to_ascii_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        "svg" => Some("image/svg+xml"),
        "avif" => Some("image/avif"),
        _ => None,
    }
}

fn sniff_image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) { return Some("image/png"); }
    if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) { return Some("image/jpeg"); }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") { return Some("image/gif"); }
    if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" { return Some("image/webp"); }
    if bytes.starts_with(b"BM") { return Some("image/bmp"); }
    if bytes.starts_with(&[0x00, 0x00, 0x01, 0x00]) { return Some("image/x-icon"); }
    if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" && (&bytes[8..12] == b"avif" || &bytes[8..12] == b"avis") {
        return Some("image/avif");
    }
    let head = &bytes[..bytes.len().min(4096)];
    let text = String::from_utf8_lossy(head);
    let t = text.trim_start_matches('\u{feff}').trim_start();
    let lower: String = t.chars().take(16).collect::<String>().to_ascii_lowercase();
    if lower.starts_with("<svg") || (lower.starts_with("<?xml") && text.contains("<svg")) {
        return Some("image/svg+xml");
    }
    None
}

fn detect_image_mime(path: &Path, bytes: &[u8]) -> Option<&'static str> {
    sniff_image_mime(bytes).or_else(|| path.extension().and_then(|e| e.to_str()).and_then(image_mime_by_ext))
}

/// 标准 Base64 编码（不引入额外依赖）
fn base64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(T[((n >> 18) & 63) as usize] as char);
        out.push(T[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { T[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[(n & 63) as usize] as char } else { '=' });
    }
    out
}

/// 展示用路径：统一成正斜杠并折叠重复分隔符（保留 UNC 的 // 前缀），避免提示里出现 C://Users// 这类写法
fn display_path(p: &Path) -> String {
    let s = p.to_string_lossy().replace('\\', "/");
    let unc = s.starts_with("//");
    let mut out = String::with_capacity(s.len());
    let mut prev_slash = false;
    for (i, ch) in s.chars().enumerate() {
        if ch == '/' {
            if prev_slash && !(unc && i == 1) { continue; }
            prev_slash = true;
        } else {
            prev_slash = false;
        }
        out.push(ch);
    }
    out
}

/// 读取图片文件 → (MIME, 字节, 规范化的绝对路径)
fn read_image_file(path: &Path) -> Result<(String, Vec<u8>, PathBuf), String> {
    let shown = display_path(path);
    let meta = std::fs::metadata(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => format!("找不到图片文件（{}）", shown),
        std::io::ErrorKind::PermissionDenied => format!("没有读取权限（{}）", shown),
        _ => format!("无法访问 {}：{}", shown, e),
    })?;
    if !meta.is_file() { return Err(format!("不是图片文件（{}）", shown)); }
    if meta.len() > IMAGE_MAX_BYTES {
        return Err(format!("图片过大（{:.1} MB，上限 {} MB）", meta.len() as f64 / 1048576.0, IMAGE_MAX_BYTES / 1048576));
    }
    let bytes = std::fs::read(path).map_err(|e| format!("读取图片失败：{}", e))?;
    if bytes.is_empty() { return Err("图片文件为空".to_string()); }
    let mime = detect_image_mime(path, &bytes).ok_or_else(|| "不支持的图片格式".to_string())?;
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    Ok((mime.to_string(), bytes, abs))
}

fn read_local_image(src: &str, doc_file: Option<&str>) -> Result<(PathBuf, String, Vec<u8>), String> {
    let doc = doc_file.map(|s| s.trim()).filter(|s| !s.is_empty()).map(PathBuf::from);
    let path = resolve_attachment_path(src, doc.as_deref())?;
    let (mime, bytes, abs) = read_image_file(&path)?;
    Ok((abs, mime, bytes))
}

fn url_ext_mime(url: &str) -> Option<&'static str> {
    let clean = url.split(['?', '#']).next().unwrap_or(url);
    let name = clean.rsplit('/').next().unwrap_or(clean);
    let ext = name.rsplit_once('.')?.1;
    image_mime_by_ext(ext)
}

/// 远程图片兜底下载：用系统 curl 取回字节并编码为 data URL（返回 data URL 与字节数）
fn fetch_remote_image(url: &str) -> Result<(String, u64), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("不支持的图片地址".to_string());
    }
    let out = Command::new("curl.exe")
        .args(["-sS", "-L", "--fail", "--connect-timeout", "12", "--max-time", "45",
            "--max-filesize", "25165824",
            "-A", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) KMark"])
        .arg("--")
        .arg(url)
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|e| format!("无法调用系统 curl：{}", e))?;
    if !out.status.success() {
        let code = out.status.code().unwrap_or(-1);
        return Err(format!("无法下载网络图片（错误 {}）", code));
    }
    let bytes = out.stdout;
    if bytes.is_empty() { return Err("网络图片内容为空".to_string()); }
    if bytes.len() as u64 > IMAGE_MAX_BYTES { return Err("网络图片过大".to_string()); }
    let mime = sniff_image_mime(&bytes).or_else(|| url_ext_mime(url)).ok_or_else(|| "无法识别网络图片格式".to_string())?;
    let len = bytes.len() as u64;
    Ok((format!("data:{};base64,{}", mime, base64_encode(&bytes)), len))
}

/// 生成的 Markdown 图片地址编码：空格、括号等符号转成 %XX，保证各种解析器都能识别
fn encode_md_path(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            '%' => out.push_str("%25"),
            ' ' => out.push_str("%20"),
            '(' => out.push_str("%28"),
            ')' => out.push_str("%29"),
            '#' => out.push_str("%23"),
            '?' => out.push_str("%3F"),
            '[' => out.push_str("%5B"),
            ']' => out.push_str("%5D"),
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            '"' => out.push_str("%22"),
            _ => out.push(ch),
        }
    }
    out
}

/// 插入图片时写入 Markdown 的地址：位于当前文档目录下用相对路径，否则用绝对路径
fn image_md_src(image: &Path, doc_file: Option<&Path>) -> String {
    let abs_img = std::fs::canonicalize(image).unwrap_or_else(|_| image.to_path_buf());
    let plain = |p: &Path| -> String {
        let s = p.to_string_lossy().replace('\\', "/");
        if let Some(rest) = s.strip_prefix("//?/UNC/") {
            format!("//{}", rest)
        } else if let Some(rest) = s.strip_prefix("//?/") {
            rest.to_string()
        } else {
            s
        }
    };
    let rel = doc_file
        .and_then(|d| d.parent())
        .filter(|d| !d.as_os_str().is_empty())
        .and_then(|dir| std::fs::canonicalize(dir).ok())
        .and_then(|dir| abs_img.strip_prefix(&dir).ok().map(|r| r.to_path_buf()));
    encode_md_path(&plain(&rel.unwrap_or_else(|| abs_img.clone())))
}

/* ============================================================
 * 附件：任意文件随文档存放在同目录 attachments/，正文以相对路径挂载
 * ============================================================ */
const ATTACH_MAX_BYTES: u64 = 100 * 1024 * 1024;         // 单个附件上限 100 MB
const ATTACH_EMBED_MAX_BYTES: u64 = 20 * 1024 * 1024;    // 导出 HTML 时内嵌附件上限 20 MB

fn safe_attachment_name(name: &str) -> String {
    let cleaned: String = name.chars().map(|ch| {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') { '_' }
        else { ch }
    }).collect();
    let cleaned = cleaned.trim().trim_matches('.');
    if cleaned.is_empty() { "附件".to_string() } else { cleaned.chars().take(120).collect() }
}

fn is_image_ext(path: &Path) -> bool {
    matches!(path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "svg" | "ico" | "avif")
}

fn mime_of_attachment(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "pdf" => "application/pdf",
        "txt" | "md" | "markdown" | "csv" | "json" | "log" => "text/plain; charset=utf-8",
        "html" | "htm" => "text/html; charset=utf-8",
        "xml" => "application/xml",
        "zip" => "application/zip",
        "rar" => "application/vnd.rar",
        "7z" => "application/x-7z-compressed",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif",
        "webp" => "image/webp", "bmp" => "image/bmp", "svg" => "image/svg+xml",
        "mp3" => "audio/mpeg", "wav" => "audio/wav", "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

/// 未保存文档的附件暂存区（%APPDATA%\KMark\pending\attachments）：
/// 文档还没落盘时先把附件放在这里，保存时再搬进文档同目录的 attachments/
fn pending_root_dir() -> PathBuf { app_dir().join("pending") }
fn pending_attachments_dir() -> PathBuf { pending_root_dir().join("attachments") }

/// 保存成功后清空暂存区（引用的附件已复制进文档目录，残留的只是删除卡片后的孤立文件）
fn clear_pending_attachments() {
    let _ = std::fs::remove_dir_all(pending_root_dir());
}

/// 两个文件是否内容一致（先比大小；8 MB 以内再逐字节比，避免大文件重复读取）
fn same_file_content(a: &Path, b: &Path, len: u64) -> bool {
    let same_len = std::fs::metadata(a).map(|m| m.len() == len).unwrap_or(false);
    same_len && (len > 8 * 1024 * 1024 || std::fs::read(a).ok() == std::fs::read(b).ok())
}

/// 把文件复制进指定的附件目录，返回 (Markdown 相对地址, 文件名, 字节数)
/// 已在目标目录里的文件直接引用；同名且内容相同则复用，不同则自动编号 "(2)" 避免覆盖
fn stage_into_dir(src: &Path, att_dir: &Path) -> Result<(String, String, u64), String> {
    let meta = std::fs::metadata(src).map_err(|e| format!("无法读取附件：{}", e))?;
    if !meta.is_file() { return Err("只能挂载文件".to_string()); }
    if meta.len() > ATTACH_MAX_BYTES {
        return Err(format!("附件过大（{:.1} MB，上限 100 MB）", meta.len() as f64 / 1048576.0));
    }
    let name = safe_attachment_name(&src.file_name()
        .map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "附件".to_string()));
    let src_abs = std::fs::canonicalize(src).unwrap_or_else(|_| src.to_path_buf());
    let att_abs = std::fs::canonicalize(att_dir).unwrap_or_else(|_| att_dir.to_path_buf());
    // 文件已在附件目录内：直接引用，不重复复制
    if src_abs.parent() == Some(att_abs.as_path()) {
        return Ok((format!("attachments/{}", encode_md_path(&name)), name, meta.len()));
    }
    std::fs::create_dir_all(att_dir).map_err(|e| format!("无法创建附件目录：{}", e))?;
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{}", e)),
        _ => (name.clone(), String::new()),
    };
    let mut target = att_dir.join(&name);
    for n in 2..1000 {
        if !target.exists() { break; }
        // 同名且内容一致则复用，避免反复插入产生重复副本
        if same_file_content(&target, &src_abs, meta.len()) {
            return Ok((format!("attachments/{}", encode_md_path(&name)), name, meta.len()));
        }
        target = att_dir.join(format!("{} ({}){}", stem, n, ext));
    }
    std::fs::copy(&src_abs, &target).map_err(|e| format!("复制附件失败：{}", e))?;
    let final_name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(name);
    Ok((format!("attachments/{}", encode_md_path(&final_name)), final_name, meta.len()))
}

/// 把文件放进文档同目录的 attachments/，返回 (Markdown 相对地址, 文件名, 字节数)；
/// 文档尚未保存（doc 为 None）时放进会话暂存区，保存文档时再搬运
fn stage_attachment(src: &Path, doc: Option<&Path>) -> Result<(String, String, u64), String> {
    match doc {
        Some(d) => {
            let dir = d.parent().filter(|p| !p.as_os_str().is_empty())
                .ok_or_else(|| "无法确定文档所在目录".to_string())?;
            stage_into_dir(src, &dir.join("attachments"))
        }
        None => stage_into_dir(src, &pending_attachments_dir()),
    }
}

/// 解析附件（及文档内图片）路径：已保存文档按文档目录解析；
/// 未保存文档的 attachments/xxx 指向会话暂存区
fn resolve_attachment_path(src: &str, doc: Option<&Path>) -> Result<PathBuf, String> {
    if let Some(d) = doc { return resolve_image_path(src, Some(d)); }
    let raw = src.trim();
    if raw.is_empty() { return Err("图片地址为空".to_string()); }
    if is_remote_or_data_src(raw) || raw.to_ascii_lowercase().starts_with("file://") {
        return resolve_image_path(src, None);
    }
    let decoded = percent_decode_path(raw);
    let normalized = decoded.replace('\\', "/");
    if let Some(rest) = normalized.strip_prefix("attachments/") {
        if !rest.is_empty() && !rest.contains('/') && !rest.contains("..") {
            return Ok(pending_attachments_dir().join(rest));
        }
    }
    resolve_image_path(src, None)
}

/// 保存文档时，把会话暂存区里的附件复制到文档同目录的 attachments/，并返回更新后的 Markdown：
/// 目标目录已有同名但内容不同的文件时改用 "名称 (2).ext"，同时改写正文里的引用（回传 renames 给前端同步卡片）
fn materialize_pending_attachments(md: &str, doc: &Path) -> Result<(String, Vec<(String, String)>), String> {
    let dir = doc.parent().filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "无法确定文档所在目录".to_string())?;
    materialize_pending_into(md, &dir.join("attachments"), &pending_attachments_dir())
}

fn materialize_pending_into(md: &str, att_dir: &Path, pending: &Path) -> Result<(String, Vec<(String, String)>), String> {
    // 找出正文里所有指向 attachments/xxx 的引用（附件卡片与图片）
    const NEEDLE: &str = "](attachments/";
    let mut refs: Vec<String> = Vec::new();
    let mut from = 0usize;
    while let Some(i) = md[from..].find(NEEDLE) {
        let start = from + i + NEEDLE.len();
        match md[start..].find(|c: char| matches!(c, ')' | '"' | '\'' | ' ' | '\n' | '\r')) {
            Some(rel) => {
                let enc = &md[start..start + rel];
                if !enc.is_empty() { refs.push(enc.to_string()); }
                from = start + rel;
            }
            None => break,
        }
    }
    refs.sort(); refs.dedup();
    let mut out = md.to_string();
    let mut renames: Vec<(String, String)> = Vec::new();
    for enc in refs {
        let name = percent_decode_path(&enc);
        // 只处理暂存区顶层文件（attachments/ 下的单个文件名），跳过嵌套路径与越界写法
        if name.is_empty() || name.contains('/') || name.contains('\\') || name.contains("..") { continue; }
        let src = pending.join(&name);
        if !src.is_file() { continue; }
        let len = std::fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        std::fs::create_dir_all(att_dir).map_err(|e| format!("无法创建附件目录：{}", e))?;
        let (stem, ext) = match name.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() => (s.to_string(), format!(".{}", e)),
            _ => (name.clone(), String::new()),
        };
        let mut final_name = name.clone();
        let mut target = att_dir.join(&final_name);
        let mut need_copy = true;
        for n in 2..1000 {
            if !target.exists() { need_copy = true; break; }
            if same_file_content(&target, &src, len) { need_copy = false; break; }
            final_name = format!("{} ({}){}", stem, n, ext);
            target = att_dir.join(&final_name);
        }
        if need_copy {
            std::fs::copy(&src, &target).map_err(|e| format!("复制附件失败（{}）：{}", name, e))?;
        }
        if final_name != name {
            let old_src = format!("attachments/{}", enc);
            let new_src = format!("attachments/{}", encode_md_path(&final_name));
            out = out.replace(&format!("]({} \"", old_src), &format!("]({} \"", new_src))
                     .replace(&format!("]({})", old_src), &format!("]({})", new_src));
            renames.push((old_src, new_src));
        }
    }
    Ok((out, renames))
}

/// 导出 HTML 时把附件链接换成内嵌 data URL，使单个 HTML 文件也能离线打开/下载附件
fn embed_attachments_in_html(html: &str, doc: Option<&Path>) -> String {
    let mut out = html.to_string();
    let needle = "data-attach-src=\"";
    let mut srcs: Vec<String> = Vec::new();
    let mut pos = 0;
    while let Some(i) = out[pos..].find(needle) {
        let start = pos + i + needle.len();
        if let Some(rel) = out[start..].find('"') {
            srcs.push(out[start..start + rel].to_string());
            pos = start + rel + 1;
        } else { break; }
    }
    srcs.sort(); srcs.dedup();
    for src in srcs {
        let path = match resolve_attachment_path(&src, doc) { Ok(p) => p, Err(_) => continue };
        if !std::fs::metadata(&path).map(|m| m.is_file() && m.len() <= ATTACH_EMBED_MAX_BYTES).unwrap_or(false) { continue; }
        let bytes = match std::fs::read(&path) { Ok(b) => b, Err(_) => continue };
        let data_url = format!("data:{};base64,{}", mime_of_attachment(&path), base64_encode(&bytes));
        out = out.replace(&format!("href=\"{}\"", src), &format!("href=\"{}\"", data_url));
    }
    out
}

/* ============================================================
 * 系统剪贴板：附件的复制 / 剪切 / 粘贴
 * 复制附件时把 attachments/ 里的真实文件以 CF_HDROP 放进剪贴板，同时附上卡片的
 * Markdown 文本：既能粘回 KMark（跨文档时自动把附件带进新文档的 attachments/），
 * 也能直接粘到资源管理器、聊天窗口等接受文件的地方。
 * ============================================================ */
const CF_UNICODETEXT: u32 = 13;
const CF_HDROP: u32 = 15;

fn wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

/// 写系统剪贴板：files 以 CF_HDROP 放入（可在资源管理器粘贴为文件），text 以 CF_UNICODETEXT 放入
fn clipboard_write(files: &[PathBuf], text: &str) -> Result<(), String> {
    use windows::Win32::Foundation::{GlobalFree, HANDLE, POINT};
    use windows::Win32::System::DataExchange::{CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData};
    use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE, GMEM_ZEROINIT};
    use windows::Win32::UI::Shell::DROPFILES;
    let err = |what: &str, e: windows::core::Error| format!("{}：{}", what, e);
    unsafe {
        OpenClipboard(None).map_err(|e| err("无法打开剪贴板", e))?;
        let result = (|| -> Result<(), String> {
            EmptyClipboard().map_err(|e| err("无法清空剪贴板", e))?;
            if !files.is_empty() {
                // DROPFILES 结构 + 以双 NUL 结尾的 UTF-16 路径列表
                // 资源管理器只认反斜杠路径：统一成 Windows 原生分隔符
                let mut list: Vec<u16> = Vec::new();
                for p in files {
                    let native = p.to_string_lossy().replace('/', "\\");
                    list.extend(native.encode_utf16());
                    list.push(0);
                }
                list.push(0);
                let header = std::mem::size_of::<DROPFILES>();
                let h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, header + list.len() * 2)
                    .map_err(|e| err("剪贴板内存分配失败", e))?;
                let base = GlobalLock(h) as *mut u8;
                if base.is_null() { let _ = GlobalFree(h); return Err("剪贴板内存锁定失败".to_string()); }
                let df = DROPFILES { pFiles: header as u32, pt: POINT { x: 0, y: 0 }, fNC: BOOL(0), fWide: BOOL(1) };
                std::ptr::write_unaligned(base as *mut DROPFILES, df);
                std::ptr::copy_nonoverlapping(list.as_ptr() as *const u8, base.add(header), list.len() * 2);
                let _ = GlobalUnlock(h);
                if SetClipboardData(CF_HDROP, HANDLE(h.0)).is_err() {
                    // 写入失败时内存所有权仍归本进程
                    let _ = GlobalFree(h);
                    return Err("写入剪贴板文件列表失败".to_string());
                }
            }
            if !text.is_empty() {
                let wide = wide_null(text);
                let h = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, wide.len() * 2)
                    .map_err(|e| err("剪贴板内存分配失败", e))?;
                let base = GlobalLock(h) as *mut u8;
                if base.is_null() { let _ = GlobalFree(h); return Err("剪贴板内存锁定失败".to_string()); }
                std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, base, wide.len() * 2);
                let _ = GlobalUnlock(h);
                if SetClipboardData(CF_UNICODETEXT, HANDLE(h.0)).is_err() {
                    let _ = GlobalFree(h);
                    return Err("写入剪贴板文本失败".to_string());
                }
            }
            Ok(())
        })();
        let _ = CloseClipboard();
        result
    }
}

/// 读剪贴板里的文件路径（CF_HDROP）：资源管理器复制的文件，或本程序复制的附件
fn clipboard_paths() -> Vec<PathBuf> {
    use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};
    let mut out = Vec::new();
    unsafe {
        if OpenClipboard(None).is_err() { return out; }
        if let Ok(h) = GetClipboardData(CF_HDROP) {
            let drop = HDROP(h.0);
            let count = DragQueryFileW(drop, 0xFFFF_FFFF, None);
            for i in 0..count {
                let len = DragQueryFileW(drop, i, None) as usize;
                if len == 0 { continue; }
                let mut buf = vec![0u16; len + 1];
                let got = DragQueryFileW(drop, i, Some(&mut buf)) as usize;
                if got > 0 { out.push(PathBuf::from(String::from_utf16_lossy(&buf[..got]))); }
            }
        }
        let _ = CloseClipboard();
    }
    out
}

/// 读剪贴板里的纯文本（CF_UNICODETEXT）
fn clipboard_text() -> Option<String> {
    use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
    use windows::Win32::Foundation::HGLOBAL;
    use windows::Win32::System::Memory::{GlobalLock, GlobalUnlock};
    unsafe {
        if OpenClipboard(None).is_err() { return None; }
        let mut out = None;
        if let Ok(h) = GetClipboardData(CF_UNICODETEXT) {
            let ptr = GlobalLock(HGLOBAL(h.0)) as *const u16;
            if !ptr.is_null() {
                let mut len = 0usize;
                while len < 8 * 1024 * 1024 && *ptr.add(len) != 0 { len += 1; }
                out = Some(String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len)));
                let _ = GlobalUnlock(HGLOBAL(h.0));
            }
        }
        let _ = CloseClipboard();
        out
    }
}

/// 把剪贴板里的文件挂载进当前文档：图片按图片插入，其余按附件挂载。返回是否处理了文件
fn paste_clipboard_files(wv: &WebView, doc: Option<&Path>) -> bool {
    let paths: Vec<PathBuf> = clipboard_paths().into_iter().filter(|p| p.is_file()).collect();
    if paths.is_empty() { return false; }
    // 未保存文档（doc 为 None）同样可以粘贴：附件先进会话暂存区，图片按原路径插入
    for p in &paths {
        if is_image_ext(p) { reply_picked_image(wv, p, doc); }
        else { reply_picked_attachment(wv, p, doc); }
    }
    true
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
    let drop_proxy = proxy.clone();
    WebViewBuilder::new()
        .with_html(html)
        .with_additional_browser_args("--disable-gpu --no-sandbox")
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let msg = req.into_body();
            let _ = ipc_proxy.send_event(UserEvent::Ipc(msg));
        })
        .with_drag_drop_handler(move |event| {
            match event {
                wry::DragDropEvent::Drop { paths, .. } => {
                    if !paths.is_empty() {
                        let _ = drop_proxy.send_event(UserEvent::DroppedFiles(paths));
                    }
                    true
                }
                wry::DragDropEvent::Enter { .. } | wry::DragDropEvent::Over { .. } => true,
                _ => false,
            }
        })
        .build(window)
}

/* ============================================================
 * 图片预览独立窗口：在编辑区双击图片后弹出，可缩放、拖动、适应窗口查看完整图片。
 * 预览窗口与主窗口共用同一个事件循环；预览页只加载一个小外壳（WebView2 的
 * NavigateToString 有 2MB 上限，图片 data URL 不能直接塞进 HTML），
 * 页面就绪（ready）后由宿主把图片地址单独下发。
 * ============================================================ */

const VIEWER_HTML: &str = include_str!("../web/viewer.html");

struct ViewerWin {
    vid: u64,
    win_id: WindowId,
    /// 持有窗口本体：移出列表即销毁窗口
    _window: Window,
    webview: WebView,
}

struct ViewerPayload {
    src: String,
    title: String,
}

#[derive(Default)]
struct Viewers {
    wins: Vec<ViewerWin>,
    next_id: u64,
    /// 预览页发来 ready 之前暂存的图片信息
    pending: HashMap<u64, ViewerPayload>,
}

/// 预览窗口初始大小：原图能完整放下就按原图（留出工具栏与边距），过大按比例缩进 1280×900，过小给一个舒适的最小尺寸
fn viewer_window_size(nat_w: f64, nat_h: f64) -> (f64, f64) {
    const MAX_W: f64 = 1280.0;
    const MAX_H: f64 = 900.0;
    const MIN_W: f64 = 520.0;
    const MIN_H: f64 = 420.0;
    const PAD_W: f64 = 56.0;    // 左右各 28px 留白
    const CHROME_H: f64 = 112.0; // 顶部工具栏 66px + 底部提示条 46px
    if !(nat_w.is_finite() && nat_h.is_finite()) || nat_w <= 0.0 || nat_h <= 0.0 {
        return (900.0, 660.0);
    }
    let s = ((MAX_W - PAD_W) / nat_w).min((MAX_H - CHROME_H) / nat_h).min(1.0);
    let w = (nat_w * s + PAD_W).clamp(MIN_W, MAX_W);
    let h = (nat_h * s + CHROME_H).clamp(MIN_H, MAX_H);
    (w.round(), h.round())
}

fn open_image_viewer(
    target: &EventLoopWindowTarget<UserEvent>,
    viewers: &Rc<RefCell<Viewers>>,
    main_window: &Window,
    proxy: &EventLoopProxy<UserEvent>,
    data: &Value,
    dark: bool,
) -> Result<(), String> {
    let src = data.get("src").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    if src.is_empty() { return Err("图片尚未加载完成".to_string()); }
    let title = data.get("title").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    let title = if title.is_empty() { "图片预览".to_string() } else { title };
    let nat_w = data.get("width").and_then(|x| x.as_f64()).unwrap_or(0.0);
    let nat_h = data.get("height").and_then(|x| x.as_f64()).unwrap_or(0.0);
    let (w, h) = viewer_window_size(nat_w, nat_h);

    let icon = tao::window::Icon::from_rgba(ICON_32_RGBA.to_vec(), 32, 32).ok();
    let window = WindowBuilder::new()
        .with_title(format!("{} - 图片预览", title))
        .with_inner_size(LogicalSize::new(w, h))
        .with_min_inner_size(LogicalSize::new(420.0, 300.0))
        .with_window_icon(icon.clone())
        .with_taskbar_icon(icon)
        .build(target)
        .map_err(|e| format!("无法创建预览窗口：{:?}", e))?;

    // 居中于主窗口
    if let Ok(mp) = main_window.outer_position() {
        let ms = main_window.outer_size();
        let scale = main_window.scale_factor();
        let pw = (w * scale).round() as i32;
        let ph = (h * scale).round() as i32;
        let x = mp.x + (ms.width as i32 - pw) / 2;
        let y = mp.y + (ms.height as i32 - ph) / 2;
        window.set_outer_position(PhysicalPosition::new(x, y));
    }

    let vid = {
        let mut vs = viewers.borrow_mut();
        vs.next_id += 1;
        vs.next_id
    };
    let html = VIEWER_HTML.replace("__THEME__", if dark { "dark" } else { "light" });
    let ipc_proxy = proxy.clone();
    let webview = WebViewBuilder::new()
        .with_html(html)
        .with_additional_browser_args("--disable-gpu --no-sandbox")
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = ipc_proxy.send_event(UserEvent::ViewerIpc { vid, msg: req.into_body() });
        })
        .build(&window)
        .map_err(|e| format!("无法创建预览页面：{:?}", e))?;

    let win_id = window.id();
    let mut vs = viewers.borrow_mut();
    vs.pending.insert(vid, ViewerPayload { src, title });
    vs.wins.push(ViewerWin { vid, win_id, _window: window, webview });
    Ok(())
}

/// 关闭并移除满足条件的预览窗口（窗口本体移出列表后随之销毁）
fn close_viewer_by(viewers: &Rc<RefCell<Viewers>>, pred: impl Fn(&ViewerWin) -> bool) {
    let mut vs = viewers.borrow_mut();
    if let Some(pos) = vs.wins.iter().position(|w| pred(w)) {
        let w = vs.wins.remove(pos);
        vs.pending.remove(&w.vid);
        drop(w);
    }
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
    let viewers: Rc<RefCell<Viewers>> = Rc::new(RefCell::new(Viewers::default()));
    // 主窗口移入事件循环闭包：创建预览窗口时用来居中与区分关闭事件
    let main_window = window;

    event_loop.run(move |event, event_loop_target, control_flow| {
        match event {
            Event::UserEvent(UserEvent::Ipc(msg)) => {
                handle_message(&wv_loop, &msg, &state, selftest, &proxy_for_pdf, event_loop_target, &viewers, &main_window);
            }
            Event::UserEvent(UserEvent::DroppedFiles(paths)) => {
                handle_dropped_files(&wv_loop, &paths, &state);
            }
            Event::UserEvent(UserEvent::ViewerIpc { vid, msg }) => {
                let v: Value = serde_json::from_str(&msg).unwrap_or(Value::Null);
                match v.get("action").and_then(|x| x.as_str()).unwrap_or("") {
                    "ready" => {
                        // 预览页外壳已就绪：把暂存的图片地址下发过去
                        let payload = viewers.borrow_mut().pending.remove(&vid);
                        if let Some(p) = payload {
                            let vs = viewers.borrow();
                            if let Some(win) = vs.wins.iter().find(|w| w.vid == vid) {
                                reply(&win.webview, "viewerImage", json!({ "src": p.src, "title": p.title }));
                            }
                        }
                    }
                    "close" => close_viewer_by(&viewers, |w| w.vid == vid),
                    _ => {}
                }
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
            Event::WindowEvent { window_id, event, .. } => match event {
                WindowEvent::CloseRequested => {
                    if window_id == main_window.id() {
                        // 关闭主窗口即退出程序（预览窗口随进程一并结束）
                        *control_flow = ControlFlow::Exit;
                        return;
                    }
                    // 关闭某个图片预览窗口：只销毁它自己
                    close_viewer_by(&viewers, |w| w.win_id == window_id);
                }
                _ => {}
            },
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

/// 选择/拖入图片后统一回传给前端：显示用 data URL，Markdown 中仍写相对/绝对路径
fn reply_picked_image(wv: &WebView, path: &Path, doc: Option<&Path>) {
    match read_image_file(path) {
        Ok((mime, bytes, _abs)) => {
            let size = bytes.len();
            // 未保存文档里从暂存区引用的图片（如复制的图片附件）：写相对附件路径，保存时随其余附件一起落盘
            let md_src = match doc {
                Some(_) => image_md_src(path, doc),
                None => {
                    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
                    let pend = std::fs::canonicalize(pending_attachments_dir()).unwrap_or_else(|_| pending_attachments_dir());
                    if abs.parent() == Some(pend.as_path()) {
                        let name = abs.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                        format!("attachments/{}", encode_md_path(&name))
                    } else { image_md_src(path, None) }
                }
            };
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let alt = path.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| name.clone());
            let data_url = format!("data:{};base64,{}", mime, base64_encode(&bytes));
            reply(wv, "pickedImage", json!({
                "ok": true, "src": md_src, "name": name, "alt": alt,
                "dataUrl": data_url, "size": size
            }));
        }
        Err(msg) => { reply(wv, "pickedImage", json!({ "ok": false, "error": msg })); }
    }
}

/// 选择/拖入附件后统一回传给前端：复制进 attachments/ 并回传相对路径
fn reply_picked_attachment(wv: &WebView, path: &Path, doc: Option<&Path>) {
    match stage_attachment(path, doc) {
        Ok((src, name, size)) => {
            reply(wv, "pickedAttachment", json!({ "ok": true, "src": src, "name": name, "size": size }));
        }
        Err(msg) => { reply(wv, "pickedAttachment", json!({ "ok": false, "error": msg })); }
    }
}

/// 系统文件拖入编辑窗口：图片走图片流程，其它文件挂载为附件
fn handle_dropped_files(wv: &WebView, paths: &[PathBuf], st: &Rc<RefCell<State>>) {
    let doc = st.borrow().file.clone();
    for p in paths {
        if is_image_ext(p) { reply_picked_image(wv, p, doc.as_deref()); }
        else { reply_picked_attachment(wv, p, doc.as_deref()); }
    }
}

fn handle_message(
    wv: &WebView,
    raw: &str,
    st: &Rc<RefCell<State>>,
    selftest: bool,
    pdf_proxy: &EventLoopProxy<UserEvent>,
    target: &EventLoopWindowTarget<UserEvent>,
    viewers: &Rc<RefCell<Viewers>>,
    main_window: &Window,
) {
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
                        clear_pending_attachments();   // 切到已保存文档：未保存缓冲区作废，暂存区一并清空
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
        "readImage" => {
            let id = data.get("id").cloned().unwrap_or(json!(0));
            let src = data.get("src").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc = if file.is_empty() {
                st.borrow().file.as_ref().map(|p| p.to_string_lossy().into_owned())
            } else { Some(file) };
            match read_local_image(&src, doc.as_deref()) {
                Ok((abs, mime, bytes)) => {
                    let size = bytes.len();
                    let data_url = format!("data:{};base64,{}", mime, base64_encode(&bytes));
                    reply(wv, "imageData", json!({
                        "id": id, "src": src, "ok": true, "dataUrl": data_url,
                        "path": abs.to_string_lossy(), "size": size
                    }));
                }
                Err(msg) => {
                    reply(wv, "imageData", json!({ "id": id, "src": src, "ok": false, "error": msg }));
                }
            }
        }
        "fetchImage" => {
            let id = data.get("id").cloned().unwrap_or(json!(0));
            let src = data.get("src").and_then(|x| x.as_str()).unwrap_or("").to_string();
            match fetch_remote_image(&src) {
                Ok((data_url, size)) => {
                    reply(wv, "imageData", json!({
                        "id": id, "src": src, "ok": true, "dataUrl": data_url, "remote": true, "size": size
                    }));
                }
                Err(msg) => {
                    reply(wv, "imageData", json!({ "id": id, "src": src, "ok": false, "error": msg }));
                }
            }
        }
        "pickImage" => {
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc: Option<PathBuf> = if file.is_empty() {
                st.borrow().file.clone()
            } else { Some(PathBuf::from(file)) };
            if let Some(p) = FileDialog::new()
                .set_title("选择图片")
                .add_filter("图片", &["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg", "ico", "avif"])
                .pick_file()
            {
                reply_picked_image(wv, &p, doc.as_deref());
            }
        }
        "pickAttachment" => {
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc: Option<PathBuf> = if file.is_empty() {
                st.borrow().file.clone()
            } else { Some(PathBuf::from(file)) };
            // 未保存文档也能挂载：先放进会话暂存区，保存文档时再搬进它自己的 attachments/
            if let Some(picked) = FileDialog::new().set_title("选择附件").pick_files() {
                for p in picked { reply_picked_attachment(wv, &p, doc.as_deref()); }
            }
        }
        "openAttachment" | "saveAttachment" => {
            let src = data.get("src").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc: Option<PathBuf> = if file.is_empty() {
                st.borrow().file.clone()
            } else { Some(PathBuf::from(file)) };
            match resolve_attachment_path(&src, doc.as_deref()).and_then(|p| {
                if p.is_file() { Ok(p) } else { Err("找不到附件文件".to_string()) }
            }) {
                Ok(p) => {
                    if action == "openAttachment" {
                        if let Err(e) = shell_execute("open", &p.to_string_lossy(), None) {
                            reply(wv, "toast", json!(format!("无法打开附件（错误 {}）", e)));
                        }
                    } else if let Some(dst) = FileDialog::new()
                        .set_title("另存附件")
                        .set_file_name(p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "附件".to_string()))
                        .save_file()
                    {
                        if let Err(e) = std::fs::copy(&p, &dst) {
                            reply(wv, "toast", json!(format!("另存附件失败：{}", e)));
                        }
                    }
                }
                Err(msg) => { reply(wv, "toast", json!(msg)); }
            }
        }
        "copyAttachment" => {
            // 复制/剪切选中附件：真实文件（CF_HDROP）+ 卡片 Markdown 文本一起进剪贴板
            let src = data.get("src").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let md = data.get("md").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let cut = data.get("op").and_then(|x| x.as_str()).unwrap_or("copy") == "cut";
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc: Option<PathBuf> = if file.is_empty() { st.borrow().file.clone() } else { Some(PathBuf::from(file)) };
            let target = resolve_attachment_path(&src, doc.as_deref()).ok().filter(|p| p.is_file());
            match target {
                Some(p) => match clipboard_write(&[p], &md) {
                    Ok(()) => { reply(wv, "attachmentCopied", json!({ "ok": true, "cut": cut })); }
                    Err(msg) => { reply(wv, "attachmentCopied", json!({ "ok": false, "error": msg })); }
                },
                None => { reply(wv, "attachmentCopied", json!({ "ok": false, "error": "找不到附件文件，无法复制" })); }
            }
        }
        "pasteFiles" | "pasteText" => {
            // 粘贴：剪贴板里是文件（资源管理器复制的文件 / 本程序复制的附件）就挂载，否则回传纯文本
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc: Option<PathBuf> = if file.is_empty() { st.borrow().file.clone() } else { Some(PathBuf::from(file)) };
            if !paste_clipboard_files(wv, doc.as_deref()) && action == "pasteText" {
                if let Some(t) = clipboard_text() {
                    if !t.is_empty() { reply(wv, "pasteText", json!(t)); }
                }
            }
        }
        "pasteAttachment" => {
            // 粘贴以 Markdown 文本形式复制的附件卡片：优先取剪贴板里的真实文件（本程序复制附件时带 CF_HDROP），
            // 否则按当前文档目录解析 src；都找不到就回退为普通文本粘贴
            let md = data.get("md").and_then(|x| x.as_str()).unwrap_or("").to_string();
            let src = data.get("src").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let file = data.get("file").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            let doc: Option<PathBuf> = if file.is_empty() { st.borrow().file.clone() } else { Some(PathBuf::from(file)) };
            let want = percent_decode_path(src.rsplit('/').next().unwrap_or(""));
            let from_clip = clipboard_paths().into_iter().find(|p| p.is_file() &&
                p.file_name().map(|n| n.to_string_lossy() == want.as_str()).unwrap_or(false));
            let source = from_clip.or_else(|| resolve_attachment_path(&src, doc.as_deref()).ok().filter(|p| p.is_file()));
            // 未保存文档（doc 为 None）也能粘贴：附件进暂存区（或直接复用剪贴板里的文件）
            match source {
                Some(s) => match stage_attachment(&s, doc.as_deref()) {
                    Ok((rel, name, size)) => { reply(wv, "pickedAttachment", json!({ "ok": true, "src": rel, "name": name, "size": size })); }
                    Err(msg) => { reply(wv, "pasteAttachment", json!({ "ok": false, "text": md, "error": msg })); }
                },
                None => { reply(wv, "pasteAttachment", json!({ "ok": false, "text": md })); }
            }
        }
        "openImageViewer" => {
            // 双击图片 / 点「查看大图」：弹出独立窗口展示完整图片
            let dark = st.borrow().dark;
            if let Err(msg) = open_image_viewer(target, viewers, main_window, proxy, &data, dark) {
                reply(wv, "toast", json!(msg));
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
                // 未保存期间挂载/粘贴的附件暂存在会话目录：保存时搬进文档同目录的 attachments/，
                // 同名冲突会自动改名并同步改写正文引用
                match materialize_pending_attachments(md, &p) {
                    Ok((final_md, renames)) => {
                        match std::fs::write(&p, &final_md) {
                            Ok(()) => {
                                clear_pending_attachments();
                                let mut s = st.borrow_mut();
                                s.file = Some(p.clone());
                                s.dirty = false;
                                set_title(wv, &s);
                                let mut payload = json!({ "file": p.to_string_lossy() });
                                if !renames.is_empty() {
                                    let list: Vec<Value> = renames.iter()
                                        .map(|(from, to)| json!({ "from": from, "to": to })).collect();
                                    payload["renames"] = json!(list);
                                }
                                reply(wv, "saved", payload);
                            }
                            Err(e) => {
                                reply(wv, "toast", json!(format!("保存失败：无法写入文件（{}）：{}", p.display(), e)));
                            }
                        }
                    }
                    Err(msg) => { reply(wv, "toast", json!(format!("保存失败：{}", msg))); }
                }
            }
        }
        "open" => {
            if let Some(p) = FileDialog::new()
                .add_filter("Markdown", &["md", "markdown", "txt"])
                .pick_file()
            {
                if let Ok(md) = read_text(&p) {
                    clear_pending_attachments();   // 打开其它文档：清空未保存缓冲区的附件暂存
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
                clear_pending_attachments();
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
            let doc = st.borrow().file.clone();
            let html = embed_attachments_in_html(html, doc.as_deref());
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

    #[test]
    fn base64_encodes_standard_vectors() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn image_path_resolution_supports_relative_and_encoded() {
        let doc = Path::new(r"C:\demo\notes\a.md");
        assert_eq!(resolve_image_path("img/图 1.png", Some(doc)).unwrap(), PathBuf::from(r"C:\demo\notes\img/图 1.png"));
        assert_eq!(resolve_image_path("img/%E5%9B%BE%201.png", Some(doc)).unwrap(), PathBuf::from(r"C:\demo\notes\img/图 1.png"));
        assert_eq!(resolve_image_path(r"D:\pics\b.png", Some(doc)).unwrap(), PathBuf::from(r"D:\pics\b.png"));
        assert_eq!(resolve_image_path("file:///C:/pics/c.png", Some(doc)).unwrap(), PathBuf::from("C:/pics/c.png"));
        assert_eq!(resolve_image_path("/assets/d.png", Some(doc)).unwrap(), PathBuf::from(r"C:\assets\d.png"));
        assert!(resolve_image_path("https://example.com/a.png", Some(doc)).is_err());
    }

    #[test]
    fn image_md_src_is_relative_inside_doc_dir_and_encoded() {
        let base = std::env::temp_dir().join(format!("kmark_img_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let docs = base.join("docs");
        let pics = docs.join("pics");
        std::fs::create_dir_all(&pics).unwrap();
        let doc = docs.join("a.md");
        std::fs::write(&doc, "# a").unwrap();
        let inside = pics.join("my pic (1).png");
        std::fs::write(&inside, b"x").unwrap();
        let src = image_md_src(&inside, Some(&doc));
        assert_eq!(src, "pics/my%20pic%20%281%29.png");
        // 编码后的地址能够解析回同一文件
        let back = resolve_image_path(&src, Some(&doc)).unwrap();
        assert_eq!(std::fs::canonicalize(back).unwrap(), std::fs::canonicalize(&inside).unwrap());
        let outside = base.join("outside.png");
        std::fs::write(&outside, b"x").unwrap();
        let abs = image_md_src(&outside, Some(&doc));
        assert!(abs.ends_with("outside.png") && (abs.contains(":/") || abs.starts_with("//")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn viewer_window_size_fits_image_and_clamps() {
        // 小图：不小于最小窗口
        assert_eq!(viewer_window_size(200.0, 120.0), (520.0, 420.0));
        // 中等图：原图尺寸 + 左右留白 / 顶部工具栏 + 底部提示条
        assert_eq!(viewer_window_size(800.0, 600.0), (856.0, 712.0));
        // 超大图：按比例缩进 1280×900
        let (w, h) = viewer_window_size(4000.0, 3000.0);
        assert!(w <= 1280.0 && h <= 900.0 && w >= 1000.0 && h >= 780.0, "{} {}", w, h);
        // 竖长图：高度受限
        let (w, h) = viewer_window_size(600.0, 5000.0);
        assert!(h <= 900.0 && h >= 800.0 && w >= 520.0 && w <= 700.0, "{} {}", w, h);
        // 未知尺寸：默认窗口
        assert_eq!(viewer_window_size(0.0, 0.0), (900.0, 660.0));
    }

    #[test]
    fn image_mime_detection() {
        assert_eq!(sniff_image_mime(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0]), Some("image/png"));
        assert_eq!(sniff_image_mime(&[0xFF, 0xD8, 0xFF, 0xE0]), Some("image/jpeg"));
        assert_eq!(sniff_image_mime(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"), Some("image/svg+xml"));
        assert_eq!(image_mime_by_ext("JPG"), Some("image/jpeg"));
        assert_eq!(url_ext_mime("https://x.test/a/b.webp?x=1"), Some("image/webp"));
        assert_eq!(url_ext_mime("https://x.test/a/b"), None);
    }

    #[test]
    fn stage_into_dir_copies_dedupes_and_numbers_conflicts() {
        let base = std::env::temp_dir().join(format!("kmark_stage_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let src_dir = base.join("src");
        let att_dir = base.join("doc/attachments");
        std::fs::create_dir_all(&src_dir).unwrap();
        let a1 = src_dir.join("合同.txt");
        std::fs::write(&a1, b"first").unwrap();
        let (rel, name, size) = stage_into_dir(&a1, &att_dir).unwrap();
        assert_eq!(rel, "attachments/合同.txt");
        assert_eq!(name, "合同.txt");
        assert_eq!(size, 5);
        assert!(att_dir.join("合同.txt").is_file());
        // 同一文件再次挂载：复用，不产生副本
        assert_eq!(stage_into_dir(&a1, &att_dir).unwrap().0, "attachments/合同.txt");
        // 已在附件目录内的文件：直接引用
        assert_eq!(stage_into_dir(&att_dir.join("合同.txt"), &att_dir).unwrap().0, "attachments/合同.txt");
        // 同名但内容不同：编号 (2) 且不覆盖原文件
        let other = base.join("other");
        std::fs::create_dir_all(&other).unwrap();
        let a2 = other.join("合同.txt");
        std::fs::write(&a2, b"second-different").unwrap();
        let (rel2, name2, _) = stage_into_dir(&a2, &att_dir).unwrap();
        assert_eq!(name2, "合同 (2).txt");
        assert_eq!(rel2, "attachments/合同%20%282%29.txt");
        assert_eq!(std::fs::read(att_dir.join("合同.txt")).unwrap(), b"first");
        assert_eq!(std::fs::read(att_dir.join("合同 (2).txt")).unwrap(), b"second-different");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn materialize_pending_attachments_moves_files_and_rewrites_renames() {
        let base = std::env::temp_dir().join(format!("kmark_materialize_test_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let pending = base.join("pending/attachments");
        let att_dir = base.join("doc/attachments");
        std::fs::create_dir_all(&pending).unwrap();
        std::fs::create_dir_all(&att_dir).unwrap();
        // 暂存区里有一份未保存文档挂载的附件
        std::fs::write(pending.join("合同.txt"), b"pending-version").unwrap();
        // 文档目录已有同名但内容不同的文件，另有一个与暂存内容完全相同的文件
        std::fs::write(att_dir.join("合同.txt"), b"existing-different").unwrap();
        std::fs::write(pending.join("相同.txt"), b"same").unwrap();
        std::fs::write(att_dir.join("相同.txt"), b"same").unwrap();
        let md = "开头\n\n[📎 合同.txt](attachments/合同.txt \"15 B\")\n\n[📎 相同.txt](attachments/相同.txt \"4 B\")\n\n[链接](attachments/不存在.pdf)\n";
        let (out, renames) = materialize_pending_into(md, &att_dir, &pending).unwrap();
        // 冲突文件被改名为 "合同 (2).txt"，正文引用同步改写；同内容文件直接复用不改名
        assert_eq!(renames.len(), 1);
        assert_eq!(renames[0].0, "attachments/合同.txt");
        assert_eq!(renames[0].1, "attachments/合同%20%282%29.txt");
        assert!(out.contains("[📎 合同.txt](attachments/合同%20%282%29.txt \"15 B\")"), "{}", out);
        assert!(out.contains("[📎 相同.txt](attachments/相同.txt \"4 B\")"), "{}", out);
        assert!(out.contains("[链接](attachments/不存在.pdf)"));
        assert_eq!(std::fs::read(att_dir.join("合同.txt")).unwrap(), b"existing-different");
        assert_eq!(std::fs::read(att_dir.join("合同 (2).txt")).unwrap(), b"pending-version");
        // 无冲突时原样引用、不改名
        let pending2 = base.join("pending2/attachments");
        let att2 = base.join("doc2/attachments");
        std::fs::create_dir_all(&pending2).unwrap();
        std::fs::write(pending2.join("新附件.pdf"), b"pdf-bytes").unwrap();
        let md2 = "[📎 新附件.pdf](attachments/新附件.pdf \"9 B\")";
        let (out2, rn2) = materialize_pending_into(md2, &att2, &pending2).unwrap();
        assert!(rn2.is_empty());
        assert_eq!(out2, md2);
        assert_eq!(std::fs::read(att2.join("新附件.pdf")).unwrap(), b"pdf-bytes");
        let _ = std::fs::remove_dir_all(&base);
    }
}
