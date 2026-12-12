/* Overtake agent field, built from extension/src/content/agent-field.ts by scripts/build-site.mjs. MIT. */
(()=>{var j="attribute vec2 a; void main() { gl_Position = vec4(a, 0.0, 1.0); }",J=`
precision highp float;
uniform vec2 uRes;      // CSS px
uniform float uDpr, uTime, uGap, uRadius, uAmbient, uPresence, uLight;
uniform vec3 uTone, uGlowTone, uHalo;
uniform vec2 uCursor;
uniform vec3 uTrail[15];
uniform vec3 uRipple[3];

float hash(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
// Smooth value noise and a two-octave sum: the slow light field the halo and dots share.
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) { return 0.65 * vnoise(p) + 0.35 * vnoise(p * 2.03 + 17.0); }

void main() {
  vec2 p = vec2(gl_FragCoord.x, uRes.y * uDpr - gl_FragCoord.y) / uDpr;
  vec2 cell = floor(p / uGap);
  vec2 c = (cell + 0.5) * uGap;
  float h = hash(cell);

  // Ripples: a ring travelling outward lights the dots and pushes them out.
  float ring = 0.0;
  for (int i = 0; i < 3; i++) {
    vec3 r = uRipple[i];
    if (r.z < 0.0) continue;
    vec2 dv = c - r.xy;
    float d = length(dv);
    float front = 8.0 + r.z * 200.0;
    float band = exp(-pow((d - front) / 13.0, 2.0)) * exp(-r.z * 2.4) * max(0.0, 1.0 - d / 210.0);
    if (d > 0.0) c += dv / d * band * 3.2 * sin(r.z * 18.0);
    ring = max(ring, band);
  }

  // Trail reveal: strongest sample wins, (1 - d^2)^2 falloff.
  float m = 0.0;
  for (int i = 0; i < 15; i++) {
    vec3 t = uTrail[i];
    if (t.z <= 0.0) continue;
    vec2 dv = (cell + 0.5) * uGap - t.xy;
    float d2 = dot(dv, dv) / (uRadius * uRadius);
    if (d2 < 1.0) m = max(m, t.z * (1.0 - d2) * (1.0 - d2));
  }

  // Drifting light: broad soft blobs that wander slowly (a few seconds to cross a blob).
  // Keep this field in sync with the Canvas fallback in agent-field.ts.
  vec2 drift = vec2(uTime * 0.21, -uTime * 0.15);
  float blob = smoothstep(0.4, 0.8, fbm(c * 0.0032 + drift + 0.45 * vec2(sin(uTime * 0.5), cos(uTime * 0.41))));
  // A faint travelling crest on top, so the grid always reads as moving.
  float crest = pow(0.5 + 0.5 * sin((c.x * 0.82 + c.y * 0.57) * 0.014 - uTime * 1.9), 3.0);

  // Edge halo: light hugging the viewport edges, concentrated in a few glows that wander along
  // them, with a slow overall breath.
  float edge = min(min(p.x, p.y), min(uRes.x - p.x, uRes.y - p.y));
  float roam = smoothstep(0.38, 0.78, fbm(p * 0.0026 + vec2(-uTime * 0.16, uTime * 0.12)));
  float pulse = 0.82 + 0.18 * sin(uTime * 0.9);
  float halo = exp(-edge / (20.0 + 58.0 * roam)) * (0.07 + 0.93 * roam) * pulse * uAmbient;

  float amb = (0.06 + 0.5 * blob + 0.16 * crest + 0.7 * halo) * (0.72 + 0.28 * h) * uAmbient;

  float lit = max(amb, max(m * (0.7 + 0.9 * h), ring * (0.75 + 0.7 * h)) * uPresence);

  // Small round dots; pointer actions light them a little more prominently.
  float radius = 0.9 + 0.3 * max(m, ring);
  float aa = 0.6 / uDpr;
  float dotMask = 1.0 - smoothstep(radius - aa, radius + aa, length(p - c));
  float a = clamp(lit, 0.0, 1.0) * dotMask * (uLight > 0.5 ? 1.0 : 0.95);

  // Soft glow around the cursor.
  float gd = length(p - uCursor);
  float g = exp(-gd * gd / (2.0 * 58.0 * 58.0)) * 0.17 * uPresence;

  float ha = halo * (uLight > 0.5 ? 0.4 : 0.66);
  vec3 col = uTone * a + uGlowTone * g + uHalo * ha;
  gl_FragColor = vec4(col, clamp(a + g + ha, 0.0, 1.0)); // premultiplied
}`,F=class h{#b;#h={};static create(t){let e=t.getContext("webgl",{premultipliedAlpha:!0,alpha:!0,antialias:!1,depth:!1,stencil:!1,powerPreference:"low-power"});if(!e)return null;try{return new h(e)}catch{return null}}constructor(t){this.#b=t;let e=(a,n)=>{let u=t.createShader(a);if(t.shaderSource(u,n),t.compileShader(u),!t.getShaderParameter(u,t.COMPILE_STATUS))throw new Error(t.getShaderInfoLog(u)||"shader");return u},i=t.createProgram();if(t.attachShader(i,e(t.VERTEX_SHADER,j)),t.attachShader(i,e(t.FRAGMENT_SHADER,J)),t.linkProgram(i),!t.getProgramParameter(i,t.LINK_STATUS))throw new Error(t.getProgramInfoLog(i)||"link");t.useProgram(i);let r=t.createBuffer();t.bindBuffer(t.ARRAY_BUFFER,r),t.bufferData(t.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),t.STATIC_DRAW);let o=t.getAttribLocation(i,"a");t.enableVertexAttribArray(o),t.vertexAttribPointer(o,2,t.FLOAT,!1,0,0);for(let a of["uRes","uDpr","uTime","uGap","uRadius","uAmbient","uPresence","uLight","uTone","uGlowTone","uHalo","uCursor","uTrail","uRipple"])this.#h[a]=t.getUniformLocation(i,a);t.disable(t.BLEND),t.clearColor(0,0,0,0)}render(t){let e=this.#b;if(e.viewport(0,0,e.drawingBufferWidth,e.drawingBufferHeight),e.clear(e.COLOR_BUFFER_BIT),t.ambient<=.001&&t.presence<=.001)return;let i=this.#h;e.uniform2f(i.uRes,t.width,t.height),e.uniform1f(i.uDpr,t.dpr),e.uniform1f(i.uTime,t.time),e.uniform1f(i.uGap,t.gap),e.uniform1f(i.uRadius,t.radius),e.uniform1f(i.uAmbient,t.ambient),e.uniform1f(i.uPresence,t.presence),e.uniform1f(i.uLight,t.lightSurface?1:0),e.uniform3fv(i.uTone,t.tone),e.uniform3fv(i.uGlowTone,t.glowTone),e.uniform3fv(i.uHalo,t.haloTone),e.uniform2f(i.uCursor,t.cursor[0],t.cursor[1]);let r=new Float32Array(45);t.trail.slice(-15).forEach((a,n)=>r.set(a,n*3)),e.uniform3fv(i.uTrail,r);let o=new Float32Array(9).fill(-1);t.ripples.slice(-3).forEach((a,n)=>o.set(a,n*3)),e.uniform3fv(i.uRipple,o),e.drawArrays(e.TRIANGLES,0,3)}};function L(h,t){let e=h*374761393+t*668265263|0;return e=Math.imul(e^e>>>13,1274126177),((e^e>>>16)>>>0)/4294967296}function Q(h,t){return .6*L(h>>2,t>>2)+.4*L(h,t)}function z(h,t){let e=Math.floor(h),i=Math.floor(t),r=h-e,o=t-i,a=r*r*(3-2*r),n=o*o*(3-2*o),u=L(e,i),y=L(e+1,i),d=L(e,i+1),m=L(e+1,i+1);return u+(y-u)*a+(d-u)*n+(u-y-d+m)*a*n}var Z=(h,t)=>.65*z(h,t)+.35*z(h*2.03+17,t*2.03+17),tt=(h,t,e)=>{let i=Math.min(1,Math.max(0,(e-h)/(t-h)));return i*i*(3-2*i)},G=class{canvas;#b=null;#h=null;#i=0;#M=0;#u=!1;#L=0;#R=null;onArrive=null;#T=null;#A;#w;#S;#x=1;#c=0;#m=0;#t={x:-200,y:-200};#e={x:0,y:0};#o={x:-200,y:-200};#g=!1;#n=[];#E=0;#a=[];#f=new Map;#y=0;#v=0;#l=!1;#p="agent";#r=!1;#s=0;constructor(t,e={}){this.#A=e.gap??8,this.#w=e.radius??44,this.#S=e.samples??15;let i=document.createElement("canvas");this.#h=F.create(i),this.#h||(i=document.createElement("canvas"),this.#b=i.getContext("2d")),this.canvas=i,this.canvas.className="field",this.canvas.setAttribute("aria-hidden","true"),t.appendChild(this.canvas);let r=matchMedia("(prefers-reduced-motion: reduce)");this.#r=r.matches,r.addEventListener?.("change",o=>{this.#r=o.matches,this.#r&&(this.#n=[],this.#a=[],this.#f.clear(),this.#t={...this.#o},this.#e={x:0,y:0}),this.#d()}),addEventListener("resize",()=>this.#P(),{passive:!0}),this.#P()}bindCursor(t){this.#T=t}get position(){return{...this.#t}}setVisible(t){this.#l!==t&&(this.#l=t,t||(this.#n=[],this.#a=[]),this.#d())}setSurface(t){this.#u!==t&&(this.#u=t,this.#d())}get usesWebGL(){return this.#h!==null}setTone(t){this.#p!==t&&(this.#p=t,this.#d())}pointer(t,e,i){this.#o={x:t,y:e},(!this.#g||this.#r)&&(this.#t={x:t,y:e},this.#e={x:0,y:0},this.#g=!0),i==="mousePressed"&&!this.#r&&(Math.hypot(t-this.#t.x,e-this.#t.y)>14?this.#R={x:t,y:e,since:performance.now()}:this.#a.push({x:t,y:e,t:performance.now()})),this.#d()}get gliding(){return Math.hypot(this.#o.x-this.#t.x,this.#o.y-this.#t.y)>14}#P(){this.#x=Math.min(window.devicePixelRatio||1,2),this.#c=innerWidth,this.#m=innerHeight,this.canvas.width=Math.round(this.#c*this.#x),this.canvas.height=Math.round(this.#m*this.#x),this.#d()}#d(){this.#y||(this.#v=0,this.#y=requestAnimationFrame(t=>this.#C(t)))}#C(t){this.#y=0;let e=this.#v?(t-this.#v)/1e3:1/60;this.#v=t;let i=this.#G(t,e),r=!this.#n.length&&!this.#a.length&&this.#e.x===0&&this.#e.y===0,o=this.#s!==(this.#l?1:0);(!i||o||!r||t-this.#L>=32)&&(this.#L=t,this.#I(t)),i&&(this.#y=requestAnimationFrame(a=>this.#C(a)))}#G(t,e){let i=Math.min(.05,e),r=this.#l?1:0;this.#s+=(r-this.#s)*(1-Math.exp(-e*(r?6:9))),Math.abs(r-this.#s)<.004&&(this.#s=r);let o=this.#l&&this.#p==="agent"&&!this.#r,a=this.#l?this.#p==="paused"?.6:1:0;this.#i+=(a-this.#i)*(1-Math.exp(-e*(a>this.#i?3:10))),Math.abs(a-this.#i)<.003&&(this.#i=a),o&&(this.#M+=i);let n=16,u=n*n*(this.#o.x-this.#t.x)-2*n*this.#e.x,y=n*n*(this.#o.y-this.#t.y)-2*n*this.#e.y;this.#e.x+=u*i,this.#e.y+=y*i,this.#t.x+=this.#e.x*i,this.#t.y+=this.#e.y*i;let d=Math.hypot(this.#e.x,this.#e.y),m=this.#R;m&&(Math.hypot(m.x-this.#t.x,m.y-this.#t.y)<=14||t-m.since>600)&&(this.#a.push({x:m.x,y:m.y,t}),this.#R=null,this.onArrive?.()),d<2&&Math.hypot(this.#o.x-this.#t.x,this.#o.y-this.#t.y)<.3&&(this.#t={...this.#o},this.#e={x:0,y:0}),!this.#r&&this.#l&&d>25&&t-this.#E>18&&(this.#n.push({x:this.#t.x,y:this.#t.y,t,s:Math.min(1,.6+d/1100)}),this.#n.length>this.#S&&this.#n.shift(),this.#E=t),this.#n=this.#n.filter(A=>t-A.t<700),this.#a=this.#a.filter(A=>t-A.t<1150),this.#T&&(this.#T.style.transform=`translate(${this.#t.x.toFixed(2)}px, ${this.#t.y.toFixed(2)}px)`);let T=!1,v=220,S=2*Math.sqrt(v)*.55;for(let[A,l]of this.#f)l.vx+=(-v*l.ox-S*l.vx)*i,l.vy+=(-v*l.oy-S*l.vy)*i,l.ox+=l.vx*i,l.oy+=l.vy*i,Math.abs(l.ox)+Math.abs(l.oy)+Math.abs(l.vx)*.02+Math.abs(l.vy)*.02<.02?this.#f.delete(A):T=!0;return o||this.#i!==0&&this.#i!==.6&&this.#i!==1||d>0||this.#n.length>0||this.#a.length>0||T||this.#s!==0&&this.#s!==1}#F(t,e){let i=e-t.t,r=Math.min(1,i/55);return t.s*r*Math.exp(-i/260)}#I(t){if(this.#h){let s=this.#p==="paused",b=s?this.#u?[.72,.45,.05]:[1,.84,.55]:this.#u?[.56,.57,.59]:[.98,.98,.98],f=s?[.96,.7,.26]:[.76,.77,.79];this.#h.render({time:this.#M,width:this.#c,height:this.#m,dpr:this.#x,gap:this.#A,radius:this.#w,ambient:this.#r?this.#i*.6:this.#i,presence:this.#g?this.#s:0,tone:b,glowTone:f,haloTone:s?[.96,.66,.2]:[1,.22,.29],lightSurface:this.#u,cursor:[this.#t.x,this.#t.y],trail:this.#r?[]:this.#n.map(c=>[c.x,c.y,this.#F(c,t)]),ripples:this.#r?[]:this.#a.map(c=>[c.x,c.y,(t-c.t)/1e3])});return}let e=this.#b;if(!e)return;let i=this.#x;if(e.setTransform(i,0,0,i,0,0),e.clearRect(0,0,this.#c,this.#m),this.#s<=.001&&this.#i<=.001)return;let r=this.#p==="paused",o=r?"245,179,66":"194,196,201";if(this.#g){let s=e.createRadialGradient(this.#t.x,this.#t.y,0,this.#t.x,this.#t.y,120);s.addColorStop(0,`rgba(${o},${.2*this.#s})`),s.addColorStop(.45,`rgba(${o},${.07*this.#s})`),s.addColorStop(1,`rgba(${o},0)`),e.fillStyle=s,e.fillRect(this.#t.x-120,this.#t.y-120,240,240)}let a=this.#w,n=this.#A,u=this.#n.map(s=>({p:s,w:this.#F(s,t)})).filter(s=>s.w>.02),y=this.#a.map(s=>({r:s,age:(t-s.t)/1e3}));if(!this.#i&&!u.length&&!y.length&&!this.#f.size)return;let d=1/0,m=1/0,T=-1/0,v=-1/0,S=(s,b,f)=>{d=Math.min(d,s-f),m=Math.min(m,b-f),T=Math.max(T,s+f),v=Math.max(v,b+f)};for(let s of u)S(s.p.x,s.p.y,a+6);for(let s of y)S(s.r.x,s.r.y,40+s.age*200);this.#i>0&&(d=0,m=0,T=this.#c,v=this.#m);let A=Math.max(0,Math.floor(d/n)),l=Math.min(Math.ceil(this.#c/n),Math.ceil(T/n)),B=Math.max(0,Math.floor(m/n)),O=Math.min(Math.ceil(this.#m/n),Math.ceil(v/n)),I=Math.hypot(this.#e.x,this.#e.y),U=this.#i*(this.#r?.6:1);e.fillStyle=r?this.#u?"rgb(184,115,13)":"rgb(255,214,140)":this.#u?"rgb(143,145,150)":"rgb(250,250,250)";for(let s=B;s<=O;s++)for(let b=A;b<=l;b++){let f=b*n+n/2,c=s*n+n/2,w=0;for(let g of u){let M=f-g.p.x,R=c-g.p.y,p=(M*M+R*R)/(a*a);p<1&&(w=Math.max(w,g.w*(1-p)*(1-p)))}let C=0,E=0,D=0,H=0;for(let g of y){let M=f-g.r.x,R=c-g.r.y,p=Math.hypot(M,R),Y=8+g.age*200,_=Math.exp(-(((p-Y)/13)**2))*Math.exp(-g.age*2.4)*Math.max(0,1-p/210);_>C&&(C=_,E=_,D=p?M/p:0,H=p?R/p:0)}let k=Q(b,s),P=this.#M,W=tt(.4,.8,Z(f*.0032+P*.21+.45*Math.sin(P*.5),c*.0032-P*.15+.45*Math.cos(P*.41))),N=(.5+.5*Math.sin((f*.82+c*.57)*.014-P*1.9))**3,q=(.06+.5*W+.16*N)*(.72+.28*L(b,s))*U,X=Math.max(q,Math.max(w*(.7+.9*k),C*(.75+.7*k))*this.#s),$=s*100003+b,x=this.#f.get($);if((E>.05||w>.15&&I>120)&&(x||(x={ox:0,oy:0,vx:0,vy:0},this.#f.set($,x)),E>.05&&(x.vx+=D*E*170*(1/60),x.vy+=H*E*170*(1/60)),w>.15&&I>120)){let g=f-this.#t.x,M=c-this.#t.y,R=Math.hypot(g,M)||1,p=Math.min(1,I/1400)*w*40*(1/60);x.vx+=g/R*p,x.vy+=M/R*p}if(X<.02)continue;let V=x?x.ox:0,K=x?x.oy:0;e.globalAlpha=Math.min(1,X),e.beginPath(),e.arc(f+V,c+K,.9+.3*Math.max(w,C),0,Math.PI*2),e.fill()}e.globalAlpha=1}};window.OvertakeField=G;})();
