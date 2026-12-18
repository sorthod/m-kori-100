export const VIEW_IDS = Object.freeze({
  UPPER_OCCLUSAL: 'upper_occlusal',
  LOWER_OCCLUSAL: 'lower_occlusal',
  FRONTAL: 'frontal',
  RIGHT_BUCCAL: 'right_buccal',
  LEFT_BUCCAL: 'left_buccal',
  LOWER_COS: 'lower_cos',
  PANORAMA: 'panorama'
});

/* ==========================================================================
   수치 · 문자열 · 파일명 헬퍼
   ========================================================================== */
export function isNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function toNum(v) {
  if (typeof v === 'number') {
    return Number.isFinite(v) ? v : null;
  }
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function fmt(val, digits = 2, suffix = '') {
  const n = toNum(val);
  if (n === null) return '-';
  return `${n.toFixed(digits)}${suffix}`;
}

export function fmtSigned(val, digits = 2, suffix = '') {
  const n = toNum(val);
  if (n === null) return '-';
  const sign = n >= 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}${suffix}`;
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

export function sanitizeFilenamePart(str, fallback = 'Case_01') {
  const cleaned = String(str ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9가-힣_-]/g, '');
  return cleaned || fallback;
}

/* ==========================================================================
   2D 기하 헬퍼
   ========================================================================== */
export function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function pointToSegmentDist(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return dist2D(p, a);
  const t = clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq, 0, 1);
  return dist2D(p, { x: a.x + t * dx, y: a.y + t * dy });
}

export function projectPointToLine(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    return {
      x: a.x,
      y: a.y,
      t: 0,
      dist: dist2D(p, a)
    };
  }
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
  const x = a.x + t * dx;
  const y = a.y + t * dy;
  return {
    x,
    y,
    t,
    dist: Math.hypot(p.x - x, p.y - y)
  };
}

/* ==========================================================================
   치아 FDI ↔ 뷰 ID 통합 판별 헬퍼
   ========================================================================== */
export function isUpperToothFdi(key) {
  const s = String(key ?? '').trim();
  return /^[1256]\d$/.test(s) || /^u/i.test(s);
}

export function isLowerToothFdi(key) {
  const s = String(key ?? '').trim();
  return /^[3478]\d$/.test(s) || /^l/i.test(s);
}

export function getViewIdForTooth(fdi) {
  if (isUpperToothFdi(fdi)) return VIEW_IDS.UPPER_OCCLUSAL;
  if (isLowerToothFdi(fdi)) return VIEW_IDS.LOWER_OCCLUSAL;
  return null;
}

/* ==========================================================================
   .model_edu 이미지 내장 압축 · 원본 해상도 복원 헬퍼 (좌표 오차 0% 보장)
   ========================================================================== */
export function compressCanvasToJpegBase64(sourceCanvas, maxSide = 1800, quality = 0.80) {
  if (!sourceCanvas || !sourceCanvas.width || !sourceCanvas.height) {
    return null;
  }

  const originalWidth = sourceCanvas.width;
  const originalHeight = sourceCanvas.height;
  const longest = Math.max(originalWidth, originalHeight);
  const scale = longest > maxSide ? maxSide / longest : 1;

  const width = Math.max(1, Math.round(originalWidth * scale));
  const height = Math.max(1, Math.round(originalHeight * scale));

  let targetCanvas = sourceCanvas;
  if (width !== originalWidth || height !== originalHeight) {
    const resized = document.createElement('canvas');
    resized.width = width;
    resized.height = height;
    const rCtx = resized.getContext('2d');
    rCtx.imageSmoothingEnabled = true;
    rCtx.imageSmoothingQuality = 'high';
    rCtx.drawImage(sourceCanvas, 0, 0, width, height);
    targetCanvas = resized;
  }

  const mimeType = 'image/jpeg';
  const dataUrl = targetCanvas.toDataURL(mimeType, clamp(quality, 0.1, 1.0));
  const prefix = `data:${mimeType};base64,`;
  const base64 = dataUrl.startsWith(prefix) ? dataUrl.slice(prefix.length) : dataUrl;

  return {
    originalWidth,
    originalHeight,
    width,
    height,
    mimeType,
    base64
  };
}

export function decodeBase64ToOriginalCanvas(base64, origW, origH) {
  return new Promise((resolve, reject) => {
    if (!base64 || typeof base64 !== 'string') {
      reject(new Error('유효하지 않은 이미지 Base64 데이터입니다.'));
      return;
    }

    const src = base64.startsWith('data:')
      ? base64
      : `data:image/jpeg;base64,${base64}`;

    const img = new Image();
    img.onload = () => {
      const targetW =
        isNum(origW) && origW > 0 ? Math.round(origW) : img.naturalWidth || img.width;
      const targetH =
        isNum(origH) && origH > 0 ? Math.round(origH) : img.naturalHeight || img.height;

      if (!targetW || !targetH) {
        reject(new Error('복원할 이미지의 크기가 유효하지 않습니다.'));
        return;
      }

      const canvas = document.createElement('canvas');
      canvas.width = targetW;
      canvas.height = targetH;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, targetW, targetH);
      resolve(canvas);
    };

    img.onerror = () => {
      reject(new Error('내장된 이미지 디코딩에 실패했습니다.'));
    };

    img.src = src;
  });
}

/* ==========================================================================
   통합 다운로드 헬퍼 (Blob / JSON / Canvas PNG)
   ========================================================================== */
export function downloadBlob(blob, filename) {
  if (!blob) return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);
}

export function downloadJson(obj, filename) {
  const jsonText = JSON.stringify(obj, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
  downloadBlob(blob, filename);
}

export function downloadCanvasPng(canvas, filename) {
  return new Promise((resolve) => {
    if (!canvas) {
      resolve(false);
      return;
    }

    if (typeof canvas.toBlob === 'function') {
      canvas.toBlob((blob) => {
        if (blob) {
          downloadBlob(blob, filename);
          resolve(true);
          return;
        }
        try {
          const dataUrl = canvas.toDataURL('image/png');
          const a = document.createElement('a');
          a.href = dataUrl;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          resolve(true);
        } catch (err) {
          console.error('[m-kori-100] PNG 저장 실패:', err);
          resolve(false);
        }
      }, 'image/png');
      return;
    }

    try {
      const dataUrl = canvas.toDataURL('image/png');
      const a = document.createElement('a');
      a.href = dataUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      resolve(true);
    } catch (err) {
      console.error('[m-kori-100] PNG 저장 실패:', err);
      resolve(false);
    }
  });
}