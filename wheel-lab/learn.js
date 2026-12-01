/* Обучение детектора колёс на ручной разметке.
   Кандидаты от текущего детектора размечаются как «колесо / не колесо»
   по вашим исправлениям в cars.json, затем логистическая регрессия
   подбирает веса признаков и порог. Параметры сохраняются в
   wheel-detect.weights.json и используются при следующих распознаваниях. */
(function (global) {
  "use strict";

  var FEATURES = ["ring", "inner", "depth", "touch", "r", "cy"];

  function loadImage(src) {
    return new Promise(function (resolve) {
      var i = new Image();
      i.onload = function () { resolve(i); };
      i.onerror = function () {
        if (!i.dataset.fallback) {
          i.dataset.fallback = "1";
          i.src = "../" + src;
        } else {
          resolve(null);
        }
      };
      i.src = src;
    });
  }

  function sigmoid(z) { return 1 / (1 + Math.exp(-z)); }

  function featuresOf(f, h) {
    return [f.ring, f.inner, f.depth, f.touch, f.r / h, f.cy];
  }

  function gtOf(car, w, h) {
    return (car.wheels || []).map(function (wh) {
      var rx = wh.rx !== undefined ? wh.rx : wh.r;
      var ry = wh.ry !== undefined ? wh.ry : wh.r;
      return {
        x: wh.x * w,
        y: wh.y * h,
        r: Math.max(rx, ry) * h
      };
    });
  }

  function matches(c, g) {
    var d = Math.hypot(c.x - g.x, c.y - g.y);
    var ratio = Math.min(c.r, g.r) / Math.max(c.r, g.r);
    return d < 0.7 * Math.max(c.r, g.r) && ratio > 0.55;
  }

  function train(samples, epochs, lr, lambda) {
    var d = FEATURES.length;
    var w = new Float64Array(d);
    var b = -1;
    var n = samples.length;

    for (var e = 0; e < epochs; e++) {
      var gw = new Float64Array(d);
      var gb = 0;

      for (var s = 0; s < n; s++) {
        var smp = samples[s];
        var z = b;

        for (var i = 0; i < d; i++) z += w[i] * smp.x[i];

        var err = sigmoid(z) - smp.y;

        for (i = 0; i < d; i++) gw[i] += err * smp.x[i];
        gb += err;
      }

      for (i = 0; i < d; i++) w[i] -= lr * (gw[i] / n + lambda * w[i]);
      b -= lr * gb / n;
    }

    return { weights: Array.prototype.slice.call(w), bias: b };
  }

  function chooseThreshold(samples, model) {
    var best = { f1: -1, threshold: 0.5 };

    for (var t = 0.2; t <= 0.9001; t += 0.02) {
      var tp = 0, fp = 0, fn = 0;

      for (var i = 0; i < samples.length; i++) {
        var s = samples[i];
        var z = model.bias;

        for (var j = 0; j < FEATURES.length; j++) z += model.weights[j] * s.x[j];

        if (sigmoid(z) >= t) {
          if (s.y) tp++; else fp++;
        } else if (s.y) fn++;
      }

      var prec = tp / (tp + fp || 1);
      var rec = tp / (tp + fn || 1);
      var f1 = 2 * prec * rec / (prec + rec || 1);

      if (f1 > best.f1) best = { f1: f1, threshold: Math.round(t * 100) / 100 };
    }

    return best;
  }

  function evaluate(items, params) {
    RoadWheels.setParams(params);

    var tp = 0, fp = 0, fn = 0;

    items.forEach(function (it) {
      var det = RoadWheels.detect(it.img);
      var used = it.gt.map(function () { return false; });

      det.forEach(function (d) {
        var dr = (d.r !== undefined ? d.r : Math.max(d.rx, d.ry)) * it.h;
        var dx = d.x * it.w;
        var dy = d.y * it.h;
        var found = -1;

        for (var i = 0; i < it.gt.length; i++) {
          if (used[i]) continue;

          var g = it.gt[i];
          var dist = Math.hypot(dx - g.x, dy - g.y);
          var ratio = Math.min(dr, g.r) / Math.max(dr, g.r);

          if (dist < 0.75 * Math.max(dr, g.r) && ratio > 0.5) {
            found = i;
            break;
          }
        }

        if (found >= 0) {
          used[found] = true;
          tp++;
        } else {
          fp++;
        }
      });

      fn += used.filter(function (u) { return !u; }).length;
    });

    var prec = tp / (tp + fp || 1);
    var rec = tp / (tp + fn || 1);

    return {
      tp: tp, fp: fp, fn: fn,
      precision: prec,
      recall: rec,
      f1: 2 * prec * rec / (prec + rec || 1)
    };
  }

  function fmt(m) {
    return "F1=" + m.f1.toFixed(2) +
      " (точность " + m.precision.toFixed(2) +
      ", полнота " + m.recall.toFixed(2) + ")";
  }

  async function run(status) {
    var cars = await (await fetch("cars.json?t=" + Date.now(), { cache: "no-store" })).json();
    var items = [];
    var samples = [];

    for (var i = 0; i < cars.length; i++) {
      var car = cars[i];
      if (!car.wheels || !car.wheels.length) continue;

      var img = await loadImage(car.file);
      if (!img) continue;

      var P = RoadWheels.prepare(img, {});
      if (!P) continue;

      var gt = gtOf(car, P.w, P.h);
      var cands = RoadWheels.candidates(img, {});

      var fold = items.length % 4;

      cands.forEach(function (c) {
        var y = gt.some(function (g) { return matches(c, g); }) ? 1 : 0;
        samples.push({ x: featuresOf(c, P.h), y: y, fold: fold });
      });

      items.push({ img: img, gt: gt, w: P.w, h: P.h });
    }

    if (!items.length) throw new Error("Нет размеченных машин для обучения");

    status("Обучаю на " + items.length + " машинах, кандидатов: " + samples.length + "…");

    var before = evaluate(items, null);

    /* Перекрёстная проверка: учим на 3/4 машин, проверяем на остальных —
       честная оценка того, как модель поведёт себя на новых рисунках. */
    var cvTp = 0, cvFp = 0, cvFn = 0;

    for (var f = 0; f < 4; f++) {
      var trainSamples = samples.filter(function (s) { return s.fold !== f; });
      if (!trainSamples.length) continue;

      var foldModel = train(trainSamples, 400, 0.3, 0.02);
      var foldBest = chooseThreshold(trainSamples, foldModel);
      var foldParams = {
        type: "logreg",
        features: FEATURES,
        weights: foldModel.weights,
        bias: foldModel.bias,
        threshold: foldBest.threshold
      };

      var heldOut = items.filter(function (it, idx) { return idx % 4 === f; });
      var m = evaluate(heldOut, foldParams);

      cvTp += m.tp;
      cvFp += m.fp;
      cvFn += m.fn;
    }

    var cvPrec = cvTp / (cvTp + cvFp || 1);
    var cvRec = cvTp / (cvTp + cvFn || 1);
    var cv = {
      tp: cvTp, fp: cvFp, fn: cvFn,
      precision: cvPrec,
      recall: cvRec,
      f1: 2 * cvPrec * cvRec / (cvPrec + cvRec || 1)
    };

    var model = train(samples, 400, 0.3, 0.02);
    var best = chooseThreshold(samples, model);

    var params = {
      type: "logreg",
      features: FEATURES,
      weights: model.weights,
      bias: model.bias,
      threshold: best.threshold,
      trainedOn: items.length,
      trainedAt: new Date().toISOString(),
      cv: cv
    };

    var after = evaluate(items, params);

    await fetch("/__save-params", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params, null, 2)
    });

    RoadWheels.setParams(params);

    status("Обучено на вашей разметке: " + fmt(before) + " → " + fmt(after) +
      ". На новых (перекрёстная проверка): " + fmt(cv) +
      ". Порог " + best.threshold + ", параметры сохранены.");

    return { before: before, after: after, cv: cv, params: params };
  }

  global.RoadWheelLearn = { run: run };
})(window);
