// Cleaning up: tick skills, MCP servers and instruction files, review exactly what would change, then move them to a bin
// (restore them, or delete them for good, from there). Nothing changes without a plan that was just confirmed.
// The extension owns every rule about what may be removed; this file asks, shows the answer and relays the choice.

import { h, fill, plural, fmtInt, timeEl, captureFocus, restoreFocus } from "./dom.js";
import { badge, banner, empty, note, dataTable, nextSort } from "./widgets.js";

const WHAT = { skill: "skill", mcp: "MCP server", instruction: "instruction file", unknown: "item" };
const ORDER = ["skill", "mcp", "instruction"];

/** Sizes of files on disk: 512 B, 1.5 KB, 12 MB. */
export function fmtSize(n) {
    if (!Number.isFinite(n) || n < 0) return "–";
    if (n < 1024) return `${Math.round(n)} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024;
        i++;
    }
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, "")} ${units[i]}`;
}

const sizeText = (bytes, files) => [bytes > 0 ? fmtSize(bytes) : "", files > 0 ? plural(files, "file") : ""].filter(Boolean).join(" · ");

/** The extension answers with a status code and a message that is meant to be shown as is; anything else is a failure to talk to it. */
function explain(e) {
    if (e && Number.isFinite(e.status) && e.message) return e.message;
    if (e && e.name === "TimeoutError") return "The extension took too long to answer.";
    if (e instanceof TypeError) return "Could not reach the extension.";
    return (e && e.message) || "Something went wrong.";
}

/** A tiny repaint-on-demand block, like the one the tab uses: sorting the bin must not rebuild the whole page. */
function region(build) {
    const el = h("div", { class: "region" });
    const paint = () => {
        const saved = captureFocus(el);
        fill(el, build(paint));
        restoreFocus(document, saved);
    };
    paint();
    return { el, paint };
}

/* ---------- what can be picked ---------- */

// How each kind of row names itself: `id` is what the extension needs to find it again (a skill's `rid` is opaque).
const SPEC = {
    skill: (r) => ({ id: r.rid, name: r.name, removable: r.removable, why: r.why, gone: r.gone }),
    instruction: (r) => ({ id: r.id, name: r.name, removable: r.removable, why: r.why, gone: r.gone }),
    mcp: (g) => ({ id: g.name, name: g.name, removable: g.removable, why: g.why, gone: g.gone }),
};
const ROWS = {
    skill: (d) => (d.skills && Array.isArray(d.skills.rows) ? d.skills.rows : []),
    instruction: (d) => (d.customize && Array.isArray(d.customize.instructions) ? d.customize.instructions : []),
    mcp: (d) => ((d.tools && d.tools.groups) || []).filter((g) => g.kind === "mcp" && g.listed),
};

const sel = new Map(); // "kind:id" -> { kind, id, name }
const keyOf = (kind, id) => `${kind}:${id}`;
// A row that is already gone from disk has nothing left to remove; one without `removable` comes from a report that predates cleaning up.
const pickable = (s) => !!s.id && !!s.removable && !s.gone;

export const canRemove = (data) => !!(data && data.cleanup && data.cleanup.canRemove);

/** Forgets selections whose row has gone, can no longer be removed or is not offered any more. Runs before every repaint. */
export function prune(data) {
    if (!sel.size) return;
    if (!canRemove(data)) {
        sel.clear();
        return;
    }
    const live = new Set();
    for (const kind of ORDER) {
        for (const row of ROWS[kind](data)) {
            const s = SPEC[kind](row);
            if (pickable(s)) live.add(keyOf(kind, s.id));
        }
    }
    for (const key of [...sel.keys()]) if (!live.has(key)) sel.delete(key);
}

function setPicked(ui, items, on, anchor) {
    const was = sel.size;
    for (const { kind, id, name } of items) {
        if (on) sel.set(keyOf(kind, id), { kind, id, name });
        else sel.delete(keyOf(kind, id));
    }
    // The page is rebuilt; holding the box keeps it where it was clicked, like a switch.
    ui.hold(anchor);
    ui.rerender();
    ui.release(anchor);
    // The bar that appears is the last thing on the page, so the first selection says where Remove… is.
    ui.announce(!sel.size ? "Nothing selected." : was ? `${fmtInt(sel.size)} selected.` : `${fmtInt(sel.size)} selected. Remove… is at the end of the page.`);
}

function pickBox(ui, kind, row) {
    const s = SPEC[kind](row);
    if (s.gone) return null;
    const label = `Select ${WHAT[kind]} ${s.name}`;
    const key = keyOf(kind, s.id);
    if (!pickable(s)) {
        const why = s.why || "This can't be removed from here";
        // Stays reachable by keyboard so the reason can be read; it just never changes.
        const off = h("input", { type: "checkbox", class: "pick", "aria-disabled": "true", title: why, "aria-label": `${label} (can't be removed: ${why})` });
        off.addEventListener("click", (e) => e.preventDefault());
        return off;
    }
    const box = h("input", { type: "checkbox", class: "pick", "aria-label": label, "data-focus": `pick:${key}` });
    box.checked = sel.has(key);
    box.addEventListener("change", () => setPicked(ui, [{ kind, id: s.id, name: s.name }], box.checked, `pick:${key}`));
    return box;
}

/**
 * The first column of a table: a box per row and, in the header, one that picks every removable row of `rows`
 * (the rows the table is showing, which is why it takes them). `expand` shows rows the table was hiding, so
 * nothing picked stays out of sight. Null when this view cannot remove anything.
 */
export function pickColumn(data, ui, kind, rows = ROWS[kind](data), expand = null) {
    if (!canRemove(data)) return null;
    const items = rows.map(SPEC[kind]).filter(pickable).map((s) => ({ kind, id: s.id, name: s.name }));
    const n = items.filter((it) => sel.has(keyOf(kind, it.id))).length;
    const key = `pick-all:${kind}`;
    const head = h("input", {
        type: "checkbox",
        class: "pick",
        "aria-label": `Select every ${WHAT[kind]} that can be removed`,
        title: items.length ? "Select everything here that can be removed" : "Nothing here can be removed",
        "data-focus": key,
    });
    head.checked = items.length > 0 && n === items.length;
    head.indeterminate = n > 0 && n < items.length;
    if (!items.length) head.disabled = true;
    head.addEventListener("change", () => {
        if (head.checked && expand) expand();
        setPicked(ui, items, head.checked, key);
    });
    return { key: "pick", label: head, cls: "sw-col", sortable: false, render: (r) => pickBox(ui, kind, r) };
}

const GONE_TIP = {
    mcp: "Already removed from your MCP settings. This session stays connected to it until the session restarts; switch it off here to stop using it now.",
    skill: "Already removed from disk. This session still lists it until Copilot reloads it or the session restarts.",
    instruction: "Already removed from disk. This session still lists it until Copilot reloads it or the session restarts.",
};

/** For a row that was removed outside this dashboard but is still listed by the running session. */
export const goneBadge = (kind) => badge(kind === "mcp" ? "removed from settings" : "removed from disk", "dim", GONE_TIP[kind] || GONE_TIP.skill);

/** The bar that follows the page while anything is ticked. */
export function selectionBar(data, ui) {
    if (!canRemove(data) || !sel.size) return null;
    const per = { skill: 0, mcp: 0, instruction: 0 };
    for (const e of sel.values()) per[e.kind] += 1;
    const parts = ORDER.filter((k) => per[k]).map((k) => plural(per[k], WHAT[k]));
    return h(
        "div",
        { class: "sel-bar", role: "region", "aria-label": "Selected items" },
        h("span", { class: "sel-text" }, h("strong", null, `${fmtInt(sel.size)} selected`), h("span", { class: "dim" }, ` (${parts.join(", ")})`)),
        h("button", { type: "button", class: "btn danger", "data-focus": "cl-open", onclick: () => startRemove(ui) }, "Remove…"),
        h(
            "button",
            {
                type: "button",
                class: "mini-btn",
                "data-focus": "cl-clear",
                onclick: () => {
                    sel.clear();
                    ui.rerender();
                    ui.announce("Selection cleared.");
                    // The bar the focus was on is gone; the first box is the nearest place that still means something.
                    const first = document.querySelector('[data-focus^="pick-all:"]');
                    if (first) first.focus({ preventScroll: true });
                },
            },
            "Clear",
        ),
    );
}

/* ---------- the bin ---------- */

const bin = {
    sig: null, // the report's "count:bytes" the list was fetched for; null = fetch again
    items: [],
    error: "",
    loading: false,
    sort: { key: "at", dir: "desc" },
};
let binPaint = null;

/** The report only says how much is in the bin; the list itself is fetched when that changes. */
function syncBin(sum, ui) {
    const sig = `${sum.count}:${sum.bytes}`;
    if (bin.loading || bin.sig === sig) return;
    bin.sig = sig;
    bin.error = "";
    if (!sum.count) {
        bin.items = [];
        return;
    }
    bin.loading = true;
    ui.fetchJson("cleanup/bin", 15000)
        .then(
            (res) => {
                bin.items = res && Array.isArray(res.items) ? res.items : [];
            },
            (e) => {
                bin.error = explain(e);
            },
        )
        .finally(() => {
            bin.loading = false;
            // A change that finished while this was on its way reset the signature: what arrived is already out of date.
            if (bin.sig === null) ui.rerender();
            else if (binPaint) binPaint();
        });
}

const binWhen = (e) => {
    const t = Date.parse(e.at);
    return Number.isFinite(t) ? t : 0;
};

function binButton(label, cls, key, aria, title, onclick, disabled = false) {
    return h("button", { type: "button", class: cls, "data-focus": key, "aria-label": aria, "aria-disabled": disabled ? "true" : null, title, onclick: disabled ? null : onclick }, label);
}

/** What the Kind, Removed and Size columns say, for the narrow layout where those columns are dropped to keep the buttons in view. */
function binMeta(e) {
    const what = [WHAT[e.kind] || WHAT.unknown, e.bytes > 0 ? fmtSize(e.bytes) : null].filter(Boolean).join(" · ");
    return h("span", { class: "sub bin-meta" }, `${what} · removed `, timeEl(binWhen(e)));
}

function binTable(ui, paint, can) {
    const cols = [
        {
            key: "name",
            label: "Name",
            cls: "name",
            value: (e) => e.name,
            render: (e) => [h("code", null, e.name), binMeta(e), ...(e.warnings || []).map((w) => h("span", { class: "sub warn" }, w)), !e.restorable && e.why ? h("span", { class: "sub bad" }, e.why) : null],
        },
        { key: "kind", label: "Kind", cls: "wide", value: (e) => e.kind, render: (e) => badge(WHAT[e.kind] || WHAT.unknown, "kind") },
        { key: "at", label: "Removed", num: true, cls: "wide", value: binWhen, render: (e) => timeEl(binWhen(e)) },
        { key: "where", label: "Was at", cls: "xwide where", value: (e) => e.where || "", render: (e) => (e.where ? h("span", { class: "dim", title: e.where }, e.where) : "–") },
        { key: "bytes", label: "Size", num: true, cls: "wide", value: (e) => e.bytes || 0, render: (e) => (e.bytes > 0 ? fmtSize(e.bytes) : "–") },
        can
            ? {
                  key: "actions",
                  label: h("span", { class: "sr" }, "Actions"),
                  cls: "act-col",
                  sortable: false,
                  render: (e) =>
                      h(
                          "span",
                          { class: "bin-actions" },
                          binButton("Restore", "mini-btn", `bin-restore:${e.id}`, `Restore ${e.name}`, e.restorable ? "Put it back where it was removed from" : e.why || "This can't be restored", () => startBin(ui, "restore", e), !e.restorable),
                          binButton("Delete forever", "mini-btn danger", `bin-purge:${e.id}`, `Delete ${e.name} forever`, "Delete it for good", () => startBin(ui, "purge", e)),
                      ),
              }
            : null,
    ].filter(Boolean);
    return dataTable({
        cols,
        rows: bin.items,
        sort: bin.sort,
        onSort: (key) => {
            bin.sort = nextSort(bin.sort, key, key === "name" || key === "kind" || key === "where" ? "asc" : "desc");
            paint();
        },
        emptyText: "Nothing to show.",
    });
}

/**
 * The "Removed items" card: its hint, whether it starts folded, and its body. Null when there is nothing to show
 * (this view cannot remove anything and the bin is empty).
 */
export function binParts(data, ui) {
    const cu = data && data.cleanup;
    if (!cu) return null;
    const sum = cu.bin && Number.isFinite(cu.bin.count) ? { count: cu.bin.count, bytes: cu.bin.bytes || 0 } : { count: 0, bytes: 0 };
    const can = !!cu.canRemove;
    if (!can && !sum.count) return null;
    syncBin(sum, ui);
    const lead = sum.count
        ? h(
              "p",
              { class: "lead" },
              h("strong", null, plural(sum.count, "removed item")),
              ` (${fmtSize(sum.bytes)}) wait here, still taking up disk space.${can ? " Restore one to put it back where it was, or delete it forever." : ""}`,
          )
        : note("Nothing has been removed. Items you remove from the lists above wait here until you delete them forever, so a mistake is easy to undo.");
    const box = region((paint) => {
        if (bin.error) {
            return banner(
                "bad",
                h("span", { class: "banner-text" }, `Could not list the removed items: ${bin.error}`),
                h(
                    "button",
                    {
                        type: "button",
                        class: "mini-btn",
                        onclick: () => {
                            bin.sig = null;
                            ui.rerender();
                        },
                    },
                    "Retry",
                ),
            );
        }
        if (!sum.count) return null;
        if (!bin.items.length) return empty(bin.loading ? "Loading…" : "Nothing to show.");
        return [
            can ? h("div", { class: "bin-bar" }, h("button", { type: "button", class: "mini-btn danger", "data-focus": "bin-empty", onclick: () => startBin(ui, "empty") }, "Empty the bin…")) : null,
            binTable(ui, paint, can),
        ];
    });
    binPaint = box.paint;
    return {
        hint: sum.count ? `${plural(sum.count, "item")} · ${fmtSize(sum.bytes)}` : "empty",
        fold: !sum.count,
        body: [
            lead,
            box.el,
            can ? null : note("Removing and restoring work inside the Copilot app only: ask a session to “open AI ops”. This view only lists what is in the bin."),
            sum.count ? note("The bin is this extension's artifacts/removed folder. An MCP server keeps its settings there, including any keys or tokens, until you delete it forever.") : null,
        ],
    };
}

/* ---------- the confirmation dialog ---------- */

// The one dialog serves every action. `flow` is what it is doing: { action, items, opener, phase, plan, result, error }, where
// `items` is what to ask the extension about (null for "empty"), `opener` is the data-focus key of the control that opened it
// and `phase` is planning, confirm, applying, result or error.
let flow = null;
let shell = null;
let host = null;

const LEAD = {
    remove: "These move to the bin. Nothing is deleted yet: restore them from “Removed items”, or delete them forever there.",
    restore: "These are put back where they were removed from.",
    purge: "These are deleted for good. This can't be undone.",
    empty: "Everything in the bin is deleted for good. This can't be undone.",
};
const DONE = { remove: "moved to the bin", restore: "restored", purge: "deleted forever", empty: "deleted forever" };
const WILL = { remove: "moved to the bin", restore: "restored", purge: "deleted forever", empty: "deleted forever" };
const FROM = { remove: "From ", restore: "Goes back to ", purge: "Was at ", empty: "Was at " };
const permanent = (action) => action === "purge" || action === "empty";

function makeShell() {
    const title = h("h2", { id: "cl-title" });
    const body = h("div", { class: "cl-body", id: "cl-desc", tabindex: "-1" });
    const foot = h("div", { class: "cl-foot" });
    const status = h("div", { class: "sr", role: "status", "aria-live": "polite" });
    const dlg = h("dialog", { class: "cl-dialog", "aria-labelledby": "cl-title", "aria-describedby": "cl-desc" }, h("header", { class: "cl-head" }, title), body, foot, status);
    // Escape must not abandon a change that is under way; the page cannot be left to guess how it ended.
    dlg.addEventListener("cancel", (e) => {
        if (flow && flow.phase === "applying") e.preventDefault();
    });
    dlg.addEventListener("close", closed);
    document.body.append(dlg);
    return { dlg, title, body, foot, status };
}

function closed() {
    const f = flow;
    if (f && f.phase === "applying") {
        // A second Escape can get past a cancelled "cancel" event; the dialog comes back until the change has ended.
        shell.dlg.showModal();
        paintDialog();
        return;
    }
    flow = null;
    if (f && f.phase === "error" && f.error && f.error.uncertain && host) {
        // The change may have gone through without an answer; show whatever the truth is.
        bin.sig = null;
        host.refreshContext().then(
            () => {
                host.rerender();
                if (!shell.dlg.open && focusLost()) refocus(f);
            },
            () => {},
        );
    }
    refocus(f);
}

const focusLost = () => {
    const a = document.activeElement;
    return !a || a === document.body || !a.isConnected;
};

/** Focus goes back to the control that opened the dialog; when a change has removed it, to the bin, which now holds the result. */
function refocus(f) {
    const own = f && f.opener ? document.querySelector(`[data-focus="${CSS.escape(f.opener)}"]`) : null;
    const back = own || document.querySelector('[data-card="bin"] .card-toggle') || document.getElementById("tab-context");
    if (back) back.focus({ preventScroll: true });
}

const closeFlow = () => {
    if (shell && shell.dlg.open) shell.dlg.close();
};

const button = (label, cls, onclick, safe = false) => h("button", { type: "button", class: cls, "data-autofocus": safe ? true : null, onclick }, label);

function planRow(it, action) {
    const left = it.ok === false;
    // The extension may no longer know an item that was ticked a moment ago; it is still named as the person saw it.
    const seen = left && action === "remove" ? sel.get(keyOf(it.kind, it.id)) : null;
    return h(
        "li",
        { class: left ? "cl-item blocked" : "cl-item" },
        h(
            "div",
            { class: "cl-line" },
            badge(WHAT[it.kind] || WHAT.unknown, "kind"),
            h("code", { class: "cl-name" }, seen ? seen.name : it.name),
            left ? badge("left alone", "warn") : null,
            sizeText(it.bytes, it.files) ? h("span", { class: "cl-size" }, sizeText(it.bytes, it.files)) : null,
        ),
        it.path ? h("div", { class: "cl-sub", title: it.path }, FROM[action], it.path) : null,
        ...(it.warnings || []).map((w) => h("div", { class: "cl-sub warn" }, w)),
        left && it.why ? h("div", { class: "cl-sub warn" }, it.why) : null,
    );
}

function totalsText(plan, action) {
    const t = plan.totals || { count: 0, blocked: 0, bytes: 0, files: 0 };
    const size = sizeText(t.bytes, t.files);
    const will = t.count ? `${plural(t.count, "item")} will be ${WILL[action]}${size ? ` (${size})` : ""}.` : "Nothing can be changed.";
    return t.blocked ? `${will} ${plural(t.blocked, "item")} can't be changed and will be left alone.` : will;
}

function titleOf(f) {
    const n = f.items ? f.items.length : 0;
    if (f.action === "remove") return `Move ${plural(n, "item")} to the bin`;
    if (f.action === "restore") return `Restore ${plural(n, "item")}`;
    if (f.action === "purge") return `Delete ${plural(n, "item")} forever`;
    return "Empty the bin";
}

function primaryLabel(f) {
    const n = f.plan.totals.count;
    if (f.action === "remove") return `Move ${plural(n, "item")} to the bin`;
    if (f.action === "restore") return `Restore ${plural(n, "item")}`;
    return `Delete ${plural(n, "item")} forever`;
}

function viewOf(f) {
    if (f.phase === "planning") {
        return { title: titleOf(f), body: [h("p", { class: "cl-wait" }, "Checking what would change…")], buttons: [button("Cancel", "btn quiet", closeFlow, true)], status: "Checking what would change" };
    }
    if (f.phase === "applying") {
        return { title: titleOf(f), body: [h("p", { class: "cl-wait" }, "Working… please keep this window open.")], buttons: [], status: "Working" };
    }
    if (f.phase === "confirm") {
        const p = f.plan;
        const total = totalsText(p, f.action);
        const body = [
            h("p", { class: permanent(f.action) && p.planId ? "cl-lead bad" : "cl-lead" }, p.planId ? LEAD[f.action] : "None of these can be changed, so nothing will happen."),
            p.items.length ? h("ul", { class: "cl-items" }, p.items.map((it) => planRow(it, f.action))) : null,
            p.notices && p.notices.length ? h("ul", { class: "cl-notes" }, p.notices.map((n) => h("li", null, n))) : null,
            h("p", { class: "cl-total" }, total),
        ];
        const buttons = p.planId
            ? [button("Cancel", "btn quiet", closeFlow, true), button(primaryLabel(f), permanent(f.action) ? "btn danger" : "btn", () => confirm())]
            : [button("Close", "btn", closeFlow, true)];
        return { title: titleOf(f), body, buttons, status: total, danger: permanent(f.action) };
    }
    if (f.phase === "result") {
        const r = f.result;
        const n = r.done.length;
        const m = r.failed.length;
        const title = n ? `${plural(n, "item")} ${DONE[f.action]}` : "Nothing was changed";
        const body = [
            r.replayed ? note("This had already been done; this is the earlier result.") : null,
            n ? h("ul", { class: "cl-items" }, r.done.map((d) => h("li", { class: "cl-item" }, h("div", { class: "cl-line" }, badge(WHAT[d.kind] || WHAT.unknown, "kind"), h("code", { class: "cl-name" }, d.name))))) : null,
            m ? h("p", { class: "cl-lead bad" }, `${plural(m, "item")} could not be changed:`) : null,
            m
                ? h(
                      "ul",
                      { class: "cl-items" },
                      r.failed.map((x) =>
                          h("li", { class: "cl-item failed" }, h("div", { class: "cl-line" }, badge(WHAT[x.kind] || WHAT.unknown, "kind"), h("code", { class: "cl-name" }, x.name)), x.why ? h("div", { class: "cl-sub bad" }, x.why) : null),
                      ),
                  )
                : null,
            r.notes && r.notes.length ? h("ul", { class: "cl-notes" }, r.notes.map((x) => h("li", null, x))) : null,
            f.action === "remove" && n ? note("They are in “Removed items” now. Restore them there, or delete them forever.") : null,
            f.action === "remove" && m ? note("What could not be changed stays selected, so you can try again once the cause is fixed.") : null,
        ];
        return { title, body, buttons: [button("Close", "btn", closeFlow, true)], status: `${title}${m ? `; ${plural(m, "item")} could not be changed` : ""}.` };
    }
    const e = f.error;
    const buttons = e.retry
        ? [button("Close", "btn quiet", closeFlow, true), button(e.retry === "check" ? "Check again" : "Check the result", "btn", () => (e.retry === "check" ? check() : send(flow)))]
        : [button("Close", "btn", closeFlow, true)];
    return { title: e.title, body: [banner("bad", h("span", { class: "banner-text" }, e.message))], buttons, status: `${e.title}. ${e.message}` };
}

function paintDialog() {
    if (!flow || !shell) return;
    const v = viewOf(flow);
    shell.dlg.classList.toggle("danger", !!v.danger);
    fill(shell.title, v.title);
    fill(shell.body, v.body);
    fill(shell.foot, v.buttons);
    shell.status.textContent = v.status || "";
    shell.body.scrollTop = 0;
    // Focus lands on the harmless button, never on the one that changes something.
    const safe = shell.foot.querySelector("[data-autofocus]") || shell.body;
    safe.focus({ preventScroll: true });
}

function problem(e, phase) {
    const status = e && Number.isFinite(e.status) ? e.status : 0;
    if (status === 403) return { title: "Request refused", message: "The dashboard refused this request. Reload the page and try again.", retry: "" };
    if (status === 410) return { title: "Confirmation expired", message: explain(e), retry: "check" };
    if (!status && phase === "apply") return { title: "No answer", message: `${explain(e)} The change may still have gone through.`, retry: "result", uncertain: true };
    if (!status) return { title: "Could not check", message: explain(e), retry: "check" };
    return { title: phase === "apply" ? "Could not finish" : "Could not check", message: explain(e), retry: "" };
}

function open(ui, action, items, opener) {
    if (flow) return;
    host = ui;
    shell = shell || makeShell();
    flow = { action, items, opener, phase: "planning", plan: null, result: null, error: null };
    shell.dlg.showModal();
    return check();
}

/** Step one: nothing is changed, the extension only says what would happen. A newer dialog or a closed one drops a late answer. */
async function check() {
    const mine = flow;
    if (!mine) return;
    mine.phase = "planning";
    mine.error = null;
    paintDialog();
    try {
        const body = { action: mine.action };
        if (mine.items) body.items = mine.items;
        const plan = await host.post("cleanup/plan", body, 45000);
        if (flow !== mine) return;
        mine.plan = plan;
        mine.phase = "confirm";
    } catch (e) {
        if (flow !== mine) return;
        mine.error = problem(e, "plan");
        mine.phase = "error";
    }
    paintDialog();
}

function confirm() {
    const mine = flow;
    if (!mine || !mine.plan || !mine.plan.planId) return;
    return send(mine);
}

/** Step two: carries out exactly what the plan showed. Sending the same plan again is safe: the extension repeats its first answer. */
async function send(mine) {
    if (!mine || flow !== mine) return;
    mine.phase = "applying";
    paintDialog();
    let res;
    try {
        res = await host.post("cleanup/apply", { planId: mine.plan.planId }, 60000);
    } catch (e) {
        if (flow !== mine) return;
        mine.error = problem(e, "apply");
        mine.phase = "error";
        paintDialog();
        return;
    }
    await finish(mine, res);
}

async function finish(mine, res) {
    const result = { done: [], failed: [], notes: [], ...res };
    if (flow === mine) {
        mine.result = result;
        mine.phase = "result";
        paintDialog();
    }
    if (mine.action === "remove") {
        // Whatever was in the plan is settled; only what failed stays picked, so it can be tried again.
        const failed = new Set(result.failed.map((x) => keyOf(x.kind, x.name)));
        for (const key of [...sel.keys()]) {
            const e = sel.get(key);
            if (!failed.has(keyOf(e.kind, e.name)) && (mine.items || []).some((it) => keyOf(it.kind, it.id) === key)) sel.delete(key);
        }
    }
    bin.sig = null;
    try {
        await host.refreshContext();
    } catch {
        // The next poll brings the new state.
    }
    host.rerender();
    // Closed while the page was being rebuilt: the control focus went back to may be gone by now.
    if (!shell.dlg.open && focusLost()) refocus(mine);
    const n = result.done.length;
    host.announce(n ? `${plural(n, "item")} ${DONE[mine.action]}.` : "Nothing was changed.");
}

function startRemove(ui) {
    const items = [...sel.values()].map(({ kind, id }) => ({ kind, id }));
    if (items.length) open(ui, "remove", items, "cl-open");
}

function startBin(ui, action, entry) {
    open(ui, action, action === "empty" ? null : [{ id: entry.id }], action === "empty" ? "bin-empty" : `bin-${action}:${entry.id}`);
}
