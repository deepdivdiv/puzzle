// 직소 조각 모양 만들기 — 같은 seed면 모든 사람에게 같은 모양이 나와요.

export function mulberry32(seed) {
  let a = seed | 0;
  return function () {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 조각 사이 경계선마다 볼록/오목 방향과 약간의 흔들림을 정해 둬요.
export function buildEdges(cols, rows, seed) {
  const rnd = mulberry32(seed);
  const j = () => (rnd() * 2 - 1) * 0.04;
  const mk = () => ({
    t: 0.085 + rnd() * 0.025,
    a: j(), b: j(), c: j(), d: j(), e: j(),
    f: rnd() < 0.5 ? 1 : -1,
  });
  const h = [];
  const v = [];
  for (let r = 0; r < rows - 1; r++) { h[r] = []; for (let c = 0; c < cols; c++) h[r][c] = mk(); }
  for (let r = 0; r < rows; r++) { v[r] = []; for (let c = 0; c < cols - 1; c++) v[r][c] = mk(); }
  return { h, v };
}

// 길이 1짜리 선 위에 튀어나온 꼭지 하나 (베지어 곡선 3개 = 점 10개)
function edgeUV({ t, a, b, c, d, e, f }) {
  return [
    [0, 0], [0.2, a], [0.5 + b + d, -t + c],
    [0.5 - t + b, t + c], [0.5 - 2 * t + b - d, 3 * t + c], [0.5 + 2 * t + b - d, 3 * t + c],
    [0.5 + t + b, t + c], [0.5 + b + d, -t + c], [0.8, e],
    [1, 0],
  ].map(([u, w]) => [u, w * f]);
}
const hPts = (e, x, y, len) => edgeUV(e).map(([u, w]) => [x + u * len, y + w * len]);
const vPts = (e, x, y, len) => edgeUV(e).map(([u, w]) => [x + w * len, y + u * len]);

// 조각 외곽선 (조각 캔버스 기준 좌표)
export function piecePath(r, c, pw, ph, pad, E, cols, rows) {
  const offX = c * pw - pad;
  const offY = r * ph - pad;
  const x0 = c * pw, y0 = r * ph, x1 = x0 + pw, y1 = y0 + ph;
  const P = new Path2D();
  const curve = (pts) => {
    for (let k = 1; k < pts.length; k += 3) {
      P.bezierCurveTo(
        pts[k][0] - offX, pts[k][1] - offY,
        pts[k + 1][0] - offX, pts[k + 1][1] - offY,
        pts[k + 2][0] - offX, pts[k + 2][1] - offY,
      );
    }
  };
  P.moveTo(x0 - offX, y0 - offY);
  if (r === 0) P.lineTo(x1 - offX, y0 - offY); else curve(hPts(E.h[r - 1][c], x0, y0, pw));
  if (c === cols - 1) P.lineTo(x1 - offX, y1 - offY); else curve(vPts(E.v[r][c], x1, y0, ph));
  if (r === rows - 1) P.lineTo(x0 - offX, y1 - offY); else curve(hPts(E.h[r][c], x0, y1, pw).reverse());
  if (c !== 0) curve(vPts(E.v[r][c - 1], x0, y0, ph).reverse());
  P.closePath();
  return P;
}

// 판 위에 깔리는 퍼즐 선 전체 (판 기준 좌표)
export function boardLinesPath(cols, rows, pw, ph, E) {
  const P = new Path2D();
  const curve = (pts) => {
    P.moveTo(pts[0][0], pts[0][1]);
    for (let k = 1; k < pts.length; k += 3) {
      P.bezierCurveTo(pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], pts[k + 2][0], pts[k + 2][1]);
    }
  };
  for (let r = 0; r < rows - 1; r++) for (let c = 0; c < cols; c++) curve(hPts(E.h[r][c], c * pw, (r + 1) * ph, pw));
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols - 1; c++) curve(vPts(E.v[r][c], (c + 1) * pw, r * ph, ph));
  return P;
}

// 조각 하나를 미리 그려 둔 캔버스
export function renderPiece(img, path, r, c, pw, ph, pad, W, H) {
  const cv = document.createElement('canvas');
  cv.width = Math.ceil(pw + pad * 2);
  cv.height = Math.ceil(ph + pad * 2);
  const g = cv.getContext('2d');
  g.save();
  g.clip(path);
  g.drawImage(img, -(c * pw - pad), -(r * ph - pad), W, H);
  // 살짝 입체감: 왼쪽 위 밝게, 오른쪽 아래 어둡게
  g.lineWidth = 3;
  g.save(); g.translate(1.2, 1.2); g.strokeStyle = 'rgba(255,255,255,0.30)'; g.stroke(path); g.restore();
  g.save(); g.translate(-1.2, -1.2); g.strokeStyle = 'rgba(0,0,0,0.30)'; g.stroke(path); g.restore();
  g.restore();
  g.lineWidth = 1;
  g.strokeStyle = 'rgba(0,0,0,0.45)';
  g.stroke(path);
  return cv;
}
