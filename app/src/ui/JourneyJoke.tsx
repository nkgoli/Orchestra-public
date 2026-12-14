/** A local bit of entertainment for the activity strip. Never touches the project or its live updates. */
import { useEffect, useState } from "react";

const jokes = [
  "I only know 25 letters of the alphabet. I don’t know Y.",
  "I’m reading a book about gravity. I can’t put it down.",
  "I used to hate facial hair. Then it grew on me.",
  "My calendar’s nervous. Its days are numbered.",
  "My math book looks sad. It has too many problems.",
  "I told my suitcase we’re staying home. Now it has baggage.",
  "I ordered a chicken and an egg. I’ll let you know.",
  "I asked my dog what two minus two is. He said nothing.",
  "My ceiling fan keeps yelling, “Go, ceiling!”",
  "I tried to catch some fog. I mist.",
  "I wrote a song about a tortilla. It’s a wrap.",
  "My vacuum broke. Now it’s just collecting dust.",
  "I had a joke about paper. It was tearable.",
  "I bought a belt made of watches. What a waist of time.",
  "I gave my dead batteries away. Free of charge.",
  "Why did the bicycle fall over? It was two-tired.",
  "How does the moon cut its hair? Eclipse it.",
  "How do you throw a space party? You planet.",
  "What’s a cloud’s favorite outfit? Thunderwear.",
  "What do you call a sleeping bull? A bulldozer.",
  "Why do bees have sticky hair? They use honeycombs.",
  "What do you call a fish in a bow tie? Sofishticated.",
  "What’s a frog’s favorite drink? Croak-a-cola.",
  "Where do sheep go on vacation? The Baa-hamas.",
  "What’s a pirate’s favorite exercise? The plank.",
  "What do you call a bear with no teeth? A gummy bear.",
  "How do cows keep up with the news? The daily moos.",
  "Why did the duck buy lip balm? To put it on his bill.",
  "Why don’t eggs tell jokes? They’d crack each other up.",
  "What did one wall say to the other? Meet you at the corner.",
  "I tried to write with a broken pencil. Pointless.",
  "I got a job at a bakery. I kneaded the dough.",
  "I used to work at a bank, but I lost interest.",
  "I opened a restaurant on the moon. Great food, no atmosphere.",
  "I made a pencil with two erasers. It was a big mistake.",
  "The shovel was a groundbreaking invention.",
  "Velcro is such a rip-off.",
  "I know a joke about construction. I’m still working on it.",
  "I put my phone in airplane mode. It just sat there.",
  "I named my Wi-Fi Titanic. It’s syncing now.",
  "Why did the computer get glasses? To improve its web sight.",
  "My keyboard needs a vacation. It’s lost control.",
  "I asked my keyboard for space. It gave me a whole bar.",
  "Why was the developer broke? They’d used up all their cache.",
  "What’s a robot’s favorite snack? Microchips.",
  "Where do programmers swim? In the data lake.",
  "I asked the printer for a joke. It said, “I’m jammed.”",
  "My laptop loves music. It has a lot of gigs.",
  "Why was the web designer cold? Too many drafts.",
  "Why did the phone wear glasses? It lost its contacts.",
  "The scarecrow won an award. He was outstanding in his field.",
  "What did the ocean say to the beach? Nothing. It waved.",
  "How do you fix a cracked pumpkin? With a pumpkin patch.",
  "What kind of shoes do spies wear? Sneakers.",
  "How do trees get online? They log in.",
  "I used to play piano by ear. Now I use my hands.",
  "What’s a skeleton’s favorite instrument? The trom-bone.",
  "I started a band called 999 Megabytes. Still no gig.",
  "Why did the golfer pack two shirts? In case of a hole in one.",
  "I got hit by a can of soda. Luckily, it was a soft drink.",
];

function shuffleJokes() {
  const deck = [...jokes];
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j]!, deck[i]!];
  }
  return deck;
}

/** Keep the deck and pause choice across activity changes. Only visible work runs the timer. */
export function JourneyJoke({ active, animate }: { readonly active: boolean; readonly animate: boolean }) {
  const [deck] = useState(shuffleJokes);
  const [index, setIndex] = useState(0);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!active || paused) return;
    let timer: number | undefined;
    function refresh() {
      window.clearInterval(timer);
      if (!document.hidden) {
        timer = window.setInterval(() => setIndex(i => (i + 1) % deck.length), 12_000);
      }
    }
    refresh();
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, paused, deck]);

  if (!active) return null;
  const label = paused ? "Resume jokes" : "Pause jokes";
  return <div className="journey-joke" aria-live="off" data-motion={animate}>
    <svg aria-hidden="true" className="journey-joke__smile" width="18" height="18" viewBox="0 0 20 20">
      <path d="M7 7v1m6-1v1M5.5 11.5q4.5 6 9 0" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
    <span key={index}>{deck[index]}</span>
    <button type="button" aria-label={label} title={label} onClick={() => setPaused(p => !p)}>
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
        <path d={paused ? "M4 2l10 6-10 6z" : "M4 3h3v10H4zM9 3h3v10H9z"} />
      </svg>
    </button>
  </div>;
}
