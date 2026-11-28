# Catchment map

The **Map** tab (`?tab=map`, opened from the Network header's **Map** link,
not a sidebar row; not the Network's
schematic, whose card is also called "Catchment map") draws a
project's catchment boundary, farm parcels, dams, gauges and rivers over a
self-hosted basemap, and proposes values from them that the hydrologist
accepts one by one. Issue #288, phases 1–2 of roadmap
[WP-3.12](./roadmap/step-3-licensing.md#wp-312-catchment-map). This page
covers the tiles and labels, measuring, the GeoJSON download, uploads, areas, the quaternary lookup, outlines and dataset, the
nearest gauging stations, the dam proposals from the register of dams and the map, the river network, delineating a
catchment from the DEM, the sources table and the CSP. The screen is in [ui.md § Map](./ui.md#map-tabmap),
the API in [api.md § Catchment map](./api.md#catchment-map) and the tables in
[data-model.md § Catchment map](./data-model.md#catchment-map-152_catchment_mapsql).

Two rules hold throughout:

- **The map proposes, the modeller decides.** Nothing on the map changes the
  model by itself. A polygon's area enters a hydrological unit only through
  **Use … km²** and a confirmation (a model revision naming the feature); a
  quaternary's values enter the WR2012 check only through **Use**, value by
  value, and then **Save**; a dam's full-supply area (from its polygon)
  enters the model only through **Use** on the Dams page and a confirmation
  (the register of dams' capacities are a reference only, never used: a
  unit's dam is its composite dam, [§ Dams from the register and the
  map](#dams-from-the-register-and-the-map)); a unit's cultivated area (from land
  cover) enters a crop's planted area only through **Use** in the unit's planted-areas drawer,
  for a crop the modeller picks, and a confirmation; the boundary's monthly
  evaporation enters GR4J's PE (or the A-pan row) only through **Use** in
  Settings and a confirmation; a reach of the river
  network becomes one of the project's rivers only through **Add to the map
  as a river**, one reach at a time;
  a delineated catchment reaches the map only through **Accept** (and
  replaces a boundary only with a tick).
- **The map is never the only way.** Everything it shows is in the feature
  list and table beside it, every action works from there, points can be
  placed by typing coordinates, shapes made by pasting GeoJSON or WKT, and
  areas can still be typed on the Network.

## Basemap

The basemap is one [PMTiles](https://docs.protomaps.com/pmtiles/) file of the
[Protomaps](https://protomaps.com) vector schema (OpenStreetMap data), read by
the browser over HTTP Range with the `pmtiles` protocol in MapLibre. No tile
server and no tile CDN: the file is served from the app's own storage.

- `PUBLIC_TILES_URL` (frontend env) is the file's URL. **Empty** (the
  committed default in `frontend/.env.development` and `.env.production`):
  no basemap, the map is a plain background with the features drawn on it, so
  a fresh clone and CI work with no tiles and never download any. When the
  URL is set but unreadable, the map drops the basemap and says so; the
  features stay.
- The style (`frontend/src/lib/components/map/mapStyle.ts`) draws land,
  water, land use, roads and boundaries, and place and water names only when
  glyphs are configured ([§ Labels](#labels)); it uses no sprites.
  Protomaps mixes geometries in a source layer (`water` holds lakes and dams
  as polygons, rivers and streams as lines, and label points), so every
  basemap fill is filtered to polygons and the rivers, streams and canals
  draw as a thin `bm-waterway` line from z9. MapLibre fills whatever reaches
  a fill layer: without that filter it closes each river line into a polygon
  and draws straight-edged spikes and wedges over the land (seen in
  production round Wemmershoek Dam at z13 and closer, where the tiles carry
  the streams).
  Attribution ("© Protomaps © OpenStreetMap contributors") stays visible
  whenever the basemap is drawn.
- **Locally**: `pnpm dev:tiles:up` (`bin/tiles-dev.sh up`) does it all and
  is safe to re-run: it starts MinIO, uploads the cached extract and fonts
  when MinIO doesn't serve them (its volume wiped, or a new MinIO), runs `fetch` only when nothing is cached, and sets both
  URLs (and the relief's, when its DEM is cached, [§ Relief](#relief)) in `frontend/.env.development.local` (`tiles-upload.ts --env`, every
  other line kept); restart `pnpm dev` after. `pnpm dev:all` runs it as
  `up --cached`, which never fetches: with nothing cached it starts MinIO and
  leaves the map without a basemap. `pnpm dev:tiles:fetch`
  (`bin/tiles-dev.sh fetch`) re-downloads. It needs the `pmtiles` CLI
  ([go-pmtiles](https://github.com/protomaps/go-pmtiles/releases), one static
  binary on `PATH`), extracts South Africa (`16.3,-35.0,33.0,-22.0`) from the
  Protomaps daily build at maxzoom 15 into
  `~/.cache/water-management-tiles/south-africa.pmtiles` (reading only that
  bbox's byte ranges), and uploads it to the MinIO bucket `tiles`, readable by
  anyone (MinIO is loopback-only), with `backend/scripts/tiles-upload.ts`,
  which also records the archive's provenance in this checkout's database
  when it is up (the build date, the build's ETag, our SHA-256; [§
  Sources](#sources), Which version is in use). Each `dev:tiles:*` fetch
  does the same for its archive, and keeps the fonts archive and the GSW
  tiles as originals in the private MinIO bucket `water-reference`.
  `pnpm dev:tiles:env` prints the URL
  (`http://localhost:9002/tiles/south-africa.pmtiles`) that `up` sets.
  `pnpm dev:tiles:status` says what is cached and served.
  `TILES_MAXZOOM`, `TILES_BBOX` and `TILES_BUILD` (a build date) override the
  defaults. The script checks every such override before use (a numeric
  bbox, whole-number zooms and orders, an 8-digit build date, a 40-hex fonts
  commit, `https://` source URLs) and exits 2 otherwise; every download is
  HTTPS only, redirects included. **Maxzoom 15** (#326 D5, decision D7 revisited): placing a dam
  or tracing a parcel (drawing, below) needs a closer zoom than 13. Measured
  2026-10-01 with `pmtiles extract … --dry-run` (go-pmtiles 1.31.2, the
  Protomaps build of 2026-09-30, the bbox above), which reads only the
  archive's directories, not the tiles:

  | maxzoom | tiles | archive |
  | --- | --- | --- |
  | 13 | 130,243 | 250 MB |
  | 14 | 443,416 | 490 MB |
  | 15 | 1,408,748 | 1.0 GB |

  15 is under the ~2 GB the decision allowed, and is the Protomaps build's
  deepest zoom (MapLibre overzooms past it), so it is the default.
  `TILES_MAXZOOM=13` keeps a laptop's cache small.
- **Production**: the same file in the tiles bucket under
  `tiles/south-africa.pmtiles` (`infra/map_data.tf`), served same-origin by
  the CloudFront behaviour `/tiles/*` (cached, byte ranges only: the
  `tiles_range` function lets through one range of at most 2 MiB a
  request, so the public archive can't be pulled whole), and
  `PUBLIC_TILES_URL=/tiles/south-africa.pmtiles` set as a repository
  variable for the web release. The operator uploads it; until then
  production shows the plain background
  ([deployment.md § Map tiles](./deployment.md#map-tiles)).

### Labels

Place and water names (#326 A6) are drawn with **self-hosted glyphs**: the
PBF glyph ranges MapLibre reads (`{fontstack}/{range}.pbf`, 256 code points
a file), never a font CDN.

- **The fonts**: Noto Sans Regular, Medium and Italic as glyph ranges, from
  the Protomaps [basemaps-assets](https://github.com/protomaps/basemaps-assets)
  repository at a pinned commit (`028c18f7`, 2025-10-31; `bin/tiles-dev.sh`
  `FONTS_REF`), SIL Open Font License 1.1 ([§ Sources](#sources)). The
  licence file (`OFL.txt`) is uploaded beside them.
- `PUBLIC_TILES_GLYPHS_URL` (frontend env) is the URL template. **Empty**
  (the committed default in `frontend/.env.development` and
  `.env.production`): no labels and no glyph requests, the behaviour before
  A6, so a fresh clone and CI fetch nothing. A path starting `/` is made
  absolute on the page's origin (`glyphsUrl`), braces kept.
- **Locally**: `pnpm dev:tiles:fetch` fetches the fonts after the tiles;
  `pnpm dev:tiles:fonts` fetches only the fonts (no `pmtiles` CLI; about
  14 MB, 768 ranges). Both download the commit's archive once into
  `~/.cache/water-management-tiles/`, unpack the three fonts into `fonts/`,
  and upload them to the MinIO bucket `tiles` under `fonts/<fontstack>/<range>.pbf`
  (`backend/scripts/tiles-upload.ts --fonts`, which takes only files named
  as ranges, and the licence). `pnpm dev:tiles:env` prints
  `PUBLIC_TILES_GLYPHS_URL=http://localhost:9002/tiles/fonts/{fontstack}/{range}.pbf`.
- **Production**: the same files in the tiles bucket under `tiles/fonts/`
  (with `OFL.txt`), served by the same-origin `/tiles/*` behaviour, and
  `PUBLIC_TILES_GLYPHS_URL=/tiles/fonts/{fontstack}/{range}.pbf` as a
  repository variable ([deployment.md § Map tiles](./deployment.md#map-tiles)).
- **What is labelled** (`labelLayers`): towns, regions and suburbs from the
  Protomaps `places` layer (the name in English when the tiles carry one,
  else the local name; towns that show from far out in the medium weight),
  named rivers and streams along their lines from zoom 11, and named water
  bodies, in italic. Labels sit above every feature layer, so a results
  fill never hides a name, and go with the basemap when its tiles fail.
  With glyphs and the quaternary layer on, each quaternary's code is a
  label too (even with no tiles).
- **Contrast**: each label has a 1.5 px halo of the opposite lightness, and
  its text is at least 4.5:1 against the halo *and* against every basemap
  colour (background, land, water, land cover) in both themes
  (`labelColours`, `mapStyle.test.ts`).
- A glyph range that fails to load leaves those characters out; nothing else
  breaks.

### Relief

The **Relief** layer shades the land from a digital elevation model, so
valleys, ridges and drainage lines read on the map. It is visual only:
nothing the model uses comes from it. Delineation reads the same DEM on the
server ([§ Delineation](#delineation)).

- **The data**: [Mapterhorn](https://mapterhorn.com)'s planet build, a
  global PMTiles archive of Terrarium-encoded 512 px elevation tiles
  (WebP). Over South Africa its only source is **Copernicus GLO-30**, the
  30 m global DEM, to zoom 12 (about 16 m a pixel there with 512 px tiles,
  so zoom 12 is upsampled; zoom 11, about 33 m, is the DEM's own
  resolution); the archive's finer national sources are all elsewhere
  (checked 2026-10-01 against its `download_urls.json`: none of its zoom
  13+ files touches the bbox). Licence in [§ Sources](#sources).
- `PUBLIC_TERRAIN_URL` (frontend env) is the file's URL. **Empty** (the
  committed default in `frontend/.env.development` and `.env.production`):
  the Layers panel offers no Relief toggle and no DEM is fetched, so a fresh
  clone and CI download nothing. Set, the box has a **Relief** checkbox,
  off by default, in the URL with the other layers (`layers=relief`).
- **The style** (`mapStyle.ts` `terrainSource`, `reliefLayer`): a
  `raster-dem` source read through the `pmtiles` protocol and a `hillshade`
  layer over the land and land cover, under the water, roads, quaternary
  outlines, features and names (`reliefBeforeId`), with no basemap, on the
  plain background. The shadows and highlights are translucent and the
  exaggeration low, so the land colours and the overlay's strokes keep
  their contrast. MapLibre overzooms past zoom 12. Turning the layer on or
  off changes the live map without reloading the style. A DEM that can't be
  read drops the relief and says so in the Layers panel; the basemap and
  features stay. The relief is not a basemap layer, so the basemap failing
  leaves it drawn.
- **Attribution**: while the relief is drawn, the map's attribution carries
  "© Mapterhorn" and the notice the Copernicus licence requires for adapted
  data (Art. 6(b), word for word; `TERRAIN_ATTRIBUTION`, checked by
  `mapStyle.test.ts`).
- **Locally**: `pnpm dev:s3:up`, then `pnpm dev:tiles:terrain`
  (`bin/tiles-dev.sh terrain`, the same `pmtiles` CLI as the basemap). It
  extracts the basemap's bbox from the planet build into
  `~/.cache/water-management-tiles/terrain.pmtiles` and uploads it to the
  MinIO bucket `tiles` as `terrain.pmtiles`
  (`backend/scripts/tiles-upload.ts --terrain`). Then `pnpm dev:tiles:up`
  sets `PUBLIC_TERRAIN_URL=http://localhost:9002/tiles/terrain.pmtiles` in
  `frontend/.env.development.local` beside the basemap's URLs (`pnpm
  dev:tiles:env` prints it); restart `pnpm dev`. `up` re-uploads a cached
  DEM when MinIO doesn't serve it but never downloads one, and sets the URL
  only when MinIO serves it, so without it the Layers panel offers no Relief toggle. `TERRAIN_MAXZOOM` and `TERRAIN_SOURCE` (the archive's
  URL) override the defaults. Measured 2026-10-01 with
  `pmtiles extract … --dry-run` (go-pmtiles 1.31.2, the planet build of
  Mapterhorn 0.0.13):

  | maxzoom | archive |
  | --- | --- |
  | 10 | 197 MB |
  | 11 | 570 MB |
  | 12 | 2.2 GB |

  12 is the default because it is the DEM's own resolution; a lower zoom
  is upsampled by MapLibre and looks softer up close. `TERRAIN_MAXZOOM=11`
  keeps a laptop's cache small.
- **Production**: the same file in the tiles bucket under
  `tiles/terrain.pmtiles`, served by the same-origin `/tiles/*` behaviour,
  and `PUBLIC_TERRAIN_URL=/tiles/terrain.pmtiles` as a repository variable
  ([deployment.md § Map tiles](./deployment.md#map-tiles)). The Copernicus
  licence (Art. 6(c)) also asks for its liability sentence in a legal
  notice covering the distribution: the public **Data sources and
  credits** page (`/data-sources#copernicus-dem`) carries it with the
  Art. 6(b) notice (2026-10-02), and the relief's credit on the map ends
  with a "licence notice" link to that section. The web release's gate
  (`scripts/release/map-data-gates.mjs`) refuses the relief until that
  sentence is in the app's legal text.

### Colours, theme and the picked name

- **Colours** (`overlayColours` in `mapStyle.ts`, issue #326 E7): the
  catchment boundary amber-brown (dark: amber), long-dashed and thickest;
  **farm parcels green** (the app's `--success`), solid outline and a light
  fill; **water blue** for rivers (3.5 px, thicker than any outline, on a
  6 px casing), dam polygons (a denser blue fill, 45% against a parcel's 18%,
  so a dam reads as water and never as a parcel) and gauge and dam points;
  other features grey and dotted; the picked feature magenta. Every stroke
  has a contrasting casing and is at least 3:1 against the basemap's
  background, land, water and land cover in both themes, parcel green and
  water blue are at least ΔE 60 apart (CIE76; the old blues were 38 light,
  23 dark), and every pair of stroke colours at least ΔE 40
  (`mapStyle.test.ts`). The `*Fill` entries are CSS `rgba()` values, so the
  map's key can draw its swatches from the same function and can't drift.
  Point markers take their colours from the same function, as custom
  properties on the map's box: the component has no hex of its own.
- **Results colouring (A1, prepared):** `CatchmentMap` takes an optional
  `fills` (feature id → CSS colour). A polygon named there is filled with
  that colour at 75% (`RESULT_FILL_OPACITY`) instead of its kind's
  (`overlayData` carries it as a `fill` property; the fill layer's
  `to-color` falls back to the kind's colour when it is missing or doesn't
  parse). Nothing passes it yet.
- **Theme:** the map follows the app's theme, not only the OS's
  (`appTheme.ts`: `<html data-theme>` when set, else
  `prefers-color-scheme`), and redraws when either changes: one style holds
  the basemap and the overlay (`mapStyle()`), so `setStyle` swaps both and
  the features, the pick and the click handlers carry over. A basemap that
  failed to load stays dropped.
- **Redrawing:** each GeoJSON source (`features`, `quaternaries`,
  `proposal`, `rivers`) has its own effect in `CatchmentMap` and is handed
  new data only when its own inputs change, because MapLibre re-tiles a
  whole source in its worker on every `setData`. Picking a feature re-sends
  the features alone, picking a reach the reaches alone, and lighting a
  proposal's piece (a hover over its card or piece) the proposal alone; the
  pieces themselves are worked out once per proposal (`piecesShape`) and a
  hover only swaps their `highlight` (`litPieces`). At 60 units and 1000
  reaches a hover had re-sent about 2 MB of GeoJSON (every source) and
  recomputed the pieces (~4.5 ms); now it sends the proposal (~0.56 MB) and
  computes nothing.
- **Focus and announcements (round 4 a11y):** when the Delineate sheet
  closes and its opener is gone (the draw bar ends once a proposal comes
  back), focus goes to the map's Delineate tool, else the map, never
  `<body>` (WCAG 2.4.3). The Layers panel keeps one always-present status
  region (`layersStatus`, mapLayers.ts) that says each layer loading, how
  many it shows and the reach picked (4.1.3); a failure is its own alert.
  The trace's share select is named by its visible label (2.5.3).
- **The picked feature's name** shows in a small box over the map's top-left
  corner (its kind, then its name), until the basemap has labels (A6). It is
  hidden from assistive technology (`aria-hidden`): the ways to pick that it reaches are
  the list's buttons and the point markers' buttons, which already say which
  is pressed, so announcing it again would say everything twice.

### CSP and bundle

- MapLibre and the PMTiles reader are **dynamic imports**:
  `MapTab.svelte` loads `CatchmentMap.svelte` lazily, and that imports
  `lib/components/map/maplibre.ts` (MapLibre, its CSS) when it mounts; the
  `pmtiles` chunk loads only with a tiles or terrain URL. The workspace's first load and
  every other tab are unchanged. The bundle guard measures them against a
  ceiling of their own, `mapKb` (decision D8 (b);
  `scripts/guards/check_web_bundle_budget.mjs`), outside the total, and fails
  if MapLibre lands in the workspace page's or a tab's chunk.
- MapLibre's **worker** is an entry of the page build
  (`frontend/vite.config.ts` `workerChunks`, `virtual:maplibre-worker-url`),
  served from the app's origin and passed to `setWorkerUrl`. The existing
  `worker-src 'self'` holds: no `blob:` worker, no `'unsafe-eval'`, no CSP
  change. Since maplibre-gl 6.13 the worker is self-contained (upstream's
  fix for a stale cached worker, maplibre-gl-js #8621), a second copy of the
  code the main thread's chunk holds (~140 KB gzipped); it loads only with
  the map, so the guard counts it under `mapKb` with the rest of MapLibre.
  The guard checks it is there once, as `workers/maplibre.worker-*.js`
  (Vite's own worker build would name it `maplibre-gl-worker-*.js`), but not that it imports from
  `chunks/` as the engine's workers must: from maplibre-gl 6.16 it builds
  as a single file.
- Tiles and glyphs are fetched with `connect-src` (MapLibre `fetch`es glyph
  ranges; they are not CSS fonts, so `font-src` is not involved):
  same-origin in production (`/tiles/*`, `/tiles/fonts/*`), so
  `connect-src 'self'` holds and **the CSP is unchanged** by the labels.
  The relief's DEM is the same: one more PMTiles file under `/tiles/`,
  read with `fetch`, decoded in MapLibre's worker (no `blob:`, no
  `img-src` change).
  The precomputed channels too (`/tiles/channels.pmtiles`, [§ The
  elevation model's channels](#the-elevation-models-channels)): ranged
  `fetch`es by the `pmtiles` reader on the main thread, gunzipped with the
  browser's `DecompressionStream`; no CSP change.
  Locally there is no CSP header (only SvelteKit's meta policy, which sets
  `script-src`).
- The app loads **no third-party script, style, font or tile**: MapLibre is
  bundled, and the basemap and its glyphs are self-hosted.

## Drawing

Editors draw, place and reshape features on the map itself (issue #326 C1,
D1, D4; the screen is in [ui.md § Map](./ui.md#map-tabmap)). Nothing is sent
until a sheet's confirm, and every save goes through the same
`POST`/`PATCH /projects/:id/map/features` as before, so the server's checks
(`checkGeometry`: closed, non-crossing rings, the vertex limits, a kind's
geometry types) and the audit events are unchanged. Viewers get no tools.

- **What can be drawn** (`draw/shape.ts` `DRAW_CHOICES`): a polygon for a
  catchment boundary (it replaces the current one, and the save sheet says
  so), a farm parcel, a dam's water's edge or an "other" area; a line for a
  river or an "other" line; a point (Place a point) for a gauge, a dam or
  "other".
- **Pointer.** A click adds a corner; a click on the first corner (or
  **Finish**) closes a polygon, a second click on the last point (or a double
  click, or Finish) ends a line; a dashed line runs from the last corner to
  the pointer. Once drawn: drag a corner (or the point) to move it, click an
  edge's middle to add a corner, click a corner to pick it and press Delete
  (or **Remove the picked corner**) to remove it, never below three corners
  (two points for a line). A click hits a corner or an edge's middle when
  the 12 px box around it touches the drawn dot (a corner's reach is 23 px,
  well over a 24 px target), the nearest one, a corner before any middle.
  The hit is read from the draft's own corners projected to the screen, not
  from the drawn layers, which MapLibre redraws a frame or more after each
  change, so a quick click on the first corner closes the shape rather than
  adding another (`attachDrawing.ts` `hitAt`). **Undo** steps back through
  every change (a drag is one step; up to 200); **Cancel** drops the drawing at once. **Escape**
  does too while there is nothing to lose (one corner, a placed point, an
  edit not yet changed), but with two corners or more, a finished or pasted
  shape, or a changed edit it asks first (the app's confirmation dialog,
  "Discard this drawing?" / "Discard your changes?", **Keep drawing** first
  and taking the focus; `Draft.escape`), since a key can be a slip and a
  named button can't, the way a half-typed note asks before its sheet
  closes. While
  drawing, clicks shape the drawing rather than picking what is under them,
  and point markers let clicks through.
- **Keyboard** (WCAG 2.1.1): from the map's focus (entering a drawing mode
  puts it there), a crosshair marks the map's middle; the arrow keys pan the
  map under it (MapLibre's own keyboard pan), **Enter** adds a corner there
  (places or moves the point), **Backspace** removes the last corner while
  drawing, **Delete** the picked one after, Escape cancels (asking first, as
  above; focus comes back to the map either way). With the mouse over the
  map (moved there since the map took the focus, the last arrow key and the
  last touch), **Enter** adds at the mouse pointer instead, where a click
  would, and the crosshair hides; an arrow key, the mouse leaving the map,
  the focus arriving (a Tab with the mouse resting there) or a touch (and
  the mouse events a browser makes up after a tap) brings the crosshair back
  (`draw/attachDrawing.ts`, tested in `attachDrawing.test.ts` and
  `e2e/tests/map-draw.spec.ts`). The canvas's
  accessible name says which keys do what in each phase, and the draw bar
  names the last change in a polite live region ("Corner 3 at 33.6100° S,
  21.3400° E.").
- **Paste a shape** (`draw/parseShape.ts`; WCAG 2.1.1, 2.5.7: the
  non-pointer way to make or replace a shape, and the way in for coordinates
  copied from QGIS or a survey): GeoJSON (a geometry, a Feature, or a
  FeatureCollection of one) or WKT (`POINT`, `LINESTRING`, `POLYGON`,
  `MULTILINESTRING`, `MULTIPOLYGON`, an optional `SRID=4326;`), longitude
  first, WGS84. An outline left open is closed; 3D, another SRID or a named
  projected CRS, coordinates outside longitude/latitude ("looks projected"),
  several features and unsupported types are refused with a sentence. The
  pasted shape must be the shape being drawn (a line for River), replaces the
  drawing, and is framed; one of several parts (or with holes) is kept whole:
  it saves as it is but has no corners to drag.
- **Points (D1).** Click to place is the main way: the point is drawn as a
  draft, can be dragged (or clicked elsewhere to move it), and **Save…**
  opens the Place sheet with its position; the coordinates are behind
  **Enter coordinates** there, filled in from the click so a published
  position can be typed exactly. **Use my location** (on a phone: a coarse
  pointer or a window under 700 px, with `navigator.geolocation`) asks the
  browser only when tapped; the position becomes the draft point and goes
  nowhere else until the point is saved.
- **Editing a saved feature:** the picked card's **Edit the shape** (a
  single line, or a polygon of one ring) or **Move the point**; the feature
  is drawn as the draft and saved with **Save the shape** (`PATCH` with the
  geometry; the server recomputes its area). A unit whose area was taken from
  it keeps that area until **Use** is pressed again (the card then offers
  it, since the areas differ). Shapes of several parts or with holes are
  replaced by uploading or pasting, not reshaped.
- **Without WebGL** the draw bar leads with Paste a shape and Enter
  coordinates; both work with no map.
- **Why our own drawing mode, not a library.** Both candidates were
  measured on 2026-10-01 (esbuild, minified, gzip -9, MapLibre external):
  [Terra Draw](https://github.com/JamesLMilner/terra-draw) 1.35.0 with
  `terra-draw-maplibre-gl-adapter` 1.4.1 is MIT, actively maintained
  (MapLibre ≥ 4 peer, so 6.10 works), has undo, and no `eval`, but is
  **36 KB** gzipped with the modes this needs; `@mapbox/mapbox-gl-draw` 1.5.2
  is ISC and 18 KB plus its CSS, but is written for Mapbox GL (MapLibre needs
  class-name shims) and its keyboard support is Escape/Enter/Delete only.
  Neither lets keyboard placement add a corner to the shape being drawn
  (WCAG 2.1.1 needs that to share one drawing with the pointer), and both
  keep layers a theme switch's `setStyle` drops. The mode here
  (`draw/attachDrawing.ts` on MapLibre's own events, `draw/drawLayers.ts`
  for one `draft` GeoJSON source and its layers, re-added after every style
  load, `draw/draft.svelte.ts` for the state) is a few KB in the map's own
  chunk, adds no dependency, and needs no CSP change: no `blob:`, no
  `eval`, no new origin.

## Assisted drawing

Three helpers on top of the drawing mode (issue #326 C2; the screen is in
[ui.md § Map](./ui.md#map-tabmap), the API in [api.md § Catchment
map](./api.md#catchment-map)). Delineating a catchment from its outlet is
the fourth ([§ Delineation](#delineation)). Each is a proposal: what it
makes is drawn as the draft, and saved only by the same Save the drawing /
Split / Save the shape as any drawing, through the server's checks
(`checkGeometry`) and an audit event.

- **Snap** (`draw/snap.ts`, used by `draw/attachDrawing.ts`; tested in
  `snap.test.ts`, `attachDrawing.test.ts` and `e2e/tests/map-assisted.spec.ts`).
  While drawing, placing a point, dragging a corner or adding one on an
  edge, a position within 12 px (the corners' own hit area) of another
  feature's corner lands exactly on that corner; else, within 12 px of its
  edge, on the edge (the foot of the perpendicular, in screen space; Web
  Mercator is conformal, so over a few pixels screen and lon/lat move in
  step). A corner wins over a nearer edge, so a shared corner is met
  exactly. Every feature on the map is a target (the boundary, parcels,
  dams, rivers, other areas and lines, and points), but the one being
  edited. A ring marks where the pointer would snap; the live region names
  it ("Corner 3 at …, on “Upper farm”’s corner."). **Snap to features** in
  the draw bar turns it off for the rest of the tab; **Alt** held with a
  click (or **Alt+Enter** at the keyboard crosshair) places one corner
  exactly where it is. The keyboard path snaps as the pointer does: Enter
  at the crosshair (or at the mouse) snaps to what is within 12 px of it.
- **Follow edges** (on with Snap, while drawing a new shape or line; never
  for a split's cut or a measurement): two corners in a row snapped to the
  same outline or line take that outline's corners between them, the
  shorter way round a closed outline (`traceAlong`). So a parcel drawn
  against its neighbour or the boundary shares their edge corner for
  corner, with no gap or overlap for [§ Checks](#checks) to find. Closing a
  polygon whose first and last corners sit on one outline follows it too.
  Turn it off (or hold Alt) to cut straight across, e.g. a chord of the
  boundary.
- **Split a polygon** along a drawn line (`draw/split.ts`, the card's
  **Split along a line**, for a polygon of one outline without holes). Draw
  (or paste) a line that goes into the shape once and out once: its ends
  outside the shape or on its edge (a snapped end lands on it). The two
  parts are shaded on the map; a line that misses, stays inside, crosses
  the edge more than twice or runs outside between its crossings is
  refused with a sentence, and Split… waits. **Split…** opens a sheet with
  the parts' names. A parcel (dam, other area) keeps its id, name and link
  on its first part, and its second part is a new feature of the same kind
  ("<name> (part 2)", linked to nothing). The **catchment boundary** stays
  whole: both parts are new features, *areas* (`other`, the sub-catchments
  to link to units and take their areas from) or farm parcels, named
  "<boundary> part 1/2" unless renamed. The server
  (`POST …/map/features/:fid/split`) checks each part as any polygon, and
  that together they are the shape: their geodesic areas add up to its
  outline's own geodesic area within 0.1 % (plus 1 m²; not its stored
  area, which for a delineated piece is its cells', below) and each lies within the shape (every
  edge of a part that isn't the shape's own stays inside its outline,
  `geo/splitCheck.ts`; security.md § Map uploads), and they don't
  overlap (beyond `OVERLAP_SHARE`, 0.1 %; they may share the cut; the same half twice adds up too, and
  lost the other half); one
  `map.feature_split` event names both parts. A unit whose area was taken
  from the split shape keeps that area until **Use** is pressed again.
  Splitting into more than two is done a cut at a time.
- **Trace a dam** (`backend/src/delineation/damTrace.ts`; **Trace a dam**
  among the map's tools, editors, only when the server has the water data). Click
  inside a dam's water (or **Enter coordinates** in the draw bar: the
  non-pointer way), with the share of observations a cell must be water in
  to count (10, 25 (the default), 50 or 75 %). The server reads a window of
  the water occurrence raster round the point (256 cells, about 8 km, grown
  once to 512), moves a click within 60 m of water onto it (the water cell
  whose centre is nearest the click, measured from the click itself, so the
  move is never more than 60 m; `trace-dam-2`, issue #387), floods
  the cells at or over the share that touch the clicked one by an edge
  (two dams meeting at a corner stay two), fills islands (an outline has no
  holes here), outlines the cells and simplifies the outline by half a cell
  (`trace-dam-2`; `trace-dam-1` counted the 60 m in whole cells from the
  clicked cell, reaching up to about 80 m). Water that reaches the edge of the larger window ("isn't
  a dam this can trace"), or the edge of the data, dry land and a point
  outside the data are refused with a sentence. Nothing is stored: the
  outline comes back as the draft, a dam to adjust (snapping and all), and
  the bar says where it came from ("Traced from …: water in at least 25 %
  of the observations, about 4.3 ha. A proposal: check it against the map
  before you save it."). **Save…** saves it as a dam (or an other area)
  with `traced` (the click, the share, and whether it was adjusted): the
  server traces the click again with its own raster, refuses an outline
  sent as unadjusted that isn't that trace, and writes the method in the
  feature's description ("Traced from <dataset> (trace-dam-2): water in at
  least 25 % of the observations, clicked at …; then adjusted by hand.
  Check it against the map. Source: EC JRC/Google.") and the
  `map.feature_created` event (`from: 'dam_trace'`, the dataset, the share,
  `edited`). A traced outline is the water's edge as the satellite saw it
  over 1984–2024, not the full supply level: a dam that seldom fills traces
  smaller at a high share; the share is the hydrologist's call.

### Water occurrence dataset

`WATER_URL` (backend env; empty in the committed file: Trace a dam is off)
names a PMTiles archive of Terrarium-encoded PNG tiles whose "height" is
the occurrence in percent (R = 128, G = the share 0–100, B = 0; anything
outside 0–100, a transparent pixel or GSW's 255, is no data), read with
delineation's own PMTiles and PNG readers (`delineation/dem.ts`): a local
file, `http(s)://` (ranged GETs) or `s3://bucket/key`. `WATER_LABEL` names
it on every traced outline (default: the archive's name). The reads are a
few tiles a trace (cached per process), between the role check and the
answer, with no database connection held.

- **Committed: synthetic only.** `backend/fixtures/water/synthetic-water.pmtiles`
  (`pnpm gen:water-fixture`, the water in `backend/src/delineation/waterFixture.ts`):
  over the e2e tests' catchment (21.3–21.4° E, 33.6–33.7° S), an invented
  dam whose edge is wet 35 % of the time and its middle 85 %, with an
  island; a one-cell stream wet 15 % of the time to a pond (joined only at
  10 %); and a lake the raster's east edge cuts off. Its test and the
  synthetic DEM's (`backend/scripts/water-fixture.test.ts`,
  `backend/scripts/dem-fixture.test.ts`) check the
  committed file holds what the generator describes by decoded content
  (header fields, metadata, directory, each tile's pixels;
  `backend/scripts/pmtiles-content.ts`), not bytes, since the bytes follow the zlib
  build (a Node linked to Homebrew's zlib deflates differently); re-run the
  generator after changing the water or the terrain. Locally:
  `WATER_URL=fixtures/water/synthetic-water.pmtiles` in
  `backend/.env.development.local` (the e2e API has it), and Enter
  coordinates −33.6724971, 21.3191414.
- **Real data: JRC Global Surface Water v1.5 occurrence** (§ Sources:
  allowed). `pnpm dev:tiles:water` downloads the 10° tiles that meet
  `TILES_BBOX` (about 100 MB over South Africa), warps them to Web Mercator
  at zoom 12 (about 32 m a cell there; GSW is 0.00025°, about 25–28 m) with
  each cell the mean of the source cells in it, encodes them as Terrarium
  PNG tiles and uploads `tiles/water.pmtiles` to MinIO; GDAL comes from
  PATH, else the `ghcr.io/osgeo/gdal` image, pinned by digest (`pnpm
  check:pins` holds it), through docker. Each tile is checked against its
  SHA-256 ([§ Checksums](#checksums)). The
  archive's attribution is "Source: EC JRC/Google", carried into each
  traced feature's description, and so credited on every map that draws it
  ([§ Credits on the map](#credits-on-the-map)). Then
  `WATER_URL=http://localhost:9002/tiles/water.pmtiles`. Production:
  upload it as `tiles/water.pmtiles` and set `dam_trace_water = true` in the
  tfvars, which sets `WATER_URL=s3://<tiles bucket>/tiles/water.pmtiles` on
  the API and lets its role read that one key ([deployment.md § Map
  tiles](./deployment.md#map-tiles)); off by default.

## Measure

**Measure** among the Map tab's tools on the map (#326 A7; anyone who can see the map)
puts the map in the drawing mode (`draw/attachDrawing.ts`) with a
`MeasureDraft` (`measure/measureDraft.svelte.ts`, a `Draft` that is never
saved): a click, or Enter at the keyboard crosshair, adds a point;
Backspace removes the last; a click on the first point (or **Close the
shape**, or a double click) closes it; once closed the points can be dragged,
added and removed as a drawing's. Escape ends it at once, without asking
(nothing is lost). The result is written in the measure bar's live region,
never only on the canvas, with the points by coordinates beside it:

- **Distance** while open: the path's length along its points, great-circle
  (haversine, mean Earth radius, as the checks measure), in m under 1 km,
  then km (2 decimals under 100 km).
- **Area** once closed, with the **perimeter**: on the WGS84 ellipsoid by
  the server's own method ([§ Areas](#areas), repeated in
  `measure/measure.ts` and pinned to the same reference squares), so a
  shape measured and the same shape saved give the same area; in ha under
  1 km², then km² with the hectares.

Nothing is sent to the server and nothing is kept: a measurement is not in
the URL and ends with the tab.

## Download GeoJSON

**Download GeoJSON** in the Map tab's header (#326 A7, data portability;
anyone who can see the map, with features) saves the project's features as
one RFC 7946 FeatureCollection (`mapExport.ts`): built in the browser from
the list the tab already loaded, **no route**. WGS84 longitude/latitude as
stored, no `crs` member. Each feature's properties are `name`, `kind` (the
API's: `catchment_boundary`, `farm_parcel`, `dam`, `gauge`, `river`,
`other`), `node` (the node it stands for, by name, or null) and `areaKm2` /
`areaHa` (the server's area of a polygon, null for points and lines), and
`credit` only on a feature drawn from licensed data: a river added from
HydroRIVERS carries its map attribution, a dam traced from JRC Global
Surface Water "Source: EC JRC/Google" (`featureCredit`), so the credit
leaves with the data; nothing else (no ids, files, users, descriptions or
imported properties). The file is
`<project>-map-<day>.geojson` (`application/geo+json`). Uploaded again, the
review reads each row's kind from its `kind` property and its node from its
name.

## Uploads

`POST /projects/:id/map/import` (and its review,
`POST /projects/:id/map/import/preview`) takes a **GeoJSON** file's text
(a KML, KMZ or zipped shapefile is read into GeoJSON in the browser first,
below: [Shapefiles and KML](#shapefiles-and-kml)); the server
parses and checks it (`backend/src/geo/geojson.ts`), whatever the browser
did, and refuses the whole file on any problem, listing them per feature:

- **UTF-8 text**: a picked GeoJSON is read as UTF-8 (or UTF-16 by its
  BOM); other bytes are refused in the browser before anything is sent,
  never guessed as a code page ([ui.md § Text files people
  load](./ui.md#text-files-people-load)).
- **WGS84 longitude/latitude only** (RFC 7946). A `crs` member naming
  anything else, or any coordinate outside ±180 / ±90 (a projected file: a Lo
  zone, UTM), is refused with "reproject it to WGS84 (EPSG:4326)". Nothing is
  ever guessed.
- **2D only**: a third coordinate (elevation) is refused.
- **Types**: Point, LineString, MultiLineString, Polygon, MultiPolygon.
  GeometryCollection, MultiPoint and null geometries are refused. Each kind
  takes the types that fit it (a boundary or parcel is polygons, a gauge a
  point, a river lines; a dam a point or polygon).
- **Rings**: closed, at least 4 positions, with an area, and valid as OGC
  Simple Features and GEOS's `IsValid` have it (`checkRings`): no ring
  crosses or touches itself; no two rings cross, at an edge or at a vertex,
  or run along each other; each hole lies inside its outer ring; and the
  holes don't cut the polygon into pieces (a hole touching the outer ring
  at two points, or holes touching in a loop: "has holes that cut it into
  pieces"). Rings **may touch at a point**: a hole at a vertex of its outer
  ring or of another hole, as raster-traced outlines have it at a pixel
  corner. Refusing every touch skipped 218 of 15,442 Waterbodies polygons
  in the Western Cape that GEOS calls valid (2026-10-30, § Waterbodies). A
  hole's test point is a vertex off the ring it is tested against, since
  its first vertex may be where they touch. Not across the antimeridian.
  The crossing check is one sweep over a polygon's rings with
  a budget of 5 million segment comparisons, every comparison counted, past
  which the polygon is refused as too complex, so a hostile file can't cost
  quadratic time ([security.md § Input handling](./security.md#input-handling),
  Geometry cost).
- **No area counted twice**: a MultiPolygon's parts may share an edge or a
  corner (neighbouring quaternaries do) but not overlap, and a hole can't lie
  inside another hole; either would count an area twice (or take it away
  twice) in the server's area and in every share taken from it (land cover,
  the CHIRPS cells). A one-kind **catchment boundary** file's polygons, which
  become one MultiPolygon, are held to the same rule. Independently
  digitised neighbours overlap a little along their shared line (the DWS
  quaternaries by up to 0.023 % of a region's area), so slivers up to
  `OVERLAP_SHARE` (0.1 %) of the area pass. `polygonsOverlap` in
  `geojson.ts` clips each pair of parts whose boxes meet to the box they
  share and sweeps it slab by slab, with its own budget
  (`GEO_MAX_SWEEP_STEPS`); a boundary of all 288 quaternaries of drainage
  region D (173 000 vertices) checks in about 0.4 s. Holes need no area
  sweep, since they can't cross: `holesNested` compares only holes whose
  boxes are open together in a sweep by longitude, and tests a point of a
  hole against another only when the other's box holds it, against that
  ring indexed into latitude strips (GEOS's nested-hole test), so 4 900
  holes side by side check in about 50 ms where comparing every pair
  refused them as too complex.
- **Limits**: 5 MB of text, 500 features, 50 000 positions per feature. The
  route has its own body limit (app.ts exempts it from the general 4 MB).
- **Properties**: only `name` (or `Name`, `NAME`, `label`, `title`) as the
  feature's name; a feature with none of those takes its `layer` (any key
  case) as the name when that value names no kind, since QGIS's "Merge
  vector layers" writes each source layer's name there, so a file of
  sub-catchments carries their names only in `layer`. That name then also
  links it to the unit of the same name (below), and the `layer` proposes no
  kind. The name is made one line, as every feature name is, since the map
  draws it as a label (line breaks and control characters become spaces;
  api.md § Catchment map). `description` and `ref` are kept too, trimmed and
  capped. Everything
  else is dropped: an attribute table can carry owners' names or ID numbers,
  and the map has no use for them.
- The file's SHA-256 is kept with its name (`geo_source`); the same file
  can't be imported twice into a project (409). Two identical imports at
  once both pass the duplicate check; the unique index `geo_source_sha_idx`
  stops the second, which gets the same 409, never a bare "already exists".
  The upload sheet and Every feature list it cut to 12 characters, with
  Copy for the full hash; where the browser refuses the clipboard, the full
  hash is written out in its place, selected, to copy by hand.
- **A file may mix kinds** (issue #326 D2). `POST …/map/import/preview`
  reads and checks the file as the import will, saves nothing, and proposes
  each feature's kind (`proposeKinds` in `geojson.ts`):
  - from a `kind`, `type` or `layer` property (the key's case ignored), when
    its value names a kind that fits the feature's geometry. Case,
    `_`/`-`/spaces and a plural `s` are ignored, with synonyms: boundary,
    catchment → catchment boundary; parcel, farm, field → farm parcel;
    reservoir → dam; gage, weir, station → gauge; stream → river. The
    property is read for this only, never kept;
  - else from the shape: a line is a river, a point a gauge, a polygon a
    farm parcel, and the largest polygon whose inside holds every other
    feature's centre the catchment boundary. A lone polygon is the boundary
    only while the project has none. A property that names no kind, or one
    the shape can't be, falls back to the shape with a note saying so.

  Each feature is also proposed the node of the same name (case-insensitive)
  of a kind it can stand for. The editor reviews every row (kind, name,
  Stands for) in the upload sheet, then `POST …/map/import` sends
  `features: [{ index, kind, name, nodeId }]` for every feature of the file.
  The server checks it all again: each kind fits its geometry, each node is
  the project's and of a kind the feature can stand for, and **a file holds
  at most one boundary**, which replaces the project's current one. Any
  problem refuses the whole file (422, per feature).
  **Replacing the boundary is never silent:** the preview names the
  project's current boundary (`currentBoundary`), and while a row is marked
  as the boundary and one exists, the review shows "Importing replaces the
  current catchment boundary “X”: it goes from the map." with a **Replace
  the current boundary** tick, off for every file, that Import waits for.
  The server holds the same line: a reviewed boundary row with a boundary
  in place and no `replaceBoundary: true` is refused (409) and nothing is
  imported. The import's audit
  event records the count of each kind (`kind: 'mixed'` when there are
  several).
- The one-kind import (`kind` instead of `features`, kept for API callers):
  every feature that kind; a **catchment boundary** file's polygons become
  one boundary (a MultiPolygon if several), replacing the project's current
  one without the flag: naming the whole file the boundary is the intent,
  and the seeding scripts and API callers rely on it (the app's upload sheet
  always sends `features`). A parcel, dam or gauge named like a node of a fitting kind is linked
  to it; the editor can change the link.

### Shapefiles and KML

The upload sheet also takes a **KML**, a **KMZ** and a **zipped shapefile**
(confirmed with the client's hydrologist, 2026-11-02). The browser reads
each into GeoJSON (`frontend/src/lib/components/map/upload/`) and sends
that through the same preview and import, under the name the file was
picked with, so every check and limit above applies unchanged and the
server stays the authority. The readers load with `import()` only when such
a file is picked, never with the Map.

- **Libraries** (exact pins): `proj4` 2.22.0 (MIT), `parsedbf` 2.0.0 (MIT,
  the `.dbf` reader `shpjs` uses) and `@tmcw/togeojson` 7.1.3
  (BSD-2-Clause). The zip reader (`upload/zip.ts`, for its caps) and the
  `.shp` reader (`upload/shp.ts`) are the app's own: `shpjs`, which WP-3.12
  planned, imports the whole of proj4, and that made the shapefile chunk
  47 KB gzipped, over the 42 KB a chunk may weigh. `upload/proj4lite.ts`
  registers only Transverse Mercator (and its extended form), UTM, Albers,
  Lambert conformal conic and Lambert azimuthal equal-area on proj4's core
  (which adds longitude/latitude and Mercator): 28 KB for the whole
  shapefile chunk. A `.prj` in any other projection is refused as
  unreadable. The readers add about 36 KB gzipped to the total
  (`scripts/guards/bundle-budget/2026-11-02-map-upload-kml-shapefile.json`),
  none of it loaded until such a file is picked.
- **Zipped shapefile** (`upload/shapefile.ts`): every `.shp` in the zip is a
  layer (macOS's `__MACOSX/` and `._` files ignored), read as Point,
  PolyLine, Polygon or MultiPoint (their Z and M forms too; MultiPatch is
  refused), a polygon's clockwise rings its outer rings and each
  anticlockwise one a hole of the smallest outer ring holding it; its `.dbf` gives the
  properties (decoded with the `.cpg`'s code page; with no `.cpg`, UTF-8
  when its records are, else Windows-1252, the ANSI code page ArcGIS
  writes), and a `NAME`,
  `Description` and the like are copied to the lowercase key the server
  reads. Each layer is **reprojected to WGS84 from its `.prj`** with proj4
  (`upload/projection.ts`): a Hartebeesthoek94 **Lo zone** (EPSG:2046–2055,
  GDAL's south-orientated Transverse Mercator with westing/southing axes,
  which proj4 can't read by name, is read as plain Transverse Mercator with
  both coordinates negated; Esri's form of the same zone needs nothing), a
  **UTM** zone, Albers or Lambert. Refused, with a sentence saying
  why: a zip without a `.shp` (one with a `.kml` is read as a KMZ; one with a
  `.geojson` says to upload that), a layer with **no `.prj`** unless every
  position is already longitude/latitude in range ("This zip has no .prj for
  parcels.shp, so we can’t tell its coordinate system."), a `.prj` proj4
  can't read, and a datum with **no shift to WGS84** (the old Cape datum
  without a `TOWGS84`, which would land 200–300 m out). Hartebeesthoek94
  itself is WGS84's ellipsoid with no shift and passes. A lone `.shp` is
  turned away before reading: a shapefile is several files.
- **KML / KMZ** (`upload/kml.ts`): each placemark's name, description and
  ExtendedData (`Data` and `SimpleData`) become its properties; a
  placemark with no shape is left out and counted. A KMZ's `doc.kml` (else
  its shallowest `.kml`) is read. The text is decoded as XML says: its BOM,
  else the encoding its `<?xml?>` line declares (a `windows-1252` KML keeps
  its “ö”), else UTF-8; a file that breaks that encoding is refused
  ([ui.md § Text files people load](./ui.md#text-files-people-load)).
- **Made to fit the GeoJSON checks** (`upload/normalize.ts`): a third
  coordinate (an altitude, a PolygonZ's z) is dropped; a MultiGeometry
  becomes one MultiPolygon of its polygons and one MultiLineString of its
  lines, and each of its points a Point, each keeping the placemark's
  properties; a MultiPoint becomes its Points; positions are rounded to 7
  decimals (about a centimetre).
- **Caps on an untrusted file**: the picked KML, KMZ or zip at most 25 MB;
  a zip's entries read at most 50 MB unpacked in all, each refused on its
  declared size before it is inflated, and inflation counted as it streams
  and stopped the moment it passes the entry's declared size (a zip that
  lies is refused as damaged), so a zip bomb never unpacks; encrypted
  entries, ZIP64 and methods other than stored and deflate are refused. A
  shapefile's records are counted from the `.shp`'s record headers, and a
  KML's placemarks from the parsed document, before either is converted:
  over 500 is refused there. The GeoJSON made must still be at most 5 MB.
  [security.md § Input handling](./security.md#input-handling) has the XML
  side.
- **Tests**: `upload/upload.test.ts` with synthetic files built byte by byte
  (`upload/__fixtures__/build.ts`: a Lo19 layer whose areas come out within
  0.5 % of the drawn squares, WP-3.12's acceptance; Esri Lo19 and UTM 34S
  reference points; a two-layer WGS84 zip; no `.prj`; Cape; a lying and an
  oversized zip entry; KML with a MultiGeometry; KMZ; a DOCTYPE), and
  `e2e/tests/map-import-review.spec.ts`, which imports the committed KML and
  Lo19 zip and finds their features in the map's list.

## Areas

Every area is computed **on the server** (`backend/src/geo/area.ts`), never
taken from the client: the geodesic area on the **WGS84 ellipsoid**. Each
vertex goes to Lambert's cylindrical equal-area projection of the ellipsoid
(longitude and authalic latitude, on the authalic radius), where areas are
exact, and the ring's area is its shoelace sum there: the Chamberlain &
Duquette (2007) formula `@turf/area` uses, on the ellipsoid instead of a
mean-radius sphere (which is up to ~0.5 % off at South African latitudes),
with no dependency. `area.test.ts` checks a 1 km² square at 22°, 30° and
34.5° S (within 0.01 %) and a quarter of the ellipsoid against WGS84's
published surface area.

**Use … km²** on a farm parcel's (or an `other` polygon's) row sets a hydrological unit's area
(`node.area_km2`) to it after a confirmation, and records a model revision
whose reason names the feature ("Area of Upper farm from the map: “Upper
farm” (9.257 km², computed from its polygon)"; a delineated piece's
parcel, whose stored area is its cells' rather than its simplified
outline's, says "from the elevation model’s cells it was delineated
from"), which the History tab and the run comparison's input diff show. The unit's `area_source` is then `map`
(with the feature), until its area is typed over (back to `typed`) or the
feature is deleted (the area stays; the link goes). The area is the farm's
**catchment area** (runoff), so the polygon to use is the farm's
sub-catchment, not its irrigated land. Only farm nodes take one, and only from a farm parcel or an `other` polygon: a dam's water surface and the catchment boundary are never offered, and the server refuses them (`AREA_KINDS`, `backend/src/geo/routes.ts`). While the
model has unsaved edits the button waits: the change is saved straight away.

### Pans and the effective area

A polygon made from a delineation (an accepted proposal, a saved
sub-catchment, a Start or Divide parcel) keeps what of it drains into pans
(`map_feature.non_contributing_m2`, 195; [§ Delineation](#delineation)'s
**Pans**). When some does, **Use** offers a choice beside it, and Start's
and Divide's area ticks ask the same under the tick (`AreaBasisChoice.svelte`):

- **Gross** (the default): the polygon's whole area, the pans' catchments
  included, as WR2012's quaternary areas are.
- **Effective**: the area less what drains into pans, for a hydrologist
  who models the pans as non-contributing (WR2012's endoreic areas; the
  PFRA's effective drainage area, [design/pans-research.md](./design/pans-research.md)).

Gross is the default because it is what every reference figure quotes
(WR2012's quaternary areas, a gauge's published catchment), so a unit's area
can be checked against them, and because the pans are found from the DEM
alone: a false pan taken out silently would remove real catchment
(pans-research.md, Decision 1). The choice is never silent: the button and
the confirmation name the area taken, and the unit records it
(`node.area_basis`, `gross` or `effective`, cleared with `area_source` when
the area is typed over), the revision reason says which ("Area of Dam unit
from the map: “Sub-catchment 1” (11.100 km², the effective area, without the
1.200 km² draining into pans, …)"; Start and Divide: "2 areas (gross;
effective, without what drains into pans: Valley dam)"), and the card says
"(effective, without pans)" beside the unit's area. The parcel itself keeps
its gross outline and area. A feature with no pans figure (drawn,
imported, split, or reshaped since: a new outline drops the figure, which
was the old one's) offers no choice, and the server refuses an effective
area for it (400).

An off-channel dam's *runoff to the dam* follows the area taken.
`pctRunoffToDam` is a share of the unit's runoff (model.md §2.7, M = I ×
`pctRunoffToDam`), and that runoff is generated over the unit's `areaKm2`.
Gross, the share is the dam's own catchment over the piece; effective, it
is the dam's catchment less the pans in it over the piece less its pans
(`damShares.pctRunoffToDamEffective`, with `damNonContributingM2`), so the
same water reaches the dam whichever area the unit has. The card's line
and the value applied are the ones for the area ticked (Divide: for the
area the node keeps when its area isn't ticked). A dam on the river takes
all its unit's runoff either way. A proposal made before the effective
share existed is refused an effective area with that tick (400: propose
again).

## Checks

The Map tab's **Checks** (issue #326 A4) list what looks inconsistent
between the map and the model: the side column's **Checks** tab, its count on
the tab and the warnings under it (`MapChecks.svelte`; `cap` folds a long list
behind "Show all", unused there). The **Map checks** side sheet they were in
until 2026-10-02 is gone; its link, `checks=1`, opens the tab. They are **warnings
only**: nothing stops a save or a run. Each warning names its features as
buttons that select them on the map and in the list; "No problems found"
when there are none. The checks are pure and in the browser
(`lib/components/map/mapChecks.ts`, no dependency; `mapChecks.test.ts`), the
thresholds named constants there:

- **Units with no parcel**: a hydrological unit (farm node) that no farm
  parcel is linked to, and whose area came from no polygon on the map (an
  *other* area a unit's area was taken from is its outline, as for the
  per-unit proposals, issue #646 F1).
- **Outside the boundary** (only with a boundary): a parcel, dam, point or
  line with any vertex outside the catchment boundary (a hole in it counts as
  outside). A vertex within `OUTSIDE_TOLERANCE_M` (10 m) of the boundary's
  line counts as on it. The warning says how many of the feature's points are
  out.
- **Overlapping parcels**: two farm parcels whose interiors overlap, found
  without a geometry library: a vertex of one inside the other, two edges
  crossing, or a point just inside one edge's middle lying inside the other
  (which catches a parcel imported twice). Within `OVERLAP_TOLERANCE_M`
  (5 m) nothing counts, so shared edges, touching corners and rounding
  slivers don't.
- **Units against the boundary**: the units' areas (as the model has them)
  added up, against the boundary's server-computed area. Flagged when they
  differ by more than `UNITS_VS_BOUNDARY_TOLERANCE` (10 %), giving both:
  "The units add up to 184.0 km², 12 % less than the boundary's 210.2 km²"
  (the seeded Sandspruit example, whose boundary has a margin round its
  farms).
- **Typed area against the parcel**: a unit whose area was typed (not taken
  from the map) and differs from its linked parcel's area (the parcels'
  sum, if several) by more than `TYPED_VS_PARCEL_TOLERANCE` (10 %).
- **Gauges off the rivers** (only with river lines): a gauge further than
  `GAUGE_RIVER_DISTANCE_M` (100 m) from every river line, measured to the
  nearest point of any segment (great-circle distance), with how far it is.
  A reach added from the [river network](#river-network) is a river line
  like a drawn one, so adding the reaches the gauges sit on is how the
  sourced network feeds this check (the layer's own reaches, not added, are
  not measured: the check reads the project's features only).

**What a map edit left behind** (issue #646 item 4, the hydrologist's
review F6–F9). A value taken from the map is copied into the model, so
redrawing or moving what it came from changes nothing in the model until
someone takes it again. These checks say so:

- **A unit's area from an earlier outline** (F6): a unit whose area came
  from a polygon (Use, Start or Divide) that has another area now ("Upper's
  area is from an earlier outline of Upper parcel: 12.00 km² in the model,
  14.10 km² now"), with **Use 14.10 km²**: the Map's Use (POST
  …/area-from-map, a confirm, one History entry) on the basis the unit took
  (195). The area-sources grid says "’s earlier outline" beside such a unit.
  A run warns too (`map.areaFromEarlierOutline`, [model.md § Run warning
  codes](./model.md)): the backend names each such unit and its outline's
  area now in the run's input (`ModelInput.mapAreas`, `runs/execute.ts`
  `staleMapAreas`), which the stored input keeps, so a reproduction says the
  same.
- **A value read over an outline redrawn since** (F7, F8): a unit's MAP from
  the grid, its rain feed's cells, a planted area from land cover, and an
  evaporation row from the map, each linking where it is proposed again (MAP
  from the grid, Rain for each unit, Crops, Evaporation from the map). What
  each was read over is recorded with it as `{ featureId, updatedAt, areaM2,
  geomHash }` (`273_acceptance_polygons`: `node.map_polygon`,
  `crop_area_land_cover.polygons`, `evaporation_accepted.boundary`; a unit
  feed's `unit` mark already had the rest, with its area in km²), and GET
  …/map/features returns them as `accepted` (`geo/acceptances.ts`). The
  polygon now is the unit's polygon (`geo/unitPolygon.ts`'s rule), the
  boundary the oldest one. It is another outline when it is gone, or another
  feature; for the same feature, when the stamp and the map both carry the
  outline's hash, the hashes decide, so a reshape that keeps the area is
  flagged and a rename or a relink (which also move `updatedAt`) isn't. A
  stamp from before the hash (followups F7) falls back to the area rule:
  edited since with another area (`OUTLINE_SLACK_M2`, 0.5 m²; a unit feed's
  mark keeps its area to 0.001 km²), which can't see a reshape to the same
  area; it is never guessed at (`map/stale.ts`, the backend's
  `acceptances.ts outlineChanged`). A value from before 273 records nothing,
  so it is never flagged. The boundary's rain feed keeps its own flag (the
  Getting started pill, MapRainLink), by the same hash when its mark has
  one, else by the version ([§ Rain from the boundary](#rain-from-the-boundary)).
- **The outline's hash** (followups F7, `geo/geomHash.ts`): the server
  serves it on every polygon feature (`geomHash`, null for points and
  lines), and each stamp records it as the feature had it. It is the first
  32 hex digits of SHA-256 over a normalised outline, so the same shape
  always hashes alike however its GeoJSON is written: coordinates rounded
  to 1e-7° (about 1 cm); each ring opened (the closing vertex dropped) and
  repeated vertices in a row dropped, and a ring left with fewer than 3
  dropped; outer rings anticlockwise and holes clockwise; each ring started
  at its least vertex (by longitude, then latitude); a polygon's holes and
  a MultiPolygon's parts sorted, so a Polygon and a one-part MultiPolygon
  hash alike. Any move of a vertex by more than the rounding is another
  outline. Changing the normalisation would read every stored stamp as
  redrawn, so a new one needs a new field, never a new meaning for
  `geomHash`. Each stamp is computed where it is written, on the server
  (MAP from the grid, land cover, evaporation, Rain for each unit, the
  boundary's rain and reference ET feeds' `boundary` mark), and the
  WR2012 lookup copies the served hash; a project copy keeps the stamps'
  hashes, since its features are the same outlines.
- **The rest of the catchment's area** (F8): the unit Start made beside
  units' boundaries has no outline; its area is the boundary less the units
  as the boundary stood, and none when that is 1 % of the catchment or less
  (the odd cells between a delineated boundary's polygon and the DEM cells of
  the Sub-catchments inside it: no land of its own, and with no outline no
  rain could be read for it; `start.ts REST_SLIVER`). After the boundary's area changes, while the rest
  still has the area Start gave it, the check gives the figure now (the
  boundary less the other units' areas) and links the Network to type it.
  Read from the applied Start proposal (`stale.ts restOfCatchment`; an
  effective area, or a rest with an outline, is skipped).
- **A dam inside another unit's boundary** (F9): a dam linked to unit A
  whose point (a polygon's centre) is outside A's polygon and inside unit
  B's. Links never move with the map (Start links a dam once).
- **A gauge moved since it became its node** (F9): from 273 the database
  records where a gauge stood when it was linked to its node
  (`map_feature.link_point`, set only by the `map_feature_link_point`
  trigger: on a link or a relink; cleared on unlinking). Moved more than
  `GAUGE_MOVED_M` (50 m) since, the check says how far and points at the
  Network, where what drains into it is set. A gauge linked before 273 has
  no point recorded and is never flagged.
- **A WR2012 quaternary looked up at a feature edited since** (F8, F14):
  Calibration → WR2012 check's **Propose from the map** saves where the
  quaternary was looked up with the reference
  (`settings.wr2012.reference.lookup`, engine `Wr2012Lookup`: the point,
  the code found there, and the boundary or gauge the point came from with
  its `updatedAt` and area then, and a boundary's `geomHash`;
  [§ Quaternary lookup](#quaternary-lookup)). The check flags the reference
  when that boundary is gone or is another outline (`stale.ts
  outlineChanged`, as above: with the hash, any reshape), or, for a lookup
  recorded before the hash, was edited since and the point now lies outside
  it (a reshape that kept the area), and when that
  gauge is gone or moved more than `GAUGE_MOVED_M` (50 m); it links to
  **WR2012 check: Propose from the map** to look it up again. A reference
  typed by hand, saved before lookups were recorded, looked up at typed
  coordinates, or whose code was typed over since (the lookup's code isn't
  the reference's) records nothing to compare, so it is never flagged: the
  check doesn't guess which quaternary the boundary lies in now. A project
  copy moves the lookup's feature to the copied boundary or gauge
  (`copyMap.ts remapWr2012Lookup`), so the copy isn't flagged for it; a
  project document carries no map, so an imported one is.

Not built here: re-proposing every unit's area at once without an
elevation model (Divide's area half), and weighting WR2012 over every
quaternary the boundary covers ([followups.md](./followups.md), issue
#646 F9 and F14).

Geometry is in metres on a local equirectangular projection around the
features (well under 1 % off over a catchment); people read haversine
distances and the server's areas.

## Results on the map

Issue #326 A1 (decision D-A1) colours each parcel, and each dam polygon
through its node, by one run's figures. The data layer is
`frontend/src/lib/components/map/mapStatus.ts` (pure, `mapStatus.test.ts`);
the page's side is `mapResults.ts` (the `measure=` words, the legend's rows,
a feature's figure, the "no figure" fill for unlinked areas;
`mapResults.test.ts`), `mapResults.svelte.ts` (the run's record through the
Runs cache, its dam levels, the fills) and `MapKeyRow.svelte` (the pickers and
the legend). What the page shows is in [ui.md § Map](./ui.md#map-tabmap).

- **No new route.** Every figure is in the run's summary, which
  `GET /projects/:id/runs/:runId` already returns (`api.runs.get`), with the
  run's model snapshot for the dams' capacities. No series is downloaded:
  the same summary feeds the Hydrological units page and the Network's
  colours. A parcel reaches its figure through `map_feature.node_id`.
- **Which run** (`chooseMapRun`, `mapRuns`): the current publication's run
  (`RunMeta.published`) for everyone by default. An editor or owner may pick
  any run (`from: 'picked'`), and sees their newest run when nothing is
  published; anyone below editor gets the published run only, and nothing
  when nothing is published. This is a choice of view, not an access rule:
  viewers can already read every run on the Runs page. Farmers can't read
  runs at all (`403`); their farm map (A3, [§ The farmer's map](#the-farmers-map)) reads the farm view instead.
- **Measures** (`unitStatuses`), per hydrological unit and water user, each
  as `{ nodeId, measure, value, band, label }` with `band` one of `ok`,
  `watch`, `short` or `none` (no figure), and `label` the figure in words so
  a colour is never the only cue. The bands reuse the app's thresholds rather
  than new ones:
  - **Days short** (the default): demand days in the reporting window not
    fully met (`supplyAssurance.reliability`, as the Hydrological units
    cards count them), banded by the share of demand days met with the
    supply bands' thresholds (`supplyColour.ts`: 95 % and 70 %).
  - **Curtailment**: the cut the curtailment table asks of a unit
    (`curtailment.farms`, `totalChangeM3Day` below 0), banded by the share of
    demand left with the same thresholds; no cut is `ok`. Water users are not
    in that table, so they are `none`.
  - **Dam level**: the end-of-run level, banded exactly as the Network's
    **Colour by dam level** (`farmColour.ts` `damColouring`: 60 % full or
    more, 30–60 %, under 30 % or at its minimum), from `damLevelsFromSummary`
    or, for a run before engine 1.2.0, `loadDamLevels`.
  - **Use against allocation**: per water source, *above registered* when
    any whole water year was, else the engine's `allocationStatus` of the
    mean whole year with the run's tolerance (the Allocations page's rule,
    `allocations.ts` `unitRows`); a unit with both sources shows the worse.
    Above registered is `short`, use with no registered volume `watch`,
    within the band or below it `ok`. A run with no whole water year, or no
    allocations, is `none`.
- **Gauges and EWR sites** (`ewrStatuses`): met or missed over the reporting
  window from `curtailment.ewrSites` (outlet first, then gauges); a gauge
  that isn't a site in the run is `none`.
- **Colours** (`bandFills`): `Record<featureId, colour>` for CatchmentMap's
  fills, from the band's design token (`ok` `--success`, `watch`
  `--warning`, `short` `--danger`, `none` `--text-muted`, the schematic's and
  the node card's family), read from `<html>`'s computed style so it follows
  the app's theme at the time of the call. The caller must call it again on
  `watchAppTheme` and pass the new `fills`: CatchmentMap redraws a theme
  change with the `fills` it was given, so stale ones keep the old theme's
  colours. The boundary and rivers are never filled. The tab does: its band
  colours are derived from the theme it watches, so CatchmentMap's
  `setStyle` on a switch reads the new `fills`. Areas with no figure (not
  linked, or no status) get the `none` colour (`resultFills`), so a parcel's
  own green never reads as OK.
- **Contrast.** `RESULT_FILL_OPACITY` (0.75) is not held to 3:1 against the
  basemap: the fill isn't what marks the shape out. Every parcel keeps its
  cased outline (`ov-casing` under `ov-parcel-line`, ≥ 3:1 against the
  basemap, `mapStyle.test.ts`), and the fill's meaning is also in words (the
  legend, the card, Every feature's Result and Band), so WCAG 1.4.1 and
  1.4.11 rest on the outline and the words, not the fill.
- **Gauges' markers are not yet coloured** met or missed: the markers are
  CatchmentMap's DOM buttons, which don't read `fills`. The EWR is in the
  card, the table and the legend's count line meanwhile.

## Calibration zones on the map

Issue #555, calibration locations since issue #659 (model.md §2.10n): when
more than one parameter set applies (a ticked calibration location's group
beside another's, or beside units on the catchment parameters), **Colour
areas by** offers **Calibration zone** (`measure=zone`), with or without a
run. It is the settings', not a run's: the groups come from the model as
edited and the project's saved settings by the engine's own rule
(`resolveLocations`, through `frontend/src/lib/calibration/zoneGroups.ts`),
the same groups and colours the Network colours by, so the map shows what the
next run applies.

- **No new route.** The settings come with the project (`MapTab`'s
  `settings`), the units' parcels with the features already loaded; a parcel
  reaches its group through `map_feature.node_id`.
- **Colours** (`mapResults.ts` `zoneFills`): each area linked to a land unit
  takes its group's colour token, the crop palette's in order
  (`ZONE_TOKENS`, `--series-1`, `--series-2`, `--series-3`, `--series-5`, …;
  upstream first, the headline location's last, then the next token for the
  units on the catchment parameters, never "No figure"'s grey), read from `<html>`'s computed style and
  again on a theme switch (`MapResults.zoneColours`), as the bands are. A unit
  given another location's parameters by **Parameters from** takes its
  donor's colour. Every other area (not linked, a gauge, a water user, a farm
  with no land area) takes "No figure"'s colour (`resultFills`). Past nine
  locations the colours repeat; the name beside each is what tells them apart.
- **Words.** The legend lists each group ("Middle weir zone (1 unit)",
  "Outflow gauge zone (outlet, headline) (2 units, 1 placed by nearest upstream)", ",
  not fitted yet") and, on its own line with the donor's swatch, each group's
  borrowed units ("Borrowed from Upper weir (1 unit)"); the card adds
  **Calibration zone** ("Borrowed from Upper weir", "Nearest upstream: Middle
  weir") and Every feature a **Calibration zone** column (`featureZone`), so a
  colour is never the only cue; the outline and the words carry WCAG 1.4.1
  and 1.4.11, as for results. The areas carry no outline of their own for a
  borrowed unit (the Network rings it); the key and the card say it.
- **Not offered** with one parameter set (no usable ticked gauge, or one group
  holding every unit). A `measure=zone` link then shows the kinds.

`mapResults.test.ts` (the options, the fills, the words),
`calibration/zoneGroups.test.ts`, `e2e/tests/calibration-zones-views.spec.ts`
(the legend's colours read from the palette tokens, no pixels read) and
`e2e/tests/calibration-borrow.spec.ts` (a borrowed unit's line and colour).

## In an evidence pack

The licensing evidence report prints a site locality map at the top of § 1
(report format `evidence-12`, issue #326 A5), and an evidence pack freezes it.
It is not this map: no basemap and no MapLibre, but one SVG the engine draws
from the map features (`packages/engine/src/geo/localityMap.ts`, a local
equirectangular projection about the features' centre), with a scale bar, a
north arrow, coordinate ticks, a legend and the features' date, so the PDF
renderer and `pnpm reproduce:pack` produce the same bytes and the pack's
manifest names their SHA-256. It reads the features when the report is built,
under the reader's RLS; `other` features aren't drawn, and another unit's
parcel or dam is drawn without its name. Any module that needs a plain
locality figure can import the same builder. Details:
[evidence-pack.md § The locality map](./evidence-pack.md#the-locality-map).

## The farmer's map

Issue #326 A3 (decision D-A1/A3): the farm view (`/farm/[projectId]`) shows
a small map of the farmer's **own** land (parcels) and dam, with the
boundary, rivers and gauges for orientation, from
`GET /projects/:id/farm/:nodeId/map` ([api.md § Farm](./api.md#farm)); never
a neighbour's parcel or status. Farmers can't read runs, so the land is
coloured by the farm view's own published band (the "Model: …" chip,
`FarmProjection.river.band`) with the same tokens as `mapStatus.ts`
`BAND_TOKEN` (`farm/farmMap.ts`, `farmMap.test.ts` keeps them one). The card
says everything in words first (the land with its area, the dam, the streams
and gauges by name, the place in degrees, and that no other unit is shown),
and is left out when the farm has nothing of its own on the map. The map
reuses `CatchmentMap.svelte` in a chunk of its own (`farm/FarmMapCanvas.svelte`),
passing its words in the reader's language (`words`, `farmMap.ts`
`mapWords`), since the shared component imports no catalogue. Its credits
are a line under the key, not MapLibre's control over the map (issue #523
C6; [§ Credits on the map](#credits-on-the-map)): the basemap's when tiles
are drawn, HydroRIVERS' and JRC's as written, the words around JRC's
("Dam outline: traced from …, modified") in the reader's language, then
**Data sources** (`farmMap.ts` `farmMapCredits`). The screen is
in [ui.md § Farmer view](./ui.md#farmer-view-farm).

## Rain from the boundary

Issue #326 B-rain (WP-2.10 × WP-3.12): the catchment's CHIRPS rain feed set
up from the map's boundary in one action, averaging the rain over the
boundary itself rather than over a box around it.

- **Where.** Data → Data feeds → **Attach a feed** (an editor: **Rain
  from the map**) → **Area**: *The catchment boundary, from the map*
  (`feeds/BoundaryRain.svelte`, a choice of the attach card since issue
  #521), for editors and owners. The Map tab shows one
  line, for editors, while a boundary exists and no CHIRPS feed reads it, or
  one read it before it was redrawn (`map/MapRainLink.svelte`); its link
  opens the proposal (`?tab=series&rain=boundary#data-feeds`). Redrawn means
  another outline: when the feed's mark and the map both carry the
  outline's hash ([§ Checks](#checks), followups F7), the hashes decide, so
  a rename or a relink (which bump `updatedAt`) leaves the feed current and
  a reshape that keeps the area doesn't; a mark from before the hash goes by
  the version (`updatedAt`), as it always did (`feeds/config.ts
  boundaryMarkCurrent`, the frontend's `feeds/boundaryState.ts`). The
  proposal's "already reads this boundary" follows the same rule.
- **The proposal** (`GET /projects/:id/feeds/chirps/from-boundary`, editor):
  the boundary (name, area, when it was last changed), the CHIRPS v3 cells
  it covers with how much of them lies inside, the method ("area-weighted
  over N CHIRPS v3 cells (0.05°), each by the share of it inside the
  boundary"), the source, what Apply will do, the CHIRPS series runs read
  now ("Runs read", when there is one), the product and start date (owners
  choose them, as on the grid form), and each cell (latitude, longitude,
  share inside, weight) in a table.
- **Apply** (`POST …/from-boundary`, owner, as every feed change): attaches a
  CHIRPS daily feed into the CHIRPS reference series (`rain_chirps_mm`), or
  gives the cells to a CHIRPS feed whose series holds no days yet. It names
  the boundary version it was shown (`updatedAt`), so a boundary redrawn in
  between is refused (409) instead of applied unseen. The feed's config keeps
  the boundary it came from (`config.boundary`: id, name, version, area and
  the outline's hash, `geomHash`), which only this route writes; the History says "Set up the CHIRPS feed …
  from the catchment boundary “…” (N cells)".
- **No splicing.** A feed's existing days were averaged over its old cells,
  so new cells never merge onto them: Apply gives them only to a feed whose
  series holds no days yet (409 `series_area` otherwise), never while a fetch
  for that feed is still out (409 `feed_fetching`: its answer was asked for
  with the old cells, so the save waits for it). The proposal attaches a new
  feed into a separate series to compare beside the old one, or **replaces**
  the record (below), which re-reads it whole over the boundary's cells.
- **Beside the record runs read** (issue #561). A run reads the first CHIRPS
  series by name ([data-model.md § Which series a run
  reads](./data-model.md#which-series-a-run-reads)), so a new series that
  sorted first once took over unseen: "CHIRPS boundary" sorts before a
  workbook's "Rainfall CHIRPS satelite (mm)", and a feed reading the last 60
  days replaced a 16-year gap-filler with two months. Now:
  - a new series is always named to sort after the record runs read: `""`
    while there is none, else "CHIRPS boundary", "CHIRPS boundary 2" … or
    "<the record's name> (boundary)", the first free one that sorts after it.
    A `targetName` that would sort ahead is refused (409
    `series_takes_over`), on this route and on the plain attach and
    re-target (`feeds/routes.ts refuseTakeOver`); "Rain for each unit"
    refuses a unit whose new series would sort ahead of its own record;
  - where a record exists, the feed reads from its first day (no earlier than
    1981), with `rnl` when that is before 1998 (`sat` begins then), never
    only the last 60 days; with no such record but the units' own CHIRPS
    feeds attached (Rain for each unit: `rnl` from 1981, which the 1991–2020
    MAP period needs), it reads what they read, their product from their
    earliest first day (`fromBoundary.ts unitFeedReads`), so a model started
    from the map, which attaches the units' feeds first, gets a boundary
    record over the same years rather than two months beside them (round 4:
    the 60-day default predated the units' feeds and served no run); with
    neither, `sat` and the last 60 days; the owner can change the product
    and the start date;
  - **Replace** it instead (a choice in the proposal): the feed points at the
    record as a confirmed replacement, backfills the whole record from its
    first day into a stage (`feed_stage`), and swaps it in once complete, as
    [architecture.md § Data feeds](./architecture.md#data-feeds) describes;
    runs keep reading the old values until then. When a catchment CHIRPS feed
    already writes the record (the usual default series), that feed takes
    the boundary's cells (no second feed) and re-reads its own days over them
    from its first one (`replace.area`, 296_feed_area_replace), keeping the
    days a person entered; with another product, or while the record is of
    another version, it replaces the series whole instead. So the boundary's
    rain takes over the default series without comparing two. Not offered
    while a unit's feed or another source writes the record, or when no feed
    writes it and it already holds the product and version the feed would
    write (a new feed would only fill its empty days around a person's);
  - a run whose CHIRPS series spans less of it than another CHIRPS series
    warns, naming both ([model.md § Which CHIRPS series the run
    reads](./model.md#which-chirps-series-the-run-reads-engine--1900-issue-561)).
  - when a feed's series is not the one runs read while the record they
    read has no feed and stops before it (the span check stays quiet, as the
    record still covers the run), Run readiness and the Data rows say so,
    naming both, and link here for **Replace** (issue #670, [data-model.md §
    Which series a run reads](./data-model.md#which-series-a-run-reads)).
- **Reference ET from the boundary.** The same proposal and Apply for the
  daily reference evapotranspiration feed (`agera5_et0`): **Attach a feed**
  → **Source** *AgERA5 daily reference evapotranspiration* → **Area** *The
  catchment boundary, from the map* (`BoundaryRain.svelte` with `source`
  `agera5_et0`, heading **Reference ET from the catchment boundary**), and
  `GET`/`POST /projects/:id/feeds/agera5_et0/from-boundary`
  (`feeds/fromBoundary.ts ET0_BOUNDARY`, one code path with CHIRPS's). The
  cells are cut on our copy's own grid, not CHIRPS's: AgERA5's 0.1° cells,
  centred on x.x5° (`ingest/agera5.py`; NASA POWER's days are regridded onto
  the same cells), over region D1 (`mirror/grid.ts MIRROR_REGION`, 10–41° E,
  8–35.5° S), so each listed centre names the one copy cell that holds it
  (`fromMirrorEt0.ts et0Cell`) and a boundary up to about 10,000 km² fits the
  feed's 100 cells; a boundary reaching outside D1 is refused (409
  `boundary_cells`). The feed writes `evap_et0_mm` (a separate series named
  "Reference ET boundary", "… 2" … beside a record, as for CHIRPS), has no
  daily product (a `product` is refused, 400), and reads from the record's
  first day (1981 at the earliest) or, with no record, the last 365 days.
  Replacing the record runs read is offered only through the catchment
  reference ET feed that writes it, as an area replacement (its own days
  re-read over the boundary's cells); a record no feed writes (an upload)
  has no product version to be replaced by, so it is kept and the
  boundary's series sits beside it. Each unit's parcel stays CHIRPS only
  (a unit's own series is rain, 209_unit_rain_series).
- **The weights** (`backend/src/feeds/boundaryCells.ts`, pure). Each 0.05°
  cell (0.1° for reference ET, `ET0_GRID`) gets *share of the cell inside the boundary × cos(cell-centre
  latitude)*, the weighting `bboxCells` gives a box, so a rectangle gets
  exactly a box's cells and weights. Holes are subtracted and the parts of a
  MultiPolygon add up. The share is computed by **exact clipping**, not
  sampling: each ring is clipped to its rows of cells, then to their cells,
  halving the range each time (`geo/clip.ts eachBand`, so the work grows
  with the vertices times log(cells), not vertices × cells; security.md §
  Map uploads; Sutherland–Hodgman: clipping to a convex cell is exact in
  area even for a concave ring), and the share is the clipped area over the cell's in degrees.
  Exact to floating point, and cheaper than a sampling grid fine enough to
  match it; the degree-space share and the ellipsoidal one differ by under
  1e-4 within a cell. A cell with under 0.1 % of its area inside is left out
  (its weight moves the mean by less than that share of one cell's rain).
- **Limits.** One feed reads at most 100 cells in 25 grid rows (the box's
  limits, now also the limit for listed cells), about 2,500 km² at South
  African latitudes; a larger boundary is refused with its cell count, and
  feeds for parts of it are attached by hand.
- **The engine is unchanged.** The cells only change which CHIRPS values the
  feed averages into its series; runs read the series as before.
- **Local-first.** With `FEED_SOURCE=fixtures` the synthetic CHIRPS and
  CHIRPS-GEFS files cover 20.5–25.4° E, 20.0–34.0° S (the invented 8 × 6 grid
  repeated around it, with no sea), so a feed over the seeded Sandspruit
  boundary fetches offline (`boundaryCells.test.ts`, `fromBoundary.db.test.ts`),
  and so do the feeds Start from the map creates over the synthetic DEM's
  catchment (20.6–20.9° E; `e2e/tests/map-to-report.spec.ts`).

The rain feed's licence (CHIRPS) is in [§ Sources](#sources).

## Rain for each unit

Issue #482 part B: a CHIRPS rain series of its own for every hydrological
unit, averaged over the unit's own polygon, so that each unit's runoff
comes from its own rain (Per unit, the only method from engine 1.109.0)
([model.md §2.4h](./model.md)).

- **Which units.** Land units only: farm nodes with an area above 0 (gauges
  and water users have no land and are never listed). **A unit's polygon**
  (one rule for every per-unit proposal and the reference cell,
  `geo/unitPolygon.ts`, issue #646 F1): the area feature its area was
  accepted from (`node.area_feature_id`, which Start from the map, Divide and
  Use this area set), of either area kind, a farm parcel or an *other* area
  (as Sub-catchments from clicks saves its pieces and Start links them as
  units' boundaries), linked to the unit or not, while it is a polygon; else
  its only linked farm parcel. An *other* area alone (linked, but its area
  not taken) is no unit's outline. Until #646 only farm parcels counted, so
  units started from other areas had no polygon here. A unit with no polygon
  is listed as without one; one with several parcels and none accepted is
  refused until one parcel's area is used for it.
- **The proposal** (`GET /projects/:id/feeds/chirps/from-units`, editor): per
  unit, its parcel, area and cells (latitude, longitude, share inside,
  weight, by `boundaryCells.ts`: exact clipped overlap × cos latitude, as for
  the boundary), its feed if it has one, the days its series holds, and what
  applying would do (create, update, nothing). Then the units without a
  polygon, and the units refused with the reason.
- **Apply** (`POST …/from-units`, owner, as every feed change): one CHIRPS
  daily feed per unit (all listed, or the `nodeIds` given) into
  `rain_chirps_mm`, the series named `CHIRPS v3 (<product>) <unit>` and
  sited at the unit ([data-model.md § Unit rain
  series](./data-model.md#unit-rain-series-209_unit_rain_seriessql)). The
  product is `rnl` (from 1981) unless asked otherwise or the units' feeds
  already read `sat`; the start date is the product's first day. `rnl` is
  the decided product for units (the operator, 2026-10-09, issue #500 item
  3): it covers the whole 1991–2020 MAP period a unit's level is computed
  over, where `sat` starts in 1998, at the cost of a newest day two to
  eight weeks old ([model.md §2.4h *Why `rnl`*](./model.md#reference-gauge-engine--1800-issue-500)).
  A catchment feed still defaults to `sat`. One History entry names
  every unit set up.
- **No splicing.** As for the boundary: a unit's feed takes another product
  only while its series holds no days; after that the unit is refused, saying
  why, and its feed is left alone. New cells (its parcel was redrawn) go to
  an empty feed as an `update`, and to a feed that has fetched as a
  `replace` (296_feed_area_replace): the feed takes the new cells and re-reads
  its whole record over them into its stage, swapped in once complete, so a
  run reads the old record whole until then and never one spliced from two
  areas ([architecture.md § Data feeds](./architecture.md#data-feeds)). A
  start date after the feed's first own day is refused (409
  `series_backfill`). A parcel redrawn to the same cells changes nothing the
  feed averages, so it needs no new cells; but when the feed's mark names
  the outline as it was (another outline hash, another feature, or a mark
  from before the hash whose parcel was edited since; `markStale`), the
  Checks would keep flagging it, so the unit is offered as `mark`: the
  feed's mark alone is rewritten to the parcel as it is now, its cells and
  series untouched (followups F7b). Its progress stays too: `data_feed_stamp`
  compares a feed's config without its `unit` and `boundary` marks
  (358_feed_mark_keeps_progress), so a change to the mark alone isn't
  another place and the next fetch carries on where the last one stopped,
  while any other config change still restarts the feed's progress.
- **Limits.** A unit reads at most 100 cells in 25 rows (one feed's limit), and
  a project has at most 20 feeds, catchment feeds included: a model with more
  units than that needs some units' rain set by hand.
- **Small units.** A unit smaller than a cell still gets every cell it
  touches, by exact overlap (a centroid rule could pick none), and neighbouring
  units share cells, so their raw CHIRPS is nearly the same: the differences
  between units come from each unit's MAP (`node.mapMm`, with its source).
- **Local-first.** With `FEED_SOURCE=fixtures` a unit inside the fixtures'
  cover fetches offline (`fromUnits.db.test.ts`); `runs/unitRain.db.test.ts`
  takes the fetched feeds through a per-unit run and a calibration's fit record.
- **The reference cell** (engine ≥ 1.80.0, issue #500). With a reference
  gauge in Settings (`settings.unitRain.reference`, [model.md §2.4h
  *Reference gauge*](./model.md#reference-gauge-engine--1800-issue-500)),
  a run's input also carries the CHIRPS of the single 0.05° cell holding the
  centre of the reference unit's parcel (`centerOf`, the area centroid; the
  parcel chosen as above), as `rain_chirps_cell_mm@<unit>`. It needs no feed
  of its own: `runs/referenceCell.ts` reads it from the shared CHIRPS cell
  cache, in the CHIRPS v3 product of the unit's own CHIRPS series the run
  reads (the first by name at the unit; `rnl` when it has none, or one that
  isn't v3), never a feed's product on its own (issue #561), as a one-cell
  feed would write it. The unit's feed caches that cell whenever
  the centre lies inside the parcel; a cell nobody has fetched (a concave
  parcel whose centroid falls outside it) gives no series, and the run warns
  that every month's factor is 1. The operator's decision (issue #500 item
  1b) is the cell the reference gauge sits in, with the unit's centre only
  when the gauge has no location; rain gauges have no map point yet, so the
  centre is always used and the run says so (`cellReason:
  'referenceUnitCentre'`; the gauge's own cell is a follow-up,
  [followups.md](./followups.md)).

## Quaternary lookup

Calibration → WR2012 check → **Propose from the map** looks up the quaternary
catchment that contains a point (the boundary's centre, a gauge, or typed
coordinates; `GET /projects/:id/map/quaternary`) and lists its reference
values (code, area, MAP, naturalised MAR, reference period, monthly means,
source) beside what the form holds, each with **Use**. A used value goes into
the form only; **Save** keeps it, with where it was looked up
(`reference.lookup`: the point, the code found there, and the boundary or
gauge the point came from as it stood, a boundary with its outline hash,
or none for typed coordinates), so
the Map's [Checks](#checks) can flag the reference once that feature is
redrawn or moved. The source shown is the dataset's own,
with the quaternary and the point appended. Nothing fills itself, and a
proposal from the synthetic dataset is marked "Synthetic test data … never
use them for a real catchment".

### Quaternary outlines

The Map tab's **Quaternary catchments** layer (#326 A6; `layers=quaternaries`
in the URL) draws the loaded `quaternary_reference` polygons around the
project as dashed outlines (`quaternaryColour`: purple, at least 3:1 on
the basemap and ΔE ≥ 40 from every feature stroke), under the features, and
lists their codes beside the map ([ui.md § Map](./ui.md#map-tabmap)).

- `GET /projects/:id/map/quaternaries?bbox=` (`backend/src/geo/quaternaryLayer.ts`,
  viewer; [api.md § Catchment map](./api.md#catchment-map)) returns the
  codes and outlines whose bounding box meets the bbox, by code, at most
  `QUATERNARY_LAYER_MAX` (100) with `truncated` past it, and refuses a
  bbox over `QUATERNARY_BBOX_MAX_DEG` (5°) a side: real outlines run to
  thousands of vertices. No MAP, MAR or monthly values: proposing those
  stays with the lookup.
- The tab asks for the features' bounds padded by half their size (at least
  0.1°) each way (`mapLayers.ts` `quaternaryBbox`), once per bbox, and draws
  nothing with no features.
- A code is a label on the map only with glyphs; without them the codes are
  in the list, and a click inside a quaternary on the map (where no feature
  is) or on its code in the list draws it heavier.
- The synthetic dataset's outlines say so in the list ("Synthetic test data,
  never real outlines.").

### Quaternary dataset

The lookup reads `quaternary_reference` (152), which the **operator** loads
as the schema owner; the app never writes it.

- **Committed: synthetic only.** `backend/fixtures/geo/quaternaries.synthetic.geojson`
  is six invented 0.25° cells in drainage region **Z** (DWS has none), codes
  `Z01A`–`Z02C`, with invented MAP, MAR and monthly means (the monthly means
  add up to the MAR, the MAR is below the rain on the area), and invented
  MAEs and zones. Every source says "SYNTHETIC". `pnpm import:quaternaries` with no argument loads it
  (`pnpm run setup` does), as dataset `synthetic`. The repo is public: no real
  quaternary values are committed.
- **Seeded example map.** `pnpm seed:examples` gives the Sandspruit example
  an invented map inside those cells (`backend/scripts/examples/map.ts`,
  recorded as the file `sandspruit-map.synthetic.geojson`): a boundary, a
  parcel and a dam per farm linked to its node, two gauges and four streams.
  Parcels are drawn to the model's areas, so the map proposes nothing new
  until someone edits it; `map.test.ts` holds the layout to the model.
- **Real data: the operator's own download.**
  1. Boundaries: the DWS quaternary catchments (the DWS/WR2012 GIS layers;
     their terms in § Sources). Convert the shapefile to GeoJSON in WGS84:
     `ogr2ogr -t_srs EPSG:4326 -f GeoJSON quaternaries.geojson <file>.shp`.
     The loader reads the code from `code`, `QUATERNARY`, `QUATERN`,
     `Quaternary`, `QUAT` or `QCODE`.
  2. Values: the WR2012 tables (WRC; a free registered download). WR2012's
     per-WMA spreadsheets ("WR2012 <Basin> Quat Info WMA nn_*.xls": area,
     evaporation zone, MAE of WR2005 and WR90, MAP, MAR; no monthly flows)
     convert with `scripts/wbt-import/wr2012_quat_info.py` (Python +
     openpyxl, the importer's venv): convert each `.xls` to `.xlsx` with
     LibreOffice (`soffice --headless --convert-to xlsx <file>.xls`), then
     `python scripts/wbt-import/wr2012_quat_info.py <files>.xlsx --out wr2012.csv [--mae wr2005|wr90] [--exclude <file>]`.
     It finds the columns by their header text (one WMA's file is shifted
     by a column), takes the gross area, the MAP of WR2005 where there is
     one, the WR2012 MAR and the MAE picked (WR2005's by default, the newer),
     skips a split quaternary's bracketed part rows, refuses a code with two
     different rows, and refuses **two files for one WMA** (by "WMA nn" in
     the name) unless one is left off the list or `--exclude`d: WMA 17 has a
     "-2" copy, the client's local correction of one quaternary's MAR, which
     is not WR2012 (the operator's decision, 2026-11-03: load the original).
     It prints the `--source` line naming the MAE. Otherwise, transcribe to
     a CSV keyed by code:
     `code,area_km2,map_mm,mar_mm3,oct,nov,dec,jan,feb,mar,apr,may,jun,jul,aug,sep,period_start,period_end`
     (monthly means in Mm³, October first; the period in water years),
     optionally with `mae_mm,evap_zone`: the quaternary's MAE (mean annual
     S-pan evaporation, mm) and WR2012 evaporation zone, both or neither
     (310), shown as context beside [§ WR2012 evaporation by
     quaternary](#wr2012-evaporation-by-quaternary)'s monthly rows. Or put
     the same values on each feature's properties (`areaKm2`, `mapMm`,
     `marMm3`, `monthlyMm3`, `periodStart`, `periodEnd`, `maeMm`, `evapZone`,
     `source`). Any column may be missing, or a cell empty: the value then
     comes from the feature's property, or is none. A load replaces the whole
     dataset, so a value is kept only if this load gives it (the spreadsheets
     give no monthly flows).
  3. `pnpm import:quaternaries quaternaries.geojson --dataset WR2012 --source "WR2012 (WRC 2015), <volume, table>" --values wr2012.csv`.
     A load replaces every row of its dataset in one transaction; features it
     can't take are listed as skipped. Without an area, the polygon's own is
     used.
- **Decision: production may load both (the operator, 2026-11-02).** The
  operator decided that the DWS quaternary outlines and the WR2012 reference
  values may be used in production, on the publishers' published terms
  (roadmap Step 4 D5; followups.md, *Decision: WR2012's licence terms*). What
  those terms say, read 2026-11-02, is quoted in § Sources and
  [legal/map-data-licences.md § 3.3d](./legal/map-data-licences.md#33d-the-dws-quaternary-outlines-and-the-wr2012-values-the-operators-decision-added-2026-11-02):
  DWS's terms put its GIS data in the public domain but supply it "without
  distribution rights" and say it "may not be sold in any form (value added
  or not)"; the WR2012 site publishes no licence, only a disclaimer that
  reserves its authors' copyright. Neither page has a clause that allows
  commercial use in so many words, so this rests on the operator's decision,
  not on an open licence. Nothing real is committed (the repo is public).
- **Production loading**: the database is in a private VPC, so production
  loads run in the migrate Lambda from a file in the private reference
  bucket, through `load-reference.yml` kind `quaternaries` (the `production`
  environment; [deployment.md § Reference datasets](./deployment.md#reference-datasets)).
  `pnpm import:quaternaries <boundaries.geojson> --dataset WR2012 --values
  <values.csv> --out quaternaries.geojson.gz` writes the one file it reads:
  the outlines with their values on each feature. Every row is stored with
  the recorded credit, "Quaternary catchments: Department of Water and Sanitation (DWS). Reference values: WR2012, Water Resources of South Africa 2012 Study (Water Research Commission, 2015).",
  shown with every value the lookup proposes, unless the load gives a source
  of its own (`geo/referenceLoad.ts`, `geo/loadQuaternaries.ts`
  `QUATERNARY_SOURCE`); the Data sources page credits both
  (`/data-sources#dws-quaternaries`, `/data-sources#wrc-water-resources`).

## Gauging stations

Data → Data feeds → **Attach a feed** → source **DWS gauge flow** shows
**Nearest gauging stations** above the station field (issue #326 Part B,
"B-gauge"; `NearestGauges.svelte`, `GET /projects/:id/map/stations`): the
river gauges within 50 km of the catchment's outlet, nearest first, at most
ten, each with its code and name, river, distance, record (first and last
year, and the years it spans; an open record runs to today) and its source.
**Use** fills the station field and moves focus to it; nothing else happens
until the owner presses **Attach feed**, so a station is chosen one at a
time, by a person, with its source in view. The feed records the station
code, which names its source.

- **Where it measures from.** The point is chosen by one rule
  (`backend/src/geo/stations.ts` `outletPoint`), and the panel says which
  applied:
  1. the map gauge linked to the model's **outflow gauge** (the node that
     drains into nothing);
  2. else the **centre** (area centroid) of the catchment boundary. The map
     has no elevations, so its lowest point can't be told; placing the
     outflow gauge on the map (Map tab) makes the proposal measure from the
     outlet itself;
  3. else nothing: the panel asks for the boundary or the outflow gauge on
     the map. The API also takes a point (`?lon=&lat=`) and a radius
     (`?within=`, up to 200 km).
- **Distance** is the great-circle distance on a sphere (haversine, mean
  Earth radius 6 371 km): within about 0.5 % of the ellipsoid, plenty to rank
  stations. A bounding box around the point narrows the table first (an
  index on lat, lon); no PostGIS.
- **River gauges only.** DWS codes carry the station type in their third
  character (`A2H012`: H a river gauge, R a reservoir). The DWS feed reads
  river gauges only (feeds/config.ts `DWS_RIVER_GAUGE`), so reservoirs and
  other types in the list are never proposed.
- **Who sees it.** A viewer's read (the outlet comes from the project's map);
  a farmer gets 403 and a non-member 404. The form itself is the owner's.

### Gauging-station dataset

The proposal reads `gauge_station_reference` (156), which the **operator**
loads as the schema owner; the app never writes it.

- **Committed: synthetic only.** `backend/fixtures/geo/gauge-stations.synthetic.geojson`
  holds six invented stations in drainage region **Z** (DWS has none),
  codes `Z1H001`–`Z1H005` and a reservoir `Z1R001`, round the seeded
  Sandspruit map's outlet (21.31° E, 33.79° S): four river gauges within
  20 km, one about 40 km off. Every source says "SYNTHETIC".
  `pnpm import:gauge-stations` with no argument loads it (`pnpm run setup` does),
  as dataset `synthetic`, and the panel marks it **Sample stations**.
- **Real data: the operator's own download, once its licence allows it**
  (see Sources: blocked today). The DWS station catalogue
  (Hydrological Services → Verified data → Station catalogue) lists each
  station's code, place, river, latitude, longitude, catchment area and the
  dates its record spans. Transcribed to a CSV
  (`code,name,river,lat,lon,catchment_km2,record_start,record_end`, any
  column order, decimal degrees, dates `YYYY-MM-DD`) or a GeoJSON
  FeatureCollection of points (`code`/`station`, `name`, `river`,
  `catchmentKm2`, `recordStart`, `recordEnd`, `source`), it loads with
  `pnpm import:gauge-stations stations.csv --dataset "DWS 2026-10" --source "DWS Hydrological Services station catalogue, <URL>, downloaded <date>"`.
  Several files load as one dataset; a load replaces every row of its
  dataset in one transaction, and stations it can't take are listed as
  skipped. Never commit the real file.
- **Production loading** goes through the reference-dataset path
  ([deployment.md § Reference datasets](./deployment.md#reference-datasets)),
  which refuses the station catalogue while its licence is unconfirmed
  (§ Sources: blocked).

## Dams from the register and the map

Dams → **Proposed from the register and the map** (issue #326 Part B,
"B-dams"; in the picked dam's chart panel once there is a run, else a box
under the dam cards, [ui.md § Dams](./ui.md#dams))
proposes two values for a hydrological unit's dam, each with its source,
from the dam on the map linked to that unit (a polygon first, else a point;
the earliest when there are several):

- **The register of dams, for reference only.** The registered dams within
  **1 km** of the dam's place on the map (a polygon's centroid, or the
  point), nearest first, at most five, each with its register number,
  distance, capacity, wall height, completion year, river and farm, and
  the dataset's source line, marked **Reference only**. Matching is by
  great-circle distance only: names on the register rarely match a farm's
  dam name. A unit's dam is its composite dam, the total of all its farm
  dams, and many farm dams are unregistered, so a registered capacity is
  never written into it (#523 C1, the hydrologist's answer on #90): its
  volume and the area draining to it are the user's to enter. Until
  2026-10-12 **Use** saved a registered capacity as the unit's
  (`POST …/dam-capacity-from-register`, removed); revisions it made keep
  their reasons.
- **Full-supply area, from the dam polygon** (followups.md "Dam polygons →
  the area–volume curve", first half): the polygon's geodesic area
  (`map_feature.area_m2`, [§ Areas](#areas)) as the dam's area when full
  (`damAreaFullM2`), which the run uses for evaporation instead of the
  7.2 · C^0.77 m² estimate (engine ≥ 1.63.0, model.md §2.7a). A point has no area to propose.

**Use** (the area only) asks first, then saves that one value to the model
straight away (`POST …/dam-area-from-map` with the feature; [api.md §
Catchment map](./api.md#catchment-map)), as a model revision whose reason
names the source ("Dam full-supply area of Upper farm from the map: “Upper
dam” (39012 m², computed from its polygon)"), so History and the run
comparison show where it came from. The server re-derives the value: a dam
point, a dam linked to another unit, or a unit with no dam capacity is
refused. While the model has unsaved
changes, Use waits. Viewers see the proposals but not Use.

### The register of dams

`dam_register_reference` (157) is global reference data, like the quaternary
dataset: the **operator** loads it as the schema owner and the app only
reads it.

- **Committed: synthetic only.** `backend/fixtures/geo/dam-register.synthetic.json`
  is eight invented dams with register numbers in region **Z**
  (`Z100/01`–`Z100/08`), most within a few hundred metres of the seeded
  Sandspruit dams (Bosrand's 1.5 km off, so never proposed) and one beside
  the e2e and DB tests' dam. Every source says "SYNTHETIC".
  `pnpm import:dam-register` with no argument loads it (`pnpm run setup` does),
  as dataset `synthetic`, and every proposal from it carries a "Synthetic
  test data" warning.
- **Real data: the operator's own download, once the licence allows it**
  (§ Sources: blocked today). The list (XLS) has the capacities in
  thousands of m³ but no coordinates; the Google Earth overlay (KMZ) has the
  positions. Save the list as CSV, unzip the KMZ to its `doc.kml`, and
  `pnpm import:dam-register list.csv doc.kml --dataset DSO-2025-07 --source "DWS Dam Safety Office, List of Registered Dams, July 2025"`.
  The loader joins them by register number ("No of dam" / `No_of_dam`),
  converts the capacity to m³, takes a year from "Completion date", and
  lists every dam it skipped (no position, no name). The CSV's numbers may
  use a decimal comma (a South African export) or a decimal point: spaces
  are dropped, and the file's mark is read from its unambiguous cells
  (`12,5` or `1.234,5` a comma; `12.5`, `1,234.5` or `1,234,567` a point),
  which settles a `1,234` (a thousand and more, or one and a bit). When no
  other number says which, or the file writes both marks, such a value is
  left out and listed, never guessed (issue #886, `loadDamRegister.ts`
  `decimalMarkOf`). A load replaces every
  row of its dataset in one transaction. Production loading goes through
  the reference-dataset path, which refuses the register while its licence
  is unconfirmed ([deployment.md § Reference datasets](./deployment.md#reference-datasets)).

### Waterbodies

`waterbody_reference` (261) holds Digital Earth Africa's Waterbodies
polygons, which the dam observations match each traced dam against
(issue #604 R5; [architecture.md § Dam observations](./architecture.md#dam-observations),
[data-model.md § Dam observations](./data-model.md#dam-observations-261_dam_observationsql)).
Global reference data like the register of dams: the **operator** loads it
as the schema owner, and only the worker reads it (no route, no map layer).

- **Committed: synthetic only.** `backend/fixtures/waterbodies/waterbodies.synthetic.geojson`
  is seven invented waterbodies drawn from the seeded Sandspruit dams
  (`backend/scripts/waterbodies-fixture.ts`): most a little inside their
  dam's outline (they match), Grootdraai's three dam-widths long (merged),
  and none at Klipdrift (no waterbody). Each uid is the geohash of its
  invented outline's centre, each carries an invented `wb_id` (from
  900001), and `backend/fixtures/waterbodies/series/<wb_id>.csv` holds an
  invented wet-area series for each in the Waterbodies API's layout, to
  2026-10-11. `pnpm import:waterbodies` with no argument loads it
  (`pnpm run setup` does), as dataset `synthetic`; `pnpm gen:waterbodies-fixture`
  rewrites it.
- **Real data: the operator's own clip** of the v0.0.3 historical extent
  (CC BY 4.0, § Sources). DE Africa publishes it for the whole continent
  only (`waterbodies/v0.0.3/historical_extent/waterbodies.gpkg`, about
  900 MB, anonymous), so cut it to the region first, D1's box
  (10–41° E, 35.5–8° S) or the client's catchments, with GDAL:

  ```bash
  curl -O https://deafrica-services.s3.af-south-1.amazonaws.com/waterbodies/v0.0.3/historical_extent/waterbodies.gpkg
  ogr2ogr -f GeoJSON -t_srs EPSG:4326 -spat 10 -35.5 41 -8 -spat_srs EPSG:4326 \
    -select uid -lco COORDINATE_PRECISION=6 waterbodies-d1.geojson waterbodies.gpkg
  pnpm import:waterbodies waterbodies-d1.geojson --dataset waterbodies-v0.0.3 [--bbox w,s,e,n]
  ```

  (`ogrinfo -so waterbodies.gpkg` lists the layer and its fields first:
  `uid`, `wb_id`, `area_m2`, `length_m`, `perim_m`; the loader reads the id
  from `uid` or `UID`. The `wb_id` the series need isn't loaded: the
  fetcher asks DE Africa's WFS for it, below.) D1 holds tens of thousands of
  waterbodies, so `--bbox` the client's area for a smaller table; a dam
  outside it simply matches nothing. The loader checks each polygon as an
  upload is checked (geo/geojson.ts, § Uploads), skips and lists what it can't take,
  and replaces its dataset in one transaction; a reload makes the worker
  match every dam again. The polygons are traced from 30 m pixels, so an
  island often touches the shore, or another island, at a pixel's corner:
  valid (OGC, GEOS), and taken. Until 2026-10-30 the check refused any
  touch, which skipped 218 of 15,442 polygons in a Western Cape clip, so
  reload a clip loaded before then. What is still skipped should be
  invalid to GEOS too (`ogr2ogr -makevalid` can repair it first). In production the same file goes through
  `load-reference.yml` (kind `waterbodies`,
  [deployment.md § Dam observations](./deployment.md#dam-observations)).
- **The series are read per uid**, not loaded here: for each matched dam
  the fetcher's Waterbodies pass asks DE Africa's GeoServer WFS for the
  uid's `wb_id` (once, kept in its status) and then their Waterbodies API,
  `api.digitalearth.africa/waterbodies/waterbody/<wb_id>/observations/csv`,
  current within about a week. Polygons and series are both v0.0.3, so the
  uids agree; a uid the WFS doesn't know (polygons of another version) or
  the API answers 404 for is recorded as failed in the pass's status and
  asked again a day later
  ([data-sources.md](./data-sources.md#deafrica-waterbodies-series)).

## Delineation

**Delineate** in the Map's header (editors, only when the server has a DEM;
issue #326 B-delineate, #342 map item 4) proposes the catchment that drains
to a point on a river. The design, the method and its accuracy are in
[design/delineation.md](./design/delineation.md); the screen in
[ui.md § Map](./ui.md#map-tabmap), the API in
[api.md § Delineation](./api.md#delineation).

- **Where you click.** A **terrain channel** (the solid red lines, orange-red in dark, named in the key; [§ The
  elevation model's channels](#the-elevation-models-channels)) at the
  catchment's outlet, or just below a dam wall (the draw bar's point; or
  **Enter coordinates**; editing them clears the last attempt's error and
  channel offer, which answered the old point, issue #938). The server puts the point on the nearest cell
  within 150 m that has at least `minKm2` draining through it (`place.ts`,
  issue #472), measured from the exact click to each cell's centre, the
  larger area winning a tie. `minKm2` is the least area of the channels
  the map drew at the zoom of the click ([§ The elevation model's
  channels](#the-elevation-models-channels): 1 km² below zoom 13, 0.5 at
  13, 0.25 at 14, 0.1 km² from 15), sent with the click, so it lands on a
  line the editor could see; the server holds it to 0.1–1 km², and without
  it (Enter coordinates typed with no click, an older client) it is 1 km²
  (`delineate-14`; 1 km² always in `delineate-13`). Nearest, not most-drained: a click on a
  tributary beside the main river stays on the tributary. With no terrain
  channel within 150 m the click is refused (`off_channel`): "No terrain
  channel runs within 150 m of that point. Zoom in until the terrain
  channels show (they're in the map's key), and click on one: they are the elevation
  model's rivers, which the outline follows. Zoom in further to see
  smaller channels." A click on a cell with no elevation data (a hole in
  a tile, or no tile) is refused `no_data` instead: "The elevation model
  has no data at that point." (issue #905). The mapped river network
  (HydroRIVERS, the basemap's waterways) never moves or chooses the
  outlet: the elevation model's rivers often run hundreds of metres from
  the mapped lines, and the outline follows the elevation model's
  (the operator's decision, issue #472). Issue #374's rules that matched the
  click to a nearby reach's area, asked which river at a confluence and
  put the outlet at the elevation model's junction (`delineate-2` to
  `delineate-11`, measured in
  [design/delineation-snapping.md](./design/delineation-snapping.md)) were
  retired in `delineate-13`.
  One check stays, from the elevation model alone: when a channel with 100×
  the placed cell's upstream area runs within 1 km, the sheet says so
  instead of proposing ("A much larger terrain channel runs 504 m north of
  your point: … against 2.06 km² on the terrain channel nearest your
  point. Use that channel, or keep your point if you meant the small
  one.") with **Use that channel** and **Keep my point**; it never moves
  the point by itself. The channel's area is what drains through it inside
  the routed window: when its catchment runs past the window the sheet
  says "at least … and more from beyond", and quotes the nearby mapped
  river reach's own area when it is at least that, for the wording only
  ("(the mapped river here, reach 7 of HydroRIVERS, drains 340 724 km²)";
  the hydrologist's review, finding 10: "about 619 km²" was said of the
  Orange, which carries 340 724). **Use that channel** on such a river
  usually runs past the request's window too, so it goes to the background
  worker like any large catchment (below); on a main stem the worker
  refuses it as too large, pointing at Sub-catchments. The sheet says how
  far the point moved.
- **What it does.** On the API, never in the engine: reads the DEM around
  the point (a 1 024-cell window, about 34 km, centred on it, grown to
  2 048 and 3 072 cells while the catchment reaches its edge; each larger
  window is placed over the catchment the last one cut, keeping 1 km and
  two cells around the point for the placement and its larger-channel
  check, so it reaches up to about 95 km from the outlet in the direction
  the catchment runs), fills depressions (Priority-Flood+ε), routes flow with
  D8, collects every cell upstream of the outlet and outlines them as one
  polygon, simplified to about a cell. A catchment reaching the edge of the
  DEM's data (a missing tile) is refused rather than cut off; so is a
  point outside the DEM, one with no terrain channel within 150 m, or
  one almost nothing drains to. Since `delineate-6` the land beside missing data is
  the data's edge, not a sink every cell beside it drained into, which
  had hidden such catchments (issue #390). A request that reads a box rather
  than one point (Start or Divide from a boundary, Sub-catchments from
  clicks, a DEM rivers tile) takes the DEM's tile side from any tile in that
  box, the one under its centre first (`tileInBox`, `delineate.ts`): a centre
  in a hole of the data (an extract without its ocean tiles, say) is no
  reason to refuse when the data round it is fine, and only a box holding no
  tile at all is refused as no data (issue #874; the DEM grid since #862).
  Delineate, a fixed outlet and Trace a dam still read the tile under their
  point, which must have data.
  A catchment past the largest window is refused as too large: "Click
  further upstream for a smaller catchment, divide the river with
  Sub-catchments, one per click …", or, when the nearby river reach drains
  more than the routed square can hold (a main stem, which has no outlet
  further upstream that helps), "The river here drains about 340 724 km²
  (its mapped reach) … Divide it with Sub-catchments, one per click"
  (the hydrologist's review, finding 11).
- **A large catchment** (still at the edge of the request's largest window,
  about 100 km, or past its 20 s) goes to the **background worker** instead
  (`requests.ts`, the `delineate` job, `191_delineation_request`): the same
  code with larger windows (4 096 and 6 144 cells, up to about 200 km) from
  the one after where the request stopped, within the worker's 300 s. The
  sheet says it is queued, then how far it is, asks every 2 s, and shows
  the proposal (or the refusal) as the request would have; a reloaded Map
  picks it up. Closed while the worker has it, the Map asks for it instead
  (every 2 s while the sheet stays closed) and, once it is done, says what
  came of it in its notice, a live region: the proposal is waiting (**Review
  it**), or the refusal or failure with **Delineate again**, either link
  opening the sheet (`delineation.ts` `backgroundOutcome`, issue #938);
  reopened from it, the sheet shows the refusal as the request would have,
  a much larger channel's **Use that channel** offer included
  (`outcomeShown`; only from that link, not an older proposal's Review it). The sheet hands the Map what it left waiting, so
  closing it asks the server nothing. **A large catchment, over about 100 km across: work it out
  in the background** sends a point straight there. One per editor at a
  time: a new click in the same catchment replaces a waiting one, and one
  running, or waiting in another catchment, is refused (429). Locally the
  worker runs only with `pnpm dev:full` (or `pnpm dev:jobs:tick` once);
  under plain `pnpm dev` the sheet waits. Still at the edge at 6 144 cells
  is refused, never cut off. Start from the map and Divide hand a plan too
  large for the request to the same job and share the one-per-editor slot
  ([§ Start from the map](#start-from-the-map), #646 item 3).
- **The proposal** is drawn dashed in teal over the features, with its
  outlet, until it is decided; the sheet lists its area, the snap distance,
  the cells, what drains into pans and the effective area (below), the
  dataset (with its fingerprint) and the method, and the caveats. When the
  proposal's outlet lies inside the project's catchment boundary, a unit was
  most likely meant (the operator drew units one catchment at a time and the
  second replaced the first, 2026-11-06): the sheet says "Adding a
  hydrological unit?", that this is the whole catchment above the point (every
  unit upstream included) and that accepting it as the boundary replaces the
  named one with its area, and offers **Use Sub-catchments instead**, which
  closes the sheet and turns on Sub-catchments, one per click, the proposal
  left waiting (`unitHint.ts` `unitInsideBoundary`). **Accept as the catchment boundary** (replacing the current one
  only with **Replace the current boundary** ticked; the server refuses
  otherwise), **Accept as an area** (an *other* polygon, e.g. a dam's
  upstream area, which can then be linked to a unit and Used), or
  **Reject**. A new point replaces an open proposal. Every proposal is kept
  with its decision (the last 50 superseded or rejected per project; the
  accepted ones all), and audited. The elevation model's channels stay
  drawn behind it, dimmed, until it is decided (below).
- **What follows the terrain.** The outline follows the elevation model
  alone: the land that drains to the point along its own channels, and the
  point itself goes on one of those channels. Mapped rivers (HydroRIVERS,
  the basemap's waterways) neither place the point nor shape the outline
  (since `delineate-13`, issue #472; before it a click near a loaded reach
  was moved onto the channel matching the reach's area). The bar and the
  Key say so in words.
- **After accepting a boundary.** It is a map feature only: the model's
  units, areas and order don't change. The toast and the boundary's card
  say so and offer the step that does: **Divide the model** (a model with
  nodes, below) or **Start from the map** (an empty model), each a sheet of
  proposed values to tick.
- **Pans** (delineate-9; [design/delineation.md § Pans](./design/delineation.md#pans),
  the research in [design/pans-research.md](./design/pans-research.md)).
  The fill routes every closed depression to the outlet, so in pan veld the
  catchment is the gross one. The sheet's **Into pans** says how much of it
  drains into a pan (a closed depression at least 1 m deep, 0.1 km² in
  floor and holding at least 100 mm of its own catchment's runoff), what
  share that is, and what the largest holds; **Effective area** is the
  catchment less it, if the pans contribute nothing (WR2012's endoreic
  areas). Neither changes the polygon or its area: the figure is stored
  with the proposal, and an accepted one's feature keeps it, so **Use**
  offers the effective area ([§ Pans and the effective area](#pans-and-the-effective-area)). *None found* means it
  looked and found none; a proposal from before delineate-9 says nothing.
  A dam drawn down below its spillway holds too little over its catchment
  to count, and the depression at the clicked point (a dam's basin behind
  the wall) never counts. A large dam low in a small catchment can hold
  enough; since delineate-12 a depression a river-network reach that
  reaches the sea (or the catchment's own drawn river) flows out of over a
  wall, or that a dam of the register or the map holds, is listed as
  **Storage on a river** and not counted ([§ River network
  dataset](#river-network-dataset): it needs the network's `ENDORHEIC`).
- **The DEM** (`DEM_URL`, backend env): empty (the committed default) turns
  delineation off; the Map shows no Delineate. Locally, after
  `pnpm dev:tiles:terrain` (§ Relief), put
  `DEM_URL=http://localhost:9002/tiles/terrain.pmtiles` in
  `backend/.env.development.local`; or
  `DEM_URL=fixtures/dem/synthetic-dem.pmtiles` (from `backend/`) for the
  committed synthetic DEM, invented terrain around 20.74° E, 33.54° S (the
  tests and e2e use it). Any PMTiles of Terrarium-encoded tiles works: WebP
  (lossless only) or PNG. `DEM_LABEL` names it on the proposals.
  Production: `delineation_dem = true` in the tfvars sets
  `DEM_URL=s3://<tiles bucket>/tiles/terrain.pmtiles` on the API and the
  worker and lets both roles read that one key, read through the VPC's S3
  interface endpoint ([deployment.md § Map tiles](./deployment.md#map-tiles)),
  and gives the worker at least 2 048 MB; off by default.
- **Limits.** 30 delineations per project per hour (429 beyond); each takes
  one to a few seconds (measured on the real DEM: 0.5–4 s, up to about
  460 MB at the largest window) and stops before 20 s, under the API's
  30 s timeout. On the worker a 6 144-cell window takes about 11–15 s on a
  laptop and peaks at about 1.1 GB (the real DEM, the pans' copy of the
  elevations included; design/delineation.md § Where it runs), and a job
  stops before 150 s.
- **Attribution.** A delineated polygon is adapted Copernicus data, so the
  sheet carries the licence's Art. 6(b) notice when the DEM is the GLO-30
  one; the accepted feature's description names the dataset.

## The elevation model's channels

While **Delineate** or **Sub-catchments** is on, or the **DEM rivers** layer
is (on by default for an editor, `layers=-channels` off, below), the Map draws the DEM's own
channels in solid red, wider for a larger area (issue #374;
`delineation/channels.ts`, `channelRoutes.ts`, the Map's
`channelLayer.svelte.ts`). River lines sit hundreds of metres off the
channel the DEM routes along ([design/delineation-snapping.md](./design/delineation-snapping.md)),
so these are the lines to click: a click goes on the nearest one within
150 m, and a click with none that near is refused (`place.ts`; every cell
the lines drawn at the click's zoom pass through is one the click can go
on: the click sends that zoom's threshold, `minKm2`).

- **Smaller channels as you zoom in.** The tiles carry every channel down
  to 0.1 km² (`CHANNEL_FLOOR_KM2`, `place.ts`), each line with its area,
  and the layer draws only those its zoom shows (`mapStyle.ts`
  `channelMinKm2AtZoom`, the layer's filter a step on the zoom, which
  MapLibre evaluates at each tile's whole zoom):

  | Zoom | Channels drawn |
  | --- | --- |
  | below 13 | 1 km² or more |
  | 13 | 0.5 km² or more |
  | 14 | 0.25 km² or more |
  | 15 and closer | 0.1 km² or more |

  So the headwaters the basemap's OpenStreetMap streams reach (they go much
  further up than the 1 km² channels did, so small hydrological units
  couldn't be picked) have a terrain channel to click once zoomed in. The
  lines also widen with the zoom, like the basemap's waterways (0.5–2.5 px
  at zoom 10 to 1.5–5 px from 16, wider for a larger area at every zoom).
  Below about 0.25 km² a delineated outline is only a few hundred cells
  (a 0.1 km² catchment is about 100 cells of 32 m), so its shape and area
  are coarse, and on flat ground the DEM can draw spurious parallel
  channels where the fill's ε slope, not the terrain, decides the route:
  check a small catchment against the relief and the basemap before using it.
  Measured per 0.2° tile on the relief DEM (Mapterhorn, about 32 m cells):

  | Least area | Channel per km² | Lines | Size (gzip) | Time |
  | --- | --- | --- | --- | --- |
  | 1 km² | 0.66–0.82 km | 200–250 | 12–16 KB | 0.7–1.1 s |
  | 0.25 km² | 1.3–1.5 km | 800–970 | 25–32 KB | about the same |
  | 0.1 km² (the tiles) | 1.9–2.3 km | 1 900–2 500 | 42–56 KB | about the same |

  The routing dominates the time, so going down to 0.1 km² costs a tile
  three to four times the bytes and almost no CPU.

- **How.** The map's view is cut into fixed 0.2° tiles; each is routed in a
  1 024-cell window centred on it (Delineate's first window, about 6 km of
  margin) with the same fill, D8 and accumulation as Delineate, and every
  cell with at least 0.1 km² draining through it is traced into lines from
  each stream head or confluence down to the next confluence, carrying the
  area at its lower end (window-local: a river entering from beyond the
  window carries less than it drains). A tile keeps the steps that start
  inside it, so tiles meet without overlapping. Simplified by half a cell.
  No channel is drawn on the sea (a cell at 0 m or below, read before the
  fill, `withSea`): the DEM holds the ocean as a flat at 0 m, which the
  fill tilts by ε and D8 then followed in long straight lines out to the
  window's edge, striping the sea off every coast. A river's line now ends
  at the coast; the routing and the areas are unchanged.
- **Precomputed** (`delineation/channelArchive.ts`,
  `backend/scripts/channels-build.ts`, the Map's `channelArchive.ts`). The
  same tiles, built once per DEM by the same `channelTile` with the same
  window and threshold (0.1 km²), into one PMTiles archive, `channels.pmtiles`, that
  the tiles bucket serves beside the relief (`/tiles/channels.pmtiles`;
  locally MinIO's `tiles` bucket). Each entry is one tile's answer as the
  route gives it (its lines, their areas, the DEM's label and fingerprint),
  gzip JSON, at zoom 11 as x = i + 1 024, y = j + 1 024 (tile type 0,
  "other": a key-value store MapLibre never reads, so no vector-tile
  encoder, no new dependency and no quantising of the lines a click snaps
  to; the browser reads it with the `pmtiles` package the basemap already
  loads, one byte range per tile). With `PUBLIC_CHANNELS_URL` set the layer
  reads each tile from it first and asks the route only for a tile it lacks
  (outside the region it was built for), for every tile if it can't be read
  or isn't a channels archive of the current format
  (`water-management-channels/2` since the lines go down to 0.1 km²; a `/1`
  archive, built at 1 km², is refused, so rebuild it), and for every tile if its DEM fingerprint
  isn't the one the server's delineation check reports, so a file left from
  an older DEM never draws channels a click wouldn't snap to. Unset (the
  default, CI and e2e), everything is as before. A tile from the file costs
  no CPU and no account's hourly pool. `channelArchive.test.ts` (backend)
  checks every tile of the synthetic DEM's archive equals `channelTile`'s
  answer and that the committed `backend/fixtures/channels/` archive is what
  the builder writes today (`pnpm gen:channels-fixture` after changing the
  channels' code or the synthetic terrain); `channels.db.test.ts` that the
  route answers a tile exactly as the archive holds it; the frontend's
  `channelArchive.test.ts` reads that archive through the `pmtiles` reader
  and checks each fallback. Locally `pnpm dev:tiles:channels` builds it
  (from the cached relief DEM over `CHANNELS_BBOX`, default the Western
  Cape, else from the synthetic DEM) and uploads it to MinIO, and `pnpm
  dev:tiles:up` then sets `PUBLIC_CHANNELS_URL`; the DEM must be the one the
  backend's `DEM_URL` names, or every tile falls back. At 0.1 km² a tile is
  about 0.7–1.1 s and 42–56 KB (gzip) on the relief DEM (the table above),
  so the Western Cape (~800 tiles) builds in about 10–15 minutes into about
  30–40 MB, and all of South Africa (~5 500) in about 1–1.5 hours into about
  250 MB: estimated from the measured tiles, not a full build (at 1 km² they
  were about 10–12 MB and 80 MB). Production: deployment.md § Map tiles.
- **When.** While one of the two tools is on, while a delineated
  proposal waits for a decision (dimmed then, so the outline reads first
  and can be checked against the channels it follows; they go once it is
  accepted or rejected), or while the DEM rivers layer is on, and only for
  a view at most 0.35° a side (3 × 3 tiles); wider, a line over the map
  says to zoom in while a tool needs them, and the Layers panel says "Zoom
  in to about 35 km across to draw the DEM rivers." while the layer does
  (tiles already fetched stay drawn). Tiles are fetched one at a time and
  kept for the session; the server keeps the last 128 in memory per
  instance, keyed by the DEM's fingerprint and the 0.1 km² floor (so a
  change of the floor never serves a tile cut at another).
- **The DEM rivers layer** (`layers=channels`, confirmed by the client's
  hydrologist 2026-11-02; `mapLayers.ts` `demRiversOffered`,
  `channelsWanted`). A toggle in the Layers panel right after HydroRIVERS'
  (labelled **Rivers (HydroRIVERS)** since, its stored id still `rivers`,
  so saved and shared views keep working), so the two read as a pair: the
  rivers delineation follows, worked out from the elevation model, and the
  mapped rivers for reference. Ticked, the channels draw whenever the view
  is small enough, with no tool on; Delineate and Sub-catchments draw them
  as before whether it is on or not. Offered to an editor once their
  delineation check finds an elevation model (the channels route is an
  editor's); without `DEM_URL` (the local default) or for a viewer it isn't
  offered, as the DEM grid and the relief aren't. Kept in the URL with the
  other layers.
- **On by default** (`mapLayers.ts` `DEFAULT_LAYERS`), wherever it is
  offered: an editor delineating sees the rivers a click goes to without
  looking for the toggle. Off is written into the URL as `-channels` in
  `layers=`; turned on again from the toggle it is written as `channels`,
  so Back undoes either toggle, and a view saved or shared as
  `layers=channels` before the default still means on. With no `layers=`
  (or one that doesn't name it) it is on. The Layers button counts it among
  the layers on only where it is offered; the panel's live region says
  "DEM rivers drawn." only once its toggle turned it on (`layerAsked`), so
  a page that opens with it on by default announces nothing of it.
- **Requests while panning.** The layer asks nothing new for a view it has
  already drawn: a tile is fetched once a session, the map reports its view
  only at the end of a move (`moveend`), and each new view replaces the
  queue of tiles still to fetch, so the views a pan or zoom passes through
  cost at most the one tile already out (`channelLayer.svelte.test.ts`). No
  extra debounce: that already is one. Panning hard over new ground is a few
  tiles a view, about 30 in a busy 5 minutes, well under the WAF's
  `waf_dem_rate_limit_per_ip` (300 per 5 minutes, infra/waf.tf), which
  counts this route with the other DEM routes.
- **Cost and caps.** A tile it computes (not one it has: a cached tile is
  free) is a few seconds of CPU at most, and counts against the account's
  elevation-model cap in the channel tiles' **own pool** (migration 307,
  `attempt.ts` `CHANNEL_ATTEMPTS`): 150 an hour and 2 at once, apart from
  delineation's 60 an hour and 2 at once (delineate, start, divide, the
  sub-catchments from clicks; security.md § Map uploads). Neither pool
  touches the other, so the DEM rivers layer left on while exploring new
  ground can never refuse the delineation the editor runs next. 150 is
  sized from the measurement above: about 30 new tiles in a busy 5 minutes
  of panning, a few dozen to a hundred in an hour of real exploring, while
  bounding one account at a few CPU-minutes an hour; the WAF stays the outer
  bound per address. Past it the server answers 429 with
  `details.reason: 'channels_hourly'`; the Layers panel says "DEM rivers
  paused for this hour; delineation still works." (a note, not an error),
  the tiles already drawn stay, and the layer asks nothing more for 5
  minutes (`channelLayer.svelte.ts` `CHANNELS_PAUSE_MS`), then tries again
  with the next view. Delineate's own channels come from the same pool, so
  while it is spent the pill over the map says "New terrain channels are
  paused for this hour; delineation still works." and a click still
  delineates (the server places it on its own channels). With the
  precomputed file (above) none of this applies to the tiles it holds: they
  cost a byte range each, so neither the CPU nor the pool is touched.
- **What says so.** On screen they are the **terrain channels** (the words
  the operator understood, 2026-10-03; "red" was wrong in the dark theme,
  where they are orange-red). Delineate's bar and the Sub-catchments panel
  say "Click a terrain channel …" and what the result follows, then name
  both kinds of line with their swatches: **Terrain channels**: where your
  click goes; the outline follows these (the DEM rivers layer's lines), and, with the River network layer
  on, **River network**: mapped rivers, for reference only; they can sit off
  the terrain channels. The Key's Lines lead with the same two entries while
  the channels are drawn (the Key is the side column's Key tab beside the
  map, so the bar's lines and the Key's sit side by side without covering the
  map). A pill over the map's top appears only when there
  is something to say: "Drawing the terrain channels…", "Zoom in to see …",
  that there is no map to draw them on, or why they couldn't be drawn. Measured on the GLO-30 tile at Upington
  at 1 km² (before the tiles went down to 0.1 km²): 309 lines, about 1 km of
  channel per km², 86 KB, 0.4 s.

## Search

A search box sits over the map's top edge, between the tools and the zoom
buttons, once the map is drawn, so it costs the map no height (a row above
the map until 2026-10-12; docs/ui.md § Map has the layout) (issue #523 C5, from the hydrologist's answer to #90 Q23, which reverses
#326 D-C3; `MapSearch.svelte`, `GET /projects/:id/map/search?q=`): for
finding the area before drawing, delineating or **Start the model from the
map**. **Find** (or Enter) asks our own backend, never a third-party
geocoder, so what is typed leaves the app for no one.

- **What it searches, in this order** (`backend/src/geo/gazetteer.ts`
  `searchMap`): the map's own layers first, then the gazetteer.
  1. gauging stations, by code or name (`gauge_station_reference`,
     [§ Gauging stations](#gauging-stations)), at most 5;
  2. the register of dams, by register number or name
     (`dam_register_reference`, [§ The register of dams](#the-register-of-dams)), at most 5;
  3. quaternary catchments, by code (`quaternary_reference`), at most 5;
  4. places from the gazetteer: towns, farms, rivers, pans, peaks and areas
     (`gazetteer_reference`, 225, [§ Gazetteer](#gazetteer)), at most 10.
  The project's own features aren't searched: the feature list beside the
  map already holds them.
- **The match rule.** Every word typed starts some word of the name, in any
  order (case, accents and punctuation ignored: "morester" finds Môrester,
  "sandlaagte oos" Sandlaagte-Oos, "klein vaal" Klein Vaalbank Dam; "aalbank"
  finds nothing). A code matches from its start, spaces ignored ("z1h 00"
  finds Z1H001…, "A21" the quaternaries A21A…). A place also matches by any
  one of its alternate names (237, § Gazetteer): another spelling or an old
  name, each compared on its own, so "Tsabong" (the basemap's spelling)
  finds GeoNames' Tshabong, "Pietersburg" Polokwane, "Nelspruit" Mbombela and
  "Port Elizabeth" Gqeberha; the words must all start words of one name, not
  some of one alternate and some of another. Within each group the whole name
  comes first, then names that start with what was typed, then the rest; a
  place counts the closer of its name and its alternate names. A group with
  more matches than it lists says so ("type more to narrow it").
- **Which place comes first** (`PLACE_ORDER` in `geo/gazetteer.ts`, 237).
  The question is which place the user means, and that is the one the
  basemap labels, which is the larger one. Among places of the same
  closeness:
  1. towns before farms before rivers and water before the rest;
  2. a national capital (GeoNames' PPLC, PPLG), then a first-order seat
     (PPLA: a South African province's capital, a Botswana district's);
  3. the larger population (GeoNames'; 0, unknown, last);
  4. a lower seat of government (PPLA2, PPLA3, PPLA4) before a plain place;
  5. South Africa's before a neighbour's, only as a tiebreak;
  6. a match by the name before one by an alternate name; then by name.

  Until 237 South Africa's came first right after the kind, then the seat.
  On GeoNames' dumps of 2026-10-13, 1 587 town names are shared by two or
  more places, and in 102 of them that order listed first a hamlet with no
  recorded population. The cases, on the real data:
  - **Windhoek**: Namibia's capital (PPLC, 386 219) was listed after a
    Limpopo hamlet and a Western Cape section of a town of its name (no
    population); now first. Lesotho's capital Maseru (359 753) was the same.
  - **Kanye**: Botswana's Kanye is a district seat (PPLA) of 48 028, the
    town the basemap labels; the Eastern Cape's is a hamlet with no recorded
    population, which the old order put first. Now Botswana's comes first and
    the hamlet second: both are listed, each with where it is.
  - **Kuruman**: the Northern Cape seat (PPLA2, 9 093) before the Free State
    hamlet (PPL, none), as before, now on population and seat alike; the
    Kuruman River and the Kuruman Hills follow, found by their "Kuruman"
    alternate name.
  - **Malmesbury**: the Western Cape town (PPLA3, 43 009) before the four
    Limpopo farms of its name, by kind, as before.
  - Inside South Africa the old order had the same fault: Wellington (55 543)
    and Stilfontein (93 110) came after a hamlet of their name.

  GeoNames gives a population for under one place in ten, but for every
  capital and first-order seat (38 of 38) and 179 of the 209 lower seats; the
  seat tiers settle the rest, and South Africa's still wins a true tie (two
  hamlets, neither with a population).
- **No place names loaded.** The answer's `placesLoaded` is false while
  `gazetteer_reference` is empty, and an empty answer then says so ("No town,
  farm or river names are loaded on this site yet…") instead of suggesting a
  town. Production's gazetteer is empty until the operator loads GeoNames
  (§ Gazetteer, Production loading); until then no town is found
  (Malmesbury, Kuruman: ad hoc testing, 2026-10-13).
- **Not the basemap's labels.** The towns the basemap draws come from
  OpenStreetMap, inside the PMTiles. The search doesn't read them: a server
  search would decode vector tiles across the country per query (or extract
  their names into a table once, which is a derived database under the ODbL,
  share-alike, § Sources), and a browser search over the tiles in view finds
  only what is already on screen. GeoNames' ZA dump holds the towns the
  basemap labels in South Africa (checked: Malmesbury, Kuruman, Vryburg;
  about 96 000 places kept), under CC BY 4.0, and its neighbours' dumps the
  towns it labels over the border (checked on the dumps of 2026-10-13:
  Kanye, Lobatse, Tshabong and Gaborone in Botswana, Maseru, Mbabane, Maputo,
  Keetmanshoop and Zimbabwe's Beitbridge; § Gazetteer). Where the basemap's
  spelling is only among GeoNames' alternate names (OSM's "Tsabong",
  GeoNames' Tshabong), the alternate names find it (237).
- **Moving the view.** One match moves the map to it at once; several are
  listed, each a button with what and where ("Gauging station Z1H002 ·
  Wilgerivier", "Farm · Western Cape"; a place over the border is named with
  its country, "Lobatse, Botswana", and no province, since its admin1 code is
  its own country's; a place found by an alternate name is listed by its
  name with the one matched, "Tshabong (also Tsabong), Botswana",
  "Polokwane (also Pietersburg)", `mapSearch.ts` `hitName`), and picking one moves the map and
  closes the list (Escape closes it too, and so does emptying the box, its
  clear button × included, issue #938); either way the focus goes back to
  the search box. A quaternary is framed whole; a
  point is centred, at zoom 14 for a gauge or dam and 13 for a place. The
  map's centre is then the match, so a Delineate or a placed point from the
  keyboard (Enter at the crosshair) lands on it. Nothing is drawn or saved:
  the view moves.
- **Credits.** Whenever the answer holds places, listed or a single one
  picked at once, their credit shows under the box ("Place names: GeoNames
  (geonames.org), CC BY 4.0", linking to the Data sources page's
  `#geonames`), and stays after a pick until the next search; the invented fixtures' matches are marked "(sample)".
- **Who can search.** A viewer's read, like the station proposals (the tables
  are global, the route a project's): a farmer gets 403, a non-member 404.
  A query is 2 to 100 characters with a letter or digit; at most six words
  are compared. Without WebGL there is no map to move, so there is no box.

### Gazetteer

The search's places come from `gazetteer_reference` (225), which the
**operator** loads as the schema owner; the app never writes it.

- **Committed: synthetic only.** `backend/fixtures/geo/gazetteer.synthetic.txt`
  holds eleven invented places in GeoNames' dump format (ids 9000001…,
  every one made up): four in the synthetic DEM's valley (**Kwartsvallei** at
  its outlet, where the e2e find-then-start delineates from), five round
  region Z's stations and dams, and a school and a railway the loader leaves
  out. `pnpm import:gazetteer` with no argument loads it (`pnpm run setup` does)
  as dataset `synthetic`, each place's source "SYNTHETIC test data…".
- **Real data: GeoNames' dumps of South Africa and its six neighbours**
  (CC BY 4.0, § Sources): `ZA.zip`, and `BW.zip` (Botswana), `LS.zip`
  (Lesotho), `MZ.zip` (Mozambique), `NA.zip` (Namibia), `SZ.zip` (Eswatini)
  and `ZW.zip` (Zimbabwe) from <https://download.geonames.org/export/dump/>,
  unzipped, load with
  `pnpm import:gazetteer ZA.txt BW.txt LS.txt MZ.txt NA.txt SZ.txt ZW.txt --dataset GeoNames-2026-10`
  (several files load as one dataset; `--dataset GeoNames-ZA-2026-10` with
  `ZA.txt` alone and another label for the neighbours works as well, two
  datasets side by side; the source defaults to "GeoNames (geonames.org),
  CC BY 4.0", `--source` overrides it). Load a country in one dataset only,
  or its places are listed twice. Never commit the files.
- **What a load keeps** (`backend/src/geo/loadGazetteer.ts`): GeoNames'
  feature classes A (administrative areas), H (rivers, dams, pans), L (areas),
  P (towns, settlements) and T (peaks, hills), and of S (spots, buildings)
  only farms (`FRM`, `FRMS`, `FRMT`); roads, railways, schools and the rest
  are left out and counted.
- **Which countries.** South Africa (`ZA`) and the six on its border: `BW`,
  `LS`, `MZ`, `NA`, `SZ`, `ZW` (`GAZETTEER_COUNTRIES`; migration 236 holds
  `gazetteer_reference.country` to the same list, so even the schema owner
  can't write another). A place of any other country, or none, is left out
  and counted apart, with a warning (`allCountries.txt` or a far country's
  dump is the wrong file; a Kenyan dump alone loads nothing, and production
  refuses it as empty). South Africa's places are kept wherever they are; a
  neighbour's only inside the basemap's extent, `16.3,-35,33,-22`
  (`NEIGHBOUR_BBOX`, `bin/tiles-dev.sh`'s default `TILES_BBOX`): past it there
  is no map to move to. Measured on GeoNames' dumps of 2026-10-13:

  | Dump | Text | Lines | Kept | Left out: kind | Left out: off the basemap |
  | --- | --- | --- | --- | --- | --- |
  | `ZA.txt` | 12.0 MB | 103 212 | 95 841 | 7 370 | (kept whole; 1 line skipped) |
  | `BW.txt` | 0.4 MB | 3 993 | 2 542 | 250 | 1 201 |
  | `LS.txt` | 0.2 MB | 1 450 | 1 022 | 428 | 0 |
  | `MZ.txt` | 5.1 MB | 49 134 | 4 518 | 3 585 | 41 031 |
  | `NA.txt` | 1.4 MB | 12 804 | 5 560 | 692 | 6 552 |
  | `SZ.txt` | 0.2 MB | 1 970 | 1 662 | 308 | 0 |
  | `ZW.txt` | 2.7 MB | 25 019 | 101 | 5 155 | 19 763 |
  | all seven | 22.0 MB (5.1 MB gzipped) | 197 582 | 111 246 | | |

  The whole of the six countries would add 83 952 places (179 793 in all,
  more than the 150 000 the search's budget is measured on), most of them
  hundreds of kilometres past the basemap (northern Mozambique alone 41 000);
  the basemap's extent keeps 15 405, every border town the basemap labels.
  With all seven loaded, a search takes 5–8 ms (local, `water_test`).
- **Alternate names** (237; `alternateNames` in `geo/loadGazetteer.ts`).
  GeoNames lists a place's other names in the dump's `alternatenames`
  column, comma-separated, in every language: Tshabong's include Tsabong,
  Chabong, the airport code TBY, and its name in Arabic, Amharic and
  Persian. A load keeps those a user here can type: Latin script only
  (accents allowed), no codes (2 to 5 capitals or digits with no space: TBY,
  FAMY, RSA), no links or paths, and each folding (`searchKey`) to a name not
  kept yet, the main name counting as kept; at most 200 a place. A name with
  a number stays ("Zwartkrans Nommer 1"). Measured on the dumps of
  2026-10-13 over the 111 246 places kept: 53 836 alternate names, of which
  23 472 are kept on 14 739 places (18 190 for South Africa, 5 282 for the
  neighbours), 3 089 left out for their script, as a code or a link, and the
  rest fold to a name already there; the most on one place is 150 (a
  province's name in many languages). Some kept ones are romanisations of
  other languages' spellings ("ku lu man"), which match little and cost
  little. They sit on the place's row (`alt_names`, and folded, `alt_search`)
  with their own trigram index, so a search is still one table and two
  indexes (§ Search's budget below). The population (the dump's fifteenth
  column) is stored too, for the order.
- **Each line.** A line
  without a place id, a feature class or a WGS84 position is skipped and
  listed. The name is stored as published and
  folded for the search (`search_name`: lower case, accents and punctuation
  dropped), with a trigram index (`pg_trgm`) the word-start match goes
  through, so a search reads only the rows the index offers, not the whole
  table (about 111 000 rows for South Africa and its neighbours;
  `geo/search.db.perf.test.ts` holds a budget of 40 ms on 150 000, two
  alternate names on every fifth: 6 to 17 ms a search, 2026-10-13; on the
  real seven dumps 2 to 7 ms). The search turns sequential scans off for
  that one statement (`searchMap`, back on before the next): under RLS
  Postgres may not read the table's statistics for `LIKE`, which isn't
  leakproof, so it prices each word at a fixed 20 %, and for a search of
  one-letter words ("k d", one weak trigram each) a parallel scan of every
  row then priced within 1 % of the index and was picked (2026-10-25: 13 ms
  on three processes, against 9 ms through the index). A load
  replaces every row of its dataset in one transaction; other datasets stay.
- **Production loading** goes through the reference-dataset path
  ([deployment.md § Reference datasets](./deployment.md#reference-datasets)),
  kind `gazetteer`: the dump gzipped (`gzip -k ZA.txt`) under
  `reference/gazetteer/`, at most 64 MB (128 MB unzipped). The October 2026
  dump is 12 MB of text (2.7 MB zipped, 103 000 lines); the loader keeps about
  96 000 places and skips one line without a feature class. A run loads one
  file, so the neighbours go as a second file and dataset: their six dumps
  concatenated and gzipped (`cat BW.txt LS.txt MZ.txt NA.txt SZ.txt ZW.txt |
  gzip > neighbours-<date>.txt.gz`, 10 MB of text, 2.4 MB gzipped) as
  `GeoNames-neighbours-<yyyy-mm>`, beside `GeoNames-ZA-<yyyy-mm>`; well under
  the caps, so they stay. Nothing loads it for you: a fresh deployment's
  search finds no place until this load runs. A dataset loaded before
  migration 237's release has no alternate names or population: reload it
  under the same label after that release (deployment.md § Reference
  datasets).
- **Later:** the Surveyor-General's farm-name register (farm names and
  numbers, as the title deeds give them), once its reuse licence is confirmed
  in writing (§ Sources).

## Start from the map

On an empty model, editors get **Start the model from the map** (issue #326
C3 and the B-delineate stretch; the design, the method and what isn't built
in [design/start-from-map.md](./design/start-from-map.md); the screen in
[ui.md § Map](./ui.md#map-tabmap), the API in
[api.md § Start from the map](./api.md#start-from-the-map)).

- **The flow.** A sheet (`start=1`) with four steps, each read from the
  server so a reload lands on it: the boundary (Delineate, Draw or Upload),
  the points (each unit's boundary, an *other* area or a parcel, is *a
  hydrological unit*; each dam is *part of its unit's composite dam*, each
  other point *its unit's river pump* or *another water user*, each gauge *a
  gauge in the network*; any of them *not in the model*; the outlet is a
  gauge or the boundary's own), the proposal (each value ticked on its own:
  the unit's area, what it drains into, the rest of the catchment as a
  unit; when the units' boundaries cover the catchment, the rest is 0 km²
  with no outline, its card says so and **Tick every value** leaves it out,
  `startFlow.ts restIsEmpty`, so no 0 km² unit is made), and data and the first run (below). The points step makes units'
  boundaries too: **Draw a unit's boundary** (an *other* area) and
  **Sub-catchments, one per click** (with a DEM) sit beside Place a point,
  and the sheet comes back once the area or the pieces are saved (#646
  F13). Sub-catchments started from the Map's own tools lands here too:
  after its Save, an empty model's Start sheet opens at the points with
  each saved piece marked *a hydrological unit*, so what is left is to
  propose, check each unit's name and area in the proposal, and Apply (a
  model with nodes gets the Divide sheet instead; [§ Sub-catchments from
  clicks](#sub-catchments-from-clicks)). Typing the model in on the
  Network stays the other way; upload works at every step.
- **Data and the first run: a to-do list** (issue #646 item 2, the
  hydrologist's review F2–F4; `startData.ts`). Every data proposal a run
  needs, in the order a run reads them: the units' areas and order, how
  natural flow is made, rain from the boundary, the catchment's MAP, rain
  for each unit, MAP for each unit, evaporation (the A-pan, and Evaporation
  from the map), the daily ET₀ from the boundary (only under a monthly PE
  row, optional; `?feed=agera5_et0` opens the reference ET proposal), the WR2012 check, observed flow (its link opens Data
  feeds on a DWS gauge with the nearest gauging stations proposed,
  `?feed=dws`), each unit's composite dam, the cultivated area (linked to
  the first unit with nothing planted, in its drawer, where land cover
  proposes it), the EWR, **Run the model**, then **Calibrate, and run with
  the fit** (WP-4.10: a first *calibrated* run is the goal, so the list
  goes on past the first run). Each line has a status worked out from what the project
  holds now, never a stored tick: Done, Started (done for some units),
  To do, or Checking while it is read (a unit's rain is a CHIRPS feed with
  that unit's mark; its MAP `mapMm`; observed flow an outlet record, or a
  DWS feed waiting for its first fetch; a composite dam a volume above 0 on
  each unit a dam on the map is part of; the EWR the pragmatic row or a
  daily EWR from the DRM tables; a run any run; the calibration a stored
  GR4J fit, `settings.fitRecord`, with a run newer than it, Started while
  no run is). The next one a run
  needs is marked; the catchment's MAP, the WR2012 check, the cultivated
  area, the EWR and the units' areas are optional (a stand-in or a check),
  and so is the calibration while the outlet has no observed record and
  nothing is fitted (there is nothing to fit to). Rain from the boundary is
  optional too once every land unit has its own CHIRPS feed (no run reads
  it then: GR4J runs on each unit's own rain), and its line says so. The
  Evaporation line asks the server which evaporation grids are loaded while
  the A-pan row is unset (`startDataLoad.ts`): with no A-pan grid it says
  plainly that the A-pan has to be typed on Demand, since Evaporation from
  the map's reference ET grid proposes GR4J's monthly PE, not the A-pan (it
  stays offered beside it). The list
  outlives the sheet: once it is closed, the Map's **Getting started** pill
  shows the same items, each with its link, and links back to the data
  step, until every item a run needs is done. An editor's lines say the
  feeds are an owner's to set up.
- **Each unit's rain and MAP, together** (`StartUnitsData.svelte`,
  `unitsData.ts`): under the list, one table with a row per land unit, its
  MAP from the MAP grid and its own CHIRPS feed over its boundary, each with
  its source and its own tick, unticked until the editor ticks it or
  presses **Tick all**. **Apply the ticked values** asks first, then sends
  the ticked units to MAP for each unit's and Rain for each unit's own
  POSTs (`nodeIds`), each recorded as it is when used on its own page: the
  server re-derives every value, refuses a mix of grids, and only an owner
  can create feeds (an editor sees them without a tick).
- **Units follow your boundaries** (`start-16`, #523 C1; the
  hydrologist's answer on #90, "Abstraction points from Start from the map /
  Divide"). Each hydrological unit is a boundary you put on the map (drawn,
  uploaded, or saved from [Sub-catchments from
  clicks](#sub-catchments-from-clicks)), and its area is that boundary's
  geodesic area, never the elevation model's. A dam or an abstraction point
  is **never a unit of its own**: each unit has one composite dam (the total
  of all its farm dams), and the dams inside a unit's boundary (a polygon by
  a point inside its outline, never its centre, which for a long or concave
  dam can lie outside it) are its parts, linked to the unit on apply; the abstraction
  points inside it are its river pump, linked too. A dam or point in no
  unit's boundary goes with the rest of the catchment (linked to it when it
  is added), and one outside the catchment boundary is dropped. Nothing
  about them is filled in: the composite dam's volume and the area draining
  to it, and the pump's capacity, are the user's to enter, because many farm
  dams are unregistered (the register of dams stays a reference,
  [§ Dams from the register and the map](#dams-from-the-register-and-the-map)),
  so Start and Divide propose no share of runoff or of the upstream inflow
  to a dam any more, and refuse one ticked (400). Gauges still sit in the
  order (below), since the answer leaves them as they were. Before
  `start-16` each dam and abstraction point was a unit of its own, its area
  the cells draining to it; an open proposal from then can't be applied
  (409, "propose again"), and an applied one keeps its record.
- **Sub-catchments: the order and the check.** With a DEM, the server routes
  one window around the catchment once (the same fill and D8 as
  Delineation), puts the outlet and each gauge or water user on the channel
  (below), and places each unit at its boundary's outflow: the
  most-drained cell of the boundary inside the catchment (`placedBy:
  'unit'`). Each unit drains into the first unit (or gauge) its flow path
  meets; the unit whose boundary holds the outlet itself drains into the
  outflow gauge, and everything reaching the outlet drains into it. The
  cells reaching each unit's outflow and no unit above it are only a check
  (`demAreaM2`): a boundary more than 10 % off them is warned about ("Upper
  unit’s boundary is 10.00 km², but what drains to its outflow and to no
  unit above it is 12.00 km² on the elevation model. The area follows your
  boundary; …"), and so are boundaries adding up to more than 10 % past the
  catchment. Beside the units' boundaries the rest of the catchment is the
  catchment (the boundary's area, else the elevation model's) less theirs,
  never below 0, with no outline of its own: its area goes in typed, with
  no parcel. **Where the rest drains** (`start-17`, #646 item 3, the
  hydrologist's review F10): it is the catchment's cells that no unit's
  boundary holds (an undrawn headwater, typically), and it drains into the
  first unit, water user or gauge its flow path meets, from where most of
  its area drains, proposed as a tick on its card ("Drains into Middle");
  the outflow gauge only when nothing lies below it. Before `start-17` it
  always drained straight into the outflow, which bypassed the units below
  an undrawn headwater: their upstream inflow missed its runoff (in the
  review's illustration, 80 km² of headwater above a 40 km² unit and an
  80 km² unit at the outlet left the lower unit's river pump a third of
  its inflow), while the catchment's total at the outflow, unchanged, hid
  it. When under 90 % of a rest larger than 1 % of the catchment drains
  that way, a warning says the rest of it reaches other units first. A gauge on a unit's outflow cell is put one cell further down,
  so the unit drains into it. With no unit boundary at all the rest is the
  outlet's own piece, as before; the rest of this bullet is how every area
  was made before `start-16`, and how that rest's still is. **Every area comes from the cells** (`start-6`): each cell's own
  area on the WGS84 ellipsoid (a Web Mercator cell is a longitude ×
  latitude rectangle, so `subcatchments.ts` `cellRowAreaM2` is exact, the
  measure `geo/area.ts` uses), summed per piece, so the pieces and the
  rest add up to the catchment exactly. The outlines are simplified for the
  map (Douglas–Peucker, about a cell), and their own areas run a little off
  the cells' (up to about 0.5 %, more on a small jagged piece; before
  `start-6` the areas were the outlines' and fell 0.07–0.51 % short of the
  catchment). A saved piece's parcel stores its cells' area as `area_m2`,
  so the unit's area and its parcel's agree. Each unit drains into the first unit its flow path meets. A water
  user is in the order but owns no land. The rest of the catchment is the
  outlet's own piece. A point that doesn't drain to the outlet, or snaps
  onto another, is dropped with the reason; a DEM catchment more than 10 %
  off the boundary's area is warned about.
- **Pans** (`start-11`; [§ Delineation](#delineation)): the plan stores what
  drains into pans for the catchment (`plan.pans`), each unit's own piece
  and whole catchment (`nonContributingM2`, `totalNonContributingM2`) and
  the rest, and a warning says how much (and what share) of the catchment
  drains into pans, where the largest is and which pieces hold it. The
  areas themselves are unchanged (gross); each area tick whose piece holds
  pans asks which area to take, gross (the default) or effective
  ([§ Pans and the effective area](#pans-and-the-effective-area)), and the
  parcel keeps the piece's figure. A unit's boundary (`start-16`) keeps its
  own area and offers no effective one (the pans figure is the elevation
  model's piece, not the boundary's): the warning says so ("Each unit keeps
  its boundary’s area (start-16): type a smaller one if you model them as
  non-contributing."); only the rest's outlet piece, with no boundaries,
  still offers it. A depression at a
  unit's point (a dam's basin) is that unit's own, never a pan. A saved
  sub-catchment from clicks ([§ Sub-catchments from clicks](#sub-catchments-from-clicks))
  says the same in its description.
- **Placing the points: as Delineate does** (`start-15`, issue #472;
  `delineation/pointPlacement.ts`, `place.ts`). The outlet gauge and each
  point in the order (a gauge, another water user at a point or a dam; since
  `start-16` a dam or abstraction point that is part of a unit is never
  placed, and the dam rules below place only a water user at a dam) go on
  the nearest terrain channel, the nearest cell within 150 m with at least
  1 km² draining through it ([§ Delineation](#delineation)); the mapped
  river network never moves or chooses them. An outlet gauge with no
  terrain channel within 150 m is refused ("No terrain channel runs within
  150 m of the outlet gauge. Move the gauge onto a terrain channel …");
  any other such point is dropped with the reason
  "has no terrain channel within 150 m: move it onto one of the elevation
  model’s channels". A point on a cell with no elevation data (a tile the
  DEM lacks) is not off-channel: the outlet gauge, or a click that would be
  the lowest, is refused `no_data` ("The elevation model has no data at
  …"), and any other is dropped as "is where the elevation model has no
  data" (issue #905). From `start-7` to `start-14` the points were placed by
  the mapped river's rules (a reach's area matched, the river asked
  for at a confluence, a junction side kept, a red-line or gully rule);
  those were retired in `start-15`. A point placed
  beside a channel with 100× its upstream area keeps that channel as a
  warning ("A much larger terrain channel runs 202 m west of the outlet
  (Weir): …"), the
  outlet's first, and its card offers **use that channel**, which proposes
  again with the point on it (a point dropped as "not upstream" from a
  small stream beside its river offers it too). A dam polygon takes its most-drained cell,
  the wall's outflow when the river runs through the reservoir; but when
  the river's stem inside the outline is short (twice its cells at most
  the outline's longer side) and carries 100× the most-drained outline
  cell off it (the guard's "much larger"), the outline only clips that river (an off-channel dam
  filled by a pump or a furrow, or a traced outline that takes in a cell
  of the river beside it), so the dam goes at its own footprint's outflow
  and the river is offered ("… outline also covers a much larger channel
  …", **use that channel** if the dam is on it; `start-10`, the
  hydrologist's review finding 9: such a dam took the river's whole
  catchment, 241–385 km² on GLO-30 for a 3 × 3-cell dam whose outline
  clipped one river cell, against 0.01–0.14 km² beside it). A long
  off-channel dam lying along the river, overlapping it for most of its
  length, is taken as on it by the outline alone, so the dam's card asks
  (**Siting**, a dam drawn as its outline only; 194 `map_feature.dam_position`):
  *Not said (from its outline)*, the default, keeps the rule above;
  *On the river* puts the dam on the outline's most-drained cell, the
  river's, whatever the outline, and proposes *Upstream inflow to dam*
  100 % and all of its unit's runoff into the dam; *Off-channel (filled by
  a pump or a furrow)* finds the dam's own outflow, the most-drained
  outline cell that is not on a watercourse, a watercourse being a cell
  carrying 100× the outline's own cells (no off-channel dam's own slopes
  drain a hundred times its water's edge), so no cell of the river is the
  dam's however much of the outline it runs along (one drawn wholly on the
  river is dropped, saying so). The unit goes where that outflow joins the
  river (within 1 km, else at the outflow), as the model represents an
  off-channel farm dam (model.md §2.7): a reach of the river whose
  upstream inflow passes the dam by (*Upstream inflow to dam* 0 %, River
  to dam filling it) and whose own runoff reaches the dam only from the
  dam's own catchment (*runoff to the dam* = what drains to the dam's
  outflow ÷ the unit's area, to 0.1 %; with the unit's area taken
  effective, both less their pans, [§ Pans and the effective area](#pans-and-the-effective-area)). Both are proposed as ticks on the
  unit's card in Start and Divide (`damShares`; Divide beside the node's
  values now); an unmarked dam proposes only the old *all of its own runoff
  reaches the dam* tick. Once ticked, the share is edited by hand on the
  Network, so the unit's form shows the map's Siting under *Upstream inflow
  to dam* and warns when the share is plainly the other kind (off-channel at
  100 %, on the river at 0 %; ui.md, `GET …/map/linked-nodes` `dams`). The name
  follows DWS practice: a dam registration (form DW762, section 21(b))
  distinguishes off-channel storage, naming the watercourse it would drain
  to, and DWS's own off-channel storage (OCS) dams are filled from a river
  they don't sit on. A marked dam's card says it was placed as marked, and
  the method counts them ("1 point at a dam polygon’s outflow (1 marked
  off-channel)", with the rule) only when one is marked; an unmarked dam is
  placed exactly as before, so marking dams didn't bump the method
  version (it was `start-14` then; `start-17` today). A
  delineated outlet (a boundary from Delineate) stays on its own cell, where
  Delineate put it. Each card says where its point went ("On the nearest
  terrain channel, 42 m from the point."), and the method names only the
  rules that ran. Before `start-7` every point was snapped 150 m to the
  most-drained cell and the guard's warning dropped, which put some gauge
  outlets in gullies of a fraction of a km² beside their rivers; now a
  point lands only on a cell with 1 km² or more draining through it, and
  the warning names a much larger channel beside it.
- **Where it starts.** A project made with **New project**'s default, **Guided, from the
  map**, opens here on the sheet's first step (`?tab=map&start=1`), and an
  empty model's Summary offers the same (WP-4.10; [ui.md § Project
  list](./ui.md#project-list), [§ Summary](./ui.md#summary)).
- **Without a DEM** (`DEM_URL` empty): the boundary step says delineating
  is off and why, and offers Draw and Upload only; each unit has its boundary's area
  and drains into the outflow gauge (the order is set on the Network); the
  rest of the catchment is the boundary less the units' boundaries (the
  whole boundary, saved as its parcel, with none), and drains into the
  outflow gauge too, a warning saying so ("… until you set the order on the
  Network: without routing, nothing says where it lies.").
- **Too large to route within the request** (#646 item 3, the
  hydrologist's review F11; `272_plan_request`, `delineation/planRequests.ts`,
  `jobs/handlers/delineate-plan.ts`): routing that still reaches the edge
  of the request's 3 072-cell window (about 100 km at zoom 11), or would
  pass its 20 s, no longer refuses the Start. Since `start-16` each unit's
  area is its own boundary's and the elevation model only orders and checks
  them, so the server answers at once with the plan a server without a DEM
  makes from the same map (each unit its boundary's area, no order, the rest
  the boundary less the units), its first warning saying what wasn't
  checked ("The catchment is too large to route on the elevation model
  within a request, so the order wasn’t proposed and no unit’s area was
  checked against it. …"). It also hands the plan to the background
  worker, the same `delineate` job as a large click
  ([§ Delineation](#delineation)), which routes it with windows up to
  6 144 cells (about 200 km) and proposes the routed plan, with the order
  and the checks, in place of the quick one while it is still open; the
  sheet says so while it waits. Applied or discarded first, the quick one
  stands and the routed one is never stored. **Locally with `pnpm dev`**
  (no worker running; `JOB_TRANSPORT` defaults to `inprocess`, whose worker
  starts only with `pnpm dev:full`) the quick plan is what you get; with
  `pnpm dev:full`, and in production, the routed one follows a minute or
  two later. A catchment past the worker's 6 144 cells too is refused
  there, the quick plan standing. **Divide** has no plan without a DEM, so
  a division too large for the request goes to the worker the same way
  (`202`), and its sheet waits for it; locally without a worker it waits.
- **Applying** writes only what is ticked, only into an empty model (409
  once it has nodes), as one model revision: the nodes; each ticked unit's
  area its own boundary, linked to it as **Use this area** links one
  (`area_feature_id`, *from the map*, gross; no copy is made, and the
  decision records it as `boundaryId`); the rest's area from its outline
  saved as a parcel (`farm_parcel`, "Sub-catchment delineated from …"), or
  typed beside the boundaries; the boundaries, gauges and users linked to
  their nodes, and each unit's dams and pump to it. A boundary redrawn
  since the proposal is refused (409) when its area is ticked. The proposal
  keeps the plan and the ticks.
- **What History says.** A start's or a division's revision reason counts
  what it did ("Started from the map: 4 hydrological units; 2 areas (gross)
  and 1 drains-into from …", "Divided from the map: …") and ends with the
  elevation model and the method version. That citation is always kept
  whole (`backend/src/delineation/reasons.ts`, `fitReason`, issue #763):
  past the reason's 500 characters, only the names of the areas taken
  effective are shortened, as many as fit and the rest counted ("A, B and
  12 more", or "14 areas"), never cut mid-word.
- **Gauges as nodes.** A gauge on the map other than the outlet is *a gauge
  in the network* by default: in the order like a water user (the units
  above drain into it), owning no land; applied, a `gauge` node linked to
  its point. Its card says what it measures (its whole catchment above
  it). Without a DEM, a point outside the boundary is dropped.
- **Each piece told apart.** The open proposal is drawn piece by piece, each
  unit's own sub-catchment in one of six tints (`mapStyle.ts` `pieceTints`,
  away from the parcel green, water blue and boundary amber; touching
  pieces never share one) under the proposal's dash, its **number** on it
  as a badge (a unit with no land beside its point, the rest of the
  catchment R when it has an outline: beside units' boundaries it has none,
  so no R), and a line over the map saying so while the sheet is closed. A
  unit's piece is its boundary (`start-16`). The
  sheet's cards carry the same number and tint, so they are the key; a card
  with the focus or the pointer lights its piece in the selection colour,
  and with the sheet closed a piece under the pointer names itself over the
  map's corner and a click opens its card ([design/start-from-map.md § Each
  unit's piece on the map](./design/start-from-map.md#each-units-piece-on-the-map)).
- **Divide the model** (a model that has nodes, with a DEM; `divide=1`,
  migration 182): each unit's boundary (an area on the map) stands for its
  unit, a point for an other water user, a gauge for a gauge node (or an
  unlinked gauge for a new gauge node), and an area no node has (a saved
  sub-catchment, issue #670) for **a new hydrological unit**, proposed as
  Start proposes a unit (its boundary's geodesic area, checked against the
  elevation model; its drains-into the first unit or gauge its flow path
  meets; its unlinked dams and abstraction points its composite dam and
  river pump) and named as its feature ("Sub-catchment 2", editable). Its
  **Add** makes a `farm` node in the same revision, draining into the
  outflow until its drains-into is ticked, its ticked area its boundary,
  linked as Start links one, and the feature and its members linked to it.
  A new unit's land is **not taken from the units around it**: a unit whose
  area holds it keeps that area until its own boundary is redrawn or a
  smaller area typed, the proposal warns when the new boundary overlaps a
  unit's area on the map ("… is a new unit, and its boundary overlaps …’s
  area on the map. That unit keeps its area …", `newUnitOverlaps`): any
  land in both counts, measured by the upload checks' intersection sweep,
  not only one area inside the other, while a neighbour sharing an edge, or
  a digitising sliver along it (under 0.1 % of the smaller area), doesn't
  (`areasOverlap`), and the
  sheet's overlap sentence counts the typed areas kept; the rest of the
  catchment is proposed without it. Pieces from Sub-catchments don't
  overlap this way: a later Save redraws the saved piece it takes land from
  and hands it to this sheet as its unit, its new area to tick ([§
  Sub-catchments from clicks](#sub-catchments-from-clicks)); the warning is
  for areas drawn, uploaded or delineated as one catchment. A dam or an abstraction point never
  stands for a unit (400: "a dam or an abstraction point is part of its
  unit …, not where the unit ends"), and the unlinked ones inside a unit's
  boundary are listed on its card ("Joins its composite dam: …", "Joins its
  river pump: …") and linked to it on apply, never moving a link a feature
  has. The same routing proposes each unit's area (its boundary's, checked
  against the elevation model) and what it drains into, **beside the node's
  value now**, each taken only when ticked, and the rest of the catchment
  (beside the boundaries, the catchment less them, typed) to a unit, a new
  unit (draining, when ticked, into the point its flow path meets first,
  `start-17`) or nobody. A ticked value that changed since the proposal, or a
  boundary redrawn since, is refused (409), never overwritten unseen;
  dividing again redraws in place the rest's parcel an earlier division made
  ([design/start-from-map.md § Dividing a model that has
  nodes](./design/start-from-map.md#dividing-a-model-that-has-nodes)).
- **Limits.** The same as Delineation's: about 100 km across in the
  request, about 200 km on the worker (above), 30 proposals a project an
  hour (starts and divisions together), the 20 s budget, one waiting or
  running background delineation or plan per account.

## Sub-catchments from clicks

**Sub-catchments**, Delineate's choice **Sub-catchments, one per click** (editors, with a DEM on the server;
`backend/src/delineation/clicks.ts`, the Map's `ClickBar.svelte`; the screen
in [ui.md § Map](./ui.md#map-tabmap), the API in [api.md § Sub-catchments
from clicks](./api.md#sub-catchments-from-clicks)) divides the land by
clicking the rivers, with no points to place and no roles to pick first.

- **Within the catchment.** With a catchment boundary on the map, every
  piece lies within it, and the bar says so ("Within “Valley”: …"). A click
  outside the boundary polygon is refused before any elevation-model work,
  naming it ("Click 2 is outside “Valley”, the catchment boundary: every
  sub-catchment lies within it. …"; 422, no attempt counted). When the
  boundary came from Delineate, its accepted delineation's snapped outlet
  (`delineation_proposal.outlet_lon`/`outlet_lat`, as Start from the map
  reads it) is the **lowest point**, ahead of every click and on its own
  cell: its piece is the land between the lowest clicks and the outlet,
  listed first under badge **O** ("The outlet’s piece: …"), click `-1` in
  the answer, saved as "Sub-catchment at the outlet". It is no click, so
  Undo never takes it away (it goes only with the last click, when there is
  nothing to divide). A click that drains more than that outlet (on another
  river just inside the boundary's edge) is refused too. A boundary drawn
  or uploaded by hand has no stored outlet, so there the lowest click stays
  the outlet, as without a boundary, and the bar says so: its outflow (its
  most-drained cell, as Start places a unit at its boundary's) would need
  the outlet mode of `delineateUnits`, which refuses a catchment past the
  window instead of keeping inflow points, so it isn't used. The server
  reads the boundary and its outlet on every preview and Save, never from
  the browser. With no boundary at all, nothing changes.

- **What is already on the map** (inside a catchment boundary). The
  sub-catchments an earlier Save left inside the boundary are divided again
  with every new set of clicks, each from its own outlet (kept on the saved
  area as `properties.subcatchment.outlet`; an area saved before that is
  read from the outlet its description names), so the land is divided the
  same **whichever was clicked first**. A click upstream of a saved piece
  carves its piece out of that one (a downstream unit drawn first is split
  when an upstream one is added later); a click downstream of a saved piece
  stops at it, which keeps its land. The bar lists them apart, under their
  own names and badges ("Sub-catchment 1 (on the map): …"), and the clicks'
  pieces are numbered on from the highest "Sub-catchment *n*" already
  there, so no two share a name. **Save** inserts the clicks' new pieces
  and **redraws** a saved piece whose land changed by more than a cell
  (its outline, area and pans figure; "… in all; Sub-catchment 1 redrawn
  (540.12 km² → 210.30 km²)"), never deleting one. A unit whose area is
  that piece (*Use this area*, Start, Divide) keeps the area it has in the
  model until the editor takes the new one: Save opens the Divide sheet
  with the redrawn piece picked as its unit, its new area beside the
  unit's area now, to tick. A click on a saved piece's own outlet gives
  way to it ("snaps to the same place on the river as another click or a
  sub-catchment already on the map"), and a saved piece that no longer
  drains to the outlet is left as it is. Without a catchment boundary
  nothing on the map is read: the clicks alone divide the land, as before.
  The plain **Delineate** (one catchment above a point) and areas drawn or
  uploaded by hand are never cut: only Sub-catchments' own saved pieces
  are routed again (`clicks.ts` `readSaved`).
- **What a click is.** An outlet on a terrain channel: the server puts it
  on the nearest terrain channel within 150 m, as Delineation does. Its piece is
  its **incremental catchment**: the cells whose water reaches it before
  any other click. A click upstream of an earlier one carves its piece out
  of that one; a click below them all becomes the lowest and takes what
  lies between. Quaternary boundaries play no part: the clicks alone divide
  the land.
- **How.** The partition behind Start from the map (`subcatchments.ts`
  `delineateUnits` with `outlet: 'lowest'`): one window around the clicks,
  filled and routed once (Priority-Flood+ε, D8), the lowest click (the one
  most water drains through) as the outlet and every other click as a unit
  that owns land. Each piece drains into the first click its flow path
  meets. A click that doesn't drain to the lowest one (on another river) or
  snaps onto the same cell as another is dropped, with why.
- **Inflow points: large rivers.** A click whose catchment runs past the
  window routed around the clicks (about 100 km across, after growing it
  within the 20 s budget) or the DEM's data is **open**: it has no piece,
  and the water from above it enters the piece below as an inflow, which is
  how a reach of a large river is modelled anyway. So on the Orange, click
  the main stem where the modelled reach begins and again where it ends:
  the lower click gets the land between them (measured on the real DEM near
  Upington: an upper and a lower click 13 km apart, the upper an inflow
  point, the lower 1 046 km² with the side streams entering that stretch,
  4.8 s). The totals below an inflow point are unknown ("more upstream than
  was routed"). Only when every click is open is the request refused; if
  a click was dropped as draining elsewhere, the refusal names it and what
  it landed on ("Click 2 landed on a channel draining 1.02 km², with a
  much larger channel 480 m south-west of it: it doesn’t drain to click 1,
  so it is on another river or missed this one …"), since a lower click
  that missed the river is the usual cause (finding 11).
- **Clicking on the channel** (the same rule as Delineation's, [§
  Delineation](#delineation); `start-15`, issue #472). Each click goes on
  the nearest cell within 150 m with at least its own `minKm2` draining
  through it: the least area of the channels the map drew at the zoom it
  was clicked at (1 km² below zoom 13 down to 0.1 km² from 15, [§ The
  elevation model's channels](#the-elevation-models-channels); `start-18`),
  so a click made zoomed in on a small headwater channel stays on it,
  and each click keeps its own when the clicks are routed again after a
  zoom. The method names the areas used ("at least 0.25 or 1 km² (the
  channels the Map drew at each click's zoom)"). Start from the map and
  Divide place their gauges and points on 1 km² channels as before: they
  place from map points, not clicks made at a zoom
  (measured from the click itself to each cell's centre); its line says how
  far it moved from 50 m ("· moved 72 m to the nearest terrain channel").
  A click with no terrain channel within 150 m is refused, naming it ("No
  terrain channel runs within 150 m of click 2. …"). The mapped river
  network never moves or chooses a click: before `start-15` a click near a
  loaded reach was matched to the reach's area, a red-line or gully click
  was offered the reach's channel, and a click at a confluence waited for
  the river to be picked; all of that was retired with issue #472 (the
  experiments behind it: [design/delineation-snapping.md](./design/delineation-snapping.md)).
  When a channel with 100× the click's upstream area runs within 1 km its
  line names it ("· a much larger terrain channel (620 km²) runs 504 m
  north: use it if that is the river you meant") with **Use the larger
  channel**, which moves the click there and routes again (Undo moves it
  back).
- **Pans** (`start-11`, [§ Delineation](#delineation)): a piece part of
  whose own area drains into pans says so on its line ("1.25 km² of it
  drains into pans (non-contributing)") and in its saved description; its
  area still includes it, and the saved area keeps the figure, so **Use**
  offers its effective area ([§ Pans and the effective area](#pans-and-the-effective-area)).
- **Every click is one request.** The map redraws all the pieces after each
  one; nothing is stored. Undo goes back to the answer before it without
  asking again. A click the server refuses (off the DEM, the lowest click's
  catchment past the largest window) is taken back with the reason.
- **Save** routes the same clicks again on the server (never trusting a
  geometry from the browser) and saves each new piece as an *other* polygon,
  "Sub-catchment *n*" by its click's number, after those already on the map
  ("Sub-catchment at the outlet" for the outlet's piece), its description the outlet, where it drains, the
  area upstream (or "more upstream than was routed"), the inflow points
  entering it, the dataset and the method version (at most 500 characters,
  the dataset and method always whole: past it, the inflows are named as
  far as they fit and the rest counted, "… and 12 more"; issue #763), and its outlet in
  `properties.subcatchment`; the saved pieces whose land changed it redraws
  (above).
- **Then straight on to the network.** After a Save the Map opens the
  network step with the new pieces: **Start from the map** on an empty
  model (`start=1`, at its points, each saved piece marked a hydrological
  unit), or **Divide the model** on one with nodes and a DEM (`divide=1`,
  each piece picked as a new hydrological unit there, issue #670; the
  editor may pick a unit already in the model instead). Nothing is
  written to the model there until the sheet's Apply, its one confirmation
  ([§ Start from the map](#start-from-the-map)). Without either (the
  Start state can't be read), the first piece's card opens as before: link
  each to its unit and **Use** its area as with any other polygon.
- **Limits.** The clicks and every whole piece must fit the largest window
  (about 100 km across, 20 s); pieces past it are inflow points (above). At
  most 50 clicks a request. Inflow points are not saved: model what comes
  from above them as an inflow. Each preview and each
  save count against the account's elevation-model cap (60 an hour, 2 at
  once, shared with Delineate, Start and Divide; security.md § Map
  uploads), which bounds a working hour at about 60 clicks.

## River network

The Map tab's **River network** layer (issue #345, the client checklist's
"show the rivers", #342 map item 2; `layers=rivers` in the URL; its toggle
reads **Rivers (HydroRIVERS)** beside the **DEM rivers**, [§ The elevation
model's channels](#the-elevation-models-channels)) draws a
sourced river network around the project and proposes its reaches as the
project's own `river` features. The basemap already draws OpenStreetMap's
waterways ([§ Labels](#labels)), but OSM's coverage of small and
non-perennial streams in rural South Africa is uneven, and it isn't data
the app can analyse; this layer is.

- **What it draws.** `GET /projects/:id/map/rivers?bbox=`
  (`backend/src/geo/rivers.ts`, viewer; [api.md § Catchment
  map](./api.md#catchment-map)) returns the reaches of `river_reference`
  (171) whose bounding box meets the bbox, the highest Strahler order first
  (then the largest area upstream), at most `RIVER_LAYER_MAX` (1000) with
  `truncated` past it, so a cut drops the smallest streams. A bbox over
  `RIVER_BBOX_MAX_DEG` (2°) a side is refused. The tab asks for the
  features' bounds padded by half their size (at least 0.1°), once per bbox
  (`mapLayers.ts` `riverBbox`). With no features yet, it asks for the map's
  view instead (`riverViewBbox`), snapped outward to 0.05° so a small pan
  asks nothing new, once the view is at most 2° a side; wider, the Layers
  box says to zoom in. The view comes from the map after each move
  (`CatchmentMap` `onview`, also its wrapper's `data-view`), and the last
  twelve answers are kept, so panning back asks nothing. Before a boundary
  exists is when the rivers help most: finding roughly where the outlet is,
  or tracing the boundary. They never place Delineate's outlet: that goes
  on a terrain channel ([§ Delineation](#delineation), issue #472).
- **Style.** A dashed cyan-blue line (`riverNetworkColour`: `#006b9e`
  light, `#3ec1f0` dark), wider for a higher order (1.25 px at order 1 to
  3 px at 6), over the quaternary outlines and under the features. Its
  click target is a 12 px band, so where the network is dense a click inside
  a quaternary usually picks a reach; pick the quaternary from its code. It is a
  different blue from the project's own rivers (solid, thicker, with a
  casing) and told apart by the dash and width too; at least 3:1 on the
  basemap and ΔE ≥ 40 from every other stroke (`mapStyle.test.ts`). While
  the layer is on, the key's **Lines** gain "river network" with a dashed
  swatch.
- **The list beside the map.** The Layers panel (the side column's Layers tab on a wide page, a panel over the map on a phone) says how many reaches are
  around the catchment and where they come from ("10 reaches around the
  catchment, the biggest first, from synthetic." and, for the repo's
  network, **Synthetic test data, never real rivers.**), and lists them as
  buttons (`Reach 90000002 · order 3 · 655 km²`: the order and area upstream
  the list is sorted by; the first twelve, then **Show all**). A reach
  picked there, or clicked on the map where no feature is, is drawn again on
  top, solid in the map's selection colour on a casing, and its facts show: Strahler order, area upstream, length, the
  modelled mean flow (HydroRIVERS' `DIS_AV_CMS`, a WaterGAP long-term mean, never a gauged one; "modelled mean flow
  … m³/s") (each only when the source gives it) and its source line.
- **Adding a reach** (editor): **Add to the map as a river**
  (`POST /projects/:id/map/rivers/add`, `{ dataset, reachId }`) copies that
  one reach's line into a `river` feature named after the reach ("Reach
  90000003"; HydroRIVERS names none, so rename it on the card), with its
  source in the description ("From the river network, reach 90000003
  (Strahler order 2, 168 km² upstream): …") and `river-network:<dataset>:<reach>`
  in `ref`. The server reads the reach itself (nothing about it is taken
  from the request), refuses one already on the map (409, under an advisory
  lock so two clicks can't add it twice) and records the feature as placed,
  from the river network (History: "Added a river “Reach 90000003” from the
  river network (synthetic, reach 90000003)"). The list then marks it **on
  the map**, with **Show it**; deleting the feature lets it be added again.
  One reach at a time, by a person: the layer proposes, the modeller decides
  (#326 D-B6's "accept value by value").
- **What the added rivers feed.** The gauges-off-the-rivers check
  ([§ Checks](#checks)) measures against them like any drawn river, and the
  farm view shows them (rivers are an orientation kind), and a corner or
  point drawn near one snaps to it ([§ Assisted drawing](#assisted-drawing)).
  Checking B-delineate's stream network against them is not built yet.
- **Who sees it.** A viewer reads the layer; an editor adds. A farmer gets
  403 and a non-member 404.

### River network dataset

`river_reference` (171) is global reference data, like the quaternary
dataset: the **operator** loads it as the schema owner and the app only
reads it.

- **Committed: synthetic only.** `backend/fixtures/geo/rivers.synthetic.geojson`
  is eleven invented reaches (ids `90000001`–`90000011`, Strahler orders
  1–3, a network that flows together) round the seeded Sandspruit map and
  the e2e tests' boundary, and one far away (22.5° E) outside every test's
  bbox. Every source says "SYNTHETIC". `pnpm import:rivers` with no argument
  loads it (`pnpm run setup` does), as dataset `synthetic`.
- **Real data: HydroRIVERS v1.0** (WWF HydroSHEDS; § Sources: allowed).
  `pnpm dev:tiles:rivers` (`bin/tiles-dev.sh rivers`; operator-run, never in
  CI) downloads the Africa shapefile (about 110 MB, cached in
  `~/.cache/water-management-tiles/`, its SHA-256 pinned, [§
  Checksums](#checksums)), cuts it to `TILES_BBOX` (South Africa
  by default; every reach that meets the box, uncut) with `ogr2ogr` (GDAL:
  `sudo dnf install gdal`, or docker, which runs the pinned GDAL image
  `water` uses), keeping `HYRIV_ID`, `ORD_STRA`, `UPLAND_SKM`,
  `LENGTH_KM`, `DIS_AV_CMS` and `ENDORHEIC` at five decimals, and loads it as dataset
  `HydroRIVERS-v10` with the attribution as its source. `ENDORHEIC`
  (`river_reference.endorheic`, migration 196) says whether a reach reaches
  the sea; the delineation's pans are cross-checked against the reaches
  that do ([design/delineation.md § Pans](./design/delineation.md#pans),
  storage on a river). A network loaded before 196 has it NULL, which the
  cross-check skips: run `pnpm dev:tiles:rivers` again to fill it.
  `RIVERS_MIN_ORDER` (a Strahler order; default 1, every reach) keeps a load
  to the bigger streams. HydroRIVERS holds rivers with at least 10 km² upstream
  or 0.1 m³/s mean flow, at 15 arc-seconds (about 500 m), so it misses the
  smallest farm streams and its lines can sit a few hundred metres off the
  real channel: a hydrologist checks a reach against the relief and the
  basemap before adding it. While the layer draws any reach from it
  (`mapLayers.ts` `creditedReach`: a dataset label or source naming
  HydroRIVERS or HydroSHEDS, never the synthetic set; so a real HydroRIVERS
  load must keep that name in its `--dataset` or `--source`, as
  `dev:tiles:rivers` does, or the credit drops), or the map shows a river
  feature added from one (its `ref`, `creditedFeature`), the map's
  attribution control credits it ("Rivers: HydroRIVERS, HydroSHEDS v1 ©
  World Wildlife Fund, Inc. (2006-2022), used under license"), linking to
  the full Exhibit B statement on the public **Data sources and credits**
  page (`/data-sources#hydrorivers`, `lib/components/legal/dataCredits.ts`;
  the farm map's line under it, [§ Credits on the map](#credits-on-the-map)).
- **Any other network** loads the same way:
  `pnpm import:rivers rivers.geojson --dataset <label> --source "<product, version, attribution>" [--min-order <n>]`,
  a FeatureCollection of LineStrings or MultiLineStrings in WGS84 with the
  HydroRIVERS fields above or `reachId`, `strahler`, `upstreamKm2`,
  `lengthKm`, `dischargeM3s`, `name`, `source`. A load replaces every row of
  its dataset in one transaction; reaches it can't take are listed as
  skipped. Only a source that passes D-B (§ Sources).
- **Production loading**: the GeoJSON `pnpm dev:tiles:rivers` leaves in
  `~/.cache/water-management-tiles/rivers.geojson`, gzipped, through the
  reference-dataset path (kind `rivers`;
  [deployment.md § Reference datasets](./deployment.md#reference-datasets)),
  now that HydroSHEDS' Exhibit B statement is on `/data-sources` and the
  Terms carry the end-user protections (§9's clause on map data licensed
  to us, 2026-10-03; the workflow's gate checks both; § Sources).
- **Does the client need it?** #90 Q23 asks whether OSM's rivers on the
  basemap already suffice for "show the rivers". If they do, the layer is
  still the only river data the app can analyse (the checks, and the pans'
  storage-on-a-river cross-check; it no longer places a delineated outlet,
  issue #472).

## Cultivated area from land cover

**From land cover**, in a hydrological unit's planted-areas drawer (issue
#326 Part B, "B-landcover", and #342 map item 5; `farm=<nodeId>`, opened from
the unit's name on Crops & demand, the Network, the Summary, Supply or Dams;
[ui.md § Farm drawer](./ui.md#farm-drawer)) summarises, for one hydrological unit, the
area a land-cover map shows as cropland inside each **farm parcel** on the map
linked to that unit, the parcels' sum, and the catchment boundary's for
reference. A unit with no linked parcel is summed over its area feature
instead, the polygon its area came from (an *other* area as Sub-catchments
from clicks and Start leave a unit's boundary; issue #646 F1,
`geo/unitPolygon.ts`): its whole sub-catchment's cropland. A unit with
parcels of its own keeps theirs, since its boundary holds them and summing
both would count them twice. One polygon picked on its own may be any of them, the area
feature included, so the boundary's cropland can still be used beside the
parcels. The modeller picks an area (all the unit's parcels, or one
parcel) and a crop, and **Use** sets that crop's planted area on the unit to
it.

- **The crop stays the modeller's call** (#90 Q9). Land cover says where
  land is cultivated; it never says what grows there, nor whether it is
  irrigated (WorldCover's cropland class includes rain-fed and fallow land).
  So nothing is assigned to a crop until the modeller chooses one, and the
  confirmation says so. A unit with several crops on one parcel splits the
  area by typing afterwards; the proposal never splits it.
- **Labelled as satellite cropland, not irrigated area** (#90 Land-cover
  proposals, issue #523 C4). The box opens with a warning
  (`cropland-caution`, `CAUTION` in `crops/croplandProposals.ts`): "This is
  cultivated land mapped from satellite, including dryland and fallow
  fields, not the irrigated area: check it before you use it." The
  confirmation repeats it, and the help entry (`cultivated-area`) says the
  same. The area is never applied without the modeller pressing **Use** and
  confirming (the one write path is `POST …/crop-area-from-land-cover`; no
  start, import or run applies it), and it is used as it stands, with no
  fixed discount for the irrigated share: where only part is irrigated, the
  modeller types the irrigated area over it.
- **Pre-summarised at import, local-first.** The app never reads a raster.
  The operator's `pnpm import:land-cover` (`backend/scripts/import-land-cover.ts`,
  `geo/loadCropland.ts`) reads each GeoTIFF tile itself (no GDAL, no
  dependency: classic TIFF, tiled or striped, Deflate or none, 8-bit, one
  band, EPSG:4326) and counts every 10 m pixel into the **0.0025° grid cell**
  its centre falls in (30 × 30 WorldCover pixels, about 250 m × 230 m in South
  Africa): per cell, the pixels in class 40 (Cropland) over the pixels with
  data (no-data 0 left out). Only cells with some cropland are stored
  (`cropland_cell_reference`, 173): about 79 000 cells for the 3° tile S36E021
  (the Western Cape's south coast, measured 2026-10-01), from 1.3 billion pixels. The grid must line up with
  the raster (the cell a whole number of pixels, the corner on a cell edge),
  so each cell's share is exact and no cell straddles two tiles; anything else
  is refused with the reason. The corner comes from the tiepoint, read by the
  raster type key: PixelIsArea (the default) ties the pixel's corner,
  PixelIsPoint its centre, so the corner is half a pixel west and north
  (issue #886); any other raster type is refused. No GeoTIFF code is in a Lambda bundle.
- **A polygon's cultivated area** (`geo/cropland.ts`) is the sum, over the
  cells it covers, of the cell's area on the WGS84 ellipsoid × the share of
  the cell inside the polygon (exact clipping, `geo/gridShares.ts`, the same
  clipper as [§ Rain from the boundary](#rain-from-the-boundary),
  `geo/clip.ts`) × the cell's cropland share. It assumes the cropland is spread
  evenly within each cell: a parcel edge that cuts a cell takes its cropland
  in proportion to its area, so a small parcel's figure can be off by up to a
  cell's cropland along its edge. Parcels that overlap are counted twice, as
  their areas are. One summary reads at most 1 000 000 cells of extent
  (`MAX_SUMMARY_CELLS`, about 58 000 km²).
- **Cited, value by value.** Each dataset row (`cropland_dataset`) holds its
  source, version, method in words, attribution and cell size, and the box
  shows them under **Source and method**. **Use** asks first, then saves one
  value (`POST …/crop-area-from-land-cover` with the crop, the dataset and,
  for one parcel, the feature; [api.md § Catchment map](./api.md#catchment-map)):
  the server re-derives the area from the parcels as they are, writes the
  crop area, records a model revision whose reason cites the dataset, its
  version and the method ("Planted area of Lucerne on Upper farm from land
  cover: 51.73 ha cultivated in its 2 parcels; ESA WorldCover 10 m 2021 v200
  (…) (2021 v200; dataset “WorldCover-2021-v200”). Pre-summarised at
  import: …"), which History, the run comparison and an evidence pack's
  revisions list carry, and keeps a `crop_area_land_cover` row (174) with the
  same citation. The citation is always whole (its short reference,
  `dataset “…” (version)`, when a long source would crowd out the rest); the
  method fills what is left of the reason's 500 characters and is cut on a
  whole word with "…" (`plantedReason` in `croplandRoutes.ts`,
  `fitNotedReason` and `clipWords` in `history/record.ts`); the row keeps the
  whole method. The box shows that provenance beside each crop, and says
  "Typed over since" once the area no longer matches it. While the model has
  unsaved changes, Use waits. Viewers see the summary but not Use. The row records the polygons the area was summed over
  (`polygons`, 273), so the Map's [Checks](#checks) and the Start data list
  flag an area summed over an outline redrawn since (issue #646 F7).
- **Datasets.** The default is a real dataset before the synthetic one, then
  the newest load; the API takes `?dataset=`.

### The land-cover grid

`cropland_dataset` and `cropland_cell_reference` (173) are global reference
data: the **operator** loads them as the schema owner and the app only
reads them.

- **Committed: synthetic only.** `backend/fixtures/geo/land-cover.synthetic.json`
  is an invented 0.005° grid over the seeded Sandspruit map (21.185–21.395° E,
  33.625–33.805° S): every cell 0.5 inside 21.30–21.35° E, 33.65–33.70° S
  (the DB and e2e tests' parcels), a fixed pattern elsewhere (its
  `_comment` gives the rule). `pnpm import:land-cover` with no argument loads
  it (`pnpm run setup` does), as dataset `synthetic`, and the box marks it
  "Synthetic test data".
- **Real data: ESA WorldCover, the operator's own download** (§ Sources:
  allowed, CC BY 4.0). The 2021 v200 map tiles are 3° × 3° GeoTIFFs
  (`ESA_WorldCover_10m_2021_v200_<S36E021>_Map.tif`, about 50 MB each) in the
  public bucket `s3://esa-worldcover/v200/2021/map/` (no sign-in:
  `aws s3 cp --no-sign-request …`, or HTTPS from
  `esa-worldcover.s3.eu-central-1.amazonaws.com`). South Africa, Lesotho and
  eSwatini take the tiles from S36 to S24 and E015 to E030 (each named by
  its south-west corner). Then
  `pnpm import:land-cover tiles/*.tif --dataset WorldCover-2021-v200 [--bbox 16,-35,33,-22]`.
  Each tile takes about 15 s and is written as it's read, so a country's
  tiles never sit in memory together; the whole load is one transaction and
  replaces the dataset. `--cell`, `--classes`, `--source`, `--version` and
  `--attribution` override the defaults (WorldCover's class 40 and its
  citation). Never commit a tile or the database it filled.
- **Production loading**: the GeoTIFF tiles are read once, on the
  operator's machine: `pnpm import:land-cover tiles/*.tif --dataset
  WorldCover-2021-v200 --out worldcover.json.gz` writes the pre-summarised
  grid (the fixture's JSON form, cell centres, gzipped; no database needed)
  instead of loading it, and that file goes through the reference-dataset
  path (kind `land-cover`;
  [deployment.md § Reference datasets](./deployment.md#reference-datasets)).
  No raster code reaches a Lambda (`geo/croplandGrid.ts` holds the JSON
  form and the load, `geo/loadCropland.ts` the GeoTIFF reader;
  `lambda-migrate.test.ts` checks the bundle). The attribution must be shown
  with any figure a client-facing deployment serves from it (§ Sources).
- **SANLC** (South African National Land Cover, DFFE) gives finer crop
  classes than WorldCover's one cropland class: its orchards and vines are
  read as a grid of their own beside this one ([§ Orchards and vines from
  SANLC](#orchards-and-vines-from-sanlc)), never as another land-cover
  dataset here.

### Orchards and vines from SANLC

**Orchards and vines**, in the same **From land cover** box (issue #604
R5-D; `crops/CroplandProposalsBox.svelte`, `geo/cropTypes.ts`), shows for
each of the unit's parcels the area SANLC maps as **permanent orchards**
(class 32) and **permanent vines** (class 33), their sums, and with an
earlier edition loaded, **New since** that edition: the orchard or vine
land that was neither then. **Area to use** offers the orchards and the
vines (the unit's sum, then each parcel) in a group of their own after the
land cover's, and **Use** sets one crop's planted area to one of them, as
it does for the cultivated area.

- **Terms pending: off in production.** SANLC's terms are not yet recorded
  (§ Sources, followups.md *Decision: SANLC's licence*, issue #618 step 8b).
  The feature is built the way the MAP grid was before its licence was
  recorded (issue #560): a committed synthetic grid for dev, CI and e2e, a
  loader for the real rasters, and the production load refused
  (`REFERENCE_KINDS['crop-types']` in `geo/referenceLoad.ts` is `blocked`,
  and the release gate `map-data-gates.mjs` refuses the kind too). With no
  crop-type dataset in its database, the live site's box shows no
  **Orchards and vines** section and offers no such area
  (`cropTypes: null` in the API). To turn it on once DFFE's terms allow
  derivatives in a commercial service: record them in § Sources and
  `docs/legal/map-data-licences.md`, set the kind `allowed` with the file
  `--out` writes and a loader branch (`cropTypesFromJson` into
  `replaceCropTypeDataset`, `geo/cropTypeGrid.ts`), and load it through
  [deployment.md § Reference datasets](./deployment.md#reference-datasets).
- **What it is and isn't.** A warning (`croptypes-caution`,
  `CROP_TYPE_CAUTION` in `crops/croplandProposals.ts`) says: "This is
  orchard and vine land mapped from satellite, not the irrigated area, and
  it doesn't say which fruit or cultivar: check it before you use it." The
  confirmation repeats it. SANLC doesn't say whether an orchard is
  irrigated ([GEE catalogue](https://gee-community-catalog.org/projects/sa_nlc/)),
  nor which fruit, so the crop stays the modeller's choice.
- **New plantings, for licence applicants.** A pixel is *new* when it is an
  orchard or vine in the current edition and neither in the earlier one;
  a pixel the earlier edition has no data for is never new. The figure is
  shown per parcel and summed (`croptypes-new-total`), with a note that it
  is never offered as an area to use: it is the record of planting since
  the earlier edition (2018 → 2022) an applicant states, not a demand.
- **The same arithmetic as the cultivated area.** Per layer, the sum over
  the cells a parcel covers of the cell's area × the share of it inside the
  parcel × the cell's share of that layer (`geo/gridShares.ts`), each layer
  spread evenly within its cell; parcels rounded to the m² before the unit's
  sum, which is the value **Use** saves. One summary reads at most
  `MAX_SUMMARY_CELLS`.
- **Cited, value by value.** **Use** posts `layer: 'orchard' | 'vine'` with
  the crop-type dataset's label
  ([api.md § Catchment map](./api.md#catchment-map)); the server re-derives
  the area, writes the crop area, records a revision ("Planted area of
  Apples on Upper farm from crop types: 25.71 ha of permanent orchards in
  its 2 parcels; South African National Land Cover 2022 (…) (2022; dataset
  “SANLC-2022”). Permanent orchards (class 32). Pre-summarised at import:
  …") and a `crop_area_land_cover` row (174) citing it, with its `layer`
  (259), so the crop's line says "from crop types (orchards; …)".
- **Beside the land cover only.** The section sits under the land cover's
  table, catchment line and source, and shows only while a land-cover
  dataset is loaded: with none, the box says so and proposes nothing, as
  before (the API still returns `cropTypes`). Production loads WorldCover
  first in any case.

#### The crop-type grid

`crop_type_dataset` and `crop_type_cell_reference` (259) are global
reference data, loaded by the operator as the schema owner and only read by
the app, like the land-cover grid.

- **Committed: synthetic only.** `backend/fixtures/geo/crop-types.synthetic.json`
  is an invented 0.005° grid over the land-cover fixture's area: every cell
  20 % orchard, 10 % vine and 5 % new orchard inside 21.30–21.35° E,
  33.65–33.70° S (the DB and e2e tests' parcels), a fixed pattern elsewhere
  (its `_comment` gives the rule), with editions "synthetic 2022" and
  "synthetic 2018". `pnpm import:crop-types` with no argument loads it
  (`pnpm run setup` does), as dataset `synthetic`, and the box marks it
  "Synthetic test data".
- **Real data: the operator's own SANLC download, for local evaluation
  only** until the terms are recorded. SANLC 2018 and 2022 come from
  DFFE's e-GIS (`egis.environment.gov.za`, reachable from South Africa) as
  national 20 m rasters in an Albers projection. The loader reads EPSG:4326
  only, through the land cover's own GeoTIFF reader (8-bit, one band,
  classic TIFF), so warp both editions onto the same pixels, cut to the
  client's area, first:
  `gdalwarp -t_srs EPSG:4326 -tr 0.000125 0.000125 -tap -te <w> <s> <e> <n> -r near -co COMPRESS=DEFLATE -co TILED=YES -co BIGTIFF=NO sanlc_2022.tif sanlc-2022.tif`
  (and the same for 2018; `-te` on multiples of 0.0025, so 20 pixels make a
  0.0025° cell). Then
  `pnpm import:crop-types sanlc-2022.tif --dataset SANLC-2022 --baseline sanlc-2018.tif --baseline-version 2018`.
  `--orchard-classes` and `--vine-classes` override 32 and 33 (check a new
  edition's legend), `--cell`, `--bbox`, `--source`, `--version` and
  `--attribution` the defaults; two rasters on different pixels are refused
  with the reason. `--out <file>.json.gz` writes the summary instead of
  loading it, the file a production load will read once allowed. The
  command prints that the terms are pending. Never commit a raster, a
  summary or a database filled from SANLC.

## Evaporation from the map

**Evaporation from the map**, in Calibration → Flow calibration under GR4J's
potential evaporation (issue #326 Part B, "B-evap";
[ui.md § Calibration](./ui.md#set-up-the-fit)), averages an evaporation
grid's 12 monthly means over the **catchment boundary** and proposes them,
beside what the saved settings hold, as one of two inputs. Which one is the
grid's kind, and **nothing is converted between them**:

| Grid kind | What the values are | Proposed as | Read by |
| --- | --- | --- | --- |
| `et0` | FAO-56 Penman-Monteith reference evapotranspiration (ET₀), mm a month | GR4J's monthly PE: `settings.pe = { kind: 'monthly', mm, source }` | GR4J only ([model.md §2.4a](./model.md#24a-rain-to-flow-gr4j-engine--050-issue-4)); the pan coefficient is then unused |
| `apan` | Class-A pan evaporation, mm a month | the A-pan row, `settings.apanMm` | irrigation demand, dam evaporation and, under `pe.kind: 'pan'`, GR4J (× the pan coefficient) |

- **Why no conversion.** ET₀ is the evapotranspiration of a reference grass
  surface, not what a Class-A pan loses. FAO-56 relates them as ET₀ = Kp ×
  Epan, and Kp (the pan coefficient) depends on the pan's siting, humidity
  and wind: it is the modeller's call (model.md §2.4a, question 4), not the
  map's. So reference ET goes in where the model already takes a PE as it
  stands (the monthly PE input exists for "a station FAO-56 ET₀", §2.4a),
  and never into the A-pan row, which drives crop demand (A-pan × crop
  factor) and dam evaporation (A-pan × lake factor), both calibrated on pan
  values. For a reference-ET grid the panel shows **ET₀ ÷ saved A-pan** per
  month, the pan coefficient the two rows imply, as a cross-check only
  (flagged outside FAO-56's typical Class A range, 0.6–0.85); nothing is
  written from it. There is no S-pan grid kind (removed 2026-11-09: the
  WRC Atlas has no S-pan grids, issue #738; [§ The evaporation
  grid](#the-evaporation-grid)).
  WR2012's own monthly A-pan and S-pan per quaternary are proposed on
  Model settings → Demand instead ([§ WR2012 evaporation by
  quaternary](#wr2012-evaporation-by-quaternary)).
- **Pre-summarised at import, local-first.** The app never reads NetCDF. The
  operator's `pnpm import:evaporation` (`backend/scripts/import-evaporation.ts`,
  `geo/loadEvaporation.ts`) reads the daily product a year at a time (dPET:
  NetCDF-4, read with `h5wasm`, a backend dev dependency loaded only by that
  script, so no HDF5 code is in a Lambda bundle), sums each 0.1° cell's days
  into calendar-month totals inside a box (a cell with a missing day leaves
  that year), and averages each calendar month over the years, keeping only
  cells every year has. The result is 12 numbers a cell in water-year order
  (`evaporation_cell_reference`, 180): at most about 23 000 cells for South Africa,
  Lesotho and eSwatini. A grid, not a value per quaternary: a per-quaternary
  summary would need the DWS quaternary outlines (allowed in production since
  the operator's decision of 2026-11-02, § Sources), and the boundary's own
  cells are a closer average.
- **The boundary's month** (`geo/evaporation.ts`) is the mean of the cells it
  covers, each weighted by its area on the WGS84 ellipsoid × the share of it
  inside the boundary (`geo/gridShares.ts`, the clipper of [§ Rain from the
  boundary](#rain-from-the-boundary) and [§ Cultivated area from land
  cover](#cultivated-area-from-land-cover)), rounded to 0.1 mm. Cells without
  a value (sea, or past the loaded box) are left out of both sums and the
  share of the boundary they leave is shown as coverage; below 50 %
  (`MIN_COVERAGE`) nothing is proposed. dPET's cells are centred on whole
  tenths of a degree, so the dataset row carries the grid's origin
  (`origin_lon`, `origin_lat`: 0.05°) and the clipping works in that frame.
  One summary reads at most 40 000 cells of extent (`MAX_EVAPORATION_CELLS`,
  about 480 000 km²).
- **Cited.** Each dataset row (`evaporation_dataset`) holds its kind, source,
  version, period (first and last year, or none when the source states
  none), method in words, attribution and
  grid; the panel shows them under **Source and method**. **Use** asks first
  (the confirmation says what reads the values and that a GR4J fit made
  before is marked "Forcing changed since fit", and, when the project has
  a daily A-pan record, what that record still drives: it replaces an
  accepted A-pan row on every day it covers, and GR4J stops reading it once
  a monthly PE row takes over, while demand and the dams keep it and the A-pan row;
  `useMessage`, round 4), then `POST
  /projects/:id/evaporation-from-map` with the dataset
  ([api.md § Catchment map](./api.md#catchment-map)): the server re-derives
  the 12 values from the boundary as it is, writes them into the settings,
  records one settings revision whose reason cites the dataset by its
  stable reference: its label, version and period, and where its source,
  method and credit are ("GR4J’s monthly PE from the map: 1335 mm a year of
  reference evapotranspiration (FAO-56 Penman-Monteith ET₀), area-weighted
  over the 4 grid cells the catchment boundary “Catchment” covers (100 % of
  it has values); dataset “dPET-1991-2020” (hPET v3 …, 1991–2020 monthly
  means; its source and method as the dataset records them, credit at
  /data-sources#dpet)."), which History, the run comparison and an evidence
  pack's revisions list carry. The reason is capped at 500 characters
  (`REASON_MAX`), and the full source and method don't fit it (the WRC
  Atlas's source alone is about 330, its method about 460), so they stay on
  the `evaporation_dataset` row and the `evaporation_accepted` row (181),
  which keeps the full citation; the reference always survives whole, and
  only the description before it (a long boundary name) is shortened, on a
  whole word with "…" (`fitReason`, issue #763; a run of more than 30
  characters with no space is cut where it must). The Atlas's reference ends at
  `/data-sources#atlas-apan`, a reference-ET grid's at `#dpet`, any other
  grid's at the page. A monthly PE's `source` keeps the full citation when
  it fits its 600 characters, else the reference, never a cut-off citation.
  The accepted row records the boundary it was summarised over
  (`boundary`, 273): after the boundary is redrawn, the Map's
  [Checks](#checks) and the Start data list say to propose it again (issue
  #646 F8). A monthly PE's own
  `source` names the dataset too, so a fit record and a run's settings carry
  it. The panel says when the saved row no longer holds the accepted values
  ("Typed over since"). While Settings has unsaved changes, Use waits; after
  it, the form takes the saved settings. Viewers see the proposal, not Use.
- **Datasets.** The default is a real dataset before the synthetic one, then
  the newest load; the API takes `?dataset=` (one that isn't loaded answers
  as none loaded), and the panel offers a choice when more than one is
  loaded.
- **The current season, day by day** (issue #604 R5-E). The grid's 12
  values are a climatology. For the season as it runs, add an **AgERA5
  daily reference evapotranspiration** data feed over the catchment
  (Data → Data feeds, Area: grid cells or a bounding box; the boundary's
  proposal is CHIRPS's only for now, followups.md): its daily FAO-56 ET₀ (AgERA5 v2.0 from our copy,
  NASA POWER's on the newest days) is GR4J's PE on the days it covers,
  as it stands, and this monthly row stays the PE on every other day
  ([model.md §2.4a](./model.md) *Daily reference ET*). Both are reference
  ET, so neither is converted; the feed changes nothing under pan
  coefficient × A-pan.
- **A-pan where no pan station is near**: the WRC Atlas's A-pan
  equivalent grid (Schulze and Maharaj, modelled from climate surfaces,
  [§ The evaporation grid](#the-evaporation-grid)) proposes the A-pan row as
  "modelled A-pan equivalent reference potential evaporation (WRC Atlas, not
  a measured pan)", in production too (the operator's decision of
  2026-11-08); a modelled Class-A pan grid (PenPan from NASA POWER's weather)
  proposes it as "Modelled Class-A pan (PenPan)", locally only until it is
  validated against DWS pans.
- **The CCWR A-pan grid on Demand.** Model settings → Demand → **A-pan
  from** → **CCWR A-pan (Catchment)** (until 2026-11-09 "CCWR A-pan grid
  (catchment average)") is this panel pinned to
  `Atlas-Apan-2007` (`EvaporationProposal.svelte` `dataset`,
  `evaporation/ccwrApan.ts`): no grid picker, the same proposal, Use,
  confirmation, settings revision and citation, so the catchment's one A-pan
  row (`settings.apanMm`) becomes the Atlas grid's 12 means over the
  boundary. The model still runs on one A-pan row for the whole catchment;
  the grid is only averaged over the boundary. The panel asks the API for
  that dataset by label, and a grid asked for that isn't loaded answers as
  none loaded (`dataset: null`, the loaded ones listed), not an error, so
  until it is loaded (production until issue #755, a fresh clone) the panel
  says "There’s no CCWR A-pan grid on this server yet", in plain words and
  without the operator's command, which stays here (issue #586 C5):
  `pnpm import:evaporation --apan-asc <jan.asc> … <dec.asc> --dataset
  Atlas-Apan-2007` ([§ The evaporation grid](#the-evaporation-grid)). It
  never proposes another grid in its place. Every grid picker (the
  **Grid** select here, the Map's A-pan layer) and the "came from the map"
  line name it **CCWR A-pan**. The generic **An evaporation grid (A-pan from
  the map)** choice stays, linking here: it is where any other grid is
  proposed (a PenPan A-pan grid; a reference-ET grid, which goes to GR4J's
  PE, not the A-pan row), so the CCWR option
  doesn't make it redundant.
- **Each unit's A-pan.** The next option, **CCWR A-pan (Hydrological
  Unit)**, shows each unit's monthly A-pan from the same grid beside the
  catchment average ([§ A-pan for each unit](#a-pan-for-each-unit)).

### The evaporation grid

`evaporation_dataset` and `evaporation_cell_reference` (180) are global
reference data: the **operator** loads them as the schema owner and the app
only reads them. Its A-pan grids are also drawn on the Map tab
([§ A-pan grid](#a-pan-grid)).

- **Committed: synthetic only.** `backend/fixtures/geo/evaporation.synthetic.json`
  is an invented 0.1° reference-ET grid around the seeded Sandspruit map
  (20.5–22.5° E, 34.5–32.5° S): the four cells centred on 21.3–21.4° E,
  33.6–33.7° S (the DB and e2e tests' boundary) hold a base row of 120 … 95
  mm (1 335 mm a year) exactly, the rest a fixed multiple of it, and 12 cells
  in the south-west corner have no value (the "sea"; its `_comment` gives the
  rule). `pnpm import:evaporation` with no argument loads it (`pnpm run setup`
  does), as dataset `synthetic`, and the panel marks it "Synthetic test data".
- **Real data: dPET, the operator's own download** (§ Sources: allowed, CC
  BY 4.0). `pnpm import:evaporation:fetch [first] [last]`
  (`bin/evaporation-fetch.sh`, default 1991 2020, a 30-year normal) downloads
  each year's `<year>_daily_pet.nc` (about 2.4 GB) from the University of
  Bristol's data.bris, checks its SHA-256 (recorded on the year's first
  fetch, [§ Checksums](#checksums)), reduces it to that year's monthly totals inside the
  box (`import:evaporation --reduce`, a few MB, kept in
  `~/.cache/water-management-tiles/evaporation/` so a re-run skips it),
  deletes the year, then averages the years and loads them as
  `dPET-<first>-<last>`. `EVAP_BBOX`, `EVAP_DATASET` and `EVAP_URL` override
  the box, the label and the source (checked first: a numeric box, a plain
  label, an `https://` URL; the download refuses a redirect to plain HTTP). By hand:
  `pnpm import:evaporation --reduce <dir> <year>_daily_pet.nc …` then
  `pnpm import:evaporation <dir>/*.dpet-monthly.json --dataset <label>`
  (`--source`, `--version`, `--attribution` override the dPET defaults). The
  years must run without a gap. Never commit a file or the database it
  filled.
- **An A-pan grid** (kind `apan`) loads from the fixture form
  (`{ "kind": "apan", "cellDeg", "firstYear", "lastYear", "cells": [[lon,
  lat, [Oct … Sep]], …] }`), for example the operator's own interpolation of
  station pans; such a grid names its own `--source` and `--attribution`
  (dPET's lines are never put on it). No measured A-pan grid passes D-B
  today (§ Sources).
- **The WRC Atlas's A-pan grid** (the operator's decision of 2026-11-08,
  § Sources; the client asked for CCWR's grids). Schulze and Maharaj's A-pan
  equivalent reference potential evaporation, 12 monthly grids at about 1′,
  in the Atlas of Agrohydrology 2008 zip (the same download as the Lynch MAP
  grid). These are modelled from climate surfaces, not measured pans. The
  Atlas ships ESRI binary grids on the Cape datum (Clarke 1880), so warp
  each month to WGS84 at the same 1′ cell and write it as ESRI ASCII:
  `gdalwarp -s_srs EPSG:4222 -t_srs EPSG:4326 -tr 0.0166666666667
  0.0166666666667 <month> <month>.tif`, then `gdal_translate -of AAIGrid
  <month>.tif <month>.asc` (square cells: an `.asc` with `dx`/`dy` instead
  of `cellsize` is refused; `-s_srs EPSG:4222` is needed because GDAL takes
  the grids' CRS from the `.aux` sidecar, which says WGS84, not from
  `prj.adf`, which says Cape). `pnpm import:evaporation --apan-asc <jan.asc> …
  <dec.asc> --dataset Atlas-Apan-2007` reads the 12
  grids in calendar order (`monthlyFromAsciiGrids`, the MAP grid's streaming
  `.asc` reader, `scanAsciiGrid`), keeps the cells with a value in every
  month, and loads them, or writes them with `--out`. Production loads the
  whole grid, for the country (the operator, 2026-11-08); `--bbox` is
  optional and the default box is South Africa's, which holds the whole
  Atlas grid. `--years <first>-<last>` is optional: the period a source
  states its means cover, stored and cited when given. The Atlas states none
  (Section 13.2: its A-pan maps are unchanged from the 1997 Atlas, Schulze
  1997, from regression equations fitted at more than 570 stations with at
  least 3 years of concurrent records; issue #755), so the Atlas's grid is
  loaded without it: the dataset stores no years (migration 317 lets
  `first_year` and `last_year` be null, both or neither, for an A-pan grid
  only), its method says "the Atlas states no period for its
  means: unchanged from the 1997 Atlas, Schulze 1997", the citation says
  "monthly means, no period stated by the source" and the Map layer's
  summary "means for no stated period". The grid JSON `--out` writes then
  has `"firstYear": null, "lastYear": null`; a reference-ET or PenPan file
  without years is refused. The grids must share one header; a value
  past 1 000 mm a month (a grid in tenths of a millimetre) is refused,
  naming the month and cell. Under the label `Atlas-Apan-2007` the source,
  version and attribution are always the Atlas's recorded lines (no
  `--source`), the source starts "Modelled A-pan equivalent (WRC Atlas,
  Schulze and Maharaj)" and the method says "Modelled, not measured", so no
  proposal or revision reads it as a measured pan. Twelve monthly grids
  from another source load under another label with their own `--source`
  and `--attribution`, locally only. Size, measured 2026-11-08 on an
  invented grid with every 1′ cell of the South Africa box filled (817 344
  cells, more than the Atlas's land): 74 MB of JSON, 24 MB gzipped, 17 s to
  load into Postgres, so the evaporation load's caps are 32 MiB gzipped and
  128 MiB unzipped (`referenceLoad.ts`). A boundary summary reads at most
  40 000 cells of extent (`MAX_EVAPORATION_CELLS`, about 3.3° a side at 1′):
  12 ms for a 0.5° box, 129 ms for 3.2° on that grid. The repo's test grids
  are invented (`backend/fixtures/geo/apan-asc/`).
- **No S-pan grid** (issue #738). An S-pan (Symons pan) grid kind was
  added on 2026-11-08 (migration 316) for CCWR's S-pan grids from the
  Atlas, shown as a cross-check only. On 2026-11-09 the Atlas of
  Agrohydrology 2008 turned out to ship no S-pan grids (#738 step 1), so
  the option was removed (migration 318 takes `span` back out of the
  kind's check). The client is still to say which S-pan product they meant
  (#738). WR2012's monthly S-pan per quaternary is a different feature and
  stays ([§ WR2012 evaporation by
  quaternary](#wr2012-evaporation-by-quaternary)).
- **A modelled A-pan grid: PenPan** (issue #646 item 7;
  [data-sources.md § penpan-apan](./data-sources.md#penpan-apan), blocked in
  production). Where no pan station is near, `ingest/apan_grid.py` models a
  US Class-A pan from weather. This is not the conversion "Why no
  conversion" rules out, since no pan coefficient is guessed: PenPan
  (Rotstayn et al. 2006; `ingest/penpan.py`, after McMahon et al. 2013
  Supplement S6, eqs. S6.1–S6.6) is Penman's equation for the pan itself.
  It takes the shortwave the pan and its walls catch (S6.4–S6.6, pan albedo
  0.14), the net longwave (FAO-56 eq. 39) and Thom et al.'s vapour transfer
  for a pan (S6.2), with a = 2.4. Each month runs as a steady state, and the
  model is checked against McMahon's Worked example 9 (3.66 mm/day at Alice
  Springs). The weather is NASA POWER's six daily parameters, since the copy
  holds only reference ET. `fetch` reduces them to each 0.5° point's monthly
  means a year at a time (resumable, one request a second). `grid` averages
  each calendar month's PenPan total over the years (a point needs every
  month of every year) and places it on 0.1° cells centred on x.x5°, each
  the nearest point's, so 25 cells share one point. It writes the `apan`
  form with a `model`: `name: "penpan"`, the ground albedo (0.23 by
  default) and the screen factor (1 for an unscreened pan, 0.93 for a
  bird-screened one). `pnpm import:evaporation <apan.json[.gz]> --dataset
  <label>` loads it. Its source always starts "Modelled Class-A pan
  (PenPan)" (an operator's `--source` is put after it) and the method says
  "Modelled, not measured: PenPan …", so the proposal, the revision's reason
  and the provenance row never present it as a measured pan. `validate`
  compares it with Class-A pan stations, using their 12 monthly means at
  each station's cell, and writes a Markdown report of the ratio grid ÷
  station, the bias and the RMSE, by month and overall. The operator runs
  that report on DWS stations, and production waits for it and the
  hydrologist's sign-off. Limits: POWER's 0.5° weather smooths relief and
  coasts, and the model ignores the pan's siting (a dry fetch or an
  irrigated one) and its heat storage, so one month can be off even when
  the normal holds. For scale, McMahon found PenPan ÷ pan of 1.078 over 68
  Australian stations, after their screen factor.
- **Production loading**: `pnpm import:evaporation <dir>/*.dpet-monthly.json
  --dataset <label> --out dpet.json.gz` writes the averaged grid in the
  fixture form instead of loading it, and `load-reference.yml` (kind
  `evaporation`) loads that file through the migrate Lambda
  ([deployment.md § Reference datasets](./deployment.md#reference-datasets)).
  A reference-ET grid (`et0`) loads there under any label; an A-pan grid
  only as `Atlas-Apan-2007`, the WRC Atlas's (`REFERENCE_KINDS.evaporation`
  `kindDatasets`), stored with its recorded lines and no `source` input,
  and never a PenPan grid. The release gate also refuses a PenPan key or
  label, any other A-pan key or label, and any S-pan (Symons) one, before
  the approval. The attribution, stored on the
  dataset row, is shown under every proposal (§ Sources).
- **WR2012's evaporation** is not a grid here: its WRSM2000 configurations'
  monthly A-pan and S-pan per quaternary are proposed by [§ WR2012
  evaporation by quaternary](#wr2012-evaporation-by-quaternary) (the
  operator's decision of 2026-11-03, § Sources).

## Evaporation stations

**Evaporation stations**, in Calibration → Flow calibration under
"Evaporation from the map" (issue #646 item 6, the hydrologist's F5;
`EvaporationStationProposal.svelte`), proposes the nearest DWS evaporation
station's pan record as the **A-pan**, the input dams and crops lose water to,
the way [§ Gauging stations](#gauging-stations) proposes a flow record: the
map proposes, the modeller picks and accepts.

- **What is listed.** The stations within 100 km of the catchment boundary
  (0 inside it, else to its nearest edge; `?within=` up to 300 km), nearest
  first, at most eight, each with its code, name, pan (**Class-A** or
  **Symons**), distance, record (first and last year, years, share of days
  read) and the 12 monthly means of its record beside the saved A-pan row
  (`backend/src/geo/evaporationStations.ts`). A month counts with 80 % of its
  days read, and each of the 12 needs 3 counted years, else the station
  proposes nothing and says which months are short
  ([model.md §2.3a](./model.md#23a-daily-a-pan-evaporation-engine--0380-issue-45),
  *A station's pan record*). The nearest usable station is picked first.
- **A Class-A pan** proposes its means as the A-pan row and, ticked by
  default, its daily record as the daily A-pan series **`DWS <code>`**
  (kind `evap_apan_mm`, which replaces the monthly row on every day it
  covers). A project that already holds another daily A-pan series is
  refused that part (409; a run reads one series of a kind): delete it on
  the Data page first, or untick it and use the means only.
- **A Symons pan** reads S-pan, so its means become A-pan only through the
  S→A equation the user picks, **WR90** or **Taljaard (2023)**, both the
  published S ← A equation inverted; none is picked for them, Taljaard's
  warning that they "cannot be inverted" is shown beside the choice, and an
  equation that would rest on its intercept (a month under its floor) is
  disabled with the month named (model.md §2.3a). Its daily record is never
  written: the equations are monthly.
- **Use** (editors; "Saves now") asks first, then
  `POST /projects/:id/evaporation-from-station`
  ([api.md § Catchment map](./api.md#catchment-map)): the server re-reads the
  station and re-derives the means, writes the A-pan row as one settings
  revision whose reason cites the station, its pan, its distance, the
  months the means came from, any conversion (its equation by name) and the
  dataset's source (last and always whole: the conversion note before it is
  what gets shortened to fit the reason's 500 characters, and a source past
  half of them is cited as the dataset's label and a `/data-sources` link,
  its text staying on the station's row; issue #763), which History, run comparison and an evidence pack's
  revisions carry, and writes the daily series when asked (queueing a
  re-run and automatic calibration as any new series does). While Settings
  has unsaved changes, Use waits. A Class-A or Symons pan only: the
  dam-evaporation preset (Settings → Demand) still converts the A-pan row to
  S-pan for the dams where the project uses one.
- **Who sees it.** A viewer's read; a farmer gets 403 and a non-member 404.

### Evaporation-station dataset

`evaporation_station_reference` (274) holds each station with its whole
verified daily record (one array of mm a day, `NULL` for a day not read). The
**operator** loads it as the schema owner; the app only reads it.

- **Committed: synthetic only.** `backend/fixtures/evaporation-stations/`
  holds four invented stations in drainage region **Z** (DWS has none) round
  the Sandspruit example's boundary, each reply marked "SYNTHETIC" and
  "INVENTED", written by
  `pnpm -C backend exec tsx scripts/gen-evaporation-stations-fixture.ts`
  (a fixed seed): `Z1E001`, a Class-A pan inside the boundary, 2014–2017;
  `Z1E002`, a Symons pan nearby, 2010–2013, whose July S-pan sits between
  the two equations' floors (Taljaard converts it, WR90 refuses); `Z1E003`,
  a Class-A pan with under two years (too short); `Z2E001`, about 200 km off
  (outside the default radius). `pnpm import:evaporation-stations` with no
  argument loads them as dataset `synthetic`; the panel marks them
  "Synthetic test data". `pnpm run setup` loads them; the DB and e2e tests load
  them themselves.
- **Real data: the operator's own request to DWS, once the permission covers
  it** (§ Sources: blocked). DWS publishes a weather station's verified
  daily records (an `E` code, `A2E001`) on the same `HyData.aspx` pages as
  river flow (`SiteType=MET`); its per-area station lists
  (`Verified/dwafapp2_wma/WMA*_Met.pdf`) mark each evaporation record `[A]`
  Class-A or `[S]` Symons. The reader (`geo/dwsEvaporation.ts`) takes the
  flow page's layout with the value column named for evaporation in mm; the
  site answers our network with HTTP 403, so it is tested only against the
  invented replies, and refuses a page whose header or unit block says
  anything else. Load with
  `pnpm import:evaporation-stations stations.csv --records <dir> --dataset "DWS 2026-11" --source "<DWS reply reference, date>"`:
  the CSV is `code,name,pan,lat,lon[,source]` (pan `A`/`S`, decimal
  degrees), and each station's reply is a file in `<dir>` whose name starts
  with its code. A load replaces every row of its dataset in one
  transaction; stations it can't take are listed as skipped. Load real
  records into your own database only, and never commit them.
- **Production loading is refused** until DWS's permission covers
  evaporation station records: the reference-load kind
  `evaporation-stations` is blocked in both the release gate
  (`scripts/release/map-data-gates.mjs`, which offers only the allowed
  kinds) and the migrate Lambda (`backend/src/geo/referenceLoad.ts`
  `REFERENCE_KINDS`), and the `dws` kind takes only a river gauge (`H`)
  code and a flow table, so a pan record can't arrive as flow
  ([deployment.md § Reference datasets](./deployment.md#reference-datasets);
  followups.md, *Decision: DWS evaporation station records*).

## WR2012 evaporation by quaternary

Model settings → **Demand** → **A-pan from**, beside the A-pan row's
**Paste from a spreadsheet…**, chooses how the row is filled
(`evaporation/spanEntry.ts` `APAN_SOURCES`; a view choice, never saved):
**Typed or pasted A-pan** (as before), **WR2012 Pitman configuration, per
quaternary** (`Wr2012EvaporationProposal.svelte`), **Typed or pasted S-pan,
converted (WR90 / Taljaard)** (`SpanEntry.svelte`), **CCWR A-pan
(Catchment)** ([§ Evaporation from the map](#evaporation-from-the-map)
pinned to `Atlas-Apan-2007`), **CCWR A-pan (Hydrological Unit)** ([§ A-pan
for each unit](#a-pan-for-each-unit)), and links to [§ Evaporation
stations](#evaporation-stations) and [§ Evaporation from the
map](#evaporation-from-the-map), which stay on Calibration. The three panels
are lazy: they load only when picked.

**WR2012 Pitman configuration, per quaternary.** WR2012's WRSM2000 (Pitman)
network configurations give, per quaternary, the runoff module's 12 monthly
Symons-pan (S-pan) depths and the irrigation module's 12 monthly Class-A pan
(A-pan) depths ([§ Quaternary evaporation](#quaternary-evaporation)).

- **What is listed.** One row per quaternary the catchment boundary
  overlaps: its code, share of the catchment's area, WR2012's evaporation
  zone and MAE (context from the quaternary spreadsheets: the MAE against
  the S-pan total is a check of the two sources), the S-pan and A-pan
  totals, A ÷ S, and how its runoff and irrigation modules agree ("2 of 3
  agree; others 1 620 mm", flagged; the row most modules give is used).
  Then the monthly table: each quaternary's A-pan (when there are several),
  the catchment's S-pan and **proposed A-pan**, the area-weighted means over
  the quaternaries that have each row, and the saved A-pan. The shares come
  from a grid of 128 cells along the boundary's longer side: each cell's
  part inside the boundary goes to the quaternary its centre lies in, so a
  share is good to about one cell's width along each divide inside the
  catchment (`backend/src/geo/wr2012Evaporation.ts`). The part of the
  catchment in quaternaries without an irrigation module, or in none, is
  said and left out of the mean.
- **A-pan as it stands.** The irrigation modules give A-pan, the model's own
  input, so nothing is converted. A quaternary with S-pan but no irrigation
  module (about 10 of the 327 in WMAs 16–19) proposes no A-pan: the row says
  "None: no irrigation module gives its A-pan, only S-pan", and a catchment
  with no A-pan at all is told to convert the S-pan under **Typed or pasted
  S-pan, converted**, with the equation the user picks; it is never
  converted silently.
- **Use** (editors; "Saves now") asks first, then
  `POST /projects/:id/evaporation-from-wr2012`
  ([api.md § Catchment map](./api.md#catchment-map)): the server re-reads the
  quaternaries, their evaporation and the boundary and re-derives the shares
  and the means (it takes no numbers from the browser), and writes
  `settings.apanMm` as one settings revision whose reason names the dataset,
  each quaternary with its share (and where its irrigation modules
  disagree), how many module files the rows came from, any part left out,
  the S-pan total and the source. The source comes last and is kept whole
  (a long quaternary list before it is what gets shortened to fit the
  reason's 500 characters; a source past half of them is cited as the
  dataset's label and `/data-sources#wrc-water-resources`; issue #763).
  While Settings has unsaved changes, Use waits.
- **Dam evaporation.** The WR90 lake-factor presets (Settings → Demand)
  start from the A-pan row and turn it back into S-pan with the WR90 or
  Taljaard (2023) equation (`lakeFactorPresets.ts`, S = a × A + b), not with
  the runoff modules' S-pan, so the S-pan they assume differs from the row
  shown here by those equations' fit (the inverted equations give A ÷ S of
  about 1.2 at summer depths and more in winter; the synthetic rows are
  about 1.27 over the year).
- **Catchment-wide only.** The A-pan row is one row for the catchment, as the
  engine reads it.

**Typed or pasted S-pan, converted.** Twelve S-pan months (a WR90 table, a
report), typed or pasted from a spreadsheet row or column (**Fill the
months**), become A-pan only by the inverted equation the user picks, WR90 or
Taljaard (2023), with the same floors and warning as a Symons station
([§ Evaporation stations](#evaporation-stations)); an optional note says
where they come from. **Use** saves through
`POST /projects/:id/evaporation-from-span` as one revision giving the months,
the note and the equation; the months and the equation are kept whole, and
only a long note is shortened to fit the reason's 500 characters (issue
#763).

- **Who sees them.** A viewer's read; a farmer gets 403 and a non-member 404.

### Quaternary evaporation

`quaternary_evaporation` (310) holds, per dataset and quaternary code, the
12 monthly S-pan and 12 monthly A-pan depths (either may be missing) and their
provenance: how many modules named the quaternary, how many agree with the row
kept, the others' annual totals and the module file names. The **operator**
loads it as the schema owner; the app only reads it. It is joined to the
outlines by code, so either can be reloaded alone.

- **Committed: synthetic only.** `backend/fixtures/geo/quaternary-evaporation.synthetic.csv`
  gives the six region Z quaternaries invented rows (A ÷ S about 1.27);
  `Z01B`'s runoff modules disagree (2 of 3) and `Z02C` has S-pan only.
  `pnpm import:quaternary-evaporation` with no argument loads it as dataset
  `synthetic` (`pnpm run setup` does).
- **Real data: the WRSM2000 network configurations** (WR2012, WRC 2015; the
  operator's copy for WMAs 16–19). `scripts/wbt-import/wrsm_evaporation.py`
  (Python stdlib) walks the network folders and zips, nested ones included:
  `python scripts/wbt-import/wrsm_evaporation.py <folders or zips> --out evaporation.csv`.
  It reads each runoff module (`…RU<n>.DAT`, line 4: 12 S-pan months, October
  first) and irrigation module (`…RR<n>.DAT`, line 8: 12 A-pan months; line 7
  is a factor row, line 9 crop factors), the quaternaries from line 1's label
  (`'Z40A,B'`, `'CR Z24G-K'`, `'Runoff Z22F High MAP'`, `'forestry Z10Da'`,
  lower-case `'fdam irrg z40b'`: lists, ranges, a lower-case part letter).
  It skips, counting each: a flat placeholder row (all 12 the same), a total
  outside 300–4000 mm, a row that isn't 12 numbers, a label naming no
  quaternary (forestry, alien vegetation sub-modules), and the same file met
  twice (by content). Where modules disagree it keeps the row most give
  (ties: the first by file name) and lists the others. The other modules
  (reservoirs, river reaches) repeat the S-pan with lake factors and are not
  read. Then
  `pnpm import:quaternary-evaporation evaporation.csv --dataset WR2012-WRSM2000`.
  The CSV's columns: `code,wma,span_total_mm,span_oct…span_sep,apan_total_mm,apan_oct…apan_sep,apan_over_span,span_modules,span_agree,span_other_totals,apan_modules,apan_agree,apan_other_totals,span_files,apan_files`;
  the loader needs `code` and the 24 month columns, refuses a row (named)
  with a bad or repeated code, a month missing or outside 0–1000 mm, or
  neither row, and replaces the dataset in one transaction
  (`backend/src/geo/loadQuaternaryEvaporation.ts`). Never commit the CSV.
- **Production loading**: `load-reference.yml` kind
  `quaternary-evaporation` reads the same CSV from the private reference
  bucket ([deployment.md § Reference datasets](./deployment.md#reference-datasets));
  every row is stored with the recorded credit, "WR2012 (WRC 2015), WRSM2000
  network configurations, WMAs 16–19: monthly S-pan (runoff modules) and
  A-pan (irrigation modules).", unless the load gives its own source.

## Hydrological units layer

The Map tab's **Hydrological units** layer (`layers=units`, a toggle in the
Layers box, in the URL so Back undoes it) outlines each unit's polygon over
the features and writes the unit's name on it. A unit's polygon is a farm
parcel (`farm_parcel`) linked to the unit: its sub-catchment, as Start from
the map saves one and an upload of sub-catchments brings in ([§
Uploads](#uploads); a QGIS file whose names are only in `layer` links by
them). The label is the linked unit's name, else the polygon's own, placed
at a point inside the polygon (`mapLayers.ts` `unitLabels`, `pieces.ts`
`interiorPoint`), so a concave unit's name lands on it. The Layers box lists
the units by name, each with its polygon's own name when it differs and its
area; a name in the list shows its polygon on the map and in the card. The
names are written on the map only with glyphs configured ([§ Labels](#labels));
without them the outlines are drawn and the list is where to read the names.
Nothing is fetched: the layer reads the features already loaded.

The same polygons are the units' shapes on the Allocations tab's map (issue
#510, [allocations.md § The map](./allocations.md#the-map)): each unit's
linked parcels, shaded by its modelled use ÷ registered volume over this
basemap (`basemapStyle`, in the app's theme), with MapLibre loaded the same
way (`maplibre.ts`, a dynamic import of a dynamic import). A unit with no
linked parcel is listed under that map instead, so drawing and linking a
unit's area here is what puts it on that map too.

## MAP grid

The Map tab draws two mean annual precipitation grids, each its own layer
and tick box in the Layers box (`mapLayers.ts` `MAP_GRIDS`), as the A-pan
grid is: the **WAAS 2007 MAP** (`layers=mapgrid`, dataset
`WAAS-SWCape-2007`, the Southwestern Cape surface) and, under it, the **CCWR
MAP** (`layers=ccwrgrid`, dataset `Lynch-2004`, the Lynch (2004) national
grid the WRC Atlas distributes). The WAAS 2007 MAP kept the id the single
"MAP grid" layer had before the CCWR MAP came beside it (2026-11-09), so a
view shared or saved with `layers=mapgrid` opens the same grid. Each layer
draws its grid's points in the map's view, each a dot coloured on the one
light-to-dark blue ramp by its MAP (`mapStyle.ts` `MAP_RAMP`, so both grids'
values read on one key) and labelled with its value in whole mm ("812 mm";
labels thin themselves where they would overlap each other, and need
glyphs). The WAAS 2007 MAP's dots are ringed in the halo colour with the
value under them; the CCWR MAP's, the same size, are ringed in the text
colour (a bolder ring) with the value to their left (`mapGridLayers`), so
with both on each dot says which grid it is and no label takes the other
grid's side, nor the A-pan grid's (above): the CCWR MAP lies on the Atlas's
1′ cells as the A-pan grid does, its dot inside that grid's ring. Both on at once is a comparison, not one field:
the two surfaces can differ by tens of percent in mountain catchments. MapLibre never thins a label
against the dots, so the label layer starts at the zoom where one of the
drawn grid's cells is 31 px tall (`mapGridLabelMinZoom`, from the grid's
cell size, at the equator: z11.1 for 0.01°, z10.4 for 1′, z14.6 for
100 m) and each label fits in the gap under its own point; further out the
map shows the dots alone, read by their colour (PR #579). Under each tick
box the Layers box says, by the layer's own name, how many points are in
view, from which grid, at what cell size, and their range ("396 points in
view from Lynch-2004 (0.017° cells): 449 mm to 799 mm."), then
**Synthetic test data, never real rainfall.** for a synthetic grid, then
where the values show ("Each point’s value shows under it once you zoom in
far enough for it to clear the next row of points.", "to its left (the dots
with the bolder ring)" for the CCWR MAP; or, with no fonts, that the points
show without their values), then the grid's source line. Its loading, zoom
in, error (with **Try again**), too dense and empty lines and its line in
the box's status region name the layer too ("Loading the CCWR MAP…").

- **Each layer is one grid, pinned.** Each asks for its own dataset by
  label and never another, so there is no grid picker; a view never mixes
  two grids in one layer: a 100 m provincial surface and the 1.7 km
  national one can differ by tens of percent in mountain catchments, where
  the national grid's regression has few stations to lean on. Check
  whichever grid is used against the catchment's own gauges.
- **A grid that isn't loaded is said, not an error.** The server answers a
  label it hasn't loaded as none loaded (`dataset: null`, the loaded ones
  still listed, each with its `synthetic` flag).
- **Locally, the synthetic grid stands in.** A fresh clone or a dev laptop
  has only the committed synthetic grid (`pnpm run setup` loads it), so
  where a layer's own grid isn't loaded but the synthetic one is, the layer
  asks again for the synthetic grid and draws it in its place
  (`mapGridLayer.svelte.ts` `standIn`, client side: the route stays one
  grid per answer, and its `dataset` names the grid the cells are from).
  The box says so: its summary names `synthetic` and **Synthetic test
  data, never real rainfall.**, its source line starts "No WAAS 2007 MAP on
  this server; showing the synthetic test grid in its place.", its status
  line reads "396 synthetic test points shown.", never counting them as
  the layer's own, and the map credits nothing. Only the synthetic grid ever stands
  in, never another real grid (a WAAS 2007 MAP beside a loaded Lynch-2004
  draws nothing). Production never has it: a production load refuses the
  label `synthetic` (`geo/referenceLoad.ts`, and the release gate's
  `scripts/release/map-data-gates.mjs`) and takes only the two allowed
  labels, so there a layer whose grid isn't loaded says "There’s no CCWR
  MAP on this server yet, so there is nothing to draw." in plain words, no
  command (issue #586 C5). Any grid imported locally under another label is
  never drawn on the map; it still serves the Settings proposals of each
  unit's MAP ([§ MAP for each unit](#map-for-each-unit)), which pick from
  every loaded grid. To see a layer draw its own grid locally, import one
  under its label (`pnpm import:map-grid <grid.asc> --dataset Lynch-2004
  --source "…"`). The e2e spec draws both layers through the synthetic
  stand-in, and answers the layer's request with the synthetic grid's cells
  under a real grid's lines only to check the map's credits
  (`e2e/tests/map-layers.spec.ts`).
- **The view decides what is asked.** `GET …/map/map-grid?bbox=&dataset=`
  ([api.md § Catchment map](./api.md#catchment-map)) with the view snapped
  out to 0.02° (`mapGridViewBbox`), at most 2° a side; past that, "Zoom in
  to see the WAAS 2007 MAP (to about 2° across)". A view holding more than 5 000 of the grid's points
  (counted from the grid before any read) comes back `tooDense`: "This view
  holds more than 5 000 of the grid’s points: zoom in to see them." A 100 m
  grid shows from about a 7 km view; the national grid's points across a
  whole catchment.
- **The data** (`rain_map_dataset`, `rain_map_cell_reference`, migration
  207; [data-model.md](./data-model.md)): one row per grid and one per cell
  with a value, keyed by the cell's south-west indices, like the evaporation
  grid. `pnpm import:map-grid` loads one, as the schema owner, replacing its
  dataset: with no argument the committed synthetic grid (invented rainfall
  on 0.01° cells over region Z and over the synthetic DEM's catchment from
  20.5° E, so Start from the map proposes each unit's MAP offline; `pnpm
  gen:map-grid-fixture` writes it, `backend/scripts/map-grid-fixture.ts`;
  `pnpm run setup` loads it), else `<grid.asc> --dataset <label>
  --source "<product, author, year>" [--version …] [--attribution …]
  [--bbox w,s,e,n]`, an ESRI ASCII grid in WGS84 degrees (`gdal_translate
  -of AAIGrid`; a grid on the Cape datum, as the Atlas's is, is reprojected
  first with `gdalwarp -s_srs EPSG:4222 -t_srs EPSG:4326`). A 100 m
  provincial surface is millions of cells: load the box around the
  catchments with `--bbox`. A projected grid, a short or long row and a
  value past 20 000 mm are refused, naming the line.
- **Licences, grid by grid** ([§ Sources](#sources)). Each surface's terms
  are its own owner's, so production allows MAP grids dataset by dataset
  (`geo/referenceLoad.ts` `REFERENCE_KINDS['map-grid'].datasets`, and the
  release gate's `DATASETS`; issue #560). The **Southwestern Cape surface
  (WAAS, 2007)** is allowed by the operator's decision of 2026-10-23 (its
  terms are not stated; [legal/map-data-licences.md §
  3.3b](./legal/map-data-licences.md#33b-the-southwestern-cape-map-surface-waas-the-operators-decision-added-2026-10-23)):
  a production load takes it only as dataset `WAAS-SWCape-2007`, from the
  JSON `--out` writes, and stores its source, version (`v1.1 (March 2007)`)
  and credit line from that table, never the file's or a `source` input.
  The **Lynch (2004)** national grid, from the WRC Atlas, is allowed by the
  operator's decision of 2026-11-08 accepting the licence risk (its portal
  lists CC BY-SA 4.0 and "No License Provided" at once; [legal/map-data-licences.md § 3.3e](./legal/map-data-licences.md#33e-the-wrc-atlass-map-and-a-pan-grids-the-operators-decision-added-2026-11-08)):
  a production load takes it only as dataset `Lynch-2004`, version `Atlas
  of Agrohydrology 2008 (Lynch 2004 surface)`, with the Atlas's citation as
  its credit. Any other surface stays blocked: a load naming another label
  is refused with the allowed list. Locally any grid loads (`pnpm
  import:map-grid`), never committed.
- **Credit.** While a layer draws the Southwestern Cape surface's points
  (a grid whose attribution is its credit line), the map's attribution
  control lists the short "MAP grid: WAAS (2007), Beuster Clarke &
  Associates", linking to the authors' line whole on
  `/data-sources#waas-map`, and while one draws the Lynch grid's, "MAP grid:
  Lynch (2004), WRC Atlas", linking to `/data-sources#lynch-map`; with both
  on and drawing, both ([§ Credits on the map](#credits-on-the-map));
  the Layers box's source line gives the whole line too, and
  a grid whose attribution differs from its source adds "Credit: …".
- **Production file.** `pnpm import:map-grid <grid.asc> --dataset
  WAAS-SWCape-2007 --source "…" --bbox w,s,e,n --out <file.json.gz>` cuts
  the WAAS surface to the client's area; the Atlas's `gmap` (warped to WGS84
  first) loads whole, for the country (the operator, 2026-11-08): `--dataset
  Lynch-2004 --source "…" --out <file.json.gz>`, `--bbox` optional. Every 1′
  cell of the South Africa box is 817 344 cells, 22 MB of JSON, 4 MB
  gzipped (measured 2026-11-08), well inside the load's 200 MiB caps; the
  Map layer reads at most 5 000 points a request over at most 2° a side
  (`MAP_GRID_LAYER_MAX`, `MAP_GRID_BBOX_MAX_DEG`). It writes the grid in the
  fixture's JSON form (each cell by
  its centre, `rainMapToJson`) instead of loading it; the recipe is
  [deployment.md § Reference datasets](./deployment.md#reference-datasets).
  The load records the file it read (`reference_load`, migration 238).
- **Read by the model through the units' MAP.** Under Settings → Flow
  generation, Per unit ([model.md §2.4h, §2.4i](./model.md)) a unit's MAP sets the level of its rain;
  Settings can take each unit's MAP from a loaded grid ([§ MAP for each
  unit](#map-for-each-unit)). The layer shows the grid so its values can be
  checked against the units and the gauges first.

## MAP for each unit

Settings → Flow generation, **MAP from the grid** (issue #482
follow-up; `geo/unitMap.ts`, `geo/unitMapRoutes.ts`): each land unit's mean
annual precipitation from one of the loaded MAP grids ([§ MAP
grid](#map-grid)), proposed beside what its form holds, and written to the
units' `mapMm` / `mapSource` only when an editor uses it.

The unit's own form chooses it too: **Source of the MAP** is **WAAS 2007
MAP** (`WAAS-SWCape-2007`), **CCWR MAP** (`Lynch-2004`) or **Typed by
hand**. Each grid shows this unit's MAP from that grid's proposal, or is
disabled with the proposal's reason, and picking one applies it to this unit
(`nodeIds`) through the same POST, so it is recorded exactly as below. The
one-grid rule holds there as here: with other units on another grid it asks
to switch them too (Yes applies the picked grid to this unit and them in one
change), and a grid that
doesn't cover a unit on another grid can't be picked until that unit's MAP
is typed by hand or cleared ([ui.md § Network](./ui.md), the unit form's
MAP). Units typed by hand, or with no MAP, are no grid's, so they don't
mix and keep theirs by default (the operator's decision, 2026-11-09: "Keep
the typed MAP but let the user have the option of replacing with the grid
MAP"). Whenever the picked grid covers such other units, its question
(the switch, "Replace the typed MAP?", or "Use <grid> for <unit>?") carries
an unticked checkbox, "Also replace the typed MAP of N units with the <grid>
MAP", listing each one's current value → the grid's; ticked, they join the
same apply's `nodeIds`, so it is still one change in History. Units the grid
doesn't cover are named under it and kept: there is no grid value to give
them. The backend needs nothing new: those units are in the proposal's
`units` with their `current` MAP, and the apply takes any covered unit. The short names live in one constant, `frontend/src/lib/components/map/mapGridNames.ts`
`MAP_GRID_NAMES`; the full citation stays where a source is cited.

- **Which units and polygons.** Land units only (farm nodes with an area
  above 0), each over its polygon as for its rain ([§ Rain for each
  unit](#rain-for-each-unit)): the area feature its area came from (a parcel
  or an *other* area, issue #646 F1), else its only parcel. A unit with no
  polygon is listed as without one; one with several parcels and none its
  area is refused until one is chosen.
- **The mean.** Over the grid cells the parcel touches, each weighted by the
  share of the cell inside it (exact clipped overlap, `gridShares.ts`) × the
  cell's area on the ellipsoid (which carries the cos latitude), as the
  evaporation from the map averages over the boundary; cells without a value
  are left out of both sums, and the result is rounded to whole mm. A unit
  with values over less than 90 % of its parcel (`MIN_UNIT_COVERAGE`, kept
  by the operator on 2026-10-09, issue #500 item 8) is not covered by that
  grid; nor is one whose bounding
  box spans more than 100 000 of its cells (a 100 m grid over a unit about
  30 km across), which is refused before any read; nor are the units past
  1 000 000 cells of one grid in one request (their boxes summed); nor is
  one whose MAP falls outside the 1–12 000 mm a unit's MAP takes (the
  engine's `mapMmError`, which `PUT /model` applies).
- **One grid for the whole project, never a mix** (the user's call). Two
  grids can differ by tens of percent in mountain catchments, so units' MAPs
  from two of them would not compare. The grid proposed is the finest real
  grid that covers every unit with a parcel; when none does, the real grid
  covering the most (the finest of those), with the units it misses listed
  and **never filled from another grid**. The synthetic grid is proposed
  only when no real grid covers any unit, so invented rainfall never wins
  over a real grid by covering more. Every loaded grid is listed with how many units it
  covers and which it misses, and the panel's **Grid** picker asks for
  another (`?dataset=`).
- **Use.** Writes each covered unit's MAP (all of them, or the `nodeIds`
  asked for) and its source, `<grid label> <version>, area-weighted mean over
  the unit’s parcel, <n> cells`, as one model change (a `model_put`
  revision in History citing the grid, its cell size and source). A unit
  already holding that MAP from that grid is unchanged, and an apply that
  changes nothing records nothing. An apply that would leave a unit with a
  MAP from another grid (one this panel wrote, recognised by its source
  line: the engine's `unitMapSource` writes it and `unitMapGridOfSource`
  reads it back, in `project.ts`, shared with the unit form) is refused (`grid_mixed`): use the grid that covers every unit, or
  clear that unit's MAP on its form first. A MAP typed in by hand is no
  grid's and is never touched by an apply that leaves its unit out.
  Each unit's polygon as it stood is recorded with its MAP
  (`node.map_polygon`, 273); a model save that changes the MAP clears it.
  A unit whose polygon has another outline since is not "the same" any more
  (applying again records the new outline), and the Map's
  [Checks](#checks) and the Start data list flag it (issue #646 F7).
- **Coverage shown below 100 %** (issue #500 item 8). A unit covered over
  90–100 % of its parcel gets a MAP from the part the grid has values on, so
  the panel shows its coverage under the proposed MAP ("93.3 % covered",
  rounded down so a partial unit never reads 100 %): the MAP stands for the whole parcel, and a missing strip on a
  ridge can read it low. A unit covered in full shows no figure.
- **The MAP's own period.** A grid's MAP is a long-term mean over its own
  years, not 1991–2020; a unit's CHIRPS level (k_unit) carries the
  difference ([model.md §2.4h *The MAP's own
  period*](./model.md#reference-gauge-engine--1800-issue-500)). Name the
  grid and its study in the dataset's source, so a unit's MAP source line
  says which surface it came from.
- **The citation.** The panel's source and method cites the grid as
  "<source> (<version>; dataset “<label>”, <cell size>° cells).", then its
  attribution only when that differs from the source, ignoring spaces and a
  trailing stop (`unitMapProposal.ts` `gridCitation`, PR #579): `pnpm
  import:map-grid` stores the source as the attribution when none is given,
  and the Southwestern Cape surface carries its credit line as both, so the
  line is cited once, not twice, as the Layers box drops it ([§ MAP
  grid](#map-grid)).
- **The synthetic grid** proposes invented values, marked as such; the
  units' MAP from it is for development and tests only.

## A-pan for each unit

Model settings → Demand → **A-pan from** → **CCWR A-pan (Hydrological
Unit)** (the operator's choice of 2026-11-09, beside **CCWR A-pan
(Catchment)**) shows the panel **CCWR A-pan (Hydrological Unit)**
(`UnitApanTable.svelte`, its own lazy chunk;
`geo/unitApan.ts`, `geo/unitApanRoutes.ts`, `GET …/map/unit-apan?dataset=`,
[api.md § Catchment map](./api.md#catchment-map)): each hydrological unit's
12 monthly A-pan means, area-weighted over the unit's outline, beside the
catchment average, with each unit's year and its difference from the
catchment's year (%), and a line saying how far the units spread ("The 3
units the grid covers range from −4.2 % to +6.0 % of the catchment's
year."). It is there so the hydrologist can judge whether units differ enough
to matter. A viewer reads it too.

- **Use for each unit** (editors, "Saves now", asks first; `POST
  …/map/unit-apan`) saves each covered unit's 12 months into
  `settings.apanUnits` with the option itself (`settings.apanBasis:
  'units'`), as one settings revision citing the grid by its reference, as
  Evaporation from the map's does (the left-out unit names are what gets
  shortened to fit; `settings.apanUnits.source` keeps the full citation when
  it fits, issue #763) (History). The model
  then runs each unit on its own A-pan (engine ≥ 1.117.0, [model.md
  §2.3b](./model.md)): crop demand, its dam's evaporation and its GR4J PE; a
  unit left out of the table, and a dam outside every unit, on the covered
  units' area-weighted mean. Picking the option is a settings change too
  (the save bar), so a project can choose it before any unit has a row; the
  run then reads the A-pan row and says why. Use doesn't wait for that one
  change, only for other unsaved settings. Picking any other **A-pan from**
  source puts the basis back to the catchment row; the units' rows stay
  saved. A line under the table says what the settings hold.

- **Taken as each unit's MAP is** ([§ MAP for each unit](#map-for-each-unit)):
  the unit's outline is the area feature its area came from, else its only
  parcel (`feeds/fromUnits.ts` `unitParcel`); each cell weighs its area on
  the ellipsoid × the share of it inside the outline, cells without a value
  are left out of both sums, and the 12 months are each rounded to 0.1 mm. The
  catchment row is the boundary's average over the same grid, as the panel
  above proposes it ([§ Evaporation from the map](#evaporation-from-the-map)).
- **Never filled from elsewhere.** A unit the grid covers under 90 % of its
  outline (the unit MAP's `MIN_UNIT_COVERAGE`), one without an outline and
  one with several parcels none of which is its area are listed under the
  table with the reason.
- **Bounded reads**, the unit MAP's caps: at most 100 000 cells in one
  unit's box (`MAX_UNIT_MAP_CELLS`) and 1 000 000 in one request
  (`MAX_GRID_CELLS_PER_REQUEST`); a unit past either is listed with why.
- **Not loaded.** A grid that isn't loaded on the server (or isn't an A-pan
  grid) answers `dataset: null`, and the table says "There’s no CCWR A-pan
  grid on this server yet, so there is nothing to compare." Locally the
  invented 1′ grids load under a label of their own, never the CCWR's:
  `pnpm import:evaporation --apan-asc backend/fixtures/geo/apan-asc/apan-*.synthetic.asc
  --dataset <label> --source "…" --attribution "…"`, and `GET
  …/map/unit-apan?dataset=<label>` reads them. The e2e database keeps no
  A-pan grid (it would become every evaporation spec's default), so the e2e
  spec stands in for the answer; `geo/unitApan.db.test.ts` covers the server.

## A-pan grid

The Map tab's **A-pan grid** layer (`layers=apangrid`, beside the **WAAS
2007 MAP** and the **CCWR MAP**, toggled on its own) draws one loaded A-pan
evaporation grid ([§ The evaporation grid](#the-evaporation-grid):
`evaporation_dataset.kind` `apan`) the way the MAP grid layers draw theirs
([§ MAP grid](#map-grid)): a dot
per cell centre in view, coloured by its value, labelled with it in whole mm
from the zoom where a label clears the next row (`mapGridLabelMinZoom`, from
the grid's cell size), with the same view snapping, caps and messages.

- **The year or a month.** The Layers box's **Show** picker offers **Year
  (total)** (the default: the 12 monthly means summed) and then the months
  October to September, the water-year order the rest of the app shows months
  in. The dots are coloured by the value a year (a month's value × 12), so a
  month reads on the same ramp (`mapStyle.ts` `APAN_RAMP`, yellow to dark
  orange, apart from the MAP grid's blues and ringed in the halo colour). The summary names what the values are ("mm a
  year", "mm in January (mean)"), the grid, its cell size and period, and the
  range in view.
- **What the values are, said under them.** The source line starts with the
  server's words for the grid's values (`evaporation.ts` `evaporationLabel`):
  for the WRC Atlas's grid, "Modelled A-pan equivalent reference potential
  evaporation (WRC Atlas, not a measured pan)." (`evaporationGrid.ts`
  `evaporationGridWhat`). Then the source and, when it differs, the credit.
- **Drawn together.** Grids on the same cells (the Atlas's MAP and A-pan
  grids are both its 1′ grid) draw as rings round one centre: the A-pan dot
  is larger and lower, the MAP dot on top; the A-pan value sits above its
  dot, the MAP value under its own.
- **No S-pan grid layer.** One was added on 2026-11-08 and removed on
  2026-11-09: the WRC Atlas has no S-pan grids (issue #738).
- **The view decides what is asked.** `GET
  …/map/evaporation-grid?kind=&bbox=&dataset=&month=` ([api.md § Catchment
  map](./api.md#catchment-map), `geo/evaporationLayerRoutes.ts`) with the view
  snapped out as the MAP grid's (`mapGridViewBbox`), at most 2° a side and
  5 000 points an answer (the MAP grid's caps; the Atlas's 1′ grid fits about
  1.2° each way); a view, dataset or month asked once is answered from the
  layer's cache (`evaporationGridLayer.svelte.ts`). Viewer and up, as the MAP
  grid.
- **One grid at a time.** With more than one loaded, a **Grid**
  picker chooses; the default is the proposals' (a real one before the
  synthetic, then the newest load).
- **None loaded.** The toggle is offered either way; turned on, it says "There’s
  no A-pan grid on this server yet, so there is nothing to draw" (no
  command: that is the operator's, below; issue #586 C5).
  The repo ships no A-pan grid that setup loads: locally, load the
  invented monthly grids with `pnpm import:evaporation --apan-asc
  backend/fixtures/geo/apan-asc/apan-{01..12}.synthetic.asc --dataset
  synthetic-apan --years 1950-1999 --source "Invented" --attribution
  "Invented"`. A real
  (not `synthetic`) A-pan label becomes the default of every A-pan proposal,
  so drop it again (`DELETE FROM evaporation_dataset WHERE dataset = …` as
  `pnpm dev:db:psql`) before working on Evaporation from the map.
- **Reference ET isn't drawn.** An `et0` grid (dPET) is no pan, and a layer of
  it beside the pans would read as one more: it stays on Evaporation from the
  map, where its proposal says what it is.
- **Credits.** While a layer draws points of the WRC Atlas's grid (its stored
  attribution), the map credits it ([§ Credits on the map](#credits-on-the-map):
  `atlas-apan`).

## CHIRPS grid

The Map tab's **CHIRPS grid** layer (`layers=chirps`) draws CHIRPS v3's
0.05° cells in the map's view, each a thin dashed square in an orange apart
from the other overlays, with its centre as a ringed dot: where CHIRPS gives
its daily rainfall, and so which cells a unit's CHIRPS rain comes from
([§ Rain from the boundary](#rain-from-the-boundary)). The grid is built
in the browser from its definition (corners on whole multiples of 0.05° from
180° W, 60° N; `mapLayers.ts` `chirpsCells`): no data is read, so the points
carry no values. The Layers box says how many are in view; past 2 500
(about a 2.5° view) it says to zoom in.

## DEM grid

The Map tab's **DEM grid** layer (`layers=demgrid`) shows the elevation
model's own cells, thinned for looking at: one point every 10 cells along
each row and column (one cell in 100) at the DEM's deepest zoom, each at its
cell's centre with the cell's elevation in whole metres ("812 m"), a dot on a
sand-to-dark-brown ramp (`mapStyle.ts` `DEM_RAMP`, ringed in the halo
colour). With Copernicus GLO-30 at zoom 12 a cell is about 32 m here, so a
point every ~320 m; the Relief layer is the same data drawn as shading.

- **The points stay put.** The cells are picked on the global pixel grid
  (their index a multiple of 10), so a pan never shifts them
  (`backend/src/delineation/demGrid.ts`). The grid's tile side comes from a
  tile the DEM has in the box (the one under its centre, else the first
  found), never assumed, so a view over the data's edge still puts each
  point on its own cell; a box the DEM has no tile in gives no points.
- **The view decides what is asked.** `GET …/map/dem-grid?bbox=`
  ([api.md § Catchment map](./api.md#catchment-map)) with the view snapped
  out to 0.01° (`mapLayers.ts` `demGridViewBbox`, through the shared
  `snappedViewBbox`), at most 0.5° a side ("Zoom in to see the DEM grid");
  more than 5 000 points (counted from the one tile read for its side, before the points' tiles) comes back
  `tooDense`. It reads the DEM's decoded tiles, cached per process
  (`dem.ts`), and isn't counted against the elevation-model cap, which is for
  delineation's work.
- **Cells below −500 m** are left out as no-data or sea (no land in South
  Africa is that low).
- **Off without a DEM** (`DEM_URL` empty): the route answers 409, and the
  toggle isn't offered once an editor's delineation check says there is
  none. Locally: `pnpm dev:tiles:terrain`, then `DEM_URL` in
  `backend/.env.development.local` ([§ Delineation](#delineation)).

## Prior donors

The Map tab's **Prior donors** layer (`layers=donors`, issue #622) draws
the regional GR4J prior's kept donors ([model.md
§2.10m](./model.md#210m-regional-gr4j-prior-engine-11060-issue-622)) for the target the URL names in
`priorZone=` (`frontend/src/lib/calibration/priorLinks.ts`): a calibration
zone's node id or `outlet` for the outlet's own zone, passed as the route's
`zone`; absent, the headline target (the catchment, or under calibration
locations the headline location: the route's answer without `zone`). The
Regional prior panel's link carries the zone picked in its **For**, so the
map draws the donors the panel listed, and the box's summary names it ("for
the zone at Middle weir"). It reads the Calibration page's own route, `GET
/projects/:id/gr4j-prior` ([api.md § Regional GR4J
prior](./api.md#regional-gr4j-prior)), viewer and up, so no route of its own.

- **What it draws** (`priorDonors.ts`, its MapLibre layers in `mapStyle.ts`
  `donorLayers`, in an olive (light) or yellow-green (dark) at ΔE ≥ 25 from
  every other overlay, the selection's magenta included, and 3:1 on the
  basemap light and dark): each kept donor's outlet as a dot whose area
  goes with its weight (√-scaled radius, 5 to 13 px, the heaviest at 13),
  its weight beside it in whole percent as the panel writes it ("23 %";
  only with glyphs), a thin dashed line from the target's position (the
  location's gauge, else the boundary's centre, as the prior measures
  distance) to each, and the target as a ring (a shape no feature uses).
  The Key lists the three in the layer's colour while it draws them
  ("link to the target", "prior donor: bigger = more weight", "prior
  target: gauge or boundary centre"; `mapList.ts` `keyGroups`).
- **Framed on arrival**: the first answer after the layer turns on (and
  each new target) frames the target and every donor (`donorBbox`, no
  closer than zoom 10).
- **The box lists them**, heaviest first: id, weight, distance and area,
  with how many and from which donor set, so the map is never the only
  place to read them; each row is a button that frames its donor (zoom 11),
  as a search result does; and a link to the panel
  (`?tab=calibration&priorZone=…#set-prior`, so its **For** opens on the
  same zone) for the ranges and each donor's fit. The invented set says so.
- **No prior, said plainly**: no donor set loaded, no boundary or gauge to
  place the target, or a prior that can't be built each show the route's own
  `problem` line; a failed request is an alert with **Try again**.
- **Off by default.** The answer builds the prior on the server (the
  target's climate takes a run's preparation), and it matters only while
  calibrating: so it is asked only while the layer is on, once per project,
  per target and per redraw of the boundary or a gauge (`priorDonorLayer.svelte.ts`
  `placingKey`), and the entry point is the Regional prior panel's donors
  fold, whose link opens the Map with it on. A settings change that moves
  the target (a calibration location ticked) shows after a reload.
- **Credited while drawn**: a real GRDC-Caravan donor set (not synthetic,
  its dataset, source or attribution naming GRDC or Caravan,
  `caravanCredited`) adds "Prior donors: GRDC-Caravan, CC BY 4.0" to the
  attribution control ([§ Credits on the map](#credits-on-the-map)).

## Sources

Every dataset or asset the map serves or loads, with its licence, checked on
the publisher's own page (decision D-B in #326: commercial use allowed,
attribution fine; non-commercial or share-alike-on-output terms rejected).
Real data is the operator's own download; the repo commits synthetic
fixtures only.
The source register, [data-sources.md](./data-sources.md), lists each of
these upstreams with its host, contact, access pattern, the limits we keep
to, the fallback and the owner, beside the rain and flow feeds' sources.

| Dataset | Publisher | Licence (read) | Attribution | Version | Update cadence | Status |
| --- | --- | --- | --- | --- | --- | --- |
| Basemap tiles (Protomaps vector schema of OpenStreetMap) | Protomaps; OpenStreetMap contributors | ODbL 1.0 for the data: commercial use allowed with attribution; share-alike applies to derived *databases*, not to a map drawn from them ([openstreetmap.org/copyright](https://www.openstreetmap.org/copyright), read 2026-10-01) | "© Protomaps © OpenStreetMap contributors", always visible on the map | the daily build fetched (`TILES_BUILD`) | daily builds; refreshed when the operator re-fetches | allowed (in use) |
| Relief DEM: Copernicus GLO-30, as Terrarium tiles ([Mapterhorn](https://mapterhorn.com) planet build) | Copernicus DEM: DLR e.V. and Airbus Defence and Space, provided under COPERNICUS by the European Union and ESA; tiles compiled by Mapterhorn ([attribution](https://mapterhorn.com/attribution), code BSD-3) | The Copernicus WorldDEM-30 licence: free of charge, worldwide, with the rights of reproduction, distribution, communication to the public and adaptation (Art. 4), no restriction on commercial use ([License COPDEM 30](https://documentation.dataspace.copernicus.eu/APIs/SentinelHub/Data/DEM/resources/license/License-COPDEM-30.pdf), read 2026-10-01) | "produced using Copernicus WorldDEM-30 © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European Union and ESA; all rights reserved" (Art. 6(b)), on the map while the relief is drawn, with "© Mapterhorn"; the liability sentence (Art. 6(c)) on the Data sources and credits page (`/data-sources`, 2026-10-02) | Mapterhorn 0.0.13 (GLO-30 accessed 2025) | when Mapterhorn rebuilds; refreshed when the operator re-fetches | allowed (in use locally) |
| Delineation DEM: the Relief DEM above (Copernicus GLO-30, Mapterhorn's Terrarium tiles), read by the API | as above | as above: Art. 4 allows adaptation, which deriving flow directions and catchment polygons is | the Art. 6(b) notice on the delineation sheet; the dataset label and fingerprint on every proposal | as above | as above | allowed (in use locally; production with the basemap) |
| DEM rivers, precomputed: the Delineation DEM's terrain channels in `tiles/channels.pmtiles` ([§ The elevation model's channels](#the-elevation-models-channels)), read by the browser | as above | as above: Art. 4 allows adaptation and distribution, which the channel lines and serving them under `/tiles/` (anyone can fetch them, as the relief) are; the release gate holds `PUBLIC_CHANNELS_URL` until the Art. 6(c) sentence is in the legal text, as for the relief | the archive's metadata carries the DEM's label and attribution; the Art. 6(c) sentence on `/data-sources` | built per DEM (its fingerprint in the metadata) | rebuilt whenever the DEM is | allowed (local; production once the operator uploads it) |
| HydroSHEDS v1 flow direction (3″, conditioned from SRTM), considered for delineation, not used | WWF / McGill University ([hydrosheds.org](https://www.hydrosheds.org/products/hydrosheds)) | "freely available for scientific, educational and commercial use" under the HydroSHEDS licence agreement in its technical documentation (product page read 2026-10-01; the site's own terms of use are non-commercial but cover the website) | per its licence agreement | v1 | none | not used: passes D-B, but 90 m against GLO-30's 30 m and a second download (design/delineation.md § The DEM) |
| MERIT Hydro, considered for delineation | University of Tokyo ([MERIT Hydro](https://global-hydrodynamics.github.io/MERIT_Hydro/)) | dual: CC BY-NC 4.0 (non-commercial) or ODbL 1.0, under which data derived from it in a commercial product must be released under the ODbL (read 2026-10-01) | – | – | – | rejected: non-commercial, or share-alike on our output (D-B) |
| JRC Global Surface Water v1.5 (1984–2024), occurrence: tracing a dam ([§ Assisted drawing](#assisted-drawing)) | European Commission Joint Research Centre, with Google ([global-surface-water.appspot.com](https://global-surface-water.appspot.com/download)); Pekel, J.-F. et al. (2016), *Nature* 540, 418–422 | "All data here is produced under the Copernicus Programme and is provided free of charge, without restriction of use" (the download page, read 2026-10-02), under the Copernicus Regulation's free, full and open data policy; commercial use allowed | "Source: EC JRC/Google" on a published map; the archive's attribution, written into every traced feature's description, and on the Data sources and credits page (`/data-sources#jrc-water`); cite Pekel et al. (2016) in published material | v1.5 (`occurrence_<lon>_<lat>_v1_5_2024.tif`) | yearly releases so far (v1.4 2021, v1.5 2024); refreshed when the operator re-fetches | **Allowed.** The operator's own download (`pnpm dev:tiles:water`), never committed; built and tested against the synthetic raster |
| Synthetic water occurrence fixture (`backend/fixtures/water/synthetic-water.pmtiles`) | this repo (invented water, `pnpm gen:water-fixture`) | the repo's own | none | 1 | when the generator changes | in use (tests, e2e) |
| Synthetic DEM fixture (`backend/fixtures/dem/synthetic-dem.pmtiles`) | this repo (invented terrain, `pnpm -C backend gen:dem-fixture`) | the repo's own | none | 1 | when the generator changes | in use (tests, e2e) |
| Label glyphs: Noto Sans Regular, Medium, Italic (PBF glyph ranges) | The Noto Project Authors; packaged by Protomaps ([basemaps-assets](https://github.com/protomaps/basemaps-assets), `fonts/OFL.txt`) | SIL Open Font License 1.1: use, embedding and redistribution with software allowed, commercially too; the fonts may not be sold on their own, and copies keep the OFL and its notice ([openfontlicense.org](https://openfontlicense.org/open-font-license-official-text/), read 2026-10-01) | the OFL notice, uploaded beside the glyphs (`tiles/fonts/OFL.txt`) | basemaps-assets commit `028c18f7` (2025-10-31) | when the pin is moved | allowed (in use) |
| Quaternary catchment outlines | DWS (Department of Water and Sanitation) | DWS's "Terms and conditions for the supply of digital spatial data", published with its GIS data on DWS's own portal ([gia.dws.gov.za, the item's licence info](https://gia.dws.gov.za/hosting/rest/services/Hosted/Quinary_Catchments/FeatureServer/info/iteminfo?f=pjson), read 2026-11-02): "This data has been developed using public funds. The data is therefore in the public domain. Data supplied by the Department may not be sold in any form (value added or not), or distributed to other bodies/organisations." and "All data is supplied without distribution rights." No attribution is asked for. The terms sit on DWS's quinary layer; the quaternary layer DWS serves carries none of its own, and DWS's IWQS quaternary page answered 403 from outside South Africa. No clause allows commercial use in so many words | "Quaternary catchments: Department of Water and Sanitation (DWS)." on every row and on `/data-sources#dws-quaternaries` | the operator's download | per DWS release | allowed (the operator's decision, 2026-11-02, citing the published terms quoted here; [legal/map-data-licences.md § 3.3d](./legal/map-data-licences.md#33d-the-dws-quaternary-outlines-and-the-wr2012-values-the-operators-decision-added-2026-11-02)): production loads it with `load-reference.yml` kind `quaternaries` ([§ Quaternary dataset](#quaternary-dataset)); never committed |
| WR2012 reference values (MAP, MAR, monthly flows) | WRC (Water Research Commission), with Royal HaskoningDHV, [waterresourceswr2012.co.za](https://waterresourceswr2012.co.za/) | No licence published (read 2026-11-02): a free download after registration; the site's [disclaimer](https://waterresourceswr2012.co.za/disclaimer/) says "The copyright for any material created by the author is reserved. Any duplication or use of objects such as images, diagrams, sounds or texts in other electronic or printed publications is not permitted without the author's agreement." No clause allows commercial use or redistribution | "Reference values: WR2012, Water Resources of South Africa 2012 Study (Water Research Commission, 2015)." on every row and on `/data-sources#wrc-water-resources` | WR2012 (WRC 2015) | none (a 2012 study) | allowed (the operator's decision, 2026-11-02, citing the publishers' published terms; no open licence found, [legal/map-data-licences.md § 3.3d](./legal/map-data-licences.md#33d-the-dws-quaternary-outlines-and-the-wr2012-values-the-operators-decision-added-2026-11-02)): loaded with the outlines above; never committed |
| Hydrological station catalogue (station code, name, river, lat/lon, catchment area, record start/end): the nearest-gauge proposal | Department of Water and Sanitation (DWS), National Hydrological Services, `https://www.dws.gov.za/Hydrology/Verified/HyCatalogue.aspx` | **Unconfirmed.** Read 2026-10-01: the Verified data pages answer HTTP 403 outside South Africa, so no terms could be read from the publisher's own page. A web search (2026-10-01) surfaced DWS's information-page wording (NIWIS pages on `dws.gov.za`): "copyright … remains with the Department of Water and Sanitation", data "may not be sold to third parties", and "the use of information data is restricted to use for academic, research or personal purposes". If that wording covers the hydrological catalogue, it is a non-commercial restriction and fails D-B | "Department of Water and Sanitation" named as the copyright owner, if allowed | the operator's download date | DWS updates the catalogue as stations open and close | **Blocked: licence unconfirmed.** Built and tested against the synthetic fixture only. To unblock: written confirmation from DWS Hydrological Services that the station metadata may be reused in a commercial service, recorded here with the date |
| DWS evaporation station records (station code, name, pan type Class-A or Symons, lat/lon, the verified daily pan record): the A-pan proposal ([§ Evaporation stations](#evaporation-stations)) | Department of Water and Sanitation (DWS), National Hydrological Services, `https://www.dws.gov.za/Hydrology/Verified/HyData.aspx` (`SiteType=MET`) and the per-area station lists (`Verified/dwafapp2_wma/WMA*_Met.pdf`) | **Not covered.** The permission obtained through the client's hydrologist (recorded 2026-10-28, [data-sources.md § dws-flow](./data-sources.md#dws-flow)) covers verified daily **flow** only; the same NIWIS wording as the station catalogue applies otherwise | "Department of Water and Sanitation" named as the copyright owner, if allowed | the operator's load of DWS's reply | DWS updates records as they are verified | **Blocked: needs DWS's permission extended to evaporation station records** (the operator, through the client's hydrologist, GeoRequests@dws.gov.za). Built and tested against the synthetic fixture only |
| DWS verified daily flow (the DWS feed, `feeds/sources/dws.ts`; the gauge record store, `gauge_record`, 247) | DWS, `HyData.aspx`, or DWS's reply to a data request | Permission to store the verified daily flow and show results derived from it obtained through the client's hydrologist (recorded 2026-10-28, #618 step 6a; the written permission is kept with the client's records, [data-sources.md § dws-flow](./data-sources.md#dws-flow)); DWS publishes no terms for the pages themselves | "Department of Water and Sanitation" | per fetch or load | daily (the feed), weekly (the store's web pass) | allowed: the verified daily flow only (production loads it with `load-reference.yml` kind `dws`, [deployment.md § DWS gauge records](./deployment.md#dws-gauge-records)); the station catalogue keeps its own row |
| CHIRPS v3 daily rainfall (`sat`, `rnl`) and CHIRPS-GEFS v3 forecast: the rain feed, and the rain from the boundary | Climate Hazards Center, UC Santa Barbara | Public domain, registered with Creative Commons, and licensed CC BY 4.0 ("CHIRPS3 is in the public domain … licensed under a Creative Commons Attribution 4.0 International License"), [chc.ucsb.edu/data/chirps3](https://www.chc.ucsb.edu/data/chirps3), read 2026-10-01 | "Climate Hazards Center Infrared Precipitation with Stations version 3 (CHIRPS3) Data Repository: https://doi.org/10.15780/G2JQ0P (2025). Data was accessed on [date]." Or Funk, C. et al., *Sci Data* 13, 718 (2026) | v3.0 | Daily: preliminary two days after each pentad, final monthly (about three weeks after the month); GEFS one issue a day | Allowed (fetched live by the feeds; fixtures offline) |
| ERA5-Land daily precipitation (0.1°, `era5l` in our rain data copy): fills catchment-rain gaps where Model settings → Rain gaps chooses it, and Data → Rain products side by side (issue #604 R4-E) | ECMWF for the Copernicus Climate Change Service (C3S) | **CC BY 4.0** ("CC-BY licence" on the CDS dataset page, [reanalysis-era5-land](https://cds.climate.copernicus.eu/datasets/reanalysis-era5-land), read 2026-10-27) | "Contains modified Copernicus Climate Change Service information [year]. Neither the European Commission nor ECMWF is responsible for any use that may be made of the Copernicus information or data it contains." and the dataset citation (data-sources.md § ERA5-Land), wherever its values show: the Data sources and credits page, the Data tab's products and per-day preview, a run's results, report and exports, and an evidence pack's bundle | ERA5-Land hourly, daily totals | about 5 days behind, consolidated two months later | allowed (built; off in production until the operator's CDS key) |
| IMERG Late Run V07 daily (0.1°, `imerg_late` in our copy, a version per day): fills the recent days of the catchment rain where Rain gaps chooses it (issue #604 R4-E) | NASA GES DISC (GPM) | CC0 by NASA's data use guidance; CC BY 4.0 on the AWS Open Data registry ([Earthdata data use guidance](https://www.earthdata.nasa.gov/engage/open-data-services-software-policies/data-use-guidance), read 2026-10-27); credited as CC BY asks | the collection citation (data-sources.md § imerg), with its version, wherever its values show, as ERA5-Land's | V07 (V08 due) | about 14 h after the day; the copy keeps 30 days | allowed (built; off in production until the operator's Earthdata token) |
| ECMWF open data, the ENS 15-day precipitation forecast (0.1°, `ecmwf/<issue>`): an `ecmwf_ens` forecast feed (issue #604 R4-C) | European Centre for Medium-Range Weather Forecasts | **CC BY 4.0** and the ECMWF Terms of Use ([open data](https://www.ecmwf.int/en/forecasts/datasets/open-data), read 2026-10-27) | "ECMWF open data, CC BY 4.0", on the feed's line, a forecast run's report and summary, its exports and an evidence pack's bundle | IFS ENS 00 UTC | one issue a day | allowed (built; the copy's job off in production until `ecmwf_enabled`) |
| AgERA5 v2.0 daily FAO-56 reference evapotranspiration (0.1°, `agera5_et0` in our copy): an `agera5_et0` reference ET feed, which GR4J reads under a monthly PE row (issue #604 R5-E) | ECMWF for the Copernicus Climate Change Service (C3S); Boogaard et al. (2020), CDS dataset `sis-agrometeorological-indicators` | **CC BY 4.0** ("CC-BY licence" on the CDS dataset page, read 2026-10-27) | Copernicus's notice (ERA5-Land's words) and the dataset citation (data-sources.md § agera5), on the feed's line, the Data sources and credits page, and a run's report, exports and evidence pack bundle when GR4J read its values | v2.0 | daily, about a week behind (assumed until the first live run) | allowed (built; the copy's job off in production until `agera5_enabled`) |
| NASA POWER daily meteorology (0.5°), our FAO-56 reference ET from it (`power_et0` in our copy): the newest days of an `agera5_et0` feed, before AgERA5's month lands (issue #604 R5-E) | NASA Langley Research Center, POWER Project | **CC BY 4.0** (POWER's own summary, [llms.txt](https://power.larc.nasa.gov/llms.txt), read 2026-10-27) | "NASA Prediction of Worldwide Energy Resources (POWER) Project, CC BY 4.0; FAO-56 Penman-Monteith reference evapotranspiration computed by us from its daily meteorology" (data-sources.md § nasa-power), where AgERA5's shows | – | daily, 2 to 7 days behind | allowed (built; off in production until `power_et0_enabled`) |
| List of Registered Dams (the register of dams) | DWS Dam Safety Office ([publications page](https://www.dws.gov.za/DSO/Publications.aspx)) | None stated on the page or in its "Explanation and Legend for List of Registered Dams" PDF (read 2026-10-01). DWS's data terms elsewhere (the NIWIS pages): copyright stays with DWS, data "may not be sold to third parties", use "restricted to use for academic, research or personal purposes" | "Department of Water and Sanitation" as the copyright proprietor (the NIWIS terms) | July 2025 (XLS, no coordinates) and October 2024 (XLS) | A few times a year, irregular | **Blocked: licence unconfirmed** (and DWS's general data terms are non-commercial). Built against the synthetic fixture; ask DWS for written permission before a client deployment loads it |
| HydroRIVERS v1.0 (river reaches with Strahler order, upstream area, length, mean discharge): the River network layer and its proposals ([§ River network](#river-network)) | WWF (World Wildlife Fund, Inc.), HydroSHEDS; Lehner, B., Grill, G. (2013), *Hydrological Processes* 27(15): 2171–2186 ([product page](https://www.hydrosheds.org/products/hydrorivers)) | Covered by the HydroSHEDS version 1 License Agreement: "HydroRIVERS data are free for non-commercial and commercial use" ([HydroRIVERS technical documentation v1.0 § 4.1](https://data.hydrosheds.org/file/technical-documentation/HydroRIVERS_TechDoc_v10.pdf), read 2026-10-01); the agreement itself is Appendix A of the [HydroSHEDS technical documentation v1.4](https://data.hydrosheds.org/file/technical-documentation/HydroSHEDS_TechDoc_v1_4.pdf) (read 2026-10-01): a worldwide, non-exclusive, paid-up licence to use the data and to distribute it *incorporated into derivative works* to end users under terms at least as protective (§ 2.1.2), never as a stand-alone product; no decompiling the data (§ 2.1.3); attribution (§ 2.2); as-is, an indemnity to WWF (§ 5), and WWF may end it at its discretion (§ 7.1) | Exhibit B's statement, "This product [Integrated Catchment - Water Balance Tool] incorporates data from the HydroSHEDS version 1 database which is © World Wildlife Fund, Inc. (2006-2022) and has been used herein under license. WWF has not evaluated the data as altered and incorporated within [Integrated Catchment - Water Balance Tool], and therefore gives no warranty regarding its accuracy, completeness, currency or suitability for any particular purpose. Portions of the HydroSHEDS v1 database incorporate data which are the intellectual property rights of © USGS (2006-2008), NASA (2000-2005), ESRI (1992-1998), CIAT (2004-2006), UNEP-WCMC (1993), WWF (2004), Commonwealth of Australia (2007), and Her Royal Majesty and the British Crown and are used under license. The HydroSHEDS v1 database and more information are available at https://www.hydrosheds.org.", on the Data sources and credits page (`/data-sources#hydrorivers`, 2026-10-02), and a short credit on the map's attribution control linking to it while its reaches are drawn; the loaded source line names it on every reach and added river; cite Lehner & Grill (2013) in published material | v1.0 (`HydroRIVERS_v10_af_shp.zip`) | none announced (a static v1 product) | **Allowed (commercial use permitted); both conditions met**: the Exhibit B statement is on `/data-sources` (2026-10-02), and the Terms carry the end-user protections (§9's clause on map data licensed to us: no stand-alone copying or distribution of the data, no reverse engineering, the licensors' ownership and no warranty; 2026-10-03, pre-counsel, [legal-status.md](./legal-status.md)). Loaded locally from the operator's download; never committed |
| DWS 1:500 000 rivers (`rivs500k`, Resource Quality Information Services; from the 1994 CDNGI 1:500 000 coverage) | DWS, `https://www.dws.gov.za/iwqs/gis_data/river/rivs500k.aspx` | **Unconfirmed.** Read 2026-10-01: the page and its description (`rivs500txt.html`) answer HTTP 403 outside South Africa, so no terms could be read from the publisher's own page. A web search (2026-10-01) shows the coverage offered "as is … for display or modelling", a research mirror listing it with "No License Provided", and DWS's wording on its river reports that they "may be reproduced only for non-commercial purposes and only after appropriate authorisation"; DWS's general data terms (NIWIS) are non-commercial too | "Department of Water and Sanitation" | the operator's download | none (a 1994 coverage, revised by RQIS) | **Blocked: licence unconfirmed** (and DWS's published terms are non-commercial). HydroRIVERS is used instead. To unblock: DWS's written permission for commercial reuse, recorded here with the date |
| Digital Earth Africa Waterbodies v0.0.3 (historical extent polygons, and the per-waterbody surface area series from their Waterbodies API): the dam observations ([§ Waterbodies](#waterbodies)) | Digital Earth Africa ([docs.digitalearthafrica.org](https://docs.digitalearthafrica.org)): the polygons from `s3://deafrica-services/waterbodies/` (af-south-1, anonymous), the series from `api.digitalearth.africa/waterbodies/` (by `wb_id`, from `geoserver.digitalearth.africa`'s WFS) | **CC BY 4.0** for both (Digital Earth Africa's products; read by the lead 2026-10-27, issue #604 Round 5, confirmed by DE Africa 2026-10-30); commercial use allowed with attribution | "Digital Earth Africa, CC BY 4.0" (`dams/observed/upstream.ts` `DEAFRICA_ATTRIBUTION`) wherever an observed value shows, and on the Data sources and credits page (`/data-sources#deafrica`), with the paper DE Africa ask formal documents to cite (Halabisky et al. 2024, *Front. Environ. Sci.* 12:1251315, doi:10.3389/fenvs.2024.1251315) | v0.0.3 (series current within about a week; one ran to 2026-10-11 when checked 2026-10-30) | weekly ([data-sources.md](./data-sources.md#deafrica-waterbodies-series)) | **Allowed.** Polygons: the operator's clip, loaded (`pnpm import:waterbodies`, `load-reference.yml` kind `waterbodies`), never committed; series: read by the fetcher's weekly pass. Built and tested against the synthetic set |
| Copernicus Sentinel-2 L2A Collection 1 (`s2_l2a_c1`) and Sentinel-1 RTC (`s1_rtc`), as Digital Earth Africa publishes them: water inside each traced dam's own outline, Sentinel-1 as radar (issue #624; [data-sources.md](./data-sources.md#deafrica-sentinel-2-c1)) | The EU's Copernicus programme and ESA; analysis-ready data processed by Digital Earth Africa, `deafrica-sentinel-2-l2a-c1` and `deafrica-sentinel-1` (af-south-1, anonymous) | "Free, full and open" under the EU's legal notice on the use of Copernicus Sentinel data (Regulation (EU) No 1159/2013, read 2026-10-27); DE Africa's spec pages state no licence of their own; modification and commercial use allowed with the credit | "Contains modified Copernicus Sentinel data [year], processed by Digital Earth Africa" ([year]: the years of the views shown; defined once in the engine's `evidence/sentinelCredit.ts`, which the evidence report's § 7 and `dams/observed/upstream.ts` `SENTINEL_ATTRIBUTION`, `sentinelCredit` both read) wherever a Sentinel value shows: the Dams tab's *Seen from space* panel, the farm dam card, and the Data sources and credits page (`/data-sources#copernicus-sentinel`) | Collection 1 from 2019; RTC from 2018 | daily (S2), every 6–12 days (S1) | **Allowed.** Registered; the reader prefers Sentinel-2 over WOfS and shows radar as radar (model.md §2.10l); the passes that read them are #624 steps 4–5. Synthetic rows only in dev, CI and e2e |
| Synthetic Waterbodies fixture (`backend/fixtures/waterbodies/`) | this repo (invented outlines round the Sandspruit example's dams, `pnpm gen:waterbodies-fixture`) | the repo's own | none | 1 | when the generator changes | in use (tests, `pnpm run setup`, `pnpm dev:dams:run`) |
| Google Earth Overlay for Registered Category 1, 2 and 3 Dams (the register's positions) | DWS Dam Safety Office (same page) | As above: none stated | As above | October 2024 (KMZ) | With the list, irregular | **Blocked: licence unconfirmed**, as above |
| ESA WorldCover 10 m 2021 v200 (class 40, Cropland): the cultivated-area proposals | European Space Agency, WorldCover consortium ([esa-worldcover.org](https://esa-worldcover.org/en/data-access)) | **CC BY 4.0**: "provided free of charge, without restriction of use" (data-access page) and "Creative Commons Attribution 4.0 International" on the record ([Zenodo 10.5281/zenodo.7254221](https://zenodo.org/records/7254221)); commercial use allowed with attribution. Both read 2026-10-01 | On a map: "© ESA WorldCover project 2021 / Contains modified Copernicus Sentinel data (2021) processed by ESA WorldCover consortium"; in a report, the dataset citation: Zanaga, D. et al. (2022), ESA WorldCover 10 m 2021 v200, https://doi.org/10.5281/zenodo.7254221. Stored on the dataset row and shown under the box's Source and method, and on the Data sources and credits page (`/data-sources#worldcover`) | 2021 v200 | None planned (2020 v100 and 2021 v200 are the releases) | **Allowed.** The operator's own download, pre-summarised into the database; never committed. Built and tested against the synthetic grid |
| South African National Land Cover (SANLC) 2018 / 2020 / 2022 | Department of Forestry, Fisheries and the Environment (DFFE), produced by GEOTERRAIMAGE ([e-GIS](https://egis.environment.gov.za/sa_national_land_cover_datasets)) | **Fails D-B.** The e-GIS pages refuse connections from outside South Africa (read 2026-10-01), so the 2018/2020 terms couldn't be read on the publisher's page; catalogues only say "an open licence agreement" ([GEE community catalogue](https://gee-community-catalog.org/projects/sa_nlc/)). The terms the earlier SANLC (2013/14) was released under, in its 2016 "Land Cover specific use" sheet (GEOTERRAIMAGE licence; a copy at [afrigis.co.za](https://www.afrigis.co.za/wp-content/uploads/2020/08/LandCover_2016.pdf), read 2026-10-01): "Creative Commons Attribution-No Derivatives … with the added constraint that no commercial resale is allowed", and third parties "may not use the data to develop new products that will compete directly with GEOTERRAIMAGE existing or 'in-progress' commercial data products". A per-parcel cultivated area is a derivative, and a commercial service could compete | "© GEOTERRAIMAGE" with the year | 2018, 2020, 2022 (released May 2024) | Every two years, irregular | **Blocked.** Built for its orchard and vine classes (issue #604 R5-D, § Orchards and vines from SANLC: kind `crop-types`, synthetic fixture only) and refused in production. To unblock: DFFE's written terms for 2018/2022 allowing derivatives in a commercial service (the EGIS terms, issue #618 step 8b), recorded here with the date |
| Lynch (2004) mean annual precipitation, 1 arc minute (~1.7 km), South Africa, Lesotho and Eswatini: the CCWR MAP layer ([§ MAP grid](#map-grid)) | S.D. Lynch, *Development of a raster database of annual, monthly and daily rainfall for southern Africa*, WRC Report 1156/1/04 (2004); distributed as `GISData/grids/gmap` (an ESRI grid on the Cape datum, Clarke 1880) in R.E. Schulze (ed.), *South African Atlas of Climatology and Agrohydrology*, WRC Report 1489/1/06 (2007), from the Water Research Observatory ([dataset page](https://wrcwro01.arc.agric.za/dataset/atlas-of-agrohydrology-2008-zip), download behind a free account) | **Unclear.** Read 2026-10-09: the dataset page lists "Open (Creative commons)" linking CC BY-SA 4.0 and, in its header, "No License Provided". CC BY-SA's share-alike on adapted material may reach a published map of it, which D-B rejects. **The operator's decision (2026-11-08): use it in production, accepting that risk**, recorded in [legal/map-data-licences.md § 3.3e](./legal/map-data-licences.md#33e-the-wrc-atlass-map-and-a-pan-grids-the-operators-decision-added-2026-11-08) | "Schulze, R.E. and Lynch, S.D. 2007. Annual Precipitation. In: Schulze, R.E. (Ed). South African Atlas of Climatology and Agrohydrology. WRC Report 1489/1/06, Section 6.2", stored as the grid's attribution, shown with the layer and on `/data-sources#lynch-map`; the map's credits show the short "MAP grid: Lynch (2004), WRC Atlas" linking to it ([§ Credits on the map](#credits-on-the-map)) | the 2008 Atlas zip | none (a 2004 surface) | allowed (the operator's decision, 2026-11-08): production loads it as dataset `Lynch-2004` only, stored with the citation above whatever the file says (`geo/referenceLoad.ts`); never committed |
| Mean annual rainfall surface for the Southwestern Cape (WAAS, about 100 m): the WAAS 2007 MAP layer ([§ MAP grid](#map-grid)) and MAP from the grid ([§ MAP for each unit](#map-for-each-unit)) | Beuster Clarke & Associates, for the Western Cape Water Availability Assessment Study (WAAS) of the Department of Water Affairs and Forestry (now DWS), March 2007; a copy received from the client | **Terms not stated** (read 2026-10-23): the copy's ESRI `metadata.xml` still has the ArcGIS template text in its access and use constraints. **The operator's decision (2026-10-23): use it in production**, recorded in [legal/map-data-licences.md § 3.3b](./legal/map-data-licences.md#33b-the-southwestern-cape-map-surface-waas-the-operators-decision-added-2026-10-23) | "Mean annual rainfall surface for the Southwestern Cape. Prepared for the WAAS project by Beuster Clarke & Associates. March 2007, Version 1.1.", stored as the grid's source and attribution, shown whole with the layer and on `/data-sources#waas-map`; the map's credits show the short "MAP grid: WAAS (2007), Beuster Clarke & Associates" linking to it ([§ Credits on the map](#credits-on-the-map)) | Version 1.1 (March 2007) | none (a 2007 surface) | allowed (the operator's decision, 2026-10-23): production loads it as dataset `WAAS-SWCape-2007` only, clipped with `--bbox` to the client's area, stored with the credit line above whatever the file says (`geo/referenceLoad.ts`); never committed |
| Other provincial MAP surfaces (about 100 m, another water availability study's) | the study's client or consultant, per surface | **Unconfirmed**: each is a project deliverable whose reuse terms are its owner's | as its owner asks | per surface | none | **Blocked: licence unconfirmed.** Loaded locally only, by the operator who holds the file; never committed; a production load refuses any label but the allowed ones |
| Synthetic MAP grid (`backend/fixtures/geo/map-grid.synthetic.json`) | this repo (invented rainfall over region Z) | the repo's own | none | 1 | never | in use (tests, e2e, `pnpm run setup`) |
| dPET, the daily files of hPET (hourly potential evapotranspiration, FAO-56 Penman-Monteith, 0.1°, 1981 onwards): the evaporation proposals' reference ET ([§ Evaporation from the map](#evaporation-from-the-map)) | University of Bristol (data.bris); Singer, M.B. et al. (2021), *Sci Data* 8, 224 ([doi:10.5523/bris.qb8ujazzda0s2aykkv0oq0ctp](https://doi.org/10.5523/bris.qb8ujazzda0s2aykkv0oq0ctp)) | **CC BY 4.0**: "Licence: Creative Commons Attribution 4.0" on the dataset page ([data.bris.ac.uk](https://data.bris.ac.uk/data/dataset/qb8ujazzda0s2aykkv0oq0ctp), read 2026-10-02); commercial use allowed with attribution. Its README: "This dataset contains modified Copernicus Climate Change Service information", from ERA5-Land, itself CC BY 4.0 (next row) | "hPET/dPET © Singer et al. 2021, University of Bristol, CC BY 4.0. Contains modified Copernicus Climate Change Service information (ERA5-Land, CC BY 4.0); neither the European Commission nor ECMWF is responsible for any use of it." Stored on the dataset row, shown under the panel's Source and method, and on the Data sources and credits page (`/data-sources#dpet`) | v3 (yearly files, one added each January) | yearly | **Allowed.** The operator's own download, pre-summarised into the database; never committed. Built and tested against the synthetic grid |
| ERA5-Land (the reanalysis dPET is computed from; its own `pev`, potential evaporation, considered and not used) | Copernicus Climate Change Service (C3S), ECMWF | **CC BY 4.0** on the Climate Data Store's catalogue record ("license": "CC-BY-4.0", `cds.climate.copernicus.eu/api/catalogue/v1/collections/reanalysis-era5-land-monthly-means`, read 2026-10-02) | cite the CDS entry and attribute the Copernicus programme (carried in dPET's line above) | – | monthly | Allowed as dPET's input. Its own `pev` is **not used**: ECMWF documents it as wrong ([ECMWF forum, the ERA5 potential evaporation problems](https://forum.ecmwf.int/t/confluence-page-on-the-problems-of-the-potential-evapotranspiration-product-in-era5/2491)) (a bug stops transpiration where there is no low vegetation, so it is badly underestimated over forest and desert), and it isn't a reference ET either |
| Global Aridity Index and Potential Evapotranspiration (ET0) Database v3.1 (monthly ET₀ means, 1970–2000, 30″), considered | Zomer, R.J. & Trabucco, A., figshare ([10.6084/m9.figshare.7504448.v7](https://doi.org/10.6084/m9.figshare.7504448.v7)) | Contradictory: the figshare record says CC BY 4.0, but its own description says "The Global-AI_PET_v3 datasets are provided for non-commercial use" (figshare API, read 2026-10-02), and its climate inputs are WorldClim 2.1's, whose terms say "Redistribution or commercial use is not allowed without prior permission" ([worldclim.org/about](https://www.worldclim.org/about.html), read 2026-10-02) | – | v3.1 | none | **Rejected** (D-B): non-commercial in its own words |
| FAO WaPOR v3 reference evapotranspiration (RET, about 30 km, monthly, 2018 onwards), considered | FAO ([WaPOR catalogue, mapset L1-RET-M](https://data.apps.fao.org/gismgr/api/v2/catalog/workspaces/WAPOR-3/mapsets/L1-RET-M)) | "FAO WaPOR database, License: CC BY-NC-SA 4.0" in the mapset's own citation (read 2026-10-02) | – | v3 | near real time | **Rejected** (D-B): non-commercial and share-alike |
| GeoNames gazetteer, South Africa and its six neighbours (`ZA.txt`, and `BW.txt`, `LS.txt`, `MZ.txt`, `NA.txt`, `SZ.txt`, `ZW.txt` inside the basemap's extent: place and farm names, feature class, province, country, position): the Map's search ([§ Search](#search)) | GeoNames ([geonames.org](https://www.geonames.org), [download.geonames.org/export/dump](https://download.geonames.org/export/dump/)) | **CC BY 4.0**: "This work is licensed under a Creative Commons Attribution 4.0 License" (the dump's `readme.txt`, read 2026-10-13; the seven countries' dumps carry the same `readme.txt`); commercial use allowed with attribution | "GeoNames (geonames.org), CC BY 4.0", stored on every place and shown under every search that lists one, and on the Data sources and credits page (`/data-sources#geonames`) | the operator's download date (`--dataset GeoNames-ZA-<date>`, `GeoNames-neighbours-<date>`) | daily dumps; refreshed when the operator re-loads | **Allowed.** The operator's own download, never committed; built and tested against the synthetic gazetteer |
| Surveyor-General's farm names (registered farm names and numbers), considered for the search | Chief Surveyor-General, Department of Agriculture, Land Reform and Rural Development | **Unconfirmed**: no reuse terms for a commercial service found in writing | – | – | – | **Blocked: licence unconfirmed.** Not loaded; a later dataset once its reuse licence is confirmed in writing, recorded here with the date |
| Synthetic gazetteer (`backend/fixtures/geo/gazetteer.synthetic.txt`) | this repo (invented places, GeoNames' format) | the repo's own | none | 1 | never | in use (tests, e2e, `pnpm run setup`) |
| SoilGrids 2.0 water retention, `wv0033` and `wv1500` (water content at 33 and 1500 kPa, six depths to 200 cm, 250 m): the soil water capacity grid ([§ Soil water capacity](#soil-water-capacity)) | ISRIC – World Soil Information; Turek, M.E. et al. (2023), ISWCR 11(2) | **CC BY 4.0** on each layer's data.isric.org record and in ISRIC's SoilGrids FAQ (read 2026-10-28; [data-sources.md § GR4J priors](./data-sources.md#gr4j-priors-issue-622)) | "Soil water retention: SoilGrids 2.0 © ISRIC – World Soil Information, CC BY 4.0.", stored on the dataset | SoilGrids 2.0 (water retention of 2023; files of 2021-10-27) | none announced | allowed (`load-reference.yml` kind `soils`) |
| iSDAsoil depth to bedrock (30 m, 0–200 cm): the soil grid's root depth | Innovative Solutions for Decision Agriculture (iSDA); Hengl, T. et al. (2021), Sci. Rep. 11 | **CC BY 4.0** (the AWS Registry of Open Data entry iSDA manages, read 2026-10-28) | "Depth to bedrock: iSDAsoil © Innovative Solutions for Decision Agriculture (iSDA), CC BY 4.0.", stored on the dataset | v1 (2001–2017) | none announced | allowed (with SoilGrids, kind `soils`) |
| GRDC-Caravan v0.6 (daily streamflow and basin polygons of GRDC stations; South Africa's 434, Namibia's 51): the GR4J donor basins, fitted offline (`pnpm fit-donors`); their flows never shown, only the fitted parameters, on the Calibration page's Regional prior panel | Färber, C. et al. (2025), Zenodo 10.5281/zenodo.15349031; data from the Global Runoff Data Centre and its providers (DWS, Namibia's ministry) | **CC BY 4.0** on the record and in the archive's licence file; South Africa and Namibia "Free to use" in its per-country table (read 2026-10-28) | the donor set's attribution (`GR4J_DONORS`, `backend/src/geo/gr4jDonors.ts`), stored on the dataset, shown under the Regional prior panel and on `/data-sources` | 0.6 (2025-05-06) | per Zenodo release | allowed (kind `gr4j-donors`; only fitted parameters are loaded) |
| HydroATLAS v1.0 (BasinATLAS attributes: aridity, precipitation, slope, clay, sand, forest, regulation): the donors' similarity attributes | WWF / McGill University (HydroSHEDS); Linke, S. et al. (2019), Sci. Data 6 | **CC BY 4.0** (hydrosheds.org/hydroatlas, read 2026-10-28) | "Basin attributes: HydroATLAS v1.0 (BasinATLAS; Linke et al. 2019, Lehner et al. 2022), CC BY 4.0." | 1.0 | none | allowed (with GRDC-Caravan, kind `gr4j-donors`) |
| Synthetic soil water capacity grid (`backend/fixtures/soils/soils.synthetic.json`) | this repo (invented soil over region Z) | the repo's own | none | 1 | never | in use (tests, `pnpm run setup`) |
| Synthetic GR4J donors (`backend/fixtures/gr4j-donors/gr4j-donors.synthetic.json`) | this repo (14 invented basins) | the repo's own | none | 1 | never | in use (tests, `pnpm run setup`) |
| WR2012 evaporation (monthly S-pan and A-pan per quaternary from the WRSM2000 network configurations, WMAs 16–19; the MAE and evaporation zone from the quaternary spreadsheets): [§ WR2012 evaporation by quaternary](#wr2012-evaporation-by-quaternary) | WRC (Water Research Commission), with Royal HaskoningDHV, [waterresourceswr2012.co.za](https://waterresourceswr2012.co.za/) | as WR2012 above: no licence published (read 2026-11-02), copyright reserved by its authors | "WR2012 (WRC 2015), WRSM2000 network configurations, WMAs 16–19" on every row and on `/data-sources#wrc-water-resources` | WR2012 (WRC 2015) | none (a 2012 study) | allowed (the operator's decision, 2026-11-03, extending the 2026-11-02 WR2012 decision to its evaporation values on the same published terms, [legal/map-data-licences.md § 3.3d](./legal/map-data-licences.md#33d-the-dws-quaternary-outlines-and-the-wr2012-values-the-operators-decision-added-2026-11-02)): loaded as kind `quaternary-evaporation`; never committed |
| Modelled Class-A pan (PenPan), our own computation from NASA POWER's daily weather: the A-pan row where no pan station is near ([§ The evaporation grid](#the-evaporation-grid), issue #646 item 7) | NASA POWER (the weather); the model is ours (Rotstayn et al. 2006, after McMahon et al. 2013 Supplement S6) | **CC BY 4.0** (POWER, as [data-sources.md § nasa-power](./data-sources.md#nasa-power)); the grid is ours | "NASA Prediction of Worldwide Energy Resources (POWER) Project, CC BY 4.0; Class-A pan evaporation modelled by us with PenPan (Rotstayn et al. 2006) from its daily meteorology", stored on the dataset row; its source always starts "Modelled Class-A pan (PenPan)", and the proposal and its revision call its values "modelled Class-A pan evaporation (PenPan, not a measured pan)" (`evaporation.ts` `evaporationLabel`) | the years run (e.g. 1991–2020) | per refresh of the normal | **Blocked in production** until `apan_grid.py validate`'s report against DWS Class-A pans and the hydrologist's sign-off ([data-sources.md § penpan-apan](./data-sources.md#penpan-apan)); the release gate and the migrate Lambda refuse it. Locally it loads, built and tested against synthetic weather |
| A-pan equivalent reference potential evaporation (Schulze and Maharaj), 12 monthly grids, about 1 arc minute, South Africa, Lesotho and Eswatini: the A-pan row from the map ([§ The evaporation grid](#the-evaporation-grid)); modelled, not measured pans | R.E. Schulze (ed.), *South African Atlas of Climatology and Agrohydrology*, WRC Report 1489/1/06 (2007), the same Water Research Observatory zip as the Lynch grid (ESRI grids on the Cape datum, Clarke 1880) | **Unclear**, as the Lynch row (the same dataset page, read 2026-10-09: CC BY-SA 4.0 and "No License Provided" at once). **The operator's decision (2026-11-08): use it in production, accepting that risk**, [legal/map-data-licences.md § 3.3e](./legal/map-data-licences.md#33e-the-wrc-atlass-map-and-a-pan-grids-the-operators-decision-added-2026-11-08) | "Schulze, R.E. and Maharaj, M. 2007. A-Pan Equivalent Reference Potential Evaporation. In: Schulze, R.E. (Ed). South African Atlas of Climatology and Agrohydrology. WRC Report 1489/1/06", stored on the dataset row and shown under every proposal from it and on `/data-sources#atlas-apan`; its source starts "Modelled A-pan equivalent (WRC Atlas, Schulze and Maharaj)" and the proposal and its revision call its values "modelled A-pan equivalent reference potential evaporation (WRC Atlas, not a measured pan)" (`evaporation.ts` `evaporationLabel`) | the 2008 Atlas zip | none | allowed (the operator's decision, 2026-11-08): production loads it as dataset `Atlas-Apan-2007` only, built with `pnpm import:evaporation --apan-asc`, the whole grid, stored with the lines above whatever the file says (`geo/referenceLoad.ts` `kindDatasets`); never committed. |

**Which version is in use.** The table's Version column is the version the
licence was read for. What a deployment actually serves is recorded with
each load or upload (`reference_load`, [deployment.md § Reference
datasets](./deployment.md#reference-datasets), Which file is loaded): a
table dataset's file and SHA-256, and since migration 248 each tile archive
(basemap, fonts, relief DEM, water occurrence) with its upstream version,
ETag and Last-Modified, our SHA-256, the licence, and the original download
kept in the reference bucket (`originals/<dataset>/`), written by
`backend/scripts/tiles-upload.ts`. Where the Map names a dataset's source
on screen, the version and dates come from that record when there is one:
the DEM grid's "Source:" line, the delineation sheet's "From …" and the
trace sheet's "From …" (`geo/referenceOrigin.ts` `withProvenance`, read
through `app_reference_provenance()`), e.g. "… (version 0.0.13, upstream
file of 2026-09-30, recorded 2026-10-27)". The Data sources page
(`/data-sources`) is prerendered static text and shows the licence's
reading, not the deployment's version.

### Soil water capacity

The regional GR4J prior ([model.md §2.10m](./model.md#210m-regional-gr4j-prior-engine-11060-issue-622)) relates x1, GR4J's
production store, to the soil's root-zone plant-available water capacity
(PAWC, mm). The grid is built offline from two CC BY 4.0 sources (issue
#622 step 2):

- **SoilGrids 2.0** water content at field capacity (`wv0033`, 33 kPa) and
  at wilting point (`wv1500`, 1500 kPa), at 0–5, 5–15, 15–30, 30–60, 60–100
  and 100–200 cm, in 10⁻³ cm³/cm³ (mm per m);
- **iSDAsoil** depth to bedrock, cm (0–200; 200 means at least 200).

For each cell, PAWC = Σ over the layers of max(0, wv0033 − wv1500) × the
layer's thickness inside the root zone ÷ 100. The root zone ends at
min(200 cm, the depth to bedrock). A cell missing a layer it needs is left
out. A cell iSDAsoil masks is taken as deep (200 cm), and `ingest/soils.py`
counts how many. A cell with bedrock at the surface has no root zone and is
left out.

- **Build:** `ingest/soils.py` (standard library only, `ingest/test_soils.py`)
  reads the thirteen layers as ESRI ASCII grids on one WGS 84 grid, keeps the
  cells inside region D1 and writes the JSON grid
  ([deployment.md § Reference datasets](./deployment.md#reference-datasets),
  *Soils and GR4J donors*, has the GDAL recipe).
- **Load:** `pnpm import:soils <soils.json.gz> --dataset <label>` locally;
  `load-reference.yml` kind `soils` in production. Both go into
  `soil_dataset` and `soil_cell_reference` (migration 268). `pnpm run setup`
  loads the synthetic grid. A load replaces its dataset in one transaction;
  a production load records its file in `reference_load`.
- **Read:** `backend/src/geo/soilGrid.ts` `summariseSoil` gives a catchment
  or unit polygon's PAWC and root depth. Each cell is weighted by its area on
  the ellipsoid × the share of it inside (`gridShares`, as the evaporation
  grid's months are). Cells with no value are left out, and below 50 % cover
  it gives no value. `fit-donors.ts` records it per donor today. A target
  project reads it when the prior is wired in (#622 step 5). No route or
  screen reads it yet.

### Credits on the map

Licensed data drawn on a map is credited while it is drawn (issue #523 C6;
the research is [legal/map-data-licences.md](./legal/map-data-licences.md)
§ 5.3). `mapLayers.ts` `mapCredits` lists them in a fixed order, each id
also its section on the **Data sources and credits** page:

| Credit | When | Line |
| --- | --- | --- |
| `hydrorivers` | the River network layer draws HydroRIVERS reaches, or a river added from one is drawn (`creditedFeature`) | "Rivers: HydroRIVERS, HydroSHEDS v1 © World Wildlife Fund, Inc. (2006-2022), used under license" |
| `jrc-water` | an outline traced from JRC Global Surface Water is drawn (`jrcCreditedFeature`: its description carries the archive's "Source: EC JRC/Google", which tracing writes, [§ Assisted drawing](#assisted-drawing); a trace from the synthetic raster names no source and is credited nothing) | "Dam outline: traced from JRC Global Surface Water (Source: EC JRC/Google), modified": JRC's attribution for a published map, and that the data was modified (Copernicus Delegated Regulation 1159/2013 Art. 8(1) and (3)) |
| `waas-map` | a MAP grid layer (the WAAS 2007 MAP) draws points of a grid whose attribution is the Southwestern Cape surface's credit line (`mapCredits`' `mapGridAttributions`, each MAP grid layer's drawn grid's, from its dataset row; [§ MAP grid](#map-grid)) | "MAP grid: WAAS (2007), Beuster Clarke & Associates": the study and its authors, short, linking to their credit line whole on the data sources page ("Mean annual rainfall surface for the Southwestern Cape. Prepared for the WAAS project by Beuster Clarke & Associates. March 2007, Version 1.1."; terms not stated, the operator's decision, [legal/map-data-licences.md § 3.3b](./legal/map-data-licences.md#33b-the-southwestern-cape-map-surface-waas-the-operators-decision-added-2026-10-23)). The whole line wrapped along the map's foot under its Show everything and Key buttons, at 1280 px as on a phone (PR #570) |
| `lynch-map` | a MAP grid layer (the CCWR MAP) draws points of a grid whose attribution is the Lynch (2004) grid's citation (`mapGridAttributions`, as above; with the WAAS 2007 MAP drawing too, both credits show) | "MAP grid: Lynch (2004), WRC Atlas", linking to the Atlas's citation whole on the data sources page ("Schulze, R.E. and Lynch, S.D. 2007. Annual Precipitation. In: Schulze, R.E. (Ed). South African Atlas of Climatology and Agrohydrology. WRC Report 1489/1/06, Section 6.2"; the operator's decision, [legal/map-data-licences.md § 3.3e](./legal/map-data-licences.md#33e-the-wrc-atlass-map-and-a-pan-grids-the-operators-decision-added-2026-11-08)) |
| `grdc-caravan` | the Prior donors layer draws a real GRDC-Caravan donor set's outlets (`mapCredits`' `donorsCredited`, `priorDonors.ts` `caravanCredited`; [§ Prior donors](#prior-donors)) | "Prior donors: GRDC-Caravan, CC BY 4.0", linking to `/data-sources#grdc-caravan` (CC BY 4.0 asks for the credit wherever its data is shown) |
| `atlas-apan` | the A-pan grid layer draws points of a grid whose attribution is the WRC Atlas A-pan grid's citation (`mapCredits`' `evaporationAttributions`; [§ A-pan grid](#a-pan-grid)) | "A-pan grid: WRC Atlas (modelled)", linking to the citation whole on `/data-sources#atlas-apan` ("Schulze, R.E. and Maharaj, M. 2007. A-Pan Equivalent Reference Potential Evaporation. …"; the operator's decision, [legal/map-data-licences.md § 3.3e](./legal/map-data-licences.md#33e-the-wrc-atlass-map-and-a-pan-grids-the-operators-decision-added-2026-11-08)) |

On the Map tab each is its own empty source with an invisible layer, so the
always-expanded attribution control lists it beside the basemap's
("© Protomaps © OpenStreetMap contributors") and the relief's, linking to
`/data-sources#<id>` (`mapStyle.ts` `creditLink`, `CatchmentMap.svelte`
`syncCredits`). The control never runs under the Map tab's bottom-left buttons
(Show everything, Key): the tab measures their row (`--foot-w`,
`--foot-h` on `.map-body`) and keeps the control beside it on a wide map,
above it on a map under 30rem, where beside would squeeze it into a narrow
column (`MapTab.svelte`; `map-layers.spec.ts` checks the boxes don't meet at
1280 and 390 px). Keep each line short, as these are. The farm map draws no attribution control
(`CatchmentMap`'s `attribution="outside"`): the same credits are one line
under its key ([§ The farmer's map](#the-farmers-map)), so they never cover
the 280 px phone map; OpenStreetMap's guidelines allow a credit adjacent to
the map. The farm map's route sends no properties, so the server flags a
credited feature (`credit: 'hydrorivers' | 'jrc-water'`, `farms/view.ts`,
`geo/credits.ts` `jrcTraced`; never the description it reads). A traced dam
split in two keeps the credit on both parts (the new part's description
ends with the statement, `geo/routes.ts`). The GeoJSON download carries the
first two credits ([§ Download GeoJSON](#download-geojson)); it holds no grid layer's points.

### Checksums

Whether each downloaded source publishes a checksum, and what the fetch
scripts check (checked 2026-10-03). The scripts are HTTPS only (redirects
too) either way.

| Source | Publisher's checksum | What the script checks |
| --- | --- | --- |
| HydroRIVERS v1.0 zip (`pnpm dev:tiles:rivers`) | None: the product page lists only extent, size and format, and the file server (Backblaze B2) carries no content hash (`x-bz-content-sha1: none`). The URL is versioned by file name (`HydroRIVERS_v10_af_shp.zip`, a static v1 product) | SHA-256 pinned in `bin/source-checksums.sha256` (Africa zip, recorded 2026-10-03, matching a fetch the day before) |
| JRC GSW v1.5 occurrence tiles (`pnpm dev:tiles:water`) | None: the download page lists none, and the object store's ETags are multipart upload hashes (`…-1`, `…-2`), not a hash of the file. Versioned file names (`…_v1_5_2024.tif`) | SHA-256 pinned for the six tiles over the default `TILES_BBOX`; any other tile is recorded on its first fetch |
| dPET yearly files (`pnpm import:evaporation:fetch`) | None: no manifest in the dataset folder, and its README and scripts name none; the site's whole-dataset zip (2.7 TB, streamed) carries only CRC-32s, which are not a tamper check. The DOI-versioned dataset doesn't change | SHA-256 recorded on each year's first fetch (2.4 GB a year, so none is pinned in advance), checked on every later fetch |
| Protomaps daily basemap build (`pnpm dev:tiles:fetch`) | Yes, an MD5 of each whole build in `build-metadata.protomaps.dev/builds.json` | None possible: `pmtiles extract` reads only the bbox's byte ranges of a ~140 GB archive, and a whole-file MD5 can't check a partial read. The extract pins one build by date (`TILES_BUILD`), and go-pmtiles holds every range read to the archive's ETag, so a build changed mid-extract fails rather than mixing |
| Mapterhorn planet build (`pnpm dev:tiles:terrain`) | Yes, an MD5 of each archive in `download.mapterhorn.com/download_urls.json` (with its version, 0.0.13) | None possible, for the same reason (a ~355 GB archive read by range); ETag-consistent reads as above |
| Label fonts (basemaps-assets, `pnpm dev:tiles:fonts`) | None: GitHub's codeload archive of a commit carries no published hash | Pinned by commit SHA (`FONTS_REF`), and the archive's SHA-256 pinned in `bin/source-checksums.sha256` (recorded 2026-10-03, matching a fetch on 2026-10-01); another `TILES_FONTS_REF` is recorded on its first fetch |

How the check works (`scripts/guards/source_checksums.mjs`, from
`bin/tiles-dev.sh` and `bin/evaporation-fetch.sh`): after a whole-file
download, and on each use of a cached one, the file's SHA-256 is compared
with its line in `bin/source-checksums.sha256` (keyed by file name). A
mismatch stops the script, moves the file to `<file>.mismatch` so a re-run
doesn't reuse it, and prints both hashes. A file not yet listed is trusted
on first use: its line is appended and the operator commits it, holding
every later fetch, on any machine, to it. Replace a line only when the
publisher has confirmed a re-issue.
