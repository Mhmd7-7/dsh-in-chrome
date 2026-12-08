// The quick pickers filter the catalog already in the panel.
function searchText(value) {
  return value.normalize("NFKD").replace(/[\p{M}\u0640]/gu, "").toLowerCase();
}

export function pickerMatches(query) {
  const terms = searchText(query).trim().split(/\s+/).filter(Boolean);
  return (...fields) => {
    if (!terms.length) return true;
    const text = searchText(fields.filter(Boolean).join(" "));
    return terms.every(term => text.includes(term));
  };
}

export function replacePickerItems(list, items, key, search) {
  const previous = [...list.children];
  if (previous.length === items.length && previous.every((node, i) => node.isEqualNode?.(items[i]))) return;
  const focused = previous.includes(document.activeElement) ? document.activeElement.getAttribute(key) : null;
  const scroll = list.scrollTop;
  list.replaceChildren(...items);
  if (focused != null) {
    const replacement = items.find(item => !item.disabled && item.getAttribute(key) === focused);
    (replacement ?? search).focus({ preventScroll: true });
  }
  list.scrollTop = scroll;
}

export function wirePickerSearch(search, list, render) {
  search.addEventListener("input", () => {
    render();
    list.scrollTop = 0;
  });
  function navigate(event) {
    if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const fromSearch = event.target === search;
    if (!["ArrowDown", "ArrowUp"].includes(event.key) && !(fromSearch && event.key === "Enter" && search.value.trim())) return;
    const options = [...list.children].filter(item => item.getAttribute("role") === "option" && !item.disabled);
    if (!options.length) return;
    event.preventDefault();
    if (event.key === "Enter") {
      if (!event.repeat) options[0].click();
      return;
    }
    const index = options.indexOf(event.target);
    const down = event.key === "ArrowDown";
    const next = index < 0 ? (down ? 0 : options.length - 1) : Math.max(0, Math.min(options.length - 1, index + (down ? 1 : -1)));
    options[next].focus();
  }
  search.addEventListener("keydown", navigate);
  list.addEventListener("keydown", navigate);
}
