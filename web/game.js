// SLIVER — gameplay core (Dev A). Original game: you are a lane creep at a 1-HP sliver, dodging Harvester skillshots.
// Uses build/sim.wasm (Rust sim) and build/ai.wasm (C++ aim AI); see ABI.md. Data from web/data.js (generated).
// Exposes window.SliverGame (contract with Dev B: menus/HUD are DOM over this canvas).
(function(){
'use strict';
const W=2400,H=1350,DT=1/120,MAX_STEPS=8;
const CS=2.0;     // creature scale: world units per creature design unit
const HS=1.9;     // harvester scale
const OFF=130;    // how far outside the arena off-screen casters stand (sim culls missiles 300 u out)
const ELEMENTS=['fire','ice','electric','physical'];

/* ---------------- data access (data.js uses top-level const; may also be on window) ---------------- */
function dataShots(){
  try{ if(typeof SKILLSHOTS!=='undefined') return SKILLSHOTS; }catch(e){}
  return window.SKILLSHOTS||[];
}
function champR(){ try{ if(typeof CHAMP_RADIUS!=='undefined') return CHAMP_RADIUS; }catch(e){} return window.CHAMP_RADIUS||52; }
const SIM_KIND={line:0,global:0,beam:1,circle:2,return:3,ring:4};
const AI_KIND=[0,1,2,3,4];          // ai_aim kind == sim kind (ai.cpp handles 3 like a missile, 4 places the ring centre)
const isAoE=k=>k===1||k===2||k===4;
const isMissile=k=>k===0||k===3;
const CROSS=Math.ceil(Math.hypot(W,H))+2*OFF+200;   // arena-crossing range for globals with range 0
// `extra` may arrive as an object ({offscreen:1}) or as the raw CSV string ("offscreen=1;ret_v0=60;est=a|b").
function parseExtra(x){
  if(x&&typeof x==='object')return x;
  const o={};if(typeof x!=='string')return o;
  for(const kv of x.split(';')){const i=kv.indexOf('=');if(i<1)continue;const k=kv.slice(0,i).trim(),v=kv.slice(i+1).trim();o[k]=v!==''&&isFinite(+v)?+v:v;}
  return o;
}
function normElement(e){let el=String(e||'physical').toLowerCase();if(el==='none'||!ELEMENTS.includes(el))el='physical';return el;}
function normShot(s){
  const ex=parseExtra(s.extra);
  const num=(v,d)=>{v=typeof v==='string'&&v!==''?+v:v;return (typeof v==='number'&&isFinite(v))?v:d;};
  const sk=SIM_KIND[s.kind];
  const speed=num(s.speed,0),speedMax=Math.max(speed,num(s.speedMax??s.speed_max,speed));
  const offscreen=num(ex.offscreen,0)===1;
  let range=num(s.range,0);
  if(range<=0&&(s.kind==='global'||s.kind==='line'))range=CROSS;          // globals: cross the whole arena
  const retV0=num(ex.ret_v0,speed);
  return {
    src:s,id:s.id,idx:s.idx,name:s.name,kind:s.kind,sk,el:normElement(s.element),tier:num(s.tier,2),
    speed,speedMax,accel:num(s.accel,num(ex.accel,speedMax>speed?600:0)),
    width:num(s.width,0),range,cast:Math.max(0,num(s.cast,0.25)),delay:Math.max(0,num(s.delay,0)),
    radius:num(s.radius,0),
    offscreen,global:s.kind==='global'||(s.kind==='return'&&range<=0),
    volley:Math.max(1,Math.round(num(ex.volley,1))),interval:Math.max(0.05,num(ex.interval,0.25)),
    band:num(ex.band,40),duration:num(ex.duration,1.5),
    retV0,retAccel:num(ex.ret_accel,0),retMax:Math.max(retV0,num(ex.ret_max,Math.max(speed,retV0))),
    overshoot:num(ex.overshoot,0),
  };
}

/* ---------------- palettes (original) ---------------- */
const PAL={
  fire:    {core:[255,236,170],mid:[255,138,40],edge:[214,52,20],glow:[255,110,30],tele:[255,120,40]},
  ice:     {core:[240,252,255],mid:[150,226,255],edge:[60,140,220],glow:[120,210,255],tele:[120,210,255]},
  electric:{core:[255,250,220],mid:[196,140,255],edge:[110,70,230],glow:[170,120,255],tele:[190,140,255]},
  physical:{core:[245,238,225],mid:[178,170,160],edge:[90,84,92],glow:[220,210,190],tele:[235,225,205]},
};
const rgba=(c,a)=>`rgba(${c[0]|0},${c[1]|0},${c[2]|0},${a})`;

/* ---------------- RNG ---------------- */
function mulberry(seed){let a=seed>>>0||1;return()=>{a=(a+0x6D2B79F5)>>>0;let t=a;t=Math.imul(t^t>>>15,t|1);t^=t+Math.imul(t^t>>>7,t|61);return((t^t>>>14)>>>0)/4294967296;};}

/* ---------------- wasm ---------------- */
let E=null,AI=null,V=null;
const simKinds=new Set([0,1,2]);
const warned=new Set();
function warnOnce(k,msg){if(!warned.has(k)){warned.add(k);console.warn('[SLIVER] '+msg);}}
function b64bytes(s){const bin=atob(s);const u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return u;}
async function wasmBytes(name){
  const W_=window.SLIVER_WASM;
  if(W_&&W_[name]) return b64bytes(W_[name]);
  const r=await fetch(`../build/${name}.wasm`);
  if(!r.ok) throw new Error(`fetch ${name}.wasm: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}
function makeViews(){
  const sb=E.memory.buffer,ab=AI.memory.buffer,S=E.sim_proj_stride();
  V={S,
    proj:new Float32Array(sb,E.sim_proj_ptr(),E.sim_max_proj()*S),
    pl:new Float32Array(sb,E.sim_player_ptr(),16),
    evU:new Uint32Array(sb,E.sim_events_ptr(),256*4),evF:new Float32Array(sb,E.sim_events_ptr(),256*4),
    reqF:new Float32Array(ab,AI.ai_req(),15),reqU:new Uint32Array(ab,AI.ai_req(),15),
    // optional newer exports: per-projectile extra record (kind 3 pass / kind 4 phase) and per-event aux (pass | kind<<8)
    ex:E.sim_proj_ex_ptr?new Float32Array(sb,E.sim_proj_ex_ptr(),E.sim_max_proj()*E.sim_proj_ex_stride()):null,XS:E.sim_proj_ex_stride?E.sim_proj_ex_stride():8,
    evAux:E.sim_events_aux_ptr?new Uint32Array(sb,E.sim_events_aux_ptr(),256):null,
    resF:new Float32Array(ab,AI.ai_res(),11),resU:new Uint32Array(ab,AI.ai_res(),11)};
  // Full AimReq (30 words) / AimRes (22 words) with Dev 1's fairness tails (ABI.md §2, v0.7). An older ai.wasm without
  // the offset exports ignores the extra words (all zero = off), so the game still runs; `fair` says which we have.
  const words=(ptr,n)=>Math.max(0,Math.min(n,((ab.byteLength-ptr)/4)|0));
  V.reqAll=new Float32Array(ab,AI.ai_req(),words(AI.ai_req(),30));V.reqAllU=new Uint32Array(ab,AI.ai_req(),V.reqAll.length);
  V.resAll=new Float32Array(ab,AI.ai_res(),words(AI.ai_res(),22));V.resAllU=new Uint32Array(ab,AI.ai_res(),V.resAll.length);
  V.fair=typeof AI.ai_req_min_dist_off==='function'&&AI.ai_req_min_dist_off()===88&&V.reqAll.length>=30&&V.resAll.length>=22;
}
/* ================= SIM SPAWN ADAPTER =================
   spawnShot(s, o) -> id   is the ONLY place game.js creates sim projectiles (plus the probe below).
     s : normalized shot from normShot() (s.sk = sim kind 0 line/global, 1 beam, 2 circle, 3 return, 4 ring)
     o : {x, y, dx, dy, delay, range?}
         x,y     spawn point (caster for missiles/beams; circle/ring centre)
         dx,dy   unit direction (ignored for circle/ring)
         delay   seconds from now until an AoE resolves / a ring finishes forming (0 for missiles)
         range   optional override of s.range (global returners: distance from caster to the aimed point)
   Returns the sim id (>0) or 0 when the kind is unsupported or the pool is full.
   Kinds 3/4 use Dev 1's sim_spawn_ex(kind, ability, x, y, dx, dy, speed, accel, speed_max, halfw, range, delay, p0, p1, p2, p3):
     return: p0 ret_v0, p1 ret_accel, p2 ret_max, p3 overshoot (the sim adds it to the out-pass range); flies back to (x,y)
     ring:   halfw = ring radius r (centre to band centre), delay = forming time, p0 band HALF-width b, p1 active duration
   Data: ring `radius` -> r and extra.band -> b pass straight through (ABI.md §3). */
function spawnShot(s,o){
  const k=s.sk;
  if(!simKinds.has(k)){warnOnce('u'+s.id,`${s.id}: sim kind ${k} (${s.kind}) not supported by this sim.wasm yet, skipped`);return 0;}
  const dl=Math.max(0,o.delay||0);
  switch(k){
    case 0:return rawSpawn(0,s.idx,o.x,o.y,o.dx,o.dy,s.speed,s.accel,s.speedMax,s.width/2,o.range??s.range,0);
    case 3:return rawSpawn(3,s.idx,o.x,o.y,o.dx,o.dy,s.speed,s.accel,s.speedMax,s.width/2,o.range??s.range,0,[s.retV0,s.retAccel,s.retMax,s.overshoot]);
    case 1:return rawSpawn(1,s.idx,o.x,o.y,o.dx,o.dy,0,0,0,s.width/2,o.range??s.range,dl);
    case 2:return rawSpawn(2,s.idx,o.x,o.y,1,0,0,0,0,s.radius,0,dl);
    case 4:return rawSpawn(4,s.idx,o.x,o.y,1,0,0,0,0,ringR(s),0,dl,[s.band,s.duration,0,0]);
  }
  return 0;
}
const ringR=s=>Math.max(1,s.radius);
function rawSpawn(k,ab,x,y,dx,dy,sp,ac,sm,hw,rg,dl,ex){
  if(ex&&typeof E.sim_spawn_ex==='function') return E.sim_spawn_ex(k,ab,x,y,dx,dy,sp,ac,sm,hw,rg,dl,ex[0]||0,ex[1]||0,ex[2]||0,ex[3]||0)>>>0;
  return E.sim_spawn(k,ab,x,y,dx,dy,sp,ac,sm,hw,rg,dl)>>>0;
}
function probeKinds(){
  // kinds 3 (return) and 4 (ring) are being added to the sim; detect support instead of assuming it.
  for(const k of [3,4]){
    E.sim_reset();
    const id=typeof E.sim_spawn_ex==='function'?rawSpawn(k,0,1200,675,1,0,1000,0,1000,50,500,1,[1000,0,1000,0]):0;
    if(id>0) simKinds.add(k);
  }
  E.sim_reset();E.sim_events_clear();
}

/* ---------------- audio (tiny original synth) ---------------- */
const Snd={ac:null,vol:0.5,
  // AudioContext is feature-detected and created/resumed only inside a user gesture (autoplay rules in every browser).
  ensure(){const C=window.AudioContext||window.webkitAudioContext;if(!this.ac&&C){try{this.ac=new C();}catch(e){this.ac=null;}}
    if(this.ac&&this.ac.state==='suspended'&&this.ac.resume){try{const p=this.ac.resume();if(p&&p.catch)p.catch(()=>{});}catch(e){}}},
  tone(f0,f1,dur,type='sine',g=0.15,delay=0){const ac=this.ac;if(!ac||this.vol<=0)return;const t=ac.currentTime+delay;
    const o=ac.createOscillator(),gn=ac.createGain();o.type=type;o.frequency.setValueAtTime(f0,t);o.frequency.exponentialRampToValueAtTime(Math.max(20,f1),t+dur);
    gn.gain.setValueAtTime(0.0001,t);gn.gain.exponentialRampToValueAtTime(g*this.vol,t+0.01);gn.gain.exponentialRampToValueAtTime(0.0001,t+dur);
    o.connect(gn).connect(ac.destination);o.start(t);o.stop(t+dur+0.02);},
  noise(dur,f,g=0.2,q=1){const ac=this.ac;if(!ac||this.vol<=0)return;const n=Math.floor(ac.sampleRate*dur),b=ac.createBuffer(1,n,ac.sampleRate),d=b.getChannelData(0);
    for(let i=0;i<n;i++)d[i]=(Math.random()*2-1)*(1-i/n);const s=ac.createBufferSource();s.buffer=b;const bf=ac.createBiquadFilter();bf.type='bandpass';bf.frequency.value=f;bf.Q.value=q;
    const gn=ac.createGain();gn.gain.value=g*this.vol;s.connect(bf).connect(gn).connect(ac.destination);s.start();},
  cast(el){const f={fire:220,ice:520,electric:340,physical:160}[el]||200;this.tone(f,f*1.8,0.22,'triangle',0.05);},
  dodge(){this.tone(880,1320,0.06,'sine',0.04);},
  near(){this.tone(1400,2200,0.09,'square',0.03);},
  hit(){this.tone(180,40,0.4,'sawtooth',0.18);this.noise(0.35,300,0.3,0.7);},
  flash(){this.noise(0.22,2200,0.18,2);this.tone(600,1800,0.16,'sine',0.05);},
  boom(){this.noise(0.25,500,0.12,0.8);},
};

/* ---------------- state ---------------- */
let canvas=null,ctx=null,bg=null,raf=0,lastNow=0,inited=false;
const view={s:1,ox:0,oy:0,cw:0,ch:0,dpr:1};
// Auto quality: if frames stay slower than 20 ms, render at a lower pixel ratio (level 0..3).
const DPR_CAPS=[2,1.5,1,0.75];
const Q={level:0,winT:0,winN:0,slow:0};
function trackFrameTime(ms){
  if(!(ms>0)||ms>100)return; // tab switches / hitches are not a steady slowdown
  Q.winT+=ms;Q.winN++;
  if(Q.winT<1500)return;
  const avg=Q.winT/Q.winN;Q.winT=0;Q.winN=0;
  Q.slow=avg>20?Q.slow+1:0;
  if(Q.slow>=2&&Q.level<DPR_CAPS.length-1){Q.level++;Q.slow=0;}
}
const listeners={};
let G=null;
function on(type,cb){(listeners[type]||(listeners[type]=[])).push(cb);return()=>{const a=listeners[type];const i=a.indexOf(cb);if(i>=0)a.splice(i,1);};}
function fire(type,o){o.type=type;for(const cb of (listeners[type]||[]).slice()){try{cb(o);}catch(e){console.error(e);}}}
function base(){return {score:G.score,streak:G.streak,lives:G.lives,time:G.t,flashCd:V?V.pl[6]:0};}

const DEFAULT_SETTINGS={indicator:'windup',flashKey:['KeyD','KeyF'],stopKey:'KeyS',flashCd:15,volume:0.5,reducedMotion:false};
const osReducedMotion=()=>{try{return !!(window.matchMedia&&matchMedia('(prefers-reduced-motion: reduce)').matches);}catch(e){return false;}};
function normSettings(o){
  const st=Object.assign({},DEFAULT_SETTINGS,o||{});
  if(!Array.isArray(st.flashKey)) st.flashKey=[st.flashKey];
  if(!['off','windup','always'].includes(st.indicator)) st.indicator='windup';
  st.rm=!!st.reducedMotion||osReducedMotion();
  return st;
}
function allShots(){
  return dataShots().map(normShot).filter(s=>s.sk!==undefined||(warnOnce('k'+s.kind,`unknown kind "${s.kind}" for ${s.id}, skipped`),false));
}
function supports(id){const s=allShots().find(x=>x.id===id);return !!(s&&simKinds.has(s.sk));}

function start(opts={}){
  if(!inited) throw new Error('SliverGame.init(canvas) first');
  if(G&&G.running) stop({silent:true});
  const st=normSettings(opts.settings);
  const seed=(opts.seed>>>0)||((Math.random()*2**31)>>>0)||1;
  const mode=opts.mode==='drill'?'drill':'survival';
  const smode=SURV[opts.survivalMode]?opts.survivalMode:'normal';
  const all=allShots();
  const usable=all.filter(s=>simKinds.has(s.sk)||(warnOnce('u'+s.id,`${s.id}: kind ${s.kind} not supported by this sim.wasm yet, skipped`),false));
  let pool=usable;
  if(mode==='drill'){const ids=new Set(opts.drillIds||[]);pool=usable.filter(s=>ids.has(s.id));
    if(!pool.length){warnOnce('drill','drill: none of the chosen projectiles is supported yet, using all');pool=usable;}}
  E.sim_init(seed);
  E.sim_config(champR(),335,400,+st.flashCd||15,30,1.0);
  E.sim_reset();E.sim_set_player(W/2,H/2);E.sim_events_clear();
  AI.ai_seed(seed);AI.ai_set_velocity(0,0);
  Snd.vol=Math.max(0,Math.min(1,+st.volume||0));
  G={mode,smode,M:SURV[smode],settings:st,seed,rng:mulberry(seed),creature:SliverCreatures.ids.includes(opts.creature)?opts.creature:'rustclaw',
    d0:Math.max(0,Math.min(1,+(opts.difficulty??(mode==='drill'?0.5:SURV[smode].d0))||0)),
    pool,byIdx:new Map(all.map(s=>[s.idx,s])),last:null,
    running:true,paused:false,ending:false,endT:0,ended:false,
    acc:0,t:0,vt:0,score:0,streak:0,lives:3,
    harv:[],castT:mode==='drill'?1.4:SURV[smode].firstCast,meta:new Map(),aimLog:[],hitLog:[],fx:[],pops:[],parts:[],demo:null,
    stats:{},shake:0,slow:1,slowT:0,hitFlash:0,
    cur:{x:W/2,y:H/2},rmb:false,marker:null,
    px:W/2,py:H/2,ppx:W/2,ppy:H/2,facing:1,ph:0,deathT:-9,flashFx:null};
  for(const s of pool) G.stats[s.id]={fired:0,dodged:0,hit:0,near:0,gapSum:0};
  G.unlockAt=mode==='drill'?null:unlockSchedule(pool,smode);
}
function endPayload(quit){return Object.assign(base(),{score:G.score,time:G.t,lives:G.lives,mode:G.mode,survivalMode:G.mode==='survival'?G.smode:null,quit:!!quit,perAbility:JSON.parse(JSON.stringify(G.stats))});}
// stop(): tears the run down. Emits runEnd (quit:true) once, unless the run already ended on its own or {silent:true}.
function stop(o){
  if(!G)return;
  const g=G,emit=!g.ended&&!(o&&o.silent);
  const payload=emit?endPayload(true):null;
  g.running=false;g.ended=true;G=null;
  if(payload)fire('runEnd',payload);
}
function pause(){if(G&&G.running){G.paused=true;G.rmb=false;}}
function resume(){if(G&&G.running){G.paused=false;lastNow=performance.now();}}
function setSettings(o){
  if(!G)return;const g0=G.settings.flashCd;const st=normSettings(Object.assign({},G.settings,o||{}));G.settings=st;
  Snd.vol=Math.max(0,Math.min(1,+st.volume||0));
  if(+o.flashCd&&+o.flashCd!==+g0)E.sim_config(champR(),335,400,+st.flashCd,30,1.0);
}

/* ---------------- director ---------------- */
// Aim "smartness" 0..1 fed to ai_aim + ai_observe. The C++ AI mixes shots at your current spot and shots that LEAD
// your movement (more leading, less error, faster reaction as d rises). Survival climbs from d0 toward 1 over a run;
// Drill holds the slider value (opts.difficulty) with a small ramp so long drills still sharpen a little.
// Survival difficulty modes (CEO): caster ramp, starting/target aim d, and how fast shots unlock (in readability order).
//   Beginner: 1 caster for the first 60 s, then 2; slow cast gap; casters stand near max range; aim d 0.1 -> 0.6.
//   Normal:   the original ramp (1 caster + 1 per 30 s up to 4, gap 0.6 + e^(-t/60)); aim d 0.25 -> 1.
//   Pro:      +1 caster per 20 s up to 4, faster gap, aim d 0.5 -> 1 with a quicker climb; then endless escalation after 2:00.
const SURV={
  beginner:{d0:0.1,dMax:0.6,tau:240,firstCast:2.5,far:0.9,start:3,every:20,
    casters:t=>t<60?1:2,interval:t=>1.3+1.2*Math.exp(-t/90)},
  normal:{d0:0.25,dMax:1,tau:150,firstCast:1.4,far:0,start:5,every:5,
    casters:t=>Math.min(4,1+Math.floor(t/30)),interval:t=>0.6+1.0*Math.exp(-t/60)},
  // Pro keeps escalating (CEO, v0.8): after 2:00 it adds a caster every 60 s (5 at 2:00 ... 8 at 5:00) and the cast
  // gap keeps shrinking (x 1/(1+(t-120)/150), floor 0.18 s). Aim stays capped at d=1, so every shot stays fair on its own.
  pro:{d0:0.5,dMax:1,tau:90,firstCast:1.0,far:0,start:8,every:3,
    casters:t=>t<120?Math.min(4,1+Math.floor(t/20)):Math.min(8,5+Math.floor((t-120)/60)),
    interval:t=>{const b=0.5+0.9*Math.exp(-t/45);return t<120?b:Math.max(0.18,b/(1+(t-120)/150));}},
};
const MOVE=335,REACT_REF=0.22;   // player speed; reference reaction used to size line-caster distances
function difficulty(){
  if(G.mode==='drill')return Math.min(1,G.d0+0.12*(1-Math.exp(-G.t/90)));
  const top=Math.max(G.d0,G.M.dMax);
  return G.d0+(top-G.d0)*(1-Math.exp(-G.t/G.M.tau));
}
function casterCount(){if(G.mode==='drill')return Math.min(2,G.pool.length+1);return G.M.casters(G.t);}
function castInterval(){if(G.mode==='drill')return 1.2;return G.M.interval(G.t);}
// Seconds a missile needs to fly d units (handles accel up to speedMax).
function travelTime(s,d){
  const v0=Math.max(1,s.speed),a=s.accel||0,vm=Math.max(v0,s.speedMax||v0);
  if(a<=0||vm<=v0)return d/v0;
  const ta=(vm-v0)/a,da=v0*ta+0.5*a*ta*ta;
  if(d<=da)return (-v0+Math.sqrt(v0*v0+2*a*d))/a;
  return ta+(d-da)/vm;
}
// [dmin, dmax] caster distance band for in-arena placement. Fast or wide lines stand at >= 75% of range and far
// enough that a ~220 ms reaction can still walk a dead-centre shot clear; globals start >= 1200 u away.
function spawnBand(s,smode){
  const M=SURV[smode]||SURV.normal;
  const rg=s.global?1800:s.range;
  let dmin,dmax;
  if(s.global){dmin=1200;dmax=1700;}
  else if(s.sk===2||s.sk===4){dmin=Math.min(450,rg*0.5);dmax=Math.max(dmin+50,Math.min(rg*0.92,1600));}
  else if(s.sk===1){dmin=500;dmax=Math.min(1200,rg*0.6);}
  else{
    const need=REACT_REF+(champR()+s.width/2)/MOVE;                 // reaction + walk out of a dead-centre hit
    const dReact=Math.max(0,need-s.cast)*Math.max(1,s.speed)+40;    // distance that leaves that much time (+40 u margin)
    dmin=Math.max(0.75*rg,Math.min(dReact,0.97*rg));
    if(M.far)dmin=Math.max(dmin,M.far*rg);
    dmax=Math.max(dmin+60,Math.min(rg*0.97,rg-25));
  }
  dmin=Math.max(dmin,MIN_SPAWN);dmax=Math.max(dmax,dmin+60);
  return [dmin,dmax];
}
// "Real" dodge window of a shot at the distance it is actually cast from (its band's closest end), minus the time to
// walk clear of a dead-centre hit. Missiles count the flight plus a third of the cast (a windup is harder to read than
// a flying missile); drawn zones (beam/circle/ring) count the whole cast + delay. Off-screen and returning shots are
// docked a little because they are harder to read. Higher = more readable; circles come out negative (unlocked last).
function realWindow(s,smode){
  const R=champR();
  if(s.sk===2)return s.cast+s.delay-(s.radius+R)/MOVE-(s.volley>1?0.1:0);
  if(s.sk===4)return s.cast+s.delay-(s.band+R)/MOVE-0.15;
  if(s.sk===1)return s.cast+s.delay-(s.width/2+R)/MOVE;
  const d=s.offscreen?1200:spawnBand(s,smode)[0];
  return s.cast/3+travelTime(s,d)-(s.width/2+R)/MOVE-(s.offscreen?0.3:0)-(s.sk===3?0.15:0);
}
function unlockSchedule(pool,smode){
  const M=SURV[smode]||SURV.normal,m=new Map();
  pool.slice().sort((a,b)=>realWindow(b,smode)-realWindow(a,smode)||a.idx-b.idx)
    .forEach((s,i)=>m.set(s.id,Math.max(0,i-M.start+1)*M.every));
  return m;
}
function unlockTime(s){return G&&G.unlockAt&&G.unlockAt.has(s.id)?G.unlockAt.get(s.id):0;}
function pickShot(){
  let p=G.mode==='drill'?G.pool:G.pool.filter(s=>unlockTime(s)<=G.t);
  if(!p.length)p=G.pool.slice().sort((a,b)=>unlockTime(a)-unlockTime(b)).slice(0,2);
  if(!p.length)return null;
  // don't double up on the same ability back to back; don't stack two off-screen casts or two volleys at once
  const busy=h=>h.shot&&h.state!=='idle'&&h.state!=='hidden';
  const busyOff=G.harv.some(h=>busy(h)&&h.offscreen),busyVol=G.harv.some(h=>busy(h)&&h.shot.volley>1);
  let q=p.filter(s=>s!==G.last&&!(busyOff&&s.offscreen)&&!(busyVol&&s.volley>1));if(!q.length)q=p;
  const s=q[Math.floor(G.rng()*q.length)];G.last=s;return s;
}
function newHarv(i){return {i,x:-999,y:-999,fx:-999,fy:-999,alpha:0,state:'hidden',t:0,shot:null,dir:[1,0],tgt:[0,0],strikes:0,face:1,seed:i*3.7+1,offscreen:false,charge:0};}
function aimLen(h){const s=h.shot;return s.sk===3&&s.global?Math.hypot(h.tgt[0]-h.x,h.tgt[1]-h.y)+s.overshoot:s.range;}
function inArena(x,y,m){return x>=m&&x<=W-m&&y>=m&&y<=H-m;}
const MIN_SPAWN=550; // CEO: Harvesters never appear within 550u of the player
function placeFor(h,s){
  const px=V.pl[0],py=V.pl[1],R=G.rng;
  if(s.offscreen)return placeOff(s,px,py,R,s.global?1200:700);
  const [dmin,dmax]=spawnBand(s,G.mode==='drill'?'normal':G.smode);
  let best=null,bs=-1e9;
  const score=(x,y)=>{let sc=0;if(!inArena(x,y,90))sc-=1000+Math.hypot(Math.max(0,90-x,x-(W-90)),Math.max(0,90-y,y-(H-90)));
    for(const o of G.harv)if(o!==h&&o.state!=='hidden'&&!o.offscreen){const dd=Math.hypot(o.x-x,o.y-y);if(dd<300)sc-=300-dd;}return sc;};
  for(let k=0;k<48;k++){
    const a=R()*Math.PI*2,d=dmin+(dmax-dmin)*R();
    const x=px+Math.cos(a)*d,y=py+Math.sin(a)*d,sc=score(x,y);
    if(sc===0)return [x,y,false];
    if(sc>bs){bs=sc;best=[x,y];}
  }
  if(bs>-1000)return [best[0],best[1],false];               // in the arena, only crowding other casters
  // nothing random fit: scan the band ring for in-arena spots, then fall back to an off-screen stand (still >= dmin)
  const a0=R()*Math.PI*2;
  for(let j=0;j<4;j++)for(let k=0;k<72;k++){const a=a0+k*Math.PI/36,d=dmin+(dmax-dmin)*j/3,x=px+Math.cos(a)*d,y=py+Math.sin(a)*d,sc=score(x,y);
    if(sc>bs){bs=sc;best=[x,y];}}
  if(bs>-1000)return [best[0],best[1],false];
  return placeOff(s,px,py,R,dmin);
}
// Off-screen stand just outside an edge, at least `dmin` from the player.
function placeOff(s,px,py,R,dmin){
  {
    // off-screen: just outside a random edge, far enough to cross a good chunk of arena
    const reach=s.global||s.range>=CROSS?CROSS:s.range;
    for(let k=0;k<20;k++){
      const side=Math.floor(R()*4);let x,y;
      if(side===0){x=-OFF;y=120+R()*(H-240);}else if(side===1){x=W+OFF;y=120+R()*(H-240);}
      else if(side===2){y=-OFF;x=160+R()*(W-320);}else{y=H+OFF;x=160+R()*(W-320);}
      const d=Math.hypot(x-px,y-py);if(d>=dmin&&d<Math.max(reach*0.8,dmin+400))return [x,y,true];
    }
    // the far side, straight across from the player (always >= dmin for dmin <= ~1250)
    return px<W/2?[W+OFF,py,true]:[-OFF,py,true];
  }
}
// Same test as the AI's too_close (AimRes 72), done before ai_aim so a rejected aim never consumes AI randomness.
function tooClose(h){return Math.hypot(h.x-V.pl[0],h.y-V.pl[1])<MIN_SPAWN;}
function beginCast(h,s,again){
  const [x,y,off]=placeFor(h,s);
  if(again){h.wasOff=h.offscreen;}
  h.shot=s;h.fx=h.x;h.fy=h.y;h.tx=x;h.ty=y;h.offscreen=off;h.state='blink';h.t=0;h.strikes=s.volley;h.cast=(G.castSeq=(G.castSeq||0)+1);
  if(h.alpha>0.05&&!h.wasOff&&!G.settings.rm)G.fx.push({k:'smoke',x:h.x,y:h.y,t:0,life:0.45});
}
// Fills AimReq for any kind and runs ai_aim. cast = seconds from this aim lock to spawn, delay = seconds from spawn
// until an AoE resolves (or a ring arms). Called at every windup start AND at every volley/interval strike (re-aim).
function lockAim(h,cast,delay){
  const s=h.shot,q=V.reqF,u=V.reqU,mis=isMissile(s.sk);
  q[0]=h.x;q[1]=h.y;q[2]=V.pl[0];q[3]=V.pl[1];
  q[4]=mis?s.speed:0;q[5]=mis?s.accel:0;q[6]=mis?s.speedMax:0;
  q[7]=cast;q[8]=mis?0:delay;
  q[9]=s.global?CROSS:s.range;
  q[10]=difficulty();
  // ring_r (field 14): ring radius for kind 4 AND circle radius for kind 2 (enables the AI's escapability rule)
  u[11]=AI_KIND[s.sk];u[12]=0;u[13]=0;q[14]=s.sk===4?ringR(s):s.sk===2?s.radius:0;
  const Q=V.reqAll;
  if(Q.length>=30){
    for(let i=15;i<22;i++)Q[i]=0;              // charge/fan/origin tail: unused here
    Q[22]=MIN_SPAWN;Q[23]=champR();Q[24]=MOVE;Q[25]=0;   // min_dist, champ_r, move_speed, react (0 = AI default by d)
    Q[26]=isAoE(s.sk)&&s.sk!==1?0:s.width/2;Q[27]=s.sk===4?s.band:0;Q[28]=W;Q[29]=H;
  }
  AI.ai_aim();
  const dist=Math.hypot(h.x-V.pl[0],h.y-V.pl[1]),A=V.resAll,f=V.fair;
  h.aimRes=f?{tWin:A[15],need:A[16],have:A[17],tooClose:V.resAllU[18]===1,push:A[21]}:null;
  if(G.aimLog.length<4000)G.aimLog.push({t:G.t,id:s.id,k:s.sk,d:dist,off:!!h.offscreen,
    tw:f?+A[15].toFixed(3):null,need:f?+A[16].toFixed(1):null,have:f?+A[17].toFixed(1):null,tc:f?V.resAllU[18]:null,push:f?+A[21].toFixed(1):null});
  G.minAimDist=Math.min(G.minAimDist??1e9,dist);
  const r=V.resF;let dx=r[0],dy=r[1];if(!isFinite(dx)||!isFinite(dy)||(dx===0&&dy===0)){dx=V.pl[0]-h.x;dy=V.pl[1]-h.y;const n=Math.hypot(dx,dy)||1;dx/=n;dy/=n;}
  h.dir=[dx,dy];h.tgt=[isFinite(r[2])?r[2]:V.pl[0],isFinite(r[3])?r[3]:V.pl[1]];h.aimMode=V.resU[8];
  h.face=(V.pl[0]>=h.x)?1:-1;
}
function register(id,h,extra){
  const s=h.shot;
  if(!id){warnOnce('pool'+s.sk,`sim spawn returned 0 (pool full or kind ${s.kind} unsupported)`);return;}
  G.meta.set(id,Object.assign({id,s,el:s.el,sk:s.sk,ox:h.x,oy:h.y,born:G.t,trail:[],pass:0,hit:false,seen:false,h,cast:h.cast},extra));
  const st=G.stats[s.id];if(st)st.fired++;
}
// Releases the current strike. `delay` = seconds until an AoE resolves (ignored for missiles).
function spawnFrom(h,delay){
  const s=h.shot,[dx,dy]=h.dir;
  if(isMissile(s.sk)){
    const o={x:h.x,y:h.y,dx,dy};
    // global returners fly to the aimed point plus `overshoot`, then come back
    if(s.sk===3&&s.global)o.range=Math.max(200,Math.hypot(h.tgt[0]-h.x,h.tgt[1]-h.y));
    register(spawnShot(s,o),h,{range:(o.range??s.range)+(s.sk===3?s.overshoot:0),dir:[dx,dy]});
  }else if(s.sk===1){register(spawnShot(s,{x:h.x,y:h.y,dx,dy,delay}),h,{total:delay,dx,dy,len:s.range,hw:s.width/2});}
  else if(s.sk===2){register(spawnShot(s,{x:h.tgt[0],y:h.tgt[1],dx:1,dy:0,delay}),h,{total:delay,cx:h.tgt[0],cy:h.tgt[1],r:s.radius});}
  else if(s.sk===4){register(spawnShot(s,{x:h.tgt[0],y:h.tgt[1],dx:1,dy:0,delay}),h,{total:delay,cx:h.tgt[0],cy:h.tgt[1],r:s.radius+s.band,band:2*s.band,dur:s.duration});}   // drawRing takes outer edge + full band width
  Snd.cast(s.el);
}
function updateHarv(h,dt){
  h.t+=dt;
  const s=h.shot;
  switch(h.state){
    case 'hidden':h.alpha=0;break;
    case 'idle':h.charge=Math.max(0,h.charge-dt*3);if(h.offscreen)h.alpha=0;break;
    case 'blink':{
      const out=(h.alpha>0.05&&!h.wasOff)?0.14:0;
      if(h.t<out){h.alpha=1-h.t/out;break;}
      h.x=h.tx;h.y=h.ty;h.wasOff=h.offscreen;
      h.alpha=h.offscreen?0:Math.min(1,(h.t-out)/0.22);
      if(h.t>=out+0.24){
        // CEO: no shot is ever aimed from within 550 u. The player may have walked (or Flashed) toward the caster
        // during the blink, so check again at aim lock and blink somewhere else instead of firing.
        if(tooClose(h)){h.reblinks=(h.reblinks||0)+1;
          if(h.reblinks>6){h.state='idle';h.t=0;h.alpha=0;h.shot=null;h.reblinks=0;break;}
          beginCast(h,s,true);break;}
        h.reblinks=0;
        h.state='windup';h.t=0;h.alpha=h.offscreen?0:1;
        lockAim(h,s.cast,s.delay);
        if(isAoE(s.sk))spawnFrom(h,s.cast+s.delay);   // AoE zone shows during the windup (ABI §3)
        if(h.offscreen)G.fx.push({k:'edge',h,t:0,life:s.cast+0.2});
      }
      break;}
    case 'windup':
      h.charge=Math.min(1,h.t/Math.max(0.05,s.cast));
      if(h.t>=s.cast){
        if(!isAoE(s.sk))spawnFrom(h,0);
        h.strikes--;h.t=0;h.state=h.strikes>0?'channel':'recover';
      }
      break;
    case 'channel':
      // volley / interval strikes: every strike re-aims from the latest observed movement
      if(h.t>=s.interval){
        h.t-=s.interval;
        if(tooClose(h)){h.strikes=0;h.state='recover';h.t=0;break;}   // walked into the caster: end the volley, never aim from < 550 u
        const d=isAoE(s.sk)?Math.max(s.delay,0.3):0;
        lockAim(h,0,d);
        spawnFrom(h,d);
        h.strikes--;if(h.strikes<=0){h.state='recover';h.t=0;}
      }
      break;
    case 'recover':h.charge=Math.max(0,1-h.t/0.35);if(h.t>=0.4){h.state='idle';h.t=0;}break;
  }
}
function director(dt){
  if(G.ending)return;
  const n=casterCount();
  while(G.harv.length<n)G.harv.push(newHarv(G.harv.length));
  for(const h of G.harv)updateHarv(h,dt);
  G.castT-=dt;
  if(G.castT<=0){
    const free=G.harv.filter(h=>h.state==='idle'||h.state==='hidden');
    if(free.length){const h=free[Math.floor(G.rng()*free.length)];const s=pickShot();if(s)beginCast(h,s);G.castT+=castInterval();}
    else G.castT=0;
  }
}

/* ---------------- step + events ---------------- */
function step(){
  director(DT);
  G.ppx=V.pl[0];G.ppy=V.pl[1];
  E.sim_step(DT);
  AI.ai_observe(V.pl[4],V.pl[5],DT,difficulty());
  G.t=V.pl[11];
  const mx=V.pl[0]-G.ppx,my=V.pl[1]-G.ppy,dist=Math.hypot(mx,my);
  if(dist>0.01){G.ph=SliverCreatures.advance(G.creature,G.ph,dist,CS);if(Math.abs(mx)>dist*0.2)G.facing=mx>0?1:-1;}
  readEvents();
}
function readEvents(){
  const n=Math.min(256,E.sim_events_count());
  for(let i=0;i<n;i++){
    const type=V.evU[i*4],pid=V.evU[i*4+1],ab=V.evU[i*4+2],val=V.evF[i*4+3];
    const auxPass=V.evAux?(V.evAux[i]&255):-1;   // 0 out / 1 back for returners
    const m=G.meta.get(pid),s=m?m.s:G.byIdx.get(ab),st=s&&G.stats[s.id];
    const info={abilityId:s?s.id:null,element:s?s.el:null};
    if(type===2||type===4){
      if(G.ending||(m&&m.spent))continue;
      if(m)m.pass=auxPass>=0?Math.max(m.pass,auxPass)+1:m.pass+1;
      G.streak++;
      const pts=Math.round((8+4*(s?s.tier:2))*(1+Math.min(G.streak,40)*0.025));G.score+=pts;
      if(st){st.dodged++;st.gapSum+=val;}
      fire('dodge',Object.assign(base(),info,{pass:m?m.pass:1,gap:val,points:pts}));
      Snd.dodge();
    }else if(type===3){
      if(G.ending)continue;
      G.score+=5;if(st)st.near++;
      G.pops.push({txt:'CLOSE',x:V.pl[0],y:V.pl[1]-150,t:0,life:0.8,col:'#bff7ff',sz:30});
      fire('near',Object.assign(base(),info,{pass:m?m.pass:1,gap:val}));
      Snd.near();
    }else if(type===1){
      if(m&&m.spent)continue;   // a strike of a volley that already hit you: harmless
      if(m)m.hit=true;
      if(G.hitLog.length<500)G.hitLog.push({t:G.t,id:m?m.s.id:null,cast:m?m.cast:null});
      if(m&&m.s.volley>1)cancelVolley(m);
      info.pass=auxPass>=0?auxPass+1:(m?m.pass+1:1);
      if(st)st.hit++;
      onHit(info,val,m);
    }else if(type===5){
      fire('flash',Object.assign(base(),{abilityId:null,element:null,gap:val}));
    }
  }
  E.sim_events_clear();
}
// Starfall-style volleys: once one strike lands, the rest of that cast is cancelled (CEO fix: one volley = one life).
// Strikes not yet released are dropped; strikes already on the ground are marked spent (no hit, no dodge, drawn faded).
function cancelVolley(m){
  const h=m.h;
  if(h&&h.cast===m.cast&&(h.state==='channel'||h.state==='windup')){h.strikes=0;h.state='recover';h.t=0;}
  for(const o of G.meta.values())if(o!==m&&o.cast===m.cast&&o.h===h)o.spent=true;
  G.volleysCancelled=(G.volleysCancelled||0)+1;
}
function onHit(info,gap,m){
  if(G.ending)return;
  if(!G.god)G.lives--;G.streak=0;
  G.hitFlash=1;G.shake=1;G.slow=0.2;G.slowT=0.55;G.deathT=G.vt;
  const x=V.pl[0],y=V.pl[1];
  G.pops.push({txt:'+21g',x,y:y-170,t:0,life:1.3,col:'#ffd34a',sz:40,coin:true});
  G.fx.push({k:'burst',x,y,t:0,life:0.6,el:info.element||'physical'});
  for(let i=0,n=G.settings.rm?6:18;i<n;i++){const a=Math.random()*Math.PI*2,v=200+Math.random()*500;G.parts.push({x,y:y-40,vx:Math.cos(a)*v,vy:Math.sin(a)*v-300,g:1400,t:0,life:0.7+Math.random()*0.4,col:i%3?[255,210,80]:[255,60,70],r:5+Math.random()*5});}
  fire('hit',Object.assign(base(),info,{gap}));
  Snd.hit();
  if(G.lives<=0){G.ending=true;G.endT=0;G.rmb=false;E.sim_cmd_stop();}
}

/* ---------------- input ---------------- */
function toWorld(cx,cy){const r=canvas.getBoundingClientRect();const x=(cx-r.left)*view.dpr,y=(cy-r.top)*view.dpr;return [(x-view.ox)/view.s,(y-view.oy)/view.s];}
function active(){return G&&G.running&&!G.paused&&!G.ending;}
function moveTo(x,y,mark){
  E.sim_cmd_move(x,y);
  if(mark)G.marker={x:Math.max(65,Math.min(W-65,x)),y:Math.max(65,Math.min(H-65,y)),t:0};
}
// macOS: Ctrl+click is the trackpad/one-button "right-click"; treat it as the move button.
const IS_MAC=/Mac/i.test((navigator.platform||'')+' '+((navigator.userAgentData&&navigator.userAgentData.platform)||''));
function bindInput(){
  // Pointer events where available (all current browsers); plain mouse events otherwise.
  const PE=typeof window.PointerEvent==='function';
  const DOWN=PE?'pointerdown':'mousedown',MOVE=PE?'pointermove':'mousemove',UP=PE?'pointerup':'mouseup';
  let moveMask=0; // e.buttons bit that is steering the creep: 2 = right button, 1 = Ctrl+left on a Mac
  // Trackpads: some only send 'contextmenu' for a two-finger tap (no button-2 press), so treat it as a move too.
  canvas.addEventListener('contextmenu',e=>{e.preventDefault();if(G&&active()&&!G.rmb){const [x,y]=toWorld(e.clientX,e.clientY);G.cur.x=x;G.cur.y=y;moveTo(x,y,true);}});
  // While a run is live, no browser context menu anywhere (HUD popups, Ctrl+click on a Mac, Firefox/Safari quirks).
  window.addEventListener('contextmenu',e=>{if(active())e.preventDefault();});
  canvas.addEventListener(DOWN,e=>{
    Snd.ensure();
    if(!G)return;const [x,y]=toWorld(e.clientX,e.clientY);G.cur.x=x;G.cur.y=y;
    if(e.pointerType==='touch')return; // desktop game: no touch steering
    const right=e.button===2,ctrlClick=IS_MAC&&e.button===0&&e.ctrlKey;
    // Left-click moves only for trackpads (Auto, once detected) or when Settings says 'Any click'.
    const lm=G.settings&&G.settings.leftClickMove;
    const leftMove=e.button===0&&!e.ctrlKey&&(lm==='on'||lm===true||((lm==='auto'||lm===undefined)&&!!(G.settings&&G.settings.padDetected)));
    if((right||ctrlClick||leftMove)&&active()){
      e.preventDefault();G.rmb=true;moveMask=right?2:1;moveTo(x,y,true);
      if(PE&&canvas.setPointerCapture){try{canvas.setPointerCapture(e.pointerId);}catch(_){}}
    }
  });
  window.addEventListener(MOVE,e=>{
    if(!G||!canvas)return;const [x,y]=toWorld(e.clientX,e.clientY);G.cur.x=x;G.cur.y=y;
    // e.buttons is missing on some old mouse events: assume still held until the up event
    const held=typeof e.buttons==='number'?!!(e.buttons&moveMask):true;
    if(G.rmb&&held&&active())moveTo(x,y,false);
    else if(G.rmb&&!held)G.rmb=false;
  });
  window.addEventListener(UP,e=>{if(G&&(e.button===2||(moveMask===1&&e.button===0)))G.rmb=false;});
  window.addEventListener('blur',()=>{if(G)G.rmb=false;});
  // Resume audio on the first click/key anywhere (menus included), not only on the canvas.
  for(const ev of ['pointerdown','mousedown','keydown'])window.addEventListener(ev,()=>{if(Snd.ac&&Snd.ac.state!=='suspended')return;Snd.ensure();},true);
  window.addEventListener('keydown',e=>{
    if(!active()||e.repeat)return;
    const st=G.settings;
    if(e.code==='KeyR'&&!st.flashKey.includes('KeyR')&&st.stopKey!=='KeyR'){st.rangeRings=!st.rangeRings;e.preventDefault();return;}
    if(st.flashKey.includes(e.code)){
      e.preventDefault();Snd.ensure();
      const ox=V.pl[0],oy=V.pl[1];
      if(E.sim_cmd_flash(G.cur.x,G.cur.y)){
        const nx=V.pl[0],ny=V.pl[1];G.ppx=nx;G.ppy=ny;
        G.fx.push({k:'flash',x:ox,y:oy,x2:nx,y2:ny,t:0,life:0.45});
        if(Math.abs(nx-ox)>1)G.facing=nx>ox?1:-1;
        Snd.flash();
      }
    }else if(e.code===st.stopKey){e.preventDefault();E.sim_cmd_stop();G.rmb=false;}
  });
}

/* ---------------- loop ---------------- */
function resize(){
  const dpr=Math.min(window.devicePixelRatio||1,DPR_CAPS[Q.level]);
  const cw=Math.max(1,Math.round(canvas.clientWidth*dpr)),ch=Math.max(1,Math.round(canvas.clientHeight*dpr));
  if(cw===view.cw&&ch===view.ch&&dpr===view.dpr&&bg)return;
  canvas.width=cw;canvas.height=ch;view.cw=cw;view.ch=ch;view.dpr=dpr;
  view.s=Math.min(cw/W,ch/H);view.ox=(cw-W*view.s)/2;view.oy=(ch-H*view.s)/2;
  bg=makeBackground(view.s);
}
function frame(now){
  raf=requestAnimationFrame(frame);
  trackFrameTime(now-lastNow);
  const rdt=Math.min(0.1,Math.max(0,(now-lastNow)/1000));lastNow=now;
  tick(rdt);
}
function tick(rdt,noRender){
  resize();
  if(!G){if(!noRender)drawIdle();return;}
  let alpha=1;
  if(G.running&&!G.paused){
    if(G.slowT>0){G.slowT-=rdt;if(G.slowT<=0)G.slow=1;}
    const sc=G.slowT>0?G.slow:Math.min(1,G.slow+rdt*4);
    G.slow=sc;
    G.acc+=rdt*sc;
    let n=0;while(G.acc>=DT&&n<MAX_STEPS){step();G.acc-=DT;n++;}
    if(n>=MAX_STEPS)G.acc=Math.min(G.acc,DT);
    alpha=G.acc/DT;
    const sdt=rdt*sc;
    G.vt+=sdt;
    updateFx(sdt,rdt);
    if(G.ending){G.endT+=rdt;if(G.endT>1.5&&!G.ended){G.ended=true;G.running=false;
      fire('runEnd',endPayload(false));}}
    else fire('tick',base());
  }
  if(!noRender)render(alpha,rdt);
}
function updateFx(sdt,rdt){
  G.hitFlash=Math.max(0,G.hitFlash-rdt*2.2);G.shake=Math.max(0,G.shake-rdt*2.8);
  for(const f of G.fx)f.t+=sdt;G.fx=G.fx.filter(f=>f.t<f.life);
  for(const p of G.pops)p.t+=rdt;G.pops=G.pops.filter(p=>p.t<p.life);
  for(const p of G.parts){p.t+=sdt;p.vy+=(p.g||0)*sdt;p.x+=p.vx*sdt;p.y+=p.vy*sdt;p.vx*=1-1.5*sdt;}G.parts=G.parts.filter(p=>p.t<p.life);
  if(G.parts.length>500)G.parts.splice(0,G.parts.length-500);
  if(G.marker){G.marker.t+=rdt;if(G.marker.t>0.5)G.marker=null;}
  // projectile bookkeeping: trails, gone detection
  const live=new Set();const n=E.sim_proj_count(),S=V.S,P=V.proj;
  for(let i=0;i<n;i++){const r=i*S,id=Math.round(P[r+11]);live.add(id);const m=G.meta.get(id);if(!m)continue;m.seen=true;
    if(m.sk===0||m.sk===3){m.lx=P[r];m.ly=P[r+1];const tr=m.trail,l=tr[tr.length-1];
      if(!l||Math.hypot(l[0]-P[r],l[1]-P[r+1])>18){tr.push([P[r],P[r+1],G.vt]);if(tr.length>22)tr.shift();}
      emitParticles(m,P[r],P[r+1],P[r+2],P[r+3],P[r+5],sdt);}}
  for(const [id,m] of G.meta){if(live.has(id))continue;G.meta.delete(id);onGone(m);}
}
function emitParticles(m,x,y,dx,dy,hw,dt){
  const pal=PAL[m.el],k=dt*60*(G.settings.rm?0.4:1);
  if(m.el==='fire'){for(let i=0;i<2*k;i++)if(Math.random()<0.8)G.parts.push({x:x-dx*hw*0.5+(Math.random()-0.5)*hw,y:y-dy*hw*0.5+(Math.random()-0.5)*hw,vx:-dx*120+(Math.random()-0.5)*80,vy:-dy*120-60*Math.random(),t:0,life:0.35+Math.random()*0.3,col:Math.random()<0.5?pal.mid:pal.core,r:3+Math.random()*5,add:true});}
  else if(m.el==='ice'){if(Math.random()<0.7*k)G.parts.push({x:x+(Math.random()-0.5)*hw*1.6,y:y+(Math.random()-0.5)*hw*1.6,vx:-dx*40,vy:-dy*40,t:0,life:0.6,col:pal.core,r:5+Math.random()*4,star:true,add:true});}
  else if(m.el==='electric'){if(Math.random()<0.4*k)G.parts.push({x:x+(Math.random()-0.5)*hw*2,y:y+(Math.random()-0.5)*hw*2,vx:0,vy:0,t:0,life:0.12,col:pal.mid,r:hw*0.5,spark:true,add:true});}
}
function onGone(m){
  if(m.sk===1){G.fx.push({k:'beam',m,t:0,life:0.32,hit:m.hit});Snd.boom();if(m.hit)G.shake=Math.max(G.shake,0.6);else G.shake=Math.max(G.shake,0.25);}
  else if(m.sk===2){G.fx.push({k:'blast',x:m.cx,y:m.cy,r:m.r,el:m.el,t:0,life:0.4});Snd.boom();G.shake=Math.max(G.shake,0.2);}
  else if(m.sk===4){G.fx.push({k:'ringEnd',m,t:0,life:0.3});}
  else if(m.lx!=null){G.fx.push({k:m.hit?'impact':'fizz',x:m.lx,y:m.ly,el:m.el,r:m.s.width/2,t:0,life:m.hit?0.4:0.25});}
}

/* ---------------- background (original night lane, top-down) ---------------- */
function makeBackground(s){
  const c=document.createElement('canvas');c.width=Math.max(1,Math.round(W*s));c.height=Math.max(1,Math.round(H*s));
  const g=c.getContext('2d');g.scale(s,s);
  const R=SliverCreatures.helpers.R;
  let gr=g.createLinearGradient(0,0,0,H);gr.addColorStop(0,'#0f1524');gr.addColorStop(0.5,'#131a2b');gr.addColorStop(1,'#0d1220');
  g.fillStyle=gr;g.fillRect(0,0,W,H);
  // grass verges (top/bottom)
  for(let i=0;i<900;i++){const x=R(i*1.31)*W,top=R(i*2.7)<0.5,y=top?R(i*3.9)*260:H-R(i*3.9)*260;
    g.strokeStyle=`rgba(${40+R(i)*20|0},${70+R(i*5)*30|0},${62+R(i*7)*20|0},${0.35+R(i*9)*0.35})`;g.lineWidth=3;
    g.beginPath();for(let j=-2;j<=2;j++){g.moveTo(x+j*5,y);g.quadraticCurveTo(x+j*7,y-10,x+j*11+(R(i*4)-0.5)*8,y-18-R(i*6)*10);}g.stroke();}
  // flagstone lane in the middle band
  const y0=230,y1=H-230;
  g.fillStyle='rgba(8,11,20,.6)';g.fillRect(0,y0-14,W,y1-y0+28);
  let row=0;
  for(let y=y0;y<y1;row++){
    const h=70+R(row*3.3)*40;let x=-R(row*1.7)*80;
    while(x<W){const w=90+R(row*7+x)*90,v=0.62+R(x*1.7+row)*0.22;
      g.fillStyle=`rgb(${38*v|0},${46*v|0},${64*v|0})`;g.fillRect(x+4,y+4,w-8,Math.min(h,y1-y)-8);
      g.fillStyle=`rgba(${58*v|0},${68*v|0},${92*v|0},.9)`;g.fillRect(x+4,y+4,w-8,5);
      if(R(x*3.1+row*2)>0.9){g.strokeStyle='rgba(5,7,14,.7)';g.lineWidth=2;g.beginPath();const mx=x+w*0.4;g.moveTo(mx,y+8);g.lineTo(mx+14,y+h*0.5);g.lineTo(mx+4,y+h-10);g.stroke();}
      if(R(x*5.3+row)>0.93){g.fillStyle='rgba(242,182,50,.22)';g.beginPath();g.ellipse(x+w*0.6,y+h*0.6,9,6,0,0,Math.PI*2);g.fill();}
      x+=w;}
    y+=h;}
  // pebbles
  for(let i=0;i<160;i++){const x=R(i*8.1)*W,y=R(i*6.3)*H;g.fillStyle='#232a3c';g.beginPath();g.ellipse(x,y,7,4,0,0,Math.PI*2);g.fill();g.fillStyle='#3a4360';g.beginPath();g.ellipse(x-1,y-1.5,4,2,0,0,Math.PI*2);g.fill();}
  // moonlight wash + vignette
  gr=g.createRadialGradient(W*0.7,H*0.2,0,W*0.7,H*0.2,W*0.8);gr.addColorStop(0,'rgba(120,140,220,.10)');gr.addColorStop(1,'rgba(120,140,220,0)');g.fillStyle=gr;g.fillRect(0,0,W,H);
  gr=g.createRadialGradient(W/2,H/2,H*0.45,W/2,H/2,W*0.7);gr.addColorStop(0,'rgba(0,0,0,0)');gr.addColorStop(1,'rgba(0,0,0,.55)');g.fillStyle=gr;g.fillRect(0,0,W,H);
  // arena rim
  g.strokeStyle='rgba(150,170,230,.18)';g.lineWidth=6;g.strokeRect(3,3,W-6,H-6);
  return c;
}

/* ---------------- rendering ---------------- */
function setWorld(c,sx=0,sy=0){c.setTransform(view.s,0,0,view.s,view.ox+sx,view.oy+sy);}
function drawIdle(){ctx.setTransform(1,0,0,1,0,0);ctx.fillStyle='#04060b';ctx.fillRect(0,0,view.cw,view.ch);if(bg)ctx.drawImage(bg,view.ox,view.oy);}
function render(alpha,rdt){
  const c=ctx;const Hp=SliverCreatures.helpers;
  c.setTransform(1,0,0,1,0,0);c.globalAlpha=1;c.globalCompositeOperation='source-over';
  c.fillStyle='#04060b';c.fillRect(0,0,view.cw,view.ch);
  const sh=G.settings.rm?0:G.shake*G.shake*14*view.s,sx=(Math.random()-0.5)*2*sh,sy=(Math.random()-0.5)*2*sh;
  c.drawImage(bg,view.ox+sx,view.oy+sy);
  setWorld(c,sx,sy);
  c.save();c.beginPath();c.rect(-OFF*0.3,-OFF*0.3,W+OFF*0.6,H+OFF*0.6);c.clip();
  const t=G.vt;
  drawMarker(c);
  drawGroundAoE(c,t);
  drawIndicators(c,t);
  // y-sorted actors
  const px=G.ppx+(V.pl[0]-G.ppx)*alpha,py=G.ppy+(V.pl[1]-G.ppy)*alpha;
  G.px=px;G.py=py;
  if(G.settings.rangeRings)drawRangeRings(c,px,py);
  const actors=[];
  for(const h of G.harv)if(h.alpha>0.01&&!h.offscreen)actors.push({y:h.y,f:()=>drawHarvCached(c,h,t,sx,sy)});
  actors.push({y:py,f:()=>drawPlayer(c,px,py,t)});
  actors.sort((a,b)=>a.y-b.y);for(const a of actors)a.f();
  drawProjectiles(c,alpha,t);
  if(G.demo)drawDemo(c,t);
  drawParticles(c);
  drawFx(c,t);
  c.restore();
  drawEdgeMarkers(c,t);
  // player bar + pops on top
  if(G.lives>0||G.vt-G.deathT<0.6)SliverCreatures.bar(c,G.creature,px,py+R0()*0.55,CS,G.facing,t);
  drawPops(c);
  // screen-space hit vignette
  if(G.hitFlash>0){c.setTransform(1,0,0,1,0,0);const g=c.createRadialGradient(view.cw/2,view.ch/2,view.ch*0.3,view.cw/2,view.ch/2,view.cw*0.7);
    g.addColorStop(0,'rgba(255,30,50,0)');g.addColorStop(1,`rgba(255,30,50,${(G.settings.rm?0.25:0.55)*G.hitFlash})`);c.fillStyle=g;c.fillRect(0,0,view.cw,view.ch);}
  if(G.ending){c.setTransform(1,0,0,1,0,0);c.fillStyle=`rgba(4,6,11,${Math.min(0.55,G.endT*0.4)})`;c.fillRect(0,0,view.cw,view.ch);}
}
function R0(){return V.pl[9]||champR();}
/* Range rings (CEO tool): rings every 100 game units around the player, brighter every 500, plus each Harvester's distance. */
function drawRangeRings(c,px,py){
  const s=view.s;c.save();c.textAlign='center';c.textBaseline='middle';
  for(let d=100;d<=1500;d+=100){const major=d%500===0;
    c.lineWidth=(major?2:1.2)/s;c.strokeStyle=major?'rgba(120,255,200,0.6)':'rgba(120,255,200,0.25)';c.setLineDash(major?[]:[10/s,8/s]);
    c.beginPath();c.arc(px,py,d,0,Math.PI*2);c.stroke();c.setLineDash([]);
    c.font=`600 ${(major?13:11)/s}px "Barlow Condensed",system-ui,sans-serif`;
    c.fillStyle=major?'rgba(190,255,225,0.95)':'rgba(190,255,225,0.6)';c.fillText(String(d),px,py-d-9/s);}
  c.font=`700 ${13/s}px "Barlow Condensed",system-ui,sans-serif`;
  for(const h of G.harv){if(h.alpha<0.05||h.state==='hidden')continue;
    const d=Math.hypot(h.x-px,h.y-py);const hx=Math.max(30,Math.min(W-30,h.x)),hy=Math.max(30,Math.min(H-60,h.y));
    const txt=Math.round(d)+' u',w=c.measureText(txt).width+12/s;
    c.fillStyle='rgba(5,6,10,0.75)';c.fillRect(hx-w/2,hy+34-10/s,w,20/s);c.fillStyle='#ffd166';c.fillText(txt,hx,hy+34);}
  c.restore();}
function drawMarker(c){
  const m=G.marker;if(!m)return;const k=m.t/0.5,r=50*(1-k)+12;
  c.save();c.strokeStyle=`rgba(120,255,170,${1-k})`;c.lineWidth=5;
  for(let i=0;i<4;i++){const a=i*Math.PI/2+k*1.2;c.beginPath();c.arc(m.x,m.y,r,a+0.2,a+1.2);c.stroke();}
  c.restore();
}
function rect(c,x,y,dx,dy,len,hw){const nx=-dy,ny=dx;c.beginPath();c.moveTo(x+nx*hw,y+ny*hw);c.lineTo(x+dx*len+nx*hw,y+dy*len+ny*hw);c.lineTo(x+dx*len-nx*hw,y+dy*len-ny*hw);c.lineTo(x-nx*hw,y-ny*hw);c.closePath();}
function drawGroundAoE(c,t){
  const n=E.sim_proj_count(),S=V.S,P=V.proj;
  for(let i=0;i<n;i++){
    const r=i*S,k=Math.round(P[r+7]);if(!isAoE(k))continue;
    const id=Math.round(P[r+11]),m=G.meta.get(id);const el=m?m.el:'physical',pal=PAL[el];
    const left=Math.max(0,P[r+8]),total=m&&m.total?m.total:Math.max(left,0.5),prog=Math.min(1,1-left/total);
    c.save();if(m&&m.spent)c.globalAlpha=0.25;   // cancelled volley strike: harmless, shown as a fading ghost
    if(k===1){
      const x=P[r],y=P[r+1],dx=P[r+2],dy=P[r+3],hw=P[r+5],len=P[r+6];
      rect(c,x,y,dx,dy,len,hw);c.fillStyle=rgba(pal.tele,0.10+0.12*prog);c.fill();
      c.lineWidth=4;c.strokeStyle=rgba(pal.tele,0.55+0.35*prog);c.setLineDash([28,16]);c.lineDashOffset=-t*120;c.stroke();c.setLineDash([]);
      rect(c,x,y,dx,dy,len,hw*prog);c.fillStyle=rgba(pal.mid,0.18+0.25*prog);c.fill();
      c.globalCompositeOperation='lighter';rect(c,x,y,dx,dy,len,Math.max(2,hw*0.08));c.fillStyle=rgba(pal.core,0.25+0.5*prog*prog);c.fill();
    }else if(k===2){
      const x=P[r],y=P[r+1],rad=P[r+5];
      c.beginPath();c.arc(x,y,rad,0,Math.PI*2);c.fillStyle=rgba(pal.tele,0.10);c.fill();
      c.lineWidth=5;c.strokeStyle=rgba(pal.tele,0.75);c.stroke();
      c.beginPath();c.arc(x,y,rad*prog,0,Math.PI*2);c.fillStyle=rgba(pal.mid,0.22+0.2*prog);c.fill();
      // rune ticks rotating
      c.lineWidth=3;c.strokeStyle=rgba(pal.core,0.6);for(let j=0;j<12;j++){const a=j/12*Math.PI*2+t*0.8;c.beginPath();c.moveTo(x+Math.cos(a)*rad*0.86,y+Math.sin(a)*rad*0.86);c.lineTo(x+Math.cos(a)*rad*0.95,y+Math.sin(a)*rad*0.95);c.stroke();}
      if(el==='electric'&&Math.random()<0.5){const a=Math.random()*Math.PI*2,b=a+0.8+Math.random();Hp().bolt(c,x+Math.cos(a)*rad*0.9,y+Math.sin(a)*rad*0.9,x+Math.cos(b)*rad*0.9,y+Math.sin(b)*rad*0.9,pal.mid,Math.random()*99,26,7,3);}
    }else if(k===4){
      const x=m?m.cx:P[r],y=m?m.cy:P[r+1],rad=m?m.r:P[r+5],band=m?m.band:40,dur=m?m.dur:1.5;
      const age=m?G.t-m.born:0,form=m?m.total:0,act=V.ex?V.ex[i*V.XS+2]>0.5:age>=form;
      if(!act)drawRing(c,x,y,rad,band,el,t,false,Math.min(1,age/Math.max(0.01,form)));
      else drawRing(c,x,y,rad,band,el,t,true,Math.min(1,(age-form)/Math.max(0.01,dur)));
    }
    c.restore();
  }
}
function Hp(){return SliverCreatures.helpers;}
/* --- ring cage (original): a rune-circle that FORMS (band sweeps in, runes converge) then goes ACTIVE (live edge) --- */
function drawRing(c,x,y,rad,band,el,t,active,prog){
  const pal=PAL[el]||PAL.physical,rm=G&&G.settings.rm,mid=Math.max(0,rad-band/2),TAU=Math.PI*2;
  c.save();
  if(!active){
    // forming: faint floor tint, dashed rim pair, band sweeping clockwise from 12 o'clock, 8 runes sliding onto the rim
    c.beginPath();c.arc(x,y,rad,0,TAU);c.fillStyle=rgba(pal.tele,0.05+0.05*prog);c.fill();
    c.setLineDash([18,14]);c.lineDashOffset=rm?0:-t*60;c.lineWidth=3;c.strokeStyle=rgba(pal.tele,0.55);
    c.beginPath();c.arc(x,y,rad,0,TAU);c.stroke();c.beginPath();c.arc(x,y,Math.max(0,rad-band),0,TAU);c.stroke();c.setLineDash([]);
    c.lineWidth=band;c.strokeStyle=rgba(pal.mid,0.25+0.35*prog);c.beginPath();c.arc(x,y,mid,-Math.PI/2,-Math.PI/2+TAU*prog);c.stroke();
    for(let j=0;j<8;j++){const a=j/8*TAU+(rm?0:t*0.6),rr=mid+(1-prog)*rad*0.6;
      c.save();c.translate(x+Math.cos(a)*rr,y+Math.sin(a)*rr);c.rotate(a);c.fillStyle=rgba(pal.core,0.4+0.5*prog);
      c.beginPath();c.moveTo(-band*0.6,0);c.lineTo(0,-band*0.35);c.lineTo(band*0.6,0);c.lineTo(0,band*0.35);c.closePath();c.fill();c.restore();}
  }else{
    // active: the band is lethal. Bright core stroke, glow, rotating shards, and a thin timer arc outside showing time left
    const pul=rm?0.85:0.75+0.25*Math.sin(t*22);
    c.beginPath();c.arc(x,y,Math.max(0,rad-band),0,TAU);c.fillStyle=rgba(pal.tele,0.06);c.fill();
    c.globalCompositeOperation='lighter';
    c.lineWidth=band*2.2;c.strokeStyle=rgba(pal.glow,0.18*pul);c.beginPath();c.arc(x,y,mid,0,TAU);c.stroke();
    c.lineWidth=band;c.strokeStyle=rgba(pal.mid,0.75*pul);c.stroke();
    c.lineWidth=Math.max(3,band*0.25);c.strokeStyle=rgba(pal.core,0.95);c.stroke();
    for(let j=0;j<14;j++){const a=j/14*TAU+(rm?0:t*1.8);c.fillStyle=rgba(pal.core,0.7);
      c.beginPath();c.arc(x+Math.cos(a)*mid,y+Math.sin(a)*mid,band*0.32,0,TAU);c.fill();}
    if(el==='electric'&&!rm&&Math.random()<0.6){const a=Math.random()*TAU,b=a+0.3+Math.random()*0.5;
      Hp().bolt(c,x+Math.cos(a)*mid,y+Math.sin(a)*mid,x+Math.cos(b)*mid,y+Math.sin(b)*mid,pal.core,Math.random()*99,band*0.6,6,3);}
    c.globalCompositeOperation='source-over';
    c.lineWidth=5;c.strokeStyle=rgba(pal.core,0.8);c.beginPath();c.arc(x,y,rad+14,-Math.PI/2,-Math.PI/2+TAU*(1-prog));c.stroke();
  }
  c.restore();
}
/* --- returning missile (original): a crescent "glaive" pair orbits the core. Out: thin tether + turn mark.
       Back: tether goes solid, glaives spin the other way and chevrons point home. --- */
function drawReturner(c,x,y,dx,dy,hw,el,t,id,back,ox,oy,turn){
  const pal=PAL[el]||PAL.physical,rm=G&&G.settings.rm,TAU=Math.PI*2;
  c.save();
  // tether to the caster
  c.lineWidth=back?6:3;c.strokeStyle=rgba(pal.tele,back?0.45:0.22);
  if(!back){c.setLineDash([10,12]);c.lineDashOffset=rm?0:-t*80;}
  c.beginPath();c.moveTo(ox,oy);c.lineTo(x,y);c.stroke();c.setLineDash([]);
  if(!back&&turn&&G.settings.indicator!=='off'){ // where it will turn around
    c.strokeStyle=rgba(pal.tele,0.5);c.lineWidth=4;const s=hw*0.5;
    c.beginPath();c.moveTo(turn[0]-s,turn[1]-s);c.lineTo(turn[0]+s,turn[1]+s);c.moveTo(turn[0]+s,turn[1]-s);c.lineTo(turn[0]-s,turn[1]+s);c.stroke();}
  if(back){ // homing chevrons along the tether
    const L=Math.hypot(ox-x,oy-y)||1,ux=(ox-x)/L,uy=(oy-y)/L,a=Math.atan2(uy,ux);
    for(let j=1;j<=3;j++){const d=((rm?0:t*400)+j*hw*1.6)%Math.min(L,hw*5)+hw*1.2;if(d>L)continue;
      c.save();c.translate(x+ux*d,y+uy*d);c.rotate(a);c.fillStyle=rgba(pal.core,0.55);
      c.beginPath();c.moveTo(14,0);c.lineTo(-8,-14);c.lineTo(-2,0);c.lineTo(-8,14);c.closePath();c.fill();c.restore();}
  }
  // orbiting crescent glaives
  c.translate(x,y);c.rotate((rm?0:t*(back?-9:9))+id);
  c.globalCompositeOperation='lighter';
  for(let j=0;j<2;j++){c.rotate(Math.PI);
    c.fillStyle=rgba(back?pal.core:pal.mid,back?0.85:0.65);
    c.beginPath();c.arc(0,0,hw*1.25,-0.9,0.9);c.arc(hw*0.35,0,hw*1.05,0.95,-0.95,true);c.closePath();c.fill();}
  c.restore();
}
function drawIndicators(c,t){
  const mode=G.settings.indicator;
  if(mode==='off')return;
  c.save();
  for(const h of G.harv){
    if(h.state!=='windup'||!h.shot||isAoE(h.shot.sk))continue;
    const s=h.shot,pal=PAL[s.el],[dx,dy]=h.dir,k=h.charge,len=aimLen(h);
    rect(c,h.x,h.y,dx,dy,len,s.width/2);
    const fa=s.el==='physical'?0.55:1;c.fillStyle=rgba(pal.tele,(0.05+0.07*k)*fa);c.fill();c.lineWidth=3;c.strokeStyle=rgba(pal.tele,0.35+0.4*k);c.stroke();
    rect(c,h.x,h.y,dx,dy,len*k,s.width/2);c.fillStyle=rgba(pal.tele,0.07*fa);c.fill();
    // arrow head
    const ex=h.x+dx*len,ey=h.y+dy*len,nx=-dy,ny=dx,w=s.width/2;
    c.beginPath();c.moveTo(ex+dx*w,ey+dy*w);c.lineTo(ex+nx*w*1.3,ey+ny*w*1.3);c.lineTo(ex-nx*w*1.3,ey-ny*w*1.3);c.closePath();c.fillStyle=rgba(pal.tele,0.25+0.4*k);c.fill();
  }
  if(mode==='always'){
    const n=E.sim_proj_count(),S=V.S,P=V.proj;
    for(let i=0;i<n;i++){const r=i*S,k=Math.round(P[r+7]);if(k!==0&&k!==3)continue;
      const m=G.meta.get(Math.round(P[r+11])),pal=PAL[m?m.el:'physical'];
      rect(c,P[r],P[r+1],P[r+2],P[r+3],Math.max(0,P[r+6]),P[r+5]);c.lineWidth=3;c.strokeStyle=rgba(pal.tele,0.35);c.setLineDash([20,14]);c.stroke();c.setLineDash([]);}
  }
  c.restore();
}
// Off-screen casters always get a warning at the screen edge during the windup (CEO fix). With the aim indicator off
// it is only a small "tide-mark" glyph (no aim line, no big glow): you know where it comes from, not where it aims.
function drawEdgeCue(c,h,t){
  const pal=PAL[h.shot.el],x=Math.max(34,Math.min(W-34,h.x)),y=Math.max(34,Math.min(H-34,h.y));
  const a=Math.atan2(h.y-y,h.x-x)||Math.atan2(h.y-H/2,h.x-W/2),k=h.state==='windup'?h.charge:1,pul=0.55+0.45*Math.sin(t*14);
  c.save();c.translate(x,y);c.rotate(a);
  // three nested arcs opening toward the arena, filling in as the windup charges
  c.lineCap='round';
  for(let j=0;j<3;j++){const on=k>=j/3;c.lineWidth=on?6:3;c.strokeStyle=rgba(on?pal.core:pal.mid,(on?0.85:0.35)*pul);
    c.beginPath();c.arc(-6,0,16+j*13,Math.PI-0.75,Math.PI+0.75);c.stroke();}
  c.fillStyle=rgba(pal.mid,0.9);c.beginPath();c.arc(-6,0,5,0,Math.PI*2);c.fill();
  c.restore();
}
function drawEdgeMarkers(c,t){
  for(const h of G.harv){
    if(!h.offscreen||!h.shot||(h.state!=='windup'&&h.state!=='channel'))continue;
    if(G.settings.indicator==='off'){drawEdgeCue(c,h,t);G.edgeCues=(G.edgeCues||0)+1;continue;}
    const pal=PAL[h.shot.el];
    const x=Math.max(50,Math.min(W-50,h.x)),y=Math.max(50,Math.min(H-50,h.y));
    const a=Math.atan2(h.y-y,h.x-x),k=h.state==='windup'?h.charge:1,pul=0.6+0.4*Math.sin(t*18);
    c.save();c.translate(x,y);
    c.globalCompositeOperation='lighter';
    const g=c.createRadialGradient(0,0,0,0,0,140);g.addColorStop(0,rgba(pal.glow,0.6*pul));g.addColorStop(1,rgba(pal.glow,0));c.fillStyle=g;c.fillRect(-140,-140,280,280);
    c.globalCompositeOperation='source-over';
    c.rotate(a+Math.PI);
    // inward chevron (danger coming from beyond the edge) + charge arc
    c.fillStyle=rgba(pal.core,0.95);c.strokeStyle='#07060c';c.lineWidth=5;
    for(let j=0;j<2;j++){c.beginPath();const o=-j*26-10;c.moveTo(o+24,0);c.lineTo(o-8,-26);c.lineTo(o-8,-12);c.lineTo(o+6,0);c.lineTo(o-8,12);c.lineTo(o-8,26);c.closePath();c.stroke();c.fill();}
    c.rotate(-a-Math.PI);c.lineWidth=7;c.strokeStyle=rgba(pal.mid,0.9);c.beginPath();c.arc(0,0,58,-Math.PI/2,-Math.PI/2+Math.PI*2*k);c.stroke();
    c.restore();
    // aim line from the edge
    if(h.state==='windup'&&isMissile(h.shot.sk)){
      c.save();setWorld(c);rect(c,h.x,h.y,h.dir[0],h.dir[1],aimLen(h),h.shot.width/2);c.fillStyle=rgba(pal.tele,(0.04+0.06*k)*(h.shot.el==='physical'?0.55:1));c.fill();c.strokeStyle=rgba(pal.tele,0.4);c.lineWidth=3;c.stroke();c.restore();
    }
  }
}

/* --- Harvester: original hooded caster with a reaping hook, drawn in its own design units (ground at 0, faces +x) --- */
/* Perf: the Harvester body is vector-heavy (~1 ms each in software canvas), so it is rendered once per
   (pose, facing, element, charge step) into a sprite at the current view scale and blitted. The ground shadow and the
   windup charge ring stay live so the timing cue is smooth. 6 poses x 2 facings x (1 + 4 elements x 2 charge steps). */
const HARV_POSES=6,HB={x:150,y:320,w:340,h:420};
const harvCache={s:0,m:new Map()};
function drawHarvCached(c,h,t,sx,sy){
  const s=h.shot,el=s?s.el:'physical',k=h.charge||0;
  drawHarvGround(c,h,k,PAL[el]);
  if(view.s!==harvCache.s){harvCache.s=view.s;harvCache.m.clear();}
  const per=2*Math.PI/2.3,p=Math.floor(((((t+h.seed/2.3)/per)%1)+1)%1*HARV_POSES)%HARV_POSES;
  const kq=k<0.02?0:k<0.6?0.5:1,key=p+'|'+h.face+'|'+(kq?el:'-')+'|'+kq;
  let spr=harvCache.m.get(key);
  if(!spr){
    spr=document.createElement('canvas');spr.width=Math.ceil(HB.w*view.s);spr.height=Math.ceil(HB.h*view.s);
    const g=spr.getContext('2d');g.setTransform(view.s,0,0,view.s,0,0);
    drawHarvester(g,{x:HB.x,y:HB.y,alpha:1,shot:s,charge:kq,face:h.face,seed:0},p/HARV_POSES*per,true);
    if(harvCache.m.size>160)harvCache.m.clear();
    harvCache.m.set(key,spr);
  }
  c.save();c.setTransform(1,0,0,1,0,0);c.globalAlpha=h.alpha;
  c.drawImage(spr,Math.round(view.ox+sx+(h.x-HB.x)*view.s),Math.round(view.oy+sy+(h.y-HB.y)*view.s));
  c.restore();
}
function drawHarvGround(c,h,k,pal){
  c.save();c.globalAlpha=h.alpha;c.translate(h.x,h.y+26);c.scale(1,0.45);
  const g=c.createRadialGradient(0,0,0,0,0,80);g.addColorStop(0,'rgba(2,3,10,.7)');g.addColorStop(1,'rgba(2,3,10,0)');c.fillStyle=g;c.beginPath();c.arc(0,0,80,0,Math.PI*2);c.fill();
  if(k>0){c.lineWidth=7;c.strokeStyle=rgba(pal.mid,0.85);c.beginPath();c.arc(0,0,86,-Math.PI/2,-Math.PI/2+Math.PI*2*k);c.stroke();
    c.globalCompositeOperation='lighter';c.fillStyle=rgba(pal.glow,0.25*k);c.beginPath();c.arc(0,0,86,0,Math.PI*2);c.fill();}
  c.restore();
}
function drawHarvester(c,h,t,noGround){
  const Hh=Hp(),{part,emit,smooth,E:El,Ci,cap,addGlow,flushGlows,LT,hx,mix,INKC}=Hh;
  const s=h.shot,el=s?s.el:'physical',pal=PAL[el],k=h.charge||0;
  const bob=Math.sin(t*2.3+h.seed)*2.2,lift=6+bob;
  c.save();c.globalAlpha=h.alpha;
  // ground: hover shadow + charge circle
  c.save();c.translate(h.x,h.y+26);c.scale(1,0.45);if(noGround)c.scale(0,0);
  const g=c.createRadialGradient(0,0,0,0,0,80);g.addColorStop(0,'rgba(2,3,10,.7)');g.addColorStop(1,'rgba(2,3,10,0)');c.fillStyle=g;c.beginPath();c.arc(0,0,80,0,Math.PI*2);c.fill();
  if(k>0){c.lineWidth=7;c.strokeStyle=rgba(pal.mid,0.85);c.beginPath();c.arc(0,0,86,-Math.PI/2,-Math.PI/2+Math.PI*2*k);c.stroke();
    c.globalCompositeOperation='lighter';c.fillStyle=rgba(pal.glow,0.25*k);c.beginPath();c.arc(0,0,86,0,Math.PI*2);c.fill();}
  c.restore();
  c.translate(h.x,h.y+26);c.scale(HS*h.face,HS);
  LT.on=k>0.02;LT.col=LT.on?pal.glow.slice():[255,244,226];
  const m=c.getTransform();const lx=26,ly=-78-lift;LT.x=m.a*lx+m.c*ly+m.e;LT.y=m.b*lx+m.d*ly+m.f;LT.range=110*Math.hypot(m.c,m.d);
  const ROBE='#2b2244',ROBEF='#1b1530',TRIM='#8e7d62',BONE='#d9ccb0',IRON='#4a4a58';
  // back sleeve + hook shaft
  part(c,cc=>cap(cc,20,-6-lift,26,-92-lift,2.2,2.2),'#3a2c22',{x:23,y:-50-lift,r:6,gloss:0.3,ow:1.3});
  // robe body: tattered hem
  const hem=[];for(let i=0;i<=8;i++){const x=-22+i*5.2;hem.push([x,(i%2?-2:4)-lift+Math.sin(t*5+i+h.seed)*1.5]);}
  const pts=[[-20,-30-lift],[-16,-52-lift],[-8,-68-lift],[3,-74-lift],[13,-68-lift],[18,-56-lift],[15,-44-lift],[20,-24-lift],[20,-2-lift]].concat(hem.reverse());
  const body=cc=>smooth(cc,pts,true,0.7);
  part(c,body,ROBE,{x:0,y:-40-lift,r:30,gloss:0.4,k:0.45});
  // trim band + hood opening
  c.save();c.beginPath();body(c);c.clip();
  c.strokeStyle=TRIM;c.lineWidth=3;c.beginPath();c.moveTo(-24,-14-lift);c.quadraticCurveTo(0,-8-lift,24,-14-lift);c.stroke();
  c.strokeStyle='rgba(10,6,20,.6)';c.lineWidth=1.6;for(const x of [-12,-3,6]){c.beginPath();c.moveTo(x,-48-lift);c.quadraticCurveTo(x-2,-26-lift,x+1,-4-lift);c.stroke();}
  c.restore();
  c.fillStyle='#05040a';c.beginPath();smooth(c,[[4,-66-lift],[12,-63-lift],[15,-54-lift],[10,-48-lift],[4,-52-lift]],true,0.8);c.fill();
  // eyes
  const ec=mix(pal.mid,[255,255,255],0.4);
  emit(c,cc=>{El(cc,9,-58-lift,1.8,1.2);El(cc,13.5,-57.5-lift,1.5,1.1);},ec,{x:11,y:-58-lift,r:3,gr:3,ga:0.5+0.4*k,ow:0});
  // front sleeve + skeletal hand
  part(c,cc=>smooth(cc,[[6,-44-lift],[16,-46-lift],[24,-38-lift],[20,-32-lift],[10,-36-lift]],true,0.8),ROBEF,{x:15,y:-40-lift,r:8,gloss:0.3});
  part(c,cc=>El(cc,24,-38-lift,3.2,2.6),BONE,{x:24,y:-38-lift,r:3,gloss:0.5,ow:1.1});
  // reaping hook blade at top of shaft
  const bx=26,by=-92-lift;
  part(c,cc=>{cc.moveTo(bx-1,by+2);cc.quadraticCurveTo(bx+8,by-14,bx+30,by-6);cc.quadraticCurveTo(bx+14,by-8,bx+3,by+5);cc.closePath();},IRON,{x:bx+12,y:by-5,r:10,gloss:0.9,ow:1.3});
  c.strokeStyle=rgba([235,230,220],0.85);c.lineWidth=1;c.beginPath();c.moveTo(bx+2,by);c.quadraticCurveTo(bx+10,by-11,bx+28,by-6);c.stroke();
  // charge orb at the blade root
  if(k>0.02){emit(c,cc=>Ci(cc,bx,by+2,2+5*k),pal.core,{x:bx,y:by+2,r:4+6*k,gr:3.2,ga:0.4+0.5*k,ow:1});
    if(el==='electric'&&Math.random()<0.6)Hh.bolt(c,bx,by+2,bx+(Math.random()-0.5)*30,by+(Math.random()-0.5)*30,pal.mid,Math.random()*99,4,5,0.8);}
  c.restore();
  flushGlows(c,h.alpha);
}

function drawPlayer(c,x,y,t){
  const dead=G.vt-G.deathT,inv=V.pl[7];
  const gy=y+R0()*0.55;
  // true-scale hitbox ring on the ground
  c.save();c.strokeStyle='rgba(140,255,190,.42)';c.lineWidth=3.5;c.beginPath();c.arc(x,y,R0(),0,Math.PI*2);c.stroke();
  // temporary hitbox highlight: bold for the first seconds of each run, then fades back to the faint ring
  const hbK=Math.max(0,Math.min(1,(8-(G.vt||0))/2));
  if(hbK>0){c.fillStyle='rgba(140,255,190,'+(0.22*hbK)+')';c.fill();c.strokeStyle='rgba(170,255,205,'+(0.95*hbK)+')';c.lineWidth=6;c.stroke();
    c.beginPath();c.moveTo(x-12,y);c.lineTo(x+12,y);c.moveTo(x,y-12);c.lineTo(x,y+12);c.lineWidth=3;c.stroke();}
  c.restore();
  let alpha=1;
  if(G.lives<=0){alpha=Math.max(0,1-dead/0.6);}
  else if(dead<1.2){alpha=dead<0.35?1-dead/0.35:Math.min(1,(dead-0.35)/0.3);}
  if(inv>0&&G.lives>0&&dead>0.5)alpha*=0.55+0.45*(Math.sin(t*40)>0?1:0);
  if(alpha<=0.01)return;
  const flashA=dead<0.25?1-dead/0.25:0;
  SliverCreatures.draw(c,G.creature,x,gy,{scale:CS,facing:G.facing,ph:G.ph,t,light:true,alpha,tint:[255,80,90],tintA:flashA});
}
function drawProjectiles(c,alpha,t){
  const n=E.sim_proj_count(),S=V.S,P=V.proj;
  for(let i=0;i<n;i++){
    const r=i*S,k=Math.round(P[r+7]);if(k!==0&&k!==3)continue;
    const id=Math.round(P[r+11]),m=G.meta.get(id),el=m?m.el:'physical';
    const dx=P[r+2],dy=P[r+3],sp=P[r+4],hw=P[r+5];
    const x=P[r]-dx*sp*DT*(1-alpha),y=P[r+1]-dy*sp*DT*(1-alpha);
    if(k===3&&m){const back=V.ex?V.ex[i*V.XS+2]>0.5:(x-m.ox)*dx+(y-m.oy)*dy<0;
      const tr=m.range>0&&m.dir?[m.ox+m.dir[0]*m.range,m.oy+m.dir[1]*m.range]:null;
      drawReturner(c,x,y,dx,dy,hw,el,t,id,back,m.ox,m.oy,tr);}
    drawTrail(c,m,x,y,hw,el,t);
    drawMissile(c,x,y,dx,dy,hw,el,t,id,P[r+14]>0.5);
  }
}
function drawTrail(c,m,x,y,hw,el,t){
  if(!m||m.trail.length<1)return;const pal=PAL[el];
  // one tapered ribbon (single fill, so no overlapping-cap beads), fading with age
  const pts=m.trail.filter(p=>G.vt-p[2]<0.3).map(p=>[p[0],p[1]]);pts.push([x,y]);
  if(pts.length<2)return;
  const L=[],Rr=[],n=pts.length;
  for(let i=0;i<n;i++){const a=pts[Math.max(0,i-1)],b=pts[Math.min(n-1,i+1)];let dx=b[0]-a[0],dy=b[1]-a[1];const d=Math.hypot(dx,dy)||1;dx/=d;dy/=d;
    const w=hw*(el==='physical'?0.55:0.85)*Math.pow(i/(n-1),0.7);L.push([pts[i][0]-dy*w,pts[i][1]+dx*w]);Rr.push([pts[i][0]+dy*w,pts[i][1]-dx*w]);}
  const tail=pts[0];
  const g=c.createLinearGradient(tail[0],tail[1],x,y);
  const col=el==='physical'?[200,195,185]:pal.mid,a0=el==='physical'?0.22:0.55;
  g.addColorStop(0,rgba(col,0));g.addColorStop(1,rgba(col,a0));
  c.save();c.globalCompositeOperation='lighter';c.fillStyle=g;c.beginPath();c.moveTo(L[0][0],L[0][1]);
  for(const p of L)c.lineTo(p[0],p[1]);for(let i=Rr.length-1;i>=0;i--)c.lineTo(Rr[i][0],Rr[i][1]);c.closePath();c.fill();
  if(el==='electric'&&n>3){const a=pts[Math.max(0,n-7)];Hp().bolt(c,a[0],a[1],x,y,pal.mid,Math.floor(t*30)+m.id,hw*0.6,8,4);}
  c.restore();
}
function drawMissile(c,x,y,dx,dy,hw,el,t,id,ghost){
  const pal=PAL[el],ang=Math.atan2(dy,dx),Hh=Hp();
  c.save();c.translate(x,y);
  if(ghost)c.globalAlpha=0.4;
  // true hitbox edge
  c.strokeStyle=rgba(pal.tele,0.45);c.lineWidth=2.5;c.beginPath();c.arc(0,0,hw,0,Math.PI*2);c.stroke();
  c.globalCompositeOperation='lighter';
  let g=c.createRadialGradient(0,0,0,0,0,hw*2.2);g.addColorStop(0,rgba(pal.glow,0.55));g.addColorStop(1,rgba(pal.glow,0));c.fillStyle=g;c.fillRect(-hw*2.2,-hw*2.2,hw*4.4,hw*4.4);
  c.rotate(ang);
  if(el==='fire'){
    // flame comet: flickering tongues behind a white-hot core
    for(let j=0;j<5;j++){const f=Math.sin(t*30+j*2.3+id)*0.15;c.fillStyle=rgba(j<2?pal.edge:pal.mid,0.6);c.beginPath();
      c.moveTo(hw*0.7,0);c.quadraticCurveTo(0,-hw*(0.95-j*0.12),-hw*(2.4+f*3-j*0.25),(j-2)*hw*0.18);c.quadraticCurveTo(0,hw*(0.95-j*0.12),hw*0.7,0);c.fill();}
    g=c.createRadialGradient(hw*0.2,0,0,hw*0.2,0,hw*0.85);g.addColorStop(0,'rgba(255,255,240,1)');g.addColorStop(0.45,rgba(pal.core,0.95));g.addColorStop(1,rgba(pal.mid,0));
    c.fillStyle=g;c.beginPath();c.arc(hw*0.2,0,hw*0.85,0,Math.PI*2);c.fill();
  }else if(el==='ice'){
    // frost lance: slender crystal spear inside a cold halo that fills the hitbox, with orbiting ice chips
    g=c.createRadialGradient(0,0,hw*0.2,0,0,hw);g.addColorStop(0,rgba(pal.mid,0.35));g.addColorStop(1,rgba(pal.edge,0.05));c.fillStyle=g;c.beginPath();c.arc(0,0,hw,0,Math.PI*2);c.fill();
    c.globalCompositeOperation='source-over';
    const L=Math.min(hw*1.25,110),B=Math.min(hw*0.38,34),T=L*1.15;
    c.lineJoin='round';
    c.fillStyle='#07060c';c.beginPath();c.moveTo(L+6,0);c.lineTo(L*0.15,-B-5);c.lineTo(-T-5,0);c.lineTo(L*0.15,B+5);c.closePath();c.fill();
    c.fillStyle=rgba(pal.mid,1);c.beginPath();c.moveTo(L,0);c.lineTo(L*0.15,-B);c.lineTo(-T,0);c.closePath();c.fill();
    c.fillStyle=rgba(pal.edge,1);c.beginPath();c.moveTo(L,0);c.lineTo(-T,0);c.lineTo(L*0.15,B);c.closePath();c.fill();
    c.fillStyle=rgba(pal.core,0.95);c.beginPath();c.moveTo(L,0);c.lineTo(L*0.35,-B*0.55);c.lineTo(L*0.05,0);c.closePath();c.fill();
    c.strokeStyle='rgba(255,255,255,.85)';c.lineWidth=2.5;c.beginPath();c.moveTo(L*0.9,0);c.lineTo(-T*0.9,0);c.stroke();
    for(let j=0;j<5;j++){const a=t*5+j*Math.PI*2/5+id,rr=hw*0.78;const cx=Math.cos(a)*rr,cy=Math.sin(a)*rr*0.9,sz=Math.max(6,hw*0.13);
      c.save();c.translate(cx,cy);c.rotate(a*1.5);c.fillStyle='#07060c';c.beginPath();c.moveTo(sz+3,0);c.lineTo(0,-sz*0.55-3);c.lineTo(-sz-3,0);c.lineTo(0,sz*0.55+3);c.closePath();c.fill();
      c.fillStyle=rgba(pal.core,0.95);c.beginPath();c.moveTo(sz,0);c.lineTo(0,-sz*0.55);c.lineTo(-sz,0);c.lineTo(0,sz*0.55);c.closePath();c.fill();c.restore();}
  }else if(el==='electric'){
    g=c.createRadialGradient(0,0,0,0,0,hw*0.8);g.addColorStop(0,'rgba(255,255,255,1)');g.addColorStop(0.4,rgba(pal.core,0.95));g.addColorStop(0.75,rgba(pal.mid,0.8));g.addColorStop(1,rgba(pal.edge,0));
    c.fillStyle=g;c.beginPath();c.arc(0,0,hw*0.8,0,Math.PI*2);c.fill();
    const q=Math.floor(t*28)+id;
    for(let j=0;j<4;j++){const a=Hh.R(q*1.7+j)*Math.PI*2;Hh.bolt(c,0,0,Math.cos(a)*hw*1.05,Math.sin(a)*hw*1.05,pal.mid,q+j*31,hw*0.2,5,2.6);}
  }else{
    c.strokeStyle='rgba(235,228,214,.35)';c.lineWidth=3;c.lineCap='round';
    for(let j=-1;j<=1;j++){const o=j*hw*0.55,l=hw*(1.6-Math.abs(j)*0.5);c.beginPath();c.moveTo(-hw*0.9,o);c.lineTo(-hw*0.9-l,o);c.stroke();}
    c.globalCompositeOperation='source-over';
    // spinning reaping blade (iron + bone edge), sized to the hitbox
    c.rotate(t*16+id);
    for(let j=0;j<2;j++){c.rotate(Math.PI);
      c.fillStyle='#07060c';c.beginPath();c.moveTo(-hw*0.15,0);c.quadraticCurveTo(hw*0.2,-hw*1.05,hw*1.0,-hw*0.35);c.quadraticCurveTo(hw*0.45,-hw*0.5,hw*0.2,0.1*hw);c.closePath();c.fill();
      c.fillStyle='#5a5866';c.beginPath();c.moveTo(-hw*0.08,0);c.quadraticCurveTo(hw*0.2,-hw*0.92,hw*0.9,-hw*0.38);c.quadraticCurveTo(hw*0.42,-hw*0.42,hw*0.15,0.06*hw);c.closePath();c.fill();
      c.strokeStyle='rgba(240,232,215,.95)';c.lineWidth=3;c.beginPath();c.moveTo(0,-hw*0.1);c.quadraticCurveTo(hw*0.2,-hw*0.9,hw*0.9,-hw*0.38);c.stroke();}
    c.fillStyle='#d9ccb0';c.strokeStyle='#07060c';c.lineWidth=3;c.beginPath();c.arc(0,0,hw*0.22,0,Math.PI*2);c.fill();c.stroke();
  }
  c.restore();
}
// dev-only visual showcase (tests/screenshots) for kinds the current sim.wasm may not support yet
function drawDemo(c,t){
  const d=G.demo,ph=(t%2)/2;
  const el=d.el||'fire';
  // returning missile: one going out, one coming back
  drawReturner(c,1100,420,1,0,100,el,t,1,false,500,420,[1500,420]);drawMissile(c,1100,420,1,0,100,el,t,1,false);
  drawReturner(c,1000,900,-1,0,160,'physical',t,2,true,400,900,null);drawMissile(c,1000,900,-1,0,160,'physical',t,2,false);
  // ring cage: forming and active
  drawRing(c,1800,450,390*0.7,40,'electric',t,false,ph);
  drawRing(c,1800,1000,390*0.7,40,'electric',t,true,ph);
}
function drawParticles(c){
  c.save();
  for(const p of G.parts){const a=1-p.t/p.life;
    if(p.add)c.globalCompositeOperation='lighter';else c.globalCompositeOperation='source-over';
    if(p.star){c.strokeStyle=rgba(p.col,a);c.lineWidth=2;const s=p.r*a;c.beginPath();c.moveTo(p.x-s,p.y);c.lineTo(p.x+s,p.y);c.moveTo(p.x,p.y-s);c.lineTo(p.x,p.y+s);c.stroke();}
    else if(p.spark){Hp().bolt(c,p.x-p.r,p.y,p.x+p.r,p.y+(Math.random()-0.5)*p.r,p.col,Math.random()*99,p.r*0.3,4,2);}
    else{c.fillStyle=rgba(p.col,p.dust?a*0.25:a*0.9);c.beginPath();c.arc(p.x,p.y,p.r*(p.dust?1+p.t*3:a*0.8+0.2),0,Math.PI*2);c.fill();}
  }
  c.restore();
}
function drawFx(c,t){
  for(const f of G.fx){const k=f.t/f.life;c.save();
    if(f.k==='smoke'){c.fillStyle=`rgba(40,30,60,${0.5*(1-k)})`;for(let j=0;j<6;j++){const a=j/6*Math.PI*2;c.beginPath();c.arc(f.x+Math.cos(a)*50*k,f.y+Math.sin(a)*30*k,30*(1-k*0.5),0,Math.PI*2);c.fill();}}
    else if(f.k==='flash'){c.globalCompositeOperation='lighter';const col=Hp().hx(SliverCreatures.color(G.creature));
      for(const [x,y] of [[f.x,f.y],[f.x2,f.y2]]){const g=c.createRadialGradient(x,y,0,x,y,120*(0.5+k));g.addColorStop(0,rgba(col,0.8*(1-k)));g.addColorStop(1,rgba(col,0));c.fillStyle=g;c.beginPath();c.arc(x,y,120*(0.5+k),0,Math.PI*2);c.fill();}
      c.strokeStyle=rgba([255,250,220],0.7*(1-k));c.lineWidth=10*(1-k);c.beginPath();c.moveTo(f.x,f.y);c.lineTo(f.x2,f.y2);c.stroke();
      c.strokeStyle=rgba(col,1-k);c.lineWidth=5;c.beginPath();c.arc(f.x,f.y,70+90*k,0,Math.PI*2);c.stroke();}
    else if(f.k==='beam'){const m=f.m,pal=PAL[m.el];c.globalCompositeOperation='lighter';
      // need start point: recompute from origin + stored dir
      const w=m.hw*(1-k*0.6);rect(c,m.ox,m.oy,m.dx,m.dy,m.len,w);c.fillStyle=rgba(pal.mid,0.8*(1-k));c.fill();
      rect(c,m.ox,m.oy,m.dx,m.dy,m.len,w*0.45);c.fillStyle=rgba(pal.core,1-k);c.fill();}
    else if(f.k==='blast'){const pal=PAL[f.el];c.globalCompositeOperation='lighter';
      const g=c.createRadialGradient(f.x,f.y,0,f.x,f.y,f.r*(1+k*0.3));g.addColorStop(0,rgba(pal.core,0.9*(1-k)));g.addColorStop(0.6,rgba(pal.mid,0.6*(1-k)));g.addColorStop(1,rgba(pal.edge,0));
      c.fillStyle=g;c.beginPath();c.arc(f.x,f.y,f.r*(1+k*0.3),0,Math.PI*2);c.fill();
      c.strokeStyle=rgba(pal.core,1-k);c.lineWidth=8*(1-k);c.beginPath();c.arc(f.x,f.y,f.r*(1+k*0.5),0,Math.PI*2);c.stroke();
      if(f.el==='electric')for(let j=0;j<5;j++){const a=Math.random()*Math.PI*2;Hp().bolt(c,f.x,f.y,f.x+Math.cos(a)*f.r,f.y+Math.sin(a)*f.r,pal.mid,Math.random()*99,30,7,4);}}
    else if(f.k==='impact'||f.k==='fizz'){const pal=PAL[f.el];c.globalCompositeOperation='lighter';const R_=f.r*(f.k==='impact'?2.2:1.2)*(0.5+k);
      c.strokeStyle=rgba(pal.core,1-k);c.lineWidth=6*(1-k);c.beginPath();c.arc(f.x,f.y,R_,0,Math.PI*2);c.stroke();
      if(f.k==='impact'){for(let j=0;j<8;j++){const a=j/8*Math.PI*2;c.beginPath();c.moveTo(f.x+Math.cos(a)*R_*0.5,f.y+Math.sin(a)*R_*0.5);c.lineTo(f.x+Math.cos(a)*R_*1.2,f.y+Math.sin(a)*R_*1.2);c.stroke();}}}
    else if(f.k==='ringEnd'){const m=f.m,pal=PAL[m.el];c.globalCompositeOperation='lighter';
      c.lineWidth=m.band*(1-k);c.strokeStyle=rgba(pal.core,0.8*(1-k));c.beginPath();c.arc(m.cx,m.cy,Math.max(0,m.r-m.band/2)*(1+0.15*k),0,Math.PI*2);c.stroke();}
    else if(f.k==='burst'){c.globalCompositeOperation='lighter';const g=c.createRadialGradient(V.pl[0],V.pl[1],0,V.pl[0],V.pl[1],220*k+40);g.addColorStop(0,`rgba(255,240,200,${1-k})`);g.addColorStop(1,'rgba(255,60,70,0)');c.fillStyle=g;c.beginPath();c.arc(V.pl[0],V.pl[1],220*k+40,0,Math.PI*2);c.fill();}
    c.restore();}
}
function drawPops(c){
  setWorld(c);
  for(const p of G.pops){const k=p.t/p.life,a=k<0.7?1:1-(k-0.7)/0.3,y=p.y-80*Math.sqrt(k),sc=1+0.35*Math.max(0,1-k*6);
    c.save();c.translate(p.x,y);c.scale(sc,sc);c.globalAlpha=a;
    c.font=`900 ${p.sz}px "Trebuchet MS",system-ui,sans-serif`;c.textAlign='center';c.textBaseline='middle';
    c.lineJoin='round';c.lineWidth=9;c.strokeStyle='#07060c';c.strokeText(p.txt,p.coin?14:0,0);c.fillStyle=p.col;c.fillText(p.txt,p.coin?14:0,0);
    if(p.coin){c.translate(-c.measureText(p.txt).width/2-12,0);Hp().coin(c,0,0,14,p.t*8,true);Hp().flushGlows(c,a);}
    c.restore();}
}

/* ---------------- public API ---------------- */
async function init(cv){
  canvas=cv;ctx=cv.getContext('2d');
  if(!inited){
    if(typeof WebAssembly!=='object'||!WebAssembly||typeof WebAssembly.instantiate!=='function')
      throw new Error('Skillshot needs WebAssembly, which this browser does not provide.');
    const [sb,ab]=await Promise.all([wasmBytes('sim'),wasmBytes('ai')]);
    E=(await WebAssembly.instantiate(sb,{})).instance.exports;
    AI=(await WebAssembly.instantiate(ab,{})).instance.exports;
    E.sim_init(1);AI.ai_seed(1);makeViews();probeKinds();
    bindInput();inited=true;
    lastNow=performance.now();raf=requestAnimationFrame(frame);
  }
  resize();
}
window.SliverGame={init,start,pause,resume,stop,on,setSettings,supports,
  get running(){return !!(G&&G.running);},
  get supportedKinds(){return [...simKinds];},
  // test hooks (dev only): advance(sec) steps the game synchronously with fixed 1/60 frames
  _debug:{get G(){return G;},advance(sec,draw){const n=Math.round(sec*60);for(let i=0;i<n;i++)tick(1/60,!draw&&i<n-1);},
    move(x,y){if(active())moveTo(x,y,true);},flash(x,y){if(!active())return 0;G.cur.x=x;G.cur.y=y;window.dispatchEvent(new KeyboardEvent('keydown',{code:G.settings.flashKey[0]}));return 1;},
    demo(on,el){if(G)G.demo=on?{el:el||'fire'}:null;},
    // average ms per rendered frame over `frames` (tick + render), for the 60 fps budget check
    bench(frames){const n=frames||120,t0=performance.now();for(let i=0;i<n;i++)tick(1/60,false);return (performance.now()-t0)/n;},
    difficulty(){return G?difficulty():null;},
    aims(){return G?G.aimLog.slice():[];},
    // per-mode unlock order with each shot's real dodge window and caster distance band
    unlocks(mode){const m=SURV[mode]?mode:(G&&G.smode)||'normal',pool=allShots().filter(s=>simKinds.has(s.sk)),u=unlockSchedule(pool,m);
      return pool.map(s=>({id:s.id,at:u.get(s.id),win:+realWindow(s,m).toFixed(3),band:spawnBand(s,m).map(Math.round)})).sort((a,b)=>a.at-b.at||b.win-a.win);},
    surv(){return G?{mode:G.smode,casters:casterCount(),interval:castInterval(),d:difficulty()}:null;},
    quality(ms){if(ms!=null)for(let i=0;i<200;i++)trackFrameTime(ms);return {level:Q.level,dprCap:DPR_CAPS[Q.level],dpr:view.dpr};},
    lastAim(){return V?{mode:V.resU[8],tx:V.resF[2],ty:V.resF[3],lx:V.resF[4],ly:V.resF[5],evx:V.resF[9],evy:V.resF[10]}:null;},
    player(){return V?{x:V.pl[0],y:V.pl[1],flashCd:V.pl[6],inv:V.pl[7]}:null;},
    projectiles(){const out=[];const n=E.sim_proj_count();for(let i=0;i<n;i++){const r=i*V.S,P=V.proj;out.push({x:P[r],y:P[r+1],dx:P[r+2],dy:P[r+3],speed:P[r+4],hw:P[r+5],range:P[r+6],kind:Math.round(P[r+7]),timer:P[r+8],id:Math.round(P[r+11])});}return out;}},
};
})();

