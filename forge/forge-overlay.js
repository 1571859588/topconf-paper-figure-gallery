/* forge-overlay.js — local extension, not part of the workflow-locked app.
 *
 * Adds a "pick as reference" checkbox directly inside the reference lightbox
 * (查看大图), so a figure can be selected/unselected while viewing it large,
 * without closing the lightbox and hunting for the thumbnail again.
 *
 * How it works without touching the locked module code: card selection is a
 * delegated click handler on #grid. This overlay finds the card of the figure
 * currently shown in the lightbox and dispatches one standard click on it, so
 * the page's own logic runs (MAX_REFS guard, count hint, refs strip, card
 * patch). If that card is not rendered yet (lazy chunks), a hidden temporary
 * .rc element with the right data-id is appended, clicked and removed.
 * Selected state is read from the refs strip, which renders every selected
 * gallery figure whether its card is rendered or not.
 */
(function () {
  "use strict";
  if (window.__ffOverlayInstalled) return;
  window.__ffOverlayInstalled = true;

  var t = function (k) { return (window.GAL_I18N && GAL_I18N.t(k)) || k; };
  var lb = document.getElementById("forgeLightbox");
  var lbImg = document.getElementById("forgeLbImg");
  var dialog = lb && lb.querySelector(".forge-lb-dialog");
  if (!lb || !lbImg || !dialog) return;

  /* ---------- UI: checkbox pinned to the top-left of the large image ---------- */
  var label = document.createElement("label");
  label.id = "ffLbPick";
  label.title = t("pick.add");
  label.innerHTML =
    '<input type="checkbox" id="ffLbPickBox"><span class="ff-lb-pick-box" aria-hidden="true"></span><span id="ffLbPickText"></span>';
  dialog.appendChild(label);
  var box = label.querySelector("input");
  var text = label.querySelector("#ffLbPickText");

  var css = document.createElement("style");
  css.textContent =
    "#ffLbPick{position:absolute;left:12px;top:10px;z-index:2;display:inline-flex;align-items:center;gap:7px;" +
    "padding:7px 14px 7px 10px;border-radius:999px;background:rgba(255,255,255,.94);cursor:pointer;" +
    "box-shadow:0 4px 14px rgba(0,0,0,.22);font-size:13px;font-weight:700;color:var(--indigo, #4338ca);" +
    "user-select:none;-webkit-user-select:none}" +
    "#ffLbPick input{position:absolute;opacity:0;pointer-events:none}" +
    "#ffLbPick .ff-lb-pick-box{width:16px;height:16px;border-radius:4px;border:2px solid currentColor;" +
    "display:inline-flex;align-items:center;justify-content:center;font-size:11px;line-height:1;color:#fff;" +
    "background:transparent;flex:none}" +
    "#ffLbPick.sel{background:var(--indigo, #4338ca);color:#fff}" +
    "#ffLbPick.sel .ff-lb-pick-box{background:#fff;color:var(--indigo, #4338ca);border-color:#fff}";
  document.head.appendChild(css);

  /* ---------- image -> id map (same JSON the page itself loads) ---------- */
  var byImage = null;
  function ensureMap() {
    if (byImage) return Promise.resolve(byImage);
    return fetch("data/figures.json")
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (figs) {
        byImage = new Map();
        figs.forEach(function (f) { byImage.set(f.image, f.id); });
        return byImage;
      })
      .catch(function () { byImage = new Map(); return byImage; });
  }

  /* ---------- selected state: the refs strip lists every selected figure ---------- */
  function isSelected() {
    var cur = lbImg.src;
    return Array.prototype.some.call(
      document.querySelectorAll("#refsStrip .refmini img"),
      function (i) { return i.src === cur; }
    );
  }
  function syncUI() {
    var sel = isSelected();
    box.checked = sel;
    text.textContent = t(sel ? "pick.sel" : "pick.add");
    label.classList.toggle("sel", sel);
    label.setAttribute("aria-pressed", String(sel));
  }

  /* ---------- toggle: one standard click on the figure's card ---------- */
  function clickCard(card) {
    card.click(); /* runs the page's delegated #grid handler */
    syncUI();
  }
  function toggle() {
    var card = Array.prototype.find.call(
      document.querySelectorAll("#grid .rc"),
      function (el) {
        var im = el.querySelector("img.thumb");
        return im && im.src === lbImg.src;
      }
    );
    if (card) { clickCard(card); return; }
    /* Card not rendered yet (lazy chunk): resolve the id and click a temp card. */
    var src = lbImg.getAttribute("src") || "";
    var img = src.indexOf("../") === 0 ? src.slice(3) : null;
    ensureMap().then(function (map) {
      var id = img && map.get(img);
      if (!id) { syncUI(); return; }
      var tmp = document.createElement("div");
      tmp.className = "rc";
      tmp.dataset.id = id;
      tmp.style.display = "none";
      document.getElementById("grid").appendChild(tmp);
      clickCard(tmp);
      tmp.remove();
    });
  }

  /* Label click: keep the native box visual in sync ourselves. */
  label.addEventListener("click", function (e) {
    e.preventDefault();
    e.stopPropagation();
    toggle();
  });

  /* ---------- keep in sync: open, navigate, language switch ---------- */
  new MutationObserver(syncUI).observe(lbImg, { attributes: true, attributeFilter: ["src"] });
  new MutationObserver(syncUI).observe(lb, { attributes: true, attributeFilter: ["hidden"] });
  new MutationObserver(syncUI).observe(document.getElementById("refsStrip") || document.body, { childList: true, subtree: true });
  document.addEventListener("langchange", syncUI);
  syncUI();
})();

/* =====================================================================
 * Feature 2 (2026-12-09): figure-text language option for image generation.
 *
 * Adds a 「图内文字」 select (自动 / 中文 / English) to the image-mode row of
 * the 🎨 card. When a language is chosen, image requests to
 * /v1/images/generations|edits have their prompt machine-translated into that
 * language first (via the same-origin chat API, using the 🔑 key and the
 * current analysis model), plus a directive that all text rendered inside the
 * figure must use that language. "自动" leaves the prompt untouched.
 *
 * Implemented by patching window.fetch: the locked module code calls the
 * global fetch at request time (no local capture), so a transparent wrapper
 * sees every image POST. JSON and multipart (reference-image edits) bodies
 * are both handled. Any translation failure falls back to the original
 * prompt — generation is never blocked.
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffLangInstalled) return;
  window.__ffLangInstalled = true;

  var origFetch = window.fetch.bind(window);
  var hasCJK = function (s) { return /[㐀-鿿豈-﫿]/.test(s || ""); };
  var L = function (zh, en) { return (window.GAL_I18N && GAL_I18N.lang === "en") ? en : zh; };

  var DIRECTIVE = {
    en: " All text, labels, legends and annotations rendered inside the figure must be in English.",
    zh: " 图中出现的所有文字、标签、图例与说明必须使用中文。"
  };
  var SYSTEM = {
    en: "将用户给出的图像生成提示词完整翻译成英文。只输出译文本身：保留全部结构、顺序、样式、颜色与排版描述；技术名词用英文惯用写法；若提示词中指定了图中文字/标签使用的语言（如\"中文标注\"），一律改写为使用英文；不要添加任何解释、引号或代码块。",
    zh: "将用户给出的图像生成提示词完整翻译成中文。只输出译文本身：保留全部结构、顺序、样式、颜色与排版描述；技术名词用中文惯用译法（必要时括注英文）；若提示词中指定了图中文字/标签使用的语言（如\"英文标注\"），一律改写为使用中文；不要添加任何解释、引号或代码块。"
  };

  /* ---------- UI: language select inside the image-mode dimensions row ---------- */
  var row = document.getElementById("imageDimensionsRow");
  if (!row) return;
  var lab = document.createElement("span");
  lab.className = "blab";
  var sel = document.createElement("select");
  sel.id = "ffImgLang";
  sel.innerHTML =
    '<option value="auto"></option><option value="zh"></option><option value="en"></option>';
  row.appendChild(lab);
  row.appendChild(sel);
  function labelUI() {
    lab.textContent = L("图内文字", "Figure text");
    var opts = sel.options;
    opts[0].textContent = L("自动（不翻译）", "Auto (no translation)");
    opts[1].textContent = L("中文", "Chinese");
    opts[2].textContent = "English";
  }
  labelUI();
  document.addEventListener("langchange", labelUI);
  sel.value = localStorage.getItem("ff_img_lang") || "auto";
  if (![...sel.options].some(function (o) { return o.value === sel.value; })) sel.value = "auto";
  sel.addEventListener("change", function () {
    try { localStorage.setItem("ff_img_lang", sel.value); } catch (e) {}
  });

  /* ---------- translation via the same-origin chat API ---------- */
  function translate(text, lang, chatUrl) {
    var key = (document.getElementById("key") || {}).value || "";
    key = key.trim();
    if (!key) return Promise.resolve(null);
    var model = ((document.getElementById("analyzeModel") || {}).value
      || (document.getElementById("parseModel") || {}).value || "glm-5.3-mb").trim();
    if (!model) model = "glm-5.3-mb";
    var ac = new AbortController();
    var timer = setTimeout(function () { ac.abort(); }, 90000);
    return origFetch(chatUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
      body: JSON.stringify({
        model: model,
        temperature: 0.1,
        max_tokens: 4000,
        messages: [
          { role: "system", content: SYSTEM[lang] },
          { role: "user", content: text }
        ]
      }),
      signal: ac.signal
    }).then(function (r) {
      if (!r.ok) return null;
      return r.json();
    }).then(function (d) {
      clearTimeout(timer);
      var m = d && d.choices && d.choices[0] && d.choices[0].message;
      var out = (m && (m.content || m.reasoning_content) || "").trim();
      out = out.replace(/^```[a-z]*\s*/i, "").replace(/\s*```$/, "").trim();
      return out || null;
    }).catch(function () {
      clearTimeout(timer);
      return null;
    });
  }

  function maybeTranslate(text, lang, chatUrl) {
    var cjk = hasCJK(text);
    if (lang === "en" && !cjk) return Promise.resolve(null); /* already English */
    if (lang === "zh" && cjk) return Promise.resolve(null); /* already Chinese */
    return translate(text, lang, chatUrl).then(function (t) {
      return t ? t + DIRECTIVE[lang] : null;
    });
  }

  /* ---------- transparent fetch patch for image requests ---------- */
  window.fetch = function (input, init) {
    try {
      var url = typeof input === "string" ? input : ((input && input.url) || "");
      var path = String(url).split("?")[0];
      var m = path && path.match(/^(.*)\/images\/(generations|edits)$/);
      if (init && m && (init.method || "").toUpperCase() === "POST" && sel.value !== "auto") {
        var chatUrl = m[1] + "/chat/completions";
        return (function () {
          var init2 = Object.assign({}, init);
          var body = init2.body;
          if (typeof FormData !== "undefined" && body instanceof FormData) {
            var p = String(body.get("prompt") || "");
            return maybeTranslate(p, sel.value, chatUrl).then(function (t) {
              if (t) body.set("prompt", t);
              return origFetch(input, init2);
            }, function () { return origFetch(input, init2); });
          }
          if (typeof body === "string") {
            var d;
            try { d = JSON.parse(body); } catch (e) { d = null; }
            if (d && typeof d.prompt === "string") {
              return maybeTranslate(d.prompt, sel.value, chatUrl).then(function (t) {
                if (t) { d.prompt = t; init2.body = JSON.stringify(d); }
                return origFetch(input, init2);
              }, function () { return origFetch(input, init2); });
            }
          }
          return origFetch(input, init2);
        })();
      }
    } catch (e) { /* fall through untouched */ }
    return origFetch(input, init);
  };
})();

/* =====================================================================
 * Feature 3 (2026-12-09): keep Step 3's result on screen and make Step 4
 * opt-in.
 *
 * Upstream behavior after an image generation succeeds: the draft IS rendered
 * in #out above the 下载图片 button, but the page immediately auto-scrolls to
 * card 4 and the editable reconstruction starts by itself (a 1-3 min vision
 * call), so the draft flashes by and Step 4 begins without being asked.
 *
 * This overlay changes both, without touching the locked module code:
 *   - When an /images/generations|edits response comes back OK, card-4
 *     auto-scrolls are suppressed for a short window so the draft stays in
 *     view (the 下载图片 flow is untouched).
 *   - The automatic reconstruction's vision request (recognizable by the
 *     editableScenePrompt marker "Reconstruct this image as an editable
 *     vector scene") is deferred instead of sent: the request is held,
 *     card 4 shows a 「开始第 4 步」 button, and only when the user clicks it
 *     is the held request actually sent. Everything else — retries after the
 *     release, refine, stop (AbortController), manual uploads in Step 4 —
 *     passes through untouched.
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffGateInstalled) return;
  window.__ffGateInstalled = true;

  var innerFetch = window.fetch.bind(window); /* feature-2 patched fetch */
  var origScroll = Element.prototype.scrollIntoView;
  var L = function (zh, en) { return (window.GAL_I18N && GAL_I18N.lang === "en") ? en : zh; };
  var MARKER = "Reconstruct this image as an editable vector scene";

  var gate = { state: "idle", armedAt: 0, held: null };

  /* ---------- fetch patch ---------- */
  window.fetch = function (input, init) {
    try {
      var url = typeof input === "string" ? input : ((input && input.url) || "");
      var path = String(url).split("?")[0];
      var method = ((init && init.method) || "").toUpperCase();
      if (method === "POST" && /\/images\/(generations|edits)$/.test(path)) {
        /* A new draft is about to render: arm the gate so card 4's auto-scroll
           (which runs right after this response resolves) is suppressed. */
        return innerFetch(input, init).then(function (r) {
          if (r && r.ok) {
            discardHeld(L("已开始新的生成，跳过上一次未开始的第 4 步识别。", "A new generation started; the previous not-yet-started Step 4 recognition was skipped."));
            gate.state = "waiting";
            gate.armedAt = Date.now();
          } else if (gate.state === "waiting") {
            gate.state = "idle"; /* generation failed — nothing to gate */
          }
          return r;
        });
      }
      if (method === "POST" && /\/(chat\/completions|responses|messages)$/.test(path)
          && typeof (init && init.body) === "string" && init.body.indexOf(MARKER) >= 0) {
        if (gate.state !== "waiting") {
          gate.state = "running"; /* manual trigger (our button already released) */
          return innerFetch(input, init);
        }
        return new Promise(function (resolve, reject) {
          var entry = { input: input, init: init, resolve: resolve, reject: reject, onAbort: null };
          var signal = init && init.signal;
          if (signal) {
            entry.onAbort = function () {
              if (gate.held === entry) {
                gate.held = null;
                gate.state = "idle";
                hideGateUI();
                reject(new DOMException("Stopped", "AbortError"));
              }
            };
            if (signal.aborted) { entry.onAbort(); return; }
            signal.addEventListener("abort", entry.onAbort, { once: true });
          }
          discardHeld(L("新的识别请求已替代等待中的请求。", "A newer recognition request replaced the waiting one."));
          gate.held = entry;
          showGateUI();
        });
      }
    } catch (e) { /* fall through untouched */ }
    return innerFetch(input, init);
  };

  function discardHeld(reason) {
    var held = gate.held;
    if (!held) return;
    gate.held = null;
    hideGateUI();
    try { held.reject(new Error(reason || "cancelled")); } catch (e) {}
  }

  /* ---------- suppress card-4 auto-scroll right after a generation ---------- */
  Element.prototype.scrollIntoView = function () {
    try {
      if (this.id === "card4" || (this.closest && this.closest("#card4"))) {
        if (gate.state === "waiting" && !gate.held && Date.now() - gate.armedAt < 8000) return;
      }
    } catch (e) {}
    return origScroll.apply(this, arguments);
  };

  /* ---------- gate UI in card 4 ---------- */
  var gateEl = null, statusObs = null;
  function ensureGateEl() {
    if (gateEl) return gateEl;
    var card = document.getElementById("card4");
    if (!card) return null;
    gateEl = document.createElement("div");
    gateEl.id = "ffStep4Gate";
    var note = document.createElement("p");
    note.id = "ffStep4Note";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "ffStep4Btn";
    btn.className = "btn-primary";
    btn.addEventListener("click", release);
    gateEl.appendChild(note);
    gateEl.appendChild(btn);
    var step = card.querySelector(".step");
    if (step && step.nextSibling) card.insertBefore(gateEl, step.nextSibling);
    else card.appendChild(gateEl);
    gateEl.style.display = "none";
    return gateEl;
  }
  function labelGate() {
    if (!gateEl) return;
    gateEl.querySelector("#ffStep4Btn").textContent = L("开始第 4 步：编辑并导出", "Start Step 4: Edit & Export");
    gateEl.querySelector("#ffStep4Note").textContent = L(
      "第 3 步初稿已生成，上方可查看与下载。需要编辑导出时，点击下方按钮开始第 4 步的整图识别（约 1–3 分钟）。",
      "The Step 3 draft is ready — view and download it above. To edit and export, press the button below to start the Step 4 whole-image recognition (~1–3 min).");
  }
  function showGateUI() {
    var el = ensureGateEl();
    if (!el) return;
    labelGate();
    el.style.display = "";
    var rs = document.getElementById("reconStatus");
    if (rs) { rs.dataset.ffPrevDisplay = rs.style.display || ""; rs.style.display = "none"; }
    var es = document.getElementById("exportStatus");
    if (es) {
      if (!statusObs) {
        statusObs = new MutationObserver(function () {
          if (gate.held) {
            var want = L("等待开始：第 3 步初稿已就绪，点击上方「开始第 4 步」继续。",
                         "Waiting: the Step 3 draft is ready; press the button above to continue.");
            if (es.textContent !== want) es.textContent = want;
          }
        });
        statusObs.observe(es, { childList: true, characterData: true, subtree: true });
      }
      var want = L("等待开始：第 3 步初稿已就绪，点击上方「开始第 4 步」继续。",
                   "Waiting: the Step 3 draft is ready; press the button above to continue.");
      if (es.textContent !== want) es.textContent = want;
    }
    /* Bring the freshly rendered draft into view (the module's own scroll to
       card 4 was suppressed above). */
    var out = document.getElementById("out");
    if (out && out.style.display !== "none") origScroll.call(out, { behavior: "smooth", block: "center" });
  }
  function hideGateUI() {
    if (gateEl) gateEl.style.display = "none";
    var rs = document.getElementById("reconStatus");
    if (rs) { rs.style.display = rs.dataset.ffPrevDisplay || ""; }
    if (statusObs) { statusObs.disconnect(); statusObs = null; }
  }
  function release() {
    var held = gate.held;
    gate.held = null;
    gate.state = "running";
    hideGateUI();
    var es = document.getElementById("exportStatus");
    if (es && window.GAL_I18N) {
      try { es.textContent = GAL_I18N.t("recon.reading"); } catch (e) {}
    }
    if (held) {
      if (held.onAbort && held.init && held.init.signal) {
        try { held.init.signal.removeEventListener("abort", held.onAbort); } catch (e) {}
      }
      held.resolve(innerFetch(held.input, held.init));
    } else if (typeof window.__ffReconstruct === "function") {
      window.__ffReconstruct(); /* gate missed the request (early failure) — rerun */
    }
    var card = document.getElementById("card4");
    if (card) origScroll.call(card, { behavior: "smooth", block: "start" });
  }
  document.addEventListener("langchange", labelGate);

  /* A manual click on the native Step-4 rebuild button is an explicit "start
     Step 4 now" — never gate it (covers the case where the automatic run died
     before making any request, e.g. no reconstruction model selected). */
  var reconBtn = document.getElementById("reconBtn");
  if (reconBtn) reconBtn.addEventListener("click", function () {
    if (gate.held) release();
    else if (gate.state === "waiting") gate.state = "running";
  });

  /* Gate UI styling (kept minimal to blend with card 4). */
  var css = document.createElement("style");
  css.textContent =
    "#ffStep4Gate{margin:12px 0;padding:14px 16px;border:1.5px dashed var(--indigo,#4338ca);" +
    "border-radius:14px;background:rgba(79,70,229,.06);text-align:center}" +
    "#ffStep4Gate #ffStep4Note{margin:0 0 10px;font-size:12.5px;line-height:1.6;" +
    "color:var(--muted,#64748b)}" +
    "#ffStep4Gate #ffStep4Btn{width:100%}";
  document.head.appendChild(css);
})();

/* =====================================================================
 * Feature 4 (2026-12-09): export the picked reference figures as a JSON id
 * array, for the server-side pipeline API (/api/draft on gallery-server.py).
 *
 * The human's only job in the automated flow is picking good references in
 * Step 2; this button turns that choice into a portable JSON file (ids +
 * metadata + usage notes) that any external model or agent can consume —
 * e.g. one that writes the figure prompt from the project's source code
 * instead of PDF extraction, then POSTs /api/draft with these refIds.
 * Selected uploads (blob images, no gallery id) are counted and skipped.
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffExportRefsInstalled) return;
  window.__ffExportRefsInstalled = true;

  var L = function (zh, en) { return (window.GAL_I18N && GAL_I18N.lang === "en") ? en : zh; };
  var tools = document.querySelector(".refs-tools");
  if (!tools) return;

  var btn = document.createElement("button");
  btn.type = "button";
  btn.id = "ffExportRefsBtn";
  btn.className = "btn-ghost";
  btn.style.marginLeft = "8px";
  btn.hidden = true;
  tools.appendChild(btn);
  function label() {
    btn.textContent = L("⬇ 导出已选用例(JSON)", "⬇ Export refs (JSON)");
    btn.title = L("下载当前已选参考图的 id 数组与元数据,配合 /api/draft 使用",
                  "Download the picked reference ids + metadata for use with /api/draft");
  }
  label();
  document.addEventListener("langchange", label);

  var records = null;
  function loadRecords() {
    if (records) return Promise.resolve(records);
    return fetch("data/figures.json")
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (figs) {
        records = {};
        figs.forEach(function (f) { records[f.id] = f; });
        return records;
      })
      .catch(function () { records = {}; return records; });
  }

  function selectedGalleryIds() {
    /* Every picked reference renders a .refmini whose ✕ button carries the id. */
    return Array.prototype.map.call(
      document.querySelectorAll("#refsStrip .refmini .x"),
      function (x) { return x.dataset.id; }
    );
  }

  function exportRefs() {
    loadRecords().then(function (recs) {
      var ids = selectedGalleryIds();
      var refIds = ids.filter(function (id) { return !!recs[id]; });
      var uploadsSkipped = ids.length - refIds.length;
      var origin = location.origin;
      var out = {
        exportedAt: new Date().toISOString(),
        count: refIds.length,
        refIds: refIds,
        refs: refIds.map(function (id) {
          var f = recs[id];
          return {
            id: id, title: f.title, venue: f.venue, year: f.year,
            pattern: f.pattern, paper: f.paper || null, image: f.image,
            urls: { static: origin + "/" + f.image, api: origin + "/api/refs/" + id }
          };
        }),
        uploadsSkipped: uploadsSkipped || undefined,
        usage: {
          draft: "POST " + origin + "/api/draft",
          headers: { "Content-Type": "application/json", "Authorization": "Bearer <llm-center key>" },
          body: { prompt: "<figure prompt written by your model>", refIds: "this refIds array (optional, <=10)", model: "gpt-image-2.5-sunburst", size: "2048x1152" },
          notes: "Only refIds are human-picked; the prompt can be generated by an external model reading the project source. GET " + origin + "/api/help for the full listing."
        }
      };
      var blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "figure-forge-refs.json";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
    });
  }
  btn.addEventListener("click", exportRefs);

  /* Show the button only while at least one reference is picked. */
  function sync() {
    btn.hidden = !document.querySelector("#refsStrip .refmini");
  }
  var strip = document.getElementById("refsStrip");
  if (strip) new MutationObserver(sync).observe(strip, { childList: true, subtree: true });
  sync();
})();

/* =====================================================================
 * Feature 9 (2026-12-13): import a reference-id JSON (the counterpart of the
 * export button). Reads a previously exported file (either the full export
 * object or a bare id array) and re-selects those gallery figures, so a
 * session can be resumed without re-picking thumbnails. Selection goes
 * through the page's own delegated #grid click (MAX_REFS guard, count hint,
 * refs strip all update); already-selected ids are left untouched, unknown
 * ids are reported.
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffImportRefsInstalled) return;
  window.__ffImportRefsInstalled = true;

  var L = function (zh, en) { return (window.GAL_I18N && GAL_I18N.lang === "en") ? en : zh; };
  var tools = document.querySelector(".refs-tools");
  if (!tools) return;

  var btn = document.createElement("button");
  btn.type = "button";
  btn.id = "ffImportRefsBtn";
  btn.className = "btn-ghost";
  btn.style.marginLeft = "8px";
  tools.appendChild(btn);
  var msg = document.createElement("span");
  msg.id = "ffImportRefsMsg";
  msg.style.cssText = "margin-left:8px;font-size:12px;color:var(--muted,#64748b);";
  tools.appendChild(msg);
  var input = document.createElement("input");
  input.type = "file";
  input.accept = ".json,application/json";
  input.style.display = "none";
  document.body.appendChild(input);

  function label() {
    btn.textContent = L("⬆ 导入用例(JSON)", "⬆ Import refs (JSON)");
    btn.title = L("导入之前导出的参考图 JSON,自动恢复勾选",
                  "Import a previously exported refs JSON and re-select them");
  }
  label();
  document.addEventListener("langchange", label);

  var records = null;
  function loadRecords() {
    if (records) return Promise.resolve(records);
    return fetch("data/figures.json")
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (figs) {
        records = {};
        figs.forEach(function (f) { records[f.id] = f; });
        return records;
      })
      .catch(function () { records = {}; return records; });
  }

  function currentSelectedIds() {
    return Array.prototype.map.call(
      document.querySelectorAll("#refsStrip .refmini .x"),
      function (x) { return x.dataset.id; }
    );
  }
  function selectById(id) {
    var card = Array.prototype.find.call(
      document.querySelectorAll("#grid .rc"),
      function (el) { return el.dataset.id === id; }
    );
    if (card) { card.click(); return; }
    var grid = document.getElementById("grid");
    if (!grid) return;
    var tmp = document.createElement("div");
    tmp.className = "rc";
    tmp.dataset.id = id;
    tmp.style.display = "none";
    grid.appendChild(tmp);
    tmp.click();
    tmp.remove();
  }

  function extractIds(d) {
    var ids = [];
    if (Array.isArray(d)) ids = d;
    else if (d && Array.isArray(d.refIds)) ids = d.refIds;
    else if (d && Array.isArray(d.refs)) {
      ids = d.refs.map(function (r) { return r && typeof r === "object" ? r.id : r; });
    }
    return ids.filter(function (x) { return typeof x === "string" && x; });
  }

  var msgTimer = null;
  function say(text) {
    msg.textContent = text;
    if (msgTimer) clearTimeout(msgTimer);
    msgTimer = setTimeout(function () { msg.textContent = ""; }, 8000);
  }

  function handleFile(file) {
    file.text().then(function (text) {
      var d;
      try { d = JSON.parse(text); }
      catch (e) { say(L("文件不是合法 JSON", "File is not valid JSON")); return; }
      var ids = Array.from(new Set(extractIds(d)));
      if (!ids.length) { say(L("文件里没有找到参考图 id", "No reference ids found in the file")); return; }
      loadRecords().then(function (recs) {
        var unknown = ids.filter(function (id) { return !recs[id]; });
        var known = ids.filter(function (id) { return !!recs[id]; });
        var sel = currentSelectedIds();
        var added = 0, already = 0;
        known.forEach(function (id) {
          if (sel.indexOf(id) >= 0) { already++; return; }
          selectById(id);
          sel.push(id);
          added++;
        });
        var parts = [L("已勾选 " + added + " 张", added + " selected")];
        if (already) parts.push(L("已选过 " + already + " 张", already + " already selected"));
        if (unknown.length) parts.push(L("未知 id " + unknown.length + " 个跳过", unknown.length + " unknown ids skipped"));
        say(parts.join(" · "));
      });
    }).catch(function () { say(L("读取文件失败", "Could not read the file")); });
  }

  btn.addEventListener("click", function () { input.value = ""; input.click(); });
  input.addEventListener("change", function () {
    if (input.files && input.files[0]) handleFile(input.files[0]);
  });
})();

/* =====================================================================
 * Feature 5 (2026-12-09): resolution guard.
 *
 * Verified 2026-12-09: the llm-center upstream's 2K/4K image channels ignore
 * response_format and return a CDN url (img2.lsyzzzz.com) that neither this
 * server nor the browser can fetch — generation then fails with
 * "image decode failed". Only 1K sizes return inline image data. So: default
 * the resolution select to 1K once, and warn whenever 2K/4K is chosen.
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffResGuardInstalled) return;
  window.__ffResGuardInstalled = true;
  var L = function (zh, en) { return (window.GAL_I18N && GAL_I18N.lang === "en") ? en : zh; };
  var sel = document.getElementById("imageResolution");
  var row = document.getElementById("imageDimensionsRow");
  if (!sel || !row) return;
  try {
    if (!localStorage.getItem("ff_res_defaulted")) {
      if (sel.value === "2K") sel.value = "1K";
      localStorage.setItem("ff_res_defaulted", "1");
    }
  } catch (e) {}
  var hint = document.createElement("p");
  hint.className = "bnote warn-inline";
  hint.style.display = "none";
  row.parentNode.insertBefore(hint, row.nextSibling);
  function sync() {
    var bad = sel.value !== "1K";
    hint.style.display = bad ? "" : "none";
    if (bad) hint.textContent = L(
      "当前后端的 2K/4K 通道只返回外链图片地址（本环境无法访问，出图会失败）；1K 实测直接返回图片数据，建议保持 1K。",
      "This backend's 2K/4K channels return a CDN link only (unreachable here, generation fails); 1K returns image data directly — prefer 1K.");
  }
  sel.addEventListener("change", sync);
  document.addEventListener("langchange", sync);
  sync();
})();

/* =====================================================================
 * Feature 6 (2026-12-13): server-provided key, auto-filled.
 *
 * Like ~/start-claude.sh puts the llm-center key in the process env, the
 * gallery server holds it in GALLERY_API_KEY and serves it at /api/key
 * (loopback-only, no CORS headers — other sites cannot read it through the
 * browser). When the 🔑 box is empty (fresh browser / cleared storage), the
 * overlay fetches it once, fills the box and lets the page's own input
 * handler persist it to localStorage, so later visits work offline of this.
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffAutoKeyInstalled) return;
  window.__ffAutoKeyInstalled = true;

  function tryFill() {
    var el = document.getElementById("key");
    if (!el || (el.value || "").trim()) return;
    fetch("/api/key").then(function (r) {
      return r.ok ? r.json() : null;
    }).then(function (d) {
      if (!d || !d.key) return;
      var box = document.getElementById("key");
      if (!box || (box.value || "").trim()) return;
      box.value = d.key;
      box.dispatchEvent(new Event("input", { bubbles: true })); /* page persists it */
    }).catch(function () { /* no key configured — manual paste as before */ });
  }
  tryFill();
  /* Provider switches restore from per-provider storage; refill when empty. */
  var prov = document.getElementById("provider");
  if (prov) prov.addEventListener("change", function () { setTimeout(tryFill, 0); });
})();

/* =====================================================================
 * Feature 7 (2026-12-13): restore the full provider list.
 *
 * The newer upstream build only offers its two sponsors: after loading the
 * manifest it runs  delete MAN.providers[sf|claude|custom]  and rebuilds the
 * 服务商 dropdown with just [infistar, nonelinear] — so OpenAI(custom) and
 * every other provider disappeared from the UI.
 *
 * Two-part restore, without touching the locked module code:
 *   1. Response.prototype.json keeps a reference to the parsed manifest
 *      object (the same object the module assigns to MAN) and re-adds the
 *      deleted entries a moment later, after the module's synchronous
 *      delete block has run.
 *   2. A MutationObserver on the #provider select re-appends the missing
 *      options whenever the app rebuilds it, and reselects the user's saved
 *      provider (dispatching a real change event so the module's own
 *      handler initialises the key/models/relay UI).
 * ===================================================================== */
(function () {
  "use strict";
  if (window.__ffProvidersInstalled) return;
  if (typeof Response === "undefined" || !Response.prototype
      || typeof Response.prototype.json !== "function") return; /* ancient runtime */
  window.__ffProvidersInstalled = true;

  var RESTORE = ["oai", "ark", "glm", "ds", "kimi", "qwen", "hy", "sf", "claude", "custom"];

  /* ---- 1) keep the module's MAN.providers complete ---- */
  var lastManifest = null; /* same object the module assigns to MAN */
  var origJson = Response.prototype.json;
  Response.prototype.json = function () {
    return origJson.call(this).then(function (d) {
      if (d && d.providers && typeof d.providers === "object"
          && (d.providers.custom || d.providers.sf || d.providers.claude)) {
        lastManifest = d;
      }
      return d;
    });
  };
  function reviveDeletedProviders() {
    if (!lastManifest || !lastManifest.providers) return;
    fetch("data/manifest.json", { cache: "no-store" })
      .then(function (r) { return r.ok ? origJson.call(r) : null; })
      .then(function (m) {
        var p = (m && m.providers) || {};
        /* The module deletes sf/claude/custom after assigning MAN; this runs
           once its option-building (and the deletes) are done, so the revived
           entries stick. Same object reference → MAN sees them. */
        ["sf", "claude", "custom"].forEach(function (k) {
          if (p[k] && !lastManifest.providers[k]) lastManifest.providers[k] = p[k];
        });
      }).catch(function () {});
  }

  /* ---- 2) re-append the missing dropdown options ---- */
  var labels = null;
  function loadLabels() {
    if (labels) return Promise.resolve(labels);
    return fetch("data/manifest.json", { cache: "no-store" })
      .then(function (r) { return r.ok ? origJson.call(r) : null; })
      .then(function (m) {
        labels = {};
        var p = (m && m.providers) || {};
        Object.keys(p).forEach(function (k) { labels[k] = p[k].label || k; });
        return labels;
      })
      .catch(function () { labels = {}; return labels; });
  }

  function restoreOptions() {
    var s = document.getElementById("provider");
    if (!s || !s.options || !s.options.length) return;
    reviveDeletedProviders(); /* after the app's init block ran (deletes done) */
    loadLabels().then(function (lab) {
      if (!s.isConnected) return;
      var existing = {};
      Array.prototype.forEach.call(s.options, function (o) { existing[o.value] = 1; });
      var changed = false;
      RESTORE.forEach(function (id) {
        if (!lab[id] || existing[id]) return;
        var o = document.createElement("option");
        o.value = id;
        o.textContent = lab[id];
        s.appendChild(o);
        changed = true;
      });
      if (!changed) return;
      var saved = "";
      try { saved = localStorage.getItem("ff_provider") || ""; } catch (e) {}
      if (saved && RESTORE.indexOf(saved) >= 0 && !s.value) {
        s.value = saved;
        s.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });
  }

  var s = document.getElementById("provider");
  if (s) {
    var pending = false;
    new MutationObserver(function () {
      if (pending) return;
      pending = true;
      setTimeout(function () { pending = false; restoreOptions(); }, 0);
    }).observe(s, { childList: true });
    restoreOptions();
  }
})();
