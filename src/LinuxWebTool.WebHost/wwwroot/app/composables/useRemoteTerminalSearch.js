import { ref } from 'vue';
import {
  findTerminalMatches,
  stepMatchIndex,
  revealTerminalMatch,
  clearTerminalSearchSelection,
  searchTerminalBuffer,
} from '../utils/terminalSearch.js';

/** 远程终端内搜索状态机：仅扫描 xterm buffer，不向 WS 发送任何字节。 */
export function useRemoteTerminalSearch(getTerminal) {
  const open = ref(false);
  const query = ref('');
  const caseSensitive = ref(false);
  const matches = ref([]);
  const activeIndex = ref(-1);

  function recompute(selectFirst = false) {
    const term = getTerminal();
    const q = query.value.trim();
    if (!term || !q) {
      matches.value = [];
      activeIndex.value = -1;
      return;
    }
    matches.value = searchTerminalBuffer(term, q, { caseSensitive: caseSensitive.value });
    if (matches.value.length === 0) {
      activeIndex.value = -1;
      return;
    }
    if (selectFirst || activeIndex.value < 0 || activeIndex.value >= matches.value.length) {
      activeIndex.value = 0;
    }
    revealTerminalMatch(term, matches.value[activeIndex.value]);
  }

  function openSearch(initialQuery = '') {
    open.value = true;
    if (initialQuery) query.value = initialQuery;
    recompute(true);
  }

  function closeSearch() {
    open.value = false;
    query.value = '';
    matches.value = [];
    activeIndex.value = -1;
    clearTerminalSearchSelection(getTerminal());
  }

  function setQuery(value) {
    query.value = value;
    activeIndex.value = -1;
    recompute(true);
  }

  function setCaseSensitive(value) {
    caseSensitive.value = Boolean(value);
    recompute(true);
  }

  function step(backward = false) {
    const term = getTerminal();
    if (!term || matches.value.length === 0) return;
    activeIndex.value = stepMatchIndex(activeIndex.value, matches.value.length, backward);
    revealTerminalMatch(term, matches.value[activeIndex.value]);
  }

  function reset() {
    open.value = false;
    query.value = '';
    matches.value = [];
    activeIndex.value = -1;
  }

  return {
    searchOpen: open,
    searchQuery: query,
    searchCaseSensitive: caseSensitive,
    searchMatches: matches,
    searchActiveIndex: activeIndex,
    openSearch,
    closeSearch,
    setQuery,
    setCaseSensitive,
    step,
    reset,
    findTerminalMatches,
  };
}
