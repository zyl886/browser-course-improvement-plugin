// ==UserScript==
// @name         学习通视频自动连播（只切下一节）
// @namespace    dsh.xuexi.autonext
// @version      2.3.2
// @description  只在顶层学习页运行；视频自然结束后点击右侧目录的下一项，自动跳过已完成且停在开头的视频；确认遇到直播、阅读、自学课件等非视频小节时继续向后找视频，测验类目录项只记录跳过、不打开；不答题、不加速、不拖动进度、不改站点请求。自动播放被拦截时停止提示，不自动静音。
// @author       zyl886
// @license      MIT
// @homepageURL  https://github.com/zyl886/browser-course-improvement-plugin
// @supportURL   https://github.com/zyl886/browser-course-improvement-plugin/issues
// @updateURL    https://raw.githubusercontent.com/zyl886/browser-course-improvement-plugin/main/xuexi-autonext.user.js
// @downloadURL  https://raw.githubusercontent.com/zyl886/browser-course-improvement-plugin/main/xuexi-autonext.user.js
// @match        *://mooc1.chaoxing.com/mycourse/studentstudy*
// @match        *://mooc.chaoxing.com/mycourse/studentstudy*
// @match        *://mooc1.chaoxing.com/mooc-ans/mycourse/studentstudy*
// @match        *://mooc.chaoxing.com/mooc-ans/mycourse/studentstudy*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  if (window.top !== window.self) return;

  // 公开发布版：基于 v2.3.1，仅移除本地诊断与调试代码，自动推进逻辑不变。
  var VERSION = '2.3.2';
  var STORAGE_KEY = 'dsh_xx_autonext_v2_log';
  var LEGACY_HOST_ID = 'dsh-autonext-host';
  var HOST_ID = 'dsh-autonext-v2-host';
  var POLL_MS = 800;
  var INIT_WAIT_MS = 20000;
  var SWITCH_TIMEOUT_MS = 20000;
  var VIDEO_LOAD_TIMEOUT_MS = 20000;
  var PLAY_RETRY_WINDOW_MS = 12000;
  var PLAY_MAX_ATTEMPTS = 5;
  var PLAY_RETRY_DELAY_MS = 1200;
  var END_CONFIRM_TIMEOUT_MS = 12000;
  var PAUSED_STOP_MS = 3000;
  var STALL_TIMEOUT_MS = 60000;
  var MAX_SWITCHES = 100;
  var START_SKIP_SECONDS = 5;
  var NON_VIDEO_CONFIRM_MS = 4000;

  // 同一页面若还保留旧版 v2 实例，先停掉它，再装本实例（刷新页面后只有一份）。
  try {
    if (window.__dshAutonextV2 && typeof window.__dshAutonextV2.stop === 'function') {
      window.__dshAutonextV2.stop('replaced');
    }
  } catch (e) {}
  try {
    var oldHost = document.getElementById(HOST_ID);
    if (oldHost && oldHost.parentNode) oldHost.parentNode.removeChild(oldHost);
  } catch (e) {}
  // v1 的浮层属于本任务的旧注入，残留时清掉；不过不会使用 v1 的任何状态键。
  try {
    var legacyHost = document.getElementById(LEGACY_HOST_ID);
    if (legacyHost && legacyHost.parentNode) legacyHost.parentNode.removeChild(legacyHost);
  } catch (e) {}

  // ---------- 状态 ----------
  var state = {
    phase: 'init',              // init | monitoring | switching | blocked
    paused: false,
    stopped: false,
    stopReason: '',
    currentChapter: '',
    currentTitle: '',
    lastSeenChapter: null,
    handledChapter: null,
    switchFrom: '',
    expectedIndex: -1,
    expectedChapter: '',
    expectedTitle: '',
    switchAt: 0,
    switchedAt: 0,
    waitStart: 0,
    arrivalAt: 0,
    videoEl: null,
    videoTime: 0,
    videoDuration: 0,
    videoPaused: true,
    videoDone: false,
    videoFrameCount: 0,
    videoCardKid: '',
    videoSource: '',
    endedSince: 0,
    lastProgressAt: 0,
    lastProgressTime: -1,
    play: null,
    advanced: 0,
    runSwitches: 0,
    completedSkipped: 0,
    nonVideoSkipped: 0,
    nonVideoSince: 0,
    nonVideoKind: '',
    visited: {},
    visitedOrder: [],
    lastAction: '正在初始化…',
    startedAt: Date.now()
  };

  var stored = loadStore();

  function loadStore() {
    var base = { version: 2, skippedQuiz: {}, updatedAt: null };
    try {
      var o = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      if (o && typeof o === 'object' && o.skippedQuiz && typeof o.skippedQuiz === 'object') {
        base.skippedQuiz = o.skippedQuiz;
        base.updatedAt = o.updatedAt || null;
      }
    } catch (e) {}
    return base;
  }

  function saveStore() {
    try {
      stored.version = 2;
      stored.updatedAt = new Date().toISOString();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));
    } catch (e) {}
  }

  // ---------- 仅发往本机诊断服务；不碰站点网络请求 ----------
  function courseId() {
    try { return new URL(location.href).searchParams.get('courseId') || ''; } catch (e) { return ''; }
  }

  function quizCount() {
    var cid = courseId();
    var prefix = cid ? (cid + ':') : '';
    return Object.keys(stored.skippedQuiz).filter(function (k) { return !prefix || k.indexOf(prefix) === 0; }).length;
  }

  // ---------- 浮层：Shadow DOM ----------
  var host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText = 'position:fixed;left:14px;top:78px;z-index:2147483000;';
  var shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = [
    '<style>',
    ':host{all:initial}',
    '.panel{width:362px;box-sizing:border-box;background:rgba(17,24,39,.95);color:#e5e7eb;border:1px solid rgba(255,255,255,.16);border-radius:10px;padding:10px 12px;font:12px/1.55 "Microsoft YaHei",system-ui,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,.35);}',
    '.head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;}',
    '.title{font-size:13px;font-weight:700;color:#fff;letter-spacing:.2px;}',
    '.ver{color:#9ca3af;font-size:11px;font-weight:400;margin-left:6px;}',
    '.buttons{display:flex;gap:5px;flex:0 0 auto;}',
    'button{cursor:pointer;border:1px solid rgba(255,255,255,.22);background:rgba(255,255,255,.08);color:#e5e7eb;border-radius:6px;padding:2px 8px;font:12px "Microsoft YaHei",sans-serif;white-space:nowrap;}',
    'button:hover{background:rgba(255,255,255,.16);}',
    'button:disabled{opacity:.45;cursor:default;}',
    '.status{display:flex;gap:6px;align-items:flex-start;margin:2px 0 6px;}',
    '.dot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;margin-top:5px;background:#34d399;}',
    '.statusText{font-weight:600;word-break:break-all;}',
    '.row{color:#cbd5e1;word-break:break-all;}',
    '.row b{color:#f3f4f6;font-weight:600;}',
    '.counts{margin-top:5px;padding-top:5px;border-top:1px dashed rgba(255,255,255,.16);color:#93c5fd;}',
    '.hint{margin-top:4px;color:#9ca3af;font-size:11px;}',
    '</style>',
    '<div class="panel">',
    '  <div class="head">',
    '    <div class="title">学习通自动连播<span class="ver">v' + VERSION + '</span></div>',
    '    <div class="buttons"><button id="toggle" type="button">暂停脚本</button><button id="recheck" type="button">重新检测</button></div>',
    '  </div>',
    '  <div class="status"><span class="dot" id="dot"></span><span class="statusText" id="status">初始化…</span></div>',
    '  <div class="row">当前章节：<b id="chapter">—</b></div>',
    '  <div class="row">视频进度：<b id="time">—</b></div>',
    '  <div class="counts" id="counts"></div>',
    '  <div class="hint">沿右侧目录向后推进，直播/阅读/自学课件等非视频小节自动跳过；测验只记录、不打开；不答题、不加速、不拖动进度、不修改站点上报。</div>',
    '</div>'
  ].join('\n');
  (document.body || document.documentElement).appendChild(host);

  var els = {
    toggle: shadow.getElementById('toggle'),
    recheck: shadow.getElementById('recheck'),
    status: shadow.getElementById('status'),
    dot: shadow.getElementById('dot'),
    chapter: shadow.getElementById('chapter'),
    time: shadow.getElementById('time'),
    counts: shadow.getElementById('counts')
  };

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function fmtTime(sec) {
    if (!isFinite(sec) || sec < 0) return '--:--';
    sec = Math.floor(sec);
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h > 0 ? (h + ':' + pad(m) + ':' + pad(s)) : (pad(m) + ':' + pad(s));
  }

  function render() {
    try {
      var color = '#34d399', text;
      if (state.stopped) {
        color = '#f87171';
        text = '已停止：' + state.stopReason;
      } else if (state.paused) {
        color = '#9ca3af';
        text = '脚本已暂停（视频本身不受影响）';
      } else if (state.phase === 'switching') {
        color = '#fbbf24';
        text = state.lastAction || '正在切换下一节…';
      } else {
        text = state.lastAction || '监控中';
        if (/等待|正在尝试|正在加载/.test(text)) color = '#fbbf24';
      }
      els.dot.style.background = color;
      els.status.textContent = text;
      els.chapter.textContent = state.currentChapter
        ? (state.currentTitle || state.currentChapter) + ' · ' + state.currentChapter
        : '—';
      els.time.textContent = state.videoTime > 0 || state.videoDuration > 0
        ? (fmtTime(state.videoTime) + ' / ' + (state.videoDuration > 0 ? fmtTime(state.videoDuration) : '--:--') + (state.videoDone ? ' · 任务点已完成' : ''))
        : '—';
      els.counts.textContent = '已自动切换 ' + state.advanced + ' 节 · 已完成且开头直接跳过 ' + state.completedSkipped + ' 节 · 已跳过非视频 ' + state.nonVideoSkipped + ' 节 · 已记录跳过测验 ' + quizCount() + ' 节';
      els.toggle.textContent = state.paused ? '继续脚本' : '暂停脚本';
      els.toggle.disabled = state.stopped;
    } catch (e) {}
  }

  // ---------- DOM 读取工具（全部只读，除明确记录的目录点击外不改页面） ----------
  function isVisible(el) {
    if (!el) return false;
    try {
      var cs = getComputedStyle(el);
      if (!cs || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') return false;
      return el.getClientRects().length > 0;
    } catch (e) { return false; }
  }

  function textOf(el) {
    if (!el) return '';
    return (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  }

  // 目录标题分类只用于“是否进入”决策：测验类目录项绝不点击；已知非视频类型进入后
  // 还要由 inspectMedia 确认卡片确实没有视频任务，才会跳过。
  function isQuizLikeTitle(title) {
    var t = String(title || '');
    if (!/(习题|练习|测验|测试|作业|考试|答题)/.test(t)) return false;
    // 例如“习题讲解/视频解析”仍可能是视频，不按测验类直接跳过。
    return !/(视频|讲解|解析|答疑|直播)/.test(t);
  }

  function isQuizLeaf(leaf) {
    return isQuizLikeTitle(leafTitle(leaf));
  }

  function nonVideoKindOfTitle(title) {
    var t = String(title || '');
    if (/直播/.test(t)) return '直播';
    if (/阅读/.test(t)) return '阅读';
    if (/自学课件|课件|PPT|幻灯片/.test(t)) return '自学课件';
    if (/讨论/.test(t)) return '讨论';
    if (/资料|文档|教材|案例/.test(t)) return '非视频资料';
    return '';
  }

  function getLeaves() {
    var all = document.querySelectorAll('.posCatalog_select');
    var out = [];
    for (var i = 0; i < all.length; i++) {
      if (all[i].querySelector('.posCatalog_name[onclick*="getTeacherAjax"]')) out.push(all[i]);
    }
    return out;
  }

  function leafTitle(leaf) {
    if (!leaf) return '';
    var n = leaf.querySelector('.posCatalog_name');
    if (!n) return textOf(leaf).slice(0, 100);
    return (n.getAttribute('title') || textOf(n)).replace(/\s+/g, ' ').trim();
  }

  function leafId(leaf) {
    if (!leaf) return '';
    var a = leaf.classList.contains('posCatalog_active') ? leaf : leaf.querySelector('.posCatalog_active');
    if (a && a.id && a.id.indexOf('cur') === 0) return a.id.slice(3);
    var n = leaf.querySelector('.posCatalog_name');
    if (n) {
      var o = n.getAttribute('onclick') || '';
      var m = o.match(/chapterId['"]?\s*[:=,]\s*['"]?(\d+)/i);
      if (m) return m[1];
      var m2 = o.match(/getTeacherAjax\s*\(([^)]*)\)/);
      if (m2) {
        var parts = m2[1].split(',');
        for (var i = parts.length - 1; i >= 0; i--) {
          var v = parts[i].replace(/['"\s]/g, '');
          if (/^\d{7,}$/.test(v) && v !== courseId()) return v;
        }
      }
    }
    return '';
  }

  function getDirectory() {
    var leaves = getLeaves();
    var active = document.querySelector('.posCatalog_active');
    var idx = -1;
    if (active) {
      for (var i = 0; i < leaves.length; i++) {
        if (leaves[i] === active || leaves[i].contains(active) || active.contains(leaves[i])) { idx = i; break; }
      }
    }
    var id = '';
    if (active && active.id && active.id.indexOf('cur') === 0) id = active.id.slice(3);
    if (!id) {
      var inp = document.getElementById('chapterIdid');
      if (inp && inp.value) id = String(inp.value);
    }
    if (!id && idx >= 0) id = leafId(leaves[idx]);
    return { leaves: leaves, active: active, idx: idx, id: id, title: idx >= 0 ? leafTitle(leaves[idx]) : '' };
  }

  function getCardFrame() {
    try { return document.getElementById('iframe') || null; } catch (e) { return null; }
  }

  function paramOf(url, key) {
    try { return new URL(url, location.href).searchParams.get(key) || ''; } catch (e) { return ''; }
  }

  function inspectMedia(chapter) {
    var frame = getCardFrame();
    if (!frame) return { status: 'no-card' };
    var src = frame.src || '';
    var cardKid = paramOf(src, 'knowledgeid') || paramOf(src, 'chapterId');
    if (chapter && cardKid && cardKid !== String(chapter)) {
      return { status: 'stale-card', cardKid: cardKid, src: src.slice(0, 300) };
    }
    var card = null;
    try { card = frame.contentDocument; } catch (e) { card = null; }
    if (!card) return { status: 'no-card-doc', cardKid: cardKid };

    var frames = card.querySelectorAll('iframe.ans-insertvideo-online, iframe.ans-attach-online');
    var videoFrames = [];
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      if (!/ananas\/modules\/video\//.test(f.src || '') && !f.classList.contains('ans-insertvideo-online')) continue;
      videoFrames.push(f);
    }
    if (!videoFrames.length) {
      var fullHint = '';
      try { fullHint = textOf(card.body); } catch (e) {}
      return {
        status: 'no-video-frame', cardKid: cardKid, videoFrameCount: 0,
        hint: fullHint.slice(0, 240), hintLength: fullHint.length,
        cardTitle: String(card.title || '').slice(0, 120)
      };
    }
    var loading = 0;
    for (var j = 0; j < videoFrames.length; j++) {
      var vf = videoFrames[j];
      var d = null;
      try { d = vf.contentDocument; } catch (e) { d = null; }
      if (!d) { loading++; continue; }
      var v = d.querySelector('#video_html5_api') || d.querySelector('video');
      if (!v) { loading++; continue; }
      var container = null;
      try {
        container = (vf.closest && vf.closest('.ans-attach-ct')) || vf.parentElement;
      } catch (e) { container = vf.parentElement; }
      var done = false;
      try {
        done = !!(container && (container.classList.contains('ans-job-finished') || container.classList.contains('ans-job-finished-cell')));
        if (!done && vf.closest) done = !!vf.closest('.ans-job-finished');
      } catch (e) {}
      return {
        status: 'ok',
        video: v,
        frame: vf,
        card: card,
        done: done,
        cardKid: cardKid,
        videoFrameCount: videoFrames.length,
        frameSrc: (vf.src || '').slice(0, 260)
      };
    }
    return { status: 'video-loading', cardKid: cardKid, videoFrameCount: videoFrames.length, loadingFrames: loading };
  }

  function readVideo(v) {
    var now = Date.now();
    var t = 0, d = 0, ended = false, paused = true;
    try { t = Number(v.currentTime) || 0; } catch (e) {}
    try { var rawD = Number(v.duration); if (isFinite(rawD) && rawD > 0) d = rawD; } catch (e) {}
    try { ended = !!v.ended; } catch (e) {}
    if (!ended && d > 1 && t >= d - 0.35) ended = true;
    try { paused = !!v.paused; } catch (e) {}
    return { now: now, t: t, d: d, ended: ended, paused: paused };
  }

  // 章节测验页签只用于“记录跳过”，永远不会点击它。
  function findQuizTab() {
    var d2 = document.getElementById('dct2');
    if (d2 && /章节测验/.test(textOf(d2))) return d2;
    var cands = document.querySelectorAll('[role="tab"], .dct_tab li, .dct_tab a, .dct2, li[id^="dct"]');
    for (var i = 0; i < cands.length; i++) {
      if (textOf(cands[i]) === '章节测验') return cands[i];
    }
    return null;
  }

  function detectBlockingDialog() {
    try {
      var vcode = document.getElementById('chapterVerificationCode');
      if (vcode && isVisible(vcode)) return '出现验证码框，需要人工处理；脚本已停止';
      var freeze = document.getElementById('freezePage2');
      if (freeze && isVisible(freeze)) {
        return '出现限制/账号类提示弹窗（' + textOf(freeze).slice(0, 90) + '），脚本已停止';
      }
      var tips = document.querySelectorAll('.jobFinishTip');
      for (var i = 0; i < tips.length; i++) {
        if (isVisible(tips[i])) return '出现“当前章节还有任务点未完成”提示弹窗，未按预期直接切换章节；脚本已停止，请检查页面';
      }
      var masks = document.querySelectorAll('.maskDiv, [class*="freeze"], [class*="dialog"]');
      for (var j = 0; j < masks.length; j++) {
        var m = masks[j];
        if (!isVisible(m)) continue;
        var tx = textOf(m);
        if (!tx || tx.length > 800) continue;
        if (/验证码|账号异常|异地登录|登录异常|多终端|账号于|异常学习|账号被|账号已|限制.*学习|冻结/.test(tx)) {
          return '出现需要人工处理的提示：' + tx.slice(0, 100) + '；脚本已停止';
        }
      }
    } catch (e) {}
    return '';
  }

  // ---------- 记录：已跳过章节测验 ----------
  function recordQuizSkip(chapter, title, source) {
    if (!chapter) return;
    var key = (courseId() || 'unknown') + ':' + chapter;
    if (stored.skippedQuiz[key]) return;
    var how = source === 'directory-leaf'
      ? 'v2.3 目录中的测验类小节：直接绕过，未打开'
      : (source === 'quiz-current'
        ? 'v2.3 当前已在测验类目录项：只记录跳过，不答题、不提交'
        : 'v2 只点右侧目录，未打开章节测验页签');
    stored.skippedQuiz[key] = { course: courseId(), chapterId: chapter, title: title || '', at: new Date().toISOString(), reason: how };
    saveStore();
  }

  // ---------- 自动播放（仅正常 play；绝不自动静音） ----------
  function markPlaybackStarted(source, extra) {
    var p = state.play;
    if (!p) return;
    p.state = 'playing';
    p.pending = false;
    p.startedAt = Date.now();
    state.lastProgressAt = Date.now();
    state.lastProgressTime = -1;
    state.lastAction = '视频播放中，等待自然播放结束';
  }

  function attemptPlay(v, chapter) {
    var p = state.play;
    if (!p || state.phase === 'switching' || state.stopped || state.paused) return;
    if (p.pending) return;
    var now = Date.now();
    if (!p.firstAttemptAt) p.firstAttemptAt = now;
    p.attempts++;
    p.lastAttemptAt = now;
    p.pending = true;
    p.state = 'pending';
    p.token = (p.token || 0) + 1;
    var myPlay = p, myToken = p.token;
    state.lastAction = '视频已就绪，正在尝试自动播放…（第 ' + p.attempts + ' 次）';
    var promise;
    try {
      promise = v.play();
    } catch (err) {
      onPlayFailure(myPlay, myToken, err);
      return;
    }
    if (promise && typeof promise.then === 'function') {
      Promise.resolve(promise).then(function () {
        if (state.play !== myPlay || myPlay.token !== myToken) return;
        try {
          if (v.paused) {
            onPlayFailure(myPlay, myToken, { name: 'PlayDidNotStartError', message: 'play() resolved but video is still paused' });
            return;
          }
        } catch (e) {}
        markPlaybackStarted('play() resolved');
        render();
      }, function (err) {
        if (state.play !== myPlay || myPlay.token !== myToken) return;
        onPlayFailure(myPlay, myToken, err);
      });
    } else {
      // 非常老的浏览器：紧接着在 tick 里用 paused 状态判断。
      if (!v.paused) markPlaybackStarted('play() returned non-promise');
    }
  }

  function onPlayFailure(p, token, err) {
    if (state.play !== p || p.token !== token) return;
    if (state.stopped || state.phase === 'switching') return;
    var now = Date.now();
    p.pending = false;
    p.lastErrorName = (err && (err.name || err.code)) || 'Error';
    p.lastErrorMsg = String((err && err.message) || err || '').slice(0, 180);
    var elapsed = now - (p.firstAttemptAt || now);
    if (p.attempts >= PLAY_MAX_ATTEMPTS || elapsed >= PLAY_RETRY_WINDOW_MS) {
      var extra = p.lastErrorName === 'NotAllowedError' ? '请手动点一次播放，然后点浮层上的“重新检测”' : '请检查视频加载状态或手动点一次播放，然后点“重新检测”';
      stop('自动播放被拦截（' + p.lastErrorName + '），' + extra + '；未使用自动静音');
      return;
    }
    p.state = 'retry_wait';
    p.nextAttemptAt = now + PLAY_RETRY_DELAY_MS;
    state.lastAction = '自动播放暂未成功（' + p.lastErrorName + '），' + Math.round(PLAY_RETRY_DELAY_MS / 100) / 10 + ' 秒后重试…';
    render();
  }

  function resetPlayState() {
    state.play = { state: 'idle', attempts: 0, pending: false, firstAttemptAt: 0, lastAttemptAt: 0, nextAttemptAt: 0, token: 0, lastErrorName: '', lastErrorMsg: '', pausedSince: 0 };
  }

  // ---------- 状态机动作 ----------
  function stop(reason) {
    if (state.stopped) return;
    state.stopped = true;
    state.stopReason = reason;
    state.lastAction = reason;
    render();
  }

  function noteQuizBeforeLeaving(chapter, title) {
    try {
      if (chapter && findQuizTab()) recordQuizSkip(chapter, title, 'quiz-tab');
    } catch (e) {}
  }

  function advance(chapter, title, reason, extra) {
    if (state.paused || state.stopped) return;
    if (state.phase === 'switching') return;
    if (state.handledChapter === chapter) return;
    extra = extra || {};
    var now = Date.now();
    var dir = getDirectory();
    if (dir.idx < 0 || !dir.active) {
      stop('无法定位右侧目录的当前小节，已停止，请检查页面');
      return;
    }
    var idx = dir.idx;
    // 向后找第一个“非测验类”的目录项。中间的测验类目录项只记录、直接绕过，绝不点击。
    var next = null;
    var nextIndex = -1;
    var bypassed = [];
    for (var k = idx + 1; k < dir.leaves.length; k++) {
      var candidate = dir.leaves[k];
      if (isQuizLeaf(candidate)) {
        bypassed.push({ index: k, id: leafId(candidate), title: leafTitle(candidate) });
        continue;
      }
      next = candidate;
      nextIndex = k;
      break;
    }
    var nextId = leafId(next);
    if (next && nextId && nextId === chapter) {
      stop('下一节目录项仍是当前章节（' + chapter + '），已停止以避免重复点击');
      return;
    }
    if (state.runSwitches >= MAX_SWITCHES) {
      stop('自动切换次数已达上限 ' + MAX_SWITCHES + '，已停止以防止循环');
      return;
    }
    if (reason === 'non-video') state.nonVideoSkipped++;
    for (var b = 0; b < bypassed.length; b++) {
      var q = bypassed[b];
      recordQuizSkip(q.id || ('dir:' + (courseId() || 'unknown') + ':' + q.index), q.title || ('目录第 ' + (q.index + 1) + ' 项'), 'directory-leaf');
    }
    if (!next) {
      var tail = bypassed.length
        ? ('后面只有 ' + bypassed.length + ' 个测验类目录项（已记录跳过，未打开）')
        : (reason === 'non-video' ? '已没有下一节目录项' : '当前已是目录最后一节');
      if (reason === 'non-video') {
        stop('《' + (title || chapter) + '》是' + (extra.kind || '非视频') + '小节，已跳过；但' + tail + '，未找到更多视频小节；已停止');
      } else if (reason === 'quiz-leaf') {
        stop('当前目录项《' + (title || chapter) + '》是测验类，已记录跳过（未打开、不答题）；' + tail + '，未找到下一节视频；已停止');
      } else {
        stop('《' + (title || chapter) + '》已处理完毕，但' + tail + '，未找到下一节视频；已停止');
      }
      return;
    }
    if (reason !== 'non-video') {
      if (reason === 'quiz-leaf') recordQuizSkip(chapter, title, 'quiz-current');
      else noteQuizBeforeLeaving(chapter, title);
    }

    state.handledChapter = chapter;
    state.phase = 'switching';
    state.switchFrom = chapter;
    state.expectedIndex = nextIndex;
    state.expectedChapter = nextId || '';
    state.expectedTitle = leafTitle(next) || nextId || ('目录第 ' + (nextIndex + 1) + ' 项');
    state.switchAt = now;
    state.endedSince = 0;
    state.play = null;
    if (reason === 'done-at-start') {
      state.lastAction = '《' + (title || chapter) + '》任务点已完成且视频在开头，准备切到目录下一节…';
    } else if (reason === 'ended') {
      state.lastAction = '《' + (title || chapter) + '》视频已自然结束，准备切到目录下一节…';
    } else if (reason === 'non-video') {
      state.lastAction = '《' + (title || chapter) + '》是' + (extra.kind || '非视频') + '小节，已跳过' + (bypassed.length ? '并绕过 ' + bypassed.length + ' 个测验类目录项' : '') + '，准备切到《' + state.expectedTitle + '》…';
    } else {
      state.lastAction = '当前目录项《' + (title || chapter) + '》是测验类，只记录跳过、不打开' + (bypassed.length ? '，并继续绕过 ' + bypassed.length + ' 个' : '') + '，准备切到《' + state.expectedTitle + '》…';
    }
    if (reason === 'done-at-start') state.completedSkipped++;
    try {
      var name = next.querySelector('.posCatalog_name');
      if (!name) throw new Error('next .posCatalog_name missing');
      name.click();
    } catch (e) {
      state.phase = 'blocked';
      stop('点击下一节目录项失败：' + String((e && e.message) || e));
      return;
    }
    render();
  }

  function confirmArrival(now, dir) {
    var newId = dir.id;
    var newTitle = dir.title || state.expectedTitle;
    if (!newId) {
      stop('已点击下一节目录项，但无法读取新章节 ID，已停止');
      return;
    }
    if (state.visited[newId]) {
      state.currentChapter = newId; state.currentTitle = newTitle;
      stop('检测到章节序列循环：再次进入《' + newTitle + '》（' + newId + '），已停止');
      return;
    }
    state.currentChapter = newId;
    state.currentTitle = newTitle;
    state.lastSeenChapter = newId;
    state.visited[newId] = true;
    state.visitedOrder.push(newId);
    state.phase = 'monitoring';
    state.handledChapter = null;
    state.runSwitches++;
    state.advanced++;
    state.switchedAt = now;
    state.arrivalAt = now;
    state.videoEl = null;
    state.videoTime = 0;
    state.videoDuration = 0;
    state.videoDone = false;
    state.videoFrameCount = 0;
    state.videoCardKid = '';
    state.videoSource = '';
    state.endedSince = 0;
    state.nonVideoSince = 0;
    state.nonVideoKind = '';
    state.lastProgressAt = now;
    state.lastProgressTime = -1;
    resetPlayState();
    state.lastAction = '已切到《' + newTitle + '》，等待视频加载…';
  }

  function resetFromManualRecheck() {
    state.stopped = false;
    state.stopReason = '';
    state.paused = false;
    state.phase = 'init';
    state.handledChapter = null;
    state.switchFrom = '';
    state.expectedIndex = -1;
    state.expectedChapter = '';
    state.expectedTitle = '';
    state.switchAt = 0;
    state.waitStart = Date.now();
    state.arrivalAt = 0;
    state.videoEl = null;
    state.videoTime = 0;
    state.videoDuration = 0;
    state.videoPaused = true;
    state.videoDone = false;
    state.videoFrameCount = 0;
    state.endedSince = 0;
    state.nonVideoSince = 0;
    state.nonVideoKind = '';
    state.lastProgressAt = 0;
    state.lastProgressTime = -1;
    state.lastSeenChapter = null;
    state.visited = {};
    state.visitedOrder = [];
    state.runSwitches = 0;
    resetPlayState();
    state.lastAction = '正在重新检测页面…';
    render();
  }

  els.toggle.addEventListener('click', function () {
    if (state.stopped) return;
    state.paused = !state.paused;
    if (state.paused) {
      state.lastAction = '脚本已暂停（视频本身不受影响）';
    } else {
      state.waitStart = Date.now();
      state.lastAction = '已继续脚本，正在重新检查当前视频…';
      if (state.play) {
        if (state.play.state === 'playing' && state.videoEl) {
          try {
            if (state.videoEl.paused) {
              state.play.token = (state.play.token || 0) + 1;
              state.play.pending = false;
              state.play.state = 'retry_wait';
              state.play.nextAttemptAt = Date.now();
              state.play.lastErrorName = '';
            }
          } catch (e) {}
        }
        state.play.pausedSince = 0;
      }
    }
    render();
  });
  els.recheck.addEventListener('click', function () {
    if (!state.stopped && state.phase === 'switching') {
      // 切换中强制重新检测可能和站点尚未完成的 AJAX 抢跑；这里只提示，不改变状态。
      state.lastAction = '正在切换章节，请等切换完成或超时停止后再点“重新检测”';
      render();
      return;
    }
    resetFromManualRecheck();
  });

  // ---------- 主轮询 ----------
  function tickActive() {
    var now = Date.now();
    if (state.stopped || state.paused) return;

    var block = detectBlockingDialog();
    if (block) { stop(block); return; }

    var dir = getDirectory();
    if (!dir.active || dir.idx < 0 || !dir.id) {
      if (!state.waitStart) state.waitStart = now;
      state.lastAction = '正在等待右侧目录和当前章节加载…';
      if (now - state.waitStart > INIT_WAIT_MS) stop('页面加载 ' + Math.round(INIT_WAIT_MS / 1000) + ' 秒后仍未找到右侧目录的当前小节，已停止，请检查页面');
      return;
    }

    if (state.phase === 'switching') {
      if (dir.idx === state.expectedIndex && dir.id !== state.switchFrom) {
        confirmArrival(now, dir);
        return;
      }
      if (dir.id !== state.switchFrom) {
        state.currentChapter = dir.id; state.currentTitle = dir.title;
        stop('点击下一节目录项后页面进入了非预期章节《' + dir.title + '》（' + dir.id + '），已停止');
        return;
      }
      if (now - state.switchAt > SWITCH_TIMEOUT_MS) {
        stop('点击下一节目录项《' + state.expectedTitle + '》后 ' + Math.round(SWITCH_TIMEOUT_MS / 1000) + ' 秒仍未切换成功，已停止，请检查页面');
        return;
      }
      state.lastAction = '正在切换到《' + state.expectedTitle + '》，等待目录激活…';
      return;
    }

    // 初次进入，或“重新检测”后的定位。
    if (!state.lastSeenChapter) {
      state.lastSeenChapter = dir.id;
      state.currentChapter = dir.id;
      state.currentTitle = dir.title;
      state.visited[dir.id] = true;
      state.visitedOrder.push(dir.id);
      state.arrivalAt = now;
      state.waitStart = now;
      resetPlayState();
      state.phase = 'monitoring';
      state.lastAction = '正在检查当前小节的视频…';
    } else if (dir.id !== state.lastSeenChapter) {
      state.currentChapter = dir.id; state.currentTitle = dir.title;
      stop('检测到非脚本发起的章节变化：当前变为《' + dir.title + '》（' + dir.id + '），已停止，请点“重新检测”后继续');
      return;
    }

    var chapter = state.currentChapter;
    if (dir.id !== chapter) { state.lastAction = '正在等待新章节内容就绪…'; return; }

    // 若用户把脚本停在测验类目录项上：只记录“跳过测验”，不读取/点击选项，直接去后面的非测验小节。
    if (isQuizLeaf(dir.leaves[dir.idx])) {
      recordQuizSkip(chapter, state.currentTitle, 'quiz-current');
      advance(chapter, state.currentTitle, 'quiz-leaf');
      return;
    }

    var media = inspectMedia(chapter);
    var waited = now - state.arrivalAt;
    if (media.status !== 'ok') {
      state.videoTime = 0; state.videoDuration = 0; state.videoDone = false;
      state.videoPaused = true;
      // 只有“卡片已加载、确认没有任何视频任务 iframe、目录标题是已知非视频类型”才跳过；
      // 卡片未加载、视频 iframe 正在加载、未知类型，都不盲跳。
      var nvKind = media.status === 'no-video-frame' ? nonVideoKindOfTitle(state.currentTitle) : '';
      if (nvKind) {
        if (!state.nonVideoSince) {
          state.nonVideoSince = now;
          state.nonVideoKind = nvKind;
        }
        if (now - state.nonVideoSince >= NON_VIDEO_CONFIRM_MS) {
          advance(chapter, state.currentTitle, 'non-video', { kind: nvKind });
        } else {
          state.lastAction = '已识别为非视频小节《' + state.currentTitle + '》（' + nvKind + '），正在确认页面内容稳定…';
        }
        return;
      }
      state.nonVideoSince = 0;
      state.nonVideoKind = '';
      if (media.status === 'stale-card') {
        state.lastAction = '新章节已激活，正在等待卡片内容更新…';
      } else if (media.status === 'video-loading') {
        state.lastAction = '已找到视频任务，正在等待播放器加载…';
      } else if (media.status === 'no-video-frame') {
        state.lastAction = '当前卡片没有视频任务，但标题不是已知非视频类型；继续观察，暂不跳过…';
      } else if (media.status === 'no-card') {
        state.lastAction = '正在等待章节卡片 iframe 加载…';
      } else {
        state.lastAction = '正在等待视频 iframe 加载…';
      }
      if (waited > VIDEO_LOAD_TIMEOUT_MS) {
        var seconds = Math.round(VIDEO_LOAD_TIMEOUT_MS / 1000);
        if (media.status === 'no-video-frame') {
          stop('《' + state.currentTitle + '》（' + chapter + '）加载 ' + seconds + ' 秒后仍没有视频任务，且目录标题不是可识别的非视频类型（直播/阅读/自学课件等）；无法确认，已停止，请人工检查');
        } else {
          stop('《' + state.currentTitle + '》（' + chapter + '）加载 ' + seconds + ' 秒后视频仍未就绪（状态：' + media.status + '），已停止，请人工检查');
        }
      }
      return;
    }
    state.nonVideoSince = 0;
    state.nonVideoKind = '';

    var v = media.video;
    if (state.videoEl !== v) {
      state.videoEl = v;
      state.videoSource = media.frameSrc || '';
      state.videoCardKid = media.cardKid || '';
      state.videoFrameCount = media.videoFrameCount || 1;
      state.lastProgressAt = now;
      state.lastProgressTime = -1;
      resetPlayState();
    }

    var r = readVideo(v);
    state.videoTime = r.t;
    state.videoDuration = r.d;
    state.videoPaused = r.paused;
    state.videoDone = !!media.done;

    // 1) 只有视频真正播到结尾才走“自然结束”。90% 的完成标记不触发切换。
    if (r.ended) {
      if (!state.endedSince) {
        state.endedSince = now;
      }
      var endWaited = now - state.endedSince;
      if (media.done) {
        if (endWaited >= 300) {
          advance(chapter, state.currentTitle, 'ended');
        } else {
          state.lastAction = '视频已自然结束，确认任务点完成…';
        }
      } else if (endWaited >= END_CONFIRM_TIMEOUT_MS) {
        stop('视频已自然结束，但任务点 ' + Math.round(END_CONFIRM_TIMEOUT_MS / 1000) + ' 秒内仍未显示完成，已停止，请检查页面或网络');
      } else {
        state.lastAction = '视频已自然结束，等待站点任务点状态更新…';
      }
      return;
    } else {
      state.endedSince = 0;
    }

    // 2) 加载时任务点已完成且在开头 → 直接切目录下一节，不重看。
    if (media.done && r.t < START_SKIP_SECONDS) {
      advance(chapter, state.currentTitle, 'done-at-start');
      return;
    }

    var p = state.play;
    if (!p) { resetPlayState(); p = state.play; }

    // 3) 如果视频已经在播放（例如用户已手动点了播放），直接进入监控。
    if (!r.paused && (p.state === 'idle' || p.state === 'retry_wait' || p.state === 'pending')) {
      p.token = (p.token || 0) + 1;
      markPlaybackStarted('video already playing');
      return;
    }

    // 4) 正常调用 play()。播放器可能使用 preload=none，元数据正需要由 play() 触发加载，
    //    所以不能一直等 readyState；成功/加载中由 Promise 和监控轮询分别处理。
    var readyState = 0;
    try { readyState = Number(v.readyState) || 0; } catch (e) {}

    // 5) 正常 play()；被拒绝时在时间窗内重试，仍失败则停止并提示，绝不自动静音。
    if (p.state === 'idle' || (p.state === 'retry_wait' && now >= p.nextAttemptAt)) {
      attemptPlay(v, chapter);
      return;
    }

    if (p.state === 'pending') {
      if (now - (p.firstAttemptAt || now) > VIDEO_LOAD_TIMEOUT_MS) {
        stop('自动播放请求超时（' + (p.lastErrorName || 'Promise 未完成') + '），请手动点一次播放，然后点“重新检测”');
      } else {
        state.lastAction = '正在等待浏览器响应自动播放请求并加载视频（readyState=' + readyState + '）…';
      }
      return;
    }

    if (p.state === 'retry_wait') {
      state.lastAction = '自动播放暂未成功（' + (p.lastErrorName || '等待重试') + '），等待重试…';
      return;
    }

    if (p.state === 'playing') {
      if (r.paused) {
        if (!p.pausedSince) p.pausedSince = now;
        if (now - p.pausedSince >= PAUSED_STOP_MS) {
          stop('视频停在 ' + fmtTime(r.t) + ' 且处于暂停状态（可能是手动暂停或站点触发），已停止自动连播；需要继续时请点“重新检测”');
          return;
        }
        state.lastAction = '视频处于暂停状态，等待短暂恢复…';
        return;
      }
      p.pausedSince = 0;
      if (Math.abs(r.t - state.lastProgressTime) > 0.05) {
        state.lastProgressTime = r.t;
        state.lastProgressAt = now;
      }
      if (now - state.lastProgressAt > STALL_TIMEOUT_MS) {
        stop('视频超过 ' + Math.round(STALL_TIMEOUT_MS / 1000) + ' 秒没有播放进展（停在 ' + fmtTime(r.t) + '），已停止，请检查网络或页面');
        return;
      }
      var rate = Number(v.playbackRate);
      state.lastAction = '监控中：视频播放中（' + fmtTime(r.t) + ' / ' + fmtTime(r.d) + '，速率 ' + (isFinite(rate) ? rate + 'x' : '?') + '），等待自然结束';
    }
  }

  function tick() {
    if (state.stopped || state.paused) { render(); return; }
    try {
      tickActive();
    } catch (e) {
      var msg = String((e && e.stack) || (e && e.message) || e);
      state.lastAction = '轮询遇到异常，下一轮会重试：' + msg.slice(0, 160);
    }
    render();
  }

  var timer = setInterval(tick, POLL_MS);

  window.__dshAutonextV2 = {
    version: VERSION,
    stop: function (why) {
      clearInterval(timer);
      try { if (host.parentNode) host.parentNode.removeChild(host); } catch (e) {}
      state.paused = true;
      state.stopReason = why || 'disposed';
    }
  };

  render();
  tick();
})();
