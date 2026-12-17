'use strict';

const { randomBytes } = require('node:crypto');
const { annotateOwnership } = require('../../../dog/SchemaAnnotation');

module.exports = function createArticleModel(mongoose, readPlugin) {
  const { Schema } = mongoose;
  const schema = new Schema({
    slug: { type: String, lowercase: true, index: true },
    title: { type: String, required: true },
    description: String,
    body: String,
    favoritesCount: { type: Number, default: 0 },
    tagList: [String],

    //////////////////////////// DORK ALLOWS THIS TO BE 2 annotateOwnerships 
    //////////////////////////// 
    author: annotateOwnership(
      { type: Schema.Types.ObjectId, ref: 'User' },
      { type: 'OWNED_BY', dataSubject: 'User' }
    )
    /////////////////////////////////////// SINCE IT UNDERSTANDS MULTI-HOP OWNERSHIP
    //////////////////////////////////////
  }, { timestamps: true });

  schema.pre('validate', function setSlug() {
    if (this.slug || !this.title) return;
    const prefix = this.title.normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    this.slug = `${prefix || 'article'}-${randomBytes(6).toString('hex')}`;
  });

  schema.methods.toJSONFor = function toJSONFor(user) {
    return {
      slug: this.slug,
      title: this.title,
      description: this.description,
      body: this.body,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      tagList: this.tagList,
      favorited: user.isFavorite(this._id),
      favoritesCount: this.favoritesCount,
      author: this.author.toProfileJSONFor(user)
    };
  };

  schema.plugin(readPlugin);
  return mongoose.model('Article', schema);
};
