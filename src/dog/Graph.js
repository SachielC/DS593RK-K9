class Graph {
  constructor() {
    this._edges = new Map();
    this._nodes = new Set();
  }

  addEdge(edge) {
    this._nodes.add(edge.from);
    this._nodes.add(edge.to);
    if (!this._edges.has(edge.from)) {
      this._edges.set(edge.from, []);
    }
    this._edges.get(edge.from).push(edge);
  }

  getEdgesFrom(collection) {
    return this._edges.get(collection) || [];
  }

  getCollections() {
    return Array.from(this._nodes);
  }

  isDataSubject(collection) {
    const outbound = this.getEdgesFrom(collection);
    return outbound.filter(e => e.type === 'OWNED_BY' || e.type === 'SHARED_AMONG').length === 0;
  }

  toJSON() {
    const result = { nodes: [], edges: [] };
    for (const node of this._nodes) result.nodes.push(node);
    for (const [, edges] of this._edges) result.edges.push(...edges);
    return result;
  }
}

module.exports = { Graph };
