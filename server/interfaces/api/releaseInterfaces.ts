import { z } from 'zod';

/** One release Radarr's or Sonarr's interactive search found for a title. */
export interface ArrRelease {
  guid: string;
  indexerId: number;
  indexer: string;
  title: string;
  /** Bytes; 0 when the indexer gives no size. */
  size: number;
  ageHours: number;
  /** Radarr's or Sonarr's quality name, e.g. "Remux-2160p" or "WEBDL-1080p". */
  quality: string;
  /** 2160, 1080, 720, ...; 0 when unknown. */
  resolution: number;
  customFormats: string[];
  customFormatScore: number;
  languages: string[];
  /** Radarr or Sonarr would not grab it on its own; it can still be grabbed. */
  rejected: boolean;
  rejections: string[];
  /** Sonarr: one release for the whole season. */
  fullSeason: boolean;
  /** Sonarr: the episodes of a single-episode release; empty for packs and movies. */
  episodeNumbers: number[];
  /** The release's page on the indexer's site, when it gives one. */
  infoUrl?: string;
}

export interface ArrReleasesResponse {
  service: 'radarr' | 'sonarr';
  /** The name of the Radarr or Sonarr server in Seerr's settings. */
  serviceName: string;
  /** Best first, in Radarr's or Sonarr's own order. */
  results: ArrRelease[];
}

export const arrReleaseGrabRequest = z.object({
  guid: z.string().min(1),
  indexerId: z.number().int(),
  is4k: z.boolean().default(false),
});

export type ArrReleaseGrabRequest = z.input<typeof arrReleaseGrabRequest>;

/** What came of a click that downloads a title. */
export interface ArrDownloadResponse {
  /**
   * `grabbed`: Radarr or Sonarr sent the best releases the click accepts to its
   * download client.
   * `none`: it asked every indexer and found none; the daily retry searches
   * again.
   * `blocked`: it grabbed none, but could not ask every indexer or could not
   * get a release it found, so there may be one; the daily retry searches again.
   * `searching`: it was still searching, for this click or an earlier one; it
   * grabs the best releases by itself when it finishes.
   * `downloading`: it was downloading the title already.
   * `downloaded`: it has every file of the title already.
   */
  result:
    | 'grabbed'
    | 'none'
    | 'blocked'
    | 'searching'
    | 'downloading'
    | 'downloaded';
  /** For `blocked`: what Radarr or Sonarr says about it. */
  reason?: string;
  /** The releases it grabbed: one for a movie or a season pack. */
  titles?: string[];
}

export const arrDownloadRequest = z.object({
  /** `remux`: only a Blu-ray remux. `best`: the best release there is. */
  quality: z.enum(['remux', 'best']),
  is4k: z.boolean().default(false),
  /** Required for a show. */
  seasonNumber: z.number().int().nonnegative().optional(),
});

export type ArrDownloadRequest = z.input<typeof arrDownloadRequest>;

export type DownloadQuality = ArrDownloadRequest['quality'];
