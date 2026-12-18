const { Graph } = require('./Graph');

class DOGBuilder {
  constructor(mongoose) {
    this.mongoose = mongoose;
  }

  // Requires all Mongoose models to be compiled beforehand.
  build() {
    const graph = new Graph();

    for (const [modelName, model] of Object.entries(this.mongoose.models)) {
      this._processSchema(modelName, model.schema, graph);
    }

    return graph;
  }

  _processSchema(modelName, schema, graph) {
    schema.eachPath((pathName, schemaType) => {
      const ownership = schemaType.options?._ownership;
      if (!ownership) return;

      graph.addEdge({
        from:     modelName,
        to:       ownership.dataSubject,
        field:    pathName,
        type:     ownership.type,
        onDelete: ownership.onDelete,
      });
    });
  }
}

module.exports = { DOGBuilder };
