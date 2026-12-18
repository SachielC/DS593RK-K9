function combineRelation(edgeType, upstreamType) {
  if (edgeType === 'ACCESSED_BY' || upstreamType === 'ACCESSED_BY') return 'ACCESSED_BY';
  if (edgeType === 'SHARED_AMONG' || upstreamType === 'SHARED_AMONG') return 'SHARED_AMONG';
  return 'OWNED_BY';
}

function inferOwners(graph, collectionName, visited = new Set()) {
  if (visited.has(collectionName)) return [];
  visited.add(collectionName);

  const edges = graph.getEdgesFrom(collectionName);
  const results = [];

  for (const edge of edges) {
    if (edge.type !== 'OWNED_BY' && edge.type !== 'ACCESSED_BY' && edge.type !== 'SHARED_AMONG') continue;

    results.push({
      dataSubject: edge.to,
      path:        [collectionName, edge.field, edge.to],
      type:        edge.type,
      onDelete:    edge.onDelete,
    });

    const upstream = inferOwners(graph, edge.to, new Set(visited));
    for (const upEntry of upstream) {
      results.push({
        dataSubject: upEntry.dataSubject,
        path:        [collectionName, edge.field, ...upEntry.path],
        type:        combineRelation(edge.type, upEntry.type),
        onDelete:    edge.onDelete === 'CASCADE' ? upEntry.onDelete : edge.onDelete,
      });
    }
  }

  return results;
}

function buildOwnershipMap(graph) {
  const map = new Map();
  for (const collection of graph.getCollections()) {
    map.set(collection, inferOwners(graph, collection));
  }
  return map;
}

module.exports = { inferOwners, buildOwnershipMap };
