import { expect, it } from 'vitest';
import { createRealAnalytics } from '../../src/integration/realTraining';
import { TrainingServices } from '../../src/services/trainingServices';
import { freshDb } from '../shared/testDb';
import { FakeTime, seqIds } from '../data/helpers';

async function fixture() {
  const db=await freshDb(),time=new FakeTime(Date.UTC(2026,11,12,12));
  const training=new TrainingServices({db,time,ids:seqIds('rating')});
  await training.profile.ensure({displayName:'Rating fixture'});
  const analytics=createRealAnalytics({db,time,training,notImplemented:(method,why)=>new Error(`${method}: ${why}`)});
  return{db,analytics};
}
it('reads only chronological APP_CALIBRATED history inside the selected window, including its exact bounds',async()=>{
  const {db,analytics}=await fixture();
  try {
    const rows=[
      ['old','APP_CALIBRATED',1490,'2026-11-01T12:00:00.000Z'],
      ['just-old','APP_CALIBRATED',1540,'2026-11-12T11:59:59.999Z'],
      ['cutoff','APP_CALIBRATED',1550,'2026-11-12T12:00:00.000Z'],
      ['later','APP_CALIBRATED',1610,'2026-12-01T11:00:00.000Z'],
      ['earlier','APP_CALIBRATED',1600,'2026-12-01T10:00:00.000Z'],
      ['now','APP_CALIBRATED',1680,'2026-12-12T12:00:00Z'],
      ['future','APP_CALIBRATED',9999,'2026-12-13T12:00:00.000Z'],
      ['puzzle','APP_PUZZLE',900,'2026-12-01T10:00:00.000Z'],
      ['lichess','LICHESS_RAPID',2300,'2026-12-01T10:00:00.000Z'],
    ];
    for(const row of rows)await db.run('INSERT INTO rating_history(id,source,rating,recorded_at) VALUES(?,?,?,?)',row);
    const month=await analytics.warRoom(30);
    expect(month.trends.calibratedRating).toEqual([
      {date:'2026-11-12',value:1550},{date:'2026-12-01',value:1600},
      {date:'2026-12-01',value:1610},{date:'2026-12-12',value:1680},
    ]);
    expect(month.trends.puzzleRating).toEqual([{date:'2026-12-01',value:900}]);
    expect(month.trends.lichessRating).toEqual([{date:'2026-12-01',value:2300}]);
    expect((await analytics.warRoom(90)).trends.calibratedRating.map(point=>point.value)).toEqual([1490,1540,1550,1600,1610,1680]);
  }finally{await db.close();}
});
it('keeps missing calibrated history empty instead of inventing a curve from the current profile estimate',async()=>{
  const {db,analytics}=await fixture();
  try {
    await db.run('UPDATE player_profile SET calibrated_rating=1900 WHERE id=1');
    expect((await analytics.warRoom(90)).trends.calibratedRating).toEqual([]);
  }finally{await db.close();}
});
