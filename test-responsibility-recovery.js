const assert = require('node:assert/strict');
const {
  countAssignedMembers,
  shouldRestoreResponsibilitySnapshot,
  getResponsibilityNamesForGuild
} = require('./utils/responsibilityRecovery');

const snapshot = {
  Ban: { responsibles: ['100000000000000001', '100000000000000002'] },
  Support: { responsibles: ['100000000000000003'] }
};

assert.equal(countAssignedMembers(snapshot), 3);
assert.equal(countAssignedMembers({ Ban: { responsibles: [] } }), 0);
assert.equal(countAssignedMembers(null), 0);

assert.equal(shouldRestoreResponsibilitySnapshot({ currentCount: 0, snapshotCount: 73 }), true);
assert.equal(shouldRestoreResponsibilitySnapshot({ currentCount: 1, snapshotCount: 73 }), false);
assert.equal(shouldRestoreResponsibilitySnapshot({ currentCount: 0, snapshotCount: 0 }), false);
assert.equal(shouldRestoreResponsibilitySnapshot({ currentCount: 0, snapshotCount: 73, alreadyCompleted: true }), false);
assert.equal(shouldRestoreResponsibilitySnapshot({ currentCount: 1, snapshotCount: 73, pending: true }), true);

const responsibilities = {
  Ban: { roles: ['200000000000000001'], responsibles: ['100000000000000001'] },
  Support: { roleId: '200000000000000002', responsibles: ['100000000000000001'] },
  Legacy: { responsibles: ['100000000000000001'] }
};
assert.deepEqual(getResponsibilityNamesForGuild(responsibilities, ['200000000000000001']), ['Ban']);
assert.deepEqual(getResponsibilityNamesForGuild(responsibilities, ['999999999999999999']), []);

console.log('responsibility snapshot recovery tests passed');
