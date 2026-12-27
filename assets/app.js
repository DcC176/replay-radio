/* 噼里啪啦
 * 频道位置 = ((now - epoch) + drift) mod cycleLength
 * 频道排片是「种子 + 时间」的纯函数，任何时刻打开都会落到同一个位置。
 */
(function () {
  'use strict';

  /* ---------- 前端错误采集（只留在内存里，随反馈一起提交） ----------
     只收「消息 + 文件基名 + 行号」，不收完整 URL、不带请求体。
     反馈提交时最多带最近 5 条。 */
  window.__ERR = window.__ERR || [];
  function __pushErr(txt) {
    try {
      window.__ERR.push(String(txt).slice(0, 300));
      while (window.__ERR.length > 20) window.__ERR.shift();
    } catch (e) { /* 忽略 */ }
  }
  window.addEventListener('error', function (e) {
    var f = String((e && e.filename) || '').split('/').pop();
    __pushErr((e && e.message ? e.message : 'script error') + (f ? ' @' + f + ':' + (e.lineno || 0) : ''));
  });
  window.addEventListener('unhandledrejection', function (e) {
    var r = e && e.reason;
    __pushErr('未处理的 Promise：' + ((r && (r.message || r)) || 'unknown'));
  });

  var CFG = {
    epoch: Date.parse('2026-09-25T00:00:00+08:00') / 1000,
    seed: 20260925,
    pageSize: 20,
    tickMs: 1000
  };

  var CAT_ORDER = ['唱歌', '杂谈', '游戏', '联动', '电台', '特别回', '其他'];
  // 歌曲类场次：画面没读到文字时，按段长估算「约 N 首」才有意义；
  // 游戏/杂谈/联动 没有歌，只能按「第 N 段」定位。
  var MUSIC_CATS = { '唱歌': 1, '电台': 1 };
  /* ---------- 多主播：当前正在看谁 ----------
     所有「按主播区分」的接口都靠 stq() 自动带上 station 参数，切换器改一次 ST，
     清单 / 分段 / 直播 / 弹幕就整体跟着切。这里包装 window.fetch 一次覆盖全部调用，
     比逐个去改 URL 更不容易漏（漏一个就会出现「界面上是 A、数据是 B」的串台）。
     ST 为空 = 不带参数 = 走主站，正好是「主网站保持原样」的默认行为。 */
  /* ---------- 在看谁：可以是多位 ----------
     顶栏那排色灯点亮谁就读谁的内容；点亮多位 = 把他们的回放合并成一条时间轴
     （媒体接口只认 bvid/cid，与板块无关，所以合并只发生在「清单 + 分段」两处）。
     存 xl_stations（JSON 数组）；旧版的单选 xl_station 读一次做迁移。
     ST 仍是「主位」= 数组第一个 —— 直播间、弹幕、状态浮标、发弹幕这些
     有明确指向的功能都按主位工作，避免「看着 A 却把弹幕发给了 B」。 */
  var ST_KEY = 'xl_station';
  var ST_SET_KEY = 'xl_stations';
  var MAIN_KEY = 'xl_main_id';
  var ST_SET = (function () {
    try {
      var raw = localStorage.getItem(ST_SET_KEY);
      if (raw) {
        var arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          return arr.filter(function (x) { return typeof x === 'string' && x; });
        }
      }
      var one = localStorage.getItem(ST_KEY);      // 旧版单选 → 数组
      if (one) return [one];
    } catch (e) { /* 隐私模式 */ }
    return [];
  })();
  var ST = ST_SET.length ? ST_SET[0] : '';
  /* 主站 id：启动早期（板块列表还没拉回来）就要判断「是不是只有主站」，
     所以缓存一份。拿不到时保守当成「不是纯主站」—— 最坏也只是多走一次接口。 */
  var MAIN_ID = (function () {
    try { return localStorage.getItem(MAIN_KEY) || ''; } catch (e) { return ''; }
  })();

  function findStation(id) {
    var hit = null;
    (STATIONS || []).forEach(function (s) { if (s.id === id) hit = s; });
    return hit;
  }

  // 是否在混合播放（多位）。列表里的来源色点只在混合时出现 —— 单选时界面保持原样。
  function isMixed() { return ST_SET.length > 1; }

  /* 是否「只有主站」——决定能不能用页面内置的离线快照秒开。
     多选时那份快照（只有主站内容）绝不能用，否则会把别人的内容替换掉。 */
  function isMainOnly() {
    if (!ST_SET.length) return true;
    if (ST_SET.length > 1) return false;
    return MAIN_ID ? ST_SET[0] === MAIN_ID : false;
  }

  function saveStations() {
    try {
      if (ST_SET.length) localStorage.setItem(ST_SET_KEY, JSON.stringify(ST_SET));
      else localStorage.removeItem(ST_SET_KEY);
      if (ST_SET.length === 1) localStorage.setItem(ST_KEY, ST_SET[0]);
      else localStorage.removeItem(ST_KEY);
    } catch (e) { /* 隐私模式 */ }
  }
  /* 哪些请求要带上 ?station= —— 也就是服务端**按板块**取数据的那些接口。
     判断依据是服务端实现里用没用 cur_station()，不是「看起来像不像」。
     ⚠ 新增按板块的接口时必须往这里加：漏了的后果不是报错，而是**静默地返回主站的数据**
     （微博就漏过一次 —— 切到别的板块，微博页还是上一位的内容，界面看起来完全正常）。
     当前对应关系：
       programs(清单) / segments/*(分段) / live/*(直播) / status-board(主播状态)
       / weibo*(微博) / dynamic(动态) / series(回放来源) —— 后几个是补上的。
     不带 station 的：/api/status(B站登录态)、/api/stations(主播注册表)、
       /api/img(图片代理)、/api/protocol、/api/ping —— 都是全局的。
       /api/dd/*(DD 看播档案) 也是全局的：它读的是**登录者自己**的 vtb.cat 记录。
       **唯一例外是 dd/fans**：粉丝趋势要的是「当前主播」的粉丝数（v1.9.14 修正），
       所以它单独在下面的名单里。 */
  var STATION_RE = new RegExp('^/api/(' + [
    'programs',
    'segments/',
    'playurl', 'dashinfo', 'dash', 'stream',
    'live/',
    'status-board',
    'weibo',
    'dynamic',
    'series',
    /* ⚠️ 只加 `dd/fans` 一条，**不要**写成 `dd/`：DD 的其余卡片（常去主播榜、互动流、
       直播日历、词云）读的都是**登录者自己**的 vtb.cat 记录，加了 station 就会
       变成「主播的档案」—— 那是错的。粉丝趋势相反，它必须是当前主播的粉丝数。 */
    'dd/fans'
  ].join('|') + ')');
  /* ---------- 主题色：随「板块」（当前在看的主播）切换 ----------
     每位主播在 data/stations.json 里有一个 accent。切换时把它写进 --red / --red-soft，
     CSS 里注册过 @property，所以颜色是渐变过去的；再叠一层扫过动画。
     accent 同时缓存到 localStorage —— 下次打开时首屏就能用对颜色，
     否则会先闪一下默认红再变成目标色。 */
  var ACCENT_KEY = 'xl_accent';

  function themeHex(accent) {
    var a = String(accent || '').trim();
    if (/^#[0-9a-f]{6}$/i.test(a)) return a;
    if (/^#[0-9a-f]{3}$/i.test(a)) return '#' + a[1] + a[1] + a[2] + a[2] + a[3] + a[3];
    return '';
  }

  /* 底色/卡片底色 = 把主题色混进一点点到基础暗色里（线性插值，与 CSS 的
     color-mix(in srgb, ...) 算法一致）。比例要和 style.css 的 :root 对上：
     两边不一致的话，首屏（CSS 生效）到 JS 落地那一下会看见跳色。
     注意不能只靠 CSS 的 color-mix 跟随 --red —— 那样属性自身的指定值没变，
     transition 不一定会触发；这里显式给新值，过渡才稳。 */
  var THEME_TINTS = [
    ['--bg', '#08080a', 0.14],
    ['--panel', '#101013', 0.10],
    ['--panel-2', '#16161a', 0.09]
  ];

  function mixHex(base, accent, t) {
    var b = themeHex(base), a = themeHex(accent);
    if (!b || !a) return '';
    var out = '#';
    for (var i = 1; i <= 5; i += 2) {
      var x = parseInt(b.substr(i, 2), 16);
      var y = parseInt(a.substr(i, 2), 16);
      var v = Math.round(x + (y - x) * t);
      out += (v < 16 ? '0' : '') + v.toString(16);
    }
    return out;
  }

  /* 点亮多个板块时，把它们的主题色混成一个（红 + 黄 → 橙）。

     两步：先按 srgb 线性插值做等权平均（逐级进行，第 i 个色权重 1/(i+1)），
     再把饱和度/亮度**抬进主题色该有的区间**。

     第二步是必须的：几个颜色一平均就容易发灰发暗 —— 实测四个板块平均出来是
     rgb(198,162,133) 那种土褐色，铺到版面上整片发闷。用户要的是「鲜艳的融合色」，
     所以最后统一提上去。单个板块时原色照用，不做任何加工。 */
  function mixAccents(ids) {
    var hexes = [];
    (ids || []).forEach(function (id) {
      var s = findStation(id);
      var h = s ? themeHex(s.accent) : '';
      if (h) hexes.push(h);
    });
    if (!hexes.length) return '';
    var acc = hexes[0];
    for (var i = 1; i < hexes.length; i++) {
      acc = mixHex(acc, hexes[i], 1 / (i + 1)) || acc;   // mixHex 的 t 是「新色的占比」
    }
    if (hexes.length < 2) return acc;
    var hsl = rgbToHsl(parseInt(acc.substr(1, 2), 16),
                       parseInt(acc.substr(3, 2), 16),
                       parseInt(acc.substr(5, 2), 16));
    return hslToHex(hsl[0],
                    Math.min(0.92, Math.max(0.58, hsl[1])),   // 饱和度不够就补到够鲜艳
                    Math.min(0.70, Math.max(0.58, hsl[2])));  // 亮度落在「深底上够亮」的区间
  }

  /* 底色/卡片底色是否跟着主题走。
     单板块沿用老规矩：主站不上色（它那套黑红配色是特意保留的），副站按自己的色调。
     但**点亮两个及以上**时一律上色 —— 不然「混出来的颜色」在画面上根本看不见。 */
  function stationTint(ids) {
    var list = ids || [];
    if (!list.length) return false;
    if (list.length > 1) return true;
    var s = findStation(list[0]);
    return !(s && s.main);
  }

  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    var l = (mx + mn) / 2, h = 0, s = 0;
    if (mx !== mn) {
      var d = mx - mn;
      s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
      if (mx === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (mx === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    return [h, s, l];
  }

  function hslToHex(h, s, l) {
    function f(p, q, t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    var r, g, b;
    if (s === 0) { r = g = b = l; }
    else {
      var q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      var p = 2 * l - q;
      r = f(p, q, h + 1 / 3); g = f(p, q, h); b = f(p, q, h - 1 / 3);
    }
    return '#' + [r, g, b].map(function (x) {
      var v = Math.round(x * 255);
      return (v < 16 ? '0' : '') + v.toString(16);
    }).join('');
  }

  /* ---------------- 头像取色：按色块占比给候选 ----------------

     目标是把头像里**真实存在**的几个颜色按面积占比列出来让用户挑。

     老做法是按色相分 24 个桶、桶内取平均，最后把饱和度硬拉到 0.55 以上。
     两个毛病：
       ① 一张银白发头像 92% 的像素是低饱和的，全被 `s < 0.22` 滤掉 ——
          只剩两个候选，占比数字也失真（分母只剩 342 个像素）；
       ② 强行提饱和度会把头像上柔和的灰紫算成艳紫，跟眼睛看到的不是同一个色。

     现在的做法：
       ① 缩到 64×64 读像素；
       ② 在 OKLab 里算 —— 感知均匀空间，欧氏距离≈人眼觉得的差异，
          平均出来的色也不会发灰（sRGB 里平均会）；
       ③ 只滤掉「近黑」（描边/阴影）与「纯白」（背景），低饱和的银白保留；
       ④ 聚类时给色度加权、给亮度降权：不然银白发的七八种明暗层次会把
          簇位全占满（实测 10 个簇里 7 个是同一个淡紫灰的不同明度）；
       ⑤ 低彩度的簇合并成一格「中性色」—— 对用户来说都是灰白，
          各占一个候选位只会把彩色的挤掉；
       ⑥ 饱和度原样保留，只把亮度收进 [0.45, 0.84]：太暗铺到深色底上看不见，
          太亮会跟白色前景糊在一起。

     ⚠️ 报出来的 ratio 分母是「非透明、且非纯黑白的像素」，不是整张图 ——
     一张白底头像里最大的色块永远是白，拿它当分母没有意义。 */
  var PALETTE_MAX = 8;                  // 最多给几个候选
  var PALETTE_MIN = 0.008;              // 占比低于 0.8% 的不值得单独列
  var PALETTE_K = 18;                   // 簇数上限（实际数量由 SEED_MIN 控制）
  var MERGE_AT = 0.03;                  // 加权距离近于此的两个簇算同一个色
  var SEED_MIN = 0.08;                  // 两个簇心至少隔这么远才算「不同的颜色」
  var NEUTRAL_AT = 0.035;               // 彩度低于此算「中性灰白」，合并成一格
  var COLOR_AT = 0.04;                  // 默认选中至少要这么鲜艳（保住「上色」这件事）
  var DIST_WL = 0.45, DIST_WAB = 1.9;   // 聚类距离里亮度 / 色度的权重

  /* sRGB → OKLab，系数取自 Björn Ottosson 的原始定义。 */
  function srgbToLinear(c) {
    c /= 255;
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function rgbToOklab(r, g, b) {
    var R = srgbToLinear(r), G = srgbToLinear(g), B = srgbToLinear(b);
    var l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
    var m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
    var s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
  }

  function oklabToRgb(L, a, b) {
    var l = L + 0.3963377774 * a + 0.2158037573 * b;
    var m = L - 0.1055613458 * a - 0.0638541728 * b;
    var s = L - 0.0894841775 * a - 1.2914855480 * b;
    l = l * l * l; m = m * m * m; s = s * s * s;
    var R = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    var G = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    var B = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;
    function enc(x) {
      x = x <= 0.0031308 ? 12.92 * x
                         : 1.055 * Math.pow(Math.max(x, 0), 1 / 2.4) - 0.055;
      return Math.max(0, Math.min(255, Math.round(x * 255)));
    }
    return [enc(R), enc(G), enc(B)];
  }

  function rgbHex(rgb) {
    return '#' + rgb.map(function (x) {
      return (x < 16 ? '0' : '') + x.toString(16);
    }).join('');
  }

  /* 唯一的「加工」：把亮度收进可用区间，色相与饱和度原样带走。
     老版本在这里把 S 也拉到 0.55 以上，是「颜色不准」的主要来源。 */
  function themeizeLab(lab) {
    var L = Math.min(0.84, Math.max(0.45, lab[0]));
    if (lab[0] <= 0) return rgbHex(oklabToRgb(lab[0], lab[1], lab[2]));
    var k = L / lab[0];
    return rgbHex(oklabToRgb(L, lab[1] * k, lab[2] * k));
  }

  function paletteOf(img) {
    /* 采样分辨率。64 太粗：眼睛、眼镜那种只占十几个像素的色块会被重采样
       混成周围的灰（实测蓝紫直接消失），96 才稳。放大到 128 收益已不明显，
       耗时却翻倍。 */
    var n = 96;
    var cv = document.createElement('canvas');
    cv.width = cv.height = n;
    var cx = cv.getContext('2d');
    /* 默认的 'low' 就是最近邻式的粗暴下采样，会把小面积色块直接抹掉；
       'high' 才接近 PIL 的 LANCZOS —— 离线原型与页面结果对不上的根因就在这。 */
    cx.imageSmoothingEnabled = true;
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(img, 0, 0, n, n);
    var d;
    try { d = cx.getImageData(0, 0, n, n).data; } catch (e) { return []; }

    /* ① 量化到 16×16×16 的 RGB 格：相邻像素颜色几乎一样，先去重能省下大把
       距离计算。每格代表色取**格内均值**而不是格中心 —— 后者连纯色都有
       ±8 的固定偏差。 */
    var cells = {}, i, j, k;
    for (i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 128) continue;                       // 透明像素不算数
      k = ((d[i] >> 4) << 8) | ((d[i + 1] >> 4) << 4) | (d[i + 2] >> 4);
      var cell = cells[k] || (cells[k] = [0, 0, 0, 0]);   // n, Σr, Σg, Σb
      cell[0]++;
      cell[1] += d[i]; cell[2] += d[i + 1]; cell[3] += d[i + 2];
    }

    var pts = [], passed = 0;
    for (k in cells) {
      var c0 = cells[k], cnt = c0[0];
      var lab0 = rgbToOklab(c0[1] / cnt, c0[2] / cnt, c0[3] / cnt);
      var ch0 = Math.sqrt(lab0[1] * lab0[1] + lab0[2] * lab0[2]);
      if (lab0[0] < 0.08) continue;                  // 近黑：描边 / 阴影
      if (lab0[0] > 0.96 && ch0 < 0.02) continue;    // 纯白：背景
      pts.push({ lab: lab0, n: cnt });
      passed += cnt;
    }
    if (!pts.length) return [];

    /* ② 加权距离：给色度加权、给亮度降权，避免「白→灰」的明暗层次把簇占满。 */
    function d2(A, B) {
      var dl = (A[0] - B[0]) * DIST_WL;
      var da = (A[1] - B[1]) * DIST_WAB;
      var db = (A[2] - B[2]) * DIST_WAB;
      return dl * dl + da * da + db * db;
    }
    function nearest(lab, list) {
      var bi = 0, bd = Infinity;
      for (var t = 0; t < list.length; t++) {
        var dd = d2(lab, list[t]);
        if (dd < bd) { bd = dd; bi = t; }
      }
      return bi;
    }

    /* ③ 初始化：贪心非极大抑制 —— 按面积从大到小过一遍，只留下「离已有中心
       足够远」的格子当簇心。面积优先保证主色一定入选；距离门槛保证银白发的
       十来种明度不会各占一个簇位（用最远点优先恰恰会那么干，实测 10 个簇里
       7 个是同一个淡紫灰的不同明度）。全程不掷骰子：同一张头像每次算出来的
       候选必须一模一样，否则用户来回点两次颜色就变了。 */
    var sorted = pts.slice().sort(function (a, b) { return b.n - a.n; });
    var centers = [];
    for (i = 0; i < sorted.length && centers.length < PALETTE_K; i++) {
      var far = true;
      for (j = 0; j < centers.length; j++) {
        if (Math.sqrt(d2(sorted[i].lab, centers[j])) < SEED_MIN) { far = false; break; }
      }
      if (far) centers.push(sorted[i].lab.slice());
    }
    if (!centers.length) return [];

    /* ④ Lloyd 迭代 */
    var assign = new Array(pts.length), iter, acc;
    for (iter = 0; iter < 8; iter++) {
      acc = [];
      for (j = 0; j < centers.length; j++) acc.push([0, 0, 0, 0]);
      for (i = 0; i < pts.length; i++) {
        var bi = nearest(pts[i].lab, centers);
        assign[i] = bi;
        var w = pts[i].n;
        acc[bi][0] += pts[i].lab[0] * w;
        acc[bi][1] += pts[i].lab[1] * w;
        acc[bi][2] += pts[i].lab[2] * w;
        acc[bi][3] += w;
      }
      for (j = 0; j < centers.length; j++) {
        if (acc[j][3]) {
          centers[j] = [acc[j][0] / acc[j][3],
                        acc[j][1] / acc[j][3],
                        acc[j][2] / acc[j][3]];
        }
      }
    }

    /* ⑤ 汇总每个簇 */
    var weight = [];
    for (j = 0; j < centers.length; j++) weight.push(0);
    for (i = 0; i < pts.length; i++) weight[assign[i]] += pts[i].n;
    var clusters = [];
    for (j = 0; j < centers.length; j++) {
      if (!weight[j]) continue;
      var lb = centers[j];
      clusters.push({ lab: lb, w: weight[j],
                      chroma: Math.sqrt(lb[1] * lb[1] + lb[2] * lb[2]) });
    }

    /* ⑤b 贴得太近的簇合并。K 比实际颜色数多时必然发生：一张单色图里
       farthest-first 找不到足够远的点，Lloyd 迭代后就把一个颜色劈成两半
       （实测纯绿图劈成 #20b060 97.9% + #20b05f 2.1%）。 */
    clusters.sort(function (a, b) { return b.w - a.w; });
    var uniq = [];
    clusters.forEach(function (c) {
      for (var t = 0; t < uniq.length; t++) {
        if (Math.sqrt(d2(c.lab, uniq[t].lab)) < MERGE_AT) { uniq[t].w += c.w; return; }
      }
      uniq.push(c);
    });
    clusters = uniq;

    /* 只读调试出口（与 window.__STATE 同理）：算法出问题时能直接看中间状态，
       不用靠猜。测试脚本也读它。 */
    if (window.__PALETTE) {
      window.__PALETTE.last = {
        passed: passed, cells: pts.length, seeds: centers.length,
        clusters: clusters.map(function (c) {
          return { L: c.lab[0], chroma: c.chroma, ratio: c.w / passed };
        })
      };
    }

    /* ⑥ 低彩度的簇合并成一格中性色（用户眼里它们都是「灰白」） */
    var neutrals = [], colors = [];
    clusters.forEach(function (c) {
      (c.chroma < NEUTRAL_AT ? neutrals : colors).push(c);
    });
    if (neutrals.length > 1) {
      var wsum = 0, a3 = [0, 0, 0];
      neutrals.forEach(function (c) {
        wsum += c.w;
        a3[0] += c.lab[0] * c.w; a3[1] += c.lab[1] * c.w; a3[2] += c.lab[2] * c.w;
      });
      var ml = [a3[0] / wsum, a3[1] / wsum, a3[2] / wsum];
      colors.push({ lab: ml, w: wsum,
                    chroma: Math.sqrt(ml[1] * ml[1] + ml[2] * ml[2]) });
    } else if (neutrals.length) {
      colors.push(neutrals[0]);
    }

    colors.sort(function (a, b) { return b.w - a.w; });
    var out = [];
    for (i = 0; i < colors.length && out.length < PALETTE_MAX; i++) {
      var ratio = colors[i].w / passed;
      if (out.length && ratio < PALETTE_MIN) break;    // 已按占比降序，后面只会更小
      out.push({ hex: themeizeLab(colors[i].lab),
                 ratio: ratio, chroma: colors[i].chroma });
    }
    return out;
  }

  function paletteFromImage(url) {
    return new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        var out = [];
        try { out = paletteOf(img); } catch (e) { out = []; }
        resolve(out);
      };
      img.onerror = function () { resolve([]); };
      img.src = url;              // 走 /api/img：直连 hdslb 跨域，canvas 读不出像素
    });
  }

  /* 单色取色（后台补色、静默取色都只要一个色）。

     取「第一个够鲜艳的」而不是占比最大的：占比最大的往往是一大块中性灰白
     （银白发、浅色衣服），拿它当主题色等于没上色。一个鲜艳的都没有，才退回
     占比最大的那个。这条规则与 UI 上默认高亮的那一格完全一致。 */
  function pickAccent(list) {
    for (var i = 0; i < list.length; i++) {
      if ((list[i].chroma || 0) >= COLOR_AT) return list[i].hex;
    }
    return list.length ? list[0].hex : '';
  }

  function accentFromImage(url) {
    return paletteFromImage(url).then(pickAccent);
  }

  /* 调试出口（只读）：自动化测试可以直接拿构造好的图验证「色块占比」的
     排序与过滤规则 —— 靠真实头像断言不了具体色值。与 window.__STATE 同理。 */
  window.__PALETTE = { of: paletteOf, fromImage: paletteFromImage, pick: pickAccent };

  /* 候选色块的按钮组。ratio 是色块在头像「有颜色的像素」里的占比。
     点选的行为由调用方的事件委托处理（data-color 带的就是色值）。 */
  function paletteHTML(list, cur) {
    var now = (themeHex(cur) || '').toLowerCase();
    return (list || []).map(function (c) {
      /* 占比按量级用不同精度：主色看整数就够（88%），小色块得给一位小数
         （0.9%）—— 全取整的话一排候选会全写成「1%」，看不出大小差别。 */
      var pct = c.ratio >= 0.1
        ? Math.round(c.ratio * 100) + '%'
        : (c.ratio * 100).toFixed(1) + '%';
      var on = now && now === c.hex.toLowerCase();
      return '<button type="button" class="st-swatch' + (on ? ' on' : '') + '"'
        + ' data-color="' + esc(c.hex) + '"'
        + ' style="--sw:' + esc(c.hex) + '"'
        + ' title="头像里约占 ' + (c.ratio * 100).toFixed(1) + '%">'
        + '<i></i><span>' + pct + '</span></button>';
    }).join('');
  }

  function themeSweep(hex, x, y) {
    if (!hex) return;
    var vw = window.innerWidth, vh = window.innerHeight;
    x = (typeof x === 'number' && isFinite(x)) ? x : vw / 2;
    y = (typeof y === 'number' && isFinite(y)) ? y : 0;
    // 半径要能盖住离它最远的那个角
    var r = Math.ceil(Math.hypot(Math.max(x, vw - x), Math.max(y, vh - y))) + 40;
    var d = document.createElement('div');
    d.className = 'theme-sweep';
    d.style.setProperty('--sweep', hex);
    d.style.setProperty('--sx', x + 'px');
    d.style.setProperty('--sy', y + 'px');
    d.style.setProperty('--sweep-r', r + 'px');
    d.innerHTML = '<i></i>';
    document.body.appendChild(d);
    requestAnimationFrame(function () { d.classList.add('on'); });
    setTimeout(function () {
      if (d.parentNode) d.parentNode.removeChild(d);
    }, 1000);
  }

  /* ---------------------------------------------------------- 深浅主题
     默认深色（黑红）。切到浅色要改两件事：
       ① html 上挂 data-theme —— CSS 那一层变量整体反转（底/卡片/文字/边框）；
       ② 主播自己的主题色再压深一档 —— 白底上浅黄、浅绿做小字会发飘。
     只做 ① 的话，浅色页面上的强调色会轻得看不清。 */
  var THEME_KEY = 'xl_theme';

  function isLightTheme() {
    return document.documentElement.getAttribute('data-theme') === 'light';
  }

  /* 副站上色的混色基：深色以深底为基，浅色必须以浅底为基 ——
     否则浅色模式下一切到副站，整页底色会被混成一块深色，浅色当场破功。 */
  var THEME_TINTS_LIGHT = [
    ['--bg', '#f6f6f8', 0.10],
    ['--panel', '#ffffff', 0.07],
    ['--panel-2', '#eff0f3', 0.06]
  ];

  /* 把主播色往黑里压。压多少按它本身有多亮算（亮的多压、暗的不动），
     目标是相对亮度落到 0.35 附近 —— 再深就发闷，再浅在白底上发飘。 */
  function darkenForLight(hex) {
    var h = themeHex(hex);
    if (!h) return hex;
    var r = parseInt(h.substr(1, 2), 16),
        g = parseInt(h.substr(3, 2), 16),
        b = parseInt(h.substr(5, 2), 16);
    var lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (lum <= 0.35) return h;                 // 本来就够深，别压成一团黑
    return mixHex(h, '#000000', Math.min(0.55, (lum - 0.35) / lum)) || h;
  }

  function setTheme(light) {
    var root = document.documentElement;
    if (light) root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
    try {
      if (light) localStorage.setItem(THEME_KEY, 'light');
      else localStorage.removeItem(THEME_KEY);
    } catch (e) { /* 隐私模式 */ }
    /* 主题一换，--red 与底色 tint 都得按新模式重算：主播色要重新压深，
       副站的底色 tint 要从「混深底」换成「混浅底」。不重算就会留下半深半浅的页面。 */
    applyTheme(localStorage.getItem(ACCENT_KEY) || '');
    syncThemeUI();
  }

  /* ---------------------------------------------------------- 主题切换：从触点裁切展开

     用户给的规范是：**按钮位置就是扩散圆心 / 两套主题保持相同布局 / 裁切改变可见区域，文字不缩放**。
     这三条只有「对新旧两版**页面快照**做 clip-path」才同时满足 —— 也就是 View Transitions：
     旧快照原地不动，新快照从触点按不规则形状放大，露出多少看到多少，**文字不缩放、不拉伸**。

     ⚠️ 别再用「盖一层纯色」那种做法（v1.0.39 就是那么做的）：颜色漫过去时下面的文字还是旧的，
     看起来像色块扫过，而不是新主题铺开 —— 用户直接指认「效果完全错误」。
     ⚠️ 无 startViewTransition（< Chrome 111）时**直接切**，不做任何假动画。 */
  var WIPE_MS = 620;

  /* 「不规则弧形 + 边缘羽化」的几何参数。

     ⚠️ 为什么不再用 clip-path：clip-path 是**硬边** —— 边缘一刀切，做不到「模糊处理」。
     要让边缘柔和，只能用 **alpha 遮罩（mask）**：每个 radial-gradient 从实心渐变到透明，
     那条渐变带本身就是羽化，等于视觉上的高斯模糊边缘。

     ⚠️ 为什么是三个偏心椭圆取并集：单个 radial-gradient 只能画出**规则椭圆**，
     而用户要「不规则弧形、不要多边形」。三个长短轴不同、圆心各偏 3%~7% 的椭圆叠起来
     （mask-composite: add），轮廓就没有对称感了，但仍全是弧线。
     圆心偏移按**比例**算，所以放大到全屏时形状不变、只是尺度变化，过渡不会「扭」。 */
  var MASK_SPEC = [
    /* [中心x比例, 中心y比例, 横轴, 纵轴, 实心到, 全透明于] */
    [0.50, 0.50, 0.52, 0.44, 0.52, 0.82],
    [0.43, 0.57, 0.40, 0.58, 0.48, 0.80],
    [0.57, 0.43, 0.58, 0.36, 0.50, 0.84]
  ];

  function maskSizes(sz) {
    return MASK_SPEC.map(function () { return sz + 'px ' + sz + 'px'; }).join(', ');
  }

  /* 每个椭圆的圆心要落在「触点 + 比例偏移」上 → 位置随尺寸一起变，所以两端都要算 */
  function maskPositions(x, y, sz) {
    return MASK_SPEC.map(function (m) {
      var cx = x + (m[0] - 0.5) * sz, cy = y + (m[1] - 0.5) * sz;
      return (cx - m[2] * sz) + 'px ' + (cy - m[3] * sz) + 'px';
    }).join(', ');
  }

  function setThemeAnimated(light, ev) {
    if (isLightTheme() === !!light) return;
    if (typeof document.startViewTransition !== 'function') {
      setTheme(light);                    // 老浏览器：直接切，别放半截动画
      return;
    }
    var x = (ev && ev.clientX) || window.innerWidth * 0.86;
    var y = (ev && ev.clientY) || window.innerHeight * 0.12;
    var W = window.innerWidth, H = window.innerHeight;
    var far = Math.hypot(Math.max(x, W - x), Math.max(y, H - y)) * 1.25;

    var vt = document.startViewTransition(function () { setTheme(light); });
    vt.ready.then(function () {
      /* 只动「新页面」这一层：三个椭圆一起从极小放大到盖满全屏。
         尺寸与位置必须**同时**给两端 —— 圆心是按比例随尺寸走的，只给尺寸会漂。 */
      /* s1 要够大：椭圆只占遮罩图的 ~96%，而遮罩图是 s1×s1，
         所以半径约 0.48×s1，要 ≥ far 才不会在结尾露边。乘 2.6 留余量。 */
      var s0 = 34, s1 = Math.round(far * 2.6);
      document.documentElement.animate(
        {
          maskSize: [maskSizes(s0), maskSizes(s1)],
          maskPosition: [maskPositions(x, y, s0), maskPositions(x, y, s1)]
        },
        { duration: WIPE_MS, easing: 'cubic-bezier(.42, .05, .28, 1)',
          pseudoElement: '::view-transition-new(root)' }
      );
    }).catch(function () { /* 过渡被打断就保持已切换的状态，不影响结果 */ });
  }

  /* ---------------------------------------------------------- 线路修复（CDN 兜底）
     补丁本体 = `assets/cdnfix.js`（用户给的修复包原样收进来，一行未改）。它解决两件事：
       · 录播：B 站下发的地址落在 cn-jsnj-fx-*.bilivideo.com —— 该组节点 TLS 握手不响应，
         播放器一直「缓冲中」。补丁把 MPD 里的上游地址换成 upos-sz-mirror*。
       · 直播：服务端只会用 B 站给的第一路（正好是坏节点），补丁在页面侧自己要素材地址、
         挑一条可用的，走 /api/stream?u= 转发。
     ⚠️ 它是**页面级猴子补丁**（改写 fetch/XHR 与 mpegts.createPlayer），挂上就卸不掉，
        所以开关只能"下次加载页面时生效"；关掉即完全不加载，不影响任何其它功能。
     默认**开**：用户反馈的就是「不加这个补丁就一直缓冲中」。 */
  function cdnFixOn() {
    return store.get('xl_cdnfix', true) !== false;
  }

  function applyCdnFix() {
    if (!cdnFixOn() || document.getElementById('cdnfix-js')) return;
    var sc = document.createElement('script');
    sc.id = 'cdnfix-js';
    sc.src = 'assets/cdnfix.js';
    document.head.appendChild(sc);
  }

  function bindCdnFix() {
    var cb = document.getElementById('set-cdnfix');
    if (!cb || cb.getAttribute('data-bound') === '1') return;
    cb.setAttribute('data-bound', '1');
    cb.checked = cdnFixOn();
    cb.addEventListener('change', function () {
      store.set('xl_cdnfix', !!cb.checked);
      if (typeof pvToast === 'function') {
        pvToast(cb.checked ? '已开启线路修复 · 刷新页面后生效' : '已关闭线路修复 · 刷新页面后生效');
      }
    });
  }

  function syncThemeUI() {
    var box = document.getElementById('theme-light');
    if (box) box.checked = isLightTheme();
  }

  /* 「启动时打开的板块」：选项就是顶栏那排标签（VIEWS），文案直接取标签文字 ——
     以后增删板块不用再维护第二份名单。值存 localStorage 的 xl_default_view，
     启动时 setView 的后备值就是它（见 boot 末尾那行）。 */
  function syncDefaultViewUI() {
    var sel = document.getElementById('set-default-view');
    if (!sel || sel.options.length) return;          // 只填一次
    // 顺序按**顶栏标签的 DOM 顺序**（用户看到的顺序）来 —— VIEWS 数组的次序与标签不一致
    // （multi 在 VIEWS 里排第二、在标签里排第五），照 VIEWS 排会跟界面对不上。
    // 文案也直接取标签文字，以后增删或改名板块都不用再维护第二份名单。
    Array.prototype.forEach.call(document.querySelectorAll('.tab[data-view]'), function (tab) {
      var v = tab.getAttribute('data-view');
      if (!v || tab.hidden) return;          // 已下线的板块（DD）不进下拉，见 setView 的说明
      var o = document.createElement('option');
      o.value = v;
      o.textContent = (tab.textContent || v).trim();
      sel.appendChild(o);
    });
    sel.value = store.get('xl_default_view', 'live');
    if (!sel.value) sel.value = 'live';      // 存的是已下线板块（如 dd）：回落到录播
  }

  /* 只绑事件、不填选项：填充交给 renderSettings() 里的 syncDefaultViewUI()，
     因为它必须在**每次**进入设置页时都跑一遍 —— 之前把填充塞在这里，
     靠 bindSettings() 的「只绑一次」守卫顺带执行，结果只要有一次抢在前面
     （元素还没就绪 / 标签还没渲染），下拉就永远空着（打包版实测踩到）。 */
  /* 主播选择方式（外观卡里）：只影响顶栏那颗选择器，不需要重载页面 */
  function syncLampModeUI() {
    var sel = document.getElementById('set-lamp-mode');
    if (sel) sel.value = lampMode();
  }

  function bindLampMode() {
    var sel = document.getElementById('set-lamp-mode');
    if (!sel || sel.getAttribute('data-bound') === '1') return;
    sel.setAttribute('data-bound', '1');
    sel.addEventListener('change', function () {
      store.set(LAMP_MODE_KEY, sel.value);
      closeLampPanel();
      renderLamps(false);
    });
  }

  function bindDefaultView() {
    var sel = document.getElementById('set-default-view');
    if (!sel) return;
    sel.addEventListener('change', function () {
      store.set('xl_default_view', sel.value || 'live');
    });
  }

  /* 标签的「共享布局」过渡（参考图 10）：点任意 .chip 后，其余标签要**平滑**挪到新位置。

     ⚠️ 为什么要 FLIP：flex 里某个 chip 变宽，后面的项是**瞬时**跳到新位置的 ——
     CSS transition 管不到「布局重排导致的位置变化」。只能先记旧位置、改完再量新位置，
     用 translateX 反向位移再回 0，才有「邻项跟着滑过去」的观感。

     ⚠️ 为什么按**文本**匹配而不是元素引用：歌单筛选的 chips 是 `renderPlFilters()` 整个重建的，
     点击后旧元素已经脱离文档、旧引用失效。文本在同一组里唯一，重建后仍能对上。

     ⚠️ 用捕获阶段的全局监听：4 处 chips 各自的点击逻辑不用改，一处覆盖全部。 */
  /* 设置页「微博」卡片：把 UID/主页链接一键绑到某位主播。

     ⚠️ 以前只能手改 data/stations.json 加 `weibo` 字段，门槛太高（用户反馈"过于复杂"）。
     现在：选主播 + 粘地址 + 点一下即可。解析在服务端做（见 _parse_weibo_uid）。
     ⚠️ 昵称解析不了 —— 微博搜索接口对未登录访客返回 432 反爬，这是对方的限制，
        所以这里只做「数字 UID / 主页链接」，并如实提示。 */
  /* 填充「微博」卡片里的主播下拉。
     ⚠️ 必须是**模块级**函数：`bindSettings` 在 STATIONS 还是空的时候就跑了，
        那时填进去是 0 个选项；真正有数据是在 boot() 之后。所以进入设置页时要再填一次
        （见 setView 里的调用）。放在 bindWeiboBind 闭包里就调不到了。 */
  function fillWbStations() {
    var sel = document.getElementById('wb-station');
    if (!sel) return;
    var list = STATIONS || [];
    if (sel.dataset.n === String(list.length) && sel.options.length) return;
    sel.innerHTML = list.map(function (s) {
      return '<option value="' + esc(s.id) + '">' + esc(s.name || s.id)
        + (s.weibo ? '（已绑 ' + esc(s.weibo) + '）' : '') + '</option>';
    }).join('');
    sel.dataset.n = String(list.length);
  }

  /* 把 /api/ping 的构建时间戳显示出来 —— 用来区分「跑的是哪一版」。
     格式 20261020065150 → 2026-10-20 06:51 */
  /* B 站限流提示：每 10 秒问一次 /api/ping（它不访问 B 站，很便宜），
     有 ban_left 就在右上角显示倒计时；归零自动收起。
     ⚠️ 倒计时靠本地每秒自减，不必每秒请求 —— 请求密度本身就是 412 的成因之一。 */
  var banLeft = 0, banTimer = null;

  function banRender() {
    var box = document.getElementById('ban-alert');
    var txt = document.getElementById('ban-txt');
    if (!box) return;
    if (banLeft <= 0) {
      /* 没限流也要显示 —— 用户要求"正常时给出明确的正常"，
         否则"不显示"和"还没问到"看起来是一样的。 */
      box.hidden = false;
      box.setAttribute('data-state', 'ok');
      if (txt) txt.textContent = '目前无限流';
      box.title = 'B 站接口响应正常（最近一次请求没有被风控拒绝）。';
      return;
    }
    box.hidden = false;
    box.setAttribute('data-state', 'ban');
    if (txt) {
      var m = Math.floor(banLeft / 60), s2 = banLeft % 60;
      txt.textContent = 'B 站限流中 · 约 ' + (m ? m + ' 分 ' : '') + s2 + ' 秒后恢复';
    }
    box.title = '最近一次请求被 B 站风控拒绝（412）。冷却期间部分内容会加载失败，'
      + '等倒计时结束会自动恢复；不要反复刷新 —— 继续请求会把限流时间拉长。';
  }

  function bindBanAlert() {
    function poll() {
      fetch('/api/ping').then(function (r) { return r.json(); }).then(function (d) {
        var left = Number((d && d.ban_left) || 0);
        if (left > 0) banLeft = left;
        // 服务端说已经恢复了就归零；还在冷却则沿用（本地已倒数过，取较大值更稳）
        else banLeft = 0;
        banRender();
      }).catch(function () { /* ping 失败就不动，别把提示弄乱 */ });
    }
    poll();
    setInterval(poll, 10000);
    if (!banTimer) {
      banTimer = setInterval(function () {
        if (banLeft > 0) { banLeft -= 1; banRender(); }
      }, 1000);
    }
  }

  /* ---------------------------------------------------------- DD 板块（vtb.cat）

     词云与记录都来自 vtb.cat 的 actions 接口：它按 **B 站 UID** 查弹幕记录，
     不需要登录，也不需要 uid 映射（实测 from_id 就是 B 站 UID）。
     数据量取决于该主播在那个站上的记录多少 —— 有的主播几万条，有的只有几十条。 */
  /* ---------------------------------------------------------- DD：看播档案（vtb.cat 同构）

     数据来自 vtb.cat 的 `actions?uid=` —— 它是**这个 UID 自己的互动记录**：
     每条带 `liver_name`（被互动的主播）、`medal_level`（粉丝牌）、`gift_*`、`action_name`。
     所以：
       左栏「N 个常去」 = 按 liver 聚合（互动次数 + 打赏额 + 粉丝牌）
       右栏「主播卡 + 粉丝/互动/打赏/上舰 + 筛选 + 互动流」 */
  var ddPState = { page: 1, hasMore: false, kind: "", order: "time_desc", kw: "", liver: "",
                   loaded: false, view: "list", desc: true,
                   rows: [], board: [] };
  /* uid → {face, uname}。头像基本不变，后端落了盘缓存，这里只是内存副本。 */
  var ddFaces = {};

  function ddTxt(id, t) { var e = document.getElementById(id); if (e) e.textContent = t; }

  function ddFmtTime(s2) {                       // 10-24 13:00（榜单/首次记录用短格式）
    var t = String(s2 || "");
    return t ? t.replace("T", " ").slice(5, 16) : "";
  }

  function ddFullTime(s2) {                      // 2026/10/24 13:00:52（互动流用长格式）
    var t = String(s2 || "").replace("T", " ");
    if (!t) return "";
    return t.slice(0, 10).replace(/-/g, "/") + " " + t.slice(11, 19);
  }

  function ddDay(s2) { return String(s2 || "").replace("T", " ").slice(0, 10); }
  function ddHM(s2) { return String(s2 || "").replace("T", " ").slice(11, 19); }

  function ddKindLabel(r) {
    var k = String(r.kind || '');
    if (k === 'gift') return '礼物';
    if (k === 'sc') return 'SuperChat';
    if (k === 'guard' || r.guard > 0) return '大航海';
    return '弹幕';
  }

  /* 头像：拿不到 face 时 faceHtml 会自动退成首字母色块（不要手写 <img>） */
  function ddAvatar(uid, name, cls) {
    var f = (uid && ddFaces[uid]) ? ddFaces[uid].face : '';
    return faceHtml(f, cls, name);
  }

  /* 主播名 → 左榜里那条（拿 uid / 房间号）。actions 行也带 liver_id，老数据可能没有。 */
  function ddLiverMeta(name) {
    var hit = null;
    (ddPState.board || []).forEach(function (r) { if (!hit && r.name === name) hit = r; });
    return hit || {};
  }

  function ddLoadFaces() {
    var uids = (ddPState.board || []).map(function (r) { return String(r.id || ''); })
      .filter(function (u, i, a) { return /^\d+$/.test(u) && a.indexOf(u) === i; });
    if (!uids.length) return;
    fetch('/api/dd/faces?uids=' + uids.join(',')).then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || !d.faces) return;
        Object.keys(d.faces).forEach(function (u) { ddFaces[u] = d.faces[u]; });
        ddRenderBoard();               // 补上头像后重画一次（布局不变，只是把占位换成图）
        if (ddPState.rows.length) ddPaintRows();
      }).catch(function () { /* 取不到就一直是首字母块，不影响功能 */ });
  }

  /* ---------------- 左栏：两张独立的主播榜 ----------------
     消费榜按 ¥ 金额、弹幕榜按纯弹幕条数（后端 msg_n）。两者口径互斥：
     一个只在榜里出现于自己有数据的那张，绝不把 0 元改写成「N 条」混排。 */
  function ddBoardRows(key) {
    var rows = (ddPState.board || []).filter(function (r) { return (r[key] || 0) > 0; });
    rows.sort(function (a, b) {
      var d = (b[key] || 0) - (a[key] || 0);
      return ddPState.desc ? d : -d;
    });
    return rows;
  }

  function ddPaintBoard(box, key, unit, pctKey) {
    if (!box) return;
    var rows = ddBoardRows(key);
    if (!rows.length) {
      box.innerHTML = '<p class="dl-empty">'
        + (key === 'money' ? '没有消费记录' : '没有弹幕记录') + '</p>';
      return;
    }
    var max = Math.max.apply(null, rows.map(function (r) { return r[key] || 0; })) || 1;
    var pctTotal = rows.reduce(function (s, r) { return s + (r[pctKey] || 0); }, 0) || 1;
    box.innerHTML = rows.map(function (r, i) {
      var val = key === 'money' ? ('¥' + r.money.toFixed(1)) : ((r.msg_n || 0) + ' 条');
      var w = Math.max(2, Math.round((r[key] || 0) * 100 / max));
      var on = ddPState.liver && ddPState.liver === r.name;
      var tip = r.name + (r.medal ? (' · ' + (r.medal_name || '粉丝牌') + ' ' + r.medal + ' 级') : '');
      return '<div class="ddp-row' + (on ? ' on' : '') + '" data-name="' + esc(r.name) + '"'
        + ' data-room="' + esc(r.room || '') + '" title="' + esc(tip) + '" style="--i:' + i + '">'
        + '<i>' + (i + 1) + '</i>'
        + ddAvatar(String(r.id || ''), r.name, 'ddp-av')
        + '<span class="nm">' + esc(r.name) + '</span>'
        + '<span class="mt">' + val + '</span>'
        + '<span class="bar"><span style="--w:' + w + '%"></span></span>'
        + '<span class="pct" title="占全部' + unit + '的比例">'
        + Math.round((r[pctKey] || 0) * 100 / pctTotal) + '%</span>'
        + '</div>';
    }).join('');
    bindFaceFallback(box);
  }

  function ddRenderBoard() {
    ddTxt('ddp-board-n', (ddPState.board || []).length + ' 位主播');
    ddPaintBoard(document.getElementById('ddp-board-money'), 'money', '消费', 'pct_money');
    ddPaintBoard(document.getElementById('ddp-board-msg'), 'msg_n', '弹幕', 'pct_msg');
    /* 两张榜的人数各自标注：合并后的「N 位主播」不等于任一榜的行数，
       不写清楚会让人以为有一边漏了人。 */
    ddTxt('ddp-money-n', ddBoardRows('money').length + ' 位');
    ddTxt('ddp-msg-n', ddBoardRows('msg_n').length + ' 位');
  }

  /* 数字滚动：0 → 目标值（easeOutCubic，约 0.4 秒）。
     直接写 textContent 会「啪」地出现；滚一下能让人认出这是个会变的数。 */
  function ddCount(el, to) {
    if (!el) return;
    var target = Number(to);
    if (!isFinite(target)) { el.textContent = (to == null ? '—' : to); return; }
    var dec = (String(target).split('.')[1] || '').length;
    var t0 = performance.now(), dur = 460;
    el.classList.add('counting');
    function tick(now) {
      var k = Math.min(1, (now - t0) / dur);
      var e = 1 - Math.pow(1 - k, 3);
      el.textContent = (target * e).toFixed(dec);
      if (k < 1) requestAnimationFrame(tick);
      else { el.textContent = dec ? target.toFixed(dec) : String(target); el.classList.remove('counting'); }
    }
    requestAnimationFrame(tick);
  }

  /* 四项色带统计：弹幕 / 互动 / 消费 / 勋章（vtb.cat 那一排的长相） */
  function ddRenderStats(d) {
    var st = d.stats || {};
    var mix = d.mix || {};
    ddCount(document.getElementById('ddp-danmu'), mix.msg == null ? '—' : mix.msg);
    ddCount(document.getElementById('ddp-actions'), st.actions == null ? '—' : st.actions);
    ddCount(document.getElementById('ddp-spend'), st.spend == null ? '—' : st.spend);
    ddCount(document.getElementById('ddp-medals'), st.medals == null ? '—' : st.medals);
    ddCount(document.getElementById('ddp-follower'), st.follower == null ? '—' : st.follower);
    ddCount(document.getElementById('ddp-guards'), st.guards == null ? '—' : st.guards);
    ddCount(document.getElementById('ddp-livers'), st.livers == null ? '—' : st.livers);
    ddTxt('ddp-uid', 'UID ' + (d.uid || ''));
    ddTxt('ddp-first', d.first ? ddFmtTime(d.first) : '—');
    /* 「最近出没」= 抓到的样本里最新的一条 —— vtb.cat 那栏也是这么来的 */
    ddTxt('ddp-last', d.last ? ddFmtTime(d.last) : '—');
    /* 卡片上是你自己（登录者），不是当前板块那位主播 ——
       这个页面读的是「我看过谁」，所以名字和头像都从登录态来。 */
    var me = d.user || {};
    ddTxt('ddp-name', me.uname || ('UID ' + (d.uid || '')));
    var face = document.getElementById('ddp-face');
    if (face) {
      if (me.face) { face.src = dynImg(me.face); face.style.display = ''; }
      else face.style.display = 'none';
    }
  }

  /* 两块可视化：互动构成（环形，ECharts）+ 出没时段（24 根 CSS 柱）。
     环用的是后端算好的 mix（互斥），不是 kinds（guard 会和 msg/gift 重叠）。 */
  function ddRenderViz(d) {
    var mix = d.mix || {};
    var parts = [
      { n: mix.msg || 0, name: '弹幕', color: '#63b3ed' },
      { n: mix.gift || 0, name: '礼物', color: '#f0a04b' },
      { n: mix.sc || 0, name: 'SuperChat', color: '#ef5b7d' },
      { n: mix.guard || 0, name: '大航海', color: '#68d391' }
    ].filter(function (x) { return x.n > 0; });
    var total = parts.reduce(function (a, b) { return a + b.n; }, 0);

    var legend = document.getElementById('ddp-legend');
    if (legend) {
      legend.innerHTML = parts.map(function (p) {
        var pc = total ? (p.n * 100 / total).toFixed(1) : '0.0';
        return '<span class="ddp-lg"><i style="background:' + p.color + '"></i>'
          + p.name + '<b>' + p.n + '</b><em>' + pc + '%</em></span>';
      }).join('') || '<span class="sub">样本里还没有互动</span>';
    }
    ddTxt('ddp-ring-sub', total ? ('共 ' + total + ' 条') : '');

    var ring = document.getElementById('ddp-ring');
    if (ring && window.echarts && total) {
      var ch = window.__ddRing || window.echarts.init(ring);
      window.__ddRing = ch;
      ch.setOption({
        animationDuration: 900,
        animationEasing: 'cubicOut',
        tooltip: { trigger: 'item', formatter: '{b} {c} 条（{d}%）' },
        series: [{
          type: 'pie', radius: ['62%', '88%'], center: ['50%', '50%'],
          avoidLabelOverlap: false, label: { show: false }, labelLine: { show: false },
          itemStyle: { borderWidth: 2, borderColor: 'transparent' },
          data: parts.map(function (p) {
            return { name: p.name, value: p.n, itemStyle: { color: p.color, borderRadius: 3 } };
          })
        }]
      }, true);
      ch.resize();
    }

    var hbox = document.getElementById('ddp-hours');
    if (hbox) {
      var hs = d.hours || [];
      var max = Math.max.apply(null, hs.concat([1]));
      var peak = hs.indexOf(max);
      ddTxt('ddp-hours-sub', max > 0 ? ('最常在 ' + peak + ' 点') : '');
      hbox.innerHTML = hs.map(function (n, i) {
        var h = n ? Math.max(6, Math.round(n / max * 100)) : 2;
        return '<span class="ddp-hour' + (n === max && n > 0 ? ' peak' : '') + '"'
          + ' title="' + i + ' 点 · ' + n + ' 条" style="--i:' + i + '">'
          + '<b style="height:' + h + '%"></b><em>' + (i % 6 === 0 ? i : '') + '</em></span>';
      }).join('');
    }
  }

  /* ---------------- 互动流：列表视图 / 卡片视图 ---------------- */

  function ddPaintRows() {
    var list = document.getElementById('ddp-feed-list');
    var cards = document.getElementById('ddp-cards');
    if (!list || !cards) return;
    var isCard = ddPState.view === 'card';
    list.hidden = isCard;
    cards.hidden = !isCard;
    if (isCard) ddRenderCards(ddPState.rows);
    else ddRenderList(ddPState.rows);
  }

  function ddRenderList(rows) {
    var box = document.getElementById('ddp-feed-list');
    if (!box) return;
    if (!rows.length) { box.innerHTML = '<p class="dl-empty">没有匹配的记录</p>'; return; }
    box.innerHTML = rows.map(function (r, i) {
      var meta = ddLiverMeta(r.liver);
      var uid = String(r.liver_id || meta.id || '');
      var k = String(r.kind || '');
      var label = ddKindLabel(r);
      var badge = '<span class="ddp-badge ' + (k === 'gift' ? 'gift' : k === 'sc' ? 'sc' : (k === 'guard' || r.guard > 0) ? 'guard' : 'msg') + '">' + label + '</span>';
      var body;
      if (k === 'gift') body = '送出了 <b>' + esc(r.gift || '礼物') + '</b> <em>×' + (r.amount || 0) + '</em>';
      else if (r.gift) body = esc(r.gift) + ' <em>×' + (r.amount || 0) + '</em>';
      else body = r.text ? esc(r.text) : '<em>（无内容）</em>';
      var room = meta.room || '';
      return '<div class="ddp-item" style="--i:' + Math.min(i, 30) + '" data-day="' + ddDay(r.at) + '">'
        + '<span class="c-who">' + esc(r.name || '') + '</span>'
        + '<span class="c-kind">' + badge + '</span>'
        + '<span class="c-body">' + body + '</span>'
        + '<span class="c-liver">' + ddAvatar(uid, r.liver, 'ddp-av sm')
        + '<b>' + esc(r.liver || '') + '</b></span>'
        + '<span class="c-time">' + esc(ddFullTime(r.at)) + '</span>'
        + '<span class="c-ico">' + (room
            ? '<a href="https://live.bilibili.com/' + esc(room) + '" target="_blank" rel="noopener" title="打开直播间">↗</a>'
            : '') + '</span>'
        + '</div>';
    }).join('');
    bindFaceFallback(box);
  }

  /* 卡片视图：按「主播 + 日期」把同一场直播里的记录攒成一张卡（vtb.cat 的卡片视图）。
     我们的数据里没有直播标题，就用该组最新一条内容当标题 —— 与它那边的观感一致。 */
  function ddRenderCards(rows) {
    var box = document.getElementById('ddp-cards');
    if (!box) return;
    if (!rows.length) { box.innerHTML = '<p class="dl-empty">没有匹配的记录</p>'; return; }
    var groups = [], idx = {};
    rows.forEach(function (r) {
      var key = (r.liver || '') + '|' + ddDay(r.at);
      if (idx[key] == null) { idx[key] = groups.length; groups.push({ liver: r.liver, items: [] }); }
      groups[idx[key]].items.push(r);
    });
    box.innerHTML = groups.map(function (g, gi) {
      var meta = ddLiverMeta(g.liver);
      var uid = String(meta.id || (g.items[0].liver_id || ''));
      var first = g.items[0];
      var title = first.text || (first.gift ? ('送出了 ' + first.gift) : '（无内容）');
      var rowsHtml = g.items.slice(0, 12).map(function (r) {
        var t = r.text || (r.gift ? ('送出了 ' + r.gift + ' ×' + (r.amount || 0)) : '');
        return '<li><time>' + esc(ddHM(r.at)) + '</time>'
          + '<span class="w">' + esc(r.name || '') + '</span>'
          + '<span class="k">' + esc(ddKindLabel(r)) + '</span>'
          + '<span class="t">' + esc(t.slice(0, 46)) + '</span></li>';
      }).join('');
      if (g.items.length > 12) rowsHtml += '<li class="more">… 还有 ' + (g.items.length - 12) + ' 条</li>';
      return '<article class="dd-card" style="--i:' + gi + '">'
        + '<div class="dd-card-h">'
        + '<div class="dd-card-t">' + esc(String(title).slice(0, 54)) + '</div>'
        + '<div class="dd-card-d">' + esc(ddFullTime(first.at)) + '</div>'
        + '<div class="dd-card-m"><span>互动 <b>' + g.items.length + '</b></span></div>'
        + '<div class="dd-card-l">' + ddAvatar(uid, g.liver, 'ddp-av') + '<b>' + esc(g.liver || '') + '</b></div>'
        + '</div>'
        + '<ul class="dd-card-list">' + rowsHtml + '</ul>'
        + '</article>';
    }).join('');
    bindFaceFallback(box);
  }

  function ddpQuery(page) {
    var kwEl = document.getElementById('ddp-kw');
    var kindEl = document.getElementById('ddp-kind');
    var ordEl = document.getElementById('ddp-order');
    ddPState.kw = kwEl ? kwEl.value.trim() : '';
    ddPState.kind = kindEl ? kindEl.value : '';
    ddPState.order = ordEl ? ordEl.value : 'time_desc';
    ddPState.page = page || 1;
    ddTxt('ddp-stat', '查询中…');
    var q = '/api/dd/actions?pn=' + ddPState.page + '&ps=100&order=' + encodeURIComponent(ddPState.order)
      + '&keyword=' + encodeURIComponent(ddPState.kw)
      + (ddPState.kind ? '&kind=' + encodeURIComponent(ddPState.kind) : '')
      + (ddPState.liver ? '&liver=' + encodeURIComponent(ddPState.liver) : '');
    fetch(q).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.error) {
        // 已经进入「未登录」状态页时，原因由那一页说明；再往筛选条写一遍就变成两处重复
        var v = document.getElementById('view-dd');
        if (v && v.classList.contains('gated')) return;
        ddTxt('ddp-stat', (d && d.error) || '查询失败');
        return;
      }
      ddPState.rows = d.rows || [];
      ddPaintRows();
      ddPState.hasMore = d.page * d.size < d.total;
      var more = document.getElementById('ddp-more');
      if (more) more.hidden = !ddPState.hasMore;
      /* 按主播筛选时后端会扫最近 5 页（与左榜同源），`total` 是**筛出来的条数**，
         不是上游全量 —— 文案里写清楚，免得看起来像总数对不上。 */
      ddTxt('ddp-stat', ddPState.liver
        ? ('只看 ' + ddPState.liver + ' · 共 ' + d.total + ' 条（近 5 页）')
        : ('共 ' + d.total + ' 条 · 第 ' + d.page + ' 页'));
    }).catch(function () { ddTxt('ddp-stat', '查询失败（网络问题）'); });
  }

  /* 词云：拿最近几页弹幕统计高频词（后端 /api/dd/wordcloud，2 字滑窗 + 停用词）。
     纯 DOM 排版 —— ECharts 核心包没有 wordcloud 扩展，为这一个功能再塞一个 JS 不值。 */
  function ddpCloud() {
    var box = document.getElementById('ddp-cloud');
    var btn = document.getElementById('ddp-cloud-btn');
    if (!box) return;
    if (!box.hidden) {                       // 再点一次收起
      box.hidden = true; box.innerHTML = '';
      if (btn) btn.classList.remove('on');
      return;
    }
    box.hidden = false;
    if (btn) btn.classList.add('on');
    box.innerHTML = '<p class="dl-empty">正在统计…</p>';
    fetch('/api/dd/wordcloud?pages=5').then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.error) { box.innerHTML = '<p class="dl-empty">' + esc((d && d.error) || '词云生成失败') + '</p>'; return; }
      var ws = d.words || [];
      if (!ws.length) { box.innerHTML = '<p class="dl-empty">样本太少，凑不出词云</p>'; return; }
      var max = ws[0].n || 1, min = ws[ws.length - 1].n || 1;
      var pal = ['#ef5b7d', '#f0a04b', '#63b3ed', '#68d391', '#b794f4', '#f6e05e'];
      box.innerHTML = '<div class="ddp-cloud-h"><b>' + ws.length + ' 个高频词</b>'
        + '<span class="sub">来自 ' + (d.samples || 0) + ' 条弹幕'
        + (ws.length < 8 ? ' · 样本偏少，重复词不多' : '') + '</span></div>'
        + '<div class="ddp-cloud-body">' + ws.map(function (w, i) {
            var t = max === min ? 0.5 : (w.n - min) / (max - min);
            var sz = Math.round(12 + t * 20);
            return '<span style="font-size:' + sz + 'px;opacity:' + (0.55 + t * 0.45).toFixed(2)
              + ';color:' + pal[i % pal.length] + '" title="' + esc(w.w) + ' × ' + w.n + '">'
              + esc(w.w) + '</span>';
          }).join('') + '</div>';
    }).catch(function () { box.innerHTML = '<p class="dl-empty">词云生成失败（网络问题）</p>'; });
  }

  /* 取不到档案时**必须把原因放到页面上**：只在筛选条右侧写一句，
     左栏会一直停在「载入中…」，用户只会以为这页坏了（未登录是常见情况）。 */
  function ddProfileFail(msg) {
    msg = String(msg || '档案加载失败');
    /* 原因只写一次。以前左栏、筛选条右侧、互动流空态各写一遍同一句话，
       而四块统计和两张图仍是「—」和空卡，看起来像坏了而不是「还没登录」。 */
    var isLogin = msg.indexOf('登录') >= 0;
    ddTxt('ddp-stat', '');
    ddTxt('dd-gate-title', isLogin ? '还没登录 B 站' : '档案暂时取不到');
    var text = document.getElementById('dd-gate-text');
    if (text) {
      text.innerHTML = isLogin
        ? 'DD 看播档案读的是<b>你自己账号</b>在 vtb.cat 上的记录，没登录就取不到。'
        : esc(msg) + ' —— 可以稍后重试，或先确认网络与 B 站接口是否正常。';
    }
    var go = document.getElementById('dd-gate-go');
    if (go) {
      go.textContent = isLogin ? '去设置里登录' : '重试一次';
      go.setAttribute('data-mode', isLogin ? 'login' : 'retry');
    }
    var gate = document.getElementById('dd-gate');
    if (gate) gate.hidden = false;
    var view = document.getElementById('view-dd');
    if (view) view.classList.add('gated');
  }

  function ddProfileOk() {
    var gate = document.getElementById('dd-gate');
    if (gate) gate.hidden = true;
    var view = document.getElementById('view-dd');
    if (view) view.classList.remove('gated');
  }

  function ddpLoadProfile() {
    if (ddPState.loaded) return;
    ddPState.loaded = true;
    fetch('/api/dd/profile?pages=5').then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.error) { ddProfileFail(d && d.error); return; }
      ddProfileOk();
      ddPState.board = d.board || [];
      ddRenderBoard();
      ddRenderStats(d);
      ddRenderViz(d);
      ddLoadFaces();
    }).catch(function () { ddProfileFail('档案加载失败（网络问题）'); });
  }

  function bindDD() {
    /* 状态页上的唯一出口：未登录 → 去设置；其他失败 → 重新拉一次 */
    var gateGo = document.getElementById('dd-gate-go');
    if (gateGo) gateGo.addEventListener('click', function () {
      if (gateGo.getAttribute('data-mode') === 'login') { location.hash = '#/settings'; return; }
      ddPState.loaded = false;
      ddpLoadProfile();
    });
    var go = document.getElementById('ddp-go');
    if (go) go.addEventListener('click', function () { ddPState.loaded = true; ddpQuery(1); });
    var kw = document.getElementById('ddp-kw');
    if (kw) kw.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') ddpQuery(1); });
    var more = document.getElementById('ddp-more');
    if (more) more.addEventListener('click', function () { ddpQuery(ddPState.page + 1); });
    var cloud = document.getElementById('ddp-cloud-btn');
    if (cloud) cloud.addEventListener('click', ddpCloud);
    ['ddp-kind', 'ddp-order'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('change', function () { ddPState.loaded = true; ddpQuery(1); });
    });

    /* 列表 / 卡片视图 */
    Array.prototype.forEach.call(document.querySelectorAll('input[name="ddpv"]'), function (r) {
      r.addEventListener('change', function () {
        if (!r.checked) return;
        ddPState.view = r.value;
        ddPaintRows();
      });
    });

    /* 左栏：直降开关（两张榜共用）；点行仍按主播筛选互动流 */
    var desc = document.getElementById('ddp-side-desc');
    if (desc) desc.addEventListener('click', function () {
      ddPState.desc = !ddPState.desc;
      desc.textContent = ddPState.desc ? '直降' : '直升';
      desc.classList.toggle('on', ddPState.desc);
      ddRenderBoard();
    });
    Array.prototype.forEach.call(
      document.querySelectorAll('#ddp-board-money, #ddp-board-msg'), function (board) {
        board.addEventListener('click', function (ev) {
          var row = ev.target.closest && ev.target.closest('.ddp-row');
          if (!row) return;
          var name = row.getAttribute('data-name') || '';
          ddPState.liver = (ddPState.liver === name) ? '' : name;
          ddRenderBoard();
          ddPState.loaded = true;
          ddpQuery(1);
        });
      });
  }

  /* 旧的弹幕/词云查询逻辑已由上面的看播档案取代；
     词云接口（/api/dd/wordcloud）保留，暂未挂 UI。 */

  /* ---------------------------------------------------------- 直播数据（日历 + 粉丝趋势）

     日历：vtb.cat 的 lives（翻页合并去重）。
       ⚠️ start_at 是"把本地时间当 UTC 存的"，必须用 gmtime/utc 读，否则整体偏 8 小时；
       ⚠️ end_at 是脏数据（比 start_at 还早），所以不显示时长。
     粉丝趋势：本程序每天记一次 x/relation/stat 的 follower（一天一条，多记没意义且易 412）。 */
  var dlState = { data: null, ym: null };

  function dlSetTxt(id, t) { var e = document.getElementById(id); if (e) e.textContent = t; }

  function dlPad(n) { return (n < 10 ? "0" : "") + n; }

  function dlRenderCal() {
    var box = document.getElementById('dl-cal');
    if (!box || !dlState.data) return;
    var days = dlState.data.days || {};
    var ym = dlState.ym;
    var y = ym[0], m = ym[1];
    var first = new Date(y, m - 1, 1);
    var startWd = first.getDay();            // 0=周日
    var lastDay = new Date(y, m, 0).getDate();
    var today = new Date();
    var isCur = (today.getFullYear() === y && today.getMonth() + 1 === m);

    // 本月最多几场：格子的「热度」按它归一（同 GitHub 那种贡献格子）
    var monthPrefix = y + '-' + dlPad(m);
    var maxN = 1;
    Object.keys(days).forEach(function (k) {
      if (k.slice(0, 7) === monthPrefix) maxN = Math.max(maxN, days[k].length);
    });

    var html = ['日', '一', '二', '三', '四', '五', '六']
      .map(function (w) { return '<div class="dl-wd">' + w + '</div>'; }).join('');
    for (var i = 0; i < startWd; i++) html += '<div class="dl-cell blank"></div>';
    for (var d = 1; d <= lastDay; d++) {
      var key = monthPrefix + '-' + dlPad(d);
      var list = days[key] || [];
      var cls = 'dl-cell' + (list.length ? ' has' : '')
        + (isCur && today.getDate() === d ? ' today' : '');
      var h = list.length ? (0.28 + 0.72 * (list.length / maxN)) : 0;
      var money = list.reduce(function (a, x) { return a + (x.money || 0); }, 0);
      var tip = list.length
        ? (key + ' · ' + list.length + ' 场' + (money > 0 ? ' · 收 ' + money.toFixed(1) : ''))
        : key;
      html += '<div class="' + cls + '" data-day="' + key + '" title="' + esc(tip) + '"'
        + ' style="--h:' + h.toFixed(2) + ';--i:' + (startWd + d) + '">'
        + '<div class="d">' + d + '</div>'
        + (list.length ? '<span class="n">' + list.length + ' 场</span>' : '')
        + '</div>';
    }
    box.innerHTML = html;
    dlSetTxt('dl-month', y + ' 年 ' + m + ' 月');
    dlSetTxt('dl-cal-stat', '共 ' + (dlState.data.total || 0) + ' 场');
  }

  function dlRenderDay(day) {
    var box = document.getElementById('dl-day');
    if (!box || !dlState.data) return;
    var list = (dlState.data.days || {})[day] || [];
    if (!list.length) { box.innerHTML = '<p class="dl-empty">这一天没有记录</p>'; return; }
    box.innerHTML = list.map(function (x) {
      return '<div class="dl-row"><time>' + esc(x.time || '') + '</time>'
        + '<p>' + esc(x.title || '(无标题)')
        + ' <em>· 弹幕 ' + (x.message || 0) + ' · 收 ' + (x.money || 0) + '</em></p></div>';
    }).join('');
  }

  function dlRenderChart(d) {
    var box = document.getElementById('dl-chart');
    var empty = document.getElementById('dl-fans-empty');
    if (!box) return;
    var pts = d.points || [];
    // 这张图是**当前主播**的粉丝数（不是登录者自己的）：把名字写在最前面，
    // 否则「今日 43382」看不出是谁的
    dlSetTxt('dl-fans-stat',
      (d.who ? d.who + ' · ' : '') + '今日 ' + (d.today || 0)
      + '　1d ' + (d.d1 >= 0 ? '+' : '') + (d.d1 || 0)
      + (d.d7 !== null && d.d7 !== undefined ? '　7d ' + (d.d7 >= 0 ? '+' : '') + d.d7 : '')
      + (d.d30 !== null && d.d30 !== undefined ? '　30d ' + (d.d30 >= 0 ? '+' : '') + d.d30 : ''));
    if (pts.length < 2) {
      // 只有一天画不出趋势 —— 明确说明，而不是给一张空图
      if (box) box.style.display = 'none';
      if (empty) empty.hidden = false;
      return;
    }
    if (box) box.style.display = '';
    if (empty) empty.hidden = true;
    if (!window.echarts) return;
    var chart = window.__dlChart || window.echarts.init(box);
    window.__dlChart = chart;
    chart.setOption({
      animation: false,
      grid: { left: 56, right: 56, top: 18, bottom: 36 },
      tooltip: { trigger: 'axis' },
      xAxis: { type: 'category', data: pts.map(function (p) { return p.d; }),
               axisLabel: { fontSize: 10 }, axisLine: { lineStyle: { color: 'rgba(128,128,128,.35)' } } },
      yAxis: [
        { type: 'value', name: '粉丝', scale: true, nameTextStyle: { fontSize: 10 },
          splitLine: { lineStyle: { color: 'rgba(128,128,128,.15)' } },
          axisLabel: { fontSize: 10 } },
        { type: 'value', name: '增减', nameTextStyle: { fontSize: 10 },
          splitLine: { show: false }, axisLabel: { fontSize: 10 } }
      ],
      series: [
        { name: '粉丝数', type: 'line', smooth: true, symbol: 'none',
          data: pts.map(function (p) { return p.n; }),
          lineStyle: { width: 2, color: '#ef5b7d' },
          areaStyle: { opacity: .12, color: '#ef5b7d' } },
        { name: '日增减', type: 'bar', yAxisIndex: 1,
          data: pts.map(function (p) { return p.delta; }),
          itemStyle: { color: function (o) { return o.value >= 0 ? '#ef5b7d' : '#5b9bef'; } } }
      ]
    });
    chart.resize();
  }

  function dlLoad() {
    // 页数越多场次越全（lives 只按页附带）：互动多的账号 3 页只到 53 场，取 5 页更接近全量
    fetch('/api/dd/lives?pages=5').then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.error) { dlSetTxt('dl-cal-stat', (d && d.error) || '日历加载失败'); return; }
      dlState.data = d;
      // 默认停在有场次的最近一个月
      var keys = Object.keys(d.days || {}).sort();
      var pick = keys.length ? keys[keys.length - 1] : '';
      var now = new Date();
      dlState.ym = pick ? [parseInt(pick.slice(0, 4), 10), parseInt(pick.slice(5, 7), 10)]
                        : [now.getFullYear(), now.getMonth() + 1];
      dlRenderCal();
      if (keys.length) {
        var newest = keys[keys.length - 1];
        dlRenderDay(newest);
        var cell0 = document.querySelector('#dl-cal .dl-cell[data-day="' + newest + '"]');
        if (cell0) cell0.classList.add('sel');
      }
    }).catch(function () { dlSetTxt('dl-cal-stat', '日历加载失败（网络问题）'); });

    fetch('/api/dd/fans').then(function (r) { return r.json(); }).then(function (d) {
      if (!d || d.error) { dlSetTxt('dl-fans-stat', (d && d.error) || '粉丝数据取不到'); return; }
      dlRenderChart(d);
    }).catch(function () { dlSetTxt('dl-fans-stat', '粉丝数据取不到（网络问题）'); });
  }

  function bindDDLive() {
    var cal = document.getElementById('dl-cal');
    if (cal) cal.addEventListener('click', function (ev) {
      var cell = ev.target.closest && ev.target.closest('.dl-cell.has');
      if (!cell) return;
      Array.prototype.forEach.call(cal.querySelectorAll('.dl-cell.sel'), function (x) {
        x.classList.remove('sel');
      });
      cell.classList.add('sel');
      dlRenderDay(cell.getAttribute('data-day'));
    });
    var prev = document.getElementById('dl-prev');
    if (prev) prev.addEventListener('click', function () {
      if (!dlState.ym) return;
      var y = dlState.ym[0], m = dlState.ym[1] - 1;
      if (m < 1) { m = 12; y -= 1; }
      dlState.ym = [y, m]; dlRenderCal();
    });
    var next = document.getElementById('dl-next');
    if (next) next.addEventListener('click', function () {
      if (!dlState.ym) return;
      var y = dlState.ym[0], m = dlState.ym[1] + 1;
      if (m > 12) { m = 1; y += 1; }
      dlState.ym = [y, m]; dlRenderCal();
    });
  }

  /* ---------------------------------------------------------- DD 的两个子页面

     一个板块内部切两页：看播档案（feed）、直播数据（cal）。
     各页数据**首次进入时才拉**，避免打开 DD 就把两份请求全发出去。
     （「墓碑」页已按要求去掉：上游 deleted_at 几乎全是空，页面长期是空态。） */
  var ddSub = 'feed';
  var ddLoaded = { cal: false };

  function ddShowSub(name) {
    ddSub = (name === 'cal') ? 'cal' : 'feed';
    ['feed', 'cal'].forEach(function (k) {
      var p2 = document.getElementById('ddp-' + k);
      if (p2) p2.hidden = (k !== ddSub);
    });
    var tabs = document.querySelectorAll('#dd-subtabs .dd-sub');
    Array.prototype.forEach.call(tabs, function (b) {
      b.classList.toggle('on', b.getAttribute('data-sub') === ddSub);
    });
    ddSubLoad();
    // 环形图在隐藏面板里 init 会拿到 0 宽 —— 切回档案页时补一次尺寸结算
    if (ddSub === 'feed' && window.__ddRing) setTimeout(function () { window.__ddRing.resize(); }, 30);
  }

  function ddSubLoad() {
    if (ddSub === 'cal' && !ddLoaded.cal) { ddLoaded.cal = true; dlLoad(); }
  }

  function bindDDSub() {
    var box = document.getElementById('dd-subtabs');
    if (!box) return;
    box.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('.dd-sub');
      if (b) ddShowSub(b.getAttribute('data-sub'));
    });
  }

  function fillBuildStamp() {
    var a = document.getElementById('app-build');
    var b = document.getElementById('app-build-hint');
    if (!a && !b) return;
    fetch('/api/ping').then(function (r) { return r.json(); }).then(function (d) {
      var raw = String((d && d.build) || '');
      var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(raw);
      var txt = m ? (m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5]) : (raw || '未知');
      if (a) a.textContent = txt;
      if (b) b.textContent = (d && d.lyrics) ? '新版（支持歌词）' : '旧版（不支持歌词）';
    }).catch(function () {
      if (a) a.textContent = '读取失败';
    });
  }

  function bindWeiboBind() {
    var sel = document.getElementById('wb-station');
    var inp = document.getElementById('wb-input');
    var btn = document.getElementById('wb-bind');
    var out = document.getElementById('wb-state');
    if (!sel || !inp || !btn || !out) return;

    function fillStations() { fillWbStations(); }

    btn.addEventListener('click', function () {
      var sid = sel.value;
      var v = (inp.value || '').trim();
      if (!sid) { out.textContent = '先选一位主播'; return; }
      if (!v) { out.textContent = '填 UID 或主页链接'; inp.focus(); return; }
      out.textContent = '绑定中…';
      postJSON('/api/stations/weibo', { id: sid, weibo: v }).then(function (d) {
        if (!d || d.error) { out.textContent = (d && d.error) || '绑定失败'; return; }
        // 成功：把结果说清楚（拿到资料 / 拿到正文 / 是否还需要登录）
        var msg = '已绑定 UID ' + d.weibo;
        if (d.posts > 0) msg += '，取到 ' + d.posts + ' 条微博';
        else if (d.profile) msg += '，只拿到资料卡 —— 正文需要登录';
        else msg += '，但资料也没取到：UID 可能不对';
        out.textContent = msg;
        inp.value = '';
        sel.dataset.n = '';            // 让下拉重建（显示「已绑 …」）
        fillStations();
        // ⚠️ 这里不要调 loadStations() —— 本项目没有这个函数（踩过一次，会抛 ReferenceError）。
        //    下拉的「已绑 …」由 fillStations 自己重建就够了。
      });

      var go = document.getElementById('wb-goto-login');
      if (go) go.addEventListener('click', function () {
        // cookie 不是"从网址拿"的东西 —— 它是登录的产物。微博页里有完整流程：
        // 开一个独立浏览器窗口让你登录，再用调试协议把 cookie 自动读回来。只登一次。
        location.hash = '#/weibo';
      });
    });

    fillStations();
    // 每次切到设置页都刷新一遍下拉（可能刚改过主播）
    document.addEventListener('click', function (ev) {
      var t = ev.target;
      if (t && t.closest && t.closest('.tab[data-view="settings"]')) setTimeout(fillStations, 200);
    }, true);
  }

  function bindChipFlip() {
    document.addEventListener('click', function (e) {
      var chip = e.target && e.target.closest ? e.target.closest('.chip') : null;
      if (!chip || !chip.parentNode) return;
      var box = chip.parentNode;
      var items = Array.prototype.slice.call(box.querySelectorAll('.chip'));
      if (items.length < 2) return;
      var before = {};
      items.forEach(function (el) {
        var k = (el.textContent || '').trim();
        if (k) before[k] = el.getBoundingClientRect().left;
      });
      // 等这一轮点击处理（切 active / 重建列表）跑完，再量新位置
      requestAnimationFrame(function () {
        var kids = Array.prototype.slice.call(box.querySelectorAll('.chip'));
        kids.forEach(function (el) {
          var k = (el.textContent || '').trim();
          var old = before[k];
          if (old == null) return;
          var dx = old - el.getBoundingClientRect().left;
          if (!dx || Math.abs(dx) < 0.5) return;
          el.style.transition = 'none';
          el.style.transform = 'translateX(' + dx + 'px)';
          void el.offsetWidth;                       // 强制 reflow，否则起始值不生效
          el.style.transition = 'transform .3s cubic-bezier(.4, 0, .2, 1)';
          el.style.transform = '';
        });
      });
    }, true);
  }

  /* 顶栏高度写回 --topbar-h：两行布局的高度是内容算出来的（站名换行、标签
     两行都会变），写死一个 94px 迟早对不上，而消费它的地方（直播间宽度预算、
     固定面板的 top）全靠这个变量。实测高度直接写回，任何分辨率都自洽。 */
  var topbarRAF = 0;
  function syncTopbarHeight() {
    var tb = document.querySelector('.topbar');
    if (!tb) return;
    var h = Math.round(tb.getBoundingClientRect().height);
    if (h > 0) document.documentElement.style.setProperty('--topbar-h', h + 'px');
  }
  function queueTopbarSync() {
    if (topbarRAF) return;
    topbarRAF = requestAnimationFrame(function () {
      topbarRAF = 0;
      syncTopbarHeight();
    });
  }

  /* 窄屏「更多」菜单：B 站空间 / 界面语言 / 深浅色。
     宽屏这三个都是独立按钮（CSS 隐藏 .tb-more），所以这里只管窄屏。 */
  function bindTopbarMore() {
    var btn = document.getElementById('tb-more');
    var menu = document.getElementById('tb-menu');
    if (!btn || !menu) return;

    function close() {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
    function open() {
      var sel = document.getElementById('lang');
      var it = menu.querySelector('[data-act="lang"]');
      if (it && sel) {
        it.textContent = '界面语言：' + (sel.value === 'zh-Hant' ? '繁體中文' : '简体中文');
      }
      /* 固定定位：只跟按钮的右下角对齐，不受 flex order / 堆叠顺序影响 */
      var r = btn.getBoundingClientRect();
      menu.style.top = Math.round(r.bottom + 8) + 'px';
      menu.style.right = Math.max(10, Math.round(window.innerWidth - r.right)) + 'px';
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
    }
    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();
      if (menu.hidden) open(); else close();
    });
    document.addEventListener('click', function (ev) {
      if (menu.hidden) return;
      if (menu.contains(ev.target) || btn.contains(ev.target)) return;
      close();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !menu.hidden) close();
    });
    /* 滚走或改变窗口大小后按钮已不在原处，菜单不能悬空停着 */
    window.addEventListener('scroll', function () {
      if (!menu.hidden) close();
    }, { passive: true });
    window.addEventListener('resize', function () {
      if (!menu.hidden) close();
    });
    menu.addEventListener('click', function (ev) {
      var it = ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (!it) return;
      var act = it.getAttribute('data-act');
      if (act === 'space') {
        var a = document.getElementById('tb-space');
        var href = a && a.getAttribute('href');
        if (href && href !== '#') window.open(href, '_blank', 'noopener');
      } else if (act === 'lang') {
        var sel = document.getElementById('lang');
        if (sel) {
          sel.value = sel.value === 'zh-Hant' ? 'zh-Hans' : 'zh-Hant';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
      } else if (act === 'theme') {
        var t = document.getElementById('theme-toggle');
        if (t) t.click();
      }
      close();
    });
  }

  function bindThemeToggle() {
    var btn = document.getElementById('theme-toggle');
    if (btn) {
      btn.addEventListener('click', function (ev) { setThemeAnimated(!isLightTheme(), ev); });
    }
    var box = document.getElementById('theme-light');
    if (box) {
      box.addEventListener('change', function () {
        var r = box.getBoundingClientRect();
        setThemeAnimated(box.checked, { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 });
      });
    }
    syncThemeUI();
  }

  /* 色块上的字该用黑还是白：按 WCAG 相对亮度算，0.45 为分界。

     ⚠️ 原来 style.css 里把 --on-red 写死成 #ffffff，前提是「主播色总是深红」。
     但主播色来自各板块的 accent，可能是**浅黄绿**这类亮色 —— 白字压上去对比度只有 1.6:1，
     实测几乎看不见（用户截图里的「全部」「chip」就是这样）。
     所以改成按实际色值算：亮底用近黑字，暗底用白字。 */
  function onColorFor(hex) {
    var m = /^#([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return '#ffffff';
    var n = parseInt(m[1], 16);
    var lin = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map(function (v) {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    var L = 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
    return L > 0.45 ? '#101013' : '#ffffff';
  }

  function applyTheme(accent, from) {
    var hex = themeHex(accent);
    if (!hex) return false;
    var light = isLightTheme();
    if (light) hex = darkenForLight(hex);
    var rs = document.documentElement.style;
    rs.setProperty('--red', hex);
    rs.setProperty('--on-red', onColorFor(hex));   // 色块上的字色跟着底色亮度走（见 onColorFor）
    rs.setProperty('--red-soft', hex + '24');      // 14% 左右，和原来的观感一致
    // 底色与卡片底色：**只有副站上色**。主站移除内联值，回到 style.css 里的原色
    // （黑红或浅色，取决于当前模式 —— 用户要求主站配色跟着模式走，不额外染色）。
    var tints = light ? THEME_TINTS_LIGHT : THEME_TINTS;
    for (var t = 0; t < tints.length; t++) {
      var tint = tints[t];
      if (!ST_TINT) {
        rs.removeProperty(tint[0]);
        continue;
      }
      var mixed = mixHex(tint[1], hex, tint[2]);
      if (mixed) rs.setProperty(tint[0], mixed);
    }
    try { localStorage.setItem(ACCENT_KEY, hex); } catch (e) { /* 隐私模式 */ }
    // 顶栏那排灯的颜色来自各板块自己的 accent（inline --lc），不跟着当前主题走，
    // 否则「点亮谁」就看不出来了 —— 所以这里不再需要刷新圆点颜色。
    if (from) themeSweep(hex, from.x, from.y);
    return true;
  }

  // 首屏立刻套用上次记住的颜色（不等 /api/stations 回来）
  try { applyTheme(localStorage.getItem(ACCENT_KEY) || ''); } catch (e) { /* 忽略 */ }

  function stq(u) {
    if (!u || !STATION_RE.test(u) || u.indexOf('station=') >= 0) return u;
    return u + (u.indexOf('?') >= 0 ? '&' : '?') + 'station=' + encodeURIComponent(ST);
  }

  (function () {
    var native = window.fetch.bind(window);
    window.fetch = function (u, o) {
      return native(typeof u === "string" ? stq(u) : u, o);
    };
  })();

  var VIEWS = ['live', 'multi', 'board', 'recorder', 'broadcast', 'schedule',
               'playlist', 'dynamic', 'weibo', 'dd', 'about', 'settings'];
  var KEY_MUTED = 'xl_muted';
  var KEY_LOOP = 'xl_loop';         // 循环播放：off / one / list / random（见 state.loop）
  /* 播放进度，按板块分键（`xl_pos_<板块 id>` / `xl_plpos_<板块 id>`）。
     切换板块是**整页重载**，不落盘就必然回到「挂钟对应的位置」（用户 2026-11-09 要求保持进度）。 */
  var KEY_POS = 'xl_pos_';
  var KEY_PLPOS = 'xl_plpos_';
  /* 本次**页面加载**对应的板块。⚠️ 不能用 ST：切板块时 applyStationSet 会先把 ST 改掉，
     220ms 后才 reload —— 中间的 pagehide 存进度就会把旧板块的位置写到新板块的键上。 */
  var progressSid = null;
  /* 每板块音量/静音：`xl_vol_<板块 id>` → {v: 0~1, muted: bool}。
     刷新页面（切板块也是整页重载）要接着上次的音量，而不是回到「默认静音 / 100%」。
     ⚠️ 回写开关 volReady 是必须的：applyPlayer 会按 state.muted（默认静音）写一次
     player.muted，那次 volumechange 若在 boot 读存档**之前**落盘，就会把默认值
     盖到存档上 —— 刷新几次之后音量就「自己变回去了」。 */
  var KEY_VOL = 'xl_vol_';
  var volReady = false;
  /* 临时静音：浏览器拦下「带声音的自动播放」时，先静音把画面放出来，
     这一次静音**不写存档**（否则用户重启软件后声音又没了）。 */
  var volQuiet = false;

  var store = {
    get: function (k, d) {
      try {
        var v = localStorage.getItem(k);
        return v === null ? d : JSON.parse(v);
      } catch (e) { return d; }
    },
    set: function (k, v) {
      try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 隐私模式等，忽略 */ }
    }
  };

  /* 线路修复补丁在这里就挂上：首屏选主播页/登录页也可能要播放，等 bind() 太晚。
     脚本是 async=false 的本地资源，加载顺序仍在 app.js 之后、用户点播之前。 */
  applyCdnFix();

  /* 音量存档：键随板块走（与播放进度同一口径，`progressSid` 优先于 ST）。 */
  function volKeyNow() {
    return KEY_VOL + (progressSid || ST);
  }

  function volDefaults() {
    return { v: 1, muted: !!state.mutedDefault };
  }

  /* 读存档。任何异常数据都要能兜底：不是对象 / v 不是数字 / 越界 / muted 缺失。 */
  function volSaved() {
    var d = store.get(volKeyNow(), null);
    if (!d || typeof d !== 'object') return null;
    var v = Number(d.v);
    // v 根本读不懂 = 这份存档不可信（写坏了 / 别的版本写的）：整份丢弃，回默认值，
    // 别只修一半（只修 v 会留下一个「满音量但不静音」的怪状态）。
    if (!isFinite(v)) return null;
    v = Math.min(1, Math.max(0, v));
    // 老数据可能只有 v：0 音量本来就是静音，别读成「音量为 0 但没静音」这种矛盾态
    var m = (typeof d.muted === 'boolean') ? d.muted : (v === 0);
    return { v: v, muted: m };
  }

  /* 音量状态的**唯一落点**：存档（没有就用默认值）→ <video> + state + 三处滑杆。
     ⚠️ 必须同时回写 `state.muted`，不能只改元素：`startLive()`/`applyPlayer()` 都按
     state.muted 重新贴一次静音，state 落后一步的结果就是「拖过音量、切回直播间又没声」。
     ⚠️ 这里是「元素 → state」同步，`volPersist()` 是「元素 → 存档」，两者都不能省。 */
  function volRestore() {
    var s = volSaved() || volDefaults();
    if (!el.player) return s;
    if (el.player.volume !== s.v) el.player.volume = s.v;
    if (el.player.muted !== s.muted) el.player.muted = s.muted;
    state.muted = s.muted;
    if (el.ctrlVol) el.ctrlVol.value = s.muted ? 0 : s.v;
    if (el.setVol) el.setVol.value = s.muted ? 0 : s.v;
    return s;
  }

  function volPersist() {
    if (!el.player) return;
    state.muted = !!el.player.muted;      // 元素是事实来源：拖控制条也要让 state 跟上
    if (!volReady || volQuiet) return;    // 存档未读 / 自动播放被拦时的临时静音，都不写
    store.set(volKeyNow(), {
      v: Math.round((el.player.volume || 0) * 100) / 100,
      muted: !!el.player.muted
    });
  }

  var state = {
    all: [],
    meta: null,
    cats: {},              // 选中分类；空对象 = 全部
    q: '',
    sort: 'date',
    /* 频道时间轴的铺排顺序：seq=最早→最新 / rev=最新→最早 / shuffle=稳定洗牌。
       ⚠️ 与 `sort` 不是一回事：`sort` 只管列表怎么排，这个决定频道按什么顺序往下放。 */
    playOrder: (function () {
      var v = store.get('xl_play_order', 'shuffle');
      return (v === 'seq' || v === 'rev' || v === 'sing') ? v : 'shuffle';
    })(),
    /* 播放选项（v1.9.4）：自动连播 / 循环。
       ⚠️ 必须是**一份**全局状态：录播时间轴、歌单、直播间共用同一个 <video>，
       各存一份必然互相打架（在录播里关掉连播，切到歌单又自己接上了）。 */
    autoNext: store.get('xl_autonext', true),
    loop: (function () {
      var v = store.get(KEY_LOOP, null);
      if (v === 'off' || v === 'one' || v === 'list' || v === 'random') return v;
      /* 旧键 xl_pl_loop（歌单播放器模式那三档）一次性迁移。
         原来的默认 `order`（顺序播完回头）就是现在的「列表循环」，但本次要求
         「循环默认关」，所以 order 一律按 off 处理；one / random 原样带过来。 */
      var old = store.get('xl_pl_loop', null);
      if (old === 'one') return 'one';
      if (old === 'random') return 'random';
      return 'off';
    })(),
    /* 段末被「连播关 / 循环关」拦下时的停播标记（见 boundaryCheck）。
       cyclePos 由 currentTime 推出来，暂停即定住；tick 见到它就整轮返回。 */
    hold: '',
    heldSeg: -1,           // 刚从这个段「继续」过：同段别再停第二次

    page: 1,
    cycle: null,
    drift: 0,              // 相对「直播中」的偏移（秒）
    mutedDefault: store.get(KEY_MUTED, true),
    muted: true,
    segIndex: -1,
    playingKey: null,
    view: 'live',
    horizon: 86400,        // 排片视界（秒）；0 = 整个循环
    skip: store.get('xl_skip', false),      // 跳过空白片段
    /* 自动歌切：开 = 只按 songs.js 的歌段铺排（聊天/空白跳过）；关 = 按分段规则。
       只影响「排期取哪几秒」，不影响播放/暂停/拖动与播放顺序。 */
    songcut: store.get('xl_songcut', false),
    marking: false,
    chapKey: '',                            // 当前片段标识，用于避免每秒重渲染
    clipMode: false,                        // 分段列表进入「多选保存」模式
    clipSel: {},                            // 选中项：cid@start -> 1（跨重渲染保留）
    clipMeta: {},                           // 选中项对应的 bvid/cid/起止/标题
    clipNames: {},                          // cid@start -> 用户给这一段起的名字（空 = 自动）
    clipCovers: [],                         // 最近一批保存结果里的封面候选
    clipCoverOrient: {},                    // 切片名 -> '16x9' | '3x4'（预览按哪种方向看）
    clipCoverPick: {},                      // 切片名 -> 用户点选、尚未确认的候选序号
    clipBusy: false,                        // 正在保存，防重复提交
    qn: store.get('xl_qn', 80),             // 请求的清晰度；B 站会按登录态降级到最高可用
    qnDegraded: false,                      // 本次档位是不是「降级来的」（是的话不写进 xl_qn）
    /* 播放器「设置」面板里的两项（v1.9.11）：镜像 / 画面比例。
       都是纯前端显示变换，记在本机，下次沿用。 */
    qnHint: null,                            // 限流降级时「本片最高可用档」{qn, desc}，画质面板底部那行
    mirror: store.get('xl_mirror', false) === true,
    fit: (function () {
      var v = store.get('xl_fit', 'contain');
      return ['contain', 'fill', 'cover'].indexOf(v) >= 0 ? v : 'contain';
    })(),
    playlistCycle: false,                   // 当前时间轴是不是「借来的歌单」（离开歌单页要还回去）
    media: '',                              // 当前媒体地址
    mediaBase: null,                        // 媒体时间轴上的锚点
    cycleBase: 0,                           // 锚点对应的频道位置
    loadingKey: '',                         // 防止过期的取址结果覆盖新播放
    loading: false,                         // 取流/定位中
    loadingAt: 0,                           // 本次加载开始时刻（用来兜底解除卡住的 loading）
    wantPos: null,                          // 本次加载期望的频道位置（视频就绪前的回退）
    offline: false,                         // 本机服务不可用
    retried: {},                            // 已重试过的单元，避免出错循环
    dashRetried: {},                        // 已「干净重建过一次」的 DASH key（见 fail）
    cycleStale: false,      // 有新清单还没套用到时间轴（softApply 置位，tick 消费）
    /* 正在播的那一支豁免「跳过空白」规则：切换开关时设上，直到真的换到别的一支
       才失效（applyPlayer 跨支时清）。
       做成**持久状态**而不是「重建时传一次」是有原因的：点完开关之后还会有别的
       重建路径 —— 后台抓到新清单（tick 消费 cycleStale）、playProgram 的按需重建 ——
       走的都是同一个 buildCycle。豁免若只对那一次重建有效，后续重建会把当前支
       重新切成片段，画面立刻被拽到别的片段去（用户看到的「连跳几次」就是这个）。 */
    exemptCid: null,
    /* 切分类标签时，正在播的这一支可能被新筛选排除在外。把它「钉」在池子里，
       否则重建出来的段表里根本没有它，画面必然被换掉（用户 2026-11-09 要求
       切标签不动画面）。真的换到别的节目时 applyPlayer 清空；
       硬重建（换板块 / 从头铺）也清空。 */
    pinBvid: null,
    /* 播放器只有一个：歌单借走时间轴、直播间/监控室抢走 <video> 之前，先把录播看到的位置
       记在这里，回来时接上（用户 2026-11-09：切页签不能丢进度）。 */
    replayMemo: null,
    /* 一次性恢复点：下一次**硬**重建之后要接上的位置 {cid, at}，由 rebuildCycle 消费。
       跨板块重载时来自 localStorage（KEY_POS），页签切换时来自 replayMemo。 */
    resume: null,
    aimVer: 0,              // 重瞄序号：加载回调据此判断手里的 anchor 是否已过时
    aimCid: null,           // 最近一次重瞄的是哪一支
    aimPos: null,           // 最近一次重瞄的目标频道坐标
    // 标注：编辑中的分段副本与「改过没」标记（保存成功才写回 window.SEGMENTS）。
    // pendingStart 是「按了 M 记下起点、还没记终点」的那一次。
    segDraft: {}, segDirty: {}, pendingStart: null
  };

  var el = {};

  /* ---------------------------------------------------------- 工具 */

  function now() { return Date.now() / 1000; }

  function fmtClock(sec) {
    sec = Math.max(0, Math.floor(sec));
    var h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
    var mm = (h ? (m < 10 ? '0' : '') + m : m) + ':' + (s < 10 ? '0' : '') + s;
    return h ? h + ':' + mm : mm;
  }

  function fmtDur(sec) {
    return sec >= 3600 ? (sec / 3600).toFixed(1) + 'h' : Math.round(sec / 60) + 'm';
  }

  function fmtNum(n) {
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function pad2(n) { return n < 10 ? '0' + n : '' + n; }

  function hhmm(d) { return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }

  // 「今天 HH:MM」/「昨天 HH:MM」/「M-D HH:MM」：给「最近核对」「上次更新」这类
  // 只想知道新不新的地方用，不带星期与全称日期（那是 dayLabel 的活，太长）。
  function dayStamp(d) {
    var today = new Date();
    var d0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    var dd = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    var diff = Math.round((dd - d0) / 86400000);
    if (diff === 0) return '今天 ' + hhmm(d);
    if (diff === -1) return '昨天 ' + hhmm(d);
    return (d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + hhmm(d);
  }

  var WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  function dayLabel(d) {
    var today = new Date();
    var d0 = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    var dd = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    var diff = Math.round((dd - d0) / 86400000);
    var tail = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + WEEK[d.getDay()];
    if (diff === 0) return '今天 · ' + tail;
    if (diff === 1) return '明天 · ' + tail;
    if (diff === -1) return '昨天 · ' + tail;
    return tail;
  }

  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      var t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }

  function emptyRow(cols, text) {
    return '<tr><td colspan="' + cols + '" class="empty">' + text + '</td></tr>';
  }

  /* ---------------------------------------------------------- 片段 */

  // 人工标注的片段，按 cid 索引（data/segments.js）
  function segmentsOf(cid) {
    var all = window.SEGMENTS || {};
    var list = all[String(cid)];
    return (list && list.length) ? list : null;
  }

  // 开启「跳过空白」且该分P 有标注时，只播标注片段；否则整段照常播
  // segments.js 里写的是 start/end，这里换算成 start/duration 并丢弃非法项
  // exemptCid：这一支不参与本次规则（切换开关时它就是正在播的那支，见 btnSkip）
  // 读的是 state.exemptCid 而**不是调用参数** —— 豁免要跨多次重建一直生效，
  // 否则任何一次后台重建都会把正在播的那一支重新切碎（详见 state 里的注释）。
  /* 「仅播放唱歌」用的时间轴单元：只取**有登记点**的段，并按登记点把段内的
     聊天/空白切掉（一首歌一个单元）。
     - 有 sung.js：每个登记点 = 一首歌的起点，单元从该点开始、到下一个点或段尾结束；
       没有登记点的段（聊天、空白、漏读段）直接跳过。
     - 没有任何登记点：无法区分歌与聊天，只能按整段铺（宁可多放一点，也不整场空）。
     顺序由 buildCycle 统一按发布时间排，这里只负责「选中哪些秒」。 */
  function singUnits(part) {
    var segs = segmentsOf(part.cid);
    if (!segs || !segs.length) return [];
    // 自动歌切给的是**每首歌的起止**，比「登记点铺到下一个登记点」准：
    // 两首之间的聊天不会再被算进前一首。没有 songs.js 的场仍走下面的旧逻辑。
    var songs = (window.SONGS || {})[String(part.cid)] || [];
    if (songs.length) {
      var out0 = [];
      songs.forEach(function (s) {
        var a = Math.max(0, +s.t0 || 0);
        var b = Math.min(part.duration, +s.t1 || 0);
        if (b - a >= 20) out0.push({ start: a, duration: b - a, label: s.name || '' });
      });
      if (out0.length) {
        out0.sort(function (x, y) { return x.start - y.start; });
        return out0;
      }
    }
    var keys = (window.SUNGKEYS || {})[String(part.cid)] || [];
    var out = [];
    segs.slice().sort(function (a, b) { return a.start - b.start; }).forEach(function (s) {
      if (!s || !(s.end > s.start)) return;
      var a0 = Math.max(0, s.start), b0 = Math.min(s.end, part.duration);
      if (b0 - a0 < 20) return;
      if (!keys.length) {
        out.push({ start: a0, duration: b0 - a0, label: s.label || '' });
        return;
      }
      var inside = keys.filter(function (k) { return k >= a0 && k < b0; }).sort(function (x, y) { return x - y; });
      inside.forEach(function (k, i) {
        var nxt = (i + 1 < inside.length) ? inside[i + 1] : b0;
        var d = Math.min(nxt, b0) - Math.max(k, a0);
        if (d >= 20) out.push({ start: Math.max(k, a0), duration: d, label: s.label || '' });
      });
    });
    return out;
  }

  function effectiveUnits(part) {
    if (String(part.cid) === String(state.exemptCid)) {
      return [{ start: 0, duration: part.duration, label: '' }];
    }
    var segs = state.skip ? segmentsOf(part.cid) : null;
    if (!segs) return [{ start: 0, duration: part.duration, label: '' }];
    var units = segs
      .filter(function (s) { return s && typeof s.start === 'number' && s.end > s.start; })
      .sort(function (a, b) { return a.start - b.start; })
      .map(function (s) {
        return {
          start: Math.max(0, Math.min(s.start, part.duration)),
          duration: Math.min(s.end, part.duration) - Math.max(0, s.start),
          label: s.label || ''
        };
      });
    return units.length ? units : [{ start: 0, duration: part.duration, label: '' }];
  }

  /* ---------------------------------------------------------- 时间轴 */

  // 确定性洗牌 + 修复（避免相邻节目同类），保证同一份输入永远得到同一条时间轴
  /* 频道顺序的排序键：只取决于「种子 + bvid」，与列表里有几期无关。
     原来用 mulberry32(seed) 就地洗牌 —— 数组长度一变（新发布了一期回放），
     整个顺序都会重排，于是清单一刷新整条时间轴错位，正在播的画面被扯到别的期去。
     换成稳定键之后，新增一期只是插到它该在的位置，其余期的先后不变，
     刷新时位置也就不会跳。 */
  function cycleKey(bvid, seed) {
    var s = String(seed) + '|' + String(bvid);
    var h = 2166136261 >>> 0;                 // FNV-1a
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return h;
  }

  function buildCycle(programs) {
    var arr, i, j, tmp;
    /* 铺排顺序（用户 2026-11-09 新增）：顺序 = 最早→最新，倒叙 = 最新→最早，
       随机 = 下面那条确定性洗牌。
       ⚠️ 「相邻同类穿插」只在随机时做 —— 顺序/倒叙是用户明确点的时间顺序，
       再拿分类去穿插就等于没听他的。 */
    if (state.playOrder === 'sing') {
      // 只留唱歌场，按发布时间正序 —— 用户明确要「保持原有时间线顺序」
      arr = programs.filter(function (p) { return !!MUSIC_CATS[p.category]; })
        .slice().sort(function (a, b) {
          return (a.pubdate - b.pubdate)
            || (a.bvid === b.bvid ? 0 : (a.bvid < b.bvid ? -1 : 1));
        });
    } else if (state.playOrder === 'seq' || state.playOrder === 'rev') {
      var dir = state.playOrder === 'seq' ? 1 : -1;
      arr = programs.slice().sort(function (a, b) {
        // pubdate 相同（同一天发好几期）时用 bvid 兜底，保证同一份输入永远同一条时间轴
        return (a.pubdate - b.pubdate) * dir
          || (a.bvid === b.bvid ? 0 : (a.bvid < b.bvid ? -dir : dir));
      });
    } else {
      arr = programs.slice().map(function (p) {
        return { p: p, k: cycleKey(p.bvid, CFG.seed) };
      }).sort(function (a, b) {
        return a.k - b.k;
      }).map(function (x) { return x.p; });
      for (i = 1; i < arr.length; i++) {
        if (arr[i].category === arr[i - 1].category) {
          for (j = i + 1; j < arr.length; j++) {
            if (arr[j].category !== arr[i - 1].category) {
              tmp = arr[i]; arr[i] = arr[j]; arr[j] = tmp;
              break;
            }
          }
        }
      }
    }

    var segments = [];
    var acc = 0;
    // 「仅播放唱歌」要有据可依：分段或自动歌切。两样都没有的场，singUnits 会返回空 ——
    // 整场 20 期全是这种场时，时间轴就成 0 秒、页面一片空白（v1.9.13 之前就是这样）。
    // 这里退一步：全空时按整段铺，并提示原因，至少让人能看。
    var singEmpty = state.playOrder === 'sing' && !arr.some(function (p) {
      return p.parts.some(function (part) {
        var cid = String(part.cid);
        return ((window.SEGMENTS || {})[cid] || []).length
          || ((window.SONGS || {})[cid] || []).length;
      });
    });
    arr.forEach(function (p) {
      p.parts.forEach(function (part) {
        /* 自动歌切（v1.9.55）：只对**真的有 songs.js 的那一场**生效 ——
           没有识别结果的场次仍走原规则，否则整条时间轴会凭空少掉这些场。
           「仅播放唱歌」是播放顺序层面的开关（只留唱歌场、按正序），与它各管一段。 */
        var hasSongs = ((window.SONGS || {})[String(part.cid)] || []).length > 0;
        /* 正在播的那一支必须豁免（与「跳过空白」同一套约束）：
           否则一点开关，它就从「整段」被切成「只留歌」，画面当场被扯走。 */
        var exempt = state.songcut && state.exemptCid
          && String(part.cid) === String(state.exemptCid);
        var useSongs = ((state.playOrder === 'sing' && !singEmpty)
          || (state.songcut && hasSongs)) && !exempt;
        (useSongs ? singUnits(part) : effectiveUnits(part)).forEach(function (u) {
          segments.push({
            bvid: p.bvid,
            page: part.page,
            cid: part.cid,
            t0: u.start,                 // 该分P 内的起始秒数
            duration: u.duration,
            label: u.label || '',
            start: acc,                  // 时间轴上的起点
            program: p
          });
          acc += u.duration;
        });
      });
    });
    state.singEmpty = !!singEmpty;
    return { order: arr, segments: segments, total: acc };
  }

  // 频道位置。媒体已加载时以 <video> 的播放位置为准——暂停、缓冲、拖动都会如实反映；
  // 否则回退到挂钟时间。这样进度条与画面永远一致，也不会因为暂停而漂移。
  function cyclePos() {
    var total = state.cycle.total;
    var p;
    if (state.mediaBase !== null && el.player && el.player.readyState > 0) {
      p = state.cycleBase + (el.player.currentTime - state.mediaBase);
    } else if (state.wantPos !== null) {
      p = state.wantPos;          // 视频还没就绪，先用期望位置，避免跳回挂钟造成错位
    } else {
      p = (now() - CFG.epoch) + state.drift;
    }
    p = p % total;
    return p < 0 ? p + total : p;
  }

  function findSeg(pos) {
    var segs = state.cycle.segments;
    for (var i = 0; i < segs.length; i++) {
      if (pos < segs[i].start + segs[i].duration) return i;
    }
    return segs.length - 1;
  }

  function rebuildCycle(soft) {
    // 硬重建 = 从头铺，标签留下的「钉子」一并失效（它只服务于「别打断正在播的这支」）
    if (!soft) state.pinBvid = null;
    var pool = state.all.filter(function (p) {
      // pinBvid：切标签时把正在播、但不属于新标签的那一支留在池子里
      return !Object.keys(state.cats).length || state.cats[p.category]
        || (state.playOrder !== 'sing' && state.pinBvid && p.bvid === state.pinBvid);
    });
    state.cycle = buildCycle(pool);
    // soft：只是后台抓到新清单后换一份，播放中的那一段不能被打断
    // （drift / segIndex / playingKey 保持原样，tick 会自己判断要不要换段）
    if (soft) return;
    state.drift = 0;
    state.segIndex = -1;
    state.playingKey = null;
    state.hold = '';          // 从头铺时间轴：段末停播的标记不再有意义（否则 tick 会永远返回）
    state.heldSeg = -1;
    var want = state.resume;
    state.resume = null;
    // 直播间 / 监控室正占着播放器（或自己拉多路），回放不能来抢
    // （boot 完成时的这次调用尤其关键，否则刚接上去的流会被回放覆盖）。
    // 离开时 resumeReplay() 会重新拉起回放。
    if (state.view === 'broadcast' || state.view === 'multi') return;
    // 恢复点（跨板块重载的第一屏 / 从歌单切回来）：直接接到上次那一支那一秒
    if (want && playFrom(want.cid, want.at)) return;
    if (state.cycle.total > 0) applyPlayer(true);
    else renderIdle();
  }

  /* 录播「现在看到哪一支的第几秒」。没在播、时间轴是借来的歌单、人正待在直播间/监控室，
     都返回 null —— 这几种情况下 state.cycle 不代表录播的当前位置。 */
  function replayPosNow() {
    if (state.view === 'broadcast' || state.view === 'multi') return null;
    var s = currentSeg();
    if (!s || state.playlistCycle || state.mediaBase === null) return null;
    return { cid: String(s.cid), at: +(s.t0 + (cyclePos() - s.start)).toFixed(1) };
  }

  /* 把频道定位到「cid 这支的第 at 秒」并重新起播。
     ⚠️ 必须清 mediaBase / wantPos：它们指的是**旧时间轴**上的坐标，不清就会按旧坐标算位置，
     表现是「接回上次的位置」变成「跳到别处」。 */
  function playFrom(cid, at) {
    var segs = state.cycle && state.cycle.segments;
    if (!segs || !segs.length) return false;
    var seg = null;
    for (var i = 0; i < segs.length; i++) {
      if (String(segs[i].cid) === String(cid)) { seg = segs[i]; break; }
    }
    if (!seg) return false;
    var total = state.cycle.total;
    var t = Math.min(Math.max(+at || 0, 0), Math.max(seg.duration - 0.5, 0));
    state.drift = ((seg.start + t - (now() - CFG.epoch)) % total + total) % total;
    state.mediaBase = null;
    state.wantPos = null;
    state.segIndex = -1;
    state.hold = '';              // 换锚点重播：段末停播标记一并作废
    state.heldSeg = -1;
    state.playingKey = null;
    applyPlayer(true);
    return true;
  }

  /* 进度落盘（按板块分键）。只在真的在播时写 —— 否则会把「挂钟推算的位置」也存进去，
     下次打开就成了「随手存了一个点」。 */
  function saveProgress() {
    var sid = progressSid || ST;
    if (!sid) return;
    if (state.playlistCycle) {
      var s = currentSeg();
      if (s && s.key) {
        store.set(KEY_PLPOS + sid, {
          pl: PL.curId, key: s.key, at: +(cyclePos() - s.start).toFixed(1)
        });
      }
      return;
    }
    var r = replayPosNow();
    if (r) store.set(KEY_POS + sid, r);
  }

  /* 换筛选 / 换播放顺序之后重建时间轴，**但不打断正在播的这一支**
     （用户 2026-11-09：「切换录播标签，不要切换正在播放的视频」）。
     做法与「跳过空白」开关同一套：soft 重建换表，再用 aimCycleAt 把频道锚点
     瞄回同一支的同一秒 —— 媒体不重载、不 seek，画面纹丝不动。
     没在播（首屏还没就绪 / 停在歌单）时照旧从头铺。 */
  function rebuildKeepingCurrent() {
    var cur = (state.cycle && state.cycle.segments && state.segIndex >= 0)
      ? state.cycle.segments[state.segIndex] : null;
    var playing = cur && state.mediaBase !== null && el.player && el.player.readyState > 0;
    if (!playing) { rebuildCycle(); return false; }
    var keepCid = cur.cid;
    var keepAt = cur.t0 + (cyclePos() - cur.start);
    rebuildCycle(true);
    if (aimCycleAt(keepCid, keepAt)) return true;
    // 这一支已经（快要）播到头：别再钉着它，按新表正常换下一支
    rebuildCycle();
    return false;
  }

  /* 播放顺序（顺序 / 倒叙 / 随机）：存起来 + 重建时间轴。
     换的只是「接下来按什么顺序放」，正在播的这一支同样保持不变。 */
  function syncPlayOrder() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-order]'), function (b) {
      b.setAttribute('aria-pressed',
        b.getAttribute('data-order') === state.playOrder ? 'true' : 'false');
    });
  }

  /* 时间轴换了（筛选标签 / 播放顺序）之后，凡是「从 state.cycle 推出来」的界面都要立刻重画。
     ⚠️ 「接下来」那张小表只在 paintNowPlaying 里渲染 —— 不补这一下，切完顺序看到的是
     旧队列，非得点一期新的开始播才刷新（用户 2026-11-09 反馈）。 */
  function refreshCycleViews() {
    var cur = (state.cycle && state.segIndex >= 0)
      ? state.cycle.segments[state.segIndex] : null;
    if (cur) renderNext(cur);
    renderUpNext();
    if (state.view === 'schedule') renderSchedule();
  }

  /* 只读调试出口（与 window.__PALETTE 同理）：验证「仅播放唱歌」时能直接看
     时间轴里到底铺了哪些段，不用靠画面猜。只返回副本，不暴露可变引用。 */
  window.__RR = {
    cycle: function () {
      var c = state.cycle || { total: 0, segments: [] };
      return {
        order: state.playOrder, total: c.total,
        segments: (c.segments || []).map(function (s) {
          return { bvid: s.bvid, cid: s.cid, page: s.page,
                   title: s.program && s.program.title,
                   category: s.program && s.program.category,
                   start: s.start, t0: s.t0, duration: s.duration, label: s.label };
        })
      };
    }
  };

  function setPlayOrder(v) {
    if (v !== 'seq' && v !== 'rev' && v !== 'shuffle' && v !== 'sing') return;
    if (v === state.playOrder) return;
    state.playOrder = v;
    store.set('xl_play_order', v);
    syncPlayOrder();
    rebuildKeepingCurrent();
    refreshCycleViews();
    if (v === 'sing' && state.singEmpty) {
      pvToast('这些场还没有分段或歌切，「仅播放唱歌」暂按整段播放');
    }
  }

  /* 把频道位置重新瞄到「cid 这支的第 at 秒」，**一个字节都不动播放器**。
     段表长度变了（跳过空白会把空档从时间轴上剪掉），同一个坐标在新表里会落到
     别的节目上去 —— 切换开关后不重瞄，画面就会被拽到另一支。
     返回是否命中：找不到对应单元时调用方维持原状即可。 */
  function aimCycleAt(cid, at) {
    var segs = state.cycle.segments;
    var total = state.cycle.total;
    var wrap = function (v) { return ((v % total) + total) % total; };
    var mine = [], k;
    for (k = 0; k < segs.length; k++) {
      if (String(segs[k].cid) === String(cid)) mine.push(k);
    }
    if (!mine.length) return false;
    var endMost = 0;
    mine.forEach(function (ix) {
      endMost = Math.max(endMost, segs[ix].t0 + segs[ix].duration);
    });
    /* 这一支已经（快要）播到头了 —— 别再把它钉回来。
       媒体播完 currentTime 就停在 duration 上，cyclePos 随之不再前进；如果这时还把
       位置瞄回「段尾前一点点」，那就是「永远换不到下一支」的死循环。
       差不到一秒就要过去的内容也犯不着保，这里一律认定该换了。 */
    if (at >= endMost - 1) return false;

    var pick = -1, t = at, s;
    for (k = 0; k < mine.length; k++) {
      s = segs[mine[k]];
      if (at >= s.t0 && at < s.t0 + s.duration) { pick = mine[k]; t = at; break; }
    }
    if (pick < 0) {
      /* 落在两个片段之间的空隙（清单刷新、段表重算都会这样）：
         贴到最近的那一段，至少画面还是这一支 —— 比跳到别的节目好得多。 */
      for (k = 0; k < mine.length; k++) {
        s = segs[mine[k]];
        if (at < s.t0) { pick = mine[k]; t = s.t0; break; }
        pick = mine[k];
        t = Math.max(s.t0, s.t0 + s.duration - 0.25);
      }
    }
    var pos = segs[pick].start + (t - segs[pick].t0);
    // 已经在播：只挪 cycleBase（cyclePos 用它算位置），currentTime 原封不动。
    // 还没就绪：改 wantPos，让它成为加载完成后的落点。
    if (state.mediaBase !== null && el.player && el.player.readyState > 0) {
      state.cycleBase = wrap(pos - (el.player.currentTime - state.mediaBase));
    } else {
      state.wantPos = wrap(pos);
      state.cycleBase = wrap(pos);
    }
    state.segIndex = pick;   // 不让 tick 把它当成「换段了」而去重载
    // 记下这次重瞄：正在天上飞的加载回调要用它纠正自己手里的旧坐标（见 rebaseByAim）
    state.aimVer++;
    state.aimCid = segs[pick].cid;
    state.aimPos = wrap(pos);
    return true;
  }

  /* 取流请求在天上飞的时候（几百毫秒到几秒），用户可以随时点「跳过空白」把频道
     重瞄到别处。回调落地时若还按请求发出那一刻算的 anchor 去写 cycleBase，
     就等于把画面又拽回旧坐标 —— 实测表现为「点一下跳两三次」。
     所以调用者在发起加载时快照一下 aimVer，回调里发现变了就改用最新重瞄结果。 */
  function rebaseByAim(seg, base, aimVer0) {
    return (state.aimVer !== aimVer0 && state.aimPos !== null
            && String(state.aimCid) === String(seg.cid)) ? state.aimPos : base;
  }

  /* ---------------------------------------------------------- 播放器 */

  function b64url(s) {
    return btoa(unescape(encodeURIComponent(s)))
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function setQualityList(list, cur) {
    if (!list || !list.length) return;
    el.quality.disabled = false;      // 直播间里会被占位禁用，回放取到档位时要恢复
    el.quality.innerHTML = list.map(function (q) {
      return '<option value="' + q.qn + '"' + (q.qn === cur ? ' selected' : '') + '>'
        + q.desc + '</option>';
    }).join('');
    // 自定义面板只是这棵 option 的渲染结果：列表变了就重画（见 renderQnList）
    renderQnList();
    syncQnLabel();
  }

  /* 「可选 1080P60」提示（v1.0.27 在顶栏，v1.9.12 顶栏清空后并进画质面板）。

     为什么要有它：清晰度是**记在本地**的（`xl_qn`），而限流降级时下拉只列到 480P ——
     用户在那时选一次「最高可用」就会被永久记住，等限流解除后画面仍停在 480P，
     看起来像「一直被限」。所以当前请求档位低于**本片可用最高档**时，在画质面板底部
     多一行可点的「可选 XXXP」，点了直接切过去。传 null 收起。 */
  function showQnHint(top) {
    state.qnHint = top ? { qn: top.qn, desc: top.desc } : null;
    if (el.qnList) renderQnList();      // 面板没开也重画，下次打开就是新的
  }

  // MP4（durl）通道：实现简单，但**封顶 720P**，只作为 DASH 失败时的兜底。
  function loadMediaMp4(seg, seekTo, anchor) {
    if (state.offline) return;
    var key = seg.bvid + '#' + seg.page + '#' + state.qn;
    var aim0 = state.aimVer;                // 见 rebaseByAim：回调要认得出期间的重新瞄准
    state.loadingKey = key;
    state.loading = true;
    state.loadingAt = Date.now();
    fetch('/api/playurl?bvid=' + encodeURIComponent(seg.bvid)
          + '&cid=' + seg.cid + '&qn=' + state.qn)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (state.loadingKey !== key) return;          // 期间又切走了，丢弃这次结果
        if (d.error) {
          state.loading = false;
          el.npMeta.textContent = '播放地址获取失败：' + d.error;
          netFail();
          return;
        }
        state.qn = d.quality;                          // B 站实际下发的清晰度
        setQualityList(d.accept, d.quality);
        state.media = d.media;
        var total = state.cycle.total;
        var base = (anchor === undefined || anchor === null)
          ? (((now() - CFG.epoch) + state.drift) % total + total) % total
          : ((anchor % total) + total) % total;
        base = rebaseByAim(seg, base, aim0);
        state.cycleBase = base;
        state.mediaBase = seekTo;
        state.wantPos = base;
        el.player.muted = state.muted;
        // 用 media fragment 让浏览器「加载时就定位」，比事后 seek 可靠得多
        el.player.src = '/api/stream?u=' + b64url(d.media)
          + '#t=' + Math.max(0, Math.floor(seekTo));
        // 先定位、等 seek 真正完成再播：否则 play() 会被随后的 seek 打断，
        // 表现为「切完清晰度停在 0 秒不动」。
        var done = false;
        var finish = function () {
          if (done) return;
          done = true;
          state.loading = false;
          el.player.play().catch(function () { /* 浏览器可能要求手势 */ });
        };
        var onReady = function () {
          el.player.removeEventListener('loadedmetadata', onReady);
          try { el.player.currentTime = seekTo; } catch (e) { /* 忽略 */ }
          el.player.addEventListener('seeked', function onSeeked() {
            el.player.removeEventListener('seeked', onSeeked);
            finish();
          });
          setTimeout(finish, 4000);        // 兜底：seeked 没来也要能播
        };
        el.player.addEventListener('loadedmetadata', onReady);
        setTimeout(function () { state.loading = false; }, 10000);   // 兜底，别卡死
      })
      .catch(function (e) {
        state.loading = false;
        el.npMeta.textContent = '取播放地址出错：' + e.message;
        netFail();
      });
  }

  var dashPlayer = null;

  function destroyDash() {
    if (dashPlayer) {
      // 只 reset 是不够的：dash.js 还会在 <video> 上留着 MediaSource 与事件监听，
      // 紧接着再 create 一个实例去 attach 同一个元素，就会报错并触发
      // 「DASH 不可用，已退回 MP4 通道」—— 连续点两次播放正好踩这个。
      try { dashPlayer.reset(); } catch (e) { /* 忽略 */ }
      try { dashPlayer.detachMediaElement(); } catch (e) { /* 忽略 */ }
      try { dashPlayer.destroy(); } catch (e) { /* v4 才有，没有就算了 */ }
      dashPlayer = null;
    }
    // 这里**不要**再 removeAttribute('src') + load()：dash.js 的
    // detachMediaElement() 自己就会清掉旧 MediaSource，我们再插一手 load()
    // 会与紧随其后的 attachSource 抢同一个元素 —— 表现就是「概率性地 DASH 不可用」。
  }

  // 播放：优先 DASH（1080P 只存在于 DASH 通道），失败再退回 MP4。
  var prefetched = {};

  // 提前把下一段的 MPD 拉热（服务端会缓存）：切段时省掉一次 B站往返（实测约 140ms）。
  // 只预热「下一段」——当前段正在被 dash.js 取，重复请求反而多走一趟 B站。
  function prefetchSegment(seg) {
    if (!seg || typeof dashjs === 'undefined' || state.offline) return;
    var key = seg.bvid + '#' + seg.page + '#' + state.qn;
    if (prefetched[key]) return;
    prefetched[key] = 1;
    fetch('/api/dash?bvid=' + encodeURIComponent(seg.bvid) + '&cid=' + seg.cid
          + '&qn=' + state.qn).catch(function () { /* 预取出错无所谓 */ });
    fetch('/api/dashinfo?bvid=' + encodeURIComponent(seg.bvid) + '&cid=' + seg.cid)
      .catch(function () { /* 同上 */ });
  }

  function loadMedia(seg, seekTo, anchor) {
    if (state.offline) return;
    var key = seg.bvid + '#' + seg.page + '#' + state.qn;
    // 同一期刚开始加载就别推倒重来 —— 用户「点了没反应，再点一次」很常见，
    // 而重建一次 dash.js 既慢又容易失败（见 destroyDash 里的注释）。
    // 但只挡 2.5 秒：再久还卡着说明那一次没成，得让用户能重试。
    if (state.loadingKey === key && state.loading && dashPlayer
        && (Date.now() - (state.loadingAt || 0)) < 2500) return;
    state.loadingKey = key;
    state.loading = true;
    state.loadingAt = Date.now();
    delete state.dashRetried[key];          // 新一轮加载：重试额度重置（按 key 记会永久生效）
    var aim0 = state.aimVer;                // 见 rebaseByAim：回调要认得出期间的重新瞄准

    var total = state.cycle.total;
    var base = (anchor === undefined || anchor === null)
      ? (((now() - CFG.epoch) + state.drift) % total + total) % total
      : ((anchor % total) + total) % total;

    // 清晰度阶梯：只有 DASH 接口才知道有没有 1080P
    fetch('/api/dashinfo?bvid=' + encodeURIComponent(seg.bvid) + '&cid=' + seg.cid)
      .then(function (r) { return r.json(); })
      .then(function (info) {
        if (!info || !info.accept || !info.accept.length) return;
        var cur = 0, top = info.accept[0];
        info.accept.forEach(function (x) {
          if (x.qn <= state.qn && x.qn > cur) cur = x.qn;
          if (x.qn > top.qn) top = x;
        });
        setQualityList(info.accept, cur || info.accept[0].qn);
        // 降级时（限流 412 / 缓存兜底，info.warn 非空）这批档位**不是真实上限**：
        // 此刻用户选的档位只当临时用、不写进长期记忆，否则限流解除后会被 480P 钉住
        // —— 跟 v1.0.13 修的是同一个坑，只是那次在后端缓存、这次在 UI 记忆。
        state.qnDegraded = !!info.warn;
        showQnHint(top.qn > state.qn ? top : null);
      }).catch(function () { /* 忽略，不影响播放 */ });

    if (typeof dashjs === 'undefined') { loadMediaMp4(seg, seekTo, base); return; }

    destroyDash();
    var mpd = '/api/dash?bvid=' + encodeURIComponent(seg.bvid)
            + '&cid=' + seg.cid + '&qn=' + state.qn;

    function ok() {
      state.cycleBase = rebaseByAim(seg, base, aim0);
      state.mediaBase = seekTo;
      state.wantPos = state.cycleBase;
      el.player.muted = state.muted;
      try { el.player.currentTime = seekTo; } catch (e) { /* 忽略 */ }
      el.player.play().catch(function () { /* 浏览器可能要求手势 */ });
      state.loading = false;
    }

    /* 失败分两级：先**干净重建重试一次**，仍失败才降级到 MP4。
       原来一次失败就直接降级，代价很不对称 —— 一次偶发（实例与元素抢用、
       单个分片超时、首屏自动起播正被用户点击打断）就让这一期永久停在 720P，
       而重建一次的代价只有几百毫秒。
       错误码一并写进提示：它是区分「偶发」与「确定性拒绝」的唯一线索。 */
    function fail(code) {
      if (!state.dashRetried[key]) {
        state.dashRetried[key] = 1;
        destroyDash();
        setTimeout(function () {
          if (state.loadingKey !== key) return;   // 这期间用户已经换了别的
          start();
        }, 150);
        return;
      }
      state.loading = false;
      el.npMeta.textContent = 'DASH 不可用' + (code ? '（code ' + code + '）' : '')
        + '，已退回 MP4 通道（最高 720P）';
      // 出错的实例必须销毁：它仍 attach 在 <video> 上，
      // 会和紧接着设上的 MP4 src 抢同一个元素（残余的 appendBuffer 会打乱原生播放）。
      destroyDash();
      loadMediaMp4(seg, seekTo, base);
    }

    function start() {
      dashPlayer = dashjs.MediaPlayer().create();
      // 只留这个版本真正认得的项：stableBufferTime（v3 的名字）在本包的 dash.js 里
      // 已不存在，dash.js 会每次创建播放器都打一条 console.error 并忽略它。
      // 缓冲区目标不在这里改 —— 当前 v4 默认（长片 60 秒）比原先写的 12 秒更抗网络抖动。
      dashPlayer.updateSettings({
        debug: { logLevel: dashjs.Debug.LOG_LEVEL_NONE },
        streaming: { buffer: { fastSwitchEnabled: false } }
        // 试过把 abr.initialBitrate 设成最低档来「快速起播」：档位确实降下来了
        // （视频尺寸先 640x360 再升到 1920x1080），但 playing 反而从 389ms 拖到 722ms ——
        // dash.js 起播后立刻升档，把出画时间推后了。实测有害，故不设。
        // 服务端 mpd 里仍然写整条阶梯：它的价值在**网络变差时 ABR 能降档**，而不是起播。
      });
      // 回调要认实例：被销毁的旧实例也会把这两个事件抛出来，
      // 光比 loadingKey 挡不住「连续点两次、key 恰好相同」的情况。
      var mine = dashPlayer;
      var stale = function () { return state.loadingKey !== key || dashPlayer !== mine; };
      dashPlayer.on(dashjs.MediaPlayer.events.STREAM_INITIALIZED, function () {
        if (stale()) return;
        ok();
      });
      dashPlayer.on(dashjs.MediaPlayer.events.ERROR, function (e) {
        if (stale()) return;
        fail(e && e.error ? e.error.code : 0);
      });
      try {
        dashPlayer.initialize(el.player, mpd, false);
      } catch (e) {
        fail(0);
      }
    }

    start();
    setTimeout(function () { if (state.loadingKey === key) state.loading = false; }, 15000);
  }

  function applyPlayer(force) {
    // 直播间 / 监控室都不放回放：前者用同一个 <video> 放直播流，后者自己拉 4 路。
    // 这里是唯一的咽喉 —— 扫码登录成功、切回标签页（visibilitychange）、
    // 播放出错后的重试定时器、退出登录、点列表换歌，都会绕到这儿来，
    // 不在这里拦，这两个页就会被换成回放画面、声音还会叠在一起。
    // 离开时 resumeReplay() 是在 state.view 已经切走之后调用的，所以正常恢复不受影响。
    if (state.view === 'broadcast' || state.view === 'multi') return;
    if (!state.cycle || !state.cycle.segments.length) return;
    // 强制重新取流（换期 / 恢复播放 / 换清晰度）：段末停播的标记随之作废，
    // 否则 tick 会因为 hold 一直返回，画面标题停在上一支、声音已经播到下一支。
    if (force) { state.hold = ''; state.heldSeg = -1; }

    var pos = cyclePos();
    var i = findSeg(pos);
    var seg = state.cycle.segments[i];
    var offset = pos - seg.start;
    var key = seg.bvid + '#' + seg.page;
    // 切标签时钉住的那一支：一旦真的换到别的节目就失效（它可能不在当前筛选里）
    if (state.pinBvid && seg.bvid !== state.pinBvid) state.pinBvid = null;

    /* 同一分P 内的段切换（分段切细之后很常见）不需要换媒体：
       媒体地址、清晰度、整条时间轴都没变，重新取流等于白白再等一次
       「B 站接口 + 首片缓冲」，用户感觉到的就是「切一下卡一下」。
       只有跨分P（bvid/page 变了）或媒体根本没就绪时才真的要重新加载。 */
    var samePart = !force && key === state.playingKey && state.mediaBase !== null
      && el.player && el.player.readyState > 0;
    if (samePart) {
      var want = seg.t0 + offset;
      var cur = el.player.currentTime;
      // 只处理「要往前跳」的情形：段与段之间有空隙（跳过空白切出来的那些）时
      // 跳到新段的起点。无缝衔接就什么都不做 —— 视频一直在播同一支，本来就没断。
      // 不处理「往后退」：那通常是别的调用者（切标签页、用户自己拖过进度条）
      // 造成的，擅自 seek 反而会把用户拽回去。
      if (want > cur + 1.5) {
        try { el.player.currentTime = want; } catch (e) { /* 忽略 */ }
        state.mediaBase = want;
        state.cycleBase = pos;
      }
    } else if (force || key !== state.playingKey) {
      /* 换了分P（不是同一支内的片段切换）—— 那支「豁免」也随之到期：
         下一支开始按新的开关规则播。段表里其他支本来就是按规则铺好的，
         所以这里不必重建。 */
      if (String(seg.cid) !== String(state.exemptCid)) state.exemptCid = null;
      state.playingKey = key;
      loadMedia(seg, seg.t0 + offset);
    }
    state.segIndex = i;
    paintNowPlaying(seg, offset);
    markPlayingRow(seg.bvid);
  }

  /* ---------------------------------------------------------- 分P 选择（v1.9.46）

     回放有三种「分P」来源：频道页主播放器、播放页的音乐模式（同一支视频、另一套控制条）、
     以及节目单。这里只做**同一个面板**，两个入口都指向它：
       · `#btn-parts` 在播放器控制条上（频道页可见）
       · `#mv-parts` 在播放页 mv 控制条上（音乐模式会把 .pv-ctrl 整条隐藏，所以必须有第二个入口）
     面板本身挂在 `#player-box` 上，两种模式都能弹出来。 */
  function partsNow() {
    var segs = state.cycle && state.cycle.segments;
    var seg = (segs && state.segIndex >= 0) ? segs[state.segIndex] : null;
    if (!seg || !seg.program) return null;
    var parts = seg.program.parts || [];
    if (parts.length < 2) return null;          // 单P 视频不给按钮，免得占地方
    return { seg: seg, parts: parts, page: seg.page };
  }

  function partsRender() {
    var cur = partsNow();
    var wrap = document.getElementById('parts-wrap');
    var mv = document.getElementById('mv-parts');
    var panel = document.getElementById('parts-panel');
    var list = document.getElementById('parts-list');
    var btn = document.getElementById('btn-parts');
    var show = !!cur && state.view !== 'broadcast';
    if (wrap) wrap.hidden = !show;
    if (mv) mv.hidden = !show;
    if (!show) {
      if (panel) panel.hidden = true;
      return;
    }
    var label = '分P ' + cur.page + '/' + cur.parts.length;
    if (btn) btn.textContent = label;
    if (mv) mv.textContent = label;
    // ⚠️ 不要用 `!panel.hidden` 当条件：partsToggle 会先渲染再显示，
    //    那时面板还是 hidden 的，列表就永远是空的（v1.9.46 首版就踩了）。
    if (list) {
      list.innerHTML = cur.parts.map(function (p) {
        var on = Number(p.page) === Number(cur.page);
        return '<li><button type="button" class="qn-item' + (on ? ' on' : '')
          + '" data-part-cid="' + esc(p.cid) + '"' + (on ? ' aria-current="true"' : '') + '>'
          + '<span>第 ' + esc(p.page) + ' 集 · ' + esc(p.part) + '</span>'
          + '<em>' + fmtClock(p.duration) + '</em></button></li>';
      }).join('');
      var onEl = list.querySelector('.qn-item.on');
      if (onEl && onEl.scrollIntoView) onEl.scrollIntoView({ block: 'nearest' });
    }
  }

  function partsToggle(force) {
    var panel = document.getElementById('parts-panel');
    if (!panel || !partsNow()) return;
    var want = (force === undefined) ? panel.hidden : !!force;
    if (want) partsRender();
    panel.hidden = !want;
    ['btn-parts', 'mv-parts'].forEach(function (id) {
      var b = document.getElementById(id);
      if (b) b.setAttribute('aria-expanded', String(want));
    });
  }

  /* 切分P = 把播放锚点挪到该分P 的开头（playFrom 会重算 drift 并强制重取流）。 */
  function playPart(cid) {
    if (!playFrom(cid, 0)) {
      pvToast('这个分P 不在当前筛选里，换成「整个循环」再试');
      return;
    }
    partsToggle(false);
  }

  function bindParts() {
    var b1 = document.getElementById('btn-parts');
    if (b1) b1.addEventListener('click', function (e) { e.stopPropagation(); partsToggle(); });
    var b2 = document.getElementById('mv-parts');
    if (b2) b2.addEventListener('click', function (e) { e.stopPropagation(); partsToggle(); });
    var list = document.getElementById('parts-list');
    if (list) list.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-part-cid]') : null;
      if (b) playPart(b.getAttribute('data-part-cid'));
    });
    document.addEventListener('click', function (e) {
      var panel = document.getElementById('parts-panel');
      if (!panel || panel.hidden) return;
      if (e.target.closest && e.target.closest('#parts-panel, #btn-parts, #mv-parts')) return;
      partsToggle(false);
    });
  }

  function paintNowPlaying(seg, offset) {
    var p = seg.program;
    el.npCat.textContent = p.category + ' · ' + p.date;
    el.npTitle.textContent = p.title + (p.parts.length > 1
      ? '（分P ' + seg.page + ' / ' + p.parts.length + '）' : '');
    el.pvTitle.textContent = p.title + (p.parts.length > 1 ? '（分P ' + seg.page + '）' : '');
    el.npMeta.textContent = (seg.label ? '片段「' + seg.label + '」 · ' : '')
      + '共 ' + p.parts.length + ' 个分P · '
      + fmtDur(p.duration) + ' · 弹幕 ' + fmtNum(p.dm_total)
      + ' · 播放 ' + fmtNum(p.view);
    el.npBar.style.width = Math.min(100, offset / seg.duration * 100) + '%';
    el.npPos.textContent = fmtClock(offset);
    el.npDur.textContent = fmtClock(seg.duration);
    el.liveBadge.textContent = state.drift === 0 ? '直播中' : '单集播放';
    el.liveBadge.className = 'badge' + (state.drift === 0 ? '' : ' off');
    renderNext(seg);
    renderChapters();
    renderUpNext();
    partsRender();                 // 分P 按钮文案 + 面板选中态跟着当前段走
    state.chapKey = seg.bvid + '#' + seg.page + '#' + chapterIndexNow();
  }

  function renderNext(current) {
    if (!state.cycle || !state.cycle.segments.length) return;
    var segs = state.cycle.segments;
    var seen = {};
    var out = [];
    var i = current ? state.segIndex : 0;

    if (current) seen[current.bvid] = 1;
    for (var k = i + 1; k < segs.length + i && out.length < 3; k++) {
      var s = segs[k % segs.length];
      if (seen[s.bvid]) continue;
      seen[s.bvid] = 1;
      out.push(s.program);
    }

    el.upnext.innerHTML = out.map(function (p) {
      return '<li>' + esc(p.title) + ' <span>· ' + fmtDur(p.duration)
        + ' · ' + p.category + '</span></li>';
    }).join('') || '<li>—</li>';
  }

  function markPlayingRow(bvid) {
    var rows = el.rows.querySelectorAll('tr');
    for (var i = 0; i < rows.length; i++) {
      rows[i].className = rows[i].getAttribute('data-bvid') === bvid ? 'playing' : '';
    }
    // 歌单页也有一份列表，同样要高亮当前这首。
    // ⚠️ 用 classList.toggle 而不是盖 className：那些行还挂着「勾选中」的类。
    var pl = document.getElementById('pl-rows');
    if (pl) {
      var pr = pl.querySelectorAll('tr[data-bvid]');
      for (var j = 0; j < pr.length; j++) {
        pr[j].classList.toggle('playing', pr[j].getAttribute('data-bvid') === bvid);
      }
    }
  }

  function renderIdle() {
    el.npCat.textContent = '—';
    if (state.playOrder === 'sing') {
      el.npTitle.textContent = '没有已标记的唱歌分段';
      el.npMeta.textContent = '可切回「顺序播放」，或先在「标注」里给唱歌段做分段';
    } else {
      el.npTitle.textContent = '当前筛选下没有可播放内容';
      el.npMeta.textContent = '请至少选择一个分类';
    }
    el.npBar.style.width = '0%';
    el.npPos.textContent = '--:--';
    el.npDur.textContent = '--:--';
    el.player.removeAttribute('src');
  }

  /* ---------------------------------------------------------- 列表 */

  // 缩略图一律经本机代理取：部分网络下浏览器直连 i2.hdslb.com 会失败。
  // 尺寸用更小的变体，配合 srcset 让浏览器按设备像素比自选。
  // 取图失败要看得见：出网不通时缩略图和视频会同时失效，光靠「空白图 + 点不动」无从判断。
  // 个别地址失效是常事，累计到 3 次才提示，避免误报。
  var netFails = 0;

  function netFail() {
    netFails++;
    if (!el.netAlert || netFails < 3 || !el.netAlert.hidden) return;
    el.netAlert.hidden = false;
    el.netAlert.innerHTML = '<div><b>连不上 B 站</b>：缩略图与视频都取不到。'
      + '最常见的原因是本机开了系统代理、但代理程序没运行 —— 关掉代理后重试。</div>'
      + '<button class="btn ghost retry" id="net-retry">重新载入</button>';
    document.getElementById('net-retry').onclick = function () { location.reload(); };
  }

  function thumbSrc(p, size) {
    // size 是完整后缀（如 '240w_150h_1c.webp'），与主列表调用约定一致
    return '/api/img?u=' + b64url(p.thumb.replace('@320w_200h_1c.webp', '@' + size));
  }

  /* 列表里的「这条是谁的」小色点。只在混合播放时出现 ——
     单选/主站时界面保持原样，一个字都不多。 */
  function stMark(p) {
    if (!isMixed() || !p._short) return '';
    return '<span class="st-mark" style="--lc:' + esc(p._accent || '#8a8a95')
      + '" title="来自 ' + esc(p._short) + '"></span>';
  }

  function programRow(p) {
    return '<tr data-bvid="' + p.bvid + '">'
      + '<td class="col-title"><div class="cell-title">'
      + '<img loading="lazy" decoding="async" alt="" '
             + 'src="' + esc(thumbSrc(p, '160w_100h_1c.webp')) + '" '
             + 'srcset="' + esc(thumbSrc(p, '160w_100h_1c.webp')) + ' 1x, '
             + esc(thumbSrc(p, '240w_150h_1c.webp')) + ' 1.5x, '
             + esc(thumbSrc(p, '320w_200h_1c.webp')) + ' 2x">'
      + '<div class="tt"><span class="n">' + stMark(p) + esc(p.title) + '</span>'
      + '<span class="d">' + p.date + ' · ' + p.parts.length + ' 个分P</span></div>'
      + '</div></td>'
      + '<td class="col-cat"><span class="tag t-' + p.category + '">' + p.category + '</span></td>'
      + '<td class="col-dur mono">' + fmtDur(p.duration) + '</td>'
      + '<td class="col-dm mono">' + fmtNum(p.dm_total) + '</td>'
      + '<td class="col-act"><button class="play-btn" data-play="' + p.bvid + '">播放</button></td>'
      + '</tr>';
  }

  function filtered() {
    var q = state.q.toLowerCase();
    var list = state.all.filter(function (p) {
      // 混合播放时可以从提示条里挑一位单独看（列表按时间倒序，某位可能排得靠后）
      if (state.onlySrc && p._sid !== state.onlySrc) return false;
      if (Object.keys(state.cats).length && !state.cats[p.category]) return false;
      if (q && (p.title + ' ' + p.date + ' ' + p.category).toLowerCase().indexOf(q) < 0) return false;
      return true;
    });
    list.sort(state.sort === 'score'
      ? function (a, b) { return b.score - a.score || b.pubdate - a.pubdate; }
      : state.sort === 'date-asc'
        ? function (a, b) { return a.pubdate - b.pubdate; }
        : function (a, b) { return b.pubdate - a.pubdate; });
    return list;
  }

  function renderList() {
    renderMixedNote();          // 提示条里的「共 N 个节目」跟着清单走
    var list = filtered();
    var pages = Math.max(1, Math.ceil(list.length / CFG.pageSize));
    if (state.page > pages) state.page = pages;

    var start = (state.page - 1) * CFG.pageSize;
    var slice = list.slice(start, start + CFG.pageSize);

    el.rows.innerHTML = slice.length
      ? slice.map(programRow).join('')
      : emptyRow(5, '没有匹配的节目');

    var parts = list.reduce(function (n, p) { return n + p.parts.length; }, 0);
    var hours = list.reduce(function (n, p) { return n + p.duration; }, 0) / 3600;
    el.stat.innerHTML = '共 <b>' + list.length + '</b> 个节目 · <b>' + parts
      + '</b> 个片段 · <b>' + hours.toFixed(1) + '</b> 小时';
    el.pageInfo.textContent = state.page + ' / ' + pages;
    el.prev.disabled = state.page <= 1;
    el.next.disabled = state.page >= pages;

    if (state.segIndex >= 0 && state.cycle.segments.length) {
      markPlayingRow(state.cycle.segments[state.segIndex].bvid);
    }
  }

  /* ------------------------------------------------------ 24 小时频道视图 */

  function renderSchedule() {
    if (!state.cycle || !state.cycle.segments.length) {
      el.schRows.innerHTML = emptyRow(5, '当前筛选下没有可播放内容');
      el.schStat.textContent = '—';
      return;
    }

    var segs = state.cycle.segments;
    var n = segs.length;
    var pos = cyclePos();
    var i = findSeg(pos);
    var t0 = now();
    var cur = segs[i];
    var elapsed = pos - cur.start;

    var rows = [{ seg: cur, start: t0 - elapsed, live: true }];
    var horizon = state.horizon || state.cycle.total;
    var covered = 0;
    var k = i;

    while (rows.length < n && covered < horizon) {
      k = (k + 1) % n;
      var s = segs[k];
      rows.push({ seg: s, start: t0 - elapsed + cur.duration + covered, live: false });
      covered += s.duration;
    }

    var html = '';
    var lastDay = '';
    rows.forEach(function (r) {
      var d = new Date(r.start * 1000);
      var day = d.getFullYear() + '/' + d.getMonth() + '/' + d.getDate();
      if (day !== lastDay) {
        lastDay = day;
        html += '<tr class="day-row"><td colspan="5">' + dayLabel(d) + '</td></tr>';
      }
      var p = r.seg.program;
      var partNote = p.parts.length > 1 ? ' · 分P ' + r.seg.page + '/' + p.parts.length : '';
      /* 「直播中 · 剩 14:58」原来用一句话写，96px 的时间列放不下、被折成两三行
         （12px 时实测需要 ~111px）。改成「状态点 + 剩 mm:ss」：点表示正在播，
         文字只剩倒计时，一行放得下，也不用再读一遍「直播中」三个字。 */
      var timeCell = r.live
        ? '<span class="time-cell">' + hhmm(d)
            + '<small class="tc-live"><i class="tc-dot" aria-hidden="true"></i>剩 '
            + fmtClock(r.seg.duration - (t0 - r.start)) + '</small></span>'
        : '<span class="time-cell">' + hhmm(d) + '</span>';
      html += '<tr class="' + (r.live ? 'live-row' : '') + '" data-bvid="' + p.bvid + '">'
        + '<td class="col-time">' + timeCell + '</td>'
        + '<td class="col-title"><div class="cell-title">'
        + '<div class="tt"><span class="n">' + stMark(p) + esc(p.title) + '</span>'
        + '<span class="d">' + p.date + partNote + '</span></div>'
        + '</div></td>'
        + '<td class="col-cat"><span class="tag t-' + p.category + '">' + p.category + '</span></td>'
        + '<td class="col-dur mono">' + fmtDur(r.seg.duration) + '</td>'
        + '<td class="col-act"><button class="play-btn" data-play="' + p.bvid + '">播放</button></td>'
        + '</tr>';
    });
    el.schRows.innerHTML = html;

    var span = rows.reduce(function (n2, r) { return n2 + r.seg.duration; }, 0);
    el.schStat.innerHTML = '共 <b>' + rows.length + '</b> 场 · 覆盖 <b>'
      + (span / 3600).toFixed(1) + '</b> 小时 · 时间轴循环长度 <b>'
      + (state.cycle.total / 3600).toFixed(1) + '</b> 小时';
  }

  /* 「分类」板块已于 v1.0.33 按用户要求移除（导航页 + 卡片墙 + 表格）。
     ⚠️ 注意：**分类机制本身还在，别一起删** —— `state.cats` 仍是频道排期池的筛选条件
     （`rebuildCycle` 用它决定在哪些类型里循环，频道页的分类 chips 也依赖它），
     `CAT_ORDER` 与 `tools/overrides.json` 打标链同样保留。
     移除的只是那个「按类型浏览」的只读仪表盘；想知道某类有多少条，频道页的分类 chips 上带着计数。 */

  /* ---------------------------------------------------------- 关于视图 */

  function block(title, html) {
    return '<div class="about-block"><h3>' + title + '</h3>' + html + '</div>';
  }

  function renderAbout() {
    var m = state.meta || {};
    var hours = ((m.total_duration || 0) / 3600).toFixed(1);
    var dist = {};
    state.all.forEach(function (p) { dist[p.category] = (dist[p.category] || 0) + 1; });
    var distText = CAT_ORDER.filter(function (c) { return dist[c]; })
      .map(function (c) { return c + ' ' + dist[c]; }).join(' · ');

    el.aboutBody.innerHTML = [
      block('这是什么', [
        '<p>把 <a href="' + (m.up_space || '#') + '" target="_blank" rel="noopener">'
          + esc(m.up_name || 'UP 主') + '</a> 的直播回放整理成一条 24 小时不间断的频道。'
          + '打开页面时你会直接落进「正在直播中」的进度，而不是从某一场的开头开始。</p>',
        '<p>本站是<b>非官方粉丝向站点</b>，与 UP 主及 B 站官方无隶属关系。'
          + '所有内容版权归 UP 主所有，播放与弹幕均由 B 站官方嵌入播放器提供。</p>'
      ].join('')),

      block('DD 板块', [
        '<p>因不可抗力，DD板块可能暂时（永久）离开了我们。</p>'
      ].join('')),

      block('频道怎么工作', [
        '<p>频道排片不是一份固定列表，而是时间的纯函数：</p>',
        '<p><code>position = ((now - epoch) + drift) mod cycleLength</code></p>',
        '<p>其中 <code>epoch</code> 固定为 2026-09-25 00:00（UTC+8），'
          + '<code>cycleLength</code> 是全部素材时长之和（' + hours + ' 小时）。'
          + '因此刷新页面、换设备打开、甚至服务重启，都会落到同一个位置——这就是「随时打开都在直播中」。</p>',
        '<p>不重复的保证：一个循环内每个片段只出现一次，而循环长度 ' + hours
          + ' 小时远大于 24 小时，所以<b>任意 24 小时内不会有任何一场重复</b>。'
          + '洗牌后还会修复相邻同类，避免连续几场都是闲聊。</p>',
        '<p>连播由页面自己的计时器驱动：节目时长是已知的，到点就重载播放器到下一段。'
          + '这也是为什么不需要服务端。</p>'
      ].join('')),

      block('播放与画质', [
        '<p>回放台用的是<b>自己的播放器</b>（原生 video），清晰度在播放器右上角的下拉框里直接切换，'
          + '不会跳去 B 站页面。视频流由本机服务 <code>tools/serve.py</code> 代取并转发——'
          + '因为浏览器无法直接播放 B 站的流（CDN 校验 Referer，网页伪造不了）。</p>',
        '<p><b>未登录最高 480P</b>（接口虽列出 1080P 档位，但未登录时只实际下发 360P/480P）；'
          + '要 1080P 需要登录。点播放器右上角「登录」，'
          + '用 B 站 App 扫码即可，<b>全程在本页完成</b>，不会离开回放台。</p>',
        '<p>登录信息只保存在本机 <code>tools/sessdata.txt</code>，只发给 B 站自己的接口，'
          + '不经任何第三方。<b>本站不收集、不上传你的账号信息。</b></p>',
        '<p><b>一个已知取舍</b>：自研播放器没有官方弹幕层，所以本页不再显示弹幕。'
          + '官方嵌入播放器有弹幕，但它没有清晰度参数、也无法在页面内控制——两者不可兼得。</p>'
      ].join('')),

      block('内容识别与排序', [
        '<ul>',
        '<li><b>L0 元数据</b>（已完成）：标题关键词分类、时长、发布时间、播放量。</li>',
        '<li><b>L1 弹幕密度</b>（已完成）：以弹幕密度为主要依据计算「精彩度」，'
          + '用于「高能」排序、随机点歌权重与排期。</li>',
        '<li><b>L2 转写与文本相似度</b>（计划）：识别跨场次重复的话题与段落。</li>',
        '<li><b>L3 音频指纹</b>（计划）：识别同一首歌、同一段子在不同场次中的重复。</li>',
        '</ul>',
        '<p>分类为标题自动打标，个别条目可能不准，可用 <code>tools/overrides.json</code> 人工校正。</p>'
      ].join('')),

      block('数据', [
        '<div class="about-kv">',
        '<div><b>' + (m.count || 0) + '</b>个节目</div>',
        '<div><b>' + (m.part_count || 0) + '</b>个片段</div>',
        '<div><b>' + hours + '</b>小时素材</div>',
        '<div><b>' + fmtNum(m.total_danmaku || 0) + '</b>条弹幕</div>',
        '</div>',
        '<p style="margin-top:14px">分类分布：' + esc(distText) + '</p>',
        '<p>数据来源：<a href="' + (m.source || '#') + '" target="_blank" rel="noopener">'
          + '直播回放系列</a> · 采集于 ' + esc(m.generated_at || '—') + '</p>'
      ].join('')),

      block('已知限制', [
        '<ul>',
        '<li><b>暂停会让位置脱离「直播中」</b>：频道位置跟随播放器推进，暂停后就不再对应墙钟时间，点「回到直播」重新对齐。</li>',
        '<li><b>页内没有弹幕轨道</b>：自托管播放器只播视频与音频，弹幕仅作为列表里的密度统计。</li>',
        '<li><b>跳转会重新缓冲</b>：跳到远处的片段需重新取流，实测约 1.4~2.1 秒。</li>',
        '<li><b>需要联网</b>：视频流与封面图来自 B 站。</li>',
        '</ul>'
      ].join('')),

      block('合规声明', [
        '<p>本站不转发视频流、不下载、不转存、不二次上传，不投放广告，不做任何商业化。'
          + '每个节目均提供指向 B 站原视频的链接。</p>',
        '<p>如权利人提出异议，可立即下线。</p>'
      ].join('')),

      block('更新数据', [
        '<p>新回放进入频道只需重跑采集脚本：</p>',
        '<p><code>python tools/collect.py</code></p>',
        '<p>加 <code>--refresh</code> 可忽略缓存全部重新采集。建议每日一次。</p>'
      ].join('')),

      block('版本与更新', [
        '<p>当前版本 <b id="about-ver">—</b>。启动时会自动检查新版本，'
          + '检查到<b>只弹提示</b>，不会自动下载或安装。</p>',
        '<p id="about-upd-pref" style="margin-top:8px">更新提示：开启。</p>',
        '<div class="qp-btns" style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap">',
        '<button class="btn small primary" id="btn-about-check" type="button">检查更新</button>',
        '<button class="btn small ghost" id="btn-about-reset" type="button" hidden>恢复更新提示</button>',
        '<a class="btn small ghost" href="https://github.com/DcC176/replay-radio/releases/latest"'
          + ' target="_blank" rel="noopener">打开下载页</a>',
        '</div>',
        '<p id="about-upd-state" style="margin-top:8px;color:var(--muted)"></p>'
      ].join(''))
    ].join('');
    bindAboutUpdate();
  }

  /* 「关于」页里的更新入口：与设置页共用 updCheck / updRenderPrefs，
     这样偏好只有一份、两处显示永远一致。 */
  function bindAboutUpdate() {
    var b = document.getElementById('btn-about-check');
    if (b) b.addEventListener('click', function () {
      var e = document.getElementById('about-upd-state');
      if (e) e.textContent = '正在检查更新…';
      updCheck(true).then(function (r) {
        if (!e) return;
        if (!r) { e.textContent = '检查失败：网络不可达，可打开下载页手动更新。'; return; }
        if (r.available) e.textContent = '发现新版本 v' + r.latest + '，已弹出提示卡。';
        else e.textContent = '已是最新版本（当前 v' + (r.current || '—') + '）。';
      });
    });
    var reset = document.getElementById('btn-about-reset');
    if (reset) reset.addEventListener('click', function () { updSnooze(0); updRenderPrefs(); });
    fetch('/api/ping').then(function (r) { return r.json(); }).then(function (d) {
      var v = document.getElementById('about-ver');
      if (v && d && d.version) v.textContent = 'v' + d.version;
    }).catch(function () { /* 服务不在：留着破折号 */ });
    updRenderPrefs();
  }

  /* ---------------------------------------------------------- 直播间 */

  var LIVE_ROOM = '1700301235';   // 与服务端 ROOM_ID 一致
  var liveInit = false;
  var wheelTimer = null;
  var liveBusy = false;
  // 常用弹幕：自定义的常用语，点一下直接发。存本机浏览器（与 xl_marks / xl_keys 同类），
  // 服务端只收最终那条文本，所以这一侧不需要任何后端改动。
  var QUICK_STORE = 'xl_quick';
  var QUICK_MAX = 12;                     // 一行放得下的上限，再多会挤成一片
  var QUICK_DEFAULT = ['丨吧宝宝'];        // 首次进入时给一条示例
  var quickEdit = false;                  // 编辑模式：点标签即删除

  /* 带超时的 GET：扫码二维码这类「等服务端现取」的接口，卡住时 UI 会永远停在
     「正在获取二维码…」—— 用户看到的就是「二维码加载不出来」。超时必须给出去。 */
  function getJSONTimeout(url, ms) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, ms || 12000);
    return fetch(url, ctl ? { signal: ctl.signal } : undefined)
      .then(function (r) { return r.json(); })
      .then(function (d) { clearTimeout(timer); return d; })
      .catch(function (e) {
        clearTimeout(timer);
        if (e && e.name === 'AbortError') throw new Error('请求超时（本机服务无响应）');
        throw e;
      });
  }

  function postJSON(url, obj) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj || {})
    }).then(function (r) { return r.json(); });
  }

  var livePlayer = null;
  var liveRetry = null;

  function destroyLive() {
    if (liveRetry) { clearTimeout(liveRetry); liveRetry = null; }
    if (livePlayer) {
      try { livePlayer.pause(); livePlayer.unload(); livePlayer.detachMediaElement(); }
      catch (e) { /* 播放器可能已经处于异常态，忽略 */ }
      livePlayer = null;
    }
    try { el.player.removeAttribute('src'); el.player.load(); } catch (e) { /* 同上 */ }
  }

  // 直播流是 HTTP-FLV，浏览器原生播不了，用 mpegts.js 接到本站同一个 <video> 上
  function startLive(qn) {
    if (typeof mpegts === 'undefined') {
      el.liveInfo.textContent = '播放库没加载（assets/mpegts.js 缺失），无法播放直播流';
      return;
    }
    showQnHint(null);          // 回放才有的「可选 xxx」提示：进直播间收起
    destroyDash();
    destroyLive();
    livePlayer = mpegts.createPlayer({
      type: 'flv', isLive: true, url: '/api/live/stream?qn=' + (qn || 250),
      // 关掉 stash 缓冲：默认值会先攒一段再喂给 <video>，实测进直播间要多等约 1 秒。
      // 直播不需要「起播顺滑」，要的是尽快看到画面（网络抖动导致的卡顿由下面的重连兜底）。
      enableStashBuffer: false,
      liveBufferLatencyChasing: true      // 落后直播边缘时自动追帧
    });
    livePlayer.attachMediaElement(el.player);
    livePlayer.load();
    // 直播断了就清掉画面并说明，宁可显示一句话，也不要留一帧冻住的画面
    // （更不能让回放趁机接管 —— 上面 applyPlayer 的直播守卫已拦住那条路）
    livePlayer.on(mpegts.Events.ERROR, function () {
      if (state.view !== 'broadcast') return;
      liveOffline('直播连接中断，正在尝试重连…');
      liveRetry = setTimeout(function () {
        liveRetry = null;
        if (state.view === 'broadcast') loadLiveInfo();
      }, 8000);
    });
    /* 音量/静音按存档恢复，不要直接用 state.muted：
       拖过控制条之后 state 可能还没跟上（见 volPersist 注释），
       一重开流就把声音又关掉 —— 用户看到的就是「刷新开播状态后音量被重置」。 */
    volRestore();
    // play() 返回的是 promise：浏览器要求用户手势、或在解析完成前又被 pause 打断时，
    // 拒绝是异步发生的，try/catch 抓不到，会变成控制台里的未处理拒绝。
    try {
      var p = livePlayer.play();
      if (p && typeof p.catch === 'function') p.catch(function () {
        /* 刷新后没有用户手势，浏览器会拦「带声音的自动播放」。
           这时先静音把画面放出来（这次静音不写存档），点了播放/「进入直播」就有声音；
           否则整个直播间会停在第一帧上，看起来像打不开。 */
        if (!el.player.muted) {
          volQuiet = true;
          try { el.player.muted = true; } finally { volQuiet = false; }
          try { livePlayer.play(); } catch (e2) { /* 还是不行就等用户点 */ }
        }
      });
    } catch (e) { /* 浏览器可能要求用户手势 */ }
  }

  function renderBroadcast() {
    if (!liveInit) {
      liveInit = true;
      bindLive();
    }
    // 直播间里播放器控制条那条下拉是**直播画质**（原画 / 蓝光 / 超清），
    // 不是回放的分辨率 —— 先占位禁用，等 playinfo 回来再按实际档位填。
    // 不占位的话，从频道页切过来会先闪一下回放的「1080P 高清」。
    el.quality.innerHTML = '<option value="">直播画质载入中…</option>';
    el.quality.disabled = true;
    renderQnList();
    syncQnLabel();
    // 先把回放彻底摘掉：留着 src 会停在回放的最后一帧上，看起来就像「直播间在放回放」
    destroyDash();
    destroyLive();
    // 兜底：进了直播间就不该再有回放在响。正常路径下上面两步已经把播放器停掉
    // （实测 paused=true、currentTime 归零），这条是防御性的 —— 万一以后新增了
    // 别的播放入口忘了停，也不会出现「直播间里还在放录播」。
    el.player.pause();
    el.banner.hidden = true;
    loadLiveInfo();
    refreshLiveCred();
    pollWheel();
    if (!wheelTimer) wheelTimer = setInterval(pollWheel, 1000);
  }

  // 直播没开 / 断了：把画面清空并说明原因，不要留一帧静止画面让人误会
  function liveOffline(text) {
    destroyLive();
    el.banner.innerHTML = '<div>' + esc(text) + '</div>';
    el.banner.hidden = false;
  }

  function loadLiveInfo() {
    fetch('/api/live/playinfo').then(function (r) { return r.json(); }).then(function (d) {
      var qnList = d.qualities || [];
      /* 「原直播间」按钮的落点：用服务端给的 room_id（就是当前板块的直播间号）。
         未开播也能点进去看主页，所以放在 living 判断之前；号不可用就藏起来。 */
      var room = String(d.room_id || '');
      if (el.liveOpen) {
        if (/^\d+$/.test(room)) {
          el.liveOpen.href = 'https://live.bilibili.com/' + room;
          el.liveOpen.title = '在新标签页打开 ' + (ST_SHORT || '') + ' 的原直播间';
          el.liveOpen.hidden = false;
        } else {
          el.liveOpen.hidden = true;
        }
      }
      // 直播画质就填在播放器控制条那条下拉里（位置与回放一致，切换直接重开直播流）。
      // 直播间不再另放一个「清晰度」—— 同一个功能摆两处只会互相打架。
      if (qnList.length) setQualityList(qnList, d.current_qn);
      if (!d.living) {
        /* 查不到状态（412 限流 / 接口抖动）**不等于**没开播：这时保留当前画面与弹幕，
           只在信息条上说明。以前一律按「未开播」走 liveOffline()，会把正在播的流
           销毁掉 —— 用户看到的就是「画面突然没了、只剩一句未开播」。 */
        if (d.unknown) {
          el.liveInfo.innerHTML = '<b>开播状态暂时不可用</b>'
            + (d.error ? ' · ' + esc(d.error) : '');
          if (livePlayer) return;          // 还在播：一个字都不动
          el.banner.hidden = false;
          el.banner.innerHTML = '<div>' + esc('开播状态暂时拿不到（B 站限流），'
            + '稍后会自动恢复。') + '</div>';
          chatStart();
          return;
        }
        el.liveInfo.innerHTML = '<b>未开播</b>';
        el.quality.innerHTML = '<option value="">未开播</option>';
        el.quality.disabled = true;
        renderQnList();
        syncQnLabel();
        chatStop();
        liveOffline(ST_SHORT + '现在没开播，这里只会显示直播画面。');
        return;
      }
      el.liveInfo.innerHTML = '<b>直播中</b> · ' + esc(d.title || '（无标题）')
        + (d.online ? ' · 人气 ' + fmtNum(d.online) : '');
      /* 状态是直播中、但两条取流通道都没拿到地址：不要把画面留黑，
         直接把原因写在横幅里，用户至少知道该去原直播间。 */
      if (d.error && !(d.qualities || []).length) {
        el.banner.hidden = false;
        el.banner.innerHTML = '<div>' + esc('直播中，但取不到直播流：' + d.error) + '</div>';
        chatStart();
        return;
      }
      el.banner.hidden = true;
      startLive(d.current_qn);
      chatStart();
    }).catch(function (e) {
      /* 以前这里只有一句「本机服务没起？」—— 而真正的失败可能是渲染阶段抛错、
         也可能是服务端回了非 JSON，用户与日志都看不出是哪一种。带上原因。 */
      el.liveInfo.textContent = '直播状态获取失败：'
        + ((e && e.message) || '本机服务没起？');
    });
  }

  // 离开直播间页：把播放器还给回放频道，走的是「回到直播」按钮同一条路径
  function resumeReplay() {
    destroyLive();
    el.banner.hidden = true;
    // 离开直播间/监控室：接回播放器被抢走之前的录播位置；没有记录才回到「直播中」
    if (state.replayMemo && playFrom(state.replayMemo.cid, state.replayMemo.at)) return;
    state.drift = 0;
    state.mediaBase = null;
    applyPlayer(true);
  }

  /* ---------------- 表情面板 + 弹幕发送器（直播间 / 监控室共用） ----------------
     数据来自 /api/live/emoticons（后端代取 GetEmoticons + 本地可替换包）。
     点表情 = 直接发送：B 站表情弹幕必须走 dm_type=1 的专用参数，
     当普通文字插进输入框再发送只会变成一串文字。

     v1.9.32 起这套 UI 被抽成 `makeChatSender()`：直播间的「发弹幕」卡片与监控室
     左侧弹幕面板用**同一份 HTML 结构 + 同一套交互**（表情、常用、Enter 发送、
     ＋ 存为常用），差别只有「发到哪个房间」——由 opts.room() 决定（空串 = 当前主播）。
     ⚠️ 表情面板是全局单例（fixed 定位），所以必须记住「谁打开的」：
        EMO.owner 指向当前 sender，发送时按它的 room() 带房间号。 */
  var EMO = { packs: [], active: 0, loaded: false, busy: false, err: '', owner: null, room: '' };

  function emojiPanelEl() { return document.getElementById('emoji-panel'); }

  function emojiRender() {
    var p = emojiPanelEl();
    if (!p) return;
    if (!EMO.packs.length) {
      p.innerHTML = '<div class="ep-empty">' + esc(EMO.err || '正在读取表情…') + '</div>';
      return;
    }
    var pk = EMO.packs[EMO.active] || EMO.packs[0];
    var tabs = EMO.packs.map(function (x, i) {
      return '<button class="ep-tab' + (i === EMO.active ? ' on' : '') + '"'
        + ' data-ep-tab="' + i + '" type="button" role="tab"'
        + ' aria-selected="' + (i === EMO.active ? 'true' : 'false') + '">'
        + esc(x.name || ('表情 ' + (i + 1))) + '</button>';
    }).join('');
    var grid = pk.items.map(function (it) {
      var lock = (it.need_level > 0 || it.need_gift > 0);
      var need = lock ? (it.unlock || '需粉丝团') + (it.need_level ? ' ' + it.need_level + ' 级' : '') : '';
      return '<button class="ep-item' + (lock ? ' locked' : '') + '" type="button"'
        + ' data-ep-u="' + esc(it.u) + '" data-ep-name="' + esc(it.name || '') + '"'
        + ' data-ep-url="' + esc(it.url) + '" data-ep-w="' + (it.w || 0) + '"'
        + ' data-ep-h="' + (it.h || 0) + '" data-ep-bulge="' + (it.bulge || 0) + '"'
        + ' data-ep-need="' + esc(need) + '"'
        + ' title="' + esc((it.name || it.u) + (need ? '（' + need + '）' : '') + ' · 点击发送') + '">'
        + '<img src="' + esc(dynImg(it.url)) + '" alt="' + esc(it.name || '') + '" loading="lazy">' 
        + (lock ? '<i class="ep-lock">' + esc(it.unlock || '锁') + '</i>' : '')
        + '</button>';
    }).join('');
    p.innerHTML = '<div class="ep-tabs" role="tablist">' + tabs + '</div>'
      + '<div class="ep-body"><div class="ep-grid">' + grid + '</div></div>'
      + '<div class="ep-foot"><img class="ep-prev" alt="" hidden>'
      + '<span class="ep-meta"><b>悬停预览</b><span>点击表情直接发到当前直播间</span></span>'
      + '<span class="ep-state"></span></div>';
  }

  function emojiPreview(item) {
    var p = emojiPanelEl();
    if (!p) return;
    var img = p.querySelector('.ep-prev');
    var meta = p.querySelector('.ep-meta');
    if (!item) {
      if (img) img.hidden = true;
      if (meta) meta.innerHTML = '<b>悬停预览</b><span>点击表情直接发到当前直播间</span>';
      return;
    }
    if (img) { img.src = dynImg(item.getAttribute('data-ep-url')); img.hidden = false; }
    var need = item.getAttribute('data-ep-need');
    if (meta) {
      meta.innerHTML = '<b>' + esc(item.getAttribute('data-ep-name') || '表情') + '</b>'
        + '<span>' + (need ? esc(need) + ' · 点击尝试发送' : '点击发送') + '</span>';
    }
  }

  /* 表情包是**跟房间走**的（尤其粉丝牌表情）。面板是全局单例，
     必须按「谁打开的」去取包，否则监控室会拿到主站主播的包。 */
  function emojiRoom() {
    var o = EMO.owner;
    if (!o || typeof o.room !== 'function') return '';
    try { return String(o.room() || ''); } catch (e) { return ''; }
  }

  function emojiLoad(force) {
    var room = emojiRoom();
    EMO.room = room;
    EMO.loaded = false;
    EMO.err = '';
    emojiRender();
    fetch('/api/live/emoticons?room=' + encodeURIComponent(room) + (force ? '&refresh=1' : ''))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        EMO.loaded = true;
        EMO.packs = ((d && d.packs) || []).filter(function (x) { return x.items && x.items.length; });
        EMO.active = 0;
        EMO.err = (d && d.error) || (EMO.packs.length ? '' : '没有取到表情，点这里重试');
        emojiRender();
      })
      .catch(function () {
        EMO.loaded = true;
        EMO.err = '表情加载失败，点这里重试';
        emojiRender();
      });
  }

  function emojiClose() {
    var p = emojiPanelEl();
    if (p) p.hidden = true;
    if (EMO.owner && EMO.owner.emojiBtn) EMO.owner.emojiBtn.setAttribute('aria-expanded', 'false');
    EMO.owner = null;
  }

  function emojiToggle(btn, owner) {
    var p = emojiPanelEl();
    if (!p || !btn) return;
    if (!p.hidden && EMO.owner === owner) { emojiClose(); return; }
    EMO.owner = owner || null;
    var r = btn.getBoundingClientRect();
    var w = Math.min(468, window.innerWidth - 20);
    p.hidden = false;
    p.style.width = w + 'px';
    p.style.left = Math.max(8, Math.min(r.left, window.innerWidth - w - 8)) + 'px';
    p.style.top = '0px';
    var h = p.getBoundingClientRect().height || 320;
    p.style.top = Math.max(8, r.top - h - 8) + 'px';
    btn.setAttribute('aria-expanded', 'true');
    // 换了房间（监控室切格子 / 直播间换主播）要重取这一路的包
    if (!EMO.loaded || EMO.room !== emojiRoom()) emojiLoad(false);
  }

  function emojiSend(item) {
    var owner = EMO.owner;
    if (EMO.busy || !item || !owner) return;
    var p = emojiPanelEl();
    var stEl = p && p.querySelector('.ep-state');
    var need = item.getAttribute('data-ep-need');
    EMO.busy = true;
    if (stEl) stEl.textContent = '发送中…';
    owner.sendEmoticon(item).then(function (d) {
      var ok = d && !d.error && d.code === 0;
      var msg = ok ? '已发送 ✓'
        : ((d && d.error) || ('B 站返回：' + ((d && d.message) || (d && d.code))));
      if (stEl) stEl.textContent = need ? (msg + '（' + need + '）') : msg;
      owner.setResult(ok ? '已发送表情' : msg);
    }).catch(function () {
      if (stEl) stEl.textContent = '发送失败';
      owner.setResult('发送失败：本机服务无响应');
    }).then(function () { EMO.busy = false; });
  }

  function bindEmojiPanel() {
    var p = emojiPanelEl();
    if (!p || p.getAttribute('data-bound') === '1') return;
    p.setAttribute('data-bound', '1');
    p.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-ep-tab]') : null;
      if (t) { EMO.active = +t.getAttribute('data-ep-tab') || 0; emojiRender(); return; }
      var it = e.target.closest ? e.target.closest('.ep-item') : null;
      if (it) { emojiSend(it); return; }
      if (e.target.closest && e.target.closest('.ep-empty')) emojiLoad(true);
    });
    p.addEventListener('mouseover', function (e) {
      var it = e.target.closest ? e.target.closest('.ep-item') : null;
      if (it) emojiPreview(it);
    });
    p.addEventListener('mouseleave', function () { emojiPreview(null); });
    document.addEventListener('click', function (e) {
      if (p.hidden) return;
      /* ⚠️ 点分类会就地重建 innerHTML，事件冒到这里时 target 已经脱离文档，
         `p.contains(target)` 变成 false —— 于是「点分类」被当成「点外部」把面板关了。
         用 isConnected 先挡掉这种已经失效的 target。 */
      if (!e.target || e.target.isConnected === false) return;
      if (p.contains(e.target)) return;
      if (EMO.owner && EMO.owner.emojiBtn && EMO.owner.emojiBtn.contains(e.target)) return;
      emojiClose();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') emojiClose();
    });
  }

  /* 发送器 HTML：直播间的「发弹幕」卡片与监控室弹幕面板都用它生成（结构完全一致）。
     ⚠️ 只放**输入区 + 常用 + 结果**：登录凭据那一段只有直播间有，留在静态 HTML 里。 */
  function chatSenderHtml() {
    return '<div class="cs-row live-send">'
      + '<button class="live-emoji-btn" data-cs-emoji type="button"'
      + ' aria-label="表情" aria-haspopup="dialog" aria-expanded="false" title="表情">☺</button>'
      + '<input data-cs-input maxlength="30" placeholder="发条弹幕，30 字内" title="最多 30 字">'
      + '<button class="btn small primary" data-cs-send type="button">发送</button>'
      + '<button class="btn small ghost" data-cs-save type="button"'
      + ' title="把输入框里的内容存为常用">＋</button>'
      + '</div>'
      + '<div class="quick-row" data-cs-quick hidden>'
      + '<span class="quick-label" data-cs-qlabel>常用</span>'
      + '<div class="quick-chips" data-cs-chips></div>'
      + '<button class="quick-edit" data-cs-qedit type="button" hidden>编辑</button>'
      + '</div>'
      + '<div class="live-result" data-cs-result></div>';
  }

  /* 把 root 里的 [data-cs-*] 绑成一个可用的发送器。
     opts.room()  → 发到哪个房间（空串 = 当前主播，由后端按 station 决定）
     opts.label   → 输入框占位文案（默认与直播间一致）
     返回 { send, sendEmoticon, setResult, refreshQuick, focus, emojiBtn, input } */
  function makeChatSender(root, opts) {
    if (!root) return null;
    opts = opts || {};
    var input = root.querySelector('[data-cs-input]');
    var sendBtn = root.querySelector('[data-cs-send]');
    var saveBtn = root.querySelector('[data-cs-save]');
    var emojiBtn = root.querySelector('[data-cs-emoji]');
    var quickRow = root.querySelector('[data-cs-quick]');
    var quickLabel = root.querySelector('[data-cs-qlabel]');
    var quickChips = root.querySelector('[data-cs-chips]');
    var quickEditBtn = root.querySelector('[data-cs-qedit]');
    var result = root.querySelector('[data-cs-result]');
    var busy = false, editing = false;

    if (opts.label && input) input.placeholder = opts.label;

    function room() {
      var r = (opts.room && opts.room()) || '';
      return /^\d+$/.test(String(r)) ? String(r) : '';
    }

    function setResult(t) {
      if (result) result.textContent = t || '';
      if (opts.onResult) { try { opts.onResult(t || ''); } catch (e) { /* 忽略 */ } }
    }

    /* ---- 常用弹幕：一键发送。列表只存本机浏览器，服务端只收最终那条文本 ---- */
    function quickList() {
      var v = store.get(QUICK_STORE, null);
      return Array.isArray(v) ? v : [];
    }

    function renderQuick() {
      var list = quickList();
      if (quickRow) quickRow.hidden = !list.length && !editing;
      if (quickLabel) quickLabel.textContent = editing ? '点标签删除' : '常用';
      if (quickEditBtn) {
        quickEditBtn.hidden = !list.length;
        quickEditBtn.textContent = editing ? '完成' : '编辑';
      }
      if (!quickChips) return;
      // 用下标而不是文本做标识：文本要进 HTML，下标不用，省掉一层转义风险
      quickChips.innerHTML = list.map(function (t, i) {
        return '<button type="button" class="quick-chip' + (editing ? ' editing' : '')
          + '" data-qi="' + i + '" title="'
          + (editing ? '点击删除' : '点击发送') + '">' + esc(t)
          + (editing ? '<i class="qc-x">×</i>' : '') + '</button>';
      }).join('');
    }

    function addQuick() {
      var t = input ? input.value.trim() : '';
      if (!t) { setResult('先在上面输入要用作常用的弹幕'); return; }
      var list = quickList();
      if (list.indexOf(t) >= 0) { setResult('「' + t + '」已经在常用里了'); return; }
      if (list.length >= QUICK_MAX) {
        setResult('常用最多 ' + QUICK_MAX + ' 条，先删掉几条再存');
        return;
      }
      list.push(t);
      store.set(QUICK_STORE, list);
      renderQuick();
      setResult('已存为常用：「' + t + '」');
    }

    function send(msg) {
      if (busy) return Promise.resolve();
      // 传参时用参数（常用弹幕一键发送走这条路，不经过输入框），不传时取输入框
      var fromInput = (msg === undefined);
      if (fromInput) msg = input ? input.value : '';
      msg = String(msg).trim();
      if (!msg) { setResult('先输入弹幕内容'); return Promise.resolve(); }
      busy = true;
      if (sendBtn) sendBtn.disabled = true;
      var body = { msg: msg };
      var r = room();
      if (r) body.room = r;              // 监控室/弹幕板：发到指定房间
      return postJSON('/api/live/send', body)
        .then(function (d) {
          setResult(d.error ? d.error
            : (d.code === 0 ? '已发送 ✓' : 'B 站返回：' + (d.message || d.code)));
          /* 发送成功才清空输入框（用户 2026-11-28 要求）：
             · 只在内容取自输入框时清 —— 常用弹幕/表情是另一条路，别把用户正在写的字冲掉；
             · 失败时保留原文，用户可以直接重试，不用重打一遍；
             · 清空后把焦点留在输入框，方便连着发。 */
          if (d && d.code === 0 && fromInput && input) {
            input.value = '';
            try { input.focus(); } catch (e) { /* 忽略 */ }
          }
          return d;
        })
        .catch(function () { setResult('发送失败，请重试'); })
        .then(function () { busy = false; if (sendBtn) sendBtn.disabled = false; });
    }

    function sendEmoticon(item) {
      var body = { emoticon: {
        unique: item.getAttribute('data-ep-u'),
        url: item.getAttribute('data-ep-url'),
        w: +item.getAttribute('data-ep-w') || 0,
        h: +item.getAttribute('data-ep-h') || 0,
        bulge: +item.getAttribute('data-ep-bulge') || 0
      } };
      var r = room();
      if (r) body.room = r;
      return postJSON('/api/live/send', body);
    }

    var api = {
      send: send,
      sendEmoticon: sendEmoticon,
      room: room,                       // 表情面板按它取「这一路」的表情包
      setResult: setResult,
      refreshQuick: renderQuick,
      emojiBtn: emojiBtn,
      input: input,
      focus: function () { if (input) { try { input.focus(); } catch (e) { /* 忽略 */ } } }
    };

    if (sendBtn) sendBtn.addEventListener('click', function () { send(); });
    if (input) input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); send(); }
    });
    if (saveBtn) saveBtn.addEventListener('click', addQuick);
    if (emojiBtn) emojiBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      emojiToggle(emojiBtn, api);
    });
    if (quickEditBtn) quickEditBtn.addEventListener('click', function () {
      editing = !editing;
      renderQuick();
    });
    if (quickChips) quickChips.addEventListener('click', function (e) {
      var b = e.target.closest('.quick-chip');
      if (!b) return;
      var list = quickList();
      var t = list[parseInt(b.getAttribute('data-qi'), 10)];
      if (!t) return;
      if (editing) {
        list.splice(list.indexOf(t), 1);
        store.set(QUICK_STORE, list);
        if (!list.length) editing = false;    // 删空了就退出编辑模式，别留一个空壳
        renderQuick();
      } else {
        send(t);
      }
    });

    // 只在「从没存过」时写入示例，用户清空后不会再冒出来
    if (store.get(QUICK_STORE, null) === null) store.set(QUICK_STORE, QUICK_DEFAULT);
    renderQuick();
    return api;
  }

  function bindLive() {
    bindEmojiPanel();         // 表情面板（点上一次绑定，内部自己做委托）
    // 实时弹幕开关：关掉后不再占用一条 SSE 长连接（默认开，行为与旧版一致）
    var lct = document.getElementById('live-chat-toggle');
    if (lct && lct.getAttribute('data-bound') !== '1') {
      lct.setAttribute('data-bound', '1');
      lct.addEventListener('click', liveChatToggle);
    }
    liveChatApply();
    // 发送器：与监控室共用同一份实现（表情 / 常用 / Enter / ＋ 存为常用）
    el.liveSender = makeChatSender(el.liveSendCard, {
      room: function () { return ''; }      // 空串 = 当前主播的房间（后端按 station 决定）
    });
    // 独轮车平时收着，点按钮才展开（浮层）；收起时按钮上会显示运行进度
    function showWheel(on) { el.wheelPop.hidden = !on; }
    el.wheelToggle.addEventListener('click', function () { showWheel(el.wheelPop.hidden); });
    el.wheelClose.addEventListener('click', function () { showWheel(false); });

    el.liveJctSave.addEventListener('click', function () {
      if (liveBusy) return;
      var v = el.liveJct.value.trim();
      if (!v) { el.liveCredState.textContent = 'bili_jct 不能为空'; return; }
      liveBusy = true;
      postJSON('/api/live/credential', { jct: v })
        .then(function (d) {
          if (d.error) { el.liveCredState.textContent = d.error; return; }
          el.liveJct.value = '';
          refreshLiveCred();
        })
        .catch(function () { el.liveCredState.textContent = '保存失败，请重试'; })
        .then(function () { liveBusy = false; });
    });

    el.wheelStart.addEventListener('click', function () {      if (liveBusy) return;
      var msg = el.wheelMsg.value.trim();
      if (!msg) { el.wheelState.textContent = '先输入要循环的弹幕'; return; }
      liveBusy = true;
      postJSON('/api/live/wheel/start', {
        msg: msg,
        interval: parseFloat(el.wheelInterval.value) || 3,
        count: parseInt(el.wheelCount.value, 10) || 20
      }).then(function (d) {
        if (d.error) el.wheelState.textContent = d.error;
        else el.wheelState.textContent = '已启动：每 ' + d.interval + ' 秒发 1 条，共 ' + d.count + ' 条';
        pollWheel();
      }).catch(function () { el.wheelState.textContent = '启动失败，请重试'; })
        .then(function () { liveBusy = false; });
    });
    el.wheelStop.addEventListener('click', function () {
      postJSON('/api/live/wheel/stop').then(pollWheel);
    });
  }

  function refreshLiveCred() {
    fetch('/api/status').then(function (r) { return r.json(); }).then(function (d) {
      var name = d.uname || '已登录';
      if (d.logged && d.jct) {
        el.liveCredState.innerHTML = '已登录（' + esc(name) + '），弹幕可以直接发。';
        el.liveCredBox.hidden = true;
      } else {
        el.liveCredBox.hidden = false;
        el.liveCredState.innerHTML = d.logged
          ? '发弹幕还需要 <b>bili_jct</b>。<b>重新扫码登录一次就会自动带上</b>'
            + '（B 站登录时返回的 Cookie 里就有它）；也可以手工粘贴：'
            + 'F12 → Application → Cookies → bilibili.com。只存在本机，不会外传。'
          : '还没有登录：去播放器右上角扫码登录，成功后会自动同时取得 SESSDATA 与 bili_jct。';
      }
    }).catch(function () {
      el.liveCredState.textContent = '登录状态获取失败';
    });
  }

  function pollWheel() {
    fetch('/api/live/wheel').then(function (r) { return r.json(); }).then(function (d) {
      el.wheelStart.hidden = d.running;
      el.wheelStop.hidden = !d.running;
      el.wheelToggle.textContent = d.running
        ? '独轮车 · ' + d.sent + '/' + d.total : '独轮车';
      el.wheelToggle.classList.toggle('primary', !!d.running);
      if (d.motto) el.wheelMotto.textContent = d.motto;
      if (!d.running) {
        if (d.reason) {
          el.wheelState.textContent = d.reason;
          // 浮层收着的时候，自动停止这类结果必须留在按钮上，否则用户看不到
          if (el.wheelPop.hidden)
            el.wheelToggle.textContent = '独轮车 · '
              + (d.reason.indexOf('已发完') === 0 ? '已完成' : '已停止');
        }
        if (d.last_code != null && d.last_code !== 0)
          el.wheelState.textContent = '上次发送失败：' + (d.last_message || d.last_code);
        return;
      }
      var last = d.last_code == null ? '还没发第一条'
        : (d.last_code === 0 ? '最近一条成功 ✓' : '最近一条失败：' + (d.last_message || d.last_code));
      el.wheelState.textContent = '运行中：已发 ' + d.sent + ' / ' + d.total
        + ' 条（每 ' + d.interval + ' 秒 1 条）· ' + last;
    }).catch(function () { /* 服务没起时静默，不打扰 */ });
  }

  /* ---------------------------------------------------------- 实时弹幕（SSE） */
  // 浏览器不能直连 B 站弹幕网关：握手带不上 bilibili 域的 Cookie，实测认证后立刻被
  // 断开（close 1006）。所以由本机服务端维持那条 WebSocket，页面用 SSE 订阅结果。

  var chatEs = null;
  /* 直播间的实时弹幕开关（默认开，与旧行为一致）：关掉后不再建 SSE 长连接、
     面板只留一句提示；刷新页面仍按用户上次的选择来。存在的意义是同源只有 6 条
     HTTP/1.1 连接 —— 不看弹幕时没必要一直占着一条。 */
  var liveChatOn = store.get('xl_live_chat_on', true) !== false;

  function liveChatApply() {
    var b = document.getElementById('live-chat-toggle');
    if (b) {
      b.textContent = liveChatOn ? '关闭弹幕' : '开启弹幕';
      b.setAttribute('aria-pressed', liveChatOn ? 'true' : 'false');
      b.classList.toggle('on', liveChatOn);
    }
    if (!liveChatOn) {
      if (el.liveChatState) el.liveChatState.textContent = '';
      if (el.liveChat) {
        el.liveChat.innerHTML = '<div class="chat-line chat-sys">弹幕已关闭 —— '
          + '点右上角「开启弹幕」重新连接。</div>';
      }
    }
  }

  function liveChatToggle() {
    liveChatOn = !liveChatOn;
    store.set('xl_live_chat_on', liveChatOn);
    if (liveChatOn) chatStart(); else chatStop();
    liveChatApply();
  }

  function chatSys(text) {
    chatLine(null, null, text, true);
  }

  function chatLine(uid, uname, text, sys, em) {
    var box = el.liveChat;
    if (!box) return;
    var div = document.createElement('div');
    div.className = 'chat-line' + (sys ? ' chat-sys' : '');
    if (!sys && uname) {
      var u = document.createElement('span');
      u.className = 'chat-uname';
      u.style.color = 'hsl(' + ((uid || 0) % 360) + ',70%,72%)';
      u.textContent = uname + '：';
      div.appendChild(u);
    }
    /* 表情弹幕：B 站把图放在 info[0][13]，服务端已经过滤成 hdslb 的 https 地址。
       有图就只画图（文字就是表情名，再画一遍是重复）。 */
    if (em && em.url) {
      var im = document.createElement('img');
      im.className = 'chat-em';
      im.src = dynImg(em.url);      // 直连图床在部分网络会失败，统一走本机代理
      im.alt = text || '表情';
      im.title = text || '';
      im.loading = 'lazy';
      div.appendChild(im);
    } else {
      div.appendChild(document.createTextNode(text));
    }
    var stick = box.scrollTop + box.clientHeight >= box.scrollHeight - 24;
    box.appendChild(div);
    while (box.children.length > 80) box.removeChild(box.firstChild);
    if (stick) box.scrollTop = box.scrollHeight;
  }

  function chatStart() {
    if (!liveChatOn) { liveChatApply(); return; }   // 用户关掉了弹幕：不建连接
    if (chatEs) return;
    el.liveChatState.textContent = '连接中…';
    // 必须自己带上 station：stq() 包装的是 window.fetch，管不到 EventSource。
    // 不带的话副站的直播间会订阅到**主站**的弹幕（主站没播就是空面板）。
    chatEs = new EventSource(stq('/api/live/chat/stream'));
    chatEs.onopen = function () { el.liveChatState.textContent = '已连接 · 实时弹幕中'; };
    chatEs.onmessage = function (ev) {
      var j;
      try { j = JSON.parse(ev.data); } catch (e) { return; }
      if (j.type === 'danmaku') chatLine(j.uid, j.uname, j.text, false, j.emoticon);
      else if (j.type === 'popularity')
        el.liveChatState.textContent = '已连接 · 人气 ' + fmtNum(j.value);
      else if (j.type === 'state') chatSys(j.text);
    };
    // EventSource 自己会重连，这里只更新提示
    chatEs.onerror = function () { el.liveChatState.textContent = '已断开，重连中…'; };
  }

  function chatStop() {
    if (chatEs) { chatEs.close(); chatEs = null; }
    if (el.liveChat) {
      el.liveChat.innerHTML = '<div class="chat-line chat-sys">未连接</div>';
      el.liveChatState.textContent = '';
    }
    if (!liveChatOn) liveChatApply();     // 关掉的状态要一直挂着提示，别只剩「未连接」
  }

  /* ---------------------------------------------------------- 设置：快捷键 */
  // v1.9.4 起播放器带**默认组合**（上一版按当时的要求全部留空，用户现在要「基础快捷键」）。
  // 绑定存 localStorage，**全局生效** —— 任意视图、焦点在页面任何位置都能用。

  var KEY_STORE = 'xl_keys';
  var keyMap = store.get(KEY_STORE) || {};
  var recording = null;                 // 正在录制的动作 id
  var keysBound = false;

  /* 默认组合：方向键是这个场景里唯一没有歧义的一组（←/→ 找位置，↑/↓ 调音量），
     而且与视频网站的习惯一致。只在**没有冲突**时补：用户自己绑过的动作不覆盖，
     默认组合已被别的动作占用时也跳过。`xl_keys_seeded` 只置一次 —— 之后用户在
     设置页把它们清掉就是真的清掉，重启不会又被填回来。 */
  var DEFAULT_KEYS = {
    seekBack: 'ArrowLeft', seekFwd: 'ArrowRight',
    volUp: 'ArrowUp', volDown: 'ArrowDown'
  };
  (function seedDefaultKeys() {
    if (store.get('xl_keys_seeded', false)) return;
    var took = false;
    Object.keys(DEFAULT_KEYS).forEach(function (id) {
      if (keyMap[id]) return;
      var combo = DEFAULT_KEYS[id], clash = false;
      Object.keys(keyMap).forEach(function (k) { if (keyMap[k] === combo) clash = true; });
      if (clash) return;
      keyMap[id] = combo;
      took = true;
    });
    store.set('xl_keys_seeded', true);
    if (took) saveKeys();
  })();

  var KEY_ACTIONS = [
    { id: 'playPause', name: '播放 / 暂停', run: function () { clickSel('#ctrl-play'); } },
    { id: 'muteToggle', name: '静音 / 取消静音',
      run: function () { if (el.player) el.player.muted = !el.player.muted; } },
    { id: 'volUp', name: '音量增大', run: function () { bumpVolume(0.1); } },
    { id: 'volDown', name: '音量减小', run: function () { bumpVolume(-0.1); } },
    { id: 'seekBack', name: '快退 10 秒', scope: '仅回放', run: function () { seekBy(-10); } },
    { id: 'seekFwd', name: '快进 10 秒', scope: '仅回放', run: function () { seekBy(10); } },
    { id: 'theater', name: '宽屏模式切换', run: function () { clickSel('#btn-theater'); } },
    { id: 'fullscreen', name: '全屏切换', run: function () { clickSel('#ctrl-fs'); } },
    { id: 'random', name: '随机换一场', run: function () { clickSel('#btn-random'); } },
    { id: 'gotoLive', name: '切到录播', run: function () { location.hash = '#/live'; } },
    { id: 'gotoBroadcast', name: '切到直播间', run: function () { location.hash = '#/broadcast'; } }
  ];

  function clickSel(sel) {
    var e = document.querySelector(sel);
    if (e) e.click();
  }

  function bumpVolume(d) {
    if (state.view === 'multi') return;        // 监控室每路各有自己的音量，不动主播放器
    if (!el.ctrlVol) return;
    var v = Math.min(1, Math.max(0, (parseFloat(el.ctrlVol.value) || 0) + d));
    el.ctrlVol.value = v;
    el.ctrlVol.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function seekBy(d) {
    if (state.view === 'multi') return;        // 多路画面没有「主进度」可跳
    if (state.view === 'broadcast') {          // 直播是实时流：进度不可回退，别静默失败
      pvToast('直播间是实时流，不能快进 / 快退');
      return;
    }
    if (!el.player || !isFinite(el.player.duration)) return;
    el.player.currentTime = Math.min(el.player.duration,
                                     Math.max(0, el.player.currentTime + d));
  }

  // 用 e.code（物理键位）而不是 e.key：切换输入法 / 大小写也不会变
  function comboOf(ev) {
    var k = ev.code || '';
    if (!k || /^(Control|Alt|Shift|Meta)(Left|Right)?$/.test(k)) return null;   // 只按了修饰键
    var s = '';
    if (ev.ctrlKey) s += 'Ctrl+';
    if (ev.altKey) s += 'Alt+';
    if (ev.shiftKey) s += 'Shift+';
    if (ev.metaKey) s += 'Meta+';
    return s + k;
  }

  var KEY_NAMES = { Space: '空格', ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑',
    ArrowDown: '↓', Enter: '回车', Escape: 'Esc', Backspace: '退格', Delete: 'Del',
    Tab: 'Tab', Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn',
    Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Semicolon: ';',
    Quote: "'", Backquote: '`', BracketLeft: '[', BracketRight: ']', Backslash: '\\' };

  function comboLabel(c) {
    if (!c) return '未设置';
    return c.split('+').map(function (p) {
      if (/^Key[A-Z]$/.test(p)) return p.slice(3);
      if (/^Digit\d$/.test(p)) return p.slice(5);
      if (/^Numpad/.test(p)) return '小键盘' + p.slice(6);
      return KEY_NAMES[p] || p;
    }).join(' + ');
  }

  function actionName(id) {
    for (var i = 0; i < KEY_ACTIONS.length; i++)
      if (KEY_ACTIONS[i].id === id) return KEY_ACTIONS[i].name;
    return id;
  }

  function saveKeys() { store.set(KEY_STORE, keyMap); }

  function bindSettings() {
    if (keysBound) return;
    keysBound = true;
    bindDefaultView();
    bindLampMode();
    bindFeedback();

    // 主播管理：填 UID → 检测 → 选来源 → 保存 / 删除
    var stProbeBtn = document.getElementById('st-probe');
    if (stProbeBtn) stProbeBtn.addEventListener('click', probeStation);
    var stMid = document.getElementById('st-mid');
    if (stMid) {
      stMid.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') probeStation();      // 输入框里回车即检测
      });
    }
    var stSaveBtn = document.getElementById('st-save');
    if (stSaveBtn) stSaveBtn.addEventListener('click', saveStation);
    var stList = document.getElementById('st-list');
    if (stList) {
      stList.addEventListener('click', function (e) {
        var t = e.target;
        // 点主播名 → 行内改名（弹输入框，Enter 存、Esc 取消）
        var r = t && t.closest ? t.closest('[data-st-rename]') : null;
        if (r) {
          renameStation(r.getAttribute('data-st-rename'),
                        r.getAttribute('data-st-mid'), r);
          return;
        }
        // ▾ → 在该行下面展开「按头像色块占比」的候选色
        var p = t && t.closest ? t.closest('[data-st-pal]') : null;
        if (p) { toggleRowPalette(p.getAttribute('data-st-pal'), p); return; }
        // 候选色块 → 选中即存
        var sw = t && t.closest ? t.closest('.st-swatch[data-color]') : null;
        if (sw) { pickRowColor(sw); return; }
        // 「自定义」→ 开系统色盘
        var cu = t && t.closest ? t.closest('[data-st-custom]') : null;
        if (cu) { openCustomColor(cu.getAttribute('data-st-custom')); return; }
        // ☆ → 把这位设为默认（主站）
        var mk = t && t.closest ? t.closest('[data-st-main]') : null;
        if (mk) { setMainStation(mk.getAttribute('data-st-main')); return; }
        var b = t && t.closest ? t.closest('[data-st-del]') : null;
        if (b) deleteStation(b.getAttribute('data-st-del'));
      });
      // 行首色点就是颜色盘：改完直接存，不用再去点保存
      stList.addEventListener('change', function (e) {
        var c = e.target;
        if (c && c.getAttribute && c.getAttribute('data-st-color')) {
          saveStationColor(c.getAttribute('data-st-color'),
                           c.getAttribute('data-st-mid'), c.value);
        }
      });
    }

    /* 候选面板里的「自定义」用的系统色盘。做成一个藏在卡片里的 input，
       而不是每行各带一个 —— 面板是动态插的，带在行里会被重渲染冲掉。 */
    var palCustom = document.getElementById('st-pal-custom');
    if (palCustom) {
      palCustom.addEventListener('change', function () {
        var s = findStation(palCustom.getAttribute('data-for') || '');
        if (s) saveStationColor(s.id, s.mid, palCustom.value);
      });
    }

    var autoBtn = document.getElementById('st-accent-auto');
    if (autoBtn) {
      autoBtn.addEventListener('click', function () {
        if (stProbe && stProbe.face) stAccentAuto(stProbe.face);
        else stTip('先点「检测」，拿到头像之后才能取色');
      });
    }

    /* 添加表单里的候选色块：点一下写进左边色盘即可，不立即保存 ——
       这一位的颜色要跟着「保存」一起提交（和显示名、来源一个节奏）。 */
    var palBox = document.getElementById('st-palette');
    if (palBox) {
      palBox.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('.st-swatch[data-color]') : null;
        if (!b) return;
        var hex = b.getAttribute('data-color');
        var input = document.getElementById('st-accent');
        if (input) input.value = hex;
        var all = palBox.querySelectorAll('.st-swatch');
        for (var i = 0; i < all.length; i++) all[i].classList.toggle('on', all[i] === b);
        var note = document.getElementById('st-accent-note');
        if (note) { note.hidden = false; note.textContent = '已选 ' + hex + '。'; }
      });
    }

    // 自动分段：开关 + 手动给最新一期排队，状态轮询在 renderSettings 里起
    el.segAuto.addEventListener('change', function () {
      postJSON('/api/segments/auto', { on: el.segAuto.checked }).then(segPoll);
    });

    // 回放清单：强制重新发现（改了 UID / 换了系列后用）。all=true 刷全部 ——
    // 服务端会在每位之间留间隔，避免被 B 站风控挡下
    if (el.seriesRefresh) {
      el.seriesRefresh.addEventListener('click', function () {
        var tip = document.getElementById('series-state');
        el.seriesRefresh.disabled = true;
        if (tip) tip.textContent = '正在重新获取（逐个主播、每位之间留间隔，约十几秒）…';
        postJSON('/api/series/refresh', { all: true })
          .then(function (d) {
            var fails = ((d && d.results) || []).filter(function (x) { return x.error; });
            if (tip) {
              tip.textContent = fails.length
                ? '部分失败：' + fails.map(function (x) {
                    return x.id + '（' + x.error + '）';
                  }).join('；')
                : '已重新获取 ✓';
            }
            seriesPoll();
          })
          .catch(function () { if (tip) tip.textContent = '请求失败，请重试'; })
          .then(function () { el.seriesRefresh.disabled = false; });
      });
    }

    el.segRun.addEventListener('click', function () {
      var p = state.all && state.all[0];
      if (!p) { el.segState.textContent = '录播清单还没载入'; return; }
      postJSON('/api/segments/run', { bvid: p.bvid }).then(function (d) {
        el.segState.textContent = d.error ? d.error : ('已排队：' + p.title);
        segPoll();
      });
    });

    // 书签模式：直连（零提示但不能启动程序）/ 协议（能启动，首次要过浏览器授权）
    el.protoDirect.addEventListener('change', function () {
      protoDirect = el.protoDirect.checked;
      store.set(KEY_PROTO_DIRECT, protoDirect);
      renderProtoLink();
      protoPoll();
    });

    // 桌面快捷方式：比书签更彻底 —— 直接指向 EXE、不经过浏览器，零授权零提示
    el.shortcutCreate.addEventListener('click', function () {
      el.shortcutState.textContent = '正在创建…';
      el.shortcutCreate.disabled = true;
      postJSON('/api/shortcut/create', {}).then(function (d) {
        el.shortcutState.textContent = d.error
          ? d.error
          : '已创建：' + d.path + '\n双击它就会启动程序并打开网页（已在运行时直接打开页面）。';
      }).catch(function () {
        el.shortcutState.textContent = '创建失败，请重试。';
      }).then(function () { el.shortcutCreate.disabled = false; });
    });

    // 自定义协议：注册后书签 replayradio://open 就能拉起本程序
    el.protoReg.addEventListener('click', function () {
      postJSON('/api/protocol/register', {}).then(function (d) {
        el.protoState.textContent = d.error ? d.error : '已注册，现在可以把书签拖进书签栏了。';
        protoPoll();
      });
    });
    el.protoUnreg.addEventListener('click', function () {
      postJSON('/api/protocol/unregister', {}).then(function (d) {
        el.protoState.textContent = d.error ? d.error : '已取消注册（书签不再能启动程序）。';
        protoPoll();
      });
    });
    // 拿不到 /api/protocol（服务刚起或离线）时也要先把书签与说明按当前模式渲染出来，
    // 否则链接会停在 href="#" 的空壳上
    el.protoDirect.checked = protoDirect;
    renderProtoLink();

    el.keysList.addEventListener('click', function (e) {
      var del = e.target.closest('[data-key-del]');
      if (del) {
        delete keyMap[del.getAttribute('data-key-del')];
        saveKeys(); renderSettings();
        el.keysTip.textContent = '已清除该快捷键。';
        return;
      }
      var btn = e.target.closest('[data-key-btn]');
      if (btn) startRecord(btn.getAttribute('data-key-btn'), btn);
    });
    el.keysReset.addEventListener('click', function () {
      if (!Object.keys(keyMap).length) {
        el.keysTip.textContent = '现在还没有绑定任何快捷键。'; return;
      }
      keyMap = {}; saveKeys(); renderSettings();
      el.keysTip.textContent = '已全部清除。';
    });

    // 全局捕获：任意视图、任意焦点都能触发；录制态优先处理
    document.addEventListener('keydown', function (ev) {
      if (recording) {
        ev.preventDefault();
        ev.stopPropagation();
        if (ev.key === 'Escape') {
          recording = null; renderSettings();
          el.keysTip.textContent = '已取消。';
          return;
        }
        var combo = comboOf(ev);
        if (!combo) return;                        // 还在按修饰键，继续等
        var name = actionName(recording);
        Object.keys(keyMap).forEach(function (k) {  // 同一个组合只能属于一个动作
          if (keyMap[k] === combo && k !== recording) delete keyMap[k];
        });
        keyMap[recording] = combo;
        saveKeys();
        recording = null;
        renderSettings();
        el.keysTip.textContent = '已绑定：' + name + ' → ' + comboLabel(combo) + '。';
        return;
      }

      var hit = comboOf(ev);
      if (!hit) return;
      // 在输入框里打字时不劫持裸按键；带 Ctrl/Alt/Meta 的组合仍然全局生效
      var t = ev.target;
      var typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA'
                         || t.tagName === 'SELECT' || t.isContentEditable);
      if (typing && !(ev.ctrlKey || ev.altKey || ev.metaKey)) return;
      for (var i = 0; i < KEY_ACTIONS.length; i++) {
        if (keyMap[KEY_ACTIONS[i].id] === hit) {
          ev.preventDefault();
          ev.stopPropagation();
          KEY_ACTIONS[i].run();
          return;
        }
      }
    }, true);
  }

  function startRecord(id, btn) {
    recording = id;
    Array.prototype.forEach.call(el.keysList.querySelectorAll('.key-combo'), function (b) {
      b.classList.remove('recording');
      b.textContent = comboLabel(keyMap[b.getAttribute('data-key-btn')]);
    });
    btn.classList.add('recording');
    btn.textContent = '按下按键…（Esc 取消）';
    el.keysTip.textContent = '正在录制「' + actionName(id) + '」，请按下要用的组合键。';
  }

  /* 回放来源状态：每位主播各自「自动发现到了哪个系列 / 为什么没拿到」 */
  function seriesPoll() {
    var tip = document.getElementById('series-state');
    if (!tip) return;
    fetch('/api/stations').then(function (r) { return r.json(); }).then(function (d) {
      var rows = ((d && d.stations) || []).map(function (s) {
        var sr = s.series || {};
        var tail;
        if (sr.id) {
          // 系列与合集取归档的接口不同，显示上也分开写 —— 免得用户拿着一个合集 ID
          // 去「系列」里找而找不到（kind 由后端随来源一起给出）
          var what = sr.kind === 'season' ? '合集 ' : (sr.kind === 'series' ? '系列 ' : '来源 ');
          tail = what + sr.id + (sr.total ? ' · ' + sr.total + ' 场' : '')
            + '（' + (sr.source === 'config' ? '已在设置里指定' : '自动发现') + '）';
        } else if (sr.error) {
          tail = '没拿到：' + sr.error;
        } else {
          tail = '还没拿到，后台重试中';
        }
        return (s.short || s.name) + '：' + tail;
      });
      tip.textContent = rows.join('\n');
    }).catch(function () { tip.textContent = '读不到回放来源状态（服务未启动？）'; });
  }

  /* ---------------------------------------------------------- 主播管理（设置页）
     换主播原本只能手改 data/stations.json。这里把「探测 → 选来源 → 保存 / 删除」
     搬进页面：名字与房间号由探测填好，来源默认自动发现（留空），
     只有用户**显式**选了某个系列才写死 —— 写死后新系列不会再自动跟上。 */
  var stProbe = null;                 // 最近一次探测结果，保存时用来补字段

  function stTip(html) {
    var t = document.getElementById('st-state');
    if (t) t.innerHTML = html || '';
  }

  function renderStationsCard() {
    var box = document.getElementById('st-list');
    if (!box) return;
    var list = STATIONS || [];
    if (!list.length) {
      box.innerHTML = '<p class="live-note">还没读到主播列表。</p>';
      return;
    }
    box.innerHTML = list.map(function (s) {
      var meta = [];
      if (s.mid) meta.push('UID ' + s.mid);
      if (s.room) meta.push('房间 ' + s.room);
      // /api/stations 给的是 station_head 结构：来源 ID 在 series.id 里，
      // 是否「手填」要看 series.source（config / auto / pending）——
      // 只看「有没有 id」会把自动发现到的也标成「已指定」（issue #2）。
      var srcId = (s.series && s.series.id) || s.series_id || '';
      var srcManual = ((s.series && s.series.source) || '') === 'config'
        || (!s.series && !!s.series_id);
      meta.push(srcId
        ? ('来源 ' + srcId + (srcManual ? '（已指定）' : '（自动发现）'))
        : '来源自动发现');
      /* 名与元信息分两行 —— 原来挤在一行时，UID/房间号那串没有宽度约束，
         会把主播名压到几乎看不见（自定义 UID 变长后更明显）。
         行首那个圆点本身就是 <input type="color">，点一下就能改这位的板块色；
         紧跟的 ▾ 展开「按头像色块占比」算出来的候选色（face 不进属性，
         点击时按 id 现查 —— 免得 URL 里的特殊字符在属性里要额外转义）。 */
      return '<div class="st-row">'
        + '<input type="color" class="st-dot" data-st-color="' + esc(s.id) + '"'
        + ' data-st-mid="' + esc(s.mid || '') + '"'
        + ' value="' + esc(themeHex(s.accent) || '#8a8a95') + '"'
        + ' title="点这里改「' + esc(s.short || s.name || s.id) + '」的板块颜色">'
        + '<button type="button" class="st-dot-more" data-st-pal="' + esc(s.id) + '"'
        + ' title="按头像挑几个颜色">▾</button>'
        + '<div class="st-row-main">'
        + '<div class="st-row-name">'
        + '<span class="st-name" data-st-rename="' + esc(s.id) + '"'
        + ' data-st-mid="' + esc(s.mid || '') + '"'
        + ' title="点一下改显示名">' + esc(s.name || s.short || s.id) + '</span>'
        + (s.main ? ' <b>（主站）</b>' : '') + '</div>'
        + '<div class="st-row-meta">' + esc(meta.join(' · ')) + '</div>'
        + '</div>'
        /* 主站 = 「没特别指定时默认用谁」（顶栏品牌名、没手动选过板块时的兜底）。
           非主站行给个星标按钮，点一下上位；已经是主站的那位不再显示按钮，
           免得出现「点自己」这种无意义动作。
           删除按钮**所有行都有**（主站以前没有，于是删不掉）—— 删掉主站后
           服务端会把主站让给剩下的第一位，删光了就回到首屏引导。 */
        + '<div class="st-row-act">'
        + (s.main ? ''
           : '<button class="st-act" type="button" data-st-main="' + esc(s.id) + '"'
             + ' title="设为默认（主站）">☆</button>')
        + '<button class="key-del" type="button" title="删除"'
        + ' data-st-del="' + esc(s.id) + '">×</button>'
        + '</div>'
        + '</div>';
    }).join('');
  }

  function stRefreshUI() {
    // fetchStations 有 30 秒缓存；服务端改完文件已经主动失效过，这里拿到的是新的
    fetchStations().then(function () {
      renderLamps();
      renderMixedNote();
      renderStationsCard();
      // 颜色可能刚被改过 —— 立刻重算主题，不用等下次重载才看到
      var cur = findStation(ST);
      if (cur) {
        ST_TINT = stationTint(ST_SET);
        applyTheme(mixAccents(ST_SET) || cur.accent);
      }
    });
  }

  /* 按头像挑板块色：算出色块占比，把前几个当候选摆出来，默认落在一个够鲜艳的
     候选上（占比最大的往往是一大块灰白，拿它当主题色等于没上色）。
     图片必须走 /api/img 代理 —— 直连 hdslb 是跨域，canvas 读不出像素。 */
  function stAccentAuto(face) {
    var input = document.getElementById('st-accent');
    var note = document.getElementById('st-accent-note');
    var box = document.getElementById('st-palette');
    if (!input) return;
    if (note) { note.hidden = false; note.textContent = '正在按头像算色块占比…'; }
    if (box) { box.hidden = true; box.innerHTML = ''; }
    paletteFromImage('/api/img?u=' + b64url(face)).then(function (list) {
      if (!input) return;
      if (!list.length) {
        if (note) note.textContent = '头像里没挑到合适的颜色，手动选一个吧。';
        return;
      }
      var def = pickAccent(list);
      input.value = def;
      if (box) {
        box.innerHTML = paletteHTML(list, def);
        box.hidden = false;
      }
      if (note) {
        note.innerHTML = '按头像的色块占比挑出 <b>' + list.length + '</b> 个候选，'
          + '点一下就换。不满意也可以用左边的色盘自己调。';
      }
    });
  }

  /* 改一位已有主播的板块色。复用同一个 save 接口（它按 id/mid 更新），
     所以后端不用新增东西。mid 是必填 —— 接口用它验身份。 */
  function saveStationColor(id, mid, hex) {
    if (!id || !mid || !hex) return;
    postJSON('/api/stations/save', { mid: mid, id: id, accent: hex })
      .then(function (d) {
        if (d.error) { stTip('<b>' + esc(d.error) + '</b>'); return; }
        stTip('「' + esc(id) + '」的板块颜色已更新 ✓');
        stRefreshUI();
      })
      .catch(function () { stTip('改色失败，请重试'); });
  }

  /* ---------------- 主播行里的「按头像挑色」面板 ----------------

     ▾ 点开 → 在该行下方插一条候选色带（色块 + 占比 + 自定义）。
     候选是按头像的色块占比算的，和添加表单里那套完全一样。

     每个主播只算一次：头像不变、占比就不会变，取过就缓存住，
     免得反复点开反复解码图片。 */
  var _palCache = {};

  function closeRowPalettes() {
    var all = document.querySelectorAll('.st-row-palette');
    for (var i = 0; i < all.length; i++) {
      if (all[i].parentNode) all[i].parentNode.removeChild(all[i]);
    }
  }

  function toggleRowPalette(id, btn) {
    var row = btn && btn.closest ? btn.closest('.st-row') : null;
    if (!row) return;
    var next = row.nextElementSibling;
    var opened = !!(next && next.classList && next.classList.contains('st-row-palette'));
    closeRowPalettes();                     // 同时只留一条，免得页面越点越长
    if (opened) return;                     // 再点一次 = 收起

    var s = findStation(id) || {};
    var pan = document.createElement('div');
    pan.className = 'st-row-palette';
    pan.setAttribute('data-for', id);
    pan.innerHTML = '<span class="st-pal-load">正在按头像算色块占比…</span>';
    row.parentNode.insertBefore(pan, row.nextSibling);

    function fill(items) {
      var cur = (findStation(id) || {}).accent || '';
      var html = items.length
        ? paletteHTML(items, cur)
        : '<span class="st-pal-load">头像里没挑到合适的颜色，用「自定义」吧</span>';
      pan.innerHTML = html
        + '<button type="button" class="st-swatch st-swatch-cus"'
        + ' data-st-custom="' + esc(id) + '"><i></i><span>自定义</span></button>';
    }

    if (_palCache.hasOwnProperty(id)) { fill(_palCache[id]); return; }
    if (!s.face) { fill([]); return; }
    paletteFromImage('/api/img?u=' + b64url(s.face)).then(function (items) {
      _palCache[id] = items;
      if (pan.parentNode) fill(items);       // 期间可能已经被收起
    });
  }

  /* 点候选色块 → 直接存（保存成功后 stRefreshUI() 重建列表，面板随之收起）。 */
  function pickRowColor(sw) {
    var pan = sw.closest ? sw.closest('.st-row-palette') : null;
    var id = pan ? (pan.getAttribute('data-for') || '') : '';
    var s = findStation(id);
    var hex = sw.getAttribute('data-color');
    if (!s || !hex) return;
    saveStationColor(s.id, s.mid, hex);
  }

  /* 「自定义」→ 借一个藏在卡片里的系统色盘（值先设成当前色）。 */
  function openCustomColor(id) {
    var s = findStation(id);
    var el = document.getElementById('st-pal-custom');
    if (!s || !el) return;
    el.value = themeHex(s.accent) || '#8a8a95';
    el.setAttribute('data-for', id);
    el.click();
  }

  /* 改一位已有主播的显示名。名字有两处用途：各处标题（name）与窄栏短名（short），
     自定义时一起写 —— 只改一处会出现「顶栏一个名字、列表里另一个名字」。
     复用同一个 save 接口（它按 id/mid 更新），后端不用新增东西。 */
  function renameStation(id, mid, host) {
    if (!host || host.getAttribute('data-editing')) return;
    var cur = host.textContent || '';
    host.setAttribute('data-editing', '1');
    // 那一行默认带省略号，改名时得让输入框能伸出来
    if (host.parentNode && host.parentNode.classList) {
      host.parentNode.classList.add('st-row-name-editing');
    }
    host.innerHTML = '<input class="st-rename-input" type="text" spellcheck="false">'
      + '<button class="btn small primary st-rename-ok" type="button">保存</button>'
      + '<button class="btn small ghost st-rename-no" type="button">取消</button>';
    var input = host.querySelector('.st-rename-input');
    input.value = cur;
    input.focus();
    input.select();

    function finish(ok) {
      var v = (input.value || '').trim();
      if (!ok || !v || v === cur) { stRefreshUI(); return; }   // 取消 / 没改：还原
      postJSON('/api/stations/save', { mid: mid, id: id, name: v, short: v })
        .then(function (d) {
          if (d.error) { stTip('<b>' + esc(d.error) + '</b>'); return; }
          stTip('显示名已改为「' + esc(v) + '」✓');
          stRefreshUI();
        })
        .catch(function () { stTip('改名失败，请重试'); });
    }
    host.querySelector('.st-rename-ok').onclick = function () { finish(true); };
    host.querySelector('.st-rename-no').onclick = function () { finish(false); };
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    });
  }

  function probeStation() {
    var input = document.getElementById('st-mid');
    var sel = document.getElementById('st-source');
    var box = document.getElementById('st-source-box');
    var note = document.getElementById('st-source-note');
    var save = document.getElementById('st-save');
    var nameBox = document.getElementById('st-name-box');
    var nameInput = document.getElementById('st-name');
    var mid = (input.value || '').trim();
    if (!mid) { stTip('先填主播 UID'); return; }
    stTip('正在检测…');
    var colorBox = document.getElementById('st-color-box');
    var accentNote = document.getElementById('st-accent-note');
    stProbe = null;
    if (box) box.hidden = true;
    if (note) note.hidden = true;
    if (save) save.hidden = true;
    if (colorBox) colorBox.hidden = true;
    if (accentNote) accentNote.hidden = true;
    if (nameBox) nameBox.hidden = true;
    postJSON('/api/stations/probe', { mid: mid })
      .then(function (d) {
        if (d.error) { stTip('<b>' + esc(d.error) + '</b>'); return; }
        stProbe = d.probe || null;
        if (stProbe && stProbe.mid && stProbe.mid !== mid) {
          mid = stProbe.mid;
          input.value = mid;      // 直播间链接/房间号 → 换成真实 UID
        }
        var srcs = (stProbe && stProbe.sources) || [];
        sel.innerHTML = '<option value="">自动（推荐：以后新系列会自己跟上）</option>'
          + srcs.map(function (s) {
              return '<option value="' + esc(s.id) + '">'
                + esc((s.name || s.id) + '（' + s.total + ' 个）') + '</option>';
            }).join('');
        if (stProbe && stProbe.suggested) sel.value = stProbe.suggested;
        box.hidden = false;
        save.hidden = false;
        if (nameBox) {
          nameBox.hidden = false;
          if (nameInput) nameInput.value = (stProbe && stProbe.name) || '';
        }
        if (note) {
          note.hidden = !!srcs.length;
          if (!srcs.length) {
            note.innerHTML = '这位的「合集和系列」里还没有内容 —— '
              + '加进来也能用，但回放清单会是空白的。';
          }
        }
        if (colorBox) colorBox.hidden = false;
        if (stProbe && stProbe.face) stAccentAuto(stProbe.face);   // 自动按头像配色
        var who2 = esc((stProbe && stProbe.name) || ('UID ' + mid));
        if (stProbe && stProbe.via_room) {
          stTip('你填的是直播间 <b>' + esc(stProbe.via_room) + '</b>，已换算为 UID <b>'
            + esc(mid) + '</b>（' + who2 + '），确认无误就点保存。');
        } else {
          stTip('查到 <b>' + who2 + '</b>'
            + ((stProbe && stProbe.room) ? '，房间号 ' + esc(stProbe.room) : '')
            + '，确认无误就点保存。');
        }
      })
      .catch(function () { stTip('检测失败，请重试'); });
  }

  function saveStation() {
    var sel = document.getElementById('st-source');
    var mid = (stProbe && stProbe.mid)
      ? stProbe.mid : (document.getElementById('st-mid').value || '').trim();
    if (!mid) { stTip('先填主播 UID'); return; }
    var body = { mid: mid };
    // 这位已经在列表里就带上它的 id：明确是「更新这一位」。
    // 不带的话服务端会把 id 退化成 mid，而 id 同时是数据目录名 —— 对不上。
    var exist = (STATIONS || []).filter(function (s) {
      return String(s.mid) === mid;
    })[0];
    if (exist) body.id = exist.id;
    if (stProbe) {
      if (stProbe.name) body.name = stProbe.name;
      if (stProbe.room) body.room = stProbe.room;
    }
    // 显示名：检测出来的名字只是默认值，用户改过就以改过的为准
    var nmEl = document.getElementById('st-name');
    var nm = nmEl ? (nmEl.value || '').trim() : '';
    if (nm) { body.name = nm; body.short = nm; }
    var sid = (sel.value || '').trim();
    /* ⚠️ 必须**无条件**带上 series_id：以前只在非空时才发，于是「选自动 + 保存」
       的请求里根本没有这个键，服务端按「没传就不动」处理 —— 旧的 series_id 永远
       留在文件里，页面还提示「已保存」。空串是合法的「回到自动发现」（见 _station_field）。 */
    body.series_id = sid;
    var acc = document.getElementById('st-accent');
    if (acc && acc.value) body.accent = acc.value;   // 检测时自动取的，用户改过就用改过的
    stTip('正在保存…');
    postJSON('/api/stations/save', body)
      .then(function (d) {
        if (d.error) { stTip('<b>' + esc(d.error) + '</b>'); return; }
        stTip(sid ? '已保存 ✓（来源已写死为这个系列，以后不再自动发现）' : '已保存 ✓');
        stRefreshUI();
      })
      .catch(function () { stTip('保存失败，请重试'); });
  }

  /* 把某位设为默认板块（主站）。主站只决定「没特别指定时用谁」——顶栏品牌名、
     没手动选过板块时的兜底那一位；各板块的数据各存各的，换主站不搬也不动数据。 */
  function setMainStation(id) {
    var s = findStation(id);
    var nm = (s && (s.name || s.short)) || id;
    if (!window.confirm('把「' + nm + '」设为默认板块（主站）？\n\n'
      + '主站是没特别指定时使用的那一位：顶栏品牌名、没手动选过板块时的兜底板块都跟着它。\n'
      + '各主播的回放清单与分段互不影响，也不会因此搬动。')) return;
    postJSON('/api/stations/main', { id: id })
      .then(function (d) {
        if (d.error) { stTip('<b>' + esc(d.error) + '</b>'); return; }
        // 品牌名、兜底板块、分段加载路径都要跟着换，整页重载最干净
        location.reload();
      })
      .catch(function () { stTip('设置失败，请重试'); });
  }

  function deleteStation(id) {
    var s = findStation(id);
    var nm = (s && (s.name || s.short)) || id;
    var isMain = !!(s && s.main);
    var others = (STATIONS || []).filter(function (x) { return x.id !== id; });
    var msg = '删除「' + nm + '」？\n\n只是从列表里移除；已经抓下来的回放清单与分段仍留在本机。';
    if (isMain) {
      msg += others.length
        ? '\n\n它现在是主站（默认板块）。删除后主站会交给剩下的第一位。'
        : '\n\n它是最后一位主播，删除后会回到首次添加的引导页。';
    }
    if (!window.confirm(msg)) return;
    postJSON('/api/stations/delete', { id: id })
      .then(function (d) {
        if (d.error) { stTip('<b>' + esc(d.error) + '</b>'); return; }
        // 「在看谁」里可能还留着它的 id：不清掉的话下次加载会去找一个不存在的板块
        ST_SET = ST_SET.filter(function (x) { return x !== id; });
        if (ST === id) ST = ST_SET.length ? ST_SET[0] : '';
        saveStations();
        if (ST === id || !ST) {
          // 删掉的正是在看的这一位：整页重载，和「点灯切换」走同一条路
          location.reload();
          return;
        }
        stTip('已删除 ✓');
        stRefreshUI();
      })
      .catch(function () { stTip('删除失败，请重试'); });
  }

  function renderSettings() {
    bindSettings();
    bindCdnFix();               // 线路修复开关（幂等）
    syncDefaultViewUI();        // 幂等：已经填过就直接返回（见 syncDefaultViewUI 里的守卫）
    syncLampModeUI();
    syncFeedbackUI();
    renderStationsCard();
    el.keysList.innerHTML = KEY_ACTIONS.map(function (a) {
      var c = keyMap[a.id];
      return '<div class="key-row">'
        + '<span class="key-name">' + esc(a.name)
        + (a.scope ? '<span class="key-scope">' + esc(a.scope) + '</span>' : '')
        + '</span>'
        + '<button class="key-combo' + (c ? ' set' : '') + '" type="button"'
        + ' data-key-btn="' + a.id + '">' + esc(comboLabel(c)) + '</button>'
        + '<button class="key-del" type="button" title="清除"'
        + ' data-key-del="' + a.id + '"' + (c ? '' : ' hidden') + '>×</button>'
        + '</div>';
    }).join('');
    protoPoll();
    seriesPoll();
  }

  // 书签两种模式：
  //   直连 —— 书签指向 http://127.0.0.1:8765/，点一下直接进网页、零提示；
  //           但**只能打开已经在运行的程序，不能启动它**。http:// 是浏览器保留协议，
  //           技术上无法关联到本地 EXE（否则恶意网页就能拉起任意本地程序），
  //           所以「直连 + 能启动」在浏览器里不可能同时成立 —— 这是安全边界，不是实现问题。
  //   协议 —— 书签指向 replayradio://open，程序没在跑也能一点拉起；代价是浏览器会先问一次
  //           「要打开噼里啪啦吗」。那是浏览器给出的确认框，网页关不掉。
  // 想要「一点就进 + 完全没有任何提示」，正解是**桌面快捷方式**（见设置页）：
  // 它直接指向 EXE、不经过浏览器，因此不存在授权那一层。
  /* 键名带 _v2：旧的 `xl_proto_direct`（默认直连那版）在用户浏览器里可能已经存了 true
     （只要点过一次开关就会落盘），沿用旧键名会让新的默认值失效、仍停在直连模式。
     换键名让旧值自然作废 —— 反正旧默认值本身就是要纠正的设计。 */
  var KEY_PROTO_DIRECT = 'xl_proto_direct_v2';
  var PROTO_URL = 'replayradio://open';
  var protoAutoTried = false;
  /* 默认「协议模式」而不是「直连」：直连书签虽然零提示，但它**打不开没在运行的电台**
     —— 刚开机点书签只会得到「无法连接」，用户被卡住且找不到入口
     （旧版直连时还把「注册 / 修复」按钮藏了）。书签的第一职责是「能把程序启动起来」，
     所以默认走协议书签；想零提示的用户可以切直连，代价在界面上写清楚。 */
  var protoDirect = store.get(KEY_PROTO_DIRECT, false) === true;

  function renderProtoLink(url) {
    if (protoDirect) {
      el.protoLink.setAttribute('href', location.origin + '/');
      el.protoLink.textContent = '▶ 打开噼里啪啦（直连）';
      el.protoHint.innerHTML = '直连：点书签直接进网页、没有任何提示。'
        + '但它<b>只能打开已经在运行的电台，不能把程序启动起来</b> —— '
        + '程序没在跑（比如刚开机）时点它会提示打不开。'
        + '要让书签也能启动程序，请关掉上面这个开关。';
    } else {
      el.protoLink.setAttribute('href', url || PROTO_URL);
      el.protoLink.textContent = '▶ 启动噼里啪啦';
      el.protoHint.innerHTML = '协议模式：程序没在跑时，点书签也能把它<b>启动起来</b>。'
        + '代价是浏览器会先问一次「要打开噼里啪啦吗」——'
        + '弹窗里若有「<b>始终允许</b>」就勾上，多数情况下以后不再问。'
        + '（这个确认框是浏览器的安全边界，网页关不掉；若你的浏览器每次都问，'
        + '就用下面的<b>桌面快捷方式</b> —— 那条路完全没有任何提示。）';
    }
  }

  function protoPoll() {
    fetch('/api/protocol').then(function (r) { return r.json(); }).then(function (d) {
      el.protoDirect.checked = protoDirect;
      renderProtoLink(d.url);
      /* 协议模式下若还没注册就自动注册一次：不注册的话那块注册表项不存在，
         点协议书签浏览器会「找不到关联程序」，书签等于废的。
         只写 HKEY_CURRENT_USER、不需要管理员权限，随时可用「取消注册」撤销。
         只自动试一次，失败就交回给用户手点，避免反复重试。 */
      if (!protoDirect && d.supported && !d.registered && !protoAutoTried) {
        protoAutoTried = true;
        el.protoState.textContent = '正在自动注册协议…';
        postJSON('/api/protocol/register', {}).then(function (r2) {
          if (r2.error) { el.protoState.textContent = '自动注册失败：' + r2.error; return; }
          protoPoll();
        }).catch(function () {
          el.protoState.textContent = '自动注册失败，请点上面的「注册 / 修复」。';
        });
        return;
      }
      var s;
      if (protoDirect) {
        s = '当前：直连书签（点击零提示，但程序必须已经在运行、不能启动程序）。'
          + (d.supported
             ? '协议目前' + (d.registered ? '已注册' : '未注册') + '，切回协议模式才会用到它。'
             : '源码运行模式：协议不需要注册（注册的目标得是本程序的 EXE）。');
      } else if (!d.supported) {
        s = '源码运行模式：不需要注册（注册的目标得是本程序的 EXE）。';
      } else if (d.registered) {
        s = '已注册 ✓ 这条书签能把程序启动起来。\n'
          + '还没加书签的话：把上面那条链接拖到书签栏即可；'
          + '首次点击时浏览器会问一次，弹窗里有「始终允许」就勾上。\n'
          + '想完全不要提示：点下面的「创建桌面快捷方式」。';
      } else {
        s = '未注册 —— 点上面的「注册 / 修复」，书签才能启动程序。\n'
          + '（只写 HKEY_CURRENT_USER，不需要管理员权限）';
      }
      el.protoState.textContent = s;
    }).catch(function () { /* 服务未起时静默 */ });
  }

  var segTimer = null;
  var segBusy = false;

  function segPoll() {
    fetch('/api/segments/status').then(function (r) { return r.json(); }).then(function (d) {
      el.segAuto.checked = !!d.auto;
      var cov = d.coverage || {};
      var line = 'ffmpeg：' + (d.ffmpeg ? '已找到' : '未找到（分段需要 ffmpeg）')
        + ' · 边界精修：' + (d.refine ? '可用' : '不可用（缺 numpy/pillow，只用音频分析）')
        + ' · 已有分段 ' + (cov.have || 0) + ' / ' + (cov.total || 0) + ' 个分P';
      if (d.running) line += ' · 正在处理 ' + (d.current || '');
      else if ((d.queue || []).length) line += ' · 排队 ' + d.queue.length + ' 个';
      el.segNote.textContent = line;
      segBar(d, cov);

      var out = [];
      if (d.error) out.push('错误：' + d.error);
      if ((d.log || []).length) out.push(d.log.slice(-3).join(' '));
      var last = (d.done || [])[(d.done || []).length - 1];
      if (last) {
        out.push(last.ok
          ? ('上一次：' + (last.title || last.bvid) + '，新算 ' + last.processed
             + ' 个分P（跳过 ' + last.skipped + '），共 ' + last.segments
             + ' 个分P有分段 · 刷新页面即可看到')
          : ('上一次失败：' + (last.error || '')));
      }
      // 扫描是每次抓清单都做的（不管有没有活干），它才是「这功能还活着吗」的证据
      if (d.checked_at) {
        var ck = d.checked || {};
        out.push('最近核对：' + dayStamp(new Date(d.checked_at * 1000))
          + '（' + (ck.missing ? '还有 ' + ck.missing + ' 期待补'
                              : '清单里的分P 都分好段了') + '）');
      }
      el.segState.textContent = out.join('\n');
    }).catch(function () { /* 服务未起时静默 */ });
  }

  /* -------------------------------------------- 主界面：分段数据栏 */

  // 副行：正在跑就显示进度，否则显示「上次更新」——这两件事是轮流占用同一行的，
  // 因为用户在这一行只想问「数据是新的吗」。
  // 时间取持久化记录（seg_state.json），不用 segments.js 的 mtime：
  // 每次启动/换版本都会重写那个文件，mtime 会变成「刚刚」，等于撒谎。
  function segWhenText(d, cov) {
    var queue = (d.queue || []).length;
    if (d.running || queue) {
      return '正在更新：还有 ' + (queue + (d.running ? 1 : 0)) + ' 个投稿排队'
        + (d.current ? '（当前 ' + d.current + '）' : '')
        // 播放和补分段抢的是同一条出口带宽（本机到 B 站实测 1~1.4 MB/s），
        // 所以有人在看时分段会让路 —— 进度停住不是坏了，说清楚。
        + (d.media_busy ? ' · 有人在看，分段先让路' : '');
    }
    if (!d.ffmpeg) return '本机没找到 ffmpeg，分段功能不可用';
    var total = (cov || {}).total || 0, have = (cov || {}).have || 0;
    var last = d.last || {};
    /* 「上次更新」说的是**最后一次真正干活**的时间。没有待补的回放时它永远停在旧日期，
       于是界面一直显示「上次更新 9-29」—— 用户据此判定「自动更新坏了」，
       其实数据是全的（这件事已经让人误判两次了）。所以先看有没有缺口：
       全分完了就改说「最近核对」，用的 checked_at 是每次扫描都会写的时间戳。 */
    if (total && have >= total) {
      var c = d.checked_at || 0;
      var when = c ? ('最近核对 ' + dayStamp(new Date(c * 1000)) + '：') : '';
      return when + '清单里 ' + have + ' 个分P 全部分好段，没有待补的回放';
    }
    if (!last.at) return '还有 ' + (total - have) + ' 个分P 没分段 —— 点右侧按钮开始识别';
    var stamp = dayStamp(new Date(last.at * 1000));
    if (!last.ok) return '上次更新失败（' + stamp + '）：' + (last.error || '未知错误');
    return '上次更新：' + stamp + ' · 新算 ' + (last.processed || 0) + ' 个分P'
      + (last.title ? ' · ' + last.title : '');
  }

  function segBar(d, cov) {
    var total = cov.total || 0, have = cov.have || 0;
    el.segCov.textContent = '分段数据：' + have + ' / ' + total + ' 个分P'
      + (total ? '（' + Math.round(have * 100 / total) + '%）' : '')
      + ' · ' + fmtNum(cov.segments || 0) + ' 段';
    el.segBtn.disabled = segBusy || !d.ffmpeg;
    el.segWhen.textContent = segWhenText(d, cov);
    segProgress(d);
  }

  function durText(sec) {
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return sec + ' 秒';
    if (sec < 3600) return Math.floor(sec / 60) + ' 分 ' + pad2(sec % 60) + ' 秒';
    return Math.floor(sec / 3600) + ' 小时 ' + Math.floor((sec % 3600) / 60) + ' 分';
  }

  // 识别进度条：数字全部来自分析循环的实时上报（analyzed/total），
  // 剩余时间用「已完成音频秒数 / 已耗时」的实测速率推算 —— 不是拍脑袋。
  function segProgress(d) {
    var busy = d.running || ((d.queue || []).length > 0);
    if (!busy) { el.segProg.hidden = true; return; }
    el.segProg.hidden = false;

    var p = d.progress || {}, b = d.batch || {};
    // 音频与「已唱」浮层精修是并行的，各自上报各自的进度：
    // 工作量 = 音频已分析秒数 + 精修按同样长度折算，总工作量 = 音频总秒数 × phases。
    var at = p.audio_total || 0;
    var ad = Math.min(p.analyzed || 0, at || Infinity);
    var rr = p.refine_ratio || 0;
    var ph = p.phases || 1;
    var frac = null;
    var sub = at ? (ad + rr * at) / (at * ph) : 0;
    // 条的口径是「整批」：(已完成投稿数 + 当前投稿内的进度) / 总投稿数。
    // 这样跨分P、跨投稿都只增不减 —— 否则每个分P 跑完都会从 100% 跳回小百分比。
    var total = p.total || 0;
    if (b.total) {
      frac = (Math.min(b.done || 0, b.total)
        + (p.part_index ? ((p.part_index - 1) + sub) / p.parts : 0)) / b.total;
    } else if (p.part_index && p.parts) {
      frac = ((p.part_index - 1) + sub) / p.parts;
    } else if (total) {
      frac = sub;
    }
    if (frac !== null) {
      el.segProgFill.style.width = Math.max(1, Math.round(Math.min(1, Math.max(0, frac)) * 100)) + '%';
    }

    var out = [];
    if (b.total) out.push('第 ' + Math.min((b.done || 0) + 1, b.total) + ' / ' + b.total + ' 个投稿');
    if (p.parts > 1) out.push('分P ' + (p.part_index || 1) + '/' + p.parts);
    // 数字按「音频秒」显示，精修单独给百分比 —— 总进度（含精修）看条就够了，
    // 不把工作量口径（音频秒×phases）直接当秒数写出来误导人
    if (at) {
      out.push(ad < at ? ('音频 ' + fmtNum(ad) + ' / ' + fmtNum(at) + ' 秒')
                       : '音频 100%');
      if (ph > 1) out.push('浮层 ' + Math.round(rr * 100) + '%');
    }
    if (p.title && b.total > 1) out.push(p.title);
    out.push(p.stage || '准备中');

    // 速率要跑够一会儿才稳定，起步阶段先不给预计时间，免得数字乱跳
    var rate = (d.elapsed || 0) > 10 ? (d.done_seconds || 0) / d.elapsed : 0;
    if (rate > 0 && d.todo_seconds > 0) out.push('预计还需 ' + durText(d.todo_seconds / rate));
    else if (d.todo_seconds > 0) out.push('剩余约 ' + durText(d.todo_seconds) + ' 音频');
    el.segProgText.textContent = out.join(' · ');
  }

  // 「更新数据」：手动跑一次分段扫描，把所有还缺分段的分P 补齐（新回放优先）。
  // 与设置页的自动开关无关 —— 这是用户显式点的，不受 auto 与水位线限制。
  function segRefresh() {
    if (segBusy) return;
    segBusy = true;
    el.segBtn.disabled = true;
    el.segBtnText.textContent = '更新中…';
    var reset = function () {
      segBusy = false;
      el.segBtn.disabled = false;
      el.segBtnText.textContent = '更新数据';
    };
    postJSON('/api/segments/refresh', {}).then(function (d) {
      reset();
      if (!d.ok) { el.segWhen.textContent = d.error || '更新失败'; return; }
      if (!d.queued) {
        el.segWhen.textContent = d.missing_parts
          ? ('这 ' + d.missing_parts + ' 个分P 已在更新队列里')
          : '已是最新，没有缺分段的分P';
        return;
      }
      el.segWhen.textContent = '已排队 ' + d.queued + ' 个投稿（'
        + d.missing_parts + ' 个分P 待识别），正在后台更新…';
    }).catch(function (e) {
      reset();
      el.segWhen.textContent = '更新失败：' + (e && e.message ? e.message : e);
    });
  }

  /* ---------------------------------------------------------- 页面存活上报 */
  // 网页全关掉时把后台服务一起关掉：关闭/跳转用 sendBeacon 说一声（刷新会在宽限期内
  // 重新连上；bfcache 恢复不算关闭），心跳则兜住「浏览器崩溃、beacon 发不出去」的情况。

  var pageId = 'p' + Math.random().toString(36).slice(2) + Date.now().toString(36);

  function pageAlive() {
    fetch('/api/page/alive?cid=' + encodeURIComponent(pageId)).catch(function () {});
  }

  function pageSetup() {
    pageAlive();
    setInterval(pageAlive, 20000);
    /* 后台标签页被浏览器冻结时，上面的 20 秒定时器会**整个停掉** —— 服务端等不到心跳
       就会按「页面已关」退出，回来一刷新就是「端口不可达」。所以回到前台先立刻报到一次。 */
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) pageAlive();
    });
    window.addEventListener('pagehide', function (ev) {
      if (ev.persisted) return;                 // 进 bfcache：不是关闭，回来还要用
      try {
        navigator.sendBeacon('/api/page/bye',
          new Blob([JSON.stringify({ cid: pageId })], { type: 'application/json' }));
      } catch (e) { /* 没有 sendBeacon 的老浏览器：交给心跳兜底 */ }
    });
  }

  /* ---------------------------------------------------------- 视图路由 */

  var viewEntered = false;      // 路由时是否已播过入场动画
  var viewSwitchTimer = null;   // 切页时给 .wrap 临时开过渡，用完摘掉
  var veilTimer = null;         // 切换板块时延后盖过渡遮罩（先让用户看见灯的反馈）

  /* 切换板块的过渡收尾：新板块的内容已经渲染出来了，把遮罩撤掉。
     留一个最短停留 —— 数据来得太快时遮罩一闪而过，比不盖还刺眼。
     另有一道硬超时兜在 index.html 的内联脚本里（万一没走到这里，
     也不能把整个页面永久藏着）。 */
  function finishSwitchVeil() {
    var root = document.documentElement;
    if (!root.classList.contains('switching')) return;
    var at = 0;
    try {
      at = (JSON.parse(sessionStorage.getItem('xl_veil') || '{}') || {}).at || 0;
    } catch (e) { /* 忽略 */ }
    setTimeout(function () {
      root.classList.remove('switching');
      try { sessionStorage.removeItem('xl_veil'); } catch (e) { /* 忽略 */ }
    }, Math.max(0, 260 - (Date.now() - at)));
  }

  /* 首屏加载动画的收尾（DOM 与样式内联在 index.html，这里只负责撤）。
     同样留一个最短停留 —— 本地首屏常常几十毫秒就渲染完了，
     不设下限动画会「闪一下」，比没有还晃眼。 */
  var bootVeilTimer = null, bootVeilKill = null;
  function hideBootVeil() {
    var v = document.getElementById('boot-veil');
    if (!v || v.classList.contains('gone')) return;
    var t0 = window.__BOOT_T0 || 0;
    clearTimeout(bootVeilTimer);
    clearTimeout(bootVeilKill);
    bootVeilTimer = setTimeout(function () {
      v.classList.add('gone');
      bootVeilKill = setTimeout(function () {
        if (v.parentNode) v.parentNode.removeChild(v);
      }, 420);
    }, Math.max(0, 520 - (Date.now() - t0)));
  }

  /* 让当前视图播一次入场动画（淡入 + 轻微上移，220ms）。
     dir: 1 = 从右边进（往右点的标签），-1 = 从左边进，0 = 只淡入（首屏）。
     remove 之后再读一次 offsetWidth 是必需的 —— 同一帧内 remove+add 会被浏览器
     合并，动画不会重播（连点同一标签、或在两个视图间来回切都要能重播）。 */
  function enterView(dir) {
    var s = document.querySelector('.views > .view.active');
    if (!s) return;
    s.style.setProperty('--enter-x', (dir > 0 ? 16 : dir < 0 ? -16 : 0) + 'px');
    s.classList.remove('view-enter');
    void s.offsetWidth;
    s.classList.add('view-enter');
  }

  /* 顶栏那颗红色胶囊：它不属于任何标签，只是在标签之间滑过去。
     instant = 直接就位（首次 / 改窗口大小），不给过渡 ——
     否则页面一打开胶囊会从最左边「滑」到第一项。 */
  var tabPillTimer = null;

  function moveTabPill(instant) {
    var nav = document.querySelector('.tb-tabs');
    var pill = document.getElementById('tb-pill');
    var tab = nav && nav.querySelector('.tab.active');
    if (!nav || !pill || !tab) return;
    /* 放得下就居中，放不下就左对齐滚动（居中 + overflow 会把首尾标签藏进死区） */
    nav.classList.toggle('fit', nav.scrollWidth <= nav.clientWidth + 1);
    if (instant) pill.classList.remove('ready');
    pill.style.width = tab.offsetWidth + 'px';
    pill.style.height = tab.offsetHeight + 'px';
    /* ⚠️ 必须同时带上 offsetTop：`.tb-tabs` 有 `padding: 2px 0`，而胶囊是
       `position:absolute; top:0`（对齐的是 padding 之前的盒子）—— 只写 X 的话
       胶囊比标签高 2px，标签文字看着偏上、不在胶囊正中（用户截图的「DD」就是）。 */
    pill.style.transform = 'translate(' + tab.offsetLeft + 'px, ' + tab.offsetTop + 'px)';
    /* 标签条在窄屏/两行布局下是可横向滚动的：切页后必须把当前标签带回视口，
       否则「设置」这类靠后的页签永远停在屏幕外，看起来像没切过去。 */
    if (nav.scrollWidth > nav.clientWidth + 1) {
      var l = tab.offsetLeft, r = l + tab.offsetWidth;
      if (l < nav.scrollLeft) nav.scrollLeft = Math.max(0, l - 8);
      else if (r > nav.scrollLeft + nav.clientWidth) {
        nav.scrollLeft = r - nav.clientWidth + 8;
      }
    }
    if (instant) {
      void pill.offsetWidth;
      pill.classList.add('ready');
    }
  }

  function setView(name) {
    if (VIEWS.indexOf(name) < 0) name = 'live';
    /* DD 板块因不可抗力下线（2026-12-04）：标签已 hidden，但直达 #/dd、旧设置里的
       默认板块、收藏的链接都还可能把它送进来 —— 统一落到别的板块并提示一句。
       ⚠️ DD 的页面结构（#view-dd）、样式（.dd-*）、接口（/api/dd/*）、
       bindDD / ddSubLoad 全部**原样保留**；恢复时去掉 index.html 标签上的 hidden
       与本段守卫即可。 */
    if (name === 'dd') {
      var fb = store.get('xl_default_view', 'live');
      name = (fb !== 'dd' && VIEWS.indexOf(fb) >= 0) ? fb : 'live';
      if (/#\/dd\b/.test(location.hash)) {
        history.replaceState(null, '', '#/' + name);     // 别把 #/dd 留在地址栏里
      }
      setTimeout(function () {
        pvToast('因不可抗力，DD板块可能暂时（永久）离开了我们');
      }, 260);
    }
    if (name === 'settings' && !engineLoaded) {
      engineLoaded = true;
      loadEngines();
    }
    closeLampPanel();          // 切页时浮层不要悬在半空（它挂在 header 外，不会随内容消失）
    if (typeof emojiClose === 'function') emojiClose();
    var prev = state.view;
    /* 播放器只有一个：歌单要借走时间轴，直播间 / 监控室要抢走 <video>。
       去这几个页面之前先把录播看到的位置记下来（state.view 此刻还是旧值，
       replayPosNow 的守卫才判得对），回来时 resumeReplay / rebuildCycle 会接上。 */
    if (prev !== name && (name === 'playlist' || name === 'broadcast' || name === 'multi')
        && state.cycle && !state.playlistCycle) {
      state.replayMemo = replayPosNow() || state.replayMemo;
    }
    state.view = name;
    syncDocTitle();               // 标签页标题跟着当前板块名走
    /* 分P 入口按视图显隐（直播间没有分P）：paintNowPlaying 只在换段时跑，
       切板块不会触发，这里补一次，免得从录播切到直播间还留着一个按钮。 */
    partsRender();
    if (prev !== name) {
      // 两列宽度在这 260ms 里平滑过渡（主站侧栏 404px ↔ 非直播 288px），
      // 只在切页这一下开 transition —— 常驻的话拖窗口会变得迟钝。
      //
      // 顺序很讲究：**必须先让 transition 生效，再去改列定义**。
      // 两件事写在同一帧里的话，浏览器拿「变化前」的样式（transition: none）
      // 去判断，根本不会启动过渡（实测列宽依然是「啪」地跳过去）。
      // 读一次 offsetWidth 强制结算样式，过渡属性就位之后再改 view-other。
      document.body.classList.add('view-switching');
      if (viewSwitchTimer) clearTimeout(viewSwitchTimer);
      viewSwitchTimer = setTimeout(function () {
        document.body.classList.remove('view-switching');
      }, 340);
      void document.body.offsetWidth;
    }
    document.body.classList.toggle('view-other', name !== 'live');
    /* 侧栏收起状态只对录播页有意义（宽屏 + 三栏都在那一页）；
       切走时清掉，免得带着 side-*-off 进直播间/监控室改到它们的列定义。 */
    if (name !== 'live') {
      document.body.classList.remove('side-l-off', 'side-r-off');
      syncSideBtns();
    }
    /* 宽屏（body.theater）只对**有播放器主画面**的两页有意义：录播是三栏、
       直播间是左右分栏，CSS 里都单独写过。切到别的板块必须退出，否则：
       `body.theater .views{display:none}` 会把新板块的整块内容藏掉，而 theater 那条
       三栏网格又没在这些页定义 —— 页面空白，只剩录播的分段侧栏被该板块的列定义
       拉满整宽（用户 2026-11-12 反馈：宽屏下点「监控室」，整屏只剩「本场分段」列表）。
       返回录播时不自动恢复宽屏，与上面侧栏收起的处理口径一致。 */
    if (name !== 'live' && name !== 'broadcast' && document.body.classList.contains('theater')
        && el.btnTheater) {
      toggleTheater(false);
    }
    document.body.classList.toggle('view-multi', name === 'multi');
    document.body.classList.toggle('view-broadcast', name === 'broadcast');
    /* DD 板块自己也要一个 class：它整块全宽、播放器缩到后台。
       ⚠️ body 上只有这种**特例 class**，没有通用的 view-<name>（踩过一次）。 */
    document.body.classList.toggle('view-dd', name === 'dd');
    document.body.classList.toggle('view-recorder', name === 'recorder');
    document.body.classList.toggle('view-board', name === 'board');
    /* 弹幕板与监控室共用同一套「按房间的弹幕 feed」：
       进板子要绑定工具条 + 画列；离开板子把列的解绑（后端 WS 到点会自己停）。
       两边互斥：离开监控室要关面板，但**不能**在进弹幕板时把板子的 feed 一起清掉。 */
    if (name === 'board') { bindBoard(); renderBoard(); }
    else stopBoard();
    if (name !== 'multi') {
      // 离开监控室就收掉弹幕面板与轮询：不能让 6 条 B 站 WS 在后台跟着页面跑
      if (multiChatOpen) closeMultiChat();
      stopCellFeeds();
      if (name !== 'board') stopAllChatFeeds();
    }
    document.querySelectorAll('.tab').forEach(function (t) {
      t.classList.toggle('active', t.getAttribute('data-view') === name);
    });
    VIEWS.forEach(function (v) {
      var s = document.getElementById('view-' + v);
      if (s) s.classList.toggle('active', v === name);
    });
    moveTabPill();             // 胶囊滑到新激活的标签上
    if (prev !== name) {
      // 方向按标签条里的先后定：往右点就从右进，往左点就从左进
      var i0 = VIEWS.indexOf(prev), i1 = VIEWS.indexOf(name);
      enterView((i0 >= 0 && i1 >= 0) ? (i1 > i0 ? 1 : -1) : 0);
      viewEntered = true;      // 路由这一下已经播过，启动完成时别再播一次
    }

    // 监控室：切进来时才接流（不在首页就连 4 路，省带宽也省对面服务器）
    if (name === 'multi') { pauseReplayForMulti(); bindMulti(); renderMulti(); }
    // 离开监控室必须销毁：这几路是持续拉流的直播，不销毁就会在后台一直跑，
    // 反复进出还会累积孤儿连接（重连定时器也一并清掉）。
    if (prev === 'multi' && name !== 'multi') {
      multiTeardown();
      // 进监控室时把回放停掉了，离开时接回去（与离开直播间走同一条路）。
      // 直接去直播间时不用接 —— 那边会自己销毁并接直播流。
      if (name !== 'broadcast') resumeReplay();
    }
    // 动态 / 微博：切进来时才取（都是外部服务，没必要在首页就拉）
    if (name === 'dynamic') { bindDynamic(); renderDynamic(); }
    if (name === 'weibo') { bindWeibo(); renderWeibo(); }
    if (name === 'playlist') { bindPlaylist(); plAutoStart(); }
    /* 音乐模式只在歌单页生效：切走要收起、切回要恢复（见 plSyncView） */
    if (name === 'playlist' || prev === 'playlist') plSyncView();
    /* 博主下拉依赖 STATIONS，而 bindSettings 跑的时候它还是空的 —— 进页面时补填 */
    if (name === 'settings') { fillWbStations(); fillBuildStamp(); }
    /* DD 板块：第一次进去自动查一页，省一次点击；词云等用户点（要拉几页） */
    if (name === 'dd') {
      ddPState.loaded = false;          // 每次进来重拉一次统计（数据会变）
      ddPState.page = 1;
      ddpLoadProfile();
      var feed = document.getElementById('ddp-feed-list');
      if (feed && /dl-empty/.test(feed.innerHTML)) ddpQuery(1);
    }
    /* 录播姬：进来才开始轮询。录制在后端跑，前端只是在看状态 —— 离开就停，
       省得在别的板块每秒发两个请求。 */
    if (name === 'recorder') rcEnter();
    if (prev === 'recorder' && name !== 'recorder') rcLeave();
    /* 设置页的「后台应用图标」要显示真实状态：进设置时拉一次录播姬设置 */
    if (name === 'settings') rcTrayLoad();
    /* DD 板块的子页面：进入时按当前子标签拉数据（播放器缩在后台，播放不中断） */
    if (name === 'dd') ddSubLoad();

    // 离开歌单页：把频道的时间轴换回来 —— 播放器只有一个，歌单是「临时借走」的
    if (prev === 'playlist' && name !== 'playlist' && state.playlistCycle) {
      saveProgress();                   // 歌单听到哪一首哪一秒（按板块落盘，重进时接上）
      state.playlistCycle = false;
      state.resume = state.replayMemo;  // 把借走之前的录播位置接回去（没有就按挂钟）
      rebuildCycle(false);
    }

    // 真的换了页面就从顶部看起 —— 否则在列表里滚了几屏之后切到设置页，
    // 会直接落到那一页的中段（实测停在 1127px，用户以为自己点错了）。
    if (prev !== name) window.scrollTo(0, 0);

    // 窄屏的标签条是横向滚动的（1080px 以上才会全部平铺），
    // 把当前页签滚进可见区，不然「设置」这种末尾项永远看不见。
    var act = document.querySelector('.tab.active');
    var strip = act && act.parentNode;
    if (act && strip && strip.scrollWidth > strip.clientWidth + 1) {
      var ar = act.getBoundingClientRect(), sr = strip.getBoundingClientRect();
      strip.scrollLeft += (ar.left - sr.left) - (sr.width - ar.width) / 2;
    }

    if (name === 'live') renderList();
    else if (name === 'broadcast') renderBroadcast();
    else if (name === 'schedule') renderSchedule();
    else if (name === 'about') renderAbout();
    else if (name === 'settings') renderSettings();

    if (name !== 'broadcast') {
      if (prev === 'broadcast') resumeReplay();
      chatStop();
      if (wheelTimer) {                              // 离开直播间页就停止轮询
        clearInterval(wheelTimer);
        wheelTimer = null;
      }
    }
    // 分段状态轮询：主界面要显示覆盖率与「上次更新」，设置页要显示日志与开关
    if (name === 'live' || name === 'settings') {
      segPoll();
      if (!segTimer) segTimer = setInterval(segPoll, 4000);
    } else if (segTimer) {
      clearInterval(segTimer);
      segTimer = null;
    }
  }

  function route() {
    // 没有 hash 时用设置里「启动时打开的板块」（v1.0.35 新增）；没设过仍默认 live。
    // ⚠️ 值非法（比如某个板块以后被删掉）时 setView 里会兜底到 live，不会白屏。
    setView((location.hash || '').replace(/^#\/?/, '')
            || store.get('xl_default_view', 'live'));
  }

  /* ---------------------------------------------------------- 交互 */

  // 只切布局类，不重载媒体，所以播放不中断
  function toggleTheater(on) {
    var next = typeof on === 'boolean' ? on : !document.body.classList.contains('theater');
    document.body.classList.toggle('theater', next);
    el.btnTheater.setAttribute('aria-pressed', String(next));
    el.btnTheater.textContent = next ? '退出宽屏' : '宽屏';
  }

  /* 宽屏模式的两侧边栏：各自收起 / 展开，互不影响。
     状态只挂两个 body 类（side-l-off / side-r-off），CSS 按类改列定义 ——
     不碰 state、不重排播放器，所以收起时画面继续播、进度不丢。 */
  function syncSideBtns() {
    /* 收起按钮常驻在各自侧栏的标题行里，语义永远是「收起」；
       展开由播放器边缘的把手负责（只在 body.side-*-off 时可见，见 CSS）。 */
    [['btnSideL', 'side-l-off', '左'], ['btnSideR', 'side-r-off', '右']]
      .forEach(function (it) {
        var b = el[it[0]];
        if (!b) return;
        var off = document.body.classList.contains(it[1]);
        b.setAttribute('aria-pressed', String(off));
        b.title = '收起' + it[2] + '侧边栏';
        b.setAttribute('aria-label', b.title);
      });
  }

  /* ---------------------------------------------- 播放器弹层：画质 / 设置（复刻 B 站）
     两个面板互斥；点面板外或 Esc 关闭。
     ⚠️ 画质面板**不自己存状态**：它渲染的是隐藏原生 select（#quality）的 option，
        点击后把值写回 select 再派发 change —— 切流、xl_qn 记忆、降级提示仍然只有一条通路。
     ⚠️ 面板在 .player-box 里，而那个盒子有 overflow:hidden，所以打开时按「按钮到盒子顶部
        的剩余高度」写 max-height，小窗口下面板变矮并内部滚动，不会被切掉一截。 */

  var QN_TAG = {
    127: '超清', 126: '杜比视界', 125: 'HDR', 120: '超清', 116: '高帧率',
    112: '高码率', 80: '高清', 74: '高帧率', 64: '准高清', 32: '标清', 16: '流畅'
  };
  var QN_VIP_MIN = 112;            // ≥112（1080P 高码率及以上）带「大会员」标识
  var FIT_LABEL = { contain: '适应', fill: '拉伸', cover: '裁剪' };
  var SET_RATES = [2, 1.5, 1.25, 1, 0.75, 0.5];
  /* 倍速文字：整数补一位小数（2 → "2.0x"），1.25/0.75 保留两位 —— 不能用 toFixed(1)，
     那会把 1.25 显示成 1.3、0.75 显示成 0.8，与 B 站不一致。 */
  function rateText(r) {
    r = parseFloat(r) || 1;
    return (r % 1 === 0 ? r.toFixed(1) : String(r)) + 'x';
  }
  var SET_FITS = [['contain', '适应'], ['fill', '拉伸'], ['cover', '裁剪']];

  /* 把一条清晰度拆成「主文字 + 后缀 + 是否会员」。
     后端 desc 形如 "1080P 高码率" / "1080P60" / "4K" / "杜比视界"，后缀缺失时用 QN_TAG 补。 */
  function qnParts(qn, desc) {
    var d = String(desc || qn).trim();
    var m = d.match(/^(\d+K|\d{3,4}P\d*)\s*(.*)$/);
    var name = m ? m[1] : d;
    var tag = m ? m[2] : '';
    if (!tag && QN_TAG[qn] && QN_TAG[qn] !== name) tag = QN_TAG[qn];
    return { name: name, tag: tag, vip: qn >= QN_VIP_MIN };
  }

  function renderQnList() {
    if (!el.qnList) return;
    var opts = [].slice.call(el.quality.options || []);
    if (!opts.length || !el.quality.value) {
      el.qnList.innerHTML = '<li class="qn-item" aria-disabled="true"><span class="qn-name">'
        + (el.quality.disabled ? '当前不可选' : '载入中…') + '</span></li>';
      return;
    }
    var cur = parseInt(el.quality.value, 10);
    el.qnList.innerHTML = opts.map(function (o) {
      var qn = parseInt(o.value, 10);
      if (!qn) return '';
      var p = qnParts(qn, o.textContent);
      return '<li class="qn-item" role="menuitemradio" tabindex="0" data-qn="' + qn + '"'
        + ' aria-checked="' + (qn === cur ? 'true' : 'false') + '">'
        + '<span class="qn-name">' + esc(p.name) + '</span>'
        + (p.tag ? '<span class="qn-tag">' + esc(p.tag) + '</span>' : '')
        + (p.vip ? '<em class="qn-vip">大会员</em>' : '')
        + '</li>';
    }).join('');

    /* 限流降级时当前档低于本片最高可用档 —— 在列表底部补一行可点的提示
       （原来长在播放器顶栏，顶栏清空后挪到这里）。它不是「清晰度档位」，
       所以放在最后、用分隔线隔开，并且只有当它和当前档不同时才出现。 */
    if (state.qnHint && state.qnHint.qn !== cur) {
      el.qnList.innerHTML += '<li class="qn-item qn-hint" role="menuitemradio" tabindex="0"'
        + ' data-qn="' + state.qnHint.qn + '" aria-checked="false">'
        + '<span class="qn-name">可选最高</span>'
        + '<span class="qn-tag">' + esc(state.qnHint.desc) + '</span></li>';
    }
  }

  /* 控制条按钮上显示当前档位（B 站就是直接把 "1080P 高码率" 写在按钮里）。
     后端 desc 有时只有分辨率（"360P"），后缀在这里补齐，保证按钮与面板文案一致。 */
  function syncQnLabel() {
    if (!el.qnLabel) return;
    var o = el.quality.options[el.quality.selectedIndex];
    if (!o || !el.quality.value) { el.qnLabel.textContent = '清晰度'; return; }
    var p = qnParts(parseInt(el.quality.value, 10), o.textContent);
    el.qnLabel.textContent = p.name + (p.tag ? ' ' + p.tag : '');
  }

  function setRowState(act, on) {
    var row = el.setPanel && el.setPanel.querySelector('.set-row[data-act="' + act + '"]');
    if (row) row.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  function syncSetRows() {
    // 识别来源要在这里兜一次：syncSetRows 是「el 填充完之后」最早被调用的一批，
    // 而 bind 阶段调 loadEngines() 时 el.scEngine 还不存在（实测下拉停在默认值）。
    if (!engineLoaded && el.scEngine) {
      engineLoaded = true;
      loadEngines();
    }
    if (!el.setPanel) return;
    setRowState('mirror', !!state.mirror);
    setRowState('loop', state.loop === 'one');
    setRowState('autonext', !!state.autoNext);
    setRowState('songcut', !!state.songcut);
    if (el.setRateVal && el.player) {
      el.setRateVal.textContent = rateText(el.player.playbackRate || 1);
    }
    if (el.setFitVal) el.setFitVal.textContent = FIT_LABEL[state.fit] || '适应';
    if (el.setVol && el.player) {
      el.setVol.value = el.player.muted ? 0 : el.player.volume;
    }
    // 二级列表的选中态
    var r = el.player ? (el.player.playbackRate || 1) : 1;
    [].forEach.call(el.setRateList ? el.setRateList.children : [], function (b) {
      var v = parseFloat(b.getAttribute('data-rate')) || 1;
      b.setAttribute('aria-checked', String(Math.abs(v - r) < 1e-3));
    });
    [].forEach.call(el.setFitList ? el.setFitList.children : [], function (b) {
      b.setAttribute('aria-checked', String(b.getAttribute('data-fit') === state.fit));
    });
  }

  function popPanel(name) { return name === 'qn' ? el.qualityPanel : el.setPanel; }
  function popBtn(name) { return name === 'qn' ? el.btnQn : el.btnSettings; }

  function closePops() {
    [['qualityPanel', 'btnQn'], ['setPanel', 'btnSettings']].forEach(function (it) {
      var p = el[it[0]], b = el[it[1]];
      if (p) p.hidden = true;
      if (b) b.setAttribute('aria-expanded', 'false');
    });
    // 二级列表跟着收起，免得下次打开还挂在展开态
    if (el.setRateList) el.setRateList.hidden = true;
    if (el.setFitList) el.setFitList.hidden = true;
    if (el.setPanel) {
      [].forEach.call(el.setPanel.querySelectorAll('.set-row[data-act]'), function (r) {
        r.setAttribute('aria-expanded', 'false');
      });
    }
  }

  function fitPop(panel, btn) {
    if (!panel || !btn || !el.playerBox) return;
    var box = el.playerBox.getBoundingClientRect();
    var b = btn.getBoundingClientRect();
    var room = Math.round(b.top - box.top - 12);   // 按钮上方到播放器顶部的可用高度
    panel.style.maxHeight = Math.max(120, room) + 'px';
  }

  function openPop(name, on) {
    var panel = popPanel(name), btn = popBtn(name);
    if (!panel || !btn) return;
    if (!on) {
      panel.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      if (name === 'set') collapseSubs('');    // 只收起二级列表，不动另一个面板
      return;
    }
    closePops();                       // 互斥：开一个关另一个
    if (name === 'qn') { renderQnList(); syncQnLabel(); }
    else syncSetRows();
    fitPop(panel, btn);
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
  }

  function toggleQuality(on) {
    var next = typeof on === 'boolean' ? on : !(el.qualityPanel && !el.qualityPanel.hidden);
    openPop('qn', next);
  }

  function collapseSubs(toAct) {
    [['rate', el.setRateList], ['fit', el.setFitList]].forEach(function (it) {
      var row = el.setPanel && el.setPanel.querySelector('.set-row[data-act="' + it[0] + '"]');
      var keep = it[0] === toAct;
      if (row) row.setAttribute('aria-expanded', keep ? 'true' : 'false');
      if (it[1]) it[1].hidden = !keep;
    });
  }

  function applyMirror() {
    if (el.player) el.player.style.transform = state.mirror ? 'scaleX(-1)' : '';
  }

  function applyFit() {
    if (el.player) el.player.style.objectFit = state.fit;
  }

  function buildSetSubs() {
    if (el.setRateList) {
      el.setRateList.innerHTML = SET_RATES.map(function (r) {
        return '<button type="button" data-rate="' + r + '" aria-checked="false">'
          + rateText(r) + '</button>';
      }).join('');
    }
    if (el.setFitList) {
      el.setFitList.innerHTML = SET_FITS.map(function (f) {
        return '<button type="button" data-fit="' + f[0] + '" aria-checked="false">'
          + f[1] + '</button>';
      }).join('');
    }
  }

  function syncSkip() {
    el.btnSkip.textContent = '跳过空白：' + (state.skip ? '开' : '关');
    var n = Object.keys(window.SEGMENTS || {}).length;
    el.btnSkip.title = n ? ('已标注 ' + n + ' 个分P') : '还没有任何标注，先在「标注」里标出片段';
  }

  /* 自动歌切开关（v1.9.56 起在「播放器 → 设置」里）。
     只改排期取哪几秒，正在播的这一支与它的进度原样保留 —— 与「跳过空白」同一套做法。 */
  function toggleSongcut() {
    var cur = state.cycle.segments ? state.cycle.segments[state.segIndex] : null;
    var keepCid = cur ? cur.cid : null;
    var keepAt = cur ? cur.t0 + (cyclePos() - cur.start) : null;
    state.songcut = !state.songcut;
    store.set('xl_songcut', state.songcut);
    state.exemptCid = keepCid;
    rebuildCycle(true);
    if (cur) aimCycleAt(keepCid, keepAt);
    syncSetRows();
    if (state.view === 'schedule') renderSchedule();
  }

  /* ---------------------------------------------------------- 片段标注 */

  function currentSeg() {
    return state.cycle && state.cycle.segments.length
      ? state.cycle.segments[state.segIndex] : null;
  }

  // 当前播放位置在「本分P 内」的秒数 —— 不是频道位置，也不是媒体时间
  function segPosNow() {
    var seg = currentSeg();
    return seg ? Math.round(seg.t0 + (cyclePos() - seg.start)) : null;
  }

  /* 编辑用的副本：cid -> [{start,end,label?}]。
     不直接改 window.SEGMENTS —— 那份是正在播的数据，改到一半（还没保存）就影响播放，
     用户会以为自己已经存过了。保存成功才覆盖它。 */
  function draftOf(cid) {
    cid = String(cid);
    if (!state.segDraft[cid]) {
      state.segDraft[cid] = (segmentsOf(cid) || []).map(function (s) {
        var o = { start: Math.round(s.start), end: Math.round(s.end) };
        if (s.label) o.label = s.label;
        return o;
      });
    }
    return state.segDraft[cid];
  }

  function sortDraft(list) {
    list.sort(function (a, b) { return a.start - b.start; });
    return list;
  }

  // 把当前播放位置记为一个点：同一分P 内交替记「起点 / 终点」。
  // 这一对成型就直接落成一段（不用再搬 JSON）。
  function addMark() {
    var seg = currentSeg();
    if (!seg) return;
    var cid = String(seg.cid);
    var at = segPosNow();
    var pend = state.pendingStart;
    if (pend && pend.cid === cid) {
      state.pendingStart = null;
      var a = Math.min(pend.t, at), b = Math.max(pend.t, at);
      if (b - a >= 1) {
        var list = draftOf(cid);
        list.push({ start: a, end: b });
        sortDraft(list);
        state.segDirty[cid] = true;
      }
    } else {
      state.pendingStart = { cid: cid, t: at };
    }
    renderMarks();
  }

  // 对某一段做一次编辑。全部走副本，保存前不动播放数据。
  function editSeg(i, act) {
    var seg = currentSeg();
    if (!seg) return;
    var cid = String(seg.cid);
    var list = draftOf(cid);
    var s = list[i];
    if (!s) return;
    var at = segPosNow();
    if (act === 'set-start') {
      if (at === null || at >= s.end - 1) return;
      s.start = at;
    } else if (act === 'set-end') {
      if (at === null || at <= s.start + 1) return;
      s.end = at;
    } else if (act === 'split') {
      // 拆点离两端太近会把一段拆成一个碎片，直接不响应（按钮 title 里也写了）
      if (at === null || at <= s.start + 5 || at >= s.end - 5) return;
      list.splice(i, 1, { start: s.start, end: at }, { start: at, end: s.end });
    } else if (act === 'del') {
      list.splice(i, 1);
    } else if (act === 'add') {
      // 从当前位置起 3 分钟一段，再自己拖边界 —— 比从零记两个点快
      if (at === null) return;
      list.push({ start: at, end: at + 180 });
    } else if (act === 'merge-next') {
      var nx = list[i + 1];
      if (!nx) return;
      s.end = Math.max(s.end, nx.end);
      list.splice(i + 1, 1);
    } else {
      return;
    }
    sortDraft(list);
    state.segDirty[cid] = true;
    renderMarks();
  }

  function saveSegs() {
    var seg = currentSeg();
    if (!seg) return;
    var cid = String(seg.cid);
    if (!state.segDirty[cid]) return;
    var list = draftOf(cid).map(function (s) {
      var o = { start: s.start, end: s.end };
      if (s.label) o.label = s.label;
      return o;
    });
    el.btnMarkSave.disabled = true;
    el.btnMarkSave.textContent = '保存中…';
    // 不带 station：window.fetch 的包装会按当前板块自动补上（自己拼会拼错板块）
    postJSON('/api/segments/save', { cid: cid, segments: list }).then(function (d) {
      if (!d || !d.ok) {
        el.btnMarkSave.disabled = false;
        el.btnMarkSave.textContent = '保存失败，重试';
        el.markHint.textContent = '保存失败：' + ((d && d.error) || '服务未响应');
        return;
      }
      // 段表一变，整个循环的时间轴就变了（后面的段全部往前挪），
      // 于是「同一时刻」落到别的内容上 —— 用户看到的就是「一保存画面就跳了」。
      // 先记住此刻在播的这一期、播到了第几秒，重建后把 drift 补回去。
      var keep = null;
      var s0 = currentSeg();
      if (s0) keep = { cid: String(s0.cid), inPart: cyclePos() - s0.start + s0.t0 };
      // 落盘成功才覆盖在用的那份，并重建循环（新的切分立即生效）
      window.SEGMENTS[cid] = list;
      state.segDirty[cid] = false;
      state.pendingStart = null;
      delete state.segDraft[cid];
      syncSkip();
      // soft：只是换了分段表，别把正在播的位置重置 —— 硬重建会把 drift 清零、
      // 播放跳到「当前时刻对应的位置」，用户刚标完就被甩到别的分P 去了。
      // 走 soft 后由 tick 自己按新表判断要不要换段，位置是连续的。
      rebuildCycle(true);
      // 把「同一期、同一秒」在新时间轴上重新标定（就是把 jumpToSegment 那套 drift 算法
      // 反过来用一次）：位置不变，用户的观看体验才连续。
      // 找不到「同一期、同一秒」就说明被改没的正是当前这一处（比如把正在播的段删了），
      // 那位置本来就无处可归，让 tick 自己按新表重定位即可。
      if (keep && state.cycle.total > 0) {
        var segs = state.cycle.segments, totalN = state.cycle.total;
        for (var k = 0; k < segs.length; k++) {
          var u = segs[k];
          if (String(u.cid) === keep.cid && keep.inPart >= u.t0
              && keep.inPart < u.t0 + u.duration) {
            var target = u.start + (keep.inPart - u.t0);
            if (state.mediaBase !== null && el.player && el.player.readyState > 0) {
              // 正在播：平移时间轴锚点，不碰媒体时间 —— 播放一秒都不断
              state.cycleBase = target;
              state.mediaBase = el.player.currentTime;
            } else {
              state.drift = ((target - (now() - CFG.epoch) % totalN) % totalN + totalN) % totalN;
              if (state.wantPos !== null) state.wantPos = target;
            }
            break;
          }
        }
        state.segIndex = findSeg(cyclePos());   // 老索引在新表里指向的是别人，按位置重定位
      }
      renderMarks();
    });
  }

  function buildSegmentsJson(cid) {
    var one = {};
    one[cid] = draftOf(cid);
    return 'window.SEGMENTS = ' + JSON.stringify(one, null, 1) + ';';
  }

  function renderMarks() {
    var seg = currentSeg();
    if (!seg) {
      el.markCur.textContent = '—';
      el.markList.innerHTML = '<li class="mp-empty">先回到「回放」页选一期</li>';
      el.markJson.value = '';
      el.markHint.textContent = '';
      return;
    }
    var cid = String(seg.cid);
    var list = draftOf(cid);
    var pend = (state.pendingStart && state.pendingStart.cid === cid) ? state.pendingStart : null;
    var dirty = !!state.segDirty[cid];

    el.markCur.textContent = seg.program.title + ' · 分P ' + seg.page
      + ' · cid ' + seg.cid + ' · ' + list.length + ' 段'
      + (dirty ? ' · 未保存' : '')
      + (pend ? ' · 起点已记 ' + fmtClock(pend.t) + '（再按 M 记终点）' : '');

    el.markList.innerHTML = list.length
      ? list.map(function (s, i) {
          return '<li class="mp-row">'
            + '<button class="mp-t" data-act="seek" data-i="' + i + '" title="跳到这段开头">'
            + fmtClock(s.start) + '</button>'
            + '<span class="mp-dash">–</span>'
            + '<button class="mp-t" data-act="seek-end" data-i="' + i + '" title="跳到这段结尾">'
            + fmtClock(s.end) + '</button>'
            + '<span class="mp-len">' + fmtDur(s.end - s.start) + '</span>'
            + '<span class="mp-acts">'
            + '<button data-act="set-start" data-i="' + i + '" title="用当前播放位置当起点">起</button>'
            + '<button data-act="set-end" data-i="' + i + '" title="用当前播放位置当终点">止</button>'
            + '<button data-act="split" data-i="' + i + '" title="在当前播放位置切开（离两端 5 秒内不响应）">拆</button>'
            + '<button data-act="merge-next" data-i="' + i + '" title="与下一段合并">并</button>'
            + '<button data-act="del" data-i="' + i + '" title="删除这一段">删</button>'
            + '</span></li>';
        }).join('')
      : '<li class="mp-empty">这个分P 还没有分段：播到开头按 M，到结尾再按 M</li>';

    el.markJson.value = buildSegmentsJson(cid);
    el.btnMarkSave.disabled = !dirty;
    el.btnMarkSave.textContent = dirty ? '保存到服务端' : '已保存';
    el.markHint.textContent = dirty
      ? '改完点「保存到服务端」写回 segments.js（自动留一份 .bak）'
      : '与 segments.js 一致';
  }

  function toggleMarking(on) {
    var next = typeof on === 'boolean' ? on : el.markPanel.hidden;
    el.markPanel.hidden = !next;
    state.marking = next;
    if (el.btnMark) el.btnMark.setAttribute('aria-pressed', String(next));
    // 标注时关掉「跳过空白」，否则会在已裁剪的片段里再标一次
    if (next && state.skip) {
      state.skip = false;
      store.set('xl_skip', false);
      syncSkip();
      rebuildCycle();
    }
    if (next) renderMarks();
  }

  /* ---------------------------------------------------------- 分段导航 */

  function chapterIndexNow() {
    var seg = currentSeg();
    if (!seg) return -1;
    var list = segmentsOf(seg.cid);
    if (!list || !list.length) return -1;
    var off = seg.t0 + (cyclePos() - seg.start);
    for (var i = 0; i < list.length; i++) {
      if (off < list[i].end) return i;
    }
    return -1;
  }

  // 标签按「时间点落在该段区间内」匹配，而不是精确匹配起点：
  // 这样重新跑自动分段后（段落边界会变），已有标签仍然能对上。
  function labelFor(lab, seg) {
    var exact = lab[String(seg.start)];
    if (exact) return exact;
    var best = null;
    for (var k in lab) {
      if (!Object.prototype.hasOwnProperty.call(lab, k)) continue;
      var t = parseInt(k, 10);
      if (t >= seg.start && t < seg.end) {
        if (!best || t < best.t) best = { t: t, v: lab[k] };
      }
    }
    return best ? best.v : null;
  }

  /* 画面「已唱」浮层每登记一次 = 主播开始唱下一首歌（tools/seg_refine.py 读的）。
     登记时刻存在 data/sung.js（window.SUNGKEYS），序号就是「第几首」——
     比按段长估「约 N 首」准得多，所以有它就用它。
     返回 { k: 第几首, n: 这段里有几次登记, total: 全场共几次 }。 */
  function sungInfo(keys, seg) {
    if (!keys || !keys.length) return null;
    var n = 0, first = -1, atStart = -1;
    for (var i = 0; i < keys.length; i++) {
      var t = keys[i];
      if (t === seg.start && atStart < 0) atStart = i;
      if (t >= seg.start && t < seg.end) {
        n++;
        if (first < 0) first = i;
      }
    }
    if (atStart >= 0) return { k: atStart + 1, n: n, total: keys.length };
    if (n) return { k: first + 1, n: n, total: keys.length };
    return null;
  }

  function renderChapters() {
    /* clipMeta 只增不清：选中态按 cid@start 记，切到别的节目再回来也不能丢；
       cid 全局唯一，旧条目不会和别的节目撞键。 */
    var seg = currentSeg();
    if (!seg) {
      el.stripLeftBody.innerHTML = '<div class="chap-empty">—</div>';
      el.chapList.innerHTML = '<div class="chap-empty">—</div>';
      return;
    }

    var p = seg.program;
    var isMusic = !!MUSIC_CATS[p.category];
    var groups = p.parts.map(function (part) {
      return { cid: String(part.cid), page: part.page, segs: segmentsOf(part.cid) || [] };
    });
    var total = groups.reduce(function (n, g) { return n + g.segs.length; }, 0);
    var songs = (window.SETLISTS || {})[String(seg.cid)] || [];
    var sub = [];
    if (songs.length) sub.push('歌单 ' + songs.length + ' 首');
    if (total) sub.push('共 ' + total + ' 段');
    el.stripLeftSub.textContent = sub.join(' · ');
    el.chaptersSub.textContent = sub.join(' · ');

    // 歌单（只有部分直播的浮层里才有）
    var songHtml = '';
    if (songs.length) {
      songHtml = '<div class="setlist"><div class="setlist-h">本场歌单（演唱顺序）</div>'
        + songs.map(function (s, i) {
            return '<div class="song"><span class="si">' + (i + 1) + '</span>'
              + '<span class="sn">' + esc(s) + '</span></div>';
          }).join('')
        + '</div>';
    }

    var segHtml = '';
    if (!total) {
      segHtml = '<div class="chap-empty">本场暂无分段。可用 '
        + '<code>tools/auto_segments.py</code> 自动标注，或在「标注」里手工标。</div>';
    } else {
      var curIdx = chapterIndexNow();
      var n = 0, estN = 0, songN = 0;
      groups.forEach(function (g) {
        if (!g.segs.length) return;
        if (groups.length > 1) segHtml += '<div class="chap-part">分P ' + g.page + '</div>';
        var same = String(seg.cid) === g.cid;
        var lab = (window.SEGLABELS || {})[g.cid] || {};
        g.segs.forEach(function (s, i) {
          n++;
          var cls = 'chap';
          if (same) {
            if (i === curIdx) cls += ' active';
            else if (curIdx >= 0 && i < curIdx) cls += ' past';
          }
          var L = labelFor(lab, s);
          var S = sungInfo((window.SUNGKEYS || {})[g.cid], s);
          var mySongs = (window.SETLISTS || {})[g.cid] || [];
          // 自动标注的优先级：
          //   ① 人工读帧整理的内容标签（最准，但要人整理）
          //   ② 画面「已唱」浮层的登记时刻 —— 主播每开始唱一首就登记一次，
          //      序号是「第几次登记」；该项数与本场歌单对得上时，直接把歌名填上去
          //   ③ 都没有才退回按段长估算（中位一首约 3.8 分钟）
          // 标签必须写清来源：截图里「第16首」看着像全场第 16 首，其实是第 16 次登记，
          // 中间漏读时两者不是一回事（用户 2026-11-10 反馈的误标）。
          var est = Math.max(1, Math.round((s.end - s.start) / 228));
          var text = null, src = '', kind = '';
          if (L && L.label) {
            text = L.label; src = '内容来自人工读帧'; kind = 'manual';
          } else if (s.label) {
            /* 自动歌切写进 segments.js 的分段自带 label（歌名）。
               不认这一个字段的话，「应用歌切」之后这一栏只剩时间，看起来像没生效。 */
            text = s.label; src = '自动歌切识别出的歌名'; kind = 'named';
            songN++;
          } else if (S) {
            // 歌单与登记次数对得上才敢按序号取歌名 —— 对不上说明有漏读/多读，
            // 错位标歌名比不标更糟
            if (mySongs.length === S.total && mySongs[S.k - 1]) {
              text = '第 ' + S.k + ' 次 · ' + mySongs[S.k - 1];
              src = '画面「已唱」登记第 ' + S.k + ' 次，与歌单第 ' + S.k + ' 首对齐';
              kind = 'named';
            } else {
              text = '第 ' + S.k + ' 次'
                + (S.n > 1 ? ' 起 · 含 ' + S.n + ' 首' : '');
              src = '画面「已唱」登记第 ' + S.k + ' 次（本场共 ' + S.total + ' 次；'
                + '登记次数不等于歌曲总数，漏读时序号会偏小）'
                + (mySongs.length && mySongs.length !== S.total
                   ? '；歌单 ' + mySongs.length + ' 首，数量对不上，不标歌名' : '');
              kind = 'counted';
            }
          } else {
            text = isMusic ? ('约 ' + est + ' 首') : ('第 ' + n + ' 段');
            src = isMusic ? '该段没识别到歌名，按段长估算' : '该场画面未显示文字信息，按段落定位';
            kind = isMusic ? 'estimated' : 'segment';
            if (isMusic) estN++;          // 非唱歌场没有歌名是正常的，不算「没识别到」
          }
          var tip = [fmtClock(s.start) + ' – ' + fmtClock(s.end)
                     + '（' + ((s.end - s.start) / 60).toFixed(1) + ' 分钟）',
                     text, src];
          if (L && L.sub) tip.push(L.sub);
          var aria = '第 ' + n + ' 段，' + fmtClock(s.start) + ' 到 ' + fmtClock(s.end)
                   + '，' + text;
          var key = g.cid + '@' + s.start;
          state.clipMeta[key] = {
            bvid: p.bvid, cid: g.cid, page: g.page,
            start: s.start, end: s.end, title: p.title, n: n
          };
          if (state.clipSel[key]) cls += ' picked';
          segHtml += '<button class="' + cls + '" data-cid="' + g.cid
            + '" data-start="' + s.start + '" data-end="' + s.end
            + '" data-kind="' + kind + '" data-key="' + esc(key) + '"'
            + ' data-bvid="' + esc(p.bvid) + '" data-n="' + n + '"'
            + ' aria-pressed="' + (state.clipSel[key] ? 'true' : 'false') + '"'
            + ' aria-label="' + esc(aria) + '" title="' + esc(tip.join(' · ')) + '">'
            + '<span class="cpick" aria-hidden="true"></span>'
            + '<span class="ci">' + n + '</span>'
            + '<span class="ct">' + fmtClock(s.start) + '</span>'
            + '<span class="cl">' + esc(text) + '</span>'
            + '<span class="cd">' + ((s.end - s.start) / 60).toFixed(1) + ' 分</span>'
            + '</button>';
        });
      });
    }

    // 估算段的数量直接写在面板里：用户能一眼看出哪些段是猜的，而不是把「约 3 首」
    // 当成已经核对过的结果。
    var note = document.getElementById('chap-note');
    if (note) {
      note.textContent = estN
        ? '本场有 ' + estN + ' 段没识别到歌名，已按段长估算；可在「标注」里修正边界。'
        : '';
    }
    var note2 = document.getElementById('strip-left-note');
    if (note2) {
      /* ⚠️ 这一行原来是「第 N 次 = 已唱 N 次登记」——只对「按画面已唱浮层切的段」成立。
         自动歌切生成的段没有「登记」这回事，继续这么写会让人以为歌名是自动登记的。 */
      note2.textContent = songN
        ? '共 ' + songN + ' 段带歌名 · 由「自动歌切」识别，可重跑或直接改'
        : (estN ? '第 N 次 = 已唱第 N 次登记 · 其中 ' + estN + ' 段为估算'
                : '第 N 次 = 已唱第 N 次登记');
    }
    var html = songHtml + segHtml;
    el.stripLeftBody.innerHTML = html;
    el.chapList.innerHTML = html;
    centerActive();
    updateClipBar();
  }

  // 让当前片段保持在可视区域中间（只在重渲染时执行，不干扰手动滚动）
  function centerActive() {
    [el.stripLeftBody, el.chapList].forEach(function (box) {
      if (!box) return;
      var a = box.querySelector('.chap.active');
      if (!a) return;
      box.scrollTop = Math.max(0, a.offsetTop - box.clientHeight / 2 + a.clientHeight / 2);
    });
  }

  // 跳到某个片段起点：同一单元内直接 seek（瞬间完成），跨单元才重新取流
  function jumpToSegment(cid, start) {
    var segs = state.cycle.segments;
    for (var i = 0; i < segs.length; i++) {
      var u = segs[i];
      if (String(u.cid) !== String(cid)) continue;
      if (start < u.t0 || start >= u.t0 + u.duration) continue;

      var inPart = start - u.t0;                 // 该分P 内的秒数
      if (i === state.segIndex && state.mediaBase !== null && el.player.readyState > 0) {
        var targetCycle = u.start + inPart;
        state.mediaBase = inPart;
        state.cycleBase = targetCycle;
        try { el.player.currentTime = inPart; } catch (e) { /* 忽略 */ }
        el.player.play().catch(function () { /* 忽略 */ });
      } else {
        var total = state.cycle.total;
        state.drift = (u.start + inPart) - (now() - CFG.epoch) % total;
        state.drift = ((state.drift % total) + total) % total;
        state.mediaBase = null;
        applyPlayer(true);
      }
      if (state.view === 'schedule') renderSchedule();
      return;
    }
  }

  function renderUpNext() {
    if (!state.cycle || !state.cycle.segments.length) {
      el.stripRightBody.innerHTML = '<div class="chap-empty">—</div>';
      return;
    }
    var segs = state.cycle.segments, n = segs.length;
    var pos = cyclePos(), i = findSeg(pos);
    var cursor = now() - (pos - segs[i].start) + segs[i].duration;
    var out = [];
    var lastBvid = segs[i].bvid;

    for (var step = 1; step < n && out.length < 14; step++) {
      var s = segs[(i + step) % n];
      if (s.bvid !== lastBvid) {
        out.push({ p: s.program, at: cursor });
        lastBvid = s.bvid;
      }
      cursor += s.duration;
    }

    el.stripRightBody.innerHTML = out.map(function (o) {
      return '<button class="chap" data-bvid="' + o.p.bvid + '">'
        + '<span class="ct">' + esc(o.p.title) + '</span>'
        + '<span class="cd">' + hhmm(new Date(o.at * 1000)) + '</span>'
        + '</button>';
    }).join('');
  }

  /* ---------------------------------------------------------- 界面语言 */

  var hantConv = null;
  var converting = false;
  var hantObserver = null;

  function convertTree(root) {
    if (!hantConv || converting) return;
    converting = true;
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    var n;
    while ((n = walker.nextNode())) {
      var v = n.nodeValue;
      if (v && /[\u4e00-\u9fff]/.test(v)) {
        var w = hantConv(v);
        if (w !== v) n.nodeValue = w;
      }
    }
    converting = false;
  }

  // 转出来的新内容也要跟着转，否则列表/面板重渲染后又会变回简体
  function applyHant() {
    convertTree(document.body);
    syncDocTitle();               // 导航标签转成繁体后，标题也跟着换
    if (hantObserver) return;
    hantObserver = new MutationObserver(function (muts) {
      if (converting) return;
      muts.forEach(function (m) {
        Array.prototype.forEach.call(m.addedNodes, function (nd) {
          if (nd.nodeType === 1) convertTree(nd);
          else if (nd.nodeType === 3 && nd.nodeValue && hantConv) {
            nd.nodeValue = hantConv(nd.nodeValue);
          }
        });
      });
    });
    hantObserver.observe(document.body, { childList: true, subtree: true });
  }

  function setLang(lang, silent) {
    store.set('xl_lang', lang);
    if (lang !== 'zh-Hant') {
      if (!silent) location.reload();
      return;
    }
    if (window.OpenCC) {
      hantConv = OpenCC.Converter({ from: 'cn', to: 'tw' });
      applyHant();
      return;
    }
    // 词典约 1 MB，只在真正切到繁體时才下载，不影响首屏
    var sc = document.createElement('script');
    sc.src = 'assets/opencc-cn2t.js';
    sc.onload = function () {
      hantConv = OpenCC.Converter({ from: 'cn', to: 'tw' });
      applyHant();
    };
    sc.onerror = function () {
      store.set('xl_lang', 'zh-Hans');
      if (el.lang) el.lang.value = 'zh-Hans';
      el.npMeta.textContent = '繁體詞典載入失敗，已回到簡體';
    };
    document.head.appendChild(sc);
  }

  /* ---------------------------------------------------------- 服务自检 */

  // 页面必须通过 tools/serve.py 打开：直接双击 index.html 或走静态预览时，
  // /api/* 根本不存在，会表现为「二维码 Failed to fetch」+「播放卡死」。
  // 这里主动探测一次并把原因写在画面上，而不是让用户对着黑屏猜。
  function checkServer() {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 5000);
    var opt = ctl ? { signal: ctl.signal } : {};
    // 这里只要确认「本机服务在不在」——用 /api/ping（纯本机、零上游请求）。
    // 原来打的是 /api/status，而它每次都会去问 B 站的 nav（约 100~150ms），
    // 于是每次加载都白等两次上游往返，正好和播放器抢带宽。
    return fetch('/api/ping', opt)
      .then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (d) {
        state.offline = false;
        el.banner.hidden = true;
        return d;
      })
      .catch(function () {
        state.offline = true;
        var servedByApp = /^https?:$/.test(location.protocol);
        el.banner.innerHTML = servedByApp
          ? '<div>'
            + '<b>本机服务已经停止，所以无法播放。</b><br><br>'
            + '软件在「网页长时间没有心跳」时会自动退出（后台标签页被系统冻结时也会）。<br>'
            + '重新打开 <code>噼里啪啦</code>（或右键托盘图标 → 打开控制台）即可恢复，<br>'
            + '然后再刷新本页 —— 直接刷新是连不上已经退出的服务的。'
            + '</div>'
          : '<div>'
            + '<b>本机服务没有连上，所以无法播放。</b><br><br>'
            + '请不要直接双击 <code>index.html</code>，也不要在静态预览里看。<br>'
            + '正确做法：双击项目里的 <code>启动.bat</code>，<br>'
            + '然后访问 <code>http://127.0.0.1:8765/</code>。<br><br>'
            + '（播放需要本机服务代取 B 站的流：浏览器无法直接播放它。）'
            + '</div>';
        el.banner.hidden = false;
        el.npTitle.textContent = '未连接本机服务';
        el.npMeta.textContent = '播放需要 tools/serve.py 提供代理';
        return null;
      });
  }

  /* ---------------------------------------------------------- 主播状态 */

  // 右下角悬浮按钮 + 展开面板。
  //   数据源：/api/status-board（每次打开面板现取，服务端不再设有效缓存）
  //   新内容：拿实时清单里最新的几集来示意「这位主播最近发了什么」。
  //   为什么不用 B 站「动态」接口：它对服务端请求固定返回 412（见 serve.py 注释），
  //   所以这里用「最新回放 + 空间链接」表达同一件事，并如实标注来源。
  var statusState = {
    open: false,
    loading: false,
    data: null,
    seenPub: null          // 上次见到的最新投稿时间戳，用来判断「有新内容」
  };

  /* 「已读水位」必须按板块分开存：共用一份的话，切到副站时水位还是主站的时间戳，
     对方最新几集会被全部标成「新」（假红点）。 */
  var STATUS_SEEN_BASE = 'replayradio.seenPub';
  function statusSeenKey() { return STATUS_SEEN_BASE + ':' + (ST || 'main'); }

  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式忽略 */ } }

  function newPrograms(n) {
    var list = (state.all || []).slice().sort(function (a, b) {
      return b.pubdate - a.pubdate;
    });
    return list.slice(0, n || 3);
  }

  function hasNewContent() {
    var p = newPrograms(1)[0];
    if (!p) return false;
    var seen = parseInt(lsGet(statusSeenKey()) || '0', 10) || 0;
    return seen > 0 && p.pubdate > seen;
  }

  function markSeen() {
    var p = newPrograms(1)[0];
    if (p) lsSet(statusSeenKey(), String(p.pubdate));
  }

  function relDay(ts) {
    var d = new Date(ts * 1000);
    var days = Math.floor((Date.now() - d.getTime()) / 86400000);
    if (days <= 0) return '今天 ' + hhmm(d);
    if (days === 1) return '昨天 ' + hhmm(d);
    if (days < 30) return days + ' 天前';
    return (d.getMonth() + 1) + '月' + d.getDate() + '日';
  }

  function renderStatus() {
    var d = statusState.data;
    if (!d) return;

    var live = d.live || {};
    var on = !!live.living;
    var html = '';

    // ① 开播状态
    html += '<div class="status-block">'
      + '<div class="status-block-h">开播情况</div>'
      + '<a class="status-live' + (on ? ' on' : '') + '" href="' + esc(live.url || '#')
      + '" target="_blank" rel="noopener" style="text-decoration:none">';
    if (live.face) {
      html += faceHtml(live.face, 'status-live-face', live.uname || 'UP');
    }
    html += '<div class="status-live-main">'
      + '<div class="status-live-row">'
      /* 「准备中」= B 站推了 PREPARING（切码率/断流重连/开场探路）。
         它**不是未开播**：以前后台把 PREPARING 写成 living=False，胶囊就在
         「直播中 ↔ 未开播」之间跳（v1.9.67 后端已修，这里补一句话说清状态）。 */
      + '<span class="status-pill' + (on ? ' on' : '') + '">'
      + (on ? (live.preparing ? '准备中' : '直播中') : '未开播')
      + '</span><span>' + esc(live.uname || 'UP 主') + '</span></div>';
    if (on) {
      if (live.title) html += '<div class="status-live-title">' + esc(live.title) + '</div>';
      var bits = [];
      if (live.parent_area && live.area) bits.push(live.parent_area + ' · ' + live.area);
      else if (live.area) bits.push(live.area);
      if (live.online) bits.push('人气 ' + fmtNum(live.online));
      if (live.start > 0) bits.push('已播 ' + fmtDur(Math.max(0, Math.floor(Date.now() / 1000) - live.start)));
      if (bits.length) html += '<div class="status-live-meta">' + esc(bits.join(' · ')) + '</div>';
    } else {
      html += '<div class="status-live-meta">'
        + (d.live_error ? '状态获取失败，显示的是上一次结果' : '点这里去直播间')
        + '</div>';
    }
    html += '</div></a></div>';

    // ② 最新回放（有新投稿时打标）
    var recent = newPrograms(3);
    if (recent.length) {
      var seen = parseInt(lsGet(statusSeenKey()) || '0', 10) || 0;
      html += '<div class="status-block">'
        + '<div class="status-block-h">最新回放</div>';
      recent.forEach(function (p) {
        var isNew = seen > 0 && p.pubdate > seen;
        /* 整条点击 = **在本站播这一期**（v1.9.70 按用户要求回到这个形态）。
           bvid 就在清单里，站内播放不依赖 B 站那边还能不能打开；
           面板打开时仍会校验一次可见性，失效的只置灰 + 说明，不影响站内播放。 */
        html += '<div class="status-item" data-bvid="' + esc(p.bvid) + '" role="button" tabindex="0"'
          + ' title="在本站播放这一期">'
          + '<img class="status-item-thumb" src="' + esc(thumbSrc(p, '240w_150h_1c.webp')) + '" alt="" '
          + 'loading="lazy">'
          + '<div class="status-item-main">'
          + '<div class="status-item-title">' + esc(p.title)
          + (isNew ? '<span class="status-new">新</span>' : '') + '</div>'
          + '<div class="status-item-meta">' + esc(p.category) + ' · '
          + esc(relDay(p.pubdate)) + ' · ' + len2(p) + '</div>'
          + '</div></div>';
      });
      html += '</div>';
    }

    if (d.live_error || window.__LIVE_ERR) {
      html += '<div class="status-block"><div class="status-err">'
        + (d.live_error ? '开播接口：' + esc(d.live_error) + '<br>' : '')
        + (window.__LIVE_ERR ? '清单接口：' + esc(window.__LIVE_ERR) : '')
        + '</div></div>';
    }

    el.statusBody.innerHTML = html;
    bindFaceFallback(el.statusBody);
    bindStatusItems(recent);
    el.statusLoading.hidden = true;

    // 底部：取数时间 + 空间入口
    var t = d.at ? new Date(d.at * 1000) : new Date();
    el.statusFoot.innerHTML = '<span>更新于 ' + hhmm(t) + ':' + pad2(t.getSeconds()) + '</span>'
      + '<a href="https://space.bilibili.com/' + esc(d.mid || '1512246445')
      + '/dynamic" target="_blank" rel="noopener">到 B 站看动态 →</a>';

    // 按钮态：在播 / 有新内容
    var living = false;
    if (d.live) living = !!d.live.living;
    el.statusFab.classList.toggle('living', living);
    el.statusFabDot.hidden = !(hasNewContent() || living);
  }

  /* 「最新回放」条目：整条点击 = 站内播这一期（点之前先收起面板）。
     顺带问一次 B 站这几期还可见否 —— 失效的只置灰并在小字里说明，
     **不影响站内播放**（站内播的是我们自己取的流，不依赖那条外链）。 */
  function bindStatusItems(list) {
    if (!el.statusBody) return;
    var items = el.statusBody.querySelectorAll('.status-item[data-bvid]');
    [].forEach.call(items, function (it) {
      var go = function (e) {
        var bvid = it.getAttribute('data-bvid');
        if (!bvid) return;
        e && e.preventDefault && e.preventDefault();
        statusClose();
        /* 在歌单 / 直播间 / 监控室 / 设置页点它时，播放器是别人的（applyPlayer 会 return），
           所以先切回回放页、并让地址栏跟上（否则刷新又回到原板块）。 */
        if (state.view !== 'live') {
          try { if (location.hash !== '#/live') location.hash = '#/live'; } catch (e2) { /* 忽略 */ }
          if (typeof setView === 'function') setView('live');
        }
        playProgram(bvid);
      };
      it.addEventListener('click', go);
      it.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') go(e);
      });
    });
    var bvs = (list || []).map(function (p) { return p.bvid; }).filter(Boolean);
    if (!bvs.length) return;
    fetch('/api/video/alive?bvids=' + encodeURIComponent(bvs.join(',')))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var st = (d && d.status) || {};
        Object.keys(st).forEach(function (bv) {
          var it = el.statusBody.querySelector('.status-item[data-bvid="' + bv + '"]');
          if (!it) return;
          if (st[bv] !== 'gone') {
            // unknown（限流/断网）：**不动链接**，只是把「没确认」说清楚，
            // 免得用户点进去才发现打不开，又以为是链接格式的问题
            if (st[bv] === 'unknown') {
              var m0 = it.querySelector('.status-item-meta');
              if (m0 && m0.textContent.indexOf('未能确认') < 0) {
                m0.textContent += ' · 未能确认 B 站是否可见';
              }
            }
            return;
          }
          it.classList.add('is-gone');
          it.title = '这一期在 B 站已不可见，仍可在本站播放';
          var meta = it.querySelector('.status-item-meta');
          if (meta && meta.textContent.indexOf('已不可见') < 0) {
            meta.textContent += ' · B 站已不可见';
          }
        });
      })
      .catch(function () { /* 校验失败不影响外链本身 */ });
  }

  function len2(p) {
    var n = (p.parts || []).length;
    return n > 1 ? n + ' 个分P' : fmtDur(p.duration);
  }

  function loadStatus(refresh, done) {
    if (statusState.loading) { if (done) done(true); return; }
    statusState.loading = true;
    el.statusLoading.hidden = false;
    el.statusLoading.textContent = '正在获取最新状态…';

    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctl) ctl.abort(); }, 12000);
    var url = '/api/status-board' + (refresh ? '?refresh=1' : '');

    fetch(url, ctl ? { signal: ctl.signal } : undefined)
      .then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (d) {
        statusState.data = d;
        statusState.loading = false;
        renderStatus();
        if (done) done(true);
      })
      .catch(function (e) {
        clearTimeout(timer);
        statusState.loading = false;
        el.statusLoading.hidden = true;
        el.statusBody.innerHTML = '<div class="status-block"><div class="status-err">'
          + '拿不到' + FAB_LABEL + '：' + esc(e && e.message ? e.message : String(e))
          + '<br><br>请确认通过 <code>启动.bat</code> 打开页面（本机服务未启动时无法取数据）。'
          + '</div></div>';
        el.statusFoot.innerHTML = '<span>—</span>';
        if (done) done(false);
      });
  }

  function statusOpen() {
    statusState.open = true;
    el.statusPanel.hidden = false;
    el.statusFab.setAttribute('aria-expanded', 'true');
    loadStatus(true);            // 每次展开都现取，保证看到的是最新的
  }

  function statusClose() {
    statusState.open = false;
    el.statusPanel.hidden = true;
    el.statusFab.setAttribute('aria-expanded', 'false');
    markSeen();                  // 收起即视为「已看过」，红点消失
    el.statusFabDot.hidden = true;
  }

  function statusToggle() {
    if (statusState.open) statusClose(); else statusOpen();
  }

  /* ---------------------------------------------------------- 扫码登录 */

  var qrTimer = null;

  function loginClose() {
    el.loginPanel.hidden = true;
    if (qrTimer) { clearInterval(qrTimer); qrTimer = null; }
  }

  /* 未登录时顶栏那颗头像位显示的图标（登出后要能还原回来，所以先存下来） */
  var TB_LOGIN_ICON = '';
  /* 最近一次 /api/status。打开登录弹窗时先按它渲染，避免「先闪一下二维码、
     0.5 秒后才变成账号卡」—— 那一下不只是难看，按钮位置也会跳，真实点击会落空。 */
  var lastStatus = null;

  function refreshStatus(force) {
    // 服务端缓存 30 秒；登录/登出之后必须拿新的，所以那两处传 true
    fetch('/api/status' + (force ? '?refresh=1' : ''))
      .then(function (r) { return r.json(); }).then(applyLoginUI)
      .catch(function () { /* 服务未启动时忽略 */ });
  }

  /* 登录态的**唯一渲染入口**：播放器按钮、顶栏、设置页、弹窗四处都在这里更新。
     openLogin 拿到新鲜状态后也调它 —— 否则「弹窗里显示已登录、顶栏还写着登录」
     （服务端状态缓存 30 秒，这个不一致是真实存在的）。 */
  function applyLoginUI(d) {
    if (!d) return;
    lastStatus = d;
    (function () {
      var logged = !!d.logged;

      // 播放器内那颗（录播页右上角）
      el.loginLabel.textContent = logged ? (d.uname || '已登录') : '登录';
      el.btnLogin.setAttribute('title', logged
        ? ('已登录：' + (d.uname || '') + (d.vip ? '（大会员）' : ''))
        : '扫码登录 B 站，解锁更高清晰度');
      el.btnLogout.hidden = !logged;

      /* 页面顶栏（v1.9.16）：录播姬 / DD 这类把播放器缩到 1px 的板块里，
         播放器内那颗按钮点不到 —— 顶栏这个才是「任何页面都能登录」的入口。 */
      if (el.tbLogin) {
        el.tbLogin.classList.toggle('on', logged);
        el.tbLogin.title = logged
          ? ('已登录：' + (d.uname || '') + '（UID ' + (d.mid || '—') + '）'
             + (d.vip ? ' · 大会员' : '') + ' · 点击查看账号')
          : '登录 B 站（扫码）';
        if (el.tbLoginName) {
          el.tbLoginName.textContent = logged ? (d.uname || ('UID ' + (d.mid || ''))) : '登录';
        }
        if (el.tbLoginFace) {
          el.tbLoginFace.innerHTML = logged
            ? faceHtml(d.face, 'tb-face', d.uname || 'B')
            : (TB_LOGIN_ICON || el.tbLoginFace.innerHTML);
        }
      }

      // 设置页「B 站账号」卡
      if (el.setAccState) {
        el.setAccState.textContent = logged
          ? ('已登录：' + (d.uname || '已登录') + '（UID ' + (d.mid || '—') + '）'
             + (d.vip ? ' · 大会员' : ''))
          : '未登录。点下面的按钮扫码，登录后回放最高 1080P、可发弹幕、录制画质更高。';
      }
      if (el.btnAccLogin) el.btnAccLogin.hidden = logged;
      if (el.btnAccLogout) el.btnAccLogout.hidden = !logged;

      // 弹窗正开着就同步切换（已登录 → 账号卡片；未登录 → 二维码）
      if (el.loginPanel && !el.loginPanel.hidden) syncLoginView(d);
    })();
  }

  /* 把「登录者是谁」画进弹窗：未登录只露出二维码区，已登录换成头像 + 昵称 + UID。 */
  function syncLoginView(d) {
    var logged = !!(d && d.logged);
    if (el.lpAnon) el.lpAnon.hidden = logged;
    if (el.lpMe) el.lpMe.hidden = !logged;
    if (el.lpTitle) el.lpTitle.textContent = logged ? 'B 站账号' : '登录 B 站';
    if (!logged) return;
    if (el.lpFace) el.lpFace.innerHTML = faceHtml(d.face, 'lp-face-img', d.uname || 'B');
    if (el.lpName) el.lpName.textContent = d.uname || '已登录';
    if (el.lpUid) el.lpUid.textContent = 'UID ' + (d.mid || '—');
    if (el.lpVip) el.lpVip.hidden = !d.vip;
  }

  // 全程在本页完成，不跳转外部页面
  function openLogin() {
    el.loginPanel.hidden = false;
    /* 已登录时打开的是「账号状态窗口」，不是二维码 —— 否则每次想看自己是谁都要先等二维码。
       先用 lastStatus 立刻渲染，再拿一次新鲜状态校准：
         · 只等接口的话，弹窗会先按 HTML 默认（二维码位）显示，拿到结果再切换，
           这一下布局跳动会让「关闭」按钮移位（实测真实点击落空）；
         · 服务端缓存 30 秒，所以校准仍然要带 refresh=1。 */
    if (lastStatus) {
      applyLoginUI(lastStatus);
    } else {
      if (el.lpAnon) el.lpAnon.hidden = true;
      if (el.lpMe) el.lpMe.hidden = true;
    }
    fetch('/api/status?refresh=1').then(function (r) { return r.json(); }).then(function (d) {
      if (!d) return;
      applyLoginUI(d);
      if (!d.logged) loginStartQr();      // 确认未登录才去取二维码
    }).catch(function () {
      if (!lastStatus) loginStartQr();    // 连上次状态都没有才退回二维码
    });
  }

  function loginStartQr() {
    syncLoginView(null);                 // 未登录视图
    el.loginQr.innerHTML = '';
    el.loginStatus.textContent = '正在获取二维码…';
    el.btnLogout.hidden = true;

    getJSONTimeout('/api/login/qrcode', 12000).then(function (d) {
      if (d.error || !d.url || !d.key) { el.loginStatus.textContent = '获取二维码失败：' + (d.error || '服务暂不可用') + '（再点一次可以重试）'; return; }
      el.loginQr.innerHTML = '';
      try {
        new QRCode(el.loginQr, {
          text: d.url, width: 152, height: 152,
          colorDark: '#000000', colorLight: '#ffffff',   // 深色主题下必须显式给白底
          correctLevel: QRCode.CorrectLevel.M
        });
      } catch (e) {
        el.loginStatus.textContent = '二维码渲染失败：' + e.message;
        return;
      }
      el.loginStatus.textContent = '用 B 站手机 App 扫码登录';

      var key = d.key;
      if (qrTimer) clearInterval(qrTimer);
      qrTimer = setInterval(function () {
        fetch('/api/login/poll?key=' + encodeURIComponent(key))
          .then(function (r) { return r.json(); })
          .then(function (s) {
            if (s.error) { el.loginStatus.textContent = s.error; return; }
            if (s.code === 0) {
              clearInterval(qrTimer); qrTimer = null;
              el.loginStatus.textContent = s.jct === false
                ? '登录成功，但没取到 bili_jct（发弹幕要用），再扫一次通常就有了'
                : '登录成功，正在按新清晰度重新加载…';
              setTimeout(function () {
                loginClose();
                refreshStatus(true);
                refreshLiveCred();     // 弹幕凭据随登录一起到手，立刻反映到直播间页
                state.mediaBase = null;
                applyPlayer(true);
              }, 800);
            } else if (s.code === 86090) {
              el.loginStatus.textContent = '已扫码，请在手机上点确认';
            } else if (s.code === 86038) {
              el.loginStatus.textContent = '二维码已失效，请重新打开';
              clearInterval(qrTimer); qrTimer = null;
            } else {
              el.loginStatus.textContent = '等待扫码…';
            }
          }).catch(function () { /* 网络抖动忽略，下次轮询继续 */ });
      }, 2000);
    }).catch(function (e) {
      el.loginStatus.textContent = '获取二维码出错：' + e.message;
    });
  }

  function toggleChapters(on) {
    var next = typeof on === 'boolean' ? on : el.chaptersPanel.hidden;
    el.chaptersPanel.hidden = !next;
    if (el.btnOpenChapters) el.btnOpenChapters.setAttribute('aria-expanded', String(next));
    if (next) {
      if (el.songcutPanel) el.songcutPanel.hidden = true;   // 两块面板占同一位置
      renderChapters();
      clipEnsureDir();
    }
  }

  /* ---------------------------------------------------------- 自动歌切
     识别在后端跑（/api/songcut/*：抽帧 → 行首聚类 → 差分切点），
     前端只做三件事：触发、显示进度、让人改。
     ⚠️ 不在这里做任何图像/音频计算 —— 浏览器端 seek 抽帧实测 708ms/帧，
        一场要 18 分钟，算法必须留在后端。 */

  var scState = { cid: '', bvid: '', songs: [], timer: 0, running: false };

  function scParseTime(txt) {
    var m = String(txt || '').trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2})$/);
    if (!m) return NaN;
    return (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]);
  }

  function scRenderProgress(phase, ratio, elapsed) {
    if (!el.scProgress) return;
    el.scProgress.hidden = false;
    if (el.scBar) el.scBar.style.width = Math.round(Math.max(0, Math.min(1, +ratio || 0)) * 100) + '%';
    if (el.scNote) {
      el.scNote.textContent = phase
        ? (phase + (elapsed ? '（已用 ' + Math.round(elapsed) + ' 秒）' : ''))
        : '';
    }
  }

  function scRender(list) {
    scState.songs = (list || []).map(function (x) {
      return { t0: +x.t0 || 0, t1: +x.t1 || 0, name: String(x.name || ''),
               conf: +x.conf || 0, src: String(x.src || 'frame') };
    });
    if (el.scList) {
      el.scList.innerHTML = scState.songs.length ? scState.songs.map(function (x, i) {
        return '<div class="sc-row" data-i="' + i + '">'
          + '<span class="sc-n">' + (i + 1) + '</span>'
          + '<input class="sc-t" data-k="t0" value="' + fmtClock(x.t0) + '" aria-label="开始时间">'
          + '<span class="sc-dur" data-k="dur">' + Math.round((x.t1 - x.t0) / 60) + ' 分</span>'
          + '<input class="sc-t" data-k="t1" value="' + fmtClock(x.t1) + '" aria-label="结束时间">'
          + '<input class="sc-name" data-k="name" value="' + esc(x.name)
          + '" placeholder="歌名（可空）">'
          + '<button class="sc-del" data-k="del" title="删掉这一首" aria-label="删掉这一首">×</button>'
          + '</div>';
      }).join('') : '<div class="sc-empty">还没有结果。点「开始识别」会在后台分析这一场。</div>';
    }
    if (el.scCount) {
      el.scCount.textContent = scState.songs.length ? ('共 ' + scState.songs.length + ' 首') : '';
    }
    if (el.scApply) el.scApply.disabled = !scState.songs.length || scState.running;
  }

  function scStop() {
    scState.running = false;
    if (scState.timer) { clearTimeout(scState.timer); scState.timer = 0; }
    if (el.scRun) el.scRun.disabled = false;
    if (el.scProgress) el.scProgress.hidden = true;
    if (el.scApply) el.scApply.disabled = !scState.songs.length;
  }

  function scFail(msg) {
    scStop();
    if (el.scNote) el.scNote.textContent = '识别失败：' + (msg || '未知原因');
    pvToast('自动歌切失败：' + (msg || '未知原因'));
  }

  function scPoll() {
    if (!scState.cid) return;
    var q = '?cid=' + encodeURIComponent(scState.cid)
          + '&station=' + encodeURIComponent(ST || '');
    fetch('/api/songcut/status' + q).then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.running) {
          scState.running = true;
          scRenderProgress(d.phase, d.progress, d.elapsed);
          scState.timer = setTimeout(scPoll, 1200);
          return;
        }
        scStop();
        if (d.error) { scFail(d.error); return; }
        var got = d.songs && d.songs.length ? d.songs : (d.saved || []);
        if (got.length) {
          scRender(got);
          if (el.scNote) {
            var named = Math.round(d.named || 0);
            var voiced = Math.round(d.voiced || 0);
            el.scNote.textContent = '识别完成：' + got.length + ' 首'
              + (named ? '（' + named + ' 首读到歌名）' : '（画面里没读到歌名，可手填）')
              + (voiced ? '，另有 ' + voiced + ' 首音频偏静、可能不是歌' : '')
              + '，用时 ' + Math.round(d.elapsed || 0) + ' 秒。'
              + (d.engine === 'plugin'
                  ? (d.fallbackFrom === 'ocr'
                     ? '来源：插件（画面里没有歌名条，已自动改用）。'
                     : '来源：插件。')
                  : '')
              + (d.nameFill ? '其中 ' + d.nameFill + ' 段歌名由音频识别补全。' : '')
              + '可改起止时间与歌名，再点「应用到本场」。';
          }
        } else {
          scRender([]);
          if (el.scNote) el.scNote.textContent = '没有找到「歌名」行 —— 这一场的画面上可能没有歌名浮层。';
        }
      })
      .catch(function () { scState.timer = setTimeout(scPoll, 2500); });
  }

  /* 高强度识别：抽帧间隔 5 秒 → 2.5 秒（帧数翻倍，耗时约 2 倍）。
     歌与歌挨得很近、或只切到一半的场次用它；开关状态记在本机。 */
  function scDeep() {
    var cb = document.getElementById('songcut-deep');
    return !!(cb && cb.checked);
  }

  function scStart() {
    var seg = currentSeg();
    if (!seg) { pvToast('还没有正在播放的场次'); return; }
    if (!el.scRun || el.scRun.disabled) return;
    scState.cid = seg.cid;
    scState.bvid = seg.bvid;
    el.scRun.disabled = true;
    scRenderProgress('提交任务', 0, 0);
    // 把这一场的时长带过去：后端用它把 ffmpeg 的「已处理时长」换算成真实百分比。
    // ⚠️ cycle.order 的每一项是**节目**，分P 在 .parts[] 里 —— 直接按 p.cid 匹配会全落空。
    var dur = 0;
    var order = (state.cycle && state.cycle.order) || [];
    for (var oi = 0; oi < order.length && !dur; oi++) {
      var parts = order[oi].parts || [];
      for (var pi = 0; pi < parts.length; pi++) {
        if (String(parts[pi].cid) === String(seg.cid)) {
          dur = +parts[pi].duration || +order[oi].duration || 0;
          break;
        }
      }
    }
    fetch('/api/songcut/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bvid: seg.bvid, cid: seg.cid, station: ST || '',
                             dur: dur,
                             deep: scDeep() ? 1 : 0 })
    }).then(function (r) {
      return r.json().then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (x) {
      if (!x.ok) { scFail((x.d && x.d.error) || '启动失败'); return; }
      scState.running = true;
      scPoll();
    }).catch(function (e) { scFail(String(e)); });
  }

  function scApply() {
    if (!scState.songs.length) return;
    var bad = scState.songs.filter(function (x) { return !(x.t1 > x.t0 + 10); });
    if (bad.length) { pvToast('有 ' + bad.length + ' 首的起止时间不合法（结束要比开始晚 10 秒以上）'); return; }
    if (el.scApply) el.scApply.disabled = true;
    fetch('/api/songcut/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ station: ST || '', cid: scState.cid, songs: scState.songs })
    }).then(function (r) {
      return r.json().then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (x) {
      if (!x.ok) { pvToast('写入失败：' + ((x.d && x.d.error) || '未知')); return; }
      pvToast('已写入本场 ' + x.d.count + ' 首（stations/<主播>/songs.js）');
      /* 页面里这份同步更新：这样「自动歌切」开关不用刷新就能对**下一支**生效；
         当前这一支不动（正在听的位置不能被重排扯走）。 */
      window.SONGS = window.SONGS || {};
      window.SONGS[String(scState.cid)] = scState.songs.slice();
      /* 歌切结果同时就是这一场的分段（后端已写进 segments.js）：
         内存这份也要跟着更新，否则左侧「本场分段」永远显示「本场暂无分段」——
         用户点了「应用到本场」却什么都看不到，就是这个缺口。 */
      window.SEGMENTS = window.SEGMENTS || {};
      window.SEGMENTS[String(scState.cid)] = scState.songs.map(function (s) {
        return { start: Math.round(+s.t0 || 0), end: Math.round(+s.t1 || 0),
                 label: String(s.name || '') };
      });
      syncSetRows();
      try { renderChapters(); } catch (e) { /* 面板没打开时渲染失败不影响写入结果 */ }
      if (el.scNote) {
        el.scNote.textContent = '已写入 ' + x.d.count + ' 首'
          + (x.d.segments ? '，并生成了 ' + x.d.segments + ' 段「本场分段」' : '')
          + (state.songcut ? '。自动歌切已开：切到下一支起按这份歌单走。'
                           : '。可在播放器设置里打开「自动歌切」只播这些段落。');
      }
      if (el.scApply) el.scApply.disabled = false;
    }).catch(function (e) { pvToast('写入失败：' + e); });
  }

  /* ---------------------------------------------------------- 歌名识别来源
     两档：默认内置 OCR（读画面歌名条）/ 插件（songcut_fix.py 定边界并给歌名）。
     选择存本机（%LOCALAPPDATA%\ReplayRadio\songcut_engine.json），由后端起任务时读取。
     ⚠️ 监听器一律包一层 `function () { saveEngine(); }`：直接把 saveEngine 挂上去时，
        第一个参数是 DOM Event，会被当成「用户选了文件夹」，于是切到「内置 OCR」
        反而往后端提交 engine=plugin + 一个 Event 当路径（后端报 {'isTrusted': True}），
        落库失败又不刷新界面 —— 下拉停在 OCR、状态行仍写着外部插件。 */
  var scEngines = null;
  var engineLoaded = false;

  function scMode() {
    return (el.scEngine && el.scEngine.value === 'plugin') ? 'plugin' : 'ocr';
  }

  /* 下拉决定「插件路径」整行的可见性与可用性。
     内置模式下必须连行一起收起并禁用：路径留着也生效不了，能改只会造成状态错乱。 */
  function applyEngineGate(mode) {
    var off = mode !== 'plugin';
    if (el.scPluginRow) el.scPluginRow.hidden = off;
    if (el.scPlugin) el.scPlugin.disabled = off;
    if (el.scPluginPick) el.scPluginPick.disabled = off;
  }

  function engineNoteText(mode) {
    if (mode !== 'plugin') {
      return '当前：默认内置 OCR —— 读画面上的歌名条切歌，不需要插件，也不联网。';
    }
    if (!scEngines || !scEngines.pluginOk) {
      return '当前：插件 —— 路径无效，点「选择文件夹」指到 songcut_fix.py 所在目录。';
    }
    return '当前：插件 —— 定位与歌名都交给 songcut_fix.py'
      + (scEngines.pythonOk ? '（已就绪）。' : '（但没找到能跑它的 Python，识别会失败）。');
  }

  function syncEngineUI(d) {
    scEngines = d || scEngines;
    if (!scEngines) return;
    var mode = scEngines.engine === 'plugin' ? 'plugin' : 'ocr';
    if (el.scEngine && el.scEngine.value !== mode) el.scEngine.value = mode;
    if (el.scPlugin && document.activeElement !== el.scPlugin) {
      el.scPlugin.value = scEngines.plugin || '';
    }
    if (el.scPluginList) {
      el.scPluginList.innerHTML = (scEngines.options || []).map(function (p) {
        return '<option value="' + esc(p) + '"></option>';
      }).join('');
    }
    applyEngineGate(mode);
    if (el.scEngineNote) el.scEngineNote.textContent = engineNoteText(mode);
  }

  function loadEngines() {
    if (!el.scEngine) return;
    fetch('/api/songcut/engines').then(function (r) { return r.json(); })
      .then(syncEngineUI)
      .catch(function () { /* 后端没起来时不打扰 */ });
  }

  /* mode/path 都由调用方显式给出（不再靠「第一个参数是不是真值」猜意图）。 */
  function saveEngine(mode, path) {
    if (!el.scEngine) return;
    mode = mode || scMode();
    var body = { engine: mode };
    if (mode === 'plugin') {
      var p = (path != null ? String(path) : (el.scPlugin && el.scPlugin.value || '')).trim();
      // 路径空着就用扫描到的第一个，免得「选了插件但什么都没填」被后端拒绝
      if (!p && scEngines && (scEngines.options || []).length) {
        p = scEngines.options[0];
        if (el.scPlugin) el.scPlugin.value = p;
      }
      body.plugin = p;
    }
    applyEngineGate(mode);          // 先让界面跟手，不等后端
    fetch('/api/songcut/engine', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (r) {
      return r.json().then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (x) {
      if (!x.ok) {
        pvToast('保存失败：' + ((x.d && x.d.error) || '未知'));
        loadEngines();              // 失败就把界面拉回后端真实状态，别让下拉说谎
        return;
      }
      pvToast(mode === 'plugin' && path != null
        ? '已启用插件：' + x.d.plugin
        : '识别来源已保存：' + (mode === 'plugin' ? '插件' : '默认内置 OCR'));
      loadEngines();
    }).catch(function (e) { pvToast('保存失败：' + e); loadEngines(); });
  }

  function openSongcut(auto) {
    var seg = currentSeg();
    if (!seg) { pvToast('还没有正在播放的场次'); return; }
    setView('live');
    scState.cid = seg.cid;
    scState.bvid = seg.bvid;
    if (el.chaptersPanel) el.chaptersPanel.hidden = true;
    if (el.markPanel) el.markPanel.hidden = true;
    if (el.songcutPanel) el.songcutPanel.hidden = false;
    if (el.songcutSub) el.songcutSub.textContent = (seg.title || '').slice(0, 20);
    if (el.scNote) el.scNote.textContent = '正在读取这一场已保存的结果…';
    scRender([]);
    fetch('/api/songcut/status?cid=' + encodeURIComponent(seg.cid)
          + '&station=' + encodeURIComponent(ST || ''))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (d.running) {
          scState.running = true;
          el.scRun.disabled = true;
          scRenderProgress(d.phase, d.progress, d.elapsed);
          scPoll();
          return;
        }
        if ((d.saved || []).length) {
          scRender(d.saved);
          if (el.scNote) el.scNote.textContent = '已载入上次保存的 ' + d.saved.length + ' 首，可以直接改。';
        } else if (el.scNote) {
          /* 没有 OCR 增强包时**不要自动开跑**：探针定位不了歌名条，会退回固定区域，
             跑十几分钟得到一堆「1 分钟一首」的假分段（实测 114 段、歌名全是噪声）。
             先让用户把包装上，比跑完再解释划算。 */
          var noPack = d.ocrPack === false;
          el.scNote.textContent = noPack
            ? '⚠️ 没找到 OCR 增强包（EXE 同目录的 ocr 文件夹，或把「噼里啪啦-OCR增强包.zip」'
              + '放在 EXE 旁边后重开）。现在跑只能退回固定区域，歌名基本读不出来。'
            : '这一场还没识别过。点「开始识别」，后台跑（1 小时内的场次约 3~5 分钟，长场更久）。';
          // 首页那个「自动歌切」入口是一键直达：没有旧结果就直接开始，少点一次
          if (auto && !noPack) scStart();
        }
      })
      .catch(function () {
        if (el.scNote) el.scNote.textContent = '读取失败，可以直接点「开始识别」。';
        if (auto) scStart();
      });
  }

  function closeSongcut() {
    if (el.songcutPanel) el.songcutPanel.hidden = true;
    scStop();
  }

  /* ---------------------------------------------------------- 录播姬（v1.9.15）
     真正的录制在后端：一个调度线程按房间起 ffmpeg 直存 FLV（-c copy，不转码）。
     前端只做四件事 —— 列房间、开关监控、看状态、改输出目录。
     ⚠️ 状态每 2.5 秒刷一次，所以**房间卡片是增量更新**：整块 innerHTML 重建会
        把用户正在输入的「添加房间」清空、把焦点弄丢（实测过）。
     房间集合变化时才重建卡片结构，其余只改文本。 */

  var rcState = {
    data: null, files: null, timer: 0, tick: 0, tab: 'rooms', at: 0,
    sort: localStorage.getItem('xl_rc_sort') || 'none',
    showTitle: localStorage.getItem('xl_rc_title') !== '0',
    showLog: localStorage.getItem('xl_rc_log') !== '0'
  };

  var RC_LABEL = { idle: '未监控', waiting: '等待开播', recording: '录制中', error: '出错' };
  var RC_CLASS = { idle: '', waiting: 'wait', recording: 'rec', error: 'err' };

  var RC_TABS = ['rooms', 'files', 'log', 'settings'];

  function rcQ(id) { return document.getElementById(id); }

  function rcSetTab(tab) {
    if (tab === 'log' && !rcState.showLog) tab = 'rooms';
    rcState.tab = RC_TABS.indexOf(tab) >= 0 ? tab : 'rooms';
    RC_TABS.forEach(function (k) {
      var p = rcQ('rc-pane-' + k);
      if (p) p.hidden = (k !== rcState.tab);
    });
    if (el.rcNav) {
      Array.prototype.forEach.call(el.rcNav.children, function (b) {
        b.classList.toggle('on', b.getAttribute('data-tab') === rcState.tab);
      });
    }
    if (rcState.tab === 'log' && el.rcLog) el.rcLog.scrollTop = el.rcLog.scrollHeight;
    if (rcState.tab === 'settings') rcFnamePreview();
  }

  /* 左栏：功能计数 + 房间快捷列表 + 自动录制开关。
     ⚠️ 与房间卡片同理，结构只在房间集合变化时重建 —— 房间列表也带 data-sig。 */
  function rcPaintNav(d) {
    var rooms = d.rooms || [];
    if (el.rcNavRooms) el.rcNavRooms.textContent = String(rooms.length);
    if (el.rcNavFiles) {
      el.rcNavFiles.textContent = String((rcState.files && rcState.files.total) || 0);
    }
    if (el.rcNavRoomsList) {
      var sig = rooms.map(function (r) { return r.room; }).join(',');
      if (el.rcNavRoomsList.getAttribute('data-sig') !== sig) {
        el.rcNavRoomsList.setAttribute('data-sig', sig);
        el.rcNavRoomsList.innerHTML = rooms.length ? rooms.map(function (r) {
          return '<button type="button" data-goto="' + esc(r.room) + '">'
            + '<i class="dot" data-role="dot"></i>'
            + '<span class="nm" title="' + esc(r.name) + '">' + esc(r.name) + '</span></button>';
        }).join('') : '<button type="button" disabled>还没有房间</button>';
      }
      rooms.forEach(function (r) {
        var b = el.rcNavRoomsList.querySelector('[data-goto="' + r.room + '"]');
        if (!b) return;
        var dot = b.querySelector('[data-role="dot"]');
        if (dot) dot.className = 'dot ' + (RC_CLASS[r.state] || '');
        b.title = r.name + ' · ' + (RC_LABEL[r.state] || r.state);
      });
    }
    var auto = !!(d.settings && d.settings.auto);
    [el.rcAuto, el.rcAuto2, rcQ('rc-auto3')].forEach(function (cb) {
      if (cb && cb.checked !== auto) cb.checked = auto;
    });
  }

  function rcSize(n) {
    n = +n || 0;
    if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return Math.round(n / 1024) + ' KB';
  }

  function rcStamp(ts) {
    var d = new Date((+ts || 0) * 1000);
    if (!+ts) return '';
    function p2(v) { return (v < 10 ? '0' : '') + v; }
    return (d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
  }

  /* 录制时长要**连续**走：状态 2.5 秒才拉一次，只靠服务端的 since/now 会一跳一跳，
     所以本地按「上次拉取时刻 + 已经过去的秒数」补差。 */
  function rcElapsed(r) {
    if (!r || !r.since) return 0;
    var base = (rcState.data && rcState.data.now) || 0;
    var drift = rcState.at ? (Date.now() - rcState.at) / 1000 : 0;
    return Math.max(0, base + drift - r.since);
  }

  function rcSorted(rooms) {
    var arr = (rooms || []).slice();
    if (rcState.sort === 'room') {
      arr.sort(function (a, b) { return (+a.room || 0) - (+b.room || 0); });
    } else if (rcState.sort === 'state') {
      var rank = { recording: 0, waiting: 1, error: 2, idle: 3 };
      arr.sort(function (a, b) {
        var d = (rank[a.state] || 9) - (rank[b.state] || 9);
        return d || ((+a.room || 0) - (+b.room || 0));
      });
    }
    return arr;
  }

  function rcRoomHtml(r) {
    return '<div class="rc-room" data-room="' + esc(r.room) + '">'
      + '<div class="rc-room-top">'
      + faceHtml(r.face, 'rc-face', r.name)
      + '<div class="rc-room-id"><b class="rc-name" title="' + esc(r.name) + '">'
      + esc(r.name) + '</b><span class="rc-room-no"><span>房间 ' + esc(r.room) + '</span>'
      + (r.uid ? '<span>UID ' + esc(r.uid) + '</span>' : '') + '</span></div>'
      + '<span class="rc-st" data-role="st"><i></i><span data-role="sttxt">未监控</span></span>'
      + '</div>'
      + '<p class="rc-title" data-role="title"></p>'
      + '<div class="rc-meta-row"><span class="rc-area" data-role="area"></span>'
      + '<span class="rc-size" data-role="size"></span></div>'
      + '<p class="rc-err" data-role="err" hidden></p>'
      + '<div class="rc-btns">'
      + '<button class="btn small primary" data-act="toggle" type="button" title="开始/停止监控">开始</button>'
      + '<button class="btn small ghost" data-act="live" type="button" title="在新标签页打开原直播间">直播间</button>'
      + '<button class="btn small ghost" data-act="dir" type="button" title="打开这一路的输出目录">目录</button>'
      + '<button class="btn small ghost" data-act="del" type="button" title="从列表里删除这个房间">删除</button>'
      + '</div></div>';
  }

  function rcAddHtml() {
    return '<div class="rc-add">'
      + '<b>＋ 添加房间</b>'
      + '<div class="rc-add-row">'
      + '<input class="rc-input" id="rc-new" type="text" spellcheck="false"'
      + ' placeholder="房间号或房间链接" aria-label="房间号或直播间链接" autocomplete="off">'
      + '<button class="btn small primary" id="rc-new-ok" type="button">确定</button>'
      + '</div>'
      + '<span class="rc-ids">也可以直接填主播 UID</span></div>';
  }

  function rcPaintRooms(d) {
    var box = el.rcGrid;
    if (!box) return;
    var rooms = rcSorted(d.rooms || []);
    var sig = rooms.map(function (r) { return r.room; }).join(',') + '|' + rcState.sort;
    if (box.getAttribute('data-sig') !== sig) {
      box.setAttribute('data-sig', sig);
      box.innerHTML = rooms.map(rcRoomHtml).join('') + rcAddHtml();
      bindFaceFallback(box);
    }
    rooms.forEach(function (r) {
      var card = box.querySelector('.rc-room[data-room="' + r.room + '"]');
      if (!card) return;
      var st = r.state || 'idle';
      var sb = card.querySelector('[data-role="st"]');
      var txt = RC_LABEL[st] || st;
      if (st === 'recording') txt = '录制中 ' + fmtClock(rcElapsed(r));
      if (sb) {
        sb.className = 'rc-st ' + (RC_CLASS[st] || '');
        var tt = sb.querySelector('[data-role="sttxt"]');
        if (tt) tt.textContent = txt;
        sb.title = r.error || txt;
      }
      var tl = card.querySelector('[data-role="title"]');
      if (tl) {
        tl.textContent = r.title || (r.enabled ? '等待开播…' : '还没开始监控');
        tl.title = r.title || '';
      }
      var ar = card.querySelector('[data-role="area"]');
      if (ar) {
        ar.textContent = r.area || '';
        ar.hidden = !r.area;
      }
      var sz = card.querySelector('[data-role="size"]');
      if (sz) {
        var bits = [];
        if (st === 'recording' && r.bytes) bits.push(rcSize(r.bytes));
        if (r.segNo > 1) bits.push('第 ' + r.segNo + ' 段');
        if (r.hasXml) bits.push('弹幕');
        if (r.hasCover) bits.push('封面');
        sz.textContent = bits.join(' · ');
      }
      var er = card.querySelector('[data-role="err"]');
      if (er) {
        er.hidden = !r.error;
        er.textContent = r.error || '';
      }
      var btn = card.querySelector('[data-act="toggle"]');
      if (btn) {
        btn.textContent = r.enabled ? '停止' : '开始';
        btn.className = 'btn small ' + (r.enabled ? 'ghost' : 'primary');
      }
    });
  }

  function rcPaintMeta(d) {
    var rooms = d.rooms || [];
    var rec = rooms.filter(function (r) { return r.state === 'recording'; }).length;
    var wait = rooms.filter(function (r) { return r.enabled && r.state !== 'recording'; }).length;
    var free = (d.disk && d.disk.free) || 0;
    if (el.rcMeta) {
      el.rcMeta.innerHTML = '<span>ffmpeg '
        + (d.ffmpeg ? '<b>已就绪</b>' : '<b class="warn">未找到</b>')
        + '</span><span>剩余 <b>' + rcSize(free) + '</b></span>'
        + '<span><b>' + rec + '</b> / ' + d.maxLive + ' 路录制中</span>'
        + '<span>' + rooms.length + ' 个房间</span>'
        + (d.busy ? '<span class="warn">后台写盘中，关页面不会中断</span>' : '');
    }
    var pill = rcQ('rc-head-pill');
    var ptxt = rcQ('rc-head-pill-txt');
    if (pill && ptxt) {
      pill.className = 'rc-pill ' + (rec ? 'rec' : (wait ? 'wait' : ''));
      ptxt.textContent = rec ? ('录制中 ' + rec + ' 路')
        : (wait ? ('等待开播 ' + wait + ' 个') : '空闲');
    }
  }

  function rcPaintFiles(d, f) {
    if (!el.rcFiles) return;
    var list = (f && f.files) || [];
    if (el.rcFilesStat) {
      var total = 0;
      list.forEach(function (x) { total += (+x.size || 0); });
      el.rcFilesStat.textContent = list.length
        ? ('共 ' + list.length + ' 个 · ' + rcSize(total)) : '';
    }
    if (!list.length) {
      el.rcFiles.innerHTML = '<p class="live-note" style="margin:0">还没有录制文件。'
        + '点房间卡片上的「开始监控」，开播后会自动录到输出目录。</p>';
      return;
    }
    el.rcFiles.innerHTML = list.slice(0, 120).map(function (x) {
      return '<div class="rc-file"><span class="nm" title="' + esc(x.file) + '">'
        + esc(x.file) + '</span><span class="sz">' + rcSize(x.size) + '</span>'
        + '<span class="tm">' + esc(rcStamp(x.mtime)) + '</span>'
        + '<span class="op"><button class="rc-mini" type="button" data-replay="'
        + esc(x.file) + '">回放</button>'
        + '<button class="rc-mini" type="button" data-reveal="'
        + esc(x.path || '') + '">定位</button></span></div>';
    }).join('');
  }

  function rcPaintLog(d) {
    if (!el.rcLog) return;
    var rows = (d.log || []).slice(-120);
    if (!rows.length) {
      el.rcLog.innerHTML = '<div><span class="t">—</span><span class="msg">还没有日志</span></div>';
      return;
    }
    el.rcLog.innerHTML = rows.map(function (x) {
      var lv = x.lv === 'err' ? 'err' : (x.lv === 'warn' ? 'warn' : (x.lv === 'ok' ? 'ok' : ''));
      return '<div><span class="t">' + esc(x.t) + '</span>'
        + '<span class="lv lv-' + lv + '">' + esc(lv || 'info') + '</span>'
        + '<span class="msg">' + (x.name ? '[' + esc(x.name) + '] ' : '') + esc(x.msg) + '</span></div>';
    }).join('');
    el.rcLog.scrollTop = el.rcLog.scrollHeight;      // 跟到最新一条
  }

  /* 设置面板：所有 [data-rc-set] 控件都由这里回填。
     ⚠️ 用户正在输入的框不要抢（document.activeElement 判定）。 */
  function rcPaintSettings(d) {
    var s = (d && d.settings) || {};
    Array.prototype.forEach.call(document.querySelectorAll('[data-rc-set]'), function (inp) {
      var k = inp.getAttribute('data-rc-set');
      if (inp.type === 'radio') {
        inp.checked = String(s[k] || '') === inp.value;
      } else if (inp.type === 'checkbox') {
        inp.checked = !!s[k];
      }
    });
    function val(id, v) {
      var e = rcQ(id);
      if (e && document.activeElement !== e) e.value = v;
    }
    val('rc-dir', s.dir || '');
    val('rc-qnids', s.qnIds || '');
    val('rc-seg-size', s.segmentSize || 1024);
    val('rc-seg-min', s.segmentMinutes || 60);
    val('rc-skip', s.skipTitle || '');
    val('rc-wh2', s.webhookV2 || '');
    val('rc-wh1', s.webhookV1 || '');
    var fname = rcQ('rc-fname');
    if (fname && document.activeElement !== fname) {
      fname.value = s.filenameDefault ? (d.template || '') : (s.filename || '');
    }
    rcSyncTraySwitches(s);
  }

  /* 两个开关（录播姬设置 / 全局设置）都指向同一个设置项。
     ⚠️ 只能按**刚保存的值**回填：这里如果去读 rcState.data，全局设置页上那份
     数据是进入页面时拉的快照（rcLoad 在非录播姬页会直接 return，不会刷新），
     点一下就会被旧值立刻翻回原样 —— 表现就是「开关点了没反应」。 */
  function rcApplyTraySwitch(on) {
    on = !!on;
    var a = document.querySelector('[data-rc-set="tray"]');
    if (a && a.checked !== on) a.checked = on;
    var b = rcQ('set-tray');
    if (b && b.checked !== on) b.checked = on;
    var note = rcQ('set-tray-note');
    if (note) {
      note.textContent = on
        ? '图标已显示在系统托盘。关闭图标不会影响录制；网页全部关闭且没有录制任务时后台进程会自动退出。'
        : '图标已隐藏（不影响录制）。网页全部关闭且没有录制任务时后台进程会自动退出；'
          + '如果还有录制在写盘，进程会留在后台，把当前文件完整写完再安全退出。';
    }
    var tn = rcQ('rc-tray-note');
    var tray = (rcState.data && rcState.data.tray) || {};
    if (tn && tray.failed) {
      tn.textContent = '这台系统没能显示托盘图标：' + tray.failed + '（不影响录制）';
    }
  }

  function rcSyncTraySwitches(s) {
    s = s || ((rcState.data && rcState.data.settings) || {});
    rcApplyTraySwitch(!!s.tray);
  }

  function rcApplyUI() {
    var main = document.querySelector('.rc-main');
    if (main) main.classList.toggle('rc-hide-meta', !rcState.showTitle);
    if (el.rcNavLog) el.rcNavLog.hidden = !rcState.showLog;
    if (!rcState.showLog && rcState.tab === 'log') rcSetTab('rooms');
    rcSyncMenu();
  }

  function rcSyncMenu() {
    var menu = rcQ('rc-view-menu');
    if (!menu) return;
    Array.prototype.forEach.call(menu.querySelectorAll('[data-sort]'), function (b) {
      b.setAttribute('aria-checked',
        b.getAttribute('data-sort') === rcState.sort ? 'true' : 'false');
    });
    var s = (rcState.data && rcState.data.settings) || {};
    Array.prototype.forEach.call(menu.querySelectorAll('[data-toggle]'), function (b) {
      var k = b.getAttribute('data-toggle');
      var on = k === 'notify' ? !!s.notify
        : (k === 'showTitle' ? rcState.showTitle : rcState.showLog);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
    });
  }

  function rcPaint() {
    var d = rcState.data;
    if (!d) return;
    rcPaintRooms(d);
    rcPaintNav(d);
    rcPaintMeta(d);
    rcPaintFiles(d, rcState.files);
    rcPaintLog(d);
    rcPaintSettings(d);
    rcApplyUI();
  }

  function rcLoad() {
    if (state.view !== 'recorder') return;
    fetch('/api/recorder/state').then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || d.error) return;
        rcState.data = d;
        rcState.at = Date.now();
        return fetch('/api/recorder/files').then(function (r) { return r.json(); })
          .then(function (f) { rcState.files = f || null; });
      })
      .then(function () { rcPaint(); })
      .catch(function () { /* 下一轮会重试 */ });
  }

  function rcTickLocal() {
    if (state.view !== 'recorder' || !rcState.data) return;
    Array.prototype.forEach.call(document.querySelectorAll('#rc-grid .rc-room'), function (card) {
      var room = card.getAttribute('data-room');
      var r = null;
      (rcState.data.rooms || []).forEach(function (x) { if (x.room === room) r = x; });
      if (!r || r.state !== 'recording') return;
      var tt = card.querySelector('[data-role="sttxt"]');
      if (tt) tt.textContent = '录制中 ' + fmtClock(rcElapsed(r));
    });
  }

  function rcPost(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {})
    }).then(function (r) {
      return r.json().then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (x) {
      if (!x.ok) {
        pvToast('录播姬：' + ((x.d && x.d.error) || '操作失败'));
        return false;
      }
      rcLoad();
      return true;
    }).catch(function (e) {
      pvToast('录播姬：' + e);
      return false;
    });
  }

  function rcSaveSettings(body, key) {
    return rcPost('/api/recorder/settings', body).then(function (ok) {
      if (!ok) return false;
      if (key === 'tray') {
        // 先把「保存后的值」写进本地快照再回填，避免被旧快照翻回去
        if (rcState.data && rcState.data.settings) {
          rcState.data.settings.tray = !!body.tray;
        }
        rcApplyTraySwitch(!!body.tray);
        setTimeout(rcTrayLoad, 320);       // 再向后台确认一次（含 tray.failed）
      }
      pvToast('设置已保存');
      if (key === 'filenameDefault' || key === 'filename') rcFnamePreview(true);
      return true;
    });
  }

  function rcAdd() {
    var inp = rcQ('rc-new');
    var v = inp ? inp.value.trim() : '';
    if (!v) { if (inp) inp.focus(); return; }
    rcPost('/api/recorder/add', { input: v }).then(function (ok) {
      if (ok && inp) inp.value = '';
    });
  }

  function rcToggle(room, enabled) {
    return rcPost(enabled ? '/api/recorder/stop' : '/api/recorder/start', { room: room });
  }

  var rcNameTimer = 0;
  function rcFnamePreview(force) {
    var inp = rcQ('rc-fname');
    var cb = document.querySelector('[data-rc-set="filenameDefault"]');
    var prev = rcQ('rc-fname-prev');
    if (!inp || !cb) return;
    if (rcNameTimer) clearTimeout(rcNameTimer);
    rcNameTimer = setTimeout(function () {
      fetch('/api/recorder/name_test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ template: inp.value, filenameDefault: cb.checked })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (prev) prev.textContent = d && d.full ? ('示例：' + d.full) : '　';
      }).catch(function () { /* 预览失败不影响保存 */ });
    }, force ? 0 : 350);
  }

  function rcTrayLoad() {
    fetch('/api/recorder/state').then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d || d.error) return;
        rcState.data = d;
        rcState.at = Date.now();
        rcSyncTraySwitches(d.settings);
      }).catch(function () {});
  }

  function rcEnter() {
    rcSetTab(rcState.tab);
    rcLoad();
    if (rcState.timer) clearInterval(rcState.timer);
    if (rcState.tick) clearInterval(rcState.tick);
    rcState.timer = setInterval(rcLoad, 2500);
    rcState.tick = setInterval(rcTickLocal, 1000);
  }

  function rcLeave() {
    if (rcState.timer) { clearInterval(rcState.timer); rcState.timer = 0; }
    if (rcState.tick) { clearInterval(rcState.tick); rcState.tick = 0; }
  }

  function rcMenuOpen(open) {
    var m = rcQ('rc-view-menu');
    var b = rcQ('rc-view-btn');
    if (!m || !b) return;
    m.hidden = !open;
    b.setAttribute('aria-expanded', open ? 'true' : 'false');
  }

  function bindRecorder() {
    if (el.rcGrid) {
      el.rcGrid.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('button') : null;
        if (!b) return;
        if (b.id === 'rc-new-ok') { rcAdd(); return; }
        var card = b.closest('.rc-room');
        if (!card) return;
        var room = card.getAttribute('data-room');
        var act = b.getAttribute('data-act');
        if (act === 'toggle') {
          rcToggle(room, !!(b.textContent.indexOf('停止') >= 0));
        } else if (act === 'live') {
          window.open('https://live.bilibili.com/' + encodeURIComponent(room),
                      '_blank', 'noopener');
        } else if (act === 'dir') {
          rcPost('/api/recorder/open', { room: room });
        } else if (act === 'del') {
          if (window.confirm('删除这个房间？已经录好的文件不会被删除。')) {
            rcPost('/api/recorder/remove', { room: room });
          }
        }
      });
      el.rcGrid.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && e.target && e.target.id === 'rc-new') {
          e.preventDefault();
          rcAdd();
        }
      });
    }
    if (el.rcNav) el.rcNav.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button[data-tab]') : null;
      if (b) rcSetTab(b.getAttribute('data-tab'));
    });
    if (el.rcNavRoomsList) el.rcNavRoomsList.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('button[data-goto]') : null;
      if (!b) return;
      rcSetTab('rooms');
      var card = el.rcGrid && el.rcGrid.querySelector(
        '.rc-room[data-room="' + b.getAttribute('data-goto') + '"]');
      if (!card) return;
      card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      card.classList.add('flash');
      setTimeout(function () { card.classList.remove('flash'); }, 1200);
    });
    [el.rcAuto, el.rcAuto2, rcQ('rc-auto3')].forEach(function (cb) {
      if (!cb) return;
      cb.addEventListener('change', function () {
        rcSaveSettings({ auto: cb.checked }, 'auto');
      });
    });

    /* 视图菜单 */
    var vbtn = rcQ('rc-view-btn');
    var vmenu = rcQ('rc-view-menu');
    if (vbtn) {
      vbtn.addEventListener('click', function (e) {
        e.stopPropagation();
        rcMenuOpen(vmenu ? vmenu.hidden : false);
      });
    }
    if (vmenu) {
      vmenu.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('button') : null;
        if (!b) return;
        var sort = b.getAttribute('data-sort');
        if (sort) {
          rcState.sort = sort;
          localStorage.setItem('xl_rc_sort', sort);
          if (rcState.data) rcPaintRooms(rcState.data);
          rcSyncMenu();
          rcMenuOpen(false);
          return;
        }
        var k = b.getAttribute('data-toggle');
        if (!k) return;
        var on = b.getAttribute('aria-checked') !== 'true';
        if (k === 'notify') {
          rcSaveSettings({ notify: on }, 'notify');
        } else if (k === 'showTitle') {
          rcState.showTitle = on;
          localStorage.setItem('xl_rc_title', on ? '1' : '0');
          rcApplyUI();
        } else if (k === 'showLog') {
          rcState.showLog = on;
          localStorage.setItem('xl_rc_log', on ? '1' : '0');
          rcApplyUI();
        }
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        rcMenuOpen(false);
      });
    }
    document.addEventListener('click', function (e) {
      if (!vmenu || vmenu.hidden) return;
      if (e.target === vbtn || (vbtn && vbtn.contains(e.target))) return;
      if (vmenu.contains(e.target)) return;
      rcMenuOpen(false);
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') rcMenuOpen(false);
    });

    /* 设置面板：开关/单选框统一走 change 委托 */
    var pane = rcQ('rc-pane-settings');
    if (pane) {
      pane.addEventListener('change', function (e) {
        var inp = e.target;
        var key = inp && inp.getAttribute ? inp.getAttribute('data-rc-set') : '';
        if (!key) return;
        var body = {};
        if (inp.type === 'radio') {
          if (!inp.checked) return;
          body[key] = inp.value;
        } else if (inp.type === 'checkbox') {
          body[key] = inp.checked;
        } else {
          body[key] = inp.value;
        }
        rcSaveSettings(body, key);
      });
    }
    if (el.rcDir) {
      el.rcDir.addEventListener('change', function () {
        rcSaveSettings({ dir: el.rcDir.value.trim() }, 'dir');
      });
    }
    var qnids = rcQ('rc-qnids');
    if (qnids) {
      qnids.addEventListener('change', function () {
        rcSaveSettings({ qnIds: qnids.value.trim() }, 'qnIds');
      });
    }
    var segSize = rcQ('rc-seg-size');
    if (segSize) {
      segSize.addEventListener('change', function () {
        rcSaveSettings({ segmentSize: parseInt(segSize.value, 10) || 1024 }, 'segmentSize');
      });
    }
    var segMin = rcQ('rc-seg-min');
    if (segMin) {
      segMin.addEventListener('change', function () {
        rcSaveSettings({ segmentMinutes: parseInt(segMin.value, 10) || 60 }, 'segmentMinutes');
      });
    }
    var fname = rcQ('rc-fname');
    if (fname) {
      fname.addEventListener('input', function () {
        // 用户开始改模板 → 自动取消「默认」，否则改了也不生效（会让人以为坏了）
        var cb = document.querySelector('[data-rc-set="filenameDefault"]');
        if (cb && cb.checked) cb.checked = false;
        rcFnamePreview();
      });
      fname.addEventListener('change', function () {
        var cb = document.querySelector('[data-rc-set="filenameDefault"]');
        var body = { filename: fname.value.trim() };
        if (cb) body.filenameDefault = !!cb.checked;
        rcSaveSettings(body, 'filename');
      });
    }
    var fbtn = rcQ('rc-fname-test');
    if (fbtn) fbtn.addEventListener('click', function () { rcFnamePreview(true); });
    var skip = rcQ('rc-skip');
    if (skip) {
      skip.addEventListener('change', function () {
        rcSaveSettings({ skipTitle: skip.value }, 'skipTitle');
      });
    }
    ['rc-wh2', 'rc-wh1'].forEach(function (id) {
      var e2 = rcQ(id);
      if (!e2) return;
      e2.addEventListener('change', function () {
        var body = {};
        body[id === 'rc-wh2' ? 'webhookV2' : 'webhookV1'] = e2.value.trim();
        rcSaveSettings(body, id);
      });
    });

    /* 设置页里的「后台应用图标」与录播姬设置里的开关共用同一个设置项 */
    Array.prototype.forEach.call(document.querySelectorAll('[data-tray-set]'), function (cb) {
      cb.addEventListener('change', function () {
        rcSaveSettings({ tray: cb.checked }, 'tray');
      });
    });

    if (el.rcRefresh) el.rcRefresh.addEventListener('click', rcLoad);
    if (el.rcOpenDir) el.rcOpenDir.addEventListener('click', function () {
      rcPost('/api/recorder/open', {});
    });
    if (el.rcAllStart) el.rcAllStart.addEventListener('click', function () {
      var rooms = (rcState.data && rcState.data.rooms) || [];
      rooms.forEach(function (r) { if (!r.enabled) rcPost('/api/recorder/start', { room: r.room }); });
    });
    if (el.rcAllStop) el.rcAllStop.addEventListener('click', function () {
      var rooms = (rcState.data && rcState.data.rooms) || [];
      rooms.forEach(function (r) { if (r.enabled) rcPost('/api/recorder/stop', { room: r.room }); });
    });
    if (el.rcFiles) {
      el.rcFiles.addEventListener('click', function (e) {
        var rpBtn = e.target.closest ? e.target.closest('[data-replay]') : null;
        if (rpBtn) { rpOpen(rpBtn.getAttribute('data-replay')); return; }
        var b = e.target.closest ? e.target.closest('[data-reveal]') : null;
        if (!b) return;
        rcPost('/api/recorder/reveal', { path: b.getAttribute('data-reveal') });
      });
    }
    if (el.rcPick) el.rcPick.addEventListener('click', function () {
      /* 走网页内的目录选择器（见 fsOpen 的注释：原生对话框在工作线程里弹不出来）。
         选完才写回输入框并保存，取消则什么都不变。 */
      fsOpen((el.rcDir && el.rcDir.value) || '', function (p) {
        if (el.rcDir) el.rcDir.value = p;
        rcSaveSettings({ dir: p }, 'dir');
      });
    });
  }

  /* ---------------------------------------------------------- 片段保存
     在分段面板里多选，逐段剪成 mp4 存到本机。选中态按 cid@start 记，
     重画/切段都不会掉；真正保存的条目以本轮渲染出来的 clipMeta 为准。 */
  function clipNote(txt) {
    var n = document.getElementById('clip-note');
    if (n) n.textContent = txt || '';
  }

  function clipSelectedCount() {
    var n = 0;
    for (var k in state.clipSel) {
      if (state.clipSel[k] && state.clipMeta[k]) n++;
    }
    return n;
  }

  /* 选中的分段按时间排序 —— 命名列表、保存顺序、封面卡片都用同一份。 */
  function clipSelectedItems() {
    var items = [];
    Object.keys(state.clipSel).forEach(function (k) {
      var m = state.clipMeta[k];
      if (!m || !state.clipSel[k]) return;
      items.push({ key: k, bvid: m.bvid, cid: m.cid, start: m.start, end: m.end,
                   title: m.title, n: m.n });
    });
    items.sort(function (a, b) {
      return (a.start - b.start) || (String(a.cid) < String(b.cid) ? -1 : 1);
    });
    return items;
  }

  function clipFmt(sec) {
    sec = Math.max(0, Math.floor(+sec || 0));
    function p2(v) { return (v < 10 ? '0' : '') + v; }
    return p2(Math.floor(sec / 3600)) + '-' + p2(Math.floor(sec % 3600 / 60))
      + '-' + p2(sec % 60);
  }

  /* 与后端 _clip_name 同形（不含扩展名），只用来做输入框占位提示 */
  function clipAutoName(m) {
    var t = String(m.title || '片段').replace(/[\\/:*?"<>|\s]+/g, '_')
      .replace(/^[._ ]+|[._ ]+$/g, '').slice(0, 48);
    if (!t) t = '片段';
    var n = (+m.n || 1);
    return t + '_第' + (n < 10 ? '0' + n : n) + '段_'
      + clipFmt(m.start) + '~' + clipFmt(m.end);
  }

  /* 逐段命名：选中项变了才重建结构，否则只回填值（不打断正在输入的人）。 */
  function renderClipNames() {
    var box = document.getElementById('clip-names');
    if (!box) return;
    var items = clipSelectedItems();
    if (!state.clipMode || !items.length) {
      box.hidden = true;
      box.innerHTML = '';
      box.removeAttribute('data-sig');
      return;
    }
    box.hidden = false;
    var sig = items.map(function (x) { return x.key; }).join(',');
    if (box.getAttribute('data-sig') !== sig) {
      box.setAttribute('data-sig', sig);
      box.innerHTML = '<div class="cn-head">逐段命名'
        + '<em>留空自动命名；名称同时用于 MP4 与横竖屏封面</em></div>'
        + items.map(function (it) {
          return '<div class="cn-row"><span class="cn-no">第 ' + it.n + ' 段</span>'
            + '<span class="cn-time">' + fmtClock(it.start) + '–' + fmtClock(it.end) + '</span>'
            + '<input class="cn-inp" type="text" maxlength="80" spellcheck="false"'
            + ' data-key="' + esc(it.key) + '" placeholder="自动：' + esc(clipAutoName(it))
            + '" aria-label="第 ' + it.n + ' 段的名称"></div>';
        }).join('');
    }
    Array.prototype.forEach.call(box.querySelectorAll('.cn-inp'), function (inp) {
      var k = inp.getAttribute('data-key');
      var v = state.clipNames[k] || '';
      if (document.activeElement !== inp && inp.value !== v) inp.value = v;
    });
  }

  /* 保存结果里的封面候选：每段一张卡，可切「横屏 16:9 / 竖屏 3:4」预览。
     ⚠️ 保存切片时后端**不写任何封面文件**（只记候选时间点），必须由用户点一张
        再按「确认使用这一版」才落盘；这里不做任何自动预选。 */
  function renderClipCovers() {
    var box = document.getElementById('clip-covers');
    if (!box) return;
    var rows = state.clipCovers || [];
    if (!rows.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = '<div class="cc-title">封面候选<em>保存时只记录候选时间点；'
      + '点一张缩略图选中，再点「确认使用这一版」，才会生成并保存横屏 16:9 / 竖屏 3:4 两张 PNG。</em></div>'
      + rows.map(function (x) {
        var c = x.covers || {};
        var cands = c.candidates || [];
        var chosen = c.chosen || null;
        var base = x.name || '';
        var orient = state.clipCoverOrient[base] || '16x9';
        var pick = +state.clipCoverPick[base] || 0;
        var mp4 = x.path || '';
        var dirty = pick > 0 && (!chosen || pick !== chosen.index);
        var head = dirty ? ('已选第 ' + pick + ' 版 · 待确认')
          : (chosen ? ('已确认第 ' + chosen.index + ' 版') : '未选择');
        var foot;
        if (dirty) {
          foot = '<div class="cc-foot"><span>已选第 ' + pick + ' 版</span>'
            + '<button type="button" class="btn small primary" data-cc-confirm="' + pick
            + '" data-base="' + esc(base) + '">确认使用这一版</button>'
            + '<button type="button" class="btn small ghost" data-cc-cancel="1" data-base="'
            + esc(base) + '">取消选择</button></div>';
        } else if (chosen) {
          foot = '<div class="cc-foot muted">已保存：'
            + esc(base.replace(/\.[^.]+$/, ''))
            + '_cover_16x9.png / _cover_3x4.png</div>';
        } else {
          foot = '<div class="cc-foot muted">点一张缩略图选定封面（不会自动选）</div>';
        }
        return '<div class="cc-card" data-base="' + esc(base) + '" data-path="' + esc(mp4) + '">'
          + '<div class="cc-head"><b title="' + esc(base) + '">' + esc(base) + '</b>'
          + '<span>' + cands.length + ' 版候选 · ' + head + '</span>'
          + '<div class="cc-tabs"><button type="button" data-cc-orient="16x9"'
          + (orient === '16x9' ? ' class="on"' : '') + '>横屏 16:9</button>'
          + '<button type="button" data-cc-orient="3x4"'
          + (orient === '3x4' ? ' class="on"' : '') + '>竖屏 3:4</button></div></div>'
          + '<div class="cc-row' + (orient === '3x4' ? ' portrait' : '') + '">'
          + cands.map(function (cand) {
            var src = '/api/clip/cover/preview?path=' + encodeURIComponent(mp4)
              + '&index=' + cand.index + '&orient=' + orient;
            var isChosen = !!(chosen && chosen.index === cand.index);
            var isPick = pick === cand.index && !(chosen && chosen.index === cand.index);
            var cls = 'cc-item' + (isChosen ? ' is-chosen' : '') + (isPick ? ' is-picked' : '');
            var badge = isChosen ? '<span class="cc-badge">已确认</span>'
              : (isPick ? '<span class="cc-badge pick">已选</span>' : '');
            return '<button type="button" class="' + cls + '" data-cc-pick="' + cand.index
              + '" data-base="' + esc(base) + '" title="第 ' + cand.index + ' 版 · '
              + cand.at + ' 秒">'
              + '<img loading="lazy" alt="第 ' + cand.index + ' 版封面" src="' + src + '">'
              + '<span class="cc-no">' + cand.index + '</span>' + badge + '</button>';
          }).join('') + '</div>' + foot + '</div>';
      }).join('');
  }

  function confirmClipCover(base, mp4, index, btn) {
    if (btn) btn.disabled = true;
    fetch('/api/clip/cover/choose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: mp4, index: index })
    }).then(function (r) {
      return r.json().then(function (d) { return { ok: r.ok, d: d }; });
    }).then(function (x) {
      if (!x.ok) {
        pvToast('保存封面失败：' + ((x.d && x.d.error) || '未知原因'));
        if (btn) btn.disabled = false;
        return;
      }
      (state.clipCovers || []).forEach(function (row) {
        if (row.name === base && row.covers) row.covers.chosen = x.d.chosen;
      });
      delete state.clipCoverPick[base];
      renderClipCovers();
      pvToast('封面已保存');
    }).catch(function (e) {
      if (btn) btn.disabled = false;
      pvToast('保存封面失败：' + e);
    });
  }

  function updateClipBar() {
    var panel = document.getElementById('chapters-panel');
    if (panel) panel.classList.toggle('clip-mode', state.clipMode);
    var mode = document.getElementById('clip-mode');
    if (mode) {
      mode.textContent = state.clipMode ? '退出多选' : '选择片段';
      mode.setAttribute('aria-pressed', state.clipMode ? 'true' : 'false');
    }
    var cnt = document.getElementById('clip-count');
    if (cnt) cnt.textContent = '已选 ' + clipSelectedCount() + ' 段';
    var save = document.getElementById('clip-save');
    if (save) save.disabled = state.clipBusy || clipSelectedCount() === 0;
    Array.prototype.forEach.call(document.querySelectorAll('#chap-list .chap'), function (b) {
      var k = b.getAttribute('data-key');
      var on = !!(state.clipSel[k] && state.clipMeta[k]);
      b.classList.toggle('picked', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    renderClipNames();
  }

  function setClipMode(on) {
    state.clipMode = !!on;
    if (state.clipMode && el.chaptersPanel.hidden) toggleChapters(true);
    updateClipBar();
    if (state.clipMode) clipEnsureDir();
  }

  function toggleClipPick(btn) {
    var k = btn.getAttribute('data-key');
    if (!k) return;
    if (state.clipSel[k]) delete state.clipSel[k];
    else state.clipSel[k] = 1;
    updateClipBar();
  }

  function clipEnsureDir() {
    var inp = document.getElementById('clip-dir');
    if (!inp) return;
    if (!inp.value) inp.value = store.get('xl_clip_dir', '') || '';
    if (inp.value) return;
    fetch('/api/clip/status').then(function (r) { return r.json(); }).then(function (d) {
      if (!inp.value && d && d.defaultDir) inp.value = d.defaultDir;
    }).catch(function () { /* 离线时留空，保存时会用默认目录 */ });
  }

  function pickClipDir() {
    var inp = document.getElementById('clip-dir');
    if (!inp) return;
    clipNote('');
    fsOpen(inp.value || '', function (p) {
      inp.value = p;
      store.set('xl_clip_dir', p);
      clipNote('');
    });
  }

  function saveClips() {
    if (state.clipBusy) return;
    var items = clipSelectedItems();
    if (!items.length) return;
    items.forEach(function (it) {
      var custom = (state.clipNames[it.key] || '').trim();
      it.name = custom;                       // 留空 → 后端自动命名
    });
    var inp = document.getElementById('clip-dir');
    var dir = inp ? inp.value.trim() : '';
    state.clipBusy = true;
    state.clipCovers = [];
    state.clipCoverPick = {};
    renderClipCovers();
    updateClipBar();
    clipNote('正在准备保存 ' + items.length + ' 段…');
    postJSON('/api/clip/start', { items: items, dir: dir }).then(function (d) {
      if (!d || d.error) {
        state.clipBusy = false;
        updateClipBar();
        clipNote((d && d.error) || '保存失败');
        return;
      }
      if (d.dir && inp) {
        inp.value = d.dir;
        store.set('xl_clip_dir', d.dir);
      }
      clipPoll();
    }).catch(function () {
      state.clipBusy = false;
      updateClipBar();
      clipNote('提交失败，请检查本机服务是否在运行');
    });
  }

  function clipPoll() {
    fetch('/api/clip/status').then(function (r) { return r.json(); }).then(function (d) {
      if (d.running) {
        clipNote('保存中 ' + d.idx + '/' + d.total + '：' + (d.current || '…'));
        setTimeout(clipPoll, 800);
        return;
      }
      state.clipBusy = false;
      updateClipBar();
      var ok = (d.done || []).filter(function (x) { return x.ok; });
      var bad = (d.done || []).filter(function (x) { return !x.ok; });
      var msg = '已保存 ' + ok.length + ' 段到 ' + (d.dir || '');
      if (bad.length) msg += '；失败 ' + bad.length + ' 段：' + (bad[0].error || '');
      var noCover = ok.filter(function (x) {
        return !(x.covers && x.covers.candidates && x.covers.candidates.length);
      });
      if (noCover.length) msg += '；' + noCover.length + ' 段封面生成失败：'
        + ((noCover[0].covers && noCover[0].covers.error) || '未知原因');
      clipNote(msg);
      state.clipCovers = ok.filter(function (x) {
        return x.covers && x.covers.candidates && x.covers.candidates.length;
      });
      renderClipCovers();
    }).catch(function () {
      state.clipBusy = false;
      updateClipBar();
      clipNote('查询保存进度失败');
    });
  }

  function syncSound() {
    el.btnMutedef.textContent = '默认静音：' + (state.mutedDefault ? '开' : '关');

    // 「进入直播」在两个位置（Hero 与信息卡）都有，统一同步；剧场模式下信息卡是唯一入口
    document.querySelectorAll('[data-action="unmute"]').forEach(function (b) {
      b.textContent = state.muted ? '进入直播' : '声音已开启';
      b.disabled = !state.muted;
      b.classList.toggle('done', !state.muted);
    });
  }

  function renderChips() {
    var present = {};
    state.all.forEach(function (p) { present[p.category] = 1; });
    var cats = CAT_ORDER.filter(function (c) { return present[c]; });

    el.chips.innerHTML = ['全部'].concat(cats).map(function (c) {
      var on = c === '全部' ? !Object.keys(state.cats).length : !!state.cats[c];
      return '<button class="chip' + (on ? ' active' : '') + '" data-cat="' + c + '">' + c + '</button>';
    }).join('');
  }

  // 保证某节目在当前排期池内：不在就把它的分类加回筛选并重建时间轴
  function ensureInCycle(bvid) {
    for (var i = 0; i < state.all.length; i++) {
      var p = state.all[i];
      if (p.bvid !== bvid) continue;
      if (Object.keys(state.cats).length && !state.cats[p.category]) {
        state.cats[p.category] = 1;
        renderChips();
        renderList();
        // soft：紧接着 playProgram 就会设 drift 并加载目标，这里要是把位置
        // 重置了，用户看到的就是「先跳一下、再跳到点的那期」
        rebuildCycle(true);
      }
      return true;
    }
    return false;
  }

  function findSegIndex(bvid) {
    var segs = (state.cycle && state.cycle.segments) || [];
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].bvid === bvid) return i;
    }
    return -1;
  }

  /* 清单还没到位时用户就点了播放（首屏刚打开最常见）：以前是静默 return ——
     用户看到的就是「点了没反应」。这里记下来，等清单填好自动接着播。 */
  var pendingPlay = null;

  function runPendingPlay() {
    if (!pendingPlay) return;
    var p = pendingPlay;
    pendingPlay = null;
    if (Date.now() - p.at > 15000) return;    // 太久了，别拿旧点击去打断用户当下的操作
    playProgram(p.bvid);
  }

  function playProgram(bvid) {
    ensureInCycle(bvid);
    state.hold = '';          // 用户手点了一期：段末停播的标记作废
    state.heldSeg = -1;
    /* 清单刷新过、而循环还是旧的（新一期只在 state.all 里）时，这里会找不到它 ——
       原来就静默 return，用户点了没反应。先 soft 重建再找一次。
       注意**不要**顺手重定位 segIndex：那会让 tick 先按「当前位置在新段表里
       对应的段」加载一次，用户看到的就是「先跳到别的期、再跳到点的那期」。
       soft 重建不动 drift，紧接着下面就设 drift、直接定位到目标。 */
    if (findSegIndex(bvid) < 0) {
      rebuildCycle(true);
      state.cycleStale = false;   // 已经套用了新清单，别再让 tick 重建一次
    }
    if (findSegIndex(bvid) < 0) {
      pendingPlay = { bvid: bvid, at: Date.now() };   // 等清单到位再播，别静默失败
      el.npMeta.textContent = '清单还在载入，稍后自动开始播放…';
      return;
    }
    pendingPlay = null;
    var segs = state.cycle.segments;
    for (var i = 0; i < segs.length; i++) {
      if (segs[i].bvid === bvid) {
        var total = state.cycle.total;
        state.drift = segs[i].start - (now() - CFG.epoch) % total;
        state.drift = ((state.drift % total) + total) % total;
        /* 必须把这两个锚点清掉：cyclePos() 优先用它们（播放器就绪时用 mediaBase、
           没就绪时用 wantPos），不清的话刚设好的 drift 根本不会被读到 ——
           位置还停在上一期，tick 紧接着就按旧位置换段，
           表现就是「点了 A，画面先跳一下、最后停在 B」。 */
        state.mediaBase = null;
        state.wantPos = null;
        applyPlayer(true);
        if (state.view === 'schedule') renderSchedule();
        return;
      }
    }
  }

  function bind() {
    /* 快捷键的全局监听原来挂在 bindSettings() 里，而它要等用户第一次打开「设置」才跑 ——
       于是默认快捷键在设置页被访问之前根本不起作用。这里先绑一次（有 keysBound 守卫，
       之后 renderSettings 再调也不会重复绑）。 */
    bindSettings();
    /* 进度落盘：切板块走的是整页重载（location.reload），pagehide 一定会来；
       切到后台也顺手存一次，免得进程被杀时丢掉这一段。 */
    window.addEventListener('pagehide', saveProgress);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') saveProgress();
    });

    // 主播状态：悬浮按钮展开/收起；点面板外或按 Esc 收起
    el.statusFab.addEventListener('click', statusToggle);
    el.btnStatusClose.addEventListener('click', statusClose);
    el.btnStatusRefresh.addEventListener('click', function () { loadStatus(true); });

    // 主界面「更新数据」：手动跑一次分段（补齐所有缺分段的分P）
    el.segBtn.addEventListener('click', segRefresh);

    document.addEventListener('click', function (e) {
      if (!statusState.open) return;
      if (el.statusDock.contains(e.target)) return;
      statusClose();
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && statusState.open) statusClose();
    });

    el.chips.addEventListener('click', function (e) {
      var b = e.target.closest('.chip');
      if (!b) return;
      var c = b.getAttribute('data-cat');
      if (c === '全部') state.cats = {};
      else if (state.cats[c]) delete state.cats[c];
      else state.cats[c] = 1;

      /* 标签只改「接下来播什么」：正在播的这一支若被新标签排除在外，先把它钉进
         池子 —— 否则重建出来的段表里没有它，画面必然被换掉，正好和用户的诉求相反。 */
      var cur = (state.cycle && state.cycle.segments && state.segIndex >= 0)
        ? state.cycle.segments[state.segIndex] : null;
      state.pinBvid = (cur && Object.keys(state.cats).length
        && !state.cats[cur.program.category]) ? cur.bvid : null;

      renderChips();
      renderList();
      rebuildKeepingCurrent();
      refreshCycleViews();
    });

    // error 不冒泡，用捕获阶段统一处理；取不到图就隐藏，避免整排裂图
    el.rows.addEventListener('error', function (e) {
      if (!e.target || e.target.tagName !== 'IMG') return;
      e.target.style.display = 'none';
      if (String(e.target.src || '').indexOf('/api/img') >= 0) netFail();
    }, true);

    el.rows.addEventListener('click', function (e) {
      var b = e.target.closest('[data-play]');
      if (b) playProgram(b.getAttribute('data-play'));
    });

    el.schRows.addEventListener('click', function (e) {
      var b = e.target.closest('[data-play]');
      if (b) playProgram(b.getAttribute('data-play'));
    });

    /* 时间范围现在是 radio（滑动指示器），所以监听 change 而不是 click；
       选中样式由 `:checked` 在 CSS 里完成，不用再切 .active 类。 */
    document.querySelectorAll('[data-horizon]').forEach(function (b) {
      b.addEventListener('change', function () {
        state.horizon = parseInt(b.getAttribute('data-horizon'), 10) || 0;
        renderSchedule();
      });
    });

    el.q.addEventListener('input', function () {
      state.q = el.q.value.trim();
      state.page = 1;
      renderList();
    });

    var sortSel = document.getElementById('sort-mode');
    if (sortSel) {
      sortSel.value = state.sort;
      sortSel.addEventListener('change', function () {
        state.sort = sortSel.value;
        state.page = 1;
        renderList();
      });
    }

    Array.prototype.forEach.call(document.querySelectorAll('[data-order]'), function (b) {
      b.addEventListener('click', function () { setPlayOrder(b.getAttribute('data-order')); });
    });

    el.prev.addEventListener('click', function () {
      if (state.page > 1) { state.page--; renderList(); }
    });
    el.next.addEventListener('click', function () {
      state.page++; renderList();
    });

    document.querySelectorAll('[data-action]').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.getAttribute('data-action') === 'unmute') {
          state.muted = false;
          el.player.muted = false;      // 原生播放器直接改属性，不打断播放
          syncSound();
        } else {
          state.drift = 0;              // 回到直播：重新按挂钟对齐
          state.mediaBase = null;
          /* 这是「明确回到直播」，旧进度就作废 —— 否则切走再回来 / 下次打开
             又会被接回那个点，用户会以为「回到直播」没生效。 */
          state.replayMemo = null;
          if (progressSid || ST) store.set(KEY_POS + (progressSid || ST), null);
          applyPlayer(true);
        }
      });
    });

    el.btnMutedef.addEventListener('click', function () {
      state.mutedDefault = !state.mutedDefault;
      store.set(KEY_MUTED, state.mutedDefault);
      state.muted = state.mutedDefault;
      el.player.muted = state.muted;
      syncSound();
    });

    // 清晰度下拉：直播间里它是**直播画质**（原画/蓝光/超清），换挡要重开直播流；
    // 其它页面是回放分辨率，重新取该清晰度的流并从当前位置继续，都不离开本页
    el.quality.addEventListener('change', function () {
      // 值变了先把两块 UI 同步：控制条按钮上的文字、面板里的选中项
      syncQnLabel();
      renderQnList();
      var qn = parseInt(el.quality.value, 10);
      if (state.view === 'broadcast') {
        if (qn) startLive(qn);
        return;
      }
      var seg = state.cycle.segments[state.segIndex];
      if (!seg) return;
      var anchor = cyclePos();               // 当前频道位置（视频未就绪时用期望位置）
      var keep = seg.t0 + Math.max(0, anchor - seg.start);
      state.qn = qn || 80;
      if (!state.qnDegraded) store.set('xl_qn', state.qn);
      loadMedia(seg, keep, anchor);
    });

    el.btnTheater.addEventListener('click', function () { toggleTheater(); });
    /* 侧栏的收起与展开是同一件事的两个入口：
       收起按钮在侧栏标题行里（收掉后就跟着消失），展开把手贴在播放器边缘
       （只在 body.side-*-off 时出现）。两者都只切 body 上的类，互不依赖。 */
    [['btnSideL', 'side-l-off'], ['btnSideR', 'side-r-off'],
     ['handleSideL', 'side-l-off'], ['handleSideR', 'side-r-off']].forEach(function (it) {
      var b = el[it[0]];
      if (!b) return;
      b.addEventListener('click', function () {
        document.body.classList.toggle(it[1]);
        syncSideBtns();
      });
    });
    syncSideBtns();

    // 播放地址有时效，过期或网络抖动时重新取一次，不要让画面卡死
    el.player.addEventListener('error', function () {
      if (state.offline) return;
      var seg = currentSeg();
      if (!seg) return;
      var k = seg.bvid + '#' + seg.page;
      if (state.retried[k]) {
        el.npMeta.textContent = '播放失败（已重试过一次）。点「回到直播」或换一集试试。';
        return;
      }
      state.retried[k] = 1;
      el.npMeta.textContent = '播放中断，正在重新取流…';
      setTimeout(function () {
        state.mediaBase = null;
        state.playingKey = null;
        applyPlayer(true);
      }, 1200);
    });

    el.lang.value = store.get('xl_lang', 'zh-Hans');
    el.lang.addEventListener('change', function () { setLang(el.lang.value); });

    /* ------------------------ 画质面板 / 设置面板（复刻 B 站） ------------------------ */

    syncQnLabel();
    buildSetSubs();
    applyMirror();
    applyFit();
    syncSetRows();      // 刷新后开关要立刻反映 state（不能等面板打开才同步）

    if (el.btnQn) {
      el.btnQn.addEventListener('click', function (e) {
        e.stopPropagation();
        toggleQuality();
      });
    }
    if (el.qualityPanel) {
      el.qualityPanel.addEventListener('click', function (e) {
        var li = e.target.closest('.qn-item[data-qn]');
        if (!li) return;
        var qn = parseInt(li.getAttribute('data-qn'), 10);
        if (!qn) return;
        closePops();
        if (String(qn) === el.quality.value) return;   // 已在这一档：只收面板，不重取流
        el.quality.value = String(qn);
        el.quality.dispatchEvent(new Event('change'));
      });
      // 菜单语义：↑↓ 移焦点、Enter/空格 选中，Esc 由全局 keydown 收
      el.qualityPanel.addEventListener('keydown', function (e) {
        var items = [].slice.call(el.qualityPanel.querySelectorAll('.qn-item[data-qn]'));
        if (!items.length) return;
        var i = items.indexOf(document.activeElement);
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          var n = i + (e.key === 'ArrowDown' ? 1 : -1);
          if (n < 0) n = items.length - 1;
          if (n >= items.length) n = 0;
          items[n].focus();
        } else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) {
          e.preventDefault();
          items[i].click();
        }
      });
    }

    if (el.btnSettings) {
      el.btnSettings.addEventListener('click', function (e) {
        e.stopPropagation();
        openPop('set', el.setPanel.hidden);
      });
    }
    if (el.setPanel) {
      el.setPanel.addEventListener('click', function (e) {
        var sb = e.target.closest('.set-sublist button');
        if (sb) {
          if (sb.hasAttribute('data-rate')) {
            var r = parseFloat(sb.getAttribute('data-rate')) || 1;
            if (el.player) el.player.playbackRate = r;
            if (el.ctrlRate) el.ctrlRate.textContent = rateText(r);
          } else if (sb.hasAttribute('data-fit')) {
            state.fit = sb.getAttribute('data-fit');
            store.set('xl_fit', state.fit);
            applyFit();
          }
          collapseSubs('');            // 选完就收起二级
          fitPop(el.setPanel, el.btnSettings);
          syncSetRows();
          return;
        }
        var row = e.target.closest('.set-row');
        if (!row) return;
        if (row.id === 'set-more') {   // 「更多播放设置 ›」→ 本项目的设置板块
          closePops();
          setView('settings');
          return;
        }
        var act = row.getAttribute('data-act');
        if (act === 'mirror') {
          state.mirror = !state.mirror;
          store.set('xl_mirror', state.mirror);
          applyMirror();
          syncSetRows();
        } else if (act === 'loop') {
          setLoop(state.loop === 'one' ? 'off' : 'one');
          syncSetRows();
        } else if (act === 'autonext') {
          setAutoNext(!state.autoNext);
          syncSetRows();
        } else if (act === 'songcut') {
          toggleSongcut();
        } else if (act === 'rate' || act === 'fit') {
          var list = act === 'rate' ? el.setRateList : el.setFitList;
          collapseSubs(list.hidden ? act : '');
          fitPop(el.setPanel, el.btnSettings);   // 展开后变高，重算可用高度
          syncSetRows();
        }
      });
      el.setPanel.addEventListener('input', function (e) {
        if (e.target.id !== 'set-vol' || !el.player) return;
        var v = parseFloat(e.target.value);
        el.player.volume = v;
        el.player.muted = v === 0;
      });
    }

    // 点面板外收起（与音量弹层同一口径：用 pointerdown，点在 wrap 内不算）
    document.addEventListener('pointerdown', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#qn-wrap') || t.closest('#set-wrap')) return;
      if ((el.qualityPanel && !el.qualityPanel.hidden)
          || (el.setPanel && !el.setPanel.hidden)) closePops();
    });

    /* 顶栏的「画质」按钮已删（v1.9.12）：控制条上的 #btn-qn 就是入口。 */

    /* ------------------------ 原生播放控件 ------------------------ */

    el.btnPlay = el.ctrlPlay;
    el.btnFs = el.ctrlFs;
    el.btnPlay.addEventListener('click', function () {
      if (!el.player || !el.player.src) return;
      if (el.player.paused) el.player.play().catch(function () {});
      else el.player.pause();
    });
    el.ctrlVol.addEventListener('input', function () {
      /* 不再要求已经有 src：直播间未开播 / 换流的那几秒里拖音量也该生效并记住，
         以前这里直接 return，用户会以为「调了没用」。 */
      if (!el.player) return;
      el.player.volume = parseFloat(this.value);
      el.player.muted = el.player.volume === 0;
    });

    /* 音量弹层：B 站是悬停向上弹竖向滑杆；触屏没有 hover，所以点图标也能开合。
       图标不是静音键（静音键已按需求删掉），只控制弹层显隐。

       ⚠️ 关闭必须**延时**，不能 mouseleave 立刻关：
       CSS 那边已经把图标与弹层的空隙做成无缝命中区，但鼠标移动是离散的，
       中间还可能经过别的元素（进度条就压在这条缝上）。手稍微一抖、或者从图标
       斜着划向滑杆时，mouseleave 会先于 mouseenter(弹层) 触发 —— 立刻关就等于
       「弹层一闪就没，根本拖不到」。这里留 320ms 宽限，只要之后落回这一组内部就撤销。
       relatedTarget 判断留着：真正移出整组（去点别的按钮）时不需要白等。 */
    var volTimer = 0;
    function setVolPop(on) {
      if (!el.volPop) return;
      if (on) { clearTimeout(volTimer); volTimer = 0; }
      el.volPop.hidden = !on;
      if (el.ctrlVolBtn) el.ctrlVolBtn.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
    if (el.volWrap && el.volPop) {
      el.volWrap.addEventListener('mouseenter', function () { setVolPop(true); });
      el.volWrap.addEventListener('mouseleave', function (e) {
        if (e.relatedTarget && el.volWrap.contains(e.relatedTarget)) return;
        clearTimeout(volTimer);
        volTimer = setTimeout(function () { setVolPop(false); }, 320);
      });
      // 从那条无缝桥里重新进入时，mouseenter 不会冒泡到 volwrap，单独补一次
      el.volPop.addEventListener('mouseenter', function () { setVolPop(true); });
      el.ctrlVolBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        setVolPop(el.volPop.hidden);
      });
      document.addEventListener('pointerdown', function (e) {
        if (!el.volPop.hidden && !el.volWrap.contains(e.target)) setVolPop(false);
      });
    }

    /* 倍速：只对点播/歌单有时间轴可调；直播流没有倍速，按钮在对应视图里由 CSS 隐藏 */
    var RATES = SET_RATES;        // 与控制条上的倍速菜单同源（改一处就够）
    if (el.rateMenu && el.ctrlRate) {
      el.rateMenu.innerHTML = RATES.map(function (r) {
        return '<button type="button" data-rate="' + r + '">' + rateText(r) + '</button>';
      }).join('');
      el.ctrlRate.addEventListener('click', function (e) {
        e.stopPropagation();
        el.rateMenu.hidden = !el.rateMenu.hidden;
      });
      el.rateMenu.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-rate]');
        if (!b) return;
        var r = parseFloat(b.getAttribute('data-rate')) || 1;
        if (el.player) el.player.playbackRate = r;
        el.ctrlRate.textContent = rateText(r);
        Array.prototype.forEach.call(el.rateMenu.children, function (x) {
          x.classList.toggle('on', Math.abs((parseFloat(x.getAttribute('data-rate')) || 1) - r) < 1e-3);
        });
        el.rateMenu.hidden = true;
      });
      document.addEventListener('pointerdown', function (e) {
        if (el.rateMenu.hidden) return;
        if (el.rateMenu.contains(e.target) || el.ctrlRate.contains(e.target)) return;
        el.rateMenu.hidden = true;
      });
      var cur = el.player ? el.player.playbackRate : 1;
      el.ctrlRate.textContent = rateText(cur);
    }

    /* 画中画：浏览器不支持就整颗按钮不出现（.pv-ic[hidden] 已经确保 [hidden] 真的隐藏） */
    if (el.ctrlPip) {
      if (!document.pictureInPictureEnabled || !el.player.requestPictureInPicture) {
        el.ctrlPip.hidden = true;
      } else {
        el.ctrlPip.hidden = false;
        el.ctrlPip.addEventListener('click', function () {
          if (document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(function () { /* 忽略 */ });
          } else {
            el.player.requestPictureInPicture().catch(function () { /* 需要手势/不支持 */ });
          }
        });
      }
    }
    el.btnFs.addEventListener('click', function () {
      if (!el.player || !el.player.requestFullscreen) return;
      try { el.player.requestFullscreen(); } catch (e) { /* 忽略 */ }
    });
    /* ---------------------------------------------------------------- 进度条
       按下即定位、拖动只改「预览」、**松手才提交一次 seek**。
       旧实现是在 mousemove 里直接写 currentTime：每移动一像素就 seek 一次，
       长片上是连续卡顿；而且 timeupdate 同时在改宽度，条和鼠标会打架。
       边界：比例钳在 [0,1]，且 duration 未知（空闲 / 还在取流）时整条不响应。 */
    var drag = null;            // {id, r, wasPlaying}
    var seekLock = 0;           // 松手到视频真正跳过去之间，别让 timeupdate 把条拉回原处
    var rafId = 0;

    function canSeek() {
      return !!(el.player && el.player.src
        && isFinite(el.player.duration) && el.player.duration > 0);
    }
    function ratioAt(clientX) {
      var box = el.ctrlProgress.getBoundingClientRect();
      if (!box.width) return 0;
      return Math.min(1, Math.max(0, (clientX - box.left) / box.width));
    }
    /* 只写填充宽、圆点位置、时间与气泡。指针事件 120~240Hz，用 rAF 合并成每帧一次。 */
    function paintAt(r) {
      var pct = (r * 100).toFixed(2);
      el.ctrlFilled.style.width = pct + '%';
      el.ctrlDot.style.left = pct + '%';
      var t = fmtClock(r * el.player.duration);
      el.ctrlCur.textContent = t;
      if (el.ctrlTip) {
        el.ctrlTip.textContent = t;
        el.ctrlTip.style.left = pct + '%';
        el.ctrlTip.hidden = false;
      }
    }
    function schedulePaint() {
      if (rafId) return;
      rafId = requestAnimationFrame(function () {
        rafId = 0;
        if (drag) paintAt(drag.r);
      });
    }
    function endDrag(ev) {
      if (!drag || (ev && ev.pointerId !== drag.id)) return;
      var r = drag.r, resume = drag.wasPlaying;
      drag = null;
      el.ctrlProgress.classList.remove('dragging');
      el.ctrlProgress.classList.add('settling');       // 松手反馈：圆点扩散一圈
      setTimeout(function () { el.ctrlProgress.classList.remove('settling'); }, 480);
      if (el.ctrlTip) el.ctrlTip.hidden = true;
      if (ev) {
        try { el.ctrlProgress.releasePointerCapture(ev.pointerId); } catch (e) { /* 已释放 */ }
      }
      if (!canSeek()) return;
      seekLock = Date.now() + 800;
      try { el.player.currentTime = r * el.player.duration; } catch (e) { /* 忽略 */ }
      if (resume) {                                    // 拖之前在放：拖完继续放
        var pr = el.player.play();
        if (pr && typeof pr.catch === 'function') pr.catch(function () { /* 等手势 */ });
      }
    }
    el.ctrlProgress.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (!canSeek()) return;
      e.preventDefault();
      drag = { id: e.pointerId, r: ratioAt(e.clientX), wasPlaying: !el.player.paused };
      try { el.ctrlProgress.setPointerCapture(e.pointerId); } catch (err) { /* 老浏览器 */ }
      el.ctrlProgress.classList.add('dragging');
      paintAt(drag.r);                                 // 按下立刻跟手（不等第一帧 rAF）
    });
    el.ctrlProgress.addEventListener('pointermove', function (e) {
      if (!drag || e.pointerId !== drag.id) return;
      drag.r = ratioAt(e.clientX);
      schedulePaint();
    });
    el.ctrlProgress.addEventListener('pointerup', endDrag);
    el.ctrlProgress.addEventListener('pointercancel', endDrag);
    /* 指针捕获在两种情况下会丢：拖到窗口外松手、浏览器自己取消。
       只在元素上监听会留下「一直处于拖动态、条不再跟播放走」的僵尸状态。 */
    el.ctrlProgress.addEventListener('lostpointercapture', function () { endDrag(); });
    window.addEventListener('pointerup', endDrag);
    window.addEventListener('pointercancel', endDrag);

    /* ---------------------------------------------------------- 缓冲 / 加载提示
       waiting / stalled / seeking 且数据没跟上时才出现；playing / canplay 后淡出。
       250ms 延迟 + 400ms 最短停留：过站式抖动不会让它闪个不停。
       动效全在 CSS 里（只改 transform / opacity），这里只管显隐时机。 */
    var waitOn = 0, waitOff = 0, waitShownAt = 0, waitVisible = false;

    function waitShow() {
      if (waitOff) { clearTimeout(waitOff); waitOff = 0; }
      if (waitOn || waitVisible) return;
      waitOn = setTimeout(function () {
        waitOn = 0;
        waitVisible = true;
        waitShownAt = Date.now();
        el.pvWait.hidden = false;
        requestAnimationFrame(function () { el.pvWait.classList.add('on'); });
      }, 250);
    }
    function waitHide(force) {
      if (waitOn) { clearTimeout(waitOn); waitOn = 0; }
      if (!waitVisible) return;
      if (!force && el.player.readyState < 3) return;   // 数据还没到位，继续显示
      waitVisible = false;
      var hold = Math.max(0, 400 - (Date.now() - waitShownAt));
      waitOff = setTimeout(function () {
        waitOff = 0;
        el.pvWait.classList.remove('on');               // 走 opacity 过渡
        setTimeout(function () {
          if (!el.pvWait.classList.contains('on')) el.pvWait.hidden = true;
        }, 260);
      }, hold);
    }
    el.player.addEventListener('waiting', waitShow);
    el.player.addEventListener('stalled', waitShow);
    el.player.addEventListener('loadstart', waitShow);
    el.player.addEventListener('seeking', function () {
      if (el.player.readyState < 3) waitShow();
      // 用户自己动了位置：段末的停播标记作废，否则回拖到段中间也不会再停
      if (state.hold) { state.hold = ''; syncPlayOptions(); }
      state.heldSeg = -1;
    });
    el.player.addEventListener('playing', function () { waitHide(true); });
    el.player.addEventListener('canplay', function () { waitHide(); });
    el.player.addEventListener('seeked', function () { waitHide(); });
    el.player.addEventListener('error', function () { waitHide(true); });

    el.player.addEventListener('play', function () {
      el.ctrlPlay.classList.add('playing');
      el.playerBox.classList.remove('paused');
      /* 段末停住之后用户按了播放 = 明确要「继续」：解除 hold。
         heldSeg 留着，避免同段在边界上被立刻再停一次（见 boundaryCheck）。
         另有一种必须单独处理的情形：媒体本身比标称时长短（B 站给整数秒），
         停住时媒体已经 ended、后面没有可播的内容了 —— 这时光解除 hold 是「按了没反应」，
         得直接推一段。 */
      if (state.hold) {
        var wasEnded = el.player.ended;
        state.hold = '';
        syncPlayOptions();
        if (wasEnded) advanceSegment();
      }
    });
    el.player.addEventListener('pause', function () {
      el.ctrlPlay.classList.remove('playing');
      el.playerBox.classList.add('paused');
    });
    el.player.addEventListener('volumechange', function () {
      el.ctrlVol.value = el.player.muted ? 0 : el.player.volume;
      volPersist();          // 存档按板块走，刷新后接着上次的音量
      /* 元素变了，state 与「进入直播 / 声音已开启」的文案都要跟上。
         走 volPersist 已经把 state 同步了，这里补 UI。 */
      if (el.btnMutedef) syncSound();
    });

    /* ---- 点画面 = 播放/暂停（v1.9.73，按 B 站播放器习惯；回放与直播间共用这个播放器） ----
       控制条、浮层（画质/分P/设置/音量）、顶部标题栏、离线横幅、加载提示、
       音乐播放器视图都不算 —— 不排除的话点控件会「顺手暂停」。 */
    el.playerBox.addEventListener('click', function (e) {
      var t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('#pv-ctrl, .pv-pop, .pv-top, #offline-banner, #pv-wait, #pv-toast, #pl-player')) return;
      if (window.getSelection && String(window.getSelection())) return;   // 正在划选文字
      if (!el.player || !el.player.src) return;
      if (el.player.paused) {
        var pr = el.player.play();
        if (pr && pr.catch) pr.catch(function () {});
      } else {
        el.player.pause();
      }
    });

    /* ---- 宽屏（网页全屏）/ 原生全屏下：滚轮上下调音量（每格 5%） ----
       普通布局不拦滚轮（那是滚页面用的，拦了页面就滚不动）。改完 volume 会触发
       volumechange → 同步 ctrlVol / set-vol 并持久化，这里只补一句话提示。 */
    el.playerBox.addEventListener('wheel', function (e) {
      if (!el.player || !el.player.src) return;
      if (!(document.body.classList.contains('theater') || document.fullscreenElement)) return;
      e.preventDefault();
      var v = Math.round((el.player.volume + (e.deltaY < 0 ? 0.05 : -0.05)) * 100) / 100;
      v = Math.max(0, Math.min(1, v));
      el.player.volume = v;
      el.player.muted = v === 0;
      pvToast('音量 ' + Math.round(v * 100) + '%');
    }, { passive: false });
    el.player.addEventListener('loadedmetadata', function () {
      if (isFinite(el.player.duration)) el.ctrlDur.textContent = fmtClock(el.player.duration);
    });
    function paintNow() {
      if (!isFinite(el.player.duration) || el.player.duration <= 0) return;
      var r = el.player.currentTime / el.player.duration * 100;
      el.ctrlFilled.style.width = r + '%';
      el.ctrlDot.style.left = r + '%';
      try {
        if (el.player.buffered.length) {
          el.ctrlBuffer.style.width = (el.player.buffered.end(el.player.buffered.length - 1)
            / el.player.duration * 100) + '%';
        }
      } catch (e) { /* 忽略 */ }
    }
    el.player.addEventListener('timeupdate', function () {
      // 拖动中由鼠标决定；松手后到视频真正跳过去之间（seekLock）也别抢，
      // 否则条会先弹回旧位置再跳回来 —— 看起来像「拖不动」。
      if (drag || Date.now() < seekLock) return;
      el.ctrlCur.textContent = fmtClock(el.player.currentTime);
      paintNow();
    });
    el.player.addEventListener('seeked', function () {
      seekLock = 0;
      el.ctrlCur.textContent = fmtClock(el.player.currentTime);
      paintNow();
    });

    /* 段边界守卫：timeupdate 约 4 次/秒，比 tick（1 秒）细得多 —— 单集循环若晚 1 秒
       才跳回，用户会先听见下一段的开头。ended 是另一个必须接的信号：媒体比标称时长短，
       位置永远够不到边界。 */
    el.player.addEventListener('timeupdate', boundaryCheck);
    el.player.addEventListener('ended', boundaryCheck);

    el.ctrlVol.value = el.player.muted ? 0 : el.player.volume;

    /* 原生控件一律关死：播放器有自己那套控制条（#pv-ctrl），Chrome 的原生控件一旦
       被打开（右键菜单的「显示控件」、某些浏览器扩展、或未来的某段代码顺手写了
       `controls = true`），画面底部就会再画一条「时间 / 音量 / 全屏」，和我们的条
       上下叠着 —— 用户看到的就是「功能栏莫名其妙多出来一条」（2026-11-29 反馈）。
       这条属性不受我们控制，所以监听它、改回来；CSS 那边还有一层兜底（见 style.css
       的 `#player::-webkit-media-controls`），两层都不依赖对方。 */
    el.player.controls = false;
    try {
      el.player.removeAttribute('controls');
      new MutationObserver(function () {
        if (el.player.controls || el.player.hasAttribute('controls')) {
          el.player.removeAttribute('controls');
          el.player.controls = false;
        }
      }).observe(el.player, { attributes: true, attributeFilter: ['controls'] });
    } catch (e) { /* 老浏览器没有 MutationObserver：CSS 那条照常生效 */ }

    el.btnQpClose.addEventListener('click', function () { toggleQuality(false); });
    bindParts();
    var chaptersClose = document.getElementById('chapters-close');
    if (chaptersClose) chaptersClose.addEventListener('click', function () { toggleChapters(false); });
    var markClose = document.getElementById('mark-close');
    if (markClose) markClose.addEventListener('click', function () { toggleMarking(false); });

    el.btnLogin.addEventListener('click', openLogin);
    el.btnLogin2.addEventListener('click', function () { toggleQuality(false); openLogin(); });
    // 顶栏入口：未登录 = 登录；已登录 = 账号状态窗口（同一颗按钮，两种内容）
    if (el.tbLogin) {
      TB_LOGIN_ICON = el.tbLoginFace ? el.tbLoginFace.innerHTML : '';
      el.tbLogin.addEventListener('click', openLogin);
    }
    if (el.btnAccLogin) el.btnAccLogin.addEventListener('click', openLogin);
    el.btnLoginClose.addEventListener('click', loginClose);
    var close2 = document.getElementById('btn-login-close-2');
    if (close2) close2.addEventListener('click', loginClose);
    // 点遮罩空白处关闭（只在点到的确实是遮罩本身时）
    el.loginPanel.addEventListener('click', function (e) {
      if (e.target === el.loginPanel) loginClose();
    });
    var doLogout = function () {
      fetch('/api/logout').then(function () { return refreshStatus(true); }).then(function () {
        loginClose();                 // 登出后关掉弹窗，下次点开就是二维码
        state.mediaBase = null;
        applyPlayer(true);
      });
    };
    el.btnLogout.addEventListener('click', doLogout);
    if (el.btnAccLogout) el.btnAccLogout.addEventListener('click', doLogout);

    /* 「分段」「标注」的入口从顶栏搬到了「设置 → 分段与标注」。
       两个面板长在播放器上，所以在设置页点要先切回录播页；面板本身与视图无关，
       立即打开即可（不用等切换动画结束）。 */
    if (el.btnOpenChapters) el.btnOpenChapters.addEventListener('click', function () {
      setView('live');
      toggleChapters(true);
    });
    if (el.btnOpenMark) el.btnOpenMark.addEventListener('click', function () {
      setView('live');
      toggleMarking(true);
    });

    /* 自动歌切：入口在设置页，面板在播放器下方。识别全部走后端。 */
    if (el.btnOpenSongcut) el.btnOpenSongcut.addEventListener('click', openSongcut);
    if (el.scEngine) el.scEngine.addEventListener('change', function () { saveEngine(); });
    if (el.scPlugin) el.scPlugin.addEventListener('change', function () { saveEngine('plugin'); });
    if (el.scPluginPick) el.scPluginPick.addEventListener('click', function () {
      if (el.scPlugin && el.scPlugin.disabled) return;      // 内置模式下按钮是禁用的
      var cur = (el.scPlugin && el.scPlugin.value || '').trim()
        || ((scEngines && scEngines.plugin) || '');
      var start = cur && /\.py$/i.test(cur) ? cur.replace(/[\\/][^\\/]+$/, '') : cur;
      fsOpen(start, function (dir) {
        // 选完文件夹即生效：切到插件模式 + 落库（不用再点别的）
        if (el.scPlugin) el.scPlugin.value = dir;
        saveEngine('plugin', dir);
      });
    });
    // ⚠️ 不能在这里直接 loadEngines()：这一段在 el 还没填充之前执行，
    //    el.scEngine 是 undefined，函数会静默返回（实测下拉停在默认值、路径框空白）。
    //    改到「设置页第一次打开」时再拉。
    // 首页入口：一键直达。openSongcut(true) 在没有旧结果时直接开始识别。
    if (el.btnAutoSongcut) el.btnAutoSongcut.addEventListener('click', function () {
      openSongcut(true);
    });
    // 影院模式下的同一入口（那时 #view-live 的动作行不显示，只剩这一栏）
    // ⚠️ 影院模式下面板本身是 display:none（body.theater .chapters-panel{display:none}），
    //    不先退回普通视图就会出现「点了按钮什么都没有」——「保存片段」也是这么做的。
    if (el.btnStripSongcut) el.btnStripSongcut.addEventListener('click', function () {
      if (document.body.classList.contains('theater')) {
        var th = document.getElementById('btn-theater');
        if (th) th.click();
      }
      openSongcut(true);
    });
    bindRecorder();
    if (el.scRun) el.scRun.addEventListener('click', scStart);
    /* 自动歌切：高强度识别的勾选状态记在本机（默认关） */
    var scDeepCb = document.getElementById('songcut-deep');
    if (scDeepCb && scDeepCb.getAttribute('data-bound') !== '1') {
      scDeepCb.setAttribute('data-bound', '1');
      scDeepCb.checked = store.get('xl_sc_deep', false) === true;
      scDeepCb.addEventListener('change', function () {
        store.set('xl_sc_deep', !!scDeepCb.checked);
      });
    }
    if (el.scApply) el.scApply.addEventListener('click', scApply);
    if (el.scClose) el.scClose.addEventListener('click', closeSongcut);
    if (el.scList) {
      // 改时间/歌名：只更新内存，点「应用」才落盘（避免每敲一个字就写文件）
      el.scList.addEventListener('input', function (e) {
        var row = e.target.closest('.sc-row');
        if (!row) return;
        var s0 = scState.songs[+row.getAttribute('data-i')];
        if (!s0) return;
        var k = e.target.getAttribute('data-k');
        if (k === 'name') { s0.name = e.target.value; return; }
        if (k !== 't0' && k !== 't1') return;
        var v = scParseTime(e.target.value);
        if (!isFinite(v)) return;
        s0[k] = v;
        var d = row.querySelector('[data-k="dur"]');
        if (d) d.textContent = Math.round((s0.t1 - s0.t0) / 60) + ' 分';
      });
      el.scList.addEventListener('click', function (e) {
        var btn = e.target.closest('.sc-del');
        if (!btn) return;
        var row = btn.closest('.sc-row');
        scState.songs.splice(+row.getAttribute('data-i'), 1);
        scRender(scState.songs);
      });
    }

    var clipModeBtn = document.getElementById('clip-mode');
    if (clipModeBtn) clipModeBtn.addEventListener('click', function () { setClipMode(!state.clipMode); });
    var clipPickBtn = document.getElementById('clip-pick');
    if (clipPickBtn) clipPickBtn.addEventListener('click', pickClipDir);
    var clipSaveBtn = document.getElementById('clip-save');
    if (clipSaveBtn) clipSaveBtn.addEventListener('click', saveClips);
    var clipNamesBox = document.getElementById('clip-names');
    if (clipNamesBox) {
      clipNamesBox.addEventListener('input', function (e) {
        var inp = e.target.closest ? e.target.closest('.cn-inp') : null;
        if (!inp) return;
        state.clipNames[inp.getAttribute('data-key')] = inp.value;
      });
    }
    var clipCoversBox = document.getElementById('clip-covers');
    if (clipCoversBox) {
      clipCoversBox.addEventListener('click', function (e) {
        var tab = e.target.closest ? e.target.closest('[data-cc-orient]') : null;
        if (tab) {
          var card = tab.closest('.cc-card');
          var base = card ? card.getAttribute('data-base') : '';
          if (base) {
            state.clipCoverOrient[base] = tab.getAttribute('data-cc-orient');
            renderClipCovers();
          }
          return;
        }
        var pickBtn = e.target.closest ? e.target.closest('[data-cc-pick]') : null;
        if (pickBtn) {
          var b1 = pickBtn.getAttribute('data-base');
          state.clipCoverPick[b1] = +pickBtn.getAttribute('data-cc-pick');
          renderClipCovers();
          return;
        }
        var okBtn = e.target.closest ? e.target.closest('[data-cc-confirm]') : null;
        if (okBtn) {
          var card = okBtn.closest('.cc-card');
          confirmClipCover(okBtn.getAttribute('data-base'),
            card ? card.getAttribute('data-path') : '',
            +okBtn.getAttribute('data-cc-confirm'), okBtn);
          return;
        }
        var cancel = e.target.closest ? e.target.closest('[data-cc-cancel]') : null;
        if (cancel) {
          delete state.clipCoverPick[cancel.getAttribute('data-base')];
          renderClipCovers();
        }
      });
    }
    var clipOpenBtn = document.getElementById('btn-clip');
    if (clipOpenBtn) clipOpenBtn.addEventListener('click', function () {
      // 影院模式下面板被 CSS 藏起来（body.theater .chapters-panel{display:none}），
      // 点了按钮却什么都不出现。先退回普通视图，再展开面板。
      if (document.body.classList.contains('theater')) {
        var th = document.getElementById('btn-theater');
        if (th) th.click();
      }
      toggleChapters(true);
      setClipMode(true);
      clipNote('勾选要保存的分段，再点「保存为 MP4」');
      el.chaptersPanel.scrollIntoView({ block: 'nearest' });
    });
    updateClipBar();

    [el.stripLeftBody, el.chapList].forEach(function (box) {
      box.addEventListener('click', function (e) {
        var b = e.target.closest('.chap[data-cid]');
        if (!b) return;
        if (box === el.chapList && state.clipMode) { toggleClipPick(b); return; }
        jumpToSegment(b.getAttribute('data-cid'), parseInt(b.getAttribute('data-start'), 10));
      });
    });

    el.stripRightBody.addEventListener('click', function (e) {
      var b = e.target.closest('.chap[data-bvid]');
      if (b) playProgram(b.getAttribute('data-bvid'));
    });

    el.btnSkip.addEventListener('click', function () {
      /* 这是功能开关，不是换台按钮：正在播的那一支连同它的进度都不能动。
         做法两步 —— ①重建段表时把这一支**豁免**（它仍按整段铺排，于是能在
         新表里找回放得出来的那一秒）；②再把频道锚点重瞄到同一支的同一秒。
         新规则从下一支开始生效，画面从头到尾不重载、不 seek。 */
      var cur = state.cycle.segments ? state.cycle.segments[state.segIndex] : null;
      // 用 channel 里算出来的当前位置（播放器在播时它就是 currentTime 折算来的），
      // 于是「在播 / 加载中 / 还没播」三种情形都能保住同一支的同一秒。
      var keepCid = cur ? cur.cid : null;
      var keepAt = cur ? cur.t0 + (cyclePos() - cur.start) : null;
      state.skip = !state.skip;
      store.set('xl_skip', state.skip);
      syncSkip();
      /* 豁免是**持续到换支为止**的状态，不是只给这一次重建的参数：
         点完之后还会有别的路径重建段表（后台抓到新清单 → tick 消费 cycleStale、
         playProgram 的按需重建），它们读同一个 state.exemptCid，于是当前支
         在任何一次重建里都保持整段 —— 画面不会被反复拉扯。
         换到下一支时 applyPlayer 会把它清掉，新规则从下一支开始生效。 */
      state.exemptCid = keepCid;
      rebuildCycle(true);
      if (cur) aimCycleAt(keepCid, keepAt);
      if (state.view === 'schedule') renderSchedule();
    });


    el.btnMarkUndo.addEventListener('click', function () {
      if (state.pendingStart) {           // 只撤「记了起点还没记终点」的那一次
        state.pendingStart = null;
        renderMarks();
        return;
      }
      el.markHint.textContent = '没有待撤销的点：按 M 记下起点后才有得撤';
    });

    // 清空 == 把该分P 的分段全删掉（回到整段播放）。只改副本，
    // 要按「保存到服务端」才真的落盘 —— 免得手滑一下就把几小时的标注清了。
    el.btnMarkClear.addEventListener('click', function () {
      var seg = currentSeg();
      if (!seg) return;
      var cid = String(seg.cid);
      state.segDraft[cid] = [];
      state.pendingStart = null;
      state.segDirty[cid] = true;
      renderMarks();
      el.markHint.textContent = '已清空（还没保存）—— 点「保存到服务端」才真的删掉';
    });

    el.btnMarkSave.addEventListener('click', saveSegs);

    // 段列表里的操作全部用事件委托：列表每次编辑都整体重渲染，
    // 逐个绑监听会不断堆积失效的回调。
    el.markList.addEventListener('click', function (e) {
      var b = e.target.closest('button[data-act]');
      if (!b) return;
      var seg = currentSeg();
      if (!seg) return;
      var cid = String(seg.cid);
      var act = b.getAttribute('data-act');
      var i = parseInt(b.getAttribute('data-i'), 10) || 0;
      var list = draftOf(cid);
      if (act === 'seek' && list[i]) {
        jumpToSegment(cid, list[i].start);
        return;
      }
      if (act === 'seek-end' && list[i]) {
        jumpToSegment(cid, Math.max(0, list[i].end - 1));
        return;
      }
      editSeg(i, act);
    });

    // 重载播放器：走 applyPlayer(true)，按时间轴重算偏移，所以位置不丢
    el.btnReloadPlayer.addEventListener('click', function () {
      applyPlayer(true);
      el.btnReloadPlayer.textContent = '已重载';
      setTimeout(function () { el.btnReloadPlayer.textContent = '重载播放器（保持进度）'; }, 1600);
    });

    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if ((e.key === 'm' || e.key === 'M') && state.marking) {
        e.preventDefault();
        addMark();
        return;
      }
      if (e.key !== 'Escape') return;
      if ((el.qualityPanel && !el.qualityPanel.hidden)
          || (el.setPanel && !el.setPanel.hidden)) { closePops(); return; }
      if (!el.markPanel.hidden) { toggleMarking(false); return; }
      if (!el.chaptersPanel.hidden) { toggleChapters(false); return; }
      if (el.songcutPanel && !el.songcutPanel.hidden) { closeSongcut(); return; }
      if (document.body.classList.contains('theater')) toggleTheater(false);
    });

    el.btnRandom.addEventListener('click', function () {
      var pool = filtered();
      if (!pool.length) return;
      var weight = pool.reduce(function (n, p) { return n + p.score; }, 0);
      var r = Math.random() * weight;
      for (var i = 0; i < pool.length; i++) {
        r -= pool[i].score;
        if (r <= 0) { playProgram(pool[i].bvid); break; }
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) return;
      applyPlayer(false);
    });

    window.addEventListener('hashchange', route);
  }

  /* -------------------------------------------------- 自动连播 / 循环播放（v1.9.4）

     两项都只作用在「一段播完之后怎么办」这**一个**判断点上，所以规则只写在一处：
     录播时间轴走 boundaryCheck()，歌单走媒体自己的 ended（见 plAdvance），
     两边读同一份 state.autoNext / state.loop。

       循环=单集            重播本段（优先于连播）
       循环=列表 / 随机     段末照常接下一段，只在整条时间轴末尾绕回开头
       连播=关              段末停住，等用户按播放
       循环=关 + 已到末尾   停住

     停住的做法是「暂停 + hold 标记」：cyclePos 由 currentTime 推出来，暂停即定住；
     tick 见到 hold 直接返回，于是既不会换段，也不会把标题改成下一支。 */
  var LOOP_LABEL = { off: '关', one: '单集', list: '列表', random: '随机' };

  function loopWraps() { return state.loop === 'list' || state.loop === 'random'; }

  var toastTimer = 0;
  function pvToast(msg) {
    if (!el.pvToast) return;
    el.pvToast.textContent = msg;
    el.pvToast.hidden = false;
    void el.pvToast.offsetWidth;                 // 先落一帧，过渡才从 opacity 0 起
    el.pvToast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.pvToast.classList.remove('on');
      setTimeout(function () {
        if (!el.pvToast.classList.contains('on')) el.pvToast.hidden = true;
      }, 200);
    }, 2200);
  }

  /* 连播 / 循环的状态变化要落到 UI 上。
     v1.9.12 起顶栏那两枚图标按钮已删，这两个状态的入口只剩「设置」面板里的开关，
     所以这里只需要把面板同步一次。 */
  function syncPlayOptions() {
    if (el.setPanel && !el.setPanel.hidden) syncSetRows();
  }

  /* 停在本段末尾。只暂停、不 seek：cyclePos 立刻定住，画面停在最后一帧。 */
  function holdAtEnd(why) {
    if (!state.cycle || state.segIndex < 0) return;
    state.hold = why;
    state.heldSeg = state.segIndex;
    if (el.player) el.player.pause();
    pvToast(why === 'tail' ? '已到时间轴末尾 · 点播放继续' : '已停在本段末尾 · 点播放继续');
    syncPlayOptions();
  }

  /* 单集循环：把媒体定位回本段起点。不重载媒体（同一分P 内），所以没有黑屏。 */
  function replaySegment(seg) {
    if (!seg || state.mediaBase === null || !el.player || el.player.readyState < 1) return;
    var v = el.player;
    var wasEnded = v.ended;
    try { v.currentTime = seg.t0; } catch (e) { return; }
    // ⚠️ 先 seek 再改锚点：currentTime 的赋值是同步的，改完锚点 pos 立刻等于 seg.start
    state.mediaBase = seg.t0;
    state.cycleBase = seg.start;
    state.hold = '';
    state.heldSeg = -1;
    /* 两种情形要分开处理：
       · 还在播 → 直接 play（本来就没停，play 是幂等的）；
       · 已经 ended → play() 会被紧随其后的 seek 打断并 reject（MSE 下实测停在 0 秒不动），
         所以等 seeked 落地再叫一次，2~3 秒后没人认领就撤掉监听。 */
    v.play().catch(function () { /* 被 seek 打断：下面兜底 */ });
    if (wasEnded) {
      var again = function () {
        v.removeEventListener('seeked', again);
        v.play().catch(function () { /* 浏览器可能要手势 */ });
      };
      v.addEventListener('seeked', again);
      setTimeout(function () { v.removeEventListener('seeked', again); }, 3000);
    }
  }

  /* 媒体比标称时长短、tick 等不到越界时，主动推一段（重新取流） */
  function advanceSegment() {
    var segs = state.cycle && state.cycle.segments;
    if (!segs || segs.length < 2) return;
    var next = segs[(state.segIndex + 1) % segs.length];
    state.hold = '';
    state.heldSeg = -1;
    /* 锚点与 playProgram 同一套：把 drift 设成「此刻正好停在 next 开头」。
       ⚠️ 只设 wantPos 不够 —— applyPlayer → loadMedia 是用**挂钟**算 cycleBase 的，
       媒体一就绪 base 会落回「上一段的同一秒」，tick 立刻把画面拽回去。
       实测（v1.9.4 验收）：媒体提前 0.3 秒 ended 时，画面先到新段、再跳回旧段 50 秒处。 */
    var total = state.cycle.total;
    state.drift = ((next.start - (now() - CFG.epoch)) % total + total) % total;
    state.mediaBase = null;
    state.wantPos = null;
    applyPlayer(true);
  }

  /* 段边界守卫：tick 每秒才跑一次，靠它判边界会晚最多 1 秒（先播出下一段的声音再跳回）。
     timeupdate 约 4 次/秒，够细且只在真播的时候才有事件。 */
  function boundaryCheck() {
    if (state.view === 'broadcast' || state.view === 'multi') return;
    if (state.playlistCycle) return;         // 歌单每首是独立媒体，交给 ended → plAdvance
    if (!state.cycle || !state.cycle.segments.length) return;
    if (state.segIndex < 0 || state.hold || state.loading) return;
    if (state.mediaBase === null || !el.player || el.player.readyState < 2) return;
    var segs = state.cycle.segments;
    var seg = segs[state.segIndex];
    if (!seg || !(seg.duration > 0)) return;
    if (state.heldSeg === state.segIndex) return;
    var last = state.segIndex === segs.length - 1;

    if (el.player.ended) {
      /* B 站给的时长是整数、实际媒体常短 0.3 秒左右，位置永远够不到边界 ——
         只靠 left 判断会「放完卡在结尾」。ended 是这里唯一可靠的信号。 */
      if (state.loop === 'one') { replaySegment(seg); return; }
      if (!state.autoNext || (last && !loopWraps())) { holdAtEnd(last ? 'tail' : 'end'); return; }
      var nxt = segs[(state.segIndex + 1) % segs.length];
      /* 只有下一段在**别的分P**时重新取流才有意义；同分P 说明清单比媒体长，
         重载一次还是立刻 ended，会变成每秒重载一次。 */
      if (nxt && (nxt.bvid !== seg.bvid || nxt.page !== seg.page)) advanceSegment();
      return;
    }

    var left = seg.duration - (cyclePos() - seg.start);
    if (left > 0.3 || left < -0.3) return;   // 没到边界 / 已经越界（越界交给 tick 换段）
    if (state.loop === 'one') { replaySegment(seg); return; }
    if (!state.autoNext) { holdAtEnd('end'); return; }
    if (last && !loopWraps()) holdAtEnd('tail');
  }

  function setAutoNext(on) {
    on = !!on;
    if (on === state.autoNext) return;
    state.autoNext = on;
    store.set('xl_autonext', on);
    state.heldSeg = -1;
    if (on && state.hold) {                  // 刚停住的那一段：允许继续了，接着走
      state.hold = '';
      tick();
    }
    syncPlayOptions();
    if (state.view === 'broadcast') pvToast('直播是实时流：连播 / 循环只在录播与歌单生效');
  }

  function setLoop(v) {
    if (v !== 'off' && v !== 'one' && v !== 'list' && v !== 'random') return;
    if (v === state.loop) return;
    var held = (state.hold && state.cycle && state.segIndex >= 0)
      ? state.cycle.segments[state.segIndex] : null;
    state.loop = v;
    store.set(KEY_LOOP, v);
    state.heldSeg = -1;
    if (held) {
      state.hold = '';
      if (v === 'one') replaySegment(held);
      else tick();                           // 按新设置继续推进（该换段的换段）
    }
    syncPlayOptions();
    plSyncBar();                             // 歌单播放器模式那个循环图标跟着变
    if (state.view === 'broadcast') pvToast('直播是实时流：连播 / 循环只在录播与歌单生效');
  }

  /* ---------------------------------------------------------- 启动 */

  function tick() {
    if (!state.cycle || !state.cycle.segments.length) return;
    if (state.view === 'broadcast' || state.view === 'multi') return;   // 直播/监控室占着播放器，回放的换段逻辑别来抢
    if (state.hold) return;                   // 段末已停住：既不换段，也不改标题
    if (state.loading) {
      // 取流/定位期间不做换段判断。但**不能无限等**：dash 与 mp4 各自的兜底
      // 最长 15 秒，真遇上回调没回来，卡住的不只是换段 —— 用户再点同一期
      // 会被「正在加载」挡掉，表现就是「点了没反应」。
      if (state.loadingAt && Date.now() - state.loadingAt > 20000) {
        state.loading = false;
        state.loadingAt = 0;
      } else {
        return;
      }
    }
    var pos = cyclePos();
    var i = findSeg(pos);
    if (i !== state.segIndex) {
      if (state.cycleStale) {
        /* 后台抓到的新清单在这里生效。**必须用 soft 重建**：非 soft 会
           `drift = 0` 并把位置重算到「当前时刻对应的段」—— 用户刚点了某一期，
           drift 才设好就被清零，画面跳到别的一期去（实测：点 A 停在 B）。
           soft 只换段表、不动 drift，位置是连续的。

           但「位置连续」不等于「还是那一支」：频道坐标是绝对秒数，别的支多出
           或少掉几个片段，同一个坐标就落到别的节目上了。所以重建后要**按正在
           播的那一支重新瞄准**（跳过空白 exempt 的那一支已经在段表里留好了整段，
           一定能瞄回去；没豁免时 aimCycleAt 会把越界的坐标夹回邻近片段）。
           少了这一步，用户看到的就是「清单刷新一下，画面莫名其妙跳一次」。

           重建后还要**按新段表重算并继续走换段流程**，不能只把 segIndex 挪过去
           就 return —— 那等于「标题已经写着新段、画面还是旧的那一支」，
           用户看到的就是莫名其妙的错位。 */
        state.cycleStale = false;
        var old = state.cycle.segments[state.segIndex];
        var keepAt = old ? old.t0 + (cyclePos() - old.start) : null;
        var next = state.cycle.segments[i];   // 旧表里这一刻本来要去的下一支
        rebuildCycle(true);
        if (old && aimCycleAt(old.cid, keepAt)) {
          /* 正常：位置还在这一支里面，瞄回去，画面纹丝不动 */
        } else if (next) {
          /* 这一支刚好播到头（再瞄回去就走不掉了）。那就去找**本来要去的那一支**
             的开头 —— 而不是让绝对坐标在新段表里乱落到一个不相干的节目上。 */
          aimCycleAt(next.cid, next.t0);
        }
        i = findSeg(cyclePos());
      }
      state.segIndex = i;
      state.heldSeg = -1;          // 换段了：新的一段重新算，段末该停还会停
      // 不清 playingKey：applyPlayer 要靠它判断「是不是还在同一个分P」——
      // 清掉就每次都当成跨分P，重新取一次流（这正是「切一下卡一下」的来源）。
      state.pendingStart = null;   // 换了分P：上一位「记了起点没记终点」的作废
      applyPlayer(false);
      if (state.view === 'schedule') renderSchedule();
      if (state.marking) renderMarks();
      return;
    }
    var seg = state.cycle.segments[i];
    var off = Math.max(0, pos - seg.start);
    // 快到段尾就把下一段预热，切换时不必等 B站
    if (seg.duration - off < 25 && state.cycle.segments.length > 1) {
      prefetchSegment(state.cycle.segments[(i + 1) % state.cycle.segments.length]);
    }
    el.npBar.style.width = Math.min(100, off / seg.duration * 100) + '%';
    el.npPos.textContent = fmtClock(off);
    // 同一单元内跨过片段边界时，只更新高亮，不打断播放
    var key = seg.bvid + '#' + seg.page + '#' + chapterIndexNow();
    if (key !== state.chapKey) {
      state.chapKey = key;
      renderChapters();
    }
  }

  function updateMetaText() {
    if (!state.meta.count) return;
    // 实时抓取时 generated_at 是「刚刚」，离线快照则是采集时刻。
    // 明确写出来，用户能一眼看出看到的是不是最新数据。
    var when = '';
    if (state.meta.generated_at) {
      // 实时抓取给的是 epoch 秒（数字），内置的离线快照给的是
      // 「YYYY-MM-DD HH:MM:SS」字符串（tools/collect.py 写的）。
      // 一律按 epoch 乘 1000 就会得到 Invalid Date，页面上显示成 NaN-NaN NaN:NaN。
      var raw = state.meta.generated_at;
      var g = typeof raw === 'number'
        ? new Date(raw * 1000)
        : new Date(String(raw).replace(' ', 'T'));
      if (!isNaN(g.getTime())) {
        when = state.meta.live
          ? ' · 实时数据 ' + hhmm(g)
          : ' · 快照于 ' + (g.getMonth() + 1) + '-' + pad2(g.getDate())
            + ' ' + hhmm(g);
      }
    }
    // 412 冷却期里服务端供的是上次那份清单：说清楚原因，别让用户以为是坏了
    if (state.meta.degraded) when += ' · B 站限流中，先用上次清单';
    el.meta.textContent = '数据源：' + (state.meta.up_name || '')
      + ' · 系列「直播回放」 · ' + state.meta.count + ' 个节目' + when;
  }

  function boot(data) {
    if (!progressSid) progressSid = ST;      // 这次页面加载属于哪个板块（切板块中途 ST 会变）
    state.all = data.programs || [];
    state.meta = data.meta || {};
    state.muted = state.mutedDefault;
    /* 这个板块上次的音量/静音优先于「默认静音」：刷新页面（或切走再切回来）不该
       把用户拖好的音量打回默认。没有存档才用默认值 —— 首次进入的行为不变。 */
    volRestore();
    volReady = true;
    // 调试出口：排节目的坑（换段漂移、豁免失效……）全在这些状态里，光看界面看不出来。
    // 只读地看一眼（不要从外部改），省得每次都靠猜。
    window.__STATE = state;

    updateMetaText();

    renderChips();
    renderList();
    syncPlayOrder();
    syncPlayOptions();
    syncSound();
    syncSkip();
    syncSetRows();
    runPendingPlay();          // 用户刚才可能在清单到位之前就点了播放

    var h = parseInt(state.horizon, 10);
    document.querySelectorAll('[data-horizon]').forEach(function (x) {
      x.classList.toggle('active', (parseInt(x.getAttribute('data-horizon'), 10) || 0) === h);
    });

    route();
    /* 清单刚渲染完：让内容淡入一次。切换板块是**整页重载**，没有这一下，
       新页面会「啪」地出现在眼前（副站还要等接口，落差更明显）。
       路由时已经播过的话就不重复播。 */
    if (!viewEntered) enterView(0);      // 首屏没有「前后」可言，只淡入
    moveTabPill(true);                   // 胶囊首次就位（不带过渡）
    finishSwitchVeil();                  // 若是「切板块」过来的，撤掉过渡遮罩
    hideBootVeil();                      // 内容已经就位，收掉加载动画
    prefetchOthers();                     // 空闲预热其它板块（切过去就不用现抓）
    if (store.get('xl_lang') === 'zh-Hant') setLang('zh-Hant', true);
    checkServer().then(function () {
      if (state.offline) return;        // 没有服务就不去取流，避免一堆无谓的失败请求
      /* 用户在 ping 回来之前就已经点了某一期时，这里**不能**非 soft 重建：
         非 soft 会 `drift = 0`、清空 playingKey 并 `applyPlayer(true)`，
         画面立刻从用户点的那一期跳到「当前时刻对应的一期」，之后还会顺着
         新坐标继续漂移（实测一次点击连跳三次）。用户看到的就是
         「点了 A，播的是 B」「点了没反应」。
         ping 排在首屏那一堆资源请求的队尾，这个窗口比想象中大，
         足够点一次。交给 tick 走既有的「soft 重建 + 重瞄当前支」流程。 */
      if (state.playingKey) state.cycleStale = true;
      else {
        /* 上次退出时听到哪（按板块分键）：整页重载后接着播，而不是回到「挂钟对应的位置」。
           cid 在新时间轴里找不到时 playFrom 会返回 false，自然退回原逻辑。 */
        state.resume = store.get(KEY_POS + (progressSid || ST), null);
        rebuildCycle();
      }
      refreshStatus();
      setInterval(tick, CFG.tickMs);

      /* 状态按钮的红点 / 弹窗：**15 秒一轮**（用户要求），但不是死板的 15 秒：
         · 错峰：每轮再加 0~4 秒随机抖动 —— 多开几个窗口、或同机跑两个实例时，
           不会在同一秒一起打同一个接口（412 往往是"并发撞"出来的）；
         · 防抖：上一轮还没回来就跳过；离上次成功不足 6 秒不发新请求；
         · 退避：失败按 15→30→60→120→240 秒（封顶 5 分钟）翻倍，成功即归零；
           412 冷却期内 B 站本来也会拒，退避能少撞几十次；
         · 后台标签页暂停，切回来立刻补一次（避免"切回来还显示 20 分钟前的状态"）。 */
      var STATUS_POLL = 15000;
      var STATUS_MAX = 300000;
      var statusFails = 0, statusLastAt = 0, statusTimer = 0;
      function statusSchedule(ms) {
        var base = ms || Math.min(STATUS_POLL * Math.pow(2, statusFails), STATUS_MAX);
        var wait = base + Math.round(Math.random() * Math.min(4000, base * 0.25));
        if (statusTimer) clearTimeout(statusTimer);
        statusTimer = setTimeout(statusPoll, wait);
      }
      function statusPoll() {
        if (document.hidden) { statusSchedule(STATUS_POLL); return; }     // 后台不轮
        if (Date.now() - statusLastAt < 6000) { statusSchedule(6000); return; }
        loadStatus(false, function (ok) {
          statusLastAt = Date.now();
          statusFails = ok ? 0 : Math.min(statusFails + 1, 5);
          statusSchedule();
        });
      }
      document.addEventListener('visibilitychange', function () {
        if (!document.hidden && Date.now() - statusLastAt > STATUS_POLL) statusPoll();
      });
      loadStatus(false, function (ok) { statusLastAt = Date.now(); statusFails = ok ? 0 : 1; });
      statusSchedule();
    });
  }

  function fail(err) {
    hideBootVeil();                      // 出错也要收掉，不能让动画一直盖着错误提示
    el.rows.innerHTML = emptyRow(5, '未找到录播数据。请先运行：<br><br>'
      + '<code>python tools/collect.py</code>');
    el.npTitle.textContent = '无数据';
    el.npMeta.textContent = String(err && err.message || err || '');
  }

  /* ---------------------------------------------------------- 首屏选择页
     参考 CRDRAKO PANEL 的「设备卡」：每次新开页面都先停在这里 ——
     已添加的主播各自一张卡（点头像进频道），加号卡展开添加表单。
     选完写一个 sessionStorage 标记：刷新/切板块不再重复出现；
     新开标签页没有标记，就重新经过选择页 —— 「每次重新进入都可以选人」。
     探测与保存复用设置页那两个接口，后端不用为这里新增任何东西。 */
  var PICK_KEY = 'xl_picked';

  /* 首次启动扫码登录（v1.9.43）：独立的二维码状态，不走全局登录弹窗 ——
     那个弹窗在 onboard 全屏层下面，点不到。登录成功后展开关注列表供批量添加。 */
  var obQrTimer = null;
  function obLoginStart(openBulk) {
    var box = document.getElementById('ob-login-box');
    var qr = document.getElementById('ob-login-qr');
    var status = document.getElementById('ob-login-status');
    if (!box || !qr || !status) return;
    box.hidden = false;
    qr.innerHTML = '';
    status.textContent = '正在获取二维码…';
    fetch('/api/status?refresh=1').then(function (r) { return r.json(); }).then(function (st) {
      if (st && st.logged) {
        status.textContent = '已登录：' + (st.uname || ('UID ' + (st.mid || '')));
        setTimeout(openBulk, 300);
        return;
      }
      getJSONTimeout('/api/login/qrcode', 12000).then(function (d) {
        if (d.error || !d.url || !d.key) { status.textContent = '获取二维码失败：' + (d.error || '服务暂不可用') + '（再点一次可以重试）'; return; }
        try {
          new QRCode(qr, {text: d.url, width: 152, height: 152,
            colorDark: '#000000', colorLight: '#ffffff',
            correctLevel: QRCode.CorrectLevel.M});
        } catch (e) { status.textContent = '二维码渲染失败：' + e.message; return; }
        status.textContent = '用 B 站手机 App 扫码登录';
        if (obQrTimer) clearInterval(obQrTimer);
        obQrTimer = setInterval(function () {
          fetch('/api/login/poll?key=' + encodeURIComponent(d.key))
            .then(function (r) { return r.json(); })
            .then(function (s) {
              if (s.error) { status.textContent = s.error; return; }
              if (s.code === 0) {
                clearInterval(obQrTimer); obQrTimer = null;
                status.textContent = '登录成功，正在读取关注列表…';
                /* 只刷新「登录态缓存」，不要调 refreshLiveCred —— 那是直播间发弹幕卡片的
                   UI，首屏根本没渲染（el 里没有这些节点），调了只会在控制台留一串报错。
                   进主界面时 initMain 会自己再刷一次。 */
                try { refreshStatus(true); } catch (e) { /* 首屏 el 未就绪，忽略 */ }
                setTimeout(openBulk, 400);
              } else if (s.code === 86090) {
                status.textContent = '已扫码，请在手机上点确认';
              } else if (s.code === 86038) {
                status.textContent = '二维码已失效，点按钮重新获取';
                clearInterval(obQrTimer); obQrTimer = null;
              } else {
                status.textContent = '等待扫码…';
              }
            }).catch(function () { /* 网络抖动忽略 */ });
        }, 2000);
      }).catch(function (e) { status.textContent = '获取二维码出错：' + e.message; });
    }).catch(function () { status.textContent = '读取登录状态失败'; });
  }

  function showPicker(empty) {
    hideBootVeil();                 // 选择页自己就是首屏，加载动画该收了
    var box = document.getElementById('onboard');
    if (!box) return;
    box.hidden = false;

    var grid = document.getElementById('ob-grid');
    var form = document.getElementById('ob-form');
    var cont = document.getElementById('ob-continue');
    var sub = document.getElementById('ob-sub');
    if (empty && sub) {
      sub.textContent = '这里还没有主播 —— 填上 B 站 UID，排期、去重、24 小时连播都由电台自己接手。';
    }

    var input = document.getElementById('ob-mid');
    var probeBtn = document.getElementById('ob-probe');
    var saveBtn = document.getElementById('ob-save');
    var srcBox = document.getElementById('ob-src');
    var sel = document.getElementById('ob-series');
    var note = document.getElementById('ob-src-note');
    var out = document.getElementById('ob-result');
    var nameBox = document.getElementById('ob-name-box');
    var nameInput = document.getElementById('ob-name');
    var colorBox = document.getElementById('ob-color-box');
    var palBox = document.getElementById('ob-palette');
    var picked = null;
    /* 批量添加（v1.9.21）：关注列表 + 选择态。sel 用对象当集合，mid -> 1。 */
    var bulk = {loaded: false, list: [], sel: {}, busy: false, filter: ''};
    var bulkTgl = document.getElementById('ob-bulk-open');
    var bulkBox = document.getElementById('ob-bulk-box');
    var bulkGrid = document.getElementById('ob-bulk-grid');
    var bulkStat = document.getElementById('ob-bulk-stat');
    var bulkAdd = document.getElementById('ob-bulk-add');
    var bulkClear = document.getElementById('ob-bulk-clear');
    var bulkFilter = document.getElementById('ob-bulk-filter');

    /* 候选色块：点一下换成那个色（只改本地的 picked，跟着「就听 TA 的」一起提交）。
       用 onclick 赋值而不是 addEventListener —— showPicker 可能被调用多次，
       叠加监听会让一次点击执行 N 遍。 */
    if (palBox) {
      palBox.onclick = function (ev) {
        var b = ev.target && ev.target.closest
          ? ev.target.closest('.st-swatch[data-color]') : null;
        if (!b) return;
        var hex = b.getAttribute('data-color');
        if (picked) picked.accent = hex;
        var all = palBox.querySelectorAll('.st-swatch');
        for (var i = 0; i < all.length; i++) all[i].classList.toggle('on', all[i] === b);
      };
    }

    function say(html) { if (out) out.innerHTML = html || ''; }

    function enter() {
      try { sessionStorage.setItem(PICK_KEY, '1'); } catch (e) { /* 隐私模式 */ }
      location.reload();
    }

    function pickStation(id) {
      if (!id) return;
      ST_SET = [id];
      ST = id;
      saveStations();               // 记住选择（localStorage xl_stations）
      enter();
    }

    function probe() {
      var mid = (input.value || '').trim();
      if (!mid) { say('先填主播 UID'); return; }
      say('正在检测…');
      picked = null;
      srcBox.hidden = true;
      saveBtn.hidden = true;
      if (colorBox) colorBox.hidden = true;       // 上一次的候选别留着误导
      if (palBox) palBox.innerHTML = '';
      postJSON('/api/stations/probe', { mid: mid }).then(function (d) {
        if (d.error) { say('<b>' + esc(d.error) + '</b>'); return; }
        picked = d.probe || null;
        /* 后端可能把「直播间链接/直播间号」换算成了真实 UID（via_room）：
           输入框直接改成 UID，后面保存/再检测都不会再走错。 */
        if (picked && picked.mid && picked.mid !== mid) {
          mid = picked.mid;
          input.value = mid;
        }
        var srcs = (picked && picked.sources) || [];
        sel.innerHTML = '<option value="">自动（推荐：以后新系列会自己跟上）</option>'
          + srcs.map(function (s) {
              return '<option value="' + esc(s.id) + '">'
                + esc((s.name || s.id) + '（' + s.total + ' 个）') + '</option>';
            }).join('');
        if (picked && picked.suggested) sel.value = picked.suggested;
        /* 按头像算候选色（与设置页同一套）：默认等在一个「够鲜艳」的候选上，
           用户点了别的就换成那个。取色是异步的 —— 手快先点了保存也行，
           不带色时后台补色会再兜一次底。 */
        if (colorBox) colorBox.hidden = true;
        if (palBox) palBox.innerHTML = '';
        if (picked && picked.face) {
          paletteFromImage('/api/img?u=' + b64url(picked.face)).then(function (list) {
            if (!picked || !list.length) return;
            var def = pickAccent(list);
            picked.accent = def;
            if (palBox && colorBox) {
              palBox.innerHTML = paletteHTML(list, def);
              colorBox.hidden = false;
            }
          });
        }
        srcBox.hidden = false;
        saveBtn.hidden = false;
        /* 显示名：默认填 B 站昵称，但**允许改** —— 名字长短由用户说了算，
           界面上所有标题都跟这个名字走。用户已经手改过就别覆盖掉他的输入。 */
        if (nameBox && nameInput) {
          if (!nameBox.hidden && (nameInput.value || '').trim()) {
            /* 保留用户输入 */
          } else {
            nameInput.value = (picked && picked.name) || '';
          }
          nameBox.hidden = false;
        }
        if (note) {
          note.hidden = !!srcs.length;
          if (!srcs.length) {
            note.innerHTML = '这位的「合集和系列」里还没有内容，'
              + '加进来也能用，但回放清单会是空的（等 TA 建了合集或系列再点保存即可）。';
          }
        }
        var who = esc((picked && picked.name) || ('UID ' + mid));
        if (picked && picked.via_room) {
          say('你填的是直播间 <b>' + esc(picked.via_room) + '</b>，已换算为 UID <b>'
            + esc(mid) + '</b>（' + who + '）。确认无误就点「就听 TA 的」。');
        } else {
          say('查到 <b>' + who + '</b>'
            + ((picked && picked.room) ? '，房间号 ' + esc(picked.room) : '')
            + '。确认无误就点「就听 TA 的」。');
        }
      }).catch(function () { say('检测失败，请重试'); });
    }

    function save() {
      var mid = (picked && picked.mid) ? picked.mid : (input.value || '').trim();
      if (!mid) { say('先填主播 UID'); return; }
      var body = { mid: mid };
      if (picked) {
        if (picked.name) body.name = picked.name;
        if (picked.room) body.room = picked.room;
        if (picked.face) body.face = picked.face;    // 头像给选择页卡片用
        if (picked.accent) body.accent = picked.accent;  // 按头像取的板块色
      }
      // 自定义显示名（留空则用探测到的名字）：name 与 short 一起写，
      // 前者是各处标题、后者是窄栏里的短名，两处不一致会看起来像两个主播。
      var nm = nameInput ? (nameInput.value || '').trim() : '';
      if (nm) { body.name = nm; body.short = nm; }
      var sid = (sel.value || '').trim();
      if (sid) body.series_id = sid;      // 留空 = 自动发现
      say('正在保存…');
      postJSON('/api/stations/save', body).then(function (d) {
        if (d.error) { say('<b>' + esc(d.error) + '</b>'); return; }
        say('已添加 ✓ 正在进入频道…');
        // 数据源从无到有，时间轴必须整个重建 —— 整页重载（和「切板块」同一条路）
        enter();
      }).catch(function () { say('保存失败，请重试'); });
    }

    probeBtn.addEventListener('click', probe);
    saveBtn.addEventListener('click', save);
    input.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') (saveBtn.hidden ? probeBtn : saveBtn).click();
    });
    if (nameInput) {
      nameInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !saveBtn.hidden) save();
      });
    }

    function bulkCount() { return Object.keys(bulk.sel).length; }

    function bulkSync() {
      var n = bulkCount();
      if (bulkAdd) {
        bulkAdd.disabled = bulk.busy || n === 0;
        bulkAdd.textContent = '添加选中的 ' + n + ' 位';
      }
    }

    function bulkRender() {
      if (!bulkGrid) return;
      var q = (bulk.filter || '').trim().toLowerCase();
      var shown = bulk.list.filter(function (p) {
        return !q || (p.uname || '').toLowerCase().indexOf(q) >= 0
          || String(p.mid).indexOf(q) >= 0;
      });
      if (bulk.loaded && bulkStat) {
        var addedN = bulk.list.filter(function (p) { return p.added; }).length;
        bulkStat.textContent = '关注 ' + bulk.list.length + ' 位（已添加 ' + addedN + ' 位）'
          + (q ? ' · 匹配 ' + shown.length : '');
      }
      if (!bulk.list.length) {
        bulkGrid.innerHTML = '<p class="ob-bulk-note" style="margin:0">关注列表里没有可添加的直播间。</p>';
        bulkSync();
        return;
      }
      if (!shown.length) {
        bulkGrid.innerHTML = '<p class="ob-bulk-note" style="margin:0">没有匹配的关注。</p>';
        bulkSync();
        return;
      }
      bulkGrid.innerHTML = shown.map(function (p) {
        var added = !!p.added;
        var sel = !!bulk.sel[p.mid];
        return '<button type="button" class="ob-bulk-card' + (added ? ' added' : '')
          + (sel ? ' sel' : '') + (p.living ? ' live' : '') + '"'
          + ' data-bmid="' + esc(p.mid) + '" data-added="' + (added ? '1' : '0') + '"'
          + ' aria-pressed="' + (sel ? 'true' : 'false') + '"'
          + (added ? ' aria-disabled="true"' : '') + '>'
          + '<span class="fw">'
          + (p.face ? faceHtml(p.face, 'ob-bulk-face', p.uname || p.mid)
                    : '<span class="ob-bulk-face ob-bulk-face-ph"></span>')
          + '</span>'
          + '<span class="nm" title="' + esc(p.uname) + '">' + esc(p.uname || p.mid) + '</span>'
          + (added ? '<span class="tag">已添加</span>' : '<i class="mark">✓</i>')
          + '</button>';
      }).join('');
      bindFaceFallback(bulkGrid);
      bulkSync();
    }

    function bulkLoad(force) {
      if (bulk.loaded && !force) return;
      if (bulkStat) bulkStat.textContent = '正在读取关注列表…';
      fetch('/api/stations/following' + (force ? '?refresh=1' : ''))
        .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
        .then(function (x) {
          if (!x.ok || !x.d || x.d.error) {
            if (bulkStat) bulkStat.textContent = (x.d && x.d.error) || '读取关注列表失败';
            return;
          }
          bulk.loaded = true;
          bulk.list = x.d.list || [];
          bulkRender();
        })
        .catch(function () { if (bulkStat) bulkStat.textContent = '读取关注列表失败'; });
    }

    function bulkSet(card, on) {
      if (!card || card.getAttribute('data-added') === '1') return;
      var mid = card.getAttribute('data-bmid');
      if (!mid) return;
      if (on) bulk.sel[mid] = 1;
      else delete bulk.sel[mid];
      card.classList.toggle('sel', on);
      card.setAttribute('aria-pressed', on ? 'true' : 'false');
      bulkSync();
    }

    var bulkDrag = { on: false, mode: true };

    function bulkBind() {
      if (!bulkGrid || bulkGrid.getAttribute('data-bound') === '1') return;
      bulkGrid.setAttribute('data-bound', '1');
      bulkGrid.addEventListener('pointerdown', function (e) {
        var card = e.target.closest ? e.target.closest('.ob-bulk-card') : null;
        if (!card) return;
        e.preventDefault();
        bulkDrag.on = true;
        bulkDrag.mode = !card.classList.contains('sel');
        bulkSet(card, bulkDrag.mode);
      });
      bulkGrid.addEventListener('pointermove', function (e) {
        if (!bulkDrag.on) return;
        var el = document.elementFromPoint(e.clientX, e.clientY);
        var card = el && el.closest ? el.closest('.ob-bulk-card') : null;
        if (card) bulkSet(card, bulkDrag.mode);
      });
      window.addEventListener('pointerup', function () { bulkDrag.on = false; });
    }

    function renderCards(list) {
      if (!grid) return;
      grid.innerHTML = list.map(function (s) {
        var face = faceHtml(s.face, 'ob-face', s.name || s.id);
        return '<button type="button" class="ob-card" data-pick="' + esc(s.id) + '">'
          + face
          + '<span class="ob-name">' + esc(s.name || s.id) + '</span>'
          + (s.main ? '<span class="ob-main-tag">主站</span>' : '')
          + '</button>';
      }).join('')
        + '<button type="button" class="ob-card ob-add" id="ob-add">'
        + '<span class="plus">+</span><span class="ob-name">添加主播</span></button>';
      bindFaceFallback(grid);      // 头像取不到时换首字母，不留破图图标
    }

    renderCards(STATIONS || []);
    bulkBind();
    function openBulk() {
      if (!bulkBox) return;
      var wasHidden = bulkBox.hidden;
      form.hidden = false;              // 空态首屏表单还没展开，登录后直接展开
      bulkBox.hidden = false;
      form.classList.add('bulk-open');
      if (bulkTgl) bulkTgl.textContent = '收起关注列表';
      bulkLoad(wasHidden ? true : false);   // 刚登录 → 强制重读名单
    }
    if (bulkTgl && bulkBox) {
      bulkTgl.onclick = function () {
        if (!bulkBox.hidden) {
          bulkBox.hidden = true;
          form.classList.remove('bulk-open');
          bulkTgl.textContent = '从关注列表批量添加 →';
        } else {
          openBulk();
        }
      };
    }
    var obLoginBtn = document.getElementById('ob-login-open');
    if (obLoginBtn) obLoginBtn.onclick = function () { obLoginStart(openBulk); };
    if (bulkFilter) {
      bulkFilter.oninput = function () {
        bulk.filter = bulkFilter.value || '';
        bulkRender();
      };
    }
    if (bulkClear) {
      bulkClear.onclick = function () {
        bulk.sel = {};
        Array.prototype.forEach.call(bulkGrid.querySelectorAll('.ob-bulk-card.sel'), function (c) {
          c.classList.remove('sel');
          c.setAttribute('aria-pressed', 'false');
        });
        bulkSync();
      };
    }
    if (bulkAdd) {
      bulkAdd.onclick = function () {
        var mids = Object.keys(bulk.sel);
        if (!mids.length || bulk.busy) return;
        bulk.busy = true;
        bulkSync();
        if (bulkStat) bulkStat.textContent = '正在添加 ' + mids.length + ' 位…';
        /* 连资料一起发：关注列表里已经有昵称/头像/房间号，服务端不必再问 B 站。
           被限流（412）时这一手是「还能不能把直播间加进来」的关键。 */
        var people = bulk.list.filter(function (p0) {
          return bulk.sel[p0.mid];
        }).map(function (p0) {
          return { mid: p0.mid, uname: p0.uname || '', face: p0.face || '', room: p0.room || '' };
        });
        postJSON('/api/stations/bulk', { mids: mids, people: people }).then(function (d) {
          bulk.busy = false;
          if (d.error) {
            if (bulkStat) bulkStat.textContent = d.error;
            bulkSync();
            return;
          }
          var added = d.added || [];
          var skipped = d.skipped || [];
          var failed = d.failed || [];
          added.forEach(function (x) {
            var card = bulkGrid.querySelector('[data-bmid="' + x.mid + '"]');
            if (!card) return;
            card.classList.add('added');
            card.classList.remove('sel');
            card.setAttribute('data-added', '1');
            card.setAttribute('aria-disabled', 'true');
            var mark = card.querySelector('.mark');
            if (mark) mark.remove();
            if (!card.querySelector('.tag')) {
              var tag = document.createElement('span');
              tag.className = 'tag';
              tag.textContent = '已添加';
              card.appendChild(tag);
            }
          });
          bulk.sel = {};
          bulkSync();
          if (bulkStat) {
            bulkStat.textContent = '已添加 ' + added.length + ' 位'
              + (skipped.length ? '，跳过已在列表的 ' + skipped.length + ' 位' : '')
              + (failed.length ? '，失败 ' + failed.length + ' 位（'
                 + esc((failed[0] && failed[0].error) || '') + '）' : '');
          }
          return fetch('/api/stations').then(function (r) { return r.json(); })
            .then(function (dd) {
              if (dd && dd.stations) {
                STATIONS = dd.stations;
                renderCards(STATIONS);
              }
            });
        }).catch(function () {
          bulk.busy = false;
          bulkSync();
          if (bulkStat) bulkStat.textContent = '添加失败，请重试';
        });
      };
    }
    if (grid) {
      grid.addEventListener('click', function (e) {
        var t = e.target;
        if (t.closest && t.closest('.ob-add')) {
          form.hidden = !form.hidden;
          if (!form.hidden) input.focus();
          return;
        }
        var card = t.closest ? t.closest('[data-pick]') : null;
        if (card) pickStation(card.getAttribute('data-pick'));
      });
    }

    // 「直接进入」：这次不想选人的话，一键回到上次看的频道
    if (cont) {
      var cur = findStation(ST);
      if (cur) {
        cont.hidden = false;
        cont.textContent = '直接进入 · ' + (cur.name || cur.id);
        cont.onclick = function () { enter(); return false; };
      }
    }

    if (!empty) migrateAccents();     // 选择页也顺手补色（静默，保存后卡片墙重渲染）
  }

  /* 老数据补色：早期只填 UID 加进来的主播没有 accent，顶栏那排灯就一直是灰的。
     在后台按头像自动取色并静默保存（saveStationColor 复用设置页的接口，
     保存成功还会顺手刷新灯与主题色）。已有颜色的直接跳过 —— 最多跑一轮就收敛。 */
  function migrateAccents() {
    (STATIONS || []).forEach(function (s) {
      if (s.accent || !s.face || !s.mid || !s.id) return;
      accentFromImage('/api/img?u=' + b64url(s.face)).then(function (hex) {
        if (hex) saveStationColor(s.id, s.mid, hex);
      });
    });
  }

  /* 空态分流：有人就走正常流程，没人就停在引导页上。
     pageSetup 放在这里而不是 initMain 里 —— 服务靠页面心跳判断「网页是不是全关了」，
     引导页停留期间也得照常报到，否则会被判定成页面已关闭。 */

  /* ---------------------------------------------------------- 弹幕板（五面板）
     布局与交互对齐 Danmist（MIT，https://github.com/xShadowMoon/Danmist）：
     **弹幕 / SC / 点歌 / 礼物 / 观众**。数据由本机服务聚合（`/api/live/board`）：
     增量弹幕 + 五面板快照（SC、礼物合计、观众榜、舰长、统计、点歌队列）。
     点歌只做队列与审核，不放音 —— 不接网易云 / QQ 音乐，避免登录凭据与版权问题。
     ⚠️ 与 Danmist 一样是**单房间**工作台，不是多列监控墙。
     ⚠️ 面板里的时间、名字颜色、舰长/房管/粉丝牌徽章都按 B 站弹幕里的原字段画。 */
  var BD_ROOM_KEY = 'xl_board_room';
  var BD = {
    room: String(store.get(BD_ROOM_KEY, '') || ''),
    name: '', seq: 0, timer: 0, busy: false, err: '',
    dm: [], dmShown: 0,
    snap: { sc: [], gifts: [], viewers: [], enters: [], guards: [],
            stats: {}, songs: { items: [], cur: '' },
            hist: { sc: 0, live_start: 0 } },
    tab: { sc: 'all', song: 'wait', gift: 'all', vw: 'online' },
    filter: 'all', sender: null
  };
  var BD_MAX_DM = 400;

  function bdEl(id) { return document.getElementById(id); }

  function bdClock(t) {
    var d = new Date((t || 0) * 1000);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /* 金瓜子 1000 = ¥1；银瓜子（免费礼物）不计入金额 —— 与 Danmist 的口径一致 */
  function bdYuan(coin) {
    var y = (coin || 0) / 1000;
    if (y >= 1000) return '¥' + fmtNum(Math.round(y));
    return '¥' + y.toFixed(y < 10 ? 2 : 1);
  }

  function bdNote(t) { var n = bdEl('board-state'); if (n) n.textContent = t || ''; }

  function bdEmpty(text) { return '<div class="bd-empty">' + esc(text) + '</div>'; }

  /* ---------------- 顶部：房间与统计 ---------------- */
  function bdSyncHead() {
    var nm = bdEl('bd-room-name'), meta = bdEl('bd-room-meta'), open = bdEl('bd-open');
    if (nm) nm.textContent = BD.name || (BD.room ? ('房间 ' + BD.room) : '未选择直播间');
    if (meta) {
      /* 认不出主播名时标题本身已经是「房间 1455691」，副标题再写一遍就是
         两行一模一样的字（实测截图里就是这样）。这种情况副标题改成操作提示。 */
      if (!BD.room) meta.textContent = '点这里选一个直播间';
      else if (BD.name) meta.textContent = '房间 ' + BD.room + (BD.err ? ' · ' + BD.err : '');
      else meta.textContent = BD.err || '点这里换一个直播间';
    }
    if (open) {
      if (BD.room) {
        open.href = 'https://live.bilibili.com/' + BD.room;
        open.hidden = false;
      } else {
        open.hidden = true;
      }
    }
  }

  function bdSyncStats() {
    var s = BD.snap.stats || {};
    var set = function (id, v) { var e = bdEl(id); if (e) e.textContent = v; };
    set('bd-online', s.online ? fmtNum(s.online) : '—');
    set('bd-watched', s.watched ? fmtNum(s.watched) : '—');
    set('bd-dm-n', s.danmaku ? fmtNum(s.danmaku) : '0');
    set('bd-sc-n', (BD.snap.sc.length ? BD.snap.sc.length : 0) + ' 条');
    set('bd-gift-n', bdYuan(s.gift_coin || 0));
  }

  /* ---------------- 面板 1：弹幕 ---------------- */
  function bdDmBadges(it) {
    var out = '';
    if (it.guard === 1) out += '<i class="bd-bd t1">总督</i>';
    else if (it.guard === 2) out += '<i class="bd-bd t2">提督</i>';
    else if (it.guard === 3) out += '<i class="bd-bd t3">舰长</i>';
    if (it.admin) out += '<i class="bd-bd adm">房管</i>';
    if (it.medal && it.medal.level) {
      out += '<i class="bd-bd med" title="' + esc(it.medal.name || '') + '">'
        + '<em>' + esc(it.medal.name || '') + '</em>' + it.medal.level + '</i>';
    }
    return out;
  }

  function bdDmRow(it) {
    var row = document.createElement('div');
    row.className = 'bd-line' + (it.admin ? ' admin' : '');
    row.innerHTML = '<time>' + bdClock(it.t) + '</time>' + bdDmBadges(it)
      + '<span class="bd-nm" style="color:hsl(' + ((it.uid || 0) % 360) + ',70%,72%)">'
      + esc(it.uname || '') + '：</span>';
    if (it.emoticon && it.emoticon.url) {
      var im = document.createElement('img');
      im.className = 'bd-em';
      im.src = dynImg(it.emoticon.url);
      im.alt = it.text || '表情';
      im.loading = 'lazy';
      row.appendChild(im);
    } else {
      var tx = document.createElement('span');
      tx.className = 'bd-tx';
      tx.textContent = it.text || '';
      row.appendChild(tx);
    }
    return row;
  }

  function bdDmMatch(it) {
    if (BD.filter === 'guard') return it.guard > 0;
    if (BD.filter === 'medal') return !!(it.medal && it.medal.level);
    return true;
  }

  function bdRenderDm() {
    var list = bdEl('bd-dm-list');
    if (!list) return;
    var shown = BD.dm.filter(bdDmMatch);
    var cnt = bdEl('bd-dm-count');
    if (cnt) cnt.textContent = String(shown.length);
    /* 增量追加：每 1.2 秒整块重建 400 行会明显掉帧，也会打断滚动位置。
       过滤条件变化、或缓冲被裁剪过，就整块重画。 */
    if (BD.dmShown > shown.length) { list.innerHTML = ''; BD.dmShown = 0; }
    if (!shown.length) {
      if (!list.querySelector('.bd-empty')) list.innerHTML = bdEmpty(BD.room ? '还没有弹幕，等一会儿…' : '先选一个直播间');
      BD.dmShown = 0;
      return;
    }
    if (BD.dmShown === 0 || (BD.dmShown === shown.length && !list.querySelector('.bd-line'))) {
      list.innerHTML = '';
    }
    var near = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    var frag = document.createDocumentFragment();
    shown.slice(BD.dmShown).forEach(function (it) { frag.appendChild(bdDmRow(it)); });
    list.appendChild(frag);
    BD.dmShown = shown.length;
    while (list.children.length > 260) list.removeChild(list.firstChild);
    if (near || BD.dmShown <= 3) list.scrollTop = list.scrollHeight;
  }

  /* ---------------- 面板 2：SC ---------------- */
  function bdScRow(x) {
    var row = document.createElement('div');
    row.className = 'bd-item bd-scx' + (x.read ? ' read' : '') + (x.price >= 100 ? ' big' : '');
    row.innerHTML = '<span class="bd-av">' + faceHtml(x.face, 'bd-av-img', x.uname || '') + '</span>'
      + '<div class="bd-item-b">'
      + '<div class="bd-item-h"><b>' + esc(x.uname || '') + '</b>'
      + '<i class="bd-price">¥' + (x.price || 0) + '</i>'
      + '<time>' + bdClock(x.t) + '</time>'
      + '<button class="bd-mini" type="button" data-sc-read="' + esc(x.id) + '"'
      + (x.read ? ' disabled' : '') + '>' + (x.read ? '已读' : '标已读') + '</button></div>'
      + '<p>' + esc(x.text || '') + '</p></div>';
    return row;
  }

  function bdRenderSc() {
    var list = bdEl('bd-sc-list');
    if (!list) return;
    var all = BD.snap.sc || [];
    var unread = all.filter(function (x) { return !x.read; });
    var cnt = bdEl('bd-sc-count');
    if (cnt) cnt.textContent = all.length + ' 条' + (unread.length ? ' · 未读 ' + unread.length : '');
    var shown = BD.tab.sc === 'unread' ? unread : all;
    if (!shown.length) {
      var loading = (BD.snap.hist || {}).loading;
      list.innerHTML = bdEmpty(BD.tab.sc === 'unread' ? '没有未读 SC'
        : (loading ? '正在回溯本场 SC…' : '还没有 SC'));
      return;
    }
    list.innerHTML = '';
    // 历史快照（最多回溯 100 条）与实时事件合并在一起，这里标明来源，避免误以为是全部
    if ((BD.snap.hist || {}).sc) {
      var n0 = document.createElement('div');
      n0.className = 'bd-note';
      n0.textContent = '含本场历史 SC（B 站快照最多回溯 100 条）';
      list.appendChild(n0);
    }
    // 与 Danmist 一致：按时间正序，新的在下面。
    // 不截断：后端最多留 200 条，这里再切 60 会把「本场早期」的 SC 藏掉。
    shown.forEach(function (x) { list.appendChild(bdScRow(x)); });
    bindFaceFallback(list);
    list.scrollTop = list.scrollHeight;
  }

  /* ---------------- 面板 3：点歌 ---------------- */
  var BD_SONG_LABEL = { wait: '待审核', queued: '已通过', playing: '播放中',
                        played: '已播', skipped: '已跳过' };

  function bdSongRow(x, i) {
    var row = document.createElement('div');
    row.className = 'bd-item bd-songx' + (x.state === 'playing' ? ' playing' : '');
    row.innerHTML = '<span class="bd-rank">' + (i + 1) + '</span>'
      + '<div class="bd-item-b"><div class="bd-item-h"><b>' + esc(x.song || '') + '</b>'
      + '<i class="bd-chip-s">' + (BD_SONG_LABEL[x.state] || x.state) + '</i></div>'
      + '<div class="bd-item-sub">' + esc(x.name || '') + ' · ' + bdClock(x.t) + '</div></div>'
      + '<span class="bd-song-btns">'
      + (x.state === 'wait' ? '<button class="bd-mini ok" type="button" data-song-ok="' + esc(x.id) + '" title="通过">✓</button>' : '')
      + (x.state !== 'played' && x.state !== 'skipped'
          ? '<button class="bd-mini del" type="button" data-song-skip="' + esc(x.id) + '" title="跳过 / 移除">×</button>' : '')
      + '</span>';
    return row;
  }

  function bdRenderSong() {
    var list = bdEl('bd-song-list');
    if (!list) return;
    var sg = BD.snap.songs || { items: [], cur: '' };
    var items = sg.items || [];
    var wait = items.filter(function (x) { return x.state === 'wait' || x.state === 'queued' || x.state === 'playing'; });
    var done = items.filter(function (x) { return x.state === 'played' || x.state === 'skipped'; });
    var cnt = bdEl('bd-song-count');
    if (cnt) cnt.textContent = wait.length + ' 首待播';
    var shown = BD.tab.song === 'done' ? done : wait;
    if (!shown.length) {
      list.innerHTML = bdEmpty(BD.tab.song === 'done'
        ? '还没有播过的点歌' : '观众发「点歌 歌名」就会排到这里');
      return;
    }
    list.innerHTML = '';
    var base = BD.tab.song === 'done' ? 0 : 0;
    shown.forEach(function (x, i) { list.appendChild(bdSongRow(x, base + i)); });
  }

  /* ---------------- 面板 4：礼物 ---------------- */
  function bdGiftRow(x) {
    var row = document.createElement('div');
    row.className = 'bd-item';
    /* 名册补进来的舰长没有金额、也没有「本场什么时候上的舰」：
       不能拿 0 画成 ¥0.00、拿 t=0 画成 08:00（那是假数据）。 */
    var money = !x.coin ? '—' : (x.coin_type === 'gold' ? bdYuan(x.coin) : '免费');
    var when = x.t ? bdClock(x.t) : '在册';
    row.innerHTML = '<span class="bd-av">' + faceHtml(x.face, 'bd-av-img', x.uname || '') + '</span>'
      + '<div class="bd-item-b"><div class="bd-item-h"><b>' + esc(x.uname || '') + '</b>'
      + '<i class="bd-price">' + money + '</i><time>' + when + '</time></div>'
      + '<div class="bd-item-sub">' + esc(x.gift || '') + ' × ' + (x.num || 1) + '</div></div>';
    return row;
  }

  function bdRenderGift() {
    var list = bdEl('bd-gift-list');
    if (!list) return;
    var gifts = BD.snap.gifts || [];
    var guards = BD.snap.guards || [];
    var total = bdEl('bd-gift-total');
    var s = BD.snap.stats || {};
    if (total) total.textContent = bdYuan(s.gift_coin || 0);
    /* 舰长名册（src=list）是「当前在舰的人」，不是本场发生的事件：
       只在「上舰」页签里列，不混进「全部」，否则上百位老舰长会把本场礼物挤没。 */
    var guardRow = function (g) {
      return { uid: g.uid, uname: g.uname, face: g.face || '',
               gift: g.level === 1 ? '总督' : (g.level === 2 ? '提督' : '舰长'),
               num: g.num || 1, coin: g.price || 0, coin_type: 'gold', t: g.t || 0 };
    };
    var rows;
    if (BD.tab.gift === 'guard') {
      rows = guards.map(guardRow).reverse();
    } else if (BD.tab.gift === 'gift') {
      rows = gifts;
    } else {
      rows = gifts.concat(guards.filter(function (g) { return g.src !== 'list'; })
        .map(guardRow))
        .sort(function (a, b) { return (b.t || 0) - (a.t || 0); });
    }
    if (!rows.length) {
      list.innerHTML = bdEmpty('还没有礼物（自打开本页起统计）');
      return;
    }
    list.innerHTML = '';
    rows.slice(0, 60).forEach(function (x) { list.appendChild(bdGiftRow(x)); });
    bindFaceFallback(list);
  }

  /* ---------------- 面板 5：观众 ---------------- */
  function bdVwRow(x, i, kind) {
    var row = document.createElement('div');
    row.className = 'bd-item bd-vwx';
    var sub = kind === 'guard'
      ? ((x.level === 1 ? '总督' : (x.level === 2 ? '提督' : '舰长'))
         + ' · ' + (x.t ? bdClock(x.t) : '在册'))
      : (kind === 'enter'
          ? (x.follow ? '关注了主播' : '进入直播间') + ' · ' + bdClock(x.t)
          : (x.score ? '活跃 ' + fmtNum(x.score) : ''));
    row.innerHTML = '<span class="bd-rank">' + (i + 1) + '</span>'
      + '<span class="bd-av sm">' + faceHtml(x.face, 'bd-av-img', x.uname || '') + '</span>'
      + '<div class="bd-item-b"><div class="bd-item-h"><b>' + esc(x.uname || '') + '</b>'
      + (x.guard && kind === 'online' ? '<i class="bd-bd t3">舰</i>' : '') + '</div>'
      + '<div class="bd-item-sub">' + esc(sub) + '</div></div>';
    return row;
  }

  function bdRenderVw() {
    var list = bdEl('bd-vw-list');
    if (!list) return;
    var snap = BD.snap;
    var cnt = bdEl('bd-vw-count');
    var rows = [];
    var kind = BD.tab.vw;
    if (kind === 'online') {
      rows = (snap.viewers || []).slice(0, 60);
      if (cnt) cnt.textContent = '在线 ' + ((snap.stats || {}).online
        ? fmtNum(snap.stats.online) : (rows.length || '—'));
    } else if (kind === 'enter') {
      var seen = {};
      rows = (snap.enters || []).slice().reverse().filter(function (x) {
        var k = x.uid || x.uname;
        if (seen[k]) return false;
        seen[k] = 1;
        return true;
      }).slice(0, 60);
      if (cnt) cnt.textContent = (snap.enters || []).length + ' 次';
    } else {
      rows = (snap.guards || []).slice().reverse();
      if (cnt) cnt.textContent = rows.length + ' 位';
    }
    if (!rows.length) {
      var hist0 = snap.hist || {};
      list.innerHTML = bdEmpty(kind === 'online' ? '还没有观众榜（B 站要等几分钟）'
        : (kind === 'enter' ? '还没有进出记录'
           : (hist0.loading ? '正在读取舰长名册…' : '还没有舰长')));
      return;
    }
    list.innerHTML = '';
    rows.forEach(function (x, i) { list.appendChild(bdVwRow(x, i, kind)); });
    bindFaceFallback(list);
  }

  function bdRenderAll() {
    bdSyncHead();
    bdSyncStats();
    bdRenderDm();
    bdRenderSc();
    bdRenderSong();
    bdRenderGift();
    bdRenderVw();
  }

  /* ---------------- 轮询 ---------------- */
  function bdApply(d) {
    BD.seq = d.seq || BD.seq;
    var s = d.snap || {};
    BD.snap = {
      sc: s.sc || [], gifts: s.gifts || [], viewers: s.viewers || [],
      enters: s.enters || [], guards: s.guards || [],
      stats: s.stats || {}, songs: s.songs || { items: [], cur: '' },
      hist: s.hist || { sc: 0, live_start: 0 }
    };
    (d.items || []).forEach(function (x) {
      var it = x && x.item;
      if (it && it.type === 'danmaku') BD.dm.push(it);
    });
    if (BD.dm.length > BD_MAX_DM) BD.dm = BD.dm.slice(-BD_MAX_DM);
    var st = d.state || {};
    if (st.error) bdNote('弹幕连接异常：' + st.error + '（正在重试）');
    else if (st.running) bdNote(BD.name ? ('已连接 · ' + BD.name) : '已连接');
    else bdNote('连接中…');
    bdRenderAll();
  }

  function bdPoll() {
    if (state.view !== 'board' || !BD.room || BD.busy) return;
    BD.busy = true;
    fetch('/api/live/board?room=' + encodeURIComponent(BD.room) + '&since=' + BD.seq)
      .then(function (r) { return r.json().then(function (j) { return { code: r.status, j: j }; }); })
      .then(function (res) {
        if (state.view !== 'board') return;
        if (res.code !== 200 || !res.j || res.j.error) {
          BD.err = (res.j && res.j.error) || ('HTTP ' + res.code);
          bdNote('弹幕连接失败：' + BD.err + '（会自动重试）');
        } else {
          BD.err = '';
          bdApply(res.j);
        }
      })
      .catch(function () {
        if (state.view !== 'board') return;
        BD.err = '本机服务无响应';
        bdNote('本机服务无响应，正在重试…');
      })
      .then(function () {
        BD.busy = false;
        if (state.view !== 'board' || !BD.room) return;
        if (BD.timer) clearTimeout(BD.timer);
        BD.timer = setTimeout(bdPoll, BD.err ? 5000 : 2000);
      });
  }

  /* ---------------- 选房间 ---------------- */
  function bdPickRow(x, kind) {
    return '<button class="bd-pick" type="button" data-bd-room="' + esc(x.room) + '"'
      + ' data-bd-name="' + esc(x.name || '') + '">'
      + '<span class="bd-av sm">' + faceHtml(x.face, 'bd-av-img', x.name || '') + '</span>'
      + '<b>' + esc(x.name || ('房间 ' + x.room)) + '</b>'
      + '<em>' + esc(kind) + '</em></button>';
  }

  function bdRenderPick() {
    var pop = bdEl('bd-room-pop');
    if (!pop) return;
    pop.innerHTML = '<div class="bd-pick-top">'
      + '<input id="bd-pick-input" maxlength="200" placeholder="房间号 / 直播间链接 / b23.tv 短链">'
      + '<button class="btn small primary" id="bd-pick-add" type="button">打开</button></div>'
      + '<div class="bd-pick-list" id="bd-pick-list">' + bdEmpty('正在读名单…') + '</div>';
    var box = bdEl('bd-pick-list');
    Promise.all([
      fetch('/api/stations').then(function (r) { return r.json(); }).catch(function () { return {}; }),
      fetch('/api/following/live').then(function (r) { return r.json(); }).catch(function () { return {}; })
    ]).then(function (res) {
      if (!box || pop.hidden) return;
      var st = ((res[0] && res[0].stations) || []).map(function (s) {
        return { room: String(s.room || ''), name: s.name || s.short || s.id, face: s.face || '' };
      }).filter(function (x) { return /^\d+$/.test(x.room); });
      var fo = ((res[1] && res[1].list) || []).map(function (s) {
        return { room: String(s.room || ''), name: s.uname || '', face: s.face || '' };
      }).filter(function (x) { return /^\d+$/.test(x.room); });
      var html = '';
      if (st.length) {
        html += '<div class="bd-pick-h">我的板块</div>'
          + st.map(function (x) { return bdPickRow(x, '我的板块'); }).join('');
      }
      if (fo.length) {
        html += '<div class="bd-pick-h">关注在播</div>'
          + fo.map(function (x) { return bdPickRow(x, '关注'); }).join('');
      }
      box.innerHTML = html || bdEmpty('没有可选的直播间：先在上面填房间号或链接');
      bindFaceFallback(box);
    });
  }

  function bdSelect(room, name) {
    room = String(room || '').trim();
    if (!/^\d+$/.test(room)) { bdNote('房间号不合法'); return; }
    var prev = BD.room;
    BD.room = room;
    BD.name = name || '';
    BD.seq = 0;
    BD.dm = [];
    BD.dmShown = 0;
    BD.err = '';
    BD.snap = { sc: [], gifts: [], viewers: [], enters: [], guards: [],
                stats: {}, songs: { items: [], cur: '' },
                hist: { sc: 0, live_start: 0 } };
    store.set(BD_ROOM_KEY, BD.room);
    if (prev && prev !== room) {
      fetch('/api/live/chat/stop?room=' + encodeURIComponent(prev)).catch(function () {});
    }
    var pop = bdEl('bd-room-pop');
    if (pop) pop.hidden = true;
    var btn = bdEl('bd-room-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    bdSyncHead();
    bdRenderAll();
    bdNote('正在连接 ' + (name || ('房间 ' + room)) + ' …');
    if (BD.timer) { clearTimeout(BD.timer); BD.timer = 0; }
    bdPoll();
    if (BD.sender) BD.sender.refreshQuick();
  }

  /* ---------------- 动作：SC 已读 / 点歌 ---------------- */
  function bdScRead(id) {
    if (!BD.room) return;
    postJSON('/api/live/board/read', { room: BD.room, ids: [id] }).then(function (d) {
      if (d && d.sc) { BD.snap.sc = d.sc; bdRenderSc(); bdSyncStats(); }
    }).catch(function () { /* 下一次轮询会同步回来 */ });
  }

  function bdSongAct(act, id) {
    if (!BD.room) return;
    postJSON('/api/live/song', { room: BD.room, act: act, id: id || '' }).then(function (d) {
      if (d && d.songs) { BD.snap.songs = d.songs; bdRenderSong(); }
      else if (d && d.error) bdNote('点歌操作失败：' + d.error);
    }).catch(function () { bdNote('点歌操作失败：本机服务无响应'); });
  }

  /* ---------------- 进入 / 离开 ---------------- */
  function renderBoard() {
    bindBoard();
    bdSyncHead();
    bdRenderAll();
    if (!BD.room) {
      bdNote('选一个直播间开始');
      return;
    }
    BD.seq = 0;
    BD.dm = [];
    BD.dmShown = 0;
    if (BD.timer) { clearTimeout(BD.timer); BD.timer = 0; }
    bdNote('正在连接…');
    bdPoll();
  }

  function stopBoard() {
    if (BD.timer) { clearTimeout(BD.timer); BD.timer = 0; }
    if (BD.room) {
      fetch('/api/live/chat/stop?room=' + encodeURIComponent(BD.room)).catch(function () {});
    }
  }

  function bindBoard() {
    if (!BD.sender) {
      BD.sender = makeChatSender(bdEl('bd-sender'), {
        room: function () { return BD.room; },
        label: '发条弹幕，30 字内'
      });
    }
    var wrap = bdEl('bd-grid');
    if (!wrap || wrap.getAttribute('data-bound') === '1') return;
    wrap.setAttribute('data-bound', '1');

    /* 房间下拉 */
    var rbtn = bdEl('bd-room-btn');
    var rpop = bdEl('bd-room-pop');
    if (rbtn && rpop) {
      rbtn.addEventListener('click', function (e) {
        e.stopPropagation();
        var open = rpop.hidden;
        rpop.hidden = !open;
        rbtn.setAttribute('aria-expanded', open ? 'true' : 'false');
        if (open) bdRenderPick();
      });
      document.addEventListener('click', function (e) {
        if (rpop.hidden) return;
        if (e.target && (rpop.contains(e.target) || rbtn.contains(e.target))) return;
        rpop.hidden = true;
        rbtn.setAttribute('aria-expanded', 'false');
      });
      rpop.addEventListener('click', function (e) {
        var add = e.target.closest ? e.target.closest('#bd-pick-add') : null;
        if (add) {
          var inp = bdEl('bd-pick-input');
          var text = inp ? inp.value.trim() : '';
          if (!text) return;
          bdNote('正在解析「' + text.slice(0, 30) + '」…');
          fetch('/api/live/resolve?input=' + encodeURIComponent(text))
            .then(function (r) { return r.json(); })
            .then(function (d) {
              if (!d || d.error || !d.room) { bdNote('没解析出直播间：' + ((d && d.error) || '检查房间号')); return; }
              bdSelect(d.room, d.uname || '');
            })
            .catch(function () { bdNote('解析失败：本机服务无响应'); });
          return;
        }
        var pick = e.target.closest ? e.target.closest('[data-bd-room]') : null;
        if (pick) bdSelect(pick.getAttribute('data-bd-room'), pick.getAttribute('data-bd-name'));
      });
      rpop.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && e.target && e.target.id === 'bd-pick-input') {
          var add2 = bdEl('bd-pick-add');
          if (add2) add2.click();
        }
      });
    }

    /* 过滤与页签 */
    var f = bdEl('bd-dm-filter');
    if (f) f.addEventListener('change', function () {
      BD.filter = f.value;
      BD.dmShown = 0;
      var list = bdEl('bd-dm-list');
      if (list) list.innerHTML = '';
      bdRenderDm();
    });
    [['bd-sc-tabs', 'sc'], ['bd-song-tabs', 'song'],
     ['bd-gift-tabs', 'gift'], ['bd-vw-tabs', 'vw']].forEach(function (pair) {
      var box = bdEl(pair[0]);
      if (!box) return;
      box.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('[data-t]') : null;
        if (!b) return;
        BD.tab[pair[1]] = b.getAttribute('data-t');
        Array.prototype.forEach.call(box.querySelectorAll('[data-t]'), function (x) {
          x.classList.toggle('on', x === b);
        });
        if (pair[1] === 'sc') bdRenderSc();
        if (pair[1] === 'song') bdRenderSong();
        if (pair[1] === 'gift') bdRenderGift();
        if (pair[1] === 'vw') bdRenderVw();
      });
    });

    /* SC / 点歌的行内动作（委托） */
    var scList = bdEl('bd-sc-list');
    if (scList) scList.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-sc-read]') : null;
      if (b) bdScRead(b.getAttribute('data-sc-read'));
    });
    var songList = bdEl('bd-song-list');
    if (songList) songList.addEventListener('click', function (e) {
      var ok = e.target.closest ? e.target.closest('[data-song-ok]') : null;
      if (ok) { bdSongAct('ok', ok.getAttribute('data-song-ok')); return; }
      var sk = e.target.closest ? e.target.closest('[data-song-skip]') : null;
      if (sk) bdSongAct('skip', sk.getAttribute('data-song-skip'));
    });
    var readAll = bdEl('bd-sc-read');
    if (readAll) readAll.addEventListener('click', function () {
      if (!BD.room) return;
      postJSON('/api/live/board/read', { room: BD.room, all: true }).then(function (d) {
        if (d && d.sc) { BD.snap.sc = d.sc; bdRenderSc(); bdSyncStats(); }
      }).catch(function () { bdNote('标记失败：本机服务无响应'); });
    });
    var clear = bdEl('bd-song-clear');
    if (clear) clear.addEventListener('click', function () { bdSongAct('clear'); });
    var next = bdEl('bd-song-next');
    if (next) next.addEventListener('click', function () { bdSongAct('next'); });
  }

  /* ---------------------------------------------------------- 版本更新
     启动只检查、只提示；偏好存本机浏览器。所有下载/替换都必须由用户点
     「立即更新」触发。snooze: 0=未抑制 / 时间戳=到点前不弹 / -1=永久不弹。 */
  var UPD_KEY = 'xl_update_snooze';
  var updInfo = null;
  var updBusy = false;
  var updBusyAt = 0;         // 「立即更新」卡住的时间戳，见 updDownload 的超时自愈

  function updSnooze(v) {
    try {
      if (v === undefined) return Number(localStorage.getItem(UPD_KEY) || 0);
      if (v) localStorage.setItem(UPD_KEY, String(v));
      else {
        localStorage.removeItem(UPD_KEY);
        // 「恢复更新提示」要连本会话的「稍后」一起清掉，否则点了恢复仍不弹
        try { sessionStorage.removeItem(UPD_DISMISS_KEY); } catch (e) { /* 隐私模式 */ }
      }
    } catch (e) { /* 隐私模式：不存偏好，本次会话仍生效 */ }
    return 0;
  }
  function updSuppressed() {
    var v = updSnooze();
    return v === -1 || (v > 0 && Date.now() < v);
  }
  /* 提示偏好：开启 / 已暂停（到点自动恢复）/ 已关闭。设置页要能看见并恢复，
     否则点了「永久不再提示」就再也找不到回来的路。 */
  function updRenderPrefs() {
    var el0 = document.getElementById('update-pref');
    var row = document.getElementById('update-pref-row');
    var v = updSnooze();
    var txt;
    if (v === -1) txt = '更新提示：已关闭（启动时不再提示；手动「检查更新」照常出结果）。';
    else if (v > 0 && Date.now() < v) {
      var d = new Date(v);
      txt = '更新提示：已暂停，' + (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 '
        + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
        + ' 之后恢复。';
    } else txt = '更新提示：开启（启动时检查到新版会弹提示）。';
    if (el0) el0.textContent = txt;
    var never = document.getElementById('btn-update-never');
    var reset = document.getElementById('btn-update-reset');
    if (never) never.hidden = (v === -1);
    if (reset) reset.hidden = !(v === -1 || v > 0);
    var a = document.getElementById('about-upd-pref');
    var ar = document.getElementById('about-upd-reset');
    if (a) a.textContent = txt;
    if (ar) ar.hidden = !(v === -1 || v > 0);
  }

  /* 设置页一打开就该看见「当前版本是多少」，而不是一条破折号等用户点检查。
     走 /api/ping（纯本地、不问 B 站），不触发任何网络检查。 */
  function updFillVersion() {
    fetch('/api/ping').then(function (r) { return r.json(); }).then(function (d) {
      var v = d && d.version;
      var e = document.getElementById('update-state');
      if (v && e && e.textContent.indexOf('当前版本：—') === 0) {
        e.textContent = '当前版本：v' + v + '。可手动检查是否有新版。';
      }
      var av = document.getElementById('about-ver');
      if (v && av) av.textContent = 'v' + v;
    }).catch(function () { /* 服务不在时保持占位文案 */ });
  }

  /* 红点挂在「关于」标签上：那里是软件版本与更新入口。绝对定位，不占顶栏宽度。
     用户选了「24 小时内 / 永久不再提示」就不再挂红点 —— 那是另一种形式的提示。 */
  function updMarkNew(d) {
    var tab = document.querySelector('.tb-tabs .tab[data-view="about"]');
    if (!tab) return;
    var on = !!(d && d.available) && !updSuppressed();
    tab.classList.toggle('has-new', on);
    tab.title = on ? ('发现新版本 v' + d.latest + '（在「关于」页可立即更新）') : '';
  }

  function updSetState(t) {
    var e = document.getElementById('update-state');
    if (e) e.textContent = t;
  }
  function updProgress(t) {
    var e = document.getElementById('update-progress');
    if (!e) return;
    e.hidden = !t;
    e.textContent = t || '';
  }
  function updHide() {
    var m = document.getElementById('upd-mask');
    if (m) m.hidden = true;
  }
  /* 「稍后」的作用域是**本会话 + 本版本**：sessionStorage 关掉标签页就清，
     下次启动同一版本仍会提示；手动检查更新不受它影响。 */
  var UPD_DISMISS_KEY = 'xl_upd_dismissed';

  function updDismissedInSession(v) {
    try { return !!v && sessionStorage.getItem(UPD_DISMISS_KEY) === String(v); }
    catch (e) { return false; }
  }
  function updDismissInSession(v) {
    try {
      if (v) sessionStorage.setItem(UPD_DISMISS_KEY, String(v));
    } catch (e) { /* 隐私模式：本次页面仍按「不重复弹」处理不了，但不影响其它逻辑 */ }
  }

  function updFmtDate(s) {
    var d = new Date(s);
    if (!s || isNaN(d.getTime())) return String(s || '').slice(0, 16);
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
      + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* Release 正文是 Markdown。这里只认标题、列表、**粗体**、`代码`，
     先 esc 再套标签 —— 不能让上游 HTML 直接进 DOM。 */
  function updNotesHtml(text) {
    var out = [], list = [];
    function flush() {
      if (list.length) { out.push('<ul>' + list.join('') + '</ul>'); list = []; }
    }
    function inline(s) {
      return esc(s).replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
        .replace(/`([^`]+)`/g, '<code>$1</code>');
    }
    String(text).replace(/\r\n?/g, '\n').split('\n').slice(0, 300).forEach(function (raw) {
      var line = raw.replace(/\s+$/, '');
      if (!line.trim()) { flush(); return; }
      var h = line.match(/^\s*#{1,4}\s+(.*)$/);
      if (h) { flush(); out.push('<p class="upd-h3">' + inline(h[1]) + '</p>'); return; }
      var li = line.match(/^\s*[-*+]\s+(.*)$/);
      if (li) { list.push('<li>' + inline(li[1]) + '</li>'); return; }
      flush();
      out.push('<p>' + inline(line) + '</p>');
    });
    flush();
    return out.join('');
  }

  function updRenderAnnounce(d) {
    var v = document.getElementById('upd-ver');
    if (v) v.textContent = 'v' + d.latest;
    var cur = document.getElementById('upd-cur');
    if (cur) cur.textContent = '当前 v' + (d.current || '—') + ' → v' + d.latest;
    var pub = document.getElementById('upd-pub');
    if (pub) {
      pub.textContent = d.published
        ? ('发布于 ' + updFmtDate(d.published))
        : '发布时间未提供';
    }
    var notes = document.getElementById('upd-notes');
    if (notes) {
      var txt = String(d.notes || '').trim();
      notes.innerHTML = txt
        ? updNotesHtml(txt)
        : '<p class="upd-empty">公告内容加载失败：版本信息已经取到，但更新说明暂时拿不到。'
          + '可以照常「立即更新」，或打开「查看完整公告」。</p>';
      notes.scrollTop = 0;
    }
  }

  function updShow(d, force) {
    /* force=true 只用于用户主动点「检查更新 / 更新」：
       「稍后」「24 小时内」「永久」抑制的是启动时的**自动弹出**，不拦手动请求。 */
    if (!d || !d.available) return;
    /* 忙碌中不重复弹（会打断正在下载的进度）；但忙碌超过 2 分钟就当它已经失效 ——
       否则一次下载异常会把「更新」这条路永久堵死（按钮点了没反应）。 */
    if (updBusy && Date.now() - updBusyAt < 120000) return;
    if (updBusy) updBusy = false;
    if (!force && (updSuppressed() || updDismissedInSession(d.latest))) return;
    var m = document.getElementById('upd-mask');
    if (!m) return;
    /* 重复触发：同一个版本已经在展示就只刷新内容，不重置状态、也不重复叠层 */
    if (!m.hidden && updInfo && updInfo.latest === d.latest) {
      updInfo = d;
      updRenderAnnounce(d);
      return;
    }
    updInfo = d;
    updRenderAnnounce(d);
    var st = document.getElementById('upd-state');
    if (st) st.textContent = '';
    var pg = document.getElementById('upd-page');
    if (pg) pg.hidden = true;         // 新一轮提示：先把上一轮的「打开下载页」收起来
    m.hidden = false;
  }

  function updCheck(manual) {
    if (updBusy && Date.now() - updBusyAt < 120000) return Promise.resolve(null);
    updBusy = true;
    updBusyAt = Date.now();
    if (manual) updSetState('正在检查更新…');
    return fetch('/api/update/check').then(function (r) { return r.json(); }).then(function (d) {
      updBusy = false;
      if (!d || !d.ok) {
        if (manual) updSetState('检查失败：' + ((d && d.error) || '网络不可达'));
        return null;
      }
      updMarkNew(d);
      if (d.available) {
        updSetState('发现新版本 v' + d.latest + '。');
        if (manual) updShow(d, true);
        else updShow(d, false);
      } else {
        // 没有新版：把可能还开着的公告收掉，避免停在过期的提示上
        updHide();
        if (manual) {
          /* 用 current 而不是 GitHub 上的 latest：本地试装包可能比已发布版本还新，
             那时说「已是最新（v 旧版本号）」会让人以为检查错了。 */
          updSetState('已是最新版本（当前 v' + (d.current || d.latest) + '）。');
        }
      }
      return d;
    }).catch(function () {
      updBusy = false;
      if (manual) updSetState('检查失败：网络不可达');
      return null;
    });
  }

  function updDownload() {
    /* ⚠️ 两个「按钮点了没反应」的成因（用户 2026-11-28 反馈「更新按钮无法点击」）：
       ① 上一次下载失败后 updBusy 卡在 true（例如状态轮询那个 fetch 挂了），
          后续点击全部走这里的第一行直接 return —— 看起来就是按钮坏了；
       ② 下载本身挂了（证书校验失败等），失败文案里写着「可打开下载页手动更新」，
          而弹窗里根本没有那个入口，用户只能自己去翻 Release 页。
       所以：忙碌超 2 分钟视为失效可重试，失败时把「打开下载页」按钮亮出来。 */
    if (!updInfo) return;
    if (updBusy && Date.now() - updBusyAt < 120000) return;
    updBusy = true;
    updBusyAt = Date.now();
    var s = document.getElementById('upd-state');
    if (s) s.textContent = '正在下载 v' + updInfo.latest + '…';
    fetch('/api/update/download', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({version: updInfo.latest, url: updInfo.url,
                            size: updInfo.size, sha256: updInfo.sha256})
    }).then(function (r) { return r.json(); }).then(function (d) {
      if (!d.ok) {
        updFail('下载失败：' + (d.error || '未知错误'));
        return;
      }
      var t0 = Date.now();
      var timer = setInterval(function () {
        fetch('/api/update/status').then(function (r) { return r.json(); }).then(function (st) {
          if (st.stage === 'downloading') {
            if (s) s.textContent = '正在下载 v' + updInfo.latest + '… ' + (st.pct || 0) + '%';
          } else if (st.stage === 'done') {
            clearInterval(timer);
            if (s) s.textContent = '下载完成，正在替换并重启…';
            fetch('/api/update/apply', {method: 'POST'}).then(function (r) { return r.json(); })
              .then(function (a) {
                if (!a.ok) updFail('无法自动替换：' + (a.error || '未知错误'));
              }).catch(function () {
                updFail('替换失败');
              });
          } else if (st.stage === 'error' || st.stage === 'applying') {
            clearInterval(timer);
            if (st.stage === 'error') {
              updFail('下载失败：' + (st.error || '未知错误'));
            } else {
              updBusy = false;
              if (s) s.textContent = '正在替换并重启…';
            }
          }
          if (Date.now() - t0 > 600000) {
            clearInterval(timer);
            updFail('下载超时');
          }
        }).catch(function () { /* 服务可能在替换时退出，忽略 */ });
      }, 1000);
    }).catch(function () {
      updFail('下载失败：网络不可达');
    });
  }

  /* 自动更新走不通（证书校验失败 / 替换失败 / 网络不通）：把「打开下载页」摆到手边。
     用户点它就用浏览器打开 Release 页，不再需要自己去搜链接。 */
  function updFail(msg) {
    updBusy = false;
    var s = document.getElementById('upd-state');
    if (s) s.textContent = msg + '。可以点「打开下载页」自己下载，替换掉现在的 EXE 即可。';
    var pg = document.getElementById('upd-page');
    if (pg) pg.hidden = false;
  }

  /* ---------------- 反馈与错误上报 ----------------
     默认只写本机 data/feedback/feedback-YYYYMM.jsonl，不上传；
     data/feedback.json 里配了 webhook 才会额外 POST 一份。
     诊断信息只取白名单字段（版本/页面/UA/最近报错），不碰 SESSDATA、Cookie、完整路径。 */
  var FB = { busy: false, meta: {}, shots: [], id: '', conf: { upload: true, target: '' } };
  var FB_SHOT_MAX = 3;

  function fbContext() {
    return {
      app: 'replay-radio',
      version: FB.meta.version || '',
      build: FB.meta.build || '',
      view: state.view || '',
      route: (location.hash || '').slice(0, 60),
      station: ST_NAME || '',
      theme: document.documentElement.getAttribute('data-theme') || 'dark',
      lang: (document.getElementById('lang') || {}).value || '',
      zoom: Math.round((window.outerWidth / Math.max(1, window.innerWidth)) * 100) + '%',
      ua: navigator.userAgent,
      platform: navigator.platform || '',
      screen: screen.width + 'x' + screen.height + ' @' + (window.devicePixelRatio || 1) + 'x',
      errors: (window.__ERR || []).slice(-5).map(function (x) { return String(x).slice(0, 200); })
    };
  }

  function fbShotsRender() {
    var box = document.getElementById('fb-shots');
    var note = document.getElementById('fb-shots-note');
    if (!box) return;
    box.innerHTML = FB.shots.map(function (sh, i) {
      return '<figure class="fb-shot"><img src="' + sh.data + '" alt="">'
        + '<figcaption>' + esc(sh.name || ('截图 ' + (i + 1)))
        + ' · ' + Math.max(1, Math.round((sh.data.length * 0.75) / 1024)) + ' KB</figcaption>'
        + '<button type="button" class="fb-shot-x" data-shot="' + i
        + '" title="移除这张截图">×</button></figure>';
    }).join('');
    if (note) {
      note.textContent = FB.shots.length >= FB_SHOT_MAX
        ? '最多 ' + FB_SHOT_MAX + ' 张（再添加请先移除一张）'
        : '可直接 Ctrl+V 粘贴截图，还能加 ' + (FB_SHOT_MAX - FB.shots.length) + ' 张';
    }
  }

  /* 截图先在本机压到最长边 1400、JPEG 0.82 再传：原图动辄 3~5MB，
     既撑爆请求体，也没必要为一张截图传那么多像素。 */
  function fbAddFiles(files) {
    var out = document.getElementById('fb-result');
    var list = Array.prototype.slice.call(files || []);
    var room = FB_SHOT_MAX - FB.shots.length;
    if (room <= 0) {
      if (out) out.textContent = '最多 ' + FB_SHOT_MAX + ' 张截图，请先移除一张';
      return;
    }
    list.slice(0, room).forEach(function (f) {
      if (!f || !/^image\//.test(f.type || '')) return;
      var fr = new FileReader();
      fr.onload = function () {
        var img = new Image();
        img.onload = function () {
          var scale = Math.min(1, 1400 / Math.max(img.width, img.height));
          var cv = document.createElement('canvas');
          cv.width = Math.max(1, Math.round(img.width * scale));
          cv.height = Math.max(1, Math.round(img.height * scale));
          cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
          FB.shots.push({ name: (f.name || '截图').slice(0, 40),
                          type: 'image/jpeg',
                          data: cv.toDataURL('image/jpeg', 0.82) });
          fbShotsRender();
          fbPreview();
        };
        img.onerror = function () {
          if (out) out.textContent = '这张图读不出来：' + (f.name || '');
        };
        img.src = fr.result;
      };
      fr.readAsDataURL(f);
    });
  }

  function fbPayload() {
    function val(id) {
      var e = document.getElementById(id);
      return ((e && e.value) || '').trim();
    }
    var kindEl = document.getElementById('fb-kind');
    var ctxEl = document.getElementById('fb-ctx');
    var upEl = document.getElementById('fb-upload');
    return {
      kind: (kindEl && kindEl.value) || 'bug',
      text: val('fb-text'),
      steps: val('fb-steps'),
      trigger: val('fb-trigger'),
      actual: val('fb-actual'),
      expected: val('fb-expected'),
      upload: !!(upEl && upEl.checked),
      context: (ctxEl && ctxEl.checked) ? fbContext() : {},
      images: FB.shots.map(function (sh) {
        return { name: sh.name, type: sh.type, data: sh.data };
      })
    };
  }

  function fbPreview() {
    var pre = document.getElementById('fb-preview');
    var p = fbPayload();
    var shown = {
      kind: p.kind, summary: p.text, steps: p.steps, trigger: p.trigger,
      actual: p.actual, expected: p.expected,
      upload: p.upload, images: FB.shots.map(function (sh) { return sh.name; }),
      context: p.context, note: '提交时后台会自动附上日志末尾（凭据已涂掉）'
    };
    if (pre) pre.textContent = JSON.stringify(shown, null, 2);
    var gh = document.getElementById('fb-gh');
    if (gh) {
      var title = '[反馈] ' + (p.kind === 'bug' ? '问题' : p.kind === 'idea' ? '建议' : '其他')
        + '：' + (p.text || '（无概述）');
      var body = '### 概述\n' + (p.text || '（未填）')
        + '\n\n### 复现步骤\n' + (p.steps || '（未填）')
        + '\n\n### 触发条件\n' + (p.trigger || '（未填）')
        + '\n\n### 异常表现\n' + (p.actual || '（未填）')
        + '\n\n### 期望结果\n' + (p.expected || '（未填）')
        + '\n\n### 环境\n```json\n' + JSON.stringify(p.context, null, 2) + '\n```';
      gh.href = 'https://github.com/DcC176/replay-radio/issues/new?title='
        + encodeURIComponent(title.slice(0, 120))
        + '&body=' + encodeURIComponent(body.slice(0, 6000));
    }
  }

  function fbCopy() {
    var out = document.getElementById('fb-result');
    var p = fbPayload();
    var txt = '【' + (p.kind === 'bug' ? '问题 / 错误' : p.kind === 'idea' ? '功能建议' : '其他') + '】'
      + (p.text || '') + '\n\n复现步骤：\n' + (p.steps || '（未填）')
      + '\n\n触发条件：' + (p.trigger || '（未填）')
      + '\n异常表现：' + (p.actual || '（未填）')
      + '\n期望结果：' + (p.expected || '（未填）')
      + '\n\n--- 诊断信息 ---\n' + JSON.stringify(p.context, null, 2);
    function done(ok) {
      if (out) out.textContent = ok ? '已复制到剪贴板' : '复制失败，请手动选中预览里的内容';
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () { done(true); },
        function () { done(false); });
      return;
    }
    done(false);
  }

  function fbSetButtons() {
    var re = document.getElementById('fb-reupload');
    var op = document.getElementById('fb-open');
    if (re) re.hidden = !FB.id;
    if (op) op.hidden = !FB.id;
  }

  function fbReset() {
    ['fb-text', 'fb-steps', 'fb-trigger', 'fb-actual', 'fb-expected'].forEach(function (id) {
      var e = document.getElementById(id);
      if (e) e.value = '';
    });
    FB.shots = [];
    fbShotsRender();
    fbPreview();
  }

  function fbSubmit() {
    if (FB.busy) return;
    var out = document.getElementById('fb-result');
    var p = fbPayload();
    if ((p.text + p.steps + p.actual).length < 4) {
      if (out) out.textContent = '请至少写一句概述，或填一下现象 / 复现步骤';
      return;
    }
    FB.busy = true;
    if (out) out.textContent = p.upload ? '正在提交并上传…' : '正在提交…';
    postJSON('/api/feedback', p).then(function (d) {
      if (!d || d.error) {
        if (out) out.textContent = '提交失败：' + ((d && d.error) || '未知原因');
        return;
      }
      FB.id = d.id || '';
      fbSetButtons();
      var msg = '已提交 · 编号 ' + d.id + ' · ';
      if (d.upload && d.upload.ok) {
        msg += '已上传到 ' + (d.upload.target || '收集地址')
          + (d.upload.images ? '（含截图 ' + d.upload.images + ' 张）' : '');
      } else if (d.upload) {
        msg += '本机已保存（' + d.stored + '），上传失败：'
          + (d.upload.error || '对方未接受') + '。可点「一键上传」重试。';
      } else {
        msg += '本机已保存（' + d.stored + '）'
          + (d.reveal && d.reveal.ok ? '，已打开保存文件夹' : '');
      }
      if (out) out.textContent = msg;
      fbReset();
    }).catch(function () {
      if (out) out.textContent = '提交失败：没有连上本机服务';
    }).then(function () { FB.busy = false; });
  }

  function fbReupload() {
    if (!FB.id || FB.busy) return;
    var out = document.getElementById('fb-result');
    FB.busy = true;
    if (out) out.textContent = '正在重新上传 ' + FB.id + '…';
    postJSON('/api/feedback/upload', { id: FB.id }).then(function (d) {
      if (out) {
        out.textContent = (d && d.ok)
          ? '已上传到 ' + (d.target || '收集地址')
          : ('上传仍失败：' + ((d && (d.error || d.message)) || '未知原因'));
      }
    }).catch(function () {
      if (out) out.textContent = '上传失败：没有连上本机服务';
    }).then(function () { FB.busy = false; });
  }

  function fbOpen() {
    var out = document.getElementById('fb-result');
    postJSON('/api/feedback/reveal', { id: FB.id }).then(function (d) {
      if (out) {
        out.textContent = (d && d.ok)
          ? '已在资源管理器中打开：' + (d.path || 'data/feedback')
          : ('打不开文件夹：' + ((d && d.error) || '') + ' 手动位置：' + ((d && d.path) || 'data/feedback'));
      }
    }).catch(function () {
      if (out) out.textContent = '打不开文件夹：没有连上本机服务';
    });
  }

  function bindFeedback() {
    var sub = document.getElementById('fb-submit');
    if (!sub || sub.getAttribute('data-bound') === '1') return;
    sub.setAttribute('data-bound', '1');
    ['fb-kind', 'fb-text', 'fb-steps', 'fb-trigger', 'fb-actual', 'fb-expected',
     'fb-ctx', 'fb-upload'].forEach(function (id) {
      var e = document.getElementById(id);
      if (!e) return;
      e.addEventListener('input', fbPreview);
      e.addEventListener('change', fbPreview);
    });
    sub.addEventListener('click', fbSubmit);
    var cp = document.getElementById('fb-copy');
    if (cp) cp.addEventListener('click', fbCopy);
    var re = document.getElementById('fb-reupload');
    if (re) re.addEventListener('click', fbReupload);
    var op = document.getElementById('fb-open');
    if (op) op.addEventListener('click', fbOpen);

    var pick = document.getElementById('fb-pick');
    var file = document.getElementById('fb-file');
    if (pick && file) {
      pick.addEventListener('click', function () { file.click(); });
      file.addEventListener('change', function () {
        fbAddFiles(file.files);
        file.value = '';
      });
    }
    var shots = document.getElementById('fb-shots');
    if (shots) shots.addEventListener('click', function (e) {
      var x = e.target.closest ? e.target.closest('[data-shot]') : null;
      if (!x) return;
      FB.shots.splice(+x.getAttribute('data-shot') || 0, 1);
      fbShotsRender();
      fbPreview();
    });
    /* 粘贴截图：只在设置页、且焦点不在别的输入框里时接管，
       否则会把用户粘贴到输入框的文字也当图片处理。 */
    document.addEventListener('paste', function (e) {
      if (state.view !== 'settings') return;
      var items = (e.clipboardData && e.clipboardData.items) || [];
      var imgs = [];
      for (var i = 0; i < items.length; i++) {
        if (items[i].type && items[i].type.indexOf('image/') === 0) {
          var f = items[i].getAsFile();
          if (f) imgs.push(f);
        }
      }
      if (!imgs.length) return;
      e.preventDefault();
      fbAddFiles(imgs);
    });
    fbShotsRender();
    fbSetButtons();
  }

  function syncFeedbackUI() {
    fbPreview();
    fetch('/api/ping').then(function (r) { return r.json(); }).then(function (d) {
      FB.meta = { version: (d && d.version) || '', build: (d && d.build) || '' };
      fbPreview();
    }).catch(function () { /* 服务不在：版本留空 */ });
    fetch('/api/feedback/conf').then(function (r) { return r.json(); }).then(function (d) {
      if (!d) return;
      FB.conf = d;
      var up = document.getElementById('fb-upload');
      if (up) up.checked = !!d.upload;      // 默认值以服务端为准（可在 data/feedback.json 关掉）
      var t = document.getElementById('fb-target');
      if (t) {
        t.textContent = d.upload
          ? '（' + (d.target || '开发者收集地址') + '；关掉则只存本机并弹出文件夹）'
          : '（当前已关闭上传，提交后只存本机）';
      }
    }).catch(function () { /* 配置取不到：保持默认勾选 */ });
  }

  function bindUpdate() {
    var check = document.getElementById('btn-update-check');
    if (check) check.addEventListener('click', function () { updCheck(true); });
    var reset = document.getElementById('btn-update-reset');
    if (reset) reset.addEventListener('click', function () {
      updSnooze(0);
      updRenderPrefs();
      updSetState('已恢复启动时的更新提示。');
    });
    var never = document.getElementById('btn-update-never');
    if (never) never.addEventListener('click', function () {
      updSnooze(-1);
      updRenderPrefs();
      updSetState('已关闭启动时的更新提示；手动「检查更新」仍会给出结果。');
    });
    updRenderPrefs();
    updFillVersion();
    var go = document.getElementById('upd-go');
    if (go) go.addEventListener('click', updDownload);
    /* 自动更新失败时的出口：直接开 Release 页，省得用户自己去翻链接 */
    var pg = document.getElementById('upd-page');
    if (pg) pg.addEventListener('click', function () {
      var u = (updInfo && updInfo.page) || 'https://github.com/DcC176/replay-radio/releases/latest';
      try { window.open(u, '_blank', 'noopener'); } catch (e) { location.href = u; }
    });
    [[('upd-later'), 0], [('upd-24h'), 24 * 3600 * 1000]]
      .forEach(function (pair) {
        var b = document.getElementById(pair[0]);
        if (!b) return;
        b.addEventListener('click', function () {
          if (pair[1]) updSnooze(pair[1] === -1 ? -1 : Date.now() + pair[1]);
          else updDismissInSession(updInfo && updInfo.latest);   // 「稍后」= 本会话不再自动弹
          updHide();
          updRenderPrefs();
          updMarkNew(updInfo);
        });
      });
    /* 启动静默检查：延迟 3 秒避开首屏的网络高峰；检查失败完全静默 */
    setTimeout(function () { updCheck(false); }, 3000);
  }



  function init() {
    pageSetup();
    bindThemeToggle();           // 顶栏那颗按钮在两种模式下都要能用（含空态引导页）
    bindTopbarMore();            // 窄屏「更多」菜单（B 站空间 / 语言 / 深浅色）
    syncTopbarHeight();
    window.addEventListener('resize', queueTopbarSync);
    window.addEventListener('orientationchange', queueTopbarSync);
    bindChipFlip();              // 标签切换的「共享布局」过渡（全局捕获，只需绑一次）
    bindWeiboBind();             // 设置页「微博」卡片：填 UID/链接，一键绑到某位主播
    bindBanAlert();              // 右上角 B 站限流提示（带倒计时）
    bindDD();                    // DD 板块：关键词查询 + 词云
    bindDDLive();                // 直播数据：日历翻月 + 点日期看场次
    bindDDSub();                 // DD 内部三个子页面
    bindUpdate();                // 更新：启动静默检查 + 手动按钮 + 提示偏好
    bindBoard();                 // 弹幕板：检测 / 尝试启动本机 Danmist
    fetchStations().then(function (list) {
      var picked = false;
      try { picked = sessionStorage.getItem(PICK_KEY) === '1'; } catch (e) { /* 隐私模式 */ }
      // 有主播且这个会话已经选过人 → 直接进频道；否则停在选择页
      if (list.length && picked) initMain();
      else showPicker(!list.length);
    }).catch(function () {
      initMain();                  // 服务不在：按老路子走，让页面自己报「未连接」
    });
  }

  function initMain() {
    migrateAccents();            // 老数据补色：后台静默跑，不阻塞首屏
    el = {
      netAlert: document.getElementById('net-alert'),
    keysList: document.getElementById('keys-list'),
    keysTip: document.getElementById('keys-tip'),
    keysReset: document.getElementById('keys-reset'),
    segAuto: document.getElementById('seg-auto'),
    segRun: document.getElementById('seg-run'),
    seriesRefresh: document.getElementById('series-refresh'),
    seriesState: document.getElementById('series-state'),
    segNote: document.getElementById('seg-note'),
    segState: document.getElementById('seg-state'),
    segCov: document.getElementById('seg-cov'),
    segWhen: document.getElementById('seg-when'),
    segBtn: document.getElementById('btn-seg-refresh'),
    segBtnText: document.getElementById('seg-btn-text'),
    segProg: document.getElementById('seg-prog'),
    segProgFill: document.getElementById('seg-prog-fill'),
    segProgText: document.getElementById('seg-prog-text'),
    protoLink: document.getElementById('proto-link'),
    protoHint: document.getElementById('proto-hint'),
    protoDirect: document.getElementById('proto-direct'),
    protoRegBtns: document.getElementById('proto-regbtns'),
    shortcutCreate: document.getElementById('shortcut-create'),
    shortcutState: document.getElementById('shortcut-state'),
    protoReg: document.getElementById('proto-reg'),
    protoUnreg: document.getElementById('proto-unreg'),
    protoState: document.getElementById('proto-state'),
    liveInfo: document.getElementById('live-info'),
    liveOpen: document.getElementById('live-open'),
    liveSendCard: document.getElementById('live-send-card'),
    liveChat: document.getElementById('live-chat'),
    liveChatState: document.getElementById('live-chat-state'),
    liveCredState: document.getElementById('live-cred-state'),
    liveCredBox: document.getElementById('live-cred-box'),
    liveJct: document.getElementById('live-jct'),
    liveJctSave: document.getElementById('live-jct-save'),
    liveMsg: document.getElementById('live-msg'),
    liveSend: document.getElementById('live-send'),
    liveMsgSave: document.getElementById('live-msg-save'),
    quickRow: document.getElementById('quick-row'),
    quickLabel: document.getElementById('quick-label'),
    quickChips: document.getElementById('quick-chips'),
    quickEdit: document.getElementById('quick-edit'),
    liveResult: document.getElementById('live-result'),
    wheelMsg: document.getElementById('wheel-msg'),
    wheelMotto: document.getElementById('wheel-motto'),
    wheelInterval: document.getElementById('wheel-interval'),
    wheelCount: document.getElementById('wheel-count'),
    wheelStart: document.getElementById('wheel-start'),
    wheelStop: document.getElementById('wheel-stop'),
    wheelState: document.getElementById('wheel-state'),
    wheelPop: document.getElementById('wheel-pop'),
    wheelToggle: document.getElementById('wheel-toggle'),
    wheelClose: document.getElementById('wheel-close'),
    chips: document.getElementById('chips'),
      rows: document.getElementById('rows'),
      stat: document.getElementById('stat'),
      pageInfo: document.getElementById('page-info'),
      prev: document.getElementById('prev'),
      next: document.getElementById('next'),
      q: document.getElementById('q'),
      meta: document.getElementById('meta-line'),
      player: document.getElementById('player'),
      npCat: document.getElementById('np-cat'),
      npTitle: document.getElementById('np-title'),
      npMeta: document.getElementById('np-meta'),
      npBar: document.getElementById('np-bar'),
      npPos: document.getElementById('np-pos'),
      npDur: document.getElementById('np-dur'),
      liveBadge: document.getElementById('np-live'),
      upnext: document.getElementById('next-list'),
      btnMutedef: document.getElementById('btn-mutedef'),
      btnRandom: document.getElementById('btn-random'),
      btnTheater: document.getElementById('btn-theater'),
      btnSideL: document.getElementById('btn-side-l'),
      btnSideR: document.getElementById('btn-side-r'),
      handleSideL: document.getElementById('handle-side-l'),
      handleSideR: document.getElementById('handle-side-r'),
      btnOpenChapters: document.getElementById('btn-open-chapters'),
      btnOpenMark: document.getElementById('btn-open-mark'),
      btnOpenSongcut: document.getElementById('btn-open-songcut'),
      scEngine: document.getElementById('sc-engine'),
      scPlugin: document.getElementById('sc-plugin'),
      scPluginRow: document.getElementById('sc-plugin-row'),
      scPluginPick: document.getElementById('sc-plugin-pick'),
      scEngineNote: document.getElementById('sc-engine-note'),
      scPluginList: document.getElementById('sc-plugin-list'),
      btnAutoSongcut: document.getElementById('btn-auto-songcut'),
      btnStripSongcut: document.getElementById('btn-strip-songcut'),
      songcutPanel: document.getElementById('songcut-panel'),
      songcutSub: document.getElementById('songcut-sub'),
      songcutNote: document.getElementById('songcut-note'),
      scNote: document.getElementById('songcut-note'),
      scRun: document.getElementById('songcut-run'),
      scApply: document.getElementById('songcut-apply'),
      scCount: document.getElementById('songcut-count'),
      scProgress: document.getElementById('songcut-progress'),
      scBar: document.getElementById('songcut-bar'),
      scList: document.getElementById('songcut-list'),
      rcGrid: document.getElementById('rc-grid'),
      rcNav: document.getElementById('rc-nav'),
      rcNavRooms: document.getElementById('rc-nav-rooms'),
      rcNavFiles: document.getElementById('rc-nav-files'),
      rcNavRoomsList: document.getElementById('rc-nav-rooms-list'),
      rcNavLog: document.getElementById('rc-nav-log'),
      rcHeadPill: document.getElementById('rc-head-pill'),
      rcViewBtn: document.getElementById('rc-view-btn'),
      rcViewMenu: document.getElementById('rc-view-menu'),
      rcSetTray: document.getElementById('set-tray'),
      rcAuto: document.getElementById('rc-auto'),
      rcAuto2: document.getElementById('rc-auto2'),
      rcMeta: document.getElementById('rc-meta'),
      rcFiles: document.getElementById('rc-files'),
      rcFilesStat: document.getElementById('rc-files-stat'),
      rcLog: document.getElementById('rc-log'),
      rcDir: document.getElementById('rc-dir'),
      rcPick: document.getElementById('rc-pick'),
      rcRefresh: document.getElementById('rc-refresh'),
      rcOpenDir: document.getElementById('rc-open-dir'),
      rcAllStart: document.getElementById('rc-all-start'),
      rcAllStop: document.getElementById('rc-all-stop'),
      scClose: document.getElementById('songcut-close'),
      qualityPanel: document.getElementById('quality-panel'),
      btnQpClose: document.getElementById('btn-qp-close'),
      btnLogin: document.getElementById('btn-login'),
      tbLogin: document.getElementById('tb-login'),
      tbLoginFace: document.getElementById('tb-login-face'),
      tbLoginName: document.getElementById('tb-login-name'),
      lpAnon: document.getElementById('lp-anon'),
      lpMe: document.getElementById('lp-me'),
      lpTitle: document.getElementById('lp-title'),
      lpFace: document.getElementById('lp-face'),
      lpName: document.getElementById('lp-name'),
      lpUid: document.getElementById('lp-uid'),
      lpVip: document.getElementById('lp-vip'),
      setAccState: document.getElementById('set-acc-state'),
      btnAccLogin: document.getElementById('btn-acc-login'),
      btnAccLogout: document.getElementById('btn-acc-logout'),
      playerBox: document.getElementById('player-box'),
      pvTitle: document.getElementById('pv-title'),
      ctrlBuffer: document.getElementById('ctrl-buffer'),
      ctrlTip: document.getElementById('ctrl-tip'),
      pvWait: document.getElementById('pv-wait'),
      pvToast: document.getElementById('pv-toast'),
      ctrlDot: document.getElementById('ctrl-dot'),
      ctrlPlay: document.getElementById('ctrl-play'),
      ctrlVol: document.getElementById('ctrl-vol'),
      ctrlVolBtn: document.getElementById('ctrl-vol-btn'),
      volWrap: document.getElementById('vol-wrap'),
      volPop: document.getElementById('vol-pop'),
      ctrlRate: document.getElementById('ctrl-rate'),
      rateMenu: document.getElementById('rate-menu'),
      ctrlPip: document.getElementById('ctrl-pip'),
      ctrlFs: document.getElementById('ctrl-fs'),
      ctrlProgress: document.getElementById('ctrl-progress'),
      ctrlFilled: document.getElementById('ctrl-filled'),
      ctrlCur: document.getElementById('ctrl-cur'),
      ctrlDur: document.getElementById('ctrl-dur'),
      btnLogin2: document.getElementById('btn-login-2'),
      btnLoginClose: document.getElementById('btn-login-close'),
      btnLogout: document.getElementById('btn-logout'),
      banner: document.getElementById('offline-banner'),
      lang: document.getElementById('lang'),
      loginLabel: document.getElementById('login-label'),
      loginPanel: document.getElementById('login-panel'),
      loginQr: document.getElementById('login-qr'),
      loginStatus: document.getElementById('login-status'),
      quality: document.getElementById('quality'),
      qnLabel: document.getElementById('qn-label'),
      qnList: document.getElementById('qn-list'),
      btnQn: document.getElementById('btn-qn'),
      btnSettings: document.getElementById('btn-settings'),
      setPanel: document.getElementById('settings-panel'),
      setRateVal: document.getElementById('set-rate-val'),
      setFitVal: document.getElementById('set-fit-val'),
      setRateList: document.getElementById('set-rate-list'),
      setFitList: document.getElementById('set-fit-list'),
      setVol: document.getElementById('set-vol'),
      setMore: document.getElementById('set-more'),
      btnReloadPlayer: document.getElementById('btn-reload-player'),
      btnSkip: document.getElementById('btn-skip'),
      chaptersPanel: document.getElementById('chapters-panel'),
      chaptersSub: document.getElementById('chapters-sub'),
      chapList: document.getElementById('chap-list'),
      stripLeftSub: document.getElementById('strip-left-sub'),
      stripLeftBody: document.getElementById('strip-left-body'),
      stripRightBody: document.getElementById('strip-right-body'),
      markPanel: document.getElementById('mark-panel'),
      markCur: document.getElementById('mark-cur'),
      markList: document.getElementById('mark-list'),
      markJson: document.getElementById('mark-json'),
      btnMarkUndo: document.getElementById('btn-mark-undo'),
      btnMarkClear: document.getElementById('btn-mark-clear'),
      btnMarkSave: document.getElementById('btn-mark-save'),
      markHint: document.getElementById('mark-hint'),
      schRows: document.getElementById('sch-rows'),
      schStat: document.getElementById('sch-stat'),
      aboutBody: document.getElementById('about-body'),
      statusDock: document.getElementById('status-dock'),
      statusFab: document.getElementById('status-fab'),
      statusFabDot: document.getElementById('status-fab-dot'),
      statusFabText: document.getElementById('status-fab-text'),
      statusPanelTitle: document.getElementById('status-panel-title'),
      statusPanel: document.getElementById('status-panel'),
      statusBody: document.getElementById('status-body'),
      statusLoading: document.getElementById('status-loading'),
      statusFoot: document.getElementById('status-foot'),
      btnStatusRefresh: document.getElementById('status-refresh'),
      btnStatusClose: document.getElementById('status-close')
    };

    bind();
    playArrivalSweep();

    // 数据来源优先级：
    //   ① /api/programs —— 由本机服务实时抓 B 站，打开页面即拿到最新投稿
    //   ② data/programs.js —— 内嵌离线快照（无服务或接口失败时用）
    //   ③ data/programs.json —— 最后兜底
    // 用「带超时的 Promise 竞速」而不是纯 fetch：接口卡住时不该让首屏一直转圈。
    function loadLocal() {
      /* 通用版不带离线快照（data/programs.js 与 programs.json 都不存在），
         所以下面 window.PROGRAMS 这个分支恒不成立，清单一律来自实时接口。
         留着它是为了和原工程保持同一条代码路径，将来要内置快照时不必重写。 */
      /* 页面内置的那份快照只有主站的内容。多选时哪怕含主站也不能用它兜底 ——
         会把别人的内容顶掉，屏幕上就成了「选了两位、只显示一位」。 */
      if (!isMainOnly()) {
        return Promise.resolve({ programs: [], meta: { station: null, no_snapshot: true } });
      }
      if (window.PROGRAMS && window.PROGRAMS.programs && window.PROGRAMS.programs.length) {
        return Promise.resolve(window.PROGRAMS);
      }
      return fetch('data/programs.json').then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      });
    }

    /* 每个点亮的板块（**含主站**）都各自取回自己的 segments.js / sung.js 合并。

       以前主站那份是 index.html 静态加载 data/segments.js 的，所以这里特意跳过
       主站；现在所有主播的数据都在 data/stations/<id>/ 下，静态那份只是包内快照
       （新版是空的），统一都走 ?station= 取。必须在 boot 之前完成，否则频道会拿
       别人的 cid 去匹配自己的分P，一个都对不上。 */
    // 从 segments.js 的文本里取出对象（格式固定是 `window.SEGMENTS = {...};`）
    function segObject(txt) {
      if (!txt) return null;
      var i = txt.indexOf('{'), k = txt.lastIndexOf('}');
      if (i < 0 || k <= i) return null;
      try { return JSON.parse(txt.slice(i, k + 1)); } catch (e) { return null; }
    }

    function loadStationSegments() {
      if (!ST_SET.length) return Promise.resolve();
      // 一律先清空：不清的话上一轮留下的 cid 会赖在内存里（cid 全局唯一，
      // 直接合并不冲突，但残留会让「换板块」后还认得别人的分P）
      window.SEGMENTS = {};
      window.SUNGKEYS = {};
      window.SONGS = {};          // 自动歌切的歌级切点（有则优先于「登记点」）
      // 歌单/人工标注保留静态文件里的旧数据（cid 全局唯一，合并不会串人）
      window.SETLISTS = window.SETLISTS || {};
      window.SEGLABELS = window.SEGLABELS || {};
      // 分段 / 登记时刻 / 歌单 / 人工标注四份同源同目录，一起取回合并。
      // 以前后两份只走全局静态文件 → 一个主播的歌单和标注没法跟着它走。
      return Promise.all(ST_SET.map(function (id) {
        var q = '?station=' + encodeURIComponent(id);
        return Promise.all(['segments', 'sung', 'setlists', 'labels', 'songs'].map(function (name) {
          return fetch('data/' + name + '.js' + q)
            .then(function (r) { return r.ok ? r.text() : ''; })
            .then(segObject).catch(function () { return null; });
        }));   // 离线时忽略，页面会提示没有分段
      })).then(function (pairs) {
        var boxes = [{}, {}, {}, {}, {}];
        pairs.forEach(function (pair) {
          boxes.forEach(function (box, i) {
            var o = pair[i];
            if (!o) return;
            for (var k in o) {
              if (Object.prototype.hasOwnProperty.call(o, k)) box[k] = o[k];
            }
          });
        });
        window.SEGMENTS = boxes[0];
        window.SUNGKEYS = boxes[1];
        window.SETLISTS = boxes[2];
        window.SEGLABELS = boxes[3];
        window.SONGS = boxes[4];
      });
    }

    /* 取某个板块的清单。多板块时并行取回再合并 —— 媒体接口（playurl / dash / stream）
       本来就只认 bvid / cid、与板块无关，所以「混合播放多人」在前端合并清单就够了，
       服务端一行都不用动。 */
    function loadOne(id, timeoutMs) {
      var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = setTimeout(function () { if (ctl) ctl.abort(); }, timeoutMs);
      var u = '/api/programs?refresh=1' + (id ? '&station=' + encodeURIComponent(id) : '');
      return fetch(u, ctl ? { signal: ctl.signal } : undefined)
        .then(function (r) {
          clearTimeout(timer);
          if (!r.ok) throw new Error('HTTP ' + r.status);
          return r.json();
        });
    }

    function mergeLive(parts) {
      var all = [], seen = {}, fails = [], firstMeta = null, newest = 0;
      parts.forEach(function (d) {
        var head = (d.meta && d.meta.station) || null;
        if (d._fail) {
          fails.push(head ? (head.short || head.id) : d._fail);
          return;
        }
        if (!firstMeta && d.meta) firstMeta = d.meta;
        if (d.meta && (d.meta.generated_at || 0) > newest) newest = d.meta.generated_at || 0;
        (d.programs || []).forEach(function (p) {
          if (seen[p.bvid]) return;         // 同一条视频不会跨板块重复，保险起见去重
          seen[p.bvid] = 1;
          if (head) {
            // 打上来源标记：列表里的来源色点、以及「这条是谁的」提示都靠它
            p._sid = head.id;
            p._short = head.short || head.name || head.id;
            p._accent = head.accent || '';
          }
          all.push(p);
        });
      });
      if (!all.length) throw new Error('清单为空');
      return {
        programs: all,
        meta: {
          count: all.length,
          station: (firstMeta && firstMeta.station) || null,
          generated_at: newest || Math.floor(Date.now() / 1000),
          mixed: true,
          mixed_count: parts.length,
          mixed_failed: fails
        }
      };
    }

    function loadLive(timeoutMs) {
      var ids = ST_SET.length ? ST_SET.slice() : [''];
      if (ids.length === 1) {
        return loadOne(ids[0], timeoutMs).then(function (d) {
          if (!d || !d.programs || !d.programs.length) throw new Error('清单为空');
          // 把「限流降级」透传到 meta，让时间行能写出「B 站限流中，先用上次清单」
          if (d.meta && d.degraded) d.meta.degraded = d.degraded;
          return d;
        });
      }
      return Promise.all(ids.map(function (id) {
        // 某一位取不到不该把整条时间轴拖垮：记下名字，其余照常合并
        return loadOne(id, timeoutMs).catch(function (e) {
          return { programs: [], meta: { error: String((e && e.message) || e) }, _fail: id };
        });
      })).then(mergeLive);
    }

    // 起播不等服务端：先用手上这份清单（页面自带的 data/programs.js）立刻开播，
    // 抓最新清单放到后台做。实测 programs?refresh=1 要 1.2 秒，让它挡在起播前面
    // 就是白等 —— 拿到新清单后「软刷新」，不打断正在播的那一段。
    /* 通用版不带内嵌快照（data/programs.js 不存在），window.PROGRAMS 恒为空 ——
       一律走下面的实时接口，拿不到就停在「这位还没有回放数据」的说明上。 */
    /* 拿到新清单后「软刷新」：只换数据，不动正在跑的循环。
       循环里段的时间轴按 epoch 算的，重建会让当前位置映射到别的段、
       播放被打断重载（实测跳了一次）—— 所以标记 cycleStale，等下次自然换段再套用。 */
    function softApply(live) {
      if (!live || !live.programs || !live.programs.length) return false;
      var same = live.meta && live.meta.count === (state.meta || {}).count
                 && (state.all[0] || {}).bvid === live.programs[0].bvid;
      // 清单没变也要更新 meta：那里显示「实时数据 HH:MM」，
      // 是用户判断「看到的是不是最新」的唯一依据（verify_release 也看这个）
      state.meta = live.meta || state.meta;
      updateMetaText();
      if (same) return false;
      state.all = live.programs;
      /* 只标记、不当场重建：段表一变，同一个「位置」就映射到别的段，
         画面会跳一下。所以等下次自然换段时再套用。
         代价是列表（用的是 state.all）已经显示新一期、循环里还没有它 ——
         点它会找不到，所以 playProgram 里补了一次「按需重建」。
         两边配合才不会出现「点了没反应」或者「先跳一下再跳过去」。 */
      state.cycleStale = true;
      renderChips();
      renderList();
      runPendingPlay();
      return true;
    }

    /* 过一会儿再问一次清单。服务端现在是「先把手上那份给出去、后台重抓」，
       所以首屏那次拿到的可能不是最新的 —— 后台抓完再来一次就补齐了。
       不这么做的话，新发布的回放要等下次刷新页面才出现。 */
    function refreshSoon(delayMs) {
      setTimeout(function () {
        loadLive(20000).then(function (live) {
          window.__LIVE_OK = true;
          softApply(live);
        }).catch(function (e) {
          window.__LIVE_ERR = e && e.message ? e.message : String(e);
        });
      }, delayMs || 0);
    }

    if (isMainOnly() && window.PROGRAMS && window.PROGRAMS.programs
        && window.PROGRAMS.programs.length) {
      boot(window.PROGRAMS);
      refreshSoon(0);
      prefetchLiveStatus();
    } else {
      loadStationSegments()
        .then(function () { return loadLive(20000); })
        .catch(function (e) {
          window.__LIVE_ERR = e && e.message ? e.message : String(e);
          return loadLocal();
        })
        .then(function (d) {
          // 副站拿不到清单（还没配 series_id）：给一句明确说明，
          // 不要留一片空白让人以为页面坏了
          if (ST && (!d || !((d.programs || []).length))) {
            var tip = document.getElementById('station-empty');
            if (tip) {
              tip.hidden = false;
              tip.textContent = '正在自动获取这位主播的回放清单…';
              // 把「为什么还没有」摊开说：自动获取失败时给出原因，
              // 而不是丢一句让人自己去改配置
              explainNoPrograms().then(function (msg) { tip.textContent = msg; });
            }
            hideBootVeil();              // 明确停在「这位还没有回放数据」上，别让动画挡着
            return;
          }
          var r = boot(d);
          /* 服务端说「这份旧了」时再取一次：
             · 正常（后台正在重抓）→ 4 秒后问一次
             · 限流冷却中（degraded=ban）→ 等冷却结束再问，别每 4 秒来一次空撞 */
          if (d && d.stale) {
            var wait = d.retry_after ? Math.min(d.retry_after, 600) : 4;
            refreshSoon(wait * 1000);
          }
          return r;
        })
        .catch(fail);
    }
  }

  /* 副站清单为空时说清原因：服务端的回放来源状态（自动发现 / 手填 / 失败原因） */
  function explainNoPrograms() {
    return fetch('/api/series').then(function (r) { return r.json(); }).then(function (d) {
      var s = (d && d.series) || {};
      var who = ((d && d.station) || {}).short || '这位主播';
      if (s.error) {
        return '没能自动获取「' + who + '」的回放清单：' + s.error
          + '。稍后会自动重试（设置页有「重新获取」按钮）。'
          + '现在仍然可以看它的实时直播：进「直播间」或「监控室」。';
      }
      if (!s.id) {
        return '正在自动获取「' + who + '」的回放清单（主页 → 合集和系列 → 系列）…'
          + '稍等几秒刷新；同时也能看它的实时直播。';
      }
      return '已定位到「' + who + '」的回放系列 ' + s.id + '，正在拉取画面信息…'
        + '稍等一会儿刷新即可。';
    }).catch(function () {
      return '还没拿到这位主播的回放清单，后台会自动重试；也可以看它的实时直播。';
    });
  }

  // 提前问一次直播状态：等用户切到直播间时是热的（服务端缓存 60 秒）
  function prefetchLiveStatus() {
    fetch('/api/live/playinfo').catch(function () { /* 离线时忽略 */ });
  }


  /* 切换板块时把扫过动画交给新页面播：旧页面立刻重载，新页面一落地就把动画放完。
     用 sessionStorage 传一下 —— 重载会丢掉内存里的一切。 */
  function playArrivalSweep() {
    var accent = '';
    try {
      accent = sessionStorage.getItem('xl_sweep') || '';
      sessionStorage.removeItem('xl_sweep');
    } catch (e) { return; }
    var hex = themeHex(accent);
    if (!hex) return;
    var sel = document.getElementById('station-lamps');
    var b = sel ? sel.getBoundingClientRect() : null;
    themeSweep(hex, b ? b.left + b.width / 2 : window.innerWidth / 2,
               b ? b.bottom : 60);
  }

  /* 空闲时预热其它板块的清单。首次访问某位主播要现抓 1.5~2.6 秒，
     提前抓过之后再切过去就是瞬间。刻意错开间隔、每个会话每位只做一次、
     页面不可见就跳过 —— 别为了流畅度去惹 B 站风控（空间类接口本来就容易 412）。 */
  var PREFETCH_GAP = 7000;
  var prefetchStarted = false;

  function prefetchMark() {
    try { return JSON.parse(sessionStorage.getItem('xl_prefetch') || '{}') || {}; }
    catch (e) { return {}; }
  }

  function prefetchOthers() {
    if (prefetchStarted || state.offline) return;
    if (!STATIONS.length) {
      if (!prefetchStarted) {
        prefetchStarted = true;                 // 防重入：拉不到列表就不再试
        fetchStations().then(function () {
          prefetchStarted = false;
          prefetchOthers();
        });
      }
      return;
    }
    prefetchStarted = true;
    var done = prefetchMark();
    var todo = STATIONS.filter(function (s) {
      return ST_SET.indexOf(s.id) < 0 && s.has_programs && !done[s.id];
    }).map(function (s) { return s.id; });
    if (!todo.length) return;
    var i = 0;
    var next = function () {
      if (i >= todo.length) return;
      if (document.hidden) { setTimeout(next, PREFETCH_GAP); return; }
      var sid = todo[i++];
      done[sid] = 1;
      try { sessionStorage.setItem('xl_prefetch', JSON.stringify(done)); } catch (e) { /* 忽略 */ }
      fetch('/api/programs?station=' + encodeURIComponent(sid))
        .catch(function () { /* 离线忽略 */ })
        .then(function () { setTimeout(next, PREFETCH_GAP); });
    };
    setTimeout(next, 9000);        // 等首屏自己忙完再开始
  }

  /* ================= 主播切换器 =================
     切换 = 记下选择 + 整页刷新。切换不是高频操作，刷新能保证
     「所有视图的数据都属于同一位主播」—— 比逐个视图去重新拉取可靠得多
     （漏掉一处就会出现「界面是这位、数据是另一位」的串台）。 */
  var STATIONS = [];

  /* 当前板块的「短名」，用在文案里。applyStationBrand 会按板块更新它。
     通用版没有固定主播，主站一律叫「主播」，不写死任何名字。 */
  var ST_SHORT = '主播';
  var FAB_LABEL = ST_SHORT + '状态';
  /* 当前主播的**完整名字**，由 applyStationBrand 从主播注册表填；标签页标题取它。 */
  var ST_NAME = '';

  /* 整页底色/卡片底色是否跟随本板块的色调。
     主站**不上色** —— 保持默认的黑红配色；
     其它板块各带一点自己的环境色，切换时能一眼看出换人了。
     由 fetchStations / 切换处理按 st.main 设置。 */
  var ST_TINT = false;

  /* 标签页标题 =「当前主播名 - 板块名称」。两个值都不写死：
     主播名来自主播注册表（applyStationBrand 填 ST_NAME）；
     板块名直接读当前导航标签的文字（繁体转换后也会跟着变）。
     名单还没回来 / 找不到标签时保留 index.html 的占位标题，不编造名字。 */
  function syncDocTitle() {
    if (!ST_NAME) return;
    var tab = document.querySelector('.tab[data-view="' + state.view + '"]');
    var view = tab ? String(tab.textContent || '').trim() : '';
    if (!view) return;
    document.title = ST_NAME + ' - ' + view;
  }

  /* 品牌文案按板块现场生成 —— 通用版不预设主播，这些位置在 HTML 里都只是占位，
     拿到名单后由 applyStationBrand 逐处填上（主站、副站都一样）。 */
  function applyStationBrand(st) {
    if (!st) return;
    var short = st.short || st.name || '';

    // 右下角浮标跟着板块改名：主站叫「主播状态」，别的主播用各自短名。
    ST_SHORT = st.main ? '主播' : short;
    FAB_LABEL = ST_SHORT + '状态';
    if (el.statusFab) el.statusFab.title = FAB_LABEL;
    if (el.statusFabText) el.statusFabText.textContent = FAB_LABEL;
    if (el.statusPanelTitle) el.statusPanelTitle.textContent = FAB_LABEL;

    /* 顶栏「当前」那一格始终显示品牌名；大标题只显示主播名。
       ⚠️ 这两者原先是同一个 label（副站会拼成「主播名 · 噼里啪啦」），
       用户 2026-10-17 用红笔标注要去掉标题里重复的品牌名 —— 但顶栏不能跟着改，
       否则会变成「主播名 / 主播名」。所以拆成两个变量，别图省事再合回去。
       注意这里**没有** `if (st.main) return;` —— 本版本不预设主播，
       站名/署名/空间链接都要靠这里现场填。 */
    var brand = '噼里啪啦';
    /* 标题用完整主播名，不用短名 —— 短名历史上会被截断，
       「名字显示不完全」的投诉就来自这里；数据层的 short 只喂给真正的窄槽。 */
    var label = st.name || short;
    ST_NAME = label;
    function setTxt(id, txt) {
      var e = document.getElementById(id);
      if (e) e.textContent = txt;
    }
    setTxt('tb-brand', st.name || short);
    setTxt('tb-cur', brand);
    setTxt('live-title', label);
    var sp = document.getElementById('tb-space');
    if (sp && st.mid) sp.setAttribute('href', 'https://space.bilibili.com/' + st.mid);
    setTxt('gbtxt', short + 'B站空间');
    var cr = document.getElementById('cr-name');
    if (cr) {
      cr.textContent = st.name || short;
      if (st.mid) cr.setAttribute('href', 'https://space.bilibili.com/' + st.mid);
    }
    var cs = document.getElementById('cr-src');
    var series = st.series || {};
    if (cs) {
      if (st.mid && series.id) {
        cs.setAttribute('href', 'https://space.bilibili.com/' + st.mid
          + '/lists/' + series.id + '?type=series');
      }
      cs.textContent = '直播回放系列' + (series.total ? '（' + series.total + ' 场）' : '');
    }
    syncDocTitle();
  }

  function fetchStations() {
    return fetch('/api/stations').then(function (r) { return r.json(); })
      .then(function (d) {
        STATIONS = (d && d.stations) || [];
        var mains = STATIONS.filter(function (s) { return s.main; });
        if (mains[0]) {
          MAIN_ID = mains[0].id;
          try { localStorage.setItem(MAIN_KEY, MAIN_ID); } catch (e) { /* 隐私模式 */ }
        }
        // 顺便把当前板块的主题色落定（不再放动画：首屏那次由缓存值负责，避免开屏就闪一下）
        var curId = ST || ((mains[0] || {}).id || '');
        var cur = findStation(curId);
        if (cur) {
          ST_TINT = stationTint(ST_SET);
          applyTheme(mixAccents(ST_SET) || cur.accent);   // 多板块点亮时用混出来的色
          applyStationBrand(cur);
        }
        renderMixedNote();          // 提示条要等名单回来才知道短名
        // 名单刚回来，补一次渲染：如果这一页本来就是微博视图（刷新时 URL 停在
        // #/weibo），switchView 那次渲染发生在名单到达之前 —— 那时 findStation()
        // 查不到人，页面会写成「这位板块还没有配置微博」，而且不会自己纠正。
        if (state.view === 'weibo') renderWeibo();
        if (state.view === 'dynamic') renderDynamic();
        return STATIONS;
      })
      .catch(function () { STATIONS = []; return STATIONS; });
  }

  /* ---------------------------------------------------------- 板块色灯 */

  var lampTimer = null;

  /* 灭灯的暗版：按固定比例压暗（不是混进黑色），这样各板块的灯灭掉时一样暗 */
  function dimHex(hex, k) {
    var h = themeHex(hex);
    if (!h) return '#17171c';
    var out = '#';
    for (var i = 1; i <= 5; i += 2) {
      var v = Math.round(parseInt(h.substr(i, 2), 16) * k);
      out += (v < 16 ? '0' : '') + v.toString(16);
    }
    return out;
  }

  /* 主播选择：三种形态，都靠一个**固定定位**的浮层展开，不占顶栏宽度。
       · hover（默认）：≤8 位直接排灯；超过 8 位只留前 3 个 + 「+N」，悬停展开完整灯条
       · select：顶栏一个「主播 N/M」按钮，点开纵向名单
       · popover：顶栏显示已选的主播点 + 计数，悬停展开带头像/名字的卡片墙
     ⚠️ 浮层必须挂在 header 外面并且 position:fixed —— 放在顶栏里会被标签条按绘制
        顺序盖住（同一个坑在「更多」菜单上踩过）。 */
  var LAMP_MODE_KEY = 'xl_lamp_mode';
  /* 默认最多直接排 7 个灯（用户要求）；第 8 位起收进浮层。
     7 个灯 ≈ 170px，配合下面 .station-lamps 的紧凑间距仍能塞进 1400+ 的单行顶栏。 */
  var LAMP_COLLAPSE_AT = 7;
  var LAMP_INLINE_KEEP = 7;        // 收起时顶栏仍保留几个灯
  var lampHoverTimer = 0;
  var lampBrief = { key: '', at: 0, data: null, seq: 0 };
  var LAMP_BRIEF_TTL = 45000;      // 顶栏那行「直播中 · 标题」的新鲜度

  function lampMode() {
    var m = store.get(LAMP_MODE_KEY, 'hover');
    return (m === 'select' || m === 'popover') ? m : 'hover';
  }

  function lampCollapsed() {
    var m = lampMode();
    if (m === 'select' || m === 'popover') return true;
    return (STATIONS || []).length > LAMP_COLLAPSE_AT;
  }

  function lampBtn(s, on) {
    var name = (s.short || s.name) + (s.main ? '（主站）' : '');
    var hint = on
      ? ' · 左键取消混合 · 右键只看这一位'
      : ' · 左键加入混合 · 右键只看这一位';
    var accent = s.accent || '#8a8a95';
    return '<button type="button" class="lamp' + (on ? ' on' : '') + '"'
      + ' data-id="' + esc(s.id) + '"'
      + ' style="--lc:' + esc(accent) + ';--lcd:' + esc(dimHex(accent, 0.26)) + '"'
      + ' aria-pressed="' + (on ? 'true' : 'false') + '"'
      + ' aria-label="' + esc(name + hint) + '"'
      + ' title="' + esc(name + hint) + '"></button>';
  }

  function renderLamps(live) {
    var box = document.getElementById('station-lamps');
    if (!box) return;
    var list = STATIONS || [];
    var mode = lampMode();
    if (!lampCollapsed()) {
      box.innerHTML = list.map(function (s) {
        return lampBtn(s, ST_SET.indexOf(s.id) >= 0);
      }).join('');
    } else if (mode === 'hover') {
      var rest = list.length - LAMP_INLINE_KEEP;
      box.innerHTML = list.slice(0, LAMP_INLINE_KEEP).map(function (s) {
        return lampBtn(s, ST_SET.indexOf(s.id) >= 0);
      }).join('')
        + '<button type="button" class="lamp-more" data-lamp-open="1"'
        + ' aria-haspopup="true" aria-expanded="false"'
        + ' title="还有 ' + rest + ' 位主播：悬停或点击查看全部">+' + rest + '</button>';
    } else {
      var onN = list.filter(function (s) { return ST_SET.indexOf(s.id) >= 0; }).length;
      /* 触发条直接给「当前主播是谁」：头像 + 名字 + 一行直播状态/标题。
         以前只有「主播 2/7 ▾」，单看数字根本不知道自己在看谁 —— 必须点开才知道。 */
      var cur = findStation(ST) || list[0] || {};
      var accent = cur.accent || '#8a8a95';
      var nm = cur.name || cur.short || cur.id || '未选择';
      box.innerHTML = '<button type="button" class="lamp-trigger" data-lamp-open="1"'
        + ' aria-haspopup="true" aria-expanded="false"'
        + ' style="--lc:' + esc(accent) + '"'
        + ' title="' + esc(nm + ' · 点击切换要观看的主播（可多选）') + '">'
        + '<span class="lt-ava">' + faceHtml(cur.face, 'lt-ava-img', nm) + '</span>'
        + '<span class="lt-body">'
        + '<b class="lt-name">' + esc(nm) + (cur.main ? '<i class="lt-main">主站</i>' : '') + '</b>'
        + '<i class="lt-sub">读取直播状态…</i></span>'
        + '<span class="lt-count" title="已点亮 / 全部主播">' + onN + '/' + list.length + '</span>'
        + '<span class="lt-caret" aria-hidden="true">▾</span></button>';
    }
    /* select / popover 收起态只有一颗按钮：别让它套在「灯条外壳」里 */
    box.classList.toggle('is-plain', lampCollapsed() && mode !== 'hover');
    // 主位在播时给它的灯加一圈绿边（原来的小圆点就是这个作用）
    if (live) {
      var b = box.querySelector('[data-id="' + ST + '"]');
      if (b) b.classList.add('living');
    }
    bindFaceFallback(box);
    lampFillBrief();
    if (lampPanelIsOpen()) renderLampPanel();   // 开着的时候跟上选择状态
  }

  /* 顶栏触发条的第二行：直播中 + 标题 / 未开播。走 /api/live/brief（30 秒缓存），
     不碰状态面板那套重接口；失败只写「状态未知」，不弹错、不重试刷屏。 */
  function lampFillBrief() {
    var box = document.getElementById('station-lamps');
    if (!box) return;
    var sub = box.querySelector('.lt-sub');
    if (!sub) return;
    var cur = findStation(ST);
    if (!cur) { sub.textContent = '未选择主播'; return; }
    var key = cur.id + '@' + (cur.room || '');

    function paint(d) {
      if (!sub.isConnected) return;
      if (!d) { sub.textContent = '直播状态未知'; return; }
      if (d.error && !d.living) { sub.textContent = '状态未知 · 点击选择主播'; return; }
      if (d.living) {
        sub.textContent = '直播中' + (d.title ? ' · ' + d.title : '');
        sub.classList.add('on');
      } else {
        sub.textContent = '未开播';      // 房间号对用户没用，选择结果也不依赖它
        sub.classList.remove('on');
      }
      sub.title = d.living ? (d.title || '直播中') : '当前未开播';
    }

    if (lampBrief.key === key && lampBrief.data) paint(lampBrief.data);
    if (lampBrief.key === key && Date.now() - lampBrief.at < LAMP_BRIEF_TTL) return;
    var seq = ++lampBrief.seq;
    fetch('/api/live/brief?station=' + encodeURIComponent(cur.id))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (seq !== lampBrief.seq) return;         // 晚回来的旧响应不许覆盖
        lampBrief = { key: key, at: Date.now(), data: d || null, seq: seq };
        paint(d || null);
      })
      .catch(function () {
        if (seq === lampBrief.seq) paint(null);
      });
  }

  function lampPanelEl() { return document.getElementById('lamp-panel'); }
  function lampPanelIsOpen() {
    var p = lampPanelEl();
    return !!(p && !p.hidden);
  }

  function renderLampPanel() {
    var p = lampPanelEl();
    if (!p) return;
    var list = STATIONS || [];
    var mode = lampMode();
    if (!list.length || !lampCollapsed()) { p.hidden = true; return; }
    var title = '<div class="lp-title">点亮谁就看谁（可多选，右键只看这一位）</div>';
    var body;
    if (mode === 'select') {
      body = title + '<div class="lp-list">' + list.map(function (s) {
        var on = ST_SET.indexOf(s.id) >= 0;
        return '<button type="button" class="lp-row' + (on ? ' on' : '') + '"'
          + ' data-id="' + esc(s.id) + '" role="menuitemcheckbox"'
          + ' aria-checked="' + (on ? 'true' : 'false') + '">'
          + '<i class="lp-dot" style="--lc:' + esc(s.accent || '#8a8a95') + '"></i>'
          + '<span class="lp-name">' + esc(s.name || s.id) + '</span>'
          + (s.main ? '<span class="lp-badge">主站</span>' : '')
          + '<span class="lp-check" aria-hidden="true">' + (on ? '✓' : '') + '</span>'
          + '</button>';
      }).join('') + '</div>';
    } else if (mode === 'popover') {
      body = title + '<div class="lp-cards">' + list.map(function (s) {
        var on = ST_SET.indexOf(s.id) >= 0;
        return '<button type="button" class="lp-card' + (on ? ' on' : '') + '"'
          + ' data-id="' + esc(s.id) + '" aria-pressed="' + (on ? 'true' : 'false') + '">'
          + '<span class="lp-ava">' + faceHtml(s.face, 'lp-ava-img', s.name || s.id) + '</span>'
          + '<b>' + esc(s.short || s.name || s.id) + '</b>'
          + (s.main ? '<em>主站</em>' : '')
          + '<i class="lp-check" aria-hidden="true">' + (on ? '✓' : '') + '</i></button>';
      }).join('') + '</div>';
    } else {
      body = title + '<div class="lp-lamps">' + list.map(function (s) {
        return lampBtn(s, ST_SET.indexOf(s.id) >= 0);
      }).join('') + '</div>';
    }
    p.className = 'lamp-panel'
      + (mode === 'select' ? ' is-list' : mode === 'popover' ? ' is-cards' : '');
    p.innerHTML = body;
    bindFaceFallback(p);
  }

  function openLampPanel() {
    var p = lampPanelEl();
    var dock = document.getElementById('lamp-dock');
    if (!p || !dock || !lampCollapsed()) return;
    renderLampPanel();
    var r = dock.getBoundingClientRect();
    var bar = document.querySelector('.topbar');
    /* 灯条是垂直居中的，它的底边比顶栏底边还高几个像素 —— 直接贴 r.bottom
       会压住顶栏那 1~2px 的边框。取两者的较大值，保证浮层整体在顶栏下方。 */
    var floor = bar ? bar.getBoundingClientRect().bottom : r.bottom;
    p.hidden = false;
    p.style.top = Math.round(Math.max(r.bottom, floor) + 8) + 'px';
    p.style.right = Math.max(10, Math.round(window.innerWidth - r.right)) + 'px';
    var btn = dock.querySelector('[data-lamp-open]');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }

  function closeLampPanel() {
    var p = lampPanelEl();
    var dock = document.getElementById('lamp-dock');
    if (!p || p.hidden) return;
    p.hidden = true;
    var btn = dock && dock.querySelector('[data-lamp-open]');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  /* 悬停展开 / 移开收起：两条延迟都要有 ——
     立刻收起会让「从 +N 移到面板」这一小段空隙把面板关掉。 */
  function bindLampPanel() {
    var dock = document.getElementById('lamp-dock');
    var p = lampPanelEl();
    if (!dock || !p || dock.getAttribute('data-lamp-bound') === '1') return;
    dock.setAttribute('data-lamp-bound', '1');
    dock.addEventListener('mouseenter', function () {
      if (!lampCollapsed()) return;
      clearTimeout(lampHoverTimer);
      lampHoverTimer = setTimeout(openLampPanel, 120);
    });
    dock.addEventListener('mouseleave', function () {
      clearTimeout(lampHoverTimer);
      lampHoverTimer = setTimeout(function () {
        if (p.matches(':hover')) return;        // 鼠标已经移到面板上
        closeLampPanel();
      }, 200);
    });
    p.addEventListener('mouseenter', function () { clearTimeout(lampHoverTimer); });
    p.addEventListener('mouseleave', function () {
      clearTimeout(lampHoverTimer);
      lampHoverTimer = setTimeout(closeLampPanel, 160);
    });
    /* 点 +N / 触发器 = 固定打开（触屏没有 hover）；点 .lamp 仍走原来的开关逻辑 */
    dock.addEventListener('click', function (e) {
      var t = e.target.closest ? e.target.closest('[data-lamp-open]') : null;
      if (!t) return;
      e.stopPropagation();
      if (lampPanelIsOpen()) closeLampPanel(); else openLampPanel();
    });
    /* 面板里点谁就切谁（三种形态共用） */
    p.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-id]') : null;
      if (!b) return;
      toggleStation(b.getAttribute('data-id'));
    });
    p.addEventListener('contextmenu', function (e) {
      var b = e.target.closest ? e.target.closest('[data-id]') : null;
      if (!b) return;
      e.preventDefault();
      var id = b.getAttribute('data-id');
      if (ST_SET.length === 1 && ST_SET[0] === id) return;
      ST_SET = [id];
      applyStationSet();
    });
    document.addEventListener('click', function (e) {
      if (!lampPanelIsOpen()) return;
      if (!e.target || e.target.isConnected === false) return;   // 同上：重渲染后的旧节点
      if (p.contains(e.target) || dock.contains(e.target)) return;
      closeLampPanel();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeLampPanel();
    });
    window.addEventListener('scroll', closeLampPanel, { passive: true });
    window.addEventListener('resize', closeLampPanel);
  }

  function toggleStation(id) {
    var i = ST_SET.indexOf(id);
    if (i >= 0) ST_SET.splice(i, 1);
    else ST_SET.push(id);
    if (!ST_SET.length) {
      // 不允许全灭：页面总得有个主体。回到主站。
      var mains = STATIONS.filter(function (s) { return s.main; });
      ST_SET = [(mains[0] || STATIONS[0] || {}).id || ''];
    }
    applyStationSet();
  }

  /* 把当前 ST_SET 应用生效：写盘、重画灯、切主题、延迟重载。
     左键（toggleStation）与右键（独显）共用这一段 —— 否则重载/遮罩那套逻辑要写两遍。 */
  function applyStationSet() {
    ST = ST_SET[0];
    saveStations();
    renderLamps();
    // 视觉反馈不等重载：主题色/扫过动画立刻按新的主位走
    var nxt = findStation(ST);
    if (nxt) {
      ST_NAME = nxt.name || nxt.short || '';
      syncDocTitle();                 // 换主播时标签标题立刻跟上，不等 220ms 后的重载
    }
    if (nxt && nxt.accent) {
      // 点亮的板块不止一个时，主题色取它们混出来的那一个（扫过动画同色）
      var mixed = mixAccents(ST_SET) || nxt.accent;
      ST_TINT = stationTint(ST_SET);
      applyTheme(mixed);
      try { sessionStorage.setItem('xl_sweep', mixed); } catch (e) { /* 忽略 */ }
    }
    /* 重载那一小段会露出「骨架态」（框架在、内容是空的），和切换前的画面一比
       就是一次突变 —— 用户说的「明显卡顿」主要就是它。
       所以这里先把底色记下来、过一小会儿再盖遮罩：
         · 不立刻盖，是为了让用户先看见「灯亮了 / 颜色变了」这个反馈；
         · 记的是**当前**（已经过渡到目标板块）的 --bg，新页面在最早时机用同一个色铺底，
           于是重载前后的背景是连续的，中间那段空窗就变成「颜色停留」。
       具体怎么用见 index.html 里那段内联脚本。 */
    if (veilTimer) clearTimeout(veilTimer);
    veilTimer = setTimeout(function () {
      try {
        sessionStorage.setItem('xl_veil', JSON.stringify({
          bg: getComputedStyle(document.documentElement).getPropertyValue('--bg').trim() || '#08080a',
          at: Date.now()
        }));
      } catch (e) { /* 忽略 */ }
      document.documentElement.classList.add('switching');
    }, 90);        // 跟着缩短的合并延迟一起提前，保证重载那一下遮罩已经盖得差不多
    /* 延迟重载：把连着点几下的操作合并成一次重载（点亮 4 位只刷一次页面）。
       数据源变了必须重建时间轴，整页重载是最省事也最不容易错的做法
       —— 清单与分段都带缓存，重载后列表基本是立刻出来的。

       实测这段延迟是整个切换耗时的绝对大头：点灯→重载开始 342ms，
       而重载本身（重载开始→首行渲染）只要 **22ms**。
       340ms 是照着「连点也要能合并」定的，但人的连点间隔多在 150~250ms，
       220ms 一样合得住，单点却少了 120ms。 */
    if (lampTimer) clearTimeout(lampTimer);
    lampTimer = setTimeout(function () { location.reload(); }, 220);
  }

  function mountStationPicker() {
    var box = document.getElementById('station-lamps');
    if (!box) return;
    fetchStations().then(function (list) {
      if (!list.length) return;
      // 选择里可能有已经不存在的板块（用户改了 stations.json）→ 剔除；空了就回主站
      var ids = list.map(function (s) { return s.id; });
      ST_SET = ST_SET.filter(function (x) { return ids.indexOf(x) >= 0; });
      if (!ST_SET.length) {
        var mains = list.filter(function (s) { return s.main; });
        ST_SET = [(mains[0] || list[0]).id];
        ST = ST_SET[0];
        saveStations();
      }
      renderLamps();
      renderMixedNote();
      bindLampPanel();
      box.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('.lamp') : null;
        if (b) toggleStation(b.getAttribute('data-id'));       // 左键：加入 / 退出混合
      });
      /* 右键 = 独显这一位：把选择收成只剩它。
         ⚠️ 不能复用 toggleStation —— 那是"反转"，右键点到已亮的灯会变成取消，
            而用户要的是"只看这一位"。 */
      box.addEventListener('contextmenu', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('.lamp') : null;
        if (!b) return;
        e.preventDefault();                                     // 别弹浏览器右键菜单
        var id = b.getAttribute('data-id');
        if (ST_SET.length === 1 && ST_SET[0] === id) return;     // 已经是独显，什么都不用做
        ST_SET = [id];
        applyStationSet();
      });
      var note = document.getElementById('mixed-note');
      if (note) {
        note.addEventListener('click', function (e) {
          var b = e.target && e.target.closest ? e.target.closest('.mst') : null;
          if (!b) return;
          var id = b.getAttribute('data-src');
          state.onlySrc = (state.onlySrc === id) ? '' : id;   // 再点一下恢复全部
          renderList();
        });
      }
      fetch('/api/live/playinfo').then(function (r) { return r.json(); })
        .then(function (d) { if (d && d.living) renderLamps(true); })
        .catch(function () { /* 离线忽略 */ });
    });
  }

  /* 混合播放的说明条。多位时列表里会交替出现几个人的内容，
     不说明一下会被当成「数据串了」。 */
  function renderMixedNote() {
    var box = document.getElementById('mixed-note');
    if (!box) return;
    if (ST_SET.length < 2) { box.hidden = true; return; }
    var names = ST_SET.map(function (id) {
      var s = findStation(id);
      return { id: id, name: s ? (s.short || s.name) : id, color: (s && s.accent) || '#8a8a95' };
    });
    /* 每位给一个可点的胶囊（带条数）：
       列表是按发布时间倒序的，内容少的那位可能排到好几页之后 ——
       点一下名字就能单独看 TA，顺便确认「确实合进来了」。 */
    var counts = {};
    (state.all || []).forEach(function (p) {
      if (p._sid) counts[p._sid] = (counts[p._sid] || 0) + 1;
    });
    box.innerHTML = '正在<b>混合播放</b>：'
      + names.map(function (n) {
          var on = state.onlySrc === n.id;
          return '<button type="button" class="mst' + (on ? ' on' : '') + '"'
            + ' data-src="' + esc(n.id) + '" style="--lc:' + esc(n.color) + '"'
            + ' title="' + esc(n.name + '（' + (counts[n.id] || 0) + ' 个节目）'
              + (on ? '，点一下看全部' : '，点一下只看 TA')) + '">'
            + '<i></i>' + esc(n.name) + '<b>' + (counts[n.id] || 0) + '</b></button>';
        }).join('<span class="msep">+</span>')
      + '<span class="mcnt">' + (state.onlySrc
          ? '只在看这一位，点名字恢复全部'
          : '共 ' + (state.all || []).length + ' 个节目') + '</span>';
    box.hidden = false;
  }

  /* ================= 监控室（多路同看） =================
     一个视图同时满足「同时看多人」与「监控室」：每格一路，可切内容源。
     音频策略：默认全部静音，点 🔊 只开这一路 —— 几路声音混在一起没法听。 */
  var multiPlayers = [];
  /* 重连定时器也要一起纳管：断流时 connect() 会挂一个 3 秒后重连的 setTimeout，
     只清播放器不清定时器的话，回调会在**已经离开监控室**之后照样跑，
     在已弃用的 <video> 上再接一路流 —— 反复进出就会累积孤儿连接。 */
  var multiTimers = [];

  /* 进监控室前把回放彻底摘掉。
     ⚠️ 监控室自己就要拉 4 路直播流，回放在后台继续解码的话会同时听到两路声音、
     还白占带宽（用户 2026-10-18 反馈「从 24 小时频道跳到监控室，后台还在放录播」）。
     这里可以放心 removeAttribute('src') + load()：监控室用的是 #multi-grid 里
     另一批 <video>，完全不碰 el.player，所以不存在 dash 抢元素的问题。
     返回时由 setView 调 resumeReplay() 重新拉起。 */
  function pauseReplayForMulti() {
    destroyDash();
    try {
      el.player.pause();
      el.player.removeAttribute('src');
      el.player.load();
    } catch (e) { /* 元素还没就绪，忽略 */ }
  }

  function multiTeardown() {
    Object.keys(cellChatRef).forEach(function (id) {
      chatUnwatch(cellChatRef[id], 'cell:' + id);
    });
    cellChatRef = {};
    multiTimers.forEach(function (t) { clearTimeout(t); });
    multiTimers = [];
    multiPlayers.forEach(function (p) {
      try { p.destroy(); } catch (e) { /* 已经销毁 */ }
    });
    multiPlayers = [];
    mfPickedKey = '';          // 拆过之后墙上没格子了：下次必须重建（见 renderFollowGrid）
  }

  function multiQnChoice() {
    var s = document.getElementById('multi-qn');
    return s ? s.value : 'min';
  }

  /* 监控室的取流地址走 WebSocket。原因不是「WS 更快」，而是**连接数**：
     浏览器对同一个源只给 6 条 HTTP/1.1 连接，而每路直播都是一条永不结束的响应 ——
     6 路之后同源的一切请求（连心跳 /api/ping 都算）全部排队，表现就是「开多了
     后面的格子一直卡在正在获取开播状态」（实测 10 格里恰好前 6 格在播）。
     WebSocket 不占那 6 条；mpegts.js 见到 ws:// 会自动用内置的 WebSocket 加载器。 */
  function multiWsUrl(qs) {
    return (location.protocol === 'https:' ? 'wss://' : 'ws://')
      + location.host + '/api/live/ws?' + qs;
  }

  function multiPickQn(choice, qualities) {
    var list = (qualities || []).slice();
    if (!list.length) return 250;
    var lowest = list.reduce(function (a, b) { return (a.qn <= b.qn ? a : b); });
    if (choice === 'min') return lowest.qn;
    var want = parseInt(choice, 10);
    var hit = list.filter(function (q) { return q.qn === want; })[0];
    return hit ? hit.qn : lowest.qn;      // 该主播没有这一档就退到最低档
  }

  /* 缩放热区：**八个方向**都能拖（四边 + 四角）。
     用户反馈「变换框被遮住」—— 浮在页面右下角的主播状态胶囊会压住卡片的右下角，
     只留那一个角根本够不着；改成贴着卡片四周都能捏，就不怕被别的浮层盖住。
     自由布局下才显示（CSS 控制），其中右下角带可见的斜纹提示。 */
  var MS_HANDLES = ['n', 's', 'w', 'e', 'nw', 'ne', 'sw', 'se'];

  function msHandlesHtml() {
    return MS_HANDLES.map(function (d) {
      return '<i class="ms-h ms-h-' + d + '" data-hd="' + d + '"></i>';
    }).join('');
  }

  /* 每一路的音量存档：`xl_msvol` → {格子 data-id: 0~100}。

     ⚠️ 为什么必须落盘 + 建格子时回填（用户 2026-11-28 反馈「调好音量，点刷新开播状态
     或刷新网页就归零」）：`msBarHtml()` 给滑杆写死 `value="0"`、`<video muted>`，
     而「刷新开播状态 / 刷新网页」都会 multiTeardown() 把整墙格子销毁重建 ——
     新格子的音量天然是 0，之前调的那一档没有任何地方记得。
     键用格子的 data-id（板块 = 主播 id、关注 = mid），与画质/流的路由键一致。 */
  var KEY_MSVOL = 'xl_msvol';

  function msVolMap() {
    var d = store.get(KEY_MSVOL, null);
    return (d && typeof d === 'object' && !Array.isArray(d)) ? d : {};
  }

  function msVolGet(id) {
    var n = Number(msVolMap()[id]);
    /* 读不懂 / 越界 → 一律当「没设过」= 静音。
       这里**不**像播放器那样截到边界：监控墙的基线是静音，一个坏值若被截成 100
       就是刷新后突然满音量放出来，比没声音更糟。 */
    if (!isFinite(n) || n < 0 || n > 100) return 0;
    return Math.round(n);
  }

  function msVolSave(id, pct) {
    if (!id) return;
    var m = msVolMap();
    m[id] = Math.min(100, Math.max(0, Math.round(Number(pct) || 0)));
    store.set(KEY_MSVOL, m);
  }

  /* 把存档回填到这一格：滑杆位置 + <video>.volume/.muted。
     建格子、单路重连、看门狗重连都会走到 startMultiCell，在那里调一次即可。 */
  function msVolApply(cell) {
    if (!cell) return;
    var id = cell.getAttribute('data-id') || '';
    var pct = msVolGet(id);
    var s = cell.querySelector('.ms-vol');
    var v = cell.querySelector('video');
    if (s) s.value = String(pct);
    /* ⚠️ 隐藏（最小化）的那一路必须**保持静音**：音量档位照旧存着，但声音不能放出来。
       以前这里只看 pct，于是「刷新开播状态」重建格子后，之前被隐藏的那一路
       会按存档把声音重新打开 —— 用户听到的就是「隐藏的主播音量被重置/误改」。 */
    if (v) { v.volume = pct / 100; v.muted = (pct === 0) || !!multiHidden[id]; }
  }

  /* 格子底栏（两个来源共用）：名字 + 状态 + 单路画质 + 音量 + 独奏/全屏/聚焦。
     参照 DD_Monitor：每一路都能独立调音量与画质，而不是只有全局档。
     末尾的 .ms-h* 是「自由」布局下的拖动/缩放手柄，别的布局里由 CSS 藏起来。 */
  function msBarHtml(tag, name, accent, room) {
    /* 「打开原直播间」：用 <a target=_blank> 而不是按钮里 window.open ——
       弹窗拦截、右键/中键新标签页、读屏器语义都更可靠。
       号不是纯数字（没配直播间 / 关注源缺字段）就不放这个按钮，点了也没意义。 */
    var open = /^\d+$/.test(String(room || ''))
      ? '<a class="ms-btn" data-act="open" href="https://live.bilibili.com/' + esc(room) + '"'
        + ' target="_blank" rel="noopener noreferrer"'
        + ' aria-label="在新标签页打开原直播间" title="在新标签页打开原直播间">↗</a>'
      : '';
    return '<div class="ms-bar">'
      + '<span class="ms-tag" style="background:' + esc(accent) + '">' + esc(tag) + '</span>'
      + '<span class="ms-name">' + esc(name) + '</span>'
      /* 音量条在**左**（名字后、状态前）：B 站直播页的排法；v1.9.73 起从右侧按钮组挪过来 */
      + '<input class="ms-vol" data-act="vol" type="range" min="0" max="100" value="0" title="这一路的音量">'
      + '<span class="ms-state" data-role="state" title="双击卡片可只重连这一路">—</span>'
      + '<span class="ms-btns">'
      + '<select class="ms-qn" data-act="qn" title="这一路的画质"></select>'
      // 图标按钮必须有 aria-label：只有 title 时读屏器只会念出 emoji 本身
      + '<button class="ms-btn" data-act="solo" type="button" aria-label="只开这一路的声音"'
      + ' aria-pressed="false" title="只开这一路的声音">🔇</button>'
      + '<button class="ms-btn" data-act="full" type="button" aria-label="这一路全屏"'
      + ' title="这一路全屏">⛶</button>'
      + '<button class="ms-btn" data-act="zoom" type="button" aria-label="聚焦或取消聚焦这一路"'
      + ' aria-pressed="false" title="聚焦 / 取消聚焦">⤢</button>'
      + '<button class="ms-btn ms-dm-btn" data-act="dm" type="button"'
      + ' aria-label="这一路的弹幕开关" aria-pressed="false"'
      + ' title="弹幕开关（每格独立）">弹</button>'
      + open
      + '</span></div>'
      + msHandlesHtml();
  }

  /* 格子的「没有画面」状态：头像 + 名字 + 带状态点的说明。
     以前只有一个 15px 的名字加一行 12px 小字，铺满整面墙时（只有一位主播）
     就是一块 900×580 的黑板。头像和字号现在跟着格子尺寸走（容器查询）。 */
  function msOffHtml(name, face, status) {
    return '<div class="ms-off">'
      + '<span class="ms-av">' + faceHtml(face, 'ms-av-img', name) + '</span>'
      + '<b>' + esc(name) + '</b>'
      + '<span class="ms-off-sub"><i class="ms-dot" aria-hidden="true"></i>'
      + '<em>' + esc(status || '正在获取开播状态…') + '</em></span>'
      + '</div>';
  }

  /* 格子左上角的「最小化」：与底栏同一条显隐规则（悬停 / 键盘聚焦才浮出）。
     用 SVG 而不是字符/emoji：它是窗口操作，跟底栏那三个媒体操作不是一类。 */
  function msMinHtml() {
    return '<button class="ms-btn ms-min" data-act="min" type="button"'
      + ' aria-label="最小化这一路" title="最小化（随时可恢复）">'
      + '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2"'
      + ' stroke-linecap="round" aria-hidden="true"><path d="M3.5 8h9"/></svg></button>';
  }

  function multiCellHtml(s) {
    var accent = s.accent || '#8a8a95';
    var picked = ST_SET.indexOf(s.id) >= 0;
    return '<div class="ms-cell loading' + (picked ? ' picked' : '') + '"'
      + ' data-id="' + esc(s.id) + '" style="--lc:' + esc(accent) + '">'
      + '<video muted playsinline></video>'
      + msMinHtml()
      + msOffHtml(s.short || s.name, s.face, '正在获取开播状态…')
      + '<div class="ms-dm" hidden></div>'
      + msBarHtml(s.tag || '', s.short || s.name, accent, s.room) + '</div>';
  }

  function startMultiCell(s, cell, src) {
    src = src || {};                     // 「关注的直播」传 {info, stream}：按 uid 查、按房间取
    cell._s = s;                         // 单路画质/音量控件要按格重启，把数据挂在格子上
    cell._src = src;
    applyCellChat(cell);
    /* 音量回填必须在这里：新建的格子是 `muted` + 滑杆 0，不读存档就等于把用户调好的
       音量清零（刷新开播状态 / 刷新网页都会重建格子）；单路重连也走这条路。 */
    msVolApply(cell);
    /* 代次：同一个格子可能被重启多次（换画质、双击卡片重连、看门狗重连），
       每次重启都挂一只看门狗 —— 旧的那只必须能认出自己过期了，
       否则几只狗同时咬同一格，会各自销毁对方刚建好的 player。 */
    cell._gen = (cell._gen || 0) + 1;
    var gen = cell._gen;
    var video = cell.querySelector('video');
    var off = cell.querySelector('.ms-off');
    var sub = cell.querySelector('.ms-off-sub');
    var stateEl = cell.querySelector('[data-role="state"]');
    var maxTry = 2;                      // 断流重连次数
    /* 看门狗的基准必须跟**这一次连接**绑定，见 watchdog 那段注释。
       lastT：见过的最新播放位置；lastProgress：最近一次真的在动的时刻；
       loadedAt：本次连接开始装载的时刻（装载期不算卡住）。 */
    var lastT = -1, lastProgress = Date.now(), loadedAt = Date.now(), stallN = 0;

    function live(title) {
      if (title) cell._title = title;
      stateEl.textContent = title || cell._title || '直播中';
      if (off) off.style.display = 'none';
    }

    function offline(text) {
      if (stateEl) stateEl.textContent = text;
      if (off) {
        off.style.display = '';
        // ⚠️ 只写 <em>：整块 textContent 会把状态点一起删掉，下一次就只剩一行字
        var em = sub && sub.querySelector('em');
        if (em) em.textContent = text;
        else if (sub) sub.textContent = text;
      }
      cell.classList.remove('loading');
    }

    function connect(qualities, attempt) {
      if (typeof mpegts === 'undefined') { offline('播放库缺失（assets/mpegts.js）'); return; }
      if (!cell.isConnected) return;     // 这一格已被移除（取消勾选），别再连
      /* ⚠️ 复用同一个 <video> 重新接 MSE 之前，必须先把上一路的 src 摘掉。
         mpegts 的 destroy() 只断开 MediaSource，元素上残留的 blob: src 会让新的
         player attach 失败 —— 表现正是「重连了 5 次、服务端取流都成功、画面还是不动」。
         摘 src + load() 把元素复位到 EMPTY，新 MediaSource 才接得上。 */
      try { video.pause(); } catch (e) { /* 还没源 */ }
      if (video.src) {
        video.removeAttribute('src');
        try { video.load(); } catch (e) { /* 忽略 */ }
      }
      /* ⚠️ 上面这一下会让 currentTime 归零、从头再走。看门狗的基准不同步复位，
         重连之后「有前进」就永远不成立（旧的绝对位置再也追不上）→ 明明在播却
         连报 6 次卡住、锁死在「画面已停止」，只能点一下卡片才恢复。
         这里复位时间基准，装载期另由 loadedAt 给预算。 */
      lastT = -1;
      lastProgress = Date.now();
      loadedAt = Date.now();
      var qn = cell._qn || multiPickQn(multiQnChoice(), qualities);   // 单路选择优先于全局
      var p = mpegts.createPlayer({
        type: 'flv', isLive: true,
        url: src.stream ? src.stream(qn)
          : multiWsUrl('station=' + encodeURIComponent(s.id) + '&qn=' + qn),
        /* 抖动缓冲必须留：关掉 stash 时数据一到就直接塞 MSE，
           网络稍有停顿（或服务端按大片推流）缓冲立刻见底 → waiting；
           此时追帧再 seek 一次，可能落到还没数据的区间上，画面就永久定住。 */
        enableStashBuffer: true,
        stashInitialSize: 256,                    // KB，约 2 秒的余量
        /* 追帧阈值别用默认的 1.5s / 0.5s：默认值卡一下就会连续 seek，
           每次 seek 都可能踩空。放宽到「落后 3 秒才追、追到只剩 1 秒」。 */
        liveBufferLatencyChasing: true,
        liveBufferLatencyMaxLatency: 3,
        liveBufferLatencyMinRemain: 1
      });
      cell._p = p;
      p.attachMediaElement(video);
      p.load();
      try {
        var pr = p.play();
        if (pr && typeof pr.catch === 'function') pr.catch(function () {
          /* 刷新后没有用户手势：浏览器会拦下「带声音的自动播放」（存档里音量 > 0 时）。
             先静音把画面放出来，滑杆与存档都保持原样 —— 用户碰一下滑杆就恢复声音；
             不这么做的话，整格会停在「还没开始」并被看门狗判成卡死。 */
          if (!video.muted) {
            video.muted = true;
            try { p.play(); } catch (e2) { /* 还是不行就等用户点 */ }
          }
        });
      } catch (e) { /* 浏览器可能要求手势 */ }
      p.on(mpegts.Events.ERROR, function () {
        try { p.destroy(); } catch (e) { /* 已销毁 */ }
        if (cell._p === p) cell._p = null;
        if (!cell.isConnected) return;   // 格子已移除：别再挂重连定时器
        if (attempt < maxTry) {
          stateEl.textContent = '连接中断，重连中…（' + (attempt + 1) + '/' + maxTry + '）';
          multiTimers.push(setTimeout(function () { connect(qualities, attempt + 1); }, 3000));
        } else {
          var manual = cell._manual;      // 手动重连失败 → 文案要说清楚「再点一次卡片」
          cell._manual = false;
          offline(manual ? '重连失败，双击卡片再试'
                         : '连接中断，双击卡片或「刷新开播状态」重试');
        }
      });
      /* 键取「格子的 DOM id」而不是 s.id：关注源的数据里根本没有 id 字段
         （只有 mid），以前这里存进去的是 undefined —— 于是**所有关注格共用同一个键**，
         换一路的画质会把其它几路一起 destroy，取消勾选时也匹配不上、流不会被销毁。
         格子的 data-id 两个来源都稳定（板块是主播 id、关注是 mid）。 */
      p._cellKey = cell.getAttribute('data-id') || s.id;
      multiPlayers.push(p);
    }

    /* ---------------------------------------------------------- 卡住看门狗
       mpegts 对「画面不动但连接还活着」是不发 ERROR 的：MSE 里 seek 到空区间、
       或解码队列被浏览器挂起时，就表现为「画面定住、底栏还写着直播中」，
       以前只能整页刷新。这里只认一个事实：currentTime 有多久没往前走了
       —— 按「最近一次前进的时刻」算，不用连续计数（追帧 seek 会让 currentTime
       来回跳，计数会被这些小跳重置，反而永远不触发）。
       超过 12 秒没前进 → 销毁这一路重连（退避 2/4/6…秒，最多 5 次）。

       ⚠️ 2026-11-13 修误报：判据的基准**必须随每次 connect() 复位**。
       重连会把 <video> 的 src 摘掉重接，currentTime 从 0 重走；基准若留着重连前的
       绝对位置（比如看了半小时 = 1800），新流要再放半小时才能超过它 ——
       中间每 12 秒判一次「没前进」，连判 6 次就锁死在「画面已停止」，
       而画面其实一直在正常播。实测（1600×900，播 40 秒后人为定住）：
       重连后 t 从 0 一路涨到 30，文案仍停在「画面已停止」，只能双击卡片才恢复。
       现在：connect() 里复位 lastT/lastProgress/loadedAt；装载期（readyState<2）
       给 20 秒预算；时间轴回退（< lastT-1，被追帧拉回或换了媒体）也按重新计时。 */
    var dog = setInterval(function () {
      if (!cell.isConnected || state.view !== 'multi' || cell._gen !== gen) {
        clearInterval(dog);
        return;
      }
      var t = video.currentTime;
      if (video.readyState < 2) {
        /* 连首帧都还没有：这是「还没开始」，不是「卡住」。装载期间不断续期，
           超过 20 秒才算真的连不上，落到下面按卡死处理。 */
        if (Date.now() - loadedAt < 20000) { lastProgress = Date.now(); return; }
      } else if (t > lastT + 0.2 || t < lastT - 1) {
        lastT = t;
        lastProgress = Date.now();
        if (stallN) { stallN = 0; live(); }          // 恢复后把退避与文案清掉
        return;
      }
      if (Date.now() - lastProgress < 12000) return;
      if (video.paused) {                            // 被浏览器挂起：先叫一次 play()
        try {
          var pr2 = video.play();
          if (pr2 && typeof pr2.catch === 'function') pr2.catch(function () {});
        } catch (e) { /* 需要手势 */ }
        return;                                      // 下一轮还不动就按卡死处理
      }
      lastProgress = Date.now();
      if (++stallN > 5) { offline('画面已停止，双击卡片或「刷新开播状态」重试'); return; }
      var dead = cell._p;
      if (dead) {
        try { dead.destroy(); } catch (e) { /* 已销毁 */ }
        cell._p = null;
        multiPlayers = multiPlayers.filter(function (x) { return x !== dead; });
      }
      stateEl.textContent = '画面停住，正在重连…（' + stallN + '）';
      multiTimers.push(setTimeout(function () {
        if (cell.isConnected && state.view === 'multi') connect(cell._qs || [], 0);
      }, Math.min(30000, 2000 * stallN)));
    }, 3000);
    multiTimers.push(dog);

    fetch(src.info || '/api/live/playinfo?station=' + encodeURIComponent(s.id))
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (state.view !== 'multi') return;   // 同上：等开播状态回来时可能已经切走了
        cell.classList.remove('loading');
        var sel = cell.querySelector('.ms-qn');
        if (sel && d && d.qualities && d.qualities.length) {
          sel.innerHTML = d.qualities.map(function (x) {
            return '<option value="' + x.qn + '">' + esc(x.desc || x.qn) + '</option>';
          }).join('');
          sel.value = String(cell._qn || d.current_qn || d.qualities[0].qn);
        }
        /* 状态查不到 ≠ 没开播：这一格若已经在播，绝不能把遮罩拉上来挡住画面；
           没画面的格子只把文案改成「暂时不可用」，下一次刷新会再试。 */
        if (d && d.unknown) {
          if (!cell._p) offline('开播状态暂时不可用（B 站限流）');
          else if (stateEl && !cell._title) stateEl.textContent = '直播中';
          return;
        }
        if (!d || !d.living) {
          cell._manual = false;          // 手动重连碰到「没开播」：这不是重连成功
          offline(d && d.title ? ('未开播 · ' + d.title) : '未开播');
          return;
        }
        cell._qs = d.qualities || [];        // 看门狗重连时直接用这份档位表
        if (cell._manual) {                  // 手动重连成功：给一条明确回执，4 秒后回到标题
          cell._manual = false;
          stateEl.textContent = '已重新连接 · ' + (d.title || '直播中');
          if (off) off.style.display = 'none';
          multiTimers.push(setTimeout(function () {
            if (cell.isConnected && state.view === 'multi') live(d.title);
          }, 4000));
        } else {
          live(d.title);
        }
        connect(d.qualities, 0);
      })
      .catch(function () { offline('开播状态获取失败'); });
  }

  function multiSolo(cell) {
    var btn = cell.querySelector('[data-act="solo"]');
    var on = !btn.classList.contains('on');
    Array.prototype.forEach.call(document.querySelectorAll('.ms-cell'), function (c) {
      var v = c.querySelector('video');
      var b = c.querySelector('[data-act="solo"]');
      var self = (c === cell);
      // 隐藏（最小化）的那一路即便被「独奏」扫到也不能出声
      var audible = on && self && !multiHidden[c.getAttribute('data-id')];
      if (v) v.muted = !audible;
      if (b) {
        b.classList.toggle('on', audible);
        b.textContent = audible ? '🔊' : '🔇';
        b.setAttribute('aria-pressed', audible ? 'true' : 'false');
      }
      c.classList.toggle('muted-off', audible);
    });
  }

  /* ⤢ = 聚焦：这一格变成主画面（占上半屏），其余格在下面一排平铺 —— 再点一次取消。
     以前这里是「独占放大」（其余格隐藏）—— 那种效果现在由布局「1」覆盖。
     真实布局在 applyMultiLayout 里算：这里只改「聚焦谁」。 */
  function multiFocus(cell) {
    var id = cell.getAttribute('data-id');
    var same = (multiFocusId === id);
    multiFocusId = same ? '' : id;
    applyMultiLayout();
    if (same) {
      /* 退出聚焦：左侧栏从「发送弹幕」换回关注列表（只有聚焦打开的那次才关） */
      if (multiChatOpen && multiChatFromFocus) closeMultiChat();
      return;
    }
    /* 聚焦成功才换左栏：只剩一路时 applyMultiLayout 会清掉聚焦，那时不该开面板 */
    if (multiFocusId === id) openMultiChat(cell, true);
  }

  /* ---------------------------------------------------------- 最小化 / 恢复

     隐藏的是「窗口」而不是这一路：格子留在 DOM 里、视频照常跑，恢复时立刻有画面。
     隐藏前先把声音关掉 —— 否则画面没了、声音还在，用户找不到是哪儿在响。
     恢复入口挂在工具条（只有真隐藏了才出现），点开能逐个恢复或全部恢复。 */

  function hiddenIds() {
    var grid = document.getElementById('multi-grid');
    if (!grid) return [];
    return Array.prototype.filter.call(grid.querySelectorAll('.ms-cell'), function (c) {
      return multiHidden[c.getAttribute('data-id')];
    }).map(function (c) { return c.getAttribute('data-id'); });
  }

  function multiMinimize(cell) {
    var id = cell.getAttribute('data-id');
    if (!id || multiHidden[id]) return;
    var v = cell.querySelector('video');
    if (v) v.muted = true;
    var solo = cell.querySelector('[data-act="solo"]');
    if (solo) {
      solo.classList.remove('on');
      solo.textContent = '🔇';
      solo.setAttribute('aria-pressed', 'false');
    }
    cell.classList.add('ms-mining');            // 退场：稍微缩一下再让出位置
    setTimeout(function () {
      cell.classList.remove('ms-mining');
      multiHidden[id] = true;
      if (multiFocusId === id) multiFocusId = '';
      applyMultiLayout();
    }, 150);
  }

  function multiRestore(id) {
    if (!multiHidden[id]) return;
    delete multiHidden[id];
    applyMultiLayout();
    var cell = document.querySelector('#multi-grid .ms-cell[data-id="' + id + '"]');
    if (cell) {
      msVolApply(cell);                         // 隐藏期间是强制静音的，回来按存档恢复这一路的音量
      cell.classList.add('just-back');          // 回来的那格闪一下，方便定位
      setTimeout(function () { cell.classList.remove('just-back'); }, 700);
    }
  }

  /* 工具条上的「已隐藏 N 路」：列表按当前墙上的格子算，切换来源后不会留下脏计数 */
  function renderHiddenChip() {
    var btn = document.getElementById('multi-hidden-btn');
    if (!btn) return;
    var pop = document.getElementById('multi-hidden-pop');
    var ids = hiddenIds();
    btn.hidden = !ids.length;
    btn.textContent = '已隐藏 ' + ids.length + ' 路';
    if (!ids.length && pop) {
      pop.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
  }

  function renderHiddenPop() {
    var pop = document.getElementById('multi-hidden-pop');
    if (!pop) return;
    var ids = hiddenIds();
    if (!ids.length) {
      pop.innerHTML = '<div class="mh-head"><b>没有隐藏的直播间</b></div>';
      return;
    }
    pop.innerHTML = '<div class="mh-head"><b>已隐藏 ' + ids.length + ' 路</b>'
      + '<button class="mh-all" type="button" data-restore-all="1">全部恢复</button></div>'
      + ids.map(function (id) {
        var c = document.querySelector('#multi-grid .ms-cell[data-id="' + id + '"]');
        // 名字在底栏的 .ms-name 里（不是 .ms-off 里的 <b>），取错了会显示成一串 UID
        var nm = c && c.querySelector('.ms-bar .ms-name');
        return '<button class="mh-item" type="button" data-restore="' + esc(id) + '">'
          + '<span>' + esc(nm ? nm.textContent : id) + '</span><em>恢复</em></button>';
      }).join('');
  }

  function bindHiddenBar() {
    var btn = document.getElementById('multi-hidden-btn');
    var pop = document.getElementById('multi-hidden-pop');
    if (!btn || !pop || btn.getAttribute('data-bound') === '1') return;
    btn.setAttribute('data-bound', '1');
    function close() {
      pop.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    }
    btn.addEventListener('click', function (ev) {
      ev.stopPropagation();                     // 别让下面的 document 监听立刻又关掉
      if (pop.hidden) { renderHiddenPop(); pop.hidden = false; btn.setAttribute('aria-expanded', 'true'); }
      else close();
    });
    pop.addEventListener('click', function (ev) {
      if (ev.target.closest('[data-restore-all]')) {
        hiddenIds().forEach(function (id) { delete multiHidden[id]; });
        close();
        applyMultiLayout();
        return;
      }
      var one = ev.target.closest('[data-restore]');
      if (one) { close(); multiRestore(one.getAttribute('data-restore')); }
    });
    document.addEventListener('click', function (ev) {
      if (!pop.hidden && !ev.target.closest('.mh-wrap')) close();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && !pop.hidden) close();
    });
  }

  function bindMulti() {
    bindHiddenBar();
    bindMultiSync();         // 同步直播面板（选两路 → 采样 → 追赶）
    bindEmojiPanel();        // 表情面板是全局单例：进监控室也用得到，绑定是幂等的
    /* 左侧弹幕面板的发送器：与直播间同一份实现，room() 指向当前这一格 */
    if (!monSender) {
      monSender = makeChatSender(document.getElementById('mchat-sender'), {
        room: function () { return multiChatRoom; },
        label: '发条弹幕，30 字内'
      });
    }
    var ct = document.getElementById('multi-chat-toggle');
    if (ct && ct.getAttribute('data-bound') !== '1') {
      ct.setAttribute('data-bound', '1');
      ct.addEventListener('click', function () {
        if (multiChatOpen) closeMultiChat();
        else openMultiChat(null, false);
      });
      var mx = document.getElementById('mchat-close');
      if (mx) mx.addEventListener('click', closeMultiChat);
    }
    var grid = document.getElementById('multi-grid');
    if (!grid || grid.getAttribute('data-bound') === '1') return;
    grid.setAttribute('data-bound', '1');
    var dragEndAt = 0;              // 「刚拖完」的时间戳：拖动松手会补发一次 click，要吃掉
    grid.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.ms-btn') : null;
      if (!btn) return;
      var cell = btn.closest('.ms-cell');
      if (!cell) return;
      var act = btn.getAttribute('data-act');
      if (act === 'solo') multiSolo(cell);
      if (act === 'min') multiMinimize(cell);
      if (act === 'zoom') multiFocus(cell);
      if (act === 'dm') toggleCellChat(cell);
      if (act === 'full') {
        var v = cell.querySelector('video');
        if (v && v.requestFullscreen) {
          try { v.requestFullscreen(); } catch (err) { /* 浏览器拒绝就算了 */ }
        }
      }
    });
    /* 点卡片本体（不是底栏控件、不是缩放手柄）= 播放 / 暂停（v1.9.73，按 B 站习惯）。
       重连挪到「双击」：手动救卡死的那一路还得留着，但不再跟播放/暂停抢单击。
       还没出画面时（readyState<2，离线/加载中）单击仍然直接重连 —— 那时也没有可暂停的。
       判据放在 click 上而不是 pointerdown：拖动换位用的是 pointerdown，两者不能抢。 */
    function msCellBlocked(e) {
      return !!(e.target.closest &&
                e.target.closest('.ms-btn, .ms-bar, .ms-h, .ms-min, select, input'));
    }
    grid.addEventListener('click', function (e) {
      if (Date.now() - dragEndAt < 400) return;          // 刚拖过，这一下不算点击
      if (msCellBlocked(e)) return;
      var cell = e.target.closest ? e.target.closest('.ms-cell') : null;
      if (!cell) return;
      var v = cell.querySelector('video');
      if (!v || v.readyState < 2) { multiReconnect(cell); return; }
      if (v.paused) {
        var pr = v.play();
        if (pr && pr.catch) pr.catch(function () {});
      } else {
        v.pause();
      }
    });
    grid.addEventListener('dblclick', function (e) {
      if (msCellBlocked(e)) return;
      var cell = e.target.closest ? e.target.closest('.ms-cell') : null;
      if (cell) multiReconnect(cell);
    });
    /* 聚焦（⤢）或全屏这一路时：滚轮上下调这一格的音量（5%/格）。
       其它模式不拦滚轮，页面照常滚动。 */
    grid.addEventListener('wheel', function (e) {
      var cell = e.target.closest ? e.target.closest('.ms-cell') : null;
      if (!cell) return;
      var full = document.fullscreenElement && cell.contains(document.fullscreenElement);
      if (!full && multiFocusId !== cell.getAttribute('data-id')) return;
      var v = cell.querySelector('video');
      if (!v) return;
      e.preventDefault();
      var id = cell.getAttribute('data-id') || '';
      var pct = Math.max(0, Math.min(100, Math.round(v.volume * 100) + (e.deltaY < 0 ? 5 : -5)));
      v.volume = pct / 100;
      v.muted = pct === 0 || !!multiHidden[id];
      var s = cell.querySelector('.ms-vol');
      if (s) s.value = String(pct);
      msVolSave(id, pct);
    }, { passive: false });
    // 每格独立音量与画质（参照 DD_Monitor：每一路都能单独调，不用动全局档）
    grid.addEventListener('input', function (e) {
      if (!e.target.classList || !e.target.classList.contains('ms-vol')) return;
      var cell = e.target.closest('.ms-cell');
      var v = cell && cell.querySelector('video');
      if (v) {
        v.volume = e.target.value / 100;
        v.muted = e.target.value === '0';
      }
      // 立刻落盘：刷新开播状态 / 刷新网页都会重建格子，不记下来就归零
      if (cell) msVolSave(cell.getAttribute('data-id'), e.target.value);
    });
    grid.addEventListener('change', function (e) {
      if (!e.target.classList || !e.target.classList.contains('ms-qn')) return;
      var cell = e.target.closest('.ms-cell');
      if (!cell || !cell._s) return;
      cell._qn = parseInt(e.target.value, 10) || 0;
      multiRestartCell(cell);
    });
    /* 自由布局：按住卡片任意位置拖动，捏住四周（四边或四角）缩放。
       底栏上的按钮/滑杆/下拉照常能点（pointerdown 里先把控件排除掉，否则一按按钮就开始拖）。
       位置尺寸都是画布的百分比，拖完写回记忆。 */
    grid.addEventListener('pointerdown', function (e) {
      if (multiLayout !== 'free') return;
      var cell = e.target.closest ? e.target.closest('.ms-cell') : null;
      if (!cell) return;
      if (e.target.closest('.ms-btn, .ms-qn, .ms-vol, .ms-min')) return;
      var hd = (e.target.getAttribute && e.target.getAttribute('data-hd')) || '';
      e.preventDefault();
      var box = grid.getBoundingClientRect();
      var sx = e.clientX, sy = e.clientY;
      var movedPx = false;
      var r = {
        x: parseFloat(cell.style.left) || 0, y: parseFloat(cell.style.top) || 0,
        w: parseFloat(cell.style.width) || FREE_MIN_W,
        h: parseFloat(cell.style.height) || FREE_MIN_H
      };
      multiFreeZ += 1;
      cell.style.zIndex = String(20 + (multiFreeZ % 30));   // 正在拖的那张浮到最上面
      cell.classList.add('dragging');
      /* 吸附：0.8% 画布（≈ 10px）内贴到画布边或别的格子的边上 ——
         拖完容易对齐、少重叠，也不用像素级微调 */
      var SNAP = 0.8;
      var others = [];
      Array.prototype.forEach.call(grid.querySelectorAll('.ms-cell'), function (c) {
        if (c === cell) return;
        var bw = parseFloat(c.style.width) || 0;
        if (!bw) return;
        others.push({ x: parseFloat(c.style.left) || 0, y: parseFloat(c.style.top) || 0,
                      w: bw, h: parseFloat(c.style.height) || 0 });
      });
      function snapVal(v, targets) {
        for (var i = 0; i < targets.length; i++) {
          if (Math.abs(v - targets[i]) <= SNAP) return targets[i];
        }
        return null;
      }
      function snapEdge(v, size, targets) {     // 左边或右边任一贴上都算
        var s = snapVal(v, targets);
        if (s != null) return s;
        s = snapVal(v + size, targets);
        return s != null ? s - size : null;
      }

      function moveTo(ev) {
        movedPx = true;
        var dx = (ev.clientX - sx) / box.width * 100;
        var dy = (ev.clientY - sy) / box.height * 100;
        var x = r.x, y = r.y, w = r.w, h = r.h;
        var ax = [0, 100], ay = [0, 100], nx, ny;
        others.forEach(function (o) {
          ax.push(o.x, o.x + o.w); ay.push(o.y, o.y + o.h);
        });
        if (hd) {
          // 捏的是哪条边就改哪条：改左边/上边时要连带挪 x/y，右边/下边不动它
          var right = r.x + r.w, bottom = r.y + r.h;
          if (hd.indexOf('e') >= 0) {
            w = Math.min(100 - r.x, Math.max(FREE_MIN_W, r.w + dx));
            nx = snapVal(r.x + w, ax);
            if (nx != null) w = Math.min(100 - r.x, Math.max(FREE_MIN_W, nx - r.x));
          } else if (hd.indexOf('w') >= 0) {
            x = Math.min(right - FREE_MIN_W, Math.max(0, r.x + dx));
            nx = snapVal(x, ax);
            if (nx != null) x = Math.min(right - FREE_MIN_W, Math.max(0, nx));
            w = right - x;
          }
          if (hd.indexOf('s') >= 0) {
            h = Math.min(100 - r.y, Math.max(FREE_MIN_H, r.h + dy));
            ny = snapVal(r.y + h, ay);
            if (ny != null) h = Math.min(100 - r.y, Math.max(FREE_MIN_H, ny - r.y));
          } else if (hd.indexOf('n') >= 0) {
            y = Math.min(bottom - FREE_MIN_H, Math.max(0, r.y + dy));
            ny = snapVal(y, ay);
            if (ny != null) y = Math.min(bottom - FREE_MIN_H, Math.max(0, ny));
            h = bottom - y;
          }
        } else {
          x = Math.min(100 - w, Math.max(0, r.x + dx));
          y = Math.min(100 - h, Math.max(0, r.y + dy));
          nx = snapEdge(x, w, ax);
          if (nx != null) x = Math.min(100 - w, Math.max(0, nx));
          ny = snapEdge(y, h, ay);
          if (ny != null) y = Math.min(100 - h, Math.max(0, ny));
        }
        cell.style.left = x + '%';
        cell.style.top = y + '%';
        cell.style.width = w + '%';
        cell.style.height = h + '%';
      }

      function stop() {
        window.removeEventListener('pointermove', moveTo);
        window.removeEventListener('pointerup', stop);
        cell.classList.remove('dragging');
        saveFreeRects(grid);
        if (movedPx) dragEndAt = Date.now();
      }
      window.addEventListener('pointermove', moveTo);
      window.addEventListener('pointerup', stop);
    });
    /* 非自由布局：整格按住就能拖，松手与目标格**互换位置**（顺序记在 localStorage）。
       6px 阈值 —— 否则「点独奏 / 放大 / 拉音量」这些点击会被当成拖动吃掉。
       聚焦状态下把某一格拖到主画面上（或把主画面拖到别的格上）= 换主画面。 */
    var mdrag = null;
    function msCellAt(x, y) {
      var el = document.elementFromPoint(x, y);
      return (el && el.closest) ? el.closest('.ms-cell') : null;
    }
    function clearDrop() {
      Array.prototype.forEach.call(
        document.querySelectorAll('#multi-grid .ms-cell.drop-target'),
        function (x) { x.classList.remove('drop-target'); });
    }
    grid.addEventListener('pointerdown', function (e) {
      if (multiLayout === 'free' || e.button !== 0) return;
      var cell = e.target.closest ? e.target.closest('.ms-cell') : null;
      if (!cell) return;
      if (e.target.closest('.ms-btns, .ms-qn, .ms-vol, .ms-h, .ms-min')) return;
      mdrag = { cell: cell, x: e.clientX, y: e.clientY, on: false, over: null };
    });
    window.addEventListener('pointermove', function (e) {
      if (!mdrag) return;
      var dx = e.clientX - mdrag.x, dy = e.clientY - mdrag.y;
      if (!mdrag.on) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        mdrag.on = true;
        mdrag.cell.classList.add('dragging');
        mdrag.cell.style.zIndex = '30';
      }
      mdrag.cell.style.transform = 'translate(' + dx + 'px,' + dy + 'px)';
      var over = msCellAt(e.clientX, e.clientY);
      if (over === mdrag.cell) over = null;
      if (over !== mdrag.over) {
        clearDrop();
        if (over) over.classList.add('drop-target');
        mdrag.over = over;
      }
    });
    window.addEventListener('pointerup', function () {
      if (!mdrag) return;
      var cell = mdrag.cell, over = mdrag.over, moved = mdrag.on;
      cell.style.transform = '';
      cell.style.zIndex = '';
      cell.classList.remove('dragging');
      clearDrop();
      mdrag = null;
      if (moved) dragEndAt = Date.now();      // 拖动松手会补发 click，别当成「点卡片播放/暂停」
      if (!moved || !over || over === cell) return;
      var lead = grid.querySelector('.ms-cell.lead');
      if (lead && (cell === lead || over === lead)) {
        var other = (cell === lead) ? over : cell;
        multiFocusId = other.getAttribute('data-id');
      } else {
        multiSwap(cell.getAttribute('data-id'), over.getAttribute('data-id'));
      }
      multiRelayout();
    });
    var rf = document.getElementById('multi-refresh');
    if (rf) rf.addEventListener('click', function () {
      // 「关注的直播」下只刷名单、**不动画面墙**：走 renderMulti 会先 multiTeardown 把正在播的
      // 几路全部销毁再重连，刷新一下要黑屏好几秒 —— 而用户要的只是「状态新一点」。
      if (multiSrc === 'following') { renderMultiFollowing(true); return; }
      // 我的板块：只刷状态，别重建（见 refreshMultiStatus 的注释）
      if (multiSrc === 'stations') { refreshMultiStatus(); return; }
      renderMulti(true);
    });
    var qs = document.getElementById('multi-qn');
    if (qs) qs.addEventListener('change', function () { renderMulti(); });
    Array.prototype.forEach.call(
      document.querySelectorAll('#multi-src [data-msrc]'), function (b) {
        // 来源是记住的：先把按钮状态对齐上次的选择，再挂切换
        b.classList.toggle('on', b.getAttribute('data-msrc') === multiSrc);
        b.addEventListener('click', function () {
          var next = b.getAttribute('data-msrc');
          if (next === multiSrc) return;
          /* 先收面板再换来源：closeMultiChat 会按**当前**来源把左栏画回来，
             要是先改了 multiSrc，就会用新来源去画一次、紧接着 renderMulti 再画一次。 */
          if (multiChatOpen) closeMultiChat();
          multiSrc = next;
          store.set('xl_mf_src', multiSrc);
          mfNote('');                 // 上一来源的「N 路…」不要带到新来源上
          Array.prototype.forEach.call(
            document.querySelectorAll('#multi-src [data-msrc]'), function (x) {
              x.classList.toggle('on', x === b);
            });
          renderMulti();
        });
      });
    Array.prototype.forEach.call(
      document.querySelectorAll('#multi-layout [data-ml], #multi-tpl [data-ml]'), function (b) {
        b.classList.toggle('on', b.getAttribute('data-ml') === multiLayout);
        b.addEventListener('click', function () {
          multiLayout = b.getAttribute('data-ml');
          store.set('xl_mf_layout', multiLayout);
          Array.prototype.forEach.call(
            document.querySelectorAll('#multi-layout [data-ml], #multi-tpl [data-ml]'), function (x) {
              x.classList.toggle('on', x === b);
            });
          // 选了具体宫格 = 退出聚焦：否则聚焦优先，点「四分」看起来像没反应
          if (multiLayout !== 'free') multiFocusId = '';
          renderMultiTidy();
          // 布局只管「怎么排」：换布局不碰已经在播的直播间。
          // （以前这里会把超出上限的那几路取消勾选并关掉，切一下布局就丢人 —— 用户反馈）
          applyMultiLayout();
        });
      });
    renderMultiTidy();
    var tidy = document.getElementById('multi-tidy');
    if (tidy && tidy.getAttribute('data-bound') !== '1') {
      tidy.setAttribute('data-bound', '1');
      tidy.addEventListener('click', multiFreeTidy);
    }
    var imm = document.getElementById('multi-imm');
    if (imm) {
      imm.classList.toggle('on', !!multiImm);
      imm.setAttribute('aria-pressed', multiImm ? 'true' : 'false');
      if (imm.getAttribute('data-bound') !== '1') {
        imm.setAttribute('data-bound', '1');
        imm.addEventListener('click', function () {
          multiImm = !multiImm;
          store.set('xl_mf_imm', multiImm);
          applyMultiImmersive();
        });
      }
    }
    var immX = document.getElementById('multi-imm-exit');
    if (immX && immX.getAttribute('data-bound') !== '1') {
      immX.setAttribute('data-bound', '1');
      immX.addEventListener('click', function () {
        multiImm = false;
        store.set('xl_mf_imm', false);
        applyMultiImmersive();
      });
    }
    var winBtn = document.getElementById('multi-window');
    if (winBtn && winBtn.getAttribute('data-bound') !== '1') {
      winBtn.setAttribute('data-bound', '1');
      winBtn.addEventListener('click', function () {
        fetch('/api/window/multi').then(function (r) { return r.json(); }).then(function (d) {
          if (d && d.error) mfNote(d.error);
          else mfNote('已在新窗口打开监控室（没有标签页栏和地址栏）');
        }).catch(function () { mfNote('打开独立窗口失败'); });
      });
    }
    var add = document.getElementById('multi-add');
    if (add) add.addEventListener('click', multiAdd);
    var sToggle = document.getElementById('multi-side-toggle');
    if (sToggle) sToggle.addEventListener('click', function () {
      multiSideHidden = !multiSideHidden;
      store.set('xl_mf_side_hidden', multiSideHidden);
      applyMultiSide();
      applyMultiLayout();          // 左栏收起/展开会改画面墙宽度：格子尺寸必须重算
    });
    var side = document.getElementById('multi-side');
    if (side) {
      /* 用 pointerdown 而不是 click：左栏会被后台刷新（关注列表定时重取）
         整体换掉 innerHTML，若「按下」与「松开」之间节点被换掉，click 就落在一个
         已经脱离文档的节点上，委托收不到 —— 表现正是「点一下有概率没反应」。
         pointerdown 在按下那一刻就触发，不受这个竞态影响。 */
      side.addEventListener('pointerdown', function (e) {
        var item = e.target.closest ? e.target.closest('.mf-item') : null;
        if (!item) return;
        var mid = item.getAttribute('data-mid');
        if (multiSrc === 'recommend' || multiSrc === 'guild') {
          toggleExtraCard(mfExtraCards[mid], item);
          return;
        }
        toggleFollow(mid, item);
      });
      side.addEventListener('click', function (e) {
        var retry = e.target.closest ? e.target.closest('[data-mretry]') : null;
        if (retry) {
          if (retry.getAttribute('data-mretry') === 'recommend') renderMultiRecommend();
          else loadGuild(multiGuildName);
          return;
        }
        if (e.target.closest && e.target.closest('[data-gadd]')) addGuildMember();
        if (e.target.closest && e.target.closest('[data-gsync]')) syncGuildRoster();
        if (e.target.closest && e.target.closest('[data-vtbs-retry]')) refreshVtbs();
      });
      side.addEventListener('change', function (e) {
        if (e.target && e.target.id === 'mf-guild-select') loadGuild(e.target.value);
      });
      side.addEventListener('input', function (e) {
        if (!e.target.classList.contains('mf-search')) return;
        var kw = e.target.value.trim().toLowerCase();
        Array.prototype.forEach.call(side.querySelectorAll('.mf-item'), function (it) {
          it.style.display = (!kw || it.textContent.toLowerCase().indexOf(kw) >= 0) ? '' : 'none';
        });
      });
    }
    /* 窗口尺寸 / 宽高比 / 横竖屏一变就重排画面墙。
       rAF 合并同一帧里的多次事件；ResizeObserver 只盯容器**宽度**
       （我们自己在 applyMultiLayout 里写高度，盯高度会自激循环）。 */
    var relayoutPending = false;
    function scheduleMultiLayout() {
      if (state.view !== 'multi' || relayoutPending) return;
      relayoutPending = true;
      (window.requestAnimationFrame || function (fn) { setTimeout(fn, 16); })(function () {
        relayoutPending = false;
        if (state.view === 'multi') applyMultiLayout();
      });
    }
    window.addEventListener('resize', scheduleMultiLayout);
    // 有些浏览器转屏只发 orientationchange；matchMedia 的 change 兜住比例切换
    window.addEventListener('orientationchange', scheduleMultiLayout);
    if (window.matchMedia) {
      var mqPortrait = window.matchMedia('(orientation: portrait)');
      if (mqPortrait.addEventListener) mqPortrait.addEventListener('change', scheduleMultiLayout);
      else if (mqPortrait.addListener) mqPortrait.addListener(scheduleMultiLayout);
    }
    if (window.ResizeObserver) {
      var bodyEl = document.querySelector('.multi-body');
      if (bodyEl) {
        var lastBodyW = 0;
        new ResizeObserver(function (entries) {
          var w = Math.round(entries[0].contentRect.width);
          if (Math.abs(w - lastBodyW) < 2) return;   // 高度变化（我们自己写的）不触发
          lastBodyW = w;
          scheduleMultiLayout();
        }).observe(bodyEl);
      }
    }
  }

  /* ---------------- 监控室：按房间的弹幕（轮询；一格一个开关，互不影响） ---------------- */
  function chatWatch(room, ref, cb) {
    room = String(room || '');
    if (!/^\d+$/.test(room)) return null;
    var f = chatFeeds[room];
    if (!f) {
      f = chatFeeds[room] = { refs: {}, since: 0, items: [], err: '', running: false,
                              logged: true };
      chatPoll(room);
    }
    f.refs[ref] = cb || function () {};
    return f;
  }

  function chatUnwatch(room, ref) {
    var f = chatFeeds[room];
    if (!f) return;
    delete f.refs[ref];
    if (Object.keys(f.refs).length) return;
    if (chatTimers[room]) { clearTimeout(chatTimers[room]); delete chatTimers[room]; }
    delete chatFeeds[room];
    // 没人看就把它那条 B 站 WS 也停掉，别在后台白占连接
    fetch('/api/live/chat/stop?room=' + encodeURIComponent(room)).catch(function () {});
  }

  function chatPoll(room) {
    var f = chatFeeds[room];
    if (!f) return;
    /* 间隔从 1.2 秒放宽到 2.4 秒：服务端 ring 缓存 + since 增量保证不丢条目，
       只是"一次多出几条"，读起来没差别；但 6 路格子的本机请求量直接砍一半，
       连带 B 站弹幕 WS 的重连风暴也少一半（412 主要来自 WS 侧，见 _chat_worker）。 */
    if (document.hidden) {
      chatTimers[room] = setTimeout(function () { chatPoll(room); }, 5000);
      return;
    }
    fetch('/api/live/chat/recent?room=' + encodeURIComponent(room) + '&since=' + f.since)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!chatFeeds[room]) return;
        if (!d || d.error) {
          f.err = (d && d.error) || '弹幕服务不可用';
          f.running = false;
        } else {
          f.err = (d.state && d.state.error) || '';
          f.running = !!(d.state && d.state.running);
          f.logged = d.logged !== false;
          var items = d.items || [];
          if (items.length) {
            items.forEach(function (x) { if (x && x.item) f.items.push(x.item); });
            if (f.items.length > 200) f.items = f.items.slice(-200);
            f.since = d.seq || f.since;
            Object.keys(f.refs).forEach(function (k) {
              try { f.refs[k](items, f); } catch (e) { /* 某个订阅者出错不影响别的 */ }
            });
          }
        }
        if (multiChatOpen && multiChatRoom === room) renderFocusChat();
      })
      .catch(function () {
        if (chatFeeds[room]) { f.err = '弹幕连接失败（本机服务无响应）'; f.running = false; }
        if (multiChatOpen && multiChatRoom === room) renderFocusChat();
      })
      .then(function () {
        if (!chatFeeds[room]) return;
        chatTimers[room] = setTimeout(function () { chatPoll(room); },
                                       f.err ? 6000 : 2400);
      });
  }

  /* 只解绑「格子弹幕」：离开监控室时用。不能直接 stopAllChatFeeds ——
     弹幕板与监控室共用同一个 feed 注册表，整表清掉会把板子的订阅一起弄丢。 */
  function stopCellFeeds() {
    Object.keys(cellChatRef).forEach(function (id) {
      chatUnwatch(cellChatRef[id], 'cell:' + id);
    });
    cellChatRef = {};
  }

  function stopAllChatFeeds() {
    Object.keys(chatTimers).forEach(function (r) { clearTimeout(chatTimers[r]); });
    chatTimers = {};
    Object.keys(chatFeeds).forEach(function (r) {
      fetch('/api/live/chat/stop?room=' + encodeURIComponent(r)).catch(function () {});
    });
    chatFeeds = {};
    cellChatRef = {};
  }

  function pushCellDm(ov, items) {
    (items || []).forEach(function (x) {
      var it = x.item || x;
      if (!it || it.type !== 'danmaku') return;
      var sp = document.createElement('span');
      var b = document.createElement('b');
      b.textContent = (it.uname || '') + '：';
      sp.appendChild(b);
      sp.appendChild(document.createTextNode(it.text || ''));
      ov.appendChild(sp);
    });
    while (ov.childNodes.length > 14) ov.removeChild(ov.firstChild);
  }

  function applyCellChat(cell) {
    var id = cell.getAttribute('data-id');
    var s = cell._s || {};
    var on = !!multiChatOn[id];
    var ov = cell.querySelector('.ms-dm');
    var btn = cell.querySelector('[data-act="dm"]');
    if (btn) {
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    if (!ov) return;
    ov.hidden = !on;
    var room = String(s.room || '');
    var prev = cellChatRef[id];
    if (prev && prev !== room) { chatUnwatch(prev, 'cell:' + id); delete cellChatRef[id]; }
    if (!on || !/^\d+$/.test(room)) {
      if (prev && prev === room) { chatUnwatch(room, 'cell:' + id); delete cellChatRef[id]; }
      return;
    }
    if (cellChatRef[id] === room) return;
    cellChatRef[id] = room;
    var f = chatWatch(room, 'cell:' + id, function (items) {
      if (cell.isConnected) pushCellDm(ov, items);
    });
    ov.innerHTML = '';
    if (f) pushCellDm(ov, f.items.slice(-10).map(function (it) { return { item: it }; }));
  }

  function toggleCellChat(cell) {
    var id = cell.getAttribute('data-id');
    var s = cell._s || {};
    if (!/^\d+$/.test(String(s.room || ''))) {
      mfNote('这一路还没拿到房间号，暂时不能开弹幕');
      return;
    }
    multiChatOn[id] = !multiChatOn[id];
    store.set('xl_mf_chat_on', multiChatOn);
    applyCellChat(cell);
    mfNote(multiChatOn[id] ? ('已开启弹幕：' + (s.uname || s.short || s.room))
                           : ('已关闭弹幕：' + (s.uname || s.short || s.room)));
  }

  /* ---------------- 监控室左侧弹幕面板 ----------------
     两种进入方式（用户 2026-11 的口径）：
       · 点工具条「聚焦弹幕」——手动开 / 关，任何来源都能用（含「我的板块」）；
       · 点某一格的 ⤢（聚焦）——左栏从「关注列表」换成发送弹幕，再点一次取消聚焦就换回列表。
     `multiChatFromFocus` 记住这次是哪种方式打开的：是聚焦打开的话，取消聚焦要顺手关掉。
     发送区与直播间是**同一份实现**（makeChatSender），只是 room() 指向当前这一格。 */
  var multiChatFromFocus = false;
  var monSender = null;
  var monShown = 0;              // 面板里已经画了多少条（增量追加，不整块重建）

  /* 一条弹幕 = B 站直播间右侧那种样式：名字按 UID 上色，正文是正常文字色，
     表情弹幕直接画图（文字就是表情名，再画一遍是重复）。 */
  function monRow(it) {
    var row = document.createElement('div');
    row.className = 'mchat-line';
    if (it.type !== 'danmaku') {
      row.classList.add('mchat-sys');
      row.textContent = it.text || '';
      return row;
    }
    var u = document.createElement('span');
    u.className = 'chat-uname';
    u.style.color = 'hsl(' + ((it.uid || 0) % 360) + ',70%,72%)';
    u.textContent = (it.uname || '') + '：';
    row.appendChild(u);
    if (it.emoticon && it.emoticon.url) {
      var im = document.createElement('img');
      im.className = 'chat-em';
      im.src = dynImg(it.emoticon.url);
      im.alt = it.text || '表情';
      im.title = it.text || '';
      im.loading = 'lazy';
      row.appendChild(im);
    } else {
      row.appendChild(document.createTextNode(it.text || ''));
    }
    return row;
  }

  /* 聚焦面板：左侧列表换成某一格的弹幕。房间切换时先把旧订阅解绑。 */
  function setFocusRoom(room, name) {
    room = String(room || '');
    var changed = room !== multiChatRoom;
    if (multiChatRoom && changed) chatUnwatch(multiChatRoom, 'focus');
    multiChatRoom = room;
    if (changed) monShown = 0;
    var t = document.getElementById('mchat-title');
    if (t) t.textContent = name || (room ? ('房间 ' + room) : '弹幕');
    if (/^\d+$/.test(room)) {
      chatWatch(room, 'focus', function () { renderFocusChat(); });
    }
    renderFocusChat();
    if (monSender) monSender.refreshQuick();   // 另一个发送器可能刚加过常用
  }

  function renderFocusChat() {
    if (!multiChatOpen) return;
    var list = document.getElementById('mchat-list');
    var st = document.getElementById('mchat-state');
    var note = document.getElementById('mchat-note');
    if (!list) return;
    if (!multiChatRoom) {
      list.innerHTML = '<p class="mchat-sys">点某一格的「弹」或 ⤢，选择要看弹幕的直播间。</p>';
      monShown = 0;
      if (st) st.textContent = '未选择';
      return;
    }
    var f = chatFeeds[multiChatRoom];
    if (!f) {
      list.innerHTML = '<p class="mchat-sys">正在连接弹幕…</p>';
      monShown = 0;
      if (st) st.textContent = '连接中…';
      return;
    }
    if (st) st.textContent = f.err ? '连接失败' : (f.running ? '已连接' : '连接中…');
    if (note) {
      note.textContent = f.err
        || (f.logged === false ? '未登录：只能收弹幕，不能发送。' : '');
    }
    /* 环形缓冲里现在还有 SC / 礼物 / 上舰 / 进房等事件（弹幕板要用）。
       监控室这一栏只看弹幕，其余事件在这里滤掉，否则会多出一排空行。 */
    var items = f.items.filter(function (it) {
      return it.type === 'danmaku' || it.type === 'state';
    });
    if (!items.length) {
      if (!list.querySelector('.mchat-sys')) {
        list.innerHTML = '';
        var p0 = document.createElement('p');
        p0.className = 'mchat-sys';
        p0.textContent = f.err ? '弹幕连接失败，正在重试…' : '还没有弹幕，等一会儿…';
        list.appendChild(p0);
      }
      monShown = 0;
      return;
    }
    /* 只追加新来的：每 1.2 秒整块重建 120 行会把滚动位置和选中状态一起打掉。
       条目环形缓冲只留 200 条，被裁剪过（条数变少）就整块重画一次。 */
    if (monShown === 0 || items.length < monShown) { list.innerHTML = ''; monShown = 0; }
    var near = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    var frag = document.createDocumentFragment();
    items.slice(monShown).forEach(function (it) { frag.appendChild(monRow(it)); });
    list.appendChild(frag);
    monShown = items.length;
    while (list.children.length > 160) list.removeChild(list.firstChild);
    if (near || monShown <= 3) list.scrollTop = list.scrollHeight;
  }

  function monCell(id) {
    if (!id) return null;
    return document.querySelector('#multi-grid .ms-cell[data-id="' + id + '"]');
  }

  function openMultiChat(cell, fromFocus) {
    cell = cell || monCell(multiFocusId) || document.querySelector('#multi-grid .ms-cell');
    if (!cell) { mfNote('画面墙上还没有直播间'); return false; }
    multiChatOpen = true;
    multiChatFromFocus = !!fromFocus;
    applyMultiSide();
    setFocusRoom(cell._s && cell._s.room, cell._s && (cell._s.uname || cell._s.short));
    applyMultiLayout();
    if (monSender) { monSender.refreshQuick(); monSender.setResult(''); }
    return true;
  }

  function closeMultiChat() {
    if (multiChatRoom) chatUnwatch(multiChatRoom, 'focus');
    multiChatRoom = '';
    multiChatOpen = false;
    multiChatFromFocus = false;
    monShown = 0;
    applyMultiSide();
    applyMultiLayout();
    restoreSideList();          // 关掉弹幕就把左栏的列表画回来（用缓存，不再打接口）
  }

  /* 面板占着左栏时，列表的 DOM 不写（写了也看不见，还会把滚动位置打掉）；
     关闭面板时按当前来源重画一次。 */
  function restoreSideList() {
    if (multiChatOpen) return;
    if (multiSrc === 'following') renderFollowList();
    else if (multiSrc === 'recommend') renderMultiRecommend();
    else if (multiSrc === 'guild') renderMultiGuild();
  }

  /* ---------------- 监控室：同步直播（自研对齐） ----------------
     参考 Fy1Sync 的**思路**（把两路直播对到同一秒），但不复制它的代码：
     Fy1Sync 是 GPL-3.0，核心是识别记分板时钟的 OCR（matching.rs + basic_clock.rs），
     移植即要求整个项目改 GPL 发布。这里改用与内容无关的「感知哈希 + 互相关」：

       ① 每 ~400ms 把两路画面缩到 32×18，按 16×9 的块取亮度均值，再按均值二值化
          成 144 位指纹（对压缩噪声、亮度整体偏移都不敏感）；
       ② 在 ±8 秒（±20 个采样）范围内滑窗比对两串指纹，取平均汉明距离最小的位移；
       ③ 位移 × 采样间隔 = 时差。把**慢的那一路**临时加速到 1.15× 追上去，
          追完恢复 1.0×；追不上（>25 秒）就停下并如实报告。

     ⚠️ 采样期间如果某一路 seek / 重连，两串指纹就对不上 —— 这时宁可按「画面差异
        过大」报错，也不要乱调播放速度。
     ⚠️ 只在监控室格子上工作：视频是同源 MediaSource，canvas 不会被跨域污染。 */
  var MSYNC = { a: '', b: '', timer: 0, cadence: 0.4, sa: [], sb: [],
                state: 'idle', offset: 0, reconnects: 0, wait: 0 };
  var MSYNC_NEED = 44;      // 采样帧数（0.4s 一帧 ≈ 18 秒）：决定可搜多大时差
  var MSYNC_MAXSH = 24;     // 滑窗 ±24 帧 ≈ ±9.6 秒（重叠须 ≥ 20 帧）

  function msyncCell(id) {
    if (!id) return null;
    var el = document.querySelector('#multi-grid .ms-cell[data-id="' + id + '"]');
    if (!el) return null;
    var v = el.querySelector('video');
    var nm = el.querySelector('.ms-bar .ms-name');
    return v ? { id: id, el: el, v: v, name: nm ? nm.textContent : id } : null;
  }

  function msyncList() {
    return Array.prototype.slice.call(document.querySelectorAll('#multi-grid .ms-cell'))
      .map(function (el) {
        var v = el.querySelector('video');
        if (!v) return null;
        var nm = el.querySelector('.ms-bar .ms-name');
        return { id: el.getAttribute('data-id'),
                 name: nm ? nm.textContent : el.getAttribute('data-id') };
      }).filter(Boolean);
  }

  function msyncNote(t) {
    var n = document.getElementById('msync-note');
    if (n) n.textContent = t || '';
  }

  function msyncBar(ratio) {
    var b = document.getElementById('msync-bar');
    if (b) b.style.width = Math.round(Math.max(0, Math.min(1, ratio)) * 100) + '%';
  }

  function msyncState(text) {
    var s = document.getElementById('msync-state');
    if (s) s.textContent = text || '';
  }

  var MSYNC_CANVAS = null;

  function msyncHash(v) {
    if (!MSYNC_CANVAS) {
      MSYNC_CANVAS = document.createElement('canvas');
      MSYNC_CANVAS.width = 32;
      MSYNC_CANVAS.height = 18;
    }
    var ctx = MSYNC_CANVAS.getContext('2d', { willReadFrequently: true });
    var d;
    try {
      ctx.drawImage(v, 0, 0, 32, 18);
      d = ctx.getImageData(0, 0, 32, 18).data;
    } catch (e) {
      return null;                     // 画布被污染 / 视频还没首帧
    }
    var vals = new Float32Array(144), k = 0, sum = 0;
    for (var by = 0; by < 9; by++) {
      for (var bx = 0; bx < 16; bx++) {
        var s = 0;
        for (var yy = 0; yy < 2; yy++) {
          for (var xx = 0; xx < 2; xx++) {
            var i = ((by * 2 + yy) * 32 + bx * 2 + xx) * 4;
            s += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
          }
        }
        var avg = s / 4;
        vals[k++] = avg;
        sum += avg;
      }
    }
    var mean = sum / 144, bits = new Uint8Array(144);
    for (var j = 0; j < 144; j++) bits[j] = vals[j] > mean ? 1 : 0;
    return bits;
  }

  /* 某位移下的「画面距离」：**先按块跨时间求平均，再对 144 个块取 35% 分位**。
     为什么不是逐帧等权平均：两路最常见的差异是**局部覆盖**（画中画 / 弹幕层 / 水印 /
     台标盖住一块）—— 这些块两路永远不同（距离 ~0.5），等权平均会被它们拉到 0.4+，
     旧算法在这里直接判「画面差异过大」（离线模拟：40% 块被覆盖时旧法 0/200 识别）。
     按块聚合后，只要 ≥65% 的块是同一画面，35% 分位就落在「共有块」上（新法 200/200）。
     另外它不会像「逐帧截尾」那样把稀疏的真实变化抹平（试过，会产生假峰）。 */
  function msyncScore(sa, sb, sh) {
    var per = new Float32Array(144), n = 0;
    for (var i = 0; i < sa.length; i++) {
      var j = i + sh;
      if (j < 0 || j >= sb.length) continue;
      n++;
      var a = sa[i], b = sb[j];
      for (var k = 0; k < 144; k++) if (a[k] !== b[k]) per[k]++;
    }
    if (!n) return null;
    for (var k2 = 0; k2 < 144; k2++) per[k2] /= n;
    per.sort();
    return per[Math.floor(144 * 0.35)];
  }

  /* 在两串指纹上找最佳位移（单位：采样点）。shift>0 表示「跟随路比基准路慢」。 */
  function msyncMatch(sa, sb) {
    var scores = [];
    for (var sh = -MSYNC_MAXSH; sh <= MSYNC_MAXSH; sh++) {
      var n = 0;
      for (var i = 0; i < sa.length; i++) {
        var j = i + sh;
        if (j >= 0 && j < sb.length) n++;
      }
      if (n < 20) continue;                 // 重叠太少的分位估计不稳
      var sc = msyncScore(sa, sb, sh);
      if (sc != null) scores.push({ sh: sh, score: sc });
    }
    if (!scores.length) return null;
    scores.sort(function (x, y) { return x.score - y.score; });
    var best = scores[0], rival = null;
    for (var k = 1; k < scores.length; k++) {
      if (Math.abs(scores[k].sh - best.sh) >= 4) { rival = scores[k]; break; }
    }
    /* 主峰与次峰都贴在 0 附近（画面完全没在变）：位置分不出来，
       conf 必须是 0 —— 否则 0/1e-6 会算出 conf=1，把「静止」误报成「已同步」。 */
    var conf = rival ? Math.max(0, 1 - best.score / Math.max(rival.score, 1e-6)) : 0;
    if (best.score < 0.02 && (!rival || rival.score < 0.02)) conf = 0;
    return { shift: best.sh, score: best.score, conf: conf };
  }

  function msyncFillSelects() {
    var list = msyncList();
    var sa = document.getElementById('msync-a');
    var sb = document.getElementById('msync-b');
    if (!sa || !sb) return;
    var html = list.map(function (x) {
      return '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>';
    }).join('');
    sa.innerHTML = html;
    sb.innerHTML = html;
    if (list.some(function (x) { return x.id === MSYNC.a; })) sa.value = MSYNC.a;
    else MSYNC.a = list[0] ? list[0].id : '';
    if (list.some(function (x) { return x.id === MSYNC.b; })) sb.value = MSYNC.b;
    else MSYNC.b = list[1] ? list[1].id : MSYNC.a;
    sa.value = MSYNC.a;
    sb.value = MSYNC.b;
    if (list.length < 2) {
      msyncState('画面墙上至少要有两路');
      msyncNote('先在左侧「关注的直播 / 推荐主播」里加两路进监控墙，再来对齐。');
    }
  }

  function msyncRate(cell, rate, ms, done) {
    try { cell.v.playbackRate = rate; } catch (e) { /* 不支持就算了 */ }
    MSYNC.timer = setTimeout(function () {
      MSYNC.timer = 0;
      try { cell.v.playbackRate = 1; } catch (e) { /* 已卸载 */ }
      MSYNC.state = 'idle';
      msyncBar(1);
      if (done) done();
    }, ms);
  }

  function msyncStop() {
    if (MSYNC.timer) { clearTimeout(MSYNC.timer); clearInterval(MSYNC.timer); MSYNC.timer = 0; }
    if (MSYNC.wait) { clearInterval(MSYNC.wait); MSYNC.wait = 0; }
    var a = msyncCell(MSYNC.a), b = msyncCell(MSYNC.b);
    [a, b].forEach(function (c) {
      if (c) { try { c.v.playbackRate = 1; } catch (e) { /* 忽略 */ } }
    });
    MSYNC.state = 'idle';
    msyncState('已停止');
    var stop = document.getElementById('msync-stop');
    if (stop) stop.hidden = true;
  }

  /* 重连落后的一路之后，等它真的出画面（readyState>=2 且没暂停）再续测；最多等 20 秒。 */
  function msyncWaitReady(id, cb) {
    var t0 = Date.now(), done = false;
    if (MSYNC.wait) { clearInterval(MSYNC.wait); MSYNC.wait = 0; }
    function fin(ok) {
      if (done) return;
      done = true;
      if (MSYNC.wait) { clearInterval(MSYNC.wait); MSYNC.wait = 0; }
      cb(ok);
    }
    MSYNC.wait = setInterval(function () {
      var c = msyncCell(id);
      if (state.view !== 'multi' || !c) { fin(false); return; }
      if (c.v.readyState >= 2 && !c.v.paused && Date.now() - t0 > 800) fin(true);
      else if (Date.now() - t0 > 20000) fin(false);
    }, 300);
  }

  /* 这一串指纹是不是「几乎没动」（相邻帧差异块 ≤8 个占 85% 以上）—— 卡顿/静态画面。
     这种序列里所有位移都差不多，硬算只会给出随机结果。 */
  function msyncNearlyStill(seq) {
    if (seq.length < 5) return false;
    var same = 0;
    for (var i = 1; i < seq.length; i++) {
      var d = 0;
      for (var k = 0; k < 144; k++) {
        if (seq[i][k] !== seq[i - 1][k]) { d++; if (d > 8) break; }
      }
      if (d <= 8) same++;
    }
    return same >= (seq.length - 1) * 0.85;
  }

  function msyncCompute(A, B) {
    /* 「画面几乎没动」要在算位移**之前**拦掉：那时所有位移的距离都是 0，
       算出来会是 sh=0 → 被判「已同步」，其实只是分不清。 */
    if (msyncNearlyStill(MSYNC.sa) || msyncNearlyStill(MSYNC.sb)) {
      MSYNC.state = 'idle';
      msyncBar(1);
      msyncState('画面没在动');
      msyncNote('有一路画面几乎没动（卡住 / 还在缓冲 / 静态画面），画面比对用不了。'
        + '点一下那一格重连，等画面动起来再点「开始对齐」。');
      return;
    }
    var r = msyncMatch(MSYNC.sa, MSYNC.sb);
    if (!r || r.score > 0.36 || r.conf < 0.12) {
      MSYNC.state = 'idle';
      msyncBar(1);
      var similar = r ? Math.round((1 - r.score) * 100) : 0;
      msyncState('算不出可靠时差');
      /* 两路都很静（所有位移都一样）时分位数≈0、conf 也低 —— 那是「没东西可对」，
         不是「差异大」；提示要分开写，否则用户只会反复重试同一件没用的事。 */
      if (r && r.score < 0.02) {
        msyncNote('两路画面几乎没在变（或只有很小一块在动），分不清该对到哪一秒。'
          + '等画面动起来（切镜头 / 有人走动）再点「开始对齐」。');
      } else {
        msyncNote('两路画面差异过大（最高相似度 ' + similar + '%），无法自动对齐。'
          + '可以点「跟随提前 / 延后」手动微调，或换两路画面更接近的直播。');
      }
      return;
    }
    var offset = r.shift * MSYNC.cadence;          // >0：跟随路落后
    MSYNC.offset = offset;
    if (Math.abs(offset) < 0.3) {
      MSYNC.state = 'idle';
      msyncBar(1);
      msyncState('已同步');
      msyncNote('两路已经在同一时刻（估算差 ' + offset.toFixed(1) + ' 秒，相似度 '
        + Math.round((1 - r.score) * 100) + '%）。');
      return;
    }
    var target = offset > 0 ? B : A;               // 落后的是谁就动谁
    var secs = Math.abs(offset);
    /* 追赶策略：
       · ≤2.5 秒：把落后的一路临时加速 1.15× 追回来（耗它的缓冲，够用）。
       · >2.5 秒：**重连落后的一路** —— 直播流没有「跳到某秒」的接口，重连就是
         从最新画面重新起播，时差直接归零；随后自动再采一轮复核。
         只自动重连一次，避免来回抖动。
       旧版把追赶时长硬截在 25 秒（1.15× 最多追 3.75 秒）却照样报「已对齐」，
       时差稍大就永远对不上 —— 这是「同步率」低的主因。 */
    if (secs > 2.5 && !MSYNC.reconnects) {
      var c0 = msyncCell(target.id);
      if (c0 && c0.el && c0.el._s && typeof startMultiCell === 'function') {
        MSYNC.reconnects = 1;
        MSYNC.state = 'trim';
        msyncState('重连中');
        msyncBar(0.3);
        msyncNote('「' + target.name + '」落后约 ' + secs.toFixed(1) + ' 秒 —— 加速追不上（会耗干它的缓冲）。'
          + '正在重新连接它回到最新画面，连上后自动再测一次…');
        try { startMultiCell(c0.el._s, c0.el, c0.el._src || {}); } catch (e) { /* 挂了就落到后面的加速分支 */ }
        msyncWaitReady(target.id, function (ok) {
          if (!ok) {
            MSYNC.state = 'idle';
            msyncState('重连超时');
            msyncNote('「' + target.name + '」重连后没出画面：点一下那一格重连，等画面出来再点「开始对齐」。');
            return;
          }
          MSYNC.state = 'idle';
          setTimeout(function () { if (state.view === 'multi') msyncRun(true); }, 1500);
        });
        return;
      }
    }
    var rate = 1.15;
    var needMs = secs / (rate - 1) * 1000;
    var ms = Math.min(60000, Math.max(900, needMs));
    var reach = Math.min(secs, ms / 1000 * (rate - 1));
    MSYNC.state = 'trim';
    msyncState('正在追赶');
    msyncNote('「' + target.name + '」落后约 ' + secs.toFixed(1) + ' 秒，'
      + '正在用 1.15× 追，预计 ' + Math.round(ms / 1000) + ' 秒。');
    msyncBar(0.55);
    msyncRate(target, rate, ms, function () {
      msyncState('已对齐');
      if (reach + 0.25 < secs) {
        msyncNote('已追 ' + reach.toFixed(1) + ' 秒，「' + target.name + '」大约还落后 '
          + (secs - reach).toFixed(1) + ' 秒（一次最多追 60 秒）。再点一次「开始对齐」继续。');
      } else {
        msyncNote('已对齐：「' + target.name + '」追回 ' + secs.toFixed(1)
          + ' 秒。再点一次「开始对齐」可以复核残余时差。');
      }
    });
  }

  function msyncRun(auto) {
    if (!auto) MSYNC.reconnects = 0;               // 用户手动点 = 新的一轮，重连次数清零
    if (MSYNC.state !== 'idle') { msyncStop(); return; }
    if (msyncList().length < 2) {
      msyncNote('画面墙上至少要两路：先在左侧列表里再加一路。');
      return;
    }
    var A = msyncCell(MSYNC.a), B = msyncCell(MSYNC.b);
    if (!A || !B) { msyncNote('先在上下两个下拉里选两路直播'); return; }
    if (A.id === B.id) { msyncNote('请选择两路不同的直播'); return; }
    if (A.v.readyState < 2 || B.v.readyState < 2) {
      msyncNote('两路都拿到画面才能对齐：有一路还在连接/缓冲。');
      return;
    }
    if (A.v.paused || B.v.paused) { msyncNote('两路都要处于播放状态（点一下画面即可继续）。'); return; }
    MSYNC.sa = [];
    MSYNC.sb = [];
    MSYNC.state = 'sampling';
    msyncState('采样中');
    msyncBar(0);
    msyncNote('正在比对两路画面…（约 ' + Math.round(MSYNC_NEED * 0.4) + ' 秒，期间请不要切换画质或双击卡片重连）');
    var need = MSYNC_NEED, ticks = 0, last = 0;
    var stop = document.getElementById('msync-stop');
    if (stop) stop.hidden = false;
    MSYNC.timer = setInterval(function () {
      if (state.view !== 'multi') { msyncStop(); return; }
      if (!A.v.isConnected || !B.v.isConnected) {
        msyncStop();
        msyncNote('格子被移除了，同步已停止。');
        return;
      }
      var ha = msyncHash(A.v), hb = msyncHash(B.v);
      if (ha && hb && !A.v.paused && !B.v.paused) {
        var now = (window.performance && performance.now) ? performance.now() : Date.now();
        if (last) MSYNC.cadence = MSYNC.cadence * 0.75 + ((now - last) / 1000) * 0.25;
        last = now;
        MSYNC.sa.push(ha);
        MSYNC.sb.push(hb);
      }
      ticks++;
      msyncBar(MSYNC.sa.length / need);
      if (MSYNC.sa.length >= need) {
        clearInterval(MSYNC.timer);
        MSYNC.timer = 0;
        if (stop) stop.hidden = true;
        msyncCompute(A, B);
      } else if (ticks > need * 3) {
        clearInterval(MSYNC.timer);
        MSYNC.timer = 0;
        if (stop) stop.hidden = true;
        MSYNC.state = 'idle';
        msyncState('采样不足');
        msyncNote('只采到 ' + MSYNC.sa.length + ' 帧：有一路画面没在动（暂停/缓冲/黑屏）。');
      }
    }, 400);
  }

  /* 手动微调：把「跟随」这一路提前（加速）或延后（减速）0.5 秒 */
  function msyncNudge(dir) {
    var B = msyncCell(MSYNC.b);
    if (!B) { msyncNote('先选「跟随」这一路'); return; }
    if (MSYNC.state !== 'idle') { msyncNote('正在同步中，等它跑完再微调。'); return; }
    var rate = dir > 0 ? 1.15 : 0.9;
    var ms = 500 / Math.abs(rate - 1);
    MSYNC.state = 'trim';
    msyncState(dir > 0 ? '提前 0.5s' : '延后 0.5s');
    msyncNote('正在把「' + B.name + '」' + (dir > 0 ? '提前' : '延后') + ' 0.5 秒…');
    try { B.v.playbackRate = rate; } catch (e) { /* 直播流不支持倍速时保持 1.0 */ }
    MSYNC.timer = setTimeout(function () {
      MSYNC.timer = 0;
      try { B.v.playbackRate = 1; } catch (e) { /* 忽略 */ }
      MSYNC.state = 'idle';
      msyncNote('已微调 0.5 秒（可连点几次）。');
      msyncState('已微调');
    }, ms);
  }

  /* 只用于验收的钩子：带 ?msync_debug=1 时把纯函数暴露出来，
     好在无头浏览器里喂合成指纹验证「位移 → 秒数」这一步算得对（不影响正常使用）。 */
  if (location.search.indexOf('msync_debug') >= 0) {
    window.__msync = { hash: msyncHash, score: msyncScore, match: msyncMatch,
                       compute: msyncCompute, nearly: msyncNearlyStill, state: MSYNC };
  }

  function bindMultiSync() {
    var btn = document.getElementById('multi-sync');
    var pop = document.getElementById('multi-sync-pop');
    if (!btn || !pop || btn.getAttribute('data-bound') === '1') return;
    btn.setAttribute('data-bound', '1');
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var open = pop.hidden;
      pop.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      if (open) {
        msyncState('选两路，自动算时差');
        msyncBar(0);
        msyncNote('对两路画面采样比对，估算差了几秒；差得少就临时加速追上去，'
          + '差得多（>2.5 秒）就重连落后那一路回到最新画面，再自动复核一次。');
        msyncFillSelects();          // 放在最后：路数不足时由它把提示覆盖成「至少两路」
      }
    });
    document.addEventListener('click', function (e) {
      if (pop.hidden) return;
      if (e.target && (pop.contains(e.target) || btn.contains(e.target))) return;
      pop.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
    });
    var sa = document.getElementById('msync-a');
    var sb = document.getElementById('msync-b');
    if (sa) sa.addEventListener('change', function () { MSYNC.a = sa.value; });
    if (sb) sb.addEventListener('change', function () { MSYNC.b = sb.value; });
    var run = document.getElementById('msync-run');
    if (run) run.addEventListener('click', function () { msyncRun(false); });
    var stop = document.getElementById('msync-stop');
    if (stop) stop.addEventListener('click', msyncStop);
    var earlier = document.getElementById('msync-earlier');
    if (earlier) earlier.addEventListener('click', function () { msyncNudge(1); });
    var later = document.getElementById('msync-later');
    if (later) later.addEventListener('click', function () { msyncNudge(-1); });
  }

  /* ---------------- 监控室：推荐 / 工会（左侧卡片来源） ---------------- */
  var mfExtraCards = {};          // mid -> 卡片数据（推荐/工会）
  var multiGuildName = '';

  function mfExtraItem(s) {
    var on = multiFollowOn[s.mid] ? ' on' : '';
    /* 上游偶尔只给 mid（房间刚开播 / 风控降级），昵称和头像可能一起空着。
       名字与头像占位都走同一个 showName，别再出现「有名字的行、头像是问号」的错位。 */
    var showName = s.uname || s.name || s.mid || '';
    var img = s.face
      ? faceHtml(s.face, 'mf-face', showName)
      : '<span class="mf-face mf-noface">' + esc(String(showName || '?').charAt(0)) + '</span>';
    return '<div class="mf-item' + on + '" data-mid="' + esc(s.mid) + '">' + img
      + '<div class="mf-meta"><div class="mf-name"><span class="mf-nm">'
      + esc(s.uname || s.name || s.mid) + '</span>'
      + '<span class="mf-live">LIVE</span></div>'
      + '<div class="mf-title" title="' + esc(s.title || '') + '">'
      + esc(s.title || (s.area || '直播中')) + '</div></div>'
      + '<div class="mf-pop">' + fmtNum(s.online || 0)
      + (s.follower ? '<em title="粉丝数（vtbs.moe）">粉 ' + fmtNum(s.follower) + '</em>' : '')
      + '</div></div>';
  }

  function mfAge(sec) {
    if (sec == null || sec < 0) return '还没有数据';
    if (sec < 90) return '刚刚';
    if (sec < 3600) return Math.round(sec / 60) + ' 分钟前';
    if (sec < 86400) return Math.round(sec / 3600) + ' 小时前';
    return Math.round(sec / 86400) + ' 天前';
  }

  /* 资料层（vtbs.moe）的状态条：展示「更新于 X 前」，失败时明确说清并且可重试。
     ⚠️ 在播/在线来自 B 站，这里标的是**资料**（名字/头像/粉丝数）的更新时间。 */
  function mfVtbsLine(st) {
    st = st || {};
    if (!st.ready) {
      return '<span class="mf-src bad">vtbs 资料加载中'
        + (st.error ? '（' + esc(st.error) + '）' : '（第一次约 15 秒）')
        + '</span><button class="btn small ghost mf-src-btn" data-vtbs-retry="1"'
        + ' type="button">重试</button>';
    }
    return '<span class="mf-src">资料 vtbs.moe · 更新于 ' + esc(mfAge(st.age))
      + (st.stale ? ' · 已过期' : '') + '</span>'
      + '<button class="btn small ghost mf-src-btn" data-vtbs-retry="1" type="button"'
      + ' title="重新拉取 vtbs 资料（在播状态不受影响）">刷新资料</button>';
  }

  function mfSideState(html, retry) {
    return '<div class="mf-state">' + html
      + (retry ? '<br><button class="btn small ghost" data-mretry="' + retry
        + '" type="button">重试</button>' : '') + '</div>';
  }

  function renderMultiRecommend() {
    var side = document.getElementById('multi-side');
    if (!side) return;
    applyMultiSide();
    var head = '<div class="mf-head"><b>虚拟区热门</b>'
      + '<span>按人气排序 · 点击加入监控墙</span></div>'
      + '<div class="mf-src-line" id="mf-src-line"></div>';
    side.innerHTML = head + '<div class="mf-state">正在读取推荐列表…</div>';
    fetch('/api/live/recommend').then(function (r) { return r.json(); })
      .then(function (d) {
        if (state.view !== 'multi' || multiSrc !== 'recommend') return;
        if (!d || d.error) {
          side.innerHTML = head + mfSideState('加载失败：' + esc((d && d.error) || '网络不可达'),
                                              'recommend');
          return;
        }
        var list = d.list || [];
        if (!list.length) {
          side.innerHTML = head + mfSideState('虚拟区当前没有在播的推荐主播。', 'recommend');
          return;
        }
        mfExtraCards = {};
        list.forEach(function (x) { mfExtraCards[x.mid] = x; });
        side.innerHTML = head.replace('</div>', '<span class="mf-pop">' + list.length
          + ' 位在播</span></div>') + list.map(mfExtraItem).join('');
        var line = document.getElementById('mf-src-line');
        if (line) line.innerHTML = mfVtbsLine(d.vtbs);
        bindFaceFallback(side);
      })
      .catch(function () {
        if (state.view !== 'multi' || multiSrc !== 'recommend') return;
        side.innerHTML = head + mfSideState('加载失败：本机服务无响应', 'recommend');
      });
  }

  function renderMultiGuild() {
    var side = document.getElementById('multi-side');
    if (!side) return;
    applyMultiSide();
    side.innerHTML = '<div class="mf-head"><b>工会</b>'
      + '<select id="mf-guild-select" title="选择工会"></select>'
      + '<button class="btn small ghost" data-gsync="1" type="button"'
      + ' title="从这个工会的官方 B 站账号关注列表补全名册（需要登录）">同步名册</button>'
      + '<button class="btn small ghost" data-gadd="1" type="button" title="手动添加成员">＋ 成员</button>'
      + '</div><div class="mf-src-line" id="mf-src-line"></div>'
      + '<div id="mf-guild-list"><div class="mf-state">正在读取工会名单…</div></div>';
    fetch('/api/live/guilds').then(function (r) { return r.json(); })
      .then(function (d) {
        if (state.view !== 'multi' || multiSrc !== 'guild') return;
        var gs = (d && d.guilds) || [];
        var sel = document.getElementById('mf-guild-select');
        var box = document.getElementById('mf-guild-list');
        if (!sel || !box) return;
        if (!gs.length) {
          box.innerHTML = mfSideState('还没有工会名册。点「＋ 成员」手动添加第一位。');
          return;
        }
        sel.innerHTML = gs.map(function (g) {
          return '<option value="' + esc(g.name) + '">' + esc(g.name)
            + '（' + g.count + '）</option>';
        }).join('');
        if (!multiGuildName || !gs.some(function (g) { return g.name === multiGuildName; })) {
          multiGuildName = gs[0].name;
        }
        sel.value = multiGuildName;
        loadGuild(multiGuildName);
      })
      .catch(function () {
        var box = document.getElementById('mf-guild-list');
        if (box) box.innerHTML = mfSideState('工会名单读取失败：本机服务无响应');
      });
  }

  function loadGuild(name) {
    name = String(name || '').trim();
    if (!name) return;
    multiGuildName = name;
    var box = document.getElementById('mf-guild-list');
    if (!box) return;
    box.innerHTML = '<div class="mf-state">正在查询「' + esc(name) + '」谁在播…</div>';
    fetch('/api/live/guild?name=' + encodeURIComponent(name)).then(function (r) {
      return r.json().then(function (j) { return { code: r.status, j: j }; });
    }).then(function (res) {
      if (state.view !== 'multi' || multiSrc !== 'guild') return;
      if (res.code !== 200 || res.j.error) {
        box.innerHTML = mfSideState('查询失败：'
          + esc((res.j && res.j.error) || ('HTTP ' + res.code)), 'guild');
        return;
      }
      var d = res.j;
      var live = d.list || [];
      mfExtraCards = {};
      live.forEach(function (x) { mfExtraCards[x.mid] = x; });
      if (!live.length) {
        box.innerHTML = '<div class="mf-state">「' + esc(name) + '」名册 ' + d.total
          + ' 人，当前没有人在播。</div>';
        return;
      }
      var line2 = document.getElementById('mf-src-line');
      if (line2) line2.innerHTML = mfVtbsLine(d.vtbs);
      box.innerHTML = '<div class="mf-state" style="padding:2px 4px 6px">名册 ' + d.total
        + ' 人 · 在播 ' + live.length + (d.warn ? ' · ' + esc(d.warn) : '') + '</div>'
        + live.map(function (x) {
          // 名册里的显示名优先（B 站 uname 可能带后缀）
          x.uname = x.name || x.uname;
          return mfExtraItem(x);
        }).join('');
      bindFaceFallback(box);
    }).catch(function () {
      if (box) box.innerHTML = mfSideState('查询失败：本机服务无响应', 'guild');
    });
  }

  function addGuildMember() {
    var g = window.prompt('工会名（可新建）', multiGuildName || 'VirtuaReal');
    if (!g) return;
    var nm = window.prompt('主播显示名（例如 七海）');
    if (!nm) return;
    var uid = window.prompt('B 站 UID（纯数字，可在主播主页地址里找到）');
    if (!uid) return;
    postJSON('/api/guild/add', { guild: g, name: nm, uid: uid }).then(function (d) {
      if (d && d.ok) {
        multiGuildName = d.guild;
        mfNote('已加入「' + d.guild + '」：' + d.name);
        renderMultiGuild();
      } else {
        mfNote('添加失败：' + ((d && d.error) || '未知原因'));
      }
    }).catch(function () { mfNote('添加失败：本机服务无响应'); });
  }

  /* 手动重拉 vtbs 资料：整包约 11~19 秒，所以点了之后轮询状态，
     拿到结果再重画当前列表；在播状态不受影响（那一路始终走 B 站）。 */
  function refreshVtbs() {
    mfNote('正在重新拉取 vtbs 资料…（约 15 秒，在播状态不受影响）');
    postJSON('/api/vtbs/refresh', {}).then(function () {
      var n = 0;
      var tick = setInterval(function () {
        n++;
        fetch('/api/vtbs/status').then(function (r) { return r.json(); }).then(function (d) {
          var line = document.getElementById('mf-src-line');
          if (line) line.innerHTML = mfVtbsLine(d);
          if (d.ready && !d.refreshing) {
            clearInterval(tick);
            mfNote('vtbs 资料已更新（' + (d.count || 0) + ' 位主播）');
            if (multiSrc === 'recommend') renderMultiRecommend();
            else if (multiSrc === 'guild' && multiGuildName) loadGuild(multiGuildName);
          }
        }).catch(function () { /* 继续轮询 */ });
        if (n >= 40) { clearInterval(tick); mfNote('资料仍在后台拉取，稍后自动生效'); }
      }, 1500);
    }).catch(function () { mfNote('刷新失败：本机服务无响应'); });
  }

  /* 从工会的官方 B 站账号关注列表补人（后端读关注 → 只留 vtbs.moe 认识的主播） */
  function syncGuildRoster() {
    var name = multiGuildName;
    var btn = document.querySelector('[data-gsync]');
    if (!name || (btn && btn.disabled)) return;
    /* 第一次要拉近 1 万条主播库（实测 ~19 秒，之后走 24 小时缓存是毫秒级）：
       按钮置灰 + 文案说明，别让用户以为点没反应而反复点。 */
    if (btn) { btn.disabled = true; btn.textContent = '同步中…'; }
    mfNote('正在从「' + name + '」官方账号补全名册…'
      + '（第一次要拉一次主播库，约 20 秒；之后会快很多）');
    postJSON('/api/live/guild/refresh', { name: name }).then(function (d) {
      if (!d || d.error) {
        mfNote('补全失败：' + ((d && d.error) || '未知原因'));
        return;
      }
      mfNote('「' + name + '」名册 ' + d.total + ' 人（官方关注 ' + d.fetched
        + ' / 其中主播 ' + d.kept + '），本次新增 ' + d.added + ' 位');
      loadGuild(name);
    }).catch(function () { mfNote('补全失败：本机服务无响应'); })
      .then(function () {
        if (btn) { btn.disabled = false; btn.textContent = '同步名册'; }
      });
  }

  function toggleExtraCard(s, item) {
    if (!s) return;
    if (multiFollowOn[s.mid]) { toggleFollow(s.mid, item); return; }
    if (!multiCustom.some(function (x) { return x.mid === s.mid; })) {
      multiCustom.unshift({ mid: s.mid, uname: s.uname || s.name, face: s.face,
                            room: s.room, title: s.title, online: s.online });
      saveMfState();
    }
    multiFollowOn[s.mid] = true;
    saveMfState();
    if (item) item.classList.add('on');
    addFollowCell(s);
    mfNote('已加入监控墙：' + (s.uname || s.name || s.mid));
  }

  /* 「刷新开播状态」（我的板块）：名单没变就**只更新状态文案**，不重建格子。

     为什么不能走 renderMulti(true)：它会 multiTeardown 把每一路都销毁重连
     （黑屏好几秒），也会把「隐藏 / 独奏」这种只存在于运行时的状态一起抹掉 ——
     用户 2026-12-02 反馈的「刷新后隐藏的主播又被放出声音」就是这么来的。
     名单真的变了（新增/删除主播）才回落整墙重建。 */
  var msRefreshAt = 0;             // 上次刷新完成的时刻（冷却用）
  var msRefreshBusy = false;       // 进行中：重复点击直接丢掉（合并请求）
  var MS_REFRESH_GAP = 4000;       // 手动刷新冷却（毫秒）

  function refreshMultiStatus() {
    var grid = document.getElementById('multi-grid');
    if (!grid) return;
    var note = document.getElementById('multi-note');
    var btn = document.getElementById('multi-refresh');
    if (msRefreshBusy) return;                       // 一轮没回来就不再发第二个请求
    var left = MS_REFRESH_GAP - (Date.now() - msRefreshAt);
    if (left > 0) {
      if (note) note.textContent = '刚刚已刷新，' + Math.ceil(left / 1000) + ' 秒后可再刷';
      return;
    }
    msRefreshBusy = true;
    if (btn) btn.disabled = true;
    if (note) note.textContent = '正在刷新开播状态…';
    var cells = [].slice.call(grid.querySelectorAll('.ms-cell'));
    var haveIds = cells.map(function (c) { return c.getAttribute('data-id'); }).join(',');
    function done(msg) {
      msRefreshBusy = false;
      msRefreshAt = Date.now();
      if (btn) btn.disabled = false;
      if (note && msg !== undefined) note.textContent = msg;
    }
    fetchStations().then(function (list) {
      if (state.view !== 'multi') { done(''); return; }
      var wantIds = (list || []).map(function (s) { return String(s.id); }).join(',');
      if (wantIds !== haveIds) {                 // 名单变了才整墙重建（否则只刷状态）
        msRefreshBusy = false; msRefreshAt = 0;
        renderMulti(true);
        return;
      }
      /* 一次性把整面墙的状态问回来：以前是每格各发一个 /api/live/playinfo，
         6 路连点 5 次 = 30 个请求并发出 B 站，正是 412 的来源（见 api_live_batch）。
         有房间号的按房间查（服务端 15 秒缓存），没有的按 mid（30 秒缓存）。 */
      var rooms = [], sids = [], keyOf = {};
      cells.forEach(function (cell) {
        var s0 = cell._s || {};
        var sid = cell.getAttribute('data-id') || '';
        var room = String((cell._src && cell._src.info && cell._src.info.room_id)
                          || s0.room || '');
        if (/^\d+$/.test(room)) { rooms.push(room); keyOf[sid] = room; }
        else { sids.push(s0.id || sid); keyOf[sid] = String(s0.id || sid); }
      });
      return fetch('/api/live/batch?rooms=' + encodeURIComponent(rooms.join(','))
                   + '&stations=' + encodeURIComponent(sids.join(',')))
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (state.view !== 'multi') { done(''); return; }
          var byKey = {};
          ((d && d.list) || []).forEach(function (x) { byKey[String(x.id)] = x; });
          var offN = 0, errN = 0, limited = false;
          cells.forEach(function (cell) {
            var d2 = byKey[keyOf[cell.getAttribute('data-id')]];
            if (!cell.isConnected || !d2) { errN++; return; }
            if (d2.error) {
              errN++;
              if (/412|限流|banned/.test(d2.error)) limited = true;
              return;                            // 单路失败：保留原状态，别误报未开播
            }
            if (d2.unknown) { errN++; return; }   // 同上：查不到不等于没播
            var st = cell.querySelector('[data-role="state"]');
            var ov = cell.querySelector('.ms-off');
            var sub = cell.querySelector('.ms-off-sub');
            if (d2.living) {
              cell._title = d2.title || cell._title;
              if (st) { cell._manual = false; st.textContent = d2.title || '直播中'; }
              if (ov) ov.style.display = 'none';
              /* 之前「未开播」没建过 player 的，现在开播了要真的连上去；
                 已经在播的一路**什么都不动**，避免刷新打断画面。 */
              if (!cell._p && cell._s) startMultiCell(cell._s, cell, cell._src);
            } else {
              offN++;
              if (st) st.textContent = '未开播';
              if (sub) sub.textContent = d2.title ? ('未开播 · ' + d2.title) : '未开播';
              if (ov) ov.style.display = '';
            }
          });
          if (limited) done('B 站限流中，已保留上次状态 · 约 1 分钟后再试');
          else if (errN) done('已完成（' + errN + ' 路取状态失败，保留原样）');
          else done(offN ? (offN + ' 路未开播') : '刚刚已刷新');
        });
    }).catch(function () { done('刷新失败，稍后再试'); });
  }

  function renderMulti(force) {
    var grid = document.getElementById('multi-grid');
    if (!grid) return;
    multiTeardown();
    applyMultiLayout();
    if (multiSrc === 'following') { renderMultiFollowing(force); return; }
    if (multiSrc === 'recommend' || multiSrc === 'guild') {
      applyMultiSide();
      renderFollowGrid(false);          // 墙上仍是「已加入监控墙」的那几路
      if (multiSrc === 'recommend') renderMultiRecommend();
      else renderMultiGuild();
      applyMultiLayout();
      if (multiChatOpen) renderFocusChat();
      return;
    }
    applyMultiSide();
    fetchStations().then(function (list) {
      // 名单是异步回来的：等它回来时用户可能已经切走了 —— 这时不该再接流
      if (state.view !== 'multi') return;
      if (!list.length) {
        grid.innerHTML = '<p class="sub">没读到主播列表（data/stations.json）。</p>';
        return;
      }
      grid.innerHTML = list.map(multiCellHtml).join('');
      bindFaceFallback(grid);           // 离线格的头像取不到时换首字母，不留破图
      var note = document.getElementById('multi-note');
      // 这行只用于临时状态（已添加 / 添加失败…），不再放常驻说明 —— 用户 2026-11-14 要求
      if (note) note.textContent = '';
      list.forEach(function (s) {
        var cell = grid.querySelector('.ms-cell[data-id="' + s.id + '"]');
        if (cell) startMultiCell(s, cell);
      });
      applyMultiLayout();               // 路数定下来了：按它排一次
    });
  }

  /* ------- 关注的直播：数据源是**登录账号**的关注列表（/api/following/live） ------- */
  /* 播放与「我的板块」共用同一套格子（独奏/放大/断流重连），差别只在取流地址：
     这些主播不在注册表里，按 uid 查开播（?mid=）、按房间号取流（?room=）。
     默认不自动播：每路直播都是一条常驻流，本机到 B 站实测只有 1~1.4 MB/s，
     多路低清也会挤爆 —— 点左栏把它加进墙，同时最多 4 路。 */
  var multiSrc = store.get('xl_mf_src', 'stations') || 'stations';   // 来源也记住，刷新后回到上次那一边
  var multiSideHidden = store.get('xl_mf_side_hidden', false) || false;  // 左栏是否收起（记住）
  var multiFollowOn = store.get('xl_mf_on', {}) || {};     // mid -> true（已在监控墙里的）
  var multiFollowList = [];
  var multiCustom = store.get('xl_mf_custom', []) || [];   // 手动添加的直播间（「＋ 添加直播间」）
  var multiLayout = store.get('xl_mf_layout', 'auto') || 'auto';
  var multiImm = store.get('xl_mf_imm', false) || false;   // 沉浸：收起监控室选项栏，把高度让给画面墙
  var multiFocusId = '';
  /* 每格弹幕开关（data-id -> true）与聚焦弹幕面板状态。开关是**按格独立**的：
     关掉一格不影响其它格，也不影响聚焦面板。 */
  var multiChatOn = store.get('xl_mf_chat_on', {}) || {};
  var multiChatOpen = false;
  var multiChatRoom = '';
  var cellChatRef = {};            // data-id -> room（用于换房/销毁时解绑）
  var chatFeeds = {};              // room -> {refs, since, items, err, running}
  var chatTimers = {};             // room -> setTimeout id
  /* 被「最小化」的那几路：data-id → true。只在本次会话内有效 ——
     刷新页面就全部回来，符合「暂时隐藏」的语义。 */
  var multiHidden = {};                                    // 聚焦中的那格（不记忆：刷新后回到均分）
  var multiFreeRects = store.get('xl_mf_rects', {}) || {};  // 自由布局：id -> {x,y,w,h}，单位百分比
  var multiFreeZ = 0;                                       // 拖动时把当前那张浮到最上面
  var FREE_MIN_W = 14, FREE_MIN_H = 16;                     // 再小就看不清画面了
  var mfPickedKey = '';      // 墙上这批格子的指纹（mid@room）：没变就不重建，别把直播流断掉
  var mfReqSeq = 0;          // 关注列表请求序号：晚回来的旧响应不许覆盖新结果
  var mfRetryN = 0;          // 旧数据（stale）的静默重试次数
  var mfRetryTimer = 0;      // 已排队的重试（同时只允许一条）

  function mfAllList() {   // 画面墙的候选 = 手动添加的 + 关注列表里在播的（按 mid 去重）
    var seen = {};
    var out = [];
    multiCustom.concat(multiFollowList).forEach(function (s) {
      if (s && s.mid && !seen[s.mid]) { seen[s.mid] = 1; out.push(s); }
    });
    return out;
  }

  /* 左栏「关注的直播」只列**真正关注、且在播**的人。
     以前用的是 mfAllList()，把「＋ 添加直播间」手动加进来的（多数并没有关注）
     一起列了出来 —— 用户看到的就是「关注列表里有没关注的人」。
     画面墙仍然用 mfAllList()：手动加的那几路照样能留在墙上。 */
  function mfSideList() {
    return multiFollowList;
  }

  function saveMfState() {
    store.set('xl_mf_on', multiFollowOn);
    store.set('xl_mf_custom', multiCustom);
  }

  /* 布局引擎（v1.0.92 重写）：**等比马赛克**。

     两条硬约束：
       ① 每格都是 16:9 —— 格子与视频同比例，contain 才不会有黑边；
       ② 整墙按「列×行」算出一块矩形再居中，多出来的空白留在页面背景上，
          而不是把格子拉变形（原来 auto-fill + 1fr 就是这么产生黑边的）。

     聚焦（点 ⤢）时主画面占 2×2 —— 2×2 的宽高比仍是 16:9，所以主画面同样没有黑边；
     其余格子按「先右列、后底部」的顺序环绕它，与参考图一致。
     调用点：切布局、路数变化、聚焦、拖拽换位、窗口尺寸变化。 */
  // 缝隙取 4px 而不是 8：主画面跨 2×2，缝会被算进它的外框 ——
  // (2w+g)/(2h+g) 只有在 g=0 时才是严格的 16:9；g=4 时误差 0.4%（约 1.7px，看不出来），
  // g=8 会到 0.8%（约 3.6px，边缘能看出细黑条）。
  var MULTI_GAP = 4;                 // 必须与 CSS 的 .multi-grid gap 一致

  function multiCols(n) {            // 自动/自由布局用的列数：让整墙比例贴近 16:9
    if (n <= 1) return 1;
    var c = Math.round(Math.sqrt(n * 16 / 9));
    return Math.max(1, Math.min(4, c));
  }

  /* 画面墙该有多高：从 grid 在文档里的位置一直铺到视口底部，但要给右下角那个
     「主播状态」悬浮胶囊（position:fixed 108×40 + 20px 边距）留出位置 ——
     否则铺到底时右下角那张卡的底栏按钮与缩放角点会被它压住，点不到（用户反馈）。
     ⚠️ 用 offsetTop 链而不是 getBoundingClientRect：切页入场动画是 translate
     （viewEnter 会整体下移 10px），rect 会把那 10px 算进去，高度就短一截。 */
  var MULTI_BOTTOM_GAP = 64;         // 视口底部留给悬浮胶囊的高度

  function sizeMultiGrid() {
    var grid = document.getElementById('multi-grid');
    if (!grid || state.view !== 'multi') return;
    var node = grid, top = 0;
    while (node) { top += node.offsetTop; node = node.offsetParent; }
    var h = Math.max(260, Math.round(window.innerHeight - top - MULTI_BOTTOM_GAP));
    grid.style.height = h + 'px';
    var side = document.getElementById('multi-side');
    if (side && !side.hidden) side.style.maxHeight = h + 'px';   // 左栏跟画面墙一样高
    /* 弹幕面板同理：写**高度**而不是最大高度 —— 它要“列表吃掉剩余高度、
       发送区贴在底部”，只给 max-height 时面板会缩成内容高度（实测只有 190px）。 */
    var chat = document.getElementById('multi-chat');
    /* 窄屏（≤820px）时两栏是竖排的：这时写死高度会把列表压成一条缝，
       交给 CSS 的 max-height:46vh 处理。 */
    if (chat && !chat.hidden) {
      chat.style.height = window.innerWidth > 820 ? (h + 'px') : '';
    }
    return h;
  }

  /* 自由布局里每格的位置尺寸，单位是画布的百分比 —— 窗口变了也等比跟着走。
     没有记忆时先按自动排布给个初始值，用户拖过之后就一直是拖好的那个。 */
  function freeRectFor(id, idx, n) {
    var r = multiFreeRects[id];
    if (r && typeof r.x === 'number') return r;
    var cols = multiCols(n), rows = Math.ceil(n / cols), gap = 1.2;
    return {
      x: (idx % cols) * (100 / cols) + gap / 2,
      y: Math.floor(idx / cols) * (100 / rows) + gap / 2,
      w: 100 / cols - gap,
      h: 100 / rows - gap
    };
  }

  function saveFreeRects(grid) {
    Array.prototype.forEach.call(grid.querySelectorAll('.ms-cell'), function (c) {
      var id = c.getAttribute('data-id');
      if (!id || !c.style.left) return;      // 被最小化的没有内联位置，别覆盖它的记忆
      multiFreeRects[id] = {
        x: parseFloat(c.style.left) || 0, y: parseFloat(c.style.top) || 0,
        w: parseFloat(c.style.width) || FREE_MIN_W,
        h: parseFloat(c.style.height) || FREE_MIN_H
      };
    });
    store.set('xl_mf_rects', multiFreeRects);
  }

  /* 自由布局：现有矩形是否还合法（都在画布内、尺寸不过小、两两不重叠）。
     不合法就整墙重新铺一遍 —— 用户要求减少重叠和空白；没毛病时不动他摆好的位置。 */
  function multiFreeRectsOk(cells, n) {
    var rs = cells.map(function (c, i) { return freeRectFor(c.getAttribute('data-id'), i, n); });
    var i, j;
    for (i = 0; i < n; i++) {
      var a = rs[i];
      if (a.x < -0.01 || a.y < -0.01 || a.x + a.w > 100.01 || a.y + a.h > 100.01
          || a.w < FREE_MIN_W - 0.01 || a.h < FREE_MIN_H - 0.01) return false;
      for (j = i + 1; j < n; j++) {
        var b = rs[j];
        var ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        var oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox > 0.2 && oy > 0.2) return false;
      }
    }
    return true;
  }

  /* 重新铺满：按当前墙的像素宽高挑「单格最大」的网格，把每格写成不带空隙的百分比矩形
     （无重叠、无空白）。只写数据，不触发重排 —— 调用方自己 applyMultiLayout。 */
  function multiFreeTileRects(cells, n) {
    var grid = document.getElementById('multi-grid');
    if (!grid || !n) return;
    var W = Math.max(1, grid.clientWidth), H = Math.max(1, grid.clientHeight);
    var plan = multiBestPlan(n, W, H, false);
    var cols = plan.cols, rows = plan.rows;
    var gx = MULTI_GAP / W * 100, gy = MULTI_GAP / H * 100;
    var tw = (100 - gx * (cols - 1)) / cols, th = (100 - gy * (rows - 1)) / rows;
    multiOrderCells(cells).forEach(function (c, i) {
      var r = Math.floor(i / cols), col = i % cols;
      multiFreeRects[c.getAttribute('data-id')] = {
        x: +(col * (tw + gx)).toFixed(3), y: +(r * (th + gy)).toFixed(3),
        w: +tw.toFixed(3), h: +th.toFixed(3)
      };
    });
    store.set('xl_mf_rects', multiFreeRects);
  }

  function multiFreeTidy() {
    var grid = document.getElementById('multi-grid');
    if (!grid) return;
    var cells = Array.prototype.slice.call(grid.querySelectorAll('.ms-cell')).filter(function (x) {
      return !multiHidden[x.getAttribute('data-id')];
    });
    if (!cells.length) return;
    multiFreeTileRects(cells, cells.length);
    applyMultiLayout();
  }

  function renderMultiTidy() {
    var t = document.getElementById('multi-tidy');
    if (t) t.hidden = multiLayout !== 'free';
  }

  /* 沉浸模式：收起监控室选项栏（.multi-bar），把高度让给画面墙；
     退出入口是右上角那个「退出沉浸」小按钮。 */
  function applyMultiImmersive() {
    var x = document.getElementById('multi-imm-exit');
    if (x) x.hidden = !multiImm;
    if (state.view === 'multi') applyMultiLayout();
  }

  /* 选网格：按「单格能铺多大」挑，而不是按「墙的宽高比像不像 16:9」。

     旧评分是 `空洞×10 + |(cols*16)/(rows*9) − 16/9|`，于是
       7 路 → 4×2（墙只占 50% 高度）、8~9 路 → 3×4（墙只占 59% 宽度）、
       4 路 → 3×2（每格 451px，明明两列能到 535px）；
     用户反馈的「空地太多」与「>6 路排版变样」都出在这里。

     现在直接算每种网格下单格的像素宽，取最大的那个 —— 等价于「铺出来的面积最大」。
     格子仍是 16:9，所以多出来的边只会留在整面墙外面，不会变成格内黑边。
     同尺寸时挑空洞少的（洞 = 网格总格数 − 实际占用格数）。
     withMain=true 表示主画面占 2×2（吃 4 格），总格数要 ≥ n+3。

     ⚠️ **优先只排 3 行**（用户 2026-11-05 要求：副画面固定一排，不要第二排）。
     3 行装不下（>15 路）时才放宽到 6 行 —— 那时不加行就真的塞不进去了。 */
  function multiBestPlan(n, availW, availH, withMain, maxCols) {
    var need = withMain ? n + 3 : n;
    var best = null;
    var colCap = maxCols || 6;
    for (var pass = 0; pass < 2 && !best; pass++) {
      var maxRows = (pass === 0) ? 3 : 6;
      for (var cols = 1; cols <= colCap; cols++) {
        for (var rows = 1; rows <= maxRows; rows++) {
          if (withMain && (cols < 2 || rows < 2)) continue;
          var cells = cols * rows;
          if (cells < need) continue;
          var t = multiTileSize(cols, rows, availW, availH);
          var score = t.w * 1000 - (cells - need);   // 主序：单格更大；次序：空洞更少
          if (!best || score > best.score) {
            best = { cols: cols, rows: rows, main: withMain, score: score };
          }
        }
      }
    }
    return best || { cols: 6, rows: Math.ceil(need / 6), main: withMain };
  }

  /* 「填满」布局（用户 2026-11-05 选定的取法）：
     主画面严格 16:9、不裁切，占左上；副画面排成**底部一排 + 右侧一列**。
     底排的格子按 16:9 定高度（不裁），右列用「剩下的宽度」铺满、纵向均分，
     多出来的比例由 cover 裁掉 —— 这样整面墙**没有空格**。
     只在「3 行宫格铺不满」时启用（7 路以上），能铺满时仍用 16:9 的宫格。 */
  /* 底排几个、右列几个：**按「两排格子都最接近 16:9」挑**，不再写死 round(m/4)。

     写死的公式在宽屏上会挑出竖的右列：1312×700 的墙、8 个陪衬 →
     kR=2 时右列 286×285（ar 1.00，16:9 的画面被裁掉近一半），
     10 个陪衬时 ar 只有 0.77（竖条）。改成遍历 kR，取 |右列 ar − 16:9| 最小的那个，
     同分时挑底排格子更大的。右列个数最多 5 —— 再多就该换宫格了。 */
  function multiFillGeom(n, availW, availH) {
    var g = MULTI_GAP;
    var m = n - 1;
    var best = null;
    var maxK = Math.min(5, m - 1);
    for (var kR = 1; kR <= maxK; kR++) {
      var kB = m - kR;
      if (kB < 1) continue;
      var tileW = (availW - g * (kB - 1)) / kB;
      var stripH = tileW * 9 / 16;
      var mainH = availH - stripH - g;
      var mainW = mainH * 16 / 9;
      var colW = availW - mainW - g;
      if (colW < 140) {                  // 主画面太宽会把右列挤没：按右列最小宽反推
        mainW = Math.max(200, availW - g - 140);
        mainH = mainW * 9 / 16;
        stripH = Math.max(60, availH - mainH - g);
        colW = availW - mainW - g;
      }
      if (mainH < 120 || stripH < 60 || colW < 140) continue;
      var rh = (mainH - g * (kR - 1)) / kR;
      if (rh < 60) continue;
      // 底排与右列各自偏离 16:9 多少（底排通常严格 16:9，越界的只可能是反推那条路）
      var score = Math.abs(colW / rh - 16 / 9) + Math.abs(tileW / stripH - 16 / 9);
      if (!best || score < best.score - 1e-9 ||
          (Math.abs(score - best.score) < 1e-9 && tileW > best.tileW)) {
        best = { kB: kB, kR: kR, tileW: tileW, stripH: stripH,
                 mainW: mainW, mainH: mainH, colW: colW, score: score };
      }
    }
    return best;
  }

  /* ---------------- 联动布局模板（1 主半包围 / 1 主全包围 / 2 主 / 3 主） ----------------
     与「网格 / 聚焦」并列的一组可切换模板：主画面数量由模板定（1、2 或 3），其余格子是小窗。
       m1h 半包围：主画面左上，小窗排成「底部一排 + 右侧一列」；
       m1f 全包围：主画面居中，小窗围在上下左右四边；
       m2 / m3  ：2~3 个主画面上排并排，小窗在下方铺满。
     全部按 px 绝对定位（复用 .filling 的规则）。每格仍按 16:9 算、靠 contain 居中 ——
     用户明确要求完整展示画面不裁剪，所以宁可留一点边也不切画面。 */
  var MULTI_TPL = { m1h: 1, m1f: 1, m2: 2, m3: 3 };

  function multiTplOrder(cells) {
    var order = multiOrderCells(cells);
    if (multiFocusId) {                // 点过 ⤢ 的那格排成第一个主画面
      var fi = -1;
      order.some(function (c, i) {
        if (c.getAttribute('data-id') === multiFocusId) { fi = i; return true; }
        return false;
      });
      if (fi > 0) order.unshift(order.splice(fi, 1)[0]);
    }
    return order;
  }

  function multiPut(cell, b, lead) {
    cell.style.left = Math.max(0, Math.round(b.x)) + 'px';
    cell.style.top = Math.max(0, Math.round(b.y)) + 'px';
    cell.style.width = Math.max(60, Math.round(b.w)) + 'px';
    cell.style.height = Math.max(34, Math.round(b.h)) + 'px';
    cell.style.display = '';
    if (lead) cell.classList.add('lead');
  }

  /* 一块矩形里把 count 个小窗排成 16:9 网格：行数遍历取「单格最大」的那个，整块居中。
     行尾不足时该行自身居中，不贴左（避免看起来歪）。 */
  function multiBandBoxes(count, x0, y0, W, H) {
    if (count <= 0) return [];
    var best = null, rows, cols, sz;
    for (rows = 1; rows <= count; rows++) {
      cols = Math.ceil(count / rows);
      sz = multiTileSize(cols, rows, W, H);
      if (!best || sz.w * sz.h > best.score) {
        best = { rows: rows, cols: cols, w: sz.w, h: sz.h, score: sz.w * sz.h };
      }
    }
    var b = best, out = [], g = MULTI_GAP;
    var blockH = b.rows * b.h + (b.rows - 1) * g;
    var yOff = y0 + Math.max(0, (H - blockH) / 2);
    for (var i = 0; i < count; i++) {
      var r = Math.floor(i / b.cols), c = i % b.cols;
      var inRow = Math.min(b.cols, count - r * b.cols);
      var rowW = inRow * b.w + (inRow - 1) * g;
      out.push({ x: x0 + (W - rowW) / 2 + c * (b.w + g), y: yOff + r * (b.h + g),
                 w: b.w, h: b.h });
    }
    return out;
  }

  /* 半包围：主画面左上；底排 kB 个 + 右列 kR 个（kB + kR = m）。
     遍历 kR 取「各块比例最接近 16:9」的那个；主画面比 16:9 矮时多出的高度让给底排。 */
  function multiTplSemiBoxes(W, H, m) {
    var g = MULTI_GAP;
    if (m <= 0) {
      var w0 = Math.min(W, H * 16 / 9), h0 = w0 * 9 / 16;
      return { main: { x: (W - w0) / 2, y: (H - h0) / 2, w: w0, h: h0 }, subs: [] };
    }
    var best = null, kR, kB, bh, bw, mainH, cw, th, mainW, mh, distort;
    for (kR = 0; kR <= m; kR++) {
      kB = m - kR;
      bh = 0; bw = 0; mainH = H;
      if (kB > 0) {
        bw = (W - g * (kB - 1)) / kB;
        bh = bw * 9 / 16;
        mainH = H - bh - g;
      }
      if (mainH < 100) continue;
      cw = 0; th = 0;
      if (kR > 0) {
        th = (mainH - g * (kR - 1)) / kR;
        cw = th * 16 / 9;
      }
      mainW = W - (kR > 0 ? cw + g : 0);
      if (mainW < 160) continue;
      mh = Math.min(mainH, mainW * 9 / 16);
      if (mh < 90) continue;
      mainW = mh * 16 / 9;              // 高度受限时宽度跟着收，始终保持严格 16:9
      /* 主画面必须是明显更大的那个：否则「1 主 + 小窗」名不副实（交回下面的兜底摆法） */
      var smallA = Math.max(kB > 0 ? bw * bh : 0, kR > 0 ? cw * th : 0);
      if (smallA > 0 && mainW * mh < smallA * 1.6) continue;
      if (kB > 0) bh += mainH - mh;
      distort = Math.abs(mainW / mh - 16 / 9);
      if (kB > 0) distort += Math.abs(bw / bh - 16 / 9);
      if (kR > 0) distort += Math.abs(cw / th - 16 / 9);
      if (!best || distort < best.distort) {
        best = { distort: distort, mainW: mainW, mainH: mh, cw: cw, th: th,
                 bw: bw, bh: bh, kB: kB, kR: kR };
      }
    }
    if (!best) {
      // 极端尺寸（小窗太多、墙太窄）下上面的枚举可能一个都不成立：
      // 退成「主画面左、小窗在右列竖向等分」也总比没有模板强
      var fw = Math.min(W * 0.66, H * 16 / 9), fh = fw * 9 / 16;
      var sw2 = W - fw - g;
      if (sw2 < 80) return null;
      var subs2 = [], sh2 = (H - g * (m - 1)) / m;
      for (var q = 0; q < m; q++) {
        subs2.push({ x: fw + g, y: q * (sh2 + g), w: sw2, h: sh2 });
      }
      return { main: { x: 0, y: (H - fh) / 2, w: fw, h: fh }, subs: subs2 };
    }
    var subs = [], i;
    for (i = 0; i < best.kB; i++) {
      subs.push({ x: i * (best.bw + g), y: H - best.bh, w: best.bw, h: best.bh });
    }
    for (i = 0; i < best.kR; i++) {
      subs.push({ x: W - best.cw, y: i * (best.th + g), w: best.cw, h: best.th });
    }
    return { main: { x: 0, y: 0, w: best.mainW, h: best.mainH }, subs: subs };
  }

  /* 全包围：主画面居中；小窗同尺寸 16:9，排成左列 + 右列 + 上方一排 + 下方一排。
     枚举「每列放几行」（剩下的给上下两排），按「铺满率 + 是否四面都有小窗」挑最优；
     摆不下（小窗太少或墙太矮）返回 null，由调用方退回半包围。 */
  function multiTplSurroundBoxes(W, H, m) {
    var g = MULTI_GAP;
    if (m <= 0) {
      var w0 = Math.min(W, H * 16 / 9), h0 = w0 * 9 / 16;
      return { main: { x: (W - w0) / 2, y: (H - h0) / 2, w: w0, h: h0 }, subs: [] };
    }
    function plan(side, nTop, nBot) {
      var tw = 0, th = 0, capRow = 99;
      if (side > 0) {
        th = (H - g * (side - 1)) / side;
        tw = th * 16 / 9;
        if (tw > W * 0.36) return null;
      }
      var midX = side > 0 ? tw + g : 0;
      var midW = W - 2 * midX;
      if (midW < 200) return null;
      if (side > 0) {
        if (nTop > 0) {
          capRow = Math.floor((midW + g) / (tw + g));
          if (nTop > capRow || nBot > capRow) return null;
        }
      } else {
        var n = Math.max(nTop, nBot);
        if (n > 0) {
          tw = (W - g * (n - 1)) / n;
          th = tw * 9 / 16;
          if (th > H * 0.38) return null;
        }
      }
      var midH = H - (nTop > 0 ? th + g : 0) - (nBot > 0 ? th + g : 0);
      if (midH < 120) return null;
      var mainH = Math.min(midH, midW * 9 / 16);
      if (mainH < 90) return null;
      var mainW = mainH * 16 / 9;
      if (mainW * mainH < tw * th * 1.6) return null;      // 主画面必须明显大于小窗
      var subs = [], i;
      for (i = 0; i < side; i++) {                         // 左右两列，上下均分
        subs.push({ x: 0, y: i * (th + g), w: tw, h: th });
        subs.push({ x: W - tw, y: i * (th + g), w: tw, h: th });
      }
      var rw, xr;
      if (nTop > 0) {
        rw = nTop * tw + (nTop - 1) * g;
        xr = midX + (midW - rw) / 2;
        for (i = 0; i < nTop; i++) subs.push({ x: xr + i * (tw + g), y: 0, w: tw, h: th });
      }
      if (nBot > 0) {
        rw = nBot * tw + (nBot - 1) * g;
        xr = midX + (midW - rw) / 2;
        for (i = 0; i < nBot; i++) subs.push({ x: xr + i * (tw + g), y: H - th, w: tw, h: th });
      }
      var topUse = nTop > 0 ? th + g : 0;
      var mainBox = { x: midX + (midW - mainW) / 2,
                      y: topUse + (midH - mainH) / 2, w: mainW, h: mainH };
      var used = (side * 2 + nTop + nBot) * tw * th + mainW * mainH;
      var score = used / (W * H) * 100 + (side > 0 && nTop > 0 && nBot > 0 ? 8 : 0);
      return { main: mainBox, subs: subs, score: score };
    }
    var best = null, rest, nTop, nBot, r;
    for (var side = 0; side * 2 <= m; side++) {
      rest = m - side * 2;
      nTop = Math.ceil(rest / 2);
      nBot = rest - nTop;
      r = plan(side, nTop, nBot);
      if (r && (!best || r.score > best.score)) best = r;
    }
    return best ? { main: best.main, subs: best.subs } : null;
  }

  function multiTplLayout(grid, cells, W, H) {
    var k = MULTI_TPL[multiLayout];
    if (!k || !cells.length) return false;
    var order = multiTplOrder(cells);
    var mainN = Math.min(k, order.length);
    var mains = order.slice(0, mainN);
    var subs = order.slice(mainN);
    var m = subs.length, g = MULTI_GAP;
    var boxes = null, i;
    if (multiLayout === 'm1h' || multiLayout === 'm1f') {
      var one = multiLayout === 'm1f' ? multiTplSurroundBoxes(W, H, m) : null;
      one = one || multiTplSemiBoxes(W, H, m);
      if (!one) return false;
      boxes = { mains: [one.main], subs: one.subs };
    } else if (m <= 0) {
      boxes = { mains: multiBandBoxes(mains.length, 0, 0, W, H), subs: [] };
    } else {
      var mw = Math.min((W - g * (mainN - 1)) / mainN, H * 0.64 * 16 / 9);
      var mh = mw * 9 / 16;
      var x0 = (W - (mainN * mw + (mainN - 1) * g)) / 2;
      var bandY = mh + g;
      boxes = {
        mains: mains.map(function (_, j) { return { x: x0 + j * (mw + g), y: 0, w: mw, h: mh }; }),
        subs: multiBandBoxes(m, 0, bandY, W, H - bandY)
      };
    }
    grid.classList.add('filling');
    var mi = 0, si = 0;
    order.forEach(function (c) {
      if (mains.indexOf(c) >= 0) {
        var b = boxes.mains[mi++];
        if (b) multiPut(c, b, true);
      } else {
        var b2 = boxes.subs[si++];
        if (b2) multiPut(c, b2, false);
      }
    });
    return true;
  }

  function layoutMultiFill(grid, n, availW, availH, cells) {
    var geo = multiFillGeom(n, availW, availH);
    if (!geo) return false;
    var order = multiOrderCells(cells);
    var main = order.filter(function (x) {
      return x.getAttribute('data-id') === multiFocusId;
    })[0] || order[0];
    main.classList.add('lead');
    var subs = order.filter(function (x) { return x !== main; });
    var hR = (geo.mainH - MULTI_GAP * (geo.kR - 1)) / geo.kR;
    grid.classList.add('filling');
    main.style.left = '0px';
    main.style.top = '0px';
    main.style.width = geo.mainW + 'px';
    main.style.height = geo.mainH + 'px';
    subs.forEach(function (c, i) {
      if (i < geo.kB) {                       // 底排
        c.style.left = (i * (geo.tileW + MULTI_GAP)) + 'px';
        c.style.top = (availH - geo.stripH) + 'px';
        c.style.width = geo.tileW + 'px';
        c.style.height = geo.stripH + 'px';
      } else {                                // 右侧一列
        var j = i - geo.kB;
        c.style.left = (geo.mainW + MULTI_GAP) + 'px';
        c.style.top = (j * (hR + MULTI_GAP)) + 'px';
        c.style.width = geo.colW + 'px';
        c.style.height = hR + 'px';
      }
    });
    return true;
  }

  function multiPlan(n, availW, availH) {
    if (multiFocusId && n > 1 && multiLayout !== 'free') {
      /* 聚焦时副画面必须读作「一条底排 + 一列右侧」。宫格能做到这件事的唯一形态是
         **3 列**（主画面 2×2 → 右侧只剩 1 列）+ **3 行**（底排只剩 1 排），容量 5 个陪衬。
         4 列时右侧会变成两列、4 行时下方会变成两排 —— 都是用户明确禁止的。

         以前这里靠 `空洞 或 覆盖率<85%` 触发填满布局，于是**宽屏**下 4×3 的覆盖率
         刚好过线（实测 1400×700 的墙 → 0.847），9 路就走回 4×3 —— 右侧出现 2×2
         （用户 2026-11-05 截图反馈）。改成结构性判断：陪衬 >5 一律「底排 + 右列」。 */
      var m = n - 1;
      if (m > 5) {
        var geo = multiFillGeom(n, availW, availH);
        if (geo) return { fill: true, cols: 0, rows: 0, main: true };
      }
      // 6 路以内（陪衬 ≤5）：3 列 × 3 行本来就正好，格子是纯 16:9、不裁切。
      return multiBestPlan(n, availW, availH, true, m >= 3 ? 3 : 6);
    }
    if (multiLayout === 'auto') return multiBestPlan(n, availW, availH, false);
    var fixed = { g1: 1, g2: 2, g4: 2, g6: 3, g9: 3 }[multiLayout];
    if (!fixed) return multiBestPlan(n, availW, availH, false);
    return { cols: fixed, rows: Math.ceil(n / fixed), main: false };
  }

  /* 按显示顺序分配 (行,列)。
     聚焦时主画面固定在左上 2×2，副画面**先铺满最底下一排**，再往上加右侧的列 ——
     这样副画面永远读作「一条底排 + 一列右侧」，不会在右边堆出 2×2 的小画面块
     （用户 2026-11-05：副画面固定一排，别加第二排）。 */
  function multiAssign(order, plan, mainCell) {
    var slots = [], r, c;
    if (plan.main) {
      for (c = 1; c <= plan.cols; c++) {
        if (!(plan.rows <= 2 && c <= 2)) slots.push([plan.rows, c]);   // 底排
      }
      for (c = 3; c <= plan.cols; c++) {
        for (r = plan.rows - 1; r >= 1; r--) slots.push([r, c]);        // 右侧各列（自下而上）
      }
    } else {
      for (r = 1; r <= plan.rows; r++) {
        for (c = 1; c <= plan.cols; c++) slots.push([r, c]);
      }
    }
    var k = 0;
    return order.map(function (cell) {
      if (plan.main && cell === mainCell) return [1, 1];
      return slots[k++] || null;
    });
  }

  /* 一格的像素尺寸：先按宽度铺满，再看高度够不够，取小的那个 —— 天然 16:9 */
  function multiTileSize(cols, rows, availW, availH) {
    var freeW = Math.max(0, availW - MULTI_GAP * (cols - 1));
    var freeH = Math.max(0, availH - MULTI_GAP * (rows - 1));
    var w = freeW / cols;
    var h = w * 9 / 16;
    if (h * rows > freeH) {
      h = freeH / rows;
      w = h * 16 / 9;
    }
    return { w: Math.max(80, Math.floor(w)), h: Math.max(45, Math.floor(h)) };
  }

  /* ------------------------------------------------------------ 竖屏画面墙
     竖屏只做一件事：**统一网格**。之前那套「主画面 + 70% 第二格 + 右列 + 按需分列」
     在 656×1320 的监控室里排成了参差的几行（宽窄不一、最后一行孤零零一格、
     行与行左右边缘都对不上），用户 2026-11-10 截图反馈。
     现在：
       · 宽度 ≥480 用 2 列，否则 1 列；
       · 聚焦时主画面占 2 列（1 列时就是整行宽），严格 16:9；
       · 自动模式下若「第一格放大 + 其余两列」放得进一屏，也放大第一格，
         否则保持等宽网格（小窗优先不滚动）；
       · 其余格子一律同宽同高，按列数往下铺；最后一行不足时贴左列；
       · 间距仍是横屏的 4px，字号沿用同一套阶梯，不另做一套「竖屏小字」。
     墙高按内容算：放得下就贴着内容，放不下就墙内滚动。 */
  function multiPortraitWall(availW, availH) {
    // 墙「高 > 宽」就按竖屏处理：窗口是不是竖屏会自然反映到这里，
    // 同一窗口里左栏收起/展开、侧栏占宽也会自动跟着换排法。
    return availH > availW * 1.05;
  }

  function multiPortraitLayout(grid, cells, availW, winH) {
    var g = MULTI_GAP;
    var n = cells.length;
    var order = multiOrderCells(cells);
    var focus = !!multiFocusId && n > 1 && multiLayout !== 'free';
    var cols = (n === 1 || availW < 480) ? 1 : 2;   // 只有一路就别按两列排（会只占半宽）
    var cellW = Math.floor((availW - g * (cols - 1)) / cols);
    var cellH = Math.round(cellW * 9 / 16);
    var main = null;
    var rest = order.slice();
    if (focus) {
      main = order.filter(function (x) {
        return x.getAttribute('data-id') === multiFocusId;
      })[0] || order[0];
      rest = order.filter(function (x) { return x !== main; });
    } else if (cols === 2 && n >= 4) {
      /* 自动模式也想把高度用起来：第一格放大到「两列 × 两行」（仍严格 16:9），
         其余照常两列铺。只在放得下时这么做 —— 600 宽这类小窗放大后会多出
         一条 89px 的滚动，那就保持等宽网格，不硬塞。 */
      var featH = Math.round(availW * 9 / 16) + g
        + Math.ceil((n - 1) / cols) * cellH
        + (Math.ceil((n - 1) / cols) - 1) * g;
      if (featH <= winH + 24) {
        main = order[0];
        rest = order.slice(1);
      }
    }

    var boxes = [], y = 0;
    if (main) {
      // 占满整行（2 列 + 中间那道缝），仍是 16:9
      var mw = cols === 2 ? availW : cellW;
      var mh = Math.round(mw * 9 / 16);
      boxes.push({ cell: main, x: 0, y: 0, w: mw, h: mh });
      y = mh + g;
    }
    rest.forEach(function (cell, i) {
      var row = Math.floor(i / cols), col = i % cols;
      // 一律左对齐到网格：最后一行只剩一格时也贴左列，保持「所有左边缘只有两个位置」。
      // 居中会让它多出第三个 x 坐标，截图里看起来就是「歪的」。
      boxes.push({ cell: cell,
        x: col * (cellW + g),
        y: y + row * (cellH + g),
        w: cellW, h: cellH });
    });
    var H = 0;
    boxes.forEach(function (b) { H = Math.max(H, b.y + b.h); });

    grid.classList.add('portrait');
    /* winH 里已经给右下角浮标留了 64px；浮标实际只占 40px，所以内容超高时可以
       再借用 24px，避免差几像素就多出一条没意义的滚动条。 */
    grid.style.height = Math.max(260, Math.min(winH + 24, H + 8)) + 'px';
    boxes.forEach(function (b) {
      var c = b.cell;
      c.style.left = b.x + 'px';
      c.style.top = b.y + 'px';
      c.style.width = b.w + 'px';
      c.style.height = b.h + 'px';
      if (focus && c === main) c.classList.add('lead');
    });
    return H;
  }

  /* 显示顺序：用户在墙上拖过的顺序（记忆在 localStorage），没记录的按 DOM 顺序接在后面 */
  var multiOrder = store.get('xl_mf_order', []) || [];

  function multiOrderCells(cells) {
    var idx = {};
    (multiOrder || []).forEach(function (id, i) { idx[id] = i; });
    return cells.slice().sort(function (a, b) {
      var ia = idx[a.getAttribute('data-id')], ib = idx[b.getAttribute('data-id')];
      if (ia == null && ib == null) return 0;
      if (ia == null) return 1;
      if (ib == null) return -1;
      return ia - ib;
    });
  }

  function multiSwap(a, b) {
    var cells = Array.prototype.slice.call(document.querySelectorAll('#multi-grid .ms-cell'));
    var ids = multiOrderCells(cells).map(function (c) { return c.getAttribute('data-id'); });
    var ia = ids.indexOf(a), ib = ids.indexOf(b);
    if (ia < 0 || ib < 0) return;
    ids[ia] = b; ids[ib] = a;
    multiOrder = ids;
    store.set('xl_mf_order', ids);
  }

  /* 换位后做一次 FLIP：先量旧位置，重排后再从旧位置滑过去（纯 transform，不动布局） */
  function multiRelayout() {
    var cells = Array.prototype.slice.call(document.querySelectorAll('#multi-grid .ms-cell'));
    var before = cells.map(function (c) { return c.getBoundingClientRect(); });
    applyMultiLayout();
    cells.forEach(function (c, i) {
      var a = before[i], b = c.getBoundingClientRect();
      var dx = a.left - b.left, dy = a.top - b.top;
      if (!dx && !dy) return;
      if (!c.animate) return;
      c.animate([{ transform: 'translate(' + dx + 'px,' + dy + 'px)' }, { transform: 'none' }],
        { duration: 260, easing: 'cubic-bezier(.22, 1, .36, 1)' });
    });
  }

  function applyMultiLayout() {
    var grid = document.getElementById('multi-grid');
    if (!grid) return;
    document.body.classList.toggle('multi-imm', !!multiImm);
    var immX = document.getElementById('multi-imm-exit');
    if (immX) immX.hidden = !multiImm;
    var all = Array.prototype.slice.call(grid.querySelectorAll('.ms-cell'));
    /* 被最小化的不参与排版：n 只用「还看得见的」那几路，其余照常留在 DOM 里
       （视频不停，恢复时立刻有画面 —— 语义是「隐藏窗口」，不是「关掉这一路」）。 */
    var cells = all.filter(function (x) {
      return !multiHidden[x.getAttribute('data-id')];
    });
    var n = cells.length;
    var i, c;
    // 全部最小化：网格让位给一句说明，别留一块空黑墙
    var allHidden = all.length > 0 && n === 0;
    var emptyEl = document.getElementById('multi-empty');
    if (emptyEl) emptyEl.hidden = !allHidden;
    if (allHidden) {
      /* 先把墙高算出来（这时网格还在，offsetTop 才准），再把空间让给说明块 ——
         否则空态只有内容高度，页面剩下大半是空的。 */
      var wallH = sizeMultiGrid();
      if (emptyEl) emptyEl.style.minHeight = Math.max(260, wallH || 0) + 'px';
      grid.style.display = 'none';
      renderHiddenChip();
      return;
    }
    grid.style.display = '';
    renderHiddenChip();
    // 聚焦的那格可能已经被取消勾选删掉了；只剩一格时聚焦没有意义
    if (multiFocusId && !grid.querySelector('.ms-cell[data-id="' + multiFocusId + '"]')) {
      multiFocusId = '';
    }
    if (n < 2) multiFocusId = '';
    if (multiLayout === 'free') multiFocusId = '';   // 自由布局用拖动缩放，不用聚焦
    /* 聚焦被布局清掉（取消勾选删掉了那一格 / 只剩一路 / 换成自由布局）：
       由聚焦打开的弹幕面板要跟着收起，否则左栏会停在弹幕上、回不到关注列表。 */
    if (!multiFocusId && multiChatFromFocus) {
      multiChatFromFocus = false;
      multiChatOpen = false;
      if (multiChatRoom) chatUnwatch(multiChatRoom, 'focus');
      multiChatRoom = '';
      monShown = 0;
      applyMultiSide();
    }

    grid.classList.toggle('free', multiLayout === 'free');
    grid.classList.remove('filling', 'portrait');
    grid.style.gridTemplateColumns = '';
    grid.style.gridTemplateRows = '';
    grid.style.justifyContent = '';
    grid.style.alignContent = '';
    for (i = 0; i < all.length; i++) {
      c = all[i];
      c.classList.remove('lead');
      c.style.gridColumn = '';
      c.style.gridRow = '';
      c.style.left = c.style.top = c.style.width = c.style.height = '';
      c.style.zIndex = '';
      c.style.display = multiHidden[c.getAttribute('data-id')] ? 'none' : '';
    }
    if (!n) { sizeMultiGrid(); return; }

    if (multiLayout === 'free') {
      if (!multiFreeRectsOk(cells, n)) multiFreeTileRects(cells, n);
      for (i = 0; i < cells.length; i++) {
        var box = freeRectFor(cells[i].getAttribute('data-id'), i, n);
        cells[i].style.left = box.x + '%';
        cells[i].style.top = box.y + '%';
        cells[i].style.width = box.w + '%';
        cells[i].style.height = box.h + '%';
      }
      sizeMultiGrid();
      return;
    }

    var winH = sizeMultiGrid();                      // 先定可用高度，再按它算格子尺寸
    var availW = grid.clientWidth;
    /* 墙比宽高（竖屏、或左栏收起后变窄的长墙）：改走竖屏分层几何。
       自由布局是用户自己按百分比摆的，等比跟着窗口走，这里不接管。 */
    if (multiPortraitWall(availW, winH) && multiLayout !== 'free') {
      multiPortraitLayout(grid, cells, availW, winH);
      return;
    }
    /* 联动模板（1主半包围 / 1主全包围 / 2主 / 3主）：自己算 px box，算不出来再走通用宫格 */
    if (MULTI_TPL[multiLayout] && multiTplLayout(grid, cells, availW, winH)) return;
    var plan = multiPlan(n, availW, grid.clientHeight);
    if (plan.fill) {
      if (layoutMultiFill(grid, n, grid.clientWidth, grid.clientHeight, cells)) return;
      // 万一某个尺寸下算不出「底排 + 右列」的几何（墙太窄/太矮），退回 3 列宫格：
      // 不能带着 cols=0 往下走，multiTileSize 会除零。
      plan = multiBestPlan(n, grid.clientWidth, grid.clientHeight, true, 3);
      grid.classList.remove('filling');
    }
    var size = multiTileSize(plan.cols, plan.rows, grid.clientWidth, grid.clientHeight);
    grid.style.gridTemplateColumns = 'repeat(' + plan.cols + ', ' + size.w + 'px)';
    grid.style.gridTemplateRows = 'repeat(' + plan.rows + ', ' + size.h + 'px)';
    // 行数太多（比如单列 N 路）时内容比容器高：这时从顶部排、允许滚动，居中会把第一行顶出去
    var needH = size.h * plan.rows + MULTI_GAP * (plan.rows - 1);
    grid.style.alignContent = (needH > grid.clientHeight + 1) ? 'start' : 'center';

    var order = multiOrderCells(cells);
    var mainCell = null;
    if (plan.main) {
      mainCell = order.filter(function (x) {
        return x.getAttribute('data-id') === multiFocusId;
      })[0] || order[0];
      mainCell.classList.add('lead');
    }
    var poss = multiAssign(order, plan, mainCell);
    order.forEach(function (cell, k) {
      var p = poss[k];
      if (!p) {                       // 网格装不下（理论上不会）：先藏起来，别叠在一起
        cell.style.display = 'none';
        return;
      }
      cell.style.display = '';
      // 主画面占 2×2：2×2 的宽高比仍是 16:9，所以放大后同样没有黑边
      var isMain = (plan.main && cell === mainCell);
      cell.style.gridRow = isMain ? (p[0] + ' / span 2') : p[0];
      cell.style.gridColumn = isMain ? (p[1] + ' / span 2') : p[1];
    });
  }

  function multiRestartCell(cell) {   // 单路画质切换：只重连这一格，别的路不动
    var key = cell.getAttribute('data-id');
    multiPlayers = multiPlayers.filter(function (p) {
      if (p && p._cellKey === key) {
        try { p.destroy(); } catch (e) { /* 已销毁 */ }
        return false;
      }
      return true;
    });
    startMultiCell(cell._s, cell, cell._src);
  }

  /* 单击卡片 = 只重连这一路：销毁这一格的 player、重新查一次开播状态再连回去。
     只按这一格的 key 过滤 multiPlayers，别的格子、布局、聚焦状态都不动。
     4 秒内重复点击忽略 —— 连点会堆出多条流，反而更容易卡。 */
  function multiReconnect(cell) {
    if (!cell || cell._busy) return;
    cell._busy = true;
    cell._manual = true;                     // 让后续文案知道这是「手动重连」
    cell.classList.add('reconnecting');
    var st = cell.querySelector('[data-role="state"]');
    if (st) st.textContent = '正在重新连接…';
    multiRestartCell(cell);
    setTimeout(function () {
      cell._busy = false;
      cell.classList.remove('reconnecting');
    }, 4000);
  }

  function multiAdd() {   // ＋ 添加直播间：房间号 / 直播间链接 / b23.tv 短链
    var text = window.prompt('输入直播间号、直播间链接（live.bilibili.com/…）或 b23.tv 短链：');
    if (!text) return;
    mfNote('正在解析「' + text.slice(0, 40) + '」…');
    fetch('/api/live/resolve?input=' + encodeURIComponent(text))
      .then(function (r) {
        return r.json().then(function (j) { return { code: r.status, j: j }; });
      })
      .then(function (res) {
        if (state.view !== 'multi') return;
        if (res.code !== 200) {
          mfNote((res.j && res.j.error) || '添加失败');
          return;
        }
        var card = res.j;
        var dup = mfAllList().some(function (x) { return x.mid === card.mid; });
        if (!dup) multiCustom.unshift(card);
        multiFollowOn[card.mid] = true;
        saveMfState();
        if (multiSrc !== 'following') {
          var b = document.querySelector('#multi-src [data-msrc="following"]');
          if (b) {
            b.click();                     // 走切换事件：按钮状态与记忆一起更新
          } else {
            multiSrc = 'following';
            store.set('xl_mf_src', multiSrc);
            renderMulti();
          }
          return;                        // click 里会自己渲染
        }
        renderFollowList();
        renderFollowGrid(true);       // 只多一路：别把已在播的其它几路一起断掉重连
        mfNote('已添加：' + (card.uname || ('房间 ' + card.room))
          + (card.living ? '' : '（当前未开播，格子会显示状态）'));
      })
      .catch(function () {
        if (state.view !== 'multi') return;
        mfNote('添加失败（网络问题），稍后再试');
      });
  }

  function mfNote(text) {
    var n = document.getElementById('multi-note');
    if (n) n.textContent = text || '';
  }

  /* 左栏（关注主播列表）的显隐统一走这里：
       · 「我的板块」没有列表（整墙就是全部主播）→ 藏起来，按钮也藏；
       · 「关注的直播」→ 按用户上次的收起状态决定，按钮文案跟着变。 */
  function applyMultiSide() {
    var side = document.getElementById('multi-side');
    var btn = document.getElementById('multi-side-toggle');
    var chat = document.getElementById('multi-chat');
    var ct = document.getElementById('multi-chat-toggle');
    var hasSide = (multiSrc === 'following' || multiSrc === 'recommend'
                   || multiSrc === 'guild');
    if (chat) chat.hidden = !multiChatOpen;
    if (side) side.hidden = multiChatOpen || !hasSide || multiSideHidden;
    if (btn) {
      btn.hidden = !hasSide || multiChatOpen;
      btn.textContent = multiSideHidden ? '› 展开列表' : '‹ 收起列表';
      btn.title = multiSideHidden ? '展开左侧主播列表' : '收起左侧主播列表，画面墙铺满整行';
    }
    if (ct) {
      /* 左栏原本只在「关注的直播 / 推荐 / 工会」出现；现在「我的板块」也要能发弹幕，
         所以这个按钮所有来源都留着 —— 没有列表的那一边配合写「关闭弹幕」。 */
      ct.hidden = false;
      ct.classList.toggle('on', multiChatOpen);
      ct.textContent = multiChatOpen ? (hasSide ? '返回列表' : '关闭弹幕') : '聚焦弹幕';
      ct.title = multiChatOpen ? '收起弹幕，回到左侧主播列表'
                               : '把左侧换成当前这一路的实时弹幕（可发送）';
    }
  }

  function multiFollowCellHtml(s) {
    return '<div class="ms-cell loading" data-id="' + esc(s.mid) + '" style="--lc:#8a8a95">'
      + '<video muted playsinline></video>'
      + msMinHtml()
      + msOffHtml(s.uname, s.face, '正在获取开播状态…')
      + '<div class="ms-dm" hidden></div>'
      + msBarHtml('关注', s.uname, '#8a8a95', s.room) + '</div>';
  }

  function startMultiFollowCell(s, cell) {
    startMultiCell(s, cell, {
      // 左栏数据里已经有房间号了：按房间号确认（只打一趟 B 站接口），比再按 uid 查一遍快
      info: '/api/live/playinfo?room=' + encodeURIComponent(s.room),
      stream: function (qn) {
        return multiWsUrl('room=' + encodeURIComponent(s.room) + '&qn=' + qn);
      }
    });
  }

  function mfItemHtml(s) {
    var on = multiFollowOn[s.mid] ? ' on' : '';
    /* 头像统一走 faceHtml：取不到图时由 bindFaceFallback 换成首字母占位。
       （原来是裸 <img>，/api/img 一失败就只剩一个灰圆圈，也不报错。） */
    /* 上游偶尔只给标题不给昵称：用标题兜底，别渲染出一行空白名字。 */
    var showName = s.uname || s.name || ('主播 ' + s.mid);
    var img = s.face
      ? faceHtml(s.face, 'mf-face', showName)
      : '<span class="mf-face mf-noface">' + esc(String(showName).charAt(0)) + '</span>';
    return '<div class="mf-item' + on + '" data-mid="' + esc(s.mid) + '">' + img
      + '<div class="mf-meta"><div class="mf-name"><span class="mf-nm">' + esc(showName) + '</span>'
      + '<span class="mf-live">LIVE</span></div>'
      + '<div class="mf-title" title="' + esc(s.title) + '">' + esc(s.title || '直播中') + '</div></div>'
      + '<div class="mf-pop">' + fmtNum(s.online || 0)
      + (s.follower ? '<em title="粉丝数（vtbs.moe）">粉 ' + fmtNum(s.follower) + '</em>' : '')
      + '</div></div>';
  }

  function mfPicked() {      // 当前该在墙上的那几路
    return mfAllList().filter(function (s) { return multiFollowOn[s.mid]; });
  }

  function mfPickedKeyNow() {   // 上面那批的指纹：mid + 房间号（房间号变了要重新取流）
    return mfPicked().map(function (s) { return s.mid + '@' + s.room; }).join(',');
  }

  function renderFollowGrid(keepIfSame) {
    var grid = document.getElementById('multi-grid');
    if (!grid) return;
    var picked = mfPicked();
    // 墙上这批格子（mid@room）与上次一模一样时**不重建**：重建 = multiTeardown 把每路直播
    // 都销毁再重连，刷新一次要黑屏好几秒。名单没变就别动它（只有静默刷新才会传 keepIfSame）。
    // ⚠️ 还要比对「墙上现在真的有哪些 id」：只看指纹的话，从「我的板块」切过来时
    // 指纹是空的、而墙上还留着别人家的格子，会被判成「没变」而一直留在那儿。
    var key = mfPickedKeyNow();
    var haveIds = [].map.call(grid.querySelectorAll('.ms-cell'), function (c) {
      return c.getAttribute('data-id');
    }).join(',');
    var wantIds = picked.map(function (s) { return String(s.mid); }).join(',');
    if (keepIfSame && key === mfPickedKey && haveIds === wantIds && grid.querySelector('.ms-cell')) return;
    mfPickedKey = key;
    multiTeardown();
    applyMultiLayout();
    if (!picked.length) {
      grid.innerHTML = '<p class="sub">点左侧列表里正在直播的主播，把它加进监控墙'
        + '（默认不自动播：每路都是一条常驻流，看几路由你点几路）。'
        + '也可以用「＋ 添加直播间」直接输入房间号。</p>';
      return;
    }
    grid.innerHTML = picked.map(multiFollowCellHtml).join('');
    bindFaceFallback(grid);
    picked.forEach(function (s) {
      var cell = grid.querySelector('.ms-cell[data-id="' + s.mid + '"]');
      if (cell) startMultiFollowCell(s, cell);
    });
    applyMultiLayout();                 // 路数定下来了：按它排一次
  }

  function addFollowCell(s) {
    var grid = document.getElementById('multi-grid');
    if (!grid) return;
    // 墙上原来是「空提示」时，先把提示换成真正的格子
    if (!grid.querySelector('.ms-cell')) grid.innerHTML = '';
    var tmp = document.createElement('div');
    tmp.innerHTML = multiFollowCellHtml(s);
    var cell = tmp.firstChild;
    grid.appendChild(cell);
    startMultiFollowCell(s, cell);
    mfPickedKey = mfPickedKeyNow();    // 单格增删是就地改 DOM：指纹同步跟上，别让下次刷新白重建
    applyMultiLayout();
  }

  function dropFollowCell(mid) {
    var grid = document.getElementById('multi-grid');
    multiPlayers = multiPlayers.filter(function (p) {
      if (p && p._cellKey === mid) { try { p.destroy(); } catch (e) { /* 已销毁 */ } return false; }
      return true;
    });
    var cell = grid && grid.querySelector('.ms-cell[data-id="' + mid + '"]');
    if (cell) cell.remove();
    mfPickedKey = mfPickedKeyNow();
    if (grid) applyMultiLayout();
  }

  function toggleFollow(mid, item) {
    if (multiFollowOn[mid]) {
      delete multiFollowOn[mid];
      if (item) item.classList.remove('on');
      dropFollowCell(mid);
      saveMfState();
      if (!Object.keys(multiFollowOn).length) renderFollowGrid();   // 空了就回到提示页
      return;
    }
    var s = null;
    mfAllList().some(function (x) { if (x.mid === mid) { s = x; return true; } return false; });
    if (!s) {
      // 以前这里直接 return：点了完全没反应，用户只会觉得「点不动」。
      // 会走到这里的真实情况是列表刚被后台刷新过（那一位下播了），所以重刷一次列表。
      mfNote('这一位已不在列表里（可能刚下播）—— 已刷新列表');
      renderFollowList();
      return;
    }
    multiFollowOn[mid] = true;
    if (item) item.classList.add('on');
    saveMfState();
    addFollowCell(s);
  }

  function renderFollowList() {
    var side = document.getElementById('multi-side');
    if (!side) return;
    applyMultiSide();
    /* 左栏正被弹幕面板占着：只更新数据、不写 DOM（写了看不见，还会把滚动位置打掉）。
       关闭面板时 restoreSideList() 会用缓存重画一次，所以不会停在旧内容上。 */
    if (multiChatOpen) return;
    var list = mfSideList();
    if (!list.length) {
      side.innerHTML = '<p class="sub" style="padding:10px">关注的主播里现在没有人在播；'
        + '手动添加的直播间在「我的板块」，也可以用「＋ 添加直播间」输入房间号。</p>';
      return;
    }
    side.innerHTML = '<input class="mf-search" type="search" placeholder="搜主播名 / 标题…">'
      + list.map(mfItemHtml).join('');
    bindFaceFallback(side);        // 头像失败 → 首字母占位，别留破图/空圈
  }

  /* 列表指纹：只比「会影响界面」的字段 —— 在线人数每几秒就变，但为了它重建整个左栏
     （输入框、滚动位置全丢）不值得。 */
  function mfListKey(list) {
    return (list || []).map(function (s) {
      return s.mid + '|' + s.uname + '|' + s.title + '|' + (s.room || '');
    }).join('\n');
  }

  function mfApplyList(list) {
    if (mfListKey(list) === mfListKey(multiFollowList)) return false;
    multiFollowList = list;
    renderFollowList();
    return true;
  }

  /* 旧数据的静默重试：**必须有上限和退避**。
     旧实现无脑 setTimeout 2.5 秒再来一次，而后端一旦刷新失败就会一直回 stale ——
     页面于是每 2.5 秒重取一次、永远停不下来（用户看到的「反复自动刷新」）。
     现在最多追 3 次（3 / 8 / 15 秒），仍失败就停在「数据为 N 分钟前，刷新失败」，
     等用户点「刷新开播状态」再同步取。 */
  /* 数据有多旧：超过两小时按「N 小时前」说（上游封禁时旧数据可能放很久） */
  function mfAgeText(ageMin) {
    return ageMin >= 120 ? (Math.round(ageMin / 60) + ' 小时前') : (ageMin + ' 分钟前');
  }

  function mfScheduleRetry(ageMin, n, auto) {
    if (mfRetryTimer) return;                 // 已经排了一条，别叠加
    if (!auto) return;                        // 后端已明确报错：等用户手动刷新
    if (mfRetryN >= 3) {
      if (state.view === 'multi' && multiSrc === 'following') {
        mfNote(n + ' 位关注在播 · 数据为 ' + mfAgeText(ageMin) + '，刷新失败（可点「刷新开播状态」重试）');
      }
      return;
    }
    var wait = [3000, 8000, 15000][mfRetryN] || 15000;
    mfRetryN += 1;
    mfRetryTimer = setTimeout(function () {
      mfRetryTimer = 0;
      if (state.view === 'multi' && multiSrc === 'following') {
        renderMultiFollowing(false, true);
      }
    }, wait);
  }

  function renderMultiFollowing(force, quiet) {
    var side = document.getElementById('multi-side');
    var grid = document.getElementById('multi-grid');
    if (!side || !grid) return;
    var seq = ++mfReqSeq;
    if (!quiet) {
      applyMultiSide();
      if (force && mfAllList().length) {
        mfNote('正在刷新开播状态…');       // 手动刷新：名单留着别闪，只在状态栏提示
      } else if (!multiChatOpen) {
        side.innerHTML = '<p class="sub" style="padding:10px">正在读关注列表…</p>';
      }
      // 已勾选的那几路先画出来顶着（keepIfSame：名单没回之前别把正在播的流断掉重连）
      renderFollowGrid(true);
    }
    // 后端是「先给旧的、后台刷新」：冷启动约 1.5 秒，之后每次都是毫秒级。
    fetch('/api/following/live' + (force ? '?refresh=1' : ''))
      .then(function (r) {
        return r.json().then(function (j) { return { code: r.status, j: j }; });
      })
      .then(function (res) {
        // 等回来时可能已经切走，或已被后发的请求取代（晚回的旧响应直接丢掉）
        if (state.view !== 'multi' || seq !== mfReqSeq) return;
        if (res.code !== 200) {
          if (!quiet) {
            if (!multiChatOpen) {
              side.innerHTML = '<p class="sub" style="padding:10px">'
                + esc((res.j && res.j.error) || '读取失败') + '</p>';
            }
            renderFollowGrid(true);
          }
          return;
        }
        var list = res.j.list || [];
        /* mfApplyList 只在「名单真变了」时才重画左栏（省得每次都把搜索框和滚动位置打掉）。
           但切来源回来时左栏刚被清空、数据又恰好没变，它就会一直空着 —— 这里补一次。 */
        if (!mfApplyList(list) && !multiChatOpen && !side.querySelector('.mf-item')) {
          renderFollowList();
        }
        renderFollowGrid(true);      // 墙上的格子没变就不重建（见 renderFollowGrid 的 keepIfSame）
        var ageMin = Math.max(1, Math.round((res.j.age || 0) / 60));
        if (!quiet) {
          mfNote(list.length + ' 位关注在播 · 点左侧加入监控墙（声音默认关）'
            + (res.j.stale
                ? ('　·　数据为 ' + mfAgeText(ageMin) + '，'
                   + (res.j.error || '正在后台刷新…'))
                : ''));
        }
        if (res.j.stale) {
          /* 明确失败（不是后台还在刷）就别再自动追了：再自动重试只会继续失败，
             把「刷新」留给用户点按钮，避免看起来像在不停刷新。 */
          mfScheduleRetry(ageMin, list.length, !res.j.error || res.j.refreshing);
        } else {
          /* 拿到了新数据：把重试预算清回去，下一次旧数据还能再追三轮 */
          mfRetryN = 0;
          if (mfRetryTimer) { clearTimeout(mfRetryTimer); mfRetryTimer = 0; }
        }
      })
      .catch(function () {
        if (state.view !== 'multi' || seq !== mfReqSeq) return;
        if (!quiet) {
          if (!multiChatOpen) {
            side.innerHTML = '<p class="sub" style="padding:10px">关注列表读取失败（网络或接口限流），稍后再试。</p>';
          }
          renderFollowGrid(true);
        }
      });
  }


  /* ---------------------------------------------------------- 歌单（导入的合集 / 多P）

     数据在后端（`data/playlists.json` + 歌名→语言/风格的映射表），这里只管画与放。

     ⚠️ 播放走的是**临时循环**：把「当前筛选后的歌单」铺成一条时间轴塞进 `state.cycle`
     （每首 = 一段，时长就是歌长），于是连播 / 进度条 / 拖动跳转 / 清晰度全部复用现有引擎 ——
     播完最后一首会自然绕回第一首（循环就是这条时间轴的语义）。
     离开歌单页时用 `rebuildCycle()` 把频道的时间轴换回来。 */

  var PL = {
    lists: [], curId: store.get('xl_pl', '') || '', data: null,
    filter: { lang: {}, style: {}, artist: {} }, picked: {},
    view: store.get('xl_pl_view', 'list') === 'player' ? 'player' : 'list'
  };

  var PL_AXES = [['lang', '语言'], ['style', '风格'], ['artist', '演唱者']];

  /* 条目唯一键。⚠️ **不能拿 bvid 当唯一标识**：合集里每个条目可能自己就是多P视频
     （实测「某合集」16 期歌切、每期 6~21 首，同一 bvid 下十几首不同的歌），
     只按 bvid 定位会让它们互相串 —— 症状是「点第二首却播第一首」「高亮永远在第一行」
     「勾一首连带选上一串」。后端随条目给了 `key`（cid 优先），这里只是兜底。 */
  function plKeyOf(it) {
    if (!it) return '';
    return it.key || ((it.bvid || '') + 'p' + (it.page || 1));
  }

  function plNote(t) {
    var n = document.getElementById('pl-note');
    if (n) n.textContent = t || '';
  }

  function plFacets() {
    return (PL.data && PL.data.facets) || { lang: {}, style: {}, artist: {} };
  }

  function plFiltered() {
    var items = (PL.data && PL.data.items) || [];
    var f = PL.filter;
    var hasL = Object.keys(f.lang).length, hasS = Object.keys(f.style).length,
        hasA = Object.keys(f.artist).length;
    return items.filter(function (it) {
      return (!hasL || !!f.lang[it.lang])
        && (!hasS || !!f.style[it.style])
        && (!hasA || !!f.artist[it.artist]);
    });
  }

  function renderPlaylist() {
    var tbody = document.getElementById('pl-rows');
    if (!tbody) return Promise.resolve();
    return fetch('/api/playlists').then(function (r) { return r.json(); })
      .then(function (d) {
        PL.lists = (d && d.lists) || [];
        if (!PL.lists.length) {
          PL.data = null; PL.curId = '';
          renderPlPage();
          return null;
        }
        var hit = null;
        PL.lists.forEach(function (x) { if (x.id === PL.curId) hit = x; });
        if (!hit) { PL.curId = PL.lists[0].id; store.set('xl_pl', PL.curId); }
        return fetch('/api/playlist?id=' + encodeURIComponent(PL.curId))
          .then(function (r) { return r.json(); })
          .then(function (d2) {
            PL.data = (d2 && d2.items) ? d2 : null;
            renderPlPage();
          });
      })
      .catch(function () { plNote('读歌单失败（网络问题）'); });
  }

  function renderPlPage() {
    var sel = document.getElementById('pl-select');
    if (sel) {
      sel.innerHTML = PL.lists.map(function (x) {
        return '<option value="' + esc(x.id) + '"'
          + (x.id === PL.curId ? ' selected' : '') + '>'
          + esc(x.name) + '（' + x.count + ' 首）</option>';
      }).join('');
      sel.disabled = !PL.lists.length;
    }
    var mv = document.getElementById('pl-move-to');
    if (mv) {
      mv.innerHTML = '<option value="">移动到…</option>'
        + PL.lists.filter(function (x) { return x.id !== PL.curId; })
            .map(function (x) {
              return '<option value="' + esc(x.id) + '">' + esc(x.name) + '</option>';
            }).join('');
    }
    ['pl-rename', 'pl-delete', 'pl-playall', 'pl-new'].forEach(function (id) {
      var b = document.getElementById(id);
      if (b) b.disabled = !PL.data;
    });
    renderPlFilters();
    renderPlRows();
    plSyncView();
  }

  function renderPlFilters() {
    var box = document.getElementById('pl-filters');
    if (!box) return;
    var facets = plFacets();
    box.innerHTML = PL_AXES.map(function (ax) {
      var key = ax[0], f = facets[key] || {};
      var vals = Object.keys(f);
      if (vals.length < 2) return '';      // 只有一个取值时筛选没有意义，不占地方
      if (key === 'lang') {
        var order = ['中文', '日文', '英文', '韩文', '其他'];
        vals.sort(function (a, b) { return order.indexOf(a) - order.indexOf(b); });
      } else {
        vals.sort(function (a, b) { return f[b] - f[a]; });
      }
      var on = PL.filter[key];
      var html = '<button class="chip' + (Object.keys(on).length ? '' : ' active')
        + '" data-plaxis="' + key + '" data-plval="">全部</button>';
      html += vals.map(function (v) {
        return '<button class="chip' + (on[v] ? ' active' : '')
          + '" data-plaxis="' + key + '" data-plval="' + esc(v) + '">'
          + esc(v) + ' ' + f[v] + '</button>';
      }).join('');
      return '<div class="pl-axis" data-plaxiskey="' + key + '">'
        + '<span class="pl-axis-name">' + ax[1] + '</span>' + html + '</div>';
    }).join('');
  }

  function plNowKey() {
    if (!state.playlistCycle || !state.cycle || state.segIndex < 0) return '';
    var seg = state.cycle.segments[state.segIndex];
    return seg ? (seg.key || '') : '';
  }

  /* ---------------------------------------------------------- 歌单·播放器模式

     参考网易云那种布局：封面 + 歌名/歌手 + 歌词 + 控制。
     歌词按**歌名**去 lrclib.net 查（`/api/lyrics` 在服务端代取，绕开 CORS）。
     红心写在歌单条目上（跟歌单一起存后端），不是 localStorage —— 换版本/换浏览器都还在。 */
  var ppState = { shownKey: '', lines: [] };
  /* 循环模式已并入全局 state.loop（v1.9.4）：歌单与录播时间轴**共用一份**。
     各存一份的话，在录播里关掉循环、切到歌单又自己接上，用户看到的就是「设置不生效」。
     旧键 xl_pl_loop 在 state 初始化时一次性迁移，这里不再单独保存。 */

  function plViewIsPlayer() { return PL.view === 'player'; }

  function plSyncView() {
    // ⚠️ 音乐模式盖的是**右侧视频播放器**，不是歌单列表；且只在歌单页生效 ——
    //    切到别的板块要回到视频画面，否则整个播放器都被挡住。
    var on = plViewIsPlayer() && state.view === 'playlist';
    document.body.classList.toggle('music-mode', on);
    var btn = document.getElementById('pl-view');
    if (btn) btn.textContent = plViewIsPlayer() ? '列表模式' : '播放器模式';
    if (on) ppState.shownKey = '';                   // 强制下一次 tick 重渲染
    plLyricsTick();
  }

  function plSetView(v) {
    PL.view = v === 'player' ? 'player' : 'list';
    try { store.set('xl_pl_view', PL.view); } catch (e) { /* 隐私模式 */ }
    plSyncView();
  }

  function plToggleView() { plSetView(plViewIsPlayer() ? 'list' : 'player'); }

  /* 当前正在播的那首；没在放歌单时退回列表第一首（播放器视图总有东西可显示） */
  function plCurrentItem() {
    var items = plFiltered().filter(function (it) { return (it.dur || 0) > 0 && it.cid; });
    if (!items.length) return null;
    var key = plNowKey();
    for (var i = 0; i < items.length; i++) {
      if (plKeyOf(items[i]) === key) return items[i];
    }
    return items[0];
  }

  /* 这首已经播了多少秒 —— 用来高亮歌词。歌单模式下 cycle 就是这张表本身。 */
  function plElapsed() {
    if (!state.playlistCycle || !state.cycle || state.segIndex < 0) return 0;
    var seg = state.cycle.segments[state.segIndex];
    if (!seg) return 0;
    return Math.max(0, cyclePos() - seg.start);
  }

  function plRenderPlayer() {
    var it = plCurrentItem();
    var box = document.getElementById('pl-player');
    if (!box) return;
    var cover = document.getElementById('pp-cover');
    var title = document.getElementById('pp-title');
    var sub = document.getElementById('pp-sub');
    var tags = document.getElementById('pp-tags');
    if (!it) {
      if (title) title.textContent = '还没有可播放的歌';
      if (sub) sub.textContent = '';
      if (tags) tags.innerHTML = '';
      if (cover) cover.textContent = '♪';
      return;
    }
    if (title) title.textContent = it.song || it.title || '（未命名）';
    if (sub) {
      sub.textContent = (it.artist || '未识别')
        + (it.dur ? '  ·  ' + fmtClock(it.dur) : '')
        + (it.views ? '  ·  ' + it.views + ' 播放' : '');
    }
    if (tags) {
      tags.innerHTML = [it.lang, it.style].filter(Boolean).map(function (x) {
        return '<span>' + esc(x) + '</span>';
      }).join('');
    }
    // 封面：歌单条目本身没有图，用主播头像兜底；没有就放个音符
    var face = (findStation(ST) || {}).face;       // ST 是当前选中的主播 id
    var art = face ? '<img src="' + esc(dynImg(face)) + '" alt="">' : '♪';
    if (cover) cover.innerHTML = art;
    var barArt = document.getElementById('pp-bar-art');
    if (barArt) barArt.innerHTML = face ? '<img src="' + esc(dynImg(face)) + '" alt="">' : '';
    var bt = document.getElementById('pp-bar-title');
    if (bt) bt.textContent = it.song || it.title || '（未命名）';
    var bs = document.getElementById('pp-bar-sub');
    if (bs) bs.textContent = it.artist || '未识别';
    plSyncLike(it);
  }

  function plSyncLike(it) {
    var b = document.getElementById('pp-like');
    if (!b) return;
    var on = !!(it && it.liked);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    var h = b.querySelector('.pp-heart');
    var t = b.querySelector('.pp-like-t');
    if (h) h.textContent = on ? '♥' : '♡';
    if (t) t.textContent = on ? '已喜欢' : '喜欢';
  }

  function plToggleLike() {
    var it = plCurrentItem();
    if (!it || !PL.curId) return;
    var on = !it.liked;
    postJSON('/api/playlist/like', { id: PL.curId, key: plKeyOf(it), on: on })
      .then(function (d) {
        if (!d || d.error) { plNote((d && d.error) || '红心保存失败'); return; }
        it.liked = on;                 // 本地同步，省一次拉取
        plSyncLike(it);
      });
  }

  function plLoadLyrics(it) {
    var box = document.getElementById('pp-lyrics');
    if (!box) return;
    box.innerHTML = '<p class="pp-empty">载入歌词…</p>';
    var q = encodeURIComponent(it.song || it.title || '');
    var a = encodeURIComponent(it.artist || '');
    var want = plKeyOf(it);
    fetch('/api/lyrics?q=' + q + '&artist=' + a)
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (ppState.shownKey !== want) return;         // 期间换歌了，丢弃
        var lines = (d && d.lines) || [];
        if (!lines.length) {
          ppState.lines = [];
          box.innerHTML = (d && d.error)
            ? '<p class="pp-empty">歌词查不到<br><small>' + esc(String(d.error).slice(0, 90)) + '</small></p>'
            : '<p class="pp-empty">暂无歌词</p>';
          return;
        }
        ppState.lines = lines;
        box.innerHTML = lines.map(function (ln) {
          return '<p>' + esc(ln.text || '　') + '</p>';
        }).join('');
        box.scrollTop = 0;
        plLyricsTick();
      })
      .catch(function (err) {
        if (ppState.shownKey !== want) return;
        // 先问一下后端支不支持歌词：旧版本没有 /api/lyrics，会返回 HTML 404，
        // 前端看起来就像"歌词坏了"。把这两种情况分开提示，用户才知道该做什么。
        fetch('/api/ping').then(function (r) { return r.json(); }).then(function (p) {
          if (p && p.lyrics) {
            box.innerHTML = '<p class="pp-empty">歌词加载失败<br><small>'
              + esc(String((err && err.message) || err || '').slice(0, 80)) + '</small></p>';
          } else {
            box.innerHTML = '<p class="pp-empty">歌词需要较新的版本<br><small>'
              + '当前运行的后端是旧版（没有歌词接口）。请完全退出本程序后重新打开新版。</small></p>';
          }
        }).catch(function () {
          box.innerHTML = '<p class="pp-empty">歌词加载失败<br><small>'
            + esc(String((err && err.message) || err || '').slice(0, 80)) + '</small></p>';
        });
      });
  }

  /* 300ms 一次：换歌就重渲染 + 拉歌词；否则只把当前行高亮并滚到中间。
     ⚠️ 不做 rAF —— 歌词按秒对齐，300ms 足够，且不会和播放器的渲染抢帧。 */
  function plLyricsTick() {
    if (!plViewIsPlayer()) return;
    var it = plCurrentItem();
    var box = document.getElementById('pp-lyrics');
    plSyncBar();
    var playing = !!(el.player && !el.player.paused);
    // 黑胶只在真播放时转（暂停就停住）—— 这是"唱片机"的直觉反馈
    document.body.classList.toggle('mv-playing', playing);
    var tg = document.getElementById('pp-toggle');
    if (tg) tg.textContent = playing ? '⏸' : '▶';
    if (!it) return;
    var k = plKeyOf(it);
    if (k !== ppState.shownKey) {
      ppState.shownKey = k;
      ppState.lines = [];
      plRenderPlayer();
      plLoadLyrics(it);
      return;
    }
    var lines = ppState.lines || [];
    if (!box || !lines.length) return;
    var t = plElapsed();
    var idx = -1;
    for (var i = 0; i < lines.length; i++) {
      if (lines[i].t != null && lines[i].t <= t) idx = i;
    }
    var kids = box.children;
    for (var j = 0; j < kids.length; j++) {
      kids[j].classList.toggle('on', j === idx);
    }
    if (idx >= 0 && kids[idx]) {
      var e = kids[idx];
      box.scrollTop = e.offsetTop - box.clientHeight / 2 + e.offsetHeight / 2;
    }
  }

  /* 上一首 / 下一首：在当前筛选结果里按顺序走（到头不循环，避免误触后突然跳回） */
  function plStep(delta) {
    var items = plFiltered().filter(function (it) { return (it.dur || 0) > 0 && it.cid; });
    if (!items.length) return;
    var key = plNowKey(), idx = 0;
    for (var i = 0; i < items.length; i++) if (plKeyOf(items[i]) === key) { idx = i; break; }
    var next = idx + delta;
    if (next < 0 || next >= items.length) { plNote(delta < 0 ? '已经是第一首' : '已经是最后一首'); return; }
    plPlay(plKeyOf(items[next]));
  }

  function plTogglePlay() {
    if (!el.player) return;
    if (el.player.paused) el.player.play().catch(function () {});
    else el.player.pause();
  }

  /* ---------------- 底部条：进度 / 音量 / 循环 / 播放列表 / 更多 ---------------- */

  /** 当前这首的总时长与已播秒数（用于进度条与歌词）。 */
  function plProgress() {
    if (!state.cycle || state.segIndex < 0) return { t: 0, dur: 0 };
    var seg = state.cycle.segments[state.segIndex];
    if (!seg) return { t: 0, dur: 0 };
    return { t: Math.max(0, cyclePos() - seg.start), dur: seg.duration || 0 };
  }

  function plSyncBar() {
    var p = plProgress();
    var fill = document.getElementById('mv-seek-fill');
    var dot = document.getElementById('mv-seek-dot');
    var pct = p.dur ? Math.min(100, p.t / p.dur * 100) : 0;
    if (fill) fill.style.width = pct + '%';
    if (dot) dot.style.left = pct + '%';

    var vol = document.getElementById('mv-vol');
    if (vol && el.player && document.activeElement !== vol) vol.value = el.player.muted ? 0 : el.player.volume;
    var mb = document.getElementById('mv-mute');
    if (mb) mb.textContent = (el.player && (el.player.muted || el.player.volume === 0)) ? '🔇' : '♪';

    var lb = document.getElementById('mv-loop');
    if (lb) {
      lb.textContent = state.loop === 'one' ? '🔂'
        : (state.loop === 'random' ? '🔀' : (state.loop === 'list' ? '🔁' : '➡'));
      lb.title = '循环播放：' + LOOP_LABEL[state.loop] + '（点按切换）';
    }
    var ss = document.getElementById('mv-skip-state');
    if (ss && el.btnSkip) ss.textContent = el.btnSkip.textContent.indexOf('开') >= 0 ? '开' : '关';
    var ms = document.getElementById('mv-mutedef-state');
    if (ms && el.btnMutedef) ms.textContent = el.btnMutedef.textContent.indexOf('开') >= 0 ? '开' : '关';
  }

  /* 拖进度 = 改 state.drift（引擎的定位量），不是直接 seek 视频 ——
     回放引擎每帧用 (now-epoch+drift) mod total 算位置，直接改 currentTime 会被立刻打回。 */
  function plSeekTo(ratio) {
    var p = plProgress();
    if (!p.dur) return;
    var want = Math.max(0, Math.min(0.999, ratio)) * p.dur;
    state.drift += want - p.t;
    tick();
    plSyncBar();
  }

  function plSyncQueue() {
    var body = document.getElementById('mv-queue-body');
    var n = document.getElementById('mv-queue-n');
    if (!body) return;
    var items = plFiltered().filter(function (it) { return (it.dur || 0) > 0 && it.cid; });
    if (n) n.textContent = items.length + ' 首';
    var cur = plNowKey();
    body.innerHTML = items.map(function (it, i) {
      var k = plKeyOf(it);
      return '<button class="mv-q-item' + (k === cur ? ' on' : '') + '" data-key="' + esc(k) + '" type="button">'
        + '<i>' + (i + 1) + '</i><b>' + esc(it.song || it.title || '') + '</b>'
        + '<span>' + fmtClock(it.dur || 0) + '</span></button>';
    }).join('');
  }

  function bindMvBar() {
    var seek = document.getElementById('mv-seek');
    if (seek) {
      var dragging = false;
      function at(ev) {
        var r = seek.getBoundingClientRect();
        return (ev.clientX - r.left) / Math.max(1, r.width);
      }
      seek.addEventListener('pointerdown', function (ev) {
        dragging = true;
        try { seek.setPointerCapture(ev.pointerId); } catch (e) { /* 忽略 */ }
        plSeekTo(at(ev));
      });
      seek.addEventListener('pointermove', function (ev) { if (dragging) plSeekTo(at(ev)); });
      seek.addEventListener('pointerup', function () { dragging = false; });
    }

    var loop = document.getElementById('mv-loop');
    if (loop) loop.addEventListener('click', function () {
      /* 与顶栏那个「循环」读写同一份 state.loop；这里多一档 random
         （歌单特有的「下一首随机」），顶栏只走 关→单集→列表 三档。 */
      var seq = ['off', 'one', 'list', 'random'];
      var cur = seq.indexOf(state.loop);
      setLoop(seq[(cur + 1) % seq.length]);
    });

    var vol = document.getElementById('mv-vol');
    if (vol) vol.addEventListener('input', function () {
      if (!el.player) return;
      el.player.volume = Number(vol.value);
      el.player.muted = Number(vol.value) === 0;
    });
    var mute = document.getElementById('mv-mute');
    if (mute) mute.addEventListener('click', function () {
      if (!el.player) return;
      el.player.muted = !el.player.muted;
      if (!el.player.muted && el.player.volume === 0) el.player.volume = 1;
      plSyncBar();
    });

    var qb = document.getElementById('mv-queue-btn');
    if (qb) qb.addEventListener('click', function () {
      var q = document.getElementById('mv-queue');
      if (!q) return;
      q.hidden = !q.hidden;
      if (!q.hidden) plSyncQueue();
    });
    var qc = document.getElementById('mv-queue-close');
    if (qc) qc.addEventListener('click', function () {
      var q = document.getElementById('mv-queue');
      if (q) q.hidden = true;
    });
    var body = document.getElementById('mv-queue-body');
    if (body) body.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('.mv-q-item');
      if (!b) return;
      plPlay(b.getAttribute('data-key'));
      plSyncQueue();
    });

    var more = document.getElementById('mv-more');
    if (more) more.addEventListener('click', function () {
      var m = document.getElementById('mv-more-menu');
      if (m) m.hidden = !m.hidden;
    });
    var menu = document.getElementById('mv-more-menu');
    if (menu) menu.addEventListener('click', function (ev) {
      var b = ev.target.closest && ev.target.closest('button[data-mv]');
      if (!b) return;
      var what = b.getAttribute('data-mv');
      menu.hidden = true;
      // 这些功能原本在下方的 .np 栏位里；栏位已隐藏，但元素还在，直接转调它们
      var target = what === 'live' ? '#view-live [data-action="resync"]'
                 : what === 'skip' ? '#btn-skip'
                 : '#btn-mutedef';
      var node = document.querySelector(target);
      if (node) { node.click(); setTimeout(plSyncBar, 60); }
    });
  }

  function renderPlRows() {
    var tbody = document.getElementById('pl-rows');
    var stat = document.getElementById('pl-stat');
    if (!tbody) return;
    if (!PL.data) {
      tbody.innerHTML = '<tr><td colspan="7" class="cell-title d">'
        + '还没有歌单。粘一个 B 站视频 / 合集链接，点「导入」。</td></tr>';
      if (stat) stat.textContent = '0 首';
      return;
    }
    var items = plFiltered();
    if (stat) {
      // 名字与来源高度重合时只显示一次（合集导入时歌单名就是合集名，例如
      // name=「合集「某合集」」、source=「合集「某合集」」→ 别并排出两遍）
      var nm = PL.data.name || '';
      var srcTxt = PL.data.source || '';
      stat.textContent = items.length + ' / ' + PL.data.items.length + ' 首 · ' + nm
        + (srcTxt && srcTxt.indexOf(nm) < 0 ? ' · ' + srcTxt : '');
    }
    if (!items.length) {
      tbody.innerHTML = '<tr><td colspan="7" class="cell-title d">当前筛选下没有歌。</td></tr>';
      return;
    }
    var cur = plNowKey();
    tbody.innerHTML = items.map(function (it) {
      var k = plKeyOf(it);
      return '<tr' + (k === cur ? ' class="playing"' : '')
        + (PL.picked[k] ? ' data-picked="1"' : '') + ' data-key="' + esc(k) + '">'
        + '<td class="col-act"><input type="checkbox" class="pl-ck" value="' + esc(k) + '"'
        + (PL.picked[k] ? ' checked' : '') + '></td>'
        + '<td class="cell-title"><span class="n">' + esc(it.song || it.title) + '</span></td>'
        + '<td class="pl-artist">' + esc(it.artist || '未识别') + '</td>'
        + '<td class="pl-lang">' + esc(it.lang || '—') + '</td>'
        + '<td class="pl-style">' + esc(it.style || '未分类') + '</td>'
        + '<td class="col-dur">' + fmtClock(it.dur) + '</td>'
        + '<td class="col-act"><button class="pl-play" data-key="'
        + esc(k) + '" type="button" title="播放这首" aria-label="播放">'
        + '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.6v12.8L19.4 12z"/></svg>'
        + '</button></td></tr>';
    }).join('');
    plSyncPick();
  }

  function plSyncPick() {
    var n = Object.keys(PL.picked).filter(function (k) { return PL.picked[k]; }).length;
    var box = document.getElementById('pl-bulk');
    if (box) box.hidden = !n;
    var t = document.getElementById('pl-picked');
    if (t) t.textContent = '已选 ' + n + ' 首';
    Array.prototype.forEach.call(
      document.querySelectorAll('#pl-rows tr[data-key]'), function (tr) {
        tr.classList.toggle('picked', !!PL.picked[tr.getAttribute('data-key')]);
      });
  }

  /* 放进播放引擎：把 items 铺成时间轴，并把「当前位置」瞄到第 idx 首的开头。
     `key` 是条目唯一键（见 plKeyOf）；空串 = 从头放。 */
  /* preItems：已经排好序的条目（随机播放会把洗好的数组传进来）。
     不传就按当前筛选的列表顺序。
     at：从这一首的第几秒开始（切换板块/页签回来时接上上次的进度，不传 = 从头）。 */
  function plPlay(key, preItems, at) {
    var items = (preItems || plFiltered()).filter(function (it) { return (it.dur || 0) > 0 && it.cid; });
    if (!items.length) { plNote('当前筛选下没有可播放的歌'); return; }
    var idx = 0;
    if (key) {
      for (var i = 0; i < items.length; i++) {
        if (plKeyOf(items[i]) === key) { idx = i; break; }
      }
    }
    var segs = [], acc = 0;
    items.forEach(function (it) {
      var page = it.page || 1;
      segs.push({
        key: plKeyOf(it),
        bvid: it.bvid, page: page, cid: String(it.cid), t0: 0, duration: it.dur, label: '',
        // ⚠️ `start` 不能漏：整条引擎（findSeg / drift 定位 / 进度）全靠它。
        //    漏掉的话位置算出来是 NaN，会落到最后一段且永不换段。
        start: acc,
        program: {
          bvid: it.bvid, title: it.song || it.title, category: '歌单',
          date: it.date || '', parts: [{ page: page, cid: String(it.cid) }],
          dm_total: 0, view: it.views || 0, duration: it.dur
        }
      });
      acc += it.dur;
    });
    var seg = segs[idx];
    var startAt = Math.min(Math.max(+at || 0, 0), Math.max(seg.duration - 0.5, 0));
    state.playlistCycle = true;
    state.cycle = { order: items, segments: segs, total: acc };
    /* 位置 = (now-epoch+drift) mod total，所以要让它落在目标段开头。
       ⚠️ 与 playProgram 同理：两个锚点必须清掉，否则 cyclePos() 会优先读它们，
       画面会先停在上一首再跳。 */
    state.drift = seg.start + startAt - (now() - CFG.epoch) % acc;
    state.drift = ((state.drift % acc) + acc) % acc;
    state.mediaBase = null;
    state.wantPos = null;
    state.segIndex = -1;
    state.playingKey = null;
    applyPlayer(true);
    renderPlRows();          // 至少立刻把高亮挪过去（后续由 tick 保持）
    plNote('正在播：' + (seg.program.title || '') + '　·　播完自动下一首，最后一首后回到第一首');
  }

  /* 一首放完就切下一首（最后一首回到第一首）。
     ⚠️ 为什么不能只靠时间轴自己推过去：B 站给的时长是**整数**（比如 307 秒），
     而实际媒体往往短一点（实测 306.7 秒）—— 播放位置永远差那 0.3 秒够不到段边界，
     表现就是「一首放完卡在结尾不动」。所以用媒体自己的 ended 事件来推进。 */
  function plAdvance() {
    if (!state.playlistCycle || state.view === 'broadcast' || state.view === 'multi') return;
    if (!state.cycle || !state.cycle.segments.length) return;
    var segs = state.cycle.segments;
    var i = state.segIndex >= 0 ? state.segIndex : 0;
    var seg;
    if (state.loop === 'one') {
      seg = segs[i];                       // 单曲循环：还是这首
    } else if (!state.autoNext) {
      /* 连播关掉：到这里就停，用户点「下一首」再走（不静默卡住） */
      plNote('自动连播已关闭：点「下一首」继续');
      return;
    } else if (state.loop === 'random') {
      /* 随机：从**除当前这首以外**的里挑，避免连播同一首（只有一首时才回头） */
      var pool = segs.filter(function (x) { return x.key !== (segs[i] || {}).key; });
      seg = pool.length ? pool[Math.floor(Math.random() * pool.length)] : segs[i];
    } else if (i + 1 >= segs.length) {
      if (!loopWraps()) {                  // 最后一首 + 循环关：停在这里
        plNote('已到歌单末尾（循环播放未开启）');
        return;
      }
      seg = segs[0];
    } else {
      seg = segs[i + 1];
    }
    if (seg) plPlay(seg.key);      // ⚠️ 用 key 不用 bvid：同 bvid 多分P 时按 bvid 会回到该期第一首
  }

  function plImport() {
    var inp = document.getElementById('pl-url');
    var url = (inp && inp.value || '').trim();
    if (!url) { plNote('先粘一个 B 站链接'); return; }
    plNote('正在导入…（合集大的话要几秒）');
    postJSON('/api/playlist/import', { url: url }).then(function (d) {
      if (!d || d.error) { plNote((d && d.error) || '导入失败'); return null; }
      PL.curId = d.id;
      store.set('xl_pl', d.id);
      PL.filter = { lang: {}, style: {}, artist: {} };
      PL.picked = {};
      if (inp) inp.value = '';
      plNote(plImportMsg(d, '导入'));
      return renderPlaylist();
    }).catch(function () { plNote('导入失败（网络问题）'); });
  }

  /* 新建一张空歌单。建完自动切过去（此时它是空的，正好往里导入或从别的表移歌）。 */
  function plNew() {
    var name = window.prompt('新歌单的名字', '新歌单');
    if (!name || !name.trim()) return;
    postJSON('/api/playlist/create', { name: name.trim() }).then(function (d) {
      if (!d || d.error) { plNote((d && d.error) || '新建失败'); return; }
      PL.curId = d.id;
      PL.picked = {};
      plNote('已新建「' + d.name + '」：可以在这里导入，或回别的歌单勾选后「移动」过来');
      renderPlaylist();
    });
  }

  /* 把已勾选的歌移到另一张歌单。目标里已有的会被后端跳过（不重复加）。 */
  function plMoveTo() {
    var keys = Object.keys(PL.picked).filter(function (k) { return PL.picked[k]; });
    var sel = document.getElementById('pl-move-to');
    var to = sel && sel.value;
    if (!keys.length) { plNote('先勾选要移动的歌'); return; }
    if (!to) { plNote('先选一个目标歌单'); return; }
    if (to === PL.curId) { plNote('目标就是当前歌单，换一个'); return; }
    postJSON('/api/playlist/move', { from: PL.curId, to: to, keys: keys }).then(function (d) {
      if (!d || d.error) { plNote((d && d.error) || '移动失败'); return; }
      PL.picked = {};
      plNote('已移动 ' + d.moved + ' 首'
        + (d.skipped ? '（目标里已有 ' + d.skipped + ' 首，跳过）' : ''));
      renderPlaylist();
    });
  }

  function plRename() {
    if (!PL.data) return;
    var name = window.prompt('歌单名字', PL.data.name);
    if (!name || name === PL.data.name) return;
    postJSON('/api/playlist/rename', { id: PL.curId, name: name }).then(function (d) {
      if (!d || d.error) { plNote((d && d.error) || '改名失败'); return; }
      renderPlaylist();
    });
  }

  function plDelete() {
    if (!PL.data) return;
    if (!window.confirm('删除歌单「' + PL.data.name + '」？\n\n只删这份导入记录，不影响 B 站上的合集。')) return;
    postJSON('/api/playlist/delete', { id: PL.curId }).then(function () {
      PL.data = null;
      renderPlaylist();
    });
  }

  function plApplyTags() {
    var lang = document.getElementById('pl-bulk-lang').value;
    var style = document.getElementById('pl-bulk-style').value;
    var keys = Object.keys(PL.picked).filter(function (k) { return PL.picked[k]; });
    if (!keys.length) { plNote('先勾选要改的歌'); return; }
    if (!lang && !style) { plNote('选一个要改的语言或风格'); return; }
    postJSON('/api/playlist/tag', { id: PL.curId, keys: keys, lang: lang, style: style })
      .then(function (d) {
        if (!d || d.error) { plNote((d && d.error) || '改分类失败'); return; }
        PL.picked = {};
        document.getElementById('pl-bulk-lang').value = '';
        document.getElementById('pl-bulk-style').value = '';
        plNote('已改 ' + d.n + ' 首的分类' + (d.songs ? '（' + d.songs + ' 个歌名已记入本地表，跨歌单生效）' : ''));
        renderPlaylist();
      });
  }

  /* 导入/更新的结果文案：字数不多，但「新增几首」和「共几首」必须分开说 ——
     合并之后总数不变时，用户会以为没生效。 */
  function plImportMsg(d, verb) {
    var head = (d.added || 0) > 0
      ? verb + '完成：新增 ' + d.added + ' 首，共 ' + d.count + ' 首'
      : verb + '完成：没有新增，共 ' + d.count + ' 首（已是最新）';
    return head + '（' + d.source + '）'
      + (d.truncated ? '，超过上限已截断' : '')
      + (d.updated ? '，更新了同名歌单' : '');
  }

  /* 「更新」当前歌单：拿它导入时记下的来源链接重新抓一次。
     ⚠️ 后端是**按 key 合并**，不是整条替换 —— 红心与手动改过的分类不会丢（见 _pl_merge）。 */
  function plRefresh() {
    var cur = PL.data || {};
    var url = String(cur.url || '').trim();
    if (!url) {
      plNote('这张歌单没有记录来源链接（可能是早期导入的），请用「导入」重新粘一次地址');
      return;
    }
    plNote('正在更新…（收藏夹/合集大的话要十几秒）');
    var btn = document.getElementById('pl-refresh');
    if (btn) btn.disabled = true;
    postJSON('/api/playlist/import', { url: url }).then(function (d) {
      if (btn) btn.disabled = false;
      if (!d || d.error) { plNote((d && d.error) || '更新失败'); return null; }
      plNote(plImportMsg(d, '更新'));
      return renderPlaylist();
    }).catch(function () {
      if (btn) btn.disabled = false;
      plNote('更新失败（网络问题）');
    });
  }

  function bindPlaylist() {
    if (!PL.endedBound) {
      PL.endedBound = true;
      el.player.addEventListener('ended', plAdvance);
    }
    var imp = document.getElementById('pl-import');
    if (imp) imp.addEventListener('click', plImport);
    var urlIn = document.getElementById('pl-url');
    if (urlIn) urlIn.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); plImport(); }
    });
    var sel = document.getElementById('pl-select');
    if (sel) sel.addEventListener('change', function () {
      PL.curId = sel.value;
      store.set('xl_pl', PL.curId);
      PL.filter = { lang: {}, style: {}, artist: {} };
      PL.picked = {};
      renderPlaylist();
    });
    var rn = document.getElementById('pl-rename');
    if (rn) rn.addEventListener('click', plRename);
    var pnew = document.getElementById('pl-new');
    if (pnew) pnew.addEventListener('click', plNew);
    var pmv = document.getElementById('pl-move');
    if (pmv) pmv.addEventListener('click', plMoveTo);
    var prf = document.getElementById('pl-refresh');
    if (prf) prf.addEventListener('click', plRefresh);
    var pv = document.getElementById('pl-view');
    if (pv) pv.addEventListener('click', plToggleView);
    var plk = document.getElementById('pp-like');
    if (plk) plk.addEventListener('click', plToggleLike);
    var pprev = document.getElementById('pp-prev');
    if (pprev) pprev.addEventListener('click', function () { plStep(-1); });
    var pnext = document.getElementById('pp-next');
    if (pnext) pnext.addEventListener('click', function () { plStep(1); });
    var ptg = document.getElementById('pp-toggle');
    if (ptg) ptg.addEventListener('click', plTogglePlay);
    var mvb = document.getElementById('mv-back');
    if (mvb) mvb.addEventListener('click', function () { plSetView('list'); });
    bindMvBar();
    if (!ppState.timer) ppState.timer = setInterval(plLyricsTick, 300);
    var dl = document.getElementById('pl-delete');
    if (dl) dl.addEventListener('click', plDelete);
    var pa = document.getElementById('pl-playall');
    if (pa) pa.addEventListener('click', function () { plPlay(''); });
    var ps = document.getElementById('pl-shuffle');
    if (ps) ps.addEventListener('click', function () { plShuffle(); });
    var ap = document.getElementById('pl-bulk-apply');
    if (ap) ap.addEventListener('click', plApplyTags);
    var ca = document.getElementById('pl-check-all');
    if (ca) ca.addEventListener('change', function () {
      plFiltered().forEach(function (it) {
        if (ca.checked) PL.picked[plKeyOf(it)] = true;
        else delete PL.picked[plKeyOf(it)];
      });
      renderPlRows();
    });
    var fl = document.getElementById('pl-filters');
    if (fl) fl.addEventListener('click', function (e) {
      var b = e.target.closest('.chip[data-plaxis]');
      if (!b) return;
      var key = b.getAttribute('data-plaxis');
      var val = b.getAttribute('data-plval');
      if (!val) PL.filter[key] = {};
      else if (PL.filter[key][val]) delete PL.filter[key][val];
      else PL.filter[key][val] = 1;
      renderPlFilters();
      renderPlRows();
    });
    var rows = document.getElementById('pl-rows');
    if (rows) {
      rows.addEventListener('change', function (e) {
        var ck = e.target.closest('.pl-ck');
        if (!ck) return;
        if (ck.checked) PL.picked[ck.value] = true;
        else delete PL.picked[ck.value];
        plSyncPick();
      });
      rows.addEventListener('click', function (e) {
        var b = e.target.closest('.pl-play');
        if (b) { plPlay(b.getAttribute('data-key')); return; }
        // 点整行**不再**切歌（用户 2026-10-18 要求）：只有点右侧的播放图标才播。
        // 之前整行都能点，想勾选/看信息时很容易误触把正在放的歌换掉。
      });
    }
  }

  /* 随机播放：把当前筛选结果洗一次牌，再从洗好的第一首开始。
     洗牌只发生在这一刻 —— 之后 plAdvance() 按这个顺序走，所以「一轮之内不重复」
     是自然成立的；再点一次会重新洗。
     ⚠️ 用 Fisher-Yates，别用 sort(function(){ return Math.random() - .5 })：
     后者分布不均（各位置被选中的概率不相等）。 */
  function plShuffle() {
    var items = plFiltered().filter(function (it) { return (it.dur || 0) > 0 && it.cid; });
    if (!items.length) { plNote('当前筛选下没有可播放的歌'); return; }
    if (items.length === 1) { plPlay(plKeyOf(items[0])); return; }
    for (var i = items.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = items[i]; items[i] = items[j]; items[j] = t;
    }
    plPlay(plKeyOf(items[0]), items);
  }

  /* 进歌单页自动开播（用户要的）。已经在放歌单时不重开 ——
     否则每次从别的页切回来都会把当前这首重新拉一遍。 */
  function plAutoStart() {
    renderPlaylist().then(function () {
      if (state.playlistCycle) return;      // 已经在放歌单：不重开当前这首
      if (!PL.data || !plFiltered().length) return;
      /* 上次听到哪一首哪一秒（按板块落盘）：切板块 / 切走再回来都接着放。
         `pl` 必须与当前歌单一致 —— 换了歌单，上一首的 key 可能根本不存在。 */
      var m = store.get(KEY_PLPOS + (progressSid || ST), null);
      if (m && m.pl && m.pl === PL.curId && m.key) { plPlay(m.key, null, m.at); return; }
      plPlay('');
    });
  }

  /* ---------------------------------------------------------- 主播动态（B 站空间动态） */

  /* 与微博页同构：跟着当前板块走，切板块就换人。区别是**不用登录** ——
     buvid3 由后端自己领，SESSDATA 用现成的 tools/sessdata.txt。
     所以这里没有微博页那套「开浏览器窗口登录」的 UI，失败时给一句能照做的提示就够。 */
  var dynState = { data: null, loading: false, bound: false };

  var DYN_KIND = {
    DYNAMIC_TYPE_DRAW: '图文',
    DYNAMIC_TYPE_WORD: '文字',
    DYNAMIC_TYPE_FORWARD: '转发',
    DYNAMIC_TYPE_AV: '投稿',
    DYNAMIC_TYPE_LIVE_RCMD: '直播'
  };

  function dynSetTxt(id, txt) {
    var e = document.getElementById(id);
    if (e) e.textContent = txt;
  }

  function dynTip(html) {
    var n = document.getElementById('dyn-note');
    if (!n) return;
    if (!html) { n.hidden = true; return; }
    n.innerHTML = html;
    n.hidden = false;
  }

  /* 图片走本机代理。B 站给的是 http://，而 /api/img 只收 https —— 这里升一下协议。
     域名（i*.hdslb.com）本来就在服务端白名单里，不用改后端。 */
  function dynImg(u) {
    return '/api/img?u=' + b64url(String(u).replace(/^http:/, 'https:'));
  }

  /* 头像 <img>：一律走本机代理，并自带「失败换首字母色块」的兜底。
     ⚠️ 别直连 B 站图床（2026-10-15 用户反馈首屏卡片破图）：
     ① serve.py 里 `/api/img` 的存在理由就是「浏览器直连 i*.hdslb.com 在部分网络下会失败，
        而本机服务能取到」—— 卡片/监控室原先直连，等于绕开了这道保险；
     ② 直连失败时浏览器只会画一个破图图标，观感很糟 —— 这里退回首字母色块（与「没有头像」
        时的占位同款）。加载失败的兜底统一由 bindFaceFallback() 在插入 DOM 后绑定。 */
  function faceHtml(url, cls, name) {
    var ch = String(name || '?').charAt(0);
    // ⚠️ 占位块必须**同时**带主类与 -ph 类：主类给尺寸与圆形，-ph 给居中与字号。
    //    只给 -ph 的话兜底后会变成一个没有尺寸的裸字（v1.0.30 实测踩到）。
    var ph = cls + ' ' + cls + '-ph';
    if (!url) return '<span class="' + ph + '">' + esc(ch) + '</span>';
    return '<img class="' + cls + '" src="' + dynImg(url) + '" alt="" loading="lazy"'
      + ' decoding="async" referrerpolicy="no-referrer"'
      + ' data-ph="' + esc(ch) + '" data-phcls="' + esc(ph) + '">';
  }

  /* 给 root 里所有由 faceHtml 生成的 <img> 绑失败兜底（换成首字母占位，不留破图图标）。

     ⚠️ 两类失效都会让头像「偶尔凭空消失」（用户 2026-11-28 反馈），这里一并处理：
     ① **事件竞态**：图片可能在 bindFaceFallback 之前就已经失败（从缓存直接失败、
        /api/img 返回 502），error 事件早结束了，再挂监听永远等不到 → 先查
        `complete && naturalWidth === 0`，已经失败的也走同一条重试链路。
     ② **一次失败就定死**：上游图床偶发抽风（CDN 抖动 / 本机代理掉了）不该直接
        降级成字母块。先带 `_r=` 重新请求两次（1.2s / 3s），仍失败才换占位。
     重试用的 `_r` 只是给浏览器换一个缓存键：/api/img 只认 `u` 参数。 */
  function bindFaceFallback(root) {
    if (!root) return;
    function fallback(im) {
      var sp = document.createElement('span');
      sp.className = im.getAttribute('data-phcls');
      sp.textContent = im.getAttribute('data-ph') || '?';
      if (im.parentNode) im.parentNode.replaceChild(sp, im);
    }
    function watch(im) {
      if (!im || im.getAttribute('data-phwatch')) return;   // 同一张图只挂一次
      im.setAttribute('data-phwatch', '1');
      var left = 2;
      function onErr() {
        if (!im.parentNode) return;
        if (left <= 0) { fallback(im); return; }
        var wait = left === 2 ? 1200 : 3000;
        setTimeout(function () {
          if (!im.parentNode) return;
          var u = im.getAttribute('src') || '';
          if (!u) { fallback(im); return; }
          left -= 1;
          im.setAttribute('src', u + (u.indexOf('?') >= 0 ? '&' : '?') + '_r=' + left);
        }, wait);
      }
      im.addEventListener('error', onErr);
      // 挂监听时已经失败过（没有 error 可等了）：直接进入重试，别停在破图/空圈上
      if (im.complete && im.naturalWidth === 0) onErr();
    }
    Array.prototype.forEach.call(root.querySelectorAll('img[data-phcls]'), watch);
  }

  function renderDynamic() {
    var list = document.getElementById('dyn-list');
    if (!list) return;
    var st = findStation(ST) || {};
    var name = st.short || st.name || '';
    dynSetTxt('dyn-title', (name || '') + (name ? '的' : '') + '动态');
    if (!st.mid) {
      dynSetTxt('dyn-sub', '这位板块还没有 B 站 UID。');
      dynTip('在 <code>data/stations.json</code> 里给它加一个 '
        + '<code>"mid": "空间号"</code> 就会出现在这里。');
      list.innerHTML = '';
      return;
    }
    // 正常状态不再显示「来自 B 站空间的…」这类复述标题的说明（用户 2026-10-17 要求）；
    // 置空是为了清掉上一位主播在「没有 UID」时留下的提示。
    dynSetTxt('dyn-sub', '');
    loadDynamic();
  }

  function loadDynamic(force) {
    var list = document.getElementById('dyn-list');
    if (!list || dynState.loading) return;
    dynState.loading = true;
    if (!dynState.data) {
      list.innerHTML = '<div class="wb-skel"></div><div class="wb-skel"></div>';
    }
    fetch('/api/dynamic' + (force ? '?refresh=1' : ''))
      .then(function (r) { return r.json(); })
      .then(function (d) { dynState.data = d; dynState.loading = false; paintDynamic(d); })
      .catch(function (e) {
        dynState.loading = false;
        list.innerHTML = '';
        dynTip('取动态失败：<b>' + esc(e && e.message ? e.message : String(e)) + '</b>');
      });
  }

  function paintDynamic(d) {
    var list = document.getElementById('dyn-list');
    var foot = document.getElementById('dyn-foot');
    var items = d.items || [];
    if (!items.length) {
      list.innerHTML = '';
      if (d.error) {
        /* 后端把「被风控」与「B 站返回非 0」都写进 error —— 这里补上用户能照做的那一步，
           否则界面只剩一句「code=-352」，看不懂也没法行动。 */
        dynTip('没取到动态：<b>' + esc(d.error) + '</b>'
          + (d.logged ? '' : '<br>B 站要带登录态才给动态：把浏览器里的 <code>SESSDATA</code> '
              + '写进 <code>tools/sessdata.txt</code> 就行。'));
      } else {
        dynTip('这位还没有公开动态。');
      }
      foot.hidden = true;
      return;
    }
    dynTip('');
    list.innerHTML = items.map(dynItem).join('');
    foot.hidden = false;
    foot.textContent = '共 ' + items.length + ' 条 · 点卡片可在 B 站查看原动态';
  }

  function dynItem(x) {
    var pics = x.pics || [];
    var picsHtml = pics.length
      ? '<div class="wb-pics' + (pics.length === 1 ? ' one' : '') + '">'
        + pics.slice(0, 9).map(function (p) {
            return '<img src="' + esc(dynImg(p.u)) + '" alt="" loading="lazy" '
              + 'referrerpolicy="no-referrer">';
          }).join('') + '</div>'
      : '';
    var orig = x.orig
      ? '<div class="wb-retweet"><b>' + esc(x.orig.name || '原动态') + '</b>'
        + (x.orig.text ? esc(x.orig.text) : '') + '</div>'
      : '';
    var kind = DYN_KIND[x.type] || '';
    var body = (x.text ? '<div class="wb-text">' + esc(x.text) + '</div>' : '')
      + picsHtml + orig;
    if (!body) {
      // 有一条图文动态的图被 B 站隐去了（接口回空数组）—— 不补一句，卡片就是空的
      body = '<div class="wb-text dyn-empty">这条动态没有可显示的内容，'
        + '点「去 B 站看」打开原动态。</div>';
    }
    return '<div class="wb-item" data-url="' + esc(x.url) + '">'
      + '<div class="wb-item-h"><span class="wb-time">' + esc(x.time) + '</span>'
      + (kind ? '<span>' + esc(kind) + '</span>' : '') + '</div>'
      + body
      + '<div class="wb-acts">'
      + '<span>转发 ' + fmtNum(x.forward) + '</span>'
      + '<span>评论 ' + fmtNum(x.comment) + '</span>'
      + '<span>赞 ' + fmtNum(x.like) + '</span>'
      + (x.url ? '<a class="wb-open" target="_blank" rel="noopener" href="' + esc(x.url)
                 + '">去 B 站看 →</a>' : '')
      + '</div></div>';
  }

  function bindDynamic() {
    if (dynState.bound) return;
    dynState.bound = true;
    var list = document.getElementById('dyn-list');
    if (!list) return;
    // 点卡片跳原动态；点卡片里的链接让它自己走（否则会连开两个标签页）
    list.addEventListener('click', function (ev) {
      if (ev.target.closest('a')) return;
      var box = ev.target.closest('.wb-item');
      if (box && box.getAttribute('data-url')) {
        window.open(box.getAttribute('data-url'), '_blank', 'noopener');
      }
    });
  }

  /* ---------------------------------------------------------- 微博 */

  /* 微博正文必须登录才给（游客只能看资料卡），所以这一页有两种「连接」方式：
     顶上的按钮开一个专用浏览器窗口、由本服务把 cookie 读回来（用户在里面顺手登录）；
     下面折叠区还能手动粘贴 cookie。两者都存本机文件，不出这台机器。 */
  var wbState = { data: null, loading: false, polling: false, bound: false };

  function wbSetTxt(id, txt) {
    var e = document.getElementById(id);
    if (e) e.textContent = txt;
  }

  function weiboTip(html) {
    var n = document.getElementById('wb-note');
    if (!n) return;
    if (!html) { n.hidden = true; return; }
    n.innerHTML = html;
    n.hidden = false;
  }

  function wbImgUrl(u) {
    return '/api/img?u=' + b64url(u);
  }

  function renderWeibo() {
    var list = document.getElementById('wb-list');
    if (!list) return;
    var st = findStation(ST) || {};
    var name = st.short || st.name || '';
    wbSetTxt('wb-title', (name || '') + (name ? '的' : '') + '微博');
    if (!st.weibo) {
      wbSetTxt('wb-sub', '这位板块还没有绑定微博。');
      weiboTip('');                     // 清掉上一位的旧提示
      document.getElementById('wb-profile').hidden = true;
      /* 直接在页内给绑定入口 —— 用户不该为了填个 UID 再跳去设置页。
         走的是同一个接口（POST /api/stations/weibo），绑定逻辑只有一份。 */
      list.innerHTML =
        '<div class="wb-bindbox">'
        + '<p>填微博 UID 或主页链接，绑定后这里就会显示这位的微博：</p>'
        + '<div class="actions" style="margin:0">'
        + '<input id="wb-inline-input" type="text" style="min-width:260px" '
        + 'placeholder="8295994616 或 https://weibo.com/u/8295994616">'
        + '<button class="btn small primary" id="wb-inline-bind" type="button">一键绑定</button>'
        + '<span class="sub" id="wb-inline-state" style="margin:0 0 0 8px"></span>'
        + '</div>'
        + '<p class="sub" style="margin-top:10px">'
        + '昵称解析不了（微博搜索接口对未登录返回反爬 432）；正文要登录一次，'
        + '<b>cookie 存在本机，不用每次输入</b>。</p>'
        + '</div>';
      bindWeiboInline(st);
      return;
    }
    // 同上：正常状态不显示冗余说明，只清空（异常提示那条保留在上面）
    wbSetTxt('wb-sub', '');
    loadWeibo();
  }

  /* 微博页内的绑定：只做「填 UID/链接 → 调接口 → 重新渲染」，逻辑不复制。 */
  function bindWeiboInline(st) {
    var inp = document.getElementById('wb-inline-input');
    var btn = document.getElementById('wb-inline-bind');
    var out = document.getElementById('wb-inline-state');
    if (!inp || !btn || !out) return;
    function go() {
      var v = (inp.value || '').trim();
      if (!v) { out.textContent = '先填 UID 或主页链接'; inp.focus(); return; }
      out.textContent = '绑定中…';
      btn.disabled = true;
      postJSON('/api/stations/weibo', { id: st.id, weibo: v }).then(function (d) {
        btn.disabled = false;
        if (!d || d.error) { out.textContent = (d && d.error) || '绑定失败'; return; }
        out.textContent = '已绑定 UID ' + d.weibo
          + (d.posts ? '，取到 ' + d.posts + ' 条微博' : (d.profile ? '，但正文要登录' : '，但没取到资料'));
        st.weibo = d.weibo;                       // 本地同步，省一次全量拉取
        setTimeout(renderWeibo, 700);
      }).catch(function () {
        btn.disabled = false;
        out.textContent = '请求失败，请重试';
      });
    }
    btn.addEventListener('click', go);
    inp.addEventListener('keydown', function (ev) { if (ev.key === 'Enter') go(); });
    setTimeout(function () { inp.focus(); }, 60);
  }

  function loadWeibo(force) {
    var list = document.getElementById('wb-list');
    if (!list || wbState.loading) return;
    wbState.loading = true;
    if (!wbState.data) {
      list.innerHTML = '<div class="wb-skel"></div><div class="wb-skel"></div>';
    }
    fetch('/api/weibo' + (force ? '?refresh=1' : ''))
      .then(function (r) { return r.json(); })
      .then(function (d) { wbState.data = d; wbState.loading = false; paintWeibo(d); })
      .catch(function (e) {
        wbState.loading = false;
        list.innerHTML = '';
        weiboTip('取微博失败：<b>' + esc(e && e.message ? e.message : String(e)) + '</b>');
      });
  }

  function paintWeibo(d) {
    var pf = d.profile || null;
    var box = document.getElementById('wb-profile');
    var list = document.getElementById('wb-list');
    var foot = document.getElementById('wb-foot');

    if (pf) {
      box.hidden = false;
      box.innerHTML =
        (pf.avatar ? '<img class="wb-avatar" src="' + esc(wbImgUrl(pf.avatar))
                      + '" alt="" loading="lazy" referrerpolicy="no-referrer">' : '')
        + '<div class="wb-pf-main">'
        + '<div class="wb-pf-row"><span class="wb-pf-name">' + esc(pf.name) + '</span>'
        + (pf.verified ? '<span class="wb-verified">' + esc(pf.verified) + '</span>' : '')
        + '</div>'
        + (pf.desc ? '<div class="wb-pf-desc">' + esc(pf.desc) + '</div>' : '')
        + '<div class="wb-pf-stats">粉丝 <b>' + fmtNum(pf.followers) + '</b> · 关注 <b>'
        + fmtNum(pf.follows) + '</b> · 微博 <b>' + fmtNum(pf.posts) + '</b></div>'
        + '<a class="wb-pf-link" href="' + esc(pf.home) + '" target="_blank" rel="noopener">'
        + '在微博打开主页 →</a>'
        + '</div>';
    } else {
      box.hidden = true;
    }

    var posts = d.posts || [];
    if (posts.length) {
      list.innerHTML = posts.map(wbItem).join('');
      weiboTip('');
    } else {
      list.innerHTML = '';
      if (d.need_login) {
        weiboTip(wbLoginNote(d.logged));
      } else if (d.error) {
        weiboTip('没取到内容：<b>' + esc(d.error) + '</b>');
      } else {
        weiboTip('这位最近没有公开微博。');
      }
    }
    if (foot) {
      foot.hidden = !posts.length;
      foot.textContent = '共 ' + posts.length + ' 条 · 点卡片可在微博查看原帖';
    }
  }

  function wbLoginNote(logged) {
    return '<span>微博现在<b>要求登录</b>才展示正文（游客只能看到上面的资料卡）。</span>'
      + '<button class="btn small primary" id="wb-connect" type="button">'
      + (logged ? '去登录微博' : '登录微博') + '</button>'
      + '<span id="wb-connect-state">'
      + (logged
          ? '当前是<b>访客态</b>：再登录一次，正文就会自动解锁。'
          : '会弹出一个<b>电脑版</b>微博窗口，扫码或账号登录都行；'
            + '登录完成后这边会自动解锁，不用回来点别的。')
      + '</span>';
  }

  function wbItem(p) {
    var pics = (p.pics || []).slice(0, 9);
    var html = '<div class="wb-item">'
      + '<div class="wb-item-h"><span class="wb-time">' + esc(p.at) + '</span>'
      + (p.from ? '<span>来自 ' + esc(p.from) + '</span>' : '')
      + (p.long ? '<span>长文</span>' : '')
      + '</div>'
      + '<div class="wb-text">' + esc(p.text) + '</div>';
    if (pics.length) {
      html += '<div class="wb-pics' + (pics.length === 1 ? ' one' : '') + '">'
        + pics.map(function (u) {
            return '<img loading="lazy" alt="" referrerpolicy="no-referrer" src="'
              + esc(wbImgUrl(u)) + '">';
          }).join('') + '</div>';
    }
    if (p.retweet) {
      html += '<div class="wb-retweet">@' + esc(p.retweet.name || '') + '：'
        + esc(p.retweet.text)
        + ((p.retweet.pics || []).length
           ? '<div class="wb-pics one">' + p.retweet.pics.map(function (u) {
               return '<img loading="lazy" alt="" referrerpolicy="no-referrer" src="'
                 + esc(wbImgUrl(u)) + '">';
             }).join('') + '</div>'
           : '')
        + '</div>';
    }
    html += '<div class="wb-acts">'
      + '<span>转发 ' + fmtNum(p.reposts) + '</span>'
      + '<span>评论 ' + fmtNum(p.comments) + '</span>'
      + '<span>赞 ' + fmtNum(p.likes) + '</span>'
      + (p.bid ? '<a class="wb-open" target="_blank" rel="noopener" href="https://weibo.com/'
                 + esc((wbState.data && wbState.data.uid) || '') + '/' + esc(p.bid)
                 + '">去微博看 →</a>' : '')
      + '</div></div>';
    return html;
  }

  /* 连接：开一个专用浏览器窗口，用户在里头（可顺手登录），
     本服务通过调试协议把 cookie 读回来。 */
  function wbConnect() {
    var btn = document.getElementById('wb-connect');
    var tip = document.getElementById('wb-connect-state');
    if (btn) { btn.disabled = true; btn.textContent = '正在打开…'; }
    postJSON('/api/weibo/login', {})
      .then(function (d) {
        if (d.error) {
          if (btn) { btn.disabled = false; btn.textContent = '登录微博'; }
          if (tip) tip.textContent = d.error;
          return;
        }
        if (tip) tip.innerHTML = '已打开<b>电脑版</b>微博窗口，请在里面登录'
          + '（扫码 / 账号都行；不登录也能看资料卡）…';
        wbPollStart();
      })
      .catch(function () {
        if (btn) { btn.disabled = false; btn.textContent = '登录微博'; }
        if (tip) tip.textContent = '打开失败，请重试';
      });
  }

  function wbPollStart() {
    if (wbState.polling) return;
    wbState.polling = true;
    var n = 0;
    (function tick() {
      if (!wbState.polling) return;
      if (state.view !== 'weibo' || ++n > 180) { wbState.polling = false; return; }
      fetch('/api/weibo/login/poll')
        .then(function (r) { return r.json(); })
        .then(function (d) {
          var tip = document.getElementById('wb-connect-state');
          if (d.state === 'visitor') {
            if (tip) {
              tip.innerHTML = '已连上（<b>访客</b>）：资料卡可看。'
                + '在那个窗口里登录微博，就能看到正文 —— 登录后会<b>自动完成</b>。';
            }
            loadWeibo(true);          // 访客态也要把资料卡刷出来
          } else if (d.state === 'done') {
            wbState.polling = false;
            if (tip) tip.innerHTML = '已登录' + (d.nick ? '：<b>' + esc(d.nick) + '</b>' : '')
              + '，正文已解锁。';
            loadWeibo(true);
            return;
          } else if (d.state === 'timeout') {
            wbState.polling = false;
            if (tip) tip.textContent = d.error || '等待超时，可以再点一次。';
            return;
          }
          setTimeout(tick, 2000);
        })
        .catch(function () { setTimeout(tick, 3000); });
    })();
  }

  function bindWeibo() {
    if (wbState.bound) return;
    wbState.bound = true;
    var save = document.getElementById('wb-cookie-save');
    var clear = document.getElementById('wb-cookie-clear');
    var state1 = document.getElementById('wb-cookie-state');
    // 「连接微博」按钮是渲染出来的，用事件委托接
    var note = document.getElementById('wb-note');
    if (note) {
      note.addEventListener('click', function (e) {
        var b = e.target && e.target.closest ? e.target.closest('#wb-connect') : null;
        if (b) wbConnect();
      });
    }
    if (save) {
      save.addEventListener('click', function () {
        var v = document.getElementById('wb-cookie').value.trim();
        state1.textContent = '正在验证…';
        postJSON('/api/weibo/cookie', { cookie: v }).then(function (d) {
          state1.textContent = d.error || ('已保存：能取到 ' + (d.posts || 0) + ' 条微博 ✓');
          loadWeibo(true);
        }).catch(function () { state1.textContent = '保存失败'; });
      });
    }
    if (clear) {
      clear.addEventListener('click', function () {
        postJSON('/api/weibo/logout', {}).then(function () {
          state1.textContent = '已清除';
          document.getElementById('wb-cookie').value = '';
          wbState.data = null;
          loadWeibo(true);
        });
      });
    }
  }

  /* ---------------------------------------------------------- 录制回放（v1.9.43）
     本地 FLV 用 mpegts.js 播，同名 XML 弹幕由 /api/recorder/danmu 解析成 JSON，
     按 p 字段第一项（相对秒数）对齐。弹幕只在当前时间附近显示，seek 时重置。 */
  var rp = {player: null, list: [], cursor: 0, active: [], timer: 0, name: '', lane: 0};
  function rpClose() {
    if (rp.timer) { clearInterval(rp.timer); rp.timer = 0; }
    if (rp.player) { try { rp.player.destroy(); } catch (e) {} rp.player = null; }
    var v = document.getElementById('rp-video');
    if (v) { try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) {} }
    var box = document.getElementById('rp-danmu');
    if (box) box.innerHTML = '';
    var m = document.getElementById('rp-mask');
    if (m) m.hidden = true;
  }
  function rpOpen(name) {
    var m = document.getElementById('rp-mask');
    var v = document.getElementById('rp-video');
    var st = document.getElementById('rp-state');
    var nm = document.getElementById('rp-name');
    if (!m || !v || !st) return;
    rpClose();
    rp.name = name;
    if (nm) nm.textContent = name;
    m.hidden = false;
    st.textContent = '正在读取弹幕…';
    fetch('/api/recorder/danmu?file=' + encodeURIComponent(name))
      .then(function (r) { return r.json().then(function (d) { return {ok: r.ok, d: d}; }); })
      .then(function (x) {
        if (!x.ok || !x.d || x.d.error) {
          st.textContent = '弹幕读取失败：' + ((x.d && x.d.error) || '未知错误');
        } else {
          rp.list = x.d.danmu || [];
          rp.cursor = 0;
          st.textContent = '弹幕 ' + rp.list.length + ' 条；本地录像回放中';
        }
        if (typeof mpegts === 'undefined') { st.textContent = '播放库缺失（assets/mpegts.js）'; return; }
        try {
          rp.player = mpegts.createPlayer({
            type: 'flv', isLive: false,
            url: '/api/recorder/media?file=' + encodeURIComponent(name)
          }, {enableWorker: false});
          rp.player.attachMediaElement(v);
          rp.player.load();
          rp.player.play().catch(function () {});
        } catch (e) { st.textContent = '播放失败：' + e.message; return; }
        if (rp.timer) clearInterval(rp.timer);
        rp.timer = setInterval(rpTick, 200);
      }).catch(function (e) { st.textContent = '读取失败：' + e.message; });
  }
  function rpTick() {
    var v = document.getElementById('rp-video');
    var box = document.getElementById('rp-danmu');
    if (!v || !box || !rp.list.length) return;
    var t = v.currentTime || 0;
    if (t + 0.5 < (rp.lastT || 0)) { rp.cursor = 0; box.innerHTML = ''; rp.active = []; }
    rp.lastT = t;
    while (rp.cursor < rp.list.length && rp.list[rp.cursor].t <= t) {
      var d = rp.list[rp.cursor++];
      if (d.t < t - 5) continue;           // seek 跳过的旧弹幕不补放
      var node = document.createElement('span');
      node.className = 'rp-dm';
      node.textContent = d.text;
      node.style.color = '#' + ('000000' + (d.color >>> 0).toString(16)).slice(-6);
      /* 字号按画面宽度缩放：弹幕文件里的 size 是 1920 宽下的像素值，
         直接照搬会在一块 700px 的浮层里糊住整张脸。 */
      var sc = Math.max(0.55, Math.min(1, (box.clientWidth || 960) / 1280));
      node.style.fontSize = Math.max(11, Math.min(26, Math.round((d.size || 25) * sc))) + 'px';
      // 分轨道：不分配 top 的话所有弹幕都从左上角同一点飞出来，叠成一坨
      node.style.top = (4 + (rp.lane++ % 9) * 10) + '%';
      box.appendChild(node);
      rp.active.push({node: node, until: Date.now() + 6000});
      if (box.children.length > 80) box.removeChild(box.firstChild);
    }
    var now = Date.now();
    rp.active = rp.active.filter(function (a) {
      if (a.until > now) return true;
      if (a.node.parentNode) a.node.parentNode.removeChild(a.node);
      return false;
    });
  }

  /* ---------------------------------------------------------- 目录选择器（v1.9.45）
     为什么不用系统原生对话框：SHBrowseForFolder 只能在**进程主线程**弹窗，
     而所有请求都跑在 ThreadingHTTPServer 的工作线程里 —— 实测工作线程 + OleInitialize
     也永远弹不出来（还卡住请求），所以「选择」按钮一直是死的。
     这里改成网页内浏览目录：/api/fs/list 只返回子目录名，点进目录、再点「用这个目录」。 */
  var fsState = {cb: null, path: '', parent: ''};

  function fsClose() {
    var m = document.getElementById('fs-mask');
    if (m) m.hidden = true;
    fsState.cb = null;
  }

  function fsRender(d) {
    var body = document.getElementById('fs-body');
    var note = document.getElementById('fs-note');
    var pathEl = document.getElementById('fs-path');
    var up = document.getElementById('fs-up');
    if (!body) return;
    if (d.error) {
      if (note) note.textContent = d.error;
      return;
    }
    fsState.path = d.path || '';
    fsState.parent = d.parent || '';
    if (pathEl) pathEl.textContent = d.path || '我的电脑';
    if (up) up.disabled = !d.path;
    if (note) note.textContent = '';
    var rows = [];
    (d.drives || []).forEach(function (x) {
      rows.push('<button class="fs-row" type="button" data-fs-go="' + esc(x.path) + '">💽 '
        + esc(x.name) + '</button>');
    });
    (d.dirs || []).forEach(function (x) {
      rows.push('<button class="fs-row" type="button" data-fs-go="' + esc(x.path) + '">📁 '
        + esc(x.name) + '</button>');
    });
    body.innerHTML = rows.length ? rows.join('')
      : '<p class="fs-empty">这个目录下没有子目录，可以直接点「用这个目录」</p>';
    body.scrollTop = 0;
  }

  function fsLoad(path) {
    return fetch('/api/fs/list?path=' + encodeURIComponent(path || ''))
      .then(function (r) { return r.json(); })
      .then(fsRender)
      .catch(function (e) {
        var note = document.getElementById('fs-note');
        if (note) note.textContent = '读取目录失败：' + e;
      });
  }

  function fsOpen(startPath, cb) {
    var m = document.getElementById('fs-mask');
    if (!m) return;
    fsState.cb = cb;
    m.hidden = false;
    fsLoad(startPath || '');
  }

  function bindFsPicker() {
    var mask = document.getElementById('fs-mask');
    if (!mask || mask.getAttribute('data-bound') === '1') return;
    mask.setAttribute('data-bound', '1');
    document.getElementById('fs-close').addEventListener('click', fsClose);
    document.getElementById('fs-cancel').addEventListener('click', fsClose);
    mask.addEventListener('click', function (e) { if (e.target === mask) fsClose(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !mask.hidden) fsClose();
    });
    document.getElementById('fs-up').addEventListener('click', function () {
      var up = document.getElementById('fs-up');
      if (up.disabled) return;
      fsLoad(fsState.parent || '');
    });
    document.getElementById('fs-body').addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-fs-go]') : null;
      if (b) fsLoad(b.getAttribute('data-fs-go'));
    });
    document.getElementById('fs-ok').addEventListener('click', function () {
      var p = fsState.path;
      var cb = fsState.cb;
      fsClose();
      if (p && cb) cb(p);
    });
  }

  function bootAux() {
    mountStationPicker();
    bindFsPicker();
    /* 录制回放浮层：关闭方式三种（按钮 / 点遮罩 / Esc）。
       不这么做的话，浮层一旦打开就只能刷新页面 —— 它盖在全部界面之上。 */
    var rpMask = document.getElementById('rp-mask');
    var rpCloseBtn = document.getElementById('rp-close');
    if (rpCloseBtn) rpCloseBtn.addEventListener('click', rpClose);
    if (rpMask) rpMask.addEventListener('click', function (e) { if (e.target === rpMask) rpClose(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && rpMask && !rpMask.hidden) rpClose();
    });
    // 窗口/顶栏折行后标签位置会变，胶囊要跟着重算；拖动时不必实时跟，
    // 停一下再就位（用 instant，免得胶囊在拖动过程中乱滑）。
    window.addEventListener('resize', function () {
      if (tabPillTimer) clearTimeout(tabPillTimer);
      tabPillTimer = setTimeout(function () { moveTabPill(true); }, 120);
    });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { init(); bootAux(); });
  } else {
    init();
    bootAux();
  }
})();
