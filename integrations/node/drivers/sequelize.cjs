// Sequelize: every model call and raw query goes through `sequelize.query`, called from the
// app's code (Sequelize awaits all the way, so the async stack still holds the app's line).
// Statements Sequelize runs on its own along the way get no app frame of their own: the
// `SET time_zone` it sends on each new MySQL connection, a pool's validation query, the
// BEGIN/COMMIT around a managed transaction. Running `query` inside an operation holding
// the app's line gives them that line too: the one whose call needed them.
'use strict';

const { operations, stackSite } = require('../context.cjs');

/** `exports`: what `require('sequelize')` or `require('@sequelize/core')` returns. */
function patchSequelize(exports) {
  const Sequelize = exports && (typeof exports.Sequelize === 'function' ? exports.Sequelize : exports);
  const proto = Sequelize && Sequelize.prototype;
  if (!proto || typeof proto.query !== 'function' || proto.query.__querylens) return exports;
  const query = proto.query;
  proto.query = function () {
    // A query inside another operation (Sequelize calling itself, Prisma-style wrappers): the outer line wins.
    if (operations.getStore()) return query.apply(this, arguments);
    return operations.run({ site: stackSite(), viaDriver: false }, () => query.apply(this, arguments));
  };
  proto.query.__querylens = true;
  return exports;
}

module.exports = { patchSequelize };
