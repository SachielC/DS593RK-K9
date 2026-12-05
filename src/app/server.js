'use strict';

const { loadPolicyManager } = require('./load-policy-manager');
const { Mongoose } = require('mongoose');
const { createCommentsApp } = require('./comments-app');

async function main() {
  const { MONGODB_URI, JWT_SECRET, RULEKEEPER_READY_PRINCIPAL, PORT = '3000' } = process.env;
  if (!MONGODB_URI || !RULEKEEPER_READY_PRINCIPAL) {
    throw new Error('Set MONGODB_URI and RULEKEEPER_READY_PRINCIPAL');
  }
  const policyManager = await loadPolicyManager(RULEKEEPER_READY_PRINCIPAL);
  const mongoose = new Mongoose();
  const { app, models } = createCommentsApp({ mongoose, policyManager, jwtSecret: JWT_SECRET });
  await mongoose.connect(MONGODB_URI, { useNewUrlParser: true, useUnifiedTopology: true });
  await Promise.all(Object.values(models).map(model => model.init()));
  const server = app.listen(Number(PORT), () => console.log(`Listening on port ${server.address().port}`));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
