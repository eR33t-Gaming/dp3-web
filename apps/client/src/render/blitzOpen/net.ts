import * as T from 'three/webgpu';
import { Batch, canvas, sides, surfaceTexture, type Point } from './geometry.js';
import { printUV } from './graphics.js';

function knit() {
  const ctx = canvas(256, 256);
  // Coverage averages into the alpha channel of distant mip levels. A hard
  // alpha cut would make individual threads appear and disappear in motion.
  ctx.fillStyle = '#23313b'; ctx.fillRect(0,0,256,256);
  ctx.globalCompositeOperation = 'destination-in';
  ctx.strokeStyle = 'white';
  ctx.lineWidth = 1.68;
  ctx.beginPath();
  for (let x=-256; x<=512; x+=32) {
    ctx.moveTo(x,0); ctx.lineTo(x+256,256);
    ctx.moveTo(x,0); ctx.lineTo(x-256,256);
  }
  ctx.stroke();
  return surfaceTexture(ctx, true);
}

// The BSP chainlink encloses 48 x 37 m and rises from z=-8 to z=160.
// Keep every new triangle on the boundary or outside it, including hardware.
export function addCatchNet(root: T.Group, metal: Batch, prints: Batch) {
  const mesh = new Batch();
  for (const { at: p, span, end, blue } of sides) {
    const panels = end ? 6 : 8;
    const pitch = span / panels;
    const half = span / 2;
    for (let i = 0; i <= panels; ++i) {
      const x = i*pitch - half;
      if (i === 0 || i === panels) {
        // The end wall posts service both runs of net at a corner.
        if (!end) continue;
      }
      const corner = i === 0 || i === panels;
      const u = corner ? Math.sign(x)*(half + .17) : x;
      const y = corner ? 5.64 : 5.46;
      const lift = end ? (blue ? 0x2997ff : 0xff4640) : 0xd4fa36;
      metal.post(p(u,-.35,.176), y, .077, 0x66727d, 10, .061);
      metal.post(p(u,-.09,.176), 1.55, .156, 0x17252e, 12, .14);
      metal.post(p(u,1.38,.176), 1.46, .151, lift, 12);
      metal.post(p(u,1.54,.176), 1.60, .146, 0x3a4854, 10, .086);
      for (const h of [.84,3.12,5.23]) {
        metal.post(p(u,h,.176), h+.068,.094, 0x9cabb2);
        metal.beam(p(u,h+.03,.02),p(u,h+.03,.21),.042,0x455057);
      }
      metal.post(p(u,y-.07,.176),y+.01,.077,0x171c23,8,.062);
      if (corner || i%2===0) {
        metal.beam(p(u,5.12,.20),p(u,0,2.2),.025,0x555e63);
        metal.beam(p(u,2.90,.21),p(u,0,1.37),.075,0x545f66);
      }
    }
    for (let i=0; i<panels; ++i) {
      const a = -half+i*pitch;
      const center = a+pitch/2;
      // Printed kick skirts with a continuous capped edge and stitched seams.
      metal.beam(p(a,.795,.091),p(a+pitch,.795,.091),.137,0x303d45,.119);
      metal.beam(p(a,.039,.097),p(a+pitch,.039,.097),.16,0x18232d,.078);
      const label = end ? [6, 0, 6, 6, 0, 6][i] : [6, 0, 6, 1, 6, 0, 6, 1][i];
      prints.panel(p,center,.069,.024,pitch-.025,.674,0xffffff,printUV(label));
      metal.panel(p,center,.052,.17,pitch,.744,0x26353e);
      if (end || i===3 || i===4) {
        const tint = end ? (blue ? 0x2997ff : 0xf24e42) : 0xd4fa36;
        metal.panel(p,center,.734,.016,pitch-.015,.032,tint);
      }
      const steps = 9;
      const fabric = (t:number, y: number): Point => {
        const slack = Math.sin(t*Math.PI);
        const out = .058 + slack * (.045+.12*Math.sin(y*.665));
        return p(a+t*pitch, y-slack*(y/5.25)*.124, out);
      };
      for (let k=0;k<steps;k++) {
        const t=k/steps, s=(k+1)/steps;
        for (let j=0;j<3;j++) {
          const b = .78+1.49*j, h=b+1.49;
          mesh.quad(fabric(t,b),fabric(s,b),fabric(s,h),fabric(t,h),0xffffff,
            [t*12,j*3,s*12,(j+1)*3]);
        }
        metal.beam(fabric(t,5.25),fabric(s,5.25),.052,0x26323a,.067);
        metal.beam(fabric(t,5.302),fabric(s,5.302),.012,0xadb9bd);
      }
    }
  }
  const mat = new T.MeshBasicMaterial({
    map: knit(), color: 0xdee6ea, side:T.DoubleSide, transparent:true,
    opacity:.77, depthWrite:false, forceSinglePass:true,
  });
  mesh.attach(root,'Blitz • safety net',mat).renderOrder = 1;
}
