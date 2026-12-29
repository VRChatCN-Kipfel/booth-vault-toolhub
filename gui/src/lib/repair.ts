import i18n from '../i18n';
import { useAppConfigStore } from '../store/appConfigStore';
import { itemAbsPath, type EffectiveItem } from '../store/vaultStore';
import { runTask } from './task';
import { useUiStore } from '../store/uiStore';

let repairQueue: Promise<void> = Promise.resolve();

export function repairItems(items: EffectiveItem[]): Promise<void> {
  repairQueue = repairQueue.then(async () => {
    const { boothRoot, defaultBoothRoot } = useAppConfigStore.getState();
    const root = boothRoot || defaultBoothRoot;
    if (!root) {
      useUiStore.getState().setStatus(i18n.t('tasks:repair.noRootForRepair'));
      return;
    }
    const seen = new Set<string>();
    const dirs = items.flatMap((item) => {
      const id = item.meta.item_id;
      if (seen.has(id)) return [];
      seen.add(id);
      return [itemAbsPath(root, item)];
    });
    if (dirs.length === 0) return;
    try {
      await runTask('repair_icons', { dirs }, {
        kind: 'audit_fix',
        label: i18n.t('tasks:repair.repairLabel', { count: dirs.length }),
      });
    } catch (error) {
      useUiStore.getState().setStatus(i18n.t('tasks:repair.repairFailed', { error: String(error) }));
    }
  });
  return repairQueue;
}
