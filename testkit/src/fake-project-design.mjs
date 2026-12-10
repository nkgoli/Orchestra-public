/**
 * Deterministic design fixtures (ADR-360): a game's title screen and in-game HUD on dark tokens, an
 * app's sign-in screen on a phone, and a settings screen that uses every control. Each is written as
 * the Agent would send it, with some defaults spelled out that canonical form omits. ADR-389: a shop's
 * dashboard drawn as a wireframe and a checkout flow on a phone use the grown catalog and link screens; stage B's storefront shares
 * components between screens and shows the project's own pictures. ADR-403: a roaster's landing page in a full, expressive look.
 */

/** Design documents for domain, service, tool, route and view tests. */
export class FakeProjectDesignFactory {
  /** A dungeon crawler's title screen and HUD, on the game's own dark look. */
  gameScreens(overrides = {}) {
    return {
      title: "Emberfall screens",
      summary: "The title screen and the in-game HUD.",
      tokens: { colors: { primary: "#F97316", background: "#0B1020", surface: "#151B2E", text: "#F8FAFC", muted: "#94A3B8" }, font: "rounded", radius: 12 },
      screens: [
        { id: "title", title: "Title screen", content: [
          { type: "Stack", props: { id: "title-stack", direction: "column", gap: 4, padding: 12, align: "center", content: [
            { type: "Heading", props: { id: "game-name", text: "Emberfall", level: 1, align: "center", color: "primary" } },
            { type: "Text", props: { id: "tagline", text: "A cozy dungeon for short evenings.", align: "center", color: "muted" } },
            { type: "Button", props: { id: "play", label: "Play", variant: "primary", size: "large" } },
            { type: "Button", props: { id: "settings", label: "Settings", variant: "quiet" } },
          ] } },
        ] },
        { id: "hud", title: "In-game HUD", content: [
          { type: "Stack", props: { id: "hud-bar", direction: "row", justify: "between", padding: 3, background: "surface", content: [
            { type: "Stat", props: { id: "score", label: "Score", value: "1,200" } },
            { type: "Progress", props: { id: "health", label: "Health", value: 72, color: "danger" } },
            { type: "Badge", props: { id: "floor", text: "Floor 3", tone: "info" } },
          ] } },
          { type: "Image", props: { id: "map", alt: "The dungeon floor, seen from above", ratio: "16:9" } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /** An app's sign-in screen on a phone, with the default tokens. */
  signIn(overrides = {}) {
    return {
      title: "Sign in",
      screens: [
        { id: "sign-in", title: "Sign in", device: "phone", content: [
          { type: "NavBar", props: { id: "nav", title: "Ledger", items: ["Help"] } },
          { type: "Card", props: { id: "form", padding: 6, elevated: true, content: [
            { type: "Heading", props: { id: "welcome", text: "Welcome back", level: 2 } },
            { type: "Input", props: { id: "email", label: "Email", placeholder: "you@example.com", kind: "email" } },
            { type: "Input", props: { id: "password", label: "Password", kind: "password" } },
            { type: "Toggle", props: { id: "remember", label: "Remember me", kind: "checkbox" } },
            { type: "Button", props: { id: "submit", label: "Sign in", fullWidth: true } },
          ] } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /** A settings screen with tabs, a grid of cards, a select, a list and the remaining blocks. */
  settings(overrides = {}) {
    return {
      title: "Settings",
      screens: [
        { id: "settings", title: "Settings", device: "tablet", content: [
          { type: "Tabs", props: { id: "sections", items: ["General", "Sound", "Account"], active: "Sound" } },
          { type: "Grid", props: { id: "cards", columns: 2, gap: 3, content: [
            { type: "Card", props: { id: "volume", content: [
              { type: "Select", props: { id: "quality", label: "Quality", options: ["Low", "High"], value: "High" } },
              { type: "Toggle", props: { id: "music", label: "Music", on: true } },
            ] } },
            { type: "Card", props: { id: "devices", background: "background", content: [
              { type: "List", props: { id: "outputs", items: [{ title: "Speakers", detail: "Built in" }, { title: "Headphones" }], dividers: false } },
            ] } },
          ] } },
          { type: "Divider", props: { id: "rule" } },
          { type: "Spacer", props: { id: "gap", size: 6 } },
          { type: "Text", props: { id: "note", text: "Changes apply at once.\nSome need a restart.", size: "small", weight: "medium" } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /** ADR-389: a shop's admin dashboard and orders, drawn as a wireframe, with side navigation, a chart, a table and links between the two. */
  dashboard(overrides = {}) {
    return {
      title: "Shop admin",
      summary: "The overview and the orders list.",
      wireframe: true,
      screens: [
        { id: "overview", title: "Overview", content: [
          { type: "NavBar", props: { id: "top", title: "Shop admin", items: ["Overview", "Orders"], active: "Overview",
            links: [{ item: "Orders", goesTo: "orders" }] } },
          { type: "Stack", props: { id: "body", direction: "row", gap: 0, content: [
            { type: "Sidebar", props: { id: "side", width: "narrow", content: [
              { type: "Avatar", props: { id: "me", name: "Ada Lovelace", size: "small" } },
              { type: "Link", props: { id: "to-orders", text: "Orders", goesTo: "orders" } },
              { type: "Icon", props: { id: "help", name: "help", size: "small", color: "muted" } },
            ] } },
            { type: "Stack", props: { id: "main", padding: 6, gap: 4, content: [
              { type: "Alert", props: { id: "stock", tone: "warning", title: "Low stock", text: "Three products have fewer than five left." } },
              { type: "Grid", props: { id: "stats", columns: 2, content: [
                { type: "Card", props: { id: "sales", goesTo: "orders", content: [{ type: "Stat", props: { id: "revenue", label: "Revenue", value: "$12,400" } }] } },
                { type: "Card", props: { id: "visits", content: [{ type: "Stat", props: { id: "visitors", label: "Visitors", value: "3,210" } }] } },
              ] } },
              { type: "Chart", props: { id: "weekly", kind: "line", title: "Sales this week", values: [30, 45, 40, 60, 75, 70, 90],
                labels: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] } },
            ] } },
          ] } },
        ] },
        { id: "orders", title: "Orders", content: [
          { type: "Breadcrumbs", props: { id: "trail", items: ["Overview", "Orders"], links: [{ item: "Overview", goesTo: "overview" }] } },
          { type: "Table", props: { id: "list", columns: ["Order", "Customer", "Total"], striped: true,
            rows: [["#1042", "Grace Hopper", "$120"], ["#1043", "Alan Turing", ""], ["#1044", "", ""]] } },
          { type: "Pagination", props: { id: "pages", pages: 12, current: 2 } },
          { type: "Button", props: { id: "export", label: "Export", variant: "secondary", icon: "download" } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /** ADR-389: a checkout flow on a phone: the cart, payment in a form with a confirmation dialog, and the receipt, each linked to the next. */
  checkout(overrides = {}) {
    return {
      title: "Checkout",
      screens: [
        { id: "cart", title: "Cart", device: "phone", content: [
          { type: "Steps", props: { id: "progress", items: ["Cart", "Pay", "Done"], current: "Cart" } },
          { type: "List", props: { id: "items", items: [{ title: "Coffee beans", detail: "$18", goesTo: "pay" }, { title: "Filters", detail: "$4" }] } },
          { type: "Button", props: { id: "next", label: "Pay now", fullWidth: true, icon: "cart", goesTo: "pay" } },
        ] },
        { id: "pay", title: "Pay", device: "phone", content: [
          { type: "Form", props: { id: "payment", title: "Payment", submit: "Pay $22", cancel: "Back", goesTo: "done", content: [
            { type: "Radio", props: { id: "method", label: "Pay with", options: ["Card", "Bank transfer"], value: "Card", direction: "row" } },
            { type: "Slider", props: { id: "tip", label: "Tip", value: 15 } },
          ] } },
          { type: "Accordion", props: { id: "details", items: [{ title: "Order details", detail: "Two items, delivered Friday" }, { title: "Returns" }], open: 0 } },
          { type: "Modal", props: { id: "confirm", title: "Confirm payment", size: "small", content: [
            { type: "Text", props: { id: "confirm-text", text: "Pay $22 with your card?" } },
          ] } },
        ] },
        { id: "done", title: "Done", device: "phone", content: [
          { type: "Tabs", props: { id: "after", items: ["Receipt", "Track"], links: [{ item: "Track", goesTo: "cart" }] } },
          { type: "Heading", props: { id: "thanks", text: "Thank you" } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /**
   * ADR-389 stage B: a storefront whose screens share a header and a product card as components, showing the project's own
   * pictures: the logo a Task delivered (`logoImage`) and product photos the human gave (`photoImage`, `heroImage`).
   */
  storefront(overrides = {}) {
    return {
      title: "Storefront",
      components: [
        { id: "header", title: "Header", content: [
          { type: "Stack", props: { id: "bar", direction: "row", justify: "between", padding: 3, content: [
            { type: "Image", props: { id: "logo", alt: "Shop logo", ratio: "1:1", image: this.logoImage } },
            { type: "NavBar", props: { id: "nav", title: "Beans & Co", items: ["Shop", "Cart"], links: [{ item: "Cart", goesTo: "cart" }] } },
          ] } },
        ] },
        { id: "product-card", title: "Product card", content: [
          { type: "Card", props: { id: "card", goesTo: "product", content: [
            { type: "Image", props: { id: "photo", alt: "Coffee beans", ratio: "4:3", image: this.photoImage } },
            { type: "Heading", props: { id: "name", text: "House blend", level: 3 } },
            { type: "Text", props: { id: "price", text: "$18" } },
          ] } },
        ] },
      ],
      screens: [
        { id: "shop", title: "Shop", content: [
          { type: "Component", props: { id: "top", use: "header" } },
          { type: "Grid", props: { id: "products", columns: 3, content: [
            { type: "Component", props: { id: "first", use: "product-card" } },
            { type: "Component", props: { id: "second", use: "product-card" } },
          ] } },
        ] },
        { id: "product", title: "Product", content: [
          { type: "Component", props: { id: "top", use: "header" } },
          { type: "Image", props: { id: "hero", alt: "The house blend up close", ratio: "16:9", image: this.heroImage } },
          { type: "Button", props: { id: "add", label: "Add to cart", goesTo: "cart" } },
        ] },
        { id: "cart", title: "Cart", content: [
          { type: "List", props: { id: "lines", items: [{ title: "House blend", detail: "$18" }] } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /**
   * ADR-390: a food app on a phone. Each screen pins an app bar to its top and the shared tab bar to its bottom, and the tab bar
   * highlights the screen it is placed on. Home scrolls a row of kitchens sideways, shows what was typed in its search, ratings and the
   * courier's route on a map; the dish screen draws its size picker over itself as a sheet.
   */
  phoneApp(overrides = {}) {
    return {
      title: "Courier",
      components: [
        { id: "tab-bar", title: "Tab bar", content: [
          { type: "Stack", props: { id: "tabs", direction: "row", justify: "between", padding: 1, content: [
            { type: "Button", props: { id: "t-home", label: "Home", icon: "home", size: "small", goesTo: "home" } },
            { type: "Button", props: { id: "t-dish", label: "Order", icon: "bag", size: "small", variant: "quiet", goesTo: "dish" } },
          ] } },
        ] },
      ],
      screens: [
        { id: "home", title: "Home", device: "phone",
          top: [{ type: "NavBar", props: { id: "app-bar", title: "Courier" } }],
          content: [
            { type: "Input", props: { id: "search", kind: "search", placeholder: "Search dishes", value: "ramen" } },
            { type: "Stack", props: { id: "kitchens", direction: "row", scroll: true, content: [
              { type: "Card", props: { id: "noodle-bar", goesTo: "dish", content: [
                { type: "Heading", props: { id: "noodle-name", text: "Noodle Bar", level: 4 } },
                { type: "Rating", props: { id: "noodle-stars", value: "4.5", count: "1,284 reviews", size: "small" } },
              ] } },
              { type: "Card", props: { id: "green-bowl", content: [
                { type: "Heading", props: { id: "green-name", text: "Green Bowl", level: 4 } },
                { type: "Rating", props: { id: "green-stars", value: "4" } },
              ] } },
            ] } },
            { type: "Map", props: { id: "courier", label: "12 Baker Street", ratio: "4:3", route: true } },
          ],
          bottom: [{ type: "Component", props: { id: "tab-bar", use: "tab-bar" } }] },
        { id: "dish", title: "Spicy beef noodles", device: "phone",
          top: [{ type: "Stack", props: { id: "back-bar", direction: "row", justify: "between", content: [
            { type: "Button", props: { id: "back", label: "Back", icon: "arrow-left", variant: "quiet", goesTo: "home" } },
            { type: "Icon", props: { id: "save", name: "bookmark" } },
          ] } }],
          content: [
            { type: "Heading", props: { id: "dish-name", text: "Spicy beef noodles", level: 2 } },
            { type: "Modal", props: { id: "size-sheet", title: "Choose a size", overlay: true, placement: "bottom", content: [
              { type: "Radio", props: { id: "size", options: ["Regular", "Large"], value: "Regular" } },
            ] } },
          ],
          bottom: [{ type: "Component", props: { id: "tab-bar", use: "tab-bar", set: { "t-home": { variant: "quiet" }, "t-dish": { variant: "primary" } } } }] },
      ],
      ...structuredClone(overrides),
    };
  }

  /**
   * ADR-403: a coffee roaster's landing page in a full look: a heading font and an expressive scale; a hero with a picture behind hero-size
   * type under a dark tint, a gold eyebrow and a lead; uneven columns with an arched picture, a pull quote and a caption; a dark band that
   * warms into the primary under dots; a centred plans section whose cards have shadows, large corners, an ember-to-gold gradient and a
   * picture under a light tint; pill buttons.
   */
  landing(overrides = {}) {
    return {
      title: "Ember Roasters",
      summary: "The landing page in its full look.",
      tokens: { colors: { primary: "#B45309", background: "#FFFBF5", surface: "#FFFFFF", text: "#1C1917", muted: "#78716C", accent: "#F59E0B" },
        font: "inter", headingFont: "playfair-display", scale: "expressive", radius: 14 },
      screens: [
        { id: "home", title: "Home", content: [
          { type: "Stack", props: { id: "hero", padding: 12, gap: 4, justify: "end", image: this.heroImage, tint: "dark", minHeight: "tall", content: [
            { type: "Text", props: { id: "hero-eyebrow", text: "Small-batch coffee", variant: "eyebrow", color: "accent" } },
            { type: "Heading", props: { id: "hero-title", text: "Roasted by hand, poured with care", size: "hero", weight: "black", tracking: "tight" } },
            { type: "Text", props: { id: "hero-lead", text: "Single-origin beans, roasted every Monday and at your door by Friday.", variant: "lead" } },
            { type: "Button", props: { id: "shop-now", label: "Shop the roast", size: "large", corners: "pill", goesTo: "shop" } },
          ] } },
          { type: "Stack", props: { id: "story", padding: 12, maxWidth: "wide", content: [
            { type: "Grid", props: { id: "story-grid", template: "1:2", align: "center", gap: 8, content: [
              { type: "Image", props: { id: "farmer", alt: "A farmer holding ripe coffee cherries", ratio: "3:4", image: this.photoImage, corners: "arch", shadow: "soft" } },
              { type: "Stack", props: { id: "story-copy", gap: 3, content: [
                { type: "Heading", props: { id: "story-title", text: "From one farm to your cup", level: 2, size: "large", uppercase: true, tracking: "wide" } },
                { type: "Text", props: { id: "story-quote", text: "We pay the farm first, then we roast.", variant: "quote" } },
                { type: "Text", props: { id: "story-caption", text: "Huila, Colombia: the 2026 harvest", variant: "caption" } },
              ] } },
            ] } },
          ] } },
          { type: "Stack", props: { id: "band", padding: 10, align: "center", background: "text", gradient: "primary", pattern: "dots", content: [
            { type: "Heading", props: { id: "band-title", text: "Join the Monday roast", level: 2, align: "center" } },
            { type: "Text", props: { id: "band-text", text: "A fresh bag every week; skip whenever you like.", align: "center", color: "muted" } },
            { type: "Button", props: { id: "join", label: "Subscribe", variant: "secondary", corners: "pill" } },
          ] } },
          { type: "Stack", props: { id: "plans-section", padding: 12, gap: 6, maxWidth: "wide", content: [
            { type: "Heading", props: { id: "plans-title", text: "Pick your plan", level: 2, align: "center" } },
            { type: "Grid", props: { id: "plans", columns: 3, gap: 4, content: [
              { type: "Card", props: { id: "plan-solo", shadow: "lifted", corners: "large", content: [
                { type: "Heading", props: { id: "solo-name", text: "Solo", level: 3 } },
                { type: "Text", props: { id: "solo-price", text: "$14 a week" } },
              ] } },
              { type: "Card", props: { id: "plan-house", background: "primary", gradient: "accent", shadow: "dramatic", corners: "large", content: [
                { type: "Heading", props: { id: "house-name", text: "House", level: 3 } },
                { type: "Text", props: { id: "house-price", text: "$24 a week", color: "muted" } },
              ] } },
              { type: "Card", props: { id: "plan-office", image: this.photoImage, tint: "light", corners: "square", content: [
                { type: "Heading", props: { id: "office-name", text: "Office", level: 3 } },
                { type: "Text", props: { id: "office-price", text: "$60 a week" } },
              ] } },
            ] } },
          ] } },
        ] },
        { id: "shop", title: "Shop", content: [
          { type: "Heading", props: { id: "shop-title", text: "This week's roast", size: "display" } },
        ] },
      ],
      ...structuredClone(overrides),
    };
  }

  /**
   * ADR-404: a bakery's phone app written in HTML and CSS: a home screen with a hero picture behind the heading, a drawn icon, a picture
   * and a link to the cart; a cart screen whose button opens a popover and links back. The stylesheet uses the tokens' custom properties,
   * a bundled heading font and a phone-width media query.
   */
  htmlBakery(overrides = {}) {
    return {
      format: "html",
      title: "Crumb & Co",
      summary: "The bakery app, written in HTML.",
      tokens: { colors: { primary: "#9A3412", background: "#FFF7ED", text: "#1C1917", accent: "#F59E0B" }, font: "inter", headingFont: "playfair-display" },
      css: [
        `.hero { min-height: 320px; padding: 32px 20px; color: #fff; background: linear-gradient(rgb(0 0 0 / 0.45), rgb(0 0 0 / 0.45)), url("${this.heroImage}") center / cover; }`,
        ".hero h1 { font-size: 40px; line-height: 1.05; margin: 0 0 12px; }",
        ".pill { display: inline-block; padding: 12px 20px; border-radius: 999px; background: var(--design-accent); color: var(--design-text); text-decoration: none; }",
        ".loaf { width: 100%; border-radius: calc(var(--design-radius) * 2); }",
        "@media (max-width: 480px) { .hero h1 { font-size: 34px; } }",
      ].join("\n"),
      screens: [
        { id: "home", title: "Home", device: "phone", html: [
          "<header class=\"hero\"><svg viewBox=\"0 0 24 24\" width=\"28\" height=\"28\" aria-hidden=\"true\"><path d=\"M4 12h16M12 4v16\" stroke=\"currentColor\" stroke-width=\"2\"/></svg>",
          "<h1>Bread worth waking for</h1><p>Sourdough out of the oven at 7.</p><a class=\"pill\" href=\"screen:cart\">Order now</a></header>",
          `<main><img class="loaf" src="${this.photoImage}" alt="A sliced country loaf"><h2>Today's bake</h2><ul><li>Country loaf</li><li>Rye &amp; caraway</li></ul></main>`,
        ].join("\n") },
        { id: "cart", title: "Cart", device: "phone", html: [
          "<main><h2>Your cart</h2><p>Country loaf &times; 2</p><button popovertarget=\"paid\">Pay $14</button>",
          "<div popover id=\"paid\">Paid. See you at 7!</div><a href=\"screen:home\">Back to the bakery</a></main>",
        ].join("\n") },
      ],
      ...structuredClone(overrides),
    };
  }

  /**
   * ADR-404: markup and styles a design must never carry, each refused by the scanner: scripts, handlers, encoded and web addresses, SVG
   * scripting and breakouts, frames, forms, refreshes, comments, remote styles and image sets. Each case names what it tries.
   */
  hostileHtmlCases() {
    const picture = this.photoImage;
    return [
      { label: "script element", html: "<p>Hi</p><script>alert(1)</script>" },
      { label: "script with odd case", html: "<ScRiPt>alert(1)</ScRiPt>" },
      { label: "event handler", html: `<img src="${picture}" alt="x" onerror="alert(1)">` },
      { label: "handler without a value", html: "<div onclick>x</div>" },
      { label: "javascript link", html: "<a href=\"javascript:alert(1)\">x</a>" },
      { label: "entity-encoded javascript link", html: "<a href=\"&#106;avascript:alert(1)\">x</a>" },
      { label: "named-entity javascript link", html: "<a href=\"javascript&colon;alert(1)\">x</a>" },
      { label: "web link", html: "<a href=\"https://example.com/\">x</a>" },
      { label: "web picture", html: "<img src=\"https://example.com/x.png\" alt=\"x\">" },
      { label: "data picture", html: "<img src=\"data:image/png;base64,AAAA\" alt=\"x\">" },
      { label: "srcset", html: `<img src="${picture}" srcset="https://example.com/x.png 2x" alt="x">` },
      { label: "link target", html: "<a href=\"#top\" target=\"_blank\">x</a>" },
      { label: "ping", html: "<a href=\"#top\" ping=\"https://example.com/\">x</a>" },
      { label: "comment", html: "<!-- <script>alert(1)</script> -->" },
      { label: "doctype", html: "<!DOCTYPE html><p>x</p>" },
      { label: "processing instruction", html: "<?xml version=\"1.0\"?><p>x</p>" },
      { label: "iframe", html: "<iframe src=\"https://example.com/\"></iframe>" },
      { label: "object", html: "<object data=\"x.swf\"></object>" },
      { label: "embed", html: "<embed src=\"x.swf\">" },
      { label: "form", html: "<form action=\"https://example.com/\"><input name=\"q\"></form>" },
      { label: "form action on a button", html: "<button formaction=\"https://example.com/\">Go</button>" },
      { label: "file input", html: "<input type=\"file\">" },
      { label: "meta refresh", html: "<meta http-equiv=\"refresh\" content=\"0;url=https://example.com/\">" },
      { label: "base", html: "<base href=\"https://example.com/\">" },
      { label: "link stylesheet", html: "<link rel=\"stylesheet\" href=\"https://example.com/x.css\">" },
      { label: "style element", html: "<style>body{background:url(https://example.com/x.png)}</style>" },
      { label: "template", html: "<template><script>alert(1)</script></template>" },
      { label: "svg script", html: "<svg><script>alert(1)</script></svg>" },
      { label: "svg animation", html: "<svg><a><animate attributeName=\"href\" to=\"javascript:alert(1)\"/></a></svg>" },
      { label: "svg set", html: "<svg><set attributeName=\"onmouseover\" to=\"alert(1)\"/></svg>" },
      { label: "svg foreignObject", html: "<svg><foreignObject><iframe src=\"https://example.com/\"></iframe></foreignObject></svg>" },
      { label: "svg image", html: "<svg><image href=\"https://example.com/x.png\"/></svg>" },
      { label: "svg external use", html: "<svg><use href=\"https://example.com/x.svg#a\"/></svg>" },
      { label: "svg breakout end tag", html: "<svg></p><img src=\"https://example.com/x.png\"></svg>" },
      { label: "svg escaped address", html: "<svg><rect fill=\"\\75 rl(https://example.com/x)\"/></svg>" },
      { label: "svg web paint", html: "<svg><rect fill=\"url(https://example.com/x.svg#p)\"/></svg>" },
      { label: "math", html: "<math><mtext><img src=\"https://example.com/x.png\"></mtext></math>" },
      { label: "custom element", html: "<x-widget></x-widget>" },
      { label: "unquoted breakout", html: "<a href=screen:home onclick=alert(1)>x</a>" },
      { label: "style address", html: "<p style=\"background:url('https://example.com/x.png')\">x</p>" },
      { label: "style rule breakout", html: "<p style=\"color:red} body{background:red\">x</p>" },
      { label: "style escape", html: "<p style=\"background:\\75 rl(https://example.com/x.png)\">x</p>" },
      { label: "stylesheet import", css: "@import url(\"https://example.com/x.css\");" },
      { label: "stylesheet import without url", css: "@import \"https://example.com/x.css\";" },
      { label: "stylesheet font face", css: "@font-face { font-family: x; src: url(\"https://example.com/x.woff2\"); }" },
      { label: "stylesheet namespace", css: "@namespace svg url(http://www.w3.org/2000/svg);" },
      { label: "stylesheet web address", css: ".a { background: url(https://example.com/x.png); }" },
      { label: "stylesheet data address", css: ".a { background: url(\"data:image/png;base64,AAAA\"); }" },
      { label: "stylesheet escaped url", css: ".a { background: \\75 rl(https://example.com/x.png); }" },
      { label: "stylesheet image set", css: ".a { background: image-set(\"https://example.com/x.png\" 1x); }" },
      { label: "stylesheet prefixed image set", css: ".a { background: -webkit-image-set(\"https://example.com/x.png\" 1x); }" },
      { label: "stylesheet expression", css: ".a { width: expression(alert(1)); }" },
      { label: "stylesheet binding", css: ".a { -moz-binding: url(\"https://example.com/x.xml#b\"); }" },
      { label: "stylesheet behavior", css: ".a { behavior: url(x.htc); }" },
      { label: "stylesheet unbalanced", css: ".a { color: red; } } body { color: red; }" },
    ];
  }

  /** ADR-389 stage B: the storefront's pictures, as design image references. */
  logoImage = "deliverable:task-brand/brand/logo.png";
  photoImage = `input:${"a".repeat(64)}`;
  heroImage = `input:${"b".repeat(64)}`;
}
