/* Поиск колёс на вырезанном PNG детского рисунка.
   Два режима скоринга:
   - эвристика по умолчанию (тёмное кольцо + выступ снизу + пара);
   - обученная логистическая регрессия на вашей ручной разметке
     (файл wheel-detect.weights.json, кнопка «Обучить на разметке»). */
(function (global) {
  "use strict";

  var ANG = 24;
  var COS = [];
  var SIN = [];
  var FEATURES = ["ring", "inner", "depth", "touch", "r", "cy"];

  for (var a = 0; a < ANG; a++) {
    COS.push(Math.cos((a / ANG) * Math.PI * 2));
    SIN.push(Math.sin((a / ANG) * Math.PI * 2));
  }

  var learnedParams = null;

  function init() {
    if (learnedParams) return Promise.resolve(learnedParams);

    return fetch("wheel-detect.weights.json?t=" + Date.now(), { cache: "no-store" })
      .then(function (r) {
        if (!r.ok) return null;
        return r.json();
      })
      .then(function (p) {
        learnedParams = p && p.type === "logreg" ? p : null;
        return learnedParams;
      })
      .catch(function () { return null; });
  }

  function setParams(p) { learnedParams = p && p.type === "logreg" ? p : null; }
  function getParams() { return learnedParams; }

  /* ---------- Подготовка изображения и признаки ---------- */

  function prepare(img, options) {
    options = options || {};

    var iw = img.naturalWidth || img.width;
    var ih = img.naturalHeight || img.height;
    if (!iw || !ih) return null;

    var w = options.width || 200;
    var h = Math.max(1, Math.round((ih / iw) * w));

    var cv = document.createElement("canvas");
    cv.width = w;
    cv.height = h;

    var ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);

    var data = ctx.getImageData(0, 0, w, h).data;
    var lum = new Float32Array(w * h);
    var solid = new Uint8Array(w * h);

    for (var i = 0; i < w * h; i++) {
      var o = i * 4;
      lum[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
      solid[i] = data[o + 3] > 40 ? 1 : 0;
    }

    /* Линия земли */
    var groundRow = h - 1;

    for (var gy = h - 1; gy >= 0; gy--) {
      var gn = 0;
      for (var gx = 0; gx < w; gx++) if (solid[gy * w + gx]) gn++;

      if (gn / w > 0.18) {
        groundRow = gy;
        break;
      }
    }

    /* Нижний контур по колонкам + медианное сглаживание */
    var bot = new Int16Array(w);

    for (var bx = 0; bx < w; bx++) {
      bot[bx] = -1;

      for (var by = h - 1; by >= 0; by--) {
        if (solid[by * w + bx]) {
          bot[bx] = by;
          break;
        }
      }
    }

    var botSmooth = new Int16Array(w);

    for (bx = 0; bx < w; bx++) {
      var vals = [];

      for (var wx = Math.max(0, bx - 2); wx <= Math.min(w - 1, bx + 2); wx++) {
        if (bot[wx] >= 0) vals.push(bot[wx]);
      }

      if (!vals.length) {
        botSmooth[bx] = -1;
      } else {
        vals.sort(function (a, b) { return a - b; });
        botSmooth[bx] = vals[(vals.length / 2) | 0];
      }
    }

    var xMin = 0;
    var xMax = w - 1;

    for (bx = 0; bx < w; bx++) if (botSmooth[bx] >= 0) { xMin = bx; break; }
    for (bx = w - 1; bx >= 0; bx--) if (botSmooth[bx] >= 0) { xMax = bx; break; }

    /* Выступ вниз от линии днища */
    var depth = new Float32Array(w);
    var win = Math.max(3, Math.round(w * 0.18));

    for (bx = xMin; bx <= xMax; bx++) {
      if (botSmooth[bx] < 0) continue;

      var base = -1;

      for (var kx = Math.max(xMin, bx - win); kx <= Math.min(xMax, bx + win); kx++) {
        if (botSmooth[kx] < 0) continue;
        if (base < 0 || botSmooth[kx] < base) base = botSmooth[kx];
      }

      if (base >= 0) depth[bx] = botSmooth[bx] - base;
    }

    return {
      w: w, h: h, lum: lum, solid: solid,
      groundRow: groundRow, botSmooth: botSmooth,
      depth: depth, xMin: xMin, xMax: xMax, maxRadius: options.maxRadius
    };
  }

  function candidates(img, options) {
    var P = prepare(img, options);
    if (!P) return [];

    var w = P.w, h = P.h, lum = P.lum, solid = P.solid;
    var botSmooth = P.botSmooth, depth = P.depth;
    var xMin = P.xMin, xMax = P.xMax;

    var rMin = Math.max(4, Math.round(h * 0.075));
    var rMax = Math.max(rMin + 2, Math.round(h * (P.maxRadius || 0.16)));
    var yMin = Math.round(h * 0.58);
    var out = [];

    for (var r = rMin; r <= rMax; r++) {
      for (var cy = yMin; cy <= h - 2; cy += 2) {
        for (var cx = 2; cx <= w - 2; cx += 2) {
          var dark = 0, mid = 0, inside = 0;

          for (var k = 0; k < ANG; k++) {
            var px = Math.round(cx + r * COS[k]);
            var py = Math.round(cy + r * SIN[k]);
            if (px < 0 || py < 0 || px >= w || py >= h) continue;

            var idx = py * w + px;
            if (!solid[idx]) continue;

            inside++;
            var L = lum[idx];
            if (L < 112) dark++;
            else if (L < 168) mid++;
          }

          if (inside < ANG * 0.8) continue;

          var ring = (dark + 0.45 * mid) / ANG;
          if (ring < 0.42) continue;

          var innerDark = 0, innerN = 0;

          for (k = 0; k < 9; k++) {
            var ox = k === 0 ? 0 : Math.round(COS[k - 1] * r * 0.55);
            var oy = k === 0 ? 0 : Math.round(SIN[k - 1] * r * 0.55);
            var ix = cx + ox;
            var iy = cy + oy;
            if (ix < 0 || iy < 0 || ix >= w || iy >= h) continue;

            var ii = iy * w + ix;
            if (!solid[ii]) continue;

            innerN++;
            if (lum[ii] < 175) innerDark++;
          }

          if (innerN < 5) continue;

          var inner = innerDark / innerN;
          var b0 = botSmooth[cx];
          if (b0 < 0) continue;

          var bottomDiff = b0 - (cy + r);
          if (bottomDiff > h * 0.14 || bottomDiff < -h * 0.06) continue;

          var touch = bottomDiff <= h * 0.02 ? 1 : 0;
          var depthCx = depth[cx] || 0;

          if (cx < xMin + w * 0.03 || cx > xMax - w * 0.03) continue;

          if (touch) {
            if (depthCx < h * 0.02 || depthCx < r * 0.45) continue;
          } else {
            if (ring < 0.82 || cy < h * 0.68) continue;
          }

          out.push({
            x: cx, y: cy, r: r,
            ring: ring,
            inner: inner,
            depth: Math.min(1, Math.max(0, depthCx / r)),
            touch: touch,
            cy: cy / h
          });
        }
      }
    }

    return out;
  }

  /* ---------- Скоринг ---------- */

  function heuristicScore(f, h) {
    return f.ring * 0.5 + f.inner * 0.15 + f.depth * 0.2 + (f.touch ? 0.15 : 0) +
      Math.min(0.05, (f.r / h) * 0.3);
  }

  function learnedScore(f, h) {
    var p = learnedParams;
    var z = p.bias;

    for (var i = 0; i < FEATURES.length; i++) {
      var name = FEATURES[i];
      var v = name === "r" ? f.r / h : f[name];
      z += p.weights[i] * v;
    }

    return 1 / (1 + Math.exp(-z));
  }

  function score(f, h) {
    return learnedParams ? learnedScore(f, h) : heuristicScore(f, h);
  }

  /* ---------- Отбор ---------- */

  function extents(P, cx, cy, r) {
    var w = P.w, h = P.h;
    var x0 = Math.max(0, Math.floor(cx - r * 1.6));
    var x1 = Math.min(w - 1, Math.ceil(cx + r * 1.6));
    var y0 = Math.max(0, Math.floor(cy - r * 1.6));
    var y1 = Math.min(h - 1, Math.ceil(cy + r * 1.6));
    var minX = x1, maxX = x0, minY = y1, maxY = y0, found = false;

    for (var y = y0; y <= y1; y++) {
      for (var x = x0; x <= x1; x++) {
        if ((x - cx) * (x - cx) + (y - cy) * (y - cy) > r * r * 1.56) continue;

        var idx = y * w + x;
        if (!P.solid[idx] || P.lum[idx] > 165) continue;

        found = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }

    if (!found) return { rx: r, ry: r };
    return { rx: (maxX - minX + 1) / 2, ry: (maxY - minY + 1) / 2 };
  }

  function select(cands, P) {
    var w = P.w, h = P.h;
    var withScore = cands.map(function (f) {
      return { f: f, s: score(f, h) };
    });

    withScore.sort(function (a, b) { return b.s - a.s; });

    var threshold = learnedParams ? learnedParams.threshold : 0.5;
    var chosen = [];

    for (var i = 0; i < withScore.length && chosen.length < 8; i++) {
      var item = withScore[i];
      if (item.s < threshold) break;

      var cand = item.f;
      var ok = true;

      for (var k = 0; k < chosen.length; k++) {
        var c = chosen[k].f;
        var d = Math.hypot(cand.x - c.x, cand.y - c.y);
        if (d < Math.max(cand.r, c.r) * 0.95) { ok = false; break; }
      }

      if (ok) chosen.push(item);
    }

    /* Лучшая пара колёс */
    var bestPair = null;
    var bestPairScore = 0;

    for (i = 0; i < chosen.length; i++) {
      for (k = i + 1; k < chosen.length; k++) {
        var A = chosen[i].f;
        var B = chosen[k].f;
        var rBig = Math.max(A.r, B.r);
        var sim = Math.min(A.r, B.r) / rBig;
        var sep = Math.abs(A.x - B.x);

        if (sep < rBig * 1.4) continue;

        var align = 1 - Math.min(1, Math.abs((A.y + A.r) - (B.y + B.r)) / (0.08 * h));
        var pairScore = chosen[i].s + chosen[k].s + sim * 0.3 + align * 0.3 + Math.min(0.2, (sep / w) * 0.4);

        if (pairScore > bestPairScore) {
          bestPairScore = pairScore;
          bestPair = [chosen[i], chosen[k]];
        }
      }
    }

    var result;

    if (bestPair) {
      result = bestPair.slice();
      var avg = (bestPair[0].s + bestPair[1].s) / 2;

      for (i = 0; i < chosen.length && result.length < 3; i++) {
        var extra = chosen[i];
        if (result.indexOf(extra) >= 0) continue;

        var near = false;

        for (k = 0; k < result.length; k++) {
          if (Math.hypot(extra.f.x - result[k].f.x, extra.f.y - result[k].f.y) < Math.max(extra.f.r, result[k].f.r) * 1.2) {
            near = true;
            break;
          }
        }

        if (!near && extra.s >= avg && Math.min(extra.f.r, result[0].f.r) / Math.max(extra.f.r, result[0].f.r) > 0.7) {
          result.push(extra);
        }
      }
    } else {
      result = chosen.slice(0, 1).filter(function (c) { return c.s >= 0.5; });
    }

    result.sort(function (a, b) { return a.f.x - b.f.x; });

    return result.map(function (item) {
      var c = item.f;
      var ex = extents(P, c.x, c.y, c.r);
      var rx = Math.max(c.r * 0.85, Math.min(c.r * 1.25, ex.rx));
      var ry = Math.max(c.r * 0.85, Math.min(c.r * 1.25, ex.ry));

      return {
        x: c.x / w,
        y: c.y / h,
        /* Круглое колесо: единый радиус, чуть с запасом. */
        r: Math.min(0.22, ((rx + ry) / 2 * 1.07) / h),
        score: Math.round(item.s * 100) / 100
      };
    });
  }

  function detect(img, options) {
    var P = prepare(img, options);
    if (!P) return [];
    return select(candidates(img, options), P);
  }

  global.RoadWheels = {
    detect: detect,
    candidates: candidates,
    prepare: prepare,
    select: select,
    init: init,
    setParams: setParams,
    getParams: getParams,
    FEATURES: FEATURES
  };
})(window);
