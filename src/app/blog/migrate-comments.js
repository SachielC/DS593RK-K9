'use strict';

async function backfillCommentArticles(db) {
  const articles = db.collection('articles');
  const comments = db.collection('comments');
  const links = articles.aggregate([
    { $match: { 'comments.0': { $exists: true } } },
    { $unwind: '$comments' },
    { $match: { comments: { $type: 'objectId' } } },
    { $group: { _id: '$comments', articles: { $addToSet: '$_id' } } }
  ], { allowDiskUse: true });
  let updated = 0;
  let ambiguous = 0;

  for await (const { _id, articles: owners } of links) {
    if (owners.length !== 1) {
      if (await comments.findOne({ _id, article: null }, { projection: { _id: 1 } })) ambiguous++;
      continue;
    }
    const result = await comments.updateOne({ _id, article: null }, { $set: { article: owners[0] } });
    updated += result.modifiedCount ?? result.result.nModified;
  }
  return { updated, ambiguous };
}

async function main() {
  const { Mongoose } = require('mongoose');
  const { MONGODB_URI } = process.env;
  if (!MONGODB_URI) throw new Error('Set MONGODB_URI to the existing blog database');
  const mongoose = new Mongoose();
  try {
    await mongoose.connect(MONGODB_URI, { useNewUrlParser: true, useUnifiedTopology: true });
    const result = await backfillCommentArticles(mongoose.connection.db);
    console.log(JSON.stringify(result));
    if (result.ambiguous) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}

if (require.main === module) {
  main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { backfillCommentArticles };
