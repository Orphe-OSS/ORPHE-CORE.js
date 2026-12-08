const assert = require('node:assert/strict');
const path = require('node:path');

// examples/GAME-UDON の「着地で数える」検出器を、合成した加速度波形で検証する。
// 実機なしで確認したいのは次の点:
//   - 足を上げた瞬間ではなく、着地の衝撃の瞬間に 1 回だけ数えること（UdonStepDetector は足上げで先に数えてしまう）
//   - 足を振る・ゆっくり下ろすなど、鋭い衝撃のない動きは数えないこと
//   - 感度を上げれば弱い着地も数えられ、どの感度でも静止ノイズは数えないこと
//   - 反対の足に伝わった振動や、着地の余韻を数えないこと
//   - ゲームから見た使い方（setLevel / setThreshold / reset / onStep / おためしモード）が UdonStepDetector と同じこと
const UdonStepDetector = require(path.join(__dirname, '../examples/GAME-UDON/step-detector.js'));
globalThis.UdonStepDetector = UdonStepDetector;
const UdonLandingDetector = require(path.join(__dirname, '../examples/GAME-UDON/landing-detector.js'));

// 再現性のための擬似乱数（mulberry32）
function rng(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gauss(rand) {
  const u = Math.max(rand(), 1e-12);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/**
 * 1 本の足の加速度波形を作る。
 * pulses: [{ t: ms, amp: G, widthMs, axis? }] … 半正弦波のパルスを重力に重ねる
 *   足上げ・振り … 幅 150〜250 ms のゆっくりしたパルス
 *   着地の衝撃 … 幅 10〜30 ms の鋭いパルス（向きは足上げと逆）
 */
function makeSignal({ durationMs, fs, gravity = [0, 0, 1], noise = 0.01, pulses = [], seed = 1 }) {
  const rand = rng(seed);
  const n = Math.floor(durationMs * fs / 1000);
  const unit = v => { const m = Math.hypot(...v); return v.map(x => x / m); };
  const out = [];
  for (let i = 0; i < n; i++) {
    const t = i * 1000 / fs;
    const a = [gravity[0], gravity[1], gravity[2]];
    for (const p of pulses) {
      if (t < p.t || t > p.t + p.widthMs) continue;
      const v = p.amp * Math.sin(Math.PI * (t - p.t) / p.widthMs);
      const ax = unit(p.axis || [0.3, 0.2, 0.93]);
      for (let k = 0; k < 3; k++) a[k] += ax[k] * v;
    }
    out.push({ t, x: a[0] + gauss(rand) * noise, y: a[1] + gauss(rand) * noise, z: a[2] + gauss(rand) * noise });
  }
  return out;
}

const UP = [0.3, 0.2, 0.93];
const DOWN = [-0.3, -0.2, -0.93];

/** 足踏み count 回: 足上げ（ゆっくり liftG）→ landAfterMs 後に着地（鋭い impactG） */
function stomps(count, { intervalMs = 700, startMs = 1000, liftG = 2.5, liftMs = 220, impactG = 12, impactMs = 16, landAfterMs = 230 } = {}) {
  const pulses = [];
  const impacts = [];
  for (let i = 0; i < count; i++) {
    const t = startMs + i * intervalMs;
    if (liftG > 0) pulses.push({ t, amp: liftG, widthMs: liftMs, axis: UP });
    pulses.push({ t: t + landAfterMs, amp: impactG, widthMs: impactMs, axis: DOWN });
    impacts.push(t + landAfterMs);
  }
  return { pulses, impacts };
}

/** 波形を検出器に流す。packet > 1 のときは BLE と同じく複数サンプルを同じ受信時刻で渡す */
function run(det, foot, signal, { packet = 1, withSampleTs = true, t0 = 0 } = {}) {
  const found = [];
  for (let i = 0; i < signal.length; i++) {
    const s = signal[i];
    const arrive = t0 + signal[Math.min(signal.length - 1, (Math.floor(i / packet) + 1) * packet - 1)].t;
    const step = det.push(foot, s.x, s.y, s.z, arrive, withSampleTs ? 5000000 + s.t : undefined);
    if (step) found.push(step);
  }
  return found;
}

/** 左右 2 本の波形を、時刻順にまぜて流す */
function runBoth(det, sig0, sig1) {
  const found = [];
  const n = Math.max(sig0.length, sig1.length);
  for (let i = 0; i < n; i++) {
    for (const [foot, sig] of [[0, sig0], [1, sig1]]) {
      const s = sig[i];
      if (!s) continue;
      const step = det.push(foot, s.x, s.y, s.z, s.t, 5000000 + s.t);
      if (step) found.push(step);
    }
  }
  return found;
}

function landing(level) {
  const det = new UdonLandingDetector();
  det.setLevel(level);
  return det;
}

// 1) 足上げ → 着地の足踏みを、着地の瞬間に 1 回ずつ数える（200Hz・BLE は 4 サンプルずつ届く）
{
  const { pulses, impacts } = stomps(20);
  const sig = makeSignal({ durationMs: 16000, fs: 200, pulses, seed: 2 });
  const found = run(landing(2), 0, sig, { packet: 4 });
  assert.equal(found.length, 20, 'every stomp is counted once');
  found.forEach((s, i) => {
    const late = s.t - impacts[i];
    assert.ok(late >= 0 && late <= 25, `stomp ${i} is counted at the landing (${late.toFixed(1)} ms after impact)`);
  });

  // 同じ波形で、UdonStepDetector は足を上げた時点で先に数える（この検出器を作った理由）
  const base = new UdonStepDetector();
  base.setLevel(2);
  const early = run(base, 0, sig, { packet: 4 }).filter(s => impacts.some(t => s.t < t - 50 && s.t > t - 260));
  assert.ok(early.length >= 15, `UdonStepDetector counts at the lift for most stomps (${early.length}/20)`);
}

// 2) 鋭い衝撃のない動き（足を振る・ゆっくり下ろす）は数えない。
//    ただし、振りの大きさがその感度の衝撃しきい値に近いと見分けにくくなる（ふわふわ 1.5G では、ふつうの足の振りも数えうる）
function swings(amp, seed) {
  const pulses = [];
  for (let i = 0; i < 12; i++) {
    pulses.push({ t: 1000 + i * 900, amp, widthMs: 200, axis: UP });                    // 振り上げる
    pulses.push({ t: 1000 + i * 900 + 300, amp: amp / 3, widthMs: 250, axis: DOWN });   // ゆっくり下ろす
  }
  return makeSignal({ durationMs: 13000, fs: 200, pulses, seed });
}
for (const lv of [1, 2]) {
  assert.equal(run(landing(lv), 0, swings(6, 20 + lv), { packet: 4 }).length, 0, `a big 6 G swing is not counted (level ${lv})`);
}
for (const lv of [1, 2, 3]) {
  assert.equal(run(landing(lv), 0, swings(2, 30 + lv), { packet: 4 }).length, 0, `a 2 G swing is not counted (level ${lv})`);
}

// 3) 弱い着地（3G）は「しっかり」「ふつう」では数えない。
//    「とてもやさしい」「ふわふわ」は、前からの UdonStepDetector と同じ数え方をする
{
  const soft = () => makeSignal({ durationMs: 12000, fs: 200, pulses: stomps(12, { liftG: 0.8, impactG: 3, impactMs: 14 }).pulses, seed: 5 });
  const counts = {};
  for (const lv of [1, 2, 3, 4, 5]) counts[lv] = run(landing(lv), 0, soft(), { packet: 4 }).length;
  assert.equal(counts[1], 0, 'firm level ignores soft landings');
  assert.equal(counts[2], 0, 'normal level ignores soft landings');
  for (const lv of [4, 5]) {
    const base = new UdonStepDetector();
    base.setLevel(lv);
    const expected = run(base, 0, soft(), { packet: 4 }).length;
    assert.equal(counts[lv], expected, `level ${lv} counts the same as UdonStepDetector (${expected})`);
    assert.ok(expected > 0, `level ${lv} counts soft steps`);
  }
}

// 4) 静止しているだけなら、どの感度でも 0 ふみ
for (const lv of [1, 2, 3, 4, 5]) {
  const sig = makeSignal({ durationMs: 20000, fs: 200, noise: 0.012, seed: 11 + lv });
  assert.equal(run(landing(lv), 0, sig, { packet: 4 }).length, 0, `no false steps at rest (level ${lv})`);
}

// 5) 着地の余韻（直後のはね返り）は 1 ふみとして数えない
{
  const { pulses } = stomps(10, { liftG: 0 });
  const ringing = pulses.concat(pulses.map(p => ({ t: p.t + 60, amp: 8, widthMs: 14, axis: UP })));
  const sig = makeSignal({ durationMs: 9000, fs: 200, pulses: ringing, seed: 8 });
  assert.equal(run(landing(2), 0, sig, { packet: 4 }).length, 10, 'a bounce right after the landing is not a second step');
}

// 6) 反対の足に伝わった振動（同時に起きる、ずっと小さい衝撃）は数えない
{
  const strong = stomps(10, { liftG: 0, impactG: 15, intervalMs: 800 });
  const left = makeSignal({ durationMs: 10000, fs: 200, pulses: strong.pulses, seed: 31 });
  const echo = strong.pulses.map(p => ({ t: p.t + 5, amp: 4, widthMs: 12, axis: DOWN }));
  const right = makeSignal({ durationMs: 10000, fs: 200, pulses: echo, seed: 32 });
  const found = runBoth(landing(3), left, right);
  assert.equal(found.filter(s => s.foot === 0).length, 10, 'the stomping foot is counted');
  assert.equal(found.filter(s => s.foot === 1).length, 0, 'vibration through the floor is not counted for the other foot');
}

// 7) 左右交互の足踏みは、両足とも全部数える
{
  const l = stomps(10, { intervalMs: 1000, startMs: 1000 });
  const r = stomps(10, { intervalMs: 1000, startMs: 1500 });
  const found = runBoth(landing(2),
    makeSignal({ durationMs: 12000, fs: 200, pulses: l.pulses, seed: 41 }),
    makeSignal({ durationMs: 12000, fs: 200, pulses: r.pulses, seed: 42 }));
  assert.equal(found.filter(s => s.foot === 0).length, 10, 'left foot stomps are all counted');
  assert.equal(found.filter(s => s.foot === 1).length, 10, 'right foot stomps are all counted');
}

// 8) サンプル時刻のない 50Hz（CORE 2.0 相当）でも、しっかりした着地は数える
{
  const { pulses } = stomps(15, { impactMs: 40 });
  const sig = makeSignal({ durationMs: 12000, fs: 50, pulses, seed: 9 });
  assert.equal(run(landing(2), 0, sig, { withSampleTs: false }).length, 15, 'stomps are counted at 50 Hz without sample timestamps');
}

// 9) 接続直後（重力推定が落ち着くまで）の衝撃は数えない
{
  const sig = makeSignal({ durationMs: 2000, fs: 200, pulses: [{ t: 100, amp: 15, widthMs: 16, axis: DOWN }], seed: 4 });
  assert.equal(run(landing(2), 0, sig).length, 0, 'impacts during warm-up are ignored');
}

// 10) ゲームから見た使い方は UdonStepDetector と同じ
{
  const det = new UdonLandingDetector();
  for (const lv of UdonStepDetector.LEVELS) {
    assert.equal(det.setLevel(lv.id).id, lv.id);
    const legacy = lv.id >= 4;
    assert.equal(det.usesStepDetector(), legacy, `level ${lv.id} ${legacy ? 'uses' : 'does not use'} UdonStepDetector`);
    assert.equal(det.impactThreshold(), legacy ? null : UdonLandingDetector.IMPACT_G[lv.id], `impact threshold follows level ${lv.id}`);
    assert.equal(det.getThreshold(), lv.threshold, 'getThreshold keeps the UdonStepDetector value (used by the game UI)');
  }
  const impacts = UdonStepDetector.LEVELS.map(l => UdonLandingDetector.IMPACT_G[l.id]).filter(g => g !== undefined);
  assert.deepEqual(impacts, [...impacts].sort((a, b) => b - a), 'impact thresholds go from firm to gentle');

  // じどう調整のしきい値は、いちばん近い感度の数え方になる
  det.setThreshold(0.6);
  assert.equal(det.impactThreshold(), UdonLandingDetector.IMPACT_G[UdonStepDetector.nearestLevel(0.6).id]);
  assert.equal(det.usesStepDetector(), false);
  det.setThreshold(0.2);   // とてもやさしいに近い → 前からの判定
  assert.equal(UdonStepDetector.nearestLevel(0.2).id, 4);
  assert.equal(det.usesStepDetector(), true, 'auto threshold near "softer" uses UdonStepDetector');
  assert.equal(det.impactThreshold(), null);

  assert.equal(det.push(2, 0, 0, 1, 0), null, 'unknown foot is ignored');
  assert.equal(det.isLive(0, 1000), false);
  det.push(0, 0, 0, 1, 1000);
  assert.equal(det.isLive(0, 1500), true);

  // onStep は数えるたびに呼ばれ、reset で状態が消える
  const seen = [];
  const withCb = new UdonLandingDetector({ onStep: s => seen.push(s) });
  withCb.setLevel(2);
  const sig = makeSignal({ durationMs: 5000, fs: 200, pulses: stomps(5).pulses, seed: 6 });
  const found = run(withCb, 1, sig);
  assert.equal(seen.length, 5);
  assert.deepEqual(seen, found, 'onStep receives the same steps that push returns');
  assert.ok(seen.every(s => s.foot === 1 && s.peak >= 5), 'steps carry the foot and the impact strength');
  withCb.reset();
  assert.equal(withCb.isLive(1, 5000), false, 'reset clears both feet');
}

// 11) おためしモード（合成データ）では UdonStepDetector の判定をそのまま使う
{
  const pulses = Array.from({ length: 10 }, (_, i) => ({ t: 1000 + i * 600, amp: 1.5, widthMs: 120, axis: UP }));
  const sig = makeSignal({ durationMs: 8000, fs: 100, pulses, seed: 12 });
  const base = new UdonStepDetector();
  base.setLevel(2);
  const expected = run(base, 0, sig).length;
  const det = landing(2);
  det.setPassthrough(true);
  assert.equal(run(det, 0, sig).length, expected, 'passthrough counts the same as UdonStepDetector');
  assert.ok(expected >= 8, 'the synthetic demo steps are counted');
  det.setPassthrough(false);
  det.reset();
  assert.equal(run(det, 0, sig).length, 0, 'the same weak demo steps have no landing impact');
}

// 12) とてもやさしい・ふわふわ（じどう調整で近くなったときも）は、UdonStepDetector とまったく同じに数える。
//     ふつうに戻すと、また着地で数える
{
  const pulses = Array.from({ length: 12 }, (_, i) => ({ t: 1000 + i * 700, amp: 0.6, widthMs: 150, axis: UP }));
  const sig = makeSignal({ durationMs: 10000, fs: 200, pulses, seed: 21 });
  for (const lv of [4, 5]) {
    const base = new UdonStepDetector();
    base.setLevel(lv);
    const expected = run(base, 0, sig, { packet: 4 });
    const det = landing(lv);
    const got = run(det, 0, sig, { packet: 4 });
    assert.ok(expected.length >= 10, `UdonStepDetector counts gentle steps at level ${lv} (${expected.length})`);
    assert.deepEqual(got.map(s => s.t), expected.map(s => s.t), `level ${lv} counts exactly like UdonStepDetector`);
  }
  const auto = new UdonLandingDetector();
  auto.setThreshold(0.12);
  const base = new UdonStepDetector();
  base.setThreshold(0.12);
  assert.equal(run(auto, 0, sig, { packet: 4 }).length, run(base, 0, sig, { packet: 4 }).length, 'auto threshold near "feather" counts like UdonStepDetector');

  const back = landing(4);
  back.setLevel(2);
  assert.equal(run(back, 0, sig, { packet: 4 }).length, 0, 'back on "normal", gentle steps without an impact are not counted');
}

console.log('udon-landing-detector.test.js passed');
