(() => {
  "use strict";

  const CORE_LANGS = ["ru", "is", "de", "es"];
  const LANG_INFO = {
    ru: { name: "Ryska", flag: "🇷🇺", tts: "ru-RU" },
    is: { name: "Isländska", flag: "🇮🇸", tts: "is-IS" },
    de: { name: "Tyska", flag: "🇩🇪", tts: "de-DE" },
    es: { name: "Spanska", flag: "🇪🇸", tts: "es-ES" },
    sv: { name: "Svenska", flag: "🇸🇪", tts: "sv-SE" },
    en: { name: "Engelska", flag: "🇬🇧", tts: "en-GB" }
  };

  const WORD_TAG_LABELS = {
    masc: "Maskulinum",
    fem: "Femininum",
    neut: "Neutrum",
    verb: "Verb",
    adj: "Adjektiv",
    adv: "Adverb",
    phrase: "Uttryck / fras",
    other: "Ord"
  };

  const WEIGHT_LABELS = ["Av", "Mycket lite", "Lite", "Medel", "Mycket", "Extra mycket"];

  const PAUSE_INTERVAL = 40;
  const CHUNK_SIZE = 10;
  const FRESH_DAYS = 14;

  const STORAGE_KEYS = {
    weights: "sprakflodet_weights_v1",
    savedPosts: "sprakflodet_saved_posts_v1",
    savedVocab: "sprakflodet_saved_vocab_v1",
    likes: "sprakflodet_likes_v1"
  };

  const state = {
    allPosts: [],
    activePosts: [],
    typeFilter: "all",
    savedTab: "all",
    view: "feed",
    weights: loadJSON(STORAGE_KEYS.weights, { ru: 3, is: 3, de: 3, es: 3 }),
    savedPosts: loadJSON(STORAGE_KEYS.savedPosts, []),
    savedVocab: loadJSON(STORAGE_KEYS.savedVocab, {}),
    likes: loadJSON(STORAGE_KEYS.likes, []),
    renderedCount: 0,
    nextPauseAt: PAUSE_INTERVAL,
    isPaused: false,
    freshQueue: [],
    recentIds: [],
    voices: []
  };

  const $ = (id) => document.getElementById(id);
  const feedEl = $("feed");
  const pauseCardEl = $("pauseCard");
  const pauseTitleEl = $("pauseTitle");
  const sentinelEl = $("scrollSentinel");
  const mixPanelEl = $("mixPanel");
  const feedViewEl = $("feedView");
  const savedViewEl = $("savedView");
  const savedListEl = $("savedList");
  const savedCountEl = $("savedCount");
  const toastEl = $("toast");

  let toastTimer = null;
  let observer = null;

  /* ==========================================
     Hjälpfunktioner
     ========================================== */
  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignorera om lokal lagring är full eller spärrad
    }
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function getLocalISODate(date = new Date()) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  function daysSince(isoDate) {
    if (!isoDate) return 9999;
    const then = new Date(isoDate + "T00:00:00");
    if (Number.isNaN(then.getTime())) return 9999;
    return Math.floor((Date.now() - then.getTime()) / (1000 * 60 * 60 * 24));
  }

  function showToast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.add("hidden"), 2300);
  }

  /* ==========================================
     Datum- och säsongsfilter
     ========================================== */
  function isPostActive(post, today = new Date()) {
    const isoToday = getLocalISODate(today);
    const mdToday = isoToday.slice(5);
    const start = post.startDate || "";
    const end = post.endDate || "";

    if (post.yearly && (start || end)) {
      const mdStart = start ? start.slice(5) : "01-01";
      const mdEnd = end ? end.slice(5) : "12-31";
      if (mdStart <= mdEnd) {
        return mdToday >= mdStart && mdToday <= mdEnd;
      }
      return mdToday >= mdStart || mdToday <= mdEnd;
    }

    if (start && isoToday < start) return false;
    if (end && isoToday > end) return false;
    return true;
  }

  /* ==========================================
     Uttal (Web Speech API)
     ========================================== */
  function refreshVoices() {
    if ("speechSynthesis" in window) {
      state.voices = window.speechSynthesis.getVoices();
    }
  }

  function speakWord(text, langCode) {
    if (!("speechSynthesis" in window)) {
      showToast("Uppläsning stöds inte i den här webbläsaren.");
      return;
    }

    const info = LANG_INFO[langCode] || LANG_INFO.en;
    const cleanText = String(text).replace(/\u0301/g, "");

    window.speechSynthesis.cancel();
    const utter = new SpeechSynthesisUtterance(cleanText);
    utter.lang = info.tts;
    utter.rate = 0.92;

    const voices = state.voices.length > 0 ? state.voices : window.speechSynthesis.getVoices();
    const exact = voices.find((v) => v.lang.toLowerCase() === info.tts.toLowerCase());
    const prefix = voices.find((v) => v.lang.toLowerCase().startsWith(langCode.toLowerCase()));
    if (exact || prefix) {
      utter.voice = exact || prefix;
    } else if (langCode === "is") {
      showToast("Enheten saknar isländsk röst – försöker med standardröst.");
    }

    window.speechSynthesis.speak(utter);
  }

  /* ==========================================
     Språkmix & urvalsmotor
     ========================================== */
  function matchesTypeFilter(post) {
    if (state.typeFilter === "all") return true;
    if (state.typeFilter === "post") return post.type === "post" || post.type === "textcard";
    return post.type === state.typeFilter;
  }

  function postHasEnabledLanguage(post) {
    const langs = Array.isArray(post.languages) ? post.languages : [];
    const coreInPost = langs.filter((l) => CORE_LANGS.includes(l));
    if (coreInPost.length === 0) return true;
    return coreInPost.some((l) => (state.weights[l] || 0) > 0);
  }

  function getFilteredPool() {
    return state.activePosts.filter((p) => matchesTypeFilter(p) && postHasEnabledLanguage(p));
  }

  function prepareFreshQueue(pool) {
    state.freshQueue = pool
      .filter((p) => daysSince(p.createdAt) <= FRESH_DAYS)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  function pickWeightedPost(candidates) {
    const activeBuckets = CORE_LANGS
      .map((lang) => ({
        lang,
        weight: Number(state.weights[lang]) || 0,
        posts: candidates.filter((p) => Array.isArray(p.languages) && p.languages.includes(lang))
      }))
      .filter((b) => b.weight > 0 && b.posts.length > 0);

    if (activeBuckets.length === 0) {
      return candidates[Math.floor(Math.random() * candidates.length)];
    }

    const totalWeight = activeBuckets.reduce((sum, b) => sum + b.weight, 0);
    let roll = Math.random() * totalWeight;
    let chosenBucket = activeBuckets[activeBuckets.length - 1];
    for (const bucket of activeBuckets) {
      roll -= bucket.weight;
      if (roll <= 0) {
        chosenBucket = bucket;
        break;
      }
    }
    return chosenBucket.posts[Math.floor(Math.random() * chosenBucket.posts.length)];
  }

  function pickNextPost(pool) {
    if (pool.length === 0) return null;

    // 1. Nytillagda inlägg har företräde men respekterar fortfarande din språkmix
    if (state.freshQueue.length > 0) {
      const chosenFresh = pickWeightedPost(state.freshQueue);
      const idx = state.freshQueue.indexOf(chosenFresh);
      if (idx >= 0) state.freshQueue.splice(idx, 1);
      rememberPost(chosenFresh.id, pool.length);
      return chosenFresh;
    }

    // 2. Undvik täta upprepningar
    const cooldownSize = Math.min(10, Math.max(0, pool.length - 1));
    const recentSet = new Set(state.recentIds.slice(-cooldownSize));
    const eligible = pool.filter((p) => !recentSet.has(p.id));
    const candidates = eligible.length > 0 ? eligible : pool;

    const chosen = pickWeightedPost(candidates);
    rememberPost(chosen.id, pool.length);
    return chosen;
  }

  function rememberPost(id, poolSize) {
    state.recentIds.push(id);
    const maxHistory = Math.max(15, poolSize);
    if (state.recentIds.length > maxHistory) {
      state.recentIds.shift();
    }
  }

  /* ==========================================
     Favoriter & reaktioner
     ========================================== */
  function isPostSaved(postId) {
    return state.savedPosts.includes(postId);
  }

  function toggleSavePost(postId) {
    const idx = state.savedPosts.indexOf(postId);
    if (idx >= 0) {
      state.savedPosts.splice(idx, 1);
      showToast("Borttagen från sparade");
    } else {
      state.savedPosts.unshift(postId);
      showToast("Inlägg sparat ⭐");
    }
    saveJSON(STORAGE_KEYS.savedPosts, state.savedPosts);
    updateSavedCount();
    syncPostActionButtons(postId);
  }

  function isPostLiked(postId) {
    return state.likes.includes(postId);
  }

  function toggleLikePost(postId) {
    const idx = state.likes.indexOf(postId);
    if (idx >= 0) {
      state.likes.splice(idx, 1);
    } else {
      state.likes.push(postId);
    }
    saveJSON(STORAGE_KEYS.likes, state.likes);
    syncPostActionButtons(postId);
  }

  function isVocabSaved(itemId) {
    return Boolean(state.savedVocab[itemId]);
  }

  function toggleSaveVocab(item, primaryLanguage, postTitle) {
    if (state.savedVocab[item.itemId]) {
      delete state.savedVocab[item.itemId];
      showToast("Glosa borttagen från sparade");
    } else {
      state.savedVocab[item.itemId] = {
        ...item,
        primaryLanguage,
        postTitle
      };
      showToast("Glosa sparad ⭐");
    }
    saveJSON(STORAGE_KEYS.savedVocab, state.savedVocab);
    updateSavedCount();
    syncVocabSaveButtons(item.itemId);
  }

  function updateSavedCount() {
    const total = state.savedPosts.length + Object.keys(state.savedVocab).length;
    savedCountEl.textContent = String(total);
  }

  function syncPostActionButtons(postId) {
    document.querySelectorAll(`[data-save-post="${CSS.escape(postId)}"]`).forEach((btn) => {
      const saved = isPostSaved(postId);
      btn.classList.toggle("is-active", saved);
      btn.textContent = saved ? "★ Sparad" : "☆ Spara";
    });
    document.querySelectorAll(`[data-like-post="${CSS.escape(postId)}"]`).forEach((btn) => {
      const liked = isPostLiked(postId);
      btn.classList.toggle("is-liked", liked);
      btn.textContent = liked ? "♥ Gillad" : "♡ Gilla";
    });
  }

  function syncVocabSaveButtons(itemId) {
    const saved = isVocabSaved(itemId);
    document.querySelectorAll(`[data-save-vocab="${CSS.escape(itemId)}"]`).forEach((btn) => {
      btn.classList.toggle("is-active", saved);
      if (btn.dataset.vocabBtnMode === "icon") {
        btn.textContent = saved ? "★" : "☆";
      } else {
        btn.textContent = saved ? "★ Sparad" : "☆ Spara ord";
      }
    });
  }

  function reconcileSavedWithPosts() {
    if (state.allPosts.length === 0) return;

    // Rensa eventuella borttagna inläggs-ID:n så räknaren stämmer
    const validIds = new Set(state.allPosts.map((p) => p.id));
    const prunedPosts = state.savedPosts.filter((id) => validIds.has(id));
    if (prunedPosts.length !== state.savedPosts.length) {
      state.savedPosts = prunedPosts;
      saveJSON(STORAGE_KEYS.savedPosts, state.savedPosts);
    }

    // Uppdatera sparade glosor om text/kommentar redigerats i posts.json
    const latestVocabMap = new Map();
    state.allPosts.forEach((p) => {
      if (p.type === "vocab" && Array.isArray(p.items)) {
        const lang = p.primaryLanguage || (p.languages && p.languages[0]) || "ru";
        p.items.forEach((it) => {
          if (it.itemId) {
            latestVocabMap.set(it.itemId, { ...it, primaryLanguage: lang, postTitle: p.title || "" });
          }
        });
      }
    });

    let vocabChanged = false;
    Object.keys(state.savedVocab).forEach((itemId) => {
      if (latestVocabMap.has(itemId)) {
        const latest = latestVocabMap.get(itemId);
        if (JSON.stringify(state.savedVocab[itemId]) !== JSON.stringify(latest)) {
          state.savedVocab[itemId] = latest;
          vocabChanged = true;
        }
      }
    });
    if (vocabChanged) {
      saveJSON(STORAGE_KEYS.savedVocab, state.savedVocab);
    }
    updateSavedCount();
  }

  /* ==========================================
     Rendering av inlägg
     ========================================== */
  function renderMetaHeader(post) {
    const langs = (post.languages || [])
      .map((code) => {
        const info = LANG_INFO[code];
        return info ? `<span class="lang-pill">${info.flag} ${info.name}</span>` : "";
      })
      .join("");

    const freshBadge = daysSince(post.createdAt) <= FRESH_DAYS
      ? `<span class="fresh-pill">Nytt</span>`
      : "";

    const cat = post.category
      ? `<span class="category-tag">${escapeHtml(post.category)}</span>`
      : "";

    return `
      <div class="post-meta">
        <div class="lang-badges">${langs}${freshBadge}</div>
        ${cat}
      </div>
    `;
  }

  function renderPostFooter(post) {
    const saved = isPostSaved(post.id);
    const liked = isPostLiked(post.id);
    return `
      <div class="post-footer">
        <div class="action-group">
          <button class="reaction-btn ${liked ? "is-liked" : ""}" type="button" data-like-post="${escapeHtml(post.id)}">
            ${liked ? "♥ Gillad" : "♡ Gilla"}
          </button>
        </div>
        <button class="reaction-btn ${saved ? "is-active" : ""}" type="button" data-save-post="${escapeHtml(post.id)}">
          ${saved ? "★ Sparad" : "☆ Spara"}
        </button>
      </div>
    `;
  }

  function createPostElement(post) {
    const article = document.createElement("article");
    article.className = `post-card post-type-${post.type}`;

    if (post.type === "post") {
      article.innerHTML = `
        ${renderMetaHeader(post)}
        ${post.image ? `
          <div class="post-image-wrap">
            <img src="${escapeHtml(post.image)}" alt="${escapeHtml(post.imageAlt || post.title || "")}" loading="lazy" />
          </div>
        ` : ""}
        <div class="post-content">
          ${post.title ? `<h3 class="post-title">${escapeHtml(post.title)}</h3>` : ""}
          ${post.body ? `<p class="post-body">${escapeHtml(post.body)}</p>` : ""}
        </div>
        ${renderPostFooter(post)}
      `;
    } else if (post.type === "textcard") {
      const theme = post.theme || (post.languages && post.languages[0]) || "default";
      article.innerHTML = `
        ${renderMetaHeader(post)}
        <div class="textcard-visual theme-${escapeHtml(theme)}">
          ${post.decorativeChar ? `<span class="textcard-deco" aria-hidden="true">${escapeHtml(post.decorativeChar)}</span>` : ""}
          ${post.category ? `<span class="textcard-kicker">${escapeHtml(post.category)}</span>` : ""}
          <h3 class="textcard-highlight">${escapeHtml(post.highlight || post.title || "")}</h3>
          ${post.title && post.highlight ? `<p class="textcard-subtitle">${escapeHtml(post.title)}</p>` : ""}
        </div>
        ${post.body ? `
          <div class="post-content">
            <p class="post-body">${escapeHtml(post.body)}</p>
          </div>
        ` : ""}
        ${renderPostFooter(post)}
      `;
    } else if (post.type === "quiz") {
      renderQuizCard(article, post);
    } else if (post.type === "vocab") {
      renderVocabCard(article, post);
    }

    const likeBtn = article.querySelector(`[data-like-post]`);
    if (likeBtn) likeBtn.addEventListener("click", () => toggleLikePost(post.id));

    const saveBtn = article.querySelector(`[data-save-post]`);
    if (saveBtn) saveBtn.addEventListener("click", () => toggleSavePost(post.id));

    return article;
  }

  /* ==========================================
     Snabbquiz (fristående, neutral stil)
     ========================================== */
  function renderQuizCard(article, post) {
    const options = Array.isArray(post.options) ? post.options : [];
    article.innerHTML = `
      ${renderMetaHeader(post)}
      <div class="quiz-body">
        <p class="quiz-question">${escapeHtml(post.question)}</p>
        <div class="quiz-options">
          ${options.map((opt, idx) => `
            <button class="quiz-opt-btn" type="button" data-idx="${idx}">
              ${escapeHtml(opt)}
            </button>
          `).join("")}
        </div>
        <div class="quiz-explanation hidden"></div>
      </div>
      ${renderPostFooter(post)}
    `;

    const optButtons = [...article.querySelectorAll(".quiz-opt-btn")];
    const explEl = article.querySelector(".quiz-explanation");
    let answered = false;

    optButtons.forEach((btn) => {
      btn.addEventListener("click", () => {
        if (answered) return;
        answered = true;
        const chosenIdx = Number(btn.dataset.idx);
        const correctIdx = Number(post.correctIndex);

        optButtons.forEach((b, i) => {
          b.disabled = true;
          if (i === correctIdx) b.classList.add("is-correct");
          if (i === chosenIdx && chosenIdx !== correctIdx) b.classList.add("is-wrong");
        });

        const prefix = chosenIdx === correctIdx ? "Rätt! " : "Inte riktigt. ";
        explEl.textContent = prefix + (post.explanation || "");
        explEl.classList.remove("hidden");
      });
    });
  }

  /* ==========================================
     5-ords-glosövning (Teaser -> Kort 1..5 -> Sammanställning)
     ========================================== */
  function renderVocabCard(article, post) {
    const items = (Array.isArray(post.items) ? post.items : []).slice(0, 5);
    const langCode = post.primaryLanguage || (post.languages && post.languages[0]) || "ru";
    const langInfo = LANG_INFO[langCode] || { name: langCode.toUpperCase(), flag: "🌍", tts: "en-GB" };
    const teaserWords = (Array.isArray(post.teaserWords) && post.teaserWords.length > 0)
      ? post.teaserWords
      : items.slice(0, 3).map((i) => i.word);

    let completedOnce = false;

    function showTeaser() {
      article.innerHTML = `
        <div class="vocab-teaser">
          ${completedOnce ? `<span class="vocab-done-badge">✓ Genomförd</span>` : ""}
          <span class="vocab-big-flag" aria-hidden="true">${langInfo.flag}</span>
          <div class="vocab-teaser-kicker">Glosövning · ${escapeHtml(langInfo.name)}</div>
          <h3 class="vocab-teaser-title">${escapeHtml(post.title || `${items.length} ord på ${langInfo.name.toLowerCase()}`)}</h3>
          <div class="teaser-words">
            ${teaserWords.map((w) => `<span class="teaser-word-pill">${escapeHtml(w)}</span>`).join("")}
          </div>
          <button class="primary-btn start-vocab-btn" type="button">
            ${completedOnce ? "Öva igen" : `Starta övning (${items.length} ord)`}
          </button>
        </div>
      `;

      const teaserBox = article.querySelector(".vocab-teaser");
      teaserBox.addEventListener("click", () => {
        if (items.length > 0) showWordStep(0);
      });
    }

    function showWordStep(index) {
      const item = items[index];
      const tag = item.wordTag || "other";
      const tagLabel = WORD_TAG_LABELS[tag] || WORD_TAG_LABELS.other;
      const saved = isVocabSaved(item.itemId);
      const isLast = index === items.length - 1;
      let revealed = false;

      article.innerHTML = `
        <div class="vocab-stage" data-tag="${escapeHtml(tag)}">
          <div class="vocab-stage-top">
            <span class="vocab-corner-lang">
              <span>${langInfo.flag}</span>
              <span>${escapeHtml(langInfo.name)}</span>
              <span class="word-tag-label">${escapeHtml(tagLabel)}</span>
            </span>
            <span class="vocab-progress">${index + 1} / ${items.length}</span>
          </div>

          <div class="vocab-word-row">
            <h3 class="vocab-word">${escapeHtml(item.word)}</h3>
            <button class="audio-btn" type="button" title="Lyssna på uttal" aria-label="Lyssna på ${escapeHtml(item.word)}">🔊</button>
          </div>

          <div class="vocab-answer-drawer" aria-hidden="true">
            <div class="vocab-answer-inner">
              <div class="vocab-answer-box">
                <p class="vocab-translation">${escapeHtml(item.translation)}</p>
                ${item.note ? `<p class="vocab-note">${escapeHtml(item.note)}</p>` : ""}
              </div>
            </div>
          </div>

          <div class="vocab-controls">
            <button class="reaction-btn save-word-btn ${saved ? "is-active" : ""}" type="button" data-save-vocab="${escapeHtml(item.itemId)}" data-vocab-btn-mode="full">
              ${saved ? "★ Sparad" : "☆ Spara ord"}
            </button>
            <button class="primary-btn next-step-btn" type="button">Visa svar</button>
          </div>
        </div>
      `;

      const drawer = article.querySelector(".vocab-answer-drawer");
      const nextBtn = article.querySelector(".next-step-btn");
      const saveWordBtn = article.querySelector(".save-word-btn");
      const audioBtn = article.querySelector(".audio-btn");

      audioBtn.addEventListener("click", () => speakWord(item.word, langCode));
      saveWordBtn.addEventListener("click", () => {
        toggleSaveVocab(item, langCode, post.title || langInfo.name);
      });

      nextBtn.addEventListener("click", () => {
        if (!revealed) {
          revealed = true;
          drawer.classList.add("is-open");
          drawer.setAttribute("aria-hidden", "false");
          nextBtn.textContent = isLast ? "Klar – visa översikt" : "Nästa →";
        } else if (isLast) {
          completedOnce = true;
          showSummary();
        } else {
          showWordStep(index + 1);
        }
      });
    }

    function showSummary() {
      article.innerHTML = `
        <div class="vocab-summary">
          <div class="vocab-stage-top">
            <span class="vocab-corner-lang">
              <span>${langInfo.flag}</span>
              <span>${escapeHtml(langInfo.name)} · Sammanställning</span>
            </span>
          </div>
          <h3>Orden du just övade på</h3>
          <p class="muted" style="margin:0;">En snabb återblick för minnet – spara gärna ord du vill kika på igen.</p>
          <ul class="summary-list">
            ${items.map((item) => {
              const saved = isVocabSaved(item.itemId);
              const tag = item.wordTag || "other";
              return `
                <li class="summary-item" data-tag="${escapeHtml(tag)}">
                  <div>
                    <div class="summary-word">${escapeHtml(item.word)}</div>
                    <div class="summary-trans">${escapeHtml(item.translation)}</div>
                  </div>
                  <div class="summary-item-actions">
                    <button class="audio-btn small" type="button" data-speak="${escapeHtml(item.word)}" aria-label="Lyssna på ${escapeHtml(item.word)}">🔊</button>
                    <button class="reaction-btn ${saved ? "is-active" : ""}" type="button" data-save-vocab="${escapeHtml(item.itemId)}" data-vocab-btn-mode="icon" aria-label="Spara ord">
                      ${saved ? "★" : "☆"}
                    </button>
                  </div>
                </li>
              `;
            }).join("")}
          </ul>
          <div class="vocab-controls">
            <button class="secondary-btn repeat-vocab-btn" type="button">Öva igen</button>
            <button class="primary-btn finish-vocab-btn" type="button">Klar</button>
          </div>
        </div>
      `;

      article.querySelectorAll("[data-speak]").forEach((btn) => {
        btn.addEventListener("click", () => speakWord(btn.dataset.speak, langCode));
      });

      article.querySelectorAll("[data-save-vocab]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const item = items.find((i) => i.itemId === btn.dataset.saveVocab);
          if (!item) return;
          toggleSaveVocab(item, langCode, post.title || langInfo.name);
        });
      });

      article.querySelector(".repeat-vocab-btn").addEventListener("click", () => showWordStep(0));
      article.querySelector(".finish-vocab-btn").addEventListener("click", showTeaser);
    }

    showTeaser();
  }

  /* ==========================================
     Flödeshantering & paus vid 40 inlägg
     ========================================== */
  function resetAndRenderFeed() {
    feedEl.innerHTML = "";
    pauseCardEl.classList.add("hidden");
    state.renderedCount = 0;
    state.nextPauseAt = PAUSE_INTERVAL;
    state.isPaused = false;
    state.recentIds = [];

    const pool = getFilteredPool();
    if (pool.length === 0) {
      feedEl.innerHTML = `
        <div class="empty-state">
          <p><strong>Inga aktiva inlägg matchar ditt val just nu.</strong></p>
          <p>Testa att vrida upp något språk i <em>Språkmix</em> eller byt filter ovan.</p>
        </div>
      `;
      return;
    }

    // Om exakt 1 inlägg matchar filtret – undvik 10 identiska kopior i rad
    if (pool.length === 1) {
      feedEl.appendChild(createPostElement(pool[0]));
      const note = document.createElement("p");
      note.className = "single-post-note";
      note.textContent = "Endast 1 aktivt inlägg matchar detta filter just nu.";
      feedEl.appendChild(note);
      state.renderedCount = 1;
      state.isPaused = true;
      return;
    }

    prepareFreshQueue(pool);
    appendChunk();
  }

  function appendChunk() {
    if (state.isPaused || state.view !== "feed") return;
    const pool = getFilteredPool();
    if (pool.length <= 1) return;

    const remainingBeforePause = state.nextPauseAt - state.renderedCount;
    const toAdd = Math.min(CHUNK_SIZE, remainingBeforePause);
    if (toAdd <= 0) {
      triggerPause();
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < toAdd; i++) {
      const post = pickNextPost(pool);
      if (!post) break;
      frag.appendChild(createPostElement(post));
      state.renderedCount++;
    }
    feedEl.appendChild(frag);

    if (state.renderedCount >= state.nextPauseAt) {
      triggerPause();
    }
  }

  function triggerPause() {
    state.isPaused = true;
    pauseTitleEl.textContent = `${state.renderedCount} inlägg visade`;
    pauseCardEl.classList.remove("hidden");
  }

  function continuePastPause() {
    state.isPaused = false;
    state.nextPauseAt += PAUSE_INTERVAL;
    pauseCardEl.classList.add("hidden");
    appendChunk();
  }

  function setupInfiniteScroll() {
    if (observer) observer.disconnect();
    observer = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting && !state.isPaused && state.view === "feed") {
          appendChunk();
        }
      },
      { rootMargin: "400px 0px" }
    );
    observer.observe(sentinelEl);
  }

  /* ==========================================
     Sparade favoriter-vyn
     ========================================== */
  function renderSavedView() {
    savedListEl.innerHTML = "";
    const showVocab = state.savedTab === "all" || state.savedTab === "vocab";
    const showPosts = state.savedTab === "all" || state.savedTab === "posts";
    let count = 0;

    if (showVocab) {
      Object.values(state.savedVocab).forEach((item) => {
        count++;
        const langInfo = LANG_INFO[item.primaryLanguage] || { name: "", flag: "🌍" };
        const tag = item.wordTag || "other";
        const tagLabel = WORD_TAG_LABELS[tag] || WORD_TAG_LABELS.other;

        const card = document.createElement("div");
        card.className = "saved-vocab-card";
        card.dataset.tag = tag;
        card.innerHTML = `
          <div class="vocab-stage-top" style="margin-bottom:0.45rem;">
            <span class="vocab-corner-lang">
              <span>${langInfo.flag}</span>
              <span>${escapeHtml(langInfo.name)}</span>
              <span class="word-tag-label">${escapeHtml(tagLabel)}</span>
            </span>
            <div class="summary-item-actions">
              <button class="audio-btn small" type="button" aria-label="Lyssna">🔊</button>
              <button class="reaction-btn is-active" type="button" aria-label="Ta bort från sparade">★</button>
            </div>
          </div>
          <div style="font-size:1.15rem;font-weight:700;">${escapeHtml(item.word)}</div>
          <div style="font-size:0.95rem;color:#2f3532;">${escapeHtml(item.translation)}</div>
          ${item.note ? `<div class="muted" style="margin-top:0.25rem;font-size:0.84rem;">${escapeHtml(item.note)}</div>` : ""}
        `;

        card.querySelector(".audio-btn").addEventListener("click", () => speakWord(item.word, item.primaryLanguage));
        card.querySelector(".reaction-btn").addEventListener("click", () => {
          toggleSaveVocab(item, item.primaryLanguage, item.postTitle);
          renderSavedView();
        });
        savedListEl.appendChild(card);
      });
    }

    if (showPosts) {
      state.savedPosts.forEach((postId) => {
        const post = state.allPosts.find((p) => p.id === postId);
        if (!post) return;
        count++;
        savedListEl.appendChild(createPostElement(post));
      });
    }

    if (count === 0) {
      savedListEl.innerHTML = `
        <div class="empty-state">
          <p><strong>Inga sparade favoriter här ännu.</strong></p>
          <p>Tryck på <em>☆ Spara</em> på ett inlägg eller en glosa i flödet för att samla dem här.</p>
        </div>
      `;
    }
  }

  /* ==========================================
     UI-händelser & initiering
     ========================================== */
  function syncSlidersUI() {
    CORE_LANGS.forEach((lang) => {
      const val = Number(state.weights[lang] ?? 3);
      const input = $(`weight-${lang}`);
      const label = $(`val-${lang}`);
      if (input) input.value = String(val);
      if (label) label.textContent = WEIGHT_LABELS[val] || "Medel";
    });
  }

  function closeMixPanel() {
    mixPanelEl.classList.add("hidden");
    $("mixToggleBtn").setAttribute("aria-expanded", "false");
  }

  function switchView(viewName) {
    state.view = viewName;
    const isSaved = viewName === "saved";
    feedViewEl.classList.toggle("hidden", isSaved);
    savedViewEl.classList.toggle("hidden", !isSaved);
    $("typeFilterBar").classList.toggle("hidden", isSaved);
    $("savedToggleBtn").setAttribute("aria-pressed", String(isSaved));
    if (isSaved) {
      closeMixPanel();
      renderSavedView();
    }
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  function bindEvents() {
    $("brandBtn").addEventListener("click", () => {
      if (state.view !== "feed") {
        switchView("feed");
      } else {
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    });

    $("mixToggleBtn").addEventListener("click", () => {
      if (state.view !== "feed") switchView("feed");
      const nowHidden = mixPanelEl.classList.toggle("hidden");
      $("mixToggleBtn").setAttribute("aria-expanded", String(!nowHidden));
      if (!nowHidden) syncSlidersUI();
    });

    $("closeMixBtn").addEventListener("click", () => {
      syncSlidersUI();
      closeMixPanel();
    });

    CORE_LANGS.forEach((lang) => {
      const input = $(`weight-${lang}`);
      input.addEventListener("input", () => {
        $(`val-${lang}`).textContent = WEIGHT_LABELS[Number(input.value)];
      });
    });

    $("resetMixBtn").addEventListener("click", () => {
      CORE_LANGS.forEach((lang) => {
        $(`weight-${lang}`).value = "3";
        $(`val-${lang}`).textContent = WEIGHT_LABELS[3];
      });
    });

    $("applyMixBtn").addEventListener("click", () => {
      CORE_LANGS.forEach((lang) => {
        state.weights[lang] = Number($(`weight-${lang}`).value);
      });
      saveJSON(STORAGE_KEYS.weights, state.weights);
      closeMixPanel();
      resetAndRenderFeed();
      showToast("Språkmix uppdaterad");
    });

    $("savedToggleBtn").addEventListener("click", () => {
      switchView(state.view === "saved" ? "feed" : "saved");
    });

    document.querySelectorAll("#typeFilterBar .filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll("#typeFilterBar .filter-chip").forEach((c) => c.classList.remove("is-active"));
        chip.classList.add("is-active");
        state.typeFilter = chip.dataset.filter;
        resetAndRenderFeed();
      });
    });

    document.querySelectorAll("[data-saved-tab]").forEach((chip) => {
      chip.addEventListener("click", () => {
        document.querySelectorAll("[data-saved-tab]").forEach((c) => c.classList.remove("is-active"));
        chip.classList.add("is-active");
        state.savedTab = chip.dataset.savedTab;
        renderSavedView();
      });
    });

    $("continueBtn").addEventListener("click", continuePastPause);
    $("backToTopBtn").addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
  }

  async function init() {
    syncSlidersUI();
    updateSavedCount();
    bindEvents();
    setupInfiniteScroll();

    if ("speechSynthesis" in window) {
      refreshVoices();
      window.speechSynthesis.addEventListener("voiceschanged", refreshVoices);
    }

    try {
      const res = await fetch("posts.json", { cache: "no-store" });
      if (!res.ok) throw new Error(`Kunde inte läsa posts.json (${res.status})`);
      const data = await res.json();
      state.allPosts = Array.isArray(data) ? data : [];
      reconcileSavedWithPosts();
      state.activePosts = state.allPosts.filter((p) => isPostActive(p));
      resetAndRenderFeed();
    } catch (err) {
      feedEl.innerHTML = `
        <div class="empty-state">
          <p><strong>Kunde inte ladda inläggen.</strong></p>
          <p>${escapeHtml(err.message)}</p>
        </div>
      `;
    }

    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js").catch(() => {});
    }
  }

  init();
})();
