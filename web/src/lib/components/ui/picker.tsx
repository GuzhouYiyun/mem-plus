import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Search } from "lucide-react";
import { cn } from "$lib/utils";

/**
 * A listbox the page draws itself.
 *
 * This exists because a native `<select>` cannot be styled where it matters: the
 * **popup** is rendered by the operating system, with the system font and system
 * colours, and no stylesheet reaches it. A closed control can be made to match the
 * page; the list you actually read cannot. So every dropdown in the config form
 * uses this instead -- the short enumerations (three of them) and the 58-model
 * picker alike, so they look like one control rather than two.
 *
 * What the native one gave us for free, and what this has to earn:
 *   - the popup looks like the rest of the page (the original complaint)
 *   - a filter box, because the model list is long and nothing else lets you type
 *   - arrow keys / Enter / Escape / Tab, and `role="listbox"` so a screen reader
 *     announces the selection instead of "combo box"
 */

export type PickerOption = {
  value: string;
  label: string;
  /**
   * A translation of `label`, shown right after it in muted text.
   *
   * The identifier stays the primary text on purpose. It is what goes in the
   * config file and what the plugin's reader matches on, so it is what you want
   * in front of you; the Chinese is there to say what it means. Brightening the
   * translation instead made `自动` the headline while `discrete` -- which has no
   * translation -- was itself the headline, so the rows did not even agree on
   * which part was important.
   */
  sublabel?: string;
  /**
   * Right-aligned secondary text, e.g. the `provider/model` behind a name.
   *
   * Capped at a share of the row and allowed to truncate. It was `shrink-0`
   * before, which meant it could never give ground: with a long display name on
   * the left and `provider/model` on the right, the label collapsed to `a…` and
   * the secondary text kept its full width. The label is what you are choosing
   * between, so it is the one that gets the room.
   */
  hint?: string;
  disabled?: boolean;
  /** Heading this option sits under. Options are grouped by it, in first-seen order. */
  group?: string;
};

type Props = {
  id?: string;
  ariaLabelledBy?: string;
  value: string;
  options: readonly PickerOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Show a filter box. Worth it past about six options. */
  searchable?: boolean;
  /**
   * Offer an empty value as a real choice (the "follow the default" entry): the
   * row appears in the list AND the closed control shows it while the value is
   * empty. The reset button beside the field is the other way back to a field's
   * default, so a field that does not want the pseudo-row passes `emptyDisplay`
   * below instead.
   */
  emptyLabel?: string;
  /**
   * What the closed control shows when the value is empty, WITHOUT adding a row
   * to the list: the default is reachable through the reset button, not through
   * a list entry that reads like a file you could serve. A non-empty value that
   * matches no option still shows the raw value -- an honest answer.
   */
  emptyDisplay?: string;
  /** What the closed control shows when nothing matches / no value is set. */
  placeholder?: string;
  /** Shown when the filter matches nothing. */
  emptyResult?: string;
  className?: string;
};

export function Picker({
  id,
  ariaLabelledBy,
  value,
  options,
  onChange,
  disabled,
  searchable = false,
  emptyLabel,
  emptyDisplay,
  placeholder,
  emptyResult,
  className,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const searchId = useId();

  // The empty entry is a real choice, so it takes part in filtering and movement.
  const entries = useMemo(
    () => (emptyLabel === undefined ? [...options] : [{ value: "", label: emptyLabel }, ...options]),
    [options, emptyLabel]
  );

  const needle = query.trim().toLowerCase();
  const matches = useMemo(
    () =>
      needle.length === 0
        ? entries
        : entries.filter(
            (o) => o.label.toLowerCase().includes(needle) || (o.hint ?? "").toLowerCase().includes(needle)
          ),
    [entries, needle]
  );

  // Grouped only while browsing; with a filter you are after one string, and the
  // headings would just be noise between you and it.
  const groups = useMemo(() => {
    if (needle.length > 0) return [{ group: undefined as string | undefined, options: matches }];
    const order: string[] = [];
    const byGroup = new Map<string, PickerOption[]>();
    for (const option of matches) {
      const key = option.group ?? "";
      if (!byGroup.has(key)) {
        byGroup.set(key, []);
        order.push(key);
      }
      (byGroup.get(key) as PickerOption[]).push(option);
    }
    return order.map((group) => ({ group: group || undefined, options: byGroup.get(group) as PickerOption[] }));
  }, [matches, needle]);
  // Providers may be interleaved in the API response. Keyboard navigation must
  // follow the grouped rows the user sees, including after clearing a filter.
  const rows = useMemo(() => groups.flatMap(group => group.options), [groups]);

  const selected = entries.find((o) => o.value === value);
  const selectedKnown = selected !== undefined;

  // The settings pane scrolls independently. Keep the list outside its clipping
  // bounds and let the longest option size it, even for a two-character trigger.
  useLayoutEffect(() => {
    const trigger = button.current;
    const panel = popup.current;
    const box = list.current;
    if (!open || !trigger || !panel || !box) return;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const { clientWidth, clientHeight } = document.documentElement;
      const margin = 8, gap = 4;
      const above = rect.top - gap;
      const below = rect.bottom + gap;
      panel.style.minWidth = `${Math.min(rect.width, clientWidth - 2 * margin)}px`;
      panel.style.maxWidth = `${clientWidth - 2 * margin}px`;
      const left = Math.min(rect.left, clientWidth - margin - panel.offsetWidth);
      panel.style.left = `${Math.max(margin, left)}px`;
      const chromeHeight = panel.offsetHeight - box.offsetHeight;
      const limit = 21 * parseFloat(getComputedStyle(document.documentElement).fontSize);
      const preferredHeight = Math.min(box.scrollHeight, limit);
      const flip = below + chromeHeight + preferredHeight > clientHeight - margin && above > clientHeight - below;
      const available = (flip ? above : clientHeight - below) - margin - chromeHeight;
      box.style.maxHeight = `${Math.max(0, Math.min(limit, available))}px`;
      const top = flip ? above - panel.offsetHeight : below;
      panel.style.top = `${Math.max(margin, Math.min(top, clientHeight - margin - panel.offsetHeight))}px`;
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(trigger);
    observer.observe(panel);
    const visibility = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting && trigger.isConnected) {
        if (panel.contains(document.activeElement)) trigger.focus({ preventScroll: true });
        setOpen(false);
      }
    });
    visibility.observe(trigger);
    window.addEventListener("resize", place);
    const onScroll = (e: Event) => { if (e.target !== box) place(); };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      visibility.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, groups]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  // A fast Enter after filtering must use the new matches on the very next keydown.
  useLayoutEffect(() => {
    if (!open) {
      setQuery("");
      return;
    }
    // Start on the current value, so Enter without moving re-picks it rather than
    // jumping to the top of the list.
    const index = needle ? -1 : rows.findIndex((o) => o.value === value && !o.disabled);
    setActive(index >= 0 ? index : rows.findIndex(o => !o.disabled));
  }, [open, needle, rows, value]);

  useEffect(() => {
    if (!open) return;
    const box = list.current;
    const item = box?.querySelector<HTMLElement>('[data-active="true"]');
    if (!box || !item) return;
    const bounds = box.getBoundingClientRect();
    const row = item.getBoundingClientRect();
    if (row.top < bounds.top) box.scrollTop += row.top - bounds.top;
    else if (row.bottom > bounds.bottom) box.scrollTop += row.bottom - bounds.bottom;
  }, [active, open, groups]);

  function move(step: number) {
    for (let i = 1; i <= rows.length; i++) {
      const index = (Math.max(active, 0) + step * i + rows.length) % rows.length;
      if (!rows[index].disabled) return setActive(index);
    }
  }

  function pick(option: PickerOption) {
    onChange(option.value);
    setOpen(false);
    button.current?.focus();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || disabled) return;
    if (!open) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        setOpen(true);
      }
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      move(event.key === "ArrowDown" ? 1 : -1);
    } else if (event.key === "Enter" || (event.key === " " && event.target === button.current)) {
      event.preventDefault();
      const option = rows[active];
      if (option && !option.disabled) pick(option);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setOpen(false);
      button.current?.focus();
    }
  }

  const activeId = open && active >= 0 ? `${searchId}-row-${active}` : undefined;

  return (
    <div className={cn("relative min-w-0", className)} ref={root} onKeyDown={onKeyDown}>
      <button
        id={id}
        aria-labelledby={ariaLabelledBy}
        ref={button}
        type="button"
        role="combobox"
        aria-expanded={open}
        aria-activedescendant={searchable ? undefined : activeId}
        aria-controls={open ? `${searchId}-list` : undefined}
        disabled={disabled}
        onClick={() => setOpen((previous) => !previous)}
        className={cn(
          "border-input dark:bg-input/30 focus-visible:border-ring focus-visible:ring-ring/30 flex min-h-8 w-full items-center gap-2 rounded-lg border bg-transparent px-2.5 py-1.5 text-start text-sm shadow-xs transition-[color,box-shadow] outline-none disabled:cursor-not-allowed disabled:opacity-50 focus-visible:ring-3",
          open && "border-ring ring-ring/30 ring-3"
        )}
      >
        <span className={cn("min-w-0 flex-auto whitespace-normal [overflow-wrap:anywhere]", !selectedKnown && "text-muted-foreground")}>
          {selectedKnown ? selected?.label : (value ? value : (emptyDisplay ?? placeholder ?? "—"))}
          {selectedKnown && selected?.sublabel ? (
            <span className="ms-1.5 text-muted-foreground">{selected.sublabel}</span>
          ) : null}
        </span>
        {selectedKnown && selected?.hint ? (
          <span className="min-w-0 max-w-[45%] whitespace-normal [overflow-wrap:anywhere] text-sm text-muted-foreground">{selected.hint}</span>
        ) : null}
        <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div ref={popup} className="fixed z-50 w-max overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-lg [overflow-wrap:anywhere]">
          {searchable ? (
            <div className="flex items-center gap-2 border-b border-border px-2.5 py-1.5">
              <Search className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                id={searchId}
                role="combobox"
                aria-expanded="true"
                aria-controls={`${searchId}-list`}
                aria-activedescendant={activeId}
                aria-label={placeholder ?? "筛选选项"}
                spellCheck={false}
                autoCapitalize="none"
                autoFocus
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={placeholder}
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
            </div>
          ) : null}

          <div ref={list} id={`${searchId}-list`} role="listbox" aria-labelledby={id} className="overflow-y-auto py-1">
            {matches.length === 0 ? (
              <p className="px-2.5 py-3 text-sm text-muted-foreground">{emptyResult ?? placeholder}</p>
            ) : (
              groups.map((group) => (
                <div key={group.group ?? "*"}>
                  {group.group ? (
                    <div className="px-2.5 pt-2 pb-1 text-sm text-muted-foreground">{group.group}</div>
                  ) : null}
                  {group.options.map((option) => {
                    const index = rows.indexOf(option);
                    const isActive = index === active;
                    const isSelected = option.value === value;
                    return (
                      <button
                        key={option.value || "(empty)"}
                        id={`${searchId}-row-${index}`}
                        tabIndex={-1}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        aria-disabled={option.disabled || undefined}
                        data-active={isActive ? "true" : undefined}
                        onMouseEnter={() => { if (!option.disabled) setActive(index); }}
                        onMouseDown={event => event.preventDefault()}
                        onClick={() => (option.disabled ? undefined : pick(option))}
                        className={cn(
                          "flex w-full items-center gap-2 px-2.5 py-2 text-start text-sm",
                          // Two different rows get two different marks. The selected
                          // one is stronger, and the active one is only the hover /
                          // keyboard cursor -- with the tick gone they would
                          // otherwise both be a faint wash and the current value
                          // would be invisible until you moved the mouse.
                          isSelected && "bg-accent text-accent-foreground",
                          isActive && !isSelected && !option.disabled && "bg-muted",
                          option.disabled && "cursor-not-allowed text-muted-foreground opacity-60"
                        )}
                      >
                        <span className="min-w-0 flex-auto whitespace-normal">
                          {option.label}
                          {option.sublabel ? (
                            <span className="ms-1.5 text-muted-foreground">{option.sublabel}</span>
                          ) : null}
                        </span>
                        {option.hint ? (
                          <span className="min-w-0 max-w-[45%] whitespace-normal text-sm text-muted-foreground">{option.hint}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
