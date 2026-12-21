import argparse
import json
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from functools import lru_cache
from html.parser import HTMLParser
from http import HTTPStatus
from http.client import HTTPException, HTTPSConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen
from xml.etree import ElementTree

ROOT = Path(__file__).resolve().parent
EMBED_ORIGINS = json.loads((ROOT / "public" / "publisher-embeds.json").read_text(encoding="utf-8"))
FRAME_SOURCES = " ".join(EMBED_ORIGINS) or "'none'"


def can_embed(url):
    parts = urlsplit(url)
    return f"{parts.scheme}://{parts.netloc.lower()}" in EMBED_ORIGINS


FEEDS = [
    feed for feed in json.loads((ROOT / "feeds.json").read_text(encoding="utf-8"))
    if can_embed(feed["site"])
]
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/main.js": ("main.js", "text/javascript; charset=utf-8"),
    "/directory.json": ("directory.json", "application/json; charset=utf-8"),
    "/publisher-embeds.json": ("publisher-embeds.json", "application/json; charset=utf-8"),
    "/assets/mark.svg": ("assets/mark.svg", "image/svg+xml"),
}
TRACKING = set("utm_source utm_medium utm_campaign utm_term utm_content utm_id fbclid gclid ref igshid source amp".split())
CATEGORY_RULES = (
    ("sports", "Sports", r"sports|nfl|nba|wnba|mlb|nhl|soccer|football|baseball|basketball"),
    ("entertainment", "Entertainment", r"entertainment|movies|television|hollywood|celebrity"),
    ("politics", "Politics", r"politics|elections?|congress|senate|white.house|supreme.court"),
    ("international", "World", r"world|global|international"),
    ("business", "Business", r"economy|business|markets|earnings|stocks|finance|inflation"),
    ("technology", "Technology", r"tech(nology)?|software|smartphone|artificial.intelligence|cybersecurity"),
    ("science", "Science", r"science|space|nasa|climate|environment"),
    ("health", "Health", r"health|medicine|medicare|medicaid|public.health"),
    ("education", "Education", r"education|schools|college"),
    ("opinion", "Opinion", r"opinion|editorial|commentary"),
    ("local", "Local", r"local|metro"),
    ("national", "U.S. News", r"u[.]?s[.]?|national|united.states"),
)
CATEGORIES = [(key, re.compile(rf"\b(?:{pattern})\b", re.IGNORECASE))
              for key, _, pattern in CATEGORY_RULES]
CATEGORY_NAMES = {key: name for key, name, _ in CATEGORY_RULES}
CATEGORY_NAMES["latest"] = "Latest"
MAX_FEED_BYTES = 4 * 1024 * 1024
CBS_IMAGE_ROUTE = "/api/photos/cbs"
CBS_ARTICLE_PATH = re.compile(r"/(?:news|video)/[a-z0-9-]{1,250}/")
CBS_THUMBNAIL = re.compile(r"/thumbnail/(?:[1-9][0-9]?|1[0-2][0-9])x[0-9]+/")


class FeedHTML(HTMLParser):
    def __init__(self, value):
        super().__init__()
        self.parts = []
        self.image = ""
        self.feed(value)
        self.close()

    def handle_starttag(self, tag, attrs):
        if tag == "img" and not self.image:
            attributes = dict(attrs)
            self.image = attributes.get("src") or attributes.get("data-src") or ""

    def handle_data(self, data):
        self.parts.append(data)

    @property
    def text(self):
        return " ".join(" ".join(self.parts).split())


class SocialImage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.image = ""

    def handle_starttag(self, tag, attrs):
        if tag != "meta" or self.image:
            return
        attributes = dict(attrs)
        if attributes.get("property") != "og:image":
            return
        value = attributes.get("content") or ""
        parts = urlsplit(value)
        if parts.scheme == "https" and re.fullmatch(r"assets[0-9]*[.]cbsnewsstatic[.]com", parts.netloc):
            if not CBS_THUMBNAIL.search(parts.path) and not re.search(r"[^\x21-\x7e]", value):
                self.image = value


@lru_cache(maxsize=256)
def cbs_social_image(article_path):
    connection = HTTPSConnection("www.cbsnews.com", timeout=4)
    try:
        connection.request("GET", article_path, headers={"Accept": "text/html", "User-Agent": "Mozilla/5.0"})
        response = connection.getresponse()
        if response.status != HTTPStatus.OK:
            raise LookupError("Publisher article unavailable")
        parser = SocialImage()
        # The publisher declares the image in the document head.
        parser.feed(response.read(256 * 1024).decode("utf-8", errors="replace").split("</head>", 1)[0])
        if not parser.image:
            raise LookupError("Publisher image unavailable")
        return parser.image
    finally:
        connection.close()


def image_width(node):
    try:
        return int(node.get("width") or node.get("height") or 0)
    except ValueError:
        return 0


def web_url(value, base):
    if not value:
        return ""
    try:
        resolved = urljoin(base, value.strip())
        parts = urlsplit(resolved)
        if parts.scheme in {"http", "https"} and parts.hostname and parts.username is None:
            return resolved
    except ValueError:
        pass
    return ""


def article_id(link):
    parts = urlsplit(link)
    host = re.sub(r"^(?:www\.|m\.|amp\.)+", "", parts.hostname)
    path = parts.path.rstrip("/").removesuffix("/amp") or "/"
    query = sorted((key, value) for key, value in parse_qsl(parts.query, keep_blank_values=True)
                   if key.lower() not in TRACKING)
    return f"https://{host}{path}" + (f"?{urlencode(query)}" if query else "")


def story_title(title):
    return " ".join("".join(
        " " if unicodedata.category(char).startswith("P") else char
        for char in title.lower()
    ).split())


def first_text(fields, *names):
    for name in names:
        for node in fields.get(name, ()):
            value = "".join(node.itertext()).strip()
            if value:
                return value
    return ""


def namespace(tag):
    return tag[1:].partition("}")[0] if tag.startswith("{") else ""


def parse_timestamp(raw):
    if not raw:
        return 0
    try:
        date = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        try:
            date = parsedate_to_datetime(raw)
        except (ValueError, TypeError, OverflowError):
            return 0
    if date.tzinfo is None:
        date = date.replace(tzinfo=timezone.utc)
    return int(date.timestamp() * 1000)


def parse_article(item, kind, feed):
    fields = {}
    for child in item.iter():
        fields.setdefault(child.tag.rsplit("}", 1)[-1], []).append(child)

    title = FeedHTML(first_text(fields, "title")).text
    if not title:
        return None
    summary = FeedHTML(first_text(fields, "description", "summary", "content"))
    if kind == "url":
        link = next(("".join(node.itertext()).strip() for node in fields.get("loc", [])
                     if "sitemap-image" not in namespace(node.tag)), "")
        image = next(("".join(node.itertext()).strip() for node in fields.get("loc", [])
                      if "sitemap-image" in namespace(node.tag)), "")
    else:
        link = first_text(fields, "link") or next(
            (node.get("href") for node in fields.get("link", [])
             if node.get("href") and node.get("rel", "alternate") == "alternate"), "")
        if not link:
            link = next((node.text.strip() for node in fields.get("guid", [])
                         if node.text and node.get("isPermaLink", "true").lower() != "false"), "")
            if not link and kind == "entry":
                atom_id = first_text(fields, "id")
                link = atom_id if atom_id.startswith(("https://", "http://")) else ""
        media = [node for tag in ("content", "thumbnail") for node in fields.get(tag, [])
                 if "search.yahoo.com/mrss" in namespace(node.tag)
                 and node.get("medium", "image") == "image"
                 and node.get("type", "image/").startswith("image/")]
        enclosures = [node for node in fields.get("enclosure", [])
                      if node.get("type", "").startswith("image/")]
        images = [node for node in media + enclosures if node.get("url")]
        image = max(images, key=image_width).get("url") if images else ""
        image = image or first_text(fields, "image") or FeedHTML(first_text(fields, "encoded", "content")).image or summary.image

    link = web_url(link, feed["url"])
    image = web_url(image, link or feed["url"])
    if urlsplit(image).path.rstrip("/").rsplit("/", 1)[-1].lower() in {"undefined", "null"}:
        image = ""
    if not link:
        return None
    article_path = urlsplit(link)
    if (article_path.netloc == "www.cbsnews.com" and CBS_ARTICLE_PATH.fullmatch(article_path.path)
            and CBS_THUMBNAIL.search(urlsplit(image).path)):
        image = CBS_IMAGE_ROUTE + article_path.path
    category = feed.get("category")
    if not category:
        hint = f"{urlsplit(link).path} {title} {first_text(fields, 'category')}".lower()
        category = next((key for key, words in CATEGORIES
                         if words.search(hint)), "latest")
    date = first_text(fields, "pubDate", "date", "updated", "published", "publication_date", "lastmod")
    return {
        "id": article_id(link), "title": title, "description": summary.text[:700],
        "link": link, "imageUrl": image, "source": feed["name"], "category": category,
        "categoryLabel": CATEGORY_NAMES.get(category, CATEGORY_NAMES["latest"]), "timestamp": parse_timestamp(date),
    }


def parse_feed(document, feed):
    root = ElementTree.fromstring(document)
    if root.tag.rsplit("}", 1)[-1] not in {"rss", "RDF", "feed", "urlset"}:
        return []
    entries = [(item.tag.rsplit("}", 1)[-1], item) for item in root.iter()
               if item.tag.rsplit("}", 1)[-1] in {"item", "entry", "url"}]
    articles = [parse_article(item, kind, feed) for kind, item in entries[:40]]
    return sorted((item for item in articles if item), key=lambda item: -item["timestamp"])


def fetch_feed(feed):
    request = Request(feed["url"], headers={
        "User-Agent": "Mozilla/5.0 (compatible; TheBrief/1.0)",
        "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
    })
    try:
        with urlopen(request, timeout=8) as response:
            body = response.read(MAX_FEED_BYTES + 1)
            if len(body) > MAX_FEED_BYTES:
                return []
            return parse_feed(body, {**feed, "url": response.geturl()})
    except (OSError, ValueError, OverflowError, ElementTree.ParseError) as error:
        print(f"Feed unavailable ({feed['name']}): {error}", flush=True)
        return []


def aggregate(feeds):
    known_ids, known_titles = set(), set()
    with ThreadPoolExecutor(max_workers=8) as pool:
        batches = list(pool.map(fetch_feed, feeds))
    groups = {}
    for batch in batches:
        for item in batch:
            if not item["imageUrl"] or not can_embed(item["link"]):
                continue
            title = story_title(item["title"])
            if item["id"] in known_ids or title in known_titles:
                continue
            known_ids.add(item["id"])
            known_titles.add(title)
            groups.setdefault(item["source"], []).append(item)
    return [group[index] for index in range(40) for group in groups.values()
            if index < len(group)]


class FeedCache:
    def __init__(self, feeds):
        self.feeds = feeds
        self.lock = threading.Lock()
        self.articles = []
        self.expires = 0

    def get(self):
        with self.lock:
            if time.monotonic() >= self.expires:
                fresh = aggregate(self.feeds)
                if fresh:
                    self.articles = fresh
                self.expires = time.monotonic() + (120 if fresh else 20)
            return self.articles


class SiteHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.serve(send_body=True)

    def do_HEAD(self):
        self.serve(send_body=False)

    def serve(self, send_body):
        path = urlsplit(self.path).path
        if path == "/api/news":
            articles = self.server.feed_cache.get()
            status = HTTPStatus.OK if articles else HTTPStatus.SERVICE_UNAVAILABLE
            payload = {"articles": articles} if articles else {"error": "News feeds unavailable"}
            self.respond(status, "application/json; charset=utf-8",
                         json.dumps(payload, ensure_ascii=False).encode(), send_body)
            return
        if path.startswith(CBS_IMAGE_ROUTE + "/"):
            self.serve_cbs_image(path.removeprefix(CBS_IMAGE_ROUTE))
            return
        asset = ASSETS.get(path)
        if asset is None:
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        filename, content_type = asset
        self.respond(HTTPStatus.OK, content_type, (ROOT / "public" / filename).read_bytes(), send_body)

    def serve_cbs_image(self, article_path):
        if not CBS_ARTICLE_PATH.fullmatch(article_path):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        try:
            image = cbs_social_image(article_path)
        except (OSError, HTTPException, LookupError, ValueError):
            self.send_error(HTTPStatus.NOT_FOUND)
            return
        self.send_response(HTTPStatus.FOUND)
        self.send_header("Location", image)
        self.send_header("Cache-Control", "public, max-age=3600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def respond(self, status, content_type, body, send_body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache" if status == HTTPStatus.OK else "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; img-src 'self' https: http:; base-uri 'none'; "
                         f"frame-src {FRAME_SOURCES}; frame-ancestors 'none'")
        self.end_headers()
        if send_body:
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass


def main():
    parser = argparse.ArgumentParser(description="Serve The Brief website.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", default=8000, type=int)
    options = parser.parse_args()
    with ThreadingHTTPServer((options.host, options.port), SiteHandler) as server:
        server.feed_cache = FeedCache(FEEDS)
        print(f"The Brief is listening on http://{options.host}:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
