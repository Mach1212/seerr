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

export interface QueueItem {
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

/** What Seerr reads of a problem Radarr's or Sonarr's health check reports. */
interface ServarrHealth {
  source: string;
  message: string;
}

/** What Seerr reads of a line in Radarr's or Sonarr's log. */
interface ServarrLogLine {
  time: string;
  logger: string;
  message: string;
}

/** A health check also asks servers on the internet, which can hang. */
const HEALTH_CHECK_TIMEOUT_MS = 15000;

/** The health checks that name the indexers it stopped asking for a while. */
const BLOCKED_INDEXER_CHECKS = [
  'IndexerStatusCheck',
  'IndexerLongTermStatusCheck',
];

/** Where the history keeps the grabs of one title. */
interface GrabHistory {
  path: string;
  params: Record<string, number>;
}

/** What Seerr reads of a grab in Radarr's or Sonarr's history. */
export interface ServarrGrab {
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
  public getDownloading = async (): Promise<(QueueItem & QueueItemAppendT)[]> =>
    (await this.axios.get<(QueueItem & QueueItemAppendT)[]>('/queue/details'))
      .data;

  /** Deletes a download, and has it never grab that release again. */
  public rejectDownload = async (queueId: number): Promise<void> => {
    await this.axios.delete(`/queue/${queueId}`, {
      params: { removeFromClient: true, blocklist: true, skipRedownload: true },
    });
  };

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

  /** Runs a command to its end, or returns undefined when it takes too long. */
  private async runToEnd(
    command: { name: string } & Record<string, unknown>,
    {
      pollIntervalMs = COMMAND_POLL_INTERVAL_MS,
      timeoutMs = RELEASE_REQUEST_TIMEOUT_MS,
    }: AutomaticSearchWait
  ): Promise<ServarrCommand | undefined> {
    const deadline = Date.now() + timeoutMs;
    const {
      data: { id },
    } = await this.axios.post<ServarrCommand>('/command', command);
    const read = async () =>
      (await this.axios.get<ServarrCommand>(`/command/${id}`)).data;

    let state = await read();
    while (state.status === 'queued' || state.status === 'started') {
      if (Date.now() >= deadline) {
        return undefined;
      }
      await sleep(pollIntervalMs);
      state = await read();
    }
    return state;
  }

  protected async readGrabs({
    path,
    params,
  }: GrabHistory): Promise<ServarrGrab[]> {
    const response = await this.axios.get<ServarrGrab[]>(path, {
      params: { ...params, eventType: 'grabbed' },
    });
    return response.data;
  }

  /**
   * What it says about the indexers it stopped asking for a while, as when an
   * account's downloads for the day are used up. Undefined when it asks them all.
   */
  public async findBlockedIndexers({
    pollIntervalMs,
  }: AutomaticSearchWait = {}): Promise<string | undefined> {
    await this.runToEnd(
      { name: 'CheckHealth' },
      { pollIntervalMs, timeoutMs: HEALTH_CHECK_TIMEOUT_MS }
    );
    const { data: problems } = await this.axios.get<ServarrHealth[]>('/health');
    return problems.find(({ source }) =>
      BLOCKED_INDEXER_CHECKS.includes(source)
    )?.message;
  }

  /**
   * Why a search that grabbed nothing does not show that there is no release:
   * an indexer it could not ask, or one that would not hand over a release it
   * found.
   */
  private async findBlock(
    since: number,
    wait: AutomaticSearchWait
  ): Promise<string | undefined> {
    const blocked = await this.findBlockedIndexers(wait);
    if (blocked) {
      return blocked;
    }

    const { data: log } = await this.axios.get<{ records: ServarrLogLine[] }>(
      '/log',
      {
        params: {
          level: 'warn',
          pageSize: 50,
          sortKey: 'time',
          sortDirection: 'descending',
        },
      }
    );
    return log.records.find(
      ({ logger, time }) =>
        logger === 'ProcessDownloadDecisions' && Date.parse(time) >= since
    )?.message;
  }

  /**
   * Runs one of Radarr's or Sonarr's automatic searches, the kind they run by
   * themselves after a failed download: they grab the best releases they would
   * accept. Waits for the search as long as for an interactive search, then
   * reads what it grabbed from the title's history.
   */
  protected async automaticSearch(
    command: { name: string } & Record<string, unknown>,
    history: GrabHistory,
    wait: AutomaticSearchWait = {}
  ): Promise<ArrDownloadResponse> {
    const search = await this.runToEnd(command, wait);
    if (!search) {
      return { result: 'searching' };
    }
    if (search.status !== 'completed') {
      // An exception's first line is its type and message; the rest is the stack.
      const reason = search.exception?.split('\n', 1)[0] || search.message;
      throw new Error(
        `The search ${search.status}${reason ? `: ${reason}` : ''}`
      );
    }

    const grabs = await this.readGrabs(history);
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

    if (titles.length > 0) {
      return { result: 'grabbed', titles };
    }
    const reason = await this.findBlock(queued, wait);
    return reason ? { result: 'blocked', reason } : { result: 'none' };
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
