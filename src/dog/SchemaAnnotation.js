const OwnershipType = Object.freeze({
  OWNED_BY: 'OWNED_BY',
  ACCESSED_BY: 'ACCESSED_BY',
  SHARED_AMONG: 'SHARED_AMONG',
});

const OnDeleteBehavior = Object.freeze({
  CASCADE: 'CASCADE',
  ANONYMIZE: 'ANONYMIZE',
  RETAIN: 'RETAIN',
});

function annotateOwnership(fieldDef, ownershipMeta) {
  if (!OwnershipType[ownershipMeta.type]) {
    throw new Error(`Unknown ownership type: ${ownershipMeta.type}. Use OwnershipType.OWNED_BY etc.`);
  }
  return {
    ...fieldDef,
    _ownership: {
      type: ownershipMeta.type,
      dataSubject: ownershipMeta.dataSubject,
      onDelete: ownershipMeta.onDelete || OnDeleteBehavior.CASCADE,
    },
  };
}

module.exports = { annotateOwnership, OwnershipType, OnDeleteBehavior };
