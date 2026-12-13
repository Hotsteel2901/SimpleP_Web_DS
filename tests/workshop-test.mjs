import assert from 'node:assert/strict';
import * as THREE from 'three';
import { buildPartMesh, partFeatures, PART_DEFS, makePart, wingGeometry } from '../src/build/parts.js';
import { repairAttachments, snapSurface } from '../src/build/workshop-snap.js';
import { stockCrafts } from '../src/build/crafts.js';
import { buildCraftVisual } from '../src/flight/aircraft.js';
import { SaveManager } from '../src/core/save.js';

const vec = (x,y,z) => new THREE.Vector3(x,y,z);
const eps = (a,b) => assert.ok(Math.abs(a-b)<1e-5, `${a} ≉ ${b}`);
const wing = wingGeometry(8, 2, .12, .5, 1.5, 8);
const wingPos = wing.attributes.position;
const rows = [...Array(wingPos.count).keys()];
const zs = x => rows.filter(i=>wingPos.getX(i)===x).map(i=>wingPos.getZ(i));
eps(Math.min(...zs(0)), -1); eps(Math.max(...zs(0)), 1);
eps(Math.min(...zs(4)), 1); eps(Math.max(...zs(4)), 2);
assert.ok(rows.some(i => wingPos.getX(i)===4 && wingPos.getY(i)>.5));
assert.ok([...wing.attributes.normal.array].every(Number.isFinite));

for (const id of ['cockpit_prop','cockpit_jet','fuselage_block','fuselage_round','nose_cone','tail_cone',
  'fuselage_half','fuselage_loft','wing','wing_delta','fin','tailplane','canard','engine_prop','engine_turboprop',
  'propeller','gear_fixed','gear_retract','wheel']) {
  const part = makePart(id, [0,0,0], [0,0,0], { size: PART_DEFS[id].size.map((v,i)=>v*(1+i*.22)) });
  const m = buildPartMesh(part, { detail:false });
  assert.ok(m.children.length > 0, id);
  for (const o of m.children) {
    o.geometry.computeBoundingBox();
    assert.ok(o.geometry.boundingBox.min.toArray().every(Number.isFinite), id);
    assert.ok(o.geometry.boundingBox.max.toArray().every(Number.isFinite), id);
    assert.ok([...o.geometry.attributes.normal.array].every(Number.isFinite), id);
  }
  if (id.startsWith('gear_')) {
    const b = new THREE.Box3().setFromObject(m);
    eps(-b.min.y,partFeatures(part).gear.radius);
  }
}
const round = buildPartMesh(makePart('fuselage_round',[0,0,0],[0,0,0],{size:[2,1,3]}));
const roundSize = new THREE.Box3().setFromObject(round).getSize(vec(0,0,0));
eps(roundSize.x,2);eps(roundSize.y,1);eps(roundSize.z,3);
const lo = (rear,offset) => new THREE.Box3().setFromObject(buildPartMesh(makePart('fuselage_loft',[0,0,0],[0,0,0],{props:{rear,offset}})));
assert.ok(lo(1.4,.5).max.y>lo(.2,0).max.y);
const prop = n => buildPartMesh(makePart('propeller',[0,0,0],[0,0,0],{props:{blades:n}})).children[1].geometry.attributes.position.count;
assert.equal(prop(4),prop(2)*2);
const p = snapSurface(vec(.09,-1.02,.2), vec(0,-1,0), [1,1,1], .25, [0,0,0]);
assert.deepEqual(p.toArray(),[0,-1.522,.25]);
const parts = [{uid:1,attachedTo:2},{uid:2,attachedTo:3},{uid:3,attachedTo:1},{uid:4,attachedTo:9}];
assert.deepEqual(repairAttachments(parts).map(p=>p.attachedTo),[2,3,null,null]);
const tide = stockCrafts().find(c=>c.id==='workshop-tideline');
assert.ok(tide.parts.some(p=>p.def==='fuselage_loft'));
assert.equal(tide.parts.filter(p=>p.attachedTo==null).length,1);
assert.equal(buildCraftVisual(tide).gears.length,0);
const db = new Map();
globalThis.localStorage={getItem:k=>db.get(k),setItem:(k,v)=>db.set(k,v)};
const sm = new SaveManager();
assert.equal(sm.addCustomCraft(tide),true);
const old = new SaveManager().profile.customCrafts[0];
assert.deepEqual(old,JSON.parse(JSON.stringify(tide)));
localStorage.setItem=()=>{throw Error('quota')};
assert.equal(sm.addCustomCraft({...tide,name:'write refused'}),false);
assert.equal(sm.profile.customCrafts[0].name,tide.name);
console.log('Workshop: mesh bounds, wing stations, wheel collision alignment, snap, hierarchy, save reload and rollback PASS');
