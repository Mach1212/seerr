import ServarrBase, {
  type ArrTitleEdit,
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

/** Free indexer accounts allow few searches a day, so a retry leaves most of them. */
const RETRY_BATCH = 10;

/**
 * Radarr and Sonarr read their download clients every minute, and list a release
 * they grabbed among their downloads only after that.
 */
const UNLISTED_GRAB_MS = 60_000;

/** The titles being searched for now, so that no second search grabs one too. */
const searching = new Set<string>();

const tagLabel = (target: DownloadTarget): string =>
  target.service === 'radarr' ? MOVIE_TAG : `download-s${target.seasonNumber}`;

const searchedAt = (time: string | undefined): number =>
  time ? Date.parse(time) : 0;

const grabbedJustNow = (grabs: ServarrGrab[]): boolean =>
  grabs.some(({ date }) => Date.now() - Date.parse(date) < UNLISTED_GRAB_MS);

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
    const queue = await target.api.getDownloading();
    const grabs = await target.api.getGrabs(movie.id);

    let status: DownloadState['status'] = 'unreleased';
    if (movie.hasFile) {
      status = 'downloaded';
    } else if (
      queue.some((item) => item.movieId === movie.id) ||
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
    };
  }

  const series = await target.api.getSeriesById(target.seriesId);
  const episodes = (await target.api.getEpisodes(target.seriesId)).filter(
    (episode) => episode.seasonNumber === target.seasonNumber
  );
  const queue = await target.api.getDownloading();
  const grabs = await target.api.getGrabs(target.seriesId, target.seasonNumber);
  const downloading = new Set(queue.map((item) => item.episodeId));
  const withoutFile = episodes.filter((episode) => !episode.hasFile);
  const missing = withoutFile.filter(
    (episode) =>
      episode.monitored && Date.parse(episode.airDateUtc) <= Date.now()
  );

  let status: DownloadState['status'] = 'unreleased';
  if (episodes.length > 0 && withoutFile.length === 0) {
    status = 'downloaded';
  } else if (
    withoutFile.some((episode) => downloading.has(episode.id)) ||
    grabbedJustNow(grabs)
  ) {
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
    const { status, title } = await readState(target);
    if (status === 'downloaded' || status === 'downloading') {
      return { result: status, title };
    }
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
 */
export async function retryDownloads(): Promise<void> {
  const { radarr, sonarr } = getSettings();
  const logFailure = (message: string, e: Error, details: object) =>
    logger.error(message, {
      label: 'Downloads',
      errorMessage: e.message,
      ...details,
    });

  const clicked: DownloadTarget[] = [];
  for (const [servers, findClicked] of [
    [radarr, findClickedMovies],
    [sonarr, findClickedSeasons],
  ] as const) {
    for (const server of servers) {
      try {
        clicked.push(...(await findClicked(server)));
      } catch (e) {
        logFailure('Failed to read the clicked titles', e, {
          server: server.name,
        });
      }
    }
  }

  const missing: { target: DownloadTarget; state: DownloadState }[] = [];
  for (const target of clicked) {
    try {
      const state = await readState(target);
      if (state.status === 'missing') {
        missing.push({ target, state });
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

  missing.sort((a, b) => a.state.lastSearched - b.state.lastSearched);
  for (const { target, state } of missing.slice(0, RETRY_BATCH)) {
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
