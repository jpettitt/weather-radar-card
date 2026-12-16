/* eslint-disable @typescript-eslint/no-explicit-any */
import { LitElement, html, css, unsafeCSS, TemplateResult, PropertyValues } from 'lit';
import { property, customElement, state } from 'lit/decorators.js';
import { HomeAssistant, LovelaceCardEditor, LovelaceCard, handleAction, ActionConfig } from 'custom-card-helpers';
import * as L from 'leaflet';
// @ts-expect-error — rollup-plugin-string imports CSS as a raw string
import leafletCss from 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster';
// @ts-expect-error — rollup-plugin-string imports CSS as a raw string
import markerClusterCss from 'leaflet.markercluster/dist/MarkerCluster.css';

import './editor';
import { WeatherRadarCardConfig, Marker } from './types';
import { CARD_VERSION, BUILD_TIMESTAMP, Z_BASEMAP, Z_LABELS } from './const';
import { getEffectiveTimeRange, shouldShowPlayback } from './source-caps';
import { localize } from './localize/localize';
import { rainviewerLimiter, noaaLimiter, dwdLimiter } from './rate-limiters';
import { FetchTileLayer } from './fetch-tile-layer';
import {
  CUSTOM_INVERT_CLASS,
  basemapCredits,
  getBasemapTiles,
  getBasemapTone,
  isDarkBasemapStyle,
  cartoKeyMissing,
  isInvertedBasemap,
  configWord,
  effectiveBasemapStyle,
  unknownTilePlaceholders,
  vectorLabelsAbove,
} from './basemap-styles';
import { attachMapTilesLayer, isMapTilesLoaded } from './map-tiles-token';
import { cardAssetUrl, instanceOrigin, startVectorBasemap } from './vector-basemap';
import { CreditsPopup } from './credits-popup';
import { isWheelZoomEnabled } from './map-interaction';
import { WindOverlay } from './wind-overlay';
import { defaultWindSourceForLocation, DEFAULT_WIND_SOURCE } from './wind-source-caps';
import { WindFlowOverlay } from './wind-flow-overlay';
import { RadarToolbar, SPEED_STEPS } from './radar-toolbar';
import { RadarPlayer } from './radar-player';
import { ViewerState } from './viewer-state';

// Storage key for the playback-speed override inside the per-card
// ViewerState bucket. The bucket itself is keyed by the card's
// _layer_state_id.nonce (managed by ViewerState); this is just the
// field name within that bucket.
const PLAYBACK_SPEED_KEY = 'playback_speed';

// Clamp to the SPEED_STEPS range. Values outside it indicate either a
// stale stored entry from a future version with different presets, or a
// YAML value someone typed by hand. Either way the sensible behaviour
// is to pin to the nearest supported preset rather than freezing the
// loop at an extreme value.
function clampSpeed(n: number): number {
  const lo = SPEED_STEPS[0];
  const hi = SPEED_STEPS[SPEED_STEPS.length - 1];
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}

// Default playback speed for a card that has no YAML value set.
const FACTORY_PLAYBACK_SPEED = 1;

// What the card uses as "no override" — the YAML default if set,
// otherwise the factory 1×. Centralised because both the save side
// (delete the override when the user picks this value) and the load
// side (fall back to this when no override exists) need the same view.
function configuredPlaybackSpeed(configDefault: number | undefined): number {
  if (typeof configDefault === 'number' && Number.isFinite(configDefault) && configDefault > 0) {
    return clampSpeed(configDefault);
  }
  return FACTORY_PLAYBACK_SPEED;
}

// Resolve the effective starting playback speed. Per the ViewerState
// sparse-storage convention: the user's override wins if present,
// otherwise the YAML default. Each layer is clamped independently so a
// corrupt entry doesn't poison the chain.
function loadPlaybackSpeed(
  state: ViewerState | null,
  configDefault: number | undefined,
): number {
  if (state) {
    const override = state.get<number>(PLAYBACK_SPEED_KEY);
    if (typeof override === 'number' && Number.isFinite(override) && override > 0) {
      return clampSpeed(override);
    }
  }
  return configuredPlaybackSpeed(configDefault);
}

// Save the user's runtime choice as a sparse override: deleting the
// stored value when it matches the YAML default lets future YAML
// changes propagate; storing it otherwise pins the user's preference
// across reloads and devices.
function savePlaybackSpeed(
  state: ViewerState | null,
  value: number,
  configDefault: number | undefined,
): void {
  if (!state) return;
  if (value === configuredPlaybackSpeed(configDefault)) {
    state.delete(PLAYBACK_SPEED_KEY);
  } else {
    state.set(PLAYBACK_SPEED_KEY, value);
  }
}
import {
  isMobileDevice,
  getCurrentUserInfo,
  getCoordinateConfig,
  resolveCoordinatePair,
} from './coordinate-utils';
import { parseDwdTimeOverride } from './forecast-refresh';
import { createMarkerIconForMarker, HOME_PATH } from './marker-icon';
import {
  migrateConfig, frameCountIsOverridden, resolveMarkerPosition, resolveTracking, movedBeyondJitter,
} from './marker-utils';
import {
  ViewPresets, StopChange, recenterRequested, PRESET_FOCUS_EVENT, PRESET_MAP_EVENT, PresetMapMove,
  editorPresetFocus,
} from './view-presets';
import { closestAncestor, deepQueryAll, hasAncestor } from './dom-ancestry';
import { cardColumns, sectionCardWidth } from './section-width';
import {
  LayerToggleBar, OverlayKey, OverlayVisibility, OVERLAY_KEYS, configuredOverlayKeys,
  geoJsonOverlayKey, overlayConfigured,
} from './layer-toggles';
import { WildfireLayer } from './wildfire-layer';
import { GeoJsonOverlayLayer, enabledGeoJsonSources } from './geojson-overlay-layer';
import { EarthquakeLayer } from './earthquake-layer';
import { NwsAlertsLayer, type AlertsStatus } from './nws-alerts-layer';
import { LightningLayer } from './lightning-layer';
import { getRegionWarnings } from './region-warning';
import { escapeHtml } from './string-utils';
import { resolveCardLayout, isValidCssSize, DEFAULT_GRID_ROWS } from './card-layout';
import { PopupPanRestore } from './popup-pan-restore';
import { isOnlyKeysChanged } from './config-diff';
import {
  PROGRESS_BAR_TRACK_HEIGHT,
  progressBarFrameIndex,
  resolveProgressBarTouchHeight,
} from './progress-bar-utils';

/* eslint no-console: 0 */
console.info(
  `%c  WEATHER-RADAR-CARD \n%c  ${localize('common.version')} ${CARD_VERSION}  (built ${BUILD_TIMESTAMP})    `,
  'color: orange; font-weight: bold; background: black',
  'color: white; font-weight: bold; background: dimgray',
);

(window as any).customCards = (window as any).customCards || [];
(window as any).customCards.push({
  type: 'weather-radar-card',
  name: 'Weather Radar Card',
  description: 'Animated RainViewer, NOAA and DWD radar, with wind, lightning, earthquake, NWS alert and wildfire overlays',
  // Tell HA's card picker to render a live preview (defaults to false on
  // unknown custom cards, so without this we get just the name +
  // description tile — no map. The card uses getStubConfig() below to
  // pick the preview / initial config.)
  preview: true,
  documentationURL: 'https://github.com/jpettitt/weather-radar-card',
});

// Once-per-page-session guard for the frame_count over-determined config
// warning (issue #191). Module-level so it survives card teardown/rebuild
// and is shared across every card instance — see _migrateConfig.
let frameCountOverdeterminedWarned = false;

// Allow-lists for the setConfig() fast-path checks below — each names the
// only keys expected to change for that narrow update, so an unrelated
// config edit correctly falls through to a full rebuild instead.
const VIEW_BACKPROP_KEYS = new Set(['center_latitude', 'center_longitude', 'zoom_level']);
const PLAYBACK_SPEED_KEYS = new Set(['playback_speed']);
const IDENTITY_KEYS = new Set(['_layer_state_id']);
// Presets are read live by ViewPresets, so editing them needs no rebuild;
// the editor writes them on every keystroke and map drag.
const PRESET_KEYS = new Set(['presets', 'preset_timeout']);

// Map-container events that start, or end, a possible user move.
const USER_MOVE_EVENTS = ['pointerdown', 'pointerup', 'pointercancel', 'wheel'] as const;
// Longer than pointerup to a click-driven movestart, even on a slow tablet.
const USER_MOVE_GRACE_MS = 500;

// The dashboard's grid for a section config. HA rebuilds the preview on
// every edit, and finding the grid walks the whole dashboard.
const sectionGrids = new WeakMap<object, HTMLElement>();

function findSectionGrid(sectionConfig: object): HTMLElement | null {
  const cached = sectionGrids.get(sectionConfig);
  if (cached?.isConnected) return cached;
  const section = deepQueryAll(document, 'hui-section').find((el) =>
    (el as unknown as { config?: unknown }).config === sectionConfig && !hasAncestor(el, 'hui-dialog-edit-card'));
  const grid = section ? deepQueryAll(section.shadowRoot ?? section, 'div')
    .find((el) => getComputedStyle(el).display === 'grid') as HTMLElement | undefined : undefined;
  if (grid) sectionGrids.set(sectionConfig, grid);
  return grid ?? null;
}

@customElement('weather-radar-card')
export class WeatherRadarCard extends LitElement implements LovelaceCard {
  public static async getConfigElement(): Promise<LovelaceCardEditor> {
    return document.createElement('weather-radar-card-editor') as LovelaceCardEditor;
  }
  // Picked by HA's card-picker to render the preview AND used as the
  // initial config when the user adds the card to a dashboard. Keep
  // it compact enough to fit the picker pane (~250px tall) but
  // representative of what the card normally does — RainViewer, home
  // marker (auto-created by migrateConfig from absent markers[]),
  // default crossfade. The user tunes from here.
  //
  // wind_source is set here based on HA location so a fresh-install
  // user in the US automatically gets NDFD (~2.5 km regional forecast)
  // when they later turn the wind overlay on. Existing configs (which
  // never went through this code path) lack wind_source entirely and
  // fall back at runtime to ICON globally — see DEFAULT_WIND_SOURCE.
  public static getStubConfig(hass?: HomeAssistant): Record<string, unknown> {
    const stub: Record<string, unknown> = { height: '220px' };
    if (hass?.config) {
      const lat = hass.config.latitude;
      const lon = hass.config.longitude;
      const country = (hass.config as { country?: string }).country;
      stub.wind_source = defaultWindSourceForLocation(lat, lon, country);
    }
    return stub;
  }

  // ── HA properties ────────────────────────────────────────────────────────

  @property({ type: Boolean, reflect: true }) public isPanel = false;
  @property({ attribute: false }) public hass!: HomeAssistant;
  @property({ attribute: false }) private _config!: WeatherRadarCardConfig;
  @property({ attribute: false }) public editMode?: boolean;
  // hui-card sets 'grid' in a sections view (and its edit preview), 'panel' in a panel view.
  @property({ attribute: false }) public layout?: string;

  // ── Map / player state ────────────────────────────────────────────────────

  private _map: L.Map | null = null;
  private _currentMapStyle: string | null = null;
  private _townLayer: FetchTileLayer | null = null;
  private _basemapTileLayer?: FetchTileLayer;
  private _stopMapTilesToken?: () => void;
  private _stopVectorBasemap?: () => void;
  private _windOverlay: WindOverlay | null = null;
  private _windFlow: WindFlowOverlay | null = null;
  private _toolbar: RadarToolbar | null = null;
  private _layerToggles: LayerToggleBar | null = null;
  // On the element, not the map, so a viewer's choices outlive the
  // teardown and rebuild that every config edit or theme flip triggers.
  private _overlayVisibility = new OverlayVisibility(() => this._viewerState);
  private _markers: Map<number, L.Marker> = new Map();
  private _clusterGroup: L.MarkerClusterGroup | null = null;
  private _trackedMarkerIdx = -1;
  private _clusterSpiderfied = false;
  private _lastTrackedPosition: { lat: number; lon: number } | null = null;
  // The re-centre rotation: tracked marker, Default, presets.
  private _viewPresets: ViewPresets | null = null;
  private _rangeRings: L.Circle[] = [];
  // The marker the rings centre on: the first one drawn.
  private _rangeRingsIdx = -1;
  private _player: RadarPlayer | null = null;
  // Per-user, per-card preference store. Created lazily on the first
  // setConfig because the constructor doesn't have hass yet. Dormant
  // (isActive === false, all gets / sets are no-ops) unless the admin
  // has opted in via viewer_layer_control.
  private _viewerState: ViewerState | null = null;
  private _geoJsonLayers = new Map<string, GeoJsonOverlayLayer>();
  private _wildfireLayer: WildfireLayer | null = null;
  private _earthquakeLayer: EarthquakeLayer | null = null;
  private _alertsLayer: NwsAlertsLayer | null = null;
  private _lightningLayer: LightningLayer | null = null;
  private _popupPanRestore = new PopupPanRestore<L.LatLng>();

  // True while the user is actively editing this card via HA's edit dialog.
  // Detected via window-level events from the editor element's lifecycle —
  // we can't infer it from the card's `editMode` property, which only tells
  // us the dashboard is editable, not whether the card's edit dialog is open.
  // Used to decide whether to auto-propagate pan/zoom into the editor's
  // Lat/Long/Zoom fields.
  @state() private _editorOpen = false;
  private _editorOpenedHandler: (() => void) | null = null;
  private _editorClosedHandler: (() => void) | null = null;
  private _userMoveInProgress = false;
  // A movestart came after the flag was set, so a moveend will clear it.
  private _userMoveStarted = false;
  private _userMoveGraceTimer: ReturnType<typeof setTimeout> | null = null;

  private _navReloadTimer: ReturnType<typeof setTimeout> | null = null;
  private _visObserver: IntersectionObserver | null = null;
  private _resizeObserver: ResizeObserver | null = null;
  private _visibilityHandler: (() => void) | null = null;
  // Last IntersectionObserver reading, and whether onHide paused the card.
  private _offScreen = false;
  private _viewHidden = false;
  private _navContainer: HTMLElement | null = null;
  private _markUserMove: ((e: Event) => void) | null = null;
  private _darkModeQuery: MediaQueryList | null = null;
  private _credits = new CreditsPopup(() => ({
    toggle: this.shadowRoot?.getElementById('credits-toggle') ?? null,
    popup: this.shadowRoot?.getElementById('credits-popup') ?? null,
  }));
  private _darkModeHandler: (() => void) | null = null;

  // Per-source rate limiters live as module-level singletons in
  // ./rate-limiters so the sliding-window count survives card teardown
  // (config edit) AND is shared across multiple card instances on the
  // dashboard. See that file for rate choices.

  // ── Helpers ───────────────────────────────────────────────────────────────

  private _effectiveMapStyle(): string {
    // Follow HA's dark-mode flag when available — the user can set it directly
    // or have HA follow the browser. Fall back to OS prefs only if HA hasn't
    // exposed a value yet.
    const haDark = (this.hass as any)?.themes?.darkMode;
    const isDark = typeof haDark === 'boolean'
      ? haDark
      : window.matchMedia('(prefers-color-scheme: dark)').matches;
    return effectiveBasemapStyle(this._config ?? {}, {
      haDark: isDark,
      english: (this.hass?.language ?? 'en').startsWith('en'),
      mapTilesLoaded: isMapTilesLoaded(this.hass),
    });
  }

  private _validateCssSize(value: string): boolean {
    return isValidCssSize(value);
  }

  /**
   * Detect whether we're being rendered inside HA's card-add picker.
   * Walks up through both light DOM and shadow DOM hosts looking for a
   * `hui-card-picker` ancestor. Hass alone is not a reliable signal —
   * the picker passes hass through like a normal mount.
   */
  private _isInPickerPreview(): boolean {
    return hasAncestor(this, 'hui-card-picker');
  }

  // The edit dialog's preview, the one card the open editor talks to: cards
  // on the dashboard behind the dialog hear the same window events. Not when
  // the dialog holds two or more radar cards (a stack): the window events
  // do not say which card they are for, so a pan of one card was written
  // into the other card's editor.
  private _isEditorPreview(): boolean {
    return this._dialogRadarCards() === 1;
  }

  /** Radar cards in the edit dialog that holds this card; 0 outside one. */
  private _dialogRadarCards(): number {
    const dialog = closestAncestor(this, 'hui-dialog-edit-card');
    if (!dialog) return 0;
    const roots: ParentNode[] = dialog.shadowRoot ? [dialog, dialog.shadowRoot] : [dialog];
    return roots.reduce((n, r) => n + deepQueryAll(r, 'weather-radar-card').length, 0);
  }

  /** The preset open in this card's editor, when this card is its preview. */
  private _previewPresetFocus(): number | null {
    return this._isEditorPreview() ? editorPresetFocus() : null;
  }

  // ── HA lifecycle ──────────────────────────────────────────────────────────

  public setConfig(config: WeatherRadarCardConfig): void {
    if (config.height && config.square_map) {
      console.warn("Weather Radar Card: Both 'height' and 'square_map' configured. height takes priority.");
    }
    const oldConfig = this._config;
    this._config = this._migrateConfig(config);
    if (this.isConnected) this._fitEditorPreview();
    // Try to create the preference store. On the very first setConfig
    // this is usually a no-op: HA calls setConfig BEFORE assigning hass,
    // so there's nothing to build it with yet. _initMap (which only runs
    // once hass has arrived) calls _ensureViewerState again, so the
    // store is reliably created there. This call still matters for live
    // editor edits, where hass is already set and setConfig is the first
    // place we see a config change.
    this._ensureViewerState();
    // Any structural change → full reset. Stale CSS-transition state on
    // radar layers from the previous animation regime is the cleanest to
    // wipe by destroying the map and rebuilding. The exception is the
    // back-propagated map view (center_latitude / center_longitude /
    // zoom_level): the user is mid-pan/zoom and a teardown would interrupt
    // them. Ignore those keys for the diff.
    if (this._map && oldConfig && isOnlyKeysChanged(oldConfig, this._config, VIEW_BACKPROP_KEYS)) {
      // Direct YAML edits of lat/lon/zoom still need to move the map. Skip
      // when the live view already matches (the back-prop case), otherwise
      // setView would re-fire moveend and bounce another config update.
      this._syncMapViewIfNeeded();
      this._viewerState?.ensureIdentity();
      return;
    }
    // playback_speed change with everything else equal: a pure runtime
    // knob. No need to tear down the map or refetch tiles — push the
    // resolved value (override if set, otherwise the new YAML default)
    // into the player and update the toolbar's button label. Users
    // with an explicit override keep it; users without one pick up the
    // admin's new default immediately.
    if (this._map && oldConfig && isOnlyKeysChanged(oldConfig, this._config, PLAYBACK_SPEED_KEYS)) {
      const speed = loadPlaybackSpeed(this._viewerState, this._config.playback_speed);
      this._player?.setSpeedMultiplier(speed);
      this._toolbar?.setSpeed(speed);
      this._viewerState?.ensureIdentity();
      return;
    }
    if (this._map && oldConfig && isOnlyKeysChanged(oldConfig, this._config, PRESET_KEYS)
      && recenterRequested(oldConfig) === recenterRequested(this._config)) {
      // Keep the preview on the preset being edited: typed coordinates move
      // it there, and a map drag written back is already in view.
      const focus = this._previewPresetFocus();
      if (focus !== null) this._viewPresets?.edit(focus);
      else this._viewPresets?.drop();
      this._updateRecenterTitle();
      this._viewerState?.ensureIdentity();
      return;
    }
    // The identity-only fast path: the editor wrote a new _layer_state_id.
    // Register the nonce (activating the store) and hydrate so a persisted
    // override loads, without tearing the map down again.
    if (this._map && oldConfig && isOnlyKeysChanged(oldConfig, this._config, IDENTITY_KEYS)) {
      this._viewerState?.ensureIdentity();
      void this._hydrateViewerState();
      return;
    }
    if (this._map) {
      this._scheduleRebuild();
    }
    this._viewerState?.ensureIdentity();
  }

  // Debounced full rebuild for structural config changes. The editor's
  // text fields fire `config-changed` on every keystroke, and each one
  // round-trips through Lovelace back into setConfig — typing "37.7749"
  // into the latitude field used to mean SEVEN full Leaflet teardowns +
  // marker/overlay rebuilds + radar frame/tile refetches (which also
  // burn the shared rate-limiter window). Coalescing the rebuild behind
  // a short trailing debounce means the map rebuilds once, ~250 ms
  // after the last keystroke, against the latest config (`_config` is
  // always assigned synchronously above — only the visual rebuild is
  // deferred). For a single deliberate change (editor toggle, YAML
  // save) the added latency is one debounce window, imperceptible
  // against the rebuild itself.
  private _rebuildTimer: ReturnType<typeof setTimeout> | null = null;

  private _scheduleRebuild(): void {
    if (this._rebuildTimer) clearTimeout(this._rebuildTimer);
    this._rebuildTimer = setTimeout(() => {
      this._rebuildTimer = null;
      // Card may have been disconnected while the debounce was
      // pending — disconnectedCallback already tore the map down and
      // cancelled this timer, but belt-and-braces: never rebuild a
      // detached card.
      if (!this.isConnected) return;
      if (this._map) this._teardown();
      this._initMap();
    }, 250);
  }

  // Create the per-card preference store if it doesn't exist yet and
  // hass is available. Idempotent and safe to call from multiple
  // lifecycle points (setConfig, _initMap) — only the first call with
  // hass present actually constructs it.
  private _ensureViewerState(): void {
    if (this._viewerState || !this.hass) return;
    this._viewerState = new ViewerState({
      hass: this.hass,
      getConfig: () => this._config,
    });
  }

  private _syncMapViewIfNeeded(): void {
    if (!this._map || !this._config) return;
    const target = this._resolveCenter();
    const targetZoom = this._config.zoom_level ?? 7;
    const current = this._map.getCenter();
    const r4 = (n: number): number => Math.round(n * 10000) / 10000;
    if (r4(current.lat) === r4(target.lat)
      && r4(current.lng) === r4(target.lon)
      && this._map.getZoom() === targetZoom) return;
    this._viewPresets?.drop();
    this._map.setView([target.lat, target.lon], targetZoom);
  }

  private _migrateConfig(config: WeatherRadarCardConfig): WeatherRadarCardConfig {
    // Over-determined time-range config (issue #191): frame_count is
    // silently ignored once a time-based field is present (migrateTimeRange
    // only consumes it when past_minutes is absent). A config carrying both
    // — e.g. frame_count: 12 + past_minutes: 60 + frame_stride_minutes: 2 —
    // reads as self-contradictory but runs purely on the time fields, so
    // tell the user frame_count is doing nothing.
    //
    // setConfig (hence this wrapper) runs on EVERY editor keystroke via the
    // preview card, and the editor never strips frame_count, so an
    // unguarded warn would spam the console once per character typed. Gate
    // on a module-level once-flag so the deprecation nudge logs a single
    // time per page session regardless of edit churn.
    if (!frameCountOverdeterminedWarned && frameCountIsOverridden(config)) {
      frameCountOverdeterminedWarned = true;
      console.warn(
        '[weather-radar-card] frame_count is deprecated and ignored when '
        + 'past_minutes or frame_stride_minutes is set — your loop is controlled '
        + 'by those. Remove frame_count to silence this warning.',
      );
    }
    const result = migrateConfig(config);
    if (result !== config) {
      // Only warn when legacy fields were actually present — not for the
      // synthesised default zone.home marker on a brand-new config.
      const hadLegacy = config.show_marker !== undefined
        || config.marker_latitude !== undefined
        || config.marker_longitude !== undefined
        || config.mobile_marker_latitude !== undefined
        || config.mobile_marker_longitude !== undefined
        || config.marker_icon !== undefined
        || config.marker_icon_entity !== undefined
        || config.mobile_marker_icon !== undefined
        || config.mobile_marker_icon_entity !== undefined;
      if (hadLegacy) {
        console.warn('Weather Radar Card: single-marker config fields are deprecated. Migrate to the markers[] array format.');
      }
    }
    return result;
  }

  public getCardSize(): number { return 10; }

  /**
   * Tells HA's sections-view grid the card knows how to resize, which
   * suppresses the "may not display correctly with custom sizes" banner.
   * Defaults match the card's typical 400px height: 4 rows × 56px
   * default density ≈ 224px (so the user can shrink down to roughly the
   * picker preview), up to 12 rows × 56px ≈ 672px wide-pane.
   *
   * The card's existing ResizeObserver (set up in `_setupResizeObserver`)
   * calls `_map.invalidateSize()` whenever the container changes shape,
   * so Leaflet's tiles reflow correctly when the grid cell resizes.
   */
  public getGridOptions(): {
    columns?: number | 'full';
    rows?: number | 'auto';
    min_columns?: number;
    min_rows?: number;
    max_columns?: number;
    max_rows?: number;
  } {
    return {
      columns: 12,        // full row by default
      rows: DEFAULT_GRID_ROWS,   // 7 rows ≈ 392 px at 56 px/row — close to the 400 px height default
      min_columns: 6,     // half a row minimum
      min_rows: 4,        // ≈ 224 px — readable even at the smallest
    };
  }

  protected shouldUpdate(changedProps: PropertyValues): boolean {
    if (!this._config) return false;
    return changedProps.has('_config') || changedProps.has('hass')
      || changedProps.has('editMode') || changedProps.has('layout');
  }

  protected firstUpdated(): void {
    this._setupProgressBarScrub();
    this._initMap();
  }

  protected updated(changedProps: PropertyValues): void {
    if (!this._map && this._config) {
      this._initMap();
    } else if (changedProps.has('hass') && this._map) {
      // HA dark-mode flip can change the effective map style — rebuild if so.
      if (this._effectiveMapStyle() !== this._currentMapStyle) {
        this._teardown();
        this._initMap();
        return;
      }
      if (this._markers.size > 0) {
        this._updateMarkerPositions();
        const hasTracking = (this._config?.markers ?? []).some(m => m.track);
        if (hasTracking) this._resolveTracking();
      }
      if (!this._userMoveInProgress) this._viewPresets?.follow();
      this._wildfireLayer?.updateHass(this.hass);
      this._alertsLayer?.updateHass(this.hass);
      this._lightningLayer?.updateHass(this.hass);
      for (const layer of this._geoJsonLayers.values()) layer.updateHass(this.hass);
    }
  }

  public connectedCallback(): void {
    super.connectedCallback();
    // Listen for the editor element's lifecycle so we can switch on
    // auto-propagate of pan/zoom into the editor's Lat/Long/Zoom fields
    // ONLY while the user is editing this card. The editor dispatches the
    // events on its own connect/disconnect (see editor.ts).
    this._editorOpenedHandler = () => { this._editorOpen = true; };
    this._editorClosedHandler = () => { this._editorOpen = false; };
    window.addEventListener('weather-radar-editor-opened', this._editorOpenedHandler);
    window.addEventListener('weather-radar-editor-closed', this._editorClosedHandler);
    // Race fix: if the editor already mounted before us (preview card in
    // the edit dialog — order is up to HA), its 'opened' event has been
    // and gone. The editor maintains a global mount counter; consult it
    // so we don't get stuck with _editorOpen=false through the entire
    // edit session and silently never push pan/zoom back to the form.
    if ((window as unknown as { __weatherRadarCardEditorCount?: number }).__weatherRadarCardEditorCount) {
      this._editorOpen = true;
    }
    window.addEventListener(PRESET_FOCUS_EVENT, this._onPresetFocus);
    this._fitEditorPreview();
    // HA detaches and re-attaches the card when re-organising the DOM
    // (entering/exiting edit mode, sections-grid layout changes). disconnectedCallback
    // calls _teardown() which removes the Leaflet map; connectedCallback
    // doesn't re-init on its own. Call _initMap() directly rather than
    // nudging via requestUpdate(): a bare requestUpdate() registers no
    // changed property, and shouldUpdate() only lets updated() run when
    // `_config`/`hass`/`editMode` are in the changed-props set — on a
    // reconnect where none of those happen to change at the same moment
    // (confirmed via instrumented repro: a second card instance's reconnect
    // nudge was silently swallowed, map stuck blank until an unrelated hass
    // tick arrived, 10-45s later), that update is silently dropped and the
    // radar stays blank indefinitely. _initMap() already no-ops safely via
    // its own `if (!mapEl || this._map) return;` guard, so it's safe to
    // call unconditionally here too — the outer check just avoids the call
    // entirely when there's nothing to do yet.
    if (this._config && !this._map) {
      this._initMap();
    }
    // Hydrate the per-card preference cache from HA frontend storage so
    // get() returns the persisted override on the first setupToolbar.
    // Dormant when the admin opt-in is off — hydrate() short-circuits
    // on !isActive so this is safe to always-call.
    void this._hydrateViewerState();
  }

  // Awaits the WS round-trip to populate the in-memory cache, then
  // re-applies the speed so the toolbar reflects the persisted value.
  // _setupToolbar uses the cache synchronously, so on a fresh page load
  // it has to wait for hydrate to finish before the override shows up.
  private async _hydrateViewerState(): Promise<void> {
    if (!this._viewerState) return;
    await this._viewerState.hydrate();
    if (this._player && this._config) {
      const speed = loadPlaybackSpeed(this._viewerState, this._config.playback_speed);
      this._player.setSpeedMultiplier(speed);
      this._toolbar?.setSpeed(speed);
    }
    // _initMap held the overlays back until the viewer's choices loaded.
    this._applyOverlays();
    this._layerToggles?.sync();
  }

  public disconnectedCallback(): void {
    super.disconnectedCallback();
    this._credits.close();
    // Cancel any pending debounced rebuild — rebuilding a detached card
    // would leak a fresh Leaflet map with no DOM to live in.
    if (this._rebuildTimer) { clearTimeout(this._rebuildTimer); this._rebuildTimer = null; }
    if (this._editorOpenedHandler) window.removeEventListener('weather-radar-editor-opened', this._editorOpenedHandler);
    if (this._editorClosedHandler) window.removeEventListener('weather-radar-editor-closed', this._editorClosedHandler);
    window.removeEventListener(PRESET_FOCUS_EVENT, this._onPresetFocus);
    this._editorOpenedHandler = null;
    this._editorClosedHandler = null;
    // dispose() cancels any pending debounced WS write and frees the
    // live-card slot in the nonce registry. The instance is dropped
    // so subsequent connectedCallback rebuilds it from scratch via
    // setConfig.
    this._viewerState?.dispose();
    this._viewerState = null;
    this._teardown();
  }

  // ── Render ────────────────────────────────────────────────────────────────

  protected render(): TemplateResult | void {
    if (!this._config) return html``;
    // Show a static preview image when rendered inside HA's card picker
    // dialog. Otherwise the picker would hammer the tile API on every
    // open AND the result looks like an empty map whenever there's no
    // current rain in the user's area.
    if (this._isInPickerPreview()) {
      return html`
        <ha-card>
          <img src=${cardAssetUrl(this.hass, 'preview.jpg')}
               style="width:100%; display:block; border-radius: var(--ha-card-border-radius, 12px); object-fit: cover;"
               alt="Weather Radar Card preview" />
        </ha-card>
      `;
    }
    const mapStyle = this._effectiveMapStyle();
    const isMapDark = isDarkBasemapStyle(mapStyle, this._config.custom_tile_theme);
    const dataSource = this._config.data_source ?? 'RainViewer';
    const showColourBar = this._config.show_color_bar !== false;
    const progressBarTouchHeight = resolveProgressBarTouchHeight(this._config.progress_bar_touch_height);
    // On the instance, not the page: on Cast the page is not served by it.
    const colourBarSrc = cardAssetUrl(this.hass, dataSource === 'NOAA'
      ? 'radar-colour-bar-nws.png'
      : dataSource === 'DWD'
        ? 'radar-colour-bar-dwd.png'
        : 'radar-colour-bar-universalblue.png');
    // Layout mode:
    //   aspect-mode → square_map without an explicit height. The map div
    //                 carries aspect-ratio:1/1 and the card grows to its
    //                 content (chrome stacks above + below). Pre-existing
    //                 behaviour, preserved as-is.
    //   flex-mode  → everything else. ha-card is a flex column with
    //                height:100% (fills sections-grid cells) AND
    //                min-height:<configured height> (preserves the user's
    //                expected baseline in regular dashboards). The map
    //                div is flex:1 so it absorbs whatever vertical room
    //                is left after the fixed-height chrome (color bar,
    //                progress bar, bottom bar).
    // A fixed-row sections-grid cell (grid_options.rows is a number) pins the
    // card height: HA owns the cell's pixel height, so we fill it (no
    // min-height) and ignore both `height:` and `square_map` — applying them
    // would only make the card overflow or underflow the cell. resolveCardLayout
    // encodes that precedence; see card-layout.ts.
    const layout = resolveCardLayout(this._config, this.layout);
    const isAspectMode = layout.mode === 'aspect';
    const cardClasses = [
      isMapDark ? 'map-dark' : '',
      isAspectMode ? 'aspect-mode' : 'flex-mode',
    ].filter(Boolean).join(' ');
    const cardStyles: string[] = [];
    if (this._config.width && this._validateCssSize(this._config.width)) {
      cardStyles.push(`width:${this._config.width}`);
    }
    if (layout.minHeight) {
      cardStyles.push(`min-height:${layout.minHeight}`);
    }
    return html`
      <ha-card class=${cardClasses} style=${cardStyles.join(';')}>
        <div id="color-bar" style="height:8px;display:${showColourBar ? '' : 'none'}">
          <img id="img-color-bar" height="8" style="vertical-align:top" src=${colourBarSrc} />
        </div>
        <div id="banner-stack" class="banner-stack">
          ${cartoKeyMissing(this._config.map_style, this._config.carto_api_key) ? html`
            <div class="status-banner status-banner-info">${localize('ui.carto_key_required')}</div>
          ` : ''}
          ${getRegionWarnings(this.hass, this._config).map(msg => html`
            <div class="status-banner status-banner-info">${msg}</div>
          `)}
          <div id="rate-limit-banner" class="status-banner" style="display:none">
            ${localize('ui.rate_limited')}
          </div>
          <div id="server-error-banner" class="status-banner" style="display:none">
            ${localize('ui.server_error')}
          </div>
          <div id="alerts-error-banner" class="status-banner" style="display:none"></div>
        </div>
        <div id="mapid"></div>
        <div id="div-progress-bar" style="height:${PROGRESS_BAR_TRACK_HEIGHT}px;display:${this._config.show_progress_bar === false ? 'none' : 'block'}">
          <div id="div-progress-touch-target" style="height:${progressBarTouchHeight}px">
            <div id="div-progress-track" style="height:${PROGRESS_BAR_TRACK_HEIGHT}px"></div>
          </div>
        </div>
        <div id="bottom-container">
          <div id="timestampid">
            <p id="timestamp"></p>
          </div>
          <div id="loading-spinner" class="loading-spinner" style="display:none" role="status" aria-live="polite" aria-label=${localize('ui.loading_radar_tiles')}>
            <div class="loading-spinner-arc" aria-hidden="true"></div>
          </div>
          <div id="attribution"></div>
          <button id="credits-toggle" type="button" aria-haspopup="dialog" aria-expanded="false"
            aria-controls="credits-popup" @click=${this._credits.toggle}>© ${localize('ui.sources')}</button>
          <div id="credits-popup" role="dialog" aria-label=${localize('ui.sources')} hidden>
            <div id="credits-body"></div>
            <button id="credits-close" type="button" aria-label=${localize('ui.close')}
              @click=${this._credits.close}>×</button>
          </div>
        </div>
      </ha-card>
    `;
  }

  // ── Map init / teardown ───────────────────────────────────────────────────

  private _initMap(): void {
    const mapEl = this.shadowRoot?.getElementById('mapid');
    if (!mapEl || this._map) return;
    // HA keeps passing hass to a card its visibility conditions detached, and
    // a card connected before hass would open at 0,0 with no viewer store.
    if (!this.isConnected || !this.hass) return;

    const cfg = this._config;
    const mapStyle = this._effectiveMapStyle();
    this._currentMapStyle = mapStyle;
    const center = this._resolveCenter();

    const isStatic = cfg.static_map === true;
    // Leaflet's built-in double-click zoom stays on for two cases: when no
    // double_tap_action is configured at all (back-compat default), and
    // when the user has explicitly chosen 'zoom_in' (the documented way
    // to keep the zoom behaviour now that 'none' truly means none).
    // Every other value (recenter, toggle_play, 'none', or an HA action
    // object) suppresses Leaflet zoom so it doesn't fight the custom action.
    const action = cfg.double_tap_action;
    const hasDoubleTapAction = action !== undefined && action !== 'zoom_in';
    this._map = L.map(mapEl as HTMLElement, {
      zoomControl: cfg.show_zoom === true && !isStatic,
      // Disable Leaflet's built-in double-click zoom when a custom action is configured.
      scrollWheelZoom: isWheelZoomEnabled(cfg), doubleClickZoom: !isStatic && !hasDoubleTapAction,
      boxZoom: !isStatic, dragging: !isStatic, keyboard: !isStatic, touchZoom: !isStatic,
      wheelPxPerZoomLevel: 120, attributionControl: false,
      minZoom: 3, maxZoom: 16,
    }).setView([center.lat, center.lon], cfg.zoom_level ?? 7);

    if (cfg.disable_scroll === true && !isStatic) {
      this._map.dragging.disable();
    }
    if (cfg.show_scale === true) {
      const metric = (this.hass?.config?.unit_system?.length ?? 'km') === 'km';
      L.control.scale({ imperial: !metric, metric }).addTo(this._map);
    }
    this._setupBasemap(mapStyle);
    this._setupAttribution(mapStyle);
    this._setupMarkers(mapStyle);
    // Create + activate the preference store before the toolbar reads
    // it. hass is guaranteed present here (this method only runs after
    // it's assigned), so this is the reliable construction site —
    // setConfig usually can't build it because hass isn't set yet on
    // first call. ensureIdentity registers the nonce the editor minted; hydrate
    // (kicked below, async) fills the cache so a persisted speed
    // override applies once the WS round-trip resolves.
    this._ensureViewerState();
    this._viewerState?.ensureIdentity();
    this._setupToolbar();
    this._setupLayerToggles();
    this._viewPresets = new ViewPresets({
      map: this._map,
      getConfig: () => this._config,
      getHass: () => this.hass,
      defaultCenter: () => this._resolveCenter(),
      onChange: (change) => this._onStopChange(change),
    });
    this._updateRecenterTitle();
    const focus = this._previewPresetFocus();
    if (focus !== null) this._viewPresets.edit(focus);
    this._setupNavListeners();
    this._setupPopupPanRestore();
    this._setupDoubleTapAction();
    void this._hydrateViewerState();
    this._setupVisibilityObserver();
    this._setupResizeObserver();
    // For map_style: auto, reinit the map when the OS colour scheme changes so
    // the basemap tiles and scale-control styling swap. Chrome (footer, links)
    // follows HA theme variables and updates automatically.
    const isAuto = (configWord(cfg.map_style) || 'auto') === 'auto';
    if (isAuto) {
      this._darkModeQuery = window.matchMedia('(prefers-color-scheme: dark)');
      // Re-init directly: a bare requestUpdate() is dropped by shouldUpdate()
      // (no prop changed), leaving the map blank until the next hass update —
      // same trap as connectedCallback's reconnect, see there.
      this._darkModeHandler = () => {
        // HA's dark-mode hass update may have rebuilt already, and a pinned
        // theme_mode or HA theme ignores the OS.
        if (this._effectiveMapStyle() === this._currentMapStyle) return;
        this._teardown();
        this._initMap();
      };
      this._darkModeQuery.addEventListener('change', this._darkModeHandler);
    }

    // DWD-outside-coverage warning is surfaced as a status banner via
    // getRegionWarnings() in render() — a single visible UI cue users will
    // actually see, replacing the earlier one-shot console.warn that only
    // helped developers.

    this._player = new RadarPlayer({
      map: this._map,
      shadowRoot: this.shadowRoot!,
      getConfig: () => this._config,
      getHass: () => this.hass,
      getMapStyle: () => this._effectiveMapStyle(),
      rainviewerLimiter,
      noaaLimiter,
      dwdLimiter,
    });
    if (cfg.start_paused === true) this._player.run = false;
    this._player.toolbar = this._toolbar;
    // The toolbar was built before the player existed, so the speed it shows
    // is applied here; _hydrateViewerState re-applies a persisted override
    // once the WS round-trip resolves.
    this._player.setSpeedMultiplier(loadPlaybackSpeed(this._viewerState, cfg.playback_speed));
    // frame count is derived from past_minutes / forecast_minutes / stride
    // via getEffectiveTimeRange — passed in for back-compat with the
    // start(frameCount) signature. Player re-derives from this._cfg
    // internally too.
    this._player.start(getEffectiveTimeRange(cfg).frameCount);

    this._applyOverlays();
  }

  // ── Overlays ──────────────────────────────────────────────────────────────

  private _applyGeoJsonOverlays(): void {
    if (!this._map) return;
    const sources = enabledGeoJsonSources(this._config.geojson_overlays);
    const configured = new Map(sources.map((source) => [source.id, source]));
    for (const [id, layer] of this._geoJsonLayers) {
      if (!configured.has(id) || !this._overlayVisibility.isOn(geoJsonOverlayKey(id))) {
        layer.clear();
        this._geoJsonLayers.delete(id);
      }
    }
    for (const source of sources) {
      const key = geoJsonOverlayKey(source.id);
      if (!this._overlayVisibility.isOn(key) || this._geoJsonLayers.has(source.id)) continue;
      const layer = new GeoJsonOverlayLayer(this._map, () => source, () => this.hass?.locale, this.hass);
      if (this._viewHidden) layer.pause();
      this._geoJsonLayers.set(source.id, layer);
      void layer.start();
    }
  }

  // Starts each overlay the config turns on and the viewer hasn't hidden,
  // and stops any other. Idempotent: runs at init, on a toggle, and once a
  // viewer's saved choices load.
  private _applyOverlays(): void {
    if (!this._map) return;
    // Until a viewer's saved choices load, start nothing: an overlay they
    // hid would fetch and flash up before being torn down again.
    const state = this._viewerState;
    if (state?.isActive && !state.isHydrated) return;
    for (const key of OVERLAY_KEYS) {
      const want = overlayConfigured(key, this._config, this.hass) && this._overlayVisibility.isOn(key);
      if (want && !this._overlayRunning(key)) this._startOverlay(key);
      else if (!want && this._overlayRunning(key)) this._stopOverlay(key);
    }
    this._applyGeoJsonOverlays();
  }

  // A failed alerts fetch used to be a console.warn and a silent backoff of
  // up to 30 min: "the alerts don't always load". The banner says so.
  private _setAlertsBanner(status: AlertsStatus | null): void {
    const banner = this.shadowRoot?.getElementById('alerts-error-banner');
    if (!banner) return;
    if (!status) {
      banner.style.display = 'none';
      return;
    }
    banner.textContent = status.kind === 'fetch'
      ? localize('ui.alerts_fetch_failed')
      : localize('ui.alerts_zones_failed', '{n}', String(status.failures));
    banner.style.display = 'block';
  }

  private _overlayRunning(key: OverlayKey): boolean {
    switch (key) {
      case 'alerts': return this._alertsLayer !== null;
      case 'wind': return this._windOverlay !== null || this._windFlow !== null;
      case 'wildfires': return this._wildfireLayer !== null;
      case 'earthquakes': return this._earthquakeLayer !== null;
      case 'lightning': return this._lightningLayer !== null;
    }
    return false;
  }

  private _startOverlay(key: OverlayKey): void {
    if (!this._map) return;
    switch (key) {
      case 'alerts':
        this._alertsLayer = new NwsAlertsLayer(this._map, () => this._config, this.hass,
          (status) => this._setAlertsBanner(status));
        this._alertsLayer.start();
        break;
      case 'wind':
        this._setupWindOverlay();
        break;
      case 'wildfires':
        this._wildfireLayer = new WildfireLayer(this._map, () => this._config, this.hass);
        this._wildfireLayer.start();
        break;
      case 'earthquakes':
        // A dark-mode flip that changes the map style rebuilds the map, so
        // the layer only reads the style.
        this._earthquakeLayer = new EarthquakeLayer(this._map, () => this._config, () => this.hass,
          () => isDarkBasemapStyle(this._effectiveMapStyle(), this._config.custom_tile_theme));
        this._earthquakeLayer.start();
        break;
      case 'lightning':
        this._lightningLayer = new LightningLayer(this._map, () => this._config, this.hass);
        this._lightningLayer.start();
        break;
    }
    // onHide paused only the overlays that existed then (one started after
    // hydrate would poll off-screen); pause() is idempotent.
    if (this._viewHidden) this._pauseOverlays();
  }

  private _stopOverlay(key: OverlayKey): void {
    switch (key) {
      case 'alerts':
        this._alertsLayer?.clear();
        this._alertsLayer = null;
        break;
      case 'wind':
        this._windOverlay?.destroy();
        this._windOverlay = null;
        this._windFlow?.destroy();
        this._windFlow = null;
        break;
      case 'wildfires':
        this._wildfireLayer?.clear();
        this._wildfireLayer = null;
        break;
      case 'earthquakes':
        this._earthquakeLayer?.clear();
        this._earthquakeLayer = null;
        break;
      case 'lightning':
        this._lightningLayer?.clear();
        this._lightningLayer = null;
        break;
    }
  }

  private _setupLayerToggles(): void {
    if (!this._map || this._config.show_layer_toggles !== true) return;
    const layers = configuredOverlayKeys(this._config, this.hass);
    if (layers.length === 0) return;
    const labels = Object.fromEntries(
      enabledGeoJsonSources(this._config.geojson_overlays).map((source) => [geoJsonOverlayKey(source.id), source.name]),
    );
    const icons = Object.fromEntries(
      enabledGeoJsonSources(this._config.geojson_overlays)
        .filter((source) => source.icon)
        .map((source) => [geoJsonOverlayKey(source.id), source.icon]),
    );
    this._layerToggles = new LayerToggleBar({
      layers,
      labels,
      icons,
      isOn: (key) => this._overlayVisibility.isOn(key),
      onToggle: (key, on) => {
        this._overlayVisibility.set(key, on);
        this._applyOverlays();
      },
    });
    this._layerToggles.addTo(this._map);
  }

  private _teardown(): void {
    if (this._navReloadTimer) clearTimeout(this._navReloadTimer);
    if (this._visObserver) { this._visObserver.disconnect(); this._visObserver = null; }
    if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
    if (this._visibilityHandler) {
      document.removeEventListener('visibilitychange', this._visibilityHandler);
      this._visibilityHandler = null;
    }
    if (this._navContainer && this._markUserMove) {
      for (const type of USER_MOVE_EVENTS) this._navContainer.removeEventListener(type, this._markUserMove);
      this._navContainer = null;
      this._markUserMove = null;
    }
    if (this._userMoveGraceTimer) clearTimeout(this._userMoveGraceTimer);
    this._userMoveGraceTimer = null;
    this._userMoveInProgress = false;
    this._userMoveStarted = false;
    if (this._darkModeQuery && this._darkModeHandler) {
      this._darkModeQuery.removeEventListener('change', this._darkModeHandler);
      this._darkModeQuery = null;
      this._darkModeHandler = null;
    }
    this._player?.clear();
    this._player = null;
    for (const layer of this._geoJsonLayers.values()) layer.clear();
    this._geoJsonLayers.clear();
    this._wildfireLayer?.clear();
    this._wildfireLayer = null;
    this._earthquakeLayer?.clear();
    this._earthquakeLayer = null;
    this._alertsLayer?.clear();
    this._alertsLayer = null;
    this._lightningLayer?.clear();
    this._lightningLayer = null;
    this._viewPresets?.dispose();
    this._viewPresets = null;
    if (this._clusterGroup) { this._clusterGroup.clearLayers(); this._clusterGroup = null; }
    this._clusterSpiderfied = false;
    // Before the map goes: removing the vector layer frees its WebGL context.
    this._stopVectorBasemap?.();
    this._stopVectorBasemap = undefined;
    if (this._map) { this._map.remove(); this._map = null; }
    this._currentMapStyle = null;
    this._townLayer = null;
    this._stopMapTilesToken?.();
    this._stopMapTilesToken = undefined;
    this._basemapTileLayer = undefined;
    this._windOverlay?.destroy();
    this._windOverlay = null;
    this._windFlow?.destroy();
    this._windFlow = null;
    this._toolbar = null;
    this._layerToggles = null;
    this._markers.clear();
    this._trackedMarkerIdx = -1;
    this._lastTrackedPosition = null;
    this._rangeRings = [];
  }

  // ── Basemap ───────────────────────────────────────────────────────────────

  private _setupBasemap(mapStyle: string): void {
    if (!this._map) return;
    const cfg = this._config;
    // Raster: tiles a zoom level higher at half size. The vector map and
    // Satellite's labels get denserLabels instead (startVectorBasemap), and
    // the vector map's raster fallback the raster trick, so the switch has
    // an effect either way.
    const extraLabels = cfg.extra_labels === true;
    const tileSize = extraLabels ? 128 : 256;
    const zoomOffset = extraLabels ? 1 : 0;
    // mapStyle is already resolved (_effectiveMapStyle): 'maptiles' only
    // when HA's map_tiles integration is loaded, so the access_token WS call
    // never goes to a core that doesn't know it.
    const useVector = mapStyle === 'maptiles-vector' || mapStyle === 'maptiles-vector-dark';
    const useMapTiles = mapStyle === 'maptiles' || mapStyle === 'maptiles-dark' || useVector;
    const badPlaceholders = configWord(cfg.map_style) === 'custom' && cfg.custom_tile_url
      ? unknownTilePlaceholders(cfg.custom_tile_url) : [];
    if (badPlaceholders.length > 0) {
      console.warn(
        `[weather-radar-card] custom_tile_url has unsupported placeholder(s) ${badPlaceholders.map((n) => `{${n}}`).join(', ')}`
        + ' — only {s}, {x}, {y}, {z}, {r} and {-y} are filled; put API keys in the URL itself. Showing OpenStreetMap instead.',
      );
    }
    const { url, subdomains, labelUrl, labelsBakedIn } = getBasemapTiles(
      mapStyle, cfg.carto_api_key, cfg.custom_tile_url, instanceOrigin(this.hass),
    );
    const className = isInvertedBasemap(mapStyle, cfg.custom_tile_theme) ? CUSTOM_INVERT_CLASS : '';

    // token is a no-op for every other style's URL template; only
    // 'maptiles' references {token}. The layer is created synchronously
    // either way; a MapTiles layer goes on the map once its first token
    // arrives (attachMapTilesLayer) — see map-tiles-token.ts on why setup
    // stays synchronous rather than awaiting the token first.
    this._basemapTileLayer = new FetchTileLayer(url, {
      subdomains, detectRetina: false, tileSize, zoomOffset, className, token: '',
    } as any).setZIndex(Z_BASEMAP);

    // The vector map starts with no basemap shown and uses the raster MapTiles
    // layer only if it can't run; low power mode always uses raster.
    const attachRaster = (): void => {
      if (this._map && this._basemapTileLayer) {
        this._stopMapTilesToken = attachMapTilesLayer(this.hass, this._basemapTileLayer as any, () => this._map);
      }
    };
    if (useVector && !cfg.low_power_mode) {
      this._stopVectorBasemap = startVectorBasemap({
        map: this._map,
        hass: this.hass,
        dark: mapStyle === 'maptiles-vector-dark',
        vectorStyle: cfg.vector_style,
        labelsAbove: vectorLabelsAbove(cfg.vector_labels),
        extraLabels,
        onFallback: (reason) => {
          console.warn(`[weather-radar-card] Vector map unavailable (${reason}); showing raster MapTiles.`);
          attachRaster();
        },
      });
    } else if (useMapTiles) {
      attachRaster();
    } else {
      this._basemapTileLayer.addTo(this._map);
    }

    const addRasterLabels = (): void => {
      if (!this._map || labelsBakedIn || !labelUrl) return;
      this._townLayer = new FetchTileLayer(labelUrl, {
        subdomains: 'abcd', detectRetina: false, tileSize, zoomOffset,
      } as any).addTo(this._map);
      this._townLayer.setZIndex(Z_LABELS);
    };
    // Satellite: place and street names from HA's map tiles over the radar
    // (the vector map's label layer, one WebGL context), readable through
    // rain and needing no key. Where that can't run, CARTO's label tiles with
    // a key, under the radar, as before.
    if (this._satelliteVectorLabels(mapStyle)) {
      this._stopVectorBasemap = startVectorBasemap({
        map: this._map,
        hass: this.hass,
        dark: true,
        labelsOnly: true,
        extraLabels,
        onFallback: (reason) => {
          console.warn(`[weather-radar-card] Satellite labels from HA's map tiles unavailable (${reason}); using CARTO's if a key is set.`);
          addRasterLabels();
        },
      });
    } else {
      addRasterLabels();
    }
  }

  /** Whether Satellite gets its labels from HA's map tiles (needs them loaded; low power stays raster). */
  private _satelliteVectorLabels(mapStyle: string): boolean {
    return mapStyle === 'satellite' && isMapTilesLoaded(this.hass) && this._config.low_power_mode !== true;
  }

  private _setupWindOverlay(): void {
    if (!this._map) return;
    const cfg = this._config;
    // Wind overlay is data-source-independent: ICON (10 m wind) is a
    // global product, so it stacks usefully on RainViewer / NOAA radars too.
    // The wind shows the model step closest to now, forward or back, whatever
    // the radar's forecast_minutes. A DWD radar's dwd_time_override moves
    // "now"; an invalid one falls back to now, as the loop does (it warns).
    const isDwdRadar = cfg.data_source === 'DWD';
    const timeMs = (isDwdRadar ? parseDwdTimeOverride(cfg.dwd_time_override) : null) ?? undefined;

    const windSource = cfg.wind_source ?? DEFAULT_WIND_SOURCE;
    const mode = cfg.dwd_wind ?? 'off';
    if (mode === 'barbs' || mode === 'arrows') {
      this._windOverlay = new WindOverlay(this._map, {
        style: mode,
        density: cfg.dwd_wind_density,
        size: cfg.dwd_wind_size,
        timeMs,
        source: windSource,
        preloadWhileHidden: cfg.preload_while_hidden === true,
      });
    }
    if (cfg.dwd_wind_flow === true) {
      // Pick streamline colour from the active basemap. Satellite is split out
      // from the plain dark Carto map: satellite imagery has more varied
      // terrain (forests, snow, water) and benefits from a brighter stroke,
      // while the Carto dark map has a uniform dark slate background and a
      // softer near-white reads better there. YAML-only override keys
      // (`dwd_wind_flow_color_{light,dark,sat}`) let users tune for
      // theming or custom basemap palettes.
      let defaultColor: string;
      let customColor: string | undefined;
      const tone = getBasemapTone(this._currentMapStyle ?? undefined, cfg.custom_tile_theme);
      if (tone === 'satellite') {
        defaultColor = 'rgba(255,255,255,1)';
        customColor = cfg.dwd_wind_flow_color_sat;
      } else if (tone === 'dark') {
        // Reused for greydark too — near-white reads fine on both the
        // dark Carto slate and ESRI's dark grey canvas; no separate
        // override key needed for it.
        defaultColor = 'rgba(220,225,235,1)';
        customColor = cfg.dwd_wind_flow_color_dark;
      } else {
        defaultColor = 'rgba(25,30,45,1)';
        customColor = cfg.dwd_wind_flow_color_light;
      }
      this._windFlow = new WindFlowOverlay(this._map, {
        timeMs,
        particleColor: customColor ?? defaultColor,
        source: windSource,
        preloadWhileHidden: cfg.preload_while_hidden === true,
      });
    }
  }

  private _setupAttribution(mapStyle: string): void {
    const el = this.shadowRoot?.getElementById('attribution');
    if (!el) return;
    const ds = this._config.data_source ?? 'RainViewer';
    const radar = ds === 'NOAA'
      ? '<a href="https://www.weather.gov" target="_blank">NOAA/NWS</a>'
      : ds === 'DWD'
        ? '<a href="https://www.dwd.de" target="_blank">DWD</a>'
        : '<a href="https://rainviewer.com" target="_blank">RainViewer</a>';
    const map = basemapCredits(
      mapStyle, this._config.custom_tile_url, this._config.custom_tile_attribution, window.location.href,
      this._satelliteVectorLabels(mapStyle),
    );
    const leaflet = '<a href="https://leafletjs.com" target="_blank">Leaflet</a>';
    el.innerHTML = [leaflet, map.join(' '), `Radar: ${radar}`].filter(Boolean).join(' | ');
    // Narrow cards: the same credits in the Sources popup, labelled, one
    // provider per line. Labels are the card's own strings, escaped anyway.
    const body = this.shadowRoot?.getElementById('credits-body');
    if (!body) return;
    const row = (label: string, credits: string[]): string => (credits.length
      ? `<span class="credits-label">${escapeHtml(label)}</span><span>${credits.map((c) => `<div>${c}</div>`).join('')}</span>`
      : '');
    body.innerHTML = `<div class="credits-title">${escapeHtml(localize('ui.sources'))}</div>`
      + '<div class="credits-grid">'
      + row(localize('ui.credits_radar'), [radar])
      + row(localize('ui.credits_map'), map)
      + row(localize('ui.credits_library'), [leaflet])
      + '</div>';
  }

  // ── Markers ───────────────────────────────────────────────────────────────

  private _createClusterIcon(cluster: L.MarkerCluster, isDark: boolean): L.DivIcon {
    const count = cluster.getChildCount();
    const children = cluster.getAllChildMarkers() as any[];
    const zoneChildren = children.filter(m => {
      const cfg = m._wrcCfg as Marker | undefined;
      return cfg?.entity?.startsWith('zone.') || !cfg?.icon || cfg?.icon === 'default';
    });
    const zoneCount = zoneChildren.length;

    if (zoneCount > 0) {
      // Prefer zone.home as the representative; otherwise the first zone-like marker.
      const homeChild = zoneChildren.find(m => (m._wrcCfg as Marker | undefined)?.entity === 'zone.home');
      const repCfg = ((homeChild ?? zoneChildren[0])._wrcCfg) as Marker | undefined;
      const repIcon = repCfg?.icon || (
        repCfg?.entity === 'zone.home' ? 'mdi:home'
          : repCfg?.entity?.startsWith('zone.') ? 'mdi:map-marker-radius'
            : undefined
      );

      const iconSize = 28;
      const defaultColor = isDark ? '#EEEEEE' : '#333333';
      const iconColor = repCfg?.color ?? defaultColor;
      const iconHtml = repIcon?.startsWith('mdi:')
        ? `<ha-icon icon="${escapeHtml(repIcon)}" style="--mdc-icon-size:${iconSize}px;color:${escapeHtml(iconColor)};display:block"></ha-icon>`
        : `<svg viewBox="0 0 24 24" width="${iconSize}" height="${iconSize}"><path fill="${escapeHtml(iconColor)}" d="${HOME_PATH}"/></svg>`;

      const otherCount = count - zoneCount;
      const badge = otherCount > 0 ? (() => {
        const badgeBg = isDark ? '#EEEEEE' : '#222222';
        const badgeFg = isDark ? '#222222' : '#FFFFFF';
        const badgeSize = otherCount < 10 ? 14 : otherCount < 100 ? 17 : 20;
        const badgeFs = otherCount < 10 ? 10 : otherCount < 100 ? 9 : 8;
        return `<div style="position:absolute;top:-4px;right:-4px;min-width:${badgeSize}px;height:${badgeSize}px;padding:0 3px;box-sizing:border-box;background:${badgeBg};color:${badgeFg};border-radius:${badgeSize}px;display:flex;align-items:center;justify-content:center;font:bold ${badgeFs}px/1 'Helvetica Neue',Arial,sans-serif;box-shadow:0 1px 3px rgba(0,0,0,0.4)">${otherCount}</div>`;
      })() : '';
      return L.divIcon({
        html: `<div style="position:relative;width:${iconSize}px;height:${iconSize}px">${iconHtml}${badge}</div>`,
        className: 'weather-radar-cluster',
        iconSize: [iconSize, iconSize] as L.PointExpression,
      });
    }

    const bg = isDark ? '#1a1a2e' : '#ffffff';
    const fg = isDark ? '#e0e0e0' : '#333333';
    const ring = isDark ? 'rgba(255,255,255,0.25)' : 'rgba(0,0,0,0.15)';
    const size = count < 10 ? 32 : count < 100 ? 38 : 44;
    const fs = count < 10 ? 12 : count < 100 ? 11 : 10;

    return L.divIcon({
      html: `<div style="width:${size}px;height:${size}px;background:${bg};border:2px solid ${ring};border-radius:50%;display:flex;align-items:center;justify-content:center;color:${fg};box-shadow:0 2px 6px rgba(0,0,0,0.35);font:bold ${fs}px/1 'Helvetica Neue',Arial,sans-serif">${count}</div>`,
      className: 'weather-radar-cluster',
      iconSize: [size, size] as L.PointExpression,
    });
  }

  private _setupMarkers(mapStyle: string): void {
    if (!this._map) return;
    const cfg = this._config;
    const markers = cfg.markers ?? [];
    const isMobile = isMobileDevice();
    const haLat = this.hass?.config?.latitude ?? 0;
    const haLon = this.hass?.config?.longitude ?? 0;
    const useClustering = cfg.cluster_markers !== false && markers.length > 1;
    let rangeRingsSet = false;

    // Determine tracking winner upfront — the tracked marker bypasses the cluster.
    const initialWinner = resolveTracking(markers, this.hass, haLat, haLon);
    this._trackedMarkerIdx = initialWinner?.markerIndex ?? -1;

    if (useClustering) {
      const isDark = isDarkBasemapStyle(mapStyle, cfg.custom_tile_theme);
      this._clusterGroup = L.markerClusterGroup({
        iconCreateFunction: (c) => this._createClusterIcon(c, isDark),
        maxClusterRadius: 60,
        // Cap markercluster's internal zoom range (issue #110). With map maxZoom
        // raised to 16 in 3.1.2, the deeper cluster tree exposed a markercluster
        // bug where _bounds becomes undefined during _zoomEnd, leaving the
        // marker pane empty. Beyond zoom 11 markers naturally separate anyway.
        disableClusteringAtZoom: 11,
        showCoverageOnHover: false,
        zoomToBoundsOnClick: false,  // zoom-to-bounds re-clusters immediately at the same zoom
        spiderfyOnMaxZoom: false,    // handled by clusterclick below
        animate: true,
      });
      // Always spiderfy on click. Stop the DOM event so it doesn't bubble to the
      // map container — without this, markercluster's map-level 'click' listener
      // (_unspiderfyWrapper) fires in the same tick and immediately collapses it.
      this._clusterGroup.on('clusterclick', (e: any) => {
        if (e.originalEvent) L.DomEvent.stop(e.originalEvent);
        // Set the flag BEFORE calling spiderfy() so that any hass update arriving
        // during the animation does not snap markers back to their entity positions.
        this._clusterSpiderfied = true;
        e.layer.spiderfy();
      });
      this._clusterGroup.on('spiderfied', () => { this._clusterSpiderfied = true; });
      this._clusterGroup.on('unspiderfied', () => { this._clusterSpiderfied = false; });
      this._clusterGroup.addTo(this._map);
    }

    for (let i = 0; i < markers.length; i++) {
      const markerCfg = markers[i];
      if (markerCfg.mobile_only && !isMobile) continue;

      const { lat, lon } = resolveMarkerPosition(markerCfg, this.hass, haLat, haLon);
      const icon = createMarkerIconForMarker(markerCfg, this.hass, mapStyle, cfg.custom_tile_theme);
      const lMarker = L.marker([lat, lon], { icon, interactive: false });
      (lMarker as any)._wrcCfg = markerCfg;
      this._markers.set(i, lMarker);
      lMarker.setZIndexOffset(i === this._trackedMarkerIdx ? 1000 : 0);

      if (useClustering && i !== this._trackedMarkerIdx) {
        this._clusterGroup!.addLayer(lMarker);
      } else {
        lMarker.addTo(this._map);
      }

      if (!rangeRingsSet && cfg.show_range) {
        const metric = (this.hass?.config?.unit_system?.length ?? 'km') === 'km';
        for (const r of (metric ? [50000, 100000, 200000] : [48280, 96561, 193121])) {
          this._rangeRings.push(
            L.circle([lat, lon], { radius: r, weight: 1, fill: false, opacity: 0.3, interactive: false })
              .addTo(this._map),
          );
        }
        rangeRingsSet = true;
        this._rangeRingsIdx = i;
      }
    }
  }

  private _updateMarkerPositions(): void {
    const markers = this._config?.markers ?? [];
    const haLat = this.hass?.config?.latitude ?? 0;
    const haLon = this.hass?.config?.longitude ?? 0;
    for (const [i, lMarker] of this._markers.entries()) {
      const markerCfg = markers[i];
      if (!markerCfg) continue;
      const { lat, lon } = resolveMarkerPosition(markerCfg, this.hass, haLat, haLon);
      if (i === this._rangeRingsIdx) {
        for (const ring of this._rangeRings) {
          const c = ring.getLatLng();
          if (c.lat !== lat || c.lng !== lon) ring.setLatLng([lat, lon]);
        }
      }

      // Skip setLatLng for clustered markers while spiderfied. During spiderfy,
      // markercluster calls setLatLng(spiderPosition) on each marker to place it
      // at its leg endpoint. Calling setLatLng(originalPosition) here would snap
      // it back to the cluster centre, making the icons vanish while the cluster
      // icon stays grey (spiderfied state but no visible markers).
      const inSpiderfy = this._clusterSpiderfied && this._clusterGroup && i !== this._trackedMarkerIdx;
      if (!inSpiderfy) {
        const cur = lMarker.getLatLng();
        if (cur.lat !== lat || cur.lng !== lon) lMarker.setLatLng([lat, lon]);
      }
    }
  }

  private _resolveTracking(): void {
    if (!this._map || this._userMoveInProgress) return;
    const markers = this._config?.markers ?? [];
    const haLat = this.hass?.config?.latitude ?? 0;
    const haLon = this.hass?.config?.longitude ?? 0;
    const result = resolveTracking(markers, this.hass, haLat, haLon);
    const newWinnerIdx = result?.markerIndex ?? -1;

    // Move tracked marker between layers when the winner changes.
    if (this._clusterGroup && newWinnerIdx !== this._trackedMarkerIdx) {
      this._moveTrackedMarker(newWinnerIdx);
    } else {
      this._trackedMarkerIdx = newWinnerIdx;
    }

    // Keep the tracked marker above all others.
    // Skip while spiderfied — markercluster sets zIndexOffset:1000000 on each
    // spiderfied marker so they appear above the cluster icon; resetting to 0
    // would make them sink below the cluster icon and become invisible.
    if (!this._clusterSpiderfied) {
      for (const [i, lMarker] of this._markers.entries()) {
        lMarker.setZIndexOffset(newWinnerIdx === i ? 1000 : 0);
      }
    }
    if (this._viewPresets?.isHolding) {
      // A held preset or Default owns the view; ViewPresets.follow() moves it.
    } else if (result) {
      const last = this._lastTrackedPosition;
      if (!last || movedBeyondJitter(last, result)) {
        this._lastTrackedPosition = { lat: result.lat, lon: result.lon };
        this._map.panTo([result.lat, result.lon]);
      }
    } else {
      this._lastTrackedPosition = null;
    }
  }

  private _moveTrackedMarker(newWinnerIdx: number): void {
    // Return old tracked marker to the cluster group.
    if (this._trackedMarkerIdx >= 0) {
      const old = this._markers.get(this._trackedMarkerIdx);
      if (old && this._map?.hasLayer(old)) {
        this._map.removeLayer(old);
        this._clusterGroup!.addLayer(old);
      }
    }

    // Promote new tracked marker out of the cluster group onto the map directly.
    if (newWinnerIdx >= 0) {
      const nw = this._markers.get(newWinnerIdx);
      if (nw) {
        if (this._clusterGroup!.hasLayer(nw)) this._clusterGroup!.removeLayer(nw);
        nw.addTo(this._map!);
      }
    }
    this._trackedMarkerIdx = newWinnerIdx;
  }

  // ── Toolbar ───────────────────────────────────────────────────────────────

  private _setupToolbar(): void {
    if (!this._map) return;
    const cfg = this._config;
    const showRecenter = recenterRequested(cfg) && cfg.static_map !== true;
    const showPlayback = shouldShowPlayback(cfg);
    if (!showRecenter && !showPlayback) return;
    // The button starts at the user's saved speed when the ViewerState cache
    // has it (filled after hydrate() — see _hydrateViewerState), else the
    // YAML default. The player doesn't exist yet: _initMap applies the same
    // value to it right after constructing it.
    const savedSpeed = loadPlaybackSpeed(this._viewerState, this._config.playback_speed);

    this._toolbar = new RadarToolbar({
      assetUrl: (file) => cardAssetUrl(this.hass, file),
      showRecenter,
      showPlayback,
      initialPlaying: cfg.start_paused !== true,
      onRecenter: () => this._onRecenter(),
      onClearStop: () => this._viewPresets?.clear(),
      onPlay: () => this._player?.togglePlay(),
      onSkipBack: () => this._player?.skipBack(),
      onSkipNext: () => this._player?.skipNext(),
      initialSpeed: savedSpeed,
      onSpeedChange: (m) => {
        this._player?.setSpeedMultiplier(m);
        // savePlaybackSpeed is a no-op when ViewerState is dormant
        // (admin opt-in off). In that case the speed still works for
        // this session — it just won't persist across reloads. Users
        // who want cross-device persistence enable viewer_layer_control
        // in the editor.
        savePlaybackSpeed(this._viewerState, m, this._config.playback_speed);
      },
    });
    this._toolbar.addTo(this._map);
  }

  // Push the current map centre + zoom into the editor's Lat/Long/Zoom
  // fields via a window event. The editor element (in editor.ts) listens
  // for this and calls config-changed itself — firing it from the card
  // causes HA to round-trip back through setConfig with the old stored
  // values, which would snap the map back.
  private _pushCenterToEditor(): void {
    if (!this._map) return;
    const c = this._map.getCenter();
    window.dispatchEvent(new CustomEvent('weather-radar-center-update', {
      detail: {
        center_latitude: Math.round(c.lat * 10000) / 10000,
        center_longitude: Math.round(c.lng * 10000) / 10000,
        zoom_level: this._map.getZoom(),
      },
    }));
  }

  private _setupDoubleTapAction(): void {
    if (!this._map) return;
    const action = this._config.double_tap_action;
    // Bail when the value is one we don't need a custom handler for:
    //   undefined / 'zoom_in' → Leaflet's built-in double-click zoom is
    //                           on (see _initMap); we sit out.
    //   'none'                → user explicitly asked for nothing; we
    //                           sit out AND _initMap turned zoom off too.
    if (action === undefined || action === 'zoom_in' || action === 'none') return;
    this._map.on('dblclick', (e: L.LeafletMouseEvent) => {
      L.DomEvent.stopPropagation(e);
      if (action === 'recenter') { this._onRecenter(); return; }
      if (action === 'toggle_play') { this._player?.togglePlay(); return; }
      // HA action object — e.g. {action: 'navigate', navigation_path: '/lovelace/1'}
      if (typeof action === 'object') {
        handleAction(this, this.hass, { tap_action: action as ActionConfig }, 'tap');
      }
    });
  }

  // One resolution for init, re-centre and the config-driven view sync:
  // re-centre and sync used to leave out the mobile device tracker, so on a
  // phone with no centre configured the button went home, not to the user.
  private _resolveCenter(): { lat: number; lon: number } {
    const cfg = this._config;
    const isMobile = isMobileDevice();
    const tracker = getCurrentUserInfo(this.hass)?.deviceTracker;
    return resolveCoordinatePair(
      getCoordinateConfig(cfg.center_latitude, undefined, isMobile, tracker),
      getCoordinateConfig(cfg.center_longitude, undefined, isMobile, tracker),
      this.hass?.config?.latitude ?? 0, this.hass?.config?.longitude ?? 0, this.hass,
    );
  }

  private _onRecenter(): void {
    this._viewPresets?.recenter();
  }

  private _onStopChange(change: StopChange): void {
    // Tapping the toolbar bubbles a pointerdown to the map container, which
    // marks a user move. This move is the card's: left marked, moveend would
    // copy the stop into the editor's centre fields and _resolveTracking
    // would skip its next update.
    this._userMoveInProgress = false;
    if (change.held === null) {
      // Back at rest, tracking resumes from where the winner is now, so it
      // doesn't pan again to a spot the rotation has just centred on.
      const w = resolveTracking(this._config?.markers ?? [], this.hass,
        this.hass?.config?.latitude ?? 0, this.hass?.config?.longitude ?? 0);
      this._lastTrackedPosition = w ? { lat: w.lat, lon: w.lon } : null;
    }
    this._toolbar?.showStopLabel(change.label, change.sticky);
    this._updateRecenterTitle();
  }

  /**
   * HA's edit dialog caps every card preview at 500 px
   * (`.content hui-card { max-width: 500px }`), even after a double-tap
   * widens the dialog; a card with grid_options is previewed inside a
   * stand-in one-column `hui-section`, capped the same way. In a sections
   * view the preview takes the width the card gets on the dashboard,
   * measured from its real section's grid, so a section spanning two
   * columns shows it at that width; in any other view it fills the pane.
   * Reads the dialog's private `_params`: if HA renames it, or the section
   * can't be found, the preview keeps HA's own width.
   */
  private _fitEditorPreview(): void {
    const dialog = closestAncestor(this, 'hui-dialog-edit-card') as
      (Element & { _params?: { sectionConfig?: object } }) | null;
    const container = closestAncestor(this, 'hui-card') as HTMLElement | null;
    if (!dialog?._params || !container) return;
    const sectionConfig = dialog._params.sectionConfig;
    const grid = sectionConfig ? findSectionGrid(sectionConfig) : null;
    if (sectionConfig && !grid) return;
    container.style.maxWidth = 'none';
    const standIn = closestAncestor(this, 'hui-section') as HTMLElement | null;
    if (standIn) standIn.style.maxWidth = 'none';
    if (!grid) {
      this.style.width = '';
      return;
    }
    const cs = getComputedStyle(grid);
    const count = cs.gridTemplateColumns.split(' ').length;
    const columns = cardColumns(this._config?.grid_options as { columns?: number | 'full' } | undefined,
      count, this.getGridOptions().columns as number);
    const width = sectionCardWidth(grid.getBoundingClientRect().width, count, parseFloat(cs.columnGap) || 0, columns);
    this.style.width = `${width}px`;
    this.style.maxWidth = '100%';
  }

  private _onPresetFocus = (): void => {
    if (this._isEditorPreview()) this._viewPresets?.edit(editorPresetFocus());
  };

  // A hand-made pan or zoom while the editor has a preset open sets that
  // preset, as it sets the card's centre otherwise.
  private _pushMapToPreset(index: number): void {
    if (!this._map) return;
    const c = this._map.getCenter();
    const detail: PresetMapMove = {
      index,
      latitude: Math.round(c.lat * 10000) / 10000,
      longitude: Math.round(c.lng * 10000) / 10000,
      zoom: this._map.getZoom(),
    };
    window.dispatchEvent(new CustomEvent(PRESET_MAP_EVENT, { detail }));
  }

  private _updateRecenterTitle(): void {
    if (this._viewPresets) this._toolbar?.setRecenterTitle(this._viewPresets.nextLabel());
  }

  // ── Navigation pause ──────────────────────────────────────────────────────

  private _setupProgressBarScrub(): void {
    const touchTarget = this.shadowRoot?.getElementById('div-progress-touch-target');
    if (!touchTarget) return;
    let active = false;

    const seek = (e: PointerEvent): void => {
      if (!this._player || this._player.frameCount === 0) return;
      const rect = touchTarget.getBoundingClientRect();
      this._player.scrubTo(progressBarFrameIndex(e.clientX, rect.left, rect.width, this._player.frameCount));
    };

    touchTarget.addEventListener('pointerdown', (e) => {
      active = true;
      touchTarget.setPointerCapture(e.pointerId);
      seek(e);
    });
    touchTarget.addEventListener('pointermove', (e) => { if (active) seek(e); });
    touchTarget.addEventListener('pointerup', () => {
      if (!active) return;
      active = false;
      this._player?.scrubEnd();
    });
    touchTarget.addEventListener('pointercancel', () => {
      active = false;
      this._player?.scrubEnd();
    });
  }

  private _setupNavListeners(): void {
    if (!this._map) return;
    // pointerdown and wheel fire for real user gestures but NOT for programmatic
    // moves like invalidateSize() or setView(). Use them to gate the save button.
    this._navContainer = (this._map as any).getContainer() as HTMLElement;
    this._markUserMove = (e: Event): void => {
      if (e.type === 'pointerdown' || e.type === 'wheel') {
        this._userMoveInProgress = true;
        this._viewPresets?.touch();
      }
      if (this._userMoveGraceTimer) clearTimeout(this._userMoveGraceTimer);
      this._userMoveGraceTimer = null;
      if (e.type === 'pointerdown') return;
      // A tap or wheel that moves nothing gets no moveend to clear the flag, and
      // tracking would stop. Wait first: a click-driven move (zoom button,
      // double-click zoom) starts after pointerup, one animation frame later.
      this._userMoveGraceTimer = setTimeout(() => {
        this._userMoveGraceTimer = null;
        if (this._userMoveStarted || !this._userMoveInProgress) return;
        this._userMoveInProgress = false;
        // A hass update skipped while the flag was set may be the last one for a while.
        if ((this._config?.markers ?? []).some(m => m.track)) this._resolveTracking();
        this._viewPresets?.follow();
      }, USER_MOVE_GRACE_MS);
    };
    for (const type of USER_MOVE_EVENTS) {
      if (type === 'wheel' && !isWheelZoomEnabled(this._config)) continue;
      this._navContainer.addEventListener(type, this._markUserMove, { passive: true });
    }

    this._map.on('movestart zoomstart', () => {
      if (this._userMoveInProgress) this._userMoveStarted = true;
      if (this._navReloadTimer) clearTimeout(this._navReloadTimer);
      this._player?.onNavPaused();
    });
    this._map.on('moveend zoomend', () => {
      if (this._navReloadTimer) clearTimeout(this._navReloadTimer);
      this._navReloadTimer = setTimeout(() => {
        this._player?.onNavSettled(getEffectiveTimeRange(this._config).frameCount);
      }, 100);
      // When the user is editing this card, push the new map view straight
      // into the editor's Lat/Long/Zoom fields. WYSIWYG — no save button.
      // editMode alone isn't enough (it just means the dashboard is
      // editable); _editorOpen is set by the editor element's lifecycle.
      // Not while a stop is held: panning around a preset isn't choosing
      // the card's centre.
      const presetFocus = this._userMoveInProgress ? this._previewPresetFocus() : null;
      if (presetFocus !== null) {
        // Only while the preview shows this preset: a pan elsewhere must not land in it.
        if (this._viewPresets?.held === presetFocus) this._pushMapToPreset(presetFocus);
      } else if (this._userMoveInProgress && this.editMode && this._editorOpen && !this._viewPresets?.isHolding
        && this._dialogRadarCards() < 2) {
        this._pushCenterToEditor();
      }
      this._userMoveInProgress = false;
      this._userMoveStarted = false;
      this._updateRecenterTitle();
    });
  }

  // Hazard-layer popups (lightning/wildfire/NWS-alerts) still use Leaflet's
  // autoPan to keep an off-edge popup fully visible — the popup itself has
  // no "reposition instead of panning" mode, and the alternative (shifting
  // the popup's own on-screen position) decouples its pointer tip from the
  // feature it's anchored to. Instead: let autoPan move the view as before,
  // then put the view back once the user is done with the popup, so
  // browsing hazard popups near the map edge doesn't leave it shifted.
  // Decision logic (when to restore vs. defer to a popup switch) lives in
  // PopupPanRestore — see popup-pan-restore.ts for the full rationale.
  private _setupPopupPanRestore(): void {
    const map = this._map;
    if (!map) return;
    map.on('popupopen', () => this._popupPanRestore.onOpen(() => map.getCenter()));
    // Leaflet fires autopanstart just before the autoPan's movestart; any
    // other movestart is a move the restore must not undo.
    let autoPanning = false;
    map.on('autopanstart', () => { autoPanning = true; });
    map.on('movestart', () => {
      if (!autoPanning) this._popupPanRestore.cancel();
      autoPanning = false;
    });
    // A sub-pixel autoPan rounds to no move and fires only moveend.
    map.on('moveend', () => { autoPanning = false; });
    map.on('popupclose', () => {
      const token = this._popupPanRestore.onClose();
      setTimeout(() => {
        const saved = this._popupPanRestore.onCloseSettled(token);
        if (!saved || this._map !== map) return;   // superseded, or torn down / reinitialised
        map.panTo(saved);
      }, 0);
    });
  }

  // ── Visibility / resize observers ─────────────────────────────────────────

  private _setupVisibilityObserver(): void {
    // Triggered by IntersectionObserver (card scrolled off-screen) AND
    // document.visibilitychange (tab hidden). Either condition pauses
    // ALL network activity we control: radar player frame loop +
    // overlay-layer polling timers. Tile fetches for the basemap and
    // labels naturally stop too — Leaflet only requests new tiles when
    // the view changes, which doesn't happen while the card is hidden.
    // Resuming needs both signals clear.
    this._offScreen = false;
    this._viewHidden = false;
    const onHide = (): void => {
      this._viewHidden = true;
      this._player?.onVisibilityHidden();
      this._pauseOverlays();
    };
    const onShow = (): void => {
      // The observer does not fire again on a tab switch, so a card that
      // is still scrolled away must stay paused.
      if (this._offScreen || document.hidden) return;
      this._viewHidden = false;
      this._player?.onVisibilityVisible();
      this._wildfireLayer?.resume();
      this._earthquakeLayer?.resume();
      this._alertsLayer?.resume();
      this._lightningLayer?.resume();
      this._windOverlay?.resume();
      this._windFlow?.resume();
      for (const layer of this._geoJsonLayers.values()) layer.resume();
    };
    // A map built in a tab that is already hidden gets no visibilitychange,
    // and the observer's first entry is intersecting: pause it here.
    this._visObserver = new IntersectionObserver((entries) => {
      this._offScreen = !entries[0].isIntersecting;
      if (entries[0].isIntersecting && !document.hidden) onShow();
      else onHide();
    }, { threshold: 0.1 });
    this._visObserver.observe(this);
    this._visibilityHandler = () => {
      if (document.hidden) onHide();
      else onShow();
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);
  }

  private _pauseOverlays(): void {
    this._wildfireLayer?.pause();
    this._earthquakeLayer?.pause();
    this._alertsLayer?.pause();
    this._lightningLayer?.pause();
    // Wind overlays were missing from this roster — and it matters
    // most for the streamline canvas: requestAnimationFrame is only
    // throttled when the TAB is hidden, not when the card is merely
    // scrolled off-screen, so the 15 fps particle loop used to keep
    // running at full rate into an invisible canvas indefinitely.
    this._windOverlay?.pause();
    this._windFlow?.pause();
    for (const layer of this._geoJsonLayers.values()) layer.pause();
  }

  // ⚠️  Do not "simplify" by removing the requestAnimationFrame defer or
  // the try/catch. Both compensate for a framework limitation in
  // leaflet.markercluster that we cannot fix from this side:
  //
  //   Markercluster initialises its internal cluster tree
  //   (`_topClusterLevel._bounds`) lazily, on the first event tick that
  //   needs bounds — there is NO public lifecycle hook to wait for "tree
  //   ready." Our ResizeObserver can fire BEFORE that first event tick,
  //   in which case calling map.invalidateSize() drives markercluster's
  //   resize handler into reading the undefined `_bounds` and throwing
  //   "Cannot read properties of undefined (reading 'lat')".
  //
  // The rAF defer gives the cluster tree's lazy init time to complete
  // (it's a microtask, so it lands before the next paint). The try/catch
  // is belt-and-braces for the rare case where the cluster tree is even
  // slower to settle than one rAF — the observer will fire again on the
  // next resize tick and re-attempt cleanly.
  //
  // Issue #110 is the original instance of the same root cause on the
  // zoomEnd path; this method handles the resize path. If a future
  // markercluster release adds a proper "ready" event, this method
  // becomes a candidate for simplification — until then, leave the
  // timing dance intact.
  private _setupResizeObserver(): void {
    const mapEl = this.shadowRoot?.getElementById('mapid');
    if (!mapEl) return;
    this._resizeObserver = new ResizeObserver(() => {
      requestAnimationFrame(() => {
        if (!this._map) return;
        try {
          this._map.invalidateSize();
        } catch (e) {
          console.warn('[weather-radar-card] invalidateSize() raised — likely the markercluster init race. Recovering on next resize.', e);
        }
      });
    });
    this._resizeObserver.observe(mapEl);
  }

  // ── Styles ────────────────────────────────────────────────────────────────

  static styles = [
    unsafeCSS(leafletCss),
    unsafeCSS(markerClusterCss),
    css`
      :host {
        display: block; isolation: isolate; height: 100%;
        /* DWD coverage overlay theme hooks. RGB picks the colour, alpha
           multiplies the original mask opacity (so wash density and outline
           antialiasing both scale). Set to "transparent" to hide. */
        --dwd-coverage-dim-color: rgba(0, 0, 0, 1);
        --dwd-coverage-outline-color: rgba(255, 0, 255, 1);
      }
      /* Leaflet blends every tile with plus-lighter for a Chromium seam bug
         (600120) and gives Safari an optimize-contrast hint. On WebKit either
         stops an image being composited straight from its decoded bitmap, so
         every tile got its own device-resolution backing store: 11.8 MB per
         512 px radar tile at 3x, 730 MB for a 13-frame loop, and iOS killed
         the page at its 2 GB limit on a pinch (Safari Web Inspector Layers
         panel, 2026-10-16). Safari has no seam bug; Leaflet tags it. */
      .leaflet-container.leaflet-safari img.leaflet-tile {
        mix-blend-mode: normal;
        image-rendering: auto;
      }
      /* flex-mode is the default: ha-card fills its container vertically
         (sections-grid cell), with min-height set inline from the user's
         height config so a regular dashboard still renders at the
         expected size. The map div is flex:1, absorbing whatever
         vertical space is left after the fixed-height chrome. */
      ha-card.flex-mode {
        overflow: hidden; position: relative;
        display: flex; flex-direction: column; height: 100%;
        /* Container-query context for the bottom-row narrow-width
           rule below (drops the date half of the timestamp at ≤397px). */
        container-type: inline-size;
      }
      ha-card.flex-mode #mapid {
        flex: 1 1 auto; min-height: 0;
      }
      /* aspect-mode (square_map without explicit height): the map div
         is square via aspect-ratio; ha-card grows to its content. Same
         behaviour as before the flex refactor. */
      ha-card.aspect-mode {
        overflow: hidden; position: relative;
        container-type: inline-size;
      }
      ha-card.aspect-mode #mapid {
        aspect-ratio: 1 / 1;
      }
      #mapid { width: 100%; position: relative; }
      .banner-stack {
        position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
        z-index: 1000; display: flex; flex-direction: column; gap: 4px;
        align-items: center; pointer-events: none; max-width: calc(100% - 16px);
      }
      .status-banner {
        background: rgba(180,60,0,0.85); color: #fff;
        padding: 4px 12px; border-radius: 4px;
        font: 12px/1.5 'Helvetica Neue',Arial,sans-serif;
        pointer-events: none; text-align: center;
      }
      .status-banner-info { background: rgba(40,80,160,0.85); }
      .marker-entity-picture {
        border-radius: 50%; border: 2px solid white;
        box-shadow: 0 1px 3px rgba(0,0,0,0.4); object-fit: cover;
      }
      .marker-mdi-icon { background: none; border: none; }
      .radar-toolbar { background: white; border-radius: 4px; }
      .radar-toolbar li { list-style: none; }
      /* A Leaflet bar laid out as a row: Leaflet's own rules assume a
         column (bottom borders, top/bottom corner radii). */
      .radar-layer-toggles { display: flex; background: white; }
      .radar-layer-toggles a.radar-layer-toggle {
        display: flex; align-items: center; justify-content: center;
        width: 30px; height: 30px; color: #444; border-radius: 0;
        border-bottom: none; border-right: 1px solid #ccc;
      }
      .radar-layer-toggles a.radar-layer-toggle:first-child { border-radius: 2px 0 0 2px; }
      .radar-layer-toggles a.radar-layer-toggle:last-child { border-right: none; border-radius: 0 2px 2px 0; }
      .radar-layer-toggles a.radar-layer-toggle:only-child { border-radius: 2px; }
      .radar-layer-toggle ha-icon { --mdc-icon-size: 20px; }
      .radar-layer-toggles a.radar-layer-toggle.off { color: #bbb; background: #f4f4f4; }
      /* Beside the bottom (re-centre) button, outside the bar. Taps pass
         through to the map unless it's a preset's chip, which clears it. */
      .radar-stop-label {
        position: absolute; right: calc(100% + 6px); bottom: 0;
        height: 30px; box-sizing: border-box; max-width: 180px;
        display: flex; align-items: center; gap: 6px; padding: 0 10px;
        background: white; background-clip: padding-box; color: #333;
        border: 2px solid rgba(0, 0, 0, 0.2); border-radius: 4px;
        font: inherit; line-height: 1; white-space: nowrap;
        pointer-events: none;
      }
      .radar-stop-label[hidden] { display: none; }
      .radar-stop-label.sticky { pointer-events: auto; cursor: pointer; }
      .radar-stop-name { overflow: hidden; text-overflow: ellipsis; }
      .radar-stop-clear { display: none; font-size: 16px; color: #666; }
      .radar-stop-label.sticky .radar-stop-clear { display: inline; }
      #div-progress-bar {
        position: relative; z-index: 1001;
        background: var(--ha-card-background, var(--card-background-color));
      }
      #div-progress-touch-target {
        position: absolute; left: 0; right: 0; bottom: 0;
        display: flex; align-items: flex-end;
        cursor: pointer; touch-action: none;
      }
      #div-progress-track {
        display: flex; width: 100%;
      }
      /* Bottom row: timestamp on the left, attribution on the right,
         centered spinner overlay. Flex layout so the two text blocks
         share the available width and never overlap on narrow cards
         (~390 px or less). Both can ellipsis-truncate when the row is
         too tight to show everything; the spinner is absolute-
         positioned so it doesn't participate in the flex flow. */
      #bottom-container {
        height: 32px; font-size: 10px; position: relative;
        display: flex; align-items: center;
        background: var(--ha-card-background, var(--card-background-color));
        color: var(--primary-text-color);
      }
      #bottom-container a { color: var(--primary-color); }
      #credits-toggle {
        display: none; flex: 0 0 auto; margin-left: auto; padding: 4px 8px;
        background: none; border: 0; cursor: pointer; white-space: nowrap;
        font: inherit; font-size: 12px; color: var(--primary-color);
      }
      /* Above Leaflet's controls (1000) and popup pane (1100). Shown only
         on narrow cards; the container query below turns it on. */
      #credits-popup {
        display: none; position: absolute; right: 4px; bottom: calc(100% + 4px);
        z-index: 1200; max-width: calc(100% - 8px); box-sizing: border-box;
        padding: 8px 32px 10px 12px; border-radius: 8px; font-size: 12px;
        background: var(--ha-card-background, var(--card-background-color, #fff));
        color: var(--primary-text-color);
        box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
      }
      .credits-title {
        margin-bottom: 4px; font-size: 11px; font-weight: 600;
        letter-spacing: 0.06em; text-transform: uppercase; opacity: 0.7;
      }
      .credits-grid {
        display: grid; grid-template-columns: auto 1fr;
        column-gap: 12px; row-gap: 4px; line-height: 1.4;
      }
      .credits-label { opacity: 0.65; }
      #credits-close {
        position: absolute; top: 2px; right: 2px; padding: 2px 8px;
        background: none; border: 0; cursor: pointer;
        font: inherit; font-size: 18px; line-height: 1; color: inherit;
      }
      #timestampid {
        flex: 0 1 auto; min-width: 0;
        max-width: calc(50% - 16px);
        overflow: hidden;
      }
      #timestamp {
        margin: 0; padding: 4px 8px; font-size: 12px; white-space: nowrap;
        overflow: hidden; text-overflow: ellipsis;
      }
      .ts-forecast { font-style: italic; }
      .ts-updating { opacity: 0.7; }
      .ts-stale { color: var(--warning-color, #ff9800); font-weight: 500; }
      #attribution {
        flex: 1 1 auto; min-width: 0;
        text-align: right; padding: 4px 8px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      /* On narrow cards (≤397px) drop the date prefix so just the time
         shows alongside the attribution. The timestamp is rendered as
         <span class="ts-date">… </span><span class="ts-time">…</span>
         in radar-player.ts so the two halves are independently
         hideable. Container query on ha-card means this responds to
         the card's actual width regardless of viewport (sections grid,
         panel mode, masonry — all "just work"). */
      @container (max-width: 397px) {
        .ts-date { display: none; }
        /* Credits move into the Sources popup, so the timestamp gets the
           rest of the row: clock time plus "1:20 hours ago". */
        #attribution { display: none; }
        #credits-toggle { display: block; }
        #credits-popup:not([hidden]) { display: block; }
        #timestampid { flex: 1 1 auto; max-width: none; }
      }
      /* Very narrow: just the relative label, "(latest)" on the newest. */
      @container (max-width: 279px) {
        .ts-time-optional, .ts-sep { display: none; }
      }
      .map-dark .leaflet-control-scale-line {
        color: #bbb; border-color: #bbb; background: rgba(0,0,0,0.5);
        text-shadow: none;
      }
      /* Leaflet defaults give controls (zoom, scale) z-index 1000 and the
         popup pane z-index 700, so an open wildfire / NWS-alert popup
         renders BEHIND the zoom buttons and gets visually clipped on
         small cards. Lift the popup pane above the controls — the user
         has to close the popup to interact with the controls again,
         which is the expected modal-ish UX for these popups. */
      .leaflet-popup-pane { z-index: 1100; }
      /* Light tiles shown as a dark map (Auto/MapTiles dark, custom_tile_theme:
         invert). ha-map-card's theme_mode: dark filter, but greyer: at its
         saturate(0.3) forests stay green and roads pink, competing with the
         radar; at 0 the sea turns lighter than the land. hue-rotate undoes
         most of invert()'s hue flip. */
      .${unsafeCSS(CUSTOM_INVERT_CLASS)} {
        filter: invert(0.9) hue-rotate(170deg) brightness(1.5) contrast(1.2) saturate(0.15);
      }
      .loading-spinner {
        position: absolute; top: 50%; left: 50%;
        transform: translate(-50%, -50%);
        width: 20px; height: 20px;
        display: flex; align-items: center; justify-content: center;
        pointer-events: none;
      }
      .loading-spinner-arc {
        width: 16px; height: 16px; box-sizing: border-box;
        border: 2px solid var(--divider-color, rgba(0,0,0,0.15));
        border-top-color: var(--primary-text-color);
        border-radius: 50%;
        animation: wrc-spinner-rotate 0.8s linear infinite;
      }
      @keyframes wrc-spinner-rotate {
        to { transform: rotate(360deg); }
      }
      @media (prefers-reduced-motion: reduce) {
        .loading-spinner-arc { animation: none; }
      }
    `,
  ];
}
