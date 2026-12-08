/**
 * 着地で数えるふみ検出器（UdonLandingDetector）
 *
 * step-detector.js の UdonStepDetector は、動きの大きさ（包絡線）がしきい値をこえた瞬間に数えます。
 * 足踏みでは、足を「上げた」ときの加速度でしきい値をこえることが多く、着地の 0.1〜0.4 秒前に数えてしまい、
 * そのあとの着地は「同じ 1 歩の帰り」として数えません。その結果、数えるタイミングが早すぎたり、
 * 足を上げただけで数えたりします。
 *
 * この検出器は、着地の「衝撃」（重力を除いた加速度 dyn が鋭く大きくなる瞬間）で数えます。
 *   - 足上げ・振る・ゆっくり下ろす … dyn は 1〜5G 程度でゆっくり上がる → 数えない
 *   - ふみこみの着地             … dyn は 8〜24G（立って、感度ふつうの場合）まで一気に上がる → その瞬間に数える
 * 重力の推定・接続直後の扱い・感度の段階・じどう調整は、中に持っている UdonStepDetector をそのまま使います。
 * 感度「とてもやさしい」「ふわふわ」では、着地ではなく、前からの UdonStepDetector の判定で数えます
 * （そっと踏む人や座って遊ぶ人は、着地の衝撃がほとんど出ないため）。
 * 純ロジックなので、Node（tests/udon-landing-detector.test.js）でもブラウザでも同じコードが動きます。
 *
 * 使い方は UdonStepDetector と同じです:
 *   var det = new UdonLandingDetector({ onStep: function (step) { ... } });
 *   det.setLevel(2);
 *   var step = det.push(foot, ax, ay, az, tMs, sampleTs);  // 着地を数えたら { foot, t, peak, ... }、なければ null
 */
(function (root) {
  'use strict';

  var Base = root.UdonStepDetector || (typeof require !== 'undefined' ? require('./step-detector.js') : null);

  // 感度ごとの「衝撃」のしきい値 [G]。
  // ふつう（2）は、立って足踏みした録画（ラベル付き）で決めた値。しっかり（1）・やさしい（3）は仮の値。
  // とてもやさしい（4）・ふわふわ（5）はここに無く、前からの UdonStepDetector の判定で数える
  // （そっと踏む人や座って遊ぶ人が数えられなくならないように）
  var IMPACT_G = { 1: 7, 2: 5, 3: 3.5 };

  var DEFAULTS = {
    impactG: 5,          // dyn がこれをこえたら着地
    rearmRatio: 0.35,    // dyn が impactG のこの割合を下回ったら、次の着地を待つ
    refractoryMs: 150,   // 同じ足の着地のあと、この時間は数えない（衝撃の余韻を数えない）
    peakWindowMs: 40,    // 数えたあと、この時間内の最大値を「ふみの強さ」にする
    crossMs: 25,         // 反対の足の着地からこの時間内の衝撃は…
    crossRatio: 0.35,    // …反対の足の強さのこの割合未満なら、床を伝わった振動とみなす
    // 鋭さ: 着地の衝撃は dyn が lowG 未満から impactG ごえまで一気に（10〜20 ms で）上がる。
    // 足を大きく振り上げたときの加速度はゆっくり上がる（40〜90 ms）ので、maxRiseMs より遅いものは疑う（0 で無効）
    lowG: 1.0,
    maxRiseMs: 30,
    // 反対の足が強く着地した直後（kickAfterMs 以内、kickOtherG 以上）の衝撃も、振り上げ（蹴り上げ）を疑う
    kickAfterMs: 170,
    kickOtherG: 12,
    // 疑わしいものは、confirmMs 以内に confirmG まで大きくなったら数える（本物の強い着地はすぐ 15G 以上になる）
    confirmMs: 30,
    confirmG: 9,
    warmupMs: 350        // 接続直後は重力推定が落ち着くまで数えない
  };

  function UdonLandingDetector(options) {
    options = options || {};
    this.base = new Base();
    this.cfg = {};
    for (var k in DEFAULTS) this.cfg[k] = (options[k] !== undefined) ? options[k] : DEFAULTS[k];
    this.onStep = options.onStep || null;
    this.feet = [this._foot(), this._foot()];
    // true の間は UdonStepDetector の判定をそのまま使う（おためしモードの合成データは衝撃が弱いため）
    this.passthrough = false;
    // true の間も UdonStepDetector の判定をそのまま使う（感度「とてもやさしい」「ふわふわ」）
    this.legacy = false;
  }

  UdonLandingDetector.IMPACT_G = IMPACT_G;
  UdonLandingDetector.DEFAULTS = DEFAULTS;

  UdonLandingDetector.prototype._foot = function () {
    return { armed: true, lastT: -1e9, cur: null, lastPeak: 0, lowTs: -1e9, pending: null };
  };

  // 感度の段階に合わせて、着地で数えるか（衝撃しきい値）、前からの判定を使うかを決める
  UdonLandingDetector.prototype._useLevel = function (id) {
    var legacy = !IMPACT_G[id];
    if (!legacy) this.cfg.impactG = IMPACT_G[id];
    if (legacy !== this.legacy) this.feet = [this._foot(), this._foot()];   // 数え方を切り替えたら、着地の途中の状態を捨てる
    this.legacy = legacy;
  };

  /** 感度をプリセット番号（1〜5）で設定 */
  UdonLandingDetector.prototype.setLevel = function (id) {
    var lv = this.base.setLevel(id);
    this._useLevel(lv.id);
    return lv;
  };

  /** じどう調整（ためしふみ）で決めたしきい値 [G]。いちばん近い感度の数え方を使う */
  UdonLandingDetector.prototype.setThreshold = function (g) {
    var t = this.base.setThreshold(g);
    var lv = Base.nearestLevel(t);
    if (lv) this._useLevel(lv.id);
    return t;
  };

  UdonLandingDetector.prototype.getThreshold = function () { return this.base.getThreshold(); };
  /** いま使っている衝撃のしきい値 [G]。前からの判定で数えている感度では null */
  UdonLandingDetector.prototype.impactThreshold = function () { return this.legacy ? null : this.cfg.impactG; };
  /** 前からの UdonStepDetector の判定で数えているか（感度「とてもやさしい」「ふわふわ」） */
  UdonLandingDetector.prototype.usesStepDetector = function () { return this.legacy; };
  UdonLandingDetector.prototype.isLive = function (foot, nowMs, withinMs) { return this.base.isLive(foot, nowMs, withinMs); };
  UdonLandingDetector.prototype.setPassthrough = function (on) { this.passthrough = !!on; };

  UdonLandingDetector.prototype.reset = function (foot) {
    this.base.reset(foot);
    if (foot === 0 || foot === 1) this.feet[foot] = this._foot();
    else this.feet = [this._foot(), this._foot()];
  };

  // メーター・生データのきろく用の値（UdonStepDetector と同じ。包絡線とそのしきい値）
  UdonLandingDetector.prototype.level = function (foot) { return this.base.level(foot); };
  UdonLandingDetector.prototype.effectiveThreshold = function (foot) { return this.base.effectiveThreshold(foot); };

  /**
   * 加速度サンプルを 1 つ入れる（引数は UdonStepDetector.push と同じ）。
   * @returns {object|null} 着地を数えたら step = { foot, t, peak, riseMs, confirmed }、なければ null
   */
  UdonLandingDetector.prototype.push = function (foot, ax, ay, az, tMs, sampleTs) {
    if (foot !== 0 && foot !== 1) return null;
    // 重力推定などは UdonStepDetector に任せる（その「ふみ」の判定は、おためしモードと、とてもやさしい・ふわふわで使う）
    var trig = this.base.push(foot, ax, ay, az, tMs, sampleTs);
    if (this.passthrough || this.legacy) {
      if (trig && this.onStep) this.onStep(trig);
      return trig;
    }
    var bs = this.base.feet[foot];
    var st = this.feet[foot];
    var c = this.cfg;
    if (!bs.ready || bs.firstT === null || tMs - bs.firstT < c.warmupMs) return null;
    var dyn = bs.dyn || 0;
    // 立ち上がりの速さはサンプルの時刻で測る（受信時刻は数サンプルずつまとめて届くので粗い）
    var sTs = isFinite(sampleTs) ? sampleTs : tMs;
    if (dyn < c.lowG) st.lowTs = sTs;

    if (st.cur) {
      if (tMs - st.cur.t <= c.peakWindowMs) {
        if (dyn > st.cur.peak) st.cur.peak = dyn;
        st.lastPeak = st.cur.peak;
      } else {
        st.cur = null;
      }
    }
    // 確かめ中: confirmMs 以内に confirmG をこえたら数える。こえなければ振り上げとして数えない
    if (st.pending) {
      if (dyn >= c.confirmG) {
        var p = st.pending;
        st.pending = null;
        return this._count(foot, tMs, dyn, p.riseMs, p.why);
      }
      if (sTs - st.pending.sTs > c.confirmMs) st.pending = null;
      return null;
    }
    if (!st.armed) {
      if (dyn < c.impactG * c.rearmRatio && tMs - st.lastT >= c.refractoryMs) st.armed = true;
      return null;
    }
    if (dyn < c.impactG) return null;

    // 着地かもしれない
    st.armed = false;
    if (tMs - st.lastT < c.refractoryMs) return null;
    var riseMs = sTs - st.lowTs;
    var other = this.feet[1 - foot];
    if (other.cur && tMs - other.cur.t < c.crossMs && dyn < other.cur.peak * c.crossRatio) return null;

    // 足を大きく振り上げたときの加速度で数えないように、疑わしいものは少しだけ待って確かめる:
    //   - ゆっくり大きくなった（riseMs > maxRiseMs）
    //   - 反対の足が強く着地した直後（その足を蹴り上げた瞬間のことが多い）
    var why = null;
    if (c.maxRiseMs > 0 && riseMs > c.maxRiseMs) why = 'slow';
    else if (c.kickAfterMs > 0 && tMs - other.lastT < c.kickAfterMs && other.lastPeak >= c.kickOtherG) why = 'after-other';
    if (why && dyn < c.confirmG) {
      st.pending = { sTs: sTs, riseMs: riseMs, why: why };
      return null;
    }
    return this._count(foot, tMs, dyn, riseMs, why);
  };

  UdonLandingDetector.prototype._count = function (foot, tMs, dyn, riseMs, why) {
    var st = this.feet[foot];
    st.lastT = tMs;
    st.lastPeak = dyn;
    var step = { foot: foot, t: tMs, peak: dyn, riseMs: riseMs, confirmed: why || null };
    st.cur = step;
    if (this.onStep) this.onStep(step);
    return step;
  };

  root.UdonLandingDetector = UdonLandingDetector;
  if (typeof module !== 'undefined' && module.exports) module.exports = UdonLandingDetector;
})(typeof globalThis !== 'undefined' ? globalThis : this);
