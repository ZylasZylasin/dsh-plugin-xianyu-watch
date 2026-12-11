# dsh-plugin-xianyu-watch

<p align="center"><img src="docs/images/xianyu-watch-settings.webp" width="860" alt="闲鱼消息值守：扫码登录、消息通道状态与投递目标选择"><br><sub>闲鱼消息值守：扫码登录、消息通道状态与投递目标选择</sub></p>


> 作者：Zylas ｜ GitHub：https://github.com/ZylasZylasin ｜ 个人站：https://www.zzoppi.top

版本：0.1.1 ｜ 许可证：MIT

DeepSeek Harness（DSH）插件：盯闲鱼买家消息，出现新消息就推到你指定的 DSH 会话并唤醒里面的 AI。

**协议直连，不依赖浏览器。** 扫码登录的二维码由插件自己在「设置 → 闲鱼消息值守」里渲染，手机闲鱼 App 扫一下即可；消息走闲鱼 IM 的 WebSocket 推送，不是轮询截图。

## 为什么不用浏览器自动化

闲鱼网页版本身不做消息推送，而用 Playwright 之类的浏览器去盯页面有两条死路：有头会弹出常驻窗口，无头会被判定「非法访问 / 请使用正常浏览器访问闲鱼」。所以本项目直接走闲鱼网页版自己用的那套协议：

| 环节 | 接口 |
| --- | --- |
| 生成二维码 | `passport.qr.generate()` → `codeContent` + `(t, ck)` |
| 轮询扫码结果 | `passport.qr.query({ t, ck })` → `CONFIRMED` 后取 Cookie |
| 消息通道 | `mtop.im.getLoginToken()` → `wsClientIm.connect()` → `im.auth.register({ token })` |
| 收消息 | IM 同步推送，Base64 + MessagePack 解码后取正文 |

结果是：没有浏览器窗口、没有轮询截图、没有整页文本差分的噪声。

## 功能

- 扫码登录，二维码在 DSH 设置页里直接显示
- 新买家消息推送到一个或多个 DSH 会话，并唤醒其中的 AI
- 投递方式二选一：**正常发送**（等当前轮结束）或 **插话**（进当前轮的下一个步骤）
- 自己发出的消息会被自动过滤，不会自己跟自己对话
- 待投队列带重试与去重，目标会话暂时不可用时不会丢消息

## 安装

需要 DSH 0.2.2 或更高版本，Node.js 22 或更高版本。

不想克隆仓库的话，可以直接下载 [最新发布包](https://github.com/ZylasZylasin/dsh-plugin-xianyu-watch/releases/latest)，解压后在 DSH 里按同样方式添加即可。

```bash
# 1. 取得代码并安装依赖
git clone https://github.com/ZylasZylasin/dsh-plugin-xianyu-watch.git
cd dsh-plugin-xianyu-watch
npm install

# 2. 在 DSH 里安装本目录
#    DSH → 插件 → 添加插件 → 选择上面这个目录（本地目录安装）
```

安装完成后重启一次 DSH（插件新增了客户端模块 `settings.section`，需要重启才会加载）。

## 使用

1. 打开 **设置 → 闲鱼消息值守**，点「生成登录二维码」，用手机闲鱼 App 扫码并确认。
2. 在会话列表里勾选你想接收消息的会话，点「保存选择」。可以勾多个，一条消息会同时推给它们。
3. 之后买家发来消息就会自动推进来。

目标会话可以随时在面板里改，不会写死。列表只显示**当前打开着的会话**；想给某个已关闭的会话投递，先在 DSH 里打开它。

### 投递方式

| 方式 | 值 | 行为 |
| --- | --- | --- |
| 正常发送（默认） | `followup` | 排队成一个独立 turn 并唤醒会话。目标正忙时压到 next-turn，等当前这一轮跑完才读到。 |
| 插话 | `steer` | 走宿主 next-step 通道，进目标会话当前轮的下一个步骤，不用等本轮结束。 |

在面板上点按钮切换，或让 AI 调用工具切换。

## 工具

插件注册一个模型侧工具 `xianyu_watch`，用 `action` 选择行为：

| action | 作用 |
| --- | --- |
| `bind` | 把当前会话加入投递目标 |
| `unbind` | 把当前会话移出投递目标 |
| `mode` | 读/设默认投递方式（`steer` / `followup`） |
| `status` | 登录态、消息通道状态、待投队列、最近推送 |
| `login` | 生成一张新的登录二维码 |
| `logout` | 退出登录并清除本地凭证 |
| `test` | 走一遍完整投递链路 |
| `clearPending` | 清空待投队列 |

## HTTP 接口

挂在 `/plugins/dsh-xianyu-watch/` 下，变更类请求只接受同源或本机回环：

- `GET /login/qr.png`：当前二维码（PNG），设置页直接引用
- `GET /login/status`：登录态快照，并驱动一次扫码状态查询
- `GET /state`：完整状态
- `GET /sessions`：可选会话列表
- `POST /inbound`，body `{"text":"...","mode":"steer"}`：外部脚本手动喂一条
- `POST /action`：`qr` / `logout` / `im` / `targets` / `bind` / `unbind` / `mode` / `clearPending`

## 安全与隐私

- 登录凭证（Cookie）保存在 `$DSH_HOME/xianyu-watch/state.json`，**是明文**，等价于账号密码。不需要时请在面板点「退出登录」清除。
- 插件**只收不发**：不会自动回复买家，也不会改动闲鱼侧任何状态。
- 所有消息仅在本机处理，不上传任何第三方服务。

## 已知限制

- 依赖 `goofish-client`（非官方协议实现，GPL-3.0）。闲鱼接口变动时可能失效，需跟进上游。
- 只支持中文闲鱼账号的扫码登录流程，账号密码登录未实现。
- 会话列表只列当前打开着的会话（原因见下文「设计取舍」）。
- 消息正文按协议字段解析，图片、表情、卡片类消息只能取到文本部分。

## 设计取舍

`sessions.list()` 只用内存里的活会话，毫秒级返回。**没有**改用 `sessionQuery.listSessions()` 去拉全部落盘会话：实测它会同步读几十个会话文件，把宿主事件循环整个卡死（120 秒无返回，连 `Promise.race` 的超时定时器都跑不起来），表现为面板转圈、消息也不处理。宁可少列几个会话，也不能拖垮宿主。

会话标题来自 `sessionQuery.readTitleSnapshots()`：session header 里没有 title 字段，`sessionTitle.get()` 会抛 `session.snapshotEvents is not a function`。该接口一次塞 10 个 id 会卡住，所以按 2 个一批、每条带 4 秒超时、每条之间让出事件循环。

## 开发

```bash
npm test        # 单元测试：消息方向判定、协议字段解析、ID 归一化
```

测试里用的是编造的账号 ID，不包含任何真实账号信息。消息方向判定只依赖运行时识别出的「当前登录账号」，不写死任何账号、昵称或买家 ID。

## 许可证

MIT，见 [LICENSE](LICENSE)。

第三方组件与许可证声明见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。

## 关于作者

- GitHub：https://github.com/ZylasZylasin
- 个人站：https://www.zzoppi.top
- 邮箱：zylas.zzoppi@outlook.com

---

> 本项目与闲鱼、阿里巴巴集团无任何关联。非官方实现仅供学习研究，使用风险自负，请遵守平台服务条款。
