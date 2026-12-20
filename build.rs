fn main() {
    // 把图标与版本信息编进 exe：任务栏/资源管理器显示 K 图标与文件名版本信息
    let res = embed_resource::compile("assets/kmark.rc", embed_resource::NONE);
    if let Err(e) = res.manifest_optional() {
        // 资源编译失败不应静默通过：构建脚本直接报错，避免产出无图标 exe
        panic!("嵌入 Windows 资源失败: {:?}", e);
    }
    println!("cargo:rerun-if-changed=assets/kmark.rc");
    println!("cargo:rerun-if-changed=assets/kmark.ico");
}
