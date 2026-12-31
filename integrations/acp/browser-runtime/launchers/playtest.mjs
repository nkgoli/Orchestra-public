/** Replay local static deliveries in a disposable Chromium context. All resources come from
 * already digest-checked report bytes. No agent-provided program runs on the worker's Node side. */
import { extname } from "node:path";
import { probeFlow } from "./playtest-flows.mjs";
import { probeScene } from "./playtest-scenes.mjs";

const ORIGIN = "https://orchestra-check.invalid";
const types = new Map(Object.entries({
  ".html":"text/html", ".htm":"text/html", ".js":"text/javascript", ".mjs":"text/javascript", ".css":"text/css",
  ".svg":"image/svg+xml", ".png":"image/png", ".jpg":"image/jpeg", ".jpeg":"image/jpeg", ".webp":"image/webp",
  ".gif":"image/gif", ".avif":"image/avif", ".ico":"image/x-icon", ".json":"application/json", ".wasm":"application/wasm",
  ".glb":"model/gltf-binary", ".gltf":"model/gltf+json", ".bin":"application/octet-stream", ".woff2":"font/woff2",
  ".woff":"font/woff", ".ttf":"font/ttf", ".wav":"audio/wav", ".ogg":"audio/ogg", ".mp3":"audio/mpeg", ".mp4":"video/mp4",
}));
const headers = {
  "content-security-policy": "default-src 'none'; script-src 'self' 'unsafe-inline' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: data:; font-src 'self' data:; connect-src 'self' data: blob:; worker-src 'self' blob:; form-action 'none'; frame-src 'none'; object-src 'none'; base-uri 'self'",
  "x-content-type-options":"nosniff", "referrer-policy":"no-referrer",
};

/** Collect a short list of actionable targets and layout problems. Never return text to the service. */
function inspect(selector) {
  const visible = el => {
    const rect = el.getBoundingClientRect(), style = getComputedStyle(el);
    return rect.width >= 4 && rect.height >= 4 && style.display !== "none" &&
      style.visibility === "visible" && Number(style.opacity) > .05;
  };
  const issues = [];
  if (document.documentElement.scrollWidth > innerWidth + 3) issues.push("horizontal-overflow");
  if ([...document.images].slice(0,128).some(e => visible(e) && e.complete && !e.naturalWidth && e.currentSrc))
    issues.push("broken-image");
  const body = document.body.innerText.trim().slice(0,8192);
  if (/\b(?:lorem ipsum|insert (?:your )?(?:image|title|text) here|placeholder (?:character|model|image|artwork))\b/i.test(body))
    issues.push("placeholder-copy");
  const titles = [...document.querySelectorAll("h1,h2,[role=heading]")].filter(visible);
  if (titles.length && body.length > 120 && titles.every(el =>
    parseFloat(getComputedStyle(el).fontSize) <= parseFloat(getComputedStyle(document.body).fontSize) * 1.08 &&
    Number(getComputedStyle(el).fontWeight) <= Number(getComputedStyle(document.body).fontWeight)))
    issues.push("weak-hierarchy");
  const controls = [...document.querySelectorAll(selector)].slice(0,120);
  const targets = [];
  for (const [index, el] of controls.entries()) {
    if (!visible(el) || el.matches(':disabled,[aria-disabled=true]')) continue;
    const canvas = el.tagName === "CANVAS";
    const box = el.getBoundingClientRect();
    const name = (el.getAttribute("aria-label") || el.innerText || el.title || "").trim().slice(0,140);
    if (el.closest("a[href]") || (!canvas && /\b(?:delete|remove|purchase|subscribe|publish|share|download|pay|submit|send|sign|login|upload|logout|exit)\b/i.test(name))) continue;
    const preferred = el.hasAttribute("data-orchestra-play");
    // Accessible game boards often handle input on a parent while the labelled pieces ignore pointer events.
    const board = el.matches('[role=application],[role=group][tabindex]');
    let point;
    if (board) {
      if (!preferred && !/\b(?:tap|click|play|move|collect|game|board)\b/i.test(name)) continue;
      const piece = [...el.querySelectorAll('[aria-label]')].slice(0,100).find(child =>
        visible(child) && !child.closest('a,button,input,[role=button]') &&
        /\b(?:target|goal|collectible|pickup|coin|treat|gem|star|token)\b/i.test(child.getAttribute("aria-label") || ""));
      if (piece) {
        const rect = piece.getBoundingClientRect();
        point = { x: rect.x + rect.width / 2 - box.x, y: rect.y + rect.height / 2 - box.y };
      }
    }
    const primary = /\b(?:start|play|begin|collect|treat|feed|offer|light|turn|next|answer|toggle|select|show|open|add|try)\b/i.test(name);
    const secondary = /\b(?:reset|pause|sound|music|about|help|settings|close|restart|mute|replay)\b/i.test(name);
    targets.push({ index, point, priority: preferred ? 5 : secondary ? 0 : primary || point ? 4 : canvas || board ? 2 : 3,
      canvas, tiny: !canvas && Math.min(box.width,box.height)<18 });
  }
  targets.sort((a,b)=>b.priority-a.priority);
  if (targets.length && targets.every(t=>t.tiny)) issues.push("tiny-targets");
  return { issues, targets:targets.slice(0,4), text:body,
    flags:controls.map(e=>[e.hidden,e.disabled,e.checked,e.open,e.getAttribute("aria-pressed"),e.getAttribute("aria-expanded"),
      e.getAttribute("aria-selected"),e.getAttribute("aria-checked"),visible(e)]),
    canvas:[...document.querySelectorAll("canvas")].some(visible) };
}

/** Analyze Chromium's screenshot away from the tested page. A low detail score is a review prompt,
 * never an instruction to add arbitrary colors or to abandon a deliberately restrained design. */
async function sampleFrame(png) {
  const image = new Image();
  image.src = "data:image/png;base64," + png;
  await image.decode();
  const c=document.createElement("canvas"); c.width=112; c.height=72;
  const ctx=c.getContext("2d",{willReadFrequently:true});ctx.drawImage(image,0,0,c.width,c.height);
  const pixels=ctx.getImageData(0,0,c.width,c.height).data;
  const bins=new Map(), samples=[];
  let edges=0, min=255, max=0;
  for(let i=0;i<pixels.length;i+=4){
    const r=pixels[i],g=pixels[i+1],b=pixels[i+2];
    const color=(r>>4)*256+(g>>4)*16+(b>>4);
    bins.set(color,(bins.get(color)||0)+1);
    const luma=Math.round(.21*r+.72*g+.07*b);
    min=Math.min(min,luma);max=Math.max(max,luma);
    if((samples.length%112 && Math.abs(samples.at(-1)-luma)>18) ||
       (samples.length>=112 && Math.abs(samples.at(-112)-luma)>18))edges++;
    samples.push(luma);
  }
  return { samples, range:max-min, colors:bins.size, edges, dominant:Math.round(1000*Math.max(...bins.values())/samples.length) };
}

/** Require a state change that was absent during the idle sample. Ignore clicking through an overlay. */
async function trial(browser, files, entry, width, analysis, scenario) {
  const context=await browser.newContext({viewport:{width,height:width===390?844:760},hasTouch:width===390,
    permissions:[],serviceWorkers:"block",acceptDownloads:false,offline:true,deviceScaleFactor:1});
  const missing=new Set(), models=new Set();
  let external=false, error=false, count=0, bytes=0;
  try {
    await context.routeWebSocket("**/*",socket=>socket.close());
    await context.route("**/*",async route=>{
      const request=route.request();
      const url=new URL(request.url());
      if(url.origin!==ORIGIN || request.method()!=="GET"){external=true;return route.abort();}
      let path;
      try {path=decodeURIComponent(url.pathname.slice(1));} catch {return route.abort();}
      const file=path.startsWith("api/") && url.search ? undefined : files.get(path);
      if(!file || ++count>300 || (bytes+=file.byteLength)>96*1024*1024) {
        if(!url.pathname.endsWith("/favicon.ico")) missing.add(path);
        return route.abort();
      }
      if (/\.glb$/iu.test(path) && file.length >= 20 && file.readUInt32LE(0) === 0x46546c67 &&
          file.readUInt32LE(4) === 2 && file.readUInt32LE(8) === file.length) models.add(path);
      return route.fulfill({body:file,headers,contentType:types.get(extname(path).toLowerCase()) ?? "application/json"});
    });
    const page=await context.newPage();
    context.on("page",p=>void p.close().catch(()=>{}));
    page.on("pageerror",()=>{error=true;});
    page.on("dialog",d=>void d.dismiss().catch(()=>{}));
    page.setDefaultTimeout(2500);
    await page.goto(ORIGIN+"/"+entry.split("/").map(encodeURIComponent).join("/"),{waitUntil:"load",timeout:4200});
    await page.waitForTimeout(480);
    const snap=async()=>analysis.evaluate(sampleFrame,(await page.screenshot({type:"png",timeout:2200})).toString("base64"));
    const selector='button,[role=button],input[type=button],input[type=radio],input[type=checkbox],summary,[role=switch],[role=radio],[role=option],canvas,[data-orchestra-play],[role=application],[role=group][tabindex]';
    const state=async()=>page.evaluate(inspect,selector);
    const first=await state(), a=await snap();
    await page.waitForTimeout(250);
    const before=await state(), b=await snap();
    const issues=[...before.issues];
    if(b.range<5 && b.colors<=2) issues.push("blank-screen");
    else if (b.range<52) issues.push("low-contrast");
    else if (b.dominant>966 && b.edges<75) issues.push("sparse-frame");
    else if (before.canvas && (b.colors<13 || b.edges<50)) issues.push("flat-scene");
    const measure=s=>JSON.stringify([s.text.replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b|\b\d+(?:\.\d+)?\s*(?:fps|ms|seconds?|secs?)\b/gi,"#"),s.flags]);
    const result=(status)=>({width,status:external?"external":missing.size?"missing":error?"error":status,
      issues,colors:b.colors,edges:b.edges,dominant:b.dominant});
    if (scenario) {
      const features = ["quiz", "dog"].includes(scenario)
        ? await probeFlow(page, scenario, width)
        : await probeScene(page, scenario, analysis, models);
      return { ...result(features.every(feature => feature.status === "passed") ? "state" : "unconfirmed"), features };
    }
    const controls=page.locator(selector);
    let clicked=false;
    for(const target of before.targets){
      const el=controls.nth(target.index);
      try {
        await el.scrollIntoViewIfNeeded({timeout:450});
        const box=await el.boundingBox({timeout:450});
        if(!box) continue;
        const {point}=target;
        const pos=point && point.x>0 && point.x<box.width && point.y>0 && point.y<box.height
          ? point : {x:box.width/2,y:box.height/2};
        if(width===390)await el.tap({position:pos,timeout:650});
        else await el.click({position:pos,timeout:650});
        clicked=true;
        break;
      }catch{ /* A blocked control should never receive a forced click. */ }
    }
    if(!clicked)return result(before.targets.length?"covered":"untested");
    const changed=(a,b)=>a.samples.reduce((sum,v,i)=>sum+(Math.abs(v-b.samples[i])>14?1:0),0);
    const idle=changed(a,b);
    const baseline=measure(before);
    if(measure(first)!==baseline)return result("unconfirmed");
    // A character may need time to reach a target. Never click again to hurry a slow response.
    // Do not credit a moving scene, focus outline or delayed clock tick as a state change.
    for(const delay of [520,400,600,750]) {
      await page.waitForTimeout(delay);
      const after=await state();
      const stableChange=measure(after)!==baseline;
      if(!stableChange && !(delay===520 && before.canvas && idle<=1))continue;
      const effect=changed(b,await snap());
      if(stableChange && effect>=2) {
        for(const issue of after.issues)if(!issues.includes(issue))issues.push(issue);
        return result("state");
      }
      if(idle<=1 && effect>=8 && before.canvas && !stableChange && !after.targets.some(t=>!t.canvas))
        return result("pixels");
    }
    return result("unconfirmed");
  } finally {await context.close().catch(()=>{});}
}

/** Only a static, in-memory set of known file types can be served. Do not take URLs, paths to disk or code to evaluate. */
export async function playtest(browser,request) {
  if(request.scenario !== undefined && !["quiz","dog","aquarium","koi"].includes(request.scenario))throw Error("INVALID_TRIAL");
  if(!Array.isArray(request.files)||request.files.length>64||!Array.isArray(request.widths)||
    !request.widths.length||request.widths.length>2||!request.widths.every(w=>[390,1040].includes(w)))throw Error("INVALID_TRIAL");
  const files=new Map();
  for(const [path,data] of request.files){
    if(typeof path!=="string" || path.length>1024 || typeof data!=="string" ||
        path.split("/").some(p=>!p||p==="."||p===".."||/[\\:\x00-\x1f]/u.test(p))||files.has(path))throw Error("INVALID_TRIAL");
    if(types.has(extname(path).toLowerCase()) || /^api\/(questions|quiz|fish|turtles|pond|game|level)$/u.test(path))files.set(path,Buffer.from(data,"base64"));
  }
  if(!files.has(request.entry)||!/[.]html?$/i.test(request.entry))throw Error("INVALID_TRIAL");
  const analysis=await browser.newPage({offline:true,serviceWorkers:"block"});
  try {
    const observations=[];
    for(const width of request.widths)observations.push(await trial(browser,files,request.entry,width,analysis,request.scenario));
    return observations;
  }finally{await analysis.close();}
}
