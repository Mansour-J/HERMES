// Context: how full the context window of the Claude Code window you're in is, as /context
// shows it, and a button that compacts it (/compact).
//
// Read from the session's own transcript, which Claude Code writes as it goes: the last reply's
// token usage (what the model was sent, plus what it wrote) against the model's window. The
// terminal is matched to its session by process: Claude Code keeps a small file for each running
// session (~/.claude/sessions/<pid>.json: its id, folder and title). Only those files are read,
// never anything beside them. Of the transcript only numbers are kept: tokens, the model, times,
// and when it was compacted. Nothing is sent anywhere and no model runs.
//
// "The Claude window you're in" is the Claude Code terminal that last had the keyboard (the chip
// follows focus in Herdr's own live list, which reads nothing), else the one in the tab you're on.
//
// Nothing refreshes by itself: opening the popup reads it, and so do ↻ and Refresh all (by hand,
// or on the timer the person may tick in its popup: mods/hermes). COMPACT types /compact into
// that window, and only while Claude is idle there (never while it works, or while it's asking
// you something: the text would answer it), waits for the compaction to finish, and reads it
// once more.
//
// Where it sits, by layout props:
// - `bar: true`: a chip in the window's bottom bar: the Claude mark, "Context" and how full.
//   A click opens the rest in a popup.
// - `popup: true`: that popup (opened by the chip).
// The chip does the reading and keeps the answer; it shares what it has, so the popup shows the
// same, and the popup's buttons ask the chip. `panel: "<column id>"` names the panel whose
// Refresh all also refreshes it (mods/hermes).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, focused, exec, hc, home, readTextFile, run, notify, nextCommand, openOverlay, closeOverlay, theme, layout, props, settings, shared, setShared } from "herdr";

const MOD = "claude-context";
const ICON = (name) => `mods/claude-context/icons/${name}.svg`;
// Herdr's own Claude icon.
const CLAUDE = "icons/claude.svg";
const CLAUDE_ORANGE = "#D97757";
const WIDTH = 360;
const HEIGHT = 318;

const inBar = () => Boolean(props()?.bar);
const isPopup = () => Boolean(props()?.popup);
const demo = () => Boolean(props()?.demo);
// Whether it's reading, for Refresh all (mods/hermes): it spins while any section does.
const busyKey = () => `${props()?.panel ?? MOD}.busy.${MOD}`;
const tellBusy = (busy) => {
  if (shared(busyKey()) !== busy) setShared(busyKey(), busy);
};
// What the chip knows, for the popup; the demo's apart from the real one.
const stateKey = () => `${MOD}.${demo() ? "demo" : "live"}`;
// The open popup's id, or when the last one closed.
const POPUP_KEY = `${MOD}.popup`;

// How much of a transcript's end is read for the last reply: one turn's output fits the first;
// the second is for a turn that read something huge.
const TAILS = [4e6, 64e6];
// The models with a 200k window. Every current one has 1M.
const SMALL_WINDOW = /claude-(3|instant|haiku-4|(sonnet|opus)-4(-[0-5])?(-\d{8})?$)/;
const windowOf = (model) => (SMALL_WINDOW.test(model ?? "") ? 200000 : 1000000);

const isClaude = (a) => a?.app === "claude-code" || a?.program?.key === "claude";
const idle = (status) => status === "idle" || status === "done";
const lines = (text) => (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
const lastLine = (text) => lines(text).pop() ?? "";

function load(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
const save = (key, value) => localStorage.setItem(key, JSON.stringify(value));

// 312k, 1.2M, 950.
function tokens(n) {
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.round(n));
}
function ago(ms) {
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}
const percentOf = (r) => (r?.used != null && !stale(r) ? (r.used / r.window) * 100 : null);
// Compacted since its last reply: the size is from before, so it isn't shown.
const stale = (r) => Boolean(r?.lastCompaction && r.lastCompaction.at > r.at);

// The color of how full it is: the accent while there's room, amber from half, red from 80%.
function color(t, pct) {
  if (pct >= 80) return t.ansi1;
  if (pct >= 50) return t.working;
  return t.accent;
}

async function processTree() {
  const r = await exec("ps", ["-eo", "pid=,ppid="]);
  const kids = new Map();
  for (const line of lines(r.stdout)) {
    const [pid, ppid] = line.split(/\s+/).map(Number);
    if (!kids.has(ppid)) kids.set(ppid, []);
    kids.get(ppid).push(pid);
  }
  return kids;
}

function descendants(pid, kids) {
  const out = [];
  const queue = [pid];
  while (queue.length && out.length < 2000) {
    for (const k of kids.get(queue.shift()) ?? []) {
      out.push(k);
      queue.push(k);
    }
  }
  return out;
}

// The Claude Code session running in a terminal: its id, folder and title, from the file Claude
// Code keeps for each running session. Only `<pid>.json` is read.
async function sessionIn(address) {
  const got = await hc(["get", address, "--json"]);
  if (got.code !== 0) throw new Error("That window has closed.");
  const term = JSON.parse(got.stdout);
  const dir = `${home()}/.claude/sessions`;
  const [kids, listed] = await Promise.all([
    processTree().catch(() => new Map()),
    exec("ls", ["-1", dir])
      .then((r) => new Set(lines(r.stdout).map((f) => /^(\d+)\.json$/.exec(f)?.[1]).filter(Boolean).map(Number)))
      .catch(() => new Set()),
  ]);
  const order = [...new Set([term.foreground?.pid, term.pid, ...descendants(term.pid, kids)])].filter((p) => listed.has(p));
  for (const pid of order) {
    let s = null;
    try {
      s = JSON.parse((await readTextFile(`${dir}/${pid}.json`)) ?? "null");
    } catch {}
    if (s?.sessionId && s?.cwd) return { id: s.sessionId, cwd: s.cwd, name: typeof s.name === "string" && s.name ? s.name : null };
  }
  return null;
}

// Where Claude Code keeps a session's transcript: under its folder, or anywhere in projects/.
async function transcriptOf(session) {
  const root = `${home()}/.claude/projects`;
  const direct = `${root}/${session.cwd.replace(/[^A-Za-z0-9]/g, "-")}/${session.id}.jsonl`;
  const there = await exec("test", ["-f", direct]).then((r) => r.code === 0).catch(() => false);
  if (there) return direct;
  const r = await exec("find", [root, "-maxdepth", "2", "-name", `${session.id}.jsonl`]).catch(() => null);
  return lines(r?.stdout)[0] ?? null;
}

// The last reply's usage (the main conversation's, not a subagent's) and every compaction.
async function readTranscript(path) {
  let last = null;
  for (const bytes of TAILS) {
    const r = await exec("tail", ["-c", String(bytes), path], { timeout: 60000 });
    const rows = (r.stdout ?? "").split("\n");
    for (let i = rows.length - 1; i >= 0 && !last; i--) {
      if (!rows[i].includes('"usage"')) continue;
      let d;
      try {
        d = JSON.parse(rows[i]);
      } catch {
        continue;
      }
      const u = d?.type === "assistant" && !d.isSidechain && d.message?.model !== "<synthetic>" ? d.message?.usage : null;
      const sent = (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
      if (sent) last = { used: sent + (u.output_tokens ?? 0), model: d.message.model ?? null, at: Date.parse(d.timestamp) || 0 };
    }
    if (last) break;
  }
  // The pattern only matches the entries themselves: inside a message their quotes are escaped.
  const g = await exec("grep", ["-F", '"subtype":"compact_boundary"', path], { timeout: 60000 }).catch(() => null);
  const compactions = [];
  for (const row of lines(g?.stdout)) {
    try {
      const d = JSON.parse(row);
      if (d?.type === "system" && d.subtype === "compact_boundary")
        compactions.push({ at: Date.parse(d.timestamp) || 0, from: d.compactMetadata?.preTokens ?? null, trigger: d.compactMetadata?.trigger ?? null });
    } catch {}
  }
  return { last, compactions };
}

// How far the chip's right edge is from the window's: the widths of the bar's blocks after it.
function rightOfChip(node = layout()) {
  const kids = node?.children ?? [];
  const i = kids.findIndex((c) => c.content?.mod === MOD && c.content?.props?.bar);
  if (i >= 0) return kids.slice(i + 1).reduce((sum, c) => sum + (c.size?.px ?? 0), 0);
  for (const c of kids) {
    const found = rightOfChip(c);
    if (found != null) return found;
  }
  return null;
}

export default class ClaudeContext extends View {
  init(_props, cx) {
    // The popup shows what the chip shares; it reads nothing itself.
    if (isPopup()) return;
    setShared(POPUP_KEY, null);
    // The last reading, so the chip has it the moment Herdr starts.
    this.reading = load("reading", null);
    this.busy = false;
    this.compacting = false;
    this.problem = null;
    tellBusy(false);
    // Screenshots (layout prop `demo: true`): made-up data, and nothing runs.
    if (demo()) {
      const before = (minutes) => Date.now() - minutes * 60000;
      this.reading = {
        address: "demo",
        name: "Fix the login redirect loop",
        where: "olympus / ABC-512",
        model: "claude-opus-5-5",
        window: 1000000,
        used: 584200,
        at: before(2),
        compactions: 1,
        lastCompaction: { at: before(96), from: 702400, trigger: "auto" },
        status: "idle",
        readAt: before(1),
      };
    }
    this.publish();
    // `claude-context.refresh`, `.open` (the popup) and `.compact` are the buttons, for keys.json
    // or `herdr-app do`.
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "refresh") this.refresh(cx);
        if (command === "open") this.togglePopup(cx);
        if (command === "compact") this.compact(cx);
      }
    });
  }

  // What the chip knows, shared for the popup (and re-shared at every change).
  publish() {
    setShared(stateKey(), { reading: this.reading, busy: this.busy, compacting: this.compacting, problem: this.problem });
  }

  // The Claude window this is about: the one that last had the keyboard, else the one in the tab
  // you're on (or the only one there is).
  target() {
    const list = agents().filter(isClaude);
    const now = list.find((a) => a.focused);
    if (now) this.lastFocused = now.address;
    const tab = focused()?.tab;
    return list.find((a) => a.address === this.lastFocused) ?? list.find((a) => a.tab === tab) ?? (list.length === 1 ? list[0] : null);
  }

  // Reads the context of the Claude window you're in, or of the one given.
  refresh(cx, address) {
    if (isPopup() || this.busy || demo()) return;
    const a = address ? agents().find((x) => x.address === address) : this.target();
    if (!a) {
      this.problem = "No Claude Code window to read. Click into one, then press ↻.";
      this.publish();
      cx.notify();
      return;
    }
    this.busy = true;
    tellBusy(true);
    this.problem = null;
    this.publish();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const session = await sessionIn(a.address);
        if (!session) throw new Error("Couldn't find the Claude Code session in that window.");
        const path = await transcriptOf(session);
        if (!path) throw new Error("Claude Code hasn't written this session's transcript yet.");
        const { last, compactions } = await readTranscript(path);
        const model = last?.model ?? null;
        this.reading = {
          address: a.address,
          name: session.name ?? a.title ?? "Claude Code",
          where: [a.space_name, a.tab_name].filter(Boolean).join(" / "),
          model,
          window: windowOf(model),
          used: last?.used ?? null,
          at: last?.at ?? 0,
          compactions: compactions.length,
          lastCompaction: compactions.at(-1) ?? null,
          status: a.status,
          readAt: Date.now(),
        };
        save("reading", this.reading);
      } catch (e) {
        this.problem = String(e?.message ?? e).slice(0, 200);
      }
      this.busy = false;
      tellBusy(false);
      this.publish();
      cx.notify();
    });
  }

  // Types /compact into the window last read, if Claude is idle there; waits for it to finish
  // compacting, then reads it again.
  compact(cx) {
    if (isPopup() || this.compacting) return;
    const r = this.reading;
    if (demo()) {
      notify({ title: "Demo", body: `Would type /compact into ${r?.name ?? "the Claude window"}.`, level: "info" });
      return;
    }
    const a = r && agents().find((x) => x.address === r.address);
    const refuse = (why) => {
      this.problem = why;
      this.publish();
      cx.notify();
    };
    if (!a) return refuse(r ? "That Claude window has closed." : "Read a Claude window first: press ↻.");
    if (!idle(a.status)) return refuse(a.status === "blocked" ? "Claude is waiting for you in that window: answer it first." : "Claude is working in that window: compact once it's idle.");
    this.compacting = true;
    this.problem = null;
    this.publish();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        // Its status once more, from herdr-core itself, right before typing. (`hc send --if idle`
        // would refuse "done", which is idle but not yet looked at.) Without --force, hc send
        // never types into a program that's blocked on a question either.
        const got = await hc(["get", r.address, "--json"]);
        const now = got.code === 0 ? JSON.parse(got.stdout)?.status?.state : null;
        if (!idle(now)) throw new Error(now ? `Claude is ${now === "blocked" ? "waiting for you" : now} in that window, so /compact wasn't typed.` : "That Claude window has closed.");
        const sent = await hc(["send", r.address, "/compact"]);
        if (sent.code !== 0) throw new Error(lastLine(sent.stderr) || lastLine(sent.stdout) || "/compact couldn't be typed.");
        // Claude takes a moment to start; then this waits until it's done compacting.
        await cx.sleep(1500);
        await hc(["wait", r.address]).catch(() => null);
      } catch (e) {
        this.problem = String(e?.message ?? e).slice(0, 200);
      }
      this.compacting = false;
      this.publish();
      cx.notify();
      if (!this.problem) this.refresh(cx, r.address);
    });
  }

  // The popup, standing on the bottom bar with its right edge at the chip's.
  openPopup() {
    const zoom = Number(settings()?.zoom) || 1;
    const v = window.viewport_size?.();
    const right = rightOfChip() ?? 0;
    const at = v?.width ? { x: Math.max(8, v.width - (right + WIDTH + 4) * zoom), y: Math.max(8, v.height - ((this.barHeight ?? 28) + HEIGHT + 6) * zoom) } : undefined;
    const id = openOverlay({ mod: MOD, kind: "popup", width: WIDTH, height: HEIGHT, ...(at ? { at } : {}), props: { popup: true, demo: demo() } });
    setShared(POPUP_KEY, { id });
  }

  // Opening it reads the window you're in.
  togglePopup(cx) {
    const p = shared(POPUP_KEY);
    if (p?.id) {
      closeOverlay(p.id);
      setShared(POPUP_KEY, { closedAt: Date.now() });
    } else if (!(p?.closedAt && Date.now() - p.closedAt < 400)) {
      // (A click on the chip while the popup is open closes it on the way: don't reopen it.)
      this.openPopup();
      this.refresh(cx);
    }
  }

  async close() {
    if (isPopup()) setShared(POPUP_KEY, { closedAt: Date.now() });
  }

  button(t, id, path, tip, action, spin = false) {
    const glyph = svg(path).size(13);
    return div()
      .id(id)
      .size(24)
      .flex_none()
      .flex()
      .items_center()
      .justify_center()
      .rounded(6)
      .text_color(t.dim)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click(action)
      .child(spin ? glyph.spin(900) : glyph);
  }

  // The chip: the Claude mark, "Context", and how full the window you're in is, when that's the
  // one last read.
  chip(t) {
    const a = this.target();
    const r = this.reading;
    // (The demo's made-up window is always the one you're in.)
    const mine = Boolean(r && (demo() || (a && r.address === a.address)));
    const pct = mine ? percentOf(r) : null;
    const open = Boolean(shared(POPUP_KEY)?.id);
    const tip =
      pct != null
        ? `${r.name}: ${tokens(r.used)} of ${tokens(r.window)} tokens (${Math.round(pct)}%), as of its last reply ${ago(r.at)}. Click for more, and to compact.`
        : a
          ? `Click to read how full ${mine ? r.name : a.title}'s context is.`
          : "Context: no Claude Code window yet.";
    return h_flex()
      .id(MOD)
      .on_size_change((size) => {
        this.barHeight = size.height;
      })
      .size_full()
      .justify_end()
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11.8)
      .child(
        h_flex()
          .id("context-chip")
          .h(20)
          .px(7)
          .gap(6)
          .items_center()
          .rounded(5)
          .text_color(open ? t.foreground : t.muted)
          .when(open, (el) => el.bg(t.hover))
          .cursor_pointer()
          .hover((st) => st.bg(t.hover).text_color(t.foreground))
          .tooltip(tip)
          .on_click((_e, cx) => this.togglePopup(cx))
          .child(svg(CLAUDE).size(13).flex_none().text_color(CLAUDE_ORANGE))
          .child("Context")
          .when(this.busy || this.compacting, (el) => el.child(svg(ICON("refresh")).size(11).flex_none().text_color(t.dim).spin(900)))
          .when(!this.busy && !this.compacting && pct != null, (el) => el.child(div().font_medium().text_color(color(t, pct)).child(`${Math.round(pct)}%`))),
      );
  }

  // A label and its value, on one line.
  fact(t, id, label, value, tip) {
    return h_flex()
      .id(id)
      .h(22)
      .px(14)
      .gap(8)
      .flex_none()
      .items_center()
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .child(div().w(84).flex_none().text_size(11.5).text_color(t.dim).child(label))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.foreground).child(value));
  }

  popup(t) {
    const d = shared(stateKey()) ?? {};
    const r = d.reading;
    const live = r ? agents().find((x) => x.address === r.address) : null;
    const status = live?.status ?? (demo() ? r?.status : null);
    const pct = percentOf(r);
    const note = (text, tint = t.dim) => div().px(14).py(6).flex_none().text_size(12).text_color(tint).child(text);
    const last = r?.lastCompaction;
    const why = !r
      ? "Read a Claude window first: press ↻."
      : !live && !demo()
        ? "That Claude window has closed."
        : status === "blocked"
          ? "Claude is waiting for you in that window: answer it first."
          : !idle(status)
            ? "Claude is working in that window: compact once it's idle."
            : null;
    const canCompact = !why && !d.compacting;
    const glyph = svg(ICON("shrink")).size(12).flex_none();
    return v_flex()
      .id(MOD)
      .size_full()
      .h(HEIGHT)
      .min_h(0)
      .bg(t.popover ?? t.background)
      .text_color(t.foreground)
      .text_size(13)
      .child(
        h_flex()
          .h(40)
          .pl(14)
          .pr(8)
          .flex_none()
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg(CLAUDE).size(13).flex_none().text_color(CLAUDE_ORANGE))
          .child(div().font_medium().child("Context"))
          .child(div().text_size(11.5).text_color(t.dim).child(r?.readAt ? `read ${ago(r.readAt)}` : ""))
          .child(div().flex_1())
          .child(
            this.button(
              t,
              "refresh",
              ICON("refresh"),
              "Read again, for the Claude window you're in (its transcript, on this computer: no model call, nothing spent)",
              () => run(`${MOD}.refresh`),
              Boolean(d.busy),
            ),
          ),
      )
      .when(Boolean(d.problem), (el) => el.child(note(d.problem, t.blocked)))
      .when(!r && Boolean(d.busy), (el) => el.child(note("Reading…")))
      .when(Boolean(r), (el) =>
        el
          .child(
            v_flex()
              .id("window")
              .flex_none()
              .px(14)
              .pt(10)
              .tooltip(`The Claude Code window this is about${status ? `: it's ${status}` : ""}.`)
              .child(div().truncate().text_size(12.5).font_medium().child(r.name))
              .child(div().truncate().text_size(11).text_color(t.dim).child([r.where, status].filter(Boolean).join(" · "))),
          )
          .when(pct != null, (el) =>
            el.child(
              v_flex()
                .id("fill")
                .flex_none()
                .px(14)
                .pt(12)
                .pb(8)
                .gap(6)
                .tooltip(`What the model was sent with Claude's last reply, and the reply: ${r.used.toLocaleString()} tokens.`)
                .child(
                  h_flex()
                    .items_end()
                    .gap(5)
                    .child(div().text_size(20).font_semibold().child(tokens(r.used)))
                    .child(div().pb(2).text_size(12).text_color(t.dim).child(`of ${tokens(r.window)}`))
                    .child(div().flex_1())
                    .child(div().text_size(16).font_semibold().text_color(color(t, pct)).child(`${Math.round(pct)}%`)),
                )
                .child(
                  div()
                    .h(6)
                    .rounded(3)
                    .overflow_hidden()
                    .bg(t.input)
                    .child(div().h_full().w(`${Math.min(100, pct)}%`).rounded(3).bg(color(t, pct))),
                ),
            ),
          )
          .when(stale(r), (el) => el.child(note(`Compacted ${ago(last.at)}${last.from ? `, from ${tokens(last.from)}` : ""}. The new size shows after Claude's next reply.`)))
          .when(!stale(r) && r.used == null, (el) => el.child(note("No reply yet in this session.")))
          .child(div().h(4).flex_none())
          .when(pct != null, (el) => el.child(this.fact(t, "free", "Free", `${tokens(Math.max(0, r.window - r.used))} tokens`)))
          .when(Boolean(r.model), (el) => el.child(this.fact(t, "model", "Model", `${r.model} · ${tokens(r.window)} window`)))
          .when(Boolean(r.at), (el) => el.child(this.fact(t, "as-of", "As of", `its last reply, ${ago(r.at)}`)))
          .child(
            this.fact(
              t,
              "compacted",
              "Compacted",
              !r.compactions
                ? "not yet"
                : `${r.compactions === 1 ? "once" : `${r.compactions} times`}, last ${ago(last.at)}${last.from ? ` from ${tokens(last.from)}` : ""}${last.trigger === "auto" ? " (by itself)" : ""}`,
            ),
          ),
      )
      .child(div().flex_1())
      .child(
        div()
          .flex_none()
          .p(12)
          .border_t(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("compact")
              .h(28)
              .gap(6)
              .justify_center()
              .items_center()
              .rounded(6)
              .text_size(11)
              .font_semibold()
              .tooltip(
                why ??
                  (d.compacting
                    ? "Claude is compacting. This reads the window again when it's done."
                    : `Types /compact into ${r.name}: Claude sums up the conversation so far and carries on from the summary, which frees most of the window.`),
              )
              .when(canCompact, (el) =>
                el
                  .bg(t.solid ?? t.accent)
                  .text_color(t.solid_foreground ?? t.accent_foreground)
                  .cursor_pointer()
                  .hover((s) => s.opacity(0.9)),
              )
              .when(!canCompact, (el) => el.border_1().border_color(t.border).text_color(t.dim).cursor_not_allowed())
              .on_click(() => canCompact && run(`${MOD}.compact`))
              .child(d.compacting ? svg(ICON("refresh")).size(12).flex_none().spin(900) : glyph)
              .child(d.compacting ? "COMPACTING…" : "COMPACT"),
          ),
      );
  }

  render(_cx) {
    const t = theme();
    return inBar() ? this.chip(t) : isPopup() ? this.popup(t) : div();
  }
}
