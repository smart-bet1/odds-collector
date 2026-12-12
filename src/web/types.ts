export type FixtureIdentity = {
  competition: string;
  kickoffAt: Date;
  homeTeam: string;
  awayTeam: string;
};

export type Score = { home: number; away: number };

export type Quote = {
  market: string;
  line: string;
  selection: string;
  price: string;
};

export type FixtureCapture = Omit<FixtureIdentity, 'kickoffAt'> & {
  sourceUrl: string;
  fixtureDate: string;
  kickoffAt: Date | null;
  score?: Score | null;
  bookmaker?: string | null;
  quotePhase?: 'closing';
  quotes: Quote[];
};

export type WebFixture = FixtureCapture & { externalId: string };

export type ReadFixtureOptions = { refresh?: boolean; now?: () => Date };

export type WebProvider = {
  name: string;
  fixtures(date: string, signal: AbortSignal, options?: ReadFixtureOptions): AsyncIterable<WebFixture>;
};

export type Capture = { kind: 'archive' | 'refresh'; key: string };

export type UpcomingFixture = FixtureIdentity & {
  fixtureId: string;
  fixtureDate: string;
  hasCoreMarkets: boolean;
};

export type UpcomingOffer = FixtureIdentity & {
  externalId: string;
  sourceUrl: string;
  quotes: Quote[];
  bookmaker?: string;
  rejected?: boolean;
};

export type ArchiveFixture = FixtureIdentity & {
  fixtureId: string;
  fixtureDate: string;
  homeGoals: number;
  awayGoals: number;
  coreMarkets: string[];
};

export type ArchiveOffer = FixtureIdentity & {
  externalId: string;
  sourceUrl: string;
  homeGoals: number;
  awayGoals: number;
  bookmaker: string | null;
  quotePhase: 'closing';
  malformedOffer: boolean;
  quotes: Quote[];
};
