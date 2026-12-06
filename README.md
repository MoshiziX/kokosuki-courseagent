# KoKoSuKi CourseAgent

<p align="center">
  <img src="assets/logo.png" width="140" alt="KoKoSuKi CourseAgent">
</p>

> 本地网课自动化助手：跟着视频进度自动翻页，遇到测验用**你自己的模型**作答，
> 只点「暂时保存」，**不会自动提交，以免被你的LLM坑害**。

一个零依赖的本地脚本，用 Node.js 内置的 WebSocket 直连浏览器调试协议（CDP），
不需要安装 Playwright / Selenium，也不上传任何数据。

## 功能

- 监测 `<video>` 播放进度，播完自动点「下一节 / 下一页 / 继续学习」
- 视频被暂停会自动续播；底部找不到按钮时会滚动再找
- 自动识别单选题、多选题、判断题、简答题
- 调用**本地 Ollama 或任意 OpenAI 兼容接口**生成答案并填入
- 只点「暂时保存 / 保存草稿 / 暂存」，对「提交 / 交卷」有硬性屏蔽
- 支持跨域 iframe（播放器、测验嵌在别的域名里也能处理）
- 遇到特殊弹窗时，可让模型从候选按钮里选择（带安全约束）
- 全流程日志写入 `logs/bot.log`

> 当前已适配：**超星 / 泛雅（smartcourse）**。其他平台适配层规划中，见「平台支持」。

## 截图

![demo](docs/demo.png)

控制台：

![console](docs/console.png)

## 环境要求

- Windows 10/11
- Node.js 18+（[下载](https://nodejs.org)）
- Edge 或 Chrome 浏览器
- 可调用模型：
  - 本地 [Ollama](https://ollama.com)，推荐 `qwen3.5:9b`
  - 任意 OpenAI 兼容 API（DeepSeek、通义、智谱、硅基流动、OpenAI 等）

## 快速开始

### 方式一：控制台（推荐）

1. 安装 Node.js 18+
2. 双击 `启动控制台.bat`，浏览器会自动打开 `http://127.0.0.1:8788`
3. 在左侧选择模型（Ollama 或 OpenAI 兼容），点「测试连接」确认可用
4. 点「保存配置」→「打开浏览器」
5. 在专用浏览器窗口里登录网课平台，打开课程页面
6. 回到控制台点「开始监测」，右侧看实时日志

### 方式二：命令行

1. 安装 Node.js 18+
2. 双击 `启动刷课.bat`
3. 选择 `1`（普通模式），会打开一个**专用浏览器窗口**
4. 在这个窗口里登录网课平台，打开课程页面
5. 回到黑色命令行窗口按 **回车**，开始自动学习
6. 想停止按 `Ctrl + C`；日志在 `logs\bot.log`

> 登录状态保存在 `browser_profile\`，下次不用重新登录。
> 这个目录已被 `.gitignore` 排除，不会被提交。

## 命令行用法

```bat
:: 连接已经开着调试端口的浏览器
node brush_bot.js run --cdp http://127.0.0.1:9222

:: 直接用 URL 启动并监测（登录态保存在 browser_profile 里）
node brush_bot.js run --url https://课程地址

:: 强制指定平台适配器（URL 识别不出来时）
node brush_bot.js run --cdp http://127.0.0.1:9222 --adapter chaoxing

:: 只扫描页面结构（适配新平台时用）
node brush_bot.js scan --cdp http://127.0.0.1:9222 --match studentstudy

:: 测试模型
node brush_bot.js ask "1+1=?"
```

## 模型配置

复制 `config.example.json` 为 `config.json`，按需修改：

```json
{
  "provider": "ollama",
  "ollamaUrl": "http://127.0.0.1:11434",
  "baseUrl": "https://api.openai.com/v1",
  "apiKey": "",
  "model": "qwen3.5:9b",
  "think": false,
  "port": 9222
}
```

- **本地 Ollama**：`"provider": "ollama"`，填 `ollamaUrl` 和 `model`
- **云端 / 兼容接口**：`"provider": "openai"`，填 `baseUrl`、`apiKey`、`model`
- `think`：是否开启模型思考。默认 `false`，答题更快；追求准确率可设 `true`
- 不创建 `config.json` 时使用默认值（本地 `qwen3.5:9b`）

也可以直接用环境变量覆盖：`PROVIDER`、`OLLAMA_URL`、`OLLAMA_MODEL`、`QWEN_THINK=1`。

## 只刷课模式（无需 AI）

没有本地模型、也不想用云端 API 的用户也能用：

- **控制台**：勾选「只刷课，不做题（无需模型）」→ 保存配置 → 开始监测
- **命令行**：配置文件写 `"answer": false`，或加参数 `--no-answer`
- **行为**：视频照常监测、自动翻页、暂停续播；遇到测验**只跳过**，不填答案、不提交
- 全程不调用任何模型、不联网

> 注意：跳过的测验任务点不会被完成，需要你之后自己处理（或者换回答题模式）。

## 项目结构

```
core/
  cdp.js        # Chrome DevTools Protocol 客户端（零依赖）
  browser.js    # 启动/连接浏览器、页面选择、iframe 附加
  extract.js    # 通用页面提取脚本 + 适配器片段注入
  agent.js      # 主循环：视频监测 / 答题 / 暂存 / 翻页
  safety.js     # 危险按钮与翻页优先级规则
  util.js       # 日志、sleep、JSON 提取
adapters/
  chaoxing.js   # 超星/泛雅
  generic.js    # 通用兜底
providers/
  index.js      # Ollama / OpenAI 兼容接口
brush_bot.js    # CLI 入口
server.js       # 本地控制台服务
ui.html         # 控制台界面
```

新增平台：在 `adapters/` 加一个文件，导出
`{ id, name, match(url), popupNextSelector, extractExtra }`，
再在 `adapters/index.js` 里注册即可，核心代码不用动。

## 平台支持

| 平台 | 状态 |
| --- | --- |
| 超星 / 泛雅（smartcourse） | ✅ 已适配（视频、章节测验、任务点弹窗、简答题） |
| 学习通 Web | ⏳ 待验证 |
| 智慧树 | ⏳ 规划中 |
| 中国大学 MOOC | ⏳ 规划中 |
| 其他 | 可用 `启动扫描.bat` 导出页面结构后适配 |

如果脚本在你的平台上没识别到视频或题目，运行 `启动扫描.bat`，
把 `logs\scan_*.json` 交给开发者即可按页面结构适配。

## 安全说明

- 代码对「提交 / 交卷 / 上传」有硬性过滤，**不会自动提交**
- 遇到与提交相关的弹窗，只允许点「取消 / 关闭 / 返回」
- 答案由模型生成，**正确率取决于你的模型**，重要考试请自行核对
- 解析出的答案只写入草稿，是否提交由你决定

## 常见问题

**双击 bat 乱码？**
bat 文件是纯 ASCII + UTF-8 控制台输出，中文由 Node 打印，正常不会乱码。

**提示找不到 Node.js？**
安装 Node.js 后重开命令行；或在本机创建 `config.local.bat` 写入 `set "NODE=你的node路径"`（该文件已被 gitignore）。

**视频识别不到？**
部分平台的播放器在 iframe 或 canvas 里。运行 `启动扫描.bat` 导出结构后再适配。

**点了「开始监测」一直没反应？**
先确认浏览器当前标签是**课程学习页**（地址里含 `studentstudy`），而不是首页/门户。
控制台的「目标页面关键词」留空时会自动选择学习页；多标签时建议填 `studentstudy`。

**测验答案没写进去？**
确认页面确实出现了题目；若模型接口报错，检查 `config.json` 和网络。

**平台提示“今日任务点已达上限”？**
这是平台自己的限制，脚本无法绕过，请次日再继续。

## 开发计划

- [x] 拆分 `core/` + `adapters/` + `providers/` 架构
- [ ] 多平台适配器（智慧树、中国大学 MOOC 等）
- [x] 本地网页控制台（`启动控制台.bat`：选模型、看实时日志、一键开始）
- [ ] Electron 桌面打包

## 免责声明

本项目仅供**学习与自动化技术研究**使用。使用本工具可能违反所在网课平台的服务条款，
可能导致账号受限、成绩作废等后果。请在遵守平台规则和学校规定的前提下使用，
一切风险与后果由使用者自行承担。

## License

[MIT](LICENSE)
