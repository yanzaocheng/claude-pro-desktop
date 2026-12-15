# Claude Pro Desktop

[下载 Windows x64 安装包](https://7bit-download-1253504520.cos.ap-guangzhou.myqcloud.com/claude-pro/Claude-Pro-Setup-0.1.10.exe) · [全部版本](https://github.com/yanzaocheng/claude-pro-desktop/releases) · [使用说明](https://7bit.fun/claude-pro#desktop) · [MIT](LICENSE)

Claude Pro Desktop 是 [claude-pro](https://github.com/yanzaocheng/copy-claude-code) 的独立图形客户端。选择一个本机项目，用自然语言描述任务，查看助手读取的文件、实际改动和测试结果。可以在同一窗口中管理多轮会话、编辑代码、查看 Git 差异，以及配置模型、技能、MCP 和项目记忆。

![Claude Pro Desktop 新会话界面，演示项目与示例输入](docs/desktop.png)

## 安装与第一次对话

1. 在 Windows x64 上下载并运行 **Claude-Pro-Setup-0.1.10.exe**。不需要提前安装 Node.js 或命令行版。使用 Git 功能时请安装 [Git for Windows](https://gitforwindows.org/)。`.blockmap` 是自动更新用的索引，无需手动下载。
2. 打开 **模型与供应商 → 添加供应商**，连接 7bit.fun 或其他兼容接口，填写自己的 API Key。使用模型的费用由所选服务商收取。
3. 点 **新会话**，选择你信任的项目和模型。第一次可以试试：「先帮我说明这个项目的入口和目录结构，不要修改文件。」
4. 已在使用命令行版？通过 **设置 → 从 claude-pro 导入 → 选择会话** 复制需要的历史记录。桌面版把数据保存在 `%APPDATA%\Claude Pro\data`，与命令行版分开存储，不会自动双向同步。

**权限与数据**：右侧工作区提供内嵌 PowerShell 终端（Ctrl + 反引号），不提供远程控制台。模型可以直接修改文件、运行本机命令和访问网络，不会逐项征求确认。请只打开可信项目，先备份或提交改动；文件检查点不能撤销任意命令的副作用。发送给模型的请求可能包含项目内容和工具输出。请勿将密钥、会话记录或本机配置提交到仓库。

**版本校验**：此安装包未使用 Windows Authenticode 签名。下载后可核对 GitHub Releases 中列出的 SHA-256。0.1.2 起，「设置 → 关于与更新」会检查官方更新源，使用内置 Ed25519 公钥验证发行清单，并用 SHA-512 校验安装包。早期版本需要先手动安装一次。

## 从源码运行

建议使用 Node.js 24、npm 和 Windows x64。本仓库为桌面版独立快照，不含原命令行入口和远程访问模块。

```sh
npm ci
npm start
```

```sh
npm test       # Node.js 单元测试
npm run e2e    # Electron、Playwright 和本地模拟模型
npm run dist   # 在 dist/ 下构建 Windows NSIS 安装包，不上传
```

开发运行默认使用与安装版相同的数据目录。测试自己改过的版本时，建议先给 `CPD_USER_DATA` 指定空目录。自行分发的派生版本还应更换应用 ID、名称、更新地址和验签公钥，避免与官方安装版或官方更新源冲突。

## 源码结构

- `electron/`：桌面主进程、受限的 preload 接口、后台内核进程和更新校验。
- `src/desktop/`：内部请求转发与历史记录导入。窗口通过 `app://` 和进程间消息访问会话，不需要单独启动本地网页服务器。
- `src/core/`、`src/session/`、`src/providers/`、`src/tools/`：Agent 循环、会话、供应商和工具。
- `src/web/`：用户界面、编辑器和工作区。`src/web/vendor/` 沿用[上游构建产物](https://github.com/yanzaocheng/copy-claude-code/tree/d40cd6553ce16947931d0b5ac32dc4bd8f490154/src/web/vendor)。

基于 [claude-pro 0.33.0](https://github.com/yanzaocheng/copy-claude-code/tree/d40cd6553ce16947931d0b5ac32dc4bd8f490154) 开发。项目代码按 [MIT 许可证](LICENSE) 开源，第三方依赖保留各自的许可证。
