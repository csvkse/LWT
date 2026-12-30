# pfd70 CHM 预览后端根因分析与根治架构方案（RCA）

> **调研范围**：只读分析后端 CHM 预览实现（`ChmHhcParser.cs`、`ChmEncodingStrategy.cs`、`ChmPreviewService.cs`、`ChmHtmlSanitizer.cs`、`LibChmNativeAdapter.cs`、`ChmContracts.cs`、`FilesController.cs`），并基于系统 `libchm.so.1` 对 `/data/lwt/rd/r755/f/文本/古代著作` 目录下 **全部 281 本真实 CHM 样本**（含 `北洋军阀史话.chm`、`八家后汉书辑注.chm` 及 10 本代表性样本深度抽检）完成字节级取证。
> **状态**：仅输出分析文档，未修改任何业务源码。

---

## 1. 结论摘要（Observations vs. Hypotheses）

| 问题编号 | 用户反馈现象 | 初步假设 | 字节级实证根因 | 语料影响面（281 本） |
| :--- | :--- | :--- | :--- | :--- |
| **(a)** | `北洋军阀史.chm`（实际文件名 `北洋军阀史话.chm`）报 500：`maximum allowed depth of 64, Path: $.toc.children.children...` | 疑似 `.hhc` 存在未闭合 `<UL>` 或超深嵌套 | **并非未闭合 `<UL>`**（全部 281 本均满足 `ul_open == ul_close` 且真实 `<UL>` 嵌套深度为 `1`）。根因在于 `ChmHhcParser.ParseHhc` 的 `startedRootUl` 永不复位且 `lastNode` 未按 `<UL>` 栈帧隔离，导致 **平级兄弟 `<UL>...</UL>` 块被逐个挂入上一节点的 `children`**，将 $N$ 个平级章节退化为深度 $N$ 的单链表（JSON 深度 $2 + 2N$），章节数 $\ge 32$ 即突破 `System.Text.Json` 默认 `MaxDepth = 64` 抛 500。 | **244 / 281 (86.8%)** 目录被扭曲为斜梯单链；**86 / 281 (30.6%)** 直接 500 崩溃（最深 `全唐诗.chm` 达 888 层 / JSON 深度 1778） |
| **(b)** | `八家后汉书辑注.chm` 左侧目录显示乱码 `'Ŀ¼'` | 疑似 GBK `'目录'` 被误按 Latin1 / Windows-1252 解码 | **并非 Windows-1252，而是 UTF-8 合法性误判（False Positive）**。GBK `'目录'` 的原始字节为 `0xC4 0xBF 0xC2 0xBC`，恰好是两个合法的 2 字节 UTF-8 序列（`U+013F 'Ŀ'` + `U+00BC '¼'`）。`ChmEncodingStrategy.DetectEncoding` 代码实现与注释顺序相反：**将 `IsValidUtf8` 置于 `#SYSTEM LCID (0x0804)` 之前**，导致仅含 `"目录"` 的 305 字节 `.hhc` 被误判为 UTF-8。同类缺陷同时存在于 `ParseSystemMetadata -> DecodeNullTerminated`，导致 `元史`/`史通`/`诗品` 书名乱码为 `Ԫʷ`/`ʷͨ`/`ʫƷ`。 | **37 / 281 (13.2%)** `.hhc` 目录乱码为 `'Ŀ¼'`；**3 / 281 (1.1%)** `#SYSTEM` 书名乱码 |
| **(c)** | `八家后汉书辑注.chm` 目录仅 1 条，缺失子章节 | 疑似后端 `.hhc` 解析漏掉子章节 | **非后端解析丢章节，而是源 CHM 归档本身为空壳/残缺包**。`八家后汉书辑注.chm` 仅 `24,312` 字节，内部共 35 个条目，仅含 2 个 HTML（`index.html` 与 `52ebook.html` 跳转页），`temp.hhc` 仅定义 1 个 `<OBJECT>`（`"目录" -> index.html`），`index.html` 正文目录区为空 `<li>&nbsp;</li>` 且指向不存在的 `1.html`。全部 281 本中 `TOC 节点数 == HTML 章节数 - 1`（排除 `52ebook.html`）的差异数为 **0**。 | **37 / 281 (13.2%)** 为同批 `52ebook.com` ~24KB 空壳 CHM（仅含封面与 1 条目录）；后端零漏解析 |

---

## 2. 真实样本抽检与全库统计证据

全库路径：`/data/lwt/rd/r755/f/文本/古代著作`（共 **281** 个 `.chm` 文件，均能通过 `libchm.so.1` 正常打开，`#SYSTEM LCID` 全部为 `0x0804` / `2052`，无非 UTF-8 内部路径，无缺失 `.hhc`）。

### 2.1 代表性 12 本样本实测数据

| 文件名 | 体积 (B) | HTML 数 | LCID | 现行探测编码（原因） | `<UL>` / `</UL>` | 真实 `<UL>` 深度 | 现行解析节点数 | 现行树深度 / JSON 深度 | 现行首节点 | 实际应得结果 |
| :--- | ---: | ---: | :--- | :--- | :---: | :---: | ---: | :---: | :--- | :--- |
| `北洋军阀史话.chm` | 4,405,994 | 258 | `0x0804` | `gb18030` (`lcid`) | 257 / 257 | 1 | 257 | **257 / 516 (500!)** | `目录` (children=1) | 257 个平级根节点（深度 1） |
| `八家后汉书辑注.chm` | 24,312 | 2 | `0x0804` | **`utf-8` (`valid-utf8`)** | 1 / 1 | 1 | 1 | 1 / 4 | **`Ŀ¼`** (`index.html`) | 1 个节点 `目录`（源包仅 2 HTML） |
| `全唐诗.chm` | 11,905,470 | 889 | `0x0804` | `gb18030` (`lcid`) | 888 / 888 | 1 | 888 | **888 / 1778 (500!)** | `目录` (children=1) | 888 个平级根节点（深度 1） |
| `元史.chm` | 5,345,880 | 213 | `0x0804` | `gb18030` (`lcid`) | 212 / 212 | 1 | 212 | **212 / 426 (500!)** | `目录`；`#SYSTEM` 标题 **`Ԫʷ`** | 212 根节点；书名 `元史 - 52ebook.com` |
| `三国演义.chm` | 1,826,496 | 122 | `0x0804` | `gb18030` (`lcid`) | 121 / 121 | 1 | 121 | **121 / 244 (500!)** | `目录` (children=1) | 121 个平级根节点（深度 1） |
| `乐府诗集.chm` | 1,246,096 | 81 | `0x0804` | `gb18030` (`lcid`) | 80 / 80 | 1 | 80 | **80 / 162 (500!)** | `目录` (children=1) | 80 个平级根节点（深度 1） |
| `世说新语.chm` | 302,202 | 38 | `0x0804` | `gb18030` (`lcid`) | 37 / 37 | 1 | 37 | **37 / 76 (500!)** | `目录` (children=1) | 37 个平级根节点（深度 1） |
| `中国小说史略.chm` | 652,694 | 38 | `0x0804` | `gb18030` (`lcid`) | 37 / 37 | 1 | 37 | **37 / 76 (500!)** | `目录` (children=1) | 37 个平级根节点（深度 1） |
| `东观汉记.chm` | 1,145,540 | 31 | `0x0804` | `gb18030` (`lcid`) | 30 / 30 | 1 | 30 | 30 / 62（临界不崩但目录呈 30 层斜梯） | `目录` (children=1) | 30 个平级根节点（深度 1） |
| `伤寒论注.chm` | 631,694 | 19 | `0x0804` | `gb18030` (`lcid`) | 18 / 18 | 1 | 18 | 18 / 38（目录呈 18 层斜梯） | `目录` (children=1) | 18 个平级根节点（深度 1） |
| `三十六计.chm` | 30,214 | 3 | `0x0804` | `gb18030` (`lcid`) | 2 / 2 | 1 | 2 | 2 / 6（第 2 章被误嵌套） | `目录` (children=1) | 2 个平级根节点（深度 1） |
| `东周列国志.chm` | 24,292 | 2 | `0x0804` | **`utf-8` (`valid-utf8`)** | 1 / 1 | 1 | 1 | 1 / 4 | **`Ŀ¼`** (`index.html`) | 1 个节点 `目录`（空壳 CHM） |

> 注：用户反馈中提及 `北洋军阀史.chm`，目录内实际对应文件为 `北洋军阀史话.chm`（同目录无 `北洋军阀史.chm`），其 JSON 序列化深度为 516，精确复现 500 报错。

---

## 3. 精确根因剖析

### 3.1 根因 (a)：平级兄弟 `<UL>` 退化为 $N$ 层单链表触发 `Json MaxDepth = 64` 崩溃

#### 真实 `.hhc` 结构（摘自 `北洋军阀史话.chm` `/temp.hhc`）
```html
<html><head></head><body>
<OBJECT type="text/site properties"><param name="Window Styles" value="0x627"></OBJECT>
<UL>
<LI><OBJECT TYPE="text/sitemap">
<PARAM NAME="Name" VALUE="目录">
<PARAM NAME="Local" VALUE="index.html">
<PARAM NAME="ImageNumber" value="1">
</OBJECT>
</UL>
<UL>
<LI><OBJECT TYPE="text/sitemap">
<PARAM NAME="Name" VALUE="一、北洋时代">
<PARAM NAME="Local" VALUE="1.html">
<PARAM NAME="ImageNumber" value="1">
</OBJECT>
</UL>
<UL>
<LI><OBJECT TYPE="text/sitemap">
<PARAM NAME="Name" VALUE="二、早年的袁世凯">
<PARAM NAME="Local" VALUE="2.html">
...
```
这是 `52ebook` / `Help & Manual` 等早期 CHM 制作工具的典型输出：**每个顶层目录项各自包裹在独立的 `<UL>...</UL>` 块中**，标签完全闭合且不存在任何嵌套。

#### 故障代码定位（[`ChmHhcParser.cs:37-69`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmHhcParser.cs#L37-L69)）
```csharp
var listStack = new Stack<List<ChmTocNodeDto>>();
listStack.Push(roots);
ChmTocNodeDto? lastNode = null;
var startedRootUl = false;
...
if (tag == "ul")
{
    if (!isClose)
    {
        if (!startedRootUl)
            startedRootUl = true;
        else if (lastNode is not null)
            listStack.Push(lastNode.children);   // <--- 致命缺陷 1：兄弟 <UL> 误入 lastNode.children
    }
    else
    {
        if (listStack.Count > 1)
            listStack.Pop();                     // <--- 致命缺陷 2：顶层 </UL> 不复位 startedRootUl，且不清理 lastNode
    }
    continue;
}
```

#### 逐步状态机演进（为何 `max_stack_depth == 2` 却产生 `tree_depth == 257`）
1. 初始：`listStack = [roots]`（Count=1），`startedRootUl = false`，`lastNode = null`。
2. 第 1 个 `<UL>`：`startedRootUl` 置 `true`（未压栈）；解析 `"目录"` 挂入 `roots`，`lastNode = N_1`（位于深度 1）。
3. 第 1 个 `</UL>`：`listStack.Count == 1`，`> 1` 为假，**什么也没做**；`startedRootUl` 仍为 `true`，`lastNode` 仍指向 `N_1`。
4. 第 2 个 `<UL>`（本应是顶层兄弟）：`!startedRootUl` 为假，`lastNode != null` 为真 -> **压入 `N_1.children`**；解析 `"一、北洋时代"` 挂入 `N_1.children`（深度 2），`lastNode = N_2`（位于深度 2）。
5. 第 2 个 `</UL>`：弹出 `N_1.children`，`listStack` 回到 `[roots]`，**但 `lastNode` 仍然悬空指向深度 2 的 `N_2`！**
6. 第 3 个 `<UL>`：再次进入 `else if (lastNode is not null)` -> **压入 `N_2.children`**（深度 3！）-> `N_3` 挂到深度 3，`lastNode = N_3`。
7. 归纳可得：第 $k$ 个兄弟 `<UL>` 将 $N_k$ 挂入 $N_{k-1}.\text{children}$，树深度精确等于 $N$。
8. JSON 序列化深度：`ChmMetaResponse` 根对象（1）-> `toc` 数组（2）-> 每层节点（`ChmTocNodeDto` + `children` 数组各占 1 层，共 $2N$）-> 总深度 $2 + 2N$。当 $N \ge 32$ 时，深度 $\ge 66 > 64$，`System.Text.Json` 抛出 `JsonException`（`Path: $.toc.children.children...`），接口返回 **HTTP 500**。

#### 伴随隐患（防御深度不足）
1. **真实畸形/未闭合 `<UL>` 无深度上限**：若某外部 CHM 确实包含超过 30 层嵌套或 40 个未闭合 `<UL>`，仍会触发 `MaxDepth = 64` 500 崩溃。
2. **`ChmPreviewService.CollectTopics` 递归无保护**（[`ChmPreviewService.cs:247-266`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmPreviewService.cs#L247-L266)）：极端深树可能引发 `StackOverflowException` 直接击穿进程。
3. **`<OBJECT type="text/site properties">` 未按 `type` 过滤**：当前仅因站点属性对象恰好不含 `Name`/`Local` 参数而侥幸跳过，若遇到包含 `Name` 参数的属性块会生成幽灵目录节点。

---

### 3.2 根因 (b)：`IsValidUtf8` 优先于 `#SYSTEM LCID` 导致 GBK 短文本 UTF-8 误判

#### 字节级取证（`八家后汉书辑注.chm` `/temp.hhc`）
- 文件长度：305 字节，无 BOM，无 `<meta charset>`，其余 301 字节全为 ASCII。
- `Name` 参数原始字节（Hex）：
  ```
  56 41 4c 55 45 3d 22 [c4 bf c2 bc] 22
  V  A  L  U  E  =  "   目    录     "
  ```
- 双义字节碰撞：
  - 按 **GBK / GB18030** 解码：`0xC4 0xBF` = `'目'`（`U+76EE`），`0xC2 0xBC` = `'录'`（`U+5F55`）-> **`"目录"`**。
  - 按 **UTF-8** 解码：
    - `0xC4 0xBF`（二进制 `11000100 10111111`）是**语法完全合法的 2 字节 UTF-8 序列** -> `U+013F` = **`'Ŀ'`**（Latin Capital Letter L with Middle Dot）。
    - `0xC2 0xBC`（二进制 `11000010 10111100`）是**语法完全合法的 2 字节 UTF-8 序列** -> `U+00BC` = **`'¼'`**（Vulgar Fraction One Quarter）。
    - 拼接结果精确等于用户看到的 **`"Ŀ¼"`**！

#### 故障代码定位（[`ChmEncodingStrategy.cs:13,45-53,114-121`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmEncodingStrategy.cs#L45-L53)）
1. **注释与实现顺序倒置**：
   - 第 13 行注释明确写着：`BOM -> HTML meta charset -> #SYSTEM LCID -> UTF-8 合法性验证 -> GB18030/UTF-8 回退`
   - 第 45–53 行实际代码却把 `if (IsValidUtf8(sample)) return Encoding.UTF8;` 放在了 `if (lcid.HasValue && TryEncodingFromLcid(...))` **之前**！
   - `八家后汉书辑注.chm` 的 `#SYSTEM` 明确记录了 `LCID = 0x0804 (2052)`（简体中文），但因 `IsValidUtf8` 抢先返回 `true`，`LCID` 根本没有机会生效。
2. **同类 Bug 感染 `#SYSTEM` 元数据解码（第 119 行）**：
   - `DecodeNullTerminated` 同样写了 `var enc = IsValidUtf8(slice) ? Encoding.UTF8 : fallback;`。
   - 在 281 本语料中，直接导致 3 本书的 `#SYSTEM` 书名乱码：
     - `元史.chm`：`0xD4 0xAA 0xCA 0xB7` -> **`Ԫʷ - 52ebook.com`**
     - `史通.chm`：`0xCA 0xB7 0xCD 0xA8` -> **`ʷͨ - 52ebook.com`**
     - `诗品.chm`：`0xCA 0xAB 0xC6 0xB7` -> **`ʫƷ - 52ebook.com`**
3. **潜在的 `Windows-1252` 陷阱（第 125–133 行）**：
   - `TryEncodingFromLcid` 对所有未列出的 LCID（包括默认英文 `0x0409`）兜底返回 `"windows-1252"`。
   - 如果简单地把 `lcid` 整体提到 `IsValidUtf8` 前面，那么由英文环境 HTML Help Workshop（`LCID = 0x0409`）打包、无 `<meta charset>` 的 UTF-8 或 GBK 中文 CHM 将被强制按 `windows-1252` 解码产生乱码！因此必须**区分显式非拉丁 LCID 与默认/未知西文 LCID**。

---

### 3.3 根因 (c)：为何 `八家后汉书辑注.chm` 目录只有 1 条且无子章节

经 `libchm.so.1` 枚举 `八家后汉书辑注.chm` 全部 35 个条目并读取 `index.html` 与 `temp.hhc` 证实：
1. **归档本身是空壳**：文件仅 `24,312` 字节，内部只有 2 个 HTML 文件（`index.html` 5,153B 与 `52ebook.html` 74B 广告跳转脚本），其余 33 个为图标/样式/系统元数据（`#SYSTEM`、`#TOPICS`、`#STRINGS`、`temp.hhc`、`styles.css`、`btn_*.gif` 等），**不存在任何 `1.html`、`2.html` 章节文件**。
2. **`temp.hhc` 确实只有 1 个 `<OBJECT TYPE="text/sitemap">`**（指向 `index.html`），且 `index.html` 正文目录表中也仅有空项 `<li>&nbsp;</li>` 与指向不存在页面的死链 `<a href="1.html">开始阅读</a>`。
3. **全库交叉验证**：281 本 CHM 中共有 **37 本**同属 `52ebook.com` ~24KB 空壳包（如 `八家后汉书辑注.chm`、`东周列国志.chm`、`两晋演义.chm`、`儒林外史.chm` 等）；而全部 281 本的 `(html_topics - 1) - parsed_toc_nodes` **严格等于 0**，证明后端 `ChmHhcParser` 没有遗漏任何实际存在的章节节点。
4. **为何用户感觉“只有 1 条且全是乱码”**：在这 37 本空壳包中，正因为 `.hhc` 只有 1 条 `"目录"`（2 个汉字），极大提高了 GBK 字节全部落入 UTF-8 2 字节合法区间的概率（100% 命中 `0xC4 0xBF 0xC2 0xBC`），使空壳包与编码 Bug 100% 叠加显现。

---

### 3.4 附带发现（Secondary Findings）

1. **`ChmHtmlSanitizer.EventHandlerRegex` 漏检无前导空格的事件属性**（[`ChmHtmlSanitizer.cs:25`](file:///data/lwt/works/csharp/web/WebToolForLinux/src/LinuxWebTool.WebHost/Features/Files/Services/Chm/ChmHtmlSanitizer.cs#L25)）：
   - `index.html` 中存在 `<a href="1.html"onmouseover="document.images.next.src='btn_next_h.gif'">`（引号后紧贴 `onmouseover`，无空格）。
   - 当前正则 `\son[a-z]+\s*=...` 强制要求前导 `\s`，会漏删此类紧邻引号的 inline 事件处理器，建议改为 `(?<=[\s"'])on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)`。
2. **`LibChmNativeAdapter` 路径解码假设**：`OnEnumerateEntry` 使用 `Marshal.PtrToStringUTF8`，本批 281 本样本路径均为纯 ASCII（`non_utf8_paths = 0`），但若未来遇到含 GBK 中文文件名的 CHM，需记录原始字节或做编码回退。

---

## 4. 根治架构方案

### 4.1 `ChmHhcParser`：基于显式 `<UL>` 栈帧 + 深度/节点上限护栏

放弃易错的全局 `startedRootUl` 与平铺 `lastNode`，改用 **按 `<UL>` 作用域隔离的栈帧结构**：

```csharp
public const int MaxTocDepth = 16;      // 对应 JSON 深度 2 + 16*2 = 34 << 64
public const int MaxTocNodes = 50_000;  // 防止畸形超大 .hhc 耗尽内存

private sealed class UlFrame(List<ChmTocNodeDto> targetList, int depth)
{
    public List<ChmTocNodeDto> TargetList { get; } = targetList;
    public int Depth { get; } = depth;
    public ChmTocNodeDto? LastNode { get; set; }
}
```

**核心状态机规则**：
1. **初始**：`roots = new List<ChmTocNodeDto>()`，`ulStack = new Stack<UlFrame>()`（初始为空，**不预压 `roots`**）。
2. **遇到 `<UL>`**：
   - 若 `ulStack.Count == 0`（顶层 `<UL>`）：压入 `new UlFrame(roots, depth: 1)`。
   - 若 `ulStack.Count > 0`（嵌套 `<UL>`）：取 `parent = ulStack.Peek()`：
     - 若 `parent.LastNode is not null && parent.Depth < MaxTocDepth`：压入 `new UlFrame(parent.LastNode.children, depth: parent.Depth + 1)`。
     - 否则（无前置节点，或已达 `MaxTocDepth` 护栏）：压入 `new UlFrame(parent.TargetList, depth: parent.Depth)`（平展超深层级，同时保持与后续 `</UL>` 的对称弹出）。
3. **遇到 `</UL>`**：
   - 若 `ulStack.Count > 0`：`ulStack.Pop()`。顶层 `</UL>` 弹出后 `ulStack` 归空，上一顶层块的 `LastNode` 随栈帧自动销毁，后续兄弟 `<UL>` 重新挂入 `roots`。
4. **遇到 `<OBJECT ...>`（非闭合标签）**：
   - 提取 `<OBJECT>` 起始标签的 `type` 属性；若存在且非 `text/sitemap`（如 `text/site properties`），直接跳过。
   - 节点数达 `MaxTocNodes` 时停止新增。
   - 解析 `Name`/`Local` 后构造 `ChmTocNodeDto`：若 `ulStack.Count == 0` 挂入 `roots`；否则挂入 `ulStack.Peek().TargetList` 并更新 `ulStack.Peek().LastNode = node`。

**同步加固 `ChmPreviewService.CollectTopics`**：
- 将递归 `CollectTopics` 改为显式 `Stack<ChmTocNodeDto>` 迭代先序遍历（逆序入栈保持章节顺序），彻底消除任何深树导致的 `StackOverflowException`。

### 4.2 `ChmEncodingStrategy`：分层置信度编码探测 + UTF-8 伪阳性过滤

#### 1. `DetectEncoding(int? lcid, ReadOnlySpan<byte> sample)` 精确优先级
1. **BOM**（`EF BB BF` / `FF FE` / `FE FF`）—— 确定性最高，直接返回。
2. **HTML `<meta charset>`**（前 4KB 内）—— 页面显式声明，直接返回（`gb2312`/`gbk` 统一升级为 `gb18030`）。
3. **纯 ASCII 快速通道**：若 `sample` 无 `>= 0x80` 字节，返回 `UTF-8`。
4. **显式非拉丁 `#SYSTEM LCID`**（`0x0804`/`0x1004` -> `gb18030`、`0x0404`/`0x0C04`/`0x1404` -> `big5`、`0x0411` -> `shift_jis`、`0x0412` -> `euc-kr`、`0x0419` -> `windows-1251`）：
   - **默认信任 LCID 代码页**；仅当 `IsStrongUtf8(sample)` 成立时才覆盖为 UTF-8（兼容极少数 `LCID=0x0804` 但无 BOM/无 meta 的现代 UTF-8 CHM）。
   - `IsStrongUtf8(sample)` 判定标准：
     - 首先必须通过严格 `IsValidUtf8(sample)`；
     - 统计多字节 UTF-8 字符分布：**必须包含至少 1 个 3 字节或 4 字节 UTF-8 序列**（所有中文/日文/韩文 CJK 及全角标点在 UTF-8 中均为 3 字节 `0xE0..0xEF`），且 2 字节序列中落在非主流拉丁扩展/修饰符/音标区（`U+0100..U+07FF`）的占比不得高于阈值（如 `> 50%`）。
     - 对 `0xC4 0xBF 0xC2 0xBC`（`Ŀ¼`），3 字节序列数 = 0，2 字节全为 `U+013F`/`U+00BC` -> `IsStrongUtf8 == false` -> 稳定命中 `LCID 0x0804 -> gb18030` -> **`"目录"`**！
5. **默认/未知西文 LCID（如 `0x0409` 或 `null`）**：
   - 若 `IsStrongUtf8(sample)`（或纯西文合法 UTF-8 且无 GBK 特征）-> 返回 `UTF-8`；
   - 若 `lcid` 显式存在且属于西文代码页，先检查是否含高频 GBK 双字节中文特征（避免 `0x0409` 打包的 GBK 中文书被误判为 `windows-1252`），否则返回 `TryEncodingFromLcid` 结果；
   - 最终回退：`gb18030` -> `utf-8`。

#### 2. `ParseSystemMetadata -> DecodeNullTerminated`
- ITSF `#SYSTEM` 规范中，条目 0/2/3 字符串采用 `#SYSTEM` LCID 对应的 Windows ANSI 代码页（无 BOM）。
- 当 `lcid` 为显式非拉丁 LCID（如 `0x0804`）时，仅在 `IsStrongUtf8(slice)` 成立时才用 UTF-8，否则直接使用 LCID 编码，彻底根治 `元史` -> `Ԫʷ`、`史通` -> `ʷͨ`、`诗品` -> `ʫƷ` 乱码。

### 4.3 `ChmHtmlSanitizer`（可选同步加固）
- 修复 `EventHandlerRegex` 前导边界，避免 `"1.html"onmouseover=...` 绕过净化。

---

## 5. 回归单元测试设计（`ChmPreviewServiceTests.cs`）

建议在 [`tests/LinuxWebTool.UnitTests/Features/Files/ChmPreviewServiceTests.cs`](file:///data/lwt/works/csharp/web/WebToolForLinux/tests/LinuxWebTool.UnitTests/Features/Files/ChmPreviewServiceTests.cs) 新增以下 8 组高针对性单测（覆盖所有边界与 JSON 序列化契约）：

1. **`ParseHhc_SiblingTopLevelUls_ProducesFlatRoots_AndSerializesUnderMaxDepth64`**
   - 构造 300 个平级 `<UL><LI><OBJECT TYPE="text/sitemap">...</OBJECT></UL>`（复刻 `北洋军阀史话.chm`）。
   - 断言：`toc.Count == 300`，每个节点 `children.Count == 0`，且 `JsonSerializer.Serialize(meta, new JsonSerializerOptions { MaxDepth = 64 })` 成功不抛异常。
2. **`ParseHhc_NestedAndSiblingMixedUls_PreservesExactHierarchy`**
   - 构造嵌套多级 + 同父多兄弟 `<UL>` + 无 `</LI>` 的标准 HTML Help `.hhc`。
   - 断言：父子层级、兄弟顺序、关闭内层 `</UL>` 后回归父级均完全准确。
3. **`ParseHhc_UnclosedUlsExceedingMaxDepth_ClampsDepthAndSerializesSafely`**
   - 构造 80 层连续未闭合 `<UL>` 嵌套。
   - 断言：最大树深度 $\le$ `MaxTocDepth`（16），所有节点不丢失，且 `JsonSerializer.Serialize(..., MaxDepth = 64)` 不抛 `JsonException`。
4. **`ParseHhc_IgnoresSitePropertiesObject_EvenWithNameParam`**
   - 构造 `<OBJECT type="text/site properties"><param name="Name" value="SiteProps"></OBJECT>`。
   - 断言：不会产生幽灵 TOC 节点。
5. **`DetectEncoding_GbkBytesCollidingWithUtf8_UsesLcidGb18030`**
   - 使用 `LCID = 0x0804` + 真实字节 `0xC4 0xBF 0xC2 0xBC`（GBK `"目录"`）的 `.hhc`。
   - 断言：返回 `gb18030`，解析节点标题严格为 `"目录"` 而非 `"Ŀ¼"`。
6. **`ParseSystemMetadata_GbkShortTitleCollidingWithUtf8_UsesLcidGb18030`**
   - 构造 `#SYSTEM`（`code=4, LCID=0x0804` + `code=3` 为 GBK `"元史 - 52ebook.com"` / `"史通"` / `"诗品"`）。
   - 断言：`sysMeta.Title` 正确解码为中文而非 `"Ԫʷ"` / `"ʷͨ"` / `"ʫƷ"`。
7. **`DetectEncoding_GenuineUtf8CjkWithoutBom_StillDetectsUtf8`**
   - 构造无 BOM、无 `<meta charset>` 的真实 3 字节 UTF-8 中文 `.hhc`（即使 `LCID = 0x0804` 或 `0x0409`）。
   - 断言：`IsStrongUtf8` 命中，正确按 UTF-8 解码，无回归。
8. **`SanitizeAndRewrite_StripsInlineEventHandlerWithoutLeadingSpace`**
   - 构造 `<a href="1.html"onmouseover="evil()">下一页</a>`。
   - 断言：输出不含 `onmouseover`。
