/** Original game artwork. Local +Y up, nose -Z; station sizes are normalized. */
import * as THREE from 'three';

const signPow = (a, e) => Math.sign(a) * Math.pow(Math.abs(a), e);

/** Closed, smooth procedural loft. Ring tuple: [z, width, height, dx, dy]. */
export function loft(size, stations, exponent = 1, segments = 16) {
  const [w, h, l] = size;
  const positions = [], uvs = [], indices = [];
  for (const [z, sx, sy, cx = 0, cy = 0] of stations) {
    for (let i = 0; i < segments; i++) {
      const a = i * Math.PI * 2 / segments;
      positions.push(w * (cx + sx * 0.5 * signPow(Math.cos(a), exponent)),
        h * (cy + sy * 0.5 * signPow(Math.sin(a), exponent)), z * l);
      uvs.push(i / segments, z + 0.5);
    }
  }
  for (let r = 0; r < stations.length - 1; r++) for (let i = 0; i < segments; i++) {
    const a = r * segments + i, b = r * segments + (i + 1) % segments;
    indices.push(a, b, a + segments, b, b + segments, a + segments);
  }
  for (const r of [0, stations.length - 1]) {
    const [z, , , cx = 0, cy = 0] = stations[r];
    const base = positions.length / 3;
    for (let i = 0; i < segments; i++) {
      const off = 3 * (r * segments + i);
      positions.push(...positions.slice(off, off + 3));
      uvs.push(positions[off] / w + 0.5, positions[off + 1] / h + 0.5);
    }
    const mid = positions.length / 3;
    positions.push(cx * w, cy * h, z * l);
    uvs.push(cx + 0.5, cy + 0.5);
    for (let i = 0; i < segments; i++) {
      const a = base + i, b = base + (i + 1) % segments;
      indices.push(mid, r ? a : b, r ? b : a);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(indices);
  g.computeVertexNormals();
  g.computeBoundingBox();
  return g;
}

export function skin(size, exponent = 0.42) {
  return loft(size, [[-0.5, 0.90, 0.90], [-0.445, 1, 1], [0.445, 1, 1], [0.5, 0.90, 0.90]], exponent);
}

export function noseSkin(size, rear = false) {
  const g = loft(size, [[-0.5, 0.02, 0.02], [-0.46, 0.30, 0.35], [-0.28, 0.62, 0.68],
    [0.03, 0.90, 0.95], [0.4, 1, 1], [0.5, 1, 1]]);
  if (rear) g.rotateY(Math.PI);
  return g;
}

export function cockpitSkin(size, jet) {
  const hull = loft(size, [[-0.5, 0.83, 0.60, 0, -0.05], [-0.34, 1, 0.83, 0, -0.09],
    [0.30, 1, 0.83, 0, -0.09], [0.5, 0.88, 0.7, 0, -0.13]], jet ? 0.75 : 0.57);
  const panes = loft(size, [
    [-0.29, 0.67, 0.10, 0, 0.25], [-0.16, 0.88, 0.38, 0, 0.30],
    [0.16, 0.88, 0.42, 0, 0.31], [0.29, 0.67, 0.21, 0, 0.23]
  ], jet ? 0.83 : 0.53);
  const belt = loft(size, [[-0.005, 0.895, 0.422, 0, 0.31], [0.025, 0.895, 0.426, 0, 0.31]], jet ? 0.83 : 0.53);
  return [hull, panes, belt];
}

/** Radial single blade per step (the old full-wing blade doubled odd counts). */
export function spinner(size, blades) {
  const hub = loft([size[0], size[0], size[0] * 1.6], [[-0.5, 0.08, 0.08], [-0.33, 0.65, 0.65],
    [0.15, 1, 1], [0.5, 0.91, 0.91]], 1, 12);
  const coords = [], uv = [], ix = [];
  const points = [[0.06, -0.02], [0.16, -0.053], [0.38, -0.038], [0.49, -0.015],
    [0.5, 0.016], [0.36, 0.041], [0.17, 0.056], [0.06, 0.023]];
  for (let i = 0; i < blades; i++) {
    const a = i / blades * Math.PI * 2;
    const ca = Math.cos(a), sa = Math.sin(a), off = coords.length / 3;
    for (const side of [-1, 1]) for (const [r, t] of points) {
      coords.push((ca * r - sa * t) * size[1], (sa * r + ca * t) * size[2], size[0] * (0.18 * r + 0.9 * t + side * 0.06));
      uv.push(r * 2, t * 8 + 0.5);
    }
    const n = points.length;
    for (let j = 1; j < n - 1; j++) ix.push(off, off + j + 1, off + j, off + n, off + n + j, off + n + j + 1);
    for (let j = 0; j < n; j++) {
      const p = off + j, q = off + (j + 1) % n;
      ix.push(p, q, p + n, q, q + n, p + n);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(coords, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(ix); g.computeVertexNormals();
  return [hub, g];
}

export function wheelSkin(radius, depth, y = 0) {
  const tire = new THREE.CylinderGeometry(radius, radius, depth, 16);
  const hub = new THREE.CylinderGeometry(radius * 0.50, radius * 0.50, depth * 1.12, 12);
  for (const g of [tire, hub]) { g.rotateZ(Math.PI / 2); g.translate(0, y, 0); }
  return [tire, hub];
}
