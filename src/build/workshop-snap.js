import * as THREE from 'three';

/**
 * Snap the incoming part at the hit plane, without rounding through it.
 * Tangential axes follow the anchor's grid; the normal coordinate comes from
 * the actual intersection and incoming shape support. XYZ stays craft-local.
 */
export function snapSurface(point, normal, size, step, anchor) {
  const values = [normal.x, normal.y, normal.z];
  const axis = values.reduce((best, v, i) => Math.abs(v) > Math.abs(values[best]) ? i : best, 0);
  const sign = values[axis] < 0 ? -1 : 1;
  const xyz = point.toArray();
  for (let i = 0; i < 3; i++) {
    if (i !== axis) xyz[i] = anchor[i] + Math.round((xyz[i] - anchor[i]) / step) * step;
  }
  xyz[axis] += sign * (size[axis] / 2 + 0.002);
  return new THREE.Vector3(...xyz);
}

/** Remove missing/self/cyclic attachment metadata without changing a transform. */
export function repairAttachments(parts) {
  const byId = new Map(parts.map(p => [p.uid, p]));
  for (const p of parts) {
    if (!byId.has(p.attachedTo) || p.attachedTo === p.uid) p.attachedTo = null;
  }
  const done = new Set();
  for (const p of parts) {
    let curr = p;
    const seen = new Set();
    while (curr && !done.has(curr.uid)) {
      seen.add(curr.uid);
      if (seen.has(curr.attachedTo)) { curr.attachedTo = null; break; }
      curr = byId.get(curr.attachedTo);
    }
    for (const uid of seen) done.add(uid);
  }
  return parts;
}
