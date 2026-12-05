'use strict';

const { Router } = require('express');
const operations = require('../operations');

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function fields(input, allowed) {
  if (!input || Object.getPrototypeOf(input) !== Object.prototype) {
    throw badRequest('Expected an object with record fields');
  }
  const values = {};
  for (const field of allowed) {
    if (!Object.hasOwn(input, field)) continue;
    const value = input[field];
    if (field === 'tagList' && Array.isArray(value) && value.every(tag => typeof tag === 'string')) {
      values[field] = value;
    } else if (field !== 'tagList' && typeof value === 'string') {
      values[field] = value;
    } else {
      throw badRequest(`Invalid ${field}`);
    }
  }
  if ('author' in values && !/^[a-f0-9]{24}$/i.test(values.author)) {
    throw badRequest('Expected an author ObjectId');
  }
  return values;
}

const articleFields = ['title', 'description', 'body', 'tagList'];

function pagination(query) {
  const number = (input, fallback) => {
    if (input === undefined) return fallback;
    if (typeof input !== 'string' || !/^\d+$/.test(input) || !Number.isSafeInteger(Number(input))) {
      throw badRequest('Expected a nonnegative pagination value');
    }
    return Number(input);
  };
  return { offset: number(query.offset, 0), limit: number(query.limit, 20) };
}

module.exports = function createContentRoutes({
  User, Article, Comment, authenticate, route, writeArticles, writeComments
}) {
  const router = Router();
  router.use(['/articles', '/tags'], authenticate);
  const articleRoute = (key, handler) => route(handler, operations.articles[key]);
  const commentRoute = (key, handler) => route(handler, operations.comments[key]);

  // Read only routing IDs here. The middleware authorizes returned records,
  // and the write service authorizes and scopes the mutation in its transaction.
  const articleTarget = slug => Article.collection.findOne(
    { slug: slug.toLowerCase() }, { projection: { _id: 1, comments: 1 } }
  );

  async function articleJSON(article, user) {
    article.favoritesCount = await User.countDocuments({ favorites: article._id });
    await article.populate('author').execPopulate();
    return article.toJSONFor(user);
  }

  async function commentJSON(comment, user) {
    await comment.populate('author').execPopulate();
    return comment.toJSONFor(user);
  }

  async function listArticles(req, res, filter) {
    const { offset, limit } = pagination(req.query);
    // Authorize all matches before returning the count. Serialize only the page.
    const records = await Article.find(filter).sort({ createdAt: -1, _id: -1 }).exec();
    const page = records.slice(offset, offset + limit);
    const articles = await Promise.all(page.map(article => articleJSON(article, req.user)));
    res.json({ articles, articlesCount: records.length });
  }

  router.get('/articles', articleRoute('list', async (req, res) => {
    const filter = {};
    for (const name of ['tag', 'author', 'favorited']) {
      if (req.query[name] !== undefined && typeof req.query[name] !== 'string') {
        throw badRequest(`Invalid ${name} filter`);
      }
    }
    if (req.query.tag) filter.tagList = req.query.tag;
    if (req.query.author) {
      const author = await User.findOne({ username: req.query.author }).exec();
      filter.author = { $in: author ? [author._id] : [] };
    }
    if (req.query.favorited) {
      const user = await User.findOne({ username: req.query.favorited }).exec();
      filter._id = { $in: user?.favorites || [] };
    }
    return listArticles(req, res, filter);
  }));

  router.get('/articles/feed', articleRoute('feed', (req, res) =>
    listArticles(req, res, { author: { $in: req.user.following } })));

  router.get('/tags', articleRoute('tags', async (req, res) => {
    const articles = await Article.find().exec();
    res.json({ tags: [...new Set(articles.flatMap(article => article.tagList || []))].sort() });
  }));

  router.post('/articles', articleRoute('create', async (req, res) => {
    const values = fields(req.body?.article, articleFields);
    const { document } = await writeArticles.create({ ...values, author: req.user._id });
    return res.json({ article: await articleJSON(Article.hydrate(document), req.user) });
  }));

  router.post('/articles/batch', articleRoute('createMany', async (req, res) => {
    if (!Array.isArray(req.body?.articles) || !req.body.articles.length) {
      throw badRequest('Expected a nonempty articles array');
    }
    const entries = req.body.articles.map(article => ({
      ...fields(article, [...articleFields, 'author']),
      author: article.author ?? req.user._id
    }));
    const results = await writeArticles.createMany(entries);
    const articles = await Promise.all(results.map(({ document }) => articleJSON(Article.hydrate(document), req.user)));
    return res.status(201).json({ articles });
  }));

  router.get('/articles/:article', articleRoute('read', async (req, res) => {
    const article = await Article.findOne({ slug: req.params.article }).exec();
    if (!article) return res.sendStatus(404);
    return res.json({ article: await articleJSON(article, req.user) });
  }));

  router.put('/articles/:article', articleRoute('update', async (req, res) => {
    const values = fields(req.body?.article, [...articleFields, 'author']);
    const article = await articleTarget(req.params.article);
    if (!article) return res.sendStatus(404);
    const result = await writeArticles.update(article._id, values, { slug: req.params.article.toLowerCase() });
    if (!result) return res.sendStatus(404);
    return res.json({ article: await articleJSON(Article.hydrate(result.document), req.user) });
  }));

  router.delete('/articles/:article', articleRoute('delete', async (req, res) => {
    const article = await articleTarget(req.params.article);
    if (!article) return res.sendStatus(404);
    const result = await writeArticles.delete(article._id, { slug: req.params.article.toLowerCase() });
    return res.sendStatus(result ? 204 : 404);
  }));

  for (const [method, action, operator] of [
    ['post', 'favorite', '$addToSet'], ['delete', 'unfavorite', '$pull']
  ]) {
    router[method]('/articles/:article/favorite', articleRoute(action, async (req, res) => {
      const article = await Article.findOne({ slug: req.params.article }).exec();
      if (!article) return res.sendStatus(404);
      // A favorite changes only the authenticated user's own relationship.
      const user = await User.findByIdAndUpdate(req.user._id, {
        [operator]: { favorites: article._id }
      }, { new: true }).exec();
      if (!user) return res.sendStatus(401);
      return res.json({ article: await articleJSON(article, user) });
    }));
  }

  router.get('/articles/:article/comments', commentRoute('list', async (req, res) => {
    const article = await articleTarget(req.params.article);
    if (!article) return res.sendStatus(404);
    const comments = await Comment.find({
      $or: [
        { article: article._id },
        // Legacy comments stay subject to the ownership check before backfill.
        { article: null, _id: { $in: article.comments || [] } }
      ]
    }).sort({ createdAt: -1, _id: -1 }).exec();
    return res.json({ comments: await Promise.all(comments.map(comment => commentJSON(comment, req.user))) });
  }));

  router.post('/articles/:article/comments', commentRoute('create', async (req, res) => {
    const values = fields(req.body?.comment, ['body']);
    const article = await articleTarget(req.params.article);
    if (!article) return res.sendStatus(404);
    const { document } = await writeComments.create({ ...values, article: article._id, author: req.user._id });
    return res.json({ comment: await commentJSON(Comment.hydrate(document), req.user) });
  }));

  for (const [method, action] of [['put', 'update'], ['delete', 'delete']]) {
    router[method]('/articles/:article/comments/:comment', commentRoute(action, async (req, res) => {
      const { article: slug, comment } = req.params;
      if (!/^[a-f0-9]{24}$/i.test(comment)) throw badRequest('Expected a comment ObjectId');
      const article = await articleTarget(slug);
      if (!article) return res.sendStatus(404);
      const scope = (article.comments || []).some(id => String(id) === comment.toLowerCase())
        ? { $or: [{ article: article._id }, { article: null }] }
        : { article: article._id };
      if (action === 'delete') {
        const result = await writeComments.delete(comment, scope);
        return res.sendStatus(result ? 204 : 404);
      }
      const values = fields(req.body?.comment, ['body']);
      const result = await writeComments.update(comment, values, scope);
      if (!result) return res.sendStatus(404);
      return res.json({ comment: await commentJSON(Comment.hydrate(result.document), req.user) });
    }));
  }

  return router;
};
