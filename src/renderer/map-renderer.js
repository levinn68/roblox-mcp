import { deflateSync } from "node:zlib";

// ============================================================================
// Pure-JS 3D Software Rasterizer + PNG Encoder + Spatial Map Auditor
// Zero external dependencies — 100% compatible with Vercel Serverless & Node 18+
// ============================================================================

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function encodePng(rgba, width, height) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // Filter type 0 (None)
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }

  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
}

// Tiny 5x7 uppercase bitmap font for clean HUD & panel labels
const FONT_5X7 = {
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
  "0": ["01110", "10011", "10101", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["01110", "10000", "11110", "10001", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "+": ["00000", "00100", "00100", "11111", "00100", "00100", "00000"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  ",": ["00000", "00000", "00000", "00000", "00100", "00100", "01000"],
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"]
};

const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0]
];
const len3 = (a) => Math.hypot(a[0], a[1], a[2]);
const norm3 = (a) => {
  const l = len3(a);
  return l > 1e-8 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 1, 0];
};

const BOX_VERTS = [
  [-0.5, -0.5, -0.5],
  [0.5, -0.5, -0.5],
  [0.5, 0.5, -0.5],
  [-0.5, 0.5, -0.5],
  [-0.5, -0.5, 0.5],
  [0.5, -0.5, 0.5],
  [0.5, 0.5, 0.5],
  [-0.5, 0.5, 0.5]
];
const BOX_TRIS = [
  [0, 2, 1], [0, 3, 2],
  [4, 5, 6], [4, 6, 7],
  [0, 1, 5], [0, 5, 4],
  [3, 7, 6], [3, 6, 2],
  [0, 4, 7], [0, 7, 3],
  [1, 2, 6], [1, 6, 5]
];

const WEDGE_VERTS = [
  [-0.5, -0.5, -0.5],
  [0.5, -0.5, -0.5],
  [-0.5, -0.5, 0.5],
  [0.5, -0.5, 0.5],
  [-0.5, 0.5, 0.5],
  [0.5, 0.5, 0.5]
];
const WEDGE_TRIS = [
  [0, 1, 3], [0, 3, 2],
  [2, 3, 5], [2, 5, 4],
  [0, 4, 5], [0, 5, 1],
  [0, 2, 4],
  [1, 5, 3]
];

function buildCylinderMesh(segments = 10) {
  const verts = [[-0.5, 0, 0], [0.5, 0, 0]];
  for (let i = 0; i < segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const cy = Math.cos(a) * 0.5;
    const cz = Math.sin(a) * 0.5;
    verts.push([-0.5, cy, cz]);
    verts.push([0.5, cy, cz]);
  }
  const tris = [];
  for (let i = 0; i < segments; i++) {
    const next = (i + 1) % segments;
    const l0 = 2 + i * 2;
    const r0 = l0 + 1;
    const l1 = 2 + next * 2;
    const r1 = l1 + 1;
    tris.push([0, l1, l0]);
    tris.push([1, r0, r1]);
    tris.push([l0, l1, r1], [l0, r1, r0]);
  }
  return { verts, tris };
}

function buildSphereMesh() {
  const stacks = 5;
  const slices = 8;
  const verts = [];
  for (let i = 0; i <= stacks; i++) {
    const phi = (i / stacks) * Math.PI;
    const y = Math.cos(phi) * 0.5;
    const r = Math.sin(phi) * 0.5;
    for (let j = 0; j <= slices; j++) {
      const theta = (j / slices) * Math.PI * 2;
      verts.push([Math.cos(theta) * r, y, Math.sin(theta) * r]);
    }
  }
  const tris = [];
  const row = slices + 1;
  for (let i = 0; i < stacks; i++) {
    for (let j = 0; j < slices; j++) {
      const a = i * row + j;
      const b = a + row;
      const c = b + 1;
      const d = a + 1;
      if (i > 0) tris.push([a, b, d]);
      if (i < stacks - 1) tris.push([b, c, d]);
    }
  }
  return { verts, tris };
}

const CYLINDER_MESH = buildCylinderMesh(10);
const SPHERE_MESH = buildSphereMesh();

function getShapeMesh(shape) {
  switch (shape) {
    case "Wedge":
      return { verts: WEDGE_VERTS, tris: WEDGE_TRIS };
    case "Cylinder":
      return CYLINDER_MESH;
    case "Ball":
      return SPHERE_MESH;
    default:
      return { verts: BOX_VERTS, tris: BOX_TRIS };
  }
}

function transformPoint(local, pos, size, rot) {
  const sx = local[0] * size[0];
  const sy = local[1] * size[1];
  const sz = local[2] * size[2];
  if (rot && rot.length === 9) {
    return [
      pos[0] + rot[0] * sx + rot[1] * sy + rot[2] * sz,
      pos[1] + rot[3] * sx + rot[4] * sy + rot[5] * sz,
      pos[2] + rot[6] * sx + rot[7] * sy + rot[8] * sz
    ];
  }
  return [pos[0] + sx, pos[1] + sy, pos[2] + sz];
}

function computePartAabb(part) {
  const pos = part.pos || [0, 0, 0];
  const sz = part.sz || [1, 1, 1];
  const hx = Math.abs(sz[0]) * 0.5;
  const hy = Math.abs(sz[1]) * 0.5;
  const hz = Math.abs(sz[2]) * 0.5;
  const rot = part.rot;

  let ex = hx;
  let ey = hy;
  let ez = hz;
  if (rot && rot.length === 9) {
    ex = Math.abs(rot[0]) * hx + Math.abs(rot[1]) * hy + Math.abs(rot[2]) * hz;
    ey = Math.abs(rot[3]) * hx + Math.abs(rot[4]) * hy + Math.abs(rot[5]) * hz;
    ez = Math.abs(rot[6]) * hx + Math.abs(rot[7]) * hy + Math.abs(rot[8]) * hz;
  }

  return {
    minX: pos[0] - ex,
    maxX: pos[0] + ex,
    minY: pos[1] - ey,
    maxY: pos[1] + ey,
    minZ: pos[2] - ez,
    maxZ: pos[2] + ez
  };
}

function computeSceneBounds(parts) {
  if (!parts || parts.length === 0) {
    return {
      min: [-20, 0, -20],
      max: [20, 20, 20],
      center: [0, 10, 0],
      size: [40, 20, 40],
      radius: 25
    };
  }
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const part of parts) {
    const b = computePartAabb(part);
    if (b.minX < minX) minX = b.minX;
    if (b.minY < minY) minY = b.minY;
    if (b.minZ < minZ) minZ = b.minZ;
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
    if (b.maxZ > maxZ) maxZ = b.maxZ;
  }
  const size = [
    Math.max(1, maxX - minX),
    Math.max(1, maxY - minY),
    Math.max(1, maxZ - minZ)
  ];
  const center = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  const radius = Math.max(5, Math.hypot(size[0], size[1], size[2]) * 0.5);
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center,
    size,
    radius
  };
}

class CanvasBuffer {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.rgba = new Uint8Array(width * height * 4);
    this.depth = new Float32Array(width * height);
    this.clear([18, 22, 30, 255]);
  }

  clear(color = [18, 22, 30, 255]) {
    const { rgba, depth, width, height } = this;
    depth.fill(Infinity);
    for (let i = 0; i < width * height; i++) {
      const o = i * 4;
      rgba[o] = color[0];
      rgba[o + 1] = color[1];
      rgba[o + 2] = color[2];
      rgba[o + 3] = color[3];
    }
  }

  fillRect(x0, y0, w, h, color) {
    const minX = Math.max(0, Math.floor(x0));
    const minY = Math.max(0, Math.floor(y0));
    const maxX = Math.min(this.width, Math.floor(x0 + w));
    const maxY = Math.min(this.height, Math.floor(y0 + h));
    const alpha = (color[3] ?? 255) / 255;
    for (let y = minY; y < maxY; y++) {
      for (let x = minX; x < maxX; x++) {
        const o = (y * this.width + x) * 4;
        if (alpha >= 0.999) {
          this.rgba[o] = color[0];
          this.rgba[o + 1] = color[1];
          this.rgba[o + 2] = color[2];
          this.rgba[o + 3] = 255;
        } else {
          this.rgba[o] = Math.round(this.rgba[o] * (1 - alpha) + color[0] * alpha);
          this.rgba[o + 1] = Math.round(this.rgba[o + 1] * (1 - alpha) + color[1] * alpha);
          this.rgba[o + 2] = Math.round(this.rgba[o + 2] * (1 - alpha) + color[2] * alpha);
          this.rgba[o + 3] = 255;
        }
      }
    }
  }

  fillGradientRect(x0, y0, w, h, topColor, bottomColor) {
    const minX = Math.max(0, Math.floor(x0));
    const minY = Math.max(0, Math.floor(y0));
    const maxX = Math.min(this.width, Math.floor(x0 + w));
    const maxY = Math.min(this.height, Math.floor(y0 + h));
    const denom = Math.max(1, maxY - minY - 1);
    for (let y = minY; y < maxY; y++) {
      const t = (y - minY) / denom;
      const r = Math.round(topColor[0] + (bottomColor[0] - topColor[0]) * t);
      const g = Math.round(topColor[1] + (bottomColor[1] - topColor[1]) * t);
      const b = Math.round(topColor[2] + (bottomColor[2] - topColor[2]) * t);
      for (let x = minX; x < maxX; x++) {
        const o = (y * this.width + x) * 4;
        this.rgba[o] = r;
        this.rgba[o + 1] = g;
        this.rgba[o + 2] = b;
        this.rgba[o + 3] = 255;
      }
    }
  }

  setPixel(x, y, color, z = -Infinity, vp = null) {
    if (vp) {
      if (x < vp.x || x >= vp.x + vp.w || y < vp.y || y >= vp.y + vp.h) return;
    } else if (x < 0 || x >= this.width || y < 0 || y >= this.height) {
      return;
    }
    const idx = y * this.width + x;
    if (z !== -Infinity) {
      if (z >= this.depth[idx]) return;
      this.depth[idx] = z;
    }
    const o = idx * 4;
    const alpha = (color[3] ?? 255) / 255;
    if (alpha >= 0.999) {
      this.rgba[o] = color[0];
      this.rgba[o + 1] = color[1];
      this.rgba[o + 2] = color[2];
      this.rgba[o + 3] = 255;
    } else {
      this.rgba[o] = Math.round(this.rgba[o] * (1 - alpha) + color[0] * alpha);
      this.rgba[o + 1] = Math.round(this.rgba[o + 1] * (1 - alpha) + color[1] * alpha);
      this.rgba[o + 2] = Math.round(this.rgba[o + 2] * (1 - alpha) + color[2] * alpha);
      this.rgba[o + 3] = 255;
    }
  }

  drawLine2D(x0, y0, x1, y1, color, vp = null, z0 = -Infinity, z1 = -Infinity) {
    let ix0 = Math.round(x0);
    let iy0 = Math.round(y0);
    const ix1 = Math.round(x1);
    const iy1 = Math.round(y1);
    const dx = Math.abs(ix1 - ix0);
    const dy = Math.abs(iy1 - iy0);
    const sx = ix0 < ix1 ? 1 : -1;
    const sy = iy0 < iy1 ? 1 : -1;
    let err = dx - dy;
    const steps = Math.max(dx, dy, 1);
    let step = 0;

    while (true) {
      const t = step / steps;
      const z = z0 !== -Infinity && z1 !== -Infinity ? z0 + (z1 - z0) * t : -Infinity;
      this.setPixel(ix0, iy0, color, z, vp);
      if (ix0 === ix1 && iy0 === iy1) break;
      const e2 = 2 * err;
      if (e2 > -dy) {
        err -= dy;
        ix0 += sx;
      }
      if (e2 < dx) {
        err += dx;
        iy0 += sy;
      }
      step++;
      if (step > 4000) break;
    }
  }

  drawText(x, y, text, color = [245, 248, 255, 255], scale = 1) {
    const str = String(text || "").toUpperCase();
    let cx = Math.round(x);
    const cy = Math.round(y);
    for (let i = 0; i < str.length; i++) {
      const glyph = FONT_5X7[str[i]] || FONT_5X7[" "];
      for (let row = 0; row < 7; row++) {
        const line = glyph[row];
        for (let col = 0; col < 5; col++) {
          if (line[col] === "1") {
            if (scale === 1) {
              this.setPixel(cx + col, cy + row, color);
            } else {
              this.fillRect(cx + col * scale, cy + row * scale, scale, scale, color);
            }
          }
        }
      }
      cx += 6 * scale;
    }
  }

  drawLabelBadge(x, y, text, bgColor = [15, 20, 30, 210], textColor = [240, 246, 255, 255]) {
    const w = String(text).length * 6 + 10;
    const h = 15;
    this.fillRect(x, y, w, h, bgColor);
    this.drawText(x + 5, y + 4, text, textColor, 1);
  }
}

function buildCameraBasis(eye, target, upHint = [0, 1, 0]) {
  const forward = norm3(sub3(target, eye));
  let right = cross3(forward, upHint);
  if (len3(right) < 1e-5) {
    right = cross3(forward, [0, 0, -1]);
  }
  right = norm3(right);
  const up = norm3(cross3(right, forward));
  return { eye, target, forward, right, up };
}

function worldToCamera(p, cam) {
  const d = sub3(p, cam.eye);
  return [dot3(d, cam.right), dot3(d, cam.up), dot3(d, cam.forward)];
}

function projectCameraPoint(cp, camOpts, vp) {
  if (camOpts.ortho) {
    const sx = vp.x + (0.5 + cp[0] / (camOpts.orthoWidth || 100)) * vp.w;
    const sy = vp.y + (0.5 - cp[1] / (camOpts.orthoHeight || 100)) * vp.h;
    return [sx, sy, cp[2]];
  }
  const f = (vp.h * 0.5) / Math.tan(((camOpts.fov || 55) * Math.PI) / 360);
  const invZ = 1 / Math.max(0.05, cp[2]);
  const sx = vp.x + vp.w * 0.5 + cp[0] * f * invZ;
  const sy = vp.y + vp.h * 0.5 - cp[1] * f * invZ;
  return [sx, sy, cp[2]];
}

function clipTriangleNear(v0, v1, v2, zNear) {
  const input = [v0, v1, v2];
  const output = [];
  for (let i = 0; i < input.length; i++) {
    const curr = input[i];
    const prev = input[(i + input.length - 1) % input.length];
    const currIn = curr[2] >= zNear;
    const prevIn = prev[2] >= zNear;
    if (currIn) {
      if (!prevIn) {
        const t = (zNear - prev[2]) / (curr[2] - prev[2]);
        output.push([
          prev[0] + (curr[0] - prev[0]) * t,
          prev[1] + (curr[1] - prev[1]) * t,
          zNear
        ]);
      }
      output.push(curr);
    } else if (prevIn) {
      const t = (zNear - prev[2]) / (curr[2] - prev[2]);
      output.push([
        prev[0] + (curr[0] - prev[0]) * t,
        prev[1] + (curr[1] - prev[1]) * t,
        zNear
      ]);
    }
  }
  if (output.length < 3) return [];
  if (output.length === 3) return [[output[0], output[1], output[2]]];
  return [
    [output[0], output[1], output[2]],
    [output[0], output[2], output[3]]
  ];
}

function rasterizeTriangle(buf, p0, p1, p2, color, vp) {
  const minX = Math.max(vp.x, Math.floor(Math.min(p0[0], p1[0], p2[0])));
  const maxX = Math.min(vp.x + vp.w - 1, Math.ceil(Math.max(p0[0], p1[0], p2[0])));
  const minY = Math.max(vp.y, Math.floor(Math.min(p0[1], p1[1], p2[1])));
  const maxY = Math.min(vp.y + vp.h - 1, Math.ceil(Math.max(p0[1], p1[1], p2[1])));

  if (minX > maxX || minY > maxY) return;

  const area = (p1[0] - p0[0]) * (p2[1] - p0[1]) - (p2[0] - p0[0]) * (p1[1] - p0[1]);
  if (Math.abs(area) < 1e-4) return;
  const invArea = 1 / area;

  const r = color[0];
  const g = color[1];
  const b = color[2];
  const alpha = (color[3] ?? 255) / 255;
  const opaque = alpha >= 0.99;

  for (let y = minY; y <= maxY; y++) {
    const py = y + 0.5;
    for (let x = minX; x <= maxX; x++) {
      const px = x + 0.5;
      const w0 = ((p1[0] - px) * (p2[1] - py) - (p2[0] - px) * (p1[1] - py)) * invArea;
      const w1 = ((p2[0] - px) * (p0[1] - py) - (p0[0] - px) * (p2[1] - py)) * invArea;
      const w2 = 1 - w0 - w1;
      if (w0 >= -1e-4 && w1 >= -1e-4 && w2 >= -1e-4) {
        const z = w0 * p0[2] + w1 * p1[2] + w2 * p2[2];
        const idx = y * buf.width + x;
        if (z < buf.depth[idx]) {
          const o = idx * 4;
          if (opaque) {
            buf.depth[idx] = z;
            buf.rgba[o] = r;
            buf.rgba[o + 1] = g;
            buf.rgba[o + 2] = b;
            buf.rgba[o + 3] = 255;
          } else {
            buf.rgba[o] = Math.round(buf.rgba[o] * (1 - alpha) + r * alpha);
            buf.rgba[o + 1] = Math.round(buf.rgba[o + 1] * (1 - alpha) + g * alpha);
            buf.rgba[o + 2] = Math.round(buf.rgba[o + 2] * (1 - alpha) + b * alpha);
            buf.rgba[o + 3] = 255;
          }
        }
      }
    }
  }
}

const SUN_DIR = norm3([0.48, 0.82, 0.32]);

function shadeColor(baseRgb, worldNormal, transparency = 0, isSpawn = false) {
  const ndl = Math.max(0, dot3(worldNormal, SUN_DIR));
  const skyFill = Math.max(0, worldNormal[1]) * 0.16;
  const ambient = 0.36;
  const intensity = Math.min(1.18, ambient + skyFill + ndl * 0.62);
  let r = Math.min(255, Math.max(0, Math.round(baseRgb[0] * intensity)));
  let g = Math.min(255, Math.max(0, Math.round(baseRgb[1] * intensity)));
  let b = Math.min(255, Math.max(0, Math.round(baseRgb[2] * intensity)));
  if (isSpawn && worldNormal[1] > 0.6) {
    r = Math.round(r * 0.55 + 40 * 0.45);
    g = Math.round(g * 0.55 + 235 * 0.45);
    b = Math.round(b * 0.55 + 140 * 0.45);
  }
  const a = Math.max(35, Math.min(255, Math.round((1 - Math.min(0.9, Math.max(0, transparency))) * 255)));
  return [r, g, b, a];
}

function drawGroundGrid(buf, cam, camOpts, bounds, vp) {
  const gridY = bounds.min[1] - 0.05;
  const span = Math.max(bounds.size[0], bounds.size[2], 40);
  const rawStep = span / 10;
  const step = Math.pow(10, Math.floor(Math.log10(Math.max(1, rawStep)))) * (rawStep >= 5 ? 5 : 2);
  const half = Math.ceil((span * 0.75) / step) * step;
  const cx = Math.round(bounds.center[0] / step) * step;
  const cz = Math.round(bounds.center[2] / step) * step;

  const gridColor = [62, 74, 96, 150];
  const zNear = camOpts.ortho ? -1e6 : 0.5;

  const drawSeg = (aWorld, bWorld, col) => {
    let ca = worldToCamera(aWorld, cam);
    let cb = worldToCamera(bWorld, cam);
    if (!camOpts.ortho) {
      if (ca[2] < zNear && cb[2] < zNear) return;
      if (ca[2] < zNear) {
        const t = (zNear - ca[2]) / (cb[2] - ca[2]);
        ca = [ca[0] + (cb[0] - ca[0]) * t, ca[1] + (cb[1] - ca[1]) * t, zNear];
      } else if (cb[2] < zNear) {
        const t = (zNear - cb[2]) / (ca[2] - cb[2]);
        cb = [cb[0] + (ca[0] - cb[0]) * t, cb[1] + (ca[1] - cb[1]) * t, zNear];
      }
    }
    const pa = projectCameraPoint(ca, camOpts, vp);
    const pb = projectCameraPoint(cb, camOpts, vp);
    buf.drawLine2D(pa[0], pa[1], pb[0], pb[1], col, vp, pa[2] + 0.2, pb[2] + 0.2);
  };

  for (let x = cx - half; x <= cx + half; x += step) {
    drawSeg([x, gridY, cz - half], [x, gridY, cz + half], x === cx ? [85, 110, 150, 180] : gridColor);
  }
  for (let z = cz - half; z <= cz + half; z += step) {
    drawSeg([cx - half, gridY, z], [cx + half, gridY, z], z === cz ? [140, 85, 95, 180] : gridColor);
  }
}

function renderViewport(buf, parts, camOpts, bounds, vp, title) {
  buf.fillGradientRect(
    vp.x,
    vp.y,
    vp.w,
    vp.h,
    camOpts.ortho ? [24, 30, 42] : [48, 72, 108],
    camOpts.ortho ? [20, 25, 36] : [132, 162, 198]
  );

  for (let y = vp.y; y < vp.y + vp.h; y++) {
    buf.depth.fill(Infinity, y * buf.width + vp.x, y * buf.width + vp.x + vp.w);
  }

  const cam = buildCameraBasis(camOpts.eye, camOpts.target, camOpts.up || [0, 1, 0]);
  const zNear = camOpts.ortho ? -1e6 : 0.5;

  drawGroundGrid(buf, cam, camOpts, bounds, vp);

  const opaqueParts = [];
  const transParts = [];
  for (const part of parts) {
    const tr = Number(part.tr) || 0;
    if (tr >= 0.98) continue;
    if (tr > 0.08) {
      transParts.push(part);
    } else {
      opaqueParts.push(part);
    }
  }
  if (transParts.length > 1) {
    transParts.sort((a, b) => {
      const da = len3(sub3(a.pos || [0, 0, 0], cam.eye));
      const db = len3(sub3(b.pos || [0, 0, 0], cam.eye));
      return db - da;
    });
  }

  const ordered = opaqueParts.concat(transParts);

  for (const part of ordered) {
    const pos = part.pos || [0, 0, 0];
    const sz = part.sz || [1, 1, 1];
    const rot = part.rot || null;
    const baseRgb = part.col || [163, 162, 165];
    const tr = Number(part.tr) || 0;
    const isSpawn = part.c === "SpawnLocation";

    const mesh = getShapeMesh(part.sh);
    const worldVerts = mesh.verts.map((v) => transformPoint(v, pos, sz, rot));
    const camVerts = worldVerts.map((wv) => worldToCamera(wv, cam));

    for (const tri of mesh.tris) {
      const w0 = worldVerts[tri[0]];
      const w1 = worldVerts[tri[1]];
      const w2 = worldVerts[tri[2]];
      const faceNormal = norm3(cross3(sub3(w1, w0), sub3(w2, w0)));

      const viewDir = camOpts.ortho ? scale3(cam.forward, -1) : sub3(cam.eye, w0);
      if (dot3(faceNormal, viewDir) <= -1e-4) continue;

      const c0 = camVerts[tri[0]];
      const c1 = camVerts[tri[1]];
      const c2 = camVerts[tri[2]];

      const shaded = shadeColor(baseRgb, faceNormal, tr, isSpawn);

      if (camOpts.ortho) {
        const p0 = projectCameraPoint(c0, camOpts, vp);
        const p1 = projectCameraPoint(c1, camOpts, vp);
        const p2 = projectCameraPoint(c2, camOpts, vp);
        rasterizeTriangle(buf, p0, p1, p2, shaded, vp);
      } else {
        if (c0[2] < zNear && c1[2] < zNear && c2[2] < zNear) continue;
        const clipped = clipTriangleNear(c0, c1, c2, zNear);
        for (const ct of clipped) {
          const p0 = projectCameraPoint(ct[0], camOpts, vp);
          const p1 = projectCameraPoint(ct[1], camOpts, vp);
          const p2 = projectCameraPoint(ct[2], camOpts, vp);
          rasterizeTriangle(buf, p0, p1, p2, shaded, vp);
        }
      }
    }

    if (isSpawn) {
      const topCenter = worldToCamera([pos[0], pos[1] + sz[1] * 0.5 + 0.5, pos[2]], cam);
      if (camOpts.ortho || topCenter[2] >= zNear) {
        const sp = projectCameraPoint(topCenter, camOpts, vp);
        const sx = Math.round(sp[0]);
        const sy = Math.round(sp[1]);
        const green = [40, 255, 140, 255];
        buf.drawLine2D(sx - 5, sy, sx + 5, sy, green, vp);
        buf.drawLine2D(sx, sy - 5, sx, sy + 5, green, vp);
      }
    }
  }

  const borderCol = [42, 52, 70, 255];
  buf.drawLine2D(vp.x, vp.y, vp.x + vp.w - 1, vp.y, borderCol);
  buf.drawLine2D(vp.x, vp.y + vp.h - 1, vp.x + vp.w - 1, vp.y + vp.h - 1, borderCol);
  buf.drawLine2D(vp.x, vp.y, vp.x, vp.y + vp.h - 1, borderCol);
  buf.drawLine2D(vp.x + vp.w - 1, vp.y, vp.x + vp.w - 1, vp.y + vp.h - 1, borderCol);

  if (title) {
    buf.drawLabelBadge(vp.x + 8, vp.y + 8, title);
  }
}

function makePresetCamera(viewName, bounds, aspect, studioCamera = null, customOpts = {}) {
  const c = bounds.center;
  const r = bounds.radius;
  const dist = Math.max(24, r * 2.15);

  if (viewName === "top") {
    const span = Math.max(bounds.size[0], bounds.size[2], 24) * 1.25;
    const orthoHeight = span;
    const orthoWidth = span * aspect;
    return {
      eye: [c[0], bounds.max[1] + Math.max(50, r * 2.5), c[2] + 0.01],
      target: c,
      up: [0, 0, -1],
      ortho: true,
      orthoWidth,
      orthoHeight,
      label: "TOP-DOWN (+X RIGHT, -Z NORTH)"
    };
  }

  if (viewName === "isometric" || viewName === "isometric_ne") {
    return {
      eye: [c[0] + dist * 0.72, c[1] + dist * 0.62, c[2] + dist * 0.72],
      target: c,
      fov: 50,
      label: "ISOMETRIC SE"
    };
  }

  if (viewName === "isometric_sw") {
    return {
      eye: [c[0] - dist * 0.72, c[1] + dist * 0.62, c[2] - dist * 0.72],
      target: c,
      fov: 50,
      label: "ISOMETRIC NW"
    };
  }

  if (viewName === "front") {
    return {
      eye: [c[0], c[1] + Math.max(6, bounds.size[1] * 0.3), c[2] + dist * 1.05],
      target: c,
      fov: 50,
      label: "FRONT (+Z VIEW)"
    };
  }

  if (viewName === "side") {
    return {
      eye: [c[0] + dist * 1.05, c[1] + Math.max(6, bounds.size[1] * 0.3), c[2]],
      target: c,
      fov: 50,
      label: "SIDE (+X VIEW)"
    };
  }

  if (viewName === "camera" && studioCamera && Array.isArray(studioCamera.pos) && Array.isArray(studioCamera.lookVector)) {
    const eye = studioCamera.pos;
    const target = add3(eye, scale3(studioCamera.lookVector, 20));
    return {
      eye,
      target,
      fov: Number(studioCamera.fov) || 65,
      label: "STUDIO CAMERA"
    };
  }

  if (viewName === "custom" && Array.isArray(customOpts.cameraPosition) && Array.isArray(customOpts.lookAt)) {
    return {
      eye: customOpts.cameraPosition,
      target: customOpts.lookAt,
      fov: Number(customOpts.fov) || 65,
      label: "CUSTOM WALKTHROUGH VIEW"
    };
  }

  return makePresetCamera("isometric", bounds, aspect);
}

export function renderMapSnapshotToPng(snapshot, options = {}) {
  const parts = Array.isArray(snapshot?.parts) ? snapshot.parts : [];
  const bounds = computeSceneBounds(parts);
  const view = String(options.view || "overview").toLowerCase();

  let width = Math.min(1200, Math.max(320, Number(options.width) || (view === "overview" ? 960 : 800)));
  let height = Math.min(900, Math.max(240, Number(options.height) || (view === "overview" ? 720 : 600)));

  const renderAtSize = (w, h) => {
    const footerH = 26;
    const contentH = h - footerH;
    const buf = new CanvasBuffer(w, h);

    if (view === "overview") {
      const hw = Math.floor(w / 2);
      const hh = Math.floor(contentH / 2);
      const panels = [
        { view: "top", vp: { x: 0, y: 0, w: hw, h: hh } },
        { view: "isometric_ne", vp: { x: hw, y: 0, w: w - hw, h: hh } },
        { view: "isometric_sw", vp: { x: 0, y: hh, w: hw, h: contentH - hh } },
        { view: "front", vp: { x: hw, y: hh, w: w - hw, h: contentH - hh } }
      ];
      for (const p of panels) {
        const aspect = p.vp.w / Math.max(1, p.vp.h);
        const camOpts = makePresetCamera(p.view, bounds, aspect, snapshot?.camera, options);
        renderViewport(buf, parts, camOpts, bounds, p.vp, camOpts.label);
      }
    } else {
      const vp = { x: 0, y: 0, w, h: contentH };
      const aspect = vp.w / Math.max(1, vp.h);
      const camOpts = makePresetCamera(view, bounds, aspect, snapshot?.camera, options);
      renderViewport(buf, parts, camOpts, bounds, vp, camOpts.label);
    }

    buf.fillRect(0, contentH, w, footerH, [14, 18, 26, 255]);
    const hudText = `PARTS: ${parts.length}/${snapshot?.totalBaseParts ?? parts.length} | SIZE: ${Math.round(bounds.size[0])}X${Math.round(bounds.size[1])}X${Math.round(bounds.size[2])} STUDS | ROOT: ${snapshot?.rootPath || "WORKSPACE"}`;
    buf.drawText(10, contentH + 9, hudText.slice(0, Math.floor((w - 20) / 6)), [210, 224, 245, 255], 1);

    return encodePng(buf.rgba, w, h);
  };

  let pngBuffer = renderAtSize(width, height);
  let base64 = pngBuffer.toString("base64");
  if (base64.length > 350_000) {
    width = Math.round(width * 0.72);
    height = Math.round(height * 0.72);
    pngBuffer = renderAtSize(width, height);
    base64 = pngBuffer.toString("base64");
  }

  return {
    pngBuffer,
    base64,
    mimeType: "image/png",
    width,
    height,
    bytes: pngBuffer.length,
    base64Bytes: base64.length,
    bounds
  };
}

export function auditMapSnapshot(snapshot, options = {}) {
  const parts = Array.isArray(snapshot?.parts) ? snapshot.parts : [];
  const floatingThreshold = Number(options.floatingThreshold) || 1.5;
  const strayDistance = Number(options.strayDistance) || 500;
  const maxIssuesPerCategory = Math.min(50, Math.max(5, Number(options.maxIssuesPerCategory) || 20));

  const aabbs = parts.map((p) => ({ part: p, box: computePartAabb(p) }));
  const bounds = computeSceneBounds(parts);

  let groundY = bounds.min[1];
  let groundPartPath = null;
  let largestFootprint = 0;
  for (const item of aabbs) {
    const dx = item.box.maxX - item.box.minX;
    const dz = item.box.maxZ - item.box.minZ;
    const footprint = dx * dz;
    if (footprint > largestFootprint) {
      largestFootprint = footprint;
      groundY = item.box.maxY;
      groundPartPath = item.part.p;
    }
  }

  const issues = [];
  const counts = {
    unanchored: 0,
    floating: 0,
    overlapping: 0,
    spawn: 0,
    stray: 0
  };

  for (const { part } of aabbs) {
    if (part.anc === false) {
      counts.unanchored++;
      if (counts.unanchored <= maxIssuesPerCategory) {
        issues.push({
          type: "unanchored_part",
          severity: "high",
          path: part.p,
          position: part.pos,
          size: part.sz,
          message: `Part '${part.n}' is unanchored (Anchored = false) and will fall or break apart during playtest.`,
          suggestion: `Set Anchored = true on '${part.p}' unless it is intentionally a dynamic physics prop.`
        });
      }
    }
  }

  const spawns = aabbs.filter((x) => x.part.c === "SpawnLocation");
  if (spawns.length === 0 && (snapshot?.rootPath === "Workspace" || !snapshot?.rootPath)) {
    counts.spawn++;
    issues.push({
      type: "missing_spawn",
      severity: "medium",
      path: "Workspace",
      message: "No SpawnLocation found in Workspace.",
      suggestion: "Add a SpawnLocation at a clear, flat area on the map so players spawn cleanly."
    });
  } else {
    for (const sp of spawns) {
      const clearMinY = sp.box.maxY + 0.2;
      const clearMaxY = sp.box.maxY + 6.0;
      for (const other of aabbs) {
        if (other.part === sp.part || other.part.colOn === false) continue;
        const overlapX = other.box.minX < sp.box.maxX - 0.1 && other.box.maxX > sp.box.minX + 0.1;
        const overlapZ = other.box.minZ < sp.box.maxZ - 0.1 && other.box.maxZ > sp.box.minZ + 0.1;
        const overlapY = other.box.minY < clearMaxY && other.box.maxY > clearMinY;
        if (overlapX && overlapZ && overlapY) {
          counts.spawn++;
          issues.push({
            type: "blocked_spawn",
            severity: "high",
            path: sp.part.p,
            blockingPath: other.part.p,
            position: sp.part.pos,
            message: `SpawnLocation '${sp.part.n}' is obstructed above by '${other.part.n}'.`,
            suggestion: `Move '${other.part.p}' or reposition SpawnLocation '${sp.part.p}' to an unobstructed area.`
          });
          break;
        }
      }
    }
  }

  if (aabbs.length > 1) {
    for (let i = 0; i < aabbs.length; i++) {
      const cur = aabbs[i];
      if (cur.part.p === groundPartPath) continue;
      if (cur.box.minY <= groundY + floatingThreshold) continue;

      let supported = false;
      for (let j = 0; j < aabbs.length; j++) {
        if (i === j) continue;
        const sup = aabbs[j];
        const verticalGap = cur.box.minY - sup.box.maxY;
        if (sup.box.minY >= cur.box.minY - 0.05 || verticalGap > floatingThreshold) continue;
        const overlapX = sup.box.maxX > cur.box.minX - 0.2 && sup.box.minX < cur.box.maxX + 0.2;
        const overlapZ = sup.box.maxZ > cur.box.minZ - 0.2 && sup.box.minZ < cur.box.maxZ + 0.2;
        if (overlapX && overlapZ) {
          supported = true;
          break;
        }
      }

      if (!supported) {
        counts.floating++;
        if (counts.floating <= maxIssuesPerCategory) {
          issues.push({
            type: "floating_part",
            severity: "medium",
            path: cur.part.p,
            position: cur.part.pos,
            size: cur.part.sz,
            gapAboveGround: Number((cur.box.minY - groundY).toFixed(2)),
            message: `Part '${cur.part.n}' appears to float ${(cur.box.minY - groundY).toFixed(1)} studs above ground with no support underneath.`,
            suggestion: `Lower '${cur.part.p}' onto a supporting surface or add pillars/supports underneath (ignore if intentionally floating, e.g. sky/obby platform).`
          });
        }
      }
    }
  }

  const checkLimit = Math.min(aabbs.length, 500);
  for (let i = 0; i < checkLimit; i++) {
    const a = aabbs[i];
    if (a.part.p === groundPartPath) continue;
    for (let j = i + 1; j < checkLimit; j++) {
      const b = aabbs[j];
      if (b.part.p === groundPartPath) continue;
      const ox = Math.min(a.box.maxX, b.box.maxX) - Math.max(a.box.minX, b.box.minX);
      if (ox <= 0.05) continue;
      const oy = Math.min(a.box.maxY, b.box.maxY) - Math.max(a.box.minY, b.box.minY);
      if (oy <= 0.05) continue;
      const oz = Math.min(a.box.maxZ, b.box.maxZ) - Math.max(a.box.minZ, b.box.minZ);
      if (oz <= 0.05) continue;

      const interVol = ox * oy * oz;
      const volA = (a.box.maxX - a.box.minX) * (a.box.maxY - a.box.minY) * (a.box.maxZ - a.box.minZ);
      const volB = (b.box.maxX - b.box.minX) * (b.box.maxY - b.box.minY) * (b.box.maxZ - b.box.minZ);
      const minVol = Math.max(1e-3, Math.min(volA, volB));
      const overlapRatio = interVol / minVol;

      if (overlapRatio > 0.35) {
        counts.overlapping++;
        if (counts.overlapping <= maxIssuesPerCategory) {
          issues.push({
            type: "overlapping_parts",
            severity: overlapRatio > 0.85 ? "high" : "low",
            path: a.part.p,
            otherPath: b.part.p,
            overlapRatio: Number(overlapRatio.toFixed(2)),
            message: `Parts '${a.part.n}' and '${b.part.n}' overlap by ${Math.round(overlapRatio * 100)}% (possible clipping or Z-fighting).`,
            suggestion: `Adjust Position or Size of '${a.part.p}' or '${b.part.p}' to eliminate clipping.`
          });
        }
      }
    }
  }

  if (aabbs.length >= 4) {
    const xs = aabbs.map((x) => x.part.pos[0]).sort((a, b) => a - b);
    const zs = aabbs.map((x) => x.part.pos[2]).sort((a, b) => a - b);
    const medX = xs[Math.floor(xs.length / 2)];
    const medZ = zs[Math.floor(zs.length / 2)];

    for (const { part } of aabbs) {
      if (part.p === groundPartPath) continue;
      const dist = Math.hypot(part.pos[0] - medX, part.pos[2] - medZ);
      if (dist > strayDistance) {
        counts.stray++;
        if (counts.stray <= maxIssuesPerCategory) {
          issues.push({
            type: "stray_part",
            severity: "low",
            path: part.p,
            position: part.pos,
            distanceFromCenter: Math.round(dist),
            message: `Part '${part.n}' is ${Math.round(dist)} studs away from the main map center.`,
            suggestion: `Verify whether '${part.p}' was misplaced or delete it if unintended.`
          });
        }
      }
    }
  }

  const groupStats = new Map();
  for (const { part, box } of aabbs) {
    const key = part.m || part.n;
    const g = groupStats.get(key) || {
      name: key,
      partCount: 0,
      minX: Infinity, minY: Infinity, minZ: Infinity,
      maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity
    };
    g.partCount++;
    g.minX = Math.min(g.minX, box.minX);
    g.minY = Math.min(g.minY, box.minY);
    g.minZ = Math.min(g.minZ, box.minZ);
    g.maxX = Math.max(g.maxX, box.maxX);
    g.maxY = Math.max(g.maxY, box.maxY);
    g.maxZ = Math.max(g.maxZ, box.maxZ);
    groupStats.set(key, g);
  }

  const topModels = Array.from(groupStats.values())
    .sort((a, b) => b.partCount - a.partCount)
    .slice(0, 20)
    .map((g) => ({
      name: g.name,
      partCount: g.partCount,
      center: [
        Number(((g.minX + g.maxX) * 0.5).toFixed(1)),
        Number(((g.minY + g.maxY) * 0.5).toFixed(1)),
        Number(((g.minZ + g.maxZ) * 0.5).toFixed(1))
      ],
      size: [
        Number((g.maxX - g.minX).toFixed(1)),
        Number((g.maxY - g.minY).toFixed(1)),
        Number((g.maxZ - g.minZ).toFixed(1))
      ]
    }));

  const penalty =
    Math.min(35, counts.unanchored * 5) +
    Math.min(25, counts.spawn * 15) +
    Math.min(20, counts.floating * 3) +
    Math.min(15, counts.overlapping * 2) +
    Math.min(5, counts.stray * 2);

  return {
    rootPath: snapshot?.rootPath || "Workspace",
    analyzedParts: parts.length,
    totalBaseParts: snapshot?.totalBaseParts ?? parts.length,
    healthScore: Math.max(0, 100 - penalty),
    bounds: {
      min: bounds.min.map((v) => Number(v.toFixed(1))),
      max: bounds.max.map((v) => Number(v.toFixed(1))),
      center: bounds.center.map((v) => Number(v.toFixed(1))),
      size: bounds.size.map((v) => Number(v.toFixed(1)))
    },
    groundY: Number(groundY.toFixed(2)),
    issueCounts: counts,
    totalIssues: counts.unanchored + counts.floating + counts.overlapping + counts.spawn + counts.stray,
    issues,
    topModels
  };
}
