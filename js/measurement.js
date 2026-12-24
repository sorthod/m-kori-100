import {
  VIEW_IDS,
  isNum,
  toNum,
  fmt,
  escapeHtml,
  dist2D,
  pointToSegmentDist,
  projectPointToLine,
  getViewIdForTooth
} from './utils.js?v=8';

import {
  getState,
  getActiveView,
  setActiveView,
  syncToolbarUI,
  showToast,
  notifyDataChanged
} from './app.js?v=8';

import {
  getCanvasElement,
  getCanvasPointerPos,
  isSpacePanActive,
  setCanvasCursor,
  imageToScreen,
  screenToImage,
  requestRender
} from './canvas.js?v=8';

const FALLBACK_UPPER_TEETH_FDI = ['16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26'];
const FALLBACK_LOWER_TEETH_FDI = ['46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36'];
const EXCLUDED_TEETH_FDI = new Set(['17', '27', '37', '47']);
const MIXED_DEFAULT_UNERUPTED_FDI = ['15', '14', '13', '23', '24', '25', '45', '44', '43', '33', '34', '35'];

const FALLBACK_VIEW_ORDER = [
  VIEW_IDS.UPPER_OCCLUSAL,
  VIEW_IDS.LOWER_OCCLUSAL,
  VIEW_IDS.FRONTAL,
  VIEW_IDS.RIGHT_BUCCAL,
  VIEW_IDS.LEFT_BUCCAL,
  VIEW_IDS.LOWER_COS,
  VIEW_IDS.PANORAMA
];

const ARCH_SUM_GROUPS = {
  upper: {
    g66: ['16', '15', '14', '13', '12', '11', '21', '22', '23', '24', '25', '26'],
    g55: ['15', '14', '13', '12', '11', '21', '22', '23', '24', '25'],
    g33: ['13', '12', '11', '21', '22', '23']
  },
  lower: {
    g66: ['46', '45', '44', '43', '42', '41', '31', '32', '33', '34', '35', '36'],
    g55: ['45', '44', '43', '42', '41', '31', '32', '33', '34', '35'],
    g33: ['43', '42', '41', '31', '32', '33']
  }
};

const AVAIL_SEGS = ['R53', 'R21', 'L12', 'L35'];
const ARCH_FORMS = ['V', 'Round', 'U'];
const OCCLUSION_KEYS = [
  'Class I',
  'Class II (1/2)',
  'Class II (Full)',
  'Class III (1/2)',
  'Class III (Full)',
  '판독 불가'
];
const MIDLINE_DIRS = ['일치', '하악 우측(R)', '하악 좌측(L)'];

const HIT_RADIUS_PX = 9;
const SEG_HIT_DIST_PX = 7;
const DBLCLICK_COOLDOWN_MS = 300;

let activeTool = null;
let previewScreenPos = null;
let autoAdvanceTooth = true;
let isInternalViewSwitch = false;
let pendingScrollToActiveAccordion = false;
let lastRenderedViewId = null;
let lastDentitionType = null;

// 교합면 뷰별 내부 소섹션 펼침 상태 기억
const openSubSections = {
  [VIEW_IDS.UPPER_OCCLUSAL]: { teeth: true, avail: false, arch: false },
  [VIEW_IDS.LOWER_OCCLUSAL]: { teeth: true, avail: false, arch: false }
};

// 드래그 수정 / 방향키 미세이동 / 더블클릭 쿨다운 상태
let draggingHandle = null;
let selectedHandle = null;
let lastCompletedAt = 0;

/* ==========================================================================
   공통 헬퍼 및 데이터 버킷 초기화
   ========================================================================== */
function normalizeMidlineDirection(dir) {
  if (dir === '우측(R)') return '하악 우측(R)';
  if (dir === '좌측(L)') return '하악 좌측(L)';
  return dir || '';
}

function getMidlineSeverity(ml) {
  const dir = normalizeMidlineDirection(ml?.direction);
  const manual = toNum(ml?.manualMm);
  const measured = toNum(ml?.mm);
  const val = manual !== null ? Math.abs(manual) : measured !== null ? Math.abs(measured) : null;

  if (dir === '일치') {
    return {
      level: 'ok',
      badgeClass: 'midline-val-ok',
      canvasColor: '#10B981',
      text: val !== null ? `${val.toFixed(2)} mm` : '0.00 mm (일치)'
    };
  }

  if (val === null) {
    return {
      level: 'none',
      badgeClass: '',
      canvasColor: '#38BDF8',
      text: '-'
    };
  }

  if (val === 0) {
    return {
      level: 'ok',
      badgeClass: 'midline-val-ok',
      canvasColor: '#10B981',
      text: '0.00 mm'
    };
  }

  if (val < 2.0) {
    return {
      level: 'warn',
      badgeClass: 'midline-val-warn',
      canvasColor: '#F59E0B',
      text: `${val.toFixed(2)} mm`
    };
  }

  return {
    level: 'danger',
    badgeClass: 'midline-val-danger',
    canvasColor: '#EF4444',
    text: `${val.toFixed(2)} mm`
  };
}

function getViewOrder() {
  const state = getState();
  if (Array.isArray(state.viewOrder) && state.viewOrder.length > 0) {
    return state.viewOrder;
  }
  return FALLBACK_VIEW_ORDER;
}

function getTeethOrder(arch) {
  const state = getState();
  const list = state.config?.teethOrder?.[arch];
  if (Array.isArray(list) && list.length > 0) {
    const filtered = list
      .map((fdi) => String(fdi))
      .filter((fdi) => !EXCLUDED_TEETH_FDI.has(fdi));
    if (filtered.length > 0) {
      return filtered;
    }
  }
  return arch === 'upper' ? FALLBACK_UPPER_TEETH_FDI : FALLBACK_LOWER_TEETH_FDI;
}

function getViewMmPerPx(viewId) {
  const state = getState();
  const v = state.views?.[viewId];
  const scale = v?.calibration?.mmPerPx;
  return isNum(scale) && scale > 0 ? scale : null;
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function ensureMeasurementBuckets() {
  const state = getState();
  if (!state.measurements) state.measurements = {};
  const m = state.measurements;
  if (!m.teeth) m.teeth = {};
  if (!m.availableSpace) m.availableSpace = {};
  if (!m.availableSpace.upper) m.availableSpace.upper = {};
  if (!m.availableSpace.lower) m.availableSpace.lower = {};
  if (!m.arch) m.arch = {};
  if (!m.arch.upper) m.arch.upper = {};
  if (!m.arch.lower) m.arch.lower = {};
  if (!m.occlusion) m.occlusion = {};
  if (!m.cos) m.cos = {};
  return m;
}

function syncMixedDentitionDefaults(prevDentition, nextDentition) {
  const m = ensureMeasurementBuckets();
  let changed = false;

  if (nextDentition === 'mixed') {
    MIXED_DEFAULT_UNERUPTED_FDI.forEach((fdi) => {
      if (!m.teeth[fdi]) {
        m.teeth[fdi] = {
          viewId: getViewIdForTooth(fdi),
          p1: null,
          p2: null,
          widthMm: null,
          status: 'unerupted',
          autoMixedDefault: true
        };
        changed = true;
      }
    });
  } else if (prevDentition === 'mixed' && nextDentition === 'permanent') {
    MIXED_DEFAULT_UNERUPTED_FDI.forEach((fdi) => {
      if (m.teeth[fdi]?.autoMixedDefault === true) {
        delete m.teeth[fdi];
        changed = true;
      }
    });
  }

  return changed;
}

function isPointObj(pt) {
  return Boolean(pt && isNum(pt.x) && isNum(pt.y));
}

function isToothItemDone(item) {
  if (!item) return false;
  return Boolean(
    item.status === 'missing' ||
      item.status === 'unerupted' ||
      item.status === 'measured' ||
      (isPointObj(item.p1) && isPointObj(item.p2)) ||
      isNum(item.widthMm)
  );
}

function isAvailSegDone(item) {
  return Boolean(item && ((isPointObj(item.p1) && isPointObj(item.p2)) || isNum(item.lengthMm)));
}

function isArchFieldDone(archObj, field) {
  if (!archObj || !archObj[field]) return false;
  const val = archObj[field];
  if (field === 'depth') {
    return Boolean((isPointObj(val.p1) && isPointObj(val.p2) && isPointObj(val.p3)) || isNum(val.mm));
  }
  return Boolean((isPointObj(val.p1) && isPointObj(val.p2)) || isNum(val.mm));
}

function getProgressBadgeClass(done, total) {
  if (total > 0 && done >= total) return 'status-ok';
  if (done > 0) return 'status-progress';
  return 'status-pending';
}

function getLayerKeyForTool(tool) {
  if (!tool) return null;
  if (tool.kind === 'tooth') return 'measTeeth';
  if (tool.kind === 'avail') return 'measAvail';
  if (tool.kind === 'arch' || tool.kind === 'arch_depth') return 'measArch';
  if (tool.kind === 'occ' || tool.kind === 'cos') return 'measOcclusion';
  return null;
}

function armTool(tool) {
  const state = getState();
  if (tool && tool.viewId && state.activeViewId !== tool.viewId) {
    isInternalViewSwitch = true;
    try {
      setActiveView(tool.viewId);
    } finally {
      isInternalViewSwitch = false;
    }
    pendingScrollToActiveAccordion = true;
  }

  const view = getActiveView();
  if (tool && (!view || !view.image)) {
    showToast(`[${view ? view.label : '대상 뷰'}] 이미지를 먼저 불러오세요.`, 'warn');
    return;
  }

  // 대상 계측 레이어가 꺼져 있으면 자동 활성화
  const layerKey = getLayerKeyForTool(tool);
  if (layerKey && !state.layers[layerKey]) {
    state.layers[layerKey] = true;
    syncToolbarUI();
  }

  activeTool = tool;
  previewScreenPos = null;
  setCanvasCursor(tool ? 'cursor-crosshair' : '');
  refreshMeasurementUI();
  requestRender();
}

function disarmTool() {
  activeTool = null;
  previewScreenPos = null;
  setCanvasCursor('');
  refreshMeasurementUI();
  requestRender();
}

function tryAutoTransitionToArch(arch, viewId) {
  const m = ensureMeasurementBuckets();
  const availBucket = m.availableSpace[arch] || {};
  const allAvailDone = AVAIL_SEGS.every((seg) => isAvailSegDone(availBucket[seg]));
  if (!allAvailDone) return false;

  if (!openSubSections[viewId]) {
    openSubSections[viewId] = { teeth: false, avail: false, arch: true };
  } else {
    openSubSections[viewId].avail = false;
    openSubSections[viewId].arch = true;
  }

  const archObj = m.arch[arch] || {};
  if (!isArchFieldDone(archObj, 'width33')) {
    armTool({ kind: 'arch', arch, field: 'width33', viewId, p1: null });
    showToast('가용 공간 완료! 악궁(3-3 폭경) 계측으로 자동 이동합니다.', 'success');
    return true;
  }
  if (!isArchFieldDone(archObj, 'width66')) {
    armTool({ kind: 'arch', arch, field: 'width66', viewId, p1: null });
    showToast('가용 공간 완료! 악궁(6-6 폭경) 계측으로 자동 이동합니다.', 'success');
    return true;
  }
  if (!isArchFieldDone(archObj, 'depth')) {
    armTool({ kind: 'arch_depth', arch, field: 'depth', viewId, p1: null, p2: null });
    showToast('가용 공간 완료! 악궁 깊이 계측으로 자동 이동합니다.', 'success');
    return true;
  }

  disarmTool();
  showToast('악궁 계측 완료! 악궁 형태 확인 후 하단 [다음 뷰로 이동] 버튼을 클릭하세요.', 'success');
  return true;
}

function tryAutoTransitionToAvailableSpace(arch, viewId) {
  if (!autoAdvanceTooth) return false;
  const m = ensureMeasurementBuckets();
  const list = getTeethOrder(arch);
  const allDone = list.every((fdi) => isToothItemDone(m.teeth[fdi]));
  if (!allDone) return false;

  if (!openSubSections[viewId]) {
    openSubSections[viewId] = { teeth: false, avail: true, arch: false };
  } else {
    openSubSections[viewId].teeth = false;
    openSubSections[viewId].avail = true;
  }

  const availBucket = m.availableSpace[arch] || {};
  const firstUnmeasuredSeg = AVAIL_SEGS.find((seg) => !isAvailSegDone(availBucket[seg]));
  if (firstUnmeasuredSeg) {
    armTool({ kind: 'avail', arch, seg: firstUnmeasuredSeg, viewId, p1: null });
    showToast(`치아 폭경 완료! 가용 공간(${firstUnmeasuredSeg}) 계측으로 자동 이동합니다.`, 'success');
  } else {
    return tryAutoTransitionToArch(arch, viewId);
  }
  return true;
}

function recomputeCosSummary() {
  const m = ensureMeasurementBuckets();
  const r = m.cos.right?.depthMm;
  const l = m.cos.left?.depthMm;
  if (isNum(r) && isNum(l)) {
    m.cos.calculatedCosMm = (r + l) / 2 + 0.5;
  } else if (isNum(r)) {
    m.cos.calculatedCosMm = r + 0.5;
  } else if (isNum(l)) {
    m.cos.calculatedCosMm = l + 0.5;
  } else {
    m.cos.calculatedCosMm = null;
  }
}

function getToothGroupSumInfo(m, fdiList) {
  let sum = 0;
  let count = 0;
  fdiList.forEach((fdi) => {
    const item = m.teeth[fdi];
    if (item && item.status !== 'missing' && item.status !== 'unerupted' && isNum(item.widthMm)) {
      sum += item.widthMm;
      count += 1;
    }
  });
  return { sum, count, total: fdiList.length, complete: count === fdiList.length };
}

function formatGroupSum(info) {
  if (info.count === 0) return '-';
  if (info.complete) return `${info.sum.toFixed(2)} mm`;
  return `${info.sum.toFixed(1)} (${info.count}/${info.total})`;
}

/* ==========================================================================
   6개 모형 뷰별 진행률 계산 규칙 (파노라마 참고 뷰 제외)
   ========================================================================== */
function isOverjetCompleted(m) {
  const oj = m.occlusion?.overjet;
  if (!oj || typeof oj !== 'object') return false;
  return (isPointObj(oj.p1) && isPointObj(oj.p2)) || isNum(oj.mm) || isNum(oj.manualMm);
}

function getOcclusalSubProgress(m, arch) {
  const teethList = getTeethOrder(arch);
  let teethDone = 0;
  teethList.forEach((fdi) => {
    if (isToothItemDone(m.teeth[fdi])) {
      teethDone += 1;
    }
  });

  const availBucket = m.availableSpace[arch] || {};
  let availDone = 0;
  let availSum = 0;
  let availMmCount = 0;
  AVAIL_SEGS.forEach((seg) => {
    const item = availBucket[seg];
    if (isAvailSegDone(item)) {
      availDone += 1;
    }
    if (isNum(item?.lengthMm)) {
      availSum += item.lengthMm;
      availMmCount += 1;
    }
  });

  const archBucket = m.arch[arch] || {};
  let archDone = 0;
  if (isArchFieldDone(archBucket, 'width33')) archDone += 1;
  if (isArchFieldDone(archBucket, 'width66')) archDone += 1;
  if (isArchFieldDone(archBucket, 'depth')) archDone += 1;
  if (archBucket.form) archDone += 1;

  return {
    teethDone,
    teethTotal: teethList.length,
    availDone,
    availTotal: AVAIL_SEGS.length,
    availSum,
    availMmCount,
    archDone,
    archTotal: 4,
    done: teethDone + availDone + archDone,
    total: teethList.length + AVAIL_SEGS.length + 4
  };
}

function getViewProgress(viewId, m) {
  if (viewId === VIEW_IDS.PANORAMA) {
    return { done: 0, total: 0 };
  }
  if (viewId === VIEW_IDS.UPPER_OCCLUSAL) {
    const sub = getOcclusalSubProgress(m, 'upper');
    return { done: sub.done, total: sub.total };
  }
  if (viewId === VIEW_IDS.LOWER_OCCLUSAL) {
    const sub = getOcclusalSubProgress(m, 'lower');
    return { done: sub.done, total: sub.total };
  }
  if (viewId === VIEW_IDS.FRONTAL) {
    const ob = m.occlusion?.overbite;
    const ml = m.occlusion?.midline;
    let done = 0;
    if (ob && ((isPointObj(ob.p1) && isPointObj(ob.p2)) || isNum(ob.mm) || isNum(ob.manualMm))) {
      done += 1;
    }
    if (
      ml &&
      ((isPointObj(ml.p1) && isPointObj(ml.p2)) ||
        isNum(ml.mm) ||
        isNum(ml.manualMm) ||
        Boolean(normalizeMidlineDirection(ml.direction)))
    ) {
      done += 1;
    }
    return { done, total: 2 };
  }
  if (viewId === VIEW_IDS.RIGHT_BUCCAL) {
    const occ = m.occlusion || {};
    let done = 0;
    if (occ.keyRight) done += 1;
    if (occ.canineKeyRight) done += 1;
    if (isOverjetCompleted(m)) done += 1;
    return { done, total: 3 };
  }
  if (viewId === VIEW_IDS.LEFT_BUCCAL) {
    const occ = m.occlusion || {};
    let done = 0;
    if (occ.keyLeft) done += 1;
    if (occ.canineKeyLeft) done += 1;
    if (isOverjetCompleted(m)) done += 1;
    return { done, total: 3 };
  }
  if (viewId === VIEW_IDS.LOWER_COS) {
    const cos = m.cos || {};
    let done = 0;
    if (cos.right && (isPointObj(cos.right.deepest) || isNum(cos.right.depthMm))) done += 1;
    if (cos.left && (isPointObj(cos.left.deepest) || isNum(cos.left.depthMm))) done += 1;
    return { done, total: 2 };
  }
  return { done: 0, total: 0 };
}

function isViewReadyForNext(viewId, m) {
  if (viewId === VIEW_IDS.PANORAMA) {
    return false;
  }
  if (viewId === VIEW_IDS.UPPER_OCCLUSAL || viewId === VIEW_IDS.LOWER_OCCLUSAL) {
    const arch = viewId === VIEW_IDS.UPPER_OCCLUSAL ? 'upper' : 'lower';
    const teethDoneAll = getTeethOrder(arch).every((fdi) => isToothItemDone(m.teeth[fdi]));
    const availDoneAll = AVAIL_SEGS.every((seg) => isAvailSegDone(m.availableSpace[arch]?.[seg]));
    const archObj = m.arch[arch] || {};
    const archMeasuredAll =
      isArchFieldDone(archObj, 'width33') &&
      isArchFieldDone(archObj, 'width66') &&
      isArchFieldDone(archObj, 'depth');
    return teethDoneAll && availDoneAll && archMeasuredAll;
  }

  const prog = getViewProgress(viewId, m);
  return prog.total > 0 && prog.done >= prog.total;
}

function getRequiredViewsSummary(m) {
  const state = getState();
  const isMixed = state.student?.dentitionType === 'mixed';
  const order = getViewOrder();
  // 파노라마는 항상 필수 뷰에서 제외, 혼합치열에서는 하악 측면(COS)도 선택 항목으로 제외
  const requiredViews = order.filter(
    (vid) => vid !== VIEW_IDS.PANORAMA && (!isMixed || vid !== VIEW_IDS.LOWER_COS)
  );

  let completedViews = 0;
  let doneItems = 0;
  let totalItems = 0;

  requiredViews.forEach((vid) => {
    const prog = getViewProgress(vid, m);
    doneItems += prog.done;
    totalItems += prog.total;
    if (prog.total > 0 && prog.done >= prog.total) {
      completedViews += 1;
    }
  });

  return {
    completedViews,
    totalViews: requiredViews.length,
    doneItems,
    totalItems,
    isMixed
  };
}

function updateSummaryAndProgressBadgesInPlace() {
  const mount = document.getElementById('step2-mount');
  if (!mount) return;
  const state = getState();
  const m = ensureMeasurementBuckets();
  const summary = getRequiredViewsSummary(m);

  const summaryBadge = mount.querySelector('[data-meas-summary-views]');
  if (summaryBadge) {
    summaryBadge.textContent = `필수 뷰 완료 ${summary.completedViews}/${summary.totalViews}`;
    summaryBadge.className = `status-badge ${getProgressBadgeClass(summary.completedViews, summary.totalViews)}`;
  }

  const summaryItems = mount.querySelector('[data-meas-summary-items]');
  if (summaryItems) {
    summaryItems.textContent = `항목 ${summary.doneItems}/${summary.totalItems}`;
  }

  mount.querySelectorAll('[data-view-progress-badge]').forEach((badge) => {
    const vid = badge.dataset.viewProgressBadge;
    if (vid === VIEW_IDS.PANORAMA) return;
    const prog = getViewProgress(vid, m);
    badge.textContent = `${prog.done}/${prog.total}`;
    badge.className = `status-badge ${getProgressBadgeClass(prog.done, prog.total)}`;
  });

  // 현재 활성 뷰 하단 [다음 뷰로 이동] / [3단계 이동] 버튼 강조 즉시 동기화
  const ready = isViewReadyForNext(state.activeViewId, m);
  mount.querySelectorAll('[data-next-view-btn]').forEach((btn) => {
    const isStep3Btn = btn.hasAttribute('data-goto-step3');
    btn.classList.toggle('btn-next-highlight', ready);
    if (!isStep3Btn) {
      btn.classList.toggle('btn-primary', ready);
      btn.classList.toggle('btn-secondary', !ready);
    }
  });
}

function updateMidlineBadgeInPlace() {
  const mount = document.getElementById('step2-mount');
  if (!mount) return;
  const badge = mount.querySelector('[data-midline-badge]');
  if (!badge) return;
  const m = ensureMeasurementBuckets();
  const sev = getMidlineSeverity(m.occlusion?.midline);
  badge.textContent = sev.text;
  badge.className = `midline-val-badge ${sev.badgeClass}`.trim();
}

/* ==========================================================================
   제어점 수집 · 히트 테스트 · 좌표 갱신 · 삭제
   ========================================================================== */
function collectInteractiveItemsForView(viewId) {
  const state = getState();
  const layers = state.layers || {};
  const m = ensureMeasurementBuckets();
  const items = [];

  // 1. 치아 폭경
  if (layers.measTeeth) {
    Object.entries(m.teeth).forEach(([fdi, item]) => {
      if (!item || item.status === 'missing' || item.status === 'unerupted') return;
      if (!isPointObj(item.p1) || !isPointObj(item.p2)) return;
      const itemView = item.viewId || getViewIdForTooth(fdi);
      if (itemView !== viewId) return;
      items.push({
        id: `tooth:${fdi}`,
        kind: 'tooth',
        fdi,
        viewId,
        label: `#${fdi}`,
        handles: [
          { key: 'p1', pt: item.p1 },
          { key: 'p2', pt: item.p2 }
        ],
        segments: [[item.p1, item.p2]]
      });
    });
  }

  // 2. 가용 공간 & 3. 악궁 폭경·깊이
  const archKey =
    viewId === VIEW_IDS.UPPER_OCCLUSAL
      ? 'upper'
      : viewId === VIEW_IDS.LOWER_OCCLUSAL
        ? 'lower'
        : null;

  if (archKey) {
    if (layers.measAvail) {
      AVAIL_SEGS.forEach((seg) => {
        const item = m.availableSpace[archKey]?.[seg];
        if (!item || !isPointObj(item.p1) || !isPointObj(item.p2)) return;
        items.push({
          id: `avail:${archKey}:${seg}`,
          kind: 'avail',
          arch: archKey,
          seg,
          viewId,
          label: `${archKey === 'upper' ? '상악' : '하악'} ${seg}`,
          handles: [
            { key: 'p1', pt: item.p1 },
            { key: 'p2', pt: item.p2 }
          ],
          segments: [[item.p1, item.p2]]
        });
      });
    }

    if (layers.measArch) {
      const archObj = m.arch[archKey] || {};
      ['width33', 'width66'].forEach((field) => {
        const item = archObj[field];
        if (!item || !isPointObj(item.p1) || !isPointObj(item.p2)) return;
        items.push({
          id: `arch:${archKey}:${field}`,
          kind: 'arch',
          arch: archKey,
          field,
          viewId,
          label: field === 'width33' ? '3-3 폭경' : '6-6 폭경',
          handles: [
            { key: 'p1', pt: item.p1 },
            { key: 'p2', pt: item.p2 }
          ],
          segments: [[item.p1, item.p2]]
        });
      });

      const depth = archObj.depth;
      if (depth && isPointObj(depth.p1) && isPointObj(depth.p2) && isPointObj(depth.p3)) {
        const proj = isPointObj(depth.projected)
          ? depth.projected
          : projectPointToLine(depth.p3, depth.p1, depth.p2);
        items.push({
          id: `arch:${archKey}:depth`,
          kind: 'arch_depth',
          arch: archKey,
          field: 'depth',
          viewId,
          label: '악궁 깊이',
          handles: [
            { key: 'p1', pt: depth.p1 },
            { key: 'p2', pt: depth.p2 },
            { key: 'p3', pt: depth.p3 }
          ],
          segments: [
            [depth.p1, depth.p2],
            [depth.p3, proj]
          ]
        });
      }
    }
  }

  // 4. 교합 (Overbite / Overjet / Midline) & 5. Curve of Spee
  if (layers.measOcclusion) {
    const occEntries = [
      { field: 'overbite', defaultView: VIEW_IDS.FRONTAL, label: 'Overbite' },
      { field: 'overjet', defaultView: VIEW_IDS.RIGHT_BUCCAL, label: 'Overjet' },
      { field: 'midline', defaultView: VIEW_IDS.FRONTAL, label: '중심선' }
    ];
    occEntries.forEach(({ field, defaultView, label }) => {
      const item = m.occlusion[field];
      if (!item || !isPointObj(item.p1) || !isPointObj(item.p2)) return;
      const itemView = item.viewId || defaultView;
      if (itemView !== viewId) return;
      items.push({
        id: `occ:${field}`,
        kind: 'occ',
        field,
        viewId: itemView,
        label,
        handles: [
          { key: 'p1', pt: item.p1 },
          { key: 'p2', pt: item.p2 }
        ],
        segments: [[item.p1, item.p2]]
      });
    });

    if (viewId === VIEW_IDS.LOWER_COS) {
      ['right', 'left'].forEach((side) => {
        const c = m.cos[side];
        if (!c || !isPointObj(c.baselineP1) || !isPointObj(c.baselineP2) || !isPointObj(c.deepest)) {
          return;
        }
        const proj = isPointObj(c.projected)
          ? c.projected
          : projectPointToLine(c.deepest, c.baselineP1, c.baselineP2);
        items.push({
          id: `cos:${side}`,
          kind: 'cos',
          side,
          viewId,
          label: `COS(${side === 'right' ? '우' : '좌'})`,
          handles: [
            { key: 'baselineP1', pt: c.baselineP1 },
            { key: 'baselineP2', pt: c.baselineP2 },
            { key: 'deepest', pt: c.deepest }
          ],
          segments: [
            [c.baselineP1, c.baselineP2],
            [c.deepest, proj]
          ]
        });
      });
    }
  }

  return items;
}

function hitTestHandle(screenPos, view) {
  const items = collectInteractiveItemsForView(view.id);
  let best = null;
  let bestDist = HIT_RADIUS_PX;

  for (const item of items) {
    for (const h of item.handles) {
      const sp = imageToScreen(h.pt.x, h.pt.y, view);
      const d = dist2D(screenPos, sp);
      if (d <= bestDist) {
        bestDist = d;
        best = {
          itemId: item.id,
          kind: item.kind,
          fdi: item.fdi,
          arch: item.arch,
          seg: item.seg,
          field: item.field,
          side: item.side,
          viewId: item.viewId,
          pointKey: h.key,
          label: item.label
        };
      }
    }
  }
  return best;
}

function hitTestSegmentOrHandle(screenPos, view) {
  const handleHit = hitTestHandle(screenPos, view);
  if (handleHit) return handleHit;

  const items = collectInteractiveItemsForView(view.id);
  let best = null;
  let bestDist = SEG_HIT_DIST_PX;

  for (const item of items) {
    for (const [a, b] of item.segments) {
      const sa = imageToScreen(a.x, a.y, view);
      const sb = imageToScreen(b.x, b.y, view);
      const d = pointToSegmentDist(screenPos, sa, sb);
      if (d <= bestDist) {
        bestDist = d;
        best = {
          itemId: item.id,
          kind: item.kind,
          fdi: item.fdi,
          arch: item.arch,
          seg: item.seg,
          field: item.field,
          side: item.side,
          viewId: item.viewId,
          label: item.label
        };
      }
    }
  }
  return best;
}

function getHandlePointObj(handleRef) {
  if (!handleRef) return null;
  const m = ensureMeasurementBuckets();
  const { kind, fdi, arch, seg, field, side, pointKey } = handleRef;

  if (kind === 'tooth') return m.teeth[fdi]?.[pointKey] || null;
  if (kind === 'avail') return m.availableSpace[arch]?.[seg]?.[pointKey] || null;
  if (kind === 'arch' || kind === 'arch_depth') return m.arch[arch]?.[field]?.[pointKey] || null;
  if (kind === 'occ') return m.occlusion[field]?.[pointKey] || null;
  if (kind === 'cos') return m.cos[side]?.[pointKey] || null;
  return null;
}

function updateHandlePosition(handleRef, nextImgPos) {
  if (!handleRef) return false;
  const m = ensureMeasurementBuckets();
  const { kind, fdi, arch, seg, field, side, pointKey, viewId } = handleRef;
  const mmPerPx = getViewMmPerPx(viewId);

  if (kind === 'tooth') {
    const item = m.teeth[fdi];
    if (!item || !item[pointKey]) return false;
    item[pointKey] = { x: nextImgPos.x, y: nextImgPos.y };
    item.widthMm = mmPerPx ? dist2D(item.p1, item.p2) * mmPerPx : null;
    return true;
  }

  if (kind === 'avail') {
    const item = m.availableSpace[arch]?.[seg];
    if (!item || !item[pointKey]) return false;
    item[pointKey] = { x: nextImgPos.x, y: nextImgPos.y };
    item.lengthMm = mmPerPx ? dist2D(item.p1, item.p2) * mmPerPx : null;
    return true;
  }

  if (kind === 'arch') {
    const item = m.arch[arch]?.[field];
    if (!item || !item[pointKey]) return false;
    item[pointKey] = { x: nextImgPos.x, y: nextImgPos.y };
    item.mm = mmPerPx ? dist2D(item.p1, item.p2) * mmPerPx : null;
    return true;
  }

  if (kind === 'arch_depth') {
    const item = m.arch[arch]?.depth;
    if (!item || !item[pointKey]) return false;
    item[pointKey] = { x: nextImgPos.x, y: nextImgPos.y };
    const proj = projectPointToLine(item.p3, item.p1, item.p2);
    item.projected = { x: proj.x, y: proj.y };
    item.mm = mmPerPx ? dist2D(item.p3, item.projected) * mmPerPx : null;
    return true;
  }

  if (kind === 'occ') {
    const item = m.occlusion[field];
    if (!item || !item[pointKey]) return false;
    item[pointKey] = { x: nextImgPos.x, y: nextImgPos.y };
    const deltaPx =
      field === 'overbite'
        ? Math.abs(item.p2.y - item.p1.y)
        : Math.abs(item.p2.x - item.p1.x);
    item.mm = mmPerPx ? deltaPx * mmPerPx : null;
    return true;
  }

  if (kind === 'cos') {
    const item = m.cos[side];
    if (!item || !item[pointKey]) return false;
    item[pointKey] = { x: nextImgPos.x, y: nextImgPos.y };
    const proj = projectPointToLine(item.deepest, item.baselineP1, item.baselineP2);
    item.projected = { x: proj.x, y: proj.y };
    item.depthMm = mmPerPx ? dist2D(item.deepest, item.projected) * mmPerPx : null;
    recomputeCosSummary();
    return true;
  }

  return false;
}

function deleteMeasurementItem(hitRef) {
  if (!hitRef) return false;
  const m = ensureMeasurementBuckets();
  const { kind, fdi, arch, seg, field, side } = hitRef;

  if (kind === 'tooth') {
    delete m.teeth[fdi];
  } else if (kind === 'avail') {
    delete m.availableSpace[arch][seg];
  } else if (kind === 'arch' || kind === 'arch_depth') {
    delete m.arch[arch][field];
  } else if (kind === 'occ') {
    const cur = m.occlusion[field];
    if (cur) {
      delete cur.p1;
      delete cur.p2;
      delete cur.viewId;
      cur.mm = null;
    }
  } else if (kind === 'cos') {
    delete m.cos[side];
    recomputeCosSummary();
  } else {
    return false;
  }

  if (selectedHandle && selectedHandle.itemId === hitRef.itemId) {
    selectedHandle = null;
  }
  return true;
}

/* ==========================================================================
   캔버스 계측선 렌더링 (개별 계측선 레이어 4종 연동)
   ========================================================================== */
function drawControlDot(ctx, sp, color, isSelected = false) {
  ctx.save();
  ctx.beginPath();
  ctx.arc(sp.x, sp.y, isSelected ? 5 : 3.5, 0, Math.PI * 2);
  ctx.fillStyle = '#121212';
  ctx.fill();
  ctx.lineWidth = isSelected ? 2.2 : 1.5;
  ctx.strokeStyle = isSelected ? '#FFFFFF' : color;
  ctx.stroke();

  if (isSelected) {
    ctx.beginPath();
    ctx.arc(sp.x, sp.y, 8, 0, Math.PI * 2);
    ctx.lineWidth = 1.25;
    ctx.strokeStyle = 'rgba(250, 204, 21, 0.9)';
    ctx.stroke();
  }
  ctx.restore();
}

function drawLabelPill(ctx, x, y, label, color) {
  if (!label) return;
  ctx.save();
  ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
  const tw = ctx.measureText(label).width;
  const boxW = tw + 10;
  const boxH = 18;
  const bx = x - boxW / 2;
  const by = y - boxH / 2;

  ctx.fillStyle = 'rgba(15, 18, 22, 0.90)';
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;

  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath();
    ctx.roundRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1, 3);
    ctx.fill();
    ctx.stroke();
  } else {
    ctx.fillRect(bx, by, boxW, boxH);
    ctx.strokeRect(bx + 0.5, by + 0.5, boxW - 1, boxH - 1);
  }

  ctx.fillStyle = '#F8FAFC';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x, y + 0.5);
  ctx.restore();
}

function drawRightAngleSymbol(ctx, sProj, sBaseRef, sApex, color, size = 8) {
  const vx1 = sBaseRef.x - sProj.x;
  const vy1 = sBaseRef.y - sProj.y;
  const len1 = Math.hypot(vx1, vy1);

  const vx2 = sApex.x - sProj.x;
  const vy2 = sApex.y - sProj.y;
  const len2 = Math.hypot(vx2, vy2);

  if (len1 < 4 || len2 < 4) return;

  const ux1 = (vx1 / len1) * Math.min(size, len1 * 0.45);
  const uy1 = (vy1 / len1) * Math.min(size, len1 * 0.45);
  const ux2 = (vx2 / len2) * Math.min(size, len2 * 0.45);
  const uy2 = (vy2 / len2) * Math.min(size, len2 * 0.45);

  ctx.save();
  ctx.setLineDash([]);

  // 밝은 치아 위 시인성 확보를 위한 어두운 외곽선
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.75)';
  ctx.lineWidth = 3.2;
  ctx.beginPath();
  ctx.moveTo(sProj.x + ux1, sProj.y + uy1);
  ctx.lineTo(sProj.x + ux1 + ux2, sProj.y + uy1 + uy2);
  ctx.lineTo(sProj.x + ux2, sProj.y + uy2);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.moveTo(sProj.x + ux1, sProj.y + uy1);
  ctx.lineTo(sProj.x + ux1 + ux2, sProj.y + uy1 + uy2);
  ctx.lineTo(sProj.x + ux2, sProj.y + uy2);
  ctx.stroke();
  ctx.restore();
}

function drawMeasuredSegment(ctx, p1, p2, view, color, label, options = {}) {
  if (!isPointObj(p1) || !isPointObj(p2)) return;
  const { dashed = false, itemId = null, p1Key = 'p1', p2Key = 'p2', drawDots = true } = options;
  const sp1 = imageToScreen(p1.x, p1.y, view);
  const sp2 = imageToScreen(p2.x, p2.y, view);

  ctx.save();
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
  ctx.lineWidth = 3.8;
  if (dashed) ctx.setLineDash([5, 4]);
  ctx.beginPath();
  ctx.moveTo(sp1.x, sp1.y);
  ctx.lineTo(sp2.x, sp2.y);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = 1.8;
  ctx.beginPath();
  ctx.moveTo(sp1.x, sp1.y);
  ctx.lineTo(sp2.x, sp2.y);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();

  if (drawDots) {
    const sel1 = Boolean(selectedHandle && selectedHandle.itemId === itemId && selectedHandle.pointKey === p1Key);
    const sel2 = Boolean(selectedHandle && selectedHandle.itemId === itemId && selectedHandle.pointKey === p2Key);
    drawControlDot(ctx, sp1, color, sel1);
    drawControlDot(ctx, sp2, color, sel2);
  }

  if (label) {
    drawLabelPill(ctx, (sp1.x + sp2.x) / 2, (sp1.y + sp2.y) / 2 - 10, label, color);
  }
}

function drawProjectedOcclusionSegment(ctx, p1, p2, view, axis, color, label, itemId) {
  if (!isPointObj(p1) || !isPointObj(p2)) return;
  const sp1 = imageToScreen(p1.x, p1.y, view);
  const sp2 = imageToScreen(p2.x, p2.y, view);
  const cornerImg = axis === 'y' ? { x: p2.x, y: p1.y } : { x: p1.x, y: p2.y };
  const sCorner = imageToScreen(cornerImg.x, cornerImg.y, view);

  ctx.save();
  ctx.strokeStyle = color;
  ctx.globalAlpha = 0.5;
  ctx.lineWidth = 1.25;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  ctx.moveTo(sp1.x, sp1.y);
  ctx.lineTo(sCorner.x, sCorner.y);
  ctx.stroke();

  ctx.globalAlpha = 1;
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(0, 0, 0, 0.78)';
  ctx.lineWidth = 3.8;
  ctx.beginPath();
  ctx.moveTo(sCorner.x, sCorner.y);
  ctx.lineTo(sp2.x, sp2.y);
  ctx.stroke();

  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(sCorner.x, sCorner.y);
  ctx.lineTo(sp2.x, sp2.y);
  ctx.stroke();
  ctx.restore();

  const sel1 = Boolean(selectedHandle && selectedHandle.itemId === itemId && selectedHandle.pointKey === 'p1');
  const sel2 = Boolean(selectedHandle && selectedHandle.itemId === itemId && selectedHandle.pointKey === 'p2');
  drawControlDot(ctx, sp1, color, sel1);
  drawControlDot(ctx, sp2, color, sel2);

  if (label) {
    drawLabelPill(ctx, (sCorner.x + sp2.x) / 2, (sCorner.y + sp2.y) / 2 - 11, label, color);
  }
}

function renderMeasurementsOnCanvas(ctx, view) {
  const state = getState();
  const layers = state.layers || {};
  const m = ensureMeasurementBuckets();
  const viewId = view.id;

  // 1. 치아 폭경
  if (layers.measTeeth) {
    Object.entries(m.teeth).forEach(([fdi, item]) => {
      if (!item || item.status === 'missing' || item.status === 'unerupted') return;
      if (!isPointObj(item.p1) || !isPointObj(item.p2)) return;
      const itemView = item.viewId || getViewIdForTooth(fdi);
      if (itemView !== viewId) return;
      const label = isNum(item.widthMm) ? `#${fdi} ${item.widthMm.toFixed(1)}` : `#${fdi} (미보정)`;
      drawMeasuredSegment(ctx, item.p1, item.p2, view, '#10B981', label, { itemId: `tooth:${fdi}` });
    });
  }

  // 2. 가용 공간 & 3. 악궁 폭경·깊이
  const archKey =
    viewId === VIEW_IDS.UPPER_OCCLUSAL
      ? 'upper'
      : viewId === VIEW_IDS.LOWER_OCCLUSAL
        ? 'lower'
        : null;

  if (archKey) {
    if (layers.measAvail) {
      AVAIL_SEGS.forEach((seg) => {
        const item = m.availableSpace[archKey]?.[seg];
        if (!item || !isPointObj(item.p1) || !isPointObj(item.p2)) return;
        const label = isNum(item.lengthMm) ? `${seg} ${item.lengthMm.toFixed(1)}` : `${seg} (미보정)`;
        drawMeasuredSegment(ctx, item.p1, item.p2, view, '#F59E0B', label, {
          itemId: `avail:${archKey}:${seg}`
        });
      });
    }

    if (layers.measArch) {
      const archObj = m.arch[archKey] || {};
      if (isPointObj(archObj.width33?.p1) && isPointObj(archObj.width33?.p2)) {
        const lbl = isNum(archObj.width33.mm) ? `3-3 ${archObj.width33.mm.toFixed(1)}` : '3-3';
        drawMeasuredSegment(ctx, archObj.width33.p1, archObj.width33.p2, view, '#C084FC', lbl, {
          itemId: `arch:${archKey}:width33`
        });
      }
      if (isPointObj(archObj.width66?.p1) && isPointObj(archObj.width66?.p2)) {
        const lbl = isNum(archObj.width66.mm) ? `6-6 ${archObj.width66.mm.toFixed(1)}` : '6-6';
        drawMeasuredSegment(ctx, archObj.width66.p1, archObj.width66.p2, view, '#C084FC', lbl, {
          itemId: `arch:${archKey}:width66`
        });
      }

      const depth = archObj.depth;
      if (depth && isPointObj(depth.p1) && isPointObj(depth.p2) && isPointObj(depth.p3)) {
        const proj = isPointObj(depth.projected)
          ? depth.projected
          : projectPointToLine(depth.p3, depth.p1, depth.p2);
        const depthItemId = `arch:${archKey}:depth`;

        drawMeasuredSegment(ctx, depth.p1, depth.p2, view, '#C084FC', '', {
          dashed: true,
          itemId: depthItemId,
          p1Key: 'p1',
          p2Key: 'p2'
        });

        const lbl = isNum(depth.mm) ? `Depth ${depth.mm.toFixed(1)}` : 'Depth';
        drawMeasuredSegment(ctx, depth.p3, proj, view, '#D8B4FE', lbl, {
          dashed: false,
          itemId: depthItemId,
          drawDots: false
        });

        const sp1 = imageToScreen(depth.p1.x, depth.p1.y, view);
        const sp2 = imageToScreen(depth.p2.x, depth.p2.y, view);
        const sp3 = imageToScreen(depth.p3.x, depth.p3.y, view);
        const sProj = imageToScreen(proj.x, proj.y, view);
        const baseRef = dist2D(sProj, sp1) >= dist2D(sProj, sp2) ? sp1 : sp2;
        drawRightAngleSymbol(ctx, sProj, baseRef, sp3, '#D8B4FE', 8);

        const sel3 = Boolean(selectedHandle && selectedHandle.itemId === depthItemId && selectedHandle.pointKey === 'p3');
        drawControlDot(ctx, sp3, '#D8B4FE', sel3);
      }
    }
  }

  // 4. 교합 (OB / OJ / Midline) & 5. COS
  if (layers.measOcclusion) {
    const ob = m.occlusion.overbite;
    if (ob && isPointObj(ob.p1) && isPointObj(ob.p2) && (ob.viewId || VIEW_IDS.FRONTAL) === viewId) {
      drawProjectedOcclusionSegment(
        ctx,
        ob.p1,
        ob.p2,
        view,
        'y',
        '#38BDF8',
        isNum(ob.mm) ? `OB ${ob.mm.toFixed(1)}` : 'OB',
        'occ:overbite'
      );
    }

    const oj = m.occlusion.overjet;
    if (oj && isPointObj(oj.p1) && isPointObj(oj.p2) && (oj.viewId || VIEW_IDS.RIGHT_BUCCAL) === viewId) {
      drawProjectedOcclusionSegment(
        ctx,
        oj.p1,
        oj.p2,
        view,
        'x',
        '#38BDF8',
        isNum(oj.mm) ? `OJ ${oj.mm.toFixed(1)}` : 'OJ',
        'occ:overjet'
      );
    }

    const ml = m.occlusion.midline;
    if (ml && isPointObj(ml.p1) && isPointObj(ml.p2) && (ml.viewId || VIEW_IDS.FRONTAL) === viewId) {
      const mlSev = getMidlineSeverity(ml);
      drawProjectedOcclusionSegment(
        ctx,
        ml.p1,
        ml.p2,
        view,
        'x',
        mlSev.canvasColor,
        isNum(ml.mm) ? `ML ${ml.mm.toFixed(1)}` : 'ML',
        'occ:midline'
      );
    }

    if (viewId === VIEW_IDS.LOWER_COS) {
      ['right', 'left'].forEach((side) => {
        const c = m.cos[side];
        if (!c) return;
        const cosItemId = `cos:${side}`;
        if (isPointObj(c.baselineP1) && isPointObj(c.baselineP2)) {
          drawMeasuredSegment(
            ctx,
            c.baselineP1,
            c.baselineP2,
            view,
            '#F472B6',
            `COS-${side === 'right' ? 'R' : 'L'}`,
            { dashed: true, itemId: cosItemId, p1Key: 'baselineP1', p2Key: 'baselineP2' }
          );
        }
        if (isPointObj(c.deepest) && isPointObj(c.projected)) {
          drawMeasuredSegment(
            ctx,
            c.deepest,
            c.projected,
            view,
            '#FDE047',
            isNum(c.depthMm) ? `${c.depthMm.toFixed(2)} mm` : 'COS',
            { dashed: false, itemId: cosItemId, drawDots: false }
          );
          const sBase1 = imageToScreen(c.baselineP1.x, c.baselineP1.y, view);
          const sBase2 = imageToScreen(c.baselineP2.x, c.baselineP2.y, view);
          const sDeep = imageToScreen(c.deepest.x, c.deepest.y, view);
          const sProj = imageToScreen(c.projected.x, c.projected.y, view);
          const baseRef = dist2D(sProj, sBase1) >= dist2D(sProj, sBase2) ? sBase1 : sBase2;
          drawRightAngleSymbol(ctx, sProj, baseRef, sDeep, '#FDE047', 8);

          const selDeep = Boolean(selectedHandle && selectedHandle.itemId === cosItemId && selectedHandle.pointKey === 'deepest');
          drawControlDot(ctx, sDeep, '#FDE047', selDeep);
        }
      });
    }
  }

  // 6. 현재 지정 중인 고무줄 미리보기 (항상 표시)
  if (activeTool && activeTool.viewId === viewId && isPointObj(activeTool.p1)) {
    const sp1 = imageToScreen(activeTool.p1.x, activeTool.p1.y, view);
    ctx.save();
    drawControlDot(ctx, sp1, '#3B82F6', false);

    if ((activeTool.kind === 'cos' || activeTool.kind === 'arch_depth') && isPointObj(activeTool.p2)) {
      const sp2 = imageToScreen(activeTool.p2.x, activeTool.p2.y, view);
      const baseColor = activeTool.kind === 'cos' ? '#F472B6' : '#C084FC';
      ctx.strokeStyle = baseColor;
      ctx.lineWidth = 1.6;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(sp1.x, sp1.y);
      ctx.lineTo(sp2.x, sp2.y);
      ctx.stroke();
      ctx.setLineDash([]);
      drawControlDot(ctx, sp2, baseColor, false);

      if (previewScreenPos) {
        const pImg = screenToImage(previewScreenPos.x, previewScreenPos.y, view);
        const proj = projectPointToLine(pImg, activeTool.p1, activeTool.p2);
        const sProj = imageToScreen(proj.x, proj.y, view);
        ctx.strokeStyle = '#FDE047';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(previewScreenPos.x, previewScreenPos.y);
        ctx.lineTo(sProj.x, sProj.y);
        ctx.stroke();
      }
    } else if (previewScreenPos) {
      ctx.strokeStyle = '#60A5FA';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(sp1.x, sp1.y);
      ctx.lineTo(previewScreenPos.x, previewScreenPos.y);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.restore();
  }
}

/* ==========================================================================
   캔버스 마우스 / 더블클릭 / 키보드 핸들러 (Step 2 전용)
   ========================================================================== */
function isStep2Interactive() {
  const state = getState();
  return state.activeStep === 2 && !state.isAdminMode && state.interactionMode === 'pan';
}

function handleCanvasMouseDown(e) {
  if (e.button !== 0 || isSpacePanActive() || !isStep2Interactive()) return;

  const view = getActiveView();
  if (!view || !view.image) return;

  const screenPos = getCanvasPointerPos(e);

  // 0. Alt + 좌클릭으로 해당 점/선 계측 항목 즉시 삭제
  if (e.altKey) {
    const hit = hitTestSegmentOrHandle(screenPos, view);
    if (hit) {
      e.preventDefault();
      if (deleteMeasurementItem(hit)) {
        notifyDataChanged();
        refreshMeasurementUI();
        requestRender();
        showToast(`[${hit.label}] 계측 항목을 삭제했습니다.`, 'info');
      }
      return;
    }
  }

  // 1. 도구가 비활성 상태일 때 기존 제어점 드래그 수정
  if (!activeTool) {
    const hit = hitTestHandle(screenPos, view);
    if (hit) {
      e.preventDefault();
      draggingHandle = hit;
      selectedHandle = hit;
      setCanvasCursor('cursor-move');
      requestRender();
    } else if (selectedHandle) {
      selectedHandle = null;
      requestRender();
    }
    return;
  }

  // 2. 활성 도구로 새 계측점 지정
  if (view.id !== activeTool.viewId) return;

  const imgPos = screenToImage(screenPos.x, screenPos.y, view);
  const mmPerPx = getViewMmPerPx(view.id);
  const m = ensureMeasurementBuckets();

  // 3점 수직거리 계측 (악궁 깊이 / COS)
  if (activeTool.kind === 'arch_depth' || activeTool.kind === 'cos') {
    if (!activeTool.p1) {
      activeTool.p1 = imgPos;
      previewScreenPos = screenPos;
      requestRender();
      return;
    }
    if (!activeTool.p2) {
      if (dist2D(activeTool.p1, imgPos) < 2) {
        showToast('기준선의 두 점이 너무 가깝습니다.', 'warn');
        return;
      }
      activeTool.p2 = imgPos;
      showToast(
        activeTool.kind === 'arch_depth'
          ? '대구치 기준선 완료. 이제 중절치 순측 중점을 클릭하세요.'
          : '교합평면 기준선 완료. 이제 가장 깊은 소구치 협측 교두점을 클릭하세요.',
        'info'
      );
      requestRender();
      return;
    }

    const proj = projectPointToLine(imgPos, activeTool.p1, activeTool.p2);
    const valMm = mmPerPx ? proj.dist * mmPerPx : null;

    if (activeTool.kind === 'arch_depth') {
      const { arch } = activeTool;
      m.arch[arch].depth = {
        viewId: view.id,
        p1: activeTool.p1,
        p2: activeTool.p2,
        p3: imgPos,
        projected: { x: proj.x, y: proj.y },
        mm: valMm
      };
      selectedHandle = {
        itemId: `arch:${arch}:depth`,
        kind: 'arch_depth',
        arch,
        field: 'depth',
        viewId: view.id,
        pointKey: 'p3',
        label: '악궁 깊이'
      };
      lastCompletedAt = performance.now();
      disarmTool();
      notifyDataChanged();
      showToast(
        '악궁 계측 완료! 악궁 형태 확인 후 하단 [다음 뷰로 이동] 버튼을 클릭하세요.',
        'success'
      );
      return;
    }

    const { side } = activeTool;
    m.cos[side] = {
      viewId: view.id,
      baselineP1: activeTool.p1,
      baselineP2: activeTool.p2,
      deepest: imgPos,
      projected: { x: proj.x, y: proj.y },
      depthMm: valMm
    };
    recomputeCosSummary();
    selectedHandle = {
      itemId: `cos:${side}`,
      kind: 'cos',
      side,
      viewId: view.id,
      pointKey: 'deepest',
      label: `COS(${side === 'right' ? '우' : '좌'})`
    };
    lastCompletedAt = performance.now();
    disarmTool();
    notifyDataChanged();
    showToast(
      isNum(valMm)
        ? `COS(${side === 'right' ? '우' : '좌'}) 깊이: ${valMm.toFixed(2)} mm`
        : `COS(${side === 'right' ? '우' : '좌'}) 좌표 저장 완료 (미보정)`,
      'success'
    );
    return;
  }

  // 일반 2점 계측
  if (!activeTool.p1) {
    activeTool.p1 = imgPos;
    previewScreenPos = screenPos;
    requestRender();
    return;
  }

  const pxDist = dist2D(activeTool.p1, imgPos);
  if (pxDist < 1.5) {
    showToast('두 점이 너무 가깝습니다.', 'warn');
    return;
  }

  if (activeTool.kind === 'tooth') {
    const widthMm = mmPerPx ? pxDist * mmPerPx : null;
    const fdi = activeTool.fdi;
    const arch = view.id === VIEW_IDS.UPPER_OCCLUSAL ? 'upper' : 'lower';
    m.teeth[fdi] = {
      viewId: view.id,
      p1: activeTool.p1,
      p2: imgPos,
      widthMm,
      status: 'measured',
      autoMixedDefault: false
    };
    selectedHandle = {
      itemId: `tooth:${fdi}`,
      kind: 'tooth',
      fdi,
      viewId: view.id,
      pointKey: 'p2',
      label: `#${fdi}`
    };
    lastCompletedAt = performance.now();
    notifyDataChanged();
    showToast(
      isNum(widthMm) ? `#${fdi} 폭경: ${widthMm.toFixed(2)} mm` : `#${fdi} 좌표 저장 완료 (미보정)`,
      'success'
    );

    if (autoAdvanceTooth) {
      const list = getTeethOrder(arch);
      const startIdx = list.indexOf(fdi);
      let nextFdi = null;
      if (startIdx >= 0) {
        for (let i = startIdx + 1; i < list.length; i++) {
          const cand = list[i];
          const st = m.teeth[cand]?.status;
          if (st !== 'missing' && st !== 'unerupted') {
            nextFdi = cand;
            break;
          }
        }
      }
      if (nextFdi) {
        activeTool = { kind: 'tooth', fdi: nextFdi, viewId: view.id, p1: null };
        previewScreenPos = null;
        refreshMeasurementUI();
        requestRender();
        return;
      }

      // 현재 악궁의 모든 치아가 완료되었으면 가용 공간으로 자동 전환
      if (tryAutoTransitionToAvailableSpace(arch, view.id)) {
        return;
      }
    }
    disarmTool();
    return;
  }

  if (activeTool.kind === 'avail') {
    const lengthMm = mmPerPx ? pxDist * mmPerPx : null;
    const { arch, seg } = activeTool;
    m.availableSpace[arch][seg] = {
      viewId: view.id,
      p1: activeTool.p1,
      p2: imgPos,
      lengthMm
    };
    selectedHandle = {
      itemId: `avail:${arch}:${seg}`,
      kind: 'avail',
      arch,
      seg,
      viewId: view.id,
      pointKey: 'p2',
      label: `${arch === 'upper' ? '상악' : '하악'} ${seg}`
    };
    lastCompletedAt = performance.now();
    notifyDataChanged();
    showToast(
      isNum(lengthMm)
        ? `${arch === 'upper' ? '상악' : '하악'} ${seg}: ${lengthMm.toFixed(2)} mm`
        : `${arch === 'upper' ? '상악' : '하악'} ${seg} 좌표 저장 완료 (미보정)`,
      'success'
    );

    // 남은 미계측 분절 탐색 (현재 분절 이후 우선, 없으면 처음부터)
    const availBucket = m.availableSpace[arch] || {};
    const curIdx = AVAIL_SEGS.indexOf(seg);
    let nextSeg = null;
    for (let i = curIdx + 1; i < AVAIL_SEGS.length; i++) {
      if (!isAvailSegDone(availBucket[AVAIL_SEGS[i]])) {
        nextSeg = AVAIL_SEGS[i];
        break;
      }
    }
    if (!nextSeg) {
      nextSeg = AVAIL_SEGS.find((s) => !isAvailSegDone(availBucket[s])) || null;
    }

    if (nextSeg) {
      activeTool = { kind: 'avail', arch, seg: nextSeg, viewId: view.id, p1: null };
      previewScreenPos = null;
      refreshMeasurementUI();
      requestRender();
    } else if (!tryAutoTransitionToArch(arch, view.id)) {
      disarmTool();
    }
    return;
  }

  if (activeTool.kind === 'arch') {
    const mm = mmPerPx ? pxDist * mmPerPx : null;
    const { arch, field } = activeTool;
    m.arch[arch][field] = {
      viewId: view.id,
      p1: activeTool.p1,
      p2: imgPos,
      mm
    };
    selectedHandle = {
      itemId: `arch:${arch}:${field}`,
      kind: 'arch',
      arch,
      field,
      viewId: view.id,
      pointKey: 'p2',
      label: field === 'width33' ? '3-3 폭경' : '6-6 폭경'
    };
    lastCompletedAt = performance.now();
    notifyDataChanged();
    showToast(
      isNum(mm)
        ? `${arch === 'upper' ? '상악' : '하악'} ${field === 'width33' ? '3-3 폭경' : '6-6 폭경'}: ${mm.toFixed(2)} mm`
        : `${arch === 'upper' ? '상악' : '하악'} ${field} 좌표 저장 완료 (미보정)`,
      'success'
    );

    const archObj = m.arch[arch] || {};
    if (field === 'width33') {
      if (!isArchFieldDone(archObj, 'width66')) {
        armTool({ kind: 'arch', arch, field: 'width66', viewId: view.id, p1: null });
        return;
      }
      if (!isArchFieldDone(archObj, 'depth')) {
        armTool({ kind: 'arch_depth', arch, field: 'depth', viewId: view.id, p1: null, p2: null });
        return;
      }
      disarmTool();
      showToast('악궁 계측 완료! 악궁 형태 확인 후 하단 [다음 뷰로 이동] 버튼을 클릭하세요.', 'success');
      return;
    }

    if (field === 'width66') {
      if (!isArchFieldDone(archObj, 'depth')) {
        armTool({ kind: 'arch_depth', arch, field: 'depth', viewId: view.id, p1: null, p2: null });
        return;
      }
      disarmTool();
      showToast('악궁 계측 완료! 악궁 형태 확인 후 하단 [다음 뷰로 이동] 버튼을 클릭하세요.', 'success');
      return;
    }

    disarmTool();
    return;
  }

  if (activeTool.kind === 'occ') {
    const field = activeTool.field;
    const deltaPx =
      field === 'overbite'
        ? Math.abs(imgPos.y - activeTool.p1.y)
        : Math.abs(imgPos.x - activeTool.p1.x);
    const mm = mmPerPx ? deltaPx * mmPerPx : null;
    const prev = m.occlusion[field] && typeof m.occlusion[field] === 'object' ? m.occlusion[field] : {};
    m.occlusion[field] = {
      ...prev,
      viewId: view.id,
      p1: activeTool.p1,
      p2: imgPos,
      mm
    };
    const labelMap = {
      overbite: 'Overbite(수직)',
      overjet: 'Overjet(수평)',
      midline: '중심선 편위(상악 기준 → 하악 편위)'
    };
    selectedHandle = {
      itemId: `occ:${field}`,
      kind: 'occ',
      field,
      viewId: view.id,
      pointKey: 'p2',
      label: labelMap[field] || field
    };
    lastCompletedAt = performance.now();
    notifyDataChanged();
    showToast(
      isNum(mm) ? `${labelMap[field]}: ${mm.toFixed(2)} mm` : `${labelMap[field]} 좌표 저장 완료 (미보정)`,
      'success'
    );
    disarmTool();
  }
}

function handleWindowMouseMove(e) {
  if (!isStep2Interactive()) return;
  const view = getActiveView();
  if (!view || !view.image) return;

  const screenPos = getCanvasPointerPos(e);

  if (draggingHandle) {
    const imgPos = screenToImage(screenPos.x, screenPos.y, view);
    if (updateHandlePosition(draggingHandle, imgPos)) {
      requestRender();
    }
    return;
  }

  if (activeTool && activeTool.p1) {
    previewScreenPos = screenPos;
    requestRender();
    return;
  }

  if (!activeTool && !isSpacePanActive()) {
    const canvas = getCanvasElement();
    if (canvas && e.target === canvas) {
      const hit = hitTestHandle(screenPos, view);
      setCanvasCursor(hit ? 'cursor-move' : '');
    }
  }
}

function handleWindowMouseUp() {
  if (!draggingHandle) return;
  draggingHandle = null;
  setCanvasCursor(activeTool ? 'cursor-crosshair' : '');
  refreshMeasurementUI();
  notifyDataChanged();
  requestRender();
}

function handleCanvasDblClick(e) {
  if (!isStep2Interactive() || isSpacePanActive()) return;
  if (performance.now() - lastCompletedAt < DBLCLICK_COOLDOWN_MS) return;

  const view = getActiveView();
  if (!view || !view.image) return;

  const screenPos = getCanvasPointerPos(e);
  const hit = hitTestSegmentOrHandle(screenPos, view);
  if (!hit) return;

  e.preventDefault();
  if (deleteMeasurementItem(hit)) {
    notifyDataChanged();
    refreshMeasurementUI();
    requestRender();
    showToast(`[${hit.label}] 계측 항목을 삭제했습니다.`, 'info');
  }
}

function handleWindowKeyDown(e) {
  if (e.key === 'Escape' && activeTool) {
    disarmTool();
    return;
  }

  if (!isStep2Interactive() || !selectedHandle || isEditableElement(document.activeElement)) {
    return;
  }

  const view = getActiveView();
  if (!view || view.id !== selectedHandle.viewId) return;

  // Delete / Backspace로 선택된 제어점 계측 항목 삭제
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault();
    const target = selectedHandle;
    if (deleteMeasurementItem(target)) {
      notifyDataChanged();
      refreshMeasurementUI();
      requestRender();
      showToast(`[${target.label || target.itemId}] 계측 항목을 삭제했습니다.`, 'info');
    }
    return;
  }

  const arrowMap = {
    ArrowUp: { dx: 0, dy: -1 },
    ArrowDown: { dx: 0, dy: 1 },
    ArrowLeft: { dx: -1, dy: 0 },
    ArrowRight: { dx: 1, dy: 0 }
  };
  const dir = arrowMap[e.key];
  if (!dir) return;

  const pt = getHandlePointObj(selectedHandle);
  if (!isPointObj(pt)) return;

  e.preventDefault();
  const step = e.shiftKey ? 5 : 1;
  const nextPt = { x: pt.x + dir.dx * step, y: pt.y + dir.dy * step };
  if (updateHandlePosition(selectedHandle, nextPt)) {
    notifyDataChanged();
    refreshMeasurementUI();
    requestRender();
  }
}

/* ==========================================================================
   Step 2 우측 인스펙터: 6개 모형 뷰 + 파노라마 참고 뷰 연동 아코디언 렌더러
   ========================================================================== */
function renderCalibrationWarningBanner() {
  const view = getActiveView();
  if (!view || view.id === VIEW_IDS.PANORAMA || view.isPanorama || getViewMmPerPx(view.id)) {
    return '';
  }
  return `<p class="warn-banner">1단계에서 캘리브레이션을 완료하면 mm가 자동 계산됩니다. (현재 뷰: ${escapeHtml(view.label)})</p>`;
}

function renderKeySelectOptions(selected) {
  return (
    '<option value="">선택</option>' +
    OCCLUSION_KEYS.map(
      (k) => `<option value="${escapeHtml(k)}" ${selected === k ? 'selected' : ''}>${escapeHtml(k)}</option>`
    ).join('')
  );
}

function renderOcclusalBody(viewId, m) {
  const arch = viewId === VIEW_IDS.UPPER_OCCLUSAL ? 'upper' : 'lower';
  const subOpen = openSubSections[viewId] || { teeth: true, avail: false, arch: false };
  const subProg = getOcclusalSubProgress(m, arch);

  // (A) 치아 폭경
  const list = getTeethOrder(arch);
  const groups = ARCH_SUM_GROUPS[arch];
  const s66 = getToothGroupSumInfo(m, groups.g66);
  const s55 = getToothGroupSumInfo(m, groups.g55);
  const s33 = getToothGroupSumInfo(m, groups.g33);

  const teethRowsHtml = list
    .map((fdi) => {
      const item = m.teeth[fdi];
      const status = item?.status || (isPointObj(item?.p1) ? 'measured' : null);
      const isMissing = status === 'missing';
      const isUnerupted = status === 'unerupted';
      const isArmed = activeTool?.kind === 'tooth' && activeTool.fdi === fdi;

      let valueCell = '-';
      if (isMissing) valueCell = '<span class="status-badge status-neutral">결손</span>';
      else if (isUnerupted) valueCell = '<span class="status-badge status-pending">미맹출</span>';
      else if (isNum(item?.widthMm)) valueCell = `${item.widthMm.toFixed(2)} mm`;
      else if (isPointObj(item?.p1) && isPointObj(item?.p2)) valueCell = '좌표저장';

      return `
        <tr class="${isArmed ? 'row-highlight' : ''}">
          <td class="col-center mono">#${escapeHtml(fdi)}</td>
          <td class="mono">${valueCell}</td>
          <td class="col-center">
            <button type="button" class="btn btn-mini ${isArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-tooth="${escapeHtml(fdi)}" data-view="${viewId}">${isArmed ? '지정중' : '계측'}</button>
            <button type="button" class="btn btn-mini ${isMissing ? 'btn-mode-active' : 'btn-ghost'}" data-status-tooth="${escapeHtml(fdi)}" data-status="missing" data-view="${viewId}" title="결손 치아 표시">결손</button>
            <button type="button" class="btn btn-mini ${isUnerupted ? 'btn-mode-active' : 'btn-ghost'}" data-status-tooth="${escapeHtml(fdi)}" data-status="unerupted" data-view="${viewId}" title="미맹출 치아 표시">미맹출</button>
            <button type="button" class="btn btn-mini btn-ghost" data-del-tooth="${escapeHtml(fdi)}" ${item ? '' : 'disabled'}>×</button>
          </td>
        </tr>
      `;
    })
    .join('');

  // (B) 가용 공간 4분절
  const availBucket = m.availableSpace[arch] || {};
  const availSummaryText =
    subProg.availMmCount === 4
      ? `${subProg.availSum.toFixed(2)} mm`
      : subProg.availMmCount > 0
        ? `${subProg.availSum.toFixed(1)} mm (${subProg.availDone}/4)`
        : `${subProg.availDone}/4`;

  const availRowsHtml = AVAIL_SEGS.map((seg) => {
    const item = availBucket[seg];
    const isArmed = activeTool?.kind === 'avail' && activeTool.arch === arch && activeTool.seg === seg;
    const valStr = isNum(item?.lengthMm)
      ? `${item.lengthMm.toFixed(2)} mm`
      : isPointObj(item?.p1)
        ? '좌표저장'
        : '-';
    return `
      <tr class="${isArmed ? 'row-highlight' : ''}">
        <td class="col-center mono">${seg}</td>
        <td class="mono">${valStr}</td>
        <td class="col-center">
          <button type="button" class="btn btn-mini ${isArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-avail="${seg}" data-arch="${arch}" data-view="${viewId}">${isArmed ? '지정중' : '계측'}</button>
          <button type="button" class="btn btn-mini btn-ghost" data-del-avail="${seg}" data-arch="${arch}" ${item ? '' : 'disabled'}>삭제</button>
        </td>
      </tr>
    `;
  }).join('');

  // (C) 측방·악궁
  const archObj = m.arch[arch] || {};
  const archFields = [
    { key: 'width33', kind: 'arch', label: '견치간 폭경 (3-3, 2점)' },
    { key: 'width66', kind: 'arch', label: '대구치간 폭경 (6-6, 2점)' },
    { key: 'depth', kind: 'arch_depth', label: '악궁 깊이 (Depth, 3점)' }
  ];

  return `
    <div class="sub-accordion ${subOpen.teeth ? 'open' : ''}">
      <button type="button" class="sub-accordion-header" aria-expanded="${subOpen.teeth ? 'true' : 'false'}" data-toggle-sub="${viewId}:teeth">
        <span class="accordion-title-wrap">
          <span class="accordion-chevron">▸</span>
          <span>치아 폭경 (FDI)</span>
        </span>
        <span class="status-badge ${getProgressBadgeClass(subProg.teethDone, subProg.teethTotal)}">${subProg.teethDone}/${subProg.teethTotal}</span>
      </button>
      ${
        subOpen.teeth
          ? `
        <div class="sub-accordion-body">
          <label class="checkbox-row">
            <input type="checkbox" id="chk-auto-advance-tooth" ${autoAdvanceTooth ? 'checked' : ''}>
            <span>완료 시 다음 치아 · 가용 공간 자동 이동</span>
          </label>
          <div class="table-scroll" style="max-height:42vh; overflow-y:auto;">
            <table class="analysis-table">
              <thead>
                <tr><th>치아</th><th>폭경</th><th>작업</th></tr>
              </thead>
              <tbody>${teethRowsHtml}</tbody>
            </table>
          </div>
          <div class="metric-grid">
            <div class="metric-box">
              <span class="metric-label">6-6 합</span>
              <span class="metric-val">${escapeHtml(formatGroupSum(s66))}</span>
            </div>
            <div class="metric-box">
              <span class="metric-label">5-5 합</span>
              <span class="metric-val">${escapeHtml(formatGroupSum(s55))}</span>
            </div>
            <div class="metric-box">
              <span class="metric-label">3-3 합</span>
              <span class="metric-val">${escapeHtml(formatGroupSum(s33))}</span>
            </div>
          </div>
        </div>
      `
          : ''
      }
    </div>

    <div class="sub-accordion ${subOpen.avail ? 'open' : ''}">
      <button type="button" class="sub-accordion-header" aria-expanded="${subOpen.avail ? 'true' : 'false'}" data-toggle-sub="${viewId}:avail">
        <span class="accordion-title-wrap">
          <span class="accordion-chevron">▸</span>
          <span>가용 공간 4분절</span>
        </span>
        <span class="status-badge ${getProgressBadgeClass(subProg.availDone, 4)}">${escapeHtml(availSummaryText)}</span>
      </button>
      ${
        subOpen.avail
          ? `
        <div class="sub-accordion-body">
          <p class="helper-text">R53 → R21 → L12 → L35 순서로 각 분절의 양 끝 2점을 클릭하세요.</p>
          <div class="table-scroll">
            <table class="analysis-table">
              <thead>
                <tr><th>분절</th><th>길이</th><th>작업</th></tr>
              </thead>
              <tbody>
                ${availRowsHtml}
                <tr class="row-sub">
                  <td class="col-center"><strong>합계</strong></td>
                  <td class="mono"><strong>${subProg.availMmCount === 4 ? fmt(subProg.availSum, 2, ' mm') : `${subProg.availDone}/4 완료`}</strong></td>
                  <td class="col-center">-</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      `
          : ''
      }
    </div>

    <div class="sub-accordion ${subOpen.arch ? 'open' : ''}">
      <button type="button" class="sub-accordion-header" aria-expanded="${subOpen.arch ? 'true' : 'false'}" data-toggle-sub="${viewId}:arch">
        <span class="accordion-title-wrap">
          <span class="accordion-chevron">▸</span>
          <span>측방 · 악궁</span>
        </span>
        <span class="status-badge ${getProgressBadgeClass(subProg.archDone, 4)}">${subProg.archDone}/4</span>
      </button>
      ${
        subOpen.arch
          ? `
        <div class="sub-accordion-body">
          <p class="helper-text">악궁 깊이는 좌·우 제1대구치 근심면 2점 기준선 후 중절치 순측 중점 1점을 클릭합니다.</p>
          <div class="table-scroll">
            <table class="analysis-table">
              <thead>
                <tr><th class="col-left">항목</th><th>값</th><th>작업</th></tr>
              </thead>
              <tbody>
                ${archFields
                  .map((f) => {
                    const isArmed =
                      activeTool &&
                      activeTool.kind === f.kind &&
                      activeTool.arch === arch &&
                      activeTool.field === f.key;
                    const val = archObj[f.key];
                    const valStr = isNum(val?.mm)
                      ? `${val.mm.toFixed(2)} mm`
                      : isPointObj(val?.p1)
                        ? '좌표저장'
                        : '-';
                    return `
                      <tr class="${isArmed ? 'row-highlight' : ''}">
                        <td class="col-left">${f.label}</td>
                        <td class="mono">${valStr}</td>
                        <td class="col-center">
                          <button type="button" class="btn btn-mini ${isArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-arch="${f.key}" data-arch="${arch}" data-arch-kind="${f.kind}" data-view="${viewId}">${isArmed ? '지정중' : '계측'}</button>
                        </td>
                      </tr>
                    `;
                  })
                  .join('')}
              </tbody>
            </table>
          </div>
          <div class="form-row">
            <span class="field-label">악궁 형태</span>
            <div class="segmented-control">
              ${ARCH_FORMS.map(
                (form) =>
                  `<button type="button" class="seg-btn ${archObj.form === form ? 'active' : ''}" data-set-arch-form="${form}" data-arch="${arch}">${form}</button>`
              ).join('')}
            </div>
          </div>
        </div>
      `
          : ''
      }
    </div>
  `;
}

function renderFrontalBody(m) {
  const occ = m.occlusion || {};
  const ob = occ.overbite || {};
  const ml = occ.midline || {};
  const mlDir = normalizeMidlineDirection(ml.direction);
  const mlSev = getMidlineSeverity(ml);
  const obArmed = activeTool?.kind === 'occ' && activeTool.field === 'overbite';
  const mlArmed = activeTool?.kind === 'occ' && activeTool.field === 'midline';

  return `
    <div class="preprocess-subpanel">
      <div class="form-row">
        <span class="field-label">Overbite (수직거리 |dy|): <strong class="mono">${fmt(ob.mm, 2, ' mm')}</strong></span>
        <button type="button" class="btn btn-mini ${obArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-occ="overbite" data-view="${VIEW_IDS.FRONTAL}">${obArmed ? '지정중' : '계측'}</button>
      </div>
      <div class="form-row">
        <label class="field-label" for="input-ob-manual">수동 입력 (개방교합 음수 허용)</label>
        <input type="number" id="input-ob-manual" class="meta-input" style="width:76px; text-align:right;" step="0.1" placeholder="mm" value="${isNum(ob.manualMm) ? escapeHtml(String(ob.manualMm)) : ''}">
      </div>
    </div>

    <div class="preprocess-subpanel">
      <div class="form-row">
        <span class="field-label">중심선 편위 (상악 기준 → 하악 편위): <span class="midline-val-badge ${mlSev.badgeClass}" data-midline-badge>${escapeHtml(mlSev.text)}</span></span>
        <button type="button" class="btn btn-mini ${mlArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-occ="midline" data-view="${VIEW_IDS.FRONTAL}">${mlArmed ? '지정중' : '계측'}</button>
      </div>
      <div class="form-row">
        <div class="segmented-control">
          ${MIDLINE_DIRS.map(
            (dir) =>
              `<button type="button" class="seg-btn ${mlDir === dir ? 'active' : ''}" data-set-ml-dir="${escapeHtml(dir)}">${escapeHtml(dir)}</button>`
          ).join('')}
        </div>
        <input type="number" id="input-ml-manual" class="meta-input" style="width:68px; text-align:right;" step="0.1" min="0" placeholder="mm" value="${isNum(ml.manualMm) ? escapeHtml(String(ml.manualMm)) : ''}">
      </div>
    </div>
  `;
}

function renderBuccalBody(viewId, m) {
  const isRight = viewId === VIEW_IDS.RIGHT_BUCCAL;
  const sideLabel = isRight ? '우' : '좌';
  const occ = m.occlusion || {};
  const oj = occ.overjet || {};

  const molarVal = isRight ? occ.keyRight : occ.keyLeft;
  const canineVal = isRight ? occ.canineKeyRight : occ.canineKeyLeft;
  const molarField = isRight ? 'keyRight' : 'keyLeft';
  const canineField = isRight ? 'canineKeyRight' : 'canineKeyLeft';

  const hasOjCanvas = isPointObj(oj.p1) && isPointObj(oj.p2);
  const ojSourceViewId = oj.viewId || null;
  const measuredOnOtherSide = hasOjCanvas && ojSourceViewId && ojSourceViewId !== viewId;
  const otherSideName = ojSourceViewId === VIEW_IDS.RIGHT_BUCCAL ? '우측 측면' : '좌측 측면';
  const ojArmed = activeTool?.kind === 'occ' && activeTool.field === 'overjet' && activeTool.viewId === viewId;

  const ojValueText = isNum(oj.mm)
    ? `${oj.mm.toFixed(2)} mm`
    : hasOjCanvas
      ? '좌표저장 (미보정)'
      : '-';

  return `
    <div class="preprocess-subpanel">
      <div class="form-row">
        <label class="field-label" for="sel-molar-key-${sideLabel}">대구치 Key (${sideLabel})</label>
        <select id="sel-molar-key-${sideLabel}" class="field-select" data-occ-key-field="${molarField}">
          ${renderKeySelectOptions(molarVal)}
        </select>
      </div>
      <div class="form-row">
        <label class="field-label" for="sel-canine-key-${sideLabel}">견치 Key (${sideLabel})</label>
        <select id="sel-canine-key-${sideLabel}" class="field-select" data-occ-key-field="${canineField}">
          ${renderKeySelectOptions(canineVal)}
        </select>
      </div>
    </div>

    <div class="preprocess-subpanel">
      <div class="form-row">
        <span class="field-label">Overjet (공유, 수평 |dx|): <strong class="mono">${escapeHtml(ojValueText)}</strong></span>
        <button type="button" class="btn btn-mini ${ojArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-occ="overjet" data-view="${viewId}">${ojArmed ? '지정중' : measuredOnOtherSide ? '현재 뷰에서 재계측' : '계측'}</button>
      </div>
      ${
        measuredOnOtherSide
          ? `<p class="shared-source-note">${escapeHtml(otherSideName)}에서 계측됨: <strong class="mono">${escapeHtml(ojValueText)}</strong> (좌·우 측면 공유)</p>`
          : ''
      }
      <div class="form-row">
        <label class="field-label" for="input-oj-manual">수동 입력 (반대교합 음수 허용)</label>
        <input type="number" id="input-oj-manual" class="meta-input" style="width:76px; text-align:right;" step="0.1" placeholder="mm" value="${isNum(oj.manualMm) ? escapeHtml(String(oj.manualMm)) : ''}">
      </div>
    </div>
  `;
}

function renderCosBody(m) {
  const cos = m.cos || {};
  const cosRArmed = activeTool?.kind === 'cos' && activeTool.side === 'right';
  const cosLArmed = activeTool?.kind === 'cos' && activeTool.side === 'left';
  const hasR = isNum(cos.right?.depthMm);
  const hasL = isNum(cos.left?.depthMm);
  const isUnilateral = (hasR && !hasL) || (!hasR && hasL);

  return `
    <div class="preprocess-subpanel">
      <div class="form-row">
        <span class="field-label">자동 산출 COS</span>
        <span class="status-badge ${isNum(cos.calculatedCosMm) ? 'status-ok' : 'status-pending'}">${fmt(cos.calculatedCosMm, 2, ' mm')}${isUnilateral ? ' (단측 참고)' : ''}</span>
      </div>
      <p class="helper-text">교합평면 기준선 2점 클릭 후 최심 소구치 협측 교두정 1점을 클릭하세요. (양측: (R+L)/2 + 0.5 mm · 단측: 깊이 + 0.5 mm)</p>
      <div class="button-row">
        <button type="button" class="btn btn-flex ${cosRArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-cos="right">우측 COS (${fmt(cos.right?.depthMm, 2)})</button>
        <button type="button" class="btn btn-flex ${cosLArmed ? 'btn-mode-active' : 'btn-secondary'}" data-arm-cos="left">좌측 COS (${fmt(cos.left?.depthMm, 2)})</button>
      </div>
    </div>
  `;
}

function renderPanoramaReferenceBody() {
  return `<div class="notice-box">참고용 파노라마 영상 뷰입니다. 혼합치열 방사선 비례 계측은 사용하지 않으며, 1단계에서 자르기·익명화 및 영상 확인 용도로 활용할 수 있습니다.</div>`;
}

function renderNextViewFooter(viewId, m) {
  const state = getState();
  const order = getViewOrder();
  const idx = order.indexOf(viewId);
  const ready = isViewReadyForNext(viewId, m);
  const nextHighlightCls = ready ? 'btn-primary btn-next-highlight' : 'btn-secondary';
  const step3HighlightCls = ready ? 'btn-primary btn-next-highlight' : 'btn-primary';

  if (viewId === VIEW_IDS.LOWER_COS) {
    const hasPano = Boolean(state.views?.[VIEW_IDS.PANORAMA]);
    if (hasPano) {
      return `
        <div class="next-view-footer button-row">
          <button type="button" class="btn btn-secondary btn-flex" data-jump-view="${VIEW_IDS.PANORAMA}">파노라마 (참고)</button>
          <button type="button" class="btn ${step3HighlightCls} btn-flex" data-goto-step3="true" data-next-view-btn>3단계 분석·리포트로 이동 →</button>
        </div>
      `;
    }
    return `
      <div class="next-view-footer">
        <button type="button" class="btn ${step3HighlightCls} btn-full" data-goto-step3="true" data-next-view-btn>3단계 분석·리포트로 이동 →</button>
      </div>
    `;
  }

  if (viewId === VIEW_IDS.PANORAMA) {
    return `
      <div class="next-view-footer">
        <button type="button" class="btn btn-primary btn-full" data-goto-step3="true">3단계 분석·리포트로 이동 →</button>
      </div>
    `;
  }

  const nextViewId = idx >= 0 && idx + 1 < order.length ? order[idx + 1] : null;
  if (!nextViewId) {
    return `
      <div class="next-view-footer">
        <button type="button" class="btn ${step3HighlightCls} btn-full" data-goto-step3="true" data-next-view-btn>3단계 분석·리포트로 이동 →</button>
      </div>
    `;
  }

  const nextLabel = state.views[nextViewId]?.label || nextViewId;
  return `
    <div class="next-view-footer">
      <button type="button" class="btn ${nextHighlightCls} btn-full" data-jump-view="${escapeHtml(nextViewId)}" data-next-view-btn>다음 뷰로 이동: ${escapeHtml(nextLabel)} →</button>
    </div>
  `;
}

function renderViewAccordionBody(viewId, m) {
  let contentHtml = '';
  if (viewId === VIEW_IDS.UPPER_OCCLUSAL || viewId === VIEW_IDS.LOWER_OCCLUSAL) {
    contentHtml = renderOcclusalBody(viewId, m);
  } else if (viewId === VIEW_IDS.FRONTAL) {
    contentHtml = renderFrontalBody(m);
  } else if (viewId === VIEW_IDS.RIGHT_BUCCAL || viewId === VIEW_IDS.LEFT_BUCCAL) {
    contentHtml = renderBuccalBody(viewId, m);
  } else if (viewId === VIEW_IDS.LOWER_COS) {
    contentHtml = renderCosBody(m);
  } else if (viewId === VIEW_IDS.PANORAMA) {
    contentHtml = renderPanoramaReferenceBody();
  }
  return `${contentHtml}${renderNextViewFooter(viewId, m)}`;
}

/* ==========================================================================
   Step 2 전체 UI 렌더링 및 스크롤 복원 / 활성 치아 자동 중앙 스크롤
   ========================================================================== */
export function refreshMeasurementUI() {
  const mount = document.getElementById('step2-mount');
  if (!mount) return;
  mount.className = 'analysis-mount';

  const state = getState();
  const m = ensureMeasurementBuckets();
  const order = getViewOrder();
  const activeViewId = state.activeViewId;
  const isMixed = state.student?.dentitionType === 'mixed';
  lastDentitionType = state.student?.dentitionType || 'permanent';

  const isSameViewRerender = lastRenderedViewId === activeViewId && !pendingScrollToActiveAccordion;
  lastRenderedViewId = activeViewId;

  // 스크롤 위치 저장 (동일 뷰 재렌더링 시 복원)
  const inspectorPane = document.getElementById('inspector-pane');
  const prevPaneScroll = inspectorPane ? inspectorPane.scrollTop : 0;
  const prevTableScrolls = Array.from(mount.querySelectorAll('.table-scroll')).map((el) => el.scrollTop);

  const summary = getRequiredViewsSummary(m);
  const summaryBadgeClass = getProgressBadgeClass(summary.completedViews, summary.totalViews);

  const accordionItemsHtml = order
    .map((vid, idx) => {
      const view = state.views[vid];
      if (!view) return '';
      const isExpanded = vid === activeViewId;
      const isPanorama = vid === VIEW_IDS.PANORAMA || Boolean(view.isPanorama);
      const prog = getViewProgress(vid, m);
      const progClass = getProgressBadgeClass(prog.done, prog.total);
      const isOptionalCos = vid === VIEW_IDS.LOWER_COS && isMixed;
      const missingImageBadge = !view.image
        ? '<span class="status-badge status-active-warn">미로드</span>'
        : '';
      const optionalBadge = isOptionalCos
        ? '<span class="status-badge status-neutral">선택</span>'
        : '';
      const progressBadgeHtml = isPanorama
        ? '<span class="status-badge status-neutral">참고용</span>'
        : `<span class="status-badge ${progClass}" data-view-progress-badge="${escapeHtml(vid)}">${prog.done}/${prog.total}</span>`;

      return `
        <section class="view-accordion-item ${isExpanded ? 'active' : ''}" data-accordion-view="${escapeHtml(vid)}">
          <button type="button" class="view-accordion-header" aria-expanded="${isExpanded ? 'true' : 'false'}" data-select-accordion-view="${escapeHtml(vid)}">
            <span class="accordion-title-wrap">
              <span class="accordion-chevron">▸</span>
              <span class="view-accordion-title">${idx + 1}. ${escapeHtml(view.label)}</span>
            </span>
            <span class="view-accordion-badges">
              ${optionalBadge}
              ${missingImageBadge}
              ${progressBadgeHtml}
            </span>
          </button>
          ${isExpanded ? `<div class="view-accordion-body">${renderViewAccordionBody(vid, m)}</div>` : ''}
        </section>
      `;
    })
    .join('');

  mount.innerHTML = `
    <div class="meas-summary-bar">
      <span class="status-badge ${summaryBadgeClass}" data-meas-summary-views>필수 뷰 완료 ${summary.completedViews}/${summary.totalViews}</span>
      <span class="helper-text mono" data-meas-summary-items>항목 ${summary.doneItems}/${summary.totalItems}</span>
    </div>
    ${renderCalibrationWarningBanner()}
    ${
      activeTool
        ? `<div class="button-row"><button type="button" id="btn-disarm-meas" class="btn btn-mode-active btn-full">계측 지정 취소 (Esc)</button></div>`
        : ''
    }
    <div class="view-accordion-list">${accordionItemsHtml}</div>
    <p class="helper-text" style="margin-top:2px;">팁: 완성된 점 드래그·방향키(Shift=5px) 미세이동 / Alt+클릭·Delete·더블클릭 삭제</p>
  `;

  bindMeasurementUIEvents(mount);

  // 스크롤 복원 또는 새 뷰 전환 시 활성 아코디언 헤더로 자연스럽게 이동
  if (pendingScrollToActiveAccordion) {
    pendingScrollToActiveAccordion = false;
    const activeItem = mount.querySelector('.view-accordion-item.active');
    if (activeItem) {
      activeItem.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  } else if (isSameViewRerender) {
    if (inspectorPane) {
      inspectorPane.scrollTop = prevPaneScroll;
    }
    if (activeTool?.kind !== 'tooth') {
      const newTableScrolls = mount.querySelectorAll('.table-scroll');
      newTableScrolls.forEach((el, idx) => {
        if (idx < prevTableScrolls.length) {
          el.scrollTop = prevTableScrolls[idx];
        }
      });
    }
  }

  // 치아 폭경 계측 중일 때는 현재 하이라이트된 치아 행이 테이블 중앙에 오도록 자동 스크롤
  if (activeTool?.kind === 'tooth') {
    const highlightedRow = mount.querySelector('.table-scroll tr.row-highlight');
    const tableScroll = highlightedRow ? highlightedRow.closest('.table-scroll') : null;
    if (highlightedRow && tableScroll) {
      const targetTop =
        highlightedRow.offsetTop - tableScroll.clientHeight / 2 + highlightedRow.offsetHeight / 2;
      tableScroll.scrollTop = Math.max(0, targetTop);
    }
  }
}

/* ==========================================================================
   Step 2 UI 이벤트 바인딩
   ========================================================================== */
function bindMeasurementUIEvents(mount) {
  const state = getState();
  const m = ensureMeasurementBuckets();

  // 도구 취소
  mount.querySelector('#btn-disarm-meas')?.addEventListener('click', disarmTool);

  // 뷰 아코디언 헤더 클릭 → 양방향 동기화 (접힌 다른 뷰 클릭 시 좌측 뷰 전환)
  mount.querySelectorAll('[data-select-accordion-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetViewId = btn.dataset.selectAccordionView;
      if (!targetViewId || targetViewId === state.activeViewId) return;
      disarmTool();
      pendingScrollToActiveAccordion = true;
      setActiveView(targetViewId);
    });
  });

  // 교합면 내부 소섹션 아코디언 토글
  mount.querySelectorAll('[data-toggle-sub]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [vid, subKey] = btn.dataset.toggleSub.split(':');
      if (!openSubSections[vid]) {
        openSubSections[vid] = { teeth: true, avail: false, arch: false };
      }
      openSubSections[vid][subKey] = !openSubSections[vid][subKey];
      refreshMeasurementUI();
    });
  });

  // 치아 자동 이동 체크박스
  mount.querySelector('#chk-auto-advance-tooth')?.addEventListener('change', (e) => {
    autoAdvanceTooth = e.target.checked;
  });

  // 치아 폭경 계측 / 결손·미맹출 / 삭제
  mount.querySelectorAll('[data-arm-tooth]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fdi = btn.dataset.armTooth;
      if (activeTool?.kind === 'tooth' && activeTool.fdi === fdi) {
        disarmTool();
      } else {
        armTool({ kind: 'tooth', fdi, viewId: btn.dataset.view, p1: null });
      }
    });
  });

  mount.querySelectorAll('[data-status-tooth]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fdi = btn.dataset.statusTooth;
      const nextStatus = btn.dataset.status;
      const viewId = btn.dataset.view || getViewIdForTooth(fdi);
      const arch = viewId === VIEW_IDS.UPPER_OCCLUSAL ? 'upper' : 'lower';
      const cur = m.teeth[fdi];
      const wasSameStatus = Boolean(cur && cur.status === nextStatus);

      if (wasSameStatus) {
        delete m.teeth[fdi];
      } else {
        m.teeth[fdi] = {
          viewId,
          p1: null,
          p2: null,
          widthMm: null,
          status: nextStatus,
          autoMixedDefault: false
        };
      }
      if (selectedHandle && selectedHandle.itemId === `tooth:${fdi}`) {
        selectedHandle = null;
      }

      notifyDataChanged();

      if (!wasSameStatus && tryAutoTransitionToAvailableSpace(arch, viewId)) {
        return;
      }

      refreshMeasurementUI();
      requestRender();
    });
  });

  mount.querySelectorAll('[data-del-tooth]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fdi = btn.dataset.delTooth;
      delete m.teeth[fdi];
      if (selectedHandle && selectedHandle.itemId === `tooth:${fdi}`) {
        selectedHandle = null;
      }
      notifyDataChanged();
      refreshMeasurementUI();
      requestRender();
    });
  });

  // 가용 공간 4분절
  mount.querySelectorAll('[data-arm-avail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const seg = btn.dataset.armAvail;
      const arch = btn.dataset.arch;
      if (activeTool?.kind === 'avail' && activeTool.arch === arch && activeTool.seg === seg) {
        disarmTool();
      } else {
        armTool({ kind: 'avail', arch, seg, viewId: btn.dataset.view, p1: null });
      }
    });
  });

  mount.querySelectorAll('[data-del-avail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const seg = btn.dataset.delAvail;
      const arch = btn.dataset.arch;
      delete m.availableSpace[arch][seg];
      if (selectedHandle && selectedHandle.itemId === `avail:${arch}:${seg}`) {
        selectedHandle = null;
      }
      notifyDataChanged();
      refreshMeasurementUI();
      requestRender();
    });
  });

  // 측방 · 악궁
  mount.querySelectorAll('[data-arm-arch]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const field = btn.dataset.armArch;
      const arch = btn.dataset.arch;
      const kind = btn.dataset.archKind || 'arch';
      if (activeTool?.kind === kind && activeTool.arch === arch && activeTool.field === field) {
        disarmTool();
      } else {
        armTool({ kind, arch, field, viewId: btn.dataset.view, p1: null, p2: null });
      }
    });
  });

  mount.querySelectorAll('[data-set-arch-form]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const arch = btn.dataset.arch;
      m.arch[arch].form = btn.dataset.setArchForm;
      notifyDataChanged();
      refreshMeasurementUI();
    });
  });

  // 교합 (Overbite / Overjet / Midline)
  mount.querySelectorAll('[data-arm-occ]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const field = btn.dataset.armOcc;
      const viewId = btn.dataset.view;
      if (activeTool?.kind === 'occ' && activeTool.field === field && activeTool.viewId === viewId) {
        disarmTool();
      } else {
        armTool({ kind: 'occ', field, viewId, p1: null });
      }
    });
  });

  const bindManualOcclusionInput = (selector, field) => {
    mount.querySelector(selector)?.addEventListener('input', (e) => {
      if (!m.occlusion[field] || typeof m.occlusion[field] !== 'object') {
        m.occlusion[field] = {};
      }
      m.occlusion[field].manualMm = toNum(e.target.value);
      if (field === 'midline') {
        updateMidlineBadgeInPlace();
        requestRender();
      }
      updateSummaryAndProgressBadgesInPlace();
      notifyDataChanged();
    });
  };
  bindManualOcclusionInput('#input-ob-manual', 'overbite');
  bindManualOcclusionInput('#input-oj-manual', 'overjet');
  bindManualOcclusionInput('#input-ml-manual', 'midline');

  mount.querySelectorAll('[data-set-ml-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!m.occlusion.midline || typeof m.occlusion.midline !== 'object') {
        m.occlusion.midline = {};
      }
      m.occlusion.midline.direction = btn.dataset.setMlDir;
      notifyDataChanged();
      refreshMeasurementUI();
      requestRender();
    });
  });

  // 측면 구치/견치 Key 드롭다운
  mount.querySelectorAll('[data-occ-key-field]').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const field = sel.dataset.occKeyField;
      m.occlusion[field] = e.target.value;
      updateSummaryAndProgressBadgesInPlace();
      notifyDataChanged();
    });
  });

  // 하악 측면 COS
  mount.querySelectorAll('[data-arm-cos]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const side = btn.dataset.armCos;
      if (activeTool?.kind === 'cos' && activeTool.side === side) {
        disarmTool();
      } else {
        armTool({ kind: 'cos', side, viewId: VIEW_IDS.LOWER_COS, p1: null, p2: null });
      }
    });
  });

  // 순차 이동 푸터: 다음 뷰 이동 / 3단계 이동
  mount.querySelectorAll('[data-jump-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetViewId = btn.dataset.jumpView;
      if (!targetViewId) return;
      disarmTool();
      pendingScrollToActiveAccordion = true;
      setActiveView(targetViewId);
    });
  });

  mount.querySelectorAll('[data-goto-step3]').forEach((btn) => {
    btn.addEventListener('click', () => {
      disarmTool();
      document.querySelector('#step-bar .step-btn[data-step="3"]')?.click();
    });
  });
}

/* ==========================================================================
   초기화
   ========================================================================== */
export function initMeasurement() {
  const state = getState();
  ensureMeasurementBuckets();

  const initialDentition = state.student?.dentitionType || 'permanent';
  if (initialDentition === 'mixed') {
    syncMixedDentitionDefaults(null, 'mixed');
  }
  lastDentitionType = initialDentition;

  state.hooks.renderMeasurements = renderMeasurementsOnCanvas;
  state.hooks.refreshMeasurement = refreshMeasurementUI;

  state.hooks.onStepChange.push((step) => {
    if (step !== 2) {
      if (activeTool) disarmTool();
      draggingHandle = null;
      selectedHandle = null;
    } else {
      pendingScrollToActiveAccordion = true;
      refreshMeasurementUI();
    }
  });

  state.hooks.onViewChange.push((viewId) => {
    if (selectedHandle && selectedHandle.viewId !== viewId) {
      selectedHandle = null;
    }
    if (state.activeStep !== 2) return;

    if (!isInternalViewSwitch) {
      pendingScrollToActiveAccordion = true;
      if (activeTool) {
        disarmTool();
        return;
      }
      refreshMeasurementUI();
    }
  });

  state.hooks.onDataChange.push(() => {
    const curDentition = state.student?.dentitionType || 'permanent';
    if (curDentition !== lastDentitionType) {
      const prevDentition = lastDentitionType;
      lastDentitionType = curDentition;
      const changed = syncMixedDentitionDefaults(prevDentition, curDentition);
      if (changed) {
        requestRender();
      }
      if (state.activeStep === 2) {
        refreshMeasurementUI();
      }
    }
  });

  const canvas = getCanvasElement();
  if (canvas) {
    canvas.addEventListener('mousedown', handleCanvasMouseDown);
    canvas.addEventListener('dblclick', handleCanvasDblClick);
  }
  window.addEventListener('mousemove', handleWindowMouseMove);
  window.addEventListener('mouseup', handleWindowMouseUp);
  window.addEventListener('keydown', handleWindowKeyDown);

  refreshMeasurementUI();
}