import * as T from 'three/webgpu';
import type { Dp3WebGpuEngine } from '../engine.js';
import { addPark } from './park.js';
import { grandstands } from './terraces.js';
import { rigging } from './rigging.js';
import { Batch } from './geometry.js';
import { padding, wallUv, details, clearShield, frameCoating, shieldUv, roadCase, barrelUv } from './cover.js';
import { pitch } from './turf.js';
import { printSheet } from './graphics.js';
import { addCatchNet } from './net.js';

type FieldLighting = Pick<Dp3WebGpuEngine, 'scene' | 'sunLight' | 'hemiLight' | 'fillLight'>;
type Restore = () => void;
export type BlitzStudy = { dispose: Restore };

// Strip the old boundary braces from the rendered wood batch only. Interior
// glass-box frames use that very same draw call. Keep BSP brushes unchanged.
function innerWood(source: T.BufferGeometry) {
  const p = source.getAttribute('position');
  const idx = source.getIndex();
  const kept: number[] = [];
  const onRim = (i: number) => Math.abs(p.getX(i)) >= 23.999 || Math.abs(p.getZ(i)) >= 18.499;
  for (let j = 0; j < (idx?.count ?? p.count); j += 3) {
    const a = idx?.getX(j) ?? j, b = idx?.getX(j+1) ?? (j+1), c = idx?.getX(j+2) ?? (j+2);
    if (onRim(a) && onRim(b) && onRim(c)) continue;
    kept.push(a,b,c);
  }
  return source.clone().setIndex(kept);
}

export function mountBlitzOpen(field: T.Group, engine: FieldLighting, dusk=false): BlitzStudy | null {
  const meshes = new Map<string, T.Mesh>();
  for (const child of field.children) if (child instanceof T.Mesh) meshes.set(child.name,child);
  const wood = meshes.get('pball/wood1_1'), wire = meshes.get('pball/chainlink1');
  if (!wood || !wire || !meshes.has('pball/pb_gras2')) return null;
  const root = new T.Group();
  root.name = 'Blitz Open';
  root.position.y = -.25;
  const geo = new Set<T.BufferGeometry>();
  const mats = new Set<T.Material>();
  const undo: Restore[] = [];
  let mounted = true;
  const dispose = () => {
    if (!mounted) return;
    mounted = false;
    root.removeFromParent();
    for (const restore of undo.reverse()) restore();
    root.traverse(obj => {
      if (!(obj instanceof T.Mesh)) return;
      geo.add(obj.geometry);
      mats.add(obj.material);
    });
    const ownedTextures = new Set<T.Texture>();
    for (const m of mats) {
      for (const value of Object.values(m)) if (value instanceof T.Texture) ownedTextures.add(value);
      m.dispose();
    }
    for (const tex of ownedTextures) tex.dispose();
    for (const g of geo) g.dispose();
    engine.sunLight.shadow.needsUpdate = true;
  };

  try {
    const original = wood.geometry, shown = wire.visible;
    undo.push(() => { wood.geometry = original; wire.visible = shown; });
    wood.geometry = innerWood(original);
    geo.add(wood.geometry);
    wire.visible = false;

    const skin = (name: string, material: T.Material, unwrap?: (x:number,y:number,z:number,nx:number,ny:number,nz:number)=>number[]) => {
      mats.add(material);
      const obj = meshes.get('pball/'+name);
      if (!obj) return;
      const saved = obj.material, shape = obj.geometry;
      undo.push(() => { obj.material = saved; obj.geometry = shape; });
      obj.material = material;
      if (unwrap) {
        const g = shape.clone();
        const pos = g.getAttribute('position'), normal = g.getAttribute('normal');
        const uv = g.getAttribute('uv');
        for (let i=0;i<pos.count;i++) {
          const [u,v] = unwrap(pos.getX(i), pos.getY(i)+.25, pos.getZ(i),normal.getX(i),normal.getY(i),normal.getZ(i));
          uv.setXY(i,u,v);
        }
        obj.geometry = g;
        geo.add(g);
      }
    };
    skin('pb_gras2',pitch(meshes,dusk),(x,y,z)=>[.5+x/48,.5-z/37]);
    const lacquer = (color:number,roughness=.45,metalness=.26) => new T.MeshStandardMaterial({
      color,roughness,metalness,envMapIntensity:.5,
    });
    skin('wood1_1',frameCoating(),shieldUv);
    skin('grave03_4',lacquer(0x384046));
    skin('uwall1_4',lacquer(0x485661));
    skin('glass1',clearShield(),shieldUv);
    const windows = meshes.get('pball/glass1');
    if (windows) {
      const casts = windows.castShadow;
      undo.push(() => { windows.castShadow = casts; });
      windows.castShadow = false;
    }
    for(const blue of [false,true]) {
      const code = blue?'b_':'r_', color = blue?0x086bdb:0xd5242a;
      skin(code+'wood1',lacquer(color,.4,.20));
      skin(code+'brl1',roadCase(blue),barrelUv);
      skin(code+'brt1',lacquer(0x4b5861,.27,.61));
      skin(code+'metal1',lacquer(color,.4,.36));
      skin(blue?'brick2_1':'brick1_1',padding(blue),wallUv);
    }

    const metal = new Batch(), prints = new Batch();
    addCatchNet(root,metal,prints);
    details(metal);
    addPark(root,dusk);
    grandstands(root,metal,prints);
    rigging(root,metal,prints,dusk);
    metal.attach(root,'Blitz • structure',new T.MeshStandardMaterial({
      vertexColors:true, roughness:.58, metalness:.25, side:T.DoubleSide, envMapIntensity:.42,
    }),true,true);
    prints.attach(root,'Blitz • print',new T.MeshStandardMaterial({
      map:printSheet(), roughness:.72, vertexColors:true, side:T.DoubleSide, envMapIntensity:.4,
    }),false,true);

    const sun = engine.sunLight, fill = engine.fillLight, hemi = engine.hemiLight;
    for (const l of [sun,fill,hemi]) {
      const color = l.color.clone(), intensity = l.intensity, pos = l.position.clone();
      undo.push(() => { l.color.copy(color); l.intensity = intensity; l.position.copy(pos); });
    }
    const ground = hemi.groundColor.clone(), fog = engine.scene.fog;
    const oldFog = fog?.clone(), intensity = sun.shadow.intensity;
    undo.push(() => {
      hemi.groundColor.copy(ground);
      if (fog && oldFog) {
        fog.color.copy(oldFog.color);
        if (fog instanceof T.FogExp2 && oldFog instanceof T.FogExp2) fog.density = oldFog.density;
      }
      sun.shadow.intensity = intensity;
    });
    // Aim the key towards the warm opening in the existing photographic sky.
    sun.position.copy(sun.target.position).add(new T.Vector3(-26,26,-48));
    sun.color.set(0xffe6bd); sun.intensity = 4.45;
    fill.position.set(35,26,25); fill.color.set(0x9cb8df); fill.intensity = .85;
    hemi.color.set(0xd0e3ff); hemi.groundColor.set(0xb9a890); hemi.intensity = 1.48;
    if (fog instanceof T.FogExp2) { fog.color.set(0xc6d8e5); fog.density = .00365; }
    sun.shadow.intensity = .87;
    if (dusk) {
      sun.position.copy(sun.target.position).add(new T.Vector3(-34,28,-35));
      sun.color.set(0xffeddc); sun.intensity = 2.36;
      fill.position.set(28,19,24); fill.color.set(0xb6dfff); fill.intensity = 2.12;
      hemi.color.set(0xadc9ff); hemi.groundColor.set(0xb9adb7); hemi.intensity = 1.81;
      if (fog instanceof T.FogExp2) { fog.color.set(0x3d4267); fog.density=.00525; }
      const oldBg=engine.scene.backgroundIntensity;
      undo.push(()=>{engine.scene.backgroundIntensity=oldBg;});
      engine.scene.backgroundIntensity=.82;
      sun.shadow.intensity=.54;
    }
    field.add(root);
    sun.shadow.needsUpdate = true;
    return { dispose };
  } catch (e) {
    dispose();
    throw e;
  }
}
