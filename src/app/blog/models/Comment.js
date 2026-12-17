'use strict';

const { annotateOwnership } = require('../../../dog/SchemaAnnotation');

module.exports = function createCommentModel(mongoose, readPlugin) {
  const { Schema } = mongoose;
  const schema = new Schema({
    body: { type: String, required: true },
    author: { type: Schema.Types.ObjectId, ref: 'User' },
    //////////////////////////// DORK ALLOWS THIS TO BE 2 annotateOwnerships 
    //////////////////////////// 
    article: annotateOwnership(
      { type: Schema.Types.ObjectId, ref: 'Article', index: true },
      { type: 'OWNED_BY', dataSubject: 'Article' }
    )//////////////////////////// SINCE IT INFERS MULTI-HOP OWNERSHIP
    ////////////////////////////
  }, { timestamps: true });

  schema.methods.toJSONFor = function toJSONFor(user) {
    return {
      id: this._id,
      body: this.body,
      createdAt: this.createdAt,
      author: this.author?.toProfileJSONFor(user) ?? null
    };
  };

  schema.plugin(readPlugin);
  return mongoose.model('Comment', schema);
};
