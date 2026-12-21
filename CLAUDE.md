# Portfolio (tj-product-decisions.vercel.app)

## Adding a new prototype: update all three places

1. **Card view** (`index.html`): add the `<article class="card">` with a unique `aria-labelledby` id.
2. **Card-view index** (`index.html`, `<nav class="toc">`): add the link under the matching topic group, newest first.
3. **Newspaper view** (`news/index.html`): add a story with `data-id` equal to the card id, in the section with the same topic name:
   - The new story goes on top, with its image (`news/img/`) and `<span class="new">New</span>` in the kicker.
   - Remove the "New" tag from any older story, and turn the previous top story into a brief (kicker, `<h4>` headline, one-line deck, no image).
   - At most four stories per section; update the section `count`.

Topic groups (same names in both views): Productivity Tools, Executive View of AI Adoption, Data Center & Network, Platform Design, Marketplaces, Consumer Packaged Goods. A new topic needs the user's OK on where it sits in the newspaper.

The newspaper's full-story popup reads details from the card view, so the card is the source of truth.

## Deploy

The user runs the deploy: `npx vercel deploy --prod --yes --scope sivanspices`. Commit after each change.

## Card rules (keep the work looking current)

- Visible on a card: one-line summary, one-sentence Problem and Solution, Result if any, at most 3 buttons. Everything else goes inside `<details class="more">`.
- No visible "Built with" line. Inside details, say "Claude" with no version number; no framework versions; avoid "plain HTML", "no AI model", "scripted".
- Prototype dates: type word only ("Concept", "Plan", "Reference"), no month or year. Ventures keep their years.
- Page order: AI work first, then the "More projects" group (Data Center & Network), then "Ventures" (Marketplaces, CPG).
