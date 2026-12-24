import {
  VIEW_IDS,
  isNum,
  dist2D,
  projectPointToLine,
  getViewIdForTooth,
  decodeBase64ToOriginalCanvas
} from './utils.js?v=8';

import {
  initCanvas,
  renderCanvas,
  requestRender,
  fitImageToCanvas,
  zoomByFactor,
  rebuildViewOffscreenBuffer,
  resizeCanvas
} from './canvas.js?v=8';

import {
  initCalibration,
  syncCalibrationUI,
  setInteractionMode
} from './calibration.js?v=8';

import {
  initAnalysis,
  refreshAnalysisUI
} from './analysis.js?v=8';

import {
  initGrading,
  refreshGradingUI,
  saveAutoDraft,
  scheduleAutoSave,
  promptRestoreAutoDraft,
  exportModelEduFile,
  importModelEduFile
} from './grading.js?v=8';

const FALLBACK_VIEWS = [
  { id: VIEW_IDS.UPPER_OCCLUSAL, label: '상악 교합면' },
  { id: VIEW_IDS.LOWER_OCCLUSAL, label: '하악 교합면' },
  { id: VIEW_IDS.FRONTAL, label: '교합 정면' },
  { id: VIEW_IDS.RIGHT_BUCCAL, label: '교합 측면(우)' },
  { id: VIEW_IDS.LEFT_BUCCAL, label: '교합 측면(좌)' },
  { id: VIEW_IDS.LOWER_COS, label: '하악 측면(COS)' },
  { id: VIEW_IDS.PANORAMA, label: '파노라마' }
];

function createEmptyViewState(viewMeta) {
  const id = viewMeta.id;
  const label = viewMeta.label;
  return {
    id,
    label,
    isOcclusal: detectIsOcclusal(id, label, viewMeta),
    isPanorama: detectIsPanorama(id, label, viewMeta),
    fileName: '',
    image: null,
    cleanCanvas: null,
    offscreenCanvas: null,
    width: 0,
    height: 0,
    zoom: 1,
    panX: 0,
    panY: 0,
    calibration: {
      p1: null,
      p2: null,
      realMm: 10,
      mmPerPx: null
    },
    symmetry: {
      p1: null,
      p2: null,
      rotationRad: 0,
      showGrid: false,
      gridStepMm: 5,
      hGuideY: null
    }
  };
}

function detectIsOcclusal(id, label, meta = {}) {
  if (typeof meta.isOcclusal === 'boolean') return meta.isOcclusal;
  if (meta.type === 'occlusal') return true;
  const combined = `${id} ${label}`.toLowerCase();
  return (
    id === VIEW_IDS.UPPER_OCCLUSAL ||
    id === VIEW_IDS.LOWER_OCCLUSAL ||
    combined.includes('occlusal') ||
    combined.includes('교합면')
  );
}

function detectIsPanorama(id, label, meta = {}) {
  if (typeof meta.isPanorama === 'boolean') return meta.isPanorama;
  if (meta.type === 'panorama') return true;
  const combined = `${id} ${label}`.toLowerCase();
  return (
    id === VIEW_IDS.PANORAMA ||
    combined.includes('panorama') ||
    combined.includes('파노라마')
  );
}

function initGlobalState() {
  const state = {
    config: null,
    viewOrder: [],
    student: {
      number: '',
      name: '',
      gender: 'F',
      dentitionType: 'permanent'
    },
    activeStep: 1,
    isAdminMode: false,
    activeViewId: VIEW_IDS.UPPER_OCCLUSAL,
    interactionMode: 'pan', // 'pan' | 'calibrate' | 'midline' | 'crop' | 'mask'
    preprocess: {
      accordionOpen: true,
      prefix: 'Case_01',
      cropRect: null, // { x, y, w, h } 원본 이미지 픽셀 좌표
      maskBoxes: []   // Array<{ x, y, w, h }> 원본 이미지 픽셀 좌표
    },
    layers: {
      grid: false,
      symmetryGuide: true,
      measTeeth: true,
      measAvail: true,
      measArch: true,
      measOcclusion: true
    },
    samples: {
      baseUrl: 'https://sorthod.github.io/cases-kori-100/',
      autoAssign: false,
      allowUrlAutoLoad: true,
      cases: [],
      activeCaseId: '',
      activeCaseName: '',
      trayOpen: false,
      placedByUrl: {} // { [fullUrl]: viewId }
    },
    views: {},
    measurements: {
      teeth: {},
      availableSpace: {},
      arch: {},
      occlusion: {},
      cos: {}
    },
    analysisOptions: {
      toothNormRef: 'lee2004',
      boltonNormRef: 'bolton1958',
      boltonAnteriorCause: 'auto',
      boltonOverallCause: 'auto',
      applyCosToAld: false,
      preferredMixedMethod: 'seo2009'
    },
    grading: {
      answerKey: null,
      students: [],
      selectedStudentIndex: -1,
      showGhost: true,
      ghostOpacity: 0.75
    },
    hooks: {
      renderMeasurements: null,
      onStepChange: [],
      onViewChange: [],
      onDataChange: [],
      onAdminModeChange: []
    }
  };

  window.modelAppState = state;
  window.modelAppNotifyChange = notifyDataChanged;
  return state;
}

export function getState() {
  return window.modelAppState;
}

export function getActiveView() {
  const state = window.modelAppState;
  return state.views[state.activeViewId] || null;
}

export function isOcclusalView(view) {
  return Boolean(view && view.isOcclusal);
}

export function isPanoramaView(view) {
  return Boolean(view && view.isPanorama);
}

export function notifyDataChanged() {
  const state = window.modelAppState;
  if (!state) return;

  if (state.activeStep === 3) {
    refreshAnalysisUI();
  }
  scheduleAutoSave();

  if (Array.isArray(state.hooks?.onDataChange)) {
    state.hooks.onDataChange.forEach((fn) => {
      try {
        fn();
      } catch (e) {
        console.error(e);
      }
    });
  }
}

/* ==========================================================================
   뷰별 계측 데이터 판별, 초기화 및 배율 연동 재계산
   ========================================================================== */
function isPointObj(pt) {
  return Boolean(pt && isNum(pt.x) && isNum(pt.y));
}

function isObjectNonEmpty(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) return obj.length > 0;
  return Object.keys(obj).length > 0;
}

export function hasViewMeasurements(viewId) {
  if (viewId === VIEW_IDS.PANORAMA) return false;
  const state = window.modelAppState;
  const m = state.measurements;
  if (!m) return false;

  if (m.teeth && typeof m.teeth === 'object') {
    for (const [key, val] of Object.entries(m.teeth)) {
      if (!val) continue;
      if (val.viewId === viewId || getViewIdForTooth(key) === viewId) {
        return true;
      }
    }
  }

  if (m.availableSpace && typeof m.availableSpace === 'object') {
    if (viewId === VIEW_IDS.UPPER_OCCLUSAL && isObjectNonEmpty(m.availableSpace.upper)) return true;
    if (viewId === VIEW_IDS.LOWER_OCCLUSAL && isObjectNonEmpty(m.availableSpace.lower)) return true;
    if (isObjectNonEmpty(m.availableSpace[viewId])) return true;
    for (const val of Object.values(m.availableSpace)) {
      if (val && typeof val === 'object' && val.viewId === viewId) return true;
    }
  }

  if (m.arch && typeof m.arch === 'object') {
    if (viewId === VIEW_IDS.UPPER_OCCLUSAL && isObjectNonEmpty(m.arch.upper)) return true;
    if (viewId === VIEW_IDS.LOWER_OCCLUSAL && isObjectNonEmpty(m.arch.lower)) return true;
    if (isObjectNonEmpty(m.arch[viewId])) return true;
    for (const val of Object.values(m.arch)) {
      if (val && typeof val === 'object' && val.viewId === viewId) return true;
    }
  }

  if (m.occlusion && typeof m.occlusion === 'object') {
    if (isObjectNonEmpty(m.occlusion[viewId])) return true;
    if (
      (viewId === VIEW_IDS.FRONTAL ||
        viewId === VIEW_IDS.RIGHT_BUCCAL ||
        viewId === VIEW_IDS.LEFT_BUCCAL) &&
      isObjectNonEmpty(m.occlusion)
    ) {
      for (const [key, val] of Object.entries(m.occlusion)) {
        if (!val) continue;
        if (val.viewId === viewId) return true;
        if (viewId === VIEW_IDS.FRONTAL && /front|overbite|midline|정면/i.test(key)) return true;
        if (viewId === VIEW_IDS.RIGHT_BUCCAL && /right|rt|buccal|overjet|우/i.test(key)) return true;
        if (viewId === VIEW_IDS.LEFT_BUCCAL && /left|lt|buccal|overjet|좌/i.test(key)) return true;
      }
    }
  }

  if (viewId === VIEW_IDS.LOWER_COS && isObjectNonEmpty(m.cos)) {
    return true;
  }

  return false;
}

export function hasViewCalibrationOrMeasurements(viewId) {
  const state = window.modelAppState;
  const view = state.views[viewId];
  if (!view) return false;
  const hasCal = isNum(view.calibration.mmPerPx) && view.calibration.mmPerPx > 0;
  return hasCal || hasViewMeasurements(viewId);
}

export function clearViewMeasurements(viewId) {
  if (viewId === VIEW_IDS.PANORAMA) return;
  const state = window.modelAppState;
  const m = state.measurements;
  if (!m) return;

  if (m.teeth && typeof m.teeth === 'object') {
    Object.keys(m.teeth).forEach((key) => {
      const val = m.teeth[key];
      if ((val && val.viewId === viewId) || getViewIdForTooth(key) === viewId) {
        delete m.teeth[key];
      }
    });
  }

  if (m.availableSpace && typeof m.availableSpace === 'object') {
    if (viewId === VIEW_IDS.UPPER_OCCLUSAL) delete m.availableSpace.upper;
    if (viewId === VIEW_IDS.LOWER_OCCLUSAL) delete m.availableSpace.lower;
    delete m.availableSpace[viewId];
    Object.keys(m.availableSpace).forEach((key) => {
      const val = m.availableSpace[key];
      if (val && typeof val === 'object' && val.viewId === viewId) {
        delete m.availableSpace[key];
      }
    });
  }

  if (m.arch && typeof m.arch === 'object') {
    if (viewId === VIEW_IDS.UPPER_OCCLUSAL) delete m.arch.upper;
    if (viewId === VIEW_IDS.LOWER_OCCLUSAL) delete m.arch.lower;
    delete m.arch[viewId];
    Object.keys(m.arch).forEach((key) => {
      const val = m.arch[key];
      if (val && typeof val === 'object' && val.viewId === viewId) {
        delete m.arch[key];
      }
    });
  }

  if (m.occlusion && typeof m.occlusion === 'object') {
    delete m.occlusion[viewId];
    Object.keys(m.occlusion).forEach((key) => {
      const val = m.occlusion[key];
      if (val && typeof val === 'object' && val.viewId === viewId) {
        delete m.occlusion[key];
        return;
      }
      if (viewId === VIEW_IDS.FRONTAL && /front|overbite|midline|정면/i.test(key)) {
        delete m.occlusion[key];
      } else if (viewId === VIEW_IDS.RIGHT_BUCCAL && /right|rt|우/i.test(key)) {
        delete m.occlusion[key];
      } else if (viewId === VIEW_IDS.LEFT_BUCCAL && /left|lt|좌/i.test(key)) {
        delete m.occlusion[key];
      }
    });
  }

  if (viewId === VIEW_IDS.LOWER_COS) {
    m.cos = {};
  }

  notifyDataChanged();
}

export function recalculateMeasurementsForView(viewId) {
  if (viewId === VIEW_IDS.PANORAMA) return;
  const state = window.modelAppState;
  if (!state || !state.views || !state.measurements) return;

  const view = state.views[viewId];
  if (!view) return;

  const rawScale = view.calibration?.mmPerPx;
  const mmPerPx = isNum(rawScale) && rawScale > 0 ? rawScale : null;
  const m = state.measurements;

  // 1. 치아 근원심 폭경 (teeth)
  if (m.teeth && typeof m.teeth === 'object') {
    Object.entries(m.teeth).forEach(([key, item]) => {
      if (!item || typeof item !== 'object') return;
      const belongs = item.viewId ? item.viewId === viewId : getViewIdForTooth(key) === viewId;
      if (!belongs) return;
      if (isPointObj(item.p1) && isPointObj(item.p2)) {
        const pxDist = dist2D(item.p1, item.p2);
        const valMm = mmPerPx ? pxDist * mmPerPx : null;
        item.widthMm = valMm;
        if ('mm' in item) item.mm = valMm;
      }
    });
  }

  // 2. 가용 공간 (availableSpace: upper / lower)
  const archKey =
    viewId === VIEW_IDS.UPPER_OCCLUSAL
      ? 'upper'
      : viewId === VIEW_IDS.LOWER_OCCLUSAL
        ? 'lower'
        : null;

  if (archKey && m.availableSpace && typeof m.availableSpace[archKey] === 'object') {
    Object.values(m.availableSpace[archKey]).forEach((seg) => {
      if (!seg || typeof seg !== 'object') return;
      if (isPointObj(seg.p1) && isPointObj(seg.p2)) {
        const valMm = mmPerPx ? dist2D(seg.p1, seg.p2) * mmPerPx : null;
        seg.lengthMm = valMm;
        if ('mm' in seg) seg.mm = valMm;
      } else if (Array.isArray(seg.points) && seg.points.length >= 2) {
        let totalPx = 0;
        let valid = true;
        for (let i = 0; i < seg.points.length - 1; i++) {
          if (!isPointObj(seg.points[i]) || !isPointObj(seg.points[i + 1])) {
            valid = false;
            break;
          }
          totalPx += dist2D(seg.points[i], seg.points[i + 1]);
        }
        if (valid) {
          const valMm = mmPerPx ? totalPx * mmPerPx : null;
          seg.lengthMm = valMm;
          if ('mm' in seg) seg.mm = valMm;
        }
      }
    });
  }

  // 3. 악궁 폭경·장경 (arch: upper / lower)
  if (archKey && m.arch && typeof m.arch[archKey] === 'object') {
    const archObj = m.arch[archKey];
    Object.entries(archObj).forEach(([k, item]) => {
      if (!item || typeof item !== 'object') return;
      if (k === 'depth') {
        if (isPointObj(item.p1) && isPointObj(item.p2) && isPointObj(item.p3)) {
          const proj = projectPointToLine(item.p3, item.p1, item.p2);
          const valMm = mmPerPx ? proj.dist * mmPerPx : null;
          item.mm = valMm;
          if ('depthMm' in item) item.depthMm = valMm;
        } else if (isPointObj(item.p1) && isPointObj(item.p2)) {
          const valMm = mmPerPx ? dist2D(item.p1, item.p2) * mmPerPx : null;
          item.mm = valMm;
          if ('depthMm' in item) item.depthMm = valMm;
        }
      } else if (isPointObj(item.p1) && isPointObj(item.p2)) {
        const valMm = mmPerPx ? dist2D(item.p1, item.p2) * mmPerPx : null;
        item.mm = valMm;
        if ('widthMm' in item) item.widthMm = valMm;
        if ('lengthMm' in item) item.lengthMm = valMm;
      }
    });
  }

  // 4. 교합 관계 (occlusion: overbite / overjet / midline)
  if (m.occlusion && typeof m.occlusion === 'object') {
    const updateOccItem = (item, axis) => {
      if (!item || typeof item !== 'object') return;
      if (!isPointObj(item.p1) || !isPointObj(item.p2)) return;
      const deltaPx =
        axis === 'y' ? Math.abs(item.p2.y - item.p1.y) : Math.abs(item.p2.x - item.p1.x);
      const valMm = mmPerPx ? deltaPx * mmPerPx : null;
      item.mm = valMm;
      if ('valueMm' in item) item.valueMm = valMm;
      if ('signedMm' in item) {
        const signedPx = axis === 'y' ? item.p2.y - item.p1.y : item.p2.x - item.p1.x;
        item.signedMm = mmPerPx ? signedPx * mmPerPx : null;
      }
    };

    const ob = m.occlusion.overbite;
    if (ob && typeof ob === 'object') {
      const targetView = ob.viewId || VIEW_IDS.FRONTAL;
      if (targetView === viewId) {
        updateOccItem(ob, 'y');
      }
    }

    const ml = m.occlusion.midline;
    if (ml && typeof ml === 'object') {
      const targetView = ml.viewId || VIEW_IDS.FRONTAL;
      if (targetView === viewId) {
        updateOccItem(ml, 'x');
      }
    }

    const oj = m.occlusion.overjet;
    if (oj && typeof oj === 'object') {
      const targetView = oj.viewId || VIEW_IDS.RIGHT_BUCCAL;
      if (targetView === viewId) {
        updateOccItem(oj, 'x');
      }
    }

    if (m.occlusion[viewId] && typeof m.occlusion[viewId] === 'object') {
      Object.entries(m.occlusion[viewId]).forEach(([k, sub]) => {
        if (!sub || typeof sub !== 'object') return;
        const axis = /overbite|ob/i.test(k) ? 'y' : 'x';
        updateOccItem(sub, axis);
      });
    }
  }

  // 5. 하악 측면 COS (Curve of Spee)
  if (viewId === VIEW_IDS.LOWER_COS && m.cos && typeof m.cos === 'object') {
    const recalcCosSide = (sideObj) => {
      if (!sideObj || typeof sideObj !== 'object') return null;

      let baseA = null;
      let baseB = null;
      let deepPt = null;

      if (isPointObj(sideObj.baselineP1) && isPointObj(sideObj.baselineP2) && isPointObj(sideObj.deepest)) {
        baseA = sideObj.baselineP1;
        baseB = sideObj.baselineP2;
        deepPt = sideObj.deepest;
      } else if (isPointObj(sideObj.p1) && isPointObj(sideObj.p2) && isPointObj(sideObj.p3)) {
        baseA = sideObj.p1;
        baseB = sideObj.p2;
        deepPt = sideObj.p3;
      } else if (isPointObj(sideObj.deepest) && isPointObj(sideObj.projected)) {
        const valMm = mmPerPx ? dist2D(sideObj.deepest, sideObj.projected) * mmPerPx : null;
        sideObj.depthMm = valMm;
        if ('mm' in sideObj) sideObj.mm = valMm;
        return valMm;
      } else if (isPointObj(sideObj.p1) && isPointObj(sideObj.p2)) {
        const valMm = mmPerPx ? dist2D(sideObj.p1, sideObj.p2) * mmPerPx : null;
        sideObj.depthMm = valMm;
        if ('mm' in sideObj) sideObj.mm = valMm;
        return valMm;
      }

      if (baseA && baseB && deepPt) {
        const proj = projectPointToLine(deepPt, baseA, baseB);
        if (isPointObj(sideObj.projected)) {
          sideObj.projected = { x: proj.x, y: proj.y };
        }
        const valMm = mmPerPx ? proj.dist * mmPerPx : null;
        sideObj.depthMm = valMm;
        if ('mm' in sideObj) sideObj.mm = valMm;
        return valMm;
      }

      return isNum(sideObj.depthMm) ? sideObj.depthMm : null;
    };

    const rVal = recalcCosSide(m.cos.right);
    const lVal = recalcCosSide(m.cos.left);

    if (isNum(rVal) && isNum(lVal)) {
      m.cos.calculatedCosMm = (rVal + lVal) / 2 + 0.5;
    } else if (isNum(rVal)) {
      m.cos.calculatedCosMm = rVal + 0.5;
    } else if (isNum(lVal)) {
      m.cos.calculatedCosMm = lVal + 0.5;
    } else {
      m.cos.calculatedCosMm = null;
    }
  }
}

/* ==========================================================================
   통합 이미지 적용 및 교체 (cleanCanvas 단일화 · Base64 원본 해상도 복원)
   ========================================================================== */
function applyVisualSourceToView(view, sourceCanvasOrImg, width, height, options = {}) {
  const { resetGeometry = false, newFileName = null } = options;

  let cleanCanvas;
  if (
    sourceCanvasOrImg instanceof HTMLCanvasElement &&
    sourceCanvasOrImg.width === width &&
    sourceCanvasOrImg.height === height &&
    options.reuseCanvas === true
  ) {
    cleanCanvas = sourceCanvasOrImg;
  } else {
    // EXIF가 제거된 1:1 무손실 원본 캔버스 생성
    cleanCanvas = document.createElement('canvas');
    cleanCanvas.width = width;
    cleanCanvas.height = height;
    const cleanCtx = cleanCanvas.getContext('2d', { willReadFrequently: true });
    cleanCtx.drawImage(sourceCanvasOrImg, 0, 0, width, height);
  }

  view.image = cleanCanvas;
  view.cleanCanvas = cleanCanvas;
  view.offscreenCanvas = cleanCanvas;
  view.width = width;
  view.height = height;

  if (newFileName !== null && newFileName !== undefined) {
    view.fileName = newFileName;
  }

  if (resetGeometry) {
    view.calibration.p1 = null;
    view.calibration.p2 = null;
    view.calibration.mmPerPx = null;
    view.symmetry.p1 = null;
    view.symmetry.p2 = null;
    view.symmetry.rotationRad = 0;
    view.symmetry.hGuideY = height / 2;
    clearViewMeasurements(view.id);
  } else if (view.symmetry.hGuideY === null) {
    view.symmetry.hGuideY = height / 2;
  }

  rebuildViewOffscreenBuffer(view);
  if (resetGeometry) {
    fitImageToCanvas(view);
  }

  return view;
}

export function replaceViewImageFromCanvas(view, sourceCanvas, options = {}) {
  if (!view || !sourceCanvas) {
    throw new Error('유효하지 않은 뷰 또는 소스 캔버스입니다.');
  }
  const width = sourceCanvas.width;
  const height = sourceCanvas.height;
  applyVisualSourceToView(view, sourceCanvas, width, height, options);
  updateViewTabDots();
  return view;
}

export function clearViewImage(view) {
  if (!view) return;
  view.image = null;
  view.cleanCanvas = null;
  view.offscreenCanvas = null;
  view.width = 0;
  view.height = 0;
  view.fileName = '';
}

export async function restoreViewImageFromBase64(view, embeddedImgObj, options = {}) {
  if (!view || !embeddedImgObj || !embeddedImgObj.base64) {
    return null;
  }

  const origW = embeddedImgObj.originalWidth || embeddedImgObj.width;
  const origH = embeddedImgObj.originalHeight || embeddedImgObj.height;
  const restoredCanvas = await decodeBase64ToOriginalCanvas(embeddedImgObj.base64, origW, origH);

  applyVisualSourceToView(view, restoredCanvas, restoredCanvas.width, restoredCanvas.height, {
    resetGeometry: false,
    reuseCanvas: true,
    newFileName: options.fileName ?? view.fileName ?? `${view.id}.jpg`
  });

  fitImageToCanvas(view);
  updateViewTabDots();
  return view;
}

export function replaceViewImageFromDataUrl(view, dataUrl, options = {}) {
  return new Promise((resolve, reject) => {
    if (!view) {
      reject(new Error('유효하지 않은 뷰입니다.'));
      return;
    }

    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      applyVisualSourceToView(view, img, width, height, options);
      updateViewTabDots();
      resolve(view);
    };

    img.onerror = () => {
      reject(new Error('새 PNG 이미지 생성에 실패했습니다.'));
    };

    img.src = dataUrl;
  });
}

async function loadConfig() {
  try {
    const res = await fetch('./data/model_config.json?v=8', { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } catch (err) {
    console.warn('[m-kori-100] model_config.json 로드 실패, 기본 뷰 구성을 사용합니다:', err);
    return null;
  }
}

function normalizeViewsFromConfig(config) {
  if (config && Array.isArray(config.views) && config.views.length > 0) {
    const normalized = config.views.map((item, idx) => {
      const fallback = FALLBACK_VIEWS[idx] || { id: `view_${idx}`, label: `뷰 ${idx + 1}` };
      return {
        ...item,
        id: item.id || item.viewId || fallback.id,
        label: item.label || item.name || item.title || fallback.label
      };
    });

    if (normalized.length > 0) {
      return normalized;
    }
  }
  return FALLBACK_VIEWS;
}

function buildViewTabs(viewList) {
  const bar = document.getElementById('view-tabs-bar');
  if (!bar) return;
  bar.innerHTML = '';

  viewList.forEach((v) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'view-tab';
    btn.setAttribute('role', 'tab');
    btn.dataset.viewId = v.id;

    const labelSpan = document.createElement('span');
    labelSpan.className = 'tab-label';
    labelSpan.textContent = v.label;

    const dotsSpan = document.createElement('span');
    dotsSpan.className = 'tab-dots';

    const imgDot = document.createElement('span');
    imgDot.className = 'status-dot dot-img';
    imgDot.title = '이미지 미로드';

    const calDot = document.createElement('span');
    calDot.className = 'status-dot dot-cal';
    calDot.title = '캘리브레이션 미완료';

    dotsSpan.appendChild(imgDot);
    dotsSpan.appendChild(calDot);
    btn.appendChild(labelSpan);
    btn.appendChild(dotsSpan);

    btn.addEventListener('click', () => {
      setActiveView(v.id);
    });

    bar.appendChild(btn);
  });
}

export function updateViewTabDots() {
  const state = window.modelAppState;
  const tabs = document.querySelectorAll('#view-tabs-bar .view-tab');
  tabs.forEach((tab) => {
    const viewId = tab.dataset.viewId;
    const view = state.views[viewId];
    const isActive = viewId === state.activeViewId;
    tab.classList.toggle('active', isActive);
    tab.setAttribute('aria-selected', isActive ? 'true' : 'false');

    if (!view) return;
    const imgDot = tab.querySelector('.dot-img');
    const calDot = tab.querySelector('.dot-cal');

    if (imgDot) {
      const hasImg = Boolean(view.image);
      imgDot.classList.toggle('loaded', hasImg);
      imgDot.title = hasImg ? `이미지 로드됨 (${view.fileName || '완료'})` : '이미지 미로드';
    }
    if (calDot) {
      if (view.isPanorama) {
        calDot.style.display = 'none';
        calDot.classList.remove('calibrated');
        calDot.title = '참고용 영상 뷰 (캘리브레이션 불필요)';
      } else {
        calDot.style.display = '';
        const hasCal = isNum(view.calibration.mmPerPx) && view.calibration.mmPerPx > 0;
        calDot.classList.toggle('calibrated', hasCal);
        calDot.title = hasCal
          ? `캘리브레이션 완료 (${view.calibration.mmPerPx.toFixed(5)} mm/px)`
          : '캘리브레이션 미완료';
      }
    }
  });
}

export function setActiveView(viewId) {
  const state = window.modelAppState;
  if (!state.views[viewId]) return;

  state.activeViewId = viewId;
  const view = state.views[viewId];

  // 뷰 전환 시 대기 중인 전처리 선택 영역 초기화
  state.preprocess.cropRect = null;
  state.preprocess.maskBoxes = [];

  // 비-교합면 뷰로 이동 시 정중선 지정 모드 해제
  if (state.interactionMode === 'midline' && !view.isOcclusal) {
    setInteractionMode('pan');
  } else if ((state.interactionMode === 'crop' || state.interactionMode === 'mask') && !view.image) {
    setInteractionMode('pan');
  } else if (
    (state.interactionMode === 'crop' || state.interactionMode === 'mask') &&
    Math.abs(view.symmetry.rotationRad || 0) > 0.0001
  ) {
    showToast('전처리 모드는 회전 전 원본(0°) 기준으로 표시됩니다.', 'info');
  }

  // 격자 레이어 토글과 뷰별 showGrid 동기화
  state.layers.grid = Boolean(view.symmetry.showGrid);

  updateViewTabDots();
  syncToolbarUI();
  syncOrientationBadges();
  syncEmptyState();
  syncCalibrationUI();
  updateHud();
  requestRender();

  state.hooks.onViewChange.forEach((fn) => {
    try {
      fn(viewId, view);
    } catch (e) {
      console.error(e);
    }
  });
}

export function syncOrientationBadges() {
  const badges = document.getElementById('orientation-badges');
  const view = getActiveView();
  if (!badges) return;
  const show = Boolean(view && view.isOcclusal);
  badges.classList.toggle('hidden', !show);
}

export function syncEmptyState() {
  const emptyOverlay = document.getElementById('canvas-empty-state');
  const emptyTitle = document.getElementById('empty-view-title');
  const view = getActiveView();
  if (!emptyOverlay || !view) return;

  const hasImage = Boolean(view.image);
  emptyOverlay.classList.toggle('hidden', hasImage);
  if (emptyTitle) {
    emptyTitle.textContent = `${view.label} 이미지가 로드되지 않았습니다`;
  }
}

export function syncToolbarUI() {
  const state = window.modelAppState;
  const view = getActiveView();
  if (!view) return;

  const zoomReadout = document.getElementById('zoom-readout');
  if (zoomReadout) zoomReadout.textContent = `${Math.round(view.zoom * 100)}%`;

  const gridOn = Boolean(view.symmetry.showGrid);
  state.layers.grid = gridOn;

  const layerBindings = [
    ['toggle-layer-grid', gridOn],
    ['toggle-layer-symmetry', Boolean(state.layers.symmetryGuide)],
    ['toggle-layer-teeth', Boolean(state.layers.measTeeth)],
    ['toggle-layer-avail', Boolean(state.layers.measAvail)],
    ['toggle-layer-arch', Boolean(state.layers.measArch)],
    ['toggle-layer-occlusion', Boolean(state.layers.measOcclusion)]
  ];

  layerBindings.forEach(([id, active]) => {
    const btn = document.getElementById(id);
    if (!btn) return;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

export function updateHud() {
  const state = window.modelAppState;
  const view = getActiveView();
  const modeBadge = document.getElementById('hud-mode-badge');
  const hintEl = document.getElementById('hud-hint');
  const scaleEl = document.getElementById('hud-scale-info');

  if (modeBadge && hintEl) {
    let modeText = '탐색 모드';
    if (state.interactionMode === 'crop') {
      modeText = '전처리: 영역 자르기';
      hintEl.textContent = '좌클릭 드래그: 자르기 영역 지정·이동·크기 조절 (원본 0° 기준) · 휠/우클릭: 확대·이동 · Esc 취소';
    } else if (state.interactionMode === 'mask') {
      modeText = '전처리: 검은 박스 가리기';
      hintEl.textContent = '좌클릭 드래그: 가리기 박스 추가 · 박스 더블클릭: 개별 삭제 · 휠/우클릭: 확대·이동 · Esc 취소';
    } else if (state.interactionMode === 'calibrate') {
      modeText = '캘리브레이션 지정';
      hintEl.textContent = '기준 자 눈금 위 2점을 클릭하세요 · 점 드래그/방향키 수정 · Alt+클릭/Delete/더블클릭 초기화 · Esc 취소';
    } else if (state.interactionMode === 'midline') {
      modeText = '정중선 지정';
      hintEl.textContent = '정중구개봉선(정중시상선) 위 2점을 클릭하면 자동 수직 정렬됩니다 · Esc 취소';
    } else {
      modeText = '탐색 모드';
      hintEl.textContent = '휠: 커서 중심 확대/축소 · 우클릭 또는 Space+드래그: 이동 · 노란선 드래그: 수평 비교';
    }

    const casePrefix = state.samples?.activeCaseName ? `[${state.samples.activeCaseName}] ` : '';
    modeBadge.textContent = `${casePrefix}${modeText}`;
  }

  if (scaleEl && view) {
    const mmPerPx = view.calibration.mmPerPx;
    if (isNum(mmPerPx) && mmPerPx > 0) {
      scaleEl.textContent = `1 px = ${mmPerPx.toFixed(5)} mm`;
    } else if (view.isPanorama) {
      scaleEl.textContent = '참고용 영상';
    } else {
      scaleEl.textContent = '스케일 미보정';
    }
  }
}

export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;

  const el = document.createElement('div');
  el.className = `toast-msg toast-${type}`;
  el.textContent = message;
  container.appendChild(el);

  window.setTimeout(() => {
    if (el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }, 3200);
}

/* ==========================================================================
   외부 저장소(cases-kori-100) 견본 케이스 로드 · 트레이 · 수동/자동 배치
   ========================================================================== */
function loadImageUrlIntoView(url, targetViewId, fileName, options = {}) {
  return new Promise((resolve, reject) => {
    const state = window.modelAppState;
    const view = state.views[targetViewId];
    if (!view) {
      reject(new Error(`유효하지 않은 뷰 ID: ${targetViewId}`));
      return;
    }

    const img = new Image();
    img.crossOrigin = 'anonymous';

    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;

      applyVisualSourceToView(view, img, width, height, {
        resetGeometry: Boolean(options.resetGeometry),
        newFileName: fileName
      });
      fitImageToCanvas(view);

      if (state.activeViewId === targetViewId) {
        syncEmptyState();
        syncToolbarUI();
        syncCalibrationUI();
        updateHud();
        requestRender();
      } else {
        syncCalibrationUI();
      }
      updateViewTabDots();
      resolve(view);
    };

    img.onerror = () => {
      reject(new Error(`견본 이미지를 불러올 수 없습니다: ${fileName || url}`));
    };

    img.src = url;
  });
}

function setSampleTrayOpen(open) {
  const state = window.modelAppState;
  state.samples.trayOpen = Boolean(open);

  const trayEl = document.getElementById('sample-case-tray');
  const toggleBtn = document.getElementById('btn-sample-tray-toggle');

  if (trayEl) {
    trayEl.classList.toggle('hidden', !state.samples.trayOpen);
  }
  if (toggleBtn) {
    toggleBtn.classList.toggle('active', state.samples.trayOpen);
  }

  resizeCanvas();
  requestRender();
}

function renderSampleTray() {
  const state = window.modelAppState;
  const caseObj = state.samples.cases.find((c) => c.id === state.samples.activeCaseId);
  const titleEl = document.getElementById('sample-tray-case-name');
  const itemsEl = document.getElementById('sample-tray-items');

  if (!itemsEl) return;
  itemsEl.innerHTML = '';

  if (!caseObj || !caseObj.model || typeof caseObj.model !== 'object') {
    if (titleEl) titleEl.textContent = '';
    return;
  }

  if (titleEl) {
    titleEl.textContent = caseObj.name || caseObj.id;
  }

  const baseUrl = state.samples.baseUrl.endsWith('/')
    ? state.samples.baseUrl
    : `${state.samples.baseUrl}/`;

  Object.entries(caseObj.model).forEach(([, relPath], idx) => {
    if (!relPath) return;
    const cleanRel = String(relPath).replace(/^\/+/, '');
    const fullUrl = `${baseUrl}${cleanRel}`;
    const fileName = `${caseObj.id}_${cleanRel.split('/').pop()}`;
    const placedViewId = state.samples.placedByUrl[fullUrl];
    const placedView = placedViewId ? state.views[placedViewId] : null;

    const card = document.createElement('div');
    card.className = 'sample-thumb-card';
    card.draggable = true;
    card.setAttribute('role', 'button');
    card.tabIndex = 0;
    card.title = placedView
      ? `${placedView.label}에 배치됨 (클릭 또는 드래그하여 현재 뷰에 다시 배치)`
      : `사진 ${idx + 1} (클릭 또는 캔버스로 드래그하여 현재 뷰에 배치)`;

    if (placedView) {
      card.classList.add('placed');
    }

    const thumbImg = document.createElement('img');
    thumbImg.className = 'sample-thumb-img';
    thumbImg.crossOrigin = 'anonymous';
    thumbImg.src = fullUrl;
    thumbImg.alt = placedView ? placedView.label : `사진 ${idx + 1}`;

    const labelEl = document.createElement('span');
    labelEl.className = 'sample-thumb-label';
    labelEl.textContent = placedView ? placedView.label : `사진 ${idx + 1}`;

    card.appendChild(thumbImg);
    card.appendChild(labelEl);

    card.addEventListener('dragstart', (e) => {
      if (!e.dataTransfer) return;
      e.dataTransfer.setData(
        'application/x-mkori-sample',
        JSON.stringify({
          caseId: caseObj.id,
          url: fullUrl,
          fileName
        })
      );
      e.dataTransfer.effectAllowed = 'copy';
    });

    card.addEventListener('click', () => {
      placeSampleImageIntoActiveView(fullUrl, fileName);
    });

    card.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        placeSampleImageIntoActiveView(fullUrl, fileName);
      }
    });

    itemsEl.appendChild(card);
  });
}

async function placeSampleImageIntoActiveView(url, fileName) {
  const state = window.modelAppState;
  const view = getActiveView();
  if (!view || !url) return;

  let resetGeometry = false;
  if (hasViewCalibrationOrMeasurements(view.id)) {
    const ok = window.confirm(
      '현재 뷰의 기존 캘리브레이션·계측 데이터가 초기화됩니다. 새 견본 사진을 배치할까요?'
    );
    if (!ok) return;
    resetGeometry = true;
  }

  try {
    await loadImageUrlIntoView(url, view.id, fileName, { resetGeometry });
    state.samples.placedByUrl[url] = view.id;
    renderSampleTray();
    showToast(`[${view.label}]에 견본 사진을 배치했습니다.`, 'success');
  } catch (err) {
    showToast(err.message || '견본 사진 배치에 실패했습니다.', 'warn');
  }
}

async function autoAssignSampleCase(caseObj) {
  const state = window.modelAppState;
  if (!caseObj || !caseObj.model || typeof caseObj.model !== 'object') return;

  const entries = Object.entries(caseObj.model).filter(
    ([viewId, relPath]) => Boolean(state.views[viewId] && relPath)
  );
  if (entries.length === 0) {
    showToast('일괄 배치할 수 있는 견본 뷰가 없습니다.', 'warn');
    return;
  }

  const hasAnyExistingData = entries.some(([viewId]) => hasViewCalibrationOrMeasurements(viewId));
  if (hasAnyExistingData) {
    const ok = window.confirm(
      '기존 캘리브레이션·계측 데이터가 초기화됩니다. 선택한 견본 케이스를 모든 뷰에 일괄 배치할까요?'
    );
    if (!ok) return;
  }

  const baseUrl = state.samples.baseUrl.endsWith('/')
    ? state.samples.baseUrl
    : `${state.samples.baseUrl}/`;

  let loadedCount = 0;
  await Promise.all(
    entries.map(async ([viewId, relPath]) => {
      const cleanRel = String(relPath).replace(/^\/+/, '');
      const fullUrl = `${baseUrl}${cleanRel}`;
      const fileName = `${caseObj.id}_${cleanRel.split('/').pop()}`;
      try {
        await loadImageUrlIntoView(fullUrl, viewId, fileName, { resetGeometry: true });
        state.samples.placedByUrl[fullUrl] = viewId;
        loadedCount += 1;
      } catch (err) {
        console.warn(`[m-kori-100] 견본 자동 배치 실패 (${viewId}):`, err);
      }
    })
  );

  renderSampleTray();
  updateHud();
  if (loadedCount > 0) {
    showToast(`[${caseObj.name || caseObj.id}] ${loadedCount}개 뷰를 일괄 배치했습니다.`, 'success');
  } else {
    showToast('견본 이미지를 불러오지 못했습니다.', 'warn');
  }
}

async function selectSampleCase(caseId, options = {}) {
  const state = window.modelAppState;
  const toolbarSelect = document.getElementById('sample-case-select');
  const emptySelect = document.getElementById('empty-sample-select');
  const emptyLoadBtn = document.getElementById('btn-empty-sample-load');
  const trayToggleBtn = document.getElementById('btn-sample-tray-toggle');
  const autoAssignBtn = document.getElementById('btn-sample-auto-assign');

  const caseObj = state.samples.cases.find((c) => c.id === caseId) || null;

  state.samples.activeCaseId = caseObj ? caseObj.id : '';
  state.samples.activeCaseName = caseObj ? (caseObj.name || caseObj.id) : '';
  state.samples.placedByUrl = {};

  if (toolbarSelect) toolbarSelect.value = state.samples.activeCaseId;
  if (emptySelect) emptySelect.value = state.samples.activeCaseId;
  if (emptyLoadBtn) emptyLoadBtn.disabled = !state.samples.activeCaseId;

  if (!caseObj) {
    if (trayToggleBtn) trayToggleBtn.classList.add('hidden');
    if (autoAssignBtn) autoAssignBtn.classList.add('hidden');
    renderSampleTray();
    setSampleTrayOpen(false);
    updateHud();
    return;
  }

  if (trayToggleBtn) trayToggleBtn.classList.remove('hidden');
  if (autoAssignBtn) {
    autoAssignBtn.classList.toggle('hidden', !state.samples.autoAssign);
  }

  renderSampleTray();
  updateHud();

  if (state.samples.autoAssign && options.runAutoAssign !== false) {
    await autoAssignSampleCase(caseObj);
    setSampleTrayOpen(false);
  } else {
    setSampleTrayOpen(true);
  }
}

async function loadSampleCasesManifest() {
  const state = window.modelAppState;
  const rawBaseUrl = state.config?.project?.casesBaseUrl || state.samples.baseUrl;
  const baseUrl = rawBaseUrl.endsWith('/') ? rawBaseUrl : `${rawBaseUrl}/`;
  state.samples.baseUrl = baseUrl;

  const toolbarSelect = document.getElementById('sample-case-select');
  const emptySelect = document.getElementById('empty-sample-select');
  const emptySampleBox = document.getElementById('empty-sample-box');
  const emptyLoadBtn = document.getElementById('btn-empty-sample-load');

  try {
    const res = await fetch(`${baseUrl}cases.json`, { cache: 'no-store' });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = await res.json();

    state.samples.autoAssign = Boolean(data.autoAssign);
    state.samples.allowUrlAutoLoad = data.allowUrlAutoLoad !== false;

    const rawCases = Array.isArray(data.cases) ? data.cases : [];
    const filtered = rawCases.filter(
      (c) => c && Array.isArray(c.apps) && c.apps.includes('m-kori') && c.model && typeof c.model === 'object'
    );
    state.samples.cases = filtered;

    const populateSelect = (selectEl, placeholderText) => {
      if (!selectEl) return;
      selectEl.innerHTML = '';
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = placeholderText;
      selectEl.appendChild(defOpt);

      filtered.forEach((c) => {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name || c.id;
        selectEl.appendChild(opt);
      });
    };

    populateSelect(toolbarSelect, '견본 케이스...');
    populateSelect(emptySelect, '견본 케이스 선택...');

    if (filtered.length > 0) {
      if (toolbarSelect) toolbarSelect.disabled = false;
      if (emptySampleBox) emptySampleBox.classList.remove('hidden');
      if (emptyLoadBtn) emptyLoadBtn.disabled = true;
    } else {
      if (toolbarSelect) toolbarSelect.disabled = true;
      if (emptySampleBox) emptySampleBox.classList.add('hidden');
    }
  } catch (err) {
    console.warn('[m-kori-100] 외부 견본 케이스 목록(cases.json) 로드 실패:', err);
    if (toolbarSelect) toolbarSelect.disabled = true;
    if (emptySampleBox) emptySampleBox.classList.add('hidden');
  }
}

/* ==========================================================================
   이미지 로드 및 파일명 키워드 자동 매칭 (6개 모형 뷰 + 파노라마 참고 뷰)
   ========================================================================== */
function matchViewIdByFilename(fileName) {
  const state = window.modelAppState;
  const lower = fileName.toLowerCase();

  const resolveIfExists = (targetId) => (state.views[targetId] ? targetId : null);

  if (lower.includes('pano') || lower.includes('파노') || lower.includes('opg')) {
    return resolveIfExists(VIEW_IDS.PANORAMA);
  }

  if (lower.includes('cos') || lower.includes('spee') || lower.includes('스피')) {
    return resolveIfExists(VIEW_IDS.LOWER_COS);
  }

  if (lower.includes('front') || lower.includes('정면') || lower.includes('ant')) {
    return resolveIfExists(VIEW_IDS.FRONTAL);
  }

  if (
    /(^|[^a-z])(right|rt)([^a-z]|$)/i.test(lower) ||
    lower.includes('우측') ||
    lower.includes('(우)') ||
    lower.includes('_우') ||
    lower.includes('우_') ||
    lower.includes('우.') ||
    lower.includes('교합우')
  ) {
    return resolveIfExists(VIEW_IDS.RIGHT_BUCCAL);
  }

  if (
    /(^|[^a-z])(left|lt)([^a-z]|$)/i.test(lower) ||
    lower.includes('좌측') ||
    lower.includes('(좌)') ||
    lower.includes('_좌') ||
    lower.includes('좌_') ||
    lower.includes('좌.') ||
    lower.includes('교합좌')
  ) {
    return resolveIfExists(VIEW_IDS.LEFT_BUCCAL);
  }

  if (
    lower.includes('upper') ||
    /(^|[^a-z])mx([^a-z]|$)/i.test(lower) ||
    lower.includes('maxilla') ||
    lower.includes('상악')
  ) {
    return resolveIfExists(VIEW_IDS.UPPER_OCCLUSAL);
  }

  if (
    lower.includes('lower') ||
    /(^|[^a-z])mn([^a-z]|$)/i.test(lower) ||
    lower.includes('mandib') ||
    lower.includes('하악')
  ) {
    return resolveIfExists(VIEW_IDS.LOWER_OCCLUSAL);
  }

  return null;
}

function loadImageFileIntoView(file, targetViewId) {
  return new Promise((resolve, reject) => {
    const state = window.modelAppState;
    const view = state.views[targetViewId];
    if (!view) {
      reject(new Error(`유효하지 않은 뷰 ID: ${targetViewId}`));
      return;
    }

    const objectUrl = URL.createObjectURL(file);
    const img = new Image();

    img.onload = () => {
      URL.revokeObjectURL(objectUrl);

      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;

      applyVisualSourceToView(view, img, width, height, {
        resetGeometry: false,
        newFileName: file.name
      });
      fitImageToCanvas(view);

      if (state.activeViewId === targetViewId) {
        syncEmptyState();
        syncToolbarUI();
        syncCalibrationUI();
        updateHud();
        requestRender();
      } else {
        syncCalibrationUI();
      }
      updateViewTabDots();
      resolve(view);
    };

    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error(`이미지를 읽을 수 없습니다: ${file.name}`));
    };

    img.src = objectUrl;
  });
}

async function handleBatchFileImport(fileList) {
  const files = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) {
    showToast('불러올 수 있는 이미지 파일이 없습니다.', 'warn');
    return;
  }

  const matched = [];
  const unmatched = [];

  for (const file of files) {
    const matchedId = matchViewIdByFilename(file.name);
    if (matchedId) {
      try {
        await loadImageFileIntoView(file, matchedId);
        matched.push({ file: file.name, viewLabel: window.modelAppState.views[matchedId].label });
      } catch (err) {
        console.error(err);
      }
    } else {
      unmatched.push(file);
    }
  }

  if (files.length === 1 && unmatched.length === 1) {
    const activeView = getActiveView();
    if (activeView) {
      await loadImageFileIntoView(unmatched[0], activeView.id);
      showToast(`'${unmatched[0].name}' 이미지를 [${activeView.label}]에 로드했습니다.`, 'success');
      return;
    }
  }

  if (matched.length > 0 && unmatched.length === 0) {
    showToast(`${matched.length}개 이미지를 각 뷰에 자동 매칭하여 불러왔습니다.`, 'success');
  } else if (matched.length > 0 && unmatched.length > 0) {
    showToast(
      `${matched.length}개 자동 매칭 완료, ${unmatched.length}개는 파일명 키워드 미일치로 건너뛰었습니다.`,
      'warn'
    );
  } else {
    showToast(
      '파일명 키워드(upper/lower/front/right/left/cos/pano 또는 상악/하악/정면/우/좌/파노라마)와 일치하는 뷰가 없습니다.',
      'warn'
    );
  }
}

/* ==========================================================================
   헤더 / 스텝 바 / 툴바 / 관리모드 3단 전환 이벤트 바인딩
   ========================================================================== */
function emitAdminModeChange(isAdmin) {
  const state = window.modelAppState;
  if (!Array.isArray(state.hooks?.onAdminModeChange)) return;
  state.hooks.onAdminModeChange.forEach((fn) => {
    try {
      fn(isAdmin);
    } catch (e) {
      console.error(e);
    }
  });
}

export function setActiveStep(stepNum) {
  const state = window.modelAppState;
  const wasAdmin = state.isAdminMode;
  state.activeStep = stepNum;
  state.isAdminMode = false;

  if (stepNum !== 1) {
    setInteractionMode('pan');
  }

  if (wasAdmin) {
    emitAdminModeChange(false);
  }

  syncStepAndAdminUI();
  if (wasAdmin) {
    resizeCanvas();
  }
  if (stepNum === 3) {
    refreshAnalysisUI();
  }
  requestRender();

  state.hooks.onStepChange.forEach((fn) => {
    try {
      fn(stepNum);
    } catch (e) {
      console.error(e);
    }
  });
}

function toggleAdminMode(forceValue) {
  const state = window.modelAppState;
  const nextAdmin = typeof forceValue === 'boolean' ? forceValue : !state.isAdminMode;
  if (nextAdmin === state.isAdminMode) return;

  state.isAdminMode = nextAdmin;
  if (state.isAdminMode) {
    setInteractionMode('pan');
  }

  emitAdminModeChange(state.isAdminMode);

  if (state.isAdminMode) {
    refreshGradingUI();
  } else if (state.activeStep === 3) {
    refreshAnalysisUI();
  }

  syncStepAndAdminUI();
  resizeCanvas();
  requestRender();
}

function syncStepAndAdminUI() {
  const state = window.modelAppState;
  const isAdmin = Boolean(state.isAdminMode);

  // 3단 레이아웃 전환 (#app-main.admin-mode + #admin-sidebar)
  const appMain = document.getElementById('app-main');
  const adminSidebar = document.getElementById('admin-sidebar');
  if (appMain) {
    appMain.classList.toggle('admin-mode', isAdmin);
  }
  if (adminSidebar) {
    adminSidebar.classList.toggle('hidden', !isAdmin);
  }

  // 관리모드 진입 시 헤더 학생 전용 컨트롤 숨김
  document.querySelector('.student-meta')?.classList.toggle('admin-hidden', isAdmin);
  document.querySelector('.header-divider')?.classList.toggle('admin-hidden', isAdmin);
  document.getElementById('step-bar')?.classList.toggle('admin-hidden', isAdmin);
  document.getElementById('btn-load-work')?.classList.toggle('admin-hidden', isAdmin);
  document.getElementById('btn-temp-save')?.classList.toggle('admin-hidden', isAdmin);
  document.getElementById('btn-submit-save')?.classList.toggle('admin-hidden', isAdmin);

  document.querySelectorAll('#step-bar .step-btn').forEach((btn) => {
    const s = Number(btn.dataset.step);
    btn.classList.toggle('active', !isAdmin && s === state.activeStep);
  });

  const adminBtn = document.getElementById('btn-admin-mode');
  if (adminBtn) {
    adminBtn.classList.toggle('active', isAdmin);
    adminBtn.textContent = isAdmin ? '학생 모드 복귀' : '관리모드';
  }

  const p1 = document.getElementById('inspector-step-1');
  const p2 = document.getElementById('inspector-step-2');
  const p3 = document.getElementById('inspector-step-3');
  const pAdmin = document.getElementById('inspector-admin');

  if (p1) p1.classList.toggle('hidden', isAdmin || state.activeStep !== 1);
  if (p2) p2.classList.toggle('hidden', isAdmin || state.activeStep !== 2);
  if (p3) p3.classList.toggle('hidden', isAdmin || state.activeStep !== 3);
  if (pAdmin) pAdmin.classList.toggle('hidden', !isAdmin);
}

export function syncStudentHeaderUI() {
  const state = window.modelAppState;
  const numInput = document.getElementById('student-number');
  const nameInput = document.getElementById('student-name');

  if (numInput) numInput.value = state.student.number || '';
  if (nameInput) nameInput.value = state.student.name || '';

  document.querySelectorAll('#gender-toggle .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.gender === state.student.gender);
  });

  document.querySelectorAll('#dentition-toggle .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dentition === state.student.dentitionType);
  });
}

function bindHeaderAndToolbarEvents() {
  const state = window.modelAppState;

  // 학생 정보 입력
  const numInput = document.getElementById('student-number');
  const nameInput = document.getElementById('student-name');
  if (numInput) {
    numInput.addEventListener('input', (e) => {
      state.student.number = e.target.value.trim();
      scheduleAutoSave();
    });
  }
  if (nameInput) {
    nameInput.addEventListener('input', (e) => {
      state.student.name = e.target.value.trim();
      scheduleAutoSave();
    });
  }

  // 성별 토글
  document.querySelectorAll('#gender-toggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.student.gender = btn.dataset.gender;
      syncStudentHeaderUI();
      notifyDataChanged();
    });
  });

  // 치열유형 토글
  document.querySelectorAll('#dentition-toggle .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.student.dentitionType = btn.dataset.dentition;
      syncStudentHeaderUI();
      notifyDataChanged();
    });
  });

  // 스텝 바
  document.querySelectorAll('#step-bar .step-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      setActiveStep(Number(btn.dataset.step));
    });
  });

  // 헤더 액션 버튼 (.model_edu 불러오기 / 임시저장 / 저장 및 제출 / 관리모드)
  const loadWorkInput = document.getElementById('input-load-model-edu');
  document.getElementById('btn-load-work')?.addEventListener('click', () => {
    if (loadWorkInput) {
      loadWorkInput.value = '';
      loadWorkInput.click();
    }
  });
  loadWorkInput?.addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    await importModelEduFile(file);
  });

  document.getElementById('btn-temp-save')?.addEventListener('click', () => saveAutoDraft(false));
  document.getElementById('btn-submit-save')?.addEventListener('click', exportModelEduFile);
  document.getElementById('btn-admin-mode')?.addEventListener('click', () => toggleAdminMode());
  document.getElementById('btn-exit-admin')?.addEventListener('click', () => toggleAdminMode(false));

  // 빈 캔버스 중앙 이미지 선택 버튼 (단일: 현재 뷰 / 다중: 파일명 키워드 자동 매칭)
  const filePicker = document.getElementById('input-file-picker');
  document.getElementById('btn-empty-load')?.addEventListener('click', () => {
    if (filePicker) {
      filePicker.value = '';
      filePicker.click();
    }
  });

  filePicker?.addEventListener('change', async (e) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;

    if (files.length === 1) {
      const view = getActiveView();
      if (!view) return;
      try {
        await loadImageFileIntoView(files[0], view.id);
        showToast(`[${view.label}] 이미지를 불러왔습니다.`, 'success');
      } catch (err) {
        showToast(err.message, 'warn');
      }
    } else {
      await handleBatchFileImport(files);
    }
  });

  // 견본 케이스 선택 및 트레이 컨트롤 이벤트
  document.getElementById('sample-case-select')?.addEventListener('change', (e) => {
    selectSampleCase(e.target.value);
  });

  const emptySampleSelect = document.getElementById('empty-sample-select');
  const emptySampleLoadBtn = document.getElementById('btn-empty-sample-load');
  emptySampleSelect?.addEventListener('change', (e) => {
    if (emptySampleLoadBtn) {
      emptySampleLoadBtn.disabled = !e.target.value;
    }
  });
  emptySampleLoadBtn?.addEventListener('click', () => {
    if (emptySampleSelect && emptySampleSelect.value) {
      selectSampleCase(emptySampleSelect.value);
    }
  });

  document.getElementById('btn-sample-tray-toggle')?.addEventListener('click', () => {
    setSampleTrayOpen(!state.samples.trayOpen);
  });

  document.getElementById('btn-sample-tray-close')?.addEventListener('click', () => {
    setSampleTrayOpen(false);
  });

  document.getElementById('btn-sample-auto-assign')?.addEventListener('click', () => {
    const caseObj = state.samples.cases.find((c) => c.id === state.samples.activeCaseId);
    if (caseObj) {
      autoAssignSampleCase(caseObj);
    }
  });

  // 캔버스 영역 드래그 앤 드롭 지원 (견본 트레이 드롭 + 로컬 파일 단일/다중)
  const stage = document.getElementById('canvas-stage');
  if (stage) {
    stage.addEventListener('dragover', (e) => {
      e.preventDefault();
      stage.classList.add('drag-over');
    });
    stage.addEventListener('dragleave', () => {
      stage.classList.remove('drag-over');
    });
    stage.addEventListener('drop', async (e) => {
      e.preventDefault();
      stage.classList.remove('drag-over');

      const samplePayload = e.dataTransfer?.getData('application/x-mkori-sample');
      if (samplePayload) {
        try {
          const data = JSON.parse(samplePayload);
          if (data && data.url) {
            await placeSampleImageIntoActiveView(data.url, data.fileName || 'sample.jpg');
          }
        } catch (err) {
          console.error('[m-kori-100] 견본 드롭 데이터 파싱 실패:', err);
        }
        return;
      }

      const files = e.dataTransfer && e.dataTransfer.files;
      if (!files || files.length === 0) return;

      if (files.length === 1) {
        const view = getActiveView();
        if (view && files[0].type.startsWith('image/')) {
          try {
            await loadImageFileIntoView(files[0], view.id);
            showToast(`[${view.label}] 이미지를 불러왔습니다.`, 'success');
          } catch (err) {
            showToast(err.message, 'warn');
          }
        }
      } else {
        await handleBatchFileImport(files);
      }
    });
  }

  // 화면 맞춤 / 줌 버튼
  document.getElementById('btn-fit-view')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view || !view.image) return;
    fitImageToCanvas(view);
    syncToolbarUI();
    requestRender();
  });

  document.getElementById('btn-zoom-in')?.addEventListener('click', () => {
    zoomByFactor(1.2);
  });

  document.getElementById('btn-zoom-out')?.addEventListener('click', () => {
    zoomByFactor(1 / 1.2);
  });

  // 가이드 레이어 토글
  document.getElementById('toggle-layer-grid')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view) return;
    view.symmetry.showGrid = !view.symmetry.showGrid;
    state.layers.grid = view.symmetry.showGrid;
    syncToolbarUI();
    syncCalibrationUI();
    requestRender();
  });

  document.getElementById('toggle-layer-symmetry')?.addEventListener('click', () => {
    state.layers.symmetryGuide = !state.layers.symmetryGuide;
    syncToolbarUI();
    requestRender();
  });

  // 개별 계측선 레이어 토글 4종
  const bindMeasLayerToggle = (btnId, layerKey) => {
    document.getElementById(btnId)?.addEventListener('click', () => {
      state.layers[layerKey] = !state.layers[layerKey];
      syncToolbarUI();
      requestRender();
    });
  };
  bindMeasLayerToggle('toggle-layer-teeth', 'measTeeth');
  bindMeasLayerToggle('toggle-layer-avail', 'measAvail');
  bindMeasLayerToggle('toggle-layer-arch', 'measArch');
  bindMeasLayerToggle('toggle-layer-occlusion', 'measOcclusion');

  // 단축키 Esc: 활성 지정 모드 취소
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.interactionMode !== 'pan') {
      setInteractionMode('pan');
    }
  });
}

/* ==========================================================================
   초기화 부트스트랩
   ========================================================================== */
async function bootstrap() {
  const state = initGlobalState();
  const config = await loadConfig();
  state.config = config;

  const viewList = normalizeViewsFromConfig(config);
  state.viewOrder = viewList.map((v) => v.id);
  viewList.forEach((v) => {
    state.views[v.id] = createEmptyViewState(v);
  });

  if (!state.views[state.activeViewId] && state.viewOrder.length > 0) {
    state.activeViewId = state.viewOrder[0];
  }

  buildViewTabs(viewList);
  syncStudentHeaderUI();
  bindHeaderAndToolbarEvents();

  initCanvas();
  initCalibration();

  // Phase 2 계측 모듈 동적 연결
  try {
    const measMod = await import('./measurement.js?v=8');
    if (typeof measMod.initMeasurement === 'function') {
      measMod.initMeasurement();
    }
  } catch (err) {
    console.info('[m-kori-100] measurement.js 동적 로드 건너뜀:', err?.message || err);
  }

  initAnalysis();
  initGrading();
  resizeCanvas();

  syncStepAndAdminUI();
  setActiveView(state.activeViewId);
  renderCanvas();

  // 외부 견본 케이스 목록 로드 및 URL 파라미터(?case=) 자동 활성화
  await loadSampleCasesManifest();
  if (state.samples.allowUrlAutoLoad) {
    const paramCaseId = new URLSearchParams(window.location.search).get('case');
    if (paramCaseId && state.samples.cases.some((c) => c.id === paramCaseId)) {
      await selectSampleCase(paramCaseId);
    }
  }

  // 이전 임시 저장 내역 복원 확인
//  promptRestoreAutoDraft();
}

document.addEventListener('DOMContentLoaded', bootstrap);