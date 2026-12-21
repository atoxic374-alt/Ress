const assert = require('node:assert/strict');
const { reconcileResponsiblesWithGuild } = require('./utils/responsibilityMembers');

async function main() {
  const active = new Set([
    '100000000000000001',
    '100000000000000002',
    '100000000000000004'
  ]);
  const calls = [];
  const guild = {
    members: {
      fetch: async ({ user, force }) => {
        calls.push({ user, force });
        if (active.has(String(user))) return { id: String(user) };
        if (String(user) === '100000000000000003') {
          const error = new Error('Unknown Member');
          error.code = 10007;
          throw error;
        }
        if (String(user) === '100000000000000005') {
          const error = new Error('rate limited');
          error.code = 429;
          throw error;
        }
        throw new Error('invalid mock id should not be fetched');
      }
    }
  };

  const result = await reconcileResponsiblesWithGuild(guild, [
    '100000000000000001',
    '100000000000000002',
    '100000000000000003',
    '100000000000000004',
    '100000000000000005',
    '100000000000000001',
    'not-an-id'
  ]);
  assert.deepEqual(result.activeIds, [
    '100000000000000001',
    '100000000000000002',
    '100000000000000004',
    '100000000000000005'
  ], 'active and temporarily unverifiable members remain; departed, duplicate, and invalid IDs do not');
  assert.deepEqual(result.removedIds.sort(), [
    '100000000000000001',
    '100000000000000003',
    'not-an-id'
  ].sort());
  assert.equal(result.changed, true);
  assert.equal(calls.length, 5, 'invalid and duplicate IDs are not fetched redundantly');
  assert.ok(calls.every(call => call.force === true), 'membership checks bypass cache');

  const allActive = await reconcileResponsiblesWithGuild(
    { members: { fetch: async ({ user }) => ({ id: user }) } },
    [
      '100000000000000001',
      '100000000000000002',
      '100000000000000003',
      '100000000000000004'
    ]
  );
  assert.deepEqual(allActive.activeIds, [
    '100000000000000001',
    '100000000000000002',
    '100000000000000003',
    '100000000000000004'
  ], 'a four-person responsibility remains four mentions');
  assert.equal(allActive.changed, false);
  console.log('responsibility member synchronization tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
