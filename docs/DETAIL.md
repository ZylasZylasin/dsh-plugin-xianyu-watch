# 闲鱼消息值守

盯闲鱼买家消息：出现新消息就推到你勾选的 DSH 会话，并唤醒里面的 AI。

**协议直连，不依赖任何浏览器。** 扫码登录的二维码由插件自己在「设置 → 闲鱼消息值守」里渲染，手机闲鱼 App 扫一下即可。

## 为什么不用浏览器

闲鱼网页版本身不做消息推送，而用浏览器（Playwright 之类）去盯页面有两条死路：有头会弹常驻窗口，无头会被判定「非法访问 / 请使用正常浏览器访问闲鱼」。所以这里走官方页面用的同一套协议：

| 环节 | 接口 |
| --- | --- |
| 生成二维码 | `passport.qr.generate()` → `codeContent` + `(t, ck)` |
| 轮询扫码结果 | `passport.qr.query({ t, ck })` → `CONFIRMED` 后取 Cookie |
| 消息通道 | `mtop.im.getLoginToken()` → `wsClientIm.connect()` → `im.auth.register({ token })` |
| 维持推送 | `im.auth.getSyncStatus()` 保活 + `ackDiff()` 推进游标 |
| 收消息 | 同步推送包 → Base64 → MessagePack 解码后取正文与发送者 |

结果是：没有浏览器窗口、没有轮询截图、没有整页文本差分的噪声。

## 用法

1. 打开 **设置 → 闲鱼消息值守**，点「生成登录二维码」，用手机闲鱼 App 扫码并确认。
2. 在会话列表里勾选一个或多个目标会话，点「保存选择」。也可以在目标会话里对 AI 说「把闲鱼消息绑到这个会话」，它会调用 `xianyu_watch` 工具把这个会话追加进列表。
3. 之后买家发来消息就会推给你勾选的所有会话。

登录凭证存在 `$DSH_HOME/xianyu-watch/state.json`（明文）。它等价于账号登录凭证，请当成密码对待；不需要时在面板里点「退出登录」清除。

## 消息方向

闲鱼 IM 会把自己发出去的消息也推下来。插件从推送包里解出 `senderId`，与当前登录账号比对：

- 发送者等于当前账号 → 自己发的，跳过
- 发送者不等于当前账号 → 别人发的，推送
- 认不出发送者 → 照常推送（宁可多推一条，也不吞掉买家的消息）

判据只依赖运行时识别出的当前账号，不写死任何账号、昵称或买家 ID。

## 投递方式：插话 / 正常发送

| 方式 | 值 | 行为 |
| --- | --- | --- |
| **正常发送**（默认） | `followup` | 排队成一个独立 turn 并唤醒会话。目标正忙时压到 next-turn，等当前这一轮跑完才读到。 |
| **插话** | `steer` | 走宿主 next-step 通道，进目标会话当前轮的下一个 step 边界，不用等本轮结束。 |

设置方式：面板上的按钮、`xianyu_watch` `action=mode` `value=steer|followup`，或 HTTP `POST /action {"action":"mode","value":"steer"}`。

宿主不支持 `steer` 时会如实回落成 `followup`，并在返回值的 `channels` 里标成 `followup:no-steer` / `followup:steer-error`，不会假装插话成功。

## 工具

`xianyu_watch`，用 `action` 选择：

| action | 作用 |
| --- | --- |
| `bind` / `unbind` | 把当前会话加入 / 移出投递目标 |
| `mode` | 读/设默认投递方式 |
| `status` | 登录态、消息通道状态、待投队列、最近推送 |
| `login` | 生成一张新的登录二维码 |
| `logout` | 退出登录并清除本地凭证 |
| `test` | 走一遍完整投递链路 |
| `clearPending` | 清空待投队列 |

## HTTP 接口

- `GET /login/qr.png`：当前二维码（PNG），面板直接引用。
- `GET /login/status`：登录态快照，并驱动一次扫码状态查询。
- `GET /state`：完整状态。
- `GET /sessions`：可选会话列表（只含当前打开着的会话）。
- `POST /inbound`，body `{"text":"...","mode":"steer"}`：外部脚本手动喂一条（走同一套去重/队列/投递）。
- `POST /action`：`qr` / `logout` / `im` / `targets` / `bind` / `unbind` / `mode` / `clearPending`。

## 已知限制

- **只收不发**：不会替你回复买家。发送方向是另一件事，目前没有实现。
- 依赖 `goofish-client`（非官方实现，GPL-3.0）。闲鱼接口变动时可能失效，需要跟进上游。
- 消息字段解析按几个已知版本做了兼容，但不同版本可能有差异；认不出文本的消息只留原始样本供排障，不会硬推一条 JSON 给你。
- 目标会话是**可多选的列表**（设置页勾选，随时改，不写死）：一条消息会同时投给所有勾选的会话，每个目标各自重试、各自结算投递方式。
- **会话列表只显示当前打开着的会话**。想给某个已关闭的会话投递，先在 DSH 里打开它，它就会出现在列表里。原因见下节。

## 设计取舍

会话列表只用 `sessions.list()`（内存里的活会话，毫秒级）。**没有**改用 `sessionQuery.listSessions()` 去拉全部落盘会话：实测它会同步读几十个会话文件，把宿主事件循环整个卡死（120 秒无返回，连 `Promise.race` 的超时定时器都跑不起来），表现为面板转圈、消息也不处理。宁可少列几个会话，也不能拖垮宿主。

会话标题来自 `sessionQuery.readTitleSnapshots()`：session header 里没有 title 字段，`sessionTitle.get()` 会抛 `session.snapshotEvents is not a function`。该接口一次塞 10 个 id 会卡住，所以按 2 个一批、每条带 4 秒超时、每条之间让出事件循环。

已勾选但暂时不在列表里的会话会强制补进列表，不会因为刷新而丢失目标。
