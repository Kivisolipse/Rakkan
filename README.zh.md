<h1 align="center">Rakkan 落款</h1>

<p align="center">
  <b>每个字都有落款。</b><br>
  一个 Obsidian 插件，用颜色和字体标出笔记里哪些字是你写的、哪些是 AI 写的、哪些是引用的。
</p>

<p align="center">
  <a href="README.md">English</a> · <b>中文</b>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/hands-zh-dark.png">
  <img alt="Obsidian 中的《赤壁赋》，一条横线把窗口分成上下两部分。上为颜色：标为 AI 的一段显示为彩虹字。下为字迹：正文为楷体，AI 写的一句为黑体并带绿色下划线，曹操的诗句为宋体并带蓝色下划线。" src="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/hands-zh-light.png">
</picture>

## 标记

| 写法 | 含义 |
|---|---|
| 不加标记 | 你写的 |
| `&&文字&&` | AI 写的；`&&文字&&[@gpt]` 注明模型 |
| `&& Claude (claude-opus-5-5)` … `&&` | 整段 AI，开头和结尾各占一行 |
| `@@文字@@` | AI 文字中你自己写的部分 |
| `「文字」[@key]`、`"文字"[@key]` | 引用，归于署名簿中的作者（模型写的引用在核对前仍算模型的） |

不装插件，笔记仍是普通的 Markdown。完整语法见 [docs/SPEC.zh.md](docs/SPEC.zh.md)。

选中文字，右键选 **Rakkan → 标记为 AI 生成**；在 AI 文字里打的字自动记为你写的；阅读视图不显示标记。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/demo-zh-dark.gif">
  <img alt="打开字迹后，用右键菜单把一句标为 AI，在 AI 段落末尾续写一句，续写的字为楷体，再切到阅读视图" src="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/demo-zh-light.gif">
</picture>

## 字迹

打开**字迹**后，你写的字用楷体，AI 写的用黑体，引用的用宋体；日文、韩文、英文各有对应的字体。印成黑白也分得清。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/screenshot-zh-dark.png">
    <img width="49%" alt="Obsidian 中的《赤壁赋》：标为 AI 的一段显示为彩虹字，曹操的诗句显示为引用的蓝色，其余为正文颜色" src="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/screenshot-zh-light.png">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/hands-fonts-zh-dark.png">
    <img width="49%" alt="同一篇《赤壁赋》打开字迹，三处文字各引出一条线，分别标注楷体（人写）、黑体（AI）、宋体（引文）" src="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/hands-fonts-zh-light.png">
  </picture>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/hands-loop-zh-dark.gif">
  <img alt="同一篇《赤壁赋》在颜色和字迹之间来回切换：颜色下 AI 一段为彩虹字，引文为蓝色；字迹下正文为楷体，AI 为黑体，引文为宋体，后两者带下划线" src="https://raw.githubusercontent.com/Kivisolipse/Rakkan/main/docs/images/hands-loop-zh-light.gif">
</picture>

## 功能

- **按模型着色**：每个模型家族有各自的颜色，任一家族或模型都可改用渐变、彩虹字（同 iA Writer）或下划线。
- **字迹**：按作者种类换字体，随笔记的语言切换；可以按文字系统指定字体，也可以用库里的字体文件。
- **实时预览与阅读视图**：光标离开后隐藏标记；阅读视图只显示颜色。
- **状态栏**：`原创 81% · AI 17% · 引用 2%`，悬停可查看各模型、各作者的字数。
- **边写边署名**：在 AI 文字中输入的内容自动包进 `@@…@@`；移动的行保留原有署名；复制到别处时不带标记。
- **粘贴修改**：粘贴 AI 修改后的版本，只有改动的词记在模型名下。
- **署名簿**：用一篇笔记列出所有作者，`- @key: 名字 (标识) · 人 / AI / 来源 · #颜色`，可另附 `· #颜色` 作为渐变终止色；引用显示作者的颜色。
- **忽略格式搜索**：在 Obsidian 的搜索栏、查找栏和 Omnisearch 中都能搜到被标记隔开的词。
- **导出**：带颜色或纯文字的 PDF、去掉标记的笔记、Pandoc、Obsidian Publish，以及与 iA Writer 标注格式互转。
- **Web Clipper 模板**：用 Obsidian Web Clipper 剪下的网页存成署好名的引用，可选附一段 AI 摘要，署上写它的模型。
- **中文与英文界面**。

各项功能的详细说明见 [docs/GUIDE.zh.md](docs/GUIDE.zh.md)。

## 给 AI agent

Rakkan 附带一个 [Agent Skill](skills/rakkan/SKILL.md)，教 agent 给自己写的字署名：整段放进 AI 块并署上模型 ID，零星几个字用行内标记，作者原有的标记一律保留。

```bash
npx skills add Kivisolipse/Rakkan
```

也可以把 `skills/rakkan` 整个文件夹复制到 agent 的 skills 目录（Claude Code 是 `~/.claude/skills/`）。不支持 skill 的 agent，把 [SKILL.md](skills/rakkan/SKILL.md) 的正文贴进它的指令文件，比如 `AGENTS.md` 或 `CLAUDE.md`。Skill 用英文写成，对中文笔记同样适用。

Skill 附带一个小命令，由 agent 自己运行，需要 Node.js 18 或更高版本。`rakkan sign` 只把 agent 在你文字里改动的字标出来，精确到字，用的是和「粘贴修改」同一套比对；`rakkan lint` 检查笔记里不起作用的标记：没闭合的块、没配对的标记、没有定义的 `[@key]`。不装 skill 也可以用 `npx rakkan lint 笔记目录` 直接运行。

agent 写出来是这样的：

```
&& Claude (claude-opus-5-5)

agent 写的段落。

&&

你写的一句话，其中&&agent 改的几个字&&[@claude-opus-5-5]。
```

## 安装

需要 Obsidian 1.8.7 或更高版本，支持桌面端和移动端。

Rakkan 已上架 Obsidian [社区插件](https://community.obsidian.md/plugins/rakkan)。在「设置 → 第三方插件」中点 **浏览**，搜索「Rakkan」，然后点 **安装** 和 **启用**。

**手动安装**。从[最新版本](https://github.com/Kivisolipse/Rakkan/releases/latest)下载 `main.js`、`manifest.json`、`styles.css`，放入 `<库>/.obsidian/plugins/rakkan/`，然后在「设置 → 第三方插件」中启用 Rakkan。

## 隐私

Rakkan 不发出任何网络请求，也不收集任何数据。

- **剪贴板**：只在你运行「粘贴为 AI 生成」「粘贴为引用」「粘贴修改」时读取剪贴板；复制时，放进剪贴板的是去掉标记的文字。
- **库**：读取库里的笔记，只用于忽略标记的搜索，以及你运行「从整个库中移除标记」「从署名存档恢复标记」时逐篇改写。移除时在库根目录写入 `rakkan-authorship.json`，只记标记的位置，不含正文。字迹会加载你放进或导入库里的字体文件；字体下载链接在浏览器中打开。
- **字体**：只在你于电脑上打开「选择字体」时读取已安装字体的名称；「复制为 CSS 片段」把字迹设置放进剪贴板。
- **PDF**：在桌面端，「导出为 PDF」与 Obsidian 自带的导出 PDF 一样通过 Electron 打印，文件保存到你在保存对话框中选择的位置，可能位于库外。

## 开发

```bash
npm install
npm test
npm run build   # 生成 main.js
npm run demo    # 构建并安装到 demo-vault/
npm run fuzz    # 完整长度的性质测试
```

除单元测试外，还有一套基于性质的模糊测试，用 Rakkan 和 Markdown 语法拼出的随机文本检查解析、签名、引用和澄清引文：共 16 个性质，发版前每个跑 10 万次。

## 许可

[MIT](LICENSE)。灵感来自 iA Writer 的 Authorship。打包了 PJ Eby 的 [monkey-around](https://github.com/pjeby/monkey-around)（ISC 许可）。
