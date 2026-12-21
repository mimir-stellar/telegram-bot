import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';

// Mutating follow-store operations (follow, unfollow, import, touch, ...) are
// asynchronous and serialized; argument validation still throws synchronously.
const modulePath = new URL('../dist/subscriptions/store.js', import.meta.url);

async function importStore() {
  return import(modulePath.href);
}

async function withTempDir(fn) {
  const dir = await fs.promises.mkdtemp(os.tmpdir() + '/follow-store-test-');
  try {
    return await fn(dir);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

function pathJoin(...parts) {
  return parts.join(os.platform === 'win32' ? '\\' : '/');
}

test('follow / unfollow / list / followersOf basic flow', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({ filePath: pathJoin(dir, 'follows.json') });

    await store.follow('chat:1', 'market:abc');
    await store.follow('chat:1', 'squad:m1');
    await store.follow('chat:2', 'market:abc');

    assert.deepStrictEqual(await store.list('chat:1'), ['market:abc', 'squad:m1']);
    assert.deepStrictEqual(await store.list('chat:2'), ['market:abc']);
    assert.deepStrictEqual(await store.followersOf('market:abc'), ['chat:1', 'chat:2']);
    assert.deepStrictEqual(await store.followersOf('squad:m1'), ['chat:1']);

    await store.unfollow('chat:1', 'market:abc');
    assert.deepStrictEqual(await store.list('chat:1'), ['squad:m1']);
    assert.deepStrictEqual(await store.followersOf('market:abc'), ['chat:2']);
  });
});

test('persistence across instances', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    const a = createFollowStore({ filePath });
    await a.follow('chat:1', 'market:abc');
    await a.follow('chat:1', 'squad:m1');

    const b = createFollowStore({ filePath });
    assert.deepStrictEqual(await b.list('chat:1'), ['market:abc', 'squad:m1']);
    assert.deepStrictEqual(await b.followersOf('market:abc'), ['chat:1']);

    const raw = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
    assert.strictEqual(typeof raw.version, 'number');
  });
});

test('follow is idempotent', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({ filePath: pathJoin(dir, 'follows.json') });
    await store.follow('chat:1', 'market:abc');
    await store.follow('chat:1', 'market:abc');
    assert.deepStrictEqual(await store.list('chat:1'), ['market:abc']);
  });
});

test('rejects malformed refs', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({ filePath: pathJoin(dir, 'follows.json') });
    const bad = ['', 'market:', 'market: ', 'foo', 'foo:bar', 'market:a:b', 'squad:', 'MARKET:abc', 'market:abc '];
    for (const ref of bad) {
      assert.throws(() => store.follow('chat:1', ref), { name: 'FollowStoreError' }, `ref ${JSON.stringify(ref)} should be rejected`);
    }
    assert.deepStrictEqual(await store.list('chat:1'), []);
  });
});

test('enforces per-chat cap', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({
      filePath: pathJoin(dir, 'follows.json'),
      maxFollowsPerChat: 2,
    });
    await store.follow('chat:1', 'market:a1');
    await store.follow('chat:1', 'market:a2');
    await assert.rejects(() => store.follow('chat:1', 'market:a3'), /per-chat follow limit reached \(2\)/);
    assert.deepStrictEqual(await store.list('chat:1'), ['market:a1', 'market:a2']);
    // Other chats unaffected.
    await store.follow('chat:2', 'market:a1');
    assert.deepStrictEqual(await store.list('chat:2'), ['market:a1']);
  });
});

test('enforces total cap', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({
      filePath: pathJoin(dir, 'follows.json'),
      maxTotalEntries: 3,
    });
    await store.follow('chat:1', 'market:a1');
    await store.follow('chat:1', 'market:a2');
    await store.follow('chat:2', 'market:a3');
    await assert.rejects(() => store.follow('chat:2', 'market:a4'), /total follow limit reached \(3\)/);
    // Idempotent re-follow of existing entry is allowed even at cap.
    await store.follow('chat:1', 'market:a1');
    assert.deepStrictEqual(await store.list('chat:1'), ['market:a1', 'market:a2']);
    assert.deepStrictEqual(await store.list('chat:2'), ['market:a3']);
  });
});

test('quarantines corrupt file and starts fresh', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    await fs.promises.writeFile(filePath, '{ not json ::', 'utf8');

    const store = createFollowStore({ filePath });
    assert.deepStrictEqual(await store.list('chat:1'), []);
    await store.follow('chat:1', 'market:abc');
    assert.deepStrictEqual(await store.list('chat:1'), ['market:abc']);

    const files = await fs.promises.readdir(dir);
    const quarantined = files.filter((f) => f !== 'follows.json' && f.includes('follows.json'));
    assert.ok(quarantined.length >= 1, 'corrupt file should be quarantined');
  });
});

test('quarantines wrong shape file', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    await fs.promises.writeFile(filePath, JSON.stringify({ version: 1, follows: 'not-an-array' }), 'utf8');

    const store = createFollowStore({ filePath });
    assert.deepStrictEqual(await store.list('chat:1'), []);
    await store.follow('chat:1', 'market:abc');
    assert.deepStrictEqual(await store.list('chat:1'), ['market:abc']);
  });
});

test('writes atomically via temp + rename', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    const store = createFollowStore({ filePath });
    await store.follow('chat:1', 'market:abc');
    const files = await fs.promises.readdir(dir);
    assert.deepStrictEqual(files, ['follows.json']);
  });
});

test('retains corrupt follow file bytes and throws redacted actionable error when quarantine rename fails', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    const raw = '{"version":1,"follows":{"chat:1":["market:precious"';
    await fs.promises.writeFile(filePath, raw, 'utf8');
    const ts = 1_700_000_000_000;
    await fs.promises.mkdir(pathJoin(dir, `follows.json.corrupt.${ts}`), { recursive: true });
    await fs.promises.writeFile(pathJoin(dir, `follows.json.corrupt.${ts}`, 'k'), 'x', 'utf8');
    const realNow = Date.now;
    Date.now = () => ts;
    try {
      const s = createFollowStore({ filePath, now: () => ts });
      for (const op of [() => s.list('c'), () => s.followersOf('market:a')]) {
        await assert.rejects(op, (e) => e.name === 'FollowStoreError' && /quarantine.*retained in place/i.test(e.message));
      }
      for (const op of [() => s.follow('c', 'market:a'), () => s.unfollow('c', 'market:a')]) {
        await assert.rejects(op, (e) => e.name === 'FollowStoreError' && /quarantine.*retained in place/i.test(e.message));
      }
    } finally {
      Date.now = realNow;
    }
    assert.strictEqual(await fs.promises.readFile(filePath, 'utf8'), raw);
  });
});

test('preserves unreadable follow file and redacts credentials when read and quarantine both fail', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    const raw = Buffer.from([0xff, 0xfe, 0x00, 0x7b]);
    await fs.promises.writeFile(filePath, raw);
    const url = 'https://' + 'op' + ':' + 'hunter2secret' + '@rpc.example.invalid';
    let unlinked = false;
    const s = createFollowStore({
      filePath,
      now: () => 1_700_000_000_123,
      fs: {
        readFileSync: () => { throw new Error(`EACCES: ${url}`); },
        renameSync: () => { throw new Error(`EROFS: ${url}`); },
        unlinkSync: () => { unlinked = true; },
      },
    });
    await assert.rejects(() => s.follow('c', 'market:a'), (e) => e.name === 'FollowStoreError' && !e.message.includes('hunter2secret') && e.message.includes('[REDACTED]') && /EROFS/.test(e.message));
    assert.strictEqual(unlinked, false);
    assert.strictEqual(Buffer.compare(await fs.promises.readFile(filePath), raw), 0);
  });
});

test('deduplicates duplicate references on load without consuming extra quota slots', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const filePath = pathJoin(dir, 'follows.json');
    await fs.promises.writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        follows: {
          'chat:1': ['market:a1', 'market:a1', 'squad:s1', 'market:a1'],
          'chat:2': ['market:b1', 'market:b1'],
        },
      }),
      'utf8',
    );

    const store = createFollowStore({
      filePath,
      maxPerChat: 3,
      maxTotal: 4,
    });

    assert.deepStrictEqual(await store.list('chat:1'), ['market:a1', 'squad:s1']);
    assert.deepStrictEqual(await store.list('chat:2'), ['market:b1']);

    // Only 3 unique entries exist (2 in chat:1, 1 in chat:2), so 1 more fits under both caps.
    assert.strictEqual(await store.follow('chat:1', 'market:a2'), true);
    assert.deepStrictEqual(await store.list('chat:1'), ['market:a1', 'squad:s1', 'market:a2']);
    await assert.rejects(() => store.follow('chat:1', 'market:a3'), /per-chat follow limit reached \(3\)/);
    await assert.rejects(() => store.follow('chat:2', 'market:b2'), /total follow limit reached \(4\)/);
  });
});

test('import deduplicates within payload and against existing follows before enforcing limits', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({
      filePath: pathJoin(dir, 'follows.json'),
      maxPerChat: 2,
      maxTotal: 3,
    });

    await store.follow('chat:1', 'market:a1');

    // 3 entries in payload, but market:a1 is already followed and market:a2 is duplicated -> 1 net new.
    const res1 = await store.import({
      'chat:1': ['market:a1', 'market:a2', 'market:a2'],
    });
    assert.deepStrictEqual(res1, { added: 1, skipped: 2 });
    assert.deepStrictEqual(await store.list('chat:1'), ['market:a1', 'market:a2']);

    // StoreFile payload format also supported and deduplicated before total cap check.
    const res2 = await store.import({
      version: 1,
      follows: {
        'chat:2': ['squad:s1', 'squad:s1'],
      },
    });
    assert.deepStrictEqual(res2, { added: 1, skipped: 1 });
    assert.deepStrictEqual(await store.list('chat:2'), ['squad:s1']);
  });
});

test('import rejects limit violations and malformed inputs atomically without partial writes', async () => {
  await withTempDir(async (dir) => {
    const { createFollowStore } = await importStore();
    const store = createFollowStore({
      filePath: pathJoin(dir, 'follows.json'),
      maxPerChat: 2,
      maxTotal: 3,
    });

    await store.follow('chat:1', 'market:a1');

    // Per-chat cap exceeded even after deduplication.
    await assert.rejects(
      () => store.import({ 'chat:1': ['market:a2', 'market:a2', 'market:a3'] }),
      /per-chat follow limit reached \(2\)/,
    );
    assert.deepStrictEqual(await store.list('chat:1'), ['market:a1']);

    // Total cap exceeded across multiple chats; chat:2 must not be partially persisted.
    await assert.rejects(
      () =>
        store.import({
          'chat:2': ['market:b1', 'market:b2'],
          'chat:3': ['market:c1'],
        }),
      /total follow limit reached \(3\)/,
    );
    assert.deepStrictEqual(await store.list('chat:2'), []);
    assert.deepStrictEqual(await store.list('chat:3'), []);

    // Malformed ref in a later chat aborts the entire import.
    await assert.rejects(
      () =>
        store.import({
          'chat:2': ['market:b1'],
          'chat:3': ['badref'],
        }),
      { name: 'FollowStoreError' },
    );
    assert.deepStrictEqual(await store.list('chat:2'), []);
  });
});
// ── #739 – noncanonical numeric identifier rejection ─────────────────────────

test('parseRef accepts canonical unsigned integer ids', async () => {
  const { parseRef } = await importStore();
  const valid = [
    'market:0',
    'market:1',
    'market:42',
    'squad:0',
    'squad:12345',
    // 20-digit id (u64::MAX)
    'market:18446744073709551615',
    // non-numeric id (strkey / slug) is unrestricted
    'market:CABC123',
    'squad:abc-def',
  ];
  for (const ref of valid) {
    assert.notStrictEqual(parseRef(ref), null, `ref ${JSON.stringify(ref)} should be accepted`);
  }
});

test('parseRef rejects noncanonical numeric ids', async () => {
  const { parseRef } = await importStore();
  const invalid = [
    // exponent notation
    'market:1e5',
    'squad:2E3',
    'market:1.5e2',
    // signed identifiers
    'market:+42',
    'squad:-1',
    'market:-0',
    // leading zeros
    'market:01',
    'squad:007',
    'market:00',
    // oversized decimal string (21 digits)
    'market:999999999999999999999',
    // decimal point
    'market:3.14',
    // hex prefix
    'market:0x1A',
  ];
  for (const ref of invalid) {
    assert.strictEqual(parseRef(ref), null, `ref ${JSON.stringify(ref)} should be rejected`);
  }
});

test('follow rejects noncanonical numeric ref ids', async () => {
  const { createFollowStore } = await importStore();
  await withTempDir(async (dir) => {
    const store = createFollowStore({ filePath: dir + '/follows.json' });
    const bad = ['market:1e5', 'squad:+42', 'market:-1', 'market:01', 'market:999999999999999999999'];
    for (const ref of bad) {
      assert.throws(
        () => store.follow('chat:1', ref),
        { name: 'FollowStoreError' },
        `follow with ${JSON.stringify(ref)} should throw FollowStoreError`,
      );
    }
    // No side-effects from the rejected calls.
    assert.deepStrictEqual(await store.list('chat:1'), []);
  });
});

test('canonical numeric id "0" is not treated as leading-zero', async () => {
  const { parseRef, createFollowStore } = await importStore();
  assert.notStrictEqual(parseRef('market:0'), null);
  assert.notStrictEqual(parseRef('squad:0'), null);
  await withTempDir(async (dir) => {
    const store = createFollowStore({ filePath: dir + '/follows.json' });
    await store.follow('chat:1', 'market:0');
    assert.deepStrictEqual(await store.list('chat:1'), ['market:0']);
  });
});
// ── #742 – serialized follow-store mutations ──────────────────────────────────

test('concurrent follow calls on the same ref are idempotent and preserve the set', async () => {
  // Fire 10 concurrent follow() calls for the same ref. Because each is
  // serialized through the mutex, the final set must contain exactly one
  // entry, and the results must be: first true, then all false.
  const { createFollowStore } = await importStore();
  await withTempDir(async (dir) => {
    const store = createFollowStore({ filePath: dir + '/follows.json' });
    const results = await Promise.all(
      Array.from({ length: 10 }, () => store.follow('chat:1', 'market:42')),
    );
    assert.strictEqual(results.filter(Boolean).length, 1, 'exactly one follow should succeed');
    assert.strictEqual(results.filter((r) => !r).length, 9, 'remaining nine should be no-ops');
    assert.deepStrictEqual(await store.list('chat:1'), ['market:42']);
  });
});

test('concurrent follow and unfollow operations preserve the expected final set', async () => {
  // Add two refs sequentially, then concurrently follow a third ref and
  // unfollow the first. The final set must be exactly ['market:b', 'market:c'].
  const { createFollowStore } = await importStore();
  await withTempDir(async (dir) => {
    const store = createFollowStore({ filePath: dir + '/follows.json' });
    await store.follow('chat:1', 'market:a');
    await store.follow('chat:1', 'market:b');

    // Race: unfollow 'a' while following 'c'.
    await Promise.all([
      store.unfollow('chat:1', 'market:a'),
      store.follow('chat:1', 'market:c'),
    ]);

    assert.deepStrictEqual(await store.list('chat:1'), ['market:b', 'market:c']);
  });
});

test('concurrent follow calls for distinct refs all land in the final set', async () => {
  // 20 goroutine-style concurrent follows for 20 different refs.
  // Every ref must appear exactly once in the final list.
  const { createFollowStore } = await importStore();
  await withTempDir(async (dir) => {
    const store = createFollowStore({ filePath: dir + '/follows.json' });
    const refs = Array.from({ length: 20 }, (_, i) => `market:${i + 1}`);
    const results = await Promise.all(refs.map((ref) => store.follow('chat:1', ref)));
    // All 20 must have returned true (new follow).
    assert.ok(results.every(Boolean), 'all concurrent follows for distinct refs should succeed');
    const finalList = await store.list('chat:1');
    assert.strictEqual(finalList.length, 20, 'final list must contain all 20 refs');
    for (const ref of refs) {
      assert.ok(finalList.includes(ref), `${ref} must be in the final list`);
    }
  });
});

test('a rejected mutation does not block subsequent operations', async () => {
  // If one operation rejects (e.g. cap exceeded), the mutex chain must
  // recover and let the next operation proceed normally.
  const { createFollowStore } = await importStore();
  await withTempDir(async (dir) => {
    const store = createFollowStore({
      filePath: dir + '/follows.json',
      maxFollowsPerChat: 1,
    });
    await store.follow('chat:1', 'market:a');
    // This one rejects because the cap is reached.
    await assert.rejects(() => store.follow('chat:1', 'market:b'), /per-chat follow limit reached/);
    // The store must still be usable.
    assert.deepStrictEqual(await store.list('chat:1'), ['market:a']);
    await store.unfollow('chat:1', 'market:a');
    assert.deepStrictEqual(await store.list('chat:1'), []);
  });
});
