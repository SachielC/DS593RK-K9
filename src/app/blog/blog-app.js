'use strict';

const { AsyncLocalStorage } = require('node:async_hooks');
const express = require('express');
const jwt = require('jsonwebtoken');
const { DOGBuilder } = require('../../dog/DOGBuilder');
/// No Need for database migration since we are only adapting the DOG
const { inferOwners } = require('../../dog/OwnershipInference');
///
const { createRuleKeeperReadMiddleware } = require('../../integration/RuleKeeperReadMiddleware');
const { createRuleKeeperWriteService } = require('../../integration/RuleKeeperWriteService');
const { descriptorsFromLocalDOG } = require('../../resolver/adapters/LocalDOGAdapter');
const createUserModel = require('./models/User');
const createArticleModel = require('./models/Article');
const createCommentModel = require('./models/Comment');
const createAccountRoutes = require('./routes/accounts');
const createProfileRoutes = require('./routes/profiles');
const createContentRoutes = require('./routes/content');
const operations = require('./operations');

function createBlogApp({ mongoose, policyManager, jwtSecret }) {
  if (typeof jwtSecret !== 'string' || Buffer.byteLength(jwtSecret) < 32) {
    throw new TypeError('Supply a JWT secret of at least 32 bytes');
  }

  const app = express();
  const request = new AsyncLocalStorage();
  const getContext = () => request.getStore();
  const descriptors = new Map();
  const getDescriptors = model => descriptors.get(model);
  // Ownership traversal uses unpopulated lookups outside the request-facing
  // read hooks. For writes, the service supplies the transaction session.
  const createLookup = (connection, { session } = {}) => async (name, id) => {
    const model = connection.model(name);
    return model.collection.findOne({ _id: model.schema.path('_id').cast(id) }, { session });
  };
  const findById = createLookup(mongoose.connection);
  const entityId = async ({ model, id }, lookup) => {
    const user = await lookup(model, id);
    return user && (user.rulekeeperEntity ?? String(user._id));
  };

  const User = createUserModel(mongoose, jwtSecret);
  const readPlugin = createRuleKeeperReadMiddleware({
    policyManager, getContext, getDescriptors, findById,
    toEntityId: subject => entityId(subject, findById)
  });
  const Article = createArticleModel(mongoose, readPlugin);
  const Comment = createCommentModel(mongoose, readPlugin);
  const graph = new DOGBuilder(mongoose).build();
  for (const { modelName } of [Article, Comment]) {

    /////////////////////////THE MEAT///////////////////////////// Owner Inference with DORK
    const paths = inferOwners(graph, modelName);
    descriptors.set(modelName, descriptorsFromLocalDOG(modelName, paths, new Set([User.modelName])));
  }
      /////////////////////AND POTATOES////////////////////////// 


  const createWrites = (model, endpoints) => createRuleKeeperWriteService({
    model, operations: endpoints, policyManager, getContext, getDescriptors, createLookup, returnDocument: true,
    toEntityId: (subject, { findById: lookup }) => entityId(subject, lookup)
  });

  function route(handler, operation) {
    return (req, res, next) => {
      const run = () => Promise.resolve().then(() => handler(req, res)).catch(next);
      if (!operation) return run();
      return request.run({ principal: String(req.user._id), operation }, run);
    };
  }

  function authenticate(req, res, next) {
    let claims;
    try {
      const token = /^(?:Token|Bearer) (\S+)$/i.exec(req.get('authorization') || '')?.[1];
      claims = jwt.verify(token || '', jwtSecret, { algorithms: ['HS256'] });
      if (typeof claims.id !== 'string' || !/^[a-f0-9]{24}$/i.test(claims.id) || !Number.isFinite(claims.exp)) {
        return res.sendStatus(401);
      }
    } catch {
      return res.sendStatus(401);
    }
    User.findById(claims.id).exec().then(user => {
      if (!user) return res.sendStatus(401);
      req.user = user;
      next();
    }).catch(next);
  }

  // Keep the original Conduit API accessible to a browser frontend.
  app.use((req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    if (req.method !== 'OPTIONS') return next();
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.set('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    return res.sendStatus(204);
  });
  app.use(express.json());
  const accounts = { User, authenticate, route };
  app.use('/api', createAccountRoutes(accounts));
  app.use('/api/profiles', createProfileRoutes(accounts));
  app.use('/api', createContentRoutes({
    ...accounts, Article, Comment,
    writeArticles: createWrites(Article, operations.articles),
    writeComments: createWrites(Comment, operations.comments)
  }));

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error.name === 'ValidationError') {
      const errors = Object.fromEntries(Object.entries(error.errors).map(([field, e]) => [field, e.message]));
      return res.status(422).json({ errors });
    }
    if (error.code === 11000) {
      const errors = Object.fromEntries(Object.keys(error.keyPattern || {}).map(field => [field, 'is already taken']));
      return res.status(422).json({ errors });
    }
    const status = error.status || (error.name === 'CastError' ? 400 : 500);
    res.status(status).json({ errors: { message: status >= 500 ? 'Internal server error' : error.message } });
  });
  return { app, models: { User, Article, Comment }, descriptors };
}

module.exports = { createBlogApp };
