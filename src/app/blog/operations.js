'use strict';

const articles = {
  list: 'GET /api/articles',
  feed: 'GET /api/articles/feed',
  read: 'GET /api/articles/:article',
  tags: 'GET /api/tags',
  favorite: 'POST /api/articles/:article/favorite',
  unfavorite: 'DELETE /api/articles/:article/favorite',
  create: 'POST /api/articles',
  update: 'PUT /api/articles/:article',
  delete: 'DELETE /api/articles/:article',
  createMany: 'POST /api/articles/batch'
};

const comments = {
  list: 'GET /api/articles/:article/comments',
  create: 'POST /api/articles/:article/comments',
  update: 'PUT /api/articles/:article/comments/:comment',
  delete: 'DELETE /api/articles/:article/comments/:comment'
};

module.exports = { articles, comments };
