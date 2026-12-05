import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  listPatches,
  migrate,
  registerAppUser,
  requestLobbyLookup,
  upsertPatchStaticData,
} from '@pick-league/db';
import type { PatchVersion, StaticPatchData } from '@pick-league/shared';
import { PatchTracker } from './patches.ts';

const URL = process.env.DATABASE_URL_TEST;
const d = URL ? describe : describe.skip;

function staticPatch(patch: string): StaticPatchData {
  return {
    patch,
    ddragonVersion: `${patch}.1`,
    champions: [],
    items: [],
    runeTrees: [],
    runes: [],
    summonerSpells: [],
  };
}

class FakeDdragon {
  versions: PatchVersion[] = [];
  async getLatestPatchVersions(count = 2) {
    return this.versions.slice(0, count);
  }
  async getStaticPatchData(version: string) {
    return staticPatch(version.split('.').slice(0, 2).join('.'));
  }
}

const patchIds = async (db: Db) => (await listPatches(db)).map((p) => p.id);

d('PatchTracker (Postgres)', () => {
  let db: Db;
  let ddragon: FakeDdragon;

  beforeEach(async () => {
    await db?.end();
    db = createDb(URL as string, { max: 4 });
    await db.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db);
    await upsertPatchStaticData(db, staticPatch('15.21'));
    await upsertPatchStaticData(db, staticPatch('15.22'));
    ddragon = new FakeDdragon();
    ddragon.versions = [
      { patch: '15.22', ddragonVersion: '15.22.1' },
      { patch: '15.21', ddragonVersion: '15.21.1' },
    ];
  });

  afterAll(async () => {
    await db?.end();
  });

  test('a new patch is collected even when deleting the old one fails, and cleanup is retried', async () => {
    const tracker = new PatchTracker(db, ddragon, { keptPatches: 2 });
    await tracker.refresh();
    expect([tracker.latest, tracker.generation]).toEqual(['15.22', 1]);

    // Deleting a patch fails (e.g. a lock timeout during a busy insert).
    await db.unsafe(`
      CREATE FUNCTION fail_delete() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'cleanup blocked'; END $$;
      CREATE TRIGGER fail_delete BEFORE DELETE ON patches FOR EACH ROW EXECUTE FUNCTION fail_delete();`);
    ddragon.versions.unshift({ patch: '15.23', ddragonVersion: '15.23.1' });
    await tracker.refresh();
    expect([tracker.latest, tracker.previous, tracker.generation]).toEqual(['15.23', '15.22', 2]);
    expect(tracker.classify('15.22')).toBe('previous');
    expect(tracker.classify('15.21')).toBe('old');
    expect(tracker.classify('15.23')).toBe('keep');
    expect(await patchIds(db)).toEqual(['15.23', '15.22', '15.21']);

    await db.unsafe('DROP TRIGGER fail_delete ON patches');
    await tracker.refresh();
    expect(await patchIds(db)).toEqual(['15.23', '15.22']);
    expect(tracker.generation).toBe(2);
  });

  test('with three kept patches, the fourth newest is deleted, static data only for two', async () => {
    const tracker = new PatchTracker(db, ddragon, { keptPatches: 3 });
    ddragon.versions.unshift({ patch: '15.23', ddragonVersion: '15.23.1' });
    await tracker.refresh();
    expect(await patchIds(db)).toEqual(['15.23', '15.22', '15.21']);
    ddragon.versions.unshift({ patch: '15.24', ddragonVersion: '15.24.1' });
    await tracker.refresh();
    expect([tracker.latest, tracker.previous]).toEqual(['15.24', '15.23']);
    expect(tracker.classify('15.22')).toBe('old');
    expect(await patchIds(db)).toEqual(['15.24', '15.23', '15.22']);
  });

  test('the hourly cleanup deletes lobby lookups 2 days old, 1 day for a Riot ID never registered', async () => {
    const now = Date.parse('2026-11-13T12:00:00Z');
    const clock = {
      now: () => now,
      setTimer: () => () => {},
      sleep: async () => {},
    };
    const ask = (gameId: number, gameName: string, ageMs: number) =>
      requestLobbyLookup(
        db,
        { platform: 'EUW1', gameId, gameName, tagLine: 'TEST', ipHash: 'fake-ip-hash' },
        new Date(now - ageMs),
      );
    await registerAppUser(
      db,
      { puuid: 'fake-api-puuid-me', platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      new Date(now - 3 * 86_400_000),
    );
    const hour = 3_600_000;
    await ask(1, 'Fake Me', 25 * hour);
    await ask(2, 'Fake Me', 49 * hour);
    await ask(3, 'Fake Other', 23 * hour);
    await ask(4, 'Fake Other', 25 * hour);
    await db`UPDATE lobby_lookups SET requester = 'fake-api-puuid-me' WHERE game_name = 'Fake Me'`;
    await new PatchTracker(db, ddragon, { keptPatches: 2, clock }).refresh();
    const left = await db<
      { game_id: string }[]
    >`SELECT game_id FROM lobby_lookups ORDER BY game_id`;
    expect(left.map((r) => Number(r.game_id))).toEqual([1, 3]);
  });
});
