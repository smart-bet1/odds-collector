import { z } from 'zod';

export const localArchiveSources = {
  'https://www.kaggle.com/datasets/archangel0x01/football-asian-handicap-odds-movements': {
    source: 'vigarchive', phase: null, competition: '2-bundesliga-germany',
  },
  'https://www.kaggle.com/datasets/archangel0x01/football-odds-movements-2018-2026': {
    source: 'vigarchive', phase: null, competition: 'premier-league-england',
  },
  'https://www.football-charts.com/samples/fc-odds-archive-sample-germany2-2024-25.zip': {
    source: 'football_charts', phase: 'closing', competition: '2-bundesliga-germany',
  },
} as const;
const localObservationKey = z.tuple([z.url(), z.string().min(1), z.string().min(1),
  z.iso.datetime({ offset: true })]);
export const localObservationPrefix = 'local-ah-zero:';
export function parseLocalObservationKey(key: string) {
  if (!key.startsWith(localObservationPrefix)) return null;
  try {
    const parsed = localObservationKey.safeParse(JSON.parse(key.slice(localObservationPrefix.length)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
