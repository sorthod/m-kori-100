import {
  isNum,
  clamp,
  dist2D,
  pointToSegmentDist,
  sanitizeFilenamePart,
  downloadCanvasPng
} from './utils.js?v=8';

import {
  getState,
  getActiveView,
  setActiveStep,
  updateViewTabDots,
  syncToolbarUI,
  updateHud,
  showToast,
  hasViewCalibrationOrMeasurements,
  replaceViewImageFromCanvas,
  recalculateMeasurementsForView,
  notifyDataChanged
} from './app.js?v=8';

import {
  getCanvasElement,
  getCanvasPointerPos,
  isSpacePanActive,
  setPreviewPointer,
  setPreprocessPreviewBox,
  setCanvasCursor,
  imageToScreen,
  screenToImage,
  alignedToScreen,
  screenToAligned,
  requestRender
} from './canvas.js?v=8';

const HIT_RADIUS_PX = 10;
const SEGMENT_HIT_PX = 7;
const HGUIDE_HIT_PX = 8;
const CROP_HANDLE_HIT_PX = 9;
const MIN_CROP_SIZE_PX = 10;
const MIN_MASK_SIZE_PX = 4;

// 포인터 드래그 및 선택 상태
let dragTarget = null;
// null | 'cal-p1' | 'cal-p2' | 'hguide'
// | 'crop-create' | 'crop-move' | 'crop-nw' | 'crop-n' | 'crop-ne' | 'crop-e' | 'crop-se' | 'crop-s' | 'crop-sw' | 'crop-w'
// | 'mask-create'

let selectedCalPoint = null; // null | { viewId, key: 'cal-p1' | 'cal-p2' }
let preprocessDragStartImg = null;
let preprocessInitialRect = null;
let rotationNotifyTimer = 0;

/* ==========================================================================
   기하 · 상태 유틸리티
   ========================================================================== */
function clampImagePoint(pt, view) {
  return {
    x: clamp(pt.x, 0, view.width),
    y: clamp(pt.y, 0, view.height)
  };
}

function canEditCalibration(state) {
  return Boolean(state && state.activeStep === 1 && !state.isAdminMode);
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function setSelectedCalPoint(view, key) {
  const state = getState();
  if (state && state.views) {
    Object.values(state.views).forEach((v) => {
      if (v && v.calibration) {
        v.calibration.selectedPoint = null;
      }
    });
  }
  if (view && (key === 'cal-p1' || key === 'cal-p2')) {
    selectedCalPoint = { viewId: view.id, key };
    view.calibration.selectedPoint = key;
  } else {
    selectedCalPoint = null;
  }
}

function hitTestCalibration(screenPos, view) {
  const cal = view.calibration;
  if (!cal.p1 && !cal.p2) return null;

  if (cal.p1) {
    const sp1 = imageToScreen(cal.p1.x, cal.p1.y, view);
    if (dist2D(screenPos, sp1) <= HIT_RADIUS_PX) return 'cal-p1';
  }
  if (cal.p2) {
    const sp2 = imageToScreen(cal.p2.x, cal.p2.y, view);
    if (dist2D(screenPos, sp2) <= HIT_RADIUS_PX) return 'cal-p2';
  }
  if (cal.p1 && cal.p2) {
    const sp1 = imageToScreen(cal.p1.x, cal.p1.y, view);
    const sp2 = imageToScreen(cal.p2.x, cal.p2.y, view);
    if (pointToSegmentDist(screenPos, sp1, sp2) <= SEGMENT_HIT_PX) {
      return 'cal-segment';
    }
  }
  return null;
}

function hitTestHorizontalGuide(screenPos, view) {
  const state = getState();
  if (state.activeStep !== 1 || state.isAdminMode) {
    return false;
  }
  if (!view || !view.isOcclusal || !view.image || !state.layers.symmetryGuide) {
    return false;
  }
  const hGuideAlignedY = view.symmetry.hGuideY !== null ? view.symmetry.hGuideY : view.height / 2;
  const hGuideScreenY = alignedToScreen(0, hGuideAlignedY, view).y;
  return Math.abs(screenPos.y - hGuideScreenY) <= HGUIDE_HIT_PX;
}

/* ==========================================================================
   크롭 핸들 / 내부 / 마스킹 박스 히트 테스트
   ========================================================================== */
function hitTestCropRect(screenPos, rect, view) {
  if (!rect || rect.w <= 0 || rect.h <= 0) return null;

  const tl = imageToScreen(rect.x, rect.y, view);
  const br = imageToScreen(rect.x + rect.w, rect.y + rect.h, view);
  const sx = tl.x;
  const sy = tl.y;
  const ex = br.x;
  const ey = br.y;
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;

  const handles = [
    { key: 'crop-nw', x: sx, y: sy },
    { key: 'crop-ne', x: ex, y: sy },
    { key: 'crop-se', x: ex, y: ey },
    { key: 'crop-sw', x: sx, y: ey },
    { key: 'crop-n', x: mx, y: sy },
    { key: 'crop-e', x: ex, y: my },
    { key: 'crop-s', x: mx, y: ey },
    { key: 'crop-w', x: sx, y: my }
  ];

  for (const h of handles) {
    if (Math.abs(screenPos.x - h.x) <= CROP_HANDLE_HIT_PX && Math.abs(screenPos.y - h.y) <= CROP_HANDLE_HIT_PX) {
      return h.key;
    }
  }

  if (screenPos.x >= sx && screenPos.x <= ex && screenPos.y >= sy && screenPos.y <= ey) {
    return 'crop-move';
  }

  return null;
}

function getCursorForCropHit(hit) {
  switch (hit) {
    case 'crop-nw':
    case 'crop-se':
      return 'cursor-nwse-resize';
    case 'crop-ne':
    case 'crop-sw':
      return 'cursor-nesw-resize';
    case 'crop-n':
    case 'crop-s':
      return 'cursor-ns-resize';
    case 'crop-e':
    case 'crop-w':
      return 'cursor-ew-resize';
    case 'crop-move':
      return 'cursor-move';
    default:
      return 'cursor-crosshair';
  }
}

function hitTestMaskBoxIndex(imgPos, boxes) {
  for (let i = boxes.length - 1; i >= 0; i--) {
    const b = boxes[i];
    if (imgPos.x >= b.x && imgPos.x <= b.x + b.w && imgPos.y >= b.y && imgPos.y <= b.y + b.h) {
      return i;
    }
  }
  return -1;
}

/* ==========================================================================
   전처리 유틸리티 (파일명 접두어, 동일 해상도 모형 뷰 탐색, PNG 다운로드)
   ========================================================================== */
function getSanitizedPrefix() {
  const state = getState();
  return sanitizeFilenamePart(state.preprocess.prefix, 'Case_01');
}

function getSameResolutionModelViews(sourceView) {
  const state = getState();
  if (!sourceView || !sourceView.image || sourceView.isPanorama) {
    return [];
  }
  return state.viewOrder
    .map((id) => state.views[id])
    .filter(
      (v) =>
        v &&
        !v.isPanorama &&
        Boolean(v.image) &&
        v.width === sourceView.width &&
        v.height === sourceView.height
    );
}

function getLoadedViews() {
  const state = getState();
  return state.viewOrder
    .map((id) => state.views[id])
    .filter((v) => v && Boolean(v.image));
}

function downloadCleanViewPng(view, prefix) {
  if (!view || !view.image) return Promise.resolve(false);

  const fileName = `${prefix}_${view.id}.png`;
  if (view.cleanCanvas) {
    return downloadCanvasPng(view.cleanCanvas, fileName);
  }

  const offscreen = document.createElement('canvas');
  offscreen.width = view.width;
  offscreen.height = view.height;
  const offCtx = offscreen.getContext('2d');
  offCtx.drawImage(view.image, 0, 0, view.width, view.height);
  return downloadCanvasPng(offscreen, fileName);
}

/* ==========================================================================
   물리적 1:1 픽셀 크롭 (단일 / 동일 해상도 모형 뷰 일괄 · 직접 캔버스 교체)
   ========================================================================== */
function applyPhysicalCrop(batchSameResolution = false) {
  const state = getState();
  const activeView = getActiveView();
  const rect = state.preprocess.cropRect;

  if (!activeView || !activeView.image) {
    showToast('이미지가 로드된 뷰에서만 자르기를 적용할 수 있습니다.', 'warn');
    return;
  }

  if (!rect || rect.w < MIN_CROP_SIZE_PX || rect.h < MIN_CROP_SIZE_PX) {
    showToast('자르기 영역을 먼저 지정하세요. (최소 10 × 10 px)', 'warn');
    return;
  }

  const targets = batchSameResolution ? getSameResolutionModelViews(activeView) : [activeView];
  if (targets.length === 0) {
    showToast('동일 해상도의 대상 모형 뷰가 없습니다.', 'warn');
    return;
  }

  const hasExistingData = targets.some((v) => hasViewCalibrationOrMeasurements(v.id));
  if (hasExistingData) {
    const ok = window.confirm(
      '이미지를 자르면 기존 캘리브레이션·대칭·계측 데이터가 초기화됩니다. 계속하시겠습니까?'
    );
    if (!ok) return;
  }

  const sx = clamp(Math.round(rect.x), 0, activeView.width - 1);
  const sy = clamp(Math.round(rect.y), 0, activeView.height - 1);
  const sw = clamp(Math.round(rect.w), 1, activeView.width - sx);
  const sh = clamp(Math.round(rect.h), 1, activeView.height - sy);
  const prefix = getSanitizedPrefix();

  try {
    for (const targetView of targets) {
      const offscreen = document.createElement('canvas');
      offscreen.width = sw;
      offscreen.height = sh;
      const offCtx = offscreen.getContext('2d');
      const srcVisual = targetView.cleanCanvas || targetView.image;
      offCtx.drawImage(srcVisual, sx, sy, sw, sh, 0, 0, sw, sh);

      const anonymizedName = `${prefix}_${targetView.id}.png`;
      replaceViewImageFromCanvas(targetView, offscreen, {
        resetGeometry: true,
        reuseCanvas: true,
        newFileName: anonymizedName
      });
    }

    setSelectedCalPoint(null, null);
    state.preprocess.cropRect = null;
    setInteractionMode('pan');
    updateViewTabDots();
    syncToolbarUI();
    syncCalibrationUI();
    updateHud();
    requestRender();
    notifyDataChanged();

    if (batchSameResolution) {
      showToast(
        `${targets.length}개 동일 해상도 모형 뷰를 ${sw} × ${sh} px로 일괄 자르기 완료했습니다.`,
        'success'
      );
    } else {
      showToast(`[${activeView.label}] 이미지를 ${sw} × ${sh} px로 자르기 완료했습니다.`, 'success');
    }
  } catch (err) {
    console.error('[m-kori-100] 크롭 실패:', err);
    showToast('이미지 자르기 처리 중 오류가 발생했습니다.', 'warn');
  }
}

/* ==========================================================================
   영구 검은 박스 마스킹 적용 (해상도·좌표 유지 · 직접 캔버스 교체)
   ========================================================================== */
function applyPermanentMask() {
  const state = getState();
  const activeView = getActiveView();
  const boxes = state.preprocess.maskBoxes;

  if (!activeView || !activeView.image) {
    showToast('이미지가 로드된 뷰에서만 마스킹을 적용할 수 있습니다.', 'warn');
    return;
  }

  if (!boxes || boxes.length === 0) {
    showToast('적용할 검은 박스 영역을 먼저 지정하세요.', 'warn');
    return;
  }

  try {
    const offscreen = document.createElement('canvas');
    offscreen.width = activeView.width;
    offscreen.height = activeView.height;
    const offCtx = offscreen.getContext('2d');
    const srcVisual = activeView.cleanCanvas || activeView.image;

    offCtx.drawImage(srcVisual, 0, 0, activeView.width, activeView.height);
    offCtx.fillStyle = '#000000';
    boxes.forEach((b) => {
      const x = clamp(Math.round(b.x), 0, activeView.width);
      const y = clamp(Math.round(b.y), 0, activeView.height);
      const w = clamp(Math.round(b.w), 0, activeView.width - x);
      const h = clamp(Math.round(b.h), 0, activeView.height - y);
      if (w > 0 && h > 0) {
        offCtx.fillRect(x, y, w, h);
      }
    });

    const appliedCount = boxes.length;
    replaceViewImageFromCanvas(activeView, offscreen, {
      resetGeometry: false,
      reuseCanvas: true
    });

    state.preprocess.maskBoxes = [];
    setPreprocessPreviewBox(null);
    setInteractionMode('pan');
    syncToolbarUI();
    syncCalibrationUI();
    updateHud();
    requestRender();

    showToast(
      `[${activeView.label}]에 ${appliedCount}개 마스킹 박스를 영구 적용했습니다. (기존 좌표 유지)`,
      'success'
    );
  } catch (err) {
    console.error('[m-kori-100] 마스킹 적용 실패:', err);
    showToast('마스킹 적용 중 오류가 발생했습니다.', 'warn');
  }
}

/* ==========================================================================
   캘리브레이션 계산 및 일괄 적용 (기존 계측값 mm 즉시 재계산 연동)
   ========================================================================== */
function recalculateCalibration(view) {
  if (!view) return;
  const cal = view.calibration;
  if (!cal.p1 || !cal.p2) {
    return;
  }
  const pxDist = dist2D(cal.p1, cal.p2);
  if (pxDist > 1 && cal.realMm > 0) {
    cal.mmPerPx = cal.realMm / pxDist;
  } else {
    cal.mmPerPx = null;
  }
  recalculateMeasurementsForView(view.id);
}

function resetCalibration(view, silent = false) {
  if (!view) return;
  view.calibration.p1 = null;
  view.calibration.p2 = null;
  view.calibration.mmPerPx = null;
  setSelectedCalPoint(null, null);
  recalculateMeasurementsForView(view.id);

  updateViewTabDots();
  syncCalibrationUI();
  updateHud();
  requestRender();
  notifyDataChanged();

  if (!silent) {
    showToast(`[${view.label}] 캘리브레이션을 초기화했습니다.`, 'info');
  }
}

function applyCalibrationToModelViews() {
  const state = getState();
  const sourceView = getActiveView();
  if (!sourceView || sourceView.isPanorama) {
    showToast('파노라마 참고 뷰에서는 모형 일괄 배율 적용을 사용할 수 없습니다.', 'warn');
    return;
  }
  if (!isNum(sourceView.calibration.mmPerPx) || sourceView.calibration.mmPerPx <= 0) {
    showToast('먼저 현재 뷰의 캘리브레이션을 완료하세요.', 'warn');
    return;
  }

  const mmPerPx = sourceView.calibration.mmPerPx;
  const realMm = sourceView.calibration.realMm;
  let appliedCount = 0;

  state.viewOrder.forEach((viewId) => {
    const target = state.views[viewId];
    if (!target || target.id === sourceView.id || target.isPanorama) {
      return;
    }
    target.calibration.mmPerPx = mmPerPx;
    target.calibration.realMm = realMm;
    recalculateMeasurementsForView(target.id);
    appliedCount += 1;
  });

  updateViewTabDots();
  syncCalibrationUI();
  updateHud();
  requestRender();
  notifyDataChanged();

  showToast(
    `나머지 ${appliedCount}개 모형 뷰에 동일 배율(${mmPerPx.toFixed(5)} mm/px)을 적용했습니다.`,
    'success'
  );
}

/* ==========================================================================
   대칭 정중선 자동 회전 계산
   ========================================================================== */
function applyMidlineAutoRotation(view) {
  const sym = view.symmetry;
  if (!sym.p1 || !sym.p2) return;

  let dx = sym.p2.x - sym.p1.x;
  let dy = sym.p2.y - sym.p1.y;
  if (Math.hypot(dx, dy) < 2) return;

  if (dy < 0) {
    dx = -dx;
    dy = -dy;
  }

  const currentAngle = Math.atan2(dy, dx);
  sym.rotationRad = Math.PI / 2 - currentAngle;

  const deg = (sym.rotationRad * 180) / Math.PI;
  syncCalibrationUI();
  requestRender();
  notifyDataChanged();
  showToast(`정중선을 수직(90°)으로 정렬했습니다. (회전각 ${deg >= 0 ? '+' : ''}${deg.toFixed(1)}°)`, 'success');
}

function resetMidlinePoints(view) {
  if (!view) return;
  view.symmetry.p1 = null;
  view.symmetry.p2 = null;
  syncCalibrationUI();
  requestRender();
  notifyDataChanged();
  showToast('정중선 기준점을 초기화했습니다.', 'info');
}

function resetRotation(view) {
  if (!view) return;
  view.symmetry.rotationRad = 0;
  syncCalibrationUI();
  requestRender();
  notifyDataChanged();
  showToast('회전 각도를 0.0°로 초기화했습니다.', 'info');
}

/* ==========================================================================
   상호작용 모드 전환
   ========================================================================== */
export function setInteractionMode(mode) {
  const state = getState();
  const view = getActiveView();

  if (mode === 'midline' && (!view || !view.isOcclusal)) {
    mode = 'pan';
  }

  if ((mode === 'crop' || mode === 'mask') && (!view || !view.image)) {
    showToast('먼저 현재 뷰에 이미지를 불러오세요.', 'warn');
    mode = 'pan';
  }

  const prevMode = state.interactionMode;
  state.interactionMode = mode;
  setPreviewPointer(null);
  setPreprocessPreviewBox(null);
  dragTarget = null;
  preprocessDragStartImg = null;
  preprocessInitialRect = null;

  if (mode !== 'crop') {
    state.preprocess.cropRect = null;
  }
  if (mode !== 'mask') {
    state.preprocess.maskBoxes = [];
  }

  if (
    (mode === 'crop' || mode === 'mask') &&
    prevMode !== mode &&
    view &&
    Math.abs(view.symmetry.rotationRad || 0) > 0.0001
  ) {
    showToast('전처리 모드는 회전 전 원본(0°) 기준으로 표시됩니다.', 'info');
  }

  if (mode === 'calibrate' || mode === 'midline' || mode === 'crop' || mode === 'mask') {
    setCanvasCursor('cursor-crosshair');
  } else {
    setCanvasCursor('');
  }

  syncCalibrationUI();
  updateHud();
  requestRender();
}

/* ==========================================================================
   전처리 아코디언 UI 동기화
   ========================================================================== */
function syncPreprocessUI() {
  const state = getState();
  const view = getActiveView();
  const prep = state.preprocess;
  const hasImage = Boolean(view && view.image);
  const mode = state.interactionMode;
  const isCrop = mode === 'crop';
  const isMask = mode === 'mask';
  const isPrepActive = isCrop || isMask;

  const trigger = document.getElementById('btn-preprocess-accordion');
  const body = document.getElementById('preprocess-accordion-body');
  const badge = document.getElementById('preprocess-mode-badge');

  if (trigger) {
    trigger.setAttribute('aria-expanded', prep.accordionOpen ? 'true' : 'false');
  }
  if (body) {
    body.classList.toggle('hidden', !prep.accordionOpen);
  }
  if (badge) {
    if (isCrop) {
      badge.textContent = '자르기 중';
      badge.className = 'status-badge status-active-warn';
    } else if (isMask) {
      badge.textContent = '마스킹 중';
      badge.className = 'status-badge status-active-warn';
    } else {
      badge.textContent = prep.accordionOpen ? '열림' : '접힘';
      badge.className = 'status-badge status-neutral';
    }
  }

  const btnCrop = document.getElementById('btn-preprocess-crop');
  const btnMask = document.getElementById('btn-preprocess-mask');
  const btnCancel = document.getElementById('btn-preprocess-cancel');

  if (btnCrop) {
    btnCrop.disabled = !hasImage;
    btnCrop.classList.toggle('btn-mode-active', isCrop);
  }
  if (btnMask) {
    btnMask.disabled = !hasImage;
    btnMask.classList.toggle('btn-mode-active', isMask);
  }
  if (btnCancel) {
    btnCancel.disabled = !isPrepActive;
  }

  const cropPanel = document.getElementById('preprocess-crop-controls');
  if (cropPanel) {
    cropPanel.classList.toggle('hidden', !isCrop);
  }

  const cropSizeEl = document.getElementById('crop-size-readout');
  const btnApplySingle = document.getElementById('btn-apply-crop-single');
  const btnApplyBatch = document.getElementById('btn-apply-crop-batch');
  const hasValidCrop = Boolean(
    prep.cropRect && prep.cropRect.w >= MIN_CROP_SIZE_PX && prep.cropRect.h >= MIN_CROP_SIZE_PX
  );

  if (cropSizeEl) {
    if (hasValidCrop) {
      cropSizeEl.textContent = `${Math.round(prep.cropRect.w)} × ${Math.round(prep.cropRect.h)} px`;
    } else {
      cropSizeEl.textContent = '미지정';
    }
  }

  if (btnApplySingle) {
    btnApplySingle.disabled = !hasImage || !hasValidCrop;
  }

  if (btnApplyBatch) {
    if (view && view.isPanorama) {
      btnApplyBatch.disabled = true;
      btnApplyBatch.textContent = '동일 해상도 모형 뷰 일괄 자르기 (파노라마 제외)';
    } else {
      const sameResViews = hasImage ? getSameResolutionModelViews(view) : [];
      const canBatch = hasImage && hasValidCrop && sameResViews.length > 0;
      btnApplyBatch.disabled = !canBatch;
      if (hasImage) {
        btnApplyBatch.textContent = `동일 해상도 모형 뷰 일괄 자르기 (${sameResViews.length}개 뷰)`;
      } else {
        btnApplyBatch.textContent = '동일 해상도 모형 뷰 일괄 자르기';
      }
    }
  }

  const maskPanel = document.getElementById('preprocess-mask-controls');
  if (maskPanel) {
    maskPanel.classList.toggle('hidden', !isMask);
  }

  const maskCountEl = document.getElementById('mask-count-readout');
  const btnMaskUndo = document.getElementById('btn-mask-undo');
  const btnApplyMask = document.getElementById('btn-apply-mask');
  const maskCount = prep.maskBoxes.length;

  if (maskCountEl) {
    maskCountEl.textContent = `${maskCount}개`;
  }
  if (btnMaskUndo) {
    btnMaskUndo.disabled = maskCount === 0;
  }
  if (btnApplyMask) {
    btnApplyMask.disabled = !hasImage || maskCount === 0;
  }

  const prefixInput = document.getElementById('input-export-prefix');
  if (prefixInput && document.activeElement !== prefixInput) {
    prefixInput.value = prep.prefix;
  }

  const loadedCount = getLoadedViews().length;
  const btnExportCurrent = document.getElementById('btn-export-current-png');
  const btnExportAll = document.getElementById('btn-export-all-png');

  if (btnExportCurrent) {
    btnExportCurrent.disabled = !hasImage;
  }
  if (btnExportAll) {
    btnExportAll.disabled = loadedCount === 0;
    btnExportAll.textContent =
      loadedCount > 0
        ? `전체 로드 뷰 익명화 PNG 저장 (${loadedCount}개)`
        : '전체 로드 뷰 익명화 PNG 저장';
  }
}

/* ==========================================================================
   Step 1 인스펙터 UI 동기화
   ========================================================================== */
export function syncCalibrationUI() {
  const state = getState();
  const view = getActiveView();
  if (!view) return;

  syncPreprocessUI();

  const cal = view.calibration;
  const sym = view.symmetry;
  const hasImage = Boolean(view.image);
  const hasCal = isNum(cal.mmPerPx) && cal.mmPerPx > 0;

  const activeViewChip = document.getElementById('inspector-active-view');
  if (activeViewChip) {
    activeViewChip.textContent = view.label;
  }

  const calBadge = document.getElementById('cal-status-badge');
  if (calBadge) {
    if (hasCal) {
      calBadge.textContent = '완료';
      calBadge.className = 'status-badge status-done';
    } else if (view.isPanorama) {
      calBadge.textContent = '참고용';
      calBadge.className = 'status-badge status-neutral';
    } else {
      calBadge.textContent = '미완료';
      calBadge.className = 'status-badge status-pending';
    }
  }

  const inputMm = document.getElementById('input-cal-mm');
  if (inputMm && document.activeElement !== inputMm) {
    inputMm.value = String(cal.realMm);
  }

  const btnCalMode = document.getElementById('btn-cal-mode');
  if (btnCalMode) {
    const active = state.interactionMode === 'calibrate';
    btnCalMode.classList.toggle('btn-mode-active', active);
    btnCalMode.textContent = active ? '2점 지정 중 (취소: 클릭/Esc)' : '기준 눈금 2점 지정';
    btnCalMode.disabled = !hasImage;
  }

  const btnCalReset = document.getElementById('btn-cal-reset');
  if (btnCalReset) {
    btnCalReset.disabled = !cal.p1 && !cal.p2 && !hasCal;
  }

  const mmPerPxEl = document.getElementById('cal-mm-per-px');
  if (mmPerPxEl) {
    mmPerPxEl.textContent = hasCal ? `${cal.mmPerPx.toFixed(5)} mm/px` : '-';
  }

  const btnApplyAll = document.getElementById('btn-apply-cal-all');
  if (btnApplyAll) {
    btnApplyAll.disabled = !hasCal || Boolean(view.isPanorama);
    btnApplyAll.title = view.isPanorama
      ? '파노라마 참고 뷰에서는 모형 일괄 배율 적용을 사용할 수 없습니다.'
      : '현재 뷰의 배율을 나머지 모형 뷰에 복사합니다.';
  }

  const symNotice = document.getElementById('symmetry-non-occlusal-notice');
  const symBody = document.getElementById('symmetry-controls-body');
  const symBadge = document.getElementById('sym-status-badge');

  if (symNotice) symNotice.classList.toggle('hidden', view.isOcclusal);
  if (symBody) symBody.classList.toggle('hidden', !view.isOcclusal);

  if (symBadge) {
    if (!view.isOcclusal) {
      symBadge.textContent = '교합면 전용';
      symBadge.className = 'status-badge status-neutral';
    } else if (sym.p1 && sym.p2) {
      symBadge.textContent = '정렬됨';
      symBadge.className = 'status-badge status-done';
    } else {
      symBadge.textContent = '미지정';
      symBadge.className = 'status-badge status-pending';
    }
  }

  if (view.isOcclusal) {
    const btnMidline = document.getElementById('btn-midline-mode');
    if (btnMidline) {
      const active = state.interactionMode === 'midline';
      btnMidline.classList.toggle('btn-mode-active', active);
      btnMidline.textContent = active ? '정중선 2점 클릭 중...' : '정중선 지정';
      btnMidline.disabled = !hasImage;
    }

    const btnMidReset = document.getElementById('btn-midline-reset');
    if (btnMidReset) {
      btnMidReset.disabled = !sym.p1 && !sym.p2;
    }

    const deg = (sym.rotationRad * 180) / Math.PI;
    const sliderRot = document.getElementById('slider-rotation');
    const valRot = document.getElementById('val-rotation');
    const btnRotReset = document.getElementById('btn-rotation-reset');

    if (sliderRot) {
      sliderRot.disabled = !hasImage;
      // 정중선 자동 회전각이 ±15°를 초과해도 슬라이더가 잘리지 않도록 동적 확장
      const dynamicLimit = Math.max(15, Math.min(90, Math.ceil(Math.abs(deg) + 5)));
      sliderRot.min = String(-dynamicLimit);
      sliderRot.max = String(dynamicLimit);
      sliderRot.value = clamp(deg, -dynamicLimit, dynamicLimit).toFixed(1);

      const ticks = sliderRot.nextElementSibling;
      if (ticks && ticks.classList.contains('slider-ticks')) {
        const spans = ticks.querySelectorAll('span');
        if (spans.length >= 3) {
          spans[0].textContent = `-${dynamicLimit}°`;
          spans[1].textContent = '0°';
          spans[2].textContent = `+${dynamicLimit}°`;
        }
      }
    }
    if (valRot) {
      valRot.textContent = `${deg >= 0 ? '+' : ''}${deg.toFixed(1)}°`;
    }
    if (btnRotReset) {
      btnRotReset.disabled = !hasImage || Math.abs(deg) < 0.01;
    }

    const btnSymGrid = document.getElementById('btn-toggle-sym-grid');
    if (btnSymGrid) {
      const gridOn = Boolean(sym.showGrid);
      btnSymGrid.classList.toggle('btn-primary', gridOn);
      btnSymGrid.classList.toggle('btn-secondary', !gridOn);
      btnSymGrid.setAttribute('aria-pressed', gridOn ? 'true' : 'false');
      btnSymGrid.textContent = gridOn ? '대칭 격자 끄기 (1 mm / 5 mm)' : '대칭 격자 켜기 (1 mm / 5 mm)';
    }

    const btnResetHGuide = document.getElementById('btn-reset-hguide');
    if (btnResetHGuide) {
      btnResetHGuide.disabled = !hasImage;
    }
  }
}

/* ==========================================================================
   캔버스 포인터 인터랙션 (전처리 크롭/마스킹 + 캘리브레이션/대칭)
   ========================================================================== */
function handleCanvasMouseDown(e) {
  if (e.button !== 0 || isSpacePanActive()) return;

  const state = getState();
  const view = getActiveView();
  if (!view || !view.image) return;

  const screenPos = getCanvasPointerPos(e);

  if (state.interactionMode === 'crop') {
    e.stopImmediatePropagation();
    const rect = state.preprocess.cropRect;
    const hit = hitTestCropRect(screenPos, rect, view);
    const imgPos = clampImagePoint(screenToImage(screenPos.x, screenPos.y, view), view);

    if (hit) {
      dragTarget = hit;
      preprocessDragStartImg = imgPos;
      preprocessInitialRect = { ...rect };
      setCanvasCursor(getCursorForCropHit(hit));
    } else {
      dragTarget = 'crop-create';
      preprocessDragStartImg = imgPos;
      state.preprocess.cropRect = { x: imgPos.x, y: imgPos.y, w: 0, h: 0 };
      setCanvasCursor('cursor-crosshair');
      syncPreprocessUI();
      requestRender();
    }
    return;
  }

  if (state.interactionMode === 'mask') {
    e.stopImmediatePropagation();
    const imgPos = clampImagePoint(screenToImage(screenPos.x, screenPos.y, view), view);
    dragTarget = 'mask-create';
    preprocessDragStartImg = imgPos;
    setPreprocessPreviewBox({ x: imgPos.x, y: imgPos.y, w: 0, h: 0 });
    requestRender();
    return;
  }

  if (state.interactionMode === 'calibrate') {
    const imgPos = screenToImage(screenPos.x, screenPos.y, view);
    const cal = view.calibration;

    if (!cal.p1 || (cal.p1 && cal.p2)) {
      cal.p1 = imgPos;
      cal.p2 = null;
      cal.mmPerPx = null;
      setSelectedCalPoint(view, 'cal-p1');
      recalculateMeasurementsForView(view.id);
      setPreviewPointer(screenPos);
      updateViewTabDots();
      syncCalibrationUI();
      updateHud();
      requestRender();
    } else {
      if (dist2D(cal.p1, imgPos) < 2) {
        showToast('두 점이 너무 가깝습니다. 눈금의 반대쪽 끝을 클릭하세요.', 'warn');
        return;
      }
      cal.p2 = imgPos;
      setSelectedCalPoint(view, 'cal-p2');
      recalculateCalibration(view);
      setInteractionMode('pan');
      updateViewTabDots();
      syncCalibrationUI();
      updateHud();
      requestRender();
      notifyDataChanged();
      if (cal.mmPerPx) {
        showToast(
          `[${view.label}] 캘리브레이션 완료: 1 px = ${cal.mmPerPx.toFixed(5)} mm`,
          'success'
        );
      }
    }
    return;
  }

  if (state.interactionMode === 'midline' && view.isOcclusal) {
    const imgPos = screenToImage(screenPos.x, screenPos.y, view);
    const sym = view.symmetry;

    if (!sym.p1 || (sym.p1 && sym.p2)) {
      sym.p1 = imgPos;
      sym.p2 = null;
      setPreviewPointer(screenPos);
      syncCalibrationUI();
      requestRender();
    } else {
      if (dist2D(sym.p1, imgPos) < 2) {
        showToast('정중선 두 점이 너무 가깝습니다. 전방과 후방 2점을 지정하세요.', 'warn');
        return;
      }
      sym.p2 = imgPos;
      setInteractionMode('pan');
      applyMidlineAutoRotation(view);
    }
    return;
  }

  // Step 2 및 관리모드와의 이벤트 충돌 차단: 오직 Step 1 비관리모드에서만 캘리브레이션 편집 허용
  if (canEditCalibration(state)) {
    const calHit = hitTestCalibration(screenPos, view);

    // Alt + 좌클릭으로 캘리브레이션 즉시 초기화
    if (e.altKey && calHit) {
      e.preventDefault();
      resetCalibration(view);
      return;
    }

    if (calHit === 'cal-p1' || calHit === 'cal-p2') {
      dragTarget = calHit;
      setSelectedCalPoint(view, calHit);
      setCanvasCursor('cursor-move');
      requestRender();
      return;
    }

    if (selectedCalPoint) {
      setSelectedCalPoint(null, null);
      requestRender();
    }
  }

  if (hitTestHorizontalGuide(screenPos, view)) {
    dragTarget = 'hguide';
    setCanvasCursor('cursor-ns-resize');
  }
}

function handleWindowMouseMove(e) {
  const state = getState();
  const view = getActiveView();
  if (!view || !view.image) return;

  const canvas = getCanvasElement();
  if (!canvas) return;
  const screenPos = getCanvasPointerPos(e);

  if (dragTarget && dragTarget.startsWith('crop-')) {
    const curImg = clampImagePoint(screenToImage(screenPos.x, screenPos.y, view), view);

    if (dragTarget === 'crop-create' && preprocessDragStartImg) {
      const x1 = Math.min(preprocessDragStartImg.x, curImg.x);
      const y1 = Math.min(preprocessDragStartImg.y, curImg.y);
      const x2 = Math.max(preprocessDragStartImg.x, curImg.x);
      const y2 = Math.max(preprocessDragStartImg.y, curImg.y);
      state.preprocess.cropRect = {
        x: x1,
        y: y1,
        w: x2 - x1,
        h: y2 - y1
      };
    } else if (dragTarget === 'crop-move' && preprocessDragStartImg && preprocessInitialRect) {
      const dx = curImg.x - preprocessDragStartImg.x;
      const dy = curImg.y - preprocessDragStartImg.y;
      const nx = clamp(preprocessInitialRect.x + dx, 0, view.width - preprocessInitialRect.w);
      const ny = clamp(preprocessInitialRect.y + dy, 0, view.height - preprocessInitialRect.h);
      state.preprocess.cropRect = {
        x: nx,
        y: ny,
        w: preprocessInitialRect.w,
        h: preprocessInitialRect.h
      };
    } else if (preprocessInitialRect) {
      let left = preprocessInitialRect.x;
      let top = preprocessInitialRect.y;
      let right = preprocessInitialRect.x + preprocessInitialRect.w;
      let bottom = preprocessInitialRect.y + preprocessInitialRect.h;

      if (dragTarget.includes('w')) {
        left = clamp(curImg.x, 0, right - MIN_CROP_SIZE_PX);
      }
      if (dragTarget.includes('e')) {
        right = clamp(curImg.x, left + MIN_CROP_SIZE_PX, view.width);
      }
      if (dragTarget.includes('n')) {
        top = clamp(curImg.y, 0, bottom - MIN_CROP_SIZE_PX);
      }
      if (dragTarget.includes('s')) {
        bottom = clamp(curImg.y, top + MIN_CROP_SIZE_PX, view.height);
      }

      state.preprocess.cropRect = {
        x: left,
        y: top,
        w: right - left,
        h: bottom - top
      };
    }

    syncPreprocessUI();
    requestRender();
    return;
  }

  if (dragTarget === 'mask-create' && preprocessDragStartImg) {
    const curImg = clampImagePoint(screenToImage(screenPos.x, screenPos.y, view), view);
    const x1 = Math.min(preprocessDragStartImg.x, curImg.x);
    const y1 = Math.min(preprocessDragStartImg.y, curImg.y);
    const x2 = Math.max(preprocessDragStartImg.x, curImg.x);
    const y2 = Math.max(preprocessDragStartImg.y, curImg.y);
    setPreprocessPreviewBox({
      x: x1,
      y: y1,
      w: x2 - x1,
      h: y2 - y1
    });
    requestRender();
    return;
  }

  if (!isSpacePanActive() && (state.interactionMode === 'crop' || state.interactionMode === 'mask')) {
    if (e.target === canvas) {
      if (state.interactionMode === 'crop') {
        const hit = hitTestCropRect(screenPos, state.preprocess.cropRect, view);
        setCanvasCursor(getCursorForCropHit(hit));
      } else {
        setCanvasCursor('cursor-crosshair');
      }
    }
    return;
  }

  if (dragTarget === 'cal-p1' || dragTarget === 'cal-p2') {
    const imgPos = screenToImage(screenPos.x, screenPos.y, view);
    if (dragTarget === 'cal-p1') {
      view.calibration.p1 = imgPos;
    } else {
      view.calibration.p2 = imgPos;
    }
    recalculateCalibration(view);
    updateViewTabDots();
    syncCalibrationUI();
    updateHud();
    requestRender();
    return;
  }

  if (dragTarget === 'hguide') {
    const aligned = screenToAligned(screenPos.x, screenPos.y, view);
    view.symmetry.hGuideY = aligned.y;
    requestRender();
    return;
  }

  if (
    (state.interactionMode === 'calibrate' && view.calibration.p1 && !view.calibration.p2) ||
    (state.interactionMode === 'midline' && view.symmetry.p1 && !view.symmetry.p2)
  ) {
    setPreviewPointer(screenPos);
    requestRender();
    return;
  }

  if (!isSpacePanActive() && state.interactionMode === 'pan' && e.target === canvas) {
    if (canEditCalibration(state)) {
      const calHit = hitTestCalibration(screenPos, view);
      if (calHit === 'cal-p1' || calHit === 'cal-p2') {
        setCanvasCursor('cursor-move');
        return;
      }
    }
    if (hitTestHorizontalGuide(screenPos, view)) {
      setCanvasCursor('cursor-ns-resize');
      return;
    }
    if (canEditCalibration(state)) {
      setCanvasCursor('');
    }
  }
}

function handleWindowMouseUp(e) {
  if (!dragTarget) return;

  const state = getState();
  const view = getActiveView();
  const finishedTarget = dragTarget;
  dragTarget = null;

  if (finishedTarget.startsWith('crop-')) {
    const rect = state.preprocess.cropRect;
    if (!rect || rect.w < MIN_CROP_SIZE_PX || rect.h < MIN_CROP_SIZE_PX) {
      state.preprocess.cropRect = null;
    } else if (view) {
      const x = clamp(Math.round(rect.x), 0, view.width - MIN_CROP_SIZE_PX);
      const y = clamp(Math.round(rect.y), 0, view.height - MIN_CROP_SIZE_PX);
      const w = clamp(Math.round(rect.w), MIN_CROP_SIZE_PX, view.width - x);
      const h = clamp(Math.round(rect.h), MIN_CROP_SIZE_PX, view.height - y);
      state.preprocess.cropRect = { x, y, w, h };
    }
    preprocessDragStartImg = null;
    preprocessInitialRect = null;
    syncPreprocessUI();
    requestRender();
  } else if (finishedTarget === 'mask-create') {
    if (view && preprocessDragStartImg && e) {
      const screenPos = getCanvasPointerPos(e);
      const curImg = clampImagePoint(screenToImage(screenPos.x, screenPos.y, view), view);
      const x1 = Math.round(Math.min(preprocessDragStartImg.x, curImg.x));
      const y1 = Math.round(Math.min(preprocessDragStartImg.y, curImg.y));
      const x2 = Math.round(Math.max(preprocessDragStartImg.x, curImg.x));
      const y2 = Math.round(Math.max(preprocessDragStartImg.y, curImg.y));
      const w = x2 - x1;
      const h = y2 - y1;
      if (w >= MIN_MASK_SIZE_PX && h >= MIN_MASK_SIZE_PX) {
        state.preprocess.maskBoxes.push({ x: x1, y: y1, w, h });
      }
    }
    preprocessDragStartImg = null;
    setPreprocessPreviewBox(null);
    syncPreprocessUI();
    requestRender();
  } else if (finishedTarget === 'cal-p1' || finishedTarget === 'cal-p2') {
    notifyDataChanged();
  }

  if (!isSpacePanActive()) {
    setCanvasCursor(state.interactionMode === 'pan' ? '' : 'cursor-crosshair');
  }
}

function handleCanvasDoubleClick(e) {
  const state = getState();
  const view = getActiveView();
  if (!view || !view.image) return;

  const screenPos = getCanvasPointerPos(e);

  if (state.interactionMode === 'mask') {
    e.stopImmediatePropagation();
    const imgPos = screenToImage(screenPos.x, screenPos.y, view);
    const idx = hitTestMaskBoxIndex(imgPos, state.preprocess.maskBoxes);
    if (idx !== -1) {
      state.preprocess.maskBoxes.splice(idx, 1);
      syncPreprocessUI();
      requestRender();
      showToast(`#${idx + 1} 마스킹 박스를 삭제했습니다.`, 'info');
    }
    return;
  }

  if (state.interactionMode === 'crop') {
    e.stopImmediatePropagation();
    return;
  }

  // Step 1 비관리모드에서만 캘리브레이션 더블클릭 초기화 허용
  if (!canEditCalibration(state)) return;

  const calHit = hitTestCalibration(screenPos, view);
  if (calHit) {
    resetCalibration(view);
  }
}

function handleWindowKeyDown(e) {
  const state = getState();
  if (!canEditCalibration(state) || state.interactionMode !== 'pan') return;
  if (!selectedCalPoint || isEditableElement(document.activeElement)) return;

  const view = getActiveView();
  if (!view || !view.image || view.id !== selectedCalPoint.viewId) return;

  const ptKey = selectedCalPoint.key === 'cal-p1' ? 'p1' : 'p2';
  const pt = view.calibration[ptKey];
  if (!pt) return;

  // Delete / Backspace: 캘리브레이션 초기화
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    resetCalibration(view);
    return;
  }

  // 방향키 1px / Shift+방향키 5px 미세이동
  const arrowMap = {
    ArrowUp: { dx: 0, dy: -1 },
    ArrowDown: { dx: 0, dy: 1 },
    ArrowLeft: { dx: -1, dy: 0 },
    ArrowRight: { dx: 1, dy: 0 }
  };
  const dir = arrowMap[e.key];
  if (!dir) return;

  e.preventDefault();
  const step = e.shiftKey ? 5 : 1;
  view.calibration[ptKey] = clampImagePoint(
    { x: pt.x + dir.dx * step, y: pt.y + dir.dy * step },
    view
  );
  recalculateCalibration(view);
  updateViewTabDots();
  syncCalibrationUI();
  updateHud();
  requestRender();
  notifyDataChanged();
}

/* ==========================================================================
   인스펙터 컨트롤 이벤트 바인딩
   ========================================================================== */
function bindPreprocessEvents() {
  const state = getState();

  document.getElementById('btn-preprocess-accordion')?.addEventListener('click', () => {
    state.preprocess.accordionOpen = !state.preprocess.accordionOpen;
    if (!state.preprocess.accordionOpen && (state.interactionMode === 'crop' || state.interactionMode === 'mask')) {
      setInteractionMode('pan');
    } else {
      syncPreprocessUI();
    }
  });

  document.getElementById('btn-preprocess-crop')?.addEventListener('click', () => {
    if (state.interactionMode === 'crop') {
      setInteractionMode('pan');
    } else {
      setInteractionMode('crop');
    }
  });

  document.getElementById('btn-preprocess-mask')?.addEventListener('click', () => {
    if (state.interactionMode === 'mask') {
      setInteractionMode('pan');
    } else {
      setInteractionMode('mask');
    }
  });

  document.getElementById('btn-preprocess-cancel')?.addEventListener('click', () => {
    setInteractionMode('pan');
  });

  document.getElementById('btn-apply-crop-single')?.addEventListener('click', () => {
    applyPhysicalCrop(false);
  });

  document.getElementById('btn-apply-crop-batch')?.addEventListener('click', () => {
    applyPhysicalCrop(true);
  });

  document.getElementById('btn-mask-undo')?.addEventListener('click', () => {
    if (state.preprocess.maskBoxes.length === 0) return;
    state.preprocess.maskBoxes.pop();
    syncPreprocessUI();
    requestRender();
  });

  document.getElementById('btn-apply-mask')?.addEventListener('click', () => {
    applyPermanentMask();
  });

  document.getElementById('input-export-prefix')?.addEventListener('input', (e) => {
    state.preprocess.prefix = e.target.value;
  });

  document.getElementById('btn-export-current-png')?.addEventListener('click', async () => {
    const view = getActiveView();
    if (!view || !view.image) {
      showToast('저장할 이미지가 현재 뷰에 로드되어 있지 않습니다.', 'warn');
      return;
    }
    const prefix = getSanitizedPrefix();
    const ok = await downloadCleanViewPng(view, prefix);
    if (ok) {
      showToast(`${prefix}_${view.id}.png 파일을 저장했습니다.`, 'success');
    }
  });

  document.getElementById('btn-export-all-png')?.addEventListener('click', () => {
    const loadedViews = getLoadedViews();
    if (loadedViews.length === 0) {
      showToast('저장할 이미지가 로드되어 있지 않습니다.', 'warn');
      return;
    }
    const prefix = getSanitizedPrefix();
    showToast(`${loadedViews.length}개 뷰의 익명화 PNG를 순차 저장합니다...`, 'info');

    loadedViews.forEach((v, idx) => {
      window.setTimeout(async () => {
        await downloadCleanViewPng(v, prefix);
        if (idx === loadedViews.length - 1) {
          showToast(`총 ${loadedViews.length}개 익명화 PNG 저장을 완료했습니다.`, 'success');
        }
      }, idx * 250);
    });
  });
}

function bindInspectorEvents() {
  const state = getState();

  bindPreprocessEvents();

  const inputMm = document.getElementById('input-cal-mm');
  inputMm?.addEventListener('input', (e) => {
    const view = getActiveView();
    if (!view) return;
    const val = parseFloat(e.target.value);
    if (!Number.isFinite(val) || val <= 0) return;

    view.calibration.realMm = val;
    recalculateCalibration(view);
    updateViewTabDots();
    syncCalibrationUI();
    updateHud();
    requestRender();
    notifyDataChanged();
  });

  document.getElementById('btn-cal-mode')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view || !view.image) {
      showToast('먼저 현재 뷰에 이미지를 불러오세요.', 'warn');
      return;
    }
    if (state.interactionMode === 'calibrate') {
      setInteractionMode('pan');
    } else {
      setInteractionMode('calibrate');
    }
  });

  document.getElementById('btn-cal-reset')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view) return;
    if (state.interactionMode === 'calibrate') {
      setInteractionMode('pan');
    }
    resetCalibration(view);
  });

  document.getElementById('btn-apply-cal-all')?.addEventListener('click', applyCalibrationToModelViews);

  document.getElementById('btn-midline-mode')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view || !view.image || !view.isOcclusal) return;
    if (state.interactionMode === 'midline') {
      setInteractionMode('pan');
    } else {
      setInteractionMode('midline');
    }
  });

  document.getElementById('btn-midline-reset')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view || !view.isOcclusal) return;
    if (state.interactionMode === 'midline') {
      setInteractionMode('pan');
    }
    resetMidlinePoints(view);
  });

  const sliderRot = document.getElementById('slider-rotation');
  sliderRot?.addEventListener('input', (e) => {
    const view = getActiveView();
    if (!view || !view.image || !view.isOcclusal) return;
    const deg = parseFloat(e.target.value);
    if (!Number.isFinite(deg)) return;

    view.symmetry.rotationRad = (deg * Math.PI) / 180;
    const valRot = document.getElementById('val-rotation');
    if (valRot) {
      valRot.textContent = `${deg >= 0 ? '+' : ''}${deg.toFixed(1)}°`;
    }
    const btnRotReset = document.getElementById('btn-rotation-reset');
    if (btnRotReset) {
      btnRotReset.disabled = Math.abs(deg) < 0.01;
    }
    requestRender();

    if (rotationNotifyTimer) {
      window.clearTimeout(rotationNotifyTimer);
    }
    rotationNotifyTimer = window.setTimeout(() => {
      rotationNotifyTimer = 0;
      notifyDataChanged();
    }, 300);
  });

  sliderRot?.addEventListener('change', () => {
    const view = getActiveView();
    if (!view || !view.image || !view.isOcclusal) return;
    if (rotationNotifyTimer) {
      window.clearTimeout(rotationNotifyTimer);
      rotationNotifyTimer = 0;
    }
    notifyDataChanged();
  });

  document.getElementById('btn-rotation-reset')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view || !view.isOcclusal) return;
    resetRotation(view);
  });

  document.getElementById('btn-toggle-sym-grid')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view) return;
    view.symmetry.showGrid = !view.symmetry.showGrid;
    state.layers.grid = view.symmetry.showGrid;

    if (view.symmetry.showGrid && !(view.calibration.mmPerPx > 0)) {
      showToast('캘리브레이션을 완료하면 1 mm / 5 mm 대칭 격자가 표시됩니다.', 'info');
    }

    syncToolbarUI();
    syncCalibrationUI();
    requestRender();
  });

  document.getElementById('btn-reset-hguide')?.addEventListener('click', () => {
    const view = getActiveView();
    if (!view || !view.image || !view.isOcclusal) return;
    view.symmetry.hGuideY = view.height / 2;
    if (!state.layers.symmetryGuide) {
      state.layers.symmetryGuide = true;
      syncToolbarUI();
    }
    requestRender();
    showToast('수평 비교선을 영상 중앙으로 복원했습니다.', 'info');
  });

  // Step 1 → Step 2 이동 버튼
  document.getElementById('btn-step1-next')?.addEventListener('click', () => {
    setActiveStep(2);
  });
}

export function initCalibration() {
  const state = getState();
  bindInspectorEvents();

  state.hooks.onViewChange.push((viewId) => {
    if (selectedCalPoint && selectedCalPoint.viewId !== viewId) {
      setSelectedCalPoint(null, null);
    }
  });

  state.hooks.onStepChange.push((step) => {
    if (step !== 1 && selectedCalPoint) {
      setSelectedCalPoint(null, null);
    }
  });

  const canvas = getCanvasElement();
  if (canvas) {
    canvas.addEventListener('mousedown', handleCanvasMouseDown);
    canvas.addEventListener('dblclick', handleCanvasDoubleClick);
  }
  window.addEventListener('mousemove', handleWindowMouseMove);
  window.addEventListener('mouseup', handleWindowMouseUp);
  window.addEventListener('keydown', handleWindowKeyDown);

  syncCalibrationUI();
}