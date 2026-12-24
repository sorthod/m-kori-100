import { VIEW_IDS, isNum, getViewIdForTooth } from './utils.js?v=8';
import { getState, getActiveView, syncToolbarUI } from './app.js?v=8';

let canvasEl = null;
let stageEl = null;
let ctx = null;
let cssWidth = 0;
let cssHeight = 0;
let renderRafId = 0;

// 팬 / 스페이스바 / 미리보기 상태
let isPanning = false;
let isSpacePressed = false;
let panStartX = 0;
let panStartY = 0;
let panOriginX = 0;
let panOriginY = 0;
let previewPointer = null; // { x, y } CSS 좌표 (2점 지정 중 미리보기용)
let preprocessPreviewBox = null; // { x, y, w, h } 원본 이미지 픽셀 좌표 (마스킹 드래그 미리보기용)

const MIN_ZOOM = 0.1;
const MAX_ZOOM = 20;
const HUD_HEIGHT = 26;

export function getCanvasElement() {
  return canvasEl;
}

export function isSpacePanActive() {
  return isSpacePressed || isPanning;
}

export function isPreprocessModeActive() {
  const state = getState();
  return state.interactionMode === 'crop' || state.interactionMode === 'mask';
}

export function setPreviewPointer(pos) {
  previewPointer = pos;
}

export function setPreprocessPreviewBox(box) {
  preprocessPreviewBox = box;
}

export function setCanvasCursor(cursorClass) {
  if (!stageEl) return;
  stageEl.classList.remove(
    'cursor-crosshair',
    'cursor-grab',
    'cursor-grabbing',
    'cursor-ns-resize',
    'cursor-ew-resize',
    'cursor-nwse-resize',
    'cursor-nesw-resize',
    'cursor-move'
  );
  if (cursorClass) {
    stageEl.classList.add(cursorClass);
  }
}

export function getCanvasPointerPos(event) {
  if (!canvasEl) return { x: 0, y: 0 };
  const rect = canvasEl.getBoundingClientRect();
  return {
    x: event.clientX - rect.left,
    y: event.clientY - rect.top
  };
}

function getEffectiveRotationRad(view) {
  if (!view) return 0;
  // 전처리(자르기/마스킹) 모드에서는 회전 전 순수 원본(0°) 기준으로 표시·좌표 변환
  if (isPreprocessModeActive()) {
    return 0;
  }
  return view.symmetry.rotationRad || 0;
}

/* ==========================================================================
   양방향 좌표 변환 (원본 이미지 <-> 회전 정렬 <-> 화면 CSS 픽셀)
   ========================================================================== */
export function imageToAligned(ix, iy, view = getActiveView()) {
  if (!view || !view.width || !view.height) {
    return { x: ix, y: iy };
  }
  const cx = view.width / 2;
  const cy = view.height / 2;
  const theta = getEffectiveRotationRad(view);
  if (theta === 0) {
    return { x: ix, y: iy };
  }
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const dx = ix - cx;
  const dy = iy - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos
  };
}

export function alignedToImage(ax, ay, view = getActiveView()) {
  if (!view || !view.width || !view.height) {
    return { x: ax, y: ay };
  }
  const cx = view.width / 2;
  const cy = view.height / 2;
  const theta = getEffectiveRotationRad(view);
  if (theta === 0) {
    return { x: ax, y: ay };
  }
  const cos = Math.cos(-theta);
  const sin = Math.sin(-theta);
  const dx = ax - cx;
  const dy = ay - cy;
  return {
    x: cx + dx * cos - dy * sin,
    y: cy + dx * sin + dy * cos
  };
}

export function alignedToScreen(ax, ay, view = getActiveView()) {
  if (!view) return { x: ax, y: ay };
  return {
    x: view.panX + ax * view.zoom,
    y: view.panY + ay * view.zoom
  };
}

export function screenToAligned(sx, sy, view = getActiveView()) {
  if (!view || !view.zoom) return { x: sx, y: sy };
  return {
    x: (sx - view.panX) / view.zoom,
    y: (sy - view.panY) / view.zoom
  };
}

export function imageToScreen(ix, iy, view = getActiveView()) {
  const aligned = imageToAligned(ix, iy, view);
  return alignedToScreen(aligned.x, aligned.y, view);
}

export function screenToImage(sx, sy, view = getActiveView()) {
  const aligned = screenToAligned(sx, sy, view);
  return alignedToImage(aligned.x, aligned.y, view);
}

export function getMidlineAlignedX(view = getActiveView()) {
  if (!view) return 0;
  if (view.symmetry.p1 && view.symmetry.p2) {
    const a1 = imageToAligned(view.symmetry.p1.x, view.symmetry.p1.y, view);
    const a2 = imageToAligned(view.symmetry.p2.x, view.symmetry.p2.y, view);
    return (a1.x + a2.x) / 2;
  }
  if (view.symmetry.p1) {
    return imageToAligned(view.symmetry.p1.x, view.symmetry.p1.y, view).x;
  }
  return view.width / 2;
}

/* ==========================================================================
   렌더링 소스 동기화 (하위 호환용 export 유지 · cleanCanvas 단일 소스)
   ========================================================================== */
export function rebuildViewOffscreenBuffer(view) {
  if (!view) return;
  view.offscreenCanvas = view.cleanCanvas || view.image || null;
}

/* ==========================================================================
   캔버스 리사이즈, 화면 맞춤 및 중앙 기준 단계별 확대/축소
   ========================================================================== */
export function resizeCanvas() {
  if (!canvasEl || !stageEl) return;
  const rect = stageEl.getBoundingClientRect();
  cssWidth = Math.max(1, Math.floor(rect.width));
  cssHeight = Math.max(1, Math.floor(rect.height));

  const dpr = window.devicePixelRatio || 1;
  canvasEl.width = Math.round(cssWidth * dpr);
  canvasEl.height = Math.round(cssHeight * dpr);
  canvasEl.style.width = `${cssWidth}px`;
  canvasEl.style.height = `${cssHeight}px`;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  requestRender();
}

export function fitImageToCanvas(view = getActiveView()) {
  if (!view || !view.width || !view.height) return;
  if (!cssWidth || !cssHeight) {
    resizeCanvas();
  }

  const usableW = Math.max(100, cssWidth - 36);
  const usableH = Math.max(100, cssHeight - HUD_HEIGHT - 36);

  const theta = Math.abs(getEffectiveRotationRad(view));
  const cos = Math.abs(Math.cos(theta));
  const sin = Math.abs(Math.sin(theta));
  const rotW = view.width * cos + view.height * sin;
  const rotH = view.width * sin + view.height * cos;

  const zoom = Math.min(usableW / rotW, usableH / rotH);
  view.zoom = clampZoom(zoom);

  const centerX = cssWidth / 2;
  const centerY = (cssHeight - HUD_HEIGHT) / 2;
  view.panX = centerX - (view.width / 2) * view.zoom;
  view.panY = centerY - (view.height / 2) * view.zoom;
}

export function zoomByFactor(factor) {
  const view = getActiveView();
  if (!view || !view.image || !isNum(factor) || factor <= 0) return;

  if (!cssWidth || !cssHeight) {
    resizeCanvas();
  }

  const centerX = cssWidth / 2;
  const centerY = (cssHeight - HUD_HEIGHT) / 2;
  const alignedBefore = screenToAligned(centerX, centerY, view);
  const nextZoom = clampZoom(view.zoom * factor);

  view.zoom = nextZoom;
  view.panX = centerX - alignedBefore.x * nextZoom;
  view.panY = centerY - alignedBefore.y * nextZoom;

  syncToolbarUI();
  requestRender();
}

function clampZoom(z) {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
}

/* ==========================================================================
   rAF 기반 렌더링 배칭 스케줄러 및 파이프라인
   ========================================================================== */
export function requestRender() {
  if (renderRafId) return;
  renderRafId = window.requestAnimationFrame(() => {
    renderRafId = 0;
    renderCanvas();
  });
}

export function renderCanvas() {
  if (!ctx) return;

  const state = getState();
  const view = getActiveView();

  ctx.clearRect(0, 0, cssWidth, cssHeight);
  ctx.fillStyle = '#121212';
  ctx.fillRect(0, 0, cssWidth, cssHeight);

  const renderSrc = view ? view.cleanCanvas || view.offscreenCanvas || view.image : null;
  if (!view || !renderSrc) return;

  // 1. 이미지 렌더링 (전처리 모드에서는 회전 0° 기준)
  const cx = view.width / 2;
  const cy = view.height / 2;
  const theta = getEffectiveRotationRad(view);

  ctx.save();
  ctx.translate(view.panX, view.panY);
  ctx.scale(view.zoom, view.zoom);
  ctx.translate(cx, cy);
  ctx.rotate(theta);
  ctx.translate(-cx, -cy);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(renderSrc, 0, 0);
  ctx.restore();

  // 전처리(자르기 / 검은 박스 가리기) 모드에서는 기존 계측/대칭 오버레이 대신 전처리 UI만 표시
  if (isPreprocessModeActive()) {
    renderPreprocessOverlay(view, state);
    return;
  }

  // 2. 밀리미터 격자 (1 mm 연한 선 / 5 mm 굵은 선)
  if (view.symmetry.showGrid && isNum(view.calibration.mmPerPx) && view.calibration.mmPerPx > 0) {
    renderMillimeterGrid(view);
  }

  // 3. 대칭 가이드 오버레이 (1단계 전용, 관리모드 제외: 정중 수직선 + 드래그 가능한 노란 수평 비교선)
  if (view.isOcclusal && state.layers.symmetryGuide && state.activeStep === 1 && !state.isAdminMode) {
    renderSymmetryGuides(view, state);
  }

  // 4. 캘리브레이션 오버레이 (Step 1 전용, 관리모드 제외)
  if (state.activeStep === 1 && !state.isAdminMode) {
    renderCalibrationOverlay(view, state);
  }

  // 5. Phase 2 계측선 렌더링 확장 훅 (개별 계측선 레이어 4종 중 하나라도 활성 시 호출)
  const anyMeasLayerOn = Boolean(
    state.layers.measTeeth ||
      state.layers.measAvail ||
      state.layers.measArch ||
      state.layers.measOcclusion
  );
  if (anyMeasLayerOn && typeof state.hooks.renderMeasurements === 'function') {
    state.hooks.renderMeasurements(ctx, view, {
      imageToScreen,
      screenToImage,
      imageToAligned,
      alignedToImage,
      alignedToScreen,
      screenToAligned
    });
  }

  // 6. Phase 3 관리모드 고스팅 비교 오버레이 (정답: 시안 점선 / 선택 학생: 블루 실선)
  if (state.isAdminMode && state.grading && state.grading.showGhost) {
    renderGradingGhostOverlay(view, state);
  }
}

/* ==========================================================================
   관리모드 고스팅 오버레이 렌더링 (Phase 3 · 투명도 슬라이더 실시간 연동)
   ========================================================================== */
function isPointObj(pt) {
  return Boolean(pt && isNum(pt.x) && isNum(pt.y));
}

function collectDrawableSegmentsForView(dataset, viewId) {
  const segments = [];
  if (!dataset) return segments;

  const viewsMeta = dataset.viewsMeta || dataset.views || {};
  const viewMeta = viewsMeta[viewId];
  if (viewMeta && viewMeta.calibration && isPointObj(viewMeta.calibration.p1) && isPointObj(viewMeta.calibration.p2)) {
    segments.push({
      p1: viewMeta.calibration.p1,
      p2: viewMeta.calibration.p2,
      label: 'CAL'
    });
  }

  const m = dataset.measurements;
  if (!m) return segments;

  // 1. 치아 폭경 (teeth)
  if (m.teeth && typeof m.teeth === 'object') {
    Object.entries(m.teeth).forEach(([key, item]) => {
      if (!item || typeof item !== 'object') return;
      const matchView = item.viewId ? item.viewId === viewId : getViewIdForTooth(key) === viewId;
      if (!matchView) return;
      if (isPointObj(item.p1) && isPointObj(item.p2)) {
        segments.push({ p1: item.p1, p2: item.p2, label: `#${key}` });
      }
    });
  }

  // 2. 가용 공간 (availableSpace)
  const archKey =
    viewId === VIEW_IDS.UPPER_OCCLUSAL
      ? 'upper'
      : viewId === VIEW_IDS.LOWER_OCCLUSAL
        ? 'lower'
        : null;

  if (archKey && m.availableSpace && typeof m.availableSpace[archKey] === 'object') {
    Object.entries(m.availableSpace[archKey]).forEach(([segKey, item]) => {
      if (!item || typeof item !== 'object') return;
      if (isPointObj(item.p1) && isPointObj(item.p2)) {
        segments.push({ p1: item.p1, p2: item.p2, label: segKey });
      } else if (Array.isArray(item.points) && item.points.length >= 2) {
        for (let i = 0; i < item.points.length - 1; i++) {
          if (isPointObj(item.points[i]) && isPointObj(item.points[i + 1])) {
            segments.push({ p1: item.points[i], p2: item.points[i + 1], label: i === 0 ? segKey : '' });
          }
        }
      }
    });
  }

  // 3. 악궁 폭경·깊이 (arch)
  if (archKey && m.arch && typeof m.arch[archKey] === 'object') {
    Object.entries(m.arch[archKey]).forEach(([k, item]) => {
      if (!item || typeof item !== 'object') return;
      if (isPointObj(item.p1) && isPointObj(item.p2)) {
        segments.push({ p1: item.p1, p2: item.p2, label: k });
      }
    });
  }

  // 4. 교합 (occlusion)
  if (m.occlusion && typeof m.occlusion === 'object') {
    const visitOcc = (obj, prefix = '') => {
      if (!obj || typeof obj !== 'object') return;
      if (isPointObj(obj.p1) && isPointObj(obj.p2)) {
        const match = obj.viewId
          ? obj.viewId === viewId
          : (viewId === VIEW_IDS.FRONTAL && /front|ob|overbite|midline/i.test(prefix)) ||
            (viewId === VIEW_IDS.RIGHT_BUCCAL && /right|rt|oj|overjet/i.test(prefix)) ||
            (viewId === VIEW_IDS.LEFT_BUCCAL && /left|lt/i.test(prefix));
        if (match) {
          segments.push({ p1: obj.p1, p2: obj.p2, label: prefix || 'OCC' });
        }
        return;
      }
      Object.entries(obj).forEach(([k, v]) => {
        if (v && typeof v === 'object') {
          visitOcc(v, prefix ? `${prefix}.${k}` : k);
        }
      });
    };
    visitOcc(m.occlusion);
  }

  // 5. 하악 측면 COS
  if (viewId === VIEW_IDS.LOWER_COS && m.cos && typeof m.cos === 'object') {
    const visitCos = (obj, label = 'COS') => {
      if (!obj || typeof obj !== 'object') return;
      if (isPointObj(obj.p1) && isPointObj(obj.p2)) {
        segments.push({ p1: obj.p1, p2: obj.p2, label });
      }
      if (isPointObj(obj.deepest) && isPointObj(obj.projected)) {
        segments.push({ p1: obj.deepest, p2: obj.projected, label: `${label}d` });
      }
      if (isPointObj(obj.baselineP1) && isPointObj(obj.baselineP2)) {
        segments.push({ p1: obj.baselineP1, p2: obj.baselineP2, label: `${label}base` });
      }
    };
    visitCos(m.cos, 'COS');
    if (m.cos.right) visitCos(m.cos.right, 'COS-R');
    if (m.cos.left) visitCos(m.cos.left, 'COS-L');
  }

  return segments;
}

function drawGhostSegments(segments, view, style) {
  if (!segments || segments.length === 0) return;

  ctx.save();

  segments.forEach((seg) => {
    const sp1 = imageToScreen(seg.p1.x, seg.p1.y, view);
    const sp2 = imageToScreen(seg.p2.x, seg.p2.y, view);

    // 밝은 치아 위 시인성 확보를 위한 어두운 외곽선 (Casing)
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.lineWidth = style.lineWidth + 2;
    ctx.setLineDash(style.dash || []);
    ctx.beginPath();
    ctx.moveTo(sp1.x, sp1.y);
    ctx.lineTo(sp2.x, sp2.y);
    ctx.stroke();

    // 본 고스트 선
    ctx.strokeStyle = style.stroke;
    ctx.lineWidth = style.lineWidth;
    ctx.setLineDash(style.dash || []);
    ctx.beginPath();
    ctx.moveTo(sp1.x, sp1.y);
    ctx.lineTo(sp2.x, sp2.y);
    ctx.stroke();

    // 끝점 마커
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = style.pointFill;
    ctx.beginPath();
    ctx.arc(sp1.x, sp1.y, 3.2, 0, Math.PI * 2);
    ctx.arc(sp2.x, sp2.y, 3.2, 0, Math.PI * 2);
    ctx.fill();

    if (seg.label) {
      const mx = (sp1.x + sp2.x) / 2;
      const my = (sp1.y + sp2.y) / 2 + style.labelOffsetY;
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tw = ctx.measureText(seg.label).width;
      const boxW = tw + 10;
      const boxH = 18;
      const bx = mx - boxW / 2;
      const by = my - boxH / 2;

      ctx.fillStyle = 'rgba(15, 18, 22, 0.90)';
      ctx.strokeStyle = style.stroke;
      ctx.lineWidth = 1;
      ctx.fillRect(bx, by, boxW, boxH);
      ctx.strokeRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1);

      ctx.fillStyle = style.textFill;
      ctx.fillText(seg.label, mx, my + 0.5);
    }
    ctx.restore();
  });

  ctx.restore();
}

function renderGradingGhostOverlay(view, state) {
  const grading = state.grading;
  if (!grading) return;

  const keyData = grading.answerKey;
  const studentEntry =
    grading.selectedStudentIndex >= 0 && grading.students[grading.selectedStudentIndex]
      ? grading.students[grading.selectedStudentIndex]
      : null;

  if (!keyData && !studentEntry) return;

  const rawOpacity = isNum(grading.ghostOpacity) ? grading.ghostOpacity : 0.75;
  const ghostOpacity = Math.max(0, Math.min(1, rawOpacity));
  const stageH = cssHeight - HUD_HEIGHT;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, cssWidth, stageH);
  ctx.clip();

  if (ghostOpacity > 0) {
    ctx.save();
    ctx.globalAlpha = ghostOpacity;

    // 정답 계측선: 시안 점선 (x-kori-100 통일 규격)
    if (keyData) {
      const keySegs = collectDrawableSegmentsForView(keyData, view.id);
      drawGhostSegments(keySegs, view, {
        stroke: '#22D3EE',
        lineWidth: 2.2,
        dash: [6, 4],
        pointFill: '#10B981',
        textFill: '#67E8F9',
        labelOffsetY: -10
      });
    }

    // 선택 학생 계측선: 밝은 블루 실선 (x-kori-100 통일 규격)
    if (studentEntry && studentEntry.raw) {
      const stuSegs = collectDrawableSegmentsForView(studentEntry.raw, view.id);
      drawGhostSegments(stuSegs, view, {
        stroke: '#60A5FA',
        lineWidth: 1.8,
        dash: [],
        pointFill: '#60A5FA',
        textFill: '#93C5FD',
        labelOffsetY: 11
      });
    }

    ctx.restore();
  }

  // 캔버스 상단 고스팅 범례 배지
  const studentLabel = studentEntry
    ? `${studentEntry.studentNumber || '-'} ${studentEntry.studentName || ''}`.trim()
    : '학생 미선택';
  const legendText = `고스트 비교 (${Math.round(ghostOpacity * 100)}%) | 정답(시안 점선) vs 학생: ${studentLabel} (블루 실선)`;
  ctx.font = '600 11px -apple-system, BlinkMacSystemFont, sans-serif';
  const tw = ctx.measureText(legendText).width;
  const bx = Math.max(56, (cssWidth - (tw + 20)) / 2);
  const by = 12;

  ctx.fillStyle = 'rgba(15, 18, 22, 0.90)';
  ctx.strokeStyle = 'rgba(34, 211, 238, 0.7)';
  ctx.lineWidth = 1;
  ctx.fillRect(bx, by, tw + 20, 24);
  ctx.strokeRect(bx + 0.5, by + 0.5, tw + 19, 23);

  ctx.fillStyle = '#E4E4E4';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(legendText, bx + (tw + 20) / 2, by + 12.5);

  ctx.restore();
}

/* ==========================================================================
   전처리(크롭 · 마스킹) 오버레이 렌더링
   ========================================================================== */
function renderPreprocessOverlay(view, state) {
  const stageH = cssHeight - HUD_HEIGHT;
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, cssWidth, stageH);
  ctx.clip();

  if (state.interactionMode === 'crop') {
    const rect = state.preprocess.cropRect;
    if (rect && rect.w > 0 && rect.h > 0) {
      const tl = imageToScreen(rect.x, rect.y, view);
      const br = imageToScreen(rect.x + rect.w, rect.y + rect.h, view);
      const sx = tl.x;
      const sy = tl.y;
      const sw = br.x - tl.x;
      const sh = br.y - tl.y;

      // 선택 영역 바깥 반투명 어두운 마스크
      ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
      ctx.beginPath();
      ctx.rect(0, 0, cssWidth, stageH);
      ctx.rect(sx, sy, sw, sh);
      ctx.fill('evenodd');

      // 내부 3등분 보조 점선
      ctx.strokeStyle = 'rgba(228, 228, 228, 0.28)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(sx + sw / 3, sy);
      ctx.lineTo(sx + sw / 3, sy + sh);
      ctx.moveTo(sx + (sw * 2) / 3, sy);
      ctx.lineTo(sx + (sw * 2) / 3, sy + sh);
      ctx.moveTo(sx, sy + sh / 3);
      ctx.lineTo(sx + sw, sy + sh / 3);
      ctx.moveTo(sx, sy + (sh * 2) / 3);
      ctx.lineTo(sx + sw, sy + (sh * 2) / 3);
      ctx.stroke();
      ctx.setLineDash([]);

      // 선택 영역 테두리
      ctx.strokeStyle = '#3B82F6';
      ctx.lineWidth = 1.75;
      ctx.strokeRect(Math.round(sx) + 0.5, Math.round(sy) + 0.5, Math.round(sw), Math.round(sh));

      // 8개 핸들 (4 모서리 + 4 변 중앙)
      const handles = [
        { x: sx, y: sy },
        { x: sx + sw / 2, y: sy },
        { x: sx + sw, y: sy },
        { x: sx + sw, y: sy + sh / 2 },
        { x: sx + sw, y: sy + sh },
        { x: sx + sw / 2, y: sy + sh },
        { x: sx, y: sy + sh },
        { x: sx, y: sy + sh / 2 }
      ];

      const hSize = 8;
      handles.forEach((h) => {
        ctx.fillStyle = '#121212';
        ctx.strokeStyle = '#3B82F6';
        ctx.lineWidth = 1.75;
        ctx.fillRect(h.x - hSize / 2, h.y - hSize / 2, hSize, hSize);
        ctx.strokeRect(h.x - hSize / 2, h.y - hSize / 2, hSize, hSize);
      });

      // 치수 라벨 (1:1 원본 픽셀)
      const label = `${Math.round(rect.w)} × ${Math.round(rect.h)} px`;
      ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
      const textW = ctx.measureText(label).width;
      const boxW = textW + 12;
      const boxH = 20;
      const labelX = Math.max(8, Math.min(cssWidth - boxW - 8, sx));
      const labelY = sy >= 28 ? sy - boxH - 6 : sy + 6;

      ctx.fillStyle = 'rgba(18, 18, 18, 0.9)';
      ctx.strokeStyle = '#3B82F6';
      ctx.lineWidth = 1;
      ctx.fillRect(labelX, labelY, boxW, boxH);
      ctx.strokeRect(labelX + 0.5, labelY + 0.5, boxW - 1, boxH - 1);

      ctx.fillStyle = '#E4E4E4';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, labelX + boxW / 2, labelY + boxH / 2 + 0.5);
    }
  } else if (state.interactionMode === 'mask') {
    const boxes = state.preprocess.maskBoxes || [];
    boxes.forEach((box, idx) => {
      drawMaskBox(box, view, idx + 1, false);
    });
    if (preprocessPreviewBox && preprocessPreviewBox.w > 0 && preprocessPreviewBox.h > 0) {
      drawMaskBox(preprocessPreviewBox, view, boxes.length + 1, true);
    }
  }

  ctx.restore();
}

function drawMaskBox(box, view, indexNum, isPreview) {
  const tl = imageToScreen(box.x, box.y, view);
  const br = imageToScreen(box.x + box.w, box.y + box.h, view);
  const sx = tl.x;
  const sy = tl.y;
  const sw = br.x - tl.x;
  const sh = br.y - tl.y;

  // 불투명 검정 사각형
  ctx.fillStyle = '#000000';
  ctx.fillRect(sx, sy, sw, sh);

  // 어두운 배경에서도 위치 파악 및 더블클릭 삭제를 돕는 미세 점선 테두리
  ctx.strokeStyle = isPreview ? '#3B82F6' : 'rgba(250, 204, 21, 0.85)';
  ctx.lineWidth = 1.25;
  ctx.setLineDash([4, 3]);
  ctx.strokeRect(Math.round(sx) + 0.5, Math.round(sy) + 0.5, Math.round(sw), Math.round(sh));
  ctx.setLineDash([]);

  if (!isPreview && sw >= 22 && sh >= 16) {
    ctx.fillStyle = 'rgba(250, 204, 21, 0.9)';
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`#${indexNum}`, sx + 4, sy + 3);
  }
}

function renderMillimeterGrid(view) {
  const mmPerPx = view.calibration.mmPerPx;
  const pxPerMm = 1 / mmPerPx;
  const screenPxPerMm = pxPerMm * view.zoom;
  const majorStepMm = view.symmetry.gridStepMm || 5;

  const midX = getMidlineAlignedX(view);
  const originY = view.height / 2;

  const topLeft = screenToAligned(0, 0, view);
  const bottomRight = screenToAligned(cssWidth, cssHeight - HUD_HEIGHT, view);

  const minMmX = Math.floor((topLeft.x - midX) / pxPerMm);
  const maxMmX = Math.ceil((bottomRight.x - midX) / pxPerMm);
  const minMmY = Math.floor((topLeft.y - originY) / pxPerMm);
  const maxMmY = Math.ceil((bottomRight.y - originY) / pxPerMm);

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, cssWidth, cssHeight - HUD_HEIGHT);
  ctx.clip();

  // 1 mm 연한 격자 (축소 시 과밀 방지: 화면상 4px 이상일 때만 표시)
  if (screenPxPerMm >= 4) {
    ctx.strokeStyle = 'rgba(228, 228, 228, 0.16)';
    ctx.lineWidth = 1;
    ctx.beginPath();

    for (let mx = minMmX; mx <= maxMmX; mx++) {
      if (mx % majorStepMm === 0) continue;
      const sx = alignedToScreen(midX + mx * pxPerMm, originY, view).x;
      const x = Math.round(sx) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, cssHeight - HUD_HEIGHT);
    }

    for (let my = minMmY; my <= maxMmY; my++) {
      if (my % majorStepMm === 0) continue;
      const sy = alignedToScreen(midX, originY + my * pxPerMm, view).y;
      const y = Math.round(sy) + 0.5;
      ctx.moveTo(0, y);
      ctx.lineTo(cssWidth, y);
    }
    ctx.stroke();
  }

  // 5 mm 굵은 격자
  const firstMajorX = Math.floor(minMmX / majorStepMm) * majorStepMm;
  const firstMajorY = Math.floor(minMmY / majorStepMm) * majorStepMm;

  ctx.strokeStyle = 'rgba(59, 130, 246, 0.38)';
  ctx.lineWidth = 1.25;
  ctx.beginPath();

  for (let mx = firstMajorX; mx <= maxMmX; mx += majorStepMm) {
    const sx = alignedToScreen(midX + mx * pxPerMm, originY, view).x;
    const x = Math.round(sx) + 0.5;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, cssHeight - HUD_HEIGHT);
  }

  for (let my = firstMajorY; my <= maxMmY; my += majorStepMm) {
    const sy = alignedToScreen(midX, originY + my * pxPerMm, view).y;
    const y = Math.round(sy) + 0.5;
    ctx.moveTo(0, y);
    ctx.lineTo(cssWidth, y);
  }
  ctx.stroke();

  ctx.restore();
}

function renderSymmetryGuides(view, state) {
  const sym = view.symmetry;
  const midAlignedX = getMidlineAlignedX(view);
  const midScreenX = alignedToScreen(midAlignedX, 0, view).x;
  const stageH = cssHeight - HUD_HEIGHT;

  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, cssWidth, stageH);
  ctx.clip();

  // 1. 정중 수직 기준선 (파란색 + 어두운 외곽선)
  const hasMidlinePoints = Boolean(sym.p1 && sym.p2);
  const midLineWidth = hasMidlinePoints ? 1.75 : 1.25;
  const midDash = hasMidlinePoints ? [] : [6, 5];
  const midXPos = Math.round(midScreenX) + 0.5;

  ctx.strokeStyle = 'rgba(0, 0, 0, 0.55)';
  ctx.lineWidth = midLineWidth + 2;
  ctx.setLineDash(midDash);
  ctx.beginPath();
  ctx.moveTo(midXPos, 0);
  ctx.lineTo(midXPos, stageH);
  ctx.stroke();

  ctx.strokeStyle = hasMidlinePoints ? '#3B82F6' : 'rgba(59, 130, 246, 0.55)';
  ctx.lineWidth = midLineWidth;
  ctx.setLineDash(midDash);
  ctx.beginPath();
  ctx.moveTo(midXPos, 0);
  ctx.lineTo(midXPos, stageH);
  ctx.stroke();
  ctx.setLineDash([]);

  // 정중선 지정 점 표시
  if (sym.p1) {
    const sp1 = imageToScreen(sym.p1.x, sym.p1.y, view);
    drawControlPoint(sp1.x, sp1.y, '#3B82F6', 4.5);

    if (sym.p2) {
      const sp2 = imageToScreen(sym.p2.x, sym.p2.y, view);
      drawControlPoint(sp2.x, sp2.y, '#3B82F6', 4.5);
    } else if (state.interactionMode === 'midline' && previewPointer) {
      ctx.strokeStyle = '#60A5FA';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(sp1.x, sp1.y);
      ctx.lineTo(previewPointer.x, previewPointer.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  // 2. 드래그 가능한 수평 비교 가이드선 (노란색 + 어두운 외곽선)
  const hGuideAlignedY = sym.hGuideY !== null ? sym.hGuideY : view.height / 2;
  const hGuideScreenY = alignedToScreen(midAlignedX, hGuideAlignedY, view).y;
  const hYPos = Math.round(hGuideScreenY) + 0.5;

  ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
  ctx.lineWidth = 3.6;
  ctx.setLineDash([8, 4]);
  ctx.beginPath();
  ctx.moveTo(0, hYPos);
  ctx.lineTo(cssWidth, hYPos);
  ctx.stroke();

  ctx.strokeStyle = '#FDE047';
  ctx.lineWidth = 1.6;
  ctx.setLineDash([8, 4]);
  ctx.beginPath();
  ctx.moveTo(0, hYPos);
  ctx.lineTo(cssWidth, hYPos);
  ctx.stroke();
  ctx.setLineDash([]);

  // 좌측 핸들 탭 (드래그 가능 표시)
  if (hGuideScreenY >= 10 && hGuideScreenY <= stageH - 10) {
    const tagW = 44;
    const tagH = 18;
    const tagX = 10;
    const tagY = Math.round(hGuideScreenY - tagH / 2);

    ctx.fillStyle = 'rgba(15, 18, 22, 0.92)';
    ctx.strokeStyle = '#FDE047';
    ctx.lineWidth = 1;
    ctx.fillRect(tagX, tagY, tagW, tagH);
    ctx.strokeRect(tagX + 0.5, tagY + 0.5, tagW - 1, tagH - 1);

    ctx.fillStyle = '#FDE047';
    ctx.font = '600 10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('↕ H', tagX + tagW / 2, hGuideScreenY + 0.5);
  }

  ctx.restore();
}

function renderCalibrationOverlay(view, state) {
  const cal = view.calibration;
  if (!cal.p1 && !cal.p2) return;

  const sp1 = cal.p1 ? imageToScreen(cal.p1.x, cal.p1.y, view) : null;
  const sp2 = cal.p2 ? imageToScreen(cal.p2.x, cal.p2.y, view) : null;
  const selectedKey = cal.selectedPoint || null;

  ctx.save();

  if (sp1 && sp2) {
    // 외곽 대비 선(어두운 배경/밝은 치아 모두 가시성 확보)
    ctx.strokeStyle = 'rgba(18, 18, 18, 0.8)';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(sp1.x, sp1.y);
    ctx.lineTo(sp2.x, sp2.y);
    ctx.stroke();

    ctx.strokeStyle = '#38BDF8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(sp1.x, sp1.y);
    ctx.lineTo(sp2.x, sp2.y);
    ctx.stroke();

    drawControlPoint(sp1.x, sp1.y, '#38BDF8', 5.5, selectedKey === 'cal-p1');
    drawControlPoint(sp2.x, sp2.y, '#38BDF8', 5.5, selectedKey === 'cal-p2');

    // 중점 라벨
    const midX = (sp1.x + sp2.x) / 2;
    const midY = (sp1.y + sp2.y) / 2 - 14;
    const label = `${cal.realMm} mm`;

    ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
    const textW = ctx.measureText(label).width;
    const boxW = textW + 12;
    const boxH = 20;

    ctx.fillStyle = 'rgba(15, 18, 22, 0.90)';
    ctx.strokeStyle = '#38BDF8';
    ctx.lineWidth = 1;
    ctx.fillRect(midX - boxW / 2, midY - boxH / 2, boxW, boxH);
    ctx.strokeRect(midX - boxW / 2 + 0.5, midY - boxH / 2 + 0.5, boxW - 1, boxH - 1);

    ctx.fillStyle = '#F8FAFC';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, midX, midY + 0.5);
  } else if (sp1) {
    if (state.interactionMode === 'calibrate' && previewPointer) {
      ctx.strokeStyle = '#38BDF8';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(sp1.x, sp1.y);
      ctx.lineTo(previewPointer.x, previewPointer.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    drawControlPoint(sp1.x, sp1.y, '#38BDF8', 5.5, selectedKey === 'cal-p1');
  }

  ctx.restore();
}

function drawControlPoint(x, y, color, radius = 5, isSelected = false) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fillStyle = '#121212';
  ctx.fill();
  ctx.lineWidth = 2;
  ctx.strokeStyle = isSelected ? '#FFFFFF' : color;
  ctx.stroke();

  if (isSelected) {
    ctx.beginPath();
    ctx.arc(x, y, radius + 3.5, 0, Math.PI * 2);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = 'rgba(250, 204, 21, 0.92)';
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.arc(x, y, 1.5, 0, Math.PI * 2);
  ctx.fillStyle = '#FFFFFF';
  ctx.fill();
  ctx.restore();
}

/* ==========================================================================
   줌 / 팬 이벤트 바인딩
   ========================================================================== */
function handleWheelZoom(e) {
  const view = getActiveView();
  if (!view || !view.image) return;
  e.preventDefault();

  const pos = getCanvasPointerPos(e);
  const alignedBefore = screenToAligned(pos.x, pos.y, view);

  // macOS 트랙패드·마우스 휠 모두 부드럽게 처리
  const delta = Math.max(-120, Math.min(120, e.deltaY));
  const zoomFactor = Math.exp(-delta * 0.0022);
  const nextZoom = clampZoom(view.zoom * zoomFactor);

  view.zoom = nextZoom;
  view.panX = pos.x - alignedBefore.x * nextZoom;
  view.panY = pos.y - alignedBefore.y * nextZoom;

  syncToolbarUI();
  requestRender();
}

function handlePointerDownPan(e) {
  const view = getActiveView();
  if (!view || !view.image) return;

  const isRightButton = e.button === 2;
  const isMiddleButton = e.button === 1;
  const isSpaceLeft = e.button === 0 && isSpacePressed;

  if (!isRightButton && !isMiddleButton && !isSpaceLeft) return;

  e.preventDefault();
  isPanning = true;
  panStartX = e.clientX;
  panStartY = e.clientY;
  panOriginX = view.panX;
  panOriginY = view.panY;
  setCanvasCursor('cursor-grabbing');
}

function handlePointerMovePan(e) {
  if (!isPanning) return;
  const view = getActiveView();
  if (!view) return;

  view.panX = panOriginX + (e.clientX - panStartX);
  view.panY = panOriginY + (e.clientY - panStartY);
  requestRender();
}

function handlePointerUpPan() {
  if (!isPanning) return;
  isPanning = false;
  if (isSpacePressed) {
    setCanvasCursor('cursor-grab');
  } else {
    const state = getState();
    setCanvasCursor(state.interactionMode === 'pan' ? '' : 'cursor-crosshair');
  }
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

export function initCanvas() {
  canvasEl = document.getElementById('main-canvas');
  stageEl = document.getElementById('canvas-stage');
  if (!canvasEl || !stageEl) return;

  ctx = canvasEl.getContext('2d');

  // 우클릭 컨텍스트 메뉴 차단
  canvasEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  // 마우스 휠 커서 중심 확대/축소
  canvasEl.addEventListener('wheel', handleWheelZoom, { passive: false });

  // 우클릭 / 스페이스+좌클릭 / 휠클릭 팬 이동
  canvasEl.addEventListener('mousedown', handlePointerDownPan);
  window.addEventListener('mousemove', handlePointerMovePan);
  window.addEventListener('mouseup', handlePointerUpPan);

  // 스페이스바 팬 토글
  window.addEventListener('keydown', (e) => {
    if (e.code !== 'Space' || isEditableElement(document.activeElement)) return;
    e.preventDefault();
    if (!isSpacePressed) {
      isSpacePressed = true;
      if (!isPanning) {
        setCanvasCursor('cursor-grab');
      }
    }
  });

  window.addEventListener('keyup', (e) => {
    if (e.code !== 'Space') return;
    isSpacePressed = false;
    if (!isPanning) {
      const state = getState();
      setCanvasCursor(state.interactionMode === 'pan' ? '' : 'cursor-crosshair');
    }
  });

  window.addEventListener('blur', () => {
    isSpacePressed = false;
    isPanning = false;
  });

  // 리사이즈 감지
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      resizeCanvas();
    });
    observer.observe(stageEl);
  } else {
    window.addEventListener('resize', resizeCanvas);
  }
}