// Runs in a world of its own beside the page, so that the site sees only the
// events. The supervisor calls these for the element that the owner has clicked.
const short = (text) => text.trim().slice(0, 200);
// The site can change its list before the owner chooses.
let offered = [];

// What a list or a date field offers, or null for anything else.
globalThis.offer = (element) => {
  // Chrome opens no popup in a tab that is not in front. A click still gives the
  // element the focus, unless the site has a list or a picker of its own.
  const popup = element.matches(":open");
  if (element.matches(":disabled") || !(popup || element.matches(":focus-within"))) return null;
  const { value, min, max, step, type } = element;
  if (element.localName === "input") {
    if (element.readOnly || !/^(?:color|date|datetime-local|month|time|week)$/u.test(type))
      return null;
    const limits = { min: short(min), max: short(max), step: short(step) };
    return { popup, type, value, ...limits, options: [] };
  }
  // The page itself shows these lists.
  if (
    element.multiple ||
    element.size > 1 ||
    getComputedStyle(element).appearance === "base-select"
  )
    return null;
  offered = Array.from(element.options);
  return {
    popup,
    type: "select",
    value: String(element.selectedIndex),
    options: offered
      .map((option, index) => ({
        value: String(index),
        text: short(option.label),
        group: short(option.closest("optgroup")?.label ?? ""),
        off: option.matches(":disabled"),
        hidden: getComputedStyle(option).display === "none",
      }))
      .filter(({ hidden }) => !hidden)
      .slice(0, 5000),
  };
};

globalThis.choose = (element, value) => {
  if (element.matches(":disabled")) return;
  if (element.localName === "input") {
    const before = element.value;
    element.value = value;
    if (element.value === before) return;
  } else {
    const option = offered[value];
    if (!option || !element.contains(option) || option.matches(":disabled") || option.selected)
      return;
    option.selected = true;
  }
  element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  element.dispatchEvent(new Event("change", { bubbles: true }));
};
