import {
  VIEW_IDS,
  isNum,
  toNum,
  fmt,
  fmtSigned,
  escapeHtml,
  dist2D,
  projectPointToLine,
  sanitizeFilenamePart,
  getViewIdForTooth,
  downloadCanvasPng
} from './utils.js?v=7';

import { getState, showToast } from './app.js?v=7';

const UPPER_66_FDI = ['16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26'];
const LOWER_66_FDI = ['46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36'];
const UPPER_55_FDI = ['15', '14', '13', '12', '11', '21', '22', '23', '24', '25'];
const LOWER_55_FDI = ['45', '44', '43', '42', '41', '31', '32', '33', '34', '35'];
const UPPER_33_FDI = ['13', '12', '11', '21', '22', '23'];
const LOWER_33_FDI = ['43', '42', '41', '31', '32', '33'];
const UPPER_4I_FDI = ['12', '11', '21', '22'];
const LOWER_4I_FDI = ['42', '41', '31', '32'];

const TOOTH_ROWS = [
  { key: 'U1', label: '상악 중절치(1)', r: '11', l: '21' },
  { key: 'U2', label: '상악 측절치(2)', r: '12', l: '22' },
  { key: 'U3', label: '상악 견치(3)', r: '13', l: '23' },
  { key: 'U4', label: '상악 제1소구치(4)', r: '14', l: '24' },
  { key: 'U5', label: '상악 제2소구치(5)', r: '15', l: '25' },
  { key: 'U6', label: '상악 제1대구치(6)', r: '16', l: '26' },
  { key: 'L1', label: '하악 중절치(1)', r: '41', l: '31' },
  { key: 'L2', label: '하악 측절치(2)', r: '42', l: '32' },
  { key: 'L3', label: '하악 견치(3)', r: '43', l: '33' },
  { key: 'L4', label: '하악 제1소구치(4)', r: '44', l: '34' },
  { key: 'L5', label: '하악 제2소구치(5)', r: '45', l: '35' },
  { key: 'L6', label: '하악 제1대구치(6)', r: '46', l: '36' }
];

const MIXED_METHOD_LABELS = {
  seo2009: 'Seo (2009)',
  moon2006_t75: 'Moon 75% (2006)',
  tanakaJohnston: 'Tanaka & Johnston',
  moyers75: 'Moyers 75%'
};

let activeSubTab = 'ald';
let lastSyncedDentition = null;
let lastSyncedGender = null;

/* ==========================================================================
   공통 수치 추출 및 정규화 헬퍼
   ========================================================================== */
function normalizeMidlineDirection(dir) {
  if (dir === '우측(R)') return '하악 우측(R)';
  if (dir === '좌측(L)') return '하악 좌측(L)';
  return dir || '';
}

function getToothNormKey(fdi) {
  const s = String(fdi);
  if (s.length !== 2) return null;
  const q = s[0];
  const n = s[1];
  if (q === '1' || q === '2') return `U${n}`;
  if (q === '3' || q === '4') return `L${n}`;
  return null;
}

function getMmPerPx(stateObj, viewId) {
  const views = stateObj?.views || stateObj?.viewsMeta || {};
  const v = views[viewId];
  const val = v && v.calibration ? toNum(v.calibration.mmPerPx) : null;
  return val && val > 0 ? val : null;
}

function sanitizeAnalysisOptions(rawOptions = {}) {
  const opts = {
    toothNormRef: 'lee2004',
    boltonNormRef: 'bolton1958',
    boltonAnteriorCause: 'auto',
    boltonOverallCause: 'auto',
    applyCosToAld: false,
    preferredMixedMethod: 'seo2009',
    ...(rawOptions || {})
  };

  // 개별 치아 크기 기준: Lee 2004 단일 고정
  opts.toothNormRef = 'lee2004';

  // 볼턴 기준: Bolton 1958 / Lee 2004 2종 (구 kim2001 저장값은 lee2004로 보정)
  if (opts.boltonNormRef === 'kim2001') {
    opts.boltonNormRef = 'lee2004';
  } else if (opts.boltonNormRef !== 'bolton1958' && opts.boltonNormRef !== 'lee2004') {
    opts.boltonNormRef = 'bolton1958';
  }

  // 혼합치열 예측법: 4종 외 제거된 값(kim2001, moon2006_reg, radiographic 등)은 seo2009로 안전 보정
  if (!MIXED_METHOD_LABELS[opts.preferredMixedMethod]) {
    opts.preferredMixedMethod = 'seo2009';
  }

  return opts;
}

export function getToothWidthMm(measurements, fdi, stateObj = null) {
  if (!measurements || !measurements.teeth) return null;
  const entry = measurements.teeth[String(fdi)];
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'number') return isNum(entry) ? entry : null;

  if (entry.status === 'missing' || entry.status === 'unerupted') {
    return null;
  }

  const direct = toNum(entry.widthMm ?? entry.mm ?? entry.value ?? entry.lengthMm);
  if (direct !== null) return direct;

  if (entry.p1 && entry.p2 && stateObj) {
    const viewId = entry.viewId || getViewIdForTooth(fdi);
    const mmPerPx = viewId ? getMmPerPx(stateObj, viewId) : null;
    if (mmPerPx) {
      return dist2D(entry.p1, entry.p2) * mmPerPx;
    }
  }
  return null;
}

function extractNumericField(item, stateObj = null, fallbackViewId = null, projectionAxis = null) {
  if (item === null || item === undefined) return null;
  if (typeof item === 'number') return isNum(item) ? item : null;

  const direct = toNum(item.lengthMm ?? item.widthMm ?? item.depthMm ?? item.mm ?? item.value);
  if (direct !== null) return direct;

  if (item.p1 && item.p2 && stateObj) {
    const viewId = item.viewId || fallbackViewId;
    const mmPerPx = viewId ? getMmPerPx(stateObj, viewId) : null;
    if (!mmPerPx) return null;

    if (item.p3) {
      return projectPointToLine(item.p3, item.p1, item.p2).dist * mmPerPx;
    }
    if (projectionAxis === 'y') {
      return Math.abs(item.p2.y - item.p1.y) * mmPerPx;
    }
    if (projectionAxis === 'x') {
      return Math.abs(item.p2.x - item.p1.x) * mmPerPx;
    }
    return dist2D(item.p1, item.p2) * mmPerPx;
  }
  return null;
}

export function getAvailableSpace(measurements, arch, stateObj = null) {
  const viewId = arch === 'upper' ? VIEW_IDS.UPPER_OCCLUSAL : VIEW_IDS.LOWER_OCCLUSAL;
  const shortPrefix = arch === 'upper' ? 'U' : 'L';
  const availRoot = measurements?.availableSpace || {};
  const src = availRoot[arch] || {};
  const keys = ['R53', 'R21', 'L12', 'L35'];
  const segs = {};
  let sum = 0;
  let count = 0;

  keys.forEach((k) => {
    const raw = src[k] ?? availRoot[`${shortPrefix}_${k}`] ?? availRoot[`${arch}_${k}`];
    const val = extractNumericField(raw, stateObj, viewId);
    segs[k] = val;
    if (isNum(val)) {
      sum += val;
      count += 1;
    }
  });

  const totalOverride = toNum(src.totalMm ?? src.total);
  const total = count === 4 ? sum : totalOverride !== null ? totalOverride : null;
  return { segs, total, count };
}

export function getCosValueMm(measurements) {
  const cos = measurements?.cos;
  if (!cos || typeof cos !== 'object') return null;

  const direct = toNum(cos.calculatedCosMm ?? cos.cosMm ?? cos.flatteningSpaceMm);
  if (direct !== null) return direct;

  const rDepth = toNum(cos.rightDepthMm ?? cos.right?.depthMm ?? cos.right?.mm);
  const lDepth = toNum(cos.leftDepthMm ?? cos.left?.depthMm ?? cos.left?.mm);
  if (rDepth !== null && lDepth !== null) {
    return (rDepth + lDepth) / 2 + 0.5;
  }
  const singleDepth = toNum(cos.depthMm ?? cos.maxDepthMm ?? cos.mm ?? rDepth ?? lDepth);
  return singleDepth !== null ? singleDepth + 0.5 : null;
}

function getArchParams(measurements, arch, stateObj = null) {
  const viewId = arch === 'upper' ? VIEW_IDS.UPPER_OCCLUSAL : VIEW_IDS.LOWER_OCCLUSAL;
  const src = measurements?.arch?.[arch] || {};
  return {
    width33: extractNumericField(src.width33 ?? src.intercanine ?? src.w33, stateObj, viewId),
    width66: extractNumericField(src.width66 ?? src.intermolar ?? src.w66, stateObj, viewId),
    depth: extractNumericField(src.depth ?? src.length ?? src.archLength ?? src.archDepth, stateObj, viewId),
    form: src.form || src.archForm || '-'
  };
}

function getOcclusionParams(measurements, stateObj = null) {
  const occ = measurements?.occlusion || {};

  // Overbite: manualMm 우선, 없으면 수직 투영 계측값
  const obObj = occ.overbite ?? occ.ob ?? occ.front?.overbite;
  const obManual = obObj && typeof obObj === 'object' ? toNum(obObj.manualMm) : null;
  const overbite =
    obManual !== null
      ? obManual
      : extractNumericField(obObj, stateObj, VIEW_IDS.FRONTAL, 'y');

  // Overjet: manualMm 우선, 없으면 수평 투영 계측값
  const ojObj = occ.overjet ?? occ.oj ?? occ.right?.overjet ?? occ.left?.overjet;
  const ojManual = ojObj && typeof ojObj === 'object' ? toNum(ojObj.manualMm) : null;
  const overjet =
    ojManual !== null
      ? ojManual
      : extractNumericField(ojObj, stateObj, VIEW_IDS.RIGHT_BUCCAL, 'x');

  // Midline: 상악 기준 하악 좌/우 편위 표준화
  const mlObj = occ.midline;
  const mlManual = mlObj && typeof mlObj === 'object' ? toNum(mlObj.manualMm) : null;
  const mlMeasured =
    mlObj && typeof mlObj === 'object'
      ? extractNumericField(mlObj, stateObj, VIEW_IDS.FRONTAL, 'x')
      : toNum(mlObj);
  const mlVal = mlManual !== null ? mlManual : mlMeasured;
  const mlDir = mlObj && typeof mlObj === 'object' ? normalizeMidlineDirection(mlObj.direction) : '';

  let midline = '-';
  if (mlDir === '일치') {
    midline = '일치 (0.0 mm)';
  } else if (mlDir) {
    midline = mlVal !== null ? `${mlDir} ${mlVal.toFixed(1)} mm` : mlDir;
  } else if (mlVal !== null) {
    midline = mlVal === 0 ? '일치 (0.0 mm)' : `${mlVal.toFixed(1)} mm`;
  } else if (occ.midlineText) {
    midline = normalizeMidlineDirection(occ.midlineText);
  } else if (mlObj && typeof mlObj === 'object' && mlObj.label) {
    midline = normalizeMidlineDirection(mlObj.label);
  } else if (typeof mlObj === 'string' && mlObj.trim()) {
    midline = normalizeMidlineDirection(mlObj.trim());
  }

  return {
    overbite,
    overjet,
    midline,
    keyRight: occ.keyRight ?? occ.molarRight ?? occ.angleRight ?? occ.right?.molarKey ?? '-',
    keyLeft: occ.keyLeft ?? occ.molarLeft ?? occ.angleLeft ?? occ.left?.molarKey ?? '-',
    canineKeyRight: occ.canineKeyRight ?? occ.right?.canineKey ?? '-',
    canineKeyLeft: occ.canineKeyLeft ?? occ.left?.canineKey ?? '-'
  };
}

function sumTeethList(measurements, fdiList, stateObj = null) {
  let sum = 0;
  const missing = [];
  fdiList.forEach((fdi) => {
    const w = getToothWidthMm(measurements, fdi, stateObj);
    if (isNum(w)) {
      sum += w;
    } else {
      missing.push(fdi);
    }
  });
  return {
    sum: missing.length === 0 ? sum : null,
    partialSum: sum,
    missing
  };
}

/* ==========================================================================
   선형 회귀 및 테이블 선형 보간 유틸
   ========================================================================== */
function evalLinearRegression(reg, x) {
  if (!reg || !isNum(x)) return null;
  const a = toNum(reg.a);
  const b = toNum(reg.b);
  if (a === null || b === null) return null;
  return a + b * x;
}

function interpolateTable(liArr, valArr, x) {
  if (!Array.isArray(liArr) || !Array.isArray(valArr) || liArr.length !== valArr.length || liArr.length === 0 || !isNum(x)) {
    return { value: null, outOfRange: false };
  }
  const minX = liArr[0];
  const maxX = liArr[liArr.length - 1];
  const outOfRange = x < minX || x > maxX;

  if (x <= minX) return { value: valArr[0], outOfRange };
  if (x >= maxX) return { value: valArr[valArr.length - 1], outOfRange };

  for (let i = 0; i < liArr.length - 1; i++) {
    const x0 = liArr[i];
    const x1 = liArr[i + 1];
    if (x >= x0 && x <= x1) {
      const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
      return { value: valArr[i] + t * (valArr[i + 1] - valArr[i]), outOfRange: false };
    }
  }
  return { value: null, outOfRange };
}

function getZScoreClass(z) {
  if (!isNum(z)) return 'z-ok';
  const abs = Math.abs(z);
  if (abs > 2) return 'z-danger';
  if (abs > 1) return 'z-warn';
  return 'z-ok';
}

function getAldVerdict(v) {
  if (!isNum(v)) return '-';
  if (v < 0) return 'Crowding';
  if (v > 0) return 'Spacing';
  return 'Ideal';
}

/* ==========================================================================
   볼턴 ±1 SD 판정 및 반자동 원인 악궁 판별 엔진
   ========================================================================== */
function computeSegmentZStats(measurements, fdiList, toothNormTable, stateObj) {
  const items = [];
  let sumZ = 0;
  let maxAbsZ = 0;
  let maxItem = null;

  fdiList.forEach((fdi) => {
    const w = getToothWidthMm(measurements, fdi, stateObj);
    const normKey = getToothNormKey(fdi);
    const norm = normKey ? toothNormTable[normKey] : null;
    const mean = norm ? toNum(norm.mean) : null;
    const sd = norm ? toNum(norm.sd) : null;
    if (isNum(w) && isNum(mean) && isNum(sd) && sd > 0) {
      const z = (w - mean) / sd;
      const absZ = Math.abs(z);
      const entry = { fdi, z, absZ };
      items.push(entry);
      sumZ += z;
      if (absZ > maxAbsZ) {
        maxAbsZ = absZ;
        maxItem = entry;
      }
    }
  });

  return {
    count: items.length,
    meanZ: items.length > 0 ? sumZ / items.length : null,
    maxAbsZ,
    maxItem,
    outliers: items.filter((it) => it.absZ >= 1.5).sort((a, b) => b.absZ - a.absZ)
  };
}

function formatArchDelta(archLabel, deltaMm) {
  if (!isNum(deltaMm)) return '-';
  if (deltaMm > 0) return `${archLabel} 과잉 +${deltaMm.toFixed(2)} mm`;
  if (deltaMm < 0) return `${archLabel} 부족 ${deltaMm.toFixed(2)} mm`;
  return `${archLabel} 정상 0.00 mm`;
}

function formatArchDeltaCompact(archLabel, deltaMm) {
  if (!isNum(deltaMm)) return `${archLabel} 원인`;
  if (deltaMm > 0) return `${archLabel} 원인: ${archLabel} 과잉 +${deltaMm.toFixed(2)}mm`;
  if (deltaMm < 0) return `${archLabel} 원인: ${archLabel} 부족 ${deltaMm.toFixed(2)}mm`;
  return `${archLabel} 원인: 0.00mm`;
}

function evaluateBoltonIndex({
  maxSum,
  mandSum,
  normObj,
  upperFdiList,
  lowerFdiList,
  toothNormTable,
  measurements,
  stateObj,
  userChoice
}) {
  const normalizedChoice =
    userChoice === 'upper' || userChoice === 'lower' ? userChoice : 'auto';

  if (!isNum(maxSum) || !isNum(mandSum) || maxSum <= 0) {
    return {
      ratio: null,
      z: null,
      status: 'incomplete',
      isAbnormal: false,
      maxDeltaMm: null,
      mandDeltaMm: null,
      maxLabel: '-',
      mandLabel: '-',
      maxBtnLabel: '상악 원인',
      mandBtnLabel: '하악 원인',
      meanZUpper: null,
      meanZLower: null,
      zDiff: null,
      recommendedArch: null,
      causeStatus: 'none',
      hasCancellation: false,
      evidenceOutliers: [],
      userChoice: normalizedChoice,
      resolvedText: '-',
      resolvedDeltaMm: null,
      severityClass: 'z-ok',
      excessArch: null,
      excessMm: null
    };
  }

  const ratio = (mandSum / maxSum) * 100;
  const r0 = toNum(normObj?.mean);
  const sd = toNum(normObj?.sd);
  const z = isNum(r0) && isNum(sd) && sd > 0 ? (ratio - r0) / sd : null;

  const maxDeltaMm = isNum(r0) && r0 > 0 ? maxSum - mandSum / (r0 / 100) : null;
  const mandDeltaMm = isNum(r0) && r0 > 0 ? mandSum - (maxSum * r0) / 100 : null;
  const maxLabel = formatArchDelta('상악', maxDeltaMm);
  const mandLabel = formatArchDelta('하악', mandDeltaMm);
  const maxBtnLabel = formatArchDeltaCompact('상악', maxDeltaMm);
  const mandBtnLabel = formatArchDeltaCompact('하악', mandDeltaMm);

  const isAbnormal = isNum(z) && Math.abs(z) > 1;
  const status = isNum(z) ? (isAbnormal ? 'abnormal' : 'normal') : 'unknown';

  let excessArch = null;
  let excessMm = null;
  if (isNum(r0) && r0 > 0) {
    if (ratio > r0) {
      excessArch = '하악 과잉';
      excessMm = mandDeltaMm;
    } else if (ratio < r0) {
      excessArch = '상악 과잉';
      excessMm = maxDeltaMm;
    } else {
      excessArch = '정상 균형';
      excessMm = 0;
    }
  }

  let meanZUpper = null;
  let meanZLower = null;
  let zDiff = null;
  let recommendedArch = null;
  let causeStatus = 'normal';
  let hasCancellation = false;
  let evidenceOutliers = [];

  if (isAbnormal && isNum(r0)) {
    const upperStats = computeSegmentZStats(measurements, upperFdiList, toothNormTable, stateObj);
    const lowerStats = computeSegmentZStats(measurements, lowerFdiList, toothNormTable, stateObj);
    meanZUpper = upperStats.meanZ;
    meanZLower = lowerStats.meanZ;

    const combinedOutliers = [...upperStats.outliers, ...lowerStats.outliers].sort(
      (a, b) => b.absZ - a.absZ
    );
    if (combinedOutliers.length > 0) {
      evidenceOutliers = combinedOutliers.slice(0, 4);
    } else {
      const fallbackMax = [upperStats.maxItem, lowerStats.maxItem]
        .filter(Boolean)
        .sort((a, b) => b.absZ - a.absZ);
      evidenceOutliers = fallbackMax.slice(0, 2);
    }

    if (isNum(meanZUpper) && isNum(meanZLower)) {
      zDiff = Math.abs(Math.abs(meanZUpper) - Math.abs(meanZLower));
      const candidate = Math.abs(meanZUpper) > Math.abs(meanZLower) ? 'upper' : 'lower';

      const isDirectionConsistent =
        ratio > r0
          ? (candidate === 'upper' && meanZUpper < 0) || (candidate === 'lower' && meanZLower > 0)
          : ratio < r0
            ? (candidate === 'upper' && meanZUpper > 0) || (candidate === 'lower' && meanZLower < 0)
            : false;

      const upperCancel = Math.abs(meanZUpper) < 0.5 && upperStats.maxAbsZ >= 2.0;
      const lowerCancel = Math.abs(meanZLower) < 0.5 && lowerStats.maxAbsZ >= 2.0;
      hasCancellation = upperCancel || lowerCancel;

      if (zDiff >= 0.5 && isDirectionConsistent && !hasCancellation) {
        recommendedArch = candidate;
        causeStatus = 'recommended';
      } else {
        recommendedArch = null;
        causeStatus = 'ambiguous';
      }
    } else {
      recommendedArch = null;
      causeStatus = 'ambiguous';
    }
  }

  let resolvedText = '-';
  let resolvedDeltaMm = null;
  let severityClass = 'z-ok';

  if (status === 'normal') {
    resolvedText = '정상 범위';
    resolvedDeltaMm = 0;
    severityClass = 'z-ok';
  } else if (isAbnormal) {
    if (normalizedChoice === 'upper') {
      resolvedText = maxLabel;
      resolvedDeltaMm = maxDeltaMm;
    } else if (normalizedChoice === 'lower') {
      resolvedText = mandLabel;
      resolvedDeltaMm = mandDeltaMm;
    } else if (recommendedArch === 'upper') {
      resolvedText = `추천: ${maxLabel}`;
      resolvedDeltaMm = maxDeltaMm;
    } else if (recommendedArch === 'lower') {
      resolvedText = `추천: ${mandLabel}`;
      resolvedDeltaMm = mandDeltaMm;
    } else {
      resolvedText = `선택 필요 (${maxLabel} / ${mandLabel})`;
      resolvedDeltaMm = null;
    }

    if (Math.abs(z) > 2 || (isNum(resolvedDeltaMm) && Math.abs(resolvedDeltaMm) >= 1.5)) {
      severityClass = 'z-danger';
    } else {
      severityClass = 'z-warn';
    }
  }

  return {
    ratio,
    z,
    status,
    isAbnormal,
    maxDeltaMm,
    mandDeltaMm,
    maxLabel,
    mandLabel,
    maxBtnLabel,
    mandBtnLabel,
    meanZUpper,
    meanZLower,
    zDiff,
    recommendedArch,
    causeStatus,
    hasCancellation,
    evidenceOutliers,
    userChoice: normalizedChoice,
    resolvedText,
    resolvedDeltaMm,
    severityClass,
    excessArch,
    excessMm
  };
}

/* ==========================================================================
   전체 분석 엔진 (순수 함수 — analysis.js UI 및 grading.js 공용)
   ========================================================================== */
export function computeAllAnalysis(stateOverride = null) {
  const baseState = stateOverride || getState();
  const config = baseState.config || getState().config || {};
  const norms = config.norms || {};
  const gender = baseState.student?.gender === 'M' ? 'M' : 'F';
  const dentitionType = baseState.student?.dentitionType === 'mixed' ? 'mixed' : 'permanent';
  const measurements = baseState.measurements || {};
  const options = sanitizeAnalysisOptions(baseState.analysisOptions);

  // 1. 개별 치아 크기 분석 (Lee 2004 단일 고정 · 상악 U1~U6 / 하악 L1~L6 총 12행)
  const toothNormTable = norms.toothSize?.lee2004?.[gender] || {};
  const toothRows = TOOTH_ROWS.map((row) => {
    const rMm = getToothWidthMm(measurements, row.r, baseState);
    const lMm = getToothWidthMm(measurements, row.l, baseState);
    const norm = toothNormTable[row.key] || null;
    const mean = norm ? toNum(norm.mean) : null;
    const sd = norm ? toNum(norm.sd) : null;
    const zR = isNum(rMm) && isNum(mean) && isNum(sd) && sd > 0 ? (rMm - mean) / sd : null;
    const zL = isNum(lMm) && isNum(mean) && isNum(sd) && sd > 0 ? (lMm - mean) / sd : null;
    const asym = isNum(rMm) && isNum(lMm) ? Math.abs(rMm - lMm) : null;
    return { ...row, rMm, lMm, mean, sd, zR, zL, asym };
  });

  // 2. 볼턴 분석 (Bolton 1958 / Lee 2004 2종 · AR 3-3 / OR 6-6) + ±1 SD 판정 및 반자동 원인 악궁 판별
  const boltonNormGroup =
    options.boltonNormRef === 'lee2004'
      ? norms.bolton?.lee2004?.[gender]
      : norms.bolton?.bolton1958;

  const arNorm = boltonNormGroup?.anterior || { mean: 77.2, sd: 1.65 };
  const orNorm = boltonNormGroup?.overall || { mean: 91.3, sd: 1.91 };

  const u6Ant = sumTeethList(measurements, UPPER_33_FDI, baseState);
  const l6Ant = sumTeethList(measurements, LOWER_33_FDI, baseState);
  const u12All = sumTeethList(measurements, UPPER_66_FDI, baseState);
  const l12All = sumTeethList(measurements, LOWER_66_FDI, baseState);

  const bolton = {
    ref: options.boltonNormRef,
    arNorm,
    orNorm,
    u6Ant,
    l6Ant,
    u12All,
    l12All,
    anterior: evaluateBoltonIndex({
      maxSum: u6Ant.sum,
      mandSum: l6Ant.sum,
      normObj: arNorm,
      upperFdiList: UPPER_33_FDI,
      lowerFdiList: LOWER_33_FDI,
      toothNormTable,
      measurements,
      stateObj: baseState,
      userChoice: options.boltonAnteriorCause
    }),
    overall: evaluateBoltonIndex({
      maxSum: u12All.sum,
      mandSum: l12All.sum,
      normObj: orNorm,
      upperFdiList: UPPER_66_FDI,
      lowerFdiList: LOWER_66_FDI,
      toothNormTable,
      measurements,
      stateObj: baseState,
      userChoice: options.boltonOverallCause
    })
  };

  // 3. 측방·악궁 분석 (Lee 2004 성별 기준)
  const archNorm = norms.archParameters?.lee2004?.[gender] || {};
  const upperArch = getArchParams(measurements, 'upper', baseState);
  const lowerArch = getArchParams(measurements, 'lower', baseState);
  const width33Ratio =
    isNum(upperArch.width33) && upperArch.width33 > 0 && isNum(lowerArch.width33)
      ? (lowerArch.width33 / upperArch.width33) * 100
      : null;
  const width66Ratio =
    isNum(upperArch.width66) && upperArch.width66 > 0 && isNum(lowerArch.width66)
      ? (lowerArch.width66 / upperArch.width66) * 100
      : null;

  // 4. 혼합치열 예측 계산 (4종: Seo 2009 · Moon 75% 2006 · Tanaka & Johnston · Moyers 75%)
  const u4I = sumTeethList(measurements, UPPER_4I_FDI, baseState);
  const l4I = sumTeethList(measurements, LOWER_4I_FDI, baseState);
  const sumL4I = l4I.sum;

  const avgToothPair = (rFdi, lFdi) => {
    const rVal = getToothWidthMm(measurements, rFdi, baseState);
    const lVal = getToothWidthMm(measurements, lFdi, baseState);
    if (isNum(rVal) && isNum(lVal)) return (rVal + lVal) / 2;
    return isNum(rVal) ? rVal : isNum(lVal) ? lVal : null;
  };

  const seoVars = {
    U1: avgToothPair('11', '21'),
    U6: avgToothPair('16', '26'),
    L1: avgToothPair('41', '31'),
    L2: avgToothPair('42', '32'),
    L6: avgToothPair('46', '36')
  };
  const seoReady = Object.values(seoVars).every((v) => isNum(v));
  const mixedNorms = norms.mixedDentition || {};

  // (1) Seo et al. (2009)
  let seoResult = { upper: null, lower: null, group: null, ready: seoReady };
  if (seoReady && mixedNorms.seo2009) {
    const disc = mixedNorms.seo2009.discriminant?.[gender];
    const regGroup = mixedNorms.seo2009.regression?.[gender];
    if (disc?.smaller && disc?.larger && regGroup) {
      const calcLinear5 = (coef) =>
        (toNum(coef.const) || 0) +
        (toNum(coef.U1) || 0) * seoVars.U1 +
        (toNum(coef.U6) || 0) * seoVars.U6 +
        (toNum(coef.L1) || 0) * seoVars.L1 +
        (toNum(coef.L2) || 0) * seoVars.L2 +
        (toNum(coef.L6) || 0) * seoVars.L6;

      const scoreSmall = calcLinear5(disc.smaller);
      const scoreLarge = calcLinear5(disc.larger);
      const assigned = scoreLarge >= scoreSmall ? 'larger' : 'smaller';
      const uCoef = regGroup[assigned]?.upper;
      const lCoef = regGroup[assigned]?.lower;
      seoResult = {
        upper: uCoef ? calcLinear5(uCoef) : null,
        lower: lCoef ? calcLinear5(lCoef) : null,
        group: assigned,
        scoreSmall,
        scoreLarge,
        ready: true
      };
    }
  }

  // (2) Moon et al. (2006) 75% 표
  const moonT75 = mixedNorms.moon2006?.table75;
  const moonT75U = moonT75
    ? interpolateTable(moonT75.li, moonT75[gender]?.upper, sumL4I)
    : { value: null, outOfRange: false };
  const moonT75L = moonT75
    ? interpolateTable(moonT75.li, moonT75[gender]?.lower, sumL4I)
    : { value: null, outOfRange: false };

  // (3) Tanaka & Johnston (1974)
  const tjU = evalLinearRegression(mixedNorms.tanakaJohnston?.upper, sumL4I);
  const tjL = evalLinearRegression(mixedNorms.tanakaJohnston?.lower, sumL4I);

  // (4) Moyers 75% (1988)
  const moyers = mixedNorms.moyers75;
  const moyersU = moyers
    ? interpolateTable(moyers.li, moyers[gender]?.upper, sumL4I)
    : { value: null, outOfRange: false };
  const moyersL = moyers
    ? interpolateTable(moyers.li, moyers[gender]?.lower, sumL4I)
    : { value: null, outOfRange: false };
  const moyersWarn = isNum(sumL4I) && (sumL4I < 19.5 || sumL4I > 25.5);

  // 가용 공간 & COS
  const upperAvail = getAvailableSpace(measurements, 'upper', baseState);
  const lowerAvail = getAvailableSpace(measurements, 'lower', baseState);
  const cosMm = getCosValueMm(measurements);

  const buildMixedRow = (id, label, predU, predL, badge = '', warn = false) => {
    const biU = isNum(predU) ? predU * 2 : null;
    const biL = isNum(predL) ? predL * 2 : null;
    const reqU = isNum(u4I.sum) && isNum(biU) ? u4I.sum + biU : null;
    const reqL = isNum(l4I.sum) && isNum(biL) ? l4I.sum + biL : null;
    const aldU = isNum(upperAvail.total) && isNum(reqU) ? upperAvail.total - reqU : null;
    const aldL = isNum(lowerAvail.total) && isNum(reqL) ? lowerAvail.total - reqL : null;
    return { id, label, predU, predL, biU, biL, reqU, reqL, aldU, aldL, badge, warn };
  };

  const mixedMethods = [
    buildMixedRow(
      'seo2009',
      MIXED_METHOD_LABELS.seo2009,
      seoResult.upper,
      seoResult.lower,
      seoResult.group ? (seoResult.group === 'larger' ? 'Larger군' : 'Smaller군') : '변수부족'
    ),
    buildMixedRow(
      'moon2006_t75',
      MIXED_METHOD_LABELS.moon2006_t75,
      moonT75U.value,
      moonT75L.value,
      moonT75U.outOfRange ? '범위외' : '',
      moonT75U.outOfRange
    ),
    buildMixedRow('tanakaJohnston', MIXED_METHOD_LABELS.tanakaJohnston, tjU, tjL),
    buildMixedRow(
      'moyers75',
      MIXED_METHOD_LABELS.moyers75,
      moyersU.value,
      moyersL.value,
      moyersWarn ? '범위외' : '',
      moyersWarn
    )
  ];

  // 대표 예측법 결정 (기본 Seo 2009, 변수 미충족 시 Moon 75% (2006) 자동 폴백)
  let effectiveMixedId = options.preferredMixedMethod || 'seo2009';
  let usedAutoFallback = false;
  if (effectiveMixedId === 'seo2009' && !seoReady) {
    effectiveMixedId = 'moon2006_t75';
    usedAutoFallback = true;
  }
  const selectedMixed = mixedMethods.find((m) => m.id === effectiveMixedId) || mixedMethods[0];

  // 5. 공간 분석 (ALD)
  const u55 = sumTeethList(measurements, UPPER_55_FDI, baseState);
  const l55 = sumTeethList(measurements, LOWER_55_FDI, baseState);

  const upperReqSpace = dentitionType === 'mixed' ? selectedMixed.reqU : u55.sum;
  const lowerReqSpace = dentitionType === 'mixed' ? selectedMixed.reqL : l55.sum;

  const upperRawAld =
    isNum(upperAvail.total) && isNum(upperReqSpace) ? upperAvail.total - upperReqSpace : null;
  const lowerRawAld =
    isNum(lowerAvail.total) && isNum(lowerReqSpace) ? lowerAvail.total - lowerReqSpace : null;
  const lowerCosAdjustedAld =
    isNum(lowerRawAld) && isNum(cosMm) ? lowerRawAld - cosMm : null;

  // 6. 교합 계측 요약
  const occlusion = getOcclusionParams(measurements, baseState);

  return {
    gender,
    dentitionType,
    options,
    toothRows,
    bolton,
    arch: {
      upper: upperArch,
      lower: lowerArch,
      norm: archNorm,
      width33Ratio,
      width66Ratio
    },
    ald: {
      upperAvail,
      lowerAvail,
      u55,
      l55,
      upperReqSpace,
      lowerReqSpace,
      upperRawAld,
      lowerRawAld,
      cosMm,
      lowerCosAdjustedAld,
      applyCosToAld: dentitionType === 'permanent' && Boolean(options.applyCosToAld)
    },
    mixed: {
      u4I,
      l4I,
      sumL4I,
      seoVars,
      seoResult,
      moyersWarn,
      methods: mixedMethods,
      selectedMethod: selectedMixed,
      usedAutoFallback
    },
    occlusion
  };
}

export function getAnalysisSummary(stateOverride = null) {
  const res = computeAllAnalysis(stateOverride);
  return {
    dentitionType: res.dentitionType,
    gender: res.gender,
    boltonRef: res.bolton.ref,
    boltonAR: res.bolton.anterior.ratio,
    boltonOR: res.bolton.overall.ratio,
    upperAvailTotal: res.ald.upperAvail.total,
    lowerAvailTotal: res.ald.lowerAvail.total,
    upperReqSpace: res.ald.upperReqSpace,
    lowerReqSpace: res.ald.lowerReqSpace,
    upperAld: res.ald.upperRawAld,
    lowerAld: res.ald.lowerRawAld,
    cosMm: res.dentitionType === 'permanent' ? res.ald.cosMm : null,
    lowerCosAdjustedAld: res.dentitionType === 'permanent' ? res.ald.lowerCosAdjustedAld : null,
    mixedSelectedMethod: res.mixed.selectedMethod?.id || null
  };
}

/* ==========================================================================
   워크시트 단일 데이터 모델 (영구치열 / 혼합치열 전용 분기 · HTML · 인쇄 · PNG 공용)
   ========================================================================== */
function buildWorksheetSections(res) {
  const archTable = {
    headers: ['구분', '3-3 폭경', '6-6 폭경', '악궁 깊이', '악궁 형태'],
    colRatios: [0.14, 0.22, 0.22, 0.22, 0.2],
    rows: [
      [
        '상악',
        fmt(res.arch.upper.width33, 2, ' mm'),
        fmt(res.arch.upper.width66, 2, ' mm'),
        fmt(res.arch.upper.depth, 2, ' mm'),
        res.arch.upper.form
      ],
      [
        '하악',
        fmt(res.arch.lower.width33, 2, ' mm'),
        fmt(res.arch.lower.width66, 2, ' mm'),
        fmt(res.arch.lower.depth, 2, ' mm'),
        res.arch.lower.form
      ]
    ]
  };

  // 혼합치열 전용 워크시트 (Bolton · COS 완전 제외)
  if (res.dentitionType === 'mixed') {
    const sel = res.mixed.selectedMethod || {};
    const mixedOcclusionTable = {
      headers: ['Overbite', 'Overjet', '중심선(상악 기준)', '구치 Key(우/좌)', '견치 Key(우/좌)'],
      colRatios: [0.14, 0.14, 0.24, 0.24, 0.24],
      rows: [
        [
          fmt(res.occlusion.overbite, 2, ' mm'),
          fmt(res.occlusion.overjet, 2, ' mm'),
          res.occlusion.midline,
          `${res.occlusion.keyRight} / ${res.occlusion.keyLeft}`,
          `${res.occlusion.canineKeyRight} / ${res.occlusion.canineKeyLeft}`
        ]
      ]
    };

    return [
      {
        title: '1. 미맹출(3+4+5) 예측량 (상악 / 하악)',
        tables: [
          {
            headers: ['대표 예측법', 'ΣL4I', '편측 예측(상/하)', '양측×2(상/하)', '총 필요공간(상/하)'],
            colRatios: [0.3, 0.12, 0.19, 0.19, 0.2],
            rows: [
              [
                sel.label || '-',
                fmt(res.mixed.sumL4I, 2, ' mm'),
                `${fmt(sel.predU, 2)} / ${fmt(sel.predL, 2)}`,
                `${fmt(sel.biU, 2)} / ${fmt(sel.biL, 2)}`,
                `${fmt(sel.reqU, 2)} / ${fmt(sel.reqL, 2)}`
              ]
            ]
          }
        ]
      },
      {
        title: '2. 공간 분석 (ALD, 상악 / 하악)',
        tables: [
          {
            headers: ['구분', '가용공간', '예측 필요공간', '예상 ALD (mm)', '판정'],
            colRatios: [0.14, 0.21, 0.22, 0.23, 0.2],
            rows: [
              [
                '상악',
                fmt(res.ald.upperAvail.total, 2),
                fmt(res.ald.upperReqSpace, 2),
                fmtSigned(res.ald.upperRawAld, 2),
                getAldVerdict(res.ald.upperRawAld)
              ],
              [
                '하악',
                fmt(res.ald.lowerAvail.total, 2),
                fmt(res.ald.lowerReqSpace, 2),
                fmtSigned(res.ald.lowerRawAld, 2),
                getAldVerdict(res.ald.lowerRawAld)
              ]
            ]
          }
        ]
      },
      {
        title: '3. 기본 계측 요약 (Available 4분절 · 측방/악궁/교합)',
        tables: [
          {
            headers: ['구분', 'R53', 'R21', 'L12', 'L35', '가용합'],
            colRatios: [0.14, 0.17, 0.17, 0.17, 0.17, 0.18],
            rows: [
              [
                '상악',
                fmt(res.ald.upperAvail.segs.R53, 2),
                fmt(res.ald.upperAvail.segs.R21, 2),
                fmt(res.ald.upperAvail.segs.L12, 2),
                fmt(res.ald.upperAvail.segs.L35, 2),
                fmt(res.ald.upperAvail.total, 2)
              ],
              [
                '하악',
                fmt(res.ald.lowerAvail.segs.R53, 2),
                fmt(res.ald.lowerAvail.segs.R21, 2),
                fmt(res.ald.lowerAvail.segs.L12, 2),
                fmt(res.ald.lowerAvail.segs.L35, 2),
                fmt(res.ald.lowerAvail.total, 2)
              ]
            ]
          },
          archTable,
          mixedOcclusionTable
        ]
      }
    ];
  }

  // 영구치열 전용 워크시트 (COS 유지, Mixed 제외)
  const boltonRefLabel = res.bolton.ref === 'lee2004' ? 'Lee 2004' : 'Bolton 1958';
  const permanentOcclusionTable = {
    headers: ['Overbite', 'Overjet', '중심선(상악 기준)', '구치 Key(우/좌)', '견치 Key(우/좌)', 'COS'],
    colRatios: [0.12, 0.12, 0.22, 0.21, 0.21, 0.12],
    rows: [
      [
        fmt(res.occlusion.overbite, 2, ' mm'),
        fmt(res.occlusion.overjet, 2, ' mm'),
        res.occlusion.midline,
        `${res.occlusion.keyRight} / ${res.occlusion.keyLeft}`,
        `${res.occlusion.canineKeyRight} / ${res.occlusion.canineKeyLeft}`,
        fmt(res.ald.cosMm, 2, ' mm')
      ]
    ]
  };

  return [
    {
      title: '1. 공간 분석 (ALD)',
      tables: [
        {
          headers: ['구분', '가용공간(4분절)', '필요공간(5-5 합)', 'Raw ALD (mm)', '판정', 'COS 보정 ALD'],
          colRatios: [0.11, 0.18, 0.18, 0.18, 0.15, 0.2],
          rows: [
            [
              '상악',
              fmt(res.ald.upperAvail.total, 2),
              fmt(res.ald.upperReqSpace, 2),
              fmtSigned(res.ald.upperRawAld, 2),
              getAldVerdict(res.ald.upperRawAld),
              '-'
            ],
            [
              '하악',
              fmt(res.ald.lowerAvail.total, 2),
              fmt(res.ald.lowerReqSpace, 2),
              fmtSigned(res.ald.lowerRawAld, 2),
              getAldVerdict(res.ald.lowerRawAld),
              fmtSigned(res.ald.lowerCosAdjustedAld, 2)
            ]
          ]
        }
      ]
    },
    {
      title: `2. 볼턴 분석 (Bolton Index — ${boltonRefLabel})`,
      tables: [
        {
          headers: ['구분', '비율(%)', '기준(±SD)', '과잉/부족 판정'],
          colRatios: [0.22, 0.15, 0.2, 0.43],
          rows: [
            [
              '전치 (AR 3-3)',
              fmt(res.bolton.anterior.ratio, 2, '%'),
              `${fmt(res.bolton.arNorm?.mean, 1)}±${fmt(res.bolton.arNorm?.sd, 2)}`,
              res.bolton.anterior.resolvedText
            ],
            [
              '전체 (OR 6-6)',
              fmt(res.bolton.overall.ratio, 2, '%'),
              `${fmt(res.bolton.orNorm?.mean, 1)}±${fmt(res.bolton.orNorm?.sd, 2)}`,
              res.bolton.overall.resolvedText
            ]
          ]
        }
      ]
    },
    {
      title: '3. 기본 계측 요약 (Required 6-6/5-5 · Available 4분절 · 측방/악궁/교합)',
      tables: [
        {
          headers: ['구분', '6-6 합', '5-5 합', 'R53', 'R21', 'L12', 'L35', '가용합'],
          colRatios: [0.1, 0.13, 0.13, 0.125, 0.125, 0.125, 0.125, 0.14],
          rows: [
            [
              '상악',
              fmt(res.bolton.u12All.sum, 2),
              fmt(res.ald.u55.sum, 2),
              fmt(res.ald.upperAvail.segs.R53, 2),
              fmt(res.ald.upperAvail.segs.R21, 2),
              fmt(res.ald.upperAvail.segs.L12, 2),
              fmt(res.ald.upperAvail.segs.L35, 2),
              fmt(res.ald.upperAvail.total, 2)
            ],
            [
              '하악',
              fmt(res.bolton.l12All.sum, 2),
              fmt(res.ald.l55.sum, 2),
              fmt(res.ald.lowerAvail.segs.R53, 2),
              fmt(res.ald.lowerAvail.segs.R21, 2),
              fmt(res.ald.lowerAvail.segs.L12, 2),
              fmt(res.ald.lowerAvail.segs.L35, 2),
              fmt(res.ald.lowerAvail.total, 2)
            ]
          ]
        },
        archTable,
        permanentOcclusionTable
      ]
    }
  ];
}

/* ==========================================================================
   우측 3단계 인스펙터 개별 카드 렌더러
   ========================================================================== */
function renderBoltonCauseCard(scope, title, data) {
  if (!data || !data.isAbnormal) return '';

  const isRecommended = data.causeStatus === 'recommended';
  const badgeClass = isRecommended ? 'status-progress' : 'status-warn';
  const badgeText = isRecommended ? '자동 추천' : '판단 보류 · 선택 필요';

  const outlierText =
    data.evidenceOutliers.length > 0
      ? data.evidenceOutliers
          .map((it) => `#${it.fdi}(${it.z >= 0 ? '+' : ''}${it.z.toFixed(1)}SD)`)
          .join(', ')
      : '-';

  const autoLabel =
    isRecommended && data.recommendedArch
      ? `자동 추천 (${data.recommendedArch === 'upper' ? '상악' : '하악'})`
      : '자동 추천';

  return `
    <div class="bolton-cause-card ${isRecommended ? '' : 'cause-ambiguous'}">
      <div class="card-header">
        <strong class="field-label">${escapeHtml(title)} 원인 악궁 판별</strong>
        <span class="status-badge ${badgeClass}">${badgeText}</span>
      </div>
      <div class="bolton-cause-evidence">
        <div>
          상악 평균 Z: <span class="mono">${fmtSigned(data.meanZUpper, 2, ' SD')}</span> |
          하악 평균 Z: <span class="mono">${fmtSigned(data.meanZLower, 2, ' SD')}</span>
        </div>
        <div>최대 이탈: <span class="mono">${escapeHtml(outlierText)}</span></div>
        ${
          data.hasCancellation
            ? '<div class="z-warn">※ 악궁 내 대소 치아 상쇄 효과 감지 — 개별 치아 표 확인 후 직접 선택하세요.</div>'
            : ''
        }
      </div>
      <div class="bolton-cause-toggle" role="group" aria-label="${escapeHtml(title)} 원인 악궁 선택">
        <button type="button" class="seg-btn ${data.userChoice === 'auto' ? 'active' : ''}" data-action="bolton-cause" data-scope="${scope}" data-val="auto">${escapeHtml(autoLabel)}</button>
        <button type="button" class="seg-btn ${data.userChoice === 'upper' ? 'active' : ''}" data-action="bolton-cause" data-scope="${scope}" data-val="upper">${escapeHtml(data.maxBtnLabel)}</button>
        <button type="button" class="seg-btn ${data.userChoice === 'lower' ? 'active' : ''}" data-action="bolton-cause" data-scope="${scope}" data-val="lower">${escapeHtml(data.mandBtnLabel)}</button>
      </div>
    </div>
  `;
}

function renderBoltonCard(res) {
  const bRef = res.options.boltonNormRef;
  const arMissing = [...res.bolton.u6Ant.missing, ...res.bolton.l6Ant.missing];
  const orMissing = [...res.bolton.u12All.missing, ...res.bolton.l12All.missing];

  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">볼턴 분석 (Bolton Index)</h3>
      </div>
      <div class="segmented-control" role="group" aria-label="볼턴 기준">
        <button type="button" class="seg-btn btn-flex ${bRef === 'bolton1958' ? 'active' : ''}" data-action="bolton-ref" data-val="bolton1958">Bolton 1958</button>
        <button type="button" class="seg-btn btn-flex ${bRef === 'lee2004' ? 'active' : ''}" data-action="bolton-ref" data-val="lee2004">Lee 2004</button>
      </div>

      <div class="table-scroll table-no-xscroll">
        <table class="analysis-table analysis-table-compact">
          <colgroup>
            <col style="width:19%">
            <col style="width:17%">
            <col style="width:24%">
            <col style="width:40%">
          </colgroup>
          <thead>
            <tr>
              <th class="col-left">구분</th>
              <th>비율(%)</th>
              <th>기준(±SD)</th>
              <th class="col-left">과잉/부족 판정</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="col-left col-wrap">전치 (AR)</td>
              <td class="mono ${getZScoreClass(res.bolton.anterior.z)}">${fmt(res.bolton.anterior.ratio, 2, '%')}</td>
              <td class="mono">${fmt(res.bolton.arNorm?.mean, 1)}±${fmt(res.bolton.arNorm?.sd, 2)}</td>
              <td class="mono col-left col-wrap ${res.bolton.anterior.severityClass}">${escapeHtml(res.bolton.anterior.resolvedText)}</td>
            </tr>
            <tr>
              <td class="col-left col-wrap">전체 (OR)</td>
              <td class="mono ${getZScoreClass(res.bolton.overall.z)}">${fmt(res.bolton.overall.ratio, 2, '%')}</td>
              <td class="mono">${fmt(res.bolton.orNorm?.mean, 1)}±${fmt(res.bolton.orNorm?.sd, 2)}</td>
              <td class="mono col-left col-wrap ${res.bolton.overall.severityClass}">${escapeHtml(res.bolton.overall.resolvedText)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      ${renderBoltonCauseCard('anterior', '전치부 (AR 3-3)', res.bolton.anterior)}
      ${renderBoltonCauseCard('overall', '전체 (OR 6-6)', res.bolton.overall)}

      ${arMissing.length > 0 ? `<p class="missing-teeth-note">AR 미계측 치아: ${arMissing.join(', ')}</p>` : ''}
      ${orMissing.length > 0 ? `<p class="missing-teeth-note">OR 미계측 치아: ${orMissing.join(', ')}</p>` : ''}

      <p class="footnote-box">
        ※ ±1 SD 이내는 정상 범위로 판정하며, ±1 SD 초과 시 개별 치아 평균 편차(Z-score)를 근거로 원인 악궁을 추천하거나 직접 선택할 수 있습니다.
      </p>
    </section>
  `;
}

function renderToothSizeCard(res) {
  const rowsHtml = res.toothRows
    .map((r) => {
      const normText = isNum(r.mean) && isNum(r.sd) ? `${r.mean.toFixed(2)}±${r.sd.toFixed(2)}` : '-';
      const zRClass = getZScoreClass(r.zR);
      const zLClass = getZScoreClass(r.zL);
      return `
        <tr>
          <td class="col-center mono">${r.key}</td>
          <td class="mono ${zRClass}">${fmt(r.rMm, 2)}</td>
          <td class="mono ${zLClass}">${fmt(r.lMm, 2)}</td>
          <td class="mono">${normText}</td>
          <td class="mono ${zRClass}">${fmtSigned(r.zR, 1)}</td>
          <td class="mono ${zLClass}">${fmtSigned(r.zL, 1)}</td>
          <td class="mono">${fmt(r.asym, 2)}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">개별 치아 크기 분석 (Lee 2004 · ${res.gender === 'M' ? '남' : '여'})</h3>
      </div>
      <div class="table-scroll table-no-xscroll">
        <table class="analysis-table analysis-table-compact">
          <colgroup>
            <col style="width:11%">
            <col style="width:13%">
            <col style="width:13%">
            <col style="width:25%">
            <col style="width:13%">
            <col style="width:13%">
            <col style="width:12%">
          </colgroup>
          <thead>
            <tr>
              <th>치아</th>
              <th>우</th>
              <th>좌</th>
              <th>평균±SD</th>
              <th>Z(우)</th>
              <th>Z(좌)</th>
              <th>|R-L|</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <p class="helper-text">단위: mm · 색상 기준: |Z|≤1 기본 · <span class="z-warn">1&lt;|Z|≤2 주의</span> · <span class="z-danger">|Z|&gt;2 이탈</span></p>
    </section>
  `;
}

function renderSubTabBoltonSize(res) {
  // 영구치열 전용: 볼턴 분석 카드 상단 → 개별 치아 크기 분석 카드 하단
  return `${renderBoltonCard(res)}${renderToothSizeCard(res)}`;
}

function renderSubTabArch(res) {
  const n = res.arch.norm || {};
  const u = res.arch.upper;
  const l = res.arch.lower;

  const makeRow = (label, val, normObj) => {
    const mean = normObj ? toNum(normObj.mean ?? normObj) : null;
    const sd = normObj && typeof normObj === 'object' ? toNum(normObj.sd) : null;
    const z = isNum(val) && isNum(mean) && isNum(sd) && sd > 0 ? (val - mean) / sd : null;
    const normStr = isNum(mean) ? (isNum(sd) ? `${mean.toFixed(2)}±${sd.toFixed(2)}` : `${mean.toFixed(2)}`) : '-';
    return `
      <tr>
        <td class="col-left col-wrap">${label}</td>
        <td class="mono ${getZScoreClass(z)}">${fmt(val, 2)}</td>
        <td class="mono">${normStr}</td>
        <td class="mono ${getZScoreClass(z)}">${fmtSigned(z, 1)}</td>
      </tr>
    `;
  };

  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">측방 · 악궁 계측 비교 (Lee 2004 ${res.gender === 'M' ? '남' : '여'})</h3>
      </div>
      <div class="table-scroll table-no-xscroll">
        <table class="analysis-table analysis-table-compact">
          <colgroup>
            <col style="width:41%">
            <col style="width:18%">
            <col style="width:27%">
            <col style="width:14%">
          </colgroup>
          <thead>
            <tr>
              <th class="col-left">항목 (mm)</th>
              <th>측정값</th>
              <th>기준(±SD)</th>
              <th>Z</th>
            </tr>
          </thead>
          <tbody>
            ${makeRow('상악 견치간 폭경 (3-3)', u.width33, n.maxWidth33)}
            ${makeRow('상악 대구치간 폭경 (6-6)', u.width66, n.maxWidth66)}
            ${makeRow('상악 악궁 깊이 (Depth)', u.depth, n.maxLength)}
            ${makeRow('하악 견치간 폭경 (3-3)', l.width33, n.mandWidth33)}
            ${makeRow('하악 대구치간 폭경 (6-6)', l.width66, n.mandWidth66)}
            ${makeRow('하악 악궁 깊이 (Depth)', l.depth, n.mandLength)}
          </tbody>
        </table>
      </div>

      <div class="metric-grid-2">
        <div class="metric-box">
          <span class="metric-label">상악 / 하악 악궁 형태</span>
          <span class="metric-val">${escapeHtml(u.form)} / ${escapeHtml(l.form)}</span>
        </div>
        <div class="metric-box">
          <span class="metric-label">하/상악 폭경비 (3-3 / 6-6)</span>
          <span class="metric-val">${fmt(res.arch.width33Ratio, 1, '%')} / ${fmt(res.arch.width66Ratio, 1, '%')}</span>
        </div>
      </div>

      <p class="footnote-box">
        ※ Lee et al.(2004) 기준치는 교두정 Centroid 기준이며, 상악 대구치 중심와(Central Fossa) 계측 시 해석에 유의하세요.
      </p>
    </section>
  `;
}

function renderAldCard(res) {
  const { ald, dentitionType, mixed } = res;
  const isPermanent = dentitionType === 'permanent';
  const aldClass = (v) => (!isNum(v) ? '' : v < 0 ? 'val-negative' : 'val-positive');

  const modeNotice = isPermanent
    ? '영구치열 모드: 양측 제2소구치~중절치 10치아 합(5-5, 제1대구치 제외) 적용'
    : `혼합치열 모드: 4전치 실측합 + [${escapeHtml(mixed.selectedMethod?.label || '-')}] 편측(3+4+5)×2 적용`;

  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">공간 분석 (Arch Length Discrepancy)</h3>
        <span class="status-badge status-progress">${isPermanent ? '영구치열' : '혼합치열'}</span>
      </div>
      <p class="helper-text">${modeNotice}</p>

      <div class="table-scroll table-no-xscroll">
        <table class="analysis-table analysis-table-compact">
          <colgroup>
            <col style="width:24%">
            <col style="width:18%">
            <col style="width:18%">
            <col style="width:19%">
            <col style="width:21%">
          </colgroup>
          <thead>
            <tr>
              <th class="col-left">구분</th>
              <th>가용</th>
              <th>필요</th>
              <th>ALD</th>
              <th>판정</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="col-left col-wrap">상악 (Raw)</td>
              <td class="mono">${fmt(ald.upperAvail.total, 2)}</td>
              <td class="mono">${fmt(ald.upperReqSpace, 2)}</td>
              <td class="mono ${aldClass(ald.upperRawAld)}">${fmtSigned(ald.upperRawAld, 2)}</td>
              <td class="col-center">${getAldVerdict(ald.upperRawAld)}</td>
            </tr>
            <tr>
              <td class="col-left col-wrap">하악 (Raw)</td>
              <td class="mono">${fmt(ald.lowerAvail.total, 2)}</td>
              <td class="mono">${fmt(ald.lowerReqSpace, 2)}</td>
              <td class="mono ${aldClass(ald.lowerRawAld)}">${fmtSigned(ald.lowerRawAld, 2)}</td>
              <td class="col-center">${getAldVerdict(ald.lowerRawAld)}</td>
            </tr>
            ${
              isPermanent && ald.applyCosToAld
                ? `
            <tr class="row-highlight">
              <td class="col-left col-wrap">하악 (COS)</td>
              <td class="mono col-wrap" colspan="2">Raw - COS(${fmt(ald.cosMm, 2)})</td>
              <td class="mono ${aldClass(ald.lowerCosAdjustedAld)}">${fmtSigned(ald.lowerCosAdjustedAld, 2)}</td>
              <td class="col-center">${getAldVerdict(ald.lowerCosAdjustedAld)}</td>
            </tr>
            `
                : ''
            }
          </tbody>
        </table>
      </div>

      ${
        isPermanent
          ? `
      <label class="checkbox-row">
        <input type="checkbox" id="chk-ald-cos" ${ald.applyCosToAld ? 'checked' : ''}>
        <span>COS 평탄화 공간 반영 (현재 COS: ${fmt(ald.cosMm, 2, ' mm')})</span>
      </label>
      `
          : ''
      }

      <div class="table-scroll table-no-xscroll">
        <table class="analysis-table analysis-table-compact">
          <colgroup>
            <col style="width:20%">
            <col style="width:15%">
            <col style="width:15%">
            <col style="width:15%">
            <col style="width:15%">
            <col style="width:20%">
          </colgroup>
          <thead>
            <tr>
              <th class="col-left">4분절</th>
              <th>R53</th>
              <th>R21</th>
              <th>L12</th>
              <th>L35</th>
              <th>합계</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="col-left">상악</td>
              <td class="mono">${fmt(ald.upperAvail.segs.R53, 1)}</td>
              <td class="mono">${fmt(ald.upperAvail.segs.R21, 1)}</td>
              <td class="mono">${fmt(ald.upperAvail.segs.L12, 1)}</td>
              <td class="mono">${fmt(ald.upperAvail.segs.L35, 1)}</td>
              <td class="mono">${fmt(ald.upperAvail.total, 2)}</td>
            </tr>
            <tr>
              <td class="col-left">하악</td>
              <td class="mono">${fmt(ald.lowerAvail.segs.R53, 1)}</td>
              <td class="mono">${fmt(ald.lowerAvail.segs.R21, 1)}</td>
              <td class="mono">${fmt(ald.lowerAvail.segs.L12, 1)}</td>
              <td class="mono">${fmt(ald.lowerAvail.segs.L35, 1)}</td>
              <td class="mono">${fmt(ald.lowerAvail.total, 2)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      ${
        isPermanent && (ald.u55.missing.length > 0 || ald.l55.missing.length > 0)
          ? `<p class="missing-teeth-note">5-5 미계측: 상악(${ald.u55.missing.join(',') || '없음'}) / 하악(${ald.l55.missing.join(',') || '없음'})</p>`
          : ''
      }
    </section>
  `;
}

function renderMixedCard(res) {
  const { mixed, options } = res;
  const selectedId = mixed.selectedMethod?.id || options.preferredMixedMethod;

  const optionHtml = Object.entries(MIXED_METHOD_LABELS)
    .map(
      ([id, label]) =>
        `<option value="${id}" ${options.preferredMixedMethod === id ? 'selected' : ''}>${escapeHtml(label)}</option>`
    )
    .join('');

  const rowsHtml = mixed.methods
    .map((m) => {
      const isSelected = m.id === selectedId;
      const badgeHtml = m.badge
        ? `<span class="status-badge ${m.warn ? 'status-warn' : 'status-neutral'}">${escapeHtml(m.badge)}</span>`
        : '';
      return `
        <tr class="${isSelected ? 'row-highlight ' : ''}row-clickable" data-action="select-mixed-row" data-val="${m.id}">
          <td class="col-left col-wrap">${escapeHtml(m.label)}${badgeHtml}</td>
          <td class="mono">${fmt(m.predU, 2)}</td>
          <td class="mono">${fmt(m.predL, 2)}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">혼합치열 예측 비교 (편측 3+4+5)</h3>
        ${
          mixed.seoResult.group
            ? `<span class="status-badge status-ok">Seo: ${mixed.seoResult.group === 'larger' ? 'Larger군' : 'Smaller군'}</span>`
            : `<span class="status-badge status-pending">Seo 변수 미충족</span>`
        }
      </div>

      <div class="form-row">
        <label for="select-mixed-method" class="field-label">대표 예측법 선택</label>
        <select id="select-mixed-method" class="field-select">${optionHtml}</select>
      </div>

      ${
        mixed.usedAutoFallback
          ? `<p class="warn-banner">Seo(2009) 5개 변수(U1, U6, L1, L2, L6) 중 미계측 항목이 있어 <strong>Moon 75% (2006)</strong>으로 자동 폴백되었습니다.</p>`
          : ''
      }
      ${
        mixed.moyersWarn
          ? `<p class="warn-banner">하악 4전치 합(ΣL4I = ${fmt(mixed.sumL4I, 2)} mm)이 Moyers 75% 표준 범위(19.5~25.5 mm)를 벗어났습니다.</p>`
          : ''
      }

      <div class="metric-grid">
        <div class="metric-box">
          <span class="metric-label">ΣL4I (42~32)</span>
          <span class="metric-val">${fmt(mixed.sumL4I, 2, ' mm')}</span>
        </div>
        <div class="metric-box">
          <span class="metric-label">U1 / U6 평균</span>
          <span class="metric-val">${fmt(mixed.seoVars.U1, 2)} / ${fmt(mixed.seoVars.U6, 2)}</span>
        </div>
        <div class="metric-box">
          <span class="metric-label">L1 / L2 / L6</span>
          <span class="metric-val">${fmt(mixed.seoVars.L1, 1)}/${fmt(mixed.seoVars.L2, 1)}/${fmt(mixed.seoVars.L6, 1)}</span>
        </div>
      </div>

      <div class="table-scroll table-no-xscroll">
        <table class="analysis-table analysis-table-compact">
          <colgroup>
            <col style="width:54%">
            <col style="width:23%">
            <col style="width:23%">
          </colgroup>
          <thead>
            <tr>
              <th class="col-left">예측법</th>
              <th>상악(mm)</th>
              <th>하악(mm)</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
      <p class="helper-text">행을 클릭하거나 상단 드롭다운에서 대표 예측법을 선택하면 아래 공간 분석(ALD)에 즉시 반영됩니다.</p>
    </section>
  `;
}

function renderSubTabMixedAld(res) {
  return `${renderMixedCard(res)}${renderAldCard(res)}`;
}

function buildWorksheetTablesHtml(res, isPrint = false) {
  const tblCls = isPrint ? 'print-table' : 'analysis-table';
  const secCls = isPrint ? 'print-sec-title' : 'worksheet-section-title';
  const state = getState();
  const stu = state.student || {};
  const sections = buildWorksheetSections(res);

  const headerBlock = isPrint
    ? `
      <div class="print-sheet-header">
        <div>
          <h1 class="print-sheet-title">Model Analysis Worksheet (m-kori-100)</h1>
          <div class="print-sheet-meta">번호: ${escapeHtml(stu.number || '-')} | 이름: ${escapeHtml(stu.name || '-')} | 성별: ${res.gender === 'M' ? '남' : '여'} | 치열: ${res.dentitionType === 'mixed' ? '혼합치열' : '영구치열'}</div>
        </div>
        <div class="print-sheet-meta">작성일: ${new Date().toISOString().slice(0, 10)}</div>
      </div>
    `
    : '';

  const sectionsHtml = sections
    .map((sec) => {
      const tablesHtml = sec.tables
        .map((tbl, tIdx) => {
          const headCells = tbl.headers.map((h) => `<th>${escapeHtml(h)}</th>`).join('');
          const bodyRows = tbl.rows
            .map(
              (row) =>
                `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`
            )
            .join('');
          const marginStyle = tIdx > 0 ? ' style="margin-top:4px;"' : '';
          return `
            <table class="${tblCls}"${marginStyle}>
              <thead><tr>${headCells}</tr></thead>
              <tbody>${bodyRows}</tbody>
            </table>
          `;
        })
        .join('');

      return `
        <h4 class="${secCls}">${escapeHtml(sec.title)}</h4>
        <div class="${isPrint ? '' : 'table-scroll'}">${tablesHtml}</div>
      `;
    })
    .join('');

  return `
    ${headerBlock}
    ${sectionsHtml}
    ${isPrint ? '<p class="print-footnote">※ Lee et al.(2004) 악궁 폭경 기준치는 교두정 Centroid 기준이며, 상악 대구치 중심와(Central Fossa) 계측 시 해석에 유의하세요.</p>' : ''}
  `;
}

function renderSubTabWorksheet(res) {
  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">Model Analysis 워크시트 (${res.dentitionType === 'mixed' ? '혼합치열 전용' : '영구치열 전용'})</h3>
      </div>
      <div class="button-row">
        <button type="button" id="btn-print-worksheet" class="btn btn-primary btn-flex">워크시트 인쇄 / PDF 저장</button>
        <button type="button" id="btn-export-worksheet-png" class="btn btn-secondary btn-flex">요약 리포트 PNG 저장</button>
      </div>
      ${buildWorksheetTablesHtml(res, false)}
    </section>
  `;
}

/* ==========================================================================
   워크시트 인쇄 & 오프스크린 캔버스 PNG 리포트 생성
   ========================================================================== */
export function printWorksheet() {
  const res = computeAllAnalysis();
  const printRoot = document.getElementById('print-worksheet-root');
  if (printRoot) {
    printRoot.innerHTML = buildWorksheetTablesHtml(res, true);
  }
  window.print();
}

function fitTextWithEllipsis(ctx, text, maxWidth) {
  const str = String(text ?? '-');
  if (maxWidth <= 0) return '';
  if (ctx.measureText(str).width <= maxWidth) return str;

  const ellipsis = '…';
  const ellW = ctx.measureText(ellipsis).width;
  if (ellW >= maxWidth) return ellipsis;

  let lo = 0;
  let hi = str.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ctx.measureText(str.slice(0, mid)).width + ellW <= maxWidth) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return str.slice(0, lo) + ellipsis;
}

export async function exportWorksheetPng() {
  const state = getState();
  const res = computeAllAnalysis();
  const stu = state.student || {};
  const sections = buildWorksheetSections(res);

  const width = 1200;
  const height = 1480;
  const dpr = 2;
  const canvas = document.createElement('canvas');
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  const c = canvas.getContext('2d');
  c.scale(dpr, dpr);

  // 흰 배경
  c.fillStyle = '#FFFFFF';
  c.fillRect(0, 0, width, height);

  const margin = 48;
  const innerW = width - margin * 2;
  let y = 52;

  // 헤더
  c.fillStyle = '#111111';
  c.font = '700 24px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif';
  c.fillText('Model Analysis Summary Report (m-kori-100)', margin, y);
  y += 28;

  c.fillStyle = '#374151';
  c.font = '500 14px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif';
  const metaLine = `번호: ${stu.number || '-'}   |   이름: ${stu.name || '-'}   |   성별: ${res.gender === 'M' ? '남' : '여'}   |   치열: ${res.dentitionType === 'mixed' ? '혼합치열' : '영구치열'}   |   날짜: ${new Date().toISOString().slice(0, 10)}`;
  c.fillText(metaLine, margin, y);
  y += 14;

  c.strokeStyle = '#111111';
  c.lineWidth = 2;
  c.beginPath();
  c.moveTo(margin, y);
  c.lineTo(width - margin, y);
  c.stroke();
  y += 28;

  const drawClippedCellText = (text, cellX, cellY, cellW, cellH) => {
    const padX = 6;
    const availW = Math.max(8, cellW - padX * 2);
    const display = fitTextWithEllipsis(c, text, availW);
    c.save();
    c.beginPath();
    c.rect(cellX + 2, cellY, Math.max(4, cellW - 4), cellH);
    c.clip();
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(display, cellX + cellW / 2, cellY + cellH / 2);
    c.restore();
  };

  const drawTable = (tbl) => {
    const rowH = 30;
    const totalCols = tbl.headers.length;
    const ratios = tbl.colRatios || tbl.headers.map(() => 1 / totalCols);
    const colWidths = ratios.map((r) => innerW * r);

    // Header row
    c.fillStyle = '#F3F4F6';
    c.fillRect(margin, y, innerW, rowH);
    c.strokeStyle = '#4B5563';
    c.lineWidth = 1;
    c.strokeRect(margin, y, innerW, rowH);

    let cx = margin;
    c.fillStyle = '#111111';
    c.font = '700 13px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif';
    tbl.headers.forEach((h, idx) => {
      if (idx > 0) {
        c.beginPath();
        c.moveTo(cx, y);
        c.lineTo(cx, y + rowH);
        c.stroke();
      }
      drawClippedCellText(h, cx, y, colWidths[idx], rowH);
      cx += colWidths[idx];
    });
    y += rowH;

    // Data rows
    c.font = '500 12.5px ui-monospace, SFMono-Regular, Menlo, sans-serif';
    tbl.rows.forEach((row) => {
      c.strokeStyle = '#6B7280';
      c.strokeRect(margin, y, innerW, rowH);
      let rx = margin;
      row.forEach((cell, idx) => {
        if (idx > 0) {
          c.beginPath();
          c.moveTo(rx, y);
          c.lineTo(rx, y + rowH);
          c.stroke();
        }
        c.fillStyle = '#111111';
        drawClippedCellText(cell, rx, y, colWidths[idx], rowH);
        rx += colWidths[idx];
      });
      y += rowH;
    });
  };

  sections.forEach((sec) => {
    c.fillStyle = '#1D4ED8';
    c.font = '700 15px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif';
    c.textAlign = 'left';
    c.textBaseline = 'alphabetic';
    c.fillText(sec.title, margin, y);
    y += 10;

    sec.tables.forEach((tbl, idx) => {
      if (idx > 0) y += 8;
      drawTable(tbl);
    });
    y += 28;
  });

  c.fillStyle = '#4B5563';
  c.font = '500 12px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif';
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillText(
    '※ Lee et al.(2004) 기준치는 교두정 Centroid 기준이며, 상악 대구치 중심와(Central Fossa) 계측 시 해석에 유의하세요.',
    margin,
    y
  );

  const num = sanitizeFilenamePart(stu.number, 'nonum');
  const name = sanitizeFilenamePart(stu.name, 'noname');
  const filename = `${num}_${name}_model_report.png`;

  const ok = await downloadCanvasPng(canvas, filename);
  if (ok) {
    showToast(`요약 리포트(${filename})를 저장했습니다.`, 'success');
  } else {
    showToast('요약 리포트 PNG 저장에 실패했습니다.', 'warn');
  }
}

/* ==========================================================================
   초기화 및 이벤트 바인딩 (영구치열 / 혼합치열 전용 탭 구성)
   ========================================================================== */
export function refreshAnalysisUI() {
  const mount = document.getElementById('step3-mount');
  if (!mount) return;

  const inspectorPane = document.getElementById('inspector-pane');
  const prevPaneScroll = inspectorPane ? inspectorPane.scrollTop : 0;

  const state = getState();
  state.analysisOptions = sanitizeAnalysisOptions(state.analysisOptions);

  const isMixed = state.student.dentitionType === 'mixed';
  lastSyncedDentition = state.student.dentitionType || 'permanent';
  lastSyncedGender = state.student.gender || 'F';

  const dentChip = document.getElementById('analysis-dentition-chip');
  if (dentChip) {
    dentChip.textContent = isMixed ? '혼합치열' : '영구치열';
  }

  const tabs = isMixed
    ? [
        { id: 'mixed_ald', label: '혼합+ALD' },
        { id: 'size', label: '사이즈' },
        { id: 'arch', label: '악궁' },
        { id: 'worksheet', label: '워크시트' }
      ]
    : [
        { id: 'ald', label: 'ALD' },
        { id: 'bolton_size', label: '볼턴·사이즈' },
        { id: 'arch', label: '악궁' },
        { id: 'worksheet', label: '워크시트' }
      ];

  // 현재 탭이 해당 치열 구성에 없으면 기본 탭(영구: ald / 혼합: mixed_ald)으로 자동 전환
  if (!tabs.some((t) => t.id === activeSubTab)) {
    activeSubTab = isMixed ? 'mixed_ald' : 'ald';
  }

  const res = computeAllAnalysis();

  let bodyHtml = '';
  if (isMixed) {
    if (activeSubTab === 'mixed_ald') bodyHtml = renderSubTabMixedAld(res);
    else if (activeSubTab === 'size') bodyHtml = renderToothSizeCard(res);
    else if (activeSubTab === 'arch') bodyHtml = renderSubTabArch(res);
    else bodyHtml = renderSubTabWorksheet(res);
  } else {
    if (activeSubTab === 'ald') bodyHtml = renderAldCard(res);
    else if (activeSubTab === 'bolton_size') bodyHtml = renderSubTabBoltonSize(res);
    else if (activeSubTab === 'arch') bodyHtml = renderSubTabArch(res);
    else bodyHtml = renderSubTabWorksheet(res);
  }

  mount.innerHTML = `
    <div class="analysis-subtabs no-print" role="tablist" aria-label="분석 하위 탭">
      ${tabs
        .map(
          (t) =>
            `<button type="button" class="analysis-subtab-btn ${activeSubTab === t.id ? 'active' : ''}" data-subtab="${t.id}">${t.label}</button>`
        )
        .join('')}
    </div>
    <div class="analysis-panel-body">${bodyHtml}</div>
  `;

  bindAnalysisEvents(mount);

  if (inspectorPane) {
    inspectorPane.scrollTop = prevPaneScroll;
  }
}

function bindAnalysisEvents(mount) {
  const state = getState();

  mount.querySelectorAll('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeSubTab = btn.dataset.subtab;
      refreshAnalysisUI();
    });
  });

  mount.querySelectorAll('[data-action="bolton-ref"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.analysisOptions.boltonNormRef = btn.dataset.val;
      refreshAnalysisUI();
      window.modelAppNotifyChange?.();
    });
  });

  mount.querySelectorAll('[data-action="bolton-cause"]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.dataset.scope;
      const val = btn.dataset.val;
      if (scope === 'anterior') {
        state.analysisOptions.boltonAnteriorCause = val;
      } else if (scope === 'overall') {
        state.analysisOptions.boltonOverallCause = val;
      }
      refreshAnalysisUI();
      window.modelAppNotifyChange?.();
    });
  });

  const chkCos = mount.querySelector('#chk-ald-cos');
  if (chkCos) {
    chkCos.addEventListener('change', (e) => {
      state.analysisOptions.applyCosToAld = e.target.checked;
      refreshAnalysisUI();
      window.modelAppNotifyChange?.();
    });
  }

  const selMixed = mount.querySelector('#select-mixed-method');
  if (selMixed) {
    selMixed.addEventListener('change', (e) => {
      state.analysisOptions.preferredMixedMethod = e.target.value;
      refreshAnalysisUI();
      window.modelAppNotifyChange?.();
    });
  }

  mount.querySelectorAll('[data-action="select-mixed-row"]').forEach((row) => {
    row.addEventListener('click', () => {
      const val = row.dataset.val;
      if (val && MIXED_METHOD_LABELS[val]) {
        state.analysisOptions.preferredMixedMethod = val;
        refreshAnalysisUI();
        window.modelAppNotifyChange?.();
      }
    });
  });

  mount.querySelector('#btn-print-worksheet')?.addEventListener('click', printWorksheet);
  mount.querySelector('#btn-export-worksheet-png')?.addEventListener('click', exportWorksheetPng);
}

export function initAnalysis() {
  const state = getState();
  state.analysisOptions = sanitizeAnalysisOptions(state.analysisOptions);

  state.hooks.onStepChange.push((step) => {
    if (step === 3) {
      refreshAnalysisUI();
    }
  });

  state.hooks.onDataChange.push(() => {
    if (
      state.activeStep === 3 &&
      (state.student?.dentitionType !== lastSyncedDentition ||
        state.student?.gender !== lastSyncedGender)
    ) {
      refreshAnalysisUI();
    }
  });

  refreshAnalysisUI();
}