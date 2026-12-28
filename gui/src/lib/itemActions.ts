import { openPath, revealItemInDir } from '@tauri-apps/plugin-opener';
import { useAppConfigStore } from '../store/appConfigStore';
import { itemAbsPath, type EffectiveItem } from '../store/vaultStore';
import { useUiStore } from '../store/uiStore';

export async function openItemFolder(item: EffectiveItem): Promise<void> {
  const { boothRoot, defaultBoothRoot } = useAppConfigStore.getState();
  const root = boothRoot || defaultBoothRoot;
  const target = itemAbsPath(root, item);
  if (!target) {
    useUiStore.getState().setStatus('未配置归档根目录，无法打开目录');
    return;
  }
  try {
    await revealItemInDir(target);
  } catch {
    try {
      await openPath(target);
    } catch (error) {
      useUiStore.getState().setStatus(`打开目录失败：${String(error)}`);
    }
  }
}
