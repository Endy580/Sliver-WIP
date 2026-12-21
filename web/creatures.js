// SLIVER player creatures: procedural Canvas 2D drawing, extracted from design/creatures.html
// (approved v0.4.0 lineup). Helpers + Rustclaw, Cinderpup, Voltbug, Frostfang. Original art.
// Creatures are drawn in "local design units": origin on the ground under the body, +x forward, y down.
// The game view is top-down 3/4, so a creature is drawn upright at its ground point and mirrored to face
// its movement direction. API: window.SliverCreatures (see bottom).
(function(){
"use strict";
const PI=Math.PI, TAU=PI*2;
const clamp=(v,a,b)=>v<a?a:v>b?b:v;
const lerp=(a,b,t)=>a+(b-a)*t;
const ss=t=>{t=clamp(t,0,1);return t*t*(3-2*t)};
const fr=x=>x-Math.floor(x);
const R=n=>fr(Math.sin(n*127.1+311.7)*43758.5453);
const hx=h=>{h=h.replace('#','');return[parseInt(h.slice(0,2),16),parseInt(h.slice(2,4),16),parseInt(h.slice(4,6),16)]};
const mix=(a,b,t)=>[a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t,a[2]+(b[2]-a[2])*t];
const mul=(a,k)=>[a[0]*k,a[1]*k,a[2]*k];
const css=(a,al=1)=>`rgba(${clamp(a[0]|0,0,255)},${clamp(a[1]|0,0,255)},${clamp(a[2]|0,0,255)},${al})`;
const WHITE=[255,255,255], AMB=hx('#24356e'), INKC='#07060c';

/* gait: foot offset for phase p. Stance: planted, moves back linearly (=ground speed). */
function gait(p,s,L,lift){
  p=fr(p);
  if(p<s) return {x:L/2-L*p/s,y:0,st:true,k:p/s};
  const q=(p-s)/(1-s);
  return {x:-L/2+L*ss(q),y:-lift*Math.sin(PI*q),st:false,k:q};
}
/* two-bone IK. bend=+1 -> joint toward +x side (when limb points down) */
function ik(hx_,hy,fx,fy,l1,l2,bend){
  let dx=fx-hx_,dy=fy-hy,d=Math.hypot(dx,dy);
  d=clamp(d,Math.abs(l1-l2)+0.01,l1+l2-0.01);
  const a=Math.atan2(dy,dx);
  const c=clamp((l1*l1+d*d-l2*l2)/(2*l1*d),-1,1);
  const ang=a-bend*Math.acos(c);
  return [hx_+Math.cos(ang)*l1,hy+Math.sin(ang)*l1];
}

/* ============================================================
   Path helpers (add subpaths; caller does beginPath)
   ============================================================ */
function E(c,x,y,rx,ry,rot=0){c.moveTo(x+rx*Math.cos(rot),y+rx*Math.sin(rot));c.ellipse(x,y,Math.abs(rx),Math.abs(ry),rot,0,TAU);c.closePath();}
function Ci(c,x,y,r){c.moveTo(x+r,y);c.arc(x,y,r,0,TAU);c.closePath();}
function cap(c,ax,ay,bx,by,ra,rb){
  const a=Math.atan2(by-ay,bx-ax);
  c.moveTo(bx+rb*Math.cos(a-PI/2),by+rb*Math.sin(a-PI/2));
  c.arc(bx,by,rb,a-PI/2,a+PI/2);c.arc(ax,ay,ra,a+PI/2,a+PI*1.5);c.closePath();
}
function poly(c,p){c.moveTo(p[0][0],p[0][1]);for(let i=1;i<p.length;i++)c.lineTo(p[i][0],p[i][1]);c.closePath();}
function smooth(c,p,closed=true,t=1){
  const n=p.length;c.moveTo(p[0][0],p[0][1]);
  const lim=closed?n:n-1;
  for(let i=0;i<lim;i++){
    const p0=p[closed?(i-1+n)%n:Math.max(i-1,0)],p1=p[i],p2=p[(i+1)%n],p3=p[closed?(i+2)%n:Math.min(i+2,n-1)];
    c.bezierCurveTo(p1[0]+(p2[0]-p0[0])/6*t,p1[1]+(p2[1]-p0[1])/6*t,p2[0]-(p3[0]-p1[0])/6*t,p2[1]-(p3[1]-p1[1])/6*t,p2[0],p2[1]);
  }
  if(closed)c.closePath();
}
/* ribbon outline from a spine (array of [x,y]) and widths */
function ribbon(sp,w){
  const L=[],Rr=[];
  for(let i=0;i<sp.length;i++){
    const a=sp[Math.max(i-1,0)],b=sp[Math.min(i+1,sp.length-1)];
    let dx=b[0]-a[0],dy=b[1]-a[1];const n=Math.hypot(dx,dy)||1;dx/=n;dy/=n;
    L.push([sp[i][0]-dy*w[i],sp[i][1]+dx*w[i]]);Rr.push([sp[i][0]+dy*w[i],sp[i][1]-dx*w[i]]);
  }
  return L.concat(Rr.reverse());
}
/* chain with per-link angle */
function chain(x,y,angs,len){const p=[[x,y]];for(const a of angs){x+=Math.cos(a)*len;y+=Math.sin(a)*len;p.push([x,y]);}return p;}

/* ============================================================
   Lighting + cel shading
   ============================================================ */
const LT={x:0,y:0,col:[255,255,255],on:true,range:100,S:1};
let GLOWS=[];
function lightDir(c,x,y){
  const m=c.getTransform();
  const px=m.a*x+m.c*y+m.e,py=m.b*x+m.d*y+m.f;
  let dx,dy,I;
  if(LT.on){dx=LT.x-px;dy=LT.y-py;const d=Math.hypot(dx,dy)||1;dx/=d;dy/=d;I=clamp(1.25-d/LT.range,0.3,1);}
  else{dx=-0.28;dy=-1;const n=Math.hypot(dx,dy);dx/=n;dy/=n;I=0.9;}
  const det=m.a*m.d-m.b*m.c;
  let lx=(m.d*dx-m.c*dy)/det,ly=(-m.b*dx+m.a*dy)/det;const n=Math.hypot(lx,ly)||1;
  return {lx:lx/n,ly:ly/n,I};
}
const palCache=new Map();
function palette(base,I,far){
  const key=base.join()+'|'+(I*20|0)+'|'+far+'|'+LT.on+'|'+LT.col.join();
  let p=palCache.get(key);if(p)return p;
  const lc=LT.col;
  const mxc=Math.max(...base),mnc=Math.min(...base),sat=(mxc-mnc)/(mxc||1);
  let lit=mix(base,lc,(LT.on?(sat<0.3?0.05:0.09):0.04)*I);lit=mul(lit,(LT.on?0.74:0.9)+0.36*I);
  let sh=LT.on?mix(mul(base,0.24),AMB,0.34):mix(mul(base,0.45),AMB,0.32);
  if(LT.on) sh=mix(sh,mul(lc,0.25),0.08);
  if(far){lit=mix(mul(lit,0.68),AMB,0.25);sh=mul(sh,0.8);}
  const rimA=(LT.on?1:0.45)*I*(far?0.55:1);
  const rim=mix(lit,mix(lc,WHITE,LT.on?0.25:0.2),rimA);
  p={lit:css(lit),sh:css(sh),rim:css(rim),hi:LT.on?mix(lc,WHITE,0.6):WHITE};
  palCache.set(key,p);return p;
}
/* part(): ink outline + hard terminator + rim + soft highlight.
   o: {x,y,r (approx size), k (shadow depth), rim, gloss, ow, far} */
function part(c,path,base,o){
  if(typeof base==='string')base=hx(base);
  const {lx,ly,I}=lightDir(c,o.x,o.y);
  const P=palette(base,I,!!o.far);
  const r=o.r||10,k=(o.k??0.5)*r,rw=(o.rim??0.14)*r,ow=o.ow??1.7;
  c.beginPath();path(c);
  if(ow>0){c.lineJoin='round';c.lineCap='round';c.lineWidth=ow*2;c.strokeStyle=INKC;c.stroke();}
  c.save();c.clip();
  c.fillStyle=P.sh;c.fill();
  c.translate(lx*k,ly*k);c.beginPath();path(c);c.translate(-lx*k,-ly*k);c.clip();
  c.fillStyle=P.rim;c.fillRect(-500,-500,1000,1000);
  c.translate(-lx*rw,-ly*rw);c.beginPath();path(c);c.translate(lx*rw,ly*rw);
  c.fillStyle=P.lit;c.fill();
  const g=o.gloss??0.5;
  if(g>0){
    const hx_=o.x+lx*r*0.42,hy=o.y+ly*r*0.42;
    const gr=c.createRadialGradient(hx_,hy,0,hx_,hy,r*0.55);
    gr.addColorStop(0,css(P.hi,0.42*g*I));gr.addColorStop(1,css(P.hi,0));
    c.fillStyle=gr;c.fillRect(-500,-500,1000,1000);
  }
  c.restore();
  return {lx,ly,I};
}
/* clip to path and run fn (for details: cracks, spots, runes) */
function inside(c,path,fn){c.save();c.beginPath();path(c);c.clip();fn();c.restore();}
/* emissive shape */
function emit(c,path,col,o){
  if(typeof col==='string')col=hx(col);
  const ow=o.ow??1.4;
  c.beginPath();path(c);
  if(ow>0){c.lineJoin='round';c.lineWidth=ow*2;c.strokeStyle=INKC;c.stroke();}
  c.save();c.clip();
  c.fillStyle=css(mix(col,[0,0,0],0.15));c.fill();
  const gr=c.createRadialGradient(o.x,o.y,0,o.x,o.y,o.r);
  gr.addColorStop(0,css(mix(col,WHITE,0.92)));gr.addColorStop(0.45,css(mix(col,WHITE,0.45)));gr.addColorStop(1,css(col,0));
  c.fillStyle=gr;c.fillRect(-500,-500,1000,1000);
  c.restore();
  if(o.glow!==0)addGlow(c,o.x,o.y,o.r*(o.gr||2.6),col,o.ga??0.55);
}
function addGlow(c,x,y,r,col,a){
  if(typeof col==='string')col=hx(col);
  const m=c.getTransform();
  GLOWS.push({x:m.a*x+m.c*y+m.e,y:m.b*x+m.d*y+m.f,r:r*Math.hypot(m.a,m.b),col,a});
}
function flushGlows(c,k){
  c.save();c.setTransform(1,0,0,1,0,0);c.globalCompositeOperation='lighter';
  for(const g of GLOWS){
    const gr=c.createRadialGradient(g.x,g.y,0,g.x,g.y,g.r);
    gr.addColorStop(0,css(g.col,g.a*k));gr.addColorStop(0.35,css(g.col,g.a*k*0.35));gr.addColorStop(1,css(g.col,0));
    c.fillStyle=gr;c.fillRect(g.x-g.r,g.y-g.r,g.r*2,g.r*2);
  }
  c.restore();GLOWS=[];
}
/* glowing line (cracks, runes) */
function glowLine(c,pts,col,w,a=1){
  if(typeof col==='string')col=hx(col);
  c.save();c.lineCap='round';c.lineJoin='round';
  c.beginPath();c.moveTo(pts[0][0],pts[0][1]);for(let i=1;i<pts.length;i++)c.lineTo(pts[i][0],pts[i][1]);
  c.globalCompositeOperation='lighter';
  c.strokeStyle=css(col,0.35*a);c.lineWidth=w*3;c.stroke();
  c.strokeStyle=css(col,0.95*a);c.lineWidth=w;c.stroke();
  c.strokeStyle=css(mix(col,WHITE,0.7),0.9*a);c.lineWidth=w*0.4;c.stroke();
  c.restore();
}
/* electric arc */
function bolt(c,x1,y1,x2,y2,col,seed,jag=4,n=7,w=1.4){
  if(typeof col==='string')col=hx(col);
  const pts=[[x1,y1]];const dx=x2-x1,dy=y2-y1,len=Math.hypot(dx,dy)||1,nx=-dy/len,ny=dx/len;
  for(let i=1;i<n;i++){const t=i/n,o=(R(seed*13.1+i*7.7)-0.5)*2*jag*Math.sin(PI*t);pts.push([x1+dx*t+nx*o,y1+dy*t+ny*o]);}
  pts.push([x2,y2]);
  c.save();c.globalCompositeOperation='lighter';c.lineJoin='round';c.lineCap='round';
  c.beginPath();c.moveTo(pts[0][0],pts[0][1]);for(const p of pts)c.lineTo(p[0],p[1]);
  c.strokeStyle=css(col,0.35);c.lineWidth=w*4;c.stroke();
  c.strokeStyle=css(col,0.9);c.lineWidth=w*1.6;c.stroke();
  c.strokeStyle='rgba(255,255,255,.95)';c.lineWidth=w*0.7;c.stroke();
  c.restore();
}
/* gold coin, rot = 0 face-on, approaches edge as |sin| */
const GOLD=hx('#f2b632');
function coin(c,x,y,r,rot=0,emissive=false){
  const sx=Math.max(0.18,Math.abs(Math.cos(rot)));
  const path=cc=>E(cc,x,y,r*sx,r);
  if(emissive){emit(c,path,'#ffd34a',{x,y,r:r*1.1,gr:3,ga:0.5,ow:1.2});}
  else part(c,path,GOLD,{x,y,r,k:0.35,gloss:0.9,ow:1.2});
  c.save();c.lineWidth=0.8;c.strokeStyle='rgba(120,60,0,.75)';
  c.beginPath();E(c,x,y,r*sx*0.68,r*0.68);c.stroke();
  // mark: a notched sliver
  c.beginPath();c.moveTo(x-r*0.12*sx,y-r*0.38);c.lineTo(x+r*0.16*sx,y-r*0.05);c.lineTo(x-r*0.06*sx,y+r*0.05);c.lineTo(x+r*0.1*sx,y+r*0.38);c.stroke();
  c.restore();
  // glint
  c.save();c.globalCompositeOperation='lighter';c.fillStyle='rgba(255,250,220,.9)';
  const gx=x-r*0.35*sx,gy=y-r*0.4;c.beginPath();c.moveTo(gx,gy-2);c.lineTo(gx+0.5,gy-0.5);c.lineTo(gx+2,gy);c.lineTo(gx+0.5,gy+0.5);c.lineTo(gx,gy+2);c.lineTo(gx-0.5,gy+0.5);c.lineTo(gx-2,gy);c.lineTo(gx-0.5,gy-0.5);c.fill();c.restore();
}
/* simple eye: white sclera clipped by lid angle, glowing pupil */
function eye(c,x,y,r,col,lid=0.35,look=0.3,glow=true){
  const path=cc=>E(cc,x,y,r,r*0.82);
  c.beginPath();path(c);c.lineWidth=2.6;c.strokeStyle=INKC;c.stroke();
  c.save();c.clip();
  c.fillStyle=glow?css(mix(hx(col),WHITE,0.55)):'#f4efe4';c.fill();
  c.fillStyle=glow?css(hx(col)):'#120c10';
  c.beginPath();E(c,x+r*look,y+r*0.08,r*0.42,r*0.62);c.fill();
  c.fillStyle=glow?'#fff':'rgba(255,255,255,.9)';c.beginPath();Ci(c,x+r*look-r*0.12,y-r*0.15,r*0.16);c.fill();
  // heavy lid (cocky)
  c.fillStyle=INKC;c.beginPath();c.moveTo(x-r*1.4,y-r*1.4);c.lineTo(x+r*1.4,y-r*1.4);c.lineTo(x+r*1.4,y-r+r*2*lid*0.7);c.lineTo(x-r*1.4,y-r+r*2*lid*1.25);c.closePath();c.fill();
  c.restore();
  if(glow)addGlow(c,x+r*look,y,r*2.4,col,0.35);
}

/* goggle eye with vertical slit pupil + angry brow (brow slants down toward the front) */
function slitEye(c,x,y,r,iris,look=0.25,browCol=INKC){
  c.beginPath();Ci(c,x,y,r);c.lineWidth=2.6;c.strokeStyle=INKC;c.stroke();
  c.save();c.clip();
  const g=c.createRadialGradient(x+r*look,y,0,x,y,r);g.addColorStop(0,'#fff6b0');g.addColorStop(0.5,iris);g.addColorStop(1,css(mul(hx(iris),0.55)));
  c.fillStyle=g;c.fill();
  c.fillStyle=INKC;c.beginPath();E(c,x+r*look,y+r*0.05,r*0.17,r*0.78);c.fill();
  c.fillStyle='rgba(255,255,255,.9)';c.beginPath();Ci(c,x-r*0.35,y-r*0.38,r*0.17);c.fill();
  // upper lid cut: angry slant
  c.fillStyle=browCol;c.beginPath();c.moveTo(x-r*1.3,y-r*1.3);c.lineTo(x+r*1.3,y-r*1.3);c.lineTo(x+r*1.3,y-r*0.05);c.lineTo(x-r*1.3,y-r*0.75);c.closePath();c.fill();
  c.restore();
  c.fillStyle=INKC;c.beginPath();c.moveTo(x-r*1.25,y-r*1.05);c.lineTo(x+r*1.15,y-r*0.2);c.lineTo(x+r*1.2,y+r*0.25);c.lineTo(x-r*1.2,y-r*0.6);c.closePath();c.fill();
}
function drawGroundLight(c,P,on,col){
  // cast shadow (in creature-local coords, ground y=0) offset away from light
  const L=P.light,w=P.shW||28,air=P.air||0;
  let ox,len;
  if(on){const h=Math.max(8,-L.y);ox=clamp(-L.x*0.9*(30/h),-26,26);len=1+Math.min(0.7,Math.abs(ox)/30);}
  else{ox=5;len=1;}
  const sw=w*len*(1-air*0.35),sh=w*0.22*(1-air*0.3);
  c.save();
  const g=c.createRadialGradient(ox,1,0,ox,1,sw);
  const a=(on?0.78:0.6)*(1-air*0.5);
  g.addColorStop(0,`rgba(2,3,10,${a})`);g.addColorStop(0.55,`rgba(2,3,10,${a*0.75})`);g.addColorStop(1,'rgba(2,3,10,0)');
  c.translate(ox,1);c.scale(1,sh/sw);c.translate(-ox,-1);
  c.fillStyle=g;c.beginPath();Ci(c,ox,1,sw);c.fill();
  c.restore();
  // contact shadows under planted feet
  if(P.feet)for(const f of P.feet){if(f.y>-3){c.fillStyle=`rgba(2,3,10,${0.55*(1+f.y/3)})`;c.beginPath();E(c,f.x,0.5,f.w||4.5,1.3);c.fill();}}
  if(on){
    // colored light spill on ground below the source
    c.save();c.globalCompositeOperation='lighter';
    const h=Math.max(10,-L.y),r=34+h*0.9,gx=L.x,gy=0;
    c.translate(gx,gy);c.scale(1,0.34);
    const sg=c.createRadialGradient(0,0,0,0,0,r);
    const k=clamp(46/h,0.35,1)*(P.spill??1);
    sg.addColorStop(0,css(col,0.5*k));sg.addColorStop(0.4,css(col,0.2*k));sg.addColorStop(1,css(col,0));
    c.fillStyle=sg;c.beginPath();Ci(c,0,0,r);c.fill();
    c.restore();
  }
}
/* original 1-HP bar: dark angled frame, segment ticks, one red sliver */
function hpBar(c,x,y,t){
  const w=48,h=7,sk=3;
  c.save();c.translate(x,y);
  const frame=[[-w/2+sk,-h/2],[w/2,-h/2],[w/2-sk,h/2],[-w/2,h/2]];
  c.fillStyle='rgba(0,0,0,.55)';c.beginPath();poly(c,frame.map(p=>[p[0]+1,p[1]+1.6]));c.fill();
  c.lineJoin='round';c.beginPath();poly(c,frame);c.lineWidth=4.4;c.strokeStyle='rgba(200,212,245,.85)';c.stroke();c.lineWidth=2.4;c.strokeStyle=INKC;c.stroke();
  c.fillStyle='#161b28';c.fill();
  const inner=[[-w/2+sk+1.6,-h/2+1.4],[w/2-1.6,-h/2+1.4],[w/2-sk-1.4+0.2,h/2-1.4],[-w/2+1.6+0.2,h/2-1.4]];
  c.fillStyle='#0a0c14';c.beginPath();poly(c,inner);c.fill();
  c.save();c.beginPath();poly(c,inner);c.clip();
  c.strokeStyle='rgba(70,82,115,.55)';c.lineWidth=0.6;
  for(let i=1;i<6;i++){const xx=-w/2+w*i/6;c.beginPath();c.moveTo(xx+1.5,-h/2);c.lineTo(xx-1.5,h/2);c.stroke();}
  const pulse=0.75+0.25*Math.sin(t*6);
  c.fillStyle='#ff2b3a';c.fillRect(-w/2,-h/2,7.6,h);
  c.fillStyle='rgba(255,190,190,.9)';c.fillRect(-w/2,-h/2+1.4,7.6,0.8);
  c.restore();
  c.strokeStyle='rgba(120,135,175,.45)';c.lineWidth=0.6;c.beginPath();c.moveTo(-w/2+sk+0.5,-h/2+0.6);c.lineTo(w/2-0.8,-h/2+0.6);c.stroke();
  c.globalCompositeOperation='lighter';
  const g=c.createRadialGradient(-w/2+4.5,0,0,-w/2+4.5,0,10);g.addColorStop(0,`rgba(255,40,60,${0.55*pulse})`);g.addColorStop(1,'rgba(255,40,60,0)');
  c.fillStyle=g;c.fillRect(-w/2-8,-10,20,20);
  c.restore();
}

/* ============================================================
   CREATURES
   ============================================================ */
const CREATURES=[];
/* ---------- 4. RUSTCLAW: 6-leg tripod scuttle ---------- */
CREATURES.push({
  name:'Rust',name2:'claw',col:'#ffb52e',gait:'Sideways skitter',L:12,s:0.5,barY:-74,
  desc:'Verdigris scrap-metal crab with a coin bolted into its shell. Snips at anything shinier than itself.',
  pose(ph,t){
    const P={ph,legs:[]};
    const hips=[-15,-4,8],ofs=[[0,0.5,0],[0.5,0,0.5]];
    for(let side=0;side<2;side++)for(let i=0;i<3;i++)P.legs.push({side,i,hx:hips[i]+(side?3:0),g:gait(ph+ofs[side][i]+i*0.03,this.s,this.L,5)});
    const w=Math.cos(4*PI*ph);P.bob=1.1*w;P.sq=0.03*w;P.tilt=0.025*Math.sin(4*PI*ph+1);
    P.feet=P.legs.map(l=>({x:l.g.x+[-27,-6,20][l.i]+(l.side?3:0),y:l.g.y,w:3}));
    P.light={x:0,y:-42+P.bob};P.shW=36;
    return P;
  },
  draw(c,P,t){
    const RU='#3f8a67',RUF='#1f4a3a',PAT='#a6e8c6',LEGC='#2a5446';
    const by=P.bob;
    const drawLeg=l=>{
      const far=l.side===1,hx_=l.hx,hy=-20+by;const spread=[-27,-6,20][l.i]+(far?3:0);
      const fx=spread+l.g.x,fy=l.g.y-0.5;const k=ik(hx_,hy,fx,fy,12,14,l.i===2?-1:1);
      // knee lifted: choose higher knee
      const k2=ik(hx_,hy,fx,fy,12,14,l.i===2?1:-1);const kk=k[1]<k2[1]?k:k2;
      part(c,cc=>{cap(cc,hx_,hy,kk[0],kk[1],3.2,2.6);cc.moveTo(kk[0],kk[1]);cc.lineTo(kk[0]+2,kk[1]+2);
        cc.lineTo(fx+0.6,fy);cc.lineTo(fx-0.4,fy);cc.lineTo(kk[0]-2.2,kk[1]+0.8);cc.closePath();},far?RUF:LEGC,{x:kk[0],y:kk[1],r:7,far,gloss:0.5,k:0.35});
      c.fillStyle=far?'#0e2219':'#b08a3e';c.beginPath();Ci(c,kk[0],kk[1],1.2);c.fill();
    };
    P.legs.filter(l=>l.side===1).forEach(drawLeg);
    // small far claw
    const snap=Math.max(0,Math.sin(TAU*P.ph*2));
    c.save();c.translate(0,by);
    part(c,cc=>{cap(cc,14,-20,26,-16,3,3);smooth(cc,[[24,-19],[33,-22],[37,-17],[31,-13],[24,-14]]);},RUF,{x:28,y:-17,r:7,far:true,gloss:0.3});
    c.restore();
    c.save();c.translate(0,by-22);c.rotate(P.tilt);c.scale(1+P.sq,1-P.sq);c.translate(0,22);
    // eye stalks (lag, springy)
    const lag=Math.sin(TAU*P.ph*2-1.5);
    const stalk=(bx,len,ph2,far)=>{const a=-PI/2+0.25+0.16*lag+ph2;const ex=bx+Math.cos(a)*len,ey=-34+Math.sin(a)*len;
      part(c,cc=>cap(cc,bx,-33,ex,ey,1.8,1.4),far?RUF:RU,{x:ex,y:ey,r:4,far,gloss:0.3,ow:1.2});
      emit(c,cc=>Ci(cc,ex,ey,3),'#ffcf5a',{x:ex+0.6,y:ey-0.5,r:3.4,gr:2.6,ga:0.45,ow:1.3});
      c.fillStyle=INKC;c.beginPath();E(c,ex+1,ey,0.9,1.6);c.fill();
      // heavy lid
      c.fillStyle=far?RUF:'#2a5e48';c.strokeStyle=INKC;c.lineWidth=1;c.beginPath();c.moveTo(ex-3.4,ey-0.6);c.quadraticCurveTo(ex,ey-4.6,ex+3.4,ey-1.4);c.lineTo(ex-3.4,ey-0.6);c.fill();c.stroke();};
    stalk(13,13,0.1,true);
    // shell
    const shell=cc=>smooth(cc,[[-27,-24],[-22,-34],[-10,-40],[4,-41],[16,-37],[25,-29],[24,-21],[10,-16],[-12,-16],[-25,-19]]);
    part(c,shell,RU,{x:0,y:-30,r:24,gloss:0.6});
    inside(c,shell,()=>{
      // patina & plates
      c.fillStyle=css(hx(PAT),0.55);for(const p of [[-17,-30,4],[-8,-21,3],[15,-27,3.4],[19,-32,2.2]]){c.beginPath();smooth(c,[[p[0]-p[2],p[1]],[p[0],p[1]-p[2]*0.8],[p[0]+p[2],p[1]-0.5],[p[0]+p[2]*0.4,p[1]+p[2]*0.7],[p[0]-p[2]*0.6,p[1]+p[2]*0.6]]);c.fill();}
      c.strokeStyle='rgba(8,34,24,.85)';c.lineWidth=1.1;
      c.beginPath();c.moveTo(-22,-31);c.quadraticCurveTo(0,-26,24,-30);c.stroke();
      c.beginPath();c.moveTo(-12,-39);c.lineTo(-9,-28);c.moveTo(13,-38);c.lineTo(10,-28);c.stroke();
      // rivets
      for(const r of [[-18,-28],[-12,-25],[-4,-24],[4,-24],[12,-25],[18,-27],[-14,-36],[16,-34]]){c.fillStyle='#0f2a20';c.beginPath();Ci(c,r[0],r[1],1.2);c.fill();c.fillStyle='rgba(255,230,170,.6)';c.beginPath();Ci(c,r[0]-0.4,r[1]-0.4,0.5);c.fill();}
      // oxide streaks
      c.strokeStyle='rgba(10,48,32,.5)';c.lineWidth=1.2;for(const x of [-20,-6,7,20]){c.beginPath();c.moveTo(x,-23);c.lineTo(x+0.5,-17);c.stroke();}
    });
    // jagged shell crest
    c.fillStyle=RUF;c.strokeStyle=INKC;c.lineWidth=1.3;
    for(const s of [[-20,-35,-24,-41],[-14,-38.5,-15,-45],[14,-38,17,-44],[20,-34,26,-38]]){c.beginPath();c.moveTo(s[0]-2.4,s[1]+1);c.lineTo(s[2],s[3]);c.lineTo(s[0]+2.4,s[1]);c.closePath();c.fill();c.stroke();}
    // coin socket + coin (light source)
    part(c,cc=>E(cc,0,-41,9.5,5.2),'#18342a',{x:0,y:-41,r:9,gloss:0.3});
    const spin=0.25*Math.sin(t*1.7);
    c.save();c.translate(0,-43);c.scale(1,0.85);coin(c,0,0,7,spin,true);c.restore();
    // mouth: jagged grin
    c.fillStyle='#1a0a06';c.beginPath();c.moveTo(16,-22);c.lineTo(25,-24);c.lineTo(24,-20.5);c.lineTo(17,-19.5);c.closePath();c.fill();
    c.fillStyle='#efe3c8';for(let i=0;i<3;i++){c.beginPath();c.moveTo(17.5+i*2.4,-21.8);c.lineTo(18.7+i*2.4,-19.8);c.lineTo(19.9+i*2.4,-22.2);c.fill();}
    stalk(19,12,-0.05,false);
    c.restore();
    P.legs.filter(l=>l.side===0).forEach(drawLeg);
    // big near claw, snaps open/close with lag
    c.save();c.translate(0,by);
    const open=0.12+0.38*snap;
    part(c,cc=>{cap(cc,12,-18,22,-14,3.6,3.2);},RU,{x:17,y:-16,r:6,gloss:0.3});
    c.save();c.translate(24,-15);c.rotate(-0.15);
    part(c,cc=>{smooth(cc,[[-4,-6],[6,-8],[13,-5],[14,1],[6,5],[-3,4]]);},RU,{x:5,y:-1,r:9,gloss:0.6});
    // pincers
    c.save();c.translate(11,-3);c.rotate(-open);part(c,cc=>{cc.moveTo(0,-2);cc.quadraticCurveTo(9,-5,13,-1);cc.quadraticCurveTo(7,-1,0,2);cc.closePath();},RU,{x:6,y:-1,r:5,gloss:0.5,ow:1.3});c.restore();
    c.save();c.translate(11,2);c.rotate(open*0.6);part(c,cc=>{cc.moveTo(0,-2);cc.quadraticCurveTo(8,0,11,3);cc.quadraticCurveTo(5,3,0,2);cc.closePath();},RUF,{x:5,y:0,r:5,gloss:0.3,ow:1.3});c.restore();
    c.fillStyle='rgba(6,28,18,.6)';c.beginPath();Ci(c,2,-1,1);c.fill();c.beginPath();Ci(c,6,1,0.9);c.fill();
    c.restore();c.restore();
  }
});
/* ---------- 2. CINDERPUP: quadruped trot, obsidian + lava ---------- */
CREATURES.push({
  name:'Cinder',name2:'pup',col:'#ff7a1e',gait:'4-leg trot',L:19,s:0.5,barY:-66,
  desc:'Magma lizard pup. Obsidian hide, furnace heart, absolutely no respect for your boots.',
  pose(ph,t){
    const P={ph};
    P.FN=gait(ph,this.s,this.L,6);P.HF=gait(ph+0.02,this.s,this.L,6);   // diagonal pair A: front-near + hind-far
    P.FF=gait(ph+0.5,this.s,this.L,6);P.HN=gait(ph+0.52,this.s,this.L,6);
    const w=Math.cos(4*PI*(ph-0.04));P.bob=1.7*w;P.sq=0.04*w;P.pitch=0.03*Math.sin(4*PI*ph);
    P.feet=[{x:P.FN.x+15,y:P.FN.y},{x:P.HN.x-12,y:P.HN.y},{x:P.FF.x+17,y:P.FF.y},{x:P.HF.x-10,y:P.HF.y}];
    P.light={x:-2,y:-38+P.bob};P.shW=34;
    return P;
  },
  draw(c,P,t){
    const OB='#2c2436',OBF='#1d1826',LAVA='#ff7a1e';
    const pulse=0.75+0.25*Math.sin(t*3.1)+0.08*Math.sin(t*11.7);
    const by=P.bob;
    const leg=(f,hx_,hy,fx0,front,far)=>{
      const fx=fx0+f.x,fy=f.y-2;const k=ik(hx_,hy+by,fx,fy,8.5,8.5,front?-1:1);
      const path=cc=>{cap(cc,hx_,hy+by,k[0],k[1],5.2,3.6);cap(cc,k[0],k[1],fx,fy,3.6,2.8);E(cc,fx+2,fy+0.4,4.6,2.4);};
      part(c,path,far?OBF:OB,{x:k[0],y:k[1],r:8,far,gloss:0.7,k:0.38});
      if(!far)inside(c,path,()=>glowLine(c,[[hx_-1,hy+by+1],[k[0]+1,k[1]-1],[k[0]-1,k[1]+3]],LAVA,0.9,pulse*0.8));
      c.fillStyle='#0c0a10';for(let i=0;i<3;i++){c.beginPath();c.moveTo(fx+4+i*1.4,fy);c.lineTo(fx+7.5+i*1.4,fy+2.4);c.lineTo(fx+3.5+i*1.4,fy+2.2);c.fill();}
    };
    leg(P.FF,15,-20,17,true,true);leg(P.HF,-12,-20,-10,false,true);
    c.save();c.translate(0,by-22);c.rotate(P.pitch);c.scale(1+P.sq,1-P.sq);c.translate(0,22);
    // tail with lag + flame tip
    const angs=[];for(let i=0;i<6;i++)angs.push(PI-0.05-i*0.12+0.28*Math.sin(TAU*P.ph*2-0.8-i*0.6)*(0.4+i*0.12));
    const sp=chain(-18,-24,angs,6.4),wd=sp.map((p,i)=>lerp(7,1.6,i/(sp.length-1)));
    const tail=cc=>smooth(cc,ribbon(sp,wd));
    part(c,tail,OB,{x:sp[2][0],y:sp[2][1],r:12,gloss:0.7});
    inside(c,tail,()=>{for(let i=1;i<sp.length-1;i++)glowLine(c,[[sp[i][0]-1,sp[i][1]-5],[sp[i][0]+1,sp[i][1]],[sp[i][0]-1,sp[i][1]+4]],LAVA,0.8,pulse*0.9);});
    const tp=sp[sp.length-1];
    // flame tip
    const fl=[];for(let i=0;i<7;i++){const a=PI*1.05+i/6*PI*0.9;const rr=(i%2?4:8)+2.5*Math.sin(t*17+i*2.1);fl.push([tp[0]+Math.cos(a)*rr-2,tp[1]+Math.sin(a)*rr-2]);}
    fl.push([tp[0]+2,tp[1]+2]);
    emit(c,cc=>smooth(cc,fl),'#ffb02e',{x:tp[0]-2,y:tp[1]-3,r:9,gr:2.2,ga:0.5,ow:1.2});
    // body
    const body=cc=>smooth(cc,[[-21,-28],[-8,-34],[6,-34],[17,-31],[20,-22],[10,-14],[-6,-13],[-20,-17]]);
    part(c,body,OB,{x:-1,y:-25,r:20,gloss:0.8});
    inside(c,body,()=>{
      // obsidian facets
      c.strokeStyle='rgba(140,120,190,.18)';c.lineWidth=0.8;
      c.beginPath();c.moveTo(-14,-30);c.lineTo(-6,-22);c.lineTo(4,-29);c.lineTo(12,-20);c.stroke();
      glowLine(c,[[-18,-22],[-11,-24],[-8,-18],[-2,-20],[3,-15]],LAVA,1.1,pulse);
      glowLine(c,[[8,-30],[11,-24],[16,-25],[18,-19]],LAVA,1.0,pulse);
      glowLine(c,[[-8,-18],[-12,-14]],LAVA,0.8,pulse);
    });
    // back vent (furnace) = light source
    const vent=cc=>smooth(cc,[[-10,-31],[-6,-39],[-1,-42],[4,-40],[7,-33],[0,-31]]);
    part(c,vent,OB,{x:-1,y:-36,r:9,gloss:0.6});
    emit(c,cc=>smooth(cc,[[-6,-37],[-3,-40.5],[1,-41.3],[4,-38.5],[1,-37]]),'#ffb340',{x:-1,y:-39,r:7,gr:4,ga:0.6*pulse,ow:1});
    // shards on vent rim
    c.fillStyle=OBF;c.strokeStyle=INKC;c.lineWidth=1.2;
    for(const s of [[-7,-38,-10,-45],[-1,-41,-1,-48],[4,-39,8,-45]]){c.beginPath();c.moveTo(s[0]-2,s[1]);c.lineTo(s[2],s[3]);c.lineTo(s[0]+2,s[1]+0.5);c.closePath();c.fill();c.stroke();}
    // collar + coin tag
    c.strokeStyle=INKC;c.lineWidth=4.2;c.beginPath();c.moveTo(14,-32);c.quadraticCurveTo(18,-24,16,-16);c.stroke();
    c.strokeStyle='#6b4a2e';c.lineWidth=2.4;c.stroke();
    const sw=0.45*Math.sin(TAU*P.ph*2-1.4);
    coin(c,17+Math.sin(sw)*4,-13+Math.cos(sw)*0.5,4.2,sw*1.5);
    // head
    const head=cc=>smooth(cc,[[12,-34],[20,-40],[30,-38],[39,-31],[40,-25],[30,-21],[18,-22],[12,-27]]);
    part(c,head,OB,{x:26,y:-31,r:14,gloss:0.8});
    inside(c,head,()=>{glowLine(c,[[18,-36],[22,-31],[20,-27]],LAVA,0.9,pulse);
      // smirk mouth line with glow inside
      glowLine(c,[[24,-24.5],[32,-25.5],[39,-27.5]],LAVA,1,pulse);
      c.strokeStyle=INKC;c.lineWidth=1.3;c.beginPath();c.moveTo(23,-24.2);c.quadraticCurveTo(32,-24.6,40,-28.3);c.stroke();});
    // brow horns
    c.fillStyle=OBF;c.strokeStyle=INKC;c.lineWidth=1.4;
    c.beginPath();c.moveTo(18,-38);c.lineTo(9,-46);c.lineTo(22,-39.5);c.closePath();c.fill();c.stroke();
    c.beginPath();c.moveTo(23,-39.5);c.lineTo(19,-48);c.lineTo(27,-39);c.closePath();c.fill();c.stroke();
    // eye: slit, glowing
    c.fillStyle=INKC;c.beginPath();c.moveTo(25,-33);c.lineTo(34,-34);c.lineTo(33,-30.4);c.lineTo(26,-30.6);c.closePath();c.fill();
    emit(c,cc=>{cc.moveTo(26.5,-32.3);cc.lineTo(33,-33.1);cc.lineTo(32.3,-31.2);cc.lineTo(27,-31.4);cc.closePath();},'#ffd166',{x:30,y:-32,r:4,gr:3,ga:0.5,ow:0});
    c.fillStyle=INKC;c.beginPath();c.moveTo(24,-34.5);c.lineTo(36,-36.5);c.lineTo(35,-34.6);c.lineTo(25,-33.4);c.closePath();c.fill();
    c.fillStyle=INKC;c.beginPath();E(c,38,-30,0.9,0.6);c.fill();
    c.restore();
    leg(P.HN,-14,-20,-12,false,false);leg(P.FN,13,-20,15,true,false);
    // embers: world-locked (drift back with ground)
    c.save();c.globalCompositeOperation='lighter';
    for(let i=0;i<7;i++){const a=fr(t*0.7+i/7);const x=-1-a*(16+R(i)*10)+Math.sin(t*3+i)*2,y=-42-a*26+by;
      c.fillStyle=css(hx('#ffb340'),(1-a)*0.9);c.beginPath();Ci(c,x,y,0.9*(1-a)+0.3);c.fill();}
    c.restore();
  }
});
/* ---------- 6. VOLTBUG: tripod gait beetle, tesla horns ---------- */
CREATURES.push({
  name:'Volt',name2:'bug',col:'#c48cff',gait:'6-leg tripod',L:13,s:0.55,barY:-80,
  desc:'Armored beetle with two tesla-coil horns. Always charged, always looking for a fight.',
  pose(ph,t){
    const P={ph,legs:[]};
    const hips=[-11,-2,7];
    for(let side=0;side<2;side++)for(let i=0;i<3;i++){const tri=((i+side)%2)*0.5;P.legs.push({side,i,hx:hips[i]+(side?2.5:0),g:gait(ph+tri,this.s,this.L,4.5)});}
    const w=Math.cos(4*PI*ph);P.bob=0.9*w;P.sq=0.02*w;P.roll=0.03*Math.sin(4*PI*ph);
    P.feet=P.legs.map(l=>({x:l.g.x+[-22,-3,18][l.i]+(l.side?2.5:0),y:l.g.y,w:2.5}));
    P.light={x:20,y:-56+P.bob};P.shW=32;P.spill=1.1;
    return P;
  },
  draw(c,P,t){
    const SH='#34305a',SHF='#211f3a',LEGC='#2a2844',VIO='#c48cff';
    const by=P.bob;
    const drawLeg=l=>{
      const far=l.side===1,hx_=l.hx,hy=-14+by,spread=[-22,-3,18][l.i]+(far?2.5:0);
      const fx=spread+l.g.x,fy=l.g.y-0.5;
      const kA=ik(hx_,hy,fx,fy,10,12,1),kB=ik(hx_,hy,fx,fy,10,12,-1),k=kA[1]<kB[1]?kA:kB;
      part(c,cc=>{cap(cc,hx_,hy,k[0],k[1],2.6,2);cc.moveTo(k[0]-1.6,k[1]);cc.lineTo(k[0]+1.6,k[1]);cc.lineTo(fx+0.6,fy-1);cc.lineTo(fx,fy+0.2);cc.closePath();},
        far?SHF:LEGC,{x:k[0],y:k[1],r:6,far,gloss:0.8,k:0.35});
      // spurs
      c.strokeStyle=INKC;c.lineWidth=1;c.beginPath();const mx=lerp(k[0],fx,0.45),my=lerp(k[1],fy,0.45);c.moveTo(mx,my);c.lineTo(mx+(fx>k[0]?-2:2),my-2.5);c.stroke();
    };
    P.legs.filter(l=>l.side===1).forEach(drawLeg);
    c.save();c.translate(0,by-20);c.rotate(P.roll);c.scale(1+P.sq,1-P.sq);c.translate(0,20);
    // abdomen/carapace
    const shell=cc=>smooth(cc,[[-26,-18],[-22,-30],[-10,-38],[4,-38],[14,-32],[16,-20],[6,-13],[-14,-12]]);
    part(c,shell,SH,{x:-5,y:-26,r:22,gloss:1});
    inside(c,shell,()=>{
      // iridescent sheen band
      const g=c.createLinearGradient(-22,-36,10,-16);g.addColorStop(0,'rgba(80,230,220,0)');g.addColorStop(0.45,'rgba(80,230,220,.22)');g.addColorStop(0.6,'rgba(200,120,255,.25)');g.addColorStop(1,'rgba(200,120,255,0)');
      c.fillStyle=g;c.fillRect(-30,-40,50,30);
      c.strokeStyle='rgba(5,4,14,.85)';c.lineWidth=1.3;c.beginPath();c.moveTo(-24,-24);c.quadraticCurveTo(-6,-30,14,-26);c.stroke();
      c.lineWidth=0.7;c.strokeStyle='rgba(180,160,255,.25)';c.beginPath();c.moveTo(-20,-30);c.quadraticCurveTo(-4,-36,10,-33);c.stroke();
      // charge vents
      for(let i=0;i<3;i++)glowLine(c,[[-16+i*7,-19],[-13+i*7,-21]],VIO,1,0.6+0.4*Math.sin(t*9+i));
    });
    // coin battery at tail end
    part(c,cc=>E(cc,-25,-22,4.4,6),'#4a4570',{x:-25,y:-22,r:5,gloss:0.4,ow:1.3});
    coin(c,-26,-22,4.2,1.1);
    if(R(Math.floor(t*14))>0.6)bolt(c,-28,-25,-33,-31,VIO,Math.floor(t*14),2,4,0.7);
    // thorax + head
    part(c,cc=>smooth(cc,[[10,-30],[17,-33],[22,-27],[19,-19],[11,-18]]),SH,{x:16,y:-25,r:8,gloss:0.9});
    const head=cc=>smooth(cc,[[18,-28],[25,-30],[31,-26],[31,-19],[24,-16],[18,-20]]);
    part(c,head,SH,{x:25,y:-23,r:8,gloss:0.9});
    // mandibles
    const mm=0.15*Math.sin(t*7);
    c.save();c.translate(30,-19);c.rotate(0.3+mm);part(c,cc=>{cc.moveTo(0,-1.5);cc.quadraticCurveTo(6,-2,7,2);cc.quadraticCurveTo(3,0.5,0,1.5);cc.closePath();},SHF,{x:3,y:0,r:3,ow:1.1,gloss:0.4});c.restore();
    // eye
    emit(c,cc=>{cc.moveTo(24,-26);cc.lineTo(30,-25);cc.lineTo(28.5,-22.4);cc.lineTo(24.5,-23.4);cc.closePath();},'#e7c6ff',{x:27,y:-24.5,r:3.5,gr:2.5,ga:0.45,ow:1});
    c.fillStyle=INKC;c.beginPath();c.moveTo(23,-27.5);c.lineTo(31,-27.2);c.lineTo(30.5,-25.6);c.lineTo(23.5,-26);c.fill();
    // tesla horns: stacked rings with ball terminals
    const horn=(bx,byy,tx,ty,far)=>{
      part(c,cc=>cap(cc,bx,byy,tx,ty,2.4,1.3),far?SHF:'#4b456e',{x:(bx+tx)/2,y:(byy+ty)/2,r:5,far,gloss:0.8,ow:1.2});
      for(let i=1;i<4;i++){const u=i/4,x=lerp(bx,tx,u),y=lerp(byy,ty,u);const a=Math.atan2(ty-byy,tx-bx)+PI/2;
        c.save();c.translate(x,y);c.rotate(a);part(c,cc=>E(cc,0,0,3.4-u*1.2,1.2),'#b98a3e',{x:0,y:0,r:3,far,gloss:0.9,ow:0.9});c.restore();}
      emit(c,cc=>Ci(cc,tx,ty,2.8),'#e4ccff',{x:tx,y:ty,r:3.2,gr:3,ga:0.5,ow:1.1});
    };
    const sway=0.8*Math.sin(TAU*P.ph*2-1.2);
    horn(20,-29,13+sway,-51,true);
    horn(24,-29,28+sway,-50,false);
    c.restore();
    P.legs.filter(l=>l.side===0).forEach(drawLeg);
    // arcs between horn tips
    const q=Math.floor(t*22);
    const a=[13+0.8*Math.sin(TAU*P.ph*2-1.2),-51+by],b=[28+0.8*Math.sin(TAU*P.ph*2-1.2),-50+by];
    bolt(c,a[0],a[1],b[0],b[1],VIO,q,4,7,1.3);
    if(R(q*2.3)>0.4)bolt(c,a[0],a[1],b[0],b[1],VIO,q+99,6,7,0.8);
    if(R(q*5.1)>0.7)bolt(c,b[0],b[1],b[0]+6+R(q)*6,b[1]-6-R(q+1)*6,VIO,q+7,3,4,0.7);
  }
});
/* ---------- 7. FROSTFANG: half-bound ferret ---------- */
CREATURES.push({
  name:'Frost',name2:'fang',col:'#7fdcff',gait:'Half-bound',L:24,s:0.42,barY:-74,
  desc:'Ice ferret with a crystal mohawk. Stole your coin, kept it in its teeth, dares you to chase.',
  pose(ph,t){
    const s=this.s,L=this.L,P={ph};
    P.F1=gait(ph,s,L,6);P.F2=gait(ph+0.07,s,L,6);P.H1=gait(ph+0.5,s,L,7);P.H2=gait(ph+0.56,s,L,7);
    // spine flex: when hind feet swing forward, back arches
    const hs=P.H1.st?0:Math.sin(PI*P.H1.k);
    const fs=P.F1.st?0:Math.sin(PI*P.F1.k);
    P.arch=6*hs-1.5*fs;
    P.shX=11+P.F1.x*0.15;P.hipX=-14+P.H1.x*0.25;
    P.bob=-1.5*fs+1.4*Math.cos(TAU*(ph-0.1))*0.6;
    P.feet=[{x:P.F1.x+15,y:P.F1.y},{x:P.F2.x+16.5,y:P.F2.y},{x:P.H1.x-12,y:P.H1.y},{x:P.H2.x-10.5,y:P.H2.y}];
    P.light={x:P.shX+10,y:-44+P.bob};P.shW=34;
    return P;
  },
  draw(c,P,t){
    const FUR='#d6e6f2',FURF='#7086ae',MASK='#36456a',ICE='#7fdcff';
    const by=P.bob,arch=P.arch;
    const hip=[P.hipX,-18+by-arch*0.4],sh=[P.shX,-19+by],mid=[(hip[0]+sh[0])/2,-23+by-arch];
    const leg=(f,base,front,far,dx)=>{
      const fx=f.x+(front?14:-13)+dx,fy=f.y-1.8;const k=ik(base[0]+dx,base[1]+3,fx,fy,front?7.5:8.5,front?7.5:8.5,front?-1:1);
      part(c,cc=>{cap(cc,base[0]+dx,base[1]+3,k[0],k[1],front?5.7:7.3,3.4);cap(cc,k[0],k[1],fx,fy,3.2,2.3);E(cc,fx+1.8,fy+0.2,3.6,2);},
        far?FURF:FUR,{x:k[0],y:k[1],r:6,far,gloss:0.25});
      if(!far){c.fillStyle=MASK;c.beginPath();E(c,fx+1.8,fy+0.3,3.6,2.1);c.fill();c.strokeStyle=INKC;c.lineWidth=1.2;c.stroke();}
    };
    leg(P.F2,sh,true,true,1.5);leg(P.H2,hip,false,true,1.5);
    // tail: long plume lagging
    const angs=[];for(let i=0;i<6;i++)angs.push(PI+0.25-i*0.06+0.3*Math.sin(TAU*P.ph-1.2-i*0.6)*(0.3+i*0.14));
    const sp=chain(hip[0]-3,hip[1]-1,angs,5.4);
    const tail=cc=>smooth(cc,ribbon(sp,sp.map((p,i)=>Math.sin(PI*(0.15+0.85*i/(sp.length-1)))*4.4+1.4)));
    part(c,tail,FUR,{x:sp[3][0],y:sp[3][1],r:10,gloss:0.3});
    inside(c,tail,()=>{c.fillStyle=MASK;c.beginPath();Ci(c,sp[sp.length-1][0],sp[sp.length-1][1],7);c.fill();});
    // body tube along spine curve
    const top=[[hip[0]-6,hip[1]-1],[hip[0],hip[1]-7],[mid[0],mid[1]-7],[sh[0],sh[1]-8],[sh[0]+8,sh[1]-9]];
    const bot=[[sh[0]+9,sh[1]+1],[sh[0],sh[1]+5],[mid[0],mid[1]+7.5-arch*0.2],[hip[0],hip[1]+6],[hip[0]-7,hip[1]+3]];
    const body=cc=>smooth(cc,top.concat(bot));
    part(c,body,FUR,{x:mid[0],y:mid[1],r:16,gloss:0.35});
    inside(c,body,()=>{c.strokeStyle='rgba(60,80,120,.35)';c.lineWidth=0.8;for(let i=0;i<5;i++){const x=lerp(hip[0],sh[0],i/4);c.beginPath();c.moveTo(x,mid[1]-2);c.lineTo(x-2,mid[1]+1);c.stroke();}
      c.fillStyle='rgba(60,80,130,.25)';c.beginPath();smooth(c,[[hip[0]-4,hip[1]-2],[mid[0],mid[1]-5],[sh[0]+4,sh[1]-6],[sh[0]+4,sh[1]-3],[mid[0],mid[1]-1],[hip[0]-2,hip[1]+1]]);c.fill();});
    // head
    const hx_=sh[0]+13,hy=sh[1]-10+0.6*Math.sin(TAU*P.ph*2-0.6);
    // ear
    part(c,cc=>E(cc,hx_-4,hy-6,3,3.4),FUR,{x:hx_-4,y:hy-6,r:4,gloss:0.2,ow:1.3});
    c.fillStyle='#e9a0b0';c.beginPath();E(c,hx_-4,hy-6,1.5,1.9);c.fill();
    const head=cc=>smooth(cc,[[hx_-9,hy+2],[hx_-7,hy-5],[hx_+1,hy-7],[hx_+9,hy-3],[hx_+14,hy+1],[hx_+9,hy+5],[hx_-2,hy+7]]);
    part(c,head,FUR,{x:hx_+2,y:hy,r:10,gloss:0.3});
    inside(c,head,()=>{c.fillStyle=MASK;c.beginPath();smooth(c,[[hx_-4,hy-1],[hx_+2,hy-4.5],[hx_+9,hy-1.5],[hx_+8,hy+1.6],[hx_+2,hy+0.5],[hx_-3,hy+2.5]]);c.fill();});
    // coin in teeth
    coin(c,hx_+11,hy+5,4.2,0.6);
    c.fillStyle='#fff';c.strokeStyle=INKC;c.lineWidth=0.7;for(const dx of [7.5,13]){c.beginPath();c.moveTo(hx_+dx,hy+3);c.lineTo(hx_+dx+1,hy+5.4);c.lineTo(hx_+dx+2,hy+3);c.closePath();c.fill();c.stroke();}
    c.strokeStyle=INKC;c.lineWidth=1.3;c.beginPath();c.moveTo(hx_+3,hy+3.4);c.quadraticCurveTo(hx_+9,hy+4.2,hx_+14.5,hy+1.6);c.stroke();
    c.fillStyle=INKC;c.beginPath();E(c,hx_+14,hy,1.4,1.1);c.fill();
    // eye glowing ice
    emit(c,cc=>{cc.moveTo(hx_+1.5,hy-2.4);cc.lineTo(hx_+7,hy-2.2);cc.lineTo(hx_+5.6,hy);cc.lineTo(hx_+2,hy-0.6);cc.closePath();},'#c9f3ff',{x:hx_+4.3,y:hy-1.5,r:3,gr:2.6,ga:0.45,ow:0.9});
    // crystal mohawk: lags behind the head, follow-through
    const crys=[[hx_-1,hy-6,11,0],[hx_-6,hy-4,13,1],[hx_-11,hy-2,10,2],[sh[0]-3,sh[1]-7,8,3],[sh[0]-9,sh[1]-6,6,4]];
    for(let j=crys.length-1;j>=0;j--){const [x,y,h,i]=crys[j];const a=-PI/2-0.35+0.22*Math.sin(TAU*P.ph*2-1.4-i*0.5);
      const tx=x+Math.cos(a)*h,ty=y+Math.sin(a)*h,nx=Math.cos(a+PI/2)*2.6,ny=Math.sin(a+PI/2)*2.6;
      emit(c,cc=>poly(cc,[[x-nx,y-ny],[x-nx*0.8+(tx-x)*0.7,y-ny*0.8+(ty-y)*0.7],[tx,ty],[x+nx*0.9+(tx-x)*0.55,y+ny*0.9+(ty-y)*0.55],[x+nx,y+ny]]),ICE,{x:lerp(x,tx,0.55),y:lerp(y,ty,0.55),r:h*0.7,gr:2.2,ga:0.3,ow:1.2});
      c.strokeStyle='rgba(255,255,255,.8)';c.lineWidth=0.6;c.beginPath();c.moveTo(x,y);c.lineTo(lerp(x,tx,0.8),lerp(y,ty,0.8));c.stroke();}
    leg(P.H1,hip,false,false,0);leg(P.F1,sh,true,false,0);
    // frost sparkle trail (world-locked)
    c.save();c.globalCompositeOperation='lighter';
    for(let i=0;i<6;i++){const a=fr(t*0.9+i/6);const x=hx_-6-a*34,y=hy-8+a*10+Math.sin(i*3+t*4)*3;const s=1.6*(1-a);
      c.strokeStyle=css(hx(ICE),0.9*(1-a));c.lineWidth=0.7;c.beginPath();c.moveTo(x-s,y);c.lineTo(x+s,y);c.moveTo(x,y-s);c.lineTo(x,y+s);c.stroke();}
    c.restore();
  }
});

/* ============================================================
   Game API
   ============================================================ */
const IDS=['rustclaw','cinderpup','voltbug','frostfang'];
const BY_ID={};IDS.forEach((id,i)=>{BY_ID[id]=CREATURES[i];CREATURES[i].id=id;});
const DESIGN_CS=1.38;           // creature scale vs. bar scale in the approved lineup
/* bar anchor: topmost ink pixel over a walk cycle (same method as the lineup page) */
function measure(cr){
  const K=3,W=220*K,H=170*K,OX=W/2,OY=H*0.82;
  const cv=document.createElement('canvas');cv.width=W;cv.height=H;const c=cv.getContext('2d',{willReadFrequently:true});
  const saved={on:LT.on,col:LT.col,range:LT.range};LT.on=false;LT.col=[255,244,226];LT.range=95*K;
  let top=1e9,sx=0,n=0;
  for(let k=0;k<12;k++){
    c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,W,H);c.setTransform(K,0,0,K,OX,OY);
    const ph=k/12;const P=cr.pose(ph,k*0.31);cr.draw(c,P,k*0.31);GLOWS=[];
    const d=c.getImageData(0,0,W,H).data;
    for(let y=0;y<H;y+=1)for(let x=0;x<W;x+=2){const i=(y*W+x)*4;
      if(d[i+3]>200&&d[i]+d[i+1]+d[i+2]<45){if(y<top)top=y;if(y<OY-2){sx+=x;n++;}}}
  }
  Object.assign(LT,saved);
  return {top:(top-OY)/K,cx:(sx/Math.max(1,n)-OX)/K};
}
function get(id){return BY_ID[id]||BY_ID.rustclaw;}
function metrics(id){const cr=get(id);return cr.mb||(cr.mb=measure(cr));}
/* Advance the walk phase for a ground distance moved (world units) at a world->design scale.
   Cadence = v*s/L, so planted feet move at exactly ground speed. */
function advance(id,ph,dist,scale){const cr=get(id);return fr(ph+(dist/scale)*cr.s/cr.L);}
/* Draw a creature. ctx's current transform maps world units to device pixels.
   o: {scale (world units per design unit), facing (+1 right / -1 left), ph, t, light (bool), alpha, tint ([r,g,b] flash), tintA} */
function draw(c,id,x,y,o){
  const cr=get(id),P=cr.pose(o.ph||0,o.t||0),f=o.facing<0?-1:1;
  c.save();
  if(o.alpha!=null&&o.alpha<1)c.globalAlpha=o.alpha;
  c.translate(x,y);c.scale(o.scale*f,o.scale);
  const light=o.light!==false;
  LT.on=light;LT.col=light?hx(cr.col):[255,244,226];
  const m=c.getTransform();
  LT.x=m.a*P.light.x+m.c*P.light.y+m.e;LT.y=m.b*P.light.x+m.d*P.light.y+m.f;
  LT.range=95*Math.hypot(m.c,m.d);
  drawGroundLight(c,P,light,hx(cr.col));
  cr.draw(c,P,o.t||0);
  c.restore();
  if(o.alpha!=null&&o.alpha<1){for(const g of GLOWS)g.a*=o.alpha;}
  flushGlows(c,light?1:0.55);
  if(o.tintA>0){ // white/red hit flash: redraw silhouette with source-atop on a scratch layer is costly; use additive bloom instead
    c.save();c.globalCompositeOperation='lighter';const col=o.tint||[255,255,255];
    const g=c.createRadialGradient(x,y-26*o.scale,0,x,y-26*o.scale,40*o.scale);
    g.addColorStop(0,css(col,0.9*o.tintA));g.addColorStop(1,css(col,0));c.fillStyle=g;
    c.fillRect(x-40*o.scale,y-66*o.scale,80*o.scale,80*o.scale);c.restore();
  }
}
/* 1-HP bar above the creature, in the lineup's proportions. */
function bar(c,id,x,y,scale,facing,t){
  const mb=metrics(id),bs=scale/DESIGN_CS,f=facing<0?-1:1;
  c.save();c.translate(x+mb.cx*scale*f,y+mb.top*scale-(8+3.5)*bs);c.scale(bs,bs);hpBar(c,0,0,t);c.restore();
}
window.SliverCreatures={ids:IDS,get,metrics,advance,draw,bar,
  color:id=>get(id).col,name:id=>get(id).name+get(id).name2,
  helpers:{part,emit,addGlow,flushGlows,glowLine,bolt,coin,eye,E,Ci,cap,poly,smooth,ribbon,chain,hx,mix,mul,css,clamp,lerp,ss,fr,R,LT,INKC,PI,TAU}};
})();

