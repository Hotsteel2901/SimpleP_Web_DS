/**
 * 零件库（Procedural Parts）
 * ------------------------------------------------------------------
 * 每个零件定义 = 元数据 + 程序化几何生成函数 + 气动/功能描述。
 * 零件实例（PartInstance）：
 *   { uid, def, pos:[x,y,z](米), rot:[rx,ry,rz](度), size:[w,h,l](米), color, props:{...} }
 * 约定：机头朝 -Z，Y 向上。
 */
import * as THREE from 'three';
import { loft, skin, noseSkin, cockpitSkin, spinner, wheelSkin } from './workshop-geometry.js';
import { clamp, DEG, makePaintTexture, makeWindowTexture, makePanelTextures } from '../core/util.js';

/* ================================================================== 分类 */
export const CATEGORIES = [
  { id: 'cockpit', name: '座舱', icon: '🪟' },
  { id: 'fuselage', name: '机身', icon: '🛩' },
  { id: 'wing', name: '机翼', icon: '✈' },
  { id: 'control', name: '控制面', icon: '🎛' },
  { id: 'power', name: '动力', icon: '⚙' },
  { id: 'gear', name: '起落架', icon: '🛞' },
  { id: 'fuel', name: '燃油', icon: '⛽' },
  { id: 'weapon', name: '武器', icon: '🚀' },
  { id: 'misc', name: '其它', icon: '🧰' },
];

/* ================================================================== 材质缓存 */
const matCache = new Map();
/** 蒙皮细节贴图（全局共享一套，用 material.color 染色 —— 几十种涂装只占一份显存） */
let _panel = null;
export function panelTextures() {
  if (_panel === null) _panel = makePanelTextures(512) || { map: null, normalMap: null, roughnessMap: null };
  return _panel;
}
/** 取得（并缓存）一个标准材质。opts: {color, metalness, roughness, emissive, opacity, map, detail} */
export function getMaterial(opts = {}) {
  const key = JSON.stringify(opts);
  if (matCache.has(key)) return matCache.get(key);
  const m = new THREE.MeshStandardMaterial({
    color: opts.color ?? 0xc9d3dd,
    metalness: opts.metalness ?? 0.45,
    roughness: opts.roughness ?? 0.45,
    emissive: opts.emissive ?? 0x000000,
    emissiveIntensity: opts.emissiveIntensity ?? 1,
    transparent: (opts.opacity ?? 1) < 1,
    opacity: opts.opacity ?? 1,
    side: opts.side ?? THREE.FrontSide,
    flatShading: !!opts.flat,
  });
  if (opts.opacity != null && opts.opacity < 1) m.depthWrite = false;
  // 蒙皮细节：拼缝/铆钉/口盖的法线 + 粗糙度 + 微暗线，平面色块立刻有「金属蒙皮」的清晰度
  if (opts.detail) {
    const p = panelTextures();
    if (p.map) {
      m.map = p.map;
      m.normalMap = p.normalMap;
      m.roughnessMap = p.roughnessMap;
      m.normalScale.set(0.55, 0.55);
      m.envMapIntensity = 1.15;
    }
  }
  matCache.set(key, m);
  return m;
}
export function clearMaterialCache() {
  matCache.forEach((m) => m.dispose());
  matCache.clear();
  if (_panel) { _panel.map?.dispose(); _panel.normalMap?.dispose(); _panel.roughnessMap?.dispose(); _panel = null; }
}

/* ================================================================== 几何工具 */
const box = (w, h, l) => new THREE.BoxGeometry(w, h, l);

/**
 * 把 UV 缩放到「蒙皮细节贴图」的物理尺度（约 2.2m 一格）。
 * 不这么做的话，13m 的货机机翼和 1m 的方向舵用的是同一块 0~1 UV，
 * 拼缝密度差 10 倍 —— 看着就是「贴图糊/不一致」。BoxGeometry 按面分别缩放。
 */
export function fitUV(geo, size, tile = 2.2) {
  const uv = geo?.attributes?.uv; if (!uv) return geo;
  const [w, h, l] = size;
  if (geo.type === 'BoxGeometry') {
    // BoxGeometry：每面 4 个顶点，顺序 +X,-X,+Y,-Y,+Z,-Z
    const dims = [[l, h], [l, h], [w, l], [w, l], [w, h], [w, h]];
    for (let f = 0; f < 6; f++) {
      const su = dims[f][0] / tile, sv = dims[f][1] / tile;
      for (let i = f * 4; i < f * 4 + 4 && i < uv.count; i++) uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
    }
  } else {
    const su = Math.max(w, l) / tile, sv = Math.max(h, l) / tile;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * su, uv.getY(i) * sv);
  }
  uv.needsUpdate = true;
  return geo;
}

/** NACA 四位翼型轮廓（x: 0..1 弦向，返回 {x,y} 上半/下半） */
function nacaProfile(thick = 0.12, camber = 0.02, camberPos = 0.4, steps = 14) {
  const yt = (x) => 5 * thick * (0.2969 * Math.sqrt(x) - 0.1260 * x - 0.3516 * x * x + 0.2843 * x ** 3 - 0.1036 * x ** 4);
  const yc = (x) => camber <= 0 ? 0 : (x < camberPos
    ? (camber / (camberPos ** 2)) * (2 * camberPos * x - x * x)
    : (camber / ((1 - camberPos) ** 2)) * ((1 - 2 * camberPos) + 2 * camberPos * x - x * x));
  const top = [], bot = [];
  for (let i = 0; i <= steps; i++) {
    const x = 0.5 - 0.5 * Math.cos((i / steps) * Math.PI); // 余弦分布，前后缘密
    const t = Math.max(0, yt(x)), c = yc(x);
    top.push(new THREE.Vector2(x, c + t));
    bot.push(new THREE.Vector2(x, c - t));
  }
  return { top, bot };
}

/**
 * 生成一片机翼/尾翼（NACA 翼型挤出）。
 *
 * 机体坐标约定（机头 -Z / 上 +Y / 右 +X），与飞行力学完全一致：
 *   - 展向沿 X：±span/2，关于零件原点对称（一个零件 = 一整片翼）
 *   - 弦向沿 Z：前缘在 -chord/2、后缘在 +chord/2，弦中心正好落在零件原点
 *   - 厚度沿 Y，弯度朝上（零迎角即产生升力）
 *   - 后掠取正值时翼尖向后（+Z）移动；上反角让翼尖向上
 * @returns {THREE.BufferGeometry}
 */
export function wingGeometry(span, chord, thick = 0.12, taper = 1, sweep = 0, dihedral = 0, camber = 0.02) {
  const { top, bot } = nacaProfile(thick, camber, 0.4, 10);
  // Exact center station is essential: tip-only extrusion produces flat
  // dihedral and makes taper/sweep apply equally to the whole wing.
  const contour = [...top, ...bot.slice(1, -1).reverse()];
  const xyz = [], uv = [], ix = [], n = contour.length;
  for (const u of [-1, 0, 1]) {
    const f = Math.abs(u), x = span * 0.5 * u, c = chord * (1 - (1 - taper) * f);
    for (const p of contour) {
      xyz.push(x, p.y * c + Math.tan(dihedral * DEG) * Math.abs(x), (p.x - 0.5) * c + sweep * f);
      uv.push((u + 1) / 2, p.x);
    }
  }
  for (let r = 0; r < 2; r++) for (let i = 0; i < n; i++) {
    const a = r * n + i, b = r * n + (i + 1) % n;
    ix.push(a, b, a + n, b, b + n, a + n);
  }
  // In this contour (top leading→trailing) +X sees a counterclockwise loop.
  for (const r of [0, 2]) {
    const off = xyz.length / 3;
    for (let i = 0; i < n; i++) {
      const base = (r * n + i) * 3;
      xyz.push(xyz[base], xyz[base + 1], xyz[base + 2]);
      uv.push(contour[i].x, contour[i].y + 0.5);
    }
    for (let i = 1; i < n - 1; i++) {
      if (r) ix.push(off, off + i, off + i + 1);
      else ix.push(off, off + i + 1, off + i);
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(xyz, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(ix); geo.computeVertexNormals();
  return geo;
}

/** 圆锥/鼻锥 */
const noseCone = (r, l, seg = 14) => { const g = new THREE.ConeGeometry(r, l, seg); g.rotateX(-Math.PI / 2); return g; };
/** 圆筒（沿 Z 轴） */
const cyl = (r, l, seg = 14) => { const g = new THREE.CylinderGeometry(r, r, l, seg); g.rotateX(Math.PI / 2); return g; };

/* ================================================================== 零件定义 */
/**
 * 每个 def:
 *  id, name, cat, size:[w,h,l], mass(kg @ size), cost, hp, color,
 *  geo(size, props) -> THREE.BufferGeometry | THREE.BufferGeometry[]
 *  aero(size, props) -> { type, area, span, chord, cd0, control } | null
 *  engine/fuel/gear/weapon/float 等功能字段
 *  props: 该零件可调参数（供建造器 UI 使用）: [{key,label,min,max,step,default}]
 */
export const PART_DEFS = {
  /* ---------------------------------------------------------- 座舱 */
  cockpit_jet: {
    id: 'cockpit_jet', name: '喷气座舱', cat: 'cockpit', size: [1.1, 1.1, 2.6], mass: 80, cost: 1400, hp: 140, color: 0x2b3440,
    geo: (s) => cockpitSkin(s, true),
    glassIndex: 1,
    aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.06 }),
  },
  cockpit_prop: {
    id: 'cockpit_prop', name: '螺旋桨座舱', cat: 'cockpit', size: [1.2, 1.3, 2.2], mass: 85, cost: 1200, hp: 130, color: 0x3a4652,
    geo: (s) => cockpitSkin(s, false),
    glassIndex: 1,
    aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.07 }),
  },
  cockpit_open: {
    id: 'cockpit_open', name: '敞篷座舱', cat: 'cockpit', size: [1.0, 0.8, 1.6], mass: 48, cost: 600, hp: 80, color: 0x4a5560,
    geo: (s) => [box(s[0], s[1] * 0.7, s[2]), (() => { const g = box(s[0] * 0.9, s[1] * 0.5, s[2] * 0.5); g.translate(0, s[1] * 0.5, s[2] * 0.1); return g; })()],
    aero: (s) => ({ type: 'body', area: s[0] * s[1] * 0.7, cd0: 0.12 }),
  },
  cockpit_bubble: {
    id: 'cockpit_bubble', name: '气泡座舱', cat: 'cockpit', size: [1.3, 1.2, 2.2], mass: 92, cost: 1800, hp: 150, color: 0x39424e,
    geo: (s) => [box(s[0], s[1] * 0.8, s[2]), (() => { const g = new THREE.SphereGeometry(Math.min(s[0], s[2]) * 0.55, 16, 10, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, 0.75, 1.15); g.translate(0, s[1] * 0.4, 0); return g; })()],
    glassIndex: 1,
    aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.055 }),
  },

  /* ---------------------------------------------------------- 机身 */
  fuselage_block: {
    id: 'fuselage_block', name: '方形机身', cat: 'fuselage', size: [1.2, 1.2, 2.0], mass: 55, cost: 320, hp: 200, color: 0xd7dde3,
    geo: (s) => skin(s),
    aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.05 }),
  },
  fuselage_round: {
    id: 'fuselage_round', name: '圆形机身', cat: 'fuselage', size: [1.2, 1.2, 2.4], mass: 52, cost: 340, hp: 190, color: 0xdfe4ea,
    geo: (s) => skin(s, 1),
    aero: (s) => ({ type: 'body', area: Math.PI / 4 * s[0] * s[1], cd0: 0.04 }),
  },
  nose_cone: {
    id: 'nose_cone', name: '机鼻锥', cat: 'fuselage', size: [1.1, 1.1, 1.6], mass: 55, cost: 240, hp: 120, color: 0xe6ebf0,
    geo: (s) => noseSkin(s),
    aero: (s) => ({ type: 'body', area: Math.PI / 4 * s[0] * s[1], cd0: 0.03 }),
  },
  tail_cone: {
    id: 'tail_cone', name: '尾锥', cat: 'fuselage', size: [1.0, 1.0, 1.8], mass: 45, cost: 200, hp: 110, color: 0xe6ebf0,
    geo: (s) => noseSkin(s, true),
    aero: (s) => ({ type: 'body', area: 0.8 * (s[0] * s[1]), cd0: 0.08 }),
  },
  fuselage_half: {
    id: 'fuselage_half', name: '半高机身', cat: 'fuselage', size: [1.4, 0.6, 2.0], mass: 60, cost: 260, hp: 160, color: 0xd7dde3,
    geo: (s) => skin(s),
    aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.06 }),
  },
  boom: {
    id: 'boom', name: '尾撑杆', cat: 'fuselage', size: [0.3, 0.3, 3.0], mass: 26, cost: 120, hp: 90, color: 0xb9c2cc,
    geo: (s) => cyl(Math.min(s[0], s[1]) / 2, s[2], 10),
    aero: (s) => ({ type: 'body', area: 0.09, cd0: 0.04 }),
  },

  fuselage_loft: {
    id: 'fuselage_loft', name: '可调截面机身', cat: 'fuselage', size: [1.2, 1, 2.4],
    mass: 55, cost: 380, hp: 170, color: 0xdbe5e3,
    props: [
      { key: 'front', label: '前截面', min: 0.15, max: 1.5, step: 0.05, default: 1 },
      { key: 'rear', label: '后截面', min: 0.15, max: 1.5, step: 0.05, default: 0.75 },
      { key: 'roundness', label: '圆角', min: 0.3, max: 1, step: 0.05, default: 0.65 },
      { key: 'offset', label: '尾端抬升', min: -0.5, max: 0.5, step: 0.05, default: 0 },
    ],
    geo: (s, p) => {
      const f = p.front ?? 1, r = p.rear ?? 0.75, y = p.offset ?? 0;
      return loft(s, [[-0.5, f, f], [-0.28, f * 0.8 + 0.2, f * 0.8 + 0.2],
        [0, 1, 1, 0, y * 0.2], [0.28, (1 + r) / 2, (1 + r) / 2, 0, y * 0.6],
        [0.5, r, r, 0, y]], p.roundness ?? 0.65);
    },
    aero: (s, p) => ({ type: 'body', area: 0.82 * s[0] * s[1] * Math.max(1, p.front ?? 1, p.rear ?? 0.75) ** 2, cd0: 0.05 }),
  },

  /* ---------------------------------------------------------- 机翼 */
  wing: {
    id: 'wing', name: '机翼', cat: 'wing', size: [6, 0.22, 1.4], mass: 62, cost: 700, hp: 130, color: 0xe4e9ee,
    mainWing: true,
    props: [
      { key: 'taper', label: '收缩比', min: 0.2, max: 1, step: 0.05, default: 0.75 },
      { key: 'sweep', label: '后掠', min: -2, max: 3, step: 0.1, default: 0 },
      { key: 'dihedral', label: '上反角(°)', min: -15, max: 25, step: 1, default: 4 },
      { key: 'thick', label: '翼型厚度', min: 0.06, max: 0.2, step: 0.01, default: 0.12 },
      { key: 'camber', label: '弯度', min: 0, max: 0.08, step: 0.005, default: 0.02 },
    ],
    geo: (s, p) => wingGeometry(s[0], s[2], p.thick ?? 0.12, p.taper ?? 0.75, p.sweep ?? 0, p.dihedral ?? 4, p.camber ?? 0.02),
    aero: (s, p) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2] * (1 + (p.taper ?? 0.75)) / 2, cd0: 0.012, thick: p.thick ?? 0.12, taper: p.taper ?? 0.75, sweep: p.sweep ?? 0, dihedral: p.dihedral ?? 4, control: null }),
    // 视觉控制面
    surface: { chordFrac: 0.3, spanFrac: 0.9, type: 'aileron' },
  },
  wing_delta: {
    id: 'wing_delta', name: '三角翼', cat: 'wing', size: [6, 0.2, 3.2], mass: 78, cost: 820, hp: 130, color: 0xe4e9ee,
    mainWing: true,
    props: [
      { key: 'taper', label: '收缩比', min: 0.05, max: 0.6, step: 0.05, default: 0.15 },
      { key: 'sweep', label: '后掠', min: 1, max: 4, step: 0.1, default: 2.2 },
      { key: 'dihedral', label: '上反角(°)', min: -10, max: 10, step: 1, default: 0 },
      { key: 'thick', label: '翼型厚度', min: 0.05, max: 0.16, step: 0.01, default: 0.08 },
    ],
    geo: (s, p) => wingGeometry(s[0], s[2], p.thick ?? 0.08, p.taper ?? 0.15, p.sweep ?? 2.2, p.dihedral ?? 0, 0.01),
    aero: (s, p) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2] * 0.45, cd0: 0.014, thick: p.thick ?? 0.08, taper: p.taper ?? 0.15, sweep: p.sweep ?? 2.2, dihedral: p.dihedral ?? 0, control: null }),
    // 三角翼自身不产俯仰力矩（由升降副翼零件负责），保留 null
    surface: { chordFrac: 0.28, spanFrac: 0.85, type: 'elevon' },
  },
  tailplane: {
    id: 'tailplane', name: '水平尾翼', cat: 'wing', size: [2.6, 0.16, 1.0], mass: 20, cost: 260, hp: 80, color: 0xe4e9ee,
    props: [
      { key: 'taper', label: '收缩比', min: 0.3, max: 1, step: 0.05, default: 0.6 },
      { key: 'sweep', label: '后掠', min: -1, max: 2, step: 0.1, default: 0.5 },
      { key: 'thick', label: '翼型厚度', min: 0.06, max: 0.2, step: 0.01, default: 0.12 },
    ],
    geo: (s, p) => wingGeometry(s[0], s[2], p.thick ?? 0.12, p.taper ?? 0.6, p.sweep ?? 0.5, 0, 0),
    // incidence：尾翼安装角略负（真实飞机如此），保证巡航时尾翼产生下压配平力矩
    aero: (s, p) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2] * (1 + (p.taper ?? 0.6)) / 2, cd0: 0.014, thick: p.thick ?? 0.12, taper: p.taper ?? 0.6, sweep: p.sweep ?? 0.5, dihedral: 0, control: 'elevator', incidence: -2 }),
    surface: { chordFrac: 0.35, spanFrac: 0.95, type: 'elevator' },
  },
  fin: {
    id: 'fin', name: '垂直尾翼', cat: 'wing', size: [1.5, 0.16, 1.2], mass: 17, cost: 240, hp: 80, color: 0xe4e9ee,
    props: [
      { key: 'taper', label: '收缩比', min: 0.3, max: 1, step: 0.05, default: 0.55 },
      { key: 'sweep', label: '后掠', min: 0, max: 2.5, step: 0.1, default: 1.0 },
      { key: 'thick', label: '翼型厚度', min: 0.06, max: 0.2, step: 0.01, default: 0.1 },
    ],
    geo: (s, p) => { const g = wingGeometry(s[0], s[2], p.thick ?? 0.1, p.taper ?? 0.55, p.sweep ?? 1.0, 0, 0); g.rotateZ(Math.PI / 2); return g; },
    aero: (s, p) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2] * (1 + (p.taper ?? 0.55)) / 2, cd0: 0.014, thick: p.thick ?? 0.1, taper: p.taper ?? 0.55, sweep: p.sweep ?? 1.0, dihedral: 90, control: 'rudder' }),
    surface: { chordFrac: 0.35, spanFrac: 0.95, type: 'rudder' },
  },
  canard: {
    id: 'canard', name: '鸭翼', cat: 'wing', size: [2.2, 0.14, 0.9], mass: 16, cost: 300, hp: 75, color: 0xe4e9ee,
    props: [
      { key: 'taper', label: '收缩比', min: 0.3, max: 1, step: 0.05, default: 0.6 },
      { key: 'sweep', label: '后掠', min: 0, max: 2, step: 0.1, default: 1.0 },
    ],
    geo: (s, p) => wingGeometry(s[0], s[2], 0.1, p.taper ?? 0.6, p.sweep ?? 1.0, 0, 0.02),
    // 鸭翼安装角略正（前翼先于主翼失速，天然防深失速）
    aero: (s, p) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2] * 0.8, cd0: 0.014, thick: 0.1, taper: p.taper ?? 0.6, sweep: p.sweep ?? 1.0, dihedral: 0, control: 'elevator', incidence: 1.5 }),
    surface: { chordFrac: 0.32, spanFrac: 0.9, type: 'elevator' },
  },

  /* ---------------------------------------------------------- 控制面（独立） */
  aileron: {
    id: 'aileron', name: '副翼', cat: 'control', size: [1.4, 0.1, 0.5], mass: 16, cost: 120, hp: 45, color: 0xcfd8e0,
    geo: (s) => wingGeometry(s[0], s[2], 0.1, 1, 0, 0, 0),
    aero: (s) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2], cd0: 0.02, thick: 0.1, taper: 1, sweep: 0, dihedral: 0, control: 'aileron' }),
    surface: { chordFrac: 0.6, spanFrac: 1, type: 'aileron' },
  },
  elevator: {
    id: 'elevator', name: '升降舵', cat: 'control', size: [1.6, 0.1, 0.5], mass: 16, cost: 120, hp: 45, color: 0xcfd8e0,
    geo: (s) => wingGeometry(s[0], s[2], 0.1, 1, 0, 0, 0),
    aero: (s) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2], cd0: 0.02, thick: 0.1, taper: 1, sweep: 0, dihedral: 0, control: 'elevator' }),
    surface: { chordFrac: 0.6, spanFrac: 1, type: 'elevator' },
  },
  rudder: {
    id: 'rudder', name: '方向舵', cat: 'control', size: [1.2, 0.1, 0.6], mass: 14, cost: 120, hp: 45, color: 0xcfd8e0,
    geo: (s) => { const g = wingGeometry(s[0], s[2], 0.1, 1, 0, 0, 0); g.rotateZ(Math.PI / 2); return g; },
    aero: (s) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2], cd0: 0.02, thick: 0.1, taper: 1, sweep: 0, dihedral: 90, control: 'rudder' }),
    surface: { chordFrac: 0.6, spanFrac: 1, type: 'rudder' },
  },
  flap: {
    id: 'flap', name: '襟翼', cat: 'control', size: [1.6, 0.1, 0.55], mass: 18, cost: 140, hp: 45, color: 0xcfd8e0,
    geo: (s) => wingGeometry(s[0], s[2], 0.12, 1, 0, 0, 0.03),
    aero: (s) => ({ type: 'wing', span: s[0], chord: s[2], area: s[0] * s[2], cd0: 0.02, thick: 0.12, taper: 1, sweep: 0, dihedral: 0, control: 'flap' }),
    surface: { chordFrac: 0.55, spanFrac: 1, type: 'flap' },
  },
  airbrake: {
    id: 'airbrake', name: '减速板', cat: 'control', size: [1.2, 0.08, 0.8], mass: 20, cost: 180, hp: 50, color: 0x8d99a6,
    geo: (s) => box(s[0], s[1], s[2]),
    aero: (s) => ({ type: 'plate', span: s[0], chord: s[2], area: s[0] * s[2], cd0: 0.9, control: 'airbrake' }),
  },

  /* ---------------------------------------------------------- 动力 */
  engine_prop: {
    id: 'engine_prop', name: '活塞发动机', cat: 'power', size: [0.9, 0.9, 1.2], mass: 155, cost: 2600, hp: 120, color: 0x2f3742,
    props: [
      { key: 'cylinders', label: '气缸数', min: 2, max: 12, step: 1, default: 4 },
      { key: 'power', label: '排量/功率', min: 0.5, max: 2.5, step: 0.05, default: 1 },
    ],
    geo: (s, p) => {
      const parts = [loft(s, [[-0.5,0.78,0.79],[-0.38,0.99,0.99],[0.38,1,1],[0.5,0.83,0.84]], 0.56, 12)];
      const n = Math.round(clamp(p.cylinders ?? 4, 2, 12));
      for (let i = 0; i < n; i++) {
        const a = (i / n) * Math.PI * 2;
        const g = new THREE.CylinderGeometry(s[0] * 0.1, s[0] * 0.1, s[1] * 0.55, 6);
        g.translate(Math.cos(a) * s[0] * 0.42, 0, Math.sin(a) * s[0] * 0.42);
        parts.push(g);
      }
      return parts;
    },
    engine: (s, p) => { const pw = 90000 * (p.power ?? 1) * (1 + (p.cylinders ?? 4) * 0.05); return { type: 'prop', power: pw, staticThrust: pw / 32, vMax: 108, maxRpm: 2800, propRadius: 1.0, fuelRate: 0.012 * (p.power ?? 1) }; },
  },
  engine_jet: {
    id: 'engine_jet', name: '涡喷发动机', cat: 'power', size: [0.95, 0.95, 2.4], mass: 320, cost: 5200, hp: 150, color: 0x39424e,
    props: [{ key: 'power', label: '推力等级', min: 0.4, max: 3, step: 0.05, default: 1 }],
    geo: (s) => {
      const r = Math.min(s[0], s[1]) / 2;
      const parts = [cyl(r, s[2], 16), (() => { const g = new THREE.TorusGeometry(r * 0.98, r * 0.14, 8, 18); return g; })()];
      const inner = cyl(r * 0.72, s[2] * 1.04, 14);
      parts.push(inner);
      return parts;
    },
    // 静态推力标定：原 26000N 对标真实 J85 涡喷(12.7kN)的两倍，导致常规喷气机
    // 推重比高达 1.4~2.0（实测 Warhound 2.03），满油门平衡速度冲到 175~200m/s，
    // 远超设计巡航速度(73~88m/s)，配平在高速区完全失效 → 「松手就爬升/掉高」。
    // 实测最合理的一点：静态推力取 11000N，vMax 330（Ma0.97 海平面），
    // 常规喷气机平衡速度落到 110~130m/s，与设计速度同量级，长周期可收敛。
    // vMax 330 -> 300：让推力曲线在平衡点附近更陡，长周期的恢复力更强。
    // 涡喷在平衡点附近若 T/D 曲线太平（推力随速度变化小），速度一扰动就回不来，
    // 表现为「松手后慢慢加速、越飞越低」（实测 Warhound 30s 掉高 345m）。
    engine: (s, p) => { const t = 11000 * (p.power ?? 1); return { type: 'jet', thrust: t, staticThrust: t, vMax: 300, maxRpm: 1, fuelRate: 0.02 * (p.power ?? 1) }; },
  },
  engine_turboprop: {
    id: 'engine_turboprop', name: '涡桨发动机', cat: 'power', size: [0.9, 0.9, 2.0], mass: 260, cost: 4400, hp: 140, color: 0x39424e,
    props: [{ key: 'power', label: '功率等级', min: 0.5, max: 2.5, step: 0.05, default: 1 }],
    geo: (s) => loft(s, [[-0.5,0.54,0.58],[-0.37,0.87,0.88],[-0.06,1,1],[0.31,0.92,0.96],[0.5,0.63,0.70]], 0.86),
    engine: (s, p) => { const pw = 160000 * (p.power ?? 1); return { type: 'turboprop', power: pw, staticThrust: pw / 30, vMax: 155, maxRpm: 2000, propRadius: 1.4, fuelRate: 0.016 * (p.power ?? 1) }; },
  },
  engine_electric: {
    id: 'engine_electric', name: '电动机', cat: 'power', size: [0.5, 0.5, 0.7], mass: 60, cost: 1800, hp: 80, color: 0x2a3340,
    props: [{ key: 'power', label: '功率等级', min: 0.4, max: 2, step: 0.05, default: 1 }],
    geo: (s) => cyl(Math.min(s[0], s[1]) / 2, s[2], 12),
    engine: (s, p) => { const pw = 45000 * (p.power ?? 1); return { type: 'electric', power: pw, staticThrust: pw / 40, vMax: 82, maxRpm: 3000, propRadius: 0.8, fuelRate: 0.004, battery: 200 }; },
  },
  propeller: {
    id: 'propeller', name: '螺旋桨', cat: 'power', size: [0.25, 1.2, 1.2], mass: 34, cost: 420, hp: 60, color: 0x22262c,
    props: [{ key: 'blades', label: '桨叶数', min: 2, max: 6, step: 1, default: 3 }],
    geo: (s, p) => spinner(s, Math.round(clamp(p.blades ?? 3, 2, 6))),
    isPropeller: true,
  },
  ducted_fan: {
    id: 'ducted_fan', name: '涵道风扇', cat: 'power', size: [1.3, 1.3, 0.6], mass: 70, cost: 900, hp: 70, color: 0x2b333d,
    geo: (s) => [cyl(Math.min(s[0], s[1]) / 2, s[2], 16), (() => { const g = new THREE.TorusGeometry(Math.min(s[0], s[1]) / 2, 0.07, 8, 20); return g; })()],
    isPropeller: true, fanThrust: 9000,
  },
  transmission: {
    id: 'transmission', name: '变速箱', cat: 'power', size: [0.6, 0.6, 0.8], mass: 90, cost: 1400, hp: 90, color: 0x3d4653,
    props: [{ key: 'gears', label: '档位数', min: 1, max: 6, step: 1, default: 3 }],
    geo: (s) => box(s[0], s[1], s[2]),
    transmission: (s, p) => ({ gears: Math.round(p.gears ?? 3) }),
  },
  rocket: {
    id: 'rocket', name: '火箭助推器', cat: 'power', size: [0.5, 0.5, 1.6], mass: 120, cost: 1500, hp: 70, color: 0x9aa4ae,
    props: [{ key: 'boost', label: '推力', min: 0.5, max: 3, step: 0.1, default: 1 }],
    geo: (s) => [cyl(Math.min(s[0], s[1]) / 2, s[2], 12), noseCone(Math.min(s[0], s[1]) / 2, s[2] * 0.5, 12)],
    engine: (s, p) => { const t = 24000 * (p.boost ?? 1); return { type: 'rocket', thrust: t, staticThrust: t, vMax: 400, fuelRate: 0.14, burnTime: 14 }; },
  },

  /* ---------------------------------------------------------- 起落架 */
  gear_fixed: {
    id: 'gear_fixed', name: '固定起落架', cat: 'gear', size: [0.16, 0.7, 0.16], mass: 22, cost: 260, hp: 60, color: 0x8b95a1,
    props: [{ key: 'wheelSize', label: '机轮直径', min: 0.24, max: 0.9, step: 0.02, default: 0.44 }],
    geo: (s, p) => {
      const wr = (p.wheelSize ?? 0.44) / 2;
      const strut = skin([s[0], s[1] * 0.78, s[2]], 0.58);
      strut.translate(0, s[1] * 0.11, 0);
      const axle = box(s[0] * 0.5, s[0] * 0.5, s[2] * 2.2);
      axle.translate(0, -s[1] * 0.39, 0);
      return [strut, axle, ...wheelSkin(wr, s[0] * 1.5, -s[1] * 0.39)];
    },
    tireIndex: 2, hubIndex: 3,
    gear: (s, p) => ({ radius: s[1] * 0.39 + (p.wheelSize ?? 0.44) / 2, travel: 0.26, stiffness: 34000, damping: 6800, retractable: false }),
  },
  gear_retract: {
    id: 'gear_retract', name: '可收放起落架', cat: 'gear', size: [0.18, 0.9, 0.18], mass: 34, cost: 720, hp: 70, color: 0x79838f,
    props: [{ key: 'wheelSize', label: '机轮直径', min: 0.24, max: 1.0, step: 0.02, default: 0.5 }],
    geo: (s, p) => {
      const wr = (p.wheelSize ?? 0.5) / 2;
      const strut = skin([s[0], s[1] * 0.8, s[2]], 0.58);
      strut.translate(0, s[1] * 0.1, 0);
      const door = box(s[0] * 0.5, s[1] * 0.8, s[2] * 0.4);
      door.translate(s[0] * 0.7, s[1] * 0.1, 0);
      return [strut, door, ...wheelSkin(wr, s[0] * 1.5, -s[1] * 0.4)];
    },
    tireIndex: 2, hubIndex: 3,
    gear: (s, p) => ({ radius: s[1] * 0.4 + (p.wheelSize ?? 0.5) / 2, travel: 0.34, stiffness: 42000, damping: 8200, retractable: true }),
  },
  wheel: {
    id: 'wheel', name: '轮胎', cat: 'gear', size: [0.22, 0.6, 0.6], mass: 26, cost: 180, hp: 60, color: 0x1b1e22,
    props: [{ key: 'size', label: '轮胎直径', min: 0.3, max: 1.6, step: 0.05, default: 0.6 }],
    geo: (s, p) => wheelSkin((p.size ?? 0.6) / 2, s[0]),
    tireIndex: 0, hubIndex: 1,
    gear: (s, p) => ({ radius: (p.size ?? 0.6) / 2, travel: 0.18, stiffness: 26000, damping: 5200, retractable: false, powered: true }),
  },
  ski: {
    id: 'ski', name: '雪橇', cat: 'gear', size: [0.3, 0.12, 1.6], mass: 24, cost: 200, hp: 55, color: 0xb6c0cb,
    geo: (s) => { const g = box(s[0], s[1], s[2]); const tip = noseCone(s[0] * 0.6, s[2] * 0.3, 8); tip.rotateX(-Math.PI / 2); tip.translate(0, 0, -s[2] * 0.6); return [g, tip]; },
    gear: (s) => ({ radius: 0.2, travel: 0.24, stiffness: 34000, damping: 6000, retractable: false, ski: true }),
  },
  float: {
    id: 'float', name: '浮筒', cat: 'gear', size: [0.6, 0.5, 2.6], mass: 60, cost: 640, hp: 90, color: 0xdadfe5,
    geo: (s) => { const g = cyl(Math.min(s[0], s[1]) / 2, s[2], 12); g.scale(1, 1, 1); const nose = noseCone(Math.min(s[0], s[1]) / 2, s[2] * 0.45, 12); nose.translate(0, 0, -s[2] * 0.7); return [g, nose]; },
    gear: (s) => ({ radius: 0.26, travel: 0.3, stiffness: 46000, damping: 8600, retractable: false, float: true }),
  },

  /* ---------------------------------------------------------- 燃油 */
  fuel_tank: {
    id: 'fuel_tank', name: '油箱', cat: 'fuel', size: [1.0, 0.7, 1.6], mass: 26, cost: 300, hp: 110, color: 0xb0b8c0,
    props: [{ key: 'capacity', label: '容量(L)', min: 40, max: 2000, step: 20, default: 300 }],
    geo: (s) => box(s[0], s[1], s[2]),
    fuel: (s, p) => ({ capacity: p.capacity ?? 300 }),
    aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.05 }),
  },
  drop_tank: {
    id: 'drop_tank', name: '副油箱', cat: 'fuel', size: [0.6, 0.6, 2.0], mass: 30, cost: 260, hp: 70, color: 0xc4ccd4,
    props: [{ key: 'capacity', label: '容量(L)', min: 50, max: 800, step: 10, default: 300 }],
    geo: (s) => cyl(Math.min(s[0], s[1]) / 2, s[2], 12),
    fuel: (s, p) => ({ capacity: p.capacity ?? 300, jettison: true }),
  },
  battery: {
    id: 'battery', name: '电池组', cat: 'fuel', size: [0.7, 0.5, 1.0], mass: 80, cost: 900, hp: 90, color: 0x2f3b47,
    props: [{ key: 'capacity', label: '电量(kWh)', min: 20, max: 400, step: 10, default: 120 }],
    geo: (s) => box(s[0], s[1], s[2]),
    fuel: (s, p) => ({ capacity: (p.capacity ?? 120) * 0.6, electric: true }),
  },

  /* ---------------------------------------------------------- 武器 */
  cannon: {
    id: 'cannon', name: '机炮', cat: 'weapon', size: [0.24, 0.24, 2.0], mass: 90, cost: 1200, hp: 60, color: 0x2b2f34,
    props: [{ key: 'caliber', label: '口径(mm)', min: 12, max: 40, step: 1, default: 20 }],
    geo: (s) => [cyl(s[0] * 0.5, s[2], 10), (() => { const g = cyl(s[0] * 0.75, s[2] * 0.4, 10); g.translate(0, 0, s[2] * 0.3); return g; })()],
    weapon: (s, p) => ({ type: 'gun', rpm: 900, speed: 900, damage: 6 + (p.caliber ?? 20) * 0.5, spread: 0.006, ammo: 1200 }),
  },
  machine_gun: {
    id: 'machine_gun', name: '机枪', cat: 'weapon', size: [0.16, 0.16, 1.2], mass: 32, cost: 520, hp: 40, color: 0x33383e,
    geo: (s) => cyl(s[0] * 0.5, s[2], 8),
    weapon: (s) => ({ type: 'gun', rpm: 1400, speed: 850, damage: 4, spread: 0.012, ammo: 2000 }),
  },
  missile_rail: {
    id: 'missile_rail', name: '导弹挂架', cat: 'weapon', size: [0.3, 0.2, 1.6], mass: 34, cost: 500, hp: 50, color: 0x555f6b,
    props: [{ key: 'missiles', label: '挂弹数', min: 1, max: 4, step: 1, default: 2 }],
    geo: (s, p) => {
      const arr = [box(s[0], s[1], s[2])];
      const n = Math.round(clamp(p.missiles ?? 2, 1, 4));
      for (let i = 0; i < n; i++) {
        const m = new THREE.Group();
        const body = cyl(0.09, 1.4, 8); body.translate(0, 0, 0);
        arr.push(body);
      }
      return arr;
    },
    weapon: (s, p) => ({ type: 'missile', count: Math.round(p.missiles ?? 2), damage: 90, guidance: 'ir', speed: 320, life: 22 }),
  },
  bomb: {
    id: 'bomb', name: '炸弹', cat: 'weapon', size: [0.36, 0.36, 1.3], mass: 140, cost: 900, hp: 60, color: 0x4e5660,
    props: [{ key: 'count', label: '数量', min: 1, max: 6, step: 1, default: 2 }],
    geo: (s) => [cyl(Math.min(s[0], s[1]) / 2, s[2], 10), (() => { const g = noseCone(Math.min(s[0], s[1]) / 2, s[2] * 0.4, 10); g.translate(0, 0, -s[2] * 0.65); return g; })()],
    weapon: (s, p) => ({ type: 'bomb', count: Math.round(p.count ?? 2), damage: 160 }),
  },
  flare: {
    id: 'flare', name: '干扰弹发射器', cat: 'weapon', size: [0.3, 0.3, 0.6], mass: 28, cost: 700, hp: 45, color: 0x4a525c,
    geo: (s) => box(s[0], s[1], s[2]),
    weapon: (s) => ({ type: 'flare', count: 24 }),
  },

  /* ---------------------------------------------------------- 其它 */
  decoupler: {
    id: 'decoupler', name: '分离器', cat: 'misc', size: [1.0, 1.0, 0.25], mass: 26, cost: 300, hp: 80, color: 0xffb347,
    geo: (s) => box(s[0], s[1], s[2]),
    decoupler: true,
  },
  parachute: {
    id: 'parachute', name: '降落伞', cat: 'misc', size: [0.3, 0.3, 0.5], mass: 18, cost: 320, hp: 40, color: 0xd9dee3,
    geo: (s) => cyl(s[0] * 0.5, s[2], 8),
    chute: { drag: 900 },
  },
  cargo_box: {
    id: 'cargo_box', name: '货箱', cat: 'misc', size: [1.1, 1.0, 1.4], mass: 120, cost: 200, hp: 120, color: 0x9c7b4a,
    geo: (s) => box(s[0], s[1], s[2]),
    cargo: true, aero: (s) => ({ type: 'body', area: s[0] * s[1], cd0: 0.3 }),
  },
  seat: {
    id: 'seat', name: '座椅/飞行员', cat: 'misc', size: [0.5, 0.9, 0.5], mass: 85, cost: 150, hp: 50, color: 0x2f6f4f,
    geo: (s) => [box(s[0], s[1] * 0.4, s[2]), (() => { const g = box(s[0] * 0.9, s[1] * 0.55, s[2] * 0.3); g.translate(0, s[1] * 0.4, s[2] * 0.3); return g; })()],
    pilot: true,
  },
  light: {
    id: 'light', name: '航行灯', cat: 'misc', size: [0.16, 0.16, 0.16], mass: 4, cost: 90, hp: 15, color: 0xfff2b0,
    geo: (s) => new THREE.SphereGeometry(Math.max(s[0], s[1]) * 0.5, 10, 8),
    light: true,
  },
  antenna: {
    id: 'antenna', name: '天线', cat: 'misc', size: [0.08, 0.9, 0.08], mass: 6, cost: 70, hp: 20, color: 0x9aa3ad,
    geo: (s) => cyl(s[0] * 0.5, s[1], 6),
  },
  radar: {
    id: 'radar', name: '雷达罩', cat: 'misc', size: [0.8, 0.5, 0.8], mass: 32, cost: 800, hp: 60, color: 0xbfc7cf,
    geo: (s) => { const g = new THREE.SphereGeometry(Math.min(s[0], s[2]) * 0.5, 14, 8, 0, Math.PI * 2, 0, Math.PI / 2); g.scale(1, 0.6, 1); return g; },
    radar: true,
  },
  weight: {
    id: 'weight', name: '配重块', cat: 'misc', size: [0.5, 0.3, 0.5], mass: 200, cost: 60, hp: 80, color: 0x6d7681,
    props: [{ key: 'mass', label: '质量(kg)', min: 10, max: 800, step: 10, default: 200 }],
    geo: (s) => box(s[0], s[1], s[2]),
  },
  pilot_chad: {
    id: 'pilot_chad', name: 'Major Chad', cat: 'misc', size: [0.6, 1.8, 0.6], mass: 92, cost: 0, hp: 60, color: 0x3a7d4f,
    geo: (s) => {
      const parts = [];
      const torso = box(s[0] * 0.9, s[1] * 0.34, s[2] * 0.7); torso.translate(0, s[1] * 0.12, 0); parts.push(torso);
      const head = new THREE.SphereGeometry(s[0] * 0.42, 12, 10); head.translate(0, s[1] * 0.36, 0); parts.push(head);
      const legL = box(s[0] * 0.3, s[1] * 0.4, s[2] * 0.3); legL.translate(-s[0] * 0.22, -s[1] * 0.3, 0); parts.push(legL);
      const legR = box(s[0] * 0.3, s[1] * 0.4, s[2] * 0.3); legR.translate(s[0] * 0.22, -s[1] * 0.3, 0); parts.push(legR);
      const armL = box(s[0] * 0.2, s[1] * 0.32, s[2] * 0.22); armL.translate(-s[0] * 0.58, s[1] * 0.12, 0); parts.push(armL);
      const armR = box(s[0] * 0.2, s[1] * 0.32, s[2] * 0.22); armR.translate(s[0] * 0.58, s[1] * 0.12, 0); parts.push(armR);
      return parts;
    },
    pilot: true, isChad: true,
  },
};

/** 便捷：取得某个零件的默认属性 */
export function defaultProps(defId) {
  const d = PART_DEFS[defId]; const o = {};
  (d?.props || []).forEach((p) => { o[p.key] = p.default; });
  return o;
}

/** 创建一个零件实例 */
export function makePart(defId, pos = [0, 0, 0], rot = [0, 0, 0], opts = {}) {
  const d = PART_DEFS[defId];
  if (!d) throw new Error('未知零件: ' + defId);
  return {
    uid: opts.uid ?? (makePart._n = (makePart._n || 0) + 1),
    def: defId,
    pos: pos.slice(), rot: rot.slice(),
    size: (opts.size ?? d.size).slice(),
    color: opts.color ?? '#' + new THREE.Color(d.color).getHexString(),
    props: { ...defaultProps(defId), ...(opts.props || {}) },
    attachedTo: opts.attachedTo ?? null,
  };
}

/** 零件质量（kg），考虑尺寸与 props */
export function partMass(part) {
  const d = PART_DEFS[part.def]; if (!d) return 0;
  let m = d.mass;
  const base = d.size;
  if (d.cat === 'wing' || d.cat === 'control') {
    // 翼面按平面面积缩放（包围盒体积会严重高估）
    m *= (part.size[0] * part.size[2]) / Math.max(1e-6, base[0] * base[2]);
  } else {
    m *= (part.size[0] * part.size[1] * part.size[2]) / Math.max(1e-6, base[0] * base[1] * base[2]);
  }
  if (d.props?.some((p) => p.key === 'mass')) m = part.props.mass ?? m;
  if (d.fuel) m += (part.props.capacity ?? 300) * 0.8; // 满油
  if (d.weapon?.type === 'missile') m += (part.props.missiles ?? 2) * 90;
  if (d.weapon?.type === 'bomb') m += (part.props.count ?? 2) * 140;
  return Math.max(1, m);
}
export function partCost(part) {
  const d = PART_DEFS[part.def]; if (!d) return 0;
  let c = d.cost;
  if (d.engine) c *= (part.props.power ?? part.props.boost ?? 1);
  if (d.fuel) c += (part.props.capacity ?? 300) * 1.2;
  if (d.weapon) c += ((part.props.missiles ?? part.props.count ?? 0) * 400);
  return Math.round(c);
}

/** 生成零件网格（不加入场景），返回 THREE.Group */
export function buildPartMesh(part, opts = {}) {
  const d = PART_DEFS[part.def];
  const group = new THREE.Group();
  group.name = 'part:' + part.def + ':' + part.uid;
  if (!d) return group;
  let geos = [];
  try { geos = d.geo(part.size, part.props) || []; } catch (e) { console.warn('[parts] geo 失败', part.def, e); geos = [box(...part.size)]; }
  if (!Array.isArray(geos)) geos = [geos];

  const color = new THREE.Color(part.color || '#c9d3dd');
  const detailOn = opts.detail !== false;
  geos.forEach((g, i) => {
    if (!g) return;
    if (detailOn) fitUV(g, part.size);
    let mat;
    if (d.glassIndex === i) {
      // 座舱玻璃：高反射 + 低粗糙，配合环境贴图才像玻璃而不是蓝塑料
      mat = getMaterial({ color: 0x9ec8e8, metalness: 0.9, roughness: 0.04, opacity: 0.42, side: THREE.DoubleSide });
    } else if (d.light && i === 0) {
      mat = new THREE.MeshStandardMaterial({ color: color, emissive: color, emissiveIntensity: 2.6, metalness: 0.2, roughness: 0.25 });
    } else if (i === d.tireIndex) {
      mat = getMaterial({ color: 0x20252b, metalness: 0.0, roughness: 0.93 });
    } else if (i === d.hubIndex) {
      mat = getMaterial({ color: 0xa8b2bc, metalness: 0.65, roughness: 0.38 });
    } else if (d.isPropeller && i > 0) {
      mat = getMaterial({ color: 0x1c2026, metalness: 0.5, roughness: 0.35, detail: detailOn });
    } else if (opts.painted !== false) {
      mat = getMaterial({ color: color.getHex(), metalness: 0.42, roughness: 0.4, detail: detailOn });
    } else {
      mat = getMaterial({ color: 0xbfc7cf, metalness: 0.6, roughness: 0.38, detail: detailOn });
    }
    const mesh = new THREE.Mesh(g, mat);
    mesh.castShadow = opts.shadows !== false;
    mesh.receiveShadow = true;
    mesh.userData.partIndex = i;
    group.add(mesh);
  });
  group.userData.part = part;
  return group;
}

/** 取得零件的功能描述聚合 */
export function partFeatures(part) {
  const d = PART_DEFS[part.def]; if (!d) return {};
  return {
    mainWing: !!d.mainWing,
    aero: d.aero ? d.aero(part.size, part.props) : null,
    engine: d.engine ? d.engine(part.size, part.props) : null,
    fuel: d.fuel ? d.fuel(part.size, part.props) : null,
    gear: d.gear ? d.gear(part.size, part.props) : null,
    weapon: d.weapon ? d.weapon(part.size, part.props) : null,
    chute: d.chute || null,
    decoupler: !!d.decoupler,
    cargo: !!d.cargo,
    pilot: !!d.pilot,
    transmission: d.transmission ? d.transmission(part.size, part.props) : null,
  };
}

/**
 * 渲染可动控制面（视觉）：返回铰链 Group 数组（副翼/升降舵可能是左右两块）。
 *
 * 摆放规则（与 wingGeometry 的坐标约定一致）：
 *   - 铰链线在控制面前缘（= 翼面后缘往前 chordFrac*c）
 *   - 主翼的副翼/升降副翼分左右两块，各占单侧展长的 35%（真实布局）
 *   - 方向舵做成竖直面，绕 Y 轴偏转
 */
export function buildControlSurfaces(part) {
  const d = PART_DEFS[part.def];
  if (!d?.surface) return [];
  const { chordFrac, spanFrac, type } = d.surface;
  const [w, , l] = part.size;
  const vertical = (type === 'rudder');
  const chord = l * chordFrac;
  const zHinge = l * 0.5 - chord;                 // 铰链所在的 z（零件坐标）
  const mat = getMaterial({ color: new THREE.Color(part.color || '#cfd8e0').multiplyScalar(0.85).getHex(), metalness: 0.5, roughness: 0.38, detail: true });

  const mk = (centerX, span) => {
    const geo = wingGeometry(Math.max(0.12, span), chord, 0.12, 0.9, 0, 0, 0.01);
    fitUV(geo, [Math.max(0.12, span), 0.12, chord]);
    if (vertical) geo.rotateZ(Math.PI / 2);        // 展向 -> Y（竖直舵面）
    const mesh = new THREE.Mesh(geo, mat);
    mesh.castShadow = true; mesh.receiveShadow = true;
    mesh.position.set(0, 0, chord * 0.5);          // 相对铰链：向后再走半个控制面弦长
    const hinge = new THREE.Group();
    hinge.position.set(centerX, 0, zHinge);
    hinge.add(mesh);
    hinge.userData.controlType = type;
    return hinge;
  };

  const out = [];
  if (vertical || type === 'elevator' || type === 'flap') {
    out.push(mk(0, w * spanFrac));                 // 整体一块（水平尾翼/襟翼/方向舵）
  } else {
    // 副翼 / 升降副翼：左右各一块，位于单侧展长的外侧 35%
    const aLen = w * 0.175;
    const cx = w * 0.5 - aLen * 0.5;
    out.push(mk(cx, aLen), mk(-cx, aLen));
  }
  return out;
}
