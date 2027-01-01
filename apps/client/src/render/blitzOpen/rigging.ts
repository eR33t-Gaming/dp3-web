import * as T from 'three/webgpu';
import { Batch, canvas, sides, surfaceTexture, type Surface, type Point } from './geometry.js';
import { printUV } from './graphics.js';

const steel=0x808c94, dark=0x26313a;
function bankTexture(){
  const ctx=canvas(768,320);
  ctx.fillStyle='#202a39';ctx.fillRect(0,0,768,320);
  for(let col=0;col<8;col++) for(let row=0;row<4;row++){
    const x=col*96,y=row*80;
    ctx.fillStyle='#919da2';ctx.fillRect(x+6,y+5,84,70);
    ctx.fillStyle='#e6f4ff';ctx.fillRect(x+9,y+9,78,62);
    ctx.fillStyle= (col*3+row)%8===4 ? '#d6edf6':'#ffffff';ctx.fillRect(x+11,y+12,74,55);
    ctx.fillStyle='#abc0d5';ctx.fillRect(x+9,y+40,78,2);
    ctx.fillStyle='#526472';ctx.fillRect(x+9,y+69,78,3);
  }
  return surfaceTexture(ctx);
}

function truss(p:Surface,metal:Batch,lights:Batch,halos:Batch){
  // Welded triangular tower with a service platform below the bank.
  const legs = [[-.51,.28],[.51,.28],[0,1.06]];
  for(const [x,d] of legs)metal.post(p(x,-.14,d),13.8,.077,steel,7,.068);
  for(let i=0;i<11;i++) {
    const h=i*1.19;
    for(let j=0;j<3;j++){
      const [x,d]=legs[j], [xx,dd]=legs[(j+1)%3];
      metal.beam(p(x,h,d),p(xx,h,dd),.056,steel);
      metal.beam(p(x,h+(i%2)*1.19,d),p(xx,h+(1-i%2)*1.19,dd),.045,steel);
    }
  }
  metal.beam(p(-1.27,12.31,.3),p(1.27,12.31,.3),1.78,dark,.16);
  metal.beam(p(-2.52,13.57,.15),p(2.52,13.57,.15),.37,dark,.29);
  metal.beam(p(-1.99,13.48,.2),p(-.48,11.41,.26),.135,steel);
  metal.beam(p(1.99,13.48,.2),p(.48,11.41,.26),.135,steel);
  const point=(x:number,y:number,d:number)=>p(x,y+13.83,d-y*.38);
  const front: Surface=(x,y,d)=>point(x,y,d-.42);
  metal.panel(front,0,-1.21,.09,5.47,2.42,dark);
  metal.beam(front(-2.74,1.2,0),front(2.74,1.2,0),.38,dark,.13);
  metal.beam(front(-2.74,-1.2,0),front(2.74,-1.2,0),.36,steel,.14);
  lights.panel(front,0,-1.09,.016,5.23,2.18,0xffffff);
  halos.panel(front,0,-7,-.45,20,14,0xffffff);
}

export function rigging(root:T.Group,metal:Batch,prints:Batch,dusk:boolean) {
  const lights=new Batch(), halos=new Batch(), trims=new Batch();
  for(const {at:p,end,span} of sides) {
    if(!end)for (const s of [-1,1]) {
      const k = .665*s;
      const tower:Surface = (x,h,d) => p(s*24.2+x*Math.cos(k)+d*Math.sin(k),h,4.96-x*Math.sin(k)+d*Math.cos(k));
      truss(tower,metal,lights,halos);
    }
    const signs = end ? [-14.9,14.9] : [-21.45,-5.75,5.75,21.45];
    for(const [i,x] of signs.entries()){
      const base = end?3.62:5.1;
      const height=end?7.95:9.12;
      metal.post(p(x,-.1,base),height,.042,steel,7,.033);
      const len=end?3.1:2.47;
      // Wind bends the banners out over the spectator apron.
      const f = (t:number,y:number):Point=>p(x+t*len,height+y+Math.sin(t*4)*.15-t*.23,
        base+.31*Math.sin(t*7+.9*x)*Math.sin(t*3.14)+t*.78+.04*y);
      for(let j=0;j<10;j++){
        const u=j*.10,v=u+.1;
        const row = i%2 ? 7:0;
        prints.quad(f(u,-1.06),f(v,-1.06),f(v,0),f(u,0),0xffffff,printUV(row,.302+u*.396,.302+v*.396));
      }
    }
    if (!end) {
      for(const x of [-13.36,13.36]) {
        trims.panel(p,x,1.94,4.58,15.99,.068,0xbfdcff);
        for(const u of [-5,0,5]) trims.panel(p,x+u,7.43,6.15,2.7,.088,0xffda9a);
      }
      trims.panel(p,0,5.64,7.39,10.89,.08,0xc6eb53);
    }else{
      trims.panel(p,0,8.31,13.66,22.34,.092,0xe7faff);
      for (const x of [-8.7,0,8.7]) {
        trims.panel(p,x,2.55,6.05,8.46,.05,0xffd7a5);
        trims.panel(p,x,2.10,8.38,3.26,.084,0xffe1a4);
      }
    }
    const pitch=span/(end?6:8);
    // Ground anchors for the net's backstays.
    for(let k=0;k<=(end?6:8);k+=2) {
      const x=-span/2+pitch*k;
      metal.beam(p(x,.05,1.14),p(x,.05,2.42),.3,0x515d60,.1);
      metal.post(p(x,.04,2.2),.17,.12,0xb6b8a9);
    }
  }
  const mat = new T.MeshBasicMaterial({ map:bankTexture(), side:T.DoubleSide });
  mat.color.setRGB(1.62,1.77,1.95);
  lights.attach(root,'Blitz • floodlights',mat);
  if (dusk) {
    const strips = new T.MeshBasicMaterial({vertexColors:true,side:T.DoubleSide});
    strips.color.setRGB(2.25,2.25,2.25);
    trims.attach(root,'Blitz • aisle lighting',strips);
    const plane = canvas(256,256);
    const halo = plane.createRadialGradient(128,128,0,128,128,128);
    for(const [t,a] of [[0,.9],[.16,.63],[.25,.30],[.42,.10],[.74,.037],[1,0]]) {
      halo.addColorStop(t,'rgba(191,221,255,'+a+')');
    }
    plane.fillStyle=halo;plane.fillRect(0,0,256,256);
    const glow = new T.MeshBasicMaterial({
      map:surfaceTexture(plane), blending:T.AdditiveBlending, transparent:true, depthWrite:false,
      forceSinglePass:true,side:T.DoubleSide, opacity:.92, fog:false,
    });
    halos.attach(root,'Blitz • lamp diffusion',glow);
  }
}
