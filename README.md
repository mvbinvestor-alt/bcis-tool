# BCIS (Balaji Content Intelligence System)

Single-page app (index.html) hosted on GitHub Pages. Keys stay in the browser's localStorage.

## News feed (Phase 1)
- `.github/workflows/news.yml` runs every 3 hours on GitHub (or by hand: Actions tab, "Refresh news feed", Run workflow).
- `scripts/fetch-news.mjs` reads `sources.json`, drops duplicates, off-topic items, old items and chat-share/social links, ranks what is left, and writes `news.json`.
- The Live News page reads `news.json`. The Source health panel shows, per source, what worked on the last run and any error.
- Optional: add a repository secret named `NEWSAPI_KEY` to include NewsAPI on the server. Without it NewsAPI is skipped and says so.
- To change what is collected, edit `sources.json`. To change the ranking weights, edit `tierWeight` and the `pillars` keywords there.

## What it does not do
- It does not judge which story is "best" for you. The ranking is a transparent score (source type, recency, how many outlets carry it, Hacker News points, match to your pillars). Check it against your own judgement.
- Feed addresses in `sources.json` were not test-fetched when written. A wrong one shows as an error in Source health, never silently.
- Excerpts come from the feed or the page's own description, not the full article. Read the original before posting.
- It cannot tell you whether LinkedIn flagged a post as AI. Its writing checks are tripwires, not proof of human writing.
- If `news.json` is missing or empty, the page falls back to limited browser-side feeds, which can fail silently. The page says so.
