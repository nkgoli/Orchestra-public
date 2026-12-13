/** Fixed artwork for the video renderer. Model input selects a scene, never markup or drawing instructions. */
const pines = [
  [126, 375, 1.45], [181, 364, .85], [153, 363, 1.15], [209, 361, .67],
  [384, 349, .92], [427, 364, 1.51], [464, 366, 1.11], [394, 369, 1.18],
].map(([x, y, scale]) =>
  `<g transform="translate(${x} ${y}) scale(${scale})">
    <path fill="#0b3342" d="M-3 0v-25h-24l15-25h-9l14-23h-8L0-104l15 31H7l14 23h-9l15 25H3V0Z"/>
    <path fill="#c4ebee" d="M0-106l13 28-14-9-13 11ZM-9-68l-12 18 22-14 17 9-10-13-8-5ZM-15-45l-12 20 26-13 22 5L9-44l-9-3Z"/>
  </g>`).join("");

const globe = `
  <defs>
    <radialGradient id="night" cx=".36" cy=".88" r=".94">
      <stop stop-color="#8edfd6"/><stop offset=".58" stop-color="#226576"/><stop offset="1" stop-color="#0a283f"/>
    </radialGradient>
    <linearGradient id="brass"><stop stop-color="#946045"/><stop offset=".19" stop-color="#fee2a9"/>
      <stop offset=".6" stop-color="#bb8351"/><stop offset=".82" stop-color="#ebc68e"/><stop offset="1" stop-color="#90613e"/>
    </linearGradient>
    <linearGradient id="wood"><stop stop-color="#231b24"/><stop offset=".23" stop-color="#824635"/>
      <stop offset=".58" stop-color="#54282a"/><stop offset="1" stop-color="#180f19"/>
    </linearGradient>
    <clipPath id="inside"><circle cx="280" cy="238" r="211"/></clipPath>
  </defs>
  <g clip-path="url(#inside)">
    <circle cx="280" cy="238" r="211" fill="url(#night)"/>
    <path fill="#fff3c7" d="M358 82a33 33 0 1 1-36 49 33 33 0 0 0 36-49"/>
    <path stroke="#fff3c7" stroke-width="3" stroke-linecap="round" d="M199 118h12m-6-6v12m86-49h9m-4-4v8m103 82h8m-4-4v8"/>
    <path fill="#769fb7" d="M55 296l111-104 52 38 59-69 120 100 52-50 66 79v86H55Z"/>
    <path fill="#ddf1fb" d="M111 244l55-52 52 38-47-10-25 11 1-10ZM211 238l66-77 79 66-51-18 3 12-35-23-18 22-2-9Z"/>
    <path fill="#225365" d="M50 250l107 21 82-33 101 46 125-64 68 59v121H50Z"/>
    <path fill="#a9d6e0" d="M42 301q91-5 224 26t250-29v162H42Z"/>
    ${pines}
    <path fill="#d5edf9" d="M47 335q119 35 233 10t225 0v113H47Z"/>
    <path fill="#592b29" d="M224 355v-54l41-40h69l34 44v50Z"/>
    <path fill="#b9513f" d="M224 355v-54l41-40 41 42v52Z"/>
    <path fill="#742d22" d="M325 291v-54h14v54Z"/>
    <path fill="#eafaff" d="M322 245v-11h20v11ZM205 309l52-57q5-5 13-5h62q5 0 8 6l42 56h-78l-39-42-42 42Z"/>
    <path fill="#ffc36b" d="M255 355v-34h20v34ZM259 296v-11h12v11ZM319 337v-20h13v20ZM342 337v-20h13v20Z"/>
    <path fill="#effaff" d="M50 365q89-24 222-7t241-21v129H50Z"/>
    <path fill="#98c6de" d="M50 404q107-41 223-21t243-5v78H50Z"/>
    <g id="specks" fill="white"></g>
    <path fill="none" stroke="#eaffff" stroke-linecap="round" d="M102 216a180 180 0 0 1 84-131" opacity=".5" stroke-width="9"/>
    <path fill="none" stroke="#eaffff" stroke-linecap="round" d="M107 153a192 192 0 0 1 163-106M475 227q4 43-16 84" opacity=".7" stroke-width="3"/>
  </g>
  <circle cx="280" cy="238" r="211" fill="none" stroke="#98d7df" stroke-width="3"/>
  <circle cx="280" cy="238" r="205" fill="none" stroke="#d5f0fb" opacity=".38"/>
  <path fill="url(#wood)" d="M162 414h236l42 72q12 16-11 20H131q-23-4-11-20Z"/>
  <rect x="148" y="411" width="264" height="16" rx="8" fill="url(#brass)"/>
  <path fill="url(#brass)" d="M152 432h256l3 5H149ZM126 476h308l4 7H122Z"/>
  <path fill="#f5cc95" d="M280 443l4 10 11 4-11 4-4 10-4-10-11-4 11-4Z"/>
`;

const vessel = `
  <defs>
    <linearGradient id="water" x1="0" y1="0" x2=".2" y2="1">
      <stop stop-color="#269eaa"/><stop offset=".56" stop-color="#0e5873"/><stop offset="1" stop-color="#0b3e56"/>
    </linearGradient>
  </defs>
  <path d="M102 55h356l-12 20v374q0 50-166 50t-166-50V75Z" stroke="#a2dadd" stroke-width="4" fill="#0c3549"/>
  <path fill="url(#water)" d="M122 158h316v284q0 48-158 48t-158-48Z"/>
  <ellipse cx="280" cy="158" rx="158" ry="37" fill="#53d9d1" stroke="#8eeee2" stroke-width="3"/>
  <ellipse cx="280" cy="444" rx="158" ry="46" fill="#08354a" opacity=".5"/>
  <g id="specks" fill="#ffe39f"></g>
  <path fill="none" stroke="#d3fbff" opacity=".85" stroke-width="4" d="M446 207h-44m44 26h-20m20 26h-20m20 26h-44m44 26h-20m20 26h-20m20 26h-44"/>
  <path fill="none" stroke="#eaffff" opacity=".35" stroke-width="11" stroke-linecap="round" d="M146 98v302"/>
  <ellipse cx="280" cy="55" rx="178" ry="36" fill="#164359" stroke="#b4ecf6" stroke-width="4"/>
`;

/** Return built-in vector artwork for a supported particle scene, or no decoration for the process timeline. */
export function illustration(visual) {
  const art = visual === "snow-globe" ? globe : visual === "particles" ? vessel : "";
  if (!art) return "";
  return `<svg class="experiment" viewBox="0 0 560 560" aria-hidden="true">
    <ellipse cx="280" cy="509" rx="194" ry="16" fill="#041221" opacity=".5"/>
    <g id="vessel">${art}</g>
  </svg>`;
}

/**
 * Attach process or particle motion inside Chromium, where this function runs in isolation.
 * Derive poses from the frame clock so seeking, re-rendering and joining scenes give identical frames.
 */
export function prepareMotion({ visual, motion }) {
  if (visual === "process") {
    const steps = Array.from(document.querySelectorAll("li"));
    window.__drawIllustration = time => {
      const current = Math.min(Math.floor(time * steps.length), steps.length - 1);
      steps.forEach((step, index) => {
        step.classList.toggle("current", index === current);
        step.classList.toggle("visited", index < current);
      });
    };
    return;
  }
  const snow = visual === "snow-globe";
  const vessel = document.getElementById("vessel");
  const specks = document.getElementById("specks");
  let seed = 129;
  const random = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const points = Array.from({ length: snow ? 126 : 80 }, () => {
    const node = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    const size = random();
    node.setAttribute("r", (snow ? 1.5 : 3) + size * 2.4);
    node.setAttribute("opacity", .63 + .37 * random());
    specks.appendChild(node);
    const angle = random() * 2 * Math.PI, radius = Math.sqrt(random()) * 192;
    return {
      // Smaller grains settle more slowly and travel farther in the current.
      node, phase: angle, drift: .3 + .55 * (1 - size) + .15 * random(),
      x: snow ? Math.cos(angle) * radius : random() * 260 - 130,
      y: snow ? 210 + Math.sin(angle) * radius * .84 : 185 + random() * 239,
      homeX: (random() - .5) * 246, homeY: (snow ? 374 : 430) + random() * 23,
    };
  });
  const unit = value => Math.max(0, Math.min(1, value));
  window.__drawIllustration = time => {
    const cycle = motion === "cycle";
    const stirring = motion === "stir" || (cycle && time < .42);
    const t = cycle ? (stirring ? unit((time - .06) / .36) : unit((time - .42) / .52)) : motion === "rest" ? 1 : time;
    const shake = stirring ? Math.sin(t * Math.PI) * Math.sin(t * Math.PI * 6) : 0;
    vessel.setAttribute("transform", "rotate(" + (snow ? 6 : 2) * shake + " 280 270)");
    for (const p of points) {
      // A brief lift disperses the flakes. The return trip accelerates under gravity and approaches
      // a terminal speed in the liquid. Each particle reaches its own landing point at a different time.
      const u = stirring ? unit((t - .13 * p.drift) / .83) : unit(t / (.62 + .38 * p.drift));
      const lift = stirring ? u * u * (3 - 2 * u) : 1 - (u + .1 * Math.expm1(-10 * u)) / (1 + .1 * Math.expm1(-10));
      const swirl = Math.sin(u * Math.PI) * p.drift;
      const angle = p.phase + u * Math.PI * (stirring ? 3 : 1.5);
      let x = p.homeX + (p.x - p.homeX) * lift + (stirring ? 90 : 24) * swirl * Math.sin(angle);
      let y = p.homeY + (p.y - p.homeY) * lift + (stirring ? 54 * swirl * Math.cos(angle) : 0);
      if (snow) {
        const scale = Math.min(1, 204 / Math.hypot(x, y - 238));
        x *= scale;
        y = 238 + (y - 238) * scale;
      } else {
        x = Math.min(148, Math.max(-148, x));
        y = Math.min(451, Math.max(168, y));
      }
      p.node.setAttribute("cx", 280 + x);
      p.node.setAttribute("cy", y);
    }
  };
}
