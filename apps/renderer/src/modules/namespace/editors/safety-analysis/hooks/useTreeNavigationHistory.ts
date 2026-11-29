/*
 * Copyright (c) Samir Sarkic and Simon Roth
 *
 * This file is part of RiaCore.
 *
 * RiaCore is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 *
 */
import { useMemo, useState } from 'react';
import { createStore, useStore } from 'zustand';
import { useWorkspaceStore, type NavigationHistorySnapshot } from '../../../../../store/workspaceStore';

export type HistoryEntry = NavigationHistorySnapshot['entries'][number];
type HistoryState = Pick<ReturnType<typeof useWorkspaceStore.getState>, 'navigationHistory' | 'setNavigationHistory'>;
const EMPTY: NavigationHistorySnapshot = { entries: [], cursor: -1 };

function sameLocation(a: HistoryEntry | undefined, b: HistoryEntry) {
  return a?.nodeId === b.nodeId && a.namespace === b.namespace && a.treeKey === b.treeKey;
}

/** All editor trees in a window share history. A selection-only picker owns its own stack. */
export function useTreeNavigationHistory(maxSize: number, selectionOnly: boolean) {
  const [pickerStore] = useState(() => createStore<HistoryState>(set => ({
    navigationHistory: null,
    setNavigationHistory: navigationHistory => set({ navigationHistory }),
  })));
  const store = selectionOnly ? pickerStore : useWorkspaceStore;
  const { entries, cursor } = useStore(store, state => state.navigationHistory ?? EMPTY);

  const actions = useMemo(() => {
    const read = () => store.getState().navigationHistory ?? EMPTY;
    const write = (snapshot: NavigationHistorySnapshot) => store.getState().setNavigationHistory(snapshot);

    function goTo(index: number) {
      const current = read();
      if (index === current.cursor || !current.entries[index]) return null;
      write({ entries: current.entries, cursor: index });
      return current.entries[index];
    }

    return {
      push(entry: HistoryEntry) {
        const current = read();
        if (sameLocation(current.entries[current.cursor], entry)) return;
        // Keep earlier visits when navigating from the middle of the log.
        const lastIndex = current.entries.length - 1;
        if (sameLocation(current.entries[lastIndex], entry)) {
          goTo(lastIndex);
          return;
        }
        const entries = [...current.entries, entry].slice(-maxSize);
        write({ entries, cursor: entries.length - 1 });
      },
      back: () => goTo(read().cursor - 1),
      forward: () => goTo(read().cursor + 1),
      goTo,
      rename(nodeId: number, namespace: string, name: string) {
        const current = read();
        write({ ...current, entries: current.entries.map(entry =>
          entry.nodeId === nodeId && entry.namespace === namespace ? { ...entry, name } : entry) });
      },
      clear: () => write(EMPTY),
    };
  }, [store, maxSize]);

  return { ...actions, entries, cursor, canGoBack: cursor > 0, canGoForward: cursor < entries.length - 1 };
}
