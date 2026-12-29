// ==UserScript==
// @name         Instagram PC Suite
// @namespace    https://instagram.com
// @version      10.11
// @description  Combined: progress bar + no-loop + session seen counter (always on), and keyboard-driven PC mode (F) using Instagram's native post modal. Replaces both "Instagram PC Experience (Alt)" and the progress-bar/seen-counter script — run only this one.
// @author       Emree.el on instagram (progress bar), jcunews (no-loop logic)
// @match        *://*.instagram.com/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/cjrobe/userscripts/main/instagram-pc-suite.user.js
// @downloadURL  https://raw.githubusercontent.com/cjrobe/userscripts/main/instagram-pc-suite.user.js
// @run-at       document-start
// @license      MIT
// ==/UserScript==
(function () {
  'use strict';

  // --- Configuration ---
  // Feed features
  const disableVideoLoop  = true;  // false = allow normal looping
  const showSeenCounter   = true;  // false = hide badges + HUD
  const seenThreshold     = 0.4;   // fraction visible before a post counts as seen
  const reencounterGapMs  = 4000;  // post must be gone from viewport this long before "seen" applies
  const autoPauseNewVideos = false; // true = pause videos when discovered (off: let videos autoplay)
  const commentsDefaultOn  = false; // false = comments hidden by default in PC mode
  const immersiveDefaultOn = true;  // curtain over the feed while in PC mode (hides open/close flash)

  // Must run before Instagram's code
  const originalAddEventListener = HTMLVideoElement.prototype.addEventListener;
  if (disableVideoLoop) {
    HTMLVideoElement.prototype.addEventListener = function (type) {
      if (type === 'ended') return;
      return originalAddEventListener.apply(this, arguments);
    };
  }

  // Registered at document-start, so this listener runs before Instagram's and can keep keys from them.
  // The whole key family is eaten: a like shortcut on keyup would undo ours.
  let pcKeyHandler = null;  // acts on keydown (set by initPcMode)
  let pcKeySwallow = null;  // returns true if PC mode owns this key event
  ['keydown', 'keypress', 'keyup'].forEach((type) => {
    window.addEventListener(type, (e) => {
      if (type === 'keydown') {
        if (pcKeyHandler) pcKeyHandler(e);
      } else if (pcKeySwallow && pcKeySwallow(e)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
  });
  let pcClickGuard = null;  // returns true if PC mode eats this mouse event
  ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach((type) => {
    window.addEventListener(type, (e) => {
      if (pcClickGuard && pcClickGuard(e)) {
        if (type === 'click') e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
  });

  // Posts are tracked by the code in their link (/p/<code>/), never by element
  // or index: Instagram recycles the feed's elements.
  function articleCode(article) {
    if (!article) return null;
    const a = article.querySelector('a[href*="/p/"], a[href*="/reel/"]');
    const m = a && a.getAttribute('href').match(/\/(?:p|reel)\/([^\/]+)/);
    return m ? m[1] : null;
  }

  // What is left of an element after its ancestors (up to `stop`) and the window
  // clip it; `nearest` = only the closest clipping ancestor
  function clipRect(el, stop, nearest) {
    const r = el.getBoundingClientRect();
    let left = Math.max(0, r.left), top = Math.max(0, r.top);
    let right = Math.min(innerWidth, r.right), bottom = Math.min(innerHeight, r.bottom);
    for (let p = el.parentElement; p && p !== stop; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (!/hidden|clip|scroll|auto/.test(cs.overflowX + ' ' + cs.overflowY)) continue;
      const q = p.getBoundingClientRect();
      left = Math.max(left, q.left); top = Math.max(top, q.top);
      right = Math.min(right, q.right); bottom = Math.min(bottom, q.bottom);
      if (nearest) break;
    }
    return { left, top, right, bottom, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  }
  const boxCSS = (left, top, width, height) =>
    `position:absolute;left:${left}px;top:${top}px;width:${width}px;height:${height}px;`;
  const buttonOf = (svg) => svg.closest('button, [role="button"]') || svg.parentElement;
  function makeDiv(id, parent, html) {
    const d = document.createElement('div');
    if (id) d.id = id;
    if (html) d.innerHTML = html;
    if (parent) parent.appendChild(d);
    return d;
  }

  function visibleHeight(el) {
    const r = el.getBoundingClientRect();
    return Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
  }
  function feedArticles() {
    // feed posts only, not the modal's
    return [...document.querySelectorAll('article')].filter(a => !a.closest('div[role="dialog"]'));
  }
  function mostVisibleArticle() {
    let best = null, bestH = 0;
    feedArticles().forEach((a) => {
      const h = visibleHeight(a);
      if (h > bestH) { bestH = h; best = a; }
    });
    return best;
  }
  function articleByCode(code) {
    return feedArticles().find((a) => articleCode(a) === code) || null;
  }

  // --- Seen tracking (this session only) ---
  const sessionNums   = new Map(); // code -> Nth unique post seen this session
  const seenAgain     = new Set(); // codes re-encountered after leaving the viewport
  const lastVisibleAt = new Map(); // code -> last visibility ping (ms)
  let hud = null;
  let pcActive = false;          // set by PC mode below
  let pcCounter = null;          // PC-mode fallback counter (top-right; used when immersive OFF)
  let pcLabelCount = null;       // count line inside the vertical curtain label (immersive ON)
  let pcPostNumber = 0;

  function updateHud() {
    if (!showSeenCounter || !document.body) return;
    if (!hud || !hud.isConnected) {
      hud = makeDiv('igps-hud', document.body);
    }
    // Write only on change: every write re-triggers our MutationObserver
    const displayWanted = pcActive ? 'none' : '';
    if (hud.style.display !== displayWanted) hud.style.display = displayWanted;
    const curArt = mostVisibleArticle();
    const curNum = curArt ? sessionNums.get(articleCode(curArt)) : null;
    const hudText = (curNum ? 'Post #' + curNum + ', ' : '') + sessionNums.size + ' seen';
    if (hud.textContent !== hudText) hud.textContent = hudText;
    if (pcActive) {
      const counterText = 'Post #' + pcPostNumber + ', ' + sessionNums.size + ' seen';
      // The label shows this with immersive on, the counter with it off
      if (pcLabelCount && pcLabelCount.textContent !== counterText) pcLabelCount.textContent = counterText;
      if (pcCounter && pcCounter.textContent !== counterText) pcCounter.textContent = counterText;
    }
  }

  function addBadge(article, num, seenBefore) {
    if (!showSeenCounter) return;
    // None in the modal: it would sit on Close
    if (article.closest('div[role="dialog"]')) return;
    let b = article.querySelector('.igps-badge');
    if (!b) {
      b = document.createElement('div');
      b.className = 'igps-badge';
      article.style.position = 'relative';
      article.appendChild(b);
    }
    const text = '#' + num + (seenBefore ? ' · seen' : '');
    if (b.textContent !== text) {
      b.textContent = text;
      b.style.background = seenBefore ? 'rgba(120,120,120,0.85)' : 'rgba(220,40,40,0.85)';
    }
  }

  // Safe to repeat; also restores badges React wipes
  function markSeen(article) {
    const code = articleCode(article);
    if (!code) return null;
    const now = Date.now();
    // "Seen" = viewed before, gone for reencounterGapMs, and back
    if (sessionNums.has(code) && now - (lastVisibleAt.get(code) || 0) > reencounterGapMs) {
      seenAgain.add(code); // sticky for the rest of the session
    }
    lastVisibleAt.set(code, now);
    if (!sessionNums.has(code)) sessionNums.set(code, sessionNums.size + 1);
    addBadge(article, sessionNums.get(code), seenAgain.has(code));
    updateHud();
    return code;
  }

  // Instant, but browsers stop it in throttled tabs, so a poller counts too
  const seenObserver = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (e.isIntersecting && e.intersectionRatio >= seenThreshold) markSeen(e.target);
    });
  }, { threshold: [seenThreshold] });

  function watchArticles() {
    document.querySelectorAll('article:not([data-igps])').forEach((a) => {
      a.dataset.igps = '1';
      seenObserver.observe(a);
    });
  }

  setInterval(() => {
    document.querySelectorAll('article').forEach((a) => {
      const r = a.getBoundingClientRect();
      if (r.height > 0 && visibleHeight(a) / r.height >= seenThreshold) markSeen(a);
    });
    // All videos, every time: Instagram sets src late and React can delete the bar
    document.querySelectorAll('video').forEach(createProgressBar);
  }, 800);

  // --- Progress bar ---
  function createProgressBar(video) {
    if (!video.parentElement) return;

    // Once per video: these live on the element, which React keeps
    if (disableVideoLoop && !video.hasAttribute('noloop')) {
      video.loop = false;
      video.setAttribute('noloop', '');
      // Never pause one already being watched
      if (autoPauseNewVideos && video.currentTime < 0.5) video.pause();

      // Replay ended videos on click, and note a manual pause or play
      if (video.parentNode) {
        video.parentNode.querySelectorAll('div[role]').forEach(el => {
          Object.keys(el).some(k => {
            if (k.startsWith('__reactProps$')) {
              if (String(el[k].onClick).includes('pause')) {
                el.addEventListener('click', () => {
                  if (video.ended) {
                    delete video.dataset.igpcUserPaused;
                    video.currentTime = 0;
                    video.play();
                    return;
                  }
                  // After Instagram's own handler has toggled it
                  setTimeout(() => {
                    if (video.paused) video.dataset.igpcUserPaused = '1';
                    else delete video.dataset.igpcUserPaused;
                  }, 100);
                });
              }
              return true;
            }
          });
        });
      }

      // A manual pause holds: Instagram's autoplay may not restart it
      video.addEventListener('play', () => {
        if (video.dataset.igpcUserPaused) video.pause();
      });

      // At the end it stays on the last frame: only J moves on

      video.addEventListener('timeupdate', () => {
        if (disableVideoLoop) video.loop = false;
        showProgress(video);
      });
    }

    // Again whenever React has wiped it
    if (video.parentElement.querySelector('.igps-progress-bar')) return;

    const bar = makeDiv('', null, '<div class="igps-fill"></div><div class="igps-dot"></div>');
    bar.className = 'igps-progress-bar';

    video.parentElement.style.position = 'relative';
    video.parentElement.appendChild(bar);
  }

  // The video whose bar is at this point: the bottom 22px of its picture,
  // unless a small button (sound, tags) sits there
  function barVideoAt(x, y, target) {
    const button = target.closest('button, a[href], [role="button"]');
    if (button && button.getBoundingClientRect().height < 60) return null;
    for (const v of document.querySelectorAll('video')) {
      const r = v.getBoundingClientRect();
      if (y < r.bottom - 22 || y > r.bottom || !isFinite(v.duration)) continue;
      const post = v.closest('article') || v.parentElement;
      if (!post.contains(target)) continue; // something else lies over the post
      const c = clipRect(v, post);
      if (x >= c.left && x <= c.right && y >= c.top && y <= c.bottom) return v;
    }
    return null;
  }

  // Click or drag to seek. Kept from Instagram, which would play or pause.
  let seeking = null;
  let seekClick = false;
  function seekAt(e) {
    if (e.type === 'pointerdown') {
      seekClick = false;
      seeking = e.button === 0 && e.target instanceof Element ? barVideoAt(e.clientX, e.clientY, e.target) : null;
      if (!seeking) return false;
      seekClick = true;
      heatBar(seeking);
    } else if (e.type === 'pointermove') {
      if (!seeking) {
        heatBar(e.target instanceof Element ? barVideoAt(e.clientX, e.clientY, e.target) : null);
        return false;
      }
    } else {
      const mine = !!seeking || seekClick;
      if (e.type === 'pointerup' || e.type === 'pointercancel') seeking = null;
      if (e.type === 'click') seekClick = false;
      return mine;
    }
    const r = seeking.getBoundingClientRect();
    seekVideo(seeking, seeking.duration * ((e.clientX - r.left) / r.width));
    return true;
  }
  ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click'].forEach((type) => {
    window.addEventListener(type, (e) => {
      if (!seekAt(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    }, true);
  });

  function showProgress(video) {
    const bar = video.parentElement && video.parentElement.querySelector('.igps-progress-bar');
    if (!bar || !video.duration) return;
    const at = (video.currentTime / video.duration) * 100;
    bar.querySelector('.igps-fill').style.width = at + '%';
    bar.querySelector('.igps-dot').style.left = 'clamp(8px, ' + at + '%, calc(100% - 8px))';
  }
  const baseStyle = document.createElement('style');
  baseStyle.textContent = `
    #igps-hud { position:fixed; top:70px; right:16px; z-index:99999; background:rgba(0,0,0,0.75); color:#fff;
      font:13px/1.4 sans-serif; padding:6px 10px; border-radius:8px; pointer-events:none; }
    .igps-badge { position:absolute; top:8px; right:8px; z-index:9999; font:bold 12px sans-serif; color:#fff;
      padding:3px 8px; border-radius:10px; pointer-events:none; }
    .igps-progress-bar { position:absolute; bottom:5px; left:0; width:100%; height:5px; background:rgba(0,0,0,0.5);
      pointer-events:none; z-index:9999; }
    .igps-fill { height:100%; width:0; background:#ff0000; }
    .igps-dot { position:absolute; top:50%; width:16px; height:16px; margin:-8px 0 0 -8px; border-radius:50%;
      background:#ff0000; box-shadow:0 0 3px rgba(0,0,0,0.6); transform:scale(0); transition:transform 0.12s ease; }
    .igps-hot .igps-dot { transform:scale(1); }
    html.igps-grab, html.igps-grab * { cursor:pointer !important; }

    #igpc-prompt, #igpc-notice, #igpc-hide-hint, #igpc-counter, #igpc-controls, #igpc-toggles {
      position:fixed; right:16px; z-index:100000; background:rgba(0,0,0,0.85); color:#fff;
      font:13px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; border-radius:8px; pointer-events:none; }
    #igpc-prompt, #igpc-notice, #igpc-hide-hint { bottom:16px; padding:8px 14px; opacity:0.7; }
    #igpc-prompt, #igpc-notice { z-index:99999; }
    #igpc-notice { opacity:1; }
    #igpc-counter { top:16px; padding:6px 12px; }
    #igpc-controls, #igpc-toggles { top:70px; padding:8px 12px; font-size:12px; line-height:1.8; opacity:0.8; white-space:nowrap; }
    #igpc-controls h6, #igpc-toggles h6 { margin:0 0 2px; font-size:10px; font-weight:bold; color:inherit; opacity:0.6; }

    #igpc-curtain, #igpc-label { position:fixed; pointer-events:none; opacity:0; transition:opacity 0.2s ease; }
    #igpc-curtain { inset:0; z-index:2; }
    #igpc-label { left:0; top:0; width:64px; height:100%; z-index:11; }
    #igpc-label-title, #igpc-label-count { position:absolute; left:0; width:64px; display:flex; justify-content:center; }
    #igpc-label-title { top:0; height:100%; align-items:center; }
    #igpc-label-title div, #igpc-label-count div { writing-mode:vertical-rl; transform:rotate(180deg); white-space:nowrap;
      font:bold 22px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif; color:#b0b3b8; letter-spacing:3px; }
    #igpc-label-count div { font-size:13px; font-weight:600; letter-spacing:1px; opacity:0.6; }

    #igpc-freeze, #igpc-hold { position:fixed; inset:0; z-index:10; pointer-events:none; }
    #igpc-freeze { opacity:0; }
    #igpc-freeze-text { border-left:1px solid var(--soft); box-sizing:border-box; padding:20px; opacity:0.8; overflow:hidden; }
    #igpc-freeze-text div { display:flex; align-items:center; gap:12px; margin-bottom:24px; }
    #igpc-freeze-text i { width:32px; height:32px; border-radius:50%; background:var(--shape); flex:none; }
    #igpc-freeze-text b { width:40%; height:12px; border-radius:6px; background:var(--shape); }
    #igpc-freeze-text p { height:10px; border-radius:5px; background:var(--soft); margin:0 0 14px; }
    #igpc-spinner { position:absolute; left:50%; top:50%; width:36px; height:36px; margin:-18px 0 0 -18px;
      border:3px solid rgba(255,255,255,0.25); border-top-color:rgba(255,255,255,0.9); border-radius:50%;
      animation:igpcspin 0.8s linear infinite; }
    @keyframes igpcspin { to { transform:rotate(360deg); } }`;

  // The bar under the mouse gets its dot, and keeps it while dragging.
  let hotBar = null;
  function heatBar(video) {
    const bar = video && video.parentElement ? video.parentElement.querySelector('.igps-progress-bar') : null;
    if (bar === hotBar) return;
    if (hotBar) hotBar.classList.remove('igps-hot');
    if (bar) bar.classList.add('igps-hot');
    document.documentElement.classList.toggle('igps-grab', !!bar);
    hotBar = bar;
  }
  document.addEventListener('mouseleave', () => { if (!seeking) heatBar(null); });

  function seekVideo(video, time) {
    if (!isFinite(video.duration)) return;
    const ended = video.ended;
    video.currentTime = Math.max(0, Math.min(video.duration - 0.05, time));
    showProgress(video);
    if (ended) video.play().catch(() => {}); // it had stopped at the end, not been paused
  }

  // --- PC mode ---
  const commentsStyle = document.createElement('style');
  commentsStyle.id = 'igpc-comments-style';

  function initPcMode() {
    // Codes, not elements: the feed recycles elements across awaits
    let currentArticle = null;
    let currentCode = null;
    let transitioning = false;
    let markerInterval = null;

    // Toggles survive reloads; the config is only the first default
    const PREFS_KEY = 'igpc_prefs_v1';
    let prefs;
    try { prefs = JSON.parse(localStorage.getItem(PREFS_KEY)) || {}; } catch (e) { prefs = {}; }
    let commentsHidden = prefs.commentsHidden != null ? prefs.commentsHidden : !commentsDefaultOn;
    let isMuted        = prefs.isMuted        != null ? prefs.isMuted        : true;
    let immersiveOn    = prefs.immersiveOn    != null ? prefs.immersiveOn    : immersiveDefaultOn;
    let controlsHidden = prefs.controlsHidden != null ? prefs.controlsHidden : false;
    function savePrefs() {
      try {
        localStorage.setItem(PREFS_KEY,
          JSON.stringify({ commentsHidden, isMuted, immersiveOn, controlsHidden }));
      } catch (e) {}
    }

    // Hides the feed. z-index 2 sits between the feed (0) and the post modal (3).
    const curtain = makeDiv('igpc-curtain', document.body);
    curtain.style.display = 'none';
    // Names the page behind. z-index 11: above the freeze frame, so it stays put.
    const curtainLabelWrap = makeDiv('igpc-label', document.body);
    const curtainLabelTitle = makeDiv('', makeDiv('igpc-label-title', curtainLabelWrap));
    // Fixed at its bottom edge, so longer counts never move the title
    const countBox = makeDiv('igpc-label-count', curtainLabelWrap);
    const curtainLabelCount = makeDiv('', countBox);
    pcLabelCount = curtainLabelCount; // updateHud writes the count here

    // Only when the title changes
    function layoutCurtainLabel() {
      const th = curtainLabelTitle.getBoundingClientRect().height || 60;
      const gap = 20; // breathing room between title and count
      countBox.style.bottom = 'calc(50% + ' + Math.round(th / 2 + gap) + 'px)';
    }

    let curtainLabelText = 'HOME'; // captured at activate() from the underlying page

    // Read before a modal changes the URL
    function computeCurtainLabel() {
      const NON_PROFILE = ['explore', 'reels', 'direct', 'stories', 'accounts', 'about', 'legal'];
      const m = location.pathname.match(/^\/([a-zA-Z0-9._]+)\/?$/);
      if (m && !NON_PROFILE.includes(m[1])) return 'Profile: ' + m[1];
      return 'HOME';
    }

    function updateCurtain() {
      // Shown only when immersive is off
      if (pcCounter) pcCounter.style.display = (pcActive && !immersiveOn) ? '' : 'none';
      if (pcActive && immersiveOn) {
        curtain.style.background =
          getComputedStyle(document.body).backgroundColor || 'rgb(26,26,26)';
        curtain.style.display = '';
        curtainLabelWrap.style.display = '';
        if (curtainLabelTitle.textContent !== curtainLabelText) {
          curtainLabelTitle.textContent = curtainLabelText;
        }
        layoutCurtainLabel();   // anchor count above the (now-measurable) title
        curtain.offsetWidth; // reflow so the opacity transition runs
        curtain.style.opacity = '1';
        curtainLabelWrap.style.opacity = '1';
        updateHud(); // refresh the count line for the just-shown label
      } else {
        curtain.style.opacity = '0';
        curtainLabelWrap.style.opacity = '0';
        setTimeout(() => {
          if (!(pcActive && immersiveOn)) {
            curtain.style.display = 'none';
            curtainLabelWrap.style.display = 'none';
          }
        }, 220);
      }
    }

    function toggleImmersive() {
      immersiveOn = !immersiveOn;
      savePrefs();
      updateCurtain();
      updateTogglesPanel();
    }

    // The media on screen: carousels keep their other slides mounted beside it
    function pickMainMedia(dialog, sel = 'video, img[src]') {
      const art = dialog.querySelector('article');
      if (!art) return null;
      let best = null, bestArea = 0;
      art.querySelectorAll(sel).forEach(el => {
        const r = clipRect(el, art, true);
        const area = r.width * r.height;
        if (area > bestArea) { bestArea = area; best = el; }
      });
      return bestArea > 10000 ? best : null; // ignore avatar-sized images
    }

    // The text column: the topmost ancestor of the form or date right of the media
    function findInfoColumn(art, mediaRect) {
      let el = art.querySelector('form') || art.querySelector('time');
      let best = null;
      while (el && el !== art) {
        const r = el.getBoundingClientRect();
        if (r.left >= mediaRect.right - 40 && r.width > 120 && r.height > 100) best = el;
        el = el.parentElement;
      }
      return best;
    }

    function copyMedia(el) {
      if (el.tagName !== 'VIDEO') {
        const img = document.createElement('img');
        img.src = el.currentSrc || el.src;
        return img;
      }
      if (!el.videoWidth) return null;
      const c = document.createElement('canvas');
      c.width = el.videoWidth;
      c.height = el.videoHeight;
      try { c.getContext('2d').drawImage(el, 0, 0); } catch (e) { return null; }
      return c;
    }

    // Holds the outgoing post fullscreen (above the modal, below our panels)
    // while the next one opens and loads
    let freezeEl = null;
    async function raiseFreezeFrame() {
      dropFreezeFrame();
      const dialog = getDialog();
      if (!dialog) return;
      const bg = getComputedStyle(document.body).backgroundColor || 'rgb(26,26,26)';
      // Invisible until the copy has decoded, or a gray frame flashes first
      const layer = makeDiv('igpc-freeze');
      layer.style.background = bg;
      const media = pickMainMedia(dialog);
      let copy = null;
      if (media) {
        const r = media.getBoundingClientRect();
        copy = copyMedia(media);
        if (copy && r.width > 0) {
          copy.style.cssText = boxCSS(...[r.left, r.top, r.width, r.height].map(Math.round)) +
            'object-fit:contain;opacity:0.8;'; // 80% = held, not current
          layer.appendChild(copy);
        }

        // Shapes in place of the text column, so the layout doesn't collapse
        const art = dialog.querySelector('article');
        const aR = art.getBoundingClientRect();
        const col = findInfoColumn(art, r);
        const c = col ? col.getBoundingClientRect()
          : { left: r.right, top: aR.top, width: aR.right - r.right, height: aR.height };
        const box = [c.left, c.top, c.width, c.height].map(Math.round);
        if (box[2] > 120 && box[3] > 100) {
          const rgb = (bg.match(/\d+/g) || [26, 26, 26]).map(Number);
          const dark = (rgb[0] + rgb[1] + rgb[2]) / 3 < 128;
          const tone = dark ? '255,255,255' : '0,0,0';
          const panel = makeDiv('igpc-freeze-text', layer,
            '<div><i></i><b></b></div>' + [72, 58, 65, 38, 66, 52, 60, 44].map(w => `<p style="width:${w}%"></p>`).join(''));
          panel.style.cssText = boxCSS(...box) + `background:${dark ? '#212328' : '#fff'};` +
            `--shape:rgba(${tone},0.10);--soft:rgba(${tone},0.06);`;
        }
      }
      makeDiv('igpc-spinner', layer);
      document.body.appendChild(layer);
      freezeEl = layer;
      const paintTick = () => new Promise((res) => {
        requestAnimationFrame(() => requestAnimationFrame(res));
        setTimeout(res, 150); // rAF never fires in hidden tabs
      });
      if (copy && copy.decode) { try { await copy.decode(); } catch (e) {} }
      await paintTick();
      // Same picture as the modal beneath: no transition on the way in
      layer.style.opacity = '1';
      layer.offsetWidth;
      layer.style.transition = 'opacity 0.2s ease'; // for the fade-out
      await paintTick(); // on screen before the caller closes the modal
      setTimeout(() => { if (freezeEl === layer) dropFreezeFrame(); }, 3000); // never longer
    }

    function dropFreezeFrame() {
      const layer = freezeEl;
      if (!layer) return;
      freezeEl = null;
      // The new post eases 0.8 -> 1 while the freeze fades out
      const d = getDialog();
      if (d) {
        d.style.transition = 'opacity 0.25s ease';
        d.style.opacity = '0.8';
        d.offsetWidth; // reflow so the transition runs
        d.style.opacity = '1';
        setTimeout(() => { d.style.transition = ''; d.style.opacity = ''; }, 400);
      }
      layer.style.opacity = '0';
      setTimeout(() => layer.remove(), 260);
    }

    // Resolves when the modal's media can be shown (or timeout)
    function waitForDialogMedia(timeout = 2000) {
      return new Promise((resolve) => {
        const t0 = Date.now();
        const check = () => {
          const d = getDialog();
          if (!d) { resolve(false); return; }
          const v = d.querySelector('article video');
          const img = d.querySelector('article img[src]');
          if ((v && v.readyState >= 2) || (img && img.complete && img.naturalWidth > 0)) {
            resolve(true); return;
          }
          if (Date.now() - t0 > timeout) { resolve(false); return; }
          setTimeout(check, 100);
        };
        check();
      });
    }

    function shownMedia() {
      const d = getDialog();
      return d ? pickMainMedia(d) : null;
    }
    function shownMediaSrc() {
      const m = shownMedia();
      return m ? m.currentSrc || m.src || '' : '';
    }
    // The picture exactly as shown: every large layer (some photos have two), clipped
    async function holdPicture() {
      const layer = makeDiv('igpc-hold');
      const d = getDialog();
      const art = d && d.querySelector('article');
      const decoding = [];
      (art ? art.querySelectorAll('img, video') : []).forEach(el => {
        const r = el.getBoundingClientRect();
        if (r.width * r.height < 10000) return;
        const c = clipRect(el, art);
        if (c.width < 1 || c.height < 1) return;
        const copy = copyMedia(el);
        if (!copy) return;
        if (copy.decode) decoding.push(copy.decode().catch(() => {}));
        const cs = getComputedStyle(el);
        copy.style.cssText = boxCSS(r.left - c.left, r.top - c.top, r.width, r.height) +
          `max-width:none;object-fit:${cs.objectFit};object-position:${cs.objectPosition};filter:${cs.filter};opacity:${cs.opacity};`;
        const box = makeDiv('', layer);
        box.style.cssText = boxCSS(c.left, c.top, c.width, c.height) + 'overflow:hidden;';
        box.appendChild(copy);
      });
      await Promise.race([Promise.all(decoding), delay(100)]);
      document.body.appendChild(layer);
      return layer;
    }
    // An unloaded post shows a preview, then the full picture, and gray shapes in
    // the text column: resolves once that has settled for 5 frames (or timeout)
    function waitForNewPost(oldSrc, timeout = 2000) {
      return new Promise((resolve) => {
        const t0 = performance.now();
        let steady = 0;
        const check = () => {
          const d = getDialog();
          const m = shownMedia();
          const src = m ? m.currentSrc || m.src || '' : '';
          const loading = !d || [...d.querySelectorAll('article [role="progressbar"], article [data-visualcompletion="loading-state"]')]
            .some(e => e.getClientRects().length);
          const ready = src && src !== oldSrc && !loading &&
            (m.tagName === 'VIDEO' ? m.readyState >= 2 : m.complete && m.naturalWidth > 0);
          steady = ready ? steady + 1 : 0;
          if (steady >= 5 || performance.now() - t0 > timeout) { resolve(!!ready); return; }
          if (document.hidden) setTimeout(check, 20); else requestAnimationFrame(check);
        };
        check();
      });
    }

    // --- Prompt + HUD panels ---
    // key: [name in the panel, action, id of its ON/OFF switch]
    const KEY_ACTIVATE = 'f', KEY_HIDE = 'h';
    const SHORTCUTS = {
      k: ['prev post', () => navigate('prev')],
      j: ['next post', () => navigate('next')],
      l: ['like', () => toggleLike()],
      b: ['save', () => toggleSave()],
      u: ['profile ↗', () => openAuthorProfile()],
      t: ['translate', () => manualTranslate()],
      a: ['gallery prev', () => galleryNavigate('backward')],
      s: ['gallery next', () => galleryNavigate('forward')],
      p: ['play/pause', () => togglePlayPause()],
      c: ['comments', () => toggleComments(), 'igpc-t-comments'],
      m: ['mute', () => toggleMute(), 'igpc-t-mute'],
      i: ['immersive', () => toggleImmersive(), 'igpc-t-immersive'],
      [KEY_HIDE]: ['hide controls', () => toggleHideControls()],
    };
    const PROMPT_ENTER = `Press <b>${KEY_ACTIVATE.toUpperCase()}</b> for PC mode`;
    const PROMPT_LEAVE = `Press <b>${KEY_ACTIVATE.toUpperCase()}</b> to leave PC mode`;

    const prompt = makeDiv('igpc-prompt', document.body, PROMPT_ENTER);
    const rows = Object.entries(SHORTCUTS).map(([k, [name, , id]]) =>
      ({ id, html: `<div${id ? ` id="${id}"` : ''}><b>${k.toUpperCase()}</b> ${name}${id ? ' <span>ON</span>' : ''}</div>` }));
    const controls = rows.filter(r => !r.id).map(r => r.html);
    controls.splice(-1, 0, '<div><b>←</b> / <b>→</b> seek</div>');
    const controlsPanel = makeDiv('igpc-controls', document.body,
      `<h6>CONTROLS</h6><div><b>${KEY_ACTIVATE.toUpperCase()}</b> / <b>Esc</b> exit</div>` + controls.join(''));
    const togglesPanel = makeDiv('igpc-toggles', document.body,
      '<h6>TOGGLES</h6>' + rows.filter(r => r.id).map(r => r.html).join(''));

    function updateTogglesPanel() {
      const cEl = document.querySelector('#igpc-t-comments span');
      const mEl = document.querySelector('#igpc-t-mute span');
      const iEl = document.querySelector('#igpc-t-immersive span');
      if (cEl) cEl.textContent = commentsHidden ? 'OFF' : 'ON';
      if (mEl) mEl.textContent = isMuted ? 'ON' : 'OFF';
      if (iEl) iEl.textContent = immersiveOn ? 'ON' : 'OFF';
    }

    const counter = pcCounter = makeDiv('igpc-counter', document.body);
    const hideHint = makeDiv('igpc-hide-hint', document.body, `Press <b>${KEY_HIDE.toUpperCase()}</b> to show controls`);
    [controlsPanel, togglesPanel, counter, hideHint].forEach(p => { p.style.display = 'none'; });

    function applyControlsVisibility() {
      const panels = pcActive && !controlsHidden ? '' : 'none';
      controlsPanel.style.display = togglesPanel.style.display = panels;
      hideHint.style.display = pcActive && controlsHidden ? '' : 'none';
      if (!pcActive) return;
      prompt.style.display = panels;
      if (!panels) {
        togglesPanel.style.top = Math.round(controlsPanel.getBoundingClientRect().bottom + 12) + 'px';
      }
    }

    function toggleHideControls() {
      controlsHidden = !controlsHidden;
      savePrefs();
      applyControlsVisibility();
    }

    // Share sheets and menus are dialogs too: only one with an article is the post
    function getDialog() {
      return [...document.querySelectorAll('div[role="dialog"]')]
        .find(d => d.querySelector('article')) || null;
    }
    function closeDialog() {
      const dialog = getDialog();
      if (!dialog) return;
      // history.back() can leave Instagram, so Close comes first
      const closeSvg = dialog.querySelector('svg[aria-label="Close"]') ||
                       document.querySelector('svg[aria-label="Close"]');
      const btn = closeSvg && buttonOf(closeSvg);
      if (btn) { btn.click(); return; }
      if (/^\/(?:p|reel)\//.test(location.pathname)) window.history.back();
    }
    function waitForDialog(timeout = 3000) {
      return new Promise((resolve) => {
        if (getDialog()) { resolve(true); return; }
        const obs = new MutationObserver(() => {
          if (getDialog()) { obs.disconnect(); resolve(true); }
        });
        obs.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => { obs.disconnect(); resolve(false); }, timeout);
      });
    }
    function waitForDialogClose(timeout = 1500) {
      return new Promise((resolve) => {
        if (!getDialog()) { resolve(); return; }
        const obs = new MutationObserver(() => {
          if (!getDialog()) { obs.disconnect(); resolve(); }
        });
        obs.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => { obs.disconnect(); resolve(); }, timeout);
      });
    }
    const delay = ms => new Promise(r => setTimeout(r, ms));

    function getCommentButton(article) {
      const svg = article.querySelector('svg[aria-label="Comment"]');
      if (!svg) return null;
      return svg.closest('[role="button"]') || svg.parentElement;
    }

    function findNearestArticle() {
      const articles = feedArticles();
      if (articles.length === 0) return null;
      let closest = articles[0];
      let closestDist = Infinity;
      for (const a of articles) {
        const dist = Math.abs(a.getBoundingClientRect().top);
        if (dist < closestDist) { closestDist = dist; closest = a; }
      }
      return closest;
    }

    function getAdjacentArticle(current, direction) {
      const articles = feedArticles();
      let idx = current ? articles.indexOf(current) : -1;
      // The feed recycled it: find it again by code
      if (idx === -1 && current) {
        const code = articleCode(current);
        if (code) idx = articles.findIndex(a => articleCode(a) === code);
      }
      if (idx === -1) idx = articles.indexOf(findNearestArticle());
      if (idx === -1) {
        return direction === 'next' ? articles[0] : articles[articles.length - 1];
      }
      if (direction === 'next') {
        return idx + 1 < articles.length ? articles[idx + 1] : null;
      } else {
        return idx - 1 >= 0 ? articles[idx - 1] : null;
      }
    }

    // By code: recycled old posts would look new and send J backwards
    function waitForNewArticle(beforeCodes, timeout = 5000) {
      const findNew = () => feedArticles().find(a => {
        const c = articleCode(a);
        return c && !beforeCodes.has(c);
      });
      return new Promise((resolve) => {
        const initial = findNew();
        if (initial) { resolve(initial); return; }
        const obs = new MutationObserver(() => {
          const n = findNew();
          if (n) { obs.disconnect(); resolve(n); }
        });
        obs.observe(document.body, { childList: true, subtree: true });
        setTimeout(() => { obs.disconnect(); resolve(findNew() || null); }, timeout);
      });
    }

    // Carousels keep other slides' videos mounted, and all would be heard
    let shownVideo = null;
    function syncVideos(force) {
      const d = getDialog();
      if (!d) { shownVideo = null; return; }
      const v = pickMainMedia(d, 'video');
      if (!force && v === shownVideo) return;
      shownVideo = v;
      d.querySelectorAll('video').forEach(o => {
        o.loop = false;
        o.muted = isMuted;
        if (o !== v) o.pause();
      });
      if (v && !v.ended && !v.dataset.igpcUserPaused) v.play().catch(() => {});
    }

    // No Comment button means comments are off, so it can't open in the modal.
    // A post still loading has no buttons yet.
    async function readyCommentButton(article) {
      article.scrollIntoView({ behavior: 'smooth', block: 'center' });
      await delay(500);
      for (let i = 0; i < 15; i++) {
        const btn = getCommentButton(article);
        if (btn) return btn;
        if (article.querySelector('svg[aria-label="Like"], svg[aria-label="Unlike"]')) return null;
        await delay(100);
      }
      return null;
    }

    async function openArticle(article, readyBtn) {
      const btn = readyBtn || await readyCommentButton(article);
      if (!btn) return false;

      btn.click();
      const opened = await waitForDialog();

      if (opened) {
        markCommentsContainer();
        await delay(200);
        markCommentsContainer();
        syncVideos(true);
      }
      return opened;
    }

    // A profile post's own arrows: inside the dialog, outside the article
    // (carousel arrows are inside the article)
    function postNavArrow(direction) {
      const dialog = getDialog();
      const article = dialog && dialog.querySelector('article');
      if (!article) return null;
      const next = direction === 'next';
      const clickable = el => el.closest('button, a[href], [role="button"]') || el.parentElement;
      const labelled = [...document.querySelectorAll('svg[aria-label], button[aria-label], [role="button"][aria-label]')]
        // they may sit beside the dialog; page content and posts never count
        .filter(x => dialog.contains(x) ? !article.contains(x) : !x.closest('article, main, nav, header, [role="dialog"]'));
      const names = next ? /^next( post)?$/i : /^(go back|previous( post)?)$/i;
      const el = labelled.find(x => names.test(x.getAttribute('aria-label')));
      if (el) return el.tagName.toLowerCase() === 'svg' ? clickable(el) : el;
      // Instagram renamed the label: take the icon beside the post, mid-height
      const a = article.getBoundingClientRect();
      const icon = [...dialog.querySelectorAll('svg')].find(x => {
        if (article.contains(x) || /close|more/i.test(x.getAttribute('aria-label') || '')) return false;
        const r = x.getBoundingClientRect();
        const y = r.top + r.height / 2;
        return r.width > 0 && y > innerHeight * 0.3 && y < innerHeight * 0.7 &&
          (next ? r.left >= a.right : r.right <= a.left);
      });
      return icon ? clickable(icon) : null;
    }

    // Set up whatever post modal is open
    function adoptCurrentDialog() {
      const d = getDialog();
      const art = d && d.querySelector('article');
      if (!art) return false;
      markCommentsContainer();
      syncVideos(true);
      const code = markSeen(art);
      if (code) { pcPostNumber = sessionNums.get(code); currentCode = code; }
      updateHud();
      return true;
    }

    // By code first, then the held element, then what is on screen
    function resolveCurrentArticle() {
      return (currentCode && articleByCode(currentCode)) ||
        (currentArticle && document.contains(currentArticle) ? currentArticle : null) ||
        findNearestArticle();
    }

    async function reopenCurrent() {
      const cur = resolveCurrentArticle();
      if (cur) await openArticle(cur);
    }

    // The post before or after `from`, loading more of the feed when needed.
    async function findTarget(from, direction) {
      const target = getAdjacentArticle(from, direction);
      if (target || direction !== 'next') return target;
      const beforeCodes = new Set(feedArticles().map(articleCode).filter(Boolean));
      const last = feedArticles().pop();
      if (last) {
        last.scrollIntoView({ behavior: 'smooth', block: 'start' });
        await delay(400);
        window.scrollBy(0, 800);
        await delay(300);
        window.scrollBy(0, 800);
      }
      return waitForNewArticle(beforeCodes);
    }

    async function navigate(direction) {
      if (transitioning) return;
      transitioning = true;
      clearTimeout(actionTimer); // a like/save check never outlives its post

      // On a profile the modal stays open and its own arrows are used
      try {
        let arrow = postNavArrow(direction);
        if (!arrow && getDialog() && !feedArticles().length) {
          // No arrow: the first or last post, so stay
          await delay(400);
          arrow = postNavArrow(direction);
          if (!arrow) return;
        }
        if (arrow) {
          const oldMedia = shownMediaSrc();
          if (immersiveOn) {
            // The feed's freeze and fade, over the post only
            const r = getDialog().querySelector('article').getBoundingClientRect();
            const raised = raiseFreezeFrame();
            if (freezeEl) {
              freezeEl.style.clipPath = 'inset(' + Math.max(0, r.top) + 'px ' + Math.max(0, innerWidth - r.right) +
                'px ' + Math.max(0, innerHeight - r.bottom) + 'px ' + Math.max(0, r.left) + 'px)';
            }
            await raised;
            arrow.click();
            await waitForNewPost(oldMedia);
            adoptCurrentDialog();
            return; // the finally below fades the freeze away
          }
          // Without the curtain: hold just the picture, then cut
          const held = await holdPicture();
          try {
            arrow.click();
            await waitForNewPost(oldMedia);
          } finally {
            held.remove();
          }
          adoptCurrentDialog();
          return;
        }

        if (getDialog()) {
          // Awaited, so it is painted before the modal closes
          if (immersiveOn) await raiseFreezeFrame();
          closeDialog();
          await waitForDialogClose();
          await delay(100);
        }

        // Skip posts with comments off
        let from = resolveCurrentArticle();
        let target = null;
        let btn = null;
        for (let i = 0; i < 10 && !btn; i++) {
          target = await findTarget(from, direction);
          if (!pcActive) return;
          if (!target) break;
          btn = await readyCommentButton(target);
          if (!pcActive) return;
          from = target;
        }
        if (!btn) {
          await reopenCurrent();
          return;
        }

        currentArticle = target;
        currentCode = articleCode(target);
        const code = markSeen(target); // session number + seen flag
        pcPostNumber = code ? sessionNums.get(code) : pcPostNumber + (direction === 'next' ? 1 : -1);
        updateHud();

        await openArticle(target, btn);
        await waitForDialogMedia();
      } finally {
        dropFreezeFrame();
        transitioning = false;
      }
    }

    // --- Like / Save ---
    // Main icons are 24px, comment hearts 12px; else the largest match
    function findMainActionSvg(scope, selector) {
      const svgs = [...scope.querySelectorAll(selector)];
      return svgs.find(s => parseInt(s.getAttribute('height')) === 24) ||
        svgs.map(s => ({ s, w: s.getBoundingClientRect().width }))
            .filter(o => o.w > 0)
            .sort((a, b) => b.w - a.w)
            .map(o => o.s)[0] || null;
    }

    // Retry once if the label hasn't flipped after 800ms, unless the post changed
    // or another like/save was pressed
    let actionTimer = null;
    function openPostKey() {
      const d = getDialog();
      return d ? location.pathname + '|' + articleCode(d.querySelector('article')) : null;
    }
    function toggleAction(selector) {
      const dialog = getDialog();
      if (!dialog) return;
      const svg = findMainActionSvg(dialog, selector);
      if (!svg) return;
      const before = svg.getAttribute('aria-label');
      const post = openPostKey();
      clearTimeout(actionTimer);
      buttonOf(svg).click();
      actionTimer = setTimeout(() => {
        if (!pcActive || transitioning || openPostKey() !== post) return;
        const now = findMainActionSvg(getDialog(), selector);
        if (now && now.getAttribute('aria-label') === before) {
          buttonOf(now).click();
        }
      }, 800);
    }

    function toggleLike() {
      toggleAction('svg[aria-label="Like"], svg[aria-label="Unlike"]');
    }

    function toggleSave() {
      // Saved shows as Remove
      toggleAction('svg[aria-label="Save"], svg[aria-label="Remove"]');
    }

    // One click per press, never on a timer: repeated clicks got Instagram's
    // translate endpoint to answer 403.
    function manualTranslate() {
      const d = getDialog();
      const scope = d && d.querySelector('article');
      if (!scope) return;
      for (const el of scope.querySelectorAll('span, div, button')) {
        if (el.children.length === 0 && /^see translation$/i.test((el.textContent || '').trim())) {
          (el.closest('[role="button"], button') || el).click();
          return;
        }
      }
    }

    // The avatar names the author; else the first username-shaped link
    const NON_PROFILE_ROUTES = ['p', 'reel', 'reels', 'explore', 'direct',
      'stories', 'accounts', 'about', 'legal'];
    function openAuthorProfile() {
      const dialog = getDialog();
      const scope = (dialog && dialog.querySelector('article')) || mostVisibleArticle();
      if (!scope) return;
      let username = null;
      const avatar = scope.querySelector('img[alt*="profile picture"]');
      const avatarLink = avatar && avatar.closest('a[href]');
      const fromHref = (a) => {
        const m = (a.getAttribute('href') || '').match(/^\/([a-zA-Z0-9._]+)\/?$/);
        return m && !NON_PROFILE_ROUTES.includes(m[1]) ? m[1] : null;
      };
      if (avatarLink) username = fromHref(avatarLink);
      if (!username) {
        for (const a of scope.querySelectorAll('a[href]')) {
          username = fromHref(a);
          if (username) break;
        }
      }
      if (username) window.open('https://www.instagram.com/' + username + '/', '_blank', 'noopener');
    }

    function galleryNavigate(direction) {
      const dialog = getDialog();
      if (!dialog) return;
      // Not the dialog: post arrows there have the same labels
      const scope = dialog.querySelector('article') || dialog;
      const sel = direction === 'forward'
        ? 'button[aria-label="Next"], svg[aria-label="Next"]'
        : 'button[aria-label="Go Back"], button[aria-label="Go back"], ' +
          'svg[aria-label="Go Back"], svg[aria-label="Go back"]';
      const el = scope.querySelector(sel);
      if (!el) return;
      buttonOf(el).click();
    }

    // Rows link their author first; comment rows also link to /p/CODE/c/ID/
    function rowAuthor(el) {
      for (const a of el ? el.querySelectorAll('a[href]') : []) {
        const m = (a.getAttribute('href') || '').match(/^\/([a-zA-Z0-9._]+)\/?$/);
        if (m && !NON_PROFILE_ROUTES.includes(m[1])) return m[1];
      }
      return null;
    }
    function isCaptionRow(row, article) {
      if (!row || row.getAttribute('role') !== 'button' || !row.querySelector('li')) return false;
      if (!row.querySelector('a[href*="/c/"]')) return true;
      const author = rowAuthor(row);
      return !!author && author === rowAuthor(article.querySelector('header'));
    }

    // comments-list: the first row is the caption and stays. comments-only: no caption.
    function markCommentsContainer() {
      const dialog = getDialog();
      const article = dialog && dialog.querySelector('article');
      if (!article) return;
      const uls = [...article.querySelectorAll('ul')];
      const marks = new Map();
      const captioned = uls.find(ul => isCaptionRow(ul.children[0], article));
      if (captioned) {
        marks.set(captioned, 'comments-list');
      } else {
        uls.forEach(ul => {
          const outer = ul.parentElement.closest('ul');
          if (outer && article.contains(outer)) return;
          if (ul.querySelector('a[href*="/c/"]')) marks.set(ul, 'comments-only');
        });
      }
      uls.forEach(ul => {
        const want = marks.get(ul) || null;
        if (ul.getAttribute('data-igpc') === want) return;
        if (want) ul.setAttribute('data-igpc', want);
        else ul.removeAttribute('data-igpc');
      });
    }

    function updateCommentsCSS() {
      if (commentsHidden) {
        commentsStyle.textContent =
          'div[role="dialog"] [data-igpc="comments-list"] > div:not(:first-child) { display: none !important; }' +
          'div[role="dialog"] [data-igpc="comments-list"] > ul { display: none !important; }' +
          'div[role="dialog"] [data-igpc="comments-only"] > * { display: none !important; }' +
          'div[role="dialog"] article form { display: none !important; }';
      } else {
        commentsStyle.textContent = '';
      }
    }

    function toggleComments() {
      if (!getDialog()) return;
      commentsHidden = !commentsHidden;
      savePrefs();
      markCommentsContainer();
      updateCommentsCSS();
      updateTogglesPanel();
    }

    function togglePlayPause() {
      const dialog = getDialog();
      const video = dialog && pickMainMedia(dialog, 'video');
      if (!video) return;
      if (video.ended) {                       // replay from start
        delete video.dataset.igpcUserPaused;
        video.currentTime = 0;
        video.play();
      } else if (video.paused) {
        delete video.dataset.igpcUserPaused;   // explicit play clears the hold
        video.play();
      } else {
        video.dataset.igpcUserPaused = '1';    // sticky until the user plays
        video.pause();
      }
    }

    // On a photo the arrow keys stay Instagram's own
    const SEEK_KEYS = { arrowleft: -5, arrowright: 5 };
    function shownPcVideo() {
      const d = getDialog();
      const m = d && pickMainMedia(d, 'video');
      return m && isFinite(m.duration) ? m : null;
    }

    function toggleMute() {
      isMuted = !isMuted;
      savePrefs();
      const dialog = getDialog();
      const scope = dialog || document;
      scope.querySelectorAll('video').forEach(v => { v.muted = isMuted; });
      updateTogglesPanel();
    }

    // Needs an open post, a feed or a grid. A post's own page has none to move through.
    const onPostPage = () => /^\/(?:[^\/]+\/)?(?:p|reel|tv)\/[^\/]+/.test(location.pathname);
    function canActivate() {
      if (getDialog()) return true;
      if (onPostPage() || /^\/(?:stories|direct)(?:\/|$)/.test(location.pathname)) return false;
      return feedArticles().length > 0 ||
        !!document.querySelector('main a[href*="/p/"], main a[href*="/reel/"]');
    }
    function updatePrompt() {
      const want = pcActive ? (controlsHidden ? 'none' : '') : (canActivate() ? '' : 'none');
      if (prompt.style.display !== want) prompt.style.display = want;
    }
    setInterval(updatePrompt, 500);
    const notice = makeDiv('igpc-notice', document.body);
    notice.style.display = 'none';
    let noticeTimer = null;
    function showNotice() {
      notice.textContent = 'PC mode not available ' + (onPostPage() ? 'on individual posts' : 'here');
      notice.style.display = '';
      clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => { notice.style.display = 'none'; }, 2500);
    }

    // --- Activate / Deactivate ---
    async function activate() {
      pcActive = true;
      // Before a modal changes the URL
      curtainLabelText = computeCurtainLabel();
      prompt.innerHTML = PROMPT_LEAVE;
      applyControlsVisibility(); // shows panels (or the hide-hint) per pref
      updateTogglesPanel();
      updateCommentsCSS(); // apply the default comments state immediately
      updateCurtain();     // raise the immersive curtain + counter visibility

      markerInterval = setInterval(() => { markCommentsContainer(); syncVideos(false); }, 500);
      pcPostNumber = 1;

      if (getDialog()) {
        // Post arrows mean it was opened from a profile
        if (postNavArrow('next') || postNavArrow('prev')) {
          const who = rowAuthor(getDialog().querySelector('article header'));
          if (who) { curtainLabelText = 'Profile: ' + who; updateCurtain(); }
        }
        adoptCurrentDialog();
        return;
      }

      let start = findNearestArticle();
      if (start) {
        // Feed: the nearest post that can open
        transitioning = true;
        try {
          let btn = await readyCommentButton(start);
          for (let i = 0; i < 10 && !btn && pcActive; i++) {
            start = await findTarget(start, 'next');
            if (!start) break;
            btn = await readyCommentButton(start);
          }
          if (!pcActive) return;
          if (!btn) { deactivate(); return; }
          currentArticle = start;
          currentCode = articleCode(start);
          const code = markSeen(start);
          if (code) pcPostNumber = sessionNums.get(code);
          updateHud();
          await openArticle(start, btn);
        } finally {
          transitioning = false;
        }
      } else {
        // Profile: open the first tile, then J/K use the modal's arrows
        const tile = document.querySelector('main a[href*="/p/"], main a[href*="/reel/"]');
        if (tile) {
          transitioning = true;
          tile.click();
          const opened = await waitForDialog();
          transitioning = false;
          if (!pcActive) return;
          if (opened) adoptCurrentDialog(); else deactivate(); // never a blank curtain
        } else {
          deactivate();
        }
      }
    }

    function deactivate() {
      pcActive = false;
      if (markerInterval) { clearInterval(markerInterval); markerInterval = null; }
      clearTimeout(actionTimer);
      shownVideo = null;
      prompt.innerHTML = PROMPT_ENTER;
      updatePrompt();
      applyControlsVisibility();             // pcActive false -> hides all panels + hint
      commentsStyle.textContent = '';        // never leave hide-rules active outside PC mode
      updateCurtain();                       // pcActive is false -> curtain + counter drop
      updateHud(); // restore feed HUD
      closeDialog();
    }

    // Closed from outside. Waits, as React can blink the dialog out for a frame.
    let dialogGoneTimer = null;
    const dialogObserver = new MutationObserver(() => {
      if (pcActive) markCommentsContainer(); // runs before paint: no flash
      if (pcActive && !transitioning && !getDialog()) {
        if (!dialogGoneTimer) {
          dialogGoneTimer = setTimeout(() => {
            dialogGoneTimer = null;
            if (pcActive && !transitioning && !getDialog()) deactivate();
          }, 600);
        }
      } else if (dialogGoneTimer && getDialog()) {
        clearTimeout(dialogGoneTimer);
        dialogGoneTimer = null;
      }
    });
    dialogObserver.observe(document.body, { childList: true, subtree: true });

    // --- Keyboard and mouse ---

    const notOurs = (e) => {
      const tag = e.target.tagName ? e.target.tagName.toLowerCase() : '';
      return tag === 'input' || tag === 'textarea' || e.target.isContentEditable ||
        e.ctrlKey || e.metaKey || e.altKey;
    };
    pcKeySwallow = (e) => {
      if (notOurs(e)) return false;
      const k = e.key.toLowerCase();
      if (k === KEY_ACTIVATE) return pcActive || canActivate();
      return pcActive && (k in SHORTCUTS || (k in SEEK_KEYS && !!shownPcVideo()));
    };

    // Instagram closes the post on any click around it: block those, but not real
    // buttons (Close, arrows) or a sheet open over the post
    function sheetOpen(article) {
      return [...document.querySelectorAll('div[role="dialog"]')].some(d =>
        !d.contains(article) && d.getClientRects().length);
    }
    pcClickGuard = (e) => {
      if (!e.isTrusted) return false; // the mod's own clicks (post arrows, Close)
      if (!pcActive || e.button !== 0 || !(e.target instanceof Element)) return false;
      const dialog = getDialog();
      const article = dialog && dialog.querySelector('article');
      if (!article) return false;
      if (sheetOpen(article)) return false;

      if (article.contains(e.target)) {
        // The date opens the full page: use a new tab
        const link = e.target.closest('a[href]');
        if (!link || !link.querySelector('time') || e.ctrlKey || e.metaKey || e.shiftKey) return false;
        if (!/^\/(?:[^\/]+\/)?(?:p|reel)\/[^\/]+\/?$/.test(link.getAttribute('href'))) return false;
        if (e.type === 'click') window.open(link.href, '_blank', 'noopener');
        return true;
      }
      const control = e.target.closest('button, a[href], [role="button"]');
      return !(control && !control.contains(article) &&
        (control.querySelector('svg, img') || control.textContent.trim()));
    };

    pcKeyHandler = (e) => {
      if (notOurs(e)) return;
      const k = e.key.toLowerCase();
      let action;
      if (k === KEY_ACTIVATE) {
        if (!pcActive && !canActivate()) { showNotice(); return; }
        action = pcActive ? deactivate : activate;
      } else if (!pcActive) {
        return;
      } else if (k === 'escape') {
        const d = getDialog();
        if (d && sheetOpen(d.querySelector('article'))) return; // closes the sheet first
        action = deactivate;
      } else if (k in SEEK_KEYS) {
        const v = shownPcVideo();
        if (v) action = () => seekVideo(v, v.currentTime + SEEK_KEYS[k]);
      } else if (k in SHORTCUTS) {
        action = SHORTCUTS[k][1];
      }
      if (!action) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      action();
    };
  }

  // --- Boot ---
  function init() {
    document.head.append(commentsStyle, baseStyle);

    // Instagram mutates the DOM constantly: one sweep per 150ms
    let mutationTimer = null;
    const observer = new MutationObserver(() => {
      if (mutationTimer) return;
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        document.querySelectorAll('video').forEach(createProgressBar);
        watchArticles();
      }, 150);
    });

    observer.observe(document.body, { childList: true, subtree: true });
    document.querySelectorAll('video').forEach(createProgressBar);
    watchArticles();
    updateHud();
    initPcMode();
  }

  if (document.body) init();
  else document.addEventListener('DOMContentLoaded', init);
})();
