/** Fixed, offline playthroughs for supported visible controls. Only feature verdicts leave this module.
 * Never evaluate expressions, selectors or scripts supplied by a project or treat its self-reports as evidence. */
const features = {
  quiz: ["quiz-feedback", "quiz-score", "quiz-retry"],
  dog: ["dog-movement", "dog-collect", "dog-replay"],
};

// Runs in the disposable page. Names identify candidates, never the success of an action.
// Collect document coordinates so scrolling a control into view cannot simulate a moving character.
function observe(scenario) {
  const elements = document.querySelectorAll("body *");
  const controls = [], pieces = [], lines = new Map();
  const player = /\b(?:dog|doggy|doggo|puppy|pup|player)\b|🐕|🐶/iu;
  const pickup = /\b(?:treat|snack|biscuit|bone|cookie|collectible)\b|🦴|🍪/iu;
  const compact = value => (typeof value === "string" ? value : "").trim().replace(/\s+/gu, " ").slice(0, 160);
  const box = el => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.left >= innerWidth || r.bottom + scrollY <= 0 ||
        !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return;
    return { x: r.left + r.width / 2 + scrollX, y: r.top + r.height / 2 + scrollY };
  };
  const buttons = 'button,[role=button],[role=radio],[role=option],input[type=button],input[type=submit],input[type=radio]';
  for (let index = 0; index < Math.min(elements.length, 1800); index++) {
    const el = elements[index];
    const center = box(el);
    if (!center || el.closest("a[href],[inert]")) continue;
    const label = compact(el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title"));
    const field = el.matches('input[type=number],input[inputmode=numeric],input[inputmode=decimal]') ||
      el.matches('input:not([type]),input[type=text]') && /\b(?:answer|result)\b/iu.test(label + " " + el.placeholder);
    const action = field || el.matches(buttons);
    if (action) {
      const text = compact(el.innerText || el.labels?.[0]?.innerText || (field ? "" : el.value) || label);
      if (!/\b(?:pay|send|publish|download|upload|delete|remove|subscribe|sign|log|purchase|share)\b/iu.test(label + " " + text)) {
        controls.push({ index, text, label, field, filled: field && el.value !== "",
          enabled: !el.matches(":disabled,[aria-disabled=true],[readonly]"),
          selected: el.matches(":checked,[aria-selected=true],[aria-checked=true],[aria-pressed=true],.selected") });
      }
    }
    // Keep nearby inline spans together (e.g. score numerator and denominator).
    if (!el.closest(buttons)) {
      for (const node of el.childNodes) {
        if (node.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) continue;
        let group = el;
        while (group.parentElement && getComputedStyle(group).display === "inline") group = group.parentElement;
        // Parents are visited before their children. Keep each visible piece until
        // we can read e.g. "<b>0</b> <span>/</span> 3" in document order.
        if (!lines.has(group) && lines.size < 100) lines.set(group, []);
        const parts = lines.get(group);
        if (parts && parts.length < 160) parts.push(node);
      }
    }
    if (scenario !== "dog" || el.matches("h1,h2,h3,p,main,header,footer,[role=status],canvas,[role=application]") ||
        el.closest('[role=status],header,footer,[hidden],defs,symbol,clipPath,mask,pattern') ||
        el.matches(":disabled,[aria-disabled=true]")) continue;
    // A named SVG board is not itself the player. Only rendered instances count,
    // never their definitions or an entire collection as a single game piece.
    if (el instanceof SVGSVGElement && el.querySelector("use ~ use")) continue;
    const words = value => value.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/[_\d-]/gu, " ");
    let shape = "", group = "";
    if (el instanceof SVGUseElement) {
      const ref = el.href.baseVal;
      if (!ref.startsWith("#")) continue;
      const source = document.getElementById(ref.slice(1));
      if (!(source instanceof SVGElement) || source.ownerSVGElement !== el.ownerSVGElement) continue;
      shape = compact(source.id);
      const parent = el.parentElement;
      if (parent instanceof SVGGElement)
        group = words([parent.id, parent.getAttribute("class"), parent.getAttribute("aria-label")].join(" "));
    }
    const identity = words([el.id, el.getAttribute("class"), shape, !el.children.length ? compact(el.textContent) : ""].join(" "));
    const name = words(label) + " " + identity;
    // A destination button can say "Lead puppy to treat". Its own sprite must
    // identify the pickup unambiguously. Keep checking the full label for exclusions.
    const isPickupButton = action && pickup.test(identity) && !player.test(identity);
    const dog = player.test(name) && !isPickupButton;
    const treat = pickup.test(name) ||
      /\b(?:treats|snacks|biscuits|bones|cookies|collectibles)\b/iu.test(group);
    if (dog === treat || /\b(?:score|counter|collected|found|done|hud|count|badge|board|game)\b/iu.test(name) ||
        /\b(?:pay|publish|send|delete|download|buy|remove|submit|share)\b/iu.test(label)) continue;
    // Exclude decorative subparts, captions and duplicate nested labels.
    if (pieces.length >= 32 || pieces.some(p => elements[p.index].contains(el))) continue;
    // Decorative award icons can reuse the pickup artwork. Keep them as
    // candidates until the final counter, win text and reset control agree.
    const badge = treat && el instanceof SVGSVGElement && el.matches('[aria-hidden="true"]') &&
      /\bicon\b/iu.test(identity) && !el.closest(buttons + ",[tabindex]") && !el.querySelector(buttons + ",[tabindex]");
    pieces.push({ ...center, index, dog, badge });
  }
  const result = { controls, lines: [...lines.values()].map(parts => compact(parts
    .sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    .map(node => compact(node.textContent)).join(" "))) };
  if (scenario === "dog") {
    const dogs = pieces.filter(p => p.dog);
    if (dogs.length === 1) result.dog = dogs[0];
    result.treats = pieces.filter(p => !p.dog);
    // SVG pieces and sprites often delegate pointer input to the board.
    for (const treat of result.treats) {
      const sprite = elements[treat.index];
      if (getComputedStyle(sprite).pointerEvents !== "none") continue;
      let parent = sprite.parentElement;
      while (parent && parent !== document.body && getComputedStyle(parent).pointerEvents === "none") parent = parent.parentElement;
      if (!parent || parent === document.body || !box(parent)) continue;
      const bounds = parent.getBoundingClientRect();
      const x = treat.x - scrollX - bounds.left - parent.clientLeft;
      const y = treat.y - scrollY - bounds.top - parent.clientTop;
      if (x >= 0 && y >= 0 && x < bounds.width && y < bounds.height) {
        treat.index = Array.prototype.indexOf.call(elements, parent);
        treat.position = { x, y };
      }
    }
  }
  return result;
}

const unique = list => list.length === 1 ? list[0] : undefined;
const button = (state, pattern) => unique(state.controls.filter(c => !c.field && c.enabled &&
  (pattern.test(c.text) || pattern.test(c.label))));
const replay = state => button(state, /\b(?:retry|restart|replay|(?:play|try|walk|start) again|start over|reset|new (?:quiz|game))\b/iu);
const start = state => button(state, /^(?:let.s )?(?:begin|start|play)(?: (?:the )?(?:game|quiz|practice|walk|now))?[!. →]*$/iu);

function count(state, quizResult = false) {
  // A standalone completion indicator tracks questions attempted, not answers correct.
  // Keep conflicting scores ambiguous, and never accept progress alone as a result.
  const lines = quizResult ? state.lines.filter(line =>
    !/^\d+\s*(?:\/|of)\s*3\s+(?:questions?\s+)?(?:completed?|answered)[.!]?$/iu.test(line)) : state.lines;
  const text = lines.join(" ").replace(/\b(?:q|question|step)\s*\d+\s*(?:\/|of)\s*3\b/giu, "");
  const all = text.matchAll(/\b(\d+)\s*(?:\/|(?:out )?of)\s*3\b/giu);
  const counts = new Set(Array.from(all, match => Number(match[1])));
  if (!counts.size) {
    const named = /\b(?:score|treats|bones|biscuits)\s*:?\s*(\d+)\b(?!\s*(?:\/|(?:out )?of|\.\d|%))/iu.exec(text);
    if (named) counts.add(Number(named[1]));
  }
  return unique([...counts]);
}

/** Solve one unambiguous, displayed binary expression independently of the app. */
function question(state) {
  const expressions = [];
  for (const line of state.lines) {
    const text = line.replace(/[−–]/gu, "-").replace(/\b(?:question|q|score|progress)\s*:?\s*\d+\s*(?:\/|of)\s*3\b/giu, "");
    const found = /(?<![\d.])(-?\d{1,5}(?:\.\d+)?)\s*([+×x*/÷-])\s*(-?\d{1,5}(?:\.\d+)?)(?![\d.])/iu.exec(text);
    if (!found || /[+\d×*/÷-]/u.test(text.slice(found.index + found[0].length)) ||
        /^\s*[0-3]\s*\/\s*3\s*$/u.test(text)) continue;
    const [, left, op, right] = found;
    const a = Number(left), b = Number(right);
    const answer = op === "+" ? a + b : op === "-" ? a - b : /[÷/]/u.test(op) ? a / b : a * b;
    if (Number.isFinite(answer)) expressions.push({ key: left + op + right, answer });
  }
  const expression = unique(expressions);
  if (!expression) return;
  const choices = state.controls.filter(c => c.enabled && !c.field).flatMap(c => {
    const n = /^(?:[A-F][.):]?\s*|answer\s*)?(-?\d{1,9}(?:\.\d+)?)$/iu.exec(c.text.replace(/−/gu, "-"));
    return n ? [{ ...c, value: Number(n[1]) }] : [];
  });
  const field = unique(state.controls.filter(c => c.field && c.enabled));
  if (choices.length < 2 && !field) return;
  return { ...expression, choices, field };
}

function feedback(state, before) {
  // Instructional copy such as "Choose the correct answer" isn't feedback.
  const text = state.lines.filter(line => !before?.lines.includes(line) &&
    !/\b(?:choose|pick|select|find|enter|tap|click) (?:the |a )?(?:right|correct) answer\b/iu.test(line)).join(" ");
  // A newly revealed numeric correction can distinguish a wrong response. Check
  // the displayed answer against our calculation, never the page's answer key.
  const corrections = state.lines.filter(line => !before?.lines.includes(line)).flatMap(line => {
    const match = /^(?:the )?(?:correct )?answer is\s+(-?\d{1,9}(?:\.\d+)?)(?:[.!]\s+(.+))?[.!]?$/iu.exec(line.replace(/[−–]/gu, "-"));
    if (!match) return [];
    if (!match[2]) return [Number(match[1])];
    // Some quizzes append the worked equation on the same line. Verify both
    // the original operands and both results. Never ignore arbitrary suffixes.
    const worked = /^(-?\d{1,5}(?:\.\d+)?\s*[+×x*/÷-]\s*-?\d{1,5}(?:\.\d+)?)\s*=\s*(-?\d{1,9}(?:\.\d+)?)[.!]?$/iu.exec(match[2]);
    if (!worked) return [];
    if (!before || worked[1].replace(/\s/gu, "") !== question(before)?.key) return [Infinity];
    return [Number(match[1]), Number(worked[2])];
  });
  if (before && corrections.length) {
    const expected = question(before)?.answer;
    if (expected === undefined || corrections.some(value => Math.abs(value - expected) >= 1e-8)) return "invalid";
    // Repeating the same answer reveal for a right response is not positive feedback.
    if (!/\b(?:correct(?!\s+answer)|that.s right|well done|great job|nice work|you got it|excellent|perfect|yes)\b|✅/iu.test(text)) return "wrong";
  }
  if (/\b(?:incorrect|wrong|not quite|not (?:right|correct)|almost|oops|try again|better luck)\b|❌/iu.test(text)) return "wrong";
  if (/\b(?:correct(?!\s+answer)|right answer|that.s right|well done|great job|nice work|you got it|excellent|perfect|yes)\b|✅/iu.test(text)) return "right";
}

async function quizFlow(io, initial, verdict) {
  let state = initial;
  if (!question(state) && start(state)) {
    await io.press(start(state));
    state = await io.until(question);
  }
  const original = question(state);
  if (!original) return;
  verdict.fill("inconclusive");
  // A deliberately wrong answer distinguishes feedback from unconditional praise.
  // A different perfect run after retry rules out a static result and retained points.
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < 3; i++) {
      const before = question(state), previous = state;
      if (!before || feedback(state)) return;
      const correct = round === 1 || i !== 1;
      if (before.field) {
        await io.fill(before.field, String(before.answer + (correct ? 0 : 1)));
      } else {
        const matches = before.choices.filter(c => Math.abs(c.value - before.answer) < 1e-8);
        if (!unique(matches)) return;
        const choice = correct ? matches[0] : before.choices.find(c => c !== matches[0]);
        if (!choice) return;
        await io.press(choice);
      }
      state = await io.read();
      const check = button(state, /^(?:check|submit|confirm|grade)(?: (?:my )?answer)?[!. →]*$/iu);
      if (!feedback(state, previous) && check) await io.press(check);
      state = await io.until(s => feedback(s, previous), 1000);
      const observed = feedback(state, previous);
      if (observed && observed !== (correct ? "right" : "wrong")) verdict[0] = "failed";
      if (!observed) return;
      if (i === 2 && round === 0 && verdict[0] !== "failed") verdict[0] = "passed";
      const advance = button(state, /\b(?:next|continue|finish|done|results?|score|complete)\b/iu);
      if (advance) await io.press(advance);
      if (i < 2) {
        state = await io.until(s => {
          const next = question(s);
          return !feedback(s) && next && next.key !== before.key;
        }, 1250);
        if (!question(state) || question(state).key === before.key) return;
      }
    }
    state = await io.until(s => !question(s) && count(s, true) !== undefined && replay(s), 1350);
    if (question(state)) return;
    const score = count(state, true);
    if (score === undefined || (!replay(state) && !/\b(?:results?|score|finished|complete)\b/iu.test(state.lines.join(" ")))) return;
    if (score !== (round ? 3 : 2)) verdict[1] = "failed";
    if (round === 1) {
      if (verdict[1] !== "failed") verdict[1] = "passed";
      return;
    }
    const retry = replay(state);
    if (!retry) return;
    await io.press(retry);
    state = await io.until(s => question(s) && !feedback(s), 1200);
    const restarted = question(state);
    if (!restarted || feedback(state) || restarted.field?.filled || restarted.choices.some(c => c.selected) ||
        restarted.key !== original.key && !/\b(?:question|q)\s*1\s*(?:of|\/)\s*3\b/iu.test(state.lines.join(" "))) {
      verdict[2] = "failed";
      return;
    }
    verdict[2] = "passed";
  }
}

const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const finishText = /\b(?:won|win|you did it|complete|completed|all (?:3|three) (?:treats|biscuits|bones)|great job)\b/iu;

async function dogFlow(io, initial, verdict) {
  let state = initial;
  if (state.treats.length !== 3 && start(state)) {
    await io.press(start(state));
    state = await io.until(s => s.treats.length === 3);
  }
  if (state.treats.length !== 3) return;
  const counter = count(state);
  if (counter !== undefined && counter !== 0) return;
  verdict.fill("inconclusive");
  const origin = state.dog, pickups = state.treats.slice(), hadReplay = Boolean(replay(state));
  // A persistent instruction such as "Collect all three treats" does not
  // establish a win and must not disqualify a correctly reset board.
  const directions = new Set(state.lines);
  const finished = view => view.lines.some(line => !directions.has(line) && finishText.test(line));
  await io.wait(120);
  state = await io.read();
  if (state.treats.length !== 3 || counter !== count(state) ||
      (origin && (!state.dog || distance(origin, state.dog) > 6))) return;
  let moved = 0;
  for (let step = 1; step <= 3; step++) {
    const dog = state.dog;
    // Approach nearby pieces first so crossing an intervening piece cannot score two at once.
    const target = dog ? state.treats.sort((a, b) => distance(dog, a) - distance(dog, b))[0] : state.treats[0];
    let followed = false;
    await io.press(target);
    const collected = s => {
      // A result card can show decorative copies of the collected items.
      // Never discount a live control, the original sprite or a remaining
      // pickup at any starting location, even if the page claims a win.
      if (step === 3 && s.treats.length && counter === 0 && count(s) === 3 && finished(s) && replay(s))
        return s.treats.every(p => p.badge && pickups.every(q => q.index !== p.index && distance(p,q) > 4));
      return s.treats.length === 3 - step && s.treats.every(p => distance(p, target) > 4) &&
        (counter === undefined || count(s) === step || (step === 3 && count(s) === undefined && finished(s)));
    };
    state = await io.until(s => {
      if (dog && s.dog && distance(dog, s.dog) >= 8 && distance(s.dog, target) < distance(dog, target) * 0.6) followed = true;
      return collected(s) && (step < 3 || finished(s) || replay(s));
    }, 3150);
    if (followed) moved++;
    if (moved >= 2) verdict[0] = "passed";
    if (!collected(state)) {
      if (dog && state.dog && !moved) verdict[0] = "failed";
      verdict[1] = "failed";
      return;
    }
  }
  if (origin && !moved) verdict[0] = "failed";
  if (!finished(state) && (hadReplay || !replay(state))) return;
  verdict[1] = "passed";
  if (!replay(state)) return;
  await io.press(replay(state));
  const reset = s => s.treats.length === 3 && count(s) === counter && !finished(s) &&
    (!origin || Boolean(s.dog)) && (hadReplay || !replay(s));
  verdict[2] = reset(await io.until(reset, 1250)) ? "passed" : "failed";
}

/**
 * Exercise a fresh, isolated Playwright page using actual clicks or phone taps.
 * Return only known feature IDs and outcomes. A closed page, timeout or unrecognized
 * layout cannot certify a step. The caller owns the page and disposes it after probing.
 */
export async function probeFlow(page, scenario, width) {
  if (scenario !== "quiz" && scenario !== "dog") return [];
  const verdict = features[scenario].map(() => "unsupported");
  const end = performance.now() + 13_500;
  let expired = false, timer;
  const budget = () => {
    if (expired || performance.now() >= end) throw new Error("FLOW_TIMEOUT");
    return Math.max(1, Math.min(800, Math.floor(end - performance.now())));
  };
  const read = () => {
    budget();
    return page.evaluate(observe, scenario);
  };
  const wait = ms => page.waitForTimeout(Math.min(ms, budget()));
  const control = item => {
    if (!Number.isSafeInteger(item.index) || item.index < 0 || item.index >= 1800) throw new Error("FLOW_TARGET");
    return page.locator("body *").nth(item.index);
  };
  const io = {
    read, wait,
    async until(match, ms = 1000) {
      const until = performance.now() + ms;
      for (;;) {
        const state = await read();
        if (match(state) || performance.now() >= until) return state;
        await wait(65);
      }
    },
    async press(item) {
      const options = { timeout: budget(), ...(item.position && { position: item.position }) };
      if (width === 390) await control(item).tap(options);
      else await control(item).click(options);
    },
    async fill(item, text) {
      await io.press(item);
      await control(item).fill(text, { timeout: budget() });
    },
  };
  try {
    const flow = scenario === "quiz" ? quizFlow : dogFlow;
    await Promise.race([
      read().then(initial => flow(io, initial, verdict)),
      new Promise(resolve => { timer = setTimeout(resolve, 13_500); }),
    ]);
  } catch { /* Unavailable input or an obstructed control is inconclusive. Never force a click. */ }
  finally { expired = true; clearTimeout(timer); }
  return features[scenario].map((id, i) => ({ id, status: verdict[i] }));
}
