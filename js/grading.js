import {
  VIEW_IDS,
  isNum,
  toNum,
  clamp,
  fmt,
  fmtSigned,
  escapeHtml,
  sanitizeFilenamePart,
  compressCanvasToJpegBase64,
  decodeBase64ToOriginalCanvas,
  downloadBlob,
  downloadJson,
  downloadCanvasPng
} from './utils.js?v=8';

import {
  getState,
  getActiveView,
  showToast,
  updateViewTabDots,
  syncToolbarUI,
  syncEmptyState,
  syncOrientationBadges,
  updateHud,
  syncStudentHeaderUI,
  replaceViewImageFromCanvas,
  clearViewImage,
  restoreViewImageFromBase64
} from './app.js?v=8';

import {
  getCanvasElement,
  renderCanvas,
  requestRender,
  fitImageToCanvas
} from './canvas.js?v=8';
import { syncCalibrationUI } from './calibration.js?v=8';
import {
  computeAllAnalysis,
  getAnalysisSummary,
  getToothWidthMm,
  refreshAnalysisUI
} from './analysis.js?v=8';

const AUTOSAVE_KEY = 'm_kori_100_autosave';
let autosaveTimer = null;

// 관리모드 진입 시 학생모드 원본 스냅샷 보호 및 디코딩 캐시
let studentModeSnapshot = null;
let adminImageLoadToken = 0;
const decodedEmbeddedCache = new WeakMap(); // embeddedImages 객체 -> Map<viewId, HTMLCanvasElement>

const LEGACY_VIEW_ID_MAP = Object.freeze({
  front_occlusion: VIEW_IDS.FRONTAL,
  right_occlusion: VIEW_IDS.RIGHT_BUCCAL,
  left_occlusion: VIEW_IDS.LEFT_BUCCAL,
  lower_lateral_cos: VIEW_IDS.LOWER_COS
});

function normalizeViewId(id) {
  if (typeof id !== 'string') return id;
  return LEGACY_VIEW_ID_MAP[id] || id;
}

function migrateViewIdsDeep(node) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    return node.map((item) => migrateViewIdsDeep(item));
  }

  const out = {};
  Object.entries(node).forEach(([k, v]) => {
    const mappedKey = normalizeViewId(k);
    let nextVal = v;
    if (k === 'viewId' || k === 'activeViewId') {
      nextVal = normalizeViewId(v);
    } else if (v && typeof v === 'object') {
      nextVal = migrateViewIdsDeep(v);
    }

    if (mappedKey !== k && Object.prototype.hasOwnProperty.call(out, mappedKey)) {
      return;
    }
    out[mappedKey] = nextVal;
  });
  return out;
}

function migrateLegacyPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const cloned = JSON.parse(JSON.stringify(payload));

  if (cloned.activeViewId) {
    cloned.activeViewId = normalizeViewId(cloned.activeViewId);
  }
  if (cloned.viewsMeta && typeof cloned.viewsMeta === 'object') {
    cloned.viewsMeta = migrateViewIdsDeep(cloned.viewsMeta);
  }
  if (cloned.views && typeof cloned.views === 'object') {
    cloned.views = migrateViewIdsDeep(cloned.views);
  }
  if (cloned.embeddedImages && typeof cloned.embeddedImages === 'object') {
    const nextEmbedded = {};
    Object.entries(cloned.embeddedImages).forEach(([k, v]) => {
      const mapped = normalizeViewId(k);
      if (mapped !== 'panorama') {
        nextEmbedded[mapped] = v;
      }
    });
    cloned.embeddedImages = nextEmbedded;
  }
  if (cloned.measurements && typeof cloned.measurements === 'object') {
    cloned.measurements = migrateViewIdsDeep(cloned.measurements);
    delete cloned.measurements.panorama;
  }
  return cloned;
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

/* ==========================================================================
   경량 상태 직렬화 (localStorage 전용) vs 이미지 내장 직렬화 (.model_edu / 정답키)
   ========================================================================== */
export function buildLightweightPayload(includeSummary = true) {
  const state = getState();
  const viewsMeta = {};

  state.viewOrder.forEach((id) => {
    const v = state.views[id];
    if (!v) return;
    viewsMeta[id] = {
      fileName: v.fileName || '',
      calibration: {
        p1: v.calibration.p1 ? { x: v.calibration.p1.x, y: v.calibration.p1.y } : null,
        p2: v.calibration.p2 ? { x: v.calibration.p2.x, y: v.calibration.p2.y } : null,
        realMm: v.calibration.realMm,
        mmPerPx: v.calibration.mmPerPx
      },
      symmetry: {
        p1: v.symmetry.p1 ? { x: v.symmetry.p1.x, y: v.symmetry.p1.y } : null,
        p2: v.symmetry.p2 ? { x: v.symmetry.p2.x, y: v.symmetry.p2.y } : null,
        rotationRad: v.symmetry.rotationRad,
        showGrid: Boolean(v.symmetry.showGrid),
        gridStepMm: v.symmetry.gridStepMm || 5,
        hGuideY: v.symmetry.hGuideY
      }
    };
  });

  const cleanMeasurements = JSON.parse(JSON.stringify(state.measurements || {}));
  delete cleanMeasurements.panorama;

  const payload = {
    app: 'm-kori-100',
    version: 5,
    savedAt: new Date().toISOString(),
    student: { ...state.student },
    activeViewId: state.activeViewId,
    viewsMeta,
    measurements: cleanMeasurements,
    analysisOptions: { ...(state.analysisOptions || {}) }
  };

  if (includeSummary) {
    payload.analysisSummary = getAnalysisSummary(state);
  }
  return payload;
}

export function buildExportPayload(includeSummary = true) {
  const state = getState();
  const payload = buildLightweightPayload(includeSummary);
  const embeddedImages = {};

  state.viewOrder.forEach((id) => {
    const v = state.views[id];
    if (!v || !v.cleanCanvas) return;
    const compressed = compressCanvasToJpegBase64(v.cleanCanvas, 1800, 0.80);
    if (compressed) {
      embeddedImages[id] = compressed;
    }
  });

  if (Object.keys(embeddedImages).length > 0) {
    payload.embeddedImages = embeddedImages;
  }
  return payload;
}

function buildExportPayloadFromStudentSnapshot() {
  const state = getState();
  if (!studentModeSnapshot) {
    return buildExportPayload(true);
  }

  const snap = studentModeSnapshot;
  const viewsMeta = {};
  const embeddedImages = {};

  state.viewOrder.forEach((id) => {
    const sv = snap.views[id];
    if (!sv) return;
    viewsMeta[id] = {
      fileName: sv.fileName || '',
      calibration: JSON.parse(JSON.stringify(sv.calibration)),
      symmetry: JSON.parse(JSON.stringify(sv.symmetry))
    };
    if (sv.cleanCanvas) {
      const compressed = compressCanvasToJpegBase64(sv.cleanCanvas, 1800, 0.80);
      if (compressed) {
        embeddedImages[id] = compressed;
      }
    }
  });

  const snapStateLike = {
    config: state.config,
    student: snap.student,
    viewsMeta,
    measurements: snap.measurements,
    analysisOptions: snap.analysisOptions
  };

  const payload = {
    app: 'm-kori-100',
    version: 5,
    savedAt: new Date().toISOString(),
    student: { ...snap.student },
    activeViewId: snap.activeViewId,
    viewsMeta,
    measurements: JSON.parse(JSON.stringify(snap.measurements || {})),
    analysisOptions: { ...(snap.analysisOptions || {}) },
    analysisSummary: getAnalysisSummary(snapStateLike)
  };

  if (Object.keys(embeddedImages).length > 0) {
    payload.embeddedImages = embeddedImages;
  }
  return payload;
}

export async function applyLightweightPayload(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object') return false;
  const payload = migrateLegacyPayload(rawPayload);
  const state = getState();

  if (payload.student && typeof payload.student === 'object') {
    state.student = {
      ...state.student,
      ...payload.student
    };
  }

  const viewsSrc = payload.viewsMeta || payload.views || {};
  Object.keys(viewsSrc).forEach((rawId) => {
    const id = normalizeViewId(rawId);
    const target = state.views[id];
    const saved = viewsSrc[rawId];
    if (!target || !saved) return;

    if (typeof saved.fileName === 'string') {
      target.fileName = saved.fileName;
    }
    if (saved.calibration) {
      target.calibration = {
        ...target.calibration,
        ...saved.calibration
      };
    }
    if (saved.symmetry) {
      target.symmetry = {
        ...target.symmetry,
        ...saved.symmetry
      };
    }
  });

  if (payload.measurements && typeof payload.measurements === 'object') {
    state.measurements = {
      teeth: {},
      availableSpace: {},
      arch: {},
      occlusion: {},
      cos: {},
      ...payload.measurements
    };
    delete state.measurements.panorama;
  }

  if (payload.analysisOptions && typeof payload.analysisOptions === 'object') {
    state.analysisOptions = {
      ...state.analysisOptions,
      ...payload.analysisOptions
    };
  }

  // 내장 이미지가 포함되어 있으면 원본 해상도(originalWidth × originalHeight)로 복원
  if (payload.embeddedImages && typeof payload.embeddedImages === 'object') {
    const restoreTasks = Object.entries(payload.embeddedImages).map(async ([rawId, imgObj]) => {
      const id = normalizeViewId(rawId);
      const target = state.views[id];
      if (!target || !imgObj || !imgObj.base64) return;
      try {
        await restoreViewImageFromBase64(target, imgObj, {
          fileName: viewsSrc[id]?.fileName || target.fileName || `${id}.jpg`
        });
      } catch (err) {
        console.warn(`[m-kori-100] 내장 이미지 복원 실패 (${id}):`, err);
      }
    });
    await Promise.all(restoreTasks);
  }

  syncStudentHeaderUI();
  updateViewTabDots();
  syncToolbarUI();
  syncEmptyState();
  syncOrientationBadges();
  syncCalibrationUI();
  updateHud();
  state.hooks?.refreshMeasurement?.();
  refreshAnalysisUI();
  requestRender();
  return true;
}

/* ==========================================================================
   localStorage 임시 저장 및 자동 저장 / 복원 (이미지 제외 경량 전용)
   ========================================================================== */
export function saveAutoDraft(silent = false) {
  const state = getState();
  // 관리모드 열람 중에는 학생모드 임시저장을 덮어쓰지 않음
  if (state?.isAdminMode) return;

  try {
    const payload = buildLightweightPayload(false);
    window.localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(payload));
    if (!silent) {
      showToast('현재 작업 상태를 브라우저에 임시 저장했습니다.', 'success');
    }
  } catch (err) {
    console.warn('[m-kori-100] 임시 저장 실패:', err);
    if (!silent) {
      showToast('임시 저장에 실패했습니다. (Safari 개인정보 보호 모드 확인)', 'warn');
    }
  }
}

export function scheduleAutoSave() {
  const state = getState();
  if (state?.isAdminMode) return;

  if (autosaveTimer) {
    window.clearTimeout(autosaveTimer);
  }
  autosaveTimer = window.setTimeout(() => {
    saveAutoDraft(true);
  }, 800);
}

export async function promptRestoreAutoDraft() {
  try {
    const raw = window.localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    const savedTime = saved.savedAt ? new Date(saved.savedAt).toLocaleString('ko-KR') : '최근';
    const stuInfo = [saved.student?.number, saved.student?.name].filter(Boolean).join(' ');
    const msg = `이전에 임시 저장된 작업(${stuInfo || '미입력'}, ${savedTime})이 있습니다.\n복원하시겠습니까?`;

    if (window.confirm(msg)) {
      await applyLightweightPayload(saved);
      showToast('임시 저장된 작업을 복원했습니다.', 'success');
    }
  } catch (err) {
    console.warn('[m-kori-100] 임시 저장 복원 건너뜀:', err);
  }
}

/* ==========================================================================
   .model_edu 파일 저장/제출 (이미지 내장) 및 불러오기
   ========================================================================== */
function showSubmissionModal(filename, classroomUrl) {
  const modal = document.getElementById('submission-modal');
  const fnEl = document.getElementById('submission-modal-filename');
  const linkEl = document.getElementById('submission-classroom-link');
  if (!modal || !fnEl || !linkEl) return;

  fnEl.textContent = filename;
  linkEl.href = classroomUrl;
  modal.classList.remove('hidden');
}

export function exportModelEduFile() {
  const state = getState();
  const num = String(state.student.number || '').trim();
  const name = String(state.student.name || '').trim();

  if (!num || !name) {
    showToast('제출 전 상단에 학생 번호와 이름을 모두 입력하세요.', 'warn');
    if (!num) {
      document.getElementById('student-number')?.focus();
    } else {
      document.getElementById('student-name')?.focus();
    }
    return;
  }

  const payload = buildExportPayload(true);
  const safeNum = sanitizeFilenamePart(num, 'nonum');
  const safeName = sanitizeFilenamePart(name, 'noname');
  const filename = `${safeNum}_${safeName}_model.model_edu`;

  downloadJson(payload, filename);
  saveAutoDraft(true);
  const imgCount = payload.embeddedImages ? Object.keys(payload.embeddedImages).length : 0;
  showToast(
    imgCount > 0
      ? `제출 파일(${filename}, 모형 이미지 ${imgCount}장 내장)을 저장했습니다.`
      : `제출 파일(${filename})을 저장했습니다.`,
    'success'
  );

  const classroomUrl = state.config?.project?.classroomUrl;
  if (classroomUrl && typeof classroomUrl === 'string' && classroomUrl.trim() !== '') {
    showSubmissionModal(filename, classroomUrl.trim());
  }
}

export async function importModelEduFile(file) {
  if (!file) return;
  try {
    const text = await file.text();
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || (!data.measurements && !data.viewsMeta && !data.views)) {
      throw new Error('올바른 .model_edu 파일 형식이 아닙니다.');
    }
    await applyLightweightPayload(data);
    saveAutoDraft(true);
    const imgCount = data.embeddedImages ? Object.keys(data.embeddedImages).length : 0;
    showToast(
      imgCount > 0
        ? `작업 파일('${file.name}')과 내장 이미지 ${imgCount}장을 복원했습니다.`
        : `작업 파일('${file.name}')을 불러왔습니다.`,
      'success'
    );
  } catch (err) {
    showToast(`파일 불러오기 실패: ${err.message}`, 'warn');
  }
}

/* ==========================================================================
   관리모드 진입/복귀 스냅샷 보호 & 학생 내장 이미지 자동 표시
   ========================================================================== */
function captureStudentModeSnapshot() {
  const state = getState();
  const viewsSnap = {};
  state.viewOrder.forEach((id) => {
    const v = state.views[id];
    if (!v) return;
    viewsSnap[id] = {
      fileName: v.fileName || '',
      cleanCanvas: v.cleanCanvas || null,
      width: v.width,
      height: v.height,
      zoom: v.zoom,
      panX: v.panX,
      panY: v.panY,
      calibration: JSON.parse(JSON.stringify(v.calibration)),
      symmetry: JSON.parse(JSON.stringify(v.symmetry))
    };
  });

  studentModeSnapshot = {
    student: { ...state.student },
    activeViewId: state.activeViewId,
    views: viewsSnap,
    measurements: JSON.parse(JSON.stringify(state.measurements || {})),
    analysisOptions: { ...(state.analysisOptions || {}) }
  };
}

function restoreStudentModeSnapshot() {
  if (!studentModeSnapshot) return;
  const state = getState();
  const snap = studentModeSnapshot;

  state.student = { ...snap.student };
  state.measurements = JSON.parse(JSON.stringify(snap.measurements || {}));
  state.analysisOptions = { ...(snap.analysisOptions || {}) };

  state.viewOrder.forEach((id) => {
    const v = state.views[id];
    const sv = snap.views[id];
    if (!v || !sv) return;

    v.calibration = JSON.parse(JSON.stringify(sv.calibration));
    v.symmetry = JSON.parse(JSON.stringify(sv.symmetry));

    if (sv.cleanCanvas) {
      replaceViewImageFromCanvas(v, sv.cleanCanvas, {
        resetGeometry: false,
        reuseCanvas: true,
        newFileName: sv.fileName
      });
      v.zoom = sv.zoom;
      v.panX = sv.panX;
      v.panY = sv.panY;
    } else {
      clearViewImage(v);
    }
  });

  studentModeSnapshot = null;

  syncStudentHeaderUI();
  updateViewTabDots();
  syncToolbarUI();
  syncEmptyState();
  syncOrientationBadges();
  syncCalibrationUI();
  updateHud();
  state.hooks?.refreshMeasurement?.();
  refreshAnalysisUI();
  requestRender();
}

async function getDecodedCanvasFromEmbedded(embeddedImages, viewId) {
  if (!embeddedImages || typeof embeddedImages !== 'object') return null;
  const imgObj = embeddedImages[viewId];
  if (!imgObj || !imgObj.base64) return null;

  let cacheMap = decodedEmbeddedCache.get(embeddedImages);
  if (!cacheMap) {
    cacheMap = new Map();
    decodedEmbeddedCache.set(embeddedImages, cacheMap);
  }
  if (cacheMap.has(viewId)) {
    return cacheMap.get(viewId);
  }

  const origW = imgObj.originalWidth || imgObj.width;
  const origH = imgObj.originalHeight || imgObj.height;
  const canvas = await decodeBase64ToOriginalCanvas(imgObj.base64, origW, origH);
  cacheMap.set(viewId, canvas);
  return canvas;
}

async function applyAdminDisplayImagesForSelection() {
  const state = getState();
  if (!state.isAdminMode) return;

  const g = state.grading;
  const entry =
    g && g.selectedStudentIndex >= 0 && g.students[g.selectedStudentIndex]
      ? g.students[g.selectedStudentIndex]
      : null;

  const studentEmbedded = entry?.raw?.embeddedImages || null;
  const keyEmbedded = g?.answerKey?.embeddedImages || null;
  const primaryViewsMeta = entry?.raw?.viewsMeta || entry?.raw?.views || {};
  const keyViewsMeta = g?.answerKey?.viewsMeta || g?.answerKey?.views || {};

  // 학생과 정답 모두 내장 이미지가 없으면 현재 캔버스 이미지(학생모드에서 로드된 사진)를 그대로 유지
  const hasAnyEmbedded = Boolean(
    (studentEmbedded && Object.keys(studentEmbedded).length > 0) ||
      (keyEmbedded && Object.keys(keyEmbedded).length > 0)
  );
  if (!hasAnyEmbedded) {
    return;
  }

  const myToken = ++adminImageLoadToken;

  const decodedList = await Promise.all(
    state.viewOrder.map(async (viewId) => {
      let canvas = null;
      let fileName = '';

      if (studentEmbedded && studentEmbedded[viewId]) {
        try {
          canvas = await getDecodedCanvasFromEmbedded(studentEmbedded, viewId);
          fileName = primaryViewsMeta[viewId]?.fileName || `${viewId}.jpg`;
        } catch (err) {
          console.warn(`[m-kori-100] 학생 내장 이미지 디코딩 실패 (${viewId}):`, err);
        }
      }

      if (!canvas && keyEmbedded && keyEmbedded[viewId]) {
        try {
          canvas = await getDecodedCanvasFromEmbedded(keyEmbedded, viewId);
          fileName = keyViewsMeta[viewId]?.fileName || `${viewId}.jpg`;
        } catch (err) {
          console.warn(`[m-kori-100] 정답 내장 이미지 디코딩 실패 (${viewId}):`, err);
        }
      }

      return { viewId, canvas, fileName };
    })
  );

  // 빠르게 학생을 전환해 최신 요청이 아닐 경우 폐기
  if (myToken !== adminImageLoadToken || !state.isAdminMode) {
    return;
  }

  decodedList.forEach(({ viewId, canvas, fileName }) => {
    const view = state.views[viewId];
    if (!view) return;

    const metaRef = keyViewsMeta[viewId] || primaryViewsMeta[viewId];
    if (metaRef?.symmetry && isNum(metaRef.symmetry.rotationRad)) {
      view.symmetry.rotationRad = metaRef.symmetry.rotationRad;
    } else {
      view.symmetry.rotationRad = 0;
    }

    if (canvas) {
      replaceViewImageFromCanvas(view, canvas, {
        resetGeometry: false,
        reuseCanvas: true,
        newFileName: fileName
      });
      fitImageToCanvas(view);
    } else if (studentModeSnapshot?.views?.[viewId]?.cleanCanvas) {
      const sv = studentModeSnapshot.views[viewId];
      replaceViewImageFromCanvas(view, sv.cleanCanvas, {
        resetGeometry: false,
        reuseCanvas: true,
        newFileName: sv.fileName
      });
      fitImageToCanvas(view);
    } else {
      clearViewImage(view);
    }
  });

  updateViewTabDots();
  syncToolbarUI();
  syncEmptyState();
  syncOrientationBadges();
  updateHud();
  requestRender();
}

/* ==========================================================================
   관리모드 자동 채점 엔진 (정답 vs 학생 · 점수/코멘트 보존)
   ========================================================================== */
function getCalMmPerPx(dataset, viewId) {
  const vm = dataset?.viewsMeta || dataset?.views || {};
  const v = vm[viewId];
  const val = v?.calibration?.mmPerPx;
  return isNum(val) && val > 0 ? val : null;
}

function computeCalibrationErrorForView(studentRaw, keyRaw, preferredViewId) {
  let calViewId = preferredViewId || VIEW_IDS.UPPER_OCCLUSAL;
  let keyCal = getCalMmPerPx(keyRaw, calViewId);
  let stuCal = getCalMmPerPx(studentRaw, calViewId);

  if (!keyCal) {
    calViewId = VIEW_IDS.UPPER_OCCLUSAL;
    keyCal = getCalMmPerPx(keyRaw, calViewId);
    stuCal = getCalMmPerPx(studentRaw, calViewId);
  }

  const calErrPct =
    isNum(keyCal) && keyCal > 0 && isNum(stuCal)
      ? (Math.abs(stuCal - keyCal) / keyCal) * 100
      : null;

  return { calViewId, keyCal, stuCal, calErrPct };
}

function evaluateStudentAgainstKey(studentRaw, keyRaw, fileName, prevFeedback = null) {
  const state = getState();
  const activeViewId = state.activeViewId || VIEW_IDS.UPPER_OCCLUSAL;

  const keyStateLike = {
    config: state.config,
    student: keyRaw?.student || state.student,
    viewsMeta: keyRaw?.viewsMeta || keyRaw?.views || {},
    measurements: keyRaw?.measurements || {},
    analysisOptions: keyRaw?.analysisOptions || state.analysisOptions
  };

  const stuStateLike = {
    config: state.config,
    student: studentRaw?.student || keyStateLike.student,
    viewsMeta: studentRaw?.viewsMeta || studentRaw?.views || {},
    measurements: studentRaw?.measurements || {},
    analysisOptions: keyRaw?.analysisOptions || studentRaw?.analysisOptions || state.analysisOptions
  };

  const keyAnalysis = keyRaw ? computeAllAnalysis(keyStateLike) : null;
  const stuAnalysis = computeAllAnalysis(stuStateLike);

  // 1. 캘리브레이션 오차(%) — 활성 뷰 우선, 없으면 UPPER_OCCLUSAL 기준
  const { calViewId, keyCal, stuCal, calErrPct } = computeCalibrationErrorForView(
    studentRaw,
    keyRaw,
    activeViewId
  );

  // 2. 치아 폭경 MAE(mm) 및 최대 오차 치아
  const toothDiffs = [];
  let sumAbsTooth = 0;
  let maxToothErr = -1;
  let maxToothFdi = null;

  const keyTeeth = keyRaw?.measurements?.teeth || {};
  const stuTeeth = studentRaw?.measurements?.teeth || {};
  const allFdiSet = new Set([...Object.keys(keyTeeth), ...Object.keys(stuTeeth)]);
  const sortedFdis = Array.from(allFdiSet).sort();

  sortedFdis.forEach((fdi) => {
    const kw = keyRaw ? getToothWidthMm(keyRaw.measurements, fdi, keyStateLike) : null;
    const sw = getToothWidthMm(studentRaw.measurements, fdi, stuStateLike);
    const diff = isNum(kw) && isNum(sw) ? sw - kw : null;
    const absDiff = isNum(diff) ? Math.abs(diff) : null;

    toothDiffs.push({ fdi, keyVal: kw, stuVal: sw, diff, absDiff });
    if (isNum(absDiff)) {
      sumAbsTooth += absDiff;
      if (absDiff > maxToothErr) {
        maxToothErr = absDiff;
        maxToothFdi = fdi;
      }
    }
  });

  const comparedToothCount = toothDiffs.filter((t) => isNum(t.absDiff)).length;
  const toothMae = comparedToothCount > 0 ? sumAbsTooth / comparedToothCount : null;

  // 3. 항목별 오차 (학생 - 정답)
  const diffOrNull = (s, k) => (isNum(s) && isNum(k) ? s - k : null);
  const absOrNull = (v) => (isNum(v) ? Math.abs(v) : null);

  const upperAvailErr = diffOrNull(stuAnalysis.ald.upperAvail.total, keyAnalysis?.ald.upperAvail.total);
  const lowerAvailErr = diffOrNull(stuAnalysis.ald.lowerAvail.total, keyAnalysis?.ald.lowerAvail.total);
  const upperAldErr = diffOrNull(stuAnalysis.ald.upperRawAld, keyAnalysis?.ald.upperRawAld);
  const lowerAldErr = diffOrNull(stuAnalysis.ald.lowerRawAld, keyAnalysis?.ald.lowerRawAld);
  const boltonArErr = diffOrNull(stuAnalysis.bolton.anterior.ratio, keyAnalysis?.bolton.anterior.ratio);
  const boltonOrErr = diffOrNull(stuAnalysis.bolton.overall.ratio, keyAnalysis?.bolton.overall.ratio);
  const cosErr = diffOrNull(stuAnalysis.ald.cosMm, keyAnalysis?.ald.cosMm);

  return {
    fileName,
    studentNumber: studentRaw?.student?.number || '-',
    studentName: studentRaw?.student?.name || fileName.replace(/\.model_edu$/i, ''),
    score: prevFeedback && isNum(prevFeedback.score) ? prevFeedback.score : null,
    comment: prevFeedback && typeof prevFeedback.comment === 'string' ? prevFeedback.comment : '',
    raw: studentRaw,
    keyAnalysis,
    stuAnalysis,
    metrics: {
      calViewId,
      keyCal,
      stuCal,
      calErrPct,
      toothMae,
      comparedToothCount,
      maxToothFdi,
      maxToothErr: maxToothErr >= 0 ? maxToothErr : null,
      upperAvailErr,
      lowerAvailErr,
      upperAldErr,
      lowerAldErr,
      boltonArErr,
      boltonOrErr,
      cosErr,
      upperAvailAbs: absOrNull(upperAvailErr),
      lowerAvailAbs: absOrNull(lowerAvailErr),
      upperAldAbs: absOrNull(upperAldErr),
      lowerAldAbs: absOrNull(lowerAldErr),
      boltonArAbs: absOrNull(boltonArErr),
      boltonOrAbs: absOrNull(boltonOrErr),
      cosAbs: absOrNull(cosErr)
    },
    toothDiffs
  };
}

function recomputeAllStudents() {
  const state = getState();
  const g = state.grading;
  if (!g) return;
  g.students = g.students.map((entry) =>
    evaluateStudentAgainstKey(entry.raw, g.answerKey, entry.fileName, {
      score: entry.score,
      comment: entry.comment
    })
  );
}

function updateStudentsCalibrationErrorForActiveView() {
  const state = getState();
  const g = state.grading;
  if (!g || !Array.isArray(g.students) || g.students.length === 0) return;

  const activeViewId = state.activeViewId || VIEW_IDS.UPPER_OCCLUSAL;
  g.students.forEach((entry) => {
    const cal = computeCalibrationErrorForView(entry.raw, g.answerKey, activeViewId);
    entry.metrics.calViewId = cal.calViewId;
    entry.metrics.keyCal = cal.keyCal;
    entry.metrics.stuCal = cal.stuCal;
    entry.metrics.calErrPct = cal.calErrPct;
  });
}

async function importStudentFiles(fileList) {
  const state = getState();
  const g = state.grading;
  const files = Array.from(fileList || []).filter((f) =>
    /\.(model_edu|json)$/i.test(f.name)
  );
  if (files.length === 0) {
    showToast('불러올 수 있는 .model_edu 또는 .json 파일이 없습니다.', 'warn');
    return;
  }

  let loaded = 0;
  for (const file of files) {
    try {
      const parsed = migrateLegacyPayload(JSON.parse(await file.text()));
      const existingIdx = g.students.findIndex((s) => s.fileName === file.name);
      const prevFeedback =
        existingIdx >= 0
          ? { score: g.students[existingIdx].score, comment: g.students[existingIdx].comment }
          : null;
      const evaluated = evaluateStudentAgainstKey(parsed, g.answerKey, file.name, prevFeedback);
      if (existingIdx >= 0) {
        g.students[existingIdx] = evaluated;
      } else {
        g.students.push(evaluated);
      }
      loaded += 1;
    } catch (err) {
      console.warn(`[m-kori-100] 학생 파일 파싱 실패 (${file.name}):`, err);
    }
  }

  if (loaded > 0 && g.selectedStudentIndex < 0) {
    g.selectedStudentIndex = 0;
  }

  refreshGradingUI();
  await applyAdminDisplayImagesForSelection();
  requestRender();
  showToast(`${loaded}개의 학생 과제 파일을 불러왔습니다.`, 'success');
}

function selectStudentByIndex(idx, scrollIntoView = false) {
  const state = getState();
  const g = state.grading;
  if (!g || g.students.length === 0) return;
  const nextIdx = clamp(idx, 0, g.students.length - 1);
  if (nextIdx === g.selectedStudentIndex) return;

  g.selectedStudentIndex = nextIdx;
  refreshGradingUI();
  applyAdminDisplayImagesForSelection();
  requestRender();

  if (scrollIntoView) {
    const item = document.querySelector(`#admin-student-list [data-student-idx="${nextIdx}"]`);
    item?.scrollIntoView({ block: 'nearest' });
  }
}

/* ==========================================================================
   CSV 내보내기 (점수 · 피드백 코멘트 포함 · UTF-8 BOM)
   ========================================================================== */
function exportGradingCsv() {
  const state = getState();
  const students = state.grading?.students || [];
  if (students.length === 0) {
    showToast('내보낼 학생 채점 데이터가 없습니다.', 'warn');
    return;
  }

  const headers = [
    '번호',
    '이름',
    '파일명',
    '점수',
    '피드백코멘트',
    '캘리브레이션오차(%)',
    '치아폭경MAE(mm)',
    '최대오차치아',
    '최대치아오차(mm)',
    '상악가용공간오차(mm)',
    '하악가용공간오차(mm)',
    '상악ALD오차(mm)',
    '하악ALD오차(mm)',
    'Bolton_AR오차(%p)',
    'Bolton_OR오차(%p)',
    'COS오차(mm)'
  ];

  const csvCell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    if (/[",\r\n]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const rows = students.map((s) => {
    const m = s.metrics;
    return [
      s.studentNumber,
      s.studentName,
      s.fileName,
      isNum(s.score) ? s.score : '',
      s.comment || '',
      isNum(m.calErrPct) ? m.calErrPct.toFixed(2) : '',
      isNum(m.toothMae) ? m.toothMae.toFixed(3) : '',
      m.maxToothFdi ? `#${m.maxToothFdi}` : '',
      isNum(m.maxToothErr) ? m.maxToothErr.toFixed(2) : '',
      isNum(m.upperAvailErr) ? m.upperAvailErr.toFixed(2) : '',
      isNum(m.lowerAvailErr) ? m.lowerAvailErr.toFixed(2) : '',
      isNum(m.upperAldErr) ? m.upperAldErr.toFixed(2) : '',
      isNum(m.lowerAldErr) ? m.lowerAldErr.toFixed(2) : '',
      isNum(m.boltonArErr) ? m.boltonArErr.toFixed(2) : '',
      isNum(m.boltonOrErr) ? m.boltonOrErr.toFixed(2) : '',
      isNum(m.cosErr) ? m.cosErr.toFixed(2) : ''
    ]
      .map(csvCell)
      .join(',');
  });

  const csvContent = '\uFEFF' + [headers.map(csvCell).join(','), ...rows].join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const filename = `m-kori-100_grading_${new Date().toISOString().slice(0, 10)}.csv`;
  downloadBlob(blob, filename);

  showToast(`채점 결과 CSV(${students.length}명)를 저장했습니다.`, 'success');
}

/* ==========================================================================
   현재 뷰 교정 화면 피드백 PNG 저장 (상단 헤더 합성)
   ========================================================================== */
function wrapCanvasText(ctx, text, maxWidth, maxLines = 3) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  const paragraphs = raw.split(/\r?\n/);
  const lines = [];

  for (const para of paragraphs) {
    let current = '';
    for (const ch of para) {
      const test = current + ch;
      if (ctx.measureText(test).width > maxWidth && current.length > 0) {
        lines.push(current);
        current = ch;
        if (lines.length >= maxLines) return lines;
      } else {
        current = test;
      }
    }
    if (current) {
      lines.push(current);
      if (lines.length >= maxLines) return lines;
    }
  }
  return lines.slice(0, maxLines);
}

async function exportFeedbackPng() {
  const state = getState();
  const g = state.grading;
  const view = getActiveView();
  const mainCanvas = getCanvasElement();
  const entry =
    g && g.selectedStudentIndex >= 0 && g.students[g.selectedStudentIndex]
      ? g.students[g.selectedStudentIndex]
      : null;

  if (!view || !view.image || !mainCanvas) {
    showToast('먼저 현재 뷰에 모형 이미지를 불러오세요.', 'warn');
    return;
  }

  if (!entry) {
    showToast('피드백 이미지를 저장할 학생을 좌측 명단에서 선택하세요.', 'warn');
    return;
  }

  // 최신 고스팅 오버레이가 그려진 캔버스 상태 확보
  renderCanvas();

  const srcW = mainCanvas.width;
  const srcH = mainCanvas.height;
  const scale = Math.max(1, srcW / Math.max(1, mainCanvas.clientWidth || srcW));
  const m = entry.metrics;

  const padX = Math.round(18 * scale);
  const padY = Math.round(14 * scale);
  const titleFontSize = Math.round(16 * scale);
  const metaFontSize = Math.round(12.5 * scale);
  const commentFontSize = Math.round(12 * scale);
  const lineH = Math.round(18 * scale);

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  mCtx.font = `500 ${commentFontSize}px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif`;
  const commentPrefix = '코멘트: ';
  const commentText = entry.comment && entry.comment.trim() ? entry.comment.trim() : '없음';
  const commentLines = wrapCanvasText(
    mCtx,
    `${commentPrefix}${commentText}`,
    Math.max(200, srcW - padX * 2),
    3
  );

  const headerH =
    padY * 2 +
    Math.round(24 * scale) +
    Math.round(22 * scale) +
    commentLines.length * lineH +
    Math.round(6 * scale);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = srcW;
  outCanvas.height = headerH + srcH;
  const c = outCanvas.getContext('2d');

  // 상단 헤더 배경
  c.fillStyle = '#18181B';
  c.fillRect(0, 0, srcW, headerH);
  c.fillStyle = '#3B82F6';
  c.fillRect(0, 0, srcW, Math.round(3 * scale));

  let y = padY + titleFontSize;
  const scoreLabel = isNum(entry.score) ? `${entry.score}점` : '미채점';
  const headerTitle = `[m-kori-100 교정 피드백] ${entry.studentNumber} ${entry.studentName}  |  뷰: ${view.label}  |  점수: ${scoreLabel}`;

  c.fillStyle = '#F4F4F5';
  c.font = `700 ${titleFontSize}px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif`;
  c.textAlign = 'left';
  c.textBaseline = 'alphabetic';
  c.fillText(headerTitle, padX, y);

  y += Math.round(22 * scale);
  const summaryLine =
    `Cal 오차: ${fmt(m.calErrPct, 1, '%')}   |   치아 MAE: ${fmt(m.toothMae, 2, ' mm')}   |   ` +
    `상악 ALD 오차: ${fmtSigned(m.upperAldErr, 2, ' mm')}   |   하악 ALD 오차: ${fmtSigned(m.lowerAldErr, 2, ' mm')}   |   ` +
    `Bolton AR/OR 오차: ${fmtSigned(m.boltonArErr, 1, '%p')} / ${fmtSigned(m.boltonOrErr, 1, '%p')}`;

  c.fillStyle = '#93C5FD';
  c.font = `600 ${metaFontSize}px ui-monospace, SFMono-Regular, Menlo, sans-serif`;
  c.fillText(summaryLine, padX, y);

  y += Math.round(20 * scale);
  c.fillStyle = '#E4E4E7';
  c.font = `500 ${commentFontSize}px -apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", sans-serif`;
  commentLines.forEach((line) => {
    c.fillText(line, padX, y);
    y += lineH;
  });

  // 구분선
  c.strokeStyle = '#3F3F46';
  c.lineWidth = Math.max(1, Math.round(scale));
  c.beginPath();
  c.moveTo(0, headerH - 0.5);
  c.lineTo(srcW, headerH - 0.5);
  c.stroke();

  // 메인 캔버스 합성
  c.drawImage(mainCanvas, 0, headerH);

  const safeNum = sanitizeFilenamePart(entry.studentNumber, 'nonum');
  const safeName = sanitizeFilenamePart(entry.studentName, 'noname');
  const filename = `${safeNum}_${safeName}_${view.id}_feedback.png`;

  const ok = await downloadCanvasPng(outCanvas, filename);
  if (ok) {
    showToast(`교정 피드백 화면(${filename})을 저장했습니다.`, 'success');
  } else {
    showToast('교정 피드백 PNG 저장에 실패했습니다.', 'warn');
  }
}

/* ==========================================================================
   좌측 20% 사이드바 (#admin-sidebar) 렌더링
   ========================================================================== */
function renderAdminSidebar() {
  const state = getState();
  const g = state.grading;
  if (!g) return;

  const countBadge = document.getElementById('admin-student-count');
  if (countBadge) {
    countBadge.textContent = `${g.students.length}명`;
    countBadge.className = `status-badge ${g.students.length > 0 ? 'status-progress' : 'status-pending'}`;
  }

  const keyStatus = document.getElementById('admin-key-status');
  if (keyStatus) {
    const hasKey = Boolean(g.answerKey);
    keyStatus.textContent = hasKey ? '로드됨' : '미로드';
    keyStatus.className = `status-badge ${hasKey ? 'status-ok' : 'status-pending'}`;
  }

  const listEl = document.getElementById('admin-student-list');
  if (!listEl) return;

  if (g.students.length === 0) {
    listEl.innerHTML =
      '<div class="admin-student-empty">불러온 학생 과제가 없습니다.<br>위 영역에 .model_edu 파일을 놓으세요.</div>';
    return;
  }

  listEl.innerHTML = g.students
    .map((s, idx) => {
      const m = s.metrics;
      const isSel = idx === g.selectedStudentIndex;
      const hasScore = isNum(s.score);
      const scoreBadge = hasScore
        ? `<span class="status-badge status-ok" data-sidebar-score="${idx}">${s.score}점</span>`
        : `<span class="status-badge status-pending" data-sidebar-score="${idx}">미채점</span>`;

      return `
        <button type="button" class="admin-student-item ${isSel ? 'selected' : ''}" role="option" aria-selected="${isSel ? 'true' : 'false'}" data-student-idx="${idx}">
          <div class="admin-student-item-top">
            <span class="admin-student-name">${escapeHtml(s.studentNumber)} ${escapeHtml(s.studentName)}</span>
            ${scoreBadge}
          </div>
          <div class="admin-student-meta">
            <span>MAE ${fmt(m.toothMae, 2, 'mm')}</span>
            <span>Cal ${fmt(m.calErrPct, 1, '%')}</span>
          </div>
        </button>
      `;
    })
    .join('');

  listEl.querySelectorAll('[data-student-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      selectStudentByIndex(Number(btn.dataset.studentIdx), false);
    });
  });
}

function updateSidebarScoreBadgeInPlace(idx, score) {
  const badge = document.querySelector(`#admin-student-list [data-sidebar-score="${idx}"]`);
  if (!badge) return;
  if (isNum(score)) {
    badge.textContent = `${score}점`;
    badge.className = 'status-badge status-ok';
  } else {
    badge.textContent = '미채점';
    badge.className = 'status-badge status-pending';
  }
}

/* ==========================================================================
   우측 28% 관리모드 인스펙터 (#admin-mount) 렌더링
   ========================================================================== */
function renderSelectedStudentDetail(entry, selectedIdx) {
  if (!entry) {
    return `
      <section class="panel-card">
        <p class="helper-text">좌측 학생 제출 명단에서 학생을 선택하면 오차 상세 표, 점수·코멘트 입력 및 고스트 비교가 표시됩니다.</p>
      </section>
    `;
  }

  const kA = entry.keyAnalysis;
  const sA = entry.stuAnalysis;
  const m = entry.metrics;

  const summaryItems = [
    ['캘리브레이션 (mm/px)', fmt(m.keyCal, 5), fmt(m.stuCal, 5), fmt(m.calErrPct, 2, '%')],
    ['상악 가용공간 (mm)', fmt(kA?.ald.upperAvail.total, 2), fmt(sA.ald.upperAvail.total, 2), fmtSigned(m.upperAvailErr, 2)],
    ['하악 가용공간 (mm)', fmt(kA?.ald.lowerAvail.total, 2), fmt(sA.ald.lowerAvail.total, 2), fmtSigned(m.lowerAvailErr, 2)],
    ['상악 ALD (mm)', fmtSigned(kA?.ald.upperRawAld, 2), fmtSigned(sA.ald.upperRawAld, 2), fmtSigned(m.upperAldErr, 2)],
    ['하악 ALD (mm)', fmtSigned(kA?.ald.lowerRawAld, 2), fmtSigned(sA.ald.lowerRawAld, 2), fmtSigned(m.lowerAldErr, 2)],
    ['Bolton AR (%)', fmt(kA?.bolton.anterior.ratio, 2), fmt(sA.bolton.anterior.ratio, 2), fmtSigned(m.boltonArErr, 2, '%p')],
    ['Bolton OR (%)', fmt(kA?.bolton.overall.ratio, 2), fmt(sA.bolton.overall.ratio, 2), fmtSigned(m.boltonOrErr, 2, '%p')],
    ['COS (mm)', fmt(kA?.ald.cosMm, 2), fmt(sA.ald.cosMm, 2), fmtSigned(m.cosErr, 2)]
  ];

  const toothRowsHtml = entry.toothDiffs
    .map((t) => {
      const cls = isNum(t.absDiff) ? (t.absDiff > 0.5 ? 'z-danger' : t.absDiff > 0.3 ? 'z-warn' : 'z-ok') : '';
      return `
        <tr>
          <td class="col-center mono">#${escapeHtml(t.fdi)}</td>
          <td class="mono">${fmt(t.keyVal, 2)}</td>
          <td class="mono">${fmt(t.stuVal, 2)}</td>
          <td class="mono ${cls}">${fmtSigned(t.diff, 2)}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">선택 학생: ${escapeHtml(entry.studentNumber)} ${escapeHtml(entry.studentName)}</h3>
        <span class="status-badge ${isNum(m.toothMae) ? (m.toothMae <= 0.3 ? 'status-ok' : m.toothMae <= 0.5 ? 'status-warn' : 'status-danger') : 'status-pending'}">MAE ${fmt(m.toothMae, 2, ' mm')}</span>
      </div>

      <div class="admin-feedback-box">
        <div class="form-row">
          <label for="input-admin-score" class="field-label">채점 점수 (0 ~ 100)</label>
          <div class="input-unit-group">
            <input type="number" id="input-admin-score" class="field-input" min="0" max="100" step="1" placeholder="-" value="${isNum(entry.score) ? escapeHtml(String(entry.score)) : ''}" data-feedback-idx="${selectedIdx}">
            <span class="unit-label">점</span>
          </div>
        </div>
        <label for="input-admin-comment" class="field-label">피드백 코멘트</label>
        <textarea id="input-admin-comment" class="admin-comment-textarea" placeholder="학생에게 전달할 교정 피드백 코멘트를 입력하세요." data-feedback-idx="${selectedIdx}">${escapeHtml(entry.comment || '')}</textarea>
      </div>

      <div class="table-scroll">
        <table class="analysis-table">
          <thead>
            <tr>
              <th class="col-left">항목</th>
              <th>정답</th>
              <th>학생</th>
              <th>차이</th>
            </tr>
          </thead>
          <tbody>
            ${summaryItems
              .map(
                ([label, kv, sv, dv]) => `
                <tr>
                  <td class="col-left">${label}</td>
                  <td class="mono">${kv}</td>
                  <td class="mono">${sv}</td>
                  <td class="mono">${dv}</td>
                </tr>
              `
              )
              .join('')}
          </tbody>
        </table>
      </div>

      ${
        entry.toothDiffs.length > 0
          ? `
      <h4 class="worksheet-section-title">치아별 폭경 오차 (mm)</h4>
      <div class="table-scroll" style="max-height:220px; overflow-y:auto;">
        <table class="analysis-table">
          <thead>
            <tr>
              <th>치아</th>
              <th>정답</th>
              <th>학생</th>
              <th>차이(학생-정답)</th>
            </tr>
          </thead>
          <tbody>${toothRowsHtml}</tbody>
        </table>
      </div>
      `
          : '<p class="helper-text">비교할 치아 폭경 데이터가 없습니다.</p>'
      }
    </section>
  `;
}

export function refreshGradingUI() {
  renderAdminSidebar();

  const mount = document.getElementById('admin-mount');
  if (!mount) return;

  const state = getState();
  const g = state.grading;
  const opacityPct = Math.round(
    clamp(isNum(g.ghostOpacity) ? g.ghostOpacity : 0.75, 0, 1) * 100
  );
  const selectedEntry =
    g.selectedStudentIndex >= 0 && g.students[g.selectedStudentIndex]
      ? g.students[g.selectedStudentIndex]
      : null;

  mount.innerHTML = `
    <section class="panel-card">
      <div class="card-header">
        <h3 class="card-title">고스트 비교 · 내보내기</h3>
        <span class="status-badge ${g.showGhost ? 'status-progress' : 'status-neutral'}">${g.showGhost ? '고스트 ON' : '고스트 OFF'}</span>
      </div>

      <button type="button" id="btn-toggle-ghost" class="btn ${g.showGhost ? 'btn-primary' : 'btn-secondary'} btn-full" aria-pressed="${g.showGhost ? 'true' : 'false'}">
        ${g.showGhost ? '정답 고스트 표시: 켜짐' : '정답 고스트 표시: 꺼짐'}
      </button>

      <div class="admin-opacity-control">
        <div class="rotation-header">
          <label for="slider-ghost-opacity" class="field-label">고스트 투명도</label>
          <span id="val-ghost-opacity" class="mono-readout">${opacityPct}%</span>
        </div>
        <input type="range" id="slider-ghost-opacity" class="full-slider" min="0" max="100" step="1" value="${opacityPct}" ${g.showGhost ? '' : 'disabled'}>
      </div>

      <div class="ghost-legend">
        <span class="legend-item"><span class="legend-swatch legend-swatch-key"></span>정답(마젠타 점선)</span>
        <span class="legend-item"><span class="legend-swatch legend-swatch-student"></span>선택 학생(시안 실선)</span>
      </div>

      <div class="admin-actions-grid card-footer-action">
        <button type="button" id="btn-export-feedback-png" class="btn btn-primary btn-full" ${selectedEntry ? '' : 'disabled'}>현재 뷰 교정 화면 PNG 저장</button>
        <button type="button" id="btn-export-grading-csv" class="btn btn-secondary btn-full" ${g.students.length === 0 ? 'disabled' : ''}>채점 결과 CSV 내보내기</button>
      </div>
    </section>

    ${renderSelectedStudentDetail(selectedEntry, g.selectedStudentIndex)}
  `;

  bindAdminInspectorEvents(mount);
}

/* ==========================================================================
   좌측 사이드바 및 우측 인스펙터 이벤트 바인딩
   ========================================================================== */
function bindAdminSidebarStaticEvents() {
  const state = getState();
  const g = state.grading;

  const dropzone = document.getElementById('admin-dropzone');
  const inputStudents = document.getElementById('input-student-files');
  const inputKey = document.getElementById('input-answer-key');

  if (dropzone && inputStudents) {
    dropzone.addEventListener('click', () => {
      inputStudents.value = '';
      inputStudents.click();
    });

    dropzone.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        inputStudents.value = '';
        inputStudents.click();
      }
    });

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.classList.add('drag-over');
    });

    dropzone.addEventListener('dragleave', () => {
      dropzone.classList.remove('drag-over');
    });

    dropzone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dropzone.classList.remove('drag-over');
      const files = e.dataTransfer && e.dataTransfer.files;
      if (files && files.length > 0) {
        await importStudentFiles(files);
      }
    });

    inputStudents.addEventListener('change', async (e) => {
      if (e.target.files && e.target.files.length > 0) {
        await importStudentFiles(e.target.files);
      }
    });
  }

  document.getElementById('btn-load-answer-key')?.addEventListener('click', () => {
    if (inputKey) {
      inputKey.value = '';
      inputKey.click();
    }
  });

  inputKey?.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const parsed = migrateLegacyPayload(JSON.parse(await file.text()));
      g.answerKey = parsed;
      recomputeAllStudents();
      refreshGradingUI();
      await applyAdminDisplayImagesForSelection();
      requestRender();
      showToast(`정답 파일('${file.name}')을 불러왔습니다.`, 'success');
    } catch (err) {
      showToast(`정답 파일 읽기 실패: ${err.message}`, 'warn');
    }
  });

  document.getElementById('btn-export-answer-key')?.addEventListener('click', () => {
    const payload = buildExportPayloadFromStudentSnapshot();
    payload.isAnswerKey = true;
    g.answerKey = payload;
    downloadJson(payload, 'answer_key.json');
    recomputeAllStudents();
    refreshGradingUI();
    applyAdminDisplayImagesForSelection();
    requestRender();
    showToast('현재 작업을 answer_key.json으로 저장하고 정답 키로 설정했습니다.', 'success');
  });
}

function bindAdminInspectorEvents(mount) {
  const state = getState();
  const g = state.grading;

  mount.querySelector('#btn-toggle-ghost')?.addEventListener('click', () => {
    g.showGhost = !g.showGhost;
    refreshGradingUI();
    requestRender();
  });

  const sliderOpacity = mount.querySelector('#slider-ghost-opacity');
  sliderOpacity?.addEventListener('input', (e) => {
    const pct = clamp(Number(e.target.value) || 0, 0, 100);
    g.ghostOpacity = pct / 100;
    const valEl = mount.querySelector('#val-ghost-opacity');
    if (valEl) valEl.textContent = `${Math.round(pct)}%`;
    requestRender();
  });

  mount.querySelector('#btn-export-grading-csv')?.addEventListener('click', exportGradingCsv);
  mount.querySelector('#btn-export-feedback-png')?.addEventListener('click', exportFeedbackPng);

  const scoreInput = mount.querySelector('#input-admin-score');
  scoreInput?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.feedbackIdx);
    const entry = g.students[idx];
    if (!entry) return;
    const raw = toNum(e.target.value);
    entry.score = raw === null ? null : clamp(raw, 0, 100);
    updateSidebarScoreBadgeInPlace(idx, entry.score);
  });

  const commentInput = mount.querySelector('#input-admin-comment');
  commentInput?.addEventListener('input', (e) => {
    const idx = Number(e.target.dataset.feedbackIdx);
    const entry = g.students[idx];
    if (!entry) return;
    entry.comment = e.target.value;
  });
}

function handleAdminKeyDown(e) {
  const state = getState();
  if (!state || !state.isAdminMode) return;
  if (isEditableElement(document.activeElement)) return;

  const g = state.grading;
  if (!g || g.students.length === 0) return;

  if (e.key === 'ArrowUp') {
    e.preventDefault();
    const nextIdx = g.selectedStudentIndex <= 0 ? 0 : g.selectedStudentIndex - 1;
    selectStudentByIndex(nextIdx, true);
  } else if (e.key === 'ArrowDown') {
    e.preventDefault();
    const cur = g.selectedStudentIndex < 0 ? -1 : g.selectedStudentIndex;
    const nextIdx = Math.min(g.students.length - 1, cur + 1);
    selectStudentByIndex(nextIdx, true);
  }
}

export function initGrading() {
  const state = getState();
  if (!state.grading) {
    state.grading = {
      answerKey: null,
      students: [],
      selectedStudentIndex: -1,
      showGhost: true,
      ghostOpacity: 0.75
    };
  } else if (!isNum(state.grading.ghostOpacity)) {
    state.grading.ghostOpacity = 0.75;
  }

  bindAdminSidebarStaticEvents();
  window.addEventListener('keydown', handleAdminKeyDown);

  // 관리모드 진입/복귀 시 학생모드 스냅샷 보존 및 복원 + 선택 학생 내장 이미지 자동 표시
  state.hooks.onAdminModeChange.push((isAdmin) => {
    if (isAdmin) {
      captureStudentModeSnapshot();
      applyAdminDisplayImagesForSelection();
    } else {
      adminImageLoadToken += 1;
      restoreStudentModeSnapshot();
    }
  });

  // 제출 모달 닫기
  const modal = document.getElementById('submission-modal');
  document.getElementById('btn-close-submission-modal')?.addEventListener('click', () => {
    modal?.classList.add('hidden');
  });
  modal?.addEventListener('click', (e) => {
    if (e.target === modal) {
      modal.classList.add('hidden');
    }
  });

  // 뷰 전환 시 활성 뷰 기준 캘리브레이션 오차만 경량 재계산
  state.hooks.onViewChange.push(() => {
    if (state.isAdminMode && state.grading.students.length > 0) {
      updateStudentsCalibrationErrorForActiveView();
      refreshGradingUI();
    }
  });

  refreshGradingUI();
}