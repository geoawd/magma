import {
  arcgisLayerIds,
  buildArcgisObjectIdsBatchUrl,
  buildArcgisObjectIdsUrl,
  buildArcgisQueryUrl,
  parseArcgisObjectIdsResponse,
  parseArcgisQueryResponse
} from './arcgis-query.js';

const OBJECT_ID_BATCH_SIZE = 500;

export function createArcgisQueryController({
  getOverlays,
  fetchImpl = globalThis.fetch,
  notify = () => {}
}) {
  if (typeof getOverlays !== 'function') throw new TypeError('getOverlays must be a function.');
  if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function.');

  let activeController = null;

  const cancel = () => {
    activeController?.abort();
    activeController = null;
  };

  async function fetchJson(url, signal) {
    const response = await fetchImpl(url, { signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  }

  async function fetchObjectIdBatch(queryUrl, objectIds, signal, includeGeometry) {
    const response = await fetchJson(buildArcgisObjectIdsBatchUrl(queryUrl, objectIds), signal);
    if (response?.exceededTransferLimit === true && objectIds.length > 1) {
      const midpoint = Math.floor(objectIds.length / 2);
      const first = await fetchObjectIdBatch(queryUrl, objectIds.slice(0, midpoint), signal, includeGeometry);
      const second = await fetchObjectIdBatch(queryUrl, objectIds.slice(midpoint), signal, includeGeometry);
      return [...first, ...second];
    }
    return parseArcgisQueryResponse(response, { includeGeometry });
  }

  async function queryLayer(overlay, layerId, geometry, geometryType, includeGeometry, signal) {
    const queryUrl = buildArcgisQueryUrl(overlay.url, layerId, geometry, geometryType, includeGeometry);
    const response = await fetchJson(queryUrl, signal);
    let results;
    if (response?.exceededTransferLimit === true) {
      const idResponse = await fetchJson(
        buildArcgisObjectIdsUrl(overlay.url, layerId, geometry, geometryType),
        signal
      );
      const objectIds = parseArcgisObjectIdsResponse(idResponse);
      results = [];
      for (let index = 0; index < objectIds.length; index += OBJECT_ID_BATCH_SIZE) {
        results.push(...await fetchObjectIdBatch(
          queryUrl,
          objectIds.slice(index, index + OBJECT_ID_BATCH_SIZE),
          signal,
          includeGeometry
        ));
      }
    } else {
      results = parseArcgisQueryResponse(response, { includeGeometry });
    }
    return results.map(result => ({
      sourceLayer: overlay.name || overlay.id,
      layer: { id: overlay.id },
      properties: includeGeometry ? result.attributes : result,
      ...(includeGeometry && result.geometry ? { geometry: result.geometry } : {})
    }));
  }

  const query = async (geometry, geometryType = 'esriGeometryEnvelope', includeGeometry = false) => {
    cancel();
    const controller = new AbortController();
    activeController = controller;
    const jobs = [];
    const errors = [];

    getOverlays().forEach(overlay => {
      try {
        arcgisLayerIds(overlay.layers, overlay.url).forEach(layerId => {
          jobs.push({
            overlay,
            run: () => queryLayer(
              overlay, layerId, geometry, geometryType, includeGeometry, controller.signal
            )
          });
        });
      } catch (error) {
        errors.push(`${overlay.name || overlay.id}: ${error.message}`);
      }
    });

    try {
      const results = await Promise.allSettled(jobs.map(job => job.run()));
      if (controller.signal.aborted) return [];
      const features = [];
      results.forEach((result, index) => {
        if (result.status === 'fulfilled') features.push(...result.value);
        else if (result.reason?.name !== 'AbortError') {
          errors.push(`${jobs[index].overlay.name || jobs[index].overlay.id}: ${result.reason.message}`);
        }
      });
      if (errors.length) notify(`Could not query ArcGIS layer${errors.length > 1 ? 's' : ''}: ${errors.join('; ')}`);
      return features;
    } finally {
      if (activeController === controller) activeController = null;
    }
  };

  return { query, cancel };
}
