// DOM and formatting helpers. Everything is built from text nodes and attributes, never innerHTML:
// session titles, tool names and error messages come from local data this page does not control.

const SVG_NS = "http://www.w3.org/2000/svg";

function append(el, kids) {
    for (const k of kids) {
        if (k === null || k === undefined || k === false) continue;
        if (Array.isArray(k)) append(el, k);
        else el.append(k instanceof Node ? k : document.createTextNode(String(k)));
    }
}

function apply(el, attrs) {
    if (!attrs) return;
    for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === "style" && typeof v === "object") {
            for (const [p, x] of Object.entries(v)) {
                if (p.startsWith("--")) el.style.setProperty(p, x);
                else el.style[p] = x;
            }
        } else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? "" : String(v));
    }
}

/** Creates an HTML element: h("div", { class: "x", onclick }, "text", child, [more]). */
export function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    apply(el, attrs);
    append(el, kids);
    return el;
}

/** Creates an SVG element. */
export function s(tag, attrs, ...kids) {
    const el = document.createElementNS(SVG_NS, tag);
    apply(el, attrs);
    append(el, kids);
    return el;
}

export const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));
export const plural = (n, one, many) => `${fmtInt(n)} ${n === 1 ? one : many || one + "s"}`;

export function fmtInt(n) {
    return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "–";
}

/** Token counts: 950, 1.2k, 41k, 3.4M. */
export function fmtTok(n) {
    if (!Number.isFinite(n)) return "–";
    const a = Math.abs(n);
    if (a >= 1e9) return `${(n / 1e9).toFixed(1)}B`;
    if (a >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
    if (a >= 1e4) return `${Math.round(n / 1e3)}k`;
    if (a >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
    return String(Math.round(n));
}

/** AIU: one decimal below 10, whole numbers above. */
export function fmtAiu(n) {
    if (!Number.isFinite(n)) return "–";
    if (n === 0) return "0";
    return Math.abs(n) < 10 ? n.toFixed(1) : fmtInt(n);
}

export const fmtPct = (n, digits = 0) => (Number.isFinite(n) ? `${n.toFixed(digits)}%` : "–");

export function fmtDur(ms) {
    if (!Number.isFinite(ms) || ms < 0) return "–";
    const sec = Math.round(ms / 1000);
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m}m ${String(sec % 60).padStart(2, "0")}s`;
    const hr = Math.floor(m / 60);
    if (hr < 48) return `${hr}h ${String(m % 60).padStart(2, "0")}m`;
    return `${Math.floor(hr / 24)}d ${hr % 24}h`;
}

export const fmtDate = (ts) => new Date(ts).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
export const fmtDateTime = (ts) => new Date(ts).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/** "5m ago" for the past, "in 5m" for the future. */
export function rel(ts, now = Date.now()) {
    if (!ts) return "never";
    const diff = now - ts;
    const sec = Math.round(Math.abs(diff) / 1000);
    let text;
    if (sec < 5) return "just now";
    if (sec < 60) text = `${sec}s`;
    else if (sec < 3600) text = `${Math.floor(sec / 60)}m`;
    else if (sec < 172800) text = `${Math.floor(sec / 3600)}h`;
    else if (sec < 86400 * 60) text = `${Math.floor(sec / 86400)}d`;
    else return fmtDate(ts);
    return diff >= 0 ? `${text} ago` : `in ${text}`;
}

function timeText(ts, mode, now) {
    if (!ts) return mode === "elapsed" ? "–" : "never";
    return mode === "elapsed" ? fmtDur(now - ts) : rel(ts, now);
}

/** A relative-time element that tickTimes() keeps fresh without re-rendering. */
export function timeEl(ts, mode = "ago") {
    // aria-live off: a ticking clock inside an alert or status banner must not be announced every second.
    const el = h("span", { class: "t", "data-ts": ts || 0, "data-mode": mode, "aria-live": "off", title: ts ? new Date(ts).toLocaleString() : null });
    el.textContent = timeText(ts, mode, Date.now());
    return el;
}

export function tickTimes(root = document) {
    const now = Date.now();
    for (const el of root.querySelectorAll(".t[data-ts]")) {
        const next = timeText(Number(el.dataset.ts), el.dataset.mode, now);
        if (el.textContent !== next) el.textContent = next;
    }
}

export async function copyText(text) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        // Clipboard access can be denied inside an embedded frame; fall back to a temporary textarea.
    }
    const ta = h("textarea", { readonly: true, style: { position: "fixed", top: "0", opacity: "0" } });
    ta.value = text;
    document.body.append(ta);
    ta.select();
    let ok = false;
    try {
        ok = document.execCommand("copy");
    } catch {
        ok = false;
    }
    ta.remove();
    return ok;
}

/** Returns the URL only when it is https, so data from disk can never become a script link. */
export function safeHttps(value) {
    try {
        const u = new URL(String(value));
        return u.protocol === "https:" ? u.href : "";
    } catch {
        return "";
    }
}

export function debounce(fn, ms) {
    let t = 0;
    return (...args) => {
        clearTimeout(t);
        t = setTimeout(() => fn(...args), ms);
    };
}

/** Replaces an element's children. Unlike replaceChildren, null/false entries are skipped instead of printed as "null". */
export function fill(el, ...kids) {
    const out = [];
    const walk = (k) => {
        if (k === null || k === undefined || k === false) return;
        if (Array.isArray(k)) k.forEach(walk);
        else out.push(k);
    };
    walk(kids);
    el.replaceChildren(...out);
}

/**
 * Remembers which control has focus so a full re-render can hand it back. Session rows are skipped:
 * they reorder between renders, so the Agents module restores those by id instead. Controls carrying
 * a data-focus key are found by it, which survives reordering; the rest by position among their siblings.
 */
export function captureFocus(root) {
    const el = document.activeElement;
    if (!el || el === document.body || !root.contains(el) || el.closest(".row")) return null;
    const card = el.closest("[data-card]");
    const where = card ? card.dataset.card : "";
    if (el.dataset.focus) return { card: where, key: el.dataset.focus, start: null, end: null };
    const sel = el.tagName.toLowerCase() + (el.classList.length ? `.${CSS.escape(el.classList[0])}` : "");
    const idx = [...(card || root).querySelectorAll(sel)].indexOf(el);
    if (idx < 0) return null;
    return { card: where, sel, idx, start: el.selectionStart ?? null, end: el.selectionEnd ?? null };
}

export function restoreFocus(root, saved) {
    if (!saved) return;
    const scope = saved.card ? root.querySelector(`[data-card="${CSS.escape(saved.card)}"]`) : root;
    const el = scope && (saved.key ? scope.querySelector(`[data-focus="${CSS.escape(saved.key)}"]`) : scope.querySelectorAll(saved.sel)[saved.idx]);
    if (!el) return;
    el.focus({ preventScroll: true });
    if (saved.start !== null && typeof el.setSelectionRange === "function") {
        try {
            el.setSelectionRange(saved.start, saved.end);
        } catch {
            // Not every input type supports a selection range.
        }
    }
}
