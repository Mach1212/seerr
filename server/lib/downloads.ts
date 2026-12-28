import ServarrBase, {
  type ArrTitleEdit,
  type QueueItem,
  type ServarrGrab,
} from '@server/api/servarr/base';
import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import type {
  ArrDownloadResponse,
  DownloadQuality,
} from '@server/interfaces/api/releaseInterfaces';
import PreparedEmail from '@server/lib/email';
import type { DVRSettings } from '@server/lib/settings';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import validator from 'validator';

export type DownloadTarget = {
  /** The ID of the Radarr or Sonarr server in Seerr's settings. */
  serverId: number;
} & (
  | { service: 'radarr'; api: RadarrAPI; movieId: number }
  | {
      service: 'sonarr';
      api: SonarrAPI;
      seriesId: number;
      seasonNumber: number;
    }
);

interface DownloadState {
  title: string;
  status: 'downloaded' | 'downloading' | 'unreleased' | 'missing';
  /** Milliseconds; 0 when Radarr or Sonarr never searched for it. */
  lastSearched: number;
  /** Its finished downloads that cannot be imported, which never end by themselves. */
  unusable: QueueItem[];
}

/** The quality profiles in Radarr and Sonarr that hold what each click accepts. */
const PROFILE_NAMES: Record<DownloadQuality, string> = {
  remux: 'Remux',
  best: 'Best',
};

// A title the admin clicked carries a tag in Radarr or Sonarr until it is downloaded.
// Sonarr tags only whole shows, so the tag names the season.
const MOVIE_TAG = 'download';
const SEASON_TAG = /^download-s(\d+)$/;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Free indexer accounts allow few searches a day, so the retry leaves most of them. */
const RETRIES_PER_DAY = 10;

/**
 * Radarr and Sonarr read their download clients every minute, and list a release
 * they grabbed among their downloads only after that.
 */
const UNLISTED_GRAB_MS = 60_000;

/** The titles being searched for now, so that no second search grabs one too. */
const searching = new Set<string>();

/** The unusable downloads the last retry saw, by download ID. */
let unusableBefore = new Set<string>();

const tagLabel = (target: DownloadTarget): string =>
  target.service === 'radarr' ? MOVIE_TAG : `download-s${target.seasonNumber}`;

const searchedAt = (time: string | undefined): number =>
  time ? Date.parse(time) : 0;

const grabbedJustNow = (grabs: ServarrGrab[]): boolean =>
  grabs.some(({ date }) => Date.now() - Date.parse(date) < UNLISTED_GRAB_MS);

/**
 * Radarr or Sonarr could not reach the download client when it found the release.
 * It tries again only after an RSS sync, which is off where downloads wait for a
 * click.
 */
const isSetAside = ({ status }: QueueItem): boolean =>
  status === 'downloadClientUnavailable';

const isUnusable = (item: QueueItem): boolean =>
  item.trackedDownloadStatus === 'warning' &&
  ['importPending', 'importBlocked'].includes(item.trackedDownloadState);

function editTitle(target: DownloadTarget, edit: ArrTitleEdit): Promise<void> {
  return target.service === 'radarr'
    ? target.api.editMovie(target.movieId, edit)
    : target.api.editSeries(target.seriesId, edit);
}

function search(target: DownloadTarget): Promise<ArrDownloadResponse> {
  return target.service === 'radarr'
    ? target.api.grabBest(target.movieId)
    : target.api.grabBest(target.seriesId, target.seasonNumber);
}

async function readState(target: DownloadTarget): Promise<DownloadState> {
  if (target.service === 'radarr') {
    const movie = await target.api.getMovie({ id: target.movieId });
    const queue = (await target.api.getDownloading()).filter(
      (item) => item.movieId === movie.id && !isSetAside(item)
    );
    const grabs = await target.api.getGrabs(movie.id);

    let status: DownloadState['status'] = 'unreleased';
    if (movie.hasFile) {
      status = 'downloaded';
    } else if (
      queue.some((item) => !isUnusable(item)) ||
      grabbedJustNow(grabs)
    ) {
      status = 'downloading';
    } else if (movie.isAvailable) {
      status = 'missing';
    }

    return {
      title: `${movie.title} (${movie.year})`,
      status,
      lastSearched: searchedAt(movie.lastSearchTime),
      unusable: queue.filter(isUnusable),
    };
  }

  const series = await target.api.getSeriesById(target.seriesId);
  const episodes = (await target.api.getEpisodes(target.seriesId)).filter(
    (episode) => episode.seasonNumber === target.seasonNumber
  );
  const withoutFile = episodes.filter((episode) => !episode.hasFile);
  const queue = (await target.api.getDownloading()).filter(
    (item) =>
      withoutFile.some((episode) => episode.id === item.episodeId) &&
      !isSetAside(item)
  );
  const grabs = await target.api.getGrabs(target.seriesId, target.seasonNumber);
  const missing = withoutFile.filter(
    (episode) =>
      episode.monitored && Date.parse(episode.airDateUtc) <= Date.now()
  );

  let status: DownloadState['status'] = 'unreleased';
  if (episodes.length > 0 && withoutFile.length === 0) {
    status = 'downloaded';
  } else if (queue.some((item) => !isUnusable(item)) || grabbedJustNow(grabs)) {
    status = 'downloading';
  } else if (missing.length > 0) {
    status = 'missing';
  }

  return {
    title: `${series.title}, season ${target.seasonNumber}`,
    status,
    lastSearched: Math.min(
      ...missing.map((episode) => searchedAt(episode.lastSearchTime))
    ),
    unusable: queue.filter(isUnusable),
  };
}

/**
 * Mails Seerr's owner. The email agent can stay off: turning it on would mail
 * every user about their requests.
 */
async function mailNoRemux(title: string, url?: string): Promise<void> {
  const email = getSettings().notifications.agents.email;

  try {
    const owner = await getRepository(User).findOneOrFail({ where: { id: 1 } });
    if (
      !email.options.smtpHost ||
      !validator.isEmail(owner.email, { require_tld: false })
    ) {
      throw new Error(
        'Seerr has no mail server, or its owner no email address'
      );
    }
    await new PreparedEmail(email).send({
      message: {
        to: owner.email,
        subject: `No Blu-ray remux of ${title} yet`,
        text: [
          `There is no Blu-ray remux of ${title} yet. Seerr searches again every day and downloads one when it appears.`,
          `To take the best release there is now, press Download Best${url ? `: ${url}` : '.'}`,
        ].join('\n\n'),
      },
    });
  } catch (e) {
    logger.error('Failed to mail that there is no remux', {
      label: 'Downloads',
      title,
      errorMessage: e.message,
    });
  }
}

/** Until they are gone, Radarr and Sonarr grab nothing of the same quality. */
async function rejectUnusable(
  target: DownloadTarget,
  { title, unusable }: DownloadState
): Promise<void> {
  // A season pack is in the queue once for each of its episodes.
  const downloads = new Map(unusable.map((item) => [item.downloadId, item]));
  for (const item of downloads.values()) {
    await target.api.rejectDownload(item.id);
    logger.info('Deleted a download that could not be imported', {
      label: 'Downloads',
      title,
      release: item.title,
    });
  }
}

/**
 * Searches for a title and grabs its best releases, unless it is downloaded,
 * downloading or being searched for already.
 */
async function download(
  target: DownloadTarget,
  prepare?: () => Promise<void>
): Promise<ArrDownloadResponse & { title?: string }> {
  const id = target.service === 'radarr' ? target.movieId : target.seriesId;
  const key = `${target.service} ${target.serverId} ${id} ${tagLabel(target)}`;
  if (searching.has(key)) {
    return { result: 'searching' };
  }

  searching.add(key);
  try {
    const state = await readState(target);
    const { status, title } = state;
    if (status === 'downloaded' || status === 'downloading') {
      return { result: status, title };
    }
    await rejectUnusable(target, state);
    await prepare?.();
    return { ...(await search(target)), title };
  } finally {
    searching.delete(key);
  }
}

/**
 * The admin's click on a title: has Radarr or Sonarr grab the best release the
 * click accepts, now or on a later daily retry.
 */
export async function startDownload(
  target: DownloadTarget,
  quality: DownloadQuality,
  url?: string
): Promise<ArrDownloadResponse> {
  const { title, ...outcome } = await download(target, async () => {
    const profileName = PROFILE_NAMES[quality];
    const profile = (await target.api.getProfiles()).find(
      ({ name }) => name === profileName
    );
    if (!profile) {
      throw new Error(`There is no quality profile named ${profileName}.`);
    }
    await editTitle(target, {
      qualityProfileId: profile.id,
      tags: [await target.api.getTagId(tagLabel(target))],
      applyTags: 'add',
    });
  });

  if (quality === 'remux' && outcome.result === 'none' && title) {
    await mailNoRemux(title, url);
  }
  return outcome;
}

async function findClickedMovies(
  server: DVRSettings
): Promise<DownloadTarget[]> {
  const api = new RadarrAPI({
    apiKey: server.apiKey,
    url: ServarrBase.buildUrl(server, '/api/v3'),
  });
  const tag = (await api.getTags()).find(({ label }) => label === MOVIE_TAG);
  if (!tag) {
    return [];
  }
  return (await api.getMovies())
    .filter((movie) => movie.tags.includes(tag.id))
    .map((movie) => ({
      service: 'radarr',
      serverId: server.id,
      api,
      movieId: movie.id,
    }));
}

async function findClickedSeasons(
  server: DVRSettings
): Promise<DownloadTarget[]> {
  const api = new SonarrAPI({
    apiKey: server.apiKey,
    url: ServarrBase.buildUrl(server, '/api/v3'),
  });
  const seasons = new Map<number, number>();
  for (const { id, label } of await api.getTags()) {
    const seasonNumber = SEASON_TAG.exec(label)?.[1];
    if (seasonNumber) {
      seasons.set(id, Number(seasonNumber));
    }
  }
  if (seasons.size === 0) {
    return [];
  }

  const targets: DownloadTarget[] = [];
  for (const { id: seriesId, tags } of await api.getSeries()) {
    for (const tag of tags) {
      const seasonNumber = seasons.get(tag);
      if (seriesId !== undefined && seasonNumber !== undefined) {
        targets.push({
          service: 'sonarr',
          serverId: server.id,
          api,
          seriesId,
          seasonNumber,
        });
      }
    }
  }
  return targets;
}

/**
 * Searches again for the clicked titles that are still missing, those that have
 * gone longest without a search first. Never touches a title nobody clicked.
 *
 * It runs every hour, but searches for a title at most once a day. An account's
 * downloads for the day come back 24 hours after they were used, so a job that ran
 * once a day would always come just too early. While an indexer is blocked, a title
 * waits for it for another day.
 */
export async function retryDownloads(): Promise<void> {
  const { radarr, sonarr } = getSettings();
  const logFailure = (message: string, e: Error, details: object) =>
    logger.error(message, {
      label: 'Downloads',
      errorMessage: e.message,
      ...details,
    });

  const clicked: { target: DownloadTarget; retryAfterMs: number }[] = [];
  for (const [servers, findClicked] of [
    [radarr, findClickedMovies],
    [sonarr, findClickedSeasons],
  ] as const) {
    for (const server of servers) {
      try {
        const targets = await findClicked(server);
        if (targets.length > 0) {
          const blocked = await targets[0].api.findBlockedIndexers();
          const retryAfterMs = blocked ? 2 * DAY_MS : DAY_MS;
          clicked.push(...targets.map((target) => ({ target, retryAfterMs })));
        }
      } catch (e) {
        logFailure('Failed to read the clicked titles', e, {
          server: server.name,
        });
      }
    }
  }

  let retriesLeft = RETRIES_PER_DAY;
  const unusableNow = new Set<string>();
  const due: { target: DownloadTarget; state: DownloadState }[] = [];
  for (const { target, retryAfterMs } of clicked) {
    try {
      const state = await readState(target);
      const downloadIds = state.unusable.map((item) => item.downloadId);
      downloadIds.forEach((id) => unusableNow.add(id));
      if (state.status === 'missing') {
        const sinceSearch = Date.now() - state.lastSearched;
        if (sinceSearch < DAY_MS) {
          retriesLeft--;
        } else if (
          sinceSearch >= retryAfterMs &&
          // An import can also fail for a moment, so a download gets an hour.
          downloadIds.every((id) => unusableBefore.has(id))
        ) {
          due.push({ target, state });
        }
      } else if (state.status === 'downloaded') {
        // Without its tag, a title is not downloaded again once its file is deleted.
        await editTitle(target, {
          tags: [await target.api.getTagId(tagLabel(target))],
          applyTags: 'remove',
        });
      }
    } catch (e) {
      logFailure('Failed to read a clicked title', e, {
        service: target.service,
        tag: tagLabel(target),
      });
    }
  }

  unusableBefore = unusableNow;

  due.sort((a, b) => a.state.lastSearched - b.state.lastSearched);
  for (const { target, state } of due.slice(0, Math.max(retriesLeft, 0))) {
    try {
      const { result, titles, reason } = await download(target);
      logger.info('Searched again for a clicked title', {
        label: 'Downloads',
        title: state.title,
        result,
        titles,
        reason,
      });
    } catch (e) {
      logFailure('Failed to search again for a clicked title', e, {
        title: state.title,
      });
    }
  }
}
