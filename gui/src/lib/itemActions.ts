import { openPath, revealItemInDir } from '@tauri-apps/plugin-opener';
import i18n from '../i18n';
import { useAppConfigStore } from '../store/appConfigStore';
import { itemAbsPath, type EffectiveItem } from '../store/vaultStore';
import { useUiStore } from '../store/uiStore';

export async function openItemFolder(item: EffectiveItem): Promise<void> {
  const { boothRoot, defaultBoothRoot } = useAppConfigStore.getState();
  const root = boothRoot || defaultBoothRoot;
  const target = itemAbsPath(root, item);
  if (!target) {
    useUiStore.getState().setStatus(i18n.t('tasks:repair.noRootForOpen'));
    return;
  }
  try {
    await revealItemInDir(target);
  } catch {
    try {
      await openPath(target);
    } catch (error) {
      useUiStore.getState().setStatus(i18n.t('tasks:repair.openFolderFailed', { error: String(error) }));
    }
  }
}
