// canon — Figma Plugin
// Runs in the Figma plugin sandbox (no DOM access, only Figma Plugin API)
// Stack: Vanilla JS · No TypeScript · No build tools
// CANON DECISION: Kept existing plugin ID from manifest rather than placeholder "canon-plugin"
// CANON DECISION: manifest api stays "1.0.0" — Figma's api field is manifest format version,
//   not a feature gate. slots API is available regardless of this value.

const CANON_COMMUNITY_URL = 'https://www.figma.com/community/plugin/[pending]';
// Replace [pending] with real ID after Community submission

// ── Storage key constants (10 keys — updated Phase 17) ───────────────────────
// figma.root pluginData:    'canonSettings'  'canonScan'
// master component:         'canon'
// annotation frame:         'canon-src-key'  'canon-src-id'  'canon-frame-meta'
// connector node:           'canon-conn'
// cover frame:              'canon-cover'
// section container frame:  'canon-section'  (value: 'true')  'canon-section-key'  (value: sectionName)
// figma.clientStorage:      'canonProvider'  'canonApiKey'
//
// canon-frame-meta (added Phase 17): JSON blob on every annotation frame storing the
// settings active at write time: { theme, framework, loc, conv }
// Used by syncSettings() to detect drift and apply per-setting sync behaviors.

// ── Settings defaults ─────────────────────────────────────────────────────────
const DEFAULT_SETTINGS = {
  conv: 'slash',
  loc: 'adjacent',
  sys: [],
  badge: { pos: 'bot-right', margin: 32 },
  theme: 'dark',         // 'dark' | 'light' | 'neutral' — default: 'dark'
  framework: 'none',     // 'material'|'carbon'|'fluent'|'hig'|'none' — default: 'none'
  badgesEnabled: true,   // page badge placement on/off; default on
  allowExternalAnnotation: false, // opt-in: annotate external library components locally
  // 'accent' only stored when user sets a custom value
};

// ── Shared color utility ───────────────────────────────────────────────────────
function hexToRgbNorm(hex) {
  const h = hex.replace('#', '');
  return {
    r: parseInt(h.slice(0, 2), 16) / 255,
    g: parseInt(h.slice(2, 4), 16) / 255,
    b: parseInt(h.slice(4, 6), 16) / 255,
  };
}

// ── Component name display transformation ─────────────────────────────────────
// Converts raw Figma property strings like "Style=Primary, Type=Text + Icon, Size=Large"
// into clean display names like "Primary/Text + Icon/Large" using the active convention.
// Non-KV names (e.g. "Button") pass through unchanged.
function convDelimiter(settings) {
  const conv = (settings && settings.conv) || 'slash';
  const map = { slash: '/', dot: '.', dash: '-', camel: '/', kebab: '-' };
  return map[conv] !== undefined ? map[conv] : '/';
}

function displayName(rawName, settings) {
  if (!rawName) return rawName;
  const parts = rawName.split(', ');
  // All parts must match key=value (use only first '=' as split point to handle '=' in values)
  const allKV = parts.every(function(p) { return /^[^=]+=.+/.test(p); });
  if (!allKV) {
    if (rawName.indexOf('/') !== -1 && convDelimiter(settings) !== '/') {
      return rawName.split('/').join(convDelimiter(settings));
    }
    return rawName;
  }
  const values = parts.map(function(p) {
    const idx = p.indexOf('=');
    return p.slice(idx + 1);
  });
  return values.join(convDelimiter(settings));
}

// Returns the section container name for a component.
// Uses the first slash-delimited segment of the component set name (or component name for
// standalone components). Components with no slash go into a section named "Other".
function deriveSectionName(master) {
  // Step 1: check component name for a slash — first segment is the section name
  const slash = master.name.indexOf('/');
  if (slash !== -1) return master.name.slice(0, slash);

  // Step 2: walk up the tree to find the nearest COMPONENT_SET ancestor
  let node = master.parent;
  while (node && node.type !== 'PAGE' && node.type !== 'DOCUMENT') {
    if (node.type === 'COMPONENT_SET') return node.name;
    node = node.parent;
  }

  // Step 3: no slash, no COMPONENT_SET parent — fall back
  return 'Other';
}

// ── Theme resolver ─────────────────────────────────────────────────────────────
function resolveTheme(settings) {
  const accent = settings.accent || '#F5A623';
  const accentRgb = hexToRgbNorm(accent);
  const themes = {
    dark: {
      bgBase:        { r: 0.078, g: 0.078, b: 0.078 },
      bgCard:        { r: 0.122, g: 0.122, b: 0.122 },
      bgDivider:     { r: 0.165, g: 0.165, b: 0.165 },
      textPrimary:   { r: 1, g: 1, b: 1, a: 0.90 },
      textSecondary: { r: 1, g: 1, b: 1, a: 0.40 },
      borderDefault: { r: 1, g: 1, b: 1, a: 0.08 },
    },
    light: {
      bgBase:        { r: 1, g: 1, b: 1 },
      bgCard:        { r: 0.965, g: 0.965, b: 0.965 },
      bgDivider:     { r: 0.902, g: 0.902, b: 0.902 },
      textPrimary:   { r: 0.09, g: 0.09, b: 0.09, a: 0.90 },
      textSecondary: { r: 0.09, g: 0.09, b: 0.09, a: 0.45 },
      borderDefault: { r: 0, g: 0, b: 0, a: 0.08 },
    },
    neutral: {
      bgBase:        { r: 0.961, g: 0.961, b: 0.961 },
      bgCard:        { r: 0.922, g: 0.922, b: 0.922 },
      bgDivider:     { r: 0.871, g: 0.871, b: 0.871 },
      textPrimary:   { r: 0.12, g: 0.12, b: 0.12, a: 0.90 },
      textSecondary: { r: 0.12, g: 0.12, b: 0.12, a: 0.45 },
      borderDefault: { r: 0, g: 0, b: 0, a: 0.07 },
    },
  };
  const base = themes[settings.theme] || themes.dark;
  return Object.assign({}, base, {
    accent: accentRgb,
    accentSubtle: Object.assign({}, accentRgb, { a: 0.10 }),
  });
}

// ── Scan state ────────────────────────────────────────────────────────────────
let scanCancelled = false;
let batchCancelled = false;
let preCollectedComponents = null; // Holds findAll results from background collect phase

// ── Font loading ──────────────────────────────────────────────────────────────
async function loadCanonFonts() {
  // Load each font independently — one failure must NOT prevent others from loading.
  // Prior bug: a single try/catch block meant if Inter Medium failed, Inter Bold was
  // never attempted, leaving it unloaded. Text nodes then threw on fontName assignment,
  // producing a solid dark empty rectangle on canvas.
  const fonts = [
    { family: 'Inter', style: 'Regular' },
    { family: 'Inter', style: 'Medium' },
    { family: 'Inter', style: 'Bold' },
    { family: 'Roboto', style: 'Regular' },
    { family: 'Roboto', style: 'Medium' },
    { family: 'Roboto', style: 'Bold' },
  ];
  for (const font of fonts) {
    try { await figma.loadFontAsync(font); } catch (e) { /* unavailable in this context */ }
  }
}

// ── canonSettings read/write ──────────────────────────────────────────────────
function readSettings() {
  const raw = figma.root.getPluginData('canonSettings');
  if (!raw) return Object.assign({}, DEFAULT_SETTINGS);
  try {
    const parsed = JSON.parse(raw);
    return Object.assign({}, DEFAULT_SETTINGS, parsed);
  } catch (e) {
    return Object.assign({}, DEFAULT_SETTINGS);
  }
}

function writeSettings(updates) {
  const current = readSettings();
  const merged = deepMerge(current, updates);
  // Clean badge: remove empty nodeId
  if (merged.badge && !merged.badge.nodeId) delete merged.badge.nodeId;
  figma.root.setPluginData('canonSettings', JSON.stringify(merged));
}

// ── Sync-settings snapshot ─────────────────────────────────────────────────────
// Stores the five settings that syncSettings monitors so subsequent opens can
// skip the full per-frame traversal when nothing has changed.
function readLastSyncSettings() {
  var raw = figma.root.getPluginData('canonLastSyncSettings');
  if (!raw) return null;
  try { return JSON.parse(raw); } catch (e) { return null; }
}

function writeLastSyncSettings(settings) {
  var snap = {
    theme:     settings.theme     || 'dark',
    framework: settings.framework || 'none',
    conv:      settings.conv      || 'slash',
    accent:    settings.accent    || '#F5A623',
    loc:       settings.loc       || 'adjacent',
  };
  figma.root.setPluginData('canonLastSyncSettings', JSON.stringify(snap));
}

function settingsMatchLastSync(settings) {
  var last = readLastSyncSettings();
  if (!last) return false;
  return (
    (settings.theme     || 'dark')     === last.theme     &&
    (settings.framework || 'none')     === last.framework &&
    (settings.conv      || 'slash')    === last.conv      &&
    (settings.accent    || '#F5A623')  === last.accent    &&
    (settings.loc       || 'adjacent') === last.loc
  );
}

// ── Badge-sync snapshot ────────────────────────────────────────────────────────
// Stores the two settings that syncPageBadges monitors so subsequent opens can
// skip the full per-component badge traversal when nothing has changed.
function readLastBadgeSyncSettings() {
  try { return JSON.parse(figma.root.getPluginData('canonLastBadgeSync')); } catch(e) { return null; }
}

function writeLastBadgeSyncSettings(settings) {
  figma.root.setPluginData('canonLastBadgeSync', JSON.stringify({
    accent:        settings.accent        || '#F5A623',
    badgesEnabled: settings.badgesEnabled !== false,
  }));
}

function badgeSyncSettingsMatch(settings) {
  var last = readLastBadgeSyncSettings();
  if (!last) return false;
  return (
    (settings.accent        || '#F5A623')  === last.accent &&
    (settings.badgesEnabled !== false)     === last.badgesEnabled
  );
}

// ── Coverage cache ─────────────────────────────────────────────────────────────
// Stores { coverage, deprecated, total } on figma.root so redrawBadgeInPlace
// can skip the expensive findAll traversals on every plugin open.
function readCoverageCache() {
  try { return JSON.parse(figma.root.getPluginData('canonCoverageCache')); } catch(e) { return null; }
}
function writeCoverageCache(coverage, deprecated, total) {
  try {
    figma.root.setPluginData('canonCoverageCache', JSON.stringify({ coverage, deprecated, total }));
  } catch(e) { /* viewer seat — read-only */ }
}
// Single-pass computation: coverage %, deprecated count, and non-deprecated total
// in one findAll traversal. Used by write sites instead of calling the two
// separate *FromPluginData helpers (which each do their own findAll).
async function _computeAllCoverageStats() {
  var _all = [];
  try { _all = figma.root.findAll(function(n) { return n.type === 'COMPONENT'; }); } catch (e) {}
  var _total = 0, _documentedCount = 0, _deprecatedCount = 0;
  for (var _i = 0; _i < _all.length; _i++) {
    var _d = {};
    try { var _r = _all[_i].getPluginData('canon'); _d = _r ? JSON.parse(_r) : {}; } catch (e) {}
    if (_d.s === 'deprecated') { _deprecatedCount++; continue; }
    _total++;
    if (isDocumented(_d)) _documentedCount++;
  }
  return {
    coverage:   _total > 0 ? Math.round((_documentedCount / _total) * 100) : 0,
    deprecated: _deprecatedCount,
    total:      _total,
  };
}

// ── Has-documented flag ────────────────────────────────────────────────────────
// O(1) read — avoids parsing all scan cache chunks on every plugin open.
// Three values: 'true' = confirmed; 'false' = confirmed none; '' (missing) = unknown.
// Unknown defaults to true so existing files always run sync on first open after
// upgrade, bootstrapping the flag correctly via writeLastSyncSettings.
function readHasDocumented() {
  var raw = figma.root.getPluginData('canonHasDocumented');
  return raw !== 'false';
}

function writeHasDocumented(value) {
  try {
    figma.root.setPluginData('canonHasDocumented', value ? 'true' : 'false');
  } catch (e) { /* viewer seat — read-only */ }
}

function deepMerge(target, source) {
  const result = Object.assign({}, target);
  for (const key of Object.keys(source)) {
    if (source[key] !== null && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      result[key] = deepMerge(target[key] || {}, source[key]);
    } else {
      result[key] = source[key];
    }
  }
  return result;
}

// ── Per-component canon blob read/write ───────────────────────────────────────
function readCanon(node) {
  const raw = node.getPluginData('canon');
  return raw ? JSON.parse(raw) : {};
}

function writeCanon(node, updates) {
  const current = readCanon(node);
  const merged = Object.assign({}, current, updates);
  // Strip empty strings, empty arrays, null, undefined
  const clean = {};
  for (const [k, v] of Object.entries(merged)) {
    if (v === '' || v === null || v === undefined) continue;
    if (Array.isArray(v) && v.length === 0) continue;
    clean[k] = v;
  }
  node.setPluginData('canon', JSON.stringify(clean));
}

// Completely erase all canon data from a node (used only by reset)
function clearCanon(node) {
  node.setPluginData('canon', '');
}

// ── Canon-owned node detection ────────────────────────────────────────────────
// Returns true if this node was created BY Canon (badge, annotation frame,
// section container, connector, cover). These must never be treated as
// documentable components regardless of their Figma node type.
function isCanonOwnedNode(node) {
  if (!node) return false;
  // Name-based detection (fast, no API call)
  if (typeof node.name === 'string') {
    if (node.name.startsWith('canon-')) return true;   // canon-badge
    if (node.name.startsWith('◆ canon')) return true;  // ◆ canon · ComponentName
  }
  // PluginData-based detection — survives renames, covers section containers
  // whose names are arbitrary user-visible strings like "Navigation"
  try {
    if (node.getPluginData('canon-src-id')         !== '') return true;  // annotation frame
    if (node.getPluginData('canon-frame-meta')      !== '') return true;  // annotation frame (redundant, safety)
    if (node.getPluginData('canon-section')  === 'true')   return true;  // section container
    if (node.getPluginData('canon-badge-coverage')  !== '') return true;  // badge frame
    if (node.getPluginData('canon-cover')    === 'true')   return true;  // page badge cover
    if (node.getPluginData('canon-conn')     === 'true')   return true;  // legacy connector
  } catch (e) { /* some node types don't support getPluginData — treat as not owned */ }
  return false;
}

// ── Per-frame setting metadata read/write ────────────────────────────────────
// Stored under 'canon-frame-meta' on annotation frames. Records the four core
// settings at the time the frame was last written so syncSettings() can detect drift.

function readFrameMeta(frame) {
  try {
    const raw = frame.getPluginData('canon-frame-meta');
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {}; // malformed JSON — treat as empty (no drift detection for this frame)
  }
}

function writeFrameMeta(frame, meta) {
  try {
    frame.setPluginData('canon-frame-meta', JSON.stringify(meta));
  } catch (e) { /* read-only node in some contexts — ignore */ }
}

// Build a meta object from the current settings (convenience)
function currentFrameMeta(settings) {
  return {
    theme:     settings.theme     || 'dark',
    framework: settings.framework || 'none',
    loc:       settings.loc       || 'adjacent',
    conv:      settings.conv      || 'slash',
    accent:    settings.accent    || '#F5A623',
  };
}

// ── Viewer seat detection (Gap 8) ─────────────────────────────────────────────
async function detectSeatType() {
  try {
    const testKey = '_canonSeatTest';
    figma.root.setPluginData(testKey, 'test');
    figma.root.setPluginData(testKey, '');
    return 'editor';
  } catch (e) {
    return 'viewer';
  }
}

// ── UI setup ──────────────────────────────────────────────────────────────────
figma.showUI(__html__, { width: 320, height: 640, title: 'canon' });

// ── Message handler ───────────────────────────────────────────────────────────
figma.ui.onmessage = async (msg) => {
  switch (msg.type) {
    case 'INIT':                   await handleInit();                          break;
    case 'GET_SELECTION':          await handleGetSelection();                  break;
    case 'SAVE_FIELD':             await handleSaveField(msg);                  break;
    case 'PLACE_FRAME':            await handlePlaceFrame();                    break;
    case 'RUN_SCAN':               await handleRunScan();                       break;
    case 'CANCEL_SCAN':            handleCancelScan();                          break;
    case 'CANCEL_BATCH':           handleCancelBatch();                         break;
    case 'RESCAN':                 await handleRescan();                        break;
    case 'RESUME_BATCH':           await handleResumeBatch(msg);               break;
    case 'AI_SUGGEST':             await handleAiSuggest(msg);                  break;
    case 'AI_SUGGEST_ALL':         await handleAiSuggestAll();                  break;
    case 'AI_SUGGEST_NAME':        await handleAiSuggestName();                 break;
    case 'RENAME_COMPONENT':       await handleRenameComponent(msg);            break;
    case 'SET_STATUS':             await handleSetStatus(msg);                  break;
    case 'MARK_CURRENT':           await handleMarkCurrent();                   break;
    case 'JUMP_TO_COMPONENT':      await handleJumpToComponent(msg);            break;
    case 'JUMP_TO_ANNOTATION':     await handleJumpToAnnotation(msg);           break;
    case 'REMOVE_ANNOTATION':      await handleRemoveAnnotation(msg);           break;
    case 'EXPORT':                 await handleExport(msg);                     break;
    case 'SAVE_SETTINGS':          await handleSaveSettings(msg);               break;
    case 'RESET_ALL':              await handleResetAll();                      break;
    case 'OPEN_EXTERNAL':          if (msg.url) figma.openExternal(msg.url);   break;
    case 'SET_COVER_FRAME':        await handleSetCoverFrame();                 break;
    case 'PLACE_BADGE':            await handlePlaceBadge(msg);                break;
    case 'PREVIEW_BADGE':          await handlePreviewBadge(msg);              break;
    case 'CONFIRM_BADGE':          await handleConfirmBadge();                  break;
    case 'REMOVE_BADGE':           await handleRemoveBadge();                   break;
    case 'MIGRATE_ANNOTATIONS':    await handleMigrateAnnotations();            break;
    case 'BATCH_SUGGEST':          await handleBatchSuggest(msg);              break;
    case 'BATCH_SUGGEST_AND_PLACE': await handleBatchSuggestAndPlace(msg);    break;
    case 'SYNC_BADGES':            await handleSyncBadges();                   break;
    case 'APPLY_RENAMES':          await handleApplyRenames(msg);              break;
    case 'SELECT_UNDOCUMENTED':    await handleSelectUndocumented(msg);        break;
    case 'SAVE_METRICS_COLLAPSED': figma.clientStorage.setAsync('canonMetricsCollapsed', msg.value === true); break;
    case 'GET_FOUNDATIONS':        await handleGetFoundations();                break;
    case 'SAVE_FOUNDATIONS':       await handleSaveFoundations(msg);            break;
    case 'FOUNDATIONS_AI_SUGGEST': await handleFoundationsAiSuggest(msg);       break;
    case 'GET_SCAN_DATA': {
      var sd = readScanCache();
      figma.ui.postMessage({ type: 'SCAN_DATA', payload: sd });
      break;
    }
    default:
      console.warn('[canon] Unknown message type:', msg.type);
  }
};

// ── Selection change listener ─────────────────────────────────────────────────
figma.on('selectionchange', async () => {
  await handleGetSelection();
});

figma.on('currentpagechange', function() {
  figma.ui.postMessage({ type: 'PAGE_CHANGED', currentPageId: figma.currentPage.id });
});

// ── PHASE 4: Init + onboarding logic ─────────────────────────────────────────

async function handleInit() {
  var isDevMode = figma.editorType === 'dev';
  const [seatType, provider, apiKey, scanState, scanCompletedCount, scanTotalCount, scanLastIndex, metricsCollapsed] = await Promise.all([
    detectSeatType(),
    figma.clientStorage.getAsync('canonProvider'),
    figma.clientStorage.getAsync('canonApiKey'),
    figma.clientStorage.getAsync('canonScanState'),
    figma.clientStorage.getAsync('canonScanCompletedCount'),
    figma.clientStorage.getAsync('canonScanTotalCount'),
    figma.clientStorage.getAsync('canonScanLastIndex'),
    figma.clientStorage.getAsync('canonMetricsCollapsed'),
  ]);

  const settings = readSettings();
  const hasKey = !!(apiKey && apiKey.length > 0);

  const partialState = scanState === 'partial'
    ? { completed: scanCompletedCount || 0, total: scanTotalCount || 0, lastIndex: scanLastIndex != null ? scanLastIndex : -1 }
    : null;

  // Quick badge check — single node lookup, not a traversal
  let hasBadge = false;
  if (settings.badge && settings.badge.nodeId) {
    try {
      const badgeNode = await figma.getNodeByIdAsync(settings.badge.nodeId);
      hasBadge = !!badgeNode;
    } catch (e) {}
  }

  // Post INIT_DATA immediately — UI is responsive from this point
  figma.ui.postMessage({
    type: 'INIT_DATA',
    payload: {
      settings,
      provider: provider || null,
      hasKey,
      isViewer: seatType === 'viewer',
      isDevMode: isDevMode,
      currentPageId: figma.currentPage.id,
      scanData: null,       // Sent separately via SCAN_DATA after the yield
      partialState,
      pendingRenames: [],   // Arrives via SYNC_COMPLETE after background work completes
      hasBadge,
      metricsCollapsed: metricsCollapsed === true,
    },
  });

  // Yield to event loop so INIT_DATA is delivered to the UI before background work starts
  await new Promise(resolve => setTimeout(resolve, 0));

  // Dev mode — read-only; skip all sync, badge, and annotation work entirely
  if (isDevMode) {
    figma.ui.postMessage({ type: 'SYNC_COMPLETE', pendingRenames: [], synced: false });
    return;
  }

  // First-run file — no annotation frames, badges, or sync work possible. Skip everything.
  if (!settings.setup) {
    figma.ui.postMessage({ type: 'SYNC_COMPLETE', pendingRenames: [], synced: false });
    return;
  }

  // Only run expensive traversals if this file has documented components.
  // readHasDocumented() is a single pluginData key read — O(1), no chunk parsing.
  const hasDocumented = readHasDocumented();

  if (hasDocumented) {
    const hasBadgeNode = !!(settings.badge && settings.badge.nodeId);
    if (hasBadgeNode) {
      await removePreviewBadges();
    }
    const { pendingRenames } = await syncSettings(settings);
    figma.ui.postMessage({ type: 'SYNC_COMPLETE', pendingRenames, synced: true, fromInit: true });
    await syncPageBadges(settings);
    await redrawBadgeInPlace();
  } else {
    figma.ui.postMessage({ type: 'SYNC_COMPLETE', pendingRenames: [], synced: false });
  }
}

async function handleSaveSettings(msg) {
  const updates = msg.settings || {};

  // Provider + API key go to clientStorage only — never pluginData
  if (updates.provider !== undefined) {
    await figma.clientStorage.setAsync('canonProvider', updates.provider);
  }
  if (updates.apiKey !== undefined) {
    await figma.clientStorage.setAsync('canonApiKey', updates.apiKey);
  }

  // All other settings go into canonSettings blob
  const settingsUpdates = Object.assign({}, updates);
  delete settingsUpdates.provider;
  delete settingsUpdates.apiKey;

  if (Object.keys(settingsUpdates).length > 0) {
    // Capture pre-write state to detect badgesEnabled toggle and loc change
    const prevSettings = readSettings();
    writeSettings(settingsUpdates);

    // Handle badge opt-out toggle
    if (settingsUpdates.badgesEnabled !== undefined) {
      const wasEnabled = prevSettings.badgesEnabled !== false;
      const willBeEnabled = settingsUpdates.badgesEnabled !== false;
      if (wasEnabled && !willBeEnabled) {
        // Turned off → remove all page badges from canvas immediately
        await removeAllPageBadges();
        figma.commitUndo();
        // Invalidate badge sync snapshot so syncPageBadges re-runs when badges are re-enabled.
        // Without this, the snapshot would still show badgesEnabled:true and sync would be
        // skipped on next open, leaving badges permanently absent.
        figma.root.setPluginData('canonLastBadgeSync', '');
      }
      // Turned on → badges regenerate on next syncPageBadges (plugin open or rescan)
    }

    // Auto-migrate annotations when loc changes
    if (settingsUpdates.loc !== undefined && settingsUpdates.loc !== prevSettings.loc) {
      figma.ui.postMessage({ type: 'SETTINGS_SAVED' });
      if (prevSettings.setup && !msg.revisiting) {
        await runMigration(settingsUpdates.loc);
      }
      return;
    }

    // Propagate visual setting changes to existing annotation frames immediately.
    // Only theme, framework, conv, and accent affect annotation appearance.
    const VISUAL_SETTINGS = ['theme', 'framework', 'conv', 'accent'];
    if (VISUAL_SETTINGS.some(function(k) { return settingsUpdates[k] !== undefined; })) {
      // Skip traversals if this was a first-run save or a revisit-onboarding save
      if (!prevSettings.setup || msg.revisiting) {
        figma.ui.postMessage({ type: 'SETTINGS_SAVED' });
        return;
      }
      const currentSettings = readSettings();
      const { pendingRenames } = await syncSettings(currentSettings);
      writeLastSyncSettings(currentSettings);
      await syncPageBadges(currentSettings);
      await redrawBadgeInPlace();
      figma.ui.postMessage({ type: 'SETTINGS_SAVED' });
      figma.ui.postMessage({ type: 'SYNC_COMPLETE', pendingRenames: pendingRenames, synced: true });
      return;
    }

    // First-time setup just completed — collect and process components into scan cache
    if (settingsUpdates.setup === true && !prevSettings.setup) {
      const currentSettings = readSettings();
      figma.ui.postMessage({ type: 'SCAN_COLLECTING' });
      // Yield long enough for the UI to render the progress ring before blocking work starts.
      // A single setTimeout(0) is not sufficient in the Figma sandbox on large files —
      // use a 300ms delay to ensure the message is delivered and rendered.
      await new Promise(resolve => setTimeout(resolve, 300));
      if (preCollectedComponents === null) {
        await collectComponents();
      }
      await processCollectedComponents(preCollectedComponents, currentSettings);
      preCollectedComponents = null;
    }
  }

  figma.ui.postMessage({ type: 'SETTINGS_SAVED' });
}

// ── PHASE 5: Component reading, field saving ──────────────────────────────────

async function handleGetSelection() {
  const rawSel = figma.currentPage.selection;

  // Strip Canon-owned nodes (badges, annotation frames, section containers, connectors).
  // They must never be treated as documentable components regardless of selection context.
  const sel = (rawSel || []).filter(n => !isCanonOwnedNode(n));

  if (sel.length === 0) {
    figma.ui.postMessage({ type: 'SELECTION_EMPTY', currentPageId: figma.currentPage.id });
    return;
  }

  if (sel.length > 1) {
    const multiIds = [];
    for (let mi = 0; mi < sel.length; mi++) {
      const mn = sel[mi];
      const mm = mn.type === 'COMPONENT' ? mn : (mn.type === 'INSTANCE' ? mn.mainComponent : null);
      if (mm) multiIds.push(mm.id);
    }
    figma.ui.postMessage({ type: 'SELECTION_MULTIPLE', count: sel.length, ids: multiIds, currentPageId: figma.currentPage.id });
    return;
  }

  const node = sel[0];

  // Component set selected — show disambiguation
  if (node.type === 'COMPONENT_SET') {
    const variants = node.children
      .filter(c => c.type === 'COMPONENT')
      .map(c => ({ id: c.id, name: c.name }));
    figma.ui.postMessage({
      type: 'SELECTION_COMPONENT_SET',
      setName: node.name,
      variants,
      currentPageId: figma.currentPage.id,
    });
    return;
  }

  // Resolve to master component
  let master = null;
  if (node.type === 'COMPONENT') {
    master = node;
  } else if (node.type === 'INSTANCE') {
    master = node.mainComponent;
  }

  if (!master) {
    figma.ui.postMessage({ type: 'SELECTION_EMPTY', currentPageId: figma.currentPage.id });
    return;
  }

  // Detect external library component.
  // A component is external only if its containing page is not in this file.
  // master.remote reflects origin, not current location — components copied from
  // an external library into this file have remote=true but are fully local.
  let isExternal = false;
  try {
    const masterPage = findPageForNode(master);
    const filePages = figma.root.children;
    if (!masterPage || !filePages.some(p => p.id === masterPage.id)) {
      isExternal = true;
    }
  } catch (e) { /* ignore */ }

  const data = readCanon(master);

  // Check stale — done here (Phase 6 logic)
  const currentHash = generateComponentHash(master);
  const storedHash = data.h;
  let staleDetected = false;
  let daysSince = 0;
  if (storedHash && storedHash !== currentHash && data.ld) {
    staleDetected = true;
    daysSince = Math.floor((Date.now() - data.ld) / 86400000);
    // Auto-demote ready to draft (Phase 7)
    if (data.s === 'ready') {
      writeCanon(master, { s: 'draft' });
      data.s = 'draft';
    }
  }

  // Auto-extract tokens from bound variables and styles on this component.
  // tokExtracted = resolved semantic names for display suggestion.
  // The saved user value (data.tok) is kept separate so manual edits persist.
  const tokExtracted = collectTokensUsed(master);

  // Collect slot info
  const slotInfo = getSlotProperties(master);
  const hasSlots = slotInfo && slotInfo.length > 0;

  // Collect variant info
  const variants = getVariantInfo(master);

  // Auto-populate variant guide and slots if fields are empty
  const autoVg = (!data.vg && variants.length > 0) ? buildVariantGuide(variants) : null;
  const autoSl = (!data.sl && hasSlots) ? slotInfo.map(s => s.name).join(', ') : null;

  const fields = {
    wtu: data.wtu || '',
    wntu: data.wntu || '',
    vg: data.vg || autoVg || '',
    sl: data.sl || autoSl || '',
    a11y: data.a11y || '',
    rel: data.rel || '',
    con: data.con || '',
    designRationale:  data.designRationale  || '',
    designPrinciples: data.designPrinciples || '',
    evolutionNotes:   data.evolutionNotes   || '',
    tok: data.tok || [],        // user-saved tokens only — never overwrite with auto-extracted
    ai: data.ai || [],
  };

  const isVariant = !!(master.parent && master.parent.type === 'COMPONENT_SET');
  const settings = readSettings();

  const payload = {
    name: master.name,
    dn: displayName(master.name, settings),
    csn: isVariant ? master.parent.name : null,
    status: data.s || 'draft',
    fields,
    replacedBy: data.rb || '',
    hasSlots,
    isExternal,
    isVariant,
    staleDetected,
    daysSince,
    nodeId: master.id,
    tokExtracted,  // auto-detected token names — used as initial suggestion when tok is empty
    fid: data.fid || null,
  };

  figma.ui.postMessage({ type: 'SELECTION_DATA', payload, currentPageId: figma.currentPage.id });

  if (staleDetected) {
    figma.ui.postMessage({ type: 'STALE_DETECTED', daysSince });
  }
}

async function handleSaveField(msg) {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;

  const node = sel[0];
  let master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent
    : null;
  if (!master) return;

  const field = msg.field;
  const value = msg.value;

  // Handle AI chip clear signal
  if (field && field.startsWith('_clearAi_')) {
    const aiField = field.replace('_clearAi_', '');
    const data = readCanon(master);
    const ai = new Set(data.ai || []);
    ai.delete(aiField);
    writeCanon(master, { ai: ai.size > 0 ? [...ai] : undefined });
    figma.ui.postMessage({ type: 'SAVE_CONFIRMED', field });
    return;
  }

  // Save replaced-by
  if (field === 'rb') {
    writeCanon(master, { rb: value });
    figma.ui.postMessage({ type: 'SAVE_CONFIRMED', field });
    return;
  }

  // Tokens used — textarea value is newline-separated; store as array
  if (field === 'tok') {
    const tokArray = value
      ? value.split('\n').map(function(s) { return s.trim(); }).filter(Boolean)
      : undefined;
    writeCanon(master, { tok: tokArray && tokArray.length > 0 ? tokArray : undefined });
    figma.ui.postMessage({ type: 'SAVE_CONFIRMED', field });
    return;
  }

  // Standard doc field save
  const validFields = ['wtu', 'wntu', 'vg', 'sl', 'a11y', 'rel', 'con', 'designRationale', 'designPrinciples', 'evolutionNotes'];
  if (validFields.includes(field)) {
    writeCanon(master, { [field]: value || undefined });
    figma.ui.postMessage({ type: 'SAVE_CONFIRMED', field });

    // Live-update annotation frame if one exists
    const data = readCanon(master);
    if (data.fid) {
      const frame = await figma.getNodeByIdAsync(data.fid);
      if (frame && frame.type === 'FRAME') {
        await updateAnnotationFrame(frame, master);
        // Re-arrange sections on _canon page if this annotation lives there.
        // updateAnnotationFrame may grow the frame, which shifts neighboring sections.
        // updateAnnotationFrame calls loadCanonFonts() internally, so fonts are loaded.
        const framePage = findPageForNode(frame);
        if (framePage && framePage.name === '_canon') {
          arrangeSectionsHorizontally(framePage);
        }
      }
    }
  }
}

// ── Phase 6: Stale detection + hash ──────────────────────────────────────────

function djb2Hash(str) {
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) + str.charCodeAt(i);
    hash = hash & hash; // 32-bit integer
  }
  return hash.toString();
}

function generateComponentHash(master) {
  const input = JSON.stringify({
    name: master.name,
    variants: master.variantGroupProperties || {},
    slots: getSlotProperties(master) || [],
  });
  return djb2Hash(input);
}

async function handleMarkCurrent() {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;
  const hash = generateComponentHash(master);
  writeCanon(master, { h: hash, ld: Date.now() });
}

// ── Phase 7: Status management ────────────────────────────────────────────────

async function handleSetStatus(msg) {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;

  writeCanon(master, { s: msg.status });

  // Live-update status pill only — no full rebuild
  const data = readCanon(master);
  if (data.fid) {
    const frame = await figma.getNodeByIdAsync(data.fid);
    if (frame && frame.type === 'FRAME') {
      const settings = readSettings();
      const theme = resolveTheme(settings);
      const status = msg.status;
      const pillColors = {
        draft:      { bg: theme.bgDivider,                                   text: theme.textSecondary },
        review:     { bg: Object.assign({}, theme.accent, { a: 0.10 }),      text: theme.accent },
        ready:      { bg: { r: 0.086, g: 0.396, b: 0.204 },                  text: { r: 0.290, g: 0.871, b: 0.502 } },
        deprecated: { bg: { r: 0.227, g: 0.102, b: 0.102 },                  text: { r: 0.973, g: 0.443, b: 0.443 } },
      };
      const statusLabels = { draft: 'Draft', review: 'In Review', ready: 'Ready', deprecated: 'Deprecated' };
      const pillColor = pillColors[status] || pillColors.draft;
      function findStatusPill(node) {
        if (node.name === 'status-pill') return node;
        if ('children' in node) {
          for (const child of node.children) {
            const found = findStatusPill(child);
            if (found) return found;
          }
        }
        return null;
      }
      const pill = findStatusPill(frame);
      if (pill) {
        await loadCanonFonts();
        pill.fills = [{ type: 'SOLID', color: { r: pillColor.bg.r, g: pillColor.bg.g, b: pillColor.bg.b }, opacity: pillColor.bg.a || 1 }];
        if (pill.children && pill.children.length > 0) {
          const pillText = pill.children[0];
          if (pillText.type === 'TEXT') {
            pillText.fills = [{ type: 'SOLID', color: { r: pillColor.text.r, g: pillColor.text.g, b: pillColor.text.b }, opacity: pillColor.text.a || 1 }];
            pillText.characters = statusLabels[status] || 'Draft';
          }
        }
      }
    }
  }

  figma.ui.postMessage({ type: 'STATUS_SAVED', status: msg.status });

  // Trigger 4: status change → redraw file-level badge (documented/undocumented count may change).
  await redrawBadgeInPlace();
}

// ── Phase 8: AI integration ───────────────────────────────────────────────────

async function handleAiSuggest(msg) {
  const field = msg.field;
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;

  const [provider, apiKey] = await Promise.all([
    figma.clientStorage.getAsync('canonProvider'),
    figma.clientStorage.getAsync('canonApiKey'),
  ]);

  if (!apiKey) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'no_key', message: 'No API key. Add one in Settings.' });
    return;
  }

  console.log('canon AI: starting suggestion for', master.name);
  console.log('canon AI: provider', provider || 'anthropic', 'key present:', !!apiKey);

  // Guard: evolutionNotes must never be AI-generated under any circumstance
  if (field === 'evolutionNotes') return;

  const settings = readSettings();

  // Guard: designPrinciples requires an active design framework
  if (field === 'designPrinciples' && (!settings.framework || settings.framework === 'none')) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'no_framework', message: 'Set a design framework in Settings to suggest design principles.' });
    return;
  }

  const payload = await buildAiPayload(master);
  const fieldLabels = {
    wtu: 'When to use',
    wntu: 'When not to use',
    vg: 'Variant decision guide',
    sl: 'Slots documentation',
    a11y: 'Accessibility notes',
    rel: 'Related components',
    con: 'Contribution notes',
    designRationale:  'Design rationale',
    designPrinciples: 'Design principles applied',
  };
  const limits = { wtu: 300, wntu: 300, vg: 500, sl: 500, a11y: 400, rel: 200, con: 400, designRationale: 600, designPrinciples: 400 };

  const prompt = buildFieldPrompt(field, fieldLabels[field], payload, limits[field]);

  try {
    const result = await callAi(provider || 'anthropic', apiKey, prompt, payload.screenshot);
    const truncated = truncateToLimit(result, limits[field]);

    // Mark as AI-generated
    const data = readCanon(master);
    const ai = new Set(data.ai || []);
    ai.add(field);
    writeCanon(master, { [field]: truncated, ai: [...ai] });

    figma.ui.postMessage({ type: 'AI_RESULT', field, value: truncated });
  } catch (err) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: err.code || 'error', message: err.message });
  }
}

async function handleAiSuggestAll() {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;

  const [provider, apiKey] = await Promise.all([
    figma.clientStorage.getAsync('canonProvider'),
    figma.clientStorage.getAsync('canonApiKey'),
  ]);

  if (!apiKey) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'no_key', message: 'No API key. Add one in Settings.' });
    return;
  }

  console.log('canon AI: starting suggestion for', master.name);
  console.log('canon AI: provider', provider || 'anthropic', 'key present:', !!apiKey);

  const data = readCanon(master);
  const settings = readSettings();
  const payload = await buildAiPayload(master);
  const fields = [
    { key: 'designRationale',  label: 'Design rationale',          limit: 600 },
    { key: 'wtu',              label: 'When to use',               limit: 300 },
    { key: 'wntu',             label: 'When not to use',           limit: 300 },
    { key: 'vg',               label: 'Variant decision guide',    limit: 500 },
    { key: 'sl',               label: 'Slots',                     limit: 500 },
    // designPrinciples only when a framework is set; evolutionNotes is never AI-suggested
    ...(settings.framework && settings.framework !== 'none'
      ? [{ key: 'designPrinciples', label: 'Design principles applied', limit: 400 }]
      : []),
    { key: 'a11y',             label: 'Accessibility notes',       limit: 400 },
    { key: 'rel',              label: 'Related components',        limit: 200 },
    { key: 'con',              label: 'Contribution notes',        limit: 400 },
  ];

  // Only fill empty fields
  const emptyFields = fields.filter(f => !data[f.key]);
  if (emptyFields.length === 0) return;

  try {
    // Fire all field requests in parallel
    const results = await Promise.all(
      emptyFields.map(function(f) {
        var fieldPrompt = buildFieldPrompt(f.key, f.label, payload, f.limit);
        return callAi(provider || 'anthropic', apiKey, fieldPrompt, payload.screenshot)
          .then(function(result) { return { key: f.key, value: result }; })
          .catch(function() { return { key: f.key, value: '' }; });
      })
    );

    // Post results in order
    const ai = new Set(data.ai || []);
    const updates = {};
    for (var oi = 0; oi < emptyFields.length; oi++) {
      var f = emptyFields[oi];
      var res = results[oi];
      if (!res || !res.value) continue;
      var truncated = truncateToLimit(res.value, f.limit);
      updates[f.key] = truncated;
      ai.add(f.key);
      figma.ui.postMessage({ type: 'AI_RESULT', field: f.key, value: truncated });
      await new Promise(function(resolve) { setTimeout(resolve, 32); });
    }
    updates.ai = [...ai];
    writeCanon(master, updates);
  } catch (err) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: err.code || 'error', message: err.message });
  }
}

async function handleAiSuggestName() {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;

  const isVariant = !!(master.parent && master.parent.type === 'COMPONENT_SET');
  if (isVariant) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'variant', message: 'Variants cannot be renamed — name is controlled by component set properties.' });
    return;
  }

  const [provider, apiKey] = await Promise.all([
    figma.clientStorage.getAsync('canonProvider'),
    figma.clientStorage.getAsync('canonApiKey'),
  ]);

  if (!apiKey) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'no_key', message: 'No API key. Add one in Settings.' });
    return;
  }

  const settings = readSettings();
  const payload = await buildAiPayload(master);
  const convMap = { slash: 'slash-separated (e.g. Button/Primary/Default)', kebab: 'kebab-case', camel: 'CamelCase', custom: settings.convPat || 'custom' };
  const prompt = `You are a design system naming expert. The current component name is "${master.name}". Suggest an improved name following the ${convMap[settings.conv || 'slash']} naming convention. Respond with ONLY the suggested name, no explanation.`;

  try {
    const result = await callAi(provider || 'anthropic', apiKey, prompt, payload.screenshot);
    figma.ui.postMessage({ type: 'AI_NAME_RESULT', suggestedName: result.trim() });
  } catch (err) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: err.code || 'error', message: err.message });
  }
}

async function buildAiPayload(master) {
  const data = readCanon(master);
  const settings = readSettings();

  // Get top 2 levels of layer names
  function getTopLayerNames(node, depth = 0) {
    if (depth >= 2) return [];
    const names = [];
    if ('children' in node) {
      for (const child of node.children) {
        names.push(child.name);
        if (depth < 1) names.push(...getTopLayerNames(child, depth + 1));
      }
    }
    return names.slice(0, 20);
  }

  // Screenshot — disabled while debugging text-only requests
  let screenshot = null;
  // try {
  //   const bytes = await master.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: 1 } });
  //   screenshot = figma.base64Encode(bytes);
  // } catch (e) { /* skip if export fails */ }

  return {
    componentName: master.name,
    description: master.description || '',
    variantProperties: master.variantGroupProperties || {},
    layerNames: getTopLayerNames(master),
    slotProperties: getSlotProperties(master) || [],
    existingDocumentation: {
      designRationale:  data.designRationale  || '',
      wtu:  data.wtu  || '',
      wntu: data.wntu || '',
      vg:   data.vg   || '',
      sl:   data.sl   || '',
      designPrinciples: data.designPrinciples || '',
      a11y: data.a11y || '',
      con:  data.con  || '',
      rel:  data.rel  || '',
    },
    framework: settings.framework || 'none',
    screenshot,
  };
}

function buildFieldPrompt(field, label, payload, limit) {
  const frameworkLabels = {
    material: 'Google Material Design',
    carbon:   'IBM Carbon Design System',
    fluent:   'Microsoft Fluent Design System',
    hig:      'Apple Human Interface Guidelines',
  };
  const frameworkLine = payload.framework !== 'none'
    ? `This component belongs to a design system following ${frameworkLabels[payload.framework]} conventions.\n\n`
    : '';
  const ctx = JSON.stringify({
    name: payload.componentName,
    description: payload.description,
    variants: payload.variantProperties,
    layers: payload.layerNames,
    existing: payload.existingDocumentation,
  });
  return `${frameworkLine}You are a design system documentation expert. Write the "${label}" documentation field for the Figma component named "${payload.componentName}". Keep it concise, practical, and under ${limit} characters. Return only the documentation text, no labels or explanation.\n\nComponent context: ${ctx}`;
}

function buildSuggestAllPrompt(fields, payload) {
  const frameworkLabels = {
    material: 'Google Material Design',
    carbon:   'IBM Carbon Design System',
    fluent:   'Microsoft Fluent Design System',
    hig:      'Apple Human Interface Guidelines',
  };
  const frameworkLine = payload.framework !== 'none'
    ? `This component belongs to a design system following ${frameworkLabels[payload.framework]} conventions.\n\n`
    : '';
  const ctx = JSON.stringify({
    name: payload.componentName,
    description: payload.description,
    variants: payload.variantProperties,
    layers: payload.layerNames,
  });
  const fieldList = fields.map(f => `- ${f.key}: ${f.label} (max ${f.limit} chars)`).join('\n');
  return `${frameworkLine}You are a design system documentation expert. Fill the following documentation fields for the Figma component named "${payload.componentName}".\n\nFields to fill:\n${fieldList}\n\nReturn a JSON object with field keys as keys and documentation text as values. Only include the requested fields.\n\nComponent context: ${ctx}`;
}

function parseSuggestAllResult(result, fields) {
  try {
    // Extract JSON from response (may have markdown fencing)
    const match = result.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
  } catch (e) { /* fall through */ }
  // If parsing fails, return empty
  return {};
}

async function callAi(provider, apiKey, prompt, screenshot, maxTokens) {
  var tokenLimit = maxTokens || 1024;
  let endpoint, headers, body;

  if (provider === 'anthropic') {
    endpoint = 'https://canon-proxy.nlaguinaldo.workers.dev/anthropic';
    headers = {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    };
    const content = [];
    if (screenshot) {
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: screenshot } });
    }
    content.push({ type: 'text', text: prompt });
    body = JSON.stringify({
      model: 'claude-sonnet-4-6',
      max_tokens: tokenLimit,
      messages: [{ role: 'user', content }],
    });
  } else {
    endpoint = 'https://canon-proxy.nlaguinaldo.workers.dev/openai';
    headers = {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey,
    };
    const content = [];
    if (screenshot) {
      content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + screenshot } });
    }
    content.push({ type: 'text', text: prompt });
    body = JSON.stringify({
      model: 'gpt-4o',
      max_tokens: tokenLimit,
      messages: [{ role: 'user', content }],
    });
  }

  console.log('canon AI: fetch starting');
  const response = await fetch(endpoint, { method: 'POST', headers, body });
  console.log('canon AI: fetch response status', response.status);

  if (!response.ok) {
    const errText = await response.text();
    if (response.status === 401) {
      const err = new Error('API key invalid. Update your key in Settings.');
      err.code = 'invalid_key';
      throw err;
    }
    if (response.status === 429) {
      const err = new Error('Rate limit reached. Try again in a moment.');
      err.code = 'rate_limit';
      throw err;
    }
    const err = new Error('Suggestion failed (' + response.status + '). Try again.');
    err.code = 'api_error';
    throw err;
  }

  const json = await response.json();
  console.log('canon AI: result received');

  if (provider === 'anthropic') {
    return json.content && json.content[0] ? json.content[0].text : '';
  } else {
    return json.choices && json.choices[0] ? json.choices[0].message.content : '';
  }
}

function truncateToLimit(text, limit) {
  if (!limit || text.length <= limit) return text;
  const truncated = text.substring(0, limit);
  const lastPeriod = truncated.lastIndexOf('.');
  const lastNewline = truncated.lastIndexOf('\n');
  const breakPoint = Math.max(lastPeriod, lastNewline);
  return breakPoint > limit * 0.5 ? truncated.substring(0, breakPoint + 1) : truncated;
}

// ── Phase 9: Annotation frame rendering ──────────────────────────────────────

async function handlePlaceFrame() {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;

  await loadCanonFonts();
  const settings = readSettings();
  // Resolve the outermost meaningful reference node for placement and viewport.
  // In adjacent mode the annotation frame is positioned relative to this node,
  // not to the raw selected variant. In page mode position is irrelevant but ref
  // is still used for the scroll call (which only fires on adjacent mode anyway).
  const placementRef = resolvePlacementRef(master);

  const data = readCanon(master);

  // Check for existing annotation frame
  let existingFrame = null;
  if (data.fid) {
    existingFrame = await figma.getNodeByIdAsync(data.fid);
    if (!existingFrame) {
      // Frame was deleted — clear and recreate
      writeCanon(master, { fid: undefined });
    }
  }

  if (existingFrame && existingFrame.type === 'FRAME') {
    // Update existing frame — re-applies current theme, preserves all content
    await updateAnnotationFrame(existingFrame, master);
    // Write frame meta with ALL current settings — clears any framework flag on next sync
    // because meta.framework will now match settings.framework
    writeFrameMeta(existingFrame, currentFrameMeta(settings));
    // Remove any framework flag immediately (user just re-annotated with current settings)
    removeFrameworkFlag(existingFrame);
    // Refresh page badge: recreates if deleted, repositions if moved, recolors if accent changed
    if (settings.loc === 'page') {
      await placePageBadge(master, settings);
      writeLastBadgeSyncSettings(settings);
    }
    await refreshBadgeIfExists();
    figma.ui.postMessage({ type: 'FRAME_PLACED', frameId: existingFrame.id });
    return;
  }

  // Build new frame
  // figma.createFrame() inside buildAnnotationFrame places the frame on the canvas
  // immediately. If build throws mid-way, that partial frame becomes an orphan.
  // We track the page's frame count before build so we can remove any orphan on failure.
  const sourcePage = figma.currentPage;
  const preFrameIds = new Set(sourcePage.children.map(n => n.id));
  let frame;
  try {
    frame = await buildAnnotationFrame(master, settings);
  } catch (buildErr) {
    console.error('[canon] buildAnnotationFrame failed:', buildErr && buildErr.message);
    // Remove any orphan frames created during the failed build
    for (const child of sourcePage.children) {
      if (!preFrameIds.has(child.id)) {
        try { child.remove(); } catch (e) {}
      }
    }
    figma.ui.postMessage({ type: 'PLACE_ERROR', error: 'Could not build annotation frame. Check that fonts are available.' });
    return;
  }

  await placeFrameInSection(frame, master, settings);
  if (settings.loc === 'page') {
    await placePageBadge(master, settings);
    writeLastBadgeSyncSettings(settings);
  }

  // Store bidirectional link
  writeCanon(master, {
    fid: frame.id,
    ld: Date.now(),
    h: generateComponentHash(master),
  });
  frame.setPluginData('canon-src-key', master.key || '');
  frame.setPluginData('canon-src-id', master.id);

  // Write frame meta so syncSettings can detect future setting drift
  writeFrameMeta(frame, currentFrameMeta(settings));

  // Mark file as having at least one documented component
  writeHasDocumented(true);

  figma.commitUndo();
  // Zoom to both reference node and annotation frame in adjacent mode so the user
  // can see the relationship; in page mode only the frame is on the current page.
  if (settings.loc === 'page') {
    figma.viewport.scrollAndZoomIntoView([frame]);
  } else {
    figma.viewport.scrollAndZoomIntoView([placementRef, frame]);
  }
  figma.ui.postMessage({ type: 'FRAME_PLACED', frameId: frame.id });

  // Update badge if exists, then update coverage cache incrementally — no findAll needed.
  await refreshBadgeIfExists();
  var _pfCache = readCoverageCache();
  if (_pfCache && _pfCache.total > 0) {
    // Derive documented count from stored percentage, then increment by 1 for this placement.
    var _pfPrevDoc = Math.round((_pfCache.coverage / 100) * _pfCache.total);
    var _pfNewDoc  = Math.min(_pfCache.total, _pfPrevDoc + 1);
    var _pfNewCov  = Math.round((_pfNewDoc / _pfCache.total) * 100);
    writeCoverageCache(_pfNewCov, _pfCache.deprecated || 0, _pfCache.total);
  } else {
    // No cache yet — fall back to full recompute once to prime it.
    var _pfStats = await _computeAllCoverageStats();
    writeCoverageCache(_pfStats.coverage, _pfStats.deprecated, _pfStats.total);
  }
}

async function buildAnnotationFrame(master, settings) {
  const theme = resolveTheme(settings);
  const data = readCanon(master);

  const frame = figma.createFrame();
  frame.name = '◆ canon · ' + displayName(master.name, settings);
  frame.resize(360, 100); // will be auto-sized
  frame.fills = [{ type: 'SOLID', color: { r: theme.bgBase.r, g: theme.bgBase.g, b: theme.bgBase.b } }];
  frame.cornerRadius = 8;
  frame.strokeWeight = 1;
  frame.strokeAlign = 'INSIDE';
  frame.strokes = [{ type: 'SOLID', color: { r: theme.borderDefault.r, g: theme.borderDefault.g, b: theme.borderDefault.b }, opacity: theme.borderDefault.a || 1 }];
  frame.layoutMode = 'VERTICAL';
  frame.primaryAxisSizingMode = 'AUTO';
  frame.counterAxisSizingMode = 'FIXED';
  frame.clipsContent = false;
  frame.itemSpacing = 0;
  frame.paddingTop = 0;
  frame.paddingBottom = 0;
  frame.paddingLeft = 0;
  frame.paddingRight = 0;

  // Helper: set child to fill parent width — MUST be called AFTER appendChild.
  // layoutSizingHorizontal is a child-in-parent layout property; Figma silently
  // ignores it if the node has no auto-layout parent at the time of assignment.
  function fillWidth(child) {
    try { child.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  }

  // Header — append first, then FILL
  const header = await buildFrameHeader(master, data, theme, settings);
  frame.appendChild(header);
  fillWidth(header);

  // Divider — append first, then FILL
  const div0 = buildDivider(theme);
  frame.appendChild(div0);
  fillWidth(div0);

  // Fields
  const fieldDefs = [
    { key: 'designRationale',  label: 'DESIGN RATIONALE' },
    { key: 'wtu',              label: 'WHEN TO USE' },
    { key: 'wntu',             label: 'WHEN NOT TO USE' },
    { key: 'vg',               label: 'VARIANT DECISION GUIDE' },
    { key: 'sl',               label: 'SLOTS' },
    { key: 'designPrinciples', label: 'DESIGN PRINCIPLES APPLIED' },
    { key: 'a11y',             label: 'ACCESSIBILITY NOTES' },
    { key: 'con',              label: 'CONTRIBUTION NOTES' },
    { key: 'evolutionNotes',   label: 'EVOLUTION NOTES' },
    { key: 'rel',              label: 'RELATED COMPONENTS' },
    { key: 'tok',              label: 'TOKENS USED' },
  ];

  for (const fd of fieldDefs) {
    let value = data[fd.key];
    if (fd.key === 'tok' && (!value || value.length === 0)) continue;
    if (!value || (Array.isArray(value) && value.length === 0)) continue;
    const displayValue = Array.isArray(value) ? value.join(', ') : value;
    const section = await buildFieldSection(fd.label, displayValue, theme);
    frame.appendChild(section);
    fillWidth(section);
    const divN = buildDivider(theme);
    frame.appendChild(divN);
    fillWidth(divN);
  }

  // Footer — append first, then FILL
  const footer = await buildFrameFooter(master, data, theme);
  frame.appendChild(footer);
  fillWidth(footer);

  // Edit note — muted informational text below footer, outside footer structure
  const editNoteWrap = figma.createFrame();
  editNoteWrap.name = 'edit-note';
  editNoteWrap.resize(360, 10);
  editNoteWrap.layoutMode = 'VERTICAL';
  editNoteWrap.primaryAxisSizingMode = 'AUTO';
  editNoteWrap.counterAxisSizingMode = 'FIXED';
  editNoteWrap.clipsContent = false;
  editNoteWrap.fills = [];
  editNoteWrap.paddingTop = 6;
  editNoteWrap.paddingBottom = 6;
  editNoteWrap.paddingLeft = 16;
  editNoteWrap.paddingRight = 16;

  const editNoteText = figma.createText();
  editNoteText.fontSize = 8;
  editNoteText.fontName = { family: 'Inter', style: 'Regular' };
  editNoteText.fills = [{ type: 'SOLID', color: { r: theme.textPrimary.r, g: theme.textPrimary.g, b: theme.textPrimary.b }, opacity: (theme.borderDefault.a || 0.08) * 1.5 }];
  editNoteText.characters = 'Edit documentation in the canon plugin.';
  editNoteWrap.appendChild(editNoteText);
  try { editNoteText.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  editNoteText.textAutoResize = 'HEIGHT';
  editNoteText.locked = true;

  frame.appendChild(editNoteWrap);
  fillWidth(editNoteWrap);
  editNoteWrap.locked = true;

  try { frame.expanded = false; } catch (e) {}
  return frame;
}

async function buildFrameHeader(master, data, theme, settings) {
  const status = data.s || 'draft';
  const container = figma.createFrame();
  container.name = 'header';
  // resize() BEFORE layoutMode — safe. Establishes width=360 so FILL children have a
  // defined parent width to fill against. After layoutMode is set, primaryAxisSizingMode='AUTO'
  // makes the frame auto-height. DO NOT call resize() after primaryAxisSizingMode='AUTO' —
  // Figma resets both axes to FIXED, killing auto height.
  container.resize(360, 100);
  container.layoutMode = 'VERTICAL';
  container.primaryAxisSizingMode = 'AUTO';
  container.counterAxisSizingMode = 'FIXED';
  container.clipsContent = false;
  container.fills = [];
  container.paddingTop = 16;
  container.paddingBottom = 12;
  container.paddingLeft = 16;
  container.paddingRight = 16;
  container.itemSpacing = 4;

  // Top row: wordmark + system tag + status pill
  const topRow = figma.createFrame();
  topRow.name = 'top-row';
  topRow.layoutMode = 'HORIZONTAL';
  topRow.primaryAxisSizingMode = 'AUTO';
  topRow.counterAxisSizingMode = 'AUTO';
  topRow.fills = [];
  topRow.itemSpacing = 8;
  topRow.counterAxisAlignItems = 'CENTER';

  // wordmark — fixed brand label, must HUG not FILL
  const wordmark = figma.createText();
  wordmark.fontSize = 11;
  wordmark.fontName = { family: 'Inter', style: 'Bold' };
  wordmark.fills = [{ type: 'SOLID', color: { r: theme.accent.r, g: theme.accent.g, b: theme.accent.b } }];
  wordmark.characters = '◆ canon';
  topRow.appendChild(wordmark);
  try { wordmark.layoutSizingHorizontal = 'HUG'; } catch (e) {}
  wordmark.textAutoResize = 'WIDTH_AND_HEIGHT';
  wordmark.locked = true;

  // System tag — append first, then layout props
  const sys = getSystemForComponent(master);
  if (sys) {
    const sysTag = figma.createText();
    sysTag.fontSize = 9;
    sysTag.fontName = { family: 'Inter', style: 'Regular' };
    sysTag.fills = [{ type: 'SOLID', color: hexToRgb(sys.color) }];
    sysTag.characters = sys.name;
    topRow.appendChild(sysTag);
    try { sysTag.layoutSizingHorizontal = 'FILL'; } catch (e) {}
    sysTag.textAutoResize = 'HEIGHT';
    sysTag.locked = true;
  }

  // Status pill
  const pillColors = {
    draft:      { bg: theme.bgDivider,                                          text: theme.textSecondary },
    review:     { bg: Object.assign({}, theme.accent, { a: 0.10 }),              text: theme.accent },
    ready:      { bg: { r: 0.086, g: 0.396, b: 0.204 },                        text: { r: 0.290, g: 0.871, b: 0.502 } },
    deprecated: { bg: { r: 0.227, g: 0.102, b: 0.102 },                        text: { r: 0.973, g: 0.443, b: 0.443 } },
  };
  const pillColor = pillColors[status] || pillColors.draft;
  const statusLabels = { draft: 'Draft', review: 'In Review', ready: 'Ready', deprecated: 'Deprecated' };

  const pill = figma.createFrame();
  pill.name = 'status-pill';
  pill.layoutMode = 'HORIZONTAL';
  pill.primaryAxisSizingMode = 'AUTO';
  pill.counterAxisSizingMode = 'AUTO';
  pill.paddingTop = 3; pill.paddingBottom = 3;
  pill.paddingLeft = 8; pill.paddingRight = 8;
  pill.cornerRadius = 99;
  pill.fills = [{ type: 'SOLID', color: { r: pillColor.bg.r, g: pillColor.bg.g, b: pillColor.bg.b }, opacity: pillColor.bg.a || 1 }];

  // pillText — append to pill FIRST, then layout props
  const pillText = figma.createText();
  pillText.fontSize = 9;
  pillText.fontName = { family: 'Inter', style: 'Bold' };
  pillText.fills = [{ type: 'SOLID', color: { r: pillColor.text.r, g: pillColor.text.g, b: pillColor.text.b }, opacity: pillColor.text.a || 1 }];
  pillText.characters = statusLabels[status] || 'Draft';
  pill.appendChild(pillText);
  try { pillText.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  pillText.textAutoResize = 'HEIGHT';
  pillText.locked = true;

  topRow.appendChild(pill);
  pill.locked = true;

  // topRow — append to container FIRST, then FILL
  container.appendChild(topRow);
  try { topRow.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  topRow.locked = true;

  // Local annotation flag — rendered only when the component is from an external library
  // and the user has enabled the opt-in setting. Amber text warns all viewers that this
  // documentation is stored locally and will not sync to the source library.
  const _masterPage = findPageForNode(master);
  const _isExternalComp = !_masterPage || !figma.root.children.some(p => p.id === _masterPage.id);
  if (_isExternalComp && settings && settings.allowExternalAnnotation) {
    const localTag = figma.createText();
    localTag.fontSize = 9;
    localTag.fontName = { family: 'Inter', style: 'Medium' };
    // Muted amber: #C99A2E
    localTag.fills = [{ type: 'SOLID', color: { r: 0.788, g: 0.604, b: 0.180 } }];
    localTag.opacity = 0.85;
    localTag.characters = 'Local annotation';
    container.appendChild(localTag);
    try { localTag.layoutSizingHorizontal = 'FILL'; } catch (e) {}
    localTag.textAutoResize = 'HEIGHT';
    localTag.locked = true;
  }

  // Component title: "ParentName/VariantName" when master is a variant inside a COMPONENT_SET.
  // If master is a top-level COMPONENT with no parent COMPONENT_SET, show name as-is.
  let titleStr;
  if (master.parent && master.parent.type === 'COMPONENT_SET') {
    titleStr = master.parent.name + convDelimiter(settings) + displayName(master.name, settings);
  } else {
    titleStr = displayName(master.name, settings);
  }

  // nameText — append to container FIRST, then layout props
  const nameText = figma.createText();
  nameText.fontSize = 14;
  nameText.fontName = { family: 'Inter', style: 'Bold' };
  nameText.fills = [{ type: 'SOLID', color: { r: theme.textPrimary.r, g: theme.textPrimary.g, b: theme.textPrimary.b }, opacity: theme.textPrimary.a || 1 }];
  nameText.characters = titleStr;
  container.appendChild(nameText);
  try { nameText.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  nameText.textAutoResize = 'HEIGHT';
  nameText.locked = true;

  // Component link — navigates to the component node in the file.
  // Uses NODE hyperlink type (in-file navigation, no fileKey required).
  // Omitted silently if master.id is unavailable.
  if (master.id) {
    const linkText = figma.createText();
    linkText.fontSize = 9;
    linkText.fontName = { family: 'Inter', style: 'Regular' };
    linkText.fills = [{ type: 'SOLID', color: { r: theme.textSecondary.r, g: theme.textSecondary.g, b: theme.textSecondary.b }, opacity: theme.textSecondary.a || 1 }];
    linkText.characters = '↗ View component';
    container.appendChild(linkText);
    try { linkText.layoutSizingHorizontal = 'FILL'; } catch (e) {}
    linkText.textAutoResize = 'HEIGHT';
    try {
      linkText.setRangeHyperlink(0, linkText.characters.length, { type: 'NODE', value: master.id });
      linkText.setRangeTextDecoration(0, linkText.characters.length, 'UNDERLINE');
    } catch (e) {}
    linkText.locked = true;
  }

  // meta — append to container FIRST, then layout props
  const meta = figma.createText();
  const dateStr = data.ld ? new Date(data.ld).toLocaleDateString() : 'Not documented';
  meta.fontSize = 9;
  meta.fontName = { family: 'Inter', style: 'Regular' };
  meta.fills = [{ type: 'SOLID', color: { r: theme.textSecondary.r, g: theme.textSecondary.g, b: theme.textSecondary.b }, opacity: theme.textSecondary.a || 1 }];
  meta.characters = 'Last documented ' + dateStr;
  container.appendChild(meta);
  try { meta.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  meta.textAutoResize = 'HEIGHT';
  meta.locked = true;

  container.locked = true;
  return container;
}

async function buildFieldSection(label, value, theme) {
  const section = figma.createFrame();
  section.name = label;
  // resize() BEFORE layoutMode — establishes width=360 so FILL text children have a real width.
  section.resize(360, 100);
  section.layoutMode = 'VERTICAL';
  section.primaryAxisSizingMode = 'AUTO';
  section.counterAxisSizingMode = 'FIXED';
  section.clipsContent = false;
  section.fills = [];
  section.paddingTop = 12;
  section.paddingBottom = 12;
  section.paddingLeft = 16;
  section.paddingRight = 16;
  section.itemSpacing = 6;

  // labelText — append FIRST, then set layout props
  const labelText = figma.createText();
  labelText.fontSize = 9;
  labelText.fontName = { family: 'Inter', style: 'Bold' };
  labelText.letterSpacing = { value: 6, unit: 'PERCENT' };
  labelText.fills = [{ type: 'SOLID', color: { r: theme.textSecondary.r, g: theme.textSecondary.g, b: theme.textSecondary.b }, opacity: theme.textSecondary.a || 1 }];
  labelText.characters = label;
  section.appendChild(labelText);
  try { labelText.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  labelText.textAutoResize = 'HEIGHT';
  labelText.locked = true;

  // bodyText — append FIRST, then set layout props
  const bodyText = figma.createText();
  bodyText.fontSize = 11;
  bodyText.fontName = { family: 'Inter', style: 'Regular' };
  bodyText.fills = [{ type: 'SOLID', color: { r: theme.textPrimary.r, g: theme.textPrimary.g, b: theme.textPrimary.b }, opacity: theme.textPrimary.a || 1 }];
  bodyText.characters = value;
  section.appendChild(bodyText);
  try { bodyText.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  bodyText.textAutoResize = 'HEIGHT';
  bodyText.locked = true;

  section.locked = true;
  return section;
}

async function buildFrameFooter(master, data, theme) {
  const footer = figma.createFrame();
  footer.name = 'footer';
  footer.layoutMode = 'HORIZONTAL';
  footer.primaryAxisSizingMode = 'AUTO';
  // AUTO on counter axis = hug height to tallest child (correct for a row of short text)
  footer.counterAxisSizingMode = 'AUTO';
  // DO NOT call resize() — resets primaryAxisSizingMode to FIXED on HORIZONTAL frame.
  footer.clipsContent = false;
  footer.fills = [{ type: 'SOLID', color: { r: theme.bgCard.r, g: theme.bgCard.g, b: theme.bgCard.b } }];
  footer.paddingTop = 8; footer.paddingBottom = 8;
  footer.paddingLeft = 16; footer.paddingRight = 16;
  footer.itemSpacing = 8;
  footer.counterAxisAlignItems = 'CENTER';

  // wordmark — fixed inline brand label, must HUG not FILL
  const wordmark = figma.createText();
  wordmark.fontSize = 9;
  wordmark.fontName = { family: 'Inter', style: 'Bold' };
  wordmark.fills = [{ type: 'SOLID', color: { r: theme.accent.r, g: theme.accent.g, b: theme.accent.b } }];
  wordmark.characters = '◆ canon';
  footer.appendChild(wordmark);
  try { wordmark.layoutSizingHorizontal = 'HUG'; } catch (e) {}
  wordmark.textAutoResize = 'WIDTH_AND_HEIGHT';
  wordmark.locked = true;

  // sep — fixed inline element, must HUG not FILL
  const dimOpacity = (theme.borderDefault.a || 0.08) * 2.5;
  const sep = figma.createText();
  sep.fontSize = 9;
  sep.fontName = { family: 'Inter', style: 'Regular' };
  sep.fills = [{ type: 'SOLID', color: { r: theme.textPrimary.r, g: theme.textPrimary.g, b: theme.textPrimary.b }, opacity: dimOpacity }];
  sep.characters = '·';
  footer.appendChild(sep);
  try { sep.layoutSizingHorizontal = 'HUG'; } catch (e) {}
  sep.textAutoResize = 'WIDTH_AND_HEIGHT';
  sep.locked = true;

  // urlText — fixed inline element, must HUG not FILL
  const urlText = figma.createText();
  urlText.fontSize = 9;
  urlText.fontName = { family: 'Inter', style: 'Regular' };
  urlText.fills = [{ type: 'SOLID', color: { r: theme.textPrimary.r, g: theme.textPrimary.g, b: theme.textPrimary.b }, opacity: dimOpacity }];
  urlText.characters = CANON_COMMUNITY_URL;
  footer.appendChild(urlText);
  try { urlText.layoutSizingHorizontal = 'HUG'; } catch (e) {}
  urlText.textAutoResize = 'WIDTH_AND_HEIGHT';
  urlText.locked = true;

  // footerV — vertical wrapper; resize BEFORE layoutMode to establish width
  const footerV = figma.createFrame();
  footerV.name = 'footer-v';
  footerV.resize(360, 100);
  footerV.layoutMode = 'VERTICAL';
  footerV.primaryAxisSizingMode = 'AUTO';
  footerV.counterAxisSizingMode = 'FIXED';
  footerV.clipsContent = false;
  footerV.fills = [{ type: 'SOLID', color: { r: theme.bgCard.r, g: theme.bgCard.g, b: theme.bgCard.b } }];
  footerV.paddingTop = 8; footerV.paddingBottom = 8;
  footerV.paddingLeft = 16; footerV.paddingRight = 16;
  footerV.itemSpacing = 4;

  // footer row into footerV — reset its own padding/fill, then append FIRST, then FILL
  footer.paddingTop = 0; footer.paddingBottom = 0;
  footer.paddingLeft = 0; footer.paddingRight = 0;
  footer.fills = [];
  footerV.appendChild(footer);
  try { footer.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  footer.locked = true;

  // branchNote — append to footerV FIRST, then layout props
  const branchNote = figma.createText();
  branchNote.fontSize = 7;
  branchNote.fontName = { family: 'Inter', style: 'Regular' };
  branchNote.fills = [{ type: 'SOLID', color: { r: theme.textPrimary.r, g: theme.textPrimary.g, b: theme.textPrimary.b }, opacity: (theme.borderDefault.a || 0.08) * 1.5 }];
  branchNote.characters = 'Note: annotations from branches follow Figma\'s standard merge behavior.';
  footerV.appendChild(branchNote);
  try { branchNote.layoutSizingHorizontal = 'FILL'; } catch (e) {}
  branchNote.textAutoResize = 'HEIGHT';
  branchNote.locked = true;

  footerV.locked = true;
  return footerV;
}

function buildDivider(theme) {
  // Wrap in frame for layout compatibility
  const wrapper = figma.createFrame();
  wrapper.name = 'divider';
  wrapper.resize(360, 1);
  wrapper.fills = [{ type: 'SOLID', color: { r: theme.borderDefault.r, g: theme.borderDefault.g, b: theme.borderDefault.b }, opacity: theme.borderDefault.a || 1 }];
  wrapper.locked = true;
  return wrapper;
}

// Resolves the correct reference node for same-page annotation placement.
// Always walks to the topmost ancestor frame that is a direct child of the page.
// This ensures annotations are placed relative to the outermost visual boundary,
// even when a component set is nested inside a parent container.
// The 96px gap in placeFrameAdjacent is measured from the bottom of this node.
function resolvePlacementRef(master) {
  let node = master;
  while (node.parent && node.parent.type !== 'PAGE' && node.parent.type !== 'DOCUMENT') {
    node = node.parent;
  }
  return node;
}

// Places frame 96px below ref node, left-aligned with ref node.
// Uses absoluteBoundingBox so nesting depth and parent transforms are irrelevant.
// Called to position section containers for both same-page and dedicated page modes.
function placeFrameAdjacent(frame, ref) {
  const bounds = ref.absoluteBoundingBox;
  if (!bounds) {
    frame.x = 0; frame.y = 0;
    return;
  }
  frame.x = bounds.x;
  frame.y = bounds.y + bounds.height + 96;
}

// ── Section container helpers ─────────────────────────────────────────────────
// Canon sections group annotation frames by component family on their target page.
// A section is a VERTICAL auto-layout frame identified by canon-section='true' pluginData.

// Repositions all section containers on a page horizontally with 64px gaps.
// Must be called after any section is created or any frame is moved into a section.
function arrangeSectionsHorizontally(page) {
  if (page.name !== '_canon') return;

  // Collect all section containers
  var allSections = [];
  for (var ci = 0; ci < page.children.length; ci++) {
    var child = page.children[ci];
    if (child.type === 'FRAME' && child.getPluginData('canon-section') === 'true') {
      allSections.push(child);
    }
  }

  // Remove any existing page label text nodes from previous runs
  // (identified by pluginData 'canon-page-label' = 'true')
  // Must happen before the allSections.length === 0 early return so stale labels
  // are always cleaned up, even if all sections were subsequently deleted.
  var existingLabels = [];
  for (var li = 0; li < page.children.length; li++) {
    if (page.children[li].type === 'TEXT' &&
        page.children[li].getPluginData('canon-page-label') === 'true') {
      existingLabels.push(page.children[li]);
    }
  }
  for (var eli = 0; eli < existingLabels.length; eli++) {
    try { existingLabels[eli].remove(); } catch (e) {}
  }

  if (allSections.length === 0) return;

  // Group sections by source page name (canon-section-page pluginData)
  // Preserve insertion order — use an array of { pageName, sections[] }
  // Use Object.create(null) to avoid Object.prototype key collisions
  // (e.g. a page named 'constructor' would corrupt a plain {} index)
  var groups = [];
  var groupIndex = Object.create(null);
  for (var si = 0; si < allSections.length; si++) {
    var s = allSections[si];
    var pgName = s.getPluginData('canon-section-page') || 'Unknown';
    if (groupIndex[pgName] === undefined) {
      groupIndex[pgName] = groups.length;
      groups.push({ pageName: pgName, sections: [] });
    }
    groups[groupIndex[pgName]].sections.push(s);
  }

  // Position groups vertically, sections within each group horizontally
  var GROUP_GAP = 120;   // vertical gap between page groups
  var SECTION_GAP = 32;  // horizontal gap between sections within a group
  var LABEL_MARGIN = 16; // gap between page label and first section row
  var yOffset = 0;

  for (var gi = 0; gi < groups.length; gi++) {
    var group = groups[gi];

    // Create page name label above the group
    var pageLabel = figma.createText();
    pageLabel.fontName = { family: 'Inter', style: 'Medium' };
    pageLabel.fontSize = 13;
    pageLabel.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
    pageLabel.opacity = 0.25;
    pageLabel.letterSpacing = { value: 0.5, unit: 'PIXELS' };
    pageLabel.characters = group.pageName.toUpperCase();
    pageLabel.textAutoResize = 'WIDTH_AND_HEIGHT';
    pageLabel.setPluginData('canon-page-label', 'true');
    pageLabel.locked = true;
    pageLabel.x = 0;
    pageLabel.y = yOffset;
    yOffset += pageLabel.height + LABEL_MARGIN;

    // Position sections horizontally within this group
    var xOffset = 0;
    for (var sgi = 0; sgi < group.sections.length; sgi++) {
      var sec = group.sections[sgi];
      sec.x = xOffset;
      sec.y = yOffset;
      xOffset += sec.width + SECTION_GAP;
    }

    // Find the tallest section in this group to know where next group starts
    var maxHeight = 0;
    for (var mhi = 0; mhi < group.sections.length; mhi++) {
      if (group.sections[mhi].height > maxHeight) {
        maxHeight = group.sections[mhi].height;
      }
    }

    yOffset += maxHeight + GROUP_GAP;
  }
}

// Finds an existing section container on page by sectionName, or creates one.
// Caller must have fonts loaded before calling (uses Inter Medium for label text).
async function findOrCreateSectionContainer(page, sectionName, sourcePageName) {
  // Search existing children first — avoids duplicate sections
  for (const child of page.children) {
    if (child.type === 'FRAME' &&
        child.getPluginData('canon-section') === 'true' &&
        child.getPluginData('canon-section-key') === sectionName) {
      return child;
    }
  }
  // Switch to target page so figma.createFrame() places on the correct page
  if (figma.currentPage !== page) {
    await figma.setCurrentPageAsync(page);
  }
  const section = figma.createFrame();
  section.name = '\u25C6 canon \u2022 ' + sectionName;
  section.layoutMode = 'VERTICAL';
  section.primaryAxisSizingMode = 'AUTO';
  section.counterAxisSizingMode = 'AUTO';
  section.itemSpacing = 32;
  section.clipsContent = false;
  // Dark unified surface so label and annotation frames read on any canvas background
  section.fills = [{ type: 'SOLID', color: { r: 0.102, g: 0.102, b: 0.102 } }]; // #1A1A1A
  section.paddingTop = 32;
  section.paddingBottom = 32;
  section.paddingLeft = 32;
  section.paddingRight = 32;
  section.cornerRadius = 12;
  section.setPluginData('canon-section', 'true');
  section.setPluginData('canon-section-key', sectionName);
  section.setPluginData('canon-section-page', sourcePageName || '');

  // Section label — white at 40% opacity, small regular weight, all-caps with slight tracking
  const label = figma.createText();
  label.fontSize = 11;
  label.fontName = { family: 'Inter', style: 'Regular' };
  label.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
  label.opacity = 0.4;
  label.letterSpacing = { value: 0.5, unit: 'PIXELS' };
  label.characters = sectionName.toUpperCase();
  section.appendChild(label);
  // HUG both axes — label must not span full width (would look like a container bar)
  try { label.layoutSizingHorizontal = 'HUG'; } catch (e) {}
  label.textAutoResize = 'WIDTH_AND_HEIGHT';
  label.locked = true;

  // Lock the section container so users cannot accidentally move or resize it.
  section.locked = true;
  try { section.expanded = false; } catch (e) {}
  return section;
}

// Returns the HORIZONTAL annotation row frame inside a section container that
// has room for more frames (fewer than 8 direct FRAME children). If the last
// row is full, a new row is created. Annotation frames are appended to this
// row (not directly to the section) so they sit side by side horizontally.
function getAvailableSectionRow(section) {
  // Find the last existing canon-row
  var lastRow = null;
  for (var ci = 0; ci < section.children.length; ci++) {
    if (section.children[ci].type === 'FRAME' && section.children[ci].name === 'canon-row') {
      lastRow = section.children[ci];
    }
  }
  // If last row has fewer than 8 frames, use it
  if (lastRow) {
    var frameCount = 0;
    for (var fi = 0; fi < lastRow.children.length; fi++) {
      if (lastRow.children[fi].type === 'FRAME') frameCount++;
    }
    if (frameCount < 8) return lastRow;
  }
  // Create a new row
  var row = figma.createFrame();
  row.name = 'canon-row';
  row.layoutMode = 'HORIZONTAL';
  row.primaryAxisSizingMode = 'AUTO';
  row.counterAxisSizingMode = 'AUTO';
  row.counterAxisAlignItems = 'MIN';
  row.itemSpacing = 32;
  row.clipsContent = false;
  row.fills = [];
  section.appendChild(row);
  try { row.layoutSizingHorizontal = 'HUG'; } catch (e) {}
  try { row.layoutSizingVertical = 'HUG'; } catch (e) {}
  try { row.expanded = false; } catch (e) {}
  return row;
}

// Places an annotation frame for the given master component.
// Mode 'adjacent' (same page): frame sits directly on the component's own page,
//   32px below the component, left-aligned — always uses absoluteBoundingBox.
// Mode 'page' (dedicated): frame is appended to a named section container on
//   the _canon page; position is determined by section auto-layout.
async function placeFrameInSection(frame, master, settings, forceReposition) {
  const loc = (settings && settings.loc) || 'adjacent';

  if (loc === 'adjacent') {
    // Same-page mode — group annotation frames inside a section container on the
    // component's own page, just like dedicated page mode uses _canon.
    // The section container is positioned once (when created) at 32px below the
    // reference node. Subsequent frames are appended to the canon-row inside it.
    // This prevents multiple frames from the same component set landing at the
    // same absolute coordinates and stacking on top of each other.
    const targetPage = findPageForNode(master);
    if (!targetPage) return;
    const ref = resolvePlacementRef(master);
    const sectionName = deriveSectionName(master);
    const section = await findOrCreateSectionContainer(targetPage, sectionName, targetPage.name);
    // Position the section only on initial creation. Detect a new section by the
    // absence of a canon-row child — findOrCreateSectionContainer only adds a text
    // label when creating, never a row. Do not reposition existing sections: the
    // user may have moved them after the first placement.
    // forceReposition overrides this for migration, which must reposition regardless.
    const hasRow = section.children.some(c => c.type === 'FRAME' && c.name === 'canon-row');
    if (!hasRow || forceReposition) {
      placeFrameAdjacent(section, ref);
    }
    getAvailableSectionRow(section).appendChild(frame);
  } else {
    // Dedicated page mode — append to named section container on _canon page.
    // Absolute canvas position relative to the source component does not apply here.
    const sectionName = deriveSectionName(master);
    var srcPage = findPageForNode(master);
    var srcPageName = srcPage ? srcPage.name : '';
    let canonPage = figma.root.children.find(p => p.name === '_canon');
    if (!canonPage || canonPage.type !== 'PAGE') {
      canonPage = figma.createPage();
      canonPage.name = '_canon';
    }
    if (figma.currentPage !== canonPage) {
      await figma.setCurrentPageAsync(canonPage);
    }
    const section = await findOrCreateSectionContainer(canonPage, sectionName, srcPageName);
    getAvailableSectionRow(section).appendChild(frame);
    arrangeSectionsHorizontally(canonPage);
  }
}

// Legacy entry point retained for any callers expecting the old grid-based placement.
// All new placements use placeFrameInSection directly.
async function placeFrameOnDocPage(frame, master, settings) {
  await placeFrameInSection(frame, master, settings);
  await placePageBadge(master, settings);
  await redrawBadgeInPlace();
}

async function placePageBadge(master, settings) {
  // Respect opt-out: if badges are disabled globally, do nothing
  const s = settings || readSettings();
  if (s.badgesEnabled === false) return;

  // Remove old badge if exists (handles stale ref gracefully)
  const data = readCanon(master);
  if (data.pbid) {
    const old = await figma.getNodeByIdAsync(data.pbid);
    if (old) old.remove();
  }

  // ── Step 1: resolve masterPage and targetFrame BEFORE any page switch ─────────
  // This must happen first so we know which page to switch to before creating nodes.
  // figma.createFrame() always places on figma.currentPage — if we're on _canon when
  // this runs (called from placeFrameOnDocPage), the badge would be created on _canon
  // and a cross-page appendChild would silently fail, leaving it as a page-level sibling.
  let masterPage = master.parent;
  while (masterPage && masterPage.type !== 'PAGE') {
    masterPage = masterPage.parent;
  }

  // Search for a frame named exactly "Thumbnail" on master's page
  let targetFrame = null;
  if (masterPage) {
    for (const child of masterPage.children) {
      if (child.type === 'FRAME' && child.name === 'Thumbnail') {
        targetFrame = child;
        break;
      }
    }
  }

  // No Thumbnail frame found on this page — do not place badge.
  // The badge must only ever be placed on a frame named exactly "Thumbnail".
  // If no such frame exists, silently skip badge placement.
  if (!targetFrame) return;

  // ── Step 2: switch to masterPage so badge is created on the same page as targetFrame
  // Figma does not support cross-page appendChild — node and target must share a page.
  if (masterPage && figma.currentPage !== masterPage) {
    await figma.setCurrentPageAsync(masterPage);
  }

  // ── Step 3: load fonts and build badge — now on the correct page ───────────────
  await loadCanonFonts();
  const coverage = await computeCoverage();
  const deprecated = await computeDeprecatedCount();
  const badgeSize = computeBadgeSize(targetFrame);
  const badge = await buildBadgeNode(coverage, deprecated, s, badgeSize);
  // badge.parent is now masterPage — same page as targetFrame, appendChild is safe

  // ── Step 4: append as last child of targetFrame (highest z-order) ─────────────
  // badge.x and badge.y are meaningless until after appendChild because they are
  // interpreted as local coordinates within the parent — set them via positionBadge
  // only after the parent is established.
  targetFrame.appendChild(badge);

  // ── Step 5: position within targetFrame using corner + margin settings ─────────
  const pos = (s.badge && s.badge.pos) || 'bot-right';
  const margin = (s.badge && s.badge.margin) || 32;
  positionBadge(badge, targetFrame, pos, margin);

  // CANON DECISION: 'pbid' stored in canon blob key; 'pbAccent' stores accent hex at
  // time of placement so syncPageBadges can detect when accent has changed.
  const accentHex = s.accent || '#F5A623';
  writeCanon(master, { pbid: badge.id, pbAccent: accentHex });
}

function createConnector(master, frame) {
  try {
    const connector = figma.createConnector();
    connector.connectorStart = { endpointNodeId: master.id, magnet: 'AUTO' };
    connector.connectorEnd = { endpointNodeId: frame.id, magnet: 'AUTO' };
    connector.strokeWeight = 1;
    connector.strokes = [{ type: 'SOLID', color: { r: 0.961, g: 0.651, b: 0.137 }, opacity: 0.4 }];
    connector.setPluginData('canon-conn', 'true');
  } catch (e) { /* connector API may not be available in all contexts */ }
}

async function updateAnnotationFrame(frame, master) {
  await loadCanonFonts();
  const settings = readSettings();
  const theme = resolveTheme(settings);
  const data = readCanon(master);

  // Re-apply background and border from current theme to the outer frame
  frame.fills = [{ type: 'SOLID', color: { r: theme.bgBase.r, g: theme.bgBase.g, b: theme.bgBase.b } }];
  frame.strokes = [{ type: 'SOLID', color: { r: theme.borderDefault.r, g: theme.borderDefault.g, b: theme.borderDefault.b }, opacity: theme.borderDefault.a || 1 }];

  // Remove all children and rebuild
  for (const child of [...frame.children]) child.remove();

  function fillW(child) {
    try { child.layoutSizingHorizontal = 'FILL'; } catch (e) { /* ignore */ }
    return child;
  }

  const header = await buildFrameHeader(master, data, theme, settings);
  fillW(header);
  frame.appendChild(header);
  frame.appendChild(fillW(buildDivider(theme)));

  const fieldDefs = [
    { key: 'designRationale',  label: 'DESIGN RATIONALE' },
    { key: 'wtu',              label: 'WHEN TO USE' },
    { key: 'wntu',             label: 'WHEN NOT TO USE' },
    { key: 'vg',               label: 'VARIANT DECISION GUIDE' },
    { key: 'sl',               label: 'SLOTS' },
    { key: 'designPrinciples', label: 'DESIGN PRINCIPLES APPLIED' },
    { key: 'a11y',             label: 'ACCESSIBILITY NOTES' },
    { key: 'rel',              label: 'RELATED COMPONENTS' },
    { key: 'con',              label: 'CONTRIBUTION NOTES' },
    { key: 'tok',              label: 'TOKENS USED' },
    { key: 'evolutionNotes',   label: 'EVOLUTION NOTES' },
  ];

  for (const fd of fieldDefs) {
    let value = data[fd.key];
    if (!value || (Array.isArray(value) && value.length === 0)) continue;
    const displayValue = Array.isArray(value) ? value.join(', ') : value;
    const section = await buildFieldSection(fd.label, displayValue, theme);
    fillW(section);
    frame.appendChild(section);
    frame.appendChild(fillW(buildDivider(theme)));
  }

  const footer = await buildFrameFooter(master, data, theme);
  fillW(footer);
  frame.appendChild(footer);
}

// ── Phase 10: Library scan ────────────────────────────────────────────────────

async function handleRunScan() {
  scanCancelled = false;
  await performScan(false);
}

async function handleRescan() {
  scanCancelled = false;
  await performScan(true);
}

function handleCancelScan() {
  scanCancelled = true;
  figma.ui.postMessage({ type: 'SCAN_CANCELLED' });
}

function handleCancelBatch() {
  // Sets flag; the batch loop detects it and saves partial state before posting BATCH_CANCELLED
  batchCancelled = true;
}

async function handleResumeBatch(msg) {
  // Check 10% threshold before resuming
  const [savedTotal] = await Promise.all([
    figma.clientStorage.getAsync('canonScanTotalCount'),
  ]);

  if (savedTotal != null && savedTotal > 0) {
    const allComponents = [];
    try { await figma.loadAllPagesAsync(); } catch (e) {}
    for (const page of figma.root.children) {
      try {
        allComponents.push(...page.findAll(n => n.type === 'COMPONENT' && n.name.charAt(0) !== '.' && !/^\d+:\d+$/.test(n.name)));
      } catch (e) {}
    }
    const currentCount = allComponents.length;
    const drift = Math.abs(currentCount - savedTotal) / savedTotal;
    if (drift > 0.10) {
      // File changed too much — discard partial state and require fresh scan
      await figma.clientStorage.setAsync('canonScanState', '');
      figma.ui.postMessage({ type: 'PARTIAL_STALE' });
      return;
    }
  }

  // Threshold ok — run batch normally; skip-logic in handleBatchSuggest handles already-documented
  await handleBatchSuggest(msg);
}

async function collectComponents() {
  try { await figma.loadAllPagesAsync(); } catch (e) {}
  var allComponentsRaw2 = [];
  try {
    allComponentsRaw2 = figma.root.findAllWithCriteria({ types: ['COMPONENT'] });
  } catch (e) {
    for (var cpi = 0; cpi < figma.root.children.length; cpi++) {
      var cpPage = figma.root.children[cpi];
      try {
        var cpNodes = cpPage.findAll(function(n) { return n.type === 'COMPONENT'; });
        allComponentsRaw2.push.apply(allComponentsRaw2, cpNodes);
      } catch (e2) {}
    }
  }
  var allComponents2 = [];
  for (var cci = 0; cci < allComponentsRaw2.length; cci++) {
    var ccn = allComponentsRaw2[cci];
    if (ccn.name.charAt(0) !== '.' && !/^\d+:\d+$/.test(ccn.name)) {
      allComponents2.push(ccn);
    }
  }
  preCollectedComponents = allComponents2;
}

async function processCollectedComponents(components, settings) {
  if (!components || components.length === 0) {
    // No components found — post empty scan result so Library tab shows correctly
    const index = { ts: Date.now(), items: [], orphaned: [] };
    await writeScanCache(index);
    writeHasDocumented(false);
    figma.ui.postMessage({ type: 'SCAN_COMPLETE', payload: Object.assign({}, index, { pendingRenames: [] }) });
    return;
  }

  const total = components.length;
  figma.ui.postMessage({ type: 'SCAN_PROGRESS', found: 0, total });

  // Build page→component map and collect annotation frames in one pass
  try { await figma.loadAllPagesAsync(); } catch (e) {}
  var pageMap = {};
  var pcAnnotationFrames = [];
  for (var pci = 0; pci < figma.root.children.length; pci++) {
    var pcPage = figma.root.children[pci];
    try {
      var pcAllNodes = pcPage.findAll(function(n) {
        if (n.type === 'COMPONENT') return true;
        if (n.type === 'FRAME' && n.getPluginData('canon-src-id') !== '') return true;
        return false;
      });
      var pcCompNodes = [];
      var pcAnnotNodes = [];
      for (var pck = 0; pck < pcAllNodes.length; pck++) {
        if (pcAllNodes[pck].type === 'COMPONENT') {
          pcCompNodes.push(pcAllNodes[pck]);
        } else {
          pcAnnotNodes.push(pcAllNodes[pck]);
        }
      }
      for (var pcj = 0; pcj < pcCompNodes.length; pcj++) { pageMap[pcCompNodes[pcj].id] = pcPage; }
      pcAnnotationFrames.push.apply(pcAnnotationFrames, pcAnnotNodes);
    } catch (e) {}
  }

  const items = [];
  for (var i = 0; i < components.length; i++) {
    if (scanCancelled) {
      figma.ui.postMessage({ type: 'SCAN_CANCELLED' });
      return;
    }
    const comp = components[i];
    const data = readCanon(comp);
    const page = pageMap[comp.id] || findPageForNode(comp);
    const item = {
      id: comp.id,
      key: comp.key || '',
      pg: page ? page.id : '',
      pageName: page ? page.name : '',
      name: comp.name,
      dn: displayName(comp.name, settings),
      csn: (comp.parent && comp.parent.type === 'COMPONENT_SET') ? comp.parent.name : '',
    };
    if (data.s) item.s = data.s;
    if (data.fid) item.doc = true;
    if (data.sys) item.sys = data.sys;
    if (item.doc) {
      item.desc      = !!(data.designRationale && data.designRationale.length > 0);
      item.usage     = !!(data.wtu && data.wtu.length > 0) || !!(data.wntu && data.wntu.length > 0);
      item.props     = !!(data.vg && data.vg.length > 0);
      item.anatomy   = !!(data.sl && data.sl.length > 0);
      item.code      = !!(data.a11y && data.a11y.length > 0);
      item.rationale = !!(data.con && data.con.length > 0);
      item.score     = computeHealthScore(comp, data);
    }
    items.push(item);
    if ((i + 1) % 50 === 0 || i === components.length - 1) {
      figma.ui.postMessage({ type: 'SCAN_PROGRESS', found: i + 1, total });
      await new Promise(function(resolve) { setTimeout(resolve, 0); });
    }
  }

  // pcAnnotationFrames was populated during the page pass above — no second traversal needed.
  const orphaned = [];
  try {
    for (var oi = 0; oi < pcAnnotationFrames.length; oi++) {
      var oNode = pcAnnotationFrames[oi];
      var oSrcId = oNode.getPluginData('canon-src-id');
      if (oSrcId) {
        const linked = await figma.getNodeByIdAsync(oSrcId);
        if (!linked) {
          orphaned.push({ frameId: oNode.id, name: oNode.name.replace('◆ canon · ', '') });
        }
      }
    }
  } catch (e) {}

  const index = { ts: Date.now(), items, orphaned };
  await writeScanCache(index);
  writeHasDocumented(items.some(function(it) { return it.doc; }));
  await figma.clientStorage.setAsync('canonScanState', '');

  const { pendingRenames } = await syncSettings(settings);
  figma.ui.postMessage({ type: 'SCAN_COMPLETE', payload: Object.assign({}, index, { pendingRenames }) });
  await syncPageBadges(settings);
  // Update coverage cache before redraw so redrawBadgeInPlace uses fresh post-scan values.
  var _pcStats = await _computeAllCoverageStats();
  writeCoverageCache(_pcStats.coverage, _pcStats.deprecated, _pcStats.total);
  await redrawBadgeInPlace();
}

async function performScan(force) {
  // Check cache validity — only serve cache if it has at least 1 item
  if (!force) {
    const cached = readScanCache();
    if (cached && cached.items && cached.items.length > 0) {
      figma.ui.postMessage({ type: 'SCAN_COMPLETE', payload: cached });
      return;
    }
  }

  figma.ui.postMessage({ type: 'SCAN_COLLECTING' });
  figma.ui.postMessage({ type: 'SCAN_PHASE', phase: 'loading', message: 'Loading pages\u2026' });

  // Use pre-collected components if available, otherwise collect now
  var pageMap = {};
  var allAnnotationFrames = [];
  let components;
  if (preCollectedComponents !== null) {
    components = preCollectedComponents;
    preCollectedComponents = null; // Consume — don't reuse on subsequent scans
  } else {
    try { await figma.loadAllPagesAsync(); } catch (e) {}
    figma.ui.postMessage({ type: 'SCAN_PHASE', phase: 'collecting', message: 'Collecting components\u2026' });
    var allComponentsRaw = [];
    try {
      allComponentsRaw = figma.root.findAllWithCriteria({ types: ['COMPONENT'] });
    } catch (e) {
      for (var pi = 0; pi < figma.root.children.length; pi++) {
        var fbPage = figma.root.children[pi];
        try {
          var fbNodes = fbPage.findAll(function(n) { return n.type === 'COMPONENT'; });
          allComponentsRaw.push.apply(allComponentsRaw, fbNodes);
        } catch (e2) {}
      }
    }
    var allComponents = [];
    for (var ci = 0; ci < allComponentsRaw.length; ci++) {
      var cn = allComponentsRaw[ci];
      if (cn.name.charAt(0) !== '.' && !/^\d+:\d+$/.test(cn.name)) {
        allComponents.push(cn);
      }
    }
    for (var pmi2 = 0; pmi2 < allComponents.length; pmi2++) {
      pageMap[allComponents[pmi2].id] = findPageForNode(allComponents[pmi2]);
    }
    components = allComponents;
  }

  figma.ui.postMessage({ type: 'SCAN_PHASE', phase: 'processing', message: 'Processing ' + components.length + ' components\u2026' });

  if (scanCancelled) {
    figma.ui.postMessage({ type: 'SCAN_CANCELLED' });
    return;
  }

  // Build index
  const scanItemSettings = readSettings();
  const total = components.length;

  // Send initial progress so UI shows total immediately
  figma.ui.postMessage({ type: 'SCAN_PROGRESS', found: 0, total });

  const items = [];
  for (let i = 0; i < components.length; i++) {
    if (scanCancelled) {
      figma.ui.postMessage({ type: 'SCAN_CANCELLED' });
      return;
    }
    const comp = components[i];
    const data = readCanon(comp);
    const page = pageMap[comp.id] || findPageForNode(comp);
    const item = {
      id: comp.id,
      key: comp.key || '',
      pg: page ? page.id : '',
      pageName: page ? page.name : '',
      name: comp.name,
      dn: displayName(comp.name, scanItemSettings),
      csn: (comp.parent && comp.parent.type === 'COMPONENT_SET') ? comp.parent.name : '',
    };
    if (data.s) item.s = data.s;
    if (data.fid) item.doc = true;
    if (data.sys) item.sys = data.sys;
    if (data.s === 'deprecated' && data.rb) {
      // Count instances
      item.instanceCount = 0; // Would need full traversal; skip for perf
    }
    if (item.doc) {
      item.desc     = !!(data.designRationale && data.designRationale.length > 0);
      item.usage    = !!(data.wtu && data.wtu.length > 0) || !!(data.wntu && data.wntu.length > 0);
      item.props    = !!(data.vg && data.vg.length > 0);
      item.anatomy  = !!(data.sl && data.sl.length > 0);
      item.code     = !!(data.a11y && data.a11y.length > 0);
      item.rationale = !!(data.con && data.con.length > 0);
      item.score    = computeHealthScore(comp, data);
    }
    items.push(item);

    if ((i + 1) % 50 === 0 || i === components.length - 1) {
      figma.ui.postMessage({ type: 'SCAN_PROGRESS', found: i + 1, total });
      await new Promise(function(resolve) { setTimeout(resolve, 0); });
    }
  }

  if (scanCancelled) {
    figma.ui.postMessage({ type: 'SCAN_CANCELLED' });
    return;
  }

  // Collect annotation frames only if any items are documented (avoids full FRAME traversal on fresh files)
  var hasDocumentedItems = false;
  for (var dci = 0; dci < items.length; dci++) {
    if (items[dci].doc) { hasDocumentedItems = true; break; }
  }
  if (hasDocumentedItems) {
    try {
      var allFramesRaw = figma.root.findAllWithCriteria({ types: ['FRAME'] });
      for (var afi = 0; afi < allFramesRaw.length; afi++) {
        if (allFramesRaw[afi].getPluginData('canon-src-id') !== '') {
          allAnnotationFrames.push(allFramesRaw[afi]);
        }
      }
    } catch (e) {}
  }

  // Detect orphaned annotation frames (source component no longer exists)
  const orphaned = [];
  try {
    for (var oi = 0; oi < allAnnotationFrames.length; oi++) {
      var oNode = allAnnotationFrames[oi];
      var oSrcId = oNode.getPluginData('canon-src-id');
      if (oSrcId) {
        const linked = await figma.getNodeByIdAsync(oSrcId);
        if (!linked) {
          orphaned.push({ frameId: oNode.id, name: oNode.name.replace('◆ canon · ', '') });
        }
      }
    }
  } catch (e) { /* ignore */ }

  const index = {
    ts: Date.now(),
    items,
    orphaned,
  };

  await writeScanCache(index);
  writeHasDocumented(items.some(function(it) { return it.doc; }));

  // A completed scan supersedes any partial batch state
  await figma.clientStorage.setAsync('canonScanState', '');

  // Run settings sync with freshly-written scan cache data.
  // syncSettings returns pendingRenames so the UI can preview layer panel changes.
  // CONSTRAINT: explicit user action only — no document change listeners.
  const scanSettings = readSettings();
  const { pendingRenames } = await syncSettings(scanSettings);

  figma.ui.postMessage({ type: 'SCAN_COMPLETE', payload: Object.assign({}, index, { pendingRenames }) });

  // Badge sync runs after SCAN_COMPLETE is posted
  await syncPageBadges(scanSettings);

  // Compute coverage from already-built items — avoids second full scan read
  var _covTotal = 0;
  var _covDocumented = 0;
  var _covDeprecated = 0;
  for (var _si = 0; _si < items.length; _si++) {
    if (items[_si].s === 'deprecated') { _covDeprecated++; continue; }
    _covTotal++;
    if (items[_si].doc) _covDocumented++;
  }
  var _covPct = _covTotal > 0 ? Math.round((_covDocumented / _covTotal) * 100) : 0;
  writeCoverageCache(_covPct, _covDeprecated, _covTotal);
  await redrawBadgeInPlace();
}

async function writeScanCache(index) {
  const CHUNK_LIMIT = 90000; // safely under the 100kB pluginData per-entry limit

  // Drop raw name (redundant with dn + csn) but keep pageName for display in the library view
  const liteItems = index.items.map(function(i) {
    var r = Object.assign({}, i);
    delete r.name;
    return r;
  });

  // Split into chunks that each fit within CHUNK_LIMIT
  var chunks = [];
  var chunk = [];
  var chunkBytes = 2; // opening + closing bracket
  for (var ci = 0; ci < liteItems.length; ci++) {
    var itemJson = JSON.stringify(liteItems[ci]);
    var addBytes = itemJson.length + (chunk.length > 0 ? 1 : 0); // +1 for comma
    if (chunk.length > 0 && chunkBytes + addBytes > CHUNK_LIMIT) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 2;
    }
    chunk.push(liteItems[ci]);
    chunkBytes += addBytes;
  }
  if (chunk.length > 0) chunks.push(chunk);

  // Read old meta before writing so we can clear any chunks that exist beyond the new count
  var prevChunkCount = 0;
  var rawOldMeta = figma.root.getPluginData('canonScanMeta');
  if (rawOldMeta) {
    try {
      var oldMeta = JSON.parse(rawOldMeta);
      if (oldMeta && oldMeta.chunks > 0) prevChunkCount = oldMeta.chunks;
    } catch (e) { /* ignore — stale chunks will be handled by the safety-net loop below */ }
  }

  if (chunks.length === 1) {
    // Single chunk — use legacy key so old plugin versions can still read it
    figma.root.setPluginData('canonScan', JSON.stringify({ ts: index.ts, orphaned: index.orphaned || [], items: liteItems, lite: true }));
    // Clear meta and any stale numbered chunks from a previous multi-chunk write
    figma.root.setPluginData('canonScanMeta', '');
    for (var i = 0; i < prevChunkCount; i++) {
      figma.root.setPluginData('canonScan_' + i, '');
    }
  } else {
    // Multi-chunk — write each chunk, then write meta as the commit sentinel
    for (var i = 0; i < chunks.length; i++) {
      figma.root.setPluginData('canonScan_' + i, JSON.stringify(chunks[i]));
    }
    // Clear any numbered chunk keys from a previous write that had MORE chunks than this one
    for (var j = chunks.length; j < prevChunkCount; j++) {
      figma.root.setPluginData('canonScan_' + j, '');
    }
    figma.root.setPluginData('canonScanMeta', JSON.stringify({
      ts: index.ts,
      orphaned: index.orphaned || [],
      chunks: chunks.length,
    }));
    figma.root.setPluginData('canonScan', ''); // clear legacy single-entry key
  }
}

function readScanCache() {
  // Prefer chunked format (written for large files)
  var rawMeta = figma.root.getPluginData('canonScanMeta');
  if (rawMeta) {
    try {
      var meta = JSON.parse(rawMeta);
      if (meta && meta.chunks > 0) {
        var allItems = [];
        for (var i = 0; i < meta.chunks; i++) {
          var raw = figma.root.getPluginData('canonScan_' + i);
          if (raw) {
            var parsed = JSON.parse(raw);
            allItems = allItems.concat(parsed);
          }
        }
        return { ts: meta.ts, orphaned: meta.orphaned || [], items: allItems, lite: true };
      }
    } catch (e) { /* fall through to legacy */ }
  }
  // Fall back to legacy single-entry key
  var rawScan = figma.root.getPluginData('canonScan');
  if (rawScan) {
    try { return JSON.parse(rawScan); } catch (e) { /* ignore */ }
  }
  return null;
}

function findPageForNode(node) {
  let current = node.parent;
  while (current) {
    if (current.type === 'PAGE') return current;
    current = current.parent;
  }
  return null;
}

// ── Phase 11: Multi-system support ───────────────────────────────────────────

function getSystemForComponent(master) {
  const data = readCanon(master);
  if (!data.sys) return null;
  const settings = readSettings();
  return (settings.sys || []).find(s => s.id === data.sys) || null;
}

// ── Phase 12: Health scoring ──────────────────────────────────────────────────

function computeHealthScore(master, data) {
  let score = 0;
  const settings = readSettings();

  // 1. Name matches naming convention
  if (checkConvention(master.name, settings.conv, settings.convPat)) score++;

  // 2. All documentation fields filled
  const docFields = ['wtu', 'wntu', 'vg', 'a11y', 'rel', 'con'];
  const hasSlots = getSlotProperties(master).length > 0;
  const fieldsToCheck = hasSlots ? [...docFields, 'sl'] : docFields;
  if (fieldsToCheck.every(f => data[f] && data[f].length > 0)) score++;

  // 3. No active stale flag
  const currentHash = generateComponentHash(master);
  if (!data.h || data.h === currentHash) score++;

  // 4. Status is "Ready for Handoff"
  if (data.s === 'ready') score++;

  // 5. Slot map documented (only if component has slots)
  if (!hasSlots || (data.sl && data.sl.length > 0)) score++;

  // 6. Accessibility notes populated
  if (data.a11y && data.a11y.length > 0) score++;

  return score;
}

function checkConvention(name, conv, customPat) {
  if (conv === 'slash')  return /^[A-Za-z0-9 ]+(?:\/[A-Za-z0-9 ]+)*$/.test(name);
  if (conv === 'kebab')  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
  if (conv === 'camel')  return /^[A-Z][a-zA-Z0-9]*$/.test(name);
  if (conv === 'custom') return customPat ? name.includes(customPat) : true;
  return true;
}

// ── Phase 13: Thumbnail badge ─────────────────────────────────────────────────

async function handlePlaceBadge(msg) {
  const position = msg.position || 'bot-right';
  const margin = typeof msg.margin === 'number' ? msg.margin : 32;

  const settings = readSettings();

  // Respect opt-out
  if (settings.badgesEnabled === false) {
    figma.ui.postMessage({ type: 'ERROR', message: 'Badges are disabled in Canon settings.' });
    return;
  }

  // Find cover frame; if none found or invalid, fall back to current selection (if frame)
  let coverFrame = await findCoverFrame();
  if (!coverFrame) {
    const sel = figma.currentPage.selection;
    if (sel && sel.length > 0 && sel[0].type === 'FRAME' && isValidCoverFrame(sel[0])) {
      coverFrame = sel[0];
    }
  }
  if (!coverFrame) {
    figma.ui.postMessage({ type: 'BADGE_NO_FRAME' });
    return;
  }

  await loadCanonFonts();

  // Nuclear cleanup: remove EVERY canon-badge node in the file before creating one.
  // This guarantees there is never more than one, regardless of stale nodeId references
  // or duplicates left from previous sessions.
  try {
    const allBadges = figma.root.findAll(
      n => n.type === 'FRAME' && n.name === 'canon-badge'
    );
    for (const b of allBadges) { try { b.remove(); } catch (e) {} }
  } catch (e) {}

  const coverage = await computeCoverage();
  const deprecated = await computeDeprecatedCount();
  const badgeSize = computeBadgeSize(coverFrame);
  const badge = await buildBadgeNode(coverage, deprecated, settings, badgeSize);

  coverFrame.appendChild(badge);
  positionBadge(badge, coverFrame, position, margin);

  // Store coverage + size on badge node so redrawBadgeInPlace can detect changes.
  badge.setPluginData('canon-badge-coverage', String(coverage));
  badge.setPluginData('canon-badge-size', String(badgeSize));

  writeSettings({ badge: { pos: position, margin, nodeId: badge.id } });

  try { figma.setFileThumbnailNode(coverFrame.parent); } catch (e) { /* ignore if not supported */ }
  figma.commitUndo();
  writeLastBadgeSyncSettings(settings);

  figma.ui.postMessage({ type: 'BADGE_PLACED', hasBadge: true });
}

// Preview and Confirm are removed from the UX. These stubs prevent runtime errors
// if stale messages arrive from an old UI session.
// NOTE: If preview placement is ever re-enabled, write canonHasPreviewBadge='true' to
// figma.root pluginData here whenever a preview badge frame is created, so that
// removePreviewBadges() knows to run its findAll on the next open.
async function handlePreviewBadge(msg) { /* no-op: preview removed */ }
async function handleConfirmBadge()    { /* no-op: preview/confirm removed */ }

async function handleRemoveBadge() {
  const settings = readSettings();
  // Nuclear cleanup: remove ALL canon-badge nodes, not just the stored nodeId.
  // This handles cases where the stored ID is stale or there are duplicate nodes.
  try {
    const allBadges = figma.root.findAll(
      n => n.type === 'FRAME' && n.name === 'canon-badge'
    );
    for (const b of allBadges) { try { b.remove(); } catch (e) {} }
  } catch (e) {}
  // Preserve position/margin prefs; clear nodeId
  writeSettings({ badge: {
    pos: (settings.badge && settings.badge.pos) || 'bot-right',
    margin: (settings.badge && settings.badge.margin) || 32,
  }});
  figma.commitUndo();
  figma.ui.postMessage({ type: 'BADGE_REMOVED', hasBadge: false });
}

// User-triggered explicit badge sync (UI button or menu action)
// User-triggered explicit full sync (UI button or menu action).
// Runs both settings sync (4 settings, returns pendingRenames) and badge sync.
async function handleSyncBadges() {
  const settings = readSettings();
  const { pendingRenames } = await syncSettings(settings);
  await syncPageBadges(settings);
  await refreshBadgeIfExists(); // also sync thumbnail badge
  figma.ui.postMessage({ type: 'SYNC_COMPLETE', pendingRenames, synced: true });
}

// Remove all canon-badge nodes from the document except the one whose ID is stored in
// settings (or, if that ID is absent/stale, the most recently created one).
// Called on every plugin open to silently fix duplicates left by previous sessions.
async function cleanupDuplicateBadges() {
  try {
    const allBadges = figma.root.findAll(
      n => n.type === 'FRAME' && n.name === 'canon-badge'
    );
    if (allBadges.length <= 1) return;
    const settings = readSettings();
    const savedId = settings.badge && settings.badge.nodeId;
    // Prefer to keep the badge that matches the stored nodeId; fall back to the last node
    const keepId = savedId && allBadges.some(n => n.id === savedId)
      ? savedId
      : allBadges[allBadges.length - 1].id;
    for (const b of allBadges) {
      if (b.id !== keepId) { try { b.remove(); } catch (e) {} }
    }
  } catch (e) {}
}

async function removePreviewBadges() {
  // Only run the expensive findAll if we have reason to believe a preview badge
  // was left behind. canonHasPreviewBadge is written to 'true' when a preview badge
  // is placed and cleared after cleanup. If the key is absent or empty, skip entirely.
  var previewFlag = figma.root.getPluginData('canonHasPreviewBadge');
  if (previewFlag !== 'true') return;
  try {
    const previews = figma.root.findAll(
      n => n.type === 'FRAME' && n.name === 'canon-badge' && n.getPluginData('canon-cover') === 'preview'
    );
    previews.forEach(n => { try { n.remove(); } catch (e) { /* ignore */ } });
    // Clear the flag unconditionally — even if previews was empty, the flag should
    // not trigger another findAll on the next open.
    figma.root.setPluginData('canonHasPreviewBadge', '');
  } catch (e) { /* ignore */ }
}

// A cover frame is valid only if it is visible and has meaningful content.
// Invisible frames and empty/placeholder frames (no children, tiny area) must never
// receive a badge — fall back to component frame in those cases.
function isValidCoverFrame(frame) {
  if (!frame.visible) return false;
  // Empty placeholder: no children AND area under 100×100px
  if (frame.children && frame.children.length === 0 && frame.width * frame.height < 10000) return false;
  return true;
}

async function findCoverFrame() {
  // Priority 1: explicitly tagged — skip hidden/empty, try/catch for unloaded pages
  try {
    const tagged = figma.root.findAll(
      n => n.type === 'FRAME' && n.getPluginData('canon-cover') === 'true'
    );
    for (const f of tagged) {
      if (isValidCoverFrame(f)) return f;
    }
  } catch (e) { /* page not loaded or inaccessible — skip gracefully */ }

  // Priority 2: named cover/thumbnail — skip hidden/empty
  const coverNames = ['cover', 'thumbnail', '_cover', '.cover', 'file cover'];
  try {
    const named = figma.root.findAll(
      n => n.type === 'FRAME' && coverNames.includes(n.name.toLowerCase())
    );
    for (const f of named) {
      if (isValidCoverFrame(f)) return f;
    }
  } catch (e) { /* ignore */ }

  // Priority 3: largest valid frame on first page
  try {
    const firstPage = figma.root.children[0];
    let found = null;
    let maxArea = 0;
    if (firstPage && firstPage.type === 'PAGE') {
      for (const child of firstPage.children) {
        if (child.type === 'FRAME' && isValidCoverFrame(child)) {
          const area = child.width * child.height;
          if (area > maxArea) { maxArea = area; found = child; }
        }
      }
    }
    return found;
  } catch (e) { return null; }
}

async function handleSetCoverFrame() {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const frame = sel[0];
  if (frame.type !== 'FRAME') {
    figma.ui.postMessage({ type: 'ERROR', message: 'Select a frame to set as cover.' });
    return;
  }
  frame.setPluginData('canon-cover', 'true');
  figma.ui.postMessage({ type: 'BADGE_PLACED' }); // reuse to signal success
}

async function computeCoverage() {
  const scan = readScanCache();
  if (!scan) return 0;
  const items = scan.items || [];
  const nonDeprecated = items.filter(i => i.s !== 'deprecated');
  const documented = nonDeprecated.filter(i => i.doc);
  return nonDeprecated.length > 0 ? Math.round((documented.length / nonDeprecated.length) * 100) : 0;
}

async function computeDeprecatedCount() {
  const scan = readScanCache();
  if (!scan) return 0;
  return (scan.items || []).filter(i => i.s === 'deprecated').length;
}

// Reads coverage directly from component node pluginData — never from scan cache.
// Used by badge redraw triggers so coverage is always authoritative regardless of scan state.
async function computeCoverageFromPluginData() {
  let all = [];
  try { all = figma.root.findAll(n => n.type === 'COMPONENT'); } catch (e) {}
  let total = 0, documented = 0;
  for (const node of all) {
    let data = {};
    try { const raw = node.getPluginData('canon'); data = raw ? JSON.parse(raw) : {}; } catch (e) {}
    if (data.s === 'deprecated') continue;
    total++;
    if (isDocumented(data)) documented++;
  }
  return total > 0 ? Math.round((documented / total) * 100) : 0;
}

async function computeDeprecatedCountFromPluginData() {
  let all = [];
  try { all = figma.root.findAll(n => n.type === 'COMPONENT'); } catch (e) {}
  let count = 0;
  for (const node of all) {
    let data = {};
    try { const raw = node.getPluginData('canon'); data = raw ? JSON.parse(raw) : {}; } catch (e) {}
    if (data.s === 'deprecated') count++;
  }
  return count;
}

// Returns the pixel size for a canon-badge given its thumbnail frame.
// Takes the shorter edge of the frame, multiplies by 8%, clamps to [64, 120].
function computeBadgeSize(thumbnailFrame) {
  const shorterEdge = Math.min(thumbnailFrame.width, thumbnailFrame.height);
  const rawSize = shorterEdge * 0.207;
  // Round to nearest multiple of 4 for clean sizing
  let bs = Math.round(rawSize / 4) * 4;
  // Floor: 80px minimum for legibility; ceiling: 320px maximum for very large frames
  bs = Math.max(80, Math.min(320, bs));
  return bs;
}

// Clears all children from frame and rebuilds the badge visuals.
// Used both by buildBadgeNode (fresh create) and redrawBadgeInPlace (in-place update).
async function populateBadgeChildren(frame, coverage, deprecated, settings, badgeSize) {
  // Remove all existing children
  for (const child of [...frame.children]) {
    try { child.remove(); } catch (e) {}
  }

  // All dimensions derived proportionally from badgeSize — no hardcoded pixel values.
  const bs = badgeSize;
  const cx = bs / 2;
  const cy = bs / 2;
  const r  = bs * 0.40;          // ring radius; diameter = 80% of bs per spec

  const accentHex = (settings && settings.accent) ? settings.accent : '#F5A623';
  const accentRgb = hexToRgbNorm(accentHex);

  const isZero = coverage === 0;
  const coverageDeg = (coverage / 100) * 360;

  function tickColorRgb(c) {
    if (c >= 80) return { r: accentRgb.r, g: accentRgb.g, b: accentRgb.b, a: 1.0 };
    if (c >= 40) return { r: accentRgb.r, g: accentRgb.g, b: accentRgb.b, a: 0.85 };
    return { r: 1, g: 1, b: 1, a: 0.65 };
  }
  function ringColorRgb(c) {
    if (c >= 80) return { r: accentRgb.r, g: accentRgb.g, b: accentRgb.b, a: 0.75 };
    if (c >= 40) return { r: accentRgb.r, g: accentRgb.g, b: accentRgb.b, a: 0.55 };
    return { r: 1, g: 1, b: 1, a: 0.40 };
  }

  const tc = tickColorRgb(coverage);
  const rc = ringColorRgb(coverage);

  // Ghost ring — stroke weight: 1.5% of bs, min 1px
  const ring = figma.createEllipse();
  ring.resize(r * 2, r * 2);
  ring.x = cx - r; ring.y = cy - r;
  ring.fills = [];
  ring.strokes = [{ type: 'SOLID', color: { r: rc.r, g: rc.g, b: rc.b }, opacity: rc.a }];
  ring.strokeWeight = Math.max(1, Math.ceil(bs * 0.015));
  if (isZero) ring.dashPattern = [3, 4];
  frame.appendChild(ring);

  // Start notch at 12 o'clock — 4.1% diameter (ratio from original 3.6/88)
  const notchR = bs * 0.0205;
  const notch = figma.createEllipse();
  notch.resize(notchR * 2, notchR * 2);
  notch.x = cx - notchR; notch.y = cy - r - notchR;
  notch.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 }, opacity: 0.55 }];
  notch.strokes = [];
  frame.appendChild(notch);

  // Tick mark — always drawn for all coverage values including 0%
  {
    function pointOnCircle(deg) {
      const a = (deg - 90) * Math.PI / 180;
      return { x: cx + r * Math.cos(a), y: cy + r * Math.sin(a) };
    }
    function pointOnCircleR(deg, radius) {
      const a = (deg - 90) * Math.PI / 180;
      return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
    }
    const tip = pointOnCircle(coverageDeg);
    const tickLength = bs * 0.20;          // tick length: 20% of bs per spec
    const innerR    = r - tickLength;
    const inner = pointOnCircleR(coverageDeg, innerR);

    // Tick line — stroke weight: 2.8% of bs, min 1.5px per spec
    const line = figma.createVector();
    await line.setVectorNetworkAsync({
      vertices: [
        { x: tip.x,   y: tip.y   },
        { x: inner.x, y: inner.y },
      ],
      segments: [{ start: 0, end: 1 }],
      regions: [],
    });
    line.strokes = [{ type: 'SOLID', color: { r: tc.r, g: tc.g, b: tc.b }, opacity: tc.a }];
    line.strokeWeight = Math.max(2, Math.ceil(bs * 0.028));
    line.strokeCap = 'ROUND';
    line.fills = [];
    frame.appendChild(line);

    // Tick dot at tip — diameter: 5% of bs per spec
    const tickDotR = bs * 0.025;
    const tickDot = figma.createEllipse();
    tickDot.resize(tickDotR * 2, tickDotR * 2);
    tickDot.x = tip.x - tickDotR; tickDot.y = tip.y - tickDotR;
    tickDot.fills = [{ type: 'SOLID', color: { r: tc.r, g: tc.g, b: tc.b }, opacity: tc.a }];
    tickDot.strokes = [];
    frame.appendChild(tickDot);
  }

  // Center content — numeric percentage + '%' unit, all proportional to bs.
  // resize(bs, node.height) sets a fixed width → Figma auto-sizes height.
  // Text y offsets use the original 14/88 ratio preserved at scale.
  const numFontSize = Math.round(bs * 0.28);  // 28% of bs per spec
  const pctFontSize = Math.round(bs * 0.14);  // 14% of bs per spec
  const textYOff    = bs * 0.159;             // 14/88 from original spec

  const numText = figma.createText();
  numText.fontSize = numFontSize;
  numText.fontName = { family: 'Inter', style: 'Bold' };
  numText.textAlignHorizontal = 'CENTER';
  numText.resize(bs, numText.height);
  numText.x = 0; numText.y = cy - textYOff;
  numText.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 }, opacity: 1.0 }];
  numText.characters = String(Math.round(coverage));
  frame.appendChild(numText);

  const pctText = figma.createText();
  pctText.fontSize = pctFontSize;
  pctText.fontName = { family: 'Inter', style: 'Regular' };
  pctText.textAlignHorizontal = 'CENTER';
  pctText.letterSpacing = { value: 6, unit: 'PERCENT' };
  pctText.resize(bs, pctText.height);
  pctText.x = 0; pctText.y = cy + textYOff;
  pctText.fills = [{ type: 'SOLID', color: { r: accentRgb.r, g: accentRgb.g, b: accentRgb.b }, opacity: tc.a }];
  pctText.characters = '%';
  frame.appendChild(pctText);

  if (deprecated > 0) {
    // Dot must be large enough to contain the number text.
    // Font is 8.5% of bs — dot diameter must be at least 1.4× the font size for padding.
    const depFontSize = Math.round(bs * 0.085);
    const depDotR = Math.ceil((depFontSize * 1.4) / 2);
    const depDot = figma.createEllipse();
    depDot.resize(depDotR * 2, depDotR * 2);
    depDot.x = bs * 0.83 - depDotR;
    depDot.y = bs * 0.083 - depDotR;
    depDot.fills = [{ type: 'SOLID', color: { r: tc.r, g: tc.g, b: tc.b }, opacity: 0.65 }];
    depDot.strokes = [];
    frame.appendChild(depDot);

    const depNum = figma.createText();
    depNum.fontSize = depFontSize;
    depNum.fontName = { family: 'Inter', style: 'Medium' };
    depNum.textAlignHorizontal = 'CENTER';
    depNum.resize(depDotR * 2, depNum.height);
    depNum.x = bs * 0.83 - depDotR;
    depNum.y = bs * 0.083 - depDotR + (depDotR - depNum.height / 2);
    depNum.fills = [{ type: 'SOLID', color: { r: 0.078, g: 0.078, b: 0.078 }, opacity: 1 }];
    depNum.characters = String(deprecated);
    frame.appendChild(depNum);
  }
}

async function buildBadgeNode(coverage, deprecated, settings, badgeSize) {
  const bs = badgeSize || 88; // fallback to original 88px if caller did not provide
  const frame = figma.createFrame();
  frame.name = 'canon-badge';
  frame.resize(bs, bs);
  frame.cornerRadius = Math.round(bs * 0.08); // 8% of bs per spec
  frame.fills = [{ type: 'SOLID', color: { r: 0.078, g: 0.078, b: 0.078 } }]; // #141414
  frame.clipsContent = true;
  await populateBadgeChildren(frame, coverage, deprecated, settings, bs);
  return frame;
}

function positionBadge(badge, coverFrame, position, margin) {
  const W = coverFrame.width;
  const H = coverFrame.height;
  const bW = badge.width;
  const bH = badge.height;

  const posMap = {
    'top-left':    { x: margin, y: margin },
    'top-center':  { x: (W - bW) / 2, y: margin },
    'top-right':   { x: W - bW - margin, y: margin },
    'mid-left':    { x: margin, y: (H - bH) / 2 },
    'center':      { x: (W - bW) / 2, y: (H - bH) / 2 },
    'mid-right':   { x: W - bW - margin, y: (H - bH) / 2 },
    'bot-left':    { x: margin, y: H - bH - margin },
    'bot-center':  { x: (W - bW) / 2, y: H - bH - margin },
    'bot-right':   { x: W - bW - margin, y: H - bH - margin },
  };

  const pos = posMap[position] || posMap['bot-right'];
  badge.x = pos.x;
  badge.y = pos.y;

  // Pin badge to its corner so it stays in place when the thumbnail frame is resized.
  const constraintMap = {
    'top-left':   { horizontal: 'MIN',    vertical: 'MIN'    },
    'top-center': { horizontal: 'CENTER', vertical: 'MIN'    },
    'top-right':  { horizontal: 'MAX',    vertical: 'MIN'    },
    'mid-left':   { horizontal: 'MIN',    vertical: 'CENTER' },
    'center':     { horizontal: 'CENTER', vertical: 'CENTER' },
    'mid-right':  { horizontal: 'MAX',    vertical: 'CENTER' },
    'bot-left':   { horizontal: 'MIN',    vertical: 'MAX'    },
    'bot-center': { horizontal: 'CENTER', vertical: 'MAX'    },
    'bot-right':  { horizontal: 'MAX',    vertical: 'MAX'    },
  };
  const c = constraintMap[position] || constraintMap['bot-right'];
  try { badge.constraints = { horizontal: c.horizontal, vertical: c.vertical }; } catch (e) {}
}

// ── Settings sync helpers ─────────────────────────────────────────────────────

// Add (or update) a framework mismatch indicator inside an annotation frame.
// The flag uses layoutPositioning='ABSOLUTE' so it overlays without disrupting
// the outer auto-layout. Fonts must already be loaded before calling this.
// Never call this to show a flag when meta is missing — only when meta.framework
// exists AND differs from the current setting.
function ensureFrameworkFlag(frame, oldFramework, accentHex) {
  // Remove any existing flag first so we don't double-up
  removeFrameworkFlag(frame);

  const accent = hexToRgbNorm(accentHex || '#F5A623');

  const flag = figma.createFrame();
  flag.name = 'canon-framework-flag';
  flag.layoutMode = 'HORIZONTAL';
  flag.primaryAxisSizingMode = 'AUTO';
  flag.counterAxisSizingMode = 'AUTO';
  flag.paddingTop = 5; flag.paddingBottom = 5;
  flag.paddingLeft = 10; flag.paddingRight = 10;
  flag.cornerRadius = 4;
  flag.fills = [{ type: 'SOLID', color: { r: accent.r, g: accent.g, b: accent.b }, opacity: 0.12 }];
  flag.strokes = [{ type: 'SOLID', color: { r: accent.r, g: accent.g, b: accent.b }, opacity: 0.35 }];
  flag.strokeWeight = 1;
  flag.strokeAlign = 'INSIDE';

  // Absolute positioning — sits in the top-right corner without displacing content
  try { flag.layoutPositioning = 'ABSOLUTE'; } catch (e) { /* older API — proceed */ }
  flag.x = frame.width - 8; // will be adjusted below after we know flag width
  flag.y = 8;

  const label = figma.createText();
  const frameworkLabel = oldFramework && oldFramework !== 'none' ? oldFramework : 'no framework';
  label.characters = '⚠ Generated under ' + frameworkLabel + ' · Re-suggest available';
  label.fontSize = 9;
  label.fontName = { family: 'Inter', style: 'Regular' };
  label.fills = [{ type: 'SOLID', color: { r: accent.r, g: accent.g, b: accent.b } }];
  label.textAutoResize = 'WIDTH_AND_HEIGHT';
  flag.appendChild(label);
  frame.appendChild(flag);

  // Right-align: reposition after appending so we know the flag's rendered width
  // (layoutPositioning='ABSOLUTE' nodes still participate in the frame's size calc)
  try {
    flag.x = frame.width - flag.width - 8;
  } catch (e) { /* ignore — best-effort positioning */ }
}

function removeFrameworkFlag(frame) {
  for (const child of [...frame.children]) {
    if (child.name === 'canon-framework-flag') {
      try { child.remove(); } catch (e) {}
    }
  }
}

// Move an existing annotation frame to match the new location setting.
// Moves the EXISTING node — never deletes or recreates — so all external references
// (connectors, other plugins, user bookmarks) remain intact. No duplicates possible.
async function moveAnnotationFrame(frame, master, settings) {
  const targetLoc = settings.loc || 'adjacent';

  if (targetLoc === 'adjacent') {
    const targetPage = findPageForNode(master);
    if (!targetPage) return;
    const ref = resolvePlacementRef(master);
    const sectionName = deriveSectionName(master);
    const section = await findOrCreateSectionContainer(targetPage, sectionName, targetPage.name);
    const hasRow = section.children.some(c => c.type === 'FRAME' && c.name === 'canon-row');
    if (!hasRow) {
      placeFrameAdjacent(section, ref);
    }
    getAvailableSectionRow(section).appendChild(frame);
  } else {
    const sectionName = deriveSectionName(master);
    var srcPage = findPageForNode(master);
    var srcPageName = srcPage ? srcPage.name : '';
    let canonPage = figma.root.children.find(p => p.name === '_canon');
    if (!canonPage || canonPage.type !== 'PAGE') {
      canonPage = figma.createPage();
      canonPage.name = '_canon';
    }
    if (figma.currentPage !== canonPage) {
      await figma.setCurrentPageAsync(canonPage);
    }
    const section = await findOrCreateSectionContainer(canonPage, sectionName, srcPageName);
    getAvailableSectionRow(section).appendChild(frame);
    arrangeSectionsHorizontally(canonPage);
  }
}

// ── Settings sync orchestrator ────────────────────────────────────────────────
//
// Detects drift between per-frame metadata (stored when each frame was written)
// and the current global settings. Applies setting-specific sync behaviors:
//
//   Setting 1 (framework) — adds/removes visual flag; never rewrites content
//   Setting 2 (theme)     — rebuilds visual shell; content is always read from
//                           readCanon(master), so human edits are fully preserved
//   Setting 3 (loc)       — moves existing node; never deletes or recreates
//   Setting 4 (conv)      — collects rename proposals; never auto-applies
//
// CONSTRAINT: Only runs on plugin open (INIT) and user-triggered rescan.
// NEVER registers or uses figma.on('documentchange').
//
// Returns: { pendingRenames: [{frameId, currentName, proposedName}] }
async function syncSettings(settings) {
  if (!settings) settings = readSettings();

  const scan = readScanCache();
  if (!scan || !scan.items) return { pendingRenames: [] };

  const documented = scan.items.filter(function(i) { return i.doc; });
  if (documented.length === 0) return { pendingRenames: [] };

  // If no sync-relevant settings have changed since the last successful sync,
  // skip the full traversal — nothing will be updated and no renames will be found.
  if (settingsMatchLastSync(settings)) {
    return { pendingRenames: [] };
  }

  // Pre-scan: snapshot is missing (fresh install / Reset All) but frames may already
  // match current settings. Walk each documented frame using only getNodeByIdAsync +
  // readFrameMeta — no font loading, no rebuilds. If no frame has drift, write the
  // snapshot and return immediately.
  var _preScanDrift = false;
  for (const _psItem of documented) {
    let _psMaster;
    try { _psMaster = await figma.getNodeByIdAsync(_psItem.id); } catch (e) { continue; }
    if (!_psMaster) continue;

    const _psData = readCanon(_psMaster);
    if (!_psData.fid) continue;

    let _psFrame;
    try { _psFrame = await figma.getNodeByIdAsync(_psData.fid); } catch (e) { continue; }
    if (!_psFrame || _psFrame.type !== 'FRAME') continue;

    const _psMeta = readFrameMeta(_psFrame);
    const _psHasMeta = (_psMeta.theme !== undefined || _psMeta.framework !== undefined ||
                        _psMeta.loc !== undefined   || _psMeta.conv !== undefined ||
                        _psMeta.accent !== undefined);

    // No meta at all → pre-meta frame that needs a full visual rebuild.
    if (!_psHasMeta) { _preScanDrift = true; break; }

    // Partial meta: framework key missing. The full loop's else-if branch may call
    // ensureFrameworkFlag on an existing flag child. We cannot detect that without
    // reading children, so conservatively treat as drift.
    if (_psMeta.framework === undefined) { _preScanDrift = true; break; }

    // Mirror the full loop's drift checks exactly.
    const _psStoredAccent  = _psMeta.accent !== undefined ? _psMeta.accent : '#F5A623';
    const _psThemeChanged     = _psMeta.theme     !== undefined && _psMeta.theme     !== (settings.theme     || 'dark');
    const _psAccentChanged    = _psStoredAccent   !== (settings.accent    || '#F5A623');
    const _psConvChanged      = _psMeta.conv      !== undefined && _psMeta.conv      !== (settings.conv      || 'slash');
    const _psLocChanged       = _psMeta.loc       !== undefined && _psMeta.loc       !== (settings.loc       || 'adjacent');
    const _psFrameworkChanged = _psMeta.framework !== undefined && _psMeta.framework !== (settings.framework || 'none');

    if (_psThemeChanged || _psAccentChanged || _psConvChanged || _psLocChanged || _psFrameworkChanged) {
      _preScanDrift = true; break;
    }
  }

  if (!_preScanDrift) {
    try { writeLastSyncSettings(settings); } catch (e) { /* viewer seat */ }
    return { pendingRenames: [] };
  }

  const pendingRenames = [];
  const currentAccent = settings.accent || '#F5A623';

  // Pre-load fonts once — required for both style rebuilds and framework flag text
  await loadCanonFonts();

  for (const item of documented) {
    // Resolve master component — skip if inaccessible (page not loaded, deleted, etc.)
    let master;
    try { master = await figma.getNodeByIdAsync(item.id); } catch (e) { continue; }
    if (!master) continue;

    const data = readCanon(master);
    if (!data.fid) continue; // component has no annotation frame

    // Resolve annotation frame
    let frame;
    try { frame = await figma.getNodeByIdAsync(data.fid); } catch (e) { continue; }
    if (!frame || frame.type !== 'FRAME') continue;

    // Read per-frame metadata — gracefully handle missing or malformed data.
    const meta = readFrameMeta(frame);
    const hasMeta = (meta.theme !== undefined || meta.framework !== undefined ||
                     meta.loc !== undefined || meta.conv !== undefined ||
                     meta.accent !== undefined);

    // Capture existing framework flag BEFORE any rebuild wipes frame children.
    // Used by both the no-meta path and the framework flag block below.
    const _existingFlagChild = frame.children.find(function(c) { return c.name === 'canon-framework-flag'; });
    const _existingFlagLabel = _existingFlagChild
      ? ((_existingFlagChild.children[0] && _existingFlagChild.children[0].characters) || null)
      : null;

    if (!hasMeta) {
      // Pre-meta frame (placed before meta feature existed): treat all settings as
      // changed, run a full visual rebuild, then bootstrap meta from current settings
      // so future syncs can detect drift correctly.
      await updateAnnotationFrame(frame, master);
      // Restore any framework flag that survived before the rebuild.
      if (_existingFlagLabel !== null) {
        const _P = '⚠ Generated under '; const _S = ' · Re-suggest available';
        if (_existingFlagLabel.startsWith(_P) && _existingFlagLabel.endsWith(_S)) {
          ensureFrameworkFlag(frame, _existingFlagLabel.slice(_P.length, _existingFlagLabel.length - _S.length), currentAccent);
        }
      }
      writeFrameMeta(frame, currentFrameMeta(settings));
      continue;
    }

    let metaUpdated = false;
    const appliedMeta = Object.assign({}, meta);

    // ── Setting 2: Annotation style (theme) + conv display ──────────────────
    // Rebuild visual shell when theme or naming convention changes. Content is safe —
    // readCanon(master) is the source of truth for all text fields.
    // Conv change updates the header component name text (displayName transformation).
    const themeChanged  = meta.theme  !== undefined && meta.theme  !== (settings.theme  || 'dark');
    const storedAccent  = meta.accent !== undefined ? meta.accent : '#F5A623';
    const accentChanged = storedAccent !== (settings.accent || '#F5A623');
    const convChanged   = meta.conv   !== undefined && meta.conv   !== (settings.conv   || 'slash');
    if (themeChanged || accentChanged || convChanged) {
      await updateAnnotationFrame(frame, master);
      if (themeChanged)  appliedMeta.theme  = settings.theme  || 'dark';
      if (accentChanged) appliedMeta.accent = settings.accent || '#F5A623';
      // Update conv in meta so next sync doesn't re-rebuild the header.
      // The layer NAME rename is still proposed via pendingRenames below.
      if (convChanged) appliedMeta.conv = settings.conv || 'slash';
      metaUpdated = true;
    }

    // ── Setting 1: Framework flag ────────────────────────────────────────────
    // Must run AFTER any style rebuild because updateAnnotationFrame clears all
    // children (which would wipe an existing flag). Add/remove after rebuild.
    if (meta.framework !== undefined && meta.framework !== (settings.framework || 'none')) {
      ensureFrameworkFlag(frame, meta.framework, currentAccent);
      // Do NOT update appliedMeta.framework — flag persists until user re-annotates.
      // The meta.framework is only updated when writeFrameMeta is called from
      // handlePlaceFrame with current settings.
    } else if (meta.framework === undefined && _existingFlagLabel !== null) {
      // meta.framework not tracked (partial meta), but a flag was present before the
      // rebuild — restore it by parsing the old framework from the label text.
      const _P = '⚠ Generated under '; const _S = ' · Re-suggest available';
      if (_existingFlagLabel.startsWith(_P) && _existingFlagLabel.endsWith(_S)) {
        ensureFrameworkFlag(frame, _existingFlagLabel.slice(_P.length, _existingFlagLabel.length - _S.length), currentAccent);
      } else {
        removeFrameworkFlag(frame); // Malformed label — safe fallback
      }
    } else {
      // No mismatch — remove any leftover flag (e.g. user re-annotated but flag node
      // wasn't cleaned up due to a crash or external edit)
      removeFrameworkFlag(frame);
    }

    // ── Setting 3: Annotation location ──────────────────────────────────────
    // Move the existing node. No delete, no recreate, no duplicates.
    if (meta.loc !== undefined && meta.loc !== (settings.loc || 'adjacent')) {
      await moveAnnotationFrame(frame, master, settings);
      appliedMeta.loc = settings.loc || 'adjacent';
      metaUpdated = true;
    }

    // ── Setting 4: Naming convention — collect only, do not apply ───────────
    // Surfaced to UI as pendingRenames so user can review before Canon touches the
    // layer panel. Applied only on explicit APPLY_RENAMES message.
    // Uses displayName so the proposed layer name matches the active convention.
    if (convChanged) {
      const expectedName = '◆ canon · ' + displayName(master.name, settings);
      if (frame.name !== expectedName) {
        pendingRenames.push({
          frameId: frame.id,
          currentName: frame.name,
          proposedName: expectedName,
        });
      }
      // appliedMeta.conv was already updated in the rebuild block above.
    }

    // Persist applied meta changes (only theme and loc may have changed here)
    if (metaUpdated) {
      writeFrameMeta(frame, appliedMeta);
    }
  }

  try { writeLastSyncSettings(settings); } catch (e) { /* viewer seat — root pluginData is read-only */ }
  return { pendingRenames };
}

// Apply user-confirmed renames to annotation frames.
// Called only after the user has reviewed the rename preview in the UI and confirmed.
// Updates meta.conv on each renamed frame so the next sync won't propose it again.
async function handleApplyRenames(msg) {
  const renames = msg.renames || []; // [{frameId, proposedName}, ...]
  if (renames.length === 0) {
    figma.ui.postMessage({ type: 'RENAMES_APPLIED', count: 0 });
    return;
  }

  const settings = readSettings();
  let applied = 0;

  for (const rename of renames) {
    if (!rename.frameId || !rename.proposedName) continue;

    let frame;
    try { frame = await figma.getNodeByIdAsync(rename.frameId); } catch (e) { continue; }
    if (!frame || frame.type !== 'FRAME') continue;

    frame.name = rename.proposedName;

    // Update meta.conv so this frame is not proposed again on the next sync
    const meta = readFrameMeta(frame);
    writeFrameMeta(frame, Object.assign({}, meta, { conv: settings.conv || 'slash' }));
    applied++;
  }

  if (applied > 0) figma.commitUndo();
  figma.ui.postMessage({ type: 'RENAMES_APPLIED', count: applied });
}

async function handleSelectUndocumented(msg) {
  var ids = msg.ids || [];
  if (ids.length === 0) return;
  var nodes = [];
  for (var i = 0; i < ids.length; i++) {
    try {
      var node = await figma.getNodeByIdAsync(ids[i]);
      if (node && findPageForNode(node) === figma.currentPage) {
        nodes.push(node);
      }
    } catch (e) {}
  }
  if (nodes.length > 0) {
    figma.currentPage.selection = nodes;
    figma.viewport.scrollAndZoomIntoView(nodes);
  }
  figma.ui.postMessage({ type: 'UNDOCUMENTED_SELECTED', count: nodes.length });
}

// ── Badge sync helpers ────────────────────────────────────────────────────────

// Remove every canon-badge frame from the entire document.
// Called when badges are toggled off in settings.
async function removeAllPageBadges() {
  try {
    const badges = figma.root.findAll(
      n => n.type === 'FRAME' && n.name === 'canon-badge'
    );
    for (const b of badges) {
      try { b.remove(); } catch (e) { /* already removed */ }
    }
  } catch (e) { /* document traversal failed — ignore */ }
  // Note: we intentionally do NOT clear 'pbid' from component canon blobs.
  // This lets syncPageBadges recreate badges when re-enabled without a full re-annotate.
}

// Sync all page badges for documented components.
// Runs on: plugin open (INIT) and explicit rescan. NEVER on document change listener.
// Checks three conditions per component:
//   1. pbid is stale (node gone) → recreate badge
//   2. component has moved since badge was placed → reposition badge
//   3. accent color in settings changed vs pbAccent stored per-component → recreate badge
async function syncPageBadges(settings) {
  if (!settings) settings = readSettings();
  // Hard stop: if badges are globally disabled, nothing to sync
  if (settings.badgesEnabled === false) return;

  // Skip the full per-component traversal if nothing badge-relevant has changed
  // since the last successful sync. Identical pattern to settingsMatchLastSync.
  if (badgeSyncSettingsMatch(settings)) return;

  const scan = readScanCache();
  if (!scan || !scan.items) return;

  // Only sync documented components (those with annotation frames placed)
  const documented = scan.items.filter(function(i) { return i.doc; });
  if (documented.length === 0) return;

  const currentAccent = settings.accent || '#F5A623';

  for (const item of documented) {
    let node;
    try { node = await figma.getNodeByIdAsync(item.id); } catch (e) { continue; }
    if (!node) continue; // component deleted from file

    const data = readCanon(node);
    // If this component never had a page badge, skip — placePageBadge creates it on
    // the next annotation. We do not speculatively create badges during sync.
    if (!data.pbid) continue;

    let badge;
    try { badge = await figma.getNodeByIdAsync(data.pbid); } catch (e) { badge = null; }

    if (!badge) {
      // Badge node was deleted or became stale → recreate inside Thumbnail/component
      await placePageBadge(node, settings);
      continue;
    }

    // Check if accent color changed since badge was last placed → rebuild with new color
    const storedAccent = data.pbAccent || '#F5A623';
    if (storedAccent !== currentAccent) {
      await placePageBadge(node, settings);
    }
  }

  figma.commitUndo();
  writeLastBadgeSyncSettings(settings);
}

async function refreshBadgeIfExists() {
  const settings = readSettings();
  if (settings.badgesEnabled === false) return;

  await loadCanonFonts();
  const coverage = await computeCoverage();
  const deprecated = await computeDeprecatedCount();
  const pos = (settings.badge && settings.badge.pos) || 'bot-right';
  const margin = (settings.badge && settings.badge.margin) || 32;

  if (settings.badge && settings.badge.nodeId) {
    const badge = await figma.getNodeByIdAsync(settings.badge.nodeId);

    if (!badge) {
      // Stale reference: badge node was deleted or Figma regenerated the thumbnail.
      // Attempt to re-find the cover frame and re-place, rather than silently clearing.
      const coverFrame = await findCoverFrame();
      if (coverFrame) {
        const newBadgeSize = computeBadgeSize(coverFrame);
        const newBadge = await buildBadgeNode(coverage, deprecated, settings, newBadgeSize);
        coverFrame.appendChild(newBadge);
        positionBadge(newBadge, coverFrame, pos, margin);
        writeSettings({ badge: { pos, margin, nodeId: newBadge.id } });
      } else {
        // No cover frame available either — clear nodeId, preserve position prefs
        writeSettings({ badge: { pos, margin } });
      }
      return;
    }

    // Badge exists — verify parent is still a valid FRAME (stale thumbnail node from regen)
    if (!badge.parent || badge.parent.type !== 'FRAME') {
      // Parent gone (thumbnail frame was regenerated); try cover frame fallback
      try { badge.remove(); } catch (e) {}
      const coverFrame = await findCoverFrame();
      if (coverFrame) {
        const newBadgeSize = computeBadgeSize(coverFrame);
        const newBadge = await buildBadgeNode(coverage, deprecated, settings, newBadgeSize);
        coverFrame.appendChild(newBadge);
        positionBadge(newBadge, coverFrame, pos, margin);
        writeSettings({ badge: { pos, margin, nodeId: newBadge.id } });
      } else {
        writeSettings({ badge: { pos, margin } });
      }
      return;
    }

    // Normal refresh: rebuild badge in-place with current coverage + accent
    const parent = badge.parent;
    const newBadgeSize = computeBadgeSize(parent);
    badge.remove();
    const newBadge = await buildBadgeNode(coverage, deprecated, settings, newBadgeSize);
    parent.appendChild(newBadge);
    positionBadge(newBadge, parent, pos, margin);
    writeSettings({ badge: { pos, margin, nodeId: newBadge.id } });
  } else {
    // No stored badge — nothing to refresh
  }
}

// Redraw the existing canon-badge node in place without deleting or recreating it.
// Called from the four explicit sync triggers (place on canvas, plugin open, rescan, status change).
// If no badge exists (nodeId absent or node deleted), returns silently — never auto-creates.
// Coverage is read from component node pluginData exclusively, never from scan cache.
// Badge size is recalculated from the parent Thumbnail frame — handles resized thumbnails.
async function redrawBadgeInPlace() {
  const settings = readSettings();
  if (settings.badgesEnabled === false) return;
  if (!settings.badge || !settings.badge.nodeId) return;

  let badge;
  try { badge = await figma.getNodeByIdAsync(settings.badge.nodeId); } catch (e) { return; }
  if (!badge) return; // Badge was deleted — skip silently, do not recreate.

  // Parent must be a FRAME (the thumbnail) — needed to compute badge size.
  const parentFrame = badge.parent;
  if (!parentFrame || parentFrame.type !== 'FRAME') return;

  // Compute new badge size from current thumbnail dimensions.
  const newBadgeSize = computeBadgeSize(parentFrame);

  // Compare stored coverage + size — skip repaint only if both are unchanged.
  // Read coverage and deprecated from cache (written by write sites after user actions).
  // If cache is missing (first run after upgrade or Reset All), compute fresh and prime it.
  var _covCache = readCoverageCache();
  var newCoverage, deprecated;
  if (_covCache !== null) {
    newCoverage = _covCache.coverage;
    deprecated  = _covCache.deprecated;
  } else {
    // Cache unprimed — compute once from scratch, write for all subsequent opens.
    var _cs = await _computeAllCoverageStats();
    newCoverage = _cs.coverage;
    deprecated  = _cs.deprecated;
    writeCoverageCache(_cs.coverage, _cs.deprecated, _cs.total);
  }
  const storedCoverageStr = badge.getPluginData('canon-badge-coverage');
  const storedSizeStr     = badge.getPluginData('canon-badge-size');
  const storedCoverage = storedCoverageStr !== '' && storedCoverageStr !== null ? parseInt(storedCoverageStr, 10) : -1;
  const storedSize     = storedSizeStr     !== '' && storedSizeStr     !== null ? parseFloat(storedSizeStr)      : -1;
  const storedAccent   = badge.getPluginData('canon-badge-accent') || '';
  const currentAccent  = settings.accent || '#F5A623';
  if (storedCoverage === newCoverage && Math.abs(storedSize - newBadgeSize) < 0.5 && storedAccent === currentAccent) return;

  await loadCanonFonts();

  // Resize badge frame and update corner radius in place — node ID never changes.
  badge.resize(newBadgeSize, newBadgeSize);
  badge.cornerRadius = Math.round(newBadgeSize * 0.08);

  // Repopulate all child visuals with new proportional dimensions.
  await populateBadgeChildren(badge, newCoverage, deprecated, settings, newBadgeSize);

  // Reposition within thumbnail using stored corner + margin prefs.
  const pos    = (settings.badge && settings.badge.pos)    || 'bot-right';
  const margin = (settings.badge && settings.badge.margin) || 32;
  positionBadge(badge, parentFrame, pos, margin);

  // Persist new coverage + size for next comparison.
  badge.setPluginData('canon-badge-coverage', String(newCoverage));
  badge.setPluginData('canon-badge-size',     String(newBadgeSize));
  badge.setPluginData('canon-badge-accent',   currentAccent);

  figma.commitUndo();
}

// ── Phase 14: Export ──────────────────────────────────────────────────────────

// ── Export helpers ────────────────────────────────────────────────────────────

// A component is "documented" if it has at least one non-empty doc field.
// Reads from pluginData only — never from annotation frame nodes.
function isDocumented(data) {
  return ['wtu', 'wntu', 'vg', 'sl', 'a11y', 'rel', 'con', 'tok', 'designRationale', 'designPrinciples', 'evolutionNotes'].some(function(k) {
    var v = data[k];
    if (!v) return false;
    if (Array.isArray(v)) return v.length > 0;
    return typeof v === 'string' && v.trim().length > 0;
  });
}

// Slug used as the markdown filename: full name, lowercased, non-alnum → hyphen.
function markdownFilename(node) {
  var full = node.name;
  if (node.parent && node.parent.type === 'COMPONENT_SET') {
    full = node.parent.name + '/' + node.name;
  }
  return full.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/, '') + '.md';
}

async function handleExport(msg) {
  const format = msg.format;

  if (!readHasDocumented()) {
    figma.ui.postMessage({ type: 'EXPORT_EMPTY' });
    return;
  }

  const settings = readSettings();

  // Find every COMPONENT node in the file — reads pluginData directly, never annotation frames.
  try { await figma.loadAllPagesAsync(); } catch (e) {}

  let allComponents = [];
  try {
    allComponents = figma.root.findAll(n => n.type === 'COMPONENT');
  } catch (e) { allComponents = []; }

  // Keep only documented components (at least one non-empty doc field).
  const documented = [];
  for (const node of allComponents) {
    let data = {};
    try {
      const raw = node.getPluginData('canon');
      data = raw ? JSON.parse(raw) : {};
    } catch (e) {}
    if (isDocumented(data)) documented.push({ node, data });
  }

  if (documented.length === 0) {
    figma.ui.postMessage({ type: 'EXPORT_EMPTY' });
    return;
  }

  var totalCount = allComponents.length;
  const dateStr = new Date().toISOString().substring(0, 10);

  var pageTotals = {};
  for (var pti = 0; pti < allComponents.length; pti++) {
    var ptPage = findPageForNode(allComponents[pti]);
    var ptName = ptPage ? ptPage.name : 'Unknown';
    pageTotals[ptName] = (pageTotals[ptName] || 0) + 1;
  }

  var pageDocumented = {};
  for (var pdi = 0; pdi < documented.length; pdi++) {
    var pdPage = findPageForNode(documented[pdi].node);
    var pdName = pdPage ? pdPage.name : 'Unknown';
    pageDocumented[pdName] = (pageDocumented[pdName] || 0) + 1;
  }

  if (format === 'json') {
    const components = documented.map(function(e) {
      var pg = findPageForNode(e.node);
      var pgName = pg ? pg.name : 'Unknown';
      var secName = deriveSectionName(e.node);
      return buildJsonEntry(e.node, e.data, settings, pgName, secName);
    });
    var foundationsGroups = buildFoundationsExport();
    const output = {
      canon: {
        version: '1.0',
        exportedAt: new Date().toISOString(),
        file: {
          name: figma.root.name,
          key: figma.fileKey || '',
        },
        components,
        foundations: foundationsGroups,
      },
    };
    figma.ui.postMessage({
      type: 'EXPORT_DATA',
      format: 'json',
      content: JSON.stringify(output, null, 2),
      filename: 'canon-export-' + dateStr + '.json',
    });
  } else if (format === 'html') {
    var htmlComponents = documented.map(function(e) {
      var pg = findPageForNode(e.node);
      var pgName = pg ? pg.name : 'Unknown';
      var secName = deriveSectionName(e.node);
      return buildJsonEntry(e.node, e.data, settings, pgName, secName);
    });
    var htmlFoundations = buildFoundationsExport();
    figma.ui.postMessage({
      type: 'EXPORT_DATA',
      format: 'html',
      data: {
        file: {
          name: figma.root.name,
          key: figma.fileKey || '',
        },
        exportedAt: new Date().toISOString(),
        coverage: {
          documented: documented.length,
          total: totalCount,
          percent: totalCount > 0 ? Math.round((documented.length / totalCount) * 100) : 0,
        },
        pageCoverage: pageTotals,
        pageDocumented: pageDocumented,
        theme: {
          style: settings.theme || 'dark',
          accent: settings.accent || '#F5A623',
        },
        framework: settings.framework || 'none',
        convention: settings.conv || 'slash',
        components: htmlComponents,
        foundations: htmlFoundations,
      },
      filename: 'canon-docs-' + dateStr + '.html',
    });
  } else if (format === 'agent') {
    if (documented.length === 0) {
      figma.ui.postMessage({ type: 'EXPORT_EMPTY' });
      return;
    }
    var agentContent = buildAgentExport();
    if (!agentContent) {
      figma.ui.postMessage({ type: 'EXPORT_EMPTY' });
      return;
    }
    var agentDateStr = new Date().toISOString().substring(0, 10);
    figma.ui.postMessage({
      type: 'EXPORT_DATA',
      format: 'agent',
      content: agentContent,
      zipName: 'canon-agent-export-' + agentDateStr + '.zip',
    });
  } else {
    // Markdown: one file per component, bundled as a zip by the UI.
    const files = documented.map(function(e) {
      return { name: markdownFilename(e.node), content: buildMarkdownEntry(e.node, e.data, settings) };
    });
    var fdnGroups = buildFoundationsExport();
    var fdnMd = buildFoundationsMarkdown(fdnGroups);
    if (fdnMd) {
      files.push({ name: 'foundations.md', content: fdnMd });
    }
    figma.ui.postMessage({
      type: 'EXPORT_DATA',
      format: 'markdown',
      files,
      zipName: 'canon-export-' + dateStr + '.zip',
    });
  }
}

function buildJsonEntry(node, data, settings, pageName, sectionName) {
  const statusLabels  = { draft: 'Draft', review: 'In Review', ready: 'Ready for Handoff', deprecated: 'Deprecated' };
  const fwLabels      = { material: 'Material (Google)', carbon: 'Carbon (IBM)', fluent: 'Fluent (Microsoft)', hig: 'HIG (Apple)' };
  const convLabels    = { slash: 'Slash', dot: 'Dot', dash: 'Dash', camel: 'Camel' };

  var componentKey = '';
  try { componentKey = node.key || ''; } catch (e) {}

  var fullName = node.name;
  var displayName = node.name;
  if (node.parent && node.parent.type === 'COMPONENT_SET') {
    fullName    = node.parent.name + '/' + node.name;
    displayName = node.parent.name;
  }

  // rel is stored as a free-text string — split into array for structured JSON.
  var relArray = [];
  if (Array.isArray(data.rel))       relArray = data.rel;
  else if (typeof data.rel === 'string' && data.rel.trim()) {
    relArray = data.rel.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
  }

  return {
    id:                node.id,
    key:               componentKey,
    name:              fullName,
    displayName:       displayName,
    pageName:          pageName || 'Unknown',
    sectionName:       sectionName || 'Other',
    lastDocumented:    data.ld ? new Date(data.ld).toISOString() : null,
    status:            statusLabels[data.s] || null,
    framework:         fwLabels[settings.framework] || null,
    namingConvention:  convLabels[settings.conv] || null,
    documentation: {
      designRationale:       data.designRationale  || '',
      whenToUse:             data.wtu  || '',
      whenNotToUse:          data.wntu || '',
      variantDecisionGuide:  data.vg   || '',
      designPrinciples:      data.designPrinciples || '',
      accessibilityNotes:    data.a11y || '',
      contributionNotes:     data.con  || '',
      evolutionNotes:        data.evolutionNotes   || '',
      relatedComponents:     relArray,
      tokensUsed:            Array.isArray(data.tok) ? data.tok : (data.tok ? [data.tok] : []),
    },
  };
}

function buildMarkdownEntry(node, data, settings) {
  const statusLabels = { draft: 'Draft', review: 'In Review', ready: 'Ready for Handoff', deprecated: 'Deprecated' };
  const fwLabels     = { material: 'Material (Google)', carbon: 'Carbon (IBM)', fluent: 'Fluent (Microsoft)', hig: 'HIG (Apple)' };

  var componentKey = '';
  try { componentKey = node.key || ''; } catch (e) {}

  var fullName = node.name;
  var h1Name   = node.name;
  if (node.parent && node.parent.type === 'COMPONENT_SET') {
    fullName = node.parent.name + '/' + node.name;
    h1Name   = node.parent.name;
  }

  var dateStr    = data.ld ? new Date(data.ld).toISOString().substring(0, 10) : 'null';
  var statusStr  = statusLabels[data.s] || 'Draft';
  var fwStr      = fwLabels[settings.framework] || 'null';

  var lines = [
    '---',
    'id: ' + node.id,
    'key: ' + componentKey,
    'name: ' + fullName,
    'status: ' + statusStr,
    'lastDocumented: ' + dateStr,
    'framework: ' + fwStr,
    '---',
    '',
    '# ' + h1Name,
    '',
  ];

  function addSection(heading, value) {
    if (!value) return;
    var str = Array.isArray(value) ? value.join('\n') : value;
    if (!str.trim()) return;
    lines.push('## ' + heading);
    lines.push(str);
    lines.push('');
  }

  addSection('Design Rationale',          data.designRationale);
  addSection('When to Use',               data.wtu);
  addSection('When Not to Use',           data.wntu);
  addSection('Variant Decision Guide',    data.vg);
  addSection('Design Principles Applied', data.designPrinciples);
  addSection('Accessibility Notes',       data.a11y);
  addSection('Contribution Notes',        data.con);
  addSection('Evolution Notes',           data.evolutionNotes);
  addSection('Related Components',        data.rel);

  if (data.tok && (Array.isArray(data.tok) ? data.tok.length : data.tok.trim())) {
    var toks = Array.isArray(data.tok) ? data.tok : [data.tok];
    lines.push('## Tokens Used');
    toks.forEach(function(t) { lines.push(t); });
    lines.push('');
  }

  return lines.join('\n');
}

function buildFoundationsExport() {
  var raw = figma.root.getPluginData('canonFoundations');
  var docs = {};
  if (raw) { try { docs = JSON.parse(raw); } catch (e) {} }
  var groups = [];
  var keys = Object.keys(docs);
  for (var ki = 0; ki < keys.length; ki++) {
    var key = keys[ki];
    var parts = key.split(':');
    if (parts.length < 2) continue;
    var type = parts[0];
    var prefix = parts.slice(1).join(':');
    var fields = docs[key] || {};
    if (!fields.desc && !fields.usage && !fields.donts) continue;
    groups.push({
      key: key,
      type: type,
      prefix: prefix,
      description: fields.desc || '',
      usageNotes: fields.usage || '',
      donts: fields.donts || '',
    });
  }
  groups.sort(function(a, b) {
    var ap = a.prefix.toLowerCase();
    var bp = b.prefix.toLowerCase();
    if (ap !== bp) return ap < bp ? -1 : 1;
    return a.type < b.type ? -1 : 1;
  });
  return groups;
}

function buildFoundationsMarkdown(groups) {
  if (!groups || groups.length === 0) return null;
  var lines = [
    '---',
    'type: foundations',
    'exportedAt: ' + new Date().toISOString(),
    '---',
    '',
    '# Foundations',
    '',
  ];
  for (var gi = 0; gi < groups.length; gi++) {
    var g = groups[gi];
    lines.push('## ' + g.prefix + ' (' + g.type + ')');
    lines.push('');
    if (g.description) { lines.push('### Description'); lines.push(g.description); lines.push(''); }
    if (g.usageNotes)  { lines.push('### Usage Notes'); lines.push(g.usageNotes);  lines.push(''); }
    if (g.donts)       { lines.push('### Do / Don\'t'); lines.push(g.donts);        lines.push(''); }
  }
  return lines.join('\n');
}

function buildAgentExport() {
  var settings     = readSettings();
  var fwLabels     = { material: 'Material (Google)', carbon: 'Carbon (IBM)', fluent: 'Fluent (Microsoft)', hig: 'HIG (Apple)' };
  var convLabels   = { slash: 'Slash', dot: 'Dot', dash: 'Dash', camel: 'Camel' };
  var statusLabels = { draft: 'Draft', review: 'In Review', ready: 'Ready for Handoff', deprecated: 'Deprecated' };
  var frameworkLabel = fwLabels[settings.framework] || 'None';
  var convLabel      = convLabels[settings.conv] || settings.conv || 'Slash';

  // Collect every COMPONENT node in the file
  var allComponents = [];
  try { allComponents = figma.root.findAll(function(n) { return n.type === 'COMPONENT'; }); } catch (e) {}
  var totalCount = allComponents.length;

  // Partition into documented / undocumented
  var documented = [];
  for (var _ai = 0; _ai < allComponents.length; _ai++) {
    var _an = allComponents[_ai];
    var _ad = {};
    try { var _ar = _an.getPluginData('canon'); _ad = _ar ? JSON.parse(_ar) : {}; } catch (e) {}
    if (isDocumented(_ad)) documented.push({ node: _an, data: _ad });
  }
  var documentedCount = documented.length;

  // ── Header block ──────────────────────────────────────────────────────────
  var dateStr = new Date().toISOString().substring(0, 10);
  var lines = [
    '# ' + figma.root.name + ' \u2014 Design System Guidelines',
    '> Generated by canon on ' + dateStr + '. Use this file to understand',
    '> when and how to use each component in this design system correctly.',
    '',
    '## System',
    '- Framework: ' + frameworkLabel,
    '- Naming convention: ' + convLabel,
    '- Documented components: ' + documentedCount + ' of ' + totalCount,
    '',
  ];

  // ── Foundations section ───────────────────────────────────────────────────
  // Skip description (internal). Skip groups with neither usageNotes nor donts.
  var fdnGroups = buildFoundationsExport();
  for (var _fi = 0; _fi < fdnGroups.length; _fi++) {
    var _fg = fdnGroups[_fi];
    if (!_fg.usageNotes && !_fg.donts) continue;
    lines.push('## Foundations \u2014 ' + _fg.prefix + ' (' + _fg.type + ')');
    lines.push('');
    if (_fg.usageNotes) {
      lines.push('### Usage');
      lines.push(_fg.usageNotes);
      lines.push('');
    }
    if (_fg.donts) {
      lines.push('### Do / Don\'t');
      lines.push(_fg.donts);
      lines.push('');
    }
  }

  // ── Graceful empty state ──────────────────────────────────────────────────
  if (documented.length === 0) {
    lines.push('## Components');
    lines.push('');
    lines.push('No components have been documented yet.');
    lines.push('');
    return lines.join('\n');
  }

  // ── Set totals map ────────────────────────────────────────────────────────
  // Key: COMPONENT_SET node id for variants; COMPONENT node id for standalones.
  var setTotals = {};
  for (var _sti = 0; _sti < allComponents.length; _sti++) {
    var _stn = allComponents[_sti];
    var _stk = (_stn.parent && _stn.parent.type === 'COMPONENT_SET') ? _stn.parent.id : _stn.id;
    setTotals[_stk] = (setTotals[_stk] || 0) + 1;
  }

  // ── Group documented: page → set (insertion order preserved via order arrays) ──
  var pageOrder = [];
  var pageMap   = {}; // pageName -> { setOrder: string[], setMap: { setKey: { setName, status, entries } } }

  for (var _di = 0; _di < documented.length; _di++) {
    var _de    = documented[_di];
    var _dpage = findPageForNode(_de.node);
    var _dpn   = _dpage ? _dpage.name : 'Unknown';
    var _dsk   = (_de.node.parent && _de.node.parent.type === 'COMPONENT_SET') ? _de.node.parent.id   : _de.node.id;
    var _dsn   = (_de.node.parent && _de.node.parent.type === 'COMPONENT_SET') ? _de.node.parent.name : _de.node.name;
    var _dst   = statusLabels[_de.data.s] || 'Draft';

    if (!pageMap[_dpn]) {
      pageMap[_dpn] = { setOrder: [], setMap: {} };
      pageOrder.push(_dpn);
    }
    if (!pageMap[_dpn].setMap[_dsk]) {
      pageMap[_dpn].setMap[_dsk] = { setName: _dsn, status: _dst, entries: [] };
      pageMap[_dpn].setOrder.push(_dsk);
    }
    pageMap[_dpn].setMap[_dsk].entries.push({ node: _de.node, data: _de.data });
  }

  // ── Render components ─────────────────────────────────────────────────────
  for (var _pi = 0; _pi < pageOrder.length; _pi++) {
    var _pgn = pageOrder[_pi];
    var _pg  = pageMap[_pgn];
    for (var _si = 0; _si < _pg.setOrder.length; _si++) {
      var _sk  = _pg.setOrder[_si];
      var _sg  = _pg.setMap[_sk];
      var _dvc = _sg.entries.length;
      var _tvc = setTotals[_sk] || _dvc;
      var _rd  = _sg.entries[0].data; // representative: first documented variant in this set

      lines.push('---');
      lines.push('');
      lines.push('## ' + _sg.setName);
      lines.push('Page: ' + _pgn);
      lines.push('Status: ' + _sg.status);
      lines.push('Coverage: ' + _dvc + ' of ' + _tvc + ' variants documented');
      lines.push('');

      if (_rd.wtu && typeof _rd.wtu === 'string' && _rd.wtu.trim()) {
        lines.push('### When to Use');
        lines.push(_rd.wtu);
        lines.push('');
      }
      if (_rd.wntu && typeof _rd.wntu === 'string' && _rd.wntu.trim()) {
        lines.push('### When Not to Use');
        lines.push(_rd.wntu);
        lines.push('');
      }
      if (_rd.vg && typeof _rd.vg === 'string' && _rd.vg.trim()) {
        lines.push('### Variant Decision Guide');
        lines.push(_rd.vg);
        lines.push('');
      }
      if (_rd.a11y && typeof _rd.a11y === 'string' && _rd.a11y.trim()) {
        lines.push('### Accessibility Notes');
        lines.push(_rd.a11y);
        lines.push('');
      }
      if (_rd.rel) {
        var _relStr = Array.isArray(_rd.rel) ? _rd.rel.join('\n') : _rd.rel;
        if (typeof _relStr === 'string' && _relStr.trim()) {
          lines.push('### Related Components');
          lines.push(_relStr);
          lines.push('');
        }
      }
      if (_rd.tok) {
        var _tokStr = Array.isArray(_rd.tok) ? _rd.tok.join('\n') : _rd.tok;
        if (typeof _tokStr === 'string' && _tokStr.trim()) {
          lines.push('### Tokens Used');
          lines.push(_tokStr);
          lines.push('');
        }
      }
    }
  }

  return lines.join('\n');
}

// ── Phase 15: Settings drawer logic ──────────────────────────────────────────

async function handleRenameComponent(msg) {
  const sel = figma.currentPage.selection;
  if (!sel || sel.length === 0) return;
  const node = sel[0];
  const master = node.type === 'COMPONENT' ? node
    : node.type === 'INSTANCE' ? node.mainComponent : null;
  if (!master) return;

  const isVariant = !!(master.parent && master.parent.type === 'COMPONENT_SET');
  if (isVariant) {
    figma.ui.postMessage({
      type: 'RENAME_CONFIRMED',
      newName: master.name,
      skipped: true,
      reason: 'Variants cannot be renamed — name is controlled by component set properties.',
    });
    return;
  }

  master.name = msg.name;
  figma.commitUndo();
  figma.ui.postMessage({ type: 'RENAME_CONFIRMED', newName: msg.name });
}

async function handleJumpToComponent(msg) {
  const node = await figma.getNodeByIdAsync(msg.nodeId);
  if (!node) return;
  const page = findPageForNode(node);
  if (page) {
    try { await figma.setCurrentPageAsync(page); } catch (e) { /* ignore */ }
  }
  figma.currentPage.selection = [node];
  figma.viewport.scrollAndZoomIntoView([node]);
}

async function handleJumpToAnnotation(msg) {
  var node = null;
  try { node = await figma.getNodeByIdAsync(msg.fid); } catch (e) {}
  if (!node) {
    figma.ui.postMessage({ type: 'ANNOTATION_NOT_FOUND' });
    return;
  }
  const page = findPageForNode(node);
  if (page) {
    try { await figma.setCurrentPageAsync(page); } catch (e) {}
  }
  figma.currentPage.selection = [node];
  figma.viewport.scrollAndZoomIntoView([node]);
}

async function handleRemoveAnnotation(msg) {
  const frame = await figma.getNodeByIdAsync(msg.nodeId);
  if (!frame) return;
  // Clear linked component's canon data
  const srcId = frame.getPluginData('canon-src-id');
  if (srcId) {
    const comp = await figma.getNodeByIdAsync(srcId);
    if (comp) writeCanon(comp, { fid: undefined });
  }
  frame.remove();
  figma.commitUndo();

  // Best-effort: clear the hasDocumented flag if no documented components remain.
  // Note: scan cache is stale until next rescan — if the removed component is still
  // listed as doc:true in the cache, anyRemaining will be true and the flag stays set.
  // That's intentional: false-positive (runs one extra no-op sync) is safer than
  // false-negative (skips sync when documented components exist).
  if (readHasDocumented()) {
    var remainingScan = readScanCache();
    var anyRemaining = remainingScan && remainingScan.items &&
      remainingScan.items.some(function(i) { return i.doc; });
    if (!anyRemaining) writeHasDocumented(false);
  }

  // Update coverage cache incrementally — decrement by 1, no findAll needed.
  var _raCache = readCoverageCache();
  if (_raCache && _raCache.total > 0) {
    var _raPrevDoc = Math.round((_raCache.coverage / 100) * _raCache.total);
    var _raNewDoc  = Math.max(0, _raPrevDoc - 1);
    var _raNewCov  = Math.round((_raNewDoc / _raCache.total) * 100);
    writeCoverageCache(_raNewCov, _raCache.deprecated || 0, _raCache.total);
  } else {
    // No cache yet — fall back to full recompute once to prime it.
    var _raStats = await _computeAllCoverageStats();
    writeCoverageCache(_raStats.coverage, _raStats.deprecated, _raStats.total);
  }
}

async function runMigration(newLoc) {
  // Collect annotation frames using a shallow traversal:
  // pages → direct page children → canon-row frames inside section containers.
  // This avoids findAll and avoids async lookups during collection.
  // Annotation frames are always inside section containers which are always
  // direct children of pages — so we never need to go deeper than 3 levels.
  var toMigrate = [];
  await loadCanonFonts();
  for (var pi = 0; pi < figma.root.children.length; pi++) {
    var pg = figma.root.children[pi];
    if (pg.type !== 'PAGE') continue;
    for (var ci = 0; ci < pg.children.length; ci++) {
      var child = pg.children[ci];
      if (child.type !== 'FRAME') continue;
      // Direct annotation frame sitting loose on a page (legacy, pre-section layout)
      try {
        if (child.getPluginData('canon-src-id') !== '') {
          toMigrate.push(child);
          continue;
        }
      } catch (e) {}
      // Section container — walk into canon-row children
      try {
        if (child.getPluginData('canon-section') !== 'true') continue;
      } catch (e) { continue; }
      for (var ri = 0; ri < child.children.length; ri++) {
        var row = child.children[ri];
        if (row.type !== 'FRAME' || row.name !== 'canon-row') continue;
        for (var fi = 0; fi < row.children.length; fi++) {
          var candidate = row.children[fi];
          if (candidate.type !== 'FRAME') continue;
          try {
            if (candidate.getPluginData('canon-src-id') !== '') {
              toMigrate.push(candidate);
            }
          } catch (e) {}
        }
      }
    }
  }

  if (toMigrate.length === 0) {
    figma.ui.postMessage({ type: 'MIGRATION_COMPLETE', count: 0, newLoc: newLoc });
    return;
  }

  const showProgress = toMigrate.length > 10;
  const affectedPages = new Set();
  let count = 0;

  if (newLoc === 'adjacent') {
    // PASS 1: Move all frames to their target pages without positioning
    const sectionsToReposition = new Map(); // sectionKey → { section, master }

    for (var i = 0; i < toMigrate.length; i++) {
      var frame = toMigrate[i];
      const srcId = frame.getPluginData('canon-src-id');
      let master = null;
      if (srcId) { try { master = await figma.getNodeByIdAsync(srcId); } catch (e) {} }
      if (!master || master.type !== 'COMPONENT') { count++; continue; }

      const oldPage = findPageForNode(frame);
      if (oldPage) affectedPages.add(oldPage);

      const targetPage = findPageForNode(master);
      if (!targetPage) { count++; continue; }

      if (figma.currentPage !== targetPage) {
        await figma.setCurrentPageAsync(targetPage);
      }

      const sectionName = deriveSectionName(master);
      const sectionKey = targetPage.id + '::' + sectionName;

      const section = await findOrCreateSectionContainer(targetPage, sectionName, targetPage.name);
      getAvailableSectionRow(section).appendChild(frame);
      affectedPages.add(targetPage);

      // Store master for repositioning in pass 2 — only the first frame per section sets this
      if (!sectionsToReposition.has(sectionKey)) {
        sectionsToReposition.set(sectionKey, { section, master });
      }

      const meta = readFrameMeta(frame);
      meta.loc = newLoc;
      writeFrameMeta(frame, meta);

      count++;
      if (showProgress) {
        figma.ui.postMessage({ type: 'MIGRATION_PROGRESS', done: count, total: toMigrate.length });
      }
      if (i > 0 && i % 5 === 0) {
        await new Promise(function(resolve) { setTimeout(resolve, 0); });
      }
    }

    // PASS 2: Reposition all sections now that all frames are on their correct pages.
    // Track next available Y per ref so sections sharing the same top-level parent
    // frame are stacked vertically instead of landing at identical coordinates.
    // Use a plain array + standard for loop — for...of on a Map is not reliably
    // supported in the Figma plugin sandbox and can cause a silent hang.
    var sectionEntries = [];
    sectionsToReposition.forEach(function(val) {
      sectionEntries.push(val);
    });
    var refNextY = {};
    for (var ei = 0; ei < sectionEntries.length; ei++) {
      var section = sectionEntries[ei].section;
      var master = sectionEntries[ei].master;
      var page = findPageForNode(section);
      if (page && figma.currentPage !== page) {
        await figma.setCurrentPageAsync(page);
      }
      // Re-resolve ref fresh after page switch so absoluteBoundingBox is accurate
      var ref = resolvePlacementRef(master);
      var bounds = ref.absoluteBoundingBox;
      if (!bounds) { section.x = 0; section.y = 0; continue; }
      if (refNextY[ref.id] === undefined) {
        refNextY[ref.id] = bounds.y + bounds.height + 96;
      }
      section.x = bounds.x;
      section.y = refNextY[ref.id];
      refNextY[ref.id] = section.y + section.height + 64;
    }

  } else {
    // Dedicated page migration
    for (var i = 0; i < toMigrate.length; i++) {
      var frame = toMigrate[i];
      const srcId = frame.getPluginData('canon-src-id');
      let master = null;
      if (srcId) { try { master = await figma.getNodeByIdAsync(srcId); } catch (e) {} }
      if (!master || master.type !== 'COMPONENT') { count++; continue; }

      const oldPage = findPageForNode(frame);
      if (oldPage) affectedPages.add(oldPage);

      const srcPage = findPageForNode(master);
      const srcPageName = srcPage ? srcPage.name : '';
      let canonPage = figma.root.children.find(p => p.name === '_canon');
      if (!canonPage || canonPage.type !== 'PAGE') {
        canonPage = figma.createPage();
        canonPage.name = '_canon';
      }
      if (figma.currentPage !== canonPage) {
        await figma.setCurrentPageAsync(canonPage);
      }
      const sectionName = deriveSectionName(master);
      const section = await findOrCreateSectionContainer(canonPage, sectionName, srcPageName);
      getAvailableSectionRow(section).appendChild(frame);
      affectedPages.add(canonPage);

      const meta = readFrameMeta(frame);
      meta.loc = newLoc;
      writeFrameMeta(frame, meta);

      count++;
      if (showProgress) {
        figma.ui.postMessage({ type: 'MIGRATION_PROGRESS', done: count, total: toMigrate.length });
      }
      if (i > 0 && i % 5 === 0) {
        await new Promise(function(resolve) { setTimeout(resolve, 0); });
      }
    }
  }

  // Arrange sections and clean up empty ones on all affected pages
  var affectedPagesArr = [];
  affectedPages.forEach(function(p) { affectedPagesArr.push(p); });
  for (var api = 0; api < affectedPagesArr.length; api++) {
    var page = affectedPagesArr[api];
    arrangeSectionsHorizontally(page);
    var pageChildren = [];
    for (var pci = 0; pci < page.children.length; pci++) { pageChildren.push(page.children[pci]); }
    for (var pci2 = 0; pci2 < pageChildren.length; pci2++) {
      var child = pageChildren[pci2];
      if (child.type !== 'FRAME' || child.getPluginData('canon-section') !== 'true') continue;
      var hasFrames = false;
      for (var gci = 0; gci < child.children.length; gci++) {
        var grandchild = child.children[gci];
        if (grandchild.type === 'FRAME' && grandchild.name === 'canon-row') {
          if (grandchild.children.length > 0) { hasFrames = true; break; }
        } else if (grandchild.type === 'FRAME' && grandchild.getPluginData('canon-frame-meta') !== '') {
          hasFrames = true; break;
        }
      }
      if (!hasFrames) {
        try { child.remove(); } catch (e) {}
      }
    }
  }

  // Remove _canon page if empty after adjacent migration
  if (newLoc === 'adjacent') {
    const canonPage = figma.root.children.find(p => p.name === '_canon' && p.type === 'PAGE');
    if (canonPage) {
      const hasAnySections = canonPage.children.some(
        c => c.type === 'FRAME' && c.getPluginData('canon-section') === 'true'
      );
      if (!hasAnySections && figma.root.children.length > 1) {
        try { canonPage.remove(); } catch (e) {}
      }
    }
  }

  figma.commitUndo();
  figma.ui.postMessage({ type: 'MIGRATION_COMPLETE', count, newLoc: newLoc });
}

async function handleMigrateAnnotations() {
  await runMigration(readSettings().loc || 'adjacent');
}

async function handleGetFoundations() {
  var result = { variables: [], textStyles: [], effectStyles: [], paintStyles: [] };

  try { await figma.loadAllPagesAsync(); } catch (e) {}

  // Variables
  try {
    var allVars = await figma.variables.getLocalVariablesAsync();
    for (var vi = 0; vi < allVars.length; vi++) {
      var v = allVars[vi];
      result.variables.push({ name: v.name, resolvedType: v.resolvedType || '' });
    }
  } catch (e) {}

  // Text styles
  try {
    var textStyles = await figma.getLocalTextStylesAsync();
    for (var ti = 0; ti < textStyles.length; ti++) {
      var ts = textStyles[ti];
      result.textStyles.push({ name: ts.name, fontSize: ts.fontSize || '' });
    }
  } catch (e) {}

  // Effect styles
  try {
    var effectStyles = await figma.getLocalEffectStylesAsync();
    for (var ei = 0; ei < effectStyles.length; ei++) {
      var es = effectStyles[ei];
      result.effectStyles.push({ name: es.name });
    }
  } catch (e) {}

  // Paint styles
  try {
    var paintStyles = await figma.getLocalPaintStylesAsync();
    for (var pi = 0; pi < paintStyles.length; pi++) {
      var ps = paintStyles[pi];
      var paintData = null;
      try {
        var paint = ps.paints && ps.paints[0];
        if (paint && paint.type === 'SOLID') {
          paintData = {
            r: Math.round(paint.color.r * 255),
            g: Math.round(paint.color.g * 255),
            b: Math.round(paint.color.b * 255)
          };
        }
      } catch (e2) {}
      result.paintStyles.push({ name: ps.name, paint: paintData });
    }
  } catch (e) {}

  var fdnRaw = figma.root.getPluginData('canonFoundations');
  var fdnDocs = {};
  if (fdnRaw) { try { fdnDocs = JSON.parse(fdnRaw); } catch (e) {} }
  result.docs = fdnDocs;

  figma.ui.postMessage({ type: 'FOUNDATIONS_DATA', payload: result });
}

async function handleSaveFoundations(msg) {
  var key = msg.groupKey;
  var fields = msg.fields;
  if (!key || !fields) return;
  var raw = figma.root.getPluginData('canonFoundations');
  var data = {};
  if (raw) { try { data = JSON.parse(raw); } catch (e) {} }
  data[key] = fields;
  figma.root.setPluginData('canonFoundations', JSON.stringify(data));
  figma.ui.postMessage({ type: 'FOUNDATIONS_SAVED', groupKey: key });
}

async function handleFoundationsAiSuggest(msg) {
  var groupKey = msg.groupKey;   // e.g. "Variable:color"
  var fieldKey = msg.fieldKey;   // 'desc' | 'usage' | 'donts'
  var groupType = msg.groupType; // 'Variable' | 'Text' | 'Effect' | 'Paint'
  var prefix = msg.prefix;       // e.g. "color"
  var existingFields = msg.existingFields || {};

  if (!groupKey || !fieldKey || !prefix) return;

  var provider = null;
  var apiKey = null;
  try {
    provider = await figma.clientStorage.getAsync('canonProvider');
    apiKey = await figma.clientStorage.getAsync('canonApiKey');
  } catch (e) {}

  if (!apiKey) {
    figma.ui.postMessage({ type: 'FOUNDATIONS_AI_ERROR', groupKey: groupKey, fieldKey: fieldKey, code: 'no_key', message: 'No API key. Add one in Settings.' });
    return;
  }

  var fieldLabels = { desc: 'Description', usage: 'Usage notes', donts: 'Do / don\'t' };
  var fieldLabel = fieldLabels[fieldKey] || fieldKey;
  var limits = { desc: 300, usage: 300, donts: 200 };
  var limit = limits[fieldKey] || 300;

  var existingContext = '';
  if (existingFields.desc)  existingContext += '\nDescription: '  + existingFields.desc;
  if (existingFields.usage) existingContext += '\nUsage notes: '  + existingFields.usage;
  if (existingFields.donts) existingContext += '\nDo / don\'t: ' + existingFields.donts;

  var prompt = 'You are a design system documentation expert. Write the "' + fieldLabel + '" documentation for a group of ' + groupType + ' tokens with the prefix "' + prefix + '" in a Figma design system.' +
    (existingContext ? '\n\nExisting documentation for context:' + existingContext : '') +
    '\n\nKeep it concise, practical, and under ' + limit + ' characters. Return only the documentation text, no labels or explanation.';

  try {
    var result = await callAi(provider || 'anthropic', apiKey, prompt, null);
    var truncated = result ? result.slice(0, limit) : '';
    figma.ui.postMessage({ type: 'FOUNDATIONS_AI_RESULT', groupKey: groupKey, fieldKey: fieldKey, value: truncated });
  } catch (err) {
    figma.ui.postMessage({ type: 'FOUNDATIONS_AI_ERROR', groupKey: groupKey, fieldKey: fieldKey, code: (err && err.code) || 'error', message: (err && err.message) || 'Suggestion failed.' });
  }
}

async function handleResetAll() {
  // Single-pass collection — bucket annotation frames, badges, and canon-documented
  // components in one traversal rather than three separate findAll sweeps.
  var annotFrames = [];
  var badges = [];
  var canonComponents = [];
  try {
    figma.root.findAll(function(n) {
      if (n.type === 'FRAME') {
        if (n.getPluginData('canon-src-id') !== '') { annotFrames.push(n); return false; }
        if (n.name === 'canon-badge') { badges.push(n); return false; }
      }
      if (n.type === 'COMPONENT' && n.getPluginData('canon') !== '') {
        canonComponents.push(n);
      }
      return false;
    });
  } catch (e) { /* ignore — proceed with whatever was collected */ }

  // Remove annotation frames, yield, remove badges, yield, clear component data, yield.
  annotFrames.forEach(function(n) { try { n.remove(); } catch (e) { /* ignore */ } });
  await new Promise(function(resolve) { setTimeout(resolve, 0); });
  badges.forEach(function(n) { try { n.remove(); } catch (e) { /* ignore */ } });
  await new Promise(function(resolve) { setTimeout(resolve, 0); });
  canonComponents.forEach(function(n) { try { clearCanon(n); } catch (e) { /* ignore */ } });
  await new Promise(function(resolve) { setTimeout(resolve, 0); })

  // Clear root pluginData — clear both legacy single-entry and chunked formats.
  // Strategy: read meta to get the known chunk count, then also sweep a fixed
  // upper-bound range so orphaned keys can never survive a reset even if meta
  // is missing or malformed.
  figma.root.setPluginData('canonSettings', '');
  figma.root.setPluginData('canonScan', '');
  figma.root.setPluginData('canonFoundations', '');
  figma.root.setPluginData('canonLastSyncSettings', '');
  figma.root.setPluginData('canonLastBadgeSync', '');
  figma.root.setPluginData('canonHasDocumented', '');
  writeCoverageCache(0, 0, 0); // Reset to zero — all components and annotations removed
  var knownChunks = 0;
  var rawMeta = figma.root.getPluginData('canonScanMeta');
  if (rawMeta) {
    try {
      var meta = JSON.parse(rawMeta);
      if (meta && meta.chunks > 0) knownChunks = meta.chunks;
    } catch (e) { /* meta malformed — fall through to safety sweep */ }
  }
  // Clear up to the larger of (knownChunks) and a hard safety ceiling of 64 chunks
  // (64 × 90 kB = 5.76 MB of components, far beyond any realistic Figma file)
  var clearUpTo = Math.max(knownChunks, 64);
  for (var i = 0; i < clearUpTo; i++) {
    figma.root.setPluginData('canonScan_' + i, '');
  }
  figma.root.setPluginData('canonScanMeta', '');

  // Clear clientStorage
  await figma.clientStorage.setAsync('canonProvider', '');
  await figma.clientStorage.setAsync('canonApiKey', '');
  await figma.clientStorage.setAsync('canonMetricsCollapsed', false);

  figma.commitUndo();
  figma.ui.postMessage({ type: 'RESET_COMPLETE' });
}

// ── Phase 16: Batch suggest ───────────────────────────────────────────────────

async function handleBatchSuggest(msg) {
  const componentIds = msg.nodeIds || [];
  const total = componentIds.length;
  batchCancelled = false;

  const [provider, apiKey] = await Promise.all([
    figma.clientStorage.getAsync('canonProvider'),
    figma.clientStorage.getAsync('canonApiKey'),
  ]);

  if (!apiKey) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'no_key', message: 'No API key. Add one in Settings.' });
    return;
  }

  let succeeded = 0, failed = 0;
  let lastCompletedIndex = -1;

  for (let i = 0; i < componentIds.length; i++) {
    if (batchCancelled) break;

    const node = await figma.getNodeByIdAsync(componentIds[i]);
    if (!node) { failed++; continue; }

    figma.ui.postMessage({ type: 'BATCH_PROGRESS', current: i + 1, total });

    try {
      const master = node.type === 'COMPONENT' ? node : null;
      if (!master) { failed++; continue; }

      const data = readCanon(master);
      const batchSettings = readSettings();
      const payload = await buildAiPayload(master);
      const fields = [
        { key: 'designRationale',  label: 'Design rationale',          limit: 600 },
        { key: 'wtu',              label: 'When to use',               limit: 300 },
        { key: 'wntu',             label: 'When not to use',           limit: 300 },
        { key: 'vg',               label: 'Variant decision guide',    limit: 500 },
        { key: 'sl',               label: 'Slots',                     limit: 500 },
        // designPrinciples only when a framework is set; evolutionNotes is never AI-suggested
        ...(batchSettings.framework && batchSettings.framework !== 'none'
          ? [{ key: 'designPrinciples', label: 'Design principles applied', limit: 400 }]
          : []),
        { key: 'a11y',             label: 'Accessibility notes',       limit: 400 },
        { key: 'rel',              label: 'Related components',        limit: 200 },
        { key: 'con',              label: 'Contribution notes',        limit: 400 },
      ];
      const emptyFields = fields.filter(f => !data[f.key]);
      if (emptyFields.length === 0) { succeeded++; lastCompletedIndex = i; continue; }

      const prompt = buildSuggestAllPrompt(emptyFields, payload);
      const result = await callAi(provider || 'anthropic', apiKey, prompt, payload.screenshot, 2000);
      const parsed = parseSuggestAllResult(result, emptyFields);

      const ai = new Set(data.ai || []);
      const updates = {};
      for (var bi = 0; bi < emptyFields.length; bi++) {
        var bf = emptyFields[bi];
        if (!parsed[bf.key]) continue;
        updates[bf.key] = truncateToLimit(parsed[bf.key], bf.limit);
        ai.add(bf.key);
      }
      updates.ai = [...ai];
      writeCanon(master, updates);
      succeeded++;
      lastCompletedIndex = i;
    } catch (e) { failed++; }

    // Rate limiting delay — also checks cancel so we don't wait 500ms after a cancel signal
    if (i < componentIds.length - 1 && !batchCancelled) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  if (batchCancelled) {
    if (succeeded > 0) {
      // Write data first, sentinel (canonScanState) last so partial state is only "active" once all values are in place
      await Promise.all([
        figma.clientStorage.setAsync('canonScanCompletedCount', succeeded),
        figma.clientStorage.setAsync('canonScanTotalCount', total),
        figma.clientStorage.setAsync('canonScanLastIndex', lastCompletedIndex),
      ]);
      await figma.clientStorage.setAsync('canonScanState', 'partial');
      figma.ui.postMessage({ type: 'BATCH_CANCELLED', partial: true, completed: succeeded, total });
    } else {
      // Nothing was completed — no partial state to preserve
      figma.ui.postMessage({ type: 'BATCH_CANCELLED', partial: false });
    }
    return;
  }

  // Ran to full completion — clear any prior partial state
  await figma.clientStorage.setAsync('canonScanState', '');

  figma.ui.postMessage({ type: 'BATCH_COMPLETE' });

  // Only redraw badge if one exists — skips expensive traversal on large files
  const batchSettings = readSettings();
  const hasBatchBadge = !!(batchSettings.badge && batchSettings.badge.nodeId);
  if (hasBatchBadge) {
    await redrawBadgeInPlace();
  }

  if (failed > 0) {
    figma.ui.postMessage({
      type: 'ERROR',
      message: `Suggestions generated for ${succeeded} of ${total} components. ${failed} failed — open individually to retry.`,
    });
  }
}

// ── Phase 16b: Batch suggest + place ──────────────────────────────────────────

async function handleBatchSuggestAndPlace(msg) {
  const componentIds = msg.nodeIds || [];
  const total = componentIds.length;
  if (total === 0) return;

  batchCancelled = false;

  const [provider, apiKey] = await Promise.all([
    figma.clientStorage.getAsync('canonProvider'),
    figma.clientStorage.getAsync('canonApiKey'),
  ]);

  if (!apiKey) {
    figma.ui.postMessage({ type: 'AI_ERROR', code: 'no_key', message: 'No API key. Add one in Settings.' });
    return;
  }

  await loadCanonFonts();
  const batchSettings = readSettings();

  var succeeded = 0;
  var failed = 0;

  // Phase 1: AI suggestions (same logic as handleBatchSuggest)
  for (var i = 0; i < componentIds.length; i++) {
    if (batchCancelled) break;

    var node = null;
    try { node = await figma.getNodeByIdAsync(componentIds[i]); } catch (e) {}
    if (!node) { failed++; continue; }

    figma.ui.postMessage({ type: 'BATCH_PROGRESS', current: i + 1, total: total });

    try {
      var master = node.type === 'COMPONENT' ? node : null;
      if (!master) { failed++; continue; }

      var data = readCanon(master);
      var bSettings = readSettings();
      var payload = await buildAiPayload(master);
      var fields = [
        { key: 'designRationale', label: 'Design rationale',       limit: 600 },
        { key: 'wtu',             label: 'When to use',            limit: 300 },
        { key: 'wntu',            label: 'When not to use',        limit: 300 },
        { key: 'vg',              label: 'Variant decision guide', limit: 500 },
        { key: 'sl',              label: 'Slots',                  limit: 500 },
        // designPrinciples only when a framework is set; evolutionNotes is never AI-suggested
        ...(bSettings.framework && bSettings.framework !== 'none'
          ? [{ key: 'designPrinciples', label: 'Design principles applied', limit: 400 }]
          : []),
        { key: 'a11y',            label: 'Accessibility notes',    limit: 400 },
        { key: 'rel',             label: 'Related components',     limit: 200 },
        { key: 'con',             label: 'Contribution notes',     limit: 400 },
      ];
      var emptyFields = fields.filter(function(f) { return !data[f.key]; });

      if (emptyFields.length > 0) {
        var prompt = buildSuggestAllPrompt(emptyFields, payload);
        var result = await callAi(provider || 'anthropic', apiKey, prompt, payload.screenshot, 2000);
        var parsed = parseSuggestAllResult(result, emptyFields);

        var ai = new Set(data.ai || []);
        var updates = {};
        for (var fi = 0; fi < emptyFields.length; fi++) {
          var f = emptyFields[fi];
          if (!parsed[f.key]) continue;
          updates[f.key] = truncateToLimit(parsed[f.key], f.limit);
          ai.add(f.key);
        }
        updates.ai = [...ai];
        writeCanon(master, updates);
      }
      succeeded++;
    } catch (e) { failed++; }

    if (i < componentIds.length - 1 && !batchCancelled) {
      await new Promise(function(resolve) { setTimeout(resolve, 500); });
    }
  }

  if (batchCancelled) {
    figma.ui.postMessage({ type: 'BATCH_CANCELLED', partial: false });
    return;
  }

  // Signal phase transition — resets ring to 0 and switches status text to "Placing annotations..."
  figma.ui.postMessage({ type: 'BATCH_PROGRESS', current: 0, total: total });

  // Phase 2: Place annotation frames
  var placed = 0;
  for (var pi = 0; pi < componentIds.length; pi++) {
    if (batchCancelled) break;

    var pNode = null;
    try { pNode = await figma.getNodeByIdAsync(componentIds[pi]); } catch (e) {}
    if (!pNode || pNode.type !== 'COMPONENT') continue;

    figma.ui.postMessage({ type: 'BATCH_PROGRESS', current: pi + 1, total: total });

    try {
      var pData = readCanon(pNode);
      var existingFrame = null;
      if (pData.fid) {
        try { existingFrame = await figma.getNodeByIdAsync(pData.fid); } catch (e) {}
      }

      if (existingFrame && existingFrame.type === 'FRAME') {
        await updateAnnotationFrame(existingFrame, pNode);
        writeFrameMeta(existingFrame, currentFrameMeta(batchSettings));
      } else {
        // Switch to target page BEFORE building the frame so figma.createFrame()
        // places it on the correct page. Cross-page appendChild silently fails.
        if (batchSettings.loc === 'page') {
          var canonPageForBuild = figma.root.children.find(function(p) { return p.name === '_canon'; });
          if (!canonPageForBuild || canonPageForBuild.type !== 'PAGE') {
            canonPageForBuild = figma.createPage();
            canonPageForBuild.name = '_canon';
          }
          if (figma.currentPage !== canonPageForBuild) {
            await figma.setCurrentPageAsync(canonPageForBuild);
          }
        } else {
          var targetPageForBuild = findPageForNode(pNode);
          if (targetPageForBuild && figma.currentPage !== targetPageForBuild) {
            await figma.setCurrentPageAsync(targetPageForBuild);
          }
        }
        var frame = await buildAnnotationFrame(pNode, batchSettings);
        await placeFrameInSection(frame, pNode, batchSettings);
        frame.setPluginData('canon-src-key', pNode.key || '');
        frame.setPluginData('canon-src-id', pNode.id);
        writeCanon(pNode, { fid: frame.id, ld: Date.now(), h: generateComponentHash(pNode) });
        writeFrameMeta(frame, currentFrameMeta(batchSettings));
        writeHasDocumented(true);
      }
      placed++;
    } catch (e) {}

    await new Promise(function(resolve) { setTimeout(resolve, 0); });
  }

  figma.commitUndo();
  figma.ui.postMessage({ type: 'BATCH_COMPLETE' });

  // Update coverage cache unconditionally — badge may be placed after this batch.
  var _bspStats = await _computeAllCoverageStats();
  writeCoverageCache(_bspStats.coverage, _bspStats.deprecated, _bspStats.total);

  const hasBadgeForPlace = !!(batchSettings.badge && batchSettings.badge.nodeId);
  if (hasBadgeForPlace) {
    await redrawBadgeInPlace();
  }
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function getSlotProperties(master) {
  // Figma Slots API — check for slot-type component properties
  const slots = [];
  try {
    if (master.componentPropertyDefinitions) {
      for (const [name, def] of Object.entries(master.componentPropertyDefinitions)) {
        if (def.type === 'INSTANCE_SWAP' || def.type === 'TEXT') {
          slots.push({ name, type: def.type });
        }
      }
    }
  } catch (e) { /* API may not be available */ }
  return slots;
}

function getVariantInfo(master) {
  const variants = [];
  try {
    if (master.variantGroupProperties) {
      for (const [name, def] of Object.entries(master.variantGroupProperties)) {
        variants.push({ name, values: def.values || [] });
      }
    }
  } catch (e) { /* ignore */ }
  return variants;
}

function buildVariantGuide(variants) {
  if (!variants.length) return '';
  return variants.map(v => `${v.name}: ${v.values.join(', ')}`).join('\n');
}

function collectTokensUsed(master) {
  const tokens = new Set();

  function isSemanticName(name) {
    // Accept names that contain at least one slash — indicates a token hierarchy
    // e.g. "color/background/primary", "spacing/04". Reject flat utility IDs.
    return typeof name === 'string' && name.indexOf('/') !== -1;
  }

  function walkNode(node, depth) {
    if (depth > 4) return;

    // ── Bound variables ───────────────────────────────────────────────────────
    try {
      if (node.boundVariables) {
        for (const binding of Object.values(node.boundVariables)) {
          // A single property can have one binding object or an array of them
          var bindings = Array.isArray(binding) ? binding : [binding];
          for (var i = 0; i < bindings.length; i++) {
            var b = bindings[i];
            if (b && b.id) {
              try {
                var variable = figma.variables.getVariableById(b.id);
                if (variable && isSemanticName(variable.name)) {
                  tokens.add(variable.name);
                }
              } catch (e) {}
            }
          }
        }
      }
    } catch (e) {}

    // ── Applied styles ────────────────────────────────────────────────────────
    try {
      var styleProps = ['fillStyleId', 'strokeStyleId', 'textStyleId', 'effectStyleId'];
      for (var si = 0; si < styleProps.length; si++) {
        var styleId = node[styleProps[si]];
        if (styleId && typeof styleId === 'string') {
          try {
            var style = figma.getStyleById(styleId);
            if (style && style.name) {
              tokens.add(style.name);
            }
          } catch (e) {}
        }
      }
    } catch (e) {}

    // ── Recurse into children ─────────────────────────────────────────────────
    if ('children' in node) {
      for (var ci = 0; ci < node.children.length; ci++) {
        walkNode(node.children[ci], depth + 1);
      }
    }
  }

  walkNode(master, 0);
  return [...tokens].sort();
}

function hexToRgb(hex) {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? {
    r: parseInt(result[1], 16) / 255,
    g: parseInt(result[2], 16) / 255,
    b: parseInt(result[3], 16) / 255,
  } : { r: 1, g: 1, b: 1 };
}

// ── Plugin close: clean up preview badges ────────────────────────────────────
figma.on('close', async () => {
  const closeSettings = readSettings();
  const hasBadgeNode = !!(closeSettings.badge && closeSettings.badge.nodeId);
  if (readHasDocumented() && hasBadgeNode) {
    await removePreviewBadges();
  }
});
