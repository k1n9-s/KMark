/* ============================================================
 * KMark WYSIWYG 编辑器内核
 * 纯前端：Markdown <-> HTML 双向转换 + 所见即所得输入规则
 * 与宿主通信：window.chrome.webview.postMessage / addEventListener
 * ============================================================ */
(function () {
  'use strict';

  const editor = document.getElementById('editor');
  const outlineList = document.getElementById('outline-list');
  const dirtyDot = document.getElementById('dirty-dot');
  const toastEl = document.getElementById('toast');
  const sidebar = document.getElementById('sidebar');
  const findbar = document.getElementById('findbar');
  const findInput = document.getElementById('find-input');
  const findCount = document.getElementById('find-count');

  let dirty = false;
  let toastTimer = null;
  let currentFile = '';
  let appVersion = '1.5.4';
  let isComposing = false;

  // 代码区把空白也按原样渲染（pre 默认会丢行尾空格；pre-wrap 可自动折行）
  (function injectCodeStyle() {
    const st = document.createElement('style');
    st.textContent = '#editor .code-block pre code{white-space:pre-wrap; tab-size:4; word-break:break-word}';
    document.head.appendChild(st);
  })();

  // 点击纸面（#editor）外的画布留白：把光标落到文末，避免“点了没反应”
  (function initCanvasFocus() {
    const wrap = document.getElementById('editor-wrap');
    if (!wrap) return;
    wrap.addEventListener('mousedown', function (e) {
      if (e.target !== wrap) return;
      e.preventDefault();
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
    });
  })();

  // 读取代码区文本：兼容浏览器把回车实现为 <br> 或 <div> 的情况
  function codeTextOf(codeEl) {
    if (!codeEl) return '';
    let out = '';
    (function walk(node) {
      for (const c of node.childNodes) {
        if (c.nodeType === Node.TEXT_NODE) out += c.nodeValue;
        else if (c.nodeType === Node.ELEMENT_NODE) {
          const t = c.tagName.toLowerCase();
          if (t === 'br') out += '\n';
          else { walk(c); if (t === 'div' || t === 'p') out += '\n'; }
        }
      }
    })(codeEl);
    return out.replace(/\u200b/g, '');
  }

  // 代码块中负责接收输入的可编辑层（背景层 .code-hl 只负责着色高亮）
  function codeInputOf(root) {
    if (!root) return null;
    if (root.classList && root.classList.contains('code-input')) return root;
    if (root.tagName === 'PRE') return root.querySelector('code.code-input') || root.querySelector('code');
    if (root.tagName === 'CODE') return root.classList.contains('code-hl') ? (root.parentElement.querySelector('code.code-input') || root.parentElement.querySelector('code:not(.code-hl)')) : root;
    return root.querySelector ? (root.querySelector('pre code.code-input') || root.querySelector('pre code')) : null;
  }
  // 同步代码块语法高亮：把可编辑层纯文本交给着色器重绘背景层
  function syncCodeHighlight(wrapEl) {
    if (!wrapEl) return;
    const inp = codeInputOf(wrapEl);
    if (!inp) return;
    const hl = wrapEl.querySelector('code.code-hl');
    if (!hl) return;
    let lang = wrapEl.getAttribute('data-lang') || '';
    const langInput = wrapEl.querySelector('input.code-lang');
    if (langInput) lang = langInput.value;
    hl.innerHTML = highlightCode(codeTextOf(inp), lang);
  }
  // 代码区纯文本重绘：行尾换行在 pre-wrap 下不会显示新行，
  // 用零宽空格占位让空行可见；读取时由 codeTextOf 统一剥离
  function setCodeText(codeEl, text) {
    text = text.replace(/\r\n?/g, '\n');
    const value = text.endsWith('\n') ? text + '\u200b' : text;
    codeEl.textContent = value || '\u200b';
    syncCodeHighlight(codeEl.closest('.code-block') || codeEl.closest('pre'));
  }
  // 读取当前光标在代码区纯文本中的偏移（不含零宽占位）
  function codeCaretOffset(codeEl) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return codeTextOf(codeEl).length;
    const anchor = sel.anchorNode;
    if (!codeEl.contains(anchor) && anchor !== codeEl) return codeTextOf(codeEl).length;
    const r = document.createRange();
    r.selectNodeContents(codeEl);
    r.setEnd(anchor, sel.anchorOffset);
    return r.toString().replace(/\u200b/g, '').length;
  }
  // 把光标放回代码区纯文本的指定偏移
  function setCodeCaret(codeEl, offset) {
    const sel = window.getSelection();
    const range = document.createRange();
    const t = codeEl.firstChild;
    if (t && t.nodeType === Node.TEXT_NODE) {
      const v = t.nodeValue;
      const max = v.endsWith('\u200b') ? v.length - 1 : v.length;
      range.setStart(t, Math.max(0, Math.min(offset, max)));
    } else {
      range.selectNodeContents(codeEl);
      range.collapse(offset > 0 ? false : true);
    }
    range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
  }
  // 在代码区当前光标处插入文本（回车/缩进/粘贴统一入口）
  function insertInCode(text) {
    const pre = preOfSelection();
    if (!pre) return;
    const codeEl = codeInputOf(pre);
    const cur = codeTextOf(codeEl);
    const off = codeCaretOffset(codeEl);
    const next = cur.slice(0, off) + text.replace(/\r\n?/g, '\n') + cur.slice(off);
    setCodeText(codeEl, next);
    setCodeCaret(codeEl, off + text.length);
  }

  /* ---------- 宿主通信 ---------- */
  bridge('ping', { ua: navigator.userAgent.slice(0, 40) });
  function bridge(action, data) {
    // 自测探针：临时接管 IPC 发送，便于断言发出的请求而不真正惊动宿主
    if (typeof window.__kmarkIpcSpy === 'function') { window.__kmarkIpcSpy(action, data); return; }
    const msg = JSON.stringify({ action, data });
    if (window.ipc && window.ipc.postMessage) {
      window.ipc.postMessage(msg);
    } else if (window.chrome && window.chrome.webview) {
      window.chrome.webview.postMessage(msg);
    }
  }
  window.addEventListener('message', function (e) {
    let msg;
    try { msg = typeof e.data === 'string' ? JSON.parse(e.data) : e.data; }
    catch (_) { return; }
    switch (msg.action) {
      case 'load':
        setMarkdown(msg.data.markdown, msg.data.file || '');
        break;
      case 'folderFiles':
        setFolderFiles(msg.data);
        break;
      case 'setTheme':
        document.documentElement.setAttribute('data-theme', msg.data === 'light' ? 'light' : 'dark');
        if (typeof refreshMenus === 'function') refreshMenus();
        break;
      case 'sidebarWidth':
        if (typeof window.__applySidebarPref === 'function') window.__applySidebarPref(msg.data);
        break;
      case 'pasteText':
        if (typeof insertPastedText === 'function') insertPastedText(msg.data || '');
        break;
      case 'focus':
        editor.focus();
        break;
      case 'confirmedNew':
        setMarkdown('', '');
        break;
      case 'saved':
        currentFile = msg.data.file || currentFile;
        if (Array.isArray(msg.data.renames) && msg.data.renames.length) applySavedRenames(msg.data.renames);
        clearDirty();
        toast('已保存');
        if (typeof highlightCurrentFile === 'function') highlightCurrentFile();
        if (typeof syncDocStatus === 'function') syncDocStatus();
        break;
      case 'imageData':
        handleImageData(msg.data || {});
        break;
      case 'pickedImage':
        handlePickedImage(msg.data || {});
        break;
      case 'pickedAttachment':
        if (typeof handlePickedAttachment === 'function') handlePickedAttachment(msg.data || {});
        break;
      case 'attachmentCopied':
        if (typeof handleAttachmentCopied === 'function') handleAttachmentCopied(msg.data || {});
        break;
      case 'pasteAttachment':
        if (typeof handlePasteAttachmentReply === 'function') handlePasteAttachmentReply(msg.data || {});
        break;
      case 'toast':
        toast(msg.data || '');
        break;
      case 'runSelfTest':
        setTimeout(runSelfTest, 50);
        break;
      case 'appVersion':
        appVersion = (msg.data && msg.data.version) || appVersion;
        break;
      case 'updateResult':
        handleUpdateResult(msg.data || {});
        break;
      case 'updateProgress':
        handleUpdateProgress(msg.data || {});
        break;
      case 'updateLaunching':
        updateState = 'launching';
        renderUpdateDialog();
        break;
      case 'updateError':
        handleUpdateError(msg.data || '');
        break;
    }
  });

  function toast(text) {
    toastEl.textContent = text;
    toastEl.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('on'), 2000);
  }
  function markDirty() {
    if (!dirty) { dirty = true; dirtyDot.classList.add('on'); bridge('dirty', { value: true }); }
    scheduleAutosave();
    if (typeof scheduleSnapshot === 'function') scheduleSnapshot();
  }
  function clearDirty() {
    dirty = false; dirtyDot.classList.remove('on');
    clearTimeout(autosaveTimer);
    bridge('dirty', { value: false });
  }

  let autosaveTimer = null;
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      // 草稿只在文档确实有未保存修改时落盘：已保存/已加载/已新建的文档不能被迟到的定时器覆盖
      if (dirty) bridge('autosave', getMarkdown());
    }, 1500);
  }

  /* ============================================================
   * 第一部分：Markdown -> HTML 解析
   * ============================================================ */
  function escapeHtml(s) {
    return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function escapeAttr(s) {
    return escapeHtml(s).replace(/"/g, '&quot;');
  }

  /* ============================================================
   * 代码语法高亮（轻量词法着色）
   * 代码区采用“双层叠加”：可编辑层 code.code-input 文字透明、只负责光标与输入；
   * 背景层 code.code-hl 由本模块按语言着色，两层字体/内边距/换行规则完全一致。
   * ============================================================ */
  const HL_ALIAS = {
    js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', node: 'javascript',
    ts: 'typescript', tsx: 'typescript', py: 'python', python3: 'python', rs: 'rust',
    sh: 'bash', shell: 'bash', zsh: 'bash', console: 'bash', bash: 'bash',
    'c++': 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', h: 'c',
    cs: 'csharp', csharp: 'csharp', golang: 'go',
    jsonc: 'json', json5: 'json', htm: 'html', xhtml: 'html', vue: 'html', svg: 'xml',
    yml: 'yaml', toml: 'toml', conf: 'ini', cfg: 'ini', properties: 'ini',
    md: 'markdown', txt: 'text', plaintext: 'text', plain: 'text', text: 'text', none: 'text',
    mysql: 'sql', postgresql: 'sql', sqlite: 'sql'
  };
  const HL_DEFS = {
    rust: {
      line: ['//'], block: [['/*', '*/']], quotes: '"', charQuote: true, lifetimes: true, macroBang: true, capType: true,
      kw: 'as async await const crate dyn enum extern fn impl in let mod move mut pub ref static struct super trait type unsafe use where',
      ctl: 'break continue else for if loop match return while yield',
      lit: 'true false',
      types: 'Self String Vec Option Result Box Rc Arc HashMap i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str',
      builtins: 'vec panic assert write writeln todo unimplemented matches env option Some Ok Err None',
      defKw: 'fn', typeKw: 'struct enum trait type union'
    },
    python: {
      line: ['#'], quotes: '"\'', tripleQuote: true, decorator: true, capType: true, member: true,
      kw: 'and as assert async await class def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case',
      ctl: 'and or not if elif else for while break continue return yield try except finally raise with as pass import from lambda async await match case',
      lit: 'True False None',
      builtins: 'print len range str int float list dict set tuple bool open enumerate zip map filter sorted sum min max abs any all isinstance issubclass type super self cls repr input getattr setattr hasattr iter next round pow divmod format reversed id hash',
      defKw: 'def', typeKw: 'class'
    },
    javascript: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'`', capType: true, member: true,
      kw: 'var let const function class extends new this super typeof instanceof in of delete void yield async await static get set export import from default as try catch finally throw switch case break continue do while for if else return debugger with',
      ctl: 'if else for while do switch case break continue return try catch finally throw new delete typeof instanceof in of yield await',
      lit: 'true false null undefined NaN Infinity',
      builtins: 'console window document Math JSON Object Array String Number Boolean Promise Date RegExp Error Map Set Symbol parseInt parseFloat isNaN setTimeout setInterval clearTimeout clearInterval require module exports process globalThis localStorage fetch alert',
      defKw: 'function', typeKw: 'class'
    },
    typescript: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'`', capType: true, member: true,
      kw: 'var let const function class extends new this super typeof instanceof in of delete void yield async await static get set export import from default as try catch finally throw switch case break continue do while for if else return interface type enum namespace declare abstract implements private public protected readonly keyof infer is asserts module',
      ctl: 'if else for while do switch case break continue return try catch finally throw new delete typeof instanceof in of yield await',
      lit: 'true false null undefined NaN Infinity',
      types: 'string number boolean any unknown never void object symbol bigint',
      builtins: 'console window document Math JSON Object Array String Number Boolean Promise Date RegExp Error Map Set Symbol parseInt parseFloat isNaN setTimeout setInterval clearTimeout clearInterval require module exports process globalThis localStorage fetch alert',
      defKw: 'function', typeKw: 'class interface enum type namespace'
    },
    go: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'`', member: true,
      kw: 'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
      ctl: 'break continue else fallthrough for go goto if range return select switch case default defer',
      lit: 'true false nil iota',
      types: 'bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any',
      builtins: 'append cap close complex copy delete imag len make new panic print println real recover fmt',
      defKw: 'func', typeKw: 'struct interface type'
    },
    c: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'', preproc: true,
      kw: 'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while',
      ctl: 'break case continue default do else for goto if return switch while',
      lit: 'NULL true false',
      types: 'size_t ssize_t ptrdiff_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t FILE bool',
      builtins: 'printf fprintf sprintf snprintf scanf malloc calloc realloc free memcpy memmove memset strlen strcpy strncpy strcmp strcat puts getchar stdout stderr stdin',
      typeKw: 'struct enum union typedef'
    },
    cpp: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'', preproc: true, capType: true, member: true,
      kw: 'auto break case char const constexpr continue default do double else enum extern float for goto if inline int long mutable noexcept nullptr operator override final friend explicit register restrict return short signed sizeof static struct switch template this throw try catch typedef typename union unsigned using virtual void volatile while class namespace public private protected new delete std',
      ctl: 'break case continue default do else for goto if return switch while try catch throw new delete',
      lit: 'true false nullptr NULL',
      types: 'size_t string vector map set unordered_map unordered_set pair unique_ptr shared_ptr weak_ptr optional variant string_view FILE std',
      builtins: 'printf cout cin cerr endl malloc free memcpy memset strlen push_back size',
      defKw: 'class struct enum namespace', typeKw: ''
    },
    java: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'', decorator: true, capType: true, member: true,
      kw: 'public private protected class interface extends implements new static final abstract synchronized volatile transient native package import return throw throws try catch finally if else for while do switch case break continue default this super instanceof assert enum record var sealed permits yield',
      ctl: 'if else for while do switch case break continue return try catch finally throw new yield assert',
      lit: 'true false null',
      types: 'byte short int long float double boolean char void String Object Integer Long Double Float Boolean Character Byte Short List ArrayList LinkedList Map HashMap TreeMap Set HashSet Queue Deque Optional Stream',
      builtins: 'System out println print printf Math Arrays Collections parseInt valueOf',
      typeKw: 'class interface enum record'
    },
    csharp: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'@', decorator: true, capType: true, member: true,
      kw: 'using namespace class struct interface enum public private protected internal static readonly const abstract virtual override sealed new this base return throw try catch finally if else for foreach while do switch case break continue default var async await yield get set record',
      ctl: 'if else for foreach while do switch case break continue return try catch finally throw new yield await',
      lit: 'true false null',
      types: 'int long short byte float double decimal bool char string object void var Task List Dictionary IEnumerable',
      builtins: 'Console WriteLine Write ReadLine Math String DateTime Enumerable Linq',
      typeKw: 'class struct interface enum record'
    },
    json: {
      line: ['//'], block: [['/*', '*/']], quotes: '"', jsonKey: true,
      lit: 'true false null'
    },
    sql: {
      line: ['--'], block: [['/*', '*/']], quotes: '\'"', ci: true, member: true,
      kw: 'select from where insert into values update set delete create table alter drop index view database schema join left right inner outer full cross on group by order having limit offset union all distinct as and or not null is in like between exists case when then else end primary key foreign references default constraint unique check begin commit rollback transaction procedure function trigger exists if',
      ctl: 'select from where insert into values update set delete join on group by order having limit offset union all distinct case when then else end',
      lit: 'true false null',
      types: 'int integer bigint smallint tinyint varchar char text date datetime timestamp decimal numeric float double boolean blob',
      builtins: 'count sum avg min max coalesce cast concat now ifnull isnull upper lower length substring'
    },
    bash: {
      line: ['#'], quotes: '"\'', varPrefix: true,
      kw: 'if then else elif fi for while until do done case esac in function select time',
      ctl: 'if then else elif fi for while until do done case esac in function return exit break continue',
      lit: 'true false',
      builtins: 'echo cd ls cat grep egrep sed awk curl wget export local readonly declare typeset unset shift source alias printf read test sudo apt apt-get yum dnf npm npx yarn pnpm node python python3 pip pip3 git docker kubectl make cmake cargo rustc go java javac mkdir rm cp mv chmod chown tar zip unzip ssh scp rsync find xargs kill pwd touch head tail sort uniq wc cut tr tee env nohup which sleep',
      defKw: 'function'
    },
    yaml: {
      line: ['#'], quotes: '"\'', yamlKey: true, lit: 'true false null yes no on off'
    },
    toml: { line: ['#'], quotes: '"\'', yamlKey: true, lit: 'true false' },
    ini: { line: ['#', ';'], quotes: '"\'', yamlKey: true, lit: 'true false' },
    clike: {
      line: ['//'], block: [['/*', '*/']], quotes: '"\'', capType: true, member: true,
      kw: 'if else for while do switch case break continue return try catch finally throw class function struct enum const let var public private protected static void new delete this import export from package namespace using',
      ctl: 'if else for while do switch case break continue return try catch finally throw',
      lit: 'true false null nil NULL',
      types: 'int long short char float double bool boolean string void String Object'
    }
  };
  const HL_SETS = {};
  function hlSet(s) {
    const o = new Set();
    (s || '').split(/\s+/).forEach(function (w) { if (w) o.add(w); });
    return o;
  }
  function hlPrepared(name) {
    if (HL_SETS[name]) return HL_SETS[name];
    const raw = HL_DEFS[name] || HL_DEFS.clike;
    const d = Object.assign({}, raw);
    ['kw', 'ctl', 'lit', 'types', 'builtins', 'defKw', 'typeKw'].forEach(function (k) {
      d[k] = hlSet(typeof raw[k] === 'string' ? raw[k] : '');
    });
    HL_SETS[name] = d;
    return d;
  }
  const HL_RE_ID = /[\p{L}_$][\p{L}\p{N}_$]*/uy;
  const HL_RE_NUM = /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?)/y;
  const HL_RE_WS = /\s+/y;

  function highlightWithDef(code, def) {
    const out = [];
    const n = code.length;
    let i = 0;
    let prevSig = '';
    let atLineStart = true;
    function push(cls, text) {
      if (!text) return;
      out.push(cls ? '<span class="tok-' + cls + '">' + escapeHtml(text) + '</span>' : escapeHtml(text));
    }
    function peekNonSpace(from) {
      let k = from;
      while (k < n && (code[k] === ' ' || code[k] === '\t')) k++;
      return k;
    }
    while (i < n) {
      const ch = code[i];
      if (ch === '\n') { out.push('\n'); i++; atLineStart = true; prevSig = '\n'; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        HL_RE_WS.lastIndex = i;
        const m = HL_RE_WS.exec(code);
        out.push(escapeHtml(m[0]));
        i += m[0].length;
        continue;
      }
      // 预处理指令（C/C++ #include 等）
      if (def.preproc && ch === '#' && atLineStart) {
        let j = code.indexOf('\n', i); if (j < 0) j = n;
        push('meta', code.slice(i, j)); i = j; atLineStart = false; prevSig = 'm'; continue;
      }
      // 装饰器 / 注解 @xxx
      if (def.decorator && ch === '@') {
        HL_RE_ID.lastIndex = i + 1;
        const m = HL_RE_ID.exec(code);
        if (m) { push('meta', '@' + m[0]); i += 1 + m[0].length; prevSig = 'a'; atLineStart = false; continue; }
      }
      // 行注释
      if (def.line) {
        let hit = false;
        for (let k = 0; k < def.line.length; k++) {
          if (code.startsWith(def.line[k], i)) {
            let j = code.indexOf('\n', i); if (j < 0) j = n;
            push('com', code.slice(i, j)); i = j; hit = true; break;
          }
        }
        if (hit) { prevSig = 'c'; atLineStart = false; continue; }
      }
      // 块注释
      if (def.block) {
        let hit = false;
        for (let k = 0; k < def.block.length; k++) {
          const b = def.block[k];
          if (code.startsWith(b[0], i)) {
            let j = code.indexOf(b[1], i + b[0].length);
            j = j < 0 ? n : j + b[1].length;
            push('com', code.slice(i, j)); i = j; hit = true; break;
          }
        }
        if (hit) { prevSig = 'c'; atLineStart = false; continue; }
      }
      // Rust 字符字面量 / 生命周期
      if (def.charQuote && ch === "'") {
        const cm = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^'\\])'/y;
        cm.lastIndex = i;
        const m = cm.exec(code);
        if (m) { push('str', m[0]); i += m[0].length; prevSig = 'a'; atLineStart = false; continue; }
        if (def.lifetimes) {
          const lm = /^'[\p{L}_][\p{L}\p{N}_]*/uy;
          lm.lastIndex = i;
          const lm2 = lm.exec(code);
          if (lm2) { push('type', lm2[0]); i += lm2[0].length; prevSig = 'a'; atLineStart = false; continue; }
        }
      }
      // 三引号字符串（Python 文档串）
      if (def.tripleQuote && (ch === '"' || ch === "'") && code.startsWith(ch + ch + ch, i)) {
        const q3 = ch + ch + ch;
        let j = code.indexOf(q3, i + 3);
        while (j > 0 && code[j - 1] === '\\') j = code.indexOf(q3, j + 1);
        j = j < 0 ? n : j + 3;
        push('str', code.slice(i, j)); i = j; prevSig = 'a'; atLineStart = false; continue;
      }
      // 字符串（反引号模板串允许跨行）
      if (def.quotes && def.quotes.indexOf(ch) !== -1) {
        const multiline = ch === '`';
        let j = i + 1;
        while (j < n) {
          const c = code[j];
          if (c === '\\') { j += 2; continue; }
          if (c === ch) { j++; break; }
          if (c === '\n' && !multiline) break;
          j++;
        }
        if (j > n) j = n;
        let cls = 'str';
        if (def.jsonKey) {
          const k = peekNonSpace(j);
          if (code[k] === ':' && prevSig !== ':') cls = 'prop';
        }
        push(cls, code.slice(i, j)); i = j; prevSig = 'a'; atLineStart = false; continue;
      }
      // Shell 变量 $foo / ${bar} / $1
      if (def.varPrefix && ch === '$') {
        const vm = /^\$(?:\{[^}\n]*\}|[\p{L}_][\p{L}\p{N}_]*|[0-9@#?*!$-])/uy;
        vm.lastIndex = i;
        const m = vm.exec(code);
        if (m) { push('var', m[0]); i += m[0].length; prevSig = 'a'; atLineStart = false; continue; }
      }
      // 数字
      if (ch >= '0' && ch <= '9') {
        HL_RE_NUM.lastIndex = i;
        const m = HL_RE_NUM.exec(code);
        if (m) { push('num', m[0]); i += m[0].length; prevSig = 'a'; atLineStart = false; continue; }
      }
      // 标识符：关键字 / 函数名 / 类型名 / 内置对象 / 普通名字
      HL_RE_ID.lastIndex = i;
      const idm = HL_RE_ID.exec(code);
      if (idm) {
        const w = idm[0];
        const end = i + w.length;
        const key = def.ci ? w.toLowerCase() : w;
        atLineStart = false;
        if (def.defKw.has(key) || def.typeKw.has(key)) {
          push('kw', w);
          const k = peekNonSpace(end);
          // 关键字与名字之间的空白原样保留，否则高亮层与输入层文本错位
          if (k > end) push('', code.slice(end, k));
          HL_RE_ID.lastIndex = k;
          const nm = HL_RE_ID.exec(code);
          if (nm) {
            push(def.defKw.has(key) ? 'fn' : 'type', nm[0]);
            i = k + nm[0].length; prevSig = 'a'; continue;
          }
          i = end; prevSig = 'a'; continue;
        }
        if (def.ctl.has(key)) { push('ctl', w); i = end; prevSig = 'a'; continue; }
        if (def.kw.has(key)) { push('kw', w); i = end; prevSig = 'a'; continue; }
        if (def.lit.has(key)) { push('lit', w); i = end; prevSig = 'a'; continue; }
        if (def.types.has(key) || def.types.has(w)) { push('type', w); i = end; prevSig = 'a'; continue; }
        if (def.builtins.has(key)) { push('builtin', w); i = end; prevSig = 'a'; continue; }
        const k = peekNonSpace(end);
        // 函数调用：名字后紧跟 "("；Rust 宏：名字后跟 "!"
        if (def.macroBang && code[k] === '!') { push('fn', w); i = end; prevSig = 'a'; continue; }
        if (code[k] === '(') { push('fn', w); i = end; prevSig = 'a'; continue; }
        // 成员访问 obj.method
        if (def.member && prevSig === '.') { push('prop', w); i = end; prevSig = 'a'; continue; }
        // 配置文件的 key: value
        if (def.yamlKey && code[k] === ':' && code[k + 1] !== ':' && prevSig !== ':') { push('prop', w); i = end; prevSig = 'a'; continue; }
        // 首字母大写的名字按类型/类着色
        if (def.capType && /^[A-Z][A-Za-z0-9_]*$/.test(w)) { push('type', w); i = end; prevSig = 'a'; continue; }
        push('', w); i = end; prevSig = 'a'; continue;
      }
      // 其余符号（括号、运算符、标点）保持正文色
      prevSig = ch;
      push('', ch);
      i++;
    }
    return out.join('');
  }

  // HTML / XML：标签名、属性名、属性值、注释
  function highlightMarkup(code) {
    let out = '';
    let i = 0;
    const n = code.length;
    while (i < n) {
      const lt = code.indexOf('<', i);
      if (lt < 0) { out += escapeHtml(code.slice(i)); break; }
      if (lt > i) out += escapeHtml(code.slice(i, lt));
      if (code.startsWith('<\!--', lt)) {
        let e = code.indexOf('--\>', lt + 4); e = e < 0 ? n : e + 3;
        out += '<span class="tok-com">' + escapeHtml(code.slice(lt, e)) + '</span>';
        i = e; continue;
      }
      if (code.startsWith('<!', lt)) {
        let e = code.indexOf('>', lt); e = e < 0 ? n : e + 1;
        out += '<span class="tok-meta">' + escapeHtml(code.slice(lt, e)) + '</span>';
        i = e; continue;
      }
      const m = /^<\/?([A-Za-z][\w:.-]*)/.exec(code.slice(lt, lt + 80));
      if (!m) { out += '&lt;'; i = lt + 1; continue; }
      out += '<span class="tok-op">' + escapeHtml(code.substr(lt, m[0].length - m[1].length)) + '</span>';
      out += '<span class="tok-kw">' + escapeHtml(m[1]) + '</span>';
      let j = lt + m[0].length;
      while (j < n) {
        const ch = code[j];
        if (ch === '>') { out += '&gt;'; j++; break; }
        if (ch === '/' && code[j + 1] === '>') { out += '/&gt;'; j += 2; break; }
        if (ch === '"' || ch === "'") {
          let e = j + 1;
          while (e < n && code[e] !== ch) { if (code[e] === '\\') e++; e++; }
          e = Math.min(n, e + 1);
          out += '<span class="tok-str">' + escapeHtml(code.slice(j, e)) + '</span>';
          j = e; continue;
        }
        if (/[A-Za-z_:@#]/.test(ch)) {
          let e = j;
          while (e < n && /[\w:.-]/.test(code[e])) e++;
          out += '<span class="tok-prop">' + escapeHtml(code.slice(j, e)) + '</span>';
          j = e; continue;
        }
        if (ch === '=') { out += '='; j++; continue; }
        let e = j;
        while (e < n && !/[>"'=\sA-Za-z_:@#]/.test(code[e]) && !(code[e] === '/' && code[e + 1] === '>')) e++;
        if (e === j) e = j + 1;
        out += escapeHtml(code.slice(j, e));
        j = e;
      }
      i = j;
    }
    return out;
  }

  // CSS：注释、字符串、at-rule、属性名、函数名、颜色/数值
  function highlightCss(code) {
    let out = '';
    let i = 0;
    const n = code.length;
    let depth = 0;
    while (i < n) {
      const ch = code[i];
      if (code.startsWith('/*', i)) {
        let e = code.indexOf('*/', i + 2); e = e < 0 ? n : e + 2;
        out += '<span class="tok-com">' + escapeHtml(code.slice(i, e)) + '</span>'; i = e; continue;
      }
      if (ch === '"' || ch === "'") {
        let e = i + 1;
        while (e < n && code[e] !== ch) { if (code[e] === '\\') e++; e++; }
        e = Math.min(n, e + 1);
        out += '<span class="tok-str">' + escapeHtml(code.slice(i, e)) + '</span>'; i = e; continue;
      }
      if (ch === '{') { depth++; out += '{'; i++; continue; }
      if (ch === '}') { depth = Math.max(0, depth - 1); out += '}'; i++; continue; }
      if (ch === '@') {
        const m = /^@[\w-]+/.exec(code.slice(i, i + 40));
        if (m) { out += '<span class="tok-kw">' + escapeHtml(m[0]) + '</span>'; i += m[0].length; continue; }
      }
      if (ch === '#' && /[0-9a-fA-F]/.test(code[i + 1] || '')) {
        const m = /^#[0-9a-fA-F]{3,8}\b/.exec(code.slice(i, i + 12));
        if (m) { out += '<span class="tok-num">' + escapeHtml(m[0]) + '</span>'; i += m[0].length; continue; }
      }
      if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(code[i + 1] || ''))) {
        const m = /^[0-9.]+(?:%|[a-zA-Z]+)?/.exec(code.slice(i, i + 30));
        if (m) { out += '<span class="tok-num">' + escapeHtml(m[0]) + '</span>'; i += m[0].length; continue; }
      }
      if (/[A-Za-z_-]/.test(ch)) {
        const m = /^-?[A-Za-z_][\w-]*/.exec(code.slice(i, i + 80));
        const w = m[0];
        let k = i + w.length;
        while (k < n && (code[k] === ' ' || code[k] === '\t')) k++;
        if (code[k] === '(') out += '<span class="tok-fn">' + escapeHtml(w) + '</span>';
        else if (depth > 0 && code[k] === ':') out += '<span class="tok-prop">' + escapeHtml(w) + '</span>';
        else if (depth === 0) out += '<span class="tok-type">' + escapeHtml(w) + '</span>';
        else out += '<span class="tok-builtin">' + escapeHtml(w) + '</span>';
        i += w.length; continue;
      }
      out += escapeHtml(ch); i++;
    }
    return out;
  }

  // Markdown 源码：标题、引用、列表符号、行内代码
  function highlightMarkdown(code) {
    function inlineMd(s) {
      return s.replace(/`([^`\n]+)`/g, '<span class="tok-str">`$1`</span>').replace(/\*\*([^*\n]+)\*\*/g, '<span class="tok-fn">**$1**</span>');
    }
    return code.split('\n').map(function (line) {
      let m = line.match(/^(\s*#{1,6}\s+)(.*)$/);
      if (m) return '<span class="tok-kw">' + escapeHtml(m[1]) + '</span>' + inlineMd(escapeHtml(m[2]));
      m = line.match(/^(\s*>\s?)(.*)$/);
      if (m) return '<span class="tok-com">' + escapeHtml(m[1]) + '</span>' + inlineMd(escapeHtml(m[2]));
      m = line.match(/^(\s*[-*+]\s+)(.*)$/);
      if (m) return '<span class="tok-ctl">' + escapeHtml(m[1]) + '</span>' + inlineMd(escapeHtml(m[2]));
      m = line.match(/^(\s*```.*)$/);
      if (m) return '<span class="tok-meta">' + escapeHtml(m[1]) + '</span>';
      return inlineMd(escapeHtml(line));
    }).join('\n');
  }

  // 语言留空或无法识别时，按代码特征粗略猜测
  function detectLanguage(code) {
    if (/^\s*</.test(code) && /<\/[A-Za-z]/.test(code)) return 'html';
    if (/^\s*\{[\s\S]*"\s*:/.test(code) || /^\s*\[[\s\S]*\{\s*"/.test(code)) return 'json';
    if (/\bfn\s+[A-Za-z_]\w*\s*\(|\blet\s+mut\b|\bimpl\b|println!|::</.test(code)) return 'rust';
    if (/\bdef\s+[A-Za-z_]\w*\s*\(|\bimport\s+[A-Za-z_]|elif\b|\bself\.|\bNone\b|print\s*\(/.test(code)) return 'python';
    if (/\bfunction\s+[A-Za-z_]*\s*\(|=>|\bconst\s+\w+\s*=|\blet\s+\w+\s*=|console\.log|===|require\(/.test(code)) return 'javascript';
    if (/\bSELECT\b[\s\S]+\bFROM\b|\bINSERT\s+INTO\b|\bCREATE\s+TABLE\b/i.test(code)) return 'sql';
    if (/\bpackage\s+main\b|\bfunc\s+\w+\(|:=/.test(code)) return 'go';
    if (/^\s*#!\/|^\s*(echo|cd|ls|cat|export|sudo|apt|npm|git|curl|chmod)\b/m.test(code)) return 'bash';
    if (/\b(public|private)\s+(static\s+)?\w+\s+\w+\s*\(|System\.out\b/.test(code)) return 'java';
    if (/#include\b|#define\b|std::|printf\s*\(/.test(code)) return 'cpp';
    if (/@media\b|@import\b|^[.#]?[\w-]+\s*\{[^}]*:[^}]*\}/m.test(code)) return 'css';
    if (/^\s*(-\s+\w+:|\w+:\s+\S)/m.test(code)) return 'yaml';
    return 'clike';
  }

  function highlightCode(raw, lang) {
    const code = (raw || '').replace(/\r\n?/g, '\n');
    if (!code) return '';
    const tail = code.endsWith('\n') ? '\u200b' : '';
    if (code.length > 80000) return escapeHtml(code) + tail;
    let key = String(lang || '').trim().toLowerCase();
    key = HL_ALIAS[key] || key;
    if (!key || key === 'auto') key = detectLanguage(code);
    let html;
    if (key === 'text' || key === 'plain') html = escapeHtml(code);
    else if (key === 'html' || key === 'xml') html = highlightMarkup(code);
    else if (key === 'css') html = highlightCss(code);
    else if (key === 'markdown') html = highlightMarkdown(code);
    else if (key === 'sql') html = highlightWithDef(code, hlPrepared('sql'));
    else html = highlightWithDef(code, hlPrepared(HL_DEFS[key] ? key : 'clike'));
    return html + tail;
  }

  // 生成代码块 DOM（语言栏 + 高亮/可编辑双层代码区 + 下方插入段落按钮）
  function codeBlockHtml(lang, code) {
    const l = escapeAttr(lang || '');
    // 以空行结尾时代码区末尾补零宽占位，使最后的空行可见（读取时会被剥离）
    const shown = code.endsWith('\n') ? code + '\u200b' : code;
    const body = shown === '' ? '\u200b' : escapeHtml(shown);
    const hl = highlightCode(code, lang || '');
    return '<div class="code-block" data-lang="' + l + '">' +
      '<div class="code-head" contenteditable="false">' +
        '<span class="code-tag">&lt;/&gt;</span>' +
        '<input class="code-lang" list="code-langs" spellcheck="false" placeholder="语言（如 rust）" value="' + l + '">' +
      '</div>' +
      '<pre><code class="code-input" contenteditable="true">' + body + '</code><code class="code-hl" contenteditable="false" aria-hidden="true">' + hl + '</code></pre>' +
      '<div class="code-foot" contenteditable="false">' +
        '<button class="code-add" type="button">＋ 在代码块下方插入段落</button>' +
      '</div>' +
    '</div>';
  }
  function makeCodeBlockDom(lang) {
    const wrap = document.createElement('div');
    wrap.innerHTML = codeBlockHtml(lang || '', '');
    return wrap.firstChild;
  }
  // 在光标处插入纯文本（代码区内换行/缩进专用，行为跨浏览器一致）
  function insertPlainText(text) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    range.deleteContents();
    const node = document.createTextNode(text);
    range.insertNode(node);
    // 光标必须落在新文本节点“内部末尾”，否则浏览器后续插入会被放到外层元素末尾
    range.setStart(node, node.nodeValue.length);
    range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
  }
  // 图片地址解析：![alt](src "title") / ![alt](<带空格路径>) / ![alt](a b.png)
  // 入参是已做 HTML 转义的文本；返回同样经过转义的 { src, title }
  function splitImgTarget(raw) {
    let t = String(raw || '').trim();
    if (t.startsWith('&lt;') && t.endsWith('&gt;')) return { src: t.slice(4, -4).trim(), title: '' };
    const m = t.match(/^(.*?)\s+(?:"([^"]*)"|'([^']*)')$/);
    if (m) return { src: m[1].trim(), title: (m[2] !== undefined ? m[2] : m[3]) || '' };
    return { src: t, title: '' };
  }
  // 解析 HTML <img ...> 标签属性（双引号/单引号/无引号均可），并解码常见实体
  function decodeHtmlAttr(v) {
    return String(v || '').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  }
  function parseHtmlImgAttrs(raw) {
    const attrs = {};
    const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
    let m;
    while ((m = re.exec(String(raw || '')))) {
      const v = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : m[4]);
      attrs[m[1].toLowerCase()] = decodeHtmlAttr(v);
    }
    return attrs;
  }
  // 图片显示宽度：只接受正数像素（width="400" / width="400px" / style="width:400px"）
  function parseImgWidthAttr(attrs) {
    let n = 0;
    const w = String((attrs && attrs.width) || '').trim();
    if (/^\d+(?:\.\d+)?(?:px)?$/i.test(w)) n = parseFloat(w);
    else if (attrs && attrs.style) {
      const sm = /(?:^|;)\s*width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(String(attrs.style));
      if (sm) n = parseFloat(sm[1]);
    }
    if (!(n > 0)) return '';
    return String(Math.max(16, Math.round(n)));
  }
  // HTML <img> 标签 -> 内部 img 节点（保留原始 src / alt / title / 宽度）
  function htmlImgTag(raw) {
    const a = parseHtmlImgAttrs(raw);
    const src = a.src || '';
    const alt = a.alt || '';
    const title = a.title || '';
    const width = parseImgWidthAttr(a);
    return '<img alt="' + escapeAttr(alt) + '" src="' + escapeAttr(src) + '" data-md-src="' + escapeAttr(src) +
      '" data-md-alt="' + escapeAttr(alt) + '"' + (title ? ' data-md-title="' + escapeAttr(title) + '"' : '') +
      (width ? ' data-md-width="' + width + '"' : '') + '>';
  }
  // 附件：按扩展名给出图标与类型标签
  function attachKindOf(name) {
    const e = String(name || '').split('.').pop().toLowerCase();
    if (e === 'pdf') return { icon: '📕', label: 'PDF 文档' };
    if (['doc', 'docx', 'rtf', 'txt', 'md', 'markdown', 'odt', 'pages'].includes(e)) return { icon: '📄', label: '文档' };
    if (['xls', 'xlsx', 'csv', 'tsv', 'ods', 'numbers'].includes(e)) return { icon: '📊', label: '表格' };
    if (['ppt', 'pptx', 'key', 'odp'].includes(e)) return { icon: '📽', label: '演示文稿' };
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(e)) return { icon: '🗜', label: '压缩包' };
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].includes(e)) return { icon: '🖼', label: '图片' };
    if (['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'].includes(e)) return { icon: '🎵', label: '音频' };
    if (['mp4', 'mov', 'avi', 'mkv', 'webm', 'wmv'].includes(e)) return { icon: '🎬', label: '视频' };
    if (['exe', 'msi', 'bat', 'cmd', 'ps1', 'sh', 'dll', 'app'].includes(e)) return { icon: '⚙', label: '程序' };
    return { icon: '📎', label: '附件' };
  }
  function formatAttachSize(n) {
    const v = Number(n);
    if (!(v > 0)) return '';
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    return (v / 1024 / 1024).toFixed(1) + ' MB';
  }
  // 附件卡片：[📎 文件名.ext](attachments/文件名.ext "1.2 KB")
  // data-md-text 保存原始 Markdown 写法，显示与保存都不丢失路径、标题、大小
  function attachCardHtml(labelRaw, targetRaw) {
    const parsed = splitImgTarget(targetRaw);
    const name = labelRaw || '';
    const src = parsed.src.replace(/"/g, '&quot;');
    const sizeLabel = parsed.title.replace(/"/g, '&quot;');
    const md = ('[📎 ' + labelRaw + '](' + targetRaw + ')').replace(/"/g, '&quot;');
    const kind = attachKindOf(name.replace(/&amp;/g, '&'));
    const meta = [sizeLabel, kind.label].filter(Boolean).join(' · ');
    return '<span class="attach-card" contenteditable="false" data-md-text="' + md +
      '" data-attach-src="' + src + '" data-attach-name="' + name.replace(/"/g, '&quot;') +
      '" data-attach-size="' + sizeLabel + '">' +
      '<span class="ac-ic">' + kind.icon + '</span>' +
      '<span class="ac-main"><span class="ac-name">' + name + '</span>' +
      (meta ? '<span class="ac-meta">' + meta + '</span>' : '') + '</span>' +
      '<span class="ac-actions"><a class="ac-btn ac-open" href="' + src + '" download="' + name.replace(/"/g, '&quot;') + '">打开</a>' +
      '<button class="ac-btn ac-save" type="button">另存</button></span></span>';
  }
  // 表格尺寸注释：<!-- kmark-table: cols=120,180; rows=36,32; width=540 -->
  // 注释对普通 Markdown 渲染器不可见，表格本体仍是标准 GFM，KMark 读回后还原列宽/行高/表宽
  function parseTableSizeList(s) {
    return String(s || '').split(',').map(x => Math.round(parseFloat(x))).filter(x => x > 0);
  }
  function parseTableSizeComment(body) {
    const out = { cols: [], rows: [], width: 0 };
    const parts = String(body || '').match(/(?:cols|rows|width)\s*=\s*[^;]+/g) || [];
    parts.forEach(function (part) {
      const kv = part.trim().match(/^(cols|rows|width)\s*=\s*(.+)$/);
      if (!kv) return;
      if (kv[1] === 'width') out.width = Math.round(parseFloat(kv[2])) || 0;
      else out[kv[1]] = parseTableSizeList(kv[2]);
    });
    return out;
  }
  function tableSizeAttrs(size) {
    let a = '';
    if (size.cols && size.cols.length) a += ' data-kmark-cols="' + size.cols.join(',') + '"';
    if (size.rows && size.rows.length) a += ' data-kmark-rows="' + size.rows.join(',') + '"';
    if (size.width > 0) a += ' data-kmark-width="' + size.width + '"';
    return a;
  }
  function tableSizeOf(el) {
    return {
      cols: parseTableSizeList(el.getAttribute('data-kmark-cols')),
      rows: parseTableSizeList(el.getAttribute('data-kmark-rows')),
      width: Math.round(parseFloat(el.getAttribute('data-kmark-width') || '0')) || 0
    };
  }

  // 行内解析：粗体/斜体/删除线/行内代码/链接/图片/附件（含 HTML <img ...> 写法）
  function inline(s) {
    // 行内代码、HTML <img> 与附件先抽出占位：代码里的符号不参与格式解析，标签不被转义
    const codes = [], rawImgs = [], rawAttach = [];
    s = String(s).replace(/`([^`]+)`/g, function (_, c) { codes.push(c); return '\u0003' + (codes.length - 1) + '\u0004'; });
    s = s.replace(/<img\b[^>]*>/gi, function (m) { rawImgs.push(m); return '\u0001' + (rawImgs.length - 1) + '\u0002'; });
    s = s.replace(/\[📎 ([^\]]+)\]\(([^)]+)\)/g, function (m, label, target) {
      rawAttach.push({ label: label, target: target });
      return '\u0005' + (rawAttach.length - 1) + '\u0006';
    });
    let out = escapeHtml(s);
    out = out.replace(/\u0003(\d+)\u0004/g, function (_, i) { return '<code>' + escapeHtml(codes[Number(i)]) + '</code>'; });
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, function (_, alt, target) {
      const parsed = splitImgTarget(target);
      const a = alt.replace(/"/g, '&quot;');
      const src = parsed.src.replace(/"/g, '&quot;');
      const title = parsed.title.replace(/"/g, '&quot;');
      // data-md-* 保存原始写法：显示时 src 换成本地可读的 data URL，保存时仍写回原路径/标题
      return '<img alt="' + a + '" src="' + src + '" data-md-src="' + src + '" data-md-alt="' + a + '"' +
        (title ? ' data-md-title="' + title + '"' : '') + '>';
    });
    out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
    out = out.replace(/\u0005(\d+)\u0006/g, function (_, i) { return attachCardHtml(rawAttach[Number(i)].label, rawAttach[Number(i)].target); });
    out = out.replace(/\u0001(\d+)\u0002/g, function (_, i) { return htmlImgTag(rawImgs[Number(i)]); });
    return out;
  }

  function markdownToHtml(md) {
    const lines = md.replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    let listType = null; // 'ul' | 'ol'
    let inCode = false, codeLang = '', codeBuf = [];
    let pendingTableSize = null;
    function closeList() { if (listType) { out.push('</' + listType + '>'); listType = null; } }

    while (i < lines.length) {
      const line = lines[i];
      if (pendingTableSize && !/^\s*$/.test(line) && !/^\s*<!--\s*kmark-table:/i.test(line) && !/^\s*\|.*\|\s*$/.test(line)) {
        pendingTableSize = null;
      }

      // 围栏代码块
      const fence = line.match(/^\s*```\s*(\w*)\s*$/);
      if (fence) {
        if (!inCode) {
          closeList();
          inCode = true; codeLang = fence[1] || ''; codeBuf = [];
        } else {
          out.push(codeBlockHtml(codeLang, codeBuf.join('\n')));
          inCode = false; codeBuf = [];
        }
        i++; continue;
      }
      if (inCode) { codeBuf.push(line); i++; continue; }

      // 空行
      if (/^\s*$/.test(line)) { closeList(); i++; continue; }

      // 标题
      let m = line.match(/^(#{1,6})\s+(.*)$/);
      if (m) {
        closeList();
        const lv = m[1].length;
        out.push('<h' + lv + '>' + inline(m[2]) + '</h' + lv + '>');
        i++; continue;
      }

      // 水平线
      if (/^\s*(---+|\*\*\*+|___+)\s*$/.test(line)) {
        closeList(); out.push('<hr>'); i++; continue;
      }

      // 内联 HTML 图片（调整过显示大小的图片保存为 <img ... width="400">，也兼容 <p><img ...></p>）
      m = line.match(/^\s*(?:<p\b[^>]*>\s*)?(<img\b[^>]*>)\s*(?:<\/p>)?\s*$/i);
      if (m) {
        closeList();
        out.push('<p>' + htmlImgTag(m[1]) + '</p>');
        i++; continue;
      }

      // 任务列表 - [ ] / - [x]
      m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.*)$/);
      if (m) {
        if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
        const checked = m[1].toLowerCase() === 'x' ? ' checked' : '';
        out.push('<li class="task"><input type="checkbox"' + checked + '>' + inline(m[2]) + '</li>');
        i++; continue;
      }

      // 无序列表
      m = line.match(/^\s*[-*+]\s+(.*)$/);
      if (m) {
        if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
        out.push('<li>' + inline(m[1]) + '</li>');
        i++; continue;
      }

      // 有序列表
      m = line.match(/^\s*\d+\.\s+(.*)$/);
      if (m) {
        if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; }
        out.push('<li>' + inline(m[1]) + '</li>');
        i++; continue;
      }

      // 引用
      m = line.match(/^>\s?(.*)$/);
      if (m) {
        closeList();
        // 合并连续引用行
        let quoteLines = [m[1]];
        i++;
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          quoteLines.push(lines[i].replace(/^>\s?/, '')); i++;
        }
        out.push('<blockquote>' + quoteLines.map(l => '<p>' + inline(l) + '</p>').join('') + '</blockquote>');
        continue;
      }

      // 表格尺寸注释（紧邻表格上方，允许中间隔空行）
      m = line.match(/^\s*<!--\s*kmark-table:\s*([^>]*?)-->\s*$/i);
      if (m) {
        closeList();
        pendingTableSize = parseTableSizeComment(m[1]);
        i++; continue;
      }

      // 表格
      if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        closeList();
        const header = line.split('|').slice(1, -1).map(x => x.trim());
        i += 2;
        const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
          rows.push(lines[i].split('|').slice(1, -1).map(x => x.trim()));
          i++;
        }
        const sizeAttr = pendingTableSize ? tableSizeAttrs(pendingTableSize) : '';
        pendingTableSize = null;
        let t = '<table' + sizeAttr + '><thead><tr>' + header.map(h => '<th>' + inline(h) + '</th>').join('') + '</tr></thead><tbody>';
        for (const r of rows) t += '<tr>' + r.map(c => '<td>' + inline(c) + '</td>').join('') + '</tr>';
        t += '</tbody></table>';
        out.push(t);
        continue;
      }

      // 普通段落：合并连续文本行
      closeList();
      let para = [line];
      i++;
      while (i < lines.length) {
        const nx = lines[i];
        if (/^\s*$/.test(nx) || /^#{1,6}\s/.test(nx) || /^[-*+]\s/.test(nx) ||
            /^\d+\.\s/.test(nx) || /^>\s?/.test(nx) || /^\s*```/.test(nx) ||
            /^\s*(---+|\*\*\*+|___+)\s*$/.test(nx) || /^\s*\|.*\|\s*$/.test(nx) ||
            /^\s*\[📎\s/.test(nx) || /^\s*<!--\s*kmark-table:/i.test(nx) ||
            /^\s*(?:<p\b[^>]*>\s*)?<img\b[^>]*>/i.test(nx)) break;
        para.push(nx); i++;
      }
      out.push('<p>' + para.map(inline).join('<br>') + '</p>');
    }
    closeList();
    if (inCode) out.push(codeBlockHtml(codeLang, codeBuf.join('\n')));
    return out.join('\n');
  }

  /* ============================================================
   * 第二部分：HTML -> Markdown 转换
   * ============================================================ */
  // 图片节点（含加载失败占位）还原为 Markdown：始终使用 data-md-* 里保存的原始写法
  function imgMdOf(node) {
    const alt = node.getAttribute('data-md-alt') || node.getAttribute('alt') || '';
    const src = node.getAttribute('data-md-src') || node.getAttribute('src') || '';
    const title = node.getAttribute('data-md-title') || '';
    const width = node.getAttribute('data-md-width') || '';
    if (/^\d+$/.test(width)) {
      // 拖动调整过显示大小：写成标准 HTML <img> 标签（Markdown 本身没有尺寸语法），读回时按原宽度显示
      return '<img src="' + escapeAttr(src) + '" alt="' + escapeAttr(alt) + '"' +
        (title ? ' title="' + escapeAttr(title) + '"' : '') + ' width="' + width + '">';
    }
    return '![' + alt + '](' + src + (title ? ' "' + title.replace(/"/g, '\\"') + '"' : '') + ')';
  }
  function htmlInline(el) {
    let s = '';
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) {
        s += node.nodeValue.replace(/\u200b/g, '');
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = node.tagName.toLowerCase();
        const inner = htmlInline(node);
        switch (tag) {
          case 'strong': case 'b': s += '**' + inner + '**'; break;
          case 'em': case 'i': s += '*' + inner + '*'; break;
          case 'del': case 's': s += '~~' + inner + '~~'; break;
          case 'code': s += '`' + inner + '`'; break;
          case 'a': s += '[' + inner + '](' + (node.getAttribute('href') || '') + ')'; break;
          case 'img': s += imgMdOf(node); break;
          case 'span':
            if (node.classList && node.classList.contains('attach-card')) {
              s += node.getAttribute('data-md-text') || ('[📎 ' + (node.getAttribute('data-attach-name') || '') + '](' + (node.getAttribute('data-attach-src') || '') + ')');
            } else if (node.classList && node.classList.contains('img-fallback')) s += imgMdOf(node);
            else s += inner;
            break;
          case 'br': s += '\n'; break;
          default: s += inner;
        }
      }
    }
    return s;
  }

  function nodeToMarkdown(el) {
    const tag = el.tagName.toLowerCase();
    switch (tag) {
      case 'h1': case 'h2': case 'h3': case 'h4': case 'h5': case 'h6': {
        const lv = parseInt(tag[1], 10);
        return '#'.repeat(lv) + ' ' + htmlInline(el);
      }
      case 'p': {
        if (el.querySelector('img') && el.childNodes.length === 1) return htmlInline(el);
        const txt = htmlInline(el).replace(/\u200b/g, '');
        // 空段落（仅占位 <br>）不产出 Markdown，避免写出多余的空白行
        if (txt.replace(/\n/g, '') === '') return '';
        return txt.replace(/\n/g, '  \n');
      }
      case 'ul': case 'ol': {
        const lines = [];
        Array.from(el.children).forEach((li, idx) => {
          if (li.tagName.toLowerCase() !== 'li') return;
          const cb = li.querySelector('input[type=checkbox]');
          if (cb) {
            const text = htmlInline(li).replace(/^\s*/, '');
            lines.push('- [' + (cb.checked ? 'x' : ' ') + '] ' + text);
          } else {
            const prefix = tag === 'ul' ? '- ' : (idx + 1) + '. ';
            lines.push(prefix + htmlInline(li));
          }
        });
        return lines.join('\n');
      }
      case 'blockquote': {
        return Array.from(el.children).map(p => '> ' + htmlInline(p)).join('\n');
      }
      case 'pre': {
        const lang = el.getAttribute('data-lang') || '';
        const code = el.textContent;
        return '```' + lang + '\n' + code + '\n```';
      }
      case 'div': {
        if (!el.classList.contains('code-block')) return htmlInline(el);
        const inp = el.querySelector('input.code-lang');
        const lang = (inp ? inp.value : (el.getAttribute('data-lang') || '')).trim().replace(/[^\w+#.-]/g, '');
        const codeEl = codeInputOf(el);
        let code = codeTextOf(codeEl);
        // 纯文本重绘时行尾换行会补一个零宽占位，已由 codeTextOf 剥离；
        // 若代码以空行结尾，保留用户输入的换行数，不额外裁切
        if (code === '') return '```' + lang + '\n```';
        return '```' + lang + '\n' + code + '\n```';
      }
      case 'hr': return '---';
      case 'table': {
        // 单元格文本：空单元格（<br> 占位）输出空串；格内换行输出 <br>，保持表格结构
        const cellMd = x => {
          let s = htmlInline(x).replace(/\u200b/g, '');
          if (s.replace(/\n/g, '').trim() === '') return '';
          s = s.replace(/^\n+/, '').replace(/\n+$/, '');
          return s.replace(/\n/g, '<br>').trim();
        };
        const rows = [];
        const head = el.querySelector('thead');
        if (head) {
          const ths = Array.from(head.querySelectorAll('th')).map(cellMd);
          rows.push('| ' + ths.join(' | ') + ' |');
          rows.push('| ' + ths.map(() => '---').join(' | ') + ' |');
        }
        const body = el.querySelector('tbody');
        if (body) {
          Array.from(body.querySelectorAll('tr')).forEach(tr => {
            const tds = Array.from(tr.querySelectorAll('td')).map(cellMd);
            rows.push('| ' + tds.join(' | ') + ' |');
          });
        }
        // 拖拽调整过尺寸的表格，在表格上方写一行尺寸注释（普通 Markdown 渲染器会忽略）
        const sz = tableSizeOf(el);
        let sizeLine = '';
        if (sz.cols.length || sz.rows.length) {
          const parts = [];
          if (sz.cols.length) parts.push('cols=' + sz.cols.join(','));
          if (sz.rows.length) parts.push('rows=' + sz.rows.join(','));
          if (sz.width > 0) parts.push('width=' + sz.width);
          sizeLine = '<!-- kmark-table: ' + parts.join('; ') + ' -->\n';
        }
        return sizeLine + rows.join('\n');
      }
      default: return htmlInline(el);
    }
  }

  function getMarkdown() {
    const parts = [];
    Array.from(editor.children).forEach(el => {
      const md = nodeToMarkdown(el);
      if (md !== '') parts.push(md);
    });
    return parts.join('\n\n');
  }

  function setMarkdown(md, file) {
    currentFile = file || '';
    deselectImage();
    editor.innerHTML = markdownToHtml(md || '');
    applyImgWidths(editor);
    applyTableSizes(editor);
    ensureEmptyParagraph();
    hydrateImages(editor);
    updateEmptyState();
    buildOutline();
    clearDirty();
    if (typeof highlightCurrentFile === 'function') highlightCurrentFile();
    if (typeof revealActiveFile === 'function') revealActiveFile();
    if (typeof syncDocStatus === 'function') syncDocStatus();
    if (typeof resetUndo === 'function') resetUndo();
  }

  /* ---------- 图片加载 ----------
   * 页面运行在 about:blank 源下，相对路径 / file:// 无法直接加载：
   * 本地图片交给宿主读成 data URL；远程图片先由 WebView 直连，失败再由宿主 curl 兜底。
   * 展示用 data URL 只放在 src 上，Markdown 原始地址始终保存在 data-md-src。
   */
  const imgCache = new Map();      // key(file + src) -> 宿主返回结果
  const imgWaiters = new Map();    // reqId -> [{ img, src }]
  const imgReqInfo = new Map();    // reqId -> cache key
  let imgReqSeq = 1;

  function imgKey(file, src) { return String(file || '') + '\u0000' + String(src || ''); }
  function isRemoteImgSrc(src) { return /^https?:/i.test(src); }

  // 把 data-md-width 记下的显示宽度应用到图片节点（未调整过的不设置，保持自然尺寸）
  function applyImgWidths(root) {
    if (!root || !root.querySelectorAll) return;
    root.querySelectorAll('img[data-md-width]').forEach(function (img) {
      const w = parseInt(img.getAttribute('data-md-width'), 10);
      if (w > 0) { img.style.width = w + 'px'; img.style.height = 'auto'; }
    });
  }

  function makeImgFallback(alt, src, error, title, width) {
    const el = document.createElement('span');
    el.className = 'img-fallback';
    el.setAttribute('contenteditable', 'false');
    el.setAttribute('data-md-src', src || '');
    el.setAttribute('data-md-alt', alt || '');
    if (title) el.setAttribute('data-md-title', title);
    if (width) el.setAttribute('data-md-width', width);
    el.title = '图片无法加载：' + (src || '') + (error ? '\n' + error : '');
    const ic = document.createElement('span'); ic.className = 'img-fallback-ic'; ic.textContent = '⚠';
    const main = document.createElement('span'); main.className = 'img-fallback-main';
    const t = document.createElement('span'); t.className = 'img-fallback-title'; t.textContent = '图片无法加载';
    const pth = document.createElement('span'); pth.className = 'img-fallback-src';
    pth.textContent = (src || '') + (error ? ' · ' + error : '');
    main.appendChild(t); main.appendChild(pth);
    el.appendChild(ic); el.appendChild(main);
    return el;
  }

  function applyImageToDom(img, info) {
    if (!img || !img.isConnected) return;
    const alt = img.getAttribute('data-md-alt') || img.getAttribute('alt') || '';
    if (info && info.ok && info.dataUrl) {
      img.setAttribute('data-img-state', 'ok');
      img.removeAttribute('data-img-error');
      img.alt = alt;
      img.src = info.dataUrl;
      img.title = img.getAttribute('data-md-src') || '';
      if (selectedImg === img) syncImageTools();
      return;
    }
    const err = (info && info.error) || '加载失败';
    const src = img.getAttribute('data-md-src') || img.getAttribute('src') || '';
    const title = img.getAttribute('data-md-title') || '';
    const width = img.getAttribute('data-md-width') || '';
    const fb = makeImgFallback(alt, src, err, title, width);
    if (img.parentNode) img.parentNode.replaceChild(fb, img);
    if (selectedImg === img) deselectImage();
  }

  function requestImage(img, src, file, kind) {
    const key = imgKey(file, src);
    const cached = imgCache.get(key);
    if (cached) { applyImageToDom(img, cached); return; }
    const reqId = imgReqSeq++;
    imgReqInfo.set(reqId, key);
    imgWaiters.set(reqId, [{ img: img, src: src }]);
    img.setAttribute('data-img-req', String(reqId));
    if (kind === 'remote') bridge('fetchImage', { id: reqId, src: src });
    else bridge('readImage', { id: reqId, src: src, file: file || '' });
  }

  function handleImageData(data) {
    const id = Number(data.id) || 0;
    const key = imgReqInfo.get(id);
    imgReqInfo.delete(id);
    const waiters = imgWaiters.get(id) || [];
    imgWaiters.delete(id);
    if (key) imgCache.set(key, data);
    waiters.forEach(function (w) {
      if (w.img && w.img.isConnected && w.img.getAttribute('data-md-src') === w.src) applyImageToDom(w.img, data);
    });
  }

  function hydrateImages(root) {
    if (!root || !root.querySelectorAll) return;
    const file = currentFile || '';
    applyImgWidths(root);
    root.querySelectorAll('img').forEach(function (img) {
      img.draggable = false;
      if (img.getAttribute('data-img-hydrated') === '1' || img.getAttribute('data-img-state') === 'ok') return;
      const mdSrc = img.getAttribute('data-md-src') || img.getAttribute('src') || '';
      const alt = img.getAttribute('data-md-alt') || img.getAttribute('alt') || '';
      img.setAttribute('data-img-hydrated', '1');
      img.setAttribute('data-md-src', mdSrc);
      img.setAttribute('data-md-alt', alt);
      img.setAttribute('data-img-state', 'loading');
      img.alt = alt ? alt + '（加载中…）' : '图片加载中…';
      img.removeAttribute('src');
      if (!mdSrc) { applyImageToDom(img, { ok: false, error: '图片地址为空' }); return; }
      if (/^data:/i.test(mdSrc)) {
        img.src = mdSrc; img.alt = alt;
        img.setAttribute('data-img-state', 'ok');
        return;
      }
      if (isRemoteImgSrc(mdSrc)) {
        img.referrerPolicy = 'no-referrer';
        img.onload = function () {
          img.onload = null; img.onerror = null;
          img.alt = alt;
          img.setAttribute('data-img-state', 'ok');
          if (selectedImg === img) syncImageTools();
        };
        img.onerror = function () {
          img.onerror = null;
          if (img.getAttribute('data-img-remote-tried') === '1') {
            applyImageToDom(img, { ok: false, error: '网络图片加载失败' });
            return;
          }
          img.setAttribute('data-img-remote-tried', '1');
          img.removeAttribute('src');
          requestImage(img, mdSrc, file, 'remote');
        };
        img.src = mdSrc;
        return;
      }
      requestImage(img, mdSrc, file, 'local');
    });
  }

  // 通过「格式 → 图片…」或 Ctrl+Shift+I 选择图片文件插入
  function insertImageCmd() { bridge('pickImage', { file: currentFile || '' }); }

  function handlePickedImage(data) {
    if (!data || !data.ok || !data.src) {
      if (data && data.error) toast(data.error);
      return;
    }
    const alt = data.alt || '';
    const img = document.createElement('img');
    img.setAttribute('alt', alt);
    img.setAttribute('data-md-alt', alt);
    img.setAttribute('data-md-src', data.src);
    img.setAttribute('data-img-hydrated', '1');
    img.draggable = false;
    img.referrerPolicy = 'no-referrer';
    if (data.dataUrl) {
      img.src = data.dataUrl;
      img.setAttribute('data-img-state', 'ok');
      img.title = data.src;
    } else {
      img.setAttribute('data-img-state', 'loading');
      img.alt = alt ? alt + '（加载中…）' : '图片加载中…';
      requestImage(img, data.src, currentFile || '', 'local');
    }
    const top = currentTopBlock();
    const p = document.createElement('p');
    p.appendChild(img);
    const placeholderOnly = top && top.parentElement === editor && top.tagName === 'P' &&
      editor.children.length === 1 && !contentHasAnything(top);
    if (placeholderOnly) editor.replaceChild(p, top);
    else if (top && top.parentElement === editor) editor.insertBefore(p, top.nextSibling);
    else editor.appendChild(p);
    // 图片之后留一个空段落方便继续输入（空段落不会写进 Markdown）
    let after = p.nextSibling;
    if (!after) {
      after = document.createElement('p'); after.innerHTML = '<br>';
      editor.appendChild(after);
    }
    placeCaretAtStart(after);
    updateEmptyState();
    buildOutline();
    refreshMenus();
    markDirty();
    toast('已插入图片：' + (data.name || data.src));
  }

  /* ---------- 附件：内容中挂载任意文件 ----------
   * 宿主把文件复制到当前文档同目录的 attachments/，回传相对路径；
   * 正文里写成 [📎 文件名.ext](attachments/文件名.ext "1.2 KB")，渲染为附件卡片。
   */
  let selectedAttach = null;

  // 通过「格式 → 附件…」或 Ctrl+Shift+A 选择文件
  function insertAttachmentCmd() { bridge('pickAttachment', { file: currentFile || '' }); }

  function handlePickedAttachment(data) {
    if (!data || !data.ok || !data.src) {
      if (data && data.error) toast(data.error);
      return;
    }
    const name = String(data.name || data.src.split('/').pop() || '附件').replace(/[\[\]]/g, '_');
    const sizeLabel = formatAttachSize(data.size);
    const md = '[📎 ' + name + '](' + data.src + (sizeLabel ? ' "' + sizeLabel + '"' : '') + ')';
    const holder = document.createElement('p');
    holder.innerHTML = inline(md);
    const card = holder.querySelector('.attach-card');
    if (!card) return;
    const top = currentTopBlock();
    const p = document.createElement('p');
    p.appendChild(card);
    const placeholderOnly = top && top.parentElement === editor && top.tagName === 'P' &&
      editor.children.length === 1 && !contentHasAnything(top);
    if (placeholderOnly) editor.replaceChild(p, top);
    else if (top && top.parentElement === editor) editor.insertBefore(p, top.nextSibling);
    else editor.appendChild(p);
    let after = p.nextSibling;
    if (!after) {
      after = document.createElement('p'); after.innerHTML = '<br>';
      editor.appendChild(after);
    }
    placeCaretAtStart(after);
    updateEmptyState();
    buildOutline();
    refreshMenus();
    markDirty();
    toast('已挂载附件：' + (data.name || name));
  }

  function selectAttach(el) {
    if (!el || !el.isConnected) return;
    deselectAttach();
    selectedAttach = el;
    el.classList.add('attach-selected');
  }
  function deselectAttach() {
    if (selectedAttach) { selectedAttach.classList.remove('attach-selected'); selectedAttach = null; }
  }
  function removeSelectedAttach() {
    const el = selectedAttach;
    if (!el || !el.isConnected) { deselectAttach(); return; }
    const p = el.closest('p');
    deselectAttach();
    el.remove();
    if (p && p.isConnected && p.childNodes.length === 0) p.remove();
    ensureEmptyParagraph();
    updateEmptyState();
    markDirty();
  }
  function openAttach(card) {
    if (!card) return;
    bridge('openAttachment', { src: card.getAttribute('data-attach-src') || '', file: currentFile || '' });
  }
  function saveAttach(card) {
    if (!card) return;
    bridge('saveAttachment', { src: card.getAttribute('data-attach-src') || '', file: currentFile || '' });
  }

  /* ---------- 附件的复制 / 剪切 / 粘贴 ----------
   * 复制：宿主把附件真实文件（CF_HDROP）连同卡片 Markdown 一起写入系统剪贴板，
   *       粘到资源管理器 / 聊天窗口就是原文件，粘回 KMark 仍是附件卡片。
   * 粘贴：同一文档内直接复用 attachments/ 里的文件；粘到其它文档时由宿主把文件复制进
   *       新文档的 attachments/（跨文档不丢附件）。也支持粘贴资源管理器里复制的文件。
   */
  const ATTACH_MD_RE = /^\[📎\s*([^\]\n]+)\]\(([^)\n]+?)(?:\s+"([^"\n]*)")?\)$/;
  function parseAttachMd(text) {
    const s = String(text == null ? '' : text).replace(/\r\n?/g, '\n').trim();
    if (!s || s.indexOf('\n') !== -1) return null;
    const m = ATTACH_MD_RE.exec(s);
    if (!m) return null;
    return { md: s, name: m[1], src: m[2], size: m[3] || '' };
  }
  function attachMdOf(el) {
    return el.getAttribute('data-md-text') || ('[📎 ' + (el.getAttribute('data-attach-name') || '') + '](' + (el.getAttribute('data-attach-src') || '') + ')');
  }
  let cutAttachPending = null;
  function copySelectedAttach(op) {
    const el = selectedAttach;
    if (!el || !el.isConnected) return false;
    if (op === 'cut') cutAttachPending = el;
    bridge('copyAttachment', {
      src: el.getAttribute('data-attach-src') || '', md: attachMdOf(el),
      op: op === 'cut' ? 'cut' : 'copy', file: currentFile || ''
    });
    return true;
  }
  function handleAttachmentCopied(data) {
    if (!data || !data.ok) {
      cutAttachPending = null;
      if (data && data.error) toast(data.error);
      return;
    }
    if (data.cut) {
      const el = cutAttachPending;
      cutAttachPending = null;
      if (el && el.isConnected) { selectAttach(el); removeSelectedAttach(); }
      toast('已剪切附件');
    } else {
      toast('已复制附件，可粘贴到其它文档或资源管理器');
    }
  }
  // 宿主回执：附件卡片按 Markdown 文本粘贴时，找不到文件就原样按文本粘贴
  function handlePasteAttachmentReply(data) {
    if (!data) return;
    if (data.ok) { handlePickedAttachment(data); return; }
    if (data.error) toast(data.error);
    if (typeof data.text === 'string' && data.text) insertPlainPastedText(data.text);
  }
  // 未保存文档的附件先由宿主暂存，保存时若目标 attachments/ 里已有同名不同内容的文件，
  // 宿主会改名（如 "合同 (2).txt"）并回传 renames：同步卡片上的路径，后续打开/复制仍指向正确文件
  function applySavedRenames(renames) {
    const map = {};
    (renames || []).forEach(function (r) { if (r && r.from && r.to) map[r.from] = r.to; });
    if (!Object.keys(map).length) return;
    editor.querySelectorAll('.attach-card').forEach(function (card) {
      const cur = card.getAttribute('data-attach-src') || '';
      const next = map[cur];
      if (!next) return;
      card.setAttribute('data-attach-src', next);
      const md = card.getAttribute('data-md-text') || '';
      if (md) card.setAttribute('data-md-text', md.replace('](' + cur, '](' + next));
    });
  }
  /* ---------- 格式化粘贴：Markdown 文本 / 富文本 HTML -> 编辑器块 ----------
   * 粘贴的纯文本若含 Markdown 语法（## 标题、**粗体**、- 列表、代码块、表格…），
   * 或被复制的 HTML 带有格式（标题、粗体、链接、列表、表格…），就按格式还原成编辑器里的块；
   * 普通文本仍按纯文本插入；代码区与表格单元格维持原样（只粘纯文本）。
   */
  const PASTE_BLOCK_TAGS = new Set(['p','div','h1','h2','h3','h4','h5','h6','ul','ol','li','blockquote','pre',
    'table','thead','tbody','tfoot','tr','td','th','hr','section','article','main','header','footer',
    'aside','nav','figure','figcaption','address','dl','dt','dd','center','form','fieldset']);

  // 纯文本是否带 KMark 支持的 Markdown 语法（只认编辑器能还原的写法，避免误伤普通文本）
  function looksLikeMarkdown(text) {
    const s = String(text || '').replace(/\r\n?/g, '\n');
    if (!s.trim()) return false;
    const lines = s.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (/^\s{0,3}#{1,6}\s+\S/.test(ln)) return true;
      if (/^\s{0,3}>\s?\S/.test(ln)) return true;
      if (/^\s{0,3}[-*+]\s+\[[ xX]\]\s+\S/.test(ln)) return true;
      if (/^\s{0,3}[-*+]\s+\S/.test(ln)) return true;
      if (/^\s{0,3}\d+\.\s+\S/.test(ln)) return true;
      if (/^\s*```/.test(ln)) return true;
      if (/^\s{0,3}(---+|\*\*\*+|___+)\s*$/.test(ln)) return true;
      if (/^\s*\|.*\|\s*$/.test(ln) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) return true;
    }
    if (/\*\*[^*\n]+\*\*/.test(s)) return true;
    if (/~~[^~\n]+~~/.test(s)) return true;
    if (/`[^`\n]+`/.test(s)) return true;
    if (/!?\[[^\]\n]+\]\([^)\n]+\)/.test(s)) return true;
    if (/(^|[^*\w])\*[^*\s*][^*\n]*\*([^*\w]|$)/.test(s)) return true;
    return false;
  }

  // Markdown 文本 -> 顶层块节点（复用 markdownToHtml 解析，保证与打开文件时的 DOM 结构一致）
  function markdownNodesOf(text) {
    const holder = document.createElement('div');
    holder.innerHTML = markdownToHtml(String(text || '').replace(/\r\n?/g, '\n'));
    const out = [];
    Array.from(holder.childNodes).forEach(function (n) {
      if (n.nodeType === Node.TEXT_NODE) {
        if (n.nodeValue.trim() !== '') {
          const p = document.createElement('p');
          p.textContent = n.nodeValue;
          out.push(p);
        }
      } else if (n.nodeType === Node.ELEMENT_NODE) out.push(n);
    });
    return out;
  }

  function pasteBlockHasContent(el) {
    if (!el) return false;
    const txt = String(el.textContent || '').replace(/\u200b/g, '').trim();
    return txt !== '' || !!el.querySelector('img,.img-fallback,.attach-card');
  }

  // 清洗后的 HTML 节点是否真的带格式（决定优先走 HTML 还是退回按 Markdown 文本解析）
  function nodesHaveFormatting(nodes) {
    if (!nodes || !nodes.length) return false;
    if (nodes.length > 1) return true;
    const only = nodes[0];
    if (only.nodeType !== Node.ELEMENT_NODE || only.tagName !== 'P') return true;
    return !!only.querySelector('strong,em,del,code,a,img');
  }

  function inlineStyleFlags(el) {
    const out = {};
    let s = '';
    try { s = String(el.getAttribute('style') || '').toLowerCase(); } catch (_) { return out; }
    if (!s) return out;
    const fw = /font-weight\s*:\s*([^;]+)/.exec(s);
    if (fw) {
      const v = fw[1].trim();
      if (v === 'bold' || v === 'bolder' || /^[6-9]00$/.test(v)) out.bold = true;
      else if (v === 'normal' || v === 'lighter' || /^[1-4]00$/.test(v)) out.bold = false;
    }
    if (/font-style\s*:\s*(italic|oblique)/.test(s)) out.italic = true;
    if (/text-decoration[^;]*line-through/.test(s)) out.strike = true;
    return out;
  }
  function sanitizePastedHref(href) {
    const h = String(href || '').trim();
    if (!h) return '';
    if (/^(https?:|mailto:|tel:|#)/i.test(h)) return h;
    if (h.startsWith('//')) return 'https:' + h;
    if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return '';
    return h;
  }
  function sanitizePastedImg(el) {
    const mdSrc = String(el.getAttribute('data-md-src') || '').trim();
    const rawSrc = String(el.getAttribute('src') || '').trim();
    let src = '';
    if (mdSrc) {
      if (/^(https?:|data:image\/)/i.test(mdSrc) || !/^[a-z][a-z0-9+.-]*:/i.test(mdSrc)) src = mdSrc;
    } else if (/^(https?:|data:image\/)/i.test(rawSrc)) src = rawSrc;
    if (!src) return null;
    const alt = el.getAttribute('data-md-alt') || el.getAttribute('alt') || '';
    const img = document.createElement('img');
    img.setAttribute('alt', alt);
    img.setAttribute('data-md-alt', alt);
    img.setAttribute('data-md-src', src);
    const title = el.getAttribute('data-md-title') || el.getAttribute('title') || '';
    if (title) img.setAttribute('data-md-title', title);
    const w = parseImgWidthAttr({ width: el.getAttribute('data-md-width') || el.getAttribute('width') || '', style: el.getAttribute('style') || '' });
    if (w) img.setAttribute('data-md-width', w);
    return img;
  }
  function attachMdFromCardEl(el) {
    const direct = el.getAttribute('data-md-text') || '';
    if (direct) return direct;
    const nm = el.getAttribute('data-attach-name') || '';
    const sr = el.getAttribute('data-attach-src') || '';
    const sz = el.getAttribute('data-attach-size') || '';
    return (nm && sr) ? ('[📎 ' + nm + '](' + sr + (sz ? ' "' + sz + '"' : '') + ')') : '';
  }
  // 行内清洗：只保留 KMark 支持的强调 / 行内代码 / 链接 / 图片 / 附件卡片；样式化的 span 折算成语义标签
  function sanitizePastedInline(src, target, fmt) {
    fmt = fmt || { bold: false, italic: false, strike: false };
    Array.from(src.childNodes).forEach(function (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        const t = String(node.nodeValue || '').replace(/\u200b/g, '').replace(/\s+/g, ' ');
        if (t) target.appendChild(document.createTextNode(t));
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (/^(script|style|noscript|template|meta|link|title|head|svg|canvas|iframe|object|embed|video|audio|input|select|textarea|button)$/.test(tag)) return;
      if (el.classList && (el.classList.contains('code-hl') || el.classList.contains('img-fallback'))) return;
      if (el.classList && el.classList.contains('attach-card')) {
        const md = attachMdFromCardEl(el);
        if (md && parseAttachMd(md)) {
          const holder = document.createElement('span');
          holder.innerHTML = inline(md);
          const card = holder.querySelector('.attach-card');
          if (card) { target.appendChild(card); return; }
        }
        if (md) target.appendChild(document.createTextNode(md));
        return;
      }
      if (tag === 'br') { target.appendChild(document.createElement('br')); return; }
      if (tag === 'img') {
        const img = sanitizePastedImg(el);
        if (img) target.appendChild(img);
        return;
      }
      if (tag === 'code' || tag === 'kbd' || tag === 'samp' || tag === 'tt') {
        const text = String(el.textContent || '').replace(/\u200b/g, '');
        if (text) {
          const c = document.createElement('code');
          c.textContent = text;
          target.appendChild(c);
        }
        return;
      }
      if (tag === 'a') {
        const href = sanitizePastedHref(el.getAttribute('href'));
        const a = document.createElement(href ? 'a' : 'span');
        if (href) a.setAttribute('href', href);
        sanitizePastedInline(el, a, fmt);
        if (a.childNodes.length) target.appendChild(a);
        return;
      }
      const st = inlineStyleFlags(el);
      let bold = /^(b|strong)$/.test(tag) ? true : undefined;
      let italic = /^(em|i)$/.test(tag) ? true : undefined;
      let strike = /^(del|s|strike)$/.test(tag) ? true : undefined;
      if (st.bold !== undefined) bold = st.bold;
      if (st.italic) italic = true;
      if (st.strike) strike = true;
      // 行内上下文里遇到块标签（表格单元格里的 <p>、嵌套 <div> 等）：展开为行内内容，块与块之间补 <br>
      if (PASTE_BLOCK_TAGS.has(tag)) {
        sanitizePastedInline(el, target, fmt);
        if (el.nextElementSibling) target.appendChild(document.createElement('br'));
        return;
      }
      const wraps = [];
      if (bold === true && !fmt.bold) wraps.push('strong');
      if (italic === true && !fmt.italic) wraps.push('em');
      if (strike === true && !fmt.strike) wraps.push('del');
      const nextFmt = { bold: fmt.bold || bold === true, italic: fmt.italic || italic === true, strike: fmt.strike || strike === true };
      let host = target, outer = null;
      if (wraps.length) {
        outer = document.createElement(wraps[0]);
        let cur = outer;
        for (let i = 1; i < wraps.length; i++) { const w = document.createElement(wraps[i]); cur.appendChild(w); cur = w; }
        host = cur;
      }
      sanitizePastedInline(el, host, nextFmt);
      if (outer && outer.childNodes.length) target.appendChild(outer);
    });
  }
  function trimInlineEdges(el) {
    if (!el) return;
    let i = 0;
    while (i < el.childNodes.length) {
      const n = el.childNodes[i];
      if (n.nodeType !== Node.TEXT_NODE) break;
      n.nodeValue = n.nodeValue.replace(/^[\s\u200b]+/, '');
      if (n.nodeValue === '') { n.remove(); continue; }
      break;
    }
    // 任务列表的 checkbox 在首位：跳过它再修剪一次行首空白
    if (el.firstChild && el.firstChild.nodeType === Node.ELEMENT_NODE && el.firstChild.tagName === 'INPUT') {
      const nx = el.firstChild.nextSibling;
      if (nx && nx.nodeType === Node.TEXT_NODE) {
        nx.nodeValue = nx.nodeValue.replace(/^[\s\u200b]+/, '');
        if (nx.nodeValue === '') nx.remove();
      }
    }
    let j = el.childNodes.length - 1;
    while (j >= 0) {
      const n = el.childNodes[j];
      if (n.nodeType !== Node.TEXT_NODE) break;
      n.nodeValue = n.nodeValue.replace(/[\s\u200b]+$/, '');
      if (n.nodeValue === '') { n.remove(); j--; continue; }
      break;
    }
  }
  function containerHasBlockChild(el) {
    const kids = Array.from(el.children || []);
    for (let i = 0; i < kids.length; i++) {
      if (PASTE_BLOCK_TAGS.has(kids[i].tagName.toLowerCase())) return true;
    }
    return false;
  }
  function collectPastedListItems(el, list) {
    Array.from(el.children || []).forEach(function (li) {
      const tg = li.tagName.toLowerCase();
      if (tg !== 'li') {
        if (tg === 'ul' || tg === 'ol') collectPastedListItems(li, list);
        return;
      }
      let checkbox = null;
      Array.from(li.children).forEach(function (c) {
        if (!checkbox && c.tagName === 'INPUT' && (c.getAttribute('type') || '').toLowerCase() === 'checkbox') checkbox = c;
      });
      const frag = document.createDocumentFragment();
      Array.from(li.childNodes).forEach(function (c) {
        if (c.nodeType === Node.ELEMENT_NODE) {
          const ct = c.tagName.toLowerCase();
          if (ct === 'ul' || ct === 'ol') return;
          if (ct === 'input' && (c.getAttribute('type') || '').toLowerCase() === 'checkbox') return;
        }
        frag.appendChild(c.cloneNode(true));
      });
      const item = document.createElement('li');
      if (checkbox) {
        item.className = 'task';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        if (checkbox.checked || checkbox.hasAttribute('checked')) cb.setAttribute('checked', '');
        item.appendChild(cb);
      }
      sanitizePastedInline(frag, item, {});
      trimInlineEdges(item);
      if (pasteBlockHasContent(item) || checkbox) list.appendChild(item);
      // 嵌套列表拍平成同级项（KMark 的 Markdown 列表只支持单层）
      Array.from(li.children).forEach(function (c) {
        const ct = c.tagName.toLowerCase();
        if (ct === 'ul' || ct === 'ol') collectPastedListItems(c, list);
      });
    });
  }
  function sanitizePastedTable(el) {
    const srcRows = [];
    (function collect(node) {
      Array.from(node.children || []).forEach(function (c) {
        const tg = c.tagName.toLowerCase();
        if (tg === 'tr') srcRows.push(c);
        else if (tg === 'thead' || tg === 'tbody' || tg === 'tfoot') collect(c);
      });
    })(el);
    const built = [];
    srcRows.forEach(function (tr) {
      const cells = Array.from(tr.children).filter(function (c) {
        const t = c.tagName.toLowerCase();
        return t === 'td' || t === 'th';
      });
      if (!cells.length) return;
      const trOut = document.createElement('tr');
      cells.forEach(function (cell) {
        const c = document.createElement(built.length === 0 ? 'th' : 'td');
        sanitizePastedInline(cell, c, {});
        trimInlineEdges(c);
        trOut.appendChild(c);
      });
      built.push(trOut);
    });
    if (!built.length) return null;
    const cols = built.reduce(function (m, tr) { return Math.max(m, tr.children.length); }, 0);
    built.forEach(function (tr, i) {
      const cellTag = i === 0 ? 'th' : 'td';
      while (tr.children.length < cols) tr.appendChild(document.createElement(cellTag));
      while (tr.children.length > cols) tr.removeChild(tr.lastElementChild);
    });
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const tbody = document.createElement('tbody');
    built.forEach(function (tr, i) { (i === 0 ? thead : tbody).appendChild(tr); });
    table.appendChild(thead); table.appendChild(tbody);
    return table;
  }
  // 顶层块清洗：把剪贴板 HTML（KMark 自身 / 浏览器 / Word / 表格）转成编辑器可直接插入的节点
  function sanitizePastedBlocks(src, out) {
    const inlineBuf = document.createDocumentFragment();
    function flushInline() {
      if (!inlineBuf.hasChildNodes()) return;
      const p = document.createElement('p');
      sanitizePastedInline(inlineBuf, p, {});
      trimInlineEdges(p);
      if (pasteBlockHasContent(p)) out.push(p);
      while (inlineBuf.firstChild) inlineBuf.removeChild(inlineBuf.firstChild);
    }
    Array.from(src.childNodes).forEach(function (node) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (String(node.nodeValue || '').replace(/\u200b/g, '').trim() === '') {
          if (inlineBuf.hasChildNodes()) inlineBuf.appendChild(document.createTextNode(' '));
        } else {
          inlineBuf.appendChild(node.cloneNode(true));
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const el = node;
      const tag = el.tagName.toLowerCase();
      if (/^(script|style|noscript|template|meta|link|title|head)$/.test(tag)) return;
      if (el.classList && (el.classList.contains('code-hl') || el.classList.contains('img-fallback'))) return;
      if (el.classList && el.classList.contains('code-block')) {
        flushInline();
        const langInp = el.querySelector('input.code-lang');
        const lang = ((langInp && langInp.value) || el.getAttribute('data-lang') || '').trim();
        const srcCode = codeInputOf(el);
        const code = srcCode ? codeTextOf(srcCode) : '';
        const wrap = makeCodeBlockDom(lang);
        const dst = codeInputOf(wrap);
        if (dst) setCodeText(dst, code);
        syncCodeHighlight(wrap);
        out.push(wrap);
        return;
      }
      if (el.classList && el.classList.contains('attach-card')) {
        flushInline();
        const md = attachMdFromCardEl(el);
        if (md && parseAttachMd(md)) {
          const p = document.createElement('p');
          p.innerHTML = inline(md);
          out.push(p);
        } else {
          inlineBuf.appendChild(el.cloneNode(true));
        }
        return;
      }
      if (!PASTE_BLOCK_TAGS.has(tag)) {
        inlineBuf.appendChild(el.cloneNode(true));
        return;
      }
      flushInline();
      if (/^h[1-6]$/.test(tag)) {
        const h = document.createElement(tag);
        sanitizePastedInline(el, h, {});
        trimInlineEdges(h);
        if (pasteBlockHasContent(h)) out.push(h);
        return;
      }
      if (tag === 'p') {
        const p = document.createElement('p');
        sanitizePastedInline(el, p, {});
        trimInlineEdges(p);
        if (pasteBlockHasContent(p)) out.push(p);
        return;
      }
      if (tag === 'hr') { out.push(document.createElement('hr')); return; }
      if (tag === 'ul' || tag === 'ol') {
        const list = document.createElement(tag);
        collectPastedListItems(el, list);
        if (list.children.length) out.push(list);
        return;
      }
      if (tag === 'li') {
        const list = document.createElement('ul');
        collectPastedListItems({ children: [el] }, list);
        if (list.children.length) out.push(list);
        return;
      }
      if (tag === 'blockquote') {
        const bq = document.createElement('blockquote');
        const inner = [];
        sanitizePastedBlocks(el, inner);
        inner.forEach(function (n) {
          const p = document.createElement('p');
          if (n.tagName === 'P' || /^H[1-6]$/.test(n.tagName)) p.innerHTML = n.innerHTML;
          else if (n.tagName === 'UL' || n.tagName === 'OL') p.innerHTML = Array.from(n.children).map(function (li) { return li.innerHTML; }).join('<br>');
          else return;
          trimInlineEdges(p);
          if (pasteBlockHasContent(p)) bq.appendChild(p);
        });
        if (bq.children.length) out.push(bq);
        return;
      }
      if (tag === 'pre') {
        const codeEl = el.querySelector('code');
        const cls = (codeEl && codeEl.className) || el.className || '';
        const lm = /(?:language|lang)-([\w+#.-]+)/i.exec(cls);
        let code = String((codeEl || el).textContent || '').replace(/\r\n?/g, '\n').replace(/\n$/, '');
        const wrap = makeCodeBlockDom(lm ? lm[1] : '');
        const dst = codeInputOf(wrap);
        if (dst) setCodeText(dst, code);
        syncCodeHighlight(wrap);
        out.push(wrap);
        return;
      }
      if (tag === 'table') {
        const t = sanitizePastedTable(el);
        if (t) out.push(t);
        return;
      }
      if (tag === 'tr' || tag === 'td' || tag === 'th' || tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
        sanitizePastedBlocks(el, out);
        return;
      }
      // div / section / article 等容器：含块级子元素就拆开，否则整段当作一个段落
      if (containerHasBlockChild(el)) {
        sanitizePastedBlocks(el, out);
      } else {
        const p = document.createElement('p');
        sanitizePastedInline(el, p, {});
        trimInlineEdges(p);
        if (pasteBlockHasContent(p)) out.push(p);
      }
    });
    flushInline();
  }
  function sanitizeClipboardNodes(html) {
    if (!html) return [];
    let doc = null;
    try { doc = new DOMParser().parseFromString(String(html), 'text/html'); } catch (_) { return []; }
    if (!doc || !doc.body) return [];
    const out = [];
    sanitizePastedBlocks(doc.body, out);
    return out;
  }

  // 找到选区起点所在的顶层块（#editor 的直接子元素）；起点直接在 #editor 上时返回 null
  function topBlockOfPoint(container) {
    let n = container;
    while (n && n !== editor) {
      if (n.parentNode === editor) return n;
      n = n.parentNode;
    }
    return null;
  }
  function placeCaretAtEndOfBlock(el) {
    if (!el) return;
    let t = el;
    if (t.classList && t.classList.contains('code-block')) {
      const ci = codeInputOf(t);
      if (ci) { placeCaretAtEnd(ci); return; }
    }
    if (t.tagName === 'UL' || t.tagName === 'OL') t = t.lastElementChild || t;
    else if (t.tagName === 'BLOCKQUOTE') t = t.lastElementChild || t;
    else if (t.tagName === 'TABLE') {
      const cells = t.querySelectorAll('td,th');
      t = cells.length ? cells[cells.length - 1] : t;
    }
    placeCaretAtEnd(t);
  }
  function hydratePastedBlocks(items) {
    items.forEach(function (n) {
      if (n.nodeType !== Node.ELEMENT_NODE) return;
      if (n.classList && n.classList.contains('code-block')) { syncCodeHighlight(n); return; }
      hydrateImages(n);
      applyTableSizes(n);
    });
  }
  // 把行内格式化节点插入当前光标处（不拆段落，选区被替换）
  function insertInlineNodes(nodes) {
    const items = Array.from(nodes || []);
    if (!items.length) return false;
    const sel = window.getSelection();
    if (!sel) return false;
    if (!sel.rangeCount) {
      const r0 = document.createRange(); r0.selectNodeContents(editor); r0.collapse(false);
      sel.removeAllRanges(); sel.addRange(r0);
    }
    let range = sel.getRangeAt(0);
    if (!editor.contains(range.startContainer) && range.startContainer !== editor) {
      editor.focus();
      range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
      sel.removeAllRanges(); sel.addRange(range);
    }
    // 起点在 #editor 根上：先造一个段落作为容器，避免把行内节点直接塞进根节点
    if (range.startContainer === editor) {
      const p = document.createElement('p');
      editor.insertBefore(p, editor.childNodes[range.startOffset] || null);
      range = document.createRange();
      range.setStart(p, 0); range.collapse(true);
    }
    range.deleteContents();
    const frag = document.createDocumentFragment();
    items.forEach(function (n) { frag.appendChild(n); });
    const last = items[items.length - 1];
    range.insertNode(frag);
    const r2 = document.createRange();
    r2.setStartAfter(last); r2.collapse(true);
    sel.removeAllRanges(); sel.addRange(r2);
    hydratePastedBlocks(items);
    editor.focus();
    updateEmptyState();
    buildOutline();
    refreshMenus();
    markDirty();
    return true;
  }
  // 把块节点插入光标处：段落内按光标分裂，其它块（标题/列表/引用…）整块之后插入
  function insertBlockNodes(blocks) {
    const items = Array.from(blocks || []).filter(Boolean);
    if (!items.length) return false;
    const sel = window.getSelection();
    if (!sel) return false;
    if (!sel.rangeCount) {
      const r0 = document.createRange(); r0.selectNodeContents(editor); r0.collapse(false);
      sel.removeAllRanges(); sel.addRange(r0);
    }
    let range = sel.getRangeAt(0);
    if (!editor.contains(range.startContainer) && range.startContainer !== editor) {
      range = document.createRange(); range.selectNodeContents(editor); range.collapse(false);
      sel.removeAllRanges(); sel.addRange(range);
    }
    // 多块选区先让浏览器删除选区内容（会合并残留块），再按折叠光标插入
    if (!range.collapsed) {
      try { document.execCommand('delete'); } catch (_) {}
      const s2 = window.getSelection();
      if (s2 && s2.rangeCount) range = s2.getRangeAt(0);
      if (!range.collapsed) { range.deleteContents(); range.collapse(true); }
    }
    const inserted = [];
    if (range.startContainer === editor) {
      const ref = editor.childNodes[range.startOffset] || null;
      items.forEach(function (n) { editor.insertBefore(n, ref); inserted.push(n); });
    } else {
      const top = topBlockOfPoint(range.startContainer);
      if (top && top.tagName === 'P' && top.parentNode === editor) {
        // 段落内粘贴：光标前后内容各自成段，粘贴块插在中间；空的占位段落直接替换掉
        const beforeR = document.createRange();
        beforeR.selectNodeContents(top);
        try { beforeR.setEnd(range.startContainer, range.startOffset); } catch (_) {}
        const afterR = document.createRange();
        afterR.selectNodeContents(top);
        try { afterR.setStart(range.endContainer, range.endOffset); } catch (_) {}
        const beforeP = document.createElement('p');
        beforeP.appendChild(beforeR.cloneContents());
        const afterP = document.createElement('p');
        afterP.appendChild(afterR.cloneContents());
        pruneEmptyText(beforeP); pruneEmptyText(afterP);
        const seq = [];
        if (pasteBlockHasContent(beforeP)) seq.push(beforeP);
        items.forEach(function (n) { seq.push(n); });
        if (pasteBlockHasContent(afterP)) seq.push(afterP);
        seq.forEach(function (n) { editor.insertBefore(n, top); });
        editor.removeChild(top);
        inserted.push.apply(inserted, items);
      } else if (top && top.parentNode === editor) {
        // 标题 / 列表 / 引用 / 代码块 / 表格等：整块之后插入，不破坏原块结构
        const ref = top.nextSibling;
        items.forEach(function (n) { editor.insertBefore(n, ref); inserted.push(n); });
      } else {
        items.forEach(function (n) { editor.appendChild(n); inserted.push(n); });
      }
    }
    hydratePastedBlocks(inserted);
    ensureEmptyParagraph();
    const last = inserted[inserted.length - 1];
    if (last) placeCaretAtEndOfBlock(last);
    editor.focus();
    updateEmptyState();
    buildOutline();
    refreshMenus();
    markDirty();
    return true;
  }
  // 智能粘贴：HTML 有格式走 HTML；纯文本含 Markdown 语法按 Markdown 解析；否则按纯文本插入
  function insertSmartPastedContent(text, html) {
    if (html) {
      const hn = sanitizeClipboardNodes(html);
      if (hn.length && nodesHaveFormatting(hn)) {
        if (hn.length === 1 && hn[0].tagName === 'P') {
          insertInlineNodes(hn[0].childNodes);
          return 'html-inline';
        }
        insertBlockNodes(hn);
        return 'html-block';
      }
    }
    const rawText = String(text || '');
    if (looksLikeMarkdown(rawText)) {
      const mn = markdownNodesOf(rawText);
      if (mn.length) {
        if (mn.length === 1 && mn[0].tagName === 'P') {
          insertInlineNodes(mn[0].childNodes);
          return 'markdown-inline';
        }
        insertBlockNodes(mn);
        return 'markdown-block';
      }
    }
    insertPlainPastedText(rawText);
    return 'text';
  }

  // 粘贴分流：剪贴板是文件 → 宿主按路径挂载；是附件卡片 Markdown → 宿主带入附件后生成卡片；
  // 其余按 HTML 格式 / Markdown 语法 / 纯文本依次尝试
  function routePastedContent(hasFiles, text, html) {
    if (preOfSelection() || cellOfSelection().cell) { insertPlainPastedText(text || ''); return 'text'; }
    if (hasFiles) { bridge('pasteFiles', { file: currentFile || '' }); return 'files'; }
    const att = parseAttachMd(text);
    if (att) { bridge('pasteAttachment', { md: att.md, src: att.src, file: currentFile || '' }); return 'attach'; }
    return insertSmartPastedContent(text || '', html || '');
  }
  function insertPlainPastedText(text) {
    if (preOfSelection()) { insertInCode(text); markDirty(); return; }
    const ci = cellOfSelection();
    if (ci.cell) {
      document.execCommand('insertText', false, text.replace(/\r?\n/g, ' '));
      markDirty();
      return;
    }
    document.execCommand('insertText', false, text);
  }

  /* ---------- 图片选中与拖动调整显示大小 ----------
   * 点击图片选中，浮出 8 个手柄（四角 + 四边）：拖动按原始宽高比等比缩放，不拉伸变形。
   * 宽度记在 img 的 data-md-width 上；保存时写成 HTML <img ... width="400">（标准 Markdown 没有尺寸语法），
   * 未调整过大小的图片仍写 ![..](..)。尺寸浮层挂在 body 上，不污染文档 DOM。
   */
  const IMG_MIN_W = 32;
  const IMG_DRAG_SNAP = 6;      // 距原始宽度 6px 内吸附回 100%
  let selectedImg = null;
  let imgDrag = null;
  let imgTools = null;
  let imgSizeEl = null;
  let imgResetBtn = null;
  let imgViewBtn = null;

  function imgToolsEl() {
    if (imgTools) return imgTools;
    imgTools = document.getElementById('img-tools');
    if (imgTools) {
      imgSizeEl = imgTools.querySelector('.it-size');
      imgResetBtn = imgTools.querySelector('.it-reset');
      imgViewBtn = imgTools.querySelector('.it-view');
    }
    return imgTools;
  }

  /* ---------- 图片预览：双击图片（或点「查看大图」）在独立窗口展示完整图片 ----------
   * 预览窗口由宿主创建，可滚轮缩放、拖动平移、适应窗口 / 1:1、Esc 关闭。
   * 这里只负责把图片的显示地址、标题与原始尺寸交给宿主。
   */
  function imageViewerPayload(img) {
    if (!img || img.tagName !== 'IMG') return null;
    const src = img.currentSrc || img.getAttribute('src') || '';
    if (!src) return null;
    const mdSrc = img.getAttribute('data-md-src') || '';
    const alt = (img.getAttribute('data-md-alt') || img.getAttribute('alt') || '').trim();
    let title = (img.getAttribute('data-md-title') || '').trim() || alt;
    if (!title && mdSrc) {
      // 没有标题和替代文字时，用地址里的文件名兜底（去掉查询串并解码 %XX）
      const clean = mdSrc.split(/[?#]/)[0];
      const name = clean.split(/[\\/]/).pop() || '';
      try { title = decodeURIComponent(name); } catch (_) { title = name; }
    }
    return {
      src: src,
      title: title || '图片预览',
      mdSrc: mdSrc,
      width: img.naturalWidth || 0,
      height: img.naturalHeight || 0,
      theme: document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark'
    };
  }

  function openImageViewer(img) {
    if (!img || img.tagName !== 'IMG') return false;
    if (img.getAttribute('data-img-state') !== 'ok' || !(img.currentSrc || img.getAttribute('src'))) {
      toast('图片尚未加载完成，请稍后再试');
      return false;
    }
    const payload = imageViewerPayload(img);
    if (!payload) return false;
    bridge('openImageViewer', payload);
    return true;
  }

  // 纯计算：按手柄方向与拖动位移算新的显示宽度（等比缩放、夹取上下限、接近原宽时吸附 100%）
  function computeImgResizeWidth(d, dx, dy) {
    const dir = d.dir || 'se';
    const hasX = /[ew]/.test(dir), hasY = /[ns]/.test(dir);
    let dw = 0;
    if (hasX && hasY) {
      const sx = /e$/.test(dir) ? 1 : -1;
      const sy = /^s/.test(dir) ? 1 : -1;
      const candX = dx * sx, candY = dy * sy * d.ratio;
      dw = Math.abs(candX) >= Math.abs(candY) ? candX : candY;
    } else if (hasX) {
      dw = dx * (/e$/.test(dir) ? 1 : -1);
    } else {
      dw = dy * (/^s/.test(dir) ? 1 : -1) * d.ratio;
    }
    let w = Math.round(d.startW + dw);
    if (d.naturalW && Math.abs(w - d.naturalW) <= IMG_DRAG_SNAP) w = d.naturalW;
    const minW = d.minW || IMG_MIN_W;
    const maxW = Math.max(minW, d.maxW || 99999);
    return Math.max(minW, Math.min(maxW, w));
  }

  // 图片可用的最大显示宽度 = 纸面内容区宽度（不撑出纸张）
  function imgMaxWidth() {
    const cs = getComputedStyle(editor);
    const w = editor.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    return Math.max(IMG_MIN_W + 16, Math.floor(w));
  }

  function syncImageTools() {
    const box = imgToolsEl();
    if (!box) return;
    if (!selectedImg || !selectedImg.isConnected) { deselectImage(); return; }
    const rect = selectedImg.getBoundingClientRect();
    const wrapRect = document.getElementById('editor-wrap').getBoundingClientRect();
    // 图片滚出可视区时隐藏浮层，滚回来再显示
    const visible = rect.width > 0 && rect.bottom > wrapRect.top + 2 && rect.top < wrapRect.bottom - 2;
    if (!visible) { box.classList.remove('on'); return; }
    box.classList.add('on');
    box.style.left = Math.round(rect.left) + 'px';
    box.style.top = Math.round(rect.top) + 'px';
    box.style.width = Math.round(rect.width) + 'px';
    box.style.height = Math.round(rect.height) + 'px';
    const w = Math.round(rect.width), h = Math.round(rect.height);
    const nat = selectedImg.naturalWidth || 0;
    if (imgSizeEl) {
      imgSizeEl.textContent = w + ' × ' + h + ' px' + (nat ? ' · ' + Math.round(w / nat * 100) + '%' : '');
    }
    if (imgResetBtn) imgResetBtn.disabled = !selectedImg.getAttribute('data-md-width') && !selectedImg.style.width;
    // 图片上方空间不够时把尺寸条放到下方
    box.classList.toggle('bar-below', rect.top < 52);
  }

  function selectImage(img) {
    if (!img || img.tagName !== 'IMG') return;
    if (typeof deselectTable === 'function') deselectTable();
    if (typeof deselectAttach === 'function') deselectAttach();
    if (selectedImg === img) { syncImageTools(); return; }
    if (selectedImg) selectedImg.classList.remove('img-selected');
    selectedImg = img;
    img.classList.add('img-selected');
    img.draggable = false;
    syncImageTools();
  }
  function deselectImage() {
    if (selectedImg) selectedImg.classList.remove('img-selected');
    selectedImg = null;
    imgDrag = null;
    const box = imgToolsEl();
    if (box) box.classList.remove('on', 'bar-below');
    document.body.classList.remove('img-resizing');
  }
  function updateSelectedImgWidth(w) {
    if (!selectedImg) return;
    selectedImg.style.width = w + 'px';
    selectedImg.style.height = 'auto';
  }
  function resetSelectedImageSize() {
    const img = selectedImg;
    if (!img) return;
    const had = img.getAttribute('data-md-width') || img.style.width;
    img.removeAttribute('data-md-width');
    img.style.width = '';
    img.style.height = '';
    if (!had) { syncImageTools(); toast('图片已是原始大小'); return; }
    syncImageTools();
    markDirty();
    pushSnapshot();
    toast('已恢复图片原始大小');
  }
  function removeSelectedImage() {
    const img = selectedImg;
    if (!img || !img.isConnected) { deselectImage(); return; }
    const block = img.closest('p, li, td, th, h1, h2, h3, h4, h5, h6, blockquote');
    deselectImage();
    img.remove();
    // 段落里只有图片时，删除后留一个可输入的空段落
    if (block && block.isConnected && !contentHasAnything(block)) {
      block.innerHTML = '<br>';
      placeCaretAtStart(block);
    }
    ensureEmptyParagraph();
    updateEmptyState();
    buildOutline();
    markDirty();
    pushSnapshot();
  }

  function onImgDragMove(e) {
    if (!imgDrag || !selectedImg) return;
    if (e.pointerId !== undefined && imgDrag.pointerId !== undefined && e.pointerId !== imgDrag.pointerId) return;
    e.preventDefault();
    const w = computeImgResizeWidth(imgDrag, e.clientX - imgDrag.startX, e.clientY - imgDrag.startY);
    imgDrag.moved = true;
    imgDrag.lastW = w;
    updateSelectedImgWidth(w);
    syncImageTools();
  }
  function endImgDrag() {
    if (!imgDrag) return;
    const d = imgDrag;
    imgDrag = null;
    window.removeEventListener('pointermove', onImgDragMove);
    window.removeEventListener('pointerup', endImgDrag);
    window.removeEventListener('pointercancel', endImgDrag);
    document.body.classList.remove('img-resizing');
    const img = selectedImg;
    if (!img || !img.isConnected) { deselectImage(); return; }
    if (typeof window.__noteImgDragEnd === 'function') window.__noteImgDragEnd(d.moved);
    if (d.moved) {
      const rect = img.getBoundingClientRect();
      const w = Math.max(IMG_MIN_W, Math.round(rect.width));
      img.setAttribute('data-md-width', String(w));
      img.style.width = w + 'px';
      img.style.height = 'auto';
      markDirty();
      pushSnapshot();
      toast('图片宽度已设为 ' + w + ' px');
    }
    syncImageTools();
  }

  (function initImageTools() {
    const box = imgToolsEl();
    if (!box) return;
    box.addEventListener('pointerdown', function (e) {
      const handle = e.target && e.target.closest ? e.target.closest('.it-handle') : null;
      if (!handle || !selectedImg) return;
      e.preventDefault(); e.stopPropagation();
      const img = selectedImg;
      const rect = img.getBoundingClientRect();
      imgDrag = {
        dir: handle.getAttribute('data-dir') || 'se',
        pointerId: e.pointerId,
        startX: e.clientX, startY: e.clientY,
        startW: rect.width,
        ratio: rect.height / Math.max(1, rect.width),
        naturalW: img.naturalWidth || 0,
        minW: IMG_MIN_W,
        maxW: imgMaxWidth(),
        lastW: Math.round(rect.width),
        moved: false
      };
      try { handle.setPointerCapture(e.pointerId); } catch (_) {}
      document.body.classList.add('img-resizing');
      window.addEventListener('pointermove', onImgDragMove);
      window.addEventListener('pointerup', endImgDrag);
      window.addEventListener('pointercancel', endImgDrag);
    });
    if (imgResetBtn) {
      imgResetBtn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); resetSelectedImageSize(); });
    }
    if (imgViewBtn) {
      imgViewBtn.addEventListener('click', function (e) { e.preventDefault(); e.stopPropagation(); openImageViewer(selectedImg); });
    }
    // 双击图片：在独立窗口展示完整图片（加载中的占位与失败块不触发）
    editor.addEventListener('dblclick', function (e) {
      const img = e.target && e.target.tagName === 'IMG' ? e.target : null;
      if (!img || !editor.contains(img)) return;
      e.preventDefault();
      e.stopPropagation();
      openImageViewer(img);
    });
    // 双击手柄恢复原始大小；刚拖动完紧跟着的第二次点击不算双击，避免连续拖动被误重置
    let lastDragEnd = 0, lastDragMoved = false;
    box.addEventListener('dblclick', function (e) {
      if (e.target && e.target.closest && e.target.closest('.it-handle')) {
        if (lastDragMoved && Date.now() - lastDragEnd < 600) return;
        e.preventDefault(); resetSelectedImageSize();
      }
    });
    window.__noteImgDragEnd = function (moved) { lastDragEnd = Date.now(); lastDragMoved = !!moved; };
    // 点击浮层以外区域取消选中（点另一张图片时交给 editor 的 click 切换选中）
    document.addEventListener('mousedown', function (e) {
      if (!selectedImg) return;
      const t = e.target;
      if (t && t.closest && (t.closest('#img-tools') || (t.tagName === 'IMG' && editor.contains(t)))) return;
      deselectImage();
    });
    // 禁止原生拖拽图片（否则与选中/缩放手柄冲突）
    editor.addEventListener('dragstart', function (e) {
      if (e.target && e.target.tagName === 'IMG') e.preventDefault();
    });
    const wrap = document.getElementById('editor-wrap');
    if (wrap) wrap.addEventListener('scroll', function () { if (selectedImg) syncImageTools(); }, { passive: true });
    window.addEventListener('resize', function () { if (selectedImg) syncImageTools(); });
  })();

  /* ---------- 文档空态与块结构整理 ---------- */
  // 编辑器空文档时必须以段落形式显示占位提示（见 index.html #editor.is-empty）
  // 否则 contenteditable 根节点为空时浏览器会把输入写成裸文本节点（不在任何块里），
  // 回车、保存、大纲都会出问题
  function ensureEmptyParagraph() {
    if (!editor.firstElementChild) {
      editor.innerHTML = '<p><br></p>';
      placeCaretAtStart(editor.firstChild);
      return true;
    }
    return false;
  }
  function updateEmptyState() {
    const txt = editorPlainText().replace(/\u200b/g, '');
    const hasMedia = !!editor.querySelector('img,.img-fallback,hr,table,pre,.code-block,svg');
    const empty = txt.trim() === '' && !hasMedia;
    editor.classList.toggle('is-empty', empty);
    const first = editor.firstElementChild;
    if (first && first.tagName === 'P') {
      if (empty) first.setAttribute('data-placeholder', editor.getAttribute('data-placeholder') || '点击此处开始输入…');
      else first.removeAttribute('data-placeholder');
    }
  }
  // 把误落在 editor 根节点上的裸文本节点收进 <p>（保留原文本节点对象，光标不丢）
  function wrapBareTextNodes() {
    const kids = Array.from(editor.childNodes);
    const bare = kids.some(function (n) {
      return n.nodeType === Node.TEXT_NODE && n.nodeValue.replace(/\u200b/g, '').trim() !== '';
    });
    if (!bare) return false;
    const sel = window.getSelection();
    const anchorNode = sel && sel.rangeCount ? sel.anchorNode : null;
    const anchorOff = sel && sel.rangeCount ? sel.anchorOffset : 0;
    let p = null;
    kids.forEach(function (n) {
      if (n.nodeType === Node.TEXT_NODE) {
        const hasText = n.nodeValue.replace(/\u200b/g, '').trim() !== '';
        if (!p && !hasText) return; // 块与块之间的换行空白，留在原处
        if (!p) {
          p = document.createElement('p');
          editor.insertBefore(p, n);
        }
        p.appendChild(n);
      } else if (n.nodeType === Node.ELEMENT_NODE) {
        p = null;
        // 浏览器在裸文本节点上回车会生成 <div>…</div>，统一规范为段落 <p>
        if (n.tagName === 'DIV' && !n.classList.contains('code-block') && !n.classList.contains('table-block') &&
            !n.querySelector('p,div,table,pre,ul,ol,blockquote,h1,h2,h3,h4,h5,h6,hr')) {
          const np = document.createElement('p');
          np.innerHTML = n.innerHTML;
          editor.replaceChild(np, n);
        }
      } else {
        n.remove();
      }
    });
    if (anchorNode && editor.contains(anchorNode)) {
      const r = document.createRange();
      const max = anchorNode.nodeType === Node.TEXT_NODE ? anchorNode.nodeValue.length : anchorNode.childNodes.length;
      r.setStart(anchorNode, Math.min(anchorOff, max));
      r.collapse(true);
      sel.removeAllRanges(); sel.addRange(r);
    }
    return true;
  }
  // 编辑区可见文本：跳过代码高亮背景层 .code-hl（它与可编辑层文字重复，只用于着色）
  function editorPlainText() {
    let s = '';
    (function walk(node) {
      for (const c of node.childNodes) {
        if (c.nodeType === Node.TEXT_NODE) s += c.nodeValue;
        else if (c.nodeType === Node.ELEMENT_NODE) {
          if (c.classList && c.classList.contains('code-hl')) continue;
          walk(c);
        }
      }
    })(editor);
    return s;
  }
  // Ctrl+A 由文档级监听接管（见全局快捷键），全选范围严格限定在编辑区
  // 判断当前选区是否覆盖整篇文档（Ctrl+A 全选）
  function selectionCoversWholeDoc() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return false;
    // 以 DOM 结构判定：选区从 editor 第一个内容节点起、到最后一个内容节点止
    const r = sel.getRangeAt(0);
    if (r.startContainer !== editor || r.endContainer !== editor) return false;
    const kids = Array.from(editor.childNodes).filter(function (n) {
      return n.nodeType === Node.ELEMENT_NODE || (n.nodeType === Node.TEXT_NODE && n.nodeValue.trim() !== '');
    });
    if (!kids.length) return false;
    const firstIdx = Array.prototype.indexOf.call(editor.childNodes, kids[0]);
    const lastIdx = Array.prototype.indexOf.call(editor.childNodes, kids[kids.length - 1]);
    return r.startOffset <= firstIdx && r.endOffset >= lastIdx + 1;
  }

  /* ============================================================
   * 第三部分：大纲
   * ============================================================ */
  function buildOutline() {
    outlineList.innerHTML = '';
    const heads = editor.querySelectorAll('h1,h2,h3,h4,h5,h6');
    heads.forEach((h, idx) => {
      const lv = parseInt(h.tagName[1], 10);
      const btn = document.createElement('button');
      btn.className = 'outline-item lv' + lv;
      btn.textContent = h.textContent;
      btn.onclick = () => {
        h.scrollIntoView({ behavior: 'smooth', block: 'start' });
        // 把光标放到标题里
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(h);
        range.collapse(false);
        sel.removeAllRanges(); sel.addRange(range);
        editor.focus();
      };
      outlineList.appendChild(btn);
    });
  }

  /* ============================================================
   * 第四部分：所见即所得输入规则
   * ============================================================ */

  // 获取当前光标所在的块级元素（h/p/li/blockquote 内的 p 等）
  function currentBlock() {
    const sel = window.getSelection();
    if (!sel.rangeCount) return null;
    let node = sel.anchorNode;
    if (!node) return null;
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    while (node && node !== editor) {
      if (node.parentElement === editor || (node.parentElement && node.parentElement.closest('ul,ol,blockquote'))) {
        if (/^(H[1-6]|P|LI|DIV)$/.test(node.tagName)) return node;
      }
      node = node.parentElement;
    }
    // 兜底：直接找 editor 下的块
    node = sel.anchorNode;
    if (node && node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    while (node && node.parentElement !== editor && node !== editor) node = node.parentElement;
    return node && node !== editor ? node : null;
  }

  // 把块转换成另一种标签，保留内容
  function convertBlock(block, newTag, innerHtml) {
    const el = document.createElement(newTag);
    el.innerHTML = innerHtml !== undefined ? innerHtml : block.innerHTML;
    (block.parentNode || editor).replaceChild(el, block);
    // 光标放到元素末尾
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
    return el;
  }

  // 光标在块内已走过的文本长度（用于去掉行首标记后还原光标的相对位置）
  function caretTextOffsetIn(block) {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return -1;
    const r = sel.getRangeAt(0);
    if (r.startContainer !== block && !block.contains(r.startContainer)) return -1;
    const pre = document.createRange();
    pre.selectNodeContents(block);
    try { pre.setEnd(r.startContainer, r.startOffset); } catch (_) { return -1; }
    return pre.toString().length;
  }
  // 把光标放到块内第 offset 个字符之前（跨行内元素按文本节点累计；越界则放到块末尾）
  function placeCaretAtTextOffset(root, offset) {
    const sel = window.getSelection();
    const range = document.createRange();
    let left = Math.max(0, offset);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null, false);
    while (walker.nextNode()) {
      const tn = walker.currentNode;
      const len = (tn.nodeValue || '').length;
      if (left <= len) {
        range.setStart(tn, left);
        range.collapse(true);
        sel.removeAllRanges(); sel.addRange(range);
        editor.focus();
        return;
      }
      left -= len;
    }
    range.selectNodeContents(root);
    range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
    editor.focus();
  }
  // 从块开头删掉 count 个字符（可能跨多个文本节点 / 行内元素），保留其余内容与行内格式
  function stripBlockPrefix(block, count) {
    let left = count;
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null, false);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (let i = 0; i < nodes.length && left > 0; i++) {
      const tn = nodes[i];
      const val = tn.nodeValue || '';
      if (val.length <= left) {
        left -= val.length;
        tn.remove();
      } else {
        tn.nodeValue = val.slice(left);
        left = 0;
      }
    }
    // 清理被删空的行内元素（保留图片、换行、复选框等非文本节点）
    block.querySelectorAll('strong,em,code,del,a,span,s,u,b,i,kbd,mark').forEach(function (el) {
      if (!(el.textContent || '') && !el.querySelector('img,br,input')) el.remove();
    });
  }

  // 在输入时检测行首 markdown 标记
  // 支持两种输入方式：空段落里先敲标记（如 "## "），以及把光标放到已有文字最前面再补标记（"## 已有文字"）
  function checkBlockSyntax(block) {
    if (!block) return;
    const tag = block.tagName.toLowerCase();
    const topLevel = block.parentElement === editor;
    // 只在段落里检测标题/引用/代码，在 li 里不重复转换
    if (tag === 'p' || tag === 'div') {
      const text = block.textContent;
      // 围栏代码块
      let m = text.match(/^```(\w*)$/);
      if (m) {
        const wrap = makeCodeBlockDom(m[1] || '');
        editor.replaceChild(wrap, block);
        // 若后面没有块了，补一个空段落作为文档末尾的落点
        if (!wrap.nextSibling) {
          const tail = document.createElement('p');
          tail.innerHTML = '<br>';
          editor.appendChild(tail);
        }
        placeCaretAtStart(codeInputOf(wrap));
        markDirty(); buildOutline();
        return true;
      }
      // 标题："# "~"###### "（或在已有文字前补上 "# " 标记，保留文字及其行内格式）
      // 只在顶层段落里转换：引用块内不支持标题，保持原文（保存时写作 "> ## 文字"）
      m = topLevel ? text.match(/^(#{1,6})[^\S\r\n]+([\s\S]*)$/) : null;
      if (m) {
        const lv = m[1].length;
        const rest = m[2];
        if (rest === '') {
          convertBlock(block, 'h' + lv, '');
        } else {
          const caretOff = caretTextOffsetIn(block);
          const markerLen = m[0].length - rest.length;
          stripBlockPrefix(block, markerLen);
          const h = convertBlock(block, 'h' + lv);
          if (caretOff >= 0) placeCaretAtTextOffset(h, Math.max(0, caretOff - markerLen));
          else placeCaretAtStart(h);
        }
        markDirty(); buildOutline();
        return true;
      }
      // 引用：">" / "> "（或在已有文字前补上 "> " 标记）；引用块内部的段落不再嵌套引用
      if (topLevel) {
        m = text.match(/^>[^\S\r\n]?([\s\S]*)$/);
        if (m) {
          const rest = m[1];
          const bq = document.createElement('blockquote');
          const p = document.createElement('p');
          if (rest === '') {
            p.innerHTML = '<br>';
            bq.appendChild(p);
            editor.replaceChild(bq, block);
            placeCaretAtStart(p);
          } else {
            const caretOff = caretTextOffsetIn(block);
            const markerLen = m[0].length - rest.length;
            stripBlockPrefix(block, markerLen);
            p.innerHTML = block.innerHTML;
            bq.appendChild(p);
            editor.replaceChild(bq, block);
            if (caretOff >= 0) placeCaretAtTextOffset(p, Math.max(0, caretOff - markerLen));
            else placeCaretAtStart(p);
          }
          markDirty();
          return true;
        }
      }
      // 水平线
      if (text === '---' || text === '***') {
        const hr = document.createElement('hr');
        editor.replaceChild(hr, block);
        insertParagraphAfter(hr);
        markDirty();
        return true;
      }
    }
    // 无序/有序/任务列表：输入 "- " / "* " / "1. " / "- [ ] " 转列表项
    // 也支持在已有文字前补标记（转为列表项并保留原有文字与行内格式）
    if (tag === 'li' || ((tag === 'p' || tag === 'div') && topLevel)) {
      const text = block.textContent;
      // 任务列表：- [ ] / - [x]
      let m = text.match(/^([-*+])[^\S\r\n]+\[([ xX])\][^\S\r\n]+([\s\S]*)$/);
      if (m) {
        const rest = m[3];
        const checked = m[2].toLowerCase() === 'x';
        const markerLen = m[0].length - rest.length;
        if (tag === 'li') {
          if (!block.classList.contains('task')) {
            const caretOff = caretTextOffsetIn(block);
            stripBlockPrefix(block, markerLen);
            makeTaskItem(block, checked);
            if (caretOff >= 0) placeCaretAtTextOffset(block, Math.max(0, caretOff - markerLen));
          }
        } else if (rest === '') {
          makeList(block, 'ul', true, checked);
        } else {
          const caretOff = caretTextOffsetIn(block);
          stripBlockPrefix(block, markerLen);
          const li = makeList(block, 'ul', true, checked, block.innerHTML);
          if (li && caretOff >= 0) placeCaretAtTextOffset(li, Math.max(0, caretOff - markerLen));
        }
        return true;
      }
      // 无序列表
      m = text.match(/^([-*+])[^\S\r\n]+$/);
      if (m) {
        makeList(block, 'ul', false);
        return true;
      }
      m = text.match(/^([-*+])[^\S\r\n]+([\s\S]+)$/);
      if (m) {
        const rest = m[2];
        const markerLen = m[0].length - rest.length;
        if (tag === 'li') {
          const caretOff = caretTextOffsetIn(block);
          stripBlockPrefix(block, markerLen);
          if (caretOff >= 0) placeCaretAtTextOffset(block, Math.max(0, caretOff - markerLen));
          markDirty();
        } else {
          const caretOff = caretTextOffsetIn(block);
          stripBlockPrefix(block, markerLen);
          const li = makeList(block, 'ul', false, false, block.innerHTML);
          if (li && caretOff >= 0) placeCaretAtTextOffset(li, Math.max(0, caretOff - markerLen));
        }
        return true;
      }
      // 有序列表
      m = text.match(/^(\d+)\.[^\S\r\n]+$/);
      if (m) {
        makeList(block, 'ol', false);
        return true;
      }
      m = text.match(/^(\d+)\.[^\S\r\n]+([\s\S]+)$/);
      if (m) {
        const rest = m[2];
        const markerLen = m[0].length - rest.length;
        if (tag === 'li') {
          const caretOff = caretTextOffsetIn(block);
          stripBlockPrefix(block, markerLen);
          if (caretOff >= 0) placeCaretAtTextOffset(block, Math.max(0, caretOff - markerLen));
          markDirty();
        } else {
          const caretOff = caretTextOffsetIn(block);
          stripBlockPrefix(block, markerLen);
          const li = makeList(block, 'ol', false, false, block.innerHTML);
          if (li && caretOff >= 0) placeCaretAtTextOffset(li, Math.max(0, caretOff - markerLen));
        }
        return true;
      }
      // 列表项内行首补 "[ ] " / "[x] " → 任务列表项
      if (tag === 'li' && !block.classList.contains('task')) {
        m = text.match(/^\[([ xX])\][^\S\r\n]+([\s\S]*)$/);
        if (m) {
          const rest = m[2];
          const markerLen = m[0].length - rest.length;
          const caretOff = caretTextOffsetIn(block);
          stripBlockPrefix(block, markerLen);
          makeTaskItem(block, m[1].toLowerCase() === 'x');
          if (caretOff >= 0) placeCaretAtTextOffset(block, Math.max(0, caretOff - markerLen));
          return true;
        }
      }
    }
    return false;
  }

  // 把 block 转成列表项并返回新建的 li（contentHtml 为空/未传时生成空占位）
  function makeList(block, listTag, task, checked, contentHtml) {
    const hasContent = contentHtml !== undefined && contentHtml !== '';
    let ul = block.parentElement;
    if (ul && ul.tagName.toLowerCase() === 'li') ul = ul.parentElement;
    if (!ul || ul.tagName.toLowerCase() !== listTag) {
      ul = document.createElement(listTag);
      editor.replaceChild(ul, block);
    } else {
      // 已在同类列表中，清空当前 li 文本即可
      block.innerHTML = '';
      return null;
    }
    const li = document.createElement('li');
    if (task) {
      li.className = 'task';
      const cb = document.createElement('input');
      cb.type = 'checkbox'; cb.checked = !!checked;
      li.appendChild(cb);
      if (hasContent) li.insertAdjacentHTML('beforeend', contentHtml);
      else li.appendChild(document.createTextNode('\u200b'));
      ul.appendChild(li);
      placeCaretAtStart(cb.nextSibling || li);
    } else {
      li.innerHTML = hasContent ? contentHtml : '<br>';
      ul.appendChild(li);
      placeCaretAtStart(li);
    }
    markDirty();
    return li;
  }

  // 把已有的列表项（或段落）就地转成任务列表项：行首插入复选框，保留原有内容
  function makeTaskItem(li, checked) {
    Array.prototype.slice.call(li.childNodes).forEach(function (n) {
      if (n.nodeType === Node.ELEMENT_NODE && n.tagName === 'INPUT') li.removeChild(n);
    });
    li.className = 'task';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = !!checked;
    li.insertBefore(cb, li.firstChild);
    if (!cb.nextSibling) li.appendChild(document.createTextNode('\u200b'));
    placeCaretAtStart(cb.nextSibling);
    markDirty();
  }

  function placeCaretAtStart(el) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
    editor.focus();
  }
  function insertParagraphAfter(el) {
    const p = document.createElement('p');
    p.innerHTML = '<br>';
    const parent = el.parentNode || editor;
    if (el.nextSibling) parent.insertBefore(p, el.nextSibling);
    else parent.appendChild(p);
    placeCaretAtStart(p);
  }

  // 粘贴逻辑统一放在第六部分处理

  // 同一父节点下，光标前相邻的若干文本节点可能被浏览器拆成多段（如逐字符输入或
  // insertNode），这里把它们合并为一个字符串，返回拼接结果与参与拼接的节点列表
  function collectBefore(node, pos) {
    let str = node.nodeValue.slice(0, pos);
    const parts = [{ node: node }];
    let cur = node;
    while (cur.previousSibling && cur.previousSibling.nodeType === Node.TEXT_NODE) {
      cur = cur.previousSibling;
      str = cur.nodeValue + str;
      parts.unshift({ node: cur });
    }
    return { str: str, parts: parts };
  }
  // 行内格式：检测 **bold** *italic* `code` 成对输入
  // 策略：当用户输入闭合的 ** 时，把 **text** 转成 <strong>
  function checkInlineFormat() {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed === false) return;
    let node = sel.anchorNode;
    let pos;
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) {
      pos = sel.anchorOffset;
    } else {
      // 光标落在元素节点上（如空段落末尾）：取前一个文本子节点
      const off = sel.anchorOffset;
      const prev = off > 0 ? node.childNodes[off - 1] : null;
      if (!prev || prev.nodeType !== Node.TEXT_NODE) return;
      node = prev;
      pos = node.nodeValue.length;
    }
    // 合并同父节点下光标前紧邻的文本节点，避免被拆段后匹配不到 ** 开头
    const info = collectBefore(node, pos);
    const before = info.str;

    // 统一走 tryWrap：从 before 末尾匹配 markdown 片段并包裹为行内元素
    function tryWrap(re, tag, delimLen, guard) {
      const mm = before.match(re);
      if (!mm) return false;
      const start = before.length - mm[0].length;
      if (guard) {
        const lead = before.slice(0, start);
        if (lead.endsWith('*')) return false;
      }
      wrapMatch(info.parts, node, pos, start, before.length, delimLen, tag);
      return true;
    }
    if (tryWrap(/\*\*([^*\n]+)\*\*$/, 'strong', 2)) return;
    if (tryWrap(/`([^`\n]+)`$/, 'code', 1)) return;
    if (tryWrap(/~~([^~\n]+)~~$/, 'del', 2)) return;
    if (tryWrap(/\*([^*\n]+)\*$/, 'em', 1, true)) return;
  }

  // 把连续文本节点 [start, end) 区间的 markdown 片段替换为 <tag>inner</tag>
  // start/end 为 parts 拼接坐标（不含 node 光标后的剩余部分）
  function wrapMatch(parts, node, pos, start, end, delimLen, tag) {
    const first = parts[0].node;
    const parent = first.parentNode;
    // 当前节点光标之后的剩余文本
    const afterText = node.nodeValue.slice(pos);
    // 拼出整段连续文本（含当前节点光标前部分）
    const joined = parts.map(function (p) {
      return p.node === node ? p.node.nodeValue.slice(0, pos) : p.node.nodeValue;
    }).join('');
    const beforeTxt = joined.slice(0, start);
    const inner = joined.slice(start + delimLen, end - delimLen);
    const frag = document.createDocumentFragment();
    if (beforeTxt) frag.appendChild(document.createTextNode(beforeTxt));
    const el = document.createElement(tag);
    el.textContent = inner;
    frag.appendChild(el);
    if (afterText) frag.appendChild(document.createTextNode(afterText));
    const ref = first;
    parent.insertBefore(frag, ref);
    parts.forEach(function (p) { if (p.node !== node) p.node.remove(); });
    node.remove();
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStartAfter(el);
    range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
    markDirty();
  }

  /* ============================================================
   * 第五部分：键盘处理（Enter / Backspace / Tab）
   * ============================================================ */
  // 判断当前选区是否位于代码区（pre）内，返回该 pre 元素
  function preOfSelection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    let n = sel.anchorNode;
    if (!n) return null;
    let el = n.nodeType === Node.TEXT_NODE ? n.parentElement : n;
    if (!el || !el.closest) return null;
    return el.closest('pre');
  }

  editor.addEventListener('keydown', function (e) {
    // 语言输入框内的按键交给原生 input 处理，不参与编辑器语法
    if (e.target && e.target.tagName === 'INPUT') return;
    // 中文输入法组词过程中的按键不拦截（否则会打断组合输入）
    if (e.isComposing || e.keyCode === 229) return;
    // 选中图片/附件时的按键：Esc 取消选中；Delete / Backspace 删除
    if (selectedImg && selectedImg.isConnected) {
      if (e.key === 'Escape') { e.preventDefault(); deselectImage(); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const sel0 = window.getSelection();
        if (!sel0 || !sel0.rangeCount || sel0.getRangeAt(0).collapsed) {
          e.preventDefault();
          removeSelectedImage();
          return;
        }
      }
    }
    if (selectedAttach && selectedAttach.isConnected) {
      if (e.key === 'Escape') { e.preventDefault(); deselectAttach(); return; }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        const sel0 = window.getSelection();
        if (!sel0 || !sel0.rangeCount || sel0.getRangeAt(0).collapsed) {
          e.preventDefault();
          removeSelectedAttach();
          return;
        }
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) ensureEmptyParagraph();
    // 表格单元格内的按键由表格专用处理逻辑接管（见第七部分）
    if (cellOfSelection().cell) return;
    const block = currentBlock();
    // 代码块内部：Enter 换行、Tab 缩进、Ctrl+Enter / Esc 退出到下方段落
    // 注意：焦点常停在 #editor 根节点，必须从当前选区判断是否在代码区内，不能只看 e.target
    const inPre = preOfSelection();
    if (inPre) {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        insertParagraphAfterCode(inPre.closest('.code-block') || inPre);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        // 代码区换行：按纯文本模型插入，避免浏览器在 contenteditable 里的怪异换行行为
        insertInCode('\n');
        markDirty();
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        insertInCode('    ');
        markDirty();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        insertParagraphAfterCode(inPre.closest('.code-block') || inPre);
        return;
      }
      if (e.key === 'Backspace') {
        const codeEl = codeInputOf(inPre);
        if (codeEl && codeEl.textContent.replace(/\u200b/g, '') === '') {
          e.preventDefault();
          const wrapEl = inPre.closest('.code-block');
          if (wrapEl) removeCodeBlock(wrapEl);
          return;
        }
        return;
      }
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      handleEnter(e, block);
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      toggleInlineFormat('strong');
    } else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'i') {
      e.preventDefault();
      toggleInlineFormat('em');
    } else if (e.key === 'Backspace') {
      handleBackspace(e, block);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      document.execCommand('insertText', false, '    ');
    }
  });

  // 代码块下方插入段落：按钮点击 / Ctrl+Enter / Esc
  function insertParagraphAfterCode(el) {
    const p = document.createElement('p');
    p.innerHTML = '<br>';
    if (el.nextSibling) editor.insertBefore(p, el.nextSibling);
    else editor.appendChild(p);
    placeCaretAtStart(p);
    markDirty();
  }
  function removeCodeBlock(wrapEl) {
    const prev = wrapEl.previousElementSibling;
    wrapEl.remove();
    if (prev) {
      if (prev.tagName === 'P' || prev.tagName === 'H1' || prev.tagName === 'H2' || prev.tagName === 'H3' || prev.tagName === 'H4' || prev.tagName === 'H5' || prev.tagName === 'H6' || prev.tagName === 'LI') placeCaretAtEnd(prev);
      else placeCaretAtStart(prev);
    }
    if (!editor.firstElementChild) { const p = document.createElement('p'); p.innerHTML = '<br>'; editor.appendChild(p); placeCaretAtStart(p); }
    updateEmptyState();
    markDirty();
  }
  // 代码块底部按钮：事件委托
  editor.addEventListener('click', function (e) {
    // 附件卡片按钮：打开 / 另存为
    const acBtn = e.target && e.target.closest ? e.target.closest('.attach-card .ac-btn') : null;
    if (acBtn) {
      e.preventDefault();
      const card = acBtn.closest('.attach-card');
      if (acBtn.classList.contains('ac-open')) openAttach(card);
      else saveAttach(card);
      return;
    }
    // 点击附件卡片：选中（可 Delete 删除；双击打开）
    const ac = e.target && e.target.closest ? e.target.closest('.attach-card') : null;
    if (ac) { selectAttach(ac); deselectImage(); return; }
    // 点击图片：选中并显示缩放手柄；点其他位置取消选中
    if (e.target && e.target.tagName === 'IMG') { selectImage(e.target); return; }
    if (selectedImg) deselectImage();
    if (selectedAttach) deselectAttach();
    // 点击表格：显示列/行/表宽拖拽手柄（不阻止单元格正常编辑）
    const tbl = e.target && e.target.closest ? e.target.closest('table') : null;
    if (tbl) selectTable(tbl);
    else if (selectedTable) deselectTable();
    const btn = e.target && e.target.closest ? e.target.closest('button.code-add') : null;
    if (btn) {
      e.preventDefault();
      const wrapEl = btn.closest('.code-block');
      if (wrapEl) insertParagraphAfterCode(wrapEl);
      return;
    }
    // 点击代码块外框 / 语言栏空白处：把光标落到代码区
    if (!(e.target && e.target.tagName === 'INPUT')) {
      const cb = e.target && e.target.closest ? e.target.closest('.code-block') : null;
      if (cb && !e.target.closest('pre')) {
        placeCaretAtEnd(codeInputOf(cb));
        editor.focus();
      }
    }
  });
  // 语言输入框：把值同步到 data-lang，并做合法性过滤
  editor.addEventListener('input', function (e) {
    if (!e.target || e.target.tagName !== 'INPUT' || !e.target.classList.contains('code-lang')) return;
    const wrapEl = e.target.closest('.code-block');
    if (!wrapEl) return;
    const clean = e.target.value.replace(/[^\w+#.-]/g, '').slice(0, 24);
    if (e.target.value !== clean) e.target.value = clean;
    wrapEl.setAttribute('data-lang', clean);
    syncCodeHighlight(wrapEl);
    markDirty();
  });
  // 点击语言输入框时阻止编辑器抢焦点；点图片/附件时不移动光标、不触发原生拖拽
  editor.addEventListener('mousedown', function (e) {
    if (e.target && e.target.tagName === 'IMG') { e.preventDefault(); if (typeof deselectTable === 'function') deselectTable(); return; }
    if (e.target && e.target.closest && e.target.closest('.attach-card')) {
      e.preventDefault(); if (typeof deselectTable === 'function') deselectTable(); return;
    }
    if (e.target && e.target.tagName === 'INPUT' && e.target.classList.contains('code-lang')) {
      e.stopPropagation();
    }
  });
  // 双击附件卡片：用系统默认程序打开
  editor.addEventListener('dblclick', function (e) {
    const ac = e.target && e.target.closest ? e.target.closest('.attach-card') : null;
    if (ac && !(e.target.closest && e.target.closest('.ac-btn'))) {
      e.preventDefault();
      openAttach(ac);
    }
  });

  // 表格右键菜单：在行/列上操作（加行、加列、删行、删列、删表）
  editor.addEventListener('contextmenu', function (e) {
    const cell = e.target && e.target.closest ? e.target.closest('td,th') : null;
    if (!cell) return;
    e.preventDefault();
    const table = cell.closest('table');
    const tr = cell.closest('tr');
    const menu = document.getElementById('table-menu');
    if (!menu) return;
    menu.innerHTML = '';
    const items = [
      ['在下方插入行', function () { const n = addTableRow(table, tr); focusCell(n.children[0]); markDirty(); }],
      ['在右侧插入列', function () { const idx = Array.prototype.indexOf.call(tr.children, cell); addTableCol(table, idx); focusCell(cell); markDirty(); }],
      ['删除当前行', function () { const p = tr.previousElementSibling; const n = tr.nextElementSibling; deleteTableRow(tr); const target = n || p || table.querySelector('th,td'); focusCell(target); }],
      ['删除当前列', function () { const idx = Array.prototype.indexOf.call(tr.children, cell); deleteTableCol(cell); if (!cell.isConnected) focusCell(table.querySelector('th,td')); else focusCell(cell); }],
      ['删除整张表格', function () { deleteTable(table); }]
    ];
    items.forEach(function (it) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = it[0];
      b.onclick = function () { menu.classList.remove('on'); it[1](); };
      menu.appendChild(b);
    });
    menu.classList.add('on');
    const w = 168, h = menu.offsetHeight || 180;
    menu.style.left = Math.min(e.clientX, window.innerWidth - w - 8) + 'px';
    menu.style.top = Math.min(e.clientY, window.innerHeight - h - 8) + 'px';
  });
  document.addEventListener('mousedown', function (e) {
    const menu = document.getElementById('table-menu');
    if (menu && menu.classList.contains('on') && !menu.contains(e.target)) menu.classList.remove('on');
    if (selectedTable && !(e.target && e.target.closest &&
        (e.target.closest('#table-tools') || e.target.closest('table')))) deselectTable();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      const menu = document.getElementById('table-menu');
      if (menu) menu.classList.remove('on');
    }
  });

  // 判断节点内是否有实际内容（文本或图片）；仅 <br> 占位视为空
  function contentHasAnything(el) {
    if (!el) return false;
    return (el.textContent || '').replace(/\u200b/g, '') !== '' || !!el.querySelector('img,.img-fallback');
  }
  // 删除空文本节点：Range.extractContents 在光标位于文本末尾时仍会产出一个空文本节点，
  // 它会让新段落看起来“有子节点”而跳过 <br> 占位，成为高度为 0 的空段，回车后光标“消失”
  function pruneEmptyText(root) {
    if (!root) return;
    Array.prototype.slice.call(root.childNodes || []).forEach(function (n) {
      if (n.nodeType === Node.TEXT_NODE) { if (n.nodeValue === '') n.remove(); }
      else if (n.nodeType === Node.ELEMENT_NODE && !/^(IMG|INPUT|HR|BR)$/.test(n.tagName)) pruneEmptyText(n);
    });
  }
  // 节点/片段是否含有可渲染内容（文本、图片、换行等），用于判断拆分后的段落是否为空
  function hasRenderableContent(root) {
    if (!root) return false;
    if ((root.textContent || '').replace(/\u200b/g, '') !== '') return true;
    return !!(root.querySelector && root.querySelector('img,br,hr,input,table,pre'));
  }
  // 清理只剩空壳的行内格式元素，避免残留 <strong></strong>
  function cleanEmptyInline(root) {
    if (!root) return;
    root.querySelectorAll('strong,em,code,del,a').forEach(function (el) {
      if (!contentHasAnything(el)) el.remove();
    });
  }

  // 在光标处把块的尾部内容切出来（选区非折叠时先删掉选区内容）：
  // 原块只保留光标前的内容，返回 { beforeHas, afterFrag, activeTags }
  // beforeHas：光标前是否有内容；afterFrag：光标后的内容；
  // activeTags：光标处处于激活态的行内格式（粗体/斜体/行内代码等）
  function cutBlockTailAtCaret(block) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return null;
    let range = sel.getRangeAt(0);
    if (!range.collapsed) {
      range.deleteContents();
      sel.collapse(range.startContainer, range.startOffset);
      range = sel.getRangeAt(0);
    }
    // 光标之前的行内格式必须在 extractContents 之前取（提取后节点会被搬走）
    const activeTags = activeInlineTags(range.startContainer, block);
    // 光标之前是否有内容（判断是否在块首回车）
    const beforeCheck = document.createRange();
    beforeCheck.selectNodeContents(block);
    beforeCheck.setEnd(range.startContainer, range.startOffset);
    const beforeHas = contentHasAnything(beforeCheck.cloneContents());

    // 把光标之后的内容整体搬到片段：只保留这些节点自身携带的格式
    const tail = document.createRange();
    tail.setStart(range.startContainer, range.startOffset);
    tail.setEnd(block, block.childNodes.length);
    const afterFrag = tail.extractContents();
    cleanEmptyInline(block);
    pruneEmptyText(block);
    pruneEmptyText(afterFrag);
    if (!hasRenderableContent(block)) block.innerHTML = '<br>';
    return { beforeHas: beforeHas, afterFrag: afterFrag, activeTags: activeTags };
  }

  // 普通段落回车：手动拆分，新段落不继承粗体/斜体等行内格式
  // （浏览器默认回车会把光标所处的行内格式带进新段落，导致无法取消）
  function splitParagraph(block) {
    // 空段落（仅 <br> 占位）：直接在其下方新建空段落，不搬运占位；
    // 引用内的空段落则退出引用
    if (!contentHasAnything(block)) {
      if (block.closest('blockquote')) { exitBlockquote(block); return; }
      const np = document.createElement('p');
      np.innerHTML = '<br>';
      block.parentNode.insertBefore(np, block.nextSibling);
      placeCaretAtStart(np);
      return;
    }
    const cut = cutBlockTailAtCaret(block);
    if (!cut) return;
    const beforeHas = cut.beforeHas, afterFrag = cut.afterFrag, activeTags = cut.activeTags;

    // 引用块内回车：普通内容在引用内部新建段落（保留引用格式）；
    // 空段落再回车则退出引用，回到普通段落（与列表、标题的回车约定一致）
    if (block.closest('blockquote') && !beforeHas && !contentHasAnything(afterFrag)) {
      exitBlockquote(block);
      return;
    }
    if (!beforeHas) {
      // 光标在段首：内容还原回原段落（清掉可能已放的 <br> 占位，避免残留在内容前后），
      // 在其上方插入新空段落
      block.innerHTML = '';
      if (hasRenderableContent(afterFrag)) block.appendChild(afterFrag);
      cleanEmptyInline(block);
      pruneEmptyText(block);
      if (!hasRenderableContent(block)) block.innerHTML = '<br>';
      const np = document.createElement('p');
      np.innerHTML = '<br>';
      block.parentNode.insertBefore(np, block);
      placeCaretAtStart(np);
      return;
    }
    const np = document.createElement('p');
    if (hasRenderableContent(afterFrag)) np.appendChild(afterFrag);
    // 光标处激活的行内格式（粗体/斜体/行内代码）不延续到新段落
    (activeTags || []).forEach(function (t) { unwrapTag(np, t); });
    cleanEmptyInline(np);
    pruneEmptyText(np);
    if (!hasRenderableContent(np)) np.innerHTML = '<br>';
    block.parentNode.insertBefore(np, block.nextSibling);
    placeCaretAtStart(np);
  }

  // 标题回车：在光标处截断标题
  // - 光标在标题中间：光标前留在原标题，光标后成为同级别的新标题
  // - 光标在标题末尾：在下方新建普通段落（结束标题）
  // - 光标在标题开头：内容留在原标题，在上方插入空段落
  function splitHeading(block) {
    if (!contentHasAnything(block)) { insertParagraphAfter(block); return; }
    const cut = cutBlockTailAtCaret(block);
    if (!cut) { insertParagraphAfter(block); return; }
    const afterHas = hasRenderableContent(cut.afterFrag);
    if (!afterHas) {
      insertParagraphAfter(block);
      return;
    }
    if (!cut.beforeHas) {
      // 光标在标题开头：内容还原回原标题，在其上方插入空段落
      block.innerHTML = '';
      block.appendChild(cut.afterFrag);
      cleanEmptyInline(block);
      pruneEmptyText(block);
      if (!hasRenderableContent(block)) block.innerHTML = '<br>';
      const np = document.createElement('p');
      np.innerHTML = '<br>';
      block.parentNode.insertBefore(np, block);
      placeCaretAtStart(np);
      return;
    }
    // 光标在标题中间：光标后的内容成为同级新标题（保留内容自身的行内格式）
    const nh = document.createElement(block.tagName.toLowerCase());
    nh.appendChild(cut.afterFrag);
    cleanEmptyInline(nh);
    pruneEmptyText(nh);
    if (!hasRenderableContent(nh)) nh.innerHTML = '<br>';
    block.parentNode.insertBefore(nh, block.nextSibling);
    placeCaretAtStart(nh);
  }

  // 回车时新段落不应继承光标处激活的行内格式：提取尾部内容后若残留
  // 当光标不在某个格式元素内部时，把该格式元素在整个新段落中的碎片全部剥掉
  function activeInlineTags(node, block) {
    const tags = [];
    let el = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    while (el && el !== block) {
      const t = el.tagName ? el.tagName.toLowerCase() : '';
      if (t === 'strong' || t === 'b' || t === 'em' || t === 'i' || t === 'code' || t === 'del' || t === 's') tags.push(t);
      el = el.parentElement;
    }
    return tags;
  }
  function unwrapTag(root, tag) {
    if (!root || !root.querySelectorAll) return;
    const aliases = { strong: 'strong,b', em: 'em,i', del: 'del,s', code: 'code' };
    root.querySelectorAll(aliases[tag] || tag).forEach(function (n) {
      while (n.firstChild) n.parentNode.insertBefore(n.firstChild, n);
      n.remove();
    });
  }
  function exitBlockquote(p) {
    const bq = p.closest('blockquote');
    if (!bq) return;
    const after = [];
    let n = p.nextElementSibling;
    while (n) { after.push(n); n = n.nextElementSibling; }
    const prevHas = !!bq.querySelector(':scope > p:not(:last-child)') && (p.previousElementSibling !== null);
    const np = document.createElement('p');
    np.innerHTML = '<br>';
    if (p.previousElementSibling) {
      // 引用中段：当前段落之后的留在新引用块，当前段落退出为普通段落
      bq.parentNode.insertBefore(np, bq.nextSibling);
      if (after.length) {
        const bq2 = document.createElement('blockquote');
        after.forEach(a => bq2.appendChild(a));
        bq.parentNode.insertBefore(bq2, np.nextSibling);
      }
      p.remove();
      if (!bq.querySelector('p')) bq.remove();
    } else {
      // 引用首段且为空：直接把空段落挪到引用之外，引用本身保留其余段落
      p.remove();
      if (!bq.querySelector('p')) {
        bq.parentNode.insertBefore(np, bq);
        bq.remove();
      } else {
        bq.parentNode.insertBefore(np, bq.nextSibling);
      }
    }
    placeCaretAtStart(np);
    markDirty();
  }

  function handleEnter(e, block) {
    if (!block) return;
    // 代码块内不拦截
    if (block.closest && block.closest('pre')) return;
    const sel = window.getSelection();
    let node = sel.anchorNode;
    if (!node) return;
    if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
    const li = node ? node.closest('li') : null;

    if (li) {
      const text = li.textContent.replace(/\u200b/g, '').trim();
      if (text === '') {
        // 空列表项回车 -> 退出列表
        e.preventDefault();
        exitList(li);
        return;
      }
      // 有内容：手动拆分列表项。光标后内容搬到新列表项（同类型延续），
      // 光标在末尾时新建空列表项；任务列表项的新项同样带未勾选复选框
      e.preventDefault();
      const isTask = !!li.querySelector('input[type=checkbox]');
      const cut = cutBlockTailAtCaret(li);
      if (!cut) return;
      const afterHas = hasRenderableContent(cut.afterFrag);
      if (!cut.beforeHas) {
        // 光标在列表项开头：内容留在原列表项，在其上方插入空列表项
        const cb = isTask ? li.querySelector('input[type=checkbox]') : null;
        li.innerHTML = '';
        if (cb) li.appendChild(cb);
        if (afterHas) li.appendChild(cut.afterFrag);
        cleanEmptyInline(li);
        pruneEmptyText(li);
        if (!hasRenderableContent(li)) li.innerHTML = '<br>';
        const prev = document.createElement('li');
        if (isTask) {
          prev.className = 'task';
          const cb2 = document.createElement('input');
          cb2.type = 'checkbox';
          prev.appendChild(cb2);
          prev.appendChild(document.createTextNode('\u200b'));
        } else {
          prev.innerHTML = '<br>';
        }
        li.parentNode.insertBefore(prev, li);
        if (isTask) placeCaretAtTextOffset(prev, 1); else placeCaretAtStart(prev);
        markDirty();
        return;
      }
      const newLi = document.createElement('li');
      if (isTask) {
        newLi.className = 'task';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        newLi.appendChild(cb);
      }
      if (afterHas) newLi.appendChild(cut.afterFrag);
      cleanEmptyInline(newLi);
      pruneEmptyText(newLi);
      if (isTask) {
        if (!afterHas) newLi.appendChild(document.createTextNode('\u200b'));
      } else if (!hasRenderableContent(newLi)) {
        newLi.innerHTML = '<br>';
      }
      li.parentNode.insertBefore(newLi, li.nextSibling);
      if (isTask) placeCaretAtTextOffset(newLi, afterHas ? 0 : 1);
      else placeCaretAtStart(newLi);
      markDirty();
      return;
    }

    const tag = block.tagName.toLowerCase();
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      // 标题回车：在光标处截断标题——中间回车拆成两个同级标题，
      // 末尾回车在下方新建段落，开头回车在上方补空段落
      e.preventDefault();
      splitHeading(block);
      buildOutline();
      markDirty();
      return;
    }
    if (tag === 'p' || tag === 'div') {
      // 普通段落交给手动拆分，确保新段落不继承行内格式
      e.preventDefault();
      splitParagraph(block);
      markDirty();
      return;
    }
  }

  // Ctrl+B / Ctrl+I：对选区加粗/斜体；选区已在该格式内则取消格式；
  // 光标在格式内时跳到格式元素之后，退出该格式继续输入
  function closestTagElement(node, tag) {
    let el = node && node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!el || !el.closest) return null;
    return el.closest(tag);
  }
  function toggleInlineFormat(tag) {
    if (preOfSelection()) return;
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const a = closestTagElement(range.startContainer, tag);
    const b = closestTagElement(range.endContainer, tag);
    if (range.collapsed) {
      if (a && editor.contains(a)) {
        // 光标在格式元素内：在元素之后插入一个零宽文本锚点并把光标放进去，
        // 直接 setStartAfter 后浏览器仍会把后续输入算回 <strong> 里
        const anchor = document.createTextNode('\u200b');
        a.parentNode.insertBefore(anchor, a.nextSibling);
        const r = document.createRange();
        r.setStart(anchor, 1); r.collapse(true);
        sel.removeAllRanges(); sel.addRange(r);
        markDirty();
      }
      return;
    }
    if (a && a === b && editor.contains(a)) {
      // 选区整体在同一个格式元素内：取消格式，拆掉外壳
      const parent = a.parentNode;
      const first = a.firstChild, last = a.lastChild;
      while (a.firstChild) parent.insertBefore(a.firstChild, a);
      a.remove();
      if (first && last) {
        const r = document.createRange();
        r.setStartBefore(first); r.setEndAfter(last);
        sel.removeAllRanges(); sel.addRange(r);
      }
      markDirty();
      return;
    }
    // 对选区包裹格式；先去掉片段内同标签嵌套，避免产生 **a****b**
    const frag = range.extractContents();
    const wrapper = document.createElement(tag);
    wrapper.appendChild(frag);
    wrapper.querySelectorAll(tag).forEach(function (n) {
      while (n.firstChild) n.parentNode.insertBefore(n.firstChild, n);
      n.remove();
    });
    range.insertNode(wrapper);
    const r = document.createRange();
    r.selectNodeContents(wrapper);
    sel.removeAllRanges(); sel.addRange(r);
    markDirty();
  }

  function exitList(li) {
    const ul = li.parentElement;
    const p = document.createElement('p');
    p.innerHTML = '<br>';
    if (li.nextSibling) {
      ul.parentNode.insertBefore(p, ul.nextSibling ? ul.nextSibling : null);
    } else {
      ul.parentNode.insertBefore(p, ul.nextSibling);
    }
    // 若列表空了则移除
    if (!ul.querySelector('li')) ul.remove();
    li.remove();
    placeCaretAtStart(p);
    buildOutline();
    markDirty();
  }

  function handleBackspace(e, block) {
    // 全选删除：统一清空为单一空段落。
    // 浏览器原生删除整篇文档后常留下空壳/残留标签（如 <h1><br></h1>、<ul></ul>），
    // 后续输入会被包进标题或空列表，段落结构错乱
    if (selectionCoversWholeDoc()) {
      e.preventDefault();
      const sel = window.getSelection();
      editor.innerHTML = '<p><br></p>';
      const p = editor.firstChild;
      const r = document.createRange();
      r.setStart(p, 0); r.collapse(true);
      sel.removeAllRanges(); sel.addRange(r);
      markDirty(); buildOutline(); updateEmptyState();
      return;
    }
    if (!block) return;
    // 只在块为空时处理：合并到上一个块
    const text = block.textContent.replace(/\u200b/g, '').trim();
    if (text !== '') return;
    const sel = window.getSelection();
    if (!sel.isCollapsed) return;
    const tag = block.tagName.toLowerCase();
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      // 空标题退格 -> 变回段落
      e.preventDefault();
      convertBlock(block, 'p', '<br>');
      buildOutline();
      markDirty();
    } else if (tag === 'blockquote') {
      e.preventDefault();
      const p = block.querySelector('p') || block;
      const newP = document.createElement('p');
      newP.innerHTML = p.innerHTML || '<br>';
      editor.replaceChild(newP, block);
      placeCaretAtEnd(newP);
      markDirty();
    }
  }
  function placeCaretAtEnd(el) {
    const sel = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(el); range.collapse(false);
    sel.removeAllRanges(); sel.addRange(range);
  }

  /* ============================================================
   * 第六部分：输入事件 —— 触发语法转换
   * ============================================================ */
  editor.addEventListener('input', function (e) {
    if (e.target && e.target.tagName === 'INPUT') return;
    if (isComposing) return;
    // 代码块：浏览器把字符写进了可编辑层；用选区判断是否在代码区内
    // （焦点常停在 #editor 根节点，e.target 不可靠），统一收拢回纯文本模型并同步语法高亮
    const preSel = preOfSelection();
    if (preSel) {
      const wrapEl = preSel.closest('.code-block');
      const codeEl = codeInputOf(preSel);
      if (codeEl) normalizeCodeInput(codeEl, wrapEl);
      markDirty();
      return;
    }
    // 表格单元格内不做 Markdown 语法转换，保持单元格内容原样
    if (e.target && e.target.closest && e.target.closest('td,th')) { markDirty(); return; }
    // 空文档落点 / 裸文本节点归一化到 <p>
    ensureEmptyParagraph();
    wrapBareTextNodes();
    const block = currentBlock();
    checkBlockSyntax(block);
    checkInlineFormat();
    buildOutline();
    updateEmptyState();
    markDirty();
  });
  // 把代码区 DOM 归一化为单文本节点（纯文本模型），并同步高亮层，保持光标位置
  function normalizeCodeInput(codeEl, wrapEl) {
    const txt = codeTextOf(codeEl);
    const off = codeCaretOffset(codeEl);
    setCodeText(codeEl, txt);
    setCodeCaret(codeEl, off);
    if (wrapEl) syncCodeHighlight(wrapEl);
  }
  // 输入法组合输入期间不做语法转换，待 compositionend 后再跑一次检测
  editor.addEventListener('compositionstart', function () { isComposing = true; });
  editor.addEventListener('compositionend', function () {
    isComposing = false;
    const pre = preOfSelection();
    if (pre) {
      const wrapEl = pre.closest('.code-block');
      const codeEl = codeInputOf(pre);
      if (codeEl) normalizeCodeInput(codeEl, wrapEl);
      markDirty();
      return;
    }
    const block = currentBlock();
    checkBlockSyntax(block);
    checkInlineFormat();
    markDirty();
  });

  // 粘贴：剪贴板里是文件（资源管理器复制的文件 / KMark 复制的附件）→ 交给宿主挂载为附件/图片；
  // 是附件卡片的 Markdown → 由宿主带入附件文件后生成卡片；其余按纯文本粘贴
  // （表格单元格内粘贴纯文本时去掉换行，避免破坏表格结构；代码区按纯文本模型插入）
  editor.addEventListener('paste', function (e) {
    e.preventDefault();
    const cd = e.clipboardData || window.clipboardData;
    const files = cd && cd.files ? cd.files : null;
    const text = cd ? (cd.getData('text/plain') || '') : '';
    let html = '';
    try { html = cd && cd.getData ? (cd.getData('text/html') || '') : ''; } catch (_) { html = ''; }
    routePastedContent(!!(files && files.length > 0), text, html);
  });

  /* ============================================================
   * 第七部分：表格编辑
   * ============================================================ */
  // 把 data-kmark-cols / rows 里记下的尺寸应用到表格（未调整过的表格保持自适应）
  // root 既可以是文档根（加载时批量应用），也可以是表格自身（拖拽中实时生效）
  function applyTableSizes(root) {
    if (!root || !root.querySelectorAll) return;
    const tables = [];
    if (root.matches && root.matches('table[data-kmark-cols],table[data-kmark-rows],table[data-kmark-width]')) tables.push(root);
    root.querySelectorAll('table[data-kmark-cols],table[data-kmark-rows],table[data-kmark-width]').forEach(function (t) { tables.push(t); });
    tables.forEach(function (table) {
      const sz = tableSizeOf(table);
      const trs = Array.from(table.querySelectorAll('tr'));
      if (sz.cols.length) {
        table.style.tableLayout = 'fixed';
        table.style.width = 'auto';
        trs.forEach(function (tr) {
          Array.from(tr.children).forEach(function (cell, idx) {
            if (sz.cols[idx] > 0) cell.style.width = sz.cols[idx] + 'px';
          });
        });
      }
      if (sz.rows.length) {
        trs.forEach(function (tr, idx) {
          if (sz.rows[idx] > 0) tr.style.height = sz.rows[idx] + 'px';
        });
      }
    });
  }
  // 增删行/列后按 DOM 上保留的内联尺寸重建数组，任意位置增删都不错位
  function syncTableSizeAttrs(table) {
    if (!table) return;
    const sz = tableSizeOf(table);
    if (!sz.cols.length && !sz.rows.length) return;
    const trs = Array.from(table.querySelectorAll('tr'));
    if (sz.cols.length) {
      const avg = Math.max(80, Math.round(sz.cols.reduce((a, b) => a + b, 0) / sz.cols.length));
      const first = trs[0];
      const cols = first ? Array.from(first.children).map((c, i) => {
        const w = parseFloat(c.style.width);
        return w > 0 ? Math.round(w) : (sz.cols[i] || avg);
      }) : [];
      sz.cols = cols;
      table.setAttribute('data-kmark-cols', sz.cols.join(','));
      table.setAttribute('data-kmark-width', String(sz.cols.reduce((a, b) => a + b, 0)));
    }
    if (sz.rows.length) {
      sz.rows = trs.map((tr, i) => {
        const h = parseFloat(tr.style.height);
        return h > 0 ? Math.round(h) : (sz.rows[i] || 0);
      });
      table.setAttribute('data-kmark-rows', sz.rows.join(','));
    }
    applyTableSizes(table);
  }

  // 生成一张空白 GFM 表格（rows 行数据 + 1 行表头，cols 列）
  function buildTableDom(rows, cols) {
    const table = document.createElement('table');
    const thead = document.createElement('thead');
    const trh = document.createElement('tr');
    for (let c = 0; c < cols; c++) {
      const th = document.createElement('th');
      th.innerHTML = '<br>';
      th.setAttribute('data-cell', '1');
      trh.appendChild(th);
    }
    thead.appendChild(trh);
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (let r = 0; r < rows; r++) {
      const tr = document.createElement('tr');
      for (let c = 0; c < cols; c++) {
        const td = document.createElement('td');
        td.innerHTML = '<br>';
        td.setAttribute('data-cell', '1');
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    return table;
  }

  // 把光标放进单元格（空单元格放 <br> 占位前；有内容放文本末尾）
  function focusCell(cell) {
    if (!cell) return;
    const sel = window.getSelection();
    const range = document.createRange();
    const txt = (cell.textContent || '').replace(/\u200b/g, '');
    if (txt !== '') {
      range.selectNodeContents(cell);
      range.collapse(false);
    } else {
      const first = cell.firstChild;
      if (first && first.nodeType === Node.ELEMENT_NODE && first.tagName === 'BR') {
        range.setStartBefore(first);
      } else if (first && first.nodeType === Node.TEXT_NODE) {
        range.setStart(first, 0);
      } else {
        range.selectNodeContents(cell);
        range.collapse(true);
      }
    }
    range.collapse(true);
    sel.removeAllRanges(); sel.addRange(range);
    document.getElementById('editor').focus();
  }

  // 当前选区所在的单元格与表格
  function cellOfSelection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return { cell: null, table: null };
    let n = sel.anchorNode;
    if (!n) return { cell: null, table: null };
    let el = n.nodeType === Node.TEXT_NODE ? n.parentElement : n;
    if (!el || !el.closest) return { cell: null, table: null };
    const cell = el.closest('td,th');
    if (!cell) return { cell: null, table: null };
    return { cell: cell, table: cell.closest('table') };
  }

  // 在表格末尾追加一行（复制列数）
  function addTableRow(table, afterTr) {
    const cols = table.querySelectorAll('thead tr:first-child th').length ||
                 (table.querySelector('tr') ? table.querySelector('tr').children.length : 0);
    const tr = document.createElement('tr');
    for (let c = 0; c < cols; c++) {
      const td = document.createElement('td');
      td.innerHTML = '<br>';
      td.setAttribute('data-cell', '1');
      tr.appendChild(td);
    }
    if (afterTr && afterTr.nextSibling) afterTr.parentNode.insertBefore(tr, afterTr.nextSibling);
    else {
      const body = table.querySelector('tbody');
      if (body) body.appendChild(tr); else table.appendChild(tr);
    }
    syncTableSizeAttrs(table);
    return tr;
  }

  // 在表格指定列右侧插入一列
  function addTableCol(table, colIdx) {
    table.querySelectorAll('tr').forEach(function (tr) {
      const ref = tr.children[colIdx + 1] || null;
      const cell = document.createElement(tr.closest('thead') ? 'th' : 'td');
      cell.innerHTML = '<br>';
      cell.setAttribute('data-cell', '1');
      if (ref) tr.insertBefore(cell, ref); else tr.appendChild(cell);
    });
    syncTableSizeAttrs(table);
  }

  function deleteTableRow(tr) {
    const table = tr.closest('table');
    if (!table) return;
    const body = tr.closest('tbody');
    if (body) {
      if (body.children.length <= 1) { deleteTable(table); return; }
      tr.remove();
      syncTableSizeAttrs(table);
    } else {
      // 删表头行等于删整表
      deleteTable(table);
    }
  }

  function deleteTableCol(cell) {
    const table = cell.closest('table');
    if (!table) return;
    const idx = Array.prototype.indexOf.call(cell.parentElement.children, cell);
    const rows = table.querySelectorAll('tr');
    let maxCols = 0;
    rows.forEach(function (tr) { if (tr.children.length > maxCols) maxCols = tr.children.length; });
    if (maxCols <= 1) { deleteTable(table); return; }
    rows.forEach(function (tr) { if (tr.children[idx]) tr.children[idx].remove(); });
    syncTableSizeAttrs(table);
  }

  // 删除整张表，并把光标移到表的后一个块（或前一个块）
  function deleteTable(table) {
    if (typeof deselectTable === 'function') deselectTable();
    const prev = table.previousSibling;
    const next = table.nextSibling;
    table.remove();
    if (next && next.nodeType === 1) {
      const firstCell = next.matches && next.matches('table') ? next.querySelector('td,th') : next;
      if (firstCell && firstCell.matches && firstCell.matches('td,th')) { focusCell(firstCell); return; }
      placeCaretAtStart(firstCell);
    } else if (prev && prev.nodeType === 1) {
      placeCaretAtEnd(prev);
    } else {
      const p = document.createElement('p');
      p.innerHTML = '<br>';
      editor.appendChild(p);
      placeCaretAtStart(p);
    }
    markDirty();
  }

  function insertTable(rows, cols) {
    const table = buildTableDom(rows, cols);
    // 插在当前块之后；没有块则追加到末尾
    const sel = window.getSelection();
    let anchorBlock = null;
    if (sel && sel.rangeCount) {
      let n = sel.anchorNode;
      if (n) {
        let el = n.nodeType === Node.TEXT_NODE ? n.parentElement : n;
        while (el && el.parentElement !== editor && el !== editor) el = el.parentElement;
        if (el && el !== editor) anchorBlock = el;
      }
    }
    if (anchorBlock && anchorBlock.parentNode === editor) {
      editor.insertBefore(table, anchorBlock.nextSibling);
    } else {
      const emptyP = editor.querySelector(':scope > p:only-child');
      if (emptyP && !contentHasAnything(emptyP) && !editor.querySelector(':scope > *:not(p)')) {
        editor.replaceChild(table, emptyP);
      } else {
        editor.appendChild(table);
      }
    }
    // 表格后没有内容时补一个空段落作为落点
    if (!table.nextSibling) {
      const tail = document.createElement('p');
      tail.innerHTML = '<br>';
      editor.appendChild(tail);
    }
    // 光标放在第一个表头单元格
    const first = table.querySelector('th,td');
    focusCell(first);
    buildOutline();
    markDirty();
  }

  // 表格内回车：单元格内换行；Tab 跳格；Shift+Tab 回退；
  // 最后一个单元格 Tab 时自动补一行，方便连续录表
  function tableKeydown(e, cell, table) {
    if (!cell) return false;
    if (e.key === 'Enter' && !e.shiftKey && !(e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      document.execCommand('insertLineBreak');
      markDirty();
      return true;
    }
    if (e.key === 'Tab') {
      e.preventDefault();
      const all = Array.prototype.slice.call(table.querySelectorAll('th,td'));
      const idx = all.indexOf(cell);
      let target = idx + (e.shiftKey ? -1 : 1);
      if (target >= all.length) {
        // 到末尾：自动追加一行并聚焦到新行首列
        const tr = addTableRow(table, null);
        markDirty();
        focusCell(tr.children[0]);
        return true;
      }
      if (target < 0) return true;
      focusCell(all[target]);
      return true;
    }
    if (e.key === 'Backspace' && e.shiftKey && (e.ctrlKey || e.metaKey)) {
      // Ctrl+Shift+Backspace 删除整表（避免误按）
      e.preventDefault();
      deleteTable(table);
      return true;
    }
    return false;
  }

  // 表格内的编辑行为与普通段落隔离：不做语法转换
  function inTableCell(e) {
    const t = e.target;
    if (!t || !t.closest) return false;
    return !!t.closest('td,th');
  }

  // 插入表格对话框
  const tableDialog = document.getElementById('table-dialog');
  function closeTableDialog() { tableDialog.classList.remove('on'); }
  function openTableDialog() {
    tableDialog.classList.add('on');
    const r = document.getElementById('td-rows');
    r.focus(); r.select();
  }
  document.getElementById('td-cancel').onclick = closeTableDialog;
  document.getElementById('td-ok').onclick = () => {
    const rows = Math.max(1, Math.min(50, parseInt(document.getElementById('td-rows').value, 10) || 3));
    const cols = Math.max(1, Math.min(12, parseInt(document.getElementById('td-cols').value, 10) || 3));
    closeTableDialog();
    insertTable(rows, cols);
    toast('已插入 ' + rows + ' 行 × ' + cols + ' 列');
  };
  tableDialog.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('td-ok').click(); }
    else if (e.key === 'Escape') { e.preventDefault(); closeTableDialog(); }
  });

  /* ---------- 表格拖拽调整大小 ----------
   * 点击表格显示浮层：拖动列边界改列宽（相邻列互补，保持总宽）、
   * 拖动行边界改行高、拖右下角等比调整整表宽度；双击手柄或点「重置尺寸」恢复自适应。
   * 尺寸记在 table 的 data-kmark-cols / rows / width 上，写回 Markdown 时输出一行尺寸注释。
   */
  const TBL_COL_MIN = 48, TBL_ROW_MIN = 28, TBL_MAX = 2400;
  let selectedTable = null;
  let tableTools = null;
  let tableDrag = null;

  function clampSize(v, min, max) { return Math.max(min, Math.min(max, Math.round(v))); }

  function clearTableHandles() {
    if (tableTools) tableTools.querySelectorAll('.tt-col,.tt-row').forEach(n => n.remove());
  }
  function deselectTable() {
    if (tableDrag) {
      tableDrag = null;
      document.body.classList.remove('table-col-resizing', 'table-row-resizing', 'table-size-resizing');
    }
    if (selectedTable) { selectedTable.classList.remove('table-selected'); selectedTable = null; }
    if (tableTools) { tableTools.classList.remove('on'); clearTableHandles(); }
  }
  function selectTable(table) {
    if (!table || !table.isConnected) return;
    if (typeof deselectImage === 'function') deselectImage();
    if (typeof deselectAttach === 'function') deselectAttach();
    if (selectedTable === table) { syncTableTools(); return; }
    deselectTable();
    selectedTable = table;
    table.classList.add('table-selected');
    syncTableTools();
  }
  // 首次拖拽时把当前实际列宽/行高固化下来，避免切换布局时跳动。
  // 布局尚未稳定（窗口刚恢复、字体未排完）时单元格测出来的宽度会明显偏小，
  // 这里用表格实际总宽 / 总高做一次比例校验，避免把表格固化成错误的窄表。
  function ensureTableMeasured(table) {
    const rect = table.getBoundingClientRect();
    if (!table.getAttribute('data-kmark-cols')) {
      const first = table.querySelector('tr');
      if (first) {
        let cols = Array.from(first.children).map(cell =>
          clampSize(cell.getBoundingClientRect().width, TBL_COL_MIN, TBL_MAX));
        const sum = cols.reduce((a, b) => a + b, 0);
        if (rect.width > 0 && sum > 0 && Math.abs(sum - rect.width) > Math.max(12, rect.width * 0.08)) {
          const k = rect.width / sum;
          cols = cols.map(w => clampSize(w * k, TBL_COL_MIN, TBL_MAX));
        }
        table.setAttribute('data-kmark-cols', cols.join(','));
        table.setAttribute('data-kmark-width', String(cols.reduce((a, b) => a + b, 0)));
      }
    }
    if (!table.getAttribute('data-kmark-rows')) {
      let rows = Array.from(table.querySelectorAll('tr')).map(tr =>
        clampSize(tr.getBoundingClientRect().height, TBL_ROW_MIN, TBL_MAX));
      const sum = rows.reduce((a, b) => a + b, 0);
      if (rect.height > 0 && sum > 0 && Math.abs(sum - rect.height) > Math.max(12, rect.height * 0.1)) {
        const k = rect.height / sum;
        rows = rows.map(h => clampSize(h * k, TBL_ROW_MIN, TBL_MAX));
      }
      if (rows.length) table.setAttribute('data-kmark-rows', rows.join(','));
    }
    applyTableSizes(table);
  }
  function writeTableSizes(table, cols, rows) {
    if (cols) {
      table.setAttribute('data-kmark-cols', cols.join(','));
      table.setAttribute('data-kmark-width', String(cols.reduce((a, b) => a + b, 0)));
    }
    if (rows) table.setAttribute('data-kmark-rows', rows.join(','));
    applyTableSizes(table);
    syncTableTools();
    markDirty();
  }
  function resetTableSizes(table) {
    if (!table) return;
    table.removeAttribute('data-kmark-cols');
    table.removeAttribute('data-kmark-rows');
    table.removeAttribute('data-kmark-width');
    table.style.tableLayout = '';
    table.style.width = '';
    table.querySelectorAll('tr').forEach(tr => {
      tr.style.height = '';
      Array.from(tr.children).forEach(c => { c.style.width = ''; });
    });
    syncTableTools();
    markDirty();
    toast('已恢复表格默认大小');
  }
  // 纯计算：相邻两列/两行互补，夹取到上下限时把差额退回给拖拽侧
  function computeTableColDrag(start, dx) {
    const cols = start.cols.slice(), i = start.col;
    if (i < 0 || i >= cols.length) return cols;
    if (i === cols.length - 1) {
      cols[i] = clampSize(cols[i] + dx, TBL_COL_MIN, TBL_MAX);
    } else {
      const delta = clampSize(cols[i] + dx, TBL_COL_MIN, TBL_MAX) - cols[i];
      const next = clampSize(cols[i + 1] - delta, TBL_COL_MIN, TBL_MAX);
      cols[i] += cols[i + 1] - next;
      cols[i + 1] = next;
    }
    return cols;
  }
  function computeTableRowDrag(start, dy) {
    const rows = start.rows.slice(), i = start.row;
    if (i < 0 || i >= rows.length) return rows;
    if (i === rows.length - 1) {
      rows[i] = clampSize(rows[i] + dy, TBL_ROW_MIN, TBL_MAX);
    } else {
      const delta = clampSize(rows[i] + dy, TBL_ROW_MIN, TBL_MAX) - rows[i];
      const next = clampSize(rows[i + 1] - delta, TBL_ROW_MIN, TBL_MAX);
      rows[i] += rows[i + 1] - next;
      rows[i + 1] = next;
    }
    return rows;
  }
  function computeTableWidthDrag(start, dx) {
    const oldTotal = start.cols.reduce((a, b) => a + b, 0) || 1;
    const target = clampSize(oldTotal + dx, start.cols.length * TBL_COL_MIN, TBL_MAX);
    return start.cols.map(w => clampSize(w * target / oldTotal, TBL_COL_MIN, TBL_MAX));
  }
  function syncTableTools() {
    if (!tableTools) tableTools = document.getElementById('table-tools');
    if (!tableTools) return;
    const table = selectedTable;
    if (!table || !table.isConnected || !table.getClientRects().length) {
      tableTools.classList.remove('on');
      return;
    }
    const rect = table.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) { tableTools.classList.remove('on'); return; }
    tableTools.classList.add('on');
    tableTools.style.left = rect.left + 'px';
    tableTools.style.top = rect.top + 'px';
    tableTools.style.width = rect.width + 'px';
    tableTools.style.height = rect.height + 'px';
    const trs = Array.from(table.querySelectorAll('tr'));
    const first = trs[0];
    let cols, rows;
    if (tableDrag) {
      cols = tableTools.querySelectorAll('.tt-col');
      rows = tableTools.querySelectorAll('.tt-row');
    } else {
      clearTableHandles();
      cols = []; rows = [];
      if (first) {
        Array.from(first.children).forEach(function (_, c) {
          const h = document.createElement('span');
          h.className = 'tt-col'; h.setAttribute('data-kind', 'col'); h.setAttribute('data-col', String(c));
          h.title = '拖动调整第 ' + (c + 1) + ' 列宽度（双击恢复默认）';
          tableTools.appendChild(h); cols.push(h);
        });
      }
      trs.forEach(function (_, r) {
        const h = document.createElement('span');
        h.className = 'tt-row'; h.setAttribute('data-kind', 'row'); h.setAttribute('data-row', String(r));
        h.title = '拖动调整第 ' + (r + 1) + ' 行高度（双击恢复默认）';
        tableTools.appendChild(h); rows.push(h);
      });
    }
    if (first) {
      const cells = Array.from(first.children);
      cols.forEach(function (h, c) {
        if (!cells[c]) return;
        h.style.left = (cells[c].getBoundingClientRect().right - rect.left) + 'px';
        h.style.height = rect.height + 'px';
      });
    }
    trs.forEach(function (tr, r) {
      if (!rows[r]) return;
      rows[r].style.top = (tr.getBoundingClientRect().bottom - rect.top) + 'px';
      rows[r].style.width = rect.width + 'px';
    });
    const sz = tableSizeOf(table);
    const sizeEl = tableTools.querySelector('.tt-size');
    if (sizeEl) {
      sizeEl.textContent = sz.cols.length
        ? '宽 ' + Math.round(rect.width) + 'px · 列 ' + sz.cols.join('/') + ' · 拖动列线/行线调整'
        : '宽 ' + Math.round(rect.width) + 'px · 拖动单元格右边线/下边线调整';
    }
    tableTools.classList.toggle('bar-below', rect.top < 48);
  }
  (function initTableTools() {
    tableTools = document.getElementById('table-tools');
    if (!tableTools) return;
    const resetBtn = tableTools.querySelector('.tt-reset');
    if (resetBtn) resetBtn.addEventListener('click', function (e) {
      e.preventDefault(); e.stopPropagation(); resetTableSizes(selectedTable);
    });
    function startTableDrag(e, table, kind, col, row, handleSel) {
      e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      selectTable(table);
      const h = handleSel && tableTools ? tableTools.querySelector(handleSel) : null;
      // 尺寸延迟到第一次真正移动（>2px）时再固化：只是点一下手柄不会改动表格尺寸
      tableDrag = {
        kind: kind, x: e.clientX, y: e.clientY, cols: null, rows: null, handle: h,
        col: col, row: row
      };
      if (h) {
        h.classList.add('tt-dragging');
        try { h.setPointerCapture(e.pointerId); } catch (_) {}
      }
      document.body.classList.add(kind === 'col' ? 'table-col-resizing' : (kind === 'row' ? 'table-row-resizing' : 'table-size-resizing'));
    }
    tableTools.addEventListener('pointerdown', function (e) {
      const h = e.target && e.target.closest ? e.target.closest('.tt-col,.tt-row,.tt-br') : null;
      if (!h || !selectedTable || e.button !== 0) return;
      const kind = h.getAttribute('data-kind');
      const col = parseInt(h.getAttribute('data-col') || '-1', 10);
      const row = parseInt(h.getAttribute('data-row') || '-1', 10);
      const sel = kind === 'col' ? '.tt-col[data-col="' + col + '"]'
                : (kind === 'row' ? '.tt-row[data-row="' + row + '"]' : '.tt-br');
      startTableDrag(e, selectedTable, kind, col, row, sel);
    });
    // 直接拖单元格右边线 / 下边线（无需先点表格）：贴近边界即进入列宽 / 行高拖拽
    editor.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || !e.target || !e.target.closest) return;
      const cell = e.target.closest('td,th');
      if (!cell) return;
      const table = cell.closest('table');
      if (!table) return;
      const cr = cell.getBoundingClientRect();
      const edge = 12;
      const nearRight = Math.abs(e.clientX - cr.right) <= edge;
      const nearBottom = Math.abs(e.clientY - cr.bottom) <= edge;
      if (!nearRight && !nearBottom) return;
      const kind = nearRight ? 'col' : 'row';
      const trs = Array.from(table.querySelectorAll('tr'));
      const col = kind === 'col' ? Array.prototype.indexOf.call(cell.parentElement.children, cell) : -1;
      const row = kind === 'row' ? trs.indexOf(cell.parentElement) : -1;
      if (col < 0 && row < 0) return;
      const sel = kind === 'col' ? '.tt-col[data-col="' + col + '"]' : '.tt-row[data-row="' + row + '"]';
      startTableDrag(e, table, kind, col, row, sel);
    });
    let hoverEdgeCell = null, hoverEdgeKind = '';
    function clearEdgeHover() {
      if (hoverEdgeCell) {
        hoverEdgeCell.classList.remove('edge-col-hover', 'edge-row-hover');
        hoverEdgeCell = null; hoverEdgeKind = '';
      }
    }
    editor.addEventListener('mousemove', function (e) {
      if (tableDrag) return;
      if (!e.target || !e.target.closest) { editor.style.cursor = ''; clearEdgeHover(); return; }
      const cell = e.target.closest('td,th');
      if (!cell) { editor.style.cursor = ''; clearEdgeHover(); return; }
      const cr = cell.getBoundingClientRect();
      const nearRight = Math.abs(e.clientX - cr.right) <= 12;
      const nearBottom = Math.abs(e.clientY - cr.bottom) <= 12;
      editor.style.cursor = nearRight ? 'col-resize' : (nearBottom ? 'row-resize' : '');
      const kind = nearRight ? 'col' : (nearBottom ? 'row' : '');
      if (hoverEdgeCell !== cell || hoverEdgeKind !== kind) {
        clearEdgeHover();
        if (kind) {
          cell.classList.add(kind === 'col' ? 'edge-col-hover' : 'edge-row-hover');
          hoverEdgeCell = cell; hoverEdgeKind = kind;
        }
      }
    });
    editor.addEventListener('mouseleave', function () { editor.style.cursor = ''; clearEdgeHover(); });
    window.addEventListener('pointermove', function (e) {
      if (!tableDrag || !selectedTable || !selectedTable.isConnected) return;
      const dx = e.clientX - tableDrag.x, dy = e.clientY - tableDrag.y;
      if (!tableDrag.cols) {
        if (Math.abs(dx) <= 2 && Math.abs(dy) <= 2) return;
        ensureTableMeasured(selectedTable);
        const sz0 = tableSizeOf(selectedTable);
        tableDrag.cols = sz0.cols;
        tableDrag.rows = sz0.rows;
      }
      if (tableDrag.kind === 'col') writeTableSizes(selectedTable, computeTableColDrag(tableDrag, dx), null);
      else if (tableDrag.kind === 'row') {
        if (!tableDrag.rows || !tableDrag.rows.length) return;
        writeTableSizes(selectedTable, null, computeTableRowDrag(tableDrag, dy));
      }
      else if (tableDrag.kind === 'br') writeTableSizes(selectedTable, computeTableWidthDrag(tableDrag, dx), null);
    });
    function endDrag() {
      if (!tableDrag) return;
      if (tableDrag.handle) tableDrag.handle.classList.remove('tt-dragging');
      tableDrag = null;
      editor.style.cursor = '';
      clearEdgeHover();
      document.body.classList.remove('table-col-resizing', 'table-row-resizing', 'table-size-resizing');
      syncTableTools();
    }
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);
    tableTools.addEventListener('dblclick', function (e) {
      const h = e.target && e.target.closest ? e.target.closest('.tt-col,.tt-row,.tt-br') : null;
      if (h) { e.preventDefault(); e.stopPropagation(); resetTableSizes(selectedTable); }
    });
    const wrap = document.getElementById('editor-wrap');
    if (wrap) wrap.addEventListener('scroll', function () { if (selectedTable) syncTableTools(); }, { passive: true });
    window.addEventListener('resize', function () { if (selectedTable) syncTableTools(); });
  })();

  editor.addEventListener('keydown', function (e) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.target && e.target.tagName === 'INPUT') return;
    const ci = cellOfSelection();
    if (ci.cell) {
      if (tableKeydown(e, ci.cell, ci.table)) return;
      // 单元格里 Backspace 删空后再按一次：退出表格到下一段落
      if (e.key === 'Backspace' && selIsCollapsed()) {
        const txt = (ci.cell.textContent || '').replace(/\u200b/g, '').trim();
        if (txt === '' && !ci.cell.querySelector('img')) {
          e.preventDefault();
          const next = ci.table.nextSibling;
          if (next && next.nodeType === 1) placeCaretAtStart(next);
          else { const p = document.createElement('p'); p.innerHTML = '<br>'; editor.appendChild(p); placeCaretAtStart(p); }
          markDirty();
          return;
        }
      }
    }
  });
  function selIsCollapsed() {
    const s = window.getSelection();
    return s && s.rangeCount && s.isCollapsed;
  }

  /* ============================================================
   * 第七部分之一：文件夹与 Markdown 文件清单
   * ============================================================ */
  const folderView = document.getElementById('folder-view');
  const folderListEl = document.getElementById('folder-list');
  const folderNameEl = document.getElementById('folder-name');
  const folderCountEl = document.getElementById('folder-count');
  const folderFilterEl = document.getElementById('folder-filter');
  let folderFiles = [];
  let currentRel = '';
  let lastFolderDir = '';
  // 目录展开状态（键为相对路径，如 "sub" / "sub/deep"）：
  // 未记录的目录走默认规则——只展开当前文件所在的各级父目录，其余子目录一律折叠
  let dirOpenState = new Map();
  let folderQuery = '';

  function escapeText(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  // 路径归一化：统一分隔符、折叠重复斜杠、转小写（兼容 "C:////a////b"、"C:/a//b" 等写法）
  function normPathLower(p) { return String(p || '').replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase(); }

  // 当前打开的文件在清单中的相对路径（取最长匹配，避免 b.md 与 sub/b.md 混淆）
  function activeRelPath() {
    const cur = normPathLower(currentFile);
    if (!cur) return '';
    let hit = '';
    folderFiles.forEach(function (f) {
      const rel = normPathLower(f.rel);
      if (rel && cur.length > rel.length && cur.endsWith('/' + rel) && rel.length > hit.length) hit = rel;
    });
    return hit;
  }

  // 把扁平文件清单（带相对路径）渲染成树：同一目录下的文件归到一个文件夹节点
  function renderFolderTree() {
    folderListEl.innerHTML = '';
    if (!folderFiles.length) {
      const empty = document.createElement('div');
      empty.className = 'folder-empty';
      empty.textContent = '该文件夹下没有 Markdown 文件（.md / .markdown）';
      folderListEl.appendChild(empty);
      return;
    }
    const q = folderQuery.trim().toLowerCase();
    const rows = folderFiles.filter(function (f) { return !q || String(f.rel || '').toLowerCase().indexOf(q) !== -1; });
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'folder-empty';
      empty.textContent = '没有匹配的文件';
      folderListEl.appendChild(empty);
      highlightCurrentFile();
      return;
    }
    const root = { dirs: {}, files: [] };
    rows.forEach(function (f) {
      const parts = String(f.rel || '').split(/[\\/]/);
      const base = parts.pop();
      let cur = root;
      for (const seg of parts) {
        if (!cur.dirs[seg]) cur.dirs[seg] = { dirs: {}, files: [] };
        cur = cur.dirs[seg];
      }
      cur.files.push({ name: base, path: f.path, abs: f.path, rel: f.rel });
    });
    const activeRel = activeRelPath();
    function buildNode(node, depth, container, prefix) {
      Object.keys(node.dirs).sort(function (a, b) { return a.localeCompare(b, 'zh-CN'); }).forEach(function (d) {
        const relPath = prefix ? prefix + '/' + d : d;
        const defaultOpen = !!activeRel && activeRel.indexOf(relPath + '/') === 0;
        // 筛选时临时展开全部目录，让命中项可见
        const open = q ? true : (dirOpenState.has(relPath) ? dirOpenState.get(relPath) : defaultOpen);
        const wrap = document.createElement('div');
        wrap.className = 'folder-group';
        wrap.dataset.dir = relPath;
        const head = document.createElement('div');
        head.className = 'folder-dir';
        head.dataset.dir = relPath;
        head.style.paddingLeft = (8 + depth * 12) + 'px';
        head.setAttribute('role', 'button');
        head.setAttribute('tabindex', '0');
        head.setAttribute('aria-expanded', open ? 'true' : 'false');
        head.innerHTML = '<span class="folder-arrow">' + (open ? '▾' : '▸') + '</span><span class="folder-dir-name">' + escapeText(d) + '</span>';
        const kids = document.createElement('div');
        kids.className = 'folder-dir-kids';
        if (!open) kids.style.display = 'none';
        buildNode(node.dirs[d], depth + 1, kids, relPath);
        function toggle() {
          const nowOpen = kids.style.display === 'none';
          kids.style.display = nowOpen ? '' : 'none';
          head.querySelector('.folder-arrow').textContent = nowOpen ? '▾' : '▸';
          head.setAttribute('aria-expanded', nowOpen ? 'true' : 'false');
          dirOpenState.set(relPath, nowOpen);
        }
        head.onclick = toggle;
        head.onkeydown = function (e) {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggle(); }
        };
        wrap.appendChild(head);
        wrap.appendChild(kids);
        container.appendChild(wrap);
      });
      node.files.sort(function (a, b) { return String(a.name).localeCompare(String(b.name), 'zh-CN'); }).forEach(function (f) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'folder-file';
        item.dataset.rel = f.rel || '';
        item.title = f.abs || f.rel || '';
        item.style.paddingLeft = (8 + depth * 12) + 'px';
        item.innerHTML = '<span class="folder-file-icon"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
          '<path d="M9 1.8H4.4A1.4 1.4 0 0 0 3 3.2v9.6a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4V5.6z"/>' +
          '<path d="M9 1.8v3.8h4"/><path d="M5.4 9.2h5.2M5.4 11.4h3.4"/></svg></span>' +
          '<span class="folder-file-name">' + escapeText(f.name || f.rel) + '</span>';
        item.onclick = function () { openFolderFile(f); };
        container.appendChild(item);
      });
    }
    buildNode(root, 0, folderListEl, '');
    highlightCurrentFile();
  }

  function highlightCurrentFile() {
    const cur = normPathLower(currentFile);
    Array.from(folderListEl.querySelectorAll('.folder-file')).forEach(function (el) {
      const rel = String(el.dataset.rel || '').toLowerCase();
      el.classList.toggle('active', !!cur && !!rel && cur.endsWith('/' + rel));
    });
  }

  // 当前文件藏在折叠的子目录里时，只把它的各级父目录展开（其余目录保持折叠）
  function revealActiveFile() {
    const el = folderListEl.querySelector('.folder-file.active');
    if (!el || el.offsetParent !== null) return;
    const rel = activeRelPath();
    if (!rel) return;
    const parts = rel.split('/'); parts.pop();
    let changed = false, prefix = '';
    parts.forEach(function (seg) {
      prefix = prefix ? prefix + '/' + seg : seg;
      if (dirOpenState.get(prefix) !== true) { dirOpenState.set(prefix, true); changed = true; }
    });
    if (changed) renderFolderTree();
  }

  function openFolderFile(f) {
    if (!f || !f.path) return;
    bridge('openPath', { path: f.path });
  }

  function setFolderFiles(data) {
    folderFiles = Array.isArray(data && data.files) ? data.files : [];
    const dir = (data && data.dir) || '';
    lastFolderDir = dir;
    folderView.classList.add('has-folder');
    document.getElementById('sidebar').classList.remove('hidden');
    folderNameEl.textContent = dir ? String(dir).split(/[\\/]/).filter(Boolean).pop() || dir : '文件夹';
    folderNameEl.title = dir;
    folderCountEl.textContent = folderFiles.length + ' 个文件';
    // 重新打开文件夹 / 刷新清单时重置展开状态：子目录默认折叠
    dirOpenState = new Map();
    folderQuery = '';
    folderFilterEl.value = '';
    renderFolderTree();
    tabFolderCount.textContent = folderFiles.length ? String(folderFiles.length) : '';
    // 清单只在用户主动「打开文件夹」后填充，此时把侧栏切到「文件」页
    applySidebarTab('folder');
  }

  folderFilterEl.addEventListener('input', function () {
    folderQuery = folderFilterEl.value;
    renderFolderTree();
  });

  // 侧栏标签页切换
  const tabOutline = document.getElementById('tab-outline');
  const tabFolder = document.getElementById('tab-folder');
  const tabFolderCount = document.getElementById('tab-folder-count');
  // 统一设置侧栏当前页：标签高亮、标题、大纲 / 文件视图显隐
  function applySidebarTab(which) {
    const isFolder = which === 'folder';
    tabOutline.classList.toggle('active', !isFolder);
    tabFolder.classList.toggle('active', isFolder);
    document.getElementById('outline-list').style.display = isFolder ? 'none' : '';
    document.getElementById('sidebar-title').textContent = isFolder ? '文件清单' : '大纲';
    folderView.classList.toggle('on', isFolder);
  }
  tabOutline.onclick = function () { applySidebarTab('outline'); };
  tabFolder.onclick = function () {
    if (!folderView.classList.contains('has-folder') && !folderFiles.length) {
      folderListEl.innerHTML = '<div class="folder-empty">还没有打开文件夹，点菜单「文件 → 打开文件夹」选择一个目录</div>';
    } else if (folderFiles.length && !folderListEl.children.length) {
      renderFolderTree();
    }
    applySidebarTab('folder');
  };

  /* ============================================================
   * 第七部分之二：排版与查找
   * ============================================================ */

  // 查找
  let findMatches = [], findIdx = 0;
  function doFind() {
    const q = findInput.value;
    findMatches = []; findIdx = 0;
    if (!q) { findCount.textContent = ''; return; }
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, {
      acceptNode: function (node) {
        const p = node.parentElement;
        return p && p.closest && p.closest('.code-hl') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
      }
    });
    let n;
    while ((n = walker.nextNode())) {
      const v = n.nodeValue;
      let pos = 0, idx;
      while ((idx = v.toLowerCase().indexOf(q.toLowerCase(), pos)) !== -1) {
        findMatches.push({ node: n, start: idx, end: idx + q.length });
        pos = idx + q.length;
      }
    }
    findCount.textContent = findMatches.length ? '1/' + findMatches.length : '无结果';
    if (findMatches.length) highlightFind(0);
  }
  function highlightFind(idx) {
    // 简单做法：选中文本
    const m = findMatches[idx];
    if (!m) return;
    const range = document.createRange();
    range.setStart(m.node, m.start); range.setEnd(m.node, m.end);
    const sel = window.getSelection();
    sel.removeAllRanges(); sel.addRange(range);
    findCount.textContent = (idx + 1) + '/' + findMatches.length;
  }
  findInput.addEventListener('input', doFind);
  document.getElementById('find-next').onclick = () => {
    if (findMatches.length) { findIdx = (findIdx + 1) % findMatches.length; highlightFind(findIdx); }
  };
  document.getElementById('find-prev').onclick = () => {
    if (findMatches.length) { findIdx = (findIdx - 1 + findMatches.length) % findMatches.length; highlightFind(findIdx); }
  };
  document.getElementById('find-close').onclick = () => { findbar.classList.remove('on'); };

  /* ============================================================
   * 第八部分：导出独立 HTML
   * ============================================================ */
  function buildStandaloneHtml() {
    const css = Array.from(document.querySelectorAll('style')).map(s => s.textContent).join('\n');
    // 导出件不带编辑器浮层与选中态（图片的显示宽度在 img 的内联 style 里，随节点一起导出）
    const bodyClone = document.body.cloneNode(true);
    bodyClone.querySelectorAll('script').forEach(function (n) { n.remove(); });
    bodyClone.querySelectorAll('#img-tools,#table-tools').forEach(function (n) { n.remove(); });
    bodyClone.querySelectorAll('.img-selected,.attach-selected,.table-selected').forEach(function (n) {
      n.classList.remove('img-selected'); n.classList.remove('attach-selected'); n.classList.remove('table-selected');
    });
    // 导出件固定用浅色「雪昼」主题排版（与编辑器当前明暗无关），只留居中的纸面正文
    return '<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><title>' +
      escapeHtml(currentFile || 'KMark 文档') + '</title><style>' + css +
      '\nbody{overflow:auto;display:block;height:auto;min-height:100vh}' +
      '#toolbar,#sidebar,#sidebar-resizer,#findbar,#toast,#table-dialog,#table-menu,#info-dialog,#img-tools,#table-tools{display:none!important}' +
      '#editor img.img-selected{outline:none!important}' +
      '#main{display:block;min-height:100vh;background-attachment:fixed}' +
      '#editor-wrap{overflow:visible;padding:28px 20px 56px}' +
      '#editor{min-height:0;max-width:1100px;margin:0 auto;padding:44px 52px}</style></head><body>' +
      bodyClone.innerHTML + '</body></html>';
  }

  /* ============================================================
   * 全局快捷键（Rust 侧也可拦截，这里补充）
   * ============================================================ */
  document.addEventListener('keydown', function (e) {
    const ctrl = e.ctrlKey || e.metaKey;
    if (!ctrl) {
      if (e.key === 'Escape') {
        if (selectedImg) { deselectImage(); return; }
        if (selectedAttach) { deselectAttach(); return; }
        if (typeof deselectTable === 'function' && selectedTable) { deselectTable(); return; }
        const idlg = document.getElementById('info-dialog');
        if (idlg && idlg.classList.contains('on')) { idlg.classList.remove('on'); editor.focus(); return; }
        findbar.classList.remove('on');
      }
      if (selectedImg && selectedImg.isConnected && (e.key === 'Delete' || e.key === 'Backspace')) {
        const t = e.target;
        if (!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'))) { e.preventDefault(); removeSelectedImage(); return; }
      }
      if (selectedAttach && selectedAttach.isConnected && (e.key === 'Delete' || e.key === 'Backspace')) {
        const t = e.target;
        if (!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'))) { e.preventDefault(); removeSelectedAttach(); return; }
      }
      return;
    }
    const k = e.key.toLowerCase();
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA');
    // 输入框内只保留撤销/重做交给原生
    if (typing) return;
    // 选中附件卡片时：Ctrl+C 复制附件文件（连同 Markdown），Ctrl+X 剪切
    if ((k === 'c' || k === 'x') && !e.shiftKey && !e.altKey && selectedAttachCollapsed()) {
      e.preventDefault();
      copySelectedAttach(k === 'x' ? 'cut' : 'copy');
      return;
    }
    if (k === 'a' && !e.shiftKey && !e.altKey) {
      const menuOpen = document.getElementById('table-menu');
      if (menuOpen && menuOpen.classList.contains('on')) return;
      e.preventDefault();
      selectAllDoc();
      refreshMenus();
      return;
    }
    if (k === 'z' && !e.shiftKey) { e.preventDefault(); undoOnce(); return; }
    if ((k === 'y' && !e.shiftKey) || (k === 'z' && e.shiftKey)) { e.preventDefault(); redoOnce(); return; }
    if (k === 's' && e.shiftKey) { e.preventDefault(); cmdSaveAs(); return; }
    if (k === 's') { e.preventDefault(); cmdSave(); return; }
    if (k === 'o' && !e.shiftKey) { e.preventDefault(); cmdOpen(); return; }
    if (k === 'n' && !e.shiftKey) { e.preventDefault(); cmdNew(); return; }
    if (k === 'f' && !e.shiftKey) { e.preventDefault(); openFindBar(); return; }
    if (k === 'i' && e.shiftKey) { e.preventDefault(); insertImageCmd(); return; }
    if (k === 'a' && e.shiftKey) { e.preventDefault(); insertAttachmentCmd(); return; }
  });

  /* ============================================================
   * 第九部分：菜单命令、撤销重做与信息对话框
   * ============================================================ */
  const MENUBAR = document.getElementById('menubar');
  const infoDialog = document.getElementById('info-dialog');

  // 命令：全部菜单与快捷键都走这里，保持单一入口
  function cmdNew() {
    if (dirty) bridge('confirmNew');
    else { setMarkdown('', ''); }
  }
  function cmdOpen() { bridge('open'); }
  function cmdOpenFolder() { bridge('openFolder'); }
  function cmdSave() { bridge('save', { markdown: getMarkdown(), file: currentFile }); }
  function cmdSaveAs() { bridge('saveAs', { markdown: getMarkdown(), file: currentFile }); }
  function cmdExportHtml() { bridge('export', { html: buildStandaloneHtml(), markdown: getMarkdown() }); }
  function cmdExportPdf() { bridge('exportPdf', { markdown: getMarkdown(), file: currentFile }); }
  function cmdQuit() { bridge('quit'); }

  function setSidebarVisible(show) {
    if (show === undefined) sidebar.classList.toggle('hidden');
    else sidebar.classList.toggle('hidden', !show);
    refreshMenus();
  }

  /* ============================================================
   * 侧栏宽度：拖动文件清单/大纲与编辑区之间的分隔条，改变两边比例
   * 宽度落在 #main 的 --sidebar-w 上；松手后交给宿主写进 settings.json
   * ============================================================ */
  const SIDEBAR_W_DEFAULT = 220, SIDEBAR_W_MIN = 140, SIDEBAR_W_EDITOR_MIN = 360;
  let sidebarWidth = SIDEBAR_W_DEFAULT;
  function sidebarWidthMax() {
    return Math.max(SIDEBAR_W_MIN, Math.min(window.innerWidth * 0.5, window.innerWidth - SIDEBAR_W_EDITOR_MIN));
  }
  function applySidebarWidth(w) {
    const n = Number(w);
    const v = Math.round(Math.max(SIDEBAR_W_MIN, Math.min(sidebarWidthMax(), isFinite(n) ? n : SIDEBAR_W_DEFAULT)));
    sidebarWidth = v;
    document.getElementById('main').style.setProperty('--sidebar-w', v + 'px');
    const rz = document.getElementById('sidebar-resizer');
    if (rz) rz.setAttribute('aria-valuenow', String(v));
    if (typeof syncImageTools === 'function' && selectedImg) syncImageTools();
    return v;
  }
  (function initSidebarResizer() {
    const rz = document.getElementById('sidebar-resizer');
    if (!rz) return;
    rz.tabIndex = 0;
    rz.setAttribute('aria-valuemin', String(SIDEBAR_W_MIN));
    rz.setAttribute('aria-valuemax', String(SIDEBAR_W_DEFAULT));
    rz.setAttribute('aria-valuenow', String(SIDEBAR_W_DEFAULT));
    let drag = null;
    function persist() { bridge('savePref', { sidebarWidth: sidebarWidth }); }
    rz.addEventListener('pointerdown', function (e) {
      if (e.button !== 0 || sidebar.classList.contains('hidden')) return;
      e.preventDefault();
      try { rz.setPointerCapture(e.pointerId); } catch (_) {}
      drag = { x: e.clientX, w: sidebar.getBoundingClientRect().width };
      document.body.classList.add('col-resizing');
    });
    rz.addEventListener('pointermove', function (e) {
      if (!drag) return;
      applySidebarWidth(drag.w + (e.clientX - drag.x));
    });
    function endDrag(e) {
      if (!drag) return;
      drag = null;
      document.body.classList.remove('col-resizing');
      try { rz.releasePointerCapture(e.pointerId); } catch (_) {}
      persist();
    }
    rz.addEventListener('pointerup', endDrag);
    rz.addEventListener('pointercancel', endDrag);
    // 双击恢复默认宽度
    rz.addEventListener('dblclick', function () { applySidebarWidth(SIDEBAR_W_DEFAULT); persist(); });
    // 键盘：← → 微调 16px，按住 Shift 每次 48px；Home 恢复默认
    rz.addEventListener('keydown', function (e) {
      if (sidebar.classList.contains('hidden')) return;
      let next = null;
      if (e.key === 'ArrowLeft') next = sidebarWidth - (e.shiftKey ? 48 : 16);
      else if (e.key === 'ArrowRight') next = sidebarWidth + (e.shiftKey ? 48 : 16);
      else if (e.key === 'Home') next = SIDEBAR_W_DEFAULT;
      if (next === null) return;
      e.preventDefault();
      applySidebarWidth(next);
      persist();
    });
    // 窗口变窄时把侧栏收进上限，避免编辑区被挤没
    window.addEventListener('resize', function () { applySidebarWidth(sidebarWidth); });
    // 宿主下发上次保存的宽度（ready 之后）
    window.__applySidebarPref = function (w) { applySidebarWidth(w); };
    window.__getSidebarWidth = function () { return sidebarWidth; };
  })();
  function openSidebarTab(which) {
    sidebar.classList.remove('hidden');
    if (which === 'folder') tabFolder.onclick(); else tabOutline.onclick();
    refreshMenus();
  }
  function openFindBar() { findbar.classList.add('on'); findInput.focus(); refreshMenus(); }
  function toggleFindBar() {
    if (findbar.classList.contains('on')) findbar.classList.remove('on');
    else { findbar.classList.add('on'); findInput.focus(); }
    refreshMenus();
  }
  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  }
  function setTheme(name) {
    const t = name === 'light' ? 'light' : 'dark';
    // 走宿主同一入口，Rust 侧状态（标题/菜单勾选/下次导出）保持同步
    if (t !== currentTheme()) bridge('toggleTheme');
    refreshMenus();
  }

  function selectAllDoc() {
    const sel = window.getSelection();
    const r = document.createRange();
    r.selectNodeContents(editor);
    sel.removeAllRanges(); sel.addRange(r);
    editor.focus();
  }
  function clearWholeDocument() {
    deselectImage();
    editor.innerHTML = '<p><br></p>';
    placeCaretAtStart(editor.firstChild);
    updateEmptyState();
    buildOutline();
    markDirty();
  }
  // 用 DOM 操作同步选区状态，不依赖浏览器原生编辑命令的选区归属
  function rangeOfSelection() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    return sel.getRangeAt(0);
  }
  function currentTopBlock() {
    const range = rangeOfSelection();
    if (!range) return null;
    let node = range.startContainer;
    let el = node.nodeType === Node.TEXT_NODE ? node.parentElement : node;
    if (!el) return null;
    while (el && el.parentElement !== editor && el !== editor) el = el.parentElement;
    return el && el !== editor && el.parentElement === editor ? el : null;
  }
  function blockKind() {
    const top = currentTopBlock();
    if (!top) return '';
    const tag = top.tagName.toLowerCase();
    if (/^h[1-6]$/.test(tag)) return tag;
    if (tag === 'p') return 'p';
    if (tag === 'blockquote') return 'quote';
    if (tag === 'ul') return top.querySelector('input[type=checkbox]') ? 'task' : 'ul';
    if (tag === 'ol') return 'ol';
    return '';
  }
  function setHeading(level) {
    const top = currentTopBlock();
    if (!top) return;
    const tag = top.tagName.toLowerCase();
    const target = level === 0 ? 'p' : ('h' + level);
    if (/^(p|h[1-6])$/.test(tag)) {
      if (tag === target) return;
      convertBlock(top, target);
      buildOutline(); markDirty();
      return;
    }
    if (tag === 'blockquote') {
      const src = top.querySelector('p') || top;
      const el = document.createElement(target);
      el.innerHTML = src.innerHTML || '<br>';
      editor.replaceChild(el, top);
      placeCaretAtEnd(el);
      buildOutline(); markDirty();
    }
  }
  function setListKind(kind) {
    const top = currentTopBlock();
    if (!top) return;
    const tag = top.tagName.toLowerCase();
    if (tag === 'blockquote' || tag === 'p' || /^h[1-6]$/.test(tag)) {
      const list = document.createElement(kind === 'ol' ? 'ol' : 'ul');
      const li = document.createElement('li');
      if (kind === 'task') {
        li.className = 'task';
        const cb = document.createElement('input'); cb.type = 'checkbox';
        li.appendChild(cb);
        li.appendChild(document.createTextNode('\u200b'));
      }
      const src = tag === 'blockquote' ? (top.querySelector('p') || top) : top;
      Array.from(src.childNodes).forEach(function (c) { li.appendChild(c); });
      if (!li.querySelector('br') && li.textContent.replace(/\u200b/g, '') === '') li.innerHTML = '<br>';
      list.appendChild(li);
      editor.replaceChild(list, top);
      placeCaretAtStart(li);
      buildOutline(); markDirty();
      return;
    }
    if (tag !== 'ul' && tag !== 'ol') return;
    const items = Array.from(top.children).filter(function (c) { return c.tagName === 'LI'; });
    if (!items.length) return;
    const allTask = items.every(function (li) { return !!li.querySelector('input[type=checkbox]'); });
    if (tag === 'ul' && kind === 'task' && allTask) return;
    if (tag === 'ul' && kind === 'ul' && !allTask) return;
    if (tag === 'ol' && kind === 'ol') return;
    const newList = document.createElement(kind === 'ol' ? 'ol' : 'ul');
    items.forEach(function (li) {
      const nli = document.createElement('li');
      const cb = li.querySelector('input[type=checkbox]');
      const checked = !!(cb && cb.checked);
      if (cb) cb.remove();
      let inner = li.innerHTML;
      // 去掉任务项复选框后残留的零宽占位
      inner = inner.replace(/^(\u200b)+/, '');
      if (!inner || inner === '<br>' || inner === '\u200b') inner = '';
      if (kind === 'task') {
        nli.className = 'task';
        const c2 = document.createElement('input'); c2.type = 'checkbox'; c2.checked = checked;
        nli.appendChild(c2);
        nli.appendChild(document.createTextNode('\u200b'));
        if (inner) nli.insertAdjacentHTML('beforeend', inner);
      } else {
        nli.innerHTML = inner || '<br>';
      }
      newList.appendChild(nli);
    });
    editor.replaceChild(newList, top);
    placeCaretAtEnd(newList.children[0]);
    buildOutline(); markDirty();
  }
  function toggleQuoteBlock() {
    const top = currentTopBlock();
    if (!top) return;
    const tag = top.tagName.toLowerCase();
    if (tag === 'p' || /^h[1-6]$/.test(tag)) {
      const bq = document.createElement('blockquote');
      const p = document.createElement('p');
      p.innerHTML = top.innerHTML || '<br>';
      bq.appendChild(p);
      editor.replaceChild(bq, top);
      placeCaretAtEnd(p);
      buildOutline(); markDirty();
      return;
    }
    if (tag === 'blockquote') {
      const kids = Array.from(top.children);
      const frag = document.createDocumentFragment();
      kids.forEach(function (el) {
        if (el.tagName === 'P') frag.appendChild(el);
        else {
          const np = document.createElement('p');
          np.innerHTML = el.innerHTML || '<br>';
          frag.appendChild(np);
        }
      });
      if (!frag.firstChild) { const p = document.createElement('p'); p.innerHTML = '<br>'; frag.appendChild(p); }
      const first = frag.firstChild;
      editor.replaceChild(frag, top);
      placeCaretAtEnd(first);
      buildOutline(); markDirty();
    }
  }
  function insertCodeBlockCmd() {
    const top = currentTopBlock();
    const wrap = makeCodeBlockDom('');
    if (top && top.parentElement === editor) editor.insertBefore(wrap, top.nextSibling);
    else editor.appendChild(wrap);
    if (!wrap.nextSibling) {
      const tail = document.createElement('p'); tail.innerHTML = '<br>';
      editor.appendChild(tail);
    }
    placeCaretAtStart(codeInputOf(wrap));
    updateEmptyState(); buildOutline(); markDirty();
  }
  function insertHorizontalRuleCmd() {
    const top = currentTopBlock();
    const hr = document.createElement('hr');
    const placeholderOnly = top && top.parentElement === editor && top.tagName === 'P' &&
      editor.children.length === 1 && !contentHasAnything(top);
    if (placeholderOnly) editor.replaceChild(hr, top);
    else if (top && top.parentElement === editor) editor.insertBefore(hr, top.nextSibling);
    else editor.appendChild(hr);
    const p = document.createElement('p'); p.innerHTML = '<br>';
    editor.insertBefore(p, hr.nextSibling);
    placeCaretAtStart(p);
    updateEmptyState(); markDirty();
  }
  function selectionInTag(tag) {
    const range = rangeOfSelection();
    if (!range) return false;
    let el = range.startContainer;
    el = el.nodeType === Node.TEXT_NODE ? el.parentElement : el;
    if (!el || !el.closest) return false;
    const aliases = { strong: 'strong,b', em: 'em,i', del: 'del,s', code: 'code' };
    const hit = el.closest(aliases[tag] || tag);
    if (!hit) return false;
    return !hit.closest('.code-block');
  }
  function applyInline(tag) {
    // 保存当前选区（菜单 mousedown 已阻止默认，选区仍在编辑器里）
    const ci = cellOfSelection();
    if (ci.cell) { toast('表格单元格内暂不支持行内格式'); return; }
    editor.focus();
    toggleInlineFormat(tag);
    refreshMenus();
  }

  // 剪贴板：剪切/复制/删除直接操作 Range，粘贴统一交给页面已有粘贴逻辑（纯文本）
  // 选中的是附件卡片时，复制/剪切改为把附件文件本身写入系统剪贴板
  // 卡片处于选中态即代表用户点的是附件（点正文会取消选中），复制/剪切都作用于附件本身
  function selectedAttachCollapsed() {
    return !!(selectedAttach && selectedAttach.isConnected);
  }
  function cmdCut() {
    if (selectedAttachCollapsed()) { copySelectedAttach('cut'); return; }
    const range = rangeOfSelection();
    if (!range || range.collapsed) return;
    cmdCopy();
    cmdDeleteSelection();
  }
  function cmdCopy() {
    if (selectedAttachCollapsed()) { copySelectedAttach('copy'); return; }
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    try {
      const ok = document.execCommand('copy');
      if (ok) toast('已复制');
    } catch (_) {}
  }
  function cmdDeleteSelection() {
    editor.focus();
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    if (selectionCoversWholeDoc()) { clearWholeDocument(); return; }
    const range = sel.getRangeAt(0);
    const startNode = range.startContainer, startOffset = range.startOffset;
    range.deleteContents();
    sel.removeAllRanges();
    const r2 = document.createRange();
    r2.setStart(startNode, startOffset); r2.collapse(true);
    sel.addRange(r2);
    wrapBareTextNodes();
    ensureEmptyParagraph();
    updateEmptyState();
    buildOutline();
    markDirty();
  }
  function cmdPaste() {
    editor.focus();
    bridge('pasteText', { file: currentFile || '' });
  }
  // 菜单「粘贴」的回传：宿主已把剪贴板里的文件挂载（pickedImage / pickedAttachment），没文件时才回传文本
  function insertPastedText(text) {
    if (typeof text !== 'string' || text === '') return;
    if (preOfSelection() || cellOfSelection().cell) { insertPlainPastedText(text); return; }
    const att = parseAttachMd(text);
    if (att) { bridge('pasteAttachment', { md: att.md, src: att.src, file: currentFile || '' }); return; }
    insertSmartPastedContent(text, '');
  }
  function syncDocStatus() {
    const el = document.getElementById('doc-name');
    if (!el) return;
    const name = currentFile ? String(currentFile).split(/[\\/]/).filter(Boolean).pop() : '';
    el.textContent = name || '未命名';
    el.title = currentFile || '未命名';
  }

  /* ---------- 信息对话框（快捷键一览 / 关于） ---------- */
  const SHORTCUT_ROWS = [
    ['Ctrl + N', '新建文档'],
    ['Ctrl + O', '打开文档'],
    ['Ctrl + S', '保存'],
    ['Ctrl + Shift + S', '另存为'],
    ['Ctrl + Z', '撤销'],
    ['Ctrl + Y', '重做'],
    ['Ctrl + A', '全选整篇文档'],
    ['Ctrl + F', '查找'],
    ['Ctrl + Shift + I', '插入图片'],
    ['Ctrl + Shift + A', '挂载附件'],
    ['Ctrl + B', '加粗 / 取消加粗'],
    ['Ctrl + I', '斜体 / 取消斜体'],
    ['Tab', '表格跳格；代码区内缩进 4 空格'],
    ['Esc', '关闭菜单 / 代码块内跳到下方新段落'],
    ['```', '行首输入转为代码块'],
    ['# 6 -  >  1.', '行首输入转标题 / 列表 / 引用 / 有序列表']
  ];
  function showInfoDialog(title, html) {
    document.getElementById('info-title').textContent = title;
    document.getElementById('info-body').innerHTML = html;
    infoDialog.classList.add('on');
  }
  function closeInfoDialog() { infoDialog.classList.remove('on'); }
  function showShortcuts() {
    document.getElementById('info-title').textContent = '快捷键一览';
    const body = document.getElementById('info-body');
    body.innerHTML = '';
    SHORTCUT_ROWS.forEach(function (r) {
      const row = document.createElement('div');
      row.className = 'sc-row';
      const a = document.createElement('span');
      a.textContent = r[1];
      const b = document.createElement('span');
      b.className = 'sc-key';
      b.textContent = r[0];
      row.appendChild(a); row.appendChild(b);
      body.appendChild(row);
    });
    infoDialog.classList.add('on');
  }
  const LOGO_SVG = '<svg viewBox="0 0 64 64" focusable="false"><defs><linearGradient id="km-lg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8ccbff"/><stop offset=".5" stop-color="#569af5"/><stop offset="1" stop-color="#2a5fc4"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="14" fill="url(#km-lg)"/><g fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round"><path d="M22 20v24"/><path d="M24 33l19-12"/><path d="M27 32l18 13"/></g></svg>';
  function showAbout() {
    showInfoDialog('关于 KMark',
      '<div class="about-head"><span class="about-logo" aria-hidden="true">' + LOGO_SVG + '</span>' +
      '<div><div class="about-name">KMark ' + escapeText(appVersion) + '</div>' +
      '<div class="about-sub">所见即所得 Markdown 编辑器</div></div></div>' +
      '<div class="about-p">用 Rust + WebView2 打造的所见即所得 Markdown 编辑器：点哪改哪，看到的就是排版后的效果。</div>' +
      '<div class="about-meta">内核：Rust 1.99 · tao 0.31 · wry 0.46（WebView2）<br>' +
      '功能：实时语法转换 · 代码块语法高亮 · GFM 表格（可拖拽调整大小）· 图片加载 / 插入 / 拖动缩放 · 附件挂载 · 文件夹清单 · 导出 HTML / PDF<br>' +
      '在线更新：帮助 → 检查更新（下载并校验安装包后自动安装）<br>' +
      '数据目录：%APPDATA%\\KMark<br>' +
      '代码签名：自签名证书 CN=KMark（SHA256）</div>');
  }
  document.getElementById('info-close').onclick = closeInfoDialog;
  infoDialog.addEventListener('mousedown', function (e) { if (e.target === infoDialog) closeInfoDialog(); });

  /* ---------- 在线更新：检查 / 下载进度 / 启动安装程序 ---------- */
  const updatePill = document.getElementById('update-pill');
  const updatePillVer = document.getElementById('update-pill-ver');
  let updateInfo = null;
  let updateState = 'idle';
  let updateManual = false;
  let updateErrorMsg = '';
  let updateProgressInfo = { received: 0, total: 0 };

  function formatBytes(n) {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(2) + ' MB';
  }
  function formatDate(s) {
    if (!s) return '';
    const d = new Date(s);
    if (isNaN(d.getTime())) return '';
    const p = function (x) { return (x < 10 ? '0' : '') + x; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  function setUpdatePill(info) {
    if (!info || !info.hasUpdate) { updatePill.hidden = true; return; }
    updatePillVer.textContent = 'v' + info.version;
    updatePill.hidden = false;
  }
  updatePill.addEventListener('click', function () {
    if (!updateInfo || !updateInfo.hasUpdate) return;
    updateManual = true;
    updateState = 'available';
    renderUpdateDialog();
  });
  function cmdCheckUpdate() {
    updateManual = true;
    updateErrorMsg = '';
    updateState = 'checking';
    renderUpdateDialog();
    bridge('checkUpdate', {});
  }
  function handleUpdateResult(data) {
    if (data.error) {
      if (data.silent) return; // 启动时的静默检查失败不打扰用户
      updateErrorMsg = data.error;
      updateState = 'error';
      renderUpdateDialog();
      return;
    }
    updateInfo = data;
    setUpdatePill(data);
    if (!updateManual) return; // 静默检查：有新版本只亮出顶栏提示条
    updateState = data.hasUpdate ? 'available' : 'latest';
    renderUpdateDialog();
  }
  function startUpdateDownload() {
    if (!updateInfo || !updateInfo.asset || !updateInfo.asset.url) return;
    updateProgressInfo = { received: 0, total: Number(updateInfo.asset.size) || 0 };
    updateState = 'downloading';
    renderUpdateDialog();
    bridge('startUpdate', {
      url: updateInfo.asset.url,
      name: updateInfo.asset.name || 'KMark-Update-Setup.exe',
      size: Number(updateInfo.asset.size) || 0,
      digest: updateInfo.asset.digest || ''
    });
  }
  function paintUpdateProgress() {
    const rec = Number(updateProgressInfo.received) || 0;
    const total = Number(updateProgressInfo.total) || 0;
    const pct = total > 0 ? Math.max(0, Math.min(100, Math.round(rec / total * 100))) : 0;
    const fill = document.getElementById('up-bar-fill');
    const bar = document.getElementById('up-bar');
    const txt = document.getElementById('up-progress-text');
    if (bar) bar.classList.toggle('indet', !(total > 0));
    if (fill) fill.style.width = pct + '%';
    if (txt) txt.textContent = total > 0
      ? '正在下载安装包… ' + pct + '%（' + formatBytes(rec) + ' / ' + formatBytes(total) + '）'
      : '正在下载安装包… ' + formatBytes(rec);
  }
  function handleUpdateProgress(data) {
    if (updateState !== 'downloading') return;
    updateProgressInfo = {
      received: Number(data.received) || 0,
      total: Number(data.total) || updateProgressInfo.total || 0
    };
    paintUpdateProgress();
  }
  function handleUpdateError(msg) {
    updateState = 'error';
    updateErrorMsg = msg || '更新失败，请稍后重试';
    renderUpdateDialog();
  }
  function updateHead(icon, iconCls, title, sub) {
    return '<div class="up-head"><span class="up-badge ' + (iconCls || '') + '">' + icon + '</span>' +
      '<div><div class="up-title">' + escapeText(title) + '</div>' +
      (sub ? '<div class="up-sub">' + escapeText(sub) + '</div>' : '') + '</div></div>';
  }
  function renderUpdateDialog() {
    const closeBtn = document.getElementById('info-close');
    const cur = (updateInfo && updateInfo.current) ? updateInfo.current : appVersion;
    let html = '';
    if (closeBtn) closeBtn.style.visibility = '';
    if (updateState === 'checking') {
      html = updateHead('⟳', 'spin', '正在检查更新…', '当前版本 v' + cur) +
        '<div class="up-p">正在连接更新服务器，请稍候。</div>';
    } else if (updateState === 'latest') {
      html = updateHead('✓', '', '当前已是最新版本', 'KMark v' + cur) +
        '<div class="up-p">你正在使用的已经是最新正式版，无需更新。</div>' +
        '<div class="up-actions"><button class="up-btn primary" id="up-close" type="button">好的</button></div>';
    } else if (updateState === 'available' && updateInfo) {
      const a = updateInfo.asset;
      html = updateHead('↑', '', '发现新版本 v' + updateInfo.version,
          '当前版本 v' + cur + (updateInfo.publishedAt ? ' · 发布于 ' + formatDate(updateInfo.publishedAt) : '')) +
        (updateInfo.notes ? '<div class="up-notes">' + escapeText(updateInfo.notes) + '</div>' : '') +
        (a ? '<div class="up-asset"><b>' + escapeText(a.name) + '</b><span>' + formatBytes(a.size) + '</span></div>'
           : '<div class="up-p">该版本暂未提供 Windows 安装包，请前往发布页面查看。</div>') +
        '<div class="up-actions">' +
          '<button class="up-btn" id="up-later" type="button">稍后</button>' +
          (a ? '<button class="up-btn primary" id="up-now" type="button">立即更新</button>' : '') +
          ((!a && updateInfo.url) ? '<button class="up-btn primary" id="up-page" type="button">打开发布页面</button>' : '') +
        '</div>';
    } else if (updateState === 'downloading') {
      if (closeBtn) closeBtn.style.visibility = 'hidden';
      const total = Number(updateProgressInfo.total) || 0;
      html = updateHead('↓', '', '正在下载更新…', 'KMark v' + (updateInfo ? updateInfo.version : '')) +
        '<div class="up-bar' + (total > 0 ? '' : ' indet') + '" id="up-bar"><div class="up-bar-fill" id="up-bar-fill"></div></div>' +
        '<div class="up-p" id="up-progress-text">正在下载安装包…</div>' +
        '<div class="up-p">下载完成后会自动校验安装包并启动安装程序；KMark 会短暂关闭，安装完成后自动重新启动。</div>';
    } else if (updateState === 'launching') {
      if (closeBtn) closeBtn.style.visibility = 'hidden';
      html = updateHead('✓', '', '安装包已就绪', '即将开始安装 KMark v' + (updateInfo ? updateInfo.version : '')) +
        '<div class="up-p">正在启动安装程序。若 Windows 弹出管理员权限提示，请选择「是」。</div>' +
        '<div class="up-p">安装完成后 KMark 会自动重新启动。</div>';
    } else if (updateState === 'error') {
      html = updateHead('!', '', '更新未完成', 'KMark v' + cur) +
        '<div class="up-p">' + escapeText(updateErrorMsg || '更新失败，请稍后重试。') + '</div>' +
        '<div class="up-actions">' +
          '<button class="up-btn" id="up-close" type="button">关闭</button>' +
          '<button class="up-btn primary" id="up-retry" type="button">重新检查</button>' +
        '</div>';
    }
    showInfoDialog('软件更新', html);
    const bind = function (id, fn) {
      const el = document.getElementById(id);
      if (el) el.onclick = fn;
    };
    bind('up-close', closeInfoDialog);
    bind('up-later', closeInfoDialog);
    bind('up-now', startUpdateDownload);
    bind('up-retry', cmdCheckUpdate);
    bind('up-page', function () {
      if (updateInfo && updateInfo.url) bridge('openUrl', { url: updateInfo.url });
      closeInfoDialog();
    });
    if (updateState === 'downloading') paintUpdateProgress();
  }

  /* ---------- 撤销 / 重做：自建快照栈（原生 execCommand undo 会留下空壳格式元素） ---------- */
  const undoStack = [];
  let undoIdx = -1;
  let pendingSnap = null;
  let restoring = false;

  function textNodesOfEditor() {
    const list = [];
    (function walk(node) {
      for (const c of node.childNodes) {
        if (c.nodeType === Node.TEXT_NODE) list.push(c);
        else if (c.nodeType === Node.ELEMENT_NODE && !c.classList.contains('code-hl') && c.tagName !== 'BR' && c.tagName !== 'IMG') walk(c);
      }
    })(editor);
    return list;
  }
  function offsetOfPoint(container, offset) {
    const nodes = textNodesOfEditor();
    let total = 0;
    for (const t of nodes) {
      if (t === container) return total + Math.min(offset, t.nodeValue.length);
      total += t.nodeValue.length;
    }
    return total;
  }
  function pointAtOffset(target) {
    const nodes = textNodesOfEditor();
    let total = 0;
    for (const t of nodes) {
      const len = t.nodeValue.length;
      if (target <= total + len) return { node: t, offset: Math.max(0, Math.min(len, target - total)) };
      total += len;
    }
    if (!nodes.length) return null;
    const last = nodes[nodes.length - 1];
    return { node: last, offset: last.nodeValue.length };
  }
  function editSnapshot() {
    const snap = { html: editor.innerHTML, file: currentFile, start: null, end: null };
    const range = rangeOfSelection();
    if (range) {
      try {
        const a = offsetOfPoint(range.startContainer, range.startOffset);
        const b = offsetOfPoint(range.endContainer, range.endOffset);
        snap.start = Math.min(a, b); snap.end = Math.max(a, b);
      } catch (_) {}
    }
    return snap;
  }
  function pushSnapshot() {
    if (restoring) return;
    if (pendingSnap) { clearTimeout(pendingSnap); pendingSnap = null; }
    const cur = editSnapshot();
    if (undoIdx >= 0 && undoStack[undoIdx].html === cur.html) return;
    undoStack.splice(undoIdx + 1);
    undoStack.push(cur);
    if (undoStack.length > 120) undoStack.shift();
    undoIdx = undoStack.length - 1;
    refreshMenus();
  }
  function resetUndo() {
    if (pendingSnap) { clearTimeout(pendingSnap); pendingSnap = null; }
    undoStack.length = 0;
    undoStack.push(editSnapshot());
    undoIdx = 0;
    refreshMenus();
  }
  function scheduleSnapshot() {
    if (restoring) return;
    if (pendingSnap) clearTimeout(pendingSnap);
    pendingSnap = setTimeout(function () { pendingSnap = null; pushSnapshot(); }, 450);
  }
  function canUndo() { return undoIdx > 0; }
  function canRedo() { return undoIdx >= 0 && undoIdx < undoStack.length - 1; }
  function restoreSnapshot(snap) {
    restoring = true;
    if (pendingSnap) { clearTimeout(pendingSnap); pendingSnap = null; }
    deselectImage();
    editor.innerHTML = snap.html;
    applyImgWidths(editor);
    currentFile = snap.file || currentFile;
    ensureEmptyParagraph();
    updateEmptyState();
    buildOutline();
    syncDocStatus();
    editor.focus();
    if (snap.start !== null && snap.start !== undefined) {
      try {
        const p1 = pointAtOffset(snap.start);
        const p2 = pointAtOffset(snap.end !== null && snap.end !== undefined ? snap.end : snap.start);
        if (p1 && p2) {
          const r = document.createRange();
          r.setStart(p1.node, p1.offset);
          r.setEnd(p2.node, p2.offset);
          const sel = window.getSelection();
          sel.removeAllRanges(); sel.addRange(r);
        }
      } catch (_) {}
    }
    markDirty();
    restoring = false;
    refreshMenus();
  }
  function undoOnce() {
    if (pendingSnap) { clearTimeout(pendingSnap); pendingSnap = null; pushSnapshot(); }
    if (undoIdx <= 0) { toast('没有可撤销的操作'); return; }
    undoIdx -= 1;
    restoreSnapshot(undoStack[undoIdx]);
    toast('已撤销');
  }
  function redoOnce() {
    if (undoIdx >= undoStack.length - 1) { toast('没有可重做的操作'); return; }
    undoIdx += 1;
    restoreSnapshot(undoStack[undoIdx]);
    toast('已重做');
  }

  /* ---------- 菜单栏 ---------- */
  const MENUS = [
    { id: 'file', label: '文件', items: [
      { id: 'btn-new', label: '新建', key: 'Ctrl+N', run: cmdNew },
      { id: 'btn-open', label: '打开…', key: 'Ctrl+O', run: cmdOpen },
      { id: 'btn-folder', label: '打开文件夹…', run: cmdOpenFolder },
      { sep: true },
      { id: 'btn-save', label: '保存', key: 'Ctrl+S', run: cmdSave },
      { id: 'btn-saveas', label: '另存为…', key: 'Ctrl+Shift+S', run: cmdSaveAs },
      { sep: true },
      { label: '导出', sub: [
        { id: 'btn-export', label: '导出为 HTML…', run: cmdExportHtml },
        { id: 'btn-pdf', label: '导出为 PDF…', run: cmdExportPdf }
      ] },
      { sep: true },
      { label: '退出', run: cmdQuit }
    ] },
    { id: 'edit', label: '编辑', items: [
      { label: '撤销', key: 'Ctrl+Z', enabled: canUndo, run: undoOnce },
      { label: '重做', key: 'Ctrl+Y', enabled: canRedo, run: redoOnce },
      { sep: true },
      { label: '剪切', key: 'Ctrl+X', run: cmdCut },
      { label: '复制', key: 'Ctrl+C', run: cmdCopy },
      { label: '粘贴', key: 'Ctrl+V', run: cmdPaste },
      { label: '删除', key: 'Delete', run: cmdDeleteSelection },
      { sep: true },
      { label: '全选', key: 'Ctrl+A', run: selectAllDoc },
      { sep: true },
      { id: 'btn-find', label: '查找…', key: 'Ctrl+F', run: openFindBar }
    ] },
    { id: 'format', label: '格式', items: [
      { label: '加粗', key: 'Ctrl+B', check: function () { return selectionInTag('strong'); }, run: function () { applyInline('strong'); } },
      { label: '斜体', key: 'Ctrl+I', check: function () { return selectionInTag('em'); }, run: function () { applyInline('em'); } },
      { label: '行内代码', check: function () { return selectionInTag('code'); }, run: function () { applyInline('code'); } },
      { label: '删除线', check: function () { return selectionInTag('del'); }, run: function () { applyInline('del'); } },
      { sep: true },
      { label: '段落样式', sub: [
        { label: '正文', check: function () { return blockKind() === 'p'; }, run: function () { setHeading(0); } },
        { label: '一级标题', check: function () { return blockKind() === 'h1'; }, run: function () { setHeading(1); } },
        { label: '二级标题', check: function () { return blockKind() === 'h2'; }, run: function () { setHeading(2); } },
        { label: '三级标题', check: function () { return blockKind() === 'h3'; }, run: function () { setHeading(3); } },
        { label: '四级标题', check: function () { return blockKind() === 'h4'; }, run: function () { setHeading(4); } },
        { label: '五级标题', check: function () { return blockKind() === 'h5'; }, run: function () { setHeading(5); } },
        { label: '六级标题', check: function () { return blockKind() === 'h6'; }, run: function () { setHeading(6); } }
      ] },
      { label: '无序列表', check: function () { return blockKind() === 'ul'; }, run: function () { setListKind('ul'); } },
      { label: '有序列表', check: function () { return blockKind() === 'ol'; }, run: function () { setListKind('ol'); } },
      { label: '任务列表', check: function () { return blockKind() === 'task'; }, run: function () { setListKind('task'); } },
      { label: '引用', check: function () { return blockKind() === 'quote'; }, run: toggleQuoteBlock },
      { sep: true },
      { label: '代码块', run: insertCodeBlockCmd },
      { id: 'btn-table', label: '表格…', run: function () { openTableDialog(); } },
      { id: 'btn-image', label: '图片…', key: 'Ctrl+Shift+I', run: insertImageCmd },
      { id: 'btn-attachment', label: '附件…', key: 'Ctrl+Shift+A', run: insertAttachmentCmd },
      { label: '水平线', run: insertHorizontalRuleCmd }
    ] },
    { id: 'view', label: '视图', items: [
      { id: 'btn-outline', label: '侧栏', check: function () { return !sidebar.classList.contains('hidden'); }, run: function () { setSidebarVisible(); } },
      { label: '显示大纲', check: function () { return !sidebar.classList.contains('hidden') && tabOutline.classList.contains('active'); }, run: function () { openSidebarTab('outline'); } },
      { label: '显示文件清单', check: function () { return !sidebar.classList.contains('hidden') && tabFolder.classList.contains('active'); }, run: function () { openSidebarTab('folder'); } },
      { sep: true },
      { label: '查找栏', key: 'Ctrl+F', check: function () { return findbar.classList.contains('on'); }, run: toggleFindBar },
      { sep: true },
      { label: '主题', sub: [
        { label: '深色主题', check: function () { return currentTheme() === 'dark'; }, run: function () { setTheme('dark'); } },
        { label: '浅色主题', check: function () { return currentTheme() === 'light'; }, run: function () { setTheme('light'); } }
      ] }
    ] },
    { id: 'help', label: '帮助', items: [
      { id: 'btn-check-update', label: '检查更新…', run: cmdCheckUpdate },
      { sep: true },
      { label: '快捷键一览', run: showShortcuts },
      { sep: true },
      { label: '关于 KMark', run: showAbout }
    ] }
  ];

  let openRoot = null;
  const menuRoots = [];

  function buildMenubar() {
    MENUS.forEach(function (def) {
      const root = document.createElement('div');
      root.className = 'menu-root';
      root.dataset.menu = def.id;
      root.setAttribute('role', 'none');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-btn';
      btn.textContent = def.label;
      btn.setAttribute('role', 'menuitem');
      btn.setAttribute('aria-haspopup', 'true');
      btn.setAttribute('aria-expanded', 'false');
      btn.setAttribute('aria-controls', 'menu-drop-' + def.id);
      const drop = document.createElement('div');
      drop.className = 'menu-drop';
      drop.id = 'menu-drop-' + def.id;
      drop.setAttribute('role', 'menu');
      drop.setAttribute('aria-label', def.label);
      buildItems(def.items, drop);
      root.appendChild(btn);
      root.appendChild(drop);
      root._def = def;
      root._btn = btn;
      root._drop = drop;
      // mousedown 阻止默认：不抢走编辑器焦点，打开菜单时选区与光标保持不动
      root.addEventListener('mousedown', function (e) { e.preventDefault(); });
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (root.classList.contains('open')) closeMenus();
        else openMenu(root);
      });
      btn.addEventListener('keydown', function (e) {
        if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (!root.classList.contains('open')) openMenu(root);
          focusFirstItem(root);
        }
      });
      root.addEventListener('mouseenter', function () {
        if (openRoot && openRoot !== root) openMenu(root);
      });
      MENUBAR.appendChild(root);
      menuRoots.push(root);
    });
  }
  function buildItems(items, container) {
    items.forEach(function (def) {
      if (def.sep) {
        const sp = document.createElement('div');
        sp.className = 'menu-sep';
        sp.setAttribute('role', 'separator');
        container.appendChild(sp);
        return;
      }
      if (def.sub) {
        const wrap = document.createElement('div');
        wrap.className = 'sub-wrap';
        wrap.setAttribute('role', 'none');
        const head = document.createElement('button');
        head.type = 'button';
        head.className = 'menu-item mi-sub-head';
        head.setAttribute('role', 'menuitem');
        head.setAttribute('aria-haspopup', 'true');
        head.innerHTML = '<span class="mi-check"></span><span class="mi-label"></span><span class="mi-arrow">▸</span>';
        head.querySelector('.mi-label').textContent = def.label;
        const sub = document.createElement('div');
        sub.className = 'menu-sub';
        sub.setAttribute('role', 'menu');
        sub.setAttribute('aria-label', def.label);
        buildItems(def.sub, sub);
        wrap.appendChild(head);
        wrap.appendChild(sub);
        // 同菜单项：阻止 mousedown 默认行为，避免点击子菜单标题时焦点与选区被抢走
        head.addEventListener('mousedown', function (e) { e.preventDefault(); });
        wrap.addEventListener('mouseenter', function () {
          Array.from(container.children).forEach(function (c) {
            if (c !== wrap && c.classList && c.classList.contains('sub-wrap')) { c.classList.remove('hot', 'open'); }
          });
          wrap.classList.add('hot', 'open');
          positionSub(wrap, sub);
        });
        wrap.addEventListener('mouseleave', function () {
          if (!sub.contains(document.activeElement)) wrap.classList.remove('hot', 'open');
        });
        head.addEventListener('click', function (e) {
          e.stopPropagation();
          const on = wrap.classList.contains('open');
          wrap.classList.toggle('open', !on);
          wrap.classList.toggle('hot', !on);
          if (!on) { positionSub(wrap, sub); const f = sub.querySelector('.menu-item:not([disabled])'); if (f) f.focus(); }
        });
        container.appendChild(wrap);
        return;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'menu-item';
      btn.setAttribute('role', 'menuitem');
      if (def.id) btn.id = def.id;
      btn.dataset.menuLabel = def.label;
      btn.innerHTML = '<span class="mi-check"></span><span class="mi-label"></span>' +
        (def.key ? '<span class="mi-key"></span>' : '');
      btn.querySelector('.mi-label').textContent = def.label;
      if (def.key) btn.querySelector('.mi-key').textContent = def.key;
      btn._def = def;
      btn.addEventListener('mousedown', function (e) { e.preventDefault(); });
      btn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (btn.disabled) return;
        if (def.run) { closeMenus(); def.run(); }
      });
      container.appendChild(btn);
    });
  }
  function positionSub(wrap, sub) {
    // 右侧空间不足时翻到左侧
    sub.style.left = '100%'; sub.style.right = 'auto';
    const r = sub.getBoundingClientRect();
    if (r.width && r.right > window.innerWidth - 6) { sub.style.left = 'auto'; sub.style.right = '100%'; }
    const rr = sub.getBoundingClientRect();
    if (rr.height && rr.bottom > window.innerHeight - 6) {
      const shift = Math.min(0, window.innerHeight - 6 - rr.bottom);
      sub.style.top = Math.max(-30, shift) + 'px';
    }
  }
  function openMenu(root) {
    closeMenus(false);
    const tm = document.getElementById('table-menu');
    if (tm) tm.classList.remove('on');
    openRoot = root;
    root.classList.add('open');
    root._btn.setAttribute('aria-expanded', 'true');
    // 防抖中的编辑立刻入栈：否则刚改完格式马上打开菜单，撤销/重做仍是灰色
    if (pendingSnap) { clearTimeout(pendingSnap); pendingSnap = null; pushSnapshot(); }
    refreshMenus();
  }
  // refocus 缺省 true：菜单关闭后若焦点仍停在菜单栏内，交还给编辑器，保证可继续输入
  function closeMenus(refocus) {
    const a = document.activeElement;
    const hadFocusInside = !!(a && a.closest && a.closest('#menubar'));
    menuRoots.forEach(function (r) {
      r.classList.remove('open');
      r._btn.setAttribute('aria-expanded', 'false');
      r.querySelectorAll('.sub-wrap').forEach(function (s) { s.classList.remove('hot', 'open'); });
    });
    openRoot = null;
    if (refocus !== false && hadFocusInside) editor.focus();
  }
  function refreshMenus() {
    menuRoots.forEach(function (root) {
      root.querySelectorAll('.menu-item').forEach(function (btn) {
        const def = btn._def;
        if (!def) return;
        const chk = btn.querySelector('.mi-check');
        if (chk) chk.textContent = (def.check && def.check()) ? '✓' : '';
        if (def.enabled) btn.disabled = !def.enabled();
      });
    });
  }
  function visibleItems(container) {
    return Array.from(container.children).reduce(function (acc, c) {
      if (c.classList.contains('menu-item')) acc.push(c);
      else if (c.classList.contains('sub-wrap')) acc.push(c.querySelector('.mi-sub-head'));
      return acc;
    }, []).filter(function (b) { return b && !b.disabled; });
  }
  function focusFirstItem(root) {
    const items = visibleItems(root._drop);
    if (items.length) items[0].focus();
  }

  // 全局键盘：菜单打开时接管方向键/回车/Esc；输入法组词不拦截
  function menuHandleKey(e) {
    if (!openRoot) return false;
    if (e.isComposing) return false;
    const key = e.key;
    if (key === 'Escape') {
      const subOpen = openRoot.querySelector('.sub-wrap.open');
      if (subOpen && subOpen.contains(document.activeElement)) {
        subOpen.classList.remove('open', 'hot');
        subOpen.querySelector('.mi-sub-head').focus();
      } else {
        closeMenus();
        editor.focus();
      }
      e.preventDefault(); return true;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const curBtn = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.menu-btn') : null;
      const curRoot = curBtn ? curBtn.parentElement : openRoot;
      const idx = menuRoots.indexOf(curRoot);
      const next = menuRoots[(idx + (key === 'ArrowRight' ? 1 : menuRoots.length - 1)) % menuRoots.length];
      openMenu(next);
      focusFirstItem(next);
      e.preventDefault(); return true;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      const sub = document.activeElement && document.activeElement.closest ? document.activeElement.closest('.menu-sub') : null;
      const drop = openRoot._drop;
      const container = sub || drop;
      const items = visibleItems(container);
      if (!items.length) return true;
      let i = items.indexOf(document.activeElement);
      if (i < 0) i = key === 'ArrowDown' ? -1 : 0;
      i = (i + (key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items[i].focus();
      e.preventDefault(); return true;
    }
    if (key === 'Enter' || key === ' ') {
      const a = document.activeElement;
      if (a && a.classList && a.classList.contains('menu-item')) {
        e.preventDefault();
        a.click();
        return true;
      }
      if (!e.repeat) focusFirstItem(openRoot);
      e.preventDefault(); return true;
    }
    if (key === 'Tab') { closeMenus(); return false; }
    return false;
  }

  buildMenubar();
  refreshMenus();
  syncDocStatus();

  // 点击菜单外任何位置关闭菜单
  document.addEventListener('mousedown', function (e) {
    if (!openRoot) return;
    if (e.target && e.target.closest && e.target.closest('#menubar')) return;
    closeMenus();
  });
  window.addEventListener('blur', function () { if (openRoot) closeMenus(); });
  document.addEventListener('keydown', function (e) {
    if (menuHandleKey(e)) { e.stopPropagation(); }
  }, true);

  /* ---------- 启动：通知宿主已就绪 ---------- */
  bridge('ready', {});
  // 暴露给宿主调试
  window.KMark = { getMarkdown, setMarkdown, markdownToHtml, hydrateImages };
  // 兼容旧调试别名
  window.FrostMark = window.KMark;

  /* ---------- 自测：核心逻辑验证 ---------- */
  function runSelfTest() {
    const results = [];
    function check(name, cond) { results.push({ name, ok: !!cond }); }
    try {
      // 1. Markdown -> HTML
      const md = '# 标题\n\n第一段 **粗体** 与 *斜体*\n\n- 列表一\n- 列表二\n\n> 引用\n\n```rust\nfn main(){}\n```';
      const html = markdownToHtml(md);
      check('标题解析', html.includes('<h1>标题</h1>'));
      check('粗体解析', html.includes('<strong>粗体</strong>'));
      check('斜体解析', html.includes('<em>斜体</em>'));
      check('列表解析', html.includes('<li>列表一</li>'));
      check('引用解析', html.includes('<blockquote>'));
      check('代码块解析', html.includes('<pre') && html.includes('fn main(){}'));
      // 2. HTML -> Markdown 往返
      editor.innerHTML = html;
      const round = getMarkdown();
      check('往返含标题', round.includes('# 标题'));
      check('往返含粗体', round.includes('**粗体**'));
      check('往返含列表', round.includes('- 列表一'));
      check('往返含代码块', round.includes('```rust'));
      // 3. 空文档
      editor.innerHTML = markdownToHtml('');
      check('空文档', getMarkdown() === '');
      // 4. 任务列表
      const taskHtml = markdownToHtml('- [x] 完成\n- [ ] 待办');
      editor.innerHTML = taskHtml;
      const taskMd = getMarkdown();
      check('任务列表往返', taskMd.includes('- [x] 完成') && taskMd.includes('- [ ] 待办'));
      // 5. 表格
      const tblHtml = markdownToHtml('| A | B |\n| --- | --- |\n| 1 | 2 |');
      editor.innerHTML = tblHtml;
      const tblMd = getMarkdown();
      check('表格往返', tblMd.includes('| A | B |') && tblMd.includes('| 1 | 2 |'));

      // 5b. 图片：解析、保留原始路径、加载失败占位
      const imgHtml = markdownToHtml('![示意图](images/示例 图.png "标题")');
      check('图片解析: 生成 img 并保留原始路径', imgHtml.indexOf('<img') !== -1 &&
            imgHtml.indexOf('data-md-src="images/示例 图.png"') !== -1 && imgHtml.indexOf('alt="示意图"') !== -1);
      check('图片解析: 标题写入独立属性而不混入地址', imgHtml.indexOf('src="images/示例 图.png"') !== -1 &&
            imgHtml.indexOf('data-md-title="标题"') !== -1);
      editor.innerHTML = imgHtml;
      check('图片往返: 保持 Markdown 原始路径与标题', getMarkdown() === '![示意图](images/示例 图.png "标题")', getMarkdown());
      // 显示用 src 换成 data URL 后，保存仍写回原始路径
      const imgEl = editor.querySelector('img');
      imgEl.src = 'data:image/png;base64,AAAA';
      check('图片往返: 显示 data URL 时仍写回原路径', getMarkdown() === '![示意图](images/示例 图.png "标题")', getMarkdown());
      // 宿主返回成功/失败结果时的 DOM 变化
      const h1 = document.createElement('p'); h1.innerHTML = '<img alt="a" src="a.png" data-md-src="a.png" data-md-alt="a">';
      editor.innerHTML = ''; editor.appendChild(h1);
      imgCache.set(imgKey(currentFile, 'a.png'), { ok: true, dataUrl: 'data:image/png;base64,AAAA' });
      hydrateImages(editor);
      check('图片加载: 成功结果渲染为 data URL', h1.firstChild.tagName === 'IMG' &&
            h1.firstChild.getAttribute('src') === 'data:image/png;base64,AAAA' &&
            h1.firstChild.getAttribute('data-img-state') === 'ok');
      check('图片加载: 成功渲染后仍写回原路径', getMarkdown() === '![a](a.png)', getMarkdown());
      const h2 = document.createElement('p'); h2.innerHTML = '<img alt="缺图" src="none.png" data-md-src="none.png" data-md-alt="缺图">';
      editor.innerHTML = ''; editor.appendChild(h2);
      imgCache.set(imgKey(currentFile, 'none.png'), { ok: false, error: '文件不存在' });
      hydrateImages(editor);
      check('图片加载: 失败时替换为占位块', h2.querySelector('.img-fallback') !== null && h2.querySelector('img') === null);
      check('图片失败占位: 可往返为 Markdown', getMarkdown() === '![缺图](none.png)', getMarkdown());
      check('图片失败占位: 显示路径与原因', h2.querySelector('.img-fallback-src').textContent.indexOf('none.png') !== -1 &&
            h2.querySelector('.img-fallback-src').textContent.indexOf('文件不存在') !== -1);
      // 插入图片：在当前段落之后追加图片段落，并保留可继续输入的空段落
      editor.innerHTML = '<p>前文</p>';
      const irng = document.createRange();
      irng.selectNodeContents(editor.firstChild); irng.collapse(false);
      const isel = window.getSelection();
      isel.removeAllRanges(); isel.addRange(irng);
      handlePickedImage({ ok: true, src: 'images/picked.png', name: 'picked.png', alt: 'picked', dataUrl: 'data:image/png;base64,AAAA' });
      const afterMd = getMarkdown();
      check('插入图片: 生成图片段落并写回相对路径', afterMd.indexOf('前文') !== -1 &&
            afterMd.indexOf('![picked](images/picked.png)') !== -1, afterMd);
      check('插入图片: 图片后保留空段落落点', editor.children.length >= 2 &&
            editor.children[editor.children.length - 1].tagName === 'P' &&
            editor.querySelector('img[data-md-src="images/picked.png"]') !== null);
      imgCache.clear();
      imgWaiters.clear(); imgReqInfo.clear();

      // 5c. 图片显示大小：HTML <img width> 解析与往返、拖动计算、选中浮层与手柄
      const sizedHtml = markdownToHtml('<img src="images/a.png" alt="示意图" width="320">');
      check('图片尺寸: 解析 HTML <img> 的 width', sizedHtml.indexOf('<img') !== -1 &&
            sizedHtml.indexOf('data-md-src="images/a.png"') !== -1 && sizedHtml.indexOf('data-md-width="320"') !== -1);
      editor.innerHTML = sizedHtml;
      applyImgWidths(editor);
      check('图片尺寸: 解析后应用显示宽度', editor.querySelector('img').style.width === '320px');
      check('图片尺寸: 保存写回 HTML <img width>', getMarkdown() === '<img src="images/a.png" alt="示意图" width="320">', getMarkdown());
      editor.innerHTML = markdownToHtml('![说明](images/b.png "标题")');
      editor.querySelector('img').setAttribute('data-md-width', '256');
      check('图片尺寸: 调整后的普通图片写成带 width 的 HTML',
        getMarkdown() === '<img src="images/b.png" alt="说明" title="标题" width="256">', getMarkdown());
      editor.innerHTML = markdownToHtml('<p><img src="images/c.png" alt="c" style="width:180px"></p>');
      check('图片尺寸: 兼容 <p><img style=width></p> 写法', !!editor.querySelector('img') &&
            editor.querySelector('img').getAttribute('data-md-width') === '180');
      check('图片尺寸: 普通图片往返不带 width', markdownToHtml('![x](x.png)').indexOf('data-md-width') === -1);
      check('图片尺寸: 行内代码里的 <img> 不被当作图片',
        markdownToHtml('用 `<img src="x.png">` 标签').indexOf('<code>&lt;img src="x.png"&gt;</code>') !== -1);
      // 拖动宽度计算：等比缩放、方向符号、夹取上下限
      const dbase = { dir: 'se', startW: 200, ratio: 0.5, naturalW: 0, minW: 32, maxW: 600 };
      check('图片拖动: 右下角右拖 100px 变宽 100px', computeImgResizeWidth(dbase, 100, 0) === 300);
      check('图片拖动: 右下角下拖 100px 按比例变宽 50px', computeImgResizeWidth(dbase, 0, 100) === 250);
      check('图片拖动: 左上角左拖 50px 变宽 50px', computeImgResizeWidth(Object.assign({}, dbase, { dir: 'nw' }), -50, 0) === 250);
      check('图片拖动: 左边缘左拖 40px 变宽 40px', computeImgResizeWidth(Object.assign({}, dbase, { dir: 'w' }), -40, 0) === 240);
      check('图片拖动: 下边缘下拖 60px 按比例变宽 30px', computeImgResizeWidth(Object.assign({}, dbase, { dir: 's' }), 0, 60) === 230);
      check('图片拖动: 不低于最小宽度', computeImgResizeWidth(dbase, -500, 0) === 32);
      check('图片拖动: 不超过纸面最大宽度', computeImgResizeWidth(dbase, 5000, 0) === 600);
      check('图片拖动: 接近原始宽度时吸附 100%', computeImgResizeWidth(Object.assign({}, dbase, { naturalW: 300 }), 97, 0) === 300);
      // 选中图片 → 浮层出现；拖动手柄 → 宽度写入 data-md-width 并写回 HTML
      const tinyGif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      editor.innerHTML = '<p><img alt="a" src="' + tinyGif + '" data-md-src="a.png" data-md-alt="a" data-img-state="ok" draggable="false"></p>';
      const timg = editor.querySelector('img');
      selectImage(timg);
      const itools = document.getElementById('img-tools');
      check('图片选中: 浮层显示且带 8 个手柄', timg.classList.contains('img-selected') && itools.classList.contains('on') &&
            itools.querySelectorAll('.it-handle').length === 8);
      const seHandle = itools.querySelector('.it-handle[data-dir="se"]');
      const beforeW = timg.getBoundingClientRect().width;
      seHandle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 7, clientX: 100, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 7, clientX: 160, clientY: 100 }));
      const duringW = timg.getBoundingClientRect().width;
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, clientX: 160, clientY: 100 }));
      check('图片拖动: 手柄右拖 60px 显示宽度增加 60px', Math.abs((duringW - beforeW) - 60) <= 1.5, beforeW + ' -> ' + duringW);
      check('图片拖动: 松手后写入 data-md-width 并写回 HTML', /^\d+$/.test(timg.getAttribute('data-md-width') || '') &&
            getMarkdown() === '<img src="a.png" alt="a" width="' + timg.getAttribute('data-md-width') + '">', getMarkdown());
      const expHtml = buildStandaloneHtml();
      check('图片导出: 导出 HTML 不含选中浮层且保留显示宽度',
        expHtml.indexOf('id="img-tools"') === -1 && expHtml.indexOf('class="img-selected"') === -1 &&
        /<img[^>]*style="width:\s*\d+px/.test(expHtml));
      resetSelectedImageSize();
      check('图片重置: 清除宽度并恢复 Markdown 图片语法', !timg.getAttribute('data-md-width') && !timg.style.width &&
            getMarkdown() === '![a](a.png)', getMarkdown());
      deselectImage();
      check('图片取消选中: 浮层隐藏', !itools.classList.contains('on') && !timg.classList.contains('img-selected'));
      // 5d. 图片双击预览：组装预览信息 + 双击图片 / 点「查看大图」请求宿主打开独立窗口
      editor.innerHTML = '<p><img alt="示意图" src="' + tinyGif + '" data-md-src="images/示例 图.png" data-md-alt="示意图" data-md-title="标题" data-img-state="ok" draggable="false"></p>';
      const vimg = editor.querySelector('img');
      const vp = imageViewerPayload(vimg);
      check('图片预览: 组装标题/尺寸/主题', !!vp && vp.src === tinyGif && vp.title === '标题' &&
            vp.mdSrc === 'images/示例 图.png' && vp.width === (vimg.naturalWidth || 0) && vp.height === (vimg.naturalHeight || 0) &&
            (vp.theme === 'dark' || vp.theme === 'light'));
      vimg.removeAttribute('data-md-title');
      check('图片预览: 无标题时用替代文字', imageViewerPayload(vimg).title === '示意图');
      vimg.setAttribute('data-md-alt', ''); vimg.alt = '';
      check('图片预览: 无标题无替代文字时用文件名', imageViewerPayload(vimg).title === '示例 图.png');
      vimg.setAttribute('data-md-src', 'images/%E7%A4%BA%E4%BE%8B.png');
      check('图片预览: 文件名按 URL 编码解码', imageViewerPayload(vimg).title === '示例.png');
      const vlog = [];
      window.__kmarkIpcSpy = function (a, d) { vlog.push({ action: a, data: d }); };
      vimg.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      const vreq = vlog.filter(function (x) { return x.action === 'openImageViewer'; }).pop();
      check('图片预览: 双击图片请求打开独立窗口', !!vreq && vreq.data.src === tinyGif &&
            typeof vreq.data.width === 'number' && typeof vreq.data.height === 'number' && vreq.data.title === '示例.png');
      vlog.length = 0;
      selectImage(vimg);
      const iview = itools.querySelector('.it-view');
      check('图片预览: 尺寸条带「查看大图」按钮', !!iview && iview.textContent === '查看大图');
      iview.click();
      check('图片预览: 点击查看大图按钮同样触发', vlog.some(function (x) { return x.action === 'openImageViewer'; }));
      vlog.length = 0;
      vimg.setAttribute('data-img-state', 'loading');
      vimg.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      check('图片预览: 加载中的图片双击不触发', !vlog.some(function (x) { return x.action === 'openImageViewer'; }));
      window.__kmarkIpcSpy = null;
      deselectImage();
      editor.innerHTML = '<p><br></p>';
      imgCache.clear();
      imgWaiters.clear(); imgReqInfo.clear();

      // 5e. 附件：Markdown 解析、卡片渲染与无损往返、插入、打开/另存、选中删除
      const attMd = '[📎 项目报告.pdf](attachments/项目报告.pdf "1.2 KB")';
      const attHtml = markdownToHtml(attMd);
      check('附件解析: 生成附件卡片并保留原始路径', attHtml.indexOf('class="attach-card"') !== -1 &&
            attHtml.indexOf('data-attach-src="attachments/项目报告.pdf"') !== -1 &&
            attHtml.indexOf('项目报告.pdf') !== -1 && attHtml.indexOf('1.2 KB') !== -1);
      editor.innerHTML = attHtml;
      check('附件往返: 保持 Markdown 原始写法', getMarkdown() === attMd, getMarkdown());
      const acEl = editor.querySelector('.attach-card');
      check('附件卡片: 显示文件名、大小与打开/另存按钮',
        acEl.querySelector('.ac-name').textContent === '项目报告.pdf' &&
        acEl.querySelector('.ac-meta').textContent.indexOf('1.2 KB') !== -1 &&
        acEl.querySelector('.ac-meta').textContent.indexOf('PDF 文档') !== -1 &&
        !!acEl.querySelector('.ac-open') && !!acEl.querySelector('.ac-save'));
      const alog = [];
      window.__kmarkIpcSpy = function (a, d) { alog.push({ action: a, data: d }); };
      acEl.querySelector('.ac-open').click();
      check('附件卡片: 点打开请求宿主打开本地文件', alog.length === 1 && alog[0].action === 'openAttachment' &&
            alog[0].data.src === 'attachments/项目报告.pdf');
      alog.length = 0;
      acEl.querySelector('.ac-save').click();
      check('附件卡片: 点另存请求宿主保存副本', alog.length === 1 && alog[0].action === 'saveAttachment');
      alog.length = 0;
      selectAttach(acEl);
      check('附件卡片: 选中后高亮', acEl.classList.contains('attach-selected'));
      const ar2 = document.createRange(); ar2.selectNodeContents(editor); ar2.collapse(true);
      const as2 = window.getSelection(); as2.removeAllRanges(); as2.addRange(ar2);
      editor.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Delete' }));
      check('附件卡片: Delete 删除选中卡片', editor.querySelector('.attach-card') === null);
      deselectAttach();
      // 插入附件：在当前段落之后追加卡片段落并保留落点
      editor.innerHTML = '<p>前文</p>';
      const arng = document.createRange();
      arng.selectNodeContents(editor.firstChild); arng.collapse(false);
      const asel = window.getSelection(); asel.removeAllRanges(); asel.addRange(arng);
      handlePickedAttachment({ ok: true, src: 'attachments/说明.txt', name: '说明.txt', size: 2048 });
      check('插入附件: 生成卡片并写回相对路径', getMarkdown().indexOf('[📎 说明.txt](attachments/说明.txt "2.0 KB")') !== -1, getMarkdown());
      check('插入附件: 卡片后保留空段落落点', editor.children.length >= 2 &&
            editor.children[editor.children.length - 1].tagName === 'P' &&
            editor.querySelector('.attach-card[data-attach-src="attachments/说明.txt"]') !== null);
      window.__kmarkIpcSpy = null;
      deselectAttach();
      check('附件导出: 卡片保留下载属性', /class="ac-btn ac-open"[^>]*download=/.test(buildStandaloneHtml()));

      // 5e-2. 附件的复制 / 剪切 / 粘贴：卡片文本解析、Ctrl+C/X 走 IPC、剪贴板文件挂载与回退
      const aParsed = parseAttachMd(attMd);
      check('附件粘贴: 识别卡片 Markdown 的路径、文件名与大小', !!aParsed &&
            aParsed.src === 'attachments/项目报告.pdf' && aParsed.name === '项目报告.pdf' && aParsed.size === '1.2 KB');
      check('附件粘贴: 普通文本/普通链接不当作附件',
        parseAttachMd('见 [📎 报告.pdf](attachments/报告.pdf)') === null && parseAttachMd('[链接](https://example.com)') === null);
      const ag2 = [];
      window.__kmarkIpcSpy = function (a, d) { ag2.push({ action: a, data: d }); };
      editor.innerHTML = attHtml;
      const acSel = window.getSelection();
      const acRange = document.createRange(); acRange.selectNodeContents(editor); acRange.collapse(true);
      acSel.removeAllRanges(); acSel.addRange(acRange);
      selectAttach(editor.querySelector('.attach-card'));
      document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'c', ctrlKey: true }));
      check('附件复制: Ctrl+C 把附件文件与 Markdown 交给宿主', ag2.length === 1 && ag2[0].action === 'copyAttachment' &&
            ag2[0].data.op === 'copy' && ag2[0].data.src === 'attachments/项目报告.pdf' && ag2[0].data.md === attMd, JSON.stringify(ag2));
      handleAttachmentCopied({ ok: true, cut: false });
      check('附件复制: 复制成功后卡片保留', editor.querySelector('.attach-card') !== null);
      ag2.length = 0;
      cmdCopy();
      check('附件复制: 菜单「复制」同样复制附件', ag2.length === 1 && ag2[0].action === 'copyAttachment' && ag2[0].data.op === 'copy');
      ag2.length = 0;
      document.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'x', ctrlKey: true }));
      check('附件剪切: Ctrl+X 请求宿主以剪切方式复制', ag2.length === 1 && ag2[0].action === 'copyAttachment' && ag2[0].data.op === 'cut');
      handleAttachmentCopied({ ok: true, cut: true });
      check('附件剪切: 宿主确认后移除原卡片', editor.querySelector('.attach-card') === null && !selectedAttach);
      // 粘贴分流：剪贴板是文件 → pasteFiles；是卡片 Markdown → pasteAttachment；其余按纯文本
      function caretAtEditorEnd() {
        const r = document.createRange(); r.selectNodeContents(editor); r.collapse(false);
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
      }
      ag2.length = 0;
      editor.innerHTML = '<p>正文</p>'; caretAtEditorEnd();
      const routeFiles = routePastedContent(true, '');
      check('附件粘贴: 剪贴板里是文件时交给宿主按路径挂载', routeFiles === 'files' && ag2.length === 1 && ag2[0].action === 'pasteFiles');
      ag2.length = 0;
      const routeAtt = routePastedContent(false, attMd);
      check('附件粘贴: 是卡片 Markdown 时请求宿主带入附件文件', routeAtt === 'attach' && ag2.length === 1 &&
            ag2[0].action === 'pasteAttachment' && ag2[0].data.src === 'attachments/项目报告.pdf' && ag2[0].data.md === attMd);
      handlePasteAttachmentReply({ ok: true, src: 'attachments/项目报告.pdf', name: '项目报告.pdf', size: 1229 });
      check('附件粘贴: 宿主回传后插入新的附件卡片', editor.querySelector('.attach-card[data-attach-src="attachments/项目报告.pdf"]') !== null &&
            getMarkdown().indexOf('[📎 项目报告.pdf](attachments/项目报告.pdf "1.2 KB")') !== -1, getMarkdown());
      // 宿主找不到附件文件时回退为普通文本粘贴
      editor.innerHTML = '<p>正文</p>'; caretAtEditorEnd();
      const missingMd = '[📎 不存在.bin](attachments/不存在.bin "1 B")';
      handlePasteAttachmentReply({ ok: false, text: missingMd });
      check('附件粘贴: 找不到文件时原样按纯文本粘贴', editor.textContent.indexOf('[📎 不存在.bin]') !== -1, editor.innerHTML);
      // 菜单「粘贴」回传的文本同样识别附件卡片
      ag2.length = 0;
      editor.innerHTML = '<p>正文</p>'; caretAtEditorEnd();
      insertPastedText(attMd);
      check('附件粘贴: 菜单「粘贴」回传的卡片文本同样走附件通道', ag2.length === 1 && ag2[0].action === 'pasteAttachment');
      ag2.length = 0;
      insertPastedText('普通文字');
      check('附件粘贴: 普通文本仍按纯文本插入', ag2.length === 0 && editor.textContent.indexOf('普通文字') !== -1, editor.innerHTML);
      ag2.length = 0;
      handleAttachmentCopied({ ok: false, error: '找不到附件文件，无法复制' });
      check('附件复制: 宿主报错时仅提示不移除卡片', ag2.length === 0 && editor.textContent.indexOf('普通文字') !== -1);
      // 5e-3. 格式化粘贴：复制的 Markdown 文本 / 富文本 HTML 按格式还原
      function pasteCaretAtEnd(el) {
        const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
        const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
      }
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const pr1 = routePastedContent(false, '## aaa', '');
      check('格式化粘贴: 纯文本 Markdown 标题还原为二级标题块', pr1 === 'markdown-block' &&
            editor.children.length === 1 && editor.firstElementChild.tagName === 'H2' &&
            editor.firstElementChild.textContent === 'aaa' && getMarkdown() === '## aaa', pr1 + ' | ' + editor.innerHTML);
      editor.innerHTML = '<p>前文 </p>'; pasteCaretAtEnd(editor.firstChild);
      const pr2 = routePastedContent(false, '**加粗** 与 `代码`', '');
      check('格式化粘贴: 行内 Markdown 语法就地生效', pr2 === 'markdown-inline' &&
            editor.children.length === 1 && editor.querySelector('strong') && editor.querySelector('strong').textContent === '加粗' &&
            editor.querySelector('code') && editor.querySelector('code').textContent === '代码' &&
            getMarkdown() === '前文 **加粗** 与 `代码`', pr2 + ' | ' + getMarkdown());
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const mdMulti = '# 标题\n\n- 第一项\n- 第二项\n\n> 引用文字';
      const pr3 = routePastedContent(false, mdMulti, '');
      check('格式化粘贴: 多行 Markdown 还原标题/列表/引用块', pr3 === 'markdown-block' &&
            !!editor.querySelector('h1') && editor.querySelectorAll('ul > li').length === 2 &&
            !!editor.querySelector('blockquote > p') && getMarkdown() === mdMulti, pr3 + ' | ' + getMarkdown());
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const mdTable = '| A | B |\n| --- | --- |\n| 1 | 2 |';
      const pr4 = routePastedContent(false, mdTable, '');
      check('格式化粘贴: Markdown 表格还原为可编辑表格', pr4 === 'markdown-block' &&
            !!editor.querySelector('table thead th') && editor.querySelectorAll('table tbody td').length === 2 &&
            getMarkdown() === mdTable, pr4 + ' | ' + getMarkdown());
      editor.innerHTML = '<p>正文</p>'; pasteCaretAtEnd(editor.firstChild);
      const pr5 = routePastedContent(false, '普通文字', '');
      check('格式化粘贴: 普通文本仍按纯文本插入', pr5 === 'text' && editor.children.length === 1 &&
            editor.textContent === '正文普通文字' && !editor.querySelector('strong,em,code,h1,h2,ul'), pr5 + ' | ' + editor.innerHTML);
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const pr6 = routePastedContent(false, 'aaa', '<meta charset="utf-8"><h2>aaa</h2>');
      check('格式化粘贴: 剪贴板 HTML 标题保留格式', pr6 === 'html-block' && editor.children.length === 1 &&
            editor.firstElementChild.tagName === 'H2' && getMarkdown() === '## aaa', pr6 + ' | ' + editor.innerHTML);
      editor.innerHTML = '<p>前文 </p>'; pasteCaretAtEnd(editor.firstChild);
      const pr7 = routePastedContent(false, '你好 世界', '<p>你好 <strong>世界</strong></p>');
      check('格式化粘贴: 复制的富文本段落保留粗体等行内格式', pr7 === 'html-inline' && editor.children.length === 1 &&
            !!editor.querySelector('strong') && editor.querySelector('strong').textContent === '世界' &&
            getMarkdown() === '前文 你好 **世界**', pr7 + ' | ' + getMarkdown());
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const webHtml = '<div><h1>标题</h1><p>正文 <span style="font-weight:700">粗体</span> 与 <a href="https://example.com">链接</a></p>' +
        '<ul><li>甲</li><li>乙</li></ul><p onclick="alert(1)">安全<scr' + 'ipt>window.__pasteXss = 1</scr' + 'ipt><a href="javascript:alert(1)">坏链</a></p></div>';
      const pr8 = routePastedContent(false, '标题\n正文 粗体 与 链接\n甲\n乙\n安全坏链', webHtml);
      check('格式化粘贴: 网页/Word HTML 清洗后保留标题/粗体/链接/列表', pr8 === 'html-block' &&
            !!editor.querySelector('h1') && !!editor.querySelector('strong') &&
            !!editor.querySelector('a[href="https://example.com"]') && editor.querySelectorAll('ul > li').length === 2 &&
            !editor.querySelector('script') && !editor.querySelector('[onclick]') &&
            !editor.querySelector('a[href^="javascript"]') && editor.textContent.indexOf('安全坏链') !== -1 &&
            !window.__pasteXss, pr8 + ' | ' + editor.innerHTML);
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const pr9 = routePastedContent(false, '## aaa', '<meta charset="utf-8"><span style="font-family: Arial">## aaa</span>');
      check('格式化粘贴: 无格式 HTML 包装的 Markdown 文本仍按 Markdown 解析', pr9 === 'markdown-block' &&
            !!editor.firstElementChild && editor.firstElementChild.tagName === 'H2' && getMarkdown() === '## aaa', pr9 + ' | ' + editor.innerHTML);
      editor.innerHTML = '<p>前文后文</p>';
      const midR = document.createRange();
      midR.setStart(editor.firstChild.firstChild, 2); midR.collapse(true);
      const midS = window.getSelection(); midS.removeAllRanges(); midS.addRange(midR);
      const pr10 = routePastedContent(false, '## 标题', '');
      check('格式化粘贴: 段落中间粘贴块级 Markdown 时前后文自动分段', pr10 === 'markdown-block' &&
            editor.children.length === 3 && editor.children[0].textContent === '前文' &&
            editor.children[1].tagName === 'H2' && editor.children[2].textContent === '后文' &&
            getMarkdown() === '前文\n\n## 标题\n\n后文', pr10 + ' | ' + getMarkdown());
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const mdCode = '```rust\nfn main() {}\n```\n\n- [x] 完成\n- [ ] 待办';
      const pr11 = routePastedContent(false, mdCode, '');
      check('格式化粘贴: 代码块与任务列表还原', pr11 === 'markdown-block' && !!editor.querySelector('.code-block') &&
            editor.querySelectorAll('li.task').length === 2 && getMarkdown() === mdCode, pr11 + ' | ' + getMarkdown());
      editor.innerHTML = '<p><br></p>'; pasteCaretAtEnd(editor.firstChild);
      const kbHtml = '<div class="code-block" data-lang="js"><div class="code-head"><input class="code-lang" value="js"></div>' +
        '<pre><code class="code-input">const a = 1;</code><code class="code-hl">dup</code></pre></div>';
      const pr12 = routePastedContent(false, 'const a = 1;', kbHtml);
      check('格式化粘贴: 复制 KMark 代码块不重复内容', pr12 === 'html-block' &&
            !!editor.querySelector('.code-block') && getMarkdown() === '```js\nconst a = 1;\n```', pr12 + ' | ' + getMarkdown());
      // 未保存文档保存时附件同名冲突被宿主改名：卡片路径与 Markdown 同步更新
      editor.innerHTML = markdownToHtml('[📎 合同.txt](attachments/合同.txt "5 B")');
      const renCard = editor.querySelector('.attach-card');
      applySavedRenames([{ from: 'attachments/合同.txt', to: 'attachments/合同%20%282%29.txt' }]);
      check('附件保存: 同名冲突改名后同步卡片路径与 Markdown', !!renCard &&
            renCard.getAttribute('data-attach-src') === 'attachments/合同%20%282%29.txt' &&
            getMarkdown().indexOf('[📎 合同.txt](attachments/合同%20%282%29.txt "5 B")') !== -1, getMarkdown());
      applySavedRenames([{ from: 'attachments/不存在.txt', to: 'attachments/其他.txt' }]);
      check('附件保存: 无关改名不影响已有卡片', renCard.getAttribute('data-attach-src') === 'attachments/合同%20%282%29.txt');
      window.__kmarkIpcSpy = null;
      deselectAttach();
      editor.innerHTML = '<p><br></p>';

      // 5f. 表格拖拽调整大小：尺寸注释解析、往返、列/行/表宽计算与手柄
      const sizedTblMd = '<!-- kmark-table: cols=140,220,180; rows=36,32; width=540 -->\n\n| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |';
      editor.innerHTML = markdownToHtml(sizedTblMd);
      applyTableSizes(editor);
      const stbl = editor.querySelector('table');
      check('表格尺寸: 解析尺寸注释并应用固定列宽', !!stbl &&
            stbl.getAttribute('data-kmark-cols') === '140,220,180' &&
            stbl.getAttribute('data-kmark-rows') === '36,32' &&
            stbl.style.tableLayout === 'fixed' && !!stbl.querySelector('th').style.width);
      check('表格尺寸: 写回 Markdown 保留尺寸注释', getMarkdown().indexOf('<!-- kmark-table: cols=140,220,180; rows=36,32; width=540 -->') !== -1 &&
            getMarkdown().indexOf('| A | B | C |') !== -1, getMarkdown());
      check('表格尺寸: 普通表格不带尺寸注释', markdownToHtml('| A | B |\n| --- | --- |\n| 1 | 2 |').indexOf('kmark-table') === -1);
      const cstart = { cols: [140, 220, 180], rows: [36, 32], col: 0, row: 0 };
      const c1 = computeTableColDrag(cstart, 40);
      check('表格列宽: 右拖 40px 本列变宽、相邻列变窄', c1[0] === 180 && c1[1] === 180 && c1[2] === 180);
      const c2 = computeTableColDrag(cstart, -1000);
      check('表格列宽: 下限夹取后相邻列吸收余量', c2[0] === TBL_COL_MIN && c2[1] === 220 + (140 - TBL_COL_MIN));
      const c3 = computeTableColDrag(Object.assign({}, cstart, { col: 2 }), 60);
      check('表格列宽: 末列右拖改变整表宽度', c3[2] === 240 && c3[0] === 140 && c3[1] === 220);
      const r1 = computeTableRowDrag(cstart, 10);
      check('表格行高: 相邻行互补且不低于最小行高', r1[0] === 40 && r1[1] === TBL_ROW_MIN);
      const w1 = computeTableWidthDrag(cstart, 180);
      check('表格总宽: 右下角右拖 180px 总宽增加 180px', Math.abs(w1.reduce((a, b) => a + b, 0) - (540 + 180)) <= 2);
      selectTable(stbl);
      const ttools = document.getElementById('table-tools');
      check('表格选中: 浮层显示且带列/行/右下角手柄', stbl.classList.contains('table-selected') &&
            ttools.classList.contains('on') && ttools.querySelectorAll('.tt-col').length === 3 &&
            ttools.querySelectorAll('.tt-row').length === 2 && !!ttools.querySelector('.tt-br'));
      const colHandle = ttools.querySelector('.tt-col[data-col="0"]');
      colHandle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 11, clientX: 200, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 11, clientX: 240, clientY: 100 }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, clientX: 240, clientY: 100 }));
      const afterCols = (stbl.getAttribute('data-kmark-cols') || '').split(',').map(Number);
      check('表格拖动: 手柄右拖 40px 写入新列宽', afterCols[0] === 180 && afterCols[1] === 180 && afterCols[2] === 180,
            stbl.getAttribute('data-kmark-cols'));
      check('表格拖动: 保存写回尺寸注释', getMarkdown().indexOf('cols=180,180,180') !== -1, getMarkdown());
      check('表格导出: 导出 HTML 不含表格浮层', buildStandaloneHtml().indexOf('id="table-tools"') === -1);
      resetTableSizes(stbl);
      check('表格重置: 清除尺寸属性并恢复普通 GFM', !stbl.getAttribute('data-kmark-cols') &&
            getMarkdown().indexOf('kmark-table') === -1, getMarkdown());
      deselectTable();
      check('表格取消选中: 浮层隐藏', !ttools.classList.contains('on') && !stbl.classList.contains('table-selected'));
      // 直接拖单元格右边线 / 下边线（无需先点表格）
      const ctd = stbl.querySelector('tbody td');
      const ctdRect = ctd.getBoundingClientRect();
      const cellBeforeW = ctdRect.width, cellBeforeH = ctdRect.height;
      ctd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 12,
        clientX: ctdRect.right - 2, clientY: ctdRect.top + ctdRect.height / 2 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12,
        clientX: ctdRect.right + 18, clientY: ctdRect.top + ctdRect.height / 2 }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 12,
        clientX: ctdRect.right + 18, clientY: ctdRect.top + ctdRect.height / 2 }));
      const directCols = (stbl.getAttribute('data-kmark-cols') || '').split(',').map(Number);
      check('表格直接拖动: 单元格右边线右拖 20px 改变列宽',
        Math.abs((directCols[0] - cellBeforeW) - 20) <= 2, cellBeforeW + ' -> ' + directCols[0]);
      const ctdRect2 = ctd.getBoundingClientRect();
      ctd.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 13,
        clientX: ctdRect2.left + ctdRect2.width / 2, clientY: ctdRect2.bottom - 2 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 13,
        clientX: ctdRect2.left + ctdRect2.width / 2, clientY: ctdRect2.bottom + 18 }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 13,
        clientX: ctdRect2.left + ctdRect2.width / 2, clientY: ctdRect2.bottom + 18 }));
      const directRows = (stbl.getAttribute('data-kmark-rows') || '').split(',').map(Number);
      check('表格直接拖动: 单元格下边线下拖 20px 改变行高',
        Math.abs((directRows[1] - cellBeforeH) - 20) <= 2, cellBeforeH + ' -> ' + directRows[1]);
      deselectTable();
      editor.innerHTML = '<p><br></p>';

      // 6. 输入规则：行首 "# " 变标题
      editor.innerHTML = '<p>### </p>';
      let p = editor.firstChild;
      let sel = window.getSelection();
      let rng = document.createRange();
      rng.selectNodeContents(p); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkBlockSyntax(currentBlock());
      check('输入规则: ### 变 h3', editor.firstChild.tagName === 'H3');

      // 7. 输入规则：行首 "- " 变列表
      editor.innerHTML = '<p>- </p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkBlockSyntax(currentBlock());
      check('输入规则: - 变列表', editor.querySelector('ul li') !== null);

      // 8. 输入规则：行首 "> " 变引用
      editor.innerHTML = '<p>&gt; </p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkBlockSyntax(currentBlock());
      check('输入规则: > 变引用', editor.querySelector('blockquote') !== null);

      // 9. 输入规则：行首 "1. " 变有序列表
      editor.innerHTML = '<p>1. </p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkBlockSyntax(currentBlock());
      check('输入规则: 1. 变有序列表', editor.querySelector('ol li') !== null);

      // 9a. 在已有文字前补 "## " 等标记：转对应块并保留文字与行内格式
      function testCaretIn(node, off) {
        const s2 = window.getSelection();
        const r2 = document.createRange();
        r2.setStart(node, off); r2.collapse(true);
        s2.removeAllRanges(); s2.addRange(r2);
      }
      editor.innerHTML = '<p>## aaa</p>';
      testCaretIn(editor.firstChild.firstChild, 3);
      let okA = checkBlockSyntax(currentBlock());
      check('输入规则: 已有文字前补 "## " 变二级标题',
        okA === true && editor.firstChild.tagName === 'H2' && editor.firstChild.textContent === 'aaa' &&
        getMarkdown() === '## aaa', editor.innerHTML + ' | ' + getMarkdown());
      check('输入规则: 补标记转标题后光标落在文字开头',
        window.getSelection().anchorOffset === 0, String(window.getSelection().anchorOffset));

      editor.innerHTML = '<p>## <strong>粗体</strong>文字</p>';
      testCaretIn(editor.firstChild.firstChild, 3);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 补 "## " 转标题保留粗体',
        okA === true && editor.firstChild.tagName === 'H2' && !!editor.firstChild.querySelector('strong') &&
        editor.firstChild.querySelector('strong').textContent === '粗体' && editor.firstChild.textContent === '粗体文字' &&
        getMarkdown() === '## **粗体**文字', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<p><strong>## 标题</strong></p>';
      testCaretIn(editor.firstChild.firstChild.firstChild, 3);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 粗体内行首补 "## " 变标题',
        okA === true && editor.firstChild.tagName === 'H2' && editor.firstChild.textContent === '标题' &&
        getMarkdown() === '## **标题**', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<p>##\u00a0标题</p>';
      testCaretIn(editor.firstChild.firstChild, 3);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 补 "## " 空格为 &nbsp; 也能变标题',
        okA === true && editor.firstChild.tagName === 'H2' && editor.firstChild.textContent === '标题', editor.innerHTML);

      editor.innerHTML = '<p>##aaa</p>';
      testCaretIn(editor.firstChild.firstChild, 5);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: "##aaa" 无空格不转标题', okA === false && editor.firstChild.tagName === 'P', editor.innerHTML);

      editor.innerHTML = '<p>## 标题</p>';
      testCaretIn(editor.firstChild.firstChild, 4);
      checkBlockSyntax(currentBlock());
      const caretNow = window.getSelection().anchorOffset;
      check('输入规则: 补标记转标题后光标相对位置不变',
        editor.firstChild.tagName === 'H2' && caretNow === 1, editor.innerHTML + ' | ' + caretNow);

      editor.innerHTML = '<p>- 事项一</p>';
      testCaretIn(editor.firstChild.firstChild, 2);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 已有文字前补 "- " 变无序列表',
        okA === true && !!editor.querySelector('ul > li') && editor.querySelector('ul > li').textContent === '事项一' &&
        getMarkdown() === '- 事项一', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<p>1. 第一项</p>';
      testCaretIn(editor.firstChild.firstChild, 3);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 已有文字前补 "1. " 变有序列表',
        okA === true && !!editor.querySelector('ol > li') && editor.querySelector('ol > li').textContent === '第一项' &&
        getMarkdown() === '1. 第一项', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<p>&gt; 引用文字</p>';
      testCaretIn(editor.firstChild.firstChild, 2);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 已有文字前补 "> " 变引用',
        okA === true && !!editor.querySelector('blockquote p') && editor.querySelector('blockquote p').textContent === '引用文字' &&
        getMarkdown() === '> 引用文字', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<p>- [x] 已完成</p>';
      testCaretIn(editor.firstChild.firstChild, 6);
      okA = checkBlockSyntax(currentBlock());
      const tcb = editor.querySelector('li.task input[type=checkbox]');
      check('输入规则: 已有文字前补 "- [x] " 变已勾选任务项',
        okA === true && !!tcb && tcb.checked && editor.querySelector('li.task').textContent === '已完成' &&
        getMarkdown() === '- [x] 已完成', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<ul><li>[ ] 待办</li></ul>';
      testCaretIn(editor.querySelector('li').firstChild, 4);
      okA = checkBlockSyntax(currentBlock());
      const lcb = editor.querySelector('li.task input[type=checkbox]');
      check('输入规则: 列表项内补 "[ ] " 变任务列表项',
        okA === true && !!editor.querySelector('li.task') && !!lcb && !lcb.checked &&
        editor.querySelector('li.task').textContent === '待办' && getMarkdown() === '- [ ] 待办',
        editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<blockquote><p>## 引文</p></blockquote>';
      testCaretIn(editor.querySelector('p').firstChild, 3);
      okA = checkBlockSyntax(currentBlock());
      check('输入规则: 引用块内 "# " 不转标题（保持原文可保存）',
        okA === false && editor.innerHTML === '<blockquote><p>## 引文</p></blockquote>' && getMarkdown() === '> ## 引文',
        editor.innerHTML + ' | ' + getMarkdown());

      // 10. 输入规则：**词** 变粗体
      editor.innerHTML = '<p>hello **world**</p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkInlineFormat();
      check('输入规则: **词** 变粗体', editor.querySelector('strong') && editor.querySelector('strong').textContent === 'world');

      // 11. 输入规则：`code` 变行内代码
      editor.innerHTML = '<p>use `let x`</p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkInlineFormat();
      check('输入规则: `code` 变行内代码', editor.querySelector('code') && editor.querySelector('code').textContent === 'let x');

      // 12. 输入规则：*(斜体)* 变斜体
      editor.innerHTML = '<p>this *is*</p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkInlineFormat();
      check('输入规则: *词* 变斜体', editor.querySelector('em') && editor.querySelector('em').textContent === 'is');

      // 13. 输入规则：``` 变代码块
      editor.innerHTML = '<p>```rust</p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      checkBlockSyntax(currentBlock());
      check('输入规则: ``` 变代码块', editor.querySelector('pre code') !== null);

      // 14. 空文档：始终有段落落点，回车一次即新段并可直接输入
      editor.innerHTML = '';
      ensureEmptyParagraph();
      check('空文档自动补段落落点', editor.firstChild && editor.firstChild.tagName === 'P' && editor.innerHTML === '<p><br></p>');
      updateEmptyState();
      check('空文档标记 is-empty 显示占位提示', editor.classList.contains('is-empty'));
      // 15. 空段落回车：新段落带 <br> 占位（不会产出零高度空壳 <p></p>）
      editor.innerHTML = '<p>hello</p>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      splitParagraph(editor.firstChild);
      check('段落尾回车新段带 br 占位', editor.innerHTML === '<p>hello</p><p><br></p>', editor.innerHTML);
      // 15b. 回车截断：标题 / 段落 / 列表项中间回车拆成两块
      editor.innerHTML = '<h2>一段文字</h2>';
      rng = document.createRange();
      rng.setStart(editor.firstChild.firstChild, 2); rng.collapse(true);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('标题中间回车: 截断为两个同级标题',
        editor.innerHTML === '<h2>一段</h2><h2>文字</h2>' && getMarkdown() === '## 一段\n\n## 文字', editor.innerHTML + ' | ' + getMarkdown());
      check('标题中间回车: 光标落在新标题开头',
        sel.anchorNode === editor.lastChild && sel.anchorOffset === 0, sel.anchorNode && sel.anchorNode.nodeName);

      editor.innerHTML = '<h2>标题</h2>';
      rng = document.createRange();
      rng.selectNodeContents(editor.firstChild); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('标题末尾回车: 下方新建普通段落',
        editor.innerHTML === '<h2>标题</h2><p><br></p>' && sel.anchorNode === editor.lastChild, editor.innerHTML);

      editor.innerHTML = '<h2>标题</h2>';
      rng = document.createRange();
      rng.setStart(editor.firstChild.firstChild, 0); rng.collapse(true);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('标题开头回车: 上方插入空段落且原标题不变',
        editor.innerHTML === '<p><br></p><h2>标题</h2>' && sel.anchorNode === editor.firstChild, editor.innerHTML);

      editor.innerHTML = '<h2><strong>粗体文字</strong></h2>';
      rng = document.createRange();
      rng.setStart(editor.firstChild.firstChild.firstChild, 2); rng.collapse(true);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('标题中间回车: 保留行内格式',
        getMarkdown() === '## **粗体**\n\n## **文字**', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<p>一段文字</p>';
      rng = document.createRange();
      rng.setStart(editor.firstChild.firstChild, 2); rng.collapse(true);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('段落中间回车: 截断为两个段落',
        editor.innerHTML === '<p>一段</p><p>文字</p>' && sel.anchorNode === editor.lastChild, editor.innerHTML);

      editor.innerHTML = '<ul><li>甲乙丙</li></ul>';
      rng = document.createRange();
      rng.setStart(editor.querySelector('li').firstChild, 1); rng.collapse(true);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('列表项中间回车: 截断为两个列表项',
        editor.querySelectorAll('ul li').length === 2 &&
        editor.querySelectorAll('ul li')[0].textContent === '甲' &&
        editor.querySelectorAll('ul li')[1].textContent === '乙丙' &&
        getMarkdown() === '- 甲\n- 乙丙', editor.innerHTML + ' | ' + getMarkdown());
      check('列表项中间回车: 光标落在新列表项开头',
        sel.anchorNode === editor.querySelectorAll('ul li')[1], sel.anchorNode && sel.anchorNode.nodeName);

      editor.innerHTML = '<ul><li class="task"><input type="checkbox" checked>甲乙</li></ul>';
      rng = document.createRange();
      rng.setStart(editor.querySelector('li').lastChild, 1); rng.collapse(true);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      const taskLis = editor.querySelectorAll('ul li');
      check('任务项中间回车: 拆成两个任务项且新项未勾选',
        taskLis.length === 2 && taskLis[0].querySelector('input').checked &&
        !taskLis[1].querySelector('input').checked &&
        taskLis[0].textContent.replace(/\u200b/g, '') === '甲' &&
        taskLis[1].textContent.replace(/\u200b/g, '') === '乙' &&
        getMarkdown() === '- [x] 甲\n- [ ] 乙', editor.innerHTML + ' | ' + getMarkdown());

      editor.innerHTML = '<ul><li>甲乙</li></ul>';
      rng = document.createRange();
      rng.selectNodeContents(editor.querySelector('li')); rng.collapse(false);
      sel.removeAllRanges(); sel.addRange(rng);
      handleEnter({ preventDefault: function () {} }, currentBlock());
      check('列表项末尾回车: 新建空列表项',
        editor.querySelectorAll('ul li').length === 2 && editor.querySelectorAll('ul li')[1].innerHTML === '<br>' &&
        sel.anchorNode === editor.querySelectorAll('ul li')[1], editor.innerHTML);
      // 16. 全选判定与清空：全选删除后为单一空段落
      editor.innerHTML = '<h1>标题</h1><p>正文</p><ul><li>项</li></ul><pre><code>x</code></pre>';
      rng = document.createRange();
      rng.selectNodeContents(editor);
      sel.removeAllRanges(); sel.addRange(rng);
      check('Ctrl+A 选区被识别为覆盖全文', selectionCoversWholeDoc());
      editor.innerHTML = '<p><br></p>';
      check('清空后为单一空段落', editor.children.length === 1 && editor.firstChild.tagName === 'P');
      // 17. 代码高亮：rust 关键字/函数/数字/注释/字符串
      const hlRust = highlightCode('fn main() {\n    let x = 1; // c\n    println!("hi");\n}', 'rust');
      check('代码高亮: rust 着色', hlRust.indexOf('tok-kw') !== -1 && hlRust.indexOf('tok-fn') !== -1 &&
            hlRust.indexOf('tok-num') !== -1 && hlRust.indexOf('tok-com') !== -1 && hlRust.indexOf('tok-str') !== -1);
      const hlMd = '```rust\nfn main(){}\n```';
      editor.innerHTML = markdownToHtml(hlMd);
      check('代码高亮: 代码块双层结构', editor.querySelector('pre code.code-hl') !== null && editor.querySelector('pre code.code-input') !== null);
      check('代码高亮: 不污染 Markdown 往返', getMarkdown() === hlMd, getMarkdown());
      const hlPy = highlightCode('def f():\n    return True', '');
      check('代码高亮: 语言留空自动识别 Python', hlPy.indexOf('tok-kw">def') !== -1 && hlPy.indexOf('tok-lit">True') !== -1);
      // 18. 文件夹：清单树构建 + 当前文件高亮 + 子目录默认折叠
      const demoFiles = [
        { rel: 'a.md', path: 'C:\\demo\\a.md' },
        { rel: 'sub/b.md', path: 'C:\\demo\\sub\\b.md' },
        { rel: 'sub/deep/c.md', path: 'C:\\demo\\sub\\deep\\c.md' },
        { rel: 'other/d.md', path: 'C:\\demo\\other\\d.md' }
      ];
      setFolderFiles({ dir: 'C:\\demo', files: demoFiles });
      check('文件夹清单: 渲染文件与子目录', document.querySelectorAll('#folder-list .folder-file').length === 4 &&
            document.querySelector('#folder-list .folder-dir-name') !== null);
      const subHead = document.querySelector('#folder-list .folder-dir[data-dir="sub"]');
      const subKids = subHead && subHead.parentElement.querySelector('.folder-dir-kids');
      const deepHead = document.querySelector('#folder-list .folder-dir[data-dir="sub/deep"]');
      check('文件夹清单: 子目录默认折叠', !!subHead && subHead.getAttribute('aria-expanded') === 'false' &&
            subHead.querySelector('.folder-arrow').textContent === '▸' && !!subKids && subKids.style.display === 'none' &&
            !!deepHead && deepHead.getAttribute('aria-expanded') === 'false');
      setMarkdown('# A', 'C:\\demo\\a.md');
      check('文件夹清单: 当前文件高亮', document.querySelectorAll('#folder-list .folder-file.active').length === 1 &&
            document.querySelector('#folder-list .folder-file.active').dataset.rel === 'a.md');
      setMarkdown('# B', 'C:\\demo\\sub\\b.md');
      setFolderFiles({ dir: 'C:\\demo', files: demoFiles });
      const subHead2 = document.querySelector('#folder-list .folder-dir[data-dir="sub"]');
      const deepHead2 = document.querySelector('#folder-list .folder-dir[data-dir="sub/deep"]');
      const otherHead2 = document.querySelector('#folder-list .folder-dir[data-dir="other"]');
      check('文件夹清单: 只展开当前文件所在的父目录', !!subHead2 && subHead2.getAttribute('aria-expanded') === 'true' &&
            !!deepHead2 && deepHead2.getAttribute('aria-expanded') === 'false' &&
            !!otherHead2 && otherHead2.getAttribute('aria-expanded') === 'false' &&
            subHead2.parentElement.querySelector('.folder-dir-kids').style.display !== 'none');
      subHead2.click();
      check('文件夹清单: 点击目录可折叠', subHead2.getAttribute('aria-expanded') === 'false' &&
            subHead2.parentElement.querySelector('.folder-dir-kids').style.display === 'none');
      subHead2.click();
      check('文件夹清单: 再次点击恢复展开', subHead2.getAttribute('aria-expanded') === 'true' &&
            subHead2.parentElement.querySelector('.folder-dir-kids').style.display === '');
      const filterEl = document.getElementById('folder-filter');
      filterEl.value = 'd.md'; filterEl.dispatchEvent(new Event('input', { bubbles: true }));
      const otherFiltered = document.querySelector('#folder-list .folder-dir[data-dir="other"]');
      check('文件夹清单: 筛选时自动展开命中目录', !!otherFiltered && otherFiltered.getAttribute('aria-expanded') === 'true' &&
            document.querySelectorAll('#folder-list .folder-file').length === 1);
      filterEl.value = ''; filterEl.dispatchEvent(new Event('input', { bubbles: true }));
      // 主动打开文件夹时侧栏切到「文件」页；点击标签可在两页之间切换
      tabOutline.click();
      setFolderFiles({ dir: 'C:\\demo', files: demoFiles });
      check('文件夹清单: 打开文件夹后侧栏切到文件页',
        document.getElementById('tab-folder').classList.contains('active') &&
        !document.getElementById('tab-outline').classList.contains('active') &&
        document.getElementById('sidebar-title').textContent === '文件清单' &&
        document.getElementById('folder-view').classList.contains('on') &&
        document.getElementById('outline-list').style.display === 'none');
      tabOutline.click();
      check('文件夹清单: 点击大纲标签切回大纲页',
        document.getElementById('tab-outline').classList.contains('active') &&
        document.getElementById('sidebar-title').textContent === '大纲' &&
        document.getElementById('outline-list').style.display === '' &&
        !document.getElementById('folder-view').classList.contains('on'));
      tabFolder.click();
      setFolderFiles({ dir: 'C:\\demo', files: [
        { rel: 'a.md', path: 'C:\\demo\\a.md' },
        { rel: 'sub/b.md', path: 'C:\\demo\\sub\\b.md' }
      ] });
      setMarkdown('# A', 'C:\\demo\\a.md');
      // 19. 侧栏分隔条：拖动改变宽度、夹取上下限、双击复位
      (function () {
        const rz = document.getElementById('sidebar-resizer');
        const before = sidebar.getBoundingClientRect().width;
        check('分隔条存在且在侧栏可见时显示',
          !!rz && getComputedStyle(rz).display !== 'none' && getComputedStyle(rz).cursor === 'col-resize');
        const down = new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 300 });
        rz.dispatchEvent(down);
        rz.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 380 }));
        const during = sidebar.getBoundingClientRect().width;
        check('分隔条拖动: 右拖 80px 侧栏变宽 80px', Math.abs((during - before) - 80) <= 1, before + ' -> ' + during);
        check('分隔条拖动: 拖动中编辑区不可命中', document.body.classList.contains('col-resizing') &&
              getComputedStyle(document.getElementById('editor')).pointerEvents === 'none');
        rz.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 380 }));
        check('分隔条拖动: 松手后恢复编辑区交互', !document.body.classList.contains('col-resizing') &&
              getComputedStyle(document.getElementById('editor')).pointerEvents !== 'none');
        rz.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 2, clientX: 380 }));
        rz.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientX: -5000 }));
        const shrunk = sidebar.getBoundingClientRect().width;
        check('分隔条拖动: 左拖到底不低于最小宽度 140', Math.abs(shrunk - 140) <= 1, shrunk);
        rz.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 2, clientX: 5000 }));
        const grown = sidebar.getBoundingClientRect().width;
        check('分隔条拖动: 右拖到底保留编辑区至少 360px',
          grown <= window.innerWidth - 360 + 1 && grown >= window.innerWidth * 0.5 - 1, grown + ' / ' + window.innerWidth);
        rz.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 2, clientX: 5000 }));
        rz.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        check('分隔条双击: 恢复默认 220px', Math.abs(sidebar.getBoundingClientRect().width - 220) <= 1);
        sidebar.classList.add('hidden');
        check('侧栏隐藏时分隔条不显示', getComputedStyle(rz).display === 'none');
        sidebar.classList.remove('hidden');
        check('侧栏重新显示后分隔条回来', getComputedStyle(rz).display !== 'none');
      })();
      editor.innerHTML = '<p><br></p>';
      ensureEmptyParagraph();
      updateEmptyState();
      buildOutline();
      clearDirty();
    } catch (e) {
      results.push({ name: 'EXCEPTION: ' + e.message, ok: false });
    }
    bridge('selftest', { results });
  }
  window.KMark.runSelfTest = runSelfTest;
  if (new URLSearchParams(location.search).has('selftest') || window.__FM_SELFTEST__) {
    setTimeout(runSelfTest, 100);
  }
})();
