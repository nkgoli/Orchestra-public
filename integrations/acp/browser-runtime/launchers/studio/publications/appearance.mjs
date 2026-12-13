/** Shared offline type and colour system. The print rules restore content progressively hidden by interactive controls. */

const base = `
*{box-sizing:border-box}
[hidden]{display:none!important}
body{--ink:#191932;--muted:#4c526c;--paper:#fffefa;--wash:#f0f1fa;--line:#d3d6e7;--accent:#4538ab;--mark:#bbbcff;
  margin:0;background:var(--wash);color:var(--ink);font:17px/1.55 "Segoe UI",system-ui,sans-serif;
  overflow-wrap:anywhere;accent-color:var(--accent)}
.forest{--ink:#0b302b;--muted:#35544d;--wash:#edf3ea;--line:#cddcd0;--accent:#0a6552;--mark:#b4eeb5}
.ember{--ink:#441f1a;--muted:#764e42;--wash:#fcf1e6;--line:#ead4c6;--accent:#9b3821;--mark:#ffca8a}
main{max-width:1040px;margin:auto;padding:clamp(12px,4vw,50px)}
header,section,article,figure,form,nav,div,fieldset,details{min-width:0}
h1,h2,p,ol,figure,dl,dd,fieldset{margin:0}
h1,h2{font:normal clamp(2.65rem,6.4vw,4.75rem)/1.07 Georgia,serif;letter-spacing:-.034em;text-wrap:balance}
h1.compact{font-size:clamp(2rem,4.8vw,3rem)}
h2{font-size:clamp(1.85rem,4vw,2.75rem)}
.kicker,dt,caption,thead{font-size:.77rem;font-weight:700;line-height:1.45;text-transform:uppercase;
  letter-spacing:.11em;color:var(--accent)}
.kicker{margin-bottom:1.15rem}
.subtitle{margin-top:1.4rem;font-size:1.14rem;max-width:58ch}
.cover{display:grid;grid-template-columns:2.2fr 1fr;align-items:center;gap:4%;
  padding:clamp(26px,6vw,76px);background:var(--accent);color:white;border-radius:18px}
.cover .kicker,.print-mark{color:var(--mark)}
.cover .kicker span{margin:0 .4em}
.print-mark{width:100%}
.prose{color:var(--muted);white-space:pre-line;margin-top:1.35rem;orphans:3;widows:3}
button,select{background:var(--accent);font:inherit;font-size:.98rem;font-weight:600;color:white;
  border:1px solid transparent;padding:10px 18px;border-radius:9px;min-height:44px;cursor:pointer}
button:disabled{color:var(--muted);background:var(--wash);cursor:default}
button:enabled:hover{filter:brightness(.86)}
:focus-visible{outline:3px solid var(--accent);outline-offset:4px}
@media(max-width:580px){
  .cover{grid-template-columns:1fr;gap:0}.print-mark{display:none}
}
@media print{
  @page{size:A4;margin:17mm}
  *{print-color-adjust:exact;-webkit-print-color-adjust:exact}
  body{background:white;font-size:11pt}
  main{max-width:none;padding:0}
  h1,h1.compact{font-size:32pt}h2{font-size:23pt}
  h2,.kicker,caption{break-after:avoid}
  .cover{padding:12mm;break-inside:avoid}
  .cover.dense{grid-template-columns:1fr}
  .cover.dense .print-mark{display:none}
  .cover.dense .subtitle{max-width:none;font-size:18px;line-height:1.4}
  li,tr{break-inside:avoid}
  button,select{display:none!important}
}`;

const chapters = `
.contents,.chapter,.practice,.answers{margin-top:18px;background:var(--paper);padding:clamp(24px,7vw,90px);
  border-radius:18px;scroll-margin-top:24px}
.contents ol{list-style:none;padding:0;margin-top:2rem}
.contents a{display:flex;gap:1.5rem;align-items:baseline;text-decoration:none;color:inherit;border-top:1px solid var(--line);
  padding:1rem 0;font-weight:600}
.contents a:hover{text-decoration:underline;color:var(--accent)}
.contents .kicker{margin:0}
.chapter .prose{font:1.23rem/1.7 Georgia,serif}
.steps{margin-top:1.8rem;padding-left:2rem;border-top:1px solid var(--line)}
.steps li{padding:1rem 0 1rem .5rem;border-bottom:1px solid var(--line)}
.steps li::marker{color:var(--accent);font-weight:700}
@media print{
  .contents,.chapter,.practice,.answers{padding:0;background:none;margin:0;border-radius:0}
  .document .cover{min-height:220mm}
  .contents,.document .chapter,.practice,.answers{break-before:page}
  .lesson .chapter{margin-top:10mm}
  .chapter .prose{font-size:12.5pt;line-height:1.55}
  .steps li[hidden]{display:list-item!important}
}`;

const practice = `
.actions{display:flex;gap:1rem;align-items:center;flex-wrap:wrap}
.step-button{margin-top:1.25rem}
fieldset{border:0;padding:0;margin-block:2.5rem}
legend{max-width:100%;font-weight:600;font-size:1.15rem}
legend .kicker{display:block;margin:0 0 .4rem}
fieldset label{display:flex;align-items:center;gap:12px;cursor:pointer;border:1px solid var(--line);
  margin-top:10px;border-radius:10px;padding:12px}
fieldset label:has(:checked){border-color:var(--accent);background:var(--wash)}
input[type=radio]{flex:none;width:1.1rem;height:1.1rem}
.feedback{margin-top:1rem;border-left:4px solid var(--accent);padding-left:1rem}
.feedback[data-result=missed]{border-color:#b34815}
output{font-weight:700}
.answers{display:none}
@media screen and (prefers-reduced-motion:no-preference){
  .steps li:not(:first-child){animation:reveal .22s ease-out}
  @keyframes reveal{from{opacity:0;transform:translateY(-6px)}}
}
@media print{
  .answers{display:block}
  .answers ol{margin:2rem 0;padding-left:2rem}.answers li{padding:.75rem}
  fieldset{break-inside:avoid}
  .actions,.feedback{display:none}
}`;

const slides = `
main{max-width:1300px}
.deck{container-type:inline-size}
.slide .cover,.slide article{aspect-ratio:16 / 9;width:100%;padding:6cqw 7cqw}
.slide article{background:var(--paper);border-radius:18px;display:flex;flex-direction:column;
  justify-content:center;gap:3cqw;border-top:6px solid var(--accent)}
.slide-meta{display:flex;align-items:center;gap:1rem;justify-content:space-between;color:var(--accent);
  font-weight:700;border-bottom:1px solid var(--line);padding-bottom:.7rem}
.slide-meta .kicker{margin:0}
.slide-copy{display:grid;align-content:center;flex:1}
.slide h1,.slide h2{font-size:clamp(2.1rem,6.1cqw,5.4rem)}
.slide h1.compact,.slide h2.compact{font-size:clamp(1.85rem,4.35cqw,3.8rem)}
.slide-copy p{font-size:clamp(1.1rem,2.6cqw,2.1rem);line-height:1.45;white-space:normal}
.slide-copy p.compact{font-size:clamp(1.05rem,2cqw,1.7rem)}
details{margin:1rem 0;padding:1rem 1.5rem;background:var(--paper);border-radius:12px}
summary{color:var(--accent);font-weight:600;cursor:pointer}
#controls{display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;
  padding:1rem 0;background:var(--wash);gap:.5rem;position:sticky;bottom:0}
#position{color:var(--muted);font-variant-numeric:tabular-nums}
@media(max-width:540px){
  #controls button{font-size:.88rem;padding-inline:.65rem}
  #position{font-size:.86rem}
  .slide .cover,.slide article{min-height:58svh;aspect-ratio:auto;padding:22px}
}
@media print{
  @page{size:1280px 720px;margin:0}
  .slide[hidden]{display:block!important}
  .slide + .slide{break-before:page}
  #controls,details{display:none!important}
  .slide .cover,.slide article{height:719px;aspect-ratio:auto;border-radius:0;padding:54px 82px}
  .slide h1{font-size:64px}.slide .cover.dense h1{font-size:48px}.slide .cover.dense h1.compact{font-size:38px}
  .slide h2{font-size:70px}.slide h2.compact{font-size:44px}
  .slide-copy p{font-size:31px}.slide-copy p.compact{font-size:22px}
}`;

const chart = `
.dash-heading{margin:1rem 0 2rem}
.toolbar{display:flex;justify-content:flex-end;gap:1rem;flex-wrap:wrap;margin-bottom:1rem}
.toolbar label{display:flex;align-items:center;gap:10px;min-width:0}
select{background:var(--paper);color:var(--ink);border-color:var(--line);padding:7px;min-width:0}
.series{background:var(--paper);margin-bottom:1rem;padding:clamp(16px,5vw,54px);border-radius:18px}
dl{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1rem;padding:1.4rem 0;margin:1.5rem 0;
  border-block:1px solid var(--line)}
dd{font-size:clamp(1rem,3vw,2.1rem);font-weight:600;line-height:1.2}
small{font-size:.65em;color:var(--muted)}
.chart{display:block;width:100%;overflow:visible;color:var(--accent)}
.chart .axis{fill:var(--muted);font-size:18px}
.chart .zero{stroke:var(--muted)}
.chart .guide{stroke:var(--line);stroke-dasharray:6 4}
.chart .bars,.chart .lines{fill:currentColor}
.chart polyline{fill:none;stroke:currentColor;stroke-width:3;stroke-linejoin:round}
[data-chart=bar] .lines,[data-chart=line] .bars{display:none}
.point{fill:transparent;cursor:crosshair}
.point.active rect{fill:currentColor;opacity:.08}
.point.active circle{fill:var(--ink);stroke:var(--paper);stroke-width:2}
figcaption{margin-left:14.634%;display:flex;justify-content:space-between;gap:1rem;color:var(--muted)}
figcaption span:last-child{text-align:right}
figcaption.all-labels{gap:0}
figcaption.all-labels span{flex:1;min-width:0;text-align:center}
.inspect{display:flex;gap:1rem;align-items:center;flex-wrap:wrap;margin:1.4rem 0;padding:1rem;
  background:var(--wash);border-radius:10px}
.inspect input{flex:auto;min-width:4rem;max-width:100%;height:28px;cursor:pointer}
.inspect output{font-weight:700}
table{table-layout:fixed;width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
caption{text-align:left;padding:2rem 0 .75rem}
th,td{text-align:left;padding:10px 7px;border-bottom:1px solid var(--line)}
tr :last-child{text-align:right}
tr.active{background:var(--wash)}
@media(max-width:540px){
  dl{gap:.5rem}
  .chart .axis{font-size:23px}
  figcaption.all-labels{font-size:.76rem}
  dt{font-size:.68rem;letter-spacing:0;margin-bottom:.5rem}
  .toolbar{justify-content:flex-start}
  .inspect input{width:100%}
}
@media print{
  .toolbar,.inspect,.point{display:none!important}
  .series[hidden]{display:block!important}
  .series + .series{break-before:page}
  .series{padding:0;background:none}
  figure,dl{break-inside:avoid}
  tr.active{background:none}
}`;

/** Include only the requested output's styles. Theme names are a closed set of classes in the base sheet. */
export function appearance(kind) {
  return base + { lesson: chapters + practice, document: chapters, presentation: slides, dashboard: chart }[kind];
}
