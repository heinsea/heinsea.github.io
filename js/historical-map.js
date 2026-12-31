(function() {
  const DEFAULT_TILE_LAYER = {
    url: "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    options: {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
    }
  };

  function getEditModeValue() {
    const params = new URLSearchParams(window.location.search);
    return params.get("hm") || "";
  }

  function getFocusQuery() {
    const params = new URLSearchParams(window.location.search);
    return (params.get("focus") || "").trim();
  }

  function isEditMode(mapId) {
    const editValue = getEditModeValue();
    if (!editValue) {
      return false;
    }

    return !!mapId && editValue === String(mapId);
  }

  function getPreferredMetaValue(meta, key) {
    if (!meta || typeof meta !== "object") {
      return undefined;
    }

    const editKey = `edit${key.charAt(0).toUpperCase()}${key.slice(1)}`;
    if (meta[editKey] !== undefined) {
      return meta[editKey];
    }

    return meta[key];
  }

  function getActiveTileLayerConfig(meta) {
    const tileLayer = getPreferredMetaValue(meta, "tileLayer");
    return tileLayer !== undefined ? tileLayer : DEFAULT_TILE_LAYER;
  }

  function getActiveZoom(meta, key) {
    const value = getPreferredMetaValue(meta, key);
    return typeof value === "number" ? value : null;
  }

  function getActiveBoolean(meta, key, fallback) {
    const value = getPreferredMetaValue(meta, key);
    return typeof value === "boolean" ? value : fallback;
  }

  function getRoot() {
    if (!window.HMAP_CONFIG || !window.HMAP_CONFIG.root) {
      return "/";
    }

    const root = window.HMAP_CONFIG.root;
    return root.endsWith("/") ? root : root + "/";
  }

  function toSiteUrl(path) {
    return getRoot() + String(path || "").replace(/^\/+/, "");
  }

  const jsonRequests = new Map();

  function fetchJson(path) {
    if (!jsonRequests.has(path)) {
      const request = fetch(path, { credentials: "same-origin" }).then(function(response) {
        if (!response.ok) throw new Error(`Failed to load ${path}: ${response.status}`);
        return response.json();
      }).catch(function(error) {
        jsonRequests.delete(path);
        throw error;
      });
      jsonRequests.set(path, request);
    }
    return jsonRequests.get(path);
  }

  async function loadKeepRules(basePath, file) {
    if (!file) return createEmptyKeepRules();
    try {
      return parseKeepRules(await fetchJson(basePath + file));
    } catch (error) {
      console.warn("Failed to load keep rules:", error);
      return createEmptyKeepRules();
    }
  }

  async function loadMapData(basePath, meta, editing) {
    const referenceConfigs = Array.isArray(meta.referenceLayers) ? meta.referenceLayers : meta.editReferenceLayers;

    function loadLayers(configs, isReference) {
      if (!Array.isArray(configs)) return [];
      const active = configs.filter(layer => editing || !layer.editOnly);
      return Promise.all(active.map(async layerConfig => {
        const [geojson, keepRules] = await Promise.all([
          fetchJson(basePath + layerConfig.file),
          isReference ? loadKeepRules(basePath, layerConfig.keepRulesFile) : null
        ]);
        const details = layerConfig.pleiades?.detailsFile;
        return { layerConfig: details ? { ...layerConfig, notesUrl: basePath + details } : layerConfig, geojson, keepRules };
      }));
    }

    const [layers, references] = await Promise.all([
      loadLayers(meta.layers, false),
      loadLayers(referenceConfigs, true)
    ]);
    return { layers, references };
  }

  function buildPopupContent(properties, popupFields) {
    if (!properties) return "";

    const fields = Array.isArray(popupFields) && popupFields.length
      ? popupFields
      : Object.keys(properties).filter(function(key) {
          return typeof properties[key] === "string" && properties[key].trim();
        });

    return fields.map(function(field) {
      const value = properties[field];
      if (value == null || value === "") return "";

      if (field === "name") {
        return `<strong>${value}</strong>`;
      }

      return `<div>${value}</div>`;
    }).filter(Boolean).join("");
  }

  function buildPlaceIndex(records, bounds) {
    return records.filter(record => !bounds || bounds.contains(record.latlng)).map(record => {
      const p = record.properties || {};
      const titles = [record.local?.[0], p.name, p.title, p.name_en, p.name_zh, p.title_en, p.title_zh];
      const aliases = [p.alias, p.aliases, p.names].flat();
      return {
        record, id: String(p.id ?? ""),
        titles: titles.map(normalizeSearchToken).filter(Boolean),
        aliases: aliases.map(normalizeSearchToken).filter(Boolean)
      };
    });
  }

  function searchPlaces(index, query, limit = 10, includeDescriptions = false) {
    const token = normalizeSearchToken(query);
    if (!token) return [];
    const groups = [[], [], [], [], [], []];
    for (const { record, id, titles, aliases } of index) {
      const p = record.properties || {};
      if (id === token) groups[0].push(record);
      else if (titles.includes(token)) groups[1].push(record);
      else if (aliases.includes(token)) groups[2].push(record);
      else if (titles.some(value => value.startsWith(token))) groups[3].push(record);
      else if (titles.some(value => value.includes(token)) || aliases.some(value => value.includes(token))) groups[4].push(record);
      else if (includeDescriptions && [p.description_en, p.description_zh].some(value => normalizeSearchToken(value).includes(token))) groups[5].push(record);
    }
    return groups.flat().slice(0, limit);
  }

  function findFocusRecord(records, query) {
    return searchPlaces(buildPlaceIndex(records), query, 1, true)[0] || null;
  }

  function getLayerLatLng(layer) {
    if (!layer) {
      return null;
    }

    if (typeof layer.getLatLng === "function") {
      return layer.getLatLng();
    }

    if (typeof layer.getBounds === "function") {
      return layer.getBounds().getCenter();
    }

    return null;
  }

  function createFocusPopupHtml(featureRecord, lang) {
    if (!featureRecord || !featureRecord.properties) {
      return "";
    }

    const properties = featureRecord.properties;
    const localizedLabel = lang === "zh"
      ? properties.name_zh || properties.title_zh || properties.title || properties.name
      : properties.name_en || properties.title_en || properties.title || properties.name;
    const description = lang === "zh"
      ? properties.description_zh || properties.description_en
      : properties.description_en || properties.description_zh;

    return [
      localizedLabel ? `<strong>${localizedLabel}</strong>` : "",
      description ? `<div>${description}</div>` : ""
    ].filter(Boolean).join("");
  }

  function applyFocusQuery(map, layerEntries, referenceFeatures, activeLangRef) {
    const focusQuery = getFocusQuery();
    if (!focusQuery) {
      return;
    }

    const records = [];
    layerEntries.forEach(function(entry) {
      if (!entry.layer || typeof entry.layer.eachLayer !== "function") return;
      entry.layer.eachLayer(function(layer) {
        if (layer.feature) records.push({ layer, properties: layer.feature.properties });
      });
    });
    const matchedFeature = findFocusRecord(records.concat(referenceFeatures || []), focusQuery);
    if (matchedFeature) focusMapRecord(map, matchedFeature, activeLangRef);
  }

  function focusMapRecord(map, matchedFeature, activeLangRef) {
    const matchedLayer = matchedFeature.layer;
    const latlng = matchedLayer
      ? getLayerLatLng(matchedLayer)
      : matchedFeature.latlng
        ? L.latLng(matchedFeature.latlng)
        : null;

    if (!latlng) {
      return;
    }

    map.setView(latlng, Math.max(map.getZoom(), 8), { animate: false });

    const focusLayer = L.circleMarker(latlng, {
      interactive: false,
      radius: 13,
      color: "#5c4121",
      weight: 2,
      fillColor: "#d1a047",
      fillOpacity: 0.28
    }).addTo(map);

    window.setTimeout(function() {
      if (map.hasLayer(focusLayer)) {
        map.removeLayer(focusLayer);
      }
    }, 3200);

    if (matchedLayer && typeof matchedLayer.openPopup === "function") {
      matchedLayer.openPopup();
      return;
    }

    if (matchedFeature.focus && matchedFeature.focus(matchedFeature.feature)) return;
    const popupHtml = createFocusPopupHtml(matchedFeature, activeLangRef.value);
    if (popupHtml) {
      L.popup({
        autoClose: true,
        closeButton: true,
        offset: [0, -8]
      }).setLatLng(latlng).setContent(popupHtml).openOn(map);
    }
  }

  function resolveLocalizedValue(configValue, lang, fallback) {
    if (Array.isArray(configValue) || typeof configValue === "string") {
      return configValue;
    }

    if (configValue && typeof configValue === "object") {
      return configValue[lang] || configValue[fallback] || null;
    }

    return null;
  }

  function normalizeLabelValue(value) {
    if (value == null) {
      return "";
    }

    const text = String(value).trim();
    return text;
  }

  function normalizeSearchToken(value) {
    return normalizeLabelValue(value)
      .toLowerCase()
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[（）()[\]{}.,;:!?/\\'"`~@#$%^&*+=<>|·\-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function getFeatureLabelText(properties, layerConfig, lang) {
    const props = properties || {};
    const localizedField = resolveLocalizedValue(layerConfig.labelFields, lang, "en");
    const fallbackLangField = resolveLocalizedValue(layerConfig.labelFields, "en", null);
    const fallbackCandidates = [
      localizedField,
      fallbackLangField,
      layerConfig.labelField,
      "name",
      "title",
      "name_en",
      "name_zh"
    ].filter(Boolean);

    for (let index = 0; index < fallbackCandidates.length; index += 1) {
      const field = fallbackCandidates[index];
      const value = normalizeLabelValue(props[field]);
      if (value) {
        return value;
      }
    }

    return "";
  }

  function createEmptyKeepRules() {
    return {
      coreKeep: new Set(),
      majorKeep: new Set()
    };
  }

  function parseKeepRules(data) {
    const rules = createEmptyKeepRules();
    const tiers = data && typeof data === "object" ? data.tiers : null;
    const coreKeep = tiers && Array.isArray(tiers.core_keep) ? tiers.core_keep : [];
    const majorKeep = tiers && Array.isArray(tiers.major_keep) ? tiers.major_keep : [];

    coreKeep.forEach(function(id) {
      const value = normalizeLabelValue(id);
      if (value) {
        rules.coreKeep.add(value);
      }
    });

    majorKeep.forEach(function(id) {
      const value = normalizeLabelValue(id);
      if (value) {
        rules.majorKeep.add(value);
      }
    });

    return rules;
  }

  function renderAttribution(el, meta) {
    if (!meta || !meta.attributionHtml) {
      return;
    }

    const existing = el.querySelector(".hmap-attribution");
    if (existing) {
      existing.remove();
    }

    const attribution = document.createElement(meta.attributionSummary ? "details" : "div");
    attribution.className = "hmap-attribution";
    attribution.innerHTML = meta.attributionHtml;
    if (meta.attributionSummary) {
      const summary = document.createElement("summary");
      summary.textContent = meta.attributionSummary;
      attribution.prepend(summary);
      attribution.addEventListener("keydown", event => {
        if (event.key !== "Escape" || !attribution.open) return;
        event.stopPropagation();
        attribution.open = false;
        summary.focus({ preventScroll: true });
      });
      el.addEventListener("pointerdown", event => {
        if (!attribution.contains(event.target)) attribution.open = false;
      }, true);
    }
    stopDomEventPropagation(attribution);
    el.appendChild(attribution);
  }

  function getViewerToggleMarkup() {
    return '<span class="hmap-viewer-toggle__icon" aria-hidden="true"></span>';
  }

  function formatCoordinate(value) {
    return Number(value).toFixed(6);
  }

  function stopDomEventPropagation(node) {
    if (!node || !L || !L.DomEvent) {
      return;
    }

    L.DomEvent.disableClickPropagation(node);
    L.DomEvent.disableScrollPropagation(node);

    ["dblclick", "contextmenu", "mousedown", "mouseup", "pointerdown", "touchstart"].forEach(function(eventName) {
      L.DomEvent.on(node, eventName, L.DomEvent.stopPropagation);
    });
  }

  function getMapTheme(el) {
    const styles = window.getComputedStyle(el);

    function readVar(name, fallback) {
      const value = styles.getPropertyValue(name).trim();
      return value || fallback;
    }

    return {
      accent: readVar("--hmap-accent", "#d1a047"),
      accentStrong: readVar("--hmap-accent-strong", "#8b673d"),
      accentFill: readVar("--hmap-accent-fill", "#d8c5a4"),
      ink: readVar("--hmap-ink", "#4a3f31")
    };
  }

  function syncViewerTheme(layout) {
    if (!layout || !layout.wrapper || !layout.modal) {
      return;
    }

    const styles = window.getComputedStyle(layout.wrapper);
    [
      "--hmap-accent",
      "--hmap-accent-soft",
      "--hmap-accent-muted",
      "--hmap-accent-hover",
      "--hmap-accent-strong",
      "--hmap-accent-fill",
      "--hmap-accent-glow",
      "--hmap-accent-contrast",
      "--hmap-ink",
      "--hmap-meta"
    ].forEach(function(name) {
      const value = styles.getPropertyValue(name).trim();
      if (value) {
        layout.modal.style.setProperty(name, value);
      }
    });
  }

  function createEditor(map, el, mapId) {
    if (!isEditMode(mapId)) {
      return null;
    }

    const theme = getMapTheme(el);

    const editor = document.createElement("div");
    editor.className = "hmap-editor";
    editor.innerHTML = [
      '<div class="hmap-editor__bar">',
      '  <div class="hmap-editor__modes">',
      '    <button type="button" data-mode="point" title="Point" aria-label="Point"><span class="hmap-editor__icon hmap-editor__icon--point"></span></button>',
      '    <button type="button" data-mode="line" title="Line" aria-label="Line"><span class="hmap-editor__icon hmap-editor__icon--line"></span></button>',
      '    <button type="button" data-mode="polygon" title="Area" aria-label="Area"><span class="hmap-editor__icon hmap-editor__icon--polygon"></span></button>',
      '  </div>',
      '  <span class="hmap-editor__divider" aria-hidden="true"></span>',
      '  <div class="hmap-editor__tools">',
      '    <button type="button" data-action="undo" title="Undo" aria-label="Undo"><span class="hmap-editor__icon hmap-editor__icon--undo"></span></button>',
      '    <button type="button" data-action="clear" title="Clear" aria-label="Clear"><span class="hmap-editor__icon hmap-editor__icon--clear"></span></button>',
      '  </div>',
      '  <span class="hmap-editor__divider" aria-hidden="true"></span>',
      '  <div class="hmap-editor__tools hmap-editor__tools--output">',
      '    <button type="button" data-action="copy-current" title="Copy current" aria-label="Copy"><span class="hmap-editor__icon hmap-editor__icon--copy"></span></button>',
      '  </div>',
      '  <button type="button" class="hmap-editor__toggle" data-action="toggle-panel" aria-expanded="false" title="Expand toolbar" aria-label="Expand toolbar"><span class="hmap-editor__icon hmap-editor__icon--toggle" aria-hidden="true"></span></button>',
      '</div>',
      '<div class="hmap-editor__feedback" aria-live="polite"></div>'
    ].join("");
    el.appendChild(editor);
    stopDomEventPropagation(editor);

    const modeButtons = Array.from(editor.querySelectorAll("[data-mode]"));
    const toggleButton = editor.querySelector(".hmap-editor__toggle");
    const feedbackEl = editor.querySelector(".hmap-editor__feedback");

    const state = {
      mode: null,
      lastLatLng: null,
      vertices: [],
      cursorLatLng: null,
      completed: false,
      panelOpen: true,
      drawLayer: L.layerGroup().addTo(map),
      feedbackTimer: null
    };

    function syncPanelState() {
      editor.classList.toggle("is-open", state.panelOpen);
      toggleButton.setAttribute("aria-expanded", state.panelOpen ? "true" : "false");
      toggleButton.title = state.panelOpen ? "Collapse toolbar" : "Expand toolbar";
      toggleButton.setAttribute("aria-label", state.panelOpen ? "Collapse toolbar" : "Expand toolbar");
      toggleButton.classList.toggle("is-active", state.panelOpen);
    }

    function toLonLat(latlng) {
      return [Number(formatCoordinate(latlng.lng)), Number(formatCoordinate(latlng.lat))];
    }

    function flashFeedback(text, tone) {
      if (!feedbackEl) {
        return;
      }

      if (state.feedbackTimer) {
        window.clearTimeout(state.feedbackTimer);
      }

      feedbackEl.textContent = text;
      feedbackEl.className = `hmap-editor__feedback is-visible${tone ? ` is-${tone}` : ""}`;

      state.feedbackTimer = window.setTimeout(function() {
        feedbackEl.className = "hmap-editor__feedback";
      }, 1600);
    }

    async function copyText(text, successMessage) {
      try {
        await navigator.clipboard.writeText(text);
        flashFeedback(successMessage || "Copied.", "success");
      } catch (error) {
        console.log(text);
        flashFeedback("Copy failed.", "error");
      }
    }

    function updateModeButtons() {
      modeButtons.forEach(function(button) {
        button.classList.toggle("is-active", !!state.mode && button.dataset.mode === state.mode);
      });
    }

    function clearDrawing() {
      state.lastLatLng = null;
      state.vertices = [];
      state.cursorLatLng = null;
      state.completed = false;
      state.drawLayer.clearLayers();
    }

    function setMode(mode) {
      state.mode = mode;
      clearDrawing();
      updateModeButtons();
    }

    function pointFeature() {
      if (!state.lastLatLng) return null;
      return {
        type: "Feature",
        properties: {
          name_en: "New Place",
          name_zh: "",
          description_en: "",
          description_zh: ""
        },
        geometry: {
          type: "Point",
          coordinates: toLonLat(state.lastLatLng)
        }
      };
    }

    function lineFeature() {
      if (state.vertices.length < 2) return null;
      return {
        type: "Feature",
        properties: {
          name_en: "New Route",
          name_zh: "",
          description_en: "",
          description_zh: ""
        },
        geometry: {
          type: "LineString",
          coordinates: state.vertices.map(toLonLat)
        }
      };
    }

    function polygonFeature() {
      if (state.vertices.length < 3) return null;
      const ring = state.vertices.map(toLonLat);
      const first = ring[0];
      const last = ring[ring.length - 1];

      if (first[0] !== last[0] || first[1] !== last[1]) {
        ring.push([first[0], first[1]]);
      }

      return {
        type: "Feature",
        properties: {
          name_en: "New Region",
          name_zh: ""
        },
        geometry: {
          type: "Polygon",
          coordinates: [ring]
        }
      };
    }

    function currentFeature() {
      if (!state.mode) return null;
      if (state.mode === "point") return pointFeature();
      if (state.mode === "line") return lineFeature();
      return polygonFeature();
    }

    function renderDrawing() {
      state.drawLayer.clearLayers();

      if (!state.mode) {
        return;
      }

      if (state.mode === "point") {
        if (state.lastLatLng) {
          L.circleMarker(state.lastLatLng, {
            radius: 4,
            color: theme.ink,
            weight: 1,
            fillColor: theme.accent,
            fillOpacity: 0.95
          }).addTo(state.drawLayer);
        }
        return;
      }

      state.vertices.forEach(function(latlng) {
        L.circleMarker(latlng, {
          radius: 3.5,
          color: theme.ink,
          weight: 1,
          fillColor: theme.accent,
          fillOpacity: 0.95
        }).addTo(state.drawLayer);
      });

      const previewVertices = state.cursorLatLng && !state.completed
        ? state.vertices.concat([state.cursorLatLng])
        : state.vertices.slice();

      if (state.mode === "line" && previewVertices.length >= 2) {
        L.polyline(previewVertices, {
          color: theme.accentStrong,
          weight: 2,
          dashArray: state.cursorLatLng ? "6 5" : null,
          opacity: 0.92
        }).addTo(state.drawLayer);
      }

      if (state.mode === "polygon" && previewVertices.length >= 2) {
        L.polygon(previewVertices, {
          color: theme.accentStrong,
          weight: 1.4,
          dashArray: state.cursorLatLng ? "6 5" : null,
          fillColor: theme.accentFill,
          fillOpacity: previewVertices.length >= 3 ? 0.14 : 0.04
        }).addTo(state.drawLayer);
      }
    }

    function finishDrawing(options) {
      const opts = Object.assign({
        copy: false
      }, options || {});

      const feature = currentFeature();
      if (!feature) {
        flashFeedback("Not enough points.", "error");
        return;
      }

      state.completed = true;
      state.cursorLatLng = null;
      renderDrawing();

      if (opts.copy) {
        copyText(JSON.stringify(feature, null, 2), `${feature.geometry.type} copied to clipboard.`);
      }
    }

    map.on("click", function(event) {
      if (!state.mode) {
        return;
      }

      if (state.mode === "point") {
        state.completed = true;
        state.lastLatLng = event.latlng;
        renderDrawing();
        return;
      }

      if (state.completed) {
        state.vertices = [];
        state.completed = false;
      }

      state.vertices.push(event.latlng);
      renderDrawing();
    });

    map.on("mousemove", function(event) {
      if (!state.mode || state.mode === "point" || state.completed) {
        return;
      }

      state.cursorLatLng = event.latlng;
      renderDrawing();
    });

    map.on("dblclick", function(event) {
      if (state.mode && state.mode !== "point") {
        if (event && event.originalEvent) {
          L.DomEvent.stop(event.originalEvent);
        }
        finishDrawing({ copy: true });
      }
    });

    map.on("contextmenu", function(event) {
      if (state.mode && state.mode !== "point") {
        if (event && event.originalEvent) {
          L.DomEvent.stop(event.originalEvent);
        }
        finishDrawing({ copy: true });
      }
    });

    editor.addEventListener("click", function(event) {
      event.preventDefault();
      event.stopPropagation();

      const modeButton = event.target.closest("[data-mode]");
      if (modeButton) {
        setMode(state.mode === modeButton.dataset.mode ? null : modeButton.dataset.mode);
        return;
      }

      const button = event.target.closest("[data-action]");
      if (!button) return;

      const action = button.dataset.action;

      if (action === "toggle-panel") {
        state.panelOpen = !state.panelOpen;
        syncPanelState();
        return;
      }

      if (action === "copy-current") {
        const feature = currentFeature();
        if (!feature) {
          flashFeedback("Nothing to copy.", "error");
          return;
        }

        copyText(JSON.stringify(feature, null, 2), `${feature.geometry.type} copied to clipboard.`);
        return;
      }

      if (action === "undo") {
        if (state.mode === "point") {
          state.lastLatLng = null;
        } else {
          state.vertices.pop();
        }
        renderDrawing();
        return;
      }

      if (action === "clear") {
        clearDrawing();
      }
    });

    updateModeButtons();
    syncPanelState();
    renderDrawing();
    return editor;
  }

  function applyFeatureLocale(layer, feature, layerConfig, lang) {
    const properties = feature.properties || {};
    const labelText = getFeatureLabelText(properties, layerConfig, lang);

    if (typeof layer.unbindTooltip === "function") {
      layer.unbindTooltip();
    }

    if (typeof layer.unbindPopup === "function") {
      layer.unbindPopup();
    }

    if (layerConfig.labels !== false && labelText && typeof layer.bindTooltip === "function") {
      const labelOptions = Object.assign({
        permanent: true,
        direction: "right",
        offset: [8, 0],
        className: "hmap-label"
      }, layerConfig.labelOptions || {});

      layer.bindTooltip(String(labelText), labelOptions);
    }

    const popupFields = resolveLocalizedValue(layerConfig.popupFields, lang, "en");
    const popupContent = buildPopupContent(properties, popupFields);
    if (popupContent && layerConfig.popup !== false) {
      layer.bindPopup(popupContent);
    }
  }

  function createGeoJsonLayer(layerConfig, geojson, lang, theme) {
    const markerOptions = Object.assign({
      radius: 3.5,
      fillColor: theme.accent,
      color: theme.ink,
      weight: 1.25,
      opacity: 1,
      fillOpacity: 1
    }, layerConfig.marker || {});

    return L.geoJSON(geojson, {
      style: function() {
        return layerConfig.style || {};
      },
      pointToLayer: function(feature, latlng) {
        if (layerConfig.kind === "point" || !layerConfig.kind) {
          return L.circleMarker(latlng, markerOptions);
        }

        return L.marker(latlng);
      },
      onEachFeature: function(feature, layer) {
        applyFeatureLocale(layer, feature, layerConfig, lang);
      }
    });
  }

  function isPointFeatureVisible(feature, bounds) {
    if (!feature || !feature.geometry || feature.geometry.type !== "Point") {
      return false;
    }

    const coordinates = feature.geometry.coordinates || [];
    if (coordinates.length < 2) {
      return false;
    }

    return bounds.contains([coordinates[1], coordinates[0]]);
  }

  function normalizeReferenceToken(value) {
    return String(value || "")
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-")
      .replace(/[^a-z0-9-]/g, "");
  }

  const REFERENCE_ICON_MAP = {
    settlement: { icon: "city", color: "#767676" },
    "settlement-modern": { icon: "city", color: "#767676" },
    "archaeological-site": { icon: "ruins", color: "#8b6f47" },
    sanctuary: { icon: "sanctuary", color: "#7a3db8" },
    "temple-2": { icon: "temple", color: "#5b4bc4" },
    temple: { icon: "temple", color: "#5b4bc4" },
    theatre: { icon: "theatre", color: "#00897b" },
    theater: { icon: "theatre", color: "#00897b" },
    stadium: { icon: "stadium", color: "#00897b" },
    gymnasium: { icon: "civic", color: "#00897b" },
    agora: { icon: "civic", color: "#00897b" },
    stoa: { icon: "civic", color: "#00897b" },
    fort: { icon: "fort", color: "#6d4c41" },
    fortification: { icon: "fort", color: "#6d4c41" },
    wall: { icon: "fort", color: "#6d4c41" },
    gate: { icon: "gate", color: "#6d4c41" },
    tower: { icon: "tower", color: "#6d4c41" },
    cemetery: { icon: "burial", color: "#455a64" },
    necropolis: { icon: "burial", color: "#455a64" },
    tomb: { icon: "burial", color: "#455a64" },
    island: { icon: "island", color: "#1e88e5" },
    river: { icon: "river", color: "#1e88e5" },
    mountain: { icon: "mountain", color: "#546e7a" },
    hill: { icon: "hill", color: "#546e7a" },
    cave: { icon: "cave", color: "#546e7a" },
    region: { icon: "region", color: "#f9a825" },
    province: { icon: "region", color: "#f9a825" },
    road: { icon: "road", color: "#3949ab" },
    station: { icon: "road", color: "#3949ab" },
    harbor: { icon: "harbor", color: "#039be5" },
    port: { icon: "harbor", color: "#039be5" }
  };

  const REFERENCE_CATEGORY_FALLBACK = {
    settlement: { icon: "city", color: "#767676" },
    sanctuary: { icon: "sanctuary", color: "#7a3db8" },
    temple: { icon: "temple", color: "#5b4bc4" },
    fortification: { icon: "fort", color: "#6d4c41" },
    civic: { icon: "civic", color: "#00897b" },
    burial: { icon: "burial", color: "#455a64" },
    infrastructure: { icon: "road", color: "#3949ab" },
    "natural-feature": { icon: "landscape", color: "#1e88e5" },
    "admin-region": { icon: "region", color: "#f9a825" },
    unknown: { icon: "dot", color: "#757575" }
  };

  function resolveReferenceTypeKey(properties) {
    const placeTypeKey = normalizeReferenceToken(properties.primaryPlaceType);
    const categoryKey = normalizeReferenceToken(properties.category);
    const markerKey = normalizeReferenceToken(properties.marker);

    const aliases = {
      "city-gate": "gate",
      "gate-2": "gate",
      "tower-defensive": "tower",
      "tower-single": "tower",
      "wall-2": "wall",
      "city-wall": "wall",
      "defensive-wall": "wall",
      "fort-2": "fort",
      "church-2": "temple-2",
      church: "temple",
      shrine: "sanctuary",
      basilica: "temple",
      plain: "region",
      district: "region",
      territory: "region",
      valley: "landscape",
      spring: "landscape",
      lake: "landscape",
      bridge: "bridge",
      aqueduct: "aqueduct",
      road: "road",
      harbor: "harbor",
      port: "port",
      settlement: "settlement",
      "archaeological-site": "archaeological-site"
    };

    return aliases[placeTypeKey] || placeTypeKey || aliases[categoryKey] || categoryKey || aliases[markerKey] || markerKey || "unknown";
  }

  function getPlaceStyle(properties) {
    const props = properties || {};
    const categoryKey = normalizeReferenceToken(props.category);
    const typeKey = resolveReferenceTypeKey(props);
    const base = REFERENCE_ICON_MAP[typeKey]
      || REFERENCE_CATEGORY_FALLBACK[categoryKey]
      || REFERENCE_CATEGORY_FALLBACK.unknown;
    const priority = normalizeReferenceToken(props.priority);

    if (priority === "major") {
      return Object.assign({ typeKey: typeKey }, base, { radius: 8, weight: 2, fillOpacity: 0.95 });
    }

    if (priority === "notable") {
      return Object.assign({ typeKey: typeKey }, base, { radius: 6, weight: 1.5, fillOpacity: 0.85 });
    }

    return Object.assign({ typeKey: typeKey }, base, { radius: 4, weight: 1, fillOpacity: 0.75 });
  }

  function getReferencePriority(feature) {
    const properties = feature && feature.properties ? feature.properties : {};
    return normalizeReferenceToken(properties.priority) || "notable";
  }

  function getReferenceKeepTier(feature, keepRules) {
    const properties = feature && feature.properties ? feature.properties : {};
    const id = normalizeLabelValue(properties.id);
    if (!id || !keepRules) {
      return "";
    }

    if (keepRules.coreKeep && keepRules.coreKeep.has(id)) {
      return "core_keep";
    }

    if (keepRules.majorKeep && keepRules.majorKeep.has(id)) {
      return "major_keep";
    }

    return "";
  }

  function getReferenceSortRank(feature, keepRules) {
    const keepTier = getReferenceKeepTier(feature, keepRules);
    if (keepTier === "core_keep") {
      return 0;
    }

    if (keepTier === "major_keep") {
      return 1;
    }

    const priorityOrder = {
      major: 2,
      notable: 3
    };
    const priority = priorityOrder[getReferencePriority(feature)];
    return Number.isFinite(priority) ? priority : 9;
  }

  function compareReferenceFeatures(a, b, keepRules) {
    const aRank = getReferenceSortRank(a, keepRules);
    const bRank = getReferenceSortRank(b, keepRules);

    if (aRank !== bRank) {
      return aRank - bRank;
    }

    const aTitle = (((a || {}).properties || {}).title || "").toLowerCase();
    const bTitle = (((b || {}).properties || {}).title || "").toLowerCase();
    return aTitle.localeCompare(bTitle);
  }

  function getReferenceSvgMarkup(style) {
    const size = Math.max(14, Math.round(style.radius * 2 + 4));
    const strokeWidth = style.weight >= 2 ? 1.75 : 1.45;
    const common = `fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"`;
    let body = "";

    switch (style.icon) {
      case "city":
        body = '<circle cx="12" cy="12" r="2.3" fill="currentColor"/>';
        break;
      case "ruins":
        body = `<path d="M6 18h12M8 18v-6m4 6v-4m4 4V9M7 10h2m6 1h2" ${common}/>`;
        break;
      case "temple":
        body = `<path d="M6 10h12M7 10l5-3 5 3M7 16v-4m3 4v-4m4 4v-4m3 4v-4M5 17h14" ${common}/>`;
        break;
      case "sanctuary":
        body = `<circle cx="12" cy="9" r="1.6" fill="currentColor"/><path d="M7 17c1.3-2.8 3.1-4.2 5-4.2S15.7 14.2 17 17M9 12h6" ${common}/>`;
        break;
      case "theatre":
        body = `<path d="M7 15a5 5 0 0 1 10 0M8.5 15a3.5 3.5 0 0 1 7 0M10 15a2 2 0 0 1 4 0M7 17h10" ${common}/>`;
        break;
      case "stadium":
        body = `<rect x="6.5" y="8.5" width="11" height="7" rx="3.5" ${common}/><path d="M9 12h6" ${common}/>`;
        break;
      case "civic":
        body = `<path d="M8 16v-5m4 5v-7m4 7v-5M7 17h10M9 9h6" ${common}/>`;
        break;
      case "fort":
        body = `<path d="M7 17V9h2v2h2V9h2v2h2V9h2v8M7 17h10" ${common}/>`;
        break;
      case "gate":
        body = `<path d="M8 17V9h8v8M10.5 17v-4a1.5 1.5 0 0 1 3 0v4" ${common}/>`;
        break;
      case "tower":
        body = `<path d="M10 17V9h4v8M9 9h6M10 12h4M9 17h6" ${common}/>`;
        break;
      case "burial":
        body = `<path d="M10 17v-6a2 2 0 0 1 4 0v6M9 17h6M11 12h2" ${common}/>`;
        break;
      case "island":
        body = `<path d="M7 15c1.5-2.2 2.9-3.2 5-3.2 1.8 0 3.2 1 5 3.2M7 17c1.6.6 3 .6 5 0 1.8-.6 3.4-.6 5 0" ${common}/>`;
        break;
      case "river":
        body = `<path d="M9 7c2 1.2 1.2 2.5 0 3.9s-1.3 2.6 3 5.1" ${common}/>`;
        break;
      case "mountain":
      case "hill":
      case "cave":
        body = `<path d="M7 17 11 11l2 3 2-5 3 8" ${common}/>`;
        break;
      case "region":
        body = `<path d="M8 8.5 15.5 9.5 17 13.5 13.8 17 8.5 16 6.8 11.5Z" ${common}/>`;
        break;
      case "road":
        body = `<path d="M9 17c.8-3.5 1.8-5 4-8 1-1.2 1.8-2 3-3" ${common}/>`;
        break;
      case "harbor":
        body = `<path d="M12 7v7M9 10c1 .8 2 1.2 3 1.2s2-.4 3-1.2M9 14c0 1.7 1.3 3 3 3s3-1.3 3-3" ${common}/>`;
        break;
      case "landscape":
        body = `<circle cx="15.8" cy="8.2" r="1.4" fill="currentColor"/><path d="M7 17c1.8-2.4 3.1-3.5 4.8-3.5 1.4 0 2.3.8 5.2-1.8" ${common}/>`;
        break;
      default:
        body = '<circle cx="12" cy="12" r="2.2" fill="currentColor"/>';
        break;
    }

    return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true">${body}</svg>`;
  }

  function getPleiadesEntry(id, config) {
    if (!config || !["string", "number"].includes(typeof id) || !/^[1-9]\d*$/.test(String(id))) return null;
    const key = String(id);
    if (config.withdrawn?.includes(key)) return { status: "withdrawn", url: null };
    const errata = config.errata?.includes(key);
    return {
      status: errata ? "errata" : "place",
      url: `https://pleiades.stoa.org/${errata ? "errata" : "places"}/${key}`
    };
  }

  function placeTitle(properties) {
    return properties.title && properties.title !== "Untitled" ? properties.title : `未命名地点 #${properties.id}`;
  }

  function describeLocation(point, cities) {
    let nearest;
    let distance = Infinity;
    for (const city of cities) {
      const meters = point.distanceTo(city.coords);
      if (meters < distance) {
        nearest = city.name;
        distance = meters;
      }
    }
    if (!nearest) return "";
    return distance < 1000 ? `距${nearest}不足 1 公里` : `距${nearest}直线约 ${Math.round(distance / 1000)} 公里`;
  }

  function createPlaceCard(properties, category, entry, local, latlng, cities) {
    const card = document.createElement("div");
    const title = placeTitle(properties);
    const name = document.createElement("div");
    name.className = "hmap-place-title";
    name.textContent = local ? `${local[0]} · ${title}` : title;
    const note = document.createElement("div");
    note.className = "hmap-place-note";
    note.textContent = local?.[1] || `坐标：${latlng.lat.toFixed(4)}°, ${latlng.lng.toFixed(4)}°`;
    card.append(name);
    if (!local && cities?.length) {
      const location = document.createElement("div");
      location.textContent = describeLocation(latlng, cities);
      card.append(location);
    }
    card.append(note);
    const aliases = [...new Set(properties.names || [])].filter(value => value && value !== "Untitled" && value !== title);
    if (aliases.length) {
      const names = document.createElement("div");
      names.textContent = `又名：${aliases.slice(0, 3).join("、")}`;
      card.append(names);
    }
    const type = document.createElement("span");
    type.textContent = category;
    const source = document.createElement(entry.url ? "a" : "span");
    if (entry.url) {
      source.href = entry.url;
      source.target = "_blank";
      source.rel = "noopener noreferrer";
      source.textContent = entry.status === "errata" ? "Pleiades 勘误 ↗" : "Pleiades ↗";
    } else {
      source.textContent = "Pleiades 词条已撤回";
    }
    card.append(type, " · ", source);
    return card;
  }

  function createReferenceMarker(feature, latlng, layerConfig) {
    const properties = feature && feature.properties ? feature.properties : {};
    const style = getPlaceStyle(properties);
    const priority = getReferencePriority(feature);
    const keepTier = getReferenceKeepTier(feature, layerConfig && layerConfig.keepRules);
    const markerSize = Math.max(14, Math.round(style.radius * 2 + 4));
    const iconHtml = [
      `<span class="hmap-ref-icon hmap-ref-icon--${style.icon} hmap-ref-icon--priority-${priority}"`,
      ` style="--hmap-ref-color:${style.color};--hmap-ref-size:${markerSize}px">`,
      getReferenceSvgMarkup(style),
      "</span>"
    ].join("");

    const entry = getPleiadesEntry(properties.id, layerConfig.pleiades);
    const marker = L.marker(latlng, {
      icon: L.divIcon({
        className: "hmap-ref-marker-wrap",
        html: iconHtml,
        iconSize: [markerSize, markerSize],
        iconAnchor: [Math.round(markerSize / 2), Math.round(markerSize / 2)]
      }),
      keyboard: Boolean(entry),
      zIndexOffset: keepTier === "core_keep" ? 600 : priority === "major" ? 400 : 200
    });
    if (entry) {
      const title = getFeatureLabelText(properties, layerConfig) || `Pleiades ${properties.id}`;
      const category = getReferenceFilterLabel(style.icon);
      marker.on("add", () => marker.getElement().setAttribute("aria-label", `${title}，${category}`));
      const local = layerConfig.pleiades.zh?.[properties.id];
      let card;
      marker.bindPopup(() => {
        if (!card) card = createPlaceCard(properties, category, entry, local, marker.getLatLng(), layerConfig.cities);
        return card;
      }, { className: "hmap-place-card", maxWidth: 232, autoPanPaddingTopLeft: [5, 46], offset: [0, -6] });
      if (!local && entry.url && layerConfig.notesUrl) {
        marker.on("popupopen", async ({ popup }) => {
          try {
            const notes = await fetchJson(layerConfig.notesUrl);
            const note = card.querySelector(".hmap-place-note");
            if (notes[properties.id] && note.textContent !== notes[properties.id]) {
              note.textContent = notes[properties.id];
              if (popup.isOpen()) popup.update();
            }
          } catch {
            // Keep coordinates and source available; fetchJson retries on next open.
          }
        });
      }
    }
    return marker;
  }

  function getReferenceFeatureKey(feature) {
    const properties = feature && feature.properties ? feature.properties : {};
    // Anonymous features also have stable object identity in the per-layer index.
    return properties.id == null || properties.id === "" ? feature : String(properties.id);
  }

  function getReferenceFilterLabel(icon) {
    const labels = {
      city: "城市", ruins: "遗址", sanctuary: "圣所", temple: "神庙",
      theatre: "剧场", stadium: "体育场", civic: "公共建筑", fort: "堡垒",
      gate: "城门", tower: "塔楼", burial: "墓地", island: "岛屿",
      river: "河流", mountain: "山峰", hill: "丘陵", cave: "洞穴",
      region: "地区", road: "道路", harbor: "港口", landscape: "地貌", dot: "其他"
    };

    return labels[icon] || icon;
  }

  function getReferenceFilterIconMarkup(icon) {
    const style = {
      icon: icon,
      radius: 6,
      weight: 1.4
    };
    return getReferenceSvgMarkup(style);
  }

  function getReferenceFilterGroups(options) {
    const groups = [
      ["聚落与交通", ["city", "harbor", "road"]],
      ["宗教与遗迹", ["temple", "sanctuary", "ruins", "burial"]],
      ["公共建筑", ["theatre", "stadium", "civic"]],
      ["军事设施", ["fort", "gate", "tower"]],
      ["地理与地貌", ["region", "island", "river", "mountain", "hill", "cave", "landscape"]]
    ];
    const remaining = new Set(options.map(option => option.icon));
    const result = groups.map(([name, icons]) => [name, icons.filter(icon => remaining.delete(icon))]);
    if (remaining.size) result.push(["其他", Array.from(remaining)]);
    return result.filter(([, icons]) => icons.length);
  }

  function indexReferenceFeatures(geojson, keepRules) {
    const index = new Map();
    for (const feature of geojson.features || []) {
      const icon = getPlaceStyle(feature.properties).icon;
      if (!index.has(icon)) index.set(icon, []);
      index.get(icon).push(feature);
    }
    for (const features of index.values()) {
      features.sort((a, b) => compareReferenceFeatures(a, b, keepRules));
    }
    return index;
  }

  function collectReferenceIcons(index) {
    const order = {
      city: 0,
      temple: 1,
      sanctuary: 2,
      fort: 3,
      gate: 4,
      tower: 5,
      theatre: 6,
      stadium: 7,
      civic: 8,
      harbor: 9,
      road: 10,
      region: 11,
      landscape: 12,
      mountain: 13,
      hill: 14,
      river: 15,
      island: 16,
      cave: 17,
      burial: 18,
      ruins: 19,
      dot: 20
    };

    return Array.from(index.entries()).sort(function(a, b) {
      const aOrder = Object.prototype.hasOwnProperty.call(order, a[0]) ? order[a[0]] : 999;
      const bOrder = Object.prototype.hasOwnProperty.call(order, b[0]) ? order[b[0]] : 999;
      if (aOrder !== bOrder) {
        return aOrder - bOrder;
      }
      return a[0].localeCompare(b[0]);
    }).map(function(entry) {
      return { icon: entry[0], count: entry[1].length };
    });
  }

  function getReferenceDeclutterRadius(map, layerConfig) {
    if (layerConfig && layerConfig.declutter && typeof layerConfig.declutter.radius === "number") {
      return layerConfig.declutter.radius;
    }

    const currentZoom = map.getZoom();
    if (currentZoom <= 6) return 54;
    if (currentZoom <= 7) return 46;
    if (currentZoom <= 8) return 38;
    if (currentZoom <= 9) return 30;
    return 22;
  }

  // Each bucket is already in priority order. Only accepted points occupy space.
  function getSparseReferenceFeatures(map, features, layerConfig, keepRules, maxVisible) {
    const minDistance = getReferenceDeclutterRadius(map, layerConfig);
    const bounds = map.getBounds().pad(0.2);
    const occupied = [];
    const kept = [];
    for (const feature of features) {
      if (kept.length >= maxVisible) break;
      if (!isPointFeatureVisible(feature, bounds)) continue;
      const [lng, lat] = feature.geometry.coordinates;
      const point = map.latLngToContainerPoint([lat, lng]);
      if (getReferenceKeepTier(feature, keepRules) !== "core_keep" && occupied.some(function(existing) {
        const dx = existing.x - point.x;
        const dy = existing.y - point.y;
        return dx * dx + dy * dy < minDistance * minDistance;
      })) continue;
      occupied.push(point);
      kept.push(feature);
    }
    return kept;
  }

  function createViewerLayout(el, mapId) {
    const wrapper = el.closest(".hmap-wrapper");
    if (!wrapper) {
      return null;
    }

    const inlineShell = document.createElement("div");
    inlineShell.className = "hmap-viewer-inline-shell";
    wrapper.insertBefore(inlineShell, el);
    inlineShell.appendChild(el);

    const modal = document.createElement("div");
    modal.className = "hmap-viewer-modal";
    modal.hidden = true;
    modal.innerHTML = [
      '<div class="hmap-viewer-modal__backdrop"></div>',
      '<div class="hmap-viewer-modal__dialog" role="dialog" aria-modal="true" aria-label="历史地图">',
      '  <div class="hmap-viewer-modal__map-shell"></div>',
      "</div>"
    ].join("");

    const dialog = modal.querySelector(".hmap-viewer-modal__dialog");
    const mapShell = modal.querySelector(".hmap-viewer-modal__map-shell");
    const backdrop = modal.querySelector(".hmap-viewer-modal__backdrop");
    const listeners = [];
    let resizeObserver = null;
    const state = {
      open: false
    };

    function notify() {
      listeners.forEach(function(listener) {
        listener(state.open);
      });
    }

    function syncInlineShellHeight() {
      if (state.open) {
        inlineShell.style.removeProperty("--hmap-shell-height");
        return;
      }

      const rect = el.getBoundingClientRect();
      if (rect.height > 0) {
        inlineShell.style.setProperty("--hmap-shell-height", `${Math.round(rect.height)}px`);
      }
    }

    function syncDom() {
      document.body.classList.toggle("hmap-viewer-body", state.open);
      modal.hidden = !state.open;

      if (state.open) {
        if (!modal.parentNode) {
          document.body.appendChild(modal);
        }
        mapShell.appendChild(el);
      } else {
        inlineShell.appendChild(el);
        if (modal.parentNode) {
          modal.remove();
        }
      }

      syncInlineShellHeight();
    }

    function open() {
      if (state.open) {
        return;
      }

      state.open = true;
      syncDom();
      notify();
    }

    function close() {
      if (!state.open) {
        return;
      }

      state.open = false;
      syncDom();
      notify();
    }

    function toggle() {
      if (state.open) {
        close();
      } else {
        open();
      }
    }

    function handleKeydown(event) {
      if (event.key === "Escape" && state.open) {
        close();
      }
    }

    backdrop.addEventListener("click", close);
    window.addEventListener("keydown", handleKeydown);
    window.addEventListener("resize", syncInlineShellHeight);

    if (typeof window.ResizeObserver === "function") {
      resizeObserver = new window.ResizeObserver(function() {
        syncInlineShellHeight();
      });
      resizeObserver.observe(el);
    }

    syncInlineShellHeight();

    return {
      wrapper: wrapper,
      inlineShell: inlineShell,
      modal: modal,
      shell: dialog,
      isOpen: function() {
        return state.open;
      },
      getToggleHost: function() {
        return state.open ? dialog : inlineShell;
      },
      onChange: function(listener) {
        if (typeof listener === "function") {
          listeners.push(listener);
        }
      },
      syncInlineShellHeight: syncInlineShellHeight,
      open: open,
      close: close,
      toggle: toggle
    };
  }

  function renderViewerToggle(el, layout) {
    if (!layout) {
      return;
    }

    [el, el.parentElement, layout.wrapper, layout.shell].filter(Boolean).forEach(function(node) {
      const existing = node.querySelector(".hmap-viewer-toggle");
      if (existing) {
        existing.remove();
      }
    });

    const button = document.createElement("button");
    button.type = "button";
    button.className = "hmap-viewer-toggle";
    button.innerHTML = getViewerToggleMarkup();

    function mountButton() {
      const host = (layout.getToggleHost && layout.getToggleHost()) || el.parentElement || el;
      if (host && button.parentNode !== host) {
        host.appendChild(button);
      }
    }

    function syncState() {
      const expanded = layout.isOpen();
      mountButton();
      button.classList.toggle("is-open", expanded);
      button.title = expanded ? "收起大图" : "放大地图";
      button.setAttribute("aria-label", expanded ? "收起大图" : "放大地图");
      button.setAttribute("aria-expanded", expanded ? "true" : "false");
    }

    button.addEventListener("click", function() {
      layout.toggle();
    });

    layout.onChange(function() {
      syncState();
      button.focus({ preventScroll: true });
    });
    syncState();
    stopDomEventPropagation(button);
  }

  function renderPlaceSearch(layout, records, bounds, select) {
    const root = document.createElement("div");
    root.className = "hmap-search";
    root.innerHTML = `
      <button type="button" class="hmap-search__toggle" aria-label="搜索地点" aria-expanded="false">
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true">
          <circle cx="6.5" cy="6.5" r="4.5"/><path d="m10 10 4 4"/>
        </svg>
      </button>
      <div class="hmap-search__panel" hidden>
        <input type="search" aria-label="地名、别名或 Pleiades 编号" placeholder="地名、别名或编号" autocomplete="off">
        <div role="status"></div>
        <div class="hmap-search__results"></div>
      </div>`;
    const toggle = root.querySelector("button");
    const panel = root.querySelector(".hmap-search__panel");
    const input = root.querySelector("input");
    const status = root.querySelector('[role="status"]');
    const list = root.querySelector(".hmap-search__results");
    let index;

    function render() {
      const token = normalizeSearchToken(input.value);
      const matches = searchPlaces(index, token, 11);
      list.replaceChildren();
      list.scrollTop = 0;
      status.textContent = !token ? `本图范围内 ${index.length} 个地点 · 全部类型`
        : !matches.length ? "本图范围内未找到地点" : matches.length > 10 ? "仅显示前 10 项" : `${matches.length} 个地点`;
      matches.slice(0, 10).forEach(record => {
        const p = record.properties;
        const button = document.createElement("button");
        button.type = "button";
        const alias = (p.names || []).find(value => normalizeSearchToken(value).includes(token) && value !== p.title);
        button.textContent = [record.local?.[0], placeTitle(p), alias].filter(Boolean).join(" · ");
        const detail = document.createElement("span");
        detail.textContent = `${getReferenceFilterLabel(getPlaceStyle(p).icon)} · #${p.id}`;
        button.append(detail);
        button.addEventListener("click", () => {
          setOpen(false);
          toggle.focus({ preventScroll: true });
          select(record);
        });
        list.append(button);
      });
    }

    function closeOutside(event) {
      if (!root.contains(event.target)) setOpen(false);
    }
    function setOpen(open) {
      panel.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (open) {
        if (!index) index = buildPlaceIndex(records, bounds);
        render();
        input.focus({ preventScroll: true });
        input.select();
        document.addEventListener("pointerdown", closeOutside, true);
      } else {
        document.removeEventListener("pointerdown", closeOutside, true);
      }
    }
    toggle.addEventListener("click", () => setOpen(panel.hidden));
    input.addEventListener("input", render);
    root.addEventListener("focusout", event => {
      if (event.relatedTarget && !root.contains(event.relatedTarget)) setOpen(false);
    });
    root.addEventListener("keydown", event => {
      if (panel.hidden) return;
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        toggle.focus({ preventScroll: true });
      } else if (event.key === "Enter" && event.target === input) {
        event.preventDefault();
        list.firstElementChild?.click();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const down = event.key === "ArrowDown";
        const next = event.target === input ? (down ? list.firstElementChild : list.lastElementChild)
          : down ? event.target.nextElementSibling : event.target.previousElementSibling;
        (next || input).focus();
      }
    });
    function mount() {
      setOpen(false);
      layout.getToggleHost().appendChild(root);
    }
    mount();
    layout.onChange(mount);
    stopDomEventPropagation(root);
  }

  function renderReferenceFilterControl(el, state, layout) {
    if (state.options.length < 2) return;
    const root = document.createElement("div");
    root.className = "hmap-ref-filter";
    root.innerHTML = `
      <button type="button" class="hmap-ref-filter__toggle" aria-expanded="false">
        <span class="hmap-ref-filter__current"></span>
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path d="m4 6 4 4 4-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>
        </svg>
      </button>
      <div class="hmap-ref-filter__panel" role="group" aria-label="地点类型" hidden>
        ${getReferenceFilterGroups(state.options).map(([group, icons]) => `
          <div class="hmap-ref-filter__group" role="group" aria-label="${group}">
            <div class="hmap-ref-filter__group-title">${group}</div>
            ${icons.map(icon => `
              <button type="button" class="hmap-ref-filter__chip" data-filter="${icon}">
                ${getReferenceFilterIconMarkup(icon)}<span>${getReferenceFilterLabel(icon)}</span>
              </button>`).join("")}
          </div>`).join("")}
      </div>`;
    const toggle = root.querySelector(".hmap-ref-filter__toggle");
    const current = root.querySelector(".hmap-ref-filter__current");
    const panel = root.querySelector(".hmap-ref-filter__panel");
    const buttons = Array.from(root.querySelectorAll("[data-filter]"));

    function syncButtons() {
      current.textContent = getReferenceFilterLabel(state.selectedIcon);
      toggle.setAttribute("aria-label", `地点类型：${current.textContent}`);
      buttons.forEach(function(button) {
        const selected = state.selectedIcon === button.dataset.filter;
        button.classList.toggle("is-active", selected);
        button.setAttribute("aria-pressed", String(selected));
      });
    }

    function closeOutside(event) {
      if (!root.contains(event.target)) setOpen(false);
    }

    function setOpen(open) {
      panel.hidden = !open;
      toggle.setAttribute("aria-expanded", String(open));
      if (open) {
        document.addEventListener("pointerdown", closeOutside, true);
        const selected = panel.querySelector(".is-active");
        selected.focus({ preventScroll: true });
        panel.scrollTop = selected.offsetTop - (panel.clientHeight - selected.offsetHeight) / 2;
      } else {
        document.removeEventListener("pointerdown", closeOutside, true);
      }
    }

    toggle.addEventListener("click", () => setOpen(panel.hidden));
    root.addEventListener("focusout", event => {
      if (event.relatedTarget && !root.contains(event.relatedTarget)) setOpen(false);
    });
    root.addEventListener("keydown", event => {
      if (panel.hidden || event.key !== "Escape") return;
      event.stopPropagation();
      setOpen(false);
      toggle.focus({ preventScroll: true });
    });
    panel.addEventListener("click", function(event) {
      const button = event.target.closest("[data-filter]");
      if (!button) return;
      setOpen(false);
      toggle.focus({ preventScroll: true });
      if (state.selectedIcon === button.dataset.filter) return;
      state.selectedIcon = button.dataset.filter;
      state.focused = null;
      state.listeners.forEach(listener => listener());
    });

    function mount() {
      setOpen(false);
      const host = layout && layout.getToggleHost ? layout.getToggleHost() : el.parentElement || el;
      host.appendChild(root);
    }
    state.listeners.push(syncButtons);
    mount();
    if (layout) layout.onChange(mount);
    stopDomEventPropagation(root);
  }

  function getReferenceLabelClassName(feature, layerConfig) {
    const properties = feature && feature.properties ? feature.properties : {};
    const style = getPlaceStyle(properties);
    const priority = getReferencePriority(feature);
    const baseClassName = (layerConfig.labelOptions && layerConfig.labelOptions.className) || "hmap-ref-label";
    return `${baseClassName} hmap-ref-label--${style.icon} hmap-ref-label--priority-${priority}`;
  }

  // Rows arrive in keep-tier order. Reserve every point before placing any text.
  function placeReferenceLabels(rows, size, controls = []) {
    const occupied = rows.map(({ x, y }) => ({ left: x - 8, top: y - 8, right: x + 8, bottom: y + 8 }));
    occupied.push(...controls);
    return rows.map(({ x, y, width, height }) => {
      if (!width || !height || x < 0 || y < 0 || x > size.x || y > size.y) return null;
      const centeredX = x - Math.round(width / 2);
      const centeredY = y - Math.round(height / 2);
      const gap = 11;
      for (const [left, top] of [
        [centeredX, y - gap - height], [centeredX, y + gap],
        [x + gap, centeredY], [x - gap - width, centeredY]
      ]) {
        const right = left + width;
        const bottom = top + height;
        if (left < 2 || top < 2 || right > size.x - 2 || bottom > size.y - 2) continue;
        if (occupied.some(box => left < box.right + 2 && right > box.left - 2 &&
          top < box.bottom + 2 && bottom > box.top - 2)) continue;
        occupied.push({ left, top, right, bottom });
        return { left, top };
      }
      return null;
    });
  }

  function getMapControlBounds(container) {
    const host = container.closest(".hmap-viewer-inline-shell, .hmap-viewer-modal__dialog") || container;
    const origin = container.getBoundingClientRect();
    const controls = host.querySelectorAll(".hmap-viewer-toggle, .hmap-search__toggle, .hmap-ref-filter__toggle, .hmap-attribution, .hmap-editor, .hmap-tile-warning:not([hidden])");
    return Array.from(controls, control => {
      const rect = control.getBoundingClientRect();
      return {
        left: rect.left - origin.left, right: rect.right - origin.left,
        top: rect.top - origin.top, bottom: rect.bottom - origin.top
      };
    });
  }

  function layoutReferenceLabels(map, markers, controls) {
    // Batch layout reads before writes. Hidden labels remain measurable after panning.
    const rows = markers.map(marker => {
      const point = map.latLngToContainerPoint(marker.getLatLng());
      const tooltip = marker.getTooltip();
      const element = tooltip && tooltip.getElement();
      return {
        x: point.x, y: point.y, element,
        width: element ? element.offsetWidth : 0,
        height: element ? element.offsetHeight : 0
      };
    });
    const positions = placeReferenceLabels(rows, map.getSize(), controls);
    rows.forEach(({ element, x, y, width, height }, i) => {
      if (!element) return;
      const position = positions[i];
      const icon = markers[i].getElement();
      const title = position ? "" : element.textContent;
      if (icon && icon.title !== title) icon.title = title;
      element.style.visibility = position ? "" : "hidden";
      if (!position) return;
      // Offset the top-centered tooltip without replacing Leaflet's pan transform.
      element.style.marginLeft = `${position.left - x + Math.round(width / 2)}px`;
      element.style.marginTop = `${position.top - y + height}px`;
    });
  }

  function mountReferenceLayer(map, geojson, index, layerConfig, referenceState, keepRules, focusRegistry) {
    const sourceFeatures = Array.isArray(geojson.features) ? geojson.features : [];
    const featureLayer = L.layerGroup().addTo(map);
    const markerConfig = Object.assign({}, layerConfig, { keepRules });
    if (layerConfig.popup === false || referenceState.editing) markerConfig.pleiades = null;
    const verified = markerConfig.pleiades?.zh;
    if (verified) {
      markerConfig.cities = (index.get("city") || [])
        .filter(({ properties }) => verified[properties.id])
        .map(({ properties, geometry }) => ({
          name: verified[properties.id][0], coords: [geometry.coordinates[1], geometry.coordinates[0]]
        }));
    }
    const active = new Map();

    function focus(feature) {
      referenceState.focused = feature;
      referenceState.selectedIcon = getPlaceStyle(feature.properties).icon;
      referenceState.listeners.forEach(listener => listener());
      const marker = active.get(getReferenceFeatureKey(feature));
      if (!marker || !marker.getPopup()) return false;
      marker.openPopup();
      return true;
    }

    if (Array.isArray(focusRegistry)) {
      sourceFeatures.forEach(function(feature) {
        const coordinates = ((feature || {}).geometry || {}).coordinates || [];
        if (coordinates.length < 2) {
          return;
        }

        focusRegistry.push({
          feature, focus, local: markerConfig.pleiades?.zh?.[feature.properties.id],
          properties: (feature && feature.properties) || {},
          latlng: [coordinates[1], coordinates[0]]
        });
      });
    }

    const labelMinZoom = typeof layerConfig.labelMinZoom === "number" ? layerConfig.labelMinZoom : 10;
    const pointMinZoom = typeof layerConfig.pointMinZoom === "number" ? layerConfig.pointMinZoom : 8;
    const maxVisible = typeof layerConfig.maxVisible === "number" ? layerConfig.maxVisible : 400;
    const autoPlace = layerConfig.autoPlaceLabels && layerConfig.labelOptions?.permanent !== false;

    function render() {
      const zoom = map.getZoom();
      const showLabels = zoom >= labelMinZoom && layerConfig.labels !== false;
      const bucket = index.get(referenceState.selectedIcon) || [];
      const target = referenceState.focused;
      // Give the selected point first claim on space without changing the sorted index.
      const features = target && bucket.includes(target) ? [target, ...bucket.filter(f => f !== target)] : bucket;
      const visible = zoom < pointMinZoom ? [] :
        getSparseReferenceFeatures(map, features, layerConfig, keepRules, maxVisible);
      const next = new Map(visible.map(feature => [getReferenceFeatureKey(feature), feature]));
      for (const [key, marker] of active) {
        if (!next.has(key)) {
          featureLayer.removeLayer(marker);
          active.delete(key);
        }
      }

      const ordered = [];
      for (const [key, feature] of next) {
        let marker = active.get(key);
        if (!marker) {
          const [lng, lat] = feature.geometry.coordinates;
          marker = createReferenceMarker(feature, [lat, lng], markerConfig);
          active.set(key, marker);
          marker.addTo(featureLayer);
        }
        if (showLabels && !marker.getTooltip()) {
          const text = getFeatureLabelText(feature.properties, layerConfig);
          if (text) {
            const options = Object.assign({
              permanent: true, direction: "top", offset: [0, -6]
            }, layerConfig.labelOptions, { className: getReferenceLabelClassName(feature, layerConfig) });
            if (autoPlace) Object.assign(options, { direction: "top", offset: [0, 0] });
            marker.bindTooltip(String(text), options);
          }
        } else if (!showLabels && marker.getTooltip()) {
          marker.unbindTooltip();
          if (autoPlace && marker.getElement()) marker.getElement().title = "";
        }
        ordered.push(marker);
      }
      if (showLabels && autoPlace && ordered.length) {
        layoutReferenceLabels(map, ordered, getMapControlBounds(map.getContainer()));
      }
      if (referenceState.report) {
        // The rendering buffer extends beyond the viewport. Count only points on screen.
        const bounds = map.getBounds();
        const inView = ordered.some(marker => bounds.contains(marker.getLatLng()));
        referenceState.report(featureLayer, referenceState.selectedIcon, inView);
      }
    }

    let frame = null;
    map.on("moveend zoomend resize hmapcontrolchange", function() {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(function() {
        frame = null;
        render();
      });
    });
    referenceState.listeners.push(function() {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = null;
      render();
    });
  }

  function createReferenceReporter(status) {
    const visibleLayers = new Set();
    let category;
    return function(layer, icon, inView) {
      if (category !== icon) visibleLayers.clear();
      category = icon;
      if (inView) visibleLayers.add(layer);
      else visibleLayers.delete(layer);
      const message = visibleLayers.size ? "" : `当前视野暂无${getReferenceFilterLabel(icon)}标记`;
      if (status.textContent !== message) status.textContent = message;
    };
  }

  function mountReferenceLayers(map, el, references, layout, focusRegistry, report) {
    const referenceState = {
      options: [], selectedIcon: null, listeners: [], report,
      editing: Boolean(el.dataset?.mapId && isEditMode(el.dataset.mapId)), focused: null
    };
    for (const { layerConfig, geojson, keepRules } of references) {
      if (layerConfig.visible === false) continue;
      const index = indexReferenceFeatures(geojson, keepRules);
      collectReferenceIcons(index).forEach(function(option) {
        if (!referenceState.options.some(item => item.icon === option.icon)) {
          referenceState.options.push(option);
        }
      });
      mountReferenceLayer(map, geojson, index, layerConfig, referenceState, keepRules, focusRegistry);
    }
    const defaultOption = referenceState.options.find(option => option.icon === "city") || referenceState.options[0];
    if (!defaultOption) return;
    referenceState.selectedIcon = defaultOption.icon;
    renderReferenceFilterControl(el, referenceState, layout);
    referenceState.listeners.forEach(listener => listener());
  }

  function updateLayerLocale(geoLayer, layerConfig, lang) {
    if (!geoLayer || typeof geoLayer.eachLayer !== "function") {
      return;
    }

    geoLayer.eachLayer(function(layer) {
      if (layer && layer.feature) {
        applyFeatureLocale(layer, layer.feature, layerConfig, lang);
      }
    });
  }

  function renderLanguageSwitch(el, meta, layerEntries, activeLangRef) {
    if (!meta.labelToggle || !Array.isArray(meta.labelLanguages) || meta.labelLanguages.length < 2) {
      return;
    }

    const existing = el.querySelector(".hmap-lang-switch");
    if (existing) {
      existing.remove();
    }

    const labels = meta.labelLanguageLabels || {};
    const switcher = document.createElement("div");
    switcher.className = "hmap-lang-switch";

    meta.labelLanguages.forEach(function(lang) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "hmap-lang-switch__button";
      button.textContent = labels[lang] || lang.toUpperCase();

      if (lang === activeLangRef.value) {
        button.classList.add("is-active");
      }

      button.addEventListener("click", function() {
        activeLangRef.value = lang;
        Array.from(switcher.querySelectorAll(".hmap-lang-switch__button")).forEach(function(node) {
          node.classList.toggle("is-active", node === button);
        });
        layerEntries.forEach(function(entry) {
          updateLayerLocale(entry.layer, entry.config, activeLangRef.value);
        });
      });

      switcher.appendChild(button);
    });

    el.appendChild(switcher);
  }

  function applyBoundsConstraints(map, meta) {
    if (!Array.isArray(meta.maxBounds) || meta.maxBounds.length !== 2) {
      return;
    }

    const bounds = L.latLngBounds(meta.maxBounds);
    map.setMaxBounds(bounds);

    if (typeof meta.maxBoundsViscosity === "number") {
      map.options.maxBoundsViscosity = meta.maxBoundsViscosity;
    }

    const enforceBoundsMinZoom = getActiveBoolean(meta, "enforceBoundsMinZoom", true);
    if (!enforceBoundsMinZoom) {
      return;
    }

    const syncMinZoomToBounds = function() {
      const minZoomFromBounds = map.getBoundsZoom(bounds, false, L.point(20, 20));
      if (Number.isFinite(minZoomFromBounds)) {
        map.setMinZoom(minZoomFromBounds);
        if (map.getZoom() < minZoomFromBounds) {
          map.setZoom(minZoomFromBounds, { animate: false });
        }
      }
    };

    map.whenReady(syncMinZoomToBounds);
    map.on("resize", syncMinZoomToBounds);
  }

  async function initMap(el) {
    const mapId = el.dataset.mapId;
    if (!mapId) return;

    el.setAttribute("aria-busy", "true");
    const status = document.createElement("div");
    status.className = "hmap-status";
    status.setAttribute("role", "status");
    status.textContent = "正在加载地图…";
    el.appendChild(status);

    const basePath = toSiteUrl(`maps/${mapId}/`);
    const meta = await fetchJson(basePath + "meta.json");
    const view = meta.view || {};
    const isInteractive = meta.interactive !== false;
    const activeLangRef = {
      value: meta.defaultLabelLang || "en"
    };
    const theme = getMapTheme(el);
    const viewerLayout = createViewerLayout(el, mapId);
    syncViewerTheme(viewerLayout);

    const map = L.map(el, {
      zoomControl: false,
      attributionControl: meta.attributionControl === true,
      dragging: isInteractive,
      scrollWheelZoom: isInteractive,
      touchZoom: isInteractive,
      doubleClickZoom: isInteractive,
      boxZoom: false,
      keyboard: isInteractive,
      tap: isInteractive,
      zoomAnimation: false,
      fadeAnimation: false,
      markerZoomAnimation: false,
      inertia: false,
      preferCanvas: true
    }).setView(view.center || [0, 0], view.zoom || 2);

    const minZoom = getActiveZoom(meta, "minZoom");
    if (typeof minZoom === "number") {
      map.setMinZoom(minZoom);
    }

    const maxZoom = getActiveZoom(meta, "maxZoom");
    if (typeof maxZoom === "number") {
      map.setMaxZoom(maxZoom);
    }

    applyBoundsConstraints(map, meta);

    const activeTileLayer = getActiveTileLayerConfig(meta);
    if (activeTileLayer !== false) {
      const tileLayer = activeTileLayer || DEFAULT_TILE_LAYER;
      const tileOptions = Object.assign(
        {},
        DEFAULT_TILE_LAYER.options || {},
        {
          detectRetina: true,
          updateWhenIdle: true,
          updateWhenZooming: false
        },
        tileLayer.options || {}
      );
      const tiles = L.tileLayer(tileLayer.url || DEFAULT_TILE_LAYER.url, tileOptions);
      const warning = document.createElement("div");
      warning.className = "hmap-tile-warning";
      warning.setAttribute("role", "status");
      warning.hidden = true;
      warning.textContent = "底图暂不可用";
      el.appendChild(warning);
      let loadedTile = false;
      tiles.on("loading", () => { loadedTile = false; });
      tiles.on("tileload", () => { loadedTile = true; });
      tiles.on("load", () => {
        if (warning.hidden === loadedTile) return;
        warning.hidden = loadedTile;
        map.fire("hmapcontrolchange");
      });
      tiles.addTo(map);
    }

    const overlayMaps = {};
    const loadedLayers = [];
    const layerEntries = [];
    const searchable = isInteractive && !isEditMode(mapId);
    const referenceFocusRegistry = searchable || getFocusQuery() ? [] : null;
    const data = await loadMapData(basePath, meta, isEditMode(mapId));

    for (const { layerConfig, geojson } of data.layers) {
      const geoLayer = createGeoJsonLayer(layerConfig, geojson, activeLangRef.value, theme);

      if (layerConfig.visible !== false) {
        geoLayer.addTo(map);
      }

      loadedLayers.push(geoLayer);
      layerEntries.push({ layer: geoLayer, config: layerConfig });
      overlayMaps[layerConfig.label || layerConfig.file] = geoLayer;
    }

    if (meta.layerControl !== false && Object.keys(overlayMaps).length) {
      L.control.layers(null, overlayMaps, {
        collapsed: window.innerWidth < 820
      }).addTo(map);
    }

    if (Array.isArray(view.bounds) && view.bounds.length === 2) {
      map.fitBounds(view.bounds, {
        animate: false,
        padding: [20, 20]
      });
    } else if (meta.fitBounds !== false && loadedLayers.length) {
      const bounds = L.featureGroup(loadedLayers).getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, {
          animate: false,
          padding: [20, 20]
        });
      }
    }

    if (meta.scaleControl === true) {
      L.control.scale().addTo(map);
    }

    window.setTimeout(function() {
      map.invalidateSize(false);
      if (viewerLayout) {
        viewerLayout.syncInlineShellHeight();
      }
    }, 0);
    window.setTimeout(function() {
      map.invalidateSize(false);
      if (viewerLayout) {
        viewerLayout.syncInlineShellHeight();
      }
    }, 180);
    if (viewerLayout) {
      viewerLayout.onChange(function() {
        window.setTimeout(function() {
          map.invalidateSize(false);
          viewerLayout.syncInlineShellHeight();
        }, 0);
        window.setTimeout(function() {
          map.invalidateSize(false);
          viewerLayout.syncInlineShellHeight();
        }, 180);
      });
    }

    renderAttribution(el, meta);
    renderViewerToggle(el, viewerLayout);
    createEditor(map, el, mapId);
    renderLanguageSwitch(el, meta, layerEntries, activeLangRef);
    status.textContent = "";
    mountReferenceLayers(map, el, data.references, viewerLayout, referenceFocusRegistry, createReferenceReporter(status));
    if (searchable && referenceFocusRegistry.length) {
      const bounds = meta.maxBounds ? L.latLngBounds(meta.maxBounds) : null;
      renderPlaceSearch(viewerLayout, referenceFocusRegistry, bounds, record => focusMapRecord(map, record, activeLangRef));
    }
    applyFocusQuery(map, layerEntries, referenceFocusRegistry, activeLangRef);
    el.removeAttribute("aria-busy");
  }

  function renderError(el, error) {
    el.classList.add("historical-map--error");
    console.error("Historical map failed to load:", error);
    el.setAttribute("role", "alert");
    el.textContent = "地图加载失败，请检查网络后刷新页面。";
    el.removeAttribute("aria-busy");
  }

  function bootstrap() {
    const nodes = document.querySelectorAll(".js-hmap");
    if (!nodes.length) return;
    if (!window.L) {
      nodes.forEach(node => renderError(node, new Error("Leaflet unavailable")));
      return;
    }

    const started = new WeakSet();
    function start(node) {
      if (started.has(node)) return;
      started.add(node);
      initMap(node).catch(function(error) {
        renderError(node, error);
      });
    }

    if (!window.IntersectionObserver || getFocusQuery()) {
      nodes.forEach(start);
      return;
    }
    const observer = new window.IntersectionObserver(function(entries) {
      entries.forEach(function(entry) {
        if (!entry.isIntersecting) return;
        observer.unobserve(entry.target);
        start(entry.target);
      });
    }, { rootMargin: "500px 0px" });
    nodes.forEach(function(node) {
      if (isEditMode(node.dataset.mapId)) start(node);
      else observer.observe(node);
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap);
  } else {
    bootstrap();
  }
})();



