// AI로 옷 만들기: 마스크 생성 → PixelLab inpaint (Vercel 중계) → 옷만 추출
import { store } from "./util.js";

const TOKEN_KEY = "pixelcloset.v1.pixellab";
const ENDPOINT = "api/pixellab";

export const aiToken = {
  get: () => store.get(TOKEN_KEY, ""),
  set: (t) => store.set(TOKEN_KEY, (t || "").trim()),
};

// ---------------------------------------------------------------- masks
function silhouette(bodyCanvas) {
  const { width: W, height: H } = bodyCanvas;
  const d = bodyCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const m = new Uint8Array(W * H);
  let x0 = W, x1 = -1;
  for (let i = 0; i < W * H; i++) {
    if (d[i * 4 + 3]) {
      m[i] = 1;
      const x = i % W;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
    }
  }
  return { m, W, H, cx: x1 < 0 ? W / 2 : Math.round((x0 + x1 + 1) / 2) };
}

function dilate(m, W, H, n) {
  let cur = m;
  for (let k = 0; k < n; k++) {
    const nx = cur.slice();
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        if (cur[i]) continue;
        if ((x > 0 && cur[i - 1]) || (x < W - 1 && cur[i + 1]) || (y > 0 && cur[i - W]) || (y < H - 1 && cur[i + W])) nx[i] = 1;
      }
    }
    cur = nx;
  }
  return cur;
}

// spec 예: [{ rows:[60,114], cols:[46,83], body:true, grow:3, clip:[59,116], clipCols:[43,86] }, { flare:[y0,y1,topHalf,bottomHalf] }, { rect:[x0,y0,x1,y1] }]
export function buildMask(spec, fitGrow, bodyCanvas) {
  const { m: sil, W, H, cx } = silhouette(bodyCanvas);
  const out = new Uint8Array(W * H);
  for (const part of spec || []) {
    if (part.body) {
      const [r0, r1] = part.rows || [0, H - 1];
      const [c0, c1] = part.cols || [0, W - 1];
      let pm = new Uint8Array(W * H);
      for (let y = Math.max(0, r0); y <= Math.min(H - 1, r1); y++) {
        for (let x = Math.max(0, c0); x <= Math.min(W - 1, c1); x++) pm[y * W + x] = sil[y * W + x];
      }
      pm = dilate(pm, W, H, (part.grow || 0) + fitGrow);
      const [k0, k1] = part.clip || [0, H - 1];
      const [q0, q1] = part.clipCols || [0, W - 1];
      const cy1 = Math.min(H - 1, k1 + fitGrow * 2);
      const cq0 = Math.max(0, q0 - fitGrow), cq1 = Math.min(W - 1, q1 + fitGrow);
      for (let y = Math.max(0, k0); y <= cy1; y++) {
        for (let x = cq0; x <= cq1; x++) if (pm[y * W + x]) out[y * W + x] = 1;
      }
    } else if (part.flare) {
      const [y0, y1, t, b] = part.flare;
      for (let y = Math.max(0, y0); y <= Math.min(H - 1, y1 + fitGrow); y++) {
        const k = (y - y0) / Math.max(1, y1 - y0);
        const h = Math.round(t + (b - t) * Math.min(1, k)) + fitGrow;
        for (let x = Math.max(0, cx - h); x <= Math.min(W - 1, cx + h); x++) out[y * W + x] = 1;
      }
    } else if (part.rect) {
      const [x0, y0, x1, y1] = part.rect;
      for (let y = Math.max(0, y0 - fitGrow); y <= Math.min(H - 1, y1 + fitGrow); y++) {
        for (let x = Math.max(0, x0 - fitGrow); x <= Math.min(W - 1, x1 + fitGrow); x++) out[y * W + x] = 1;
      }
    }
  }
  return { mask: out, W, H };
}

export function maskCanvas({ mask, W, H }) {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  const img = ctx.createImageData(W, H);
  for (let i = 0; i < W * H; i++) {
    const v = mask[i] ? 255 : 0;
    img.data[i * 4] = img.data[i * 4 + 1] = img.data[i * 4 + 2] = v;
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// 미리보기: 바디 위에 분홍색으로 마스크 표시
export function maskOverlay(bodyCanvas, maskObj) {
  const { mask, W, H } = maskObj;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#ece8ee";
  ctx.fillRect(0, 0, W, H);
  ctx.drawImage(bodyCanvas, 0, 0);
  const img = ctx.getImageData(0, 0, W, H);
  for (let i = 0; i < W * H; i++) {
    if (!mask[i]) continue;
    const p = i * 4;
    img.data[p] = Math.round(img.data[p] * 0.45 + 255 * 0.55);
    img.data[p + 1] = Math.round(img.data[p + 1] * 0.45 + 60 * 0.55);
    img.data[p + 2] = Math.round(img.data[p + 2] * 0.45 + 110 * 0.55);
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// ---------------------------------------------------------------- api
const b64 = (canvas) => canvas.toDataURL("image/png").split(",")[1];

async function call(action, payload, token) {
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-pixellab-token": token },
    body: JSON.stringify({ action, payload }),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* not json */ }
  if (!res.ok) {
    const detail = json && (json.detail || json.error || json.message);
    const msg = {
      401: "토큰이 올바르지 않아요",
      402: "PixelLab 크레딧이 부족해요",
      422: "요청 형식 오류",
      429: "요청이 너무 많아요",
      529: "PixelLab이 바빠요",
    }[res.status] || `오류 ${res.status}`;
    const err = new Error(detail ? `${msg} (${typeof detail === "string" ? detail : JSON.stringify(detail).slice(0, 160)})` : msg);
    err.status = res.status;
    throw err;
  }
  return json;
}

export async function getBalance(token) {
  return call("balance", null, token);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadB64(data) {
  const src = data.startsWith("data:") ? data : `data:image/png;base64,${data}`;
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error("결과 이미지를 읽지 못했어요"));
    im.src = src;
  });
}

// 다시 그릴 영역 안의 바디 + 속옷(캐미솔·반바지)을 회색으로 덮어서 보냄
// (AI가 분홍 속옷 색에 끌려가지 않게. 결과는 다시 그린 영역 안만 쓰니까 바깥이 회색이어도 상관없음)
export function neutralize(base, maskObj, { rects = null } = {}, color = [128, 128, 132]) {
  const c = document.createElement("canvas");
  c.width = base.width;
  c.height = base.height;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(base, 0, 0);
  const img = ctx.getImageData(0, 0, c.width, c.height);
  const d = img.data, W = maskObj.W;
  const inRect = (x, y) => (rects || []).some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1);
  for (let i = 0; i < maskObj.W * maskObj.H; i++) {
    const p = i * 4;
    if (!d[p + 3]) continue;
    const x = i % W, y = (i / W) | 0;
    if (maskObj.mask[i] || inRect(x, y)) { d[p] = color[0]; d[p + 1] = color[1]; d[p + 2] = color[2]; }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

export async function inpaint({ token, description, negative, guidance, base, mask, seed }) {
  const payload = {
    description,
    negative_description: negative || "",
    image_size: { width: base.width, height: base.height },
    text_guidance_scale: guidance || 6,
    no_background: true,
    inpainting_image: { type: "base64", base64: b64(base) },
    mask_image: { type: "base64", base64: b64(mask) },
    ...(seed != null ? { seed } : {}),
  };
  for (let attempt = 0; ; attempt++) {
    try {
      const json = await call("inpaint", payload, token);
      const data = json && json.image && (json.image.base64 || json.image);
      if (!data || typeof data !== "string") throw new Error("결과에 이미지가 없어요");
      const im = await loadB64(data);
      return { image: im, usage: json.usage || null };
    } catch (e) {
      if ((e.status === 429 || e.status === 529) && attempt < 3) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      throw e;
    }
  }
}

// ---------------------------------------------------------------- extraction
// 바디 그림에서 피부색·머리색 팔레트를 뽑아요 (AI가 다시 그린 피부/머리는 옷에서 빼려고)
export function bodyPalettes(bodyCanvas) {
  const W = bodyCanvas.width, H = bodyCanvas.height;
  const d = bodyCanvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const skin = new Map(), hair = new Map();
  const add = (map, i) => {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const L = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (L < 0.35) return; // 어두운 외곽선은 옷에도 있으니 제외
    map.set((r << 16) | (g << 8) | b, [r, g, b]);
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      if (!d[i + 3]) continue;
      const fx = x / W, fy = y / H;
      if (fy < 0.18) { add(hair, i); continue; }                        // 정수리 머리카락
      // 피부: 다리·손, 팔(몸통 바깥쪽), 얼굴 가운데 — 살색인 것만
      const arm = (fx < 0.36 || fx > 0.65) && fy > 0.3 && fy < 0.68;
      const face = fx > 0.41 && fx < 0.6 && fy > 0.19 && fy < 0.3;
      if ((fy >= 0.62 || arm || face) && skinish(d[i], d[i + 1], d[i + 2])) add(skin, i);
    }
  }
  return { skin: [...skin.values()], hair: [...hair.values()] };
}

function nearAny(r, g, b, pal, th) {
  for (const c of pal) if (Math.abs(r - c[0]) + Math.abs(g - c[1]) + Math.abs(b - c[2]) < th) return true;
  return false;
}

// 마스크 안에서, 원래 그림과 달라진 픽셀만 옷으로 남김
// - 원래 맨살/머리였던 자리에 AI가 다시 그린 맨살/머리는 뺌
// - dropRows 구간(예: 상의일 때 반바지 자리)에서 원래 그림과 비슷한 색은 뺌
// - 본체와 떨어진 작은 조각은 뺌
function hsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
const skinish = (r, g, b) => {
  const [h, s, l] = hsl(r, g, b);
  return (h <= 45 || h >= 340) && s >= 0.12 && s <= 0.85 && l >= 0.38;
};

export function extractGarment({ result, base, mask, palettes, body, protectRows = 0, keepHair = false, dropRows = null, keepSmall = false, cut = null }, tol = 40) {
  const W = base.width, H = base.height;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(result, 0, 0, W, H);
  const img = ctx.getImageData(0, 0, W, H);
  const d = img.data;
  const b = base.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const bd = (body || base).getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const zone = mask.mask;
  const dist = (i, arr) => Math.abs(d[i] - arr[i]) + Math.abs(d[i + 1] - arr[i + 1]) + Math.abs(d[i + 2] - arr[i + 2]);
  const dropped = new Uint8Array(W * H); // 1 = 맨살/머리로 판단해서 뺀 곳

  // 원래 바디에서 맨살·머리카락 위치 표시
  const isSkin = new Uint8Array(W * H), isHair = new Uint8Array(W * H);
  if (palettes) {
    for (let i = 0; i < W * H; i++) {
      const p = i * 4;
      if (!bd[p + 3]) continue;
      if (skinish(bd[p], bd[p + 1], bd[p + 2]) && nearAny(bd[p], bd[p + 1], bd[p + 2], palettes.skin, 30)) isSkin[i] = 1;
      else if ((i / W | 0) < H * 0.45 && nearAny(bd[p], bd[p + 1], bd[p + 2], palettes.hair, 30)) isHair[i] = 1;
    }
  }
  // 주변(5×5) 원래 맨살/머리 중 가장 비슷한 색과의 거리 — AI가 팔·다리를 1~2칸 옮겨 그려도 잡아냄
  const nearDist = (p, x, y, flag) => {
    let best = 1e9;
    for (let dy = -2; dy <= 2; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= H) continue;
      for (let dx = -2; dx <= 2; dx++) {
        const xx = x + dx;
        if (xx < 0 || xx >= W) continue;
        const j = yy * W + xx;
        if (!flag[j]) continue;
        const q = j * 4;
        const dd = Math.abs(d[p] - bd[q]) + Math.abs(d[p + 1] - bd[q + 1]) + Math.abs(d[p + 2] - bd[q + 2]);
        if (dd < best) best = dd;
      }
    }
    return best;
  };

  for (let i = 0; i < W * H; i++) {
    const p = i * 4;
    if (!zone[i] || d[p + 3] < 128) { d[p + 3] = 0; continue; }
    d[p + 3] = 255;
    const y = (i / W) | 0, x = i % W;
    if (y < protectRows) { d[p + 3] = 0; continue; }
    // 기장별로 옷이 있을 수 없는 구역은 무조건 잘라냄 (예: 기본 상의 → 허리 아래 몸통)
    if (cut && cut.some(([x0, y0, x1, y1]) => x >= x0 && x <= x1 && y >= y0 && y <= y1)) { d[p + 3] = 0; continue; }
    if (b[p + 3] && dist(p, b) <= tol) { d[p + 3] = 0; continue; }
    // AI가 칠하지 않고 남겨둔 회색 바탕(입력 때 덮은 색)
    if (Math.abs(d[p] - 128) + Math.abs(d[p + 1] - 128) + Math.abs(d[p + 2] - 132) <= 14) { d[p + 3] = 0; continue; }
    if (palettes) {
      // 다시 그려진 맨살: 살색이고, 근처 원래 맨살과 거의 같은 색
      if (skinish(d[p], d[p + 1], d[p + 2]) && nearDist(p, x, y, isSkin) < 28) { d[p + 3] = 0; dropped[i] = 1; continue; }
      if (!keepHair && y < H * 0.45 && nearDist(p, x, y, isHair) < 45) { d[p + 3] = 0; dropped[i] = 1; continue; }
      // 그대로 둘 옷(예: 반바지) 자리에 다시 그려진 비슷한 색
      if (dropRows && bd[p + 3] && y >= dropRows[0] && y <= dropRows[1] && dist(p, bd) < 70) { d[p + 3] = 0; continue; }
    }
  }
  // 뺀 맨살/머리 바로 옆의 어두운 갈색 외곽선(팔 윤곽선 등)도 정리
  for (let pass = 0; pass < 2; pass++) {
    const kill = [];
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        const i = y * W + x, p = i * 4;
        if (!d[p + 3]) continue;
        const [h, s2, l] = hsl(d[p], d[p + 1], d[p + 2]);
        if (!((h <= 45 || h >= 330) && l < 0.5 && s2 > 0.08)) continue;
        let near = false;
        for (let dy = -1; dy <= 1 && !near; dy++) for (let dx = -1; dx <= 1; dx++) if (dropped[i + dy * W + dx]) { near = true; break; }
        if (near) kill.push(i);
      }
    }
    kill.forEach((i) => { d[i * 4 + 3] = 0; dropped[i] = 1; });
  }

  // 조각 정리: 가장 큰 덩어리 기준으로 너무 작은 조각은 제거
  const seen = new Int32Array(W * H).fill(-1);
  const comps = [];
  for (let s0 = 0; s0 < W * H; s0++) {
    if (seen[s0] >= 0 || !d[s0 * 4 + 3]) continue;
    const comp = [], stack = [s0];
    seen[s0] = comps.length;
    while (stack.length) {
      const q = stack.pop();
      comp.push(q);
      const x = q % W, y = (q / W) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx, yy = y + dy;
          if ((!dx && !dy) || xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
          const n = yy * W + xx;
          if (seen[n] < 0 && d[n * 4 + 3]) { seen[n] = comps.length; stack.push(n); }
        }
      }
    }
    comps.push(comp);
  }
  const biggest = comps.reduce((m, c2) => Math.max(m, c2.length), 0);
  const minSize = keepSmall ? 6 : Math.max(12, Math.round(biggest * 0.06));
  for (const comp of comps) if (comp.length < minSize) comp.forEach((q) => (d[q * 4 + 3] = 0));

  // 옷 안쪽에 갇힌 구멍 메우기: 바깥과 이어지지 않은 빈 칸은 실수로 지워진 것 → 주변 색으로 채움
  const outside = new Uint8Array(W * H);
  const st = [];
  for (let x = 0; x < W; x++) st.push(x, (H - 1) * W + x);
  for (let y = 0; y < H; y++) st.push(y * W, y * W + W - 1);
  while (st.length) {
    const q = st.pop();
    if (outside[q] || d[q * 4 + 3]) continue;
    outside[q] = 1;
    const x = q % W, y = (q / W) | 0;
    if (x > 0) st.push(q - 1);
    if (x < W - 1) st.push(q + 1);
    if (y > 0) st.push(q - W);
    if (y < H - 1) st.push(q + W);
  }
  let holes = [];
  for (let i = 0; i < W * H; i++) if (!d[i * 4 + 3] && !outside[i]) holes.push(i);
  for (let pass = 0; pass < 12 && holes.length; pass++) {
    const rest = [], fills = [];
    for (const i of holes) {
      const nb = [i - 1, i + 1, i - W, i + W, i - W - 1, i - W + 1, i + W - 1, i + W + 1].filter((n) => n >= 0 && n < W * H && d[n * 4 + 3]);
      if (nb.length >= 2) fills.push([i, nb]);
      else rest.push(i);
    }
    for (const [i, nb] of fills) {
      for (let k = 0; k < 3; k++) d[i * 4 + k] = Math.round(nb.reduce((acc, n) => acc + d[n * 4 + k], 0) / nb.length);
      d[i * 4 + 3] = 255;
    }
    holes = rest;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

// 옷이 덮는데 AI 결과에선 비어 있는 바디 픽셀 → 이 옷을 입으면 원래 몸에서 지울 부분
// - 옷 가장자리 2px 안쪽만 (멀리 떨어진 곳의 팔·다리를 지우지 않게)
// - hideSkin=false면 맨살은 안 지우고 속옷(캐미솔·반바지)만 지움
export function extractHide({ result, mask, body, protectRows = 0, palettes = null, hideSkin = true, nearOnly = true }, garment) {
  const W = body.width, H = body.height;
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(result, 0, 0, W, H);
  const r = ctx.getImageData(0, 0, W, H).data;
  const bd = body.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const g = garment ? garment.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, W, H).data : null;
  const out = ctx.createImageData(W, H);
  const near = g && nearOnly ? dilate(Uint8Array.from({ length: W * H }, (_, i) => (g[i * 4 + 3] ? 1 : 0)), W, H, 2) : null;
  let n = 0;
  for (let i = 0; i < W * H; i++) {
    const y = (i / W) | 0;
    if (!mask.mask[i] || y < protectRows || !bd[i * 4 + 3] || r[i * 4 + 3] >= 128) continue;
    if (g && g[i * 4 + 3]) continue;
    if (near && !near[i]) continue;
    if (!hideSkin && palettes && nearAny(bd[i * 4], bd[i * 4 + 1], bd[i * 4 + 2], palettes.skin, 30)) continue;
    out.data[i * 4 + 3] = 255;
    n++;
  }
  if (n < 3) return null;
  ctx.clearRect(0, 0, W, H);
  ctx.putImageData(out, 0, 0);
  return c;
}
