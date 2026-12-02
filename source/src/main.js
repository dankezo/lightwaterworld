// ============================================================================
// renderer, camera and input
// ============================================================================
const $ = (id) => document.getElementById(id);
const canvas = $('c'), info = $('i'), body = document.body;
// a phone held upright gets the page turned on its side (see template.html)
const rot = matchMedia('(orientation:portrait) and (pointer:coarse)');
// loading bar: each stage glides it to `to` (the share done) over ~`ms` on the compositor, so it moves while this
// thread is busy
let loaded = 0, dead; // dead: the graphics device was lost
const say = (m, to, ms) => {
  if (!dead) $('s').textContent = m;
  // the % number is set here, from the same `to` as the bar, so the two can never disagree
  const pct = $('pct'); if (pct) pct.textContent = Math.round(to * 100) + '%';
  const a = $('b').animate({ transform: [`scaleX(${loaded})`, `scaleX(${to})`] }, { duration: ms, fill: 'forwards', easing: 'cubic-bezier(.3,.5,.5,1)' });
  loaded = to;
  // go on once the animation runs: one not started before the thread gets busy stays stuck (timer: hidden tabs)
  return new Promise((r) => { a.ready.then(() => setTimeout(r)); setTimeout(r, document.hidden ? 0 : 1e3); });
};
// loading screen: show the detected tier once, and if still loading after 8 s say so in that tier's words
const tierEl = $('tier'); if (tierEl) tierEl.textContent = 'Device: ' + DEVKIND + ' - ' + TIERNAME;
let revealed = false;
setTimeout(() => {
  if (revealed || !body.classList.contains('l')) return;
  const slow = $('slow');
  if (slow) { slow.hidden = false; slow.textContent = TIERNAME === 'Low' ? 'Still loading in Low power-saving mode for this ' + DEVKIND.toLowerCase() + ' - please wait' : 'Still loading - please wait'; }
}, 8000);
const fail = (m) => { throw new Error(m, { cause: 1 }); }; // cause marks a message that is shown as it is
// no WebGPU: show the fallback screen and stop here (a plain return leaves the wrapper catch quiet)
// the reason is written into #fr so the user can report exactly why it failed
const fbReason = (m) => { const f = $('fr'); if (f) f.textContent = m; };
$('t').onclick = () => location.reload();
if (!navigator.gpu) { fbReason('Reason: this browser does not expose WebGPU (navigator.gpu is missing).'); body.className = 'f'; return; }
let adapter;
try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch (e) { fbReason('Reason: requestAdapter threw: ' + (e && e.message ? e.message : e)); adapter = null; }
if (!adapter) { // the GPU may still be recovering from a lost device: one retry before giving up
  await new Promise((r) => setTimeout(r, 1500));
  try { adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }); } catch (e) { fbReason('Reason: requestAdapter threw on retry: ' + (e && e.message ? e.message : e)); adapter = null; }
}
if (!adapter) { fbReason('Reason: no GPU adapter found. Hardware acceleration may be off, or the GPU is busy.'); body.className = 'f'; return; }
// adapter info/limits, only if the browser exposes them: never let a missing field break startup
try {
  const ai = adapter.info;
  if (ai) console.log('GPU adapter: ' + [ai.vendor, ai.architecture, ai.device, ai.description].filter(Boolean).join(' '));
  if (adapter.limits) console.log('GPU limits: maxTextureDimension2D ' + adapter.limits.maxTextureDimension2D);
} catch {}
$('w').hidden = !!navigator.userAgentData; // only Chromium-based browsers have it
const hasTS = adapter.features.has('timestamp-query');
const device = await adapter.requestDevice({ requiredFeatures: hasTS ? ['timestamp-query'] : [] });
device.addEventListener('uncapturederror', (e) => console.error('GPU: ' + e.error.message));
// out of memory or a GPU timeout: reload a level lower, or on Low say what happened
device.lost.then((l) => {
  if (l.reason === 'destroyed') return; // the page is closing
  if (LV < 2) { keep('abyssal', LV + 1); location.reload(); }
  dead = body.className = 'l e'; $('s').textContent = 'The graphics device was lost. Reload the page to try again.';
});
const ctx = canvas.getContext('webgpu'), FMT = navigator.gpu.getPreferredCanvasFormat();
const Q = device.queue, HDR = 'rgba16float', DEPTH = 'depth32float';
const TU = GPUTextureUsage, BU = GPUBufferUsage, SS = GPUShaderStage;

const mod = (code) => device.createShaderModule({ code });
const buf = (data, usage) => { const b = device.createBuffer({ size: (data.byteLength + 3) & ~3, usage: usage | BU.COPY_DST }); Q.writeBuffer(b, 0, data.buffer || data, data.byteOffset || 0, data.byteLength); return b; };
const tex = (w, h, format, usage, o = {}) => device.createTexture({ size: [w, h, o.d || 1], format, usage, mipLevelCount: o.mips || 1, sampleCount: o.samples || 1, dimension: o.d ? '3d' : '2d' });

// ---------------------------------------------------------------- static resources
const sRep = device.createSampler({ addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: LV > 1 ? 1 : 8 });
const sClamp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
const sCmp = device.createSampler({ compare: 'less-equal', magFilter: 'linear', minFilter: 'linear' });
const tShadow = tex(SHADOW, SHADOW, DEPTH, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING);
const tDummy = tex(1, 1, DEPTH, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING);
const tWater = tex(WATER, WATER, HDR, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING, { mips: 5 });
const tDetail = tex(1024, 1024, 'rgba8unorm', TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING, { mips: 11 });
const tVol = tex(NX / 2, NY / 2, 'rg8unorm', TU.TEXTURE_BINDING | TU.COPY_DST, { d: NZ / 2 });
const tMap = tex(512, 512, 'rgba8unorm', TU.TEXTURE_BINDING | TU.COPY_DST);

const UB = new Float32Array(60), UBS = new Float32Array(60);
const ubo = device.createBuffer({ size: 240, usage: BU.UNIFORM | BU.COPY_DST }), uboS = device.createBuffer({ size: 240, usage: BU.UNIFORM | BU.COPY_DST });
// player fish uniform, updated in place every frame in third-person mode:
// pos.xyz, size, yaw, pitch, roll, -, wag phase, wag amplitude, then padding
const PL = new Float32Array(16);
const uboPlayer = device.createBuffer({ size: 64, usage: BU.UNIFORM | BU.COPY_DST });
const WT = new Float32Array(4), uboW = device.createBuffer({ size: 16, usage: BU.UNIFORM | BU.COPY_DST });

const VF = SS.VERTEX | SS.FRAGMENT;
const bgl0 = device.createBindGroupLayout({ entries: [
  { binding: 0, visibility: VF, buffer: {} },
  { binding: 1, visibility: VF, sampler: {} }, { binding: 2, visibility: VF, sampler: {} }, { binding: 3, visibility: VF, sampler: { type: 'comparison' } },
  { binding: 4, visibility: VF, texture: { sampleType: 'depth' } },
  { binding: 5, visibility: VF, texture: {} }, { binding: 6, visibility: VF, texture: {} },
  { binding: 7, visibility: VF, texture: { viewDimension: '3d' } }, { binding: 8, visibility: VF, texture: {} }] });
const mkBG0 = (u, sh) => device.createBindGroup({ layout: bgl0, entries: [
  { binding: 0, resource: { buffer: u } }, { binding: 1, resource: sRep }, { binding: 2, resource: sClamp }, { binding: 3, resource: sCmp },
  { binding: 4, resource: sh.createView() }, { binding: 5, resource: tWater.createView() }, { binding: 6, resource: tDetail.createView() },
  { binding: 7, resource: tVol.createView() }, { binding: 8, resource: tMap.createView() }] });
const bg0 = mkBG0(ubo, tShadow), bg0s = mkBG0(uboS, tDummy);
const pl0 = device.createPipelineLayout({ bindGroupLayouts: [bgl0] });

const bglBlit = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: SS.FRAGMENT, texture: {} }, { binding: 1, visibility: SS.FRAGMENT, sampler: {} }] });
const plBlit = device.createPipelineLayout({ bindGroupLayouts: [bglBlit] });
const mBlit = mod(W_BLIT);
const blitPipe = (entry, format, add) => device.createRenderPipeline({ layout: plBlit, vertex: { module: mBlit, entryPoint: 'vs' },
  fragment: { module: mBlit, entryPoint: entry, targets: [{ format, blend: add ? { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } } : undefined }] } });
const pMip8 = blitPipe('fsMip', 'rgba8unorm'), pMip16 = blitPipe('fsMip', HDR), pDown0 = blitPipe('fsDown0', HDR), pDown = blitPipe('fsDown', HDR), pUp = blitPipe('fsUp', HDR, true);
const blitBG = (view) => device.createBindGroup({ layout: bglBlit, entries: [{ binding: 0, resource: view }, { binding: 1, resource: sClamp }] });
const colorAtt = (view, clear) => ({ view, loadOp: clear ? 'clear' : 'load', storeOp: 'store', clearValue: [0, 0, 0, 0] });

// vertex layouts
const A = (shaderLocation, offset, format) => ({ shaderLocation, offset, format });
const vbSolid = { arrayStride: 16, attributes: [A(0, 0, 'float32x3'), A(1, 12, 'snorm8x4')] };
const ibSolid = { arrayStride: 48, stepMode: 'instance', attributes: [A(2, 0, 'float32x4'), A(3, 16, 'float32x4'), A(4, 32, 'float32x4')] };
const ibLeaf = { arrayStride: 36, stepMode: 'instance', attributes: [A(0, 0, 'float32x4'), A(1, 16, 'float32x4'), A(2, 32, 'unorm8x4')] };
const ibAnim = { arrayStride: 32, stepMode: 'instance', attributes: [A(2, 0, 'float32x4'), A(3, 16, 'float32x4')] };
const ibBub = { arrayStride: 32, stepMode: 'instance', attributes: [A(0, 0, 'float32x4'), A(1, 16, 'float32x4')] };
const ibSnow = { arrayStride: 16, stepMode: 'instance', attributes: [A(0, 0, 'float32x4')] };

const scenePipe = (m, vsE, fsE, buffers, o = {}) => device.createRenderPipeline({ layout: pl0,
  vertex: { module: m, entryPoint: vsE, buffers, constants: o.constants },
  fragment: { module: m, entryPoint: fsE, targets: [{ format: HDR, blend: o.blend }] },
  primitive: { topology: o.strip ? 'triangle-strip' : 'triangle-list', cullMode: o.cull || 'none' },
  depthStencil: { format: DEPTH, depthWriteEnabled: !o.blend, depthCompare: 'greater' }, multisample: { count: AA } });
const shadowPipe = (m, vsE, buffers, o = {}) => device.createRenderPipeline({ layout: pl0,
  vertex: { module: m, entryPoint: vsE, buffers, constants: o.constants },
  primitive: { topology: o.strip ? 'triangle-strip' : 'triangle-list', cullMode: o.cull || 'none' },
  depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 } });

await say('Compiling shaders…', 0.05, 300);
const mSolid = mod(W_SOLID), mLeaf = mod(W_LEAF), mAnim = mod(W_ANIM), mSurf = mod(W_SURF), mSpr = mod(W_SPR);
const pTerrain = scenePipe(mSolid, 'vs', 'fs', [vbSolid, ibSolid], { cull: 'back' });
const pSolid = scenePipe(mSolid, 'vs', 'fs', [vbSolid, ibSolid]);
const pLeaf = scenePipe(mLeaf, 'vs', 'fs', [ibLeaf], { strip: true, constants: { ROWS: 9 } });
const pLeaf5 = scenePipe(mLeaf, 'vs', 'fs', [ibLeaf], { strip: true, constants: { ROWS: 5 } });
const pLeafS = scenePipe(mLeaf, 'vs', 'fs', [ibLeaf], { strip: true, constants: { ROWS: 3, FAR: 70 } });
const pLeafF = scenePipe(mLeaf, 'vs', 'fs', [ibLeaf], { strip: true, constants: { ROWS: 3 } });
const pFish = scenePipe(mAnim, 'vsFish', 'fsFish', [vbSolid, ibAnim]);
const pManta = scenePipe(mAnim, 'vsManta', 'fsManta', [vbSolid, ibAnim]);
const pJelly = scenePipe(mAnim, 'vsJelly', 'fsJelly', [vbSolid, ibAnim]);
const pWorm = scenePipe(mAnim, 'vsWorm', 'fsWorm', [vbSolid, ibAnim]);
// Ocean City creatures (v2.0): big fish share vsFish (seed picks the kind), ray reuses vsManta,
// octopus/kraken reuse vsJelly, eel/serpent reuse vsWorm
const pBigFish = scenePipe(mAnim, 'vsFish', 'fsBigFish', [vbSolid, ibAnim]);
const pMermaid = scenePipe(mAnim, 'vsFish', 'fsMermaid', [vbSolid, ibAnim]);
const pRay = scenePipe(mAnim, 'vsManta', 'fsRay', [vbSolid, ibAnim]);
const pOctopus = scenePipe(mAnim, 'vsJelly', 'fsOctopus', [vbSolid, ibAnim]);
const pKraken = scenePipe(mAnim, 'vsJelly', 'fsKraken', [vbSolid, ibAnim]);
const pEel = scenePipe(mAnim, 'vsWorm', 'fsEel', [vbSolid, ibAnim]);
const pSerpent = scenePipe(mAnim, 'vsWorm', 'fsSerpent', [vbSolid, ibAnim]);
const pLure = scenePipe(mAnim, 'vsFish', 'fsLure', [vbSolid, ibAnim]); // v2.9: anglerfish (procedural)
const pLongneck = scenePipe(mAnim, 'vsWorm', 'fsLongneck', [vbSolid, ibAnim]); // v2.9: plesiosaurus (procedural)
// player fish: its own module and layout (G uniform + player uniform), reusing the fish mesh
const bglPlayer = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: VF, buffer: {} }, { binding: 1, visibility: VF, buffer: {} }] });
const plPlayer = device.createPipelineLayout({ bindGroupLayouts: [bglPlayer] });
const bgPlayer = device.createBindGroup({ layout: bglPlayer, entries: [{ binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: { buffer: uboPlayer } }] });
const mPlayer = mod(W_PLAYER);
const pPlayer = device.createRenderPipeline({ layout: plPlayer,
  vertex: { module: mPlayer, entryPoint: 'vsPlayer', buffers: [vbSolid] },
  fragment: { module: mPlayer, entryPoint: 'fsPlayer', targets: [{ format: HDR }] },
  primitive: { topology: 'triangle-list', cullMode: 'none' },
  depthStencil: { format: DEPTH, depthWriteEnabled: true, depthCompare: 'greater' }, multisample: { count: AA } });
const pSurf = scenePipe(mSurf, 'vs', 'fs', [], { strip: true }), pBack = scenePipe(mSurf, 'vsB', 'fsB', [], { strip: true });
const pBub = scenePipe(mSpr, 'vsBub', 'fsBub', [ibBub], { strip: true, blend: { color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }, alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' } } });
const ADD = { color: { srcFactor: 'one', dstFactor: 'one' }, alpha: { srcFactor: 'one', dstFactor: 'one' } };
const pSnow = scenePipe(mSpr, 'vsSnow', 'fsSnow', [ibSnow], { strip: true, blend: ADD });
const pGl = scenePipe(mLeaf, 'vsGl', 'fsGl', [ibBub], { strip: true, blend: ADD, constants: { ROWS: 7 } });
const pSolidSh = shadowPipe(mSolid, 'vs', [vbSolid, ibSolid]), pTerrSh = shadowPipe(mSolid, 'vs', [vbSolid, ibSolid], { cull: 'front' });
const pLeafSh = shadowPipe(mLeaf, 'vs', [ibLeaf], { strip: true, constants: { ROWS: 3 } });

const mWater = mod(W_WATER);
const pWater = device.createRenderPipeline({ layout: 'auto', vertex: { module: mWater, entryPoint: 'vs' }, fragment: { module: mWater, entryPoint: 'fs', targets: [{ format: HDR }] } });
const bgWater = device.createBindGroup({ layout: pWater.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: uboW } }] });
const waterViews = [0, 1, 2, 3, 4].map((m) => tWater.createView({ baseMipLevel: m, mipLevelCount: 1 }));
const waterBG = waterViews.map((v) => blitBG(v));
const waterPass = waterViews.map((v) => ({ colorAttachments: [colorAtt(v, true)] }));

const mRays = mod(W_RAYS), mPost = mod(W_POST), mRB = mod(W_RBLUR);
const pRB = device.createRenderPipeline({ layout: 'auto', vertex: { module: mRB, entryPoint: 'vs' }, fragment: { module: mRB, entryPoint: 'fs', targets: [{ format: HDR }] } });
const pRays = device.createRenderPipeline({ layout: 'auto', vertex: { module: mRays, entryPoint: 'vs' }, fragment: { module: mRays, entryPoint: 'fs', targets: [{ format: HDR }] } });
const pPost = device.createRenderPipeline({ layout: 'auto', vertex: { module: mPost, entryPoint: 'vs' }, fragment: { module: mPost, entryPoint: 'fs', targets: [{ format: FMT }] } });

// ---------------------------------------------------------------- sun + shadow matrix
const SUN = (() => { const v = [0.27, 1, -0.24], l = hypot(...v); return v.map((c) => c / l); })();
{
  const L = SUN, lr = [L[1], -L[0], 0], ll = hypot(...lr); lr[0] /= ll; lr[1] /= ll;
  const lu = [L[1] * lr[2] - L[2] * lr[1], L[2] * lr[0] - L[0] * lr[2], L[0] * lr[1] - L[1] * lr[0]];
  const R = 225, d0 = -175, d1 = 125, m = UBS;
  m[0] = lr[0] / R; m[4] = lr[1] / R; m[8] = lr[2] / R; m[12] = 0;
  m[1] = lu[0] / R; m[5] = lu[1] / R; m[9] = lu[2] / R; m[13] = 0;
  m[2] = -L[0] / (d1 - d0); m[6] = -L[1] / (d1 - d0); m[10] = -L[2] / (d1 - d0); m[14] = d1 / (d1 - d0);
  m[3] = 0; m[7] = 0; m[11] = 0; m[15] = 1;
  for (let i = 0; i < 16; i++) { UBS[16 + i] = m[i]; UB[16 + i] = m[i]; }
  for (let i = 0; i < 3; i++) { UB[48 + i] = UBS[48 + i] = SUN[i]; }
  UBS[32] = 0; UBS[33] = -20; UBS[34] = 0; UBS[35] = 0; UBS[58] = 1;
  Q.writeBuffer(uboS, 0, UBS);
}

// ---------------------------------------------------------------- world generation
await say('Sculpting the seabed…', 0.25, 1200);
// marks a load in progress (quality.js); leaving the page before it ends is not a crash
keep('abyssalLoad', 1);
addEventListener('pagehide', () => keep('abyssalLoad', ''));
let D;
{
  const prims = primBuffer();
  const m = mod(W_DENS), p = device.createComputePipeline({ layout: 'auto', compute: { module: m, entryPoint: 'main' } });
  const size = NX * NY * NZ * 4;
  const u = new ArrayBuffer(48), uu = new Uint32Array(u), uf = new Float32Array(u);
  uu[0] = NX; uu[1] = NY; uu[2] = NZ; uf[4] = OX; uf[5] = OY; uf[6] = OZ; uf[7] = VS;
  uu[8] = MESAS.length; uu[9] = ARCHES.length; uu[10] = HOLES.length; uu[11] = CLEARS.length;
  const bu = buf(new Uint8Array(u), BU.UNIFORM), bp = buf(prims, BU.STORAGE);
  const bd = device.createBuffer({ size, usage: BU.STORAGE | BU.COPY_SRC }), br = device.createBuffer({ size, usage: BU.MAP_READ | BU.COPY_DST });
  const bg = device.createBindGroup({ layout: p.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: bu } }, { binding: 1, resource: { buffer: bd } }, { binding: 2, resource: { buffer: bp } }] });
  const e = device.createCommandEncoder(), c = e.beginComputePass();
  c.setPipeline(p); c.setBindGroup(0, bg); c.dispatchWorkgroups(NX / 4, NY / 4, NZ / 4); c.end();
  e.copyBufferToBuffer(bd, 0, br, 0, size);
  Q.submit([e.finish()]);
  await br.mapAsync(GPUMapMode.READ);
  D = new Float32Array(br.getMappedRange().slice(0));
  br.unmap(); br.destroy(); bd.destroy();
  // rock connected to the seabed: each column's unbroken run up from the bottom is, and the rock above a gap
  // (overhangs, specks) is when it touches rock that is. What never connects is a speck of noise floating in
  // the water (surface nets would make it a small box), so it becomes water
  const S = NX * NY, R = new Uint8Array(D.length), O = [1, -1, NX, -NX, S, -S], b = new Uint8Array(NX), L = [];
  for (let i = 0; i < D.length;) { b.fill(1); for (let y = 0; y < NY; y++) for (let x = 0; x < NX; x++, i++) if (D[i] <= 0) b[x] = 0; else if (b[x]) R[i] = 1; else L.push(i); }
  for (let k = 1; k; L.reverse()) { k = 0; for (const i of L) if (!R[i] && O.some((o) => R[i + o])) R[i] = k = 1; }
  for (const i of L) if (!R[i]) D[i] = -D[i];
}
// Distance to the rock for collide(), in 1/127 m (> 0 in rock, clamped to ±1 m), kept only in the 4x4x4-voxel
// bricks near the surface within the camera's reach (~2 MB). CI per brick: 0 all water, 1 all rock, n brick n-2 in CG.
const CO = 8, CN = 124, CI = new Uint16Array(CN * CN * NY / 4);
let CG = new Int8Array(64 * 131072);
{
  let n = 0;
  for (let bz = 0; bz < CN; bz++) for (let by = 1; by < NY / 4 - 1; by++) for (let bx = 0; bx < CN; bx++) {
    if (hypot(bx - CN / 2 + 0.5, bz - CN / 2 + 0.5) > 62) continue; // more than 186 m out: never reached
    let lo = 127, hi = -127;
    for (let z = 0; z < 4; z++) for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) {
      const i = CO + bx * 4 + x + NX * (by * 4 + y + NY * (CO + bz * 4 + z)), gz = D[i + NX * NY] - D[i - NX * NY];
      const gx = D[i + 1] - D[i - 1], g = D[i + NX] - D[i - NX], l = sqrt(gx * gx + g * g + gz * gz) / 1.5;
      const q = round(clamp(D[i] / max(l, 0.05), -1, 1) * 127);
      CG[n * 64 + x + 4 * y + 16 * z] = q; if (q < lo) lo = q; if (q > hi) hi = q;
    }
    CI[bx + CN * (by + NY / 4 * bz)] = lo === hi && lo * lo === 16129 ? +(lo > 0) : (n++, n + 1);
  }
  CG = CG.slice(0, n * 64);
}
await say('Carving canyons…', 0.32, 400);
const T = buildTerrain(D);

// preset viewpoints (position, look-at), keys 1-6; the world generator dresses the scene around them
const POSES = [
  [10, 8, 7, -9, -31, -10], // start high in open water, well clear of the seabed
  [50, 1.3, 34, 58, -23, 8],
  [-26, 2.2, -100, 0, -9, -108],
  [-55, 1.5, -18, -60, -30, 8],
  [10, 1.2, -62, 6, -22, -90],
  [3, 1.6, 62, 1, -28, 100],
];
// 60 s camera path (position + look-at, Catmull-Rom): the world generator keeps it clear, dev.js flies along it
const FLY = new Float32Array([
  10, -42.2, 7, -9, -31, -10,
  7.5, -41.8, 5.5, -10, -31, -12,
  9, -40.5, 18, 17, -37, 42,
  22, -39.2, 40, 48, -36, 45,
  38, -39.2, 46, 57, -27, 18,
  50, -40.4, 35, 58, -24, 8,
  55, -39, 20, 60, -18, -10,
  58, -34, -12, 40, -26, -60,
  50, -30, -44, 10, -26, -80,
  30, -30, -70, 4, -28, -90,
  12, -38.5, -62, 6, -27, -90,
  -4, -36.5, -70, 0, -14, -100,
  -16, -37, -84, 0, -22, -108,
  -29, -38, -90, -44, -34, -60,
  -41, -38, -70, -56, -34, -40,
  -53, -38, -50, -60, -34, -20,
  -58, -38, -28, -60, -32, 0,
  -57, -38, -10, -60, -30, 16,
  -60, -38, 10, -50, -36, 40,
  -52, -37, 36, -20, -35, 44,
  -22, -38, 43, 4, -38, 52,
  -6, -39.2, 44.5, 4, -37, 70,
  3, -40.6, 53, 3, -35, 84,
  3, -41.5, 62, 1, -30, 100,
  4, -39, 76, 3, -22, 100,
]);
const FLYN = FLY.length / 6, FLYT = 60, LUTN = 1024, flyLUT = new Float32Array(LUTN + 1);
const flyPts = [];
// per-frame float state lives in one preallocated array, so the frame loop allocates no heap numbers
const F = new Float64Array(32), P6 = new Float64Array(6);
const CX = 0, CY = 1, CZ = 2, YAW = 3, PIT = 4, FX = 5, FY = 6, FZ = 7, RX = 8, RZ = 9, UX = 10, UY = 11, UZ = 12, VX = 13, VY = 14, VZ = 15, TIME = 16, FLT = 17, LAST = 18, GPU = 19, HUDT = 20, SPL = 21, MX = 22, MY = 23, MZ = 24;
// player fish state: position, heading yaw/pitch, bank roll, tail-wag phase
const PX = 25, PY = 26, PZ = 27, PYAW = 28, PPIT = 29, PROLL = 30, PWAG = 31;
// aim the camera from P6 = position + look-at point
function aim() {
  const dx = P6[3] - P6[0], dy = P6[4] - P6[1], dz = P6[5] - P6[2];
  F[CX] = P6[0]; F[CY] = P6[1]; F[CZ] = P6[2];
  F[YAW] = atan2(dx, -dz); F[PIT] = atan2(dy, sqrt(dx * dx + dz * dz));
}
const lookAt = (x, y, z, tx, ty, tz) => { P6[0] = x; P6[1] = y; P6[2] = z; P6[3] = tx; P6[4] = ty; P6[5] = tz; aim(); };
// camera spline (Catmull-Rom over position + look-at) at parameter F[SPL]
function flyRaw() {
  const s = F[SPL]; let i = floor(s) | 0; if (i > FLYN - 2) i = FLYN - 2;
  const u = s - i, i0 = (i > 0 ? i - 1 : 0) * 6, i1 = i * 6, i2 = (i + 1) * 6, i3 = (i + 2 < FLYN ? i + 2 : FLYN - 1) * 6;
  for (let o = 0; o < 6; o++) {
    const a = FLY[i0 + o], b = FLY[i1 + o], c = FLY[i2 + o], d = FLY[i3 + o];
    P6[o] = 0.5 * (2 * b + (c - a) * u + (2 * a - 5 * b + 4 * c - d) * u * u + (3 * b - a - 3 * c + d) * u * u * u);
  }
  aim();
}
{ // arc-length table: flyLUT[k] = spline parameter at fraction k/LUTN of the total path length
  const M = 4096, len = new Float32Array(M + 1); let px = 0, py = 0, pz = 0;
  for (let k = 0; k <= M; k++) { F[SPL] = k / M * (FLYN - 1); flyRaw(); if (k) len[k] = len[k - 1] + hypot(F[CX] - px, F[CY] - py, F[CZ] - pz); px = F[CX]; py = F[CY]; pz = F[CZ]; }
  for (let k = 0, j = 0; k <= LUTN; k++) { const d = k / LUTN * len[M]; while (j < M - 1 && len[j + 1] < d) j++; flyLUT[k] = (j + (d - len[j]) / max(len[j + 1] - len[j], 1e-6)) / M * (FLYN - 1); }
}
// camera on the scripted path at time F[FLT]
function flyAt() {
  let s = F[FLT] / FLYT; s = s < 0 ? 0 : s > 1 ? 1 : s; s = s * s * (3 - 2 * s) * 0.25 + s * 0.75;
  s *= LUTN; let k = floor(s) | 0; if (k > LUTN - 1) k = LUTN - 1;
  F[SPL] = flyLUT[k] + (flyLUT[k + 1] - flyLUT[k]) * (s - k); flyRaw();
}
for (let t = 0; t <= FLYT; t += 0.1) { F[FLT] = t; flyAt(); flyPts.push([F[CX], F[CY], F[CZ]]); }
for (const p of POSES) flyPts.push([p[0], -40, p[2]]);

await say('Growing kelp…', 0.73, 2500);
const Wd = makeWorld(D, T, flyPts, POSES);
for (const p of POSES) p[1] += Wd.gy(p[0], p[2]);
D = Wd.gy = T.smp = null; // with gy goes the generator's working memory (about 200 MB)

await say('Building set pieces…', 0.94, 1200);
// mesh ids: 0-3 boulders, 4-6 sponges, 7-8 coral, 9 tube sponge, 10 whale fluke, 11 ship, 12 manta, 13 fish,
// 14-20 rock chunks + pebbles, 21-22 coral LOD, 23-25 far LOD of the large rock chunks, 26 jellyfish, 27 worm
const meshes = [meshChunk(1, 3), meshChunk(7, 3), meshChunk(13, 3), meshChunk(22, 3),
  meshLathe([[0, 0, 0.5], [0.34, 0, 0.6], [0.5, 0.2, 0.85], [0.6, 0.6, 1], [0.55, 0.95, 1], [0.47, 1.08, 1], [0.38, 1.1, 0.9], [0.3, 1.0, 0.45], [0.26, 0.6, 0.15], [0, 0.35, 0.05]], 18, 0.3, 9),
  meshLathe([[0, 0, 0.5], [0.2, 0, 0.6], [0.26, 0.5, 0.85], [0.4, 1.25, 1], [0.4, 1.42, 1], [0.33, 1.48, 0.9], [0.26, 1.38, 0.4], [0.18, 0.8, 0.12], [0, 0.5, 0.05]], 16, 0.35, 8),
  meshLathe([[0, 0, 0.5], [0.5, 0, 0.7], [0.72, 0.18, 1], [0.74, 0.38, 1], [0.62, 0.5, 0.9], [0.48, 0.42, 0.45], [0.4, 0.2, 0.15], [0, 0.14, 0.06]], 18, 0.25, 10),
  meshCoral(0), meshCoral(1), meshTubes()].map((m) => m.build());
meshes.push(meshFluke(), meshShip().build(), meshManta().build(), meshFish().build(),
  meshChunk(3).build(), meshChunk(11).build(), meshChunk(29).build(), meshChunk(5, 3).build(), meshChunk(17, 3).build(), meshChunk(41, 3).build(), meshChunk(9, 1).build(), meshCoral(0, 1).build(), meshCoral(1, 1).build(), meshChunk(5, 2, 1).build(), meshChunk(17, 2, 1).build(), meshChunk(41, 2, 1).build(), meshJelly().build(), meshWorm().build());
// Ocean City (v2.0): ids 28-37 (tower, column, dome, gate, crystal, statue, plaza, rune, conduit, arc)
meshes.push(meshTower().build(), meshColumn().build(), meshDome().build(), meshGate().build(), meshCrystal().build(), meshStatue().build(), meshPlaza().build(), meshRune().build(), meshConduit().build(), meshArc().build());
// Ocean City creatures (v2.0): ids 38-41 (turtle, shark, whale, mermaid)
meshes.push(meshTurtle().build(), meshShark().build(), meshWhale().build(), meshMermaid().build());
// Ocean City v2.9: ids 42-43 (anglerfish, plesiosaurus - procedural, rebuilt from the game's own helpers)
meshes.push(meshLure().build(), meshLongneck().build());
// v2.9.2: ids 44-46 (schooling angelfish-disc, eel-fish, pufferfish - procedural, same pFish pipeline)
meshes.push(meshAngel().build(), meshEelFish().build(), meshPuffer().build());
let nV = 0, nI = 0;
for (const m of meshes) { m.v0 = nV; m.i0 = nI; nV += m.nv; nI += m.ib.length; }
const allV = new Uint8Array(nV * 16), allI = new Uint32Array(nI);
for (const m of meshes) { allV.set(new Uint8Array(m.vb), m.v0 * 16); allI.set(m.ib, m.i0); }
const vbMesh = buf(allV, BU.VERTEX), ibMesh = buf(allI, BU.INDEX);
const vbTerrain = buf(new Uint8Array(T.vb), BU.VERTEX), ibTerrain = buf(T.ib, BU.INDEX);
const nSolid = Wd.solids.data.length / 12;
const solidData = new Float32Array((nSolid + 1) * 12); solidData.set(Wd.solids.data); solidData.set([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 0], nSolid * 12);
const ibSolids = buf(solidData, BU.VERTEX);
const ibChunk = Wd.chunks.map((c) => buf(c.data, BU.VERTEX)), ibProp = Wd.props.map((c) => buf(c.data, BU.VERTEX));
const ibBig = buf(new Uint8Array(Wd.big.buf), BU.VERTEX), ibBigF = buf(new Uint8Array(Wd.bigF.buf), BU.VERTEX), ibSmall = buf(new Uint8Array(Wd.small.buf), BU.VERTEX);
const ibFish = buf(Wd.fish, BU.VERTEX), ibFishAngel = buf(Wd.fishAngel, BU.VERTEX), ibFishEel = buf(Wd.fishEel, BU.VERTEX), ibFishPuffer = buf(Wd.fishPuffer, BU.VERTEX), ibManta = buf(Wd.mantas, BU.VERTEX), ibJelly = buf(Wd.jelly, BU.VERTEX), ibWorm = buf(Wd.worm, BU.VERTEX), ibBubbles = buf(Wd.bubbles, BU.VERTEX), ibSnowB = buf(Wd.snow, BU.VERTEX);
const ibShark = buf(Wd.shark, BU.VERTEX), ibWhale = buf(Wd.whale, BU.VERTEX), ibTurtle = buf(Wd.turtle, BU.VERTEX), ibMermaid = buf(Wd.mermaid, BU.VERTEX), ibRay = buf(Wd.ray, BU.VERTEX), ibOctopus = buf(Wd.octopus, BU.VERTEX), ibKraken = buf(Wd.kraken, BU.VERTEX), ibEel = buf(Wd.eel, BU.VERTEX), ibSerpent = buf(Wd.serpent, BU.VERTEX), ibLure = buf(Wd.lure, BU.VERTEX), ibLongneck = buf(Wd.longneck, BU.VERTEX);
const ibGl = buf(Wd.glints, BU.VERTEX), nGl = Wd.glints.length / 8;
const nFish = Wd.fish.length / 8, nFishAngel = Wd.fishAngel.length / 8, nFishEel = Wd.fishEel.length / 8, nFishPuffer = Wd.fishPuffer.length / 8, nManta = Wd.mantas.length / 8, nJelly = Wd.jelly.length / 8, nWorm = Wd.worm.length / 8, nBub = Wd.bubbles.length / 8, nSnow = Wd.snow.length / 4;
const nShark = Wd.shark.length / 8, nWhale = Wd.whale.length / 8, nTurtle = Wd.turtle.length / 8, nMermaid = Wd.mermaid.length / 8, nRay = Wd.ray.length / 8, nOctopus = Wd.octopus.length / 8, nKraken = Wd.kraken.length / 8, nEel = Wd.eel.length / 8, nSerpent = Wd.serpent.length / 8, nLure = Wd.lure.length / 8, nLongneck = Wd.longneck.length / 8;
const MANTA = meshes[12], FISH = meshes[13], JELLY = meshes[26], WORM = meshes[27];
const TURTLE = meshes[38], SHARK = meshes[39], WHALE = meshes[40], MERMAID = meshes[41];
const LURE = meshes[42], LONGNECK = meshes[43];
const ANGEL = meshes[44], EELFISH = meshes[45], PUFFER = meshes[46]; // v2.9.2 schooling species
Q.writeTexture({ texture: tVol }, Wd.volD, { bytesPerRow: NX, rowsPerImage: NY / 2 }, [NX / 2, NY / 2, NZ / 2]);
Q.writeTexture({ texture: tMap }, Wd.gm, { bytesPerRow: 2048 }, [512, 512]);

// ---------------------------------------------------------------- one-time bakes: detail texture, shadow map
{
  const m = mod(W_DETAIL), p = device.createRenderPipeline({ layout: 'auto', vertex: { module: m, entryPoint: 'vs' }, fragment: { module: m, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] } });
  const e = device.createCommandEncoder();
  let r = e.beginRenderPass({ colorAttachments: [colorAtt(tDetail.createView({ baseMipLevel: 0, mipLevelCount: 1 }), true)] });
  r.setPipeline(p); r.draw(3); r.end();
  for (let i = 1; i < 11; i++) {
    r = e.beginRenderPass({ colorAttachments: [colorAtt(tDetail.createView({ baseMipLevel: i, mipLevelCount: 1 }), true)] });
    r.setPipeline(pMip8); r.setBindGroup(0, blitBG(tDetail.createView({ baseMipLevel: i - 1, mipLevelCount: 1 }))); r.draw(3); r.end();
  }
  r = e.beginRenderPass({ colorAttachments: [], depthStencilAttachment: { view: tShadow.createView(), depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' } });
  r.setBindGroup(0, bg0s);
  r.setPipeline(pTerrSh);
  r.setVertexBuffer(0, vbTerrain); r.setVertexBuffer(1, ibSolids); r.setIndexBuffer(ibTerrain, 'uint32');
  r.drawIndexed(T.ib.length, 1, 0, 0, nSolid);
  r.setPipeline(pSolidSh); r.setVertexBuffer(0, vbMesh); r.setIndexBuffer(ibMesh, 'uint32');
  for (let i = 0; i < 38; i++) { const g = Wd.solids.ranges[i]; if (g[1]) r.drawIndexed(meshes[i].ib.length, g[1], meshes[i].i0, meshes[i].v0, g[0]); }
  // small rocks, sponges and corals (~35M triangles) only on High: too much for a phone's driver
  if (!LV) for (let i = 0; i < NCHUNK; i++) { r.setVertexBuffer(1, ibChunk[i]); r.drawIndexed(meshes[14 + i].ib.length, Wd.chunks[i].n, meshes[14 + i].i0, meshes[14 + i].v0, 0); }
  if (!LV) for (let i = 0; i < 6; i++) if (Wd.props[i].n) { r.setVertexBuffer(1, ibProp[i]); r.drawIndexed(meshes[4 + i].ib.length, Wd.props[i].n, meshes[4 + i].i0, meshes[4 + i].v0, 0); }
  r.setPipeline(pLeafSh); r.setVertexBuffer(0, ibBig); r.draw(6, Wd.big.n);
  r.end();
  Q.submit([e.finish()]);
}
// the GPU has its own copies now: let go of the generator's (about 300 MB)
for (const o of [Wd.big, Wd.bigF, Wd.small, ...Wd.chunks, ...Wd.props]) o.buf = o.data = 0;
Wd.glints = Wd.volD = Wd.gm = T.vb = T.ib = T.wp = T.wn = 0;

// ---------------------------------------------------------------- render targets (rebuilt on resize)
// The scene is drawn at `pix` pixels and scaled up to the window. frame() tunes it and the draw distance scale `det`
// for 60 fps; both start where the last visit left them.
const PIXMAX = 2560 * 1440, PIXMIN = mob ? 25e4 : 5e5, DETMIN = 0.4;
let W = 0, H = 0, DW = 0, DH = 0, pix = +SV[1] || (LV > 1 ? 41e4 : mob ? 1280 * 720 : PIXMAX), det = +SV[2] || 1, dynN = 0, dynT = 0, dynG = 0, dynGN = 0, dynBad = 0, dynOk = 0, dynWait = 3, pixLast = pix, detLast = det;
let passScene, passRays, passBlur, bgBlur, passPost, bgRays, bgPost, bloomPass = [], bloomBG = [], targets = [];
const NB = 6;
function resize() {
  DW = max(2, round(canvas.clientWidth * min(devicePixelRatio, DPRCAP))); DH = max(2, round(canvas.clientHeight * min(devicePixelRatio, DPRCAP)));
  const s = min(1, sqrt(pix / (DW * DH)));
  const w = max(2, round(DW * s) & ~1), h = max(2, round(DH * s) & ~1);
  if (w === W && h === H) return;
  dynN = dynG = dynGN = 0; dynT = -300; // let the new size settle before measuring again
  W = w; H = h; canvas.width = W; canvas.height = H;
  ctx.configure({ device, format: FMT, alphaMode: 'opaque' });
  for (const t of targets) t.destroy();
  const tMS = tex(AA > 1 ? W : 1, H, HDR, TU.RENDER_ATTACHMENT, { samples: AA }), tDp = tex(W, H, DEPTH, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING, { samples: AA });
  const tRes = tex(W, H, HDR, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING), tRay = tex(W / 2, H / 2, HDR, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING), tRay2 = tex(W / 2, H / 2, HDR, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING);
  targets = [tMS, tDp, tRes, tRay, tRay2];
  const bl = [];
  for (let i = 0; i < NB; i++) { const t = tex(max(1, W >> (i + 1)), max(1, H >> (i + 1)), HDR, TU.RENDER_ATTACHMENT | TU.TEXTURE_BINDING); bl.push(t); targets.push(t); }
  const vDp = tDp.createView(), vRes = tRes.createView(), vRay = tRay.createView(), vRay2 = tRay2.createView(), vBl = bl.map((t) => t.createView());
  // without anti-aliasing (Low) the scene goes straight into the resolve target, and tMS is one unused column
  passScene = { colorAttachments: [{ view: AA > 1 ? tMS.createView() : vRes, resolveTarget: AA > 1 ? vRes : undefined, loadOp: 'clear', storeOp: AA > 1 ? 'discard' : 'store', clearValue: [0, 0, 0, 1] }],
    depthStencilAttachment: { view: vDp, depthClearValue: 0, depthLoadOp: 'clear', depthStoreOp: 'store' } };
  passRays = { colorAttachments: [colorAtt(vRay, true)] };
  passBlur = { colorAttachments: [colorAtt(vRay2, true)] };
  bgBlur = device.createBindGroup({ layout: pRB.getBindGroupLayout(0), entries: [{ binding: 0, resource: vRay }] });
  passPost = { colorAttachments: [{ view: null, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] };
  bgRays = device.createBindGroup({ layout: pRays.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: sRep }, { binding: 2, resource: sCmp },
    { binding: 3, resource: tShadow.createView() }, { binding: 4, resource: tWater.createView() }, { binding: 5, resource: vDp }, { binding: 6, resource: tVol.createView() }, { binding: 7, resource: sClamp }] });
  bgPost = device.createBindGroup({ layout: pPost.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: sClamp }, { binding: 2, resource: vRes },
    { binding: 3, resource: vRay2 }, { binding: 4, resource: vBl[0] }, { binding: 5, resource: vDp }] });
  bloomPass = []; bloomBG = [];
  // down: res -> b0 -> ... -> b5 ; up: b5 -> b4 (additive) ... -> b0
  for (let i = 0; i < NB; i++) { bloomPass.push({ colorAttachments: [colorAtt(vBl[i], true)] }); bloomBG.push(blitBG(i ? vBl[i - 1] : vRes)); }
  for (let i = NB - 1; i > 0; i--) { bloomPass.push({ colorAttachments: [colorAtt(vBl[i - 1], false)] }); bloomBG.push(blitBG(vBl[i])); }
  UB[52] = W; UB[53] = H; UB[54] = 1 / W; UB[55] = 1 / H;
}
resize();
addEventListener('resize', resize);

// ---------------------------------------------------------------- timing (GPU timestamp queries)
let qs, qResolve, qRead = [], tsBegin, tsEnd;
if (hasTS) {
  qs = device.createQuerySet({ type: 'timestamp', count: 2 });
  qResolve = device.createBuffer({ size: 16, usage: BU.QUERY_RESOLVE | BU.COPY_SRC });
  for (let i = 0; i < 6; i++) {
    const b = device.createBuffer({ size: 16, usage: BU.MAP_READ | BU.COPY_DST });
    const o = { b, busy: false, done: null };
    o.done = () => {
      const a = new BigInt64Array(b.getMappedRange());
      const ms = Number(a[1] - a[0]) / 1e6; F[GPU] = ms; b.unmap(); o.busy = false;
      if (dynT > 0 && ms > 0 && ms < 1e3) { dynG += ms; dynGN++; }
    };
    qRead.push(o);
  }
  tsBegin = { querySet: qs, beginningOfPassWriteIndex: 0 }; tsEnd = { querySet: qs, endOfPassWriteIndex: 1 };
}

// ---------------------------------------------------------------- frame
let hud = false, third = false, eye = false; // god mode only: the camera flies free, no fish; the 1-6 keys jump to viewpoints
// (no V toggle: god mode is the only view; the 1-6 keys jump to viewpoints)
let kf = 0, kb = 0, kl = 0, kr = 0, ku = 0, kd = 0, ks = 0, yawL = 0, yawR = 0, mdx = 0, mdy = 0, lkx = 0, lky = 0, hN = 0, hMax = 0, hMin = 1e9, hPer = 1e9, hLate = 0, hTot = 0, tN = 0, tx0 = 0, ty0 = 0, tx = 0, ty = 0;
// multi-touch (v2.9): one touch identifier per control, so two sticks can run at once.
// dragId = open-water canvas drag (the old single-finger steer); joyLId/joyRId = the two sticks.
// touchIds is every live touch across canvas and sticks, and tN is its size. dragIds is only the live
// open-water canvas touches: a second finger on open water is faster, but two sticks are not.
let dragId = -1, joyLId = -1, joyRId = -1, joyLX = 0, joyLY = 0, joyRX = 0, joyRY = 0;
const touchIds = new Set(), dragIds = new Set();
const touchCount = () => { tN = touchIds.size; };
const TANH = 0.6, NEAR = 0.1, EXPO = 0.74, RAYS = 0.70;
const submitList = [null];
const rowOrd = new Uint8Array(CELLS);
// Draws the cells of a cell-sorted buffer that are in view and within [minD, maxD) (scaled by `det`, but not for the
// terrain) as merged runs, nearest rows first.
function drawCells(r, start, lo, hi, mar, indexed, verts, minD, maxD) {
  const cx = F[CX], cy = F[CY], cz = F[CZ], fx = F[FX], fy = F[FY], fz = F[FZ], rx = F[RX], rz = F[RZ], ux = F[UX], uy = F[UY], uz = F[UZ];
  const ds = indexed === 1 ? 1 : det * det;
  const tx = TANH * W / H, hw = CELLW * 0.5, ex = hw + mar, min2 = minD * minD * ds, max2 = maxD * maxD * ds;
  for (let k = 0; k < CELLS; k++) {
    const rw = rowOrd[k], row = rw * CELLS, pz = OZ + (rw + 0.5) * CELLW - cz, hz = max(abs(pz) - hw, 0);
    let run = -1;
    for (let x = 0; x <= CELLS; x++) {
      const c = row + x; let v = false;
      if (x < CELLS) {
        const l = lo[c], h = hi[c];
        if (l <= h) {
          const px = OX + (x + 0.5) * CELLW - cx, py = (l + h) * 0.5 - cy, ey = (h - l) * 0.5 + mar, hx = max(abs(px) - hw, 0), h2 = hx * hx + hz * hz;
          if (h2 < max2 && h2 >= min2) {
            const lim = px * fx + py * fy + pz * fz + ex * abs(fx) + ey * abs(fy) + ex * abs(fz);
            if (lim >= 0 && abs(px * rx + pz * rz) - ex * (abs(rx) + abs(rz)) <= lim * tx) v = abs(px * ux + py * uy + pz * uz) - ex * (abs(ux) + abs(uz)) - ey * abs(uy) <= lim * TANH;
          }
        }
      }
      if (v) { if (run < 0) run = c; } else if (run >= 0) {
        const a = start[run], n = start[c] - a;
        if (n > 0) { if (indexed === 1) r.drawIndexed(n * 6, 1, a * 6, 0, nSolid); else if (indexed) r.drawIndexed(indexed.ib.length, n, indexed.i0, indexed.v0, a); else r.draw(verts, n, 0, a); }
        run = -1;
      }
    }
  }
}
function render() {
  // camera basis (right vector is horizontal)
  const cx = F[CX], cy = F[CY], cz = F[CZ], pitch = F[PIT], yaw = F[YAW];
  const cp = cos(pitch), fy = sin(pitch), rx = cos(yaw), rz = sin(yaw), fx = cp * rz, fz = -cp * rx;
  const ux = -rz * fy, uy = rz * fx - rx * fz, uz = rx * fy;
  F[FX] = fx; F[FY] = fy; F[FZ] = fz; F[RX] = rx; F[RZ] = rz; F[UX] = ux; F[UY] = uy; F[UZ] = uz;
  const asp = W / H, sx = 1 / (TANH * asp), sy = 1 / TANH, m = UB;
  m[0] = rx * sx; m[4] = 0; m[8] = rz * sx; m[12] = -(rx * cx + rz * cz) * sx;
  m[1] = ux * sy; m[5] = uy * sy; m[9] = uz * sy; m[13] = -(ux * cx + uy * cy + uz * cz) * sy;
  m[2] = 0; m[6] = 0; m[10] = 0; m[14] = NEAR;
  m[3] = fx; m[7] = fy; m[11] = fz; m[15] = -(fx * cx + fy * cy + fz * cz);
  m[32] = cx; m[33] = cy; m[34] = cz; m[35] = F[TIME];
  m[36] = rx; m[37] = 0; m[38] = rz; m[39] = TANH * asp;
  m[40] = ux; m[41] = uy; m[42] = uz; m[43] = TANH;
  m[44] = fx; m[45] = fy; m[46] = fz; m[47] = NEAR;
  const zx = cx - PURPLE[0], zz = cz - PURPLE[1]; let zt = (44 - sqrt(zx * zx + zz * zz)) / 18; zt = zt < 0 ? 0 : zt > 1 ? 1 : zt;
  m[51] = zt * zt * (3 - 2 * zt);
  let ek = (-cy - 8) / 26; ek = ek < 0 ? 0 : ek > 1 ? 1 : ek;
  m[56] = EXPO * (0.6 + 0.4 * ek); m[57] = RAYS; m[58] = det;
  Q.writeBuffer(ubo, 0, UB);
  WT[0] = F[TIME]; Q.writeBuffer(uboW, 0, WT);

  { let cr = floor((cz - OZ) / CELLW) | 0; cr = cr < 0 ? 0 : cr > CELLS - 1 ? CELLS - 1 : cr; let n = 0; rowOrd[n++] = cr; for (let d = 1; d < CELLS; d++) { if (cr - d >= 0) rowOrd[n++] = cr - d; if (cr + d < CELLS) rowOrd[n++] = cr + d; } }
  const e = device.createCommandEncoder();
  let slot = null;
  if (hasTS) { for (let i = 0; i < qRead.length; i++) if (!qRead[i].busy) { slot = qRead[i]; break; } }
  waterPass[0].timestampWrites = slot ? tsBegin : undefined;
  passPost.timestampWrites = slot ? tsEnd : undefined;
  // animated water texture + mips
  let r = e.beginRenderPass(waterPass[0]); r.setPipeline(pWater); r.setBindGroup(0, bgWater); r.draw(3); r.end();
  for (let i = 1; i < 5; i++) { r = e.beginRenderPass(waterPass[i]); r.setPipeline(pMip16); r.setBindGroup(0, waterBG[i - 1]); r.draw(3); r.end(); }
  // scene
  r = e.beginRenderPass(passScene);
  r.setBindGroup(0, bg0);
  r.setPipeline(pTerrain); r.setVertexBuffer(0, vbTerrain); r.setVertexBuffer(1, ibSolids); r.setIndexBuffer(ibTerrain, 'uint32');
  drawCells(r, T.start, T.lo, T.hi, 1.5, 1, 0, 0, 240);
  r.setPipeline(pSolid); r.setVertexBuffer(0, vbMesh); r.setIndexBuffer(ibMesh, 'uint32');
  for (let i = 0; i < 38; i++) { const g = Wd.solids.ranges[i]; if (g[1]) r.drawIndexed(meshes[i].ib.length, g[1], meshes[i].i0, meshes[i].v0, g[0]); }
  for (let i = 0; i < NCHUNK; i++) {
    const c = Wd.chunks[i], big = i > 2 && i < 6; r.setVertexBuffer(1, ibChunk[i]);
    drawCells(r, c.start, c.lo, c.hi, 3, meshes[14 + i], 0, 0, i > 5 ? 30 : big ? 40 : 96);
    if (big) drawCells(r, c.start, c.lo, c.hi, 3, meshes[20 + i], 0, 40, 150);
  }
  for (let i = 0; i < 6; i++) {
    const lod = i === 3 || i === 4; r.setVertexBuffer(1, ibProp[i]);
    drawCells(r, Wd.props[i].start, Wd.props[i].lo, Wd.props[i].hi, 3, meshes[4 + i], 0, 0, lod ? 6 : 110);
    if (lod) drawCells(r, Wd.props[i].start, Wd.props[i].lo, Wd.props[i].hi, 3, meshes[18 + i], 0, 6, 110);
  }
  r.setPipeline(pManta); r.setVertexBuffer(1, ibManta); r.drawIndexed(MANTA.ib.length, nManta, MANTA.i0, MANTA.v0, 0);
  r.setPipeline(pFish); r.setVertexBuffer(1, ibFish); r.drawIndexed(FISH.ib.length, nFish, FISH.i0, FISH.v0, 0);
  // v2.9.2 schooling species: same pFish pipeline, own mesh + own instance buffer each
  r.setVertexBuffer(1, ibFishAngel); r.drawIndexed(ANGEL.ib.length, nFishAngel, ANGEL.i0, ANGEL.v0, 0);
  r.setVertexBuffer(1, ibFishEel); r.drawIndexed(EELFISH.ib.length, nFishEel, EELFISH.i0, EELFISH.v0, 0);
  r.setVertexBuffer(1, ibFishPuffer); r.drawIndexed(PUFFER.ib.length, nFishPuffer, PUFFER.i0, PUFFER.v0, 0);
  r.setPipeline(pJelly); r.setVertexBuffer(1, ibJelly); r.drawIndexed(JELLY.ib.length, nJelly, JELLY.i0, JELLY.v0, 0);
  r.setPipeline(pWorm); r.setVertexBuffer(1, ibWorm); r.drawIndexed(WORM.ib.length, nWorm, WORM.i0, WORM.v0, 0);
  // Ocean City creatures (v2.0)
  r.setPipeline(pBigFish); r.setVertexBuffer(1, ibShark); r.drawIndexed(SHARK.ib.length, nShark, SHARK.i0, SHARK.v0, 0);
  r.setVertexBuffer(1, ibWhale); r.drawIndexed(WHALE.ib.length, nWhale, WHALE.i0, WHALE.v0, 0);
  r.setVertexBuffer(1, ibTurtle); r.drawIndexed(TURTLE.ib.length, nTurtle, TURTLE.i0, TURTLE.v0, 0);
  r.setPipeline(pMermaid); r.setVertexBuffer(1, ibMermaid); r.drawIndexed(MERMAID.ib.length, nMermaid, MERMAID.i0, MERMAID.v0, 0);
  r.setPipeline(pRay); r.setVertexBuffer(1, ibRay); r.drawIndexed(MANTA.ib.length, nRay, MANTA.i0, MANTA.v0, 0);
  r.setPipeline(pOctopus); r.setVertexBuffer(1, ibOctopus); r.drawIndexed(JELLY.ib.length, nOctopus, JELLY.i0, JELLY.v0, 0);
  r.setPipeline(pKraken); r.setVertexBuffer(1, ibKraken); r.drawIndexed(JELLY.ib.length, nKraken, JELLY.i0, JELLY.v0, 0);
  r.setPipeline(pEel); r.setVertexBuffer(1, ibEel); r.drawIndexed(WORM.ib.length, nEel, WORM.i0, WORM.v0, 0);
  r.setPipeline(pSerpent); r.setVertexBuffer(1, ibSerpent); r.drawIndexed(WORM.ib.length, nSerpent, WORM.i0, WORM.v0, 0);
  r.setPipeline(pLure); r.setVertexBuffer(1, ibLure); r.drawIndexed(LURE.ib.length, nLure, LURE.i0, LURE.v0, 0); // v2.9
  r.setPipeline(pLongneck); r.setVertexBuffer(1, ibLongneck); r.drawIndexed(LONGNECK.ib.length, nLongneck, LONGNECK.i0, LONGNECK.v0, 0); // v2.9
  // (no player fish in god mode: the camera is the player, nothing to draw here)
  r.setBindGroup(0, bg0); // put the scene group back for the kelp on down
  // kelp and plants: 9-row blades up close, 5 rows mid-range, a decimated set far away
  r.setPipeline(pLeaf); r.setVertexBuffer(0, ibBig); drawCells(r, Wd.big.start, Wd.big.lo, Wd.big.hi, 5, false, 18, 0, 24);
  r.setPipeline(pLeaf5); drawCells(r, Wd.big.start, Wd.big.lo, Wd.big.hi, 5, false, 10, 24, 58);
  r.setPipeline(pLeafF); r.setVertexBuffer(0, ibBigF); drawCells(r, Wd.bigF.start, Wd.bigF.lo, Wd.bigF.hi, 5, false, 6, 58, 150);
  r.setPipeline(pLeafS); r.setVertexBuffer(0, ibSmall); drawCells(r, Wd.small.start, Wd.small.lo, Wd.small.hi, 1.5, false, 6, 0, 70);
  r.setPipeline(pSurf); r.draw(4);
  r.setPipeline(pBack); r.draw(4);
  r.setPipeline(pBub); r.setVertexBuffer(0, ibBubbles); r.draw(4, nBub);
  r.setPipeline(pGl); r.setVertexBuffer(0, ibGl); r.draw(4, nGl);
  r.setPipeline(pSnow); r.setVertexBuffer(0, ibSnowB); r.draw(4, nSnow);
  r.end();
  // light shafts
  r = e.beginRenderPass(passRays); r.setPipeline(pRays); r.setBindGroup(0, bgRays); r.draw(3); r.end();
  r = e.beginRenderPass(passBlur); r.setPipeline(pRB); r.setBindGroup(0, bgBlur); r.draw(3); r.end();
  // bloom
  for (let i = 0; i < bloomPass.length; i++) {
    r = e.beginRenderPass(bloomPass[i]); r.setPipeline(i === 0 ? pDown0 : i < NB ? pDown : pUp); r.setBindGroup(0, bloomBG[i]); r.draw(3); r.end();
  }
  // composite
  passPost.colorAttachments[0].view = ctx.getCurrentTexture().createView();
  r = e.beginRenderPass(passPost); r.setPipeline(pPost); r.setBindGroup(0, bgPost); r.draw(3); r.end();
  if (slot) { e.resolveQuerySet(qs, 0, 2, qResolve, 0); e.copyBufferToBuffer(qResolve, 0, slot.b, 0, 16); }
  submitList[0] = e.finish();
  Q.submit(submitList);
  if (slot) { slot.busy = true; slot.b.mapAsync(GPUMapMode.READ).then(slot.done); }
}

// CS[j] = distance to the rock (metres, < 0 in water) at the camera + CE[3j..3j+2]: the camera, then ±0.375 m on
// each axis for the gradient
const CE = new Float64Array([0, 0, 0, .375, 0, 0, -.375, 0, 0, 0, .375, 0, 0, -.375, 0, 0, 0, .375, 0, 0, -.375]), CS = new Float64Array(7);
const cv = (x, y, z) => { const b = CI[(x >> 2) + CN * ((y >> 2) + NY / 4 * (z >> 2))]; return b > 1 ? CG[b * 64 - 128 + (x & 3) + 4 * (y & 3) + 16 * (z & 3)] : b * 254 - 127; };
function sd(j) {
  const x = (F[CX] + CE[j * 3] - OX) / VS - CO, y = (F[CY] + CE[j * 3 + 1] - OY) / VS, z = (F[CZ] + CE[j * 3 + 2] - OZ) / VS - CO;
  const ix = x | 0, iy = y | 0, iz = z | 0, u = x - ix, v = y - iy, a = cv(ix, iy, iz), b = cv(ix, iy + 1, iz), c = cv(ix, iy, iz + 1), d = cv(ix, iy + 1, iz + 1);
  const p = a + (cv(ix + 1, iy, iz) - a) * u, q = b + (cv(ix + 1, iy + 1, iz) - b) * u, r = c + (cv(ix + 1, iy, iz + 1) - c) * u, s = d + (cv(ix + 1, iy + 1, iz + 1) - d) * u;
  const e = p + (q - p) * v; CS[j] = (e + (r + (s - r) * v - e) * (z - iz)) / 127;
}
// Moves the camera by F[MX..MZ] in steps shorter than its radius CR (so it can't pass through thin rock), pushing it
// back out after each step and dropping velocity into the rock, so it slides along.
const CR = 0.5;
function collide() {
  const n = floor(sqrt(F[MX] * F[MX] + F[MY] * F[MY] + F[MZ] * F[MZ]) / 0.4) + 1;
  for (let i = 0; i < n; i++) {
    F[CX] += F[MX] / n; F[CY] += F[MY] / n; F[CZ] += F[MZ] / n;
    for (let k = 0; k < 2; k++) {
      sd(0); const s = CS[0] + CR; if (s <= 0) break;
      for (let j = 1; j < 7; j++) sd(j);
      let gx = CS[1] - CS[2], gy = CS[3] - CS[4], gz = CS[5] - CS[6]; const l = sqrt(gx * gx + gy * gy + gz * gz);
      if (l < 0.075) break; // flat: deep in rock
      gx /= l; gy /= l; gz /= l; const vn = F[VX] * gx + F[VY] * gy + F[VZ] * gz;
      F[CX] -= gx * s; F[CY] -= gy * s; F[CZ] -= gz * s;
      if (vn > 0) { F[VX] -= gx * vn; F[VY] -= gy * vn; F[VZ] -= gz * vn; }
    }
  }
}
// distance to the rock at a point (metres, < 0 in water): temporarily moves the camera there to sample it
const rockAt = (x, y, z) => { const ox = F[CX], oy = F[CY], oz = F[CZ]; F[CX] = x; F[CY] = y; F[CZ] = z; sd(0); F[CX] = ox; F[CY] = oy; F[CZ] = oz; return CS[0]; };
// ---------------------------------------------------------------- Ocean City (v2.0): minimap, POIs, achievements
// points of interest: name, x, y, z, radius (unlock when the player swims inside)
const POIS = [
  ['The Spire', 95, -20, 0, 15],
  ['The Colonnade', 117, -30, 0, 8],
  ['The Statue', 120, -25, -20, 12],
  ['The Energy Gate', 70, -26, 20, 14],
  ['The Crystal', 110, -20, 15, 12],
  ['The Shipwreck', 59.5, -23, 6, 15],
  ['The Grotto', 0, -40, 80, 15],
  ['The Arch', 0, -45, -34, 16],
  // v2.7: the Abyssal District and the Leviathan Deep
  ['The Abyssal Spire', -130, -20, -120, 15],
  ['The Sunken Colonnade', -108, -30, -120, 8],
  ['The Deep Statue', -105, -25, -140, 12],
  ['The Abyss Gate', -155, -26, -100, 14],
  ['The Void Crystal', -115, -20, -105, 12],
  ['The Leviathan Deep', -100, -35, -80, 18],
];
const ACH = [
  ['spire', 'Discover the Spire'], ['colonnade', 'Discover the Colonnade'], ['statue', 'Discover the Statue'],
  ['gate', 'Discover the Energy Gate'], ['crystal', 'Discover the Crystal'], ['wreck', 'Discover the Shipwreck'],
  ['grotto', 'Discover the Grotto'], ['arch', 'Discover the Arch'],
  ['aspire', 'Discover the Abyssal Spire'], ['acolonnade', 'Discover the Sunken Colonnade'], ['astatue', 'Discover the Deep Statue'],
  ['agate', 'Discover the Abyss Gate'], ['acrystal', 'Discover the Void Crystal'], ['levdeep', 'Discover the Leviathan Deep'],
  ['swim1k', 'Swim 1 km'], ['surface', 'Touch the surface'], ['deep', 'Dive below -60'],
  ['whale', 'Spot the whale'], ['gatepass', 'Swim through the Energy Gate'],
  ['monster', 'Swim near a giant monster'], ['all', 'Find every place'],
];
let achSet = new Set();
try { for (const a of JSON.parse(localStorage.lightwaterAch || '[]')) achSet.add(a); } catch {}
const achEl = $('ach');
const achList = () => { achEl.innerHTML = ACH.map(([id, label]) => `<p class="${achSet.has(id) ? 'on' : ''}">${achSet.has(id) ? '✓' : '·'} ${label}</p>`).join(''); };
achList();
let toastT = 0;
const toast = (s) => { const t = $('toast'); t.textContent = s; t.className = 'show'; clearTimeout(toastT); toastT = setTimeout(() => t.className = '', 3200); };
const unlock = (id, msg) => {
  if (achSet.has(id)) return;
  achSet.add(id);
  try { localStorage.lightwaterAch = JSON.stringify([...achSet]); } catch {}
  achList();
  toast(msg);
};
// the minimap: a small 2D canvas, top-right, showing rocks, the city, POIs and the player
const mm = $('mm'), mx = mm.getContext('2d');
const mapXY = (x, z) => [80 + x * 160 / 360, 80 + z * 160 / 360];
const drawMap = () => {
  const c = mx; c.clearRect(0, 0, 160, 160);
  c.fillStyle = '#03131cb3'; c.beginPath(); c.arc(80, 80, 78, 0, 7); c.fill();
  c.strokeStyle = '#7ff3ff33'; c.stroke();
  c.strokeStyle = '#8fa8b366'; c.lineCap = 'round';
  for (const m of Wd.map) { const [x0, y0] = mapXY(m[0], m[1]), [x1, y1] = mapXY(m[2], m[3]); c.lineWidth = max(2, m[4] * 160 / 360 * 2); c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke(); }
  const [cx, cy] = mapXY(95, 0); c.strokeStyle = '#19c3d6'; c.lineWidth = 1.5; c.beginPath(); c.arc(cx, cy, 35 * 160 / 360, 0, 7); c.stroke();
  const [ax, ay] = mapXY(-130, -120); c.strokeStyle = '#b07cff'; c.beginPath(); c.arc(ax, ay, 35 * 160 / 360, 0, 7); c.stroke(); // v2.7: the Abyssal District
  for (let i = 0; i < POIS.length; i++) { const [x, y] = mapXY(POIS[i][1], POIS[i][3]); c.fillStyle = achSet.has(ACH[i][0]) ? '#ffd24d' : '#19c3d6'; c.beginPath(); c.arc(x, y, 3, 0, 7); c.fill(); }
  const px = third ? F[PX] : F[CX], pz = third ? F[PZ] : F[CZ], yaw = third ? F[PYAW] : F[YAW];
  const [qx, qy] = mapXY(px, pz);
  c.fillStyle = '#ffd24d'; c.beginPath(); c.arc(qx, qy, 4, 0, 7); c.fill();
  c.strokeStyle = '#ffd24d'; c.lineWidth = 2; c.beginPath(); c.moveTo(qx, qy); c.lineTo(qx + sin(yaw) * 10, qy - cos(yaw) * 10); c.stroke();
};
// POI + achievement checks, throttled to about 4 times a second
let chkT = 0, prevPX = 0, prevPY = 0, prevPZ = 0, distSwum = 0;
const checkPOIs = (dt) => {
  chkT += dt; if (chkT < 0.25) return; chkT = 0;
  const px = third ? F[PX] : F[CX], py = third ? F[PY] : F[CY], pz = third ? F[PZ] : F[CZ];
  if (prevPX || prevPY || prevPZ) distSwum += sqrt((px - prevPX) ** 2 + (py - prevPY) ** 2 + (pz - prevPZ) ** 2);
  prevPX = px; prevPY = py; prevPZ = pz;
  const d3 = (x, y, z) => sqrt((px - x) ** 2 + (py - y) ** 2 + (pz - z) ** 2);
  const poiIds = ['spire', 'colonnade', 'statue', 'gate', 'crystal', 'wreck', 'grotto', 'arch', 'aspire', 'acolonnade', 'astatue', 'agate', 'acrystal', 'levdeep'];
  for (let i = 0; i < POIS.length; i++) if (d3(POIS[i][1], POIS[i][2], POIS[i][3]) < POIS[i][4]) unlock(poiIds[i], 'Discovered: ' + POIS[i][0]);
  if (distSwum > 1000) unlock('swim1k', 'Achievement: swam 1 km');
  if (py > -2) unlock('surface', 'Achievement: touched the surface');
  if (py < -60) unlock('deep', 'Achievement: dived below -60');
  for (let i = 0; i < nWhale; i++) { if (Wd.whale[i * 8 + 4] >= 0.75) continue; const o = i * 8; const dx = px - Wd.whale[o], dz = pz - Wd.whale[o + 2]; if (abs(sqrt(dx * dx + dz * dz) - Wd.whale[o + 3]) < 15 && abs(py - Wd.whale[o + 1]) < 12) unlock('whale', 'Achievement: spotted the whale'); }
  if (d3(70, -26, 20) < 8) unlock('gatepass', 'Achievement: swam through the Energy Gate');
  const near = (arr, i) => { const o = i * 8; const dx = px - arr[o], dz = pz - arr[o + 2]; return sqrt(dx * dx + dz * dz) < arr[o + 3] + 25 && abs(py - arr[o + 1]) < 20; };
  if (near(Wd.whale, 2) || near(Wd.whale, 3) || near(Wd.whale, 4) || near(Wd.whale, 5) || near(Wd.serpent, 0) || near(Wd.serpent, 1) || near(Wd.serpent, 2) || near(Wd.kraken, 0) || near(Wd.kraken, 1) || near(Wd.kraken, 2) || near(Wd.lure, 0) || near(Wd.lure, 1) || near(Wd.lure, 2) || near(Wd.longneck, 0) || near(Wd.longneck, 1)) unlock('monster', 'Achievement: swam near a giant monster');
  if (poiIds.every((id) => achSet.has(id))) unlock('all', 'Achievement: found every place');
};

let autoT = 0, autoN = 0, autoSum = 0; // auto detail: rolling frame-time window
function frame(now) {
  requestAnimationFrame(frame);
  const dtr = now - F[LAST]; F[LAST] = now;
  let dt = dtr / 1000; if (dt > 0.1) dt = 0.1;
  // Dynamic resolution for 60 fps: every second (0.4 s behind the menu) scale the load by k
  if (dtr < 1e3 && (dynT += dtr) > 0 && (dynN++, dynT > (menu ? 400 : 1000))) {
    const a = dynT / dynN, g = dynGN ? dynG / dynGN : 0; let k = 1;
    // with GPU timing: keep it between 9.8 and 13.6 ms
    if (g) { if (g > 13.6 || g < 9.8) k = 11.7 / g; }
    // without: slow for two periods in a row means fewer pixels, and twice as long before trying to go back up
    else if (a > 17.6) { dynOk = 0; if (++dynBad > 1) { k = 15 / a; dynBad = 0; dynWait = min(dynWait * 2, 60); } }
    // at the display's rate there is no telling if there is room, so try a little more now and then
    else { dynBad = 0; if (a < 12.5) k = 15 / a; else if (++dynOk > dynWait) { k = 1.17; dynOk = 0; } }
    k = k < 0.5 ? 0.5 : k > 1.7 ? 1.7 : k; const top = min(PIXMAX, DW * DH), mid = max(top / 2, PIXMIN), was = pix + det;
    // too slow: cut both pixels and draw distance at once. A heavy view (dense kelp, a big
    // whale or rock filling the screen) is geometry-bound, so pixels alone do not fix it;
    // faster goes back the same way as before (pixels first, then draw distance)
    if (k < 1) {
      pix *= k; if (pix < PIXMIN) pix = PIXMIN;
      det *= sqrt(k); if (det < DETMIN) det = DETMIN;
    } else if (pix < mid || det >= 1) {
      const end = det < 1 ? mid : top;
      pix *= k; if (pix > end) pix = end;
    } else { det *= sqrt(k); det = det < DETMIN ? DETMIN : det > 1 ? 1 : det; }
    if (was !== pix + det) keep('abyssal', [LV, pix < top ? pix | 0 : '', det]); // nothing kept at full resolution
    dynN = dynT = dynG = dynGN = 0;
    // rebuilding all render targets hitches a frame: only do it when the load moved enough to matter
    if (abs(pix - pixLast) / pixLast > 0.15 || abs(det - detLast) > 0.05) { pixLast = pix; detLast = det; resize(); }
  }
  // Auto detail (starts at High): once the dynamic resolution is already at its floor and the game still runs
  // slow for a while, drop a level and reload, keeping the camera where it was. Only while actually playing.
  // The saved position is the CAMERA: in god mode the fish position is stale (the fish never moves), so
  // saving it would teleport the player back to the spawn after the reload.
  if (AUTO && LV < 2 && !menu && F[TIME] > 15) {
    autoT += dtr; autoN++; autoSum += dtr;
    if (autoT > 6000) {
      if (autoSum / autoN > 24 && pix <= PIXMIN && det <= DETMIN) {
        keep('abyssalPos', [F[CX], F[CY], F[CZ], F[YAW], F[PIT]].join(','));
        keep('abyssal', [LV + 1, '', '']); // drop a level; pixels and draw distance start fresh
        location.reload();
      }
      autoT = autoN = autoSum = 0;
    }
  } else { autoT = autoN = autoSum = 0; }
  F[TIME] += dt;
  {
    // touch hold-to-turn: a held offset keeps turning, whether it is the left stick (yaw, v2.9.2:
    // the left stick turns instead of strafing), the right stick, or an open-water drag
    if (joyLId >= 0) { lkx += joyLX * 2.0 * dt; }
    if (joyRId >= 0) { lkx += joyRX * 2.0 * dt; lky += joyRY * dt; }
    else if (dragId >= 0) {
      const tr = 4 / (innerWidth < innerHeight ? innerWidth : innerHeight); let jx = (tx - tx0) * tr, jy = (ty - ty0) * tr;
      jx = jx > 1 ? 1 : jx < -1 ? -1 : jx; jy = jy > 1 ? 1 : jy < -1 ? -1 : jy;
      lkx += jx * 1.5 * dt; lky += jy * dt;
    }
    // arrow keys: held left/right turn at the same 2.0 rad/s as the sticks
    lkx += (yawR - yawL) * 2.0 * dt;
    // mouse look through a single fast low-pass stage (was two cascaded stages at 30/s: too much lag, the view felt like it was dragging behind the mouse)
    const kq = 1 - exp(-dt * 60); lkx += mdx * 0.0022; lky += mdy * 0.0035; mdx = 0; mdy = 0; // the mouse pitches up/down harder than it yaws, so a flick up lifts the view
    const dyw = lkx * kq, dpt = lky * kq; lkx -= dyw; lky -= dpt;
    const sp = ks || dragIds.size > 1 ? 26 : 7, k = 1 - exp(-dt * 12), mf = dragId >= 0 && joyLId < 0 ? 0.7 : kf - kb, mr = kr - kl, mu = ku - kd; // velocity reaches its target fast (was 4.5/s, ~222 ms lag, the camera felt like it was swimming through syrup)
    // god mode: the camera flies free, 360 degrees, no fish. WASD moves where it looks, mouse steers,
    // Space/E rise, Q dives, Shift is faster; the rock-collision stepper keeps it out of rock
    const yaw = F[YAW] + dyw; let pitch = F[PIT] - dpt; pitch = pitch < -1.55 ? -1.55 : pitch > 1.55 ? 1.55 : pitch;
    const cp = cos(pitch), sy = sin(yaw), cw = cos(yaw);
    const vx = F[VX] + ((sy * cp * mf + cw * mr) * sp - F[VX]) * k, vy = F[VY] + ((sin(pitch) * mf + mu) * sp - F[VY]) * k, vz = F[VZ] + ((-cw * cp * mf + sy * mr) * sp - F[VZ]) * k;
    let x = F[CX] + vx * dt, y = F[CY] + vy * dt, z = F[CZ] + vz * dt;
    const rad = sqrt(x * x + z * z); if (rad > 180) { x *= 180 / rad; z *= 180 / rad; }
    y = y < -52 ? -52 : y > -1.2 ? -1.2 : y;
    F[YAW] = yaw; F[PIT] = pitch; F[VX] = vx; F[VY] = vy; F[VZ] = vz; F[MX] = x - F[CX]; F[MY] = y - F[CY]; F[MZ] = z - F[CZ];
    collide();
  }
  render();
  drawMap();
  checkPOIs(dt);
  if (hud) {
    hN++; if (dtr > hMax) hMax = dtr; if (dtr < hMin) hMin = dtr; if (dtr > hPer * 1.5) { hLate++; hTot++; }
    F[HUDT] += dtr / 1000;
    if (F[HUDT] > 0.5) { info.textContent = `${(hN / F[HUDT]).toFixed(0)} fps  ·  worst frame ${hMax.toFixed(1)} ms  ·  late frames ${hLate} (total ${hTot})  ·  GPU ${F[GPU].toFixed(2)} ms  ·  ${W}x${H} (${W * 100 / DW | 0}%)`; F[HUDT] = 0; hPer = hMin; hN = 0; hMax = 0; hMin = 1e9; hLate = 0; }
  }
}

// ---------------------------------------------------------------- input
// jump to viewpoint i (keys 1-6 and the touch eye icon share this path); the eye
// icon badge shows which view is current (v2.9.2: eye icon replaces the View pill)
let viewI = 0;
const setView = (i) => {
  viewI = i; third = false; eye = false; F[VX] = F[VY] = F[VZ] = 0; lookAt(...POSES[i]);
  const eb = $('eyeBadge'); if (eb) eb.textContent = `${i + 1}`;
};
const key = (e, v) => {
  switch (e.code) {
    case 'KeyW': kf = v; break; case 'KeyS': kb = v; break; case 'KeyA': kl = v; break; case 'KeyD': kr = v; break;
    case 'ArrowUp': kf = v; break; case 'ArrowDown': kb = v; break; case 'ArrowLeft': yawL = v; break; case 'ArrowRight': yawR = v; break;
    case 'KeyE': ku = v; break; case 'KeyQ': kd = v; break; case 'Space': ku = v; break; case 'ShiftLeft': case 'ShiftRight': ks = v; break;
    default: if (v && !e.repeat) {
      if (e.code === 'KeyH') { hud = !hud; hTot = 0; hPer = 1e9; info.textContent = ''; }
      else if (e.code === 'KeyM') mute();
      else if (e.code === 'Escape') ui(true);
      else if (e.code >= 'Digit1' && e.code <= 'Digit6') { setView(e.code.charCodeAt(5) - 49); }
    }
  }
};
// behind the menu only the stats and mute keys work, plus ArrowUp/Down scroll the menu panel;
// P pauses and resumes from anywhere
addEventListener('keydown', (e) => {
  if (e.code === 'KeyP' && !e.repeat) { sound(); if (menu) go(); else ui(true); return; }
  if (menu && (e.code === 'ArrowUp' || e.code === 'ArrowDown')) {
    e.preventDefault(); const m = $('m'); if (m) m.scrollTop += e.code === 'ArrowDown' ? 120 : -120; return;
  }
  if (menu && e.code !== 'KeyH' && e.code !== 'KeyM') return;
  if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault(); // Space dives and arrows fly/turn: stop the page scroll and the button press
  sound(); key(e, 1);
});
addEventListener('keyup', (e) => key(e, 0));
const release = () => {
  kf = kb = kl = kr = ku = kd = ks = 0; yawL = yawR = 0; dragId = joyLId = joyRId = -1; joyLX = joyLY = joyRX = joyRY = 0;
  touchIds.clear(); dragIds.clear(); tN = 0;
  const kL = $('knobL'), kR = $('knobR'); if (kL) kL.style.transform = ''; if (kR) kR.style.transform = '';
};
// Pointer lock, made to survive the browser's own behaviour: after Esc exits the lock Chrome refuses a fresh
// request for about 1.25 s, so a failed request is retried after the cooldown instead of leaving the game in a
// half-open state (menu hidden, mouse free). The menu only hides once the lock actually lands.
let lockTries = 0, lockRetryT = 0;
const capture = () => {
  sound();
  const p = canvas.requestPointerLock({ unadjustedMovement: true });
  if (p && p.catch) p.catch(() => canvas.requestPointerLock()).catch(() => {
    if (++lockTries < 3) { clearTimeout(lockRetryT); lockRetryT = setTimeout(capture, 1300); }
    else { lockTries = 0; ui(false); } // give up on the mouse: the keyboard still swims
  });
};
canvas.addEventListener('click', () => { lockTries = 0; capture(); });
// the mouse steers by moving it, locked or not: the lock can refuse (his video shows it never held), so never depend on it alone
let lastMX = null, lastMY = null;
addEventListener('mousemove', (e) => {
  if (menu) return;
  if (e.movementX !== undefined) { mdx += e.movementX; mdy += e.movementY; }
  else if (lastMX !== null) { mdx += e.clientX - lastMX; mdy += e.clientY - lastMY; }
  lastMX = e.clientX; lastMY = e.clientY;
});
addEventListener('blur', release);
const touch = (e) => {
  // open-water drags only: a touch starting on a stick or a button belongs to that control (separate DOM
  // elements on top of the canvas), so it never reaches this handler and no two systems fight over mdx/mdy
  e.preventDefault(); sound();
  if (e.type === 'touchend' || e.type === 'touchcancel') {
    for (const t of e.changedTouches) { touchIds.delete(t.identifier); dragIds.delete(t.identifier); if (t.identifier === dragId) dragId = -1; }
    touchCount(); return;
  }
  for (const t of e.changedTouches) { touchIds.add(t.identifier); dragIds.add(t.identifier); }
  touchCount();
  if (e.type === 'touchstart') {
    if (dragId < 0 && e.changedTouches.length) {
      const f = e.changedTouches[0]; dragId = f.identifier;
      // the touch axes turn with the page when it lies on its side
      tx0 = tx = rot.matches ? f.clientY : f.clientX; ty0 = ty = rot.matches ? -f.clientX : f.clientY;
    }
    return;
  }
  if (dragId >= 0) for (const f of e.changedTouches) if (f.identifier === dragId) {
    const x = rot.matches ? f.clientY : f.clientX, y = rot.matches ? -f.clientX : f.clientY, s = 1100 / min(innerWidth, innerHeight);
    mdx += (x - tx) * s; mdy += (y - ty) * s; // the view follows the finger at once
    tx = x; ty = y;
  }
};
for (const n of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) canvas.addEventListener(n, touch, { passive: false });

// ---------------------------------------------------------------- touch controls (v2.9, touch-only: hidden on desktop by CSS, wired only on coarse pointers)
if (mob) {
  // stick vector in game axes, dead zone ~12% then rescaled to full range, clamped to the base circle.
  // On the rotated portrait page the visual up is the client's right, so the client vector is rotated
  // the same way the canvas drag maps it (x = clientY, y = -clientX).
  const stickVec = (el, t) => {
    const r = el.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, R = r.width / 2;
    let dx = (t.clientX - cx) / R, dy = (t.clientY - cy) / R;
    if (rot.matches) { const gx = dy, gy = -dx; dx = gx; dy = gy; }
    let m = sqrt(dx * dx + dy * dy);
    if (m > 1) { dx /= m; dy /= m; m = 1; }
    if (m < 0.12) return [0, 0];
    const s = (m - 0.12) / (0.88 * m);
    return [dx * s, dy * s];
  };
  const bindStick = (el, knob, left) => {
    let id = -1, px = 0, py = 0;
    const upd = (t, first) => {
      const [nx, ny] = stickVec(el, t);
      const dx = first ? 0 : nx - px, dy = first ? 0 : ny - py;
      knob.style.transform = `translate(${nx * 34}px, ${ny * 34}px)`;
      if (left) { joyLX = nx; joyLY = ny; kf = ny < 0 ? -ny : 0; kb = ny > 0 ? ny : 0; kl = kr = 0; } // left stick yaws (frame hold-turn), no strafe on touch - up/down still fly forward/back
      else { joyRX = nx; joyRY = ny; mdx += dx * 260; mdy += dy * 260; } // drag steers at once; frame() keeps turning while held
      px = nx; py = ny;
    };
    el.addEventListener('touchstart', (e) => {
      e.preventDefault(); sound(); if (id >= 0) return;
      const t = e.changedTouches[0]; id = t.identifier;
      if (left) joyLId = id; else joyRId = id;
      touchIds.add(id); touchCount(); upd(t, true);
    }, { passive: false });
    el.addEventListener('touchmove', (e) => {
      e.preventDefault();
      for (const t of e.changedTouches) if (t.identifier === id) upd(t, false);
    }, { passive: false });
    const end = (e) => {
      for (const t of e.changedTouches) if (t.identifier === id) {
        touchIds.delete(id); touchCount(); id = -1; knob.style.transform = '';
        if (left) { joyLId = -1; joyLX = joyLY = 0; kf = kb = kl = kr = 0; }
        else { joyRId = -1; joyRX = joyRY = 0; }
      }
    };
    el.addEventListener('touchend', end); el.addEventListener('touchcancel', end);
  };
  bindStick($('joyL'), $('knobL'), true);
  bindStick($('joyR'), $('knobR'), false);
  // eye icon (v2.9.2): each tap jumps to the next viewpoint, same path as the Digit keys.
  // Rise/Dive/Boost hold buttons are gone on touch: rise and dive by pitching the view up or down
  // with the right stick and flying forward with the left stick.
  const eb = $('eyeBtn');
  if (eb) eb.addEventListener('click', () => { sound(); setView((viewI + 1) % 6); });
}

// ---------------------------------------------------------------- menu
// The scene keeps rendering (blurred by CSS) behind the menu. Esc, losing the mouse or the corner button open it.
let menu = true;
const bDive = $('d');
const ui = (m) => {
  if (dead) return;
  menu = m; body.className = m ? 'm' : document.pointerLockElement ? 'g p' : 'g';
  // focus the dive button so Enter works (delayed: it can't take focus while still hidden)
  if (m) { release(); setTimeout(() => menu && bDive.focus(), 100); } else document.activeElement.blur();
};
const go = () => {
  sound(); bDive.textContent = 'Resume';
  // phones: go fullscreen and ask for landscape; where that is refused the CSS rotation still applies
  if (mob) { ui(false); document.documentElement.requestFullscreen?.()?.then(() => screen.orientation.lock('landscape')).catch(() => 0); }
  else { lockTries = 0; capture(); } // desktop: the menu hides when the lock lands, not before
};
bDive.onclick = go; $('o').onclick = () => ui(true);
// intro: the start screen is a short explanation with one OK button; the full menu is for pausing (Esc / P)
const bOk = $('ok');
const showIntro = () => { menu = true; body.className = 'i'; setTimeout(() => menu && bOk.focus(), 100); };
bOk.onclick = go;
// detail buttons: the current level is lit, the others reload the page with theirs
$('q').querySelectorAll('button').forEach((b, i) => { if (i === 2 - LV) b.className = 'on'; else b.onclick = () => { keep('abyssal', [2 - i, '', '']); location.reload(); }; });
document.addEventListener('pointerlockchange', () => {
  if (document.pointerLockElement) { lockTries = 0; clearTimeout(lockRetryT); ui(false); }
  // losing the mouse never opens the menu on its own: only Esc, P or the corner button does. The corner
  // button appears (body 'g' without 'p') and a click on the scene locks the mouse again.
  else body.className = menu ? 'm' : 'g';
});

// draw the first frame and wait for the GPU to finish it (pipelines get compiled on first use) before the reveal
lookAt(...POSES[0]);
// start as the gold fish: the fish sits just ahead of the start camera, facing where it looks
F[PYAW] = F[YAW]; F[PPIT] = F[PIT]; F[PROLL] = 0; F[PWAG] = 0;
{
  const cp = cos(F[PIT]), sy = sin(F[YAW]), cw = cos(F[YAW]);
  F[PX] = F[CX] + sy * cp * 2; F[PY] = F[CY] + sin(F[PIT]) * 2; F[PZ] = F[CZ] - cw * cp * 2;
  PL[0] = F[PX]; PL[1] = F[PY]; PL[2] = F[PZ]; PL[3] = 1.6;
  PL[4] = F[PYAW]; PL[5] = F[PPIT]; PL[6] = 0; PL[7] = 0; PL[8] = 0; PL[9] = 0.15;
  Q.writeBuffer(uboPlayer, 0, PL);
}
// after an auto detail drop the page reloads: put the camera back where it was instead of the start viewpoint
let savedPos = null;
try { savedPos = localStorage.abyssalPos; } catch {}
if (savedPos) {
  const a = savedPos.split(',').map(Number);
  if (a.length === 5 && a.every(Number.isFinite)) {
    F[CX] = a[0]; F[CY] = a[1]; F[CZ] = a[2]; F[YAW] = a[3]; F[PIT] = a[4]; F[VX] = F[VY] = F[VZ] = 0;
    F[PX] = a[0]; F[PY] = a[1]; F[PZ] = a[2]; F[PYAW] = a[3]; F[PPIT] = a[4]; F[PROLL] = 0; // keep the fish slot in sync so nothing reads a stale position
    PL[0] = a[0]; PL[1] = a[1]; PL[2] = a[2]; PL[3] = 1.6; PL[4] = a[3]; PL[5] = a[4]; PL[6] = 0; PL[7] = 0; PL[8] = 0; PL[9] = 0.15;
    Q.writeBuffer(uboPlayer, 0, PL);
  }
  try { delete localStorage.abyssalPos; } catch {}
}
await say('Letting the light in…', 1, 400);
render(); await Q.onSubmittedWorkDone();
setTimeout(keep, 15e3, 'abyssalLoad', ''); // the load counts as survived after 15 s of frames
revealed = true;
showIntro();
requestAnimationFrame((t) => { F[LAST] = t; requestAnimationFrame(frame); });
