"""Publish a static copy of The Brief and a Blogger theme pointing at it."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from html import escape
from http.client import HTTPException
import json
from pathlib import Path
import re
from shutil import copy2
from urllib.parse import urlsplit
from xml.etree import ElementTree

from server import ASSETS, CBS_ARTICLE_PATH, CBS_IMAGE_ROUTE, FEEDS, FRAME_SOURCES, ROOT
from server import aggregate, cbs_social_image

ASSET_PATHS = ("/assets/mark.svg", "/styles.css", "/main.js")
VOID_TAG = re.compile(r"<(meta|link|img|br|hr|input|source)\b([^>]*?)(?<!/)>", re.IGNORECASE)
BOOLEAN_ATTRIBUTE = re.compile(r"""("[^"]*"|'[^']*')|\s(hidden|disabled|autofocus)(?=[\s/>])""")


def static_article(article):
    image = article["imageUrl"]
    if image.startswith(CBS_IMAGE_ROUTE + "/"):
        article_path = image.removeprefix(CBS_IMAGE_ROUTE)
        if not CBS_ARTICLE_PATH.fullmatch(article_path):
            return None
        try:
            image = cbs_social_image(article_path)
        except (OSError, HTTPException, LookupError, ValueError):
            return None
    if urlsplit(image).scheme != "https":
        return None
    return {**article, "imageUrl": image}


def snapshot_html(html, base=""):
    for path in ASSET_PATHS:
        target = base + path.lstrip("/")
        if path == "/main.js":
            target += "?feed=snapshot"
        html = html.replace(f'"{path}"', f'"{escape(target, quote=True)}"')
    policy = escape(f"frame-src {FRAME_SOURCES}", quote=True)
    return html.replace("<head>", f'<head>\n  <meta http-equiv="Content-Security-Policy" content="{policy}">')


def blogger_theme(html, base):
    html = snapshot_html(html, base).replace("<!doctype html>", "<!DOCTYPE html>")
    html = html.replace('<html lang="en-US">', '''<html lang="en-US" b:responsive="true" b:layoutsVersion="3"
  xmlns="http://www.w3.org/1999/xhtml"
  xmlns:b="http://www.google.com/2005/gml/b"
  xmlns:data="http://www.google.com/2005/gml/data"
  xmlns:expr="http://www.google.com/2005/gml/expr">''')
    html = html.replace("<head>", """<head>
  <b:skin><![CDATA[
    #briefwidgets { display: none; }
  ]]></b:skin>""")
    html = html.replace("</body>", '  <b:section id="briefwidgets" class="brief-widgets" showaddelement="no" maxwidgets="1"></b:section>\n</body>')
    def xml_attributes(tag):
        return BOOLEAN_ATTRIBUTE.sub(
            lambda match: match[0] if match[1] else f' {match[2]}="{match[2]}"', tag[0]
        )

    html = re.sub(r"<[a-z][^<>]*>", xml_attributes, html)
    html = VOID_TAG.sub(r"<\1\2 />", html)
    # Blogger themes are XML even though the standalone page is HTML.
    ElementTree.fromstring(html)
    return '<?xml version="1.0" encoding="UTF-8" ?>\n' + html


def build(output, site_url):
    if output == ROOT or output.is_relative_to(ROOT / "public"):
        raise ValueError("Choose an output directory outside the source files.")
    parts = urlsplit(site_url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.query or parts.fragment:
        raise ValueError("Provide the public site URL, including its repository path.")
    base = site_url.rstrip("/") + "/"
    stories = aggregate(FEEDS)
    with ThreadPoolExecutor(max_workers=6) as pool:
        stories = [story for story in pool.map(static_article, stories) if story]
    if not stories:
        raise RuntimeError("No stories with usable images. The existing deployment was not replaced.")

    output.mkdir(parents=True, exist_ok=True)
    for filename, _ in ASSETS.values():
        if filename != "index.html":
            destination = output / filename
            destination.parent.mkdir(parents=True, exist_ok=True)
            copy2(ROOT / "public" / filename, destination)
    html = (ROOT / "public/index.html").read_text(encoding="utf-8")
    (output / "index.html").write_text(snapshot_html(html), encoding="utf-8")
    theme = blogger_theme(html, base)
    (output / "blogger-theme.xml").write_text(theme, encoding="utf-8")
    (output / "blogger-theme.txt").write_text(theme, encoding="utf-8")
    payload = {"updatedAt": datetime.now(timezone.utc).isoformat(), "articles": stories}
    (output / "news.json").write_text(json.dumps(payload, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"Built {len(stories)} stories from {len({story['source'] for story in stories})} publishers.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default="_site", type=Path)
    parser.add_argument("--site-url", required=True, help="The static site's URL, including any repository path.")
    options = parser.parse_args()
    build(options.output.resolve(), options.site_url)


if __name__ == "__main__":
    main()
