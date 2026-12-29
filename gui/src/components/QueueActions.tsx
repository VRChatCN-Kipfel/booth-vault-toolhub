import styled from 'styled-components';
import { useTranslation } from 'react-i18next';
import { openUrl, revealItemInDir } from '@tauri-apps/plugin-opener';
import { boothItemUrl, extractBoothId } from '../lib/booth';
import { TextButton } from './ui';

const Wrap = styled.span`
  display: inline-flex;
  gap: var(--bvt-s2);
  flex: none;
`;

export function QueueActions({ id, path }: { id: string; path?: string }) {
  const { t } = useTranslation('common');
  const boothId = extractBoothId(id);
  if (!boothId && !path) return null;
  return (
    <Wrap>
      {boothId && (
        <>
          <TextButton
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void navigator.clipboard.writeText(boothId);
            }}
          >
            {t('actions.copy')}
          </TextButton>
          <TextButton
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              void openUrl(boothItemUrl(boothId));
            }}
          >
            {t('actions.open')}
          </TextButton>
        </>
      )}
      {path && (
        <TextButton
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            void revealItemInDir(path);
          }}
        >
          {t('actions.folder')}
        </TextButton>
      )}
    </Wrap>
  );
}
