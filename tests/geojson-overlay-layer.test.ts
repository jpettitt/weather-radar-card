import { afterEach, describe, expect, it, vi } from 'vitest';
import * as L from 'leaflet';
import type { HomeAssistant } from 'custom-card-helpers';
import {
  GeoJsonOverlayLayer, enabledGeoJsonSources, colorForFeature, buildPopupHtml, isGeoJsonSourceRelevant,
  entityChangeKey, entityLineFeatures, MAX_ENTITY_FEATURES, MAX_ENTITY_JSON_LENGTH,
  _resetGeoJsonOverlayCacheForTests,
} from '../src/geojson-overlay-layer';

vi.mock('../src/shared-canvas-renderer', () => ({ sharedCanvasRenderer: () => undefined }));

const TRAILS: GeoJSON.FeatureCollection = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      id: 188052,
      properties: { TrailName: 'Mores Mountain Interpretive Trail' },
      geometry: {
        type: 'LineString',
        coordinates: [[-116.2, 43.7], [-116.19, 43.71]],
      },
    },
  ],
};

function makeMap(): L.Map {
  const el = document.createElement('div');
  Object.defineProperty(el, 'clientWidth', { value: 600 });
  Object.defineProperty(el, 'clientHeight', { value: 400 });
  document.body.appendChild(el);
  return L.map(el).setView([43.7, -116.2], 10, { animate: false });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  _resetGeoJsonOverlayCacheForTests();
  document.body.replaceChildren();
});

describe('GeoJsonOverlayLayer', () => {
  const ridgeSource = {
    id: 'ridge_to_rivers',
    name: 'Trail Conditions',
    url: 'https://example.invalid/trails.geojson',
    color_property: 'Condition',
    color_map: {
      'Dry / Tacky - Enjoy': '#2e7d32',
      'Muddy – DO NOT USE': '#c62828',
    },
    fallback_color: '#6b7280',
    popup_fields: ['TrailName', 'Condition', 'ConditionDate', 'ConditionNotes', 'TrailSubSystem'],
    date_properties: ['ConditionDate'],
    attribution: 'Ridge to Rivers',
  };

  it('uses a mapped property colour and a neutral fallback', () => {
    expect(colorForFeature({ Condition: 'Dry / Tacky - Enjoy' }, ridgeSource)).toBe('#2e7d32');
    expect(colorForFeature({ Condition: 'Unknown' }, ridgeSource)).toBe('#6b7280');
    expect(colorForFeature({ Condition: 'constructor' }, ridgeSource)).toBe('#6b7280');
    expect(colorForFeature({}, ridgeSource)).toBe('#6b7280');
  });

  it('builds an escaped popup with configured date fields and attribution', () => {
    const popup = buildPopupHtml({
      TrailName: '<img src=x onerror=alert(1)>',
      Condition: 'Muddy – DO NOT USE',
      ConditionDate: 1710928070000,
      ConditionNotes: 'Turn around <script>alert(1)</script>',
      TrailSubSystem: 'Camels Back / Hulls Gulch',
    }, ridgeSource);

    expect(popup).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(popup).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(popup).toContain('2024');
    expect(popup).toContain('Source: Ridge to Rivers');
  });

  it('formats ISO 8601 strings named in date_properties', () => {
    const popup = buildPopupHtml({ updated: '2026-12-08T06:37:16Z' }, {
      id: 'cap', name: 'CAP', url: 'https://example.invalid/cap.geojson',
      popup_fields: ['updated'], date_properties: ['updated'],
    });

    expect(popup).toContain('2026');
    expect(popup).not.toContain('T06:37:16Z');
  });

  it('keeps overlays off until the dashboard explicitly enables them', () => {
    expect(enabledGeoJsonSources([
      { id: 'off', name: 'Off', url: 'https://example.invalid/off.geojson' },
      { id: 'on', name: 'On', url: 'https://example.invalid/on.geojson', enabled: true },
    ])).toEqual([
      { id: 'on', name: 'On', url: 'https://example.invalid/on.geojson', enabled: true },
    ]);
  });

  it('keeps only the first enabled source for each configured id', () => {
    expect(enabledGeoJsonSources([
      { id: 'duplicate', name: 'First', url: 'https://example.invalid/first.geojson', enabled: true },
      { id: 'duplicate', name: 'Second', url: 'https://example.invalid/second.geojson', enabled: true },
    ])).toEqual([
      { id: 'duplicate', name: 'First', url: 'https://example.invalid/first.geojson', enabled: true },
    ]);
  });

  it('warns once, naming the id, when an enabled source repeats an id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sources = [
      { id: 'tracks', name: 'First', url: 'https://example.invalid/first.geojson', enabled: true },
      { id: 'tracks', name: 'Second', entity: 'sensor.tracks', enabled: true },
    ];
    enabledGeoJsonSources(sources);
    enabledGeoJsonSources(sources);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('"tracks"');
    warn.mockRestore();
  });

  it('does not warn for distinct ids or for a disabled source that repeats an id', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    enabledGeoJsonSources([
      { id: 'a', name: 'A', url: 'https://example.invalid/a.geojson', enabled: true },
      { id: 'b', name: 'B', entity: 'sensor.b', enabled: true },
      { id: 'a', name: 'A off', url: 'https://example.invalid/a2.geojson' },
    ]);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('only considers a bounded source relevant near its configured area and zoom', () => {
    const map = makeMap();
    const source = {
      id: 'boise', name: 'Boise', url: 'https://example.invalid/boise.geojson',
      bounds: [-116.32, 43.53, -115.97, 43.81] as [number, number, number, number], min_zoom: 9,
    };
    expect(isGeoJsonSourceRelevant(map, source)).toBe(true);
    map.setView([45.0, -114.0], 10, { animate: false });
    expect(isGeoJsonSourceRelevant(map, source)).toBe(false);
    map.setView([43.7, -116.2], 8, { animate: false });
    expect(isGeoJsonSourceRelevant(map, source)).toBe(false);
    map.remove();
  });

  it('hides a bounded source after the map leaves its relevant area', async () => {
    const map = makeMap();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify(TRAILS), { status: 200 })));
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'bounded', name: 'Bounded', url: 'https://example.invalid/bounded.geojson',
      bounds: [-116.32, 43.53, -115.97, 43.81], min_zoom: 9,
    }));
    await layer.start();
    map.setView([45.0, -114.0], 10, { animate: false });
    map.fire('moveend');

    const mapLayers: L.Layer[] = [];
    map.eachLayer((parent) => mapLayers.push(parent));
    expect(mapLayers.some((parent) => parent instanceof L.GeoJSON)).toBe(false);
    layer.clear();
    map.remove();
  });

  it('reuses a successful source cache when an overlay is toggled back on', async () => {
    const map = makeMap();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(TRAILS), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const source = { id: 'cached', name: 'Cached', url: 'https://example.invalid/cached.geojson' };

    const first = new GeoJsonOverlayLayer(map, () => source);
    await first.start();
    first.clear();
    const second = new GeoJsonOverlayLayer(map, () => source);
    await second.start();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.clear();
    map.remove();
  });

  it('holds a positive refresh override to one minute', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(TRAILS), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'floor', name: 'Floor', url: 'https://example.invalid/floor.geojson', refresh_minutes: 0.001,
    }));

    await layer.start();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    layer.clear();
    map.remove();
  });

  it('continues scheduled refreshes after a request times out', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>(() => {}))
      .mockResolvedValueOnce(new Response(JSON.stringify(TRAILS), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'timeout', name: 'Timeout', url: 'https://example.invalid/timeout.geojson', refresh_minutes: 1,
    }));

    const started = layer.start();
    await vi.advanceTimersByTimeAsync(30_000);
    await started;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    layer.clear();
    map.remove();
  });

  it('refreshes immediately on resume when its preserved due time elapsed while hidden', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(TRAILS), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'overdue', name: 'Overdue', url: 'https://example.invalid/overdue.geojson', refresh_minutes: 5,
    }));

    await layer.start();
    await vi.advanceTimersByTimeAsync(120_000);
    layer.pause();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    layer.resume();
    await vi.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    layer.clear();
    map.remove();
  });

  it('pauses refreshes while hidden and resumes them when visible', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(TRAILS), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'pausable', name: 'Pausable', url: 'https://example.invalid/pausable.geojson', refresh_minutes: 1,
    }));

    await layer.start();
    layer.pause();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    layer.resume();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    layer.clear();
    map.remove();
  });

  it('refreshes at the configured interval and preserves rendered data when refresh fails', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(TRAILS), { status: 200 }))
      .mockRejectedValueOnce(new Error('service unavailable'));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'refreshing', name: 'Refreshing', url: 'https://example.invalid/refresh.geojson', refresh_minutes: 1,
    }));

    await layer.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const mapLayers: L.Layer[] = [];
    map.eachLayer((parent) => mapLayers.push(parent));
    expect(mapLayers.some((parent) => parent instanceof L.GeoJSON)).toBe(true);
    layer.clear();
    map.remove();
  });

  it('uses Home Assistant authentication for same-origin URL sources', async () => {
    const map = makeMap();
    const fetchWithAuth = vi.fn().mockResolvedValue(new Response(JSON.stringify(TRAILS), { status: 200 }));
    const browserFetch = vi.fn();
    vi.stubGlobal('fetch', browserFetch);
    const layer = new GeoJsonOverlayLayer(
      map,
      () => ({ id: 'protected', name: 'Protected', url: 'https://ha.example/api/storm-tracks', enabled: true }),
      undefined,
      { fetchWithAuth, auth: { data: { hassUrl: 'https://ha.example' } } } as unknown as HomeAssistant,
    );

    await layer.start();

    expect(fetchWithAuth).toHaveBeenCalledWith(
      'https://ha.example/api/storm-tracks',
      expect.objectContaining({ cache: 'no-cache', redirect: 'error' }),
    );
    expect(browserFetch).not.toHaveBeenCalled();
    layer.clear();
    map.remove();
  });

  it('rejects an oversized URL response and keeps the last successful linework', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const oversized: GeoJSON.FeatureCollection = {
      type: 'FeatureCollection',
      features: Array.from({ length: 1001 }, (_, id) => ({ ...TRAILS.features[0], id })),
    };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(TRAILS), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify(oversized), { status: 200 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'limited', name: 'Limited', url: 'https://example.invalid/limited.geojson', refresh_minutes: 1,
    }));

    await layer.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('fetch failed'), expect.any(Error));
    expect((warn.mock.calls[0][1] as Error).message).toContain('more than the limit');
    const parents: L.Layer[] = [];
    map.eachLayer((parent) => parents.push(parent));
    expect(parents.filter((parent) => parent instanceof L.GeoJSON).flatMap((parent) => parent.getLayers())).toHaveLength(1);
    warn.mockRestore();
    layer.clear();
    map.remove();
  });

  it('keeps an identified feature popup open across a refresh', async () => {
    vi.useFakeTimers();
    const map = makeMap();
    const fetchMock = vi.fn(() => Promise.resolve(new Response(JSON.stringify(TRAILS), { status: 200 })));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'popup', name: 'Popup', url: 'https://example.invalid/popup.geojson', refresh_minutes: 1,
      popup_fields: ['TrailName'],
    }));
    await layer.start();
    const parents: L.Layer[] = [];
    map.eachLayer((parent) => parents.push(parent));
    const first = parents.find((parent) => parent instanceof L.GeoJSON) as L.GeoJSON;
    const tappedAt = L.latLng(43.7, -116.29);
    (first.getLayers()[0] as L.Path).openPopup(tappedAt);

    await vi.advanceTimersByTimeAsync(60_000);

    expect(map.hasLayer(first)).toBe(false);
    const refreshedParents: L.Layer[] = [];
    map.eachLayer((parent) => refreshedParents.push(parent));
    const refreshed = refreshedParents.find((parent) => parent instanceof L.GeoJSON) as L.GeoJSON;
    const refreshedPath = refreshed.getLayers()[0] as L.Path;
    expect(refreshedPath.isPopupOpen()).toBe(true);
    expect(refreshedPath.getPopup()?.getLatLng()).toEqual(tappedAt);
    layer.clear();
    map.remove();
  });

  it('fetches GeoJSON and draws its line features in the configured fixed colour', async () => {
    const map = makeMap();
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(TRAILS), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => ({
      id: 'ridge_to_rivers',
      name: 'Trail Conditions',
      url: 'https://example.invalid/trails.geojson',
      color: '#0055aa',
    }));

    await layer.start();

    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.invalid/trails.geojson',
      expect.objectContaining({ cache: 'no-cache' }),
    );
    const mapLayers: L.Layer[] = [];
    map.eachLayer((parent) => mapLayers.push(parent));
    const rendered = mapLayers
      .flatMap((parent) => parent instanceof L.GeoJSON ? parent.getLayers() : []) as L.Path[];
    expect(rendered).toHaveLength(1);
    expect(rendered[0].options.color).toBe('#0055aa');

    layer.clear();
    const afterClear: L.Layer[] = [];
    map.eachLayer((parent) => afterClear.push(parent));
    expect(afterClear.some((parent) => parent instanceof L.GeoJSON)).toBe(false);
    map.remove();
  });
});

describe('GeoJsonOverlayLayer entity source', () => {
  const ENTITY = 'sensor.storm_tracks';
  const line = (id: number, lon = -116.2): GeoJSON.Feature => ({
    type: 'Feature',
    id,
    properties: { name: `Track ${id}` },
    geometry: { type: 'LineString', coordinates: [[lon, 43.7], [lon + 0.01, 43.71]] },
  });
  const hassWith = (features: unknown, lastUpdated = '2026-01-01T00:00:00+00:00'): HomeAssistant => ({
    states: { [ENTITY]: { entity_id: ENTITY, state: 'ok', attributes: { features }, last_updated: lastUpdated } },
  }) as unknown as HomeAssistant;
  const entitySource = { id: 'tracks', name: 'Tracks', entity: ENTITY, popup_fields: ['name'] };

  function drawnPaths(map: L.Map): L.Path[] {
    const parents: L.Layer[] = [];
    map.eachLayer((parent) => parents.push(parent));
    return parents.flatMap((parent) => parent instanceof L.GeoJSON ? parent.getLayers() : []) as L.Path[];
  }

  it('enables a source with exactly one of url and entity', () => {
    expect(enabledGeoJsonSources([
      { id: 'entity', name: 'Entity', entity: ENTITY, enabled: true },
      { id: 'both', name: 'Both', entity: ENTITY, url: 'https://example.invalid/both.geojson', enabled: true },
      { id: 'neither', name: 'Neither', enabled: true },
      { id: 'blank', name: 'Blank', entity: '', enabled: true },
    ]).map((source) => source.id)).toEqual(['entity']);
  });

  const acceptedIds = (hass: HomeAssistant | undefined): unknown[] => {
    const read = entityLineFeatures(hass, ENTITY);
    if (!read.ok) throw new Error(`refused: ${read.reason}`);
    return read.features.map((feature) => feature.id);
  };

  it('reads only Feature objects with line geometry from the features attribute', () => {
    expect(acceptedIds(hassWith([
      line(1),
      { type: 'Feature', geometry: { type: 'Point', coordinates: [-116.2, 43.7] }, properties: {} },
      { type: 'LineString', coordinates: [[-116.2, 43.7], [-116.1, 43.8]] },
      null,
      'text',
      line(2),
    ]))).toEqual([1, 2]);
  });

  it('gives no features for a missing entity or a missing features attribute', () => {
    expect(entityLineFeatures(undefined, ENTITY)).toEqual({ ok: true, features: [] });
    expect(entityLineFeatures(hassWith(undefined), ENTITY)).toEqual({ ok: true, features: [] });
    expect(entityChangeKey(undefined, ENTITY)).toBe('');
  });

  it('refuses a features value that is not a list', () => {
    const read = entityLineFeatures(hassWith({ type: 'FeatureCollection', features: [line(1)] }), ENTITY);
    expect(read).toEqual({ ok: false, reason: 'features is not a list' });
  });

  it('accepts MAX_ENTITY_FEATURES entries and refuses one more', () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => line(index));
    expect(acceptedIds(hassWith(many(MAX_ENTITY_FEATURES)))).toHaveLength(MAX_ENTITY_FEATURES);
    const read = entityLineFeatures(hassWith(many(MAX_ENTITY_FEATURES + 1)), ENTITY);
    expect(read.ok).toBe(false);
    expect(!read.ok && read.reason).toContain(`${MAX_ENTITY_FEATURES + 1} features`);
  });

  it('refuses a list longer than MAX_ENTITY_JSON_LENGTH as JSON', () => {
    const withName = (name: string) => [{ ...line(1), properties: { name } }];
    const overhead = JSON.stringify(withName('')).length;
    expect(acceptedIds(hassWith(withName('x'.repeat(MAX_ENTITY_JSON_LENGTH - overhead))))).toEqual([1]);
    const read = entityLineFeatures(hassWith(withName('x'.repeat(MAX_ENTITY_JSON_LENGTH - overhead + 1))), ENTITY);
    expect(read.ok).toBe(false);
    expect(!read.ok && read.reason).toContain('characters as JSON');
  });

  it('refuses a list that cannot be written as JSON', () => {
    const looped: Record<string, unknown> = { ...line(1) };
    looped.self = looped;
    expect(entityLineFeatures(hassWith([looped]), ENTITY)).toEqual({ ok: false, reason: 'features cannot be read as JSON' });
  });

  it('keeps the last good lines and warns once when an update is refused', async () => {
    const map = makeMap();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(1), line(2)], 't1'));
    await layer.start();
    const drawn = drawnPaths(map);
    expect(drawn).toHaveLength(2);

    const tooMany = Array.from({ length: MAX_ENTITY_FEATURES + 1 }, (_, index) => line(index));
    layer.updateHass(hassWith(tooMany, 't2'));
    layer.updateHass(hassWith(tooMany, 't2'));
    layer.updateHass(hassWith('not a list', 't3'));
    expect(drawnPaths(map)).toEqual(drawn);
    const refusals = warn.mock.calls.map(([text]) => String(text)).filter((text) => text.includes('last good data stays'));
    expect(refusals).toHaveLength(2);
    expect(refusals[0]).toContain('GeoJSON overlay "tracks"');

    layer.updateHass(hassWith([line(3)], 't4'));
    expect(drawnPaths(map)).toHaveLength(1);
    warn.mockRestore();
    layer.clear();
    map.remove();
  });

  it('draws the last good lines again when it returns in bounds while the entity is refused', async () => {
    const map = makeMap();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const layer = new GeoJsonOverlayLayer(map, () => ({
      ...entitySource, bounds: [-116.32, 43.53, -115.97, 43.81] as [number, number, number, number],
    }), undefined, hassWith([line(1)], 't1'));
    await layer.start();

    map.setView([0, 0], 10, { animate: false });
    await Promise.resolve();
    layer.updateHass(hassWith('not a list', 't2'));
    map.setView([43.7, -116.2], 10, { animate: false });
    await Promise.resolve();

    expect(drawnPaths(map)).toHaveLength(1);
    warn.mockRestore();
    layer.clear();
    map.remove();
  });

  it('draws nothing when the first read is refused', async () => {
    const map = makeMap();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith('not a list'));
    await layer.start();
    expect(drawnPaths(map)).toHaveLength(0);
    warn.mockRestore();
    layer.clear();
    map.remove();
  });

  it('draws from the entity without a network request', async () => {
    const map = makeMap();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(1), line(2)]));

    await layer.start();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(drawnPaths(map)).toHaveLength(2);
    layer.clear();
    expect(drawnPaths(map)).toHaveLength(0);
    map.remove();
  });

  it('draws again only when the entity changed', async () => {
    const map = makeMap();
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(1)], 't1'));
    await layer.start();
    const first = drawnPaths(map)[0];

    layer.updateHass(hassWith([line(1), line(2)], 't1'));
    expect(drawnPaths(map)).toEqual([first]);

    layer.updateHass(hassWith([line(1), line(2)], 't2'));
    expect(drawnPaths(map)).toHaveLength(2);
    expect(drawnPaths(map)).not.toContain(first);
    layer.clear();
    map.remove();
  });

  it('ignores entity changes while paused and draws the newest on resume', async () => {
    const map = makeMap();
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(1)], 't1'));
    await layer.start();
    layer.pause();

    layer.updateHass(hassWith([line(1), line(2)], 't2'));
    expect(drawnPaths(map)).toHaveLength(1);

    layer.resume();
    expect(drawnPaths(map)).toHaveLength(2);
    layer.clear();
    map.remove();
  });

  it('keeps an identified feature popup open when the entity changes', async () => {
    const map = makeMap();
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(7)], 't1'));
    await layer.start();
    const tappedAt = L.latLng(43.705, -116.195);
    drawnPaths(map)[0].openPopup(tappedAt);

    layer.updateHass(hassWith([line(7), line(8, -116.3)], 't2'));

    const reopened = drawnPaths(map).find((path) => path.isPopupOpen());
    expect(reopened).toBeDefined();
    expect(reopened?.getPopup()?.getLatLng()).toEqual(tappedAt);
    layer.clear();
    map.remove();
  });

  it('leaves out only the entries with malformed line coordinates', () => {
    const withCoordinates = (type: string, coordinates: unknown) =>
      ({ type: 'Feature', properties: {}, geometry: { type, coordinates } });
    expect(acceptedIds(hassWith([
      line(1),
      withCoordinates('LineString', null),
      withCoordinates('LineString', 'text'),
      withCoordinates('LineString', []),
      withCoordinates('LineString', [[-116.2, 43.7]]),
      withCoordinates('LineString', [['x', 'y'], [1, 2]]),
      withCoordinates('LineString', [[-116.2, Infinity], [1, 2]]),
      withCoordinates('LineString', [null, [1, 2]]),
      withCoordinates('MultiLineString', []),
      withCoordinates('MultiLineString', [[[-116.2, 43.7], [-116.1, 43.8]], null]),
      { type: 'Feature', properties: {}, geometry: null },
      { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: [[[-116.2, 43.7], [-116.1, 43.8]]] }, id: 2 },
      line(3),
    ]))).toEqual([1, 2, 3]);
  });

  it('keeps drawing the good lines when one entry of an update is malformed', async () => {
    const map = makeMap();
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(1), line(2)], 't1'));
    await layer.start();
    expect(drawnPaths(map)).toHaveLength(2);

    const broken = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: null } };
    layer.updateHass(hassWith([line(1), broken], 't2'));
    expect(drawnPaths(map)).toHaveLength(1);
    layer.clear();
    map.remove();
  });

  it('warns once per entity change when a draw fails, and keeps the card running', async () => {
    const map = makeMap();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const layer = new GeoJsonOverlayLayer(map, () => entitySource, undefined, hassWith([line(1)], 't1'));
    const render = vi.spyOn(layer as unknown as { _render: () => void }, '_render')
      .mockImplementationOnce(() => { throw new Error('draw failed in Leaflet'); });

    await expect(layer.start()).resolves.toBeUndefined();
    layer.updateHass(hassWith([line(1)], 't1'));
    expect(warn.mock.calls.filter(([text]) => String(text).includes('draw failed'))).toHaveLength(1);

    layer.updateHass(hassWith([line(1)], 't2'));
    expect(render).toHaveBeenCalledTimes(2);
    expect(drawnPaths(map)).toHaveLength(1);
    warn.mockRestore();
    layer.clear();
    map.remove();
  });

  it('hides an entity source outside its bounds and draws it again on return', async () => {
    const map = makeMap();
    const layer = new GeoJsonOverlayLayer(map, () => ({
      ...entitySource, bounds: [-116.32, 43.53, -115.97, 43.81] as [number, number, number, number],
    }), undefined, hassWith([line(1)]));
    await layer.start();
    expect(drawnPaths(map)).toHaveLength(1);

    map.setView([0, 0], 10, { animate: false });
    await Promise.resolve();
    expect(drawnPaths(map)).toHaveLength(0);

    map.setView([43.7, -116.2], 10, { animate: false });
    await Promise.resolve();
    expect(drawnPaths(map)).toHaveLength(1);
    layer.clear();
    map.remove();
  });
});
