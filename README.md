# The Brief

The Brief is an English-language news website for a U.S. audience with a swipeable headline feed from 21 publishers, a directory of 78 news sources and reading history. The site uses a 9:16 portrait frame with Home and Reload in the bottom menu. Swipe up or down to switch headline cards and drag left to reveal the in-site article reader from the right. On desktop, use the arrow keys or the mouse wheel.

## Run locally

Use Python 3.10 or later. The website has no third-party Python or JavaScript dependencies.

```sh
python3 server.py
```

Open [The Brief](http://127.0.0.1:8000/). Use `--port` to choose a different port.

## How it works

- The Python server uses the publisher origins in `public/publisher-embeds.json` to select feeds from `feeds.json` and filter article links. The feed includes only stories that supply an image URL. It parses RSS, Atom, and news sitemaps and serves the combined feed at `/api/news`. The server needs outbound access to publisher feeds.
- The browser refreshes the feed every 30 minutes while the page is visible. It stores the last feed snapshot and reading history in that browser.
- Article previews include excerpts when a publisher supplies one. The publisher page starts loading when a card comes into view and is revealed on a left swipe for the origins in `public/publisher-embeds.json`. The publisher view fills the area above the bottom menu and has a floating Back button. Swipe right from its left edge to reveal the same card again. Tapping a headline opens the preview, which has link sharing and PNG card export.
- The newspaper directory lives in `public/directory.json`. Tiles show a favicon when available and use the publisher name as a fallback.

To host the site, run the Python server behind an HTTPS reverse proxy on the same origin as the frontend. The frontend needs the `/api/news` route to fetch live stories.

## Blogger and GitHub Pages

The Blogger theme and the standalone Pages site share the same layout. GitHub Actions runs the existing feed collector once per build and publishes a static `news.json` file. The example workflow refreshes it every two hours and keeps the previous deployment if a build finds no usable stories. The site and the news file work while your Mac is off.

1. In the GitHub repository, open **Settings → Pages** and set the source to **GitHub Actions**.
2. In **Actions → Publish The Brief**, select **Run workflow** for the first publish. The deployed Pages URL also works on its own.
3. Open `blogger-theme.txt` at that Pages URL and copy its contents. In Blogger, back up your current theme, then open **Theme → Edit HTML**, replace the editor contents with the copied theme, and save. The same theme is available as `blogger-theme.xml`.
4. Open your Blogspot address on a phone. **Reload** checks for the latest published headlines.

To build the files locally, run `python3 build_static.py --site-url https://OWNER.github.io/REPOSITORY/`. The script writes the static site and its matching XML theme to `_site/`. The deployment uses static files and does not start Python.
