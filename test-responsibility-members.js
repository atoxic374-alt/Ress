const assert = require('node:assert/strict');
const {
  reconcileResponsiblesWithGuild,
  reconcileResponsibilitiesAcrossGuilds
} = require('./utils/responsibilityMembers');

async function main() {
  const active = new Set([
    '100000000000000001',
    '100000000000000002',
    '100000000000000004'
  ]);
  const calls = [];
  const guild = {
    id: 'responsibility-guild',
    roles: { cache: new Map([['200000000000000001', {}]]) },
    members: {
      cache: new Map([...active].map(id => [id, { id }])),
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
  assert.equal(calls.length, 2, 'cached active users are not fetched, and duplicate IDs are not fetched redundantly');
  assert.ok(calls.every(call => !active.has(String(call.user))), 'cached current members never trigger REST fetches');

  let cachedFetchCalls = 0;
  const allActive = await reconcileResponsiblesWithGuild(
    {
      id: 'active-guild',
      roles: { cache: new Map([['200000000000000002', {}]]) },
      members: {
        cache: new Map([
          ['100000000000000001', { id: '100000000000000001' }],
          ['100000000000000002', { id: '100000000000000002' }],
          ['100000000000000003', { id: '100000000000000003' }],
          ['100000000000000004', { id: '100000000000000004' }]
        ]),
        fetch: async ({ user }) => {
          cachedFetchCalls++;
          return { id: user };
        }
      }
    },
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
  assert.equal(cachedFetchCalls, 0, 'all cached current members avoid REST calls');

  const nonResponsibilityGuild = {
    id: 'unrelated-guild',
    roles: { cache: new Map([['299999999999999999', {}]]) },
    members: {
      cache: new Map(),
      fetch: async () => { throw new Error('unrelated guild must not be queried'); }
    }
  };
  const responsibilityGuild = {
    id: 'responsibility-guild',
    roles: { cache: new Map([['200000000000000001', {}]]) },
    members: {
      cache: new Map(),
      fetch: async ({ user }) => {
        if (String(user) === '100000000000000006') {
          const error = new Error('Unknown Member');
          error.code = 10007;
          throw error;
        }
        return { id: String(user) };
      }
    }
  };
  const scoped = await reconcileResponsibilitiesAcrossGuilds(
    [nonResponsibilityGuild, responsibilityGuild],
    {
      Country: { roles: ['200000000000000001'], responsibles: ['100000000000000006'] },
      Legacy: { responsibles: ['100000000000000007'] }
    }
  );
  assert.deepEqual(scoped.changedNames, ['Country']);
  assert.deepEqual(scoped.responsibilities.Country.responsibles, []);
  assert.deepEqual(scoped.responsibilities.Legacy.responsibles, ['100000000000000007'], 'unmapped responsibilities are preserved');
  assert.deepEqual(scoped.relevantGuildIdsByResponsibility.Country, ['responsibility-guild']);

  const guildA = {
    id: 'guild-a',
    roles: { cache: new Map([['200000000000000011', {}]]) },
    members: {
      cache: new Map(),
      fetch: async () => { const error = new Error('Unknown Member'); error.code = 10007; throw error; }
    }
  };
  const guildB = {
    id: 'guild-b',
    roles: { cache: new Map([['200000000000000012', {}]]) },
    members: {
      cache: new Map([['100000000000000008', { id: '100000000000000008' }]]),
      fetch: async () => { throw new Error('cached membership should be sufficient'); }
    }
  };
  const crossGuild = await reconcileResponsibilitiesAcrossGuilds([guildA, guildB], {
    Shared: {
      roles: ['200000000000000011', '200000000000000012'],
      responsibles: ['100000000000000008']
    }
  });
  assert.equal(crossGuild.changed, false, 'membership in any linked responsibility guild preserves the assignment');

  console.log('responsibility member synchronization tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
