const $ = (selector, root = document) => root.querySelector(selector);
const element = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

const moduleUrl = new URL(import.meta.url);
const snapshotMode = moduleUrl.searchParams.get("feed") === "snapshot";
const appAsset = path => new URL(path, moduleUrl).href;
const keys = { read: "brief.read", cache: snapshotMode ? "brief.feed.en-US.snapshot" : "brief.feed.en-US.embedded.photos.v3" };
const numbers = new Intl.NumberFormat("en-US");
const relative = new Intl.RelativeTimeFormat("en-US", { numeric: "always" });
const countLabel = (count, singular, plural = `${singular}s`) =>
  `${numbers.format(count)} ${count === 1 ? singular : plural}`;
const dateFormat = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short" });
const sentenceSegmenter = typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter("en-US", { granularity: "sentence" })
  : null;
const CARD_DESCRIPTION_LENGTH = 260;
const content = $("#content");
const deck = $("#deck");
const reader = $("#reader");
const readerPreview = $("#reader-preview");
const readerEmbedded = $("#reader-embedded");
const readerFrame = $("#reader-frame");
const readerSourceStatus = $("#reader-source-status");
const shareCard = $("#share-card");
const notice = $("#notice");
const refreshButtons = document.querySelectorAll("[data-refresh-news]");
const sections = new Map([...document.querySelectorAll(".view")].map(node => [node.id, node]));
let feed = [];
let visible = 0;
let position = 0;
let sectionsByCategory = new Map();
let activeView = "";
let directoryLoaded = false;
let directoryPromise;
let refreshPromise;
let noticeTimer;
let scrollTimer;
let openedArticle;
let publisherOrigins;
let publisherPage;
let preloadFrameRequest = 0;
let readerReturnFocus;
let swipe;
let articleToShare;
let cardFile;

function readList(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function store(key, value) {
  try {
    if (value.length) localStorage.setItem(key, JSON.stringify(value));
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

let read = new Set(readList(keys.read).filter(id => typeof id === "string"));

function validUrl(value) {
  if (typeof value !== "string") return "";
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function validArticle(article) {
  return article && typeof article.id === "string" && typeof article.title === "string"
    && typeof article.source === "string" && validUrl(article.link);
}

function notify(message) {
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { notice.hidden = true; }, 3000);
}

function relativeTime(timestamp) {
  if (!Number.isFinite(timestamp) || timestamp <= 0 || timestamp > 8.64e15) return "Recent";
  const minutes = Math.floor((Date.now() - timestamp) / 60000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return relative.format(-minutes, "minute");
  if (minutes < 1440) return relative.format(-Math.floor(minutes / 60), "hour");
  return dateFormat.format(timestamp);
}

function storyImageUrl(article) {
  const value = article.imageUrl;
  if (typeof value === "string" && value.startsWith("/api/photos/cbs/")) {
    return new URL(value, location.origin).href;
  }
  return validUrl(value);
}

function photo(article) {
  const frame = element("div", "photo");
  const url = storyImageUrl(article);
  const showFallback = () => frame.replaceChildren(element("span", "photo-fallback", article.source));
  if (!url) {
    showFallback();
    return frame;
  }

  const spinner = element("span", "photo-spinner");
  spinner.setAttribute("aria-hidden", "true");
  const image = element("img");
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.addEventListener("load", () => spinner.remove(), { once: true });
  image.addEventListener("error", showFallback, { once: true });
  frame.append(image, spinner);
  image.src = url;
  return frame;
}

function sourceLink(article, label, className) {
  const link = element("a", className, label);
  link.href = validUrl(article.link);
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  return link;
}

function previewLink(article, label) {
  const link = sourceLink(article, label);
  link.addEventListener("click", event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    openReader(article);
  });
  return link;
}

async function share(item) {
  const details = { title: item.title, url: item.link };
  try {
    if (navigator.share) {
      await navigator.share(details);
      return;
    }
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(details.url);
      notify("Link copied.");
      return;
    }
  } catch (error) {
    if (error.name === "AbortError") return;
  }
  window.prompt("Copy this link to share it", details.url);
}

function loadImage(url, crossOrigin = false) {
  if (!url) return Promise.resolve(null);
  return new Promise(resolve => {
    const image = new Image();
    const deadline = setTimeout(() => resolve(null), 3500);
    if (crossOrigin) image.crossOrigin = "anonymous";
    image.onload = () => {
      clearTimeout(deadline);
      resolve(image);
    };
    image.onerror = () => {
      clearTimeout(deadline);
      resolve(null);
    };
    image.src = url;
  });
}

async function makeShareCard(article) {
  const [mark, picture] = await Promise.all([
    loadImage(appAsset("assets/mark.svg"), true),
    loadImage(storyImageUrl(article), true),
    document.fonts.ready,
  ]);
  const canvas = element("canvas");
  canvas.width = 900;
  canvas.height = 1600;
  const context = canvas.getContext("2d");
  context.fillStyle = "#14100f";
  context.fillRect(0, 0, 900, 950);
  context.fillStyle = "#b22222";
  context.fillRect(0, 0, 900, 6);
  if (mark) context.drawImage(mark, 35, 22, 48, 48);
  context.fillStyle = "#f6f1ea";
  context.font = "bold 32px system-ui";
  context.fillText("The Brief", 96, 57);

  if (picture) {
    const scale = Math.max(900 / picture.width, 740 / picture.height);
    const width = picture.width * scale;
    const height = picture.height * scale;
    context.save();
    context.beginPath();
    context.rect(0, 86, 900, 740);
    context.clip();
    context.drawImage(picture, (900 - width) / 2, 86 + (740 - height) / 2, width, height);
    context.restore();
  } else {
    const gradient = context.createLinearGradient(0, 86, 900, 826);
    gradient.addColorStop(0, "#5e2420");
    gradient.addColorStop(1, "#211614");
    context.fillStyle = gradient;
    context.fillRect(0, 86, 900, 740);
    if (mark) context.drawImage(mark, 375, 381, 150, 150);
  }

  context.fillStyle = "#f27769";
  context.font = '700 28px system-ui';
  context.fillText(article.categoryLabel || "Latest", 42, 911, 816);
  context.fillStyle = "#f6f1ea";
  context.font = '800 60px system-ui';
  const lines = [];
  let line = "";
  for (const word of article.title.split(/\s+/)) {
    const next = line ? `${line} ${word}` : word;
    if (line && context.measureText(next).width > 816) {
      lines.push(line);
      line = word;
    } else {
      line = next;
    }
  }
  if (line) lines.push(line);
  const displayed = lines.slice(0, 5);
  if (lines.length > 5) displayed[4] += "…";
  displayed.forEach((text, index) => context.fillText(text, 42, 1021 + index * 85, 816));
  context.fillStyle = "#b9afa6";
  context.font = '600 27px system-ui';
  context.fillText(`Source · ${article.source}`, 42, 1510, 816);

  const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
  return blob ? new File([blob], "the-brief-news.png", { type: "image/png" }) : null;
}

async function openShareCard(article) {
  articleToShare = article;
  cardFile = null;
  const imageButton = $("#share-image");
  imageButton.disabled = true;
  imageButton.textContent = "Creating story card…";
  shareCard.showModal();
  try {
    const file = await makeShareCard(article);
    if (!shareCard.open || articleToShare !== article) return;
    cardFile = file;
    imageButton.disabled = !file;
    imageButton.textContent = file ? "Share or download story card" : "Could not create story card.";
  } catch {
    imageButton.textContent = "Could not create story card.";
  }
}

async function exportCard() {
  if (!cardFile) return;
  if (navigator.canShare?.({ files: [cardFile] })) {
    try {
      await navigator.share({ files: [cardFile], title: articleToShare.title, url: articleToShare.link });
      return;
    } catch (error) {
      if (error.name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(cardFile);
  const download = element("a");
  download.href = url;
  download.download = cardFile.name;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function markRead(article) {
  if (!article || read.has(article.id)) return;
  read = new Set([...readList(keys.read).filter(id => typeof id === "string"), article.id].slice(-500));
  store(keys.read, [...read]);
}

function resetReaderPanels() {
  reader.classList.remove("reader-publisher");
  readerEmbedded.hidden = true;
  readerPreview.hidden = false;
}

function clearPublisher() {
  publisherPage = null;
  readerFrame.replaceChildren();
}

function updatePublisherStatus(status) {
  readerSourceStatus.hidden = status === "ready";
  readerSourceStatus.textContent = status === "unavailable"
    ? "Publisher page unavailable."
    : "Loading publisher website…";
}

async function preloadPublisher(article) {
  const url = validUrl(article.link);
  if (publisherPage?.url === url) {
    updatePublisherStatus(publisherPage.status);
    return;
  }

  clearPublisher();
  const page = { url, status: "loading" };
  publisherPage = page;
  updatePublisherStatus(page.status);
  const origin = url ? new URL(url).origin : "";
  let allowed = [];
  try {
    publisherOrigins ??= fetch(appAsset("publisher-embeds.json")).then(response => {
      if (!response.ok) throw new Error("Publisher list unavailable");
      return response.json();
    });
    allowed = await publisherOrigins;
  } catch {
    publisherOrigins = undefined;
  }
  if (publisherPage !== page) return;
  if (origin === location.origin || !allowed.includes(origin)) {
    page.status = "unavailable";
    updatePublisherStatus(page.status);
    return;
  }

  const frame = element("iframe");
  frame.title = `Original article from ${article.source}`;
  frame.loading = "eager";
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  frame.referrerPolicy = "no-referrer";
  frame.addEventListener("load", () => {
    if (publisherPage !== page) return;
    page.status = "ready";
    updatePublisherStatus(page.status);
  }, { once: true });
  frame.src = url;
  readerFrame.replaceChildren(frame);
}

function schedulePublisherPreload() {
  if (preloadFrameRequest) return;
  preloadFrameRequest = requestAnimationFrame(() => {
    preloadFrameRequest = 0;
    if (activeView !== "home" || deck.hidden || reader.open || document.hidden) return;
    const bounds = deck.getBoundingClientRect();
    const card = document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height * 0.42)
      ?.closest(".card");
    const article = card && feed.find(item => item.id === card.dataset.id);
    if (article) preloadPublisher(article);
  });
}

function activateReader() {
  markRead(openedArticle);
  sections.get(activeView).inert = true;
  reader.inert = false;
  $("#reader-close").focus({ preventScroll: true });
}

function openReader(article, { original = false, staged = false } = {}) {
  if (!reader.open) readerReturnFocus = staged ? deck : document.activeElement;
  resetReaderPanels();
  openedArticle = article;
  reader.inert = staged;
  $("#reader-source").textContent = article.source;
  $("#reader-title").textContent = article.title;
  if (original) {
    reader.classList.add("reader-publisher");
    readerPreview.hidden = true;
    readerEmbedded.hidden = false;
  } else {
    $("#reader-summary").textContent = article.description || "";
    $("#reader-summary").hidden = !article.description;
    $("#reader-photo").replaceChildren(photo(article));
    $("#reader-link").href = validUrl(article.link);
    const relatedPanel = $("#reader-related");
    relatedPanel.replaceChildren();
    const related = (sectionsByCategory.get(article.category) || []).filter(item => item.id !== article.id).slice(0, 2);
    if (related.length) {
      const list = element("section", "related");
      list.append(element("h3", "", "Related stories"));
      for (const item of related) list.append(previewLink(item, item.title));
      relatedPanel.append(list);
    }
  }
  if (!reader.open) reader.show();
  reader.scrollTop = 0;
  if (!staged) activateReader();
  if (original) {
    if (!publisherOrigins && publisherPage?.status === "unavailable") clearPublisher();
    preloadPublisher(article);
  }
}

function clearReaderSwipe() {
  for (const animation of swipe?.animations || []) animation.cancel();
  swipe = null;
  content.classList.remove("reader-reveal");
  content.style.removeProperty("--reader-shift");
}

function closeReader({ restoreFocus = true } = {}) {
  if (!reader.open) return;
  const focus = readerReturnFocus;
  readerReturnFocus = null;
  resetReaderPanels();
  reader.close();
  reader.inert = false;
  clearReaderSwipe();
  sections.get(activeView).inert = false;
  if (restoreFocus && focus?.isConnected) focus.focus({ preventScroll: true });
  schedulePublisherPreload();
}

function cardDescription(description) {
  const text = typeof description === "string" ? description.trim() : "";
  if (text.length <= CARD_DESCRIPTION_LENGTH) return text;

  const segments = sentenceSegmenter
    ? Array.from(sentenceSegmenter.segment(text), item => item.segment)
    : text.match(/[\s\S]+?[.!?…]+["'”’)\]]*(?:\s+|$)/gu) || [];
  let prefix = "";
  let excerpt = "";
  for (const segment of segments) {
    prefix += segment;
    const candidate = prefix.trimEnd();
    if (!/[.!?…]["'”’)\]]*$/u.test(candidate)
        || /\b(?:Mr|Mrs|Ms|Dr|Prof|Rev|Sen|Rep|Gov|Gen|Lt|Col|Sgt|Capt)\.$/i.test(candidate)) continue;
    if (candidate.length > CARD_DESCRIPTION_LENGTH) return excerpt || candidate;
    excerpt = candidate;
  }
  return excerpt;
}

function renderCard(article) {
  const card = element("article", "card");
  card.dataset.id = article.id;
  const body = element("div", "card-body");
  const meta = element("div", "card-meta");
  meta.append(element("span", "category", article.categoryLabel || "Latest"));
  const time = element("time", "", relativeTime(article.timestamp));
  if (Number.isFinite(article.timestamp) && article.timestamp > 0 && article.timestamp <= 8.64e15) {
    time.dateTime = new Date(article.timestamp).toISOString();
  }
  meta.append(time);
  const headline = element("h2");
  headline.append(previewLink(article, article.title));
  const byline = element("p", "byline");
  byline.append(element("span", "", "Source ·"), article.source);
  body.append(meta, headline);
  const description = cardDescription(article.description);
  if (description) body.append(element("p", "card-summary", description));
  body.append(byline, element("p", "card-swipe-hint", "Swipe left for full news"));

  card.append(photo(article), body);
  return card;
}

function arrange(items, previousSource) {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.source)) groups.set(item.source, []);
    groups.get(item.source).push(item);
  }
  // Give each publisher a first card before longer feeds fill the deck.
  const firstRound = [...groups];
  if (firstRound.length > 1 && firstRound[0][0] === previousSource) {
    firstRound.push(firstRound.shift());
  }
  const result = firstRound.map(([source, group]) => {
    const article = group.shift();
    if (!group.length) groups.delete(source);
    return article;
  });
  let last = result.at(-1)?.source ?? previousSource;
  while (groups.size) {
    const ranked = [...groups].sort((a, b) => b[1].length - a[1].length);
    const [source, group] = ranked.find(([name]) => name !== last) || ranked[0];
    result.push(group.shift());
    if (!group.length) groups.delete(source);
    last = source;
  }
  return result;
}

function uniqueStories(current, fresh) {
  const titleKey = item => item.title.toLowerCase().replace(/\p{P}+/gu, " ").replace(/\s+/g, " ").trim();
  const ids = new Set(current.map(item => item.id));
  const headlines = new Set(current.map(titleKey));
  return fresh.filter(item => {
    const headline = titleKey(item);
    if (ids.has(item.id) || headlines.has(headline)) return false;
    ids.add(item.id);
    headlines.add(headline);
    return true;
  });
}

function appendCards(until) {
  const end = Math.min(until, feed.length);
  if (visible >= end) return;
  const fragment = document.createDocumentFragment();
  for (const article of feed.slice(visible, end)) fragment.append(renderCard(article));
  deck.append(fragment);
  visible = end;
}

function displayFeed(items, { replace = false } = {}) {
  if (!items.length && !feed.length) return;
  if (replace) {
    feed = [];
    visible = 0;
    position = 0;
    deck.replaceChildren();
  }
  const additions = uniqueStories(feed, items);
  // Keep the current card and a bounded number of earlier cards in a long session.
  if (feed.length + additions.length > 400 && position > 40) {
    const removed = position - 40;
    const current = deck.children[position];
    const offset = current.offsetTop - deck.scrollTop;
    for (let index = 0; index < removed; index++) deck.firstElementChild.remove();
    feed = feed.slice(removed);
    visible -= removed;
    position -= removed;
    deck.scrollTop = current.offsetTop - offset;
  }
  feed.push(...arrange(additions, feed.at(-1)?.source).slice(0, 400 - feed.length));
  sectionsByCategory = new Map();
  for (const item of feed) {
    if (!sectionsByCategory.has(item.category)) sectionsByCategory.set(item.category, []);
    sectionsByCategory.get(item.category).push(item);
  }
  appendCards(Math.max(12, position + 5));
  deck.hidden = false;
  $("#feed-status").hidden = true;
  if (activeView === "home") markRead(feed[position]);
  schedulePublisherPreload();
}

function settle() {
  if (activeView !== "home" || deck.hidden) return;
  const midpoint = deck.getBoundingClientRect().top + deck.clientHeight * 0.42;
  const index = [...deck.children].findIndex(card => card.getBoundingClientRect().bottom > midpoint);
  if (index < 0) return;
  position = index;
  markRead(feed[position]);
  if (position >= visible - 4) appendCards(visible + 12);
  if (position >= feed.length - 3 && Date.now() - lastRefresh >= 120000) refreshNews();
}

function step(direction) {
  const next = Math.max(0, Math.min(feed.length - 1, position + direction));
  appendCards(next + 1);
  const card = deck.children[next];
  if (!card) return;
  deck.scrollTo({
    top: card.offsetTop,
    behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
  });
}

function showFeedStatus(message, canRetry) {
  const status = $("#feed-status");
  status.replaceChildren(element("p", "", message));
  if (canRetry) {
    const retry = element("button", "primary", "Try again");
    retry.type = "button";
    retry.addEventListener("click", () => refreshNews({ manual: true }));
    status.append(retry);
  }
  status.hidden = false;
}

let lastRefresh = 0;
async function refreshNews({ manual = false } = {}) {
  if (refreshPromise) return refreshPromise;
  for (const button of refreshButtons) button.disabled = true;
  if (!feed.length) showFeedStatus("Loading news…", false);
  refreshPromise = (async () => {
    try {
      const response = await fetch(appAsset(snapshotMode ? "news.json" : "api/news"), { cache: "no-store", signal: AbortSignal.timeout(65000) });
      if (!response.ok) throw new Error("Feed unavailable");
      const { articles } = await response.json();
      const available = articles.filter(validArticle);
      if (!available.length) throw new Error("No articles");
      const unseen = available.filter(item => !read.has(item.id));
      // The last batch remains readable when every current story has been seen.
      displayFeed(unseen.length ? unseen : available, { replace: !feed.length });
      store(keys.cache, [...feed.slice(position, position + 90), ...available]
        .filter((item, index, all) => all.findIndex(other => other.id === item.id) === index).slice(0, 150));
      if (manual) notify("News refreshed.");
    } catch {
      if (!feed.length) showFeedStatus("Could not load news.", true);
      else if (manual) notify("Could not refresh news.");
    } finally {
      lastRefresh = Date.now();
      for (const button of refreshButtons) button.disabled = false;
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

function directoryTile(site) {
  const tile = sourceLink({ link: site.url }, "", "paper-tile");
  const plate = element("span", "paper-plate");
  plate.setAttribute("aria-hidden", "true");
  const fallback = element("span", "", site.name);
  const favicon = element("img");
  favicon.alt = "";
  favicon.loading = "lazy";
  favicon.referrerPolicy = "no-referrer";
  const host = new URL(site.url).hostname.replace(/^www\./, "");
  favicon.src = `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}`;
  favicon.addEventListener("load", () => { fallback.hidden = true; }, { once: true });
  favicon.addEventListener("error", () => favicon.remove(), { once: true });
  plate.append(fallback, favicon);
  tile.append(plate, element("span", "", site.name));
  return tile;
}

async function loadDirectory() {
  if (directoryLoaded || directoryPromise) return directoryPromise;
  directoryPromise = (async () => {
    try {
      const response = await fetch(appAsset("directory.json"));
      if (!response.ok) throw new Error("Directory unavailable");
      const directory = await response.json();
      const directoryCount = directory.reduce((total, group) => total + group.sites.length, 0);
      $("#directory-count").textContent = countLabel(directoryCount, "news source");
      $("#directory").replaceChildren(...directory.map(group => {
        const section = element("section", "directory-section");
        const title = element("h2", "", group.title);
        title.append(element("span", "", numbers.format(group.sites.length)));
        const grid = element("div", "directory-grid");
        grid.append(...group.sites.map(directoryTile));
        section.append(title, grid);
        return section;
      }));
      directoryLoaded = true;
    } catch {
      const retry = element("button", "primary", "Try again");
      retry.addEventListener("click", loadDirectory);
      $("#directory").replaceChildren(element("p", "", "Could not load the source directory."), retry);
    } finally {
      directoryPromise = null;
    }
  })();
  return directoryPromise;
}

function route() {
  if (location.hash === "#content") return;
  const requested = location.hash.slice(1);
  const view = sections.has(requested) ? requested : "home";
  if (view === activeView) return;
  const firstRoute = !activeView;
  if (reader.open) closeReader({ restoreFocus: false });
  activeView = view;
  if (shareCard.open) shareCard.close();
  for (const [name, section] of sections) section.hidden = name !== view;
  for (const link of document.querySelectorAll(".nav a")) {
    if (link.dataset.view === view) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (view === "home" && feed.length) {
    const scrollTarget = deck.children[position];
    if (scrollTarget) deck.scrollTop = scrollTarget.offsetTop;
    settle();
    schedulePublisherPreload();
  }
  if (view !== "home") clearPublisher();
  if (view === "papers") loadDirectory();
  window.scrollTo(0, 0);
  if (!firstRoute) content.focus({ preventScroll: true });
}

function updateReaderSwipeDistance(distance) {
  swipe.distance = Math.min(deck.clientWidth, Math.max(0, distance));
  content.style.setProperty("--reader-shift", `${swipe.distance}px`);
}

function readerSwipeThreshold() {
  return Math.min(110, deck.clientWidth * .28);
}

async function finishReaderSwipe(open) {
  const gesture = swipe;
  if (!gesture || gesture.animations) return;
  if (!content.classList.contains("reader-reveal")) {
    clearReaderSwipe();
    return;
  }
  const width = deck.clientWidth;
  const from = gesture.distance;
  const to = open ? width : 0;
  const committed = open !== Boolean(gesture.fromReader);
  const options = {
    duration: matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : committed ? 260 : 180,
    easing: "cubic-bezier(.2, .65, .3, 1)",
    fill: "forwards",
  };
  gesture.animations = [
    deck.animate([{ transform: `translateX(${-from}px)` }, { transform: `translateX(${-to}px)` }], options),
    reader.animate([{ transform: `translateX(${width - from}px)` }, { transform: `translateX(${width - to}px)` }], options),
  ];
  await Promise.allSettled(gesture.animations.map(animation => animation.finished));
  if (swipe !== gesture) return;
  if (open) {
    clearReaderSwipe();
    activateReader();
  } else {
    closeReader({ restoreFocus: Boolean(gesture.fromReader) });
  }
}

deck.addEventListener("touchstart", event => {
  if (reader.open || event.touches.length !== 1) {
    if (swipe) finishReaderSwipe(false);
    return;
  }
  const card = event.target.closest(".card");
  const article = card ? feed.find(item => item.id === card.dataset.id) : feed[position];
  if (!article) return;
  const { identifier, clientX, clientY } = event.touches[0];
  swipe = { article, identifier, x: clientX, y: clientY, distance: 0 };
}, { passive: true });

deck.addEventListener("touchmove", event => {
  if (!swipe || swipe.animations) return;
  const touch = [...event.touches].find(item => item.identifier === swipe.identifier);
  if (!touch) return;
  const dx = swipe.x - touch.clientX;
  const dy = Math.abs(swipe.y - touch.clientY);
  if (!content.classList.contains("reader-reveal")) {
    if (dy > 12 && dy >= Math.abs(dx)) {
      swipe = null;
      return;
    }
    if (dx < 12 || dx < dy * 1.3) return;
    content.classList.add("reader-reveal");
    openReader(swipe.article, { original: true, staged: true });
  }
  if (event.cancelable) event.preventDefault();
  updateReaderSwipeDistance(dx);
}, { passive: false });

deck.addEventListener("touchend", event => {
  if (!swipe || ![...event.changedTouches].some(touch => touch.identifier === swipe.identifier)) return;
  if (content.classList.contains("reader-reveal") && event.cancelable) event.preventDefault();
  finishReaderSwipe(swipe.distance >= readerSwipeThreshold());
});
deck.addEventListener("touchcancel", () => finishReaderSwipe(false));

let readerTouch;
reader.addEventListener("touchstart", event => {
  readerTouch = event.touches.length === 1 ? event.touches[0] : null;
  if (!readerTouch && swipe?.fromReader) finishReaderSwipe(true);
}, { passive: true });
reader.addEventListener("touchmove", event => {
  if (!readerTouch || swipe?.animations || !reader.classList.contains("reader-publisher")) return;
  const touch = [...event.touches].find(item => item.identifier === readerTouch.identifier);
  if (!touch) return;
  const dx = touch.clientX - readerTouch.clientX;
  const dy = Math.abs(touch.clientY - readerTouch.clientY);
  if (!swipe?.fromReader) {
    if (dy > 12 && dy >= Math.abs(dx)) {
      readerTouch = null;
      return;
    }
    if (dx < 12 || dx < dy * 1.3) return;
    swipe = { fromReader: true, distance: deck.clientWidth };
    content.classList.add("reader-reveal");
  }
  if (event.cancelable) event.preventDefault();
  updateReaderSwipeDistance(deck.clientWidth - dx);
}, { passive: false });
reader.addEventListener("touchcancel", () => {
  readerTouch = null;
  if (swipe?.fromReader) finishReaderSwipe(true);
});
reader.addEventListener("touchend", event => {
  const start = readerTouch;
  readerTouch = null;
  if (!start) return;
  const touch = [...event.changedTouches].find(item => item.identifier === start.identifier);
  if (!touch) return;
  if (swipe?.fromReader) {
    if (event.cancelable) event.preventDefault();
    finishReaderSwipe(deck.clientWidth - swipe.distance < readerSwipeThreshold());
    return;
  }
  const x = touch.clientX - start.clientX;
  if (x > 70 && x > Math.abs(touch.clientY - start.clientY) * 1.4) {
    if (event.cancelable) event.preventDefault();
    closeReader();
  }
});

for (const link of document.querySelectorAll(".nav a[data-view]")) {
  link.addEventListener("click", event => {
    if (!reader.open || link.dataset.view !== activeView
        || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    closeReader();
  });
}
window.addEventListener("hashchange", route);
window.addEventListener("storage", event => {
  if (event.key === keys.read || event.key === null) {
    read = new Set(readList(keys.read));
  }
});
deck.addEventListener("scroll", () => {
  schedulePublisherPreload();
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(settle, 100);
}, { passive: true });
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && reader.open && !shareCard.open) {
    closeReader();
    return;
  }
  if (activeView !== "home" || reader.open || shareCard.open || deck.hidden
      || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  const direction = { ArrowUp: -1, PageUp: -1, ArrowDown: 1, PageDown: 1 }[event.key];
  if (direction && !event.target.closest(".card-body")) {
    event.preventDefault();
    step(direction);
  }
});
$("#share-link").addEventListener("click", () => share(articleToShare));
$("#share-image").addEventListener("click", exportCard);
$("#reader-close").addEventListener("click", () => closeReader());
$("#reader-share").addEventListener("click", () => openShareCard(openedArticle));
for (const button of refreshButtons) {
  button.addEventListener("click", () => refreshNews({ manual: true }));
}
window.addEventListener("resize", schedulePublisherPreload, { passive: true });
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) schedulePublisherPreload();
  if (!document.hidden && Date.now() - lastRefresh >= 1800000) refreshNews();
});
setInterval(() => { if (!document.hidden) refreshNews(); }, 1800000);

route();
const cached = readList(keys.cache).filter(validArticle);
const unreadCache = cached.filter(item => !read.has(item.id));
displayFeed(unreadCache.length ? unreadCache : cached);
refreshNews();
