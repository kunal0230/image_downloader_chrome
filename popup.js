(function () {
  "use strict";

  const galleryEl = document.getElementById("gallery");
  const emptyStateEl = document.getElementById("emptyState");
  const emptyTitleEl = document.getElementById("emptyTitle");
  const emptySubtitleEl = document.getElementById("emptySubtitle");
  const countBadgeEl = document.getElementById("countBadge");
  const statusTextEl = document.getElementById("statusText");
  const searchInputEl = document.getElementById("searchInput");
  const minSizeSelectEl = document.getElementById("minSizeSelect");
  const formatSelectEl = document.getElementById("formatSelect");
  const sourceSelectEl = document.getElementById("sourceSelect");
  const autoUpgradeToggleEl = document.getElementById("autoUpgradeToggle");
  const selectAllBtn = document.getElementById("selectAllBtn");
  const clearSelBtn = document.getElementById("clearSelBtn");
  const downloadSelectedBtn = document.getElementById("downloadSelectedBtn");
  const pickBtn = document.getElementById("pickBtn");
  const refreshBtn = document.getElementById("refreshBtn");

  let activeTab = null;
  let allImages = [];
  let filteredImages = [];
  const selectedUrls = new Set();

  function setStatus(text, tone = "") {
    statusTextEl.textContent = text;
    statusTextEl.className = `status-text ${tone}`.trim();
  }

  function updateBatchButton() {
    const count = selectedUrls.size;
    downloadSelectedBtn.textContent = `Download Selected (${count})`;
    downloadSelectedBtn.disabled = count === 0;
  }

  const versionTagEl = document.getElementById("versionTag");
  if (versionTagEl && chrome.runtime.getManifest) {
    versionTagEl.textContent = `v${chrome.runtime.getManifest().version}`;
  }

  function loadPreferences() {
    chrome.storage.local.get({ autoUpgrade: true, minSize: "200" }, (prefs) => {
      autoUpgradeToggleEl.checked = Boolean(prefs.autoUpgrade);
      minSizeSelectEl.value = String(prefs.minSize);
      applyFilters();
    });
  }

  function savePreferences() {
    chrome.storage.local.set({
      autoUpgrade: autoUpgradeToggleEl.checked,
      minSize: minSizeSelectEl.value
    });
  }

  async function ensureInjected(tabId) {
    try {
      const pong = await chrome.tabs.sendMessage(tabId, { type: "MAXRES_PING" }, { frameId: 0 });
      if (pong && pong.ok) return true;
    } catch {
      // Need to inject
    }
    try {
      await chrome.scripting.executeScript({
        target: { tabId, frameIds: [0] },
        files: ["resolver.js", "content.js"]
      });
      return true;
    } catch {
      return false;
    }
  }

  async function scanCurrentTab() {
    countBadgeEl.textContent = "Scanning…";
    setStatus("Scanning page images…");
    galleryEl.innerHTML = "";
    emptyStateEl.hidden = true;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTab = tab || null;

    if (!tab || !tab.id || !tab.url || /^(chrome|chrome-extension|edge|about|devtools):/i.test(tab.url)) {
      allImages = [];
      filteredImages = [];
      countBadgeEl.textContent = "Unavailable";
      emptyTitleEl.textContent = "Cannot scan browser system page";
      emptySubtitleEl.textContent = "Open any regular website and click the extension icon.";
      emptyStateEl.hidden = false;
      setStatus("Open a webpage to capture images", "error");
      return;
    }

    const ok = await ensureInjected(tab.id);
    if (!ok) {
      allImages = [];
      filteredImages = [];
      countBadgeEl.textContent = "Blocked";
      emptyTitleEl.textContent = "Page access restricted";
      emptySubtitleEl.textContent = "Chrome prevents extensions from running on this page.";
      emptyStateEl.hidden = false;
      setStatus("Cannot access this page", "error");
      return;
    }

    try {
      const resp = await chrome.tabs.sendMessage(tab.id, { type: "MAXRES_SCAN_IMAGES" }, { frameId: 0 });
      if (resp && resp.ok && Array.isArray(resp.images)) {
        allImages = resp.images;
        applyFilters();
        setStatus(`Found ${allImages.length} image${allImages.length === 1 ? "" : "s"}`);
      } else {
        throw new Error("Empty scan response");
      }
    } catch (err) {
      allImages = [];
      filteredImages = [];
      countBadgeEl.textContent = "Error";
      emptyTitleEl.textContent = "Could not scan this page";
      emptySubtitleEl.textContent = "Try refreshing the tab and reopening the popup.";
      emptyStateEl.hidden = false;
      setStatus("Scan failed", "error");
    }
  }

  function applyFilters() {
    const query = searchInputEl.value.trim().toLowerCase();
    const minSize = parseInt(minSizeSelectEl.value, 10) || 0;
    const format = formatSelectEl.value;
    const sourceFilter = sourceSelectEl.value;

    filteredImages = allImages.filter((img) => {
      if (sourceFilter === "SMART") {
        // Hide noisy raw network beacons and unreferenced inline-script dumps by default
        // (they are still silently merged into matching image candidates!)
        if (img.source === "network" || img.source === "script") return false;
      } else if (sourceFilter !== "ALL") {
        if (sourceFilter === "meta") {
          if (img.source !== "meta" && img.source !== "jsonld") return false;
        } else if (img.source !== sourceFilter) {
          return false;
        }
      }
      const maxDim = Math.max(img.width || 0, img.height || 0);
      const isSpecialSource = img.source === "meta" || img.source === "jsonld" || img.source === "script" || img.source === "network";
      if (minSize > 0 && maxDim > 0 && maxDim < minSize) return false;
      if (minSize > 0 && maxDim === 0 && !isSpecialSource) return false;
      if (format !== "ALL" && img.format !== format) return false;
      if (query) {
        const hay = `${img.url} ${img.alt || ""} ${img.source || ""}`.toLowerCase();
        if (!hay.includes(query)) return false;
      }
      return true;
    });

    countBadgeEl.textContent = `${filteredImages.length} of ${allImages.length} shown`;
    renderGallery();
    updateBatchButton();
  }

  function updateVisibleCount() {
    const visible = galleryEl.querySelectorAll(".card").length;
    countBadgeEl.textContent = `${visible} of ${allImages.length} shown`;
  }

  function createIconSvg(type) {
    if (type === "copy") {
      return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    }
    return `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>`;
  }

  function renderGallery() {
    galleryEl.innerHTML = "";

    if (filteredImages.length === 0) {
      emptyStateEl.hidden = false;
      if (allImages.length === 0) {
        emptyTitleEl.textContent = "No images detected on this page";
        emptySubtitleEl.textContent = "Scroll to load lazy images, or use Pick on Screen.";
      } else {
        emptyTitleEl.textContent = "No matching images";
        emptySubtitleEl.textContent = "Lower the minimum size or clear your search filter.";
      }
      return;
    }

    emptyStateEl.hidden = true;
    const frag = document.createDocumentFragment();

    for (const item of filteredImages) {
      const card = document.createElement("div");
      card.className = "card" + (selectedUrls.has(item.url) ? " selected" : "");
      card.dataset.url = item.url;

      const thumbWrap = document.createElement("div");
      thumbWrap.className = "thumb-wrap";
      thumbWrap.title = item.alt || item.url;

      const checkWrap = document.createElement("div");
      checkWrap.className = "card-check-wrap";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.className = "card-check";
      checkbox.checked = selectedUrls.has(item.url);
      checkWrap.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.target !== checkbox) {
          checkbox.checked = !checkbox.checked;
          checkbox.dispatchEvent(new Event("change"));
        }
      });
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          selectedUrls.add(item.url);
          card.classList.add("selected");
        } else {
          selectedUrls.delete(item.url);
          card.classList.remove("selected");
        }
        updateBatchButton();
      });
      checkWrap.appendChild(checkbox);

      const img = document.createElement("img");
      img.loading = "lazy";
      img.decoding = "async";
      img.src = item.previewUrl || item.url;
      img.alt = "";

      thumbWrap.appendChild(checkWrap);
      thumbWrap.appendChild(img);

      if (item.hasUpgrade) {
        const upBadge = document.createElement("span");
        upBadge.className = "upgrade-badge";
        upBadge.textContent = "MaxRes";
        upBadge.title = "Higher resolution candidate detected";
        thumbWrap.appendChild(upBadge);
      }

      thumbWrap.addEventListener("click", () => {
        checkbox.checked = !checkbox.checked;
        checkbox.dispatchEvent(new Event("change"));
      });

      // Dedicated metadata row below thumbnail (never overlaps image)
      const metaRow = document.createElement("div");
      metaRow.className = "card-meta";

      const dimsEl = document.createElement("span");
      dimsEl.className = "meta-dims";
      dimsEl.textContent = item.width && item.height ? `${item.width} × ${item.height}` : "Loading…";

      const tagsEl = document.createElement("div");
      tagsEl.className = "meta-tags";

      const fmtTag = document.createElement("span");
      fmtTag.className = "tag";
      fmtTag.textContent = item.format || "IMG";
      tagsEl.appendChild(fmtTag);

      const sourceLabels = {
        meta: "META",
        jsonld: "LD+JSON",
        script: "SCRIPT",
        shadow: "SHADOW",
        video: "POSTER",
        background: "CSS",
        network: "NET",
        canvas: "CANVAS",
        svg: "SVG"
      };
      if (sourceLabels[item.source]) {
        const srcTag = document.createElement("span");
        srcTag.className = "tag tag-source";
        srcTag.textContent = sourceLabels[item.source];
        srcTag.title = `Discovered via ${sourceLabels[item.source]}`;
        tagsEl.appendChild(srcTag);
      }

      metaRow.appendChild(dimsEl);
      metaRow.appendChild(tagsEl);

      // Live real-dimension update & hide broken network/tracking images
      img.addEventListener("load", () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          item.width = img.naturalWidth;
          item.height = img.naturalHeight;
          dimsEl.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
          const minSize = parseInt(minSizeSelectEl.value, 10) || 0;
          if (minSize > 0 && Math.max(img.naturalWidth, img.naturalHeight) < minSize) {
            selectedUrls.delete(item.url);
            card.remove();
            updateBatchButton();
            updateVisibleCount();
          }
        }
      });
      img.addEventListener("error", () => {
        // Remove unreadable/non-image entries (like tracking beacons) instead of showing broken icon
        selectedUrls.delete(item.url);
        card.remove();
        updateBatchButton();
        updateVisibleCount();
      });

      const actions = document.createElement("div");
      actions.className = "card-actions";

      const dlBtn = document.createElement("button");
      dlBtn.className = "dl-btn";
      dlBtn.textContent = "Download";
      dlBtn.addEventListener("click", () => downloadSingle(item, dlBtn));

      const copyBtn = document.createElement("button");
      copyBtn.className = "mini-btn";
      copyBtn.title = "Copy highest-resolution URL";
      copyBtn.innerHTML = createIconSvg("copy");
      copyBtn.addEventListener("click", () => copyBestUrl(item));

      const openBtn = document.createElement("button");
      openBtn.className = "mini-btn";
      openBtn.title = "Open highest-resolution image in new tab";
      openBtn.innerHTML = createIconSvg("open");
      openBtn.addEventListener("click", () => openBestUrl(item));

      actions.appendChild(dlBtn);
      actions.appendChild(copyBtn);
      actions.appendChild(openBtn);

      card.appendChild(thumbWrap);
      card.appendChild(metaRow);
      card.appendChild(actions);
      frag.appendChild(card);
    }

    galleryEl.appendChild(frag);
  }

  function downloadSingle(item, btn) {
    const prevText = btn.textContent;
    btn.disabled = true;
    btn.textContent = "Verifying…";
    setStatus("Verifying highest pixel resolution…");

    chrome.runtime.sendMessage(
      {
        type: "MAXRES_RESOLVE_AND_DOWNLOAD",
        url: item.url,
        candidates: item.candidates || [],
        alt: item.alt || "",
        autoUpgrade: autoUpgradeToggleEl.checked,
        tabId: activeTab?.id || null
      },
      (resp) => {
        btn.disabled = false;
        btn.textContent = prevText;
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          setStatus(`Error: ${resp?.error || chrome.runtime.lastError?.message || "Failed"}`, "error");
          return;
        }
        const best = resp.best || {};
        const dims = best.width && best.height ? ` · ${best.width}×${best.height}` : "";
        const upLabel = best.upgraded ? ` (${best.label})` : "";
        setStatus(`Saved ${resp.filename}${dims}${upLabel}`, "success");
      }
    );
  }

  function copyBestUrl(item) {
    setStatus("Resolving best URL…");
    chrome.runtime.sendMessage(
      {
        type: "MAXRES_RESOLVE_URL",
        url: item.url,
        candidates: item.candidates || [],
        autoUpgrade: autoUpgradeToggleEl.checked
      },
      async (resp) => {
        const bestUrl = resp?.best?.url || item.url;
        try {
          await navigator.clipboard.writeText(bestUrl);
          setStatus(resp?.best?.upgraded ? `Copied upgraded URL (${resp.best.label})` : "Copied image URL", "success");
        } catch {
          setStatus("Could not access clipboard", "error");
        }
      }
    );
  }

  function openBestUrl(item) {
    chrome.runtime.sendMessage(
      {
        type: "MAXRES_RESOLVE_URL",
        url: item.url,
        candidates: item.candidates || [],
        autoUpgrade: autoUpgradeToggleEl.checked
      },
      (resp) => {
        const bestUrl = resp?.best?.url || item.url;
        chrome.tabs.create({ url: bestUrl });
      }
    );
  }

  // Event wiring
  searchInputEl.addEventListener("input", applyFilters);
  minSizeSelectEl.addEventListener("change", () => {
    savePreferences();
    applyFilters();
  });
  formatSelectEl.addEventListener("change", applyFilters);
  sourceSelectEl.addEventListener("change", applyFilters);
  autoUpgradeToggleEl.addEventListener("change", savePreferences);

  selectAllBtn.addEventListener("click", () => {
    galleryEl.querySelectorAll(".card").forEach((card) => {
      const url = card.dataset.url;
      if (!url) return;
      selectedUrls.add(url);
      card.classList.add("selected");
      const cb = card.querySelector(".card-check");
      if (cb) cb.checked = true;
    });
    updateBatchButton();
  });

  clearSelBtn.addEventListener("click", () => {
    selectedUrls.clear();
    galleryEl.querySelectorAll(".card").forEach((card) => {
      card.classList.remove("selected");
      const cb = card.querySelector(".card-check");
      if (cb) cb.checked = false;
    });
    updateBatchButton();
  });

  refreshBtn.addEventListener("click", () => {
    selectedUrls.clear();
    updateBatchButton();
    scanCurrentTab();
  });

  pickBtn.addEventListener("click", async () => {
    if (!activeTab || !activeTab.id) return;
    const ok = await ensureInjected(activeTab.id);
    if (!ok) {
      setStatus("Cannot start picker on this page", "error");
      return;
    }
    chrome.tabs.sendMessage(activeTab.id, { type: "MAXRES_START_PICKER" }, { frameId: 0 }, () => {
      window.close();
    });
  });

  downloadSelectedBtn.addEventListener("click", () => {
    const items = allImages.filter((img) => selectedUrls.has(img.url));
    if (items.length === 0) return;

    downloadSelectedBtn.disabled = true;
    downloadSelectedBtn.textContent = `Downloading ${items.length}…`;
    setStatus(`Resolving & downloading ${items.length} images…`);

    let folder = "MaxRes";
    try {
      if (activeTab?.url) {
        const host = new URL(activeTab.url).hostname.replace(/^www\./, "");
        if (host) folder = `MaxRes/${host}`;
      }
    } catch {
      // ignore
    }

    chrome.runtime.sendMessage(
      {
        type: "MAXRES_BATCH_DOWNLOAD",
        items,
        autoUpgrade: autoUpgradeToggleEl.checked,
        subfolder: folder,
        tabId: activeTab?.id || null
      },
      (resp) => {
        updateBatchButton();
        if (chrome.runtime.lastError || !resp || !resp.ok) {
          setStatus("Batch download failed", "error");
          return;
        }
        setStatus(`Downloaded ${resp.succeeded} image${resp.succeeded === 1 ? "" : "s"}${resp.failed ? ` (${resp.failed} failed)` : ""}`, resp.failed ? "error" : "success");
      }
    );
  });

  // Init
  loadPreferences();
  scanCurrentTab();
})();
