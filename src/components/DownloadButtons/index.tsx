import Spinner from '@app/assets/spinner.svg';
import Button from '@app/components/Common/Button';
import useToasts from '@app/hooks/useToasts';
import defineMessages from '@app/utils/defineMessages';
import { getApiErrorMessage } from '@app/utils/errorHelpers';
import { ArrowDownTrayIcon, SparklesIcon } from '@heroicons/react/24/solid';
import type {
  ArrDownloadRequest,
  ArrDownloadResponse,
  DownloadQuality,
} from '@server/interfaces/api/releaseInterfaces';
import axios from 'axios';
import { useState } from 'react';
import { useIntl } from 'react-intl';

const messages = defineMessages('components.DownloadButtons', {
  downloadRemux: 'Download Remux',
  downloadRemuxHint:
    'Takes only a Blu-ray remux, and waits for one if there is none.',
  downloadBest: 'Download Best',
  downloadBestHint: 'Takes the best release there is now, remux or not.',
  season: 'Season {seasonNumber}:',
  grabbed: '{arr} is downloading <strong>{title}</strong>.',
  grabbedMany: '{arr} is downloading {count} releases.',
  noRemux:
    'There is no Blu-ray remux yet. Seerr searches again every day and downloads one when it appears.',
  noRelease:
    '{arr} found no release it would download. Seerr searches again every day.',
  blocked:
    '{arr} could not check everything, so there may still be a release. An indexer may have reached its daily limit. Seerr searches again every day.',
  searching:
    '{arr} is still searching. It downloads the best release by itself when it finishes.',
  downloading: '{arr} is already downloading this.',
  downloaded: 'This is already downloaded.',
  error: 'Something went wrong while {arr} searched for a release.',
});

interface DownloadButtonsProps {
  mediaId: number;
  mediaType: 'movie' | 'tv';
  is4k?: boolean;
  /** The seasons to download. Required for a show. */
  seasonNumbers?: number[];
  onDownload: () => void;
}

const DownloadButtons = ({
  mediaId,
  mediaType,
  is4k = false,
  seasonNumbers,
  onDownload,
}: DownloadButtonsProps) => {
  const intl = useIntl();
  const { addToast } = useToasts();
  const [searching, setSearching] = useState<DownloadQuality>();
  const arr = mediaType === 'movie' ? 'Radarr' : 'Sonarr';

  const describe = (
    { result, titles = [], reason }: ArrDownloadResponse,
    quality: DownloadQuality
  ): {
    text: React.ReactNode;
    appearance: 'success' | 'info' | 'warning';
  } => {
    switch (result) {
      case 'grabbed':
        return {
          appearance: 'success',
          text:
            titles.length === 1
              ? intl.formatMessage(messages.grabbed, {
                  arr,
                  title: titles[0],
                  strong: (msg: React.ReactNode) => (
                    <strong className="break-all">{msg}</strong>
                  ),
                })
              : intl.formatMessage(messages.grabbedMany, {
                  arr,
                  count: titles.length,
                }),
        };
      case 'none':
        return {
          appearance: 'warning',
          text: intl.formatMessage(
            quality === 'remux' ? messages.noRemux : messages.noRelease,
            { arr }
          ),
        };
      case 'blocked':
        return {
          appearance: 'warning',
          text: (
            <>
              {intl.formatMessage(messages.blocked, { arr })}
              <span className="mt-1 block break-words text-xs text-gray-400">
                {reason}
              </span>
            </>
          ),
        };
      case 'searching':
      case 'downloading':
      case 'downloaded':
        return {
          appearance: 'info',
          text: intl.formatMessage(messages[result], { arr }),
        };
    }
  };

  const downloadOne = async (
    quality: DownloadQuality,
    seasonNumber?: number
  ) => {
    const request: ArrDownloadRequest = { quality, is4k, seasonNumber };
    const season = seasonNumber !== undefined && (
      <strong>{intl.formatMessage(messages.season, { seasonNumber })} </strong>
    );

    try {
      // No timeout: Radarr and Sonarr search their indexers while this is open.
      const response = await axios.post<ArrDownloadResponse>(
        `/api/v1/media/${mediaId}/releases/download`,
        request
      );
      const { text, appearance } = describe(response.data, quality);
      addToast(
        <span>
          {season}
          {text}
        </span>,
        { appearance, autoDismiss: true }
      );
    } catch (e) {
      addToast(
        <span className="break-words">
          {season}
          {getApiErrorMessage(e) ?? intl.formatMessage(messages.error, { arr })}
        </span>,
        { appearance: 'error', autoDismiss: true }
      );
    }
  };

  const download = async (quality: DownloadQuality) => {
    setSearching(quality);
    for (const seasonNumber of seasonNumbers ?? [undefined]) {
      await downloadOne(quality, seasonNumber);
    }
    setSearching(undefined);
    onDownload();
  };

  return (
    <div className="flex w-full flex-wrap gap-2 xl:flex-nowrap">
      <Button
        buttonType="success"
        className="flex-1 px-2"
        title={intl.formatMessage(messages.downloadRemuxHint)}
        disabled={searching !== undefined}
        onClick={() => download('remux')}
      >
        {searching === 'remux' ? <Spinner /> : <ArrowDownTrayIcon />}
        <span>{intl.formatMessage(messages.downloadRemux)}</span>
      </Button>
      <Button
        className="flex-1 px-2"
        title={intl.formatMessage(messages.downloadBestHint)}
        disabled={searching !== undefined}
        onClick={() => download('best')}
      >
        {searching === 'best' ? <Spinner /> : <SparklesIcon />}
        <span>{intl.formatMessage(messages.downloadBest)}</span>
      </Button>
    </div>
  );
};

export default DownloadButtons;
