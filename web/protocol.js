/**
 * SuperButton 配置协议与 Web Bluetooth 传输层。
 * 依据 PROTOCOL.md 与小程序 app-service.js 的 btn_to_wx / sendSettingToBLE 实现。
 *
 * 对外接口（挂载到 window.SB）：
 *   - CMD / SLOT_COUNT / MAX_KEYS_PER_SLOT：协议常量
 *   - KEY_LIBRARY / QUICK_COMBOS / MODIFIERS：按键库（供 UI 渲染）
 *   - decodeStream(bytes)：把设备配置流解码为 8 档条目
 *   - encodeSlots(slots)：把 8 档条目编码为设备配置流
 *   - countKeys(entries)：统计一档内的物理按键数量（上限 6）
 *   - entryLabel(entry)：生成条目的人类可读名称
 *   - usageLabel(usage) / getKeyDef(usage)：按键查询
 *   - BleTransport：Web Bluetooth 读写封装
 *   - backups：浏览器本地备份存取
 *   - friendlyError(err)：把底层异常转换为中文提示
 */
(function (global) {
  'use strict';

  /* ============================ 协议常量 ============================ */

  /** 帧命令码，与小程序 read_data_type 保持一致 */
  const CMD = Object.freeze({
    IDLE: 0,        // 空闲 / 复位
    UPLOAD: 100,    // 'd' 上传配置
    SLOT: 101,      // 'e' 档位开始
    END: 102,       // 'f' 配置流结束
    CTRL: 103,      // 'g' 组合中的 Ctrl
    SHIFT: 104,     // 组合中的 Shift
    ALT: 105,       // 组合中的 Alt
    WIN: 106,       // 组合中的 Win
    COMBO: 107,     // 'g' 组合键开始 / 延迟
    DOWNLOAD: 108   // 'l' 下载配置
  });

  const SLOT_COUNT = 8;
  const MAX_KEYS_PER_SLOT = 6;
  const CHUNK_SIZE = 20;
  const SERVICE_UUID = '0000ffe0-0000-1000-8000-00805f9b34fb';
  const CHARACTERISTIC_UUID = '0000ffe1-0000-1000-8000-00805f9b34fb';
  const BATTERY_SERVICE_UUID = 'battery_service';
  const BATTERY_LEVEL_UUID = 'battery_level';
  const READ_GAP_MS = 90;      // 单次 write 命令与 read 之间的等待
  const UPLOAD_GAP_MS = 100;   // 上传分片间隔，与原厂一致
  const MAX_READ_CHUNKS = 80;  // 防御性上限（80 × 20 = 1600 字节）

  /** 修饰键定义，顺序用于界面展示 */
  const MODIFIERS = Object.freeze([
    { usage: CMD.CTRL, name: 'Ctrl', en: 'Control' },
    { usage: CMD.SHIFT, name: 'Shift', en: 'Shift' },
    { usage: CMD.ALT, name: 'Alt', en: 'Alt' },
    { usage: CMD.WIN, name: 'Win', en: 'Windows' }
  ]);
  const MODIFIER_MAP = new Map(MODIFIERS.map((item) => [item.usage, item]));

  /* ============================ HID 按键库 ============================ */

  /**
   * 生成按键定义。
   * @param {number} usage HID usage id
   * @param {string} zh 中文名
   * @param {string} en 英文名（可为空）
   * @param {object} extra 额外标记（glyph / big / media / mouse）
   * @returns {object} 按键定义
   */
  function key(usage, zh, en, extra) {
    return Object.assign({ usage, zh, en: en || '' }, extra || {});
  }

  const KEY_DEFS = [
    // 基础按键
    key(40, '回车', 'Enter', { glyph: '⏎' }),
    key(41, '取消', 'Esc', { glyph: 'Esc' }),
    key(44, '空格', 'Space', { glyph: '␣' }),
    key(43, '切换焦点', 'Tab', { glyph: '⇥' }),
    key(42, '退格', 'Backspace', { glyph: '⌫' }),
    key(76, '删除', 'Del', { glyph: 'Del' }),
    key(73, '插入', 'Insert', { glyph: 'Ins' }),
    key(74, '行首', 'Home', { glyph: 'Home' }),
    key(77, '行尾', 'End', { glyph: 'End' }),
    key(75, '上一页', 'Page Up', { glyph: 'PgUp' }),
    key(78, '下一页', 'Page Down', { glyph: 'PgDn' }),
    key(82, '方向上', '↑', { glyph: '↑' }),
    key(81, '方向下', '↓', { glyph: '↓' }),
    key(80, '方向左', '←', { glyph: '←' }),
    key(79, '方向右', '→', { glyph: '→' }),
    key(57, '大写锁定', 'Caps Lock', { glyph: 'Caps' }),
    key(70, '截屏', 'Print Screen', { glyph: 'PrtSc' }),
    key(71, '滚动锁', 'Scroll Lock', { glyph: 'ScrLk' }),
    key(72, '暂停', 'Pause', { glyph: 'Pause' }),

    // 字母
    key(4, 'A', '', { big: true }),
    key(5, 'B', '', { big: true }),
    key(6, 'C', '', { big: true }),
    key(7, 'D', '', { big: true }),
    key(8, 'E', '', { big: true }),
    key(9, 'F', '', { big: true }),
    key(10, 'G', '', { big: true }),
    key(11, 'H', '', { big: true }),
    key(12, 'I', '', { big: true }),
    key(13, 'J', '', { big: true }),
    key(14, 'K', '', { big: true }),
    key(15, 'L', '', { big: true }),
    key(16, 'M', '', { big: true }),
    key(17, 'N', '', { big: true }),
    key(18, 'O', '', { big: true }),
    key(19, 'P', '', { big: true }),
    key(20, 'Q', '', { big: true }),
    key(21, 'R', '', { big: true }),
    key(22, 'S', '', { big: true }),
    key(23, 'T', '', { big: true }),
    key(24, 'U', '', { big: true }),
    key(25, 'V', '', { big: true }),
    key(26, 'W', '', { big: true }),
    key(27, 'X', '', { big: true }),
    key(28, 'Y', '', { big: true }),
    key(29, 'Z', '', { big: true }),

    // 数字
    key(30, '1', '', { big: true }),
    key(31, '2', '', { big: true }),
    key(32, '3', '', { big: true }),
    key(33, '4', '', { big: true }),
    key(34, '5', '', { big: true }),
    key(35, '6', '', { big: true }),
    key(36, '7', '', { big: true }),
    key(37, '8', '', { big: true }),
    key(38, '9', '', { big: true }),
    key(39, '0', '', { big: true }),

    // 符号
    key(50, '反引号', '`'),
    key(45, '减号', '-'),
    key(46, '等号', '='),
    key(47, '左方括号', '['),
    key(48, '右方括号', ']'),
    key(49, '反斜杠', '\\'),
    key(51, '分号', ';'),
    key(52, '单引号', "'"),
    key(54, '逗号', ','),
    key(55, '句号', '.'),
    key(56, '斜杠', '/'),

    // 功能键
    key(58, 'F1', 'F1'),
    key(59, 'F2', 'F2'),
    key(60, 'F3', 'F3'),
    key(61, 'F4', 'F4'),
    key(62, 'F5', 'F5'),
    key(63, 'F6', 'F6'),
    key(64, 'F7', 'F7'),
    key(65, 'F8', 'F8'),
    key(66, 'F9', 'F9'),
    key(67, 'F10', 'F10'),
    key(68, 'F11', 'F11'),
    key(69, 'F12', 'F12'),

    // 系统与媒体（组合键不允许包含这些）
    key(176, '播放', 'Play', { media: true }),
    key(177, '暂停媒体', 'Pause', { media: true }),
    key(205, '播放/暂停', 'Play/Pause', { media: true }),
    key(181, '下一曲', 'Next', { media: true }),
    key(182, '上一曲', 'Prev', { media: true }),
    key(183, '停止', 'Stop', { media: true }),
    key(226, '静音', 'Mute', { media: true }),
    key(233, '音量 +', 'Vol +', { media: true }),
    key(234, '音量 −', 'Vol −', { media: true }),
    key(253, '鼠标左键', 'LMB', { mouse: true }),
    key(254, '鼠标中键', 'MMB', { mouse: true }),
    key(255, '鼠标右键', 'RMB', { mouse: true })
  ];

  const KEY_MAP = new Map(KEY_DEFS.map((item) => [item.usage, item]));

  /** 从 usage 数组提取按键定义，保持传入顺序 */
  function pick(usages) {
    return usages.map((usage) => KEY_MAP.get(usage)).filter(Boolean);
  }

  /** 按键库分类，供底部按键面板渲染 */
  const KEY_LIBRARY = Object.freeze([
    {
      id: 'basic',
      name: '基础按键',
      keys: pick([40, 41, 44, 43, 42, 76, 73, 74, 77, 75, 78, 82, 81, 80, 79, 57, 70, 71, 72])
    },
    {
      id: 'alnum',
      name: '字母数字',
      keys: pick([
        4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
        30, 31, 32, 33, 34, 35, 36, 37, 38, 39
      ])
    },
    {
      id: 'symbol',
      name: '符号',
      keys: pick([50, 45, 46, 47, 48, 49, 51, 52, 54, 55, 56])
    },
    {
      id: 'funcmedia',
      name: '功能与媒体',
      keys: pick([58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 176, 177, 205, 181, 182, 183, 226, 233, 234, 253, 254, 255])
    }
  ]);

  /** 常用组合键，一键生成一个 combo 条目 */
  const QUICK_COMBOS = Object.freeze([
    { label: '复制', en: 'Ctrl+C', mods: [CMD.CTRL], usage: 6 },
    { label: '粘贴', en: 'Ctrl+V', mods: [CMD.CTRL], usage: 25 },
    { label: '剪切', en: 'Ctrl+X', mods: [CMD.CTRL], usage: 27 },
    { label: '全选', en: 'Ctrl+A', mods: [CMD.CTRL], usage: 4 },
    { label: '保存', en: 'Ctrl+S', mods: [CMD.CTRL], usage: 22 },
    { label: '撤销', en: 'Ctrl+Z', mods: [CMD.CTRL], usage: 29 },
    { label: '重做', en: 'Ctrl+Y', mods: [CMD.CTRL], usage: 28 },
    { label: '查找', en: 'Ctrl+F', mods: [CMD.CTRL], usage: 9 },
    { label: '刷新', en: 'Ctrl+R', mods: [CMD.CTRL], usage: 21 },
    { label: '关闭窗口', en: 'Ctrl+W', mods: [CMD.CTRL], usage: 26 },
    { label: '新建标签', en: 'Ctrl+T', mods: [CMD.CTRL], usage: 23 },
    { label: '切换标签', en: 'Ctrl+Tab', mods: [CMD.CTRL], usage: 43 },
    { label: '切换窗口', en: 'Alt+Tab', mods: [CMD.ALT], usage: 43 },
    { label: '关闭应用', en: 'Alt+F4', mods: [CMD.ALT], usage: 61 },
    { label: '剪贴板', en: 'Win+V', mods: [CMD.WIN], usage: 25 },
    { label: '显示桌面', en: 'Win+D', mods: [CMD.WIN], usage: 7 },
    { label: '资源管理器', en: 'Win+E', mods: [CMD.WIN], usage: 8 },
    { label: '锁定电脑', en: 'Win+L', mods: [CMD.WIN], usage: 15 }
  ]);

  /** 出厂默认配置流，用于未连接时的示例数据 */
  const DEMO_STREAM = Object.freeze([
    100,
    101, 7, 30, 31, 32, 33, 34, 35, 0,
    101, 1, 104,
    101, 1, 40,
    101, 1, 44,
    101, 2, 105, 61,
    101, 1, 76,
    101, 2, 103, 22,
    101, 1, 62,
    102
  ]);

  /* ============================ 编解码 ============================ */

  /**
   * 判断一个字节是否是组合修饰键。
   * @param {number} value 字节值
   * @returns {boolean} 是否为 103~106
   */
  function isModifier(value) {
    return value >= CMD.CTRL && value <= CMD.WIN;
  }

  /**
   * 查询按键定义。
   * @param {number} usage HID usage id
   * @returns {object|undefined} 按键定义
   */
  function getKeyDef(usage) {
    return KEY_MAP.get(usage);
  }

  /**
   * 返回按键的中文展示名；未知码返回十六进制。
   * @param {number} usage HID usage id
   * @returns {string} 展示名称
   */
  function usageLabel(usage) {
    if (MODIFIER_MAP.has(usage)) return MODIFIER_MAP.get(usage).name;
    const def = KEY_MAP.get(usage);
    if (def) return def.zh;
    return '0x' + Number(usage).toString(16).toUpperCase().padStart(2, '0');
  }

  /**
   * 把修饰键按界面习惯排序：Ctrl、Shift、Alt、Win。
   * @param {number[]} mods 修饰键 usage 数组
   * @returns {number[]} 新数组
   */
  function sortModsForDisplay(mods) {
    const order = [CMD.CTRL, CMD.SHIFT, CMD.ALT, CMD.WIN];
    return mods.slice().sort((a, b) => order.indexOf(a) - order.indexOf(b));
  }

  /**
   * 把修饰键按小程序编码习惯排序：数值降序（Win、Alt、Shift、Ctrl）。
   * @param {number[]} mods 修饰键 usage 数组
   * @returns {number[]} 新数组
   */
  function sortModsForEncode(mods) {
    return mods.slice().sort((a, b) => b - a);
  }

  /**
   * 生成条目的人类可读名称。
   * @param {object} entry 条目对象
   * @returns {string} 例如 "Ctrl + S"、"延时 50ms"
   */
  function entryLabel(entry) {
    if (!entry) return '';
    if (entry.type === 'combo') {
      const mods = sortModsForDisplay(entry.mods || []).map(usageLabel);
      const keys = (entry.usages || []).map(usageLabel);
      return mods.concat(keys).join(' + ') || '组合键';
    }
    if (entry.type === 'modifier') {
      return sortModsForDisplay(entry.mods || []).map(usageLabel).join(' + ') || '修饰键';
    }
    if (entry.type === 'delay') {
      return '延时 ' + Number(entry.value * 10) + 'ms';
    }
    return usageLabel(entry.usage);
  }

  /**
   * 统计一档宏占用的物理按键数。
   * 与小程序一致：组合键按主键数量计，仅修饰键按 1 计。
   * @param {object[]} entries 条目数组
   * @returns {number} 按键数
   */
  function countKeys(entries) {
    return (entries || []).reduce((total, entry) => {
      if (entry.type === 'combo') return total + Math.max(1, (entry.usages || []).length);
      return total + 1;
    }, 0);
  }

  /**
   * 解析单个档位的字节片段（不含 101/len）。
   * 兼容两种组合键格式：
   *   1) 新格式：107 + 修饰键 + 主键 + 1
   *   2) 旧格式：修饰键 + 主键（无 107/1 包裹，出厂数据可见）
   * @param {number[]} group 档位数据字节
   * @returns {object[]} 条目数组
   */
  function parseGroup(group) {
    const entries = [];
    let i = 0;

    while (i < group.length) {
      const value = group[i];

      if (value === 0) {
        i += 1;
        continue;
      }

      if (value === CMD.COMBO) {
        i += 1;
        const mods = [];
        const values = [];
        let closed = false;

        while (i < group.length) {
          const next = group[i];
          if (next === 1) {
            closed = true;
            i += 1;
            break;
          }
          if (next === 0) {
            // 仅修饰键的条目会带一个 0 占位（v:[0,1]）
            i += 1;
            continue;
          }
          if (isModifier(next) && values.length === 0) {
            mods.push(next);
          } else {
            values.push(next);
          }
          i += 1;
        }

        if (closed) {
          if (values.length === 0) {
            entries.push({ type: 'modifier', mods: sortModsForDisplay(mods) });
          } else {
            entries.push({ type: 'combo', mods: sortModsForDisplay(mods), usages: values });
          }
        } else if (values.length === 1 && mods.length === 0) {
          // 无结束标记的 [107, x] 视为延迟条目（编码细节未经真机验证）
          entries.push({ type: 'delay', value: values[0] });
        } else if (values.length > 0) {
          entries.push({ type: 'combo', mods: sortModsForDisplay(mods), usages: values });
        } else if (mods.length > 0) {
          entries.push({ type: 'modifier', mods: sortModsForDisplay(mods) });
        }
        continue;
      }

      // 收集一段连续的非 107 字节，兼容出厂旧格式
      const run = [];
      while (i < group.length && group[i] !== 0 && group[i] !== CMD.COMBO) {
        if (group[i] !== 1) run.push(group[i]);
        i += 1;
      }

      if (!run.length) continue;

      const mods = [];
      let cursor = 0;
      while (cursor < run.length && isModifier(run[cursor])) {
        mods.push(run[cursor]);
        cursor += 1;
      }
      const rest = run.slice(cursor);

      if (mods.length && rest.length) {
        // 旧格式组合键，例如 [105, 61] = Alt + F5
        entries.push({ type: 'combo', mods: sortModsForDisplay(mods), usages: rest });
      } else if (mods.length) {
        entries.push({ type: 'modifier', mods: sortModsForDisplay(mods) });
      } else {
        rest.forEach((usage) => entries.push({ type: 'key', usage }));
      }
    }

    return entries;
  }

  /**
   * 把设备配置流解码为 8 档。
   * @param {Uint8Array|number[]} input 读回的原始字节
   * @returns {{slots: object[][], endFound: boolean, warnings: string[], bytes: number[]}}
   */
  function decodeStream(input) {
    const bytes = Array.from(input || []);
    const warnings = [];
    const slots = [];
    const endIndex = bytes.indexOf(CMD.END, 1);

    if (bytes[0] !== CMD.UPLOAD) {
      throw new Error('配置流格式错误：首字节不是 100');
    }
    if (endIndex < 0) {
      warnings.push('配置流缺少结束标记 102');
    }

    let i = 1;
    while (i < bytes.length && slots.length < SLOT_COUNT) {
      const value = bytes[i];
      if (value === CMD.END) break;
      if (value !== CMD.SLOT) {
        i += 1;
        continue;
      }
      const length = bytes[i + 1];
      if (typeof length !== 'number') {
        warnings.push('档位长度字段缺失');
        break;
      }
      const group = bytes.slice(i + 2, i + 2 + length);
      if (group.length < length) warnings.push('档位数据被截断');
      slots.push(parseGroup(group));
      i += 2 + length;
    }

    if (slots.length < SLOT_COUNT) {
      warnings.push('只解析到 ' + slots.length + ' 个档位，已用空档补齐');
    }
    while (slots.length < SLOT_COUNT) slots.push([]);

    return {
      slots: slots.slice(0, SLOT_COUNT),
      endFound: endIndex >= 0,
      warnings,
      bytes
    };
  }

  /**
   * 把 8 档条目编码为设备配置流。
   * 结构：100 | 8 × (101, len, 条目字节…, [0]) | 102
   * @param {object[][]} slots 8 档条目数组
   * @returns {number[]} 配置流字节
   */
  function encodeSlots(slots) {
    const output = [CMD.UPLOAD];

    for (let slotIndex = 0; slotIndex < SLOT_COUNT; slotIndex += 1) {
      const entries = slots[slotIndex] || [];
      const body = [];

      entries.forEach((entry) => {
        if (entry.type === 'combo') {
          body.push(CMD.COMBO);
          body.push(...sortModsForEncode(entry.mods || []));
          body.push(...(entry.usages || []));
          body.push(1);
          return;
        }
        if (entry.type === 'modifier') {
          body.push(CMD.COMBO);
          body.push(...sortModsForEncode(entry.mods || []));
          body.push(0, 1);
          return;
        }
        if (entry.type === 'delay') {
          body.push(CMD.COMBO, Number(entry.value) || 0);
          return;
        }
        if (entry.type === 'key') {
          body.push(entry.usage);
        }
      });

      // 与小程序 btn_to_wx 一致：条目数不等于 1 时尾部补 0
      if (entries.length !== 1) body.push(0);

      output.push(CMD.SLOT, body.length, ...body);
    }

    output.push(CMD.END);
    return output;
  }

  /**
   * 把配置流裁剪到首个 102（含），去掉分片补齐的 0。
   * @param {number[]} bytes 原始字节
   * @returns {number[]} 裁剪后的字节
   */
  function trimStream(bytes) {
    const index = bytes.indexOf(CMD.END);
    return index >= 0 ? bytes.slice(0, index + 1) : bytes.slice();
  }

  /**
   * 判断两个字节数组是否完全一致。
   * @param {number[]} a 数组 a
   * @param {number[]} b 数组 b
   * @returns {boolean} 是否一致
   */
  function sameBytes(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  /**
   * 字节数组转十六进制字符串。
   * @param {Uint8Array|number[]} bytes 字节
   * @returns {string} 大写十六进制，以空格分隔
   */
  function toHex(bytes) {
    return Array.from(bytes || [])
      .map((value) => value.toString(16).toUpperCase().padStart(2, '0'))
      .join(' ');
  }

  /* ============================ 通用工具 ============================ */

  /**
   * 等待指定毫秒。
   * @param {number} ms 毫秒
   * @returns {Promise<void>} Promise
   */
  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * 给 Promise 添加超时保护，防止 GATT 操作永久挂起。
   * @param {Promise} promise 原始 Promise
   * @param {number} ms 超时毫秒
   * @param {string} label 超时提示
   * @returns {Promise} 带超时的 Promise
   */
  function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + '（超时）')), ms);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }

  /**
   * 串行队列：保证 Web Bluetooth 的 GATT 操作不会并发。
   */
  class SerialQueue {
    constructor() {
      this.tail = Promise.resolve();
    }

    /**
     * 排队执行一个异步任务。
     * @param {Function} task 返回 Promise 的任务
     * @returns {Promise} 任务结果
     */
    run(task) {
      const result = this.tail.then(() => task());
      this.tail = result.catch(() => {});
      return result;
    }
  }

  /* ============================ Web Bluetooth 传输 ============================ */

  /**
   * 把底层异常转换为中文提示。
   * @param {Error} error 原始异常
   * @returns {string} 中文提示
   */
  function friendlyError(error) {
    if (!error) return '未知错误';
    const name = error.name || '';
    const message = error.message || String(error);
    if (name === 'NotFoundError') {
      if (/cancel/i.test(message)) return '已取消选择设备';
      return '未找到 SuperButton，请确认按钮已开机且处于可连接状态';
    }
    if (name === 'SecurityError') return '需要 HTTPS 或 localhost 环境，且需用户手势触发连接';
    if (name === 'NetworkError' || name === 'InvalidStateError') return '设备连接已断开，请重新连接';
    if (name === 'NotSupportedError') return '当前浏览器或系统不支持 Web Bluetooth';
    if (name === 'NotAllowedError') return '蓝牙权限被拒绝，请在浏览器设置中允许';
    return message;
  }

  /**
   * Web Bluetooth 读写封装。
   * 对外方法：connect / download / upload / reset / disconnect。
   */
  class BleTransport {
    constructor(logger) {
      this.device = null;
      this.characteristic = null;
      this.queue = new SerialQueue();
      this.log = logger || console;
      this.onDisconnect = null;
      this._handleDisconnect = this._handleDisconnect.bind(this);
    }

    /**
     * 是否处于连接状态。
     * @returns {boolean} 连接状态
     */
    get connected() {
      return Boolean(this.device && this.device.gatt && this.device.gatt.connected);
    }

    /**
     * 是否已经获得过设备授权（可在断开后用同一对象重连）。
     * @returns {boolean} 是否持有设备对象
     */
    get hasDevice() {
      return Boolean(this.device);
    }

    /**
     * 弹出浏览器设备选择器并连接 FFE0/FFE1，附带读取电量。
     * @param {{acceptAllDevices?: boolean}} [options] acceptAllDevices=true 时显示全部蓝牙设备（兼容不广播名称的固件）
     * @returns {Promise<{name: string, id: string, battery: number|null}>} 设备信息
     */
    async connect(options) {
      if (!global.navigator || !global.navigator.bluetooth) {
        throw new Error('当前浏览器不支持 Web Bluetooth');
      }

      const acceptAll = Boolean(options && options.acceptAllDevices);
      const requestOptions = acceptAll
        ? {
            acceptAllDevices: true,
            optionalServices: [SERVICE_UUID, BATTERY_SERVICE_UUID]
          }
        : {
            // 名称或 FFE0 服务任一匹配即可，兼容不广播名称但广播服务的固件
            filters: [{ namePrefix: 'SuperButton' }, { services: [SERVICE_UUID] }],
            optionalServices: [SERVICE_UUID, BATTERY_SERVICE_UUID]
          };

      this.log.info('[BLE] 请求设备选择', acceptAll ? '全量扫描' : '名称/服务过滤');
      const device = await global.navigator.bluetooth.requestDevice(requestOptions);
      this.log.info('[BLE] 已选择设备', device.name, device.id);

      this.device = device;
      device.addEventListener('gattserverdisconnected', this._handleDisconnect);
      return this._openGatt(device);
    }

    /**
     * 使用已授权的设备对象重新连接，不会再次弹出设备选择器。
     * 固件只在按键后短暂广播，因此可传入较长的重试策略等待用户按键唤醒。
     * @param {{attempts?: number, interval?: number, timeout?: number, onAttempt?: Function}} [options] 重试策略
     * @returns {Promise<{name: string, id: string, battery: number|null}>} 设备信息
     */
    async reconnect(options) {
      if (!this.device) throw new Error('没有可重连的设备，请先点击「连接设备」');
      this.log.info('[BLE] 使用已授权设备重新连接');
      return this._openGatt(this.device, options);
    }

    /**
     * 连接 GATT、获取 FFE0/FFE1 并读取电量。
     * @param {BluetoothDevice} device 已授权的设备对象
     * @param {{attempts?: number, interval?: number, timeout?: number, onAttempt?: Function}} [options] 重试策略
     * @returns {Promise<{name: string, id: string, battery: number|null}>} 设备信息
     */
    async _openGatt(device, options) {
      const config = options || {};
      const attempts = config.attempts || 3;
      const interval = config.interval || 800;
      const timeout = config.timeout || 12000;

      let server = null;
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        if (typeof config.onAttempt === 'function') config.onAttempt(attempt, attempts);
        try {
          server = await withTimeout(device.gatt.connect(), timeout, '连接设备');
          break;
        } catch (error) {
          this.log.warn('[BLE] GATT 连接失败（第 ' + attempt + '/' + attempts + ' 次）', error);
          if (attempt >= attempts) throw error;
          await delay(interval);
        }
      }
      if (!server) throw new Error('连接设备失败');
      this.log.info('[BLE] GATT 已连接');

      let service = null;
      try {
        service = await withTimeout(server.getPrimaryService(SERVICE_UUID), 8000, '获取 FFE0 服务');
      } catch (error) {
        this.log.warn('[BLE] 设备没有 FFE0 服务', error);
        throw new Error('所选设备没有 SuperButton 配置服务（FFE0），请确认选中的是 SuperButton');
      }
      let characteristic = null;
      try {
        characteristic = await service.getCharacteristic(CHARACTERISTIC_UUID);
      } catch (error) {
        this.log.warn('[BLE] 按 UUID 获取 FFE1 失败，回退到首个特征', error);
        const list = await service.getCharacteristics();
        if (!list.length) throw new Error('设备没有可用的 FFE1 特征');
        characteristic = list[0];
      }
      this.characteristic = characteristic;

      // 协议只依赖 write + read 轮询；Notify 在 Windows 下会被拒绝，因此不启用
      let battery = null;
      try {
        const batteryService = await server.getPrimaryService(BATTERY_SERVICE_UUID);
        const batteryChar = await batteryService.getCharacteristic(BATTERY_LEVEL_UUID);
        const value = await batteryChar.readValue();
        battery = value.getUint8(0);
        this.log.info('[BLE] 电量', battery);
      } catch (error) {
        this.log.warn('[BLE] 电量读取失败', error);
      }

      return {
        name: device.name || 'SuperButton',
        id: device.id,
        battery
      };
    }

    /**
     * 写入特征值。优先使用带响应写入。
     * @param {Uint8Array} bytes 20 字节负载
     * @returns {Promise<void>} 完成
     */
    async _write(bytes) {
      if (!this.characteristic) throw new Error('设备未连接');
      if (typeof this.characteristic.writeValueWithResponse === 'function') {
        await this.characteristic.writeValueWithResponse(bytes);
      } else {
        await this.characteristic.writeValue(bytes);
      }
    }

    /**
     * 读取 FFE1 当前值。
     * @returns {Promise<Uint8Array>} 特征值字节
     */
    async _read() {
      if (!this.characteristic) throw new Error('设备未连接');
      const value = await withTimeout(this.characteristic.readValue(), 6000, '读取特征值');
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }

    /**
     * 下载配置：循环写 [108, index, 0…] 并读回 20 字节分片，直到出现 102。
     * @param {Function} [onProgress] 进度回调 ({chunks, bytes})
     * @returns {Promise<Uint8Array>} 完整配置流
     */
    download(onProgress) {
      return this.queue.run(async () => {
        const parts = [];
        let index = 0;

        for (let chunkIndex = 0; chunkIndex < MAX_READ_CHUNKS; chunkIndex += 1) {
          let chunk = null;

          for (let attempt = 0; attempt < 3; attempt += 1) {
            const command = new Uint8Array(CHUNK_SIZE);
            command[0] = CMD.DOWNLOAD;
            command[1] = index;
            await this._write(command);
            await delay(READ_GAP_MS);
            chunk = await this._read();

            if (index === 0 && chunk[0] !== CMD.UPLOAD) {
              this.log.warn('[BLE] 首块不是配置流，重试', toHex(chunk.slice(0, 4)));
              chunk = null;
              await delay(150);
              continue;
            }

            const previous = parts[parts.length - 1];
            if (previous && sameBytes(chunk, previous) && !Array.from(chunk).includes(CMD.END)) {
              this.log.warn('[BLE] 分片重复，重试 index=' + index);
              chunk = null;
              await delay(150);
              continue;
            }
            break;
          }

          if (!chunk) {
            throw new Error('设备未返回有效配置，可能被系统 HID 占用或需要重连');
          }

          parts.push(chunk);
          index += CHUNK_SIZE;
          if (onProgress) onProgress({ chunks: parts.length, bytes: index });
          this.log.info('[BLE] 已读取分片', parts.length, '偏移', index - CHUNK_SIZE);

          if (Array.from(chunk).includes(CMD.END)) break;
          await delay(READ_GAP_MS);
        }

        const merged = new Uint8Array(parts.length * CHUNK_SIZE);
        parts.forEach((part, partIndex) => merged.set(part, partIndex * CHUNK_SIZE));

        if (!Array.from(merged).includes(CMD.END)) {
          throw new Error('配置流不完整（未找到 102 结束标记）');
        }
        const result = merged.slice(0, merged.indexOf(CMD.END) + 1);
        this.log.info('[BLE] 下载完成', result.length, '字节', toHex(result));
        return result;
      });
    }

    /**
     * 上传配置：按 20 字节分片写，每片后读一次触发设备消费。
     * @param {Uint8Array|number[]} stream 以 100 开头、102 结尾的配置流
     * @param {Function} [onProgress] 进度回调 ({done, total})
     * @returns {Promise<number>} 总分片数
     */
    upload(stream, onProgress) {
      return this.queue.run(async () => {
        const bytes = Array.from(stream);
        if (bytes[0] !== CMD.UPLOAD) throw new Error('上传流首字节必须是 100');

        const total = Math.ceil(bytes.length / CHUNK_SIZE);
        const padded = new Uint8Array(total * CHUNK_SIZE);
        padded.set(bytes);

        for (let index = 0; index < total; index += 1) {
          const chunk = padded.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE);

          try {
            await this._write(chunk);
          } catch (error) {
            this.log.warn('[BLE] 写入分片失败，重试', index, error);
            await delay(120);
            await this._write(chunk);
          }

          try {
            await this._read();
          } catch (error) {
            this.log.warn('[BLE] 消费读取失败，重试', index, error);
            await delay(120);
            await this._read();
          }

          if (onProgress) onProgress({ done: index + 1, total });
          this.log.info('[BLE] 已写入分片', index + 1, '/', total);
          await delay(UPLOAD_GAP_MS);
        }

        await delay(300);
        return total;
      });
    }

    /**
     * 直接读取 FFE1 当前值（只读诊断用，不写入任何命令）。
     * @returns {Promise<Uint8Array>} 当前特征值字节
     */
    readRaw() {
      return this.queue.run(() => this._read());
    }

    /**
     * 开启 FFE1 通知（只读诊断用）。
     * 注意：Windows 可能拒绝 CCCD 写入，调用方需自行降级为轮询读取。
     * @param {(bytes: Uint8Array) => void} onData 通知数据回调
     * @returns {Promise<Function>} 停止通知的异步函数
     */
    async startNotifications(onData) {
      if (!this.characteristic) throw new Error('设备未连接');
      if (typeof this.characteristic.startNotifications !== 'function') {
        throw new Error('当前浏览器不支持特征通知');
      }

      const characteristic = this.characteristic;
      const handler = (event) => {
        const value = event.target.value;
        if (!value) return;
        onData(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      };

      characteristic.addEventListener('characteristicvaluechanged', handler);
      try {
        await characteristic.startNotifications();
        this.log.info('[BLE] FFE1 通知已开启（只读诊断）');
      } catch (error) {
        characteristic.removeEventListener('characteristicvaluechanged', handler);
        this.log.warn('[BLE] FFE1 通知开启失败', error);
        throw error;
      }

      return async () => {
        characteristic.removeEventListener('characteristicvaluechanged', handler);
        try {
          await characteristic.stopNotifications();
          this.log.info('[BLE] FFE1 通知已停止');
        } catch (error) {
          this.log.warn('[BLE] 停止 FFE1 通知失败', error);
        }
      };
    }

    /**
     * 发送复位帧 [0,0,…]，用于失败后让设备回到空闲。
     * @returns {Promise<void>} 完成
     */
    reset() {
      return this.queue.run(async () => {
        const command = new Uint8Array(CHUNK_SIZE);
        await this._write(command);
        try {
          await this._read();
        } catch (error) {
          this.log.warn('[BLE] 复位读取忽略', error);
        }
      });
    }

    /**
     * 主动断开连接。
     * @returns {void}
     */
    disconnect() {
      if (this.device && this.device.gatt && this.device.gatt.connected) {
        this.log.info('[BLE] 主动断开');
        this.device.gatt.disconnect();
      }
      this.characteristic = null;
      this.device = null;
    }

    /**
     * GATT 断开事件处理。
     * @returns {void}
     */
    _handleDisconnect() {
      this.log.warn('[BLE] 设备连接已断开');
      this.characteristic = null;
      if (typeof this.onDisconnect === 'function') this.onDisconnect();
    }
  }

  /* ============================ 本地备份 ============================ */

  const BACKUP_KEY = 'superbutton.backups.v1';
  const BACKUP_LIMIT = 10;

  /** 浏览器本地备份存取 */
  const backups = {
    /**
     * 读取备份列表（新→旧）。
     * @returns {object[]} 备份数组
     */
    list() {
      try {
        const raw = global.localStorage.getItem(BACKUP_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      } catch (error) {
        console.warn('[备份] 读取失败', error);
        return [];
      }
    },

    /**
     * 保存一份备份，最多保留 10 份。
     * @param {{deviceName: string, stream: number[], slots: object[][], source: string}} record 备份内容
     * @returns {object|null} 已保存的备份
     */
    save(record) {
      try {
        const item = Object.assign(
          {
            id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
            savedAt: new Date().toISOString()
          },
          record
        );
        const list = [item].concat(this.list()).slice(0, BACKUP_LIMIT);
        global.localStorage.setItem(BACKUP_KEY, JSON.stringify(list));
        return item;
      } catch (error) {
        console.warn('[备份] 保存失败', error);
        return null;
      }
    },

    /**
     * 删除指定备份。
     * @param {string} id 备份 id
     * @returns {object[]} 剩余备份
     */
    remove(id) {
      try {
        const list = this.list().filter((item) => item.id !== id);
        global.localStorage.setItem(BACKUP_KEY, JSON.stringify(list));
        return list;
      } catch (error) {
        console.warn('[备份] 删除失败', error);
        return this.list();
      }
    }
  };

  /* ============================ 导出 ============================ */

  global.SB = Object.freeze({
    CMD,
    SLOT_COUNT,
    MAX_KEYS_PER_SLOT,
    CHUNK_SIZE,
    MODIFIERS,
    KEY_LIBRARY,
    QUICK_COMBOS,
    DEMO_STREAM,
    decodeStream,
    encodeSlots,
    countKeys,
    entryLabel,
    usageLabel,
    getKeyDef,
    sortModsForDisplay,
    trimStream,
    sameBytes,
    toHex,
    delay,
    BleTransport,
    backups,
    friendlyError
  });
})(typeof window !== 'undefined' ? window : globalThis);
