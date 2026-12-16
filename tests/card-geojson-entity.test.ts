// An entity GeoJSON source draws from the card's hass: each hass update
// the card receives must reach the layer.
import { describe, it, expect, vi, afterEach } from 'vitest';
vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})));
vi.mock('../src/shared-canvas-renderer', () => ({ sharedCanvasRenderer: () => undefined }));
import { cardHass, mountCard } from './helpers/mount-card';

/* eslint-disable @typescript-eslint/no-explicit-any */

const ENTITY = 'sensor.storm_tracks';
const track = {
  type: 'Feature',
  id: 1,
  properties: {},
  geometry: { type: 'LineString', coordinates: [[-100, 40], [-99.9, 40.1]] },
};

function hassAt(lastUpdated: string): any {
  return cardHass({
    states: { [ENTITY]: { entity_id: ENTITY, state: 'ok', attributes: { features: [track] }, last_updated: lastUpdated } },
  });
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('card with an entity GeoJSON source', () => {
  it('passes each hass update to the layer', async () => {
    const el = await mountCard({
      geojson_overlays: [{ id: 'tracks', name: 'Tracks', entity: ENTITY, enabled: true }],
    }, hassAt('t1'));
    const layer = el._geoJsonLayers.get('tracks');
    expect(layer).toBeDefined();
    const updateHass = vi.spyOn(layer, 'updateHass');

    const next = hassAt('t2');
    el.hass = next;
    await el.updateComplete;

    expect(updateHass).toHaveBeenCalledWith(next);
    expect(layer._entityKey).toBe('t2');
  });
});
