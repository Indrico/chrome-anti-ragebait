(() => {
  const host = location.hostname.replace(/^www\./u, '');
  const adapter = host === 'youtube.com' && location.pathname === '/live_chat'
    ? feedAdapters.youtubeChat : feedAdapters[host];
  if (!adapter) return;
  const activeAttribute = 'data-anti-ragebait-active';
  const stateAttribute = 'data-anti-ragebait-state';
  const markedCard = `[${stateAttribute}]`;
  const candidateCards = `${adapter.card}, ${markedCard}`;
  const pendingCards = new Map();
  const settings = { ...filterDefaults, [dataUseConsentKey]: false };
  if (adapter.site === 'youtube') settings[youtubeConsentKey] = false;
  const settingKeys = Object.keys(settings);
  const changesDuringLoad = {};
  const textAttributes = adapter.site === 'x' ? ['lang', 'dir', 'data-testid', 'href', 'hidden', 'id', 'role'] : [
    'lang', 'dir', 'role', 'href', 'hidden', 'aria-hidden', 'aria-modal', 'contenteditable',
    'data-testid', 'data-caption', 'data-pagelet', 'data-pressable-container', 'data-text-post-text',
    'data-ad-preview', 'data-ad-comet-preview', 'data-ad-rendering-role',
  ];
  textAttributes.push(...(adapter.textAttributes ?? []));
  const badgeAttributes = adapter.badgeAttributes ?? [];

  let settingsReady = false;
  let activeSurface = null;
  let activeView = null;
  let frameId = 0;
  const observer = new MutationObserver(handleMutations);

  function findTermMatch(texts, findTerm, reason) {
    for (const { normalizedText } of texts) {
      const term = findTerm(normalizedText);
      if (term) return { reason, term, normalizedText };
    }
    return null;
  }

  function getBlockDecision({ id, author, texts: parts, blueCheck, fallbackScope }) {
    const texts = parts.map((text) => ({ ...text, normalizedText: normalizePostText(text.rawText) }));
    let match = null;
    if (adapter.kind) {
      for (const { rawText, normalizedText, links } of texts) {
        const term = findGamblingPromotion(rawText, links);
        if (!term) continue;
        match = { reason: 'gambling', term, normalizedText };
        break;
      }
    }
    match ??= findTermMatch(texts, findProfanityTerm, 'profanity');
    if (!match && settings.politicsEnabled) {
      match = findTermMatch(texts, findPoliticalName, 'politics') ??
        findTermMatch(texts, findPoliticalTerm, 'politics');
    }
    if (!match && (activeSurface === 'home' || adapter.kind)) {
      const ragebait = texts.find(({ rawText, language }) => isIndonesianRagebait(rawText, language));
      if (ragebait) match = { reason: 'ragebait', term: null, normalizedText: ragebait.normalizedText };
    }
    if (!match && blueCheck) {
      match = { reason: 'blueCheck', term: null, normalizedText: texts[0]?.normalizedText ?? '' };
    }
    if (!match) return null;

    const { reason, term, normalizedText } = match;
    const preview = normalizedText.slice(0, 180);
    const fallback = id ? null : texts.map((text) => text.normalizedText).join('\n');
    return {
      site: adapter.site,
      kind: adapter.kind,
      id: id ?? null,
      author: author ?? null,
      reason,
      term,
      excerpt: normalizedText.length > preview.length ? `${preview}…` : preview,
      fallbackText: fallback === null ? null : `${fallbackScope ? `${fallbackScope}\n` : ''}${fallback}`.slice(0, 4096),
    };
  }

  async function recordBlockedPosts(posts) {
    try {
      const response = await chrome.runtime.sendMessage({ type: 'blocked:record', posts });
      if (!response?.ok) throw new Error('Recording failed');
    } catch {
      console.warn('Anti-Ragebait tidak dapat mencatat seluruh pemblokiran.');
    }
  }

  function scheduleBatch() {
    if (settingsReady && pendingCards.size && !frameId) {
      frameId = requestAnimationFrame(processBatch);
    }
  }

  function processBatch() {
    frameId = 0;
    const deadline = performance.now() + 6;
    const blockedPosts = [];
    for (const [card, post] of pendingCards) {
      pendingCards.delete(card);
      if (canReadCard(card)) {
        const decision = getBlockDecision(post);
        card.setAttribute(stateAttribute, decision ? 'blocked' : 'visible');
        if (decision && (adapter.kind !== 'liveChat' || decision.id)) blockedPosts.push(decision);
      } else {
        card.removeAttribute(stateAttribute);
      }
      if (performance.now() >= deadline) break;
    }
    if (blockedPosts.length) void recordBlockedPosts(blockedPosts);
    scheduleBatch();
  }

  function canReadCard(card) {
    if (!card.isConnected || !card.matches(adapter.card)) return false;
    if (adapter.scope && !card.closest(adapter.scope)) return false;
    if (adapter.canRead && !adapter.canRead(card, activeView)) return false;
    if (!adapter.excluded) return true;
    return !card.closest(adapter.excluded) && !card.parentElement?.closest(adapter.card);
  }

  function queueCard(card) {
    const readable = canReadCard(card);
    const post = readable ? adapter.read(card, settings.blueCheckEnabled, activeView) : null;
    if (!post || !(post.texts.length || (post.blueCheck && post.id))) {
      pendingCards.delete(card);
      if (adapter.site === 'x' && readable) card.setAttribute(stateAttribute, 'visible');
      else card.removeAttribute(stateAttribute);
      return;
    }
    if (card.getAttribute(stateAttribute) !== 'blocked') card.setAttribute(stateAttribute, 'pending');
    pendingCards.set(card, post);
    scheduleBatch();
  }

  function containsPostContent(node, selector) {
    return node instanceof Element &&
      (node.matches(selector) || node.querySelector(selector));
  }

  function collectCards(root, cards) {
    if (root.matches(candidateCards)) cards.add(root);
    for (const card of root.querySelectorAll(candidateCards)) cards.add(card);
  }

  function handleMutations(records) {
    const cards = new Set();
    const content = settings.blueCheckEnabled && badgeAttributes.length
      ? `${adapter.content}, ${adapter.badgeContent}` : adapter.content;
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      if (!target) continue;
      if (record.type === 'attributes' && badgeAttributes.includes(record.attributeName) &&
          !target.matches(adapter.badgeTarget)) continue;
      let card = target.closest(adapter.card) ?? target.closest(markedCard);
      if (adapter.excluded && card) {
        // Text arriving inside a shared post is part of the outer feed card.
        let parentCard = card.parentElement?.closest(adapter.card);
        while (parentCard) {
          card = parentCard;
          parentCard = card.parentElement?.closest(adapter.card);
        }
      }
      if (record.type === 'attributes') {
        if (card) cards.add(card);
        else collectCards(target, cards);
        continue;
      }

      if (adapter.excluded && target.closest(adapter.excluded)) continue;
      if (card && (target.closest(content) ||
          [...record.addedNodes, ...record.removedNodes].some((node) => containsPostContent(node, content)))) {
        cards.add(card);
      }
      for (const node of record.addedNodes) {
        if (node instanceof Element) collectCards(node, cards);
      }
    }
    for (const card of cards) queueCard(card);
  }

  function refreshActivation(blueCheckChanged = false) {
    const root = document.documentElement;
    if (!root) return;
    const path = location.pathname.replace(/\/$/u, '') || '/';
    const surface = adapter.surface(path);
    const enabledSurface = settings.enabled && (surface !== 'search' || settings.searchEnabled) ? surface : null;
    if (!settingsReady) {
      // X gets its initial CSS mask while the saved consent and settings load.
      if (adapter.site === 'x' && enabledSurface) root.setAttribute(activeAttribute, 'x');
      else root.removeAttribute(activeAttribute);
      return;
    }
    const consent = settings[dataUseConsentKey] && (adapter.site !== 'youtube' || settings[youtubeConsentKey]);
    const nextSurface = consent ? enabledSurface : null;
    const nextView = nextSurface ? adapter.view?.(path) ?? null : null;
    const viewChanged = activeView !== nextView;
    if (activeSurface === nextSurface && !viewChanged && !(nextSurface && blueCheckChanged)) {
      if (!nextSurface) root.removeAttribute(activeAttribute);
      return;
    }

    observer.disconnect();
    cancelAnimationFrame(frameId);
    frameId = 0;
    pendingCards.clear();

    activeSurface = nextSurface;
    activeView = nextView;
    if (!activeSurface || viewChanged) {
      root.querySelectorAll(markedCard).forEach((card) => card.removeAttribute(stateAttribute));
    }
    if (!activeSurface) {
      root.removeAttribute(activeAttribute);
      return;
    }

    root.setAttribute(activeAttribute, adapter.site);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributeFilter: settings.blueCheckEnabled ? [...textAttributes, ...badgeAttributes] : textAttributes,
    });
    root.querySelectorAll(candidateCards).forEach(queueCard);
  }

  function applySettings(updatedSettings) {
    const previousSurface = activeSurface;
    const previousPoliticsEnabled = settings.politicsEnabled;
    const previousBlueCheckEnabled = settings.blueCheckEnabled;
    Object.assign(settings, updatedSettings);
    const blueCheckChanged = badgeAttributes.length > 0 && previousBlueCheckEnabled !== settings.blueCheckEnabled;
    refreshActivation(blueCheckChanged);
    if (activeSurface && previousSurface === activeSurface && !blueCheckChanged &&
        previousPoliticsEnabled !== settings.politicsEnabled) {
      document.querySelectorAll(adapter.card).forEach(queueCard);
    }
  }

  if (document.documentElement) {
    refreshActivation();
  } else {
    const rootObserver = new MutationObserver(() => {
      if (!document.documentElement) return;
      rootObserver.disconnect();
      refreshActivation();
    });
    rootObserver.observe(document, { childList: true });
  }
  navigation.addEventListener('currententrychange', () => refreshActivation());
  if (adapter.kind === 'comment') {
    document.addEventListener('yt-navigate-finish', () => refreshActivation());
  }

  chrome.storage.local.onChanged.addListener((changes) => {
    if (!settingKeys.some((key) => changes[key])) return;
    const updatedSettings = {};
    for (const key of settingKeys) {
      if (changes[key]) updatedSettings[key] = readFilterSetting(key, changes[key].newValue);
    }
    if (!settingsReady) Object.assign(changesDuringLoad, updatedSettings);
    applySettings(updatedSettings);
  });

  async function loadSettings() {
    let storedSettings;
    try {
      const stored = await chrome.storage.local.get(settingKeys);
      storedSettings = Object.fromEntries(settingKeys.map((key) => [key, readFilterSetting(key, stored[key])]));
    } catch (error) {
      storedSettings = { enabled: false };
      console.warn('Anti-Ragebait tidak dapat membaca pengaturan.', error);
    }
    settingsReady = true;
    applySettings({ ...storedSettings, ...changesDuringLoad });
  }

  void loadSettings();
})();
