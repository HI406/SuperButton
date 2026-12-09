/**
 * 主题预加载脚本。
 * 在样式表加载前读取本地主题偏好并写入 html[data-theme]，
 * 避免深色 / 浅色主题在首帧闪烁；跟随系统时按当前系统配色解析。
 */
(function () {
  'use strict';

  /** 主题偏好的本地存储键，与 app.js 保持一致 */
  var THEME_KEY = 'superbutton.theme.v1';

  try {
    var stored = localStorage.getItem(THEME_KEY);
    var preference = stored === 'dark' || stored === 'light' || stored === 'system' ? stored : 'system';
    var prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    var resolved = preference === 'system' ? (prefersDark ? 'dark' : 'light') : preference;

    document.documentElement.setAttribute('data-theme', resolved);
    document.documentElement.setAttribute('data-theme-mode', preference);

    // 同步浏览器地址栏 / 安卓状态栏颜色
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', resolved === 'dark' ? '#1e1e1e' : '#f4f5f7');
  } catch (error) {
    // 隐私模式等场景下 localStorage 不可用时，按深色兜底
    document.documentElement.setAttribute('data-theme', 'dark');
    document.documentElement.setAttribute('data-theme-mode', 'system');
  }
})();
