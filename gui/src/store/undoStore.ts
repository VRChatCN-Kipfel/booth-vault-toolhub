import { create } from 'zustand';
interface UndoState {
  id: number;
  message: string;
  undo: () => void | Promise<void>;
}

let nextId = 1;

export const useUndoStore = create<UndoState | null>(() => null);

export function showUndo(message: string, undo: () => void | Promise<void>) {
  useUndoStore.setState({ id: nextId++, message, undo });
}
