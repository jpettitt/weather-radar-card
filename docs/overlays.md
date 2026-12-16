# Hazard & Layer Overlays

Optional overlays that stack on top of the radar. Two are US-only (Wildfires, NWS Alerts); those, Earthquakes and Lightning carry strong life-safety disclaimers. Earthquakes (from the USGS), Lightning (from the Blitzortung integration) and Wind are global.

For non-US instances, the card surfaces a banner reminding the user that the data is US-only when either of the US-specific overlays is enabled with `hass.config.country !== 'US'`.

## Turning overlays on and off

`show_layer_toggles: true` adds a row of buttons to the map's top-right corner, one for each overlay the card has turned on: NWS alerts, wind (arrows or barbs and streamlines together), wildfires, earthquakes and lightning. A tap hides or shows that overlay; a hidden overlay stops fetching until it's shown again. The buttons only offer what the config enables, so a viewer can't turn on an overlay the dashboard leaves off.

Choices last until the page reloads. With `viewer_layer_control: true` they're saved for each user and follow them across browsers and devices, as the playback speed does.

```yaml
show_layer_toggles: true
viewer_layer_control: true   # optional: remember each viewer's choices
show_alerts: true
show_wildfires: true
dwd_wind: arrows
```

## External GeoJSON overlays

`geojson_overlays` is a YAML-only list of independently switchable external line-data sources. It is generic: it does not contain provider-specific assumptions. The card renders GeoJSON `LineString` and `MultiLineString` features only; it deliberately ignores point and polygon features.

A source is inactive until it has `enabled: true`. That opt-in prevents a URL placed in a dashboard from creating background browser requests before the dashboard author is ready. Each source `id` must be unique within the card: a later enabled source with the same `id` is not drawn, and the card warns once in the browser console, naming the `id`. With `show_layer_toggles: true`, enabled sources appear beside the built-in overlays using their configured `name`; hiding one removes its Leaflet layer and stops its requests. With `viewer_layer_control: true`, that choice is saved per viewer.

A same-origin URL is requested through Home Assistant's authenticated browser transport, so an integration can expose a protected GeoJSON endpoint; redirects are rejected. A cross-origin URL is requested directly by the browser and must allow cross-origin requests from Home Assistant; the card never sends Home Assistant credentials to it. Use a source whose terms allow the intended reuse and set its `attribution` exactly as required by that source. A URL response may contain at most 1000 features; an over-limit response is refused and the last successful linework remains visible.

A source can read an entity instead of a URL: set `entity` in place of `url`. The card then reads the entity's `features` attribute, a list of GeoJSON Features that another integration writes, and makes no network request for it. It draws again when the entity changes (its `last_updated`), and not on other Home Assistant updates. The list may hold at most 1000 entries and take at most 256 KB (262,144 characters) as JSON. A list over either limit, or a `features` value that is not a list, is refused as a whole: the card keeps drawing the last good data and warns once in the browser console, naming the source. An entry with malformed line coordinates is left out alone, and the other lines still draw. A missing or unavailable entity draws nothing. Keep the list small, such as a few tracks an integration computes itself: Home Assistant sends an entity's attributes to every connected browser on each change, and its recorder does not store attributes larger than 16 KB and logs a warning each time it skips them. Large geometry belongs behind a `url`. `refresh_minutes` does not apply to an entity source.

### Source fields

| Field | Required | Description |
| --- | --- | --- |
| `id` | yes | Stable, card-local source identifier. It is used for layer-toggle state. |
| `name` | yes | Human-readable layer-toggle label. |
| `icon` | no | Material Design Icon name for the source button, e.g. `mdi:bike`. Defaults to `mdi:vector-line`. |
| `url` | one of `url` / `entity` | URL that answers with a GeoJSON FeatureCollection. |
| `entity` | one of `url` / `entity` | Entity whose `features` attribute is a list of GeoJSON Features. No network request. A source that sets both, or neither, stays off. |
| `enabled` | yes | Must be `true` to permit fetching and rendering. |
| `color` | no | Fixed CSS stroke colour when no property mapping applies. Defaults to Leaflet blue. |
| `color_property` | no | GeoJSON feature property used to choose a colour. |
| `color_map` | no | Mapping from exact property values to CSS colours. These are display choices, not provider-defined meanings unless the provider documents them. |
| `fallback_color` | no | Colour for missing or unrecognised property values. It falls back to `color`, then Leaflet blue. |
| `popup_fields` | no | Ordered feature-property names to show after a tap/click. No fields means no popup. Values are HTML-escaped. A popup remains open across a refresh only when its GeoJSON feature has a stable `feature.id`. |
| `date_properties` | no | Subset of `popup_fields` whose epoch-millisecond numeric or ISO 8601 string values are formatted using the Home Assistant locale. |
| `attribution` | no | Plain-text source credit shown in each configured popup; it is HTML-escaped. |
| `refresh_minutes` | no | URL sources only. Positive interval between refresh attempts. Omit it to fetch once for a layer lifetime. A failed refresh retains the last successful linework. |
| `bounds` | no | `[west, south, east, north]` WGS84 extent. Outside it, the layer is hidden and it neither fetches nor refreshes. |
| `min_zoom` | no | Minimum Leaflet map zoom at which the layer may render or fetch. |

Successful supported features are cached in memory by URL so toggling a layer back on, or creating another card instance, can render immediately. The cache is not persisted across a browser reload. Refreshes do not overlap, and teardown aborts a request and clears its timer.

### Ridge to Rivers example

The Boise Ridge to Rivers FeatureServer currently exposes polyline data as GeoJSON and allows browser cross-origin requests. Its `ConditionDate` values are epoch milliseconds. The observed condition values and this colour mapping may change; the colours below are readable card-display choices, **not an official Ridge to Rivers palette**. Check the service and its terms before relying on it in a dashboard.

```yaml
show_layer_toggles: true
viewer_layer_control: true

geojson_overlays:
  - id: ridge_to_rivers
    name: Trail Conditions
    icon: mdi:bike
    url: https://services1.arcgis.com/WHM6qC35aMtyAAlN/ArcGIS/rest/services/Ridge_to_Rivers_Trails_Assessment_Map_WFL1/FeatureServer/2/query?where=1%3D1&outFields=*&returnGeometry=true&outSR=4326&f=geojson
    enabled: true
    refresh_minutes: 60
    bounds: [-116.3189, 43.5303, -115.9741, 43.8024]
    min_zoom: 9

    color_property: Condition
    color_map:
      "Dry / Tacky - Enjoy": "#2e7d32"
      "Muddy – DO NOT USE": "#c62828"
      "CLOSED": "#7f1d1d"
      "Dry at start but could be muddy further out – turn around when you encounter mud.  Don’t keep going.": "#d97706"
      "Not Evaluated": "#6b7280"
    fallback_color: "#6b7280"

    popup_fields:
      - TrailName
      - Condition
      - ConditionDate
      - ConditionNotes
      - TrailSubSystem
    date_properties:
      - ConditionDate
    attribution: Ridge to Rivers
```

## While the map moves

The overlays leave the map during a zoom gesture and come back once the map has been still for a second: the alert and wildfire outlines, the fire icons and wind barbs, the earthquakes and the lightning strikes. Wildfires, earthquakes and lightning redraw at that moment, not at every step of a pinch. The NWS alerts layer does nothing at all while the map moves (no redraw, no zone shape fetched or decoded), and it draws zone outlines at half a pixel of detail for the current zoom. Leaflet scales a canvas with a CSS transform on every touch move and animates every icon on the snap-back, which crashed Safari on an iPhone whenever one of these overlays was on.

## Wildfires

When `show_wildfires: true`, the card overlays active US wildfire perimeters from the National Interagency Fire Center's [WFIGS Current Interagency Fire Perimeters](https://data-nifc.opendata.arcgis.com/datasets/nifc::wfigs-current-interagency-fire-perimeters/about) feed.

Active fires draw red; fires reported as 100% contained draw grey. Small incidents render as a fire icon at the centroid; larger incidents render as a polygon outline with translucent fill. Click any fire to see its name and location, area, containment, personnel, cause and discovery date, and how long ago its perimeter was mapped and its record updated (perimeters are often weeks old), with a link to the fire's InciWeb page when it has one (checked when you open the popup, so the link appears a moment later). Details a fire has no data for are left out. NIFC always reports area in acres; the popup shows it in acres or hectares — whichever matches your Home Assistant unit system — and the discovery date follows your HA locale.

The overlay refreshes every 5 minutes when fires are visible (matching NIFC's update cadence) and every 30 minutes when none are. A refresh fetches only the fires' details (a few KB); outlines, simplified to about 100 m, are fetched again only when a perimeter changes or fires come or go. Zoomed in to 11 or closer, the fires in view are drawn with their full outline. Defaults filter out incidents under 10 acres; tune with `wildfire_min_acres` or `wildfire_radius_km`.

> [!WARNING]
> **Wildfire data is for informational purposes only.** This overlay shows fire perimeters from NIFC's WFIGS feed, which updates approximately every 5 minutes and may be **delayed, incomplete, or inaccurate**. Reported perimeters typically lag the actual fire front by hours, and not every active incident appears in the feed.
>
> **Do not rely on this overlay for evacuation, life-safety, or property-protection decisions.** Follow your local emergency management agency, official evacuation orders, and Wireless Emergency Alerts.
>
> NIFC provides this data without warranty of accuracy, completeness, or timeliness. The card developers make no warranty that this overlay accurately reflects current fire activity.

### Wildfire knobs

| Field                      | Default     | Description                                     |
|----------------------------|-------------|-------------------------------------------------|
| `show_wildfires`           | `false`     | Enable the overlay                              |
| `wildfire_min_acres`       | `10`        | Hide incidents smaller than this acreage        |
| `wildfire_radius_km`       | unset       | Only show fires within N km of the map center   |
| `wildfire_color`           | `'#ff3300'` | YAML-only. Active fire colour (stroke + icon)   |
| `wildfire_contained_color` | `'#888888'` | YAML-only. 100%-contained fire colour           |
| `wildfire_fill_opacity`    | `0.2`       | YAML-only. Polygon fill opacity (`0` = perimeter only) |
| `wildfire_refresh_minutes` | adaptive    | YAML-only. Override the adaptive 5/30-min refresh interval (at least 1) |

## Earthquakes

> [!NOTE]
> **Beta.** The earthquake overlay ships in 4.1.0. It is in the pre-release 4.1.0-beta1 now. To install a pre-release:
>
> - **Marketplace (Home Assistant 2026.11 and later):** go to **Settings** > **Devices & services** > **Marketplace** and open the card's device. Enable its **Pre-release** entity, then turn on the switch.
> - **HACS (Home Assistant 2026.10 and earlier):** open the card and turn on *Show beta versions*.

When `show_earthquakes: true`, the card shows recent earthquakes worldwide from the [USGS real-time feeds](https://earthquake.usgs.gov/earthquakes/feed/v1.0/geojson.php). The markers use the style of the USGS map:

- Size shows the magnitude, from 0 to 7 and more.
- Colour shows the age: red for the past hour, orange for the past day, yellow for the past week, white for the past month, and grey for older events.
- A circle is an earthquake. A diamond is a different event, for example a quarry blast, an explosion or an ice quake.

On a dark map, the markers have a light outline.

Click a marker to see the magnitude, the place, the time, the depth, and if a person at USGS has reviewed the event. Where markers overlap, a click opens the largest event. To get a smaller event below it, zoom in. When USGS has the data, the popup also shows the number of "Did You Feel It?" reports, the PAGER alert level and a link to tsunami.gov. USGS links some events to tsunami information, also events on land. This link does not tell you that a tsunami occurred. The popup links to the USGS event page.

`earthquake_min_magnitude` and `earthquake_period` select the events. The card downloads the smallest USGS feed that has them: M2.5 and more for the past day is approximately 5 KB, and all magnitudes for the past 30 days is approximately 840 KB. Outside the US, USGS lists few events below M2.5. The overlay shows the events in the map view. `earthquake_radius_km` shows only the events in a circle around the map centre. USGS updates the feeds each minute. The card downloads the feed every 5 minutes, and stops while the card is hidden.

```yaml
show_earthquakes: true
earthquake_min_magnitude: 4.5
earthquake_period: week
```

> [!WARNING]
> **Earthquake data is for informational purposes only.** The first location and magnitude of an event are automatic, and they can change when USGS reviews the event. An event can come into the feed some minutes after it occurs.
>
> **Do not use this overlay for life-safety decisions.** For tsunami warnings, see [tsunami.gov](https://www.tsunami.gov). For earthquake warnings and emergencies, obey your local authorities.

### Earthquake knobs

| Field                        | Default | Description                                                      |
|------------------------------|---------|------------------------------------------------------------------|
| `show_earthquakes`           | `false` | Enable the overlay                                               |
| `earthquake_min_magnitude`   | `2.5`   | Hide events below this magnitude                                 |
| `earthquake_period`          | `day`   | `hour`, `day`, `week` (7 days) or `month` (30 days)              |
| `earthquake_radius_km`       | unset   | Only show events within N km of the map center                   |
| `earthquake_refresh_minutes` | `5`     | YAML-only. Refresh interval in minutes (at least 1)              |

## NWS Watches & Warnings

When `show_alerts: true`, the card overlays active US National Weather Service watches and warnings from the public [NWS API](https://www.weather.gov/documentation/services-web-api).

Each alert is drawn as a translucent polygon coloured per [NWS's standard warning palette](https://www.weather.gov/help-map) — Tornado Warning red, Severe Thunderstorm Warning orange, Flash Flood Warning dark red, and so on. When alerts overlap, more severe ones render on top so their colour wins.

Click any alert to see its event type, headline, severity / certainty / urgency, effective and expiry times, affected areas, and a link out to weather.gov for the full alert text.

The overlay refreshes every 60 seconds when alerts are visible (alerts can have minute-scale lifespans, especially tornado warnings) and every 5 minutes when none are. Filter by category, by severity floor, or by distance from the map centre.

The default filter excludes the `marine` category (most users are inland; coastal users opt back in via `alerts_categories`). Other categories: `tornado`, `thunderstorm`, `flood`, `winter`, `tropical`, `fire_weather`, `heat`, `wind`, `other`. Marine zones are the heaviest shapes by far: with every category on, more than half of all alert vertices are Small Craft Advisories and Gale Warnings.

Alert areas are drawn from NWS zone outlines simplified to about 220 m, a difference that is invisible below zoom 11, and with about one pixel of detail at the current zoom. Only the alerts that touch the current view are built as map polygons. An alert is hidden once its expiry time has passed, even while NWS still lists it as active, because NWS keeps an alert until the hazard's end time. Where several alerts of the same event cover a zone, for example overlapping Small Craft Advisories, the zone is drawn once. A later-issued alert replaces an earlier one on that zone once it is in force, and the popup lists the alerts that remain, most severe first. While an alert popup is open, the layer does not redraw. Zone shapes are fetched 24 at a time, alerts in view first, because api.weather.gov blocks an address that sends a large burst (the limit is not published; it clears within seconds). After a block the card waits 5 s, doubling to 5 min, and resumes at half speed. If the alerts list or some zone shapes fail to load, a banner at the top of the map says so while the card retries.

> [!CAUTION]
> **NWS alert data is for informational purposes only.**
>
> This overlay polls the National Weather Service public API on a delay (60 seconds when alerts are visible, 5 minutes otherwise). Network latency, API outages, browser tab throttling, and rendering delays mean the alerts you see here may be **seconds to minutes behind reality**.
>
> **Do not rely on this overlay for life-safety decisions.** For tornado, flash flood, hurricane, and other immediate-threat warnings, use:
>
> - **Wireless Emergency Alerts (WEA)** on your mobile phone
> - **NOAA Weather Radio** with SAME alerting
> - **Your local emergency management agency**
> - **Official evacuation orders** from local authorities
>
> The National Weather Service provides alert data without warranty of accuracy, completeness, or timeliness. The card developers make no warranty that this overlay accurately reflects current NWS alerts.

Both polygon-bearing alerts (most warnings) and zone-based alerts (most advisories — Wind, Frost, Heat, etc.) render. Zone shapes are fetched on demand from `api.weather.gov/zones/...` and cached for 30 days in the browser (IndexedDB), so the same zone isn't fetched again.

### Alert knobs

| Field                    | Default             | Description                                                                                                                               |
|--------------------------|---------------------|-------------------------------------------------------------------------------------------------------------------------------------------|
| `show_alerts`            | `false`             | Enable the overlay                                                                                                                        |
| `alerts_categories`      | all except `marine` | Allowlist of category keys (`tornado`, `thunderstorm`, `flood`, `winter`, `tropical`, `fire_weather`, `heat`, `wind`, `marine`, `other`). |
| `alerts_types`           | unset               | YAML-only. Explicit event-string allowlist; overrides `alerts_categories` when set                                                        |
| `alerts_min_severity`    | `'Minor'`           | One of `Extreme`, `Severe`, `Moderate`, `Minor`, `Unknown`. Hides alerts below the chosen severity floor.                                 |
| `alerts_radius_km`       | unset               | Only show alerts within N km of the map center                                                                                            |
| `alerts_fill_opacity`    | `0.25`              | YAML-only. Alert polygon fill opacity (`0` = outline only)                                                                                |
| `alerts_refresh_seconds` | adaptive            | YAML-only. Override the adaptive 60s/300s refresh interval (at least 30)                                                                  |

## Lightning (Blitzortung)

When `show_lightning: true` *and* the [Blitzortung integration](https://github.com/mrk-its/homeassistant-blitzortung) is loaded in Home Assistant, the card overlays live lightning strikes from the integration's `geo_location.lightning_strike_*` entities. No external HTTP from the card — the integration handles all the data plumbing (WebSocket polling, distance filtering, age-capping); the card just renders.

Each strike appears as a brief flash with a lightning-bolt icon (the "happening now!" indicator), and after 30 s settles into a coloured **+** sign. The + sign's fill colour ages through Blitzortung's web-map gradient: white → yellow → orange → coral → red → dark red, mirroring the visual language users coming from [their map](https://map.blitzortung.org/) already know. Newer strikes always paint on top of older ones.

The toggle in the editor's Hazard Overlays subpage is greyed out when the Blitzortung integration isn't loaded, with a tooltip explaining that the integration must be installed first.

### Lightning knobs

| Field                       | Default | Description                                                                                                                                                                                                    |
|-----------------------------|---------|----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `show_lightning`            | `false` | Enable the overlay                                                                                                                                                                                             |
| `lightning_max_age_minutes` | `30`    | Hide strikes older than this many minutes. **Card-side cap only — does NOT change the Blitzortung integration's own max-age setting**, which the integration itself controls and may differ (default 120 min). |
| `lightning_pulse`           | `true`  | YAML-only. One-shot brightness flash on new-strike appearance. Honours `prefers-reduced-motion`.                                                                                                               |
| `lightning_icon_size`       | `14`    | YAML-only. Pixel size for the + sign; the bolt renders at 1.3× this size.                                                                                                                                      |

> [!NOTE]
> The card's `lightning_max_age_minutes` is purely a display filter — it doesn't tell the Blitzortung integration to drop entities. The integration's own max-age setting (configured in HA → Integrations → Blitzortung) is the upper bound; the card's cap is whichever is smaller. Strikes you've hidden via the card cap are still in `hass.states` and visible in the integration's sidebar.

> [!WARNING]
> Blitzortung is a community-run, free, best-effort lightning detection network. Coverage and accuracy vary regionally. **Not for life-safety decisions** — use NOAA Weather Radio, official storm warnings, or your local emergency channels for those.

## Wind

When `dwd_wind` is set to `barbs` or `arrows`, or `dwd_wind_flow: true` is set, the card overlays 10 m wind from a forecast model. Two sources are available, picked via the `wind_source` config field (or the editor's Wind Data Source dropdown):

- **`wind_source: 'dwd_aicon'`** (default for non-US) — DWD's AI-augmented variant of ICON. Same 0.25° global grid (~28 km) as ICON, served from the same WCS endpoint, but with 3-hourly time steps; visibly better short-range accuracy at zero behaviour cost.
- **`wind_source: 'dwd_icon'`** — Raw DWD [ICON forecast model](https://www.dwd.de/EN/research/weatherforecasting/num_modelling/01_num_weather_prediction_modells/icon_description.html). 0.25° global grid (~28 km), new model run every 6 hours. Opt-in for users who prefer the unadjusted numerical output.
- **`wind_source: 'ndfd_wind'`** (default for fresh installs in US locations) — NWS National Digital Forecast Database, the forecaster blend of HRRR + RAP + NAM + GFS. 2.5 km native over CONUS / AK / HI / PR; outside those regions cells are no-data and render as calm. Updates hourly; hourly forecast steps for about 36 hours, then 3-hourly out to about 3 days.

Existing configs that don't set `wind_source` continue to use ICON — the field is purely additive, no migration runs.

The wind overlay is **not coupled to the radar source** — both ICON and NDFD are independent of the radar tiles, so the wind layer stacks usefully on RainViewer / NOAA / DWD radars alike. The wind always shows the model time step closest to now, forward or back, also when the radar shows forecast frames. (With DWD radar, `dwd_time_override` moves "now" for the wind too.)

### Three styles

`dwd_wind` picks one of two static-icon styles, and `dwd_wind_flow` independently enables or disables the animated streamline layer. The two stack — barbs/arrows + flow is a valid combination.

- **`dwd_wind: 'barbs'`** — meteorological wind barbs in WMO/Northern-Hemisphere convention (feathers on the CCW side of the staff). Pennants = 50 kt, full feathers = 10 kt, half feathers = 5 kt. Calm cells (< 2.5 kt) draw an open circle.
- **`dwd_wind: 'arrows'`** — discrete downwind arrows colour-coded by Beaufort-ish bands (calm grey → light green → moderate teal → fresh orange → strong red-orange → gale red). Calm cells are suppressed.
- **`dwd_wind_flow: true`** — animated Canvas2D streamlines, ~1500 particles drifting along the local wind vector with alpha-fade trails. Visually similar to the DWD WarnWetter app and earth.nullschool.net. Particle density and trail length scale with map zoom so continental views don't get painted-over and city views remain detailed.

### Refresh cadence

The overlay shows the model step nearest to now (ICON hourly, AICON 3-hourly, NDFD from its own time list), so what's shown is never more than half a step from the current time. For ICON and AICON the card asks for the newest model run that has that step; without a run, DWD answers from the oldest run it keeps, a forecast about 1.5 days old. A self-rescheduling timer wakes shortly after each half hour (HH:00:30 and HH:30:30): the half-hour tick is where the nearest step changes, and the top-of-hour tick also picks up a fresher run for the same step. A tick whose step hasn't changed is answered from the fetcher's cache; no fixed-interval polling.

### Reduced motion

The streamline layer respects the OS-level `prefers-reduced-motion` setting. When the user has reduced motion enabled, the streamline animation is disabled entirely (the static barbs/arrows still convey direction & speed). The matchMedia listener is live, so toggling the system setting takes effect without a card reload.

### Wind knobs

| Field               | Default        | Description                                                                                                                                            |
|---------------------|----------------|--------------------------------------------------------------------------------------------------------------------------------------------------------|
| `wind_source`       | `'dwd_aicon'`  | One of `dwd_aicon` (default), `dwd_icon`, or `ndfd_wind`. Fresh US installs auto-pick `ndfd_wind`. See "Sources" above for details.                    |
| `dwd_wind`          | `'off'`        | One of `off`, `barbs`, `arrows`. Picks the static-icon style.                                                                                          |
| `dwd_wind_flow`     | `false`        | Enable the animated streamline layer. Stacks with `dwd_wind`.                                                                                          |
| `dwd_wind_density`  | `1`            | Density of static icons. Range 0.25–4. Higher = more icons. Capped at the native source grid.                                                          |
| `dwd_wind_size`     | `1`            | Icon size multiplier. Range 0.5–2 (default 22 px). Independent of density.                                                                             |

### Architecture note

Both wind overlays consume a shared `WindGrid` produced by a single bulk WCS GetCoverage request per refresh, replacing what was a 60–290-call WMS GetFeatureInfo burst per visual icon. Continental and world-scale views use the WCS Scaling extension to downsample server-side so the response stays ~2 MB max regardless of zoom. Source dispatch lives in `src/wind-source-caps.ts`: each entry supplies the WCS endpoint, coverage ID, CRS (`EPSG:4326` for ICON, `EPSG:3857` for NDFD), and band semantics (U/V for ICON, speed/direction for NDFD — converted to U/V client-side before storage). The cache key includes the source so two configs differing only by `wind_source` don't collide.

> [!NOTE]
> Both ICON and NDFD are forecast products — values represent model predictions for the snapshotted hour, not direct measurement. Surface winds in particular can differ noticeably from station observations (terrain channelling, urban canyons, etc.). Use this as a synoptic overview, not a backyard wind reading.
