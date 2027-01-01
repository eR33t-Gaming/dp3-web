import { afterEach, describe, expect, it, vi } from 'vitest';
import * as T from 'three/webgpu';
import { mountBlitzOpen } from '../apps/client/src/render/blitzOpen/index.js';

afterEach(() => { vi.unstubAllGlobals(); });

function fixture() {
  const field = new T.Group();
  const engine = {
    scene: new T.Scene(),
    sunLight: new T.DirectionalLight(0xffdcdc, 2.1),
    fillLight: new T.DirectionalLight(0xdcffce, .7),
    hemiLight: new T.HemisphereLight(),
  };
  engine.scene.fog = new T.FogExp2(0x172433, .0035);
  const item = (name:string, g:T.BufferGeometry = new T.BoxGeometry()) => {
    const mesh = new T.Mesh(g, new T.MeshStandardMaterial());
    mesh.name='pball/'+name;
    mesh.castShadow = true;
    field.add(mesh);
    return mesh;
  };
  // One sideline brace, one interior bunker and a frame that touches a sideline.
  const g = new T.BufferGeometry();
  g.setAttribute('position', new T.Float32BufferAttribute([
    -1,0,-18.5, 1,0,-18.5, 2,4,-18.6,
    -1,0,0, 1,0,0, 2,2,0,
    0,0,-18.5, 1,0,-16, 1,2,-18.5,
  ],3));
  g.setIndex([0,1,2,3,4,5,6,7,8]);
  g.computeVertexNormals();
  g.setAttribute('uv',new T.Float32BufferAttribute(new Float32Array(18),2));
  const wood=item('wood1_1',g), wire=item('chainlink1');
  const glass=item('glass1'),turf=item('pb_gras2');
  item('brick1_1');
  item('brick2_1');
  return {field,engine,wood,wire,glass,turf};
}

function stubCanvas() {
  const nop=()=>{};
  const gradient = () => ({addColorStop:nop});
  vi.stubGlobal('document', { createElement() {
    const el = { getContext:()=>ctx };
    const ctx:Record<string,unknown> = new Proxy({
      canvas:el,
      createImageData:(w:number,h:number)=>({data:new Uint8ClampedArray(w*h*4)}),
      createRadialGradient:gradient, createLinearGradient:gradient,
    }, {get:(o,k)=>Reflect.get(o,k)??nop});
    return el;
  }});
}

describe('Blitz Open presentation', () => {
  it('does not mount on an incompatible field', () => {
    const {engine,field,wire} = fixture();
    field.remove(wire);
    expect(mountBlitzOpen(field,engine)).toBeNull();
    expect(field.getObjectByName('Blitz Open')).toBeUndefined();
  });

  it('restores the original meshes if the browser cannot create a canvas', () => {
    const {engine,field,wood,wire}=fixture();
    const geometry=wood.geometry;
    vi.stubGlobal('document',{createElement:()=>({getContext:()=>null})});
    expect(()=>mountBlitzOpen(field,engine)).toThrow('No canvas context');
    expect(wood.geometry).toBe(geometry);
    expect(wire.visible).toBe(true);
  });

  it.each([false,true])('preserves lanes, original assets and lighting on exit, dusk = %s', (dusk)=>{
    const {field,engine,wood,wire,glass,turf}=fixture();
    const saved = {g:wood.geometry,m:turf.material,pos:engine.sunLight.position.clone(),bg:engine.scene.backgroundIntensity};
    const owned = vi.fn(), original=vi.fn();
    saved.g.addEventListener('dispose',original);
    saved.m.addEventListener('dispose',original);
    stubCanvas();
    const layer=mountBlitzOpen(field,engine,dusk)!;
    expect(layer).not.toBeNull();
    expect(wire.visible).toBe(false);
    expect(glass.castShadow).toBe(false);
    expect(Array.from(wood.geometry.index!.array)).toEqual([3,4,5,6,7,8]);
    const net=field.getObjectByName('Blitz • safety net') as T.Mesh;
    const p=net.geometry.getAttribute('position');
    let inBounds = 0;
    for(let i=0;i<p.count;i++) if(Math.abs(p.getX(i))<24 && Math.abs(p.getZ(i))<18.5) inBounds++;
    expect(inBounds).toBe(0);
    expect(p.count).toBeGreaterThan(0);
    expect(net.castShadow).toBe(false);
    expect(turf.material).not.toBe(saved.m);
    turf.material.map!.addEventListener('dispose',owned);
    layer.dispose();
    layer.dispose();
    expect(owned).toHaveBeenCalledOnce();
    expect(original).not.toHaveBeenCalled();
    expect(field.getObjectByName('Blitz Open')).toBeUndefined();
    expect(wood.geometry).toBe(saved.g);
    expect(turf.material).toBe(saved.m);
    expect(wire.visible).toBe(true);
    expect(glass.castShadow).toBe(true);
    expect(engine.sunLight.position).toEqual(saved.pos);
    expect(engine.sunLight.intensity).toBe(2.1);
    expect(engine.sunLight.shadow.intensity).toBe(1);
    expect(engine.scene.fog?.color.getHex()).toBe(0x172433);
    expect(engine.scene.backgroundIntensity).toBe(saved.bg);
  });
});
