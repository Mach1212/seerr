import ExternalAPI from '@server/api/externalapi';
import type {
  ArrDownloadResponse,
  ArrRelease,
} from '@server/interfaces/api/releaseInterfaces';
import type { AvailableCacheIds } from '@server/lib/cache';
import cacheManager from '@server/lib/cache';
import { getSettings, type DVRSettings } from '@server/lib/settings';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  RELEASE_REQUEST_TIMEOUT_MS,
  toArrRelease,
  type ServarrRelease,
} from './release';

export interface SystemStatus {
  version: string;
  buildTime: Date;
  isDebug: boolean;
  isProduction: boolean;
  isAdmin: boolean;
  isUserInteractive: boolean;
  startupPath: string;
  appData: string;
  osName: string;
  osVersion: string;
  isNetCore: boolean;
  isMono: boolean;
  isLinux: boolean;
  isOsx: boolean;
  isWindows: boolean;
  isDocker: boolean;
  mode: string;
  branch: string;
  authentication: string;
  sqliteVersion: string;
  migrationVersion: number;
  urlBase: string;
  runtimeVersion: string;
  runtimeName: string;
  startTime: Date;
  packageUpdateMechanism: string;
}

export interface RootFolder {
  id: number;
  path: string;
  freeSpace: number;
  totalSpace: number;
  unmappedFolders: {
    name: string;
    path: string;
  }[];
}

export interface QualityProfile {
  id: number;
  name: string;
}

interface QueueItem {
  size: number;
  title: string;
  sizeleft: number;
  timeleft: string;
  estimatedCompletionTime: string;
  status: string;
  trackedDownloadStatus: string;
  trackedDownloadState: string;
  downloadId: string;
  protocol: string;
  downloadClient: string;
  indexer: string;
  id: number;
}

export interface Tag {
  id: number;
  label: string;
}

/** What to change of a title in Radarr or Sonarr; the rest stays as it is. */
export interface ArrTitleEdit {
  qualityProfileId?: number;
  tags?: number[];
  applyTags?: 'add' | 'remove';
}

interface QueueResponse<QueueItemAppendT> {
  page: number;
  pageSize: number;
  sortKey: string;
  sortDirection: string;
  totalRecords: number;
  records: (QueueItem & QueueItemAppendT)[];
}

const COMMAND_POLL_INTERVAL_MS = 1000;

/** What Seerr reads of a command Radarr or Sonarr runs. */
interface ServarrCommand {
  id: number;
  status:
    | 'queued'
    | 'started'
    | 'completed'
    | 'failed'
    | 'aborted'
    | 'cancelled'
    | 'orphaned';
  /** When the command was queued, to the second. */
  queued: string;
  message?: string | null;
  exception?: string | null;
}

/** What Seerr reads of a grab in Radarr's or Sonarr's history. */
interface ServarrGrab {
  /** To the second. */
  date: string;
  sourceTitle: string;
}

export interface AutomaticSearchWait {
  pollIntervalMs?: number;
  timeoutMs?: number;
}

class ServarrBase<QueueItemAppendT> extends ExternalAPI {
  static buildUrl(settings: DVRSettings, path?: string): string {
    return `${settings.useSsl ? 'https' : 'http'}://${settings.hostname}:${
      settings.port
    }${settings.baseUrl ?? ''}${path}`;
  }

  protected apiName: string;

  constructor({
    url,
    apiKey,
    cacheName,
    apiName,
  }: {
    url: string;
    apiKey: string;
    cacheName: AvailableCacheIds;
    apiName: string;
  }) {
    const timeout = getSettings().network.apiRequestTimeout;

    super(
      url,
      {
        apikey: apiKey,
      },
      {
        nodeCache: cacheManager.getCache(cacheName).data,
        timeout,
      }
    );

    this.apiName = apiName;
  }

  public getSystemStatus = async (): Promise<SystemStatus> => {
    try {
      const response = await this.axios.get<SystemStatus>('/system/status');

      return response.data;
    } catch (e) {
      throw new Error(
        `[${this.apiName}] Failed to retrieve system status: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getProfiles = async (): Promise<QualityProfile[]> => {
    try {
      const data = await this.getRolling<QualityProfile[]>(
        `/qualityProfile`,
        undefined,
        3600
      );

      return data;
    } catch (e) {
      throw new Error(
        `[${this.apiName}] Failed to retrieve profiles: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getRootFolders = async (): Promise<RootFolder[]> => {
    try {
      const data = await this.getRolling<RootFolder[]>(
        `/rootfolder`,
        undefined,
        3600
      );

      return data;
    } catch (e) {
      throw new Error(
        `[${this.apiName}] Failed to retrieve root folders: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getQueue = async (): Promise<(QueueItem & QueueItemAppendT)[]> => {
    try {
      const response = await this.axios.get<QueueResponse<QueueItemAppendT>>(
        `/queue`,
        {
          params: {
            includeEpisode: true,
          },
        }
      );

      return response.data.records;
    } catch (e) {
      throw new Error(
        `[${this.apiName}] Failed to retrieve queue: ${e.message}`,
        { cause: e }
      );
    }
  };

  /** Everything it is downloading or importing. `getQueue` reads only the first page. */
  public getDownloading = async (): Promise<QueueItemAppendT[]> =>
    (await this.axios.get<QueueItemAppendT[]>('/queue/details')).data;

  public getTags = async (): Promise<Tag[]> => {
    try {
      const response = await this.axios.get<Tag[]>(`/tag`);

      return response.data;
    } catch (e) {
      throw new Error(
        `[${this.apiName}] Failed to retrieve tags: ${e.message}`,
        { cause: e }
      );
    }
  };

  public createTag = async ({ label }: { label: string }): Promise<Tag> => {
    try {
      const response = await this.axios.post<Tag>(`/tag`, {
        label,
      });

      return response.data;
    } catch (e) {
      throw new Error(`[${this.apiName}] Failed to create tag: ${e.message}`, {
        cause: e,
      });
    }
  };

  /** The ID of the tag with this label, which it makes if there is none. */
  public getTagId = async (label: string): Promise<number> => {
    const tag = (await this.getTags()).find((tag) => tag.label === label);
    return (tag ?? (await this.createTag({ label }))).id;
  };

  public renameTag = async ({
    id,
    label,
  }: {
    id: number;
    label: string;
  }): Promise<Tag> => {
    try {
      const response = await this.axios.put<Tag>(`/tag/${id}`, {
        id,
        label,
      });

      return response.data;
    } catch (e) {
      throw new Error(`[${this.apiName}] Failed to rename tag: ${e.message}`, {
        cause: e,
      });
    }
  };

  public grabRelease = async (
    release: Pick<ArrRelease, 'guid' | 'indexerId'>
  ): Promise<void> => {
    await this.axios.post('/release', release, {
      timeout: RELEASE_REQUEST_TIMEOUT_MS,
    });
  };

  async refreshMonitoredDownloads(): Promise<void> {
    await this.runCommand('RefreshMonitoredDownloads', {});
  }

  protected async interactiveSearch(
    params: { movieId: number } | { seriesId: number; seasonNumber: number }
  ): Promise<ArrRelease[]> {
    const response = await this.axios.get<ServarrRelease[]>('/release', {
      params,
      timeout: RELEASE_REQUEST_TIMEOUT_MS,
    });

    return response.data.map(toArrRelease);
  }

  /**
   * Runs one of Radarr's or Sonarr's automatic searches, the kind they run by
   * themselves after a failed download: they grab the best releases they would
   * accept. Waits for the search as long as for an interactive search, then
   * reads what it grabbed from the title's history.
   */
  protected async automaticSearch(
    command: { name: string } & Record<string, unknown>,
    history: { path: string; params: Record<string, number> },
    {
      pollIntervalMs = COMMAND_POLL_INTERVAL_MS,
      timeoutMs = RELEASE_REQUEST_TIMEOUT_MS,
    }: AutomaticSearchWait = {}
  ): Promise<ArrDownloadResponse> {
    const deadline = Date.now() + timeoutMs;
    const {
      data: { id },
    } = await this.axios.post<ServarrCommand>('/command', command);
    const readSearch = async () =>
      (await this.axios.get<ServarrCommand>(`/command/${id}`)).data;

    let search = await readSearch();
    while (search.status === 'queued' || search.status === 'started') {
      if (Date.now() >= deadline) {
        return { result: 'searching' };
      }
      await sleep(pollIntervalMs);
      search = await readSearch();
    }

    if (search.status !== 'completed') {
      // An exception's first line is its type and message; the rest is the stack.
      const reason = search.exception?.split('\n', 1)[0] || search.message;
      throw new Error(
        `The search ${search.status}${reason ? `: ${reason}` : ''}`
      );
    }

    const { data: grabs } = await this.axios.get<ServarrGrab[]>(history.path, {
      params: { ...history.params, eventType: 'grabbed' },
    });
    const queued = Date.parse(search.queued);
    // Sonarr records a grab once for each episode the release holds.
    const titles = [
      ...new Set(
        grabs
          .filter((grab) => Date.parse(grab.date) >= queued)
          .sort((a, b) => Date.parse(a.date) - Date.parse(b.date))
          .map((grab) => grab.sourceTitle)
      ),
    ];

    return titles.length > 0
      ? { result: 'grabbed', titles }
      : { result: 'none' };
  }

  protected async runCommand(
    commandName: string,
    options: Record<string, unknown>
  ): Promise<void> {
    try {
      await this.axios.post(`/command`, {
        name: commandName,
        ...options,
      });
    } catch (e) {
      throw new Error(`[${this.apiName}] Failed to run command: ${e.message}`, {
        cause: e,
      });
    }
  }
}

export default ServarrBase;
