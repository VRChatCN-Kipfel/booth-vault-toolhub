/**
 * 背景花纹：浓淡滑条 + 换图。
 *
 * 换图走 <input type="file"> + FileReader 存 data URL：webview 直接引用本地路径
 * 需要开 asset 协议并配作用域，为一张装饰图不值当；data URL 还顺带跟着设置一起持久化。
 */

import { useRef, type ChangeEvent } from 'react';
import { useTranslation } from 'react-i18next';
import styled from 'styled-components';
import { MOTIF_DEFAULT, MOTIF_MAX, useThemeStore } from '../store/themeStore';
import { Muted, PanelLabel, RangeInput, Row, SecondaryButton, TextButton } from './ui';
import { error } from './Dialog';

/** data URL 要整个塞进 settings.json，超过这个大小写盘和启动都开始肉眼可见地卡。 */
const MAX_BYTES = 3 * 1024 * 1024;

const Wrap = styled.div`
  display: flex;
  flex-direction: column;
  gap: var(--bvt-s2);
`;

const Slider = styled.div`
  width: 320px;
  max-width: 100%;
`;

const Value = styled.span`
  flex: none;
  color: var(--bvt-accent);
  font-size: var(--bvt-fz-md);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
`;

const Hidden = styled.input`
  display: none;
`;

export function MotifSetting() {
  const { t } = useTranslation(['settings']);
  const { motifOpacity, motifImage, setMotifOpacity, setMotifImage } = useThemeStore();
  const fileRef = useRef<HTMLInputElement>(null);

  function onPick(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // 同一张图连选两次也要能触发 change。
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      void error(t('settings:appearance.motifErrTitle'), t('settings:appearance.motifErrType'));
      return;
    }
    if (file.size > MAX_BYTES) {
      void error(
        t('settings:appearance.motifErrSizeTitle'),
        t('settings:appearance.motifErrSize', { maxMb: MAX_BYTES / 1024 / 1024 }),
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = () => setMotifImage(String(reader.result));
    reader.onerror = () => void error(t('settings:appearance.motifErrTitle'), t('settings:appearance.motifErrRead'));
    reader.readAsDataURL(file);
  }

  return (
    <Wrap>
      <PanelLabel extra={<Value>{Math.round(motifOpacity * 100)}%</Value>}>
        {t('settings:appearance.motifTitle')}
      </PanelLabel>
      <Muted>{t('settings:appearance.motifHint')}</Muted>
      <Slider>
        <RangeInput
          min={0}
          max={Math.round(MOTIF_MAX * 100)}
          step={1}
          value={Math.round(motifOpacity * 100)}
          aria-label={t('settings:appearance.motifAriaLabel')}
          onChange={(e) => setMotifOpacity(Number(e.target.value) / 100)}
        />
      </Slider>
      <Row>
        <SecondaryButton onClick={() => fileRef.current?.click()}>
          {t('settings:appearance.motifChange')}
        </SecondaryButton>
        {motifImage && (
          <TextButton onClick={() => setMotifImage(null)}>
            {t('settings:appearance.motifResetImage')}
          </TextButton>
        )}
        <Muted>
          {motifImage
            ? t('settings:appearance.motifCustomActive')
            : t('settings:appearance.motifDefaultActive')}
        </Muted>
        {motifOpacity !== MOTIF_DEFAULT && (
          <TextButton onClick={() => setMotifOpacity(MOTIF_DEFAULT)}>
            {t('settings:appearance.motifResetOpacity')}
          </TextButton>
        )}
      </Row>
      <Hidden ref={fileRef} type="file" accept="image/*" onChange={onPick} />
    </Wrap>
  );
}
