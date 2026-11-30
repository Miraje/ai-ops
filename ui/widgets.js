// Shared UI building blocks used by both tabs.

import { h, fmtInt, clamp } from "./dom.js";

export const STATE_LABEL = {
    running: "Running",
    waiting: "Waiting on you",
    error: "Error",
    stale: "Stalled",
    idle: "Idle",
    closed: "Closed",
    archived: "Archived",
};

export const badge = (text, cls = "", title = "") => h("span", { class: `badge ${cls}`.trim(), title: title || null }, text);

export const dot = (state) => h("span", { class: `dot s-${state}`, "aria-hidden": "true" });

/** Horizontal fill meter; turns amber at `warn` and red at `hot` (auto-compaction starts at 80%). */
export function meter(pct, { warn = 60, hot = 80, label = "" } = {}) {
    const v = clamp(Number.isFinite(pct) ? pct : 0, 0, 100);
    const lvl = v >= hot ? "hot" : v >= warn ? "warn" : "ok";
    return h(
        "span",
        { class: "meter", role: "img", "aria-label": label || `${Math.round(v)}%`, title: label || null },
        h("span", { class: `meter-fill ${lvl}`, style: { width: `${v}%` } }),
    );
}

export function kpi({ label, value, sub = "", tone = "", title = "" }) {
    return h(
        "div",
        { class: `kpi ${tone}`.trim(), title: title || null },
        h("div", { class: "kpi-label" }, label),
        h("div", { class: "kpi-value" }, value),
        sub ? h("div", { class: "kpi-sub" }, sub) : null,
    );
}

export const banner = (kind, ...kids) => h("div", { class: `banner ${kind}`, role: kind === "bad" ? "alert" : "status" }, ...kids);

export const empty = (text) => h("p", { class: "empty" }, text);

export const note = (...kids) => h("p", { class: "note" }, ...kids);

/** Titled section. Pass `onToggle` to make it collapsible; `collapsed` is the current state. */
export function card(id, title, opts, ...body) {
    const { hint = "", actions = null, collapsed = false, onToggle = null, cls = "" } = opts || {};
    const bodyEl = h("div", { class: "card-body", id: `card-${id}` }, ...body);
    bodyEl.hidden = !!collapsed;
    let head;
    if (onToggle) {
        const btn = h(
            "button",
            { type: "button", class: "card-toggle", "aria-expanded": String(!collapsed), "aria-controls": `card-${id}` },
            h("span", { class: "chev", "aria-hidden": "true" }),
            h("h2", null, title),
        );
        btn.addEventListener("click", () => {
            const next = !bodyEl.hidden;
            bodyEl.hidden = next;
            btn.setAttribute("aria-expanded", String(!next));
            onToggle(id, next);
        });
        head = btn;
    } else head = h("h2", null, title);
    return h(
        "section",
        { class: `card ${cls}`.trim(), "data-card": id },
        h("header", { class: "card-head" }, head, hint ? h("span", { class: "hint" }, hint) : null, actions ? h("span", { class: "card-actions" }, actions) : null),
        bodyEl,
    );
}

export function chips(items, active, onPick, label = "") {
    return h(
        "div",
        { class: "chips", role: "group", "aria-label": label || null },
        items.map((it) =>
            h(
                "button",
                { type: "button", class: "chip", "aria-pressed": String(it.id === active), title: it.title || null, onclick: () => onPick(it.id) },
                it.label,
                it.count !== undefined ? h("span", { class: "n" }, fmtInt(it.count)) : null,
            ),
        ),
    );
}

export function searchBox(placeholder, value, onInput) {
    const input = h("input", { type: "search", class: "search", placeholder, value, "aria-label": placeholder, autocomplete: "off", spellcheck: "false" });
    input.addEventListener("input", () => onInput(input.value));
    return input;
}

/**
 * On/off switch. `busy` = a change is in flight; `locked` = shown but unusable, and `title` says why.
 * Both use aria-disabled rather than disabled, so the explanation stays reachable by keyboard and hover.
 * `onChange(next, button)` gets the state being asked for; `key` lets focus follow the switch when rows reorder.
 */
export function toggle({ on, label, onChange, busy = false, locked = false, title = "", key = "" }) {
    const btn = h(
        "button",
        { type: "button", class: busy ? "tgl busy" : "tgl", role: "switch", "aria-checked": String(!!on), "aria-label": label, "aria-disabled": locked || busy ? "true" : null, title: title || null, "data-focus": key || null },
        h("span", { class: "tgl-knob", "aria-hidden": "true" }),
    );
    btn.addEventListener("click", () => {
        if (!locked && !busy) onChange(!on, btn);
    });
    return btn;
}

/** Segmented bar. `segs` = [{ key, label, value, text }]; `marker` = { at: 0..100, label }. */
export function stackBar(segs, { marker = null, cls = "" } = {}) {
    const total = segs.reduce((a, x) => a + Math.max(0, x.value), 0) || 1;
    const aria = segs.map((x) => `${x.label}: ${x.text ?? fmtInt(x.value)}`).join(", ");
    const bar = h(
        "div",
        { class: `stack ${cls}`.trim(), role: "img", "aria-label": aria },
        segs
            .filter((x) => x.value > 0)
            .map((x) => h("span", { class: "seg", "data-k": x.key, style: { width: `${(Math.max(0, x.value) / total) * 100}%` }, title: `${x.label}: ${x.text ?? fmtInt(x.value)}` })),
    );
    if (marker) bar.append(h("span", { class: "marker", style: { left: `${clamp(marker.at, 0, 100)}%` }, title: marker.label }));
    return bar;
}

export function legend(items) {
    return h(
        "ul",
        { class: "legend" },
        items.map((i) => h("li", null, h("span", { class: "swatch", "data-k": i.key }), h("span", { class: "lg-label" }, i.label), i.text ? h("b", null, i.text) : null)),
    );
}

function sortRows(rows, cols, sort) {
    const col = sort && cols.find((c) => c.key === sort.key);
    if (!col) return rows.slice();
    const val = col.value || ((r) => r[col.key]);
    const dir = sort.dir === "asc" ? 1 : -1;
    return rows
        .map((r, i) => [r, i])
        .sort((a, b) => {
            const x = val(a[0]);
            const y = val(b[0]);
            const cmp = typeof x === "string" || typeof y === "string" ? String(x ?? "").localeCompare(String(y ?? "")) : (x ?? 0) - (y ?? 0);
            return cmp * dir || a[1] - b[1];
        })
        .map((p) => p[0]);
}

/**
 * Sortable table. cols: [{ key, label, num?, cls?, title?, value?(row), render?(row), sortable? }].
 * The caller owns `sort` ({ key, dir }) and the "show all" flag, so they survive re-renders.
 */
export function dataTable({ cols, rows, sort, onSort, limit = Infinity, onMore, emptyText = "Nothing to show.", rowProps }) {
    const shown = sortRows(rows, cols, sort).slice(0, limit);
    const head = h(
        "tr",
        null,
        cols.map((c) => {
            const active = sort && sort.key === c.key;
            const content =
                onSort && c.sortable !== false
                    ? h("button", { type: "button", class: "th-btn", onclick: () => onSort(c.key) }, c.label, active ? h("span", { class: "sort-ind", "aria-hidden": "true" }, sort.dir === "asc" ? "▲" : "▼") : null)
                    : c.label;
            return h("th", { scope: "col", class: `${c.num ? "num" : ""} ${c.cls || ""}`.trim(), title: c.title || null, "aria-sort": active ? (sort.dir === "asc" ? "ascending" : "descending") : null }, content);
        }),
    );
    const body = shown.map((row) =>
        h(
            "tr",
            rowProps ? rowProps(row) : null,
            cols.map((c) => h("td", { class: `${c.num ? "num" : ""} ${c.cls || ""}`.trim() }, c.render ? c.render(row) : row[c.key])),
        ),
    );
    return h(
        "div",
        { class: "tbl-wrap" },
        rows.length ? h("div", { class: "scroll-x" }, h("table", { class: "tbl" }, h("thead", null, head), h("tbody", null, body))) : empty(emptyText),
        rows.length > shown.length ? h("button", { type: "button", class: "more", onclick: onMore }, `Show all ${fmtInt(rows.length)}`) : null,
    );
}

/** Next sort state when a header is clicked: same key flips direction, a new key starts descending. */
export function nextSort(sort, key, firstDir = "desc") {
    if (sort && sort.key === key) return { key, dir: sort.dir === "desc" ? "asc" : "desc" };
    return { key, dir: firstDir };
}
