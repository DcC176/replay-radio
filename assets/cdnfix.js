/* =========================================================================
 * 噼里啪啦 · CDN 兜底补丁（本地临时修复，不随程序更新保留）
 * -------------------------------------------------------------------------
 * 【一、录播】B 站下发的回放取流地址落在 cn-jsnj-fx-0x-0x.bilivideo.com
 *       （121.248.114.34/35/36）。这组节点当前 TCP 能连上，但 TLS 握手
 *       永远没有响应，播放器拿不到任何分片，于是界面一直停在「缓冲中…」。
 *       实测同一串签名 URL 换到 upos-sz-mirror*.bilivideo.com 可以正常
 *       返回 206（B 站签名与节点域名无关），所以这里把 MPD 里的
 *       BaseURL 上游地址改写成可用的镜像节点。
 *
 * 【二、直播】直播走 /api/live/stream?qn=xxx，由本机服务端去拉 B 站 FLV。
 *       服务端只会用 B 站下发的第一路，而那一路正是上面那组坏节点；
 *       服务端 58 秒超时后返回 200 空响应，播放器既没数据也不报错，
 *       界面永远「缓冲中」。这里在浏览器侧自己向 B 站要播放地址，
 *       挑一条不是坏节点的线路，改走程序的通用转发接口
 *       /api/stream?u=<base64url(真实 FLV 地址)>（该接口对直播 FLV 同样
 *       原样转发，且同源、无跨域问题）。解析失败就原样放行。
 *
 * 卸载：删掉 index.html 里 <script src="assets/cdnfix.js"></script> 这一行，
 *       再删掉本文件即可。
 * ========================================================================= */
(function () {
  'use strict';

  if (window.__prCdnFixInstalled) return;
  window.__prCdnFixInstalled = true;

  /* 可用的镜像节点，按顺序轮换尝试（程序自己失败重试时会再取一次 MPD） */
  var MIRRORS = [
    'upos-sz-mirrorcos.bilivideo.com',
    'upos-sz-mirrorali.bilivideo.com',
    'upos-sz-mirror08c.bilivideo.com',
    'upos-sz-mirrorbd.bilivideo.com'
  ];
  var mirrorIdx = 0;

  /* 只改写这组有问题的江苏教育网节点，其余地址不动 */
  var BROKEN_HOST = /^cn-jsnj-fx-\d+-\d+\.bilivideo\.com$/i;

  function b64uDecode(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    try { return decodeURIComponent(escape(bin)); } catch (e) { return bin; }
  }

  function b64uEncode(str) {
    var bin = unescape(encodeURIComponent(str));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  /* 把 MPD 里每个 u=<base64url(上游地址)> 的上游 host 换成可用节点。
     注意：MPD 里 CDN 域名是 base64 编码的，不能拿明文 'bilivideo' 做前置判断。 */
  function fixMpd(text) {
    if (!text || text.indexOf('/api/stream?u=') === -1) return text;
    var mi = mirrorIdx % MIRRORS.length;
    mirrorIdx++;
    var pick = MIRRORS[mi];
    try {
      return text.replace(/([?&])u=([A-Za-z0-9_\-]+)/g, function (whole, sep, b64) {
        var url = b64uDecode(b64);
        var m = /^(https?:\/\/)([^\/?#]+)([\s\S]*)$/.exec(url);
        if (!m) return whole;
        var host = m[2].split(':')[0];
        if (!BROKEN_HOST.test(host)) return whole;   /* 只换坏的那组 */
        return sep + 'u=' + b64uEncode(m[1] + pick + m[3]);
      });
    } catch (e) {
      return text;
    }
  }

  function fixPlayurlJson(text) {
    /* MP4 兜底通道：把 JSON 里的 media 地址同样换掉 */
    if (!text || text.indexOf('bilivideo') === -1) return text;
    try {
      var d = JSON.parse(text);
      if (!d || typeof d.media !== 'string') return text;
      var m = /^(https?:\/\/)([^\/?#]+)([\s\S]*)$/.exec(d.media);
      if (!m) return text;
      var host = m[2].split(':')[0];
      if (!BROKEN_HOST.test(host)) return text;
      d.media = m[1] + MIRRORS[mirrorIdx % MIRRORS.length] + m[3];
      return JSON.stringify(d);
    } catch (e) {
      return text;
    }
  }

  /* 调试入口（只读，不影响逻辑） */
  window.__prCdnFix = { fixMpd: fixMpd, mirrors: MIRRORS };

  /* ---------- XMLHttpRequest（dash.js 取 MPD 走 XHR） ---------- */
  (function () {
    if (typeof XMLHttpRequest === 'undefined') return;
    var proto = XMLHttpRequest.prototype;
    var dResp = Object.getOwnPropertyDescriptor(proto, 'response');
    var dText = Object.getOwnPropertyDescriptor(proto, 'responseText');
    var origOpen = proto.open;
    var origSend = proto.send;

    proto.open = function (method, url) {
      try {
        this.__prFixMpd = (typeof url === 'string' && url.indexOf('/api/dash?') !== -1);
        this.__prFixPlayurl = (typeof url === 'string' && url.indexOf('/api/playurl') !== -1);
      } catch (e) { /* 忽略 */ }
      return origOpen.apply(this, arguments);
    };

    function hook(xhr, isPlayurl) {
      var fix = isPlayurl ? fixPlayurlJson : fixMpd;
      if (dResp && dResp.get) {
        Object.defineProperty(xhr, 'response', {
          configurable: true,
          get: function () {
            var v = dResp.get.call(xhr);
            return (typeof v === 'string') ? fix(v) : v;
          }
        });
      }
      if (dText && dText.get) {
        Object.defineProperty(xhr, 'responseText', {
          configurable: true,
          get: function () {
            var v = dText.get.call(xhr);
            return (typeof v === 'string') ? fix(v) : v;
          }
        });
      }
    }

    proto.send = function () {
      try {
        if (this.__prFixMpd) hook(this, false);
        else if (this.__prFixPlayurl) hook(this, true);
      } catch (e) { /* 忽略 */ }
      return origSend.apply(this, arguments);
    };
  })();

  /* ---------- fetch（页面自己的预取，以及潜在的新版加载器） ---------- */
  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch;
    window.fetch = function (input, init) {
      var url = '';
      try {
        url = (typeof input === 'string') ? input : ((input && input.url) || '');
      } catch (e) { /* 忽略 */ }
      var p = origFetch.apply(this, arguments);
      if (!url || url.indexOf('/api/') === -1) return p;
      var isDash = url.indexOf('/api/dash?') !== -1;
      var isPlay = url.indexOf('/api/playurl') !== -1;
      if (!isDash && !isPlay) return p;
      return p.then(function (r) {
        return r.text().then(function (t) {
          var nt = isDash ? fixMpd(t) : fixPlayurlJson(t);
          if (nt === t) return r;
          return new Response(nt, {
            status: r.status,
            statusText: r.statusText,
            headers: r.headers
          });
        });
      }).catch(function () { return p; });
    };
  }

  /* =======================================================================
   * 直播（HTTP-FLV / WebSocket）自救
   * ===================================================================== */
  var LIVE_API = 'https://api.live.bilibili.com/xlive/web-room/v2/index/getRoomPlayInfo';
  var LIVE_API_OLD = 'https://api.live.bilibili.com/room/v1/Room/playUrl';
  /* 直播改写总开关：默认关闭（原因见 fixLiveUrl 里的注释）。
     它的候选解析仍保留，方便出问题时按需临时打开对照。 */
  var LIVE_REWRITE = false;
  var liveMem = { room: 0, at: 0 };
  var liveCache = {};          /* key -> {at, list} */
  var LIVE_CACHE_MS = 90000;

  /* 同步请求（只打本机 127.0.0.1，几乎瞬时；createPlayer 是同步函数，必须同步解析） */
  function syncText(url) {
    try {
      var x = new XMLHttpRequest();
      x.open('GET', url, false);
      x.send(null);
      if (!(x.status >= 200 && x.status < 300)) return null;
      return x.responseText || '';
    } catch (e) { return null; }
  }
  function syncJSON(url) {
    var t = syncText(url);
    if (!t) return null;
    try { return JSON.parse(t); } catch (e) { return null; }
  }

  /* 经本机代理访问 B 站接口（本机代理会带 Referer/UA/Cookie，且无跨域问题） */
  function biliJSON(apiUrl) {
    return syncJSON('/api/stream?u=' + b64uEncode(apiUrl));
  }

  /* 当前直播房间号：先问程序，再退回 stations.json 里唯一的那个 */
  function liveRoomId() {
    var now = Date.now();
    if (liveMem.room && now - liveMem.at < 600000) return liveMem.room;
    var r = 0;
    var j = syncJSON('/api/live/playinfo');
    try {
      r = j.room_id || j.roomId ||
          (j.data && (j.data.room_id || j.data.roomId)) ||
          (j.roomInfo && (j.roomInfo.room_id || j.roomInfo.roomId));
    } catch (e) { /* 忽略 */ }
    if (!r) {
      var s = syncJSON('/data/stations.json');
      var arr = (s && s.stations) || [];
      if (arr.length === 1 && arr[0] && arr[0].room) r = arr[0].room;
    }
    r = parseInt(r, 10) || 0;
    if (r) { liveMem.room = r; liveMem.at = now; }
    return r;
  }

  /* station(mid) -> room 映射，供 ws 地址里的 station= 使用 */
  function stationToRoom(mid) {
    var s = syncJSON('/data/stations.json');
    var arr = (s && s.stations) || [];
    for (var i = 0; i < arr.length; i++) {
      var it = arr[i];
      if (!it) continue;
      if (String(it.mid) === String(mid) || String(it.id) === String(mid)) return it.room || 0;
    }
    return 0;
  }

  /* 向 B 站要直播线路，返回 [{url, broken}] */
  function biliLiveCandidates(room, qn) {
    var out = [], seen = {};
    /* 新版接口里 base_url 自带结尾的 '?'，url_info.extra 是查询串，不能再加 '?' */
    function fullUrl(host, base, extra) {
      var u = host + (base || '');
      if (!extra) return u;
      var tail = base ? base.charAt(base.length - 1) : '?';
      if (tail === '?' || tail === '&') return u + extra;
      return u + (base && base.indexOf('?') !== -1 ? '&' : '?') + extra;
    }
    function add(u) {
      if (!u || typeof u !== 'string') return;
      var m = /^(https?:\/\/)([^\/?#]+)/.exec(u);
      if (!m) return;
      if (seen[u]) return;
      seen[u] = 1;
      out.push({ url: u, broken: BROKEN_HOST.test(m[2].split(':')[0]) });
    }
    /* 新版接口：能拿到原画等多档（老接口匿名只给 250） */
    var j = biliJSON(LIVE_API + '?room_id=' + room + '&protocol=0,1&format=0,1,2&codec=0,1' +
                     '&qn=' + (qn || 250) + '&platform=web&ptype=8');
    try {
      var st = j.data.playurl_info.playurl.stream || [];
      st.forEach(function (s) {
        if (s.protocol_name !== 'http_stream') return;
        (s.format || []).forEach(function (f) {
          if (f.format_name !== 'flv') return;
          (f.codec || []).forEach(function (c) {
            (c.url_info || []).forEach(function (ui) {
              add(fullUrl(ui.host, c.base_url, ui.extra));
            });
          });
        });
      });
    } catch (e) { /* 忽略 */ }
    /* 旧接口兜底 */
    if (!out.length) {
      var o = biliJSON(LIVE_API_OLD + '?cid=' + room + '&quality=4&platform=web');
      try { (o.data.durl || []).forEach(function (d) { add(d.url); }); } catch (e) { /* 忽略 */ }
    }
    return out;
  }

  function resolveLive(room, qn) {
    var key = room + ':' + qn;
    var c = liveCache[key];
    if (c && Date.now() - c.at < LIVE_CACHE_MS) return c.list;
    var list = biliLiveCandidates(room, qn);
    /* 该清晰度拿不到（未登录/主播没开）时退回 250，别让直播直接失败 */
    if ((!list || !list.length) && qn !== 250) list = biliLiveCandidates(room, 250);
    if (list && list.length) liveCache[key] = { at: Date.now(), list: list };
    return list || [];
  }

  /* 把直播地址（本地代理地址或 ws 地址）换成「真实可用 FLV 经 /api/stream 转发」 */
  function fixLiveUrl(url) {
    if (typeof url !== 'string') return url;
    /* ⚠️ 2026-12-09 停用直播改写（v1.9.54）。
       本函数原本想把 /api/live/stream 换成正向节点，但实现里直接返回了 B 站 CDN 的
       明文直链（`fixed = pick.url`），于是浏览器自己去连 CDN —— B 站校验 Referer/
       登录态，**必然 403**（实测 mpegts 报 NetworkError / HttpStatusCodeInvalid code:403）。
       表现：直播间一直黑屏、监控室部分格子「连接中断」，而接口与本地取流全部 200。
       本机 /api/live/stream 已经有 FLV 签名校验 + HLS 兜底 + 失败短缓存，
       直连 CDN 不再有任何收益，所以这里一律放行原地址。
       回放（MPD / MP4 的镜像节点改写）不受影响，仍按下面的逻辑工作。 */
    if (!LIVE_REWRITE) return url;
    var room = 0, qn = 250, isWs = false, qs = '';
    if (url.indexOf('/api/live/stream?') === 0) {
      qs = url.slice('/api/live/stream?'.length);
    } else if (/^wss?:\/\/[^\/]+\/api\/live\/ws\?/.test(url)) {
      isWs = true;
      qs = url.split('?')[1] || '';
    } else {
      return url;
    }
    var mq = /(?:^|&)qn=(\d+)/.exec(qs);
    if (mq) qn = parseInt(mq[1], 10) || 250;
    var mr = /(?:^|&)room=(\d+)/.exec(qs);
    if (mr) room = parseInt(mr[1], 10) || 0;
    if (!room) {
      var ms = /(?:^|&)station=([^&]+)/.exec(qs);
      if (ms) room = stationToRoom(decodeURIComponent(ms[1]));
    }
    if (!room) room = liveRoomId();
    if (!room) return url;

    var cands = resolveLive(room, qn);
    if (!cands.length) return url;
    var pick = cands[0];
    for (var i = 0; i < cands.length; i++) {
      if (!cands[i].broken) { pick = cands[i]; break; }
    }
    var fixed = pick.url;
    try {
      window.__prLiveFix.last = {
        from: url, to: pick.url, via: fixed, room: room, qn: qn,
        ws: isWs, candidates: cands.length, at: Date.now()
      };
    } catch (e) { /* 忽略 */ }
    return fixed;
  }

  window.__prLiveFix = { fixLiveUrl: fixLiveUrl, resolve: resolveLive, last: null };

  /* mpegts.js 在本文件之后加载（index.html 顺序），所以用属性访问器 + 轮询兜底：
     它给 window.mpegts 赋值的那一刻就把 createPlayer 挂上，赶在 app.js 用它之前。 */
  function installLiveHook() {
    var M = window.mpegts;
    if (!M || typeof M.createPlayer !== 'function') return false;
    if (M.__prLiveHooked) return true;
    var origCreate = M.createPlayer;
    M.createPlayer = function (dataSource, config) {
      try {
        if (dataSource && typeof dataSource === 'object' && typeof dataSource.url === 'string') {
          var nu = fixLiveUrl(dataSource.url);
          if (nu !== dataSource.url) {
            var copy = {};
            for (var k in dataSource) {
              if (Object.prototype.hasOwnProperty.call(dataSource, k)) copy[k] = dataSource[k];
            }
            copy.url = nu;
            dataSource = copy;
          }
        }
      } catch (e) { /* 失败就用原地址 */ }
      return origCreate.call(M, dataSource, config);
    };
    M.__prLiveHooked = true;
    return true;
  }

  if (!installLiveHook()) {
    /* mpegts.js 后加载：在它给 window.mpegts 赋值的那一刻同步挂 hook */
    (function () {
      var current = undefined;
      try {
        if (typeof window.mpegts !== 'undefined') current = window.mpegts;
        Object.defineProperty(window, 'mpegts', {
          configurable: true,
          enumerable: true,
          get: function () { return current; },
          set: function (v) {
            current = v;
            try { installLiveHook(); } catch (e) { /* 忽略 */ }
          }
        });
      } catch (e) { /* 不支持就用轮询兜底 */ }
    })();
    /* 兜底轮询（属性访问器失灵时） */
    var tries = 0;
    var timer = setInterval(function () {
      if (installLiveHook() || ++tries > 400) clearInterval(timer);
    }, 25);
  }
})();
