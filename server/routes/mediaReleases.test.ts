import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

import type { ServarrRelease } from '@server/api/servarr/release';
import { MediaStatus, MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import Media from '@server/entity/Media';
import type { ArrRelease } from '@server/interfaces/api/releaseInterfaces';
import { retryDownloads } from '@server/lib/downloads';
import PreparedEmail from '@server/lib/email';
import type { DVRSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import { checkUser, isAuthenticated } from '@server/middleware/auth';
import { setupTestDb } from '@server/test/db';
import type { Express } from 'express';
import express from 'express';
import session from 'express-session';
import request from 'supertest';
import authRoutes from './auth';
import mediaReleaseRoutes from './mediaReleases';

const ARR_API_KEY = 'arr-key';

const searches = new Map<string, ServarrRelease[]>();
const releaseCache = new Set<string>();
const grabbed: string[] = [];
let searchDelayMs = 0;

interface AutomaticSearch {
  status: 'completed' | 'failed';
  grab?: string;
  exception?: string;
}

type SearchTarget =
  | { movieIds: number[] }
  | { seriesId: number; seasonNumber: number };

let nextSearch: AutomaticSearch = { status: 'completed' };
/** Called when a search starts, which ends only once the promise resolves. */
let onSearch: () => Promise<void> = async () => {};
// What a health check would find, and what the last one found.
const indexerProblems: { source: string; message: string }[] = [];
const health: { source: string; message: string }[] = [];
const log: { time: string; logger: string; message: string }[] = [];
const commandsRun: ({ name: string } & SearchTarget)[] = [];
const commands = new Map<
  number,
  { target: SearchTarget; queued: string; ended?: AutomaticSearch }
>();
// Sonarr records a grab once for each episode of the release.
const EPISODES_PER_SEASON = 3;
const grabHistory: {
  movieId?: number;
  seriesId?: number;
  seasonNumber?: number;
  date: string;
  sourceTitle: string;
}[] = [];

interface FakeTitle {
  id: number;
  title: string;
  qualityProfileId: number;
  tags: number[];
}
interface FakeMovie extends FakeTitle {
  year: number;
  hasFile: boolean;
  isAvailable: boolean;
  lastSearchTime?: string;
}
interface FakeEpisode {
  id: number;
  seriesId: number;
  seasonNumber: number;
  hasFile: boolean;
  monitored: boolean;
  airDateUtc: string;
  lastSearchTime?: string;
}
const BEST = { id: 1, name: 'Best' };
const REMUX = { id: 2, name: 'Remux' };
const movies: FakeMovie[] = [];
const series: FakeTitle[] = [];
const episodes: FakeEpisode[] = [];
interface FakeDownload {
  id?: number;
  movieId?: number;
  episodeId?: number;
  downloadId?: string;
  status?: string;
  trackedDownloadStatus?: string;
  trackedDownloadState?: string;
}
const downloading: FakeDownload[] = [];
const rejected: { id: number; blocklist: string | null }[] = [];
const tags: { id: number; label: string }[] = [];

// Radarr's and Sonarr's timestamps are to the second.
const arrNow = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

async function readBody(req: http.IncomingMessage): Promise<string> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
  }
  return body;
}

function searchKey(params: URLSearchParams): string {
  const movieId = params.get('movieId');
  const seriesId = params.get('seriesId');
  const seasonNumber = params.get('seasonNumber');
  if (movieId) {
    return `movie ${movieId}`;
  }
  if (seriesId && seasonNumber) {
    return `series ${seriesId} season ${seasonNumber}`;
  }
  // Radarr and Sonarr answer a release request without a movie, or without a
  // series and a season, with their indexers' RSS feeds.
  return 'rss';
}

const fakeArr = http.createServer(async (req, res) => {
  const reply = (status: number, body: unknown) =>
    res
      .writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(body));
  const url = new URL(req.url ?? '/', 'http://fake-arr');

  if (url.searchParams.get('apikey') !== ARR_API_KEY) {
    return reply(401, { message: 'Unauthorized' });
  }
  const lists: Record<string, unknown> = {
    '/api/v3/movie': movies,
    '/api/v3/series': series,
    '/api/v3/episode': episodes,
    '/api/v3/queue/details': downloading,
    '/api/v3/qualityProfile': [BEST, REMUX],
    '/api/v3/tag': tags,
    '/api/v3/health': health,
    '/api/v3/log': { records: log },
  };
  if (req.method === 'GET' && url.pathname in lists) {
    return reply(200, lists[url.pathname]);
  }
  const [, kind, id] =
    /^\/api\/v3\/(movie|series)\/(\d+)$/.exec(url.pathname) ?? [];
  if (kind) {
    const titles: FakeTitle[] = kind === 'movie' ? movies : series;
    const title = titles.find((title) => title.id === Number(id));
    return title ? reply(200, title) : reply(404, { message: 'NotFound' });
  }
  const queueId = /^\/api\/v3\/queue\/(\d+)$/.exec(url.pathname)?.[1];
  if (queueId && req.method === 'DELETE') {
    const id = Number(queueId);
    const downloadId = downloading.find((item) => item.id === id)?.downloadId;
    const left = downloading.filter((item) => item.downloadId !== downloadId);
    downloading.splice(0, downloading.length, ...left);
    rejected.push({ id, blocklist: url.searchParams.get('blocklist') });
    return reply(200, {});
  }
  if (url.pathname === '/api/v3/tag' && req.method === 'POST') {
    const { label }: { label: string } = JSON.parse(await readBody(req));
    const tag = { id: tags.length + 1, label };
    tags.push(tag);
    return reply(201, tag);
  }
  if (url.pathname.endsWith('/editor') && req.method === 'PUT') {
    const edit: {
      movieIds?: number[];
      seriesIds?: number[];
      qualityProfileId?: number;
      tags: number[];
      applyTags: 'add' | 'remove';
    } = JSON.parse(await readBody(req));
    const edited = edit.movieIds
      ? movies.filter((movie) => edit.movieIds?.includes(movie.id))
      : series.filter((show) => edit.seriesIds?.includes(show.id));
    for (const title of edited) {
      title.qualityProfileId = edit.qualityProfileId ?? title.qualityProfileId;
      title.tags = title.tags.filter((tag) => !edit.tags.includes(tag));
      if (edit.applyTags === 'add') {
        title.tags.push(...edit.tags);
      }
    }
    return reply(202, edited);
  }
  if (url.pathname === '/api/v3/command' && req.method === 'POST') {
    const { name, ...target }: { name: string } & SearchTarget = JSON.parse(
      await readBody(req)
    );
    const id = commands.size + 1;
    const queued = arrNow();
    if (name === 'CheckHealth') {
      health.splice(0, health.length, ...indexerProblems);
      commands.set(id, { target, queued, ended: { status: 'completed' } });
    } else {
      commandsRun.push({ name, ...target });
      commands.set(id, { target, queued });
      await onSearch();
    }
    return reply(201, { id, name, status: 'queued', queued });
  }
  const commandId = /^\/api\/v3\/command\/(\d+)$/.exec(url.pathname)?.[1];
  if (commandId) {
    const command = commands.get(Number(commandId));
    if (!command) {
      return reply(404, { message: 'NotFound' });
    }
    // The search runs between the command and Seerr's first look at it.
    if (!command.ended) {
      command.ended = nextSearch;
      const { grab } = nextSearch;
      const { target } = command;
      if (grab && 'movieIds' in target) {
        grabHistory.push({
          movieId: target.movieIds[0],
          date: arrNow(),
          sourceTitle: grab,
        });
      } else if (grab && 'seriesId' in target) {
        const { seriesId, seasonNumber } = target;
        grabHistory.push(
          ...Array.from({ length: EPISODES_PER_SEASON }, () => ({
            seriesId,
            seasonNumber,
            date: arrNow(),
            sourceTitle: grab,
          }))
        );
      }
    }
    return reply(200, {
      id: Number(commandId),
      status: command.ended.status,
      queued: command.queued,
      message: command.ended.status === 'failed' ? 'Failed' : null,
      exception: command.ended.exception ?? null,
    });
  }
  if (url.pathname.startsWith('/api/v3/history/')) {
    const param = (name: string) => Number(url.searchParams.get(name));
    const grabs = grabHistory.filter((grab) =>
      url.pathname === '/api/v3/history/movie'
        ? grab.movieId === param('movieId')
        : grab.seriesId === param('seriesId') &&
          grab.seasonNumber === param('seasonNumber')
    );
    return reply(
      200,
      url.searchParams.get('eventType') === 'grabbed' ? grabs : []
    );
  }
  if (url.pathname !== '/api/v3/release') {
    return reply(404, { message: 'Not found' });
  }
  if (req.method === 'GET') {
    const releases = searches.get(searchKey(url.searchParams)) ?? [];
    setTimeout(() => reply(200, releases), searchDelayMs);
    return;
  }

  const { guid }: { guid: string } = JSON.parse(await readBody(req));
  if (!releaseCache.has(guid)) {
    return reply(404, {
      message: "Couldn't find requested release in cache, try searching again",
    });
  }
  grabbed.push(guid);
  reply(200, { guid });
});

let arrPort: number;
let defaultApiRequestTimeout: number;
let app: Express;

function release(
  guid: string,
  overrides: Partial<ServarrRelease> = {}
): ServarrRelease {
  return {
    guid,
    indexerId: 1,
    indexer: 'barbossa',
    title: `Title.${guid}`,
    size: 2_000_000_000,
    ageHours: 3,
    quality: { quality: { name: 'WEBDL-1080p', resolution: 1080 } },
    customFormats: [],
    customFormatScore: 0,
    languages: [{ name: 'English' }],
    rejected: false,
    rejections: [],
    ...overrides,
  };
}

function addMovie(id: number, overrides: Partial<FakeMovie> = {}): FakeMovie {
  const movie = {
    id,
    title: `Movie ${id}`,
    year: 1982,
    qualityProfileId: BEST.id,
    tags: [],
    hasFile: false,
    isAvailable: true,
    ...overrides,
  };
  movies.push(movie);
  return movie;
}

function addSeason(
  show: FakeTitle,
  seasonNumber: number,
  overrides: Partial<FakeEpisode> = {}
) {
  if (!series.includes(show)) {
    series.push(show);
  }
  for (let i = 0; i < EPISODES_PER_SEASON; i++) {
    episodes.push({
      id: episodes.length + 1,
      seriesId: show.id,
      seasonNumber,
      hasFile: false,
      monitored: true,
      airDateUtc: '2004-10-18T02:00:00Z',
      ...overrides,
    });
  }
}

const unusable = (item: FakeDownload): FakeDownload => ({
  downloadId: 'unusable',
  status: 'completed',
  trackedDownloadStatus: 'warning',
  trackedDownloadState: 'importBlocked',
  ...item,
});

const labels = (title: FakeTitle) =>
  title.tags.map((id) => tags.find((tag) => tag.id === id)?.label);

function arrServer(id: number, name: string, apiKey: string): DVRSettings {
  return {
    id,
    name,
    hostname: '127.0.0.1',
    port: arrPort,
    apiKey,
    useSsl: false,
    baseUrl: '',
    activeProfileId: 1,
    activeProfileName: 'Best',
    activeDirectory: '/mnt/pool',
    tags: [],
    is4k: false,
    isDefault: id === 0,
    syncEnabled: false,
    preventSearch: true,
    tagRequests: false,
    overrideRule: [],
  };
}

function seedMedia(
  mediaType: MediaType,
  serviceId: number,
  externalServiceId: number
): Promise<Media> {
  return getRepository(Media).save(
    new Media({
      mediaType,
      tmdbId: externalServiceId,
      status: MediaStatus.PROCESSING,
      serviceId,
      externalServiceId,
    })
  );
}

function createApp() {
  const app = express();
  app.use(express.json());
  app.use(
    session({
      secret: 'test-secret',
      resave: false,
      saveUninitialized: false,
    })
  );
  app.use(checkUser);
  app.use('/auth', authRoutes);
  app.use('/media', isAuthenticated(), mediaReleaseRoutes);
  app.use(
    (
      err: { status?: number; message?: string },
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction
    ) => {
      if (res.headersSent) {
        return next(err);
      }
      res
        .status(err.status ?? 500)
        .json({ status: err.status ?? 500, message: err.message });
    }
  );
  return app;
}

async function loginAs(email: string) {
  const settings = getSettings();
  const priorLocalLogin = settings.main.localLogin;
  settings.main.localLogin = true;

  try {
    const agent = request.agent(app);
    const res = await agent
      .post('/auth/local')
      .send({ email, password: 'test1234' });
    assert.strictEqual(res.status, 200);
    return agent;
  } finally {
    settings.main.localLogin = priorLocalLogin;
  }
}

before(async () => {
  fakeArr.listen(0, '127.0.0.1');
  await once(fakeArr, 'listening');
  const address = fakeArr.address();
  assert.ok(address !== null && typeof address === 'object');
  arrPort = address.port;
  defaultApiRequestTimeout = getSettings().network.apiRequestTimeout;
  app = createApp();
});

after(() => {
  fakeArr.closeAllConnections();
  fakeArr.close();
});

setupTestDb();

const sendMail = mock.method(PreparedEmail.prototype, 'send', async () => ({}));

beforeEach(() => {
  searches.clear();
  releaseCache.clear();
  grabbed.length = 0;
  searchDelayMs = 0;
  nextSearch = { status: 'completed' };
  onSearch = async () => {};
  commandsRun.length = 0;
  commands.clear();
  grabHistory.length = 0;
  for (const list of [
    movies,
    series,
    episodes,
    downloading,
    rejected,
    tags,
    indexerProblems,
    health,
    log,
  ]) {
    list.length = 0;
  }
  sendMail.mock.resetCalls();

  const settings = getSettings();
  settings.main.applicationUrl = 'https://seerr.test';
  settings.notifications.agents.email.options.smtpHost = 'smtp.seerr.test';
  settings.network.apiRequestTimeout = defaultApiRequestTimeout;
  settings.radarr = [
    {
      ...arrServer(0, 'Radarr', 'another-key'),
      minimumAvailability: 'released',
    },
    {
      ...arrServer(1, 'Radarr 2', ARR_API_KEY),
      minimumAvailability: 'released',
    },
  ];
  settings.sonarr = [
    {
      ...arrServer(0, 'Sonarr', ARR_API_KEY),
      seriesType: 'standard',
      animeSeriesType: 'anime',
      enableSeasonFolders: true,
      monitorNewItems: 'all',
    },
  ];
});

describe('GET /media/:id/releases', () => {
  it('lists, in its order, what the Radarr server that has the movie finds', async () => {
    const movie = await seedMedia(MediaType.MOVIE, 1, 12);
    searches.set('movie 12', [
      release('remux', {
        title: 'Tron.1982.2160p.BluRay.REMUX.DV-UHDMovies',
        size: 70_000_000_000,
        quality: { quality: { name: 'Remux-2160p', resolution: 2160 } },
        customFormats: [{ name: 'DV' }, { name: 'HDR10' }],
        customFormatScore: 1500,
        languages: [{ name: 'English' }, { name: 'Japanese' }],
        rejected: true,
        rejections: ['Not an upgrade for existing movie file'],
        infoUrl: 'https://uhdmovies.example/tron',
      }),
      release('web'),
    ]);
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin.get(`/media/${movie.id}/releases`);

    assert.deepStrictEqual(res.body, {
      service: 'radarr',
      serviceName: 'Radarr 2',
      results: [
        {
          guid: 'remux',
          indexerId: 1,
          indexer: 'barbossa',
          title: 'Tron.1982.2160p.BluRay.REMUX.DV-UHDMovies',
          size: 70_000_000_000,
          ageHours: 3,
          quality: 'Remux-2160p',
          resolution: 2160,
          customFormats: ['DV', 'HDR10'],
          customFormatScore: 1500,
          languages: ['English', 'Japanese'],
          rejected: true,
          rejections: ['Not an upgrade for existing movie file'],
          fullSeason: false,
          episodeNumbers: [],
          infoUrl: 'https://uhdmovies.example/tron',
        },
        {
          guid: 'web',
          indexerId: 1,
          indexer: 'barbossa',
          title: 'Title.web',
          size: 2_000_000_000,
          ageHours: 3,
          quality: 'WEBDL-1080p',
          resolution: 1080,
          customFormats: [],
          customFormatScore: 0,
          languages: ['English'],
          rejected: false,
          rejections: [],
          fullSeason: false,
          episodeNumbers: [],
        },
      ],
    });
  });

  it('lists what Sonarr finds for the requested season', async () => {
    const show = await seedMedia(MediaType.TV, 0, 9);
    searches.set('series 9 season 1', [
      release('season-1-pack', {
        fullSeason: true,
        mappedEpisodeNumbers: [1, 2, 3],
      }),
    ]);
    searches.set('series 9 season 2', [
      release('season-2-pack', {
        fullSeason: true,
        mappedEpisodeNumbers: [1, 2],
      }),
      release('season-2-episode-2', {
        fullSeason: false,
        mappedEpisodeNumbers: [2],
      }),
    ]);
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin.get(`/media/${show.id}/releases?seasonNumber=2`);

    assert.deepStrictEqual(
      res.body.results.map((r: ArrRelease) => ({
        guid: r.guid,
        fullSeason: r.fullSeason,
        episodeNumbers: r.episodeNumbers,
      })),
      [
        { guid: 'season-2-pack', fullSeason: true, episodeNumbers: [] },
        { guid: 'season-2-episode-2', fullSeason: false, episodeNumbers: [2] },
      ]
    );
  });

  it('refuses to search a show without a season', async () => {
    const show = await seedMedia(MediaType.TV, 0, 9);
    searches.set('rss', [release('rss-item')]);
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin.get(`/media/${show.id}/releases`);

    assert.strictEqual(res.status, 400);
  });

  it('waits for a search that takes longer than the API request timeout', async () => {
    getSettings().network.apiRequestTimeout = 5;
    searchDelayMs = 50;
    const movie = await seedMedia(MediaType.MOVIE, 1, 12);
    searches.set('movie 12', [release('slow')]);
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin.get(`/media/${movie.id}/releases`);

    assert.strictEqual(res.status, 200);
  });
});

describe('POST /media/:id/releases/grab', () => {
  it('grabs the release in the Radarr server that has the movie', async () => {
    const movie = await seedMedia(MediaType.MOVIE, 1, 12);
    releaseCache.add('remux');
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${movie.id}/releases/grab`)
      .send({ guid: 'remux', indexerId: 1 });

    assert.deepStrictEqual(
      { status: res.status, grabbed },
      { status: 204, grabbed: ['remux'] }
    );
  });

  it('answers 404 when the search the release came from has expired', async () => {
    const movie = await seedMedia(MediaType.MOVIE, 1, 12);
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${movie.id}/releases/grab`)
      .send({ guid: 'remux', indexerId: 1 });

    assert.strictEqual(res.status, 404);
  });
});

describe('POST /media/:id/releases/download', () => {
  const REMUX_RELEASE = 'Tron.1982.2160p.BluRay.REMUX.DV-GROUP';

  it('downloads only a remux, and marks the movie as clicked', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    const movie = addMovie(12);
    grabHistory.push({
      movieId: 12,
      date: '2026-11-26T15:42:22Z',
      sourceTitle: 'Tron.1982.1080p.WEB-DL-VegaMovies',
    });
    nextSearch = { status: 'completed', grab: REMUX_RELEASE };
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.deepStrictEqual(
      { status: res.status, body: res.body, commandsRun },
      {
        status: 200,
        body: { result: 'grabbed', titles: [REMUX_RELEASE] },
        commandsRun: [{ name: 'MoviesSearch', movieIds: [12] }],
      }
    );
    assert.strictEqual(movie.qualityProfileId, REMUX.id);
    assert.deepStrictEqual(labels(movie), ['download']);
    assert.strictEqual(sendMail.mock.callCount(), 0);
  });

  it('mails the admin when there is no remux, and keeps the movie clicked', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    const movie = addMovie(12, { title: 'Tron' });
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.deepStrictEqual(res.body, { result: 'none' });
    assert.deepStrictEqual(labels(movie), ['download']);
    assert.strictEqual(sendMail.mock.callCount(), 1);
    const [{ message }] = sendMail.mock.calls[0].arguments as unknown as [
      { message: { to: string; subject: string; text: string } },
    ];
    assert.strictEqual(message.to, 'admin@seerr.dev');
    assert.match(message.subject, /Tron \(1982\)/);
    assert.match(message.text, /https:\/\/seerr\.test\/movie\/12/);
  });

  it('does not say there is no remux when Radarr could not ask an indexer', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    const movie = addMovie(12);
    const message = 'Indexers unavailable due to failures: NzbNoob';
    indexerProblems.push(
      { source: 'UpdateCheck', message: 'New update is available' },
      { source: 'IndexerStatusCheck', message }
    );
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.deepStrictEqual(res.body, { result: 'blocked', reason: message });
    assert.deepStrictEqual(labels(movie), ['download']);
    assert.strictEqual(sendMail.mock.callCount(), 0);
  });

  it('does not say there is no remux when Radarr could not get one it found', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    addMovie(12);
    const refused = (title: string, time: string) => ({
      time,
      logger: 'ProcessDownloadDecisions',
      message: `Couldn't add release '${title}' to download queue.`,
    });
    log.push(refused('Another.Movie', '2026-11-26T15:42:22Z'));
    const admin = await loginAs('admin@seerr.dev');
    const click = () =>
      admin
        .post(`/media/${media.id}/releases/download`)
        .send({ quality: 'remux' });

    const before = await click();
    onSearch = async () => {
      log.unshift(refused(REMUX_RELEASE, arrNow()));
    };
    const res = await click();

    assert.deepStrictEqual(before.body, { result: 'none' });
    assert.deepStrictEqual(res.body, {
      result: 'blocked',
      reason: `Couldn't add release '${REMUX_RELEASE}' to download queue.`,
    });
    assert.strictEqual(sendMail.mock.callCount(), 1);
  });

  it('does not search again while the search of an earlier click runs', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    const movie = addMovie(12);
    nextSearch = { status: 'completed', grab: REMUX_RELEASE };
    let endSearch = () => {};
    const searchStarted = new Promise<void>((started) => {
      onSearch = () =>
        new Promise((ended) => {
          endSearch = ended;
          started();
        });
    });
    const admin = await loginAs('admin@seerr.dev');
    const click = (quality: string) =>
      admin.post(`/media/${media.id}/releases/download`).send({ quality });

    const first = click('remux').then((res) => res.body.result);
    await searchStarted;
    const second = await click('best');
    endSearch();

    assert.deepStrictEqual(
      { first: await first, second: second.body.result, commandsRun },
      {
        first: 'grabbed',
        second: 'searching',
        commandsRun: [{ name: 'MoviesSearch', movieIds: [12] }],
      }
    );
    assert.strictEqual(movie.qualityProfileId, REMUX.id);
  });

  it('does not grab a second release before Radarr lists the first one', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    const movie = addMovie(12);
    nextSearch = { status: 'completed', grab: REMUX_RELEASE };
    const admin = await loginAs('admin@seerr.dev');

    const results = [];
    for (const quality of ['remux', 'best']) {
      const res = await admin
        .post(`/media/${media.id}/releases/download`)
        .send({ quality });
      results.push(res.body.result);
    }

    assert.deepStrictEqual(
      { results, commandsRun, downloading },
      {
        results: ['grabbed', 'downloading'],
        commandsRun: [{ name: 'MoviesSearch', movieIds: [12] }],
        downloading: [],
      }
    );
    assert.strictEqual(movie.qualityProfileId, REMUX.id);
  });

  it('replaces a download that cannot be imported when the admin clicks again', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    addMovie(12);
    downloading.push(unusable({ id: 5, movieId: 12 }));
    nextSearch = { status: 'completed', grab: REMUX_RELEASE };
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.deepStrictEqual(
      { result: res.body.result, rejected },
      { result: 'grabbed', rejected: [{ id: 5, blocklist: 'true' }] }
    );
  });

  it('answers when the mail that there is no remux cannot be sent', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    addMovie(12);
    sendMail.mock.mockImplementationOnce(async () => {
      throw new Error('SMTP connection timed out');
    });
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.deepStrictEqual(
      { status: res.status, body: res.body },
      { status: 200, body: { result: 'none' } }
    );
  });

  it('accepts any release for download best, and mails nothing when there is none', async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    const movie = addMovie(12, { qualityProfileId: REMUX.id });
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'best' });

    assert.deepStrictEqual(res.body, { result: 'none' });
    assert.strictEqual(movie.qualityProfileId, BEST.id);
    assert.deepStrictEqual(labels(movie), ['download']);
    assert.strictEqual(sendMail.mock.callCount(), 0);
  });

  it('does not search for a movie that is downloaded or downloading', async () => {
    const downloaded = await seedMedia(MediaType.MOVIE, 1, 12);
    const queued = await seedMedia(MediaType.MOVIE, 1, 13);
    addMovie(12, { hasFile: true });
    addMovie(13);
    downloading.push({ movieId: 13 });
    const admin = await loginAs('admin@seerr.dev');

    const results = [];
    for (const media of [downloaded, queued]) {
      const res = await admin
        .post(`/media/${media.id}/releases/download`)
        .send({ quality: 'remux' });
      results.push(res.body.result);
    }

    assert.deepStrictEqual(
      { results, commandsRun, tags },
      { results: ['downloaded', 'downloading'], commandsRun: [], tags: [] }
    );
  });

  it("passes on why Radarr's search failed, without the stack", async () => {
    const media = await seedMedia(MediaType.MOVIE, 1, 12);
    addMovie(12);
    nextSearch = {
      status: 'failed',
      exception:
        'System.ApplicationException: Expected query to return 1 rows but returned 0\n   at NzbDrone.Core.Datastore.BasicRepository`1.Get(IEnumerable`1 ids)',
    };
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.strictEqual(res.status, 500);
    assert.match(
      res.body.message,
      /Expected query to return 1 rows but returned 0$/
    );
  });

  it('downloads one season of a show, and marks that season as clicked', async () => {
    const media = await seedMedia(MediaType.TV, 0, 9);
    const show = { id: 9, title: 'Show', qualityProfileId: BEST.id, tags: [] };
    addSeason(show, 1, { hasFile: true });
    addSeason(show, 2);
    nextSearch = {
      status: 'completed',
      grab: 'Battlestar.Galactica.S02.1080p.BluRay.REMUX-GROUP',
    };
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${media.id}/releases/download`)
      .send({ quality: 'remux', seasonNumber: 2 });

    assert.deepStrictEqual(
      { status: res.status, body: res.body, commandsRun },
      {
        status: 200,
        body: {
          result: 'grabbed',
          titles: ['Battlestar.Galactica.S02.1080p.BluRay.REMUX-GROUP'],
        },
        commandsRun: [{ name: 'SeasonSearch', seriesId: 9, seasonNumber: 2 }],
      }
    );
    assert.strictEqual(show.qualityProfileId, REMUX.id);
    assert.deepStrictEqual(labels(show), ['download-s2']);
  });

  it('refuses a show without a season', async () => {
    const show = await seedMedia(MediaType.TV, 0, 9);
    const admin = await loginAs('admin@seerr.dev');

    const res = await admin
      .post(`/media/${show.id}/releases/download`)
      .send({ quality: 'remux' });

    assert.deepStrictEqual(
      { status: res.status, commandsRun },
      { status: 400, commandsRun: [] }
    );
  });
});

// The first Radarr server refuses Seerr's key, so each of these also shows that
// one failing server does not stop the others.
describe('retryDownloads', () => {
  const CLICKED = 1;

  beforeEach(() => {
    tags.push({ id: CLICKED, label: 'download' });
  });

  it('searches only for clicked movies that are out and still missing', async () => {
    addMovie(1);
    addMovie(2, { tags: [CLICKED] });
    addMovie(3, { tags: [CLICKED], isAvailable: false });
    addMovie(4, { tags: [CLICKED] });
    downloading.push({ movieId: 4 });

    await retryDownloads();

    assert.deepStrictEqual(commandsRun, [
      { name: 'MoviesSearch', movieIds: [2] },
    ]);
  });

  it('forgets the click once the movie is downloaded', async () => {
    const movie = addMovie(1, { tags: [CLICKED], hasFile: true });

    await retryDownloads();

    assert.deepStrictEqual(
      { tags: movie.tags, commandsRun },
      { tags: [], commandsRun: [] }
    );
  });

  it('searches for the 10 titles that have gone longest without a search', async () => {
    for (let id = 1; id <= 11; id++) {
      const day = String(id).padStart(2, '0');
      addMovie(id, {
        tags: [CLICKED],
        lastSearchTime: `2026-12-${day}T06:00:00Z`,
      });
    }
    addMovie(12, { tags: [CLICKED] });

    await retryDownloads();

    assert.deepStrictEqual(
      commandsRun.map(
        (command) => 'movieIds' in command && command.movieIds[0]
      ),
      [12, 1, 2, 3, 4, 5, 6, 7, 8, 9]
    );
  });

  const hoursAgo = (hours: number) =>
    new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  it('searches for a title once a day, and for 10 titles a day', async () => {
    for (let id = 1; id <= 8; id++) {
      addMovie(id, { tags: [CLICKED], lastSearchTime: hoursAgo(23) });
    }
    for (let id = 11; id <= 14; id++) {
      addMovie(id, { tags: [CLICKED], lastSearchTime: hoursAgo(40 - id) });
    }

    await retryDownloads();

    assert.deepStrictEqual(
      commandsRun.map(
        (command) => 'movieIds' in command && command.movieIds[0]
      ),
      [11, 12]
    );
  });

  it('waits up to another day for a blocked indexer', async () => {
    indexerProblems.push({
      source: 'IndexerLongTermStatusCheck',
      message: 'Indexers unavailable due to failures: NzbNoob',
    });
    addMovie(1, { tags: [CLICKED], lastSearchTime: hoursAgo(47) });
    addMovie(2, { tags: [CLICKED], lastSearchTime: hoursAgo(49) });

    await retryDownloads();

    assert.deepStrictEqual(commandsRun, [
      { name: 'MoviesSearch', movieIds: [2] },
    ]);
  });

  it('searches for a movie whose release was only set aside', async () => {
    addMovie(1, { tags: [CLICKED] });
    downloading.push({ movieId: 1, status: 'downloadClientUnavailable' });

    await retryDownloads();

    assert.deepStrictEqual(
      { commandsRun, rejected },
      {
        commandsRun: [{ name: 'MoviesSearch', movieIds: [1] }],
        rejected: [],
      }
    );
  });

  it('replaces a season pack that still cannot be imported an hour later', async () => {
    tags.push({ id: 2, label: 'download-s2' });
    addSeason({ id: 9, title: 'Show', qualityProfileId: 1, tags: [2] }, 2);
    downloading.push(
      ...episodes.map((episode, i) =>
        unusable({ id: i + 1, episodeId: episode.id })
      )
    );

    await retryDownloads();
    const first = { rejected: [...rejected], commandsRun: [...commandsRun] };
    await retryDownloads();

    assert.deepStrictEqual(first, { rejected: [], commandsRun: [] });
    assert.deepStrictEqual(
      { rejected, commandsRun },
      {
        rejected: [{ id: EPISODES_PER_SEASON, blocklist: 'true' }],
        commandsRun: [{ name: 'SeasonSearch', seriesId: 9, seasonNumber: 2 }],
      }
    );
  });

  it('searches only for the clicked seasons of a show, once they have aired', async () => {
    tags.push({ id: 2, label: 'download-s2' }, { id: 3, label: 'download-s3' });
    const show = { id: 9, title: 'Show', qualityProfileId: 1, tags: [2, 3] };
    addSeason(show, 1);
    addSeason(show, 2);
    addSeason(show, 3, { airDateUtc: '2999-01-01T00:00:00Z' });

    await retryDownloads();

    assert.deepStrictEqual(commandsRun, [
      { name: 'SeasonSearch', seriesId: 9, seasonNumber: 2 },
    ]);
  });
});

describe('the release routes', () => {
  type Agent = Awaited<ReturnType<typeof loginAs>>;
  const routes = {
    search: (agent: Agent, mediaId: number) =>
      agent.get(`/media/${mediaId}/releases`),
    grab: (agent: Agent, mediaId: number) =>
      agent
        .post(`/media/${mediaId}/releases/grab`)
        .send({ guid: 'remux', indexerId: 1 }),
    download: (agent: Agent, mediaId: number) =>
      agent
        .post(`/media/${mediaId}/releases/download`)
        .send({ quality: 'best' }),
  };

  for (const [name, send] of Object.entries(routes)) {
    it(`refuse to ${name} for users without the Admin permission`, async () => {
      const movie = await seedMedia(MediaType.MOVIE, 1, 12);
      searches.set('movie 12', [release('remux')]);
      releaseCache.add('remux');
      const user = await loginAs('demo@seerr.dev');

      const res = await send(user, movie.id);

      assert.strictEqual(res.status, 403);
    });
  }
});
