/** Fixed, self-contained progressive enhancements. Layout embeds their source unchanged in a script whose hash is pinned. */

/** Reveal lesson steps and grade a local practice quiz in memory. Resetting the form discards the answers. */
export function lessonControls() {
  for (const button of document.querySelectorAll(".step-button")) {
    const steps = document.getElementById(button.getAttribute("aria-controls"));
    if (steps.children.length < 2) continue;
    steps.setAttribute("aria-live", "polite");
    let visible = 1;
    function showSteps() {
      [...steps.children].forEach((item, i) => { item.hidden = i >= visible; });
      button.textContent = visible < steps.children.length ? "Show step " + (visible + 1) : "Start steps over";
    }
    showSteps();
    button.hidden = false;
    button.addEventListener("click", () => {
      visible = visible < steps.children.length ? visible + 1 : 1;
      showSteps();
    });
  }
  const quiz = document.getElementById("quiz");
  const questions = quiz.querySelectorAll("fieldset");
  const score = document.getElementById("score");
  const check = quiz.querySelector('[type="submit"]');
  const retry = quiz.querySelector('[type="reset"]');
  quiz.addEventListener("submit", event => {
    event.preventDefault();
    let correct = 0;
    for (const field of questions) {
      const feedback = field.querySelector(".feedback");
      const inputs = field.querySelectorAll("input");
      const answer = inputs[Number(feedback.dataset.answer)];
      if (answer.checked) correct += 1;
      feedback.dataset.result = answer.checked ? "correct" : "missed";
      feedback.querySelector("strong").textContent = answer.checked ? "Correct" : "Answer — " + answer.labels[0].textContent.trim();
      feedback.hidden = false;
      for (const input of inputs) input.disabled = true;
    }
    score.textContent = correct + " of " + questions.length + " correct";
    check.hidden = true;
    retry.hidden = false;
    retry.focus({ preventScroll: true });
  });
  quiz.addEventListener("reset", () => {
    for (const feedback of quiz.querySelectorAll(".feedback")) feedback.hidden = true;
    for (const input of quiz.querySelectorAll("input")) input.disabled = false;
    score.textContent = "";
    check.hidden = false;
    retry.hidden = true;
    quiz.querySelector("input").focus();
  });
}

/** Wire keyboard and button controls without changing the URL or sending slide content anywhere. */
export function slideControls() {
  const slides = document.querySelectorAll(".slide");
  const position = document.getElementById("position");
  const previous = document.getElementById("prev");
  const next = document.getElementById("next");
  const last = slides.length - 1;
  let index = 0;
  function show(target) {
    index = Math.max(0, Math.min(target, last));
    slides.forEach((slide, i) => { slide.hidden = i !== index; });
    previous.disabled = index === 0;
    next.disabled = index === last;
    position.textContent = "Slide " + (index + 1) + " of " + slides.length;
    window.scrollTo(0, 0);
  }
  previous.addEventListener("click", () => show(index - 1));
  next.addEventListener("click", () => show(index + 1));
  document.addEventListener("keydown", event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    const destinations = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: last };
    if (!Object.hasOwn(destinations, event.key)) return;
    event.preventDefault();
    show(destinations[event.key]);
  });
  document.getElementById("controls").hidden = false;
  show(0);
}
