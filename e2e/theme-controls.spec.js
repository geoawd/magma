import { expect, test } from '@playwright/test';

const startupCogRequests = new WeakMap();

test.beforeEach(async ({ page }) => {
  const cogRequests = [];
  startupCogRequests.set(page, cogRequests);
  page.on('request', request => {
    if (/\.tiff?(?:$|[?#])/i.test(request.url())) cogRequests.push(request.url());
  });
  await page.route('https://tile.openstreetmap.org/**', route => route.abort());
  await page.goto('/');
  await expect(page.locator('.maplibregl-canvas')).toBeAttached({ timeout: 20_000 });
  await page.evaluate(() => {
    const prototype = window.maplibregl.Map.prototype;
    const setLayoutProperty = prototype.setLayoutProperty;
    window.__visibilityCalls = [];
    prototype.setLayoutProperty = function (...args) {
      window.__mapInstance = this;
      if (args[1] === 'visibility') {
        window.__visibilityCalls.push({ layerId: args[0], visibility: args[2] });
      }
      return setLayoutProperty.apply(this, args);
    };
  });
});

test('app title and main landmark identify MAGMA', async ({ page }) => {
  await expect(page).toHaveTitle('MAGMA - Mapping and Analysis of Geoscience Models and Archives');
  await expect(page.getByRole('main')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Select by box' })).toHaveAttribute('aria-pressed', 'false');
});

async function isolateAndRestoreCategory(layerRow) {
  const buttons = layerRow.locator('.category-isolate');
  await expect.poll(() => buttons.evaluateAll(items =>
    items.findIndex(button => button.getClientRects().length > 0))).toBeGreaterThanOrEqual(0);
  const index = await buttons.evaluateAll(items =>
    items.findIndex(button => button.getClientRects().length > 0));
  const isolate = buttons.nth(index);
  const row = isolate.locator('xpath=ancestor::*[@data-order-key][1]');
  const name = (await isolate.getAttribute('aria-label')).replace(/^Show only /, '');
  const before = await row.locator('.ent input').evaluateAll(inputs => inputs.map(input => input.checked));

  await isolate.click();
  await expect(isolate).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => row.locator('.ent input').evaluateAll(inputs =>
    inputs.filter(input => input.checked).length)).toBe(1);
  const status = row.locator('.category-isolation-status');
  await expect(status).toContainText(`Showing only: ${name}`);

  await status.getByRole('button', { name: 'Restore previous' }).click();
  await expect(status).toBeHidden();
  await expect.poll(() => row.locator('.ent input').evaluateAll(inputs =>
    inputs.map(input => input.checked))).toEqual(before);
  await expect(isolate).toHaveAttribute('aria-pressed', 'false');
}

test('GeoJSON and vector categories isolate and restore prior selections', async ({ page }) => {
  await isolateAndRestoreCategory(page.locator('#legend [data-order-key="overlay:Boreholes"]'));

  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Geological Mapping' });
  const bedrock = page.locator('#legend [data-order-key="layer:bedrock-pmtiles"]');
  await bedrock.locator('.grprow input[type="checkbox"]').check();
  await expect.poll(() => bedrock.locator('.category-isolate').count())
    .toBeGreaterThan(0);
  await expect.poll(() => bedrock.locator('.ent:not(.nv)').count())
    .toBeGreaterThan(0);
  await isolateAndRestoreCategory(bedrock);
});

test('GeoJSON filterlegend keeps in-view classes through isolation and restore', async ({ page }) => {
  const features = [
    { type: 'Feature', properties: { Aquifer: 'Basalts' }, geometry: {
      type: 'Polygon', coordinates: [[[299900, 369900], [300100, 369900], [300100, 370100], [299900, 370100], [299900, 369900]]]
    } },
    { type: 'Feature', properties: { Aquifer: 'Carboniferous Limestones' }, geometry: {
      type: 'Polygon', coordinates: [[[300200, 369900], [300400, 369900], [300400, 370100], [300200, 370100], [300200, 369900]]]
    } }
  ];
  await page.route('https://data.better-open-data.com/lidar_zstd/hydro.geojson', route =>
    route.fulfill({
      status: 200,
      contentType: 'application/geo+json',
      headers: { 'access-control-allow-origin': '*' },
      body: JSON.stringify({ type: 'FeatureCollection', features })
    }));
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Hydrogeology' });
  const layer = page.locator('#legend [data-order-key="overlay:Bedrock Aquifer Classification"]');
  await layer.locator('.grprow input[type="checkbox"]').check();
  await page.evaluate(() => {
    const map = window.__mapInstance;
    const center = window.proj4('EPSG:29902', 'EPSG:4326', [300150, 370000]);
    map.jumpTo({ center, zoom: 9 });
    const bounds = map.getBounds();
    const square = ([lng, lat], size = 0.005) => [[
      [lng - size, lat - size], [lng + size, lat - size],
      [lng + size, lat + size], [lng - size, lat + size], [lng - size, lat - size]
    ]];
    const nearby = window.proj4('EPSG:29902', 'EPSG:4326', [300350, 370000]);
    const outside = [bounds.getEast() + 0.05, (bounds.getSouth() + bounds.getNorth()) / 2];
    map.getSource('Bedrock Aquifer Classification').setData({
      type: 'FeatureCollection',
      features: [
        { type: 'Feature', properties: { Aquifer: 'Basalts' }, geometry: { type: 'Polygon', coordinates: square(center) } },
        { type: 'Feature', properties: { Aquifer: 'Carboniferous Limestones' }, geometry: { type: 'Polygon', coordinates: square(nearby) } },
        { type: 'Feature', properties: { Aquifer: 'Dalradian' }, geometry: { type: 'Polygon', coordinates: square(outside) } }
      ]
    });
  });
  await expect.poll(() => layer.locator('.geojson-class-entry:not(.nv)').count())
    .toBe(2);
  await isolateAndRestoreCategory(layer);
  await expect.poll(() => layer.locator('.geojson-class-entry:not(.nv)').count())
    .toBe(2);
});

test('inactive-theme COGs do not make byte-range requests at startup', async ({ page }) => {
  await page.waitForTimeout(500);
  const overlayCogPaths = await page.evaluate(() => window.CONFIG.overlays
    .filter(overlay => typeof overlay.cog === 'string')
    .map(overlay => new URL(overlay.cog, location.href).pathname));
  const requests = startupCogRequests.get(page).filter(url => overlayCogPaths.includes(new URL(url).pathname));
  expect(requests).toEqual([]);
});

test('a COG source is created when its active-theme layer is enabled', async ({ page }) => {
  const cogId = await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [8, 8, 8],
      images: [{ isMask: false, zoom: 0 }]
    });
    return window.CONFIG.overlays.find(overlay => overlay.name === 'Aluminium Al % DL = 0.01').id;
  });
  let rangeRequests = 0;
  await page.route(/Aluminium.*\.tif/i, async route => {
    rangeRequests++;
    await route.continue();
  });

  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const aluminium = page.getByRole('checkbox', { name: /^Aluminium Al %/ });
  await aluminium.check();
  await expect.poll(() => page.evaluate(id => !!window.__mapInstance?.getSource(id), cogId)).toBe(true);
  await expect.poll(() => rangeRequests).toBeGreaterThan(0);
});

test('enabled single-band COGs create configured contour layers lazily', async ({ page }) => {
  await page.route(/psg_cog\.tif/i, route => route.abort());
  await page.route('https://contour.test/**', route => route.abort());
  const contourIds = await page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.id === 'Magnetics Pseudo Gravity');
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      images: [{ isMask: false, zoom: 12 }],
      bbox: [-6.1, 54.1, -5.9, 54.3]
    });
    window.MaplibreCOGProtocol.locationValues = async () => [0, 10];
    window.__cogContourThresholds = [];
    window.mlcontour.DemSource = class {
      constructor() { this.manager = {}; }
      setupMaplibre() {}
      contourProtocolUrl({ thresholds }) {
        window.__cogContourThresholds.push(thresholds);
        return 'https://contour.test/{z}/{x}/{y}.pbf';
      }
    };
    return {
      source: overlay.cogState.contourSourceId,
      lines: overlay.cogState.contourLayerIds[0],
      labels: overlay.cogState.contourLayerIds[1]
    };
  });

  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geophysics' });
  await page.getByRole('checkbox', { name: 'Magnetics Pseudo Gravity', exact: true }).check();
  await expect.poll(() => page.evaluate(ids =>
    !!window.__mapInstance?.getSource(ids.source) &&
    !!window.__mapInstance.getLayer(ids.lines) &&
    !!window.__mapInstance.getLayer(ids.labels), contourIds)).toBe(true);
  await expect.poll(() => page.evaluate(ids => [
    window.__mapInstance.getLayoutProperty(ids.lines, 'visibility'),
    window.__mapInstance.getLayoutProperty(ids.labels, 'visibility')
  ], contourIds)).toEqual(['visible', 'visible']);

  const contourStyle = await page.evaluate(ids => ({
    thresholds: window.__cogContourThresholds,
    lineColor: window.__mapInstance.getPaintProperty(ids.lines, 'line-color'),
    labelColor: window.__mapInstance.getPaintProperty(ids.labels, 'text-color'),
    label: window.__mapInstance.getLayoutProperty(ids.labels, 'text-field')
  }), contourIds);
  expect(contourStyle.thresholds).toContainEqual(expect.objectContaining({ 12: [10, 50] }));
  expect(contourStyle.lineColor).toEqual(['match', ['get', 'level'], 1, '#30383b', '#808384']);
  expect(contourStyle.labelColor).toBe('#30383b');
  expect(JSON.stringify(contourStyle.label)).toContain('nT');

  await page.getByRole('button', { name: 'Advanced mode' }).click();
  const overlayRow = page.locator('#legend [data-order-key="overlay:Magnetics Pseudo Gravity"]');
  await overlayRow.locator('.tbtn[aria-label="Transparency"]').click();
  const intervals = overlayRow.locator('.cog-contour-intervals input');
  await expect(intervals.nth(0)).toHaveValue('10');
  await expect(intervals.nth(1)).toHaveValue('50');
  await intervals.nth(1).fill('100');
  await intervals.nth(1).press('Tab');
  await expect.poll(() => page.evaluate(() => window.__cogContourThresholds.some(thresholds =>
    thresholds[12]?.[0] === 10 && thresholds[12]?.[1] === 100))).toBe(true);

  await overlayRow.locator('.cog-contour-colors input').nth(0).evaluate(input => {
    input.value = '#123456';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await expect.poll(() => page.evaluate(ids =>
    window.__mapInstance.getPaintProperty(ids.lines, 'line-color'),
  contourIds)).toEqual(['match', ['get', 'level'], 1, '#30383b', '#123456']);
});

test('selecting a range-enabled DEM enables it without zooming until requested', async ({ page }) => {
  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await page.locator('.terrain-tools').click();
  await expect.poll(() => page.evaluate(() => !!window.__mapInstance)).toBe(true);
  const modelId = 'Ardtole_DTM';
  const initialView = await page.evaluate(() => ({
    center: window.__mapInstance.getCenter().toArray(),
    zoom: window.__mapInstance.getZoom()
  }));
  const sourceId = await page.evaluate(id =>
    `dtm-hillshade-${window.CONFIG.terrain.models.findIndex(model => model.id === id)}`, modelId);
  const rangeResponse = page.waitForResponse(response =>
    response.url().includes('/Ardtole_DTM.tif') && response.status() === 206, { timeout: 20_000 });

  await page.locator('.terrain-model').selectOption(modelId);
  await expect.poll(() => page.evaluate(id =>
    window.__mapInstance?.getLayer('hillshade')?.source === id, sourceId)).toBe(true);
  await expect.poll(() => page.evaluate(() =>
    window.__mapInstance?.getLayoutProperty('hillshade', 'visibility'))).toBe('visible');
  await rangeResponse;
  const selectedView = await page.evaluate(() => ({
    center: window.__mapInstance.getCenter().toArray(),
    zoom: window.__mapInstance.getZoom()
  }));
  expect(selectedView).toEqual(initialView);

  const extentCenter = [-7.25, 54.25];
  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({ bbox: [-7.3, 54.2, -7.2, 54.3] });
  });
  await page.getByRole('button', { name: 'Zoom to selected DEM extent' }).click();
  await expect.poll(() => page.evaluate(center =>
    window.__mapInstance.getBounds().contains(center), extentCenter)).toBe(true);
});

test('terrain refuses a DEM server that ignores byte-range requests', async ({ page }) => {
  let requests = 0;
  await page.route(/Ardquin_DTM\.tif/i, async route => {
    requests++;
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*' },
      body: 'range requests are not supported'
    });
  });
  const osm = page.getByRole('checkbox', { name: 'OpenStreetMap' });
  await osm.uncheck();
  await osm.check();
  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await page.locator('.terrain-tools').click();
  await page.locator('.terrain-model').selectOption('Ardquin_DTM');

  await expect.poll(() => page.locator('.terrain-model').inputValue()).toBe('10m');
  const defaultSourceId = await page.evaluate(() => {
    const models = window.CONFIG.terrain.models;
    const defaultId = window.CONFIG.terrain.defaultModel || models[0].id;
    return `dtm-hillshade-${models.findIndex(model => model.id === defaultId)}`;
  });
  expect(await page.evaluate(id =>
    window.__mapInstance?.getLayer('hillshade')?.source, defaultSourceId)).toBe(defaultSourceId);
  expect(requests).toBe(1);
  await expect(page.getByText(/refusing to download the full DEM/i)).toBeVisible();
});

test('OpenStreetMap basemap remains visible independently of theme membership', async ({ page }) => {
  const osm = page.getByRole('checkbox', { name: 'OpenStreetMap' });
  await expect(osm).toBeChecked();
  await osm.uncheck();
  await osm.check();

  const visibility = await page.evaluate(() => window.__mapInstance.getLayoutProperty('osm', 'visibility'));
  expect(visibility).toBe('visible');
});

test('overlay symbology loads on theme activation and is reused when returning', async ({ page }) => {
  const startupResources = await page.evaluate(() => performance.getEntriesByType('resource').map(entry => entry.name));
  expect(startupResources.some(url => url.includes('config/hydrostyle.json'))).toBe(false);
  expect(startupResources.some(url => /\/MapServer\/legend(?:\?|$)/i.test(url))).toBe(false);

  let styleRequests = 0;
  let legendRequests = 0;
  await page.route(/\/config\/hydrostyle\.json(?:\?|$)/, async route => {
    styleRequests++;
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        style: { color: '#123456', fill: '#123456' },
        legend: { entries: [{ label: 'Test', color: '#123456' }] }
      })
    });
  });
  await page.route(/\/MapServer\/legend(?:\?|$)/i, async route => {
    legendRequests++;
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ layers: [] }) });
  });

  const theme = page.getByRole('combobox', { name: 'Theme' });
  await theme.selectOption({ label: 'Hydrogeology' });
  await expect.poll(() => styleRequests).toBe(1);
  await theme.selectOption({ label: 'Geophysics WMS' });
  await expect.poll(() => legendRequests).toBeGreaterThan(0);
  const initialLegendRequests = legendRequests;

  await theme.selectOption({ label: 'Site Investigations' });
  await theme.selectOption({ label: 'Hydrogeology' });
  await theme.selectOption({ label: 'Geophysics WMS' });
  expect(styleRequests).toBe(1);
  expect(legendRequests).toBe(initialLegendRequests);
});

test('keyboard users can select a map box', async ({ page }) => {
  const boxButton = page.getByRole('button', { name: 'Select by box' });
  const canvas = page.locator('#map canvas');
  await boxButton.click();
  await expect(boxButton).toHaveAttribute('aria-pressed', 'true');
  await expect(canvas).toBeFocused();

  await canvas.press('Enter');
  await expect(page.locator('#boxTip')).toContainText('First corner set');
  await canvas.press('ArrowRight');
  await page.waitForTimeout(400);
  await canvas.press('Enter');

  await expect(boxButton).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('body')).not.toHaveClass(/box-on/);
});

test('box selection remains available and advanced mode does not load drawing tools', async ({ page }) => {
  const advancedMode = page.getByRole('button', { name: 'Advanced mode' });
  const boxButton = page.getByRole('button', { name: 'Select by box' });
  await expect(advancedMode).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('.advanced-drawing-tools')).toHaveCount(0);
  await expect(boxButton).toBeVisible();
  await boxButton.click();
  await expect(page.locator('body')).toHaveClass(/box-on/);
  await advancedMode.click();
  await expect(advancedMode).toHaveAttribute('aria-pressed', 'true');
  await expect(boxButton).toBeVisible();
  await expect(page.locator('.advanced-drawing-tools')).toHaveCount(0);
  await advancedMode.click();
  await expect(page.locator('body')).not.toHaveClass(/box-on/);

  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      bbox: [-8, 54, -7, 55],
      images: [{ isMask: false, zoom: 0 }]
    });
    window.MaplibreCOGProtocol.locationValues = async (_url, point) => [point.longitude];
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const aluminium = page.getByRole('checkbox', { name: /^Aluminium Al %/ });
  const row = aluminium.locator('xpath=ancestor::*[@data-order-key][1]');
  await aluminium.check();
  await row.locator('.tbtn[aria-label^="Transparency"]').click();
  await expect(row.locator('.cog-source-copy')).toBeVisible();
  await expect(row.locator('.cog-qgis-download')).toBeVisible();
  await expect(row.locator('.cog-arcpro-placeholder')).toBeDisabled();
  const rampLegend = row.locator('.cog-ramp-legend');
  await expect(rampLegend).toBeVisible();
  await expect(rampLegend.locator('.cog-ramp-legend-title')).toContainText('%');
  await expect(rampLegend.locator('.cog-ramp-legend-bar, .cog-ramp-class-legend')).toBeVisible();
  await expect(
    rampLegend.locator('.cog-ramp-class-row').filter({ hasText: '98th' }).locator('span').nth(1)
  ).toHaveText('5.48 (98th) (> 4.74 to ≤ 5.48)');
  await expect(rampLegend.locator('.cog-ramp-legend-ramp-name')).toBeHidden();
  await expect(row.locator('.cog-ramp-picker-button')).toBeHidden();
  await expect(row.locator('.cog-ramp-mode-select')).toBeHidden();
  await expect(row.locator('.cog-hillshade-toggle')).toBeHidden();
  await advancedMode.click();
  await expect(rampLegend.locator('.cog-ramp-legend-ramp-name')).toBeVisible();
  await expect(row.locator('.cog-ramp-picker-button')).toBeVisible();
  await expect(row.locator('.cog-ramp-mode-select')).toBeVisible();
});

test('Tellus COG class legend formats break values to two decimal places', async ({ page }) => {
  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      bbox: [-8, 54, -7, 55],
      images: [{ isMask: false, zoom: 0 }]
    });
    window.MaplibreCOGProtocol.locationValues = async (_url, point) => [point.longitude];
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const aluminium = page.getByRole('checkbox', { name: /^Aluminium Al %/ });
  const row = aluminium.locator('xpath=ancestor::*[@data-order-key][1]');
  await aluminium.check();
  await row.locator('.tbtn[aria-label^="Transparency"]').click();

  const legend = row.locator('.cog-ramp-legend');
  await expect(legend).toBeVisible();
  await expect(
    legend.locator('.cog-ramp-class-row').filter({ hasText: '98th' }).locator('span').nth(1)
  ).toHaveText('5.48 (98th) (> 4.74 to ≤ 5.48)');
});

test('COG download panel offers QGIS export, ArcGIS placeholder, and source copy', async ({ page }) => {
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const layerCheckbox = page.getByRole('checkbox', { name: /^Aluminium Al %/ });
  const row = layerCheckbox.locator('xpath=ancestor::*[@data-order-key][1]');
  await row.locator('.tbtn[aria-label^="Transparency"]').click();

  await expect(row.locator('.cog-download-section')).toBeVisible();
  await expect(row.locator('.cog-download-section h4')).toHaveText('Download for Desktop GIS');
  await expect(row.locator('.cog-qgis-download')).toBeVisible();
  await expect(row.locator('.cog-arcpro-placeholder')).toBeDisabled();
  await expect(row.locator('.cog-source-copy')).toBeVisible();

  await page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Aluminium Al % DL = 0.01');
    overlay.cogState.bandCount = 1;
    overlay.cogState.rangeMin = 0;
    overlay.cogState.rangeMax = 10;
    overlay.cogState.quantileBounds = [0, 10];
    overlay.cogState.percentileRange = { min: 0.2, max: 9.8 };
  });
  const downloadPromise = page.waitForEvent('download');
  await row.locator('.cog-qgis-download').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.qlr$/);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const qlr = Buffer.concat(chunks).toString('utf8');
  expect(qlr).toContain('<!DOCTYPE qgis-layer-definition>');
  expect(qlr).toContain('name="Aluminium Al % DL = 0.01"');
  expect(qlr).toContain('<authid>EPSG:29902</authid>');
  expect(qlr).toContain('type="singlebandpseudocolor"');
  expect(qlr).toContain('colorRampType="DISCRETE"');
  expect(qlr).toContain('label="0.06 (1st)"');
});

test('GeoJSON download panel offers a vector QGIS export and source URL copy', async ({ page }) => {
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const row = page.locator('#legend [data-scale-id="Tellus Waters"]');
  await row.locator('.tbtn[aria-label^="Transparency"]').click();

  await expect(row.locator('.geojson-download-section')).toBeVisible();
  await expect(row.locator('.geojson-qgis-download')).toBeVisible();
  await expect(row.locator('.geojson-source-copy')).toBeVisible();
  await expect(row.locator('.cog-arcpro-placeholder')).toHaveCount(0);
  const controlsPrecedeLegend = await row.evaluate(element => {
    const children = [...element.children];
    return children.findIndex(child => child.classList.contains('lpanel'))
      < children.findIndex(child => child.classList.contains('geojson-class-legend'));
  });
  expect(controlsPrecedeLegend).toBe(true);

  const downloadPromise = page.waitForEvent('download');
  await row.locator('.geojson-qgis-download').click();
  const download = await downloadPromise;
  expect(download.suggestedFilename()).toMatch(/\.qlr$/);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const qlr = Buffer.concat(chunks).toString('utf8');
  expect(qlr).toContain('<provider>ogr</provider>');
  expect(qlr).toContain('type="singleSymbol"');
  expect(qlr).toContain('31,134,219,255');
  expect(qlr).toContain('type="marker"');
  expect(qlr).toContain('<wkt>GEOGCRS["WGS 84"');
  expect(qlr).toContain('<proj4>+proj=longlat +datum=WGS84 +no_defs</proj4>');
  expect(qlr).toContain('<srid>4326</srid>');
  const watersUrl = await page.evaluate(() =>
    window.CONFIG.overlays.find(overlay => overlay.id === 'Tellus Waters').url);
  expect(qlr).toContain(watersUrl);

  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async value => { window.__copiedGeojsonUrl = value; } }
    });
  });
  await row.locator('.geojson-source-copy').click();
  await expect.poll(() => page.evaluate(() => window.__copiedGeojsonUrl))
    .toBe(watersUrl);
});

test('add-data search only shows matching layers inside matching groups', async ({ page }) => {
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Site Investigations' });
  await page.getByRole('button', { name: 'Add data to the current theme' }).click();
  const search = page.getByRole('searchbox', { name: 'Search groups and layers' });
  const magneticsGroup = page.locator('#addDataList fieldset[data-group-name="Tellus Magnetics"]');
  await search.fill('Tellus Magnetics');
  await expect(magneticsGroup).toBeVisible();
  await expect(magneticsGroup.locator('.add-data-items > label:visible')).toHaveCount(0);

  await search.fill('Magnetics RTP');
  await expect(magneticsGroup.locator('.add-data-items > label:visible')).toHaveText([
    'Magnetics RTP',
    'Magnetics RTP Tilt Derivative'
  ]);
});

test('layer search loads and searches the selected GeoJSON file', async ({ page }) => {
  let requests = 0;
  await page.route('https://data.better-open-data.com/lidar_zstd/sitereports.geojson', async route => {
    requests++;
    await route.fulfill({
      status: 200,
      headers: { 'access-control-allow-origin': '*', 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'FeatureCollection',
        features: [{
          type: 'Feature',
          id: 'report-1',
          properties: { REPORT_TITLE: 'geojson-search-needle', SITE_ID: 'SR-1' },
          geometry: { type: 'Point', coordinates: [0, 0] }
        }]
      })
    });
  });
  await page.evaluate(() => {
    window.CONFIG.overlays.find(overlay => overlay.id === 'Site Reports').projection = 'EPSG:4326';
  });
  await page.getByRole('navigation', { name: 'Map tools' }).getByRole('button', { name: 'Search' }).click();
  await expect(page.locator('#searchLayer option[value="geojson:Site Reports"]')).toBeAttached();
  await page.locator('#searchLayer').selectOption('geojson:Site Reports');
  await expect(page.locator('#searchFields')).toContainText('REPORT_TITLE');
  expect(requests).toBe(1);
  await page.locator('#searchText').fill('geojson-search-needle');
  await page.locator('#runSearch').click();
  await expect(page.locator('#tablewrap')).toContainText('geojson-search-needle');
});

test('saved-session prompt offers only Resume and Reset app', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('mapviewer.session.v1', JSON.stringify({
      version: 1,
      view: { center: [-6, 54], zoom: 8 }
    }));
  });
  await page.reload();

  const dialog = page.getByRole('dialog', { name: 'Resume your previous session?' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button')).toHaveText(['Resume', 'Reset app']);
  await expect(dialog.getByRole('button', { name: /Start Over/ })).toHaveCount(0);
  const resume = dialog.getByRole('button', { name: 'Resume' });
  const reset = dialog.getByRole('button', { name: 'Reset app' });
  await expect(resume).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(reset).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(resume).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(reset).toBeFocused();
});

test('PMTiles stay hidden while the saved-session prompt is open', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('mapviewer.session.v1', JSON.stringify({
      version: 1,
      view: { center: [-6, 54], zoom: 8 }
    }));
  });
  await page.reload();

  await expect(page.getByRole('dialog', { name: 'Resume your previous session?' })).toBeVisible();
  const visibilities = await page.evaluate(() => window.MAP_STYLE.layers
    .filter(layer => ['bedrock-pmtiles', 'linear-pmtiles', 'superficial-pmtiles']
      .includes(layer.metadata?.['theme-layer']))
    .map(layer => layer.layout?.visibility));
  expect(visibilities).toHaveLength(3);
  expect(visibilities.every(visibility => visibility === 'none')).toBe(true);
});

test('resuming a saved terrain model updates its model dropdown', async ({ page }) => {
  const savedSession = {
    version: 1,
    view: { center: [-6, 54], zoom: 8 },
    terrain: { enabled: false, model: 'Ardquin_DTM', exaggeration: 1.4 }
  };
  await page.route(/Ardquin_DTM\.tif/i, route => route.fulfill({
    status: 206,
    headers: { 'access-control-allow-origin': '*' },
    body: 'range request accepted'
  }));
  await page.addInitScript(snapshot => {
    localStorage.setItem('mapviewer.session.v1', JSON.stringify(snapshot));
  }, savedSession);
  await page.reload();
  const dialog = page.getByRole('dialog', { name: 'Resume your previous session?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Resume' }).click();
  await expect(page.locator('#themeSel option').first()).toBeAttached({ timeout: 20_000 });

  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await page.getByRole('button', { name: 'Terrain settings' }).click();
  await expect(page.locator('.terrain-model')).toHaveValue('Ardquin_DTM');

  const terrainButton = page.getByRole('button', { name: '3D terrain view' });
  await expect(terrainButton).toHaveAttribute('aria-pressed', 'false');
  await terrainButton.click();
  await expect(terrainButton).toHaveAttribute('aria-pressed', 'true');
  await terrainButton.click();
  await expect(terrainButton).toHaveAttribute('aria-pressed', 'false');
});

test('shared map view URLs bypass the saved-session prompt', async ({ page }) => {
  await page.evaluate(() => {
    localStorage.setItem('mapviewer.session.v1', JSON.stringify({
      version: 1,
      view: { center: [-6, 54], zoom: 8 }
    }));
  });
  await page.goto('/index.html#8.00/54.221977/-6.081146');

  await expect(page.locator('#themeSel option').first()).toBeAttached({ timeout: 20_000 });
  await expect(page.getByRole('combobox', { name: 'Theme' })).toBeVisible();
  await expect(page.locator('#zoomLevel')).toHaveText('Zoom 8.0');
  const parsedMapHash = await page.evaluate(async () => {
    const { parseMapViewHash } = await import('/js/shared-links.js');
    return parseMapViewHash(location.hash);
  });
  expect(parsedMapHash).toMatchObject({ center: [-6.081146, 54.221977], zoom: 8 });
  await expect(page.locator('#map .maplibregl-marker')).toHaveCount(1);
  const markerFill = await page.locator('#map .maplibregl-marker path').first()
    .evaluate(path => getComputedStyle(path).fill);
  expect(markerFill).toBe('rgb(31, 42, 51)');
  await expect(page.getByRole('dialog', { name: 'Resume your previous session?' })).toBeHidden();
  await expect(page).toHaveURL(/#8\.00\/54\.221977\/-6\.081146$/);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('mapviewer.session.v1'))).not.toBeNull();
});

test('copy map link includes the current map view', async ({ page }) => {
  await page.goto('/index.html#8.00/54.221977/-6.081146/25/30');
  await expect(page.locator('#themeSel option').first()).toBeAttached({ timeout: 20_000 });
  await expect(page.getByRole('button', { name: 'Copy a link to this map view' })).toBeVisible();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__copiedMapLink = text; } }
    });
  });
  await page.getByRole('button', { name: 'Copy a link to this map view' }).click();

  const url = new URL(await page.evaluate(() => window.__copiedMapLink));
  const sharedState = JSON.parse(Buffer.from(url.hash.slice(1), 'base64').toString('utf8'));
  const mapView = await page.evaluate(async state => {
    const { sharedSessionMapView } = await import('/js/shared-links.js');
    return sharedSessionMapView(state);
  }, sharedState);
  expect(sharedState.session.theme).toBeTruthy();
  expect(mapView).toMatchObject({
    center: [-6.081146, 54.221977],
    zoom: 8,
    bearing: 25,
    pitch: 30
  });
});

test('share link restores the selected theme and enabled layer', async ({ page }) => {
  const theme = page.getByRole('combobox', { name: 'Theme' });
  await theme.selectOption({ label: 'Geological Mapping' });
  const bedrock = page.locator('#legend [data-order-key="layer:bedrock-pmtiles"]');
  const checkbox = bedrock.locator('.grprow input[type="checkbox"]');
  await checkbox.check();
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async text => { window.__copiedMapLink = text; } }
    });
  });
  await page.getByRole('button', { name: 'Copy a link to this map view' }).click();
  const url = await page.evaluate(() => window.__copiedMapLink);

  await page.goto(url);
  await expect(page.locator('#themeSel option').first()).toBeAttached({ timeout: 20_000 });
  await expect.poll(() => theme.evaluate(select => select.selectedOptions[0]?.textContent))
    .toBe('Geological Mapping');
  await expect(page.locator('#legend [data-order-key="layer:bedrock-pmtiles"] .grprow input[type="checkbox"]'))
    .toBeChecked();
});

test('encoded JSON theme share URLs bypass the saved-session prompt', async ({ page }) => {
  const state = {
    search: {},
    range: {},
    dropdown: {},
    special: null,
    hiddenTabs: [],
    map: { lat: 54.221977, lng: -6.081146, zoom: 8 }
  };
  const encoded = Buffer.from(JSON.stringify(state), 'utf8').toString('base64');
  await page.evaluate(() => {
    localStorage.setItem('mapviewer.session.v1', JSON.stringify({
      version: 1,
      view: { center: [-6, 54], zoom: 8 }
    }));
  });
  await page.goto(`/index.html#${encoded}`);

  await expect(page.locator('#themeSel option').first()).toBeAttached({ timeout: 20_000 });
  await expect(page.getByRole('combobox', { name: 'Theme' })).toBeVisible();
  await expect(page.locator('#zoomLevel')).toHaveText('Zoom 8.0');
  await expect(page.locator('#map .maplibregl-marker')).toHaveCount(0);
  await expect(page.getByRole('dialog', { name: 'Resume your previous session?' })).toBeHidden();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('mapviewer.session.v1'))).not.toBeNull();
});

test('Site Investigations exposes its vector layers and updates their map visibility', async ({ page }) => {
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Site Investigations' });

  const siteReports = page.getByRole('checkbox', { name: 'Site Reports', exact: true });
  const boreholes = page.getByRole('checkbox', { name: 'Boreholes', exact: true });
  await expect(siteReports).toBeVisible();
  await expect(boreholes).toBeVisible();
  await expect(page.getByRole('heading', { name: /Geotechnical/ })).toBeVisible();

  await page.evaluate(() => { window.__visibilityCalls.length = 0; });
  await siteReports.check();
  await expect(siteReports).toBeChecked();
  await expect.poll(() => page.evaluate(() =>
    window.__visibilityCalls.some(call =>
      call.layerId.startsWith('Site Reports') && call.visibility === 'visible'
    )
  )).toBe(true);

  await siteReports.uncheck();
  await expect(siteReports).not.toBeChecked();
  await expect.poll(() => page.evaluate(() =>
    window.__visibilityCalls.some(call =>
      call.layerId.startsWith('Site Reports') && call.visibility === 'none'
    )
  )).toBe(true);
});

test('Geological Mapping activates PMTiles layers and Add Data can add them to another theme', async ({ page }) => {
  const theme = page.getByRole('combobox', { name: 'Theme' });
  const labels = ['Bedrock geology', 'Geological linear features', 'Superficial geology'];
  await theme.selectOption({ label: 'Geological Mapping' });

  for (const label of labels) {
    const layer = page.getByRole('checkbox', { name: label, exact: true });
    await expect(layer).toBeVisible();
    if (!(await layer.isChecked())) await layer.check();
    await expect(layer).toBeChecked();
  }
  const bedrockStyle = await page.evaluate(() => {
    const layer = window.__mapInstance.getStyle().layers.find(
      candidate => candidate.metadata?.['theme-layer'] === 'bedrock-pmtiles'
    );
    return {
      fillExpression: layer.paint['fill-color'][0],
      firstLegendLabel: layer.metadata.legend.entries[0].label
    };
  });
  expect(bedrockStyle).toEqual({
    fillExpression: 'match',
    firstLegendLabel: 'LOUGHROS GROUP AND FALCARRAGH PELITES (UNDIFFERENTIATED) - QUARTZITE, SEMIPELITE AND PELITE'
  });

  await theme.selectOption({ label: 'Geophysics WMS' });
  for (const label of labels) {
    await expect(page.getByRole('checkbox', { name: label, exact: true })).toBeHidden();
  }

  await page.getByRole('button', { name: 'Add data to the current theme' }).click();
  const group = page.locator('#addDataList fieldset[data-group-name="250K Geology"]');
  await expect(group).toBeVisible();
  await group.getByRole('button', { name: 'Expand 250K Geology' }).click();
  const superficial = group.locator('input[data-kind="layer"][data-id="superficial-pmtiles"]');
  await superficial.check();
  await page.getByRole('button', { name: /^Add( \d+)? selected$/ }).click();
  await expect(page.getByRole('checkbox', { name: 'Superficial geology', exact: true })).toBeVisible();
  await expect(page.getByRole('checkbox', { name: 'Bedrock geology', exact: true })).toBeHidden();
  await expect(page.getByRole('checkbox', { name: 'Geological linear features', exact: true })).toBeHidden();
});

test('Tellus Geophysics exposes its raster groups and toggles a COG layer', async ({ page }) => {
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geophysics' });

  const legend = page.locator('#legend');
  await expect(legend).toContainText('Tellus Magnetics');
  await expect(legend).toContainText('Tellus Electromagnetics');
  await expect(legend).toContainText('Tellus Radiometrics');

  const magnetics = page.getByRole('checkbox', { name: 'Magnetics Residual', exact: true });
  await expect(magnetics).toBeVisible();
  const wasChecked = await magnetics.isChecked();
  const expectedVisibility = wasChecked ? 'none' : 'visible';
  await page.evaluate(() => { window.__visibilityCalls.length = 0; });
  if (wasChecked) await magnetics.uncheck();
  else await magnetics.check();
  await expect(magnetics).toHaveJSProperty('checked', !wasChecked);
  await expect.poll(() => page.evaluate(visibility =>
    window.__visibilityCalls.some(call =>
      call.layerId === 'Magnetics Residual' && call.visibility === visibility
    ), expectedVisibility
  )).toBe(true);
});

test('Tellus Geophysics ramp dropdown shows color previews without visible names', async ({ page }) => {
  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      bbox: [-8, 54, -7, 55],
      images: [{ isMask: false, zoom: 0 }]
    });
    window.MaplibreCOGProtocol.locationValues = async (_url, point) => [point.longitude];
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geophysics' });
  const magnetics = page.getByRole('checkbox', { name: 'Magnetics Residual', exact: true });
  await magnetics.check();
  const row = magnetics.locator('xpath=ancestor::*[@data-order-key][1]');
  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await row.locator('.tbtn[aria-label^="Transparency"]').click();

  const picker = row.locator('.cog-ramp-picker-button');
  await expect(picker).toBeVisible();
  await expect(picker).toHaveText('');
  await expect(picker).toHaveAttribute('aria-label', /^Color ramp: /);
  await picker.click();
  const options = row.locator('.cog-ramp-option');
  await expect(options.first()).toBeVisible();
  const visualOptions = await options.evaluateAll(elements => elements.map(option => ({
    text: option.textContent.trim(),
    label: option.getAttribute('aria-label'),
    preview: getComputedStyle(option.querySelector('.cog-ramp-preview')).backgroundImage
  })));
  expect(visualOptions.every(option => !option.text && option.label && option.preview !== 'none')).toBe(true);
});

test('COG histogram clips and persists the displayed value range', async ({ page }) => {
  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      bbox: [-8, 54, -7, 55],
      images: [{ isMask: false, zoom: 0 }]
    });
    window.MaplibreCOGProtocol.locationValues = async (_url, point) => [point.longitude];
    window.__cogClipSourceUrls = [];
    const prototype = window.maplibregl.Map.prototype;
    const addSource = prototype.addSource;
    prototype.addSource = function (id, source, ...args) {
      if (id.includes('__cog_color')) window.__cogClipSourceUrls.push(source.url);
      return addSource.call(this, id, source, ...args);
    };
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geophysics' });
  const magnetics = page.getByRole('checkbox', { name: 'Magnetics Residual', exact: true });
  await magnetics.check();
  const row = magnetics.locator('xpath=ancestor::*[@data-order-key][1]');
  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await row.locator('.tbtn[aria-label^="Transparency"]').click();

  const histogram = row.locator('.cog-clip-histogram');
  await expect(histogram).toBeVisible();
  await expect(histogram.locator('.cog-clip-bin')).toHaveCount(64);
  await expect(row.locator('.cog-ramp-mode-select option[value="percentile"]')).toHaveCount(0);
  await row.locator('.cog-clip-presets button', { hasText: '2-98%' }).click();
  await expect.poll(() => page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return overlay.cogState.clipRange;
  })).toEqual(await page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return overlay.cogState.percentileRange;
  }));
  const minimum = row.locator('.cog-clip-value-min');
  await minimum.fill('-7.5');
  await minimum.press('Tab');
  await expect.poll(() => page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return overlay.cogState.clipRange?.min;
  })).toBe(-7.5);
  await expect.poll(() => page.evaluate(() => window.__cogClipSourceUrls.at(-1)))
    .toContain('],-7.5,');
  await expect.poll(() => page.evaluate(() => {
    const key = Object.keys(localStorage).find(item => item.startsWith('mapviewer.session'));
    const snapshot = key ? JSON.parse(localStorage.getItem(key)) : null;
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return snapshot?.cogs?.[overlay.id]?.clipRange?.min;
  })).toBe(-7.5);
  await row.locator('.cog-clip-presets button', { hasText: 'Min/Max' }).click();
  const minimumSlider = row.locator('.cog-clip-slider-min');
  const startingMinimum = Number(await minimumSlider.inputValue());
  await minimumSlider.focus();
  await minimumSlider.press('ArrowRight');
  await expect.poll(() => page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return overlay.cogState.clipRange?.min;
  })).toBeGreaterThan(startingMinimum);
});

test('COG style reset restores configured defaults and persists them', async ({ page }) => {
  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      bbox: [-8, 54, -7, 55],
      images: [{ isMask: false, zoom: 0 }]
    });
    window.MaplibreCOGProtocol.locationValues = async (_url, point) => [point.longitude];
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geophysics' });
  const magnetics = page.getByRole('checkbox', { name: 'Magnetics Residual', exact: true });
  await magnetics.check();
  const row = magnetics.locator('xpath=ancestor::*[@data-order-key][1]');
  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await row.locator('.tbtn[aria-label^="Transparency"]').click();
  await expect(row.locator('.cog-clip-histogram')).toBeVisible();

  await row.locator('.cog-ramp-mode-select').selectOption('continuous');
  await row.locator('.cog-ramp-picker-button').click();
  await row.locator('.cog-ramp-option[aria-label="Viridis"]').click();
  await row.locator('.cog-clip-presets button', { hasText: '2-98%' }).click();
  const reset = row.getByRole('button', { name: 'Reset style to default' });
  await expect(reset).toBeEnabled();
  await reset.click();

  await expect(row.locator('.cog-ramp-mode-select')).toHaveValue('quantile');
  await expect.poll(() => page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return {
      ramp: overlay.cogState.ramp,
      mode: overlay.cogState.mode,
      clipRange: overlay.cogState.clipRange
    };
  })).toEqual({
    ramp: 'CET rainbow4',
    mode: 'quantile',
    clipRange: null
  });
  await expect(reset).toBeDisabled();
  await expect.poll(() => page.evaluate(() => {
    const key = Object.keys(localStorage).find(item => item.startsWith('mapviewer.session'));
    const snapshot = key ? JSON.parse(localStorage.getItem(key)) : null;
    return snapshot?.cogs?.['Magnetics Residual'];
  })).toMatchObject({
    ramp: 'CET rainbow4',
    mode: 'quantile',
    clipRange: null
  });
});

test('COG values are sampled only on an explicit map click', async ({ page }) => {
  await page.evaluate(() => {
    const protocol = window.MaplibreCOGProtocol;
    protocol.getCogMetadata = async () => ({
      bitsPerSample: [16],
      bbox: [-8, 54, -7, 55],
      images: [{ isMask: false, zoom: 0 }]
    });
    window.__cogValueCalls = [];
    protocol.locationValues = async (url, point, zoom) => {
      window.__cogValueCalls.push({ url, point, zoom });
      return [point.longitude];
    };
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geophysics' });
  const magnetics = page.getByRole('checkbox', { name: 'Magnetics Residual', exact: true });
  await magnetics.check();
  const row = magnetics.locator('xpath=ancestor::*[@data-order-key][1]');
  await page.getByRole('button', { name: 'Advanced mode' }).click();
  await row.locator('.tbtn[aria-label^="Transparency"]').click();
  await expect(row.locator('.cog-clip-histogram')).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const overlay = window.CONFIG.overlays.find(item => item.name === 'Magnetics Residual');
    return overlay.cogState.controlsInitialized;
  })).toBe(true);

  await page.evaluate(() => { window.__cogValueCalls.length = 0; });
  const canvas = await page.locator('.maplibregl-canvas').boundingBox();
  const point = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
  await page.mouse.move(point.x, point.y);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__cogValueCalls)).toHaveLength(0);

  await page.mouse.click(point.x, point.y);
  await expect.poll(() => page.evaluate(() => window.__cogValueCalls.length)).toBe(1);
  await expect(page.locator('#cogValues')).toContainText('Magnetics Residual:');
  const [call] = await page.evaluate(() => window.__cogValueCalls);
  expect(call.zoom).toBeCloseTo(await page.evaluate(() => window.__mapInstance.getZoom()));
});

test('Tellus Geochemistry samples only the COG layer that is enabled', async ({ page }) => {
  await page.route('https://data.better-open-data.com/**', route => route.abort());
  await page.evaluate(() => {
    const protocol = window.MaplibreCOGProtocol;
    window.__cogMetadataCalls = [];
    window.__cogRangeCalls = [];
    protocol.getCogMetadata = async url => {
      window.__cogMetadataCalls.push(url);
      return { bitsPerSample: [16], bbox: [-8, 54, -7, 55], images: [{ isMask: false, zoom: 0 }] };
    };
    protocol.locationValues = async url => {
      window.__cogRangeCalls.push(url);
      throw new Error('Stop after observing the first range batch');
    };
  });
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const aluminium = page.getByRole('checkbox', { name: /^Aluminium Al %/ });
  const antimony = page.getByRole('checkbox', { name: /^Antimony Sb mg\/kg/ });
  await expect(aluminium).toBeVisible();
  await expect(aluminium).not.toBeChecked();
  await aluminium.check();
  await expect(aluminium).toBeChecked();
  await expect(antimony).not.toBeChecked();
  await expect.poll(() => page.evaluate(() => window.__cogMetadataCalls.length)).toBe(1);
  await expect.poll(() => page.evaluate(() => window.__cogRangeCalls.length)).toBe(32);
  expect(await page.evaluate(() => window.__cogMetadataCalls[0])).toContain('/Aluminium');
  expect(await page.evaluate(() => [...new Set(window.__cogRangeCalls)])).toHaveLength(1);

  await aluminium.uncheck();
  await antimony.check();
  await expect.poll(() => page.evaluate(() => window.__cogMetadataCalls.length)).toBe(2);
  await expect.poll(() => page.evaluate(() => window.__cogRangeCalls.length)).toBe(64);
  const requestedUrls = await page.evaluate(() => [...new Set(window.__cogRangeCalls)]);
  expect(requestedUrls).toHaveLength(2);
  expect(requestedUrls.some(url => url.includes('/Antimony%20Sb'))).toBe(true);
});

test('switching between Site Investigations and Tellus Geophysics preserves theme visibility', async ({ page }) => {
  const theme = page.getByRole('combobox', { name: 'Theme' });
  const siteReports = page.getByRole('checkbox', { name: 'Site Reports', exact: true });
  const magnetics = page.getByRole('checkbox', { name: 'Magnetics Residual', exact: true });

  await theme.selectOption({ label: 'Site Investigations' });
  await expect(siteReports).toBeVisible();
  await siteReports.check();
  await expect(siteReports).toBeChecked();

  await page.evaluate(() => { window.__visibilityCalls.length = 0; });
  await theme.selectOption({ label: 'Tellus Geophysics' });
  await expect(siteReports).toBeHidden();
  await expect(magnetics).toBeVisible();
  await expect.poll(() => page.evaluate(() =>
    window.__visibilityCalls.some(call =>
      call.layerId.startsWith('Site Reports') && call.visibility === 'none'
    )
  )).toBe(true);

  if (await magnetics.isChecked()) await magnetics.uncheck();
  await magnetics.check();
  await expect(magnetics).toBeChecked();

  await page.evaluate(() => { window.__visibilityCalls.length = 0; });
  await theme.selectOption({ label: 'Site Investigations' });
  await expect(siteReports).toBeVisible();
  await expect(siteReports).toBeChecked();
  await expect(magnetics).toBeHidden();
  await expect.poll(() => page.evaluate(() =>
    window.__visibilityCalls.some(call =>
      call.layerId.startsWith('Site Reports') && call.visibility === 'visible'
    )
  )).toBe(true);
  await expect.poll(() => page.evaluate(() =>
    window.__visibilityCalls.some(call =>
      call.layerId === 'Magnetics Residual' && call.visibility === 'none'
    )
  )).toBe(true);
});

test('overlay groups preserve visibility per theme', async ({ page }) => {
  await page.evaluate(() => {
    window.MaplibreCOGProtocol.getCogMetadata = async () => ({ bitsPerSample: [16, 16, 16] });
  });
  const theme = page.getByRole('combobox', { name: 'Theme' });
  const groupLayers = name => page.locator(
    `#legend .lgroup[data-group-name="${name}"] .lgbody .grprow input[type="checkbox"]`
  );
  await theme.selectOption({ label: 'Tellus Geophysics' });

  const magnetics = groupLayers('Tellus Magnetics');
  const electromagnetics = groupLayers('Tellus Electromagnetics');
  const radiometrics = groupLayers('Tellus Radiometrics');
  await expect(magnetics.first()).toBeChecked();
  expect(await electromagnetics.evaluateAll(inputs => inputs.map(input => input.checked))).toEqual(
    new Array(await electromagnetics.count()).fill(false)
  );
  expect(await radiometrics.evaluateAll(inputs => inputs.map(input => input.checked))).toEqual(
    new Array(await radiometrics.count()).fill(false)
  );
  await magnetics.first().uncheck();
  await magnetics.nth(1).check();

  await theme.selectOption({ label: 'Tellus Geochemistry' });
  const geochemistry = groupLayers('Tellus Soils A Aqua Regia');
  expect(await geochemistry.evaluateAll(inputs => inputs.some(input => input.checked))).toBe(false);
  await geochemistry.first().check();
  await geochemistry.first().uncheck();
  await geochemistry.nth(1).check();

  await theme.selectOption({ label: 'Tellus Geophysics' });
  await expect(magnetics.first()).not.toBeChecked();
  await expect(magnetics.nth(1)).toBeChecked();
  expect(await electromagnetics.evaluateAll(inputs => inputs.map(input => input.checked))).toEqual(
    new Array(await electromagnetics.count()).fill(false)
  );
  expect(await radiometrics.evaluateAll(inputs => inputs.map(input => input.checked))).toEqual(
    new Array(await radiometrics.count()).fill(false)
  );

  await theme.selectOption({ label: 'Tellus Geochemistry' });
  await expect(geochemistry.first()).not.toBeChecked();
  await expect(geochemistry.nth(1)).toBeChecked();
});

test('GeoJSON data loads on first effective visibility and is reused', async ({ page }) => {
  const dataUrl = await page.evaluate(() =>
    window.CONFIG.overlays.find(overlay => overlay.id === 'Tellus Waters').url);
  const initialRequests = await page.evaluate(url =>
    performance.getEntriesByName(url).length, dataUrl);
  expect(initialRequests).toBe(0);

  const requestedUrls = [];
  page.on('request', request => {
    if (request.url() === dataUrl) requestedUrls.push(request.url());
  });
  const requestPromise = page.waitForRequest(request => request.url() === dataUrl);
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  await requestPromise;

  const layer = page.locator('#legend [data-scale-id="Tellus Waters"]');
  const classes = layer.locator('.geojson-class-entry');
  await expect(classes).toHaveCount(1);
  await expect(classes.first()).toContainText('Tellus Waters');
  await expect(layer.locator('.geojson-load-status')).toBeHidden();
  await expect(layer.locator('.grprow .geojson-swatch')).toHaveCount(0);
  await expect(classes.first().locator('.geojson-point')).toBeVisible();
  await expect(classes.first().locator('.geojson-line, .geojson-polygon')).toHaveCount(0);
  expect(requestedUrls).toHaveLength(1);

  const checkbox = layer.locator('.grprow input[type="checkbox"]');
  if (await checkbox.isChecked()) await checkbox.uncheck();
  await checkbox.check();
  await page.waitForTimeout(100);
  expect(requestedUrls).toHaveLength(1);
});

test('Bedrock Aquifer Classification adds a data-driven polygon fill layer', async ({ page }) => {
  const hydroUrl = await page.evaluate(() =>
    window.CONFIG.overlays.find(overlay => overlay.id === 'Bedrock Aquifer Classification').url);
  const hydroRequest = page.waitForRequest(request => request.url() === hydroUrl);
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Hydrogeology' });
  await hydroRequest;
  const hydroLayer = page.locator('#legend [data-scale-id="Bedrock Aquifer Classification"]');
  await expect(hydroLayer).toBeVisible();
  await expect(hydroLayer.locator('.grprow .geojson-swatch')).toHaveCount(0);
  const fillLayer = await page.evaluate(() => {
    const map = window.__mapInstance;
    const layer = map?.getLayer('Bedrock Aquifer Classification-fill');
    return layer && {
      type: layer.type,
      color: map.getPaintProperty('Bedrock Aquifer Classification-fill', 'fill-color')
    };
  });
  expect(fillLayer?.type).toBe('fill');
  expect(fillLayer.color[0]).toBe('match');
  expect(fillLayer.color).toContain('Dalradian');
  expect(fillLayer.color).toContain('#c3afd5');

  await expect(hydroLayer.locator('.geojson-class-entry .geojson-polygon')).toHaveCount(14);
  await expect(hydroLayer.locator('.geojson-class-entry .geojson-line, .geojson-class-entry .geojson-point')).toHaveCount(0);
});

test('GeoJSON config legend is shown in Basic mode and can be classified in Advanced mode', async ({ page }) => {
  await page.getByRole('combobox', { name: 'Theme' }).selectOption({ label: 'Tellus Geochemistry' });
  const layer = page.locator('#legend [data-scale-id="Tellus Waters"]');
  await expect(layer.locator('.geojson-class-entry')).toHaveCount(1);
  await expect(layer.locator('.geojson-class-entry').first()).toContainText('Tellus Waters');
  await expect(layer.locator('.geojson-class-entry .geojson-point')).toHaveCSS('background-color', 'rgb(31, 134, 219)');
  await expect(layer.getByRole('button', { name: 'Classify Tellus Waters' })).toBeHidden();

  await page.getByRole('button', { name: 'Advanced mode' }).click();
  const classifyButton = layer.getByRole('button', { name: 'Classify Tellus Waters' });
  await expect(classifyButton).toBeEnabled();
  await classifyButton.click();

  const dialog = page.getByRole('dialog', { name: 'Classify Tellus Waters layer' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#geojsonStyleTitle')).toHaveText('Classify Tellus Waters layer');
  await expect(dialog.locator('#geojsonStyleDescription')).toHaveText(
    'Custom classification applies for this page session; the configured style remains the reset option.'
  );
  await dialog.locator('#geojsonStyleField').selectOption('CU');
  await expect(dialog.locator('#geojsonStyleMethod option[value="unique_values"]')).toBeDisabled();
  await dialog.locator('#geojsonStyleMethod').selectOption('equal_interval');
  await dialog.locator('#geojsonClassCount').fill('4');
  await dialog.locator('#geojsonStyleRampButton').click();
  await dialog.getByRole('option', { name: 'Plasma' }).click();
  await dialog.getByRole('button', { name: 'Apply' }).click();

  await expect(dialog).toBeHidden();
  await expect(layer.locator('.geojson-legend-title')).toHaveText('CU');
  await expect(layer.locator('.geojson-class-entry')).toHaveCount(4);
  await expect(layer.locator('.geojson-class-entry').first().locator('.geojson-point')).toHaveCSS('background-color', 'rgb(13, 8, 135)');

  await classifyButton.click();
  await dialog.locator('#geojsonStyleMethod').selectOption('tellus_percentile');
  await expect(dialog.locator('#geojsonClassCountRow')).toBeHidden();
  await expect(dialog.locator('#geojsonClassCount')).toBeDisabled();
  await dialog.getByRole('button', { name: 'Apply' }).click();
  const percentileClasses = layer.locator('.geojson-class-entry');
  const percentileClassCount = await percentileClasses.count();
  expect(percentileClassCount).toBeGreaterThan(1);
  expect(percentileClassCount).toBeLessThanOrEqual(17);
  const percentileLabels = await layer.locator('.geojson-class-entry > label > span:not(.sw)').allTextContents();
  expect(percentileLabels.every(label => /^-?\d+\.\d{2} \(\d+(st|nd|rd|th)\)$/.test(label))).toBe(true);
  const firstPercentileLabel = percentileLabels[0];
  const lastPercentileLabel = percentileLabels.at(-1);
  const sortButton = layer.getByRole('button', { name: 'Show highest percentiles first' });
  await sortButton.click();
  await expect(percentileClasses.first().locator('label > span:not(.sw)')).toHaveText(lastPercentileLabel);
  await expect(percentileClasses.last().locator('label > span:not(.sw)')).toHaveText(firstPercentileLabel);
  await layer.getByRole('button', { name: 'Show lowest percentiles first' }).click();
  await expect(percentileClasses.first().locator('label > span:not(.sw)')).toHaveText(firstPercentileLabel);

  await classifyButton.click();
  await dialog.locator('#geojsonStyleMethod').selectOption('manual_breaks');
  await expect(dialog.locator('#geojsonManualBreaksRow')).toBeVisible();
  const percentileBreaks = await page.evaluate(() => {
    const expression = window.__mapInstance.getPaintProperty('Tellus Waters-points', 'circle-color');
    return expression.filter((_, index) => index >= 3 && index % 2 === 1).slice(0, 2);
  });
  expect(percentileBreaks).toHaveLength(2);
  await dialog.locator('#geojsonManualBreaks').fill(percentileBreaks.join(', '));
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await expect(dialog).toBeHidden();
  await expect(layer.locator('.geojson-class-entry')).toHaveCount(3);

  await classifyButton.click();
  await dialog.getByRole('button', { name: 'Reset to default' }).click();

  await expect(layer.locator('.geojson-legend-title')).toHaveCount(0);
  await expect(layer.locator('.geojson-class-entry')).toHaveCount(1);
  await expect(layer.locator('.geojson-class-entry').first()).toContainText('Tellus Waters');
  await expect(layer.locator('.geojson-class-entry .geojson-point')).toHaveCSS('background-color', 'rgb(31, 134, 219)');
});
