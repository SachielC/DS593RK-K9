'use strict';

const { Router } = require('express');

module.exports = function createAccountRoutes({ User, authenticate, route }) {
  const router = Router();

  router.post('/users', route(async (req, res) => {
    const { username, email, password } = req.body?.user || {};
    if ([username, email, password].some(value => typeof value !== 'string' || !value)) {
      return res.status(422).json({ errors: { user: 'username, email and password are required' } });
    }
    const user = new User({ username, email });
    user.setPassword(password);
    await user.save();
    return res.json({ user: user.toAuthJSON() });
  }));

  router.post('/users/login', route(async (req, res) => {
    const { email, password } = req.body?.user || {};
    if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
      return res.status(422).json({ errors: { user: 'email and password are required' } });
    }
    const user = await User.findOne({ email: email.toLowerCase() }).exec();
    if (!user?.salt || !user.validPassword(password)) {
      return res.status(422).json({ errors: { 'email or password': 'is invalid' } });
    }
    return res.json({ user: user.toAuthJSON() });
  }));

  router.get('/user', authenticate, route(async (req, res) => {
    res.json({ user: req.user.toAuthJSON() });
  }));

  router.put('/user', authenticate, route(async (req, res) => {
    const fields = req.body?.user;
    if (!fields || Object.getPrototypeOf(fields) !== Object.prototype) {
      return res.status(422).json({ errors: { user: 'expected user fields' } });
    }
    for (const field of ['username', 'email', 'bio', 'image', 'password']) {
      if (!(field in fields)) continue;
      if (typeof fields[field] !== 'string' || (field === 'password' && !fields[field])) {
        return res.status(422).json({ errors: { [field]: 'invalid value' } });
      }
      if (field === 'password') req.user.setPassword(fields.password);
      else req.user.set(field, fields[field]);
    }
    await req.user.save();
    res.json({ user: req.user.toAuthJSON() });
  }));

  return router;
};
