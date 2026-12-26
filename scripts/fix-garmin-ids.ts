/**
 * Recovers correct Garmin activity ids for sync records written before
 * garmin_upload.py was fixed to read `successes[0].internalId` instead of
 * the import-batch `uploadId`. Those earlier records point at ids that
 * 404 on every Garmin API that expects a real activity (e.g. gear attach).
 *
 * Matches each affected Tonal workout to a real Garmin activity by start
 * time (pulled fresh from Tonal for each record, compared against Garmin's
 * own recent-activity list) rather than guessing — no delete, no resync.
 * A workout with no activity at its own start time is left untouched; nearby
 * ones are only listed, since they may be a watch recording or another workout.
 *
 * IMPORTANT: stop the running sync service before running this, then start
 * it again after. The live service keeps its own in-memory copy of the sync
 * records, and Store.refresh()'s disk/memory merge favors memory on conflict
 * — so if the service is still running, its next write (or its own
 * recordSync call) writes the old, wrong id straight back over the fix this
 * script just made.
 *
 *   npm run fix-garmin-ids -- --dry     # show proposed matches, change nothing
 *   npm run fix-garmin-ids --            # apply: rewrite sync-state.json in place
 */
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';
import { normalizeWorkout } from '../src/fit.js';
import { Garmin, matchByStart, pickByStart } from '../src/garmin.js';
import { Movements } from '../src/movements.js';
import { Tonal } from '../src/tonal.js';

/** Unmatched workouts list anything this close, for you to check by hand. */
const NEARBY_MS = 30 * 60 * 1000;

async function main() {
  const dryRun = process.argv.includes('--dry');
  const config = loadConfig();

  const store = new Store(config.dataDir);
  await store.init();

  const records = Object.values(store.allRecords());
  if (records.length === 0) {
    console.log('No synced records to check.');
    return;
  }

  const tonal = await Tonal.connect(config.tonalEmail, config.tonalPassword);
  const movements = new Movements(tonal, config.dataDir);
  await movements.load();
  const garmin = new Garmin(config.garminEmail, config.dataDir);
  await garmin.connect();

  console.log(`Fetching Tonal start times for ${records.length} synced workouts...`);
  const withTimes: Array<{ activityId: string; name: string; garminUploadId: string | number | undefined; start: Date }> = [];
  for (const r of records) {
    try {
      const detail = await tonal.getWorkoutDetail(r.activityId);
      if (!detail.beginTime) {
        console.warn(`  ${r.name} (${r.activityId}): no beginTime from Tonal, skipping`);
        continue;
      }
      withTimes.push({
        activityId: r.activityId,
        name: r.name,
        garminUploadId: r.garminUploadId,
        // The start time the upload used, which can be earlier than beginTime.
        start: normalizeWorkout({ id: r.activityId }, detail, movements, config.tonalWeightUnit).startTime,
      });
    } catch (err) {
      console.warn(`  ${r.name} (${r.activityId}): Tonal lookup failed: ${(err as Error).message}`);
    }
  }

  console.log('Fetching recent Garmin activities...');
  const recent = await garmin.listRecent(100);
  console.log(`\nMatching ${withTimes.length} Tonal workouts against ${recent.length} recent Garmin activities:\n`);

  const toFix: Array<{ activityId: string; name: string; oldId: string | number | undefined; newId: string }> = [];
  const unmatched: string[] = [];

  for (const w of withTimes) {
    const match = matchByStart(recent, w.start, w.name);
    if (!match) {
      const nearby = pickByStart(recent, w.start, NEARBY_MS)
        .map((a) => `${a.activityId} "${a.name ?? ''}" at ${a.startTimeGMT} GMT`)
        .join(', ');
      unmatched.push(`${w.name} (${w.activityId}), started ${w.start.toISOString()} — nearby: ${nearby || 'none'}`);
      continue;
    }
    const changed = String(w.garminUploadId) !== match.activityId;
    console.log(`  ${changed ? 'FIX ' : 'OK  '}${w.name}: stored ${w.garminUploadId} -> real ${match.activityId}`);
    if (changed) {
      toFix.push({ activityId: w.activityId, name: w.name, oldId: w.garminUploadId, newId: match.activityId });
    }
  }

  if (unmatched.length) {
    console.log('\nUnmatched (left untouched):');
    for (const m of unmatched) console.log(`  ${m}`);
  }

  if (toFix.length === 0) {
    console.log('\nNothing to fix.');
    return;
  }

  if (dryRun) {
    console.log(`\nDRY RUN — ${toFix.length} record(s) would be corrected. Re-run without --dry to apply.`);
    return;
  }

  for (const fix of toFix) {
    const record = store.getRecord(fix.activityId)!;
    await store.recordSync({ ...record, garminUploadId: fix.newId });
  }
  console.log(`\nCorrected ${toFix.length} record(s) in sync-state.json.`);
  console.log('Re-run `npm run add-gear -- <name>` now if you were trying to tag gear.');
}

main().catch((err) => {
  console.error('fix-garmin-ids failed:', (err as Error).message);
  process.exit(1);
});
