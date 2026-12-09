/**
 * SuperButton 管理端交互逻辑。
 * 负责档位渲染、按键编辑、组合键、连接/读取/写入流程、备份与 PWA。
 */
(function () {
  'use strict';

  const SB = window.SB;
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

  /** 五类按键面板：基础 / 字母数字 / 符号 / 功能与媒体 / 组合键 */
  const TABS = SB.KEY_LIBRARY.concat([{ id: 'combo', name: '组合键', keys: [] }]);

  /** 页面运行状态 */
  const state = {
    slots: [],              // 当前编辑中的 8 档
    originals: [],          // 最近一次读取 / 导入 / 写入成功的基准
    selected: 0,            // 当前档位
    tab: 'basic',
    comboActive: false,     // 组合键待完成状态
    comboMods: new Set(),   // 待组合的修饰键
    connected: false,
    busy: false,
    source: 'demo',         // demo / device / file
    deviceName: 'SuperButton',
    battery: null,
    lastDeviceStream: null, // 最近一次从设备完整读回的原始流，用作写入前备份
    pendingVerify: false,   // 写入成功但设备提前断开、尚未回读校验
    installPrompt: null,
    confirmResolve: null,
    diagActive: false,      // 旋钮只读诊断是否进行中
    diagTimer: null,        // 诊断轮询定时器
    diagDeadline: 0,        // 诊断自动停止时间戳
    diagReading: false,     // 防止诊断读取重叠
    diagSamples: [],        // 诊断记录（仅读数变化）
    diagLastHex: '',        // 上一条读数
    diagStopNotify: null    // 停止 FFE1 通知的函数
  };

  /**
   * 生成带前缀的日志器。
   * @param {string} prefix 日志前缀
   * @returns {{info: Function, warn: Function, error: Function}} 日志器
   */
  function makeLogger(prefix) {
    return {
      info: (...args) => console.log('[' + prefix + ']', ...args),
      warn: (...args) => console.warn('[' + prefix + ']', ...args),
      error: (...args) => console.error('[' + prefix + ']', ...args)
    };
  }

  const log = makeLogger('UI');
  const transport = new SB.BleTransport(makeLogger('BLE'));

  /* ============================ 工具函数 ============================ */

  /**
   * 深拷贝可序列化对象。
   * @param {*} value 原对象
   * @returns {*} 拷贝结果
   */
  function clone(value) {
    return JSON.parse(JSON.stringify(value));
  }

  /**
   * HTML 转义，避免按键名称注入。
   * @param {string} value 原始文本
   * @returns {string} 转义后的文本
   */
  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char];
    });
  }

  /**
   * 把输入规范化为 8 档条目数组。
   * @param {object[][]} input 输入档位
   * @returns {object[][]} 规范化后的 8 档
   */
  function normalizeSlots(input) {
    const result = [];
    for (let index = 0; index < SB.SLOT_COUNT; index += 1) {
      const entries = Array.isArray(input && input[index]) ? input[index] : [];
      result.push(entries.filter(isValidEntry).map((entry) => clone(entry)));
    }
    return result;
  }

  /**
   * 校验单个条目结构。
   * @param {object} entry 条目
   * @returns {boolean} 是否合法
   */
  function isValidEntry(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if (entry.type === 'key') return Number.isFinite(entry.usage);
    if (entry.type === 'combo') return Array.isArray(entry.mods) && Array.isArray(entry.usages);
    if (entry.type === 'modifier') return Array.isArray(entry.mods);
    if (entry.type === 'delay') return Number.isFinite(entry.value);
    return false;
  }

  /**
   * 判断某一档是否与基准不同。
   * @param {number} index 档位索引
   * @returns {boolean} 是否有未保存修改
   */
  function isDirty(index) {
    return JSON.stringify(state.slots[index]) !== JSON.stringify(state.originals[index]);
  }

  /**
   * 判断是否存在任何未保存修改。
   * @returns {boolean} 是否存在
   */
  function hasDirty() {
    return state.slots.some((_, index) => isDirty(index));
  }

  /**
   * 生成档位模式文案。
   * @param {object[]} entries 条目
   * @returns {string} 单键 / 组合键 / 宏序列 / 空
   */
  function getSlotMode(entries) {
    if (!entries.length) return '空';
    if (entries.length > 1) return '宏序列';
    const entry = entries[0];
    if (entry.type === 'combo') return '组合键';
    if (entry.type === 'modifier') return '修饰键';
    if (entry.type === 'delay') return '延时';
    return '单键';
  }

  /**
   * 生成档位同步状态。
   * @param {boolean} dirty 是否有修改
   * @returns {{text: string, className: string}} 状态
   */
  function getSlotStatus(dirty) {
    if (dirty) return { text: '未保存', className: 'status-dirty' };
    if (state.pendingVerify) return { text: '待校验', className: 'status-dirty' };
    if (state.source === 'device') return { text: '已同步', className: 'status-ok' };
    if (state.source === 'file') return { text: '已导入', className: 'status-file' };
    return { text: '示例', className: 'status-demo' };
  }

  /**
   * 格式化时间。
   * @param {string} iso ISO 时间
   * @returns {string} 本地时间文本
   */
  function formatTime(iso) {
    try {
      return new Intl.DateTimeFormat('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      }).format(new Date(iso));
    } catch (error) {
      return iso || '未知时间';
    }
  }

  /**
   * 生成备份的时间戳文件名。
   * @param {string} prefix 文件名前缀
   * @returns {string} 文件名
   */
  function timestampName(prefix) {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, '0');
    return (
      prefix + '-' +
      now.getFullYear() + pad(now.getMonth() + 1) + pad(now.getDate()) + '-' +
      pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()) + '.json'
    );
  }

  /**
   * 触发浏览器下载 JSON 文件。
   * @param {object} payload 内容
   * @param {string} filename 文件名
   * @returns {void}
   */
  function downloadJson(payload, filename) {
    try {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
      log.info('已触发下载', filename);
    } catch (error) {
      log.warn('下载失败', error);
    }
  }

  /**
   * 显示 Toast。
   * @param {string} message 文案
   * @param {'info'|'success'|'error'|'warning'} type 类型
   * @param {number} duration 持续毫秒
   * @returns {void}
   */
  function toast(message, type = 'info', duration = 4200) {
    const container = $('#toasts');
    const element = document.createElement('div');
    element.className = 'toast is-' + type;
    element.innerHTML =
      '<span class="toast-dot"></span>' +
      '<span class="toast-text"></span>' +
      '<button class="toast-close" type="button" aria-label="关闭">×</button>';
    element.querySelector('.toast-text').textContent = message;

    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      element.style.opacity = '0';
      element.style.transform = 'translateY(6px)';
      setTimeout(() => element.remove(), 180);
    };

    element.querySelector('.toast-close').addEventListener('click', remove);
    container.appendChild(element);
    while (container.children.length > 4) container.firstElementChild.remove();
    setTimeout(remove, duration);

    const method = type === 'error' ? 'error' : type === 'warning' ? 'warn' : 'info';
    log[method]('[toast] ' + message);
  }

  /* ============================ 主题 ============================ */

  /** 主题偏好的本地存储键，与 theme-init.js 保持一致 */
  const THEME_KEY = 'superbutton.theme.v1';
  /** 支持的三种主题偏好 */
  const THEME_MODES = ['system', 'light', 'dark'];
  /** 系统配色媒体查询 */
  const themeMedia = window.matchMedia('(prefers-color-scheme: dark)');
  /** 当前主题偏好：system / light / dark */
  let themePreference = 'system';

  /**
   * 读取本地主题偏好。
   * @returns {'system'|'light'|'dark'} 合法的主题偏好
   */
  function getStoredTheme() {
    try {
      const value = localStorage.getItem(THEME_KEY);
      return THEME_MODES.includes(value) ? value : 'system';
    } catch (error) {
      log.warn('读取主题偏好失败，回退到跟随系统', error);
      return 'system';
    }
  }

  /**
   * 把主题偏好解析为实际主题。
   * @param {'system'|'light'|'dark'} preference 主题偏好
   * @returns {'light'|'dark'} 实际主题
   */
  function resolveTheme(preference) {
    if (preference === 'light' || preference === 'dark') return preference;
    return themeMedia.matches ? 'dark' : 'light';
  }

  /**
   * 应用主题并同步切换控件、meta theme-color。
   * @param {'system'|'light'|'dark'} preference 主题偏好
   * @param {{persist?: boolean}} [options] persist=false 时不写入本地存储
   * @returns {void}
   */
  function applyTheme(preference, options) {
    const resolved = resolveTheme(preference);
    themePreference = preference;

    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-mode', preference);

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'dark' ? '#1e1e1e' : '#f4f5f7');

    $$('.theme-btn').forEach((button) => {
      const active = button.dataset.themeMode === preference;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });

    if (!options || options.persist !== false) {
      try {
        localStorage.setItem(THEME_KEY, preference);
      } catch (error) {
        log.warn('保存主题偏好失败', error);
      }
    }

    log.info('主题已切换', preference, '→', resolved);
  }

  /**
   * 初始化主题：恢复偏好、绑定切换按钮、监听系统配色变化。
   * @returns {void}
   */
  function setupTheme() {
    applyTheme(getStoredTheme(), { persist: false });

    // 仅在“跟随系统”模式下响应系统深浅色变化
    const onSystemThemeChange = () => {
      if (themePreference === 'system') applyTheme('system', { persist: false });
    };

    if (typeof themeMedia.addEventListener === 'function') {
      themeMedia.addEventListener('change', onSystemThemeChange);
    } else if (typeof themeMedia.addListener === 'function') {
      themeMedia.addListener(onSystemThemeChange);
    }

    $$('.theme-btn').forEach((button) => {
      button.addEventListener('click', () => applyTheme(button.dataset.themeMode));
    });
  }

  /* ============================ 渲染 ============================ */

  /**
   * 渲染左右两列档位卡片。
   * @returns {void}
   */
  function renderSlots() {
    const cards = state.slots.map((_, index) => renderSlotCard(index));
    $('#slotsLeft').innerHTML = cards.slice(0, 4).join('');
    $('#slotsRight').innerHTML = cards.slice(4).join('');
    updateDial();
  }

  /**
   * 渲染单张档位卡片。
   * @param {number} index 档位索引
   * @returns {string} HTML
   */
  function renderSlotCard(index) {
    const entries = state.slots[index];
    const count = SB.countKeys(entries);
    const preview = entries.length ? entries.map(SB.entryLabel).join(' · ') : '未设置';
    const dirty = isDirty(index);
    const status = getSlotStatus(dirty);
    const selected = state.selected === index;

    return (
      '<button class="slot-card' + (selected ? ' is-selected' : '') + (dirty ? ' is-dirty' : '') +
      '" data-slot="' + index + '" type="button" aria-pressed="' + selected + '" aria-label="档位 ' + (index + 1) + '">' +
        '<span class="slot-head">' +
          '<span class="slot-chevron" aria-hidden="true">⌄</span>' +
          '<span class="slot-dot" aria-hidden="true"></span>' +
          '<span class="slot-name">档位 ' + (index + 1) + '</span>' +
          '<span class="slot-badge">' + (count ? count + ' 键' : '空') + '</span>' +
        '</span>' +
        '<span class="slot-cells">' +
          '<span class="slot-cell is-primary">' +
            '<span class="slot-cell-label">宏按键</span>' +
            '<span class="slot-cell-value" title="' + escapeHtml(preview) + '">' + escapeHtml(preview) + '</span>' +
          '</span>' +
          '<span class="slot-cell">' +
            '<span class="slot-cell-label">类型</span>' +
            '<span class="slot-cell-value">' + getSlotMode(entries) + '</span>' +
          '</span>' +
          '<span class="slot-cell">' +
            '<span class="slot-cell-label">状态</span>' +
            '<span class="slot-cell-value ' + status.className + '">' + status.text + '</span>' +
          '</span>' +
        '</span>' +
      '</button>'
    );
  }

  /**
   * 更新旋钮照片上 1~8 的高亮。
   * @returns {void}
   */
  function updateDial() {
    const pointer = $('#knobPointer');
    if (pointer) {
      // 0° 指向左侧档位 1，顺时针每档 180/7 度，到 180° 指向右侧档位 8
      const angle = state.selected * (180 / (SB.SLOT_COUNT - 1));
      pointer.style.setProperty('--knob-angle', angle.toFixed(2) + 'deg');
    }

    $$('.dial-num').forEach((button) => {
      const active = Number(button.dataset.slot) === state.selected;
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  /**
   * 渲染底部编辑面板。
   * @returns {void}
   */
  function renderEditor() {
    const entries = state.slots[state.selected];
    const count = SB.countKeys(entries);

    $('#editorSlotTitle').textContent = '档位 ' + (state.selected + 1);
    $('#editorModePill').textContent = getSlotMode(entries);
    $('#editorCount').textContent = count + ' / ' + SB.MAX_KEYS_PER_SLOT + ' 键';

    if (!entries.length) {
      $('#macroStrip').innerHTML = '<span class="macro-empty">从下方按键库选择按键，按顺序组成这一档的动作。</span>';
    } else {
      $('#macroStrip').innerHTML = entries
        .map((entry, index) => renderChip(entry, index, entries.length))
        .join('');
    }

    renderComboBar();
    updateActionButtons();
  }

  /**
   * 渲染宏条目芯片。
   * @param {object} entry 条目
   * @param {number} index 索引
   * @param {number} total 总数
   * @returns {string} HTML
   */
  function renderChip(entry, index, total) {
    let className = 'macro-chip';
    let content = escapeHtml(SB.entryLabel(entry));

    if (entry.type === 'combo') {
      className += ' is-combo';
      const mods = SB.sortModsForDisplay(entry.mods || []).map(SB.usageLabel).join(' + ');
      const keys = (entry.usages || []).map(SB.usageLabel).join(' + ');
      content =
        (mods ? '<span class="chip-mods">' + escapeHtml(mods) + '</span><span class="chip-plus"> + </span>' : '') +
        '<span class="chip-key">' + escapeHtml(keys) + '</span>';
    } else if (entry.type === 'modifier') {
      className += ' is-modifier';
      const mods = SB.sortModsForDisplay(entry.mods || []).map(SB.usageLabel).join(' + ');
      content = '<span class="chip-mods">' + escapeHtml(mods) + '</span>';
    } else if (entry.type === 'delay') {
      className += ' is-delay';
    }

    return (
      '<span class="' + className + '">' + content +
        '<button class="chip-remove" type="button" data-remove="' + index + '" aria-label="删除第 ' + (index + 1) + ' 项">×</button>' +
      '</span>' +
      (index < total - 1 ? '<span class="macro-sep" aria-hidden="true">›</span>' : '')
    );
  }

  /**
   * 渲染组合键待完成条。
   * @returns {void}
   */
  function renderComboBar() {
    const bar = $('#comboBar');
    if (!bar) return;
    bar.hidden = !state.comboActive;
    if (!state.comboActive) return;

    $('#comboMods').innerHTML = SB.MODIFIERS.map((item) => {
      const active = state.comboMods.has(item.usage);
      return (
        '<button class="mod-chip' + (active ? ' is-active' : '') + '" data-mod="' + item.usage +
        '" type="button" aria-pressed="' + active + '">' + item.name + '</button>'
      );
    }).join('');
  }

  /**
   * 同步按键面板中修饰键的选中态。
   * @returns {void}
   */
  function updateModifierButtons() {
    $$('#keyGrid [data-mod]').forEach((button) => {
      const active = state.comboMods.has(Number(button.dataset.mod));
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-pressed', String(active));
    });
  }

  /**
   * 渲染分类标签。
   * @returns {void}
   */
  function renderTabs() {
    $('#tabs').innerHTML = TABS.map((tab) => {
      const active = tab.id === state.tab;
      return (
        '<button class="tab' + (active ? ' is-active' : '') + '" role="tab" aria-selected="' + active +
        '" data-tab="' + tab.id + '" type="button">' + tab.name + '</button>'
      );
    }).join('');
  }

  /**
   * 渲染当前分类的按键网格。
   * @returns {void}
   */
  function renderKeyGrid() {
    const grid = $('#keyGrid');

    if (state.tab === 'combo') {
      const modifierHtml = SB.MODIFIERS.map((item) => {
        const active = state.comboMods.has(item.usage);
        return (
          '<button class="key-item" data-mod="' + item.usage + '" type="button" aria-pressed="' + active + '">' +
            '<span class="key-mark"><span class="key-check">✓</span></span>' +
            '<span class="key-label">' + item.name + '</span>' +
            '<span class="key-sub">' + item.en + '</span>' +
          '</button>'
        );
      }).join('');

      const comboHtml = SB.QUICK_COMBOS.map((item) => {
        return (
          '<button class="key-item" data-mods="' + item.mods.join(',') + '" data-usage="' + item.usage + '" type="button">' +
            '<span class="key-mark"></span>' +
            '<span class="key-label">' + item.label + '</span>' +
            '<span class="key-sub">' + item.en + '</span>' +
          '</button>'
        );
      }).join('');

      grid.innerHTML =
        '<div class="grid-section">修饰键（可多选，再点任意主键完成组合）</div>' + modifierHtml +
        '<div class="grid-section">常用组合键（点击直接添加）</div>' + comboHtml;
      updateModifierButtons();
      return;
    }

    const tab = SB.KEY_LIBRARY.find((item) => item.id === state.tab) || SB.KEY_LIBRARY[0];
    grid.innerHTML = tab.keys.map((keyDef) => {
      return (
        '<button class="key-item" data-usage="' + keyDef.usage + '" type="button">' +
          '<span class="key-mark"></span>' +
          '<span class="key-label' + (keyDef.big ? ' is-big' : '') + '">' + escapeHtml(keyDef.zh) + '</span>' +
          (keyDef.en ? '<span class="key-sub">' + escapeHtml(keyDef.en) + '</span>' : '') +
        '</button>'
      );
    }).join('');
  }

  /**
   * 更新连接状态与操作按钮。
   * @returns {void}
   */
  function updateConnectionUI() {
    const dot = $('#statusDot');
    dot.classList.toggle('is-online', state.connected && !state.busy);
    dot.classList.toggle('is-busy', state.busy);

    const canReconnect = !state.connected && transport.hasDevice;
    $('#deviceName').textContent = state.connected
      ? state.deviceName
      : (canReconnect ? state.deviceName + '（已断开）' : '未连接设备');

    const batteryPill = $('#batteryPill');
    batteryPill.hidden = !state.connected || state.battery == null;
    if (state.battery != null) batteryPill.textContent = '电量 ' + state.battery + '%';

    $('#connectBtn').textContent = state.connected ? '断开连接' : canReconnect ? '重新连接' : '连接设备';
    $('#sourcePill').textContent = state.source === 'device' ? '设备配置' : state.source === 'file' ? '已导入' : '示例数据';

    // 未连接时突出「连接/重新连接」，连接后突出「写入设备」
    $('#connectBtn').classList.toggle('primary', !state.connected);
    $('#writeBtn').classList.toggle('primary', state.connected);
    $('#writeBtn2').classList.toggle('primary', state.connected);

    if (!state.busy) {
      if (!state.connected) {
        if (canReconnect) {
          $('#deviceHint').textContent = '设备已断开。请按一下按钮：点「重新连接」继续读取，或直接点「写入设备」自动重连后写入。';
        } else {
          $('#deviceHint').textContent = state.source === 'demo'
            ? '点「连接设备」打开扫描窗口，然后按一下按钮，SuperButton 出现后立即选择。'
            : '未连接设备；当前配置来自本地。点「连接设备」后按一下按钮即可扫描。';
        }
      } else {
        $('#deviceHint').textContent = state.lastDeviceStream
          ? '已连接：修改后点击「写入设备」，会使用最近一次读取作为备份。'
          : '已连接：修改后点击「写入设备」保存。';
      }
    }

    updateActionButtons();
  }

  /**
   * 根据忙碌 / 连接状态刷新按钮可用性。
   * @returns {void}
   */
  function updateActionButtons() {
    const canUseDevice = !state.busy && (state.connected || transport.hasDevice);
    const bleSupported = 'bluetooth' in navigator && window.isSecureContext;

    $('#connectBtn').disabled = state.busy || !bleSupported;
    $('#scanAllBtn').disabled = state.busy || state.connected || !bleSupported;
    $('#readBtn').disabled = !canUseDevice;
    $('#writeBtn').disabled = !canUseDevice;
    $('#writeBtn2').disabled = !canUseDevice;
    $('#backupBtn').disabled = false;
    $('#restoreSlotBtn').disabled = state.busy || !isDirty(state.selected);
    $('#clearSlotBtn').disabled = state.busy || state.slots[state.selected].length === 0;
    $('#keyGrid').classList.toggle('is-disabled', state.busy);

    const connectBtn = $('#connectBtn');
    connectBtn.classList.toggle('is-loading', state.busy && !state.connected);
  }

  /**
   * 全量刷新界面。
   * @returns {void}
   */
  function renderAll() {
    renderSlots();
    renderEditor();
    updateConnectionUI();
  }

  /* ============================ 状态切换 ============================ */

  /**
   * 应用一份 8 档配置。
   * @param {object[][]} slots 8 档数据
   * @param {'demo'|'device'|'file'} source 来源
   * @returns {void}
   */
  function applyConfig(slots, source) {
    state.slots = normalizeSlots(slots);
    state.originals = clone(state.slots);
    state.source = source;
    state.pendingVerify = false;
    // 导入 / 示例配置不代表设备当前值，作废上一次的设备备份
    if (source !== 'device') state.lastDeviceStream = null;
    state.selected = Math.min(state.selected, SB.SLOT_COUNT - 1);
    resetCombo();
    renderAll();
    log.info('已载入配置', source, state.slots.map((entries) => SB.countKeys(entries)));
  }

  /**
   * 退出组合键待完成状态。
   * @returns {void}
   */
  function resetCombo() {
    state.comboActive = false;
    state.comboMods.clear();
    renderComboBar();
    updateModifierButtons();
  }

  /**
   * 选择档位。
   * @param {number} index 档位索引
   * @param {{scroll?: boolean}} [options] 是否在窄屏下滚动到编辑区
   * @returns {void}
   */
  function selectSlot(index, options) {
    if (index < 0 || index >= SB.SLOT_COUNT) return;
    const shouldScroll = !options || options.scroll !== false;
    state.selected = index;
    resetCombo();
    renderSlots();
    renderEditor();

    if (shouldScroll && window.matchMedia('(max-width: 1023px)').matches) {
      const editor = $('.editor');
      if (editor) editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  /**
   * 切换分类。
   * @param {string} tabId 分类 id
   * @returns {void}
   */
  function selectTab(tabId) {
    state.tab = tabId;
    renderTabs();
    renderKeyGrid();
  }

  /**
   * 进入 / 退出组合键模式，或切换某个修饰键。
   * @param {number} usage 修饰键 usage
   * @returns {void}
   */
  function toggleModifier(usage) {
    if (!state.comboActive) state.comboActive = true;
    if (state.comboMods.has(usage)) {
      state.comboMods.delete(usage);
    } else {
      state.comboMods.add(usage);
    }
    renderComboBar();
    updateModifierButtons();
  }

  /**
   * 追加一个条目，并检查每档 6 键上限。
   * @param {object} entry 条目
   * @returns {boolean} 是否成功
   */
  function addEntry(entry) {
    const currentCount = SB.countKeys(state.slots[state.selected]);
    const addCount = entry.type === 'combo' ? Math.max(1, (entry.usages || []).length) : 1;

    if (currentCount + addCount > SB.MAX_KEYS_PER_SLOT) {
      toast('每档最多 ' + SB.MAX_KEYS_PER_SLOT + ' 个键', 'warning');
      return false;
    }

    state.slots[state.selected].push(entry);
    renderSlots();
    renderEditor();
    return true;
  }

  /**
   * 处理普通按键点击。
   * @param {number} usage HID usage
   * @returns {void}
   */
  function handleKeyClick(usage) {
    if (state.busy) return;
    const keyDef = SB.getKeyDef(usage);

    if (state.comboActive) {
      if (keyDef && (keyDef.media || keyDef.mouse)) {
        toast('组合键不能包含多媒体或鼠标键', 'warning');
        return;
      }
      if (state.comboMods.size === 0) {
        toast('请先选择 Ctrl / Shift / Alt / Win，或取消组合键模式', 'warning');
        return;
      }
      const modifiers = Array.from(state.comboMods);
      if (addEntry({ type: 'combo', mods: modifiers, usages: [usage] })) {
        resetCombo();
      }
      return;
    }

    addEntry({ type: 'key', usage });
  }

  /**
   * 添加常用组合键。
   * @param {number[]} mods 修饰键
   * @param {number} usage 主键
   * @returns {void}
   */
  function handleQuickCombo(mods, usage) {
    if (state.busy) return;
    if (addEntry({ type: 'combo', mods, usages: [usage] })) {
      resetCombo();
    }
  }

  /* ============================ 设备操作 ============================ */

  /**
   * 连接 / 断开设备。
   * @param {{acceptAllDevices?: boolean}} [options] 是否使用全量扫描
   * @returns {Promise<void>} 完成
   */
  async function connectDevice(options) {
    if (state.connected) {
      transport.disconnect();
      state.connected = false;
      state.battery = null;
      updateConnectionUI();
      toast('已断开设备', 'info');
      return;
    }
    if (state.busy) return;

    const acceptAll = Boolean(options && options.acceptAllDevices);
    setBusy(true, acceptAll ? '正在显示附近所有蓝牙设备，请按一下按钮…' : '正在扫描：请按一下按钮，在弹窗中选择 SuperButton…');
    try {
      const info = await transport.connect(options);
      state.connected = true;
      state.deviceName = info.name;
      state.battery = info.battery;
      updateConnectionUI();
      toast('已连接 ' + info.name, 'success');
    } catch (error) {
      log.error('连接失败', error);
      const reason = SB.friendlyError(error);
      const hint = error && error.name === 'NotFoundError'
        ? '。若列表为空：请确认按钮已开机，并先在 Windows 蓝牙设置中删除/断开 SuperButton（被 HID 占用时不会广播）'
        : '';
      toast('连接失败：' + reason + hint, 'error', 9000);
      // 保留已选择的设备授权，允许按按钮后用「重新连接」重试，不必重新选设备
      state.connected = false;
      updateConnectionUI();
      return;
    } finally {
      setBusy(false);
    }

    await SB.delay(500);
    if (await confirmReadIfDirty()) {
      await readFromDevice();
    }
  }

  /**
   * 主动断开设备并释放设备对象。
   * @returns {void}
   */
  function disconnectDevice() {
    transport.disconnect();
    state.connected = false;
    state.battery = null;
    updateConnectionUI();
    toast('已断开设备', 'info');
  }

  /**
   * 等待用户按按钮唤醒广播，然后用已授权设备自动重连 20 次。
   * @returns {object} 传给 transport.reconnect 的重试策略
   */
  function wakeRetryOptions() {
    return {
      attempts: 20,
      interval: 1000,
      timeout: 6000,
      onAttempt: (attempt) => {
        if (attempt > 1) {
          $('#deviceHint').textContent = '正在等待按钮广播…（第 ' + attempt + ' 次，请按一下按钮）';
        }
      }
    };
  }

  /**
   * 确保当前有可用的 GATT 连接；已授权设备会静默重连，不弹选择器。
   * @param {object} [options] 重试策略
   * @returns {Promise<boolean>} 是否连接成功
   */
  async function ensureDeviceConnection(options) {
    if (state.connected) return true;
    if (!transport.hasDevice) return false;

    try {
      const info = await transport.reconnect(options);
      state.connected = true;
      state.deviceName = info.name;
      state.battery = info.battery;
      updateConnectionUI();
      log.info('设备已重新连接', info.name);
      return true;
    } catch (error) {
      log.error('重新连接失败', error);
      toast('重新连接失败：' + SB.friendlyError(error) + '。请按一下按钮后再试。', 'error', 8000);
      return false;
    }
  }

  /**
   * 用户点击「重新连接」：等待按钮唤醒并连接。
   * @returns {Promise<void>} 完成
   */
  async function reconnectDevice() {
    if (state.busy) return;
    setBusy(true, '请按一下 SuperButton，正在等待广播并连接…');
    const ok = await ensureDeviceConnection(wakeRetryOptions());
    setBusy(false);
    if (ok) toast('已重新连接 ' + state.deviceName, 'success');
  }

  /**
   * 读取会覆盖编辑区时先确认。
   * 有未保存修改、或当前配置尚未写入设备（file 来源）时提示。
   * @returns {Promise<boolean>} 是否继续读取
   */
  async function confirmReadIfDirty() {
    if (!hasDirty() && state.source !== 'file') return true;
    return askConfirm({
      title: '读取会覆盖当前配置',
      message: '编辑区里还有尚未写入设备的配置，读取设备会覆盖它们。是否继续？',
      okText: '继续读取'
    });
  }

  /**
   * 从设备读取 8 档配置。
   * @returns {Promise<void>} 完成
   */
  async function readFromDevice() {
    if (state.busy) return;

    if (!state.connected) {
      if (!transport.hasDevice) {
        toast('请先连接设备', 'warning');
        return;
      }
      setBusy(true, '请按一下 SuperButton，正在等待广播并连接…');
      const ok = await ensureDeviceConnection(wakeRetryOptions());
      setBusy(false);
      if (!ok) return;
      await SB.delay(300);
    }

    setBusy(true, '正在读取配置…');
    setProgress(0.05);

    try {
      const stream = await transport.download((progress) => {
        setProgress(Math.min(0.9, 0.05 + progress.chunks * 0.08));
        $('#deviceHint').textContent = '正在读取：' + progress.chunks + ' 个数据块（' + progress.bytes + ' 字节）';
      });
      const decoded = SB.decodeStream(stream);
      if (!decoded.endFound) throw new Error('配置流缺少结束标记 102');

      state.selected = 0;
      state.lastDeviceStream = Array.from(stream);
      applyConfig(decoded.slots, 'device');
      toast('已读取设备配置（8 档，' + stream.length + ' 字节）', 'success');
      decoded.warnings.forEach((warning) => log.warn('解析警告：' + warning));
    } catch (error) {
      log.error('读取失败', error);
      toast('读取失败：' + SB.friendlyError(error), 'error', 6500);
    } finally {
      setBusy(false);
    }
  }

  /**
   * 打开写入确认弹窗。
   * @returns {Promise<boolean>} 是否确认
   */
  function showWriteDialog() {
    $('#writeSummary').innerHTML = state.slots.map((entries, index) => {
      const text = entries.length ? entries.map(SB.entryLabel).join(' · ') : '未设置';
      return (
        '<div class="write-summary-item"><b>档位 ' + (index + 1) + '</b>' +
        '<span title="' + escapeHtml(text) + '">' + escapeHtml(text) + '</span></div>'
      );
    }).join('');

    const dialog = $('#writeDialog');
    if (dialog.open) dialog.close();
    dialog.showModal();

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        $('#confirmWriteBtn').removeEventListener('click', onConfirm);
        dialog.removeEventListener('close', onClose);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (dialog.open) dialog.close();
        resolve(value);
      };
      const onConfirm = () => finish(true);
      const onClose = () => finish(false);

      $('#confirmWriteBtn').addEventListener('click', onConfirm);
      dialog.addEventListener('close', onClose);
    });
  }

  /**
   * 执行写入：先自动备份，再上传，最后读回校验。
   * @returns {Promise<void>} 完成
   */
  async function performWrite() {
    if (state.busy) return;

    // 设备只在按键后短暂广播；如果已断开，等待用户按按钮后用已授权设备重连
    if (!state.connected) {
      if (!transport.hasDevice) {
        toast('请先连接设备', 'warning');
        return;
      }
      setBusy(true, '请按一下 SuperButton，正在等待广播并连接…');
      const reconnected = await ensureDeviceConnection(wakeRetryOptions());
      if (!reconnected) {
        setBusy(false);
        return;
      }
    }

    // 备份优先复用最近一次读取，避免在短暂广播窗口里多做一次下载；
    // 若上次写入后尚未校验，则必须重新读取，避免拿不确定的配置当备份
    const canReuseBackup = Boolean(state.lastDeviceStream && state.lastDeviceStream.length && !state.pendingVerify);
    setBusy(true, canReuseBackup ? '正在保存写入前备份…' : '正在读取并备份当前配置…');
    setProgress(0.04);

    let backupStream = null;
    if (canReuseBackup) {
      backupStream = Uint8Array.from(state.lastDeviceStream);
      log.info('使用最近一次设备读取作为写入前备份');
    } else {
      try {
        backupStream = await transport.download((progress) => {
          setProgress(Math.min(0.18, 0.04 + progress.chunks * 0.02));
          $('#deviceHint').textContent = '写入前备份：' + progress.chunks + ' 个数据块…';
        });
        state.lastDeviceStream = Array.from(backupStream);
      } catch (error) {
        log.error('备份失败，取消写入', error);
        setBusy(false);
        toast('备份失败，已取消写入：' + SB.friendlyError(error), 'error', 7000);
        return;
      }
    }

    let backupRecord = null;
    try {
      const decodedBackup = SB.decodeStream(backupStream);
      backupRecord = SB.backups.save({
        deviceName: state.deviceName,
        stream: Array.from(backupStream),
        slots: decodedBackup.slots,
        source: 'device'
      });
      downloadJson(
        {
          app: 'SuperButton Manager',
          version: 1,
          savedAt: new Date().toISOString(),
          deviceName: state.deviceName,
          stream: Array.from(backupStream),
          slots: decodedBackup.slots
        },
        timestampName('superbutton-backup')
      );
      log.info('写入前备份完成', backupRecord && backupRecord.id);
    } catch (error) {
      log.error('备份保存失败', error);
      setBusy(false);
      toast('备份保存失败，已取消写入', 'error', 7000);
      return;
    }

    // 如果刚才为了备份做了下载，设备可能已经断开，上传前再唤醒一次
    if (!transport.connected) {
      setBusy(true, '设备已断开，请再按一下按钮…');
      const reconnected = await ensureDeviceConnection(wakeRetryOptions());
      if (!reconnected) {
        setBusy(false);
        return;
      }
    }

    const expectedSlots = clone(state.slots);
    const expected = SB.encodeSlots(expectedSlots);

    setBusy(true, '正在写入 8 档配置…');
    setProgress(0.22);
    try {
      await transport.upload(expected, (progress) => {
        const ratio = 0.22 + 0.66 * (progress.done / progress.total);
        setProgress(ratio);
        $('#deviceHint').textContent = '正在写入 ' + progress.done + '/' + progress.total + ' 片…';
      });
    } catch (error) {
      log.error('写入失败', error);
      state.lastDeviceStream = null;
      try {
        await transport.reset();
      } catch (resetError) {
        log.warn('复位失败', resetError);
      }
      setBusy(false);
      toast('写入失败：' + SB.friendlyError(error), 'error', 8000);
      return;
    }

    // 上传已完成，设备可能因为广播窗口结束而断开：断开时标记「待校验」
    await SB.delay(300);

    if (!transport.connected) {
      state.lastDeviceStream = expected.slice();
      state.originals = clone(state.slots);
      state.source = 'device';
      state.pendingVerify = true;
      renderAll();
      setBusy(false);
      toast('写入命令已完成，但设备已断开，未能回读校验。请按按钮唤醒后用「读取配置」确认。', 'warning', 10000);
      return;
    }

    setBusy(true, '正在校验写入结果…');
    setProgress(0.9);
    try {
      const verified = await transport.download((progress) => {
        setProgress(Math.min(0.99, 0.9 + progress.chunks * 0.01));
      });

      const expectedTrimmed = SB.trimStream(expected);
      const verifiedTrimmed = SB.trimStream(Array.from(verified));
      if (!SB.sameBytes(expectedTrimmed, verifiedTrimmed)) {
        // 设备可能把配置重新编码（例如旧格式组合键），再做一次语义比对
        let semanticMatch = false;
        try {
          const verifiedSlots = SB.decodeStream(verified).slots;
          semanticMatch = JSON.stringify(verifiedSlots) === JSON.stringify(expectedSlots);
        } catch (decodeError) {
          log.warn('校验回读解码失败', decodeError);
        }

        if (!semanticMatch) {
          log.error('写入校验不一致', {
            expected: SB.toHex(expectedTrimmed),
            verified: SB.toHex(verifiedTrimmed)
          });
          state.lastDeviceStream = null;
          toast('写入后校验不一致，编辑内容未确认，请重试或从备份恢复', 'error', 9000);
          return;
        }
        log.warn('回读字节与写入不同，但 8 档语义一致，按成功处理', {
          expected: SB.toHex(expectedTrimmed),
          verified: SB.toHex(verifiedTrimmed)
        });
      }

      state.lastDeviceStream = expected.slice();
      state.originals = clone(state.slots);
      state.source = 'device';
      state.pendingVerify = false;
      renderAll();
      toast('写入成功，8 档配置已校验一致', 'success', 5000);
    } catch (error) {
      log.warn('写入后回读校验中断', error);
      state.lastDeviceStream = expected.slice();
      state.originals = clone(state.slots);
      state.source = 'device';
      state.pendingVerify = true;
      renderAll();
      toast('写入已完成，但回读校验被设备断开中断。请按按钮唤醒后用「读取配置」确认。', 'warning', 10000);
    } finally {
      setBusy(false);
    }
  }

  /**
   * 设置忙碌状态。
   * @param {boolean} busy 是否忙碌
   * @param {string} [label] 状态文案
   * @returns {void}
   */
  function setBusy(busy, label) {
    state.busy = busy;
    $('#progressTrack').hidden = !busy;
    if (!busy) setProgress(0);
    if (busy && label) $('#deviceHint').textContent = label;
    updateConnectionUI();
    updateActionButtons();
  }

  /**
   * 设置进度条。
   * @param {number} ratio 0~1
   * @returns {void}
   */
  function setProgress(ratio) {
    const value = Math.max(0, Math.min(1, Number(ratio) || 0));
    $('#progressBar').style.width = value * 100 + '%';
  }

  /* ============================ 备份与导入导出 ============================ */

  /**
   * 渲染备份列表。
   * @returns {void}
   */
  function renderBackups() {
    const list = SB.backups.list();
    const container = $('#backupList');

    if (!list.length) {
      container.innerHTML = '<li class="backup-empty">暂无备份记录。连接设备并写入时会自动生成备份。</li>';
      return;
    }

    container.innerHTML = list.map((item) => {
      const counts = Array.isArray(item.slots)
        ? item.slots.map((entries) => SB.countKeys(entries)).join(' / ')
        : '--';
      return (
        '<li class="backup-item">' +
          '<div class="backup-meta">' +
            '<div class="backup-time">' + formatTime(item.savedAt) + '</div>' +
            '<div class="backup-sub">' + escapeHtml(item.deviceName || 'SuperButton') + ' · ' +
              (item.stream ? item.stream.length : 0) + ' 字节 · ' + counts + ' 键</div>' +
          '</div>' +
          '<div class="backup-actions">' +
            '<button class="btn btn-sm" type="button" data-backup-load="' + item.id + '">载入</button>' +
            '<button class="btn btn-sm" type="button" data-backup-download="' + item.id + '">下载</button>' +
          '</div>' +
        '</li>'
      );
    }).join('');
  }

  /**
   * 导出当前编辑区配置。
   * @returns {void}
   */
  function exportCurrent() {
    const stream = SB.encodeSlots(state.slots);
    downloadJson(
      {
        app: 'SuperButton Manager',
        version: 1,
        savedAt: new Date().toISOString(),
        deviceName: state.deviceName,
        source: state.source,
        stream: stream,
        slots: state.slots
      },
      timestampName('superbutton-config')
    );
    toast('已导出当前配置', 'success');
  }

  /**
   * 处理导入文件。
   * @param {File} file 文件
   * @returns {Promise<void>} 完成
   */
  async function importFile(file) {
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      let slots;

      if (Array.isArray(data)) {
        slots = SB.decodeStream(new Uint8Array(data)).slots;
      } else if (data && Array.isArray(data.stream)) {
        slots = SB.decodeStream(new Uint8Array(data.stream)).slots;
      } else if (data && Array.isArray(data.slots)) {
        slots = data.slots;
      } else {
        throw new Error('文件缺少 stream 或 slots 字段');
      }

      const ok = await askConfirm({
        title: '导入配置？',
        message: '导入会覆盖当前编辑区，但不会自动写入按钮；确认后还需要点「写入设备」。',
        okText: '导入'
      });
      if (!ok) return;

      applyConfig(slots, 'file');
      closeDialog($('#backupDialog'));
      toast('已导入配置，请确认后写入设备', 'success');
    } catch (error) {
      log.error('导入失败', error);
      toast('导入失败：' + error.message, 'error', 6000);
    }
  }

  /* ============================ 弹窗 ============================ */

  /**
   * 打开弹窗。
   * @param {HTMLDialogElement} dialog 弹窗元素
   * @returns {void}
   */
  function openDialog(dialog) {
    if (!dialog || dialog.open) return;
    dialog.showModal();
  }

  /**
   * 关闭弹窗。
   * @param {HTMLDialogElement} dialog 弹窗元素
   * @returns {void}
   */
  function closeDialog(dialog) {
    if (dialog && dialog.open) dialog.close();
  }

  /**
   * 通用确认弹窗。
   * @param {{title: string, message: string, okText?: string}} options 选项
   * @returns {Promise<boolean>} 是否确认
   */
  function askConfirm(options) {
    const dialog = $('#confirmDialog');
    $('#confirmTitle').textContent = options.title || '确认';
    $('#confirmMessage').textContent = options.message || '';
    $('#confirmOkBtn').textContent = options.okText || '确定';

    if (dialog.open) dialog.close();
    dialog.showModal();

    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        $('#confirmOkBtn').removeEventListener('click', onOk);
        $('#confirmCancelBtn').removeEventListener('click', onCancel);
        dialog.removeEventListener('close', onClose);
      };
      const finish = (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (dialog.open) dialog.close();
        resolve(value);
      };
      const onOk = () => finish(true);
      const onCancel = () => finish(false);
      const onClose = () => finish(false);

      $('#confirmOkBtn').addEventListener('click', onOk);
      $('#confirmCancelBtn').addEventListener('click', onCancel);
      dialog.addEventListener('close', onClose);
    });
  }

  /* ============================ 旋钮只读诊断 ============================ */

  /** 诊断最长持续时间（毫秒），避免长时间占用蓝牙连接 */
  const DIAG_DURATION_MS = 120000;
  /** 诊断轮询间隔（毫秒） */
  const DIAG_POLL_MS = 700;
  /** 诊断记录上限 */
  const DIAG_MAX_SAMPLES = 200;

  /**
   * 把字节数组格式化为十六进制文本。
   * @param {Uint8Array} bytes 字节
   * @returns {string} 例：00 01 02
   */
  function diagHex(bytes) {
    return Array.from(bytes).map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
  }

  /**
   * 更新诊断面板状态文案。
   * @param {string} text 文案
   * @returns {void}
   */
  function setDiagStatus(text) {
    const element = $('#diagStatus');
    if (element) element.textContent = text;
  }

  /**
   * 同步诊断面板按钮的可用状态。
   * @returns {void}
   */
  function updateDiagButtons() {
    const startButton = $('#diagStartBtn');
    const stopButton = $('#diagStopBtn');
    const exportButton = $('#diagExportBtn');
    if (!startButton || !stopButton || !exportButton) return;

    startButton.disabled = state.diagActive || !state.connected || state.busy;
    stopButton.disabled = !state.diagActive;
    exportButton.disabled = state.diagSamples.length === 0;
  }

  /**
   * 向诊断日志追加一条读数。
   * @param {{time: string, source: string, hex: string}} sample 读数
   * @returns {void}
   */
  function appendDiagItem(sample) {
    const list = $('#diagLog');
    if (!list) return;

    const item = document.createElement('li');
    item.className = 'diag-item';

    const time = document.createElement('span');
    time.className = 'diag-time';
    time.textContent = formatTime(sample.time);

    const source = document.createElement('span');
    source.className = 'diag-source';
    source.textContent = sample.source;

    const value = document.createElement('code');
    value.className = 'diag-hex';
    value.textContent = sample.hex;

    item.append(time, source, value);
    list.appendChild(item);
    list.scrollTop = list.scrollHeight;
  }

  /**
   * 记录一次读数；只有读数变化时才写入日志。
   * @param {'通知'|'读取'} source 来源
   * @param {Uint8Array} bytes 20 字节读数
   * @returns {void}
   */
  function addDiagSample(source, bytes) {
    const hex = diagHex(bytes);
    if (hex === state.diagLastHex) return;

    state.diagLastHex = hex;
    const sample = { time: new Date().toISOString(), source, hex };
    state.diagSamples.push(sample);
    if (state.diagSamples.length > DIAG_MAX_SAMPLES) state.diagSamples.shift();
    appendDiagItem(sample);

    const unique = new Set(state.diagSamples.map((item) => item.hex)).size;
    setDiagStatus('已记录 ' + state.diagSamples.length + ' 条变化（' + unique + ' 种不同读数）。请继续依次旋转 1~8 档。');
    updateDiagButtons();
    log.info('[诊断] 读数变化', source, hex);
  }

  /**
   * 轮询读取 FFE1（只读，不发送配置命令）。
   * @returns {Promise<void>} 完成
   */
  async function pollDiag() {
    if (!state.diagActive || state.diagReading) return;

    if (!state.connected) {
      await stopDiag('设备已断开，诊断停止。');
      return;
    }
    if (Date.now() > state.diagDeadline) {
      await stopDiag('已达到 2 分钟上限，诊断自动停止。');
      return;
    }

    state.diagReading = true;
    try {
      const bytes = await transport.readRaw();
      if (state.diagActive) addDiagSample('读取', bytes);
    } catch (error) {
      log.warn('[诊断] 读取失败', error);
      setDiagStatus('读取失败：' + error.message + '。可停止后重试，或改为在按钮上按一下再试。');
    } finally {
      state.diagReading = false;
    }
  }

  /**
   * 开始只读诊断：尝试订阅通知，并以轮询读取作为兜底。
   * @returns {Promise<void>} 完成
   */
  async function startDiag() {
    if (state.diagActive) return;
    if (!state.connected) {
      toast('请先连接设备，再开始旋钮诊断', 'warning');
      return;
    }
    if (state.busy) {
      toast('设备正在读写配置，请稍后再试', 'warning');
      return;
    }

    state.diagActive = true;
    state.diagSamples = [];
    state.diagLastHex = '';
    state.diagDeadline = Date.now() + DIAG_DURATION_MS;
    $('#diagLog').innerHTML = '';
    updateDiagButtons();
    setDiagStatus('正在监听 FFE1…请依次把旋钮拧到 1~8 档，每档停留约 2 秒。');
    log.info('[诊断] 开始只读监听');

    try {
      state.diagStopNotify = await transport.startNotifications((bytes) => addDiagSample('通知', bytes));
      setDiagStatus('通知已开启；请依次旋转 1~8 档，每档停留约 2 秒。');
    } catch (error) {
      state.diagStopNotify = null;
      log.warn('[诊断] 通知不可用，使用只读轮询', error);
      setDiagStatus('通知不可用，已改用只读轮询；请依次旋转 1~8 档。');
      toast('FFE1 通知不可用，已改用只读轮询', 'warning');
    }

    // 订阅通知期间用户可能已停止或关闭面板，此时释放通知并退出
    if (!state.diagActive) {
      if (typeof state.diagStopNotify === 'function') {
        await state.diagStopNotify();
        state.diagStopNotify = null;
      }
      return;
    }

    await pollDiag();
    if (!state.diagActive) return;
    state.diagTimer = setInterval(pollDiag, DIAG_POLL_MS);
  }

  /**
   * 停止只读诊断并释放通知订阅。
   * @param {string} [message] 停止后的状态文案
   * @returns {Promise<void>} 完成
   */
  async function stopDiag(message) {
    if (!state.diagActive) return;

    state.diagActive = false;
    if (state.diagTimer) {
      clearInterval(state.diagTimer);
      state.diagTimer = null;
    }

    if (typeof state.diagStopNotify === 'function') {
      try {
        await state.diagStopNotify();
      } catch (error) {
        log.warn('[诊断] 停止通知失败', error);
      }
      state.diagStopNotify = null;
    }

    const unique = new Set(state.diagSamples.map((item) => item.hex)).size;
    updateDiagButtons();
    setDiagStatus(
      message ||
      (state.diagSamples.length
        ? '已停止：共记录 ' + state.diagSamples.length + ' 条变化，' + unique + ' 种不同读数。'
        : '已停止：没有记录到读数变化。')
    );
    log.info('[诊断] 已停止，样本数', state.diagSamples.length, '不同读数', unique);
  }

  /**
   * 打开旋钮诊断面板。
   * @returns {void}
   */
  function openDiag() {
    if (!state.connected) {
      toast('请先连接设备，再使用旋钮诊断', 'warning');
      return;
    }
    if (state.busy) {
      toast('设备正在读写配置，请稍后再试', 'warning');
      return;
    }
    setDiagStatus('已连接。点击「开始监听」，然后依次旋转 1~8 档；本页只读，不会写入任何配置。');
    updateDiagButtons();
    openDialog($('#diagDialog'));
  }

  /**
   * 导出诊断记录为 JSON 文件。
   * @returns {void}
   */
  function exportDiag() {
    if (!state.diagSamples.length) {
      toast('还没有记录到读数变化', 'warning');
      return;
    }
    downloadJson(
      {
        exportedAt: new Date().toISOString(),
        device: state.deviceName,
        battery: state.battery,
        readOnly: true,
        note: '旋钮只读诊断：仅读取或订阅 FFE1，未写入任何配置。',
        samples: state.diagSamples,
        uniqueValues: Array.from(new Set(state.diagSamples.map((item) => item.hex)))
      },
      timestampName('superbutton-knob-diag')
    );
    toast('诊断记录已导出', 'success');
  }

  /* ============================ 事件绑定 ============================ */

  /**
   * 绑定全部交互事件。
   * @returns {void}
   */
  function bindEvents() {
    // 档位卡片
    ['#slotsLeft', '#slotsRight'].forEach((selector) => {
      $(selector).addEventListener('click', (event) => {
        const card = event.target.closest('[data-slot]');
        if (card) selectSlot(Number(card.dataset.slot));
      });
    });

    // 旋钮上的 1~8 刻度
    $('#knobDial').addEventListener('click', (event) => {
      const target = event.target.closest('[data-slot]');
      if (target) selectSlot(Number(target.dataset.slot), { scroll: false });
    });

    // 分类标签
    $('#tabs').addEventListener('click', (event) => {
      const tab = event.target.closest('[data-tab]');
      if (tab) selectTab(tab.dataset.tab);
    });

    // 按键网格
    $('#keyGrid').addEventListener('click', (event) => {
      const modifier = event.target.closest('[data-mod]');
      if (modifier) {
        toggleModifier(Number(modifier.dataset.mod));
        return;
      }

      const quickCombo = event.target.closest('[data-mods]');
      if (quickCombo) {
        const mods = quickCombo.dataset.mods.split(',').map(Number).filter(Boolean);
        handleQuickCombo(mods, Number(quickCombo.dataset.usage));
        return;
      }

      const keyButton = event.target.closest('[data-usage]');
      if (keyButton) handleKeyClick(Number(keyButton.dataset.usage));
    });

    // 宏芯片删除
    $('#macroStrip').addEventListener('click', (event) => {
      const removeButton = event.target.closest('[data-remove]');
      if (!removeButton || state.busy) return;
      const index = Number(removeButton.dataset.remove);
      state.slots[state.selected].splice(index, 1);
      renderSlots();
      renderEditor();
    });

    // 组合条修饰键与取消
    $('#comboBar').addEventListener('click', (event) => {
      const modifier = event.target.closest('[data-mod]');
      if (modifier) {
        toggleModifier(Number(modifier.dataset.mod));
        return;
      }
      if (event.target.closest('#cancelComboBtn')) {
        resetCombo();
      }
    });

    // 恢复 / 清空
    $('#restoreSlotBtn').addEventListener('click', () => {
      state.slots[state.selected] = clone(state.originals[state.selected]);
      resetCombo();
      renderSlots();
      renderEditor();
      toast('已恢复档位 ' + (state.selected + 1) + ' 到上次读取的状态', 'info');
    });

    $('#clearSlotBtn').addEventListener('click', async () => {
      const ok = await askConfirm({
        title: '清空档位 ' + (state.selected + 1) + '？',
        message: '会移除这一档的全部按键；写入设备前不会影响按钮里的配置。',
        okText: '清空'
      });
      if (!ok) return;
      state.slots[state.selected] = [];
      resetCombo();
      renderSlots();
      renderEditor();
    });

    // 设备操作
    $('#connectBtn').addEventListener('click', () => {
      if (state.connected) {
        disconnectDevice();
        return;
      }
      if (transport.hasDevice) {
        reconnectDevice();
        return;
      }
      connectDevice();
    });
    $('#scanAllBtn').addEventListener('click', () => connectDevice({ acceptAllDevices: true }));
    $('#readBtn').addEventListener('click', async () => {
      if (await confirmReadIfDirty()) await readFromDevice();
    });
    $('#writeBtn').addEventListener('click', requestWrite);
    $('#writeBtn2').addEventListener('click', requestWrite);

    transport.onDisconnect = () => {
      state.connected = false;
      state.battery = null;
      updateConnectionUI();
      stopDiag('设备已断开，诊断停止。');
      toast('设备连接已断开', 'warning');
      log.warn('GATT 断开');
    };

    // 旋钮只读诊断
    $('#diagBtn').addEventListener('click', openDiag);
    $('#diagStartBtn').addEventListener('click', startDiag);
    $('#diagStopBtn').addEventListener('click', () => stopDiag());
    $('#diagExportBtn').addEventListener('click', exportDiag);
    $('#diagDialog').addEventListener('close', () => stopDiag('诊断已关闭，监听已停止。'));

    // 备份 / 恢复
    $('#backupBtn').addEventListener('click', () => {
      renderBackups();
      openDialog($('#backupDialog'));
    });
    $('#exportBtn').addEventListener('click', exportCurrent);
    $('#importBtn').addEventListener('click', () => $('#importFile').click());
    $('#importFile').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      if (file) importFile(file);
      event.target.value = '';
    });

    $('#backupList').addEventListener('click', async (event) => {
      const loadButton = event.target.closest('[data-backup-load]');
      const downloadButton = event.target.closest('[data-backup-download]');

      if (loadButton) {
        const item = SB.backups.list().find((backup) => backup.id === loadButton.dataset.backupLoad);
        if (!item) return;
        const slots = item.slots || (item.stream ? SB.decodeStream(new Uint8Array(item.stream)).slots : null);
        if (!slots) {
          toast('这条备份缺少配置数据', 'error');
          return;
        }
        const ok = await askConfirm({
          title: '载入这份备份？',
          message: '备份会覆盖当前编辑区，但不会自动写入按钮。',
          okText: '载入'
        });
        if (!ok) return;
        applyConfig(slots, 'file');
        closeDialog($('#backupDialog'));
        toast('备份已载入编辑区，请确认后写入设备', 'success');
        return;
      }

      if (downloadButton) {
        const item = SB.backups.list().find((backup) => backup.id === downloadButton.dataset.backupDownload);
        if (!item) return;
        downloadJson(item, timestampName('superbutton-backup'));
      }
    });

    // 帮助
    $('#helpBtn').addEventListener('click', () => openDialog($('#helpDialog')));

    // 通用关闭按钮
    document.addEventListener('click', (event) => {
      const closer = event.target.closest('[data-close], [data-confirm-cancel]');
      if (!closer) return;
      const dialog = closer.closest('dialog');
      if (dialog) dialog.close();
    });

    // 点击遮罩关闭
    $$('dialog').forEach((dialog) => {
      dialog.addEventListener('click', (event) => {
        if (event.target === dialog) dialog.close();
      });
    });

    // 离开页面前提醒未保存编辑
    window.addEventListener('beforeunload', (event) => {
      if (hasDirty()) {
        event.preventDefault();
        event.returnValue = '';
      }
    });
  }

  /**
   * 处理写入按钮。
   * @returns {Promise<void>} 完成
   */
  async function requestWrite() {
    if (state.busy) return;
    if (!state.connected && !transport.hasDevice) {
      toast('请先连接设备', 'warning');
      return;
    }
    const ok = await showWriteDialog();
    if (ok) await performWrite();
  }

  /* ============================ PWA / 能力检测 ============================ */

  /**
   * 检测 Web Bluetooth 与安全上下文，并显示提示。
   * @returns {void}
   */
  function updateCapability() {
    const banner = $('#unsupportedBanner');
    const secure = window.isSecureContext;
    const hasBluetooth = 'bluetooth' in navigator;
    let message = '';

    if (!secure) {
      message = '当前环境不是安全上下文（HTTPS / localhost），无法调用 Web Bluetooth；你仍可以浏览和编辑配置。';
    } else if (!hasBluetooth) {
      message = '当前浏览器不支持 Web Bluetooth。请使用 Chrome / Edge（桌面或安卓）；你仍可以浏览和编辑配置。';
    }

    banner.hidden = !message;
    banner.textContent = message;
    $('#connectBtn').disabled = Boolean(message) || state.busy;
    if (!message) $('#deviceHint').textContent = '点「连接设备」打开扫描窗口，然后按一下按钮，SuperButton 出现后立即选择。';
  }

  /**
   * 注册 Service Worker 并处理安装提示。
   * @returns {void}
   */
  function setupPwa() {
    if ('serviceWorker' in navigator && location.protocol !== 'file:') {
      window.addEventListener('load', () => {
        navigator.serviceWorker
          .register('sw.js')
          .then((registration) => log.info('Service Worker 已注册', registration.scope))
          .catch((error) => log.warn('Service Worker 注册失败', error));
      });
    }

    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      state.installPrompt = event;
      $('#installBtn').hidden = false;
      log.info('PWA 安装提示已就绪');
    });

    $('#installBtn').addEventListener('click', async () => {
      if (!state.installPrompt) return;
      state.installPrompt.prompt();
      try {
        const choice = await state.installPrompt.userChoice;
        log.info('安装选择', choice.outcome);
        if (choice.outcome === 'accepted') toast('正在安装到设备…', 'success');
      } catch (error) {
        log.warn('安装提示失败', error);
      }
      state.installPrompt = null;
      $('#installBtn').hidden = true;
    });

    window.addEventListener('appinstalled', () => {
      $('#installBtn').hidden = true;
      toast('已安装到设备', 'success');
    });
  }

  /* ============================ 启动 ============================ */

  /**
   * 应用启动：载入示例配置、绑定事件、渲染、检测能力。
   * @returns {void}
   */
  function init() {
    try {
      const decoded = SB.decodeStream(SB.DEMO_STREAM);
      state.slots = normalizeSlots(decoded.slots);
      state.originals = clone(state.slots);
      state.source = 'demo';

      renderTabs();
      renderKeyGrid();
      bindEvents();
      setupTheme();
      renderAll();
      updateCapability();
      setupPwa();

      log.info('管理端已启动，示例档位按键数', state.slots.map((entries) => SB.countKeys(entries)));
    } catch (error) {
      log.error('初始化失败', error);
      const banner = $('#unsupportedBanner');
      banner.hidden = false;
      banner.textContent = '页面初始化失败：' + error.message;
    }
  }

  init();
})();
