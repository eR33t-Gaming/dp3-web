import * as T from 'three/webgpu';
import { Batch, canvas, seeded, sides, surfaceTexture, type Surface } from './geometry.js';
import { printUV } from './graphics.js';

const graphite=0x243139,steel=0x667782,ivory=0xe1e7df,acid=0xd5fa42;

function seating(p:Surface, a:number, w:number, metal:Batch, crowd:Batch, roof:Batch, seed:number) {
  const rand = seeded(seed);
  const l = a-w/2,r=a+w/2;
  // Stepped precast deck with a shadowed rear arcade.
  metal.panel(p,a,-.25,4.68,w,1.39,graphite);
  metal.panel(p,a,-.25,10.23,w,5.7,0x1b2630);
  for(const u of [l,r]) {
    metal.quad(p(u,-.15,4.67),p(u,-.15,10.26),p(u,5.48,10.26),p(u,1.17,4.67),0x334249);
  }
  const colors=[0x344653,0x273846,0x2f4050,0x3c4951,0x384653,0x535e66,0x253d4c,0x455462];
  for(let row=0;row<7;row++){
    const h=1.14+row*.5,d=4.68+row*.79;
    metal.panel(p,a,h,d,w,.5,0x3f505a);
    metal.quad(p(l,h+.5,d),p(r,h+.5,d),p(r,h+.5,d+.8),p(l,h+.5,d+.8),0x68747a);
    const seats = Math.floor(w/.54);
    for(let j=0;j<seats;j++){
      const x=l+.16+j*.54;
      if (Math.abs(x-a)<.57 || x>r-.4) continue;
      const tone = rand()>.974 ? 0x827854:colors[Math.floor(rand()*colors.length)];
      crowd.quad(p(x,h+.54,d+.49),p(x+.46,h+.54,d+.49),
        p(x+.43,h+1.01,d+.61),p(x+.03,h+1.01,d+.61),tone);
      crowd.quad(p(x,h+.58,d+.16),p(x+.46,h+.58,d+.16),
        p(x+.46,h+.58,d+.52),p(x,h+.58,d+.52),0x202f36);
    }
    metal.beam(p(a-.53,h+.53,d),p(a+.53,h+.53,d),.04,0xd2c994,.06);
  }
  for (const u of [l,a,r]) {
    metal.post(p(u,0,4.67),2.29,.043,steel,6);
    metal.beam(p(u,-.2,10.3),p(u,10.75,10.98),.21,0x495865);
    metal.beam(p(u,5.6,10.57),p(u,7.76,6.92),.16,steel);
    metal.beam(p(u,7.98,10.74),p(u,8.54,3.92),.19,steel,.25);
    metal.beam(p(u,10.74,10.97),p(u,8.61,3.95),.046,0x475660);
    metal.beam(p(u,10.74,10.97),p(u,7.65,12.67),.037,0x475660);
    metal.beam(p(u,8.54,3.92),p(u,7.67,12.68),.11,0x9ba6ac);
    metal.post(p(u,10.72,10.98),10.95,.12,acid);
  }
  for(const h of [1.73,2.23])metal.beam(p(l,h,4.67),p(r,h,4.67),.058,steel);
  // Tensile roof with two shallow valleys between the truss attachment points.
  for(let k=0;k<2;k++){
    const pt=(t:number,d:number)=>p(l+(k+t)*w*.5,8.68-.92*d-.72*Math.sin(t*Math.PI)+
      .50*Math.sin(d*Math.PI),3.8+8.9*d);
    for(let j=0;j<12;j++){
      const t=j/12,s=(j+1)/12;
      for(let m=0;m<4;m++) {
        const d=m/4,b=(m+1)/4;
        roof.quad(pt(t,d),pt(s,d),pt(s,b),pt(t,b),j===0?0xb4c2c1:ivory);
      }
      const A=pt(t,0),B=pt(s,0);
      metal.beam(A,B,.11,graphite,.23);
      A[1]-=.16;B[1]-=.16;
      metal.beam(A,B,.091,k?acid:ivory,.066);
    }
  }
}

function signFace(){
  const ctx=canvas(1536,512);
  ctx.fillStyle='#0b141c';ctx.fillRect(0,0,1536,512);
  ctx.save();ctx.transform(1,0,-.2,1,0,0);
  for (let i=0;i<12;i++){
    ctx.fillStyle= i%3===0?'#131f28':'#0f1a22';
    ctx.fillRect(10+148*i,0,80,512);
  }
  const lines=[['BLITZ','#f8f9ee',272,312],['O  P  E  N','#d8ff40',84,428]] as const;
  ctx.textAlign='center';
  for (const [word,color,size,y] of lines){
    ctx.font='1000 '+size+'px "Arial Black", Arial, sans-serif';
    ctx.fillStyle=color;ctx.fillText(word,768+.2*y,y);
  }
  for(const u of [-18,1490]) for(let j=0;j<3;j++){
    ctx.fillStyle='#d8ff40';ctx.fillRect(u+j*54,0,34,512);
  }
  ctx.restore();
  ctx.fillStyle='#00000024';for(let y=0;y<512;y+=6)ctx.fillRect(0,y,1536,1.25);
  return surfaceTexture(ctx);
}

export function grandstands(root:T.Group, metal:Batch, prints:Batch) {
  const light = new Batch(), seats = new Batch(), marquee = new Batch();
  for(const [n,{at:p,end,blue}] of sides.entries()){
    if (!end) {
      for (const s of [-1,1]) {
        const a=s*13.36;
        seating(p,a,16,metal,seats,light,n*321+s*443);
        prints.panel(p,a,1.17,4.6,16,.99,0xffffff,printUV(6));
      }
      for(const u of [-4.2,4.2]){
        metal.beam(p(u,-.26,8),p(u,9.48,8),.49,graphite);
        metal.beam(p(u,4.77,8),p(-u,8.0,8),.092,steel);
      }
      metal.panel(p,0,-.2,8.45,10.74,6.42,0x1c2d38);
      for (let i=0;i<15;i++) metal.panel(p,0,.04+i*.362,8.36,10.73,.278,0x39454c);
      for(const u of [-5.22,-2.61,0,2.61,5.22]) metal.beam(p(u,0,8.22),p(u,5.7,8.22),.13,0x253039);
      metal.panel(p,0,0,7.72,5.1,3.32,0x12191f);
      for(const u of [-2.59,2.59]) metal.beam(p(u,0,7.4),p(u,3.41,7.4),.16,steel);
      metal.beam(p(-2.86,3.35,7.42),p(2.86,3.35,7.42),.52,graphite,.24);
      metal.beam(p(-2.57,3.15,7.20),p(2.57,3.15,7.20),.054,acid);
      prints.panel(p,0,3.77,7.54,9.4,1.18,0xffffff,printUV(0));
      metal.panel(p,0,5.66,7.87,11.08,4.08,graphite);
      metal.beam(p(-5.54,9.65,7.72),p(5.54,9.65,7.72),.28,graphite,.19);
      metal.beam(p(-5.54,5.72,7.72),p(5.54,5.72,7.72),.28,graphite,.25);
      marquee.panel(p,0,5.94,7.69,10.61,3.53,0xffffff);
    } else {
      // Team pits behind the two starting walls.
      for(const x of [-8.7,0,8.7]){
        const w=4.26,h=3.47,d=6;
        for(const a of [-w,w])for(const off of [0,6.8]){
          metal.beam(p(x+a,0,d+off),p(x+a,h,d+off),.09,steel);
        }
        const peak=p(x,h+2.62,d+3.4);
        const A=p(x-w,h,d),B=p(x+w,h,d),C=p(x+w,h,d+6.8),D=p(x-w,h,d+6.8);
        const tint=x===0?(blue?0x1777de:0xe1373d):ivory;
        for(const [a,b] of [[A,B],[B,C],[C,D],[D,A]])light.quad(a,b,peak,peak,tint);
        prints.panel(p,x,2.65,d,w*2,.82,0xffffff,printUV(x===0?(blue?3:4):6));
        metal.panel(p,x,0,d+6.7,w*2,h,0x162332);
        metal.panel(p,x,.18,d+.75,w*1.78,1.0,0x2f3f4b);
      }
      for(const x of [-11.23,11.23]) {
        metal.beam(p(x,-.18,14),p(x,8.59,14),.35,graphite);
        metal.beam(p(x,-.18,15),p(x,8.59,15),.22,steel);
        metal.beam(p(x,5.52,14),p(x,0,18),.11,steel);
      }
      metal.beam(p(-11.44,8.44,14),p(11.44,8.44,14),.62,graphite,.29);
      metal.beam(p(-11.44,5.43,14),p(11.44,5.43,14),.45,graphite,.21);
      prints.panel(p,0,5.51,13.98,22.4,2.8,0xffffff,printUV(blue?3:4));
    }
  }
  seats.attach(root,'Blitz • seating',new T.MeshBasicMaterial({side:T.DoubleSide,vertexColors:true}));
  light.attach(root,'Blitz • canopies',new T.MeshStandardMaterial({
    vertexColors:true,roughness:.9,metalness:0,side:T.DoubleSide,envMapIntensity:.45,
  }),true,true);
  marquee.attach(root,'Blitz • event screen',new T.MeshBasicMaterial({
    map:signFace(),side:T.DoubleSide,
  }));
}
