// Batch downloader: scans a chat's DOM for media/documents and saves selections into one chosen folder,
// remembering what was already downloaded so nothing is fetched twice.
(function () {
  const log = (...args) => console.log("[Tel Download][batch]", ...args);
  const fetchMediaPart = globalThis[Symbol.for("telegram-auto.fetch-media-part")];
  const STREAM_CHUNK_BYTES = 512 * 1024;
  const CONCURRENCY = 3;
  const MIN_SIZE = 60; // px; smaller media are avatars, emoji, reply previews
  const EXCLUDE =
    ".avatar, .Avatar, .sticker, .media-sticker, .StickerView, .custom-emoji, .emoji, .reaction, .Reaction, .blur, .reply, .Reply, #tel-batch-root";

  // ---------- IndexedDB (page origin): chosen folder + keys of everything already downloaded ----------
  const db = new Promise((resolve, reject) => {
    const open = indexedDB.open("tel-batch-download", 2);
    open.onupgradeneeded = () => {
      for (const name of ["kv", "done"]) {
        if (!open.result.objectStoreNames.contains(name)) open.result.createObjectStore(name);
      }
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  const idb = (store, mode, fn) =>
    db.then(
      (d) =>
        new Promise((resolve, reject) => {
          const req = fn(d.transaction(store, mode).objectStore(store));
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        })
    );
  const done = new Map(); // key -> file name it was saved as
  const markDone = (key, name) => {
    done.set(key, name);
    idb("done", "readwrite", (s) => s.put({ name, at: Date.now() }, key)).catch((e) => log("history save failed", e));
  };

  // ---------- Discovery from the open chat and media viewer ----------
  const sanitize = (value, limit = 120) => {
    const name = String(value ?? "").replace(/[\\/:*?"<>|\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "_")
      .trim().slice(0, limit).toWellFormed().replace(/[. ]+$/g, "");
    const stem = name.split(".", 1)[0].trimEnd();
    return /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(stem)
      ? `_${name}` : name;
  };

  const chatTitle = () =>
    (
      document.querySelector(".chat-info .peer-title, .MiddleHeader .fullName, .ChatInfo .fullName, .ChatInfo .title")
        ?.textContent || ""
    ).trim() || "Chat";

  const messageId = (el) => {
    const msg = el.closest("[data-mid], [data-message-id]") || el.closest(".Message, .message, .bubble");
    if (!msg) return 0;
    return Number(msg.dataset.mid || msg.dataset.messageId || msg.id.replace(/\D/g, "")) || 0;
  };

  const messageCaption = (el, cache) => {
    const textSelector = "[data-message-text-source]";
    const selectors = [
      ".message-caption", ".message-text", ".text-content", ".translatable-message",
      ".caption", ".text", "p", "[class*='messageText']", "[class*='MessageText']",
      "[class*='message-text']", "[class*='text-content']", "[class*='caption']",
    ];
    const normalize = (value) => value
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    // Telegram sometimes places the media and its caption in sibling wrappers.
    // Walk outward through the message containers rather than trusting the
    // nearest .bubble to contain both.
    for (let message = el.parentElement, depth = 0;
      message && depth < 8 && !message.matches(".MessageList, .bubbles, .bubbles-inner");
      message = message.parentElement, depth++) {
      if (!message.matches(".bubble, .Message, .message, [data-mid], [data-message-id]")) continue;
      if (cache.has(message)) {
        const text = cache.get(message);
        if (text) return text;
        continue;
      }
      const source = message.querySelector(textSelector);
      if (source) {
        const text = normalize(source.innerText || source.textContent || "").slice(0, 4000);
        if (text) {
          cache.set(message, text);
          return text;
        }
      }
      let best = "";
      let bestNode;
      for (const node of message.querySelectorAll(selectors.join(","))) {
        if (node.closest("button, time, .time, .date, .reactions, .reply, .forwarded")) continue;
        const text = normalize(node.innerText || node.textContent || "");
        if (text.length > best.length || (text && text.length === best.length && text !== best &&
          selectors.findIndex(selector => node.matches(selector)) < selectors.findIndex(selector => bestNode.matches(selector)))) {
          best = text;
          bestNode = node;
        }
      }
      const caption = best.slice(0, 4000);
      cache.set(message, caption);
      if (caption) return caption;
    }
    return "";
  };

  const getMessageRoot = () => {
    const isWebK = location.hostname === "webk.telegram.org" || location.pathname.startsWith("/k/");
    if (isWebK) {
      const chatScroller = [...document.querySelectorAll(".bubbles-scrollable")].find(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
      });
      if (chatScroller) return chatScroller.querySelector(".bubbles-inner:not(.bubbles-remover)") || chatScroller;
    }
    const selectors = isWebK
      ? [".bubbles-inner:not(.bubbles-remover)", ".bubbles", ".messages-container", ".MessageList", "[class*='MessageList']"]
      : [".MessageList", "[class*='MessageList']", ".bubbles-inner:not(.bubbles-remover)", ".bubbles", ".messages-container"];
    for (const selector of selectors) {
      const visible = [...document.querySelectorAll(selector)].find(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility !== "hidden";
      });
      if (visible) return visible;
    }
    return document.querySelector("main") || document.body;
  };

  const streamInfo = (url) => {
    try {
      const path = new URL(url, document.baseURI).pathname;
      return JSON.parse(decodeURIComponent(path.split("/").pop()));
    } catch {
      return null;
    }
  };

  const cachedVideoSource = item => {
    if (item.type !== "video" || !item.mid || item.n !== 1 ||
        !(location.pathname.startsWith("/k/") || location.hostname === "webk.telegram.org")) return null;
    const peer = window.appImManager?.chat?.peerId;
    const routePeer = location.hash.match(/^#(-?\d+)(?:$|[_/?])/)?.[1];
    const proxy = window.apiManagerProxy;
    if (!peer || (routePeer && routePeer !== String(peer)) || typeof proxy?.getMessageByPeer !== "function") return null;
    try {
      const message = proxy.getMessageByPeer(peer, item.mid);
      const media = message?.media;
      const doc = media?.document;
      if (message?.mid !== item.mid || (message.peerId && String(message.peerId) !== String(peer)) ||
          message.grouped_id || media?._ !== "messageMediaDocument" ||
          media.pFlags?.spoiler || media.spoiler || !doc?.mime_type?.startsWith("video/") ||
          !doc.id || !doc.dc_id || !doc.access_hash || !doc.file_reference?.length || !doc.size) return null;
      const sourceDocumentId = streamInfo(item.src || item.rejectedSource)?.location?.id;
      const knownDocumentId = item.key.startsWith("doc:") ? item.key.slice(4) : sourceDocumentId;
      if (knownDocumentId && String(doc.id) !== String(knownDocumentId)) return null;
      const source = "stream/" + encodeURIComponent(JSON.stringify({
        dcId: doc.dc_id,
        location: { _: "inputDocumentFileLocation", id: String(doc.id), access_hash: String(doc.access_hash),
          file_reference: Array.from(doc.file_reference) },
        size: doc.size, mimeType: doc.mime_type, fileName: doc.file_name,
      }));
      return { src: new URL(source, document.baseURI).href, name: sanitize(doc.file_name), bytes: doc.size };
    } catch {
      return null;
    }
  };

  const hashText = (value) => {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    return (hash >>> 0).toString(36);
  };

  const moduleFor = (type) => type === "video" ? "Vídeos" : type === "file" ? "Arquivos" : "Fotos";
  const chatFolderName = () => `Chat - ${sanitize(chatTitle()) || "Chat"}`;
  const itemFolderName = (item) =>
    sanitize(String(item.title || "").split(/\n/)[0], 80) || moduleFor(item.type);
  const relativeFolder = (item, organization) => {
    if (item.type === "video" || organization === "flat") return "";
    const folders = [chatFolderName()];
    if (organization === "post") folders.push(itemFolderName(item));
    folders.push(moduleFor(item.type));
    return folders.join("/");
  };
  const batchFolder = (items, organization) => {
    if (organization === "flat" || items.every(item => item.type === "video")) return "";
    if (items.length === 1) return relativeFolder(items[0], organization);
    if (items.some(item => item.type === "video")) return "vídeos na pasta escolhida · demais mídias em subpastas";
    return organization === "post" ? "chat / postagem / tipo" : "chat / tipo";
  };
  const DOCUMENT_EXTENSIONS = new Set((
    "7z apk appx bin bz2 cab csv dat db dmg doc docm docx epub exe gz heic iso jar js json m4a mdb mobi " +
    "odp ods odt pages pdf ppt pptm pptx psd rar rtf sqlite tar tif tiff ts txt vcf xls xlsb xlsm xlsx " +
    "xml xps xz zip zst ai eps otf ttf woff woff2 pem crt cer p12 pfx apk deb rpm pkg msi sql log md"
  ).split(" "));
  const fileExtension = (name) => String(name || "").match(/\.([a-z0-9]{1,12})(?:$|[?#])/i)?.[1]?.toLowerCase() || "";
  const downloadUrl = (source, type) => {
    const value = source?.trim();
    if (!value || value.startsWith("#")) return "";
    try {
      const url = new URL(value, document.baseURI);
      if (url.protocol === "blob:" || (type === "video" && /^data:video\//i.test(value))) return url.href;
      if (url.protocol !== "https:" && url.protocol !== "http:") return "";
      if (url.origin === location.origin && url.pathname === location.pathname && url.search === location.search) return "";
      return url.href;
    } catch {
      return "";
    }
  };
  const nameFromLink = (anchor) => {
    const direct = anchor.getAttribute("download") || anchor.querySelector("[class*='file-name'], [class*='filename'], [class*='document-name']")?.textContent;
    if (direct?.trim()) return sanitize(direct.trim());
    const streamName = streamInfo(anchor.href)?.fileName;
    if (typeof streamName === "string" && streamName.trim()) return sanitize(streamName.trim());
    try {
      const pathName = decodeURIComponent(new URL(anchor.href, location.href).pathname.split("/").pop() || "");
      if (pathName && /\.[a-z0-9]{1,10}$/i.test(pathName)) return sanitize(pathName);
    } catch { /* Use the visible file label below. */ }
    const label = anchor.innerText?.trim().split("\n")[0] || "";
    return sanitize(label) || "arquivo";
  };

  const messageMediaKey = (mid, n) => `msg:${state.chatKey}:${mid}:${n}`;
  const VIDEO_BOX = "[data-testid='message-video'], .media-video-container, .media-round, .video-no-thumbnail, [data-mime-type^='video/'], .media-container:has(> .video-time)";
  const PHOTO_BOX = "[data-testid='message-photo']";
  const EXPLICIT_MEDIA = `${VIDEO_BOX}, ${PHOTO_BOX}`;
  const MEDIA_BOX = `${EXPLICIT_MEDIA}, .album-item, .media-container, .media-inner`;
  const CHAT_MEDIA = `img, video, svg image, ${EXPLICIT_MEDIA}`;
  const mediaBox = (element) => element.closest(EXPLICIT_MEDIA) || element.closest(MEDIA_BOX) || element.closest("foreignObject");
  const imageSource = (image) => image?.currentSrc || image?.src ||
    image?.getAttribute("href") || image?.getAttribute("xlink:href") || "";
  const renderedSize = element => {
    const { width, height } = element.getBoundingClientRect();
    return width > 0 && height > 0 ? Math.min(width, height) : 0;
  };
  const videoSource = (video) => {
    const current = video.currentSrc === location.href ? "" : video.currentSrc;
    const direct = video.getAttribute("src")?.trim() ? video.src : "";
    const usable = source => source && source !== location.href &&
      /^(https?:|blob:|data:video\/)/i.test(source) && !/\.(?:m3u8|mpd)(?:[?#]|$)/i.test(source);
    if (usable(direct)) return direct;
    if (usable(current)) return current;
    for (const node of video.querySelectorAll("source[src]")) {
      if (node.getAttribute("src").trim() && usable(node.src)) return node.src;
    }
    return "";
  };

  // A Telegram thumbnail, player, and loading state are different renderings
  // of the same media slot. Keep their position stable when one replaces another.
  const mediaSlots = scopes => {
    const slots = new Map();
    const singleBoxes = new Map();
    for (const scope of scopes) {
      const elements = scope.matches(CHAT_MEDIA)
        ? [scope, ...scope.querySelectorAll(CHAT_MEDIA)] : scope.querySelectorAll(CHAT_MEDIA);
      for (const element of elements) {
        if (element.closest(EXCLUDE)) continue;
        const box = mediaBox(element);
        const marker = element.matches(EXPLICIT_MEDIA);
        const video = element.matches("video");
        const image = element.matches("img, image");
        if (marker && !video && !image && element.querySelector(EXPLICIT_MEDIA)) continue;
        if (box && !singleBoxes.has(box)) {
          const videoCount = box.querySelectorAll("video").length;
          const images = [...box.querySelectorAll("img, svg image")];
          singleBoxes.set(box, box.matches(EXPLICIT_MEDIA) || (
            !box.querySelector(MEDIA_BOX) && videoCount <= 1 &&
            (videoCount === 1 || images.length <= 1 || images.every(img => img.matches(".media-photo, .full-media, .thumbnail")))
          ));
        }
        const singleSlot = singleBoxes.get(box);
        const anchor = singleSlot || marker ? box : element;
        let slot = slots.get(anchor);
        if (!slot) {
          slot = { anchor, box: singleSlot ? box : null, videos: new Set(), images: new Set(), marker: false };
          slots.set(anchor, slot);
        }
        if (video) slot.videos.add(element);
        if (image) slot.images.add(element);
        if (marker && element.matches(VIDEO_BOX)) slot.marker = true;
      }
    }
    return slots.values();
  };

  const scanDom = (pendingElements, onlyVideo, readyPositions, root = getMessageRoot()) => {
    const found = [];
    const perMid = {};
    const captions = new WeakMap();
    const messageRoots = onlyVideo && root.querySelectorAll(
      `[data-mid="${onlyVideo.mid}"], [data-message-id="${onlyVideo.mid}"]`
    );
    const scopes = messageRoots?.length ? [...messageRoots] : [root];
    for (const { anchor: el, box, videos, images, marker } of mediaSlots(scopes)) {
      if (onlyVideo && messageId(el) !== onlyVideo.mid) continue;
      const mid = onlyVideo?.mid ?? messageId(el);
      const explicitPhoto = box?.matches(PHOTO_BOX);
      const visibleImages = [...images].filter(image => renderedSize(image) >= (explicitPhoto ? 1 : MIN_SIZE) &&
        imageSource(image) && !imageSource(image).startsWith("data:"));
      const fullImage = visibleImages.find(image =>
        !image.matches(".thumbnail, .media-poster"));
      const visibleImage = fullImage || visibleImages[0];
      let player;
      let source = "";
      for (const video of videos) {
        player ??= video;
        source = videoSource(video);
        if (source) {
          player = video;
          break;
        }
      }
      const isVideo = marker || !!player || (box && [...box.querySelectorAll(".video-duration, .video-time")].some(badge => mediaBox(badge) === box));
      const boxVisible = box && renderedSize(box) > 0;
      const playerSize = player ? renderedSize(player) : 0;
      if (!visibleImage && !(explicitPhoto && boxVisible) && playerSize < MIN_SIZE &&
        !(isVideo && mid && (boxVisible || playerSize > 0))) continue;
      const n = (perMid[mid] = (perMid[mid] || 0) + 1);
      if (onlyVideo && (!isVideo || n !== onlyVideo.n)) continue;
      if (readyPositions && (!isVideo || !source || !readyPositions.has(messageMediaKey(mid, n)))) continue;
      let item;
      if (isVideo) {
        const src = source === onlyVideo?.rejectedSource ? "" : source;
        const info = streamInfo(src);
        item = {
          type: "video",
          src,
          thumb: player?.poster || imageSource(visibleImage),
          key: info?.location?.id ? "doc:" + info.location.id : null,
          name: sanitize(info?.fileName) || null,
          bytes: info?.size || 0,
        };
      } else {
        const src = imageSource(fullImage || (explicitPhoto ? null : visibleImage));
        if (!src || src.startsWith("data:")) continue;
        if (visibleImage.classList.contains("thumbnail") && !mid) continue;
        item = { type: "photo", src, thumb: src, key: null };
      }
      // Blob URLs change every session, so key DOM items by chat + message position instead
      item.key = item.key || (mid
        ? messageMediaKey(mid, n)
        : item.src ? `url:${state.chatKey}:${hashText(item.src)}` : null);
      if (!item.key) continue;
      if (item.type === "video" && (onlyVideo || !item.src)) pendingElements?.set(onlyVideo?.key || item.key, el);
      found.push({ ...item, title: messageCaption(el, captions), mid, n });
    }

    if (onlyVideo || readyPositions) return found;
    const fileCards = root.querySelectorAll(
      "a[href], [data-download-url], [data-file-url], [data-file-name], .document-container, .document, .media-document, [class*='document-container'], [class*='document'], [class*='file-card'], [class*='attachment']"
    );
    const seenFileUrls = new Set();
    for (const card of fileCards) {
      if (card.closest(EXCLUDE) || card.offsetWidth < 40 || card.offsetHeight < 30) continue;
      const anchor = card.matches("a[href]") ? card : card.querySelector("a[href], a[download]");
      const linkedUrl = downloadUrl(anchor?.getAttribute("href"));
      const nested = card.querySelector("[data-download-url], [data-file-url]");
      const url = downloadUrl(card.dataset.downloadUrl) || downloadUrl(card.dataset.fileUrl) ||
        downloadUrl(nested?.dataset.downloadUrl) || downloadUrl(nested?.dataset.fileUrl) || linkedUrl;
      if (!url || seenFileUrls.has(url)) continue;
      if (card.querySelector("video") || card.closest(".media-container, .media-inner, .album-item, .media-video-container")) continue;
      const cardClass = typeof card.className === "string" ? card.className : "";
      const fileContainer = card.closest("[class*='document'], [class*='file'], [class*='attachment']");
      const mimeType = card.dataset.mimeType ||
        card.querySelector("[data-mime-type]")?.dataset.mimeType || "";
      const fileName = card.dataset.fileName ||
        card.querySelector("[data-file-name]")?.dataset.fileName || "";
      const isFileCard = !!anchor?.hasAttribute("download") || !!fileContainer ||
        !!fileName || mimeType.startsWith("application/") ||
        DOCUMENT_EXTENSIONS.has(
          fileExtension(fileName) || fileExtension(anchor?.getAttribute("download")) ||
          fileExtension(url) || fileExtension(anchor?.innerText)
        );
      if (!isFileCard && !/document|attachment|file/i.test(cardClass)) continue;
      seenFileUrls.add(url);
      const mid = messageId(card) || messageId(anchor);
      const name = anchor && linkedUrl === url ? nameFromLink(anchor) :
        sanitize(fileName || card.textContent) || "arquivo";
      const fileKey = `file:${state.chatKey}:${mid}:${hashText(url)}`;
      found.push({
        key: fileKey,
        type: "file",
        src: url,
        title: messageCaption(card, captions),
        name,
        thumb: "",
        bytes: Number(card.dataset.size || anchor?.dataset.size || 0) || 0,
        mid,
        n: 1,
      });
    }
    return found;
  };

  const messageScroller = (root) => {
    const chatScroller = root.closest(".bubbles-scrollable");
    if (chatScroller && chatScroller.getBoundingClientRect().height > 0) return chatScroller;
    const candidates = [];
    for (let el = root; el && el !== document.body; el = el.parentElement) {
      const overflow = getComputedStyle(el).overflowY;
      const range = el.scrollHeight - el.clientHeight;
      const visible = el.getBoundingClientRect().height > 100;
      const knownScroller = el.matches(".scrollable, .scrollable-y, .bubbles, .bubbles-inner, .messages-container, .MessageList, [class*='MessageList']");
      if (range > 40 && visible && (/auto|scroll|overlay/.test(overflow) || knownScroller)) {
        candidates.push({ element: el, native: /auto|scroll|overlay/.test(overflow), range });
      }
    }
    candidates.sort((a, b) => Number(b.native) - Number(a.native));
    if (candidates.length) return candidates[0].element;
    const pageScroller = document.scrollingElement;
    return pageScroller && pageScroller.scrollHeight > pageScroller.clientHeight + 40 ? pageScroller : root;
  };

  const waitForVisibleImages = async (root, scan) => {
    const started = Date.now();
    const deadline = started + state.waitMs;
    const imageDeadline = started + Math.min(state.waitMs, 2000);
    let waited = false;
    let viewport;
    const visible = (element) => {
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0 ||
        rect.bottom <= Math.max(0, viewport.top) || rect.top >= Math.min(innerHeight, viewport.bottom) ||
        rect.right <= 0 || rect.left >= innerWidth) return false;
      const style = getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && Number(style.opacity) !== 0;
    };
    while (scanActive(scan) && Date.now() < deadline) {
      viewport = root.getBoundingClientRect();
      const pendingImages = Date.now() < imageDeadline &&
        [...root.querySelectorAll("img")].some(img => !img.complete && visible(img));
      const pendingMedia = [...root.querySelectorAll(".preloader-circular:not(.manual), .media-loading")].some(visible);
      if (!pendingImages && !pendingMedia) {
        scan.waiting = false;
        return waited;
      }
      waited = true;
      if (!scan.waiting) {
        scan.waiting = true;
        renderScanStatus();
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    scan.waiting = false;
    return waited;
  };

  // ---------- downloading ----------
  const extFor = (mime, fallback) => {
    const known = {
      "application/pdf": "pdf", "application/zip": "zip", "application/x-zip-compressed": "zip",
      "application/vnd.rar": "rar", "application/x-rar-compressed": "rar", "application/x-7z-compressed": "7z",
      "application/msword": "doc", "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
      "application/vnd.ms-excel": "xls", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
      "application/vnd.ms-powerpoint": "ppt", "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
      "text/plain": "txt", "text/csv": "csv", "application/json": "json", "application/xml": "xml",
      "application/gzip": "gz", "application/x-tar": "tar", "application/x-bzip2": "bz2",
    };
    if (known[mime?.toLowerCase()]) return known[mime.toLowerCase()];
    const sub = (mime || "").split("/")[1];
    return {
      jpeg: "jpg", quicktime: "mov", "x-matroska": "mkv", "x-zip-compressed": "zip",
      "vnd.rar": "rar", "x-7z-compressed": "7z", "x-tar": "tar", "gzip": "gz",
    }[sub] || sub || fallback;
  };

  // Streams `url` (honouring Range for Telegram's chunked stream/ endpoint) into the sink opened by `open(mime)`.
  class MediaTransferError extends Error {
    constructor(message, retryable = false) {
      super(message);
      this.retryable = retryable;
    }
  }

  const batchTransferError = (reason, { status } = {}) => {
    if (reason === "errorHttp") return new MediaTransferError(`O Telegram respondeu com HTTP ${status}.`,
      status === 408 || status === 429 || status >= 500);
    const messages = {
      errorConnection: ["O navegador perdeu o acesso ao arquivo do Telegram."],
      errorInterrupted: ["A conexão caiu ao receber o arquivo do Telegram.", true],
      errorTimeout: ["O Telegram parou de enviar dados durante a transferência.", true],
      errorMime: ["O Telegram retornou uma página ou lista de reprodução em vez do arquivo."],
      errorRangeMissing: ["O Telegram enviou um trecho sem indicar seu intervalo."],
      errorRangeInconsistent: ["O Telegram enviou um trecho com intervalo inválido."],
      errorRangeUnsupported: ["O Telegram interrompeu a transferência por partes."],
    };
    return new MediaTransferError(...(messages[reason] || ["O Telegram enviou um trecho com tamanho incorreto.", true]));
  };

  const fetchInto = async (source, open, onProgress, signal, type, openEndedRange) => {
    const url = downloadUrl(source, type);
    if (!url) throw new MediaTransferError("A mensagem contém um link de navegação em vez de um arquivo.");
    let offset = 0;
    let total = null;
    let sink = null;
    try {
      do {
        const part = await fetchMediaPart(url, offset, total, type, {
          signal, chunkSize: STREAM_CHUNK_BYTES, clampRange: true, timeoutMs: 60000, openEndedRange,
          useRange: /^https?:/i.test(url), error: batchTransferError,
          acceptMime: mime => (type === "file" || mime !== "text/html") && !/mpegurl|dash\+xml/.test(mime || ""),
          write: async (bytes, mime) => {
            sink ??= await open(mime || "");
            await sink.write(bytes);
          },
          onProgress: (received, size) => {
            if (size) onProgress(Math.round((received * 100) / size));
          },
        });
        offset = part.nextOffset;
        total = part.totalSize;
      } while (offset < total);
      signal.throwIfAborted();
      await sink.close();
    } catch (e) {
      await sink?.abort().catch(() => {});
      throw e;
    }
  };

  // Different media can share a file name ("video.mp4"); pick "name (2).ext" instead of overwriting.
  const reserved = new Set();
  const openFile = async (dir, folder, name, fallback) => {
    const dot = name.lastIndexOf(".");
    const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let i = 1; ; i++) {
      const candidate = i === 1 ? name : `${base} (${i})${ext}`;
      const reservation = `${folder}/${candidate}`.toLowerCase();
      if (reserved.has(reservation)) continue;
      reserved.add(reservation);
      try {
        try {
          const existing = await dir.getFileHandle(candidate);
          // Interrupted writes can leave an empty file. Reuse it on the next attempt.
          if ((await existing.getFile()).size > 0) {
            reserved.delete(reservation);
            continue;
          }
        } catch (e) {
          if (e.name !== "NotFoundError") throw e;
        }
        const writable = await (await dir.getFileHandle(candidate, { create: true })).createWritable();
        return {
          name: candidate,
          write: (b) => writable.write(b),
          close: () => writable.close().finally(() => reserved.delete(reservation)),
          abort: () => writable.abort().finally(() => reserved.delete(reservation)),
        };
      } catch (e) {
        reserved.delete(reservation);
        if (fallback && candidate !== fallback && e.name === "TypeError" && /Name is not allowed/i.test(e.message)) {
          return openFile(dir, folder, fallback);
        }
        throw e;
      }
    }
  };

  const downloadItem = async (item, dir, onProgress, signal, openEndedRange) => {
    let folder = item.folder;
    const saveDirectly = !folder;
    let moduleDir = dir;
    const useSelectedFolder = error => {
      if (error.name !== "NotFoundError" || !folder) throw error;
      folder = "";
      moduleDir = dir;
    };
    const generatedBase = `${item.type}_${item.mid || "x"}${item.n > 1 ? "_" + item.n : ""}`;
    const defaultExt = item.type === "video" ? "mp4" : item.type === "file" ? "bin" : "jpg";
    let saved = "";
    try {
      for (const name of folder ? folder.split("/") : []) {
        moduleDir = await moduleDir.getDirectoryHandle(name, { create: true });
      }
    } catch (error) {
      useSelectedFolder(error);
    }
    const transfer = () => fetchInto(
      item.src,
      async (mime) => {
        const ext = extFor(mime, defaultExt);
        const captionBase = sanitize((item.title || "").split(/\n/)[0], 90);
        const originalName = sanitize(item.name);
        let name = saveDirectly && item.type === "video" && captionBase
          ? `${captionBase}.${fileExtension(originalName) || ext}`
          : originalName || `${captionBase || generatedBase}.${ext}`;
        if (!/\.[a-z0-9]{1,10}$/i.test(name)) name += `.${ext}`;
        const approvedMediaExt = /^(?:mp4|m4v|webm|mov|mkv|avi|mpeg|mpg|3gp|ogv|gif|jpg|png|webp|avif|bmp|heic)$/i;
        const safeExt = item.type !== "file" && approvedMediaExt.test(ext) ? ext : defaultExt;
        const shortName = `${generatedBase}.${safeExt}`;
        let file;
        try {
          file = await openFile(moduleDir, folder, folder || saveDirectly ? sanitize(name, 140) : shortName, shortName);
        } catch (error) {
          useSelectedFolder(error);
          file = await openFile(dir, "", shortName);
        }
        saved = file.name;
        return file;
      },
      onProgress,
      signal,
      item.type,
      openEndedRange
    );
    try {
      await transfer();
    } catch (error) {
      useSelectedFolder(error);
      onProgress(0);
      await transfer();
    }
    // Telegram message captions are plain text, not timed subtitle tracks.
    // Preserve them beside videos as a UTF-8 sidecar without relying on an API.
    const notices = !folder && !saveDirectly ? [`Salvo diretamente na pasta escolhida (${dir.name}).`] : [];
    if ((item.type === "video" || item.title) && !signal.aborted) {
      const captionName = saved.replace(/\.[^.]+$/, "") +
        (item.type === "file" ? ".legenda.txt" : ".txt");
      let captionFile;
      try {
        captionFile = await openFile(moduleDir, folder, captionName, `${generatedBase}.legenda.txt`);
        await captionFile.write(new Blob([item.title || ""], { type: "text/plain;charset=utf-8" }));
        await captionFile.close();
      } catch (error) {
        await captionFile?.abort().catch(() => {});
        notices.push("Não foi possível gravar a legenda junto do arquivo.");
      }
    }
    return { name: saved, folder, notice: notices.join(" ") };
  };

  // ---------- state ----------
  const state = {
    items: new Map(), // key -> item
    videoPositions: new Map(),
    chatKey: "",
    filter: "all",
    search: "",
    extension: "",
    statusFilter: "all",
    organization: "post",
    direction: 0,
    pauseMs: 800,
    waitMs: 12000,
    autoDownload: false,
    dir: null,
    running: false,
    cancelled: false,
    run: [], // items in the current/last batch
    runDestination: "",
    scan: null,
    scannedChat: "",
    access: null, // folder permission: "granted" | "prompt" | "denied"
  };
  const PREFERENCES_KEY = "tel-batch-preferences-v1";
  try {
    const prefs = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || "{}");
    if ([0, 1, -1].includes(prefs.direction)) state.direction = prefs.direction;
    if ([800, 1600, 3000].includes(prefs.pauseMs)) state.pauseMs = prefs.pauseMs;
    if ([2000, 5000, 12000, 20000, 30000, 45000, 60000, 90000, 120000].includes(prefs.waitMs)) state.waitMs = prefs.waitMs;
    if (["post", "type", "flat"].includes(prefs.organization)) state.organization = prefs.organization;
  } catch { /* Storage may be unavailable or invalid. */ }
  const savePreferences = () => {
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify({
        direction: state.direction, pauseMs: state.pauseMs, waitMs: state.waitMs, organization: state.organization,
      }));
    } catch { /* The controls still work in this tab. */ }
  };

  let orderedItems;
  const addItem = (item) => {
    if (!item) return;
    const position = item.type === "video" && item.mid ? messageMediaKey(item.mid, item.n) : null;
    const keyed = state.items.get(item.key);
    const positioned = position && state.videoPositions.get(position);
    const existing = positioned || keyed;
    if (existing) {
      let changed = false;
      if (position) state.videoPositions.set(position, existing);
      // An open player can be added before its original message is identified.
      // Keep the original card once both refer to the same document.
      if (positioned && keyed && positioned !== keyed && !keyed.mid && !state.running) {
        state.items.delete(positioned.key);
        positioned.key = keyed.key;
        positioned.selected ||= keyed.selected;
        if (keyed.status === "done" || keyed.status === "exists") {
          Object.assign(positioned, { status: keyed.status, selected: false });
        }
        state.items.set(positioned.key, positioned);
        orderedItems = null;
        changed = true;
      }
      // Captions may appear after media finishes loading. Keep user selection
      // and progress, but refresh the caption as Telegram renders it.
      if (item.title && item.title.length > (existing.title || "").length) {
        existing.title = item.title;
        changed = true;
      }
      if ((!state.running || state.scan?.download) && item.src && item.src !== existing.src) {
        existing.src = item.src;
        existing.reviewIssue = "";
        changed = true;
      }
      for (const field of ["name", "bytes", "thumb"]) {
        if (!item[field] || existing[field]) continue;
        existing[field] = item[field];
        changed = true;
      }
      return changed;
    }
    const already = done.has(item.key);
    const entry = {
      ...item,
      n: item.n || 1,
      selected: false,
      status: already ? "exists" : "idle",
      progress: 0,
      error: already ? "Já baixado" : "",
    };
    state.items.set(item.key, entry);
    orderedItems = null;
    if (position) state.videoPositions.set(position, entry);
    return true;
  };

  const currentChatKey = () => location.pathname + location.hash + "|" + chatTitle();
  const scanActive = scan => state.scan === scan && !scan.cancelled &&
    (!scan.download || !state.cancelled) &&
    state.chatKey === scan.chat && currentChatKey() === scan.chat;
  const isPendingVideo = item => item.type === "video" && !item.src;
  const pendingVideos = () => [...state.items.values()].filter(isPendingVideo);
  let videoGuide;
  const stopVideoGuide = () => {
    videoGuide?.abort();
    videoGuide = null;
  };

  const syncChat = (key) => {
    if (key === state.chatKey || state.running) return false;
    stopVideoGuide();
    state.items.clear();
    orderedItems = null;
    state.videoPositions.clear();
    state.chatKey = key;
    state.scannedChat = "";
    state.scanNotice = "";
    state.scan = null; // an in-flight scan of the old chat notices the switch and stops
    state.run = [];
    ui.grid.replaceChildren();
    loadChatDir(key);
    return true;
  };

  // Each chat remembers its own folder, so tabs downloading different channels don't swap folders
  const loadChatDir = async (key) => {
    const get = (k) => idb("kv", "readonly", (s) => s.get(k)).catch(() => null);
    const handle = (await get("dir:" + key)) || (await get("dir"));
    if (!handle || state.chatKey !== key || state.running) return;
    if (state.dir && (await state.dir.isSameEntry(handle).catch(() => false))) return;
    state.dir = handle;
    state.access = null;
    render();
    verifySaved();
  };

  const pauseForMessages = () => new Promise(resolve => setTimeout(resolve, state.pauseMs));
  const scrollStep = scroller => Math.max(80, Math.min(680, scroller.clientHeight * .8));

  const centeredTop = (scroller, element) => {
    const viewportTop = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const { top, height } = element.getBoundingClientRect();
    const target = scroller.scrollTop + top + height / 2 - viewportTop - scroller.clientHeight / 2;
    return Math.max(0, Math.min(target, scroller.scrollHeight - scroller.clientHeight));
  };
  const moveToMedia = (scroller, top) => scroller.scrollBy({ top: top - scroller.scrollTop, behavior: "instant" });
  const rememberVideoPosition = (scroller, element, item) => {
    item.reviewTop = centeredTop(scroller, element);
    item.reviewBottom = scroller.scrollHeight - scroller.clientHeight - item.reviewTop;
  };

  const collectChatMedia = (scroller, root) => {
    const pending = new Map();
    let changed = false;
    for (const item of scanDom(pending, null, null, root)) {
      changed = addItem(item) || changed;
    }
    for (const [key, element] of pending) {
      const item = state.items.get(key);
      if (item && !item.src && scroller.contains(element)) rememberVideoPosition(scroller, element, item);
    }
    return changed;
  };

  const findPendingVideo = (item) => {
    const mounted = new Map();
    scanDom(mounted, item).forEach(addItem);
    return mounted.get(item.key) || mounted.get(messageMediaKey(item.mid, item.n));
  };

  const assignVideoSource = (item, video) => {
    const src = videoSource(video);
    if (!src) return false;
    const info = streamInfo(src);
    const key = item.mid && info?.location?.id ? "doc:" + info.location.id : item.key;
    addItem({ ...item, key, src, name: sanitize(info?.fileName) || item.name, bytes: info?.size || item.bytes });
    item.reviewIssue = "";
    return !!item.src;
  };

  const visibleElements = (root, selector) => [...root.querySelectorAll(selector)].filter(node =>
    renderedSize(node) > 0 && getComputedStyle(node).visibility === "visible");
  const visibleViewers = () => visibleElements(document, "#MediaViewer[open], .media-viewer-whole:not(.backwards)");
  const webKViewer = viewer => window.appMediaViewer?.wholeDiv === viewer ? window.appMediaViewer : null;
  const visibleViewerSurfaces = (root) => {
    const slides = visibleElements(root, ".MediaViewerSlide--active, .media-viewer-movers .media-viewer-aspecter");
    return slides.length ? slides : visibleElements(root, ".media-viewer-mover.active:not(.hiding)");
  };
  const viewerVideo = (viewer) => {
    if (viewer.matches(".media-viewer-whole")) {
      const appViewer = webKViewer(viewer);
      const mover = appViewer?.content?.mover;
      const hasCurrentMover = mover instanceof Element && viewer.contains(mover);
      const actualPlayer = appViewer?.videoPlayer?.video;
      if (actualPlayer instanceof HTMLVideoElement && viewer.contains(actualPlayer) &&
        (!hasCurrentMover || mover.contains(actualPlayer)) && videoSource(actualPlayer)) return actualPlayer;
      // The ckin player may sit outside the aspecter while the viewer updates.
      const players = visibleElements(hasCurrentMover ? mover : viewer, "video.ckin__video").filter(video =>
        videoSource(video) && !video.closest(".media-viewer-mover.hiding, [aria-hidden='true'], [hidden]"));
      if (players.length) return players.length === 1 ? players[0] : null;
      if (hasCurrentMover) {
        const videos = visibleElements(mover, "video").filter(video => videoSource(video));
        return videos.length === 1 ? videos[0] : null;
      }
    }
    const surfaces = visibleViewerSurfaces(viewer);
    if (surfaces.length !== 1) return null;
    const videos = surfaces[0].querySelectorAll("video");
    return videos.length === 1 ? videos[0] : null;
  };
  const canChangeViewedMedia = (event, viewer) => {
    if (!event.isTrusted) return false;
    const target = event.target;
    // Clicking a desktop playback control leaves the current video selected.
    return !(event.type === "pointerdown" && event.pointerType !== "touch" &&
      target instanceof Element && viewer?.contains(target) &&
      target.closest("video, .ckin__controls, .VideoPlayerControls"));
  };

  const hiddenMedia = ".media-spoiler, .media-spoiler-overlay, .paid-media, [data-testid='media-spoiler']";
  // The no-forwards marker controls forwarding. The player can still expose a media source.
  const protectedMedia = `${hiddenMedia}, .protector`;
  const isRestrictedMedia = element => !!(element.closest(protectedMedia) || element.querySelector(protectedMedia));
  const mediaProtectionIssue = element => {
    const hasMarker = selector => element.closest(selector) || element.querySelector(selector);
    if (hasMarker(".paid-media")) return "paid-media";
    if (hasMarker(".media-spoiler, .media-spoiler-overlay, [data-testid='media-spoiler']")) return "spoiler";
    return "protected-player";
  };
  const playTarget = (element) => {
    if (!(element instanceof HTMLElement) || !element.isConnected ||
      isRestrictedMedia(element) || element.closest("a[href], .webpage-preview, .story")) return null;
    if (element.matches("[data-testid='message-video']")) {
      return element.querySelector(".media-loading") ? null : element;
    }
    if (!element.matches(MEDIA_BOX)) return null;
    const candidates = visibleElements(element, "img, canvas.canvas-thumbnail, video, .video-play");
    return candidates.find(candidate => candidate instanceof HTMLElement && mediaBox(candidate) === element &&
      !candidate.closest("a[href], [disabled], [aria-disabled='true']")) ||
      (element.matches(".video-no-thumbnail, .album-item") ? element : null);
  };

  const closeReviewViewer = (viewer) => {
    const [button] = visibleElements(viewer, "[data-testid='media-viewer-close'], .media-viewer-close, " +
      ".media-viewer-topbar button[aria-label='Close' i], .media-viewer-topbar button[aria-label='Fechar' i], " +
      ".media-viewer-topbar .media-viewer-buttons > button.btn-icon:last-child");
    button?.click();
  };

  const closeOwnedViewer = async (viewer, stillOwned) => {
    const deadline = Date.now() + 1200;
    while (stillOwned()) {
      closeReviewViewer(viewer);
      await new Promise(resolve => setTimeout(resolve, 200));
      if (Date.now() >= deadline) break;
    }
  };

  const loadPendingThroughPlayer = async (scan, item, target, waitMs) => {
    if (!target) return "no-control";
    if (visibleViewers().length) return "viewer-open";
    const controller = new AbortController();
    let interrupted = false;
    let viewer;
    const interrupt = (event) => {
      if (canChangeViewedMedia(event, viewer)) interrupted = true;
    };
    for (const event of ["pointerdown", "keydown", "wheel"]) {
      document.addEventListener(event, interrupt, { capture: true, signal: controller.signal });
    }
    const deadline = Date.now() + waitMs;
    scan.openingVideo = true;
    renderScanStatus();
    try {
      target.click();
      do {
        await new Promise(resolve => setTimeout(resolve, 250));
        if (!scanActive(scan) || interrupted) break;
        const viewers = visibleViewers();
        if (viewers.length > 1 || (viewer && viewers[0] !== viewer)) {
          interrupted = true;
          break;
        }
        viewer ??= viewers[0];
        findPendingVideo(item);
        if (item.src) break;
        // The same viewer can replace its placeholder, animation wrapper, or player.
        const video = viewer && viewerVideo(viewer);
        const openedMid = viewer && Number(webKViewer(viewer)?.target?.mid);
        if (openedMid && openedMid !== item.mid) return "different-video";
        if (video && assignVideoSource(item, video)) break;
      } while (Date.now() < deadline);
      if (item.src && scanActive(scan) && !interrupted) await scan.saveOpenedVideo?.(item);
    } finally {
      const ownsViewer = () => {
        const viewers = visibleViewers();
        return !interrupted && viewer && currentChatKey() === scan.chat && viewers.length === 1 && viewers[0] === viewer;
      };
      if (viewer) await closeOwnedViewer(viewer, ownsViewer);
      scan.openingVideo = false;
      controller.abort();
      if (interrupted) scan.cancelled = true;
    }
    return item.src ? "" : viewer ? "source-wait" : "not-opened";
  };

  // The video in the viewer can be a different message. Associate it only
  // with a real click on the requested media in the open chat.
  const watchOpenedVideo = (item, chat) => {
    if (item.src) return false;
    const controller = new AbortController();
    videoGuide = controller;
    const { signal } = controller;
    let timer;
    let viewerSeen;
    const deadline = Date.now() + state.waitMs;
    const finish = (ready) => {
      stopVideoGuide();
      if (state.chatKey !== chat || currentChatKey() !== chat || (state.running && !state.scan?.download)) return;
      if (!ready) return;
      state.scanNotice = "Vídeo pronto.";
      render();
      if (ready) {
        verifySaved();
      }
    };
    const check = () => {
      if (currentChatKey() !== chat || state.chatKey !== chat || (state.running && !state.scan?.download)) return finish(false);
      findPendingVideo(item);
      if (item.src) return finish(true);
      const viewers = visibleViewers();
      if (viewers.length > 1 || (viewerSeen && viewerSeen !== viewers[0])) return finish(false);
      viewerSeen ??= viewers[0];
      const video = viewerSeen && viewerVideo(viewerSeen);
      if (video && assignVideoSource(item, video)) return finish(true);
      if (Date.now() < deadline) timer = setTimeout(check, 250);
      else finish(false);
    };
    // Ignore the viewer if another gesture can have changed its current slide.
    for (const event of ["pointerdown", "keydown", "wheel"]) {
      document.addEventListener(event, (input) => {
        if (canChangeViewedMedia(input, viewerSeen)) finish(false);
      }, { capture: true, signal });
    }
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    timer = setTimeout(check, 0);
    return true;
  };

  const trackOpenedVideo = (event) => {
    if (!event.isTrusted || videoGuide || (state.running && !state.scan?.download)) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest(`${protectedMedia}, a[href], .webpage-preview, .story`)) return;
    const media = mediaBox(target) || (target.matches("video") ? target : null);
    if (!media || media.querySelector(protectedMedia) || !getMessageRoot().contains(media) || visibleViewers().length) return;
    const chat = currentChatKey();
    if (chat !== state.chatKey) return;
    const mid = messageId(media);
    if (!mid) return;
    for (const item of state.items.values()) {
      if (item.mid !== mid || !isPendingVideo(item)) continue;
      const mounted = findPendingVideo(item);
      if (item.src) {
        render();
        continue;
      }
      if (mounted === media) {
        watchOpenedVideo(item, chat);
        break;
      }
    }
  };

  const readOpenVideo = () => {
    const viewers = visibleViewers();
    if (!viewers.length) return { status: "closed" };
    if (viewers.length !== 1) return { status: "changing" };
    const [viewer] = viewers;
    if (viewer.matches(hiddenMedia)) return { status: "restricted" };
    const video = viewerVideo(viewer);
    if (!video) return { status: "waiting" };
    if (video.closest(hiddenMedia)) return { status: "restricted" };
    const src = videoSource(video);
    return src ? { status: "source", viewer, video, src } : { status: "waiting" };
  };

  const resolveViewedItem = ({ viewer }) => {
    const target = webKViewer(viewer)?.target;
    if (!target) return null;
    const root = getMessageRoot();
    const origin = target.element instanceof Element ? target.element : null;
    const inChat = origin && root.contains(origin) && !viewer.contains(origin);
    const box = origin && mediaBox(origin);
    if (origin?.closest(hiddenMedia) || box?.querySelector(hiddenMedia)) return null;
    const targetMid = Number(target.mid);
    const mid = inChat ? messageId(origin) || targetMid : targetMid;
    if (!Number.isSafeInteger(mid) || !mid) return null;
    const candidates = [...state.items.values()].filter(item => item.type === "video" && item.mid === mid);
    if (!candidates.length) return null;
    if (inChat) {
      for (const item of candidates) {
        const mounted = findPendingVideo(item);
        if (mounted === origin || (box && mounted === box)) return item;
      }
    }
    // Virtualized bubbles can be replaced while the viewer remains open.
    // Use the viewer's message identity only for a single video in the same peer.
    if (candidates.length !== 1 || (Number.isInteger(target.index) && target.index >= 0)) return null;
    if (inChat) return targetMid === mid ? candidates[0] : null;
    const routePeer = location.hash.match(/^#(-?\d+)(?:$|[_/?])/)?.[1];
    const peers = new Set([...root.querySelectorAll(".bubble[data-peer-id]")].map(node => node.dataset.peerId));
    const activePeer = routePeer || (peers.size === 1 ? [...peers][0] : null);
    return activePeer && activePeer === String(target.peerId) ? candidates[0] : null;
  };

  const viewedItem = (opened) => {
    const item = resolveViewedItem(opened);
    if (item) return item;
    const id = streamInfo(opened.src)?.location?.id;
    return [...state.items.values()].find(entry => entry.type === "video" && entry.src &&
      (entry.src === opened.src || (id && streamInfo(entry.src)?.location?.id === id)));
  };

  const syncOpenVideo = () => {
    const opened = readOpenVideo();
    const sameChat = currentChatKey() === state.chatKey;
    const canMatch = sameChat && (!state.running || state.scan?.download) && opened.status === "source";
    const item = canMatch && viewedItem(opened);
    const upgraded = item && !item.src && assignVideoSource(item, opened.video);
    ui.useOpenVideo.hidden = !canMatch || !!state.scan || !!item;
    const openPlayerStatus = ({
      changing: "O visualizador está trocando de vídeo.",
      restricted: "O visualizador sinalizou proteção ou mídia oculta.",
      waiting: "Visualizador aberto. Aguardando a fonte do vídeo.",
      source: item ? "Vídeo identificado na biblioteca." :
        "Fonte disponível. Use o vídeo aberto se o cartão ainda não tiver sido identificado.",
    })[opened.status] || "";
    setText(ui.playerStatus, sameChat ? openPlayerStatus : "");
    if (upgraded) {
      state.scanNotice = "Vídeo pronto.";
      render();
      verifySaved();
    }
  };

  const syncPlayingVideo = ({ target }) => {
    if (!(target instanceof HTMLVideoElement) || !videoSource(target)) return;
    if (target.closest("#MediaViewer, .media-viewer-whole")) return syncOpenVideo();
    if ((state.running && !state.scan?.download) || currentChatKey() !== state.chatKey || !getMessageRoot().contains(target)) return;
    const mid = messageId(target);
    if (!mid) return;
    const pending = pendingVideos().filter(item => item.mid === mid);
    for (const item of pending) findPendingVideo(item);
    if (!pending.some(item => item.src)) return;
    state.scanNotice = "Vídeo pronto.";
    render();
    verifySaved();
  };

  const useOpenVideo = () => {
    const opened = readOpenVideo();
    if (state.running || state.scan || currentChatKey() !== state.chatKey || opened.status !== "source") return syncOpenVideo();
    const item = viewedItem(opened);
    if (item) {
      assignVideoSource(item, opened.video);
      render();
      verifySaved();
      syncOpenVideo();
      return;
    }
    const { video, src } = opened;
    const info = streamInfo(src);
    const id = info?.location?.id;
    const key = id ? "doc:" + id : `url:${state.chatKey}:${hashText(src)}`;
    const existing = [...state.items.values()].find(item => item.type === "video" &&
      (item.key === key || item.src === src || (id && item.src && streamInfo(item.src)?.location?.id === id)));
    if (existing) {
      assignVideoSource(existing, video);
    } else {
      addItem({ key, type: "video", src, thumb: video.poster || "", mid: 0, n: 1,
        name: sanitize(info?.fileName) || null, bytes: info?.size || 0 });
    }
    state.scanNotice = "Vídeo aberto disponível na biblioteca.";
    render();
    verifySaved();
    syncOpenVideo();
  };

  const reviewIssue = {
    missing: "Mensagem fora da área carregada. Volte até ela no chat e tente o cartão novamente.",
    "paid-media": "Esta mensagem foi identificada como mídia paga.",
    spoiler: "Este vídeo está marcado como spoiler. Revele-o no Telegram antes de baixar.",
    "protected-player": "Não encontrei a fonte no chat. Abra o vídeo no Telegram e tente novamente.",
    "no-control": "A abertura automática não encontrou o botão do vídeo. Abra-o pelo chat.",
    "viewer-open": "Feche o visualizador do Telegram e tente baixar novamente.",
    "different-video": "O Telegram abriu outra mensagem. Abra o vídeo correto pelo chat.",
    "source-wait": "O visualizador abriu, mas a fonte não ficou disponível a tempo.",
    "not-opened": "O Telegram não abriu o player automaticamente. Abra o vídeo pelo chat.",
  };

  const prepareReviewViewer = async (scan, items) => {
    const attempted = new Set();
    const deadline = scan.download ? Date.now() + state.waitMs : Infinity;
    try {
      while (scanActive(scan)) {
        if (!visibleViewers().length || !items.some(isPendingVideo)) return true;
        scan.waitingForViewer = true;
        renderScanStatus();
        const opened = readOpenVideo();
        if (opened.status === "source" && !attempted.has(opened.viewer)) {
          const exactItem = resolveViewedItem(opened);
          const item = exactItem || viewedItem(opened);
          if ((exactItem || items.includes(item)) && assignVideoSource(item, opened.video)) {
            attempted.add(opened.viewer);
            render();
            if (items.includes(item)) await scan.saveOpenedVideo?.(item);
            await closeOwnedViewer(opened.viewer, () =>
              scanActive(scan) && visibleViewers().length === 1 && visibleViewers()[0] === opened.viewer &&
              viewerVideo(opened.viewer) === opened.video && videoSource(opened.video) === opened.src);
          }
        }
        if (visibleViewers().length) {
          if (Date.now() >= deadline) return false;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      }
      return false;
    } finally {
      scan.waitingForViewer = false;
      if (scanActive(scan)) renderScanStatus();
    }
  };

  const reviewPendingVideos = async (scan, items, direction = -state.direction || -1, waitMs = state.waitMs) => {
    scan.reviewing = true;
    scan.reviewTotal = items.length;
    render();
    const ordered = [...items].sort((a, b) => direction * ((a.reviewTop ?? 0) - (b.reviewTop ?? 0)));
    for (const [index, item] of ordered.entries()) {
      if (!scanActive(scan)) return;
      if (item.src) continue;
      scan.reviewIndex = index + 1;
      renderScanStatus();
      const viewerCleared = await prepareReviewViewer(scan, items);
      if (!scanActive(scan)) return;
      if (item.src) continue;
      if (!viewerCleared) {
        item.reviewIssue = reviewIssue["viewer-open"];
        continue;
      }
      const oldIssue = item.reviewIssue;
      const scroller = messageScroller(getMessageRoot());
      let element = findPendingVideo(item);
      let issue = "missing";
      if (!element && !item.src && Number.isFinite(item.reviewTop)) {
        // Virtualized messages may shift as more history loads. Check the
        // remembered viewport and its neighbors before calling it unavailable.
        const step = scrollStep(scroller);
        const bottom = scroller.scrollHeight - scroller.clientHeight;
        const shiftedTop = Number.isFinite(item.reviewBottom) ? bottom - item.reviewBottom : item.reviewTop;
        const candidates = new Set([item.reviewTop, shiftedTop, item.reviewTop - step, item.reviewTop + step]
          .map(top => Math.max(0, Math.min(top, bottom))));
        for (const top of candidates) {
          moveToMedia(scroller, top);
          await pauseForMessages();
          if (!scanActive(scan)) return;
          element = findPendingVideo(item);
          if (element || item.src) break;
        }
      }
      if (element?.isConnected && !item.src) {
        rememberVideoPosition(scroller, element, item);
        moveToMedia(scroller, item.reviewTop);
        const deadline = Date.now() + Math.min(waitMs, 1500);
        do {
          await new Promise(resolve => setTimeout(resolve, 250));
          if (!scanActive(scan)) return;
          element = findPendingVideo(item) || element;
        } while (!item.src && Date.now() < deadline);
        if (!item.src) {
          issue = isRestrictedMedia(element) ? mediaProtectionIssue(element) :
            await loadPendingThroughPlayer(scan, item, playTarget(element), waitMs);
          if (!scanActive(scan)) return;
        }
      }
      item.reviewIssue = item.src ? "" : reviewIssue[issue];
      if (item.src) render();
      else if (oldIssue !== item.reviewIssue && tiles.get(item)?.isConnected) paintTile(item);
    }
  };

  // Collect only media that Telegram has rendered in the open chat.
  const scanAll = async () => {
    if (state.scan) {
      state.scan.cancelled = true;
      return;
    }
    stopVideoGuide();
    const messageRoot = getMessageRoot();
    if (!messageRoot) {
      (scanDom() || []).forEach(addItem);
      state.scannedChat = state.chatKey;
      render();
      return;
    }
    const chat = state.chatKey;
    state.scannedChat = chat;
    const scan = (state.scan = { chat, cancelled: false });
    let finished = false;
    let observedRoot;
    let lastCollectedTop;
    let dirty = true;
    const markDirty = () => { dirty = true; };
    const changes = new MutationObserver(markDirty);
    const watchRoot = root => {
      if (root === observedRoot) return;
      observedRoot?.removeEventListener("loadedmetadata", markDirty, true);
      observedRoot = root;
      changes.disconnect();
      changes.observe(root, { childList: true, subtree: true, characterData: true, attributes: true,
        attributeFilter: ["src", "srcset", "href", "poster", "class", "style", "data-mid", "data-message-id",
          "data-download-url", "data-file-url", "data-file-name", "data-size"] });
      root.addEventListener("loadedmetadata", markDirty, true);
      dirty = true;
    };
    const collectChangedMedia = (root, scroller) => {
      watchRoot(root);
      if (changes.takeRecords().length) dirty = true;
      if (!dirty && lastCollectedTop === scroller.scrollTop) return false;
      dirty = false;
      lastCollectedTop = scroller.scrollTop;
      return collectChatMedia(scroller, root);
    };
    render();
    try {
      const steps = state.direction ? [state.direction] : [1, -1];
      const edgeQuietMs = Math.max(5000, Math.min(state.waitMs, 12000));
      let idleSince = null;
      while (scanActive(scan)) {
        const root = getMessageRoot();
        const scrollTarget = messageScroller(root);
        let changed = collectChangedMedia(root, scrollTarget);
        const beforeTop = scrollTarget.scrollTop;
        const beforeHeight = scrollTarget.scrollHeight;
        // Do not allow broken or permanently pending images to prevent scroll.
        const waited = await waitForVisibleImages(scrollTarget, scan);
        if (!scanActive(scan)) break;
        // Media may have mounted while the preloader was visible.
        if (waited) changed = collectChangedMedia(root, scrollTarget) || changed;
        if (changed) render();
        else renderScanStatus();
        scrollTarget.scrollBy({ top: steps[0] * scrollStep(scrollTarget), behavior: "smooth" });
        // Human-paced increments give Telegram time to render virtualized messages.
        await pauseForMessages();
        if (!scanActive(scan)) break;
        const distance = Math.abs(scrollTarget.scrollTop - beforeTop);
        const unchanged = distance < 1 && beforeHeight === scrollTarget.scrollHeight && !changed;
        idleSince = unchanged ? (idleSince ?? Date.now()) : null;
        if (idleSince !== null && Date.now() - idleSince >= edgeQuietMs) {
          // Collect changes that landed during the last wait before leaving the edge.
          if (getMessageRoot() !== root) {
            idleSince = null;
            continue;
          }
          if (collectChangedMedia(root, scrollTarget)) {
            idleSince = null;
            render();
            continue;
          }
          steps.shift();
          if (steps.length) {
            idleSince = null;
            continue;
          }
          finished = scanActive(scan);
          break;
        }
      }
      if (state.chatKey === chat && currentChatKey() === chat) scanDom().forEach(addItem);
    } catch (e) {
      log("DOM scan failed", e);
    } finally {
      changes.disconnect();
      observedRoot?.removeEventListener("loadedmetadata", markDirty, true);
      if (state.scan === scan) {
        state.scan = null;
        state.scanNotice = finished
          ? state.items.size ? "Análise concluída." : "A análise terminou sem encontrar mídias neste chat."
          : "";
      }
      render();
      verifySaved();
      if (finished && state.autoDownload && currentChatKey() === chat) {
        await startAutomaticBatch(chat);
      }
    }
  };

  // A saved item whose file was deleted from the folder becomes downloadable again.
  // Each item is checked once per folder; needs folder access, so it may wait for the next Download click.
  let verifying = false;
  const verifySaved = async () => {
    const dir = state.dir;
    if (verifying || !dir || state.running) return;
    verifying = true;
    let changed = false;
    try {
      const access = await dir.queryPermission({ mode: "readwrite" });
      if (access !== state.access) {
        state.access = access;
        changed = true;
      }
      if (access !== "granted") return; // "Allow access" in the panel asks for it
      const pending = [...state.items.values()].filter(
        (it) => (it.status === "exists" || it.status === "done") && it.checkedIn !== dir
      );
      for (const it of pending) {
        if (state.dir !== dir) return;
        it.checkedIn = dir;
        const name = done.get(it.key);
        if (!name) continue;
        try {
          const parts = String(name).split("/");
          const savedName = parts.pop();
          if (parts.length) {
            let savedDir = dir;
            for (const part of parts) savedDir = await savedDir.getDirectoryHandle(part);
            await savedDir.getFileHandle(savedName);
          } else {
            try {
              await dir.getFileHandle(savedName);
            } catch (error) {
              if (error.name !== "NotFoundError") throw error;
              const legacyDir = await dir.getDirectoryHandle(moduleFor(it.type));
              await legacyDir.getFileHandle(savedName);
            }
          }
        } catch (e) {
          if (e.name !== "NotFoundError") continue;
          done.delete(it.key);
          idb("done", "readwrite", (s) => s.delete(it.key)).catch(() => {});
          Object.assign(it, { status: "idle", selected: true, progress: 0, error: "" });
          changed = true;
        }
      }
    } catch (e) {
      log("Could not check folder", e);
    } finally {
      verifying = false;
      if (changed) render();
    }
  };

  const CHAT_SELECTOR = ".MessageList, .bubbles, .bubbles-inner, .messages-container, [class*='MessageList'], .Message, .message, [data-mid]";
  let watchedMessageRoot;
  let readinessDirty = false;
  const readinessChanges = new MutationObserver(() => { readinessDirty = true; });
  const watchReadiness = root => {
    if (root === watchedMessageRoot) return;
    readinessChanges.disconnect();
    watchedMessageRoot = root;
    readinessDirty = !!root;
    if (root) readinessChanges.observe(root, {
      childList: true, subtree: true, attributes: true,
      attributeFilter: ["src", "srcset", "poster", "class", "style", "data-mid", "data-message-id"],
    });
  };
  const refresh = (force = false) => {
    const title = chatTitle();
    const chatChanged = syncChat(location.pathname + location.hash + "|" + title);
    const hasChat = !!document.querySelector(CHAT_SELECTOR);
    const noChat = ui.root.classList.contains("no-chat");
    const heading = hasChat ? title : "Abra uma conversa no Telegram";
    if (chatChanged || hasChat === noChat || ui.sub.textContent !== heading || force) {
      ui.root.classList.toggle("no-chat", !hasChat);
      render();
    }
    if (ui.root.classList.contains("open")) {
      syncOpenVideo();
      if (!state.scan && !state.running && !videoGuide) {
        const pending = pendingVideos();
        const root = pending.length ? getMessageRoot() : null;
        watchReadiness(root);
        const changed = readinessChanges.takeRecords().length > 0;
        if (root && (readinessDirty || changed)) {
          readinessDirty = false;
          const positions = new Set(pending.map(item => messageMediaKey(item.mid, item.n)));
          scanDom(null, null, positions, root).forEach(addItem);
          const upgraded = pending.filter(item => item.src).length;
          if (upgraded) {
            state.scanNotice = `${upgraded} ${upgraded === 1 ? "vídeo ficou pronto" : "vídeos ficaram prontos"}.`;
            render();
          }
        }
      } else watchReadiness(null);
      verifySaved();
    } else watchReadiness(null);
  };

  // ---------- UI ----------
  const ICONS = {
    download: '<path d="M12 3.5v11m-4-4 4 4 4-4M4.5 14v4.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V14"/>',
    auto: '<path d="M12 3.5v11m-4-4 4 4 4-4"/><path d="M4.5 14v4.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V14" stroke="var(--fg)"/>',
    close: '<path d="M6 6l12 12M18 6 6 18"/>',
    folder: '<path d="M3 8a2 2 0 0 1 2-2h4.1a2 2 0 0 1 1.4.6L12 8h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM3 11h18"/>',
    video: '<rect x="3" y="5.5" width="18" height="13" rx="3"/><path d="m10 9 5 3-5 3z" fill="currentColor" stroke="none"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
    alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.8v4.7m0 3.5v.01"/>',
    photo: '<rect x="3" y="4.5" width="18" height="15" rx="3"/><circle cx="8.5" cy="9" r="1.4"/><path d="m4 17 4-4 2.7 2.5 4.5-4.6 5.5 5.4"/>',
    refresh: '<path d="M20 10.7a8.1 8.1 0 1 0-1.9 6.6M20 5v5.7h-5.7"/>',
    scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3m8 0h3a1 1 0 0 1 1 1v3m0 8v3a1 1 0 0 1-1 1h-3m-8 0H5a1 1 0 0 1-1-1v-3M7.5 10h9m-9 4h6"/>',
    search: '<circle cx="10.8" cy="10.8" r="6.2"/><path d="m15.3 15.3 4.7 4.7"/>',
    filter: '<path d="M4 6h16l-6 7v4l-4 2v-6z"/>',
    sliders: '<path d="M4 7h5m4 0h7M4 17h8m4 0h4"/><circle cx="11" cy="7" r="2"/><circle cx="14" cy="17" r="2"/>',
    grid: '<rect x="4" y="4" width="6" height="6" rx="1.6"/><rect x="14" y="4" width="6" height="6" rx="1.6"/><rect x="4" y="14" width="6" height="6" rx="1.6"/><rect x="14" y="14" width="6" height="6" rx="1.6"/>',
    file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10z"/><path d="M13 3v7h7M8 15h8M8 18h8"/>',
    archive: '<rect x="4" y="5" width="16" height="14" rx="2.5"/><path d="M4 9h16m-10 4h4"/>',
    select: '<rect x="3" y="3" width="18" height="18" rx="3"/><path d="m7 12 3 3 7-7"/>',
    stop: '<rect x="5" y="5" width="14" height="14" rx="2"/>',
    minimize: '<path d="M5 12h14"/>',
    upload: '<path d="M12 14.5v-11m-4 4 4-4 4 4M4.5 14v4.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V14"/>',
    appearance: '<circle cx="12" cy="12" r="8"/><path d="M12 4a8 8 0 0 1 0 16z" fill="currentColor" stroke="none"/>',
    folderAdd: '<path d="M3 8a2 2 0 0 1 2-2h4l3 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 10.5v6m-3-3h6"/>',
    list: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M10 8h6m-6 4h6m-6 4h6M7 8h.01M7 12h.01M7 16h.01"/>',
    compose: '<path d="M12 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-6m-1-8 2 2-8.3 8.3L9 15l.7-2.7z"/>',
    send: '<path d="m20.5 4.5-4.2 15-4.5-5.6L6 10zm0 0-8.7 9.4"/>',
    chevron: '<path d="m10 6 6 6-6 6"/>',
  };
  const icon = (name, size = 18) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

  const CSS = `
    :host { all: initial; }
    .root {
      --bg: var(--tel-ui-inset);
      --canvas: var(--tel-ui-canvas);
      --header: var(--tel-ui-header);
      --fg: var(--tel-ui-text);
      --muted: var(--tel-ui-muted);
      --surface: var(--tel-ui-surface);
      --hover: var(--tel-ui-hover);
      --line: var(--tel-ui-line);
      --field-line: var(--tel-ui-field);
      --accent: var(--tel-ui-accent);
      --focus: var(--tel-ui-focus);
      --meter-track: var(--tel-ui-meter);
      --control-radius: 8px;
      --section-radius: 12px;
      --inset: 14px;
      color: var(--fg);
      color-scheme: var(--tel-ui-scheme);
      font: 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif;
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    button, input, select, textarea { font: inherit; color: inherit; }
    button { cursor: pointer; border: 0; background: none; }
    button:disabled { cursor: default; color: var(--muted); }
    :is(input, select, textarea, option) { background-color: var(--bg); }
    :is(input, textarea)::placeholder { opacity: 1; }
    ::selection { color: var(--bg); background: var(--fg); }
    :is(button, input, select, textarea, summary):focus-visible {
      outline: 1px solid var(--focus);
      outline-offset: 2px;
    }
    button svg { flex-shrink: 0; }
    h2, h3, p { margin: 0; }
    h2 { font-size: 17px; line-height: 1.2; font-weight: 650; letter-spacing: -.25px; }
    h3 { font-weight: 650; font-size: 16px; }

    .fab, .panel { position: fixed; z-index: 2147483001; }
    .fab {
      top: 70px; right: 10px; display: grid; place-items: center;
      width: 36px; height: 36px; padding: 0; border: 1px solid var(--line);
      background: var(--bg); box-shadow: 0 4px 16px var(--tel-ui-shadow);
      border-radius: 10px;
      font-weight: 650;
    }
    .fab:hover { background: var(--hover); }
    .fab-icon { display: flex; color: var(--fg); }
    .fab-label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
    .count { position: absolute; inset: auto -4px -4px auto; color: var(--bg); background: var(--fg); padding: 0 3px; font-size: 10px; }
    .count:empty, .open .fab, :host([data-toolbar-launcher]) .fab { display: none; }
    .panel {
      inset: 8px 8px 8px auto; width: min(540px, calc(100vw - 16px));
      display: none; flex-direction: column; overflow: hidden;
      background: var(--canvas); border: 1px solid var(--field-line); border-radius: 16px;
      box-shadow: 0 12px 34px var(--tel-ui-shadow);
    }
    .open .panel { display: flex; }
    header {
      display: flex; flex: none; align-items: center; gap: 10px;
      padding: 13px var(--inset) 10px; background: var(--header);
    }
    .brand-mark {
      width: 30px; height: 30px; display: grid; flex: none; place-items: center;
      color: var(--accent); background: var(--surface); border-radius: 9px;
    }
    .titles { flex: 1; min-width: 0; }
    .sub { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .panel-version { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; white-space: nowrap; }
    .icon-btn { min-width: 34px; min-height: 34px; display: inline-grid; place-items: center; }
    .icon-btn:hover:not(:disabled), .link:hover:not(:disabled) { background: var(--hover); }
    .close { color: var(--muted); }
    .theme-picker { position: relative; flex: none; color: var(--muted); border-radius: var(--control-radius); }
    .theme-picker:hover { background: var(--hover); color: var(--fg); }
    .theme-picker:focus-within { outline: 1px solid var(--focus); outline-offset: 2px; }
    .theme-choice { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; }
    .panel-tabs {
      flex: none; display: grid; grid-template-columns: 1fr 1fr; gap: 3px;
      margin: 0 var(--inset) 6px; padding: 3px; background: var(--bg); border-radius: 10px;
    }
    .panel-tabs button {
      display: flex; align-items: center; justify-content: center; gap: 7px; padding-inline: 10px;
      min-height: 32px; color: var(--muted); font-weight: 600;
    }
    .panel-tabs button:hover { background: var(--hover); }
    .panel-tabs button[aria-pressed="true"] { color: var(--fg); background: var(--tel-ui-segment); box-shadow: 0 1px 3px var(--tel-ui-control-shadow); }
    :is(.icon-btn, .option-toggle, .panel-tabs button, .chip, .link, .btn-primary, .btn-secondary, .btn-cancel, .pick) {
      border-radius: var(--control-radius);
    }

    .download-workspace, .post-panel { flex: 1; min-height: 0; }
    .download-workspace { display: flex; flex-direction: column; }
    .post-panel, .post-mode .download-workspace { display: none; }
    .post-mode .post-panel { display: flex; flex-direction: column; }
    .workspace-body, .post-body { overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; scrollbar-color: var(--field-line) var(--bg); }
    .workspace-body { flex: 1; min-height: 0; padding: 11px var(--inset) 12px; }
    .scan-controls { padding-bottom: 7px; }
    .scan-menu, .post-actions {
      display: flex; flex-wrap: wrap; align-items: center; gap: 6px;
    }
    .scan-menu { justify-content: space-between; gap: 5px 8px; }
    .option-toggle {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      min-height: 34px; padding: 0 8px;
      color: var(--muted); font-size: 13px; font-weight: 650;
    }
    .option-toggle:is(:hover, [aria-expanded="true"]), .filter-toggle:has(.filter-count:not([hidden])) {
      background: var(--hover);
    }
    .rescan, .btn-secondary, .btn-cancel { background: var(--surface); }
    .scan-menu .icon-btn { display: inline-flex; justify-content: center; gap: 5px; white-space: nowrap; }
    .scan-menu .icon-btn:disabled { opacity: .6; }
    .scan-menu .rescan { min-height: 38px; padding-inline: 11px; font-weight: 650; }
    .scan-menu .rescan:not(:disabled) > svg { color: var(--accent); }
    .scan-toggle { margin-inline-start: auto; width: 38px; min-height: 38px; padding: 0; }
    .scan-status { color: var(--muted); font-size: 12px; margin-top: 5px; overflow-wrap: anywhere; }
    .player-status { margin: 3px 0; color: var(--muted); font-size: 12px; overflow-wrap: anywhere; }
    .player-status:empty { display: none; }
    .scan-status:empty, .folder-status:empty, .folder-checkpoint:empty, .prepare-status:empty { display: none; }
    .bar i { display: block; height: 100%; width: 0; background: var(--focus); }

    .library-controls { padding-top: 6px; }
    .library-search {
      display: grid; grid-template-columns: minmax(0, 1fr) auto;
      background: var(--header); border: 1px solid var(--line); border-radius: 9px;
    }
    .library-search .filter-toggle { border-left: 1px solid var(--line); }
    .search-wrap { position: relative; }
    .search-wrap > svg { position: absolute; inset: 9px auto auto 9px; color: var(--muted); pointer-events: none; }
    .search, .options :is(input, select), .post-settings :is(input, select), .caption-editor textarea {
      display: block; width: 100%; min-width: 0; border: 1px solid var(--field-line);
      background: var(--header); padding: 6px 8px; border-radius: var(--control-radius);
    }
    .search { height: 35px; padding-left: 32px; border: 0; background: transparent; }
    .library-search :focus-visible { outline-offset: -2px; }
    .search::placeholder, .options input::placeholder { color: var(--muted); }
    .media-types {
      display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 3px;
      margin-top: 9px; padding: 3px; border: 1px solid var(--line); border-radius: 11px;
      background: var(--bg);
    }
    .chip, .link {
      min-height: 32px; display: inline-flex; align-items: center; gap: 4px;
      padding: 0 7px; color: var(--fg); font-size: 13px; font-weight: 600;
    }
    .chip {
      justify-content: center; min-width: 0; min-height: 32px; padding: 0 4px;
      color: var(--muted); font-size: 12px; font-weight: 600; white-space: nowrap;
    }
    .chip:focus-visible { outline-offset: -1px; }
    .chip:hover { background: var(--hover); }
    .chip[aria-pressed="true"] {
      color: var(--fg); background: var(--tel-ui-segment); box-shadow: 0 1px 3px var(--tel-ui-control-shadow);
    }
    .panel-tabs button[aria-pressed="true"] svg { color: var(--fg); }
    .chip[aria-pressed="true"] svg { color: var(--accent); }
    .filter-count {
      display: grid; place-items: center; min-width: 17px; height: 17px;
      padding: 0 3px; color: var(--fg); background: var(--field-line); font-size: 11px; border-radius: 5px;
    }
    .library-results { margin-top: 11px; padding-top: 4px; border-top: 1px solid var(--line); }
    .results-heading {
      display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px;
      min-height: 39px; padding: 4px 0; color: var(--muted); font-size: 12px;
    }
    .results-title { display: flex; align-items: baseline; flex-wrap: wrap; gap: 2px 7px; }
    .results-title h3 { color: var(--fg); }
    .selection-count { color: var(--fg); font-weight: 600; }
    .selection-count:empty { display: none; }
    .library-actions { display: flex; align-items: center; gap: 4px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(118px, 100%), 1fr)); gap: 8px; }
    .tile {
      position: relative; display: grid; grid-template-rows: minmax(0, 1fr) auto;
      min-width: 0; height: 118px; overflow: hidden; content-visibility: auto; contain-intrinsic-size: auto 118px;
      padding: 0; border: 1px solid var(--line); border-radius: 10px; background: var(--header); text-align: left;
    }
    .tile:hover { border-color: var(--field-line); }
    .tile[aria-pressed="true"] { border-color: var(--tel-ui-selected); }
    .tile[aria-pressed="true"] .caption { font-weight: 650; }
    .tile-preview { position: relative; min-height: 0; background: var(--surface); }
    .tile img, .tile .ph { position: absolute; inset: 0; }
    .tile img { width: 100%; height: 100%; display: block; object-fit: cover; opacity: 0; }
    .tile img.ready { opacity: 1; }
    .tile .ph { display: grid; place-items: center; color: var(--fg); }
    .tile .ph svg { width: 25px; height: 25px; color: var(--muted); }
    .tile .video-play {
      position: absolute; left: 50%; top: 50%;
      translate: -50% -50%; width: 28px; height: 28px; display: none; place-items: center;
      color: var(--fg); background: var(--tel-ui-overlay); border-radius: 50%; pointer-events: none;
    }
    .tile-preview:has(img.ready) .video-play { display: grid; }
    .tile-info { display: grid; padding: 5px 6px; gap: 3px; min-width: 0; }
    .tile .caption {
      min-width: 0; height: 2lh; line-height: 1.15; font-size: 14px; overflow-wrap: anywhere;
      display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden;
    }
    .tile-meta { color: var(--muted); font-size: 11px; }
    .tile .availability:empty { display: none; }
    .tile .check {
      position: absolute; top: 5px; right: 5px; z-index: 1; display: grid; width: 17px; height: 17px;
      place-items: center; background: var(--bg); border: 1px solid var(--field-line); border-radius: 5px;
    }
    .tile[aria-disabled="true"] { cursor: default; }
    .tile[aria-pressed="false"] .check svg { visibility: hidden; }
    .tile[aria-pressed="true"] .check { background: var(--accent); border-color: var(--accent); color: var(--tel-ui-on-accent); }
    .tile .state {
      position: absolute; inset: 22px 0 0; z-index: 2; color: var(--fg);
      display: none; place-items: center; align-content: center; font-weight: 650; font-size: 12px;
      background: var(--tel-ui-overlay);
    }
    .tile:is(.queued, .downloading, .done, .exists, .error) .state { display: grid; }
    .tile:is(.done, .exists, .error) .check { display: none; }
    .tile .bar { display: none; position: absolute; inset: auto 0 0; height: 3px; background: var(--meter-track); }
    .tile.downloading .bar { display: block; }
    .empty {
      display: none; min-height: 108px; padding: 12px 8px; text-align: center;
      color: var(--fg);
    }
    .is-empty :is(.results-heading, .scroll) { display: none; }
    .is-empty .library-results { padding-top: 0; }
    .is-empty .empty { display: grid; place-content: center; justify-items: center; gap: 7px; }
    .empty strong { color: var(--fg); font-weight: 600; }

    details { color: var(--fg); }
    summary {
      display: flex; min-height: 34px; align-items: center; gap: 8px;
      list-style: none; padding: 4px 8px;
      color: var(--fg); font-size: 13px; font-weight: 600; cursor: pointer;
    }
    summary::-webkit-details-marker { display: none; }
    summary::after {
      content: ""; width: 6px; height: 6px; flex: none; margin: -3px 2px 0 1px;
      border: solid currentColor; border-width: 0 1.5px 1.5px 0; transform: rotate(45deg);
    }
    details[open] > summary::after { transform: rotate(225deg); margin-top: 3px; }
    summary:hover { background: var(--surface); }
    .disclosure-body { padding: 4px 9px 9px; }
    .caption-editor details[open] { background: var(--header); border-radius: var(--control-radius); }
    .caption-editor, .batch-details { margin-top: 4px; }
    .batch-details { background: var(--bg); border: 1px solid var(--line); border-radius: var(--section-radius); overflow: hidden; }
    .batch-details > summary { justify-content: space-between; min-height: 40px; padding: 7px 10px; }
    .batch-details-heading { display: inline-flex; align-items: center; gap: 7px; }
    .batch-details-heading svg { color: var(--fg); }
    .download-row-icon { color: var(--muted); }
    .batch-details-count { margin-left: auto; color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
    .batch-details[open] > summary { background: var(--header); }
    .batch-details > .disclosure-body { padding: 5px 10px 7px; }
    .option-panel { margin-top: 6px; padding: 9px; background: var(--header); border-radius: var(--section-radius); }
    .options, .post-settings { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(128px, 100%), 1fr)); gap: 8px; }
    .filter-settings .options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .options label, .post-settings label, .caption-editor label { display: grid; min-width: 0; gap: 3px; font-size: 12px; }
    .option-panel .options :is(input, select) { min-height: 37px; background: var(--header); }
    .option-panel .auto-download-option { padding-top: 8px; border-top: 1px solid var(--line); }
    .auto-download-option { display: flex; align-items: flex-start; gap: 5px; margin-top: 8px; color: var(--fg); }
    input[type="checkbox"] {
      appearance: none; display: inline-grid; place-items: center; flex: none;
      width: 14px; height: 14px; margin: 2px 0; border: 1px solid var(--field-line); border-radius: 4px; background: var(--bg);
    }
    input[type="checkbox"]:checked { background: var(--fg); }
    input[type="checkbox"]:checked::before {
      content: ""; width: 7px; height: 4px; border: solid var(--bg); border-width: 0 0 2px 2px;
      transform: translateY(-1px) rotate(-45deg);
    }
    input[type="checkbox"]:disabled { border-style: dashed; }
    .batch-summary, .preview, .completion-report, .inventory { font-size: 12px; overflow-wrap: anywhere; }
    .filter-footer {
      display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 4px;
      margin-top: 9px; padding-top: 5px; border-top: 1px solid var(--line);
    }
    .inventory { display: flex; flex-wrap: wrap; gap: 3px 9px; color: var(--fg); }
    .reset-filters { color: var(--fg); margin-left: auto; }
    .caption-editor textarea { min-height: 64px; resize: vertical; }
    .batch-summary { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); margin: 0; gap: 5px 10px; }
    .batch-summary > div {
      display: grid; min-width: 0; gap: 1px; padding: 4px 0;
    }
    .batch-summary > .batch-location { grid-column: 1 / -1; border-bottom: 1px solid var(--line); }
    .batch-summary dt, .preview-path, .download-row-status, .download-row-error { color: var(--muted); font-size: 11px; }
    .batch-summary dd { margin: 0; font-size: 12px; font-weight: 550; }
    .batch-warning { margin: 6px 0; color: var(--muted); font-size: 12px; }
    .batch-warning:empty { display: none; }
    .preview > summary { padding-inline: 0; }
    .preview-list, .download-run { max-height: 156px; overflow: auto; list-style: none; margin: 0; padding: 0; }
    .preview-list li, .download-run li { padding: 6px 0; }
    :is(.preview-list, .download-run) li + li { border-top: 1px solid var(--line); }
    .preview-path { display: block; }
    .preview-caption { margin: 2px 0 0; white-space: pre-wrap; }
    .download-run { max-height: min(224px, 35vh); scrollbar-width: thin; }
    .download-group:not([hidden]) ~ .download-group:not([hidden]) { margin-top: 8px; }
    .download-group h3 {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      margin: 0; padding: 4px 6px; background: var(--header); color: var(--muted); border-radius: 6px;
      font-size: 11px; font-weight: 650;
    }
    .download-group-count { font-variant-numeric: tabular-nums; }
    .download-group ul { list-style: none; padding: 0 4px; margin: 0; }
    .download-group[data-group="errors"] .download-row-status { color: var(--tel-ui-error); }
    .download-run:not([hidden]) + .completion-report + .batch-summary { margin-top: 8px; }
    .download-row { display: grid; grid-template-columns: auto minmax(0, 1fr) auto; gap: 3px 7px; align-items: center; }
    .download-row-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; font-weight: 550; }
    .download-row-status { text-align: right; font-variant-numeric: tabular-nums; }
    .download-row:has(.download-row-progress:not([hidden])) .download-row-status { color: var(--fg); font-weight: 650; }
    .download-row-error { grid-column: 2 / -1; overflow-wrap: anywhere; }
    .download-row-progress { grid-column: 2 / -1; height: 4px; margin-top: 2px; }
    .download-meter { width: 100%; height: 4px; border: 0; border-radius: 3px; overflow: hidden; appearance: none; background: var(--meter-track); color: var(--focus); }
    .download-meter::-webkit-progress-bar { background: var(--meter-track); }
    .download-meter::-webkit-progress-value { background: var(--focus); }
    .export-report { margin-top: 5px; }
    .completion-report { margin: 2px 0 0; padding: 4px 0; color: var(--muted); font-size: 12px; }
    .btn-secondary, .btn-cancel { min-height: 34px; padding: 4px 8px; font-weight: 600; }
    :is(.btn-secondary, .btn-cancel):hover:not(:disabled) { background: var(--hover); }

    footer {
      flex: none; display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 4px 6px;
      padding: 8px var(--inset) max(8px, env(safe-area-inset-bottom));
      border-top: 1px solid var(--line); background: var(--header);
    }
    .dest { min-width: 0; }
    .pick {
      display: flex; align-items: center; gap: 6px; width: 100%; min-height: 40px; padding: 3px 6px;
      text-align: left;
    }
    .pick:hover:not(:disabled), .needs-access .pick { background: var(--hover); }
    .pick-icon { display: flex; flex: none; }
    .where { display: grid; min-width: 0; line-height: 1.15; }
    .dest .label { color: var(--muted); font-size: 11px; }
    .dest .dir { display: grid; min-width: 0; font-size: 13px; font-weight: 600; }
    .dest .dir span { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .actions { display: flex; align-items: center; gap: 4px; }
    .access-note, .overall { display: none; grid-column: 1 / -1; color: var(--fg); font-size: 12px; }
    .needs-access .access-note { display: block; }
    .overall { min-width: 0; gap: 4px 8px; align-items: baseline; grid-template-columns: auto minmax(0, 1fr); padding: 3px 6px 2px; }
    :is(.running, .finished) .overall { display: grid; }
    .overall-percent { font-size: 17px; font-weight: 650; line-height: 1.15; font-variant-numeric: tabular-nums; }
    .overall-text { color: var(--muted); text-align: right; font-size: 11px; font-variant-numeric: tabular-nums; }
    .overall .download-meter { grid-column: 1 / -1; height: 6px; }
    .btn-primary {
      flex: 1; min-height: 40px; display: inline-flex; justify-content: center; align-items: center; gap: 5px;
      padding: 4px 8px; border: 1px solid var(--field-line); background: var(--bg); font-weight: 700;
    }
    .btn-primary:hover:not(:disabled) { border-color: var(--focus); }
    .btn-primary:active:not(:disabled) { text-decoration: underline; }
    .btn-primary:disabled { border-color: var(--line); }
    .btn-primary.start { min-width: 84px; background: transparent; }
    .btn-primary.start:not(:disabled) svg { color: var(--accent); }
    .btn-cancel { display: none; color: var(--fg); }
    .running .btn-cancel, .retry-failed { display: inline-flex; align-items: center; gap: 5px; }

    .post-body { flex: 1; min-height: 0; padding: 12px var(--inset) 14px; }
    .post-panel p { color: var(--muted); font-size: 13px; }
    .post-source { margin-bottom: 14px; }
    .folder-picker {
      position: relative; display: flex; align-items: center; gap: 9px;
      min-height: 58px; margin-top: 8px; padding: 8px 10px; background: var(--header);
      border: 1px solid var(--line); border-radius: var(--section-radius);
    }
    .folder-picker:has(input:not(:disabled)):hover { background: var(--hover); }
    .folder-picker:focus-within { outline: 1px solid var(--focus); outline-offset: 2px; }
    .folder-picker:has(input:disabled) { opacity: .65; }
    .folder-picker input { position: absolute; inset: 0; height: 100%; width: 100%; margin: 0; opacity: 0; cursor: pointer; }
    .folder-picker input:disabled { cursor: default; }
    .folder-picker-icon {
      display: grid; place-items: center; flex: none; width: 34px; height: 34px;
      border-radius: var(--control-radius); background: var(--surface); color: var(--accent);
    }
    .folder-picker-copy { display: grid; flex: 1; gap: 1px; min-width: 0; overflow-wrap: anywhere; }
    .folder-summary, .folder-file-caption, .folder-picker-action { color: var(--muted); font-size: 12px; }
    .folder-summary:empty { display: none; }
    .folder-picker-action { display: inline-flex; flex: none; align-items: center; gap: 4px; }
    .folder-picker-arrow { color: var(--muted); flex: none; display: inline-flex; }
    .post-panel .folder-checkpoint { margin-top: 8px; }
    .post-panel .auto-download-option { align-items: center; gap: 7px; }
    #tel-batch-caption-help { margin: 3px 0 0 23px; font-size: 12px; }
    .file-field { display: grid; gap: 5px; margin: 10px 0; }
    .file-field input { max-width: 100%; min-width: 0; color: var(--fg); }
    .file-field input::file-selector-button {
      margin-right: 8px; min-height: 32px; border: 1px solid var(--line);
      border-radius: var(--control-radius); background: var(--bg); color: var(--fg); font: inherit; cursor: pointer;
    }
    .post-disclosures { border: 1px solid var(--line); border-radius: var(--section-radius); overflow: hidden; background: var(--header); }
    .post-disclosures > details:not([hidden]) ~ details { border-top: 1px solid var(--line); }
    .post-disclosures > .folder-list:has(.folder-post-list:empty) + details { border-top: 0; }
    .post-panel summary { min-height: 42px; padding-inline: 10px; }
    .post-panel summary > svg { color: var(--muted); }
    .post-panel details[open] > summary { background: var(--surface); }
    .post-panel summary span { flex: 1; }
    .post-panel .disclosure-body { padding: 9px 10px 11px; }
    .post-panel .post-settings :is(input, select) { background: var(--bg); }
    .folder-post-list { max-height: 156px; overflow: auto; margin: 0; padding: 4px 10px 8px 30px; overflow-wrap: anywhere; }
    .folder-post-list li { padding: 4px 0; }
    .folder-post-list li + li { border-top: 1px solid var(--line); }
    .folder-file-caption { display: block; }
    .folder-post-list:empty, .folder-list:has(.folder-post-list:empty), .folder-resume:disabled { display: none; }
    .post-footer { display: block; }
    .post-footer .folder-status:not(:empty) { margin-bottom: 6px; max-height: 4lh; overflow: auto; overflow-wrap: anywhere; }
    .post-actions button { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 40px; }
    .post-actions .folder-stop:disabled { display: none; }
    .post-actions .folder-start {
      flex: 0 0 auto; margin-inline-start: auto; padding-inline: 12px;
    }
    .post-actions .folder-start:not(:disabled) {
      color: var(--tel-ui-on-accent); background: var(--accent); border-color: transparent;
    }
    .post-actions .folder-start:not(:disabled):hover { background: var(--focus); }
    .prepare-post-button { display: inline-flex; align-items: center; gap: 6px; margin-top: 8px; }
    .posting-folder .prepare-post { pointer-events: none; border-style: dashed; }
    .prepare-status { margin-top: 6px; overflow-wrap: anywhere; }

    @media (max-width: 560px) {
      .root { --inset: 10px; }
      .panel { inset: 0; width: 100%; border: 0; border-radius: 0; }
    }
    @media (max-width: 480px) {
      .grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .tile { height: 112px; contain-intrinsic-size: auto 112px; }
      .post-settings { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .post-settings label:last-child { grid-column: 1 / -1; }
      .toggle-all span { display: none; }
      .scan-settings .options { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .scan-settings .options label:last-child { grid-column: 1 / -1; }
    }
    @media (max-width: 340px) {
      .chip { padding-inline: 2px; gap: 3px; font-size: 11px; }
      .chip svg { width: 13px; height: 13px; }
      .results-title { display: grid; grid-template-columns: auto auto; gap: 0 6px; }
      .results-title .selection-count { grid-column: 1 / -1; }
    }
  `;

  const host = document.createElement("div");
  host.id = "tel-batch-root";
  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>${CSS}</style>
    <div class="root">
      <button class="fab" type="button" title="Abrir biblioteca de mídias" aria-label="Abrir biblioteca de mídias" aria-controls="tel-batch-panel" aria-expanded="false">
        <span class="fab-icon">${icon("auto", 18)}</span><span class="fab-label">Abrir mídias</span><span class="count"></span>
      </button>
      <aside id="tel-batch-panel" class="panel" role="dialog" aria-labelledby="tel-batch-title">
        <header>
          <div class="brand-mark" aria-hidden="true">${icon("auto", 20)}</div>
          <div class="titles"><h2 id="tel-batch-title">Mídias do chat</h2><p class="sub" aria-live="polite"></p></div>
          <small class="panel-version" aria-label="Versão da extensão"></small>
          <label class="theme-picker icon-btn" title="Aparência">
            ${icon("appearance", 18)}
            <select class="theme-choice" aria-label="Aparência">
              <option value="system">Sistema</option>
              <option value="light">Claro</option>
              <option value="dark">Escuro</option>
            </select>
          </label>
          <button class="icon-btn close" type="button" title="Minimizar painel" aria-label="Minimizar painel">${icon("minimize")}</button>
        </header>
        <nav class="panel-tabs" aria-label="Seções">
          <button class="tab-download" type="button" aria-pressed="true" aria-controls="tel-batch-download">${icon("download", 16)} Baixar</button>
          <button class="tab-post" type="button" aria-pressed="false" aria-controls="tel-batch-post">${icon("upload", 16)} Publicar</button>
        </nav>
        <div id="tel-batch-download" class="download-workspace">
          <div class="workspace-body">
            <section class="scan-controls" aria-label="Análise do chat">
              <div class="scan-menu">
                <button class="icon-btn rescan" type="button" title="Analisar" aria-label="Analisar">${icon("scan")}<span class="rescan-label">Analisar</span></button>
                <button class="option-toggle scan-toggle" type="button" title="Ajustes da análise" aria-label="Ajustes da análise" aria-controls="tel-batch-scan-settings" aria-expanded="false">${icon("sliders", 18)}</button>
              </div>
              <p class="scan-status" aria-live="polite"></p>
              <p class="player-status" aria-live="polite"></p>
              <button class="link use-open-video" type="button" hidden>${icon("download", 15)}<span>Usar vídeo aberto</span></button>
              <div class="option-panel scan-settings" id="tel-batch-scan-settings" role="group" aria-label="Ajustes da análise" hidden>
                <div class="options">
                  <label>Direção da análise<select class="scan-direction"><option value="0">Chat inteiro</option><option value="1">Para baixo</option><option value="-1">Para cima</option></select></label>
                  <label>Ritmo da rolagem<select class="scan-speed"><option value="800">Normal</option><option value="1600">Lenta</option><option value="3000">Mais lenta</option></select></label>
                  <label>Espera por mídia<select class="scan-wait"><option value="2000">2 segundos</option><option value="5000">5 segundos</option><option value="12000" selected>12 segundos</option><option value="20000">20 segundos</option><option value="30000">30 segundos</option><option value="45000">45 segundos</option><option value="60000">1 minuto</option><option value="90000">1 minuto e 30 segundos</option><option value="120000">2 minutos</option></select></label>
                </div>
                <label class="auto-download-option"><input type="checkbox" class="auto-download"> Baixar após analisar</label>
              </div>
            </section>
            <section class="library-controls" aria-label="Filtros de mídia">
              <div class="library-search">
                <div class="search-wrap">${icon("search", 17)}<input class="search" type="search" placeholder="Buscar mídias…" aria-label="Buscar por legenda ou nome"></div>
                <button class="option-toggle filter-toggle" type="button" aria-controls="tel-batch-filter-settings" aria-expanded="false">${icon("filter", 16)}<span>Filtros</span><span class="filter-count" hidden></span></button>
              </div>
              <div class="option-panel filter-settings" id="tel-batch-filter-settings" role="group" aria-label="Filtros e organização" hidden>
                <div class="options">
                <label>Status<select class="status-filter"><option value="all">Todos</option><option value="pending">Por baixar</option><option value="ready">Prontos</option><option value="no-source">Sem fonte direta</option><option value="saved">Baixados</option><option value="error">Com erro</option></select></label>
                  <label>Extensão<input class="extension-filter" type="text" placeholder="Ex.: zip, mp4" aria-label="Filtrar por extensão"></label>
                  <label>Pastas para fotos e arquivos<select class="organization"><option value="flat">Pasta escolhida</option><option value="type">Por tipo</option><option value="post">Por postagem</option></select></label>
                  <label>Seleção rápida<select class="quick-selection"><option value="">Escolher itens</option><option value="video">Vídeos</option><option value="photo">Fotos</option><option value="file">Arquivos</option><option value="pending">Não baixados</option></select></label>
                </div>
                <div class="filter-footer">
                  <div class="inventory" aria-live="polite"><span class="count-ready"></span><span class="count-errors"></span></div>
                  <button class="link reset-filters" type="button">Limpar filtros</button>
                </div>
              </div>
              <div class="media-types" role="group" aria-label="Tipo de mídia">
                <button class="chip" data-filter="all" type="button" title="Todas as mídias" aria-label="Todas as mídias">${icon("grid", 16)}<span>Todas</span></button>
                <button class="chip" data-filter="photo" type="button" title="Fotos" aria-label="Fotos">${icon("photo", 16)}<span>Fotos</span></button>
                <button class="chip" data-filter="video" type="button" title="Vídeos" aria-label="Vídeos">${icon("video", 16)}<span>Vídeos</span></button>
                <button class="chip" data-filter="file" type="button" title="Arquivos" aria-label="Arquivos">${icon("archive", 16)}<span>Arquivos</span></button>
              </div>
            </section>
            <section class="library-results" aria-label="Biblioteca">
              <div class="results-heading">
                <div class="results-title"><h3>Biblioteca</h3><span class="results-label"></span><span class="selection-count"></span></div>
                <div class="library-actions">
                  <button class="link toggle-all" type="button" title="Selecionar itens filtrados" aria-label="Selecionar itens filtrados" hidden>${icon("select", 17)}<span>Selecionar</span></button>
                </div>
              </div>
              <div class="scroll"><div class="grid" role="group" aria-label="Mídias encontradas"></div></div>
              <div class="empty">
                ${icon("photo", 26)}
                <strong class="empty-title">Nenhuma mídia encontrada</strong>
              </div>
              <div class="caption-editor" hidden>
                <details><summary>Ver ou editar legenda</summary><label class="disclosure-body">Legenda selecionada<textarea aria-label="Legenda selecionada"></textarea></label></details>
              </div>
            </section>
            <details class="batch-details" hidden>
              <summary><span class="batch-details-heading">${icon("download", 15)} Detalhes do download</span><span class="batch-details-count"></span></summary>
              <div class="disclosure-body">
                <div class="download-run" role="region" aria-label="Fila de downloads" hidden></div>
                <p class="completion-report" role="status" hidden></p>
                <dl class="batch-summary" hidden>
                  <div class="batch-location"><dt>Salvar em</dt><dd class="batch-destination"></dd></div>
                  <div><dt>Seleção</dt><dd class="batch-selection"></dd></div>
                  <div><dt>Tamanho</dt><dd class="batch-size"></dd></div>
                </dl>
                <p class="batch-warning"></p>
                <details class="preview" hidden><summary>Arquivos selecionados</summary><ul class="preview-list"></ul></details>
                <button class="btn-secondary export-report" type="button">Exportar CSV</button>
              </div>
            </details>
          </div>
          <footer>
            <section class="dest" aria-label="Pasta de destino">
              <button class="pick" type="button" title="Escolher pasta">
                <span class="pick-icon">${icon("folder", 17)}</span>
                <span class="where"><span class="label">Salvar em</span><span class="dir"><span>Escolher pasta</span></span></span>
              </button>
            </section>
            <div class="actions">
              <button class="btn-secondary retry-failed" type="button" hidden aria-label="Tentar novamente"></button>
              <button class="btn-cancel" type="button" title="Parar downloads" aria-label="Parar downloads">${icon("stop", 16)}</button>
              <button class="btn-primary start" type="button">${icon("download")}<span></span></button>
            </div>
            <p class="access-note">Autorize o acesso à pasta.</p>
            <div class="overall">
              <strong class="overall-percent" aria-hidden="true">0%</strong><span class="overall-text"></span>
              <progress class="download-meter" max="100" value="0" aria-label="Progresso do lote"></progress>
            </div>
          </footer>
        </div>
        <section id="tel-batch-post" class="post-panel" aria-label="Publicar mídias">
          <div class="post-body">
            <section class="post-source" aria-labelledby="tel-batch-post-title">
              <h3 id="tel-batch-post-title">Publicar pasta</h3>
              <label class="folder-picker">
                <span class="folder-picker-icon">${icon("folderAdd", 20)}</span>
                <span class="folder-picker-copy">
                  <strong class="folder-picker-title">Escolher pasta</strong>
                  <span id="tel-batch-folder-summary" class="folder-summary" aria-live="polite"></span>
                </span>
                <span class="folder-picker-action" hidden>Trocar</span>
                <span class="folder-picker-arrow">${icon("chevron", 15)}</span>
                <input class="post-folder" type="file" aria-label="Escolher pasta de mídias" aria-describedby="tel-batch-folder-summary" webkitdirectory multiple>
              </label>
              <p class="folder-checkpoint" aria-live="polite"></p>
            </section>
            <div class="post-disclosures">
              <details class="folder-list">
                <summary>${icon("list", 17)}<span>Arquivos da pasta</span></summary>
                <ol class="folder-post-list"></ol>
              </details>
              <details class="post-options">
                <summary>${icon("sliders", 17)}<span>Ajustes do envio</span></summary>
                <div class="disclosure-body">
                  <div class="post-settings">
                    <label>Começar pelo item <input class="folder-offset" type="number" min="1" value="1"></label>
                    <label>Limite de itens <input class="folder-limit" type="number" min="1" value="50"></label>
                    <label>Intervalo <select class="folder-delay"><option value="3000">3 segundos</option><option value="10000" selected>10 segundos</option><option value="30000">30 segundos</option><option value="60000">1 minuto</option><option value="120000">2 minutos</option></select></label>
                  </div>
                  <label class="auto-download-option"><input class="folder-use-captions" type="checkbox" aria-describedby="tel-batch-caption-help" checked> Incluir legendas .txt</label>
                  <p id="tel-batch-caption-help">Mesmo nome da mídia, na mesma pasta.</p>
                </div>
              </details>
              <details class="prepare-post">
                <summary>${icon("compose", 17)}<span>Publicação avulsa</span></summary>
                <div class="disclosure-body">
                  <label class="file-field">Arquivo de mídia <input class="post-file" type="file" accept="image/*,video/*"></label>
                  <label class="file-field">Arquivo de legenda (opcional) <input class="post-caption" type="file" accept=".txt,text/plain"></label>
                  <label class="auto-download-option"><input class="post-send" type="checkbox"> Tentar enviar após preparar</label>
                  <button class="btn-secondary prepare-post-button" type="button">${icon("compose", 16)}<span>Preparar no Telegram</span></button>
                  <p class="prepare-status" role="status" aria-live="polite"></p>
                </div>
              </details>
            </div>
          </div>
          <footer class="post-footer">
            <p class="folder-status" role="status" aria-live="polite"></p>
            <div class="post-actions">
              <button class="btn-secondary folder-resume" type="button" disabled>${icon("refresh", 15)} Retomar</button>
              <button class="btn-secondary folder-stop" type="button" disabled>${icon("stop", 15)} Parar</button>
              <button class="btn-primary folder-start" type="button" disabled>${icon("send", 17)} Enviar pasta</button>
            </div>
          </footer>
        </section>
      </aside>
    </div>`;

  const $ = (s) => shadow.querySelector(s);
  const themeChoice = $(".theme-choice");
  const themeKey = "tel-auto-theme";
  const systemTheme = matchMedia("(prefers-color-scheme: dark)");
  const setThemeChoice = value => { themeChoice.value = value === "dark" || value === "light" ? value : "system"; };
  const updateTheme = () => {
    const chosen = themeChoice.value;
    const resolved = chosen === "system" ? (systemTheme.matches ? "dark" : "light") : chosen;
    document.documentElement.dataset.telAutoTheme = resolved;
  };
  try { setThemeChoice(localStorage.getItem(themeKey)); } catch { /* Use the system theme. */ }
  updateTheme();
  themeChoice.addEventListener("change", () => {
    updateTheme();
    try { localStorage.setItem(themeKey, themeChoice.value); } catch { /* The current tab still uses the chosen theme. */ }
  });
  systemTheme.addEventListener("change", updateTheme);
  window.addEventListener("storage", event => {
    if (event.key !== themeKey && event.key !== null) return;
    setThemeChoice(event.newValue);
    updateTheme();
  });
  const ui = {
    root: $(".root"),
    fabCount: $(".fab .count"),
    sub: $(".sub"),
    rescan: $(".rescan"),
    scanStatus: $(".scan-status"),
    playerStatus: $(".player-status"),
    direction: $(".scan-direction"),
    speed: $(".scan-speed"),
    wait: $(".scan-wait"),
    autoDownload: $(".auto-download"),
    dirName: $(".dest .dir span"),
    pick: $(".pick"),
    grid: $(".grid"),
    useOpenVideo: $(".use-open-video"),
    toggleAll: $(".toggle-all"),
    search: $(".search"),
    resetFilters: $(".reset-filters"),
    filterCount: $(".filter-count"),
    countReady: $(".count-ready"),
    countErrors: $(".count-errors"),
    statusFilter: $(".status-filter"),
    extensionFilter: $(".extension-filter"),
    quickSelection: $(".quick-selection"),
    organization: $(".organization"),
    captionEditor: $(".caption-editor"),
    captionText: $(".caption-editor textarea"),
    summary: $(".batch-summary"),
    batchSelection: $(".batch-selection"),
    batchDestination: $(".batch-destination"),
    batchSize: $(".batch-size"),
    batchWarning: $(".batch-warning"),
    preview: $(".preview"),
    previewList: $(".preview-list"),
    downloadRun: $(".download-run"),
    detailsCount: $(".batch-details-count"),
    completionReport: $(".completion-report"),
    exportReport: $(".export-report"),
    resultsLabel: $(".results-label"),
    selectionCount: $(".selection-count"),
    start: $(".start"),
    startLabel: $(".start span"),
    retryFailed: $(".retry-failed"),
    overallBar: $(".overall progress"),
    overallPercent: $(".overall-percent"),
    overallText: $(".overall-text"),
    batchDetails: $(".batch-details"),
  };
  ui.direction.value = String(state.direction);
  ui.speed.value = String(state.pauseMs);
  ui.wait.value = String(state.waitMs);
  ui.organization.value = state.organization;

  const formatBytes = (n) =>
    n >= 1e9 ? (n / 1e9).toFixed(1) + " GB" : n >= 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1e3)) + " KB";
  const formatEta = (s) => {
    s = Math.max(1, Math.round(s));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
    return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
  };

  const isFinished = (it) => ["done", "exists", "error"].includes(it.status);

  // Bytes of the current batch: finished items count in full, running ones by their progress
  const runBytes = () => {
    let total = 0;
    let loaded = 0;
    for (const it of state.run) {
      const b = it.bytes || 0;
      total += b;
      loaded += isFinished(it) ? b : (b * it.progress) / 100;
    }
    return { total, loaded };
  };

  // Speed over the last ~10 s, so the estimate follows the connection without jumping around
  const SPEED_WINDOW = 10000;
  const speedSamples = [];
  const sampleSpeed = (loaded) => {
    const now = Date.now();
    speedSamples.push({ t: now, b: loaded });
    while (speedSamples.length > 2 && now - speedSamples[0].t > SPEED_WINDOW) speedSamples.shift();
    const first = speedSamples[0];
    const dt = (now - first.t) / 1000;
    return dt >= 2 ? (speedSamples[speedSamples.length - 1].b - first.b) / dt : 0;
  };

  const updateOverall = () => {
    const run = state.run;
    const finished = run.filter(isFinished).length;
    const failed = run.filter((it) => it.status === "error").length;
    const { total, loaded } = runBytes();
    // Byte-weighted when sizes are known, so one big video does not look like one small photo
    const pct = total
      ? (loaded * 100) / total
      : run.length
        ? run.reduce((sum, it) => sum + (isFinished(it) ? 100 : it.progress), 0) / run.length
        : 0;
    const shownPercent = Math.round(pct);
    ui.overallBar.value = shownPercent;
    setText(ui.overallPercent, `${shownPercent}%`);
    const parts = [`${finished}/${run.length}`];
    if (failed) parts.push(`${failed} ${failed === 1 ? "erro" : "erros"}`);
    if (state.running) {
      const speed = sampleSpeed(loaded);
      if (speed > 0) {
        parts.push(`${formatBytes(speed)}/s`);
        if (total > loaded) parts.push(`~${formatEta((total - loaded) / speed)}`);
      }
    }
    setText(ui.overallText, parts.join(" · "));
  };

  // Oldest first, top to bottom; the download queue follows the same order
  const isReadyToDownload = item => item.status === "idle" && !!item.src;
  const matchesStatus = (item) => {
    switch (state.statusFilter) {
      case "pending": return selectable(item) && !["done", "error"].includes(item.status);
      case "ready": return isReadyToDownload(item);
      case "no-source": return item.status === "idle" && isPendingVideo(item);
      case "saved": return item.status === "done" || item.status === "exists";
      case "error": return item.status === "error";
      default: return true;
    }
  };

  const visibleItems = () => {
    orderedItems ??= [...state.items.values()].sort((a, b) => a.mid - b.mid || a.n - b.n);
    const { filter, statusFilter, search, extension } = state;
    if (filter === "all" && statusFilter === "all" && !search && !extension) return orderedItems;
    return orderedItems.filter(item =>
      (filter === "all" || item.type === filter) &&
      matchesStatus(item) &&
      (!search || `${item.title || ""} ${item.name || ""}`.toLocaleLowerCase().includes(search)) &&
      (!extension || fileExtension(item.name || item.src) === extension)
    );
  };
  const selectable = (it) => it.status !== "exists" && (!!it.src || it.type === "video");

  const tiles = new WeakMap(); // item -> element
  const drawnTiles = new WeakMap();

  const tileFor = (item) => {
    let el = tiles.get(item);
    if (el) return el;
    el = document.createElement("button");
    el.type = "button";
    el.className = "tile";
    const previewIcon = item.type === "video" ? "video" : item.type === "file"
      ? /\.zip$/i.test(item.name || "") ? "archive" : "file"
      : "photo";
    el.innerHTML = `
      <span class="tile-preview">
        <span class="ph">${icon(previewIcon, 28)}</span>
        <span class="check">${icon("check", 14)}</span>
        <span class="state"></span>
      </span>
      <span class="tile-info">
        <span class="caption"></span>
        <span class="tile-meta availability"></span>
      </span>
      <span class="bar"><i></i></span>`;
    el.onclick = () => {
      if (state.running || !selectable(item)) return;
      item.selected = !item.selected;
      render();
    };
    tiles.set(item, el);
    return el;
  };

  const STATUS_LABEL = { queued: "Na fila", loading: "Abrindo vídeo…", downloading: "Baixando", done: "Salvo", exists: "Já baixado", error: "Falhou" };
  const TYPE_LABEL = { photo: "Foto", video: "Vídeo", file: "Arquivo" };
  const tileLabel = (item) => item.type === "file"
    ? item.name || "Arquivo"
    : item.title || item.name || (item.type === "video" ? "Vídeo sem legenda" : "Foto sem legenda");

  const downloadRows = new Map();
  const downloadGroups = new Map();
  const downloadGroupLabels = { active: "Em andamento", errors: "Com erro", queued: "Na fila", saved: "Salvos" };
  let renderedRun;
  const updateDownloadGroup = group => {
    const size = group.list.childElementCount;
    group.section.hidden = !size;
    setText(group.count, size);
  };
  const paintDownloadRow = item => {
    const row = downloadRows.get(item);
    if (!row) return;
    const name = item.name || tileLabel(item);
    setText(row.name, name);
    row.name.title = name;
    const active = item.status === "downloading";
    setText(row.status, active ? `${item.progress}%` : item.status === "queued" ? "" : STATUS_LABEL[item.status] || "");
    row.progress.hidden = !active;
    row.progress.value = item.progress;
    const detail = item.status === "done" ? item.notice : item.status === "exists" ? "" : item.error;
    row.error.hidden = !detail;
    setText(row.error, detail || "");
    const group = downloadGroups.get(active || item.status === "loading" ? "active" :
      item.status === "error" ? "errors" : isFinished(item) ? "saved" : "queued");
    if (row.group !== group) {
      const previous = row.group;
      group.list.append(row.element);
      row.group = group;
      updateDownloadGroup(group);
      if (previous) updateDownloadGroup(previous);
    }
  };

  const renderDownloadRun = () => {
    if (!ui.batchDetails.open || renderedRun === state.run) return;
    renderedRun = state.run;
    downloadRows.clear();
    downloadGroups.clear();
    const groups = document.createDocumentFragment();
    for (const [key, label] of Object.entries(downloadGroupLabels)) {
      const section = document.createElement("section");
      section.className = "download-group";
      section.dataset.group = key;
      section.hidden = true;
      section.setAttribute("aria-labelledby", `tel-batch-run-${key}`);
      section.innerHTML = `<h3 id="tel-batch-run-${key}">${label}<span class="download-group-count" aria-hidden="true"></span></h3><ul></ul>`;
      downloadGroups.set(key, { section, count: section.querySelector("span"), list: section.querySelector("ul") });
      groups.append(section);
    }
    for (const item of state.run) {
      const li = document.createElement("li");
      li.className = "download-row";
      const symbol = item.type === "video" ? "video" : item.type === "photo" ? "photo" : "file";
      li.innerHTML = `<span class="download-row-icon">${icon(symbol, 14)}</span>
        <span class="download-row-name"></span><span class="download-row-status"></span>
        <progress class="download-row-progress download-meter" max="100" aria-label="Progresso do arquivo"></progress>
        <span class="download-row-error"></span>`;
      downloadRows.set(item, {
        element: li,
        name: li.querySelector(".download-row-name"), status: li.querySelector(".download-row-status"),
        progress: li.querySelector("progress"), error: li.querySelector(".download-row-error"),
      });
      paintDownloadRow(item);
    }
    ui.downloadRun.replaceChildren(groups);
    ui.downloadRun.scrollTop = 0;
  };

  const paintTile = (item) => {
    const el = tileFor(item);
    const disabled = state.running || !selectable(item);
    const snapshot = JSON.stringify([
      item.status, item.progress, item.src, disabled, item.thumb, item.title,
      item.name, item.bytes, item.error, item.selected, item.reviewIssue,
    ]);
    if (drawnTiles.get(item) === snapshot) return;
    drawnTiles.set(item, snapshot);
    el.className = `tile ${item.status} ${item.type}`;
    if (item.thumb && !el.querySelector("img")) {
      const preview = el.querySelector(".tile-preview");
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.onload = () => img.classList.add("ready");
      img.src = item.thumb;
      preview.insertBefore(img, preview.querySelector(".check"));
      if (item.type === "video") {
        const play = document.createElement("span");
        play.className = "video-play";
        play.innerHTML = icon("play", 18);
        preview.appendChild(play);
      }
    }
    el.querySelector(".caption").textContent = tileLabel(item);
    el.querySelector(".availability").textContent =
      ["done", "exists"].includes(item.status) ? "Baixado" : item.status === "downloading" ? "" :
        STATUS_LABEL[item.status] || (item.src ? "Pronto" : "");
    el.setAttribute("aria-pressed", String(item.selected));
    el.setAttribute("aria-disabled", String(disabled));
    const availability = STATUS_LABEL[item.status] || (item.src ? "Pronto para tentar baixar" :
      item.type === "video" ? "A extensão busca a fonte ao baixar" : "");
    el.title = [item.title, item.name, item.bytes ? formatBytes(item.bytes) : "", item.error, availability].filter(Boolean).join(" · ");
    el.setAttribute("aria-label", [TYPE_LABEL[item.type], tileLabel(item), availability].filter(Boolean).join(", "));
    const html = {
      queued: '<span class="pct">Na fila</span>',
      downloading: `<span class="pct">${item.progress}%</span>`,
      done: icon("check", 28),
      exists: `${icon("check", 22)}<span>Já salvo</span>`,
      error: icon("alert", 26),
    }[item.status] || "";
    const stateEl = el.querySelector(".state");
    if (stateEl.innerHTML !== html) stateEl.innerHTML = html;
    el.querySelector(".bar i").style.width = item.progress + "%";
  };

  const setText = (element, value) => {
    const text = String(value);
    if (element.textContent !== text) element.textContent = text;
  };

  const renderScanStatus = () => {
    const scan = state.scan;
    const progress = scan?.reviewIndex ? ` (${scan.reviewIndex}/${scan.reviewTotal})` : "";
    const text = scan?.waitingForViewer ? "Aguardando o visualizador do Telegram fechar…" :
      scan?.openingVideo ? `Abrindo vídeo${progress}…` :
      scan?.reviewing ? `Localizando vídeo${progress}…` :
      scan?.waiting ? "Aguardando mídias…" :
      scan ? "Analisando o chat…" : state.scanNotice || "";
    setText(ui.scanStatus, text);
  };

  let previewSnapshot = "";
  const render = () => {
    const total = state.items.size;
    const visible = visibleItems();
    const activeFilters = Number(state.statusFilter !== "all") + Number(!!state.extension);
    setText(ui.filterCount, activeFilters || "");
    ui.filterCount.hidden = !activeFilters;
    const pickable = visible.filter(selectable);
    const selected = pickable.filter((it) => it.selected);
    let ready = 0;
    let failed = 0;
    for (const item of state.items.values()) {
      if (item.status === "error") failed++;
      if (isReadyToDownload(item)) ready++;
    }
    setText(ui.countReady, `${ready} ${ready === 1 ? "pronto" : "prontos"}`);
    setText(ui.countErrors, `${failed} com erro`);
    setText(ui.fabCount, total || "");
    const noChat = ui.root.classList.contains("no-chat");
    const scan = state.scan;
    setText(ui.sub, noChat ? "Abra uma conversa no Telegram" : chatTitle());
    ui.root.classList.toggle("scanning", !!scan);
    ui.rescan.hidden = false;
    ui.rescan.disabled = state.running || noChat;
    const analyzing = scan && !scan.download;
    const scanAction = analyzing ? "Parar análise" : "Analisar";
    if (ui.rescan.title !== scanAction) {
      ui.rescan.title = scanAction;
      ui.rescan.setAttribute("aria-label", scanAction);
      ui.rescan.innerHTML = `${icon(analyzing ? "stop" : "scan", 18)}<span class="rescan-label">${scanAction}</span>`;
    }
    ui.useOpenVideo.disabled = !!scan || state.running || noChat;
    renderScanStatus();

    for (const chip of shadow.querySelectorAll(".chip")) {
      chip.setAttribute("aria-pressed", String(chip.dataset.filter === state.filter));
    }
    const selectAll = selected.length !== pickable.length || !pickable.length;
    const selectAction = selectAll ? "Selecionar itens filtrados" : "Limpar seleção filtrada";
    if (ui.toggleAll.title !== selectAction) {
      ui.toggleAll.title = selectAction;
      ui.toggleAll.setAttribute("aria-label", selectAction);
      ui.toggleAll.innerHTML = `${icon(selectAll ? "select" : "close", 17)}<span>${selectAll ? "Selecionar" : "Limpar seleção"}</span>`;
    }
    ui.toggleAll.disabled = state.running || !pickable.length;
    ui.toggleAll.hidden = !pickable.length;
    setText(ui.resultsLabel, `${visible.length} ${visible.length === 1 ? "item" : "itens"}`);
    setText(ui.selectionCount, selected.length ? `${selected.length} ${selected.length === 1 ? "selecionado" : "selecionados"}` : "");
    const one = selected.length === 1 ? selected[0] : null;
    ui.captionEditor.hidden = !one;
    if (one && shadow.activeElement !== ui.captionText) {
      ui.captionText.value = one.title || "";
    }
    ui.captionText.disabled = state.running;

    ui.root.classList.toggle("is-empty", visible.length === 0);
    ui.batchDetails.hidden = total === 0;

    let nextTile = ui.grid.firstElementChild;
    for (const item of visible) {
      const tile = tileFor(item);
      if (tile === nextTile) nextTile = tile.nextElementSibling;
      else ui.grid.insertBefore(tile, nextTile);
      paintTile(item);
    }
    while (nextTile) {
      const unused = nextTile;
      nextTile = unused.nextElementSibling;
      unused.remove();
    }

    const needsAccess = !!state.dir && state.access !== null && state.access !== "granted";
    ui.root.classList.toggle("needs-access", needsAccess);
    const folderAction = needsAccess ? "Permitir acesso" : state.dir ? "Alterar pasta" : "Escolher pasta";
    setText(ui.dirName, needsAccess ? folderAction : state.dir?.name || folderAction);
    ui.pick.title = state.dir ? `${folderAction} · ${state.dir.name}` : folderAction;
    ui.pick.setAttribute("aria-label", ui.pick.title);
    ui.pick.disabled = state.running;

    if (!state.running) updateOverall();
    ui.root.classList.toggle("running", state.running);
    ui.root.classList.toggle("finished", !state.running && state.run.length > 0);

    const showRun = !!state.run.length && (state.running || !selected.length);
    const detailItems = showRun ? state.run : selected;
    const bytes = detailItems.reduce((sum, it) => sum + (it.bytes || 0), 0);
    const counts = { video: 0, photo: 0, file: 0 };
    const sources = new Set();
    let duplicates = 0;
    for (const item of detailItems) {
      counts[item.type]++;
      if (!item.src) continue;
      if (sources.has(item.src)) duplicates++;
      else sources.add(item.src);
    }
    ui.summary.hidden = !detailItems.length;
    ui.preview.hidden = !selected.length || showRun;
    ui.downloadRun.hidden = !showRun;
    setText(ui.detailsCount, showRun ? `${state.run.filter(isFinished).length}/${state.run.length}` :
      selected.length ? `${selected.length} ${selected.length === 1 ? "item" : "itens"}` : "");
    if (showRun) renderDownloadRun();
    setText(ui.batchSelection, [
      counts.video && `${counts.video} ${counts.video === 1 ? "vídeo" : "vídeos"}`,
      counts.photo && `${counts.photo} ${counts.photo === 1 ? "foto" : "fotos"}`,
      counts.file && `${counts.file} ${counts.file === 1 ? "arquivo" : "arquivos"}`,
    ].filter(Boolean).join(" · "));
    const folderPath = batchFolder(detailItems, state.organization);
    setText(ui.batchDestination, showRun ? state.runDestination :
      [state.dir?.name, folderPath].filter(Boolean).join(" / ") || "Pasta escolhida");
    ui.batchSize.parentElement.hidden = !bytes;
    setText(ui.batchSize, bytes ? `${formatBytes(bytes)}${detailItems.some(it => !it.bytes) ? " conhecidos" : ""}` : "");
    setText(ui.batchWarning, !showRun && duplicates ? `Possíveis duplicados na seleção (${duplicates}).` : "");
    const nextPreview = ui.preview.open && !ui.preview.hidden
      ? JSON.stringify([state.chatKey, state.organization, state.dir?.name, selected.map(item => [item.key, item.title, item.name])])
      : "";
    if (nextPreview !== previewSnapshot) {
      previewSnapshot = nextPreview;
      const rows = document.createDocumentFragment();
      for (const item of nextPreview ? selected : []) {
        const li = document.createElement("li");
        const name = document.createElement("strong");
        name.textContent = item.name || TYPE_LABEL[item.type];
        const path = document.createElement("small");
        path.className = "preview-path";
        path.textContent = relativeFolder(item, state.organization) || state.dir?.name || "Pasta escolhida";
        const caption = document.createElement("p");
        caption.className = "preview-caption";
        caption.textContent = item.title || "Sem legenda";
        li.append(name, path, caption);
        rows.append(li);
      }
      ui.previewList.replaceChildren(rows);
    }
    const report = ui.completionReport;
    report.hidden = !showRun || state.running || !state.runEnded;
    if (!report.hidden) {
      const saved = state.run.filter(it => it.status === "done" || it.status === "exists").length;
      const errors = state.run.filter(it => it.status === "error").length;
      setText(report, `${saved} ${saved === 1 ? "arquivo salvo" : "arquivos salvos"}${errors ? ` · ${errors} com erro` : ""}`);
    }
    ui.exportReport.disabled = !total;
    ui.organization.disabled = state.running;
    ui.start.disabled = state.running || selected.length === 0;
    setText(ui.startLabel, state.running
      ? "Baixando…"
      : selected.length
        ? `Baixar (${selected.length})`
        : "Baixar");
    ui.retryFailed.hidden = !failed || state.running;
    const retryTitle = `Tentar novamente (${failed})`;
    if (ui.retryFailed.title !== retryTitle) {
      ui.retryFailed.innerHTML = `${icon("refresh", 16)}<span>${failed}</span>`;
      ui.retryFailed.title = retryTitle;
      ui.retryFailed.setAttribute("aria-label", retryTitle);
    }
    ui.retryFailed.disabled = state.running;
  };

  const pickFolder = async () => {
    try {
      state.dir = await window.showDirectoryPicker({ id: "tel-batch", mode: "readwrite", startIn: state.dir || "downloads" });
      state.access = "granted"; // the picker grants readwrite
      idb("kv", "readwrite", (s) => s.put(state.dir, "dir")).catch(() => {});
      idb("kv", "readwrite", (s) => s.put(state.dir, "dir:" + state.chatKey)).catch(() => {});
    } catch (e) {
      if (e.name !== "AbortError") log("Folder picker failed", e);
    }
    render();
    verifySaved();
    return state.dir;
  };

  const startBatch = async (options = {}) => {
    const chat = state.chatKey;
    const batchItems = () => options.items || (options.all ? [...state.items.values()] : visibleItems());
    const requested = item => (options.items || item.selected) && selectable(item);
    if (state.running || !batchItems().some(requested)) return;

    let dir = state.dir || (await pickFolder());
    if (!dir) return;
    try {
      if ((await dir.queryPermission({ mode: "readwrite" })) !== "granted" &&
          (await dir.requestPermission({ mode: "readwrite" })) !== "granted") {
        return;
      }
      state.access = "granted";
    } catch (e) {
      log("Folder unavailable, choose it again", e);
      state.dir = null;
      return render();
    }
    if (state.running || state.chatKey !== chat || currentChatKey() !== chat ||
      (options.expectedChat && (chat !== options.expectedChat || state.dir !== dir))) return;

    for (const it of state.run) {
      if (it.status === "done") Object.assign(it, { status: "exists", selected: false });
      if (it.status === "error") Object.assign(it, { status: "idle", progress: 0, error: "" });
    }
    // Access may have just been granted: files deleted since last time join this batch
    while (verifying) await new Promise((r) => setTimeout(r, 50));
    await verifySaved();
    if (state.running || state.chatKey !== chat || currentChatKey() !== chat ||
      (options.expectedChat && state.dir !== dir)) return;
    const queue = batchItems().filter(requested);
    if (!queue.length) return render();
    if (state.scan) {
      state.scan.cancelled = true;
      state.scan = null;
    }
    stopVideoGuide();
    queue.forEach(item => Object.assign(item, {
      folder: relativeFolder(item, state.organization), status: "queued", progress: 0, error: "", notice: "",
    }));
    state.run = queue;
    state.runDestination = [dir.name, batchFolder(queue, state.organization)].filter(Boolean).join(" / ");
    state.running = true;
    ui.batchDetails.open = true;
    state.runEnded = 0;
    speedSamples.length = 0;
    updateOverall();
    const ticker = setInterval(updateOverall, 1000);
    state.cancelled = false;
    const transfer = new AbortController();
    state.batchTransfer = transfer;
    render();
    if (ui.batchDetails.getClientRects().length) {
      const body = ui.batchDetails.parentElement;
      body.scrollTop = body.scrollHeight;
    }

    const downloadQueued = async (item, { canReopen = false, openEndedRange = false, retries = 2 } = {}) => {
      // Same media can be posted twice; the first copy to finish wins
      if (done.has(item.key)) {
        Object.assign(item, { status: "exists", selected: false, error: "Já baixado" });
        paintDownloadRow(item);
        render();
        return;
      }
      delete item.rejectedSource;
      item.status = "downloading";
      paintDownloadRow(item);
      render();
      try {
        let saved;
        for (let attempt = 0; attempt <= retries; attempt++) {
          try {
            saved = await downloadItem(item, dir, (p) => {
              if (p === item.progress) return;
              item.progress = p;
              paintTile(item);
              paintDownloadRow(item);
            }, transfer.signal, openEndedRange);
            break;
          } catch (e) {
            if (state.cancelled || attempt === retries || !e.retryable) throw e;
            item.progress = 0;
            item.error = `Falha temporária; tentativa ${attempt + 1}/${retries}…`;
            paintTile(item);
            paintDownloadRow(item);
            await new Promise((resolve) => setTimeout(resolve, 800 * (attempt + 1)));
          }
        }
        markDone(item.key, saved.folder ? `${saved.folder}/${saved.name}` : saved.name);
        Object.assign(item, saved, { status: "done", selected: false });
        if (!saved.folder && queue.length === 1) state.runDestination = dir.name;
        log("Saved", saved.name);
      } catch (e) {
        if (state.cancelled) {
          Object.assign(item, { status: "idle", progress: 0 });
          return;
        }
        if (canReopen && item.type === "video" && item.mid && e instanceof MediaTransferError) {
          Object.assign(item, { status: "queued", rejectedSource: item.src, src: "", progress: 0, error: e.message });
          paintDownloadRow(item);
          return;
        }
        const reason = e instanceof MediaTransferError ? e.message :
          e.name === "NotFoundError" ? "O navegador não encontrou o destino durante a gravação. Escolha a pasta novamente." :
          /NotAllowedError|SecurityError/.test(e.name) ? "O navegador bloqueou a gravação na pasta. Escolha outro destino." :
          `Não foi possível gravar na pasta de destino. ${e.message || e}`;
        Object.assign(item, { status: "error", selected: false, error: reason });
        log(reason, item.key);
      }
      if (item.status === "done") item.error = "";
      item.progress = 100;
      paintDownloadRow(item);
      render();
    };
    const ready = queue.map(item => ({ item, cached: cachedVideoSource(item) }))
      .filter(({ item, cached }) => cached || item.src);
    let nextIndex = 0;
    const worker = async () => {
      while (!state.cancelled && currentChatKey() === chat && nextIndex < ready.length) {
        const { item, cached } = ready[nextIndex++];
        if (cached) {
          const previous = { src: item.src, name: item.name, bytes: item.bytes };
          Object.assign(item, { src: cached.src, name: item.name || cached.name, bytes: item.bytes || cached.bytes });
          await downloadQueued(item, { canReopen: true, openEndedRange: true, retries: 0 });
          if (item.status === "queued" || (state.cancelled && item.status === "idle")) Object.assign(item, previous);
          if (item.status !== "queued" || state.cancelled || currentChatKey() !== chat) continue;
        }
        if (item.src) await downloadQueued(item, { canReopen: true });
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    for (const item of queue) {
      if (state.cancelled || currentChatKey() !== chat) break;
      if (item.status !== "queued") continue;
      if (!item.src) {
        const scan = (state.scan = { chat, download: true, cancelled: false, saveOpenedVideo: downloadQueued });
        item.status = "loading";
        paintDownloadRow(item);
        try {
          await reviewPendingVideos(scan, [item], -state.direction || -1, state.waitMs);
        } catch (error) {
          log("Could not open video", error);
        } finally {
          if (state.scan === scan) state.scan = null;
          stopVideoGuide();
        }
        if (state.cancelled || currentChatKey() !== chat) break;
        if (item.status !== "loading") continue;
        if (!item.src) {
          Object.assign(item, { status: "error", progress: 100, selected: false,
            error: [item.error, item.reviewIssue || "Abra o vídeo no Telegram e tente novamente."].filter(Boolean).join(" ") });
          paintDownloadRow(item);
          render();
          continue;
        }
      }
      await downloadQueued(item);
    }
    for (const item of queue) {
      if (item.status === "queued" || item.status === "loading") Object.assign(item, { status: "idle", progress: 0 });
    }
    if (state.run.some(it => it.status === "idle")) state.run = state.run.filter(it => it.status !== "idle");
    state.running = false;
    state.batchTransfer = null;
    state.runEnded = Date.now();
    clearInterval(ticker);
    render();
  };
  const startAutomaticBatch = async (chat) => {
    const dir = state.dir;
    if (!dir || state.running) {
      state.scanNotice = "Download automático ignorado: escolha e autorize uma pasta antes da análise.";
      return render();
    }
    try {
      if (await dir.queryPermission({ mode: "readwrite" }) !== "granted") {
        state.scanNotice = "Download automático ignorado: autorize o acesso à pasta antes da análise.";
        return render();
      }
    } catch {
      state.scanNotice = "Download automático ignorado: pasta indisponível.";
      return render();
    }
    if (state.chatKey !== chat || state.dir !== dir || state.running) return;
    let selected = 0;
    for (const item of state.items.values()) {
      if (selectable(item) && !["done", "exists"].includes(item.status)) {
        item.selected = true;
        selected++;
      }
    }
    if (!selected) {
      state.scanNotice = "Análise concluída. Não há itens novos prontos para baixar.";
      return render();
    }
    await startBatch({ all: true, expectedChat: chat });
  };

  // ---------- wiring ----------
  let scanTimer = null;
  let previousFocus = null;
  const scheduleRefresh = () => {
    clearInterval(scanTimer);
    const open = ui.root.classList.contains("open");
    if (open || !host.hasAttribute("data-toolbar-launcher")) {
      scanTimer = setInterval(() => {
        if (!document.hidden) refresh();
      }, open ? 1500 : 4000);
    }
  };
  const setOpen = (open) => {
    if (open) previousFocus = document.activeElement;
    ui.root.classList.toggle("open", open);
    $(".fab").setAttribute("aria-expanded", String(open));
    scheduleRefresh();
    refresh(open);
    const focus = open ? $(".close") : host.hasAttribute("data-toolbar-launcher") ? previousFocus : $(".fab");
    if (focus?.isConnected) focus.focus();
  };

  $(".fab").onclick = () => setOpen(true);
  $(".close").onclick = () => setOpen(false);
  host.addEventListener("tel-batch-toggle", () => setOpen(!ui.root.classList.contains("open")));
  const setTab = (post) => {
    ui.root.classList.toggle("post-mode", post);
    $(".tab-post").setAttribute("aria-pressed", String(post));
    $(".tab-download").setAttribute("aria-pressed", String(!post));
  };
  $(".tab-download").onclick = () => setTab(false);
  $(".tab-post").onclick = () => setTab(true);
  for (const toggle of shadow.querySelectorAll(".option-toggle")) {
    const settings = shadow.getElementById(toggle.getAttribute("aria-controls"));
    toggle.onclick = () => {
      settings.hidden = !settings.hidden;
      toggle.setAttribute("aria-expanded", String(!settings.hidden));
    };
  }
  ui.useOpenVideo.onclick = useOpenVideo;
  ui.preview.ontoggle = render;
  ui.batchDetails.ontoggle = render;
  ui.rescan.onclick = () => {
    if (state.scan) state.scan.cancelled = true;
    else {
      state.scannedChat = "";
      scanAll();
    }
  };
  shadow.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !ui.root.classList.contains("open")) return;
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
  });
  for (const chip of shadow.querySelectorAll(".chip")) {
    chip.onclick = () => {
      state.filter = chip.dataset.filter;
      render();
    };
  }
  ui.search.oninput = () => {
    state.search = ui.search.value.trim().toLocaleLowerCase();
    render();
  };
  ui.resetFilters.onclick = () => {
    state.filter = "all";
    state.search = "";
    state.statusFilter = "all";
    state.extension = "";
    ui.search.value = "";
    ui.statusFilter.value = "all";
    ui.extensionFilter.value = "";
    render();
  };
  ui.extensionFilter.oninput = () => {
    state.extension = ui.extensionFilter.value.trim().replace(/^\./, "").toLowerCase();
    render();
  };
  ui.statusFilter.onchange = () => {
    state.statusFilter = ui.statusFilter.value;
    render();
  };
  ui.organization.onchange = () => {
    state.organization = ui.organization.value;
    savePreferences();
    render();
  };
  ui.captionText.oninput = () => {
    const selected = visibleItems().filter(it => it.selected && selectable(it));
    if (selected.length === 1) selected[0].title = ui.captionText.value;
  };
  ui.direction.onchange = () => { state.direction = Number(ui.direction.value); savePreferences(); };
  ui.speed.onchange = () => { state.pauseMs = Number(ui.speed.value) || 800; savePreferences(); };
  ui.wait.onchange = () => { state.waitMs = Number(ui.wait.value) || 12000; savePreferences(); };
  ui.autoDownload.onchange = () => { state.autoDownload = ui.autoDownload.checked; };
  ui.quickSelection.onchange = () => {
    if (state.running) return;
    const choice = ui.quickSelection.value;
    for (const item of visibleItems()) {
      if (!selectable(item) || ["done", "exists"].includes(item.status)) continue;
      if (choice === "pending" ? !["done", "exists"].includes(item.status) : item.type === choice) item.selected = true;
    }
    ui.quickSelection.value = "";
    render();
  };
  ui.exportReport.onclick = () => {
    const rows = [["Tipo", "Nome", "Legenda", "Status", "Destino", "Erro"]];
    for (const item of state.items.values()) {
      rows.push([TYPE_LABEL[item.type], item.name || "", item.title || "", STATUS_LABEL[item.status] ||
        (!item.src ? "Vídeo não carregado" : "Pronto"), item.folder ?? relativeFolder(item, state.organization), item.error || item.notice || ""]);
    }
    const csv = rows.map(row => row.map(value => {
      let text = String(value ?? "");
      if (/^[\s]*[=+\-@\t\r]/.test(text)) text = "'" + text;
      return `"${text.replace(/"/g, '""')}"`;
    }).join(";")).join("\r\n");
    const url = URL.createObjectURL(new Blob(["\ufeff", csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "relatorio-midias.csv";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  };
  $(".prepare-post-button").onclick = async () => {
    const button = $(".prepare-post-button");
    const status = $(".prepare-status");
    const media = $(".post-file").files[0];
    const captionFile = $(".post-caption").files[0];
    const shouldSend = $(".post-send").checked;
    if (!media) {
      status.textContent = "Escolha um arquivo de mídia primeiro.";
      return;
    }
    if (document.querySelector('.popup-container .simple-message-input-input[contenteditable="true"]')) {
      status.textContent = "Feche a prévia do Telegram antes de preparar outra publicação.";
      return;
    }
    const editor = [...document.querySelectorAll('#column-center .input-message-input[contenteditable="true"]')]
      .find(el => !el.closest('.popup-container') && el.getClientRects().length);
    if (!editor) {
      status.textContent = "Abra o chat de destino e verifique se o campo de mensagem está visível.";
      return;
    }
    button.disabled = true;
    status.textContent = "Preparando mídia…";
    const chat = currentChatKey();
    let observer;
    let timer;
    try {
      const caption = captionFile ? await captionFile.text() : "";
      if (!editor.isConnected || currentChatKey() !== chat) {
        status.textContent = "O chat mudou. Abra o destino desejado e tente novamente.";
        return;
      }
      const preview = new Promise(resolve => {
        observer = new MutationObserver(() => {
          const input = document.querySelector('.popup-container .simple-message-input-input[contenteditable="true"]');
          if (input) resolve(input);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        timer = setTimeout(() => resolve(null), 8000);
      });
      const data = new DataTransfer();
      data.items.add(media);
      editor.focus();
      editor.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
      const input = await preview;
      let prepared = false;
      if (!input) {
        status.textContent = "O Telegram não abriu a prévia. Anexe o arquivo manualmente; a colagem simulada pode não ser aceita.";
      } else if (caption) {
        if (input.textContent.trim()) {
          status.textContent = "A prévia abriu, mas a legenda não está vazia. Adicione o texto manualmente e confira antes de enviar.";
        } else {
          input.focus();
          const inserted = document.execCommand("insertText", false, caption);
          prepared = !!inserted;
          status.textContent = inserted
            ? "Prévia preparada. Confira o destino, a mídia e a legenda; depois envie manualmente."
            : "A prévia abriu, mas a legenda não pôde ser inserida. Adicione-a manualmente.";
        }
      } else {
        prepared = true;
        status.textContent = "Prévia aberta. Confira o destino e a mídia; depois envie manualmente.";
      }
      if (prepared && shouldSend) {
        if (currentChatKey() !== chat || !editor.isConnected) {
          status.textContent = "O chat mudou. Nada foi enviado; confira o destino.";
        } else {
          const send = input.closest(".popup-container")?.querySelector("button.simple-message-input-confirm");
          if (!send || send.disabled || send.getAttribute("aria-disabled") === "true") {
            status.textContent = "A prévia abriu, mas o botão de envio está indisponível. Envie manualmente.";
          } else {
            send.click();
            status.textContent = "O botão Enviar foi clicado. Confira no Telegram se a publicação foi entregue.";
          }
        }
      }
    } catch (error) {
      status.textContent = `Não foi possível preparar a publicação: ${error.message || error}`;
    } finally {
      observer?.disconnect();
      clearTimeout(timer);
      button.disabled = false;
    }
  };
  let folderPosts = [];
  let folderRun = null;
  let folderSignature = "";
  const checkpointFor = (chat) => {
    try {
      const value = JSON.parse(localStorage.getItem(`tel-post-checkpoint-v1:${hashText(chat + "|" + folderSignature)}`) || "null");
      return value?.chat === chat && value.signature === folderSignature ? value : null;
    } catch { return null; }
  };
  const saveCheckpoint = (chat, index) => {
    try {
      localStorage.setItem(`tel-post-checkpoint-v1:${hashText(chat + "|" + folderSignature)}`,
        JSON.stringify({ chat, signature: folderSignature, index, at: Date.now() }));
      return true;
    } catch { return false; }
  };
  const showCheckpoint = () => {
    const saved = folderSignature && checkpointFor(currentChatKey());
    $(".folder-resume").disabled = !saved || saved.index >= folderPosts.length;
    $(".folder-checkpoint").textContent = saved
      ? `O botão Enviar foi clicado no item ${saved.index} de ${folderPosts.length}. Confira a entrega no Telegram antes de continuar.`
      : "";
  };
  $(".post-folder").onchange = () => {
    const files = [...$(".post-folder").files];
    const nameOf = file => file.webkitRelativePath || file.name;
    const key = name => name.toLocaleLowerCase();
    const captions = new Map();
    for (const file of files.filter(file => /\.txt$/i.test(file.name))) {
      const path = key(nameOf(file));
      const entries = captions.get(path) || [];
      entries.push(file);
      captions.set(path, entries);
    }
    const mediaFiles = files.filter(file => /^(image|video)\//.test(file.type) ||
      /\.(jpe?g|png|webp|gif|avif|heic|mp4|m4v|mov|webm|mkv)$/i.test(file.name));
    mediaFiles.sort((a, b) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }));
    folderPosts = mediaFiles.map(file => {
      const stem = nameOf(file).replace(/\.[^.]+$/, "");
      const matches = [...(captions.get(key(stem + ".txt")) || []), ...(captions.get(key(stem + ".legenda.txt")) || [])];
      return { file, caption: matches.length === 1 ? matches[0] : null, ambiguous: matches.length > 1 };
    });
    folderSignature = JSON.stringify(folderPosts.map(item => [nameOf(item.file), item.file.size, item.file.lastModified]));
    const list = $(".folder-post-list");
    list.replaceChildren(...folderPosts.map(item => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.textContent = item.file.webkitRelativePath.split("/").slice(1).join("/") || item.file.name;
      const caption = document.createElement("small");
      caption.className = "folder-file-caption";
      caption.textContent = item.ambiguous ? "Legendas duplicadas, nenhuma incluída" : item.caption ? "Com legenda" : "Sem legenda";
      li.append(name, caption);
      return li;
    }));
    const captionCount = folderPosts.filter(item => item.caption).length;
    const folderName = files[0]?.webkitRelativePath.split("/")[0];
    const mediaSummary = `${folderPosts.length} ${folderPosts.length === 1 ? "mídia" : "mídias"}`;
    const captionSummary = `${captionCount} ${captionCount === 1 ? "legenda" : "legendas"}`;
    $(".folder-picker-title").textContent = folderName || (files.length ? "Pasta selecionada" : "Escolher pasta");
    $(".folder-picker-action").hidden = !files.length;
    $(".post-folder").setAttribute("aria-label", files.length ? "Trocar pasta de mídias" : "Escolher pasta de mídias");
    $(".folder-summary").textContent = files.length ? `${mediaSummary} · ${captionSummary}` : "";
    $(".folder-start").disabled = !folderPosts.length || !!folderRun;
    $(".folder-status").textContent = "";
    $(".folder-offset").max = String(Math.max(1, folderPosts.length));
    showCheckpoint();
  };
  $(".folder-resume").onclick = () => {
    const saved = checkpointFor(currentChatKey());
    if (!saved || saved.index >= folderPosts.length) return showCheckpoint();
    $(".folder-offset").value = String(saved.index + 1);
    $(".folder-status").textContent = "Posição inicial atualizada. Confirme a entrega do item anterior antes de enviar.";
  };
  $(".folder-stop").onclick = () => {
    if (folderRun) {
      folderRun.cancelled = true;
      $(".folder-status").textContent = "Parando após o item atual. Confira a entrega no Telegram.";
    }
  };
  $(".folder-start").onclick = async () => {
    if (folderRun || !folderPosts.length) return;
    const chat = currentChatKey();
    const includeCaptions = $(".folder-use-captions").checked;
    const offset = Number($(".folder-offset").value);
    const limit = Number($(".folder-limit").value);
    const delay = Number($(".folder-delay").value);
    if (!Number.isInteger(offset) || offset < 1 || offset > folderPosts.length ||
        !Number.isInteger(limit) || limit < 1 || ![3000, 10000, 30000, 60000, 120000].includes(delay)) {
      $(".folder-status").textContent = "Escolha uma posição inicial, quantidade e intervalo válidos.";
      return;
    }
    const items = folderPosts.slice(offset - 1, offset - 1 + limit);
    if (!confirm(`Enviar ${items.length} mídia(s) a partir do item ${offset} para o chat aberto?\n\n${chatTitle()}\n\nConfira o destino antes de continuar.`)) return;
    const run = folderRun = { cancelled: false };
    ui.root.classList.add("posting-folder");
    $(".folder-start").disabled = true;
    $(".folder-stop").disabled = false;
    $(".post-folder").disabled = true;
    $(".folder-use-captions").disabled = true;
    $(".folder-offset").disabled = true;
    $(".folder-limit").disabled = true;
    $(".folder-delay").disabled = true;
    $(".folder-resume").disabled = true;
    const sendCheckbox = $(".post-send");
    const previousSend = sendCheckbox.checked;
    const prepareButton = $(".prepare-post-button");
    const status = $(".prepare-status");
    const waitFor = (predicate, timeout) => new Promise(resolve => {
      let observer;
      let timer;
      const check = () => {
        if (!predicate()) return;
        observer?.disconnect();
        clearTimeout(timer);
        resolve(true);
      };
      observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, subtree: true });
      observer.observe(status, { childList: true, subtree: true, characterData: true });
      timer = setTimeout(() => { observer.disconnect(); resolve(false); }, timeout);
      check();
    });
    try {
      for (let i = 0; i < items.length && !run.cancelled; i++) {
        if (currentChatKey() !== chat) throw new Error("O destino mudou. Fila interrompida.");
        if (document.querySelector('.popup-container .simple-message-input-input[contenteditable="true"]')) {
          throw new Error("Já existe uma prévia aberta no Telegram. Feche-a antes de continuar.");
        }
        const item = items[i];
        $(".folder-status").textContent = `Preparando item ${offset + i} (${i + 1}/${items.length}): ${item.file.name}`;
        const mediaData = new DataTransfer();
        mediaData.items.add(item.file);
        $(".post-file").files = mediaData.files;
        const captionData = new DataTransfer();
        if (includeCaptions && item.caption) captionData.items.add(item.caption);
        $(".post-caption").files = captionData.files;
        sendCheckbox.checked = true;
        status.textContent = "";
        prepareButton.click();
        const finished = await waitFor(() => !prepareButton.disabled && !!status.textContent, 15000);
        if (!finished || !status.textContent.startsWith("O botão Enviar foi clicado.")) {
          throw new Error(status.textContent || "O Telegram não preparou o item a tempo.");
        }
        const checkpointSaved = saveCheckpoint(chat, offset + i);
        if (!checkpointSaved) throw new Error("Não foi possível salvar a posição. Confira o Telegram antes de reiniciar; nenhuma nova tentativa foi feita.");
        const closed = await waitFor(() => !document.querySelector('.popup-container .simple-message-input-input[contenteditable="true"]'), 30000);
        if (!closed) throw new Error("O Telegram não fechou a prévia. Confira a entrega antes de continuar; nenhuma nova tentativa foi feita.");
        $(".folder-status").textContent = `Enviar clicado para ${i + 1}/${items.length}. Confirme a entrega no Telegram.`;
        if (i + 1 < items.length && !run.cancelled) {
          const deadline = Date.now() + delay;
          while (!run.cancelled && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, Math.min(250, deadline - Date.now())));
          }
        }
      }
      if (!run.cancelled) $(".folder-status").textContent = `Enviar clicado para ${items.length} item(ns). Confirme a entrega no Telegram.`;
    } catch (error) {
      $(".folder-status").textContent = `Fila interrompida: ${error.message || error}`;
    } finally {
      sendCheckbox.checked = previousSend;
      folderRun = null;
      ui.root.classList.remove("posting-folder");
      $(".folder-start").disabled = !folderPosts.length;
      $(".folder-stop").disabled = true;
      $(".post-folder").disabled = false;
      $(".folder-use-captions").disabled = false;
      $(".folder-offset").disabled = false;
      $(".folder-limit").disabled = false;
      $(".folder-delay").disabled = false;
      showCheckpoint();
    }
  };
  ui.toggleAll.onclick = () => {
    const pickable = visibleItems().filter(selectable);
    const select = !pickable.every((it) => it.selected);
    pickable.forEach((it) => (it.selected = select));
    render();
  };
  ui.pick.onclick = async () => {
    if (!ui.root.classList.contains("needs-access")) return pickFolder();
    try {
      state.access = await state.dir.requestPermission({ mode: "readwrite" });
    } catch (e) {
      log("Folder unavailable, choose it again", e);
      state.dir = null;
      state.access = null;
    }
    render();
    verifySaved();
  };
  ui.start.onclick = startBatch;
  ui.retryFailed.onclick = () => {
    const failed = [...state.items.values()].filter(item => item.status === "error");
    startBatch({ items: failed });
  };
  $(".btn-cancel").onclick = () => {
    state.cancelled = true;
    state.batchTransfer?.abort();
  };

  // Finished files are kept, but the ones in flight would restart from zero
  window.addEventListener("beforeunload", (e) => {
    if (!state.running) return;
    e.preventDefault();
    e.returnValue = "";
  });

  host.addEventListener("tel-batch-build", () => {
    const version = host.getAttribute("data-extension-version");
    if (version) setText($(".panel-version"), "v" + version);
  });
  document.body.appendChild(host);
  document.addEventListener("click", trackOpenedVideo, true);
  for (const event of ["loadedmetadata", "playing"]) document.addEventListener(event, syncPlayingVideo, true);
  host.dispatchEvent(new Event("tel-batch-ready", { bubbles: true }));
  Promise.all([idb("done", "readonly", (s) => s.getAllKeys()), idb("done", "readonly", (s) => s.getAll())])
    .then(([keys, values]) => keys.forEach((k, i) => done.set(k, values[i]?.name)))
    .catch((e) => log("Could not load saved state", e))
    .finally(() => {
      // Items scanned before history loaded may not know they were already downloaded
      for (const it of state.items.values()) {
        if (it.status === "idle" && done.has(it.key)) Object.assign(it, { status: "exists", selected: false });
      }
      render();
      verifySaved();
    });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && ui.root.classList.contains("open")) refresh();
  });
  scheduleRefresh();
  refresh();
  log("Ready");
})();
