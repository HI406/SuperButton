# SuperButton 蓝牙配置协议（从小程序逆出，读取链路经真机验证）

> 最后更新：2026-12-09。当前管理端 `v8` 已实现读取 / 写入 / 备份流程；物理旋钮档位不通过 FFE1 暴露（见 §5）。

来源：微信小程序 SuperButtonS（appid wx02aee23f34dd55d7）主包 __APP__.wxapkg（V1MMWX 加密，PBKDF2-SHA1(appid,'saltiest',1000) + AES-256-CBC 头1024B + XOR(appid[-2]) 体部），
解包产物：applet_unpacked/SuperButtonS/，核心逻辑在 app-service.js（单行压缩，Page 定义起于行 123）。

## 1. 连接
- 扫描过滤：设备本地名 == "SuperButton"（onBluetoothDeviceFound 里 name==a，a="SuperButton"）；Web 管理端使用 `namePrefix: 'SuperButton'` 或服务 `FFE0` 过滤，找不到时可全量扫描。
- 服务：0000FFE0，特征：0000FFE1（characteristicId = serviceId.replace("0000FFE0","0000FFE1")，实际取 characteristics[0].uuid）
- 连接成功 1s 后自动 get_keys_from_btn() 下载配置到手机
- 设备只在按下按钮后的几秒内广播；Windows Chrome 读完配置后容易快速断开，安卓 Chrome 的 GATT 连接可长期保持。管理端已实现已授权设备复用、唤醒重连与全量扫描。
- 与 Windows HID 栈互斥（同一时刻只有一个中心可连，实测 Windows 连接时小程序连接会失败）；配置时建议避开系统 HID 占用。

## 2. 命令帧（写 20 字节到 FFE1，随后 read 回 20 字节）
- byte[0] = 命令类型 read_data_type，byte[1] = 偏移 ble_data_index，其余 0
- 108 ('l') = 下载配置（设备→手机）：
    手机写 [108, index, 0...] → 设备回 20 字节流片段 → index+=20 → 继续，直到片段中出现 102 ('f')
- 100 ('d') = 上传配置（手机→设备）：流以 100 开头、102 结尾，按 20 字节分片写入，
    每片 write 后跟一次 read（触发设备消费），片间隔 sleep(100ms 忙等）
- 0 = 空闲/复位（失败时 read_data_type 归 0）
- 原厂小程序配置流程只用 read/write 轮询；管理端配置读写同样只用 read/write，诊断面板会额外尝试 Notify 作为可选信息源。FFE1 虽声明 Notify，但 Windows 写入 CCCD 会被拒（见 §5），协议不依赖通知。
- 上传时每片后的 read 是否承载 ACK 尚未确认；失败表现需首次真机写入时观察。

## 3. 配置流结构（btn_macros 字节数组）
100 | 8×( 101, len, 组数据 ) | 102
- 101 ('e') = 档位（组）开始；共 8 组（旋钮 8 档）；len = 该组数据总字节数（含尾部 0）
- 组数据编码（btn_to_wx 上传分支）：
    遍历组内条目：拼接条目的 c（若有）再拼接 v（若有），累计字节数 d
    条目数 != 1 时末尾补一个 0（d++）
    splice 把 d 插到组数据之前 → [101, d, ...组数据...]
- 解码（btn_to_wx 下载分支）：
    101 → 开新组并跳过 len 字节
    107 ('g') → 进入组合键模式
    103/104/105/106 → 修饰键 ctrl / shift / alt / win（自定义标记，非 HID 码，固件负责映射）
    1 → 组合键结束
    0 → 组内分隔（多条目标志），忽略
    102 ('f') → 流结束
    其余 → HID usage 键码（0x1E=30='1' ... 0x28=40=Enter, 0x2C=44=Space, 0x4F=79=→, 0x4E=78=PageDown, 0x3E=62=F5 ...）
- 条目结构 {k:显示名, v:[键码...], c:修饰标记}；宏内还支持延迟（delay_add：秒→100*x，毫秒→x/10，c=107）
- 当前用户设备（2026-12-09 读回）的组合键使用 `107 + 修饰 + 键码 + 1` 包裹，例如 Ctrl+→ = `107,103,79,1`；小程序内置默认流中的 `105,61`（Alt+F5）是不带 107 的写法（可能是旧版本差异）。解码器应同时兼容两种写法。
- 107 具有双重含义：作为组合键起始时会跟后续键并以 `1` 结束；单独出现 `[107, x]` 且无结束标记时按延迟条目处理（延迟的真实字节布局尚未在设备上验证）。
- 每档键数上限 macro_key_max=6（UI 强制）

## 4. 小程序内置默认流（代码样例，非设备当前配置）

[100, 101,7,30,31,32,33,34,35,0, 101,1,104, 101,1,40, 101,1,44, 101,2,105,61, 101,1,76, 101,2,103,22, 101,1,62, 102]
解码：档1=123456(6键) / 档2=Shift / 档3=Enter / 档4=Space / 档5=Alt+F5 / 档6=Del / 档7=Ctrl+Q / 档8=F5

> 2026-12-09 真机读回的实际配置（原始流 48 字节，编解码往返一致）：
> 档1 Ctrl+S / 档2 Ctrl+C / 档3 Win+V / 档4 Enter / 档5 F5 / 档6 Ctrl+→ / 档7 Page Down / 档8 Space；电量 54%。
> 写回前仍应先完整读取并备份当前流。

## 5. 与设备实测对照

- FFE1 当前读值：00 01 02 03 04 05 06 07 08 09 00 01 02 03 04 05 06 07 08 09（20 字节，未写命令时的默认态）
- 2026-12-09 真机读回 8 档配置，原始流 48 字节，编解码往返一致；电量 54%。
- **物理旋钮档位不通过 FFE1 暴露**：安卓 Chrome 只读诊断（尝试 FFE1 Notify + 700ms 轮询）把旋钮依次拧到 1~8 档时，读数没有变化；不要再用 FFE1 读取档位，物理旋钮同步已放弃。
- CCCD(Notify) 写入被拒：HRESULT 0x80650080（Windows 侧）；原厂小程序用 readBLECharacteristicValue 轮询而非 notify，协议只依赖 read/write。
- 连接稳定性：Windows Chrome 读完配置后容易快速断开；安卓 Chrome 可长期保持 GATT。Windows 下 HID 与配置连接互斥，配置时需避开系统 HID 占用。
- DIS 各字段为占位字面值（Model=Model Number 等），固件较草率

## 6. 复刻管理端要点

- 按键链路零改动：标准 BLE HID，Windows 原生识别为键盘，无需任何第三方程序
- 配置端只需实现 FFE1 的 read/write（Web Bluetooth / WinRT / nRF Connect 均可）；Web Bluetooth 需 HTTPS 或 localhost，安卓 Chrome 是首选测试平台
- 上传前必须先下载备份当前流（设备在手可先读现状再写，防丢配置）；上传后应重新读取校验，断连时标记「待校验」
- 管理端 Web 版已按本协议实现：下载 `[108,index]` 轮询、上传 100/102 分片、写入前备份、写入后回读；读取已真机验证，写入最终验收按 `AGENTS.md` §9
- macEnabled / keyset.timeset 为小程序本地存储，不下发设备
- 物理旋钮同步已放弃：FFE1 不暴露档位，界面指针只跟随页面选择

## 7. 变更记录

- 2026-12-09：真机读回 8 档实际配置（Ctrl+S / Ctrl+C / Win+V / Enter / F5 / Ctrl+→ / Page Down / Space）与 54% 电量，原始流 48 字节；确认当前固件使用 107 包裹组合键；只读诊断确认 FFE1 不随旋钮档位变化，物理旋钮同步放弃；管理端 v8 完成读取与写入流程实现、备份、三态主题与 PWA。