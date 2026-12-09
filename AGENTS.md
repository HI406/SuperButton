# AGENTS.md — SuperButton 管理端开发指导手册

> 本文件是后续 Agent 开发 / 维护「SuperButton 管理端」的依据。目标是复刻已停运的微信小程序 SuperButtonS 的管理端功能。
> 先读完本文件和同目录 `PROTOCOL.md`（协议规范全文）再动手。
> 最后更新：2026-12-09。管理端 Web 版开发基本完成，当前版本 `v8`。

## 1. 项目目标、硬约束与当前状态

- **复刻对象**：微信小程序 SuperButtonS（appid `wx02aee23f34dd55d7`），管理「重大决策按钮 SuperButton」——蓝牙工业急停按钮，8 位编码器旋钮 = 8 个档位，每档可录一组按键（宏）。
- **硬约束（用户原话意图，不可违背）**：
  1. **不改设备 SoC 固件**，只做 GATT 读写与小程序逻辑复刻；
  2. **按键链路零第三方程序**：按下按钮直接发键，电脑/手机上不装任何监听外挂——这由设备的标准 BLE HID 身份保证，管理端只负责写配置，**绝不参与按键转发**；
  3. 管理端要「优雅」：优先免安装形态（网页/Web Bluetooth），像原厂一样打开就连。
- **当前状态（2026-12-09）**：
  - `web/` 下的纯前端管理端已完成：读取 / 编辑 / 写入 / 备份恢复 / 导入导出 / 响应式 / PWA / 三态主题。
  - 真机读取已验证：8 档配置与电量可读，编解码往返一致；写入流程已实现，最终写入验收按 §9 执行。
  - 物理旋钮 → 界面旋钮同步：**已调查并放弃**。只读诊断未发现 FFE1 随旋钮档位变化（见 §2、§7），不再投入开发。
  - 当前通过 Cloudflare Pages 从 GitHub 自动部署，测试站点 `https://superbutton.surl.vip`；本地静态服务已停用。Web Bluetooth 必须在 HTTPS 或 localhost 下使用。

## 2. 设备事实（均已实测）

- 名称 `SuperButton`，MAC `AA:BB:CC:DD:EE:FF`（Windows 侧设备名形如 `BluetoothLE#BluetoothLE<adapter-mac>-<device-mac>`；公开版已脱敏）。
- 电池服务 0x180F 可读（配对时 47%，2026-12-09 真机读取 54%）。
- **7 个 GATT 服务**：0x1800 GAP、0x1801 GATT、0x180A DIS（字段全是占位字面值，如 Model="Model Number"）、0x180F Battery、0x1813 ScanParams、0x1812 HID（被 Windows HID 栈占用，AccessDenied）、**0xFFE0 厂商自定义**。
- **配置通道 = 服务 0xFFE0 / 特征 0xFFE1**，属性 Read + Write + Notify。CCCD(Notify) 写入被 Windows 拒绝（HRESULT `0x80650080`）——**不阻塞**：原厂小程序也只用 read/write 轮询，不用 notify。
- FFE1 空闲时读值样例：`00 01 02 03 04 05 06 07 08 09 00 01 02 03 04 05 06 07 08 09`（20 字节）。
- **旋钮位置不通过 FFE1 暴露**：2026-12-09 在安卓 Chrome 上做只读诊断（FFE1 Notify + 700ms 轮询 `readValue()`），把物理旋钮依次拧到 1~8 档，读数没有变化。因此「物理旋钮 → 界面旋钮」同步已放弃；不要再用 FFE1 尝试读取档位。若未来要重新调查，只能从 HID Report Map / HCI 日志等方向入手。
- **连接/广播特性**：设备只在按下按钮后的几秒内广播；Windows Chrome 读完配置后容易快速断开，安卓 Chrome 的 GATT 连接可以长期保持。管理端已实现已授权设备复用、唤醒重连与全量扫描，减轻该限制。
- **互斥**：HID 栈与配置连接互斥——Windows 已连接 HID 时，另一中心（小程序/管理端）会连不上或读写失败；小程序文档亦提到「集成与小程序同时连接会互斥」。开发测试时需处理（断开 HID 或重试）。
- 原厂流程：扫描过滤 `name=="SuperButton"` → 连接 → 1 秒后自动 `get_keys_from_btn()` 下载配置。

## 3. 协议规范（全文见 `PROTOCOL.md`，此处为速查）

- 命令帧：**写 20 字节到 FFE1，随后 read 回 20 字节**；`byte[0]=read_data_type`（命令），`byte[1]=ble_data_index`（偏移），其余补 0。
- **下载（设备→管理端）**：写 `[108, index, 0…]` → 读回 20 字节流片段 → `index += 20` 循环，直到片段中出现 `102`。
- **上传（管理端→设备）**：构造配置流（`100` 开头、`102` 结尾），按 20 字节分片 write，每片后跟一次 read，片间隔 ~100ms；失败时命令归 0。
- **配置流结构**：`100 | 8×(101, len, 组数据) | 102`，101 = 档位开始，len = 组数据字节数（含多条目时的尾部 `0`）。
- **组内编码**：普通键 = HID usage 1 字节（30='1'、40=Enter、44=Space、62=F5、76=Del、78=PageDown、79=→…）；组合键 = `107 + 修饰(103=Ctrl/104=Shift/105=Alt/106=Win) + 键码… + 1`（1=组合结束）；`0` = 多条目分隔；组内条目数≠1 时末尾补 `0`。
- 当前用户设备真机读回的组合键使用 **107 包裹格式**（Ctrl+S / Ctrl+C / Win+V / Ctrl+→ 均已正确解码），可认为该格式是当前固件的主格式；`PROTOCOL.md` §4 中不带 107 的出厂样例可能是旧版本差异。
- 每档键数上限 **6**（小程序 `macro_key_max=6` 强制）。
- 延迟条目：`{k, v, c:107}`，秒→`100*x`、毫秒→`x/10`（编码细节未在设备上实测，见 §8）。
- `macEnabled`、`keyset.timeset` 只是小程序本地存储，**不下发设备**。
- 出厂默认流样例与解码结果在 `PROTOCOL.md` §4，可作为编解码单元测试的固定用例。

## 4. 已有资产（工作目录 `E:\Downloads\docker_compose\SuperButton`）

### 4.1 管理端 Web 版（主交付物）

- `web/index.html` —— 页面结构：设备栏、左右档位卡片、中央实物图 + 旋钮刻度、编辑面板、帮助/备份/写入/诊断弹窗、三态主题切换控件。
- `web/styles.css` —— 深色 token、`html[data-theme="light"]` 浅色覆盖、响应式布局、旋钮指针、主题控件、诊断面板样式。
- `web/app.js` —— 交互与状态：档位渲染、按键/组合键编辑、连接/读取/写入流程、备份/导入导出、三态主题、只读旋钮诊断、PWA 安装提示。
- `web/protocol.js` —— 协议层：HID 键库、配置流编解码、`BleTransport`（connect / download / upload / reset / readRaw / startNotifications）。
- `web/theme-init.js` —— 首帧前读取主题偏好并写入 `html[data-theme]`，避免深浅色闪烁。
- `web/sw.js` —— Service Worker：应用外壳预缓存、离线打开；`CACHE_NAME` 与 `APP_SHELL` 版本必须与 index 的查询串一致。
- `web/manifest.webmanifest`、`web/assets/` —— PWA 清单、图标、按钮正面图（720 / 360 WebP）。
- 部署：Cloudflare Pages 项目 `superbutton`（`https://superbutton-dsn.pages.dev`），连接 GitHub `HI406/SuperButton`，生产分支 `main`，构建命令留空、输出目录 `web`，自定义域名 `https://superbutton.surl.vip`；推送 `main` 自动部署。

### 4.2 协议参考与逆向资产

- `PROTOCOL.md` —— 协议规范全文（本手册 §3 的展开）。
- `applet_unpacked/SuperButtonS/` —— 小程序解包产物 16 文件；**协议参考实现**：`app-service.js`（行 123 起，单行压缩代码，函数名 `btn_to_wx` 编解码、`get_superbutton_keys` 读命令、`sendSettingToBLE` 分片写、`macro_btn_save_tap` 保存入口、`delay_add` 延迟）。对照 `pages/index/index.appservice.js` 行 63 同款代码。
- `decrypt_unpack.ps1` / `unpack2.ps1` / `inspect_dec.ps1` —— V1MMWX 解密与解包（appid `wx02aee23f34dd55d7`，结构：fileCount@0x0E，条目@0x12 起 nameLen4+name+offset4+size4，数据区 565 起）。
- `gatt_enum*.ps1`、`ble_read*.ps1`、`ble_scan*.ps1`、`find_appid.ps1`、`extract_ble*.ps1` —— 枚举/读值/扫描/解包辅助脚本。
- 小程序原包：`%APPDATA%\Tencent\xwechat\radium\users\<user-id>\applet\packages\wx02aee23f34dd55d7\11\__APP__.wxapkg`（385631 字节，V1MMWX 加密；路径中的用户 ID 已脱敏）。

## 5. 环境与工具链教训（踩过的坑，务必遵守）

- **网络**：出站走代理 `http://<proxy-host>:7890`（公开版已脱敏），规约见 `~/.dsh/AGENTS.md`（同目标最多重试 1 次，失败即报告）。
  - **沙箱内 `Invoke-WebRequest` / `curl.exe` / `git` 全部网络失败**（TLS「基础连接已经关闭」、`SEC_E_NO_CREDENTIALS`）；**`run_code` 程序内的 `fetch` 可用**（走 dsh-plugin-proxy）——网络请求一律用它。
  - pip 安装曾两次超时（默认 PyPI 与阿里镜像均 300s+ 无输出），不依赖 pip 安装新包；PowerShell/.NET 自带能力优先。
- **PowerShell**：跑 WinRT GATT 脚本用 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File xxx.ps1`（PS 5.1）；
  - PS 5.1 **不能** `Register-ObjectEvent` 订阅 WinRT 事件，委托类型 `[..ReceivedEventHandler]` 也解析失败；
  - AsTask 泛型取法：`([System.WindowsRuntimeSystemExtensions].GetMethods() | ? { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*' -and $_.GetParameters()[0].ParameterType.Name -notlike '*WithProgress*' })[0]`；
  - **inline `-Command` 里的 `$` 会被外层吃掉** → 一律写成 `.ps1` 文件再 `-File` 执行。
- **不要用 `Get-PnpDevice`**：非管理员报「拒绝访问 HRESULT 0x80041003」。
- **Web Bluetooth 运行前提**：必须 HTTPS 或 localhost，且由用户手势触发 `requestDevice()`。安卓手机访问局域网 `http://192.168.x.x:8765` **不能**调用蓝牙，手机测试必须走 HTTPS 域名（当前为 `https://superbutton.surl.vip`）。
- **DNS 与旧 Service Worker**：测试域名曾指向局域网反代时，本机 DNS 可能仍缓存或重写为内网 IP；Cloudflare Pages 上线后如本机仍解析到内网地址，浏览器会继续命中旧 Service Worker。需清理本地 DNS 重写/缓存或改用公共 DNS，并刷新页面两次。
- **静态文件与 Service Worker 版本**：修改 `web/` 下任何被缓存的文件后，必须同时：
  1. 把 `index.html` 中对应的 `styles.css?v=N`、`app.js?v=N`、`protocol.js?v=N`、`theme-init.js?v=N` 升到新版本号；
  2. 把 `sw.js` 的 `CACHE_NAME` 与 `APP_SHELL` 中的版本号一起升级。
  否则 Service Worker 会继续返回旧文件，表现为「改了代码但页面没变化」。当前版本 **v8**；手机如仍显示旧界面，刷新一次等待 SW 升级，再刷新一次。
- **深浅色主题**：`html[data-theme="dark|light"]` 决定实际主题，`data-theme-mode="system|light|dark"` 记录用户偏好；偏好存 `localStorage['superbutton.theme.v1']`；`theme-init.js` 在样式表前执行以避免闪烁，`app.js` 监听 `matchMedia('(prefers-color-scheme: dark)')` 并在跟随系统时切换，同时更新 `meta[name="theme-color"]`。
- **旋钮照片与指针**：`assets/superbutton-front.webp`（720×857）与 `-360.webp` 中原来的白色指示线已擦除；界面指针是 `.knob-pointer` 覆盖层，不是旋转整张照片。指针右端固定在旋钮圆心，档位 1→8 对应旋转 `0°→180°`（每档 `180/7°`），过渡 0.5s。不要再用切图旋转的方案。
- **PWA 缓存策略**：导航请求网络优先，静态资源缓存优先并后台更新；改动后按上面的版本流程操作。

## 6. 用户的 8 档实际配置（2026-12-09 真机读回，写入用例 / 验收基准）

| 档位 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 |
|---|---|---|---|---|---|---|---|---|
| 按键 | Ctrl+S | Ctrl+C | Win+V | Enter | F5 | Ctrl+→ | Page Down | Space |

- 该表是真机当前实际读回的配置，电量 54%；原始流 48 字节，编解码往返一致。
- 2018 年出厂默认不同，见 `PROTOCOL.md` §4。
- 早期目标表中档位 6 记为「→」，真机实际为「Ctrl+→」；**写前必须先完整读取并备份当前流**，以设备实际读出的内容为准。

## 7. 管理端实现与推荐方案

- **技术栈**：纯前端 Web Bluetooth（Chrome / Edge / Opera，桌面与安卓），服务 `0xFFE0` / 特征 `0xFFE1`；配置读写全部由 `web/protocol.js` 完成，页面不参与按键转发。
- **功能**：
  - 8 档卡片 + 中央实物图 / 旋钮刻度；点击档位或数字切换编辑对象，UI 指针同步旋转。
  - 普通键、组合键（修饰键 + 主键）、每档最多 6 键；按键分类标签与快速组合键。
  - 读取 / 写入 / 恢复此档 / 清空；写入前自动备份最近读取，写入后自动回读校验；断连时标记「待校验」。
  - 备份 / 恢复弹窗：本机最多 10 份，可导出 / 导入 JSON。
  - 响应式：桌面三栏（档位 1-4 / 设备 / 档位 5-8），≤1023px 单列 + 设备置顶，≤640px 双列档位卡片、≤380px 单列。
  - PWA：manifest + Service Worker + 图标，HTTPS 下可安装到安卓主屏。
  - 三态主题：跟随系统 / 浅色 / 深色，持久化并同步地址栏颜色。
  - 只读旋钮诊断：设备栏「旋钮诊断」，FFE1 通知 + 700ms 轮询，记录变化，可导出 JSON；已确认旋钮位置不暴露，功能保留用于未来排查。
- **部署形态**：
  - 当前（2026-12-09）：Cloudflare Pages 项目 `superbutton`，连接 GitHub 仓库 `HI406/SuperButton` 的生产分支 `main`，构建命令留空、构建输出目录 `web`；自定义域名 `https://superbutton.surl.vip`（SSL 已启用）。推送 `main` 后自动构建部署。本地静态服务已停止，仅在本地开发时临时启动。
  - 备选：Cloudflare Workers 托管静态资产（建议加 Basic Auth 防公网访客乱连按钮），同一份 `web/` 静态文件在 NAS 局域网留副本兜底；阿里云 ESA 可作国内备选（绑定自定义域名需 ICP 备案）。
  - 备选技术栈：C#/WinRT 桌面小工具、Python bleak（需先解决依赖安装）。
- **写入安全策略**：任何写操作前必须先完整读出并保存当前流到文件；首次写入测试建议只改一个档位；每次写入前后打印原始 hex，便于回滚与归档。
- **物理旋钮同步结论**：FFE1 在旋钮旋转时读数不变，Notify 也没有档位事件；因此不实现物理旋钮 → UI 联动，也不要为此修改固件。界面指针仅跟随用户在页面中选择的档位。

## 8. 遗留验证点

1. **上传分片后的 read 是否承载 ACK、失败如何表现**：当前实现把每片后的 read 当作消费触发/校验读取；原厂只 toast「上传失败!」。首次真机写入时需确认失败场景。
2. **延迟条目（c=107）的真实字节布局**：协议层有编解码，但 UI 尚未提供延迟添加入口，且未在设备上实测。
3. **HID 与配置连接互斥的断开/重连时序**：Windows 上读完容易断开，安卓 Chrome 可长期保持；Windows 测试时需处理系统 HID 占用。
4. **写入最终验收**：实现已包含备份、分片写入、回读校验与「待校验」状态；最终以真机写入 → 重新读取 → 按下按钮产生预期按键为准（见 §9）。

> 已关闭：组合键 107 包裹格式已由真机读回确认；物理旋钮 → UI 同步已放弃。

## 9. 验收标准

1. **读**：管理端连上设备，完整拉取配置流，解码出的 8 档与设备行为一致（已实测通过）。
2. **写**：修改某档 → 上传 → 重新读回校验一致 → 按下按钮在记事本/手机中产生预期按键；按 §8 第 4 条执行。
3. 全程无固件修改、无常驻监听进程，按键仍由系统 HID 原生处理。
4. 用户原始 8 档配置（§6）在任何测试后可一键恢复。
5. UI：桌面 / 手机、深色 / 浅色 / 跟随系统均正常；旋钮指针随页面选档旋转；PWA 可安装与离线打开。
6. 物理旋钮同步**不在验收范围内**（已放弃）。
