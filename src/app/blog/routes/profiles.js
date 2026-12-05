'use strict';

const { Router } = require('express');

module.exports = function createProfileRoutes({ User, authenticate, route }) {
  const router = Router();
  router.use(authenticate);

  router.param('username', (req, res, next, username) => {
    User.findOne({ username }).exec().then(profile => {
      if (!profile) return res.sendStatus(404);
      req.profile = profile;
      next();
    }).catch(next);
  });

  router.get('/:username', (req, res) => {
    res.json({ profile: req.profile.toProfileJSONFor(req.user) });
  });

  router.post('/:username/follow', route(async (req, res) => {
    await req.user.follow(req.profile._id);
    res.json({ profile: req.profile.toProfileJSONFor(req.user) });
  }));

  router.delete('/:username/follow', route(async (req, res) => {
    await req.user.unfollow(req.profile._id);
    res.json({ profile: req.profile.toProfileJSONFor(req.user) });
  }));

  return router;
};
