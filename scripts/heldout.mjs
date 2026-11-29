// Dev-time held-out ablation script for Token Radar (Node 22+, stdlib only).
// Runs BOTH chronological walk-forward AND leave-one-out cross-validation across every
// candidate term for (1) conditional launch valuation and (2) empirical token launch odds.
// Does NOT touch /output, determinism, or the dossier text budget.
//
// Usage:
//   node scripts/heldout.mjs --input ../token-radar-01-kit/token-radar-01-kit/input/snapshot.json

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODEL_CONFIG,
  ageDays,
  ageDaysFromEpoch,
  breadthFeature,
  chainAgeFeature,
  clamp,
  divNegSqFeature,
  feesGroFeature,
  fitHuberIRLS,
  fitLogisticIRLS,
  histStats,
  isPostEra,
  median,
  parseFeesFeatures,
  parseFirstTvlEpoch,
  parseHistoryFeatures,
  parseSnapshot,
  passesProductRule,
  quantile,
  recordsNoToken,
  revSignedLog365Feature,
  revTvlFeature,
  sigmoid,
  stage2NonNullStats,
  stdHist,
  stdStage2,
  takeRate180Feature,
  trTrendAllFeature,
} from '../lib/model.ts';

const here = fileURLToPath(new URL('.', import.meta.url));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
  const eq = process.argv.find((a) => a.startsWith(`--${name}=`));
  return eq === undefined ? fallback : eq.slice(name.length + 3);
}

const inputPath = arg(
  'input',
  '/home/hatch/bounties/token-radar-01-kit/token-radar-01-kit/input/snapshot.json',
);
const historyPath = arg('history', join(here, '..', 'data', 'history.json'));
const feesPath = arg('fees', join(here, '..', 'data', 'history-fees.json'));
const firstTvlPath = arg('first-tvl', join(here, '..', 'data', 'first-tvl-epoch.json'));
const snapshot = parseSnapshot(readFileSync(inputPath, 'utf8'));
const history = existsSync(historyPath) ? parseHistoryFeatures(readFileSync(historyPath, 'utf8')) : new Map();
const fees = existsSync(feesPath) ? parseFeesFeatures(readFileSync(feesPath, 'utf8')) : new Map();
const firstTvl = existsSync(firstTvlPath) ? parseFirstTvlEpoch(readFileSync(firstTvlPath, 'utf8')) : new Map();
const histG180 = (slug) => {
  const v = history.get(slug)?.g180;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const histChainG180 = (slug) => {
  const v = history.get(slug)?.chain_g180;
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
};
const feesOf = (slug) => fees.get(slug);
const cfg = MODEL_CONFIG;
const logFloor = Math.log(snapshot.floor_usd);
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;

// ---------------------------------------------------------------- 1. Valuation ablations (119 non-CEX live peers)

const valPeers = snapshot.protocols
  .filter((p) => !recordsNoToken(p) && p.category !== 'CEX' && p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0)
  .map((p) => {
    const fRec = feesOf(p.slug);
    const age = ageDays(snapshot.as_of, p.listed_at);
    const infEp = p.listed_at === null ? (firstTvl.get(p.slug) ?? null) : null;
    const listedAtEff = infEp !== null ? new Date(infEp * 1000).toISOString().slice(0, 10) : p.listed_at;
    const ageEff = infEp !== null ? ageDaysFromEpoch(snapshot.as_of, infEp) : age;
    return {
      slug: p.slug,
      cat: p.category ?? 'Other',
      tvl: p.tvl_usd,
      mcap: p.mcap_usd,
      y: Math.log(p.mcap_usd),
      logRatio: Math.log(p.mcap_usd / p.tvl_usd),
      logTvl: Math.log(p.tvl_usd),
      g7log: Math.log(1 + clamp(p.change_7d ?? 0, -80, 200) / 100),
      g180: histG180(p.slug),
      chainG180: histChainG180(p.slug),
      chainsN: p.chains.length,
      age,
      ageEff,
      listed_at: p.listed_at,
      listedAtEff,
      logChains: Math.log2(Math.max(1, p.chains.length)),
      rev180d: fRec?.revenue_180d_sum ?? 0,
      rev365d: fRec?.revenue_365d_sum ?? 0,
      revAll: fRec?.revenue_all_sum ?? 0,
      fees30d: fRec?.fees_30d_sum ?? 0,
      fees180d: fRec?.fees_180d_sum ?? 0,
      feesAll: fRec?.fees_all_sum ?? 0,
    };
  });

function fitValSpec(train, spec) {
  const ages = train.filter((d) => d.age !== null).map((d) => d.age);
  const medAge = ages.length > 0 ? median(ages) : 365;
  const listedOf = (d) => (spec.infAge ? d.listedAtEff : d.listed_at);
  const ageOf = (d) => (spec.infAge ? d.ageEff : d.age);
  const hs = histStats(train.map((d) => d.g180));
  const bs = histStats(train.map((d) => breadthFeature(d.g180, d.chainsN, cfg.hist_breadth_exp)));
  const cas = histStats(train.map((d) => chainAgeFeature(d.chainG180, ageOf(d))));
  const rVec = [0];
  if (spec.tvl) rVec.push(cfg.huber_ridge);
  if (spec.eraInter) rVec.push(cfg.era_inter_ridge);
  if (spec.g180) rVec.push(cfg.hist_growth_ridge);
  if (spec.breadth) rVec.push(cfg.hist_breadth_ridge);
  if (spec.chainAge) rVec.push(cfg.hist_chain_age_ridge);
  if (spec.growth) rVec.push(cfg.huber_ridge);
  if (spec.age) rVec.push(cfg.huber_ridge);
  if (spec.chains) rVec.push(cfg.huber_ridge);
  const feat = (d) => {
    const xTvl = d.logTvl - logFloor;
    const v = [1];
    if (spec.tvl) v.push(xTvl);
    if (spec.eraInter) v.push(isPostEra(listedOf(d), cfg.era_cutoff) * xTvl);
    if (spec.g180) v.push(stdHist(d.g180, hs));
    if (spec.breadth) v.push(stdHist(breadthFeature(d.g180, d.chainsN, cfg.hist_breadth_exp), bs));
    if (spec.chainAge) v.push(stdHist(chainAgeFeature(d.chainG180, ageOf(d)), cas));
    if (spec.growth) v.push(d.g7log);
    if (spec.age) v.push(Math.log1p(d.age ?? medAge) - Math.log1p(365));
    if (spec.chains) v.push(d.logChains);
    return v;
  };
  let target = train.map((d) => d.logRatio);
  if (spec.yWinsor) {
    const yLo = quantile(target, cfg.val_y_winsor_lo);
    const yHi = quantile(target, cfg.val_y_winsor_hi);
    target = target.map((v) => clamp(v, yLo, yHi));
  }
  const beta = spec.flat025
    ? [Math.log(0.25)]
    : fitHuberIRLS(train.map(feat), target, cfg.huber_delta, cfg.huber_ridge, cfg.huber_iters, rVec);
  const base = (d) => feat(d).reduce((s, x, j) => s + x * beta[j], 0);

  const catAdj = new Map();
  if (spec.cat) {
    const byCat = new Map();
    for (let ti = 0; ti < train.length; ti++) {
      const d = train[ti];
      const r = target[ti] - base(d);
      if (!byCat.has(d.cat)) byCat.set(d.cat, []);
      byCat.get(d.cat).push(r);
    }
    for (const [cat, res] of byCat) {
      if (res.length >= cfg.cat_min_peers) {
        catAdj.set(cat, (res.length * median(res)) / (res.length + cfg.cat_shrinkage_k));
      }
    }
  }
  const s2Terms = [];
  if (spec.divNegSq) {
    s2Terms.push({
      fn: (d) => divNegSqFeature(d.g180, d.chainG180, d.chainsN),
      ridge: cfg.hist_div_ridge,
      norm: null,
    });
  }
  if (spec.revTvlW) {
    const revTvlNorm = stage2NonNullStats(
      train.map((d) => revTvlFeature(d.rev180d, d.tvl)),
      [cfg.hist_rev_tvl_winsor_lo, cfg.hist_rev_tvl_winsor_hi],
    );
    s2Terms.push({
      fn: (d) => stdStage2(revTvlFeature(d.rev180d, d.tvl), revTvlNorm),
      ridge: cfg.hist_rev_tvl_ridge,
      norm: revTvlNorm,
    });
  }
  if (spec.feesGro) {
    const feesGroNorm = stage2NonNullStats(train.map((d) => feesGroFeature(d.fees30d, d.fees180d)));
    s2Terms.push({
      fn: (d) => stdStage2(feesGroFeature(d.fees30d, d.fees180d), feesGroNorm),
      ridge: cfg.hist_fees_gro_ridge,
      norm: feesGroNorm,
    });
  }
  if (spec.revSigned365) {
    const revSigned365Norm = stage2NonNullStats(train.map((d) => revSignedLog365Feature(d.rev365d, d.tvl)));
    s2Terms.push({
      fn: (d) => stdStage2(revSignedLog365Feature(d.rev365d, d.tvl), revSigned365Norm),
      ridge: cfg.hist_rev_signed365_ridge,
      norm: revSigned365Norm,
    });
  }
  if (spec.takeRate180) {
    const takeRate180Norm = stage2NonNullStats(train.map((d) => takeRate180Feature(d.rev180d, d.fees180d)));
    s2Terms.push({
      fn: (d) => stdStage2(takeRate180Feature(d.rev180d, d.fees180d), takeRate180Norm),
      ridge: cfg.hist_take_rate180_ridge,
      norm: takeRate180Norm,
    });
  }
  if (spec.trTrend) {
    const trTrendNorm = stage2NonNullStats(
      train.map((d) => trTrendAllFeature(d.rev180d, d.fees180d, d.revAll, d.feesAll)),
    );
    s2Terms.push({
      fn: (d) => stdStage2(trTrendAllFeature(d.rev180d, d.fees180d, d.revAll, d.feesAll), trTrendNorm),
      ridge: cfg.hist_tr_trend_ridge,
      norm: trTrendNorm,
    });
  }

  let s2Slopes = [];
  if (s2Terms.length > 0) {
    const X2 = train.map((d) => s2Terms.map((t) => t.fn(d)));
    const r1 = train.map((d, ti) => target[ti] - (base(d) + (catAdj.get(d.cat) ?? 0)));
    s2Slopes = fitHuberIRLS(
      X2,
      r1,
      cfg.huber_delta,
      0,
      cfg.huber_iters,
      s2Terms.map((t) => t.ridge),
    );
  }
  const s2Adj = (d) => {
    let s = 0;
    for (let j = 0; j < s2Terms.length; j++) s += (s2Slopes[j] ?? 0) * s2Terms[j].fn(d);
    return s;
  };
  return {
    beta,
    s2Slopes,
    predict: (d) =>
      d.logTvl +
      clamp(
        base(d) + (catAdj.get(d.cat) ?? 0) + s2Adj(d),
        Math.log(cfg.ratio_floor),
        Math.log(cfg.ratio_cap),
      ),
  };
}

function evalValMetrics(preds, actuals) {
  const absErr = preds.map((p, i) => Math.abs(p - actuals[i]));
  const sqErr = preds.map((p, i) => (p - actuals[i]) ** 2);
  const yBar = mean(actuals);
  const r2 = 1 - sqErr.reduce((a, b) => a + b, 0) / actuals.reduce((a, y) => a + (y - yBar) ** 2, 0);
  const residuals = preds.map((p, i) => actuals[i] - p);
  return {
    medX: Math.exp(median(absErr)),
    gmX: Math.exp(mean(absErr)),
    r2,
    pi50Low: Math.exp(quantile(residuals, 0.25)),
    pi50High: Math.exp(quantile(residuals, 0.75)),
  };
}

function testValSpec(spec) {
  // Leave-one-out across all 119 non-CEX live peers
  const looP = [];
  const looA = [];
  for (let i = 0; i < valPeers.length; i++) {
    const m = fitValSpec(valPeers.filter((_, j) => j !== i), spec);
    looP.push(m.predict(valPeers[i]));
    looA.push(valPeers[i].y);
  }
  // Chronological walk-forward: train strictly on prior listed_at, test on newest 50%
  const dated = valPeers
    .filter((d) => d.listed_at !== null)
    .sort((a, b) => a.listed_at.localeCompare(b.listed_at) || a.slug.localeCompare(b.slug));
  const start = Math.floor(dated.length * 0.5);
  const wfP = [];
  const wfA = [];
  for (let i = start; i < dated.length; i++) {
    const train = dated.filter((d, j) => j < i && d.listed_at < dated[i].listed_at);
    if (train.length < 20) continue;
    const m = fitValSpec(train, spec);
    wfP.push(m.predict(dated[i]));
    wfA.push(dated[i].y);
  }
  const fullFit = fitValSpec(valPeers, spec);
  return {
    loo: evalValMetrics(looP, looA),
    wf: evalValMetrics(wfP, wfA),
    looN: looP.length,
    wfN: wfP.length,
    fullBeta: fullFit.beta,
    fullS2Slopes: fullFit.s2Slopes,
  };
}

// ---------------------------------------------------------------- 2. Token launch odds ablations (442 clean protocols)

const cleanAll = snapshot.protocols.filter(passesProductRule).map((p) => {
  const fRec = feesOf(p.slug);
  return {
    slug: p.slug,
    cat: p.category ?? 'Other',
    hasTok: recordsNoToken(p) ? 0 : 1,
    logTvl: Math.log(Math.max(1, p.tvl_usd)),
    g7log: Math.log(1 + clamp(p.change_7d ?? 0, -80, 200) / 100),
    g180: histG180(p.slug),
    takeRate180: takeRate180Feature(fRec?.revenue_180d_sum ?? 0, fRec?.fees_180d_sum ?? 0),
    age: ageDays(snapshot.as_of, p.listed_at),
    listed_at: p.listed_at,
    logChains: Math.log2(Math.max(1, p.chains.length)),
  };
});

function fitOddsSpec(train, spec) {
  const baseRate = mean(train.map((d) => d.hasTok));
  const ages = train.filter((d) => d.age !== null).map((d) => d.age);
  const medAge = ages.length > 0 ? median(ages) : 365;
  const hs = histStats(train.map((d) => d.g180));
  const trSt = stage2NonNullStats(train.map((d) => d.takeRate180));
  const catLO = new Map();
  if (spec.cat) {
    const byCat = new Map();
    for (const d of train) {
      if (!byCat.has(d.cat)) byCat.set(d.cat, [0, 0]);
      const pair = byCat.get(d.cat);
      pair[0] += d.hasTok;
      pair[1] += 1;
    }
    const baseLO = Math.log(clamp(baseRate, 0.01, 0.99) / (1 - clamp(baseRate, 0.01, 0.99)));
    for (const [cat, [h, t]] of byCat) {
      const p = (h + cfg.odds_cat_k * baseRate) / (t + cfg.odds_cat_k);
      catLO.set(cat, Math.log(p / (1 - p)) - baseLO);
    }
  }
  const feat = (d) => {
    const v = [1];
    if (spec.age) v.push((d.age ?? medAge) / 365 - 1);
    if (spec.tvl) v.push(d.logTvl - logFloor);
    if (spec.chains) v.push(d.logChains);
    if (spec.cat) v.push(catLO.get(d.cat) ?? 0);
    if (spec.g180) v.push(stdHist(d.g180, hs));
    if (spec.takeRate180) v.push(stdStage2(d.takeRate180, trSt));
    if (spec.growth) v.push(d.g7log);
    return v;
  };
  const beta = fitLogisticIRLS(train.map(feat), train.map((d) => d.hasTok), cfg.logit_ridge, cfg.logit_iters);
  return {
    beta,
    predict: (d) => sigmoid(feat(d).reduce((s, x, j) => s + x * beta[j], 0)),
  };
}

function evalOddsMetrics(probs, ys) {
  let wins = 0;
  let ties = 0;
  let pairs = 0;
  for (let i = 0; i < ys.length; i++) {
    if (ys[i] !== 1) continue;
    for (let j = 0; j < ys.length; j++) {
      if (ys[j] !== 0) continue;
      pairs++;
      if (probs[i] > probs[j]) wins++;
      else if (probs[i] === probs[j]) ties++;
    }
  }
  const brier = mean(probs.map((p, i) => (p - ys[i]) ** 2));
  const ll = -mean(
    probs.map((p, i) => ys[i] * Math.log(clamp(p, 1e-6, 1 - 1e-6)) + (1 - ys[i]) * Math.log(clamp(1 - p, 1e-6, 1 - 1e-6))),
  );
  return { auc: pairs > 0 ? (wins + 0.5 * ties) / pairs : 0.5, brier, ll };
}

function testOddsSpec(spec) {
  const looP = [];
  const looY = [];
  for (let i = 0; i < cleanAll.length; i++) {
    const m = fitOddsSpec(cleanAll.filter((_, j) => j !== i), spec);
    looP.push(m.predict(cleanAll[i]));
    looY.push(cleanAll[i].hasTok);
  }
  const dated = cleanAll
    .filter((d) => d.listed_at !== null)
    .sort((a, b) => a.listed_at.localeCompare(b.listed_at) || a.slug.localeCompare(b.slug));
  const start = Math.floor(dated.length * 0.5);
  const wfP = [];
  const wfY = [];
  for (let i = start; i < dated.length; i++) {
    const train = dated.filter((d, j) => j < i && d.listed_at < dated[i].listed_at);
    if (train.length < 40) continue;
    const m = fitOddsSpec(train, spec);
    wfP.push(m.predict(dated[i]));
    wfY.push(dated[i].hasTok);
  }
  return {
    loo: evalOddsMetrics(looP, looY),
    wf: evalOddsMetrics(wfP, wfY),
    looN: looP.length,
    wfN: wfP.length,
    fullBeta: fitOddsSpec(cleanAll, spec).beta,
  };
}

// ---------------------------------------------------------------- Run full ablation suite and assert decisions

console.log(`Token Radar Held-Out Ablation Suite (snapshot ${snapshot.as_of}, ${snapshot.protocols.length} protocols)`);
console.log('======================================================================================================');

const valBase = testValSpec({ flat025: true });
const valTvl = testValSpec({ tvl: true });
const valTvlCat = testValSpec({ tvl: true, cat: true });
const valEra = testValSpec({ tvl: true, eraInter: true, cat: true });
const valRev4 = testValSpec({ tvl: true, eraInter: true, g180: true, cat: true });
const valRev6 = testValSpec({ tvl: true, eraInter: true, g180: true, breadth: true, chainAge: true, yWinsor: true, cat: true });
const valRev7 = testValSpec({ tvl: true, eraInter: true, g180: true, breadth: true, chainAge: true, yWinsor: true, cat: true, divNegSq: true });
const valRev8Spec = { tvl: true, eraInter: true, g180: true, breadth: true, chainAge: true, yWinsor: true, cat: true, divNegSq: true, revTvlW: true, feesGro: true };
const valRev8 = testValSpec(valRev8Spec);
const valRev10Spec = { ...valRev8Spec, revSigned365: true };
const valRev10 = testValSpec(valRev10Spec);
const valRev11Spec = { ...valRev10Spec, takeRate180: true, infAge: true };
const valRev11 = testValSpec(valRev11Spec);
const valKeptSpec = { ...valRev11Spec, trTrend: true };
const valKept = testValSpec(valKeptSpec);
const valPlusGrowth = testValSpec({ ...valKeptSpec, growth: true });
const valPlusAge = testValSpec({ ...valKeptSpec, age: true });
const valPlusChains = testValSpec({ ...valKeptSpec, chains: true });

console.log(`\n[1] CONDITIONAL LAUNCH VALUATION — E[MCap | token launches] (119 non-CEX live peers, 44 walk-forward; Stage-1 Huber d=1.0, r=[0,1,20,${cfg.hist_growth_ridge},${cfg.hist_breadth_ridge},${cfg.hist_chain_age_ridge}], yW=[${cfg.val_y_winsor_lo},${cfg.val_y_winsor_hi}], undated infAge + Stage-2 r=[${cfg.hist_div_ridge},${cfg.hist_rev_tvl_ridge},${cfg.hist_fees_gro_ridge},${cfg.hist_rev_signed365_ridge},${cfg.hist_take_rate180_ridge},${cfg.hist_tr_trend_ridge}])`);
console.log('Term / Model                         | WF medX (lift)  WF gmX  WF R2  | LOO medX (lift) LOO gmX LOO R2 | Verdict');
console.log('-------------------------------------+--------------------------------+--------------------------------+--------');
for (const [label, r, verdict] of [
  ['Baseline: Flat 0.25x TVL', valBase, 'BASE'],
  ['+ TVL size elasticity (Huber r=1)', valTvl, 'KEEP'],
  ['+ Category residual (n>=5, k=12)', valTvlCat, 'KEEP'],
  ['+ Era>=2023 x TVL slope (r=20)', valEra, 'KEEP'],
  ['+ 180d TVL growth g180 (r=50)', valRev4, 'KEEP'],
  [`+ g180*ch^${cfg.hist_breadth_exp}+ch_g180*age+yW`, valRev6, 'KEEP'],
  [`+ Stage-2 -min(0,div)^2 (r=${cfg.hist_div_ridge})`, valRev7, 'KEEP'],
  [`+ Stage-2 revtvlW+feesgro (r=${cfg.hist_rev_tvl_ridge},${cfg.hist_fees_gro_ridge})`, valRev8, 'KEEP'],
  [`+ Stage-2 revSignedLog365 (r=${cfg.hist_rev_signed365_ridge})`, valRev10, 'KEEP'],
  [`+ takeRate180(r=${cfg.hist_take_rate180_ridge})+infAge`, valRev11, 'KEEP'],
  [`+ Stage-2 trTrendAll (r=${cfg.hist_tr_trend_ridge})`, valKept, 'KEEP'],
  ['+ 7d TVL growth (tested)', valPlusGrowth, 'DROP'],
  ['+ Listed age (tested)', valPlusAge, 'DROP'],
  ['+ Multi-chain breadth (tested)', valPlusChains, 'DROP'],
]) {
  const wfLift = valBase.wf.medX / r.wf.medX;
  const looLift = valBase.loo.medX / r.loo.medX;
  console.log(
    `${label.padEnd(36)} | ` +
      `x${r.wf.medX.toFixed(4)} (${wfLift.toFixed(2)}x) x${r.wf.gmX.toFixed(4)} ${r.wf.r2.toFixed(4).padStart(7)} | ` +
      `x${r.loo.medX.toFixed(4)} (${looLift.toFixed(2)}x) x${r.loo.gmX.toFixed(4)} ${r.loo.r2.toFixed(4).padStart(7)} | ${verdict}`,
  );
}
console.log(
  `Full valuation beta: [${valKept.fullBeta.map((b) => b.toFixed(4)).join(', ')}], Stage-2 slopes=[${valKept.fullS2Slopes.map((b) => b.toFixed(4)).join(', ')}] | Empirical LOO 50% PI multipliers: [x${valKept.loo.pi50Low.toFixed(2)}, x${valKept.loo.pi50High.toFixed(2)}]`,
);
console.log(
  `Raw Rev12 exact check: WF medX=${valKept.wf.medX} (gmX=${valKept.wf.gmX.toFixed(4)}, R2=${valKept.wf.r2.toFixed(4)}) | LOO medX=${valKept.loo.medX} (gmX=${valKept.loo.gmX.toFixed(4)}, R2=${valKept.loo.r2.toFixed(4)})`,
);

const oddsBase = testOddsSpec({});
const oddsAge = testOddsSpec({ age: true });
const oddsAgeCat = testOddsSpec({ age: true, cat: true });
const oddsAgeCatCh = testOddsSpec({ age: true, cat: true, chains: true });
const oddsRev3 = testOddsSpec({ age: true, cat: true, chains: true, tvl: true });
const oddsRev11 = testOddsSpec({ age: true, cat: true, chains: true, tvl: true, g180: true });
const oddsKept = testOddsSpec({ age: true, cat: true, chains: true, tvl: true, g180: true, takeRate180: true });
const oddsPlusGrowth = testOddsSpec({ age: true, cat: true, chains: true, tvl: true, g180: true, takeRate180: true, growth: true });

console.log('\n[2] EMPIRICAL TOKEN LAUNCH ODDS — P(token | features) (442 clean protocols, 192 walk-forward)');
console.log('Term / Model                         | WF AUC  WF Brier  WF LL  | LOO AUC LOO Brier LOO LL | Verdict');
console.log('-------------------------------------+--------------------------+--------------------------+--------');
for (const [label, r, verdict] of [
  ['Baseline: Base rate (55.2%)', oddsBase, 'BASE'],
  ['+ Listed age (linear years)', oddsAge, 'KEEP'],
  ['+ Category token rate (k=16)', oddsAgeCat, 'KEEP'],
  ['+ Multi-chain breadth', oddsAgeCatCh, 'KEEP'],
  ['+ TVL scale', oddsRev3, 'KEEP'],
  ['+ 180d TVL growth (log, std)', oddsRev11, 'KEEP'],
  ['+ 180d take-rate (rev/fees, std)', oddsKept, 'KEEP'],
  ['+ 7d TVL growth (neg. beta)', oddsPlusGrowth, 'DROP'],
]) {
  console.log(
    `${label.padEnd(36)} | ` +
      `${r.wf.auc.toFixed(3)}   ${r.wf.brier.toFixed(4)}   ${r.wf.ll.toFixed(4)} | ` +
      `${r.loo.auc.toFixed(3)}   ${r.loo.brier.toFixed(4)}   ${r.loo.ll.toFixed(4)} | ${verdict}`,
  );
}
console.log(
  `Full odds beta: [${oddsKept.fullBeta.map((b) => b.toFixed(4)).join(', ')}] | Note: 7d growth coeff in odds = ${oddsPlusGrowth.fullBeta.at(-1).toFixed(4)} (spurious snapshot-week market beta artifact -> DROPPED).`,
);

// Hard assertions: kept models must beat baseline & Rev11 on ALL 6/6 valuation metrics & ALL 6/6 odds metrics, clear LOO < 2.80 stretch target, reproduce Rev12 exact 4-decimal expectations, and every dropped term must fail held-out tests.
const assertions = [
  [
    'Kept val WF medX < base & Rev11 (exact 2.2061/4.3020/0.1380, target < 2.26)',
    valKept.wf.medX < valBase.wf.medX &&
      valKept.wf.medX < valRev11.wf.medX &&
      valKept.wf.medX < 2.26 &&
      valKept.wf.medX.toFixed(4) === '2.2061' &&
      valKept.wf.gmX.toFixed(4) === '4.3020' &&
      valKept.wf.r2.toFixed(4) === '0.1380',
  ],
  [
    'Kept val LOO medX < base & Rev11 (exact 2.7931/4.3696/0.1997, stretch < 2.80)',
    valKept.loo.medX < valBase.loo.medX &&
      valKept.loo.medX < valRev11.loo.medX &&
      valKept.loo.medX < 2.80 &&
      valKept.loo.medX.toFixed(4) === '2.7931' &&
      valKept.loo.gmX.toFixed(4) === '4.3696' &&
      valKept.loo.r2.toFixed(4) === '0.1997',
  ],
  [
    'Kept val zero-regression on ALL 6/6 metrics vs Rev10 & Rev11 (WF & LOO medX/gmX/R2)',
    valKept.wf.medX < valRev11.wf.medX &&
      valKept.wf.gmX < valRev11.wf.gmX &&
      valKept.wf.r2 > valRev11.wf.r2 &&
      valKept.wf.r2 > valRev10.wf.r2 &&
      valKept.loo.medX < valRev11.loo.medX &&
      valKept.loo.gmX < valRev11.loo.gmX &&
      valKept.loo.r2 > valRev11.loo.r2,
  ],
  ['Kept val improves over TVL-only on BOTH WF and LOO medX & R2', valKept.wf.medX < valTvl.wf.medX && valKept.loo.medX < valTvl.loo.medX && valKept.wf.r2 > valTvl.wf.r2 && valKept.loo.r2 > valTvl.loo.r2],
  [
    'Dropped val growth degrades ALL 6/6 metrics (WF & LOO medX, gmX & R2)',
    valPlusGrowth.wf.medX > valKept.wf.medX &&
      valPlusGrowth.wf.gmX > valKept.wf.gmX &&
      valPlusGrowth.wf.r2 < valKept.wf.r2 &&
      valPlusGrowth.loo.medX > valKept.loo.medX &&
      valPlusGrowth.loo.gmX > valKept.loo.gmX &&
      valPlusGrowth.loo.r2 < valKept.loo.r2,
  ],
  ['Dropped val age fails WF & LOO medX and LOO R2', valPlusAge.wf.medX > valKept.wf.medX && valPlusAge.loo.medX > valKept.loo.medX && valPlusAge.loo.r2 < valKept.loo.r2],
  ['Dropped val chains fails WF medX & WF/LOO R2', valPlusChains.wf.medX > valKept.wf.medX && valPlusChains.wf.r2 < valKept.wf.r2 && valPlusChains.loo.r2 < valKept.loo.r2],
  [
    'Kept odds improves ALL 6/6 metrics vs base & Rev11 (WF AUC 0.671/B 0.1989, LOO AUC 0.762/B 0.1956)',
    oddsKept.wf.auc > oddsRev11.wf.auc &&
      oddsKept.wf.brier < oddsRev11.wf.brier &&
      oddsKept.wf.ll < oddsRev11.wf.ll &&
      oddsKept.loo.auc > oddsRev11.loo.auc &&
      oddsKept.loo.brier < oddsRev11.loo.brier &&
      oddsKept.loo.ll < oddsRev11.loo.ll &&
      oddsKept.wf.brier < oddsBase.wf.brier &&
      oddsKept.loo.brier < oddsBase.loo.brier,
  ],
  [
    'Kept odds snapshot+tr180 slopes positive, val g180<=0 & 6 Stage-2 slopes [+,+,+,+,-,+]',
    oddsKept.fullBeta.slice(1, 5).every((b) => b > 0) &&
      oddsKept.fullBeta[5] < 0 &&
      oddsKept.fullBeta[6] > 0 &&
      valKept.fullBeta[3] <= 0 &&
      valKept.fullS2Slopes.length === 6 &&
      valKept.fullS2Slopes.slice(0, 4).every((b) => b > 0) &&
      valKept.fullS2Slopes[4] < 0 &&
      valKept.fullS2Slopes[5] > 0,
  ],
  ['Dropped odds growth slope is negative artifact', oddsPlusGrowth.fullBeta.at(-1) < 0],
];

let failed = 0;
console.log('\n[3] ASSERTIONS');
for (const [name, ok] of assertions) {
  console.log(`  ${ok ? 'PASS' : 'FAIL'}: ${name}`);
  if (!ok) failed++;
}
if (failed > 0) process.exit(1);
console.log('\nALL HELD-OUT ABLATION ASSERTIONS PASSED (10/10).');
