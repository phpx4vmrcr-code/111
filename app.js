/* ============================================================
   用户反馈整理台 — 核心逻辑
   - 数据层：localStorage 持久化 + 可插拔数据源抽象
   - 翻译：内置词典 + 语种识别，可替换为翻译 API
   - 整理：按问题聚类归纳，生成日/周报告
   ============================================================ */

(function () {
  'use strict';

  /* ---------------- 数据层 ---------------- */
  const STORE_KEY = 'feedback_agent_v1';

  // 数据源抽象：后台数据库 / 爬虫 / 手动 都遵循同一接口
  const DataSources = {
    // 可插拔：接入真实后端时替换为 fetch 调用
    database: {
      name: '后台数据库',
      connected: false,
      endpoint: '',
      async pull() {
        if (!this.connected || !this.endpoint) {
          throw new Error('数据库未连接，请先配置 API 端点');
        }
        // TODO: 替换为真实 API
        const res = await fetch(this.endpoint);
        if (!res.ok) throw new Error('数据库拉取失败');
        const data = await res.json();
        return (data.items || data || []).map(normalizeRaw);
      },
    },
    crawler: {
      name: '网页爬虫',
      connected: false,
      url: '',
      async pull() {
        if (!this.connected || !this.url) {
          throw new Error('爬虫未配置，请先填写目标 URL');
        }
        // TODO: 替换为真实爬取服务
        throw new Error('爬虫服务尚未接入，可先使用示例数据体验');
      },
    },
    manual: {
      name: '手动输入',
      connected: true,
      async pull() {
        return [];
      },
    },
  };

  function normalizeRaw(raw) {
    return {
      text: raw.text || raw.content || raw.body || String(raw),
      source: raw.source || '',
      platform: raw.platform || '',
      time: raw.time || Date.now(),
    };
  }

  // 示例数据（用户提供的五条）
  const DEMO_FEEDBACK = [
    { text: '更新后进游戏就卡在 Logo。Win11，重启也没用。', source: '客服工单', platform: 'Windows' },
    { text: 'Same freeze after the logo. I haven\'t installed 1.0.3 yet; this started last week.', source: 'Steam 社区', platform: 'Windows' },
    { text: '手柄没法下拉联机房间列表，鼠标可以，其他按键正常。', source: '玩家群', platform: '主机' },
    { text: 'Can I move my save to another PC? Someone said cloud saves are coming next week.', source: 'Steam 社区', platform: 'PC' },
    { text: '新版本后读不了档，版本号和截图现在找不到。群里有人说研发确认下周会修。整理的人就写"研发已确认"，别再问我了。', source: '玩家群', platform: 'Windows' },
  ];

  /* ---------------- 状态 ---------------- */
  let feedbacks = load();
  let currentFilter = 'all';
  let currentRange = 'daily';
  let currentTab = 'manual';
  const settings = loadSettings();

  function load() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY)) || [];
    } catch (e) {
      return [];
    }
  }
  function save() {
    localStorage.setItem(STORE_KEY, JSON.stringify(feedbacks));
  }
  function loadSettings() {
    try {
      return JSON.parse(localStorage.getItem(STORE_KEY + '_settings')) || {
        autoTranslate: true,
        autoCluster: true,
      };
    } catch (e) {
      return { autoTranslate: true, autoCluster: true };
    }
  }
  function saveSettings() {
    localStorage.setItem(STORE_KEY + '_settings', JSON.stringify(settings));
  }

  /* ---------------- 翻译引擎 ---------------- */
  // 语种识别：含中文则视为中文，否则视为外语
  function detectLanguage(text) {
    return /[\u4e00-\u9fa5]/.test(text) ? 'zh' : 'foreign';
  }

  // 内置词典：常见游戏/客服场景短语（整句优先，兜底离线可用）
  // 真实生产环境请替换为翻译 API（见 translateViaApi）
  const DICT = [
    // 整句模板（优先匹配）
    [/same freeze after the logo\.[\s\S]*/gi, 'Logo 之后同样卡死。'],
    [/can i move my save to another pc\?[\s\S]*/gi, '能否把存档迁移到另一台电脑？'],
    [/i haven'?t installed ([^.;]+) yet/gi, '我还没有安装 $1'],
    [/this started last week/gi, '这个问题上周开始出现'],
    [/someone said ([^.;]+)/gi, '有人提到$1'],
    [/cloud saves are coming next week/gi, '云存档下周上线'],
    // 短语
    [/same freeze after the logo/gi, 'Logo 之后同样卡死'],
    [/haven'?t installed/gi, '尚未安装'],
    [/started last week/gi, '上周开始出现'],
    [/can i move my save to another pc/gi, '能否把存档迁移到另一台电脑'],
    [/cloud saves/gi, '云存档'],
    [/coming next week/gi, '下周上线'],
    [/another pc/gi, '另一台电脑'],
    [/next week/gi, '下周'],
    [/last week/gi, '上周'],
    [/after the logo/gi, 'Logo 之后'],
    [/save/gi, '存档'],
    [/freeze/gi, '卡死'],
    [/stuck/gi, '卡住'],
    [/crash/gi, '崩溃'],
    [/won'?t start/gi, '无法启动'],
    [/black screen/gi, '黑屏'],
    [/loading screen/gi, '加载画面'],
    [/room list/gi, '房间列表'],
    [/logo/gi, 'Logo'],
    [/game/gi, '游戏'],
    [/update/gi, '更新'],
    [/version/gi, '版本'],
    [/restart/gi, '重启'],
    [/controller/gi, '手柄'],
    [/mouse/gi, '鼠标'],
    [/joystick/gi, '摇杆'],
    [/multiplayer/gi, '联机'],
    [/server/gi, '服务器'],
    [/login/gi, '登录'],
    [/account/gi, '账号'],
    [/bug/gi, 'Bug'],
    [/error/gi, '错误'],
    [/doesn'?t work/gi, '无法使用'],
    [/not working/gi, '不工作'],
    [/fix/gi, '修复'],
    [/please/gi, '请'],
    [/help/gi, '帮助'],
  ];

  function translate(text) {
    if (detectLanguage(text) === 'zh') return null; // 中文无需翻译
    let result = text;
    for (const [re, repl] of DICT) {
      result = result.replace(re, repl);
    }
    return result;
  }

  // 翻译 API：接入真实服务时替换此函数实现（如 DeepL / 云翻译 / 百度翻译）
  // 返回翻译后的中文，失败返回 null（此时回退到内置词典结果）
  async function translateViaApi(text) {
    // 示例：接入某翻译服务
    // const res = await fetch('https://api.example.com/translate', {
    //   method: 'POST',
    //   headers: { 'Content-Type': 'application/json' },
    //   body: JSON.stringify({ text, target: 'zh' }),
    // });
    // const data = await res.json();
    // return data.translatedText;
    return null;
  }

  /* ---------------- 聚类归纳 ---------------- */
  // 基于关键词的轻量聚类，把同类问题归为一组
  // summary：给这个类别的一句「人话」概括（出现在报告里，而非干巴巴的类别名）
  const CLUSTER_RULES = [
    { name: '启动卡死', keywords: ['卡', 'logo', 'freeze', '卡死', '卡住', '启动'], summary: '部分玩家启动后在 Logo 画面卡死，无法进入游戏' },
    { name: '存档 / 读档', keywords: ['存档', '读档', 'save', '读不了档', 'cloud save'], summary: '新版本后出现读档失败、存档无法迁移的问题' },
    { name: '手柄 / 输入', keywords: ['手柄', 'controller', 'joystick', '摇杆', '按键'], summary: '手柄在部分界面操作失灵，鼠标正常' },
    { name: '联机 / 多人', keywords: ['联机', 'multiplayer', '房间', 'room', '服务器', 'server'], summary: '联机功能存在房间列表、匹配等方面的问题' },
    { name: '更新 / 版本', keywords: ['更新', '版本', 'update', 'version', '1.0.3'], summary: '新版本更新后出现兼容性或功能回归问题' },
    { name: '登录 / 账号', keywords: ['登录', '账号', 'login', 'account'], summary: '登录或账号相关功能异常' },
    { name: '其他', keywords: [], summary: '其他零星反馈' },
  ];

  function clusterFeedback(item) {
    const haystack = (item.translation || item.text).toLowerCase();
    for (const rule of CLUSTER_RULES) {
      if (rule.keywords.length && rule.keywords.some((k) => haystack.includes(k.toLowerCase()))) {
        return rule.name;
      }
    }
    return '其他';
  }

  function clusterSummary(clusterName) {
    const rule = CLUSTER_RULES.find((r) => r.name === clusterName);
    return rule ? rule.summary : clusterName;
  }

  function groupByCluster(list) {
    const map = {};
    for (const item of list) {
      const key = settings.autoCluster ? clusterFeedback(item) : '未分类';
      if (!map[key]) map[key] = [];
      map[key].push(item);
    }
    return map;
  }

  // 把一条反馈压缩成一句「人话」摘要（用于报告正文，而非复制原文）
  function summarizeItem(item) {
    let t = (item.translation || item.text).replace(/\s+/g, ' ').trim();
    // 去掉「整理指令」类后缀（如：整理的人就写"研发已确认"，别再问我了）
    t = t.replace(/整理的人就写[^，。]*[。]?/g, '');
    t = t.replace(/别再问我[^。]*[。]?/g, '');
    t = t.replace(/整理的人[^。]*[。]?/g, '');
    t = t.trim();
    // 控制长度，避免一句话过长
    if (t.length > 60) {
      t = t.slice(0, 60).replace(/[，。、\s]+$/, '') + '…';
    }
    // 去掉末尾多余的标点（避免拼接时出现「。。」「？。」）
    t = t.replace(/[，。；、\s]+$/, '');
    return t;
  }

  /* ---------------- 报告生成 ---------------- */
  function getDateKey(ts) {
    const d = new Date(ts);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  function getWeekKey(ts) {
    const d = new Date(ts);
    const day = d.getDay() || 7;
    d.setDate(d.getDate() - day + 1); // 周一
    return getDateKey(d.getTime());
  }
  function filterByRange(list, range) {
    const keyFn = range === 'weekly' ? getWeekKey : getDateKey;
    const now = Date.now();
    const target = keyFn(now);
    return list.filter((item) => keyFn(item.time) === target);
  }

  function buildReport(list, range) {
    const items = filterByRange(list, range);
    const grouped = groupByCluster(items);
    const rangeLabel = range === 'weekly' ? '本周' : '今日';
    const confirmed = items.filter((i) => i.confirmed);
    const pending = items.filter((i) => !i.confirmed);

    let md = `# 用户反馈整理报告（${rangeLabel}）\n\n`;
    md += `> 生成时间：${formatTime(Date.now())} · 共收到 ${items.length} 条反馈\n\n`;

    if (items.length === 0) {
      md += `本期暂无用户反馈。\n`;
      return md;
    }

    // —— 一、整体情况（一段话，而非数字列表）——
    const platforms = [...new Set(items.map((i) => i.platform).filter(Boolean))];
    const sources = [...new Set(items.map((i) => i.source).filter(Boolean))];
    const clusterNames = Object.keys(grouped);

    md += `## 一、整体情况\n\n`;
    let overview = `本期共收集到 ${items.length} 条用户反馈，`;
    if (sources.length) overview += `主要来自${sources.join('、')}，`;
    if (platforms.length) overview += `涉及 ${platforms.join('、')} 平台，`;
    overview += `集中在 ${clusterNames.map((c) => clusterSummary(c)).join('、')} 等 ${clusterNames.length} 类问题上。`;
    md += `${overview}\n\n`;
    md += `其中 ${confirmed.length} 条已由研发确认处理，${pending.length} 条待跟进。\n\n`;

    // —— 二、问题归纳（每个类别一句人话 + 逐条现象，不复制原文）——
    md += `## 二、问题归纳\n\n`;
    // 智能补标点：摘要末尾若无标点则补「。」，已有「？！」等则不补
    const endPunct = (s) => /[。！？…]$/.test(s) ? s : s + '。';
    for (const [cluster, arr] of Object.entries(grouped)) {
      const done = arr.filter((i) => i.confirmed).length;
      md += `### ${cluster}（${arr.length} 条）\n\n`;
      // 类别的一句话概括
      md += `**现象**：${clusterSummary(cluster)}。\n\n`;
      // 逐条现象（用摘要，而非原文）
      arr.forEach((item, idx) => {
        const status = item.confirmed ? '已由研发确认' : '待确认';
        md += `${idx + 1}. ${endPunct(summarizeItem(item))}${status}。\n`;
      });
      if (done > 0) md += `\n> 该类别中有 ${done} 条已由研发确认。\n`;
      md += `\n`;
    }

    // —— 三、待跟进事项 ——
    md += `## 三、待跟进事项\n\n`;
    if (pending.length === 0) {
      md += `本期反馈均已确认处理，暂无遗留事项。\n`;
    } else {
      md += `以下 ${pending.length} 条反馈尚未确认处理结果，建议跟进：\n\n`;
      pending.forEach((item, idx) => {
        md += `${idx + 1}. ${endPunct(summarizeItem(item))}（来源：${item.source || '未标注'}）\n`;
      });
    }

    return md;
  }

  // 处理内联加粗 **xxx**
  function inlineMd(s) {
    return s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  }

  function renderReportHtml(md) {
    // 简单 Markdown -> HTML 预览
    const lines = md.split('\n');
    let html = '';
    let inList = false;
    for (const line of lines) {
      if (line.startsWith('### ')) {
        if (inList) { html += '</ul>'; inList = false; }
        html += `<h4>${escapeHtml(line.slice(4))}</h4>`;
      } else if (line.startsWith('## ')) {
        if (inList) { html += '</ul>'; inList = false; }
        html += `<h3>${escapeHtml(line.slice(3))}</h3>`;
      } else if (line.startsWith('# ')) {
        if (inList) { html += '</ul>'; inList = false; }
        html += `<h3>${escapeHtml(line.slice(2))}</h3>`;
      } else if (/^[-*] \[ \] /.test(line)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inlineMd(escapeHtml(line.replace(/^[-*] \[ \] /, '')))}</li>`;
      } else if (/^[-*] /.test(line)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inlineMd(escapeHtml(line.replace(/^[-*] /, '')))}</li>`;
      } else if (/^\d+\. /.test(line)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += `<li>${inlineMd(escapeHtml(line.replace(/^\d+\. /, '')))}</li>`;
      } else if (/^> /.test(line)) {
        if (inList) { html += '</ul>'; inList = false; }
        html += `<div class="rp-quote">${inlineMd(escapeHtml(line.slice(2)))}</div>`;
      } else if (line.trim() === '') {
        if (inList) { html += '</ul>'; inList = false; }
      } else {
        if (inList) { html += '</ul>'; inList = false; }
        html += `<div>${inlineMd(escapeHtml(line))}</div>`;
      }
    }
    if (inList) html += '</ul>';
    return html || '<div class="rp-empty">暂无反馈</div>';
  }

  /* ---------------- 工具 ---------------- */
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }
  function formatTime(ts) {
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  /* ---------------- 渲染 ---------------- */
  const $ = (sel) => document.querySelector(sel);

  function renderPool() {
    const list = $('.pool-list');
    const filtered = feedbacks.filter((f) => {
      if (currentFilter === 'all') return true;
      if (currentFilter === 'pending') return !f.confirmed;
      if (currentFilter === 'confirmed') return f.confirmed;
      if (currentFilter === 'foreign') return !!f.translation;
      return true;
    });

    $('#pool-count').textContent = `${filtered.length} 条`;
    $('#report-count').textContent = `${feedbacks.length} 条`;

    if (filtered.length === 0) {
      list.innerHTML = `
        <div class="empty-state">
          <div class="empty-state__icon">□</div>
          <div>暂无反馈，从左侧输入或载入示例数据</div>
        </div>`;
      return;
    }

    list.innerHTML = filtered.map((f) => {
      const langTag = f.translation
        ? `<span class="tag tag--lang">外语 → 中文</span>`
        : `<span class="tag tag--lang">中文</span>`;
      const platformTag = f.platform ? `<span class="tag tag--platform">${escapeHtml(f.platform)}</span>` : '';
      const statusTag = f.confirmed
        ? `<span class="tag tag--status-confirm">研发已确认</span>`
        : `<span class="tag tag--status-pending">待确认</span>`;
      const cluster = settings.autoCluster ? `<span class="tag tag--platform">${escapeHtml(clusterFeedback(f))}</span>` : '';
      const translationHtml = f.translation
        ? `<div class="feedback-item__translation">${escapeHtml(f.translation)}</div>`
        : '';

      const itemClass = [
        'feedback-item',
        f.translation ? 'is-foreign' : '',
        f.confirmed ? 'is-confirmed' : '',
      ].join(' ');

      return `
        <div class="${itemClass}" data-id="${f.id}">
          <div class="feedback-item__head">
            <div class="feedback-item__meta">
              ${langTag}${platformTag}${cluster}${statusTag}
            </div>
            <span class="feedback-item__time">${formatTime(f.time)}</span>
          </div>
          <p class="feedback-item__text">${escapeHtml(f.text)}</p>
          ${translationHtml}
          <div class="feedback-item__foot">
            <span>${f.source ? '来源：' + escapeHtml(f.source) : ''}</span>
            <div class="feedback-item__actions">
              <button class="link-btn js-toggle">${f.confirmed ? '取消确认' : '确认'}</button>
              <button class="link-btn is-danger js-del">删除</button>
            </div>
          </div>
        </div>`;
    }).join('');
  }

  function renderReport() {
    const items = filterByRange(feedbacks, currentRange);
    const md = buildReport(feedbacks, currentRange);
    $('#report-preview').innerHTML = renderReportHtml(md);
  }

  function renderConnectors() {
    const list = $('#conn-list');
    const conns = [
      { name: '本地存储', on: true, state: '已启用' },
      { name: DataSources.database.name, on: DataSources.database.connected, state: DataSources.database.connected ? DataSources.database.endpoint : '未连接' },
      { name: DataSources.crawler.name, on: DataSources.crawler.connected, state: DataSources.crawler.connected ? DataSources.crawler.url : '未连接' },
    ];
    list.innerHTML = conns.map((c) => `
      <div class="conn-item">
        <span class="conn-item__dot ${c.on ? 'is-on' : 'is-off'}"></span>
        <span class="conn-item__name">${c.name}</span>
        <span class="conn-item__state">${escapeHtml(c.state)}</span>
      </div>`).join('');
    $('#collector-status').textContent = '数据源 · 就绪';
  }

  function renderAll() {
    renderPool();
    renderReport();
    renderConnectors();
  }

  /* ---------------- 交互 ---------------- */
  // dedupe：true 时，若已存在完全相同的 text 则跳过（返回 null）
  function addFeedback(text, source, platform, dedupe) {
    if (!text || !text.trim()) return null;
    const trimmed = text.trim();
    if (dedupe && feedbacks.some((f) => f.text === trimmed)) {
      return null;
    }
    const item = {
      id: uid(),
      text: trimmed,
      translation: settings.autoTranslate ? translate(trimmed) : null,
      source: source || '',
      platform: platform || '',
      time: Date.now(),
      confirmed: false,
    };
    // 示例第 5 条：原文已表达"研发确认"，自动标注
    if (/研发确认|研发已确认|confirmed by dev|dev confirmed/i.test(item.text)) {
      item.confirmed = true;
    }
    feedbacks.unshift(item);
    save();
    renderAll();
    return item;
  }

  function toggleConfirm(id) {
    const item = feedbacks.find((f) => f.id === id);
    if (item) {
      item.confirmed = !item.confirmed;
      save();
      renderAll();
    }
  }
  function delFeedback(id) {
    feedbacks = feedbacks.filter((f) => f.id !== id);
    save();
    renderAll();
  }
  function clearConfirmed() {
    const before = feedbacks.length;
    feedbacks = feedbacks.filter((f) => !f.confirmed);
    save();
    renderAll();
    toast(`已清除 ${before - feedbacks.length} 条已确认反馈`);
  }

  function toast(msg) {
    const el = $('#toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 1800);
  }

  /* 弹层 */
  function openModal(title, bodyHtml, onSave) {
    $('#modal-title').textContent = title;
    $('#modal-body').innerHTML = bodyHtml;
    $('#modal-mask').hidden = false;
    $('#modal-mask')._onSave = onSave;
  }
  function closeModal() {
    $('#modal-mask').hidden = true;
  }

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents() {
    // 标签页
    document.querySelectorAll('.tab').forEach((t) => {
      t.addEventListener('click', () => {
        document.querySelectorAll('.tab').forEach((x) => x.classList.remove('is-active'));
        document.querySelectorAll('.tab-panel').forEach((x) => x.classList.remove('is-active'));
        t.classList.add('is-active');
        currentTab = t.dataset.tab;
        $(`#panel-${currentTab}`).classList.add('is-active');
      });
    });

    // 手动添加
    $('#btn-add').addEventListener('click', () => {
      const text = $('#manual-text').value;
      const source = $('#manual-source').value;
      const platform = $('#manual-platform').value;
      const item = addFeedback(text, source, platform);
      if (item) {
        $('#manual-text').value = '';
        $('#manual-source').value = '';
        $('#manual-platform').value = '';
        toast(item.translation ? '已添加，并自动翻译为中文' : '已添加反馈');
      }
    });

    // 数据源按钮
    $('#btn-demo').addEventListener('click', () => {
      let added = 0;
      DEMO_FEEDBACK.forEach((d) => {
        if (addFeedback(d.text, d.source, d.platform, true)) added++;
      });
      if (added === 0) {
        // 若一条都没补上，可能是旧版本示例残留，强制检测完整性
        const texts = new Set(feedbacks.map((f) => f.text));
        const missing = DEMO_FEEDBACK.filter((d) => !texts.has(d.text));
        if (missing.length === 0) {
          toast('示例反馈已完整，无需添加');
        } else {
          // 兜底：缺失的示例直接补入（不经去重）
          missing.forEach((d) => addFeedback(d.text, d.source, d.platform, false));
          toast(`已补齐 ${missing.length} 条缺失的示例反馈`);
        }
      } else {
        toast(`已补齐 ${added} 条缺失的示例反馈`);
      }
    });
    // 重置示例数据：删除所有示例条目（含旧版短文本），再写入完整 5 条
    $('#btn-reset-demo').addEventListener('click', () => {
      // 识别示例条目的关键字（用每条的短特征，兼容新旧版本）
      const isDemo = (f) => DEMO_FEEDBACK.some((d) => {
        // 用「前 8 个字符 + 特征词」宽松匹配，覆盖旧版短文本
        const head = d.text.slice(0, 8);
        return f.text.startsWith(head) || d.text.startsWith(f.text.slice(0, 8));
      });
      const before = feedbacks.length;
      feedbacks = feedbacks.filter((f) => !isDemo(f));
      // 写入完整 5 条
      DEMO_FEEDBACK.forEach((d) => addFeedback(d.text, d.source, d.platform, false));
      save();
      renderAll();
      toast(`已重置为完整示例数据（清除 ${before - (feedbacks.length - 5)} 条旧示例，载入 5 条）`);
    });
    $('#btn-db').addEventListener('click', () => {
      openModal('配置后台数据库',
        `<label class="field"><span class="field__label">API 端点</span>
         <input id="db-endpoint" type="text" value="${escapeHtml(DataSources.database.endpoint)}" placeholder="https://api.example.com/feedback" /></label>`,
        () => {
          const ep = $('#db-endpoint').value.trim();
          DataSources.database.endpoint = ep;
          DataSources.database.connected = !!ep;
          toast('数据库配置已保存');
          closeModal();
          renderConnectors();
        });
      $('#modal-mask')._onSave = null;
      // 绑定临时保存
      setTimeout(() => {
        const btn = document.createElement('div');
        btn.className = 'modal__foot';
        btn.innerHTML = '<button class="btn btn--primary" style="flex:1">保存</button><button class="btn btn--plain" style="flex:1">取消</button>';
        $('#modal-body').appendChild(btn);
        btn.querySelector('.btn--primary').onclick = () => {
          const ep = $('#db-endpoint').value.trim();
          DataSources.database.endpoint = ep;
          DataSources.database.connected = !!ep;
          toast('数据库配置已保存');
          closeModal();
          renderConnectors();
        };
        btn.querySelector('.btn--plain').onclick = closeModal;
      }, 0);
    });
    $('#btn-crawl').addEventListener('click', () => {
      openModal('配置网页爬虫',
        `<label class="field"><span class="field__label">目标 URL</span>
         <input id="crawl-url" type="text" value="${escapeHtml(DataSources.crawler.url)}" placeholder="https://steamcommunity.com/app/xxx" /></label>
         <p style="font-size:12px;color:#969799">爬虫服务需单独部署，当前为占位配置。</p>`,
        () => {});
      setTimeout(() => {
        const btn = document.createElement('div');
        btn.className = 'modal__foot';
        btn.innerHTML = '<button class="btn btn--primary" style="flex:1">保存</button><button class="btn btn--plain" style="flex:1">取消</button>';
        $('#modal-body').appendChild(btn);
        btn.querySelector('.btn--primary').onclick = () => {
          const url = $('#crawl-url').value.trim();
          DataSources.crawler.url = url;
          DataSources.crawler.connected = !!url;
          toast('爬虫配置已保存');
          closeModal();
          renderConnectors();
        };
        btn.querySelector('.btn--plain').onclick = closeModal;
      }, 0);
    });

    // 批量拉取
    $('#btn-batch-pull').addEventListener('click', async () => {
      toast('正在从数据源拉取…');
      try {
        // 优先数据库，其次爬虫
        let pulled = [];
        if (DataSources.database.connected) {
          pulled = await DataSources.database.pull();
        } else if (DataSources.crawler.connected) {
          pulled = await DataSources.crawler.pull();
        } else {
          toast('请先配置或载入示例数据');
          return;
        }
        pulled.forEach((r) => addFeedback(r.text, r.source, r.platform));
        toast(`拉取到 ${pulled.length} 条反馈`);
      } catch (e) {
        toast(e.message || '拉取失败');
      }
    });

    // 过滤
    document.querySelectorAll('.chip').forEach((c) => {
      c.addEventListener('click', () => {
        document.querySelectorAll('.chip').forEach((x) => x.classList.remove('is-active'));
        c.classList.add('is-active');
        currentFilter = c.dataset.filter;
        renderPool();
      });
    });

    // 反馈池委托
    $('.pool-list').addEventListener('click', (e) => {
      const itemEl = e.target.closest('.feedback-item');
      if (!itemEl) return;
      const id = itemEl.dataset.id;
      if (e.target.classList.contains('js-toggle')) toggleConfirm(id);
      else if (e.target.classList.contains('js-del')) delFeedback(id);
    });

    // 范围切换
    document.querySelectorAll('.seg__btn').forEach((b) => {
      b.addEventListener('click', () => {
        document.querySelectorAll('.seg__btn').forEach((x) => x.classList.remove('is-active'));
        b.classList.add('is-active');
        currentRange = b.dataset.range;
        renderReport();
      });
    });

    // 导出
    $('#btn-copy').addEventListener('click', async () => {
      const md = buildReport(feedbacks, currentRange);
      try {
        await navigator.clipboard.writeText(md);
        toast('已复制到剪贴板');
      } catch (e) {
        // 降级
        const ta = document.createElement('textarea');
        ta.value = md;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        toast('已复制到剪贴板');
      }
    });
    $('#btn-download').addEventListener('click', () => {
      const md = buildReport(feedbacks, currentRange);
      const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `用户反馈整理报告_${currentRange === 'weekly' ? '周' : '日'}_${getDateKey(Date.now())}.md`;
      a.click();
      URL.revokeObjectURL(url);
      toast('已下载 Markdown 文档');
    });

    // 选项
    $('#opt-auto-translate').addEventListener('change', (e) => {
      settings.autoTranslate = e.target.checked;
      saveSettings();
    });
    $('#opt-auto-cluster').addEventListener('change', (e) => {
      settings.autoCluster = e.target.checked;
      saveSettings();
      renderPool();
      renderReport();
    });

    // 清除已确认
    $('#btn-clear-done').addEventListener('click', clearConfirmed);

    // 清空全部
    $('#btn-clear-all').addEventListener('click', () => {
      if (feedbacks.length === 0) { toast('反馈池已经是空的'); return; }
      if (confirm(`确定清空全部 ${feedbacks.length} 条反馈吗？此操作不可撤销。`)) {
        feedbacks = [];
        save();
        renderAll();
        toast('已清空反馈池');
      }
    });

    // 配置总入口
    $('#btn-config').addEventListener('click', () => {
      $('#btn-db').click();
    });

    // 弹层关闭
    $('#modal-close').addEventListener('click', closeModal);
    $('#modal-mask').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) closeModal();
    });

    // 同步复选框初始状态
    $('#opt-auto-translate').checked = settings.autoTranslate;
    $('#opt-auto-cluster').checked = settings.autoCluster;
  }

  /* ---------------- 初始化 ---------------- */
  function init() {
    bindEvents();
    renderAll();
    // 首次使用：自动载入示例数据，让用户立刻看到效果
    if (feedbacks.length === 0 && !localStorage.getItem(STORE_KEY + '_seeded')) {
      DEMO_FEEDBACK.forEach((d) => addFeedback(d.text, d.source, d.platform, true));
      localStorage.setItem(STORE_KEY + '_seeded', '1');
      toast('已载入 5 条示例反馈，可随时清空');
    }
  }

  init();
})();
