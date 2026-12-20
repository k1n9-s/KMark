fn main() {
    let res = embed_resource::compile("wrapper.rc", embed_resource::NONE);
    if let Err(e) = res.manifest_optional() {
        panic!("嵌入 Windows 资源失败: {:?}", e);
    }
    println!("cargo:rerun-if-changed=wrapper.rc");
    println!("cargo:rerun-if-changed=wrapper.manifest");
    println!("cargo:rerun-if-changed=kmark.ico");
    println!("cargo:rerun-if-changed=payload/KMark-1.4.0-win-x64-Setup.exe");
}
