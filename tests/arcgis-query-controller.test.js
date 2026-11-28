import assert from 'node:assert/strict';
import test from 'node:test';
import { createArcgisQueryController } from '../js/arcgis-query-controller.js';

const envelope = { xmin: -6, ymin: 54, xmax: -5, ymax: 55 };

test('ArcGIS query controller cancels a stale request when a new query starts', async () => {
  const signals = [];
  const requests = [];
  const controller = createArcgisQueryController({
    getOverlays: () => [{
      id: 'reports',
      name: 'Reports',
      url: 'https://example.org/MapServer/',
      layers: '0'
    }],
    fetchImpl: (_url, { signal }) => new Promise(resolve => {
      signals.push(signal);
      requests.push(resolve);
      signal.addEventListener('abort', () => {
        const error = new Error('Aborted');
        error.name = 'AbortError';
        resolve(Promise.reject(error));
      }, { once: true });
    })
  });

  const first = controller.query(envelope);
  const second = controller.query(envelope);
  assert.equal(signals[0].aborted, true);
  requests[1]({
    ok: true,
    json: async () => ({ features: [{ attributes: { id: 2 } }] })
  });

  assert.deepEqual(await first, []);
  assert.deepEqual(await second, [{
    sourceLayer: 'Reports',
    layer: { id: 'reports' },
    properties: { id: 2 }
  }]);
});

test('ArcGIS query controller reports service errors but ignores cancellation errors', async () => {
  const messages = [];
  const controller = createArcgisQueryController({
    getOverlays: () => [{
      id: 'reports',
      name: 'Reports',
      url: 'https://example.org/MapServer/',
      layers: '0'
    }],
    fetchImpl: async () => ({ ok: false, status: 503 }),
    notify: message => messages.push(message)
  });

  assert.deepEqual(await controller.query(envelope), []);
  assert.deepEqual(messages, ['Could not query ArcGIS layer: Reports: HTTP 503']);
});

test('ArcGIS query controller retries transfer-limited queries using object ID batches', async () => {
  const requests = [];
  const controller = createArcgisQueryController({
    getOverlays: () => [{
      id: 'geothermal',
      name: 'Geothermal resource',
      url: 'https://example.org/MapServer/',
      layers: '95'
    }],
    fetchImpl: async (url, { signal }) => {
      assert.equal(signal.aborted, false);
      const requestUrl = new URL(url);
      requests.push(requestUrl);
      if (requestUrl.searchParams.get('returnIdsOnly') === 'true') {
        return { ok: true, json: async () => ({ objectIds: [1, 2, 3] }) };
      }
      const objectIds = requestUrl.searchParams.get('objectIds');
      if (objectIds) {
        return {
          ok: true,
          json: async () => ({
            features: objectIds.split(',').map(id => ({ attributes: { FID: Number(id) } }))
          })
        };
      }
      return { ok: true, json: async () => ({ features: [], exceededTransferLimit: true }) };
    }
  });

  const features = await controller.query(envelope);
  assert.deepEqual(features, [1, 2, 3].map(id => ({
    sourceLayer: 'Geothermal resource',
    layer: { id: 'geothermal' },
    properties: { FID: id }
  })));
  assert.equal(requests.length, 3);
  assert.equal(requests[0].searchParams.has('resultRecordCount'), false);
  assert.equal(requests[1].searchParams.get('returnIdsOnly'), 'true');
  assert.equal(requests[2].searchParams.get('objectIds'), '1,2,3');
});

test('ArcGIS object-ID batches split again when a service still reports a transfer limit', async () => {
  const requests = [];
  const controller = createArcgisQueryController({
    getOverlays: () => [{
      id: 'reports',
      name: 'Reports',
      url: 'https://example.org/MapServer/',
      layers: '0'
    }],
    fetchImpl: async url => {
      const requestUrl = new URL(url);
      requests.push(requestUrl);
      if (requestUrl.searchParams.get('returnIdsOnly') === 'true')
        return { ok: true, json: async () => ({ objectIds: [1, 2] }) };
      const objectIds = requestUrl.searchParams.get('objectIds');
      if (!objectIds) return { ok: true, json: async () => ({ features: [], exceededTransferLimit: true }) };
      const ids = objectIds.split(',').map(Number);
      if (ids.length > 1)
        return { ok: true, json: async () => ({ features: [], exceededTransferLimit: true }) };
      return {
        ok: true,
        json: async () => ({
          features: [{ attributes: { FID: ids[0] }, geometry: { x: ids[0], y: ids[0] } }]
        })
      };
    }
  });

  const features = await controller.query(envelope, 'esriGeometryEnvelope', true);
  assert.deepEqual(features.map(feature => [feature.properties.FID, feature.geometry.coordinates]), [
    [1, [1, 1]],
    [2, [2, 2]]
  ]);
  assert.equal(requests.filter(url => url.searchParams.has('objectIds')).length, 3);
});
