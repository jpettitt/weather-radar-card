import * as L from 'leaflet';
import { formatDate, type FrontendLocaleData, type HomeAssistant } from 'custom-card-helpers';
import { sharedCanvasRenderer } from './shared-canvas-renderer';
import { escapeHtml } from './string-utils';
import { DATA_TIMEOUT_MS, withTimeout } from './fetch-timeout';
import { refreshOverrideMs } from './refresh-override';

export interface GeoJsonOverlaySource {
  id: string;
  name: string;
  /** URL that answers with a GeoJSON FeatureCollection. Set this or `entity`, not both. */
  url?: string;
  /** Entity whose `features` attribute holds GeoJSON Features. The card makes no request for it. */
  entity?: string;
  /** Optional Material Design Icon for this source's layer-toggle button. */
  icon?: string;
  /** External GeoJSON sources are opt-in so an added config never fetches unexpectedly. */
  enabled?: boolean;
  color?: string;
  color_property?: string;
  color_map?: Record<string, string>;
  fallback_color?: string;
  popup_fields?: string[];
  date_properties?: string[];
  attribution?: string;
  /** Minutes between refresh attempts; omitted means fetch once per layer lifetime. */
  refresh_minutes?: number;
  /** [west, south, east, north] in WGS84; hide and skip requests outside it. */
  bounds?: [number, number, number, number];
  /** Do not render or fetch until the map reaches this Leaflet zoom level. */
  min_zoom?: number;
}

const DEFAULT_COLOR = '#3388ff';
const LINE_WEIGHT = 3;
const MIN_REFRESH_MS = 60_000;
/** Maximum features accepted from one URL response; larger data stays behind a purpose-built API. */
export const MAX_URL_FEATURES = 1000;
/** Most entries an entity's `features` list may hold; a longer list is refused. */
export const MAX_ENTITY_FEATURES = 1000;
/** Most characters the `features` list may take as JSON; a larger list is refused. */
export const MAX_ENTITY_JSON_LENGTH = 256 * 1024;
const cachedLineFeatures = new Map<string, GeoJSON.Feature[]>();
// The card asks for its sources on each render, so a duplicate id is
// reported once per page session, not once per call.
const warnedDuplicateIds = new Set<string>();

/** Test-only escape hatch for the process-wide source cache. */
export function _resetGeoJsonOverlayCacheForTests(): void {
  cachedLineFeatures.clear();
  warnedDuplicateIds.clear();
}

/**
 * Sources that the dashboard author deliberately enabled. Only the first
 * enabled source with a given id is kept; a later one gets one warning.
 */
export function enabledGeoJsonSources(sources: GeoJsonOverlaySource[] | undefined): GeoJsonOverlaySource[] {
  const ids = new Set<string>();
  return (sources ?? []).filter((source) => {
    if (source.enabled !== true || !hasOneOrigin(source)) return false;
    if (ids.has(source.id)) {
      warnDuplicateId(source.id);
      return false;
    }
    ids.add(source.id);
    return true;
  });
}

function warnDuplicateId(id: string): void {
  if (warnedDuplicateIds.has(id)) return;
  warnedDuplicateIds.add(id);
  console.warn(`GeoJSON overlay "${id}": another enabled source has the same id; only the first one is drawn`);
}

function hasOneOrigin(source: GeoJsonOverlaySource): boolean {
  const hasUrl = typeof source.url === 'string' && source.url !== '';
  const hasEntity = typeof source.entity === 'string' && source.entity !== '';
  return hasUrl !== hasEntity;
}

/** An entity's `features` read: the line features, or why the whole list was refused. */
export type EntityFeaturesRead =
  | { ok: true; features: GeoJSON.Feature[] }
  | { ok: false; reason: string };

/**
 * The line features on an entity's `features` attribute. A list that is not
 * an array, has more than MAX_ENTITY_FEATURES entries or is longer than
 * MAX_ENTITY_JSON_LENGTH as JSON is refused as a whole, so the layer can
 * keep its last good data. Inside an accepted list, an entry with malformed
 * line coordinates is left out alone. A missing entity, or one with no
 * `features` attribute (for example while it is unavailable), gives no features.
 */
export function entityLineFeatures(hass: HomeAssistant | undefined, entityId: string): EntityFeaturesRead {
  const list: unknown = hass?.states?.[entityId]?.attributes?.features;
  if (list === undefined) return { ok: true, features: [] };
  const refusal = entityListRefusal(list);
  if (refusal) return { ok: false, reason: refusal };
  const features = (list as unknown[]).filter(
    (item): item is GeoJSON.Feature => isFeatureObject(item) && isLineFeature(item),
  );
  return { ok: true, features };
}

function entityListRefusal(list: unknown): string | null {
  if (!Array.isArray(list)) return 'features is not a list';
  if (list.length > MAX_ENTITY_FEATURES) {
    return `has ${list.length} features, more than the limit of ${MAX_ENTITY_FEATURES}`;
  }
  let length: number;
  try {
    length = JSON.stringify(list).length;
  } catch {
    return 'features cannot be read as JSON';
  }
  if (length > MAX_ENTITY_JSON_LENGTH) {
    return `features is ${length} characters as JSON, more than the limit of ${MAX_ENTITY_JSON_LENGTH}`;
  }
  return null;
}

/**
 * The value that changes when the entity's attributes change. Home
 * Assistant sets `last_updated` on every state or attribute change, so the
 * layer draws again only when the entity changed, not on every hass update.
 */
export function entityChangeKey(hass: HomeAssistant | undefined, entityId: string): string {
  return hass?.states?.[entityId]?.last_updated ?? '';
}

export function isGeoJsonSourceRelevant(map: L.Map, source: GeoJsonOverlaySource): boolean {
  if (source.min_zoom != null && map.getZoom() < source.min_zoom) return false;
  if (!source.bounds) return true;
  const [west, south, east, north] = source.bounds;
  const view = map.getBounds();
  return view.getEast() >= west && view.getWest() <= east && view.getNorth() >= south && view.getSouth() <= north;
}

export function colorForFeature(
  properties: GeoJSON.GeoJsonProperties | undefined,
  source: GeoJsonOverlaySource,
): string {
  const value = source.color_property ? properties?.[source.color_property] : undefined;
  const mapped = typeof value === 'string' && source.color_map && Object.hasOwn(source.color_map, value)
    ? source.color_map[value]
    : undefined;
  return mapped ?? source.fallback_color ?? source.color ?? DEFAULT_COLOR;
}

export function buildPopupHtml(
  properties: GeoJSON.GeoJsonProperties | undefined,
  source: GeoJsonOverlaySource,
  locale?: FrontendLocaleData,
): string {
  const rows = (source.popup_fields ?? []).flatMap((field) => {
    const value = properties?.[field];
    if (value == null || value === '') return [];
    return `<div><b>${escapeHtml(fieldLabel(field))}:</b> ${escapeHtml(formatPopupValue(value, field, source, locale))}</div>`;
  });
  const attribution = source.attribution
    ? `<div style="margin-top:6px;font-size:10px;color:#666">Source: ${escapeHtml(source.attribution)}</div>`
    : '';
  return `<div style="font:12px/1.4 'Helvetica Neue',Arial,sans-serif;min-width:180px">${rows.join('')}${attribution}</div>`;
}

function fieldLabel(field: string): string {
  return field.replace(/([a-z])([A-Z])/g, '$1 $2');
}

function isIsoDateString(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value);
}

function formatPopupValue(
  value: unknown,
  field: string,
  source: GeoJsonOverlaySource,
  locale: FrontendLocaleData | undefined,
): string {
  if (source.date_properties?.includes(field) && (typeof value === 'number' || isIsoDateString(value))) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return locale ? formatDate(date, locale) : date.toLocaleDateString();
  }
  return String(value);
}

function isSameOriginUrl(url: string, hass: HomeAssistant): boolean {
  try {
    const hassUrl = hass.auth.data.hassUrl;
    return new URL(url, hassUrl).origin === new URL(hassUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Fetches and displays the linework from one external GeoJSON FeatureCollection.
 * The card owns its lifecycle; this class is intentionally unaware of card config
 * so subsequent phases can add configuration and toggle wiring independently.
 */
export class GeoJsonOverlayLayer {
  private _layer: L.GeoJSON | null = null;

  private _abortCtrl: AbortController | null = null;

  private _generation = 0;

  private _refreshTimer: ReturnType<typeof setTimeout> | null = null;

  private _refreshDueAt: number | null = null;

  private _request: Promise<void> | null = null;

  private _started = false;

  private _paused = false;

  private _openFeatureId: string | number | null = null;

  private _openPopupLatLng: L.LatLng | null = null;

  private _restoringPopup = false;

  // For an entity source: the entity's change key at the last draw; null when nothing is drawn.
  private _entityKey: string | null = null;

  // For an entity source: the features of the last accepted read, drawn again in place of a refused one.
  private _entityLastGood: GeoJSON.Feature[] | null = null;

  private readonly _onMapChanged = (): void => { void this._updateRelevance(); };

  constructor(
    private readonly _map: L.Map,
    private readonly _source: () => GeoJsonOverlaySource,
    private readonly _getLocale?: () => FrontendLocaleData | undefined,
    private _hass?: HomeAssistant,
  ) {}

  /** Takes the card's new hass. Only an entity source draws again, and only when its entity changed. */
  updateHass(hass: HomeAssistant): void {
    this._hass = hass;
    if (this._started && this._source().entity) void this._updateRelevance();
  }

  async start(): Promise<void> {
    if (!this._started) {
      this._started = true;
      this._map.on('moveend zoomend', this._onMapChanged);
    }
    await this._updateRelevance();
  }

  private async _updateRelevance(): Promise<void> {
    if (this._paused) return;
    const source = this._source();
    if (!isGeoJsonSourceRelevant(this._map, source)) {
      this._suspend();
      return;
    }
    if (source.entity) {
      this._drawEntity(source, source.entity);
      return;
    }
    if (this._layer) return;
    const cached = cachedLineFeatures.get(source.url ?? '');
    if (cached) {
      this._render(cached, source);
      this._scheduleRefresh();
      return;
    }
    await this._refresh();
  }

  /**
   * Draws an entity source from the hass the layer holds. It makes no
   * request and keeps no timer: the card's hass updates are its refresh.
   */
  private _drawEntity(source: GeoJsonOverlaySource, entityId: string): void {
    const key = entityChangeKey(this._hass, entityId);
    if (key === this._entityKey) return;
    // Recorded before the draw, so a draw that fails is warned once per
    // entity change, not again on every hass update.
    this._entityKey = key;
    const features = this._acceptedEntityFeatures(source, entityId);
    if (features === null) return;
    try {
      this._render(features, source);
    } catch (err) {
      // Entity data comes from any integration; keep a bad feature out of the card's Lit lifecycle.
      console.warn(`GeoJSON overlay "${source.id}" draw failed`, err);
    }
  }

  /**
   * The features to draw for the entity's current data. A refused list keeps
   * the last good data: it gives null while that is still drawn, and the last
   * good features when the layer must draw again (for example back in bounds).
   */
  private _acceptedEntityFeatures(source: GeoJsonOverlaySource, entityId: string): GeoJSON.Feature[] | null {
    const read = entityLineFeatures(this._hass, entityId);
    if (read.ok) {
      this._entityLastGood = read.features;
      return read.features;
    }
    console.warn(`GeoJSON overlay "${source.id}": ${entityId} ${read.reason}; the last good data stays`);
    return this._layer ? null : this._entityLastGood;
  }

  private _stopRefreshWork(): void {
    this._generation++;
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._refreshTimer = null;
    this._abortCtrl?.abort();
    this._abortCtrl = null;
  }

  pause(): void {
    if (this._paused) return;
    this._paused = true;
    this._stopRefreshWork();
  }

  resume(): void {
    if (!this._paused) return;
    this._paused = false;
    if (this._source().entity) {
      // The entity may have changed while the card was hidden.
      void this._updateRelevance();
    } else if (this._layer && this._refreshDueAt !== null) {
      const remaining = this._refreshDueAt - Date.now();
      if (remaining <= 0) void this._refresh();
      else this._armRefresh(remaining);
    } else if (!this._layer) {
      void this._updateRelevance();
    }
  }

  private _suspend(): void {
    this._stopRefreshWork();
    if (this._layer) this._map.removeLayer(this._layer);
    this._layer = null;
    this._entityKey = null;
  }

  private async _refresh(): Promise<void> {
    if (this._paused) return;
    if (this._request) {
      await this._request;
      if (this._started && isGeoJsonSourceRelevant(this._map, this._source())) await this._refresh();
      return;
    }
    const generation = this._generation;
    const source = this._source();
    const ctrl = new AbortController();
    this._abortCtrl = ctrl;
    this._request = (async () => {
      try {
        const data = await withTimeout(DATA_TIMEOUT_MS, ctrl.signal, async (signal) => {
          const request: RequestInit = { cache: 'no-cache', redirect: 'error', signal };
          const response = this._hass && isSameOriginUrl(source.url ?? '', this._hass)
            ? await this._hass.fetchWithAuth(source.url ?? '', request)
            : await fetch(source.url ?? '', request);
          if (!response.ok) throw new Error(`GeoJSON overlay fetch ${response.status}`);
          return response.json() as Promise<GeoJSON.FeatureCollection>;
        });
        if (ctrl.signal.aborted || generation !== this._generation) return;
        const responseFeatures = data?.features ?? [];
        if (responseFeatures.length > MAX_URL_FEATURES) {
          throw new Error(`GeoJSON overlay response has ${responseFeatures.length} features, more than the limit of ${MAX_URL_FEATURES}`);
        }
        const features = responseFeatures.filter(isLineFeature);
        cachedLineFeatures.set(source.url ?? '', features);
        this._render(features, source);
      } catch (err) {
        if ((err as Error)?.name !== 'AbortError') console.warn(`GeoJSON overlay "${source.id}" fetch failed`, err);
      } finally {
        if (this._abortCtrl === ctrl) this._abortCtrl = null;
        this._request = null;
        if (generation === this._generation) this._scheduleRefresh();
      }
    })();
    return this._request;
  }

  private _scheduleRefresh(): void {
    if (this._paused) return;
    const refreshMs = refreshOverrideMs(this._source().refresh_minutes, 60_000, MIN_REFRESH_MS);
    if (refreshMs === null) {
      this._refreshDueAt = null;
      return;
    }
    this._refreshDueAt = Date.now() + refreshMs;
    this._armRefresh(refreshMs);
  }

  private _armRefresh(delayMs: number): void {
    if (this._refreshTimer) clearTimeout(this._refreshTimer);
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this._refreshDueAt = null;
      void this._refresh();
    }, delayMs);
  }

  clear(): void {
    this._started = false;
    this._refreshDueAt = null;
    this._openFeatureId = null;
    this._openPopupLatLng = null;
    this._entityLastGood = null;
    this._map.off('moveend zoomend', this._onMapChanged);
    this._suspend();
  }

  private _render(features: GeoJSON.Feature[], source: GeoJsonOverlaySource): void {
    const popupId = this._openFeatureId;
    const popupLatLng = this._openPopupLatLng;
    const popupLayers: L.Layer[] = [];
    this._restoringPopup = popupId !== null;
    if (this._layer) this._map.removeLayer(this._layer);
    this._layer = L.geoJSON(features, {
      renderer: sharedCanvasRenderer(this._map),
      style: (feature) => ({ color: colorForFeature(feature?.properties, source), weight: LINE_WEIGHT }),
      onEachFeature: (feature, layer) => {
        if ((source.popup_fields?.length ?? 0) === 0) return;
        const featureId = stableFeatureId(feature);
        layer.on('popupopen', () => {
          this._openFeatureId = featureId;
          this._openPopupLatLng = layer.getPopup()?.getLatLng() ?? null;
        });
        layer.on('popupclose', () => {
          if (!this._restoringPopup) {
            this._openFeatureId = null;
            this._openPopupLatLng = null;
          }
        });
        layer.bindPopup(() => buildPopupHtml(feature.properties, source, this._getLocale?.()), {
          autoPan: true,
          autoPanPadding: [12, 12],
        });
        if (featureId !== null && featureId === popupId) popupLayers.push(layer);
      },
    } as L.GeoJSONOptions);
    this._layer.addTo(this._map);
    this._restoringPopup = false;
    if (popupLayers.length > 0) (popupLayers[0] as L.Path).openPopup(popupLatLng ?? undefined);
    else if (popupId !== null) {
      this._openFeatureId = null;
      this._openPopupLatLng = null;
    }
  }
}

function stableFeatureId(feature: GeoJSON.Feature): string | number | null {
  return typeof feature.id === 'string' || typeof feature.id === 'number' ? feature.id : null;
}

function isFeatureObject(item: unknown): item is GeoJSON.Feature {
  return typeof item === 'object' && item !== null && (item as { type?: unknown }).type === 'Feature';
}

function isLineFeature(feature: GeoJSON.Feature): boolean {
  const geometry = feature.geometry;
  if (geometry?.type === 'LineString') return isLineCoordinates(geometry.coordinates);
  if (geometry?.type === 'MultiLineString') {
    return Array.isArray(geometry.coordinates) && geometry.coordinates.length > 0
      && geometry.coordinates.every(isLineCoordinates);
  }
  return false;
}

/** At least two positions, each with a finite longitude and latitude. Leaflet throws on less. */
function isLineCoordinates(coordinates: unknown): boolean {
  return Array.isArray(coordinates) && coordinates.length >= 2 && coordinates.every(
    (position) => Array.isArray(position) && Number.isFinite(position[0]) && Number.isFinite(position[1]),
  );
}
