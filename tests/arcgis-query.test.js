import assert from 'node:assert/strict';
import test from 'node:test';
import {
  arcgisLayerIds,
  buildArcgisObjectIdsBatchUrl,
  buildArcgisObjectIdsUrl,
  buildArcgisQueryUrl,
  parseArcgisObjectIdsResponse,
  parseArcgisQueryResponse
} from '../js/arcgis-query.js';

test('ArcGIS query URL targets the layer and requests attributes intersecting the click envelope', () => {
  const url = new URL(buildArcgisQueryUrl(
    'https://example.org/arcgis/rest/services/test/MapServer/',
    '0',
    { xmin: -6, ymin: 54, xmax: -5, ymax: 55 }
  ));
  assert.equal(url.pathname, '/arcgis/rest/services/test/MapServer/0/query');
  assert.deepEqual(JSON.parse(url.searchParams.get('geometry')), {
    xmin: -6,
    ymin: 54,
    xmax: -5,
    ymax: 55,
    spatialReference: { wkid: 4326 }
  });
  assert.equal(url.searchParams.get('geometryType'), 'esriGeometryEnvelope');
  assert.equal(url.searchParams.get('inSR'), '4326');
  assert.equal(url.searchParams.get('spatialRel'), 'esriSpatialRelIntersects');
  assert.equal(url.searchParams.get('outFields'), '*');
  assert.equal(url.searchParams.get('returnGeometry'), 'false');
  assert.equal(url.searchParams.has('resultRecordCount'), false);
  assert.equal(url.searchParams.get('f'), 'json');
});

test('ArcGIS object-ID fallback URLs omit pagination and validate ID batches', () => {
  const idsUrl = new URL(buildArcgisObjectIdsUrl(
    'https://example.org/MapServer/',
    '0',
    { xmin: -6, ymin: 54, xmax: -5, ymax: 55 }
  ));
  assert.equal(idsUrl.searchParams.get('returnIdsOnly'), 'true');
  assert.equal(idsUrl.searchParams.has('outFields'), false);
  assert.equal(idsUrl.searchParams.has('resultRecordCount'), false);
  assert.deepEqual(parseArcgisObjectIdsResponse({ objectIds: [1, 2, 3] }), [1, 2, 3]);
  assert.throws(() => parseArcgisObjectIdsResponse({ error: { code: 400, message: 'Query failed' } }),
    /code 400: Query failed/);
  assert.throws(() => parseArcgisObjectIdsResponse({ objectIds: ['one'] }), /objectIds array/);

  const batchUrl = new URL(buildArcgisObjectIdsBatchUrl(idsUrl.href, [1, 2, 3]));
  assert.equal(batchUrl.searchParams.get('objectIds'), '1,2,3');
  assert.throws(() => buildArcgisObjectIdsBatchUrl(idsUrl.href, []), /Invalid ArcGIS object IDs/);
});

test('ArcGIS query URL accepts a polygon for box selection', () => {
  const geometry = {
    rings: [[[-6, 55], [-5, 55], [-5, 54], [-6, 54], [-6, 55]]]
  };
  const url = new URL(buildArcgisQueryUrl(
    'https://example.org/arcgis/rest/services/test/MapServer/',
    '0',
    geometry,
    'esriGeometryPolygon',
    true
  ));
  assert.equal(url.searchParams.get('geometryType'), 'esriGeometryPolygon');
  assert.deepEqual(JSON.parse(url.searchParams.get('geometry')), {
    ...geometry,
    spatialReference: { wkid: 4326 }
  });
  assert.equal(url.searchParams.get('returnGeometry'), 'true');
  assert.equal(url.searchParams.get('outSR'), '4326');
});

test('ArcGIS query supports configured IDs and a layer ID embedded in the service URL', () => {
  assert.deepEqual(arcgisLayerIds('show:0, 2', 'https://example.org/MapServer/'), ['0', '2']);
  assert.deepEqual(arcgisLayerIds(undefined, 'https://example.org/MapServer/3'), ['3']);
  assert.throws(() => arcgisLayerIds('all', 'https://example.org/MapServer/'), /Invalid ArcGIS layer IDs/);
});

test('ArcGIS query response returns feature attributes and surfaces service errors', () => {
  assert.deepEqual(parseArcgisQueryResponse({
    features: [{ attributes: { REPORT: 'Borehole report', OBJECTID: 8 } }]
  }), [{ REPORT: 'Borehole report', OBJECTID: 8 }]);
  assert.throws(() => parseArcgisQueryResponse({ error: { code: 400, message: 'Bad query' } }),
    /code 400: Bad query/);
  assert.throws(() => parseArcgisQueryResponse({}), /expected a features array/);
  assert.throws(() => parseArcgisQueryResponse({ features: [{}] }), /missing attributes/);
  assert.throws(() => parseArcgisQueryResponse({ features: [], exceededTransferLimit: true }),
    /exceeded the record limit/);
});

test('ArcGIS box-query responses provide a zoom point from returned geometry', () => {
  assert.deepEqual(parseArcgisQueryResponse({
    features: [{
      attributes: { REPORT: 'Borehole report' },
      geometry: { rings: [[[-6, 54], [-4, 54], [-4, 56], [-6, 56], [-6, 54]]] }
    }]
  }, { includeGeometry: true }), [{
    attributes: { REPORT: 'Borehole report' },
    geometry: { type: 'Point', coordinates: [-5, 55] }
  }]);
  assert.deepEqual(parseArcgisQueryResponse({
    features: [{ attributes: { REPORT: 'No geometry' } }]
  }, { includeGeometry: true }), [{
    attributes: { REPORT: 'No geometry' },
    geometry: null
  }]);
});

test('ArcGIS query rejects invalid service URLs and envelopes', () => {
  assert.throws(() => buildArcgisQueryUrl('https://example.org/tiles/', '0', {
    xmin: 0, ymin: 0, xmax: 1, ymax: 1
  }), /Not an ArcGIS MapServer URL/);
  assert.throws(() => buildArcgisQueryUrl('https://example.org/MapServer/', 'x', {
    xmin: 0, ymin: 0, xmax: 1, ymax: 1
  }), /Invalid ArcGIS layer ID/);
  assert.throws(() => buildArcgisQueryUrl('https://example.org/MapServer/', '0', {
    xmin: 2, ymin: 0, xmax: 1, ymax: 1
  }), /Invalid ArcGIS query envelope/);
  assert.throws(() => buildArcgisQueryUrl('https://example.org/MapServer/', '0', {}, 'esriGeometryPolygon'),
    /Invalid ArcGIS query polygon/);
});
